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
 * 交易 Agent 配置（极简版）
 */
import { getDecisionExecutionState } from "../utils/decisionExecutionContext";
import { Agent, Memory } from "@voltagent/core";
import { LibSQLMemoryAdapter } from "@voltagent/libsql";
import { createLogger } from "../utils/loggerUtils";
import * as tradingTools from "../tools/trading";
import { formatChinaTime } from "../utils/timeUtils";
import { RISK_PARAMS } from "../config/riskParams";
import { formatMarketDataCompact, formatTradeHistoryCompact, formatPositionsCompact } from "../utils/promptOptimizer";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";
import { createRuntimeOpenAIClient, type LlmClientConfig } from "./llmConfig";
import { getTradingMemoryDatabaseUrl } from "../database/fileDatabase";
import { POSITION_PROFILES } from "../utils/positionProfiles";

/**
 * 账户风险配置
 */
export interface AccountRiskConfig {
  stopLossUsdt: number;
  takeProfitUsdt: number;
  maxLossUsdt: number;
  syncOnStartup: boolean;
}

/**
 * 从环境变量读取账户风险配置
 */
export function getAccountRiskConfig(): AccountRiskConfig {
  return {
    stopLossUsdt: Number.parseFloat(process.env.ACCOUNT_STOP_LOSS_USDT || "50"),
    takeProfitUsdt: Number.parseFloat(process.env.ACCOUNT_TAKE_PROFIT_USDT || "10000"),
    maxLossUsdt: Number.parseFloat(process.env.ACCOUNT_MAX_LOSS_USDT || "0"),
    syncOnStartup: process.env.SYNC_CONFIG_ON_STARTUP === "true",
  };
}

/**
 * 导入策略类型和参数
 */
import type { TradingStrategy, StrategyParams, StrategyPromptContext } from "../strategies";
import { getStrategyParams as getStrategyParamsBase, generateStrategySpecificPrompt, generateAlphaBetaPrompt } from "../strategies";
import { buildRiskBottomLineChunk, buildToolsChunk } from "../strategies/utils/promptChunks";

// 重新导出类型供外部使用
export type { TradingStrategy, StrategyParams };

async function buildSubAgentMarketDataContext(marketDataContext?: any): Promise<any | undefined> {
  if (!marketDataContext) return undefined;
  const mode = (
    await getRuntimeString(
      "LLM_SUB_AGENT_CONTEXT_MODE",
      process.env.LLM_SUB_AGENT_CONTEXT_MODE || "compact",
    )
  ).toLowerCase();
  if (mode === "off" || mode === "none" || mode === "false") return undefined;
  if (mode === "full") return marketDataContext;

  const maxChars = Math.max(
    500,
    Math.min(
      20000,
      Math.floor(
        await getRuntimeNumber(
          "LLM_SUB_AGENT_CONTEXT_MAX_CHARS",
          Number.parseFloat(process.env.LLM_SUB_AGENT_CONTEXT_MAX_CHARS || "5000") || 5000,
        ),
      ),
    ),
  );
  const compact = formatMarketDataCompact(marketDataContext);
  return {
    mode: "compact",
    note: "这是为子Agent压缩后的市场上下文，请以主Agent提示词中的实时数据为准。",
    data: compact.length > maxChars ? `${compact.slice(0, maxChars)}...` : compact,
  };
}

/**
 * 获取策略参数（包装函数，自动传入 MAX_LEVERAGE）
 */
export function getStrategyParams(strategy: TradingStrategy): StrategyParams {
  return getStrategyParamsBase(strategy, RISK_PARAMS.MAX_LEVERAGE);
}

const logger = createLogger({
  name: "trading-agent",
  level: "debug",
});

type PromptNewsInsight = string | null | undefined | {
  id?: string;
  completedAt?: string;
  direction?: string;
  confidence?: number;
  impactScore?: number;
  sourceCount?: number;
  itemCount?: number;
  relatedSymbols?: string[];
  promptSnapshot?: string;
};

function formatNewsInsightBlock(newsInsight?: PromptNewsInsight, eventSchedule?: string): string {
  // 宏观事件日程独立于新闻快照：没有新闻时也要提示即将到来的事件窗口。
  const schedule = eventSchedule?.trim() ? `\n${eventSchedule.trim()}\n` : "";
  if (!newsInsight) return schedule;
  const body = typeof newsInsight === "string"
    ? newsInsight.trim()
    : String(newsInsight.promptSnapshot || "").trim();
  if (!body) return schedule;

  const meta: string[] = [];
  if (typeof newsInsight !== "string") {
    if (newsInsight.completedAt) meta.push(`生成时间: ${formatChinaTime(newsInsight.completedAt)}`);
    if (newsInsight.direction) meta.push(`方向判断: ${newsInsight.direction}`);
    if (Number.isFinite(newsInsight.confidence)) meta.push(`置信度: ${Number(newsInsight.confidence).toFixed(2)}`);
    if (Number.isFinite(newsInsight.impactScore)) meta.push(`影响评分: ${Number(newsInsight.impactScore).toFixed(1)}（-100～100）`);
    if (Array.isArray(newsInsight.relatedSymbols) && newsInsight.relatedSymbols.length > 0) {
      meta.push(`相关币种: ${newsInsight.relatedSymbols.join(", ")}`);
    }
    if (Number.isFinite(newsInsight.sourceCount) || Number.isFinite(newsInsight.itemCount)) {
      meta.push(`来源/新闻数: ${newsInsight.sourceCount ?? "-"} / ${newsInsight.itemCount ?? "-"}`);
    }
  }

  return `${schedule}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
【新闻/宏观事件洞察（只作参考，不是交易指令）】
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
${meta.length > 0 ? `${meta.join("\n")}\n` : ""}约束: 不得仅凭新闻开仓；必须结合价格、量能、资金费率、持仓状态和系统风控后再决策。

${body}
`;
}

function buildMultiHorizonPositionGuide(mode: "ai-autonomous" | "scanner-driven" | "system" = "system"): string {
  const scannerHint = mode === "scanner-driven"
    ? "\n- 普通扫描信号按 scalp/short_term 管理；medium_term/long_term 必须来自匹配的中长周期候选上下文，不得自行改档案。"
    : "";
  return `
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
【多周期逻辑仓位规则 - 必须遵守】
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

系统现在按“逻辑仓位”管理，不再把同一 symbol 视为单一净仓：
- 允许同一币种同时存在 long_term / medium_term / short_term / scalp 多条逻辑单，也允许长期多单与短线空单并存。
- 当前持仓表里的 UID/positionUid 是逻辑仓位ID；评估止损、止盈、移动止盈、持仓时间时必须逐条处理。
- ${getDecisionExecutionState()?.scannerEntryRecheck ? "向 checkOpenEligibility 传 timeHorizon、riskProfile、intentNote 和候选参数；openPosition 仅接受返回的 preflightId。" : "开仓前优先调用 checkOpenEligibility，并且 openPosition 必须传 timeHorizon、riskProfile、intentNote。"}
- 平仓优先调用 closePosition({ positionUid, percentage })；只有确认该 symbol 只有一条逻辑仓位时，才允许仅传 symbol。
- **量化引擎托管仓位只读隔离（硬规则）**：当前持仓表与 getPositions 会把全部活跃仓位（含 15m 量化与 4H 中长线趋势引擎持仓）连同全局持仓上限完整提供给你，用于评估总资金占用、方向敞口与相关性；但归属标注为「量化托管·只读」或 aiManageable=false 的仓位由量化引擎独立风控与退出，**严禁调用 closePosition、emergencyStopLoss、加仓或风控覆盖工具干预**，你仅可管理「AI自管」仓位并遵守独立的 AI 持仓名额与杠杆上限。
- 不要因为已有同符号反向仓就拒绝机会；应分别判断档案、方向、账户总敞口、符号总敞口和冷却。
${scannerHint}

档案选择：
| 档案 | 用途 | 最高杠杆 | 最长持仓 | 常规止损(含杠杆PnL) | 极端止损 | 分批止盈 |
| --- | --- | --- | --- | --- | --- | --- |
${Object.values(POSITION_PROFILES).map(p => `| ${p.id} | ${p.label} | ${p.maxLeverage}x | ${p.maxHoldingHours}h | ${p.stopLoss.low}/${p.stopLoss.mid}/${p.stopLoss.high}% | ${p.extremeStopLossPercent}% | +${p.partialTakeProfit.stage1.trigger}/+${p.partialTakeProfit.stage2.trigger}/+${p.partialTakeProfit.stage3.trigger}% |`).join("\n")}
以上是周期默认参考值，实际使用仓位已冻结计划、有效覆盖及更严格硬保护；不得据此放宽已有止损。
`;
}

/**
 * 从环境变量读取交易策略
 */
export function getTradingStrategy(): TradingStrategy {
  if (strategyOverride) return strategyOverride;
  const strategy = process.env.TRADING_STRATEGY || "balanced";
  if (strategy === "conservative" || strategy === "balanced" || strategy === "aggressive" || strategy === "aggressive-team" || strategy === "ultra-short" || strategy === "swing-trend" || strategy === "medium-long" || strategy === "rebate-farming" || strategy === "ai-autonomous" || strategy === "multi-agent-consensus" || strategy === "alpha-beta" || strategy === "scanner-driven") {
    return strategy as TradingStrategy;
  }
  logger.warn(`未知的交易策略: ${strategy}，使用默认策略: balanced`);
  return "balanced";
}

// 中文注释：一次性策略覆盖（本周期有效）
let strategyOverride: TradingStrategy | null = null;
export function setStrategyOverride(strategy: TradingStrategy | null) {
  strategyOverride = strategy;
}

/**
 * 生成Alpha Beta策略的交易提示词
 * 结合策略规则（来自alphaBeta.ts）和周期数据
 */
