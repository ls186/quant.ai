import type { Admission } from "../portfolio/admission";
import { combinedMarginRejection } from "./accountSafety";
import { assertGateExposureCurrent, budgetExposure, type ExchangePosition } from "./positionExposure";
import { exchangeDecimal } from "../utils/exchangeDecimal";
import type { Client } from "@libsql/client";
import type { IExchangeClient } from "./exchangeClient";
import {
  CryptoRiskReadError, readCryptoRiskAccount, readCryptoRiskRows, riskNumber,
  type CryptoRiskAccount,
} from "./cryptoRiskReads";
import { ensureNativeProtectionForLeg } from "./nativeProtection";
import { syncNativeTakeProfitForContract } from "./nativeTakeProfit";
import { getAccountHalt, latchAccountHalt } from "./accountSafety";
import { captureNativeRemainder, latchVersionedLegReduction, runNativeReduction } from "./nativeProtectionReduction";
import { filterOutTokenizedStockExchangePositions } from "./tokenizedStockOrderOwnership";
import { stampTradeAttribution } from "./tradeSourceAttribution";
import { assertQuantEnvironment, quantEnvironment } from "../quant/environment";
import {
  pendingQuantOrders,
  prepareQuantOrder,
  submitQuantOrder,
  updateQuantOrder,
  type QuantOrderContext,
  type QuantOrderIntent,
  type QuantOrderRequest,
} from "../quant/orderJournal";
import { confirmQuantOrder } from "../quant/orderConfirmation";
import { proveOpeningFills } from "../quant/openFillProof";
import { getRuntimeNumber } from "../utils/runtimeConfig";
import { buildExchangePositionKey, createPositionUid } from "../utils/positionProfiles";
import { getChinaTimeISO } from "../utils/timeUtils";
import { createLogger } from "../utils/loggerUtils";

const logger = createLogger({ name: "crypto-order-gateway", level: "info" });

export interface ManualOpenOrderSnapshot {
  version: 1;
  symbol: string;
  side: "long" | "short";
  leverage: number;
  riskProfile: string;
  timeHorizon: string;
  requestedMargin: number;
  maxMargin: number;
  multiplier: number;
  stopLoss: number | null;
  takeProfit: number | null;
  pauseAutoManage: boolean;
  intentNote: string;
  expiresAt: number;
}

export function validateManualOpenSnapshot(
  context: QuantOrderContext,
  request: QuantOrderRequest,
  symbol: string,
): ManualOpenOrderSnapshot {
  const m = context.manualOpen;
  if (!m || m.version !== 1) throw new Error("手动开仓日志缺少有效快照版本");
  if (
    m.symbol !== symbol ||
    !["long", "short"].includes(m.side) ||
    request.contract !== `${symbol}_USDT` ||
    request.reduceOnly === true ||
    Math.sign(request.size) !== (m.side === "long" ? 1 : -1) ||
    !Number.isFinite(m.leverage) ||
    m.leverage < 1 ||
    !Number.isFinite(m.multiplier) ||
    m.multiplier <= 0 ||
    !Number.isFinite(m.requestedMargin) ||
    m.requestedMargin <= 0 ||
    !Number.isFinite(m.maxMargin) ||
    m.maxMargin <= 0 ||
    !Number.isFinite(m.expiresAt) ||
    m.expiresAt <= 0
  ) {
    throw new Error("手动开仓委托与持久化上下文不一致");
  }
  return m;
}

export type CryptoOrderChannel =
  | "portfolio"
  | "multi_quant"
  | "midterm_4h"
  | "manual_open"
  | "manual_add"
  | "resting_gtx"
  | "legacy_agent";

export interface CrossEngineRiskBudgetInput {
  db: Client;
  client: Pick<IExchangeClient, "getFuturesAccount"> & Partial<Pick<IExchangeClient, "getPositions">>;
  symbol: string;
  side: "long" | "short";
  requiredMarginUsdt: number;
  notionalUsdt: number;
  channel: CryptoOrderChannel;
  accountSnapshot?: CryptoRiskAccount | null;
  positionsSnapshot?: ExchangePosition[] | null;
}

