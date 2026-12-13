import { isTokenizedStockModuleEnabled } from "../config/tokenizedStockModule";
import type { MarketSnapshot } from "../scanner/types";
import { scannerEventBus } from "../scanner/utils/eventBus";
import type {
	Instrument,
	TokenizedEquityAutoPolicy,
	TokenizedEquityHealth,
	TokenizedEquityProofOfReserves,
	TokenizedEquityQuote,
	TokenizedEquityReferencePrice,
	TokenizedEquitySystemStatus,
} from "../types/instrument";
import { createLogger } from "../utils/loggerUtils";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";
import { getTokenizedEquityRisk } from "./paperTradingService";
import {
	getReferenceMaxAgeMinutes,
	getReferenceProviderName,
	getStockReferencePrice,
	normalizeUnderlyingSymbol,
} from "./stockReferencePriceProvider";
import { XStocksClient, normalizeTokenizedEquitySymbol } from "./xstocksClient";

const logger = createLogger({ name: "tokenized-equity-sync", level: "info" });

const DEFAULT_WATCHLIST = "AAPLx,NVDAx,SPYx";
const DEFAULT_SYNC_INTERVAL_MS = 60_000;

let syncTimer: NodeJS.Timeout | null = null;
let syncRunning = false;
let syncStarting = false;
let syncGeneration = 0;
let lastSyncStats: {
	running: boolean;
	lastStartedAt?: string;
	lastFinishedAt?: string;
	lastError?: string;
	symbols: number;
	healthy: number;
} = { running: false, symbols: 0, healthy: 0 };

