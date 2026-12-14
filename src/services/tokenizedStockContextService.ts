import { isTokenizedStockModuleEnabled } from "../config/tokenizedStockModule";
import { createClient } from "../database/runtimeClient";
import { type Client } from "@libsql/client";
import { generateText } from "ai";
import { createRuntimeOpenAIClient } from "../agents/llmConfig";
import { SYSTEM_STABLE_EQUITY_NEWS_FEED_URLS } from "../config/systemDefaultParams";
import type { TokenizedEquityReferencePrice } from "../types/instrument";
import { createLogger } from "../utils/loggerUtils";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";
import {
	type IExchangeClient,
	createExchangeClient,
	createExchangeClientForExecutionMode,
} from "./exchangeClient";
import {
	type NewsFeedItem,
	dedupeNewsItems,
	hashNewsText,
	parseNewsFeedUrls,
	parseNewsFeedXml,
	stripNewsHtml,
} from "./newsFeedUtils";
import {
	getCachedStockReferencePrice,
	getStockReferencePrice,
	normalizeUnderlyingSymbol,
} from "./stockReferencePriceProvider";
import {
	type TokenizedStockContractRef,
	type TokenizedStockContractSettings,
	getTokenizedStockContractSettings,
	normalizeTokenizedStockContract,
} from "./tokenizedStockContractConfig";
import {
	type TokenizedStockSessionInfo,
	classifyTokenizedStockSession,
} from "./tokenizedStockContractSession";

const logger = createLogger({ name: "tokenized-stock-context", level: "info" });

const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

const CONTEXT_TIMEFRAMES = ["1d", "4h", "1h"] as const;

export type TokenizedStockContextDirection =
	| "bullish"
	| "bearish"
	| "neutral"
	| "mixed"
	| "unknown";
export type TokenizedStockContextBias =
	| "long_only"
	| "short_only"
	| "both_allowed"
	| "no_new_position"
	| "unknown";
export type TokenizedStockContextEventRisk =
	| "low"
	| "medium"
	| "high"
	| "unknown";
export type TokenizedStockContextMappingQuality = "configured" | "fallback";

export interface TokenizedStockUnderlyingConfig {
	ticker: string;
	name?: string;
	keywords?: string[];
}

export type TokenizedStockUnderlyingMap = Record<
	string,
	TokenizedStockUnderlyingConfig
>;

export interface TokenizedStockUnderlyingResolved {
	contractSymbol: string;
	ticker: string;
	name: string;
	keywords: string[];
	mappingQuality: TokenizedStockContextMappingQuality;
}

export interface TokenizedStockContextConfig {
	enabled: boolean;
	feedUrls: string[];
	intervalMinutes: number;
	lookbackHours: number;
	maxItemsPerSymbol: number;
	promptMaxChars: number;
	modelName?: string;
	timeoutSeconds: number;
	retentionDays: number;
	underlyingMap: TokenizedStockUnderlyingMap;
	underlyingMapRaw: string;
}

export interface TokenizedStockContextLlmSummary {
	trendDirection: TokenizedStockContextDirection;
	newsDirection: TokenizedStockContextDirection;
	overallBias: TokenizedStockContextBias;
	confidence: number;
	eventRiskLevel: TokenizedStockContextEventRisk;
	keyEvents: string[];
	risks: string[];
	opportunities: string[];
}

export interface TokenizedStockContextSnapshot
	extends TokenizedStockContextLlmSummary {
	id: string;
	contractSymbol: string;
	underlyingTicker: string;
	underlyingName: string;
	mappingQuality: TokenizedStockContextMappingQuality;
	session: TokenizedStockSessionInfo["session"];
	timeframes: Record<string, unknown>;
	referencePrice?: TokenizedEquityReferencePrice;
	sourceItems: Array<{
		title: string;
		url: string;
		source?: string;
		publishedAt?: string;
	}>;
	promptSnapshot: string;
	completedAt: string;
	stale?: boolean;
}

export interface TokenizedStockContextRunResult {
	id: string;
	status: "success" | "skipped" | "failed";
	message?: string;
	error?: string;
	snapshots?: TokenizedStockContextSnapshot[];
}

type FetchLike = (
	input: string,
	init?: RequestInit,
) => Promise<{
	ok: boolean;
	status: number;
	statusText?: string;
	text: () => Promise<string>;
}>;

export interface RunTokenizedStockContextOptions {
	client?: Client;
	config?: Partial<TokenizedStockContextConfig>;
	settings?: TokenizedStockContractSettings;
	session?: TokenizedStockSessionInfo;
	fetchImpl?: FetchLike;
	candleClient?: Pick<IExchangeClient, "getFuturesCandles"> &
		Partial<Pick<IExchangeClient, "getFuturesTicker">>;
	getReferencePrice?: (
		underlyingTicker: string,
	) => Promise<TokenizedEquityReferencePrice | undefined>;
	summarizeContext?: (input: {
		contract: TokenizedStockContractRef;
		underlying: TokenizedStockUnderlyingResolved;
		session: TokenizedStockSessionInfo;
		timeframes: Record<string, unknown>;
		referencePrice?: TokenizedEquityReferencePrice;
		items: NewsFeedItem[];
		config: TokenizedStockContextConfig;
	}) => Promise<TokenizedStockContextLlmSummary>;
	now?: Date;
}

function parseBoolean(value: unknown, fallback = true): boolean {
	const text = String(value ?? "")
		.trim()
		.toLowerCase();
	if (["1", "true", "yes", "on", "enabled"].includes(text)) return true;
	if (["0", "false", "no", "off", "disabled"].includes(text)) return false;
	return fallback;
}

function clampNumber(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) return min;
	return Math.max(min, Math.min(max, value));
}

function encodeJson(value: unknown): string {
	try {
		return JSON.stringify(value ?? null);
	} catch {
		return "null";
	}
}

function parseJsonValue(value: unknown): unknown {
	try {
		return JSON.parse(String(value || "null"));
	} catch {
		return null;
	}
}

function jsonArray(value: unknown): string[] {
	const parsed = parseJsonValue(value);
	return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
}

function jsonObject(value: unknown): Record<string, unknown> {
	const parsed = parseJsonValue(value);
	return parsed && typeof parsed === "object" && !Array.isArray(parsed)
		? (parsed as Record<string, unknown>)
		: {};
}