export interface CrossEngineRiskBudgetResult {
  allowed: boolean;
  reasonCode?: string;
  message?: string;
  metrics: {
    equity: number;
    available: number;
    existingCryptoMargin: number;
    pendingRestingMargin: number;
    projectedGrossMarginPct: number;
    maxGrossMarginPct: number;
    sameSideNotional: number;
    maxNetSideNotionalMult: number;
  };
}

/**
 * 跨加密子引擎统一账户总保证金与方向敞口仲裁网关。
 * 覆盖 Portfolio / Multi-Quant / 4H 中期引擎 / 手动开仓与加仓 / GTX 挂单，
 * 自动剥离美股合约仓位，防止多通道叠加突破账户级总风险上限。
 */
export async function assertCryptoCrossEngineRiskBudget(
  input: CrossEngineRiskBudgetInput,
): Promise<CrossEngineRiskBudgetResult> {
  const maxGrossMarginPctRaw = await getRuntimeNumber("CRYPTO_GLOBAL_MAX_GROSS_MARGIN_PCT", 0.90);
  const maxGrossMarginPct = Number.isFinite(maxGrossMarginPctRaw) && maxGrossMarginPctRaw > 0
    ? Math.min(1.0, Math.max(0.1, maxGrossMarginPctRaw))
    : 0.90;
  const maxNetSideNotionalMultRaw = await getRuntimeNumber("CRYPTO_GLOBAL_MAX_NET_SIDE_NOTIONAL_MULT", 0);
  const maxNetSideNotionalMult = Number.isFinite(maxNetSideNotionalMultRaw) && maxNetSideNotionalMultRaw > 0
    ? maxNetSideNotionalMultRaw
    : 0;

  let equity = 0;
  let available = 0;
  let existingCryptoMargin = 0;
  let sameSideNotional = 0;
  let pendingRestingMargin = 0;
  let source: CryptoRiskReadError["reasonCode"] = "cross_engine_account_read_failed";
  let failure: CryptoRiskReadError | undefined;
  try {
    const risk = await readCryptoRiskAccount(async () =>
      input.accountSnapshot === undefined ? input.client.getFuturesAccount() : input.accountSnapshot);
    ({ equity, available } = risk);

    source = "cross_engine_positions_read_failed";
    const rawPositions = await readCryptoRiskRows<ExchangePosition>("positions", async () =>
      input.positionsSnapshot === undefined
        ? input.client.getPositions?.(2, { forceRefresh: true })
        : input.positionsSnapshot);
    const envId = quantEnvironment().id;
    const cryptoPositions = rawPositions.length
      ? await filterOutTokenizedStockExchangePositions(input.db, envId, rawPositions)
      : [];

    for (const p of cryptoPositions) {
      const size = riskNumber(p?.size);
      if (!Number.isFinite(size)) throw new CryptoRiskReadError(source);
      if (size === 0) continue;
      const { side, margin, notional } = budgetExposure(p, risk.account.okxConversion);
      existingCryptoMargin += margin;
      if (side === input.side) sameSideNotional += notional;
    }

    source = "cross_engine_resting_orders_read_failed";
    const hasRestingTable = (
      await input.db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='llm_resting_orders' LIMIT 1")
    ).rows.length > 0;
    if (hasRestingTable) {
      const restRows = (
        await input.db.execute({
          sql: "SELECT margin_usdt, leverage, side, limit_price, quantity FROM llm_resting_orders WHERE environment=? AND status IN ('open','preparing','uncertain')",
          args: [envId],
        })
      ).rows;
      for (const r of restRows) {
        const m = exchangeDecimal(r.margin_usdt, "resting.margin_usdt");
        if (!Number.isFinite(m) || m <= 0) throw new CryptoRiskReadError(source);
        pendingRestingMargin += m;
        const side = String(r.side || "").toLowerCase();
        const leverage = exchangeDecimal(r.leverage, "resting.leverage");
        if (!["long", "short"].includes(side) || leverage <= 0) throw new CryptoRiskReadError(source);
        if (side === input.side) {
          const rNotional = m * leverage;
          if (!Number.isFinite(rNotional)) throw new CryptoRiskReadError(source);
          sameSideNotional += rNotional;
        }
      }
    }
    // The resting-order reads above may overlap a Gate contract refresh.
    source = "cross_engine_positions_read_failed";
    for (const position of cryptoPositions) {
      if (position.exposure?.venue === "gate") assertGateExposureCurrent(position.exposure);
    }
  } catch (err) {
    failure = err instanceof CryptoRiskReadError ? err : new CryptoRiskReadError(source);
  }

  const projectedMargin = existingCryptoMargin + pendingRestingMargin + Math.max(0, input.requiredMarginUsdt);
  const projectedGrossMarginPct = Number.isFinite(equity) && equity > 0 ? projectedMargin / equity : 0;
  const metrics = {
    equity: Number.isFinite(equity) ? equity : 0,
    available: Number.isFinite(available) ? available : 0,
    existingCryptoMargin,
    pendingRestingMargin,
    projectedGrossMarginPct,
    maxGrossMarginPct,
    sameSideNotional,
    maxNetSideNotionalMult,
  };

  if (!["long", "short"].includes(input.side) || ![input.requiredMarginUsdt, input.notionalUsdt].every(n => Number.isFinite(n) && n > 0)) {
    return { allowed: false, reasonCode: "cross_engine_invalid_request", message: "Invalid order exposure", metrics };
  }
  if (failure) {
    return { allowed: false, reasonCode: failure.reasonCode, message: failure.message, metrics };
  }

  if (Number.isFinite(available) && available + 1e-8 < input.requiredMarginUsdt) {
    return {
      allowed: false,
      reasonCode: "cross_engine_insufficient_available",
      message: `跨引擎资金仲裁拦截（${input.channel}）：可用保证金 ${available.toFixed(2)} USDT 低于本次所需 ${input.requiredMarginUsdt.toFixed(2)} USDT`,
      metrics,
    };
  }

  if (Number.isFinite(equity) && equity > 0 && projectedMargin > equity * maxGrossMarginPct + 1e-6) {
    return {
      allowed: false,
      reasonCode: "cross_engine_gross_margin_cap",
      message: `跨引擎总保证金仲裁拦截（${input.channel}）：加密已有持仓 ${existingCryptoMargin.toFixed(2)}U + 活动挂单 ${pendingRestingMargin.toFixed(2)}U + 本次 ${input.requiredMarginUsdt.toFixed(2)}U 占权益 ${(projectedGrossMarginPct * 100).toFixed(1)}%，超过全局上限 ${(maxGrossMarginPct * 100).toFixed(0)}%`,
      metrics,
    };
  }

  if (
    maxNetSideNotionalMult > 0 &&
    Number.isFinite(equity) &&
    equity > 0 &&
    sameSideNotional + Math.max(0, input.notionalUsdt) > equity * maxNetSideNotionalMult * (1 + Number.EPSILON * 4)
  ) {
    return {
      allowed: false,
      reasonCode: "cross_engine_side_notional_cap",
      message: `跨引擎同向敞口仲裁拦截（${input.channel}）：${input.side} 累计名义 ${(sameSideNotional + input.notionalUsdt).toFixed(2)}U 超过权益 ${maxNetSideNotionalMult.toFixed(2)}x 上限（${(equity * maxNetSideNotionalMult).toFixed(2)}U）`,
      metrics,
    };
  }

  const rejection = await combinedMarginRejection(equity, available, input.requiredMarginUsdt, input.db);
  if (rejection) return { allowed: false, reasonCode: "account_combined_margin_cap", message: rejection, metrics };
  return { allowed: true, metrics };
}

