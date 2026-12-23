import {isPolicyKey} from "../system/policyKeys";
import type { Client } from "@libsql/client";
import { randomUUID } from "node:crypto";
import { generateText } from "ai";
import {
  ADVANCED_GROUPS,
  ADVANCED_SETTINGS,
  RELOADABLE_ADVANCED_KEYS,
  validateAdvancedRelations,
  validateAdvancedValue,
  type AdvancedSetting,
} from "../config/advancedSettings";
import { createOpenAIClient, readRuntimeLlmConfig } from "../agents/llmConfig";
import { selectionRequestBody, selectionResponseText } from "../quant/aiCompletion";
import { publishPersistedOverrides } from "./advancedSettingsService";

export const CONFIG_QUICK_APPLY_PHRASE = "确认应用配置变更";
const SNAPSHOT_KEY = "audit:config_quick_snapshots";
const MAX_SNAPSHOTS = 15;

export type ConfigFieldStorage = "runtime" | "advanced";
export type ConfigFieldEffect = "immediate" | "reload" | "restart";
export type ConfigRiskDirection = "tighten" | "neutral" | "loosen";

export interface QuickFieldDefinition {
  key: string;
  label: string;
  help: string;
  tab: string;
  group: string;
  storage: ConfigFieldStorage;
  effect: ConfigFieldEffect;
  type: "number" | "boolean" | "select" | "text";
  defaultValue: string;
  min?: number;
  max?: number;
  integer?: boolean;
  options?: string[];
  optionLabels?: Record<string, string>;
  /** Controls risk direction heuristic when numeric/boolean/select changes. */
  riskRule?: "higher_riskier" | "lower_riskier" | "true_safer" | "false_safer" | "safety_mode" | "gate_mode" | "strategy_style" | "neutral";
  featured?: boolean;
}

export interface QuickPresetDefinition {
  id: string;
  name: string;
  badge: string;
  description: string;
  tone: "safe" | "steady" | "balanced" | "shield" | "equity";
  updates: Record<string, string>;
}

export interface ConfigQuickDiffItem {
  key: string;
  label: string;
  tab: string;
  group: string;
  storage: ConfigFieldStorage;
  effect: ConfigFieldEffect;
  currentValue: string;
  proposedValue: string;
  changed: boolean;
  riskDirection: ConfigRiskDirection;
  reason?: string;
}

export interface ConfigQuickPreview {
  changes: ConfigQuickDiffItem[];
  changedCount: number;
  tightenCount: number;
  neutralCount: number;
  loosenCount: number;
  requiresPhrase: boolean;
  confirmPhrase: string;
  restartRequiredCount: number;
  warnings: string[];
  rejectedChanges: Array<{ key: string; proposedValue: string; reason: string }>;
}

export interface ConfigHealthFinding {
  id: string;
  severity: "error" | "warn" | "info";
  title: string;
  detail: string;
  tab: string;
  targetKey?: string;
  suggestedUpdates?: Record<string, string>;
}

export interface ConfigQuickSnapshot {
  id: string;
  createdAt: string;
  source: "preset" | "health_fix" | "quick_control" | "copilot" | "rollback" | "backup_import";
  summary: string;
  previousValues: Record<string, string>;
  appliedValues: Record<string, string>;
  changedCount: number;
}

export interface ConfigCopilotRuntimeContext {
  accountHaltReason?: string | null;
  activePositions?: number;
  capitalDriftPercent?: number | null;
  capitalNeedsAttention?: boolean;
  engines?: {
    portfolioMode?: string;
    quant15mEnabled?: boolean;
    quant15mExecution?: string;
    midterm4hEnabled?: boolean;
    usEquityEnabled?: boolean;
    usEquityDecisionMode?: string;
    tradingLoopsEnabled?: boolean;
    scannerRunning?: boolean;
  };
  recent7dSummary?: {
    totalTrades: number;
    winRatePct: number | null;
    verifiedTrades?: number;
    netPnlUsdt: number | null;
    netBeforeFundingUsdt?: number | null;
    topBlockedReasons: Array<{ reason: string; count: number }>;
  };
}

export type ConfigCopilotMode = "propose" | "diagnose" | "locate";

export interface ConfigCopilotTransportResult {
  text: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
}

export type ConfigCopilotTransport = (request: {
  prompt: string;
  system: string;
  signal: AbortSignal;
}) => Promise<ConfigCopilotTransportResult>;

export interface ConfigCopilotResult {
  mode: ConfigCopilotMode;
  model: string;
  summary: string;
  rationale: string[];
  preview?: ConfigQuickPreview;
  advice?: Array<{
    title: string;
    detail: string;
    severity: "warn" | "info";
    suggestedUpdates?: Record<string, string>;
    preview?: ConfigQuickPreview;
  }>;
  located?: Array<{
    key: string;
    label: string;
    tab: string;
    currentValue: string;
    effect: ConfigFieldEffect;
    whyRelevant: string;
    impactOnPositions: string;
    impactOnEntries: string;
  }>;
  usage?: { inputTokens: number | null; outputTokens: number | null };
}

/** Hard-forbidden keys that Quick Setup / AI Copilot may NEVER touch. */
const FORBIDDEN_KEY_PATTERN = /(?:^|_)(API_KEY|API_SECRET|PASSPHRASE|PASSWORD|BOT_TOKEN|AUTH_TOKEN|ACCESS_TOKEN|TOKEN_TTL|WEBHOOK|SECRET|USE_TESTNET|EXCHANGE|BASE_URL|DATABASE|HALT|RESET_DATA|LIVE_ENABLED)(?:_|$)/i;

