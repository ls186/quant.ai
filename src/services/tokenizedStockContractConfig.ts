import { isTokenizedStockModuleEnabled } from "../config/tokenizedStockModule";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";

export type TokenizedStockContractExecutionMode = "dry_run" | "testnet" | "live";

export interface TokenizedStockContractRef {
	symbol: string;
	contract: string;
	baseSymbol: string;
	quoteAsset: "USDT";
}

export interface TokenizedStockContractSettings {
	enabled: boolean;
	watchlist: TokenizedStockContractRef[];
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
] as const;

const DEFAULT_MAX_LEVERAGE = 2;
const DEFAULT_MAX_SYMBOL_MARGIN_PCT = 0.08;
const DEFAULT_MAX_TOTAL_MARGIN_PCT = 0.2;
const DEFAULT_RISK_PERCENT = 0.5;
const DEFAULT_STOP_ATR_MULT = 2.0;
const DEFAULT_TP_R_MULTIPLE = 2.5;
const DEFAULT_MAX_HOLDING_HOURS = 72;
const DEFAULT_MAX_CONCURRENT_POSITIONS = 2;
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
const dynamicEquityBaseSymbols = new Set<string>();

export function registerDynamicTokenizedStockBaseSymbols(bases: Iterable<string>): void {
	for (const raw of bases) {
		const base = normalizeTokenizedStockContract(raw).baseSymbol;
		if (base) dynamicEquityBaseSymbols.add(base);
	}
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

function getTokenizedStockContractBaseSet(): Set<string> {
	const raw = [
		process.env.TOKENIZED_STOCK_CONTRACT_BASE_SYMBOLS || "",
		process.env.TOKENIZED_STOCK_CONTRACT_WATCHLIST || "",
		DEFAULT_TOKENIZED_STOCK_CONTRACT_BASES.join(","),
	].join(",");
	const set = new Set(
		raw
			.split(/[,\s]+/)
			.map((item) => normalizeTokenizedStockContract(item).baseSymbol)
			.filter(Boolean),
	);
	for (const base of dynamicEquityBaseSymbols) set.add(base);
	return set;
}

export function isTokenizedStockContractBaseSymbol(input: string): boolean {
	const base = normalizeTokenizedStockContract(input).baseSymbol;
	return !!base && getTokenizedStockContractBaseSet().has(base);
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
		maxHoldingHours: Math.max(4, Math.min(336, Math.round(finiteNumber(input.maxHoldingHours, DEFAULT_MAX_HOLDING_HOURS)))),
		maxConcurrentPositions: Math.max(1, Math.min(5, Math.round(finiteNumber(input.maxConcurrentPositions, DEFAULT_MAX_CONCURRENT_POSITIONS)))),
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
	};
}

