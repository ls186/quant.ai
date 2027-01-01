import { quantEnvironment } from "../quant/environment";
import { isTokenizedStockModuleEnabled } from "../config/tokenizedStockModule";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";

export type TokenizedStockContractExecutionMode = "dry_run" | "testnet" | "live";
export type UsEquityDecisionMode = "quant_ai" | "quant_only" | "ai_only";
export type UsEquityQuantStrategyId =
	| "trend_pullback"
	| "volatility_breakout"
	| "midterm_4h_trend"
	| "orb_30m_regular"
	| "ibs_rsi2_daily"
	| "xsec_momentum"
	| "crypto_proxy_zscore";
export type UsEquityWeekendGuardMode = "allow" | "block_new" | "close_before_weekend";
export type UsEquityPreMarketGateMode = "off" | "balanced" | "strict";

export const US_EQUITY_QUANT_STRATEGIES: readonly UsEquityQuantStrategyId[] = [
	"trend_pullback",
	"volatility_breakout",
	"midterm_4h_trend",
	"orb_30m_regular",
	"ibs_rsi2_daily",
	"xsec_momentum",
	"crypto_proxy_zscore",
] as const;

export const US_EQUITY_THREE_ENGINE_STRATEGIES: readonly UsEquityQuantStrategyId[] = [
	"xsec_momentum",
	"ibs_rsi2_daily",
	"crypto_proxy_zscore",
] as const;

export function isUsEquityThreeEngineStrategy(strategy?: string | null): boolean {
	const raw = String(strategy || "").trim().toLowerCase();
	if (!raw) return false;
	return US_EQUITY_THREE_ENGINE_STRATEGIES.some((id) => raw === id || raw.includes(id));
}

/**
 * 统一三引擎（实盘规划 / 下单风控 / 组合回测）的单标与总保证金占比上限，消除三处脱节。
 */
export function resolveThreeEngineMarginCaps(input: {
	strategy?: string | null;
	maxSymbolMarginPct: number;
	maxTotalMarginPct: number;
	sessionSizeMultiplier?: number;
}): { symbolMarginPct: number; totalMarginPct: number } {
	const raw = String(input.strategy || "").trim().toLowerCase();
	const mult =
		input.sessionSizeMultiplier !== undefined && Number.isFinite(input.sessionSizeMultiplier)
			? Math.max(0.1, input.sessionSizeMultiplier)
			: 1;
	const baseSymbolLimit = input.maxSymbolMarginPct * mult;
	if (raw.includes("xsec_momentum")) {
		return {
			symbolMarginPct: Math.max(baseSymbolLimit, 0.3),
			totalMarginPct: Math.max(input.maxTotalMarginPct, 0.7),
		};
	}
	if (raw.includes("ibs_rsi2_daily")) {
		return {
			symbolMarginPct: Math.max(baseSymbolLimit, 0.2),
			totalMarginPct: Math.max(input.maxTotalMarginPct, 0.45),
		};
	}
	if (raw.includes("crypto_proxy_zscore")) {
		return {
			symbolMarginPct: Math.max(baseSymbolLimit, 0.15),
			totalMarginPct: Math.max(input.maxTotalMarginPct, 0.45),
		};
	}
	return {
		symbolMarginPct: baseSymbolLimit,
		totalMarginPct: input.maxTotalMarginPct,
	};
}

export const DEFAULT_US_EQUITY_ENABLED_STRATEGIES: readonly UsEquityQuantStrategyId[] = [
	"xsec_momentum",
	"ibs_rsi2_daily",
	"crypto_proxy_zscore",
] as const;