const QUICK_RUNTIME_FIELDS: QuickFieldDefinition[] = [
  {
    key: "OPERATION_SAFETY_MODE",
    label: "安全运行模式",
    help: "控制全局新开仓权限：normal 正常交易、pause_new_positions 暂停新开仓但保留平仓与止损监控、close_only 仅允许平仓。",
    tab: "tab-account-risk",
    group: "account_risk",
    storage: "runtime",
    effect: "immediate",
    type: "select",
    defaultValue: "normal",
    options: ["normal", "pause_new_positions", "close_only"],
    optionLabels: { normal: "正常模式", pause_new_positions: "暂停新开仓", close_only: "仅允许平仓" },
    riskRule: "safety_mode",
    featured: true,
  },
  {
    key: "MAX_POSITIONS",
    label: "全局最大持仓数",
    help: "15m 量化、4H 趋势与 AI 循环共享的全局最大同时持仓数量上限。",
    tab: "tab-account-risk",
    group: "account_risk",
    storage: "runtime",
    effect: "immediate",
    type: "number",
    defaultValue: "5",
    min: 1,
    max: 15,
    integer: true,
    riskRule: "higher_riskier",
    featured: true,
  },
  {
    key: "MAX_LEVERAGE",
    label: "全局最大杠杆倍数",
    help: "全系统新开仓允许使用的最高杠杆倍数上限。",
    tab: "tab-account-risk",
    group: "account_risk",
    storage: "runtime",
    effect: "immediate",
    type: "number",
    defaultValue: "5",
    min: 1,
    max: 20,
    integer: true,
    riskRule: "higher_riskier",
    featured: true,
  },
  {
    key: "ACCOUNT_DRAWDOWN_WARNING_PERCENT",
    label: "账户回撤预警线（%）",
    help: "从历史净值峰值回撤达到该百分比时发出预警，必须严格小于暂停新仓线。",
    tab: "tab-account-risk",
    group: "account_risk",
    storage: "runtime",
    effect: "immediate",
    type: "number",
    defaultValue: "10",
    min: 1,
    max: 50,
    integer: false,
    riskRule: "higher_riskier",
  },
  {
    key: "ACCOUNT_DRAWDOWN_NO_NEW_POSITION_PERCENT",
    label: "回撤暂停新开仓线（%）",
    help: "从历史净值峰值回撤达到该百分比时自动暂停新开仓，必须介于预警线与强平线之间。",
    tab: "tab-account-risk",
    group: "account_risk",
    storage: "runtime",
    effect: "immediate",
    type: "number",
    defaultValue: "15",
    min: 2,
    max: 60,
    integer: false,
    riskRule: "higher_riskier",
    featured: true,
  },
  {
    key: "ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT",
    label: "回撤强制平仓线（%）",
    help: "从历史净值峰值回撤达到该百分比时触发强制平仓并熔断账户。",
    tab: "tab-account-risk",
    group: "account_risk",
    storage: "runtime",
    effect: "immediate",
    type: "number",
    defaultValue: "20",
    min: 5,
    max: 80,
    integer: false,
    riskRule: "higher_riskier",
  },
  {
    key: "TRADING_LOOPS_ENABLED",
    label: "自动交易循环总开关",
    help: "控制 AI 循环、扫描桥接等自动调度总开关；关闭后不再主动触发新调度，已开仓位原生止损仍由交易所托管。",
    tab: "tab-ai-loop",
    group: "ai_loop",
    storage: "runtime",
    effect: "immediate",
    type: "boolean",
    defaultValue: "false",
    optionLabels: { true: "开启调度", false: "暂停调度" },
    riskRule: "false_safer",
  },
  {
    key: "TRADING_STRATEGY",
    label: "AI 决策风格",
    help: "控制 AI 循环开仓的策略风格与激进程度，支持 11 种完整内置风格。",
    tab: "tab-ai-loop",
    group: "ai_loop",
    storage: "runtime",
    effect: "immediate",
    type: "select",
    defaultValue: "ai-autonomous",
    options: [
      "ai-autonomous",
      "conservative",
      "balanced",
      "aggressive",
      "aggressive-team",
      "ultra-short",
      "swing-trend",
      "medium-long",
      "rebate-farming",
      "scanner-driven",
      "alpha-beta",
    ],
    optionLabels: {
      "ai-autonomous": "AI 自主",
      conservative: "稳健保守",
      balanced: "平衡",
      aggressive: "积极激进",
      "aggressive-team": "激进团",
      "ultra-short": "超短线",
      "swing-trend": "波段趋势",
      "medium-long": "中长线",
      "rebate-farming": "返佣套利",
      "scanner-driven": "市场扫描",
      "alpha-beta": "Alpha-Beta",
    },
    riskRule: "strategy_style",
  },
  {
    key: "TRADING_INTERVAL_MINUTES",
    label: "AI 循环决策间隔（分钟）",
    help: "AI 交易循环每次巡检与决策的时间间隔。",
    tab: "tab-ai-loop",
    group: "ai_loop",
    storage: "runtime",
    effect: "immediate",
    type: "number",
    defaultValue: "20",
    min: 1,
    max: 240,
    integer: true,
    riskRule: "lower_riskier",
  },
  {
    key: "MACRO_CALENDAR_ENABLED",
    label: "启用宏观事件日历同步",
    help: "同步 FOMC / CPI / 非农 / PCE 等宏观财经事件窗口，为事件风险拦截提供数据源。",
    tab: "tab-news-insight",
    group: "news",
    storage: "runtime",
    effect: "immediate",
    type: "boolean",
    defaultValue: "true",
    optionLabels: { true: "开启", false: "关闭" },
    riskRule: "true_safer",
  },
  {
    key: "EVENT_RISK_MODE",
    label: "宏观事件风险拦截模式",
    help: "高影响宏观数据发布前后的开仓护栏：off 关闭、shadow 仅记录提醒、enforce 窗口内拦截新开仓。",
    tab: "tab-news-insight",
    group: "news",
    storage: "runtime",
    effect: "immediate",
    type: "select",
    defaultValue: "shadow",
    options: ["off", "shadow", "enforce"],
    optionLabels: { off: "关闭", shadow: "影子提醒", enforce: "窗口拦截新仓" },
    riskRule: "gate_mode",
    featured: true,
  },
  {
    key: "SYMBOL_LOSS_COOLDOWN_ENABLED",
    label: "亏损后同币重新入场冷却",
    help: "单币种止损亏损后启用冷却期，防止连续逆势反复被打止损。",
    tab: "tab-gates",
    group: "gates",
    storage: "runtime",
    effect: "immediate",
    type: "boolean",
    defaultValue: "true",
    optionLabels: { true: "开启", false: "关闭" },
    riskRule: "true_safer",
  },
  {
    key: "SYMBOL_SAME_SIDE_LOSS_COOLDOWN_MINUTES",
    label: "同币同向止损冷却（分钟）",
    help: "同币种同方向止损后禁止再次同向开仓的冷却时长。",
    tab: "tab-gates",
    group: "gates",
    storage: "runtime",
    effect: "immediate",
    type: "number",
    defaultValue: "120",
    min: 1,
    max: 10080,
    integer: true,
    riskRule: "lower_riskier",
  },
  {
    key: "PYRAMID_BREAKEVEN_BUFFER_PCT",
    label: "加仓保本缓冲比例（%）",
    help: "金字塔加仓后上移保本止损的缓冲百分比，覆盖手续费与滑点。",
    tab: "tab-dynamic-position",
    group: "dynamic_position",
    storage: "runtime",
    effect: "immediate",
    type: "number",
    defaultValue: "0.1",
    min: 0,
    max: 5,
    integer: false,
    riskRule: "neutral",
  },
  {
    key: "DYNREDUCE_PROFIT_RUNNER_ENABLED",
    label: "盈利趋势持仓保护",
    help: "开启后允许盈利趋势仓在减仓评分略高时继续让利润奔跑（不解除硬止损）。",
    tab: "tab-dynamic-position",
    group: "dynamic_position",
    storage: "runtime",
    effect: "immediate",
    type: "boolean",
    defaultValue: "false",
    optionLabels: { true: "开启", false: "关闭" },
    riskRule: "neutral",
  },
  {
    key: "DYNREDUCE_PROFIT_THRESHOLD_RELIEF",
    label: "盈利减仓阈值调整",
    help: "盈利持仓使用的动态减仓阈值宽容度（0–0.5），0 表示不放宽。",
    tab: "tab-dynamic-position",
    group: "dynamic_position",
    storage: "runtime",
    effect: "immediate",
    type: "number",
    defaultValue: "0.15",
    min: 0,
    max: 0.5,
    integer: false,
    riskRule: "higher_riskier",
  },
  {
    key: "LOW_EFFICIENCY_EXIT_PROFIT_EXEMPT_ENABLED",
    label: "盈利仓低效退出豁免",
    help: "允许处于盈利状态的趋势持仓豁免低效率时间退出，减少过早平仓。",
    tab: "tab-dynamic-position",
    group: "dynamic_position",
    storage: "runtime",
    effect: "immediate",
    type: "boolean",
    defaultValue: "false",
    optionLabels: { true: "开启", false: "关闭" },
    riskRule: "neutral",
  },
  {
    key: "TOKENIZED_STOCK_CONTRACT_ENABLED",
    label: "启用币安美股永续模块",
    help: "开启/暂停币安美股永续三引擎独立调度（实盘真单仍受独立双闸门保护）。",
    tab: "tab-stock-advanced",
    group: "stock",
    storage: "runtime",
    effect: "immediate",
    type: "boolean",
    defaultValue: "false",
    optionLabels: { true: "开启", false: "关闭" },
    riskRule: "false_safer",
  },
  {
    key: "TOKENIZED_STOCK_CONTRACT_DECISION_MODE",
    label: "美股永续决策模式",
    help: "quant_only 纯三引擎量化直通（0 AI 成本）、quant_ai 量化信号+AI 裁决、ai_only 仅 AI 组合。",
    tab: "tab-stock-advanced",
    group: "stock",
    storage: "runtime",
    effect: "immediate",
    type: "select",
    defaultValue: "quant_ai",
    options: ["quant_only", "quant_ai", "ai_only"],
    optionLabels: { quant_only: "纯量化直通", quant_ai: "量化 + AI 裁决", ai_only: "仅 AI 组合" },
    riskRule: "neutral",
  },
  {
    key: "TOKENIZED_STOCK_CONTRACT_PREMARKET_GATE_MODE",
    label: "美股盘前环境闸门",
    help: "盘前波动与 5 日方向过滤：off 关闭、balanced 低波 0.5x 缩仓、strict 死水日暂停。",
    tab: "tab-stock-advanced",
    group: "stock",
    storage: "runtime",
    effect: "immediate",
    type: "select",
    defaultValue: "balanced",
    options: ["off", "balanced", "strict"],
    optionLabels: { off: "关闭", balanced: "均衡（低波 0.5x）", strict: "严格（死水日暂停）" },
    riskRule: "gate_mode",
  },
  {
    key: "TOKENIZED_STOCK_CONTRACT_WEEKEND_GUARD",
    label: "美股周末防跳空策略",
    help: "防范美股休市期间跳空风险：allow 不限制、block_new 周五尾盘禁开新仓、close_before_weekend 周五尾盘自动平仓。",
    tab: "tab-stock-advanced",
    group: "stock",
    storage: "runtime",
    effect: "immediate",
    type: "select",
    defaultValue: "block_new",
    options: ["allow", "block_new", "close_before_weekend"],
    optionLabels: { allow: "不限制", block_new: "周五尾盘禁开新仓", close_before_weekend: "周五尾盘自动平仓" },
    riskRule: "gate_mode",
  },
  {
    key: "TOKENIZED_STOCK_CONTRACT_RISK_PERCENT",
    label: "美股单笔风险预算（%）",
    help: "美股永续单笔交易止损风险占预算比例（0.1%–2.0%）。",
    tab: "tab-stock-advanced",
    group: "stock",
    storage: "runtime",
    effect: "immediate",
    type: "number",
    defaultValue: "1",
    min: 0.1,
    max: 2,
    integer: false,
    riskRule: "higher_riskier",
  },
  {
    key: "TOKENIZED_STOCK_CONTRACT_MAX_CONCURRENT_POSITIONS",
    label: "美股最大并发持仓数",
    help: "美股永续三引擎共享的最大同时持仓上限（1–10）。",
    tab: "tab-stock-advanced",
    group: "stock",
    storage: "runtime",
    effect: "immediate",
    type: "number",
    defaultValue: "3",
    min: 1,
    max: 10,
    integer: true,
    riskRule: "higher_riskier",
  },
  {
    key: "TOKENIZED_STOCK_CONTRACT_BREAKEVEN_R_MULTIPLE",
    label: "美股移动保本触发倍数（R）",
    help: "美股永续浮盈达到该 R 倍数时自动上移止损至保本位（0=关闭）。",
    tab: "tab-stock-advanced",
    group: "stock",
    storage: "runtime",
    effect: "immediate",
    type: "number",
    defaultValue: "1.5",
    min: 0,
    max: 5,
    integer: false,
    riskRule: "higher_riskier",
  },
];

