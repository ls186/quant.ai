import { timedRequest, withConsumer } from "../../marketDiscovery/cost";
import { getExchangeCapabilities } from "../exchangeCapabilities";
import { readOptionsMacroContext } from "../optionsMacroService";
import { getUsEquitySector } from "../tokenizedStockContractConfig";
import { cryptoContractKind, shouldIncludeInScannerUniverse } from "../../system/tradableUniverse";
import {
	isExchangeEndpointCoolingDown,
	noteExchangeRateLimit,
	publicWeight,
	exchangeRateLimiter,
} from "../exchangeRateLimiter";
import { gatePublicRestBaseUrl } from "../gateEndpointConfig";
import { getOkxRestBaseUrl, getOkxRestFallbackBaseUrls } from "../okxEndpointConfig";
import { okxFetch } from "../okxHttpFetch";
import type { FundingRateHistoryPoint } from "../exchangeClient";
import { quoteTurnover } from "../../scanner/utils/liquidityEvidence";
import { peekExistingScannerSeries } from "../../scanner/marketScanner";
import {
	BINANCE_OI_MAX_AGE_MS,
	clearEnrichmentCaches,
	getBinanceOiCoverageSnapshot,
	getBinanceOiRevision,
	getBinanceOiSample,
	refreshBinanceTopOiSamples,
} from "./enrichmentFeeds";
import { MAX_FUNDING_AGE_MS, MAX_QUOTE_AGE_MS, recent } from "./crossPairs";
import { classifyFieldFreshness, marketBoardRealtimeHub } from "./realtimeHub";
import { buildInstrumentRef } from "./selectionStore";
import type { MarketBoardExchange, MarketBoardRow, VenueFeedHealth } from "./types";

const BINANCE_PUBLIC_BASE = "https://fapi.binance.com";
const TICKER_TTL_MS = 10_000;
const BINANCE_TICKER_TTL_MS = 20_000;
export { MAX_LEG_SKEW_MS, MAX_FUNDING_AGE_MS, MAX_QUOTE_AGE_MS, recent } from "./crossPairs";
function eventTime(value: unknown, received: number) {
	const ts = num(value);
	if (!ts || ts <= 0) return 0;
	const ms = ts < 1e12 ? ts * 1000 : ts;
	return ms > received + 5_000 ? 0 : Math.min(received, ms);
}

const DERIVATIVE_TTL_MS = 30_000;
const META_TTL_MS = 15 * 60_000;
const FAILURE_COOLDOWN_MS = 12_000;
const HISTORY_BUCKET_MS = 30_000;
const HISTORY_MAX_POINTS = 140; // ~70 minutes
const HISTORY_MAX_KEYS = 3_000;

export interface RawVenueSnapshot {
	exchange: MarketBoardExchange;
	rows: MarketBoardRow[];
	equities?: MarketBoardRow[];
	health: VenueFeedHealth;
}

interface CacheBucket<T> {
	value: T;
	fetchedAt: number;
	ttlMs: number;
}

interface HistoryPoint {
	ts: number;
	price: number;
}

type FetchJsonFn = (url: string, exchange: MarketBoardExchange, timeoutMs?: number) => Promise<any>;

let customFetchOverride: FetchJsonFn | null = null;
let customSnapshotOverride: ((exchange: MarketBoardExchange) => Promise<RawVenueSnapshot>) | null = null;

export function setMarketBoardTestOverrides(overrides?: {
	fetchJson?: FetchJsonFn | null;
	snapshot?: ((exchange: MarketBoardExchange) => Promise<RawVenueSnapshot>) | null;
}): void {
	customFetchOverride = overrides?.fetchJson ?? null;
	customSnapshotOverride = overrides?.snapshot ?? null;
	clearMarketBoardFeedCaches();
}

const cacheStore = new Map<string, CacheBucket<any>>();
const seriesStore = new Map<string, CacheBucket<any>>();
const inflightStore = new Map<string, Promise<any>>();
const failCooldownStore = new Map<string, { until: number; error: string; issue: VenueFeedHealth["issue"] }>();
const rollingHistory = new Map<string, HistoryPoint[]>();
// Keep only the latest normalized version for each venue. HTTP payloads are
// already coalesced by cachedRead, including when many SSE timers fire at once.
type Version = { fetchedAt: number; stale: boolean; issue?: VenueFeedHealth["issue"] };
const loading = new Map<MarketBoardExchange, Promise<RawVenueSnapshot>>();
const normalized = new Map<MarketBoardExchange, { key: string; expiresAt: number; snapshot: RawVenueSnapshot }>();
function versionOf(...sources: Version[]) {
	return sources.map(s => s.stale ? s.issue ?? "-" : s.fetchedAt).join("/");
}

function publish(snapshot: RawVenueSnapshot, key: string, expiresAt = Infinity) {
	const { exchange, health } = snapshot;
	venueHealthMap[exchange] = health;
	// Clear the board's transient HTTP diagnostics only after a healthy refresh.
	// The shared exchange limiter owns its cooldown and is never reset here.
	if (health.ok && !health.stale && !health.coolingDown && health.issue !== "upstream_limit") {
		marketBoardRealtimeHub.clearDegraded(exchange, "http_429");
		marketBoardRealtimeHub.clearDegraded(exchange, "http_418");
	}
	const coverage = {
		at: Date.now(), denominatorCount: snapshot.rows.length, currentUsdCount: 0,
		currentBaseCount: 0, usdChange15mCount: 0, baseChange15mCount: 0,
	};
	for (const row of [...snapshot.rows, ...(snapshot.equities ?? [])]) {
		if (row.assetClass === "crypto_perp" && row.oiAt != null) {
			expiresAt = Math.min(expiresAt, row.oiAt + oiAgeLimit[exchange] + 1);
			if (row.openInterestUsd != null) coverage.currentUsdCount++;
			if (row.openInterestBase != null) coverage.currentBaseCount++;
			if (row.oiChange15mPct != null) coverage.usdChange15mCount++;
			if (row.oiBaseChange15mPct != null) coverage.baseChange15mCount++;
		}
		expiresAt = Math.min(expiresAt, row.observedAt + MAX_QUOTE_AGE_MS,
			(row.bookAt ?? Infinity) + MAX_QUOTE_AGE_MS, (row.fundingAt ?? Infinity) + MAX_FUNDING_AGE_MS,
			row.nextFundingTimeMs ?? Infinity);
	}
	health.oiCoverage = Object.freeze(coverage);
	normalized.set(exchange, { key, expiresAt, snapshot });
	return snapshot;
}

function boundedSet<T>(map: Map<string, T>, key: string, value: T, limit = 256) {
	map.delete(key);
	if (map.size >= limit) map.delete(map.keys().next().value!);
	map.set(key, value);
}

const venueHealthMap: Record<MarketBoardExchange, VenueFeedHealth> = {
	binance: defaultHealth("binance"),
	okx: defaultHealth("okx"),
	gate: defaultHealth("gate"),
};

function defaultHealth(exchange: MarketBoardExchange): VenueFeedHealth {
	return {
		exchange,
		ok: false,
		stale: false,
		coolingDown: false,
		symbolCount: 0,
		fetchedAt: null,
		fundingFetchedAt: null,
		oiFetchedAt: null,
		error: null,
	};
}

export function clearMarketBoardFeedCaches(): void {
	loading.clear();
	requestCosts.clear();
	normalized.clear();
	cacheStore.clear();
	seriesStore.clear();
	inflightStore.clear();
	failCooldownStore.clear();
	rollingHistory.clear();
	oiHistory.clear();
	clearEnrichmentCaches();
	venueHealthMap.binance = defaultHealth("binance");
	venueHealthMap.okx = defaultHealth("okx");
	venueHealthMap.gate = defaultHealth("gate");
}

function num(v: unknown): number | null {
	if (typeof v === "number") return Number.isFinite(v) ? v : null;
	if (typeof v === "string" && v.trim() !== "") {
		const n = Number(v);
		return Number.isFinite(n) ? n : null;
	}
	return null;
}

function normalizeBase(raw: string): string {
	return String(raw || "")
		.toUpperCase()
		.replace(/-USDT-SWAP$/i, "")
		.replace(/[-_]?USDT$/i, "")
		.trim();
}

function calcSpreadBps(bid: number | null, ask: number | null): number | null {
	if (bid === null || ask === null || bid <= 0 || ask < bid) return null;
	const mid = (bid + ask) / 2;
	if (mid <= 0) return null;
	return Number((((ask - bid) / mid) * 10_000).toFixed(2));
}

function calcBasisBps(mark: number | null, index: number | null): number | null {
	if (mark === null || index === null || index <= 0) return null;
	return Number((((mark - index) / index) * 10_000).toFixed(2));
}

function calcFundingNormalized(rate: number | null, intervalHours: number): {
	dailyPct: number | null;
	annualizedPct: number | null;
} {
	if (rate === null || !Number.isFinite(rate)) {
		return { dailyPct: null, annualizedPct: null };
	}
	const safeHours = Number.isFinite(intervalHours) && intervalHours >= 1 && intervalHours <= 24 ? intervalHours : 8;
	const settlementsPerDay = 24 / safeHours;
	const dailyPct = Number((rate * settlementsPerDay * 100).toFixed(8));
	const annualizedPct = Number((dailyPct * 365).toFixed(2));
	return { dailyPct, annualizedPct };
}

