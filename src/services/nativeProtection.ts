import { stopIsTerminal, terminalKeys, readUnlessTerminal } from "./nativeStopTerminal";
import { currentRevision, observeInactiveStop, snapshotStopRevisions, type StopRevision } from "./nativeStopRevision";
import { readReductionPositions } from "./reductionPositions";
import { ProtectiveStopAlreadyExistsError, ProtectiveStopPositionMissingError, ProtectiveStopTriggerCrossedError } from "./protectiveStopConflict";
import type { Client } from "@libsql/client";
import type { IExchangeClient } from "./exchangeClient";
import { getPositionExtremeStopLossPercent, normalizePositionRiskProfile } from "../utils/positionProfiles";
import { readPositionCycleExitRisk, validateCycleExitRisk } from "../scanner/utils/positionCycleExitRisk";
import { isMidTerm4hTrendPosition } from "../quant/executionContext";
import { createQuantExitPolicy, readQuantExitPolicy } from "../quant/exitPolicy";
import { nativeProtectionView } from "./nativeProtectionView";
import { PROTECTION_MAX_GAP_MS, recordQuantProtection } from "../quant/protectionEvidence";
import { protectiveStopMatches, type ProtectiveStopDetails } from "./protectiveStopDetails";
import { quantEnvironment } from "../quant/environment";
import { NativeProtectionError, recordNativeProtectionFailure } from "./nativeProtectionFailure";
import { ExchangeReadUnavailableError, PositionSnapshotInvalidatedError } from "./exchangeReadFailure";
import { createLogger } from "../utils/loggerUtils";
export { NATIVE_PROTECTION_FAILURE_KEY } from "./nativeProtectionFailure";
import { alignContractPrice } from "../utils/orderUtils";
import { validateExchangePositions } from "../utils/positionStateUtils";
import { tryAcquireTradeExecution } from "../utils/tradeExecutionLock";
import { isQuantPosition, settleOwnedPositionChange } from "../quant/fillReconciliation";
import { pendingQuantOrders, type QuantOrderContext } from "../quant/orderJournal";
import { pendingPositionCycleOrders } from "../scanner/utils/pendingPositionCycleOrders";
import { readProvisionalRestingOrderStop } from "./restingLimitOrderService";
import { filterOutTokenizedStockExchangePositions } from "./tokenizedStockOrderOwnership";
import { assertNativeProtectionPointers, closeNativeProtectionJournal, initNativeProtectionJournal, nativeProtectionPrefix, newNativeProtectionId, prepareNativeProtection, recordVerifiedExternalNativeProtection, saveNativeProtection, restoreFlatProtectionPointers } from "./nativeProtectionJournal";
import { isAlreadyGoneProtectiveCancelError, missingBinanceStop, reconcileFlatBinanceSubmission, restoreVisibleNativeStops } from "./nativeProtectionCleanup";
import { requestNativeReduction } from "./nativeProtectionReduction";
import { syncAllCryptoNativeTakeProfits } from "./nativeTakeProfit";
import { isExternalObserveOnlyPosition, isUsEquityExchangeSymbol } from "./externalPositionPolicy";

const prefix = nativeProtectionPrefix;
const logger = createLogger({ name: "native-protection", level: "info" });
let maintenanceTail: Promise<void> = Promise.resolve();

class MissingProtectionReceipt extends Error {}

function readManualDashboardStop(rawIntentNote: unknown, currentRowStop?: unknown, side?: "long" | "short"): number | null {
  if (!rawIntentNote) return null;
  try {
    const parsed = typeof rawIntentNote === "string" ? JSON.parse(rawIntentNote) : rawIntentNote;
    const mp = parsed && typeof parsed === "object" ? (parsed as any).manualProtection : null;
    if (mp && (mp.source === "dashboard_manual" || mp.source === "dashboard_manual_open" || mp.source === "exchange_manual")) {
      const sl = Number(mp.stopLoss);
      if (Number.isFinite(sl) && sl > 0) {
        const rowSl = Number(currentRowStop);
        // 若后台自动追踪/保本重锚已将 positions.stop_loss 收紧到比人工设置价更紧，取两者中更紧的那个，杜绝回退
        if (mp.source === "dashboard_manual" && Number.isFinite(rowSl) && rowSl > 0 && side) {
          return side === "long" ? Math.max(sl, rowSl) : Math.min(sl, rowSl);
        }
        return sl;
      }
    }
  } catch {}
  return null;
}

async function reverseSyncExchangeStopToLocal(
  db: Client,
  symbol: string,
  side: "long" | "short",
  rows: Array<Record<string, any>>,
  stopPrice: number | null,
  orderId: string | null,
): Promise<void> {
  const nowIso = new Date().toISOString();
  for (const row of rows) {
    let noteObj: Record<string, any> = {};
    try {
      if (row.intent_note) {
        const parsed = typeof row.intent_note === "string" ? JSON.parse(row.intent_note) : row.intent_note;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) noteObj = { ...parsed };
      }
    } catch {}
    const prevMp = noteObj.manualProtection && typeof noteObj.manualProtection === "object" ? noteObj.manualProtection : {};
    if (stopPrice && stopPrice > 0) {
      noteObj.manualProtection = {
        ...prevMp,
        stopLoss: stopPrice,
        source: "exchange_manual",
        updatedAt: nowIso,
      };
      noteObj.exchangeStopPrice = stopPrice;
      if (orderId) noteObj.nativeStopOrderId = orderId;
    } else {
      if (prevMp && prevMp.source === "exchange_manual") {
        delete prevMp.stopLoss;
        noteObj.manualProtection = prevMp;
      }
      delete noteObj.exchangeStopPrice;
      delete noteObj.nativeStopOrderId;
    }
    if (row.position_uid) {
      await db.execute({
        sql: "UPDATE positions SET stop_loss = ?, intent_note = ? WHERE position_uid = ?",
        args: [stopPrice, JSON.stringify(noteObj), String(row.position_uid)],
      });
    } else {
      await db.execute({
        sql: "UPDATE positions SET stop_loss = ?, intent_note = ? WHERE symbol = ? AND side = ? AND ABS(CAST(quantity AS REAL)) > 0",
        args: [stopPrice, JSON.stringify(noteObj), symbol, side],
      });
    }
  }
}

function readNativeStopAnchorEntryPrice(rawIntentNote: unknown): number | null {
  if (!rawIntentNote) return null;
  try {
    const parsed = typeof rawIntentNote === "string" ? JSON.parse(rawIntentNote) : rawIntentNote;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const anchor = Number((parsed as Record<string, unknown>).nativeStopAnchorEntryPrice);
      if (Number.isFinite(anchor) && anchor > 0) return anchor;
    }
  } catch {}
  return null;
}

