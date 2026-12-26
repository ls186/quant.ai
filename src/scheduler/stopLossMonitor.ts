import {recordPendingExecution} from "../services/receiptSync";
import { calculateSoftStopThreshold, nextTimedStopConfirmation, type TimedStopConfirmation } from "../quant/exitRuleMath";
import { calculatePnlPercent } from "../utils/indicators";
import { observeRiskConfiguration } from "../quant/riskConfigRecorder";
import { effectiveLocalStopPrice, readSoftStopLoss, writeTightenedSoftStopNote } from "../quant/softStop";
import { quantHoldingHours, isMultiQuantPosition, isMidTerm4hKeltnerPosition, isMidTerm4hTrendPosition, isPositionAutoManagePaused, resolvePositionMonitorOwnership } from "../quant/executionContext";
import { readQuantExitPolicy, quantExitAtPrice } from "../quant/exitPolicy";
import { capturePositionExitBasis, tradeExitContext, VALIDATION_PROFIT_EXIT_REASON, type PositionExitBasis } from "../quant/exitContext";
import { readValidationProfitExit } from "../quant/validationProfitExit";
import { VALIDATION_QUOTE_MAX_AGE_MS } from "../quant/testnetCadence";
import { latchAccountHalt } from "../services/accountSafety";
import { ensureNativeProtection, verifiedNativeStopPrice } from "../services/nativeProtection";
import { filterOutTokenizedStockExchangePositions } from "../services/tokenizedStockOrderOwnership";
import { nativeProtectionView } from "../services/nativeProtectionView";
import { quantEnvironment } from "../quant/environment";
import { findPositionCycleOwner } from "../scanner/utils/positionCycleOwnership";
import { requestPositionExit } from "../quant/exitRequests";
import { readPositionCycleExitRisk } from "../scanner/utils/positionCycleExitRisk";
/**
 * quant.ai - AI 加密货币自动交易系统
 * Copyright (C) 2025 sixi
 * 
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 * 
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 * 
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

/**
 * 止损监控器 - 每10秒执行一次（根据策略配置启用）
 * 
 * 适用范围：
 * - 策略配置 enableCodeLevelProtection = true 时启用
 * - 默认只有 swing-trend（波段趋势策略）启用，其他策略可根据需要启用
 * - 直接使用策略的 stopLoss 配置，根据杠杆范围自动映射到 low/mid/high
 * 
 * 功能：
 * 1. 每10秒从Gate.io获取最新持仓价格（markPrice）
 * 2. 计算每个持仓的当前盈亏百分比
 * 3. 根据止损规则判断是否触发止损（基于杠杆倍数动态映射）
 * 4. 触发时立即平仓，记录到交易历史和决策数据
 * 
 * 止损规则（示例 - swing-trend 策略）：
 * - 低风险（5-7倍杠杆）：亏损达到 -6% 时止损
 * - 中风险（8-12倍杠杆）：亏损达到 -5% 时止损
 * - 高风险（13倍以上杠杆）：亏损达到 -4% 时止损
 * 
 * 注意：
 * - 每个持仓独立监控，不是整体账户
 * - 盈亏计算已考虑杠杆倍数
 * - 不由AI执行止损，完全自动化
 */

import { createLogger } from "../utils/loggerUtils";
import { createClient } from "../database/runtimeClient";
import { createExchangeClient } from "../services/exchangeClient";
import { sharedMarketDataCache } from "../services/SharedMarketDataCache";
import { computeVolatility, getCooldownMs, getMinHoldMs, inCooldown, markCooldown, actionCooldownTimestamps, clearMonitoringCache, tryAcquireSymbolActionLock, releaseSymbolActionLock } from "../utils/monitoring";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";
import { getChinaTimeISO } from "../utils/timeUtils";
import { getTradingStrategy, getStrategyParams } from "../agents/tradingAgent";
import { RISK_PARAMS } from "../config/riskParams";
import { getEffectiveProtectionParams } from "../services/riskConfigService";
import { captureRiskDecisionObservation, type RiskDecisionObservation } from "../quant/riskObservation";
import { closePositionTool } from "../tools/trading/tradeExecution";
import { composeLogicalMonitorPositions, type LogicalMonitorPosition } from "../utils/logicalPositionMonitorUtils";
import { resolveManualTimeoutOverride } from "../services/manualPositionOpsService";
import { isExternalObserveOnlyPosition } from "../services/externalPositionPolicy";
import { nativeProtectionPrefix } from "../services/nativeProtectionJournal";
import {
  applyPositionProfileToParams,
  getPositionExtremeStopLossPercent,
  getPositionMaxHoldingHours,
  getPositionStopLossThreshold,
  normalizePositionRiskProfile,
} from "../utils/positionProfiles";
import { createTradeActionIntent, type TradeActionIntent, type TradeActionMonitorOptions } from "../utils/tradeActionArbiter";
import {
  buildScalpFifteenMinuteExitContext,
  evaluateScalpFifteenMinuteExitTrigger,
  evaluateScalpLiveExitTrigger,
  scalpHoldingHours,
} from "../quant/scalpLiveRisk";

const logger = createLogger({
  name: "stop-loss-monitor",
  level: "info",
});