const oiAgeLimit: Record<MarketBoardExchange, number> = {
	binance: BINANCE_OI_MAX_AGE_MS, okx: MAX_FUNDING_AGE_MS, gate: MAX_QUOTE_AGE_MS,
};
type OiPoint = { at: number; base: number | null; usd: number | null };
const oiHistory = new Map<string, { scale: number | null; points: OiPoint[] }>();
const missingOi = {
	oiAt: undefined, oiWindowStartAt: undefined, openInterestBase: null, openInterestUsd: null,
	oiChange15mPct: null, oiBaseChange15mPct: undefined,
};

function oiChange(before: number | null | undefined, after: number | null) {
	if (before == null || before <= 0 || after == null) return null;
	const change = (after - before) / before * 100;
	return Number.isFinite(change) ? Number(change.toFixed(3)) : null;
}

// OI is sparse and has its own event clock. A quote tick cannot extend a
// cached sample or fill missing endpoints. Keep at most 32 half-minute buckets.
function openInterestMetrics(
	exchange: MarketBoardExchange, nativeId: string, scale: number | null,
	at: number | undefined, base: number | null, usd: number | null, now: number,
) {
	if (!at || !recent(at, oiAgeLimit[exchange], now) || at > now) return missingOi;
	if (base != null && (!Number.isFinite(base) || base < 0)) base = null;
	if (usd != null && (!Number.isFinite(usd) || usd < 0)) usd = null;
	if (base == null && usd == null) return missingOi;
	const key = `${exchange}:${nativeId}`;
	let history = oiHistory.get(key);
	if (!history || history.scale !== scale) {
		history = { scale, points: [] };
		boundedSet(oiHistory, key, history, HISTORY_MAX_KEYS);
	}
	const points = history.points;
	const last = points.at(-1);
	if (last && at < last.at) return missingOi;
	if (!last || at > last.at) {
		if (last && Math.floor(at / HISTORY_BUCKET_MS) === Math.floor(last.at / HISTORY_BUCKET_MS)) points.pop();
		points.push({ at, base, usd });
	} else {
		base = last.base;
		usd = last.usd;
	}
	const target = at - 15 * 60_000;
	while (points[0].at < target - HISTORY_BUCKET_MS) points.shift();
	let prior: OiPoint | undefined;
	for (const point of points) {
		if (point.at > target + HISTORY_BUCKET_MS) break;
		if (!prior || Math.abs(point.at - target) < Math.abs(prior.at - target)) prior = point;
	}
	return {
		oiAt: at, oiWindowStartAt: prior?.at ?? null, openInterestBase: base, openInterestUsd: usd,
		oiChange15mPct: oiChange(prior?.usd, usd),
		oiBaseChange15mPct: scale == null ? null : oiChange(prior?.base, base),
	};
}

function recordRollingPoint(exchange: MarketBoardExchange, symbol: string, price: number, now: number) {
	if (!Number.isFinite(price) || price <= 0) return;
	const key = `${exchange}:${symbol}`;
	let points = rollingHistory.get(key);
	if (!points) {
		if (rollingHistory.size >= HISTORY_MAX_KEYS) {
			const oldest = rollingHistory.keys().next().value;
			if (oldest !== undefined) rollingHistory.delete(oldest);
		}
		points = [];
		rollingHistory.set(key, points);
	}
	const last = points.at(-1);
	if (last && now <= last.ts) return;
	if (last && now - last.ts > 60_000) points.length = 0;
	else if (last && Math.floor(now / HISTORY_BUCKET_MS) === Math.floor(last.ts / HISTORY_BUCKET_MS)) {
		points.pop();
	}
	points.push({ ts: now, price });
	if (points.length > HISTORY_MAX_POINTS) {
		points.splice(0, points.length - HISTORY_MAX_POINTS);
	}
}

function computeRollingMetrics(
	exchange: MarketBoardExchange,
	symbol: string,
	currentPrice: number,
	now: number,
	assetClass: "crypto_perp" | "us_equity" = "crypto_perp",
) {
	let points = rollingHistory.get(`${exchange}:${symbol}`);
	// Cold-start side-effect-free read from an already-running scanner aggregator (NEVER instantiates scanner or crosses assetClass/network!)
	if ((!points || points.length <= 1) && assetClass === "crypto_perp" && !customFetchOverride && !customSnapshotOverride) {
		const seeded = peekExistingScannerSeries(symbol, exchange, assetClass, 70 * 60_000, now);
		if (seeded && seeded.length > 1) {
			const seededPts: HistoryPoint[] = seeded.map((pt) => ({ ts: pt.ts, price: pt.price }));
			if (currentPrice > 0 && seededPts[seededPts.length - 1].ts < now) {
				seededPts.push({ ts: now, price: currentPrice });
			}
			points = seededPts;
		}
	}
	if (!points || points.length === 0) {
		return {
			priceChange5m: null as number | null,
			priceChange15m: null as number | null,
			priceChange1h: null as number | null,
			sparkline: currentPrice > 0 ? [currentPrice] : [],
		};
	}

	const lookup = (agoMs: number): HistoryPoint | null => {
		const target = now - agoMs;
		if (points[0].ts > target) return null;
		let left = 0;
		let right = points.length - 1;
		while (left < right) {
			const mid = (left + right) >>> 1;
			if (points[mid].ts < target) left = mid + 1;
			else right = mid;
		}
		const previous = points[left - 1];
		const best = previous && target - previous.ts < points[left].ts - target ? previous : points[left];
		if (Math.abs(best.ts - target) > HISTORY_BUCKET_MS) return null;
		return best;
	};

	const pctChange = (oldVal: number | null | undefined, curVal: number | null): number | null => {
		if (oldVal == null || curVal == null || oldVal <= 0 || !Number.isFinite(curVal)) return null;
		return Number((((curVal - oldVal) / oldVal) * 100).toFixed(3));
	};

	const p5m = lookup(5 * 60_000);
	const p15m = lookup(15 * 60_000);
	const p1h = lookup(60 * 60_000);

	// Downsample up to 16 points for compact inline SVG sparkline.
	const sparkline: number[] = [];
	if (points.length <= 16) {
		for (const pt of points) sparkline.push(pt.price);
	} else {
		const step = (points.length - 1) / 15;
		for (let i = 0; i < 16; i++) {
			sparkline.push(points[Math.round(i * step)].price);
		}
	}

	return {
		priceChange5m: pctChange(p5m?.price, currentPrice),
		priceChange15m: pctChange(p15m?.price, currentPrice),
		priceChange1h: pctChange(p1h?.price, currentPrice),
		sparkline,
	};
}

// A board-specific ceiling *inside* the normal exchange budget. Back off
// quickly when trading or discovery is waiting. Never bypass a real IP fuse.
const requestCosts = new Map<string, { at: number; cost: number; optional: boolean }[]>();
class BoardBudgetError extends Error {
	constructor(message: string, readonly issue: "local_quota" | "spare_wait" = "local_quota") {
		super(message);
	}
}
class BoardThrottleError extends Error {}

function feedIssue(error: unknown): VenueFeedHealth["issue"] {
	if (error instanceof BoardThrottleError) return "upstream_limit";
	if (error instanceof BoardBudgetError) return error.issue;
	return "unavailable";
}

function attachIssue(health: VenueFeedHealth, expired: boolean, ...sources: Version[]) {
	const throttled = sources.some(x => x.issue === "upstream_limit");
	const issue = throttled ? "upstream_limit" : sources.find(x => x.issue)?.issue;
	if (throttled) health.coolingDown = true;
	if (expired && !health.ok) health.issue = "expired_quotes";
	else if (issue) health.issue = issue;
	if (health.issue) health.stale = true;
}

function failedSnapshot(exchange: MarketBoardExchange, error: unknown): RawVenueSnapshot {
	const issue = feedIssue(error);
	const health = {
		...venueHealthMap[exchange], ok: false, stale: true, symbolCount: 0, issue, oiCoverage: undefined,
		coolingDown: issue === "upstream_limit" || isExchangeEndpointCoolingDown("ticker", exchange),
		error: "行情暂不可用",
	};
	normalized.delete(exchange);
	venueHealthMap[exchange] = health;
	return { exchange, rows: [], health };
}

// Reserve an entire worst-case rolling minute even on a cold start. The first
// fetch uses only a fraction of that cost and is not a measure of spare capacity.
const perMinute = (ttlMs: number) => Math.ceil(60_000 / ttlMs);
const restReserve: Record<MarketBoardExchange, number> = {
	binance: 2 + perMinute(BINANCE_TICKER_TTL_MS) *
		(publicWeight("/fapi/v1/ticker/24hr") + publicWeight("/fapi/v1/ticker/bookTicker")) +
		perMinute(DERIVATIVE_TTL_MS) * publicWeight("/fapi/v1/premiumIndex"),
	okx: 1 + perMinute(TICKER_TTL_MS) + 4 * perMinute(DERIVATIVE_TTL_MS),
	gate: 2 + perMinute(TICKER_TTL_MS),
};

function getLocalBudgetUsage(exchange: MarketBoardExchange, history: boolean, now = Date.now()): { used: number; limit: number } {
	const key = exchange + (history ? ":analysis" : ":market");
	const costs = (requestCosts.get(key) ?? []).filter((x) => x.at > now - 60_000);
	const limit = history ? 32 : getExchangeCapabilities(exchange).usesPublicWeightBudget ? 165 : 24;
	const used = costs.reduce((sum, item) => sum + item.cost, 0);
	return { used, limit };
}

export function getBoardBudgetSnapshot(exchange: MarketBoardExchange, now = Date.now()) {
	const market = getLocalBudgetUsage(exchange, false, now);
	const analysis = getLocalBudgetUsage(exchange, true, now);
	return {
		marketUsed: market.used,
		marketLimit: market.limit,
		analysisUsed: analysis.used,
		analysisLimit: analysis.limit,
		coolingDown: isExchangeEndpointCoolingDown("ticker", exchange),
	};
}