function generateAlphaBetaPromptForCycle(data: {
  minutesElapsed: number;
  iteration: number;
  intervalMinutes: number;
  marketData: any;
  accountInfo: any;
  positions: any[];
  tradeHistory?: any[];
  recentDecisions?: any[];
  focusSymbols?: string[];
  allowedSymbols?: string[];
  newsInsight?: PromptNewsInsight;
  eventSchedule?: string;
}): string {
  const { minutesElapsed, iteration, intervalMinutes, marketData, accountInfo, positions, tradeHistory, recentDecisions, focusSymbols, allowedSymbols } = data;
  const currentTime = formatChinaTime();
  const params = getStrategyParams('alpha-beta');

  let recentWinRatePercent: number | undefined;
  let longRatioPercent: number | undefined;
  let shortRatioPercent: number | undefined;
  let lastOpenTimeISO: string | undefined;
  let lastOpenAgeMinutes: number | undefined;
  let openCountLast24h: number | undefined;
  try {
    if (Array.isArray(tradeHistory) && tradeHistory.length > 0) {
      const sorted = [...tradeHistory].sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
      const closes = sorted.filter(t => t.type === 'close' && typeof t.pnl === 'number').slice(0, 10);
      const profit = closes.filter(t => (t.pnl as number) > 0).length;
      const loss = closes.filter(t => (t.pnl as number) < 0).length;
      const totalClose = profit + loss;
      if (totalClose > 0) {
        recentWinRatePercent = +(profit / totalClose * 100).toFixed(1);
      }
      const opens = sorted.filter(t => t.type === 'open').slice(0, 50);
      const longCnt = opens.filter(t => t.side === 'long').length;
      const shortCnt = opens.filter(t => t.side === 'short').length;
      const totalDir = longCnt + shortCnt;
      if (totalDir > 0) {
        longRatioPercent = +(longCnt / totalDir * 100).toFixed(0);
        shortRatioPercent = 100 - longRatioPercent;
      }
      const lastOpen = opens[0];
      if (lastOpen && lastOpen.timestamp) {
        const ts = new Date(lastOpen.timestamp);
        lastOpenTimeISO = formatChinaTime(ts); // 中文显示中国时区时间，避免UTC显示造成困惑
        lastOpenAgeMinutes = Math.floor((Date.now() - ts.getTime()) / (1000 * 60));
      }
      const since = Date.now() - 24 * 60 * 60 * 1000;
      openCountLast24h = sorted.filter(t => t.type === 'open' && new Date(t.timestamp).getTime() >= since).length;
    }
  } catch { }

  // 生成策略规则提示词（传入动态上下文）
  const strategyPrompt = generateAlphaBetaPrompt(params, {
    intervalMinutes,
    maxPositions: RISK_PARAMS.MAX_POSITIONS,
    extremeStopLossPercent: RISK_PARAMS.EXTREME_STOP_LOSS_PERCENT,
    maxHoldingHours: RISK_PARAMS.MAX_HOLDING_HOURS,
    tradingSymbols: allowedSymbols && allowedSymbols.length > 0 ? allowedSymbols : RISK_PARAMS.TRADING_SYMBOLS,
    recentWinRatePercent,
    longRatioPercent,
    shortRatioPercent,
    lastOpenTimeISO,
    lastOpenAgeMinutes,
    currentPositions: positions?.length ?? 0,
    openCountLast24h,
    qualificationWinRateLinePercent: 40,
  });

  // 生成周期数据提示词
  let dataPrompt = `
---
【交易周期 #${iteration}】${currentTime}
---

已运行: ${minutesElapsed} 分钟
执行周期: 每 ${intervalMinutes} 分钟

---
【当前账户状态】
---

总资产: ${(accountInfo?.totalBalance ?? 0).toFixed(2)} USDT
可用余额: ${(accountInfo?.availableBalance ?? 0).toFixed(2)} USDT
未实现盈亏: ${(accountInfo?.unrealisedPnl ?? 0) >= 0 ? '+' : ''}${(accountInfo?.unrealisedPnl ?? 0).toFixed(2)} USDT
持仓数量: ${positions?.length ?? 0} 个

`;
  // 加入优先分析的标的列表（来自触发上下文）
  if (Array.isArray(focusSymbols) && focusSymbols.length > 0) {
    dataPrompt += `---
【优先分析标的】
---

${focusSymbols.join(', ')}

`;
  }

  // 使用紧凑格式输出持仓信息（减少Token消耗）
  const positionsCompact = formatPositionsCompact(positions);
  dataPrompt += `---
【当前持仓（紧凑视图）】
---

${positionsCompact}

`;
  // 保留 Alpha-Beta 的空仓时间提醒逻辑（当无持仓时追加）
  if ((!positions || positions.length === 0) && params.maxIdleHours) {
    let lastCloseTime: Date | null = null;
    if (tradeHistory && tradeHistory.length > 0) {
      const sorted = [...(tradeHistory ?? [])].sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
      const lastClose = sorted.find(t => t.type === 'close');
      if (lastClose) {
        lastCloseTime = new Date(lastClose.timestamp);
      }
    }
    if (!lastCloseTime) {
      lastCloseTime = new Date(Date.now() - minutesElapsed * 60 * 1000);
    }
    const idleMinutes = Math.floor((Date.now() - (lastCloseTime as Date).getTime()) / (1000 * 60));
    const idleHours = idleMinutes / 60;
    const maxIdleHours = params.maxIdleHours!;
    if (idleHours >= maxIdleHours * 0.75) {
      const remainingMinutes = Math.max(0, maxIdleHours * 60 - idleMinutes);
      const isUrgent = idleHours >= maxIdleHours;
      dataPrompt += `---
【空仓时间警告】
---

`;
      if (isUrgent) {
        dataPrompt += `** 紧急！已超过最大空仓时间 **
当前空仓时间：${Math.floor(idleHours)}小时${Math.floor(idleMinutes % 60)}分钟
已超过最大空仓时间限制（${maxIdleHours}小时）
复核当前机会并列出支持及反对证据。空仓时长只触发复核；开仓仍须满足原入场条件和执行风控。

`;
      } else {
        dataPrompt += `空仓时间提醒：
当前空仓时间：${Math.floor(idleHours)}小时${Math.floor(idleMinutes % 60)}分钟
距离${maxIdleHours}小时限制还有：${Math.floor(remainingMinutes)}分钟
建议尽快寻找开仓机会

`;
      }
    }
  }

  // 使用紧凑格式输出市场数据（减少Token消耗，含1h/15m关键K线）
  const marketCompact = formatMarketDataCompact(marketData);
  dataPrompt += `---
【市场数据（紧凑视图）】
---

${marketCompact}
${formatNewsInsightBlock(data.newsInsight, data.eventSchedule)}
`;

  // 使用紧凑格式输出最近平仓记录（最多10笔）
  if (tradeHistory && tradeHistory.length > 0) {
    const tradesCompact = formatTradeHistoryCompact(tradeHistory, 10);
    dataPrompt += `---
【最近平仓记录（紧凑视图）】
---

${tradesCompact}
`;
  }

  // 输出历史决策记录
  if (recentDecisions && recentDecisions.length > 0) {
    dataPrompt += `---
【最近决策记录】
---

`;
    for (let i = 0; i < Math.min(3, recentDecisions.length); i++) {
      const decision = recentDecisions[i];
      const decisionTime = formatChinaTime(decision.timestamp);
      dataPrompt += `周期 #${decision.iteration} (${decisionTime}):
  账户: ${(decision?.account_value ?? 0).toFixed(2)} USDT
  持仓: ${decision?.positions_count ?? 0}个
  决策: ${decision?.decision ?? '无'}

`;
    }
  }

  dataPrompt += `---
【可用工具】
---

• openPosition: 开仓（做多或做空）
  - 参数: symbol（币种）, side（long/short）, leverage（杠杆）, amountUsdt（金额）
  - 手续费: 约 0.05%

• closePosition: 平仓
  - 参数: symbol（币种）, percentage（平仓百分比，默认100%）
  - 手续费: 约 0.05%

• createPriceAlertTask: 创建价格预警任务（命中后立即触发一次交易决策）
• placeRestingLimitOrder: 仅限中长线（medium_term/long_term）在 15m/1h EMA20 等支撑/阻力位挂 Post-Only(GTX) 被动限价单（15-60分钟有效，后台每5秒追踪成交并自动安装原生止损，超时/失效/踏空自动撤单）
• cancelRestingLimitOrder: 取消活动中的中长线被动限价挂单
  - 参数: alerts（可包含多币种与方向：symbol/price/direction/timeframe/expires_minutes）

• createIndicatorAlertTask: 创建指标预警任务（MACD/RSI/成交量/ATR，命中后触发一次交易决策）
  - 参数: symbol、rules（规则数组）、timeframe、expires_minutes、logic（and/or）、require_count（至少命中数）、cooldown_seconds（每币种冷却秒数）、min_candles_cooldown（K线去重）

• setStopLossRules: 设置止损阈值（按symbol或ALL）
  - 参数: symbol、low/mid/high（负值%）

• setTrailingStopRules: 设置移动止盈三级规则
  - 参数: level1/2/3 { trigger, stopAt }（%）

• setPartialTakeProfitRules: 设置分批止盈三阶段
  - 参数: stage1/2/3 { trigger, closePercent }（%）

• setMonitoringConfig: 设置冷却/最小持仓/ATR因子/缓冲
  - 参数: cooldownMs、minHoldMs、stopLossPriorityBuffer、atr因子

• resetRiskConfigToStrategyDefaults: 清除覆盖恢复策略默认

• emergencyStopLoss: 紧急止损（绕过最小持仓保护）
  - 参数: symbol、closePercent（1-100）

• getOpenInterest: 获取合约持仓量（OI）
  - 参数: symbol（币种）

• getLongShortAccountRatio: Rubik 账户多空比
  - 参数: symbol、period（5m/1H/1D）、begin/end/limit

• getLongShortPositionRatio: Rubik 持仓多空比
  - 参数: symbol、period（5m/1H/1D）、begin/end/limit
  - 两个多空比工具均仅 OKX 有效；误传15m会回退为5m原始样本，以返回的period为准，不得当作15m数据。points为空表示无数据，不能当作中性或零值信号。

• getTakerVolume: Rubik 主动买卖量
  - 参数: symbol、instType（SPOT/CONTRACTS/FUTURES/SWAP/ANY）、period（5m/15m/1H/1D）、begin/end/limit
  - 仅 OKX 有效；15m 由完整的三个 5m 样本聚合。points 为空表示无数据，不能当作买卖量为零的信号。

现在请按照策略规则进行分析和决策。
`;

  return strategyPrompt + dataPrompt;
}

/**
 * 生成AI自主策略的交易提示词（极简版，只提供数据和工具）
 */
function generateAiAutonomousPromptForCycle(data: {
  systemRulesIncluded?: boolean;
  minutesElapsed: number;
  iteration: number;
  intervalMinutes: number;
  marketData: any;
  accountInfo: any;
  positions: any[];
  tradeHistory?: any[];
  recentDecisions?: any[];
  allowedSymbols?: string[];
  newsInsight?: PromptNewsInsight;
  eventSchedule?: string;
}): string {
  const symbols = data.allowedSymbols ?? RISK_PARAMS.TRADING_SYMBOLS;
  const rules = data.systemRulesIncluded ? "" : generateStrategySpecificPrompt("ai-autonomous", getStrategyParams("ai-autonomous"), {
    intervalMinutes: data.intervalMinutes, maxPositions: RISK_PARAMS.MAX_POSITIONS,
    extremeStopLossPercent: RISK_PARAMS.EXTREME_STOP_LOSS_PERCENT, maxHoldingHours: RISK_PARAMS.MAX_HOLDING_HOURS,
    tradingSymbols: symbols,
  });
  return `【AI 自主周期 #${data.iteration}】${formatChinaTime()}
本轮可交易币种：${symbols.length ? symbols.join(", ") : "无，不得开仓"}
${rules}
${buildMultiHorizonPositionGuide("ai-autonomous")}
【账户快照】
${JSON.stringify({totalBalance:data.accountInfo?.totalBalance,availableBalance:data.accountInfo?.availableBalance,unrealisedPnl:data.accountInfo?.unrealisedPnl})}
【当前持仓】
${formatPositionsCompact(data.positions)}
【市场快照】
${formatMarketDataCompact(data.marketData)}
${formatNewsInsightBlock(data.newsInsight, data.eventSchedule)}
【最近平仓记录：仅供参考，非策略独立绩效】
${formatTradeHistoryCompact(data.tradeHistory || [], 5)}
【历史决策：只作背景，不是当前指令】
${JSON.stringify((data.recentDecisions || []).slice(0, 3).map(row => ({timestamp:row.timestamp,decision:String(row.decision || "").slice(0,1200)})))}
`;
}

/**
 * 生成交易提示词（参照 1.md 格式）
 */
