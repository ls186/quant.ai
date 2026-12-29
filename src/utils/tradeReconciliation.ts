import { captureTradeExecutionState, tryAcquirePositionReconciliation } from "./tradeExecutionLock";
import type { Client } from "@libsql/client";
import type { InternalOrderStatus } from "./orderUtils";
import { getChinaTimeISO } from "./timeUtils";
import { stampCloseTradeAttribution } from "../services/tradeSourceAttribution";
import { clearClosedPositionAuxState, validateExchangePositions } from "./positionStateUtils";
import { quantEnvironment, readExecutionEnvironmentBinding } from "../quant/environment";
import { readTokenizedStockExecutionOwnership } from "../services/tokenizedStockOrderOwnership";
import { buildExchangePositionKey, normalizeExchangeName } from "./positionProfiles";
import { settleOwnedPositionChange } from "../quant/fillReconciliation";
import { recoverQuantOrders } from "../quant/orderRecovery";
import { pendingQuantOrders } from "../quant/orderJournal";
import { singleEntryCost } from '../quant/singleEntryCost';
import { distinctFills } from "../services/fillOwnership";
import { recoverPositionCycleCandidateLinks } from "../scanner/utils/positionCycleRecovery";
import { ensurePositionCycleCandidateTable } from "../scanner/utils/positionCycleCandidateSchema";
import { buildExternalManualIntentNote, isUsEquityExchangeSymbol } from "../services/externalPositionPolicy";
import { retryInvalidatedPositionRead } from "../services/exchangeReadFailure";

async function persistReconciledExchangeFills(params: {
  dbClient: Client;
  contract: string;
  positionUid: string;
  riskProfile: string;
  tradeType: "open" | "close";
  fills: any[];
}): Promise<void> {
  const { dbClient, contract, positionUid, riskProfile, tradeType, fills } = params;
  if (!positionUid || !fills.length) return;
  try {
    const hasTable = (await dbClient.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='quant_exchange_fills'")).rows.length > 0;
    if (!hasTable) return;
    const binding = await readExecutionEnvironmentBinding(dbClient);
    if (!binding?.id || binding.id !== quantEnvironment().id) return;
    for (const f of fills) {
      if (
        !f ||
        !f.id ||
        !f.orderId ||
        String(f.contract || "") !== contract ||
        f.feeCurrency !== "USDT" ||
        !Number.isFinite(Number(f.quantity)) ||
        !(Number(f.quantity) > 0) ||
        !Number.isFinite(Number(f.price)) ||
        !(Number(f.price) > 0) ||
        !Number.isFinite(Number(f.fee)) ||
        !Number.isSafeInteger(Number(f.timestamp))
      ) {
        continue;
      }
      const existing = await dbClient.execute({
        sql: "SELECT 1 FROM quant_exchange_fills WHERE environment=? AND contract=? AND fill_id=? LIMIT 1",
        args: [binding.id, contract, String(f.id)],
      });
      if (existing.rows.length > 0) continue;
      const fillPnl =
        tradeType === "close" && typeof f.realizedPnl === "number" && Number.isFinite(f.realizedPnl)
          ? Number((f.realizedPnl - Number(f.fee)).toFixed(8))
          : null;
      await dbClient.execute({
        sql: "INSERT INTO quant_exchange_fills(environment,contract,fill_id,position_uid,order_id,payload,timestamp,risk_profile,type,pnl) VALUES(?,?,?,?,?,?,?,?,?,?)",
        args: [
          binding.id,
          contract,
          String(f.id),
          positionUid,
          String(f.orderId),
          JSON.stringify(f),
          Number(f.timestamp),
          riskProfile,
          tradeType,
          fillPnl,
        ],
      });
    }
  } catch (err) {
    console.warn(`[tradeReconciliation] 写入 quant_exchange_fills 跳过 (${contract} ${positionUid}):`, String(err));
  }
}

// Read before taking a local position snapshot. A pending order may already have
// filled on the exchange while its owner is still waiting for the status poll.
async function restingOwners(db: Client) {
  const present = await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='llm_resting_orders'");
  if (!present.rows.length) return new Set<string>();
  const result = await db.execute({
    sql: "SELECT DISTINCT symbol FROM llm_resting_orders WHERE environment=? AND status IN ('preparing','uncertain','open')",
    args: [quantEnvironment().id],
  });
  return new Set(result.rows.map(r => normalizeSymbol(String(r.symbol))));
}

export interface TradeReconciliationInput {
  dbClient: Client;
  exchangeClient: any;
  orderId: string;
  symbol: string;
  side: "long" | "short";
  type: "open" | "close";
  exchangeOrderStatus?: string;
  internalOrderStatus: InternalOrderStatus;
  dbTradeStatus: "pending" | "filled" | "cancelled";
  localPositionStatus: "open" | "closed";
  localPositionSize: number;
  details?: Record<string, unknown>;
  exchangePositions?: any[];
}

export interface InconsistentTradeReconciliation {
  id: number;
  orderId: string;
  symbol: string;
  side: string;
  type: string;
  exchangeOrderStatus?: string;
  internalOrderStatus: string;
  dbTradeStatus: string;
  exchangePositionStatus: string;
  exchangePositionSize: number;
  exchangePositionSide?: string;
  localPositionStatus: string;
  localPositionSize: number;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface TradeReconciliationRepairResult {
  reconciliationId: number;
  symbol: string;
  action: "upsert_local_position" | "delete_local_position" | "noop";
  repaired: boolean;
  exchangePositionStatus: string;
  exchangePositionSize: number;
  exchangePositionSide?: string;
  localBefore?: Record<string, unknown>;
  localAfter?: Record<string, unknown>;
  reason?: string;
}

export interface PositionReconciliationResult {
  symbol: string;
  action: "upsert_local_position" | "delete_local_position" | "noop";
  repaired: boolean;
  reason: string;
  exchangePositionStatus: "open" | "closed";
  exchangePositionSize: number;
  exchangePositionSide?: "long" | "short";
  localBefore?: Record<string, unknown>;
  localAfter?: Record<string, unknown>;
}

const CREATE_TRADE_RECONCILIATIONS_SQL = `
CREATE TABLE IF NOT EXISTS trade_reconciliations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  type TEXT NOT NULL,
  exchange_order_status TEXT,
  internal_order_status TEXT NOT NULL,
  db_trade_status TEXT NOT NULL,
  exchange_position_status TEXT NOT NULL,
  exchange_position_size REAL NOT NULL DEFAULT 0,
  exchange_position_side TEXT,
  local_position_status TEXT NOT NULL,
  local_position_size REAL NOT NULL DEFAULT 0,
  consistent INTEGER NOT NULL DEFAULT 0,
  details TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_trade_reconciliations_order_id ON trade_reconciliations(order_id);
CREATE INDEX IF NOT EXISTS idx_trade_reconciliations_symbol_created ON trade_reconciliations(symbol, created_at DESC);
`;
const logicalPositionColumnsReady = new WeakMap<Client, Promise<void>>();
const positionActionIntentTablesReady = new WeakMap<Client, Promise<void>>();

const CREATE_POSITION_ACTION_INTENTS_SQL = `
CREATE TABLE IF NOT EXISTS position_action_intents (
  intent_id TEXT PRIMARY KEY,
  exchange_position_key TEXT NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  action TEXT NOT NULL,
  status TEXT NOT NULL,
  source TEXT,
  order_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_position_action_intents_active
  ON position_action_intents(status, expires_at, exchange_position_key);
`;

async function ensurePositionActionIntentTable(dbClient: Client): Promise<void> {
  const cached = positionActionIntentTablesReady.get(dbClient);
  if (cached) return cached;
  const ready = dbClient
    .executeMultiple(CREATE_POSITION_ACTION_INTENTS_SQL)
    .then(() => undefined)
    .catch((error) => {
      positionActionIntentTablesReady.delete(dbClient);
      throw error;
    });
  positionActionIntentTablesReady.set(dbClient, ready);
  return ready;
}

export async function beginPositionActionIntent(params: {
  dbClient: Client;
  intentId: string;
  exchange: string;
  symbol: string;
  side: "long" | "short";
  action: "open" | "close";
  source?: string;
  ttlMs?: number;
}): Promise<void> {
  await ensurePositionActionIntentTable(params.dbClient);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + Math.max(30_000, params.ttlMs || 120_000)).toISOString();
  const exchangePositionKey = buildExchangePositionKey({
    exchange: params.exchange,
    symbol: params.symbol,
    side: params.side,
  });
  await params.dbClient.execute({
    sql: `INSERT INTO position_action_intents
		      (intent_id, exchange_position_key, symbol, side, action, status, source,
		       order_id, created_at, updated_at, expires_at)
		      VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL, ?, ?, ?)
		      ON CONFLICT(intent_id) DO UPDATE SET
		        status = 'pending', source = excluded.source, updated_at = excluded.updated_at,
		        expires_at = excluded.expires_at`,
    args: [params.intentId, exchangePositionKey, normalizeSymbol(params.symbol), params.side, params.action, params.source || null, now.toISOString(), now.toISOString(), expiresAt],
  });
}

export async function updatePositionActionIntent(params: {
  dbClient: Client;
  intentId: string;
  status: "pending" | "filled" | "uncertain" | "committed" | "failed";
  orderId?: string | null;
  ttlMs?: number;
}): Promise<void> {
  await ensurePositionActionIntentTable(params.dbClient);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + Math.max(30_000, params.ttlMs || 120_000)).toISOString();
  await params.dbClient.execute({
    sql: `UPDATE position_action_intents
		      SET status = ?, order_id = COALESCE(?, order_id), updated_at = ?, expires_at = ?
		      WHERE intent_id = ?`,
    args: [params.status, params.orderId || null, now.toISOString(), expiresAt, params.intentId],
  });
}