const COPILOT_ALLOWED_ADVANCED_GROUPS = new Set([
  "quantTuning",
  "midterm4h",
  "llmResting",
  "execution",
  "exitTuning",
  "circuit",
  "stock",
]);

function inferAdvancedRiskRule(s: AdvancedSetting): QuickFieldDefinition["riskRule"] {
  const k = s.key;
  if (/(MAX_POSITIONS|MAX_LEVERAGE|LEVERAGE|STOP_CAP_PCT|RANGE_MAX_ADX|TRIGGER_SCALE|OFFSET_BPS|THRESHOLD_RELIEF)/.test(k)) {
    return "higher_riskier";
  }
  if (/(MIN_ADX|MIN_2H_RETURN|COOLDOWN|PAUSE_MS|LOSSES)/.test(k)) {
    return "lower_riskier";
  }
  if (/(ADX_REGIME_GATE_MODE|BTC_LEADER_FILTER_MODE|HTF_EXTREME_RISK_SCALE_MODE|COMPATIBILITY_MODE|EXECUTION_MODE|POST_TP1_STOP_MODE)/.test(k)) {
    return "gate_mode";
  }
  if (s.type === "boolean") {
    if (/(BREAKEVEN|RANGE_ADAPTIVE_EXIT|BUDGET_IOC|STATE_CHECK|BLOCK|GUARD|COOLDOWN|MAKER_ENTRY|AUTO_LOWER_LEVERAGE)/.test(k)) {
      return "true_safer";
    }
    if (/(DISABLE_|EXEMPT)/.test(k)) return "false_safer";
  }
  return "neutral";
}

const FEATURED_ADVANCED_KEYS = new Set([
  "AI_LOOP_MAX_POSITIONS",
  "POST_TP1_BREAKEVEN_ENABLED",
  "RANGE_ADAPTIVE_EXIT_ENABLED",
  "QUANT_ADX_REGIME_GATE_MODE",
]);

const QUICK_ADVANCED_FIELDS: QuickFieldDefinition[] = ADVANCED_SETTINGS
  .filter(s => COPILOT_ALLOWED_ADVANCED_GROUPS.has(s.group) && s.type !== "json" && !FORBIDDEN_KEY_PATTERN.test(s.key))
  .map(s => ({
    key: s.key,
    label: s.label,
    help: s.help,
    tab: ADVANCED_GROUPS[s.group]?.tab || "tab-quant-tuning",
    group: s.group,
    storage: "advanced" as const,
    effect: RELOADABLE_ADVANCED_KEYS.has(s.key) ? "reload" : "restart",
    type: s.type === "boolean" || s.type === "select" || s.type === "number" ? s.type : "text",
    defaultValue: s.defaultValue,
    min: s.min,
    max: s.max,
    integer: s.integer,
    options: s.options,
    optionLabels: s.optionLabels,
    riskRule: inferAdvancedRiskRule(s),
    featured: FEATURED_ADVANCED_KEYS.has(s.key),
  }));

export const QUICK_COPILOT_FIELDS: QuickFieldDefinition[] = [
  ...QUICK_RUNTIME_FIELDS,
  ...QUICK_ADVANCED_FIELDS,
];

const QUICK_FIELD_MAP = new Map(QUICK_COPILOT_FIELDS.map(f => [f.key, f]));
const ADVANCED_DEF_MAP = new Map(ADVANCED_SETTINGS.map(s => [s.key, s]));

export function isQuickConfigFieldKey(key: string): boolean {
  return QUICK_FIELD_MAP.has(key) && !FORBIDDEN_KEY_PATTERN.test(key);
}

