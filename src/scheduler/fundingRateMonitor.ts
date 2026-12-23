import { createExchangeClient, type FundingRateHistoryPoint } from "../services/exchangeClient";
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
 * 资金费率累计监控器
 *
 * 功能：
 * 1. 追踪每个持仓从开仓到当前的累计资金费率成本
 * 2. 在累计成本达到阈值时发出警告
 * 3. 提供查询接口供 AI 复盘和仪表盘展示
 *
 * 资金费率说明：
 * - 使用交易所历史资金费率的真实结算时间，不假设固定8小时周期
 * - 正费率：多头支付给空头（做多成本）
 * - 负费率：空头支付给多头（做空成本）
 * - 累计费率 = 持仓期间历史结算费率之和；这是估算比例，不是账户资金账单
 */

import { createLogger } from "../utils/loggerUtils";
import { createClient } from "../database/runtimeClient";
import { getFundingRateFromCache } from "../services/cacheTools";
import { getTradingStrategy, getStrategyParams } from "../agents/tradingAgent";
import { getEffectiveProtectionParams } from "../services/riskConfigService";
import { getRuntimeNumber } from "../utils/runtimeConfig";
import { runDecisionOnce } from "./tradingLoop";

const logger = createLogger({ name: "funding-rate-monitor", level: "info" });