async function loadActivePositionActionIntentSymbols(dbClient: Client): Promise<Set<string>> {
  await ensurePositionActionIntentTable(dbClient);
  const now = new Date().toISOString();
  const candidates = await dbClient.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='position_cycle_candidates'");
  if (candidates.rows.length) await ensurePositionCycleCandidateTable(dbClient);
  await dbClient.execute({
    sql: "DELETE FROM position_action_intents WHERE expires_at <= ? AND status IN ('committed','failed')" +
      (candidates.rows.length ? ` AND NOT EXISTS(SELECT 1 FROM position_cycle_candidates c WHERE c.symbol=position_action_intents.symbol
        AND c.status IN ('created','promoted_to_llm') AND c.claim_token IS NOT NULL AND c.claim_token<>'')` : ""),
    args: [now],
  });
  const result = await dbClient.execute({
    sql: `SELECT DISTINCT symbol
		      FROM position_action_intents
      WHERE status IN ('pending', 'filled', 'uncertain')`,
    args: [],
  });
  return new Set(result.rows.map((row: any) => normalizeSymbol(String(row.symbol || ""))));
}

function toFiniteNumber(value: unknown): number {
  const parsed = Number.parseFloat(String(value ?? "0"));
  return Number.isFinite(parsed) ? parsed : 0;
}

function sameSize(left: number, right: number): boolean {
  return Math.abs(left - right) < 1e-10;
}

function samePrice(left: number, right: number): boolean {
  if (left <= 0 || right <= 0) return true;
  const diff = Math.abs(left - right);
  return diff <= Math.max(1e-8, Math.abs(right) * 0.0001);
}

function normalizeSymbol(symbol: string): string {
  return symbol
    .trim()
    .toUpperCase()
    .replace(/-USDT-SWAP$/i, "")
    .replace(/[-_]USDT$/i, "")
    .replace(/USDT$/i, "");
}

function getPositionSymbol(position: any): string {
  return normalizeSymbol(String(position?.contract || position?.symbol || ""));
}

function getActiveExchangePosition(positions: any[], symbol: string, side?: "long" | "short"): any | undefined {
  const normalized = normalizeSymbol(symbol);
  return (positions || []).find((position: any) => {
    const rawSize = toFiniteNumber(position?.size);
    const positionSide = String(position?.positionSide || position?.posSide || "").toLowerCase();
    const detectedSide = positionSide === "short" || rawSize < 0 ? "short" : "long";
    return getPositionSymbol(position) === normalized && (!side || detectedSide === side) && Math.abs(rawSize) > 0;
  });
}

function buildExchangePositionState(exchangePosition: any): {
  status: "open" | "closed";
  size: number;
  side?: "long" | "short";
  entryPrice: number;
  currentPrice: number;
  liquidationPrice: number;
  unrealizedPnl: number;
  leverage: number;
} {
  if (!exchangePosition) {
    return {
      status: "closed",
      size: 0,
      entryPrice: 0,
      currentPrice: 0,
      liquidationPrice: 0,
      unrealizedPnl: 0,
      leverage: 1,
    };
  }

  const rawSize = toFiniteNumber(exchangePosition.size);
  const positionSide = String(exchangePosition.positionSide || exchangePosition.posSide || "").toLowerCase();
  const entryPrice = toFiniteNumber(exchangePosition.entryPrice ?? exchangePosition.entry_price ?? exchangePosition.avgEntryPrice);
  const currentPrice = toFiniteNumber(exchangePosition.markPrice ?? exchangePosition.mark_price ?? exchangePosition.currentPrice);
  const liquidationPrice = toFiniteNumber(exchangePosition.liqPrice ?? exchangePosition.liquidationPrice ?? exchangePosition.liquidation_price);
  const unrealizedPnl = toFiniteNumber(exchangePosition.unrealisedPnl ?? exchangePosition.unrealizedPnl ?? exchangePosition.pnl);
  const leverage = Math.max(1, Number.parseInt(String(exchangePosition.leverage || "1"), 10) || 1);

  return {
    status: Math.abs(rawSize) > 0 ? "open" : "closed",
    size: Math.abs(rawSize),
    side: positionSide === "short" || rawSize < 0 ? "short" : "long",
    entryPrice,
    currentPrice,
    liquidationPrice,
    unrealizedPnl,
    leverage,
  };
}

function logicalEntryPrice(row: any, exchangeEntry: number, syncExchangeEntry = false): number {
  if (syncExchangeEntry && exchangeEntry > 0) return exchangeEntry;
  const entry = toFiniteNumber(row.entry_price);
  const src = String(row.source || "").toLowerCase();
  // 正式逻辑仓成本来自自己的成交；对账补建仓、外部手动仓或发生外部加减仓时采用交易所聚合均价。
  return row.position_uid && src !== "reconciled" && src !== "exchange_manual" && entry > 0 ? entry : exchangeEntry;
}

async function updateReconciledRows(
  dbClient: Client,
  exchangeClient: any,
  rows: any[],
  state: ReturnType<typeof buildExchangePositionState>,
  exchange: string,
  key: string,
  options?: { syncExchangeEntry?: boolean },
): Promise<void> {
  const total = rows.reduce((sum, row) => sum + Math.abs(toFiniteNumber(row.quantity)), 0);
  const syncEntry = Boolean(options?.syncExchangeEntry && rows.length === 1);
  const needsOwnPnl = rows.some(row => !samePrice(logicalEntryPrice(row, state.entryPrice, syncEntry), state.entryPrice));
  let multiplier = 0;
  if (needsOwnPnl) {
    const info = await exchangeClient.getContractInfo(`${normalizeSymbol(String(rows[0].symbol))}_USDT`);
    multiplier = Number(info.quantoMultiplier ?? info.quanto_multiplier);
    if (!(Number.isFinite(multiplier) && multiplier > 0)) throw new Error("逻辑仓对账缺少有效合约乘数");
  }
  await dbClient.batch(rows.map(row => {
    const quantity = rows.length === 1 ? state.size : Math.abs(toFiniteNumber(row.quantity)) * state.size / total;
    const entry = logicalEntryPrice(row, state.entryPrice, syncEntry);
    const pnl = needsOwnPnl
      ? (state.side === "long" ? state.currentPrice - entry : entry - state.currentPrice) * quantity * multiplier
      : state.unrealizedPnl * quantity / state.size;
    return {
      sql: `UPDATE positions SET quantity = ?, entry_price = ?, current_price = ?, liquidation_price = ?,
            unrealized_pnl = ?, leverage = ?, side = ?, exchange = ?, exchange_position_key = ? WHERE id = ?`,
      args: [quantity, entry, state.currentPrice, state.liquidationPrice, pnl, state.leverage, state.side!, exchange, key, row.id],
    };
  }), "write");
}

/**
 * 幂等补录交易所侧外部成交明细（外部新开仓、外部加仓、外部部分减仓）到 trades 表，
 * 按 (order_id, type) 去重，确保 K 线 B/S 标记与交易明细完整。
 */
