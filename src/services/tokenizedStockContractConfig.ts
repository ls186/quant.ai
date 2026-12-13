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
] as const;

const DEFAULT_MAX_LEVERAGE = 2;
const DEFAULT_MAX_SYMBOL_MARGIN_PCT = 0.08;
const DEFAULT_MAX_TOTAL_MARGIN_PCT = 0.2;
const DEFAULT_TOKENIZED_STOCK_CONTRACT_BASES = [
	"SPAX",
	"NVDX",
	"TSLX",
	"MSTRX",
	"QQQX",
	"APPLX",
];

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
	return new Set(
		raw
			.split(/[,\s]+/)
			.map((item) => normalizeTokenizedStockContract(item).baseSymbol)
			.filter(Boolean),
	);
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
		maxSymbolMarginPct: Math.max(0, finiteNumber(input.maxSymbolMarginPct, DEFAULT_MAX_SYMBOL_MARGIN_PCT)),
		maxTotalMarginPct: Math.max(0, finiteNumber(input.maxTotalMarginPct, DEFAULT_MAX_TOTAL_MARGIN_PCT)),
		liveEnabled: parseBoolean(input.liveEnabled, false),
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
	};
}

export const __tokenizedStockContractConfigTesting = {
	parseBoolean,
	parseExecutionMode,
	formatWatchlist,
};