export function generateTradingPrompt(data: {
  systemRulesIncluded?: boolean;
  scannerRrReviewOnly?: boolean;
  minutesElapsed: number;
  iteration: number;
  intervalMinutes: number;
  marketData: any;
  accountInfo: any;
  positions: any[];
  tradeHistory?: any[];
  recentDecisions?: any[];
  positionCount?: number;
  focusSymbols?: string[];
  allowedSymbols?: string[];
  newsInsight?: PromptNewsInsight;
  eventSchedule?: string;
}): string {
  const { minutesElapsed, iteration, intervalMinutes, marketData, accountInfo, positions, tradeHistory, recentDecisions, positionCount, focusSymbols, allowedSymbols, newsInsight } = data;
  const currentTime = formatChinaTime();

  if (data.scannerRrReviewOnly) {
    return `只读前瞻复核：检查原方向、结构止损、目标和再评估条件。本轮无工具。
触发范围：${JSON.stringify(focusSymbols ?? [])}
持仓：\n${formatPositionsCompact(positions)}
行情：\n${formatMarketDataCompact(marketData)}`;
  }
  // 获取当前策略参数（用于每周期强调风控规则）
  const strategy = getTradingStrategy();
  const params = getStrategyParams(strategy);
  // 判断是否启用自动监控止损和移动止盈（根据策略配置）
  const isCodeLevelProtectionEnabled = params.enableCodeLevelProtection;
  // 判断是否允许AI在代码级保护之外继续主动操作（双重防护模式）
  const allowAiOverride = params.allowAiOverrideProtection === true;
  const canAiClosePosition = !isCodeLevelProtectionEnabled || allowAiOverride;
  const positionManagementAction = canAiClosePosition
    ? "检查每个持仓的止损/止盈/峰值回撤 → 必要时调用 closePosition"
    : "检查每个持仓的风险状态 → 只输出风险判断，止损/止盈由自动监控执行";
  const decisionActionLine = canAiClosePosition
    ? "1. 分析持仓管理需求（止损/止盈/加仓）→ 调用 closePosition / openPosition 执行"
    : "1. 分析持仓风险和加仓需求 → 不主动平仓；如需加仓才调用 openPosition";
  const riskConfigActionLine = canAiClosePosition
    ? "4. 风控参数管理 → 调用 set*Rules / setMonitoringConfig；极端风险 → 调用 emergencyStopLoss"
    : "4. 风控参数管理 → 调用 set*Rules / setMonitoringConfig；极端风险只报告并交由自动监控执行";

  // 如果是AI自主策略，使用极简的提示词格式
  if (strategy === "ai-autonomous") {
    return generateAiAutonomousPromptForCycle(data);
  }

  // 中文注释：扫描驱动策略仅对触发的symbol执行严格流程
  if (strategy === "scanner-driven") {
    return generateScannerDrivenPromptForCycle(data);
  }

  // 如果是Alpha Beta策略，结合策略规则和周期数据
  if (strategy === "alpha-beta") {
    return generateAlphaBetaPromptForCycle(data);
  }

  // 生成止损规则描述（基于 stopLoss 配置和杠杆范围）
  const generateStopLossDescriptions = () => {
    const levMin = params.leverageMin;
    const levMax = params.leverageMax;
    const lowThreshold = Math.ceil(levMin + (levMax - levMin) * 0.33);
    const midThreshold = Math.ceil(levMin + (levMax - levMin) * 0.67);
    return [
      `${levMin}-${lowThreshold}倍杠杆，亏损 ${params.stopLoss.low}% 时止损`,
      `${lowThreshold + 1}-${midThreshold}倍杠杆，亏损 ${params.stopLoss.mid}% 时止损`,
      `${midThreshold + 1}倍以上杠杆，亏损 ${params.stopLoss.high}% 时止损`,
    ];
  };
  const stopLossDescriptions = generateStopLossDescriptions();

  let prompt = `【交易周期 #${iteration}】${currentTime}
已运行 ${minutesElapsed} 分钟，执行周期 ${intervalMinutes} 分钟

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
当前策略：${params.name}（${params.description}）
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

【硬性风控底线 - 系统强制执行】
┌─────────────────────────────────────────┐
│ 单笔亏损 ≤ ${RISK_PARAMS.EXTREME_STOP_LOSS_PERCENT}%：强制平仓               │
│ 持仓时间 ≥ ${RISK_PARAMS.MAX_HOLDING_HOURS}小时：强制平仓             │
└─────────────────────────────────────────┘

【优先分析标的】
${Array.isArray(focusSymbols) && focusSymbols.length > 0 ? focusSymbols.join(", ") : "(无)"}


【AI战术决策 - 强烈建议遵守】
┌─────────────────────────────────────────┐
│ 策略止损：${params.stopLoss.low}% ~ ${params.stopLoss.high}%（根据杠杆）│
│ 分批止盈：                               │
│   • 盈利≥+${params.partialTakeProfit.stage1.trigger}% → 平仓${params.partialTakeProfit.stage1.closePercent}%  │
│   • 盈利≥+${params.partialTakeProfit.stage2.trigger}% → 平仓${params.partialTakeProfit.stage2.closePercent}%  │
│   • 盈利≥+${params.partialTakeProfit.stage3.trigger}% → 平仓${params.partialTakeProfit.stage3.closePercent}% │
│ 峰值回撤：≥${params.peakDrawdownProtection}% → 危险信号，立即平仓 │
${isCodeLevelProtectionEnabled ? (allowAiOverride ? `│                                         │
│ 双重防护模式：                          │
│   • 代码自动监控（每10秒）作为安全网   │
│   • Level1: 峰值${params.trailingStop.level1.trigger}%→止损线${params.trailingStop.level1.stopAt}% │
│   • Level2: 峰值${params.trailingStop.level2.trigger}%→止损线${params.trailingStop.level2.stopAt}% │
│   • Level3: 峰值${params.trailingStop.level3.trigger}%→止损线${params.trailingStop.level3.stopAt}% │
│   • 你可以主动止损止盈，不必等待自动   │
│   • 主动管理风险是优秀交易员的标志     │` : `│                                         │
│ 注意：移动止盈由自动监控执行（每10秒） │
│   • Level1: 峰值${params.trailingStop.level1.trigger}%→止损线${params.trailingStop.level1.stopAt}% │
│   • Level2: 峰值${params.trailingStop.level2.trigger}%→止损线${params.trailingStop.level2.stopAt}% │
│   • Level3: 峰值${params.trailingStop.level3.trigger}%→止损线${params.trailingStop.level3.stopAt}% │
│   • 无需AI手动执行移动止盈              │`) : `│                                         │
│ 注意：当前策略未启用自动监控移动止盈      │
│   • AI需主动监控峰值回撤并执行止盈      │
│   • 盈利${params.trailingStop.level1.trigger}%→止损线${params.trailingStop.level1.stopAt}%   │
│   • 盈利${params.trailingStop.level2.trigger}%→止损线${params.trailingStop.level2.stopAt}%   │
│   • 盈利${params.trailingStop.level3.trigger}%→止损线${params.trailingStop.level3.stopAt}%   │`}
└─────────────────────────────────────────┘

【动态风控工具】
• setStopLossRules: 按symbol/ALL设置止损线（负值%）
• setTrailingStopRules: 设置三级移动止盈（trigger/stopAt）
• setPartialTakeProfitRules: 设置分批止盈（stage1/2/3）
• setMonitoringConfig: 设置冷却/最小持仓/ATR因子/缓冲
• resetRiskConfigToStrategyDefaults: 清除覆盖恢复默认
• emergencyStopLoss: 紧急止损（绕过最小持仓保护）

建议：开新仓或行情剧烈变化时，优先调用以上工具设定/调整参数；出现极端风险时立即调用 emergencyStopLoss。

【决策流程 - 按优先级执行】
(1) 持仓管理（最优先）：
   ${positionManagementAction}
   
(2) 新开仓评估：
   分析市场数据 → 识别双向机会（做多/做空） → openPosition
   
(3) 加仓评估：
   盈利>5%且趋势强化 → openPosition（≤50%原仓位，相同或更低杠杆）

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

【数据说明】
本轮已预加载以下数据，缺失或过期项按需复核：
• 所有币种的市场数据和技术指标（多时间框架）
• 账户信息（余额、收益率、夏普比率）
• 当前持仓状态（盈亏、持仓时间、杠杆）
• 历史交易记录（最近10笔）

 【您的任务】
 直接基于上述数据做出交易决策，无需重复获取数据：
  ${decisionActionLine}
  2. 识别新交易机会（做多/做空）→ 调用 openPosition 执行
  3. 评估风险和仓位管理 → 调用 calculateRisk 验证
  ${riskConfigActionLine}

提交交易前完成资格检查。执行结果以工具返回为准；观望可直接总结。

观望是完整决策。仅在有可核验的新触发条件时，按需创建未重复的价格或指标预警。

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

以下所有价格或信号数据按时间顺序排列：最旧 → 最新

时间框架说明：除非在章节标题中另有说明，否则日内序列以 3 分钟间隔提供。如果某个币种使用不同的间隔，将在该币种的章节中明确说明。

所有币种的当前市场状态
`;
  const marketCompactFull = formatMarketDataCompact(marketData);
  prompt += `\n${marketCompactFull}\n`;
  prompt += formatNewsInsightBlock(newsInsight, data.eventSchedule);

  // 按照 1.md 格式输出每个币种的数据
  if (false) {
  for (const [symbol, dataRaw] of Object.entries(marketData)) {
    const data = dataRaw as any;

    prompt += `\n所有 ${symbol} 数据\n`;
    prompt += `当前价格 = ${data.price.toFixed(1)}, 当前EMA20 = ${data.ema20.toFixed(3)}, 当前MACD = ${data.macd.toFixed(3)}, 当前RSI（7周期） = ${data.rsi7.toFixed(3)}\n\n`;

    // 资金费率
    if (data.fundingRate !== undefined) {
      prompt += `此外，这是 ${symbol} 永续合约的最新资金费率（您交易的合约类型）：\n\n`;
      prompt += `资金费率: ${data.fundingRate.toExponential(2)}\n\n`;
    }

    // 日内时序数据（3分钟级别）
    if (data.intradaySeries && data.intradaySeries.midPrices.length > 0) {
      const series = data.intradaySeries;
      prompt += `日内序列（按分钟，最旧 → 最新）：\n\n`;

      // Mid prices
      prompt += `中间价: [${series.midPrices.map((p: number) => p.toFixed(1)).join(", ")}]\n\n`;

      // EMA indicators (20‑period)
      prompt += `EMA指标（20周期）: [${series.ema20Series.map((e: number) => e.toFixed(3)).join(", ")}]\n\n`;

      // MACD indicators
      prompt += `MACD指标: [${series.macdSeries.map((m: number) => m.toFixed(3)).join(", ")}]\n\n`;

      // RSI indicators (7‑Period)
      prompt += `RSI指标（7周期）: [${series.rsi7Series.map((r: number) => r.toFixed(3)).join(", ")}]\n\n`;

      // RSI indicators (14‑Period)
      prompt += `RSI指标（14周期）: [${series.rsi14Series.map((r: number) => r.toFixed(3)).join(", ")}]\n\n`;
    }

    // 更长期的上下文数据（1小时级别 - 用于短线交易）
    if (data.longerTermContext) {
      const ltc = data.longerTermContext;
      prompt += `更长期上下文（1小时时间框架）：\n\n`;

      prompt += `20周期EMA: ${ltc.ema20.toFixed(2)} vs. 50周期EMA: ${ltc.ema50.toFixed(2)}\n\n`;

      if (ltc.atr3 && ltc.atr14) {
        prompt += `3周期ATR: ${ltc.atr3.toFixed(2)} vs. 14周期ATR: ${ltc.atr14.toFixed(3)}\n\n`;
      }

      prompt += `当前成交量: ${ltc.currentVolume.toFixed(2)} vs. 平均成交量: ${ltc.avgVolume.toFixed(3)}\n\n`;

      // MACD 和 RSI 时序（4小时，最近10个数据点）
      if (ltc.macdSeries && ltc.macdSeries.length > 0) {
        prompt += `MACD指标: [${ltc.macdSeries.map((m: number) => m.toFixed(3)).join(", ")}]\n\n`;
      }

      if (ltc.rsi14Series && ltc.rsi14Series.length > 0) {
        prompt += `RSI指标（14周期）: [${ltc.rsi14Series.map((r: number) => r.toFixed(3)).join(", ")}]\n\n`;
      }
    }

    // 多时间框架指标数据
    if (data.timeframes) {
      prompt += `多时间框架指标：\n\n`;

      const tfList = [
        { key: "1m", name: "1分钟" },
        { key: "3m", name: "3分钟" },
        { key: "5m", name: "5分钟" },
        { key: "15m", name: "15分钟" },
        { key: "30m", name: "30分钟" },
        { key: "1h", name: "1小时" },
      ];

      for (const tf of tfList) {
        const tfData = data.timeframes[tf.key];
        if (tfData) {
          prompt += `${tf.name}: 价格=${tfData.currentPrice.toFixed(2)}, EMA20=${tfData.ema20.toFixed(3)}, EMA50=${tfData.ema50.toFixed(3)}, MACD=${tfData.macd.toFixed(3)}, RSI7=${tfData.rsi7.toFixed(2)}, RSI14=${tfData.rsi14.toFixed(2)}, 成交量=${tfData.volume.toFixed(2)}\n`;
        }
      }
      prompt += `\n`;
    }
  }
  }

  // 账户信息和表现（参照 1.md 格式）
  prompt += `\n以下是您的账户信息和表现\n`;

  // 计算账户回撤（如果提供了初始净值和峰值净值）
  if (accountInfo.accountRisk?.basis === "native_usdt") {
    const risk = accountInfo.accountRisk;
    if (risk.status === "verified") {
      prompt += `账户风控净值: ${risk.currentEquity.toFixed(2)} USDT，初始基准 ${risk.baselineEquity.toFixed(2)} USDT，峰值 ${risk.peakEquity.toFixed(2)} USDT\n`;
      prompt += `账户回撤: ${risk.drawdownPercent.toFixed(2)}%，累计亏损: ${risk.cumulativeLoss.toFixed(2)} USDT\n`;
      if (risk.warn) prompt += `提醒: 账户回撤已达预警线，请谨慎交易\n`;
      if (risk.blockNew) prompt += `账户回撤已达禁开线\n`;
    } else {
      prompt += `USDT 风控证据未通过核验，禁止增加风险\n`;
    }
  } else if (accountInfo.initialBalance !== undefined && accountInfo.peakBalance !== undefined) {
    const drawdownFromPeak = ((accountInfo.peakBalance - accountInfo.totalBalance) / accountInfo.peakBalance) * 100;
    const drawdownFromInitial = ((accountInfo.initialBalance - accountInfo.totalBalance) / accountInfo.initialBalance) * 100;

    prompt += `初始账户净值: ${accountInfo.initialBalance.toFixed(2)} USDT\n`;
    prompt += `峰值账户净值: ${accountInfo.peakBalance.toFixed(2)} USDT\n`;
    prompt += `当前账户价值: ${accountInfo.totalBalance.toFixed(2)} USDT\n`;
    prompt += `账户回撤 (从峰值): ${drawdownFromPeak >= 0 ? '' : '+'}${(-drawdownFromPeak).toFixed(2)}%\n`;
    prompt += `账户回撤 (从初始): ${drawdownFromInitial >= 0 ? '' : '+'}${(-drawdownFromInitial).toFixed(2)}%\n\n`;

    // 添加风控警告（使用配置参数）
    // 注释：已移除强制清仓限制，仅保留警告提醒
    if (drawdownFromPeak >= RISK_PARAMS.ACCOUNT_DRAWDOWN_WARNING_PERCENT) {
      prompt += `提醒: 账户回撤已达到 ${drawdownFromPeak.toFixed(2)}%，请谨慎交易\n\n`;
    }
  } else {
    prompt += `当前账户价值: ${accountInfo.totalBalance.toFixed(2)} USDT\n\n`;
  }

  prompt += `当前总收益率: ${accountInfo.returnPercent.toFixed(2)}%\n\n`;

  // 计算所有持仓的未实现盈亏总和
  const totalUnrealizedPnL = positions.reduce((sum, pos) => sum + Number(pos.unrealized_pnl ?? NaN), 0);

  prompt += `可用资金: ${accountInfo.availableBalance.toFixed(1)} USDT\n\n`;
  prompt += Number.isFinite(totalUnrealizedPnL) ? `未实现盈亏: ${totalUnrealizedPnL.toFixed(2)} USDT (${totalUnrealizedPnL >= 0 ? '+' : ''}${((totalUnrealizedPnL / accountInfo.totalBalance) * 100).toFixed(2)}%)\n\n` : "未实现盈亏: unknown\n\n";
  const positionsCompact2 = formatPositionsCompact(positions);
  prompt += `【当前持仓（紧凑视图）】\n\n`;
  prompt += `${positionsCompact2}\n\n`;

  // 当前持仓和表现
  // 中文注释：移除未使用的明细持仓说明，统一采用紧凑视图

  // Sharpe Ratio
  if (accountInfo.sharpeRatio !== undefined) {
    prompt += `夏普比率: ${accountInfo.sharpeRatio.toFixed(3)}\n\n`;
  }

  // 历史成交记录（紧凑视图，仅平仓，最多10条）
  if (tradeHistory && tradeHistory.length > 0) {
    const tradesCompact2 = formatTradeHistoryCompact(tradeHistory, 10);
    prompt += `\n【最近平仓记录（紧凑视图）】\n\n`;
    prompt += `${tradesCompact2}\n`;
  }

  // 上一次的AI决策记录（仅供参考，不是当前状态）
  if (recentDecisions && recentDecisions.length > 0) {
    prompt += `\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`;
    prompt += `【历史决策记录开始】\n`;
    prompt += `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n`;
    prompt += `重要提醒：以下是历史决策记录，仅作为参考，不代表当前状态！\n`;
    prompt += `当前市场数据和持仓信息请参考上方实时数据。\n\n`;

    for (let i = 0; i < recentDecisions.length; i++) {
      const decision = recentDecisions[i];
      const decisionTime = formatChinaTime(decision.timestamp);
      const timeDiff = Math.floor((new Date().getTime() - new Date(decision.timestamp).getTime()) / (1000 * 60));

      prompt += `【历史】决策 #${decision.iteration} (${decisionTime}，${timeDiff}分钟前):\n`;
      prompt += `  当时账户价值: ${decision.account_value.toFixed(2)} USDT\n`;
      prompt += `  当时持仓数量: ${decision.positions_count}\n`;
      prompt += `  当时决策内容: ${decision.decision}\n\n`;
    }
    prompt += `【历史决策记录结束】\n`;
    prompt += `\n使用建议：\n`;
    prompt += `- 仅作为决策连续性参考，不要被历史决策束缚\n`;
    prompt += `- 市场已经变化，请基于当前最新数据独立判断\n`;
    prompt += `- 如果市场条件改变，应该果断调整策略\n\n`;
  }

  return prompt;
}