export async function getTokenizedStockContractSettings(): Promise<TokenizedStockContractSettings> {
	const enabled = isTokenizedStockModuleEnabled() && parseBoolean(
		await getRuntimeString(
			"TOKENIZED_STOCK_CONTRACT_ENABLED",
			process.env.TOKENIZED_STOCK_CONTRACT_ENABLED || "false",
		),
		false,
	);
	const watchlistRaw = await getRuntimeString(
		"TOKENIZED_STOCK_CONTRACT_WATCHLIST",
		process.env.TOKENIZED_STOCK_CONTRACT_WATCHLIST || "",
	);
	const executionMode = parseExecutionMode(
		await getRuntimeString(
			"TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE",
			process.env.TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE || "dry_run",
		),
	);
	const liveEnabled = parseBoolean(
		await getRuntimeString(
			"TOKENIZED_STOCK_CONTRACT_LIVE_ENABLED",
			process.env.TOKENIZED_STOCK_CONTRACT_LIVE_ENABLED || "false",
		),
		false,
	);
	return {
		enabled,
		watchlist: parseTokenizedStockContractWatchlist(watchlistRaw),
		executionMode,
		budgetUsdt: Math.max(
			0,
			await getRuntimeNumber(
				"TOKENIZED_STOCK_CONTRACT_BUDGET_USDT",
				Number.parseFloat(
					process.env.TOKENIZED_STOCK_CONTRACT_BUDGET_USDT || "0",
				) || 0,
			),
		),
		maxLeverage: Math.max(
			1,
			Math.min(
				10,
				await getRuntimeNumber(
					"TOKENIZED_STOCK_CONTRACT_MAX_LEVERAGE",
					Number.parseFloat(
						process.env.TOKENIZED_STOCK_CONTRACT_MAX_LEVERAGE ||
							String(DEFAULT_MAX_LEVERAGE),
					) || DEFAULT_MAX_LEVERAGE,
				),
			),
		),
		maxSymbolMarginPct: Math.max(
			0,
			await getRuntimeNumber(
				"TOKENIZED_STOCK_CONTRACT_MAX_SYMBOL_MARGIN_PCT",
				Number.parseFloat(
					process.env.TOKENIZED_STOCK_CONTRACT_MAX_SYMBOL_MARGIN_PCT ||
						String(DEFAULT_MAX_SYMBOL_MARGIN_PCT),
				) || DEFAULT_MAX_SYMBOL_MARGIN_PCT,
			),
		),
		maxTotalMarginPct: Math.max(
			0,
			await getRuntimeNumber(
				"TOKENIZED_STOCK_CONTRACT_MAX_TOTAL_MARGIN_PCT",
				Number.parseFloat(
					process.env.TOKENIZED_STOCK_CONTRACT_MAX_TOTAL_MARGIN_PCT ||
						String(DEFAULT_MAX_TOTAL_MARGIN_PCT),
				) || DEFAULT_MAX_TOTAL_MARGIN_PCT,
			),
		),
		liveEnabled,
		riskPercent: Math.max(
			0.1,
			Math.min(
				2.0,
				await getRuntimeNumber(
					"TOKENIZED_STOCK_CONTRACT_RISK_PERCENT",
					Number.parseFloat(process.env.TOKENIZED_STOCK_CONTRACT_RISK_PERCENT || String(DEFAULT_RISK_PERCENT)) || DEFAULT_RISK_PERCENT,
				),
			),
		),
		stopAtrMult: Math.max(
			1.0,
			Math.min(
				5.0,
				await getRuntimeNumber(
					"TOKENIZED_STOCK_CONTRACT_STOP_ATR_MULT",
					Number.parseFloat(process.env.TOKENIZED_STOCK_CONTRACT_STOP_ATR_MULT || String(DEFAULT_STOP_ATR_MULT)) || DEFAULT_STOP_ATR_MULT,
				),
			),
		),
		takeProfitRMultiple: Math.max(
			1.0,
			Math.min(
				6.0,
				await getRuntimeNumber(
					"TOKENIZED_STOCK_CONTRACT_TP_R_MULTIPLE",
					Number.parseFloat(process.env.TOKENIZED_STOCK_CONTRACT_TP_R_MULTIPLE || String(DEFAULT_TP_R_MULTIPLE)) || DEFAULT_TP_R_MULTIPLE,
				),
			),
		),
		maxHoldingHours: Math.max(
			4,
			Math.min(
				336,
				Math.round(
					await getRuntimeNumber(
						"TOKENIZED_STOCK_CONTRACT_MAX_HOLDING_HOURS",
						Number.parseFloat(process.env.TOKENIZED_STOCK_CONTRACT_MAX_HOLDING_HOURS || String(DEFAULT_MAX_HOLDING_HOURS)) || DEFAULT_MAX_HOLDING_HOURS,
					),
				),
			),
		),
		maxConcurrentPositions: Math.max(
			1,
			Math.min(
				5,
				Math.round(
					await getRuntimeNumber(
						"TOKENIZED_STOCK_CONTRACT_MAX_CONCURRENT_POSITIONS",
						Number.parseFloat(process.env.TOKENIZED_STOCK_CONTRACT_MAX_CONCURRENT_POSITIONS || String(DEFAULT_MAX_CONCURRENT_POSITIONS)) || DEFAULT_MAX_CONCURRENT_POSITIONS,
					),
				),
			),
		),
	};
}

export const __tokenizedStockContractConfigTesting = {
	parseBoolean,
	parseExecutionMode,
	formatWatchlist,
};