const dbClient = createClient({
  url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

// 持仓监控记录：symbol -> { checkCount, lastCheckTime }
const positionMonitorHistory = new Map<string, {
  lastCheckTime: number;
  checkCount: number;
}>();

// 连续确认计数（避免一次抖动就止损）
const pendingStopLoss = new Map<string, TimedStopConfirmation>();
const pendingStopLossTiming = new Map<string, { firstConfirmationAt: number | null; lastConfirmationAt: number; lastRecoveryAt: number | null }>();

let monitorInterval: NodeJS.Timeout | null = null;
let isRunning = false;

/**
 * 获取止损配置（用于日志输出）
 */
function getStopLossConfig() {
  const strategy = getTradingStrategy();
  const params = getStrategyParams(strategy);
  
  if (!params.stopLoss) {
    return null;
  }
  
  const levMin = params.leverageMin;
  const levMax = params.leverageMax;
  const lowThreshold = Math.ceil(levMin + (levMax - levMin) * 0.33);
  const midThreshold = Math.ceil(levMin + (levMax - levMin) * 0.67);
  
  return {
    lowRisk: {
      description: `${levMin}-${lowThreshold}倍杠杆，亏损 ${params.stopLoss.low}% 时止损`,
      threshold: params.stopLoss.low,
    },
    mediumRisk: {
      description: `${lowThreshold + 1}-${midThreshold}倍杠杆，亏损 ${params.stopLoss.mid}% 时止损`,
      threshold: params.stopLoss.mid,
    },
    highRisk: {
      description: `${midThreshold + 1}倍以上杠杆，亏损 ${params.stopLoss.high}% 时止损`,
      threshold: params.stopLoss.high,
    },
  };
}

/**
 * 执行止损平仓
 */
interface StopLossCloseOptions {
  riskObservation?: RiskDecisionObservation;
  triggerType?: "percent" | "price";
  triggerPrice?: number;
  triggerConditionText?: string;
  thresholdDisplayText?: string;
  exitReason?: string;
  triggerSource?: string;
  positionBasis?: PositionExitBasis;
  validationProfit?: NonNullable<Awaited<ReturnType<typeof readValidationProfitExit>>>;
  validationExpiresAt?: number;
}

async function executeStopLossClose(
  symbol: string, 
  side: string, 
  quantity: number, 
  currentPrice: number, 
  leverage: number,
  pnlPercent: number,
  stopLossThreshold: number,
  riskLevel: string,
  options: StopLossCloseOptions = {},
  positionUid?: string
): Promise<boolean> {
  const contract = `${symbol}_USDT`;
  
  try {
    const exitReason = options.exitReason || "protective_stop";
    const isProfitExit = exitReason === "take_profit" || exitReason === VALIDATION_PROFIT_EXIT_REASON;
    const exitLabel = isProfitExit ? "止盈" : exitReason === "max_holding" ? "到期退出" : "止损";
    const thresholdDisplayText = options.thresholdDisplayText ?? `${stopLossThreshold.toFixed(2)}%`;
    const triggerConditionText = options.triggerConditionText
      ?? `亏损达到${pnlPercent.toFixed(2)}%，超过${riskLevel}止损线${stopLossThreshold.toFixed(2)}%`;
    
    logger[isProfitExit ? "info" : "error"](`【触发${exitLabel} ${riskLevel}】${symbol} ${side}`);
    logger[isProfitExit ? "info" : "error"](`  当前盈亏: ${pnlPercent.toFixed(2)}%，触发线: ${thresholdDisplayText}，杠杆: ${leverage}x`);

    const res: any = await tradeExitContext.run({ source: "stop_loss_monitor", reason: exitReason, riskObservation: options.riskObservation,
      ...(options.positionBasis && { positionBasis: options.positionBasis }),
      ...(options.validationProfit && options.validationExpiresAt && {
        submitBefore: Math.min(options.validationExpiresAt, options.validationProfit.observedAt + VALIDATION_QUOTE_MAX_AGE_MS),
        validationLimitPrice: options.validationProfit.limitPrice,
      }),
      metadata: { riskLevel, triggerCondition: triggerConditionText, threshold: stopLossThreshold, pnlPercent,
        triggerType: options.triggerType ?? "percent", triggerPrice: options.triggerPrice,
        triggerSource: options.triggerSource, currentPrice, ...(options.validationProfit && { validationProfit: options.validationProfit }) } }, () => closePositionTool.execute!({
      symbol,
      side: side === "short" ? "short" : "long",
      positionUid,
      percentage: 100,
      force: true,
    }));
    if (exitReason === VALIDATION_PROFIT_EXIT_REASON) {
      logger.info({ event: "validation_profit_close_result", positionUid, symbol, side,
        success: res?.success === true, reason: res?.reasonCode, orderId: res?.orderId, orderIntentId: res?.quantOrderIntentId,
        positionStatus: res?.positionStatus, filledQuantity: res?.closedSize, fillPrice: res?.exitPrice,
        remainingSize: res?.remainingSize, realizedPnl: res?.pnl }, "验证单净利退出执行结果");
    }
    if (!res?.success) {
      if(res?.state==="reconciling") {
        await recordPendingExecution(dbClient,exitReason,symbol,positionUid,res);
        return false;
      }
      logger.warn(`${symbol} ${exitLabel}平仓未成功: ${res?.message || res?.error || "未知错误"}`);
      return false;
    }

    const actualExitPrice = Number(res.exitPrice || currentPrice);
    const actualQuantity = Number(res.closedSize || quantity);
    const pnl = Number(res.pnl || 0);

    // 统一平仓工具已完成下单、交易记录、持仓同步和对账；此处只补充退出决策审计。
    const decisionText = `【${exitLabel}触发 - ${riskLevel}】${symbol} ${side === 'long' ? '做多' : '做空'}
风险等级: ${riskLevel}
杠杆倍数: ${leverage}x
当前盈亏: ${pnlPercent.toFixed(2)}%
触发线: ${thresholdDisplayText}
平仓数量: ${actualQuantity} 张
平仓价格: ${actualExitPrice.toFixed(2)}
平仓盈亏: ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} USDT

触发条件: ${triggerConditionText}`;
    
    await dbClient.execute({
      sql: `INSERT INTO agent_decisions 
            (timestamp, iteration, market_analysis, decision, actions_taken, account_value, positions_count)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [
        getChinaTimeISO(),
        0, // 由退出规则触发，非AI周期
        JSON.stringify({
          trigger: exitReason,
          triggerType: options.triggerType ?? "percent",
          triggerSource: options.triggerSource,
          positionUid,
          symbol,
          side,
          pnlPercent,
          stopLossThreshold,
          triggerPrice: options.triggerPrice ?? actualExitPrice,
          currentPrice,
          exitPrice: actualExitPrice,
          riskLevel,
          validationProfit: options.validationProfit,
        }),
        decisionText,
        JSON.stringify([{ action: "close_position", symbol, side, positionUid, reason: exitReason, price: actualExitPrice }]),
        0, // 稍后更新
        0, // 稍后更新
      ],
    });
    
    logger.info(`${exitLabel}平仓${res.fullExitPending ? "部分成交，继续退出余仓" : "完成"} ${symbol}，盈亏：${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} USDT`);

    // 6. 从内存中清除记录，并清除监控缓存（避免同币种再次开仓时使用旧 ATR 数据）
    positionMonitorHistory.delete(positionUid || `${symbol}:${side}`);
    clearMonitoringCache(contract);

    return true;
  } catch (error: any) {
    logger.error(`规则退出失败 ${symbol}: ${error.message}`);
    return false;
  }
}

/**
 * Compute the local backup hard-stop trigger price.
 * When `hardPrice` matches an exchange-backed verified native `STOP_MARKET` order (within 5 bps),
 * apply a small anti-race buffer (default 15 bps) past `hardPrice` so local 10s polling does not
 * collide with the exchange's native stop on the exact same second and trigger `-2022` rejections.
 * Layered tighter soft stops (e.g. Chandelier trail / soft breakeven) and positions without a
 * verified native stop keep 0 buffer and trigger immediately.
 */
export function computeEffectiveHardStopTriggerPrice(
  side: "long" | "short",
  hardPrice: number,
  verifiedNativeStopPrice: number | undefined,
  bufferBps: number,
): { triggerPrice: number; buffered: boolean } {
  if (!Number.isFinite(hardPrice) || hardPrice <= 0) {
    return { triggerPrice: hardPrice, buffered: false };
  }
  const safeBufferBps = Number.isFinite(bufferBps) && bufferBps > 0 ? Math.min(100, bufferBps) : 0;
  const backedByMatchingNativeStop =
    safeBufferBps > 0 &&
    verifiedNativeStopPrice !== undefined &&
    Number.isFinite(verifiedNativeStopPrice) &&
    verifiedNativeStopPrice > 0 &&
    (side === "long" ? verifiedNativeStopPrice >= hardPrice : verifiedNativeStopPrice <= hardPrice) &&
    Math.abs(hardPrice - verifiedNativeStopPrice) / verifiedNativeStopPrice <= 0.0005;
  if (!backedByMatchingNativeStop) {
    return { triggerPrice: hardPrice, buffered: false };
  }
  const ratio = safeBufferBps / 10_000;
  const triggerPrice = side === "long" ? hardPrice * (1 - ratio) : hardPrice * (1 + ratio);
  return { triggerPrice, buffered: true };
}

async function coveredStopPrice(position: LogicalMonitorPosition) {
  try {
    const { symbol, side, positionUid, localRow, quantity, exchangePosition } = position;
    const env = quantEnvironment();
    if (env.account === "unconfigured" || !positionUid || !localRow?.entry_order_id || localRow.exchange !== env.exchange ||
        quantity !== Number(localRow.quantity) || Number(exchangePosition.size) !== (side === "long" ? quantity : -quantity) ||
        exchangePosition.contract !== symbol + "_USDT") return;
    const key = nativeProtectionPrefix + exchangePosition.contract + ":" + side;
    const row = (await dbClient.execute({
      sql: `SELECT value FROM system_config WHERE key=? AND NOT EXISTS (
        SELECT 1 FROM native_protection_intents
        WHERE environment=? AND contract=? AND side=? AND
          (status IN ('submitted','identified') OR (status='closed' AND order_id=json_extract(system_config.value,'$.id')))
      )`,
      args: [key, env.id, exchangePosition.contract, side],
    })).rows[0];
    if (row && env.id === quantEnvironment().id) return verifiedNativeStopPrice(key, row.value, {
      environment: env.id, symbol, side, positionUid, entryId: localRow.entry_order_id, quantity,
    });
  } catch { /* Unavailable evidence must never delay a local exit. */ }
}

/**
 * 检查所有持仓的止损条件
 */
export async function runStopLossCheck(positionsSnapshot?: any[], options: TradeActionMonitorOptions = {}): Promise<TradeActionIntent[]> {
  const tradeActionIntents: TradeActionIntent[] = [];
  if (!isRunning) {
    return tradeActionIntents;
  }
  
  try {
    const exchangeClient = createExchangeClient();
    const strategy = getTradingStrategy();
    const paramsBase = getStrategyParams(strategy);
    
    // 1. 获取所有持仓（过滤美股永续独立台账持仓，禁止加密监控器越权操作）
    const gatePositions = positionsSnapshot ?? await exchangeClient.getPositions();
    const rawActivePositions = gatePositions.filter((p: any) => Math.abs(Number.parseFloat(p.size || "0")) > 0);
    const activePositions = await filterOutTokenizedStockExchangePositions(dbClient, quantEnvironment().id, rawActivePositions);
    
    if (activePositions.length === 0) {
      // 清空内存记录
      positionMonitorHistory.clear();
  pendingStopLoss.clear();
  pendingStopLossTiming.clear();
      pendingStopLoss.clear();
      pendingStopLossTiming.clear();
      return tradeActionIntents;
    }
    
    const now = Date.now();
    const nativeStopRaceBufferBps = await getRuntimeNumber(
      "STOP_LOSS_NATIVE_RACE_BUFFER_BPS",
      Number(process.env.STOP_LOSS_NATIVE_RACE_BUFFER_BPS ?? 15),
    );

    // 2. 从数据库获取持仓信息（获取开仓时间、峰值盈利、保本线重锚标记）
    const dbResult = await dbClient.execute(`
      SELECT id, position_uid, exchange, entry_order_id, symbol, side, quantity, entry_price, current_price, leverage,
             opened_at, peak_pnl_percent, stop_loss, profit_target,
             breakeven_reanchor_flag, risk_profile, time_horizon, intent_note, opened_strategy, partial_close_percentage, source
      FROM positions
      WHERE ABS(CAST(quantity AS REAL)) > 0
    `);
    const logicalPositions = composeLogicalMonitorPositions(activePositions, dbResult.rows as any[]);
    const pureRangeExitEnabled =
      (await getRuntimeString("QUANT_RANGE_PURE_EXIT_ENABLED", process.env.QUANT_RANGE_PURE_EXIT_ENABLED || "true")).trim().toLowerCase() === "true";
    const validationChecks: Array<{ position: (typeof logicalPositions)[number]; expiresAt: number;
      close: typeof executeStopLossClose; hardPnl: number; threshold: number }> = [];

    // Duplicate snapshot rows must not submit two exits. A later poll may still need to close a remainder.
    const triggeredStops = new Set<string>();
    // 3. 检查每个持仓
    for (const logicalPosition of logicalPositions) {
      if (!logicalPosition.localRow || isExternalObserveOnlyPosition(logicalPosition.localRow)) {
        continue;
      }
      const { symbol, side, quantity, entryPrice, currentPrice, leverage, positionUid } = logicalPosition;
      const key = logicalPosition.historyKey;
      const actionKey = logicalPosition.key;
      if (triggeredStops.has(actionKey)) continue;
      const riskProfile = normalizePositionRiskProfile(logicalPosition.riskProfile);
      if (riskProfile === "scalp" && !positionUid) {
        logger.warn(`${symbol} 短线逻辑仓缺少 positionUid，按 scalp_live_risk_position_uid_missing 跳过，禁止 symbol 级回退`);
        continue;
      }
      const effectiveParamsForPosition = await getEffectiveProtectionParams(applyPositionProfileToParams(paramsBase, riskProfile), symbol);
      observeRiskConfiguration(dbClient, { monitor: "stop_loss", params: effectiveParamsForPosition, position: logicalPosition,
        observedAt: now, currentPrice, intentNote: logicalPosition.localRow?.intent_note }, symbol);
      let cycleExitRisk;
      try { cycleExitRisk = logicalPosition.localRow ? await readPositionCycleExitRisk(dbClient, logicalPosition.localRow) : undefined; }
      catch (error) {
        await latchAccountHalt(dbClient, `candidate_exit_policy:${symbol}:${String(error)}`, true);
        logger.error("候选冻结退出约束核验失败，进入账户保护", error);
        continue;
      }
      const profileExtremeStopLoss = Math.max(cycleExitRisk?.extremeRoiPercent ?? -Infinity, getPositionExtremeStopLossPercent(
        riskProfile,
        RISK_PARAMS.EXTREME_STOP_LOSS_PERCENT,
      ));
      const closeWithRiskObservation: typeof executeStopLossClose = (...args) => {
        const supplied = args[8] ?? {};
        args[8] = { ...supplied, riskObservation: supplied.riskObservation ?? captureRiskDecisionObservation({
          monitor: "stop_loss", params: effectiveParamsForPosition, position: logicalPosition,
          observedAt: now, currentPrice, intentNote: logicalPosition.localRow?.intent_note,
          state: { profileExtremeRoiPercent: profileExtremeStopLoss, pnlRoiPercent: args[5] },
        }) };
        return executeStopLossClose(...args);
      };
      
      // 验证数据有效性
      if (entryPrice === 0 || currentPrice === 0 || leverage === 0) {
        logger.warn(`${symbol} 数据无效，跳过止损检查`);
        continue;
      }
      
      const hardPnl = calculatePnlPercent(entryPrice, currentPrice, side, leverage);
      let quantExpiresAt: number | undefined;
      if (isMultiQuantPosition(logicalPosition.localRow?.intent_note)) {
        try {
          const policy = readQuantExitPolicy(logicalPosition.localRow?.intent_note);
          if (policy) {
            if (policy.side !== side || !(logicalPosition.openedAtMs > 0)) throw new Error("量化仓位方向或开仓时间与冻结规则不一致");
            quantExpiresAt = logicalPosition.openedAtMs + policy.maxHoldingHours * 3600000;
            const exit = quantExitAtPrice(policy, currentPrice, now, quantExpiresAt);
            if (exit) {
              tradeActionIntents.push(createTradeActionIntent({ cycleId: options.cycleId, symbol, side, positionUid,
                actionKind: "force_close", source: "stop_loss", reasonCode: `quant_${exit.reason}`, percentage: 100, force: true,
                message: `量化冻结退出规则：${exit.reason}`, metadata: { exitPolicy: policy, currentPrice } }));
              await closeWithRiskObservation(symbol, side, quantity, currentPrice, leverage, hardPnl, profileExtremeStopLoss,
                "量化冻结退出", { exitReason: exit.reason, triggerType: "price", triggerPrice: currentPrice,
                  triggerConditionText: `冻结规则 ${exit.reason}，版本 ${policy.protocol}` }, positionUid);
              continue;
            }
          }
        } catch (error) {
          await latchAccountHalt(dbClient, `quant_exit_policy:${symbol}:${String(error)}`, true);
          logger.error("量化退出规则异常，进入账户清仓保护", error);
        }
      }
      const hardPrice = Number(logicalPosition.stopLoss);
      const softPrice = readSoftStopLoss(logicalPosition.localRow.intent_note);
      const crossed = (price: number) => Number.isFinite(price) && price > 0 &&
        (side === "long" ? currentPrice <= price : currentPrice >= price);
      const hitSoft = softPrice !== null && crossed(softPrice);
      const nativePrice = !hitSoft && crossed(hardPrice) && nativeStopRaceBufferBps > 0
        ? await coveredStopPrice(logicalPosition) : undefined;
      const hardTrigger = computeEffectiveHardStopTriggerPrice(side, hardPrice, nativePrice, nativeStopRaceBufferBps);
      const triggerPrice = hitSoft ? softPrice : hardTrigger.triggerPrice;
      const hitPrice = hitSoft || crossed(hardTrigger.triggerPrice);
      // 隐患 1 修复：若用户在仪表盘经高危确认手动放宽了止损价（manualProtection.stopLoss），本地硬止损以人工止损价为准，
      // 仅保留绝对防穿仓底线（-25%），不再被旧周期的 profileExtremeStopLoss（如 -7%）抢先强平。
      let hasManualStop = false;
      let hasManualTakeProfit = false;
      try {
        const rawNote = logicalPosition.localRow?.intent_note;
        const parsedNote = rawNote ? (typeof rawNote === "string" ? JSON.parse(rawNote) : rawNote) : null;
        const mp = parsedNote?.manualProtection;
        if (mp && (mp.source === "dashboard_manual" || mp.source === "dashboard_manual_open" || mp.source === "exchange_manual")) {
          if (Number(mp.stopLoss) > 0) hasManualStop = true;
          if (Number(mp.takeProfit) > 0) hasManualTakeProfit = true;
        }
      } catch {}
      const effectiveExtremeStopLoss = hasManualStop && Number.isFinite(hardPrice) && Number(hardPrice) > 0
        ? Math.max(-25, Math.min(profileExtremeStopLoss, calculatePnlPercent(entryPrice, Number(hardPrice), side, leverage) - 0.5))
        : profileExtremeStopLoss;
      if (hitPrice || hardPnl <= effectiveExtremeStopLoss) {
        triggeredStops.add(actionKey);
        const hardStopOptions: StopLossCloseOptions = hitPrice ? {
          exitReason: "stop_loss", triggerType: "price", triggerPrice,
          triggerSource: hitSoft ? "intent_note.softStopLoss" : "positions.stop_loss", thresholdDisplayText: String(triggerPrice),
          triggerConditionText: `当前价格${currentPrice}已触及${side === "long" ? "多头" : "空头"}${hitSoft ? "软" : "固定"}止损价${triggerPrice}，当前盈亏${hardPnl.toFixed(2)}%`,
        } : {
          exitReason: "risk_stop", triggerType: "percent", triggerSource: "profile_extreme_roi",
        };
        const hardThreshold = hitPrice
          ? calculatePnlPercent(entryPrice, triggerPrice, side, leverage) : effectiveExtremeStopLoss;
        tradeActionIntents.push(createTradeActionIntent({ cycleId: options.cycleId, symbol, side, positionUid,
          actionKind: "force_close", source: "stop_loss", reasonCode: "hard_stop", percentage: 100, force: true,
          message: hitSoft ? "软止损价格触发" : hitPrice ? "固定止损价格触发" : "极端亏损触发",
          metadata: { ...hardStopOptions, currentPrice, pnlPercent: hardPnl, threshold: hardThreshold } }));
        await closeWithRiskObservation(symbol, side, quantity, currentPrice, leverage, hardPnl,
          hardThreshold, hitSoft ? "软止损（无持仓等待）" : "硬止损（无持仓等待）", hardStopOptions, positionUid);
        continue;
      }
      if (quantExpiresAt && positionUid) validationChecks.push({ position: logicalPosition, expiresAt: quantExpiresAt,
        close: closeWithRiskObservation, hardPnl, threshold: profileExtremeStopLoss });
      const openedAt = logicalPosition.openedAtMs;

      const pnlPercentForHolding = calculatePnlPercent(entryPrice, currentPrice, side, leverage);
      const baseHoldingHours = quantHoldingHours(logicalPosition.localRow?.intent_note,
        getPositionMaxHoldingHours(riskProfile, RISK_PARAMS.MAX_HOLDING_HOURS));
      let policyHoldingHours = baseHoldingHours;
      try { policyHoldingHours = scalpHoldingHours(logicalPosition.localRow?.intent_note, baseHoldingHours); }
      catch (error) {
        await latchAccountHalt(dbClient, `scalp_exit_policy:${symbol}:${String(error)}`, true);
        logger.error("短线持仓期限规则异常，进入账户清仓保护", error);
      }
      const policyMaxHours = Math.min(cycleExitRisk?.maxHoldingHours ?? Infinity, policyHoldingHours);
      const manualTimeout = resolveManualTimeoutOverride(logicalPosition.localRow?.intent_note, policyMaxHours, openedAt);
      const isPausedAutoManage = isPositionAutoManagePaused(logicalPosition.localRow?.intent_note);
      const isKeltner4h = isMidTerm4hKeltnerPosition(logicalPosition.localRow?.intent_note, logicalPosition.localRow?.opened_strategy);
      const maxHoldingHours = (manualTimeout.disableAutoTimeout || isPausedAutoManage || isKeltner4h) ? Infinity : manualTimeout.effectiveMaxHoldingHours;
      if (openedAt > 0 && Number.isFinite(maxHoldingHours) && maxHoldingHours > 0) {
        const holdingHours = (now - openedAt) / 3600000;
        if (holdingHours >= maxHoldingHours) {
          const cooldownMs = getCooldownMs(effectiveParamsForPosition);
          if (inCooldown(actionKey, cooldownMs, now)) {
            continue;
          }
          tradeActionIntents.push(createTradeActionIntent({
            cycleId: options.cycleId,
            symbol,
            side,
            positionUid,
            riskProfile: logicalPosition.riskProfile,
            timeHorizon: logicalPosition.timeHorizon,
            actionKind: "force_close",
            source: "max_holding",
            percentage: 100,
            force: true,
            reasonCode: "max_holding",
            message: `持仓 ${holdingHours.toFixed(1)}h 超过 ${maxHoldingHours}h`,
            metadata: {
              holdingHours,
              maxHoldingHours,
              pnlPercent: pnlPercentForHolding,
              currentPrice,
            },
          }));
          const lock = tryAcquireSymbolActionLock(actionKey, "max-holding-profile");
          if (!lock) {
            logger.warn(`${symbol} 正在执行其他平仓操作，跳过本次档案最大持仓平仓`);
            continue;
          }
          try {
            await closeWithRiskObservation(
              symbol,
              side,
              quantity,
              currentPrice,
              leverage,
              pnlPercentForHolding,
              pnlPercentForHolding,
              `档案最大持仓(${logicalPosition.riskProfile})`,
              {
                triggerType: "percent",
                thresholdDisplayText: `${maxHoldingHours}h`,
                exitReason: "max_holding",
                triggerConditionText: `持仓 ${holdingHours.toFixed(1)}h 已超过 ${logicalPosition.riskProfile} 最大持仓 ${maxHoldingHours}h`,
              },
              positionUid,
            );
          } finally {
            releaseSymbolActionLock(lock);
            markCooldown(actionKey);
          }
          continue;
        }
      }

      // 中文注释：保本线重锚处理（仅加仓后未设人工保护时生效，严格单向收紧，绝不把一键保本/更紧止损拉回亏损区；
      // 同时尊重持仓归属矩阵，禁止越权改写 AI Portfolio / 4H / 15m 量化托管仓位）
      const breakevenFlag = logicalPosition.breakevenReanchorFlag;
      const breakevenOwnership = resolvePositionMonitorOwnership({
        pureRangeExitEnabled: false,
        openedStrategy: logicalPosition.localRow?.opened_strategy,
        intentNote: logicalPosition.localRow?.intent_note,
      });
      if (breakevenFlag === 1 && breakevenOwnership.owner !== "general") {
        try {
          await dbClient.execute({
            sql: positionUid
              ? "UPDATE positions SET breakeven_reanchor_flag = 0 WHERE position_uid = ?"
              : "UPDATE positions SET breakeven_reanchor_flag = 0 WHERE id = ?",
            args: [positionUid || logicalPosition.localRow?.id || null],
          });
        } catch {}
      } else if (breakevenFlag === 1 && paramsBase.enableCodeLevelProtection && !isPausedAutoManage) {
        // 获取策略配置，判断是否启用加仓后保本线
        const effParams = effectiveParamsForPosition;
        const runtimeBreakevenEnabled = (
          await getRuntimeString(
            "PYRAMID_ENABLE_BREAKEVEN",
            process.env.PYRAMID_ENABLE_BREAKEVEN || String((effParams as any)?.pyramidConfig?.enableBreakevenAfterAdd ?? true),
          )
        ).toLowerCase() !== "false";
        const enableBreakeven = runtimeBreakevenEnabled;
        if (enableBreakeven) {
          // 计算保本止损价：入场价 ± 可配置缓冲，避免手续费和轻微滑点触发
          const dbEntry = logicalPosition.entryPrice || entryPrice;
          const configuredBufferPct = await getRuntimeNumber(
            "PYRAMID_BREAKEVEN_BUFFER_PCT",
            Number.parseFloat(process.env.PYRAMID_BREAKEVEN_BUFFER_PCT || "0.1"),
          );
          const bufferPct = Math.max(0, Number.isFinite(configuredBufferPct) ? configuredBufferPct : 0.1);
          const buffer = dbEntry * (bufferPct / 100);
          const breakevenStopPrice = side === 'long'
            ? dbEntry - buffer  // 做多：止损价略低于入场价
            : dbEntry + buffer; // 做空：止损价略高于入场价

          // 严格单向防退化：若存在人工保护或当前止损已比 breakevenStopPrice 更紧，清除标记并跳过，禁止放宽止损
          const curStop = Number(effectiveLocalStopPrice(side, logicalPosition.stopLoss, logicalPosition.localRow?.intent_note) ?? 0);
          const alreadyTighter =
            Number.isFinite(curStop) && curStop > 0 &&
            (side === "long" ? curStop >= breakevenStopPrice : curStop <= breakevenStopPrice);
          let hasManualProt = false;
          try {
            const parsed = logicalPosition.localRow?.intent_note ? JSON.parse(String(logicalPosition.localRow.intent_note)) : null;
            hasManualProt = Boolean(parsed && typeof parsed === "object" && parsed.manualProtection && typeof parsed.manualProtection === "object");
          } catch {}

          // 只有当前盈利且确实收紧止损时才移动止损到保本线
          const pnlNow = calculatePnlPercent(entryPrice, currentPrice, side, leverage);
          if (hasManualProt || alreadyTighter) {
            try {
              await dbClient.execute({
                sql: positionUid
                  ? "UPDATE positions SET breakeven_reanchor_flag = 0 WHERE position_uid = ?"
                  : "UPDATE positions SET breakeven_reanchor_flag = 0 WHERE id = ?",
                args: [positionUid || logicalPosition.localRow?.id || null],
              });
            } catch {}
          } else if (pnlNow > 0) {
            try {
              const supportsAtomicAmend = typeof exchangeClient.amendProtectiveStop === "function";
              const hasExistingNativeStop = Number.isFinite(Number(logicalPosition.stopLoss)) && Number(logicalPosition.stopLoss) > 0;
              if (!supportsAtomicAmend && hasExistingNativeStop) {
                const softNote = writeTightenedSoftStopNote(
                  logicalPosition.localRow?.intent_note,
                  side,
                  breakevenStopPrice,
                  "pyramid_breakeven_reanchor",
                );
                await dbClient.execute({
                  sql: positionUid
                    ? "UPDATE positions SET intent_note = ?, breakeven_reanchor_flag = 0 WHERE position_uid = ?"
                    : "UPDATE positions SET intent_note = ?, breakeven_reanchor_flag = 0 WHERE id = ?",
                  args: [softNote, positionUid || logicalPosition.localRow?.id || null],
                });
                if (logicalPosition.localRow) logicalPosition.localRow.intent_note = softNote;
                logger.warn(`【保本线重锚·软硬分层】${symbol} 交易所不支持原子改价，保留原原生止损 ${logicalPosition.stopLoss}，本地软保本止损已收紧至 ${breakevenStopPrice.toFixed(4)}`);
              } else {
                await dbClient.execute({
                  sql: positionUid
                    ? "UPDATE positions SET stop_loss = ?, breakeven_reanchor_flag = 0 WHERE position_uid = ?"
                    : "UPDATE positions SET stop_loss = ?, breakeven_reanchor_flag = 0 WHERE id = ?",
                  args: [breakevenStopPrice, positionUid || logicalPosition.localRow?.id || null],
                });
                logger.warn(`【保本线重锚】${symbol} 加仓后止损价已调整至保本线: ${breakevenStopPrice.toFixed(4)} (入场价: ${dbEntry.toFixed(4)}, 缓冲: ${bufferPct.toFixed(3)}%)`);
                // 更新本地缓存以便本周期使用新止损价
                logicalPosition.stopLoss = breakevenStopPrice;
                try {
                  await ensureNativeProtection(dbClient, exchangeClient);
                } catch (nativeErr: any) {
                  logger.warn(`${symbol} 保本线重锚原生止损即时同步延迟（下轮风控将自动补同步）: ${nativeErr?.message || nativeErr}`);
                }
              }
            } catch (e: any) {
              logger.error(`${symbol} 保本线重锚失败: ${e?.message || e}`);
            }
          } else {
            // 当前亏损，暂不移动止损，但清除标记避免反复尝试
            try {
              await dbClient.execute({
                sql: positionUid
                  ? "UPDATE positions SET breakeven_reanchor_flag = 0 WHERE position_uid = ?"
                  : "UPDATE positions SET breakeven_reanchor_flag = 0 WHERE id = ?",
                args: [positionUid || logicalPosition.localRow?.id || null],
              });
              logger.info(`${symbol} 当前亏损(${pnlNow.toFixed(2)}%)，暂不执行保本线重锚，已清除标记`);
            } catch {}
          }
        } else {
          // 策略未启用保本线，清除标记
          try {
            await dbClient.execute({
              sql: positionUid
                ? "UPDATE positions SET breakeven_reanchor_flag = 0 WHERE position_uid = ?"
                : "UPDATE positions SET breakeven_reanchor_flag = 0 WHERE id = ?",
              args: [positionUid || logicalPosition.localRow?.id || null],
            });
          } catch {}
        }
      }

      // 中文注释：价位式止损/止盈优先触发（如配置存在）
      const stopPrice = logicalPosition.stopLoss;
      const tpPrice = logicalPosition.profitTarget;
      const scalpExit = evaluateScalpLiveExitTrigger({
        positionUid,
        riskProfile,
        side,
        currentPrice,
        takeProfitPrice: tpPrice,
        openedAtMs: openedAt,
        nowMs: now,
        maxHoldingHours,
      });
      let cycleTarget = false;
      let midTerm4hTarget = false;
      let manualTarget = false;
      // 实盘已挂有交易所原生 TAKE_PROFIT_MARKET 时，本地 10s 监控增加 0.15% 越过缓冲，避免同秒竞态报 -2022
      let tpBufferMult = 0;
      if (Number.isFinite(tpPrice) && Number(tpPrice) > 0) {
        try {
          const tpCfg = await dbClient.execute({
            sql: "SELECT value FROM system_config WHERE key = ?",
            args: [`safety:native_tp:${symbol}_USDT:${side}`],
          });
          if (tpCfg.rows[0]?.value) {
            const parsedTp = nativeProtectionView(`safety:native_tp:${symbol}_USDT:${side}`, tpCfg.rows[0].value, quantEnvironment().id);
            if (parsedTp?.id) tpBufferMult = 0.0015;
          }
        } catch {}
      }
      const hitTpPrice = Number.isFinite(tpPrice) && Number(tpPrice) > 0 &&
        (side === "long"
          ? currentPrice >= Number(tpPrice) * (1 + tpBufferMult)
          : currentPrice <= Number(tpPrice) * (1 - tpBufferMult));
      if (positionUid && hitTpPrice && hasManualTakeProfit) {
        manualTarget = true;
      } else if (positionUid && ["medium_term", "long_term"].includes(riskProfile) && hitTpPrice) {
        if (isMidTerm4hTrendPosition(logicalPosition.localRow?.intent_note, logicalPosition.localRow?.opened_strategy)) {
          midTerm4hTarget = true;
        } else {
          try {
            cycleTarget = !!await findPositionCycleOwner(dbClient, logicalPosition.localRow!);
            // Retain the observed target via exit queue only (avoid double-closing synchronously in the same tick).
            if (cycleTarget) {
              await requestPositionExit(dbClient, { ...logicalPosition.localRow! }, {
                source: "stop_loss_monitor", reason: "take_profit",
                metadata: { triggerType: "price", triggerPrice: tpPrice, currentPrice, riskProfile },
              });
              markCooldown(actionKey);
              continue;
            }
          } catch (error) {
            await latchAccountHalt(dbClient, `candidate_take_profit_ownership:${symbol}:${String(error)}`);
            logger.error("候选止盈归属核验失败，保留原仓等待核对", error);
            continue;
          }
        }
      }
      if ((scalpExit.triggered && scalpExit.reasonCode === "scalp_take_profit_price") || midTerm4hTarget || manualTarget) {
        const targetLabel = manualTarget ? "人工目标" : midTerm4hTarget ? "4H中长线趋势" : "短线";
        const cooldownMs = getCooldownMs(effectiveParamsForPosition);
        if (inCooldown(actionKey, cooldownMs, now)) continue;
        const takeProfitPnlPercent = calculatePnlPercent(entryPrice, currentPrice, side, leverage);
        const targetPnlPercent = calculatePnlPercent(entryPrice, tpPrice as number, side, leverage);
        tradeActionIntents.push(createTradeActionIntent({
          cycleId: options.cycleId,
          symbol,
          side,
          positionUid,
          riskProfile: logicalPosition.riskProfile,
          timeHorizon: logicalPosition.timeHorizon,
          actionKind: "force_close",
          source: "take_profit_price",
          percentage: 100,
          force: true,
          reasonCode: manualTarget ? "manual_take_profit_price" : midTerm4hTarget ? "midterm_4h_take_profit_price" : "scalp_take_profit_price",
          message: `${targetLabel}价格触发止盈 ${String(tpPrice)}`,
          metadata: {
            currentPrice,
            takeProfitPrice: tpPrice,
            pnlPercent: takeProfitPnlPercent,
            targetPnlPercent,
          },
        }));
        const lock = tryAcquireSymbolActionLock(actionKey, "take-profit-price");
        if (!lock) {
          logger.warn(`${symbol} 正在执行其他平仓操作，跳过本次价位止盈`);
          continue;
        }
        try {
          await closeWithRiskObservation(
            symbol,
            side,
            quantity,
            currentPrice,
            leverage,
            takeProfitPnlPercent,
            targetPnlPercent,
            `${targetLabel}价位止盈(${String(tpPrice)})`,
            {
              triggerType: "price",
              triggerPrice: tpPrice as number,
              exitReason: "take_profit",
              thresholdDisplayText: `${String(tpPrice)} (约${targetPnlPercent.toFixed(2)}%)`,
              triggerConditionText: `当前价格${currentPrice.toFixed(4)}已触及${targetLabel}价位止盈${String(tpPrice)}`,
            },
            positionUid,
          );
        } finally {
          releaseSymbolActionLock(lock);
          markCooldown(actionKey);
        }
        continue;
      }
      if (!isPausedAutoManage && riskProfile === "scalp" && openedAt > 0 && !(String(logicalPosition.localRow?.opened_strategy || "").startsWith("multi_quant:") && isMultiQuantPosition(logicalPosition.localRow?.intent_note))) {
        try {
          const contract = `${symbol}_USDT`;
          const candles15m = sharedMarketDataCache.getCachedCandles(
            contract,
            "15m",
            4,
            exchangeClient,
          );
          if (!candles15m) {
            void sharedMarketDataCache
              .getCandles(contract, "15m", 4, exchangeClient)
              .catch((error: unknown) => {
                logger.warn(`${symbol} 短线15m K线预热失败: ${error instanceof Error ? error.message : String(error)}`);
              });
          } else {
            const fifteenMinuteContext = buildScalpFifteenMinuteExitContext(
              candles15m,
              now,
            );
            const fifteenMinuteExit = evaluateScalpFifteenMinuteExitTrigger({
              side,
              openedAtMs: openedAt,
              nowMs: now,
              context: fifteenMinuteContext,
            });
            if (fifteenMinuteExit.triggered) {
              const priceChange15m = fifteenMinuteContext?.priceChangePct ?? 0;
              const cooldownMs = getCooldownMs(effectiveParamsForPosition);
              if (inCooldown(actionKey, cooldownMs, now)) continue;
              const reversalPnlPercent = calculatePnlPercent(
                entryPrice,
                currentPrice,
                side,
                leverage,
              );
              tradeActionIntents.push(createTradeActionIntent({
                cycleId: options.cycleId,
                symbol,
                side,
                positionUid,
                riskProfile: logicalPosition.riskProfile,
                timeHorizon: logicalPosition.timeHorizon,
                actionKind: "force_close",
                source: "scalp_15m_reversal",
                percentage: 100,
                force: true,
                reasonCode: "scalp_15m_reversal",
                message: "短线持仓在15m收盘后出现反向结构",
                metadata: {
                  currentPrice,
                  pnlPercent: reversalPnlPercent,
                  priceChange15m,
                  closedAtMs: fifteenMinuteContext?.closedAtMs,
                },
              }));
              const lock = tryAcquireSymbolActionLock(actionKey, "scalp-15m-reversal");
              if (!lock) {
                logger.warn(`${symbol} 正在执行其他平仓操作，跳过本次短线15m反转退出`);
                continue;
              }
              try {
                await closeWithRiskObservation(
                  symbol,
                  side,
                  quantity,
                  currentPrice,
                  leverage,
                  reversalPnlPercent,
                  reversalPnlPercent,
                  "短线15m反转",
                  {
                    triggerType: "price",
                    triggerPrice: currentPrice,
                    thresholdDisplayText: `${priceChange15m.toFixed(3)}%`,
                    exitReason: "scalp_15m_reversal",
                    triggerConditionText: `持仓至少观察一根15m K线后，收盘方向反转${priceChange15m.toFixed(3)}%`,
                  },
                  positionUid,
                );
              } finally {
                releaseSymbolActionLock(lock);
                markCooldown(actionKey);
              }
              continue;
            }
          }
        } catch (error: unknown) {
          logger.warn(`${symbol} 短线15m退出检查失败: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      // 固定退出、持仓到期和 scalp 结构退出不受软止损开关/等待时间影响；人工暂停托管仓位跳过软 ROI 止损。
      if (isPausedAutoManage) {
        pendingStopLoss.delete(key);
        pendingStopLossTiming.delete(key);
        continue;
      }
      const stopOwnership = resolvePositionMonitorOwnership({
        pureRangeExitEnabled,
        intentNote: logicalPosition.localRow?.intent_note,
        openedStrategy: logicalPosition.localRow?.opened_strategy,
      });
      const hasExplicitStopPrice = Number.isFinite(stopPrice as number) && (stopPrice as number) > 0;
      if (!stopOwnership.allowGeneralSoftStopLoss && hasExplicitStopPrice) {
        pendingStopLoss.delete(key);
        pendingStopLossTiming.delete(key);
        logger.debug(`${symbol} 持仓归属 ${stopOwnership.owner} 且已设显式止损价 ${String(stopPrice)}，跳过通用软ROI止损（保留硬价位止损与极端止损底线）`);
        continue;
      }
      if (!paramsBase.enableCodeLevelProtection) { pendingStopLoss.delete(key); pendingStopLossTiming.delete(key); continue; }
      const minHoldMs = getMinHoldMs(effectiveParamsForPosition, "stopLoss");
      if (openedAt > 0 && now - openedAt < minHoldMs) { pendingStopLoss.delete(key); pendingStopLossTiming.delete(key); continue; }

      // 计算盈亏百分比（考虑杠杆）
      const pnlPercent = pnlPercentForHolding;
      
      // 获取或初始化监控历史记录
      let history = positionMonitorHistory.get(key);
      if (!history) {
        history = {
          lastCheckTime: now,
          checkCount: 0,
        };
        positionMonitorHistory.set(key, history);
        logger.info(`${symbol} 开始监控止损，当前盈亏: ${pnlPercent.toFixed(2)}%`);
      }
      
      // 增加检查次数
      history.checkCount++;
      history.lastCheckTime = now;
      
      // 3. 检查止损条件
      // 根据杠杆倍数确定止损阈值
      const thresholdInfo = getPositionStopLossThreshold(riskProfile, leverage, effectiveParamsForPosition.stopLoss);
      
      // 计算波动率因子（根据ATR百分比）
      const contract = `${symbol}_USDT`;
      let atrPercent = 0;
      let volatilityFactor = 1;
      const effectiveParams = effectiveParamsForPosition;
      try {
        const v = await computeVolatility(exchangeClient, contract, effectiveParams, "stopLoss");
        atrPercent = v.atrPercent;
        volatilityFactor = v.factor;
      } catch (vfErr: any) {
        logger.warn(`${symbol} 计算止损波动率因子失败: ${vfErr.message}`);
      }
      const minProfitFloor = await getRuntimeNumber('MIN_PROFIT_FLOOR_PERCENT', 3);
      const peakSeen = logicalPosition.peakPnlPercent;
      const awareFloorCfg = await getRuntimeNumber('STOPLOSS_PROFIT_AWARE_FLOOR_PERCENT', -0.8);
      const protection = riskProfile === "medium_term" || riskProfile === "long_term" ? {
        profile: riskProfile, atrPercent, leverage,
        minBufferPricePercent: await getRuntimeNumber(riskProfile === "long_term" ? "STOPLOSS_LONG_PROFIT_MIN_BUFFER_PRICE_PERCENT" : "STOPLOSS_MEDIUM_PROFIT_MIN_BUFFER_PRICE_PERCENT", riskProfile === "long_term" ? 2 : 1.5),
        atrMultiple: await getRuntimeNumber(riskProfile === "long_term" ? "STOPLOSS_LONG_PROFIT_ATR_MULTIPLE" : "STOPLOSS_MEDIUM_PROFIT_ATR_MULTIPLE", riskProfile === "long_term" ? 2 : 1.5),
        minAgeMs: Math.max(0, await getRuntimeNumber(riskProfile === "long_term" ? "STOPLOSS_LONG_PROFIT_MIN_AGE_MS" : "STOPLOSS_MEDIUM_PROFIT_MIN_AGE_MS", riskProfile === "long_term" ? 14400000 : 3600000)),
      } : undefined;
      const confirmationWindowMs = await getRuntimeNumber("STOPLOSS_CONFIRMATION_WINDOW_MS", 60000);
      const needChecks = Math.max(1, Math.ceil(await getRuntimeNumber("STOPLOSS_CONFIRMATION_CHECKS", 2)));
      const basis = JSON.stringify([openedAt, entryPrice, leverage, riskProfile, thresholdInfo.threshold, awareFloorCfg, minProfitFloor, needChecks, confirmationWindowMs, minHoldMs, effectiveParams.monitoringConfig?.timeDecay, protection?.atrMultiple, protection?.minAgeMs, protection?.minBufferPricePercent]);
      const { profitAwareActive, activation, buffer, adjustedByVol, timeDecayFactor, profitAwareFloor, adjustedThreshold, actualDecay, holdingHours } = calculateSoftStopThreshold({
        protection, baseThreshold: thresholdInfo.threshold, volatilityFactor, openedAt, now, pnlPercent,
        timeDecay: effectiveParams.monitoringConfig?.timeDecay, peakPnlPercent: peakSeen,
        minProfitFloor, profitAwareFloor: awareFloorCfg, extremeStopLoss: profileExtremeStopLoss,
      });
      if (actualDecay > 0.05)
        logger.debug(`${symbol} 时间衰减生效: 持仓${holdingHours.toFixed(1)}h, 衰减因子=${timeDecayFactor.toFixed(3)}`);

      // 检查是否触发止损（亏损达到或超过止损线）
      if (pnlPercent <= adjustedThreshold) {
        const confirmation = nextTimedStopConfirmation(pendingStopLoss.get(key), true, now, confirmationWindowMs, basis)!;
        pendingStopLoss.set(key, confirmation);
        const cur = confirmation.count;
        const confirmationTiming = { firstConfirmationAt: confirmation.firstAt, lastConfirmationAt: confirmation.lastAt, lastRecoveryAt: null };
        pendingStopLossTiming.set(key, confirmationTiming);
        if (cur < needChecks) {
          logger.info(`${symbol} 止损确认中 (${cur}/${needChecks})：当前亏损${pnlPercent.toFixed(2)}%，止损线${adjustedThreshold.toFixed(2)}%`);
          continue;
        }
        pendingStopLoss.delete(key);
        pendingStopLossTiming.delete(key);
        logger.warn(`${symbol} 触发止损条件:`);
        logger.warn(`  风险等级: ${thresholdInfo.level} - ${thresholdInfo.description}`);
        logger.warn(`  杠杆倍数: ${leverage}x`);
        logger.warn(`  当前亏损: ${pnlPercent.toFixed(2)}%`);
        logger.warn(`  止损线: ${adjustedThreshold.toFixed(2)}% (ATR ${atrPercent.toFixed(2)}%)`);
        
        // 互斥执行：同一symbol在执行中则跳过，防止并发下单
        const lock = tryAcquireSymbolActionLock(actionKey, "stop-loss");
        if (!lock) {
          logger.warn(`${symbol} 正在执行其他平仓操作，跳过本次止损`);
          continue;
        }
        // 冷却保护：避免短时间内重复触发
        const cooldownMs = getCooldownMs(effectiveParamsForPosition);
        if (inCooldown(actionKey, cooldownMs, now)) {
          const lastTs = actionCooldownTimestamps.get(actionKey) || 0;
          logger.info(`${symbol} 冷却保护：${Math.floor(now - lastTs)}ms，跳过本次止损`);
          releaseSymbolActionLock(lock);
          continue;
        }
        tradeActionIntents.push(createTradeActionIntent({
          cycleId: options.cycleId,
          symbol,
          side,
          positionUid,
          riskProfile: logicalPosition.riskProfile,
          timeHorizon: logicalPosition.timeHorizon,
          actionKind: "force_close",
          source: "stop_loss",
          percentage: 100,
          force: true,
          reasonCode: "stop_loss",
          message: `亏损 ${pnlPercent.toFixed(2)}% 触发止损线 ${adjustedThreshold.toFixed(2)}%`,
          metadata: {
            pnlPercent,
            adjustedThreshold,
            atrPercent,
            volatilityFactor,
          },
        }));

        // 执行止损平仓
        let success = false;
        try {
          const timeDecayLabel = timeDecayFactor < 1 ? ` | 时间衰减:${timeDecayFactor.toFixed(2)}` : "";
          const riskLabel = `${thresholdInfo.level} | 基础止损:${thresholdInfo.threshold}% | ATR因子:${Number.isFinite(volatilityFactor)?volatilityFactor.toFixed(2):"-"} → 调整:${adjustedByVol.toFixed(2)}%${timeDecayLabel} | 盈利保护:${profitAwareActive ? profitAwareFloor.toFixed(2) + "%" : "未激活"} | 最终:${adjustedThreshold.toFixed(2)}%`;
          success = await closeWithRiskObservation(
            symbol,
            side,
            quantity,
            currentPrice,
            leverage,
            pnlPercent,
            adjustedThreshold,
            riskLabel,
            { riskObservation: captureRiskDecisionObservation({ monitor: "stop_loss", params: effectiveParamsForPosition,
              position: logicalPosition, observedAt: now, currentPrice, intentNote: logicalPosition.localRow?.intent_note,
              confirmationMode: "consecutive_with_ttl", state: {
                baseThresholdRoiPercent: thresholdInfo.threshold, adjustedThresholdRoiPercent: adjustedThreshold,
                atrPercent, volatilityFactor, timeDecayFactor, profitAwareFloorRoiPercent: profitAwareFloor,
                profileExtremeRoiPercent: profileExtremeStopLoss, minHoldMs, cooldownMs,
                confirmationCount: cur, requiredConfirmationCount: needChecks, ...confirmationTiming,
                confirmationWindowMs, profitAwareActive: Number(profitAwareActive), profitActivationRoiPercent: activation, profitBufferRoiPercent: buffer,
                peakPnlRoiPercent: peakSeen, pnlRoiPercent: pnlPercent,
              } }) },
            positionUid
          );
        } finally {
          releaseSymbolActionLock(lock);
          markCooldown(actionKey);
        }
        
        if (success) {
          logger.info(`${symbol} 止损平仓成功`);
        }
      } else {
        // Recovery breaks the consecutive confirmation sequence.
        pendingStopLoss.delete(key);
        pendingStopLossTiming.delete(key);
        // 每10次检查输出一次调试日志
        const statusLogEvery = Math.max(1, Math.floor(await getRuntimeNumber("STOPLOSS_STATUS_LOG_EVERY", 10)));
        if (pnlPercent < 0 && history.checkCount % statusLogEvery === 0) {
          logger.info(`${symbol} 止损监控中: ${leverage}x杠杆, 当前${pnlPercent.toFixed(2)}%, 止损线${adjustedThreshold.toFixed(2)}% (基础${thresholdInfo.threshold.toFixed(2)}%, ATR ${atrPercent.toFixed(2)}%)`);
        } else if (history.checkCount % 10 === 0) {
          logger.debug(`${symbol} ${thresholdInfo.level} 监控中: ${leverage}x杠杆, 当前${pnlPercent.toFixed(2)}%, 止损线${adjustedThreshold.toFixed(2)}% (ATR ${atrPercent.toFixed(2)}%)`);
        }
      }
    }
    
    // Run optional quote reads after the mandatory protection checks for every position.
    const profitable = await Promise.all(validationChecks.filter(({ position }) =>
      !tradeActionIntents.some(intent => intent.positionUid === position.positionUid)).map(async candidate => {
      const { symbol, side, positionUid } = candidate.position;
      let reported = false;
      const report = (reason: string, metrics?: Record<string, number>) => {
        reported = true;
        logger.info({ event: "validation_profit_check", positionUid, symbol, side, reason, ...metrics }, "验证单净利巡检");
      };
      try {
        return { ...candidate, report,
          profit: await readValidationProfitExit(dbClient, exchangeClient, candidate.position, candidate.expiresAt, report) };
      } catch (error) {
        if (!reported) report("check_failed");
        logger.debug(`${symbol} 验证单净利暂不可核验：${String(error)}`);
        return { ...candidate, report, profit: undefined };
      }
    }));
    for (const { position, expiresAt, close, profit, hardPnl, threshold, report } of profitable) {
      if (!profit) continue;
      if (Date.now() >= expiresAt || Date.now() - profit.observedAt >= VALIDATION_QUOTE_MAX_AGE_MS) {
        report("expired_before_close", { quoteAgeMs: Date.now() - profit.observedAt });
        continue;
      }
      const { symbol, side, quantity, currentPrice, leverage, positionUid } = position;
      const positionBasis = capturePositionExitBasis(position);
      if (!positionBasis) {
        report("missing_position_basis");
        continue;
      }
      tradeActionIntents.push(createTradeActionIntent({ cycleId: options.cycleId, symbol, side, positionUid,
        actionKind: "force_close", source: "stop_loss", reasonCode: VALIDATION_PROFIT_EXIT_REASON, percentage: 100, force: true,
        message: "验证单预估净利达标", metadata: { validationProfit: profit } }));
      report("close_attempt");
      await close(symbol, side, quantity, currentPrice, leverage, hardPnl, threshold, "验证单净利退出", {
        exitReason: VALIDATION_PROFIT_EXIT_REASON, triggerType: "price", triggerPrice: profit.executionPrice,
        triggerConditionText: `全量盘口预估净利 ${profit.netProfit.toFixed(4)} USDT（${profit.netBps.toFixed(2)} 基点）`,
        thresholdDisplayText: "扣除费用后净利超过 10 基点", triggerSource: profit.quoteSource, positionBasis,
        validationProfit: profit, validationExpiresAt: expiresAt,
      }, positionUid);
    }

    // 4. 清理已平仓的记录
    const activeKeys = new Set(logicalPositions.map((position) => position.historyKey));
    for (const stopKey of pendingStopLoss.keys()) if (!activeKeys.has(stopKey)) pendingStopLoss.delete(stopKey);
    for (const timingKey of pendingStopLossTiming.keys()) if (!activeKeys.has(timingKey)) pendingStopLossTiming.delete(timingKey);
    
    for (const key of positionMonitorHistory.keys()) {
      if (!activeKeys.has(key)) {
        positionMonitorHistory.delete(key);
        logger.debug(`清理已平仓的记录: ${key}`);
      }
    }
    
  } catch (error: any) {
    logger.error(`止损检查失败: ${error.message}`);
  }
  return tradeActionIntents;
}

/**
 * 启动止损监控（仅限波段策略）
 */
export function startStopLossMonitor() {
  const strategy = getTradingStrategy();
  const params = getStrategyParams(strategy);

  if (isRunning) {
    logger.warn("止损监控已在运行中");
    return;
  }
  
  const config = getStopLossConfig();
  if (!config) {
    logger.error(`策略 [${params.name}] 的止损配置缺失`);
    return;
  }
  
  isRunning = true;
  logger.info(`启动止损监控（自动止损系统 - ${params.name}策略）`);
  logger.info(`  当前策略: ${strategy} (${params.name})`);
  logger.info("  检查间隔: 10秒");
  logger.info(`  低风险: ${config.lowRisk.description}`);
  logger.info(`  中风险: ${config.mediumRisk.description}`);
  logger.info(`  高风险: ${config.highRisk.description}`);
  if (process.env.RISK_COORDINATOR_MODE === "true") {
    return;
  }
  // 立即执行一次
  runStopLossCheck();
  
  // 每10秒执行一次
  monitorInterval = setInterval(() => {
    runStopLossCheck();
  }, 10 * 1000);
}

/**
 * 停止止损监控
 */
export function stopStopLossMonitor() {
  if (!isRunning) {
    logger.warn("止损监控未在运行");
    return;
  }
  
  isRunning = false;
  
  if (monitorInterval) {
    clearInterval(monitorInterval);
    monitorInterval = null;
  }
  
  positionMonitorHistory.clear();
  pendingStopLoss.clear();
  pendingStopLossTiming.clear();
  logger.info("止损监控已停止");
}