async function getRequiredNativeStopTarget(db: Client, client: Pick<IExchangeClient, "getContractInfo" | "amendProtectiveStop">,
  position: any, side: "long" | "short", rows: Array<Record<string, any>>,
  options?: { hasExistingTrackedStop?: boolean }): Promise<{ price: number; exactMatch: boolean; tick: number }> {
  const globalStop = Number(process.env.EXTREME_STOP_LOSS_PERCENT || -30);
  if (!Number.isFinite(globalStop) || globalStop >= 0) throw new Error("极端止损参数无效");
  const contract = String(position.contract);
  if (!rows.length && quantEnvironment().exchange === "binance") {
    // A fill can reach positionRisk while its durable opening intent still owns the accounting.
    const intents = (await pendingQuantOrders(db, contract.replace(/_USDT$/, "")))
      .filter(intent => intent.action === "open" && intent.status !== "prepared" &&
        intent.environment === quantEnvironment().id);
    if (intents.length === 1) {
      const intent = intents[0];
      const context: QuantOrderContext = JSON.parse(intent.context_json);
      const request = JSON.parse(intent.request_json);
      const size = Math.abs(Number(position.size));
      const leverage = Number(position.leverage);
      const entry = Number(position.entryPrice);
      const signal = context.signal;
      if (!context.positionAddition && signal?.symbol === intent.symbol && signal.side === side &&
        context.config?.execution === intent.execution && request.contract === contract && request.reduceOnly !== true &&
        typeof request.size === "number" && Number.isFinite(request.size) &&
        request.size * (side === "long" ? 1 : -1) >= size - 1e-8 && size > 0 &&
        context.leverage === leverage && leverage > 0 && entry > 0) {
        let policy;
        try { policy = createQuantExitPolicy(signal, context.config, entry, leverage, context.exitRisk); }
        catch { policy = createQuantExitPolicy(signal, context.config, signal.entry, leverage, context.exitRisk); }
        rows = [{ entry_price: entry, leverage, risk_profile: "scalp", opened_strategy: "multi_quant:",
          intent_note: JSON.stringify({ multiQuant: { exitPolicy: policy } }) }];
      }
    }
  }
  // Also check active position_cycle opening candidates (all venues, scoped by environment id) so background
  // protection never places a loose globalStop before openPositionTool finishes inserting the local position row.
  if (!rows.length) {
    const symbol = contract.replace(/_USDT$/, "");
    const hasTable = (await db.execute("PRAGMA table_info(position_cycle_candidates)")).rows.some(r => r.name === "execution_context");
    if (hasTable) {
      const candidates = (await db.execute({
        sql: `SELECT execution_context, execution_environment FROM position_cycle_candidates
              WHERE status IN ('created','promoted_to_llm') AND claim_token IS NOT NULL AND claim_token<>''
                AND execution_context IS NOT NULL AND symbol=?`,
        args: [symbol],
      })).rows;
      const size = Math.abs(Number(position.size));
      const leverage = Number(position.leverage);
      const entry = Number(position.entryPrice);
      const envId = quantEnvironment().id;
      const matched: Array<{ riskProfile: string; exitRisk?: ReturnType<typeof validateCycleExitRisk>; stopPrice?: number }> = [];
      for (const candidate of candidates as any[]) {
        try {
          const savedEnv = candidate.execution_environment ? JSON.parse(String(candidate.execution_environment)) : null;
          if (savedEnv?.id && savedEnv.id !== envId) continue;
          const ctx = JSON.parse(String(candidate.execution_context));
          const req = ctx?.request;
          const openPlan = ctx?.openPlan;
          if (!req || !openPlan || req.contract !== contract || req.reduceOnly === true) continue;
          if (typeof req.size !== "number" || !Number.isFinite(req.size)) continue;
          if (req.size * (side === "long" ? 1 : -1) < size - 1e-8 || size <= 0) continue;
          if (ctx.leverage !== leverage || !(leverage > 0) || !(entry > 0)) continue;
          const riskProfile = String(openPlan.riskProfile || "");
          if (!["medium_term", "long_term"].includes(riskProfile)) continue;
          const exitRisk = openPlan.exitRisk ? validateCycleExitRisk(openPlan.exitRisk, riskProfile) : undefined;
          const rawStop = Number(openPlan.stopPrice);
          const stopPrice = Number.isFinite(rawStop) && rawStop > 0 ? rawStop : undefined;
          matched.push({ riskProfile, exitRisk, stopPrice });
        } catch {}
      }
      if (matched.length === 1) {
        rows = [{
          entry_price: entry,
          leverage,
          risk_profile: matched[0].riskProfile,
          stop_loss: matched[0].stopPrice,
          opened_strategy: "position_cycle:provisional",
          provisionalCycleExitRisk: matched[0].exitRisk,
        }];
      }
    }
  }
  if (!rows.length) {
    const resting = await readProvisionalRestingOrderStop(
      db,
      String(position.contract),
      side,
      Number(position.leverage),
      Math.abs(Number(position.size)),
      Number(position.entryPrice),
    );
    if (resting) {
      const isMidTerm4h =
        resting.owner === "midterm_4h_trend" ||
        (!resting.owner && Boolean(resting.intentNote?.includes('"midTermTrend4h"')));
      const provisionalStrategy =
        resting.stopLoss !== undefined
          ? resting.owner === "portfolio"
            ? "portfolio"
            : isMidTerm4h
              ? "midterm_4h_ema20_gtx"
              : "llm_resting_limit"
          : "llm_resting_limit:provisional";
      rows = [{
        entry_price: Number(position.entryPrice),
        leverage: Number(position.leverage),
        risk_profile: resting.riskProfile,
        stop_loss: resting.stopLoss,
        opened_strategy: provisionalStrategy,
        provisionalCycleExitRisk: resting.exitRisk,
      }];
    }
  }
  const supportsAtomicAmend = typeof client.amendProtectiveStop === "function";
  const allowOptionalLocalTightening = supportsAtomicAmend || !options?.hasExistingTrackedStop;
  let hasManualDashboardStop = false;
  const levels = await Promise.all(rows.map(async row => {
    // 仪表盘高危确认后的人工止损拥有最高优先级，允许收紧也允许显式放宽，同时不回退已被后台追踪进一步收紧的止损。
    const manualStop = readManualDashboardStop(row.intent_note, row.stop_loss, side);
    if (manualStop !== null) {
      hasManualDashboardStop = true;
      return manualStop;
    }
    const cycleRisk = row.provisionalCycleExitRisk ?? await readPositionCycleExitRisk(db, row);
    const roi = Math.max(cycleRisk?.extremeRoiPercent ?? -Infinity,
      getPositionExtremeStopLossPercent(normalizePositionRiskProfile(row.risk_profile), globalStop));
    const rawEntry = Number(row.entry_price);
    const anchorEntry = !supportsAtomicAmend ? readNativeStopAnchorEntryPrice(row.intent_note) : null;
    const disasterEntry =
      anchorEntry !== null && Number.isFinite(rawEntry) && rawEntry > 0
        ? side === "long"
          ? Math.min(rawEntry, anchorEntry)
          : Math.max(rawEntry, anchorEntry)
        : rawEntry;
    const price = disasterEntry * (1 + (side === "long" ? 1 : -1) * roi / (100 * Number(row.leverage)));
    const policy = String(row.opened_strategy || "").startsWith("multi_quant:") ? readQuantExitPolicy(row.intent_note) : undefined;
    let tightened = policy ? (side === "long" ? Math.max(price, policy.stopPrice) : Math.min(price, policy.stopPrice)) : price;
    if (row.opened_strategy === "portfolio" || row.opened_strategy === "llm_resting_limit") {
      const stop = Number(row.stop_loss);
      if (!Number.isFinite(stop) || stop <= 0) throw new Error("缺少已核定的结构止损价");
      tightened = side === "long" ? Math.max(tightened, stop) : Math.min(tightened, stop);
    } else if (allowOptionalLocalTightening) {
      // 4H 中长线趋势及普通加密仓位：首次挂单或在支持原子改价的交易所上，
      // 若本地 stop_loss 比灾难保护位更紧且距标记价留有 >=0.3% 安全缓冲，则单向收紧交易所原生止损；
      // 不支持原子改价且已存在追踪原生止损时，避免因 safeFromMark 随价格波动翻转而触发非原子改价熔断。
      const localStop = Number(row.stop_loss);
      const mark = Number(position.markPrice || position.lastPrice || 0);
      const hasMark = Number.isFinite(mark) && mark > 0;
      const safeFromMark = !hasMark || (side === "long" ? localStop < mark * 0.997 : localStop > mark * 1.003);
      if (Number.isFinite(localStop) && localStop > 0 && safeFromMark) {
        tightened = side === "long" ? Math.max(tightened, localStop) : Math.min(tightened, localStop);
      }
    }
    return tightened;
  }));
  if (!levels.length) levels.push(Number(position.entryPrice) * (1 + (side === "long" ? 1 : -1) * globalStop / (100 * Number(position.leverage))));
  const raw = side === "long" ? Math.min(...levels) : Math.max(...levels);
  const info = await client.getContractInfo(String(position.contract));
  const tick = Number(info?.priceTick ?? info?.tickSize ?? info?.order_price_round ?? 0) || 0;
  return {
    price: alignContractPrice(raw, info, side === "long" ? "up" : "down"),
    exactMatch: hasManualDashboardStop,
    tick,
  };
}