export const QUICK_PRESETS: QuickPresetDefinition[] = [
  {
    id: "defensive_observe",
    name: "紧急防守 · 暂停开仓",
    badge: "最高防守",
    tone: "safe",
    description: "立即暂停所有新开仓（保留现有持仓与原生硬止损监控），开启宏观事件拦截、TP1 保本与震荡收紧止盈，AI 槽位归零。",
    updates: {
      OPERATION_SAFETY_MODE: "pause_new_positions",
      AI_LOOP_MAX_POSITIONS: "0",
      EVENT_RISK_MODE: "enforce",
      POST_TP1_BREAKEVEN_ENABLED: "true",
      RANGE_ADAPTIVE_EXIT_ENABLED: "true",
      SYMBOL_LOSS_COOLDOWN_ENABLED: "true",
    },
  },
  {
    id: "steady_dual_quant",
    name: "稳健双量化 · 15m + 4H 主力",
    badge: "推荐实盘",
    tone: "steady",
    description: "聚焦经实盘验证的 15m 均值回归 + 4H 双引擎趋势（含资金费 Z-Score 拦截），开启 ADX/BTC 龙头护栏、宏观事件拦截与 TP1 保本，关闭 AI 抢槽。",
    updates: {
      OPERATION_SAFETY_MODE: "normal",
      MAX_POSITIONS: "3",
      MAX_LEVERAGE: "3",
      ACCOUNT_DRAWDOWN_WARNING_PERCENT: "8",
      ACCOUNT_DRAWDOWN_NO_NEW_POSITION_PERCENT: "12",
      ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT: "18",
      AI_LOOP_MAX_POSITIONS: "0",
      MIDTERM_4H_TREND_ENGINE_ENABLED: "true",
      MIDTERM_4H_FUNDING_FILTER_MODE: "z_block",
      MACRO_CALENDAR_ENABLED: "true",
      EVENT_RISK_MODE: "enforce",
      QUANT_ADX_REGIME_GATE_MODE: "block",
      QUANT_TREND_MIN_ADX: "25",
      QUANT_RANGE_MAX_ADX: "22",
      QUANT_BTC_LEADER_FILTER_MODE: "block",
      QUANT_PULLBACK_VOLUME_MODE: "max",
      QUANT_RANGE_REVERSION_MODE: "rsi_extreme",
      BINANCE_QUANT_BUDGET_IOC_ENABLED: "true",
      POST_TP1_BREAKEVEN_ENABLED: "true",
      RANGE_ADAPTIVE_EXIT_ENABLED: "true",
      SYMBOL_LOSS_COOLDOWN_ENABLED: "true",
    },
  },
  {
    id: "balanced_multi_engine",
    name: "平衡多引擎 · 量化 + AI 协同",
    badge: "均衡协同",
    tone: "balanced",
    description: "在双量化护栏开启的前提下为 AI 决策保留 1 个独立槽位（上限 3x），开启超预算自动降杠杆、宏观事件影子提醒与盈利奔跑保护。",
    updates: {
      OPERATION_SAFETY_MODE: "normal",
      MAX_POSITIONS: "4",
      MAX_LEVERAGE: "5",
      AI_LOOP_MAX_POSITIONS: "1",
      AI_LOOP_MAX_LEVERAGE: "3",
      TRADING_STRATEGY: "balanced",
      MACRO_CALENDAR_ENABLED: "true",
      EVENT_RISK_MODE: "shadow",
      QUANT_ENTRY_COMPATIBILITY_MODE: "reject",
      QUANT_AUTO_LOWER_LEVERAGE: "true",
      BINANCE_QUANT_BUDGET_IOC_ENABLED: "true",
      QUANT_ADX_REGIME_GATE_MODE: "block",
      QUANT_BTC_LEADER_FILTER_MODE: "block",
      POST_TP1_BREAKEVEN_ENABLED: "true",
      DYNREDUCE_PROFIT_RUNNER_ENABLED: "true",
      LOW_EFFICIENCY_EXIT_PROFIT_EXEMPT_ENABLED: "true",
    },
  },
  {
    id: "range_chop_shield",
    name: "震荡护盾 · 防假突破回撤",
    badge: "区间防扫",
    tone: "shield",
    description: "适合锯齿震荡市：拉高趋势 ADX 门槛、收紧震荡止盈缩放至 0.65、开启极值减半头仓、宏观事件硬拦截与 3 小时同币同向冷却，不动安全运行模式。",
    updates: {
      QUANT_ADX_REGIME_GATE_MODE: "block",
      QUANT_TREND_MIN_ADX: "28",
      QUANT_RANGE_MAX_ADX: "20",
      QUANT_BTC_LEADER_FILTER_MODE: "block",
      QUANT_HTF_EXTREME_RISK_SCALE_MODE: "scale",
      EVENT_RISK_MODE: "enforce",
      RANGE_ADAPTIVE_EXIT_ENABLED: "true",
      RANGE_ADAPTIVE_TRIGGER_SCALE: "0.65",
      POST_TP1_BREAKEVEN_ENABLED: "true",
      SYMBOL_LOSS_COOLDOWN_ENABLED: "true",
      SYMBOL_SAME_SIDE_LOSS_COOLDOWN_MINUTES: "180",
    },
  },
  {
    id: "us_equity_three_engine",
    name: "美股三引擎 · 跨市场稳健联运",
    badge: "美股永续",
    tone: "equity",
    description: "开启币安美股永续三引擎纯量化直通（0 AI 成本），配置盘前均衡闸门、周五尾盘禁开新仓、单笔 1% 风险、最大 3 并发与 1.5R 移动保本；不改动加密主引擎与实盘双闸门。",
    updates: {
      TOKENIZED_STOCK_CONTRACT_ENABLED: "true",
      TOKENIZED_STOCK_CONTRACT_DECISION_MODE: "quant_only",
      TOKENIZED_STOCK_CONTRACT_PREMARKET_GATE_MODE: "balanced",
      TOKENIZED_STOCK_CONTRACT_WEEKEND_GUARD: "block_new",
      TOKENIZED_STOCK_CONTRACT_RISK_PERCENT: "1",
      TOKENIZED_STOCK_CONTRACT_MAX_CONCURRENT_POSITIONS: "3",
      TOKENIZED_STOCK_CONTRACT_BREAKEVEN_R_MULTIPLE: "1.5",
    },
  },
];

type Reader = Pick<Client, "execute">;

export async function readCurrentQuickFieldValues(db: Reader): Promise<Record<string, string>> {
  const res = await db.execute(
    "SELECT key, value FROM system_config WHERE key LIKE 'runtime:%' OR key LIKE 'startup:%'",
  );
  const runtimeMap = new Map<string, string>();
  const startupMap = new Map<string, string>();
  for (const row of res.rows) {
    const k = String(row.key);
    const v = String(row.value);
    if (k.startsWith("runtime:")) runtimeMap.set(k.slice(8), v);
    else if (k.startsWith("startup:")) startupMap.set(k.slice(8), v);
  }
  const values: Record<string, string> = {};
  for (const field of QUICK_COPILOT_FIELDS) {
    if (field.storage === "runtime") {
      values[field.key] = runtimeMap.get(field.key) ?? process.env[field.key] ?? field.defaultValue;
    } else {
      values[field.key] = startupMap.get(field.key) ?? runtimeMap.get(field.key) ?? process.env[field.key] ?? field.defaultValue;
    }
  }
  return values;
}

function validateFieldInput(field: QuickFieldDefinition, raw: unknown): string {
  if (FORBIDDEN_KEY_PATTERN.test(field.key)) {
    throw new Error(`禁止通过快捷配置或 AI 修改敏感配置：${field.key}`);
  }
  if (field.storage === "advanced") {
    const adv = ADVANCED_DEF_MAP.get(field.key);
    if (!adv) throw new Error(`未登记的高级配置项：${field.key}`);
    return validateAdvancedValue(adv, raw);
  }
  if (typeof raw !== "string" && typeof raw !== "number" && typeof raw !== "boolean") {
    throw new Error(`${field.label}：值类型无效`);
  }
  const value = String(raw).trim();
  if (field.type === "boolean") {
    if (!["true", "false"].includes(value)) throw new Error(`${field.label}：必须为 true 或 false`);
    return value;
  }
  if (field.type === "select") {
    if (!field.options?.includes(value)) throw new Error(`${field.label}：选项无效`);
    return value;
  }
  if (field.type === "number") {
    const num = Number(value);
    if (!value || !Number.isFinite(num) || (field.integer && !Number.isSafeInteger(num)) ||
        (field.min !== undefined && num < field.min) || (field.max !== undefined && num > field.max)) {
      throw new Error(`${field.label}：请输入 ${field.min} 至 ${field.max} 的${field.integer ? "整数" : "数值"}`);
    }
    return String(num);
  }
  if (value.length > 200 || /[\r\n\x00]/.test(value)) throw new Error(`${field.label}：文本无效`);
  return value;
}

export function classifyFieldRiskDirection(
  field: QuickFieldDefinition,
  currentValue: string,
  proposedValue: string,
): ConfigRiskDirection {
  if (currentValue === proposedValue) return "neutral";
  const rule = field.riskRule || "neutral";
  if (rule === "higher_riskier" || rule === "lower_riskier") {
    const a = Number(currentValue), b = Number(proposedValue);
    if (!Number.isFinite(a) || !Number.isFinite(b) || a === b) return "neutral";
    const increased = b > a;
    if (rule === "higher_riskier") return increased ? "loosen" : "tighten";
    return increased ? "tighten" : "loosen";
  }
  if (rule === "true_safer") return proposedValue === "true" ? "tighten" : "loosen";
  if (rule === "false_safer") return proposedValue === "false" ? "tighten" : "loosen";
  if (rule === "safety_mode") {
    const rank: Record<string, number> = { close_only: 0, pause_new_positions: 1, normal: 2 };
    const a = rank[currentValue] ?? 1, b = rank[proposedValue] ?? 1;
    return b > a ? "loosen" : b < a ? "tighten" : "neutral";
  }
  if (rule === "gate_mode") {
    const rank: Record<string, number> = {
      off: 0,
      observe: 0,
      allow: 0,
      shadow: 1,
      balanced: 1,
      scale: 2,
      block_new: 2,
      block: 3,
      reject: 3,
      enforce: 3,
      strict: 3,
      close_before_weekend: 3,
    };
    const a = rank[currentValue] ?? 1, b = rank[proposedValue] ?? 1;
    return b > a ? "tighten" : b < a ? "loosen" : "neutral";
  }
  if (rule === "strategy_style") {
    const rank: Record<string, number> = {
      conservative: 0,
      balanced: 1,
      "swing-trend": 1,
      "medium-long": 1,
      "ai-autonomous": 1,
      "scanner-driven": 1,
      "alpha-beta": 1,
      "rebate-farming": 1,
      "ultra-short": 2,
      aggressive: 2,
      "aggressive-team": 2,
    };
    const a = rank[currentValue] ?? 1, b = rank[proposedValue] ?? 1;
    return b > a ? "loosen" : b < a ? "tighten" : "neutral";
  }
  return "neutral";
}