export function getMarketBoardHubDiagnostics(now = Date.now()) {
	return {
		...marketBoardRealtimeHub.getDiagnostics((ex) => getBoardBudgetSnapshot(ex, now)),
		binanceOiCoverage: getBinanceOiCoverageSnapshot(now),
	};
}

export function tryReserveBoardBudget(exchange: MarketBoardExchange, history: boolean, weight: number): boolean {
	try {
		// The only external market consumers are optional OI and sentiment.
		reserveBoardBudget(exchange, history, weight, !history);
		return true;
	} catch {
		return false;
	}
}

function reserveBoardBudget(exchange: MarketBoardExchange, history: boolean, weight: number, optional = false) {
	const key = exchange + (history ? ":analysis" : ":market");
	const now = Date.now();
	const costs = (requestCosts.get(key) ?? []).filter(x => x.at > now - 60_000);
	const limit = history ? 32 : getExchangeCapabilities(exchange).usesPublicWeightBudget ? 165 : 24;
	if (!Number.isFinite(weight) || weight <= 0 ||
		(optional && costs.reduce((sum, x) => sum + (x.optional ? x.cost : 0), weight) > limit - restReserve[exchange]) ||
		costs.reduce((sum, item) => sum + item.cost, weight) > limit) {
		throw new BoardBudgetError("榜单请求预算已用完");
	}
	const reservation = { at: now, cost: weight, optional };
	costs.push(reservation);
	requestCosts.set(key, costs);
	return () => {
		const active = requestCosts.get(key);
		const index = active?.indexOf(reservation) ?? -1;
		if (active && index >= 0) active.splice(index, 1);
	};
}

async function fetchPublicJson(
	url: string,
	exchange: MarketBoardExchange,
	group: "ticker" | "exchangeInfo" | "funding" | "openInterest" | "candles",
	weight = 1,
	timeoutMs = 10_000,
	opts?: { trustRateLimitHeaders?: boolean },
): Promise<any> {
	if (customFetchOverride) {
		return customFetchOverride(url, exchange, timeoutMs);
	}
	const history = group === "candles" || /funding-rate-history|fundingRate[?]|funding_rate[?]/.test(url);
	const releaseReservation = reserveBoardBudget(exchange, history, weight);
	// Only analysis may briefly wait, outside the trading request queue.
	const deadline = performance.now() + (history ? 2200 : 0);
	while (!exchangeRateLimiter.tryAcquireSparePublic(exchange, group, weight)) {
		if (performance.now() >= deadline || isExchangeEndpointCoolingDown(group, exchange)) {
			releaseReservation();
			if (isExchangeEndpointCoolingDown(group, exchange)) throw new BoardThrottleError();
			throw new BoardBudgetError("榜单等待空闲行情额度", "spare_wait");
		}
		await new Promise(resolve => setTimeout(resolve, 200));
	}
	return withConsumer("market-boards", () => timedRequest(exchange, group, async () => {
		const doFetch = exchange === "okx" ? okxFetch : fetch;
		const response = await doFetch(url, {
			method: "GET",
			headers: { "Content-Type": "application/json" },
			signal: AbortSignal.timeout(timeoutMs),
		});
		// Binance docs explicitly warn `bookTicker` X-MBX-USED-WEIGHT-1M is inaccurate; never feed untrusted headers!
		const trustHeaders = opts?.trustRateLimitHeaders !== false && !/\/fapi\/v1\/ticker\/bookTicker/i.test(url);
		if (response.status === 429 || response.status === 418) {
			marketBoardRealtimeHub.markDegraded(exchange, `http_${response.status}`);
			noteExchangeRateLimit(group, new Error(`HTTP ${response.status}`), exchange, trustHeaders ? response.headers : undefined);
			throw new BoardThrottleError();
		}
		if (!response.ok) {
			throw new Error(`${exchange} HTTP ${response.status}`);
		}
		const data = await response.json();
		if (exchange === "binance" && data && typeof data.code === "number" && data.code < 0) {
			throw new Error(`Binance error ${data.code}: ${data.msg || ""}`);
		}
		if (exchange === "okx" && data && data.code !== undefined && String(data.code) !== "0") {
			if (String(data.code) === "50011") {
				noteExchangeRateLimit(group, new Error(`OKX ${data.code}`), "okx", response.headers);
				throw new BoardThrottleError();
			}
			throw new Error(`OKX error ${data.code}: ${data.msg || ""}`);
		}
		return data;
	}));
}

async function cachedRead<T>(
	key: string,
	ttlMs: number,
	loader: () => Promise<T>,
): Promise<{ value: T; fetchedAt: number; stale: boolean }> {
	const now = Date.now();
	const isSeries = key.startsWith("mb:candles:") || key.startsWith("mb:fundingHist:");
	const cached = (isSeries ? seriesStore : cacheStore).get(key) as CacheBucket<T> | undefined;
	if (cached && now >= cached.fetchedAt && now - cached.fetchedAt < ttlMs) {
		return { value: cached.value, fetchedAt: cached.fetchedAt, stale: false };
	}

	const cooldown = failCooldownStore.get(key);
	if (cooldown && now < cooldown.until) {
		if (cooldown.issue === "upstream_limit") throw new BoardThrottleError();
		throw new Error(cooldown.error);
	}

	const existing = inflightStore.get(key) as Promise<{ value: T; fetchedAt: number; stale: boolean }> | undefined;
	if (existing) return existing;

	const task = Promise.resolve()
		.then(loader)
		.then((value) => {
			const fetchedAt = Date.now();
			// Historical keys are user-selectable. Keep fixed venue payloads
			// independently so a large basket cannot evict the market feed.
			if (isSeries) boundedSet(seriesStore, key, { value, fetchedAt, ttlMs });
			else cacheStore.set(key, { value, fetchedAt, ttlMs });
			failCooldownStore.delete(key);
			return { value, fetchedAt, stale: false };
		})
		.catch((error) => {
			if (error instanceof BoardBudgetError) throw error;
			const msg = "行情暂不可用";
			boundedSet(failCooldownStore, key, { until: Date.now() + FAILURE_COOLDOWN_MS, error: msg, issue: feedIssue(error) });
			throw error;
		})
		.finally(() => {
			if (inflightStore.get(key) === task) inflightStore.delete(key);
		});

	inflightStore.set(key, task);
	return task;
}

// ============================================================================
// BINANCE PUBLIC SNAPSHOT
// ============================================================================