export const US_EQUITY_SECTOR_MAP: Record<string, { id: string; label: string }> = {
	NVDA: { id: "semiconductors", label: "半导体" },
	AMD: { id: "semiconductors", label: "半导体" },
	MU: { id: "semiconductors", label: "半导体" },
	INTC: { id: "semiconductors", label: "半导体" },
	SOXL: { id: "semiconductors", label: "半导体" },
	SOXS: { id: "semiconductors", label: "半导体" },
	TSM: { id: "semiconductors", label: "半导体" },
	AVGO: { id: "semiconductors", label: "半导体" },
	ARM: { id: "semiconductors", label: "半导体" },
	COIN: { id: "crypto_proxies", label: "加密概念" },
	MSTR: { id: "crypto_proxies", label: "加密概念" },
	HOOD: { id: "crypto_proxies", label: "加密概念" },
	CRCL: { id: "crypto_proxies", label: "加密概念" },
	RIOT: { id: "crypto_proxies", label: "加密概念" },
	MARA: { id: "crypto_proxies", label: "加密概念" },
	IBIT: { id: "crypto_proxies", label: "加密概念" },
	AAPL: { id: "mega_tech", label: "科技龙头" },
	MSFT: { id: "mega_tech", label: "科技龙头" },
	AMZN: { id: "mega_tech", label: "科技龙头" },
	META: { id: "mega_tech", label: "科技龙头" },
	GOOGL: { id: "mega_tech", label: "科技龙头" },
	GOOG: { id: "mega_tech", label: "科技龙头" },
	TSLA: { id: "mega_tech", label: "科技龙头" },
	NFLX: { id: "mega_tech", label: "科技龙头" },
	PLTR: { id: "mega_tech", label: "科技龙头" },
	SPY: { id: "broad_etf", label: "宽基ETF" },
	QQQ: { id: "broad_etf", label: "宽基ETF" },
	IWM: { id: "broad_etf", label: "宽基ETF" },
	DIA: { id: "broad_etf", label: "宽基ETF" },
	EWJ: { id: "broad_etf", label: "宽基ETF" },
	KORU: { id: "broad_etf", label: "宽基ETF" },
};

export function getUsEquitySector(symbolOrContract: string): { id: string; label: string } {
	const base = normalizeTokenizedStockContract(symbolOrContract).baseSymbol;
	return US_EQUITY_SECTOR_MAP[base] || { id: `single_${base || "other"}`, label: "个股" };
}

export interface TokenizedStockContractRef {
	symbol: string;
	contract: string;
	baseSymbol: string;
	quoteAsset: "USDT";
}

export interface TokenizedStockContractSettings {
	enabled: boolean;
	watchlist: TokenizedStockContractRef[];
	pendingEquitySymbols?: string[];
	isolatedEquityCount?: number;
	executionMode: TokenizedStockContractExecutionMode;
	budgetUsdt: number;
	maxLeverage: number;
	maxSymbolMarginPct: number;
	maxTotalMarginPct: number;
	liveEnabled: boolean;
	riskPercent: number;
	stopAtrMult: number;
	takeProfitRMultiple: number;
	maxHoldingHours: number;
	maxConcurrentPositions: number;
	decisionMode: UsEquityDecisionMode;
	enabledStrategies: UsEquityQuantStrategyId[];
	weekendGuardMode: UsEquityWeekendGuardMode;
	maxSectorPositions: number;
	allowOvernightEntries: boolean;
	breakevenRMultiple: number;
	restingLimitEnabled: boolean;
	restingMaxConcurrent: number;
	restingMaxTtlMinutes: number;
	restingMaxDistancePct: number;
	preMarketGateMode: UsEquityPreMarketGateMode;
	preMarketAiAdvisorEnabled: boolean;
}

export interface TokenizedStockContractConfigPayload {
	enabled: boolean;
	watchlist: string;
	executionMode: TokenizedStockContractExecutionMode;
	budgetUsdt: number;
	maxLeverage: number;
	maxSymbolMarginPct: number;
	maxTotalMarginPct: number;
	liveEnabled: boolean;
	riskPercent?: number;
	stopAtrMult?: number;
	takeProfitRMultiple?: number;
	maxHoldingHours?: number;
	maxConcurrentPositions?: number;
	decisionMode?: UsEquityDecisionMode;
	enabledStrategies?: UsEquityQuantStrategyId[];
	weekendGuardMode?: UsEquityWeekendGuardMode;
	maxSectorPositions?: number;
	allowOvernightEntries?: boolean;
	breakevenRMultiple?: number;
	restingLimitEnabled?: boolean;
	restingMaxConcurrent?: number;
	restingMaxTtlMinutes?: number;
	restingMaxDistancePct?: number;
	preMarketGateMode?: UsEquityPreMarketGateMode;
	preMarketAiAdvisorEnabled?: boolean;
}

export const TOKENIZED_STOCK_LIVE_EXECUTION_PHRASE = "确认启用美股永续正式盘实盘执行";

export function isTokenizedStockLiveExecutionAllowed(): boolean {
	return process.env.TOKENIZED_STOCK_ALLOW_LIVE_EXECUTION?.trim().toLowerCase() === "true";
}

