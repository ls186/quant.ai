import { describeQuantEntryCost, type QuantCostDiagnostics } from "./costDiagnostics";
import { quantCostConfig } from "./costModel";
import { quantRejectionReason } from "./rejectionReason";
import { QuantEntryBlockedError } from "./entryGuard";
import { evaluateMinuteScalp, MINUTE_SCALP, minuteScalpSymbols, minuteScalpCostProfile } from "./minuteScalp";
import { quantTimeframeMs } from "./timeframe";
import { closedRegimeCandles } from "../utils/closedRegimeCandles";
import { QUANT_RULE_PROFILES, validateResearchRules, type QuantEntryRules, type QuantRuleProfile } from "./rules";
import { quantEntryPlan } from "./entryPlan";
import { QUANT_MAX_LEVERAGE } from "./leverage";
import { computeEfficiencyRatio, computeHtfRangePosition, computeWilderAdx14 } from "./regimeQuality";
export const STRATEGIES = [
	"trend_pullback",
	"range_reversion",
	"volatility_breakout",
	"minute_scalp",
] as const;
export type StrategyId = (typeof STRATEGIES)[number];
export type QuantConfig = {
	mode: "legacy" | "multi";
	execution: "paper" | "testnet" | "live";
	testnetCadenceEnabled: boolean;
	liveCadenceEnabled: boolean;
	testnetCadenceMinutes: 15 | 30 | 60;
	validationMaxMarginUsdt: number;
	validationMaxLeverage: number;
	selection: "manual" | "rules" | "ai";
	aiRefreshMinutes: number;
	aiMinHoldMinutes: number;
	aiMinConfidence: number;
	aiFallback: "rules" | "pause";
	aiRuleSelection: "off" | "bounded";
	strategies: StrategyId[];
	timeframe: "1m" | "5m" | "15m";
	direction: "both" | "long" | "short";
	marginUsdt: number;
	leverage: number;
	maxPositions: number;
	maxTotalMarginUsdt: number;
	maxDailyLossUsdt: number;
	maxTradeLossUsdt: number;
	maxPortfolioLossUsdt: number;
	maxCorrelatedLossUsdt: number;
	maxSideNotionalUsdt: number;
	/** Share of maxPortfolioLossUsdt one strategy family may occupy; 1 keeps the legacy shared budget. */
	maxStrategyLossShare: number;
	minEdgeBps: number;
	/** Net reward/risk floor; values below 1.2 are rejected so the setting can only tighten entries. */
	minRewardRisk: number;
	maxSpreadBps: number;
	minDepthUsdt: number;
	feeBpsPerSide: number;
	slippageBpsPerSide: number;
	/** Always-scanned minute-scalp symbols; dynamic picks never replace them. */
	minuteScalpSymbols: string[];
	minuteScalpUniverse: "fixed" | "dynamic";
	/** Extra symbols picked from the scanner universe; anchors plus slots stay within MINUTE_SCALP.maxSymbols. */
	minuteScalpDynamicSlots: number;
};
export const DEFAULT_QUANT_CONFIG: QuantConfig = {
	mode: "legacy",
	execution: "paper",
	testnetCadenceEnabled: true,
	liveCadenceEnabled: false,
	testnetCadenceMinutes: 30,
	validationMaxMarginUsdt: 10,
	validationMaxLeverage: 2,
	selection: "rules",
	aiRefreshMinutes: 30,
	aiMinHoldMinutes: 60,
	aiMinConfidence: 0.7,
	aiFallback: "rules",
	aiRuleSelection: "off",
	strategies: ["trend_pullback", "range_reversion", "volatility_breakout"],
	timeframe: "15m",
	direction: "both",
	marginUsdt: 20,
	leverage: 2,
	maxPositions: 2,
	maxTotalMarginUsdt: 40,
	maxDailyLossUsdt: 10,
	maxTradeLossUsdt: 2,
	maxPortfolioLossUsdt: 4,
	maxCorrelatedLossUsdt: 2,
	maxSideNotionalUsdt: 1000,
	maxStrategyLossShare: 1,
	minEdgeBps: 10,
	minRewardRisk: 1.2,
	maxSpreadBps: 3,
	minDepthUsdt: 100000,
	feeBpsPerSide: 5,
	slippageBpsPerSide: 2,
	minuteScalpSymbols: ["BTC", "ETH"],
	minuteScalpUniverse: "fixed",
	minuteScalpDynamicSlots: 2,
};
/** Saved configs predating the field keep honoring QUANT_MINUTE_SCALP_SYMBOLS. */
function legacyMinuteScalpSymbols(required: boolean) {
	try { return minuteScalpSymbols(); }
	catch (error) { if (required) throw error; return [...DEFAULT_QUANT_CONFIG.minuteScalpSymbols]; }
}
export function validateQuantConfig(input: unknown, options: { allowInfeasibleSaved?: boolean } = {}): QuantConfig {
	if (!input || typeof input !== "object" || Array.isArray(input))
		throw new Error("配置必须为对象");
	const { okxTestnetCadenceEnabled, ...value } = input as Record<string, unknown>;
  if (!Object.hasOwn(value, "testnetCadenceEnabled") && Object.hasOwn(input, "okxTestnetCadenceEnabled"))
    value.testnetCadenceEnabled = okxTestnetCadenceEnabled;
	for (const key of Object.keys(value))
		if (!Object.hasOwn(DEFAULT_QUANT_CONFIG, key))
			throw new Error(`未知配置：${key}`);
	const c = { ...DEFAULT_QUANT_CONFIG, ...value } as QuantConfig;
	if (typeof c.testnetCadenceEnabled !== "boolean") throw new Error("无效的测试网验证单开关");
	if (typeof c.liveCadenceEnabled !== "boolean") throw new Error("无效的正式盘验证单开关");
  if (![15, 30, 60].includes(c.testnetCadenceMinutes)) throw new Error("验证单时间范围必须为 15、30 或 60 分钟");
	if (!Object.hasOwn(value, "maxTradeLossUsdt")) c.maxTradeLossUsdt = Math.min(DEFAULT_QUANT_CONFIG.maxTradeLossUsdt, c.maxDailyLossUsdt);
	if (!Object.hasOwn(value, "maxPortfolioLossUsdt")) c.maxPortfolioLossUsdt = Math.min(DEFAULT_QUANT_CONFIG.maxPortfolioLossUsdt, c.maxDailyLossUsdt);
	for (const [key, choices] of Object.entries({
		mode: ["legacy", "multi"],
		execution: ["paper", "testnet", "live"],
		selection: ["manual", "rules", "ai"],
		aiFallback: ["rules", "pause"],
		aiRuleSelection: ["off", "bounded"],
		timeframe: ["1m", "5m", "15m"],
		direction: ["both", "long", "short"],
		minuteScalpUniverse: ["fixed", "dynamic"],
	}))
		if (typeof c[key as keyof QuantConfig] !== "string" || !choices.includes(String(c[key as keyof QuantConfig])))
			throw new Error(`无效选项：${key}`);
	if (
		!Array.isArray(c.strategies) ||
		!c.strategies.length ||
		c.strategies.some((s) => !STRATEGIES.includes(s)) ||
		new Set(c.strategies).size !== c.strategies.length
	)
		throw new Error("请选择不重复的有效策略");
	c.strategies = [...c.strategies];
	if (c.timeframe === "1m" ? c.strategies.length !== 1 || c.strategies[0] !== "minute_scalp" : c.strategies.includes("minute_scalp"))
		throw new Error("分钟剥头皮须单独选择 1m 周期；原有策略保留 5m/15m 周期");
	if (c.strategies.includes("minute_scalp") && c.selection === "ai")
		throw new Error("分钟剥头皮首版仅支持规则或手动选择，AI 不参与实时入场");
	for (const [key, min, max] of [
		["aiRefreshMinutes", 15, 120],
		["aiMinHoldMinutes", 30, 240],
		["aiMinConfidence", 0.5, 1],
		["marginUsdt", 5, 1000],
		["leverage", 1, QUANT_MAX_LEVERAGE],
		["validationMaxMarginUsdt", 0.01, 1000],
		["validationMaxLeverage", 1, QUANT_MAX_LEVERAGE],
		["maxPositions", 1, 5],
		["maxTotalMarginUsdt", 5, 5000],
		["maxDailyLossUsdt", 1, 1000],
		["maxTradeLossUsdt", 0.1, 1000],
		["maxPortfolioLossUsdt", 0.1, 5000],
		["maxCorrelatedLossUsdt", 0.1, 5000],
		["maxSideNotionalUsdt", 5, 1e7],
		["maxStrategyLossShare", 0.25, 1],
		["minEdgeBps", 1, 100],
		["minRewardRisk", 1.2, 3],
		["maxSpreadBps", 0.1, 10],
		["minDepthUsdt", 1000, 1e8],
		["feeBpsPerSide", 5, 100],
		["slippageBpsPerSide", 1, 100],
		["minuteScalpDynamicSlots", 1, MINUTE_SCALP.maxSymbols - 1],
	] as const) {
		const n = c[key];
		if (typeof n !== "number" || !Number.isFinite(n) || n < min || n > max)
			throw new Error(`参数超出范围：${key}`);
	}
	if (
		!Number.isInteger(c.leverage) ||
		!Number.isInteger(c.validationMaxLeverage) ||
		!Number.isInteger(c.maxPositions) || !Number.isInteger(c.minuteScalpDynamicSlots) ||
		c.maxTotalMarginUsdt < c.marginUsdt || c.maxTradeLossUsdt > c.maxDailyLossUsdt
	)
		throw new Error("仓位预算或整数参数无效");
	c.minuteScalpSymbols = Object.hasOwn(value, "minuteScalpSymbols")
		? minuteScalpSymbols(Array.isArray(c.minuteScalpSymbols) ? c.minuteScalpSymbols : [])
		: legacyMinuteScalpSymbols(c.mode === "multi" && c.strategies.includes("minute_scalp"));
	if (c.minuteScalpUniverse === "dynamic") {
		if (c.execution === "live")
			throw new Error("分钟剥头皮动态币种仅限影子验证或测试网；正式盘请使用固定币种");
		if (c.minuteScalpSymbols.length + c.minuteScalpDynamicSlots > MINUTE_SCALP.maxSymbols)
			throw new Error(`分钟剥头皮固定币种与动态名额合计不能超过 ${MINUTE_SCALP.maxSymbols} 个`);
	}
	if (!options.allowInfeasibleSaved && c.mode === 'multi' && c.strategies.includes('minute_scalp')) {
    const cost = minuteScalpCostProfile(c);
    if (!cost.feasible) throw new Error(`${cost.reason}；请降低 feeBpsPerSide（仅使用真实 maker 费率）、降低 slippageBpsPerSide，或暂停该策略（mode=legacy）；不自动降低门槛`);
  }
	return c;
}
export type QuantSignal = {
  validation?: "testnet_cadence";
  /** Entry admission ceiling for testnet range validation. The frozen exit target is separate. */
  validationReversionMean?: number;
  /** Evidence only; never participates in strategy scoring, sizing or eligibility. */
  auditLink?: {protocol:1;evaluationId:string;candidateId:string;environment:string;aiDecisionId?:string};
  volatility?: { protocol: 1; period: 14; timeframe: "1m" | "5m" | "15m"; barClose: number; atrPrice: number; atrPriceFraction: number };
	ruleVersion?: import("./ruleExecution").RuleExecutionRef;
	selection?: { source: string; decisionId?: string; confidence?: number; model?: string; protocol?: number };
	strategy: StrategyId;
	version: 2;
	ruleProfile: QuantRuleProfile | "registered";
	symbol: string;
	side: "long" | "short";
	barClose: number;
	expiresAt: number;
	entry: number;
	stopPct: number;
	targetPct: number;
	maxHoldingHours: number;
	regime: string;
	edgeBps: number;
	reason: string;
	volatilityRegime?: "normal" | "high";
	/** Multiplier in (0, 1] applied to the loss budget; never enlarges a position. */
	riskScale?: number;
	riskScaleReason?: string;
	regimeGuards?: unknown;
	/** Optional strategy-bounded price risk ceiling in [0.01, 0.015] (always inside scalp ROI floor). */
	maxPriceRisk?: number;
	/** Entry cost basis: 'maker' only when Binance Post-Only (GTX) passive maker entry is active without taker fallback. */
	entryCostMode?: "maker";
};
/** Frozen per-strategy exits; a null target means the strategy targets its structural level. */
export const STRATEGY_EXITS: Record<Exclude<StrategyId, "minute_scalp">, {stopAtr: number; targetAtr: number | null; maxHoldingHours: number}> = {
	trend_pullback: {stopAtr: 1.5, targetAtr: 2.5, maxHoldingHours: 4},
	range_reversion: {stopAtr: 1.5, targetAtr: null, maxHoldingHours: 1},
	volatility_breakout: {stopAtr: 1.5, targetAtr: 2.5, maxHoldingHours: 2},
};
export const VOLATILITY_REGIME = {baselineBars: 100, highExpansion: 1.8, highAtrFraction: 0.015, highRiskScale: 0.5} as const;
/** Closed bars: one previous close is needed for each baseline true range. */
export const quantExecutionHistoryBars = (timeframe: QuantConfig["timeframe"]) => timeframe === "1m" ? 80 : VOLATILITY_REGIME.baselineBars + 1;
export function volatilityRegime(atrFraction: number, atrExpansion: number) {
	const high = atrExpansion >= VOLATILITY_REGIME.highExpansion || atrFraction >= VOLATILITY_REGIME.highAtrFraction;
	return high ? {volatilityRegime: "high" as const, riskScale: VOLATILITY_REGIME.highRiskScale} : {volatilityRegime: "normal" as const, riskScale: 1};
}
export type StrategyDiagnostic = {strategy: StrategyId; enabled: boolean; checks: {side: "long" | "short"; failed: string[]; failedV2?: string[]; failedLegacy?:string[]; entryCost?: {status:"passed"|"blocked"; reasonCode?:string; evidence:unknown}}[]};
export type QuantEvaluation = {signals: QuantSignal[]; regime: string; reason: string; diagnostics: StrategyDiagnostic[]; features: Record<string, number>; costEvidence?: ReturnType<typeof import("./costModel").quantCostEvidence>; costDiagnostics?: QuantCostDiagnostics; calibration?: {regimeV2:string; regimeSource:string; rangeCompressedV2:boolean; signalsV2:QuantSignal[]}};
const mean = (a: number[]) => a.reduce((s, n) => s + n, 0) / a.length;
export function trendPullbackPriceChecks(side: "long" | "short", features: Record<string, number>): Record<string, boolean> {
	const { entry, executionMean20, executionLow, executionHigh, previousClose } = features;
	return side === "long" ? {
		"未回踩历史均值": executionLow <= executionMean20,
		"收盘未收复均值": entry > executionMean20,
		"收盘未高于前一根": entry > previousClose,
	} : {
		"未反弹触及历史均值": executionHigh >= executionMean20,
		"收盘未跌回均值下方": entry < executionMean20,
		"收盘未低于前一根": entry < previousClose,
	};
}

