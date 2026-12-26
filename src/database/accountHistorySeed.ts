import type { Client } from "@libsql/client";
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

export async function readAccountHistoryStats(db: HistoryDb, env: QuantEnvironment) {
  if (env.account === "unconfigured") return { unresolved: true, baseline: null, peak: null };
  if (!await hasEnvironment(db)) {
    return { unresolved: true, baseline: null, peak: null };
  }
  // Recorder timestamps have second precision. Break same-second ties by insertion id, including ISO millisecond seeds.
  const result = await db.execute({
    sql: `SELECT
      (SELECT MAX(CAST(total_value AS REAL)) FROM account_history WHERE environment = ?) AS peak,
      (SELECT total_value FROM account_history WHERE environment = ? AND CAST(total_value AS REAL)>0
        ORDER BY unixepoch(timestamp), id LIMIT 1) AS baseline,
      EXISTS(SELECT 1 FROM account_history WHERE ${unresolvedHistory}) AS unresolved,
      EXISTS(SELECT 1 FROM system_config WHERE key='${HISTORY_ORIGIN_KEY}' AND value='existing') AS migrated`,
    args: [env.id, env.id],
  });
  const row = result.rows[0];
  return { unresolved: Boolean(row.unresolved || (row.migrated && row.baseline == null)), baseline: row.baseline == null ? null : Number(row.baseline),
    peak: row.peak == null ? null : Number(row.peak) };
}

/** Insert only into an empty ledger. Persist provenance atomically, never infer it from amounts. */
export async function seedConfiguredAccountHistory(db: Pick<Client, "transaction">, balance: number | null,
  mode: "new" | "existing" | "reset" = "reset") {
  const tx = await db.transaction("write");
  try {
    // Only first creation may consume startup configuration. Reopening an older
    // ledger (including one approved before this marker existed) cannot seed it.
    if (mode !== "reset") {
      const origin = await tx.execute({sql:"INSERT OR IGNORE INTO system_config(key,value,updated_at) VALUES(?,?,datetime('now'))",
        args:[HISTORY_ORIGIN_KEY, mode]});
      if (mode !== "new" || !origin.rowsAffected) {
        await tx.commit();
        return;
      }
    }
    if (balance === null || !Number.isFinite(balance) || balance <= 0) {
      await tx.commit();
      return;
    }
    const env = executionIdentity();
    await checkExecutionOwner(tx, env.id);
    if (mode === "reset" && (await tx.execute({sql:"SELECT 1 FROM system_config WHERE key=? AND value='existing'",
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