export const TOKENIZED_STOCK_CONTRACT_RUNTIME_KEYS = [
	"TOKENIZED_STOCK_CONTRACT_ENABLED",
	"TOKENIZED_STOCK_CONTRACT_WATCHLIST",
	"TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE",
	"TOKENIZED_STOCK_CONTRACT_BUDGET_USDT",
	"TOKENIZED_STOCK_CONTRACT_MAX_LEVERAGE",
	"TOKENIZED_STOCK_CONTRACT_MAX_SYMBOL_MARGIN_PCT",
	"TOKENIZED_STOCK_CONTRACT_MAX_TOTAL_MARGIN_PCT",
	"TOKENIZED_STOCK_CONTRACT_LIVE_ENABLED",
	"TOKENIZED_STOCK_CONTRACT_RISK_PERCENT",
	"TOKENIZED_STOCK_CONTRACT_STOP_ATR_MULT",
	"TOKENIZED_STOCK_CONTRACT_TP_R_MULTIPLE",
	"TOKENIZED_STOCK_CONTRACT_MAX_HOLDING_HOURS",
	"TOKENIZED_STOCK_CONTRACT_MAX_CONCURRENT_POSITIONS",
	"TOKENIZED_STOCK_CONTRACT_DECISION_MODE",
	"TOKENIZED_STOCK_CONTRACT_ENABLED_STRATEGIES",
	"TOKENIZED_STOCK_CONTRACT_WEEKEND_GUARD",
	"TOKENIZED_STOCK_CONTRACT_MAX_SECTOR_POSITIONS",
	"TOKENIZED_STOCK_CONTRACT_ALLOW_OVERNIGHT_ENTRIES",
	"TOKENIZED_STOCK_CONTRACT_BREAKEVEN_R_MULTIPLE",
	"TOKENIZED_STOCK_CONTRACT_RESTING_LIMIT_ENABLED",
	"TOKENIZED_STOCK_CONTRACT_RESTING_MAX_CONCURRENT",
	"TOKENIZED_STOCK_CONTRACT_RESTING_MAX_TTL_MINUTES",
	"TOKENIZED_STOCK_CONTRACT_RESTING_MAX_DISTANCE_PCT",
	"TOKENIZED_STOCK_CONTRACT_PREMARKET_GATE_MODE",
	"TOKENIZED_STOCK_CONTRACT_PREMARKET_AI_ADVISOR",
] as const;

const DEFAULT_MAX_LEVERAGE = 2;
const DEFAULT_MAX_SYMBOL_MARGIN_PCT = 0.08;
const DEFAULT_MAX_TOTAL_MARGIN_PCT = 0.2;
const DEFAULT_RISK_PERCENT = 0.5;
const DEFAULT_STOP_ATR_MULT = 2.0;
const DEFAULT_TP_R_MULTIPLE = 2.5;
const DEFAULT_MAX_HOLDING_HOURS = 72;
export const DEFAULT_MAX_CONCURRENT_POSITIONS = 2;
const DEFAULT_DECISION_MODE: UsEquityDecisionMode = "quant_ai";
const DEFAULT_WEEKEND_GUARD: UsEquityWeekendGuardMode = "block_new";
const DEFAULT_MAX_SECTOR_POSITIONS = 1;
const DEFAULT_BREAKEVEN_R_MULTIPLE = 1.2;
const DEFAULT_RESTING_LIMIT_ENABLED = true;
export const DEFAULT_RESTING_MAX_CONCURRENT = 2;
const DEFAULT_RESTING_MAX_TTL_MINUTES = 120;
const DEFAULT_RESTING_MAX_DISTANCE_PCT = 3.0;
const DEFAULT_PREMARKET_GATE_MODE: UsEquityPreMarketGateMode = "balanced";
const DEFAULT_PREMARKET_AI_ADVISOR_ENABLED = true;
const DEFAULT_TOKENIZED_STOCK_CONTRACT_BASES = [
	// Binance US Equity USDT Perpetuals (TRADIFI_PERPETUAL / EQUITY)
	"NVDA",
	"TSLA",
	"SPY",
	"QQQ",
	"AAPL",
	"MSFT",
	"AMZN",
	"META",
	"GOOGL",
	"AMD",
	"COIN",
	"MSTR",
	"PLTR",
	"HOOD",
	"INTC",
	"SOXL",
	"MU",
	// Legacy xStocks / Gate / OKX aliases
	"SPAX",
	"NVDX",
	"TSLX",
	"MSTRX",
	"QQQX",
	"APPLX",
];
// Replace the previous revision in full so delistings do not survive a refresh.
let dynamicEquityBaseSymbols: { identity: string; ts: number; bases: Set<string> } | undefined;