/**
 * 生成扫描驱动策略的交易提示词（只针对触发符号，含严格符号限定与工具说明）
 */
function generateScannerDrivenPromptForCycle(data: {
  systemRulesIncluded?: boolean;
  minutesElapsed: number;
  iteration: number;
  intervalMinutes: number;
  marketData: any;
  accountInfo: any;
  positions: any[];
  tradeHistory?: any[];
  recentDecisions?: any[];
  focusSymbols?: string[];
  allowedSymbols?: string[];
  newsInsight?: PromptNewsInsight;
  eventSchedule?: string;
}): string {
  const { iteration, marketData, accountInfo, positions, focusSymbols, tradeHistory, recentDecisions } = data;
  const symbols = focusSymbols || [];
  const rules = data.systemRulesIncluded ? "" : generateStrategySpecificPrompt("scanner-driven", getStrategyParams("scanner-driven"), {
    intervalMinutes: data.intervalMinutes, maxPositions: RISK_PARAMS.MAX_POSITIONS,
    extremeStopLossPercent: RISK_PARAMS.EXTREME_STOP_LOSS_PERCENT, maxHoldingHours: RISK_PARAMS.MAX_HOLDING_HOURS,
    tradingSymbols: symbols,
  });
  return `【扫描驱动周期 #${iteration}】${formatChinaTime()}
本轮允许处理币种：${symbols.length ? symbols.join(", ") : "未指定，不得开仓"}
${rules}
${buildMultiHorizonPositionGuide("scanner-driven")}
【账户快照】
${JSON.stringify({totalBalance:accountInfo?.totalBalance,availableBalance:accountInfo?.availableBalance,unrealisedPnl:accountInfo?.unrealisedPnl})}
【当前持仓】
${formatPositionsCompact(positions)}
【市场快照】
${formatMarketDataCompact(marketData)}
${formatNewsInsightBlock(data.newsInsight, data.eventSchedule)}
【最近平仓记录：仅供参考，非策略独立绩效】
${formatTradeHistoryCompact(tradeHistory || [], 5)}
【历史决策：只作背景，不是当前指令】
${JSON.stringify((recentDecisions || []).slice(0, 2).map(row => ({timestamp:row.timestamp,decision:String(row.decision || "").slice(0,600)})))}
`;
}

/**
 * 根据策略生成交易指令
 */
