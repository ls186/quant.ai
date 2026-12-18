import { checkTrailingStop, nextTrailingConfirmation } from "../quant/exitRuleMath";
export { checkTrailingStop } from "../quant/exitRuleMath";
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
 * 实时峰值监控器 - 每10秒执行一次（适用所有策略）
 * 同时监控持仓峰值盈利和账户净值峰值
 * 
 * 功能分层：
 * 
 * 【核心功能 1 - 持仓峰值盈利监控（所有策略共享）】
 * 1. 每10秒从 Gate.io 获取最新持仓价格（markPrice）
 * 2. 计算每个持仓的当前盈利和峰值盈利
 * 3. 实时更新数据库中的峰值盈利（peak_pnl_percent）
 * 4. 确保 AI 在每个交易周期看到准确的持仓峰值回撤数据
 * 
 * 【核心功能 2 - 账户净值峰值监控（所有策略共享）】
 * 5. 每10秒从 Gate.io 获取账户信息（total + unrealisedPnl）
 * 6. 计算账户总净值（包含未实现盈亏）
 * 7. 如果净值创新高，立即记录到 account_history 表
 * 8. 确保 AI 在每个交易周期看到准确的账户峰值回撤数据
 * 
 * 【扩展功能 - 代码级自动平仓（根据策略配置启用）】
 * 9. 使用策略的 trailingStop 配置（3级规则）判断是否触发移动止盈
 * 10. 触发时立即平仓，记录到交易历史和决策数据
 * 
 * 策略适用范围：
 * - enableCodeLevelProtection = false（默认大多数策略）: 
 *   功能1-8（持仓峰值 + 账户峰值，AI 主动止盈）
 * - enableCodeLevelProtection = true（如 swing-trend）: 
 *   功能1-10（完整功能，包含自动平仓）
 * 
 * 移动止盈规则（示例 - swing-trend 策略，使用 trailingStop 配置）：
 * - Level 1: 峰值达到 15% 时，回落至 8% 平仓
 * - Level 2: 峰值达到 30% 时，回落至 20% 平仓
 * - Level 3: 峰值达到 50% 时，回落至 35% 平仓
 * 
 * 重要说明：
 * - 持仓峰值：每个持仓独立跟踪，盈利计算已考虑杠杆倍数
 * - 账户峰值：总净值包含未实现盈亏，净值创新高时立即入库
 * - 数据存储：持仓峰值存储在 positions.peak_pnl_percent
 * - 数据存储：账户峰值可通过 MAX(account_history.total_value) 查询
 * - 解决问题：彻底解决"交易周期长导致错过峰值"的问题
 * - 记录策略：账户净值创新高才入库，避免数据库记录过多
 */

import { createLogger } from "../utils/loggerUtils";
import { isExternalObserveOnlyPosition } from "../services/externalPositionPolicy";
import { createClient } from "../database/runtimeClient";
import { createExchangeClient } from "../services/exchangeClient";
import { filterOutTokenizedStockExchangePositions } from "../services/tokenizedStockOrderOwnership";
import { quantEnvironment } from "../quant/environment";
import { computeVolatility, getCachedCandles, getCooldownMs, getMinHoldMs, inCooldown, markCooldown, getStopLossPriorityBuffer, computeTrendStrength, clearMonitoringCache, tryAcquireSymbolActionLock, releaseSymbolActionLock } from "../utils/monitoring";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";
import { resolvePositionMonitorOwnership } from "../quant/executionContext";
import { getChinaTimeISO } from "../utils/timeUtils";
import { getTradingStrategy, getStrategyParams } from "../agents/tradingAgent";
import { getEffectiveProtectionParams } from "../services/riskConfigService";
import { captureRiskDecisionObservation, type RiskDecisionObservation } from "../quant/riskObservation";
import { recordAccountAssets } from "./accountRecorder";
import { closePositionTool } from "../tools/trading/tradeExecution";
import { tradeExitContext } from "../quant/exitContext";
import { composeLogicalMonitorPositions } from "../utils/logicalPositionMonitorUtils";
import { observePositionPeak } from "../services/positionPeak";
import { applyPositionProfileToParams, normalizePositionRiskProfile } from "../utils/positionProfiles";
import { createTradeActionIntent, type TradeActionIntent, type TradeActionMonitorOptions } from "../utils/tradeActionArbiter";
import {
  applyRangeAdaptiveExitParams,
  computeHourlyAdxFromCandles,
  isRangeAdaptiveEligiblePosition,
  readRangeAdaptiveExitConfig,
} from "../quant/rangeAdaptiveExit";

