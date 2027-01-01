import { getExchangeCapabilities } from "../exchangeCapabilities";
import { gatePublicRestBaseUrl } from "../gateEndpointConfig";
import { getOkxRestBaseUrl } from "../okxEndpointConfig";
import { okxFetch } from "../okxHttpFetch";
import {
	exchangeRateLimiter,
	isExchangeEndpointCoolingDown,
	noteExchangeRateLimit,
} from "../exchangeRateLimiter";
import { marketBoardRealtimeHub } from "./realtimeHub";
import type { MarketBoardExchange } from "./types";

/**
 * Budget-governed 3-venue Open Interest sampling & raw public sentiment feeds (v2 Section 5.3).
 *
 * Strictly isolated from trading clients (`binanceClient` / `okxClient` / `gateClient`):
 * - Uses public-only unauthenticated HTTP endpoints
 * - Every upstream request reserves local board budget AND passes spare shared rate-limiter checks
 * - Propagates HTTP 429/418 back to `noteExchangeRateLimit` & `marketBoardRealtimeHub.markDegraded`
 * - Background Binance OI sampling strictly requires an active viewer lease (`activeLeases > 0`)
 * - NEVER fabricates missing metrics (never substitutes account ratio for position ratio, never
 *   invents buy/sell volumes from ratios, explicitly reports granularity & coverage denominator)
 */

const BINANCE_PUBLIC_BASE = "https://fapi.binance.com";
const OI_SAMPLE_TTL_MS = 60_000;
export const BINANCE_OI_MAX_AGE_MS = OI_SAMPLE_TTL_MS * 3;
const SENTIMENT_TTL_MS = 60_000;
const BINANCE_OI_POOL_CAP = 50;
const BINANCE_OI_MAX_PER_TICK = 5;

export interface BinanceOiSampleEntry {
	symbol: string;
	contract: string;
	openInterestBase: number;
	openInterestUsd: number | null;
	observedAt: number;
	sampledAt: number;
}

export interface BinanceOiCoverageSummary {
	mode: "top_n_sampled";
	poolCap: number;
	denominatorCount: number;
	sampledCount: number;
	coveragePct: number;
	newestAgeMs: number | null;
	oldestAgeMs: number | null;
	degradedReason: string | null;
}

export type SentimentMetricKey =
	| "globalAccountRatio"
	| "topAccountRatio"
	| "topPositionRatio"
	| "takerBuySellRatio";

export interface SentimentMetricValue {
	key: SentimentMetricKey;
	value: number | null;
	period: string;
	granularity: "contract" | "currency";
	sourceEndpoint: string;
	unit: "ratio";
	observedAt: number | null;
	status: "ok" | "unavailable" | "budget_shed";
	reason: string | null;
}

export interface SymbolSentimentReport {
	exchange: MarketBoardExchange;
	symbol: string;
	asOf: number;
	degradedReason: string | null;
	metrics: SentimentMetricValue[];
}

type PublicFetchFn = (url: string, exchange: MarketBoardExchange, timeoutMs?: number) => Promise<any>;

let customEnrichmentFetch: PublicFetchFn | null = null;
const binanceOiSamples = new Map<string, BinanceOiSampleEntry>();
let lastOiPool: string[] = [];
let binanceOiCursor = 0;
let binanceOiRevision = 0;
let lastOiDegradedReason: string | null = null;
const sentimentCache = new Map<string, { report: SymbolSentimentReport; fetchedAt: number }>();

export function setEnrichmentTestOverride(fn: PublicFetchFn | null): void {
	customEnrichmentFetch = fn;
	clearEnrichmentCaches();
}

export function clearEnrichmentCaches(): void {
	if (binanceOiSamples.size > 0) binanceOiRevision++;
	binanceOiSamples.clear();
	lastOiPool = [];
	binanceOiCursor = 0;
	lastOiDegradedReason = null;
	sentimentCache.clear();
}