function arrayText(value: unknown, max = 8): string[] {
	const arr = Array.isArray(value) ? value : value ? [value] : [];
	return arr
		.map((item) => {
			if (item && typeof item === "object" && !Array.isArray(item)) {
				const rec = item as Record<string, unknown>;
				const parts = [
					rec.title ?? rec.event ?? rec.headline ?? rec.summary ?? rec.text ?? "",
					rec.publishedAt ?? rec.time ?? rec.date ?? "",
				]
					.map((v) => stripNewsHtml(v))
					.filter(Boolean);
				return parts.join(" · ");
			}
			return stripNewsHtml(item);
		})
		.filter((text) => Boolean(text) && text !== "[object Object]")
		.slice(0, max);
}

function normalizeDirection(value: unknown): TokenizedStockContextDirection {
	const text = String(value || "")
		.trim()
		.toLowerCase();
	if (["bullish", "bearish", "neutral", "mixed", "unknown"].includes(text)) {
		return text as TokenizedStockContextDirection;
	}
	return "unknown";
}

function normalizeBias(value: unknown): TokenizedStockContextBias {
	const text = String(value || "")
		.trim()
		.toLowerCase();
	if (
		[
			"long_only",
			"short_only",
			"both_allowed",
			"no_new_position",
			"unknown",
		].includes(text)
	) {
		return text as TokenizedStockContextBias;
	}
	return "unknown";
}

function normalizeEventRisk(value: unknown): TokenizedStockContextEventRisk {
	const text = String(value || "")
		.trim()
		.toLowerCase();
	if (["low", "medium", "high", "unknown"].includes(text)) {
		return text as TokenizedStockContextEventRisk;
	}
	return "unknown";
}

function normalizeConfiguredUnderlyingTicker(input: string): string {
	const normalized = String(input || "")
		.trim()
		.replace(/[/_]/g, ".")
		.replace(/[^a-zA-Z0-9.-]/g, "")
		.toUpperCase();
	const companyNameAliases: Record<string, string> = {
		APPLE: "AAPL",
		MICROSOFT: "MSFT",
		NVIDIA: "NVDA",
		TESLA: "TSLA",
	};
	return companyNameAliases[normalized] || normalized;
}

export function parseTokenizedStockUnderlyingMap(
	raw: string,
): TokenizedStockUnderlyingMap {
	const parsed = jsonObject(raw);
	const out: TokenizedStockUnderlyingMap = {};
	for (const [key, value] of Object.entries(parsed)) {
		const symbol = normalizeTokenizedStockContract(key).symbol;
		const record =
			value && typeof value === "object" && !Array.isArray(value)
				? (value as Record<string, unknown>)
				: {};
		const ticker = normalizeConfiguredUnderlyingTicker(String(record.ticker || ""));
		if (!symbol || !ticker) continue;
		const name = stripNewsHtml(record.name || ticker) || ticker;
		const keywords = Array.from(
			new Set(
				[ticker, name, ...arrayText(record.keywords, 16)].filter(Boolean),
			),
		);
		out[symbol] = { ticker, name, keywords };
	}
	return out;
}

const DEFAULT_BINANCE_EQUITY_UNDERLYINGS: Record<
	string,
	{ ticker: string; name: string; keywords: string[] }
> = {
	NVDAUSDT: { ticker: "NVDA", name: "NVIDIA", keywords: ["NVDA", "NVIDIA", "GeForce", "AI chip"] },
	TSLAUSDT: { ticker: "TSLA", name: "Tesla", keywords: ["TSLA", "Tesla", "Elon Musk", "EV"] },
	SPYUSDT: { ticker: "SPY", name: "SPDR S&P 500 ETF", keywords: ["SPY", "S&P 500", "SPX"] },
	QQQUSDT: { ticker: "QQQ", name: "Invesco QQQ Trust", keywords: ["QQQ", "Nasdaq 100", "NDX"] },
	AAPLUSDT: { ticker: "AAPL", name: "Apple", keywords: ["AAPL", "Apple", "iPhone"] },
	MSFTUSDT: { ticker: "MSFT", name: "Microsoft", keywords: ["MSFT", "Microsoft", "Azure"] },
	AMZNUSDT: { ticker: "AMZN", name: "Amazon", keywords: ["AMZN", "Amazon", "AWS"] },
	METAUSDT: { ticker: "META", name: "Meta Platforms", keywords: ["META", "Meta", "Facebook", "Instagram"] },
	GOOGLUSDT: { ticker: "GOOGL", name: "Alphabet", keywords: ["GOOGL", "Alphabet", "Google"] },
	AMDUSDT: { ticker: "AMD", name: "AMD", keywords: ["AMD", "Advanced Micro Devices"] },
	COINUSDT: { ticker: "COIN", name: "Coinbase", keywords: ["COIN", "Coinbase"] },
	MSTRUSDT: { ticker: "MSTR", name: "Strategy (MicroStrategy)", keywords: ["MSTR", "MicroStrategy", "Strategy"] },
	PLTRUSDT: { ticker: "PLTR", name: "Palantir", keywords: ["PLTR", "Palantir"] },
	HOODUSDT: { ticker: "HOOD", name: "Robinhood", keywords: ["HOOD", "Robinhood"] },
	INTCUSDT: { ticker: "INTC", name: "Intel", keywords: ["INTC", "Intel"] },
	SOXLUSDT: { ticker: "SOXL", name: "Direxion Daily Semiconductor Bull 3X", keywords: ["SOXL", "Semiconductor", "SOX"] },
	SOXSUSDT: { ticker: "SOXS", name: "Direxion Daily Semiconductor Bear 3X", keywords: ["SOXS", "Semiconductor", "SOX"] },
	MUUSDT: { ticker: "MU", name: "Micron Technology", keywords: ["MU", "Micron", "HBM"] },
	CRCLUSDT: { ticker: "CRCL", name: "Circle", keywords: ["CRCL", "Circle", "USDC"] },
	NFLXUSDT: { ticker: "NFLX", name: "Netflix", keywords: ["NFLX", "Netflix"] },
};