export function registerDynamicTokenizedStockBaseSymbols(bases: Iterable<string>): void {
	dynamicEquityBaseSymbols = {
		identity: quantEnvironment().id,
		ts: Date.now(),
		bases: new Set(Array.from(bases, raw => normalizeTokenizedStockContract(raw).baseSymbol).filter(Boolean)),
	};
}

function parseBoolean(value: unknown, fallback = false): boolean {
	const text = String(value ?? "")
		.trim()
		.toLowerCase();
	if (["1", "true", "yes", "on", "enabled"].includes(text)) return true;
	if (["0", "false", "no", "off", "disabled"].includes(text)) return false;
	return fallback;
}

function parseExecutionMode(value: unknown): TokenizedStockContractExecutionMode {
	const text = String(value ?? "")
		.trim()
		.toLowerCase();
	if (text === "live") return "live";
	if (text === "testnet") return "testnet";
	return "dry_run";
}

function parseDecisionMode(value: unknown): UsEquityDecisionMode {
	const text = String(value ?? "")
		.trim()
		.toLowerCase();
	if (text === "quant_only") return "quant_only";
	if (text === "ai_only") return "ai_only";
	return DEFAULT_DECISION_MODE;
}

function parseWeekendGuardMode(value: unknown): UsEquityWeekendGuardMode {
	const text = String(value ?? "")
		.trim()
		.toLowerCase();
	if (text === "allow") return "allow";
	if (text === "close_before_weekend") return "close_before_weekend";
	return DEFAULT_WEEKEND_GUARD;
}

export function parsePreMarketGateMode(value: unknown): UsEquityPreMarketGateMode {
	const text = String(value ?? "")
		.trim()
		.toLowerCase();
	if (text === "off" || text === "false" || text === "none" || text === "disabled") return "off";
	if (text === "strict" || text === "defensive" || text === "conservative") return "strict";
	if (text === "balanced" || text === "true" || text === "on" || text === "enabled") return "balanced";
	return DEFAULT_PREMARKET_GATE_MODE;
}

export function parseEnabledQuantStrategies(value: unknown): UsEquityQuantStrategyId[] {
	const rawList = Array.isArray(value)
		? value.map((v) => String(v || "").trim().toLowerCase())
		: String(value ?? "")
				.split(/[,\s]+/)
				.map((v) => v.trim().toLowerCase());
	const valid = rawList.filter((v): v is UsEquityQuantStrategyId =>
		(US_EQUITY_QUANT_STRATEGIES as readonly string[]).includes(v),
	);
	const deduped = Array.from(new Set(valid));
	return deduped.length > 0 ? deduped : [...DEFAULT_US_EQUITY_ENABLED_STRATEGIES];
}

export function normalizeTokenizedStockContract(
	input: string,
): TokenizedStockContractRef {
	const raw = String(input || "")
		.trim()
		.toUpperCase()
		.replace(/-USDT-SWAP$/i, "USDT")
		.replace(/[-_]?PERP$/i, "")
		.replace(/[^A-Z0-9]/g, "");
	const baseSymbol = raw.replace(/USDT$/i, "");
	if (!baseSymbol) {
		return { symbol: "", contract: "", baseSymbol: "", quoteAsset: "USDT" };
	}
	return {
		symbol: `${baseSymbol}USDT`,
		contract: `${baseSymbol}_USDT`,
		baseSymbol,
		quoteAsset: "USDT",
	};
}

/** 持仓和活动开仓挂单按同一份合约名额计算，保证金仍逐笔累计。 */
export function occupiedEquityContracts(...groups: ReadonlyArray<ReadonlyArray<{contract: string}>>) {
	const contracts = new Set<string>();
	for (const group of groups) {
		for (const row of group) contracts.add(normalizeTokenizedStockContract(row.contract).contract);
	}
	return contracts;
}

export function parseTokenizedStockContractWatchlist(
	value: string,
): TokenizedStockContractRef[] {
	const seen = new Set<string>();
	const out: TokenizedStockContractRef[] = [];
	for (const item of String(value || "").split(/[,\s]+/)) {
		const normalized = normalizeTokenizedStockContract(item);
		if (!normalized.contract || seen.has(normalized.contract)) continue;
		seen.add(normalized.contract);
		out.push(normalized);
	}
	return out;
}

