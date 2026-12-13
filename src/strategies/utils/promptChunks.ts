/**
 * 通用提示片段工具
 * 中文注释：抽取系统硬性风控底线与工具清单等通用片段，减少重复与令牌消耗。
 */

import type { StrategyParams } from "../types";

export interface RiskContext {
  intervalMinutes: number;
  maxPositions: number;
  extremeStopLossPercent: number;
  maxHoldingHours: number;
}

/**
 * 系统硬性风控底线片段
 */
export function buildRiskBottomLineChunk(params: StrategyParams, ctx: RiskContext): string {
  return `【硬性风控底线 - 系统强制执行】\n┌─────────────────────────────────────────┐\n│ 单笔亏损 ≤ ${ctx.extremeStopLossPercent}%：强制平仓               │\n│ 持仓时间 ≥ ${ctx.maxHoldingHours}小时：强制平仓             │\n│ 最大杠杆：${params.leverageMax}倍；最大持仓数：${ctx.maxPositions}个 │\n└─────────────────────────────────────────┘\n`;
}

/**
 * 工具清单片段
 */
export function buildToolsChunk(canClosePosition: boolean = true): string {
  const closeTools = canClosePosition ? " / closePosition" : "";
  const emergencyTool = canClosePosition ? " / emergencyStopLoss" : "";
  return `【可用工具】\n• openPosition${closeTools} / cancelOrder\n• getMarketPrice / getTechnicalIndicators / getFundingRate / getOrderBook\n• getAccountBalance / getPositions / getOpenOrders\n• calculateRisk / checkOrderStatus / syncPositions\n• createPriceAlertTask / createIndicatorAlertTask\n• autoSetDynamicRiskRules / setStopLossRules / setTrailingStopRules / setPartialTakeProfitRules / setMonitoringConfig / resetRiskConfigToStrategyDefaults${emergencyTool}\n`;
}