/** Shared by maintenance and read-only halt recovery; never trust a saved stop price alone. */
export async function getRequiredNativeStopPrice(db: Client, client: Pick<IExchangeClient, "getContractInfo" | "amendProtectiveStop">,
  position: any, side: "long" | "short", rows: Array<Record<string, any>>,
  options?: { hasExistingTrackedStop?: boolean }): Promise<number> {
  return (await getRequiredNativeStopTarget(db, client, position, side, rows, options)).price;
}

export type NativeProtectionLeg = {
  environment: string; symbol: string; side: "long" | "short";
  positionUid: string; entryId: string; quantity: number;
};

// A saved pointer alone cannot establish live coverage after restart.
type StopCoverage = NativeProtectionLeg & { revision: StopRevision; startedAt: number; details: ProtectiveStopDetails };
let coverage = new Map<string, StopCoverage>();

export async function verifiedNativeStopPrice(db: Client, key: string, leg: NativeProtectionLeg): Promise<number | undefined> {
  const proof = coverage.get(key);
  if (!proof) return;
  const { revision, details } = proof;
  const terminals = terminalKeys(leg.environment, details.contract, leg.side, details.id);
  const row = (await readUnlessTerminal(terminals, () => db.execute({
    sql: `SELECT value, (SELECT value FROM system_config WHERE key=?) AS revision FROM system_config
      WHERE key=? AND NOT EXISTS (SELECT 1 FROM system_config WHERE key IN (?,?,?) AND value=?) AND EXISTS (
        SELECT 1 FROM positions WHERE position_uid=? AND entry_order_id=? AND symbol=? AND side=? AND quantity=?
      ) AND NOT EXISTS (
        SELECT 1 FROM native_protection_intents WHERE environment=? AND contract=? AND side=?
        AND (status IN ('submitted','identified') OR (status='closed' AND order_id=?))
      )`,
    args: [revision.key, key, ...terminals, details.id, leg.positionUid, leg.entryId, leg.symbol, leg.side, leg.quantity,
      leg.environment, details.contract, leg.side, details.id],
  })))?.rows[0];
  if (!row || row.revision !== revision.shared || currentRevision(revision.key) !== revision.local ||
      coverage.get(key) !== proof || quantEnvironment().id !== leg.environment) return;
  const raw = row.value;
  const now = Date.now();
  if (proof.environment !== leg.environment || proof.symbol !== leg.symbol || proof.side !== leg.side ||
      proof.positionUid !== leg.positionUid || proof.entryId !== leg.entryId || proof.quantity !== leg.quantity ||
      now < proof.startedAt || now - proof.startedAt > PROTECTION_MAX_GAP_MS) return;
  const view = nativeProtectionView(key, raw, leg.environment);
  if (!view || JSON.parse(String(raw)).pending || view.id !== proof.details.id ||
      view.price !== proof.details.triggerPrice || !protectiveStopMatches(proof.details, view, now)) return;
  return view.price;
}

type ProtectionOptions = {
  stopOnly?: boolean;
  onLeg?: (leg: NativeProtectionLeg, verified: boolean) => void;
  onRetainedStop?: (coverage: { symbol:string; side:string; positionUid:string; quantity:number;
    orderId:string; actual:number; target:number }) => void;
};

/** 每个交易所聚合方向使用全平灾难保护，逻辑仓的更紧退出由本地监控管理。 */
export function ensureNativeProtection(db: Client, client: IExchangeClient, options?: ProtectionOptions): Promise<void> {
  return runNativeProtectionCheck(db,client,undefined,options);
}

/** One maintenance pass, scoped to the caller's exact fill. An account-level
 * exception or a missing/ambiguous leg is never evidence of a failed stop. */
export async function ensureNativeProtectionForLeg(db: Client, client: IExchangeClient,
    leg: NativeProtectionLeg, options: Pick<ProtectionOptions,"stopOnly"|"onRetainedStop"> = {}) {
  const results: boolean[] = [];
  let error: unknown;
  try {
    await ensureNativeProtection(db, client, { ...options, onLeg: (seen, verified) => {
      if (seen.environment === leg.environment && seen.symbol === leg.symbol && seen.side === leg.side &&
          seen.positionUid === leg.positionUid && seen.entryId === leg.entryId && seen.quantity === leg.quantity)
        results.push(verified);
    }});
  } catch (cause) { error = cause; }
  // An adapter without stop support cannot protect a new fill. Bind even
  // this pre-snapshot failure to the exact durable owner before escalating.
  if (!client.placeProtectiveStop || !client.getProtectiveStop || !client.cancelProtectiveStop) {
    const local = await db.execute({sql:`SELECT 1 FROM positions WHERE position_uid=? AND entry_order_id=?
      AND exchange=? AND symbol=? AND side=? AND quantity=?`,args:[leg.positionUid,leg.entryId,
      quantEnvironment().exchange,leg.symbol,leg.side,leg.quantity]});
    if (local.rows.length === 1) results.push(false);
  }
  const status = quantEnvironment().id !== leg.environment || !leg.entryId || !leg.positionUid ||
    !Number.isFinite(leg.quantity) || leg.quantity <= 0 || results.length !== 1 ? "unknown" :
    results[0] ? "verified" : "failed";
  return { status, error } as const;
}

type OpeningProtection = { contract: string; side: "long" | "short"; quantity: number; stopPrice: number; portfolioId?: string };

/** The opening caller still holds the symbol lock and owns rollback of this confirmed fill. */
export function ensureOpeningNativeProtection(db: Client, client: IExchangeClient, opening: OpeningProtection) {
  return runNativeProtectionCheck(db, client, opening);
}

export function runNativeProtectionCheck(db:Client,client:IExchangeClient|(()=>IExchangeClient),opening?:OpeningProtection,
    options?: ProtectionOptions):Promise<void>{
  const task = maintenanceTail.then(async () => {
    coverage.clear();
    let resolved:IExchangeClient;
    try{resolved=typeof client==="function"?client():client;}
    catch(error){throw new NativeProtectionError("client_initialization",undefined,error);}
    await syncNativeProtection(db,resolved,opening,options);
  }).catch(async error => {
    if (opening && error instanceof ProtectiveStopTriggerCrossedError) throw error;
    const failure=error instanceof NativeProtectionError?error:new NativeProtectionError("maintenance",undefined,error);
    await recordNativeProtectionFailure(db,failure);
    throw failure;
  });
  maintenanceTail = task.catch(() => {});
  return task;
}