// Cache only the static union. Exchange metadata must still expire independently.
let staticBases: { symbols: string; watchlist: string; bases: ReadonlySet<string> } | undefined;

function configuredStockBases(): ReadonlySet<string> {
	const symbols = process.env.TOKENIZED_STOCK_CONTRACT_BASE_SYMBOLS || "";
	const watchlist = process.env.TOKENIZED_STOCK_CONTRACT_WATCHLIST || "";
	if (staticBases?.symbols === symbols && staticBases.watchlist === watchlist) {
		return staticBases.bases;
	}
	const bases = new Set(
		[symbols, watchlist, ...DEFAULT_TOKENIZED_STOCK_CONTRACT_BASES]
			.join(",")
			.split(/[,\s]+/)
			.map((item) => normalizeTokenizedStockContract(item).baseSymbol)
			.filter(Boolean),
	);
	staticBases = { symbols, watchlist, bases };
	return bases;
}

export function isTokenizedStockContractBaseSymbol(input: string): boolean {
	const base = normalizeTokenizedStockContract(input).baseSymbol;
	if (!base) return false;
	if (configuredStockBases().has(base)) return true;
	const current = dynamicEquityBaseSymbols;
	if (!current?.bases.has(base) || current.identity !== quantEnvironment().id) return false;
	const age = Date.now() - current.ts;
	return age >= 0 && age < 60_000;
}

export function isTokenizedStockContractSymbol(input: string): boolean {
	const normalized = normalizeTokenizedStockContract(input);
	return (
		!!normalized.baseSymbol &&
		isTokenizedStockContractBaseSymbol(normalized.baseSymbol)
	);
}

function formatWatchlist(value: unknown): string {
	return parseTokenizedStockContractWatchlist(String(value || ""))
		.map((item) => item.symbol)
		.join(",");
}

function finiteNumber(value: unknown, fallback: number): number {
	if (value === undefined || value === null || typeof value === "boolean") return fallback;
	if (typeof value === "string" && value.trim() === "") return fallback;
	const num = Number(value);
	return Number.isFinite(num) ? num : fallback;
}

export function normalizeTokenizedStockContractConfigPayload(
	input: Record<string, unknown>,
): TokenizedStockContractConfigPayload {
	return {
		enabled: parseBoolean(input.enabled, false),
		watchlist: formatWatchlist(input.watchlist),
		executionMode: parseExecutionMode(input.executionMode),
		budgetUsdt: Math.max(0, finiteNumber(input.budgetUsdt, 0)),
		maxLeverage: Math.max(1, Math.min(10, finiteNumber(input.maxLeverage, DEFAULT_MAX_LEVERAGE))),
		maxSymbolMarginPct: Math.max(0, Math.min(1, finiteNumber(input.maxSymbolMarginPct, DEFAULT_MAX_SYMBOL_MARGIN_PCT))),
		maxTotalMarginPct: Math.max(0, Math.min(1, finiteNumber(input.maxTotalMarginPct, DEFAULT_MAX_TOTAL_MARGIN_PCT))),
		liveEnabled: parseBoolean(input.liveEnabled, false),
		riskPercent: Math.max(0.1, Math.min(2.0, finiteNumber(input.riskPercent, DEFAULT_RISK_PERCENT))),
		stopAtrMult: Math.max(1.0, Math.min(5.0, finiteNumber(input.stopAtrMult, DEFAULT_STOP_ATR_MULT))),
		takeProfitRMultiple: Math.max(1.0, Math.min(6.0, finiteNumber(input.takeProfitRMultiple, DEFAULT_TP_R_MULTIPLE))),
		maxHoldingHours: Math.max(4, Math.min(480, Math.round(finiteNumber(input.maxHoldingHours, DEFAULT_MAX_HOLDING_HOURS)))),
		maxConcurrentPositions: Math.max(1, Math.min(10, Math.round(finiteNumber(input.maxConcurrentPositions, DEFAULT_MAX_CONCURRENT_POSITIONS)))),
		decisionMode: parseDecisionMode(input.decisionMode),
		enabledStrategies: parseEnabledQuantStrategies(input.enabledStrategies),
		weekendGuardMode: parseWeekendGuardMode(input.weekendGuardMode),
		maxSectorPositions: Math.max(1, Math.min(6, Math.round(finiteNumber(input.maxSectorPositions, DEFAULT_MAX_SECTOR_POSITIONS)))),
		allowOvernightEntries: parseBoolean(input.allowOvernightEntries, false),
		breakevenRMultiple: Math.max(0, Math.min(5.0, finiteNumber(input.breakevenRMultiple, DEFAULT_BREAKEVEN_R_MULTIPLE))),
		restingLimitEnabled: parseBoolean(input.restingLimitEnabled, DEFAULT_RESTING_LIMIT_ENABLED),
		restingMaxConcurrent: Math.max(1, Math.min(8, Math.round(finiteNumber(input.restingMaxConcurrent, DEFAULT_RESTING_MAX_CONCURRENT)))),
		restingMaxTtlMinutes: Math.max(10, Math.min(720, Math.round(finiteNumber(input.restingMaxTtlMinutes, DEFAULT_RESTING_MAX_TTL_MINUTES)))),
		restingMaxDistancePct: Math.max(0.3, Math.min(5.0, finiteNumber(input.restingMaxDistancePct, DEFAULT_RESTING_MAX_DISTANCE_PCT))),
		preMarketGateMode: parsePreMarketGateMode(input.preMarketGateMode),
		preMarketAiAdvisorEnabled: parseBoolean(input.preMarketAiAdvisorEnabled, DEFAULT_PREMARKET_AI_ADVISOR_ENABLED),
	};
}

