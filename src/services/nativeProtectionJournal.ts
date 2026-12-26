import { terminalKeys, terminalPending } from "./nativeStopTerminal";
import { randomBytes } from "node:crypto";
import type { Client, InStatement } from "@libsql/client";
import { quantEnvironment } from "../quant/environment";
import { validateExchangePositions } from "../utils/positionStateUtils";
import type { IExchangeClient } from "./exchangeClient";
import type { ProtectiveStopDetails } from "./protectiveStopDetails";

export const nativeProtectionPrefix = "safety:native_stop:";
const ready = new WeakMap<Client, Promise<void>>();

// Earlier builds closed unidentified submissions after two negative reads.
// Only those exact audit records can reopen an intent. A rejected POST has no such audit.
const legacyFlat = `status='closed' AND order_id IS NULL AND EXISTS (
  SELECT 1 FROM system_config a WHERE a.key='safety:native_flat_audit:' || client_id
    AND json_extract(a.value,'$.reason')='unidentified_after_reduction')`;

export async function restoreFlatProtectionPointers(db: Client, environment: string) {
  if (!environment.startsWith("binance:")) return;
  const records = await db.execute({sql: `SELECT client_id FROM native_protection_intents
    WHERE environment=? AND ${legacyFlat}`, args:[environment]});
  for (const {client_id} of records.rows) {
    const tx = await db.transaction("write");
    try {
      const row = (await tx.execute({sql: `SELECT n.*,a.value FROM native_protection_intents n
        JOIN system_config a ON a.key='safety:native_flat_audit:' || n.client_id
        WHERE n.client_id=? AND n.environment=? AND n.status='closed' AND n.order_id IS NULL`,
        args:[client_id, environment]})).rows[0];
      if (!row) continue;
      const audit = JSON.parse(String(row.value));
      if (audit.environment !== environment || audit.contract !== row.contract || audit.side !== row.side ||
          audit.pending?.clientOrderId !== client_id || audit.pending.price !== row.price ||
          audit.pending.id || audit.pending.operation || !audit.closeId || !audit.positionUid ||
          audit.reason !== "unidentified_after_reduction" || quantEnvironment().id !== environment)
        throw new Error("旧止损核销证据归属不明，暂停恢复");
      const key = nativeProtectionPrefix + row.contract + ":" + row.side;
      // Never overwrite a newer lifecycle's protection. The read gate still sees this unresolved audit.
      const inserted = await tx.execute({sql:"INSERT OR IGNORE INTO system_config(key,value,updated_at) VALUES(?,?,?)",
        args:[key, JSON.stringify({environment, contract:row.contract, side:row.side, pending:audit.pending,
          cleanupPending:true, flatCheck:{closeId:audit.closeId, at:audit.checkedAt}}),new Date().toISOString()]});
      if (!inserted.rowsAffected) continue;
      await tx.execute({sql:"UPDATE native_protection_intents SET status='submitted',updated_at=? WHERE client_id=?",
        args:[Date.now(),client_id]});
      await tx.commit();
    } finally { tx.close(); }
  }
}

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
    WHERE environment=? AND contract=? AND order_id=? AND (side=? OR ?='unknown') AND status<>'closed'`,
    args: [Date.now(), environment, details.contract, details.id, details.side, details.side] });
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
  if (status === "verified") {
    const keys = terminalKeys(state.environment, state.contract, state.side, state.id);
    if (terminalPending(keys)) throw new Error("原生止损已有终态，拒绝陈旧活动回执");
    // Guard the pointer and its journal promotion in one write batch. A cancellation
    // may have committed after the exchange read, or before the ID was bound.
    statements[0] = {
      sql: `INSERT INTO system_config(key,value,updated_at) SELECT ?,?,?
        WHERE NOT EXISTS (SELECT 1 FROM system_config WHERE key IN (?,?,?) AND value=?)
        AND NOT EXISTS (SELECT 1 FROM native_protection_intents WHERE client_id=? AND status='closed')
        ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`,
      args: [key, JSON.stringify(state), new Date().toISOString(), ...keys, state.id, intent?.clientOrderId ?? null],
    };
  }
  if (intent?.clientOrderId && status) {
    const stored = await db.execute({ sql: "SELECT environment,contract,side FROM native_protection_intents WHERE client_id=?", args: [intent.clientOrderId] });
    const row = stored.rows[0];
    if (!row || row.environment !== quantEnvironment().id || row.contract !== state.contract || row.side !== state.side)
      throw new Error("原生保护提交日志缺失或归属不一致，保留待核对状态");
    statements.push({ sql: "UPDATE native_protection_intents SET order_id=COALESCE(?,order_id),status=?,updated_at=? WHERE client_id=? AND environment=? AND status<>'closed' AND changes()=1",
      args: [intent.id || null, status, Date.now(), intent.clientOrderId, quantEnvironment().id] });
    if (status === "closed" && state.rejected?.clientOrderId === intent.clientOrderId)
      statements.push(nativeProtectionStateWrite("safety:native_rejection:" + intent.clientOrderId, {
        ...state.rejected, environment: row.environment, contract: row.contract, side: row.side, rejectedAt: Date.now(),
      }));
  }
  const result = await db.batch(statements, "write");
  if (status === "verified" && result.some(row => row.rowsAffected !== 1))
    throw new Error("原生止损已有终态，拒绝陈旧活动回执");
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
  const records = table.rows.length ? (await db.execute(`SELECT * FROM native_protection_intents
    WHERE status IN ('submitted','identified') OR (${legacyFlat}) ORDER BY created_at`)).rows : [];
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

/** Record the reduction separately. No number of negative lookups proves a terminal stop. */
export async function recordFlatSubmission(db: Client, client: IExchangeClient, environment: string,
    key: string, raw: string): Promise<boolean> {
  const state = JSON.parse(raw);
  const { contract, side, pending } = state;
  if (state.flatCheck || !environment.startsWith("binance:") || state.environment !== environment || !state.cleanupPending ||
      key !== nativeProtectionPrefix + contract + ":" + side || !/^[A-Z0-9]+_USDT$/.test(contract) ||
      !["long","short"].includes(side) || state.id || state.retiredIds?.length || pending?.id ||
      pending?.operation || !pending?.clientOrderId || !client.getOpenConditionalOrders) return false;
  const symbol = contract.slice(0, -5);
  const orders = await client.getOpenOrders(contract);
  const conditional = await client.getOpenConditionalOrders(contract);
  if (!Array.isArray(orders) || orders.length || !Array.isArray(conditional) || conditional.length) return false;
  const fresh = await client.getPositions(2, { forceRefresh: true });
  validateExchangePositions(fresh);
  if (fresh.some(p => Number(p.size) !== 0 && (typeof p.contract !== "string" ||
      !/^[A-Z0-9]+_USDT$/.test(p.contract) || p.contract === contract))) return false;
  const tx = await db.transaction("write");
  try {
    const tables = new Set((await tx.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map(r => r.name));
    // orderJournal also loads position addition and native stop maintenance.
    // Keep journal initialization independent of that execution graph.
    const { pendingQuantOrders } = await import("../quant/orderJournal");
    if (!tables.has("quant_order_intents") || (await pendingQuantOrders(tx, symbol)).length) return false;
    if (tables.has("llm_resting_orders") && (await tx.execute({
      sql: "SELECT 1 FROM llm_resting_orders WHERE symbol=? AND status IN ('open','preparing','uncertain')",
      args: [symbol],
    })).rows.length) return false;
    const evidence = await tx.execute({
      sql: `SELECT q.order_id,t.position_uid,t.quantity FROM quant_order_intents q JOIN native_protection_intents n ON q.environment=n.environment
        JOIN trades t ON t.order_id=q.order_id AND t.symbol=q.symbol AND t.side=n.side
          AND t.position_uid=json_extract(q.context_json,'$.position.position_uid')
          AND t.type='close' AND t.status='filled' AND t.quantity>0
        JOIN system_config s ON s.key=? AND s.value=?
        WHERE n.client_id=? AND n.environment=? AND n.contract=? AND n.side=? AND n.price=?
          AND n.status='submitted' AND n.order_id IS NULL AND q.symbol=? AND q.action='close'
          AND q.status='completed' AND q.order_id IS NOT NULL
          AND q.created_at>=strftime('%Y-%m-%dT%H:%M:%fZ',n.created_at/1000.0,'unixepoch')
          AND json_extract(q.request_json,'$.contract')=n.contract AND json_type(q.request_json,'$.reduceOnly')='true'
          AND json_type(q.request_json,'$.size') IN ('integer','real')
          AND json_extract(q.request_json,'$.size') * ? >= t.quantity - 1e-8
          AND NOT EXISTS (SELECT 1 FROM positions WHERE symbol=q.symbol AND ABS(CAST(quantity AS REAL))>0)
        ORDER BY q.created_at DESC LIMIT 1`,
      args: [key, raw, pending.clientOrderId, environment, contract, side, pending.price, symbol, side === "long" ? -1 : 1],
    });
    const closeId = evidence.rows[0]?.order_id;
    if (!closeId || quantEnvironment().id !== environment) return false;
    const now = Date.now();
    await tx.execute(nativeProtectionStateWrite(key, { ...state, flatCheck: { closeId, at: now } }));
    await tx.execute(nativeProtectionStateWrite("safety:native_flat_audit:" + pending.clientOrderId, {
      environment, contract, side, pending, closeId, checkedAt: now,
      positionUid: evidence.rows[0].position_uid, closedQuantity: evidence.rows[0].quantity,
      reason: "unidentified_after_reduction", localQuantity: 0, exchangeQuantity: 0, orders: 0, conditional: 0,
    }));
    await tx.commit();
    return true;
  } finally { tx.close(); }
}