const logger = createLogger({
  name: "trailing-stop-monitor",
  level: "info",
});

const dbClient = createClient({
  url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

async function deleteSystemKV(key: string) {
  try {
    await dbClient.execute({ sql: "DELETE FROM system_config WHERE key = ?", args: [key] });
  } catch {}
}

/**
 * 根据峰值盈利和当前盈利判断是否触发移动止盈
 * 使用策略的 trailingStop 配置
 * 
 * @returns { shouldClose: boolean, level: string, description: string }
 */
// 持仓盈利记录：symbol -> { peakPnlPercent, lastCheckTime, priceHistory }
const positionPnlHistory = new Map<string, {
  peakPnlPercent: number;
  lastCheckTime: number;
  checkCount: number;
  peakHoldSince?: number;
}>();

// 连续确认计数（避免一次抖动就平仓）
const pendingTrailingStop = new Map<string, number>();

// 账户净值峰值记录（用于精确捕获账户净值峰值）
let accountPeakBalance: number = 0;
let lastAccountCheckTime: number = 0;
let accountCheckCount: number = 0;

let monitorInterval: NodeJS.Timeout | null = null;
let isRunning = false;

/**
 * 检查当前策略是否启用代码级移动止盈
 */
function isTrailingStopEnabled(): boolean {
  const strategy = getTradingStrategy();
  const params = getStrategyParams(strategy);
  return params.enableCodeLevelProtection === true;
}

/**
 * 获取移动止盈配置（用于日志输出）
 */
function getTrailingStopConfig() {
  const strategy = getTradingStrategy();
  const params = getStrategyParams(strategy);
  
  if (!params.trailingStop) {
    return null;
  }
  
  return {
    stage1: {
      description: `峰值达到 ${params.trailingStop.level1.trigger}% 时，回落至 ${params.trailingStop.level1.stopAt}% 平仓`,
      trigger: params.trailingStop.level1.trigger,
      stopAt: params.trailingStop.level1.stopAt,
    },
    stage2: {
      description: `峰值达到 ${params.trailingStop.level2.trigger}% 时，回落至 ${params.trailingStop.level2.stopAt}% 平仓`,
      trigger: params.trailingStop.level2.trigger,
      stopAt: params.trailingStop.level2.stopAt,
    },
    stage3: {
      description: `峰值达到 ${params.trailingStop.level3.trigger}% 时，回落至 ${params.trailingStop.level3.stopAt}% 平仓`,
      trigger: params.trailingStop.level3.trigger,
      stopAt: params.trailingStop.level3.stopAt,
    },
    // 为了兼容旧代码，添加 stage4 和 stage5（实际不使用）
    stage4: {
      description: `未使用（仅3级规则）`,
      trigger: 0,
      stopAt: 0,
    },
    stage5: {
      description: `未使用（仅3级规则）`,
      trigger: 0,
      stopAt: 0,
    },
  };
}

/**
 * 计算持仓盈利百分比（考虑杠杆）
 */
function calculatePnlPercent(entryPrice: number, currentPrice: number, side: string, leverage: number): number {
  const priceChangePercent = entryPrice > 0 
    ? ((currentPrice - entryPrice) / entryPrice * 100 * (side === 'long' ? 1 : -1))
    : 0;
  return priceChangePercent * leverage;
}

/**
 * 执行移动止盈平仓
 */
async function executeTrailingStopClose(
  symbol: string, 
  side: string, 
  quantity: number, 
  currentPrice: number, 
  leverage: number,
  pnlPercent: number,
  peakPnlPercent: number,
  drawdownPercent: number,
  drawdownThreshold: number,
  stage: string,
  positionUid?: string,
  riskObservation?: RiskDecisionObservation
): Promise<boolean> {
  const contract = `${symbol}_USDT`;
  
  try {
    logger.warn(`【触发移动止盈 ${stage}】${symbol} ${side}`);
    logger.warn(`  峰值盈利: ${peakPnlPercent.toFixed(2)}%`);
    logger.warn(`  当前盈利: ${pnlPercent.toFixed(2)}%`);
    logger.warn(`  回撤幅度: ${drawdownPercent.toFixed(2)}% (阈值: ${drawdownThreshold.toFixed(2)}%)`);

    const res: any = await tradeExitContext.run({ source: "trailing_stop_monitor", reason: "trailing_stop", riskObservation,
      metadata: { stage, peakPnlPercent, pnlPercent, drawdownPercent, drawdownThreshold } }, () => closePositionTool.execute!({
      symbol,
      side: side === "short" ? "short" : "long",
      positionUid,
      percentage: 100,
      force: true,
    }));
    if (!res?.success) {
      logger.warn(`${symbol} 移动止盈平仓未成功: ${res?.message || res?.error || "未知错误"}`);
      return false;
    }

    const actualExitPrice = Number(res.exitPrice || currentPrice);
    const actualQuantity = Number(res.closedSize || quantity);
    const pnl = Number(res.pnl || 0);

    // 统一平仓工具已完成下单、交易记录、持仓同步和对账；此处只补充移动止盈决策审计。
    const decisionText = `【移动止盈触发 - ${stage}】${symbol} ${side === 'long' ? '做多' : '做空'}
触发阶段: ${stage}
峰值盈利: ${peakPnlPercent.toFixed(2)}%
当前盈利: ${pnlPercent.toFixed(2)}%
回撤幅度: ${drawdownPercent.toFixed(2)}% (阈值: ${drawdownThreshold.toFixed(2)}%)
平仓数量: ${actualQuantity} 张
平仓价格: ${actualExitPrice.toFixed(2)}
平仓盈亏: ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} USDT

触发条件: 盈利从峰值${peakPnlPercent.toFixed(2)}%回退${drawdownPercent.toFixed(2)}%，达到${stage}回退阈值${drawdownThreshold.toFixed(2)}%`;
    
    await dbClient.execute({
      sql: `INSERT INTO agent_decisions 
            (timestamp, iteration, market_analysis, decision, actions_taken, account_value, positions_count)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [
        getChinaTimeISO(),
        0, // 由移动止盈触发，非AI周期
        JSON.stringify({ trigger: "trailing_stop", symbol, side, positionUid, pnlPercent, peakPnlPercent, drawdownPercent, currentPrice, exitPrice: actualExitPrice }),
        decisionText,
        JSON.stringify([{ action: "close_position", symbol, side, positionUid, reason: "trailing_stop", price: actualExitPrice }]),
        0, // 稍后更新
        0, // 稍后更新
      ],
    });
    
    logger.info(`移动止盈平仓完成 ${symbol}，盈亏：${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} USDT`);

    // 6. 从内存中清除记录，并清除监控缓存（避免同币种再次开仓时使用旧 ATR 数据）
    positionPnlHistory.delete(positionUid || `${symbol}:${side}`);
    clearMonitoringCache(contract);

    return true;
  } catch (error: any) {
    logger.error(`移动止盈平仓失败 ${symbol}: ${error.message}`);
    return false;
  }
}

/**
 * 检查所有持仓的峰值盈利并执行移动止盈（如果启用）
 * @param autoCloseEnabled 是否启用自动平仓（仅波段策略）
 */
export async function runTrailingStopCheck(autoCloseEnabled: boolean, positionsSnapshot?: any[], options: TradeActionMonitorOptions = {}): Promise<TradeActionIntent[]> {
  const tradeActionIntents: TradeActionIntent[] = [];
  if (!isRunning) {
    return tradeActionIntents;
  }
  
  try {
    const exchangeClient = createExchangeClient();
    const now = Date.now();
    
    // 1. ===== 账户净值峰值监控（所有策略共享）=====
    // 每 10 秒检查一次账户净值，如果创新高则记录到数据库
    if (process.env.RISK_COORDINATOR_MODE !== "true") {
      try {
        accountCheckCount++;
        
        // 获取账户信息
        const account = await exchangeClient.getFuturesAccount();
        const accountTotal = Number.parseFloat(account.total || "0");
        const unrealisedPnl = Number.parseFloat(account.unrealisedPnl || "0");
        const totalBalance = accountTotal + unrealisedPnl; // 包含未实现盈亏的真实总资产
        
        // 初始化峰值（首次运行）
        if (accountPeakBalance === 0) {
          // 从数据库获取历史峰值
          const peakResult = await dbClient.execute(
            "SELECT MAX(total_value) as peak FROM account_history"
          );
          accountPeakBalance = peakResult.rows[0]?.peak 
            ? Number.parseFloat(peakResult.rows[0].peak as string)
            : totalBalance;
          
          logger.info(`账户净值峰值初始化: ${accountPeakBalance.toFixed(2)} USDT`);
        }
        
        // 如果当前净值创新高，立即记录到数据库
        if (totalBalance > accountPeakBalance) {
          const oldPeak = accountPeakBalance;
          accountPeakBalance = totalBalance;
          
          // 记录到数据库（跳过日志，避免过多输出）
          await recordAccountAssets(true);
          
          logger.info(`💰 账户净值创新高: ${oldPeak.toFixed(2)} USDT → ${accountPeakBalance.toFixed(2)} USDT`);
        } else {
          // 每 60 次检查（约 10 分钟）输出一次调试日志
          if (accountCheckCount % 60 === 0) {
            const drawdown = accountPeakBalance > 0 
              ? ((accountPeakBalance - totalBalance) / accountPeakBalance * 100) 
              : 0;
            logger.debug(
              `账户净值监控: 当前=${totalBalance.toFixed(2)} USDT, ` +
              `峰值=${accountPeakBalance.toFixed(2)} USDT, ` +
              `回撤=${drawdown.toFixed(2)}%`
            );
          }
        }
        
        lastAccountCheckTime = now;
      } catch (error: any) {
        logger.warn(`账户净值监控失败: ${error.message}`);
      }
    }
    
    // 2. 获取所有持仓（过滤美股永续独立台账持仓）
    const gatePositions = positionsSnapshot ?? await exchangeClient.getPositions();
    const rawActivePositions = gatePositions.filter((p: any) => Math.abs(Number.parseFloat(p.size || "0")) > 0);
    const activePositions = await filterOutTokenizedStockExchangePositions(dbClient, quantEnvironment().id, rawActivePositions);
    
    if (activePositions.length === 0) {
      // 清空内存记录
      positionPnlHistory.clear();
      pendingTrailingStop.clear();
      return tradeActionIntents;
    }
    
    // 3. 从数据库获取持仓信息（获取开仓时间）
    const dbResult = await dbClient.execute(`
      SELECT id, position_uid, entry_order_id, symbol, side, quantity, entry_price, current_price, leverage,
             opened_at, peak_pnl_percent, peak_pnl_at, risk_profile, time_horizon, intent_note, opened_strategy, source
      FROM positions
      WHERE ABS(CAST(quantity AS REAL)) > 0
    `);
    const dbOpenedAtMap = new Map(
      dbResult.rows.map((row: any) => [row.symbol, new Date((row.opened_at as string) || 0).getTime()])
    );
    const logicalPositions = composeLogicalMonitorPositions(activePositions, dbResult.rows as any[]);
    const paramsBase = getStrategyParams(getTradingStrategy());
    const rangeAdaptiveConfig = autoCloseEnabled ? await readRangeAdaptiveExitConfig() : null;
    const pureRangeExitEnabled = autoCloseEnabled
      ? (await getRuntimeString("QUANT_RANGE_PURE_EXIT_ENABLED", process.env.QUANT_RANGE_PURE_EXIT_ENABLED || "false")).trim().toLowerCase() === "true"
      : false;
    
    // 4. 检查每个持仓
    for (const logicalPosition of logicalPositions) {
      if (!logicalPosition.localRow || isExternalObserveOnlyPosition(logicalPosition.localRow)) {
        continue;
      }
      const { symbol, side, quantity, entryPrice, currentPrice, leverage, positionUid } = logicalPosition;
      const key = logicalPosition.historyKey;
      const actionKey = logicalPosition.key;
      const contract = `${symbol}_USDT`;
      const baseParamsForPosition = await getEffectiveProtectionParams(applyPositionProfileToParams(paramsBase, normalizePositionRiskProfile(logicalPosition.riskProfile)), symbol);
      let paramsEffForPosition = baseParamsForPosition;
      if (rangeAdaptiveConfig?.enabled && isRangeAdaptiveEligiblePosition({
        riskProfile: logicalPosition.riskProfile,
        intentNote: logicalPosition.localRow?.intent_note,
        openedStrategy: logicalPosition.localRow?.opened_strategy,
      })) {
        try {
          const candles1h = await getCachedCandles(exchangeClient, contract, "1h", 40);
          const hourlyAdx14 = computeHourlyAdxFromCandles(candles1h);
          const rangeAdaptive = applyRangeAdaptiveExitParams(baseParamsForPosition, {
            config: rangeAdaptiveConfig,
            eligible: true,
            hourlyAdx14,
          });
          paramsEffForPosition = rangeAdaptive.params;
          if (rangeAdaptive.applied) {
            logger.info(`${symbol} 震荡态自适应移动止盈生效 (1h ADX=${hourlyAdx14?.toFixed(1)} <= ${rangeAdaptiveConfig.maxAdx}, scale=${rangeAdaptive.scale.toFixed(2)})`);
          }
        } catch {}
      }
      observeRiskConfiguration(dbClient, { monitor: "trailing_stop", params: paramsEffForPosition, position: logicalPosition,
        observedAt: now, currentPrice, intentNote: logicalPosition.localRow?.intent_note }, symbol);
      
      // 验证数据有效性
      if (![entryPrice, currentPrice, leverage].every(value => Number.isFinite(value) && value > 0)) {
        logger.warn(`${symbol} 数据无效，跳过峰值监控`);
        continue;
      }
      // 最小持仓时长保护：避免刚开仓立即触发移动止盈
      const openedAtMs = logicalPosition.openedAtMs || dbOpenedAtMap.get(symbol) || 0;
      const paramsEffForHold = paramsEffForPosition;
      const minHoldMs = getMinHoldMs(paramsEffForHold, "trailingStop");
      
      // 计算盈利百分比（考虑杠杆）
      const pnlPercent = calculatePnlPercent(entryPrice, currentPrice, side, leverage);
      const observedPnlPercent = pnlPercent;

      // Persist the first observed peak as well as later highs. Only mutate the exact original row/basis.
      // A legacy peak without a timestamp starts one conservative waiting period on first observation.
      let durablePeak = Math.max(0, logicalPosition.peakPnlPercent);
      let durablePeakAt = Number(logicalPosition.localRow?.peak_pnl_at || 0);
      if (logicalPosition.localRow) {
        const saved = await observePositionPeak(dbClient, logicalPosition.localRow, observedPnlPercent, now);
        if (!saved) continue;
        durablePeak = saved.peak;
        durablePeakAt = saved.at;
      }
      
      const trailingOwnership = resolvePositionMonitorOwnership({
        pureRangeExitEnabled,
        intentNote: logicalPosition.localRow?.intent_note,
        openedStrategy: logicalPosition.localRow?.opened_strategy,
      });
      const trailingAutoCloseActive = autoCloseEnabled && trailingOwnership.allowTrailingStop;

      // 获取或初始化盈利历史记录
      let history = positionPnlHistory.get(key);
      if (!history) {
        history = {
          peakPnlPercent: Math.max(pnlPercent, durablePeak),
          lastCheckTime: now,
          checkCount: 0,
          peakHoldSince: durablePeakAt > 0 ? durablePeakAt : now,
        };
        positionPnlHistory.set(key, history);
        logger.info(`${symbol} 开始跟踪峰值盈利${trailingAutoCloseActive ? '和移动止盈' : '（仅更新峰值）'}，初始盈利: ${pnlPercent.toFixed(2)}%`);
      }
      
      // 增加检查次数
      history.checkCount++;
      
      // ===== 核心功能：更新峰值盈利（所有策略共享）=====
      if (logicalPosition.localRow) {
        history.peakPnlPercent = durablePeak;
        history.peakHoldSince = durablePeakAt;
      } else if (observedPnlPercent > history.peakPnlPercent) {
        const oldPeak = history.peakPnlPercent;
        history.peakPnlPercent = observedPnlPercent;
        history.peakHoldSince = now;
        
        logger.info(`${symbol} 更新峰值盈利: ${oldPeak.toFixed(2)}% → ${observedPnlPercent.toFixed(2)}%`);
      }
      
      // 更新最后检查时间
      history.lastCheckTime = now;

      // ===== 可选功能：移动止盈自动平仓（仅通用波段策略）=====
      if (!autoCloseEnabled) {
        // 非波段策略：仅更新峰值，不执行自动平仓
        continue;
      }
      if (!trailingOwnership.allowTrailingStop) {
        pendingTrailingStop.delete(key);
        logger.debug(`${symbol} 持仓归属 ${trailingOwnership.owner}，跳过通用移动止盈`);
        continue;
      }

      if (openedAtMs > 0 && now - openedAtMs < minHoldMs) {
        pendingTrailingStop.delete(key);
        logger.info(`${symbol} 最小持仓时长保护：已持仓 ${Math.floor((now - openedAtMs)/1000)} 秒，暂不执行移动止盈`);
        continue;
      }
      
      // 5. 检查移动止盈条件（3级规则）- 仅波段策略
      // 计算波动率因子（根据ATR百分比）
      let volatilityFactor = 1;
      let atrPercent = 0;
      let trendScore = 0;
      let trendScoreLoaded = false;
      const getTrendScoreOnce = async () => {
        if (!trendScoreLoaded) {
          trendScoreLoaded = true;
          try {
            const trend = await computeTrendStrength(exchangeClient, contract, "1h");
            trendScore = trend.score;
          } catch {}
        }
        return trendScore;
      };
      let minProfitFloor = 3;
      try {
        minProfitFloor = await getRuntimeNumber("MIN_PROFIT_FLOOR_PERCENT", 3);
      } catch {}
      try {
        const cfgEff = paramsEffForPosition;
        const v = await computeVolatility(exchangeClient, contract, cfgEff, "trailingStop");
        volatilityFactor = v.factor;
        atrPercent = v.atrPercent;
        try {
          const trendScoreForPreview = await getTrendScoreOnce();
          const preview = checkTrailingStop(cfgEff, history.peakPnlPercent, pnlPercent, volatilityFactor, trendScoreForPreview, minProfitFloor);
          let extra = "";
          const entry = entryPrice;
          if (preview.stopAt && preview.stopAt > 0) {
            const delta = (preview.stopAt / Math.max(1, leverage)) / 100;
            const priceTarget = side === "long" ? entry * (1 + delta) : entry * (1 - delta);
            extra = `，开仓价: ${entry.toFixed(2)}，预计止盈价位: ${priceTarget.toFixed(2)}`;
          } else {
            const { level1, level2, level3 } = cfgEff.trailingStop;
            const factorT = volatilityFactor > 1 ? volatilityFactor : (trendScoreForPreview >= 0.6 ? Math.max(0.98, 1 - (1 - volatilityFactor) * 0.2) : 1 - (1 - volatilityFactor) * 0.5);
            const trigs = [level1.trigger * factorT, level2.trigger * factorT, level3.trigger * factorT];
            const nextTrig = trigs.find(t => history.peakPnlPercent < t);
            if (nextTrig) {
              const d = (nextTrig / Math.max(1, leverage)) / 100;
              const trigPrice = side === "long" ? entry * (1 + d) : entry * (1 - d);
              extra = `，开仓价: ${entry.toFixed(2)}，下一触发价位: ${trigPrice.toFixed(2)} (触发${nextTrig.toFixed(2)}%)` +
                `（提示：该价位为峰值触发点，需随后回落至止损线才会平仓）`;
            } else {
              extra = `，开仓价: ${entry.toFixed(2)}`;
            }
          }
          logger.info(`${symbol} 移动止盈波动率因子: ${volatilityFactor.toFixed(2)} (ATR ${atrPercent.toFixed(2)}%)${extra}`);
        } catch {
          logger.info(`${symbol} 移动止盈波动率因子: ${volatilityFactor.toFixed(2)} (ATR ${atrPercent.toFixed(2)}%)`);
        }
      } catch (vfErr: any) {
        logger.warn(`${symbol} 计算移动止盈波动率因子失败: ${vfErr.message}`);
      }

      // 使用 trailingStop 配置判断是否触发平仓（应用波动率因子）
      const trendScoreForTrailing = await getTrendScoreOnce();
      const cfgEff = paramsEffForPosition;
      const peakHoldMs = await getRuntimeNumber('TRAILING_PEAK_HOLD_MS', 120000);
      const readyForTrailing = (history.peakHoldSince ?? now) + peakHoldMs <= now;
      const trailingStopResult = checkTrailingStop(cfgEff, history.peakPnlPercent, pnlPercent, volatilityFactor, trendScoreForTrailing, minProfitFloor);
      
      // 调试日志：每10次检查输出一次
      if (history.checkCount % 10 === 0) {
        logger.debug(`${symbol} 移动止盈监控: ${trailingStopResult.description}`);
      }
      
      // 计算回退百分比（绝对值）
      const drawdownPercent = history.peakPnlPercent - pnlPercent;
      
      // 风险优先级：如果接近或已经触达止损阈值，优先留给止损监控执行，跳过移动止盈
      try {
        const paramsEff = paramsEffForPosition;
        if (paramsEff && paramsEff.stopLoss) {
          const levMin = paramsEff.leverageMin;
          const levMax = paramsEff.leverageMax;
          const lowThresholdLev = Math.ceil(levMin + (levMax - levMin) * 0.33);
          const midThresholdLev = Math.ceil(levMin + (levMax - levMin) * 0.67);
          let slThreshold = paramsEff.stopLoss.low;
          if (leverage > midThresholdLev) slThreshold = paramsEff.stopLoss.high;
          else if (leverage > lowThresholdLev) slThreshold = paramsEff.stopLoss.mid;
          const highTh = paramsEff.monitoringConfig?.atr?.highThresholdPercent ?? 5;
          const lowTh = paramsEff.monitoringConfig?.atr?.lowThresholdPercent ?? 2;
          const slFactorHigh = paramsEff.monitoringConfig?.atr?.stopLossFactorHigh ?? 1.2;
          const slFactorLow = paramsEff.monitoringConfig?.atr?.stopLossFactorLow ?? 0.9;
          const adjustedSl = slThreshold * (atrPercent > highTh ? slFactorHigh : atrPercent < lowTh ? slFactorLow : 1);
          const buffer = getStopLossPriorityBuffer(paramsEff); // 小缓冲，避免边界震荡（可配置）
          if (pnlPercent <= adjustedSl + buffer) {
            logger.warn(`${symbol} 接近/触达止损阈值(${adjustedSl.toFixed(2)}%)，优先保留给止损监控，跳过移动止盈`);
            continue;
          }
        }
      } catch (prioErr: any) {
        logger.warn(`${symbol} 评估风险优先级失败: ${prioErr.message}`);
        continue;  // 评估失败时跳过，安全优先
      }

      // 检查是否应该平仓
      if (readyForTrailing && trailingStopResult.shouldClose) {
        // 冷却保护：避免短时间内重复触发
        const cooldownMs = getCooldownMs(cfgEff);
        if (inCooldown(actionKey, cooldownMs, now)) {
          logger.info(`${symbol} 冷却保护：执行冷却中，跳过本次移动止盈`);
          continue;
        }
        const needChecks = await getRuntimeNumber('TRAILING_CONFIRMATION_CHECKS', 3);
        const prev = pendingTrailingStop.get(key) || 0;
        const cur = nextTrailingConfirmation(prev, true, drawdownPercent, trailingStopResult.drawdownNeed ?? 0);
        pendingTrailingStop.set(key, cur);
        if (cur < needChecks) {
          logger.info(`${symbol} 移动止盈确认中 (${cur}/${needChecks})：${trailingStopResult.description}`);
          continue;
        }
        pendingTrailingStop.delete(key);
        // 互斥执行：同一symbol在执行中则跳过，防止并发下单
        const lock = tryAcquireSymbolActionLock(actionKey, "trailing-stop");
        if (!lock) {
          logger.warn(`${symbol} 正在执行其他平仓操作，跳过本次移动止盈`);
          continue;
        }
        logger.info(`${symbol} 移动止盈达成连续确认，执行平仓:`);
        logger.info(`  触发级别: ${trailingStopResult.level}`);
        logger.info(`  ${trailingStopResult.description}`);
        logger.info(`  峰值盈利: ${history.peakPnlPercent.toFixed(2)}%`);
        logger.info(`  当前盈利: ${pnlPercent.toFixed(2)}%`);
        logger.info(`  回退幅度: ${drawdownPercent.toFixed(2)}%`);
        logger.info(`  止损线: ${trailingStopResult.stopAt}%`);
        tradeActionIntents.push(createTradeActionIntent({
          cycleId: options.cycleId,
          symbol,
          side,
          positionUid,
          riskProfile: logicalPosition.riskProfile,
          timeHorizon: logicalPosition.timeHorizon,
          actionKind: "close",
          source: "trailing_stop",
          percentage: 100,
          force: true,
          reasonCode: "trailing_stop",
          message: trailingStopResult.description,
          metadata: {
            pnlPercent,
            peakPnlPercent: history.peakPnlPercent,
            drawdownPercent,
            stopAt: trailingStopResult.stopAt || 0,
            level: trailingStopResult.level,
          },
        }));
        
        // 执行平仓
        let success = false;
        try {
          success = await executeTrailingStopClose(
            symbol,
            side,
            quantity,
            currentPrice,
            leverage,
            pnlPercent,
            history.peakPnlPercent,
            drawdownPercent,
            trailingStopResult.stopAt || 0,
            `${trailingStopResult.level} - ${trailingStopResult.description}`,
            positionUid,
            captureRiskDecisionObservation({ monitor: "trailing_stop", params: paramsEffForPosition,
              position: logicalPosition, observedAt: now, currentPrice, intentNote: logicalPosition.localRow?.intent_note,
              confirmationMode: "hysteresis_reset", state: { atrPercent, volatilityFactor, minHoldMs, cooldownMs,
                confirmationCount: cur, requiredConfirmationCount: needChecks, peakPnlRoiPercent: history.peakPnlPercent,
                pnlRoiPercent: pnlPercent, trailingStopAtRoiPercent: trailingStopResult.stopAt ?? null,
                peakHoldMs, peakHoldSince: history.peakHoldSince ?? null, trendScore: trendScoreForTrailing,
                minProfitFloorRoiPercent: minProfitFloor } })
          );
        } finally {
          releaseSymbolActionLock(lock);
          markCooldown(actionKey);
        }
        
        if (success) {
          logger.info(`${symbol} 移动止盈平仓成功`);
        }
      } else {
        // 中文注释：不立即清零确认计数，避免轻微回撤抖动导致永远停留在 1/3
        // 仅当远离阈值时清零：回撤幅度低于需求的50%时重置
        const prev = pendingTrailingStop.get(key) || 0;
        const need = trailingStopResult.drawdownNeed ?? 0;
        const retained = nextTrailingConfirmation(prev, false, drawdownPercent, need);
        if (retained === 0) pendingTrailingStop.delete(key);
        else pendingTrailingStop.set(key, retained);
        // 每10次检查输出一次调试日志（修复：使用 trailingStopResult 而不是未定义的 thresholdInfo）
        if (history.checkCount % 10 === 0) {
          logger.debug(`${symbol} ${trailingStopResult.level} 监控中: 峰值${history.peakPnlPercent.toFixed(2)}%, 当前${pnlPercent.toFixed(2)}%, 回退${drawdownPercent.toFixed(2)}%`);
        }
      }
    }
    
    // 6. 清理已平仓的记录
    const activeKeys = new Set(logicalPositions.map((position) => position.historyKey));
    
    for (const key of positionPnlHistory.keys()) {
      if (!activeKeys.has(key)) {
        positionPnlHistory.delete(key);
        pendingTrailingStop.delete(key);
        logger.debug(`清理已平仓的记录: ${key}`);
      }
    }
    
  } catch (error: any) {
    logger.error(`移动止盈检查失败: ${error.message}`);
  }
  return tradeActionIntents;
}

/**
 * 启动峰值盈利监控和移动止盈（适用所有策略）
 * - 所有策略：每10秒更新持仓峰值盈利
 * - 波段策略：额外执行自动移动止盈平仓
 */
export function startTrailingStopMonitor() {
  if (isRunning) {
    logger.warn("峰值盈利监控已在运行中");
    return;
  }
  
  const strategy = getTradingStrategy();
  const autoCloseEnabled = isTrailingStopEnabled(); // swing-trend 策略返回 true
  
  isRunning = true;
  
  logger.info("=".repeat(60));
  logger.info("🚀 启动实时峰值监控（持仓 + 账户）");
  logger.info("=".repeat(60));
  logger.info(`  当前策略: ${strategy}`);
  logger.info(`  检查间隔: 10秒`);
  logger.info(``);
  logger.info(`  【持仓峰值监控】`);
  logger.info(`    峰值更新: ✅ 启用（所有策略）`);
  logger.info(`    自动平仓: ${autoCloseEnabled ? '✅ 启用（波段策略）' : '❌ 禁用（由 AI 决策）'}`);
  logger.info(``);
  logger.info(`  【账户净值峰值监控】`);
  logger.info(`    峰值更新: ✅ 启用（所有策略）`);
  logger.info(`    精确记录: 净值创新高时立即写入数据库`);
  logger.info(`    解决问题: 交易周期长导致错过净值峰值`);
  
  if (autoCloseEnabled) {
    const config = getTrailingStopConfig();
    if (config) {
      logger.info(``);
      logger.info(`  【移动止盈规则】（仅波段策略）`);
      logger.info(`    阶段1: ${config.stage1.description}`);
      logger.info(`    阶段2: ${config.stage2.description}`);
      logger.info(`    阶段3: ${config.stage3.description}`);
      logger.info(`    阶段4: ${config.stage4.description}`);
      logger.info(`    阶段5: ${config.stage5.description}`);
    }
  } else {
    logger.info(``);
    logger.info(`  【说明】`);
    logger.info(`    • 持仓：仅更新峰值盈利，不执行自动平仓`);
    logger.info(`    • 账户：精确捕获净值峰值，供 AI 计算回撤`);
    logger.info(`    • 决策：所有平仓决策由 AI 根据峰值数据判断`);
  }
  logger.info("=".repeat(60));
  
  if (process.env.RISK_COORDINATOR_MODE === "true") {
    return;
  }
  runTrailingStopCheck(autoCloseEnabled);
  monitorInterval = setInterval(() => {
    runTrailingStopCheck(autoCloseEnabled);
  }, 10 * 1000);
}

/**
 * 停止移动止盈监控
 */
export function stopTrailingStopMonitor() {
  if (!isRunning) {
    logger.warn("移动止盈监控未在运行");
    return;
  }
  
  isRunning = false;
  
  if (monitorInterval) {
    clearInterval(monitorInterval);
    monitorInterval = null;
  }
  
  positionPnlHistory.clear();
  pendingTrailingStop.clear();
  logger.info("移动止盈监控已停止");
}


