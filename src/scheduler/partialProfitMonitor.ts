import { checkPartialProfit, nextSameBasisConfirmation, FIRST_PARTIAL_MIN_PROFIT_USDT } from "../quant/exitRuleMath";
import { observeRiskConfiguration } from "../quant/riskConfigRecorder";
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
 * 分批止盈监控器 - 每10秒执行一次
 * 
 * 功能说明：
 * - 根据策略的 partialTakeProfit 配置自动执行分批平仓
 * - 通过 enableCodeLevelProtection 控制是否启用
 * - 跟踪 partial_close_percentage 防止重复触发
 * 
 * 策略适用范围：
 * - enableCodeLevelProtection = false: 禁用，由 AI 主动决策
 * - enableCodeLevelProtection = true: 启用，代码自动执行
 * 
 * 分批止盈规则（示例 - rebate-farming 策略）：
 * - Stage 1: 盈利达到 3% 时，平仓 70%
 * - Stage 2: 盈利达到 6% 时，平仓剩余 30%（累计 100%）
 * - Stage 3: 盈利达到 10% 时，全部平仓（兜底）
 * 
 * 重要说明：
 * - 每个持仓独立跟踪已平仓比例
 * - 防止重复触发：已平仓比例 >= closePercent 时不再触发
 * - 数据存储：positions.partial_close_percentage
 */

import { createLogger } from "../utils/loggerUtils";
import { isExternalObserveOnlyPosition } from "../services/externalPositionPolicy";
import { resolveManualTimeoutOverride } from "../services/manualPositionOpsService";
import { createClient } from "../database/runtimeClient";
import { createExchangeClient } from "../services/exchangeClient";
import {
	markPositionExitReviewExecuted,
	reviewPositionExitBeforeExecution,
} from "../services/positionExitReviewService";
import { computeVolatility, getCachedCandles, getCooldownMs, getMinHoldMs, inCooldown, markCooldown, actionCooldownTimestamps, clearMonitoringCache, tryAcquireSymbolActionLock, releaseSymbolActionLock } from "../utils/monitoring";
import { getChinaTimeISO } from "../utils/timeUtils";
import { getQuantoMultiplier } from "../utils/contractUtils";
import { getTradingStrategy, getStrategyParams } from "../agents/tradingAgent";
import { getEffectiveProtectionParams } from "../services/riskConfigService";
import { captureRiskDecisionObservation, type RiskDecisionObservation } from "../quant/riskObservation";
import { closePositionTool } from "../tools/trading/tradeExecution";
import { tradeExitContext, capturePositionExitBasis, type PositionExitBasis } from "../quant/exitContext";
import { composeLogicalMonitorPositions } from "../utils/logicalPositionMonitorUtils";
import { applyPositionProfileToParams, normalizePositionRiskProfile } from "../utils/positionProfiles";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";
import { isPositionAutoManagePaused, resolvePositionMonitorOwnership } from "../quant/executionContext";
import { createTradeActionIntent, type TradeActionIntent, type TradeActionMonitorOptions } from "../utils/tradeActionArbiter";
import {
  applyRangeAdaptiveExitParams,
  computeHourlyAdxFromCandles,
  computePostTp1BreakevenStop,
  evaluateMidTerm4hPartialTpPlan,
  isMultiQuantManagedPosition,
  isRangeAdaptiveEligiblePosition,
  readRangeAdaptiveExitConfig,
} from "../quant/rangeAdaptiveExit";
import { ensureNativeProtection } from "../services/nativeProtection";
import { filterOutTokenizedStockExchangePositions } from "../services/tokenizedStockOrderOwnership";
import { calculatePnlPercent } from "../utils/indicators";
import { quantEnvironment } from "../quant/environment";

const logger = createLogger({
  name: "partial-profit-monitor",
  level: "info",
});

