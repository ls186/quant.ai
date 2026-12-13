import { observedFundingRate } from "../services/fundingRateHistory";
import { decisionOwnerLabel } from "../quant/quantPositionOwnership";
import { configuration as portfolioConfiguration } from "../portfolio/store";
import {withExecutionSnapshot} from "../services/executionSnapshotCapture";
import {buildScannerDecisionAudit} from "../scanner/utils/scannerDecisionAudit";
import { getDecisionExecutionState, requireDecisionExecutionState, withDecisionExecutionContext } from '../utils/decisionExecutionContext';
import {assessScannerEntryAlert, prepareScannerEntryRecheck, clearStartupAlertTasks, consumeScannerEntryAlert, readScannerEntryAlert, readScannerAlertExecutionPrice, retireScannerEntryAlert,
  type ScannerAlertOrigin, type ScannerEntryAlert, type ScannerEntryReminderSnapshot} from '../scanner/utils/scannerEntryAlert';
import {bridgeOrderContext} from '../scanner/utils/bridgeOrderRecovery';
import {quantEnvironment} from '../quant/environment';
import { readTokenizedStockExecutionOwnership } from "../services/tokenizedStockOrderOwnership";
import { inspectAndApplyAccountSafety, latchAccountHalt } from "../services/accountSafety";
import { binanceUsdtRiskEnabled } from "../services/binanceUsdtRisk";
import { loadRuntimeLlmConfig } from "../agents/llmConfig";
import { extractLlmUsage, extractCompletedStepUsage, normalizeLlmUsage } from "../utils/llmUsage";
import {captureMainAiCallIdentity} from '../utils/mainAiCallIdentity';
import { auditedExecutionSummary, applyExecutionAudit, inspectTradingDecisionCompletion, TRADING_DECISION_COMPLETION_PROMPT } from "../utils/tradingDecisionCompletion";
import { recoverTradingDecision } from '../utils/tradingDecisionRecovery';
import {dispatchContext,recordDispatchExecution,reviewPrompt,parsePositionReviews,terminalReviewText,loadDispatchConfig,scannerAlertDispatchReady,type PositionReview,type DispatchSource} from '../services/decisionDispatch';
import { providerRetryAt, recordProviderFailure } from "../quant/aiProviderCooldown";
import { pendingQuantOrders } from "../quant/orderJournal";
import { pendingNativeProtections } from "../services/nativeProtectionJournal";
import { validateExchangePositions } from "../utils/positionStateUtils";
import { exchangeIdentifier } from "../utils/exchangeIdentifier";
import { compactAuditOutput } from "../utils/compactAuditOutput";
import { buildAiRegimeContextSection } from "../quant/aiRegimeContext";
import { formatSignalMetadataForPrompt } from "../utils/promptOptimizer";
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
 * 交易循环 - 定时执行交易决策
 */
import { DEFAULT_TRADING_INTERVAL_MINUTES } from "../config/systemDefaultParams";
import { createTradingStartupCheckGate, tradingIntervalMs } from "../system/tradingStartupGate";
import { stepCountIs } from "ai";
import { createLogger } from "../utils/loggerUtils";
import { createClient } from "../database/runtimeClient";
import { createTradingAgent, generateTradingPrompt, getAccountRiskConfig, getTradingStrategy, getStrategyParams, setStrategyOverride } from "../agents/tradingAgent";
import { createExchangeClient } from "../services/exchangeClient";
import { notifySystemError } from "../services/notificationService";
import { sharedMarketDataCache } from "../services/SharedMarketDataCache";
import { getChinaTimeISO, formatChinaTime } from "../utils/timeUtils";
import { aggregateTradeHistoryByLifecycle } from "../utils/tradeLifecycle";
import { RISK_PARAMS } from "../config/riskParams";
import { evaluateAccountLossGuard } from "./accountLossGuard";
import { getAllowedSymbols, getSymbolFilterMode, getWhitelist } from "../system/symbolRegistry";
import { getLatestAccountSnapshot, getLatestPositionsSnapshot, getLatestFundingRate } from "../scheduler/riskCoordinator";
import { scannerEventBus } from "../scanner/utils/eventBus";
import { getOperationMode } from "../system/operationMode";
import { isTradingLoopsEnabled } from "../system/tradingLoopsSwitch";
import { markCooldown, releaseSymbolActionLock, tryAcquireSymbolActionLock } from "../utils/monitoring";
import { logTradingStartupCheckResult, runTradingStartupCheck, setLatestTradingStartupCheckResult } from "../utils/tradingStartupCheck";
import {
  closePositionTool,
  didDecisionOpenPosition,
  resetDecisionOpenActionState,
  setDecisionOpenSymbolScope,
  setDecisionPositionCycleCandidateContext,
} from "../tools/trading/tradeExecution";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";
import { peekCandidatePoolManager } from "../scanner/dataAcquisition/candidatePoolManager";
import { captureNewsShadowEvidence, loadDecisionNewsContext, recordRuntimeNewsShadowAssessment, NEWS_SHADOW_POLICY_VERSION } from "../services/newsInsightService";
import { NEWS_CALENDAR_DEFAULTS } from "../config/newsCalendarSettings";
import { createSerialTaskScheduler, type SerialTaskScheduler } from "../utils/serialScheduler";
import { closedRegimeCandles } from "../utils/closedRegimeCandles";
import { describePromptCandles } from "../utils/promptOptimizer";
import { decisionInventoryDifferences, composeLogicalMonitorPositions, type LogicalPositionRow } from "../utils/logicalPositionMonitorUtils";
import { observePositionPeak } from "../services/positionPeak";
import {
  getPositionExtremeStopLossPercent,
  getPositionMaxHoldingHours,
  normalizePositionRiskProfile,
} from "../utils/positionProfiles";

const logger = createLogger({
  name: "trading-loop",
  level: "info",
});

const dbClient = createClient({
  url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

function normalizeBaseSymbol(input: unknown): string {
  return String(input || "").trim().toUpperCase().replace(/[-_]?USDT$/i, "");
}

function appendAllowedSymbol(target: string[], seen: Set<string>, allowedSet: Set<string>, symbol: unknown): void {
  const normalized = normalizeBaseSymbol(symbol);
  if (!normalized || seen.has(normalized)) return;
  if (allowedSet.size > 0 && !allowedSet.has(normalized)) return;
  seen.add(normalized);
  target.push(normalized);
}

function getReusableRiskPositionSnapshot(): any[] | null {
  const snapshot = getLatestPositionsSnapshot();
  return Array.isArray(snapshot) && snapshot.length > 0 ? snapshot : null;
}

// 中文注释：运行时动态获取本轮AI决策币种；黑名单模式下优先候选池，避免把全市场 universe 当逐币扫描池。
export {getSymbols as getPortfolioSymbols};
async function getSymbols(): Promise<string[]> {
  const allowed = await getAllowedSymbols();
  const mode = await getSymbolFilterMode().catch(() => "whitelist" as const);
  if (mode !== "blacklist") return allowed;

  const allowedSet = new Set(allowed.map((symbol) => normalizeBaseSymbol(symbol)));
  const limit = Math.max(
    1,
    Number.parseInt(
      process.env.TRADING_SYMBOL_UNIVERSE_LIMIT
        || process.env.SCANNER_CANDIDATE_POOL_SIZE
        || "50",
    ) || 50,
  );
  const selected: string[] = [];
  const seen = new Set<string>();

  let protectedPositions = getReusableRiskPositionSnapshot() || [];
  if (protectedPositions.length === 0) {
    try {
      protectedPositions = await createExchangeClient().getPositions();
    } catch {}
  }
  for (const position of protectedPositions) {
    const rawPosition = position as { symbol?: unknown; contract?: unknown };
    appendAllowedSymbol(selected, seen, allowedSet, rawPosition.symbol || rawPosition.contract);
  }
  const protectedActiveCount = selected.length;

  for (const symbol of peekCandidatePoolManager()?.getCandidateSymbols() || []) {
    if (selected.length >= Math.max(limit, protectedActiveCount)) break;
    appendAllowedSymbol(selected, seen, allowedSet, symbol);
  }

  if (selected.length < limit) {
    const seedSymbols = await getWhitelist().catch(() => RISK_PARAMS.TRADING_SYMBOLS);
    for (const symbol of seedSymbols) {
      if (selected.length >= limit) break;
      appendAllowedSymbol(selected, seen, allowedSet, symbol);
    }
  }

  if (selected.length > 0) return selected;
  return allowed.slice(0, limit);
}

// 交易开始时间
let tradingStartTime = new Date();
let iterationCount = 0;

// 账户风险配置
let accountRiskConfig = getAccountRiskConfig();
let accountLossBaselineEquity: number | null = null;
let isDecisionRunning = false;
const gateTradingStartupCheck = createTradingStartupCheckGate();


// 信号触发相关配置（运行时可刷新）
let SIGNAL_TRIGGER_ENABLED = (process.env.ENABLE_SIGNAL_TRIGGER || "false") === "true";
let SIGNAL_CHECK_INTERVAL_SECONDS = Number.parseInt(process.env.SIGNAL_CHECK_INTERVAL_SECONDS || "10");
let SIGNAL_COOLDOWN_SECONDS = Number.parseInt(process.env.SIGNAL_COOLDOWN_SECONDS || "60");
let SIGNAL_MIN_CYCLES_COOLDOWN = Number.parseInt(process.env.SIGNAL_MIN_CYCLES_COOLDOWN || "1");
let PRICE_SPIKE_PERCENT = Number.parseFloat(process.env.PRICE_SPIKE_PERCENT || "1");
let VOLUME_SPIKE_MULTIPLIER = Number.parseFloat(process.env.VOLUME_SPIKE_MULTIPLIER || "2");
let MACD_CROSS_ENABLED = (process.env.MACD_CROSS_ENABLED || "true") !== "false";
let MACD_MIN_ABS = Number.parseFloat(process.env.MACD_MIN_ABS || "0.3");
let ENABLE_DATA_SIGNAL_RULES = (process.env.ENABLE_DATA_SIGNAL_RULES || "true") === "true";
let ENABLE_PRICE_SPIKE_RULE = (process.env.ENABLE_PRICE_SPIKE_RULE || "true") === "true";
let ENABLE_VOLUME_SPIKE_RULE = (process.env.ENABLE_VOLUME_SPIKE_RULE || "true") === "true";

// 可配置的信号检测时间框架（运行时可刷新）
let SIGNAL_PRICE_VOLUME_TIMEFRAME = (process.env.SIGNAL_PRICE_VOLUME_TIMEFRAME || "1m").toLowerCase();
let SIGNAL_MACD_TIMEFRAME = (process.env.SIGNAL_MACD_TIMEFRAME || "3m").toLowerCase();
const ALLOWED_TIMEFRAMES = new Set(["1m", "3m", "5m", "15m", "30m", "1h", "4h"]);
let priceVolTimeframe = ALLOWED_TIMEFRAMES.has(SIGNAL_PRICE_VOLUME_TIMEFRAME) ? SIGNAL_PRICE_VOLUME_TIMEFRAME : "1m";
let macdTimeframe = ALLOWED_TIMEFRAMES.has(SIGNAL_MACD_TIMEFRAME) ? SIGNAL_MACD_TIMEFRAME : "3m";
let ALLOW_TEXT_ALERT_FALLBACK = (process.env.ALLOW_TEXT_ALERT_FALLBACK || "false") === "true";
let ENABLE_AUTO_ALERT_FALLBACK = (process.env.ENABLE_AUTO_ALERT_FALLBACK || "false") === "true";
let DECISION_MIN_INTERVAL_SECONDS = Number.parseInt(process.env.DECISION_MIN_INTERVAL_SECONDS || "60");
const ALERT_REWRITE_COOLDOWN_MINUTES = () => Number.parseInt(process.env.ALERT_REWRITE_COOLDOWN_MINUTES || "10");
const ALERT_REWRITE_DELTA_RATIO = () => Number.parseFloat(process.env.ALERT_REWRITE_DELTA_RATIO || "0.002");
const ALERT_CLEAR_SIBLINGS_ON_TRIGGER = () => (process.env.ALERT_CLEAR_SIBLINGS_ON_TRIGGER || "true") === "true";
const ALERT_CLEAR_CROSS_TYPES_ON_TRIGGER = () => (process.env.ALERT_CLEAR_CROSS_TYPES_ON_TRIGGER || "true") === "true";
// 中文注释：新增持仓突破冷却秒数，避免在价格持续处于突破区间时重复写入与触发
let POS_BREAKOUT_REWRITE_COOLDOWN_SECONDS = Number.parseInt(process.env.POS_BREAKOUT_REWRITE_COOLDOWN_SECONDS || "600");
const ENABLE_DEFAULT_COMPOSITE_ALERTS = (process.env.ENABLE_DEFAULT_COMPOSITE_ALERTS || "false") === "true";
const DEFAULT_COMPOSITE_SYMBOLS = (process.env.DEFAULT_COMPOSITE_SYMBOLS || "XRP,ETH,BTC")
  .split(",")
  .map(s => s.trim().toUpperCase())
  .filter(s => s.length > 0);

// 最近一次由信号触发的时间戳（毫秒）
let lastSignalTriggerAt = 0;
let lastSignalTriggerIteration = 0;
let nextDecisionAllowedAt = 0;

// 记录上一时刻的关键数据（用于比较与交叉判断）
const prevSeriesMap = new Map<string, {
  prev1mClose?: number;
  prev1mVolume?: number;
  prev3mMacd?: number;
}>();

/**
 * 确保数值是有效的有限数字，否则返回默认值
 */
function ensureFinite(value: number, defaultValue: number = 0): number {
  if (!Number.isFinite(value)) {
    return defaultValue;
  }
  return value;
}

type AgentToolAction = {
  step: number;
  toolName: string;
  input?: unknown;
  output?: unknown;
  isError?: boolean;
};

const AUDIT_REDACT_KEYS = new Set([
  "apikey",
  "apiKey",
  "api_key",
  "api-key",
  "x-api-key",
  "apiSecret",
  "api_secret",
  "api-secret",
  "secret",
  "clientsecret",
  "client_secret",
  "client-secret",
  "password",
  "passphrase",
  "token",
  "access-token",
  "refresh-token",
  "authorization",
  "Authorization",
]);

function shouldRedactAuditKey(key: string): boolean {
  return AUDIT_REDACT_KEYS.has(key) || AUDIT_REDACT_KEYS.has(key.toLowerCase());
}

function safeJsonSnippet(value: unknown, maxLength = 500): string {
  if (value === undefined) return "";
  try {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    if (!text) return "";
    return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
  } catch {
    const text = String(value);
    return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
  }
}

function redactAuditPayload(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (depth > 6) return "[MaxDepth]";
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redactAuditPayload(item, depth + 1));
  if (typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      result[key] = shouldRedactAuditKey(key) ? "[REDACTED]" : redactAuditPayload(item, depth + 1);
    }
    return result;
  }
  return value;
}

function compactToolPayload(value: unknown, maxLength: number): unknown {
  if (value === undefined || value === null) return value;
  return compactAuditOutput(redactAuditPayload(value), maxLength);
}

function readToolName(item: any): string {
  return String(item?.toolName || item?.tool_name || item?.name || item?.tool || "unknown");
}

function readToolInput(item: any): unknown {
  return item?.input ?? item?.args ?? item?.arguments ?? item?.parameters;
}

function readToolOutput(item: any): unknown {
  return item?.output ?? item?.result ?? item?.content ?? item?.error;
}

function auditFingerprint(value: unknown): string {
  try {
    return JSON.stringify(redactAuditPayload(value));
  } catch {
    return String(value ?? "");
  }
}

function isTerminalOpenEligibilityRejection(action: AgentToolAction): boolean {
  if (action.toolName !== "checkOpenEligibility") return false;
  if (!action.output || typeof action.output !== "object") return false;
  const output = action.output as Record<string, unknown>;
  return output.allowed === false && output.reasonCode === "recent_close_cooldown";
}

function collapseRepeatedTerminalActions(actions: AgentToolAction[]): AgentToolAction[] {
  const collapsed: AgentToolAction[] = [];
  const seen = new Map<string, { index: number; count: number }>();

  for (const action of actions) {
    if (!isTerminalOpenEligibilityRejection(action)) {
      collapsed.push(action);
      continue;
    }

    const key = `${action.toolName}|${auditFingerprint(action.input)}`;
    const existing = seen.get(key);
    if (!existing) {
      seen.set(key, { index: collapsed.length, count: 0 });
      collapsed.push(action);
      continue;
    }

    existing.count += 1;
    const first = collapsed[existing.index];
    const output: Record<string, unknown> =
      first.output && typeof first.output === "object"
        ? { ...(first.output as Record<string, unknown>) }
        : { value: first.output };
    output.suppressedRepeatedCalls = existing.count;
    output.auditNote = "同一轮内相同参数的冷却期资格检查已压缩；等待 eligibleAt 或下一轮再评估。";
    first.output = output;
  }

  return collapsed;
}

function collectAgentToolActions(response: any, maxPayloadChars = 1000): AgentToolAction[] {
  const actions: AgentToolAction[] = [];
  const steps = Array.isArray(response?.steps) ? response.steps : [];

  const pushAction = (stepIndex: number, item: any, fallback?: Partial<AgentToolAction>) => {
    const toolName = readToolName(item || fallback);
    if (!toolName || toolName === "unknown") return;
    const toolCallId = item?.toolCallId || item?.tool_call_id || item?.id;
    const existing = toolCallId
      ? actions.find((a: any) => a.toolCallId === toolCallId)
      : undefined;
    if (existing) {
      existing.output = readToolOutput(item) ?? existing.output;
      existing.isError = Boolean(existing.isError || item?.isError || item?.type === "tool-error");
      return;
    }
    actions.push({
      ...(toolCallId ? { toolCallId } : {}),
      step: stepIndex + 1,
      toolName,
      input: readToolInput(item) ?? fallback?.input,
      output: readToolOutput(item) ?? fallback?.output,
      isError: Boolean(item?.isError || item?.type === "tool-error" || fallback?.isError),
    } as AgentToolAction);
  };

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    for (const call of Array.isArray(step?.toolCalls) ? step.toolCalls : []) {
      pushAction(i, call);
    }
    for (const result of Array.isArray(step?.toolResults) ? step.toolResults : []) {
      pushAction(i, result);
    }
    for (const item of Array.isArray(step?.content) ? step.content : []) {
      if (item?.type === "tool-call" || item?.type === "tool-result" || item?.type === "tool-error") {
        pushAction(i, item);
      }
    }
  }

  for (const call of Array.isArray(response?.toolCalls) ? response.toolCalls : []) {
    pushAction(Math.max(steps.length - 1, 0), call);
  }
  for (const result of Array.isArray(response?.toolResults) ? response.toolResults : []) {
    pushAction(Math.max(steps.length - 1, 0), result);
  }

  return collapseRepeatedTerminalActions(actions).map(({ step, toolName, input, output, isError }) => ({
    step,
    toolName,
    input: compactToolPayload(input, maxPayloadChars),
    output: compactToolPayload(output, maxPayloadChars),
    isError,
  }));
}

function summarizeAgentToolActions(actions: AgentToolAction[]): string {
  if (actions.length === 0) return "";
  const lines = actions.map((action, index) => {
    const status = action.isError ? "失败" : action.output !== undefined ? "完成" : "已调用";
    const input = safeJsonSnippet(action.input, 220);
    const output = safeJsonSnippet(action.output, 220);
    return `${index + 1}. [${status}] step ${action.step} ${action.toolName}${input ? ` 输入=${input}` : ""}${output ? ` 输出=${output}` : ""}`;
  });
  return `AI已执行工具调用：\n${lines.join("\n")}`;
}