function safeNumber(value: unknown, fallback = 0): number {
	const num = Number(value);
	return Number.isFinite(num) ? num : fallback;
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

async function getRuntimeBoolean(
	key: string,
	fallback: boolean,
): Promise<boolean> {
	const raw = await getRuntimeString(key, process.env[key] || String(fallback));
	const normalized = String(raw).trim().toLowerCase();
	if (["1", "true", "yes", "on", "enabled"].includes(normalized)) return true;
	if (["0", "false", "no", "off", "disabled"].includes(normalized))
		return false;
	return fallback;
}

function gradeValue(grade: string): number {
	const normalized = String(grade || "").toUpperCase();
	if (normalized === "S") return 4;
	if (normalized === "A") return 3;
	if (normalized === "B") return 2;
	if (normalized === "C") return 1;
	return 0;
}

export function gradeMeetsTokenizedAutoMin(
	grade: string,
	minGrade: string,
): boolean {
	return gradeValue(grade) >= gradeValue(minGrade || "S");
}

export async function isTokenizedEquityEnabled(): Promise<boolean> {
	return isTokenizedStockModuleEnabled() && await getRuntimeBoolean("TOKENIZED_EQUITY_ENABLED", false);
}

export async function getTokenizedEquityWatchlist(): Promise<string[]> {
	const raw = await getRuntimeString(
		"TOKENIZED_EQUITY_WATCHLIST",
		process.env.TOKENIZED_EQUITY_WATCHLIST || DEFAULT_WATCHLIST,
	);
	const symbols = String(raw || "")
		.split(/[,\s]+/)
		.map((item) => normalizeTokenizedEquitySymbol(item))
		.filter(Boolean);
	return Array.from(new Set(symbols));
}

export async function getTokenizedEquityAutoPolicy(): Promise<TokenizedEquityAutoPolicy> {
	const referenceMaxAgeMinutes = await getReferenceMaxAgeMinutes();
	const syncIntervalMs = Math.max(
		5_000,
		await getRuntimeNumber(
			"TOKENIZED_EQUITY_SYNC_INTERVAL_MS",
			Number.parseInt(
				process.env.TOKENIZED_EQUITY_SYNC_INTERVAL_MS || "60000",
				10,
			) || DEFAULT_SYNC_INTERVAL_MS,
		),
	);
	const minGrade = String(
		await getRuntimeString(
			"TOKENIZED_EQUITY_AUTO_MIN_GRADE",
			process.env.TOKENIZED_EQUITY_AUTO_MIN_GRADE || "S",
		),
	).toUpperCase();
	return {
		enabled: await getRuntimeBoolean(
			"TOKENIZED_EQUITY_AUTO_PAPER_ENABLED",
			false,
		),
		minGrade: ["S", "A", "B", "C"].includes(minGrade)
			? (minGrade as TokenizedEquityAutoPolicy["minGrade"])
			: "S",
		positionPct: await getRuntimeNumber(
			"TOKENIZED_EQUITY_AUTO_POSITION_PCT",
			Number.parseFloat(
				process.env.TOKENIZED_EQUITY_AUTO_POSITION_PCT || "0.03",
			) || 0.03,
		),
		maxOrderUsdt: await getRuntimeNumber(
			"TOKENIZED_EQUITY_AUTO_MAX_ORDER_USDT",
			Number.parseFloat(
				process.env.TOKENIZED_EQUITY_AUTO_MAX_ORDER_USDT || "100",
			) || 100,
		),
		cooldownMinutes: await getRuntimeNumber(
			"TOKENIZED_EQUITY_AUTO_COOLDOWN_MINUTES",
			Number.parseFloat(
				process.env.TOKENIZED_EQUITY_AUTO_COOLDOWN_MINUTES || "240",
			) || 240,
		),
		watchlist: await getTokenizedEquityWatchlist(),
		referenceProvider: await getReferenceProviderName(),
		referenceMaxAgeMinutes,
		syncEnabled: await getRuntimeBoolean("TOKENIZED_EQUITY_SYNC_ENABLED", true),
		syncIntervalMs,
	};
}

function proofAgeHours(
	proof?: TokenizedEquityProofOfReserves,
): number | undefined {
	if (!proof?.timestamp) return undefined;
	const ts = Date.parse(proof.timestamp);
	if (!Number.isFinite(ts)) return undefined;
	return Math.max(0, (Date.now() - ts) / 3_600_000);
}

function referenceAgeMinutes(
	reference?: TokenizedEquityReferencePrice,
): number | undefined {
	if (!reference?.timestamp) return undefined;
	const ts = Date.parse(reference.timestamp);
	if (!Number.isFinite(ts)) return undefined;
	return Math.max(0, (Date.now() - ts) / 60_000);
}

function extractVolume24h(quote: TokenizedEquityQuote): number {
	const raw = asRecord(quote.raw);
	const priceData = asRecord(raw.priceData);
	return safeNumber(
		priceData.volume24h ??
			priceData.volume ??
			priceData.volumeUsd24h ??
			priceData.turnover24h,
		0,
	);
}

function extractPriceChange24h(quote: TokenizedEquityQuote): number {
	const raw = asRecord(quote.raw);
	const priceData = asRecord(raw.priceData);
	const rawPct =
		priceData.priceChange24hPct ??
		priceData.priceChangePercent24h ??
		priceData.change24hPct ??
		priceData.changePercent24h;
	const value = safeNumber(rawPct, 0);
	return Math.abs(value) > 1 ? value / 100 : value;
}

function buildScannerSnapshot(
	symbol: string,
	quote: TokenizedEquityQuote,
	instrument?: Instrument,
): MarketSnapshot {
	const price = quote.price * Math.max(quote.multiplier || 1, 1);
	const spread = Math.max(price * 0.002, 0);
	return {
		symbol,
		price,
		assetClass: "tokenized_equity_spot",
		instrumentId: quote.instrumentId,
		venue: quote.venue,
		underlyingSymbol:
			instrument?.underlyingSymbol || symbol.replace(/x$/i, "").toUpperCase(),
		tradingMode: "spot",
		volume24h: extractVolume24h(quote),
		priceChange24h: extractPriceChange24h(quote),
		high24h: price,
		low24h: price,
		timestamp: Date.now(),
		bid: price > 0 ? price - spread / 2 : undefined,
		ask: price > 0 ? price + spread / 2 : undefined,
	};
}

export async function getTokenizedEquityReference(
	symbolOrUnderlying: string,
): Promise<TokenizedEquityReferencePrice> {
	const raw = String(symbolOrUnderlying || "").trim();
	const symbol = /x$/i.test(raw) ? normalizeTokenizedEquitySymbol(raw) : "";
	const underlying = normalizeUnderlyingSymbol(
		symbol ? symbol.replace(/x$/i, "") : raw,
	);
	return getStockReferencePrice(underlying, {
		allowCached: true,
		maxAgeMinutes: await getReferenceMaxAgeMinutes(),
	});
}

export async function getTokenizedEquityHealth(
	symbol?: string,
): Promise<TokenizedEquityHealth[]> {
	const symbols = symbol
		? [normalizeTokenizedEquitySymbol(symbol)]
		: await getTokenizedEquityWatchlist();
	const client = await XStocksClient.create();
	const healthItems: TokenizedEquityHealth[] = [];
	for (const item of symbols.filter(Boolean)) {
		const underlyingSymbol = normalizeUnderlyingSymbol(item.replace(/x$/i, ""));
		let quote: TokenizedEquityQuote | undefined;
		let proof: TokenizedEquityProofOfReserves | undefined;
		let reference: TokenizedEquityReferencePrice | undefined;
		let systemStatus: TokenizedEquitySystemStatus | undefined;
		const reasons: string[] = [];
		const warnings: string[] = [];
		try {
			quote = await client.getQuote(item);
		} catch (error) {
			reasons.push(
				`xStocks 报价获取失败: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		try {
			proof = await client.getProofOfReserves(item);
		} catch (error) {
			reasons.push(
				`储备证明获取失败: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		try {
			systemStatus = await client.getSystemStatus(item);
		} catch (error) {
			warnings.push(
				`系统状态获取失败: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		try {
			reference = await getTokenizedEquityReference(item);
		} catch (error) {
			reasons.push(
				`底层参考价获取失败: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		let riskReasons = reasons;
		let riskWarnings = warnings;
		let xStockComparablePrice: number | undefined;
		let priceDeviationPct: number | undefined;
		if (quote) {
			try {
				const risk = await getTokenizedEquityRisk({
					symbol: item,
					amountUsdt: 0,
					quote,
					proof,
					reference,
					executionMode: "auto",
					requireFreshReference: true,
				});
				riskReasons = [...reasons, ...risk.reasons];
				riskWarnings = [...warnings, ...risk.warnings];
				xStockComparablePrice = risk.xStockComparablePrice;
				priceDeviationPct = risk.priceDeviationPct;
			} catch (error) {
				riskReasons = [
					...reasons,
					`风控计算失败: ${error instanceof Error ? error.message : String(error)}`,
				];
			}
		}
		if (
			systemStatus?.status === "halted" ||
			systemStatus?.status === "restricted"
		) {
			riskReasons.push("xStocks 系统状态不可交易");
		}
		healthItems.push({
			symbol: item,
			underlyingSymbol,
			quote,
			proof,
			reference,
			systemStatus,
			xStockComparablePrice,
			priceDeviationPct,
			referenceAgeMinutes: referenceAgeMinutes(reference),
			proofAgeHours: proofAgeHours(proof),
			allowedForAutoPaper: riskReasons.length === 0,
			reasons: Array.from(new Set(riskReasons)),
			warnings: Array.from(new Set(riskWarnings)),
			updatedAt: new Date().toISOString(),
		});
	}
	return healthItems;
}

export async function syncTokenizedEquityData(
	options: {
		symbols?: string[];
		emitSnapshots?: boolean;
		force?: boolean;
	} = {},
): Promise<TokenizedEquityHealth[]> {
	if (!isTokenizedStockModuleEnabled()) return [];
	const enabled = await isTokenizedEquityEnabled();
	const policy = await getTokenizedEquityAutoPolicy();
	if (!options.force && (!enabled || !policy.syncEnabled)) {
		return [];
	}
	const symbols = (options.symbols?.length ? options.symbols : policy.watchlist)
		.map((item) => normalizeTokenizedEquitySymbol(item))
		.filter(Boolean);
	lastSyncStats = {
		...lastSyncStats,
		running: true,
		lastStartedAt: new Date().toISOString(),
		symbols: symbols.length,
	};
	const client = await XStocksClient.create();
	const snapshots: MarketSnapshot[] = [];
	const healthItems: TokenizedEquityHealth[] = [];
	try {
		await client.listAssets({ pageSize: 100, pageLimit: 5 }).catch(() => []);
		for (const symbol of symbols) {
			let instrument: Instrument | undefined;
			try {
				instrument = await client.getAsset(symbol);
			} catch {}
			const health = await getTokenizedEquityHealth(symbol);
			healthItems.push(...health);
			const quote = health[0]?.quote;
			if (quote && quote.price > 0) {
				snapshots.push(buildScannerSnapshot(symbol, quote, instrument));
			}
		}
		if (options.emitSnapshots !== false && snapshots.length > 0) {
			scannerEventBus.emit("market:snapshots", snapshots);
		}
		lastSyncStats = {
			running: false,
			lastStartedAt: lastSyncStats.lastStartedAt,
			lastFinishedAt: new Date().toISOString(),
			symbols: symbols.length,
			healthy: healthItems.filter((item) => item.allowedForAutoPaper).length,
		};
		return healthItems;
	} catch (error) {
		lastSyncStats = {
			...lastSyncStats,
			running: false,
			lastFinishedAt: new Date().toISOString(),
			lastError: error instanceof Error ? error.message : String(error),
		};
		throw error;
	}
}

export function getTokenizedEquitySyncStats() {
	return { ...lastSyncStats, scheduled: Boolean(syncTimer) };
}

export function startTokenizedEquityDataSync() {
	if (!isTokenizedStockModuleEnabled()) return;
	if (syncTimer || syncStarting) return;
	syncStarting = true;
	const generation = ++syncGeneration;
	void getTokenizedEquityAutoPolicy()
		.then(async (policy) => {
			if (generation !== syncGeneration || syncTimer) return;
			const enabled = await isTokenizedEquityEnabled();
            if (generation !== syncGeneration) return;
			if (!enabled || !policy.syncEnabled) {
				lastSyncStats = {
					...lastSyncStats,
					running: false,
					symbols: policy.watchlist.length,
				};
				return;
			}
			const runSync = () => {
				if (syncRunning) return;
				syncRunning = true;
				void syncTokenizedEquityData()
					.catch((error) => {
						logger.warn(
							`代币化股票同步失败: ${
								error instanceof Error ? error.message : String(error)
							}`,
						);
					})
					.finally(() => {
						syncRunning = false;
					});
			};
			syncTimer = setInterval(
				runSync,
				Math.max(5_000, policy.syncIntervalMs || DEFAULT_SYNC_INTERVAL_MS),
			);
			runSync();
		})
		.catch((error) => {
			logger.warn(
				`代币化股票同步启动失败: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		})
		.finally(() => {
			syncStarting = false;
		});
}

export function stopTokenizedEquityDataSync() {
	syncStarting = false;
	syncGeneration += 1;
	if (syncTimer) {
		clearInterval(syncTimer);
		syncTimer = null;
	}
}

export function restartTokenizedEquityDataSync() {
	stopTokenizedEquityDataSync();
	startTokenizedEquityDataSync();
}