export function rangeReversionPriceChecks(side: "long" | "short", features: Record<string, number>,
  reversionDeviation: number): Record<string, boolean> {
	const { entry, previousClose, executionMean20: mean, executionStd20: deviation } = features;
	return side === "long" ? {
		"前收盘未偏离下沿": previousClose < mean - reversionDeviation * deviation,
		"尚未出现向上收盘反转": entry > previousClose,
		"收盘已到均值或上方": entry < mean,
	} : {
		"前收盘未偏离上沿": previousClose > mean + reversionDeviation * deviation,
		"尚未出现向下收盘反转": entry < previousClose,
		"收盘已到均值或下方": entry > mean,
	};
}

export function evaluateStrategies(
	symbol: string,
	raw: any[],
	trendRaw: any[],
	config: QuantConfig,
	now: number,
	ruleProfile: QuantRuleProfile = "standard",
): QuantEvaluation {
	const rules = QUANT_RULE_PROFILES[ruleProfile];
	if (!rules) throw new Error("未知量化规则档位");
	return evaluateRulePair(symbol,raw,trendRaw,config,now,ruleProfile,rules);
}

/** Runtime-config values pushed by the live loop; standalone scripts fall back to the environment. */
const regimeOverrides: {mode?: string; separationAtr?: number} = {};
export function setQuantRegimeOverrides(next: {mode?: string; separationAtr?: number}) {
  regimeOverrides.mode = ['legacy','shadow','atr'].includes(String(next.mode)) ? next.mode : undefined;
  regimeOverrides.separationAtr = Number.isFinite(next.separationAtr) && next.separationAtr! > 0 ? next.separationAtr : undefined;
}
const regimeMode = () => regimeOverrides.mode ?? process.env.QUANT_REGIME_MODE ?? 'shadow';
const regimeSeparationAtr = () => {
  const value = regimeOverrides.separationAtr ?? Number(process.env.QUANT_RANGE_SEPARATION_ATR ?? 0.5);
  return Number.isFinite(value) && value > 0 ? value : 0.5;
};