export interface NativeProtectionGuardInput {
  db: Client;
  client: IExchangeClient;
  symbol: string;
  side: "long" | "short";
  positionUid?: string;
  quantity?: number;
  haltReason: string;
  allowEmergencyClose: boolean;
  maxRetries?: number;
  onBeforeEmergencyClose?: () => void;
  emergencyCloseFn?: () => Promise<{ success: boolean; message?: string }>;
}

export interface NativeProtectionGuardResult {
  protected: boolean;
  retainedStop?: { orderId:string; actual:number; target:number };
  retried: boolean;
  emergencyClosed: boolean;
  error?: string;
  emergencyError?: string;
}

/**
 * 统一原生止损安装与失败应急强平/熔断兜底闭环：
 * 1. 安装原生止损（失败自动重试 1 次，规避瞬时网络抖动）；
 * 2. 若重试仍失败，先持久化账户熔断（closeRequired=true）锁定安全边界；
 * 3. 对允许即时强平的新开仓/GTX成交/4H突破仓，立刻尝试全平消除裸仓风险。
 */
export async function ensureCryptoNativeProtectionOrEmergencyClose(
  input: NativeProtectionGuardInput,
): Promise<NativeProtectionGuardResult> {
  const environment = quantEnvironment();
  const entry = (await input.db.execute({sql:`SELECT entry_order_id FROM positions
    WHERE position_uid=? AND symbol=? AND side=? AND exchange=?`,
    args:[input.positionUid ?? null,input.symbol,input.side,environment.exchange]})).rows[0];
  const leg = { environment:environment.id, symbol:input.symbol, side:input.side,
    entryId:String(entry?.entry_order_id ?? ""), positionUid:input.positionUid ?? "", quantity:Number(input.quantity) };
  const maxRetries = Math.max(0, Math.min(2, input.maxRetries ?? 1));
  let lastError: unknown;
  let failedLeg = false;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let retainedStop: NativeProtectionGuardResult["retainedStop"];
    failedLeg = false;
    try {
      const result = await ensureNativeProtectionForLeg(input.db, input.client, leg, {
        onRetainedStop: proof => {
          if (input.haltReason.startsWith("resting_fill_protection_failed:") && proof.symbol === input.symbol &&
              proof.side === input.side && proof.positionUid === input.positionUid &&
              proof.quantity === leg.quantity)
            retainedStop = { orderId:proof.orderId, actual:proof.actual, target:proof.target };
        },
      });
      failedLeg = result.status === "failed";
      if (result.status !== "verified") throw result.error ?? new Error("未确认本次成交对应的原生保护归属");
      return { protected: true, retried: attempt > 0, emergencyClosed: false };
    } catch (err) {
      if (failedLeg && retainedStop) {
        logger.warn({ symbol:input.symbol, positionUid:input.positionUid, retainedStop },
          "成交仓位已核实旧止损全量覆盖，新价尚未生效，保持暂停新增风险");
        return { protected:true, retainedStop, retried:attempt > 0, emergencyClosed:false };
      }
      lastError = err;
      if (attempt < maxRetries) {
        const backoffMs = process.env.NODE_ENV === "test" ? 10 : 450 * (attempt + 1);
        logger.warn(
          { symbol: input.symbol, positionUid: input.positionUid, attempt: attempt + 1, backoffMs, err: String(err) },
          "原生止损安装首次失败，短暂退避后重试一次",
        );
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
      }
    }
  }

  const errMsg = lastError instanceof Error ? lastError.message : String(lastError);
  if (!failedLeg) {
    // Keep the original read-outage diagnosis eligible for protected recovery.
    if (!await getAccountHalt(input.db))
      await latchAccountHalt(input.db, input.haltReason, false, {closeScope:"leg"});
    return { protected:false, retried:maxRetries > 0, emergencyClosed:false, error:errMsg };
  }
  const scopedFill = input.haltReason.startsWith("resting_fill_protection_failed:") &&
    environment.exchange === "binance";
  // Native maintenance escalates confirmed coverage loss on the affected leg.
  // Single-leg open protection failures must use closeScope="leg" so they never sweep unrelated healthy positions.
  let version;
  try {
    if (scopedFill) await latchAccountHalt(input.db,input.haltReason,false,{closeScope:"leg"});
    else version = await latchVersionedLegReduction(input.db,environment.id,{...input,entryId:leg.entryId});
  } catch (haltErr) {
    logger.error({ symbol: input.symbol, haltReason: input.haltReason, err: String(haltErr) }, "原生止损失败后持久化熔断异常");
    await latchAccountHalt(input.db,input.haltReason,!scopedFill,{closeScope:"leg"});
    throw haltErr;
  }

  const captured = input.allowEmergencyClose && (scopedFill || version) && input.positionUid && environment.id === quantEnvironment().id &&
    await captureNativeRemainder(input.db,input.client,input,version).catch(()=>false as const);
  if (!captured || captured.owner.entryId !== leg.entryId) {
    logger.error({ symbol: input.symbol, positionUid: input.positionUid, err: errMsg }, "原生止损未核实，保留熔断及降险待办");
    return { protected: false, retried: maxRetries > 0, emergencyClosed: false, error: errMsg };
  }

  logger.error(
    { symbol: input.symbol, side: input.side, positionUid: input.positionUid, err: errMsg },
    "原生止损安装重试后仍失败，立即触发紧急平仓消除裸仓风险",
  );

  try {
    const closeRes = await runNativeReduction(input.db, input.client, captured, async () => {
      if (environment.id !== quantEnvironment().id) return;
      if (input.emergencyCloseFn) return input.emergencyCloseFn();
      const { closePositionTool } = await import("../tools/trading/tradeExecution");
      const res: any = await closePositionTool.execute!(
        { symbol: leg.symbol, side: leg.side, positionUid: leg.positionUid, percentage: 100, force: true } as any,
        {} as any,
      );
      return { success: Boolean(res?.success), message: String(res?.message || "") };
    }, input.onBeforeEmergencyClose);

    if (closeRes?.success) {
      logger.warn(
        { symbol: input.symbol, positionUid: input.positionUid, message: closeRes.message },
        "原生止损安装失败后的紧急平仓已完成，零裸仓残留",
      );
      return { protected: false, retried: maxRetries > 0, emergencyClosed: true, error: errMsg };
    }
    const emergencyError = closeRes?.message || "紧急平仓未确认成功";
    await latchAccountHalt(input.db, `${input.haltReason}:emergency_close_unconfirmed`, true, { closeScope: "leg" }).catch(() => {});
    return {
      protected: false,
      retried: maxRetries > 0,
      emergencyClosed: false,
      error: errMsg,
      emergencyError,
    };
  } catch (closeErr) {
    const emergencyError = closeErr instanceof Error ? closeErr.message : String(closeErr);
    await latchAccountHalt(input.db, `${input.haltReason}:emergency_close_error`, true, { closeScope: "leg" }).catch(() => {});
    logger.error({ symbol: input.symbol, positionUid: input.positionUid, err: emergencyError }, "原生止损失败后紧急平仓异常，账户维持强制清仓熔断");
    return {
      protected: false,
      retried: maxRetries > 0,
      emergencyClosed: false,
      error: errMsg,
      emergencyError,
    };
  }
}

