import { randomBytes } from "node:crypto";
import type { Client, InStatement } from "@libsql/client";
import { quantEnvironment } from "../quant/environment";
import type { ProtectiveStopDetails } from "./protectiveStopDetails";

export const nativeProtectionPrefix = "safety:native_stop:";
const ready = new WeakMap<Client, Promise<void>>();

export function initNativeProtectionJournal(db: Client): Promise<void> {
  let task = ready.get(db);
  if (!task) {
    task = ensureNativeProtectionSchema(db).catch(error => { ready.delete(db); throw error; });
    ready.set(db, task);
  }
  return task;
}

async function ensureNativeProtectionSchema(db: Client): Promise<void> {
  // Each protection check uses a fresh client. Verify an installed schema without reserving a writer slot.
  const objects = await db.execute(`SELECT COUNT(*) AS n FROM sqlite_master
    WHERE tbl_name='native_protection_intents' AND (
      (type='table' AND name='native_protection_intents') OR
      (type='index' AND name='native_protection_pending') OR
      (type='trigger' AND name IN ('native_protection_no_replace','native_protection_rowid',
        'native_protection_identity','native_protection_no_delete'))
    )`);
  if (Number(objects.rows[0]?.n) === 6) return;

  // Reserve the write transaction for installations and migrations only.
  await db.batch([`
    CREATE TABLE IF NOT EXISTS native_protection_intents (
      client_id TEXT PRIMARY KEY, environment TEXT NOT NULL, contract TEXT NOT NULL,
      side TEXT NOT NULL CHECK(side IN ('long','short')), price REAL NOT NULL CHECK(price>0),
      created_at INTEGER NOT NULL, order_id TEXT,
      status TEXT NOT NULL CHECK(status IN ('submitted','identified','verified','closed')),
      updated_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS native_protection_pending ON native_protection_intents(status)`,
    `CREATE TRIGGER IF NOT EXISTS native_protection_no_replace BEFORE INSERT ON native_protection_intents
    WHEN EXISTS (SELECT 1 FROM native_protection_intents WHERE client_id=NEW.client_id OR rowid=NEW.rowid)
    BEGIN SELECT RAISE(ABORT,'native protection identity is immutable'); END`,
    `CREATE TRIGGER IF NOT EXISTS native_protection_rowid BEFORE UPDATE ON native_protection_intents
    WHEN NEW.rowid IS NOT OLD.rowid
    BEGIN SELECT RAISE(ABORT,'native protection identity is immutable'); END`,
    `CREATE TRIGGER IF NOT EXISTS native_protection_identity BEFORE UPDATE ON native_protection_intents
    WHEN NEW.client_id<>OLD.client_id OR NEW.environment<>OLD.environment OR NEW.contract<>OLD.contract
      OR NEW.side<>OLD.side OR NEW.price<>OLD.price OR NEW.created_at<>OLD.created_at
      OR (OLD.order_id IS NOT NULL AND NEW.order_id IS NOT OLD.order_id)
    BEGIN SELECT RAISE(ABORT,'native protection identity is immutable'); END`,
    `CREATE TRIGGER IF NOT EXISTS native_protection_no_delete BEFORE DELETE ON native_protection_intents
    BEGIN SELECT RAISE(ABORT,'native protection history is immutable'); END`,
  ], "write");
}

export function newNativeProtectionId(): string { return `p${randomBytes(12).toString("hex")}`; }

/** A missing pending-list entry is not evidence of a terminal order. */
export async function closeNativeProtectionJournal(db: Client, environment: string, details: ProtectiveStopDetails) {
  if (environment !== quantEnvironment().id || details.active !== false || !details.id || !details.contract)
    throw new Error("原生保护终态或账户归属无法核验，保留追踪");
  // Legacy pointers may predate the journal. Never invent an old submission or
  // alter another account/contract merely because an exchange reuses an ID.
  await db.execute({ sql: `UPDATE native_protection_intents SET status='closed',updated_at=?
    WHERE environment=? AND contract=? AND order_id=? AND status<>'closed'`,
    args: [Date.now(), environment, details.contract, details.id] });
}

/**
 * Record an exchange-side manually replaced protective stop as verified in the immutable journal
 * so portfolio capture and risk verification stay aligned with the active exchange stop.
 */
export async function recordVerifiedExternalNativeProtection(
  db: Client,
  environment: string,
  details: ProtectiveStopDetails,
): Promise<void> {
  if (
    environment !== quantEnvironment().id ||
    !details.active ||
    !details.id ||
    !details.contract ||
    (details.side !== "long" && details.side !== "short") ||
    !(typeof details.triggerPrice === "number" && Number.isFinite(details.triggerPrice) && details.triggerPrice > 0)
  ) {
    return;
  }
  await initNativeProtectionJournal(db);
  const existing = await db.execute({
    sql: `SELECT order_id, price FROM native_protection_intents
      WHERE environment=? AND contract=? AND side=? AND status='verified'
      ORDER BY updated_at DESC LIMIT 1`,
    args: [environment, details.contract, details.side],
  });
  const top = existing.rows[0];
  if (top && String(top.order_id || "") === details.id && Math.abs(Number(top.price) - details.triggerPrice) <= 1e-8) {
    return;
  }
  const now = Date.now();
  await db.batch([
    {
      sql: `UPDATE native_protection_intents SET status='closed', updated_at=?
        WHERE environment=? AND contract=? AND side=? AND status='verified'`,
      args: [now, environment, details.contract, details.side],
    },
    {
      sql: `INSERT INTO native_protection_intents(client_id,environment,contract,side,price,created_at,order_id,status,updated_at)
        VALUES(?,?,?,?,?,?,?,'verified',?)`,
      args: [newNativeProtectionId(), environment, details.contract, details.side, details.triggerPrice, now, details.id, now],
    },
  ], "write");
}

