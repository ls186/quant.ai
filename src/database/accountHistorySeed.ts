import { ACCOUNT_HISTORY_SQL, SYSTEM_CONFIG_SQL } from "./schema";
import type { Client } from "@libsql/client";
import type { MigrationDefinition } from "./migrations";
import { bindRuntimeOwner, checkExecutionOwner, executionInventoryQueries, executionIdentity, type QuantEnvironment } from "../quant/environment";
import { exchangeDecimal } from "../utils/exchangeDecimal";

export const HISTORY_ORIGIN_KEY = "account_history:origin";
export const ACCOUNT_SEED_KEY = "account_history:configured_seed";

export function configuredInitialBalance(value: unknown = process.env.INITIAL_BALANCE): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  if (typeof value === "string" && !value.trim()) return null;
  try {
    const balance = exchangeDecimal(value, "INITIAL_BALANCE");
    return Number.isFinite(balance) && balance > 0 ? balance : null;
  } catch {
    return null;
  }
}

type HistoryDb = Pick<Client, "execute">;

async function hasEnvironment(db: HistoryDb) {
  return (await db.execute("PRAGMA table_info(account_history)")).rows.some(row => row.name === "environment");
}

export async function ensureAccountHistoryEnvironmentColumn(db: HistoryDb) {
  if (!await hasEnvironment(db)) {
    try {
      await db.execute("ALTER TABLE account_history ADD COLUMN environment TEXT");
    } catch (error) {
      if (!await hasEnvironment(db)) throw error;
    }
  }
  return true;
}

// Only a complete exchange:network:account fingerprint is attributable.
// This also covers NULL, whitespace, "unconfigured" and malformed old tags.
export const unresolvedHistory = `(environment IS NULL OR
  substr(environment, 1, length(environment) - 24) NOT IN
    ('gate:testnet:', 'gate:live:', 'okx:testnet:', 'okx:live:', 'binance:testnet:', 'binance:live:')
  OR substr(environment, -24) GLOB '*[^0-9a-f]*')`;