function didActionsOpenPosition(actions: AgentToolAction[]): boolean {
  return actions.some(action => action.toolName === 'openPosition' && !action.isError &&
    (action.output && typeof action.output === 'object'
      ? (action.output as Record<string,unknown>).success === true
      : typeof action.output === 'string' && /["']success["']\s*:\s*true/.test(action.output)));
}

function summarizeActionsForPrompt(actionsTaken: unknown, maxActions = 5): string {
  try {
    const actions = typeof actionsTaken === "string" ? JSON.parse(actionsTaken) : actionsTaken;
    if (!Array.isArray(actions) || actions.length === 0) return "";
    const visibleActions = actions.filter((action: any) => action?.toolName !== "agent.generateText");
    if (visibleActions.length === 0) return "";
    const visible = visibleActions.slice(0, maxActions).map((action: any) => {
      const status = action?.isError ? "失败" : "完成";
      return `${action?.toolName || "unknown"}(${status})`;
    });
    const suffix = visibleActions.length > visible.length ? ` 等${visibleActions.length}次` : "";
    return `工具: ${visible.join(", ")}${suffix}`;
  } catch {
    return "";
  }
}

function compactDecisionForPrompt(decision: unknown, maxChars: number): string {
  const text = String(decision || "").replace(/\s+/g, " ").trim();
  if (!text) return "无";
  return text.length > maxChars ? `${text.slice(0, maxChars)}...` : text;
}

/**
 * 确保数值在指定范围内
 */
function ensureRange(value: number, min: number, max: number, defaultValue?: number): number {
  if (!Number.isFinite(value)) {
    return defaultValue !== undefined ? defaultValue : (min + max) / 2;
  }
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/**
 * 收集所有市场数据（包含多时间框架分析和时序数据）
 * 优化：增加数据验证和错误处理，返回时序数据用于提示词
 */
async function collectMarketData(symbols?: string[]) {
  const exchangeClient = createExchangeClient();
  const marketData: Record<string, any> = {};

  const list = (symbols && symbols.length > 0) ? symbols : await getSymbols();
  for (const symbol of list) {
    try {
      const contract = `${symbol}_USDT`;
      
      // 获取价格（带重试）
      let ticker: any = null;
      let retryCount = 0;
      const maxRetries = 2;
      
      while (retryCount <= maxRetries) {
        try {
          ticker = await exchangeClient.getFuturesTicker(contract);
          
          // 验证价格数据有效性
          const price = Number.parseFloat(ticker.last || "0");
          if (price === 0 || !Number.isFinite(price)) {
            throw new Error(`价格无效: ${ticker.last}`);
          }
          
          break; // 成功，跳出重试循环
        } catch (error) {
          retryCount++;
          if (retryCount > maxRetries) {
            logger.error(`${symbol} 价格获取失败（${maxRetries}次重试）:`, error as any);
            throw error;
          }
          logger.warn(`${symbol} 价格获取失败，重试 ${retryCount}/${maxRetries}...`);
          await new Promise(resolve => setTimeout(resolve, 200));
        }
      }
      
      // 合约存在性快速探测，测试网缺失时直接跳过该符号
      let probeOk = true;
      try {
        await sharedMarketDataCache.getCandles(contract, "1m", 5);
      } catch (err: any) {
        const msg = String(err?.message || "");
        if (msg.includes("51001") || msg.includes("Instrument ID")) {
          logger.warn(`交易所不存在该合约，跳过采集：${contract}`);
          try {
            const { getSymbolFilterMode, addToBlacklist } = await import("../system/symbolRegistry");
            const mode = await getSymbolFilterMode();
            if (mode === "blacklist") {
              await addToBlacklist(symbol);
            }
          } catch {}
          probeOk = false;
        } else {
          throw err;
        }
      }
      if (!probeOk) {
        continue;
      }

      // 获取所有时间框架的K线数据（优化后的配置，确保技术指标准确性）
      const candles1m = await sharedMarketDataCache.getCandles(contract, "1m", 150);   // 2.5小时，EMA50有充足验证数据
      const candles3m = await sharedMarketDataCache.getCandles(contract, "3m", 120);   // 6小时，覆盖半个交易日
      const candles5m = await sharedMarketDataCache.getCandles(contract, "5m", 100);   // 8.3小时，日内趋势分析
      const candles15m = await sharedMarketDataCache.getCandles(contract, "15m", 96);  // 24小时，完整一天
      const candles30m = await sharedMarketDataCache.getCandles(contract, "30m", 120); // 2.5天，中期趋势
      const hourlyRequestedAt = Date.now();
      const candles1h = await sharedMarketDataCache.getCandles(contract, "1h", 168);   // 7天完整一周，周级别分析
      
      // 计算每个时间框架的指标
      const indicators1m = calculateIndicators(candles1m);
      const indicators3m = calculateIndicators(candles3m);
      const indicators5m = calculateIndicators(candles5m);
      const indicators15m = calculateIndicators(candles15m);
      const indicators30m = calculateIndicators(candles30m);
      const indicators1h = calculateIndicators(candles1h);
      
      // 计算3分钟时序指标（使用全部60个数据计算，但只显示最近10个数据点）
      const intradaySeries = calculateIntradaySeries(candles3m);
      
      // 计算1小时指标作为更长期上下文
      const longerTermContext = calculateLongerTermContext(candles1h);
      
      // 使用5分钟K线数据作为主要指标（兼容性）
      const indicators = indicators5m;
      
      // 验证技术指标有效性和数据完整性
      const observedAt = Date.now();
      let closedHourlyIndicators;
      try {
        if (Math.floor(hourlyRequestedAt / 3600000) === Math.floor(observedAt / 3600000)) {
          closedHourlyIndicators = calculateIndicators(closedRegimeCandles(candles1h, 3600000, hourlyRequestedAt));
        }
      } catch { /* Stale, incomplete or unconfirmed history cannot establish a trend. */ }
      const dataTimestamp = getChinaTimeISO();
      const dataQuality = {
        price: Number.isFinite(Number.parseFloat(ticker.last || "0")),
        ema20: Number.isFinite(indicators.ema20),
        macd: Number.isFinite(indicators.macd),
        rsi14: Number.isFinite(indicators.rsi14) && indicators.rsi14 >= 0 && indicators.rsi14 <= 100,
        volume: Number.isFinite(indicators.volume) && indicators.volume >= 0,
        candleCount: {
          "1m": candles1m.length,
          "3m": candles3m.length,
          "5m": candles5m.length,
          "15m": candles15m.length,
          "30m": candles30m.length,
          "1h": candles1h.length,
        }
      };
      
      // 记录数据质量问题
      const issues: string[] = [];
      if (!dataQuality.price) issues.push("价格无效");
      if (!dataQuality.ema20) issues.push("EMA20无效");
      if (!dataQuality.macd) issues.push("MACD无效");
      if (!dataQuality.rsi14) issues.push("RSI14无效或超出范围");
      if (!dataQuality.volume) issues.push("成交量无效");
      if (indicators.volume === 0) issues.push("当前成交量为0");
      
      if (issues.length > 0) {
        logger.warn(`${symbol} 数据质量问题 [${dataTimestamp}]: ${issues.join(", ")}`);
        logger.debug(`${symbol} K线数量:`, dataQuality.candleCount);
      } else {
        logger.debug(`${symbol} 数据质量检查通过 [${dataTimestamp}]`);
      }
      
      let fundingRate: number | undefined;
      try {
        const cachedFR = getLatestFundingRate(symbol);
        if (cachedFR !== null) {
          fundingRate = cachedFR;
        } else {
          // 优先通过工具层获取资金费率，统一日志与数据格式
          const mod: any = await import("../tools/trading");
          const frToolRes: any = await mod.getFundingRateTool.execute({ symbol });
          const r = typeof frToolRes?.fundingRate === "number" ? frToolRes.fundingRate : NaN;
          fundingRate = Number.isFinite(r) ? r : undefined;
        }
      } catch (error) {
        logger.warn(`获取 ${symbol} 资金费率失败:`, error as any);
        // 兜底：直接调用客户端，避免因工具层异常导致数据缺失
        try {
          const fr = await exchangeClient.getFundingRate(contract);
          const r = observedFundingRate(fr.r);
          fundingRate = Number.isFinite(r) ? r : undefined;
        } catch {}
      }
      
      // 获取未平仓合约（Open Interest）
      // 中文注释：优先使用工具层（统一格式与日志），失败则回退到交易所客户端
      let openInterest: { latest: number; average: number; timestamp?: string } = { latest: 0, average: 0, timestamp: getChinaTimeISO() };
      try {
        // 动态加载工具层的 OI 工具（与资金费率获取一致的模式）
        const mod: any = await import("../tools/trading/marketData");
        const oiToolRes: any = await mod.getOpenInterestTool.execute({ symbol });
        const oiVal = Number.isFinite(oiToolRes?.openInterest) ? oiToolRes.openInterest : 0;
        openInterest.latest = oiVal;
        openInterest.timestamp = oiToolRes?.timestamp || getChinaTimeISO();
      } catch (error) {
        logger.warn(`获取 ${symbol} Open Interest 失败（工具层）:`, error as any);
        // 兜底：直接调用交易所客户端
        try {
          const oiRes: any = await exchangeClient.getOpenInterest(contract);
          const oiVal = Number.isFinite(oiRes?.openInterest) ? oiRes.openInterest : 0;
          openInterest.latest = oiVal;
          openInterest.timestamp = oiRes?.timestamp ? new Date(oiRes.timestamp).toISOString() : getChinaTimeISO();
        } catch {}
      }
      
      // 将各时间框架指标添加到市场数据
      marketData[symbol] = {
        observedAt: dataTimestamp,
        closedHourlyIndicators,
        candleCount: dataQuality.candleCount,
        candleEvidence: [describePromptCandles("15m", candles15m, 900000, observedAt),
          describePromptCandles("1h", candles1h, 3600000, observedAt)],
        price: Number.parseFloat(ticker.last ?? ""),
        change24h: Number.parseFloat(ticker.change_percentage || "0"),
        volume24h: Number.parseFloat(ticker.volume_24h || "0"),
        fundingRate,
        openInterest,
        ...indicators,
        // 添加时序数据（参照 1.md 格式）
        intradaySeries,
        longerTermContext,
        // 直接添加各时间框架指标
        timeframes: {
          "1m": indicators1m,
          "3m": indicators3m,
          "5m": indicators5m,
          "15m": indicators15m,
          "30m": indicators30m,
          "1h": indicators1h,
        },
      };
      
      // 保存技术指标到数据库（确保所有数值都是有效的）
      await dbClient.execute({
        sql: `INSERT INTO trading_signals 
              (symbol, timestamp, price, ema_20, ema_50, macd, rsi_7, rsi_14, volume, funding_rate)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          symbol,
          getChinaTimeISO(),
          ensureFinite(marketData[symbol].price),
          ensureFinite(indicators.ema20),
          ensureFinite(indicators.ema50),
          ensureFinite(indicators.macd),
          ensureFinite(indicators.rsi7, 50), // RSI 默认 50
          ensureFinite(indicators.rsi14, 50),
          ensureFinite(indicators.volume),
          fundingRate ?? null,
        ],
      });
    } catch (error) {
      logger.error(`收集 ${symbol} 市场数据失败:`, error as any);
    }
  }

  return marketData;
}

/**
 * 计算日内时序数据（3分钟级别）
 * 参照 1.md 格式
 * @param candles 全部历史数据（至少60个数据点）
 */
function calculateIntradaySeries(candles: any[]) {
  if (!candles || candles.length === 0) {
    return {
      midPrices: [],
      ema20Series: [],
      macdSeries: [],
      rsi7Series: [],
      rsi14Series: [],
    };
  }

  // 提取收盘价
  const closes = candles.map((c) => Number.parseFloat(c.c || "0")).filter(n => Number.isFinite(n));
  
  if (closes.length === 0) {
    return {
      midPrices: [],
      ema20Series: [],
      macdSeries: [],
      rsi7Series: [],
      rsi14Series: [],
    };
  }

  // 计算每个时间点的指标
  const midPrices = closes;
  const ema20Series: number[] = [];
  const macdSeries: number[] = [];
  const rsi7Series: number[] = [];
  const rsi14Series: number[] = [];

  // 为每个数据点计算指标（使用截至该点的所有历史数据）
  for (let i = 0; i < closes.length; i++) {
    const historicalPrices = closes.slice(0, i + 1);
    
    // EMA20 - 需要至少20个数据点
    ema20Series.push(historicalPrices.length >= 20 ? calcEMA(historicalPrices, 20) : historicalPrices[historicalPrices.length - 1]);
    
    // MACD - 需要至少26个数据点
    macdSeries.push(historicalPrices.length >= 26 ? calcMACD(historicalPrices) : 0);
    
    // RSI7 - 需要至少8个数据点
    rsi7Series.push(historicalPrices.length >= 8 ? calcRSI(historicalPrices, 7) : 50);
    
    // RSI14 - 需要至少15个数据点
    rsi14Series.push(historicalPrices.length >= 15 ? calcRSI(historicalPrices, 14) : 50);
  }

  // 只返回最近10个数据点
  const sliceIndex = Math.max(0, midPrices.length - 10);
  return {
    midPrices: midPrices.slice(sliceIndex),
    ema20Series: ema20Series.slice(sliceIndex),
    macdSeries: macdSeries.slice(sliceIndex),
    rsi7Series: rsi7Series.slice(sliceIndex),
    rsi14Series: rsi14Series.slice(sliceIndex),
  };
}

/**
 * 计算更长期的上下文数据（1小时级别 - 用于短线交易）
 * 参照 1.md 格式
 */
function calculateLongerTermContext(candles: any[]) {
  if (!candles || candles.length < 26) {
    return {
      ema20: 0,
      ema50: 0,
      atr3: 0,
      atr14: 0,
      currentVolume: 0,
      avgVolume: 0,
      macdSeries: [],
      rsi14Series: [],
    };
  }

  const closes = candles.map((c) => Number.parseFloat(c.c || "0")).filter(n => Number.isFinite(n));
  const highs = candles.map((c) => Number.parseFloat(c.h || "0")).filter(n => Number.isFinite(n));
  const lows = candles.map((c) => Number.parseFloat(c.l || "0")).filter(n => Number.isFinite(n));
  const volumes = candles.map((c) => Number.parseFloat(c.v || "0")).filter(n => Number.isFinite(n));

  // 计算 EMA
  const ema20 = calcEMA(closes, 20);
  const ema50 = calcEMA(closes, 50);

  // 计算 ATR
  const atr3 = calcATR(highs, lows, closes, 3);
  const atr14 = calcATR(highs, lows, closes, 14);

  // 计算成交量
  const currentVolume = volumes.length > 0 ? volumes[volumes.length - 1] : 0;
  const avgVolume = volumes.length > 0 ? volumes.reduce((a, b) => a + b, 0) / volumes.length : 0;

  // 计算最近10个数据点的 MACD 和 RSI14
  const macdSeries: number[] = [];
  const rsi14Series: number[] = [];
  
  const recentPoints = Math.min(10, closes.length);
  for (let i = closes.length - recentPoints; i < closes.length; i++) {
    const historicalPrices = closes.slice(0, i + 1);
    macdSeries.push(calcMACD(historicalPrices));
    rsi14Series.push(calcRSI(historicalPrices, 14));
  }

  return {
    ema20,
    ema50,
    atr3,
    atr14,
    currentVolume,
    avgVolume,
    macdSeries,
    rsi14Series,
  };
}

/**
 * 计算 ATR (Average True Range)
 */
function calcATR(highs: number[], lows: number[], closes: number[], period: number) {
  if (highs.length < period + 1 || lows.length < period + 1 || closes.length < period + 1) {
    return 0;
  }

  const trueRanges: number[] = [];
  for (let i = 1; i < highs.length; i++) {
    const high = highs[i];
    const low = lows[i];
    const prevClose = closes[i - 1];
    
    const tr = Math.max(
      high - low,
      Math.abs(high - prevClose),
      Math.abs(low - prevClose)
    );
    trueRanges.push(tr);
  }

  // 计算平均
  const recentTR = trueRanges.slice(-period);
  const atr = recentTR.reduce((sum, tr) => sum + tr, 0) / recentTR.length;
  
  return Number.isFinite(atr) ? atr : 0;
}

// 计算 EMA
function calcEMA(prices: number[], period: number) {
  if (prices.length === 0) return 0;
  const k = 2 / (period + 1);
  let ema = prices[0];
  for (let i = 1; i < prices.length; i++) {
    ema = prices[i] * k + ema * (1 - k);
  }
  return Number.isFinite(ema) ? ema : 0;
}

// 计算 RSI
function calcRSI(prices: number[], period: number) {
  if (prices.length < period + 1) return 50; // 数据不足，返回中性值
  
  let gains = 0;
  let losses = 0;

  for (let i = prices.length - period; i < prices.length; i++) {
    const change = prices[i] - prices[i - 1];
    if (change > 0) gains += change;
    else losses -= change;
  }

  const avgGain = gains / period;
  const avgLoss = losses / period;
  
  if (avgLoss === 0) return avgGain > 0 ? 100 : 50;
  
  const rs = avgGain / avgLoss;
  const rsi = 100 - 100 / (1 + rs);
  
  // 确保RSI在0-100范围内
  return ensureRange(rsi, 0, 100, 50);
}

// 计算 MACD
function calcMACD(prices: number[]) {
  if (prices.length < 26) return 0; // 数据不足
  const ema12 = calcEMA(prices, 12);
  const ema26 = calcEMA(prices, 26);
  const macd = ema12 - ema26;
  return Number.isFinite(macd) ? macd : 0;
}

/**
 * 计算技术指标
 * 
 * K线数据格式：FuturesCandlestick 对象
 * {
 *   t: number,    // 时间戳
 *   v: number,    // 成交量
 *   c: string,    // 收盘价
 *   h: string,    // 最高价
 *   l: string,    // 最低价
 *   o: string,    // 开盘价
 *   sum: string   // 总成交额
 * }
 */
function calculateIndicators(candles: any[]) {
  if (!candles || candles.length === 0) {
    return {
      currentPrice: 0,
      ema20: 0,
      ema50: 0,
      macd: 0,
      rsi7: 50,
      rsi14: 50,
      volume: 0,
      avgVolume: 0,
    };
  }

  // 处理对象格式的K线数据（Gate.io API返回的是对象，不是数组）
  const closes = candles
    .map((c) => {
      // 如果是对象格式（FuturesCandlestick）
      if (c && typeof c === 'object' && 'c' in c) {
        return Number.parseFloat(c.c);
      }
      // 如果是数组格式（兼容旧代码）
      if (Array.isArray(c)) {
        return Number.parseFloat(c[2]);
      }
      return NaN;
    })
    .filter(n => Number.isFinite(n));

  const volumes = candles
    .map((c) => {
      // 如果是对象格式（FuturesCandlestick）
      if (c && typeof c === 'object' && 'v' in c) {
        const vol = Number.parseFloat(c.v);
        // 验证成交量：必须是有限数字且非负
        return Number.isFinite(vol) && vol >= 0 ? vol : 0;
      }
      // 如果是数组格式（兼容旧代码）
      if (Array.isArray(c)) {
        const vol = Number.parseFloat(c[1]);
        return Number.isFinite(vol) && vol >= 0 ? vol : 0;
      }
      return 0;
    })
    .filter(n => n >= 0); // 过滤掉负数成交量

  if (closes.length === 0 || volumes.length === 0) {
    return {
      currentPrice: 0,
      ema20: 0,
      ema50: 0,
      macd: 0,
      rsi7: 50,
      rsi14: 50,
      volume: 0,
      avgVolume: 0,
    };
  }

  return {
    currentPrice: ensureFinite(closes.at(-1) || 0),
    ema20: ensureFinite(calcEMA(closes, 20)),
    ema50: ensureFinite(calcEMA(closes, 50)),
    macd: ensureFinite(calcMACD(closes)),
    rsi7: ensureRange(calcRSI(closes, 7), 0, 100, 50),
    rsi14: ensureRange(calcRSI(closes, 14), 0, 100, 50),
    volume: ensureFinite(volumes.at(-1) || 0),
    avgVolume: ensureFinite(volumes.length > 0 ? volumes.reduce((a, b) => a + b, 0) / volumes.length : 0),
  };
}

/**
 * 计算 Sharpe Ratio
 * 使用最近30天的账户历史数据
 */
async function calculateSharpeRatio(): Promise<number> {
  try {
    // 尝试获取所有账户历史数据（不限制30天）
    const result = await dbClient.execute({
      sql: `SELECT total_value, timestamp FROM account_history 
            ORDER BY julianday(timestamp) ASC, id ASC`,
      args: [],
    });
    
    if (!result.rows || result.rows.length < 2) {
      return 0; // 数据不足，返回0
    }
    
    // 计算每次交易的收益率（而不是每日）
    const returns: number[] = [];
    for (let i = 1; i < result.rows.length; i++) {
      const prevValue = Number.parseFloat(result.rows[i - 1].total_value as string);
      const currentValue = Number.parseFloat(result.rows[i].total_value as string);
      
      if (prevValue > 0) {
        const returnRate = (currentValue - prevValue) / prevValue;
        returns.push(returnRate);
      }
    }
    
    if (returns.length < 2) {
      return 0;
    }
    
    // 计算平均收益率
    const avgReturn = returns.reduce((sum, r) => sum + r, 0) / returns.length;
    
    // 计算收益率的标准差
    const variance = returns.reduce((sum, r) => sum + Math.pow(r - avgReturn, 2), 0) / returns.length;
    const stdDev = Math.sqrt(variance);
    
    if (stdDev === 0) {
      return avgReturn > 0 ? 10 : 0; // 无波动但有收益，返回高值
    }
    
    // Sharpe Ratio = (平均收益率 - 无风险利率) / 标准差
    // 假设无风险利率为0
    const sharpeRatio = avgReturn / stdDev;
    
    return Number.isFinite(sharpeRatio) ? sharpeRatio : 0;
  } catch (error) {
    logger.error("计算 Sharpe Ratio 失败:", error as any);
    return 0;
  }
}

/**
 * 获取账户信息
 * 
 * Gate.io 的 account.total 不包含未实现盈亏
 * 总资产（不含未实现盈亏）= account.total = available + positionMargin
 * 
 * 因此：
 * - totalBalance 不包含未实现盈亏
 * - returnPercent 反映已实现盈亏
 * - 前端显示时需加上 unrealisedPnl
 */
async function getAccountInfo() {
  const exchangeClient = createExchangeClient();
  
  try {
    // 优先使用协调器的账户快照，减少REST请求压力
    const snap = binanceUsdtRiskEnabled() ? null : getLatestAccountSnapshot();
    const account = snap ? null : await exchangeClient.getFuturesAccount();
    
    // 从数据库获取初始资金
    const initialResult = await dbClient.execute(
      "SELECT total_value FROM account_history ORDER BY julianday(timestamp) ASC, id ASC LIMIT 1"
    );
    const initialBalance = initialResult.rows[0]
      ? Number.parseFloat(initialResult.rows[0].total_value as string)
      : 100;
    
    // 从数据库获取峰值净值
    const peakResult = await dbClient.execute(
      "SELECT MAX(total_value) as peak FROM account_history"
    );
    const peakBalance = peakResult.rows[0]?.peak 
      ? Number.parseFloat(peakResult.rows[0].peak as string)
      : initialBalance;
    
    // 从 Gate.io API 返回的数据中提取字段
    const accountTotal = snap ? Math.max(0, Number.parseFloat(String(snap.totalBalance || 0)) - Number.parseFloat(String(snap.unrealisedPnl || 0))) : Number.parseFloat(account.total || "0");
    const availableBalance = snap ? Number.parseFloat(String(snap.availableBalance || 0)) : Number.parseFloat(account.available || "0");
    const unrealisedPnl = snap ? Number.parseFloat(String(snap.unrealisedPnl || 0)) : Number.parseFloat(account.unrealisedPnl || "0");
    
    // Gate.io 的 account.total 不包含未实现盈亏
    // totalBalance 直接使用 account.total（不包含未实现盈亏）
    const totalBalance = accountTotal;
    
    // 实时收益率 = (总资产 - 初始资金) / 初始资金 * 100
    // 总资产不包含未实现盈亏，收益率反映已实现盈亏
    const returnPercent = ((totalBalance - initialBalance) / initialBalance) * 100;
    
    // 计算 Sharpe Ratio
    const sharpeRatio = await calculateSharpeRatio();
    
    return {
      totalBalance,      // 总资产（不包含未实现盈亏）
      availableBalance,  // 可用余额
      unrealisedPnl,     // 未实现盈亏
      returnPercent,     // 收益率（不包含未实现盈亏）
      sharpeRatio,       // 夏普比率
      initialBalance,    // 初始净值（用于计算回撤）
      peakBalance,       // 峰值净值（用于计算回撤）
      binanceUsdtRisk: account?.binanceUsdtRisk,
    };
  } catch (error) {
    logger.error("获取账户信息失败:", error as any);
    return {
      totalBalance: 0,
      availableBalance: 0,
      unrealisedPnl: 0,
      returnPercent: 0,
      sharpeRatio: 0,
      initialBalance: 0,
      peakBalance: 0,
    };
  }
}

/**
 * 获取持仓信息 - 直接从 Gate.io 获取最新数据
 * @param cachedGatePositions 可选，已获取的原始Gate持仓数据，避免重复调用API
 * @returns 格式化后的持仓数据
 */
async function getPositions(cachedGatePositions?: any[]) {
  const exchangeClient = createExchangeClient();
  
  try {
    // 如果提供了缓存数据，使用缓存；否则重新获取
    const gatePositions = cachedGatePositions || await exchangeClient.getPositions();
    
    // 从数据库获取活跃持仓的开仓时间、峰值盈利和杠杆数，避免历史同币种记录污染快照
    const dbResult = await dbClient.execute(`
      SELECT symbol, opened_at, peak_pnl_percent, leverage
      FROM positions
      WHERE ABS(CAST(quantity AS REAL)) > 0
      ORDER BY opened_at ASC, id ASC
    `);
    const dbDataMap = new Map<string, { opened_at: unknown; peak_pnl_percent: number; leverage: number }>();
    for (const row of dbResult.rows as Array<Record<string, unknown>>) {
      const normalizedSymbol = normalizeBaseSymbol(row.symbol);
      if (!normalizedSymbol || dbDataMap.has(normalizedSymbol)) {
        continue;
      }
      dbDataMap.set(normalizedSymbol, {
        opened_at: row.opened_at,
        peak_pnl_percent: Number.parseFloat(String(row.peak_pnl_percent || "0")),
        leverage: Number.parseInt(String(row.leverage || "1")),
      });
    }
    
    // 过滤并格式化持仓
    const positions = gatePositions
      .filter((p: any) => Number.parseFloat(p.size || "0") !== 0)
      .map((p: any) => {
        const size = Number.parseFloat(p.size || "0");
        const symbol = normalizeBaseSymbol(p.contract || p.symbol);
        
        // 从数据库读取开仓时间、峰值盈利和杠杆数
        const dbData = dbDataMap.get(symbol);
        let openedAt = dbData?.opened_at;
        const peakPnlPercent = dbData?.peak_pnl_percent || 0;
        const gateLeverage = Number.parseInt(p.leverage || "1");
        
        // 🔧 修复：优先使用数据库中记录的杠杆数（开仓时的杠杆数），而不是 Gate.io 的实时杠杆数
        const leverage = dbData?.leverage || gateLeverage;
        
        // 如果杠杆数不一致，记录警告
        if (dbData && gateLeverage !== leverage) {
          logger.warn(
            `⚠️ ${symbol} 杠杆数不一致: Gate.io=${gateLeverage}x, 数据库(开仓时)=${leverage}x. ` +
            `将使用开仓时的杠杆数 ${leverage}x。`
          );
        }
        
        // 如果数据库中没有开仓时间，尝试从Gate.io的create_time获取
        if (!openedAt && p.create_time) {
          // Gate.io的create_time是UNIX时间戳（秒），需要转换为ISO字符串
          if (typeof p.create_time === 'number') {
            openedAt = new Date(p.create_time * 1000).toISOString();
          } else {
            openedAt = p.create_time;
          }
        }
        
        // 如果还是没有，使用当前时间（这种情况不应该发生）
        if (!openedAt) {
          openedAt = getChinaTimeISO();
          logger.warn(`${symbol} 持仓的开仓时间缺失，使用当前时间`);
        }
        
        return {
          symbol,
          contract: p.contract,
          quantity: Math.abs(size),
          side: size > 0 ? "long" : "short",
          entry_price: Number.parseFloat(p.entryPrice || "0"),
          current_price: Number.parseFloat(p.markPrice || "0"),
          liquidation_price: Number.parseFloat(p.liqPrice || "0"),
          unrealized_pnl: Number.parseFloat(p.unrealisedPnl || "0"),
          leverage, // 使用数据库中的杠杆数
          margin: Number.parseFloat(p.margin || "0"),
          opened_at: openedAt,
          peak_pnl_percent: peakPnlPercent, // 添加峰值盈利字段
        };
      });
    
    return positions;
  } catch (error) {
    logger.error("获取持仓失败:", error as any);
    return [];
  }
}

/**
 * 获取历史成交记录（最近10条）
 * 从数据库获取历史交易记录（监控页的交易历史）
 */
async function getTradeHistory(limit: number = 10) {
  try {
    // 从数据库获取历史交易记录
    const result = await dbClient.execute({
      sql: `SELECT * FROM trades ORDER BY julianday(timestamp) DESC, id DESC LIMIT ?`,
      args: [Math.max(100, limit * 12)],
    });
    
    if (!result.rows || result.rows.length === 0) {
      return [];
    }
    
    // 转换数据库格式到提示词需要的格式
    const trades = result.rows.map((row: any) => {
      return {
        symbol: row.symbol,
        side: row.side, // long/short
        type: row.type, // open/close
        price: Number.parseFloat(row.price || "0"),
        quantity: Number.parseFloat(row.quantity || "0"),
        leverage: Number.parseInt(row.leverage || "1"),
        pnl: row.pnl ? Number.parseFloat(row.pnl) : null,
        fee: Number.parseFloat(row.fee || "0"),
        timestamp: row.timestamp,
        status: row.status,
        position_uid: row.position_uid ? String(row.position_uid) : null,
        positionUid: row.position_uid ? String(row.position_uid) : null,
        time_horizon: row.time_horizon ? String(row.time_horizon) : null,
        risk_profile: row.risk_profile ? String(row.risk_profile) : null,
      };
    });
    
    // 按时间正序排列（最旧 → 最新）
    const lifecycleHistory = aggregateTradeHistoryByLifecycle(trades);
    lifecycleHistory.sort((a: any, b: any) => new Date(String(a.timestamp || 0)).getTime() - new Date(String(b.timestamp || 0)).getTime());
    
    return lifecycleHistory.slice(-Math.max(1, limit));
  } catch (error) {
    logger.error("获取历史成交记录失败:", error as any);
    return [];
  }
}

/**
 * 获取最近N次的AI决策记录
 */
async function getRecentDecisions(limit: number = 3) {
  try {
    const promptLimit = Math.max(
      0,
      Math.min(
        10,
        Math.floor(
          await getRuntimeNumber(
            "LLM_HISTORY_DECISIONS_LIMIT",
            Number.parseFloat(process.env.LLM_HISTORY_DECISIONS_LIMIT || String(limit)) || limit,
          ),
        ),
      ),
    );
    if (promptLimit <= 0) return [];
    const maxDecisionChars = Math.max(
      80,
      Math.min(
        2000,
        Math.floor(
          await getRuntimeNumber(
            "LLM_HISTORY_DECISION_MAX_CHARS",
            Number.parseFloat(process.env.LLM_HISTORY_DECISION_MAX_CHARS || "600") || 600,
          ),
        ),
      ),
    );
    const includeTools = (
      await getRuntimeString(
        "LLM_HISTORY_INCLUDE_TOOL_SUMMARY",
        process.env.LLM_HISTORY_INCLUDE_TOOL_SUMMARY || "true",
      )
    ).toLowerCase() !== "false";
    const result = await dbClient.execute({
      sql: `SELECT timestamp, iteration, decision, actions_taken, account_value, positions_count 
            FROM agent_decisions 
            ORDER BY julianday(timestamp) DESC, id DESC
            LIMIT ?`,
      args: [promptLimit],
    });
    
    if (!result.rows || result.rows.length === 0) {
      return [];
    }
    
    // 返回格式化的决策记录（从旧到新）
    return result.rows.reverse().map((row: any) => ({
      timestamp: row.timestamp,
      iteration: row.iteration,
      decision: [
        compactDecisionForPrompt(row.decision, maxDecisionChars),
        includeTools ? summarizeActionsForPrompt(row.actions_taken) : "",
      ].filter(Boolean).join(" | "),
      account_value: Number.parseFloat(row.account_value || "0"),
      positions_count: Number.parseInt(row.positions_count || "0"),
    }));
  } catch (error) {
    logger.error("获取最近决策记录失败:", error as any);
    return [];
  }
}


/**
 * 同步风险配置到数据库
 */
async function syncConfigToDatabase(config = accountRiskConfig) {
  try {
    const timestamp = getChinaTimeISO();
    
    // 更新或插入配置
    await dbClient.execute({
      sql: `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)`,
      args: ['account_stop_loss_usdt', config.stopLossUsdt.toString(), timestamp],
    });
    
    await dbClient.execute({
      sql: `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)`,
      args: ['account_take_profit_usdt', config.takeProfitUsdt.toString(), timestamp],
    });

    await dbClient.execute({
      sql: `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)`,
      args: ['account_max_loss_usdt', config.maxLossUsdt.toString(), timestamp],
    });
    
    logger.info(`配置已同步到数据库: 最低权益=${config.stopLossUsdt} USDT, 止盈线=${config.takeProfitUsdt} USDT, 最大累计亏损=${config.maxLossUsdt} USDT`);
  } catch (error) {
    logger.error("同步配置到数据库失败:", error as any);
  }
}

/**
 * 从数据库加载风险配置
 */
async function loadConfigFromDatabase() {
  try {
    const stopLossResult = await dbClient.execute({
      sql: `SELECT value FROM system_config WHERE key = ?`,
      args: ['account_stop_loss_usdt'],
    });
    
    const takeProfitResult = await dbClient.execute({
      sql: `SELECT value FROM system_config WHERE key = ?`,
      args: ['account_take_profit_usdt'],
    });

    const maxLossResult = await dbClient.execute({
      sql: `SELECT value FROM system_config WHERE key = ?`,
      args: ['account_max_loss_usdt'],
    });
    
    if (stopLossResult.rows.length > 0 && takeProfitResult.rows.length > 0) {
      accountRiskConfig = {
        stopLossUsdt: Number.parseFloat(stopLossResult.rows[0].value as string),
        takeProfitUsdt: Number.parseFloat(takeProfitResult.rows[0].value as string),
        maxLossUsdt: maxLossResult.rows.length > 0
          ? Number.parseFloat(maxLossResult.rows[0].value as string)
          : accountRiskConfig.maxLossUsdt,
        syncOnStartup: accountRiskConfig.syncOnStartup,
      };
      
      logger.info(`从数据库加载配置: 最低权益=${accountRiskConfig.stopLossUsdt} USDT, 止盈线=${accountRiskConfig.takeProfitUsdt} USDT, 最大累计亏损=${accountRiskConfig.maxLossUsdt} USDT`);
    }
  } catch (error) {
    logger.warn("从数据库加载配置失败，使用环境变量配置:", error as any);
  }
}

/**
 * 写入/读取/删除 system_config KV
 */
async function setSystemKV(key: string, value: string) {
  try {
    const decision = getDecisionExecutionState();
    if (key.startsWith("alert:") &&
      (decision?.scannerAlertOrigin || decision?.scannerEntryRecheck || decision?.scannerAlertReadOnly))
      value = JSON.stringify({...JSON.parse(value),scannerObservation:true});
    await dbClient.execute({
      sql: `INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at
        WHERE CASE WHEN system_config.key LIKE 'alert:%' AND json_valid(system_config.value)
          THEN json_extract(system_config.value,'$.scannerEntry.id') IS NULL ELSE 1 END`,
      args: [key, value, getChinaTimeISO()],
    });
  } catch (error) {
    logger.warn(`写入系统KV失败: ${key}`, error as any);
  }
}

async function getSystemKV(key: string): Promise<string | null> {
  try {
    const res = await dbClient.execute({
      sql: `SELECT value FROM system_config WHERE key = ?`,
      args: [key],
    });
    if (res.rows.length > 0) {
      return (res.rows[0].value as string) ?? null;
    }
  } catch (error) {
    logger.warn(`读取系统KV失败: ${key}`, error as any);
  }
  return null;
}

async function deleteSystemKV(key: string) {
  try {
    await dbClient.execute({
      sql: `DELETE FROM system_config WHERE key = ? AND CASE WHEN key LIKE 'alert:%' AND json_valid(value)
        THEN json_extract(value,'$.scannerEntry.id') IS NULL ELSE 1 END`,
      args: [key],
    });
  } catch (error) {
    logger.warn(`删除系统KV失败: ${key}`, error as any);
  }
}

async function cleanAlertsOnStartup(deleteAll: boolean) {
  try {
    const result = await clearStartupAlertTasks(dbClient, deleteAll);
    logger.info({event:"startup_alert_cleanup", ...result, deleteAll}, "启动清理预警任务");
  } catch (e) {
    logger.warn(`启动清理预警任务失败: ${String(e)}`);
  }
}

/**
 * 从决策文本解析 alerts JSON
 */
function parseAlertsFromDecision(decisionText: string): Array<{symbol: string; price: number; direction: 'up'|'down'; timeframe?: string; expires_minutes?: number}> {
  const clean = (txt: string) => txt.replace(/^[\s\n]+|[\s\n]+$/g, "");
  try {
    // 优先解析 ```json ... ``` 代码块
    let blockMatch = decisionText.match(/```json([\s\S]*?)```/i);
    if (!blockMatch) {
      blockMatch = decisionText.match(/```([\s\S]*?)```/);
    }
    if (blockMatch) {
      const block = clean(blockMatch[1]);
      try {
        const obj = JSON.parse(block);
        if (obj && Array.isArray(obj.alerts)) {
          return obj.alerts.map((a: any) => ({
            symbol: String(a.symbol || '').trim(),
            price: Number.parseFloat(String(a.price || '0')),
            direction: (a.direction === 'down' ? 'down' : 'up'),
            timeframe: a.timeframe || '5m',
            expires_minutes: Number.parseInt(String(a.expires_minutes || '30')),
          })).filter((a: any) => a.symbol && Number.isFinite(a.price) && a.price > 0);
        }
      } catch {}
    }

    // 兜底：从文本中提取 "alerts": [ ... ] 数组
    const idx = decisionText.indexOf('"alerts"');
    if (idx >= 0) {
      const after = decisionText.slice(idx);
      const startArr = after.indexOf('[');
      if (startArr >= 0) {
        const arrText = after.slice(startArr);
        let depth = 0;
        let endPos = -1;
        for (let i = 0; i < arrText.length; i++) {
          const ch = arrText[i];
          if (ch === '[') depth++;
          else if (ch === ']') {
            depth--;
            if (depth === 0) { endPos = i; break; }
          }
        }
        if (endPos > 0) {
          const arrContent = arrText.slice(0, endPos + 1);
          const wrapper = `{"alerts": ${arrContent}}`;
          const obj = JSON.parse(wrapper);
          if (obj && Array.isArray(obj.alerts)) {
            return obj.alerts.map((a: any) => ({
              symbol: String(a.symbol || '').trim(),
              price: Number.parseFloat(String(a.price || '0')),
              direction: (a.direction === 'down' ? 'down' : 'up'),
              timeframe: a.timeframe || '5m',
              expires_minutes: Number.parseInt(String(a.expires_minutes || '30')),
            })).filter((a: any) => a.symbol && Number.isFinite(a.price) && a.price > 0);
          }
        }
      }
    }
  } catch (e) {
    logger.warn(`解析 alerts JSON 失败: ${String(e)}`);
  }
  return [];
}

/**
 * 计算单币种的自动预警价位（兜底）
 */
async function computeAutoAlertForSymbol(symbol: string): Promise<{price: number; direction: 'up'|'down'; timeframe: string; expires_minutes: number} | null> {
  try {
    const exchangeClient = createExchangeClient();
    const contract = `${symbol}_USDT`;
    const candles15m = await sharedMarketDataCache.getCandles(contract, '15m', 50);
    const highs = candles15m.map((c: any) => (c && typeof c === 'object' && 'h' in c) ? Number.parseFloat(c.h) : Array.isArray(c) ? Number.parseFloat(c[3]) : NaN).filter((n: number) => Number.isFinite(n));
    const lows  = candles15m.map((c: any) => (c && typeof c === 'object' && 'l' in c) ? Number.parseFloat(c.l) : Array.isArray(c) ? Number.parseFloat(c[4]) : NaN).filter((n: number) => Number.isFinite(n));
    const closes= candles15m.map((c: any) => (c && typeof c === 'object' && 'c' in c) ? Number.parseFloat(c.c) : Array.isArray(c) ? Number.parseFloat(c[2]) : NaN).filter((n: number) => Number.isFinite(n));
    if (highs.length < 10 || lows.length < 10 || closes.length < 10) return null;
    const recentHigh = Math.max(...highs.slice(-20));
    const recentLow  = Math.min(...lows.slice(-20));
    // 使用 5m 指标判断趋势方向
    const candles5m = await sharedMarketDataCache.getCandles(contract, '5m', 60);
    const ind5m = calculateIndicators(candles5m);
    const current = ind5m.currentPrice;
    const trendUp = current >= ind5m.ema20 && ind5m.macd >= 0;
    return trendUp 
      ? { price: recentHigh, direction: 'up', timeframe: '15m', expires_minutes: 30 }
      : { price: recentLow,  direction: 'down', timeframe: '15m', expires_minutes: 30 };
  } catch (e) {
    logger.warn(`计算 ${symbol} 预警兜底失败: ${String(e)}`);
    return null;
  }
}

/**
 * 计算持仓突破点位
 */
async function computePositionBreakout(symbol: string, side: 'long'|'short', entryPrice: number): Promise<{up: number; down: number; timeframe: string; expires_minutes: number} | null> {
  try {
    const exchangeClient = createExchangeClient();
    const contract = `${symbol}_USDT`;
    const candles15m = await sharedMarketDataCache.getCandles(contract, '15m', 50);
    const highs = candles15m.map((c: any) => (c && typeof c === 'object' && 'h' in c) ? Number.parseFloat(c.h) : Array.isArray(c) ? Number.parseFloat(c[3]) : NaN).filter((n: number) => Number.isFinite(n));
    const lows  = candles15m.map((c: any) => (c && typeof c === 'object' && 'l' in c) ? Number.parseFloat(c.l) : Array.isArray(c) ? Number.parseFloat(c[4]) : NaN).filter((n: number) => Number.isFinite(n));
    const closes= candles15m.map((c: any) => (c && typeof c === 'object' && 'c' in c) ? Number.parseFloat(c.c) : Array.isArray(c) ? Number.parseFloat(c[2]) : NaN).filter((n: number) => Number.isFinite(n));
    if (highs.length < 10 || lows.length < 10 || closes.length < 10) return null;
    const recentHigh = Math.max(...highs.slice(-20));
    const recentLow  = Math.min(...lows.slice(-20));
    const atr = calcATR(
      highs,
      lows,
      closes,
      14
    );
    if (side === 'long') {
      return { up: recentHigh, down: Math.max(entryPrice - 0.5 * atr, 0), timeframe: '15m', expires_minutes: 120 };
    } else {
      return { down: recentLow, up: entryPrice + 0.5 * atr, timeframe: '15m', expires_minutes: 120 };
    }
  } catch (e) {
    logger.warn(`计算持仓突破失败 ${symbol}: ${String(e)}`);
    return null;
  }
}

/**
 * 清仓所有持仓
 */
export async function closeAllPositions(reason: string): Promise<boolean> {
  const exchangeClient = createExchangeClient();
  await latchAccountHalt(dbClient, reason, true);
  let ordersCleared = true;
  try {
    const orders = await exchangeClient.getOpenOrders();
    if (!Array.isArray(orders)) throw new Error("账户清仓挂单快照格式无效");
    for (const order of orders) {
      try {
        if (typeof order?.contract !== "string" || !/^[A-Z0-9]+_USDT$/.test(order.contract)) throw new Error("账户清仓撤单缺少有效合约");
        // The recovery loop owns market reductions until the exchange reports a terminal order.
        if (order.is_reduce_only === true && order.order_type === "market") continue;
        await exchangeClient.cancelOrder(exchangeIdentifier(order.id), order.contract);
      }
      catch (error) { ordersCleared = false; logger.error("账户清仓撤单失败", error); }
    }
  } catch (error) { ordersCleared = false; logger.error("账户清仓查询挂单失败", error); }
  const tokenized = await readTokenizedStockExecutionOwnership(dbClient, quantEnvironment().id);
  const tokenizedSymbols = new Set([...tokenized.positions.map(position => position.symbol), ...tokenized.pending.map(order => order.symbol)]);
  if (tokenized.positions.length) {
    const { executeTokenizedStockContractClose } = await import("../services/tokenizedStockContractTradingService");
    for (const position of tokenized.positions) {
      const result = await executeTokenizedStockContractClose({ positionId: position.positionId, percent: 100, source: "account_protection" }, { client: exchangeClient });
      if (!result.success) logger.warn({ positionId: position.positionId, reason: result.message }, "美股代币合约清仓等待核对");
    }
  }
  const rows = await dbClient.execute("SELECT position_uid, symbol, side FROM positions WHERE ABS(CAST(quantity AS REAL)) > 0");
  for (const row of rows.rows) {
    if (tokenizedSymbols.has(String(row.symbol))) continue;
    const result = await closePositionTool.execute!({ symbol: String(row.symbol), side: row.side === "short" ? "short" : "long", positionUid: row.position_uid ? String(row.position_uid) : undefined, percentage: 100, force: true });
    if (!(result as any)?.success) logger.warn(`账户清仓保留重试: ${row.symbol} ${(result as any)?.message || "unknown"}`);
  }
  // 本地没有记录的交易所仓位也必须逐方向处理。
  const remaining = await exchangeClient.getPositions(2, { forceRefresh: true });
  validateExchangePositions(remaining);
  for (const position of remaining) {
    const size = Number(position.size);
    if (!Number.isFinite(size) || size === 0) continue;
    const symbol = String(position.contract).replace(/_USDT$/, "");
    if (tokenizedSymbols.has(symbol)) continue;
    const side = String(position.positionSide || position.posSide || "").toLowerCase() === "short" || size < 0 ? "short" : "long";
    const local = await dbClient.execute({ sql: "SELECT COUNT(*) AS n FROM positions WHERE symbol=? AND side=? AND ABS(CAST(quantity AS REAL))>0", args: [symbol, side] });
    if (Number(local.rows[0]?.n) > 0) continue;
    const result = await closePositionTool.execute!({ symbol, side, percentage: 100, force: true });
    if (!(result as any)?.success) logger.warn(`交易所残仓保留重试: ${symbol} ${side}`);
  }
  const finalOrders = await exchangeClient.getOpenOrders();
  if (!exchangeClient.getOpenConditionalOrders) throw new Error("交易所未支持条件单核验，不能确认账户清仓完成");
  const conditionalOrders = await exchangeClient.getOpenConditionalOrders();
  if (!Array.isArray(finalOrders) || !Array.isArray(conditionalOrders)) throw new Error("账户清仓订单核验格式无效");
  // An order can trigger while the order snapshots are read; inspect exposure afterwards.
  const finalPositions = await exchangeClient.getPositions(2, { forceRefresh: true });
  validateExchangePositions(finalPositions);
  const local = await dbClient.execute("SELECT COUNT(*) AS n FROM positions WHERE ABS(CAST(quantity AS REAL))>0");
  const pendingOrders = await pendingQuantOrders(dbClient), pendingProtection = await pendingNativeProtections(dbClient);
  const finalTokenized = await readTokenizedStockExecutionOwnership(dbClient, quantEnvironment().id);
  const complete = !finalTokenized.pending.length && !finalTokenized.positions.length && !finalTokenized.legacyUnattributed &&
    ordersCleared && finalOrders.length === 0 && conditionalOrders.length === 0 &&
    finalPositions.every(p => Number(p.size) === 0) && Number(local.rows[0]?.n) === 0 && pendingOrders.length === 0 && pendingProtection.length === 0;
  if (complete) logger.warn("账户清仓已由交易所确认，保持熔断");
  else logger.warn("账户清仓尚未完成，风控持续重试", { ordersCleared, regularOrders: finalOrders.length,
    conditionalOrders: conditionalOrders.length, positions: finalPositions.filter(p => Number(p.size) !== 0).length,
    localPositions: Number(local.rows[0]?.n), pendingOrders: pendingOrders.length, pendingProtection: pendingProtection.length });
  return complete;
}

/**
 * 检查账户余额是否触发止损或止盈
 * @returns true: 触发退出条件, false: 继续运行
 */
async function checkAccountThresholds(accountInfo: any): Promise<boolean> {
  const { halt, risk } = await inspectAndApplyAccountSafety(dbClient, { total: accountInfo.totalBalance,
    unrealisedPnl: accountInfo.unrealisedPnl, binanceUsdtRisk: accountInfo.binanceUsdtRisk });
  accountInfo.accountRisk = risk;
  if (!halt && risk.status === "unavailable") throw new Error("USDT 风控证据未通过核验，禁止增加风险");
  if (!halt) return false;
  // The independent account-safety scheduler owns liquidation after the halt is latched.
  return true;
}

/**
 * 执行交易决策
 * 优化：增强错误处理和数据验证，确保数据实时准确
 */
type DecisionTriggerSignal = {
  signalId?: string;
  sourceSignalHash?: string;
  grade?: string;
  score?: number;
  filters?: any[];
  metadata?: any;
  timestamp?: string;
};

type DecisionTriggerInfo = {
  symbol: string;
  details: string;
  signal?: DecisionTriggerSignal;
  positionCycleCandidateId?: string;
  positionCycleTargetProfile?: "medium_term" | "long_term";
  scannerAlertOrigin?: ScannerAlertOrigin;
  scannerEntryRecheck?: ScannerEntryAlert;
  scannerAlertReadOnly?: boolean;
  scannerRrReviewOnly?: boolean;
};

type TradingDecisionOptions = {
  dispatchSource?: DispatchSource;
  focusSymbols?: string[];
  strategyOverride?: string;
  triggerInfo?: DecisionTriggerInfo;
};

async function getAiDecisionTimeoutSeconds(): Promise<number> {
  return Math.max(30, Math.min(1800, Math.floor(await getRuntimeNumber("AI_DECISION_TIMEOUT_SECONDS",
    Number.parseFloat(process.env.AI_DECISION_TIMEOUT_SECONDS || "300") || 300))));
}

export type TradingDecisionOutcome = {
  reviews?: PositionReview[];
  executionSummary?: unknown;
  started: boolean;
  completed: boolean;
  reasonCode: string;
  message: string;
  iteration?: number;
  openedPosition?: boolean;
  deferredScannerAlertId?: string;
};

// 中文注释：扩展 triggerInfo 以携带完整扫描器信号和中长周期候选上下文，便于提示词和工具调用闭环。
async function executeTradingDecision(opts: TradingDecisionOptions | undefined,
  evaluate: typeof executeScopedTradingDecision): Promise<TradingDecisionOutcome> {
  return withDecisionExecutionContext(async () => {
    const state = requireDecisionExecutionState();
    state.scannerAlertOrigin = opts?.triggerInfo?.scannerAlertOrigin;
    state.scannerEntryRecheck = opts?.triggerInfo?.scannerEntryRecheck;
    state.scannerAlertReadOnly = opts?.triggerInfo?.scannerAlertReadOnly || opts?.triggerInfo?.scannerRrReviewOnly;
    const trigger = opts?.triggerInfo;
    if (trigger?.positionCycleCandidateId && trigger.positionCycleTargetProfile)
      setDecisionPositionCycleCandidateContext({candidateId:trigger.positionCycleCandidateId,
        symbol:trigger.symbol,targetProfile:trigger.positionCycleTargetProfile});
    state.operationMode=await getOperationMode();
    const cfg=await portfolioConfiguration(dbClient);
    state.decisionEpoch=cfg.epoch;
    if(state.operationMode==="trading_loop"&&cfg.policy.mode!=="legacy")
      return {started:false,completed:false,reasonCode:"portfolio_scope",message:"组合模式已接管周期决策"};
    try {
      const outcome = await evaluate(opts);
      return {...outcome, ...(state.deferredScannerAlertId ? {deferredScannerAlertId:state.deferredScannerAlertId} : {})};
    }finally{state.revoked=true;}
  });
}

async function executeScopedTradingDecision(opts?: TradingDecisionOptions): Promise<TradingDecisionOutcome> {
  const scannerRrReviewOnly = opts?.triggerInfo?.scannerRrReviewOnly === true;
  let outcome: TradingDecisionOutcome = {
    started: false,
    completed: false,
    reasonCode: "not_started",
    message: "交易决策尚未启动",
  };
  if (!(await isTradingLoopsEnabled())) {
    logger.warn("自动交易循环总开关已关闭，跳过本次 AI 交易决策");
    stopTradingLoop();
    return {
      started: false,
      completed: false,
      reasonCode: "trading_loops_disabled",
      message: "自动交易循环总开关已关闭",
    };
  }
  if (isDecisionRunning) {
    logger.warn("交易决策正在执行，跳过本次触发");
    return {
      started: false,
      completed: false,
      reasonCode: "decision_running",
      message: "交易决策正在执行",
    };
  }
  isDecisionRunning = true;
  iterationCount++;
  outcome = {
    started: false,
    completed: false,
    reasonCode: "preparing",
    message: "交易决策准备中",
    iteration: iterationCount,
  };
  resetDecisionOpenActionState();
  const minutesElapsed = Math.floor((Date.now() - tradingStartTime.getTime()) / 60000);
  
  logger.info(`\n${"=".repeat(80)}`);
  logger.info(`交易周期 #${iterationCount} (运行${minutesElapsed}分钟)`);
  logger.info(`${"=".repeat(80)}\n`);

  let marketData: any = {};
  let accountInfo: any = null;
  let positions: any[] = [];
  let rawPositionsForRisk: any[] = [];

  try {
    const intervalMinutes = tradingIntervalMs(await getRuntimeString("TRADING_INTERVAL_MINUTES", String(DEFAULT_TRADING_INTERVAL_MINUTES))) / 60_000;
    // 中文注释：一次性策略覆盖（仅本次周期生效）
    const override = typeof opts?.strategyOverride === 'string' ? String(opts!.strategyOverride) : undefined;
    // Resolve once for both cycle prompt and Agent tools; the finally block clears this scope.
    const cycleStrategy = opts?.triggerInfo?.scannerEntryRecheck ? "scanner-driven" : override || await getRuntimeString("TRADING_STRATEGY", process.env.TRADING_STRATEGY || "balanced");
    setStrategyOverride(cycleStrategy as any);
    // 1. 收集市场数据
    try {
      marketData = await collectMarketData(opts?.focusSymbols);
      const allowedSymbols = await getSymbols();
      const validSymbols = allowedSymbols.filter(symbol => {
        const data = marketData[symbol];
        if (!data || data.price === 0) {
          return false;
        }
        return true;
      });
      
      if (validSymbols.length === 0) {
        logger.error("市场数据获取失败，跳过本次循环");
        nextDecisionAllowedAt = Date.now() + DECISION_MIN_INTERVAL_SECONDS * 1000;
        logger.info(`设置决策冷却：${DECISION_MIN_INTERVAL_SECONDS}秒`);
        isDecisionRunning = false;
        return {
          ...outcome,
          reasonCode: "market_data_unavailable",
          message: "市场数据无可用交易对",
        };
      }
    } catch (error) {
      logger.error("收集市场数据失败:", error as any);
      nextDecisionAllowedAt = Date.now() + DECISION_MIN_INTERVAL_SECONDS * 1000;
      logger.info(`设置决策冷却：${DECISION_MIN_INTERVAL_SECONDS}秒`);
      isDecisionRunning = false;
      return {
        ...outcome,
        reasonCode: "market_data_error",
        message: error instanceof Error ? error.message : String(error),
      };
    }
    
    // 2. 获取账户信息
    try {
      accountInfo = await getAccountInfo();
      
      if (!accountInfo || accountInfo.totalBalance === 0) {
        logger.error("账户数据异常，跳过本次循环");
        nextDecisionAllowedAt = Date.now() + DECISION_MIN_INTERVAL_SECONDS * 1000;
        logger.info(`设置决策冷却：${DECISION_MIN_INTERVAL_SECONDS}秒`);
        isDecisionRunning = false;
        return {
          ...outcome,
          reasonCode: "account_data_invalid",
          message: "账户数据异常或总余额为 0",
        };
      }
      
      // 检查账户余额是否触发止损或止盈
      const shouldExit = !scannerRrReviewOnly && await checkAccountThresholds(accountInfo);
      if (shouldExit) {
        logger.error("账户已熔断，停止增加风险，保持风控监控运行");
        isDecisionRunning = false;
        return {
          ...outcome,
          reasonCode: "account_threshold_halted",
          message: "账户已熔断，保持风控与清仓重试",
        };
      }
      
    } catch (error) {
      logger.error("获取账户信息失败:", error as any);
      nextDecisionAllowedAt = Date.now() + DECISION_MIN_INTERVAL_SECONDS * 1000;
      logger.info(`设置决策冷却：${DECISION_MIN_INTERVAL_SECONDS}秒`);
      return {
        ...outcome,
        reasonCode: "account_data_error",
        message: error instanceof Error ? error.message : String(error),
      };
    }
    
    // 3. 同步持仓信息（优化：只调用一次API，避免重复）
    try {
      const exchangeClient = createExchangeClient();
      // 优先使用协调器的持仓快照，缺失时再调用交易所
      const rawGatePositions = getReusableRiskPositionSnapshot() ?? await exchangeClient.getPositions();
      rawPositionsForRisk = rawGatePositions;
      
      // 添加详细日志：显示原始持仓数据
      logger.info(`原始持仓数据: ${JSON.stringify(rawGatePositions.map((p: any) => ({
        contract: p.contract,
        size: p.size,
        entryPrice: p.entryPrice,
        unrealisedPnl: p.unrealisedPnl
      })))}`);
      
      // 使用同一份数据进行处理和同步，避免重复调用API
      positions = await getPositions(rawGatePositions);
      if (opts?.focusSymbols && opts.focusSymbols.length > 0) {
        positions = positions.filter(p => opts.focusSymbols!.includes(p.symbol));
      }
      
      // 添加详细日志：显示处理后的持仓数据
      logger.info(`处理后的持仓数量: ${positions.length}`);
      if (positions.length > 0) {
        logger.info(`持仓详情: ${JSON.stringify(positions.map(p => ({
          symbol: p.symbol,
          side: p.side,
          quantity: p.quantity,
          entry_price: p.entry_price,
          unrealized_pnl: p.unrealized_pnl
        })))}`);
      }
      
      const dbPositions = await dbClient.execute("SELECT COUNT(*) as count FROM positions WHERE ABS(CAST(quantity AS REAL)) > 0");
      const dbCount = (dbPositions.rows[0] as any).count;

      if (positions.length !== dbCount) {
        logger.warn(`持仓数量快照不一致: exchange=${positions.length}, db=${dbCount}，等待风险协调器统一对账修复`);
      }
    } catch (error) {
      logger.error("持仓快照读取失败:", error as any);
    }
    
    // 4. ====== 强制风控检查（在AI执行前） ======
    const exchangeClient = createExchangeClient();
    let positionsForForcedRisk = scannerRrReviewOnly ? [] : positions;
    if (!scannerRrReviewOnly) try {
      const dbLogicalRows = await dbClient.execute({
        sql: `SELECT position_uid, symbol, side, quantity, entry_price, current_price, leverage,
                     opened_at, partial_close_percentage, peak_pnl_percent, stop_loss,
                     profit_target, breakeven_reanchor_flag, risk_profile, time_horizon
              FROM positions
              WHERE ABS(CAST(quantity AS REAL)) > 0`,
        args: [],
      });
      const exchangeSnapshot = rawPositionsForRisk.length > 0 ? rawPositionsForRisk : (getReusableRiskPositionSnapshot() ?? await exchangeClient.getPositions());
      const activeExchangeSnapshot = exchangeSnapshot.filter((p: any) => Math.abs(Number.parseFloat(p.size || "0")) > 0);
      const logicalViews = composeLogicalMonitorPositions(activeExchangeSnapshot, dbLogicalRows.rows as any[]);
      if (logicalViews.length > 0) {
        positionsForForcedRisk = logicalViews;
      }
    } catch (error: any) {
      logger.warn(`构造逻辑仓位强制风控视图失败，回退到交易所汇总仓：${error?.message || error}`);
    }

    for (const pos of positionsForForcedRisk) {
      const symbol = pos.symbol;
      const side = pos.side;
      const leverage = pos.leverage;
      const entryPrice = pos.entryPrice ?? pos.entry_price;
      const currentPrice = pos.currentPrice ?? pos.current_price;
      const positionUid = pos.positionUid;
      const actionKey = pos.key || positionUid || `${symbol}:${side}`;
      const riskProfile = normalizePositionRiskProfile(pos.riskProfile || pos.risk_profile || "medium_term");
      
      // 计算盈亏百分比（考虑杠杆）
      const priceChangePercent = entryPrice > 0 
        ? ((currentPrice - entryPrice) / entryPrice * 100 * (side === 'long' ? 1 : -1))
        : 0;
      const pnlPercent = priceChangePercent * leverage;
      
      // 获取并更新峰值盈利
      let peakPnlPercent = 0;
      try {
        const dbPosResult = await dbClient.execute({
          sql: positionUid
            ? "SELECT * FROM positions WHERE position_uid = ?"
            : `SELECT *
               FROM positions
               WHERE symbol = ? AND side = ? AND ABS(CAST(quantity AS REAL)) > 0`,
          args: positionUid ? [positionUid] : [symbol, side],
        });
        
        if (dbPosResult.rows.length === 1) {
          const row = dbPosResult.rows[0] as LogicalPositionRow;
          // Never apply an exchange aggregate ROI to a different logical cost basis.
          if (Number(row.entry_price) === Number(entryPrice) && Number(row.leverage) === Number(leverage) && row.side === side) {
            peakPnlPercent = (await observePositionPeak(dbClient, row, pnlPercent))?.peak ?? 0;
          }
        }
      } catch (error: any) {
        logger.warn(`获取峰值盈利失败 ${symbol}: ${error.message}`);
      }
      
      let shouldClose = false;
      let closeReason = "";
      
      // a) 最大持仓时间强制平仓检查（从环境变量读取）
      const openedTime = pos.openedAtMs ? new Date(pos.openedAtMs) : new Date(pos.opened_at);
      const now = new Date();
      const holdingHours = (now.getTime() - openedTime.getTime()) / (1000 * 60 * 60);
      const MAX_HOLDING_HOURS = getPositionMaxHoldingHours(riskProfile, RISK_PARAMS.MAX_HOLDING_HOURS);
      
      if (holdingHours >= MAX_HOLDING_HOURS) {
        shouldClose = true;
        closeReason = `持仓时间已达 ${holdingHours.toFixed(1)} 小时，超过${MAX_HOLDING_HOURS}小时限制`;
      }
      
      // b) 极端止损保护（防止爆仓，最后的安全网）
      // 只在极端情况下强制平仓，避免账户爆仓
      // 常规止损由AI决策，这里只是最后的安全网
      const EXTREME_STOP_LOSS = getPositionExtremeStopLossPercent(riskProfile, RISK_PARAMS.EXTREME_STOP_LOSS_PERCENT);
      
      logger.info(`${symbol} 极端止损检查: 当前盈亏=${pnlPercent.toFixed(2)}%, 极端止损线=${EXTREME_STOP_LOSS}%`);
      
      if (pnlPercent <= EXTREME_STOP_LOSS) {
        shouldClose = true;
        closeReason = `触发极端止损保护 (${pnlPercent.toFixed(2)}% ≤ ${EXTREME_STOP_LOSS}%，防止爆仓)`;
        logger.error(`${closeReason}`);
      }
      
      // c) 超短线策略专属风控规则
      const strategy = getTradingStrategy();
      if (strategy === 'ultra-short' && !shouldClose) {
        const holdingMinutes = holdingHours * 60;
        
        // 计算手续费成本（开仓 + 平仓，总共约 0.1%）
        // 考虑杠杆后，需要的盈利百分比 = 0.1% * 杠杆
        const feeThreshold = 0.1 * leverage;
        
        // 移动止盈的第一档触发阈值
        const params = getStrategyParams(strategy);
        const trailingStopTrigger = params.trailingStop.level1.trigger; // 4%
        
        // 规则1：每周期2%锁利规则（优先级最高）
        // 每个交易周期内，如果盈利 >2% 但未触发移动止盈（<4%），立即平仓锁定利润
        if (pnlPercent > 2 && pnlPercent < trailingStopTrigger) {
          shouldClose = true;
          closeReason = `超短线策略周期锁利规则：盈利${pnlPercent.toFixed(2)}% >2%，未达到移动止盈触发线${trailingStopTrigger}%，立即平仓锁定利润`;
          logger.info(`【超短线周期锁利】${symbol} ${closeReason}`);
        }
        
        // 规则2：30分钟盈利平仓规则（保底规则）
        // 如果持仓超过30分钟，处于盈利状态，但没有触发移动止盈，且覆盖了交易费，进行平仓
        if (!shouldClose && holdingMinutes >= 30 && pnlPercent > feeThreshold && pnlPercent < trailingStopTrigger) {
          shouldClose = true;
          closeReason = `超短线策略30分钟盈利平仓规则：持仓${holdingMinutes.toFixed(1)}分钟，盈利${pnlPercent.toFixed(2)}%（已覆盖手续费${feeThreshold.toFixed(2)}%），但未达到移动止盈触发线${trailingStopTrigger}%，执行保守平仓`;
          logger.info(`【超短线30分钟规则】${symbol} ${closeReason}`);
        }
      }

      // e) AlphaBeta 时间止损（15m 区间适配）：持仓超过90分钟仍未达到+0.4%（杠杆收益）则保守平仓
      if (!shouldClose) {
        const strat = getTradingStrategy();
        if (strat === 'alpha-beta') {
          const holdingMinutes = holdingHours * 60;
          const minProfitThreshold = 0.4; // 杠杆后的收益百分比
          if (holdingMinutes >= 90 && pnlPercent < minProfitThreshold) {
            shouldClose = true;
            closeReason = `AlphaBeta 时间止损：持仓${holdingMinutes.toFixed(0)}分钟，收益 ${pnlPercent.toFixed(2)}% 未达 ${minProfitThreshold}%`;
            logger.info(`【AlphaBeta 时间止损】${symbol} ${closeReason}`);
          }
        }
      }
      
      // d) 其他风控检查已移除，交由AI全权决策
      // AI负责：止损、移动止盈、分批止盈、时间止盈、峰值回撤等策略性决策
      // 系统只保留底线安全保护（极端止损、最大持仓时间强制平仓、账户回撤保护）
      
      logger.info(`${symbol} 持仓监控: 盈亏=${pnlPercent.toFixed(2)}%, 持仓时间=${holdingHours.toFixed(1)}h, 峰值盈利=${peakPnlPercent.toFixed(2)}%, 杠杆=${leverage}x`);
      
      // 执行强制平仓
      if (shouldClose) {
        logger.warn(`【强制平仓】${symbol} ${side} - ${closeReason}`);
        
        // 验证持仓数量是否有效
        if (pos.quantity === 0 || !Number.isFinite(pos.quantity)) {
          logger.error(`无效的持仓数量: ${symbol}, quantity=${pos.quantity}`);
          continue;
        }

        const forceCloseLock = tryAcquireSymbolActionLock(actionKey, "trading-loop-force-close");
        if (!forceCloseLock) {
          logger.warn(`${symbol} 正在执行其他平仓操作，跳过本次强制平仓`);
          continue;
        }
        
        try {
          const res: any = await closePositionTool.execute!({
            symbol,
            side,
            positionUid,
            percentage: 100,
            force: true,
          });
          if (res?.success) {
            logger.info(`强制平仓完成 ${symbol}，原因：${closeReason}，平仓数量=${res.closedSize}, 盈亏=${Number(res.pnl || 0).toFixed(2)} USDT`);
          } else {
            logger.warn(`强制平仓未完成 ${symbol}，原因：${closeReason}，结果：${res?.message || res?.error || "未知错误"}`);
          }
          
        } catch (closeError: any) {
          logger.error(`强制平仓失败 ${symbol}: ${closeError.message}`);
          // 即使失败也记录到日志
          logger.error(`强制平仓失败详情: symbol=${symbol}, side=${side}, quantity=${pos.quantity}, reason=${closeReason}`);
        } finally {
          releaseSymbolActionLock(forceCloseLock);
          markCooldown(actionKey);
        }
      }
    }
    
    // 重新获取持仓（可能已经被强制平仓）
    const refreshedPositions = await exchangeClient.getPositions();
    positions = await getPositions(refreshedPositions);
    const ledger = await dbClient.execute(`SELECT position_uid, symbol, side, quantity, leverage,
      entry_price, opened_at, risk_profile, time_horizon, unrealized_pnl, source, opened_strategy, intent_note, stop_loss, entry_order_id
      FROM positions WHERE ABS(CAST(quantity AS REAL)) > 0`);
    const inventory = refreshedPositions.map((p: any) => ({...p, contract:p.contract || p.symbol}));
    const inventoryDifferences = await decisionInventoryDifferences(inventory, ledger.rows as LogicalPositionRow[],
      async contract => Number((await exchangeClient.getContractInfo(`${normalizeBaseSymbol(contract)}_USDT`)).lotSize));
    requireDecisionExecutionState().inventoryMismatch = inventoryDifferences.length > 0;
    const logicalPositions = composeLogicalMonitorPositions(inventory, ledger.rows as LogicalPositionRow[])
      .map(view => ({
        symbol: view.exchangePosition.contract || view.symbol,
        positionUid: view.positionUid ?? null,
        ownerLabel: decisionOwnerLabel(view.localRow),
        stop_loss: (view.localRow as any)?.stop_loss,
        side: view.side,
        quantity: inventoryDifferences.some(item => item.symbol === view.symbol && item.side === view.side) ? undefined : view.quantity,
        ledgerQuantity: view.localRow?.quantity,
        inventoryState: inventoryDifferences.some(item => item.symbol === view.symbol && item.side === view.side) ? "待核对" : "一致",
        leverage: view.localRow?.leverage ?? view.exchangePosition.leverage,
        entry_price: view.localRow?.entry_price ?? view.exchangePosition.entryPrice,
        current_price: view.exchangePosition.markPrice,
        unrealized_pnl: view.localRow ? view.localRow.unrealized_pnl : view.exchangePosition.unrealisedPnl,
        opened_at: view.localRow?.opened_at,
        risk_profile: view.localRow?.risk_profile,
        time_horizon: view.localRow?.time_horizon,
      }));
    // Keep account risk counts intact; prompt and completion use the same focused snapshot.
    const dispatchSymbol = dispatchContext.getStore()?.job.symbol;
    const reviewSymbols = opts?.focusSymbols?.length ? opts.focusSymbols
      : dispatchSymbol && dispatchSymbol !== 'ALL' ? [dispatchSymbol] : undefined;
    const reviewSymbolSet = reviewSymbols ? new Set(reviewSymbols.map(normalizeBaseSymbol)) : undefined;
    const decisionPositions = reviewSymbolSet
      ? logicalPositions.filter(p => reviewSymbolSet.has(normalizeBaseSymbol(p.symbol))) : logicalPositions;
    const expectedPositions = decisionPositions.map(({ positionUid, symbol, side }) => ({ positionUid, symbol, side }));
    
    // 4. 不再保存账户历史（已移除资金曲线模块）
    // try {
    //   await saveAccountHistory(accountInfo);
    // } catch (error) {
    //   logger.error("保存账户历史失败:", error as any);
    //   // 不影响主流程
    // }
    
    // 5. 数据完整性最终检查
    const dataValid = 
      marketData && Object.keys(marketData).length > 0 &&
      accountInfo && accountInfo.totalBalance > 0 &&
      Array.isArray(positions);
    
    if (!dataValid) {
      logger.error("数据完整性检查失败，跳过本次循环");
      logger.error(`市场数据: ${Object.keys(marketData).length}, 账户: ${accountInfo?.totalBalance}, 持仓: ${positions.length}`);
      nextDecisionAllowedAt = Date.now() + DECISION_MIN_INTERVAL_SECONDS * 1000;
      logger.info(`设置决策冷却：${DECISION_MIN_INTERVAL_SECONDS}秒`);
      return {
        ...outcome,
        reasonCode: "data_integrity_failed",
        message: "交易决策输入数据完整性检查失败",
      };
    }
    

    // 7. 获取历史成交记录（最近20条）
    let tradeHistory: any[] = [];
    try {
      tradeHistory = await getTradeHistory(20);
    } catch (error) {
      logger.warn("获取历史成交记录失败:", error as any);
      // 不影响主流程，继续执行
    }
    
    const readNewsEvidence = captureNewsShadowEvidence();
  // 8. 获取最近的AI决策（最近5次）
    let recentDecisions: any[] = [];
    try {
      recentDecisions = await getRecentDecisions(5);
    } catch (error) {
      logger.warn("获取最近决策记录失败:", error as any);
      // 不影响主流程，继续执行
    }
    
    // 9. 生成提示词并调用 Agent
    const allowedSymbolsForPrompt = await getSymbols();
    const decisionOpenSymbols = Array.isArray(opts?.focusSymbols) && opts.focusSymbols.length > 0
      ? opts.focusSymbols
      : allowedSymbolsForPrompt;
    setDecisionOpenSymbolScope(decisionOpenSymbols);
    const newsDecisionTime = new Date();
    const newsEvidence = await readNewsEvidence.wait(300);
    const decisionNews = await loadDecisionNewsContext(decisionPositions.length > 0, newsDecisionTime);
    const promptBase = generateTradingPrompt({
      systemRulesIncluded: true, scannerRrReviewOnly,
      minutesElapsed,
      iteration: iterationCount,
      intervalMinutes,
      marketData,
      accountInfo,
      positions: decisionPositions,
      tradeHistory,
      recentDecisions,
      positionCount: positions.length,
      focusSymbols: opts?.focusSymbols || [],
      allowedSymbols: allowedSymbolsForPrompt,
      newsInsight: decisionNews.newsInsight,
      eventSchedule: decisionNews.eventSchedule,
    });
    // 中文注释：根据触发信息构造更丰富的提示词前缀（包含扫描器信号的等级/评分/过滤器/元数据）
    let promptPrefix = inventoryDifferences.length
      ? `【持仓待核对】数量单位为合约。exchange 为交易所数量，ledger 为账本数量，差额未归属。逐仓表仅供参考，本轮暂停新增风险；保护性退出仍须独立核验。\n${JSON.stringify(inventoryDifferences)}\n` : "";
    if (opts?.triggerInfo) {
      const ti = opts.triggerInfo;
      promptPrefix += `【信号触发上下文】\n币种: ${ti.symbol}\n详情: ${ti.details}\n`;
      if (ti.signal) {
        const s = ti.signal;
        const grade = String(s.grade || "-");
        const scoreStr = Number.isFinite(Number(s.score)) ? Number(s.score).toFixed(1) : String(s.score ?? "-");
        const filterNames = Array.isArray(s.filters)
          ? s.filters.map((f: any) => {
              if (typeof f === "string") return f;
              const id = (f?.id ?? f?.filterId ?? "");
              const name = (f?.name ?? f?.filterName ?? "");
              return String(name || id || "未知过滤器");
            }).filter(Boolean).join(", ")
          : "-";
        const metaStr = formatSignalMetadataForPrompt(s.metadata);
        const ts = s.timestamp || getChinaTimeISO();
        promptPrefix += `等级: ${grade}\n评分: ${scoreStr}\n过滤器: ${filterNames}\n信号时间: ${ts}\n附加元数据:\n${metaStr}\n\n`;
      } else {
        promptPrefix += "\n";
      }
      if (ti.scannerRrReviewOnly) {
        promptPrefix += `【前瞻盈亏比只读复核】\n候选ID: ${ti.positionCycleCandidateId}\n目标档案: ${ti.positionCycleTargetProfile}\n本轮信号未达到前瞻盈亏比门槛。评估原方向、中长周期止损和目标的结构依据，以及需要哪些新信号才值得重新评估。本轮无交易或提醒工具。\n\n`;
      } else if (ti.positionCycleTargetProfile) {
        const candidateId = ti.positionCycleCandidateId || "-";
        const candidateLinkInstruction = `调用 ${ti.scannerEntryRecheck ? "checkOpenEligibility" : "openPosition"} 时必须同时传入 positionCycleCandidateId="${candidateId}"、riskProfile="${ti.positionCycleTargetProfile}"、timeHorizon="${ti.positionCycleTargetProfile}"；候选ID缺失或失效时不得开仓`;
        promptPrefix += `【中长周期候选闭环】\n候选ID: ${candidateId}\n目标档案: ${ti.positionCycleTargetProfile}\n执行要求: 这是扫描器筛出的中长周期候选，已通过中长周期独立前置筛选，scanner 只负责候选生成，最终开仓必须由你复核后决定。复核时不要套用普通短线信号的 S 级硬门槛；若确认开仓，${candidateLinkInstruction}，以便后续仓位和平仓反馈自动回链候选。若目标档案为 long_term，本上下文允许使用 long_term，但仍需遵守账户风险、流动性和持仓数量限制。\n\n`;
      }
      if (!scannerRrReviewOnly && ti.scannerAlertOrigin) promptPrefix += "扫描复核请明确区分：本次拒绝、行情观察、等待原方向入场。等待可执行入场时，用 createPriceAlertTask 的 wait_for_entry 提供价格区间和失效价。触发方向是价格穿越方向。\n";
      if (!scannerRrReviewOnly && ti.scannerEntryRecheck)
        promptPrefix += `【原扫描信号入场复评】\n原信号 ${ti.scannerEntryRecheck.origin.signal.signalId}，交易方向 ${ti.scannerEntryRecheck.origin.side}，入场条件 ${JSON.stringify(ti.scannerEntryRecheck.condition)}。不得改变原方向或候选。确认后先调用 checkOpenEligibility，仅在 allowed=true 时，复制其 preflightId 调用 openPosition({preflightId})。其余参数已冻结；不重写方向、金额或意图，执行护栏拒绝后结束本轮。\n`;
      if (ti.scannerAlertReadOnly && !ti.scannerRrReviewOnly) promptPrefix += "本轮由行情观察提醒触发，只复核行情和已有仓位。\n";
      try {
        const rawSide = String(
          ti.scannerEntryRecheck?.origin?.side ||
          (ti.scannerAlertOrigin as any)?.side ||
          (ti.signal?.metadata as any)?.side ||
          (ti.signal?.metadata as any)?.direction ||
          "",
        ).trim().toLowerCase();
        const inferredSide: "long" | "short" | undefined =
          rawSide === "long" || rawSide === "buy" || rawSide === "bullish"
            ? "long"
            : rawSide === "short" || rawSide === "sell" || rawSide === "bearish"
              ? "short"
              : undefined;
        const regimeContextSection = await buildAiRegimeContextSection({
          exchangeClient: createExchangeClient(),
          symbol: ti.symbol,
          side: inferredSide,
        });
        if (regimeContextSection) {
          promptPrefix += regimeContextSection;
        }
      } catch {}
    }
    const prompt = promptPrefix + promptBase + (scannerRrReviewOnly ? "" : reviewPrompt()) + TRADING_DECISION_COMPLETION_PROMPT;
    
    // 中文注释：广播至 AI Terminal（默认终端ID为 0-892），便于前端实时查看触发上下文与提示词
    try {
      scannerEventBus.emit("ai:terminal", {
        terminalId: "0-892",
        type: "prompt",
        payload: {
          symbol: opts?.triggerInfo?.symbol || "",
          details: opts?.triggerInfo?.details || "",
          signal: opts?.triggerInfo?.signal || null,
          positionCycleCandidateId:
            opts?.triggerInfo?.positionCycleCandidateId || null,
          positionCycleTargetProfile:
            opts?.triggerInfo?.positionCycleTargetProfile || null,
          promptPrefix,
          createdAt: getChinaTimeISO(),
        },
      } as any);
    } catch {}

    // 输出完整提示词到日志
    logger.info("【入参 - AI 提示词】");
    logger.info("=".repeat(80));
    logger.info(prompt);
    logger.info("=".repeat(80) + "\n");
    
    // 传递市场数据给Agent（用于子Agent）
    const llmProvider = await loadRuntimeLlmConfig();
    const callIdentity = captureMainAiCallIdentity(llmProvider.baseUrl);
    const agent = await createTradingAgent(intervalMinutes, marketData, llmProvider, scannerRrReviewOnly);
    let decisionAuditSaved = false;
    let savedDecisionId: bigint | undefined;
    const completedStepActions: AgentToolAction[] = [];
    const completedStepTexts: string[] = [];
    const completedStepUsages: ReturnType<typeof normalizeLlmUsage>[] = [];
    let llmStartedAt: number | undefined;
    let completedStepCount = 0, stepAuditCaptureFailed = false;
    
    try {
      // 设置足够大的 maxOutputTokens 以避免输出被截断
      // DeepSeek API 限制: max_tokens 范围为 [1, 8192]
      const aiMaxOutputTokens = Math.max(
        1,
        Math.min(
          8192,
          Math.floor(
            await getRuntimeNumber(
              "AI_MAX_OUTPUT_TOKENS",
              Number.parseFloat(process.env.AI_MAX_OUTPUT_TOKENS || "8192") || 8192,
            ),
          ),
        ),
      );
      const aiMaxSteps = Math.max(
        1,
        Math.min(
          20,
          Math.floor(
            await getRuntimeNumber(
              "AI_MAX_STEPS",
              Number.parseFloat(process.env.AI_MAX_STEPS || "20") || 20,
            ),
          ),
        ),
      );
      const aiTemperature = Math.max(
        0,
        Math.min(
          2,
          await getRuntimeNumber(
            "AI_TEMPERATURE",
            Number.parseFloat(process.env.AI_TEMPERATURE || "0.4") || 0.4,
          ),
        ),
      );
      const aiToolAuditMaxChars = Math.max(
        100,
        Math.min(
          5000,
          Math.floor(
            await getRuntimeNumber(
              "AI_TOOL_AUDIT_MAX_CHARS",
              Number.parseFloat(process.env.AI_TOOL_AUDIT_MAX_CHARS || "1000") || 1000,
            ),
          ),
        ),
      );
      const aiDecisionTimeoutSeconds = await getAiDecisionTimeoutSeconds();
      const retryAt = await providerRetryAt(llmProvider);
      if (Date.now() < retryAt) {
        return {...outcome, reasonCode:"llm_provider_cooldown", message:`AI 服务冷却中，下次可重试时间 ${new Date(retryAt).toISOString()}`};
      }
      const abortController = new AbortController();
      const abortTimer = setTimeout(() => {
        const context=dispatchContext.getStore();if(context)context.valid=false;
        abortController.abort(new Error(`LLM决策超时: ${aiDecisionTimeoutSeconds}s`));
      }, aiDecisionTimeoutSeconds * 1000);
      let response: any;
      llmStartedAt = Date.now();
      outcome = {
        started: true,
        completed: false,
        reasonCode: "llm_started",
        message: "LLM 决策已启动",
        iteration: iterationCount,
      };
      try {
        response = await withExecutionSnapshot({symbols:reviewSymbols??Object.keys(marketData),model:llmProvider.modelName,prompt,route:"trading_loop",correlationId:callIdentity.callId,
          sourceSignalId: opts?.triggerInfo?.scannerEntryRecheck?.origin.signal.signalId ?? opts?.triggerInfo?.signal?.signalId,
          sourceSignalHash: opts?.triggerInfo?.scannerEntryRecheck
            ? opts.triggerInfo.scannerEntryRecheck.origin.signal.sourceSignalHash : opts?.triggerInfo?.signal?.sourceSignalHash,
          settings:{temperature:aiTemperature,maxOutputTokens:aiMaxOutputTokens,maxSteps:aiMaxSteps}},()=>agent.generateText(prompt, {
          maxOutputTokens: aiMaxOutputTokens,
          stopWhen: stepCountIs(aiMaxSteps),
          temperature: aiTemperature,
          abortSignal: abortController.signal,
          hooks: {onStepFinish: async ({step}) => {
            completedStepCount++;
            completedStepUsages.push(normalizeLlmUsage(step.usage));
            try {
              const stepActions=collectAgentToolActions({steps:[step]},aiToolAuditMaxChars).map(action=>({...action,step:completedStepCount}));
              completedStepActions.push(...stepActions);
              if(stepActions.length)await recordDispatchExecution(dbClient,{status:'tool_step_completed',step:completedStepCount,actions:stepActions});
              if(typeof step.text==='string'&&step.text.trim())completedStepTexts.push(step.text);
            } catch {
              stepAuditCaptureFailed=true;
              logger.warn('AI 已完成步骤的审计采集失败；保留已有证据，不重试交易工具');
            }
          }},
        }));
      } catch (error) {
        await recordProviderFailure(llmProvider,error);
        throw error;
      } finally {
        clearTimeout(abortTimer);
      }
      
      // 从响应中提取AI的完整回复，不进行任何切分
      let decisionText = "";
      const toolActions = [
        {
          step: 0,
          toolName: "agent.generateText",
          callIdentity,
          input: compactToolPayload({
            model: llmProvider.modelName,
            maxOutputTokens: aiMaxOutputTokens,
            maxSteps: aiMaxSteps,
            temperature: aiTemperature,
            timeoutSeconds: aiDecisionTimeoutSeconds,
            promptChars: prompt.length,
          }, aiToolAuditMaxChars),
          output: compactToolPayload({
            durationMs: Date.now() - llmStartedAt,
            responseType: typeof response,
            steps: Array.isArray(response?.steps) ? response.steps.length : 0,
            usage: extractLlmUsage(response),
          }, aiToolAuditMaxChars),
          isError: false,
        },
        ...collectAgentToolActions(response, aiToolAuditMaxChars),
      ];
      const originalDecisionCompletion = inspectTradingDecisionCompletion(response, expectedPositions);
      const recoveryCallIdentity = originalDecisionCompletion.complete ? undefined : captureMainAiCallIdentity(llmProvider.baseUrl);
      const recovery = await recoverTradingDecision({ response, expectedPositions,
        executionFacts: { openedPosition: didDecisionOpenPosition() || didActionsOpenPosition(toolActions),
          actions: toolActions.filter(action => action.toolName !== 'agent.generateText') },
        provider: llmProvider, maxOutputTokens: aiMaxOutputTokens });
      const decisionCompletion = recovery.completion.complete && inventoryDifferences.some(item => !reviewSymbolSet || reviewSymbolSet.has(item.symbol))
        ? {...recovery.completion, complete:false, reasonCode:"position_inventory_mismatch"} : recovery.completion;
      if (recovery.audit.attempted) {
        toolActions.push({step:0,toolName:'agent.finalizeDecision',
          callIdentity: recoveryCallIdentity!,
          input: compactToolPayload({parentCallId:callIdentity.callId,model:llmProvider.modelName,
            tools:false,maxAttempts:1,timeoutSeconds:20,maxOutputTokens:Math.min(aiMaxOutputTokens,2048)},aiToolAuditMaxChars),
          // Keep usage structured even when the narrative audit exceeds the UI payload cap.
          output: {status:recovery.audit.status,initial:originalDecisionCompletion,usage:recovery.audit.usage,
            durationMs:recovery.audit.durationMs,reasonCode:recovery.audit.reasonCode},isError:!decisionCompletion.complete});
      }
      const toolActionSummary = summarizeAgentToolActions(toolActions);
      if (!decisionCompletion.complete) {
        logger.warn(`AI 最终结论不完整: ${decisionCompletion.reasonCode}；保留工具执行事实，不重试交易工具`);
      }
      
      // 添加调试日志，查看响应的原始结构
      logger.debug(`响应类型: ${typeof response}`);
      if (response && typeof response === 'object') {
        logger.debug(`响应结构: ${JSON.stringify(Object.keys(response))}`);
        const steps = (response as any).steps || [];
        logger.debug(`工具调用数量: ${toolActions.length}`);
        logger.debug(`步骤数量: ${steps.length}`);
      }

      if (typeof response === 'string') {
        decisionText = response;
        logger.debug(`字符串响应长度: ${decisionText.length}`);
      } else if (response && typeof response === 'object') {
        const steps = (response as any).steps || [];
        // 收集所有AI的文本回复（完整保存，不切分）
        const allTexts: string[] = [];
        
        for (let i = 0; i < steps.length; i++) {
          const step = steps[i];
          logger.debug(`处理步骤 ${i + 1}/${steps.length}`);
          
          let stepText = "";
          
          // 优先从 step.content 中提取文本
          if (step.content && Array.isArray(step.content)) {
            logger.debug(`  内容项数量: ${step.content.length}`);
            const textItems: string[] = [];
            for (const item of step.content) {
              if (item.type === 'text' && item.text) {
                const textLength = item.text.length;
                logger.debug(`  提取文本内容，长度: ${textLength}`);
                textItems.push(item.text.trim());
              }
            }
            if (textItems.length > 0) {
              stepText = textItems.join('\n\n');
            }
          }
          
          // 如果 step.content 中没有内容，才检查 step.text
          if (!stepText && step.text && typeof step.text === 'string') {
            logger.debug(`  从 step.text 提取内容，长度: ${step.text.length}`);
            stepText = step.text.trim();
          }
          
          // 只添加非空文本，避免重复
          if (stepText) {
            allTexts.push(stepText);
          }
        }
        
        // 完整合并所有文本，用双换行分隔
        if (allTexts.length > 0) {
          decisionText = allTexts.join('\n\n');
          logger.debug(`合并后文本总长度: ${decisionText.length}`);
        }
        
        // 如果没有找到文本消息，尝试其他字段
        if (!decisionText) {
          decisionText = [response.text, response.message, response.content]
            .find((value): value is string => typeof value === 'string' && value.trim().length > 0) || "";
          logger.debug(`从备用字段提取，长度: ${decisionText.length}`);
        }
        
        // 如果还是没有文本回复，说明AI只是调用了工具，没有做出决策
        if (!decisionText && steps.length > 0) {
          decisionText = "AI调用了工具但未产生决策结果";
          logger.warn("AI 响应中未找到任何文本内容");
        }
      }
      
      logger.info("【输出 - AI 决策】");
      logger.info("=".repeat(80));
      const verifiedSummary = auditedExecutionSummary(toolActions, didDecisionOpenPosition());
      decisionText = applyExecutionAudit(decisionText, verifiedSummary);
      if (typeof recovery.audit.text === "string") recovery.audit.text = applyExecutionAudit(recovery.audit.text, verifiedSummary);
      logger.info(decisionText || "无决策输出");
      logger.info("=".repeat(80) + "\n");
      
      // 保存决策记录
      const openedPosition = didDecisionOpenPosition() || didActionsOpenPosition(toolActions);
      const scannerDecision = buildScannerDecisionAudit(opts?.triggerInfo, {
        complete: decisionCompletion.complete, newPositionDecision: decisionCompletion.newPositionDecision,
        openedPosition, actions: toolActions, deferredScannerAlertId: getDecisionExecutionState()?.deferredScannerAlertId,
      });
      const decisionMarketAnalysis = {
        ...marketData,
        __meta: {
          strategy: getTradingStrategy(),
          model: process.env.AI_MODEL_NAME || "unknown",
          trigger: opts?.triggerInfo?.details || "scheduled",
          scannerDecision,
          ...(scannerRrReviewOnly ? { scannerRrReviewOnly: true,
            scannerSignalId: opts?.triggerInfo?.signal?.signalId ?? null } : {}),
          scannerEntryAlertId: opts?.triggerInfo?.scannerEntryRecheck?.id ?? null,
          scannerEntrySignalId: opts?.triggerInfo?.scannerEntryRecheck?.origin.signal.signalId ?? null,
          scannerEntrySide: opts?.triggerInfo?.scannerEntryRecheck?.origin.side ?? null,
          positionCycleCandidateId:
            opts?.triggerInfo?.positionCycleCandidateId || null,
          positionCycleTargetProfile:
            opts?.triggerInfo?.positionCycleTargetProfile || null,
          newsPolicy: NEWS_SHADOW_POLICY_VERSION,
          newsSnapshotId: decisionNews.newsSnapshotId,
          calendarEventIds: decisionNews.calendarEventIds,
          executionSummary: verifiedSummary,
          inventoryDifferences,
          decisionCompletion,
          decisionRecovery: recovery.audit,
        },
      };
      const savedDecision = await dbClient.execute({
        sql: `INSERT INTO agent_decisions 
              (timestamp, iteration, market_analysis, decision, actions_taken, account_value, positions_count)
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: [
          getChinaTimeISO(),
          iterationCount,
          JSON.stringify(decisionMarketAnalysis),
          decisionText || toolActionSummary || "AI调用完成但未返回文本决策",
          JSON.stringify(toolActions),
          accountInfo.totalBalance,
          positions.length,
        ],
      });
      decisionAuditSaved = true;
      savedDecisionId = savedDecision.lastInsertRowid;
      if (savedDecisionId !== undefined) {
        const reviewed = new Map(decisionOpenSymbols.map(symbol => [symbol.toUpperCase(), "no_new_risk"]));
        const filled = new Set<string>();
        for (const action of toolActions) {
          if (action.toolName !== "openPosition") continue;
          const input = action.input as {symbol?: unknown} | undefined;
          if (typeof input?.symbol !== "string") continue;
          const symbol = input.symbol.toUpperCase();
          reviewed.set(symbol, "open");
          if (didActionsOpenPosition([action])) filled.add(symbol);
        }
        void recordRuntimeNewsShadowAssessment({
          origin: "main-llm", reference: `${savedDecisionId}:${newsDecisionTime.toISOString()}`, time: newsDecisionTime, evidence: newsEvidence,
          candidates: [
            ...[...reviewed].map(([symbol, baselineAction]) => ({symbol, baselineAction})),
            ...[...filled].map(symbol => ({symbol, baselineAction: "open", phase: "execution" as const})),
          ],
        });
      }
      outcome = {
        reviews: !scannerRrReviewOnly && !inventoryDifferences.length && originalDecisionCompletion.complete ? parsePositionReviews(terminalReviewText(response)) : [],
        executionSummary: toolActions,
        started: true,
        completed: decisionCompletion.complete,
        reasonCode: decisionCompletion.reasonCode,
        message: decisionCompletion.complete
          ? recovery.audit.status === 'recovered' ? 'LLM 最终协议已恢复；订单状态以执行审计为准' : 'LLM 决策已完成'
          : `LLM 最终结论不完整: ${decisionCompletion.reasonCode}`,
        iteration: iterationCount,
        openedPosition,
      };
      if (scannerRrReviewOnly) {
        nextDecisionAllowedAt = Date.now() + DECISION_MIN_INTERVAL_SECONDS * 1000;
        return outcome;
      }
      
      // Agent 执行后重新读取交易所快照；本地 positions 修复由交易工具和风险协调器负责
      const updatedRawPositions = await exchangeClient.getPositions();
      let updatedPositions = await getPositions(updatedRawPositions);
      if (opts?.focusSymbols && opts.focusSymbols.length > 0) {
        updatedPositions = updatedPositions.filter(p => opts.focusSymbols!.includes(p.symbol));
      }
      
      // 重新获取更新后的账户信息，包含最新的未实现盈亏
      const updatedAccountInfo = await getAccountInfo();
      const finalUnrealizedPnL = updatedPositions.reduce((sum: number, pos: any) => sum + (pos.unrealized_pnl || 0), 0);
      
      logger.info("【最终 - 持仓状态】");
      logger.info("=".repeat(80));
      logger.info(`账户: ${updatedAccountInfo.totalBalance.toFixed(2)} USDT (可用: ${updatedAccountInfo.availableBalance.toFixed(2)}, 收益率: ${updatedAccountInfo.returnPercent.toFixed(2)}%)`);
      
      if (updatedPositions.length === 0) {
        logger.info("持仓: 无");
      } else {
        logger.info(`持仓: ${updatedPositions.length} 个`);
        updatedPositions.forEach((pos: any) => {
          // 计算盈亏百分比：考虑杠杆倍数
          // 对于杠杆交易：盈亏百分比 = (价格变动百分比) × 杠杆倍数
          const priceChangePercent = pos.entry_price > 0 
            ? ((pos.current_price - pos.entry_price) / pos.entry_price * 100 * (pos.side === 'long' ? 1 : -1))
            : 0;
          const pnlPercent = priceChangePercent * pos.leverage;
          logger.info(`  ${pos.symbol} ${pos.side === 'long' ? '做多' : '做空'} ${pos.quantity}张 (入场: ${pos.entry_price.toFixed(2)}, 当前: ${pos.current_price.toFixed(2)}, 盈亏: ${pos.unrealized_pnl >= 0 ? '+' : ''}${pos.unrealized_pnl.toFixed(2)} USDT / ${pnlPercent >= 0 ? '+' : ''}${pnlPercent.toFixed(2)}%)`);
        });
      }
      
      logger.info(`未实现盈亏: ${finalUnrealizedPnL >= 0 ? '+' : ''}${finalUnrealizedPnL.toFixed(2)} USDT`);
      logger.info("=".repeat(80) + "\n");

    // ====== 基于决策的派生触发写入（预警/持仓突破） ======
      try {
        // 扫描模式下由预警触发的决策不再创建任何预警，避免递归
        const opMode = await getOperationMode();
        const triggeredByAlert = opts?.dispatchSource === "alert" ||
          (!!opts?.triggerInfo?.details && /^(alert:|indicator_task:)/i.test(String(opts.triggerInfo.details)));
        // 情况1：观望不交易 → 写入币种预警
        if (updatedPositions.length === 0 && !(opMode === 'market_scanner' && triggeredByAlert)) {
          if (ALLOW_TEXT_ALERT_FALLBACK && originalDecisionCompletion.complete) {
            const alerts = parseAlertsFromDecision(decisionText || "");
            if (alerts.length > 0) {
              for (const a of alerts) {
                const key = `alert:${a.symbol}:${a.direction}`;
                const existingKV = await getSystemKV(key);
                let shouldWrite = true;
                if (existingKV) {
                  try {
                    const existing = JSON.parse(existingKV);
                    const notExpired = existing.expiresAt ? (Date.now() <= new Date(existing.expiresAt).getTime()) : true;
                    const priceClose = (Number.isFinite(existing.price) && Number.isFinite(a.price))
                      ? (Math.abs(existing.price - a.price) / Math.max(1, Math.abs(a.price))) <= ALERT_REWRITE_DELTA_RATIO()
                      : false;
                    if (notExpired && priceClose) {
                      shouldWrite = false;
                    }
                  } catch {}
                }
                if (shouldWrite) {
                  const expires = new Date(Date.now() + (a.expires_minutes || 30) * 60 * 1000).toISOString();
                  const payload = {
                    price: a.price,
                    direction: a.direction,
                    timeframe: a.timeframe || '5m',
                    expiresAt: expires,
                    source: 'agent',
                  };
                  await setSystemKV(key, JSON.stringify(payload));
                  logger.warn(`【派生预警】${a.symbol} ${a.direction} @ ${a.price} (${payload.timeframe}) 有效至 ${formatChinaTime(expires)}`);
                } else {
                  logger.info(`跳过重复预警(${a.symbol} ${a.direction})：价位变化小于 ${(ALERT_REWRITE_DELTA_RATIO() * 100).toFixed(2)}%，且未过期`);
                }
              }
            } else if (ENABLE_AUTO_ALERT_FALLBACK) {
              const SYMBOLS_RT2 = await getSymbols();
              for (const symbol of SYMBOLS_RT2) {
                const auto = await computeAutoAlertForSymbol(symbol);
                if (auto) {
                  const key = `alert:${symbol}:${auto.direction}`;
                  const existingKV = await getSystemKV(key);
                  let shouldWrite = true;
                  if (existingKV) {
                    try {
                      const existing = JSON.parse(existingKV);
                      const notExpired = existing.expiresAt ? (Date.now() <= new Date(existing.expiresAt).getTime()) : true;
                      const priceClose = (Number.isFinite(existing.price) && Number.isFinite(auto.price))
                        ? (Math.abs(existing.price - auto.price) / Math.max(1, Math.abs(auto.price))) <= ALERT_REWRITE_DELTA_RATIO()
                        : false;
                      if (notExpired && priceClose) {
                        shouldWrite = false;
                      }
                    } catch {}
                  }
                  if (shouldWrite) {
                    const expires = new Date(Date.now() + auto.expires_minutes * 60 * 1000).toISOString();
                    const payload = {
                      price: auto.price,
                      direction: auto.direction,
                      timeframe: auto.timeframe,
                      expiresAt: expires,
                      source: 'auto',
                    };
                    await setSystemKV(key, JSON.stringify(payload));
                    logger.warn(`【派生预警-兜底】${symbol} ${auto.direction} @ ${auto.price} (${auto.timeframe}) 有效至 ${formatChinaTime(expires)}`);
                  } else {
                    logger.info(`跳过重复兜底预警(${symbol} ${auto.direction})：价位变化小于 ${(ALERT_REWRITE_DELTA_RATIO() * 100).toFixed(2)}%，且未过期`);
                  }
                }
              }
            } else {
              logger.info("兜底预警未开启，跳过自动预警");
            }
          } else if (ENABLE_AUTO_ALERT_FALLBACK) {
            const SYMBOLS_RT3 = await getSymbols();
            for (const symbol of SYMBOLS_RT3) {
              const auto = await computeAutoAlertForSymbol(symbol);
              if (auto) {
                const key = `alert:${symbol}:${auto.direction}`;
                const existingKV = await getSystemKV(key);
                let shouldWrite = true;
                if (existingKV) {
                  try {
                    const existing = JSON.parse(existingKV);
                    const notExpired = existing.expiresAt ? (Date.now() <= new Date(existing.expiresAt).getTime()) : true;
                    const priceClose = (Number.isFinite(existing.price) && Number.isFinite(auto.price))
                      ? (Math.abs(existing.price - auto.price) / Math.max(1, Math.abs(auto.price))) <= ALERT_REWRITE_DELTA_RATIO()
                      : false;
                    if (notExpired && priceClose) {
                      shouldWrite = false;
                    }
                  } catch {}
                }
                if (shouldWrite) {
                  const expires = new Date(Date.now() + auto.expires_minutes * 60 * 1000).toISOString();
                  const payload = {
                    price: auto.price,
                    direction: auto.direction,
                    timeframe: auto.timeframe,
                    expiresAt: expires,
                    source: 'auto',
                  };
                  await setSystemKV(key, JSON.stringify(payload));
                  logger.warn(`【派生预警-兜底】${symbol} ${auto.direction} @ ${auto.price} (${auto.timeframe}) 有效至 ${formatChinaTime(expires)}`);
                } else {
                  logger.info(`跳过重复兜底预警(${symbol} ${auto.direction})：价位变化小于 ${(ALERT_REWRITE_DELTA_RATIO() * 100).toFixed(2)}%，且未过期`);
                }
              }
            }
          } else {
            logger.info("兜底预警未开启，跳过自动预警");
          }
        }

        // 情况2：存在持仓 → 为每个持仓写入突破点位
        if (updatedPositions.length > 0) {
          for (const pos of updatedPositions) {
            // 中文注释：若上次触发或写入时间在冷却期内，跳过写入持仓突破，避免重复触发
            try {
              const cdStr = await getSystemKV(`pos_breakout_cooldown:${pos.symbol}`);
              if (cdStr) {
                const cd = JSON.parse(cdStr);
                const lastAt = Number(cd.lastTriggeredAt || cd.lastWrittenAt || 0);
                if (lastAt && (Date.now() - lastAt) < POS_BREAKOUT_REWRITE_COOLDOWN_SECONDS * 1000) {
                  logger.info(`跳过持仓突破设置 ${pos.symbol}：处于${POS_BREAKOUT_REWRITE_COOLDOWN_SECONDS}秒冷却`);
                  continue;
                }
              }
            } catch {}
            const breakout = await computePositionBreakout(
              pos.symbol,
              ((pos.side ==='short' ? 'short' : 'long') as ('long'|'short')),
              pos.entry_price
            );
            if (breakout) {
              const expires = new Date(Date.now() + breakout.expires_minutes * 60 * 1000).toISOString();
              const payload = {
                up: breakout.up,
                down: breakout.down,
                timeframe: breakout.timeframe,
                expiresAt: expires,
                source: 'auto',
              };
              await setSystemKV(`pos_breakout:${pos.symbol}`, JSON.stringify(payload));
              // 中文注释：记录写入时间用于后续冷却判断
              await setSystemKV(`pos_breakout_cooldown:${pos.symbol}`, JSON.stringify({ lastWrittenAt: Date.now() }));
              logger.warn(`【持仓突破设置】${pos.symbol} up=${payload.up ?? '-'} down=${payload.down ?? '-'} (${payload.timeframe}) 有效至 ${formatChinaTime(expires)}`);
            }
          }
        }
      } catch (e) {
        logger.warn(`写入派生触发失败: ${String(e)}`);
      }
      
    } catch (agentError) {
      const message = agentError instanceof Error ? agentError.message : String(agentError);
      outcome = {
        ...outcome,
        reasonCode: decisionAuditSaved ? "post_llm_error" : "agent_error",
        message: decisionAuditSaved ? `LLM 返回已保存，后处理失败：${message}` : `LLM 执行链失败：${message}`,
        iteration: iterationCount,
        openedPosition: outcome.openedPosition || didDecisionOpenPosition() || didActionsOpenPosition(completedStepActions),
      };
      try {
        if (decisionAuditSaved) {
          if (savedDecisionId === undefined) throw new Error("已保存决策缺少行标识，不重复插入失败决策");
          const recorded = await dbClient.execute({
            sql: "UPDATE agent_decisions SET market_analysis=json_set(market_analysis,'$.__meta.postProcessing',json(?)) WHERE id=? AND iteration=?",
            args: [JSON.stringify({status:'failed',stage:'post_decision_refresh',message:safeJsonSnippet(message,1000),observedAt:getChinaTimeISO()}),savedDecisionId,iterationCount],
          });
          if (recorded.rowsAffected !== 1) throw new Error("后处理错误未能关联原决策，不重复插入失败决策");
        } else {
        await dbClient.execute({
          sql: `INSERT INTO agent_decisions 
                (timestamp, iteration, market_analysis, decision, actions_taken, account_value, positions_count)
                VALUES (?, ?, ?, ?, ?, ?, ?)`,
          args: [
            getChinaTimeISO(),
            iterationCount,
            JSON.stringify({...marketData,__meta:{strategy:getTradingStrategy(),model:llmProvider.modelName,
              scannerDecision:buildScannerDecisionAudit(opts?.triggerInfo,{
                complete:false,openedPosition:outcome.openedPosition===true,actions:completedStepActions,
                deferredScannerAlertId:getDecisionExecutionState()?.deferredScannerAlertId,
              }),
              positionCycleCandidateId:opts?.triggerInfo?.positionCycleCandidateId||null,
              positionCycleTargetProfile:opts?.triggerInfo?.positionCycleTargetProfile||null,
              decisionCompletion:{version:1,complete:false,reasonCode:'llm_execution_error',finishReason:null},
              toolEvidence:{scope:'completed_steps_only',steps:completedStepCount,captureFailed:stepAuditCaptureFailed}}}),
            [...completedStepTexts,`LLM执行链失败: ${message}`].join('\n\n'),
            JSON.stringify([
              {
                step: 0,
                toolName: "agent.generateText",
                callIdentity,
                input: compactToolPayload({model:llmProvider.modelName},1000),
                output: {
                  message: safeJsonSnippet(message, 1000),
                  durationMs: llmStartedAt === undefined ? null : Date.now() - llmStartedAt,
                  usage: extractCompletedStepUsage(completedStepUsages),
                },
                isError: true,
              },
              ...completedStepActions,
            ]),
            accountInfo.totalBalance,
            positions.length,
          ],
        });
        }
      } catch (auditError) {
        logger.warn(`记录LLM执行失败审计失败: ${String(auditError)}`);
      }
      logger.error(decisionAuditSaved ? "决策后处理失败:" : "Agent 执行失败:", agentError as any);
    }
    

  } catch (error) {
    outcome = {
      ...outcome,
      completed: false,
      reasonCode: "execution_error",
      message: error instanceof Error ? error.message : String(error),
      iteration: outcome.iteration ?? iterationCount,
      openedPosition: outcome.openedPosition || didDecisionOpenPosition(),
    };
    logger.error("交易循环执行失败:", error as any);
  } finally {
    // 中文注释：清理一次性策略覆盖，避免影响后续周期
    try { setStrategyOverride(null as any); } catch {}
    try { setDecisionOpenSymbolScope(null); } catch {}
    try { setDecisionPositionCycleCandidateContext(null); } catch {}
    isDecisionRunning = false;
  }
  nextDecisionAllowedAt = Date.now() + DECISION_MIN_INTERVAL_SECONDS * 1000;
  logger.info(`设置决策冷却：${DECISION_MIN_INTERVAL_SECONDS}秒`);
  isDecisionRunning = false;
  return outcome;
}

/**
 * 运行一次性交易决策（供扫描器高质量信号触发调用）
 * 中文注释：包装内部的 executeTradingDecision，以便对外模块在不依赖定时任务的情况下触发一次决策
 */
// 中文注释：同步 runDecisionOnce 的类型以支持扩展触发信息（包含扫描器信号和中长周期候选细节）
export async function runDecisionOnce(opts?: TradingDecisionOptions, reminder?: ScannerEntryReminderSnapshot): Promise<TradingDecisionOutcome> {
  try{
    const {dispatchDecision}=await import('./unifiedDecisionScheduler');
    if(await getOperationMode()==="trading_loop"){
      const {policy,epoch}=await portfolioConfiguration(dbClient);
      if(policy.mode!=="legacy"){
        if(reminder)return {started:false,completed:false,reasonCode:"portfolio_scope",message:"组合模式不消费扫描器入场凭据"};
        const interval=tradingIntervalMs(await getRuntimeString("TRADING_INTERVAL_MINUTES",String(DEFAULT_TRADING_INTERVAL_MINUTES)));
        const review=opts?.triggerInfo?.details==="funding_rate_critical"?"funding":opts?.triggerInfo||opts?.focusSymbols?"alert":undefined;
        if(!review&&policy.trigger==="event")return {started:false,completed:false,reasonCode:"periodic_disabled",message:"仅响应扫描事件"};
        const cycle=String(Math.floor(Date.now()/interval));
        const focusSymbols=opts?.focusSymbols??(opts?.triggerInfo?[opts.triggerInfo.symbol]:[]);
        const options={dispatchKind:"portfolio",epoch,cycle:review?[review,cycle,...focusSymbols].join("-"):cycle,review,focusSymbols};
        return await dispatchDecision(options,review?"alert":"periodic",async()=>{
          const {runPortfolio}=await import("../portfolio/runtime");
          return runPortfolio(dbClient,options);
        });
      }
    }
    return await dispatchDecision(opts,opts?.dispatchSource||(opts?.triggerInfo?'scanner':'periodic'),()=>runDispatchedDecision(opts),reminder);
  }catch(error){
    logger.warn(`统一评估入口不可用：${String(error)}`);
    return {started:false,completed:false,reasonCode:'dispatch_unavailable',message:String(error)};
  }
}
export async function runDispatchedDecision(opts?: TradingDecisionOptions,
  evaluate = executeScopedTradingDecision): Promise<TradingDecisionOutcome> {
  try {
    const alert = opts?.triggerInfo?.scannerEntryRecheck;
    if (alert) {
      const price = await readScannerAlertExecutionPrice(createExchangeClient(), alert);
      // The reminder already crossed its trigger price when dispatched; recheck requires staying inside [minPrice, maxPrice] without invalidation.
      const status = assessScannerEntryAlert(alert, quantEnvironment().id, price, Date.now(), { requireTrigger: false });
      if (status !== "ready") return {started:false,completed:false,reasonCode:`scanner_alert_${status}`,message:"提醒复评时原入场条件未满足"};
    }
    const run = () => alert ? bridgeOrderContext.run({signalId:alert.origin.signal.signalId,symbol:alert.origin.symbol},
      () => executeTradingDecision(opts,evaluate)) : executeTradingDecision(opts,evaluate);
    if (opts?.triggerInfo?.positionCycleCandidateId || opts?.triggerInfo?.positionCycleTargetProfile) {
      if (!opts.triggerInfo.positionCycleCandidateId || !opts.triggerInfo.positionCycleTargetProfile) return {
        started: false, completed: false, reasonCode: "candidate_review_context_missing", message: "中长期复核缺少候选 ID 或目标档案",
      };
      const { runPositionCycleReview } = await import("../scanner/utils/positionCycleReview");
      return await runPositionCycleReview(dbClient, { id: opts.triggerInfo.positionCycleCandidateId,
        symbol: opts.triggerInfo.symbol, targetProfile: opts.triggerInfo.positionCycleTargetProfile }, run,
        ((await getAiDecisionTimeoutSeconds()) + 300) * 1000, alert?.id);
    }
    return await run();
  } catch (e) {
    logger.warn(`一次性交易决策执行失败: ${String(e)}`);
    return {
      started: false,
      completed: false,
      reasonCode: "run_decision_error",
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

/**
 * 初始化交易系统配置
 */
export async function initTradingSystem() {
  logger.info("初始化交易系统配置...");
  
  // 1. 加载配置
  accountRiskConfig = getAccountRiskConfig();
  logger.info(`环境变量配置: 最低权益=${accountRiskConfig.stopLossUsdt} USDT, 止盈线=${accountRiskConfig.takeProfitUsdt} USDT, 最大累计亏损=${accountRiskConfig.maxLossUsdt} USDT`);
  
  // 2. 启动时优先保留数据库里已持久化的账户风控线（避免重启覆盖前端/一键调参修改），
  // 仅当数据库缺失对应键或显式开启 FORCE_ENV_ACCOUNT_RISK_ON_STARTUP=true 时才用环境变量覆盖。
  if (process.env.FORCE_ENV_ACCOUNT_RISK_ON_STARTUP === "true") {
    await syncConfigToDatabase();
  } else {
    const existingAccountRows = await dbClient.execute(
      "SELECT key FROM system_config WHERE key IN ('account_stop_loss_usdt','account_take_profit_usdt','account_max_loss_usdt')",
    );
    const existingAccountKeys = new Set(existingAccountRows.rows.map((r: any) => String(r.key)));
    if (accountRiskConfig.syncOnStartup && existingAccountKeys.size < 3) {
      const timestamp = getChinaTimeISO();
      const seedPairs: Array<[string, string]> = [
        ["account_stop_loss_usdt", accountRiskConfig.stopLossUsdt.toString()],
        ["account_take_profit_usdt", accountRiskConfig.takeProfitUsdt.toString()],
        ["account_max_loss_usdt", accountRiskConfig.maxLossUsdt.toString()],
      ];
      for (const [k, v] of seedPairs) {
        if (!existingAccountKeys.has(k)) {
          await dbClient.execute({
            sql: "INSERT OR IGNORE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)",
            args: [k, v, timestamp],
          });
        }
      }
    }
    await loadConfigFromDatabase();
  }
  
  // 2.1 运行参数从环境变量同步到数据库（补缺/一次性初始化）
  try {
    const syncOnStartup = (process.env.RUNTIME_SYNC_ON_STARTUP || "true") === "true";
    const wantsInitOnce = process.env.RUNTIME_INIT_FROM_ENV_ONCE === "true";
    if (syncOnStartup || wantsInitOnce) {
      const now = getChinaTimeISO();
      const runtimeKeys: Array<[string,string,any]> = [
        ["TRADING_LOOPS_ENABLED","TRADING_LOOPS_ENABLED","false"],
        ["TRADING_INTERVAL_MINUTES","TRADING_INTERVAL_MINUTES",DEFAULT_TRADING_INTERVAL_MINUTES],
        ["TRADING_STRATEGY","TRADING_STRATEGY","balanced"],
        ["TRADING_SYMBOLS","TRADING_SYMBOLS","BTC,ETH,SOL,XRP,DOGE,BCH"],
        ["MAX_POSITIONS","MAX_POSITIONS",5],
        ["MAX_LEVERAGE","MAX_LEVERAGE",15],
        ["MAX_HOLDING_HOURS","MAX_HOLDING_HOURS",36],
        ["EXTREME_STOP_LOSS_PERCENT","EXTREME_STOP_LOSS_PERCENT",-30],
        ["ENABLE_SIGNAL_TRIGGER","ENABLE_SIGNAL_TRIGGER","true"],
        ["SIGNAL_CHECK_INTERVAL_SECONDS","SIGNAL_CHECK_INTERVAL_SECONDS",10],
        ["SIGNAL_COOLDOWN_SECONDS","SIGNAL_COOLDOWN_SECONDS",60],
        ["SIGNAL_MIN_CYCLES_COOLDOWN","SIGNAL_MIN_CYCLES_COOLDOWN",1],
        ["PRICE_SPIKE_PERCENT","PRICE_SPIKE_PERCENT",1],
        ["VOLUME_SPIKE_MULTIPLIER","VOLUME_SPIKE_MULTIPLIER",2],
        ["MACD_CROSS_ENABLED","MACD_CROSS_ENABLED","true"],
        ["MACD_MIN_ABS","MACD_MIN_ABS",0.3],
        ["ENABLE_DATA_SIGNAL_RULES","ENABLE_DATA_SIGNAL_RULES","true"],
        ["ENABLE_PRICE_SPIKE_RULE","ENABLE_PRICE_SPIKE_RULE","true"],
        ["ENABLE_VOLUME_SPIKE_RULE","ENABLE_VOLUME_SPIKE_RULE","true"],
        ["SIGNAL_PRICE_VOLUME_TIMEFRAME","SIGNAL_PRICE_VOLUME_TIMEFRAME","1m"],
        ["SIGNAL_MACD_TIMEFRAME","SIGNAL_MACD_TIMEFRAME","3m"],
        ["ALLOW_TEXT_ALERT_FALLBACK","ALLOW_TEXT_ALERT_FALLBACK","false"],
        ["ENABLE_AUTO_ALERT_FALLBACK","ENABLE_AUTO_ALERT_FALLBACK","false"],
        ["DECISION_MIN_INTERVAL_SECONDS","DECISION_MIN_INTERVAL_SECONDS",60],
        ["ALERT_REWRITE_COOLDOWN_MINUTES","ALERT_REWRITE_COOLDOWN_MINUTES",10],
        ["ALERT_REWRITE_DELTA_RATIO","ALERT_REWRITE_DELTA_RATIO",0.002],
        ["SCANNER_ALERT_LIMIT_ENABLED","SCANNER_ALERT_LIMIT_ENABLED","true"],
        ["SCANNER_ALERT_LIMIT_SCOPE","SCANNER_ALERT_LIMIT_SCOPE","type_direction"],
        ["SCANNER_ALERT_MAX_PER_SCOPE","SCANNER_ALERT_MAX_PER_SCOPE",2],
        ["SCANNER_ALERT_BATCH_TTL_MINUTES","SCANNER_ALERT_BATCH_TTL_MINUTES",120],
        ["CLEAR_ALL_ALERTS_ON_START","CLEAR_ALL_ALERTS_ON_START","false"],
        ["CLEAR_EXPIRED_ALERTS_ON_START","CLEAR_EXPIRED_ALERTS_ON_START","true"],
        ["ALERT_CLEAR_SIBLINGS_ON_TRIGGER","ALERT_CLEAR_SIBLINGS_ON_TRIGGER","true"],
        ["ALERT_CLEAR_CROSS_TYPES_ON_TRIGGER","ALERT_CLEAR_CROSS_TYPES_ON_TRIGGER","true"],
        ["POS_BREAKOUT_REWRITE_COOLDOWN_SECONDS","POS_BREAKOUT_REWRITE_COOLDOWN_SECONDS",600],
        ["NEWS_INSIGHT_ENABLED","NEWS_INSIGHT_ENABLED","true"],
        ["NEWS_INSIGHT_FEED_URLS","NEWS_INSIGHT_FEED_URLS",""],
        ["NEWS_INSIGHT_INTERVAL_MINUTES","NEWS_INSIGHT_INTERVAL_MINUTES",360],
        ["NEWS_INSIGHT_LOOKBACK_HOURS","NEWS_INSIGHT_LOOKBACK_HOURS",24],
        ["NEWS_INSIGHT_MAX_ITEMS","NEWS_INSIGHT_MAX_ITEMS",30],
        ["NEWS_INSIGHT_PROMPT_MAX_CHARS","NEWS_INSIGHT_PROMPT_MAX_CHARS",1800],
        ["NEWS_INSIGHT_MODEL_NAME","NEWS_INSIGHT_MODEL_NAME",""],
        ["NEWS_INSIGHT_TIMEOUT_SECONDS","NEWS_INSIGHT_TIMEOUT_SECONDS",120],
        ["NEWS_INSIGHT_RETENTION_DAYS","NEWS_INSIGHT_RETENTION_DAYS",14],
        ...Object.entries(NEWS_CALENDAR_DEFAULTS).map(([key, value]): [string, string, any] => [key, key, value]),
        // 入场硬门槛参数
        ["ENABLE_REGIME_GATE","ENABLE_REGIME_GATE","true"],
        ["REGIME_SCORE_THRESHOLD","REGIME_SCORE_THRESHOLD",35],
        ["OPEN_MAX_SPREAD","OPEN_MAX_SPREAD",3],
        ["ENABLE_IDLE_TRIAL_OVERRIDE","ENABLE_IDLE_TRIAL_OVERRIDE","true"],
        ["IDLE_TRIAL_MAX_SPREAD","IDLE_TRIAL_MAX_SPREAD",1.5],
        ["IDLE_TRIAL_IMBALANCE_TOLERANCE","IDLE_TRIAL_IMBALANCE_TOLERANCE",0.05],
        ["IDLE_TRIAL_DIRECTIONAL_BIAS","IDLE_TRIAL_DIRECTIONAL_BIAS",0.54],
        ["PROBE_IN_CHOP_ENABLED","PROBE_IN_CHOP_ENABLED","true"],
        ["PROBE_IN_CHOP_SCORE_MIN","PROBE_IN_CHOP_SCORE_MIN",85],
        ["PROBE_IN_CHOP_VOL_RATIO_MIN","PROBE_IN_CHOP_VOL_RATIO_MIN",1.2],
        ["PROBE_IN_CHOP_CAP_PERCENT","PROBE_IN_CHOP_CAP_PERCENT",0.07],
        ["PROBE_IN_CHOP_MAX_LEVERAGE","PROBE_IN_CHOP_MAX_LEVERAGE",2],
        ["OPEN_SLIPPAGE_WARN_PERCENT","OPEN_SLIPPAGE_WARN_PERCENT",2],
        ["OPEN_SLIPPAGE_ROLLBACK_PERCENT","OPEN_SLIPPAGE_ROLLBACK_PERCENT",0],
        // 中文注释：横盘高分条件放行参数（默认值）
        ["CHOP_HIGH_SCORE_ENABLED","CHOP_HIGH_SCORE_ENABLED","true"],
        ["CHOP_HIGH_SCORE_MIN","CHOP_HIGH_SCORE_MIN",75],
        ["CHOP_HIGH_SCORE_CAP_PERCENT","CHOP_HIGH_SCORE_CAP_PERCENT",0.10],
        ["CHOP_HIGH_SCORE_MAX_LEVERAGE","CHOP_HIGH_SCORE_MAX_LEVERAGE",5],
      ];
      // 读取已有值
      const existing = await dbClient.execute({ sql: `SELECT key FROM system_config WHERE key LIKE 'runtime:%'`, args: [] });
      const existingKeys = new Set<string>((existing.rows || []).map((r: any) => r.key as string));
      const initOnce = wantsInitOnce && !existingKeys.has("runtime:INIT_DONE");
      let wrote = 0;
      for (const [k, envKey, defVal] of runtimeKeys) {
        const dbKey = `runtime:${k}`;
        const envVal = process.env[envKey] ?? String(defVal);
        // 补缺写入，或在 initOnce 模式下首次全量写入
        if (initOnce || (syncOnStartup && !existingKeys.has(dbKey))) {
          await dbClient.execute({ sql: `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)`, args: [dbKey, String(envVal), now] });
          wrote++;
        }
      }
      if (wrote > 0) {
        logger.info(`运行参数已从环境变量同步到数据库（${wrote} 项，${initOnce ? '一次性初始化' : '补缺'}）`);
      }
      // 一次性初始化标记写入，避免重复
      if (initOnce) {
        await dbClient.execute({ sql: `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)`, args: ["runtime:INIT_DONE", "true", now] });
        process.env.RUNTIME_INIT_FROM_ENV_ONCE = "false";
      }
    }
  } catch (e) {
    logger.warn(`运行参数环境同步失败: ${String(e)}`);
  }
  
  // 3. 启动时清理预警任务（支持清理全部或仅过期，默认仅过期）
  const deleteAllAlerts = await getRuntimeString("CLEAR_ALL_ALERTS_ON_START", "false") === "true";
  if (deleteAllAlerts || await getRuntimeString("CLEAR_EXPIRED_ALERTS_ON_START", "true") === "true") {
    await cleanAlertsOnStartup(deleteAllAlerts);
  }

  logger.info(`最终配置: 最低权益=${accountRiskConfig.stopLossUsdt} USDT, 止盈线=${accountRiskConfig.takeProfitUsdt} USDT, 最大累计亏损=${accountRiskConfig.maxLossUsdt} USDT`);

  // 刷新一次信号参数至运行时（不重启监控，稍后由 startTradingLoop 再启动）
  try { await refreshRuntimeSignalConfig(false); } catch {}

  // 刷新一次入场门槛参数（从数据库覆盖到环境变量），确保开仓工具读取最新阈值
  try { await refreshEntryGateConfigFromDB(); } catch {}

  // 启动时创建默认的组合指标预警（避免单指标高频触发）
  if (ENABLE_DEFAULT_COMPOSITE_ALERTS) {
    try {
      await createDefaultCompositeIndicatorTasks();
    } catch (e) {
      logger.warn(`创建默认组合指标预警失败: ${String(e)}`);
    }
  }
}

/**
 * 从数据库刷新入场门槛参数到环境变量（供开仓工具读取）
 * 中文注释：读取 system_config 中的 runtime:* 键，将其写入 process.env
 */
export async function refreshEntryGateConfigFromDB() {
  try {
    const res = await dbClient.execute({
      sql: `SELECT key, value FROM system_config WHERE key LIKE 'runtime:%'`,
      args: [],
    });
    const gateKeys = new Set([
      'runtime:EXCHANGE','runtime:GATE_USE_TESTNET','runtime:OKX_USE_TESTNET','runtime:BINANCE_USE_TESTNET',
      'runtime:BINANCE_USE_WEBSOCKET','runtime:BINANCE_WS_URL','runtime:OKX_WS_URL',
      'runtime:GATE_API_KEY','runtime:GATE_API_SECRET','runtime:OKX_API_KEY','runtime:OKX_API_SECRET','runtime:OKX_API_PASSPHRASE',
      'runtime:BINANCE_API_KEY','runtime:BINANCE_API_SECRET',
      'runtime:ENABLE_REGIME_GATE','runtime:REGIME_SCORE_THRESHOLD','runtime:OPEN_MAX_SPREAD',
      'runtime:MARKET_GATE_PROFILE_MODE','runtime:TESTNET_GATE_RELAXED','runtime:TESTNET_DEPTH_MULTIPLIER_CAP','runtime:TESTNET_REALTIME_VOLUME_RATIO_CAP',
      'runtime:SCANNER_TIERED_MIN_VOLUME_BY_TIER','runtime:SCANNER_TIERED_MAX_SPREAD_BY_TIER','runtime:SCANNER_TESTNET_TIERED_MIN_VOLUME','runtime:SCANNER_TESTNET_TIERED_MAX_SPREAD_PCT',
      'runtime:SMALL_SYMBOL_DIRECT_OPEN_MAX_POSITION_PERCENT','runtime:SMALL_SYMBOL_DIRECT_OPEN_MAX_LEVERAGE',
      'runtime:MEDIUM_SYMBOL_DIRECT_OPEN_MAX_POSITION_PERCENT','runtime:MEDIUM_SYMBOL_DIRECT_OPEN_MAX_LEVERAGE',
      'runtime:ENABLE_IDLE_TRIAL_OVERRIDE','runtime:IDLE_TRIAL_MAX_SPREAD','runtime:IDLE_TRIAL_IMBALANCE_TOLERANCE','runtime:IDLE_TRIAL_DIRECTIONAL_BIAS',
      'runtime:PROBE_IN_CHOP_ENABLED','runtime:PROBE_IN_CHOP_SCORE_MIN','runtime:PROBE_IN_CHOP_VOL_RATIO_MIN','runtime:PROBE_IN_CHOP_CAP_PERCENT','runtime:PROBE_IN_CHOP_MAX_LEVERAGE',
      'runtime:OPEN_SLIPPAGE_WARN_PERCENT','runtime:OPEN_SLIPPAGE_ROLLBACK_PERCENT',
      // 中文注释：横盘高分条件放行参数
      'runtime:CHOP_HIGH_SCORE_ENABLED','runtime:CHOP_HIGH_SCORE_MIN','runtime:CHOP_HIGH_SCORE_CAP_PERCENT','runtime:CHOP_HIGH_SCORE_MAX_LEVERAGE',
      // 策略类型（覆盖环境变量，以DB为准）
      'runtime:TRADING_STRATEGY',
    ]);
    for (const row of res.rows) {
      const k = String((row as any).key);
      const v = String((row as any).value);
      if (gateKeys.has(k)) {
        const envKey = k.replace('runtime:', '');
        process.env[envKey] = v;
      }
    }
    logger.info('入场门槛参数已从数据库刷新到环境变量');
  } catch (e) {
    logger.warn(`刷新入场门槛参数失败: ${String(e)}`);
  }
}

/**
 * 运行时更新账户风控线（止损/止盈），并同步到数据库
 * 中文注释：前端改动后可即时刷新运行阈值，保障下一次风控检查使用最新值
 */
export async function updateAccountRiskThresholds(
  stopLossUsdt: number,
  takeProfitUsdt: number,
  maxLossUsdt = accountRiskConfig.maxLossUsdt,
) {
  const sl = Number.parseFloat(String(stopLossUsdt));
  const tp = Number.parseFloat(String(takeProfitUsdt));
  const ml = Number.parseFloat(String(maxLossUsdt));
  if (!Number.isFinite(sl) || !Number.isFinite(tp) || !Number.isFinite(ml) || sl < 0 || tp <= 0 || ml < 0) {
    logger.warn(`忽略非法账户风控阈值: stopLoss=${stopLossUsdt}, takeProfit=${takeProfitUsdt}, maxLoss=${maxLossUsdt}`);
    return;
  }
  accountRiskConfig = {
    stopLossUsdt: sl,
    takeProfitUsdt: tp,
    maxLossUsdt: ml,
    syncOnStartup: accountRiskConfig.syncOnStartup,
  };
  process.env.ACCOUNT_STOP_LOSS_USDT = String(sl);
  process.env.ACCOUNT_TAKE_PROFIT_USDT = String(tp);
  process.env.ACCOUNT_MAX_LOSS_USDT = String(ml);
  await syncConfigToDatabase(accountRiskConfig);
  logger.info(`账户风控线已更新: 最低权益=${sl} USDT, 止盈线=${tp} USDT, 最大累计亏损=${ml} USDT`);
}

/**
 * 读取运行参数（优先 DB → env → 默认），为后续动态刷新准备
 */
export async function getRuntimeConfig(): Promise<Record<string, any>> {
  const pickKV = async (dbKey: string, envKey: string, defVal: any) => {
    const vDb = await getSystemKV(dbKey);
    if (vDb !== null && vDb !== undefined) return vDb;
    const vEnv = process.env[envKey];
    if (vEnv !== undefined) return vEnv;
    return String(defVal);
  };
  return {
    TRADING_INTERVAL_MINUTES: Number.parseInt(String(await pickKV('runtime:TRADING_INTERVAL_MINUTES','TRADING_INTERVAL_MINUTES',DEFAULT_TRADING_INTERVAL_MINUTES))),
    ENABLE_SIGNAL_TRIGGER: String(await pickKV('runtime:ENABLE_SIGNAL_TRIGGER','ENABLE_SIGNAL_TRIGGER','true')) === 'true',
    SIGNAL_CHECK_INTERVAL_SECONDS: Number.parseInt(String(await pickKV('runtime:SIGNAL_CHECK_INTERVAL_SECONDS','SIGNAL_CHECK_INTERVAL_SECONDS',10))),
    SIGNAL_COOLDOWN_SECONDS: Number.parseInt(String(await pickKV('runtime:SIGNAL_COOLDOWN_SECONDS','SIGNAL_COOLDOWN_SECONDS',60))),
    SIGNAL_MIN_CYCLES_COOLDOWN: Number.parseInt(String(await pickKV('runtime:SIGNAL_MIN_CYCLES_COOLDOWN','SIGNAL_MIN_CYCLES_COOLDOWN',1))),
    PRICE_SPIKE_PERCENT: Number.parseFloat(String(await pickKV('runtime:PRICE_SPIKE_PERCENT','PRICE_SPIKE_PERCENT',1))),
    VOLUME_SPIKE_MULTIPLIER: Number.parseFloat(String(await pickKV('runtime:VOLUME_SPIKE_MULTIPLIER','VOLUME_SPIKE_MULTIPLIER',2))),
    MACD_CROSS_ENABLED: String(await pickKV('runtime:MACD_CROSS_ENABLED','MACD_CROSS_ENABLED','true')) !== 'false',
    MACD_MIN_ABS: Number.parseFloat(String(await pickKV('runtime:MACD_MIN_ABS','MACD_MIN_ABS',0.3))),
    SIGNAL_PRICE_VOLUME_TIMEFRAME: String(await pickKV('runtime:SIGNAL_PRICE_VOLUME_TIMEFRAME','SIGNAL_PRICE_VOLUME_TIMEFRAME','1m')).toLowerCase(),
    SIGNAL_MACD_TIMEFRAME: String(await pickKV('runtime:SIGNAL_MACD_TIMEFRAME','SIGNAL_MACD_TIMEFRAME','3m')).toLowerCase(),
    POS_BREAKOUT_REWRITE_COOLDOWN_SECONDS: Number.parseInt(String(await pickKV('runtime:POS_BREAKOUT_REWRITE_COOLDOWN_SECONDS','POS_BREAKOUT_REWRITE_COOLDOWN_SECONDS',600))),
  };
}

/**
 * 启动交易循环
 */
export async function startTradingLoop(options?: {
  runImmediately?: boolean; initialDelayMs?: number; isCurrent?: () => boolean;
}) {
  const generation = tradingLifecycleGeneration;
  const isCurrent = () => generation === tradingLifecycleGeneration && options?.isCurrent?.() !== false;
  if (!(await isTradingLoopsEnabled()) || await getOperationMode() !== "trading_loop") return;
  if (tradingLoopScheduler || !isCurrent()) return;

  try {
    const symbols = await getSymbols();
    logger.info(`支持币种: ${symbols.join(", ")}`);
  } catch {
    logger.info(`支持币种: ${RISK_PARAMS.TRADING_SYMBOLS.join(", ")}`);
  }
  if (!isCurrent()) return;
  await runStartupTradeStateCheck();
  const interval = await getRuntimeString("TRADING_INTERVAL_MINUTES", String(DEFAULT_TRADING_INTERVAL_MINUTES));
  const intervalMs = tradingIntervalMs(interval);
  if (!(await isTradingLoopsEnabled()) || await getOperationMode() !== "trading_loop") return;
  if (tradingLoopScheduler || !isCurrent()) return;

  tradingLoopScheduler = createSerialTaskScheduler({
    name: "periodic-trading-loop",
    intervalMs,
    task: async () => {
      if (!(await isTradingLoopsEnabled()) || await getOperationMode() !== "trading_loop") return;
      if (generation === tradingLifecycleGeneration) await runDecisionOnce();
    },
  });
  tradingLoopScheduler.start({ runImmediately: options?.runImmediately !== false, initialDelayMs: options?.initialDelayMs });
  portfolioScanner = createSerialTaskScheduler({
    // Start shortly after each candle closes. A fixed sleep after REST work drifts toward stale candles.
    name: "portfolio-signal-scan", intervalMs: 60000, alignOffsetMs: 3000,
    task: async () => {
      const current = () => generation === tradingLifecycleGeneration;
      if (!current() || !(await isTradingLoopsEnabled()) || await getOperationMode() !== "trading_loop") return;
      const {policy,epoch}=await portfolioConfiguration(dbClient);
      if (policy.mode==="legacy" || !policy.trigger || policy.trigger==="periodic") return;
      const {loadDispatchConfig,portfolioScanReady}=await import("../services/decisionDispatch");
      const config=await loadDispatchConfig(dbClient);
      const dueSoon = () => {
        const state=tradingLoopScheduler?.getStatus();
        return policy.trigger==="hybrid" && (!state || state.running ||
          // Leave at most two minutes of cooldown inside the three-minute periodic queue TTL.
          Date.parse(state.nextRunAt || "")-Date.now()<Math.max(1,config.minIntervalMinutes-2)*60000);
      };
      const environment=quantEnvironment().id;
      if(dueSoon() || !await portfolioScanReady(dbClient,environment,config))return;
      const {scanPortfolioSignals}=await import("../scanner/portfolioSignals");
      const signalBatch=await scanPortfolioSignals(createExchangeClient(),await getSymbols());
      if(!signalBatch || !current() || dueSoon() || environment!==quantEnvironment().id ||
        (await portfolioConfiguration(dbClient)).epoch!==epoch || await getOperationMode()!=="trading_loop")return;
      const {dispatchDecision}=await import("./unifiedDecisionScheduler");
      const options={dispatchKind:"portfolio",epoch,cycle:"event-"+signalBatch.closedAt,signalBatch};
      if(!current())return;
      await dispatchDecision(options,"scanner",async()=>{throw Error("dispatch_required");});
    },
    onError: () => logger.warn("组合行情扫描失败，等待下一轮"),
  });
  portfolioScanner.start();
  logger.info(`交易循环已调度，间隔: ${interval} 分钟`);
  await startSignalMonitor({ isCurrent });
}

async function runStartupTradeStateCheck(): Promise<void> {
  if (String(process.env.STARTUP_TRADE_STATE_CHECK || "true").toLowerCase() === "false") {
    logger.info("交易启动自检已关闭");
    return;
  }
  const configuredSeconds = Number(process.env.STARTUP_TRADE_STATE_CHECK_MIN_SECONDS || "30");
  const minIntervalMs = Math.max(5, Number.isFinite(configuredSeconds) ? configuredSeconds : 30) * 1000;
  const block = String(process.env.STARTUP_TRADE_STATE_CHECK_BLOCK || "false").toLowerCase() === "true";

  await gateTradingStartupCheck(minIntervalMs, async () => {
    try {
      const result = await runTradingStartupCheck({
        dbClient,
        exchangeClient: createExchangeClient(),
        inconsistentLimit: Number.parseInt(process.env.STARTUP_TRADE_STATE_CHECK_RECONCILIATION_LIMIT || "20"),
      });
      setLatestTradingStartupCheckResult(result);
      logTradingStartupCheckResult(result);
      if (!result.ok && block) {
        throw new Error(`交易启动自检未通过，已阻止交易循环启动: ${result.issues.length} 个问题`);
      }
      return result.ok;
    } catch (error) {
      if (block) throw error;
      logger.warn({ error }, "交易启动自检失败，按告警模式继续启动");
      return false;
    }
  });
}

/** Update the active cadence without starting a stopped or blocked scheduler. */
export async function updateTradingInterval(minutes: number) {
  const intervalMs = tradingIntervalMs(minutes);
  if (tradingLoopScheduler) tradingLoopScheduler.updateInterval(intervalMs);
  process.env.TRADING_INTERVAL_MINUTES = String(minutes);
  logger.info(`更新交易循环间隔为 ${minutes} 分钟`);
}

/**
 * 重置交易开始时间（用于恢复之前的交易）
 */
export function setTradingStartTime(time: Date) {
  tradingStartTime = time;
}

/**
 * 重置迭代计数（用于恢复之前的交易）
 */
export function setIterationCount(count: number) {
  iterationCount = count;
}

/**
 * 启动异动信号监控
 * 检测不同时间周期的异常波动（如MACD交叉、价格/成交量突变），在触发时主动执行一次交易决策
 */
let signalMonitorScheduler: SerialTaskScheduler | null = null;
// 中文注释：监控模式标记；为 true 时仅消费由决策创建的预警/指标任务，不进行基于数据的触发
let MONITOR_CONSUME_ONLY = false;

export async function startSignalMonitor(opts?: { consumeTasksOnly?: boolean; isCurrent?: () => boolean }) {
  const generation = tradingLifecycleGeneration;
  if (!(await isTradingLoopsEnabled()) || !SIGNAL_TRIGGER_ENABLED) return;
  const mode = await getOperationMode();
  if (generation !== tradingLifecycleGeneration || opts?.isCurrent?.() === false) return;
  MONITOR_CONSUME_ONLY = !!opts?.consumeTasksOnly || mode === "market_scanner";
  if (signalMonitorScheduler) return;

  logger.info(`启动信号触发监控：每${SIGNAL_CHECK_INTERVAL_SECONDS}秒检测一次，冷却${SIGNAL_COOLDOWN_SECONDS}秒${MONITOR_CONSUME_ONLY ? "（仅消费预警/指标任务）" : ""}`);
  // 周期检测
  signalMonitorScheduler = createSerialTaskScheduler({
    name: "trading-signal-monitor",
    intervalMs: Math.max(5, SIGNAL_CHECK_INTERVAL_SECONDS) * 1000,
    task: checkAndTriggerSignals,
    onError: (error) => logger.warn(`信号监控调度失败: ${String(error)}`),
  });
  signalMonitorScheduler.start();
}

/**
 * 检测并在触发时执行交易决策
 */
async function checkAndTriggerSignals() {
  try {
    if (!(await isTradingLoopsEnabled())) {
      logger.warn("自动交易循环总开关已关闭，停止信号触发监控");
      stopTradingLoop();
      return;
    }
    if(await getOperationMode()==="trading_loop"){
      const cfg=await portfolioConfiguration(dbClient);
      if(cfg.policy.mode!=="legacy"){
        const {dueReview}=await import("../portfolio/review");
        const {quantEnvironment}=await import("../quant/environment");
        const config=await loadDispatchConfig(dbClient);
        const focusSymbols=await dueReview(dbClient,createExchangeClient(),quantEnvironment().id,cfg.epoch,Date.now(),config.enabled?config.gapMinutes:0);
        if(focusSymbols.length)await runDecisionOnce({focusSymbols,dispatchSource:"alert"});
        return;
      }
    }
    // 决策执行期间禁用信号触发
    if (isDecisionRunning && !(await loadDispatchConfig(dbClient)).enabled) {
      logger.info("跳过信号触发：交易决策正在执行");
      return;
    }
    // 最小间隔未到，跳过触发
    if (Date.now() < nextDecisionAllowedAt) {
      const leftSec = Math.max(0, Math.ceil((nextDecisionAllowedAt - Date.now()) / 1000));
      logger.info(`跳过信号触发：决策冷却中，剩余${leftSec}秒`);
      return;
    }
    const exchangeClient = createExchangeClient();
    const now = Date.now();
    const inCooldown = (now - lastSignalTriggerAt) < SIGNAL_COOLDOWN_SECONDS * 1000;
    const cycleReady = (iterationCount - lastSignalTriggerIteration) >= SIGNAL_MIN_CYCLES_COOLDOWN;

  const SYMBOLS_RT = await getSymbols();
  for (const symbol of SYMBOLS_RT) {
    const contract = `${symbol}_USDT`;

      // 获取可配置时间框架的数据（轻量）
      const candlesDet = await sharedMarketDataCache.getCandles(contract, priceVolTimeframe, 20);
      const candlesMacd = await sharedMarketDataCache.getCandles(contract, macdTimeframe, 30);

      // 指标计算
      const indDet = calculateIndicators(candlesDet);
      const closesMacd = candlesMacd
        .map((c: any) => (c && typeof c === 'object' && 'c' in c) ? Number.parseFloat(c.c) : Array.isArray(c) ? Number.parseFloat(c[2]) : NaN)
        .filter((n: number) => Number.isFinite(n));

      // 3分钟MACD当前与前一值（用于交叉判断）
      const macdCurrent = closesMacd.length >= 26 ? calcMACD(closesMacd) : 0;
      const macdPrev = closesMacd.length >= 27 ? calcMACD(closesMacd.slice(0, -1)) : 0;

      // 1分钟价格变化（上一根→最新）
      const prevCloseDet = indDet.currentPrice && candlesDet.length >= 2
        ? ((): number => {
            const lastTwo = candlesDet.slice(-2);
            const prev = lastTwo[0];
            if (prev && typeof prev === 'object' && 'c' in prev) return Number.parseFloat(prev.c);
            if (Array.isArray(prev)) return Number.parseFloat(prev[2]);
            return indDet.currentPrice; // 兜底
          })()
        : indDet.currentPrice;

      const priceChangePercent = prevCloseDet > 0
        ? Math.abs((indDet.currentPrice - prevCloseDet) / prevCloseDet * 100)
        : 0;

      // 1分钟成交量突变（最近一根与均值比较）
      const avgVolDet = indDet.avgVolume;
      const volSpike = avgVolDet > 0 && indDet.volume > avgVolDet * VOLUME_SPIKE_MULTIPLIER;

      // 上一状态记录
      const prev = prevSeriesMap.get(symbol) || {};

    // 触发条件集合
    const triggers: string[] = [];
    const triggeredKeys: string[] = [];
    let scannerObservation = false;
    let scannerRecheck: {key:string; snapshot:string; alert:ScannerEntryAlert} | undefined;

      // 条件1：MACD交叉（由负转正或由正转负）—— 仅在完整监控模式下评估
      if (!MONITOR_CONSUME_ONLY && ENABLE_DATA_SIGNAL_RULES && MACD_CROSS_ENABLED && closesMacd.length >= 27) {
        const crossed = (macdPrev <= 0 && macdCurrent > 0) || (macdPrev >= 0 && macdCurrent < 0);
        const magnitudeOk = Math.abs(macdCurrent) >= MACD_MIN_ABS;
        if (crossed && magnitudeOk) {
          triggers.push(`MACD交叉(${macdTimeframe}): ${macdPrev.toFixed(3)} → ${macdCurrent.toFixed(3)}`);
        }
      }

      // 条件2：价格异动（1分钟）—— 仅在完整监控模式下评估
      if (!MONITOR_CONSUME_ONLY && ENABLE_DATA_SIGNAL_RULES && ENABLE_PRICE_SPIKE_RULE && priceChangePercent >= PRICE_SPIKE_PERCENT) {
        triggers.push(`价格异动(${priceVolTimeframe}): ${priceChangePercent.toFixed(2)}% ≥ ${PRICE_SPIKE_PERCENT}%`);
      }

      // 条件3：成交量突变（1分钟）—— 仅在完整监控模式下评估
      if (!MONITOR_CONSUME_ONLY && ENABLE_DATA_SIGNAL_RULES && ENABLE_VOLUME_SPIKE_RULE && volSpike) {
        triggers.push(`成交量突变(${priceVolTimeframe}): ${indDet.volume.toFixed(2)} ≥ ${VOLUME_SPIKE_MULTIPLIER}×均值(${avgVolDet.toFixed(2)})`);
      }

    // ====== 派生触发：决策预警与持仓突破 ======
    try {
      const priceNow = indDet.currentPrice;
      for (const direction of ["up","down"] as const) {
        const key = `alert:${symbol}:${direction}`;
        const snapshot = await getSystemKV(key);
        if (!snapshot) continue;
        const alert = JSON.parse(snapshot);
        if (alert.scannerEntry !== undefined) {
          const entry = readScannerEntryAlert(alert.scannerEntry);
          const status = entry && entry.origin.symbol === symbol && entry.direction === direction
            ? assessScannerEntryAlert(entry, quantEnvironment().id, priceNow) : "invalid_context";
          if (status === "ready" && entry && !scannerRecheck) scannerRecheck = {key,snapshot,alert:entry};
          else if (status !== "waiting" && status !== "ready") {
            const retired = entry && status !== "invalid_context"
              ? await retireScannerEntryAlert(dbClient, key, snapshot, entry, status)
              : await consumeScannerEntryAlert(dbClient, key, snapshot);
            if (retired) logger.info({event:"scanner_entry_alert_terminal",alertId:entry?.id,symbol,status},"等待入场提醒已终止");
          }
          continue;
        }
        const expOk = alert.expiresAt ? (Date.now() <= new Date(alert.expiresAt).getTime()) : true;
        if (expOk) {
          if (direction === "up" ? priceNow >= alert.price : priceNow <= alert.price) {
            triggers.push(`派生预警(${alert.timeframe || 'N/A'}): ${symbol} ${direction} 价=${alert.price}`);
            triggeredKeys.push(key);
            scannerObservation ||= alert.scannerObservation === true;
          }
        } else {
          await consumeScannerEntryAlert(dbClient,key,snapshot);
        }
      }

      // 读取持仓突破
      const posKV = await getSystemKV(`pos_breakout:${symbol}`);
      if (posKV) {
        const br = JSON.parse(posKV);
        const expOk = br.expiresAt ? (Date.now() <= new Date(br.expiresAt).getTime()) : true;
        if (expOk) {
          const priceNow = indDet.currentPrice;
          const hitUp = (br.up && Number.isFinite(br.up)) ? (priceNow >= br.up) : false;
          const hitDown = (br.down && Number.isFinite(br.down)) ? (priceNow <= br.down) : false;
          if (hitUp || hitDown) {
            triggers.push(`持仓突破(${br.timeframe || 'N/A'}): ${symbol} ${hitUp ? '上破' : '下破'} 价=${hitUp ? br.up : br.down}`);
            triggeredKeys.push(`pos_breakout:${symbol}`);
          }
        } else {
          await deleteSystemKV(`pos_breakout:${symbol}`);
        }
      }

      // 读取指标任务并评估
      const indicatorKV = await getSystemKV(`indicator_task:${symbol}`);
      if (indicatorKV) {
        try {
          const task = JSON.parse(indicatorKV);
          const expOk = task.expiresAt ? (Date.now() <= new Date(task.expiresAt).getTime()) : true;
          if (!expOk) {
            await deleteSystemKV(`indicator_task:${symbol}`);
          } else {
            const tf = (task.timeframe || macdTimeframe);
            // 使用已获取的数据进行规则评估（MACD/RSI/成交量/ATR简化判断）
            const priceNow = indDet.currentPrice;
            const macdCur = macdCurrent;
            const macdPrevVal = macdPrev;
            const rsi7 = indDet.rsi7 || 0;
            const rsi14 = indDet.rsi14 || 0;
            const vol = indDet.volume || 0;
            const avgVol = indDet.avgVolume || 0;
            const hits: boolean[] = [];
            const hitMsgs: string[] = [];
            for (const rule of (task.rules || [])) {
              // MACD交叉规则：兼容旧参数 min_abs，以及新参数 cross='bullish'|'bearish'
              // 中文注释：如果提供 cross，则仅在指定方向交叉时命中；否则任意方向交叉均可。始终要求当前MACD绝对值不小于 min_abs。
              if (rule.type === 'macd_cross') {
                const minAbs = Number.parseFloat(rule.params?.min_abs || '0.3');
                const hasBullish = (macdPrevVal <= 0 && macdCur > 0);
                const hasBearish = (macdPrevVal >= 0 && macdCur < 0);
                const crossPref = String(rule.params?.cross || '').toLowerCase();
                const crossed = crossPref === 'bullish' ? hasBullish : crossPref === 'bearish' ? hasBearish : (hasBullish || hasBearish);
                const magnitudeOk = Math.abs(macdCur) >= minAbs;
                const ok = crossed && magnitudeOk;
                hits.push(!!ok);
                if (ok) {
                  const dir = hasBullish ? '金叉' : hasBearish ? '死叉' : '交叉';
                  hitMsgs.push(`MACD${dir} prev=${macdPrevVal.toFixed(3)} cur=${macdCur.toFixed(3)} min_abs=${minAbs}`);
                }
              // RSI规则：兼容旧参数 overbought/oversold，以及新参数 period/threshold/condition('above'|'below')
              // 中文注释：若提供 period/threshold/condition，则按指定周期与阈值比较；否则使用超买/超卖边界判定。
              } else if (rule.type === 'rsi') {
                const periodRaw = rule.params?.period;
                const condRaw = rule.params?.condition;
                const thRaw = rule.params?.threshold;
                let ok = false;
                if (periodRaw !== undefined && condRaw !== undefined && thRaw !== undefined) {
                  const period = Number.parseInt(String(periodRaw)) === 7 ? 7 : 14; // 仅支持7或14
                  const val = period === 7 ? rsi7 : rsi14;
                  const threshold = Number.parseFloat(String(thRaw));
                  const condition = String(condRaw).toLowerCase();
                  ok = condition === 'above' ? (val >= threshold) : condition === 'below' ? (val <= threshold) : false;
                  if (ok) hitMsgs.push(`RSI${period}${condition === 'above' ? '高于' : '低于'}阈值 val=${val.toFixed(1)} th=${threshold}`);
                } else {
                  const overbought = Number.parseFloat(rule.params?.overbought || '70');
                  const oversold = Number.parseFloat(rule.params?.oversold || '30');
                  ok = (rsi14 >= overbought || rsi14 <= oversold || rsi7 >= overbought || rsi7 <= oversold);
                  if (ok) hitMsgs.push(`RSI越界 rsi7=${rsi7.toFixed(1)} rsi14=${rsi14.toFixed(1)} overbought=${overbought} oversold=${oversold}`);
                }
                hits.push(!!ok);
              } else if (rule.type === 'volume_spike') {
                const mult = Number.parseFloat(rule.params?.multiplier || '2');
                const ok = (avgVol > 0 && vol >= avgVol * mult);
                hits.push(ok);
                if (ok) hitMsgs.push(`成交量突变 vol=${vol.toFixed(2)} avg=${avgVol.toFixed(2)} mult=${mult}`);
              } else if (rule.type === 'atr_breakout') {
                const highs = candlesDet.map((c: any) => (c && 'h' in c) ? Number.parseFloat(c.h) : Array.isArray(c) ? Number.parseFloat(c[3]) : NaN).filter((n: number) => Number.isFinite(n));
                const lows = candlesDet.map((c: any) => (c && 'l' in c) ? Number.parseFloat(c.l) : Array.isArray(c) ? Number.parseFloat(c[4]) : NaN).filter((n: number) => Number.isFinite(n));
                const recentHigh = highs.length ? Math.max(...highs.slice(-20)) : 0;
                const recentLow = lows.length ? Math.min(...lows.slice(-20)) : 0;
                const upBreak = (recentHigh && priceNow >= recentHigh);
                const downBreak = (recentLow && priceNow <= recentLow);
                const ok = upBreak || downBreak;
                hits.push(!!ok);
                if (ok) hitMsgs.push(`${upBreak ? '上破' : '下破'} price=${priceNow.toFixed(2)} high=${recentHigh ? recentHigh.toFixed(2) : '-'} low=${recentLow ? recentLow.toFixed(2) : '-'}`);
              }
            }

            const logic: 'and' | 'or' = (task.logic === 'or' ? 'or' : 'and');
            const requireCount: number = Number.parseInt(String(task.require_count || '2'));
            const hitCount = hits.filter(Boolean).length;
            const compositeHit = logic === 'and' ? (hits.length > 0 && hitCount === hits.length) : (hitCount > 0);
            const thresholdOk = hitCount >= Math.max(1, requireCount);

            // 每币种冷却与K线去重
            const cooldownSec: number = Number.parseInt(task.cooldown_seconds || String(SIGNAL_COOLDOWN_SECONDS));
            const lastCandleTs = ((): number => {
              const last = candlesDet.at(-1);
              if (!last) return 0;
              if (last && typeof last === 'object' && 't' in last) return Number(last.t) || 0;
              if (Array.isArray(last)) return Number(last[0]) || 0;
              return 0;
            })();
            let perSymbolCooldownOk = true;
            let perCandleOk = true;
            // 中文注释：支持按时间框架计算最小K线冷却（min_candles_cooldown），防止过于频繁地在相邻K线触发
            const minCandlesCooldown = Number.parseInt(String(task.min_candles_cooldown || '0'));
            const tfMs = ((): number => {
              // 解析如 '5m' '15m' '1h' '1d' 为毫秒数
              const m = String(tf).trim().toLowerCase().match(/^(\d+)([mhd])$/);
              if (!m) return 0;
              const n = Number.parseInt(m[1]);
              const unit = m[2];
              if (unit === 'm') return n * 60 * 1000;
              if (unit === 'h') return n * 60 * 60 * 1000;
              if (unit === 'd') return n * 24 * 60 * 60 * 1000;
              return 0;
            })();
            try {
              const cdStr = await getSystemKV(`indicator_task_cooldown:${symbol}`);
              if (cdStr) {
                const cd = JSON.parse(cdStr);
                if (cd && cd.lastTriggeredAt) {
                  perSymbolCooldownOk = (Date.now() - Number(cd.lastTriggeredAt)) >= cooldownSec * 1000;
                }
              }
            } catch {}
            try {
              const lcStr = await getSystemKV(`indicator_task_last_candle:${symbol}`);
              if (lcStr) {
                const lc = JSON.parse(lcStr);
                if (lc && lc.lastCandleTs && lc.timeframe) {
                  const sameTf = lc.timeframe === tf;
                  const prevTs = Number(lc.lastCandleTs) || 0;
                  if (sameTf) {
                    if (minCandlesCooldown > 0 && tfMs > 0 && lastCandleTs > 0 && prevTs > 0) {
                      const elapsed = Math.floor((lastCandleTs - prevTs) / tfMs);
                      perCandleOk = elapsed >= minCandlesCooldown;
                    } else {
                      perCandleOk = !(prevTs === lastCandleTs);
                    }
                  }
                }
              }
            } catch {}

            if (compositeHit && thresholdOk && perSymbolCooldownOk && perCandleOk) {
              const combinedMsg = hitMsgs.length > 0 ? hitMsgs.join(" & ") : `规则命中数=${hitCount}`;
              triggers.push(`指标任务(${tf}): ${symbol} 组合命中(${logic}/${requireCount}) -> ${combinedMsg}`);
              triggeredKeys.push(`indicator_task:${symbol}`);
              // 标记每币种冷却与最近K线
              await setSystemKV(`indicator_task_cooldown:${symbol}`, JSON.stringify({ lastTriggeredAt: Date.now() }));
              if (lastCandleTs) {
                await setSystemKV(`indicator_task_last_candle:${symbol}`, JSON.stringify({ lastCandleTs, timeframe: tf }));
              }
            }
          }
        } catch {}
      }
    } catch (e) {
      logger.warn(`读取派生触发失败 ${symbol}: ${String(e)}`);
    }

    // 如果有触发且不在冷却期，执行一次交易决策
    if (scannerRecheck && !inCooldown && cycleReady) {
      const {key,snapshot,alert} = scannerRecheck;
      const {origin} = alert;
      const candidateReady = !origin.candidateId || (await dbClient.execute({sql:`SELECT 1 FROM position_cycle_candidates
        WHERE id=? AND status='promoted_to_llm' AND json_extract(feedback_json,'$.review.scannerAlertId')=?
          AND json_extract(feedback_json,'$.review.state')='waiting_alert' AND julianday(expires_at)>julianday(?)`,
        args:[origin.candidateId,alert.id,new Date().toISOString()]})).rows.length > 0;
      const readyToDispatch = candidateReady && !isDecisionRunning &&
        await scannerAlertDispatchReady(dbClient,origin.environment,symbol,Date.now());
      const triggerInfo = readyToDispatch ?
        await prepareScannerEntryRecheck(exchangeClient,alert,() => quantEnvironment().id) : null;
      if (triggerInfo) {
        const outcome = await runDecisionOnce({dispatchSource:"alert",focusSymbols:[symbol],strategyOverride:"scanner-driven",
          triggerInfo},{key,snapshot});
        if (outcome.started) {
          lastSignalTriggerAt = now;
          lastSignalTriggerIteration = iterationCount;
        }
        logger.info({event:"scanner_entry_alert_review",alertId:alert.id,signalId:origin.signal.signalId,
          side:origin.side,symbol,outcome},"原扫描信号提醒复评");
      }
    } else if (triggers.length > 0 && !inCooldown && cycleReady) {
      lastSignalTriggerAt = now;
      lastSignalTriggerIteration = iterationCount;
      logger.warn(`【信号触发】${symbol} → ${triggers.join("; ")}`);
      // 记录简要触发信息到 agent_decisions（用于审计）
      try {
        await dbClient.execute({
          sql: `INSERT INTO agent_decisions 
                (timestamp, iteration, market_analysis, decision, actions_taken, account_value, positions_count)
                VALUES (?, ?, ?, ?, ?, ?, ?)`,
          args: [
            getChinaTimeISO(),
            iterationCount,
            JSON.stringify({ trigger: "signal", symbol, triggers }),
            `信号触发(${symbol}): ${triggers.join("; ")}`,
            JSON.stringify([
              {
                step: 0,
                toolName: "signalTrigger",
                input: { symbol },
                output: {
                  triggered: true,
                  triggers,
                  triggeredKeys,
                  nextAction: "runTradingDecision",
                },
                isError: false,
              },
            ]),
            0,
            0,
          ],
        });
      } catch (e) {
        logger.warn(`记录信号触发到数据库失败: ${String(e)}`);
      }
      try {
        for (const k of triggeredKeys) {
          await deleteSystemKV(k);
          const parts = k.split(":");
          const symbol = parts[1];
          if (symbol) {
            // 中文注释：预警已经触发并被消费，清理扫描模式限流状态，允许LLM在本次复盘后重新布控。
            await deleteSystemKV(`scanner_alert_limit:${symbol}`);
            await deleteSystemKV(`scanner_alert_batch_created:${symbol}`);
          }
          // 中文注释：若触发类型为持仓突破，记录触发时间，避免后续短时间内重新写入导致重复触发
          if (k.startsWith('pos_breakout:')) {
            const parts = k.split(':');
            const symbol = parts[1];
            await setSystemKV(`pos_breakout_cooldown:${symbol}`, JSON.stringify({ lastTriggeredAt: Date.now() }));
          }
        }
        // 额外：根据开关清理同一币种的兄弟价格预警（仅针对价格预警键 alert:${symbol}:up|down）
        if (ALERT_CLEAR_SIBLINGS_ON_TRIGGER()) {
          for (const k of triggeredKeys) {
            if (k.startsWith("alert:")) {
              const parts = k.split(":"); // ["alert", "SYMBOL", "up"/"down"]
              if (parts.length === 3) {
                const symbol = parts[1];
                const dir = parts[2];
                const siblingDir = dir === "up" ? "down" : "up";
                const siblingKey = `alert:${symbol}:${siblingDir}`;
                // 清理兄弟预警，避免后续重复触发同一币种的相反方向预警
                await deleteSystemKV(siblingKey);
                logger.info(`已清理兄弟预警: ${siblingKey}`);
              }
            }
          }
        }
        // 额外：根据开关清理跨类型预警（价格 ↔ 指标）
        if (ALERT_CLEAR_CROSS_TYPES_ON_TRIGGER()) {
          for (const k of triggeredKeys) {
            // 价格预警命中 → 清理同币种指标任务
            if (k.startsWith("alert:")) {
              const parts = k.split(":"); // ["alert", "SYMBOL", "up"/"down"]
              if (parts.length === 3) {
                const symbol = parts[1];
                const indicatorKey = `indicator_task:${symbol}`;
                const indicatorCooldownKey = `indicator_task_cooldown:${symbol}`;
                const indicatorLastCandleKey = `indicator_task_last_candle:${symbol}`;
                await deleteSystemKV(indicatorKey);
                await deleteSystemKV(indicatorCooldownKey);
                await deleteSystemKV(indicatorLastCandleKey);
                logger.info(`已清理跨类型预警: ${indicatorKey}`);
              }
            }
            // 指标任务命中 → 清理同币种价格预警（up/down）
            if (k.startsWith("indicator_task:")) {
              const parts = k.split(":"); // ["indicator_task", "SYMBOL"]
              if (parts.length === 2) {
                const symbol = parts[1];
                const upKey = `alert:${symbol}:up`;
                const downKey = `alert:${symbol}:down`;
                const indicatorCooldownKey = `indicator_task_cooldown:${symbol}`;
                const indicatorLastCandleKey = `indicator_task_last_candle:${symbol}`;
                await deleteSystemKV(upKey);
                await deleteSystemKV(downKey);
                await deleteSystemKV(indicatorCooldownKey);
                await deleteSystemKV(indicatorLastCandleKey);
                logger.info(`已清理跨类型预警: ${upKey}, ${downKey}`);
              }
            }
          }
        }
      } catch {}
      // 立即发起一次交易决策
      await runDecisionOnce({
        dispatchSource: 'alert',
        focusSymbols: [symbol],
        triggerInfo: { symbol, details: triggers.join("; "), scannerAlertReadOnly:scannerObservation }
      });
    } else if (triggers.length > 0) {
      const cooldownLeft = Math.max(0, Math.ceil((SIGNAL_COOLDOWN_SECONDS * 1000 - (now - lastSignalTriggerAt)) / 1000));
      const remainingCycles = Math.max(0, SIGNAL_MIN_CYCLES_COOLDOWN - (iterationCount - lastSignalTriggerIteration));
      const reasons: string[] = [];
      if (inCooldown) reasons.push(`冷却中(剩余${cooldownLeft}s)`);
      if (!cycleReady) reasons.push(`最小周期未到(剩余${remainingCycles})`);
      logger.info(`【信号触发-跳过】${symbol} → ${triggers.join("; ")} 原因=${reasons.join("; ") || "未知"}`);
    }

      // 更新上一时刻记录
      prevSeriesMap.set(symbol, {
        prev1mClose: indDet.currentPrice,
        prev1mVolume: indDet.volume,
        prev3mMacd: macdCurrent,
      });
    }
  } catch (error) {
    logger.warn(`信号检测失败: ${String(error)}`);
  }
}

// 交易循环任务句柄
let tradingLoopScheduler: SerialTaskScheduler | null = null;
let portfolioScanner: SerialTaskScheduler | null = null;
let tradingLifecycleGeneration = 0;

/** 获取交易循环运行状态 */
export function getTradingLoopRuntimeStatus() {
  return {
    tradingLoopScheduled: !!tradingLoopScheduler,
    tradingLoopIntervalMs: tradingLoopScheduler?.getStatus().intervalMs ?? null,
    signalMonitorEnabled: SIGNAL_TRIGGER_ENABLED,
    signalMonitorRunning: !!signalMonitorScheduler,
    signalMonitorConsumeTasksOnly: signalMonitorScheduler ? MONITOR_CONSUME_ONLY : null,
    signalMonitor: signalMonitorScheduler?.getStatus() || null,
    decisionRunning: isDecisionRunning,
  };
}

/** 停止交易循环（优雅关闭） */
export function stopTradingLoop() {
  tradingLifecycleGeneration++;
  portfolioScanner?.stop();
  portfolioScanner=null;
  try {
    if (tradingLoopScheduler) {
      tradingLoopScheduler.stop();
      tradingLoopScheduler = null;
    }
    if (signalMonitorScheduler) {
      signalMonitorScheduler.stop();
      signalMonitorScheduler = null;
    }
  } catch (e) {
    logger.warn(`停止交易循环失败: ${String(e)}`);
  }
}

/**
 * 创建默认的组合指标预警任务（XRP/ETH/BTC，或环境变量覆盖）
 */
async function createDefaultCompositeIndicatorTasks() {
  const expiresMinutes = Number.parseInt(process.env.INDICATOR_DEFAULT_EXPIRES_MINUTES || "120");
  const cooldownSeconds = Number.parseInt(process.env.INDICATOR_COOLDOWN_SECONDS || process.env.SIGNAL_COOLDOWN_SECONDS || "180");
  const minCandleCooldown = Number.parseInt(process.env.INDICATOR_MIN_CANDLES_COOLDOWN || "1");
  const logic: 'and'|'or' = ((process.env.INDICATOR_DEFAULT_LOGIC || 'and') === 'or') ? 'or' : 'and';
  const requireCount = Number.parseInt(process.env.INDICATOR_REQUIRE_COUNT || "2");

  const SYMBOLS_RT4 = await getSymbols();
  for (const symbol of DEFAULT_COMPOSITE_SYMBOLS) {
    // 仅为支持币种创建
    if (!SYMBOLS_RT4.includes(symbol)) continue;
    const key = `indicator_task:${symbol}`;
    const existing = await getSystemKV(key);
    if (existing) {
      // 已存在则跳过，避免覆盖用户/AI设置
      continue;
    }
    const expiresAt = new Date(Date.now() + expiresMinutes * 60 * 1000).toISOString();
    const payload = {
      rules: [
        { type: 'macd_cross', params: { min_abs: MACD_MIN_ABS.toString() } },
        { type: 'rsi', params: { overbought: '70', oversold: '30' } },
        { type: 'volume_spike', params: { multiplier: '1.5' } },
      ],
      timeframe: macdTimeframe,
      expiresAt,
      source: 'auto',
      logic,
      require_count: requireCount,
      cooldown_seconds: cooldownSeconds,
      min_candles_cooldown: minCandleCooldown,
    };
    await setSystemKV(key, JSON.stringify(payload));
    logger.warn(`【默认组合指标】${symbol} (${macdTimeframe}) 规则数=3 组合=${logic}/${requireCount} 冷却=${cooldownSeconds}s 有效至 ${formatChinaTime(expiresAt)}`);
  }
}

/**
 * 刷新运行时信号配置（从数据库/环境读取），可选择重启信号监控
 */
export async function refreshRuntimeSignalConfig(restart: boolean = true) {
  try {
    // Read persisted values and temporary dashboard overrides for rules omitted by getRuntimeConfig.
    ENABLE_DATA_SIGNAL_RULES = (await getRuntimeString("ENABLE_DATA_SIGNAL_RULES", "true")) === "true";
    ENABLE_PRICE_SPIKE_RULE = (await getRuntimeString("ENABLE_PRICE_SPIKE_RULE", "true")) === "true";
    ENABLE_VOLUME_SPIKE_RULE = (await getRuntimeString("ENABLE_VOLUME_SPIKE_RULE", "true")) === "true";
    ALLOW_TEXT_ALERT_FALLBACK = (await getRuntimeString("ALLOW_TEXT_ALERT_FALLBACK", "false")) === "true";
    ENABLE_AUTO_ALERT_FALLBACK = (await getRuntimeString("ENABLE_AUTO_ALERT_FALLBACK", "false")) === "true";
    const decisionInterval = Number(await getRuntimeString("DECISION_MIN_INTERVAL_SECONDS", "60"));
    DECISION_MIN_INTERVAL_SECONDS = Number.isFinite(decisionInterval) && decisionInterval >= 1 ? decisionInterval : 60;
    const cfg = await getRuntimeConfig();
    SIGNAL_TRIGGER_ENABLED = cfg.ENABLE_SIGNAL_TRIGGER;
    SIGNAL_CHECK_INTERVAL_SECONDS = cfg.SIGNAL_CHECK_INTERVAL_SECONDS;
    SIGNAL_COOLDOWN_SECONDS = cfg.SIGNAL_COOLDOWN_SECONDS;
    SIGNAL_MIN_CYCLES_COOLDOWN = cfg.SIGNAL_MIN_CYCLES_COOLDOWN;
    PRICE_SPIKE_PERCENT = cfg.PRICE_SPIKE_PERCENT;
    VOLUME_SPIKE_MULTIPLIER = cfg.VOLUME_SPIKE_MULTIPLIER;
    MACD_CROSS_ENABLED = cfg.MACD_CROSS_ENABLED;
    MACD_MIN_ABS = cfg.MACD_MIN_ABS;
    SIGNAL_PRICE_VOLUME_TIMEFRAME = cfg.SIGNAL_PRICE_VOLUME_TIMEFRAME;
    SIGNAL_MACD_TIMEFRAME = cfg.SIGNAL_MACD_TIMEFRAME;
    POS_BREAKOUT_REWRITE_COOLDOWN_SECONDS = cfg.POS_BREAKOUT_REWRITE_COOLDOWN_SECONDS;
    priceVolTimeframe = ALLOWED_TIMEFRAMES.has(SIGNAL_PRICE_VOLUME_TIMEFRAME) ? SIGNAL_PRICE_VOLUME_TIMEFRAME : "1m";
    macdTimeframe = ALLOWED_TIMEFRAMES.has(SIGNAL_MACD_TIMEFRAME) ? SIGNAL_MACD_TIMEFRAME : "3m";
    if (restart) {
      if (signalMonitorScheduler) { try { signalMonitorScheduler.stop(); } catch {} signalMonitorScheduler = null; }
      await startSignalMonitor();
      logger.info(`已刷新信号运行参数并${SIGNAL_TRIGGER_ENABLED ? '重启' : '停止'}信号监控`);
    }
  } catch (e) {
    logger.warn(`刷新运行时信号配置失败: ${String(e)}`);
  }
}

/**
 * 直接应用一次性运行时覆盖（不经 DB），用于 /api/config/apply 传入的临时值
 */
export function applySignalRuntimeOverrides(cfg: any) {
  let restarted = false;
  if (cfg.ENABLE_SIGNAL_TRIGGER !== undefined) SIGNAL_TRIGGER_ENABLED = String(cfg.ENABLE_SIGNAL_TRIGGER) === 'true' || cfg.ENABLE_SIGNAL_TRIGGER === true;
  if (cfg.SIGNAL_CHECK_INTERVAL_SECONDS !== undefined) SIGNAL_CHECK_INTERVAL_SECONDS = Number.parseInt(String(cfg.SIGNAL_CHECK_INTERVAL_SECONDS)) || SIGNAL_CHECK_INTERVAL_SECONDS;
  if (cfg.SIGNAL_COOLDOWN_SECONDS !== undefined) SIGNAL_COOLDOWN_SECONDS = Number.parseInt(String(cfg.SIGNAL_COOLDOWN_SECONDS)) || SIGNAL_COOLDOWN_SECONDS;
  if (cfg.SIGNAL_MIN_CYCLES_COOLDOWN !== undefined) SIGNAL_MIN_CYCLES_COOLDOWN = Number.parseInt(String(cfg.SIGNAL_MIN_CYCLES_COOLDOWN)) || SIGNAL_MIN_CYCLES_COOLDOWN;
  if (cfg.PRICE_SPIKE_PERCENT !== undefined) PRICE_SPIKE_PERCENT = Number.parseFloat(String(cfg.PRICE_SPIKE_PERCENT)) || PRICE_SPIKE_PERCENT;
  if (cfg.VOLUME_SPIKE_MULTIPLIER !== undefined) VOLUME_SPIKE_MULTIPLIER = Number.parseFloat(String(cfg.VOLUME_SPIKE_MULTIPLIER)) || VOLUME_SPIKE_MULTIPLIER;
  if (cfg.MACD_CROSS_ENABLED !== undefined) MACD_CROSS_ENABLED = String(cfg.MACD_CROSS_ENABLED) !== 'false';
  if (cfg.MACD_MIN_ABS !== undefined) MACD_MIN_ABS = Number.parseFloat(String(cfg.MACD_MIN_ABS)) || MACD_MIN_ABS;
  if (cfg.SIGNAL_PRICE_VOLUME_TIMEFRAME) {
    const v = String(cfg.SIGNAL_PRICE_VOLUME_TIMEFRAME).toLowerCase();
    SIGNAL_PRICE_VOLUME_TIMEFRAME = v;
    priceVolTimeframe = ALLOWED_TIMEFRAMES.has(v) ? v : '1m';
  }
  if (cfg.SIGNAL_MACD_TIMEFRAME) {
    const v = String(cfg.SIGNAL_MACD_TIMEFRAME).toLowerCase();
    SIGNAL_MACD_TIMEFRAME = v;
    macdTimeframe = ALLOWED_TIMEFRAMES.has(v) ? v : '3m';
  }
  if (signalMonitorScheduler) { try { signalMonitorScheduler.stop(); } catch {} signalMonitorScheduler = null; restarted = true; }
  void startSignalMonitor().catch(error => logger.warn({ error }, "信号监控配置应用失败"));
  logger.info(`已应用运行时信号覆盖并${SIGNAL_TRIGGER_ENABLED ? '重启' : '停止'}信号监控${restarted ? '' : ''}`);
}