const dbClient = createClient({
  url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

function normalizeSymbolKey(symbol: unknown): string {
  return String(symbol || "")
    .toUpperCase()
    .replace(/[-_]?USDT(?:[-_]?SWAP)?$/i, "")
    .replace(/[-_]?SWAP$/i, "");
}

/**
 * 检查是否应该触发分批止盈
 * 返回需要平仓的百分比，如果不需要平仓则返回 null
 */
/**
 * 执行分批止盈平仓
 */
async function executePartialClose(
  symbol: string,
  side: string,
  totalQuantity: number,
  currentPrice: number,
  pnlPercent: number,
  closePercent: number,
  totalClosedPercent: number,
  stage: string,
  alreadyClosedPercent: number,
  positionUid?: string,
  positionBasis?: PositionExitBasis,
  riskObservation?: RiskDecisionObservation
): Promise<boolean> {
  const contract = `${symbol}_USDT`;
  let executionSucceeded = false;
  const recordFailure = async (result: { reasonCode?: string; message?: string; error?: string; holdingMinutes?: number; minHoldingMinutes?: number }) => {
    try {
      await dbClient.execute({
        sql: "INSERT INTO agent_decisions(timestamp,iteration,market_analysis,decision,actions_taken,account_value,positions_count) VALUES(?,0,?,?,?,0,0)",
        args: [getChinaTimeISO(), JSON.stringify({ trigger: "partial_profit", status: "failed", symbol, side, positionUid,
          stage, closePercent, totalClosedPercent, alreadyClosedPercent, pnlPercent, currentPrice, ...result }),
          `分批止盈执行未成功 ${symbol} ${stage}：${result.message || result.error || result.reasonCode || "未知错误"}`,
          JSON.stringify([{ action: "partial_close", status: "failed", symbol, side, positionUid, percentage: closePercent, ...result }])],
      });
    } catch (error) { logger.error("分批止盈失败结果审计写入失败", error); }
  };
  
  try {
    // Review, action intent and execution all use the same percentage of current remaining quantity.
    // Never round a reviewed reduction up to the tool's 1% minimum.
    const remainingClosePercent = closePercent;
    if (!Number.isFinite(remainingClosePercent) || remainingClosePercent < 1 || remainingClosePercent > 100) {
      logger.warn(`${symbol} 分批止盈计算出的剩余仓位平仓比例无效，跳过平仓`);
      return false;
    }

    logger.warn(`【触发分批止盈 ${stage}】${symbol} ${side}`);
    logger.warn(`  当前盈利: ${pnlPercent.toFixed(2)}%`);
    logger.warn(`  平仓比例: 当前剩余仓位${remainingClosePercent.toFixed(2)}%（目标累计增量${(totalClosedPercent - alreadyClosedPercent).toFixed(2)}%）`);
    logger.warn(`  当前剩余仓位: ${totalQuantity} 张`);
    logger.warn(`  累计平仓目标: ${totalClosedPercent}%`);

    const res: any = await tradeExitContext.run({ source: "partial_profit_monitor", reason: "partial_profit", positionBasis, riskObservation,
      metadata: { stage, totalClosedPercent, alreadyClosedPercent, percentageBasis: "remaining_position", closePercent } }, () => closePositionTool.execute!({
      symbol,
      side: side === "short" ? "short" : "long",
      positionUid,
      percentage: remainingClosePercent,
      force: false,
    }));
    if (!res?.success) {
      logger.warn(`${symbol} 分批止盈平仓未成功: ${res?.message || res?.error || "未知错误"}`);
      await recordFailure({ reasonCode: res?.reasonCode, message: res?.message, error: res?.error,
        holdingMinutes: res?.holdingMinutes, minHoldingMinutes: res?.minHoldingMinutes });
      return false;
    }

    executionSucceeded = true;
    const actualQuantity = Number(res.closedSize || 0);
    const actualExitPrice = Number(res.exitPrice || currentPrice);
    const pnl = Number(res.pnl || 0);
    const totalFee = Number(res.fee || 0);
    const newClosedPercent = Number.isFinite(Number(res.partialClosePercentage))
      ? Number(res.partialClosePercentage)
      : totalClosedPercent;

    // 统一平仓工具已完成下单、交易记录、持仓同步和对账；此处只补充分批止盈决策审计。
    const decisionText = `【分批止盈触发 - ${stage}】${symbol} ${side === 'long' ? '做多' : '做空'}
触发阶段: ${stage}
当前盈利: ${pnlPercent.toFixed(2)}%
平仓比例: ${remainingClosePercent.toFixed(2)}%
平仓数量: ${actualQuantity}/${totalQuantity} 张
累计平仓: ${newClosedPercent.toFixed(2)}%
平仓价格: ${actualExitPrice.toFixed(2)}
平仓盈亏: ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} USDT

分批止盈策略: 逐步锁定利润，保护已获收益`;
    
    await dbClient.execute({
      sql: `INSERT INTO agent_decisions 
            (timestamp, iteration, market_analysis, decision, actions_taken, account_value, positions_count)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [
        getChinaTimeISO(),
        0,
        JSON.stringify({ trigger: "partial_profit", symbol, side, positionUid, pnlPercent, closePercent, percentageBasis: "remaining_position", totalClosedPercent: newClosedPercent, currentPrice, exitPrice: actualExitPrice }),
        decisionText,
        JSON.stringify([{ action: "partial_close", symbol, side, positionUid, percentage: remainingClosePercent, reason: "partial_profit", price: actualExitPrice }]),
        0,
        0,
      ],
    });

    logger.info(`分批止盈平仓完成 ${symbol}，盈亏：${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} USDT`);
    // 清除监控缓存（避免同币种再次开仓时使用旧 ATR 数据）
    clearMonitoringCache(contract);

    return true;
  } catch (error: any) {
    logger.error(`分批止盈平仓失败 ${symbol}: ${error.message}`);
    // 成交后的审计/缓存异常不能反向记成交易执行失败。
    if (!executionSucceeded) await recordFailure({ reasonCode: "partial_close_error", error: String(error?.message || error) });
    return false;
  }
}

let monitorInterval: NodeJS.Timeout | null = null;
let isRunning = false;

// Confirmations belong to one position basis and rule; they cannot cross stops or rule changes.
const partialMonitorHistory = new Map<string, { signature: string; count: number }>();

/**
 * 检查当前策略是否启用代码级分批止盈
 */
function isPartialProfitEnabled(): boolean {
  const strategy = getTradingStrategy();
  const params = getStrategyParams(strategy);
  return params.enableCodeLevelProtection === true;
}

/**
 * 获取分批止盈配置（用于日志输出）
 */
function getPartialProfitConfig() {
  const strategy = getTradingStrategy();
  const params = getStrategyParams(strategy);
  
  if (!params.partialTakeProfit) {
    return null;
  }
  
  return {
    stage1: {
      description: `盈利达到 ${params.partialTakeProfit.stage1.trigger}% 时，平仓 ${params.partialTakeProfit.stage1.closePercent}%`,
      trigger: params.partialTakeProfit.stage1.trigger,
      closePercent: params.partialTakeProfit.stage1.closePercent,
    },
    stage2: {
      description: `盈利达到 ${params.partialTakeProfit.stage2.trigger}% 时，平仓 ${params.partialTakeProfit.stage2.closePercent}%`,
      trigger: params.partialTakeProfit.stage2.trigger,
      closePercent: params.partialTakeProfit.stage2.closePercent,
    },
    stage3: {
      description: `盈利达到 ${params.partialTakeProfit.stage3.trigger}% 时，平仓 ${params.partialTakeProfit.stage3.closePercent}%`,
      trigger: params.partialTakeProfit.stage3.trigger,
      closePercent: params.partialTakeProfit.stage3.closePercent,
    },
  };
}

/**
 * When TP1 partial-profit tightens stop loss (breakeven or -0.5R), also monotonically tighten
 * any existing `manualProtection.stopLoss` (including `exchange_manual`) inside `intent_note`
 * so `nativeProtection.ts` will immediately sync the tightened native stop instead of pinning
 * the stale manual stop price.
 */
export function syncTightenedStopToManualProtectionNote(
  rawNote: unknown,
  side: "long" | "short",
  nextStopPrice: number,
): string | null {
  if (!rawNote || !Number.isFinite(nextStopPrice) || nextStopPrice <= 0) return null;
  try {
    const parsed = typeof rawNote === "string" ? JSON.parse(rawNote) : rawNote;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const mp = (parsed as any).manualProtection;
    if (!mp || typeof mp !== "object") return null;
    const prevManualStop = Number(mp.stopLoss);
    if (!Number.isFinite(prevManualStop) || prevManualStop <= 0) return null;
    const tighter = side === "long" ? nextStopPrice > prevManualStop : nextStopPrice < prevManualStop;
    if (!tighter) return null;
    return JSON.stringify({
      ...(parsed as Record<string, unknown>),
      manualProtection: {
        ...mp,
        stopLoss: nextStopPrice,
      },
    });
  } catch {
    return null;
  }
}

/**
 * 检查所有持仓的分批止盈条件
 */
export async function runPartialProfitCheck(positionsSnapshot?: any[], options: TradeActionMonitorOptions = {}): Promise<TradeActionIntent[]> {
  const tradeActionIntents: TradeActionIntent[] = [];
  if (!isRunning) {
    return tradeActionIntents;
  }
  
  // 检查是否启用通用代码级分批止盈（4H 中长线独立量化引擎的 +2.0R TP1 不受主 AI 策略此开关连坐控制）
  const autoCloseEnabled = isPartialProfitEnabled();
  if (!autoCloseEnabled) {
    partialMonitorHistory.clear();
  }
  
  try {
    const exchangeClient = createExchangeClient();
    const strategy = getTradingStrategy();
    const paramsBase = getStrategyParams(strategy);
    
    // 1. 获取所有持仓（过滤美股永续独立台账持仓）
    const gatePositions = positionsSnapshot ?? await exchangeClient.getPositions();
    const rawActivePositions = gatePositions.filter((p: any) => Math.abs(Number.parseFloat(p.size || "0")) > 0);
    const activePositions = await filterOutTokenizedStockExchangePositions(dbClient, quantEnvironment().id, rawActivePositions);
    
    if (activePositions.length === 0) {
      partialMonitorHistory.clear();
      return tradeActionIntents;
    }
    
    // 2. 从数据库获取持仓信息（获取已平仓比例与开仓时间）
    const dbResult = await dbClient.execute(`
      SELECT id, position_uid, symbol, side, quantity, entry_price, current_price, leverage,
             partial_close_percentage, stop_loss, opened_at, risk_profile, time_horizon, intent_note, opened_strategy, source
      FROM positions
      WHERE ABS(CAST(quantity AS REAL)) > 0
    `);
    const dbPartialCloseMap = new Map(
      dbResult.rows.map((row: any) => [normalizeSymbolKey(row.symbol), Number.parseFloat(row.partial_close_percentage as string || "0")])
    );
    const dbOpenedAtMap = new Map(
      dbResult.rows.map((row: any) => [normalizeSymbolKey(row.symbol), new Date((row.opened_at as string) || 0).getTime()])
    );
    const logicalPositions = composeLogicalMonitorPositions(activePositions, dbResult.rows as any[]);
    const activeKeys = new Set(logicalPositions.map(position => position.historyKey));
    for (const key of partialMonitorHistory.keys()) if (!activeKeys.has(key)) partialMonitorHistory.delete(key);
    let partialProfitConfirmationChecks = 3;
    try {
      partialProfitConfirmationChecks = await getRuntimeNumber("PARTIAL_PROFIT_CONFIRMATION_CHECKS", 3);
    } catch {}
    const rangeAdaptiveConfig = await readRangeAdaptiveExitConfig();
    const pureRangeExitEnabled =
      (await getRuntimeString("QUANT_RANGE_PURE_EXIT_ENABLED", process.env.QUANT_RANGE_PURE_EXIT_ENABLED || "true")).trim().toLowerCase() === "true";
    
    // 3. 检查每个持仓
    for (const logicalPosition of logicalPositions) {
      if (!logicalPosition.localRow || isExternalObserveOnlyPosition(logicalPosition.localRow)) {
        continue;
      }
      const { symbol, side, quantity, entryPrice, currentPrice, leverage, positionUid } = logicalPosition;
      const historyKey = logicalPosition.historyKey;
      const actionKey = logicalPosition.key;
      const now = Date.now();
      const ownership = resolvePositionMonitorOwnership({
        pureRangeExitEnabled,
        intentNote: logicalPosition.localRow?.intent_note,
        openedStrategy: logicalPosition.localRow?.opened_strategy,
      });
      const isQuantPosition = isMultiQuantManagedPosition({
        intentNote: logicalPosition.localRow?.intent_note,
        openedStrategy: logicalPosition.localRow?.opened_strategy,
      });
      if (!ownership.allowGeneralPartialProfit && !ownership.allowMidTerm4hTp1) {
        if (isQuantPosition) {
          const quantObsParams = await getEffectiveProtectionParams(applyPositionProfileToParams(paramsBase, normalizePositionRiskProfile(logicalPosition.riskProfile)), symbol);
          observeRiskConfiguration(dbClient, { monitor: "partial_profit", params: quantObsParams, position: logicalPosition,
            observedAt: now, currentPrice, intentNote: logicalPosition.localRow?.intent_note }, symbol);
        }
        partialMonitorHistory.delete(historyKey);
        logger.debug(`${symbol} 持仓归属 ${ownership.owner}，跳过提前分批止盈`);
        continue;
      }
      if (!ownership.allowMidTerm4hTp1 && !paramsBase.enableCodeLevelProtection) {
        if (isQuantPosition) {
          const quantObsParams = await getEffectiveProtectionParams(applyPositionProfileToParams(paramsBase, normalizePositionRiskProfile(logicalPosition.riskProfile)), symbol);
          observeRiskConfiguration(dbClient, { monitor: "partial_profit", params: quantObsParams, position: logicalPosition,
            observedAt: now, currentPrice, intentNote: logicalPosition.localRow?.intent_note }, symbol);
        }
        partialMonitorHistory.delete(historyKey);
        continue;
      }
      const baseParamsForPosition = await getEffectiveProtectionParams(applyPositionProfileToParams(paramsBase, normalizePositionRiskProfile(logicalPosition.riskProfile)), symbol);
      const rangeEligible = isRangeAdaptiveEligiblePosition({
        riskProfile: logicalPosition.riskProfile,
        intentNote: logicalPosition.localRow?.intent_note,
        openedStrategy: logicalPosition.localRow?.opened_strategy,
      });
      let hourlyAdx14: number | null = null;
      if (rangeAdaptiveConfig.enabled && rangeEligible && ownership.allowGeneralPartialProfit) {
        try {
          const candles1h = await getCachedCandles(exchangeClient, `${symbol}_USDT`, "1h", 40);
          hourlyAdx14 = computeHourlyAdxFromCandles(candles1h);
        } catch {}
      }
      const rangeAdaptive = applyRangeAdaptiveExitParams(baseParamsForPosition, {
        config: rangeAdaptiveConfig,
        eligible: rangeEligible,
        hourlyAdx14,
      });
      const paramsEffForPosition = rangeAdaptive.params;
      if (rangeAdaptive.applied) {
        logger.info(`${symbol} 震荡态自适应止盈生效 (1h ADX=${hourlyAdx14?.toFixed(1)} <= ${rangeAdaptiveConfig.maxAdx}, scale=${rangeAdaptive.scale.toFixed(2)})`);
      }
      observeRiskConfiguration(dbClient, { monitor: "partial_profit", params: paramsEffForPosition, position: logicalPosition,
        observedAt: now, currentPrice, intentNote: logicalPosition.localRow?.intent_note }, symbol);

      // 4H 中长线趋势引擎专属 TP1 分批止盈（+2.0R 平 50% 落袋 + 按模式处理余仓止损 + 同步 Binance 原生止损），
      // 绝不落入下方通用固定 ROI% 分批逻辑。
      if (ownership.allowMidTerm4hTp1) {
        partialMonitorHistory.delete(historyKey);
        if (resolveManualTimeoutOverride(logicalPosition.localRow?.intent_note, 168, logicalPosition.openedAtMs || now).pauseAutoManage) {
          continue;
        }
        if (![entryPrice, currentPrice, leverage].every(value => Number.isFinite(value) && value > 0)) continue;
        const alreadyClosed4h = positionUid ? logicalPosition.partialClosePercentage : dbPartialCloseMap.get(symbol) || 0;
        let quanto4h = 1;
        try { quanto4h = await getQuantoMultiplier(`${symbol}_USDT`); } catch {}
        const rawPostTp1Mode = (
          await getRuntimeString("MIDTERM_4H_POST_TP1_STOP_MODE", process.env.MIDTERM_4H_POST_TP1_STOP_MODE || "breakeven")
        ).trim().toLowerCase();
        const postTp1StopMode: "breakeven" | "half_risk" | "keep_initial" =
          rawPostTp1Mode === "keep_initial" || rawPostTp1Mode === "half_risk" ? rawPostTp1Mode : "breakeven";
        const plan4h = evaluateMidTerm4hPartialTpPlan({
          side,
          entryPrice,
          currentPrice,
          currentStopLoss: logicalPosition.stopLoss,
          intentNote: logicalPosition.localRow?.intent_note,
          alreadyClosedPercent: alreadyClosed4h,
          quantity,
          quantoMultiplier: quanto4h,
          triggerR: 2.0,
          closePercent: 50,
          breakevenBufferPct: 0.15,
          minSliceNotionalUsdt: 5.5,
          postTp1StopMode,
        });
        if (!plan4h.triggered) continue;
        if (inCooldown(actionKey, getCooldownMs(paramsEffForPosition), now)) continue;
        const lock4h = tryAcquireSymbolActionLock(actionKey, "midterm-4h-partial-profit");
        if (!lock4h) {
          logger.warn(`${symbol} 正在执行其他平仓操作，跳过本次 4H +2.0R 分批止盈`);
          continue;
        }
        const pnlPercent4h = calculatePnlPercent(entryPrice, currentPrice, side, leverage);
        const stopModeText =
          postTp1StopMode === "keep_initial"
            ? "保留原结构止损"
            : postTp1StopMode === "half_risk"
              ? "收紧余仓止损至 -0.5R"
              : "推余仓至含费保本";
        logger.warn(
          `【4H趋势TP1落袋】${symbol} ${side} 触及 +${plan4h.rMultiple?.toFixed(2)}R (触发价=${plan4h.triggerPrice?.toFixed(4)}, 当前=${currentPrice.toFixed(4)})，平仓 ${plan4h.closePercent}% 并${stopModeText}`,
        );
        tradeActionIntents.push(createTradeActionIntent({
          cycleId: options.cycleId,
          symbol,
          side,
          positionUid,
          riskProfile: logicalPosition.riskProfile,
          timeHorizon: logicalPosition.timeHorizon,
          actionKind: "partial_close",
          source: "partial_profit",
          percentage: plan4h.closePercent,
          force: false,
          reasonCode: "midterm_4h_tp1_2r",
          message: `4H 趋势达 +${plan4h.rMultiple?.toFixed(2)}R，平半落袋 ${plan4h.closePercent}% 并${stopModeText}`,
          metadata: {
            stage: "midterm_4h_tp1_2r",
            pnlPercent: pnlPercent4h,
            rMultiple: plan4h.rMultiple,
            triggerPrice: plan4h.triggerPrice,
            closePercent: plan4h.closePercent,
            totalClosedPercent: plan4h.totalClosedPercent,
            breakevenStopPrice: plan4h.breakevenStopPrice,
          },
        }));
        let success4h = false;
        try {
          success4h = await executePartialClose(
            symbol,
            side,
            quantity,
            currentPrice,
            pnlPercent4h,
            plan4h.closePercent,
            plan4h.totalClosedPercent,
            "midterm_4h_tp1_2r",
            alreadyClosed4h,
            positionUid,
            capturePositionExitBasis(logicalPosition),
            captureRiskDecisionObservation({
              monitor: "partial_profit",
              params: paramsEffForPosition,
              position: logicalPosition,
              observedAt: now,
              currentPrice,
              intentNote: logicalPosition.localRow?.intent_note,
              confirmationMode: "not_applicable",
              state: {
                pnlRoiPercent: pnlPercent4h,
                alreadyClosedPercent: alreadyClosed4h,
                targetClosedPercent: plan4h.totalClosedPercent,
                remainingClosePercent: plan4h.closePercent,
              },
            }),
          );
        } finally {
          releaseSymbolActionLock(lock4h);
          markCooldown(actionKey);
        }
        if (success4h && plan4h.breakevenStopPrice !== null) {
          try {
            const targetId = positionUid || logicalPosition.localRow?.id || null;
            if (targetId !== null) {
              const updatedIntentNote = syncTightenedStopToManualProtectionNote(
                logicalPosition.localRow?.intent_note,
                side,
                plan4h.breakevenStopPrice,
              );
              await dbClient.execute({
                sql: updatedIntentNote !== null
                  ? (positionUid
                      ? "UPDATE positions SET stop_loss = ?, intent_note = ? WHERE position_uid = ? AND ABS(CAST(quantity AS REAL)) > 0"
                      : "UPDATE positions SET stop_loss = ?, intent_note = ? WHERE id = ? AND ABS(CAST(quantity AS REAL)) > 0")
                  : (positionUid
                      ? "UPDATE positions SET stop_loss = ? WHERE position_uid = ? AND ABS(CAST(quantity AS REAL)) > 0"
                      : "UPDATE positions SET stop_loss = ? WHERE id = ? AND ABS(CAST(quantity AS REAL)) > 0"),
                args: updatedIntentNote !== null
                  ? [plan4h.breakevenStopPrice, updatedIntentNote, targetId]
                  : [plan4h.breakevenStopPrice, targetId],
              });
              logger.warn(
                `【4H趋势TP1保本】${symbol} ${side} 余仓止损已单向收紧至 ${plan4h.breakevenStopPrice.toFixed(6)} (原止损=${logicalPosition.stopLoss ?? "无"})，正在同步交易所原生止损`,
              );
              try {
                await ensureNativeProtection(dbClient, exchangeClient);
              } catch (nativeErr: any) {
                logger.warn(`${symbol} 4H 保本原生止损即时同步延迟（下轮风控将自动补同步）: ${nativeErr?.message || nativeErr}`);
              }
            }
          } catch (beErr: any) {
            logger.warn(`${symbol} 4H TP1 后保本止损写入失败（不影响已成交平半）: ${beErr?.message || beErr}`);
          }
        }
        continue;
      }

      if (!autoCloseEnabled || isPositionAutoManagePaused(logicalPosition.localRow?.intent_note)) {
        continue;
      }
      
      // 验证数据有效性
      if (![entryPrice, currentPrice, leverage].every(value => Number.isFinite(value) && value > 0)) {
        partialMonitorHistory.delete(historyKey);
        logger.warn(`${symbol} 数据无效，跳过分批止盈检查`);
        continue;
      }
      
      // 最小持仓时长保护：避免刚开仓立即触发分批止盈
      // [修复] 与动态减仓保持一致：
      //   1) opened_at=0 时保守处理，重置去抖计数并跳过（避免绕过保护）
      //   2) minHold 期内同样重置去抖计数，防止计数累积到阈值、期满后立即触发
      const openedAt = logicalPosition.openedAtMs || dbOpenedAtMap.get(symbol) || 0;
      const paramsEffForHold = paramsEffForPosition;
      const minHoldMs = getMinHoldMs(paramsEffForHold, "partialProfit");
      if (openedAt <= 0) {
        // opened_at 未记录：保守处理，重置计数并跳过
        partialMonitorHistory.delete(historyKey);
        logger.info(`${symbol} opened_at 未记录，保守处理：跳过分批止盈`);
        continue;
      } else if (now - openedAt < minHoldMs) {
        // 保护期内：重置去抖计数，确保期满后需重新积累确认，不会立即触发
        partialMonitorHistory.delete(historyKey);
        logger.info(`${symbol} 最小持仓时长保护：已持仓 ${Math.floor((now - openedAt)/1000)} 秒 < ${Math.floor(minHoldMs/1000)} 秒，暂不执行分批止盈`);
        continue;
      }

      // [2025-12-12新增] 盈利金额保护：第一次减仓时，如果盈利金额太小则跳过
      // 中文注释：避免在价格波动很小、盈利不足时触发大比例减仓
      const alreadyClosed = positionUid ? logicalPosition.partialClosePercentage : dbPartialCloseMap.get(symbol) || 0;
      if (alreadyClosed < 1) {
        // 第一次减仓，检查实际盈利金额
        try {
          const quantoMult = await getQuantoMultiplier(`${symbol}_USDT`);
          const priceChange = side === "long"
            ? (currentPrice - entryPrice)
            : (entryPrice - currentPrice);
          const unrealizedPnlUsdt = priceChange * quantity * quantoMult;
          const minProfitForFirstClose = FIRST_PARTIAL_MIN_PROFIT_USDT; // 最小2 USDT盈利才能触发第一次减仓
          if (unrealizedPnlUsdt < minProfitForFirstClose) {
            partialMonitorHistory.delete(historyKey);
            logger.info(`${symbol} 盈利金额保护：未实现盈利 ${unrealizedPnlUsdt.toFixed(2)} USDT < ${minProfitForFirstClose} USDT，暂不执行首次减仓`);
            continue;
          }
        } catch (pnlErr) {
          logger.warn(`${symbol} 计算盈利金额失败：${pnlErr}`);
        }
      }
      
      // 计算盈利百分比（考虑杠杆）
      const pnlPercent = calculatePnlPercent(entryPrice, currentPrice, side, leverage);

      // 复用上方已读取的已平仓比例
      const alreadyClosedPercent = alreadyClosed;

      // 计算波动率因子（根据ATR百分比）
      const contract = `${symbol}_USDT`;
      let volatilityFactor = 1;
      try {
      const { atrPercent, factor } = await computeVolatility(exchangeClient, contract, paramsEffForPosition, "partialProfit");
        volatilityFactor = factor;
        try {
          const stages = paramsEffForPosition.partialTakeProfit;
          let extra = "";
          if (stages) {
            const list = [
              { name: "stage1", trigger: stages.stage1.trigger * volatilityFactor, closePercent: stages.stage1.closePercent },
              { name: "stage2", trigger: stages.stage2.trigger * volatilityFactor, closePercent: stages.stage2.closePercent },
              { name: "stage3", trigger: stages.stage3.trigger * volatilityFactor, closePercent: stages.stage3.closePercent },
            ];
            const next = list.find(s => pnlPercent < s.trigger && alreadyClosedPercent < s.closePercent);
            if (next) {
              const d = (next.trigger / Math.max(1, leverage)) / 100;
              const trigPrice = side === "long" ? entryPrice * (1 + d) : entryPrice * (1 - d);
              extra = `，开仓价: ${entryPrice.toFixed(2)}，下一触发价位: ${trigPrice.toFixed(2)} (触发${next.trigger.toFixed(2)}%)`;
            } else {
              extra = `，开仓价: ${entryPrice.toFixed(2)}`;
            }
          }
          logger.info(`${symbol} 分批止盈波动率因子: ${volatilityFactor.toFixed(2)} (ATR ${atrPercent.toFixed(2)}%)${extra}`);
        } catch {
          logger.info(`${symbol} 分批止盈波动率因子: ${volatilityFactor.toFixed(2)} (ATR ${atrPercent.toFixed(2)}%)`);
        }
      } catch (vfErr: any) {
        logger.warn(`${symbol} 计算分批止盈波动率因子失败: ${vfErr.message}`);
      }

      // 检查是否应该触发分批止盈（应用波动率因子）
      const partialProfitResult = checkPartialProfit(paramsEffForPosition, pnlPercent, alreadyClosedPercent, volatilityFactor);
      
      if (partialProfitResult && partialProfitResult.shouldClose) {
        const proposedRemainingPercent = (partialProfitResult.closePercent / (100 - alreadyClosedPercent)) * 100;
        if (!Number.isFinite(proposedRemainingPercent) || proposedRemainingPercent < 1 || proposedRemainingPercent > 100) {
          partialMonitorHistory.delete(historyKey); continue;
        }
        // 互斥执行：同一symbol在执行中则跳过，防止并发下单
        // 冷却保护：避免短时间内重复触发
        const cooldownMs = getCooldownMs(paramsEffForPosition);
        if (inCooldown(actionKey, cooldownMs, now)) {
          partialMonitorHistory.delete(historyKey);
          const lastTs = actionCooldownTimestamps.get(actionKey) || 0;
          logger.info(`${symbol} 冷却保护：${Math.floor(now - lastTs)}ms，跳过本次分批止盈`);
          continue;
        }
        // Only successive observations under the same rules and position basis count.
        const stageName = partialProfitResult.stage;
        const requiredCount = partialProfitConfirmationChecks;
        if (!Number.isSafeInteger(requiredCount) || requiredCount < 1) throw new Error("分批止盈确认次数必须为正整数");
        const signature = JSON.stringify([stageName, quantity, entryPrice, leverage, openedAt, alreadyClosedPercent,
          paramsEffForPosition.partialTakeProfit, paramsEffForPosition.monitoringConfig, requiredCount, rangeAdaptive.applied, rangeAdaptive.scale]);
        const previous = partialMonitorHistory.get(historyKey);
        const confirmation = nextSameBasisConfirmation(previous, signature, true)!;
        const currentCount = confirmation.count;
        partialMonitorHistory.set(historyKey, confirmation);
        if (currentCount < requiredCount) {
          logger.info(`${symbol} 去抖保护：${stageName} 第${currentCount}/${requiredCount}次触发，等待下一次确认`);
          continue;
        }
        // 通过去抖阈值后，重置计数，执行平仓
        partialMonitorHistory.delete(historyKey);
        let closeFeeEstimate = 0;
        let grossPnlOnClose = 0;
        try {
          const quantoMult = await getQuantoMultiplier(contract);
          const closeQty = quantity * (proposedRemainingPercent / 100);
          const priceChange = side === "long" ? currentPrice - entryPrice : entryPrice - currentPrice;
          grossPnlOnClose = priceChange * closeQty * quantoMult;
          closeFeeEstimate = Math.abs(currentPrice * closeQty * quantoMult * 0.0005);
        } catch {}
        const holdingMinutes = openedAt > 0 ? (now - openedAt) / 60000 : undefined;
        const exitReview = await reviewPositionExitBeforeExecution({
          symbol,
          side,
          positionUid,
          riskProfile: logicalPosition.riskProfile,
          timeHorizon: logicalPosition.timeHorizon,
          actionKind: "partial_close",
          source: "partial_profit",
          reasonCode: "partial_profit",
          proposedPercentage: proposedRemainingPercent,
          pnlPct: pnlPercent,
          holdingMinutes,
          trendScore: undefined,
          directionOk: undefined,
          currentPrice,
          entryPrice,
          grossPnlUsdt: grossPnlOnClose,
          closeFeeEstimate,
          metadata: {
            stage: partialProfitResult.stage,
            totalClosedPercent: partialProfitResult.totalClosedPercent,
            alreadyClosedPercent,
            percentageBasis: "remaining_position",
            cumulativeIncrementPercent: partialProfitResult.closePercent,
            volatilityFactor,
          },
        });
        if (!exitReview.executable) {
          continue;
        }
        const finalClosePercent = Math.min(proposedRemainingPercent, exitReview.finalPercentage);
        if (!Number.isFinite(finalClosePercent) || finalClosePercent < 1) continue;
        const finalTotalClosedPercent = Math.min(100, alreadyClosedPercent + (100 - alreadyClosedPercent) * finalClosePercent / 100);
        const lock = tryAcquireSymbolActionLock(actionKey, "partial-profit");
        if (!lock) {
          logger.warn(`${symbol} 正在执行其他平仓操作，跳过本次分批止盈`);
          continue;
        }
        logger.warn(`${symbol} 触发分批止盈:`);
        logger.warn(`  ${partialProfitResult.description}`);
        tradeActionIntents.push(createTradeActionIntent({
          cycleId: options.cycleId,
          symbol,
          side,
          positionUid,
          riskProfile: logicalPosition.riskProfile,
          timeHorizon: logicalPosition.timeHorizon,
          actionKind: "partial_close",
          source: "partial_profit",
          percentage: finalClosePercent,
          force: false,
          reasonCode: "partial_profit",
          message: partialProfitResult.description,
          metadata: {
            stage: partialProfitResult.stage,
            pnlPercent,
            closePercent: finalClosePercent,
            originalClosePercent: proposedRemainingPercent,
            percentageBasis: "remaining_position",
            cumulativeIncrementPercent: finalTotalClosedPercent - alreadyClosedPercent,
            totalClosedPercent: finalTotalClosedPercent,
            originalTotalClosedPercent: partialProfitResult.totalClosedPercent,
            alreadyClosedPercent,
            volatilityFactor,
            exitReviewStatus: exitReview.decision.status,
            exitReviewReason: exitReview.decision.reason,
          },
        }));
        
        // 执行分批平仓
        let success = false;
        try {
          success = await executePartialClose(
            symbol,
            side,
            quantity,
            currentPrice,
            pnlPercent,
            finalClosePercent,
            finalTotalClosedPercent,
            partialProfitResult.stage,
            alreadyClosedPercent,
            positionUid,
            capturePositionExitBasis(logicalPosition),
            captureRiskDecisionObservation({ monitor: "partial_profit", params: paramsEffForPosition,
              position: logicalPosition, observedAt: now, currentPrice, intentNote: logicalPosition.localRow?.intent_note,
              confirmationMode: "consecutive_same_basis", state: { volatilityFactor, minHoldMs, cooldownMs,
                confirmationCount: currentCount, requiredConfirmationCount: requiredCount,
                pnlRoiPercent: pnlPercent, firstPartialMinGrossProfitUsdt: 2, alreadyClosedPercent,
                targetClosedPercent: finalTotalClosedPercent, remainingClosePercent: finalClosePercent } })
          );
        } finally {
          releaseSymbolActionLock(lock);
          markCooldown(actionKey);
        }
        
        if (success) {
          await markPositionExitReviewExecuted(exitReview.decision.reviewId);
          logger.info(`${symbol} 分批止盈平仓成功`);
          if (rangeAdaptiveConfig.postTp1BreakevenEnabled) {
            const beDecision = computePostTp1BreakevenStop({
              side,
              entryPrice,
              currentPrice,
              currentStopLoss: logicalPosition.stopLoss,
              bufferPct: rangeAdaptiveConfig.postTp1BreakevenBufferPct,
              finalTotalClosedPercent,
              stage1ClosePercent: paramsEffForPosition.partialTakeProfit?.stage1?.closePercent ?? 30,
              isQuant: isQuantPosition,
            });
            if (beDecision.shouldTighten && beDecision.stopPrice !== null) {
              try {
                const targetId = positionUid || logicalPosition.localRow?.id || null;
                if (targetId !== null) {
                  const updatedIntentNote = syncTightenedStopToManualProtectionNote(
                    logicalPosition.localRow?.intent_note,
                    side,
                    beDecision.stopPrice,
                  );
                  await dbClient.execute({
                    sql: updatedIntentNote !== null
                      ? (positionUid
                          ? "UPDATE positions SET stop_loss = ?, intent_note = ? WHERE position_uid = ? AND ABS(CAST(quantity AS REAL)) > 0"
                          : "UPDATE positions SET stop_loss = ?, intent_note = ? WHERE id = ? AND ABS(CAST(quantity AS REAL)) > 0")
                      : (positionUid
                          ? "UPDATE positions SET stop_loss = ? WHERE position_uid = ? AND ABS(CAST(quantity AS REAL)) > 0"
                          : "UPDATE positions SET stop_loss = ? WHERE id = ? AND ABS(CAST(quantity AS REAL)) > 0"),
                    args: updatedIntentNote !== null
                      ? [beDecision.stopPrice, updatedIntentNote, targetId]
                      : [beDecision.stopPrice, targetId],
                  });
                  logger.warn(
                    `【TP1后含费保本止损】${symbol} ${side} 剩余仓位止损单向收紧至 ${beDecision.stopPrice.toFixed(6)} ` +
                    `(入场=${entryPrice.toFixed(6)}, 缓冲=+${rangeAdaptiveConfig.postTp1BreakevenBufferPct.toFixed(2)}%, 原止损=${logicalPosition.stopLoss ?? "无"})`,
                  );
                  try {
                    await ensureNativeProtection(dbClient, exchangeClient);
                  } catch (nativeErr: any) {
                    logger.warn(`${symbol} TP1 后保本原生止损即时同步延迟（下轮风控将自动补同步）: ${nativeErr?.message || nativeErr}`);
                  }
                }
              } catch (beErr: any) {
                logger.warn(`${symbol} TP1 后保本止损更新失败（不影响已成交减仓）: ${beErr?.message || beErr}`);
              }
            }
          }
          // 中文注释：分批止盈是主动管理操作，不计入熔断系统。
          // 熔断仅统计完整交易周期的结果（止损/移动止盈/强制平仓），
          // 分批止盈的"盈利"计入会把连续亏损计数器清零，干扰真实的策略亏损趋势检测。
        }
      } else {
        // 未触发时重置计数，避免误触发
        partialMonitorHistory.delete(historyKey);
      }
    }
    
  } catch (error: any) {
    partialMonitorHistory.clear();
    logger.error(`分批止盈检查失败: ${error.message}`);
  }
  return tradeActionIntents;
}

/**
 * 启动分批止盈监控器
 */
export function startPartialProfitMonitor() {
  if (isRunning) {
    logger.warn("分批止盈监控已在运行中");
    return;
  }
  
  const strategy = getTradingStrategy();
  const autoCloseEnabled = isPartialProfitEnabled();
  
  isRunning = true;
  
  logger.info("=".repeat(60));
  logger.info("🚀 启动分批止盈监控器");
  logger.info("=".repeat(60));
  logger.info(`  当前策略: ${strategy}`);
  logger.info(`  检查间隔: 10秒`);
  logger.info(`  自动平仓: ${autoCloseEnabled ? '✅ 启用（代码级保护）' : '❌ 禁用（由 AI 决策）'}`);
  
  if (autoCloseEnabled) {
    const config = getPartialProfitConfig();
    if (config) {
      logger.info(``);
      logger.info(`  【分批止盈规则】`);
      logger.info(`    阶段1: ${config.stage1.description}`);
      logger.info(`    阶段2: ${config.stage2.description}`);
      logger.info(`    阶段3: ${config.stage3.description}`);
    }
  } else {
    logger.info(``);
    logger.info(`  【说明】`);
    logger.info(`    • 分批止盈由 AI 根据策略配置主动执行`);
    logger.info(`    • 代码不会自动触发分批平仓`);
  }
  logger.info("=".repeat(60));
  
  if (process.env.RISK_COORDINATOR_MODE === "true") {
    return;
  }
  runPartialProfitCheck();
  monitorInterval = setInterval(() => {
    runPartialProfitCheck();
  }, 10 * 1000);
}

/**
 * 停止分批止盈监控器
 */
export function stopPartialProfitMonitor() {
  partialMonitorHistory.clear();
  if (!isRunning) {
    logger.warn("分批止盈监控未在运行");
    return;
  }
  
  isRunning = false;
  
  if (monitorInterval) {
    clearInterval(monitorInterval);
    monitorInterval = null;
  }
  
  logger.info("分批止盈监控已停止");
}