async function fetchBinanceSnapshot(): Promise<RawVenueSnapshot> {
	try {
		const [infoRes, tickerRes, bookRes, premiumRes, fundingInfoRes] = await Promise.all([
			cachedRead("mb:binance:exchangeInfo", META_TTL_MS, () =>
				fetchPublicJson(`${BINANCE_PUBLIC_BASE}/fapi/v1/exchangeInfo`, "binance", "exchangeInfo", 1),
			),
			cachedRead("mb:binance:ticker24hr", BINANCE_TICKER_TTL_MS, () =>
				fetchPublicJson(`${BINANCE_PUBLIC_BASE}/fapi/v1/ticker/24hr`, "binance", "ticker", publicWeight("/fapi/v1/ticker/24hr")),
			),
			cachedRead("mb:binance:bookTicker", BINANCE_TICKER_TTL_MS, () =>
				fetchPublicJson(`${BINANCE_PUBLIC_BASE}/fapi/v1/ticker/bookTicker`, "binance", "ticker", publicWeight("/fapi/v1/ticker/bookTicker"), 10_000, { trustRateLimitHeaders: false }),
			).catch(error => ({ value: [] as any[], fetchedAt: 0, stale: true, issue: feedIssue(error) })),
			cachedRead("mb:binance:premiumIndex", DERIVATIVE_TTL_MS, () =>
				fetchPublicJson(`${BINANCE_PUBLIC_BASE}/fapi/v1/premiumIndex`, "binance", "ticker", publicWeight("/fapi/v1/premiumIndex")),
			).catch(error => ({ value: [] as any[], fetchedAt: 0, stale: true, issue: feedIssue(error) })),
			cachedRead("mb:binance:fundingInfo", META_TTL_MS * 2, () =>
				fetchPublicJson(`${BINANCE_PUBLIC_BASE}/fapi/v1/fundingInfo`, "binance", "funding", 1),
			).catch(error => ({ value: [] as any[], fetchedAt: 0, stale: true, issue: feedIssue(error) })),
		]);

		const now = Date.now();
		// Include WS overlay & Binance OI sample revisions so live updates immediately invalidate normalized cache (P0-1)
		const version = `${versionOf(infoRes, tickerRes, bookRes, premiumRes, fundingInfoRes)}|ws:${marketBoardRealtimeHub.getOverlayRevision("binance")}|oi:${getBinanceOiRevision()}`;
		const previous = normalized.get("binance");
		if (previous?.key === version && previous.expiresAt > now) return previous.snapshot;

		const equities: MarketBoardRow[] = [];
		const allowedMeta = new Map<string, { listedAtMs: number | null; equity: boolean }>();
		const symbolsArr = Array.isArray(infoRes.value?.symbols) ? infoRes.value.symbols : [];
		for (const s of symbolsArr) {
			const equity = s?.contractType === "TRADIFI_PERPETUAL" && s?.underlyingType === "EQUITY";
			if (
				s?.quoteAsset !== "USDT" || s.marginAsset !== "USDT" ||
				(!equity && (s.contractType !== "PERPETUAL" || s.underlyingType !== "COIN")) ||
				s?.status !== "TRADING"
			) {
				continue;
			}
			const sym = String(s.symbol || "").toUpperCase();
			const base = normalizeBase(sym);
			if (!base || base !== s.baseAsset || (!equity && !shouldIncludeInScannerUniverse(base))) continue;
			const onboard = num(s.onboardDate);
			allowedMeta.set(sym, { equity, listedAtMs: onboard && onboard > 0 ? onboard : null });
		}

		const bookMap = new Map<string, { at: number; bid: number | null; ask: number | null }>();
		if (Array.isArray(bookRes.value)) {
			for (const b of bookRes.value) {
				const sym = String(b?.symbol || "").toUpperCase();
				const at = eventTime(b.time, bookRes.fetchedAt);
				if (sym && recent(at, MAX_QUOTE_AGE_MS, now)) bookMap.set(sym, { at, bid: num(b.bidPrice), ask: num(b.askPrice) });
			}
		}

		const intervalMap = new Map<string, number>();
		if (Array.isArray(fundingInfoRes.value)) {
			for (const fi of fundingInfoRes.value) {
				const sym = String(fi?.symbol || "").toUpperCase();
				const hrs = num(fi?.fundingIntervalHours);
				if (sym && hrs && hrs >= 1 && hrs <= 24) intervalMap.set(sym, hrs);
			}
		}

		const premiumMap = new Map<string, { at: number; mark: number | null; index: number | null; rate: number | null; nextMs: number | null }>();
		if (Array.isArray(premiumRes.value)) {
			for (const p of premiumRes.value) {
				const sym = String(p?.symbol || "").toUpperCase();
				if (!sym) continue;
				const at = eventTime(p.time, premiumRes.fetchedAt);
				if (!recent(at, MAX_FUNDING_AGE_MS, now)) continue;
				premiumMap.set(sym, {
					at,
					mark: num(p.markPrice),
					index: num(p.indexPrice),
					rate: num(p.lastFundingRate),
					nextMs: num(p.nextFundingTime),
				});
			}
		}

		const rows: MarketBoardRow[] = [];
		let expiredQuotes = false;
		const tickers = Array.isArray(tickerRes.value) ? tickerRes.value : [];
		// Yield between chunks so a full-market refresh cannot monopolize a turn.
		for (let i = 0; i < tickers.length; i++) {
			if (i % 128 === 0) await new Promise<void>(resolve => setImmediate(resolve));
			const item = tickers[i];
			const rawSym = String(item?.symbol || "").toUpperCase();
			if (!rawSym.endsWith("USDT")) continue;
			const meta = allowedMeta.get(rawSym);
			const base = normalizeBase(rawSym);
			const wsOverlay = marketBoardRealtimeHub.readWsOverlay("binance", rawSym);
			const restObservedAt = eventTime(item.closeTime, tickerRes.fetchedAt);
			const useWsTick = Boolean(wsOverlay?.observedAt && wsOverlay.observedAt > restObservedAt && recent(wsOverlay.observedAt, MAX_QUOTE_AGE_MS, now));
			const observedAt = useWsTick ? wsOverlay!.observedAt! : restObservedAt;
			if (!meta) continue;
			if (!recent(observedAt, MAX_QUOTE_AGE_MS, now)) {
				expiredQuotes = true;
				continue;
			}

			const price = (useWsTick && wsOverlay?.price != null ? wsOverlay.price : num(item.lastPrice)) ?? 0;
			if (price <= 0) continue;
			const high24h = (useWsTick && wsOverlay?.high24h != null ? wsOverlay.high24h : num(item.highPrice));
			const low24h = (useWsTick && wsOverlay?.low24h != null ? wsOverlay.low24h : num(item.lowPrice));
			const priceChange24h = (useWsTick && wsOverlay?.priceChange24h != null ? wsOverlay.priceChange24h : num(item.priceChangePercent)) ?? 0;
			const quoteVolume24h = (useWsTick && wsOverlay?.quoteVolume24h != null ? wsOverlay.quoteVolume24h : quoteTurnover(item.quoteVolume, "quote")) ?? 0;
			const book = bookMap.get(rawSym);
			const useWsBook = Boolean(wsOverlay?.bookAt && wsOverlay.bookAt > (book?.at ?? 0) && recent(wsOverlay.bookAt, MAX_QUOTE_AGE_MS, now));
			const bid = useWsBook ? (wsOverlay?.bid ?? null) : (book?.bid ?? null);
			const ask = useWsBook ? (wsOverlay?.ask ?? null) : (book?.ask ?? null);
			const bookAt = useWsBook ? wsOverlay?.bookAt : book?.at;
			const spreadBps = calcSpreadBps(bid, ask);
			const prem = premiumMap.get(rawSym);
			const useWsFunding = Boolean(wsOverlay?.fundingAt && wsOverlay.fundingRate != null && wsOverlay.fundingAt > (prem?.at ?? 0) && recent(wsOverlay.fundingAt, MAX_FUNDING_AGE_MS, now));
			const fundingAt = useWsFunding ? wsOverlay?.fundingAt : prem?.at;
			const markPrice = useWsFunding && wsOverlay?.markPrice != null ? wsOverlay.markPrice : (prem?.mark ?? null);
			const indexPrice = useWsFunding && wsOverlay?.indexPrice != null ? wsOverlay.indexPrice : (prem?.index ?? null);
			const rawNextMs = useWsFunding && wsOverlay?.nextFundingTimeMs !== undefined ? wsOverlay.nextFundingTimeMs : (prem?.nextMs ?? null);
			const rawFundingRate = useWsFunding && wsOverlay?.fundingRate !== undefined ? wsOverlay.fundingRate : (prem?.rate ?? null);
			const fundingIntervalHours = intervalMap.get(rawSym) ?? 8;
			const fundingRate = fundingInfoRes.stale || !Array.isArray(fundingInfoRes.value) ||
				(rawNextMs ?? 0) <= now ? null : rawFundingRate;
			const { dailyPct, annualizedPct } = calcFundingNormalized(fundingRate, fundingIntervalHours);
			const amplitude24hPct =
				high24h !== null && low24h !== null && low24h > 0
					? Number((((high24h - low24h) / low24h) * 100).toFixed(2))
					: null;
			const rangePos24h =
				high24h !== null && low24h !== null && high24h > low24h
					? Number(Math.max(0, Math.min(1, (price - low24h) / (high24h - low24h))).toFixed(4))
					: null;
			const listedAtMs = meta?.listedAtMs ?? null;
			const listedDays = listedAtMs ? Math.max(0, Math.floor((now - listedAtMs) / 86_400_000)) : null;
			const oiSample = meta.equity ? null : getBinanceOiSample(base, now);
			const oi = oiSample?.contract === rawSym
				? openInterestMetrics("binance", rawSym, 1, oiSample.observedAt, oiSample.openInterestBase, oiSample.openInterestUsd, now)
				: missingOi;

			recordRollingPoint("binance", base, price, observedAt);
			const rolling = computeRollingMetrics("binance", base, price, observedAt, meta.equity ? "us_equity" : "crypto_perp");
			const quoteFresh = classifyFieldFreshness(observedAt, now, MAX_QUOTE_AGE_MS);
			const bookFresh = classifyFieldFreshness(bookAt, now, MAX_QUOTE_AGE_MS);
			const fundingFresh = classifyFieldFreshness(fundingAt, now, MAX_FUNDING_AGE_MS);

			(meta.equity ? equities : rows).push({
				symbol: base,
				contract: meta.equity ? rawSym : base + "_USDT",
				exchange: "binance",
				assetClass: meta.equity ? "us_equity" : "crypto_perp",
				instrumentRef: buildInstrumentRef({
					venue: "binance",
					assetClass: meta.equity ? "us_equity" : "crypto_perp",
					nativeInstrumentId: rawSym,
					underlyingId: base,
					unitScale: 1,
				}),
				sectorLabel: meta.equity ? getUsEquitySector(rawSym).label : undefined,
				price,
				bid,
				ask,
				spreadBps,
				priceChange5m: rolling.priceChange5m,
				priceChange15m: rolling.priceChange15m,
				priceChange1h: rolling.priceChange1h,
				priceChange24h: Number(priceChange24h.toFixed(2)),
				quoteVolume24h,
				quoteVolumeIsEstimate: false,
				high24h,
				low24h,
				amplitude24hPct,
				rangePos24h,
				fundingRate,
				fundingIntervalHours,
				fundingDailyPct: dailyPct,
				fundingAnnualizedPct: annualizedPct,
				nextFundingTimeMs: rawNextMs && rawNextMs > now ? rawNextMs : null,
				markPrice,
				indexPrice,
				basisBps: calcBasisBps(markPrice, indexPrice),
				openInterestBase: oi.openInterestBase,
				openInterestUsd: oi.openInterestUsd,
				oiChange15mPct: oi.oiChange15mPct,
				oiAt: oi.oiAt,
				oiWindowStartAt: oi.oiWindowStartAt,
				oiBaseChange15mPct: oi.oiBaseChange15mPct,
				freshness: {
					quote: quoteFresh.state,
					book: bookFresh.state,
					funding: fundingFresh.state,
					quoteAgeMs: quoteFresh.ageMs,
				},
				listedAtMs,
				listedDays,
				sparkline: rolling.sparkline,
				tags: meta.equity ? ["us_equity"] : deriveRowTags({ listedDays, fundingRate, amplitude24hPct, spreadBps }),
				observedAt,
				bookAt,
				fundingAt,
			});
		}

		marketBoardRealtimeHub.setKnownContracts("binance", allowedMeta.keys());
		// Trigger non-blocking Top-50 OI budget sampling ONLY when an active Binance viewer lease exists & budget allows (P0-2)
		if (!customFetchOverride && !customSnapshotOverride && rows.length > 0 && marketBoardRealtimeHub.hasActiveLease("binance")) {
			const bSnap = getBoardBudgetSnapshot("binance", now);
			if (marketBoardRealtimeHub.isOptionalEnrichmentAllowed("binance", bSnap.marketUsed, bSnap.marketLimit, bSnap.coolingDown, { requireActiveLease: true })) {
				const top50 = [...rows]
					.sort((a, b) => b.quoteVolume24h - a.quoteVolume24h)
					.slice(0, 50)
					.map((r) => ({ symbol: r.symbol, contract: `${r.symbol}USDT`, refPrice: r.markPrice ?? r.price }));
				void refreshBinanceTopOiSamples(top50, {
					budgetUsed: bSnap.marketUsed,
					budgetLimit: bSnap.marketLimit,
					coolingDown: bSnap.coolingDown,
					requireActiveLease: true,
					reserveWeight: (w) => tryReserveBoardBudget("binance", false, w),
				}).catch(() => {});
			}
		}

		const health: VenueFeedHealth = {
			exchange: "binance",
			ok: rows.length > 0,
			stale: bookRes.stale || premiumRes.stale || fundingInfoRes.stale ||
				!bookMap.size || !premiumMap.size,
			coolingDown: isExchangeEndpointCoolingDown("ticker", "binance"),
			symbolCount: rows.length,
			fetchedAt: tickerRes.fetchedAt,
			fundingFetchedAt: premiumRes.fetchedAt || null,
			oiFetchedAt: null,
			error: null,
		};
		attachIssue(health, expiredQuotes, bookRes, premiumRes, fundingInfoRes);
		return publish({ exchange: "binance", rows, equities, health }, version);
	} catch (error) {
		return failedSnapshot("binance", error);
	}
}

