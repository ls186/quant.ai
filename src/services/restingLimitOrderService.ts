import { assertDispatchOpen, finalAuthorization } from "./dispatchSafety";
import { assertConditionalRiskClear, ConditionalRiskError } from "./conditionalRisk";
import { fetchCryptoRiskAccount, readCryptoRiskAccount, readCryptoRiskRows, CryptoRiskReadError } from "./cryptoRiskReads";
import { assertFreshMidTermEntry } from "./midTermEntryGuard";
import {linkManualReceipt} from "../api/manualReceipts";
import { assertEntryAuthorized, entryRestriction, revocationReason, verifyEntryReceipt } from "./instrumentEntryGuard";
import { randomBytes } from "node:crypto";
import {installRestingProjection,restingStillEnabled} from "../portfolio/resting";
import {portfolioApproval,acquireAdmission,staleDecision,type Admission} from "../portfolio/admission";
import { getDecisionExecutionState } from "../utils/decisionExecutionContext";
import { normalizeBaseSymbol } from "../utils/indicators";
import { getAiLoopMaxLeverage, getAiLoopMaxPositions, isQuantManagedPosition } from "../quant/quantPositionOwnership";
import { isTradingLoopsEnabled } from "../system/tradingLoopsSwitch";
import { dispatchExecutionGuard } from "./decisionDispatch";
import type { Client } from "@libsql/client";
import { createLogger } from "../utils/loggerUtils";
import { createClient } from "../database/runtimeClient";
import { createExchangeClient, getExchangeCapabilities, getExchangeType, type IExchangeClient } from "./exchangeClient";
import { getRuntimeNumber, getRuntimeString, getRuntimeStringUncached } from "../utils/runtimeConfig";
import { alignOrderPrice, contractNumber, floorOrderQuantity, meetsMinimumNotional, parseFilledOrder, readContractQuantityRules } from "../utils/orderUtils";
import { withEntryAccount, readEntryEvidence, assertAccountRiskIncreaseAllowed, getAccountHalt, effectiveAccountSafetyMode, inspectAndApplyAccountSafety, isFreshVerifiedLiveAccountRisk, isVerifiedAccountDrawdownBlocked, type LiveAccountRisk } from "./accountSafety";
import { OrderNotSubmittedError } from "./orderSubmissionError";
import { quantEnvironment } from "../quant/environment";
import { freezeCycleExitRisk, validateCycleExitRisk, type PositionCycleExitRisk } from "../scanner/utils/positionCycleExitRisk";
import { ensureNativeProtection } from "./nativeProtection";
import {
  assertCryptoCrossEngineRiskBudget,
  ensureCryptoNativeProtectionOrEmergencyClose,
} from "./cryptoOrderGateway";
import { stampTradeAttribution } from "./tradeSourceAttribution";
import { syncNativeTakeProfitForContract } from "./nativeTakeProfit";
import { tryAcquireTradeExecution } from "../utils/tradeExecutionLock";
import { claimRestingFill, distinctFills } from "./fillOwnership";
import { getChinaTimeISO } from "../utils/timeUtils";
import { RISK_PARAMS } from "../config/riskParams";
import { buildExchangePositionKey } from "../utils/positionProfiles";
import { evaluateCurrentEventRisk } from "./eventRiskOverlay";

const logger = createLogger({ name: "resting-limit-orders", level: "info" });