export type QuantPullbackVolumeMode = "min" | "max" | "off";
export type QuantRangeReversionMode = "legacy" | "rsi_extreme";
export interface QuantStrategyTuningOverrides {
  pullbackVolumeMode?: QuantPullbackVolumeMode;
  pullbackMaxVolumeRatio?: number;
  rangeReversionMode?: QuantRangeReversionMode;
  rangeRsiOversold?: number;
  rangeRsi7Oversold?: number;
  rangeStopCapPct?: number;
  rangeTargetAtr?: number;
  rangeMaxAdx?: number;
  rangeMin2hReturnPct?: number;
  rangeMakerEntryEnabled?: boolean;
}
const strategyTuningOverrides: QuantStrategyTuningOverrides = {};
export function setQuantStrategyTuningOverrides(next: QuantStrategyTuningOverrides) {
  strategyTuningOverrides.pullbackVolumeMode =
    ["min", "max", "off"].includes(String(next.pullbackVolumeMode)) ? next.pullbackVolumeMode : undefined;
  strategyTuningOverrides.pullbackMaxVolumeRatio =
    Number.isFinite(next.pullbackMaxVolumeRatio) && next.pullbackMaxVolumeRatio! > 0 ? next.pullbackMaxVolumeRatio : undefined;
  strategyTuningOverrides.rangeReversionMode =
    ["legacy", "rsi_extreme"].includes(String(next.rangeReversionMode)) ? next.rangeReversionMode : undefined;
  strategyTuningOverrides.rangeRsiOversold =
    Number.isFinite(next.rangeRsiOversold) && next.rangeRsiOversold! >= 10 && next.rangeRsiOversold! <= 40 ? next.rangeRsiOversold : undefined;
  strategyTuningOverrides.rangeRsi7Oversold =
    Number.isFinite(next.rangeRsi7Oversold) && next.rangeRsi7Oversold! >= 0 && next.rangeRsi7Oversold! <= 30 ? next.rangeRsi7Oversold : undefined;
  strategyTuningOverrides.rangeStopCapPct =
    Number.isFinite(next.rangeStopCapPct) && next.rangeStopCapPct! >= 0.5 && next.rangeStopCapPct! <= 2.5 ? next.rangeStopCapPct : undefined;
  strategyTuningOverrides.rangeTargetAtr =
    Number.isFinite(next.rangeTargetAtr) && next.rangeTargetAtr! >= 1.5 && next.rangeTargetAtr! <= 3.5 ? next.rangeTargetAtr : undefined;
  strategyTuningOverrides.rangeMaxAdx =
    Number.isFinite(next.rangeMaxAdx) && next.rangeMaxAdx! >= 5 && next.rangeMaxAdx! <= 60 ? next.rangeMaxAdx : undefined;
  strategyTuningOverrides.rangeMin2hReturnPct =
    Number.isFinite(next.rangeMin2hReturnPct) && next.rangeMin2hReturnPct! >= 0 && next.rangeMin2hReturnPct! <= 10
      ? next.rangeMin2hReturnPct
      : undefined;
  strategyTuningOverrides.rangeMakerEntryEnabled =
    typeof next.rangeMakerEntryEnabled === "boolean" ? next.rangeMakerEntryEnabled : undefined;
}
function readLiveStrategyTuning(): Required<QuantStrategyTuningOverrides> {
  const parseNum = (v: unknown, fb: number, lo: number, hi: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= lo && n <= hi ? n : fb;
  };
  const pbModeRaw = String(strategyTuningOverrides.pullbackVolumeMode ?? process.env.QUANT_PULLBACK_VOLUME_MODE ?? "min").trim().toLowerCase();
  const rrModeRaw = String(strategyTuningOverrides.rangeReversionMode ?? process.env.QUANT_RANGE_REVERSION_MODE ?? "legacy").trim().toLowerCase();
  const rangeMakerEnv =
    String(process.env.QUANT_RANGE_MAKER_ENTRY_ENABLED ?? "false").trim().toLowerCase() === "true" &&
    String(process.env.EXCHANGE ?? "").trim().toLowerCase() === "binance";
  return {
    pullbackVolumeMode: (["min", "max", "off"].includes(pbModeRaw) ? pbModeRaw : "min") as QuantPullbackVolumeMode,
    pullbackMaxVolumeRatio: parseNum(strategyTuningOverrides.pullbackMaxVolumeRatio ?? process.env.QUANT_PULLBACK_MAX_VOLUME_RATIO, 0.9, 0.3, 2.0),
    rangeReversionMode: (["legacy", "rsi_extreme"].includes(rrModeRaw) ? rrModeRaw : "legacy") as QuantRangeReversionMode,
    rangeRsiOversold: parseNum(strategyTuningOverrides.rangeRsiOversold ?? process.env.QUANT_RANGE_RSI_OVERSOLD, 26, 10, 40),
    rangeRsi7Oversold: parseNum(strategyTuningOverrides.rangeRsi7Oversold ?? process.env.QUANT_RANGE_RSI7_OVERSOLD, 14, 0, 30),
    rangeStopCapPct: parseNum(strategyTuningOverrides.rangeStopCapPct ?? process.env.QUANT_RANGE_STOP_CAP_PCT, 1.5, 0.5, 2.5),
    rangeTargetAtr: parseNum(strategyTuningOverrides.rangeTargetAtr ?? process.env.QUANT_RANGE_TARGET_ATR, 2.6, 1.5, 3.5),
    rangeMaxAdx: parseNum(strategyTuningOverrides.rangeMaxAdx ?? process.env.QUANT_RANGE_MAX_ADX, 22, 5, 60),
    rangeMin2hReturnPct: parseNum(strategyTuningOverrides.rangeMin2hReturnPct ?? process.env.QUANT_RANGE_MIN_2H_RETURN_PCT, 1.5, 0, 10),
    rangeMakerEntryEnabled: strategyTuningOverrides.rangeMakerEntryEnabled ?? rangeMakerEnv,
  };
}
function computeWilderRsi14Pair(closes: number[], period = 14): { prevRsi: number; rsi: number } {
  if (closes.length < period + 2) return { prevRsi: 50, rsi: 50 };
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) avgGain += d;
    else avgLoss += -d;
  }
  avgGain /= period;
  avgLoss /= period;
  const toRsi = (g: number, l: number) => (l <= 0 ? 100 : 100 - 100 / (1 + g / l));
  let prevRsi = toRsi(avgGain, avgLoss);
  let rsi = prevRsi;
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + (d > 0 ? d : 0)) / period;
    avgLoss = (avgLoss * (period - 1) + (d < 0 ? -d : 0)) / period;
    prevRsi = rsi;
    rsi = toRsi(avgGain, avgLoss);
  }
  return { prevRsi, rsi };
}