export function getBinanceOiRevision(): number {
	return binanceOiRevision;
}

function isVenueCoolingDown(exchange: MarketBoardExchange): boolean {
	return (
		isExchangeEndpointCoolingDown("ticker", exchange)
		|| isExchangeEndpointCoolingDown("openInterest", exchange)
		|| isExchangeEndpointCoolingDown("funding", exchange)
	);
}

async function fetchJsonPublic(
	url: string,
	exchange: MarketBoardExchange,
	group: "openInterest" | "ticker" = "openInterest",
	timeoutMs = 6_000,
): Promise<any> {
	if (customEnrichmentFetch) return customEnrichmentFetch(url, exchange, timeoutMs);
	const doFetch = exchange === "okx" ? okxFetch : fetch;
	const res = await doFetch(url, {
		method: "GET",
		headers: { "Content-Type": "application/json" },
		signal: AbortSignal.timeout(timeoutMs),
	});
	if (res.status === 429 || res.status === 418) {
		marketBoardRealtimeHub.markDegraded(exchange, `http_${res.status}`);
		noteExchangeRateLimit(group, new Error(`HTTP ${res.status}`), exchange, res.headers);
	}
	if (!res.ok) throw new Error(`${exchange} HTTP ${res.status}`);
	return res.json();
}

function finiteNum(v: unknown): number | null {
	if (typeof v === "number") return Number.isFinite(v) ? v : null;
	if (typeof v === "string" && v.trim() !== "") {
		const n = Number(v);
		return Number.isFinite(n) ? n : null;
	}
	return null;
}

/**
 * Budget-bounded Top-50 Binance OI rotation sampler.
 * Strictly requires an active viewer lease unless `requireActiveLease: false` is passed in unit tests.
 */
export async function refreshBinanceTopOiSamples(
	topVolumeContracts: ReadonlyArray<{ symbol: string; contract: string; refPrice: number }>,
	opts: {
		budgetUsed: number;
		budgetLimit: number;
		coolingDown: boolean;
		requireActiveLease?: boolean;
		reserveWeight?: (weight: number) => boolean;
		now?: number;
	},
): Promise<BinanceOiCoverageSummary> {
	const now = opts.now ?? Date.now();
	const pool = topVolumeContracts.slice(0, BINANCE_OI_POOL_CAP);
	const poolSymbols = [...new Set(pool.map(item => item.symbol))];
	lastOiPool = poolSymbols;

	let pruned = false;
	for (const [k, entry] of binanceOiSamples.entries()) {
		if (now - entry.sampledAt > BINANCE_OI_MAX_AGE_MS) {
			binanceOiSamples.delete(k);
			pruned = true;
		}
	}
	if (pruned) binanceOiRevision++;

	const cooling = opts.coolingDown || isVenueCoolingDown("binance");
	const requireLease = opts.requireActiveLease !== false;
	const allowed = marketBoardRealtimeHub.isOptionalEnrichmentAllowed(
		"binance",
		opts.budgetUsed,
		opts.budgetLimit,
		cooling,
		{ requireActiveLease: requireLease },
	);
	if (!allowed) {
		lastOiDegradedReason = requireLease && !marketBoardRealtimeHub.hasActiveLease("binance")
			? "no_active_lease"
			: cooling
				? "rate_limit_cooldown"
				: "budget_shed";
		return buildBinanceOiCoverage(poolSymbols, now, lastOiDegradedReason);
	}

	lastOiDegradedReason = null;
	let sampledThisRound = 0;
	for (let step = 0; step < pool.length && sampledThisRound < BINANCE_OI_MAX_PER_TICK; step++) {
		if (requireLease && !marketBoardRealtimeHub.hasActiveLease("binance")) {
			lastOiDegradedReason = "no_active_lease";
			break;
		}
		const idx = (binanceOiCursor + step) % pool.length;
		const item = pool[idx];
		const existing = binanceOiSamples.get(item.symbol);
		if (existing && now - existing.sampledAt < OI_SAMPLE_TTL_MS) continue;
		if (opts.reserveWeight && !opts.reserveWeight(1)) {
			lastOiDegradedReason = "budget_shed";
			break;
		}
		if (!customEnrichmentFetch && !exchangeRateLimiter.tryAcquireSparePublic("binance", "openInterest", 1)) {
			lastOiDegradedReason = "spare_budget_exhausted";
			break;
		}
		try {
			const raw = await fetchJsonPublic(
				`${BINANCE_PUBLIC_BASE}/fapi/v1/openInterest?symbol=${encodeURIComponent(item.contract)}`,
				"binance",
				"openInterest",
			);
			const baseQty = finiteNum(raw?.openInterest);
			// Cache expiry uses the OI event clock. Keep local request time
			// separate so an old observation never increases the polling rate.
			const receivedAt = opts.now ?? Date.now();
			const eventAt = raw?.time == null ? receivedAt : finiteNum(raw.time);
			const observedAt = eventAt && eventAt <= receivedAt + 5_000 ? Math.min(eventAt, receivedAt) : 0;
			const cached = binanceOiSamples.get(item.symbol);
			if (cached) cached.sampledAt = Math.max(cached.sampledAt, now);
			if (baseQty !== null && baseQty >= 0 && observedAt > 0 &&
				(raw?.symbol == null || raw.symbol === item.contract) &&
				observedAt > (cached?.observedAt ?? 0)) {
				const usd = item.refPrice > 0 ? Number((baseQty * item.refPrice).toFixed(2)) : null;
				binanceOiSamples.set(item.symbol, {
					symbol: item.symbol,
					contract: item.contract,
					openInterestBase: baseQty,
					openInterestUsd: Number.isFinite(usd) ? usd : null,
					observedAt,
					sampledAt: now,
				});
				binanceOiRevision++;
			}
			sampledThisRound++;
		} catch {
			lastOiDegradedReason = "upstream_partial_error";
			break;
		}
	}
	if (pool.length > 0) binanceOiCursor = (binanceOiCursor + Math.max(1, sampledThisRound)) % pool.length;
	return buildBinanceOiCoverage(poolSymbols, opts.now ?? Date.now(), lastOiDegradedReason);
}