async function backfillExternalCryptoFills(params: {
  dbClient: Client;
  exchangeClient: any;
  symbol: string;
  side: "long" | "short";
  tradeType: "open" | "close";
  soleOwner?: Record<string,unknown>;
  positionUid: string | null;
  leverage: number;
  weightedEntry: number;
  riskProfile?: string;
  timeHorizon?: string;
  startTimeMs: number;
}): Promise<number> {
  const { dbClient, exchangeClient, symbol, side, tradeType, positionUid, leverage, weightedEntry, startTimeMs } = params;
  if (typeof exchangeClient?.getExecutionFills !== "function") return 0;
  try {
    const contract = `${symbol}_USDT`;
    const fills = await exchangeClient.getExecutionFills(contract, { startTime: startTimeMs, endTime: Date.now() + 60_000 });
    const wantOrderSide = tradeType === "open"
      ? (side === "long" ? "buy" : "sell")
      : (side === "long" ? "sell" : "buy");
    const matched = (Array.isArray(fills) ? fills : []).filter((f: any) =>
      String(f?.side || "").toLowerCase() === wantOrderSide &&
      (f?.positionSide === side || f?.positionSide === "net" || !f?.positionSide) &&
      Number(f?.quantity) > 0 &&
      Number(f?.timestamp || 0) >= startTimeMs
    );
    if (!matched.length) return 0;

    const byOrder = new Map<string, any[]>();
    for (const f of distinctFills<any>(matched)) {
      const oid = String(f.orderId || f.id || "");
      if (!oid) continue;
      const arr = byOrder.get(oid) || [];
      arr.push(f);
      byOrder.set(oid, arr);
    }

    const dir = side === "long" ? 1 : -1;
    let multiplier = 1;
    if (tradeType === "close" && typeof exchangeClient?.getContractInfo === "function") {
      try {
        const info = await exchangeClient.getContractInfo(contract);
        const m = Number(info?.quantoMultiplier ?? info?.quanto_multiplier ?? 1);
        if (Number.isFinite(m) && m > 0) multiplier = m;
      } catch { /* fallback to 1 when contract info unavailable */ }
    }
    let inserted = 0;
    for (const [oid, orderFills] of byOrder.entries()) {
      const dup = await dbClient.execute({
        sql: "SELECT 1 FROM trades WHERE symbol=? AND order_id = ? AND type = ? LIMIT 1",
        args: [symbol, oid, tradeType],
      });
      if (dup.rows.length > 0) continue;
      let qty = 0;
      let notional = 0;
      let fee = 0;
      let realizedSum = 0;
      let hasRealized = false;
      let maxTs = 0;
      for (const f of orderFills) {
        const fq = Math.abs(Number(f.quantity || 0));
        const fp = Number(f.price || 0);
        qty += fq;
        notional += fq * fp;
        fee += Number(f.fee || 0);
        if (typeof f.realizedPnl === "number" && Number.isFinite(f.realizedPnl)) {
          realizedSum += f.realizedPnl;
          hasRealized = true;
        }
        if (Number(f.timestamp || 0) > maxTs) maxTs = Number(f.timestamp);
      }
      if (!(qty > 0)) continue;
      const avgPrice = notional / qty;
      if (tradeType === "close" && params.soleOwner) {
        const entry = await singleEntryCost(dbClient,params.soleOwner,qty);
        if (entry) fee += entry.fee * qty / entry.quantity;
      }
      const netPnl = tradeType === "close"
        ? Number(((hasRealized ? realizedSum : (avgPrice - weightedEntry) * qty * multiplier * dir) - fee).toFixed(6))
        : null;
      const tsIso = getChinaTimeISO(maxTs > 0 ? maxTs : Date.now());
      await dbClient.execute({
        sql: `INSERT INTO trades (
          order_id, symbol, position_uid, time_horizon, risk_profile, side, type,
          price, quantity, leverage, pnl, fee, timestamp, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'filled')`,
        args: [
          oid,
          symbol,
          positionUid,
          params.timeHorizon || params.riskProfile || "medium_term",
          params.riskProfile || "medium_term",
          side,
          tradeType,
          Number(avgPrice.toFixed(6)),
          Number(qty.toFixed(8)),
          leverage,
          netPnl,
          Number(fee.toFixed(6)),
          tsIso,
        ],
      });
      if (tradeType === "close" && positionUid) {
        await stampCloseTradeAttribution(dbClient, {
          orderId: oid,
          positionUid,
          orderSource: params.soleOwner?.source,
          openedStrategy: params.soleOwner?.opened_strategy,
        }).catch(() => {});
        if (params.soleOwner) {
          await persistReconciledExchangeFills({
            dbClient,
            contract,
            positionUid,
            riskProfile: params.riskProfile || "medium_term",
            tradeType: "close",
            fills: orderFills,
          });
        }
      }
      inserted++;
    }
    return inserted;
  } catch (err) {
    console.warn(`[tradeReconciliation] 交易所外部 ${tradeType} 成交补录失败 (${symbol}):`, String(err));
    return 0;
  }
}