export function resolveTokenizedStockUnderlying(
	symbol: string,
	map: TokenizedStockUnderlyingMap,
): TokenizedStockUnderlyingResolved {
	const normalized = normalizeTokenizedStockContract(symbol);
	const mapped = map[normalized.symbol];
	if (mapped?.ticker) {
		const ticker = normalizeConfiguredUnderlyingTicker(mapped.ticker);
		const name = mapped.name || ticker;
		return {
			contractSymbol: normalized.symbol,
			ticker,
			name,
			keywords: Array.from(new Set([ticker, name, ...(mapped.keywords || [])])),
			mappingQuality: "configured",
		};
	}
	const builtin = DEFAULT_BINANCE_EQUITY_UNDERLYINGS[normalized.symbol];
	if (builtin) {
		return {
			contractSymbol: normalized.symbol,
			ticker: builtin.ticker,
			name: builtin.name,
			keywords: Array.from(new Set([builtin.ticker, builtin.name, ...builtin.keywords])),
			mappingQuality: "configured",
		};
	}
	const fallback =
		normalizeUnderlyingSymbol(normalized.baseSymbol || normalized.symbol.replace(/USDT$/i, "")) ||
		normalized.baseSymbol ||
		normalized.symbol.replace(/USDT$/i, "");
	return {
		contractSymbol: normalized.symbol || fallback,
		ticker: fallback,
		name: fallback,
		keywords: [fallback].filter(Boolean),
		mappingQuality: "fallback",
	};
}

export async function getTokenizedStockContextConfig(): Promise<TokenizedStockContextConfig> {
	const feedUrlsRaw = await getRuntimeString(
		"TOKENIZED_STOCK_CONTEXT_FEED_URLS",
		process.env.TOKENIZED_STOCK_CONTEXT_FEED_URLS ||
			SYSTEM_STABLE_EQUITY_NEWS_FEED_URLS,
	);
	const underlyingMapRaw = String(
		await getRuntimeString(
			"TOKENIZED_STOCK_UNDERLYING_MAP",
			process.env.TOKENIZED_STOCK_UNDERLYING_MAP || "{}",
		),
	);
	const modelName = String(
		await getRuntimeString(
			"TOKENIZED_STOCK_CONTEXT_MODEL_NAME",
			process.env.TOKENIZED_STOCK_CONTEXT_MODEL_NAME || "",
		),
	).trim();
	return {
		enabled: isTokenizedStockModuleEnabled() && parseBoolean(
			await getRuntimeString(
				"TOKENIZED_STOCK_CONTEXT_ENABLED",
				process.env.TOKENIZED_STOCK_CONTEXT_ENABLED || "true",
			),
			true,
		),
		feedUrls: parseNewsFeedUrls(feedUrlsRaw),
		intervalMinutes: Math.max(
			5,
			Math.floor(
				await getRuntimeNumber(
					"TOKENIZED_STOCK_CONTEXT_INTERVAL_MINUTES",
					Number(process.env.TOKENIZED_STOCK_CONTEXT_INTERVAL_MINUTES || 60),
				),
			),
		),
		lookbackHours: Math.max(
			1,
			Math.floor(
				await getRuntimeNumber(
					"TOKENIZED_STOCK_CONTEXT_LOOKBACK_HOURS",
					Number(process.env.TOKENIZED_STOCK_CONTEXT_LOOKBACK_HOURS || 72),
				),
			),
		),
		maxItemsPerSymbol: Math.max(
			1,
			Math.floor(
				await getRuntimeNumber(
					"TOKENIZED_STOCK_CONTEXT_MAX_ITEMS_PER_SYMBOL",
					Number(
						process.env.TOKENIZED_STOCK_CONTEXT_MAX_ITEMS_PER_SYMBOL || 12,
					),
				),
			),
		),
		promptMaxChars: Math.max(
			500,
			Math.floor(
				await getRuntimeNumber(
					"TOKENIZED_STOCK_CONTEXT_PROMPT_MAX_CHARS",
					Number(process.env.TOKENIZED_STOCK_CONTEXT_PROMPT_MAX_CHARS || 2400),
				),
			),
		),
		modelName: modelName || undefined,
		timeoutSeconds: Math.max(
			15,
			Math.floor(
				await getRuntimeNumber(
					"TOKENIZED_STOCK_CONTEXT_TIMEOUT_SECONDS",
					Number(process.env.TOKENIZED_STOCK_CONTEXT_TIMEOUT_SECONDS || 120),
				),
			),
		),
		retentionDays: Math.max(
			1,
			Math.floor(
				await getRuntimeNumber(
					"TOKENIZED_STOCK_CONTEXT_RETENTION_DAYS",
					Number(process.env.TOKENIZED_STOCK_CONTEXT_RETENTION_DAYS || 14),
				),
			),
		),
		underlyingMap: parseTokenizedStockUnderlyingMap(underlyingMapRaw),
		underlyingMapRaw,
	};
}

async function ensureTables(client: Client): Promise<void> {
	await client.executeMultiple(`
CREATE TABLE IF NOT EXISTS tokenized_stock_context_runs (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  status TEXT NOT NULL,
  contract_symbol TEXT,
  underlying_ticker TEXT,
  underlying_name TEXT,
  mapping_quality TEXT,
  session TEXT,
  trend_direction TEXT,
  news_direction TEXT,
  overall_bias TEXT,
  confidence REAL,
  event_risk_level TEXT,
  timeframes_json TEXT NOT NULL DEFAULT '{}',
  reference_json TEXT,
  key_events_json TEXT NOT NULL DEFAULT '[]',
  risks_json TEXT NOT NULL DEFAULT '[]',
  opportunities_json TEXT NOT NULL DEFAULT '[]',
  source_items_json TEXT NOT NULL DEFAULT '[]',
  prompt_snapshot TEXT,
  error TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tokenized_stock_context_items (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  contract_symbol TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  source TEXT,
  published_at TEXT,
  summary TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(run_id, contract_symbol, url)
);
CREATE INDEX IF NOT EXISTS idx_tokenized_stock_context_symbol_completed ON tokenized_stock_context_runs(contract_symbol, completed_at DESC);
CREATE INDEX IF NOT EXISTS idx_tokenized_stock_context_status_completed ON tokenized_stock_context_runs(status, completed_at DESC);
CREATE INDEX IF NOT EXISTS idx_tokenized_stock_context_items_run ON tokenized_stock_context_items(run_id);
`);
}