function buildBinanceOiCoverage(
	pool: readonly string[],
	now: number,
	degradedReason: string | null,
): BinanceOiCoverageSummary {
	let sampledCount = 0;
	let newestTs = 0;
	let oldestTs = Infinity;
	for (const sym of pool) {
		const entry = getBinanceOiSample(sym, now);
		if (entry) {
			sampledCount++;
			if (entry.observedAt > newestTs) newestTs = entry.observedAt;
			if (entry.observedAt < oldestTs) oldestTs = entry.observedAt;
		}
	}
	const denominatorCount = pool.length;
	return {
		mode: "top_n_sampled",
		poolCap: BINANCE_OI_POOL_CAP,
		denominatorCount,
		sampledCount,
		coveragePct: denominatorCount > 0 ? Number(((sampledCount / denominatorCount) * 100).toFixed(1)) : 0,
		newestAgeMs: sampledCount > 0 ? Math.max(0, now - newestTs) : null,
		oldestAgeMs: sampledCount > 0 && Number.isFinite(oldestTs) ? Math.max(0, now - oldestTs) : null,
		degradedReason,
	};
}

export function getBinanceOiSample(symbol: string, now = Date.now()): BinanceOiSampleEntry | null {
	const entry = binanceOiSamples.get(String(symbol || "").toUpperCase());
	if (!entry || entry.observedAt > now || now - entry.observedAt > BINANCE_OI_MAX_AGE_MS) return null;
	return entry;
}

export function getBinanceOiCoverageSnapshot(now = Date.now()): BinanceOiCoverageSummary {
	return buildBinanceOiCoverage(lastOiPool, now, lastOiDegradedReason);
}