const dbClient = createClient({
  url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

/**
 * 持仓资金费率累计记录
 * key: position_uid
 * value: 累计信息
 */
export interface FundingAccumulator {
  symbol: string;
  side: "long" | "short";
  /** 开仓时间戳 */
  openedAt: number;
  /** 累计资金费率百分比（正数=支出，负数=收入） */
  accumulatedPercent: number;
  /** 上次更新时间戳 */
  lastUpdateAt: number;
  /** 实际结算记录数，包含单独的额外结算 */
  settlementCount: number;
  /** 是否已触发警告 */
  warningTriggered: boolean;
  /** 是否已触发严重警告 */
  criticalTriggered: boolean;
  /** 上次触发严重警告时的结算次数 */
  lastCriticalSettlementCount?: number;
}

const DEFAULT_FUNDING_ALERT_COOLDOWN_MS = 4 * 3600_000;
const MIN_NEW_SETTLEMENT_ALERT_GAP_MS = 2 * 3600_000;

/**
 * 持久化检查同一持仓是否近期已发出过资金费率严重告警，防止进程重启或快照抖动导致刷屏。
 */
export async function hasRecentFundingAlert(
  symbol: string,
  side: "long" | "short",
  settlementCount: number,
  cooldownMs = DEFAULT_FUNDING_ALERT_COOLDOWN_MS,
  now = Date.now(),
  reader: Pick<typeof dbClient, "execute"> = dbClient,
): Promise<boolean> {
  try {
    const normalized = normalizeFundingSymbol(symbol);
    const res = await reader.execute({
      sql: `SELECT timestamp, market_analysis
            FROM agent_decisions
            WHERE iteration = -1
              AND market_analysis LIKE '%"trigger":"funding_rate_alert"%'
              AND market_analysis LIKE ?
            ORDER BY id DESC
            LIMIT 5`,
      args: [`%"symbol":"${normalized}"%`],
    });
    for (const row of res.rows) {
      let meta: any = null;
      try {
        meta = JSON.parse(String(row.market_analysis || "{}"));
      } catch {
        continue;
      }
      if (normalizeFundingSymbol(meta?.symbol) !== normalized) continue;
      if (meta?.side && meta.side !== side) continue;
      const ts = Date.parse(String(row.timestamp || ""));
      if (!Number.isFinite(ts)) continue;
      const ageMs = now - ts;
      if (ageMs < 0) continue;
      const prevSettlements = Number(meta?.settlementCount);
      const hasNewSettlement =
        Number.isFinite(prevSettlements) && settlementCount > prevSettlements;
      if (ageMs < MIN_NEW_SETTLEMENT_ALERT_GAP_MS) return true;
      if (!hasNewSettlement && ageMs < cooldownMs) return true;
      return false;
    }
    return false;
  } catch {
    return false;
  }
}

const fundingAccumulators = new Map<string, FundingAccumulator>();


function normalizeFundingSymbol(input: unknown): string {
  return String(input || "").toUpperCase().replace(/[-_]?USDT$/i, "").trim();
}

/**
 * 检查是否启用资金费率监控
 */
function isFundingMonitorEnabled(): boolean {
  const strategy = getTradingStrategy();
  const params = getStrategyParams(strategy);
  return params.monitoringConfig?.fundingRateMonitor?.enabled === true;
}

/**
 * 获取资金费率监控配置
 */
async function getFundingMonitorConfig(symbol: string) {
  const strategy = getTradingStrategy();
  const params = await getEffectiveProtectionParams(getStrategyParams(strategy), symbol);
  return params.monitoringConfig?.fundingRateMonitor ?? {
    enabled: false,
    warningThresholdPercent: -0.5,
    criticalThresholdPercent: -1.0,
    triggerAiReviewOnCritical: false,
  };
}

/**
 * 计算持仓期间的累计资金费率
 *
 * @param symbol - 交易对
 * @param side - 持仓方向
 * @param openedAt - 开仓时间戳
 * @param history - 历史结算时间与小数费率（0.0001 表示 0.01%）
 */
export function calculateAccumulatedFunding(
  symbol: string, side: "long" | "short", openedAt: number,
  history: FundingRateHistoryPoint[], positionUid = `${symbol}:${side}`, now = Date.now(),
): FundingAccumulator {
  const rates = new Map<string, number>();
  for (const point of history) {
    const rawTime = Number(point.t ?? point.time ?? point.timestamp ?? point.fundingTime);
    const timestamp = rawTime < 1e12 ? rawTime * 1000 : rawTime;
    const value = point.realizedRate ?? point.r ?? point.rate ?? point.funding_rate ?? point.fundingRate;
    const rate = Number(value), kind = point.rateType ?? "Regular";
    if (!Number.isSafeInteger(timestamp) || timestamp <= 0 || value === undefined || String(value).trim() === "" || !Number.isFinite(rate) ||
        !["Regular", "Special"].includes(kind)) throw new Error("历史资金费率结算记录无效");
    if (timestamp > openedAt && timestamp <= now) {
      const key = `${timestamp}:${kind}`;
      if (rates.has(key) && rates.get(key) !== rate) throw new Error("同一资金费率结算记录内容冲突");
      rates.set(key, rate);
    }
  }
  const previous = fundingAccumulators.get(positionUid);
  const samePosition = previous?.openedAt === openedAt && previous?.side === side;
  const acc: FundingAccumulator = {
    symbol, side, openedAt, lastUpdateAt: now,
    accumulatedPercent: [...rates.values()].reduce((sum, rate) => sum + (side === "long" ? rate : -rate) * 100, 0),
    settlementCount: rates.size,
    warningTriggered: samePosition ? previous.warningTriggered : false,
    criticalTriggered: samePosition ? previous.criticalTriggered : false,
    lastCriticalSettlementCount: samePosition ? previous.lastCriticalSettlementCount : undefined,
  };
  fundingAccumulators.set(positionUid, acc);
  return acc;
}

/**
 * 执行资金费率监控检查
 *
 * @param positionsSnapshot - 当前持仓快照
 */
export async function runFundingRateCheck(positionsSnapshot?: any[]): Promise<void> {
  if (!isFundingMonitorEnabled()) {
    return;
  }

  try {
    // 从数据库获取当前活跃持仓的开仓时间，避免历史已平仓记录覆盖同币种新仓位
    const dbResult = await dbClient.execute(`
      SELECT position_uid, symbol, side, opened_at
      FROM positions
      WHERE ABS(CAST(quantity AS REAL)) > 0
    `);
    const hasLiveSnapshot = Array.isArray(positionsSnapshot) && positionsSnapshot.length > 0;
    const activeSymbols = hasLiveSnapshot
      ? new Set(positionsSnapshot.filter(p => Math.abs(Number(p.size)) > 0).map(p => normalizeFundingSymbol(p.contract || p.symbol)))
      : null;
    const activeKeys = new Set<string>();
    const client = createExchangeClient();
    const historyCache = new Map<string, FundingRateHistoryPoint[]>();
    const refreshTtlMs = Math.max(60_000, await getRuntimeNumber("FUNDING_RATE_CACHE_TTL_MS", 300_000));
    const alertCooldownMs = Math.max(
      MIN_NEW_SETTLEMENT_ALERT_GAP_MS,
      await getRuntimeNumber("FUNDING_RATE_ALERT_COOLDOWN_MS", DEFAULT_FUNDING_ALERT_COOLDOWN_MS),
    );
    for (const row of dbResult.rows) {
      const symbol = normalizeFundingSymbol(row.symbol);
      if (activeSymbols && !activeSymbols.has(symbol)) continue;
      const side = row.side === "short" ? "short" : "long";
      const openedAt = new Date(String(row.opened_at)).getTime();
      if (!Number.isFinite(openedAt)) continue;
      const positionKey = String(row.position_uid || `${symbol}:${side}:${openedAt}`);
      activeKeys.add(positionKey);
      const cached = fundingAccumulators.get(positionKey);
      if (cached && Date.now() - cached.lastUpdateAt < refreshTtlMs) continue;
      let history = historyCache.get(symbol);
      if (!history) {
        const earliest = Math.min(...dbResult.rows.filter(r => normalizeFundingSymbol(r.symbol) === symbol).map(r => new Date(String(r.opened_at)).getTime()).filter(Number.isFinite));
        history = await client.getFundingRateHistory(`${symbol}_USDT`, { startTime: earliest, endTime: Date.now(), limit: 1000 });
        historyCache.set(symbol, history);
      }
      const currentFundingRate = getFundingRateFromCache(symbol);
      const acc = calculateAccumulatedFunding(symbol, side, openedAt, history, positionKey);

      // 获取监控配置
      const config = await getFundingMonitorConfig(symbol);

      // 检查警告阈值（累计支出超过阈值）
      // 注意：warningThresholdPercent 通常是负数（如-0.5），表示累计支付0.5%时警告
      // acc.accumulatedPercent 正数表示支出，所以需要比较 acc >= -threshold
      if (!acc.warningTriggered && acc.accumulatedPercent >= -config.warningThresholdPercent) {
        acc.warningTriggered = true;
        logger.warn(
          `⚠️ ${symbol} 资金费率警告: 估算支付 ${acc.accumulatedPercent.toFixed(4)}% (${acc.settlementCount}次结算)`
        );
        logger.warn(
          `  当前费率: ${currentFundingRate === null ? "unknown" : (currentFundingRate * 100).toFixed(4) + "%"}, 警告线: ${(-config.warningThresholdPercent).toFixed(2)}%`
        );
      }

      // 检查严重警告阈值（首次达线或新增结算后继续恶化，受持久化冷却保护防止重启刷屏）
      const newSettlementAfterCritical =
        acc.criticalTriggered &&
        typeof acc.lastCriticalSettlementCount === "number" &&
        acc.settlementCount > acc.lastCriticalSettlementCount;
      if (
        acc.accumulatedPercent >= -config.criticalThresholdPercent &&
        (!acc.criticalTriggered || newSettlementAfterCritical)
      ) {
        const recentlyAlerted = await hasRecentFundingAlert(symbol, side, acc.settlementCount, alertCooldownMs);
        acc.criticalTriggered = true;
        acc.lastCriticalSettlementCount = acc.settlementCount;
        if (recentlyAlerted) {
          continue;
        }
        logger.error(
          `🚨 ${symbol} 资金费率严重警告: 估算支付 ${acc.accumulatedPercent.toFixed(4)}% (${acc.settlementCount}次结算)`
        );
        logger.error(
          `  当前费率: ${currentFundingRate === null ? "unknown" : (currentFundingRate * 100).toFixed(4) + "%"}, 严重警告线: ${(-config.criticalThresholdPercent).toFixed(2)}%`
        );

        // 触发 AI 复盘与一次性AI决策（如果配置启用）
        if (config.triggerAiReviewOnCritical) {
          try {
            void runDecisionOnce({
              focusSymbols: [symbol],
              triggerInfo: {
                symbol,
                details: "funding_rate_critical",
                signal: {
                  grade: "risk",
                  metadata: {
                    accumulatedPercent: acc.accumulatedPercent,
                    settlementCount: acc.settlementCount,
                    currentFundingRate,
                  },
                  timestamp: new Date().toISOString(),
                },
              },
            }).catch(error => logger.warn("资金费率 AI 复盘失败", error));
            await triggerAiReview(symbol, acc, currentFundingRate);
            logger.info(`已触发一次性AI决策（资金费率严重告警）: ${symbol}`);
          } catch (e: any) {
            logger.warn(`触发一次性AI决策失败（资金费率严重告警）: ${e?.message || e}`);
          }
        }
      }
    }

    // 仅在数据库确实无该持仓时清理内存累计器，避免瞬时快照抖动清空触发态
    if (dbResult.rows.length > 0 || !hasLiveSnapshot) {
      for (const key of fundingAccumulators.keys()) {
        if (!activeKeys.has(key)) fundingAccumulators.delete(key);
      }
    }
  } catch (error: any) {
    logger.warn(`资金费率监控检查失败: ${error.message}`);
  }
}

/**
 * 触发 AI 复盘（记录到决策表供下次交易周期分析）
 */
async function triggerAiReview(
  symbol: string,
  acc: FundingAccumulator,
  currentFundingRate: number | null
): Promise<void> {
  try {
    const { getChinaTimeISO } = await import("../utils/timeUtils");

    const reviewNote = `【资金费率复盘提醒】${symbol} ${acc.side === "long" ? "做多" : "做空"}
累计资金费率估算（非账户账单）: ${acc.accumulatedPercent.toFixed(4)}%
结算次数: ${acc.settlementCount} 次
当前费率: ${currentFundingRate === null ? "unknown" : (currentFundingRate * 100).toFixed(4) + "%"}
持仓时长: ${((Date.now() - acc.openedAt) / 3600000).toFixed(1)} 小时

建议: 评估是否继续持有该仓位，资金费率成本已显著影响收益。`;

    await dbClient.execute({
      sql: `INSERT INTO agent_decisions
            (timestamp, iteration, market_analysis, decision, actions_taken, account_value, positions_count)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [
        getChinaTimeISO(),
        -1, // 特殊迭代号表示系统触发
        JSON.stringify({
          trigger: "funding_rate_alert",
          symbol,
          side: acc.side,
          accumulatedPercent: acc.accumulatedPercent,
          settlementCount: acc.settlementCount,
          currentFundingRate,
        }),
        reviewNote,
        JSON.stringify([{ action: "ai_review_requested", symbol, reason: "funding_rate_critical" }]),
        0,
        0,
      ],
    });

    logger.info(`已记录 ${symbol} 资金费率复盘提醒到决策日志`);
  } catch (error: any) {
    logger.warn(`记录资金费率复盘提醒失败: ${error.message}`);
  }
}

/**
 * 获取指定持仓的累计资金费率信息
 */
export function getAccumulatedFunding(symbol: string): FundingAccumulator | null {
  return fundingAccumulators.get(symbol) || [...fundingAccumulators.values()].find(acc => acc.symbol === symbol) || null;
}

/**
 * 优先按 positionUid、其次按 symbol+side 精确查询持仓累计资金费率
 */
export function getAccumulatedFundingByPosition(
  positionUid: string,
  symbol: string,
  side: "long" | "short",
): FundingAccumulator | null {
  if (positionUid && fundingAccumulators.has(positionUid)) {
    const exact = fundingAccumulators.get(positionUid)!;
    if (exact.side === side) return exact;
  }
  const normalized = normalizeFundingSymbol(symbol);
  for (const acc of fundingAccumulators.values()) {
    if (normalizeFundingSymbol(acc.symbol) === normalized && acc.side === side) {
      return acc;
    }
  }
  return null;
}

/**
 * 获取所有持仓的累计资金费率信息
 */
export function getAllAccumulatedFunding(): Map<string, FundingAccumulator> {
  return new Map(fundingAccumulators);
}

/**
 * 重置指定持仓的资金费率累计（平仓时调用）
 */
export function resetAccumulatedFunding(symbol: string): void {
  for (const [key, acc] of fundingAccumulators) {
    if (acc.symbol === symbol || key === symbol) fundingAccumulators.delete(key);
  }
}

/**
 * 获取资金费率监控状态摘要（供 API 和仪表盘使用）
 */
export function getFundingMonitorSummary(): {
  enabled: boolean;
  costBasis: "historical_rate_estimate";
  positions: Array<{
    symbol: string;
    side: string;
    accumulatedPercent: number;
    settlementCount: number;
    holdingHours: number;
    warningTriggered: boolean;
    criticalTriggered: boolean;
  }>;
} {
  const enabled = isFundingMonitorEnabled();
  const positions: Array<{
    symbol: string;
    side: string;
    accumulatedPercent: number;
    settlementCount: number;
    holdingHours: number;
    warningTriggered: boolean;
    criticalTriggered: boolean;
  }> = [];

  for (const [positionUid, acc] of fundingAccumulators) {
    positions.push({
      symbol: acc.symbol,
      side: acc.side,
      accumulatedPercent: acc.accumulatedPercent,
      settlementCount: acc.settlementCount,
      holdingHours: (Date.now() - acc.openedAt) / 3600000,
      warningTriggered: acc.warningTriggered,
      criticalTriggered: acc.criticalTriggered,
    });
  }

  return { enabled, costBasis: "historical_rate_estimate", positions };
}