async function applyExchangeStateToLocalPosition(params: {
  dbClient: Client;
  symbol: string;
  side: "long" | "short";
  exchangeState: ReturnType<typeof buildExchangePositionState>;
  localBefore?: Record<string, unknown>;
  exchangeClient: any;
}): Promise<Pick<PositionReconciliationResult, "action" | "repaired" | "localAfter"> & { reason?: string }> {
  const { dbClient, symbol, side, exchangeState, localBefore } = params;
  const now = getChinaTimeISO();
  const exchange = normalizeExchangeName(process.env.EXCHANGE);
  const exchangePositionKey = buildExchangePositionKey({ exchange, symbol, side });

  const before = await dbClient.execute({ sql: "SELECT * FROM positions WHERE symbol=? AND side=? AND ABS(CAST(quantity AS REAL))>0", args: [symbol, side] });
  if (!sameSize(before.rows.reduce((n, r) => n + Math.abs(Number(r.quantity)), 0), exchangeState.size)) {
    const settlement = await settleOwnedPositionChange({ dbClient, exchangeClient: params.exchangeClient, locals: before.rows, exchangeSize: exchangeState.size });
    if (settlement.handled) {
      const after = await dbClient.execute({ sql: "SELECT * FROM positions WHERE symbol=? AND side=?", args: [symbol, side] });
      return { action: settlement.settled ? (exchangeState.size ? "upsert_local_position" : "delete_local_position") : "noop",
        repaired: settlement.settled, reason: settlement.reason, localAfter: after.rows[0] ? { ...after.rows[0] } : undefined };
    }
  }

  if (exchangeState.status === "closed") {
    await dbClient.execute({
      sql: "DELETE FROM positions WHERE symbol = ? AND side = ? AND ABS(CAST(quantity AS REAL)) > 0",
      args: [symbol, side],
    });
    const remaining = await dbClient.execute({
      sql: "SELECT COUNT(*) AS count FROM positions WHERE symbol = ? AND ABS(CAST(quantity AS REAL)) > 0",
      args: [symbol],
    });
    if (Number((remaining.rows[0] as any)?.count || 0) === 0) {
      await clearClosedPositionAuxState({ dbClient, symbol, resetFunding: true });
    }
  } else if (exchangeState.side) {
    const entryOrderId = typeof localBefore?.entry_order_id === "string" && localBefore.entry_order_id
      ? localBefore.entry_order_id
      : `reconciled-${symbol}-${Date.now()}`;
    const openedAt = typeof localBefore?.opened_at === "string" && localBefore.opened_at
      ? localBefore.opened_at
      : now;
    const localRowsResult = await dbClient.execute({
      sql: `SELECT *
            FROM positions
            WHERE symbol = ? AND side = ? AND ABS(CAST(quantity AS REAL)) > 0
            ORDER BY opened_at ASC, id ASC`,
      args: [symbol, exchangeState.side],
    });
    const localRows = (localRowsResult.rows || []) as any[];
    if (localRows.length > 0) {
      await updateReconciledRows(dbClient, params.exchangeClient, localRows, exchangeState, exchange, exchangePositionKey);
    } else if (localBefore) {
      await dbClient.execute({
        sql: `UPDATE positions
              SET quantity = ?, entry_price = ?, current_price = ?, liquidation_price = ?,
                  unrealized_pnl = ?, leverage = ?, side = ?, exchange = ?, exchange_position_key = ?
              WHERE symbol = ? AND side = ? AND ABS(CAST(quantity AS REAL)) > 0`,
        args: [
          exchangeState.size,
          exchangeState.entryPrice,
          exchangeState.currentPrice,
          exchangeState.liquidationPrice,
          exchangeState.unrealizedPnl,
          exchangeState.leverage,
          exchangeState.side,
          exchange,
          exchangePositionKey,
          symbol,
          side,
        ],
      });
    } else {
      await dbClient.execute({
        sql: `INSERT INTO positions
              (position_uid, exchange, exchange_position_key, symbol, quantity, entry_price, current_price,
               liquidation_price, unrealized_pnl, leverage, side, entry_order_id, opened_at,
               time_horizon, risk_profile, source)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          entryOrderId,
          exchange,
          exchangePositionKey,
          symbol,
          exchangeState.size,
          exchangeState.entryPrice,
          exchangeState.currentPrice,
          exchangeState.liquidationPrice,
          exchangeState.unrealizedPnl,
          exchangeState.leverage,
          exchangeState.side,
          entryOrderId,
          openedAt,
          "medium_term",
          "medium_term",
          "reconciled",
        ],
      });
    }
  }

  const afterResult = await dbClient.execute({
    sql: `SELECT *
          FROM positions
          WHERE symbol = ? AND side = ? AND ABS(CAST(quantity AS REAL)) > 0
          ORDER BY opened_at ASC, id ASC
          `,
    args: [symbol, side],
  });
  const aggregateSize = (afterResult.rows || []).reduce(
    (sum, row: any) => sum + Math.abs(toFiniteNumber(row.quantity)),
    0,
  );
  const localAfter = afterResult.rows.length > 1
    ? {
        exchangePositionKey,
        aggregateSize,
        positions: afterResult.rows.map((row) => ({ ...(row as any) })),
      }
    : afterResult.rows[0] ? { ...(afterResult.rows[0] as any) } : undefined;

  return {
    action: exchangeState.status === "closed" ? "delete_local_position" : "upsert_local_position",
    repaired: true,
    localAfter,
  };
}

async function insertAgentDecisionAudit(params: {
  dbClient: Client;
  reconciliation: InconsistentTradeReconciliation;
  repair: TradeReconciliationRepairResult;
}): Promise<void> {
  const now = getChinaTimeISO();
  await params.dbClient.execute(`
    CREATE TABLE IF NOT EXISTS agent_decisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL,
      iteration INTEGER NOT NULL,
      market_analysis TEXT NOT NULL,
      decision TEXT NOT NULL,
      actions_taken TEXT NOT NULL,
      account_value REAL NOT NULL,
      positions_count INTEGER NOT NULL
    )
  `);
  await params.dbClient.execute({
    sql: `INSERT INTO agent_decisions
          (timestamp, iteration, market_analysis, decision, actions_taken, account_value, positions_count)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [
      now,
      0,
      JSON.stringify({
        source: "trade_reconciliation_auto_repair",
        reconciliationId: params.reconciliation.id,
        symbol: params.reconciliation.symbol,
        orderId: params.reconciliation.orderId,
        detectedAt: params.reconciliation.createdAt,
        exchange: {
          status: params.reconciliation.exchangePositionStatus,
          size: params.reconciliation.exchangePositionSize,
          side: params.reconciliation.exchangePositionSide,
        },
        local: {
          status: params.reconciliation.localPositionStatus,
          size: params.reconciliation.localPositionSize,
        },
      }),
      params.repair.repaired
        ? "自动对账修正：以交易所持仓状态为准更新本地 positions"
        : "自动对账检查：未执行本地修正",
      JSON.stringify({
        action: params.repair.action,
        repaired: params.repair.repaired,
        reason: params.repair.reason,
        localBefore: params.repair.localBefore,
        localAfter: params.repair.localAfter,
        exchangePositionStatus: params.repair.exchangePositionStatus,
        exchangePositionSize: params.repair.exchangePositionSize,
        exchangePositionSide: params.repair.exchangePositionSide,
      }),
      0,
      0,
    ],
  });
}

async function insertPositionScanAudit(params: {
  dbClient: Client;
  result: PositionReconciliationResult;
}): Promise<void> {
  const now = getChinaTimeISO();
  await params.dbClient.execute(`
    CREATE TABLE IF NOT EXISTS agent_decisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL,
      iteration INTEGER NOT NULL,
      market_analysis TEXT NOT NULL,
      decision TEXT NOT NULL,
      actions_taken TEXT NOT NULL,
      account_value REAL NOT NULL,
      positions_count INTEGER NOT NULL
    )
  `);
  await params.dbClient.execute({
    sql: `INSERT INTO agent_decisions
          (timestamp, iteration, market_analysis, decision, actions_taken, account_value, positions_count)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [
      now,
      0,
      JSON.stringify({
        source: "full_position_reconciliation",
        symbol: params.result.symbol,
        exchange: {
          status: params.result.exchangePositionStatus,
          size: params.result.exchangePositionSize,
          side: params.result.exchangePositionSide,
        },
        localBefore: params.result.localBefore,
      }),
      params.result.repaired
        ? "自动全量持仓对账修正：以交易所持仓状态为准更新本地 positions"
        : "自动全量持仓对账检查：未执行本地修正",
      JSON.stringify(params.result),
      0,
      0,
    ],
  });
}

export async function ensureTradeReconciliationTable(dbClient: Client): Promise<void> {
  await dbClient.executeMultiple(CREATE_TRADE_RECONCILIATIONS_SQL);
}

export async function recordTradeReconciliation(input: TradeReconciliationInput): Promise<{
  id?: bigint | number;
  consistent: boolean;
  exchangePositionSize: number;
}> {
  await ensureTradeReconciliationTable(input.dbClient);

  const positions = input.exchangePositions ?? await retryInvalidatedPositionRead<any[]>(
    () => input.exchangeClient.getPositions(2, { forceRefresh: true }),
    { maxAttempts: 3 },
  );
  const exchangePosition = getActiveExchangePosition(positions, input.symbol, input.side);

  const rawExchangeSize = toFiniteNumber(exchangePosition?.size);
  const exchangePositionSize = Math.abs(rawExchangeSize);
  const exchangePositionStatus = exchangePositionSize > 0 ? "open" : "closed";
  const exchangePositionSide = exchangePositionStatus === "open"
    ? (String(exchangePosition?.positionSide || exchangePosition?.posSide || "").toLowerCase() === "short" || rawExchangeSize < 0 ? "short" : "long")
    : undefined;
  const closedLogicalPositionUid = typeof input.details?.positionUid === "string" && input.details.positionUid
    ? String(input.details.positionUid)
    : "";

  const expectedClosed = input.type === "close" && input.localPositionStatus === "closed";
  const expectedOpen = input.type === "open" && input.localPositionStatus === "open";
  let duplicateLogicalPositionDetected = false;
  let aggregateLocalPositionSize: number | null = null;
  try {
    const localRows = await input.dbClient.execute({
      sql: `SELECT quantity, source FROM positions
			      WHERE symbol = ? AND side = ? AND ABS(CAST(quantity AS REAL)) > 0`,
      args: [normalizeSymbol(input.symbol), input.side],
    });
    aggregateLocalPositionSize = localRows.rows.reduce((sum, row: any) => sum + Math.abs(toFiniteNumber(row.quantity)), 0);
    const hasReconciled = localRows.rows.some((row: any) => String(row.source || "").toLowerCase() === "reconciled");
    const hasOwned = localRows.rows.some((row: any) => String(row.source || "").toLowerCase() !== "reconciled");
    duplicateLogicalPositionDetected = hasReconciled && hasOwned;
  } catch {
    // 中文注释：旧库初始化阶段可能尚无 positions 表，保持原有单笔对账行为。
  }

  const baseConsistent = expectedClosed
    ? exchangePositionStatus === "closed" || (!!closedLogicalPositionUid && exchangePositionSide === input.side)
    : expectedOpen
      ? exchangePositionStatus === "open"
        && exchangePositionSide === input.side
        && exchangePositionSize + 1e-10 >= input.localPositionSize
      : exchangePositionStatus === input.localPositionStatus
        && (exchangePositionStatus === "closed" || exchangePositionSize + 1e-10 >= input.localPositionSize);
  const consistent = baseConsistent && !duplicateLogicalPositionDetected;
  const reconciliationDetails = {
    ...(input.details || {}),
    aggregateLocalPositionSize,
    duplicateLogicalPositionDetected,
  };

  const result = await input.dbClient.execute({
    sql: `INSERT INTO trade_reconciliations (
            order_id, symbol, side, type,
            exchange_order_status, internal_order_status, db_trade_status,
            exchange_position_status, exchange_position_size, exchange_position_side,
            local_position_status, local_position_size, consistent, details, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      input.orderId,
      input.symbol,
      input.side,
      input.type,
      input.exchangeOrderStatus || null,
      input.internalOrderStatus,
      input.dbTradeStatus,
      exchangePositionStatus,
      exchangePositionSize,
      exchangePositionSide || null,
      input.localPositionStatus,
      input.localPositionSize,
      consistent ? 1 : 0,
      JSON.stringify(reconciliationDetails),
      getChinaTimeISO(),
    ],
  });

  return {
    id: result.lastInsertRowid,
    consistent,
    exchangePositionSize,
  };
}

export async function repairTradeReconciliationMismatch(params: {
  dbClient: Client;
  exchangeClient: any;
  reconciliation: InconsistentTradeReconciliation;
  exchangePositions?: any[];
}): Promise<TradeReconciliationRepairResult> {
  const candidateRecovery = await recoverPositionCycleCandidateLinks(params.dbClient, normalizeSymbol(params.reconciliation.symbol), params.exchangeClient);
  if (candidateRecovery.some(result => result.status === "pending")) return {
    reconciliationId: params.reconciliation.id, symbol: normalizeSymbol(params.reconciliation.symbol), action: "noop", repaired: false,
    exchangePositionStatus: params.reconciliation.exchangePositionStatus, exchangePositionSize: params.reconciliation.exchangePositionSize,
    reason: "中长期候选执行尚未核对完成，保留本地仓位凭据",
  };
  const snapshot = captureTradeExecutionState();
  const { dbClient, exchangeClient, reconciliation } = params;
  const symbol = normalizeSymbol(reconciliation.symbol);
  const release = tryAcquirePositionReconciliation(symbol, snapshot);
  if (!release) return {
    reconciliationId: reconciliation.id, symbol, action: "noop", repaired: false,
    exchangePositionStatus: reconciliation.exchangePositionStatus,
    exchangePositionSize: reconciliation.exchangePositionSize,
    reason: "交易正在执行，等待下一轮对账",
  };
  try {
    const side = String(reconciliation.side || "").toLowerCase() === "short" ? "short" : "long";
    const tokenized = await readTokenizedStockExecutionOwnership(dbClient, quantEnvironment().id);
    if (tokenized.legacySymbols.includes(symbol) || [...tokenized.pending, ...tokenized.positions].some(row => row.symbol === symbol))
      return { reconciliationId: reconciliation.id, symbol, action: "noop", repaired: false,
        exchangePositionStatus: reconciliation.exchangePositionStatus, exchangePositionSize: reconciliation.exchangePositionSize,
        reason: "美股代币合约由独立账本对账" };
    if ((await restingOwners(dbClient)).has(symbol)) return { reconciliationId: reconciliation.id, symbol, action: "noop", repaired: false,
      exchangePositionStatus: reconciliation.exchangePositionStatus, exchangePositionSize: reconciliation.exchangePositionSize, reason: "限价挂单等待成交核对" };
    if ((await pendingQuantOrders(dbClient, symbol)).length) return { reconciliationId: reconciliation.id, symbol, action: "noop", repaired: false,
      exchangePositionStatus: reconciliation.exchangePositionStatus, exchangePositionSize: reconciliation.exchangePositionSize, reason: "量化订单等待专用恢复，保留原仓位凭据" };
    await ensureLogicalPositionColumns(dbClient, normalizeExchangeName(process.env.EXCHANGE));
    const positions = candidateRecovery.length
      ? await retryInvalidatedPositionRead<any[]>(() => exchangeClient.getPositions(2, { forceRefresh: true }), { maxAttempts: 3 })
      : params.exchangePositions ?? await retryInvalidatedPositionRead<any[]>(() => exchangeClient.getPositions(2, { forceRefresh: true }), { maxAttempts: 3 });
    validateExchangePositions(positions);
    const exchangePosition = getActiveExchangePosition(positions, symbol, side);
    const exchangeState = buildExchangePositionState(exchangePosition);
    const localResult = await dbClient.execute({
      sql: `SELECT *
            FROM positions
            WHERE symbol = ? AND side = ? AND ABS(CAST(quantity AS REAL)) > 0
            ORDER BY opened_at ASC, id ASC
            LIMIT 1`,
      args: [symbol, side],
    });
    const localBefore = localResult.rows[0] ? { ...(localResult.rows[0] as any) } : undefined;
    const now = getChinaTimeISO();

    let action: TradeReconciliationRepairResult["action"] = "noop";
    let repaired = false;
    let reason: string | undefined;

    if (reconciliation.details?.duplicateLogicalPositionDetected === true) {
      reason = "检测到 reconciled 与正式逻辑仓并存，禁止自动比例修正，请按 position_uid 审核处理";
    } else if (exchangeState.status === "closed") {
      const applied = await applyExchangeStateToLocalPosition({ dbClient, exchangeClient, symbol, side, exchangeState, localBefore });
      action = applied.action;
      repaired = applied.repaired;
      reason = applied.reason;
    } else if (exchangeState.side) {
      const applied = await applyExchangeStateToLocalPosition({ dbClient, exchangeClient, symbol, side, exchangeState, localBefore });
      action = applied.action;
      repaired = applied.repaired;
      reason = applied.reason;
    } else {
      reason = "交易所持仓方向不可识别，跳过自动修正";
    }

    const afterResult = await dbClient.execute({
      sql: `SELECT *
            FROM positions
            WHERE symbol = ? AND ABS(CAST(quantity AS REAL)) > 0
            ORDER BY opened_at ASC, id ASC
            LIMIT 1`,
      args: [symbol],
    });
    const localAfter = afterResult.rows[0] ? { ...(afterResult.rows[0] as any) } : undefined;

    const repair: TradeReconciliationRepairResult = {
      reconciliationId: reconciliation.id,
      symbol,
      action,
      repaired,
      exchangePositionStatus: exchangeState.status,
      exchangePositionSize: exchangeState.size,
      exchangePositionSide: exchangeState.side,
      localBefore,
      localAfter,
      reason,
    };

    const details = {
      ...reconciliation.details,
      autoRepair: {
        repaired,
        action,
        reason,
        repairedAt: now,
        exchangePositionStatus: repair.exchangePositionStatus,
        exchangePositionSize: repair.exchangePositionSize,
        exchangePositionSide: repair.exchangePositionSide,
        localBefore,
        localAfter,
      },
    };

    if (repaired) {
      await dbClient.execute({
        sql: `UPDATE trade_reconciliations
              SET consistent = 1,
                  exchange_position_status = ?,
                  exchange_position_size = ?,
                  exchange_position_side = ?,
                  local_position_status = ?,
                  local_position_size = ?,
                  details = ?
              WHERE id = ?`,
        args: [
          exchangeState.status,
          exchangeState.size,
          exchangeState.side || null,
          exchangeState.status,
          exchangeState.size,
          JSON.stringify(details),
          reconciliation.id,
        ],
      });
    } else {
      await dbClient.execute({
        sql: "UPDATE trade_reconciliations SET details = ? WHERE id = ?",
        args: [JSON.stringify(details), reconciliation.id],
      });
    }

    await insertAgentDecisionAudit({ dbClient, reconciliation, repair });
    return repair;
  } finally { release(); }
}

function getLocalExchangePositionKey(row: any, exchange: string): string {
  const side = String(row?.side || "").toLowerCase() === "short" ? "short" : "long";
  const symbol = normalizeSymbol(String(row?.symbol || ""));
  const raw = String(row?.exchange_position_key || "").trim();
  if (raw) {
    const parts = raw.split(":");
    if (parts.length === 3) {
      const normalizedSide = parts[2].toLowerCase() === "short"
        ? "short"
        : parts[2].toLowerCase() === "long"
          ? "long"
          : side;
      return buildExchangePositionKey({
        exchange: parts[0] || row?.exchange || exchange,
        symbol: normalizeSymbol(parts[1]) || symbol,
        side: normalizedSide,
      });
    }
    return raw;
  }
  return buildExchangePositionKey({ exchange: row?.exchange || exchange, symbol, side });
}

async function ensureLogicalPositionColumns(dbClient: Client, exchange: string): Promise<void> {
  const cached = logicalPositionColumnsReady.get(dbClient);
  if (cached) return cached;
  const ready = (async () => {
    const info = await dbClient.execute({ sql: "PRAGMA table_info(positions)", args: [] });
    if (info.rows.length === 0) {
      logicalPositionColumnsReady.delete(dbClient);
      return;
    }
    const names = new Set<string>(info.rows.map((row: any) => String(row.name)));
    const addColumnIfMissing = async (column: string, ddl: string) => {
      if (names.has(column)) return;
      await dbClient.execute({ sql: `ALTER TABLE positions ADD COLUMN ${ddl}`, args: [] });
      names.add(column);
    };
    const exchangeDefault = exchange.replace(/'/g, "''");
    await addColumnIfMissing("position_uid", "position_uid TEXT");
    await addColumnIfMissing("exchange", `exchange TEXT DEFAULT '${exchangeDefault}'`);
    await addColumnIfMissing("exchange_position_key", "exchange_position_key TEXT");
    await addColumnIfMissing("time_horizon", "time_horizon TEXT DEFAULT 'medium_term'");
    await addColumnIfMissing("risk_profile", "risk_profile TEXT DEFAULT 'medium_term'");
    await addColumnIfMissing("source", "source TEXT");
    await addColumnIfMissing("opened_strategy", "opened_strategy TEXT");
    await addColumnIfMissing("intent_note", "intent_note TEXT");
    await addColumnIfMissing("stop_loss", "stop_loss REAL");
    await addColumnIfMissing("profit_target", "profit_target REAL");
  })().catch((error) => {
    logicalPositionColumnsReady.delete(dbClient);
    throw error;
  });
  logicalPositionColumnsReady.set(dbClient, ready);
  return ready;
}

export async function reconcileLogicalPositionsWithExchange(params: {
  dbClient: Client;
  exchangeClient: any;
  exchangePositions?: any[];
  skipSymbols?: Iterable<string>;
  executionSnapshot?: ReturnType<typeof captureTradeExecutionState>;
}): Promise<PositionReconciliationResult[]> {
  const snapshot = params.executionSnapshot ?? captureTradeExecutionState();
  const { dbClient, exchangeClient } = params;
  const exchange = normalizeExchangeName(process.env.EXCHANGE);
  await ensureLogicalPositionColumns(dbClient, exchange);
  const exchangePositions = params.exchangePositions ?? await retryInvalidatedPositionRead<any[]>(
    () => exchangeClient.getPositions(2, { forceRefresh: true }),
    { maxAttempts: 3 },
  );
  validateExchangePositions(exchangePositions);
  const activeExchangePositions = (exchangePositions || []).filter((position: any) => Math.abs(toFiniteNumber(position?.size)) > 0);
  const resting = await restingOwners(dbClient);
  const dbPositionsResult = await dbClient.execute("SELECT * FROM positions");
  const skipSymbols = new Set(Array.from(params.skipSymbols || [], (symbol) => normalizeSymbol(String(symbol))));
  const activeIntentSymbols = await loadActivePositionActionIntentSymbols(dbClient);
  for (const symbol of activeIntentSymbols) skipSymbols.add(symbol);
  for (const symbol of resting) skipSymbols.add(symbol);
  for (const order of await pendingQuantOrders(dbClient)) skipSymbols.add(normalizeSymbol(order.symbol));
  const tokenized = await readTokenizedStockExecutionOwnership(dbClient, quantEnvironment().id);
  for (const owned of [...tokenized.pending, ...tokenized.positions]) skipSymbols.add(normalizeSymbol(owned.symbol));
  for (const symbol of tokenized.legacySymbols) skipSymbols.add(normalizeSymbol(symbol));

  const releases: Array<() => void> = [];
  const candidates = new Set([
    ...dbPositionsResult.rows.map(row => normalizeSymbol(String(row.symbol || ""))),
    ...activeExchangePositions.map(getPositionSymbol),
  ]);
  for (const symbol of candidates) {
    if (skipSymbols.has(symbol)) continue;
    const release = tryAcquirePositionReconciliation(symbol, snapshot);
    if (release) releases.push(release);
    else skipSymbols.add(symbol);
  }
  try {
    const localByKey = new Map<string, any[]>();
    for (const row of dbPositionsResult.rows || []) {
      const local = row as any;
      if (Math.abs(toFiniteNumber(local.quantity)) <= 0) continue;
      if (skipSymbols.has(normalizeSymbol(String(local.symbol || "")))) continue;
      const key = getLocalExchangePositionKey(local, exchange);
      const list = localByKey.get(key) || [];
      list.push(local);
      localByKey.set(key, list);
    }

    const exchangeByKey = new Map<string, ReturnType<typeof buildExchangePositionState> & { symbol: string; key: string; side: "long" | "short" }>();
    for (const position of activeExchangePositions) {
      const symbol = getPositionSymbol(position);
      if (!symbol) continue;
      if (skipSymbols.has(symbol)) continue;
      const state = buildExchangePositionState(position);
      if (state.status !== "open" || !state.side) continue;
      const side = state.side as "long" | "short";
      const key = buildExchangePositionKey({ exchange, symbol, side });
      exchangeByKey.set(key, { ...state, side, symbol, key });
    }

    const results: PositionReconciliationResult[] = [];
    for (const [key, exchangeState] of exchangeByKey) {
      const locals = localByKey.get(key) || [];
      const localSize = locals.reduce((sum, row) => sum + Math.abs(toFiniteNumber(row.quantity)), 0);
      const symbol = exchangeState.symbol;
      const localBefore = { exchangePositionKey: key, positions: locals.map((row) => ({ ...row })), aggregateSize: localSize };

      if (locals.length === 0) {
        // 美股永续合约交由美股独立双向对账模块接管，避免外部美股开仓串入加密 positions 表
        if (await isUsEquityExchangeSymbol(symbol)) {
          continue;
        }
        const positionUid = `ext-${symbol}-${exchangeState.side}-${Date.now()}`;
        const contract = `${symbol}_USDT`;
        let detectedSl: number | null = null;
        let detectedTp: number | null = null;
        try {
          if (typeof exchangeClient?.findProtectiveStop === "function") {
            const st = await exchangeClient.findProtectiveStop(contract, exchangeState.side);
            if (st?.active && Number(st.triggerPrice) > 0) detectedSl = Number(st.triggerPrice);
          }
          if (typeof exchangeClient?.findNativeTakeProfit === "function") {
            const tp = await exchangeClient.findNativeTakeProfit(contract, exchangeState.side);
            if (tp?.active && Number(tp.triggerPrice) > 0) detectedTp = Number(tp.triggerPrice);
          }
        } catch {}
        const intentNote = buildExternalManualIntentNote(null, {
          ...(detectedSl ? { exchangeStopPrice: detectedSl } : {}),
          ...(detectedTp ? { exchangeTpPrice: detectedTp } : {}),
        });
        await dbClient.execute({
          sql: `INSERT INTO positions
                (position_uid, exchange, exchange_position_key, symbol, quantity, entry_price, current_price,
                 liquidation_price, unrealized_pnl, leverage, side, entry_order_id, opened_at,
                 time_horizon, risk_profile, source, opened_strategy, intent_note, stop_loss, profit_target)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            positionUid,
            exchange,
            key,
            symbol,
            exchangeState.size,
            exchangeState.entryPrice,
            exchangeState.currentPrice,
            exchangeState.liquidationPrice,
            exchangeState.unrealizedPnl,
            exchangeState.leverage,
            exchangeState.side,
            positionUid,
            getChinaTimeISO(),
            "medium_term",
            "medium_term",
            "exchange_manual",
            "exchange_manual",
            intentNote,
            detectedSl,
            detectedTp,
          ],
        });
        const filledOpens = await backfillExternalCryptoFills({
          dbClient,
          exchangeClient,
          symbol,
          side: exchangeState.side,
          tradeType: "open",
          positionUid,
          leverage: exchangeState.leverage,
          weightedEntry: exchangeState.entryPrice,
          startTimeMs: Date.now() - 24 * 3_600_000,
        });
        const after = await dbClient.execute({ sql: "SELECT * FROM positions WHERE position_uid = ?", args: [positionUid] });
        const result: PositionReconciliationResult = {
          symbol,
          action: "upsert_local_position",
          repaired: true,
          reason: `检测到交易所外部新开仓，已按「仅观测不干预」入账${filledOpens > 0 ? `并补录 ${filledOpens} 笔开仓成交` : ""}${detectedSl ? `（同步交易所止损 ${detectedSl}）` : ""}`,
          exchangePositionStatus: "open",
          exchangePositionSize: exchangeState.size,
          exchangePositionSide: exchangeState.side,
          localBefore,
          localAfter: after.rows[0] ? { ...(after.rows[0] as any) } : undefined,
        };
        await insertPositionScanAudit({ dbClient, result });
        results.push(result);
        continue;
      }

      const hasReconciledPosition = locals.some((row) => {
        const s = String(row.source || "").toLowerCase();
        return s === "reconciled" || s === "exchange_manual";
      });
      const hasOwnedLogicalPosition = locals.some((row) => {
        const s = String(row.source || "").toLowerCase();
        return s !== "reconciled" && s !== "exchange_manual";
      });
      if (hasReconciledPosition && hasOwnedLogicalPosition) {
        // 中文注释：自动补仓与正式逻辑仓并存通常意味着“成交后、落库前”发生了对账竞态。
        // 不再按比例缩放两个仓位，保留现场并输出明确审计，等待受控修复。
        const result: PositionReconciliationResult = {
          symbol,
          action: "noop",
          repaired: false,
          reason: "同一交易所仓位同时存在 reconciled 与正式逻辑仓，疑似开仓落库竞态，已停止自动比例修正",
          exchangePositionStatus: "open",
          exchangePositionSize: exchangeState.size,
          exchangePositionSide: exchangeState.side,
          localBefore,
          localAfter: localBefore,
        };
        await insertPositionScanAudit({ dbClient, result });
        results.push(result);
        continue;
      }

      const sizeMismatch = !sameSize(localSize, exchangeState.size);
      const structureMismatch = locals.some((row) =>
        String(row.side || "").toLowerCase() !== exchangeState.side ||
        Number.parseInt(String(row.leverage || "1"), 10) !== exchangeState.leverage ||
        !samePrice(toFiniteNumber(row.entry_price), logicalEntryPrice(row, exchangeState.entryPrice))
      );
      if (!sizeMismatch && !structureMismatch) continue;

      if (sizeMismatch) {
        const settlement = await settleOwnedPositionChange({ dbClient, exchangeClient, locals, exchangeSize: exchangeState.size });
        if (settlement.handled) {
          const after = await dbClient.execute({ sql: "SELECT * FROM positions WHERE exchange_position_key=?", args: [key] });
          const result: PositionReconciliationResult = { symbol, action: settlement.settled ? "upsert_local_position" : "noop",
            repaired: settlement.settled, reason: settlement.reason, exchangePositionStatus: "open", exchangePositionSize: exchangeState.size,
            exchangePositionSide: exchangeState.side, localBefore, localAfter: { positions: after.rows.map(row => ({ ...row })) } };
          await insertPositionScanAudit({ dbClient, result }); results.push(result); continue;
        }
      }

      let recordedExternalDelta = 0;
      if (sizeMismatch) {
        const firstLocal = locals[0];
        const openedTimes = locals.map((r) => Date.parse(String(r.opened_at || ""))).filter((t) => Number.isFinite(t) && t > 0);
        const startTimeMs = openedTimes.length ? Math.min(...openedTimes) - 60_000 : Date.now() - 24 * 3_600_000;
        const deltaType: "open" | "close" = exchangeState.size > localSize ? "open" : "close";
        const weightedEntry = localSize > 0
          ? locals.reduce((s, r) => s + Math.abs(Number(r.quantity || 0)) * Number(r.entry_price || 0), 0) / localSize
          : exchangeState.entryPrice;
        recordedExternalDelta = await backfillExternalCryptoFills({
          dbClient,
          exchangeClient,
          symbol,
          side: exchangeState.side,
          tradeType: deltaType,
          soleOwner: locals.length === 1 ? firstLocal : undefined,
          positionUid: firstLocal?.position_uid ? String(firstLocal.position_uid) : null,
          leverage: exchangeState.leverage,
          weightedEntry,
          riskProfile: String(firstLocal?.risk_profile || "medium_term"),
          timeHorizon: String(firstLocal?.time_horizon || firstLocal?.risk_profile || "medium_term"),
          startTimeMs,
        });
      }

      await updateReconciledRows(dbClient, exchangeClient, locals, exchangeState, exchange, key, {
        syncExchangeEntry: sizeMismatch,
      });
      const after = await dbClient.execute({ sql: "SELECT * FROM positions WHERE exchange_position_key = ?", args: [key] });
      const result: PositionReconciliationResult = {
        symbol,
        action: "upsert_local_position",
        repaired: true,
        reason: sizeMismatch
          ? `本地持仓数量与交易所不一致（${localSize} -> ${exchangeState.size}），已同步数量与加权均价${recordedExternalDelta > 0 ? `并补录 ${recordedExternalDelta} 笔外部成交` : ""}`
          : "本地逻辑仓位结构字段与交易所汇总仓不一致，已同步价格/杠杆/方向",
        exchangePositionStatus: "open",
        exchangePositionSize: exchangeState.size,
        exchangePositionSide: exchangeState.side,
        localBefore,
        localAfter: { exchangePositionKey: key, positions: after.rows.map((row) => ({ ...(row as any) })) },
      };
      await insertPositionScanAudit({ dbClient, result });
      results.push(result);
    }

    for (const [key, locals] of localByKey) {
      if (exchangeByKey.has(key)) continue;
      const first = locals[0];
      const symbol = normalizeSymbol(String(first?.symbol || ""));
      const settlement = await settleOwnedPositionChange({ dbClient, exchangeClient, locals, exchangeSize: 0 });
      if (settlement.handled) {
        const result: PositionReconciliationResult = { symbol, action: settlement.settled ? "delete_local_position" : "noop",
          repaired: settlement.settled, reason: settlement.reason, exchangePositionStatus: "closed", exchangePositionSize: 0,
          exchangePositionSide: String(first?.side) === "short" ? "short" : "long",
          localBefore: { exchangePositionKey: key, positions: locals.map(row => ({ ...row })) } };
        await insertPositionScanAudit({ dbClient, result }); results.push(result); continue;
      }
      // 交易所侧已无持仓（例如触发交易所原生止损/强平/App手动平仓）：
      // 先尝试从交易所拉取真实平仓成交，补录缺失的 close 交易明细与净盈亏，避免交易流水漏单。
      let recordedExternalCloses = 0;
      try {
        if (typeof exchangeClient?.getExecutionFills === "function" && locals.length > 0) {
          const sideNorm: "long" | "short" = String(first?.side || "").toLowerCase() === "short" ? "short" : "long";
          const contract = `${symbol}_USDT`;
          const openedTimes = locals.map((r) => Date.parse(String(r.opened_at || ""))).filter((t) => Number.isFinite(t) && t > 0);
          const startTime = openedTimes.length ? Math.min(...openedTimes) - 60_000 : Date.now() - 24 * 3_600_000;
          const fills = await exchangeClient.getExecutionFills(contract, { startTime, endTime: Date.now() });
          const closeSide = sideNorm === "long" ? "sell" : "buy";
          const exitFills = (Array.isArray(fills) ? fills : []).filter((f: any) =>
            String(f?.side || "").toLowerCase() === closeSide &&
            (f?.positionSide === sideNorm || f?.positionSide === "net" || !f?.positionSide) &&
            Number(f?.quantity) > 0 &&
            Number(f?.timestamp || 0) >= startTime
          );
          if (exitFills.length > 0) {
            const byOrder = new Map<string, any[]>();
            for (const f of distinctFills<any>(exitFills)) {
              const oid = String(f.orderId || f.id || "");
              if (!oid) continue;
              const arr = byOrder.get(oid) || [];
              arr.push(f);
              byOrder.set(oid, arr);
            }
            const totalLocalQty = locals.reduce((s, r) => s + Math.abs(Number(r.quantity || 0)), 0);
            const weightedEntry = totalLocalQty > 0
              ? locals.reduce((s, r) => s + Math.abs(Number(r.quantity || 0)) * Number(r.entry_price || 0), 0) / totalLocalQty
              : Number(first?.entry_price || 0);
            const dir = sideNorm === "long" ? 1 : -1;
            let multiplier = 1;
            if (typeof exchangeClient?.getContractInfo === "function") {
              try {
                const info = await exchangeClient.getContractInfo(contract);
                const m = Number(info?.quantoMultiplier ?? info?.quanto_multiplier ?? 1);
                if (Number.isFinite(m) && m > 0) multiplier = m;
              } catch { /* fallback to 1 when contract info unavailable */ }
            }
            const leverage = Math.max(1, Number(first?.leverage || 1));
            const riskProfile = String(first?.risk_profile || "medium_term");
            const timeHorizon = String(first?.time_horizon || riskProfile);
            const positionUid = String(first?.position_uid || "");

            for (const [oid, orderFills] of byOrder.entries()) {
              const dup = await dbClient.execute({
                sql: "SELECT 1 FROM trades WHERE symbol=? AND order_id = ? AND type = 'close' LIMIT 1",
                args: [symbol, oid],
              });
              if (dup.rows.length > 0) continue;
              let qty = 0;
              let notional = 0;
              let fee = 0;
              let realizedSum = 0;
              let hasRealized = false;
              let maxTs = 0;
              for (const f of orderFills) {
                const fq = Math.abs(Number(f.quantity || 0));
                const fp = Number(f.price || 0);
                qty += fq;
                notional += fq * fp;
                fee += Number(f.fee || 0);
                if (typeof f.realizedPnl === "number" && Number.isFinite(f.realizedPnl)) {
                  realizedSum += f.realizedPnl;
                  hasRealized = true;
                }
                if (Number(f.timestamp || 0) > maxTs) maxTs = Number(f.timestamp);
              }
              if (!(qty > 0)) continue;
              const avgPrice = notional / qty;
              if (locals.length === 1) {
                const entry = await singleEntryCost(dbClient,first,qty);
                if (entry) fee += entry.fee * qty / entry.quantity;
              }
              const grossPnl = hasRealized ? realizedSum : (avgPrice - weightedEntry) * qty * multiplier * dir;
              const netPnl = Number((grossPnl - fee).toFixed(6));
              const tsIso = getChinaTimeISO(maxTs > 0 ? maxTs : Date.now());
              await dbClient.execute({
                sql: `INSERT INTO trades (
                  order_id, symbol, position_uid, time_horizon, risk_profile, side, type,
                  price, quantity, leverage, pnl, fee, timestamp, status
                ) VALUES (?, ?, ?, ?, ?, ?, 'close', ?, ?, ?, ?, ?, ?, 'filled')`,
                args: [
                  oid,
                  symbol,
                  positionUid || null,
                  timeHorizon,
                  riskProfile,
                  sideNorm,
                  Number(avgPrice.toFixed(6)),
                  Number(qty.toFixed(8)),
                  leverage,
                  netPnl,
                  Number(fee.toFixed(6)),
                  tsIso,
                ],
              });
              if (locals.length === 1 && positionUid) {
                await stampCloseTradeAttribution(dbClient, {
                  orderId: oid,
                  positionUid,
                  orderSource: first?.source,
                  openedStrategy: first?.opened_strategy,
                }).catch(() => {});
                await persistReconciledExchangeFills({
                  dbClient,
                  contract,
                  positionUid,
                  riskProfile,
                  tradeType: "close",
                  fills: orderFills,
                });
              }
              recordedExternalCloses++;
            }
          }
        }
      } catch (err) {
        console.warn(`[tradeReconciliation] 交易所外部平仓补录 trades 明细失败 (${symbol}):`, String(err));
      }

      for (const row of locals) {
        await dbClient.execute({ sql: "DELETE FROM positions WHERE id = ?", args: [row.id] });
      }
      const remaining = await dbClient.execute({ sql: "SELECT COUNT(*) AS count FROM positions WHERE symbol=? AND ABS(CAST(quantity AS REAL))>0", args: [symbol] });
      if (Number(remaining.rows[0]?.count) === 0) await clearClosedPositionAuxState({ dbClient, symbol, resetFunding: true });
      const result: PositionReconciliationResult = {
        symbol,
        action: "delete_local_position",
        repaired: true,
        reason: recordedExternalCloses > 0
          ? `本地逻辑仓位所在交易所汇总仓已不存在，已补录 ${recordedExternalCloses} 笔交易所平仓明细并清理本地仓位`
          : "本地逻辑仓位所在交易所汇总仓已不存在，已删除该侧全部逻辑仓位",
        exchangePositionStatus: "closed",
        exchangePositionSize: 0,
        exchangePositionSide: String(first?.side || "").toLowerCase() === "short" ? "short" : "long",
        localBefore: { exchangePositionKey: key, positions: locals.map((row) => ({ ...row })) },
        localAfter: undefined,
      };
      await insertPositionScanAudit({ dbClient, result });
      results.push(result);
    }

    return results;
  } finally { for (const release of releases) release(); }
}

export async function reconcileLocalPositionsWithExchange(params: {
  dbClient: Client;
  exchangeClient: any;
  exchangePositions?: any[];
  skipSymbols?: Iterable<string>;
  executionSnapshot?: ReturnType<typeof captureTradeExecutionState>;
}): Promise<PositionReconciliationResult[]> {
  const recoveredCandidates = await recoverPositionCycleCandidateLinks(params.dbClient, undefined, params.exchangeClient);
  const recovered = await recoverQuantOrders(params.dbClient, params.exchangeClient);
  // The caller may close dbClient as soon as reconciliation returns. Account funding
  // is refreshed by its own monitor and awaited at entry admission, never detached here.
  const skipSymbols = new Set([...params.skipSymbols || [], ...recoveredCandidates.filter(result => result.status === "pending").map(result => result.symbol)]);
  return reconcileLogicalPositionsWithExchange(recovered.length || recoveredCandidates.some(result => result.status === "opened")
    ? { ...params, skipSymbols, exchangePositions: undefined, executionSnapshot: undefined } : { ...params, skipSymbols });
}

export async function repairInconsistentTradeReconciliations(
  dbClient: Client,
  exchangeClient: any,
  params?: {
    afterId?: number;
    limit?: number;
  },
): Promise<TradeReconciliationRepairResult[]> {
  const inconsistent = await getInconsistentTradeReconciliations(dbClient, params);
  const results: TradeReconciliationRepairResult[] = [];
  for (const reconciliation of inconsistent) {
    results.push(await repairTradeReconciliationMismatch({
      dbClient,
      exchangeClient,
      reconciliation,
    }));
  }
  return results;
}

export async function deferTradeReconciliationRepair(db: Client, id: number, nextRepairAt: number): Promise<void> {
  await db.execute({
    sql: `UPDATE trade_reconciliations
          SET details=json_set(CASE WHEN json_valid(details) THEN details ELSE '{}' END, '$.nextRepairAt', ?)
          WHERE id=? AND consistent=0`,
    args: [nextRepairAt, id],
  });
}

export async function getInconsistentTradeReconciliations(
  dbClient: Client,
  params?: {
    afterId?: number;
    limit?: number;
    repairDueAt?: number;
  },
): Promise<InconsistentTradeReconciliation[]> {
  await ensureTradeReconciliationTable(dbClient);
  const afterId = Math.max(0, params?.afterId || 0);
  const limit = Math.min(100, Math.max(1, params?.limit || 20));
  const repairDueAt = params?.repairDueAt;
  const details = "CASE WHEN json_valid(details) THEN details ELSE '{}' END";
  const nextRepairAt = `COALESCE(json_extract(${details}, '$.nextRepairAt'), 0)`;
  const repairFilter = repairDueAt === undefined ? "" :
    `AND COALESCE(json_extract(${details}, '$.duplicateLogicalPositionDetected'), 0) = 0 AND ${nextRepairAt} <= ?`;
  const orderBy = repairDueAt === undefined ? "id" : `${nextRepairAt}, id`;
  const result = await dbClient.execute({
    sql: `SELECT * FROM trade_reconciliations
          WHERE consistent = 0 AND id > ? ${repairFilter}
          ORDER BY ${orderBy}
          LIMIT ?`,
    args: repairDueAt === undefined ? [afterId, limit] : [afterId, repairDueAt, limit],
  });

  return (result.rows || []).map((row: any) => {
    let details: Record<string, unknown> = {};
    try {
      details = row.details ? JSON.parse(String(row.details)) : {};
    } catch {
      details = {};
    }
    return {
      id: Number(row.id || 0),
      orderId: String(row.order_id || ""),
      symbol: String(row.symbol || ""),
      side: String(row.side || ""),
      type: String(row.type || ""),
      exchangeOrderStatus: row.exchange_order_status ? String(row.exchange_order_status) : undefined,
      internalOrderStatus: String(row.internal_order_status || ""),
      dbTradeStatus: String(row.db_trade_status || ""),
      exchangePositionStatus: String(row.exchange_position_status || ""),
      exchangePositionSize: toFiniteNumber(row.exchange_position_size),
      exchangePositionSide: row.exchange_position_side ? String(row.exchange_position_side) : undefined,
      localPositionStatus: String(row.local_position_status || ""),
      localPositionSize: toFiniteNumber(row.local_position_size),
      details,
      createdAt: String(row.created_at || ""),
    };
  });
}