// ============================================================================
// OKX PUBLIC SNAPSHOT
// ============================================================================

async function fetchOkxPublicPath(
	path: string,
	group: "ticker" | "exchangeInfo" | "funding" | "openInterest" | "candles",
): Promise<any> {
	if (customFetchOverride) {
		return customFetchOverride(`${getOkxRestBaseUrl()}${path}`, "okx");
	}
	const baseUrls = [getOkxRestBaseUrl(), ...getOkxRestFallbackBaseUrls()];
	let lastErr: unknown;
	for (const base of baseUrls) {
		try {
			return await fetchPublicJson(`${base}${path}`, "okx", group, 1);
		} catch (err) {
			if (err instanceof BoardBudgetError || err instanceof BoardThrottleError || isExchangeEndpointCoolingDown(group, "okx")) throw err;
			lastErr = err;
		}
	}
	throw lastErr ?? new Error("OKX public fetch failed");
}

async function fetchOkxSnapshot(): Promise<RawVenueSnapshot> {
	try {
		const [instRes, tickerRes, oiRes, markRes, fundingRes, indexRes] = await Promise.all([
			cachedRead("mb:okx:instruments", META_TTL_MS, () =>
				fetchOkxPublicPath("/api/v5/public/instruments?instType=SWAP", "exchangeInfo"),
			),
			cachedRead("mb:okx:tickers", TICKER_TTL_MS, () =>
				fetchOkxPublicPath("/api/v5/market/tickers?instType=SWAP", "ticker"),
			),
			cachedRead("mb:okx:openInterest", DERIVATIVE_TTL_MS, () =>
				fetchOkxPublicPath("/api/v5/public/open-interest?instType=SWAP", "openInterest"),
			).catch(error => ({ value: { data: [] }, fetchedAt: 0, stale: true, issue: feedIssue(error) })),
			cachedRead("mb:okx:markPrice", DERIVATIVE_TTL_MS, () =>
				fetchOkxPublicPath("/api/v5/public/mark-price?instType=SWAP", "ticker"),
			).catch(error => ({ value: { data: [] }, fetchedAt: 0, stale: true, issue: feedIssue(error) })),
			cachedRead("mb:okx:fundingAll", DERIVATIVE_TTL_MS, () =>
				fetchOkxPublicPath("/api/v5/public/funding-rate?instId=ANY", "funding"),
			).catch(error => ({ value: { data: [] }, fetchedAt: 0, stale: true, issue: feedIssue(error) })),
			cachedRead("mb:okx:indexTickers", DERIVATIVE_TTL_MS, () =>
				fetchOkxPublicPath("/api/v5/market/index-tickers?quoteCcy=USDT", "ticker"),
			).catch(error => ({ value: { data: [] }, fetchedAt: 0, stale: true, issue: feedIssue(error) })),
		]);

		const now = Date.now();
		const version = `${versionOf(instRes, tickerRes, oiRes, markRes, fundingRes, indexRes)}|ws:${marketBoardRealtimeHub.getOverlayRevision("okx")}`;
		const previous = normalized.get("okx");
		if (previous?.key === version && previous.expiresAt > now) return previous.snapshot;

		const metaMap = new Map<string, { listedAtMs: number | null; unitScale: number | null; uly: string }>();
		const instRows = Array.isArray(instRes.value?.data) ? instRes.value.data : [];
		for (const inst of instRows) {
			const instId = String(inst?.instId || "").toUpperCase();
			if (!instId.endsWith("-USDT-SWAP") || String(inst?.state || "").toLowerCase() !== "live") continue;
			const base = normalizeBase(instId);
			if (!base || String(inst.instCategory) !== "1" || inst.ctType !== "linear" ||
				inst.settleCcy !== "USDT" || inst.ctValCcy !== base || inst.uly !== base + "-USDT" ||
				!shouldIncludeInScannerUniverse(base) || !cryptoContractKind(inst, "okx", base)) continue;
			const listTime = num(inst.listTime);
			const ctVal = num(inst.ctVal);
			metaMap.set(instId, { listedAtMs: listTime && listTime > 0 ? listTime : null, unitScale: ctVal && ctVal > 0 ? ctVal : null, uly: String(inst.uly).toUpperCase() });
		}

		const oiMap = new Map<string, OiPoint>();
		let derivativesExpireAt = Infinity;
		const oiRows = Array.isArray(oiRes.value?.data) ? oiRes.value.data : [];
		for (const row of oiRows) {
			const instId = String(row?.instId || "").toUpperCase();
			const at = eventTime(row.ts, oiRes.fetchedAt);
			if (!recent(at, MAX_FUNDING_AGE_MS, now)) continue;
			derivativesExpireAt = Math.min(derivativesExpireAt, at + MAX_FUNDING_AGE_MS);
			const oiUsd = num(row?.oiUsd);
			const oiCcy = num(row?.oiCcy);
			const oiContracts = num(row?.oi);
			const unitScale = metaMap.get(instId)?.unitScale;
			const oiBase = oiCcy !== null && oiCcy >= 0 ? oiCcy :
				(oiContracts !== null && oiContracts >= 0 && unitScale ? oiContracts * unitScale : null);
			if (instId && at > (oiMap.get(instId)?.at ?? 0)) oiMap.set(instId, { at, usd: oiUsd, base: oiBase });
		}

		const markMap = new Map<string, { price: number; at: number }>();
		const markRows = Array.isArray(markRes.value?.data) ? markRes.value.data : [];
		for (const row of markRows) {
			const instId = String(row?.instId || "").toUpperCase();
			const at = eventTime(row.ts, markRes.fetchedAt);
			if (!recent(at, MAX_FUNDING_AGE_MS, now)) continue;
			derivativesExpireAt = Math.min(derivativesExpireAt, at + MAX_FUNDING_AGE_MS);
			const mp = num(row?.markPx);
			if (instId && mp !== null && mp > 0) markMap.set(instId, { price: mp, at });
		}

		// OKX official USDT index tickers for genuine mark-vs-index basis (v2 Section 5.1, quote freshness <= MAX_QUOTE_AGE_MS)
		const indexMap = new Map<string, { price: number; at: number }>();
		const indexRows = Array.isArray(indexRes.value?.data) ? indexRes.value.data : [];
		for (const row of indexRows) {
			const idxInstId = String(row?.instId || "").toUpperCase();
			const at = eventTime(row.ts, indexRes.fetchedAt);
			if (!recent(at, MAX_QUOTE_AGE_MS, now)) continue;
			derivativesExpireAt = Math.min(derivativesExpireAt, at + MAX_QUOTE_AGE_MS);
			const idxPx = num(row?.idxPx);
			if (idxInstId && idxPx !== null && idxPx > 0) indexMap.set(idxInstId, { price: idxPx, at });
		}

		const fundingMap = new Map<string, { at: number; rate: number | null; nextMs: number | null; intervalHours: number }>();
		const fundingRows = Array.isArray(fundingRes.value?.data) ? fundingRes.value.data : [];
		for (const row of fundingRows) {
			const instId = String(row?.instId || "").toUpperCase();
			if (!instId.endsWith("-USDT-SWAP")) continue;
			const rate = num(row.fundingRate);
			const fTime = num(row.fundingTime);
			const nextTime = num(row.nextFundingTime);
			const at = eventTime(row.ts, fundingRes.fetchedAt);
			if (!recent(at, MAX_FUNDING_AGE_MS, now) || !fTime || !nextTime || fTime <= now) continue;
			const intervalHours = (nextTime - fTime) / 3_600_000;
			if (!Number.isInteger(intervalHours) || intervalHours < 1 || intervalHours > 24) continue;
			fundingMap.set(instId, { at, rate, nextMs: fTime, intervalHours });
		}

		const rows: MarketBoardRow[] = [];
		let expiredQuotes = false;
		const tickers = Array.isArray(tickerRes.value?.data) ? tickerRes.value.data : [];
		// Yield between chunks so a full-market refresh cannot monopolize a turn.
		for (let i = 0; i < tickers.length; i++) {
			if (i % 128 === 0) await new Promise<void>(resolve => setImmediate(resolve));
			const item = tickers[i];
			const instId = String(item?.instId || "").toUpperCase();
			if (!instId.endsWith("-USDT-SWAP")) continue;
			const meta = metaMap.get(instId);
			const wsOverlay = marketBoardRealtimeHub.readWsOverlay("okx", instId);
			const restObservedAt = eventTime(item.ts, tickerRes.fetchedAt);
			const useWsTick = Boolean(wsOverlay?.observedAt && wsOverlay.observedAt > restObservedAt && recent(wsOverlay.observedAt, MAX_QUOTE_AGE_MS, now));
			const observedAt = useWsTick ? wsOverlay!.observedAt! : restObservedAt;
			if (!meta) continue;
			if (!recent(observedAt, MAX_QUOTE_AGE_MS, now)) {
				expiredQuotes = true;
				continue;
			}
			const base = normalizeBase(instId);
			if (!base || !shouldIncludeInScannerUniverse(base)) continue;

			const price = (useWsTick && wsOverlay?.price != null ? wsOverlay.price : num(item.last)) ?? 0;
			if (price <= 0) continue;
			const open24h = num(item.open24h);
			const high24h = (useWsTick && wsOverlay?.high24h != null ? wsOverlay.high24h : num(item.high24h));
			const low24h = (useWsTick && wsOverlay?.low24h != null ? wsOverlay.low24h : num(item.low24h));
			const priceChange24h = open24h && open24h > 0 ? ((price - open24h) / open24h) * 100 : 0;
			const quoteVolume24h = quoteTurnover(item.volCcy24h, "base", price) ?? 0;
			const useWsBook = Boolean(wsOverlay?.bookAt && wsOverlay.bookAt > restObservedAt && recent(wsOverlay.bookAt, MAX_QUOTE_AGE_MS, now));
			const bid = useWsBook ? (wsOverlay?.bid ?? null) : num(item.bidPx);
			const ask = useWsBook ? (wsOverlay?.ask ?? null) : num(item.askPx);
			const bookAt = useWsBook ? wsOverlay!.bookAt! : restObservedAt;
			const spreadBps = calcSpreadBps(bid, ask);
			const fInfo = fundingMap.get(instId);
			const fundingRate = fInfo?.rate ?? null;
			const fundingIntervalHours = fInfo?.intervalHours ?? 8;
			const { dailyPct, annualizedPct } = calcFundingNormalized(fundingRate, fundingIntervalHours);
			const markEntry = markMap.get(instId);
			const idxEntry = indexMap.get(meta.uly);
			const markPrice = markEntry?.price ?? null;
			const indexPrice = idxEntry?.price ?? null;
			// Only compute basis when BOTH mark and index prices satisfy quote freshness (<= MAX_QUOTE_AGE_MS) and align via uly
			const basisBps = markEntry && idxEntry
				&& recent(markEntry.at, MAX_QUOTE_AGE_MS, now)
				&& recent(idxEntry.at, MAX_QUOTE_AGE_MS, now)
				&& Math.abs(markEntry.at - idxEntry.at) <= MAX_QUOTE_AGE_MS
				? calcBasisBps(markPrice, indexPrice)
				: null;
			const oiInfo = oiMap.get(instId);
			const oi = oiInfo ? openInterestMetrics("okx", instId, meta.unitScale, oiInfo.at, oiInfo.base, oiInfo.usd, now) : missingOi;
			const amplitude24hPct =
				high24h !== null && low24h !== null && low24h > 0
					? Number((((high24h - low24h) / low24h) * 100).toFixed(2))
					: null;
			const rangePos24h =
				high24h !== null && low24h !== null && high24h > low24h
					? Number(Math.max(0, Math.min(1, (price - low24h) / (high24h - low24h))).toFixed(4))
					: null;
			const listedAtMs = meta?.listedAtMs ?? null;
			const listedDays = listedAtMs ? Math.max(0, Math.floor((now - listedAtMs) / 86_400_000)) : null;

			recordRollingPoint("okx", base, price, observedAt);
			const rolling = computeRollingMetrics("okx", base, price, observedAt);
			const quoteFresh = classifyFieldFreshness(observedAt, now, MAX_QUOTE_AGE_MS);
			const bookFresh = classifyFieldFreshness(bookAt, now, MAX_QUOTE_AGE_MS);
			const fundingFresh = classifyFieldFreshness(fInfo?.at, now, MAX_FUNDING_AGE_MS);

			rows.push({
				symbol: base,
				contract: `${base}_USDT`,
				exchange: "okx",
				assetClass: "crypto_perp",
				instrumentRef: buildInstrumentRef({
					venue: "okx",
					assetClass: "crypto_perp",
					nativeInstrumentId: instId,
					underlyingId: base,
					unitScale: meta.unitScale ?? undefined,
				}),
				price,
				bid,
				ask,
				spreadBps,
				priceChange5m: rolling.priceChange5m,
				priceChange15m: rolling.priceChange15m,
				priceChange1h: rolling.priceChange1h,
				priceChange24h: Number(priceChange24h.toFixed(2)),
				quoteVolume24h,
				quoteVolumeIsEstimate: true,
				high24h,
				low24h,
				amplitude24hPct,
				rangePos24h,
				fundingRate,
				fundingIntervalHours,
				fundingDailyPct: dailyPct,
				fundingAnnualizedPct: annualizedPct,
				nextFundingTimeMs: fInfo?.nextMs ?? null,
				markPrice,
				indexPrice,
				basisBps,
				openInterestBase: oi.openInterestBase,
				openInterestUsd: oi.openInterestUsd,
				oiChange15mPct: oi.oiChange15mPct,
				oiAt: oi.oiAt,
				oiWindowStartAt: oi.oiWindowStartAt,
				oiBaseChange15mPct: oi.oiBaseChange15mPct,
				freshness: {
					quote: quoteFresh.state,
					book: bookFresh.state,
					funding: fundingFresh.state,
					quoteAgeMs: quoteFresh.ageMs,
				},
				listedAtMs,
				listedDays,
				sparkline: rolling.sparkline,
				tags: deriveRowTags({ listedDays, fundingRate, amplitude24hPct, spreadBps }),
				observedAt,
				bookAt,
				fundingAt: fInfo?.at,
			});
		}

		marketBoardRealtimeHub.setKnownContracts("okx", metaMap.keys());

		const health: VenueFeedHealth = {
			exchange: "okx",
			ok: rows.length > 0,
			stale: oiRes.stale || markRes.stale || fundingRes.stale ||
				!rows.some(row => row.openInterestUsd != null) || !markMap.size || !fundingMap.size,
			coolingDown: isExchangeEndpointCoolingDown("ticker", "okx"),
			symbolCount: rows.length,
			fetchedAt: tickerRes.fetchedAt,
			fundingFetchedAt: fundingRes.fetchedAt || null,
			oiFetchedAt: oiRes.fetchedAt || null,
			error: null,
		};
		attachIssue(health, expiredQuotes, oiRes, markRes, fundingRes, indexRes);
		return publish({ exchange: "okx", rows, health }, version, derivativesExpireAt);
	} catch (error) {
		return failedSnapshot("okx", error);
	}
}