function evaluateRulePair(symbol:string,raw:any[],trendRaw:any[],config:QuantConfig,now:number,ruleProfile:QuantRuleProfile,rules:QuantEntryRules,useLiveTuning=true):QuantEvaluation {
  const legacy = evaluateWithRules(symbol, raw, trendRaw, config, now, ruleProfile, rules, false, useLiveTuning);
  const mode = regimeMode();
  if(config.timeframe === '1m' || mode === 'legacy') return legacy;
  const v2 = evaluateWithRules(symbol, raw, trendRaw, config, now, ruleProfile, rules, true, useLiveTuning);
  for(const d of legacy.diagnostics) for(const check of d.checks) {
    const next=v2.diagnostics.find(x=>x.strategy===d.strategy)?.checks.find(x=>x.side===check.side);
    if(next) {check.failedV2=[...next.failed];next.failedLegacy=[...check.failed];next.failedV2=[...next.failed];}
  }
  legacy.calibration = {regimeV2:v2.regime,regimeSource:v2.features.hourlyAtrPct>0?'atr':'legacy_fallback',
    rangeCompressedV2:v2.features.rangeAtr<rules.breakoutRangeAtr,signalsV2:v2.signals};
  return mode === 'atr' ? {...v2,calibration:legacy.calibration} : legacy;
}