// Keep these indexes local to the risk queries. A generic environment prefix
// makes SQLite sort the whole ledger for unrelated id/julianday LIMIT reads
// before ANALYZE. MAX already ignores nulls, including on legacy schemas.
export const accountHistoryStatsIndexesMigration: MigrationDefinition = {
  id: "20270101_account_history_risk_indexes",
  description: "账户历史按环境索引峰值、首笔权益及归属异常记录",
  checksum: "account-history-risk-indexes:v1",
  async up(db) {
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_account_history_env_peak
      ON account_history(environment,CAST(total_value AS REAL)) WHERE CAST(total_value AS REAL) IS NOT NULL`);
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_account_history_env_time
      ON account_history(environment,unixepoch(timestamp),id,total_value) WHERE CAST(total_value AS REAL)>0`);
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_account_history_unresolved ON account_history(environment) WHERE ${unresolvedHistory}`);
  },
};

export async function readAccountHistoryStats(db: HistoryDb, env: QuantEnvironment) {
  if (env.account === "unconfigured") return { unresolved: true, baseline: null, peak: null };
  if (!await hasEnvironment(db)) {
    return { unresolved: true, baseline: null, peak: null };
  }
  // Recorder timestamps have second precision. Break same-second ties by insertion id, including ISO millisecond seeds.
  const result = await db.execute({
    sql: `SELECT
      (SELECT MAX(CAST(total_value AS REAL)) FROM account_history
        WHERE environment = ? AND CAST(total_value AS REAL) IS NOT NULL) AS peak,
      (SELECT total_value FROM account_history WHERE environment = ? AND CAST(total_value AS REAL)>0
        ORDER BY unixepoch(timestamp), id LIMIT 1) AS baseline,
      EXISTS(SELECT 1 FROM account_history WHERE ${unresolvedHistory}) AS unresolved,
      EXISTS(SELECT 1 FROM system_config WHERE key='${HISTORY_ORIGIN_KEY}' AND value<>'new') AS migrated`,
    args: [env.id, env.id],
  });
  const row = result.rows[0];
  return { unresolved: Boolean(row.unresolved || (row.migrated && row.baseline == null)), baseline: row.baseline == null ? null : Number(row.baseline),
    peak: row.peak == null ? null : Number(row.peak) };
}

/** Insert only into an empty ledger. Persist provenance atomically, never infer it from amounts. */
export async function seedConfiguredAccountHistory(db: Pick<Client, "transaction">, balance: number | null,
  mode: "startup" | "reset" = "reset") {
  const tx = await db.transaction("write");
  try {
    // Commit the empty-catalog check, first DDL, ownership and seed together.
    // No in-memory "fresh" flag can outlive the lock or move between files.
    if (mode === "startup") {
      const tables = (await tx.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*'")).rows;
      if (tables.length) {
        // A different initializer may have won without a balance. Never adopt
        // its empty ledger as if this process had committed its own seed.
        if (balance !== null && tables.some(t => t.name === "system_config") &&
            (await tx.execute("SELECT 1 FROM system_config WHERE key='account_history:origin' AND value='new'")).rows.length &&
            (!tables.some(t => t.name === "account_history") || !(await tx.execute("SELECT 1 FROM account_history LIMIT 1")).rows.length))
          throw new Error("新库缺少已确认权益基准，禁止补种或首录替代 INITIAL_BALANCE，请先核对配置和账单");
        // A config-only file may have been interrupted by an older loader. Do
        // not silently substitute a first observation for a configured seed.
        if (balance !== null && tables.length === 1 && tables[0].name === "system_config") {
          await tx.execute({sql:`INSERT OR IGNORE INTO system_config(key,value,updated_at)
            SELECT ?,'unverified',datetime('now') WHERE NOT EXISTS (SELECT 1 FROM system_config
              WHERE key IN ('safety:execution_environment','quant:execution_environment','account_history:ledger_id'))`,
            args:[HISTORY_ORIGIN_KEY]});
        }
        await tx.commit();
        return;
      }
      await tx.execute(SYSTEM_CONFIG_SQL);
      await tx.execute(ACCOUNT_HISTORY_SQL);
      await tx.execute({sql:"INSERT INTO system_config(key,value,updated_at) VALUES(?,'new',datetime('now'))",
        args:[HISTORY_ORIGIN_KEY]});
    }
    if (balance === null || !Number.isFinite(balance) || balance <= 0) {
      await tx.commit();
      return;
    }
    const env = executionIdentity();
    await checkExecutionOwner(tx, env.id);
    if (mode === "reset" && (await tx.execute({sql:"SELECT 1 FROM system_config WHERE key=? AND value<>'new'",
      args:[HISTORY_ORIGIN_KEY]})).rows.length) {
      await tx.commit();
      return;
    }
    for (const query of await executionInventoryQueries(tx)) {
      if ((await tx.execute(query.sql + " LIMIT 1")).rows.length) {
        await tx.commit();
        return;
      }
    }
    await ensureAccountHistoryEnvironmentColumn(tx);
    const timestamp = new Date().toISOString();
    const inserted = await tx.execute({
      sql: `INSERT INTO account_history(timestamp,total_value,available_cash,unrealized_pnl,realized_pnl,return_percent,environment)
            SELECT ?,?,?,0,0,0,? WHERE NOT EXISTS (SELECT 1 FROM account_history)`,
      args: [timestamp, balance, balance, env.id],
    });
    if (inserted.rowsAffected) {
      await bindRuntimeOwner(tx, env.id);
      await tx.execute({
        sql: `INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)
              ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
        args: [ACCOUNT_SEED_KEY, String(inserted.lastInsertRowid), timestamp],
      });
    }
    await tx.commit();
  } catch (error) {
    if (!tx.closed) await tx.rollback();
    throw error;
  } finally { tx.close(); }
}