export function settingsToTokenizedStockContractConfigPayload(
	settings: TokenizedStockContractSettings,
): TokenizedStockContractConfigPayload {
	return {
		enabled: settings.enabled,
		watchlist: settings.watchlist.map((item) => item.symbol).join(","),
		executionMode: settings.executionMode,
		budgetUsdt: settings.budgetUsdt,
		maxLeverage: settings.maxLeverage,
		maxSymbolMarginPct: settings.maxSymbolMarginPct,
		maxTotalMarginPct: settings.maxTotalMarginPct,
		liveEnabled: settings.liveEnabled,
		riskPercent: settings.riskPercent,
		stopAtrMult: settings.stopAtrMult,
		takeProfitRMultiple: settings.takeProfitRMultiple,
		maxHoldingHours: settings.maxHoldingHours,
		maxConcurrentPositions: settings.maxConcurrentPositions,
		decisionMode: settings.decisionMode,
		enabledStrategies: settings.enabledStrategies,
		weekendGuardMode: settings.weekendGuardMode,
		maxSectorPositions: settings.maxSectorPositions,
		allowOvernightEntries: settings.allowOvernightEntries,
		breakevenRMultiple: settings.breakevenRMultiple,
		restingLimitEnabled: settings.restingLimitEnabled,
		restingMaxConcurrent: settings.restingMaxConcurrent,
		restingMaxTtlMinutes: settings.restingMaxTtlMinutes,
		restingMaxDistancePct: settings.restingMaxDistancePct,
		preMarketGateMode: settings.preMarketGateMode,
		preMarketAiAdvisorEnabled: settings.preMarketAiAdvisorEnabled,
	};
}

function parseEnvFloat(raw: string | undefined, fallback: number): number {
	if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
	const parsed = Number.parseFloat(String(raw));
	return Number.isFinite(parsed) ? parsed : fallback;
}