function validateCrossFieldRules(mergedValues: Record<string, string>): string[] {
  const warnings: string[] = [];
  const warn = Number(mergedValues.ACCOUNT_DRAWDOWN_WARNING_PERCENT);
  const noNew = Number(mergedValues.ACCOUNT_DRAWDOWN_NO_NEW_POSITION_PERCENT);
  const force = Number(mergedValues.ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT);
  if (Number.isFinite(warn) && Number.isFinite(noNew) && warn >= noNew) {
    throw new Error("账户回撤预警线必须严格小于回撤暂停新开仓线");
  }
  if (Number.isFinite(noNew) && Number.isFinite(force) && noNew >= force) {
    throw new Error("回撤暂停新开仓线必须严格小于回撤强制平仓线");
  }
  if (mergedValues.QUANT_AUTO_LOWER_LEVERAGE === "true" && mergedValues.QUANT_ENTRY_COMPATIBILITY_MODE !== "reject") {
    throw new Error("开启量化超预算自动降杠杆时，必须同步将量化开仓兼容模式设为严格拒绝（reject）");
  }
  const maxPos = Number(mergedValues.MAX_POSITIONS);
  const aiPos = Number(mergedValues.AI_LOOP_MAX_POSITIONS);
  if (Number.isFinite(maxPos) && Number.isFinite(aiPos) && aiPos > maxPos) {
    warnings.push(`AI 循环独立最大持仓数 (${aiPos}) 高于全局最大持仓数 (${maxPos})，实际仍受全局上限约束。`);
  }
  const maxLev = Number(mergedValues.MAX_LEVERAGE);
  const aiLev = Number(mergedValues.AI_LOOP_MAX_LEVERAGE);
  if (Number.isFinite(maxLev) && Number.isFinite(aiLev) && aiLev > maxLev) {
    warnings.push(`AI 循环独立杠杆上限 (${aiLev}x) 高于全局杠杆上限 (${maxLev}x)，实际仍受全局上限约束。`);
  }
  // Also run shared advanced relations validator on all known advanced keys
  const allAdvanced: Record<string, string> = {};
  for (const s of ADVANCED_SETTINGS) {
    allAdvanced[s.key] = mergedValues[s.key] ?? process.env[s.key] ?? s.defaultValue;
  }
  validateAdvancedRelations(allAdvanced);
  return warnings;
}

export async function buildQuickConfigPreview(
  db: Reader,
  updates: Record<string, unknown>,
  reasons?: Record<string, string>,
  strict = true,
): Promise<ConfigQuickPreview> {
  const current = await readCurrentQuickFieldValues(db);
  const validated: Record<string, string> = {};
  const rejectedChanges: Array<{ key: string; proposedValue: string; reason: string }> = [];

  for (const [key, rawValue] of Object.entries(updates || {})) {
    const field = QUICK_FIELD_MAP.get(key);
    if (!field || FORBIDDEN_KEY_PATTERN.test(key)) {
      const msg = FORBIDDEN_KEY_PATTERN.test(key)
        ? "禁止修改密钥、交易所环境或熔断类高危项"
        : "不在快捷配置可调白名单内";
      if (strict) throw new Error(`${key}：${msg}`);
      rejectedChanges.push({ key, proposedValue: String(rawValue ?? ""), reason: msg });
      continue;
    }
    try {
      validated[key] = validateFieldInput(field, rawValue);
    } catch (error: any) {
      const msg = error?.message || "参数校验失败";
      if (strict) throw error;
      rejectedChanges.push({ key, proposedValue: String(rawValue ?? ""), reason: msg });
    }
  }

  const merged = { ...current, ...validated };
  let warnings: string[] = [];
  try {
    warnings = validateCrossFieldRules(merged);
  } catch (error: any) {
    if (strict) throw error;
    // In non-strict AI draft mode, surface relation conflict clearly and drop conflicting keys
    const msg = error?.message || "跨字段约束校验未通过";
    for (const key of Object.keys(validated)) {
      rejectedChanges.push({ key, proposedValue: validated[key], reason: msg });
    }
    return {
      changes: [],
      changedCount: 0,
      tightenCount: 0,
      neutralCount: 0,
      loosenCount: 0,
      requiresPhrase: false,
      confirmPhrase: CONFIG_QUICK_APPLY_PHRASE,
      restartRequiredCount: 0,
      warnings: [msg],
      rejectedChanges,
    };
  }

  const changes: ConfigQuickDiffItem[] = [];
  let tightenCount = 0;
  let neutralCount = 0;
  let loosenCount = 0;
  let restartRequiredCount = 0;

  for (const [key, proposedValue] of Object.entries(validated)) {
    const field = QUICK_FIELD_MAP.get(key)!;
    const currentValue = current[key] ?? field.defaultValue;
    const changed = currentValue !== proposedValue;
    if (!changed) continue;
    const riskDirection = classifyFieldRiskDirection(field, currentValue, proposedValue);
    if (riskDirection === "tighten") tightenCount++;
    else if (riskDirection === "loosen") loosenCount++;
    else neutralCount++;
    if (field.effect === "restart") restartRequiredCount++;
    changes.push({
      key,
      label: field.label,
      tab: field.tab,
      group: field.group,
      storage: field.storage,
      effect: field.effect,
      currentValue,
      proposedValue,
      changed: true,
      riskDirection,
      reason: reasons?.[key],
    });
  }

  if (restartRequiredCount > 0) {
    warnings.push(`其中 ${restartRequiredCount} 项属于启动级参数，保存后保持待重启生效，不会自动中断当前交易进程。`);
  }

  return {
    changes,
    changedCount: changes.length,
    tightenCount,
    neutralCount,
    loosenCount,
    requiresPhrase: loosenCount > 0,
    confirmPhrase: CONFIG_QUICK_APPLY_PHRASE,
    restartRequiredCount,
    warnings,
    rejectedChanges,
  };
}