export interface ManagedCryptoOrderResult {
  intentId: string;
  orderId: string;
  order: any;
  filledSize: number;
  fillPrice: number;
  status: string;
  internalStatus: string;
  unfilled: boolean;
}

/**
 * 统一托管加密订单提交流水线：prepareQuantOrder -> submitQuantOrder -> confirmQuantOrder -> 零成交/accounting 状态收敛。
 */
export async function submitManagedCryptoOrder(params: {
  db: Client;
  client: IExchangeClient;
  symbol: string;
  action: "open" | "close";
  execution: "testnet" | "live";
  environmentId?: string;
  request: QuantOrderRequest;
  context: QuantOrderContext;
  fallbackPrice?: number;
  waitTtlMs?: number;
  beforeSubmit?: () => void | Promise<void>;
  beforeTransport?: () => void | Promise<void>;
  admission?: Admission;
  onPrepared?: (intentId: string) => void | Promise<void>;
}): Promise<ManagedCryptoOrderResult> {
  const intentId = await prepareQuantOrder(params.db, {
    symbol: params.symbol,
    action: params.action,
    execution: params.execution,
    environmentId: params.environmentId,
    request: params.request,
    context: params.context,
  });
  await params.onPrepared?.(intentId);

  const order = await submitQuantOrder(
    params.db,
    params.client,
    intentId,
    params.beforeSubmit,
    params.beforeTransport,
    params.admission,
  );
  const orderId = String(order.id);
  const parsed = await confirmQuantOrder(
    params.db,
    params.client,
    intentId,
    params.fallbackPrice,
    params.waitTtlMs ? { waitTtlMs: params.waitTtlMs } : { maxAttempts: 8, retryDelayMs: 500 },
  );
  if (parsed.filledSize <= 0) {
    await updateQuantOrder(params.db, intentId, "unfilled", orderId);
    return {
      intentId,
      orderId,
      order,
      filledSize: 0,
      fillPrice: parsed.fillPrice,
      status: parsed.status,
      internalStatus: parsed.internalStatus,
      unfilled: true,
    };
  }
  await updateQuantOrder(params.db, intentId, "accounting", orderId);
  return {
    intentId,
    orderId,
    order,
    filledSize: parsed.filledSize,
    fillPrice: parsed.fillPrice,
    status: parsed.status,
    internalStatus: parsed.internalStatus,
    unfilled: false,
  };
}