async function syncNativeProtection(db: Client, client: IExchangeClient, opening?: OpeningProtection,
    {stopOnly = false, onRetainedStop, onLeg}: ProtectionOptions = {}): Promise<void> {
  if (!client.placeProtectiveStop || !client.getProtectiveStop || !client.cancelProtectiveStop) throw new Error("交易所未实现原生止损完整参数核验");
  try { await initNativeProtectionJournal(db); }
  catch (error) { throw new NativeProtectionError("journal_initialization", undefined, error); }
  const environment = quantEnvironment().id;
  // Capture before any position or order reads. Failure only disables the optional buffer.
  const revisionAtStart = await snapshotStopRevisions(db, environment).catch(() => undefined);
  await restoreFlatProtectionPointers(db, environment);
  if (!opening) await restoreVisibleNativeStops(db,client,environment);
  const portfolioOpening = !!opening?.portfolioId && (
    environment.startsWith("binance:testnet:") ||
    (environment.startsWith("binance:live:") && process.env.PORTFOLIO_ALLOW_LIVE_EXECUTION === "true")
  );
  if (portfolioOpening && opening) {
    const { portfolioApproval } = await import("../portfolio/admission");
    const approval = portfolioApproval.getStore();
    if (!approval || approval.id !== opening.portfolioId || approval.symbol + "_USDT" !== opening.contract ||
        approval.side !== opening.side || approval.stop !== opening.stopPrice || opening.quantity > approval.quantity ||
        !(await db.execute({
          sql: "SELECT 1 FROM account_risk_reservations WHERE id=? AND environment=? AND symbol=? AND side=? AND owner='ai' AND status='sending' AND quantity>=?",
          args: [approval.id, environment, approval.symbol, approval.side, opening.quantity],
        })).rows.length) throw Error("unverified_portfolio_opening");
  }
  if (opening && (!(portfolioOpening || (!opening.portfolioId && environment.startsWith("okx:testnet:"))) ||
      ![opening.quantity, opening.stopPrice].every(value => Number.isFinite(value) && value > 0)))
    throw new Error("验证单提前安装止损缺少可核验的环境、数量或价格");
  const assertEnvironment = (state: any) => {
    if (quantEnvironment().id !== environment || (state.environment && state.environment !== environment))
      throw new Error("原生保护账户或交易环境不一致，保留记录等待核对");
  };
  const resolvePending = async (key: string, state: any): Promise<ProtectiveStopDetails | null> => {
    assertEnvironment(state);
    if (state.pending.id) {
      const details = await client.getProtectiveStop!(state.contract, state.pending.id);
      if (details && (details.id !== state.pending.id || details.contract !== state.contract ||
          details.side !== state.side || typeof details.active !== "boolean"))
        throw new Error("原生保护回执归属或状态不一致");
      if (state.pending.operation === "amend") {
        if (!details) throw new Error("原生止损改单结果待核对，保留原单标识");
        return details;
      }
      if (details || !state.pending.clientOrderId || !client.getProtectiveStopByClientId) return details;
      // A pending-list endpoint may omit terminal orders; client-ID details can prove the terminal state.
    }
    if (!state.pending.clientOrderId || !client.getProtectiveStopByClientId)
      throw new Error("原生保护提交结果未知，当前交易所不能按客户端标识恢复；保留追踪，禁止重复提交");
    const details = await client.getProtectiveStopByClientId(state.contract, state.pending.clientOrderId);
    if (details === null) throw new MissingProtectionReceipt("原生保护提交结果未知，保留追踪等待查询，禁止重复提交");
    if (!details || details.contract !== state.contract || !details.id || details.side !== state.side ||
        typeof details.active !== "boolean" || (state.pending.id && details.id !== state.pending.id))
      throw new Error("恢复保护单合约或编号不一致");
    assertEnvironment(state);
    state.pending.id = details.id;
    await saveNativeProtection(db, key, state, state.pending, "identified");
    return details;
  };
  const cancel = async (contract: string, id: string, expectedSide?: "long" | "short") => {
    const read = async () => {
      const details = await client.getProtectiveStop!(contract, id);
      if (details === null) throw new MissingProtectionReceipt(`原生保护终态尚不可查询，保留追踪: ${contract}:${id}`);
      if (!details) throw new Error("原生保护查询结果无效，保留追踪");
      if (details.id !== id || details.contract !== contract || typeof details.active !== "boolean")
        throw new Error("原生保护查询归属或状态不一致，保留追踪");
      assertEnvironment(details);
      return details;
    };
    let details = await read();
    if (details.active) {
      let cancelErr: unknown = null;
      try {
        await client.cancelProtectiveStop!(contract, id);
      } catch (err) {
        if (!isAlreadyGoneProtectiveCancelError(err)) throw err;
        cancelErr = err;
      }
      const retryDelaysMs = [300, 500, 800, 1200];
      for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
        try {
          details = await read();
        } catch (err) {
          // Binance detail, history and open lists may all lag at the same time.
          if (environment.startsWith("binance:")) throw err;
          const lookupSide = details.side === "long" || details.side === "short" ? details.side : expectedSide;
          const errMsg = String((err as any)?.message || err || "");
          const isReceiptMissing =
            err instanceof MissingProtectionReceipt ||
            /algoOrder|does not exist|not found|unknown order|-2011|-2013|51400|51603|AUTO_ORDER_NOT_FOUND|ORDER_NOT_FOUND/i.test(errMsg) ||
            (err as any)?.status === 404;
          if (isReceiptMissing && client.findProtectiveStop && lookupSide) {
            const activeStop = await client.findProtectiveStop(contract, lookupSide).catch(() => undefined);
            if (activeStop !== undefined && activeStop?.id !== id) {
              details = { ...details, active: false };
              break;
            }
          }
          if (attempt === retryDelaysMs.length) throw err;
          await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]));
          continue;
        }
        if (!details.active) break;
        if (attempt < retryDelaysMs.length) {
          await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]));
        }
      }
      if (details.active) {
        if (cancelErr) throw cancelErr;
        throw new Error(`原生保护撤单尚未确认: ${contract}:${id}`);
      }
    }
    await closeNativeProtectionJournal(db, environment, details);
  };
  const snapshotStartedAt = Date.now();
  let positions;
  let complete = false;
  try {
    // An opening/closing order may invalidate a read already in flight. Retry only
    // this typed race, before any protection writes/cleanup or persistent failure.
    // Network retries remain owned by the adapter; no exchange write is replayed.
    for (let attempt = 0; ; attempt++) {
      try {
        ({ positions, complete } = await readReductionPositions(client));
        break;
      } catch (error) {
        if (!(error instanceof PositionSnapshotInvalidatedError) || attempt >= 4) throw error;
        const waitMs = (process.env.NODE_ENV === "test" ? 20 : 120) * (attempt + 1);
        logger.info({ retry: attempt + 1, waitMs }, "并发或下单使持仓快照失效，退避重读后核验原生止损");
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    }
    // Validate the entire snapshot before any write or flat-position cleanup.
    if (!Array.isArray(positions)) throw new Error("原生止损检查收到无效持仓快照");
    for (const position of positions) {
      if (!position || !["number", "string"].includes(typeof position.size) || String(position.size).trim() === "" ||
          !Number.isFinite(Number(position.size))) throw new Error("原生止损检查收到无效持仓数量");
      if (typeof position.contract !== "string" || !position.contract.trim()) throw new Error("原生止损检查收到无效持仓合约");
    }
  } catch (error) {
    const failure=new NativeProtectionError("get_positions",undefined,error);
    // Even a failed position fetch is evidence; it must not disappear between good checks.
    try {
      await recordNativeProtectionFailure(db,failure);
      const locals = await db.execute("SELECT * FROM positions WHERE ABS(CAST(quantity AS REAL))>0 AND opened_strategy LIKE 'multi_quant:%'");
      for (const row of locals.rows) await recordQuantProtection(db, [row], {
        contract: `${row.symbol}_USDT`, side: String(row.side), startedAt: snapshotStartedAt, error: failure.message,
      });
    } catch (auditError) { throw new AggregateError([error, auditError], `保护快照与失败记录均失败: ${String(error)}; ${String(auditError)}`); }
    throw failure;
  }
  const failures: Array<{ scope: string; error: unknown }> = [];
  const failed = async (scope: string, error: NativeProtectionError) => {
    failures.push({ scope, error });
    // Pause new risk as soon as a failure is known, while continuing coverage elsewhere.
    try { await recordNativeProtectionFailure(db,error); }
    catch (haltError) { failures.push({ scope: "account_halt", error: haltError }); }
  };
  const checkedCoverage = new Map<string, StopCoverage>();
  const activeKeys = new Set<string>();
  if (opening) {
    positions = positions.filter(position => position.contract === opening.contract && Number(position.size) !== 0 &&
      (String(position.positionSide || position.posSide || "").toLowerCase() === "short" || Number(position.size) < 0 ? "short" : "long") === opening.side);
    if (positions.length !== 1 || Math.abs(Math.abs(Number(positions[0].size)) - opening.quantity) > 1e-8)
      throw new NativeProtectionError("opening_position", opening.contract, "交易所仓位与本次开仓成交数量或方向不一致");
  } else {
    // Isolate Binance US Equity Perpetual ledger positions so crypto native protection never overwrites or halts on them.
    positions = await filterOutTokenizedStockExchangePositions(db, environment, positions);
  }
  for (const position of positions) {
    const size = Number(position.size);
    if (size === 0) continue;
    const contract = String(position.contract);
    const symbol = contract.replace(/_USDT$/, "");
    const side = String(position.positionSide || position.posSide || "").toLowerCase() === "short" || size < 0 ? "short" : "long";
    const key = `${prefix}${contract}:${side}`;
    activeKeys.add(key);
    const startedAt = snapshotStartedAt;
    let checkedRows: Array<Record<string, any>> = [];
    let verifiedStop: { id: string; price: number; details: ProtectiveStopDetails } | undefined;
    let wroteExchange = false;
    let flatAfterTrigger = false;
    let coverageAtRisk = false;
    let readUnavailable = false;
    const readWithTransientRetry = async <T>(fn: () => Promise<T>): Promise<T> => {
      try {
        return await fn();
      } catch (err) {
        if (opening || wroteExchange || !(err instanceof ExchangeReadUnavailableError)) throw err;
        logger.warn({ contract, side, err: err.message }, "原生止损只读巡检遇到瞬时不可用，400ms 后重试一次");
        await new Promise((resolve) => setTimeout(resolve, 400));
        return fn();
      }
    };
    const task = (async () => {
      // 防御性隔离：若交易所出现未登记的新美股永续仓位，跳过加密原生保护（由美股独立模块按仅观测处理）
      if (!opening && (await isUsEquityExchangeSymbol(symbol))) {
        return;
      }
      const rows = await db.execute({ sql: "SELECT position_uid,exchange,symbol,side,quantity,entry_order_id,entry_price,stop_loss,leverage,risk_profile,intent_note,opened_strategy,source FROM positions WHERE symbol=? AND side=? AND ABS(CAST(quantity AS REAL))>0", args: [symbol, side] });
      checkedRows = rows.rows;
      const stored = await db.execute({ sql: "SELECT value FROM system_config WHERE key=?", args: [key] });
      let state = stored.rows[0] ? JSON.parse(String(stored.rows[0].value)) : { contract, side, environment, retiredIds: [] };
      if (environment.startsWith("binance:") && state.cleanupPending && state.pending)
        throw new Error("同合约旧止损仍待清理，不接管新仓或撤销当前保护");
      // 外部手动开仓（仅观测不干预）：只读同步交易所现有原生止损供前端展示，绝不强制补挂止损或触发熔断
      if (!opening && checkedRows.length > 0 && checkedRows.every((r) => isExternalObserveOnlyPosition(r))) {
        try {
          const existingStop = client.findProtectiveStop
            ? await readWithTransientRetry(() => client.findProtectiveStop!(contract, side))
            : null;
          if (existingStop?.active && Number(existingStop.triggerPrice) > 0) {
            const exSl = Number(existingStop.triggerPrice);
            await saveNativeProtection(db, key, {
              id: existingStop.id,
              price: exSl,
              contract,
              side,
              environment,
              retiredIds: [],
            });
            await reverseSyncExchangeStopToLocal(db, symbol, side, checkedRows, exSl, existingStop.id);
            verifiedStop = { id: existingStop.id, price: exSl, details: existingStop };
          } else {
            await db.execute({ sql: "DELETE FROM system_config WHERE key=?", args: [key] });
            if (checkedRows.some((r) => Number(r.stop_loss) > 0)) {
              await reverseSyncExchangeStopToLocal(db, symbol, side, checkedRows, null, null);
            }
          }
        } catch (err) {
          logger.warn({ contract, side, err: String(err) }, "外部手动仓原生止损只读同步跳过（不影响观测状态）");
        }
        return;
      }
      await assertNativeProtectionPointers(db, environment, { contract, side });
      if (opening && checkedRows.length) throw new Error("同侧仓位已有本地归属，不能按单笔成交调整全仓止损");
      const hasExistingTrackedStop = Boolean(!client.amendProtectiveStop && state.id && !state.cleanupPending && !state.pending);
      const target = opening
        ? { price: alignContractPrice(opening.stopPrice, await client.getContractInfo(contract), side === "long" ? "up" : "down"), exactMatch: false, tick: 0 }
        : await readWithTransientRetry(() => getRequiredNativeStopTarget(db, client, position, side, rows.rows, { hasExistingTrackedStop }));
      const price = target.price;
      const matchesTarget = (stop: ProtectiveStopDetails | null, expectedPrice = price) => {
        if (!protectiveStopMatches(stop, { contract, side, price: expectedPrice })) return false;
        if (!target.exactMatch) return true;
        const tol = Math.max(target.tick > 0 ? target.tick * 0.55 : 0, expectedPrice * 1e-5, 1e-8);
        return typeof stop?.triggerPrice === "number" && Math.abs(stop.triggerPrice - expectedPrice) <= tol;
      };
      if (state.contract !== contract || state.side !== side) throw new Error("原生保护本地归属冲突");
      assertEnvironment(state);
      const save = (intent?: {clientOrderId?: string; id?: string}, status?: "identified" | "verified" | "closed") => {
        assertEnvironment(state);
        return saveNativeProtection(db, key, state, intent, status);
      };
      const rejectTerminal = async (id: string) => {
        if (!await stopIsTerminal(db, environment, contract, side, id)) return;
        // Only resolve this submission. Never cancel the old protection or retire a replacement.
        if (state.pending?.id === id && !state.pending.operation) {
          const intent = state.pending;
          delete state.pending;
          await save(intent, "closed");
        }
        throw new Error("原生止损已有终态，拒绝陈旧活动回执");
      };
      const accept = async (details: ProtectiveStopDetails) => {
        const intent = state.pending;
        const retiredIds = [...new Set<string>([...(state.retiredIds || []), ...(state.id && state.id !== details.id ? [state.id] : [])])].filter(id => id !== details.id);
        state = { id: details.id, price: details.triggerPrice, contract, side, environment, retiredIds };
        await save(intent, "verified");
        await rejectTerminal(details.id);
        verifiedStop = { id: details.id, price: details.triggerPrice!, details };
        // Only retire previous coverage after its replacement has passed the full parameter check.
        for (const id of retiredIds) await cancel(contract, id, side);
        if (retiredIds.length) { state.retiredIds = []; await save(); }
      };
      const confirmPending = async (details: ProtectiveStopDetails | null) => {
        if (!details) throw new MissingProtectionReceipt(`原生止损未确认生效: ${contract}:${state.pending.id}`);
        if (details.id !== state.pending.id || details.contract !== contract || details.side !== side)
          throw new Error("原生止损回执归属不一致");
        if (details.active) await rejectTerminal(details.id);
        const frozenAmendmentSatisfied = state.pending.operation !== "amend" ||
          protectiveStopMatches(details, { contract, side, price: state.pending.price });
        if (!frozenAmendmentSatisfied || !protectiveStopMatches(details, { contract, side, price })) {
          if (state.pending.operation === "amend") throw new Error("原生止损改单尚未满足保护要求，保留原单等待核对");
          await cancel(contract, state.pending.id, side);
          const intent = state.pending;
          delete state.pending; await save(intent, "closed");
          throw new Error("原生保护返回参数与冻结止损不一致，已撤销不合格候选并保留旧保护");
        }
        await accept(details);
      };
      if (state.pending) {
        // A failed lookup keeps the ID durable and cannot create another order on the next cycle.
        coverageAtRisk = !state.id && !state.pending.operation;
        const pending = await resolvePending(key, state);
        if (pending?.active) await rejectTerminal(pending.id);
        if (pending?.active && (state.pending.operation === "amend" || environment.startsWith("binance:")) &&
            protectiveStopMatches(pending,{contract,side,price:state.pending.price}) &&
            !protectiveStopMatches(pending,{contract,side,price})) {
          // A delayed receipt can prove the frozen price even after the local target changed.
          const intent=state.pending;
          state.id=pending.id; state.price=pending.triggerPrice;
          delete state.pending; await save(intent,"verified");
          coverageAtRisk = false;
        } else {
          if (!pending || pending.active) { await confirmPending(pending); return; }
          const intent = state.pending;
          delete state.pending; await save(intent, "closed");
        }
      }
      const current = state.id ? await readWithTransientRetry(() => client.getProtectiveStop!(contract, state.id)) : null;
      if (current && (current.id !== state.id || current.contract !== contract || current.side !== side ||
          typeof current.active !== "boolean")) throw new Error("原生止损回执归属或状态不一致");
      if (current?.active === false) await observeInactiveStop(db, environment, current);
      if (!opening && !wroteExchange && environment.startsWith("binance:") &&
          current && !current.active && (current.execution || current.unresolvedTrigger)) {
        if (current.id !== state.id || current.contract !== contract || current.side !== side ||
            !current.stopMarket || !current.closeAll || !current.reduceOnly || !current.markPrice)
          throw new Error("触发止损与跟踪仓位不一致");
        // A stop may execute after the initial position snapshot. Keep the pointer
        // for exit accounting. Never replace the stop from that obsolete snapshot.
        for (let pass = 0; pass < 2; pass++) {
          const fresh = await client.getPositions(2, { forceRefresh: true });
          validateExchangePositions(fresh);
          if (fresh.some(row => Number(row.size) !== 0 && (typeof row.contract !== "string" ||
              !/^[A-Z0-9]+_USDT$/.test(row.contract) || row.contract === contract)))
            throw new Error("止损触发后未确认空仓，需核对保护与成交");
        }
        flatAfterTrigger = true;
        logger.info({ contract, side, orderId: state.id }, "原生止损触发后两次确认空仓，保留成交核对记录");
        return;
      }
      if (matchesTarget(current)) { await accept(current!); return; }
      const adoptOrAmend = async (existing: ProtectiveStopDetails | null) => {
        if (!existing) return false;
        if (matchesTarget(existing)) { await accept(existing); return true; }
        const matchesStopShape = existing.active && existing.contract === contract && existing.side === side &&
          existing.closeAll && existing.reduceOnly && existing.markPrice && existing.stopMarket && Boolean(existing.triggerPrice);
        if (!matchesStopShape)
          throw new Error("已有全仓条件单不符合止损保护要求，保留原单并暂停新增风险");
        if (!client.amendProtectiveStop) {
          // Never withdraw the last full stop to attempt a non-atomic price change.
          if (state.id && existing.id === state.id) {
            if (!opening && protectiveStopMatches(existing, { contract, side, price })) {
              logger.warn({ contract, side, actual: existing.triggerPrice, target: price }, "保留更紧的原生止损，未执行非原子改价");
              await accept(existing);
              return true;
            }
            // A pending tightening is still a failed sync. Separately attest coverage of
            // this exact fill so the fill guard need not liquidate a protected position.
            const mark = Number(position.markPrice);
            const owner = checkedRows[0];
            if (onRetainedStop && !opening && environment.startsWith("binance:") &&
                state.environment === environment && !state.cleanupPending && !state.pending &&
                checkedRows.length === 1 && owner.position_uid && owner.exchange === "binance" &&
                !isExternalObserveOnlyPosition(owner) && Math.abs(Number(owner.quantity)-Math.abs(size)) < 1e-8 &&
                existing.triggerPrice === state.price && protectiveStopMatches(existing,{contract,side,price:state.price}) &&
                Number.isFinite(mark) && mark > 0 && (side === "long" ? state.price < mark : state.price > mark) &&
                (await db.execute({sql:`SELECT 1 FROM native_protection_intents WHERE environment=? AND contract=?
                  AND side=? AND order_id=? AND status='verified' AND price=?`,
                  args:[environment,contract,side,existing.id,state.price]})).rows.length) {
              assertEnvironment(state);
              onRetainedStop({symbol,side,positionUid:String(owner.position_uid), quantity:Math.abs(size),
                orderId:existing.id, actual:state.price, target:price});
            }
            throw new Error(`交易所不支持原子改价，保留旧止损 ${existing.triggerPrice}，目标 ${price} 尚未生效`);
          }
          const markRef = Number(position.markPrice ?? position.currentPrice ?? position.entryPrice ?? 0);
          const triggerPx = Number(existing.triggerPrice || 0);
          const validDirection = markRef > 0 && triggerPx > 0
            ? (side === "long" ? triggerPx < markRef : triggerPx > markRef)
            : triggerPx > 0;
          if (!opening && checkedRows.length > 0 && validDirection) {
            logger.info(
              { contract, side, prevId: state.id || null, newId: existing.id, newPrice: triggerPx, prevTarget: price },
              "检测到用户在交易所手动调整原生止损单，已反向同步至本地保护线（不触发熔断）",
            );
            // 若旧追踪单已被用户在交易所撤销（current 为空或非 active），不再加入 retiredIds 重复撤销核验
            if (!current || !current.active) {
              state.id = undefined;
              state.retiredIds = (state.retiredIds || []).filter((rid: string) => rid !== existing.id);
            }
            await accept(existing);
            await recordVerifiedExternalNativeProtection(db, environment, existing);
            await reverseSyncExchangeStopToLocal(db, symbol, side, checkedRows, triggerPx, existing.id);
            return true;
          }
          throw new Error("已有全仓条件单不符合止损保护要求，保留原单并暂停新增风险");
        }
        assertEnvironment(state);
        state.pending = { clientOrderId: newNativeProtectionId(), id: existing.id, operation: "amend", price, createdAt: Date.now() };
        await prepareNativeProtection(db, key, state);
        wroteExchange = true;
        try { await client.amendProtectiveStop(contract, existing.id, side, price, state.pending.clientOrderId); }
        catch (error) {
          if (!(error instanceof ProtectiveStopTriggerCrossedError) || (state.id && state.id !== existing.id)) throw error;
          const rejected = state.pending;
          state.id = existing.id; state.price = existing.triggerPrice;
          delete state.pending;
          await save(rejected, "closed");
          throw error;
        }
        await confirmPending(await client.getProtectiveStop!(contract, existing.id));
        return true;
      };
      if (environment.startsWith("binance:") && current?.active) {
        // A live but insufficient stop cannot cover the managed remainder.
        // Compare against its own receipt so a deferred tightening is harmless.
        coverageAtRisk = !protectiveStopMatches(current,{contract,side,price:current.triggerPrice!});
        await adoptOrAmend(current);
        return;
      }
      if (client.findProtectiveStop && await adoptOrAmend(await client.findProtectiveStop(contract, side))) return;
      if (environment.startsWith("binance:") && state.id && !current)
        throw new MissingProtectionReceipt("原生止损尚不可见，禁止重复提交");
      if (state.rejected) {
        coverageAtRisk = true;
        throw new Error("原生止损已明确拒绝，等待降险核对");
      }
      assertEnvironment(state);
      state.environment = environment;
      state.pending = { clientOrderId: newNativeProtectionId(), price, createdAt: Date.now() };
      await prepareNativeProtection(db, key, state);
      // Allow the existing client-ID recovery pass to resolve a lost response before escalating.
      coverageAtRisk = false;
      assertEnvironment(state);
      let id: string;
      wroteExchange = true;
      try { id = await client.placeProtectiveStop!(contract, side, price, state.pending.clientOrderId); }
      catch (error) {
        if (environment.startsWith("binance:") && error instanceof Error &&
            error.message.startsWith("Binance POST /fapi/v1/algoOrder failed: 400 (code -1111)")) {
          const rejected = state.pending;
          coverageAtRisk = true;
          state.rejected = { clientOrderId: rejected.clientOrderId, code: -1111, price };
          delete state.pending;
          await save(rejected, "closed");
          throw error;
        }
        if (!(error instanceof ProtectiveStopAlreadyExistsError) && !(error instanceof ProtectiveStopTriggerCrossedError) &&
            !(error instanceof ProtectiveStopPositionMissingError)) {
          // An interrupted POST can already be live. Never repeat it or adopt a different ID.
          const env = quantEnvironment();
          if (env.exchange !== "binance" || env.network !== "testnet" ||
              !(portfolioOpening || checkedRows.some(r => r.opened_strategy === "portfolio")) ||
              !client.getProtectiveStopByClientId) throw error;
          for (const delay of [0, 350]) {
            if (delay) await new Promise(resolve => setTimeout(resolve, delay));
            assertEnvironment(state);
            const recovered = await resolvePending(key, state).catch(() => null);
            if (recovered) {
              await confirmPending(recovered);
              return;
            }
          }
          throw error;
        }
        // These responses prove no new order was created. Close only the rejected intent.
        const rejected = state.pending;
        delete state.pending; await save(rejected, "closed");
        if (error instanceof ProtectiveStopPositionMissingError) {
          const verifyFlat = async () => {
            const fresh = await client.getPositions(2, { forceRefresh: true });
            validateExchangePositions(fresh);
            if (fresh.some(row => Number(row.size) !== 0 && (typeof row.contract !== "string" || row.contract === contract))) throw error;
          };
          await verifyFlat();
          const local = await db.execute({ sql: "SELECT 1 FROM positions WHERE symbol=? AND side=? AND ABS(CAST(quantity AS REAL))>0 LIMIT 1", args: [symbol, side] });
          if (local.rows.length) {
            if (!client.getOpenConditionalOrders) throw error;
            const orders = await client.getOpenOrders(contract);
            const conditions = await client.getOpenConditionalOrders(contract);
            if (!Array.isArray(orders) || orders.length || !Array.isArray(conditions) || conditions.length) throw error;
            await verifyFlat();
            // Read local positions and the durable close journal together: accounting may finish between exchange reads.
            // Only existing full reduce-only closes may account for a remaining local position.
            const uncovered = await db.execute({
              sql: `SELECT 1 FROM positions p WHERE p.symbol=? AND p.side=? AND ABS(CAST(p.quantity AS REAL))>0
                AND NOT EXISTS (
                  SELECT 1 FROM quant_order_intents q
                  WHERE q.symbol=p.symbol AND q.environment=? AND q.action='close'
                    AND q.status IN ('submitted','acknowledged','uncertain','accounting')
                    AND json_extract(q.context_json,'$.position.position_uid')=p.position_uid
                    AND json_extract(q.context_json,'$.position.symbol')=p.symbol
                    AND json_extract(q.context_json,'$.position.side')=p.side
                    AND json_extract(q.request_json,'$.contract')=?
                    AND json_type(q.request_json,'$.reduceOnly')='true'
                    AND json_type(q.request_json,'$.size') IN ('integer','real')
                    AND CAST(json_extract(q.request_json,'$.size') AS REAL) * ? > 0
                    AND CAST(json_extract(q.request_json,'$.size') AS REAL) * ? >= ABS(CAST(p.quantity AS REAL)) - 1e-8
                ) LIMIT 1`,
              args: [symbol, side, environment, contract, side === "long" ? -1 : 1, side === "long" ? -1 : 1],
            });
            if (uncovered.rows.length) {
              const readLocals = () => db.execute({
                sql: "SELECT * FROM positions WHERE symbol=? AND side=? AND ABS(CAST(quantity AS REAL))>0",
                args: [symbol, side],
              });
              const release = tryAcquireTradeExecution(symbol, false);
              if (!release) {
                // Reconciliation already holding the lock may have finished during the fresh read.
                await verifyFlat();
                if ((await readLocals()).rows.length) throw error;
              } else {
                try {
                  await verifyFlat();
                  assertEnvironment(state);
                  const { rows: locals } = await readLocals();
                  if (locals.length) {
                    if (!locals.every(isQuantPosition) || (await pendingQuantOrders(db, symbol)).length ||
                        (await pendingPositionCycleOrders(db)).some(order => order.symbol === symbol)) throw error;
                    const actionTable = await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='position_action_intents'");
                    if (actionTable.rows.length && (await db.execute({
                      sql: "SELECT 1 FROM position_action_intents WHERE symbol=? AND status IN ('pending','filled','uncertain') LIMIT 1",
                      args: [symbol],
                    })).rows.length) throw error;
                    const settled = await settleOwnedPositionChange({ dbClient: db, exchangeClient: client, locals, exchangeSize: 0 });
                    if (!settled.settled) throw new Error(settled.reason || error.message);
                    logger.info({ contract, side }, "已用交易所成交完成全平对账");
                  }
                } finally { release(); }
              }
            } else {
              logger.info({ contract, side }, "已确认交易所空仓且无挂单，由原平仓流程继续完成本地记账");
            }
          }
          assertEnvironment(state);
          checkedRows = [];
          activeKeys.delete(key);
          logger.info({ contract, side }, "保护委托明确拒绝，重新核对确认仓位已归零");
          return;
        }
        if (error instanceof ProtectiveStopTriggerCrossedError || !client.findProtectiveStop) throw error;
        if (await adoptOrAmend(await client.findProtectiveStop(contract, side))) return;
        throw new Error("OKX 拒绝重复全仓保护单，但原单尚未查明，保留待核对");
      }
      state.pending.id = id; await save(state.pending, "identified");
      await rejectTerminal(id);
      await confirmPending(await client.getProtectiveStop!(contract, id));
    })();
    try {
      await task;
      if (flatAfterTrigger) continue;
      if (verifiedStop && await stopIsTerminal(db, environment, contract, side, verifiedStop.id)) {
        verifiedStop = undefined;
        throw new Error("原生止损核验完成前已失效");
      }
      if (opening && !verifiedStop) throw new Error("验证单尚未取得原生止损生效证据");
      await recordQuantProtection(db, checkedRows, { contract, side, startedAt, stop: verifiedStop });
    } catch (error) {
      if (opening && error instanceof ProtectiveStopTriggerCrossedError) throw error;
      // Only a pure pre-write read failure may stay classified as exchange_read_unavailable.
      const classifiedCause = wroteExchange && error instanceof ExchangeReadUnavailableError
        ? new Error(error.message)
        : error;
      const failure=new NativeProtectionError("sync_position",contract,classifiedCause);
      readUnavailable = failure.kind === "exchange_read_unavailable";
      await failed(`${contract}:${side}`, failure);
      if (!opening && environment.startsWith("binance:") && !readUnavailable && !verifiedStop &&
          (coverageAtRisk || error instanceof MissingProtectionReceipt || missingBinanceStop(error))) {
        try { await requestNativeReduction(db, client, environment, contract, side); }
        catch (cause) { await failed("reduction", new NativeProtectionError("reduction", contract, cause)); }
      }
      try { await recordQuantProtection(db, checkedRows, { contract, side, startedAt, error: failure.message }); }
      catch (auditError) { await failed(`${contract}:${side}:audit`, new NativeProtectionError("protection_audit",contract,auditError)); }
    } finally {
      const owner = checkedRows[0];
      if (!opening && !flatAfterTrigger && (!readUnavailable || verifiedStop) && checkedRows.length === 1 &&
          owner.position_uid && owner.entry_order_id && owner.exchange === quantEnvironment().exchange &&
          !isExternalObserveOnlyPosition(owner) && Number(owner.quantity) === Math.abs(size) &&
          (side === "long" ? size > 0 : size < 0)) {
        const leg: NativeProtectionLeg = { environment, symbol, side, positionUid: String(owner.position_uid),
          entryId: String(owner.entry_order_id), quantity: Math.abs(size) };
        if (revisionAtStart && verifiedStop && leg.positionUid.trim() && leg.entryId.trim())
          checkedCoverage.set(key, { ...leg, revision: revisionAtStart(contract), startedAt, details: { ...verifiedStop.details } });
        onLeg?.(leg, Boolean(verifiedStop));
      }
    }
  }
  if (opening) {
    if (failures.length) throw failures[0].error;
    return;
  }
  // An incomplete account snapshot can prove a live leg, never authorize flat-position cleanup.
  const stops = complete ? await db.execute({ sql: "SELECT key,value FROM system_config WHERE key LIKE ?", args: [`${prefix}%`] }) : { rows: [] };
  for (const row of stops.rows) {
    if (activeKeys.has(String(row.key))) continue;
    let contract:string|undefined;
    let stop: any;
    let cleanupStateText = String(row.value);
    try {
      stop = JSON.parse(String(row.value));
      contract=stop.contract;
      assertEnvironment(stop);
      await assertNativeProtectionPointers(db, environment, { contract: stop.contract, side: stop.side });
      if (environment.startsWith("binance:") && stop.pending && !stop.pending.operation && !stop.id) {
        await reconcileFlatBinanceSubmission(db, client, environment, String(row.key), cleanupStateText);
        continue;
      }
      if (!stop.cleanupPending) {
        stop.cleanupPending = true;
        await saveNativeProtection(db, String(row.key), stop);
        cleanupStateText = JSON.stringify(stop);
      }
      if (stop.pending) await resolvePending(String(row.key), stop);
      const cleanupSide = stop.side === "long" || stop.side === "short" ? stop.side : undefined;
      for (const id of new Set<string>([stop.id, stop.pending?.id, ...(stop.retiredIds || [])].filter(Boolean))) await cancel(stop.contract, id, cleanupSide);
      if (stop.pending) {
        const intent = stop.pending;
        delete stop.pending;
        await saveNativeProtection(db, String(row.key), stop, intent, "closed");
      }
      await db.execute({ sql: "DELETE FROM system_config WHERE key=?", args: [String(row.key)] });
    } catch (error) {
      if (error instanceof MissingProtectionReceipt && stop?.cleanupPending && !stop.pending && !stop.retiredIds?.length &&
          typeof stop.id === "string" && stop.id && contract && ["long", "short"].includes(stop.side) &&
          row.key === `${prefix}${contract}:${stop.side}` && stop.environment === environment &&
          environment.startsWith("okx:") && client.getOpenConditionalOrders) {
        try {
          const owned = await db.execute({
            sql: "SELECT environment,contract,side,status FROM native_protection_intents WHERE order_id=?",
            args: [stop.id],
          });
          if (owned.rows.some(item => item.status === "verified") && owned.rows.every(item =>
            item.environment === environment && item.contract === contract && item.side === stop.side &&
            (item.status === "verified" || item.status === "closed"))) {
            const orders = await client.getOpenOrders(contract);
            const conditional = await client.getOpenConditionalOrders(contract);
            const fresh = await client.getPositions(2, { forceRefresh: true });
            validateExchangePositions(fresh);
            const local = await db.execute({
              sql: "SELECT 1 FROM positions WHERE symbol=? AND ABS(CAST(quantity AS REAL))>0 LIMIT 1",
              args: [contract.replace(/_USDT$/, "")],
            });
            if (Array.isArray(orders) && !orders.length && Array.isArray(conditional) && !conditional.length &&
                !fresh.some(item => Number(item.size) !== 0 && (typeof item.contract !== "string" || item.contract === contract)) &&
                !local.rows.length) {
              assertEnvironment(stop);
              if (!stop.cleanupReceiptDeferred) {
                const change = await db.execute({
                  sql: "UPDATE system_config SET value=?,updated_at=? WHERE key=? AND value=?",
                  args: [JSON.stringify({ ...stop, cleanupReceiptDeferred: true }), new Date().toISOString(), String(row.key), cleanupStateText],
                });
                if (change.rowsAffected !== 1) throw new Error("保护单清理状态在核对期间变化");
                logger.info({ contract, side: stop.side }, "合约已归零且无挂单，保留保护单终态追踪");
              }
              continue;
            }
          }
        } catch (recheckError) {
          error = recheckError;
        }
      }
      await failed(String(row.key), new NativeProtectionError("cleanup_stop",contract,error));
      if (stop?.cleanupReceiptDeferred) {
        delete stop.cleanupReceiptDeferred;
        await db.execute({
          sql: "UPDATE system_config SET value=?,updated_at=? WHERE key=? AND value=?",
          args: [JSON.stringify(stop), new Date().toISOString(), String(row.key), cleanupStateText],
        });
      }
    }
  }
  // Also surface orphaned submissions with neither a position nor an operational pointer.
  try { await assertNativeProtectionPointers(db, environment); }
  catch (error) { await failed("journal", new NativeProtectionError("journal",undefined,error)); }
  if (failures.length) {
    if (
      failures.every(
        (item) =>
          item.scope !== "account_halt" &&
          item.error instanceof NativeProtectionError &&
          item.error.stage === "sync_position" &&
          item.error.kind === "exchange_read_unavailable",
      )
    ) {
      throw failures.length === 1
        ? failures[0].error
        : new NativeProtectionError(
            "sync_position",
            undefined,
            new ExchangeReadUnavailableError(
              failures
                .map((item) => `${item.scope}: ${item.error instanceof Error ? item.error.message : String(item.error)}`)
                .join("; "),
            ),
          );
    }
    throw new AggregateError(failures.map(item => item.error),
      `原生保护维护失败: ${failures.map(item => `${item.scope}: ${item.error instanceof Error ? item.error.message : String(item.error)}`).join("; ")}`);
  }
  for (const [key, proof] of checkedCoverage) {
    if (await stopIsTerminal(db, environment, proof.details.contract, proof.side, proof.details.id))
      checkedCoverage.delete(key);
  }
  coverage = checkedCoverage;
  if (!opening && !stopOnly) {
    // 止损核验通过后非阻断同步所有加密在持仓位的交易所原生止盈条件单，失败仅告警绝不触发熔断
    await syncAllCryptoNativeTakeProfits(db, client).catch(() => {});
  }
}