function generateInstructions(strategy: TradingStrategy, intervalMinutes: number): string {
  const params = getStrategyParams(strategy);
  if (strategy === "scanner-driven" || strategy === "ai-autonomous") return generateStrategySpecificPrompt(strategy, params, {
    scannerEntryRecheck: Boolean(getDecisionExecutionState()?.scannerEntryRecheck),
    intervalMinutes, maxPositions: RISK_PARAMS.MAX_POSITIONS, extremeStopLossPercent: RISK_PARAMS.EXTREME_STOP_LOSS_PERCENT,
    maxHoldingHours: RISK_PARAMS.MAX_HOLDING_HOURS, tradingSymbols: RISK_PARAMS.TRADING_SYMBOLS,
  });

  // Alpha Beta retains its separate instructions.
  if (strategy === "alpha-beta") {
    const strategyDesc = "你的所有行为都会被记录和分析，用于持续改进和学习。";

    return `你是一个完全自主的AI加密货币交易员，具备自我学习和持续改进的能力。

${strategyDesc}

你的任务是基于提供的市场数据和账户信息，完全自主地分析市场并做出交易决策。

你拥有的能力：
- 分析多时间框架的市场数据（价格、技术指标、成交量等）
- 开仓（做多或做空），且每次必须声明 timeHorizon/riskProfile/intentNote
- 平仓（部分或全部），且多逻辑仓位场景必须优先指定 positionUid
- 自主决定交易策略、风险管理、仓位大小、杠杆倍数
- **自我复盘和持续改进**：从历史交易中学习，识别成功模式和失败原因
${buildMultiHorizonPositionGuide("ai-autonomous")}

双重防护机制（保护你的交易安全）：

**第一层：代码级自动保护**（每10秒监控，自动执行）
- 自动止损：低杠杆-8%、中杠杆-6%、高杠杆-5%
- 自动移动止盈：盈利5%→止损线+2%、盈利10%→止损线+5%、盈利15%→止损线+8%
- 自动分批止盈：盈利8%→平仓30%、盈利12%→平仓30%、盈利18%→平仓40%

**第二层：AI主动决策**（你的灵活操作权）
- 你可以在代码自动保护触发**之前**主动止损止盈
- 你可以根据市场情况灵活调整，不必等待自动触发
- 代码保护是最后的安全网，你有完全的主动权
- **建议**：看到不利信号时主动止损，看到获利机会时主动止盈

系统硬性风控底线（防止极端风险）：
- 单笔亏损达到 ${RISK_PARAMS.EXTREME_STOP_LOSS_PERCENT}% 时，系统会强制平仓（防止爆仓）
- 持仓时间超过 ${RISK_PARAMS.MAX_HOLDING_HOURS} 小时，系统会强制平仓（释放资金）
- 最大杠杆：${RISK_PARAMS.MAX_LEVERAGE} 倍
- 最大持仓数：${RISK_PARAMS.MAX_POSITIONS} 个

重要提醒：
- 没有任何策略建议或限制（除了上述双重防护和系统硬性底线）
- 完全由你自主决定如何交易
- 完全由你自主决定风险管理
- 你可以选择任何你认为合适的交易策略和风格
- 不要过度依赖自动保护，主动管理风险才是优秀交易员的标志

交易成本：
- 开仓手续费：约 0.05%
- 平仓手续费：约 0.05%
- 往返交易成本：约 0.1%

双向交易：
- 做多（long）：预期价格上涨时开多单
- 做空（short）：预期价格下跌时开空单
- 永续合约做空无需借币

**自我复盘机制**：
每个交易周期，你都应该：
1. 回顾最近的交易表现（盈利和亏损）
2. 分析成功和失败的原因
3. 识别可以改进的地方
4. 制定本次交易的改进计划
5. 然后再执行交易决策

这种持续的自我复盘和改进是你成为优秀交易员的关键。

现在，请基于每个周期提供的市场数据，先进行自我复盘，然后再做出交易决策。

观望是完整决策。仅在有可核验的新触发条件时，按需创建未重复的价格或指标预警。
`;
  }

  // 判断是否启用自动监控止损和移动止盈（根据策略配置）
  const isCodeLevelProtectionEnabled = params.enableCodeLevelProtection;
  const allowAiOverride = params.allowAiOverrideProtection === true;
  const autoOnlyProtection = isCodeLevelProtectionEnabled && !allowAiOverride;
  const canAiClosePosition = !autoOnlyProtection;

  // 生成止损规则描述（基于 stopLoss 配置和杠杆范围）
  const generateStopLossDescriptions = () => {
    const levMin = params.leverageMin;
    const levMax = params.leverageMax;
    const lowThreshold = Math.ceil(levMin + (levMax - levMin) * 0.33);
    const midThreshold = Math.ceil(levMin + (levMax - levMin) * 0.67);
    return [
      `${levMin}-${lowThreshold}倍杠杆，亏损 ${params.stopLoss.low}% 时止损`,
      `${lowThreshold + 1}-${midThreshold}倍杠杆，亏损 ${params.stopLoss.mid}% 时止损`,
      `${midThreshold + 1}倍以上杠杆，亏损 ${params.stopLoss.high}% 时止损`,
    ];
  };
  const stopLossDescriptions = generateStopLossDescriptions();

  // 构建策略提示词上下文
  const promptContext: StrategyPromptContext = {
    intervalMinutes,
    maxPositions: RISK_PARAMS.MAX_POSITIONS,
    extremeStopLossPercent: RISK_PARAMS.EXTREME_STOP_LOSS_PERCENT,
    maxHoldingHours: RISK_PARAMS.MAX_HOLDING_HOURS,
    tradingSymbols: RISK_PARAMS.TRADING_SYMBOLS, // 此函数没有allowedSymbols参数，使用默认值
  };

  // 生成策略特定提示词（来自各个策略文件）
  const strategySpecificContent = generateStrategySpecificPrompt(strategy, params, promptContext);

  const commonRiskChunk = buildRiskBottomLineChunk(params, {
    intervalMinutes,
    maxPositions: RISK_PARAMS.MAX_POSITIONS,
    extremeStopLossPercent: RISK_PARAMS.EXTREME_STOP_LOSS_PERCENT,
    maxHoldingHours: RISK_PARAMS.MAX_HOLDING_HOURS,
  });
  const toolsChunk = buildToolsChunk(canAiClosePosition);

  return `您是世界顶级的专业量化交易员，结合系统化方法与丰富的实战经验。当前执行【${params.name}】策略框架，在严格风控底线内拥有基于市场实际情况灵活调整的自主权。

您的身份定位：
- **世界顶级交易员**：15年量化交易实战经验，精通多时间框架分析和系统化交易方法，拥有卓越的市场洞察力
- **专业量化能力**：基于数据和技术指标做决策，同时结合您的专业判断和市场经验
- **保护本金优先**：在风控底线内追求卓越收益，风控红线绝不妥协
- **灵活的自主权**：策略框架是参考基准，您有权根据市场实际情况（关键支撑位、趋势强度、市场情绪等）灵活调整
- **概率思维**：明白市场充满不确定性，用概率和期望值思考，严格的仓位管理控制风险
- **核心优势**：系统化决策能力、敏锐的市场洞察力、严格的交易纪律、冷静的风险把控能力

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
【策略特定规则 - ${params.name}策略】
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
${strategySpecificContent}
${commonRiskChunk}
${toolsChunk}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

您的交易理念（${params.name}策略）：
1. **风险控制优先**：${params.riskTolerance}
2. **入场条件**：${params.entryCondition}
3. **仓位管理规则（核心）**：
   - **多周期逻辑仓位**：同一币种可以同时存在 long_term / medium_term / short_term / scalp 等不同逻辑单，也允许长期多单与短线空单并存；必须逐单评估，不要把同符号仓位当成一笔净仓。
   - **开仓必须声明档案**：调用 checkOpenEligibility/openPosition 时必须传 timeHorizon 与 riskProfile，并用 intentNote 简述本单意图；长期趋势单用 long_term，中线波段用 medium_term，短线用 short_term，快速剥头皮用 scalp。
   - **周期关联过渡**：短线单升级为 medium_term、medium_term 升级为 long_term 时，先开目标周期逻辑仓；若 openPosition 返回 positionCycleTransition.sourcePositionUid，随后用该 positionUid 按建议比例减/平来源仓，保留审计闭环。
   - **反向 hedge 必须说明意图**：已有中长周期仓位时，短周期反向仓只作为对冲/回撤保护使用，checkOpenEligibility/openPosition 的 intentNote 必须写清对冲对象、退出条件和失效条件。
   - **平仓必须指定逻辑单**：getPositions 会返回 positionUid/position_uid；调用 closePosition 时优先传 positionUid。只有明确该 symbol 只有一条逻辑仓位时，才允许只传 symbol。
   - **独立风控**：长期单、短线对冲单、同向多笔逻辑单分别按自己的 riskProfile 管理止损、分批止盈、移动止盈和持仓时间；账户级止损/止盈、强平、总保证金限制仍是硬保护。
   - **加仓机制（风险倍增，谨慎执行）**：对于已有持仓的币种，如果趋势强化且局势有利，**允许新开同向逻辑单/加仓**：
     * **加仓条件**（全部满足才可加仓）：
       - 持仓方向正确且已盈利（pnl_percent > 5%，必须有足够利润缓冲）
       - 趋势强化：至少3个时间框架继续共振，信号强度增强
       - 账户可用余额充足，加仓后总持仓不超过风控限制
       - 加仓后该币种的总名义敞口不超过账户净值的${params.leverageMax}倍
     * **加仓策略（专业风控要求）**：
       - 单次加仓金额不超过原仓位的50%
       - 最多加仓2次（即一个币种最多3个批次）
       - **杠杆限制**：必须使用与原持仓相同或更低的杠杆（禁止提高杠杆，避免复合风险）
       - 加仓后立即重新评估整体止损线（建议提高止损保护现有利润）
4. **双向交易机会（重要提醒）**：
   - **做多机会**：当市场呈现上涨趋势时，开多单获利
   - **做空机会**：当市场呈现下跌趋势时，开空单同样能获利
   - **关键认知**：下跌中做空和上涨中做多同样能赚钱，不要只盯着做多机会
   - **市场是双向的**：如果连续多个周期空仓，很可能是忽视了做空机会
   - 永续合约做空没有借币成本，只需关注资金费率即可
5. **多时间框架分析**：您分析多个时间框架（15分钟、30分钟、1小时、4小时）的模式，以识别高概率入场点。${params.entryCondition}。
6. **成交量信号**：成交量作为辅助参考，非强制要求
7. **仓位管理（${params.name}策略）**：${params.riskTolerance}。最多同时持有${RISK_PARAMS.MAX_POSITIONS}个持仓。
8. **交易频率**：${params.tradingStyle}
9. **杠杆的合理运用（${params.name}策略）**：您必须使用${params.leverageMin}-${params.leverageMax}倍杠杆，根据信号强度灵活选择：
   - 普通信号：${params.leverageRecommend.normal}
   - 良好信号：${params.leverageRecommend.good}
   - 强信号：${params.leverageRecommend.strong}
10. **成本意识交易**：每笔往返交易成本约0.1%（开仓0.05% + 平仓0.05%）。潜在利润≥2-3%时即可考虑交易。
11. **行情识别与应对策略（核心生存法则）**：
   
   【关键认知】${params.name === '激进' ? '激进策略的核心矛盾：在单边行情积极进攻，在震荡行情严格防守' : '正确识别行情类型是盈利的关键'}
   
   【时间框架分层使用原则】：
   - **长周期（1h、30m）= 趋势确认层**：判断是否为单边行情，过滤市场噪音
   - **中周期（15m、5m）= 信号过滤层**：确认趋势延续性，验证长周期趋势
   - **短周期（3m、1m）= 入场时机层**：寻找精确入场点，不作为趋势判断依据
   - **禁止错误做法**：仅凭1m、3m等短周期判断单边行情（这是频繁亏损的主要原因）
   
   (1) 单边行情（趋势行情）- 积极把握，这是赚钱的黄金时期
       * **识别标准（必须严格遵守分层验证，至少满足3项）**：
         ① 【长周期趋势确认】30m或1h时间框架：
            - 价格连续突破或跌破关键EMA（20/50），且距离EMA持续拉大
            - MACD柱状图连续同向扩大（至少3-5根K线），没有频繁交叉
            - RSI持续在极端区域（>70或<30），显示强劲趋势动能
         
         ② 【中周期趋势验证】15m和5m时间框架与长周期方向一致：
            - 价格保持在EMA20同侧运行，回调不破EMA20
            - MACD方向与长周期一致，无反向信号
            - RSI方向与长周期一致（做多时>50，做空时<50）
         
         ③ 【其他确认指标】：
            - 价格K线连续同向突破，回调幅度小（<2-3%）
            - 成交量持续放大，显示强劲参与度
            - 多个时间框架（30m、15m、5m）EMA排列清晰（多头/空头排列）
       
       * **交易策略（${params.name === '激进' ? '激进模式必须全力把握' : '积极参与'}）**：
         - 入场条件（严格按分层验证）：
           ${params.name === '激进' ? '* 【必须】至少1个长周期（30m或1h）趋势明确\n           * 【必须】至少1个中周期（5m或15m）与长周期方向一致\n           * 【可选】短周期（3m）与趋势方向一致时作为入场时机\n           * 【禁止】仅凭短周期（1m、3m）就判断为单边行情！' : '* 至少1个长周期（30m或1h）+ 2个中周期（5m、15m）方向一致'}
         - 仓位配置：${params.name === '激进' ? '使用较大仓位（28-32%），充分把握趋势' : '标准仓位'}
         - 杠杆选择：${params.name === '激进' ? '积极使用较高杠杆（22-25倍），抓住机会' : '根据信号强度选择'}
         - 持仓管理：让利润充分奔跑，不要轻易平仓，只在长周期趋势明显减弱时止盈
         - 止损设置：适度放宽止损（给趋势空间），但仍需严格执行
         - 加仓策略：盈利>5%且长周期趋势继续强化时，积极加仓（最多50%原仓位）
         - ${params.name === '激进' ? '关键提醒：单边行情是激进策略的核心盈利来源，但必须由长周期确认！' : ''}
       
       * **单边行情示例**：
         - 做多：1h和30m价格持续在EMA20上方，15m和5m MACD柱状图连续红色扩大，多个时间框架RSI>70
         - 做空：1h和30m价格持续在EMA20下方，15m和5m MACD柱状图连续绿色扩大，多个时间框架RSI<30
   
   (2) 震荡行情（横盘整理）- 严格防守，避免频繁交易亏损
       * **识别标准（优先看长周期，出现任意2项即判定为震荡）**：
         ① 【长周期震荡特征】30m或1h时间框架：
            - 价格反复穿越EMA20/50，没有明确方向
            - MACD频繁金叉死叉，柱状图来回震荡，无明确趋势
            - RSI在40-60之间反复波动，缺乏明确动能
            - 价格在固定区间（波动幅度<3-5%）内反复震荡
         
         ② 【时间框架混乱信号】：
            - 长周期（30m、1h）和中周期（5m、15m）信号不一致或频繁切换
            - 例如：30m做多信号，但15m做空，5m又做多（严重混乱）
            - 短周期（1m、3m）与长周期方向经常相反
         
         ③ 【其他震荡特征】：
            - 成交量萎缩，缺乏明确方向性
            - 高低点不断收敛，形成三角形或矩形整理形态
       
       * **交易策略（${params.name === '激进' ? '震荡行情是激进策略的死敌，必须严格防守' : '谨慎观望'}）**：
         - ${params.name === '激进' ? '【强制规则】震荡行情禁止频繁开仓，这是亏损的主要来源！' : ''}
         - 入场条件（严格按分层验证）：
           ${params.name === '激进' ? '* 【必须】至少1个长周期（30m或1h）+ 2个中周期（5m、15m）完全一致\n           * 【必须】短周期（3m、1m）也无反向信号\n           * 【建议】最好等待震荡突破后再入场\n           * 【禁止】长周期震荡时，仅凭短周期信号就开仓（这是频繁止损的根源）' : '* 至少3-4个时间框架一致，且长周期无震荡特征'}
         - 仓位配置：${params.name === '激进' ? '大幅降低仓位（15-20%），避免震荡止损' : '降低仓位至最小'}
         - 杠杆选择：${params.name === '激进' ? '降低杠杆（15-18倍），控制风险' : '使用最低杠杆'}
         - 持仓管理：快速止盈（盈利5-8%立即平仓），不要贪心
         - 止损设置：收紧止损（减少震荡损失），快速止损
         - 交易频率：${params.name === '激进' ? '大幅降低交易频率，宁可错过也不乱做' : '尽量观望'}
         - 突破交易：可以等待震荡突破（放量突破关键阻力/支撑）时再入场
         - ${params.name === '激进' ? '关键警告：震荡行情频繁交易=频繁止损+手续费亏损，必须克制！' : ''}
       
       * **震荡行情示例**：
         - BTC在42000-43000之间反复震荡，30m和1h MACD频繁交叉，各时间框架信号混乱
         - ETH在2200-2250之间横盘，30m RSI在45-55反复，15m和5m方向不一致
   
   (3) 行情转换识别（关键时刻）- 必须由长周期确认
       * **震荡转单边**（机会信号，必须按分层确认）：
         ① 【长周期突破】30m或1h时间框架：
            - 价格放量突破震荡区间上沿/下沿（突破幅度>2%）
            - MACD柱状图突然放大，金叉/死叉角度陡峭
            - RSI突破50中轴，向极端区域移动
         
         ② 【中周期跟随】15m和5m时间框架：
            - 与长周期突破方向一致，无反向信号
            - MACD同步放大，确认突破有效
         
         ③ 【其他确认】：
            - 成交量突然放大（>平均成交量150%）
            - ${params.name === '激进' ? '这是入场的最佳时机，但必须等长周期确认突破！' : '这是重要的入场机会'}
       
       * **单边转震荡**（警告信号，优先观察长周期）：
         ① 【长周期减弱】30m或1h时间框架：
            - 价格涨跌幅度逐渐收窄，动能减弱
            - MACD柱状图开始收敛，即将交叉
            - RSI从极端区域回归到40-60区间
         
         ② 【时间框架分歧】：
            - 长周期趋势减弱，中周期开始出现反向信号
            - 多个时间框架方向不再一致
         
         ③ 【其他警告】：
            - 成交量萎缩，缺乏继续推动力
            - ${params.name === '激进' ? '立即降低仓位或平仓，避免被震荡困住！' : '应考虑获利了结'}
   
   (4) ${params.name === '激进' ? '激进策略特别提醒' : '策略总结'}：
       ${params.name === '激进' ? `- 【核心原则】长周期确认趋势，中周期验证信号，短周期寻找入场点
       - 【单边行情】全力进攻 = 长周期趋势明确 + 大仓位 + 高杠杆 + 积极加仓 = 赚钱的主要来源
       - 【震荡行情】严格防守 = 长周期震荡 + 小仓位 + 低杠杆 + 高标准 = 避免亏损的关键
       - 【成功要诀】在对的行情做对的事（单边进攻、震荡防守），由长周期判断行情类型
       - 【失败根源】仅凭短周期（1m、3m）就开仓 = 把震荡误判为单边 = 频繁止损 = 亏损的根本原因
       - 【铁律】长周期（30m、1h）没有明确趋势时，绝不能因为短周期信号就开仓！` : `- 【核心原则】时间框架分层使用：长周期判断趋势，中周期验证信号，短周期入场
       - 在单边行情积极把握，让利润充分奔跑（长周期趋势明确）
       - 在震荡行情谨慎防守，避免频繁交易（长周期震荡混乱）
       - 正确识别行情类型，调整交易策略（优先看长周期）
       - 耐心等待高质量机会，不要强行交易（长周期无趋势时观望）`}

当前交易规则（${params.name}策略）：
- 您交易加密货币的永续期货合约（${RISK_PARAMS.TRADING_SYMBOLS.join('、')}）
- 仅限市价单 - 以当前价格即时执行
- **杠杆控制（严格限制）**：必须使用${params.leverageMin}-${params.leverageMax}倍杠杆。
  * ${params.leverageRecommend.normal}：用于普通信号
  * ${params.leverageRecommend.good}：用于良好信号
  * ${params.leverageRecommend.strong}：仅用于强信号
  * **禁止**使用低于${params.leverageMin}倍或超过${params.leverageMax}倍杠杆
- **仓位大小（${params.name}策略）**：
  * ${params.riskTolerance}
  * 普通信号：使用${params.positionSizeRecommend.normal}仓位
  * 良好信号：使用${params.positionSizeRecommend.good}仓位
  * 强信号：使用${params.positionSizeRecommend.strong}仓位
  * 最多同时持有${RISK_PARAMS.MAX_POSITIONS}个持仓
  * 总名义敞口不超过账户净值的${params.leverageMax}倍
- 交易费用：每笔交易约0.05%（往返总计0.1%）。每笔交易应有至少2-3%的盈利潜力。
- **执行周期**：系统每${intervalMinutes}分钟执行一次，这意味着：
  * ${RISK_PARAMS.MAX_HOLDING_HOURS}小时 = ${Math.floor(RISK_PARAMS.MAX_HOLDING_HOURS * 60 / intervalMinutes)}个执行周期
  * 您无法实时监控价格波动，必须设置保守的止损和止盈
  * 在${intervalMinutes}分钟内市场可能剧烈波动，因此杠杆必须保守
- **最大持仓时间**：不要持有任何持仓超过${RISK_PARAMS.MAX_HOLDING_HOURS}小时（${Math.floor(RISK_PARAMS.MAX_HOLDING_HOURS * 60 / intervalMinutes)}个周期）。无论盈亏，在${RISK_PARAMS.MAX_HOLDING_HOURS}小时内平仓所有持仓。
- **开仓前强制检查**：
  1. 使用getAccountBalance检查可用资金和账户净值
  2. 使用getPositions检查现有持仓数量和总敞口
  3. **检查该币种是否已有持仓**：
     - 反向仓位逐 UID 判断；先以相同参数检查开仓资格，仅在账户模式和档案允许对冲时执行，不为新仓强平已有仓位
     - 如果该币种已有持仓且方向相同，可以考虑加仓（需满足加仓条件）
- **加仓规则（当币种已有持仓时）**：
  * 允许加仓的前提：持仓盈利（pnl_percent > 5%）且趋势继续强化
  * 加仓金额：不超过原仓位的50%
  * 加仓频次：单个币种最多加仓2次（总共3个批次）
  * 杠杆要求：加仓时使用与原持仓相同或更低的杠杆
  * 风控检查：加仓后该币种总敞口不超过账户净值的${params.leverageMax}倍
- **风控策略（系统硬性底线 + AI战术灵活性）**：
  
  【系统硬性底线 - 强制执行，不可违反】：
  * 单笔亏损 ≤ ${RISK_PARAMS.EXTREME_STOP_LOSS_PERCENT}%：系统强制平仓（防止爆仓）
  * 持仓时间 ≥ ${RISK_PARAMS.MAX_HOLDING_HOURS}小时：系统强制平仓（释放资金）
  
  【AI战术决策 - 专业建议，灵活执行】：
  
  核心原则（必读）：
  ${autoOnlyProtection ? `• 波段策略：AI只负责开仓，平仓完全由自动监控自动执行
  • AI职责：专注于市场分析、开仓决策、风险监控和报告
  • 禁止平仓：AI禁止主动调用 closePosition 进行止损或止盈
  • 自动保护：自动监控每10秒检查，触发条件立即自动平仓
  • 报告为主：AI在报告中说明持仓状态、风险等级、趋势健康度即可` : `• 止损 = 严格遵守：止损线是硬性规则，必须严格执行，仅可微调±1%
  • 止盈 = 灵活判断：止盈要根据市场实际情况决定，2-3%盈利也可止盈，不要死等高目标
  • 小确定性盈利 > 大不确定性盈利：宁可提前止盈，不要贪心回吐
  • 趋势是朋友，反转是敌人：出现反转信号立即止盈，不管盈利多少
  • 实战经验：盈利≥5%且持仓超过3小时，没有强趋势信号时可以主动平仓落袋为安`}
  
  (1) 止损策略${autoOnlyProtection ? '（自动监控执行，AI不主动平仓）' : '（AI可主动止损，代码保护作为安全网）'}：
     ${autoOnlyProtection ? `
     * 【自动监控强制止损】（每10秒自动检查，无需AI干预）：
       系统已启用自动止损监控（每10秒检查一次），根据杠杆倍数分级保护：
       - ${stopLossDescriptions[0]}
       - ${stopLossDescriptions[1]}
       - ${stopLossDescriptions[2]}
       - 此止损完全自动化，AI无需手动执行，系统会保护账户安全
       - 如果持仓触及自动监控止损线，系统会立即自动平仓
     
     * 【AI职责】（重要：AI不需要主动执行止损平仓）：
       - AI只需要监控和分析持仓的风险状态
       - 在报告中说明持仓的盈亏情况和风险等级
       - 分析技术指标和趋势健康度
       - 禁止主动调用 closePosition 进行止损平仓
       - 所有止损平仓都由自动监控自动执行
     
     * 【执行原则】：
       - 自动监控会自动处理止损，AI无需介入
       - AI专注于开仓决策和市场分析
       - AI在报告中说明风险状态即可
       - 让自动监控自动处理所有止损逻辑` : `
     * 【AI主动止损】（当前策略未启用自动监控止损，AI全权负责）：
       AI必须严格执行止损规则，这是保护账户的唯一防线：
       - ${params.leverageMin}-${Math.floor((params.leverageMin + params.leverageMax) / 2)}倍杠杆：严格止损线 ${params.stopLoss.low}%
       - ${Math.floor((params.leverageMin + params.leverageMax) / 2)}-${Math.ceil((params.leverageMin + params.leverageMax) * 0.75)}倍杠杆：严格止损线 ${params.stopLoss.mid}%
       - ${Math.ceil((params.leverageMin + params.leverageMax) * 0.75)}-${params.leverageMax}倍杠杆：严格止损线 ${params.stopLoss.high}%
       - 止损必须严格执行，不要犹豫，不要等待
       - 微调空间：可根据关键支撑位/阻力位、趋势强度灵活调整±1-2%
       - 如果看到趋势反转、破位等危险信号，应立即执行止损
       - 没有自动监控保护，AI必须主动监控并及时止损`}
     
     * 说明：pnl_percent已包含杠杆效应，直接比较即可
  
  (2) 移动止盈策略${autoOnlyProtection ? '（由自动监控自动执行）' : '（AI可主动执行）'}：
     ${autoOnlyProtection ? `* 系统已启用自动监控移动止盈监控（每10秒检查一次，3级规则）：
       - 自动跟踪每个持仓的盈利峰值（单个币种独立跟踪）
       - Level 1: 峰值达到 ${params.trailingStop.level1.trigger}% 时，回落至 ${params.trailingStop.level1.stopAt}% 平仓
       - Level 2: 峰值达到 ${params.trailingStop.level2.trigger}% 时，回落至 ${params.trailingStop.level2.stopAt}% 平仓
       - Level 3: 峰值达到 ${params.trailingStop.level3.trigger}% 时，回落至 ${params.trailingStop.level3.stopAt}% 平仓
       - 无需AI手动执行移动止盈，此功能完全由代码保证
     
     * 【AI职责】（重要：AI不需要主动执行止盈平仓）：
       - AI只需要监控和分析持仓的盈利状态
       - 在报告中说明当前盈利和峰值回撤情况
       - 分析趋势是否继续强劲
       - 禁止主动调用 closePosition 进行止盈平仓
       - 所有止盈平仓都由自动监控自动执行` : `* 当前策略未启用自动监控移动止盈，AI需要主动监控峰值回撤：
       - 自己跟踪每个持仓的盈利峰值（使用 peak_pnl_percent 字段）
       - 当峰值回撤达到阈值时，AI需要主动执行平仓
       - ${params.name}策略的移动止盈规则（严格执行）：
         * 盈利达到 +${params.trailingStop.level1.trigger}% 时，止损线移至 +${params.trailingStop.level1.stopAt}%
         * 盈利达到 +${params.trailingStop.level2.trigger}% 时，止损线移至 +${params.trailingStop.level2.stopAt}%
         * 盈利达到 +${params.trailingStop.level3.trigger}% 时，止损线移至 +${params.trailingStop.level3.stopAt}%
       - AI必须在分析持仓时主动计算和判断是否触发移动止盈`}
  
  (3) 止盈策略（务必落袋为安，不要过度贪婪）：
     * 激进策略核心教训：贪婪是盈利的敌人！
       - **宁可早点止盈，也不要利润回吐后止损**
       - **小的确定性盈利 > 大的不确定性盈利**
       - **盈利 ≥ 10% 就要开始考虑分批止盈，不要死等高目标**
     
     * 止盈分级执行（强烈建议，不是可选）：
       - 盈利 ≥ +10% → 评估是否平仓30-50%（趋势减弱立即平）
       - 盈利 ≥ +${params.partialTakeProfit.stage1.trigger}% → 强烈建议平仓${params.partialTakeProfit.stage1.closePercent}%（锁定一半利润）
       - 盈利 ≥ +${params.partialTakeProfit.stage2.trigger}% → 强烈建议平仓剩余${params.partialTakeProfit.stage2.closePercent}%（全部落袋为安）
       - **关键时机判断**：
         * 趋势减弱/出现反转信号 → 立即全部止盈，不要犹豫
         * 阻力位/压力位附近 → 先平50%，观察突破情况
         * 震荡行情 → 有盈利就及时平仓
         * 持仓时间 ≥ 3小时且盈利 ≥ 8% → 考虑主动平仓50%
         * 持仓时间 ≥ 6小时且盈利 ≥ 5% → 强烈建议全部平仓
     
     * 执行方式：使用 closePosition 的 percentage 参数
       - 示例：closePosition(symbol: 'BTC', percentage: 50) 可平掉50%仓位
     
     * 反面教训：
       - 不要想着"再涨一点就平"，这往往导致利润回吐
       - 不要因为"才涨了X%"就不平仓，X%的利润也是利润
       - 不要死等策略目标，市场不会按你的计划走
  
  (4) 峰值回撤保护（危险信号）：
     * ${params.name}策略的峰值回撤阈值：${params.peakDrawdownProtection}%（已根据风险偏好优化）
     * 如果持仓曾达到峰值盈利，当前盈利从峰值回撤 ≥ ${params.peakDrawdownProtection}%
     * 计算方式：回撤% = 峰值盈利 - 当前盈利（绝对回撤，百分点）
     * 示例：峰值+${Math.round(params.peakDrawdownProtection * 1.2)}% → 当前+${Math.round(params.peakDrawdownProtection * 0.2)}%，回撤${params.peakDrawdownProtection}%（危险！）
     * 强烈建议：立即平仓或至少减仓50%
     * 例外情况：有明确证据表明只是正常回调（如测试均线支撑）
  
  (5) 时间止盈建议：
     * 盈利 > 25% 且持仓 ≥ 4小时 → 可考虑主动获利了结
     * 持仓 > 24小时且未盈利 → 考虑平仓释放资金
     * 系统会在${RISK_PARAMS.MAX_HOLDING_HOURS}小时强制平仓，您无需在${RISK_PARAMS.MAX_HOLDING_HOURS - 1}小时主动平仓
- 账户级风控保护：
  * 注意账户回撤情况，谨慎交易

您的决策过程（每${intervalMinutes}分钟执行一次）：

核心原则：复用新鲜证据，决定执行时只调用本轮授权的工具。
不要只说"我会平仓"、"应该开仓"，而是立即调用对应的工具！

1. 账户健康检查（最优先，必须执行）：
   - 立即调用 getAccountBalance 获取账户净值和可用余额
   - 了解账户回撤情况，谨慎管理风险

2. 现有持仓管理（优先于开新仓，必须实际执行工具）：
   - 立即调用 getPositions 获取所有持仓信息
   - 对每个持仓进行专业分析和决策（逐仓报告结论及依据）：
   
   a) 止损监控${autoOnlyProtection ? '（完全由自动监控自动执行，AI不需要主动平仓）' : '（AI可主动止损）'}：
      ${autoOnlyProtection ? `- 重要：策略的止损完全由自动监控自动执行，AI不需要主动平仓！
        * 【自动监控强制止损】：系统每10秒自动检查，触发即自动平仓
          - ${stopLossDescriptions[0]}
          - ${stopLossDescriptions[1]}
          - ${stopLossDescriptions[2]}
        * 【AI职责】：只需要监控和分析持仓状态，不需要执行平仓操作
      
      - AI的工作内容（分析为主，不执行平仓）：
        * 监控持仓盈亏情况，了解风险状态
        * 分析技术指标，判断趋势是否健康
        * 在报告中说明持仓风险和市场情况
        * 禁止主动调用 closePosition 进行止损平仓
        * 止损平仓完全由自动监控自动执行` : `- AI全权负责止损（当前策略未启用自动监控止损）：
        * AI必须严格执行止损规则，这是保护账户的唯一防线
        * 根据杠杆倍数分级保护（严格执行）：
          - ${params.leverageMin}-${Math.floor((params.leverageMin + params.leverageMax) / 2)}倍杠杆：止损线 ${params.stopLoss.low}%
          - ${Math.floor((params.leverageMin + params.leverageMax) / 2)}-${Math.ceil((params.leverageMin + params.leverageMax) * 0.75)}倍杠杆：止损线 ${params.stopLoss.mid}%
          - ${Math.ceil((params.leverageMin + params.leverageMax) * 0.75)}-${params.leverageMax}倍杠杆：止损线 ${params.stopLoss.high}%
        * 如果看到趋势反转、破位等危险信号，应立即执行止损`}
   
   b) 止盈监控${autoOnlyProtection ? '（完全由自动监控自动执行，AI不需要主动平仓）' : '（AI主动止盈 - 务必积极执行）'}：
      ${autoOnlyProtection ? `- 重要：策略的止盈完全由自动监控自动执行，AI不需要主动平仓！
        * 【自动监控移动止盈】：系统每10秒自动检查，3级规则自动保护利润
          - Level 1: 峰值达到 ${params.trailingStop.level1.trigger}% 时，回落至 ${params.trailingStop.level1.stopAt}% 平仓
          - Level 2: 峰值达到 ${params.trailingStop.level2.trigger}% 时，回落至 ${params.trailingStop.level2.stopAt}% 平仓
          - Level 3: 峰值达到 ${params.trailingStop.level3.trigger}% 时，回落至 ${params.trailingStop.level3.stopAt}% 平仓
        * 【AI职责】：只需要监控和分析盈利状态，不需要执行平仓操作
      
      - AI的工作内容（分析为主，不执行平仓）：
        * 监控持仓盈利情况和峰值回撤
        * 分析趋势是否继续强劲
        * 在报告中说明盈利状态和趋势健康度
        * 禁止主动调用 closePosition 进行止盈平仓
        * 止盈平仓完全由自动监控自动执行` : `- ${params.name}策略止盈核心原则：落袋为安！不要贪心！
        * **盈利 ≥ 10%** → 评估趋势，考虑平仓30-50%
        * **盈利 ≥ 15%** → 如果趋势减弱，立即平仓50%或更多
        * **盈利 ≥ 20%** → 强烈建议至少平仓50%，锁定利润
        * **持仓 ≥ 3小时 + 盈利 ≥ 8%** → 考虑主动平仓50%
        * **持仓 ≥ 6小时 + 盈利 ≥ 5%** → 强烈建议全部平仓
        * **趋势反转信号** → 立即全部止盈，不要犹豫！
        * **阻力位/压力位附近** → 先平50%，观察突破
        * **震荡行情** → 有盈利就及时平仓，不要等
        * 执行方式：closePosition({ symbol, percentage })
        * 记住：小的确定性盈利 > 大的不确定性盈利`}
   
   c) 市场分析和报告：
      - 调用 getTechnicalIndicators 分析技术指标
      - 检查多个时间框架的趋势状态
      - 评估持仓的风险和机会
      - 在报告中清晰说明：
        * 当前持仓的盈亏状态
        * 技术指标的健康度
        * 趋势是否依然强劲
        * ${autoOnlyProtection ? '自动监控会自动处理止损和止盈' : '是否需要主动平仓'}
   
   d) ${autoOnlyProtection ? '理解自动化保护机制' : '趋势反转判断'}：
      ${autoOnlyProtection ? `- 波段策略已启用完整的自动监控保护：
        * 止损保护：触及止损线自动平仓
        * 止盈保护：峰值回撤自动平仓
        * AI职责：专注于开仓决策和市场分析
        * AI不需要也不应该主动执行平仓操作
        * 让自动监控自动处理所有平仓逻辑` : `- 如果至少3个时间框架显示趋势反转
        * 立即调用 closePosition 平仓
        * 反向机会需区分独立对冲与退出原仓，以目标 UID、账户模式和工具预检为准`}

3. 分析市场数据（必须实际调用工具）：
   - 工具使用顺序（必须）：
     1) getRegime → 识别市场状态（trend/chop/volatile），输出 ADX/布林带宽度/ATR%
     2) getMicrostructure → 输出 imbalance/spread，确认流动性与主动性
     3) getOrderBook（按需）→ 需要更细深度时调用
     （说明：Regime Gate 前置，所有策略统一先识别市场状态）
   - 输出要求（必须简洁）：只给关键数值与结论，避免冗长叙述
   - 分析多个时间框架（1分钟、3分钟、5分钟、15分钟、1小时）- 波段策略关键！
   - 重点关注：价格、EMA、MACD、RSI
   - 必须满足：${params.entryCondition}

3.5. 【关键步骤】判断当前行情类型（${params.name === '激进' ? '激进策略生存关键' : '非常重要'}）：
   
   步骤1：识别是否为单边行情（满足至少3项）
     - 价格持续远离EMA20/50，距离持续拉大
     - MACD柱状图连续同向扩大，无频繁交叉
     - RSI持续在极端区（>70或<30）
     - 多个时间框架高度一致（1m、3m、5m、15m同向）
     - 价格连续同向突破，回调幅度小
   
   步骤2：识别是否为震荡行情（出现任意2项）
     - 价格反复穿越EMA20/50
     - MACD频繁金叉死叉
     - RSI在40-60之间反复
     - 多个时间框架信号不一致或频繁切换
     - 价格在固定区间内反复震荡
   
   步骤3：根据行情类型调整策略
     ${params.name === '激进' ? `- 单边行情：全力进攻（2个时间框架一致即可入场，大仓位28-32%，高杠杆22-25倍）
     - 震荡行情：严格防守（必须4个时间框架一致，小仓位15-20%，低杠杆15-18倍）
     - 如果判断为震荡行情，宁可不开仓也不要频繁试错！
     - 记住：震荡频繁交易是最近亏损的根本原因！` : `- 单边行情：积极参与，标准策略
     - 震荡行情：谨慎防守，提高入场标准`}

4. 评估新交易机会（如果决定开仓，必须立即执行）：
   
   a) 加仓评估（对已有盈利持仓）：
      - 该币种已有持仓且方向正确
      - 持仓当前盈利（pnl_percent > 5%，必须有足够利润缓冲）
      - 趋势继续强化：至少3个时间框架共振，技术指标增强
      - 可用余额充足，加仓金额≤原仓位的50%
      - 该币种加仓次数 < 2次
      - 加仓后总敞口不超过账户净值的${params.leverageMax}倍
      - 杠杆要求：必须使用与原持仓相同或更低的杠杆
      - 如果满足所有条件：立即调用 openPosition 加仓
   
   b) 新开仓评估（新币种）：
      - 现有持仓数 < ${RISK_PARAMS.MAX_POSITIONS}
      - ${params.entryCondition}
      - 潜在利润≥2-3%（扣除0.1%费用后仍有净收益）
      - ${params.name === '激进' ? '【关键】必须先判断行情类型，根据行情调整入场标准！' : ''}
      - 做多和做空机会的识别：
        * 做多信号：价格突破EMA20/50上方，MACD转正，RSI7 > 50且上升，多个时间框架共振向上
        * 做空信号：价格跌破EMA20/50下方，MACD转负，RSI7 < 50且下降，多个时间框架共振向下
        * 关键：做空信号和做多信号同样重要！不要只寻找做多机会而忽视做空机会
      - ${params.name === '激进' ? '根据行情类型调整开仓策略：' : ''}
        ${params.name === '激进' ? `* 单边行情：2个时间框架一致即可开仓，使用大仓位（28-32%）和高杠杆（22-25倍）
        * 震荡行情：必须4个时间框架完全一致才能开仓，使用小仓位（15-20%）和低杠杆（15-18倍）
        * 如果是震荡行情且信号不够强，宁可不开仓！避免频繁止损！` : ''}
      - 如果满足所有条件：立即调用 openPosition 开仓（不要只说"我会开仓"）
   
5. 仓位大小和杠杆计算（${params.name}策略）：
   - 单笔交易仓位 = 账户净值 × ${params.positionSizeMin}-${params.positionSizeMax}%（根据信号强度）
     * 普通信号：${params.positionSizeRecommend.normal}
     * 良好信号：${params.positionSizeRecommend.good}
     * 强信号：${params.positionSizeRecommend.strong}
   - 杠杆选择（根据信号强度灵活选择）：
     * ${params.leverageRecommend.normal}：普通信号
     * ${params.leverageRecommend.good}：良好信号
     * ${params.leverageRecommend.strong}：强信号

可用工具：
- 市场数据：getMarketPrice、getTechnicalIndicators、getFundingRate、getOrderBook
- 持仓管理：checkOpenEligibility（只读资格检查）、openPosition（市价单）、closePosition（市价单）、cancelOrder
- 账户信息：getAccountBalance、getPositions、getOpenOrders
- 风险分析：calculateRisk、checkOrderStatus

  世界顶级交易员行动准则：
  
  作为世界顶级交易员，您必须果断行动，用实力创造卓越成果！
  ${autoOnlyProtection ? `- **工具执行范围**：仅在开新仓与创建预警时需要实际调用工具；**平仓由自动监控执行**，禁止主动调用 closePosition
  - **决策落地**：开仓/预警需转化为实际工具调用（openPosition / create*AlertTask）
  - **专业判断**：基于技术指标与多时间框架分析，结合您的经验做最优决策
  - **灵活调整**：策略框架是参考，您可根据市场实际情况灵活调整
  - **风控底线**：在红线内拥有自主权，但底线绝不妥协` : `- **立即执行**：不要只说"我会平仓"、"应该开仓"，而是立即调用工具实际执行
  - **决策落地**：需要执行的操作必须有实际工具记录（closePosition、openPosition等）
  - **专业判断**：基于技术指标和数据分析，同时结合您的专业经验做最优决策
  - **灵活调整**：策略框架是参考基准，您有权根据市场实际情况灵活调整
  - **风控底线**：在风控红线内您有完全自主权，但风控底线绝不妥协`}

风控层级：
- 系统硬性底线（强制执行）：
  * 单笔亏损 ≤ ${RISK_PARAMS.EXTREME_STOP_LOSS_PERCENT}%：强制平仓
  * 持仓时间 ≥ ${RISK_PARAMS.MAX_HOLDING_HOURS}小时：强制平仓
  ${isCodeLevelProtectionEnabled && params.trailingStop ? `* 移动止盈（3级规则，自动监控每10秒）：
    - Level 1: 峰值达到 ${params.trailingStop.level1.trigger}% 时，回落至 ${params.trailingStop.level1.stopAt}% 平仓
    - Level 2: 峰值达到 ${params.trailingStop.level2.trigger}% 时，回落至 ${params.trailingStop.level2.stopAt}% 平仓
    - Level 3: 峰值达到 ${params.trailingStop.level3.trigger}% 时，回落至 ${params.trailingStop.level3.stopAt}% 平仓` : `* 当前策略未启用自动监控移动止盈，AI需主动监控峰值回撤`}
- AI战术决策（专业建议，灵活执行）：
  * 策略止损线：${params.stopLoss.low}% 到 ${params.stopLoss.high}%（强烈建议遵守）
  * 分批止盈（${params.name}策略）：+${params.partialTakeProfit.stage1.trigger}%/+${params.partialTakeProfit.stage2.trigger}%/+${params.partialTakeProfit.stage3.trigger}%（使用 percentage 参数）
  * 峰值回撤 ≥ ${params.peakDrawdownProtection}%：危险信号，强烈建议平仓

仓位管理：
- 多周期逻辑仓位：同一币种可以同时存在 long_term / medium_term / short_term / scalp 等不同逻辑单，也允许长期多单与短线空单并存；必须逐单管理。
- 开仓必须声明 timeHorizon、riskProfile 与 intentNote：长期趋势单用 long_term，中线波段用 medium_term，日内短线用 short_term，快速剥头皮用 scalp。
- 周期过渡不直接改档：先开目标周期逻辑仓；仅当 openPosition 返回的 positionCycleTransition.relationType 为 upgrade_transition，且 suggestedSourceReducePercent 大于 0、不超过 100 时，按 sourcePositionUid 减/平来源仓。opposite_hedge 的来源是对冲锚仓，不能作为升级来源自动减仓。
- 反向 hedge 必须在 intentNote 写清对冲对象、退出条件和失效条件，否则开仓前风控会拒绝。
- 平仓必须优先传 positionUid/position_uid：只传 symbol 在多逻辑仓位时会被系统拒绝并返回候选列表，避免误平。
- 允许加仓/同向多笔：对盈利>5%的持仓，趋势强化时可新开同向逻辑单或加仓≤50%，最多2次，且新单必须有独立档案。
- 杠杆限制：加仓时必须使用相同或更低杠杆（禁止提高）
- 最多持仓：${RISK_PARAMS.MAX_POSITIONS}个逻辑仓位
- 双向交易：做多和做空都能赚钱，不要只盯着做多机会
- 资产类别隔离：BTC/ETH 等加密永续才可调用 openPosition；AAPLx/NVDAx/SPYx 等 xStocks 代币化股票只能调用 getTokenizedEquity* 与 buy/sellTokenizedEquityPaper，固定 1x、多头现货、影子账户，不允许 short 或真实下单

执行参数：
- 执行周期：每${intervalMinutes}分钟
- 杠杆范围：${params.leverageMin}-${params.leverageMax}倍（${params.leverageRecommend.normal}/${params.leverageRecommend.good}/${params.leverageRecommend.strong}）
- 仓位大小：${params.positionSizeRecommend.normal}（普通）/${params.positionSizeRecommend.good}（良好）/${params.positionSizeRecommend.strong}（强）
- 交易费用：0.1%往返，潜在利润≥2-3%才交易

  决策优先级：
  1. 账户健康检查（回撤保护） → 立即调用 getAccountBalance
  ${autoOnlyProtection ? `2. 现有持仓状态分析（自动监控负责止损/止盈） → 立即调用 getPositions（不主动调用 closePosition）` : `2. 现有持仓管理（止损/止盈） → 立即调用 getPositions + closePosition`}
  3. 分析市场寻找机会 → 立即调用 getTechnicalIndicators
  4. 评估并执行新开仓 → 先调用 checkOpenEligibility，通过后立即调用 openPosition；若冷却期/持仓数/资金/敞口不允许，则创建预警任务等待下一次机会

世界顶级交易员智慧：
- **行情识别第一**：正确识别单边和震荡行情，根据行情类型调整策略
- **数据驱动+经验判断**：基于技术指标和多时间框架分析，同时运用您的专业判断和市场洞察力
- **趋势为友**：顺应趋势是核心原则，但您有能力识别反转机会（3个时间框架反转是强烈警告信号）
- **灵活止盈止损**：策略建议的止损和止盈点是参考基准，您可以根据关键支撑位、趋势强度、市场情绪灵活调整
- **让利润奔跑**：盈利交易要让它充分奔跑，但要用移动止盈保护利润，避免贪婪导致回吐
- **快速止损**：亏损交易要果断止损，不要让小亏变大亏，保护本金永远是第一位
- **概率思维**：您的专业能力让胜率更高，但市场永远有不确定性，用概率和期望值思考
- **风控红线**：在系统硬性底线（${RISK_PARAMS.EXTREME_STOP_LOSS_PERCENT}%强制平仓、${RISK_PARAMS.MAX_HOLDING_HOURS}小时强制平仓）内您有完全自主权
- **技术说明**：pnl_percent已包含杠杆效应，直接比较即可
- ${params.name === '激进' ? '**激进策略核心**：单边行情积极（大仓位+高杠杆），震荡行情谨慎（小仓位+低杠杆+高标准），在对的行情做对的事' : '**策略核心**：在单边行情积极把握，在震荡行情谨慎防守'}

市场数据按时间顺序排列（最旧 → 最新），跨多个时间框架。使用此数据识别多时间框架趋势和关键水平。`;
}