/**
 * 手动市价开仓崩溃恢复结算器：由 recoverQuantOrders 在检测到 context.manualOpen 时调用，
 * 自动按 clientOrderId 核验真实成交、幂等落库 positions/trades/fills，并补挂原生止损/止盈。
 */
export async function settleRecoveredManualOpen(
  db: Client,
  client: IExchangeClient,
  intent: QuantOrderIntent,
  orderId: string,
  filledSize: number,
): Promise<{ positionUid: string; fillPrice: number; quantity: number; fee: number }> {
  const env = assertQuantEnvironment(intent.execution, intent.environment);
  const context: QuantOrderContext = JSON.parse(intent.context_json);
  const request: QuantOrderRequest = JSON.parse(intent.request_json);
  const manual = validateManualOpenSnapshot(context, request, intent.symbol);
  const contract = request.contract;

  const createdMs = Date.parse(intent.created_at);
  const startTime = Number.isFinite(createdMs) ? createdMs - 120_000 : Date.now() - 120_000;
  const endTime = Math.max(Date.now(), Number.isFinite(createdMs) ? createdMs : Date.now()) + 5_000;
  const fills = await client.getExecutionFills(contract, {
    startTime,
    endTime,
    ...(env.exchange === "binance" ? { expectedOrder: { id: orderId, quantity: filledSize } } : {}),
  });
  const proved = proveOpeningFills(fills, {
    orderId,
    contract,
    side: manual.side,
    startTime,
    endTime,
    filledSize,
  });

  const fillPrice = proved.price;
  const quantity = proved.quantity;
  const fee = proved.fee;
  const openedAt = getChinaTimeISO(proved.openedAt);
  const exchange = env.exchange;
  const exchangePosKey = buildExchangePositionKey({ exchange, symbol: manual.symbol, side: manual.side });
  const positionUid = createPositionUid({
    symbol: manual.symbol,
    side: manual.side,
    riskProfile: manual.riskProfile as any,
    orderId,
  });

  const hasManualOverride = manual.stopLoss !== null || manual.takeProfit !== null || manual.pauseAutoManage;
  const resolvedIntentNote = hasManualOverride
    ? JSON.stringify({
        note: manual.intentNote || "手工开仓",
        manualProtection: {
          stopLoss: manual.stopLoss,
          takeProfit: manual.takeProfit,
          pauseAutoManage: manual.pauseAutoManage,
          source: "dashboard_manual_open",
          updatedAt: new Date().toISOString(),
        },
      })
    : (manual.intentNote || "手工开仓");

  const tx = await db.transaction("write");
  try {
    const existingTrade = (
      await tx.execute({
        sql: "SELECT position_uid, quantity, price FROM trades WHERE symbol=? AND order_id=? AND type='open' LIMIT 1",
        args: [manual.symbol, orderId],
      })
    ).rows[0];
    const effectiveUid = existingTrade?.position_uid ? String(existingTrade.position_uid) : positionUid;
    const existingPos = (
      await tx.execute({
        sql: "SELECT position_uid FROM positions WHERE position_uid=? LIMIT 1",
        args: [effectiveUid],
      })
    ).rows[0];

    if (!existingPos) {
      await tx.execute({
        sql: `INSERT INTO positions(
          position_uid, exchange, exchange_position_key, symbol, quantity, entry_price, current_price,
          liquidation_price, unrealized_pnl, leverage, side, profit_target, stop_loss, entry_order_id,
          opened_at, time_horizon, risk_profile, source, opened_strategy, intent_note
        ) VALUES(?,?,?,?,?,?,?,0,0,?,?,?,?,?,?,?,?,?,?,?)`,
        args: [
          effectiveUid,
          exchange,
          exchangePosKey,
          manual.symbol,
          quantity,
          fillPrice,
          fillPrice,
          manual.leverage,
          manual.side,
          manual.takeProfit,
          manual.stopLoss,
          orderId,
          openedAt,
          manual.timeHorizon,
          manual.riskProfile,
          "manual",
          "manual",
          resolvedIntentNote,
        ],
      });
    }

    if (!existingTrade) {
      await tx.execute({
        sql: `INSERT INTO trades(
          order_id, symbol, position_uid, time_horizon, risk_profile, side, type, price, quantity, leverage, fee, timestamp, status
        ) VALUES(?,?,?,?,?,?,'open',?,?,?,?,?,'filled')`,
        args: [
          orderId,
          manual.symbol,
          effectiveUid,
          manual.timeHorizon,
          manual.riskProfile,
          manual.side,
          fillPrice,
          quantity,
          manual.leverage,
          fee,
          openedAt,
        ],
      });
    }

    for (const fill of proved.fills) {
      const prior = (
        await tx.execute({
          sql: "SELECT 1 FROM quant_exchange_fills WHERE environment=? AND contract=? AND fill_id=? LIMIT 1",
          args: [intent.environment, contract, fill.id],
        })
      ).rows[0];
      if (!prior) {
        await tx.execute({
          sql: `INSERT INTO quant_exchange_fills(environment,contract,fill_id,position_uid,order_id,payload,timestamp,risk_profile,type,pnl)
                VALUES(?,?,?,?,?,?,?,?, 'open', NULL)`,
          args: [intent.environment, contract, fill.id, effectiveUid, orderId, JSON.stringify(fill), fill.timestamp, manual.riskProfile],
        });
      }
    }

    await stampTradeAttribution(tx, {
      orderId,
      positionUid: effectiveUid,
      type: "open",
      orderSource: "manual",
      openedStrategy: "manual",
      overwrite: true,
    });
    await tx.commit();
  } catch (err) {
    await tx.rollback().catch(() => {});
    throw err;
  } finally {
    tx.close();
  }

  await ensureCryptoNativeProtectionOrEmergencyClose({
    db,
    client,
    symbol: manual.symbol,
    side: manual.side,
    positionUid,
    quantity,
    haltReason: `manual_open_recovery_protection:${manual.symbol}:${orderId}`,
    allowEmergencyClose: false, // orderRecovery 持有锁，由保护失败熔断后统一处理，避免恢复循环递归平仓
  });

  if (manual.takeProfit !== null && manual.takeProfit > 0) {
    await syncNativeTakeProfitForContract(db, client, {
      contract,
      side: manual.side,
      takeProfitPrice: manual.takeProfit,
    }).catch(() => {});
  }

  await updateQuantOrder(db, intent.client_order_id, "completed", orderId);
  return { positionUid, fillPrice, quantity, fee };
}