export async function listQuickConfigSnapshots(db: Reader): Promise<ConfigQuickSnapshot[]> {
  const row = (await db.execute({ sql: "SELECT value FROM system_config WHERE key=?", args: [SNAPSHOT_KEY] })).rows[0];
  if (!row) return [];
  try {
    const parsed = JSON.parse(String(row.value));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function recordQuickConfigSnapshot(
  db: Client,
  params: {
    source: ConfigQuickSnapshot["source"];
    summary: string;
    previousValues: Record<string, string>;
    appliedValues: Record<string, string>;
  },
): Promise<ConfigQuickSnapshot | null> {
  const changedKeys = Object.keys(params.appliedValues).filter(
    (key) => params.previousValues[key] !== params.appliedValues[key],
  );
  if (changedKeys.length === 0) return null;
  const previousValues: Record<string, string> = {};
  const appliedValues: Record<string, string> = {};
  for (const key of changedKeys) {
    previousValues[key] = params.previousValues[key] ?? "";
    appliedValues[key] = params.appliedValues[key] ?? "";
  }
  const nowIso = new Date().toISOString();
  const snapshot: ConfigQuickSnapshot = {
    id: `qs_${Date.now()}_${randomUUID().slice(0, 8)}`,
    createdAt: nowIso,
    source: params.source,
    summary: String(params.summary || "配置快照").slice(0, 140),
    previousValues,
    appliedValues,
    changedCount: changedKeys.length,
  };
  const existing = await listQuickConfigSnapshots(db);
  const nextSnapshots = [snapshot, ...existing].slice(0, MAX_SNAPSHOTS);
  await db.execute({
    sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
    args: [SNAPSHOT_KEY, JSON.stringify(nextSnapshots), nowIso],
  });
  return snapshot;
}

export async function applyQuickConfigPatch(
  db: Client,
  updates: Record<string, unknown>,
  options: {
    source: ConfigQuickSnapshot["source"];
    summary: string;
    confirmPhrase?: string;
    reasons?: Record<string, string>;
  },
): Promise<{
  preview: ConfigQuickPreview;
  snapshot: ConfigQuickSnapshot | null;
  immediateUpdates: Record<string, string>;
}> {
  const preview = await buildQuickConfigPreview(db, updates, options.reasons, true);
  if (!preview.changedCount) {
    return { preview, snapshot: null, immediateUpdates: {} };
  }
  if (preview.requiresPhrase && String(options.confirmPhrase || "").trim() !== CONFIG_QUICK_APPLY_PHRASE) {
    throw new Error(`本次改动包含放宽风险项，请逐字输入确认短语：${CONFIG_QUICK_APPLY_PHRASE}`);
  }

  const nowIso = new Date().toISOString();
  const previousValues: Record<string, string> = {};
  const appliedValues: Record<string, string> = {};
  const immediateUpdates: Record<string, string> = {};
  const statements: Array<{ sql: string; args: any[] }> = [];

  for (const item of preview.changes) {
    if(isPolicyKey(item.key)) throw Error("请通过标的准入预览修改名单");
    previousValues[item.key] = item.currentValue;
    appliedValues[item.key] = item.proposedValue;
    if (item.storage === "runtime") {
      statements.push({
        sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
        args: [`runtime:${item.key}`, item.proposedValue, nowIso],
      });
      immediateUpdates[item.key] = item.proposedValue;
    } else {
      statements.push({
        sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
        args: [`startup:${item.key}`, item.proposedValue, nowIso],
      });
      if (item.effect === "reload") {
        statements.push({
          sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
          args: [`runtime:${item.key}`, item.proposedValue, nowIso],
        });
        immediateUpdates[item.key] = item.proposedValue;
      }
    }
  }

  const snapshot: ConfigQuickSnapshot = {
    id: `qs_${Date.now()}_${randomUUID().slice(0, 8)}`,
    createdAt: nowIso,
    source: options.source,
    summary: String(options.summary || "快捷配置变更").slice(0, 140),
    previousValues,
    appliedValues,
    changedCount: preview.changedCount,
  };

  const tx = await db.transaction("write");
  try {
    const existing = await listQuickConfigSnapshots(tx);
    const nextSnapshots = [snapshot, ...existing].slice(0, MAX_SNAPSHOTS);
    statements.push({
      sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
      args: [SNAPSHOT_KEY, JSON.stringify(nextSnapshots), nowIso],
    });
    await tx.batch(statements);
    await tx.commit();
  } catch (error) {
    await tx.rollback();
    throw error;
  } finally {
    tx.close();
  }

  if (Object.keys(immediateUpdates).length > 0) {
    await publishPersistedOverrides(immediateUpdates);
  }

  return { preview, snapshot, immediateUpdates };
}

export async function rollbackQuickConfigSnapshot(
  db: Client,
  snapshotId: string,
  confirmPhrase?: string,
): Promise<{
  preview: ConfigQuickPreview;
  snapshot: ConfigQuickSnapshot | null;
  immediateUpdates: Record<string, string>;
}> {
  const snapshots = await listQuickConfigSnapshots(db);
  const target = snapshots.find(s => s.id === snapshotId);
  if (!target) throw new Error("未找到对应的历史配置快照，请刷新后重试");
  return applyQuickConfigPatch(db, target.previousValues, {
    source: "rollback",
    summary: `回滚快照：${target.summary}`,
    confirmPhrase,
  });
}

export async function runConfigHealthCheck(
  db: Reader,
  context: ConfigCopilotRuntimeContext = {},
): Promise<ConfigHealthFinding[]> {
  const values = await readCurrentQuickFieldValues(db);
  const findings: ConfigHealthFinding[] = [];

  if (values.QUANT_AUTO_LOWER_LEVERAGE === "true" && values.QUANT_ENTRY_COMPATIBILITY_MODE !== "reject") {
    findings.push({
      id: "auto_lower_leverage_compat_conflict",
      severity: "error",
      title: "超预算自动降杠杆前置条件未对齐",
      detail: "当前已开启 QUANT_AUTO_LOWER_LEVERAGE，但量化开仓兼容模式仍为 observe，自动降杠杆不会生效。",
      tab: "tab-quant-tuning",
      targetKey: "QUANT_ENTRY_COMPATIBILITY_MODE",
      suggestedUpdates: { QUANT_ENTRY_COMPATIBILITY_MODE: "reject" },
    });
  }

  const warn = Number(values.ACCOUNT_DRAWDOWN_WARNING_PERCENT);
  const noNew = Number(values.ACCOUNT_DRAWDOWN_NO_NEW_POSITION_PERCENT);
  const force = Number(values.ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT);
  if (Number.isFinite(warn) && Number.isFinite(noNew) && Number.isFinite(force) && (warn >= noNew || noNew >= force)) {
    findings.push({
      id: "drawdown_threshold_order",
      severity: "error",
      title: "账户回撤三档阈值顺序倒挂",
      detail: `当前预警 ${warn}% / 暂停新仓 ${noNew}% / 强平 ${force}%，应保持严格递增。`,
      tab: "tab-account-risk",
      targetKey: "ACCOUNT_DRAWDOWN_WARNING_PERCENT",
      suggestedUpdates: {
        ACCOUNT_DRAWDOWN_WARNING_PERCENT: "10",
        ACCOUNT_DRAWDOWN_NO_NEW_POSITION_PERCENT: "15",
        ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT: "20",
      },
    });
  }

  if (values.OPEN_POSITION_STATE_CHECK === "false") {
    findings.push({
      id: "open_state_check_disabled",
      severity: "error",
      title: "开仓前交易所/账本状态自检已关闭",
      detail: "关闭状态自检可能在网络抖动或状态漂移时引发重复开仓风险，强烈建议恢复开启。",
      tab: "tab-quant-tuning",
      targetKey: "OPEN_POSITION_STATE_CHECK",
      suggestedUpdates: { OPEN_POSITION_STATE_CHECK: "true" },
    });
  }

  const maxPos = Number(values.MAX_POSITIONS);
  const aiPos = Number(values.AI_LOOP_MAX_POSITIONS);
  if (Number.isFinite(maxPos) && Number.isFinite(aiPos) && aiPos > maxPos) {
    findings.push({
      id: "ai_slots_exceed_global",
      severity: "warn",
      title: "AI 循环独立持仓上限高于全局上限",
      detail: `AI 循环最大持仓 (${aiPos}) 大于全局最大持仓 (${maxPos})，建议将 AI 槽位收紧至不超过全局上限。`,
      tab: "tab-quant-tuning",
      targetKey: "AI_LOOP_MAX_POSITIONS",
      suggestedUpdates: { AI_LOOP_MAX_POSITIONS: String(Math.max(0, Math.min(aiPos, maxPos))) },
    });
  }

  if (values.QUANT_ADX_REGIME_GATE_MODE !== "block" || values.QUANT_BTC_LEADER_FILTER_MODE === "off") {
    findings.push({
      id: "quant_regime_guard_inactive",
      severity: "warn",
      title: "量化 ADX 质量闸门或 BTC 龙头共振守卫未完全生效",
      detail: `当前 ADX 闸门=${values.QUANT_ADX_REGIME_GATE_MODE}、BTC 龙头守卫=${values.QUANT_BTC_LEADER_FILTER_MODE}；开启拦截可显著减少震荡假突破回撤。`,
      tab: "tab-quant-tuning",
      targetKey: "QUANT_ADX_REGIME_GATE_MODE",
      suggestedUpdates: {
        QUANT_ADX_REGIME_GATE_MODE: "block",
        QUANT_BTC_LEADER_FILTER_MODE: "block",
      },
    });
  }

  if (values.POST_TP1_BREAKEVEN_ENABLED !== "true" || values.SYMBOL_LOSS_COOLDOWN_ENABLED !== "true") {
    findings.push({
      id: "profit_and_cooldown_protection",
      severity: "info",
      title: "可开启 TP1 后含费保本止损与亏损冷却保护",
      detail: "开启 TP1 保本可减少盈利单回撤转亏，开启亏损后同币冷却可减少震荡期连续止损。",
      tab: "tab-dynamic-position",
      targetKey: "POST_TP1_BREAKEVEN_ENABLED",
      suggestedUpdates: {
        POST_TP1_BREAKEVEN_ENABLED: "true",
        SYMBOL_LOSS_COOLDOWN_ENABLED: "true",
      },
    });
  }

  if (context.accountHaltReason) {
    findings.push({
      id: "active_account_halt",
      severity: "error",
      title: "当前存在活跃账户熔断",
      detail: `熔断原因：${context.accountHaltReason}。请先在“账户与风控底线”或运行控制区完成核验与解除，再调整交易参数。`,
      tab: "tab-account-risk",
    });
  } else if (values.OPERATION_SAFETY_MODE !== "normal") {
    findings.push({
      id: "safety_mode_restricted",
      severity: "info",
      title: `当前安全运行模式为 ${values.OPERATION_SAFETY_MODE}`,
      detail: "新开仓当前受限；若已完成风控检查并准备恢复正常交易，可通过快捷总控切回 normal。",
      tab: "tab-quick-setup",
      targetKey: "OPERATION_SAFETY_MODE",
    });
  }

  if (values.TOKENIZED_STOCK_CONTRACT_ENABLED === "true" && values.TOKENIZED_STOCK_CONTRACT_WEEKEND_GUARD === "allow") {
    findings.push({
      id: "us_equity_weekend_guard_open",
      severity: "warn",
      title: "美股永续已开启但周末防跳空策略为不限制",
      detail: "美股休市期间流动性极薄且周一开盘易发生跳空，建议设为周五尾盘禁开新仓（block_new）。",
      tab: "tab-stock-advanced",
      targetKey: "TOKENIZED_STOCK_CONTRACT_WEEKEND_GUARD",
      suggestedUpdates: { TOKENIZED_STOCK_CONTRACT_WEEKEND_GUARD: "block_new" },
    });
  }

  if (values.MACRO_CALENDAR_ENABLED === "true" && values.EVENT_RISK_MODE === "off") {
    findings.push({
      id: "macro_event_risk_off",
      severity: "info",
      title: "宏观事件日历已开启但事件风险拦截处于关闭状态",
      detail: "已同步 CPI / FOMC / 非农日历，但 EVENT_RISK_MODE=off 尚未发挥防护作用，可开启 shadow 观察或 enforce 强拦截。",
      tab: "tab-news-insight",
      targetKey: "EVENT_RISK_MODE",
      suggestedUpdates: { EVENT_RISK_MODE: "shadow" },
    });
  }

  if (context.capitalNeedsAttention && typeof context.capitalDriftPercent === "number") {
    findings.push({
      id: "capital_scaling_drift",
      severity: "warn",
      title: `账户净值相对定仓基准已漂移 ${context.capitalDriftPercent.toFixed(1)}%`,
      detail: "建议前往“账户与风控底线 → 本金变动一键联动调参”同步更新单笔风险预算与账户止损线。",
      tab: "tab-account-risk",
    });
  }

  return findings;
}

export function extractJsonObject(raw: string): any {
  const cleaned = String(raw || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim();
  if (!cleaned) throw new Error("模型返回为空");
  try {
    return JSON.parse(cleaned);
  } catch {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
    if (fenced?.[1]) return JSON.parse(fenced[1].trim());
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1));
    throw new Error("模型输出不是合法 JSON");
  }
}

const defaultCopilotTransport: ConfigCopilotTransport = async ({ prompt, system, signal }) => {
  const llm = await readRuntimeLlmConfig();
  if (!llm.apiKey) throw new Error("尚未配置当前 AI 模型 API Key，请先在「AI 循环决策」中配置模型凭据。");
  const client = createOpenAIClient(llm, (url, init) => {
    if (typeof init?.body !== "string") return fetch(url, init);
    const body = JSON.parse(selectionRequestBody(init.body));
    body.response_format = { type: "json_object" };
    return fetch(url, { ...init, body: JSON.stringify(body) });
  });
  const response = await generateText({
    model: client.chat(llm.modelName),
    system,
    prompt,
    temperature: 0.1,
    maxOutputTokens: 4096,
    maxRetries: 0,
    abortSignal: signal,
  });
  const text = selectionResponseText(response, llm.modelName);
  return {
    text,
    model: response.response?.modelId || llm.modelName,
    inputTokens: response.usage?.inputTokens,
    outputTokens: response.usage?.outputTokens,
  };
};

function buildCatalogPromptSummary(currentValues: Record<string, string>): string {
  return QUICK_COPILOT_FIELDS.map(f => {
    const constraint = f.type === "select"
      ? `options=[${(f.options || []).join("|")}]`
      : f.type === "boolean"
        ? "boolean(true|false)"
        : f.type === "number"
          ? `number(${f.min}..${f.max}${f.integer ? ",int" : ""})`
          : "text";
    return `${f.key} | ${f.label} | tab=${f.tab} | cur=${currentValues[f.key] ?? f.defaultValue} | ${constraint} | ${f.help}`;
  }).join("\n");
}

export async function runConfigCopilot(
  db: Reader,
  request: {
    mode: ConfigCopilotMode;
    prompt?: string;
    context?: ConfigCopilotRuntimeContext;
    currentDraft?: Record<string, string>;
    timeoutMs?: number;
  },
  transport: ConfigCopilotTransport = defaultCopilotTransport,
): Promise<ConfigCopilotResult> {
  const mode: ConfigCopilotMode = ["propose", "diagnose", "locate"].includes(request.mode) ? request.mode : "propose";
  const userPrompt = String(request.prompt || "").trim();
  const sanitizedDraft: Record<string, string> = {};
  if (request.currentDraft && typeof request.currentDraft === "object") {
    for (const [k, v] of Object.entries(request.currentDraft)) {
      if (QUICK_FIELD_MAP.has(k) && !FORBIDDEN_KEY_PATTERN.test(k)) {
        sanitizedDraft[k] = String(v ?? "").trim();
      }
    }
  }
  const hasDraft = Object.keys(sanitizedDraft).length > 0;
  if ((mode === "propose" || mode === "locate") && !userPrompt && !hasDraft) {
    throw new Error(mode === "locate" ? "请输入想查找的参数关键词或问题描述" : "请输入你想调整的策略或风控目标");
  }
  if (userPrompt.length > 800) {
    throw new Error("输入内容请控制在 800 字以内");
  }

  const currentValues = await readCurrentQuickFieldValues(db);
  const findings = await runConfigHealthCheck(db, request.context);
  const catalog = buildCatalogPromptSummary(currentValues);

  const system = [
    "你是 Quant.AI 实盘交易系统的「配置副驾驶（Config Copilot）」。",
    "严格遵守安全准则：",
    "1. 你只能从提供的【可调配置白名单】中选择参数键，严禁捏造键名，严禁涉及 API 密钥、密码、实盘/测试网切换、熔断解除或清空数据。",
    "2. 所有建议值必须是字符串且严格满足该参数的选项或数值范围；如果开启 QUANT_AUTO_LOWER_LEVERAGE='true'，必须同步设置 QUANT_ENTRY_COMPATIBILITY_MODE='reject'；回撤三档必须严格满足 WARNING < NO_NEW < FORCE_CLOSE。",
    "3. 优先保守、克制，仅修改与用户目标直接相关的少量参数，不要无故改动无关项。",
    "4. 若用户传入【当前批量配置草案篮】，请优先复核草案篮内各项是否互相冲突、是否遗漏配套护栏，并给出合并完善后的最终建议。",
    "5. 必须仅输出一个合法 JSON 对象，不要附加任何 Markdown 解释文字。",
  ].join("\n");

  const contextJson = JSON.stringify({
    runtimeContext: request.context || {},
    healthFindings: findings.map(f => ({ severity: f.severity, title: f.title, detail: f.detail, targetKey: f.targetKey })),
    ...(hasDraft ? { currentDraft: sanitizedDraft } : {}),
  });

  const draftPromptBlock = hasDraft
    ? `【用户当前批量配置草案篮（待应用，请一并复核并解决潜在冲突）】\n${JSON.stringify(sanitizedDraft, null, 2)}`
    : "";

  let prompt = "";
  if (mode === "propose") {
    prompt = [
      `【用户目标】\n${userPrompt || "请复核我当前批量配置草案篮中的参数，修正潜在冲突并补齐配套风控护栏"}`,
      ...(draftPromptBlock ? [draftPromptBlock] : []),
      `【当前运行与体检摘要】\n${contextJson}`,
      `【可调配置白名单（每行格式：key | 中文名 | 分类 | 当前值 | 约束 | 说明）】\n${catalog}`,
      `请返回严格 JSON：`,
      `{"summary":"一句话总结本次建议","rationale":["核心理由1","核心理由2"],"changes":[{"key":"配置键","proposedValue":"字符串值","reason":"为什么调整此项"}]}`,
      `限制：changes 最多 12 项；若用户需求涉及禁止项或无需改动，changes 返回空数组并在 summary 说明原因。`,
    ].join("\n\n");
  } else if (mode === "diagnose") {
    prompt = [
      `【用户补充关注点（可为空）】\n${userPrompt || "全面体检当前配置并结合近期运行表现给出可执行优化建议"}`,
      ...(draftPromptBlock ? [draftPromptBlock] : []),
      `【当前运行与确定性体检结果】\n${contextJson}`,
      `【可调配置白名单】\n${catalog}`,
      `请返回严格 JSON：`,
      `{"summary":"整体配置健康度与核心建议摘要","rationale":["关键观察1","关键观察2"],"advice":[{"title":"建议标题","severity":"warn或info","detail":"结合当前值与运行数据的具体说明","changes":[{"key":"配置键","proposedValue":"字符串值","reason":"理由"}]}]}`,
      `限制：advice 输出 2~5 条，每条 changes 可为空或 1~5 项。`,
    ].join("\n\n");
  } else {
    prompt = [
      `【用户查找问题】\n${userPrompt}`,
      `【可调配置白名单】\n${catalog}`,
      `请返回严格 JSON：`,
      `{"summary":"一句话回答应该关注哪些参数","rationale":["查找逻辑说明"],"located":[{"key":"配置键","whyRelevant":"为什么与用户问题相关","impactOnPositions":"改动对现有持仓的影响","impactOnEntries":"改动对后续开仓的影响"}]}`,
      `限制：located 输出 1~6 项最相关参数，key 必须完全存在于白名单中。`,
    ].join("\n\n");
  }

  const controller = new AbortController();
  const timeoutMs = Math.max(5_000, Math.min(60_000, request.timeoutMs ?? 45_000));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rawResp: ConfigCopilotTransportResult;
  try {
    rawResp = await Promise.race([
      transport({ prompt, system, signal: controller.signal }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error("AI 配置副驾驶请求超时，请稍后重试"));
        }, timeoutMs);
      }),
    ]);
  } catch (transportErr: any) {
    // 无模型 API Key 时，diagnose 模式提供确定性规则体检降级，避免页面完全不可用
    if (mode === "diagnose" && /尚未配置当前 AI 模型 API Key/.test(String(transportErr?.message || ""))) {
      const advice: NonNullable<ConfigCopilotResult["advice"]> = [];
      for (const f of findings.slice(0, 5)) {
        const preview = f.suggestedUpdates && Object.keys(f.suggestedUpdates).length > 0
          ? await buildQuickConfigPreview(db, f.suggestedUpdates, undefined, false)
          : undefined;
        advice.push({
          title: f.title,
          detail: f.detail,
          severity: f.severity === "error" || f.severity === "warn" ? "warn" : "info",
          suggestedUpdates: f.suggestedUpdates,
          preview: preview && preview.changedCount > 0 ? preview : undefined,
        });
      }
      return {
        mode,
        model: "deterministic-fallback",
        summary: findings.length > 0
          ? `未检测到主模型 API Key，已自动切换为确定性规则体检，共发现 ${findings.length} 项待关注配置。`
          : "未检测到主模型 API Key，已执行确定性规则体检：当前核心风控配置未发现冲突或保护缺口。",
        rationale: ["当前未配置 OpenAI/兼容模型凭据，结果来自内置零模型冲突体检引擎。"],
        advice,
      };
    }
    throw transportErr;
  } finally {
    if (timer) clearTimeout(timer);
  }

  const parsed = extractJsonObject(rawResp.text);
  const summary = String(parsed?.summary || "已生成配置分析结果").trim().slice(0, 400);
  const rationale = Array.isArray(parsed?.rationale)
    ? parsed.rationale.map((x: unknown) => String(x || "").trim()).filter(Boolean).slice(0, 6)
    : [];
  const usage = {
    inputTokens: rawResp.inputTokens ?? null,
    outputTokens: rawResp.outputTokens ?? null,
  };

  if (mode === "propose") {
    const rawChanges = Array.isArray(parsed?.changes) ? parsed.changes.slice(0, 12) : [];
    const updates: Record<string, unknown> = {};
    const reasons: Record<string, string> = {};
    for (const item of rawChanges) {
      const k = String(item?.key || "").trim();
      if (!k) continue;
      updates[k] = item?.proposedValue;
      if (item?.reason) reasons[k] = String(item.reason).trim().slice(0, 200);
    }
    const preview = await buildQuickConfigPreview(db, updates, reasons, false);
    return { mode, model: rawResp.model, summary, rationale, preview, usage };
  }

  if (mode === "diagnose") {
    const rawAdvice = Array.isArray(parsed?.advice) ? parsed.advice.slice(0, 5) : [];
    const advice: NonNullable<ConfigCopilotResult["advice"]> = [];
    for (const item of rawAdvice) {
      const title = String(item?.title || "").trim();
      const detail = String(item?.detail || "").trim();
      if (!title || !detail) continue;
      const severity = item?.severity === "warn" ? "warn" : "info";
      const updates: Record<string, unknown> = {};
      const reasons: Record<string, string> = {};
      if (Array.isArray(item?.changes)) {
        for (const ch of item.changes.slice(0, 6)) {
          const k = String(ch?.key || "").trim();
          if (!k) continue;
          updates[k] = ch?.proposedValue;
          if (ch?.reason) reasons[k] = String(ch.reason).trim().slice(0, 200);
        }
      }
      const preview = Object.keys(updates).length
        ? await buildQuickConfigPreview(db, updates, reasons, false)
        : undefined;
      const suggestedUpdates = preview && preview.changedCount > 0
        ? Object.fromEntries(preview.changes.map(c => [c.key, c.proposedValue]))
        : undefined;
      advice.push({ title, detail, severity, suggestedUpdates, preview });
    }
    return { mode, model: rawResp.model, summary, rationale, advice, usage };
  }

  // locate mode
  const rawLocated = Array.isArray(parsed?.located) ? parsed.located.slice(0, 8) : [];
  const located: NonNullable<ConfigCopilotResult["located"]> = [];
  const seen = new Set<string>();
  for (const item of rawLocated) {
    const k = String(item?.key || "").trim();
    const field = QUICK_FIELD_MAP.get(k);
    if (!field || seen.has(k)) continue;
    seen.add(k);
    located.push({
      key: field.key,
      label: field.label,
      tab: field.tab,
      currentValue: currentValues[field.key] ?? field.defaultValue,
      effect: field.effect,
      whyRelevant: String(item?.whyRelevant || field.help).trim().slice(0, 240),
      impactOnPositions: String(item?.impactOnPositions || "不直接强制平仓，仅按参数说明影响后续监控逻辑。").trim().slice(0, 200),
      impactOnEntries: String(item?.impactOnEntries || "影响后续新开仓的评估或风控阈值。").trim().slice(0, 200),
    });
  }
  return { mode, model: rawResp.model, summary, rationale, located, usage };
}