/**
 * On-demand 3-venue raw public sentiment reader (v2 Section 5.3).
 * Every upstream request strictly reserves local board budget & checks spare shared rate-limiter!
 * - Binance: separate official public ratio endpoints (contract granularity)
 * - OKX: Rubik public endpoints explicitly distinguishing contract vs currency granularity
 * - Gate: single coalesced `/api/v4/futures/usdt/contract_stats` call
 */
export async function fetchPublicSymbolSentiment(
	exchange: MarketBoardExchange,
	symbol: string,
	opts: {
		period?: "5m" | "15m" | "1h";
		budgetUsed: number;
		budgetLimit: number;
		reserveWeight?: (weight: number) => boolean;
		now?: number;
	},
): Promise<SymbolSentimentReport> {
	const now = opts.now ?? Date.now();
	const period = opts.period ?? "15m";
	const base = String(symbol || "").trim().toUpperCase().replace(/[-_]?USDT$/i, "");
	const caps = getExchangeCapabilities(exchange).marketBoardFeed;
	const cacheKey = `${exchange}:${base}:${period}`;
	const cached = sentimentCache.get(cacheKey);
	if (cached && now - cached.fetchedAt < SENTIMENT_TTL_MS) {
		return cached.report;
	}

	const coolingDown = isVenueCoolingDown(exchange);
	if (!marketBoardRealtimeHub.isOptionalEnrichmentAllowed(exchange, opts.budgetUsed, opts.budgetLimit, coolingDown, {
		requireActiveLease: false, // explicit on-demand user lookup
	})) {
		const shedReason = coolingDown ? "rate_limit_cooldown" : "budget_shed";
		return {
			exchange,
			symbol: base,
			asOf: now,
			degradedReason: shedReason,
			metrics: caps.sentimentMetrics.map((m) => ({
				key: m.key,
				value: null,
				period,
				granularity: m.granularity,
				sourceEndpoint: m.sourceEndpoint,
				unit: m.unit,
				observedAt: null,
				status: "budget_shed",
				reason: shedReason,
			})),
		};
	}

	const tryReserveOne = (): string | null => {
		if (opts.reserveWeight && !opts.reserveWeight(1)) return "budget_shed";
		if (!customEnrichmentFetch && !exchangeRateLimiter.tryAcquireSparePublic(exchange, "openInterest", 1)) {
			return "spare_budget_exhausted";
		}
		return null;
	};

	const metrics: SentimentMetricValue[] = [];
	if (exchange === "binance") {
		const binanceSym = `${base}USDT`;
		const endpoints: Array<{ key: SentimentMetricKey; path: string; field: string }> = [
			{ key: "globalAccountRatio", path: "/futures/data/globalLongShortAccountRatio", field: "longShortRatio" },
			{ key: "topAccountRatio", path: "/futures/data/topLongShortAccountRatio", field: "longShortRatio" },
			{ key: "topPositionRatio", path: "/futures/data/topLongShortPositionRatio", field: "longShortRatio" },
			{ key: "takerBuySellRatio", path: "/futures/data/takerlongshortRatio", field: "buySellRatio" },
		];
		await Promise.all(
			endpoints.map(async (ep) => {
				const spec = caps.sentimentMetrics.find((m) => m.key === ep.key)!;
				const denied = tryReserveOne();
				if (denied) {
					metrics.push({
						key: ep.key,
						value: null,
						period,
						granularity: spec.granularity,
						sourceEndpoint: spec.sourceEndpoint,
						unit: "ratio",
						observedAt: null,
						status: "budget_shed",
						reason: denied,
					});
					return;
				}
				try {
					const arr = await fetchJsonPublic(
						`${BINANCE_PUBLIC_BASE}${ep.path}?symbol=${encodeURIComponent(binanceSym)}&period=${encodeURIComponent(period)}&limit=1`,
						"binance",
						"openInterest",
					);
					const latest = Array.isArray(arr) ? arr[arr.length - 1] : null;
					const val = finiteNum(latest?.[ep.field]);
					const ts = finiteNum(latest?.timestamp);
					metrics.push({
						key: ep.key,
						value: val,
						period,
						granularity: spec.granularity,
						sourceEndpoint: spec.sourceEndpoint,
						unit: "ratio",
						observedAt: ts,
						status: val !== null ? "ok" : "unavailable",
						reason: val !== null ? null : "empty_upstream_sample",
					});
				} catch {
					metrics.push({
						key: ep.key,
						value: null,
						period,
						granularity: spec.granularity,
						sourceEndpoint: spec.sourceEndpoint,
						unit: "ratio",
						observedAt: null,
						status: "unavailable",
						reason: "upstream_unavailable",
					});
				}
			}),
		);
	} else if (exchange === "gate") {
		const contract = `${base}_USDT`;
		const interval = period === "1h" ? "1h" : period === "15m" ? "15m" : "5m";
		const denied = tryReserveOne();
		if (denied) {
			return {
				exchange,
				symbol: base,
				asOf: now,
				degradedReason: denied,
				metrics: caps.sentimentMetrics.map((m) => ({
					key: m.key,
					value: null,
					period: interval,
					granularity: m.granularity,
					sourceEndpoint: m.sourceEndpoint,
					unit: m.unit,
					observedAt: null,
					status: "budget_shed",
					reason: denied,
				})),
			};
		}
		let latest: Record<string, unknown> | null = null;
		let fetchFailed = false;
		try {
			const baseUrl = gatePublicRestBaseUrl(false);
			const arr = await fetchJsonPublic(
				`${baseUrl}/api/v4/futures/usdt/contract_stats?contract=${encodeURIComponent(contract)}&interval=${encodeURIComponent(interval)}&limit=1`,
				"gate",
				"openInterest",
			);
			latest = Array.isArray(arr) && arr.length > 0 ? arr[arr.length - 1] : null;
		} catch {
			fetchFailed = true;
		}
		const mapping: Array<{ key: SentimentMetricKey; field: string }> = [
			{ key: "globalAccountRatio", field: "lsr_account" },
			{ key: "topAccountRatio", field: "top_lsr_account" },
			{ key: "topPositionRatio", field: "top_lsr_size" },
			{ key: "takerBuySellRatio", field: "lsr_taker" },
		];
		const rawTime = finiteNum(latest?.time);
		const obsMs = rawTime ? (rawTime < 1e12 ? rawTime * 1000 : rawTime) : null;
		for (const item of mapping) {
			const spec = caps.sentimentMetrics.find((m) => m.key === item.key)!;
			const val = latest ? finiteNum(latest[item.field]) : null;
			metrics.push({
				key: item.key,
				value: val,
				period: interval,
				granularity: spec.granularity,
				sourceEndpoint: spec.sourceEndpoint,
				unit: "ratio",
				observedAt: val !== null ? obsMs : null,
				status: val !== null ? "ok" : "unavailable",
				reason: val !== null ? null : fetchFailed ? "upstream_unavailable" : "field_not_provided",
			});
		}
	} else {
		const okxBase = getOkxRestBaseUrl();
		const instId = `${base}-USDT-SWAP`;
		const okxPeriod = period === "1h" ? "1H" : period === "15m" ? "15m" : "5m";
		const calls: Array<{
			key: SentimentMetricKey;
			url: string;
			parse: (row: any) => { val: number | null; ts: number | null };
		}> = [
			{
				key: "globalAccountRatio",
				url: `${okxBase}/api/v5/rubik/stat/contracts/long-short-account-ratio?ccy=${encodeURIComponent(base)}&period=${encodeURIComponent(okxPeriod)}`,
				parse: (r) => ({ ts: finiteNum(Array.isArray(r) ? r[0] : r?.ts), val: finiteNum(Array.isArray(r) ? r[1] : r?.longShortAcctRatio) }),
			},
			{
				key: "topAccountRatio",
				url: `${okxBase}/api/v5/rubik/stat/contracts/long-short-account-ratio-contract-top-trader?instId=${encodeURIComponent(instId)}&period=${encodeURIComponent(okxPeriod)}`,
				parse: (r) => ({ ts: finiteNum(Array.isArray(r) ? r[0] : r?.ts), val: finiteNum(Array.isArray(r) ? r[1] : r?.longShortAcctRatio) }),
			},
			{
				key: "topPositionRatio",
				url: `${okxBase}/api/v5/rubik/stat/contracts/long-short-position-ratio-contract-top-trader?instId=${encodeURIComponent(instId)}&period=${encodeURIComponent(okxPeriod)}`,
				parse: (r) => ({ ts: finiteNum(Array.isArray(r) ? r[0] : r?.ts), val: finiteNum(Array.isArray(r) ? r[1] : r?.longShortPosRatio) }),
			},
			{
				key: "takerBuySellRatio",
				url: `${okxBase}/api/v5/rubik/stat/taker-volume?ccy=${encodeURIComponent(base)}&instType=CONTRACTS&period=${encodeURIComponent(okxPeriod)}`,
				parse: (r) => {
					const sell = finiteNum(Array.isArray(r) ? r[1] : r?.sellVol);
					const buy = finiteNum(Array.isArray(r) ? r[2] : r?.buyVol);
					return {
						ts: finiteNum(Array.isArray(r) ? r[0] : r?.ts),
						val: buy !== null && sell !== null && sell > 0 ? Number((buy / sell).toFixed(4)) : null,
					};
				},
			},
		];
		await Promise.all(
			calls.map(async (cSpec) => {
				const capSpec = caps.sentimentMetrics.find((m) => m.key === cSpec.key)!;
				const denied = tryReserveOne();
				if (denied) {
					metrics.push({
						key: cSpec.key,
						value: null,
						period: okxPeriod,
						granularity: capSpec.granularity,
						sourceEndpoint: capSpec.sourceEndpoint,
						unit: "ratio",
						observedAt: null,
						status: "budget_shed",
						reason: denied,
					});
					return;
				}
				try {
					const json = await fetchJsonPublic(cSpec.url, "okx", "openInterest");
					const rows = Array.isArray(json?.data) ? json.data : [];
					const parsed = rows.length > 0 ? cSpec.parse(rows[0]) : { val: null, ts: null };
					metrics.push({
						key: cSpec.key,
						value: parsed.val,
						period: okxPeriod,
						granularity: capSpec.granularity,
						sourceEndpoint: capSpec.sourceEndpoint,
						unit: "ratio",
						observedAt: parsed.ts,
						status: parsed.val !== null ? "ok" : "unavailable",
						reason: parsed.val !== null ? null : "empty_upstream_sample",
					});
				} catch {
					metrics.push({
						key: cSpec.key,
						value: null,
						period: okxPeriod,
						granularity: capSpec.granularity,
						sourceEndpoint: capSpec.sourceEndpoint,
						unit: "ratio",
						observedAt: null,
						status: "unavailable",
						reason: "upstream_unavailable",
					});
				}
			}),
		);
	}

	const orderIdx = new Map(caps.sentimentMetrics.map((m, i) => [m.key, i]));
	metrics.sort((a, b) => (orderIdx.get(a.key) ?? 99) - (orderIdx.get(b.key) ?? 99));

	const report: SymbolSentimentReport = {
		exchange,
		symbol: base,
		asOf: now,
		degradedReason: metrics.every((m) => m.status !== "ok")
			? (metrics.some((m) => m.status === "budget_shed") ? "budget_shed" : "all_metrics_unavailable")
			: null,
		metrics,
	};
	if (sentimentCache.size >= 120) {
		const oldest = sentimentCache.keys().next().value;
		if (oldest !== undefined) sentimentCache.delete(oldest);
	}
	sentimentCache.set(cacheKey, { report, fetchedAt: now });
	return report;
}