/** Research results carry a separate tag and cannot be passed as live QuantSignal values. */
export function evaluateResearchStrategies(symbol: string, raw: any[], trendRaw: any[], config: QuantConfig, now: number, rules: QuantEntryRules, frozenRegime?: "legacy") {
  if (frozenRegime !== undefined && frozenRegime !== "legacy") throw new Error("Unsupported frozen research regime");
  if (frozenRegime === "legacy") {
    const result = evaluateWithRules(symbol, raw, trendRaw, config, now, "standard", validateResearchRules(rules), false, false);
    return {...result, signals: result.signals.map(signal => ({...signal,ruleProfile:"research" as const}))};
  }
	const result = evaluateRulePair(symbol, raw, trendRaw, config, now, "standard", validateResearchRules(rules), false);
	return { ...result, signals: result.signals.map(signal => ({ ...signal, ruleProfile: "research" as const })) };
}

function evaluateWithRules(symbol: string, raw: any[], trendRaw: any[], config: QuantConfig, now: number, ruleProfile: QuantRuleProfile, rules: QuantEntryRules, atrMode=false, useLiveTuning=false): QuantEvaluation {
	if (config.timeframe === "1m") return evaluateMinuteScalp(symbol, raw, config, now, ruleProfile, rules);
	const duration = quantTimeframeMs(config.timeframe);
	const bars = closedRegimeCandles(raw, duration, now, quantExecutionHistoryBars(config.timeframe)),
		trend = closedRegimeCandles(trendRaw, 3600000, now);
	for (const r of [...bars, ...trend])
		if (
			Number(r.h) < Math.max(Number(r.o), Number(r.c)) ||
			Number(r.l) > Math.min(Number(r.o), Number(r.c)) ||
			Number(r.h) < Number(r.l)
		)
			throw new Error("K线高低价无效");
	const close = bars.map((r) => Number(r.c)),
		hourly = trend.map((r) => Number(r.c));
	const last = bars.at(-1)!,
		previous = bars.at(-2)!;
	const entry = close.at(-1)!;
	const fast = mean(hourly.slice(-20)),
		slow = mean(hourly.slice(-50));
	const separation = fast / slow - 1;
	const hourlyAtr = trend.length >= 15 ? mean(trend.slice(-14).map((r,i)=>Math.max(Number(r.h)-Number(r.l),
    Math.abs(Number(r.h)-Number(trend[trend.length-15+i].c)),Math.abs(Number(r.l)-Number(trend[trend.length-15+i].c))))) : 0;
  const separationAtr = hourlyAtr>0 ? Math.abs(fast-slow)/hourlyAtr : 0;
  const rangeV2 = hourlyAtr>0 ? separationAtr < regimeSeparationAtr() : Math.abs(separation)<0.003;
  const regime =
		(atrMode ? rangeV2 : Math.abs(separation) < 0.003)
			? "range"
			: separation > 0
				? "trend_up"
				: "trend_down";
	const history = bars.slice(-21, -1);
	const avg = mean(history.map((r) => Number(r.c)));
	const deviation = Math.sqrt(
		mean(history.map((r) => (Number(r.c) - avg) ** 2)),
	);
	const atr = mean(
		bars
			.slice(-14)
			.map((r, i) =>
				Math.max(
					Number(r.h) - Number(r.l),
					Math.abs(Number(r.h) - Number(bars[bars.length - 15 + i].c)),
					Math.abs(Number(r.l) - Number(bars[bars.length - 15 + i].c)),
				),
			),
	);
	const atrPct = atr / entry;
	const trueRanges = bars.slice(1).map((r, i) => Math.max(Number(r.h) - Number(r.l),
		Math.abs(Number(r.h) - Number(bars[i].c)), Math.abs(Number(r.l) - Number(bars[i].c))));
	const baselineRange = mean(trueRanges.slice(-VOLATILITY_REGIME.baselineBars));
	const atrExpansion = baselineRange > 0 ? atr / baselineRange : 1;
	const volatility = volatilityRegime(atrPct, atrExpansion);
	const volume = Number(last.v), avgVolume = mean(history.map((r) => Number(r.v)));
	const high = Math.max(...history.map((r) => Number(r.h))), low = Math.min(...history.map((r) => Number(r.l)));
	const hourlyAdx14 = computeWilderAdx14(trend, 14);
	const htfRange = computeHtfRangePosition(trend, 72);
	const executionEr20 = computeEfficiencyRatio(close, 20);
	const { prevRsi: prevRsi14, rsi: rsi14 } = computeWilderRsi14Pair(close, 14);
	const { prevRsi: prevRsi7, rsi: rsi7 } = computeWilderRsi14Pair(close, 7);
	const barsPer2h = Math.max(1, Math.round(7_200_000 / duration));
	const prev2hAnchorIdx = bars.length - 2 - barsPer2h;
	const prev2hAnchorClose = prev2hAnchorIdx >= 0 ? Number(bars[prev2hAnchorIdx].c) : 0;
	const prev2hReturnPct =
		prev2hAnchorClose > 0 ? ((Number(previous.c) - prev2hAnchorClose) / prev2hAnchorClose) * 100 : 0;
	const liveTuning = useLiveTuning ? readLiveStrategyTuning() : null;
	const features = {hourlyAtrPct:hourlyAtr/entry*100, separationAtr, rangeAtr:atr>0?(high-low)/atr:0, entry, hourlySma20:fast, hourlySma50:slow, hourlySeparationPct:separation*100,
		hourlySma20ChangePct:(fast/mean(hourly.slice(-21,-1))-1)*100,
		hourlyAdx14, htfRangePos:htfRange.rangePos, htfAboveSmaLong:htfRange.aboveSmaLong ? 1 : 0, executionEr20, rsi14, prevRsi14, rsi7, prevRsi7, prev2hReturnPct,
		executionMean20:avg, executionStd20:deviation, atr14:atr, atrPct:atrPct*100,
		executionLow:Number(last.l), executionHigh:Number(last.h), previousClose:Number(previous.c),
		previousHigh20:high, previousLow20:low, rangePct:(high-low)/entry*100,
		volume, averageVolume20:avgVolume, volumeRatio:avgVolume>0?volume/avgVolume:0,
		atrExpansion, riskScale:volatility.riskScale};
	const diagnostics: StrategyDiagnostic[] = STRATEGIES.map(strategy=>({strategy,enabled:config.strategies.includes(strategy),checks:[]}));
	const stop = (reason: string): QuantEvaluation => {
		for (const d of diagnostics) for (const side of ["long","short"] as const) d.checks.push({side,failed:[d.enabled?reason:"策略未启用"]});
		return {signals:[],regime,reason,diagnostics,features};
	};
	if (!(atrPct > 0 && atrPct < 0.03)) return stop(`ATR 价格波动 ${features.atrPct.toFixed(4)}%，要求大于 0 且小于 3%`);
	if (!(avgVolume > 0)) return stop("历史平均成交量为零，无法确认量能");
	const matches = (strategy: StrategyId, side: "long" | "short", conditions: Record<string, boolean>) => {
		const d = diagnostics.find(d=>d.strategy===strategy)!;
		const failed = !d.enabled ? ["策略未启用"] : Object.entries({
			"配置不允许该方向":config.direction==="both"||config.direction===side, ...conditions,
		}).filter(([,pass])=>!pass).map(([reason])=>reason);
		d.checks.push({side,failed});
		return failed.length===0;
	};
    const trendBreakoutStop = Math.max(0.002, Math.min(0.01, atrPct * STRATEGY_EXITS.trend_pullback.stopAtr));
    const trendBreakoutTarget = Math.min(
      0.03,
      trendBreakoutStop * (STRATEGY_EXITS.trend_pullback.targetAtr! / STRATEGY_EXITS.trend_pullback.stopAtr),
      Math.max(0.004, atrPct * STRATEGY_EXITS.trend_pullback.targetAtr!),
    );
    const costDiagnostics: QuantCostDiagnostics = {
      version:1, basis:'reference_price_estimate', atrPct:features.atrPct,
      trendBreakout:describeQuantEntryCost(config, trendBreakoutStop, trendBreakoutTarget),
      structurePassed:0, costRejected:0, admitted:0,
    };
	const signals: QuantSignal[] = [];
	const add = (
		strategy: Exclude<StrategyId, "minute_scalp">,
		side: "long" | "short",
		targetPct: number,
		reason: string,
		override?: { stopCap?: number; targetAtrRatio?: number; maxHoldingHours?: number },
	) => {
		if (
			!config.strategies.includes(strategy) ||
			(config.direction !== "both" && config.direction !== side)
		)
			return;
		const exit = STRATEGY_EXITS[strategy];
		const stopCap = override?.stopCap ?? 0.01;
		const stopPct = Math.max(0.002, Math.min(stopCap, atrPct * exit.stopAtr));
		const check = diagnostics.find(d=>d.strategy===strategy)!.checks.find(check=>check.side===side)!;
		if (stopPct < atrPct) {
			check.failed.push(`单根ATR波动 ${(atrPct * 100).toFixed(2)}% 超过硬止损上限 ${(stopPct * 100).toFixed(2)}%（止损不足1×ATR）`);
			return;
		}
		// Keep target proportional when stopPct hits its hard cap so high-ATR coins cannot inflate RR and crowd out cleaner majors.
		const targetAtrRatio = override?.targetAtrRatio ?? (exit.targetAtr !== null ? exit.targetAtr / exit.stopAtr : null);
		const proportionalTargetCap = targetAtrRatio !== null ? stopPct * targetAtrRatio : 0.03;
		targetPct = Math.min(targetPct, stopCap > 0.01 ? 0.035 : 0.03, proportionalTargetCap);
		const maxPriceRisk = stopCap > 0.01 ? stopCap : undefined;
		const entryCostMode =
			strategy === "range_reversion" && config.execution !== "paper" && liveTuning?.rangeMakerEntryEnabled
				? ("maker" as const)
				: undefined;
		let plan: ReturnType<typeof quantEntryPlan>;
        costDiagnostics.structurePassed++;
		try {
			plan = quantEntryPlan(
				{ side, entry, stopPct, targetPct, maxPriceRisk, ...(entryCostMode ? { entryCostMode } : {}) },
				config,
				entry,
			);
		} catch (error) {
            check.failed.push(String(error));
            if(error instanceof QuantEntryBlockedError) {
              costDiagnostics.costRejected++;
              check.entryCost={status:'blocked',reasonCode:error.reasonCode,evidence:error.evidence};
            }
			return;
		}
        costDiagnostics.admitted++;
        const diagnosticConfig = entryCostMode ? quantCostConfig(config, "maker") : config;
        check.entryCost={status:'passed',evidence:{...describeQuantEntryCost(diagnosticConfig,stopPct,targetPct),...(entryCostMode ? { entryExecution: "maker" } : {}),edgeBps:plan.edgeBps,rewardRisk:plan.rewardRisk}};
		const signal: QuantSignal = {
			strategy,
      volatility: {protocol:1,period:14,timeframe:config.timeframe,barClose:Math.floor(now/duration)*duration,atrPrice:atr,atrPriceFraction:atrPct},
			version: 2,
			ruleProfile,
			symbol,
			side,
			barClose: Math.floor(now / duration) * duration,
			expiresAt: Math.floor(now / duration) * duration + duration,
			entry,
			stopPct,
			targetPct,
			maxHoldingHours: override?.maxHoldingHours ?? exit.maxHoldingHours,
			...(maxPriceRisk ? { maxPriceRisk } : {}),
			...(entryCostMode ? { entryCostMode } : {}),
			regime,
			edgeBps: plan.edgeBps,
			reason,
			...volatility,
		};
		signals.push(signal);
	};
	const hourlyLast = hourly.at(-1)!;
	const pbVolMode = liveTuning?.pullbackVolumeMode ?? "min";
	const pbVolCheck: Record<string, boolean> =
		pbVolMode === "off"
			? {}
			: pbVolMode === "max"
				? { "回踩未缩量": volume <= avgVolume * (liveTuning?.pullbackMaxVolumeRatio ?? 0.9) }
				: { "回踩量能未达门槛": volume >= avgVolume * rules.pullbackVolume };
	// The diagnostic predicates are the execution predicates, not a second implementation.
	if (matches("trend_pullback", "long", {
		"小时环境不是上升趋势":regime==="trend_up", ...trendPullbackPriceChecks("long", features),
		"小时均线已拐头向下":features.hourlySma20ChangePct>=0 && hourlyLast>=fast,
		...pbVolCheck,
	})) add("trend_pullback","long",Math.max(0.004,atrPct*STRATEGY_EXITS.trend_pullback.targetAtr!),pbVolMode==="max"?"1h 上升趋势，缩量回踩均线后收盘收复":"1h 上升趋势，回踩均线后收盘收复");
	if (matches("trend_pullback", "short", {
		"小时环境不是下降趋势":regime==="trend_down", ...trendPullbackPriceChecks("short", features),
		"小时均线已拐头向上":features.hourlySma20ChangePct<=0 && hourlyLast<=fast,
		...pbVolCheck,
	})) add("trend_pullback","short",Math.max(0.004,atrPct*STRATEGY_EXITS.trend_pullback.targetAtr!),pbVolMode==="max"?"1h 下降趋势，缩量反弹均线后收盘回落":"1h 下降趋势，反弹均线后收盘回落");
	if (liveTuning?.rangeReversionMode === "rsi_extreme") {
		const oversold = liveTuning.rangeRsiOversold;
		const overbought = 100 - oversold;
		const rsi7Oversold = liveTuning.rangeRsi7Oversold;
		const rsi7Overbought = 100 - rsi7Oversold;
		const min2hRet = liveTuning.rangeMin2hReturnPct;
		const scalpFloorPriceCap = 0.03 / Math.max(1, config.leverage);
		const rangeStopCap = Math.max(0.01, Math.min(0.015, liveTuning.rangeStopCapPct / 100, scalpFloorPriceCap));
		const rangeTargetAtr = liveTuning.rangeTargetAtr;
		const rangeTargetRatio = rangeTargetAtr / STRATEGY_EXITS.range_reversion.stopAtr;
		const rangeOverride = { stopCap: rangeStopCap, targetAtrRatio: rangeTargetRatio, maxHoldingHours: 2 };
		const longSlowHit = prevRsi14 <= oversold;
		const longFastHit = rsi7Oversold > 0 && prevRsi7 <= rsi7Oversold;
		const longRsiTurnUp = longSlowHit && longFastHit
			? (rsi14 > prevRsi14 || rsi7 > prevRsi7)
			: longSlowHit
				? rsi14 > prevRsi14
				: longFastHit
					? rsi7 > prevRsi7
					: rsi14 > prevRsi14;
		const longTag = longSlowHit
			? `RSI14(${prevRsi14.toFixed(1)}->${rsi14.toFixed(1)})`
			: `RSI7(${prevRsi7.toFixed(1)}->${rsi7.toFixed(1)})`;
		if (matches("range_reversion", "long", {
			"小时 ADX 高于震荡上限": hourlyAdx14 > 0 && hourlyAdx14 <= liveTuning.rangeMaxAdx,
			"前一根 RSI 未达超卖极值": longSlowHit || longFastHit,
			...(min2hRet > 0 ? { "2小时跌幅未达急跌过冲门槛": prev2hReturnPct <= -min2hRet } : {}),
			"RSI 尚未拐头向上": longRsiTurnUp,
			"收盘未高于前一根": entry > Number(previous.c),
		})) add("range_reversion", "long", Math.max(0.004, atrPct * rangeTargetAtr), `低 ADX(${hourlyAdx14.toFixed(1)}) 震荡态 2h(${prev2hReturnPct.toFixed(2)}%) ${longTag} 超卖拐头反弹`, rangeOverride);
		const shortSlowHit = prevRsi14 >= overbought;
		const shortFastHit = rsi7Oversold > 0 && prevRsi7 >= rsi7Overbought;
		const shortRsiTurnDown = shortSlowHit && shortFastHit
			? (rsi14 < prevRsi14 || rsi7 < prevRsi7)
			: shortSlowHit
				? rsi14 < prevRsi14
				: shortFastHit
					? rsi7 < prevRsi7
					: rsi14 < prevRsi14;
		const shortTag = shortSlowHit
			? `RSI14(${prevRsi14.toFixed(1)}->${rsi14.toFixed(1)})`
			: `RSI7(${prevRsi7.toFixed(1)}->${rsi7.toFixed(1)})`;
		if (matches("range_reversion", "short", {
			"小时 ADX 高于震荡上限": hourlyAdx14 > 0 && hourlyAdx14 <= liveTuning.rangeMaxAdx,
			"前一根 RSI 未达超买极值": shortSlowHit || shortFastHit,
			...(min2hRet > 0 ? { "2小时涨幅未达急拉过冲门槛": prev2hReturnPct >= min2hRet } : {}),
			"RSI 尚未拐头向下": shortRsiTurnDown,
			"收盘未低于前一根": entry < Number(previous.c),
		})) add("range_reversion", "short", Math.max(0.004, atrPct * rangeTargetAtr), `低 ADX(${hourlyAdx14.toFixed(1)}) 震荡态 2h(+${prev2hReturnPct.toFixed(2)}%) ${shortTag} 超买拐头回落`, rangeOverride);
	} else {
		if (matches("range_reversion", "long", {
			"小时环境不是震荡":regime==="range", "历史价格离散度为零":deviation>0,
			...rangeReversionPriceChecks("long", features, rules.reversionDeviation),
		})) add("range_reversion","long",(avg-entry)/entry,"区间下沿出现收盘反转，目标为历史均值");
		if (matches("range_reversion", "short", {
			"小时环境不是震荡":regime==="range", "历史价格离散度为零":deviation>0,
			...rangeReversionPriceChecks("short", features, rules.reversionDeviation),
		})) add("range_reversion","short",(entry-avg)/entry,"区间上沿出现收盘反转，目标为历史均值");
	}
	for (const side of ["long","short"] as const) {
		const breakoutExtension = side === "long" ? entry - high : low - entry;
		const breakoutBody = side === "long" ? entry - Number(last.o) : Number(last.o) - entry;
		if (matches("volatility_breakout",side,{
			"突破量能未达门槛":volume>=avgVolume*rules.breakoutVolume,
			"历史区间未收敛":atrMode ? atr>0 && (high-low)/atr<rules.breakoutRangeAtr : (high-low)/entry<rules.breakoutRange,
			"收盘未突破历史区间":side==="long"?entry>high:entry<low,
			"突破已远离区间边界":atr>0 && breakoutExtension<=atr*0.8,
			"突破K线拉升过长":atr>0 && breakoutBody<=atr*1.6,
			"小时价格偏离均线过远":side==="long"?hourlyLast<=fast*1.035:hourlyLast>=fast*0.965,
			"突破方向与小时趋势冲突":config.selection==="manual"||regime!==(side==="long"?"trend_down":"trend_up"),
		})) add("volatility_breakout",side,Math.max(0.004,atrPct*STRATEGY_EXITS.volatility_breakout.targetAtr!),side==="long"?"放量收盘突破此前20根K线高点":"放量收盘突破此前20根K线低点");
	}
	return {
		signals,
		regime, diagnostics, features, costDiagnostics,
		reason: signals.length
			? "策略信号成立"
            : quantRejectionReason(diagnostics, costDiagnostics),
	};
}