// ============================================================================
// GATE.IO PUBLIC SNAPSHOT
// ============================================================================

async function fetchGateSnapshot(): Promise<RawVenueSnapshot> {
	const baseUrl = gatePublicRestBaseUrl(false);
	try {
		// Split static 15m contract metadata from dynamic funding_next_apply clock (v2 Section 5.1)
		const [contractsRes, tickersRes] = await Promise.all([
			cachedRead("mb:gate:contracts", META_TTL_MS, () =>
				fetchPublicJson(`${baseUrl}/api/v4/futures/usdt/contracts`, "gate", "exchangeInfo", 1),
			),
			cachedRead("mb:gate:tickers", TICKER_TTL_MS, () =>
				fetchPublicJson(`${baseUrl}/api/v4/futures/usdt/tickers`, "gate", "ticker", 1),
			),
		]);

		const now = Date.now();
		// Filter active tradable contracts FIRST before checking expired funding_next_apply clocks (P1-4)
		const rawContracts = Array.isArray(contractsRes.value) ? contractsRes.value : [];
		const eligibleContracts = rawContracts.filter((c: any) => {
			const name = String(c?.name || "").toUpperCase();
			if (!name.endsWith("_USDT") || c.in_delisting || c.is_pre_market || c.status !== "trading" ||
				c.type !== "direct" || c.contract_type !== "") return false;
			const base = normalizeBase(name);
			return Boolean(base && shouldIncludeInScannerUniverse(base) && cryptoContractKind(c, "gate", base));
		});
		const hasExpiredClock = eligibleContracts.some((c: any) => {
			const na = num(c?.funding_next_apply);
			const ms = na && na > 0 ? (na < 1e12 ? na * 1000 : na) : null;
			return ms !== null && ms <= now;
		});
		const clockRes = hasExpiredClock
			? await cachedRead("mb:gate:fundingClock", 60_000, () =>
				fetchPublicJson(`${baseUrl}/api/v4/futures/usdt/contracts`, "gate", "funding", 1),
			).catch(error => ({ value: [] as any[], fetchedAt: 0, stale: true, issue: feedIssue(error) }))
			: null;

		const baseVersion = clockRes ? versionOf(contractsRes, tickersRes, clockRes) : versionOf(contractsRes, tickersRes);
		const version = `${baseVersion}|ws:${marketBoardRealtimeHub.getOverlayRevision("gate")}`;
		const previous = normalized.get("gate");
		if (previous?.key === version && previous.expiresAt > now) return previous.snapshot;

		const dynamicClockMap = new Map<string, number>();
		if (clockRes && Array.isArray(clockRes.value)) {
			for (const c of clockRes.value) {
				const name = String(c?.name || "").toUpperCase();
				const na = num(c?.funding_next_apply);
				const ms = na && na > 0 ? (na < 1e12 ? na * 1000 : na) : null;
				if (name && ms && ms > now) dynamicClockMap.set(name, ms);
			}
		}

		const contractMeta = new Map<
			string,
			{ quantoMultiplier: number; intervalHours: number; nextFundingMs: number | null; listedAtMs: number | null }
		>();
		for (const c of eligibleContracts) {
			const name = String(c?.name || "").toUpperCase();
			const mult = num(c.quanto_multiplier);
			if (!mult || mult <= 0) continue;
			const intervalSec = num(c.funding_interval);
			if (!intervalSec || intervalSec % 3600 || intervalSec < 3600 || intervalSec > 86400) continue;
			const intervalHours = intervalSec / 3600;
			const nextApply = num(c.funding_next_apply);
			const staticNextMs = nextApply && nextApply > 0 ? (nextApply < 1e12 ? nextApply * 1000 : nextApply) : null;
			const freshDynamicMs = dynamicClockMap.get(name) ?? (staticNextMs && staticNextMs > now ? staticNextMs : null);
			const rawCreate = num(c.launch_time) || num(c.create_time);
			const listedAtMs = rawCreate && rawCreate > 0 ? (rawCreate < 1e12 ? rawCreate * 1000 : rawCreate) : null;
			contractMeta.set(name, { quantoMultiplier: mult, intervalHours, nextFundingMs: freshDynamicMs, listedAtMs });
		}

		const rows: MarketBoardRow[] = [];
		let expiredQuotes = false;
		const tickers = Array.isArray(tickersRes.value) ? tickersRes.value : [];
		// Yield between chunks so a full-market refresh cannot monopolize a turn.
		for (let i = 0; i < tickers.length; i++) {
			if (i % 128 === 0) await new Promise<void>(resolve => setImmediate(resolve));
			const item = tickers[i];
			const contract = String(item?.contract || "").toUpperCase();
			if (!contract.endsWith("_USDT")) continue;
			const meta = contractMeta.get(contract);
			const wsOverlay = marketBoardRealtimeHub.readWsOverlay("gate", contract);
			const restObservedAt = eventTime(item.cur_time, tickersRes.fetchedAt);
			const useWsTick = Boolean(wsOverlay?.observedAt && wsOverlay.observedAt > restObservedAt && recent(wsOverlay.observedAt, MAX_QUOTE_AGE_MS, now));
			const observedAt = useWsTick ? wsOverlay!.observedAt! : restObservedAt;
			if (!meta) continue;
			if (!recent(observedAt, MAX_QUOTE_AGE_MS, now)) {
				expiredQuotes = true;
				continue;
			}
			const base = normalizeBase(contract);
			if (!base || !shouldIncludeInScannerUniverse(base)) continue;

			const price = (useWsTick && wsOverlay?.price != null ? wsOverlay.price : num(item.last)) ?? 0;
			if (price <= 0) continue;
			const high24h = (useWsTick && wsOverlay?.high24h != null ? wsOverlay.high24h : num(item.high_24h));
			const low24h = (useWsTick && wsOverlay?.low24h != null ? wsOverlay.low24h : num(item.low_24h));
			const priceChange24h = (useWsTick && wsOverlay?.priceChange24h != null ? wsOverlay.priceChange24h : num(item.change_percentage)) ?? 0;
			const quoteVolume24h = (useWsTick && wsOverlay?.quoteVolume24h != null ? wsOverlay.quoteVolume24h : num(item.volume_24h_quote)) ?? 0;
			const wsBookAt = wsOverlay?.bookAt;
			const useWsBook = wsBookAt != null && wsBookAt > restObservedAt && recent(wsBookAt, MAX_QUOTE_AGE_MS, now);
			const bid = useWsBook ? (wsOverlay?.bid ?? null) : num(item.highest_bid);
			const ask = useWsBook ? (wsOverlay?.ask ?? null) : num(item.lowest_ask);
			const bookAt = useWsBook ? wsBookAt : restObservedAt;
			const wsFundingAt = wsOverlay?.fundingAt;
			const wsFundingRate = wsOverlay?.fundingRate;
			const useWsFunding = wsFundingAt != null && wsFundingAt > restObservedAt &&
				wsFundingRate != null && recent(wsFundingAt, MAX_FUNDING_AGE_MS, now);
			const fundingAt = useWsFunding ? wsFundingAt : restObservedAt;
			const spreadBps = calcSpreadBps(bid, ask);
			// Dynamic Gate funding clock: test each candidate strictly against `> now` so stale WS never masks fresh REST clock!
			const itemNextApplyRaw = num(item.funding_next_apply);
			const itemNextMs = itemNextApplyRaw && itemNextApplyRaw > 0 ? (itemNextApplyRaw < 1e12 ? itemNextApplyRaw * 1000 : itemNextApplyRaw) : null;
			const wsNextMs = useWsFunding && wsOverlay?.nextFundingTimeMs && wsOverlay.nextFundingTimeMs > now ? wsOverlay.nextFundingTimeMs : null;
			const nextFundingTimeMs = wsNextMs
				?? (itemNextMs && itemNextMs > now ? itemNextMs : null)
				?? (meta.nextFundingMs && meta.nextFundingMs > now ? meta.nextFundingMs : null);
			const rawFundingRate = useWsFunding ? wsFundingRate : num(item.funding_rate);
			// If Gate funding clock is expired/unavailable, invalidate funding rate & cashflow consistently with Binance/OKX (P1-4)
			const fundingRate = nextFundingTimeMs !== null && recent(fundingAt, MAX_FUNDING_AGE_MS, now) ? rawFundingRate : null;
			const fundingIntervalHours = meta.intervalHours;
			const { dailyPct, annualizedPct } = calcFundingNormalized(fundingRate, fundingIntervalHours);
			const markPrice = (useWsTick && wsOverlay?.markPrice != null ? wsOverlay.markPrice : num(item.mark_price));
			const indexPrice = (useWsTick && wsOverlay?.indexPrice != null ? wsOverlay.indexPrice : num(item.index_price));
			const totalSize = num(item.total_size);
			const mult = meta.quantoMultiplier;
			// total_size belongs to the REST ticker. A newer WS price must not
			// revalue a cached OI or move its timestamp.
			const refPx = num(item.mark_price) ?? num(item.last) ?? 0;
			const openInterestBase = totalSize !== null && totalSize >= 0 ? Number((totalSize * mult).toFixed(6)) : null;
			const openInterestUsd = openInterestBase !== null && refPx > 0 ? Number((openInterestBase * refPx).toFixed(2)) : null;
			const oi = openInterestMetrics("gate", contract, mult, restObservedAt, openInterestBase, openInterestUsd, now);
			const amplitude24hPct =
				high24h !== null && low24h !== null && low24h > 0
					? Number((((high24h - low24h) / low24h) * 100).toFixed(2))
					: null;
			const rangePos24h =
				high24h !== null && low24h !== null && high24h > low24h
					? Number(Math.max(0, Math.min(1, (price - low24h) / (high24h - low24h))).toFixed(4))
					: null;
			const listedAtMs = meta?.listedAtMs ?? null;
			const listedDays = listedAtMs ? Math.max(0, Math.floor((now - listedAtMs) / 86_400_000)) : null;

			recordRollingPoint("gate", base, price, observedAt);
			const rolling = computeRollingMetrics("gate", base, price, observedAt);
			const quoteFresh = classifyFieldFreshness(observedAt, now, MAX_QUOTE_AGE_MS);
			const bookFresh = classifyFieldFreshness(bookAt, now, MAX_QUOTE_AGE_MS);

			rows.push({
				symbol: base,
				contract,
				exchange: "gate",
				assetClass: "crypto_perp",
				instrumentRef: buildInstrumentRef({
					venue: "gate",
					assetClass: "crypto_perp",
					nativeInstrumentId: contract,
					underlyingId: base,
					unitScale: meta.quantoMultiplier,
				}),
				price,
				bid,
				ask,
				spreadBps,
				priceChange5m: rolling.priceChange5m,
				priceChange15m: rolling.priceChange15m,
				priceChange1h: rolling.priceChange1h,
				priceChange24h: Number(priceChange24h.toFixed(2)),
				quoteVolume24h,
				quoteVolumeIsEstimate: false,
				high24h,
				low24h,
				amplitude24hPct,
				rangePos24h,
				fundingRate,
				fundingIntervalHours,
				fundingDailyPct: dailyPct,
				fundingAnnualizedPct: annualizedPct,
				nextFundingTimeMs,
				markPrice,
				indexPrice,
				basisBps: calcBasisBps(markPrice, indexPrice),
				openInterestBase: oi.openInterestBase,
				openInterestUsd: oi.openInterestUsd,
				oiChange15mPct: oi.oiChange15mPct,
				oiAt: oi.oiAt,
				oiWindowStartAt: oi.oiWindowStartAt,
				oiBaseChange15mPct: oi.oiBaseChange15mPct,
				freshness: {
					quote: quoteFresh.state,
					book: bookFresh.state,
					funding: fundingRate !== null ? classifyFieldFreshness(fundingAt, now, MAX_FUNDING_AGE_MS).state : "stale",
					quoteAgeMs: quoteFresh.ageMs,
				},
				listedAtMs,
				listedDays,
				sparkline: rolling.sparkline,
				tags: deriveRowTags({ listedDays, fundingRate, amplitude24hPct, spreadBps }),
				observedAt,
				bookAt,
				fundingAt,
			});
		}

		marketBoardRealtimeHub.setKnownContracts("gate", contractMeta.keys());

		const health: VenueFeedHealth = {
			exchange: "gate",
			ok: rows.length > 0,
			stale: tickersRes.stale,
			coolingDown: isExchangeEndpointCoolingDown("ticker", "gate"),
			symbolCount: rows.length,
			fetchedAt: tickersRes.fetchedAt,
			fundingFetchedAt: tickersRes.fetchedAt,
			oiFetchedAt: tickersRes.fetchedAt,
			error: null,
		};
		attachIssue(health, expiredQuotes, ...(clockRes ? [clockRes] : []));
		return publish({ exchange: "gate", rows, health }, version);
	} catch (error) {
		return failedSnapshot("gate", error);
	}
}