export async function getTokenizedStockContractSettings(): Promise<TokenizedStockContractSettings> {
	const enabled = isTokenizedStockModuleEnabled() && parseBoolean(
		await getRuntimeString(
			"TOKENIZED_STOCK_CONTRACT_ENABLED",
			process.env.TOKENIZED_STOCK_CONTRACT_ENABLED || "false",
		),
		false,
	);
	const executionMode = parseExecutionMode(
		await getRuntimeString(
			"TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE",
			process.env.TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE || "dry_run",
		),
	);
	const {readPolicy} = await import("../system/instrumentPolicy");
	const policy = await readPolicy("tokenized_equity_derivative", executionMode);
	const liveEnabled = parseBoolean(
		await getRuntimeString(
			"TOKENIZED_STOCK_CONTRACT_LIVE_ENABLED",
			process.env.TOKENIZED_STOCK_CONTRACT_LIVE_ENABLED || "false",
		),
		false,
	);
	return {
		enabled,
		// The policy read includes the current legacy CSV before first migration.
		watchlist: policy.allowedSymbols.map(base => normalizeTokenizedStockContract(base + "_USDT")),
		pendingEquitySymbols: policy.pendingEquitySymbols ?? [],
		isolatedEquityCount: policy.isolatedEquityEntries?.length ?? 0,
		executionMode,
		budgetUsdt: Math.max(
			0,
			await getRuntimeNumber(
				"TOKENIZED_STOCK_CONTRACT_BUDGET_USDT",
				parseEnvFloat(process.env.TOKENIZED_STOCK_CONTRACT_BUDGET_USDT, 0),
			),
		),
		maxLeverage: Math.max(
			1,
			Math.min(
				10,
				await getRuntimeNumber(
					"TOKENIZED_STOCK_CONTRACT_MAX_LEVERAGE",
					parseEnvFloat(process.env.TOKENIZED_STOCK_CONTRACT_MAX_LEVERAGE, DEFAULT_MAX_LEVERAGE),
				),
			),
		),
		maxSymbolMarginPct: Math.max(
			0,
			await getRuntimeNumber(
				"TOKENIZED_STOCK_CONTRACT_MAX_SYMBOL_MARGIN_PCT",
				parseEnvFloat(process.env.TOKENIZED_STOCK_CONTRACT_MAX_SYMBOL_MARGIN_PCT, DEFAULT_MAX_SYMBOL_MARGIN_PCT),
			),
		),
		maxTotalMarginPct: Math.max(
			0,
			await getRuntimeNumber(
				"TOKENIZED_STOCK_CONTRACT_MAX_TOTAL_MARGIN_PCT",
				parseEnvFloat(process.env.TOKENIZED_STOCK_CONTRACT_MAX_TOTAL_MARGIN_PCT, DEFAULT_MAX_TOTAL_MARGIN_PCT),
			),
		),
		liveEnabled,
		riskPercent: Math.max(
			0.1,
			Math.min(
				2.0,
				await getRuntimeNumber(
					"TOKENIZED_STOCK_CONTRACT_RISK_PERCENT",
					parseEnvFloat(process.env.TOKENIZED_STOCK_CONTRACT_RISK_PERCENT, DEFAULT_RISK_PERCENT),
				),
			),
		),
		stopAtrMult: Math.max(
			1.0,
			Math.min(
				5.0,
				await getRuntimeNumber(
					"TOKENIZED_STOCK_CONTRACT_STOP_ATR_MULT",
					parseEnvFloat(process.env.TOKENIZED_STOCK_CONTRACT_STOP_ATR_MULT, DEFAULT_STOP_ATR_MULT),
				),
			),
		),
		takeProfitRMultiple: Math.max(
			1.0,
			Math.min(
				6.0,
				await getRuntimeNumber(
					"TOKENIZED_STOCK_CONTRACT_TP_R_MULTIPLE",
					parseEnvFloat(process.env.TOKENIZED_STOCK_CONTRACT_TP_R_MULTIPLE, DEFAULT_TP_R_MULTIPLE),
				),
			),
		),
		maxHoldingHours: Math.max(
			4,
			Math.min(
				480,
				Math.round(
					await getRuntimeNumber(
						"TOKENIZED_STOCK_CONTRACT_MAX_HOLDING_HOURS",
						parseEnvFloat(process.env.TOKENIZED_STOCK_CONTRACT_MAX_HOLDING_HOURS, DEFAULT_MAX_HOLDING_HOURS),
					),
				),
			),
		),
		maxConcurrentPositions: Math.max(
			1,
			Math.min(
				10,
				Math.round(
					await getRuntimeNumber(
						"TOKENIZED_STOCK_CONTRACT_MAX_CONCURRENT_POSITIONS",
						parseEnvFloat(process.env.TOKENIZED_STOCK_CONTRACT_MAX_CONCURRENT_POSITIONS, DEFAULT_MAX_CONCURRENT_POSITIONS),
					),
				),
			),
		),
		decisionMode: parseDecisionMode(
			await getRuntimeString(
				"TOKENIZED_STOCK_CONTRACT_DECISION_MODE",
				process.env.TOKENIZED_STOCK_CONTRACT_DECISION_MODE || DEFAULT_DECISION_MODE,
			),
		),
		enabledStrategies: parseEnabledQuantStrategies(
			await getRuntimeString(
				"TOKENIZED_STOCK_CONTRACT_ENABLED_STRATEGIES",
				process.env.TOKENIZED_STOCK_CONTRACT_ENABLED_STRATEGIES || DEFAULT_US_EQUITY_ENABLED_STRATEGIES.join(","),
			),
		),
		weekendGuardMode: parseWeekendGuardMode(
			await getRuntimeString(
				"TOKENIZED_STOCK_CONTRACT_WEEKEND_GUARD",
				process.env.TOKENIZED_STOCK_CONTRACT_WEEKEND_GUARD || DEFAULT_WEEKEND_GUARD,
			),
		),
		maxSectorPositions: Math.max(
			1,
			Math.min(
				6,
				Math.round(
					await getRuntimeNumber(
						"TOKENIZED_STOCK_CONTRACT_MAX_SECTOR_POSITIONS",
						parseEnvFloat(process.env.TOKENIZED_STOCK_CONTRACT_MAX_SECTOR_POSITIONS, DEFAULT_MAX_SECTOR_POSITIONS),
					),
				),
			),
		),
		allowOvernightEntries: parseBoolean(
			await getRuntimeString(
				"TOKENIZED_STOCK_CONTRACT_ALLOW_OVERNIGHT_ENTRIES",
				process.env.TOKENIZED_STOCK_CONTRACT_ALLOW_OVERNIGHT_ENTRIES || "false",
			),
			false,
		),
		breakevenRMultiple: Math.max(
			0,
			Math.min(
				5.0,
				await getRuntimeNumber(
					"TOKENIZED_STOCK_CONTRACT_BREAKEVEN_R_MULTIPLE",
					parseEnvFloat(process.env.TOKENIZED_STOCK_CONTRACT_BREAKEVEN_R_MULTIPLE, DEFAULT_BREAKEVEN_R_MULTIPLE),
				),
			),
		),
		restingLimitEnabled: parseBoolean(
			await getRuntimeString(
				"TOKENIZED_STOCK_CONTRACT_RESTING_LIMIT_ENABLED",
				process.env.TOKENIZED_STOCK_CONTRACT_RESTING_LIMIT_ENABLED || String(DEFAULT_RESTING_LIMIT_ENABLED),
			),
			DEFAULT_RESTING_LIMIT_ENABLED,
		),
		restingMaxConcurrent: Math.max(
			1,
			Math.min(
				8,
				Math.round(
					await getRuntimeNumber(
						"TOKENIZED_STOCK_CONTRACT_RESTING_MAX_CONCURRENT",
						parseEnvFloat(process.env.TOKENIZED_STOCK_CONTRACT_RESTING_MAX_CONCURRENT, DEFAULT_RESTING_MAX_CONCURRENT),
					),
				),
			),
		),
		restingMaxTtlMinutes: Math.max(
			10,
			Math.min(
				720,
				Math.round(
					await getRuntimeNumber(
						"TOKENIZED_STOCK_CONTRACT_RESTING_MAX_TTL_MINUTES",
						parseEnvFloat(process.env.TOKENIZED_STOCK_CONTRACT_RESTING_MAX_TTL_MINUTES, DEFAULT_RESTING_MAX_TTL_MINUTES),
					),
				),
			),
		),
		restingMaxDistancePct: Math.max(
			0.3,
			Math.min(
				5.0,
				await getRuntimeNumber(
					"TOKENIZED_STOCK_CONTRACT_RESTING_MAX_DISTANCE_PCT",
					parseEnvFloat(process.env.TOKENIZED_STOCK_CONTRACT_RESTING_MAX_DISTANCE_PCT, DEFAULT_RESTING_MAX_DISTANCE_PCT),
				),
			),
		),
		preMarketGateMode: parsePreMarketGateMode(
			await getRuntimeString(
				"TOKENIZED_STOCK_CONTRACT_PREMARKET_GATE_MODE",
				process.env.TOKENIZED_STOCK_CONTRACT_PREMARKET_GATE_MODE || DEFAULT_PREMARKET_GATE_MODE,
			),
		),
		preMarketAiAdvisorEnabled: parseBoolean(
			await getRuntimeString(
				"TOKENIZED_STOCK_CONTRACT_PREMARKET_AI_ADVISOR",
				process.env.TOKENIZED_STOCK_CONTRACT_PREMARKET_AI_ADVISOR || String(DEFAULT_PREMARKET_AI_ADVISOR_ENABLED),
			),
			DEFAULT_PREMARKET_AI_ADVISOR_ENABLED,
		),
	};
}

export const __tokenizedStockContractConfigTesting = {
	parseBoolean,
	parseExecutionMode,
	formatWatchlist,
};