export function nativeProtectionStateWrite(key: string, state: unknown): InStatement {
  return { sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
    args: [key, JSON.stringify(state), new Date().toISOString()] };
}

/** Persist the submission intent and recovery pointer in one transaction, before any POST. */
export async function prepareNativeProtection(db: Client, key: string, state: any): Promise<void> {
  await initNativeProtectionJournal(db);
  const now = Date.now();
  await db.batch([
    { sql: "INSERT INTO native_protection_intents(client_id,environment,contract,side,price,created_at,status,updated_at,order_id) VALUES(?,?,?,?,?,?,'submitted',?,?)",
      args: [state.pending.clientOrderId, state.environment, state.contract, state.side, state.pending.price, now, now, state.pending.id || null] },
    nativeProtectionStateWrite(key, state),
  ], "write");
}

/** Known order identity and the state pointer must advance atomically. */
export async function saveNativeProtection(db: Client, key: string, state: any, intent?: { clientOrderId?: string; id?: string }, status?: "identified" | "verified" | "closed") {
  const statements: InStatement[] = [nativeProtectionStateWrite(key, state)];
  if (intent?.clientOrderId && status) {
    const stored = await db.execute({ sql: "SELECT environment,contract,side FROM native_protection_intents WHERE client_id=?", args: [intent.clientOrderId] });
    const row = stored.rows[0];
    if (!row || row.environment !== quantEnvironment().id || row.contract !== state.contract || row.side !== state.side)
      throw new Error("原生保护提交日志缺失或归属不一致，保留待核对状态");
    statements.push({ sql: "UPDATE native_protection_intents SET order_id=COALESCE(?,order_id),status=?,updated_at=? WHERE client_id=? AND environment=?",
      args: [intent.id || null, status, Date.now(), intent.clientOrderId, quantEnvironment().id] });
  }
  await db.batch(statements, "write");
}

/** Never replace an unresolved submission just because its operational pointer is missing. */
export async function assertNativeProtectionPointers(db: Client, environment: string, scope?: { contract: string; side: string }) {
  const intents = await db.execute("SELECT client_id,environment,contract,side FROM native_protection_intents WHERE status IN ('submitted','identified')");
  for (const row of intents.rows) {
    if (row.environment !== environment) throw new Error("原生保护账户或交易环境不一致，保留记录等待核对");
    // A damaged pointer must block resubmission for its own position, without starving
    // maintenance of unrelated positions. Cross-account ambiguity still blocks every scope.
    if (scope && (row.contract !== scope.contract || row.side !== scope.side)) continue;
    const state = await db.execute({ sql: "SELECT value FROM system_config WHERE key=?", args: [`${nativeProtectionPrefix}${row.contract}:${row.side}`] });
    if (!state.rows.length || JSON.parse(String(state.rows[0].value)).pending?.clientOrderId !== row.client_id)
      throw new Error("原生保护提交日志与恢复指针不一致，禁止重复提交");
  }
}

/** Read-only: also blocks on old pending records and orphaned journal entries. */
export async function pendingNativeProtections(db: Pick<Client, "execute">, options: { entryContract?: string } = {}) {
  const table = await db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='native_protection_intents'");
  const records = table.rows.length ? (await db.execute("SELECT * FROM native_protection_intents WHERE status IN ('submitted','identified') ORDER BY created_at")).rows : [];
  const pending = records.map(row => ({ clientOrderId: String(row.client_id), orderId: row.order_id ? String(row.order_id) : null,
    symbol: String(row.contract).replace(/_USDT$/, ""), action: "protection", status: "uncertain", createdAt: Number(row.created_at),
    lastError: "原生保护单尚未核对，暂停新增仓位。" }));
  const states = await db.execute({ sql: "SELECT key,value FROM system_config WHERE key LIKE ?", args: [`${nativeProtectionPrefix}%`] });
  for (const row of states.rows) {
    const state = JSON.parse(String(row.value));
    if (state.pending && !pending.some(item => item.clientOrderId === state.pending.clientOrderId))
      pending.push({ clientOrderId: state.pending.clientOrderId || "", orderId: state.pending.id || null,
        symbol: String(state.contract).replace(/_USDT$/, ""), action: "protection", status: "uncertain",
        createdAt: Number(state.pending.createdAt || 0), lastError: "原生保护单尚未核对，暂停新增仓位。" });
    const retiring = state.cleanupPending ? [state.id, state.pending?.id, ...(state.retiredIds || [])] : state.retiredIds || [];
    const contractOnly = state.cleanupReceiptDeferred === true && state.cleanupPending === true &&
      !state.pending && !state.retiredIds?.length && typeof state.id === "string" && !!state.id &&
      (state.side === "long" || state.side === "short") && row.key === `${nativeProtectionPrefix}${state.contract}:${state.side}` &&
      state.environment === quantEnvironment().id;
    for (const id of new Set<string>(retiring.filter(Boolean))) {
      if (contractOnly && options.entryContract && options.entryContract !== state.contract) continue;
      const symbol = String(state.contract).replace(/_USDT$/, "");
      if (!pending.some(item => item.orderId === id && item.symbol === symbol)) pending.push({
        clientOrderId: "", orderId: id, symbol, action: "protection", status: "uncertain", createdAt: 0,
        lastError: contractOnly ? "该合约已归零，原生保护单终态仍待核对，暂缓该合约新开仓。" :
          "原生保护单终态尚未核对，保留撤单追踪并暂停新增仓位。" });
    }
  }
  return pending;
}