function deriveRowTags(input: {
	listedDays: number | null;
	fundingRate: number | null;
	amplitude24hPct: number | null;
	spreadBps: number | null;
}): MarketBoardRow["tags"] {
	const tags: MarketBoardRow["tags"] = [];
	if (input.listedDays !== null && input.listedDays <= 30) tags.push("new_listing");
	if (input.fundingRate !== null && input.fundingRate >= 0.0005) tags.push("high_funding");
	if (input.fundingRate !== null && input.fundingRate <= -0.0003) tags.push("negative_funding");
	if (input.amplitude24hPct !== null && input.amplitude24hPct >= 15) tags.push("high_volatility");
	if (input.spreadBps !== null && input.spreadBps <= 1.5) tags.push("tight_spread");
	return tags;
}

export async function fetchVenueBoardSnapshot(exchange: MarketBoardExchange): Promise<RawVenueSnapshot> {
	if (customSnapshotOverride) {
		const snap = await customSnapshotOverride(exchange);
		venueHealthMap[exchange] = snap.health;
		return snap;
	}
	const pending = loading.get(exchange);
	if (pending) return pending;
	const task = ({ binance: fetchBinanceSnapshot, okx: fetchOkxSnapshot, gate: fetchGateSnapshot })[exchange]();
	loading.set(exchange, task);
	try {
		return await task;
	} finally {
		if (loading.get(exchange) === task) loading.delete(exchange);
	}
}