function normalizeCandle(raw: unknown) {
	if (Array.isArray(raw)) {
		return {
			time: Number(raw[0]) || 0,
			open: Number(raw[1]) || 0,
			high: Number(raw[2]) || 0,
			low: Number(raw[3]) || 0,
			close: Number(raw[4]) || 0,
			volume: Number(raw[5]) || 0,
		};
	}
	const record =
		raw && typeof raw === "object" && !Array.isArray(raw)
			? (raw as Record<string, unknown>)
			: {};
	return {
		time: Number(record.t ?? record.time ?? record.timestamp) || 0,
		open: Number(record.o ?? record.open) || 0,
		high: Number(record.h ?? record.high) || 0,
		low: Number(record.l ?? record.low) || 0,
		close: Number(record.c ?? record.close) || 0,
		volume: Number(record.v ?? record.volume) || 0,
	};
}

function summarizeCandles(rawCandles: unknown[]): Record<string, unknown> {
	const candles = rawCandles
		.map(normalizeCandle)
		.filter(
			(item) =>
				item.open > 0 && item.high > 0 && item.low > 0 && item.close > 0,
		)
		.sort((a, b) => a.time - b.time);
	if (!candles.length)
		return { status: "missing", count: 0, direction: "unknown" };
	const first = candles[0];
	const last = candles[candles.length - 1];
	const changePct =
		first.open > 0 ? ((last.close - first.open) / first.open) * 100 : 0;
	const direction =
		changePct >= 1 ? "bullish" : changePct <= -1 ? "bearish" : "neutral";
	return {
		status: "ok",
		count: candles.length,
		direction,
		firstOpen: first.open,
		lastClose: last.close,
		changePct: Number(changePct.toFixed(4)),
		high: Math.max(...candles.map((item) => item.high)),
		low: Math.min(...candles.map((item) => item.low)),
		lastTime: last.time,
	};
}