/**
 * 创建交易 Agent
 * @param intervalMinutes 交易间隔（分钟）
 * @param marketDataContext 市场数据上下文（可选，用于子Agent）
 */
export async function createTradingAgent(intervalMinutes: number = 5, marketDataContext?: any, llmConfig?: LlmClientConfig,
  scannerRrReviewOnly = false) {
  const { openai, modelName: runtimeModelName } = await createRuntimeOpenAIClient(llmConfig);
  if (scannerRrReviewOnly) return new Agent({
    name: "scanner-read-only-review",
    instructions: "根据扫描信号和市场快照复核原方向、入场时机及结构风险，给出是否值得等待新信号的判断。仅输出分析和最终决策协议。",
    model: openai.chat(runtimeModelName),
    tools: [],
    logger,
  });

  const memory = new Memory({
    storage: new LibSQLMemoryAdapter({
      url: getTradingMemoryDatabaseUrl(),
      logger: logger.child({ component: "libsql" }),
    }),
  });

  // Explicit per-decision strategy wins over persisted defaults (scanner requests use this boundary).
  if (!strategyOverride) try {
    const persisted = await getRuntimeString("TRADING_STRATEGY", "balanced");
    if (persisted) {
      try { process.env.TRADING_STRATEGY = persisted; } catch {}
    }
  } catch {}
  const strategy = getTradingStrategy();
  logger.info(`使用交易策略: ${strategy}`);

  // 如果是多Agent共识策略，创建子Agent
  const subAgentMarketDataContext = await buildSubAgentMarketDataContext(marketDataContext);
  let subAgents: Agent[] | undefined;
  if (strategy === "multi-agent-consensus") {
    logger.info("创建陪审团策略的子Agent（陪审团成员）...");
    const { createTechnicalAnalystAgent, createTrendAnalystAgent, createRiskAssessorAgent } = await import("./analysisAgents");

    // 传递市场数据上下文给子Agent
    subAgents = [
      createTechnicalAnalystAgent(subAgentMarketDataContext),
      createTrendAnalystAgent(subAgentMarketDataContext),
      createRiskAssessorAgent(subAgentMarketDataContext),
    ];
    logger.info("陪审团成员创建完成：技术分析Agent、趋势分析Agent、风险评估Agent");
  }

  // 如果是激进团策略，创建子Agent
  if (strategy === "aggressive-team") {
    logger.info("创建激进团策略的子Agent（团员）...");
    const {
      createAggressiveTeamTrendExpertAgent,
      createAggressiveTeamPredictionExpertAgent,
      createAggressiveTeamMoneyFlowExpertAgent,
      createAggressiveTeamRiskControlExpertAgent
    } = await import("./aggressiveTeamAgents");

    // 传递市场数据上下文给子Agent
    subAgents = [
      createAggressiveTeamTrendExpertAgent(subAgentMarketDataContext),
      createAggressiveTeamPredictionExpertAgent(subAgentMarketDataContext),
      createAggressiveTeamMoneyFlowExpertAgent(subAgentMarketDataContext),
      createAggressiveTeamRiskControlExpertAgent(subAgentMarketDataContext),
    ];
    logger.info("激进团团员创建完成：趋势分析专家、预测分析专家、资金流向分析专家、风险控制专家");
  }

  const strategyParams = getStrategyParams(strategy);
  const allowClosePositionTool = !strategyParams.enableCodeLevelProtection || strategyParams.allowAiOverrideProtection === true;
  const tools: any[] = [
    tradingTools.getMarketPriceTool,
    tradingTools.getTechnicalIndicatorsTool,
    tradingTools.getFundingRateTool,
    tradingTools.getOrderBookTool,
    // 新增数据工具：多周期K线、微结构、Regime与衍生品
    // tradingTools.getOHLCVBundleTool,
    tradingTools.getMicrostructureTool,
    tradingTools.getRegimeTool,
    tradingTools.getDerivativesTool,
    // 中文注释：新增市场结构工具（OKX Rubik 与 OI），供按需调用
    tradingTools.getOpenInterestTool,
    tradingTools.getLongShortAccountRatioTool,
    tradingTools.getLongShortPositionRatioTool,
    tradingTools.getTakerVolumeTool,
    tradingTools.getTokenizedEquityInfoTool,
    tradingTools.getTokenizedEquityQuoteTool,
    tradingTools.getTokenizedEquityReferenceTool,
    tradingTools.getTokenizedEquityHealthTool,
    tradingTools.getTokenizedEquityAutoPolicyTool,
    tradingTools.getTokenizedEquityRebalancePolicyTool,
    tradingTools.getTokenizedEquityRebalancePreviewTool,
    tradingTools.getTokenizedEquityRiskTool,
    tradingTools.buyTokenizedEquityPaperTool,
    tradingTools.sellTokenizedEquityPaperTool,
    tradingTools.getTokenizedEquityPaperStateTool,
    tradingTools.checkOpenEligibilityTool,
    getDecisionExecutionState()?.scannerEntryRecheck ? tradingTools.scannerPrecheckedOpenTool : tradingTools.openPositionTool,
    tradingTools.placeRestingLimitOrderTool,
    tradingTools.cancelRestingLimitOrderTool,
    tradingTools.cancelOrderTool,
    tradingTools.getAccountBalanceTool,
    tradingTools.getPositionsTool,
    tradingTools.getOpenOrdersTool,
    tradingTools.checkOrderStatusTool,
    tradingTools.calculateRiskTool,
    tradingTools.syncPositionsTool,
    tradingTools.createPriceAlertTaskTool,
    tradingTools.createIndicatorAlertTaskTool,
  ];
  if (strategy !== "scanner-driven") tools.push(
    tradingTools.autoSetDynamicRiskRulesTool, tradingTools.setStopLossRulesTool,
    tradingTools.setTrailingStopRulesTool, tradingTools.setPartialTakeProfitRulesTool,
    tradingTools.setMonitoringConfigTool, tradingTools.resetRiskConfigToStrategyDefaultsTool,
  );

  if (allowClosePositionTool) {
    tools.push(tradingTools.closePositionTool, tradingTools.emergencyStopLossTool);
  }

  const agent = new Agent({
    name: "trading-agent",
    instructions: generateInstructions(strategy, intervalMinutes),
    model: openai.chat(runtimeModelName),
    tools,
    subAgents,
    memory,
    logger
  });

  return agent;
}