export async function fetchAllVenuesBoardSnapshots(): Promise<Record<MarketBoardExchange, RawVenueSnapshot>> {
	const [binance, okx, gate] = await Promise.all([
		fetchVenueBoardSnapshot("binance"),
		fetchVenueBoardSnapshot("okx"),
		fetchVenueBoardSnapshot("gate"),
	]);
	return { binance, okx, gate };
}

export function getVenueHealthSnapshot(): Record<MarketBoardExchange, VenueFeedHealth> {
	return {
		binance: { ...venueHealthMap.binance },
		okx: { ...venueHealthMap.okx },
		gate: { ...venueHealthMap.gate },
	};
}

/** A custom transport lets us read a valid cached macro snapshot without
 * ever updating the trading service's cache from a board analysis. Coalesce
 * successes and failures alike, including the six-request cold start. */
export async function fetchBoardOptionsMacro() {
	const ttl = 180_000;
	const result = await cachedRead("mb:options", ttl, () => readOptionsMacroContext({
		transport: async (input, init) => {
			const path = new URL(String(input)).pathname;
			const group = path.endsWith("/exchangeInfo") ? "exchangeInfo" : path.endsWith("/openInterest") ? "openInterest" : "ticker";
			reserveBoardBudget("binance", true, 1);
			if (!exchangeRateLimiter.tryAcquireSparePublic("binance", group, 1)) {
				throw new BoardBudgetError("榜单等待空闲行情额度");
			}
			return withConsumer("market-boards", () => timedRequest("binance", group, () => fetch(input, init)));
		},
	}));
	const macro = result.value;
	return macro && recent(macro.observedAtMs, ttl) ? macro : null;
}

/**
 * Public 1H klines reader for any of the three venues (used by read-only AI portfolio analyzer).
 * Normalized to `{ t (seconds), o, h, l, c, v, sum }` matching SharedMarketDataCache & closedRegimeCandles.
 */
export async function fetchPublicHourlyCandles(
	exchange: MarketBoardExchange,
	baseSymbol: string,
	limit = 241,
): Promise<Array<{ t: number; o: number; h: number; l: number; c: number; v: number; sum?: number }>> {
	const sym = normalizeBase(baseSymbol);
	if (!sym) return [];
	const safeLimit = Math.max(24, Math.min(241, Math.floor(limit)));
	const hour = Math.floor(Date.now() / 3_600_000);
	const cacheKey = `mb:candles:${hour}:1h:${exchange}:${sym}:${safeLimit}`;
	const res = await cachedRead(
		cacheKey,
		60_000,
		async () => {
			if (exchange === "binance") {
				const rows = await fetchPublicJson(
					`${BINANCE_PUBLIC_BASE}/fapi/v1/klines?symbol=${encodeURIComponent(sym)}USDT&interval=1h&limit=${safeLimit}`,
					"binance",
					"candles",
					publicWeight("/fapi/v1/klines", { limit: safeLimit }),
				);
				if (!Array.isArray(rows)) return [];
				return rows.map((c: any[]) => ({
					t: Math.floor(Number(c[0]) / 1000),
					o: Number(c[1]),
					h: Number(c[2]),
					l: Number(c[3]),
					c: Number(c[4]),
					v: Number(c[5]),
					sum: Number(c[7]),
				}));
			}
			if (exchange === "okx") {
				const json = await fetchOkxPublicPath(
					`/api/v5/market/candles?instId=${encodeURIComponent(sym)}-USDT-SWAP&bar=1H&limit=${safeLimit}`,
					"candles",
				);
				const rows = Array.isArray(json?.data) ? json.data : [];
				return rows
					.map((c: any[]) => ({
						t: Math.floor(Number(c[0]) / 1000),
						o: Number(c[1]),
						h: Number(c[2]),
						l: Number(c[3]),
						c: Number(c[4]),
						v: Number(c[5]),
						sum: Number(c[7] ?? Number(c[6]) * Number(c[4])),
						confirm: c[8],
					}))
					.sort((a: any, b: any) => a.t - b.t);
			}
			const baseUrl = gatePublicRestBaseUrl(false);
			const rows = await fetchPublicJson(
				`${baseUrl}/api/v4/futures/usdt/candlesticks?contract=${encodeURIComponent(sym)}_USDT&interval=1h&limit=${safeLimit}`,
				"gate",
				"candles",
				1,
			);
			if (!Array.isArray(rows)) return [];
			return rows
				.map((c: any) => ({
					t: Math.floor(Number(c.t)),
					o: Number(c.o),
					h: Number(c.h),
					l: Number(c.l),
					c: Number(c.c),
					v: Number(c.v ?? 0),
					sum: Number(c.sum ?? 0),
				}))
				.sort((a: any, b: any) => a.t - b.t);
		},
	);
	return res.value;
}

/** Up to 90 previous settlements plus the latest observation, irrespective of interval. */
export async function fetchPublicFundingHistory(
	exchange: MarketBoardExchange,
	baseSymbol: string,
	limit = 92,
): Promise<FundingRateHistoryPoint[]> {
	const sym = normalizeBase(baseSymbol);
	if (!sym) return [];
	limit = Math.max(1, Math.min(100, Math.floor(limit)));
	const cacheKey = ["mb", "fundingHist", exchange, sym, limit].join(":");
	const res = await cachedRead(
		cacheKey,
		15 * 60_000,
		async () => {
			if (exchange === "binance") {
				const rows = await fetchPublicJson(
					`${BINANCE_PUBLIC_BASE}/fapi/v1/fundingRate?symbol=${encodeURIComponent(sym)}USDT&limit=${limit}`,
					"binance",
					"funding",
					1,
				);
				return Array.isArray(rows) ? rows : [];
			}
			if (exchange === "okx") {
				const json = await fetchOkxPublicPath(
					`/api/v5/public/funding-rate-history?instId=${encodeURIComponent(sym)}-USDT-SWAP&limit=${Math.min(100, limit)}`,
					"funding",
				);
				const rows = Array.isArray(json?.data) ? json.data : [];
				return rows
					.map((r: any): { t: number; r: number } | null => {
						const realized = num(r?.realizedRate);
						const t = num(r?.fundingTime);
						return realized !== null && t !== null ? { t, r: realized } : null;
					})
					.filter((item: { t: number; r: number } | null): item is { t: number; r: number } => item !== null);
			}
			const baseUrl = gatePublicRestBaseUrl(false);
			const rows = await fetchPublicJson(
				`${baseUrl}/api/v4/futures/usdt/funding_rate?contract=${encodeURIComponent(sym)}_USDT&limit=${limit}`,
				"gate",
				"funding",
				1,
			);
			return Array.isArray(rows) ? rows : [];
		},
	);
	return res.value;
}