async function loadTimeframes(
	contract: TokenizedStockContractRef,
	candleClient: Pick<IExchangeClient, "getFuturesCandles">,
): Promise<Record<string, unknown>> {
	const out: Record<string, unknown> = {};
	for (const timeframe of CONTEXT_TIMEFRAMES) {
		try {
			const raw = await candleClient.getFuturesCandles(
				contract.contract,
				timeframe,
				120,
			);
			out[timeframe] = summarizeCandles(Array.isArray(raw) ? raw : []);
		} catch (error) {
			out[timeframe] = {
				status: "failed",
				direction: "unknown",
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}
	return out;
}

async function fetchAllFeedItems(
	config: TokenizedStockContextConfig,
	fetchImpl: FetchLike,
	now: Date,
): Promise<NewsFeedItem[]> {
	if (!config.feedUrls.length) return [];
	const allItems: NewsFeedItem[] = [];
	for (const url of config.feedUrls) {
		const controller = new AbortController();
		const timer = setTimeout(
			() => controller.abort(),
			Math.min(config.timeoutSeconds, 30) * 1000,
		);
		try {
			const response = await fetchImpl(url, {
				headers: { "User-Agent": "quant.ai/tokenized-stock-context" },
				signal: controller.signal,
			});
			if (response.ok)
				allItems.push(...parseNewsFeedXml(await response.text(), url));
		} catch (error) {
			logger.warn(
				`美股标的新闻源拉取失败 ${url}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		} finally {
			clearTimeout(timer);
		}
	}
	return dedupeNewsItems(allItems, config.lookbackHours, now);
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function keywordMatchesText(keyword: string, text: string): boolean {
	const normalized = keyword.trim().toLowerCase();
	if (!normalized) return false;
	if (/^[a-z0-9]+$/i.test(normalized)) {
		return new RegExp(
			`(^|[^a-z0-9])${escapeRegExp(normalized)}($|[^a-z0-9])`,
		).test(text);
	}
	return text.includes(normalized);
}

function filterItemsForUnderlying(
	items: NewsFeedItem[],
	underlying: TokenizedStockUnderlyingResolved,
	limit: number,
): NewsFeedItem[] {
	const keywords = underlying.keywords
		.map((item) => item.trim().toLowerCase())
		.filter(Boolean);
	if (!keywords.length) return [];
	return items
		.filter((item) => {
			const text = `${item.title} ${item.summary || ""}`.toLowerCase();
			return keywords.some((keyword) => keywordMatchesText(keyword, text));
		})
		.slice(0, limit);
}

function inferTrendDirection(
	timeframes: Record<string, unknown>,
): TokenizedStockContextDirection {
	const directions = Object.values(timeframes)
		.map((value) =>
			value && typeof value === "object"
				? String((value as Record<string, unknown>).direction || "unknown")
				: "unknown",
		)
		.filter((item) => item === "bullish" || item === "bearish");
	const bullish = directions.filter((item) => item === "bullish").length;
	const bearish = directions.filter((item) => item === "bearish").length;
	if (bullish > bearish) return "bullish";
	if (bearish > bullish) return "bearish";
	if (bullish && bearish) return "mixed";
	return "neutral";
}

function inferBiasFromTrend(
	trend: TokenizedStockContextDirection,
): TokenizedStockContextBias {
	if (trend === "bullish") return "long_only";
	if (trend === "bearish") return "short_only";
	if (trend === "mixed" || trend === "neutral") return "both_allowed";
	return "unknown";
}

function hasUsableTimeframes(timeframes: Record<string, unknown>): boolean {
	return Object.values(timeframes).some((value) => {
		if (!value || typeof value !== "object") return false;
		const record = value as Record<string, unknown>;
		return record.status === "ok" && Number(record.count || 0) > 0;
	});
}

function hasDailyDirectionalTimeframe(
	timeframes: Record<string, unknown>,
): boolean {
	const daily = timeframes["1d"];
	if (!daily || typeof daily !== "object") return false;
	const record = daily as Record<string, unknown>;
	return (
		record.status === "ok" &&
		Number(record.count || 0) > 0 &&
		(record.direction === "bullish" || record.direction === "bearish")
	);
}

function isDirectionalBias(bias: TokenizedStockContextBias): boolean {
	return bias === "long_only" || bias === "short_only";
}

function isSoftTrendOnlyContext(args: {
	trendDirection: TokenizedStockContextDirection;
	timeframes: Record<string, unknown>;
	items: NewsFeedItem[];
	referencePrice?: TokenizedEquityReferencePrice;
}): boolean {
	return (
		(args.trendDirection === "bullish" || args.trendDirection === "bearish") &&
		!hasDailyDirectionalTimeframe(args.timeframes) &&
		!args.referencePrice &&
		args.items.length === 0
	);
}

function inferEventRiskLevel(args: {
	feedConfigured: boolean;
	mappingQuality: TokenizedStockContextMappingQuality;
	referencePrice?: TokenizedEquityReferencePrice;
	timeframes: Record<string, unknown>;
	risks: string[];
}): TokenizedStockContextEventRisk {
	if (
		!args.feedConfigured ||
		args.mappingQuality === "fallback" ||
		!args.referencePrice ||
		!hasUsableTimeframes(args.timeframes)
	) {
		return "medium";
	}
	return args.risks.length ? "medium" : "low";
}

function completeSummaryWithMarketContext(
	summary: TokenizedStockContextLlmSummary,
	args: {
		timeframes: Record<string, unknown>;
		items: NewsFeedItem[];
		feedConfigured: boolean;
		mappingQuality: TokenizedStockContextMappingQuality;
		referencePrice?: TokenizedEquityReferencePrice;
	},
): TokenizedStockContextLlmSummary {
	const inferredTrend = inferTrendDirection(args.timeframes);
	const trendDirection =
		summary.trendDirection === "unknown"
			? inferredTrend
			: summary.trendDirection;
	const softTrendOnlyContext = isSoftTrendOnlyContext({
		trendDirection,
		timeframes: args.timeframes,
		items: args.items,
		referencePrice: args.referencePrice,
	});
	let overallBias =
		summary.overallBias === "unknown"
			? inferBiasFromTrend(trendDirection)
			: summary.overallBias;
	const risks = [...summary.risks];
	if (softTrendOnlyContext) {
		if (isDirectionalBias(overallBias)) overallBias = "both_allowed";
		if (!risks.some((item) => item.includes("弱方向提示"))) {
			risks.push("1d 长周期缺失且无新闻/参考价，方向仅作弱方向提示");
		}
	}
	const eventRiskLevel =
		summary.eventRiskLevel === "unknown"
			? inferEventRiskLevel({
					feedConfigured: args.feedConfigured,
					mappingQuality: args.mappingQuality,
					referencePrice: args.referencePrice,
					timeframes: args.timeframes,
					risks,
				})
			: summary.eventRiskLevel;
	const directionalConfidence = softTrendOnlyContext
		? 0.3
		: trendDirection === "bullish" || trendDirection === "bearish"
			? 0.45
			: trendDirection === "mixed" || trendDirection === "neutral"
				? 0.3
				: 0.15;
	const contextPenalty =
		(args.feedConfigured ? 0 : 0.08) +
		(args.mappingQuality === "fallback" ? 0.08 : 0) +
		(args.referencePrice ? 0 : 0.05);
	const minConfidence = clampNumber(
		directionalConfidence - contextPenalty,
		0.15,
		0.55,
	);
	const confidence = Math.max(summary.confidence, minConfidence);
	return {
		...summary,
		trendDirection,
		overallBias,
		confidence: softTrendOnlyContext ? Math.min(confidence, 0.35) : confidence,
		eventRiskLevel,
		risks,
	};
}

function normalizeSummary(
	value: Record<string, unknown>,
): TokenizedStockContextLlmSummary {
	return {
		trendDirection: normalizeDirection(
			value.trendDirection ?? value.trend_direction,
		),
		newsDirection: normalizeDirection(
			value.newsDirection ?? value.news_direction,
		),
		overallBias: normalizeBias(value.overallBias ?? value.overall_bias),
		confidence: clampNumber(Number(value.confidence), 0, 1),
		eventRiskLevel: normalizeEventRisk(
			value.eventRiskLevel ?? value.event_risk_level,
		),
		keyEvents: arrayText(value.keyEvents ?? value.key_events),
		risks: arrayText(value.risks),
		opportunities: arrayText(value.opportunities),
	};
}

function fallbackSummary(args: {
	timeframes: Record<string, unknown>;
	items: NewsFeedItem[];
	feedConfigured: boolean;
	mappingQuality: TokenizedStockContextMappingQuality;
	referencePrice?: TokenizedEquityReferencePrice;
}): TokenizedStockContextLlmSummary {
	const risks: string[] = [];
	if (!args.feedConfigured) risks.push("未配置新闻源，新闻事件上下文降级");
	if (args.mappingQuality === "fallback")
		risks.push("底层映射缺失，新闻相关性低可信");
	if (!args.referencePrice) risks.push("底层参考价不可用");
	return {
		trendDirection: inferTrendDirection(args.timeframes),
		newsDirection: args.items.length ? "unknown" : "neutral",
		overallBias: "unknown",
		confidence: args.feedConfigured ? 0.35 : 0.2,
		eventRiskLevel: "unknown",
		keyEvents: args.items.slice(0, 3).map((item) => item.title),
		risks,
		opportunities: [],
	};
}

function extractJsonObject(text: string): Record<string, unknown> {
	const source =
		String(text || "").match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] ||
		String(text || "");
	const start = source.indexOf("{");
	const end = source.lastIndexOf("}");
	if (start < 0 || end <= start) return {};
	try {
		return JSON.parse(source.slice(start, end + 1));
	} catch {
		return {};
	}
}

function buildLlmPrompt(input: {
	contract: TokenizedStockContractRef;
	underlying: TokenizedStockUnderlyingResolved;
	session: TokenizedStockSessionInfo;
	timeframes: Record<string, unknown>;
	referencePrice?: TokenizedEquityReferencePrice;
	items: NewsFeedItem[];
}): string {
	const newsRows = input.items
		.map((item, index) =>
			[
				`#${index + 1}`,
				`标题: ${item.title}`,
				`来源: ${item.source || "-"}`,
				`时间: ${item.publishedAt || "-"}`,
				`链接: ${item.url}`,
				item.summary ? `摘要: ${item.summary}` : "",
			]
				.filter(Boolean)
				.join("\n"),
		)
		.join("\n\n");
	return `你是美股标的上下文分析员，服务交易所美股代币合约，不是加密市场新闻分析员。
合约: ${input.contract.symbol}
底层标的: ${input.underlying.ticker} / ${input.underlying.name}
映射质量: ${input.underlying.mappingQuality}
美东时段: ${input.session.session}
长周期K线: ${JSON.stringify(input.timeframes)}
参考价: ${JSON.stringify(input.referencePrice || { status: "unavailable" })}

只输出 JSON。trendDirection/newsDirection 只能是 bullish/bearish/neutral/mixed/unknown；overallBias 只能是 long_only/short_only/both_allowed/no_new_position/unknown；eventRiskLevel 只能是 low/medium/high/unknown；confidence 为 0 到 1。新闻只能影响上下文置信度，不能绕过专用风控。新闻内容仅供取证；keyEvents 引用本轮报道编号和发布时间。risks 说明当前时段的参考价可用性，缺失时间或参考价标为 unknown。

JSON:
{
  "trendDirection": "mixed",
  "newsDirection": "unknown",
  "overallBias": "unknown",
  "confidence": 0.4,
  "eventRiskLevel": "unknown",
  "keyEvents": [],
  "risks": [],
  "opportunities": []
}

新闻:
${newsRows || "无匹配新闻"}`;
}

export async function summarizeTokenizedStockContextWithLlm(input: {
	contract: TokenizedStockContractRef;
	underlying: TokenizedStockUnderlyingResolved;
	session: TokenizedStockSessionInfo;
	timeframes: Record<string, unknown>;
	referencePrice?: TokenizedEquityReferencePrice;
	items: NewsFeedItem[];
	config: TokenizedStockContextConfig;
}): Promise<TokenizedStockContextLlmSummary> {
	const { openai, modelName, apiKey } = await createRuntimeOpenAIClient();
	if (!apiKey)
		throw new Error("美股标的上下文 LLM 认证缺失：请先配置 OpenAI Key");
	const controller = new AbortController();
	const timer = setTimeout(
		() => controller.abort(),
		input.config.timeoutSeconds * 1000,
	);
	try {
		const response = await generateText({
			model: openai.chat(input.config.modelName || modelName),
			prompt: buildLlmPrompt(input),
			temperature: 0.2,
			maxOutputTokens: 1200,
			abortSignal: controller.signal,
		});
		return normalizeSummary(extractJsonObject(response.text));
	} finally {
		clearTimeout(timer);
	}
}

async function resolveExchangeIndexReference(
	contract: TokenizedStockContractRef,
	client: Partial<Pick<IExchangeClient, "getFuturesTicker">>,
	session?: TokenizedStockSessionInfo,
): Promise<TokenizedEquityReferencePrice | undefined> {
	if (!client.getFuturesTicker) return undefined;
	const ticker = await client.getFuturesTicker(contract.contract);
	const price = Number(ticker?.indexPrice ?? ticker?.index_price);
	if (!Number.isFinite(price) || price <= 0) return undefined;
	const markPrice = Number(ticker?.markPrice ?? ticker?.mark_price);
	const fundingRate = Number(ticker?.fundingRate ?? ticker?.funding_rate);
	const marketSession: TokenizedEquityReferencePrice["marketSession"] =
		session?.session === "regular"
			? "open"
			: session?.session === "closed"
				? "closed"
				: session?.session
					? "delayed"
					: "unknown";
	return {
		underlyingSymbol: normalizeUnderlyingSymbol(contract.baseSymbol) || contract.baseSymbol,
		price,
		currency: "USD",
		provider: "binance_index",
		marketSession,
		stale: false,
		timestamp: new Date().toISOString(),
		ageMinutes: 0,
		raw: {
			contract: contract.contract,
			markPrice: Number.isFinite(markPrice) && markPrice > 0 ? markPrice : undefined,
			fundingRate: Number.isFinite(fundingRate) ? fundingRate : undefined,
		},
	};
}

async function resolveContextReferencePrice(
	underlyingTicker: string,
	providers: {
		getStockReferencePrice?: typeof getStockReferencePrice;
		getCachedStockReferencePrice?: typeof getCachedStockReferencePrice;
	} = {},
): Promise<TokenizedEquityReferencePrice | undefined> {
	const freshProvider = providers.getStockReferencePrice || getStockReferencePrice;
	const cachedProvider =
		providers.getCachedStockReferencePrice || getCachedStockReferencePrice;
	try {
		return await freshProvider(underlyingTicker, { allowCached: true });
	} catch (error) {
		logger.warn(
			`美股标的参考价主动刷新失败，尝试使用缓存 ${underlyingTicker}: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		try {
			return await cachedProvider(underlyingTicker);
		} catch {
			return undefined;
		}
	}
}

function makePromptSnapshot(input: {
	id: string;
	contract: TokenizedStockContractRef;
	underlying: TokenizedStockUnderlyingResolved;
	session: TokenizedStockSessionInfo;
	summary: TokenizedStockContextLlmSummary;
	timeframes: Record<string, unknown>;
	referencePrice?: TokenizedEquityReferencePrice;
	items: NewsFeedItem[];
	completedAt: string;
	maxChars: number;
	feedConfigured: boolean;
}): string {
	const lines = [
		`【标的上下文】${input.contract.symbol} / ${input.underlying.ticker}`,
		"说明：上下文只用于方向、事件风险和入场前提判断，不能绕过专用风控或直接触发下单。",
		`快照ID: ${input.id}`,
		`生成时间: ${input.completedAt}`,
		`美东时段: ${input.session.session}`,
		`映射质量: ${input.underlying.mappingQuality}`,
		`长周期方向: ${input.summary.trendDirection}`,
		`新闻方向: ${input.summary.newsDirection}`,
		`整体偏向: ${input.summary.overallBias}`,
		`置信度: ${input.summary.confidence}`,
		`事件风险: ${input.summary.eventRiskLevel}`,
		input.referencePrice
			? `参考价: ${input.referencePrice.price} ${input.referencePrice.currency}`
			: "参考价: unavailable",
		input.feedConfigured ? "" : "新闻源状态: 未配置新闻源",
		`长周期摘要: ${JSON.stringify(input.timeframes)}`,
		input.summary.keyEvents.length
			? `关键事件: ${input.summary.keyEvents.join("；")}`
			: "",
		input.summary.risks.length ? `风险: ${input.summary.risks.join("；")}` : "",
		input.summary.opportunities.length
			? `机会: ${input.summary.opportunities.join("；")}`
			: "",
		`新闻条数: ${input.items.length}`,
		...input.items
			.slice(0, 6)
			.map((item, index) => `${index + 1}. ${item.title}`),
	].filter(Boolean);
	const text = lines.join("\n");
	return text.length > input.maxChars
		? `${text.slice(0, input.maxChars)}...`
		: text;
}

async function insertSnapshot(
	client: Client,
	snapshot: TokenizedStockContextSnapshot,
	startedAt: string,
): Promise<void> {
	await ensureTables(client);
	await client.execute({
		sql: `INSERT INTO tokenized_stock_context_runs (
      id, started_at, completed_at, status, contract_symbol, underlying_ticker,
      underlying_name, mapping_quality, session, trend_direction, news_direction,
      overall_bias, confidence, event_risk_level, timeframes_json, reference_json,
      key_events_json, risks_json, opportunities_json, source_items_json,
      prompt_snapshot, error, created_at
    ) VALUES (?, ?, ?, 'success', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
		args: [
			snapshot.id,
			startedAt,
			snapshot.completedAt,
			snapshot.contractSymbol,
			snapshot.underlyingTicker,
			snapshot.underlyingName,
			snapshot.mappingQuality,
			snapshot.session,
			snapshot.trendDirection,
			snapshot.newsDirection,
			snapshot.overallBias,
			snapshot.confidence,
			snapshot.eventRiskLevel,
			encodeJson(snapshot.timeframes),
			snapshot.referencePrice ? encodeJson(snapshot.referencePrice) : null,
			encodeJson(snapshot.keyEvents),
			encodeJson(snapshot.risks),
			encodeJson(snapshot.opportunities),
			encodeJson(snapshot.sourceItems),
			snapshot.promptSnapshot,
			startedAt,
		],
	});
	for (const item of snapshot.sourceItems) {
		await client.execute({
			sql: `INSERT OR IGNORE INTO tokenized_stock_context_items
        (id, run_id, contract_symbol, title, url, source, published_at, summary, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			args: [
				hashNewsText(`${snapshot.id}:${snapshot.contractSymbol}:${item.url}`),
				snapshot.id,
				snapshot.contractSymbol,
				item.title,
				item.url,
				item.source || null,
				item.publishedAt || null,
				null,
				startedAt,
			],
		});
	}
}

async function insertRunFailure(
	client: Client,
	id: string,
	startedAt: string,
	status: "skipped" | "failed",
	error: string,
): Promise<void> {
	await ensureTables(client);
	await client.execute({
		sql: `INSERT INTO tokenized_stock_context_runs
      (id, started_at, completed_at, status, error, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`,
		args: [id, startedAt, new Date().toISOString(), status, error, startedAt],
	});
}

export async function runTokenizedStockContextScan(
	options: RunTokenizedStockContextOptions = {},
): Promise<TokenizedStockContextRunResult> {
	const client = options.client || dbClient;
	const startedAt = (options.now || new Date()).toISOString();
	const runId = `stock-context-${Date.now()}-${Math.random().toString(16).slice(2)}`;
	const runtimeConfig = await getTokenizedStockContextConfig();
	const config: TokenizedStockContextConfig = {
		...runtimeConfig,
		...options.config,
		underlyingMap: options.config?.underlyingMap || runtimeConfig.underlyingMap,
		underlyingMapRaw:
			options.config?.underlyingMapRaw || runtimeConfig.underlyingMapRaw,
	};
	const settings =
		options.settings || (await getTokenizedStockContractSettings());
	const session =
		options.session || classifyTokenizedStockSession(options.now || new Date());
	if (!config.enabled) {
		await insertRunFailure(client, runId, startedAt, "skipped", "disabled");
		return { id: runId, status: "skipped", message: "美股标的上下文已关闭" };
	}
	if (!settings.watchlist.length) {
		await insertRunFailure(
			client,
			runId,
			startedAt,
			"skipped",
			"empty_watchlist",
		);
		return { id: runId, status: "skipped", message: "watchlist 为空" };
	}
	try {
		const allItems = await fetchAllFeedItems(
			config,
			options.fetchImpl || (fetch as unknown as FetchLike),
			options.now || new Date(),
		);
		const candleClient =
			options.candleClient ||
			((settings.executionMode === "dry_run"
				? createExchangeClient()
				: createExchangeClientForExecutionMode(settings.executionMode)) as
				Pick<IExchangeClient, "getFuturesCandles"> &
				Partial<Pick<IExchangeClient, "getFuturesTicker">>);
		const snapshots: TokenizedStockContextSnapshot[] = [];
		for (const contract of settings.watchlist) {
			const underlying = resolveTokenizedStockUnderlying(
				contract.symbol,
				config.underlyingMap,
			);
			const timeframes = await loadTimeframes(contract, candleClient);
			const items = filterItemsForUnderlying(
				allItems,
				underlying,
				config.maxItemsPerSymbol,
			);
			let referencePrice: TokenizedEquityReferencePrice | undefined;
			if (options.getReferencePrice) {
				referencePrice = await options.getReferencePrice(underlying.ticker).catch(
					() => undefined,
				);
			} else {
				referencePrice = await resolveExchangeIndexReference(
					contract,
					candleClient,
					session,
				).catch(() => undefined);
				if (!referencePrice) {
					referencePrice = await resolveContextReferencePrice(
						underlying.ticker,
					).catch(() => undefined);
				}
			}
			const shouldUseLlm =
				Boolean(options.summarizeContext) ||
				(config.feedUrls.length > 0 && items.length > 0);
			const rawSummary = shouldUseLlm
				? await (
						options.summarizeContext || summarizeTokenizedStockContextWithLlm
					)({
						contract,
						underlying,
						session,
						timeframes,
						referencePrice,
						items,
						config,
					})
				: fallbackSummary({
						timeframes,
						items,
						feedConfigured: config.feedUrls.length > 0,
						mappingQuality: underlying.mappingQuality,
						referencePrice,
					});
			const summary = completeSummaryWithMarketContext(rawSummary, {
				timeframes,
				items,
				feedConfigured: config.feedUrls.length > 0,
				mappingQuality: underlying.mappingQuality,
				referencePrice,
			});
			const completedAt = new Date().toISOString();
			const snapshotId = `${runId}-${contract.symbol}`;
			const promptSnapshot = makePromptSnapshot({
				id: snapshotId,
				contract,
				underlying,
				session,
				summary,
				timeframes,
				referencePrice,
				items,
				completedAt,
				maxChars: config.promptMaxChars,
				feedConfigured: config.feedUrls.length > 0,
			});
			const snapshot: TokenizedStockContextSnapshot = {
				id: snapshotId,
				contractSymbol: contract.symbol,
				underlyingTicker: underlying.ticker,
				underlyingName: underlying.name,
				mappingQuality: underlying.mappingQuality,
				session: session.session,
				...summary,
				timeframes,
				referencePrice,
				sourceItems: items.map((item) => ({
					title: item.title,
					url: item.url,
					source: item.source,
					publishedAt: item.publishedAt,
				})),
				promptSnapshot,
				completedAt,
			};
			await insertSnapshot(client, snapshot, startedAt);
			snapshots.push(snapshot);
		}
		const cutoff = new Date(
			(options.now || new Date()).getTime() - config.retentionDays * 24 * 3_600_000,
		).toISOString();
		await client.execute({
			sql: `DELETE FROM tokenized_stock_context_items
        WHERE run_id IN (SELECT id FROM tokenized_stock_context_runs WHERE created_at < ?)`,
			args: [cutoff],
		});
		await client.execute({
			sql: "DELETE FROM tokenized_stock_context_runs WHERE created_at < ?",
			args: [cutoff],
		});
		return { id: runId, status: "success", snapshots };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		await insertRunFailure(client, runId, startedAt, "failed", message);
		return { id: runId, status: "failed", error: message };
	}
}

function rowToSnapshot(
	row: Record<string, unknown>,
): TokenizedStockContextSnapshot {
	const parsedItems = parseJsonValue(row.source_items_json);
	const sourceItems = Array.isArray(parsedItems)
		? parsedItems.map((item) => {
				const record =
					item && typeof item === "object" && !Array.isArray(item)
						? (item as Record<string, unknown>)
						: {};
				return {
					title: String(record.title || ""),
					url: String(record.url || ""),
					source: record.source ? String(record.source) : undefined,
					publishedAt: record.publishedAt
						? String(record.publishedAt)
						: undefined,
				};
			})
		: [];
	return {
		id: String(row.id),
		contractSymbol: String(row.contract_symbol || ""),
		underlyingTicker: String(row.underlying_ticker || ""),
		underlyingName: String(row.underlying_name || row.underlying_ticker || ""),
		mappingQuality:
			String(row.mapping_quality || "fallback") === "configured"
				? "configured"
				: "fallback",
		session: String(
			row.session || "closed",
		) as TokenizedStockSessionInfo["session"],
		trendDirection: normalizeDirection(row.trend_direction),
		newsDirection: normalizeDirection(row.news_direction),
		overallBias: normalizeBias(row.overall_bias),
		confidence: clampNumber(Number(row.confidence), 0, 1),
		eventRiskLevel: normalizeEventRisk(row.event_risk_level),
		timeframes: jsonObject(row.timeframes_json),
		referencePrice: row.reference_json
			? (jsonObject(
					row.reference_json,
				) as unknown as TokenizedEquityReferencePrice)
			: undefined,
		keyEvents: jsonArray(row.key_events_json),
		risks: jsonArray(row.risks_json),
		opportunities: jsonArray(row.opportunities_json),
		sourceItems,
		promptSnapshot: String(row.prompt_snapshot || ""),
		completedAt: String(row.completed_at || row.created_at || ""),
	};
}

export async function getLatestTokenizedStockContextSnapshot(
	symbol: string,
	client: Client = dbClient,
): Promise<TokenizedStockContextSnapshot | null> {
	await ensureTables(client);
	const normalized = normalizeTokenizedStockContract(symbol);
	if (!normalized.symbol) return null;
	const result = await client.execute({
		sql: `SELECT * FROM tokenized_stock_context_runs
      WHERE status = 'success' AND contract_symbol = ? AND completed_at IS NOT NULL
      ORDER BY completed_at DESC, created_at DESC
      LIMIT 1`,
		args: [normalized.symbol],
	});
	if (!result.rows.length) return null;
	return rowToSnapshot(result.rows[0]);
}

export async function getLatestTokenizedStockContextBySymbols(
	symbols: string[],
	client: Client = dbClient,
): Promise<Record<string, TokenizedStockContextSnapshot>> {
	const out: Record<string, TokenizedStockContextSnapshot> = {};
	for (const symbol of symbols) {
		const snapshot = await getLatestTokenizedStockContextSnapshot(
			symbol,
			client,
		);
		if (snapshot) out[snapshot.contractSymbol] = snapshot;
	}
	return out;
}

export async function getTokenizedStockContextStatus(
	client: Client = dbClient,
): Promise<{
	enabled: boolean;
	config: TokenizedStockContextConfig;
	latestBySymbol: Record<string, TokenizedStockContextSnapshot>;
	lastRun?: {
		id: string;
		status: string;
		startedAt: string;
		completedAt?: string;
		error?: string;
	};
}> {
	const config = await getTokenizedStockContextConfig();
	const settings = await getTokenizedStockContractSettings();
	await ensureTables(client);
	const latestBySymbol = await getLatestTokenizedStockContextBySymbols(
		settings.watchlist.map((item) => item.symbol),
		client,
	);
	const result = await client.execute({
		sql: `SELECT id, status, started_at, completed_at, error
      FROM tokenized_stock_context_runs
      ORDER BY started_at DESC, created_at DESC
      LIMIT 1`,
		args: [],
	});
	const row = result.rows[0] as Record<string, unknown> | undefined;
	return {
		enabled: config.enabled,
		config,
		latestBySymbol,
		lastRun: row
			? {
					id: String(row.id),
					status: String(row.status),
					startedAt: String(row.started_at),
					completedAt: row.completed_at ? String(row.completed_at) : undefined,
					error: row.error ? String(row.error) : undefined,
				}
			: undefined,
	};
}

export function formatTokenizedStockContextForPrompt(
	snapshots: Array<TokenizedStockContextSnapshot | null | undefined>,
): string {
	const blocks = snapshots
		.filter(Boolean)
		.map((snapshot) => snapshot?.promptSnapshot || "")
		.filter(Boolean);
	return blocks.length ? ["【美股标的上下文】", ...blocks].join("\n\n") : "";
}

export function isTokenizedStockContextStale(
	snapshot: TokenizedStockContextSnapshot | null | undefined,
	intervalMinutes: number,
): boolean {
	if (!snapshot?.completedAt) return true;
	const completedAt = Date.parse(snapshot.completedAt);
	if (!Number.isFinite(completedAt)) return true;
	return Date.now() - completedAt > Math.max(5, intervalMinutes) * 2 * 60_000;
}

export const __tokenizedStockContextTesting = {
	ensureTables,
	normalizeSummary,
	resolveContextReferencePrice,
	summarizeCandles,
	filterItemsForUnderlying,
};