const defaultDb = createClient({
  url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

const schemaReady = new WeakMap<Client, Promise<void>>();

export function initRestingLimitOrdersStorage(db: Client = defaultDb): Promise<void> {
  let ready = schemaReady.get(db);
  if (!ready) {
    ready = db.execute(`
      CREATE TABLE IF NOT EXISTS llm_resting_orders (
        id TEXT PRIMARY KEY,
        environment TEXT NOT NULL,
        symbol TEXT NOT NULL,
        contract TEXT NOT NULL,
        side TEXT NOT NULL,
        order_id TEXT,
        limit_price REAL NOT NULL,
        quantity REAL NOT NULL,
        leverage INTEGER NOT NULL,
        margin_usdt REAL NOT NULL,
        stop_loss REAL NOT NULL,
        take_profit REAL,
        invalidation_price REAL NOT NULL,
        runaway_price REAL NOT NULL,
        risk_profile TEXT NOT NULL,
        time_horizon TEXT NOT NULL,
        position_cycle_candidate_id TEXT,
        intent_note TEXT,
        exit_risk_json TEXT,
        status TEXT NOT NULL,
        filled_quantity REAL NOT NULL DEFAULT 0,
        avg_fill_price REAL,
        cancel_reason TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `).then(async () => {
      const tx = await db.transaction("write");
      try {
        const columns = await tx.execute("PRAGMA table_info(llm_resting_orders)");
        if (!columns.rows.some(row => row.name === "owner"))
          await tx.execute("ALTER TABLE llm_resting_orders ADD COLUMN owner TEXT");
        for(const column of ["decision_id","strategy_version"])
          if(!columns.rows.some(row=>row.name===column))await tx.execute("ALTER TABLE llm_resting_orders ADD COLUMN "+column+" TEXT");
        if (columns.rows.some(row => row.name === "intent_note"))
          await tx.execute("UPDATE llm_resting_orders SET owner='midterm_4h_trend' WHERE (owner IS NULL OR owner='') AND intent_note LIKE '%midterm_4h%'");
        await tx.commit();
      } catch (error) { await tx.rollback(); throw error; }
      finally { tx.close(); }
    }).catch((err) => {
      schemaReady.delete(db);
      throw err;
    });
    schemaReady.set(db, ready);
  }
  return ready;
}

export interface RestingLimitOrderRecord {
  id: string;
  environment: string;
  symbol: string;
  contract: string;
  side: "long" | "short";
  order_id: string | null;
  limit_price: number;
  quantity: number;
  leverage: number;
  margin_usdt: number;
  stop_loss: number;
  take_profit: number | null;
  invalidation_price: number;
  runaway_price: number;
  risk_profile: "medium_term" | "long_term";
  time_horizon: "medium_term" | "long_term";
  position_cycle_candidate_id: string | null;
  intent_note: string | null;
  exit_risk_json: string | null;
  owner: "llm" | "midterm_4h_trend" | "portfolio" | null;
  decision_id?: string;
  strategy_version?: string;
  status: "preparing" | "uncertain" | "open" | "filled" | "partially_filled" | "cancelled" | "expired" | "failed";
  filled_quantity: number;
  avg_fill_price: number | null;
  cancel_reason: string | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

export interface PlaceLlmRestingLimitOrderInput {
  symbol: string;
  side: "long" | "short";
  limitPrice: number;
  stopLoss: number;
  takeProfit?: number;
  leverage: number;
  amountUsdt: number;
  riskProfile: "medium_term" | "long_term";
  timeHorizon: "medium_term" | "long_term";
  ttlMinutes?: number;
  invalidationPrice?: number;
  positionCycleCandidateId?: string;
  intentNote: string;
  /** Internal engine tag (never exposed to LLM tool schema). */
  signalBarClose?: number;
  sourceMode?: "llm" | "midterm_4h_trend" | "portfolio";
  /** Internal dashboard manual override flags (ignored inside LLM decision execution). */
  bypassFeatureGate?: boolean;
  allowExistingPositionAdd?: boolean;
  maxTtlMinutesOverride?: number;
  maxDistancePctOverride?: number;
}

export interface PlaceLlmRestingLimitOrderResult {
  entryTiming?: { checkedAt: number };
  success: boolean;
  status?: "resting";
  state?: "open" | "reconciling" | "unfilled";
  reasonCode?: string;
  message: string;
  orderId?: string;
  clientOrderId?: string;
  symbol?: string;
  side?: "long" | "short";
  limitPrice?: number;
  stopLoss?: number;
  takeProfit?: number;
  invalidationPrice?: number;
  runawayPrice?: number;
  quantity?: number;
  leverage?: number;
  marginUsdt?: number;
  expiresAt?: string;
}

function normalizeSymbol(raw: string): string {
  return normalizeBaseSymbol(raw);
}

function isBenignCancelError(error: unknown): boolean {
  const msg = String((error as any)?.message || error || "").toLowerCase();
  return (
    msg.includes("-2011") ||
    msg.includes("51400") ||
    msg.includes("51603") ||
    msg.includes("order_not_found") ||
    msg.includes("unknown order") ||
    msg.includes("order does not exist") ||
    msg.includes("already")
  );
}

function isPostOnlyCrossError(error: unknown): boolean {
  if (!(error instanceof OrderNotSubmittedError)) return false;
  const msg = String(error.message || "");
  const lower = msg.toLowerCase();
  return (
    msg.includes("-5022") ||
    msg.includes("51008") ||
    msg.includes("51121") ||
    msg.includes("51094") ||
    lower.includes("order_poc_immediate") ||
    lower.includes("post only") ||
    lower.includes("post_only")
  );
}

function extractBestBidAsk(book: any): { bid: number; ask: number } {
  const bid = Number(book?.bids?.[0]?.p ?? book?.bids?.[0]?.[0] ?? 0);
  const ask = Number(book?.asks?.[0]?.p ?? book?.asks?.[0]?.[0] ?? 0);
  return { bid, ask };
}

export async function getActiveLlmRestingOrders(
  db: Client = defaultDb,
  symbol?: string,
): Promise<RestingLimitOrderRecord[]> {
  await initRestingLimitOrdersStorage(db);
  const envId = quantEnvironment().id;
  const rows = symbol
    ? (await db.execute({
        sql: "SELECT * FROM llm_resting_orders WHERE environment=? AND status IN ('preparing','open','uncertain') AND symbol=? ORDER BY created_at DESC",
        args: [envId, normalizeSymbol(symbol)],
      })).rows
    : (await db.execute({
        sql: "SELECT * FROM llm_resting_orders WHERE environment=? AND status IN ('preparing','open','uncertain') ORDER BY created_at DESC",
        args: [envId],
      })).rows;
  return rows as unknown as RestingLimitOrderRecord[];
}

export async function readProvisionalRestingOrderStop(
  db: Client,
  contract: string,
  side: "long" | "short",
  leverage: number,
  size: number,
  entryPrice: number,
): Promise<{
  riskProfile: "medium_term" | "long_term";
  exitRisk?: PositionCycleExitRisk;
  stopLoss?: number;
  owner?: string;
  intentNote?: string;
} | null> {
  const hasTable = (await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='llm_resting_orders'")).rows.length > 0;
  if (!hasTable) return null;
  const envId = quantEnvironment().id;
  const rows = (await db.execute({
    sql: "SELECT * FROM llm_resting_orders WHERE environment=? AND status IN ('preparing','open','uncertain') AND contract=? AND side=?",
    args: [envId, contract, side],
  })).rows as unknown as RestingLimitOrderRecord[];
  const matched = rows.filter(
    (r) => r.leverage === leverage && Number(r.quantity) >= size - 1e-8 && size > 0 && entryPrice > 0,
  );
  if (matched.length !== 1) return null;
  const rec = matched[0];
  let exitRisk: PositionCycleExitRisk | undefined;
  if (rec.exit_risk_json) {
    try {
      exitRisk = validateCycleExitRisk(JSON.parse(rec.exit_risk_json), rec.risk_profile);
    } catch {}
  }
  const stopLoss = Number(rec.stop_loss);
  return {
    riskProfile: rec.risk_profile,
    exitRisk,
    stopLoss: Number.isFinite(stopLoss) && stopLoss > 0 ? stopLoss : undefined,
    owner: rec.owner ? String(rec.owner) : undefined,
    intentNote: rec.intent_note ? String(rec.intent_note) : undefined,
  };
}

async function aiRestingGuard(db: Client, symbol: string, leverage: number, self?: string) {
  const state = getDecisionExecutionState();
  if (!state || state.scannerAlertReadOnly || state.scannerEntryRecheck || await staleDecision(db)) return "resting_scope_denied";
  if (state.allowedSymbols && !state.allowedSymbols.has(symbol)) return "symbol_scope";
  if (state.inventoryMismatch) return "inventory_mismatch";
  if (!await isTradingLoopsEnabled() || await dispatchExecutionGuard(db)) return "decision_expired";
  if (leverage > await getAiLoopMaxLeverage()) return "ai_max_leverage";
  const positions = await db.execute("SELECT source,opened_strategy,intent_note FROM positions WHERE ABS(CAST(quantity AS REAL))>0");
  const active = await readCryptoRiskRows("resting_orders", () => getActiveLlmRestingOrders(db));
  const used = positions.rows.filter(({source,opened_strategy,intent_note}) =>
    !isQuantManagedPosition({source,opened_strategy,intent_note})).length +
    active.filter(row => row.owner !== "midterm_4h_trend" && row.id !== self).length;
  if (used >= await getAiLoopMaxPositions()) return "ai_max_positions";
}

export async function placeLlmRestingLimitOrder(
  input: PlaceLlmRestingLimitOrderInput,
  deps: { db?: Client; client?: IExchangeClient } = {},
): Promise<PlaceLlmRestingLimitOrderResult> {
  const db = deps.db ?? defaultDb;
  await initRestingLimitOrdersStorage(db);

  const approval = portfolioApproval.getStore();
  const maker = approval?.resting;
  if (approval && (!maker || input.sourceMode || input.symbol !== approval.symbol || input.side !== approval.side ||
      input.limitPrice !== approval.price || input.stopLoss !== approval.stop || input.leverage !== approval.leverage))
    throw new OrderNotSubmittedError("resting_approval_mismatch");
  const isMidTerm4h = input.sourceMode === "midterm_4h_trend";
  if (isMidTerm4h && getDecisionExecutionState())
    return {success:false, reasonCode:"owner_mismatch", message:"禁止跨引擎提交挂单"};
  const decision=getDecisionExecutionState();
  if(!isMidTerm4h&&(input.positionCycleCandidateId||decision?.candidate))
    return {success:false,reasonCode:"candidate_scope",message:"候选凭据仅用于原执行路径"};
  const isManualBypass = Boolean(input.bypassFeatureGate) && !decision && !approval;
  const enabled = isManualBypass
    ? true
    : isMidTerm4h
    ? (await getRuntimeString(
        "MIDTERM_4H_TREND_ENGINE_ENABLED",
        process.env.MIDTERM_4H_TREND_ENGINE_ENABLED || "false",
      )).trim().toLowerCase() === "true"
    : (await getRuntimeString(
        "LLM_RESTING_LIMIT_ORDER_ENABLED",
        process.env.LLM_RESTING_LIMIT_ORDER_ENABLED || "false",
      )).trim().toLowerCase() === "true";
  if (!enabled) {
    return {
      success: false,
      reasonCode: "resting_limit_disabled",
      message: isMidTerm4h
        ? "4H 中长线趋势直通引擎（MIDTERM_4H_TREND_ENGINE_ENABLED）当前未启用。"
        : "中长线 LLM 被动限价挂单（LLM_RESTING_LIMIT_ORDER_ENABLED）当前未启用，请使用 createPriceAlertTask 回调预警或现价评估。",
    };
  }

  if (!getExchangeCapabilities(getExchangeType()).supportsPostOnly) {
    return {
      success: false,
      reasonCode: "exchange_unsupported",
      message: `当前交易所 (${getExchangeType()}) 不支持 Post-Only 被动限价挂单。`,
    };
  }

  const halt = await getAccountHalt(db);
  const configuredSafety = await getRuntimeString("OPERATION_SAFETY_MODE", process.env.OPERATION_SAFETY_MODE || "normal");
  if (halt || effectiveAccountSafetyMode(configuredSafety, halt) !== "normal") {
    return {
      success: false,
      reasonCode: "account_safety_blocked",
      message: `账户处于保护/熔断状态（${halt?.reason || configuredSafety}），禁止新建挂单。`,
    };
  }

  // 宏观事件窗口风控：仅在 EVENT_RISK_MODE=enforce 时拦截新建挂单，读取失败退回基础策略。
  try {
    const eventRisk = await evaluateCurrentEventRisk("open", { client: db });
    if (eventRisk?.action === "block") {
      return {
        success: false,
        reasonCode: "event_risk_window",
        message: `当前处于宏观事件风控窗口，暂停新建挂单：${eventRisk.reasons.join("；")}`,
      };
    }
  } catch (error) {
    logger.warn({ error }, "检查宏观事件风控窗口失败，被动挂单回退基础策略");
  }

  const symbol = normalizeSymbol(input.symbol);
  if (!/^[A-Z0-9]{2,20}$/.test(symbol)) {
    return { success: false, reasonCode: "invalid_symbol", message: `合约符号无效: ${input.symbol}` };
  }
  if (input.riskProfile !== input.timeHorizon || !["medium_term", "long_term"].includes(input.riskProfile)) {
    return {
      success: false,
      reasonCode: "invalid_profile",
      message: "中长线异步限价挂单仅允许 medium_term 或 long_term 且 riskProfile 与 timeHorizon 必须一致。",
    };
  }

  const maxLeverage = Math.min(
    input.riskProfile === "long_term" ? 5 : 10,
    await getRuntimeNumber("MAX_LEVERAGE", RISK_PARAMS.MAX_LEVERAGE),
  );
  const leverage = Math.floor(Number(input.leverage));
  if (!Number.isInteger(leverage) || leverage < 1 || leverage > maxLeverage) {
    return {
      success: false,
      reasonCode: "invalid_leverage",
      message: `杠杆 ${input.leverage}x 无效或超出 ${input.riskProfile} 上限（1-${maxLeverage}x）。`,
    };
  }
  if (!Number.isFinite(input.limitPrice) || input.limitPrice <= 0 || !Number.isFinite(input.stopLoss) || input.stopLoss <= 0) {
    return { success: false, reasonCode: "invalid_price", message: "limitPrice 与 stopLoss 必须为正数。" };
  }
  if (input.side === "long" && input.stopLoss >= input.limitPrice) {
    return { success: false, reasonCode: "invalid_stop_loss", message: "做多挂单止损价必须严格低于挂单入场价。" };
  }
  if (input.side === "short" && input.stopLoss <= input.limitPrice) {
    return { success: false, reasonCode: "invalid_stop_loss", message: "做空挂单止损价必须严格高于挂单入场价。" };
  }
  if (input.takeProfit !== undefined) {
    if (!Number.isFinite(input.takeProfit) || input.takeProfit <= 0 ||
        (input.side === "long" && input.takeProfit <= input.limitPrice) ||
        (input.side === "short" && input.takeProfit >= input.limitPrice)) {
      return { success: false, reasonCode: "invalid_take_profit", message: "止盈价方向与挂单方向冲突。" };
    }
  }

  let admission:Admission|undefined;
  const release = tryAcquireTradeExecution(symbol, true);
  if (!release) {
    return { success: false, reasonCode: "symbol_busy", message: `${symbol} 正在执行其他交易操作，请稍后再试。` };
  }

  try {
    const llmMaxConcurrent = Math.max(1, Math.min(5, Math.floor(await getRuntimeNumber("LLM_RESTING_LIMIT_MAX_CONCURRENT", 2))));
    const midTermMaxConcurrent = Math.max(1, Math.min(5, Math.floor(await getRuntimeNumber("MIDTERM_4H_TREND_MAX_CONCURRENT", 4))));
    const maxConcurrent = isMidTerm4h ? midTermMaxConcurrent : llmMaxConcurrent;
    const maxPositions = Math.max(1, Math.floor(await getRuntimeNumber("MAX_POSITIONS", RISK_PARAMS.MAX_POSITIONS)));
    const maxTtlMinutes = (isManualBypass || maker) && Number(input.maxTtlMinutesOverride) > 0
      ? Math.max(10, Math.min(isManualBypass ? 24 * 60 : 240, Math.floor(Number(input.maxTtlMinutesOverride))))
      : isMidTerm4h
      ? 720
      : Math.max(10, Math.min(240, Math.floor(await getRuntimeNumber("LLM_RESTING_LIMIT_MAX_TTL_MINUTES", 60))));
    const maxDistancePct = isManualBypass && Number(input.maxDistancePctOverride) > 0
      ? Math.max(0.5, Math.min(15, Number(input.maxDistancePctOverride)))
      : isMidTerm4h
      ? 4.5
      : Math.max(0.3, Math.min(5, await getRuntimeNumber("LLM_RESTING_LIMIT_MAX_DISTANCE_PERCENT", 2.5)));

    const isManualExistingAdd = isManualBypass && Boolean(input.allowExistingPositionAdd);
    admission=await acquireAdmission(db,isMidTerm4h?"4h":"gtx",approval?.id);
    const denied = !isMidTerm4h && !isManualExistingAdd && await aiRestingGuard(db, symbol, leverage);
    if (denied) return {success:false, reasonCode:denied, message:"挂单未通过 AI 交易权限检查"};
    const activeOrders = await readCryptoRiskRows("resting_orders", () => getActiveLlmRestingOrders(db));
    if (activeOrders.some((o) => o.symbol === symbol)) {
      return {
        success: false,
        reasonCode: "duplicate_symbol_resting_order",
        message: `${symbol} 已有活动限价挂单，请先观察或取消后再挂新单。`,
      };
    }
    const bucketOrders = isMidTerm4h
      ? activeOrders.filter((o) => o.owner === "midterm_4h_trend")
      : activeOrders.filter((o) => o.owner !== "midterm_4h_trend");
    if (bucketOrders.length >= maxConcurrent) {
      return {
        success: false,
        reasonCode: "max_concurrent_resting_orders",
        message: `当前${isMidTerm4h ? "4H" : "组合/AI"}活动挂单已达上限（${bucketOrders.length}/${maxConcurrent}），禁止继续挂单。`,
      };
    }

    const client = deps.client ?? createExchangeClient();
    const contract = `${symbol}_USDT`;
    await approval?.beforeQuote?.();
    const quoteRequestedAt = Date.now();
    const checkAccount = async () => {
      const snapshot = await readEntryEvidence(db, () => readCryptoRiskAccount(() => client.getFuturesAccount()));
      try {
        await assertAccountRiskIncreaseAllowed(db, async () => snapshot.account);
        return { snapshot };
      } catch (error) {
        return { error: error instanceof Error ? error : new Error(String(error)) };
      }
    };
    const [checked, [positions, contractInfo, book]] = await withEntryAccount(checkAccount(), () => Promise.all([
      readCryptoRiskRows("positions", () => client.getPositions(2, { forceRefresh: true })),
      client.getContractInfo(contract),
      client.getOrderBook(contract, 5),
    ]));
    if (checked.error) {
      return {
        success: false,
        reasonCode: "account_drawdown_block_new",
        message: checked.error.message || "账户回撤已触及禁开新仓线，禁止新建挂单。",
      };
    }
    const { account, equity, available } = checked.snapshot;

    await assertConditionalRiskClear(db, client);
    const openPosCount = positions.filter((p: any) => Math.abs(Number(p.size || 0)) > 0).length;
    if (!isManualExistingAdd && positions.some((p: any) => String(p.contract) === contract && Math.abs(Number(p.size || 0)) > 0)) {
      return { success: false, reasonCode: "position_already_open", message: `${symbol} 当前已有实盘持仓，不再重复挂开仓单。` };
    }
    if (!isManualExistingAdd && openPosCount + activeOrders.length >= maxPositions) {
      return {
        success: false,
        reasonCode: "max_positions_reached",
        message: `持仓数(${openPosCount}) + 挂单数(${activeOrders.length}) 已达最大持仓上限(${maxPositions})。`,
      };
    }

    const { bid, ask } = extractBestBidAsk(book);
    if (!(bid > 0) || !(ask > 0) || ask < bid) {
      return { success: false, reasonCode: "invalid_orderbook", message: `无法获取 ${symbol} 有效买卖盘口。` };
    }

    const tick = Number(contractInfo?.priceTick ?? contractInfo?.tickSize ?? contractInfo?.price_tick ?? 0);
    const alignedLimit = tick > 0
      ? alignOrderPrice(input.limitPrice, tick, input.side === "long" ? "down" : "up")
      : input.limitPrice;
    const alignedStop = tick > 0
      ? alignOrderPrice(input.stopLoss, tick, input.side === "long" ? "up" : "down")
      : input.stopLoss;
    const alignedTp = input.takeProfit && tick > 0
      ? alignOrderPrice(input.takeProfit, tick, input.side === "long" ? "down" : "up")
      : input.takeProfit;

    // Must be strictly passive so GTX rests cleanly instead of crossing the book.
    if (input.side === "long" && alignedLimit >= ask) {
      return {
        success: false,
        reasonCode: "limit_not_passive",
        message: `做多被动挂单价 ${alignedLimit} 必须低于当前卖一价 ${ask}（建议 ≤ 买一价 ${bid}）；若需现价立即成交请改用 openPosition。`,
      };
    }
    if (input.side === "short" && alignedLimit <= bid) {
      return {
        success: false,
        reasonCode: "limit_not_passive",
        message: `做空被动挂单价 ${alignedLimit} 必须高于当前买一价 ${bid}（建议 ≥ 卖一价 ${ask}）；若需现价立即成交请改用 openPosition。`,
      };
    }

    const distancePct = input.side === "long"
      ? ((bid - alignedLimit) / bid) * 100
      : ((alignedLimit - ask) / ask) * 100;
    if (distancePct > maxDistancePct) {
      return {
        success: false,
        reasonCode: "limit_too_far",
        message: `挂单价 ${alignedLimit} 距当前盘口偏离 ${distancePct.toFixed(2)}% 超过上限 ${maxDistancePct}%，更远目标请使用 createPriceAlertTask 回调预警。`,
      };
    }

    if (!(equity > 0) || !(available > 0)) {
      return { success: false, reasonCode: "account_unavailable", message: "账户权益或可用余额不足。" };
    }
    const maxMarginCap = maker ? available * 0.95 : Math.min(available * 0.9, equity * 0.15);
    const marginBudget = Math.min(Number(input.amountUsdt), maxMarginCap);
    if (!(marginBudget > 0)) {
      return { success: false, reasonCode: "invalid_margin", message: "保证金预算无效。" };
    }

    const rules = readContractQuantityRules(contractInfo, "limit");
    const minNotional = contractNumber(contractInfo?.minNotional ?? 5);
    const rawQtyFromMargin = (marginBudget * leverage) / (rules.multiplier * alignedLimit);
    const coversApprovedQty =
      Boolean(approval) &&
      marginBudget * leverage + 1e-6 >= approval!.quantity * rules.multiplier * alignedLimit;
    const qty = floorOrderQuantity(
      coversApprovedQty
        ? approval!.quantity
        : Math.min(approval?.quantity ?? Infinity, rawQtyFromMargin),
      rules.step,
      rules.max,
    );
    if (approval && (qty !== approval.quantity || alignedLimit !== approval.price || alignedStop !== approval.stop))
      throw new OrderNotSubmittedError("resting_budget_changed");
    if (!Number.isFinite(qty) || qty < rules.min) {
      return {
        success: false,
        reasonCode: "below_min_quantity",
        message: `计算挂单数量 ${qty} 低于交易所最小下单量 ${rules.min}（保证金 ${marginBudget.toFixed(2)} USDT，杠杆 ${leverage}x）。`,
      };
    }
    const notional = qty * rules.multiplier * alignedLimit;
    if (!meetsMinimumNotional(qty * rules.multiplier, alignedLimit, minNotional)) {
      return {
        success: false,
        reasonCode: "below_min_notional",
        message: `挂单名义金额 ${notional.toFixed(2)} USDT 低于交易所最低名义 ${minNotional} USDT。`,
      };
    }

    // Strict stop-loss risk cap (1.5% equity for generic LLM GTX; 2.5% hard backstop for portfolio maker
    // whose exact policy.tradeLoss / policy.riskPercent ceilings are already enforced by portfolioApproval).
    const stopDistanceRatio = Math.abs(alignedLimit - alignedStop) / alignedLimit;
    const estimatedLossUsdt = notional * (stopDistanceRatio + 0.0012);
    const maxRiskUsdt = equity * (maker ? 0.025 : 0.015);
    if (estimatedLossUsdt > maxRiskUsdt + 1e-6) {
      return {
        success: false,
        reasonCode: "risk_budget_exceeded",
        message: `按挂单价 ${alignedLimit} 与止损 ${alignedStop} 计算预估止损 ${estimatedLossUsdt.toFixed(2)} USDT，超出权益 1.5% 上限（${maxRiskUsdt.toFixed(2)} USDT）；请缩小保证金或收紧结构止损。`,
      };
    }

    const ttlMinutes = Math.max(5, Math.min(maxTtlMinutes, Math.floor(Number(input.ttlMinutes ?? 30))));
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + ttlMinutes * 60_000).toISOString();
    const invalidationPrice = Number.isFinite(input.invalidationPrice) && (input.invalidationPrice as number) > 0
      ? Number(input.invalidationPrice)
      : alignedStop;
    const runawayPct = Math.max(0.025, Math.min(0.06, stopDistanceRatio * 1.5));
    const runawayPrice = input.side === "long"
      ? Number((alignedLimit * (1 + runawayPct)).toFixed(8))
      : Number((alignedLimit * (1 - runawayPct)).toFixed(8));

    const exitRisk = freezeCycleExitRisk(input.riskProfile);
    const clientOrderId = approval?.id ?? `r${randomBytes(12).toString("hex")}`;
    const envId = quantEnvironment().id;
    const actualMargin = notional / leverage;

    const crossBudget = await assertCryptoCrossEngineRiskBudget({
      db,
      client,
      symbol,
      side: input.side,
      requiredMarginUsdt: actualMargin,
      notionalUsdt: notional,
      channel: maker || input.sourceMode === "portfolio" ? "portfolio" : isMidTerm4h ? "midterm_4h" : "resting_gtx",
      accountSnapshot: account,
    });
    if (!crossBudget.allowed) {
      return {
        success: false,
        reasonCode: crossBudget.reasonCode || "cross_engine_budget_exceeded",
        message: crossBudget.message || "跨引擎账户总风险预算不足，拦截本次挂单",
      };
    }

    if (maker) await installRestingProjection(db);

    await db.execute({
      sql: `INSERT INTO llm_resting_orders(
        id, environment, symbol, contract, side, order_id, limit_price, quantity, leverage, margin_usdt,
        stop_loss, take_profit, invalidation_price, runaway_price, risk_profile, time_horizon,
        position_cycle_candidate_id, intent_note, exit_risk_json, status, filled_quantity, expires_at, created_at, updated_at
        , owner,decision_id,strategy_version
      ) VALUES(?,?,?,?,?,NULL,?,?,?,?,?,?,?,?,?,?,?,?,?,'preparing',0,?,?,?,?,?,?)`,
      args: [
        clientOrderId, envId, symbol, contract, input.side, alignedLimit, qty, leverage, actualMargin,
        alignedStop, alignedTp ?? null, invalidationPrice, runawayPrice, input.riskProfile, input.timeHorizon,
        input.positionCycleCandidateId || null, input.intentNote, JSON.stringify(exitRisk),
        expiresAt, nowIso, nowIso, maker || input.sourceMode === "portfolio" ? "portfolio" : isMidTerm4h ? "midterm_4h_trend" : "llm",
        maker?.cycle??decision?.decisionId??clientOrderId,maker?"portfolio_gtx:"+maker.epoch:input.sourceMode==="portfolio"?"portfolio_gtx:reprice":isMidTerm4h?"midterm_4h_trend:v1":"llm_gtx:v1:"+(decision?.decisionEpoch??"initial"),
      ],
    });

    let attempted = false;
    let entryTiming: { checkedAt: number } | undefined;
    const prepareAuthorization = async (dispatch = false) => {
      await admission!.check();
      // OKX enumerates eight namespaces. Keep admission and every wire attempt,
      // without another full sweep on both sides of a leverage change.
      const verifyTerminals = dispatch || quantEnvironment().exchange !== "okx"
        ? await assertConditionalRiskClear(db, client) : undefined;
      await assertDispatchOpen(db, envId, admission!);
      await assertEntryAuthorized(symbol, undefined, db);
      await assertAccountRiskIncreaseAllowed(db, () => fetchCryptoRiskAccount(client), actualMargin);
      if (approval) await approval.beforeLeverage();
      const key = isMidTerm4h ? "MIDTERM_4H_TREND_ENGINE_ENABLED" : "LLM_RESTING_LIMIT_ORDER_ENABLED";
      if (quantEnvironment().id !== envId || await getAccountHalt(db) ||
          await getRuntimeString("OPERATION_SAFETY_MODE", process.env.OPERATION_SAFETY_MODE || "normal") !== "normal" ||
          (!isManualBypass && (await getRuntimeStringUncached(key, process.env[key] || "false", db)).trim().toLowerCase() !== "true") ||
          (!isMidTerm4h && !isManualExistingAdd && await aiRestingGuard(db, symbol, leverage, clientOrderId)))
        throw new OrderNotSubmittedError("resting_authorization_changed");
      const quoteMaxAgeMs = isMidTerm4h && input.signalBarClose !== undefined
        ? Number(await getRuntimeString("QUANT_ENTRY_QUOTE_MAX_AGE_MS", "30000")) : undefined;
      const authorize = finalAuthorization(db, envId, symbol, verifyTerminals, admission!,
        { feature: isManualBypass ? undefined : key });
      return async () => {
        await authorize();
        if (quoteMaxAgeMs !== undefined && input.signalBarClose !== undefined)
          entryTiming = assertFreshMidTermEntry({ barClose: input.signalBarClose, quoteRequestedAt,
            exchangeTimestamp: book.exchangeTimestamp, quoteMaxAgeMs });
      };
    };
    const beforeSend = async (dispatch = false) => {
      const authorize = await prepareAuthorization(dispatch);
      await authorize();
    };
    try {
      await beforeSend();
      await client.setLeverage(contract, leverage);
      await beforeSend();
      const signedSize = input.side === "long" ? qty : -qty;
      await linkManualReceipt(clientOrderId);
      attempted = true;
      const placed = await client.placeOrder({
        beforeSend: async () => {
          if (approval) await approval.beforeSend(clientOrderId, signedSize, alignedLimit, leverage, () => prepareAuthorization(true));
          else await beforeSend(true);
        },
        contract,
        size: signedSize,
        price: alignedLimit,
        tif: "gtx",
        clientOrderId,
        expectedLeverage: leverage,
      });
      const orderId = String(placed?.id || "");
      const placedStatus = String(placed?.status || "").toLowerCase();
      if (!orderId) throw new Error("resting_missing_receipt");
      if (["expired", "cancelled", "canceled", "rejected"].includes(placedStatus) &&
          Number(placed.submissionReceipt?.filled) === 0) {
        await db.execute({
          sql: "UPDATE llm_resting_orders SET order_id=?, status='cancelled', cancel_reason=?, updated_at=? WHERE id=?",
          args: [orderId || null, `immediate_${placedStatus || "rejected"}`, new Date().toISOString(), clientOrderId],
        });
        return {
          success: false,
          reasonCode: "post_only_rejected",
          message: `被动挂单 ${symbol} @ ${alignedLimit} 未能挂上盘口（状态: ${placedStatus || "rejected"}），未成交。`,
        };
      }
      const needsCheck = !["new","open","live"].includes(placedStatus) || Number(placed.submissionReceipt?.filled)>0;
      await db.execute({
        sql: "UPDATE llm_resting_orders SET order_id=?, status=?, updated_at=? WHERE id=?",
        args: [orderId,needsCheck?'uncertain':'open', new Date().toISOString(), clientOrderId],
      });
      if(needsCheck) return {success:false,state:"reconciling",reasonCode:"receipt_pending",clientOrderId,orderId,message:"挂单状态待核验，请勿重复提交"};
      logger.info(
        `中长线被动挂单(GTX)已挂出: ${symbol} ${input.side.toUpperCase()} ${qty} @ ${alignedLimit} (${leverage}x, SL=${alignedStop}, TTL=${ttlMinutes}m, orderId=${orderId})`,
      );
      return {
        success: true,
        state: "open", status: "resting",
        ...(entryTiming ? { entryTiming } : {}),
        orderId,
        clientOrderId,
        symbol,
        side: input.side,
        limitPrice: alignedLimit,
        stopLoss: alignedStop,
        ...(alignedTp ? { takeProfit: alignedTp } : {}),
        invalidationPrice,
        runawayPrice,
        quantity: qty,
        leverage,
        marginUsdt: actualMargin,
        expiresAt,
        message: `已在交易所挂出 ${symbol} ${input.side === "long" ? "做多" : "做空"} Post-Only(GTX) 限价单：价位 ${alignedLimit}，数量 ${qty}，杠杆 ${leverage}x，止损 ${alignedStop}，有效至 ${expiresAt}（超时、跌破失效价或价格踏空将自动撤单；成交后后台立即记账并安装原生硬止损）。`,
      };
    } catch (error: any) {
      const isPostOnlyCross = isPostOnlyCrossError(error);
      await db.execute({
        sql: "UPDATE llm_resting_orders SET status=?, cancel_reason=?, updated_at=? WHERE id=?",
        args: [isPostOnlyCross ? "cancelled" : attempted && !(error instanceof OrderNotSubmittedError) ? "uncertain" : "failed",
          String(error?.message || error).slice(0, 300), new Date().toISOString(), clientOrderId],
      });
      if (error instanceof OrderNotSubmittedError && ["risk_writer_expired", "account_safety_blocked", "resting_authorization_changed"].includes(error.message))
        return {success: false, reasonCode: error.message, message: error.message};
      if (isMidTerm4h && error instanceof OrderNotSubmittedError && /^midterm_4h_(signal_expired|quote_stale)$/.test(error.message))
        return { success: false, reasonCode: error.message, message: error.message };
      if (isPostOnlyCross) {
        return {
          state:"unfilled",
          success: false,
          reasonCode: "post_only_would_cross",
          message: `挂单价 ${alignedLimit} 将立即吃单被交易所 Post-Only(-5022) 拒单，未成交；本轮保持观望不追单。`,
        };
      }
      if(attempted && !(error instanceof OrderNotSubmittedError))
        return {success:false,state:"reconciling",reasonCode:"receipt_pending",clientOrderId,message:"挂单状态待核验，请勿重复提交"};
      throw error;
    }
  } catch (error) {
    if (error instanceof CryptoRiskReadError || error instanceof ConditionalRiskError) return { success: false, reasonCode: error.reasonCode, message: error.message };
    throw error;
  } finally {
    release();
    await admission?.release();
  }
}

export async function cancelPortfolioOrder(db: Client, client: IExchangeClient, id: string,
  symbol: string, action: "cancel" | "reprice", check: () => Promise<void>) {
  const release = tryAcquireTradeExecution(symbol, false);
  if (!release) throw Error("order_busy");
  try {
    const row = (await db.execute({
      sql:"SELECT * FROM llm_resting_orders WHERE environment=? AND id=? AND symbol=? AND owner='portfolio' AND status='open' AND order_id IS NOT NULL",
      args:[quantEnvironment().id,id,symbol],
    })).rows[0] as unknown as RestingLimitOrderRecord;
    if (!row?.order_id) throw Error("order_scope");
    await check();
    await cancelAndFinalizeRestingOrder(db,client,row,"portfolio_"+action);
    return String((await db.execute({sql:"SELECT status FROM llm_resting_orders WHERE id=?",args:[id]})).rows[0].status);
  } finally { release(); }
}

export async function cancelLlmRestingLimitOrder(
  params: { orderId?: string; symbol?: string; reason?: string },
  deps: { db?: Client; client?: IExchangeClient } = {},
): Promise<{ success: boolean; cancelledCount: number; message: string }> {
  const db = deps.db ?? defaultDb;
  await initRestingLimitOrdersStorage(db);
  const envId = quantEnvironment().id;
  const rows = params.orderId
    ? (await db.execute({
        sql: "SELECT * FROM llm_resting_orders WHERE environment=? AND status='open' AND (order_id=? OR id=?)",
        args: [envId, params.orderId, params.orderId],
      })).rows
    : params.symbol
      ? (await db.execute({
          sql: "SELECT * FROM llm_resting_orders WHERE environment=? AND status='open' AND symbol=?",
          args: [envId, normalizeSymbol(params.symbol)],
        })).rows
      : [];
  const targets = rows as unknown as RestingLimitOrderRecord[];
  const state = getDecisionExecutionState();
  if (!state || state.scannerAlertReadOnly || state.scannerEntryRecheck || state.inventoryMismatch || await staleDecision(db) ||
      !await isTradingLoopsEnabled() || await dispatchExecutionGuard(db) ||
      targets.some(order => order.owner !== "llm" || (state.allowedSymbols && !state.allowedSymbols.has(order.symbol))))
    return {success:false, cancelledCount:0, message:"挂单归属或撤单权限不匹配"};
  if (!targets.length) {
    return { success: true, cancelledCount: 0, message: "未找到匹配的活动挂单。" };
  }
  const client = deps.client ?? createExchangeClient();
  let cancelledCount = 0;
  for (const order of targets) {
    const release = tryAcquireTradeExecution(order.symbol, false);
    if (!release) continue;
    let released = false;
    const releaseOnce = () => {
      if (!released) {
        released = true;
        release();
      }
    };
    try {
      if(await staleDecision(db)||await dispatchExecutionGuard(db)||!await isTradingLoopsEnabled())break;
      await cancelAndFinalizeRestingOrder(db, client, order, params.reason || "llm_cancelled");
      cancelledCount++;
    } finally {
      release();
    }
  }
  return { success: true, cancelledCount, message: `已处理 ${cancelledCount} 笔活动挂单撤单请求。` };
}

/**
 * 管理员手工撤销活动 GTX 挂单（覆盖 4H 中长线 / LLM / Portfolio 全部来源，完整复用终态核验与末毫秒部分成交结算闭环）
 */
export async function cancelRestingOrderByAdmin(
  params: { orderId: string; reason?: string },
  deps: { db?: Client; client?: IExchangeClient } = {},
): Promise<{ success: boolean; found: boolean; state?: string; status?: string; symbol?: string; message: string }> {
  const db = deps.db ?? defaultDb;
  await initRestingLimitOrdersStorage(db);
  const envId = quantEnvironment().id;
  const targetKey = String(params.orderId || "").trim();
  if (!targetKey) return { success: false, found: false, message: "缺少挂单 ID" };

  const res = await db.execute({
    sql: "SELECT * FROM llm_resting_orders WHERE environment=? AND status IN ('open','preparing','uncertain') AND (id=? OR order_id=?)",
    args: [envId, targetKey, targetKey],
  });
  const order = res.rows[0] as unknown as RestingLimitOrderRecord | undefined;
  if (!order) return { success: false, found: false, message: "未找到对应的本地活动挂单" };

  const release = tryAcquireTradeExecution(order.symbol, false);
  if (!release) return { success: false, found: true, symbol: order.symbol, message: `${order.symbol} 当前有并发交易操作执行中，请稍后重试` };
  try {
    const client = deps.client ?? createExchangeClient();
    try {
      if(!order.order_id || order.status!=="open") throw Error("missing_receipt");
      await cancelAndFinalizeRestingOrder(db, client, order, params.reason || "dashboard_manual_cancel");
    } catch {
      return {success:false,found:true,state:"reconciling",message:"撤单结果待核验，请勿重复提交"};
    }
    const after = await db.execute({ sql: "SELECT status FROM llm_resting_orders WHERE id=?", args: [order.id] });
    const finalStatus = String(after.rows[0]?.status || "");
    if(!["cancelled","expired","filled","partially_filled"].includes(finalStatus))
      return {success:false,found:true,state:"reconciling",message:"撤单结果待核验"};
    return {
      success: true,
      found: true,
      state:finalStatus, status: finalStatus,
      symbol: order.symbol,
      message: finalStatus === "filled" || finalStatus === "partially_filled"
        ? `挂单 ${order.symbol} 撤单前已成交，已自动记账并安装原生止损`
        : `已撤销 ${order.symbol} 活动限价挂单 (${order.order_id || order.id})`,
    };
  } finally {
    release();
  }
}

/**
 * 管理员手工修改活动 GTX 挂单（仅延长 TTL 时原地更新不撤单；改价/改止损时安全撤旧单并按新参数重挂 GTX）
 */
export async function modifyRestingOrderByAdmin(
  params: {
    orderId: string;
    limitPrice?: number;
    stopLoss?: number;
    takeProfit?: number | null;
    extendMinutes?: number;
    ttlMinutes?: number;
  },
  deps: { db?: Client; client?: IExchangeClient } = {},
): Promise<{ success: boolean; found: boolean; state?:string;orderId?: string; expiresAt?: string; limitPrice?: number; stopLoss?: number; message: string }> {
  const db = deps.db ?? defaultDb;
  await initRestingLimitOrdersStorage(db);
  const envId = quantEnvironment().id;
  const targetKey = String(params.orderId || "").trim();
  if (!targetKey) return { success: false, found: false, message: "缺少挂单 ID" };

  const res = await db.execute({
    sql: "SELECT * FROM llm_resting_orders WHERE environment=? AND status='open' AND (id=? OR order_id=?)",
    args: [envId, targetKey, targetKey],
  });
  const order = res.rows[0] as unknown as RestingLimitOrderRecord | undefined;
  if (!order) return { success: false, found: false, message: "未找到可修改的活动挂单" };

  const nowMs = Date.now();
  const blocked = await entryRestriction(order.symbol);
  if (blocked) return { success: false, found: true, message: blocked };
  const curExpiresMs = Date.parse(order.expires_at) || nowMs;
  const nextExpiresMs =
    Number.isFinite(Number(params.ttlMinutes)) && Number(params.ttlMinutes) > 0
      ? nowMs + Math.max(5, Math.min(24 * 60, Math.round(Number(params.ttlMinutes)))) * 60_000
      : Number.isFinite(Number(params.extendMinutes)) && Number(params.extendMinutes) !== 0
        ? Math.max(nowMs + 5 * 60_000, curExpiresMs + Math.round(Number(params.extendMinutes)) * 60_000)
        : curExpiresMs;
  const nextExpiresIso = new Date(nextExpiresMs).toISOString();

  const priceChanged =
    Number.isFinite(Number(params.limitPrice)) &&
    Number(params.limitPrice) > 0 &&
    Math.abs(Number(params.limitPrice) - order.limit_price) > 1e-10;
  const slChanged =
    Number.isFinite(Number(params.stopLoss)) &&
    Number(params.stopLoss) > 0 &&
    Math.abs(Number(params.stopLoss) - order.stop_loss) > 1e-10;
  const tpProvided = params.takeProfit !== undefined;

  // 仅修改 TTL 或止盈/止损且不改挂单价时，可安全原地更新不丢失盘口排队位置
  if (!priceChanged) {
    const nextSl = slChanged ? Number(params.stopLoss) : order.stop_loss;
    const nextTp = tpProvided
      ? (params.takeProfit === null || !(Number(params.takeProfit) > 0) ? null : Number(params.takeProfit))
      : order.take_profit;
    if (order.side === "long" && !(nextSl < order.limit_price)) {
      return { success: false, found: true, message: "做多挂单止损价必须低于挂单价" };
    }
    if (order.side === "short" && !(nextSl > order.limit_price)) {
      return { success: false, found: true, message: "做空挂单止损价必须高于挂单价" };
    }
    await db.execute({
      sql: "UPDATE llm_resting_orders SET stop_loss=?, take_profit=?, expires_at=?, updated_at=? WHERE id=? AND status='open'",
      args: [nextSl, nextTp, nextExpiresIso, new Date(nowMs).toISOString(), order.id],
    });
    return {
      success: true,
      found: true,
      orderId: order.order_id || order.id,
      expiresAt: nextExpiresIso,
      limitPrice: order.limit_price,
      stopLoss: nextSl,
      message: `已更新 ${order.symbol} 挂单参数（有效至 ${nextExpiresIso}）`,
    };
  }

  // 改价：先安全撤销旧挂单（确保若已成交则入账不丢单），再按新价位重挂 GTX
  const client = deps.client ?? createExchangeClient();
  const cancelRes = await cancelRestingOrderByAdmin({ orderId: order.id, reason: "dashboard_manual_reprice" }, { db, client });
  if (!cancelRes.success) {
    return { success: false, found: true, state:cancelRes.state,message:cancelRes.state==="reconciling"?"撤单结果待核验":`改价前撤单失败：${cancelRes.message}` };
  }
  if (cancelRes.status === "filled" || cancelRes.status === "partially_filled") {
    return { success: false, found: true, state:cancelRes.status,message: `原挂单已成交入账，未重复挂新单` };
  }

  const nextLimit = Number(params.limitPrice);
  const nextSl = slChanged ? Number(params.stopLoss) : order.stop_loss;
  const nextTp = tpProvided
    ? (params.takeProfit === null || !(Number(params.takeProfit) > 0) ? undefined : Number(params.takeProfit))
    : (order.take_profit ?? undefined);
  const ttlMin = Math.max(5, Math.min(24 * 60, Math.round((nextExpiresMs - Date.now()) / 60_000)));

  const placed = await placeLlmRestingLimitOrder(
    {
      symbol: order.symbol,
      side: order.side,
      limitPrice: nextLimit,
      stopLoss: nextSl,
      takeProfit: nextTp,
      leverage: order.leverage,
      amountUsdt: order.margin_usdt,
      ttlMinutes: ttlMin,
      riskProfile: order.risk_profile === "long_term" ? "long_term" : "medium_term",
      timeHorizon: order.time_horizon === "long_term" ? "long_term" : "medium_term",
      intentNote: order.intent_note || "dashboard_manual_reprice",
      sourceMode: order.owner === "portfolio" ? "portfolio" : order.owner === "midterm_4h_trend" ? "midterm_4h_trend" : "llm",
      bypassFeatureGate: true,
      maxTtlMinutesOverride: Math.max(24 * 60, ttlMin),
      maxDistancePctOverride: 10,
    },
    { db, client },
  );
  if (!placed.success) {
    if(placed.state==="reconciling")return {success:false,found:true,state:placed.state,message:placed.message};
    return { success: false, found: true, message: `旧挂单已撤销，但新价位挂单失败：${placed.message}` };
  }
  return {
    success: true,
    found: true,
    orderId: placed.orderId || placed.clientOrderId,
    expiresAt: placed.expiresAt,
    limitPrice: placed.limitPrice,
    stopLoss: placed.stopLoss,
    message: `已改价重挂 ${order.symbol} GTX 限价单 @ ${placed.limitPrice}`,
  };
}

async function settleRestingOrderFill(
  db: Client,
  client: IExchangeClient,
  order: RestingLimitOrderRecord,
  filledSize: number,
  fallbackPrice: number,
  terminal = true,
  onBeforeEmergencyClose?: () => void,
): Promise<void> {
  if (!(filledSize > 0 && filledSize <= order.quantity + 1e-9 && fallbackPrice > 0))
    throw new Error("invalid_resting_fill");
  const orderId = String(order.order_id || "");
  let fillPrice = fallbackPrice > 0 ? fallbackPrice : order.limit_price;
  let totalFee: number | null = null;
  let verifiedFills: Array<{
    id: string;
    orderId: string;
    contract: string;
    positionSide: string;
    side: string;
    quantity: number;
    price: number;
    fee: number;
    feeCurrency: string;
    realizedPnl?: number;
    timestamp: number;
  }> = [];
  try {
    if (typeof client.getExecutionFills === "function") {
      const fills = await client.getExecutionFills(order.contract, {
        startTime: Date.parse(order.created_at) - 60_000,
        endTime: Date.now() + 5_000,
        expectedOrder: { id: orderId, quantity: filledSize },
      });
      const matched = distinctFills((fills || []).filter(f => String(f.orderId) === orderId));
      if (matched.length) {
        const qtySum = matched.reduce((s: number, f: any) => s + Math.abs(Number(f.quantity || 0)), 0);
        const notionalSum = matched.reduce((s: number, f: any) => s + Math.abs(Number(f.quantity || 0)) * Number(f.price || 0), 0);
        if (Math.abs(qtySum - filledSize) > 1e-9) throw new Error("incomplete_fill_history");
        if (!Number.isFinite(notionalSum) || !Number.isFinite(qtySum) ||
            matched.some(f => !f.id || f.contract !== order.contract || f.feeCurrency !== "USDT" ||
            !Number.isFinite(f.fee) || !(f.quantity > 0) || !(f.price > 0) ||
            f.side !== (order.side === "long" ? "buy" : "sell") ||
            (f.positionSide !== "net" && f.positionSide !== order.side))) throw Error("invalid_resting_fill_evidence");
        if (qtySum > 0 && notionalSum > 0) fillPrice = notionalSum / qtySum;
        totalFee = matched.reduce((sum, f) => sum + f.fee, 0);
        verifiedFills = matched;
      }
    }
  } catch (err) {
    logger.warn(`中长线挂单成交明细读取降级 (${order.symbol} ${orderId}): ${String((err as any)?.message || err)}`);
  }

  const exchange = getExchangeType();
  // 隐患 4 修复：若限价挂单来自仪表盘手动加仓（intent_note 含 addToPositionUid），成交后直接合并进目标在持仓位，不再新建重复持仓行
  let addTargetUid: string | null = null;
  try {
    const noteObj = order.intent_note ? JSON.parse(String(order.intent_note)) : null;
    if (noteObj && typeof noteObj.addToPositionUid === "string" && noteObj.addToPositionUid.trim()) {
      addTargetUid = noteObj.addToPositionUid.trim();
    }
  } catch {}
  let positionUid = `${order.symbol}-${order.side}-${order.risk_profile}-${orderId}`;
  let isMergeAddToExisting = false;
  if (addTargetUid) {
    const targetOpen = await db.execute({
      sql: "SELECT position_uid, intent_note, opened_strategy FROM positions WHERE position_uid=? AND ABS(CAST(quantity AS REAL)) > 0 LIMIT 1",
      args: [addTargetUid],
    });
    const row = targetOpen.rows[0];
    if (row) {
      const targetStrategy = String(row.opened_strategy || "");
      let isMultiQuantTarget = targetStrategy.startsWith("multi_quant:");
      if (!isMultiQuantTarget && row.intent_note) {
        try {
          const parsedNote = JSON.parse(String(row.intent_note));
          if (parsedNote && typeof parsedNote === "object" && (parsedNote.kind === "multi_quant" || String(parsedNote.source || "").startsWith("multi_quant"))) {
            isMultiQuantTarget = true;
          }
        } catch {}
      }
      if (!isMultiQuantTarget) {
        positionUid = addTargetUid;
        isMergeAddToExisting = true;
      }
    }
  }
  const exchangePosKey = buildExchangePositionKey({
    exchange,
    symbol: order.symbol,
    side: order.side,
  });
  let quantoMultiplier = 1;
  if (typeof client.getContractInfo === "function") {
    try {
      const info = await client.getContractInfo(order.contract);
      const rawMult = Number(info?.quantoMultiplier ?? info?.quanto_multiplier ?? (info as any)?.ctVal ?? 1);
      if (Number.isFinite(rawMult) && rawMult > 0) quantoMultiplier = rawMult;
    } catch {}
  }
  const openedAt = getChinaTimeISO();
  const finalStatus = !terminal ? "open" : filledSize >= order.quantity - 1e-8 ? "filled" : "partially_filled";
  const riskUsd = Number((filledSize * quantoMultiplier * Math.abs(fillPrice - order.stop_loss)).toFixed(4));
  const nowIso = new Date().toISOString();

  const tx = await db.transaction("write");
  try {
    const current = (await tx.execute({sql:"SELECT status FROM llm_resting_orders WHERE id=?", args:[order.id]})).rows[0];
    if (current?.status !== "open") { await tx.commit(); return; }
    await claimRestingFill(tx,exchangePosKey,order.symbol,order.side,orderId,positionUid,filledSize,fillPrice);
    const previous = (await tx.execute({
      sql:"SELECT quantity,price FROM trades WHERE position_uid=? AND order_id=? AND type='open'",
      args:[positionUid, orderId],
    })).rows[0];
    const prior = Number(previous?.quantity ?? 0);
    if (filledSize < prior) throw new Error("regressing_resting_fill");
    const delta = filledSize - prior;
    const existingPos = await tx.execute({
      sql: "SELECT quantity,entry_price,intent_note FROM positions WHERE position_uid=? LIMIT 1",
      args: [positionUid],
    });
    const isMidTerm4hOrder = order.owner === "midterm_4h_trend" ||
      (!order.owner && Boolean(order.intent_note?.includes('"midTermTrend4h"')));
    const posSource = order.owner === "portfolio" ? "llm" : isMidTerm4hOrder ? "midterm_4h_trend" : order.owner || "unknown";
    const posStrategy = order.owner === "portfolio" ? "portfolio" : isMidTerm4hOrder ? "midterm_4h_ema20_gtx" : "llm_resting_limit";
    if (delta > 0 && existingPos.rows.length) {
      if (!previous && !isMergeAddToExisting) throw new Error("unmatched_resting_position");
      const held = Number(existingPos.rows[0].quantity);
      const heldEntry = Number(existingPos.rows[0].entry_price);
      const additionalCost = previous
        ? filledSize * fillPrice - prior * Number(previous.price)
        : delta * fillPrice;
      if (!(additionalCost > 0 && held >= 0)) throw new Error("invalid_resting_cost");
      const average = (held * heldEntry + additionalCost) / (held + delta);
      let nextIntentNote: string | null = existingPos.rows[0].intent_note == null ? null : String(existingPos.rows[0].intent_note);
      const supportsAtomicAmend = typeof client.amendProtectiveStop === "function";
      const favorableShift = order.side === "long" ? average > heldEntry + 1e-12 : average < heldEntry - 1e-12;
      if (!supportsAtomicAmend && favorableShift && heldEntry > 0) {
        let noteObj: Record<string, unknown> = {};
        try {
          if (nextIntentNote) {
            const parsed = JSON.parse(nextIntentNote);
            noteObj = parsed && typeof parsed === "object" && !Array.isArray(parsed)
              ? { ...(parsed as Record<string, unknown>) }
              : { legacyIntentNote: nextIntentNote };
          }
        } catch {
          noteObj = { legacyIntentNote: nextIntentNote };
        }
        const prevAnchor = Number(noteObj.nativeStopAnchorEntryPrice);
        noteObj.nativeStopAnchorEntryPrice = Number.isFinite(prevAnchor) && prevAnchor > 0
          ? (order.side === "long" ? Math.min(prevAnchor, heldEntry) : Math.max(prevAnchor, heldEntry))
          : heldEntry;
        nextIntentNote = JSON.stringify(noteObj);
      }
      await tx.execute({sql:"UPDATE positions SET quantity=?,entry_price=?,risk_usd=?,intent_note=? WHERE position_uid=?",
        args:[held+delta,average,Number(((held+delta)*quantoMultiplier*Math.abs(average-order.stop_loss)).toFixed(4)),nextIntentNote,positionUid]});
    } else if (delta > 0) {
      if (previous) throw new Error("resting_closed_during_fill");
      await tx.execute({
        sql: `INSERT INTO positions(
          position_uid, exchange, exchange_position_key, symbol, quantity, entry_price, current_price,
          liquidation_price, unrealized_pnl, leverage, side, profit_target, stop_loss, entry_order_id,
          opened_at, risk_usd, time_horizon, risk_profile, source, opened_strategy, intent_note
        ) VALUES(?,?,?,?,?,?,?,0,0,?,?,?,?,?,?,?,?,?,?,?,?)`,
        args: [
          positionUid, exchange, exchangePosKey, order.symbol, filledSize, fillPrice, fillPrice,
          order.leverage, order.side, order.take_profit ?? null, order.stop_loss, orderId,
          openedAt, riskUsd, order.time_horizon, order.risk_profile,
          posSource, posStrategy,
          order.intent_note || `LLM被动挂单成交(${order.risk_profile})`,
        ],
      });
    }
    if (previous) {
      await tx.execute({sql:"UPDATE trades SET quantity=?,price=?,fee=CASE WHEN ? IS NULL AND quantity=? THEN fee ELSE ? END WHERE position_uid=? AND order_id=? AND type='open'",
        args:[filledSize,fillPrice,totalFee,filledSize,totalFee,positionUid,orderId]});
    } else {
      await tx.execute({
        sql: `INSERT INTO trades(
          order_id, symbol, position_uid, time_horizon, risk_profile, side, type, price, quantity, leverage, fee, timestamp, status
        ) VALUES(?,?,?,?,?,?,'open',?,?,?,?,?,'filled')`,
        args: [
          orderId, order.symbol, positionUid, order.time_horizon, order.risk_profile,
          order.side, fillPrice, filledSize, order.leverage, totalFee, openedAt,
        ],
      });
    }
    if (order.owner === "portfolio" && !previous) {
      const thesis = { id:order.id, invalidAt:order.stop_loss, expires:Date.now()+86400000,
        reason:"portfolio_gtx", exitPermission:JSON.parse(order.intent_note || "{}").exitPermission };
      await tx.execute({
        sql:"INSERT OR IGNORE INTO ai_position_theses(environment,uid,revision,cycle_id,thesis,created) VALUES(?,?,1,?,?,?)",
        args:[order.environment,positionUid,order.decision_id!,JSON.stringify(thesis),Date.now()],
      });
    }
    if (order.position_cycle_candidate_id) {
      try {
        await tx.execute({
          sql: "UPDATE position_cycle_candidates SET status='opened', linked_position_uid=?, updated_at=? WHERE id=?",
          args: [positionUid, nowIso, order.position_cycle_candidate_id],
        });
      } catch {}
    }
    await tx.execute({
      sql: "UPDATE llm_resting_orders SET status=?, filled_quantity=?, avg_fill_price=?, updated_at=? WHERE id=?",
      args: [finalStatus, filledSize, fillPrice, nowIso, order.id],
    });
    await stampTradeAttribution(tx, {
      orderId,
      positionUid,
      type: "open",
      orderSource: posSource,
      openedStrategy: posStrategy,
    });
    if (verifiedFills.length && order.environment) {
      const hasFillsTable = (await tx.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='quant_exchange_fills'")).rows.length > 0;
      if (hasFillsTable) {
        for (const f of verifiedFills) {
          if (!Number.isSafeInteger(f.timestamp) || !f.orderId) continue;
          const priorFill = await tx.execute({
            sql: "SELECT 1 FROM quant_exchange_fills WHERE environment=? AND contract=? AND fill_id=? LIMIT 1",
            args: [order.environment, f.contract, f.id],
          });
          if (!priorFill.rows.length) {
            await tx.execute({
              sql: "INSERT INTO quant_exchange_fills(environment,contract,fill_id,position_uid,order_id,payload,timestamp,risk_profile,type,pnl) VALUES(?,?,?,?,?,?,?,?,'open',NULL)",
              args: [
                order.environment,
                f.contract,
                f.id,
                positionUid,
                String(f.orderId),
                JSON.stringify(f),
                f.timestamp,
                String(order.risk_profile || "medium_term"),
              ],
            });
          }
        }
      }
    }
    await tx.commit();
  } catch (error) {
    await tx.rollback();
    throw error;
  } finally {
    tx.close();
  }

  logger.info(
    `中长线被动挂单(GTX)已成交入账: ${order.symbol} ${order.side.toUpperCase()} ${filledSize} @ ${fillPrice} (fee=${totalFee?.toFixed(5) ?? "unknown"}, uid=${positionUid})`,
  );

  // Immediately install native STOP_MARKET protection for the newly filled position;
  // if protection fails after retry, latch halt and immediately flatten the newly filled naked position.
  const prot = await ensureCryptoNativeProtectionOrEmergencyClose({
    db,
    client,
    symbol: order.symbol,
    side: order.side,
    positionUid,
    quantity: filledSize,
    haltReason: `resting_fill_protection_failed:${order.symbol}:${orderId}`,
    allowEmergencyClose: !isMergeAddToExisting && terminal && Boolean(onBeforeEmergencyClose),
    onBeforeEmergencyClose,
  });
  if (!prot.protected) {
    throw new Error(
      prot.emergencyClosed
        ? `被动挂单成交后原生止损安装失败，已自动紧急平仓: ${prot.error}`
        : `被动挂单成交后原生止损安装失败，账户已进入强制清仓保护: ${prot.error}`,
    );
  }
  // 若该挂单带目标止盈价（非合并加仓覆盖原止盈），同步挂出交易所原生止盈条件单
  if (!isMergeAddToExisting && Number(order.take_profit) > 0) {
    await syncNativeTakeProfitForContract(db, client, {
      contract: order.contract,
      side: order.side,
      takeProfitPrice: Number(order.take_profit),
    }).catch(() => {});
  }
}

async function cancelAndFinalizeRestingOrder(
  db: Client,
  client: IExchangeClient,
  order: RestingLimitOrderRecord,
  reason: string,
): Promise<void> {
  const orderId = String(order.order_id || "");
  if (!orderId) throw Error("resting_cancel_missing_receipt");
  if (orderId) {
    try {
      await client.cancelOrder(orderId, order.contract);
    } catch (err) {
      if (!isBenignCancelError(err)) throw err;
    }
    const latest = await client.getOrder(orderId, order.contract);
    if(String(latest?.id)!==orderId || (latest.contract && latest.contract!==order.contract)) throw Error("resting_cancel_mismatch");
    if (revocationReason(reason)) verifyEntryReceipt(latest, orderId, order.id, order.contract);
    if (order.owner === "portfolio" && (String(latest.id) !== orderId ||
        latest.contract !== order.contract || latest.clientOrderId !== order.id))
      throw new Error("resting_cancel_receipt_mismatch");
    const parsed = parseFilledOrder(latest, order.limit_price);
    if (!parsed.isTerminal || parsed.filledSize < order.filled_quantity) throw new Error("resting_cancel_unconfirmed");
    if (parsed.filledSize > 0) {
      await settleRestingOrderFill(db, client, order, parsed.filledSize, parsed.fillPrice);
      return;
    }
  }
  const finalStatus = reason === "ttl_expired" ? "expired" : "cancelled";
  await db.execute({
    sql: "UPDATE llm_resting_orders SET status=?, cancel_reason=?, updated_at=? WHERE id=?",
    args: [finalStatus, reason, new Date().toISOString(), order.id],
  });
  logger.info(`中长线被动挂单(GTX)已撤单关闭: ${order.symbol} ${orderId} (${reason})`);
}

/**
 * 后台每 5 秒调用：巡检所有活动中的 LLM 被动限价挂单。
 * - 已成交/部分成交终态 -> 自动入账 positions/trades + 立即安装原生止损
 * - 超时 / 账户熔断 / 跌破失效价 / 踏空偏离 -> 自动撤单并核验终态（不遗漏末毫秒成交）
 */
export async function syncLlmRestingOrders(
  deps: { db?: Client; client?: IExchangeClient; now?: number; onlyId?: string; liveAccountRisk?: LiveAccountRisk | null } = {},
): Promise<{ checked: number; settled: number; cancelled: number }> {
  const db = deps.db ?? defaultDb;
  await initRestingLimitOrdersStorage(db);
  const envId = quantEnvironment().id;
  const rows = (await db.execute({
    sql: "SELECT * FROM llm_resting_orders WHERE environment=? AND status IN ('preparing','uncertain','open') ORDER BY created_at ASC",
    args: [envId],
  })).rows as unknown as RestingLimitOrderRecord[];

  if (!rows.length) return { checked: 0, settled: 0, cancelled: 0 };

  const client = deps.client ?? createExchangeClient();
  const now = deps.now ?? Date.now();
  let halt = await getAccountHalt(db);
  const safety = effectiveAccountSafetyMode(
    await getRuntimeString("OPERATION_SAFETY_MODE", process.env.OPERATION_SAFETY_MODE || "normal"),
    halt,
  );
  let safetyBlocked = Boolean(halt) || safety !== "normal";
  let drawdownBlocked = false;
  if (isFreshVerifiedLiveAccountRisk(deps.liveAccountRisk, now)) {
    drawdownBlocked = isVerifiedAccountDrawdownBlocked(deps.liveAccountRisk);
  } else {
    try {
      if (typeof client.getFuturesAccount === "function") {
        const acc = await readEntryEvidence(db, () => client.getFuturesAccount());
        const inspected = await inspectAndApplyAccountSafety(db, acc);
        if (inspected?.halt) {
          halt = inspected.halt;
          safetyBlocked = true;
        }
        drawdownBlocked = isVerifiedAccountDrawdownBlocked(inspected?.risk);
      }
    } catch {}
  }
  let macroBlocked = false;
  try {
    const macroEv = await evaluateCurrentEventRisk("open", { client: db });
    macroBlocked = macroEv?.action === "block";
  } catch {}

  let settled = 0;
  let cancelled = 0;

  for (const order of rows) {
    if (deps.onlyId && deps.onlyId !== order.id) continue;
    const release = tryAcquireTradeExecution(order.symbol, false);
    if (!release) continue;
    let released = false;
    const releaseOnce = () => {
      if (!released) {
        released = true;
        release();
      }
    };
    try {
      const raw = order.order_id ? await client.getOrder(order.order_id, order.contract)
        : await client.getOrderByClientId(order.id, order.contract);
      if (!order.order_id || order.status==="uncertain" || order.status==="preparing") {
        if ((order.order_id && String(raw?.id)!==order.order_id) || !raw?.id || raw.clientOrderId !== order.id || raw.contract !== order.contract)
          throw new Error("resting_receipt_mismatch");
        order.order_id = String(raw.id);
        await db.execute({sql:"UPDATE llm_resting_orders SET order_id=?,status='open',updated_at=? WHERE id=? AND status IN ('preparing','uncertain','open')",
          args:[order.order_id,new Date().toISOString(),order.id]});
      }
      if (order.owner === "portfolio" && (String(raw.id) !== order.order_id ||
          raw.contract !== order.contract || raw.clientOrderId !== order.id))
        throw new Error("resting_receipt_mismatch");
      const parsed = parseFilledOrder(raw, order.limit_price);
      if (parsed.filledSize < order.filled_quantity) throw new Error("regressing_resting_receipt");
      if (!parsed.isTerminal && parsed.filledSize > 0) {
        // Even a protection/ledger failure must not leave the unfilled remainder live.
        try {
          await settleRestingOrderFill(db,client,order,parsed.filledSize,parsed.fillPrice,false);
        } finally {
          order.filled_quantity = parsed.filledSize;
          await cancelAndFinalizeRestingOrder(db,client,order,"partial_fill");
        }
        settled++;
        continue;
      }

      if (parsed.isTerminal) {
        if (parsed.filledSize > 0) {
          await settleRestingOrderFill(db, client, order, parsed.filledSize, parsed.fillPrice, true, releaseOnce);
          settled++;
        } else {
          await db.execute({
            sql: "UPDATE llm_resting_orders SET status='expired', cancel_reason=?, updated_at=? WHERE id=?",
            args: [`exchange_${String(parsed.status || "terminal").toLowerCase()}`, new Date().toISOString(), order.id],
          });
          cancelled++;
        }
        continue;
      }

      let cancelReason: string | null = revocationReason(await entryRestriction(order.symbol));
      if (cancelReason) {
        verifyEntryReceipt(raw, order.order_id, order.id, order.contract);
      } else if (safetyBlocked) {
        cancelReason = `account_safety:${halt?.reason || safety}`;
      } else if (drawdownBlocked) {
        cancelReason = "account_drawdown_block_new";
      } else if (macroBlocked) {
        cancelReason = "macro_event_risk_block";
      } else if (order.owner === "portfolio" && !await restingStillEnabled(db,order.strategy_version || "")) {
        cancelReason = "portfolio_disabled";
      } else if (now >= Date.parse(order.expires_at)) {
        cancelReason = "ttl_expired";
      } else {
        const isManualAddResting = Boolean(order.intent_note && String(order.intent_note).includes('"addToPositionUid"'));
        try {
          const ticker = await client.getFuturesTicker(order.contract);
          const mark = Number(ticker?.markPrice ?? ticker?.mark_price ?? ticker?.last ?? 0);
          if (mark > 0) {
            if (order.side === "long" && mark <= order.invalidation_price) cancelReason = "structure_invalidated";
            else if (order.side === "short" && mark >= order.invalidation_price) cancelReason = "structure_invalidated";
            else if (!isManualAddResting && order.side === "long" && mark >= order.runaway_price) cancelReason = "price_ran_away";
            else if (!isManualAddResting && order.side === "short" && mark <= order.runaway_price) cancelReason = "price_ran_away";
          }
        } catch {}
      }

      if (cancelReason) {
        const beforeSettled = settled;
        await cancelAndFinalizeRestingOrder(db, client, order, cancelReason);
        const refreshed = (await db.execute({ sql: "SELECT status FROM llm_resting_orders WHERE id=?", args: [order.id] })).rows[0] as any;
        if (refreshed?.status === "filled" || refreshed?.status === "partially_filled") settled = beforeSettled + 1;
        else cancelled++;
      }
    } catch (error) {
      logger.warn(`巡检中长线被动挂单异常 (${order.symbol} ${order.order_id}): ${String((error as any)?.message || error)}`);
    } finally {
      releaseOnce();
    }
  }

  return { checked: rows.length, settled, cancelled };
}
