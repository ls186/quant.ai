/**
 * Tiered Historical Replay Engine (M3.1b — v2 Section 6.3).
 *
 * Tiers:
 * - R0 (`cashflow`): Discrete realized funding settlements per leg. No fill or intraday margin claims.
 * - R1 (`price_scenario`): R0 + 1H kline/mark price trajectory, stress bounds, and strictly SEPARATE
 *   per-venue margin accounts (NEVER sharing a single cross-venue margin pool; liquidations truncate
 *   subsequent rebound gains on the liquidated venue).
 * - R2 (`quote_depth`): Timestamped dual-leg quote/depth replay; marks `incomplete` if depth archives missing.
 * - R3 (`forward_actual`): Separates frozen forward simulation outcomes from verified actual execution/bill records.
 *
 * Data engineering & isolation invariants:
 * - Credential-free, globally rate-limit-aware paginated readers reusing `loadSettledFundingRates`
 *   (strictly preserving OKX's 80-day bound & `realizedRate`-only contract; Gate sec->ms with raw value retained;
 *   respects `exchangeRateLimiter.tryAcquireSparePublic`, `isExchangeEndpointCoolingDown`, `noteExchangeRateLimit`, `okxFetch`).
 * - Any upstream business error code, page gap, duplicate OHLCV conflict, raw clock reversal, budget cut, or missing archive
 *   marks `dataStatus: "incomplete"`.
 * - Pure compute executes inside a bounded Node `worker_threads` Worker (`eval: true`, memory limits, AbortSignal terminate)
 *   built directly from `computeHistoricalReplayCore.toString()` (single source of truth, zero drift).
 */

import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import {
	exchangeRateLimiter,
	isExchangeEndpointCoolingDown,
	noteExchangeRateLimit,
} from "../exchangeRateLimiter";
import { loadSettledFundingRates, type SettledFundingRate } from "../fundingRateHistory";
import { gatePublicRestBaseUrl } from "../gateEndpointConfig";
import { okxFetch } from "../okxHttpFetch";
import { tryReserveBoardBudget } from "./publicFeeds";
import type { BoardResearchManifest, MarketBoardExchange } from "./types";

export type HistoricalReplayTier = "R0" | "R1" | "R2" | "R3";

export interface HistoricalFundingPoint {
	timeMs: number;
	rawTimestamp: number;
	rate: number;
	rateType: "Regular" | "Special";
	markPrice?: number;
	/** Optional historical predicted rate known strictly BEFORE settlement (never backfilled from settled rate). */
	predictedRateBefore?: number | null;
}

export interface HistoricalHourlyCandle {
	timeMs: number;
	open: number;
	high: number;
	low: number;
	close: number;
	volume?: number;
}

export interface HistoricalQuoteDepthFrame {
	observedAt: number;
	longAsk: number;
	longAskDepthUsdt: number;
	shortBid: number;
	shortBidDepthUsdt: number;
	predictedLongFundingRate?: number | null;
	predictedShortFundingRate?: number | null;
	latencyMs?: number;
	disconnected?: boolean;
}

export interface ActualExecutionRecord {
	recordId: string;
	timeMs: number;
	symbol: string;
	netPnlUsdt: number;
	feeUsdt: number;
	fundingUsdt: number;
	source: "actual_order_bill" | "forward_simulation";
}

export interface VerifiedSeriesMetadata {
	exchange: MarketBoardExchange;
	symbol: string;
	kind: "funding" | "kline_1h";
	status: "complete" | "incomplete";
	requestedStartMs: number;
	requestedEndMs: number;
	actualFirstMs: number | null;
	actualLastMs: number | null;
	recordCount: number;
	pagesFetched: number;
	unit: "ms" | "sec_to_ms";
	sourceVersion: string;
	contentChecksum: string;
	gaps: string[];
}

export interface VenueMarginAccountSnapshot {
	exchange: MarketBoardExchange;
	initialBalanceUsdt: number;
	finalEquityUsdt: number;
	realizedFundingUsdt: number;
	realizedPricePnlUsdt: number;
	feesPaidUsdt: number;
	minEquityUsdt: number;
	maxDrawdownPct: number;
	peakNotionalUsdt: number;
	maintenanceMarginRate: number;
	liquidationTriggered: boolean;
	liquidationTruncated: boolean;
	liquidationAtMs: number | null;
	liquidationWindowMs: { startMs: number; endMs: number } | null;
}

export interface ReplayLegSummary {
	symbol: string;
	candidateKey: string;
	mode: "cross_arb" | "weighted_leg";
	longExchange: MarketBoardExchange | null;
	shortExchange: MarketBoardExchange | null;
	direction: "long" | "short" | "cross_arb";
	weightPct: number;
	notionalUsdt: number;
	fundingEventsCount: number;
	longFundingUsdt: number;
	shortFundingUsdt: number;
	netFundingUsdt: number;
	pricePnlUsdt: number | null;
	feesUsdt: number;
	/** Null in R1+ when required 1H kline price trajectory is incomplete (never defaults missing PnL to 0). */
	netTotalPnlUsdt: number | null;
	sameMsAmbiguousEvents: number;
	sameMsBoundsUsdt: { conservative: number | null; optimistic: number | null };
	stressPriceShockUsdt: { adverse: number; favorable: number } | null;
	dataStatus: "complete" | "incomplete";
	gaps: string[];
}

export interface HistoricalReplayResult {
	replayTier: HistoricalReplayTier;
	tierDisclosure: string;
	replayKind: "cross_arb" | "weighted_basket";
	executedInWorker: boolean;
	dataStatus: "complete" | "incomplete";
	requestedWindow: { startMs: number; endMs: number; lookbackDays: number };
	effectiveWindow: { startMs: number; endMs: number } | null;
	/** Two intrabar orderings, not exact event times or guaranteed upper/lower bounds. */
	hourlyStress: {
		earlyExtreme: { liquidation: boolean; netPnlUsdt: number };
		lateExtreme: { liquidation: boolean; netPnlUsdt: number };
	} | null;
	seriesAudits: VerifiedSeriesMetadata[];
	venueMarginAccounts: VenueMarginAccountSnapshot[];
	sharedMarginPoolUsed: false;
	weightsAudit: {
		longWeightPct: number;
		shortWeightPct: number;
		grossWeightPct: number;
		netExposurePct: number;
		cashPct: number;
		overAllocated: boolean;
		excludedItems: Array<{ symbol: string; reason: string }>;
	};
	legs: ReplayLegSummary[];
	totals: {
		notionalDeployedUsdt: number;
		netFundingUsdt: number;
		pricePnlUsdt: number | null;
		pricePnlComplete: boolean;
		uncoveredPriceNotionalUsdt: number;
		feesUsdt: number;
		/** Reflects liquidation truncation when any venue triggers independent maintenance margin breach; null if R1+ price data incomplete. */
		netTotalPnlUsdt: number | null;
		sameMsConservativeNetPnlUsdt: number | null;
		sameMsOptimisticNetPnlUsdt: number | null;
		sameMsAmbiguousEventCount: number;
		anyVenueLiquidationTriggered: boolean;
	};
	r2DepthSummary?: {
		framesChecked: number;
		disconnectedFrames: number;
		avgExecutableSpreadBps: number | null;
		estimatedPartialFillRatePct: number | null;
	} | null;
	r3Comparison?: {
		forwardSimulatedCount: number;
		forwardSimulatedNetPnlUsdt: number;
		actualRecordCount: number;
		actualNetPnlUsdt: number;
		note: string;
	} | null;
	biasDisclosures: string[];
	gaps: string[];
	canApplyToLive: false;
}

export interface HistoricalReplayComputeInput {
	tier: HistoricalReplayTier;
	replayKind: "cross_arb" | "weighted_basket";
	startMs: number;
	endMs: number;
	lookbackDays: number;
	initialBalancePerVenueUsdt: number;
	maintenanceMarginRate: number;
	feeBpsPerLeg: number;
	stressShockBps: number;
	entryTimestampMs: number;
	exitTimestampMs: number;
	weightsAudit: HistoricalReplayResult["weightsAudit"];
	legs: Array<{
		symbol: string;
		candidateKey: string;
		direction: "long" | "short" | "cross_arb";
		longExchange: MarketBoardExchange | null;
		shortExchange: MarketBoardExchange | null;
		weightPct: number;
		notionalUsdt: number;
		longFunding: HistoricalFundingPoint[];
		shortFunding: HistoricalFundingPoint[];
		longCandles: HistoricalHourlyCandle[];
		shortCandles: HistoricalHourlyCandle[];
		quoteDepthFrames?: HistoricalQuoteDepthFrame[];
		seriesGaps: string[];
	}>;
	seriesAudits: VerifiedSeriesMetadata[];
	actualRecords?: ActualExecutionRecord[];
	globalGaps: string[];
	extraBiasDisclosures?: string[];
}

export type PublicJsonFetcher = (url: string) => Promise<unknown>;

const BINANCE_PUBLIC_BASE = "https://fapi.binance.com";
const OKX_PUBLIC_BASE = "https://www.okx.com";
const OKX_MAX_HISTORY_DAYS = 80;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/**
 * Globally rate-limit-governed public fetcher for research replay (P0-3).
 * Checks endpoint 429/418 cooldowns, acquires spare public quota from `exchangeRateLimiter`,
 * routes OKX through `okxFetch`, and feeds HTTP 429/418 / OKX 50011 back into cooldown tracking.
 */
async function guardedPublicFetcher(
	exchange: MarketBoardExchange,
	group: "funding" | "candles",
	weight: number,
	url: string,
	signal?: AbortSignal,
): Promise<unknown> {
	if (signal?.aborted) throw new Error("cancelled");
	if (isExchangeEndpointCoolingDown(group, exchange) || isExchangeEndpointCoolingDown("ticker", exchange)) {
		throw new Error(`exchange_rate_limit_cooldown:${exchange}`);
	}
	if (!exchangeRateLimiter.tryAcquireSparePublic(exchange, group, weight)) {
		throw new Error(`exchange_spare_quota_exhausted:${exchange}`);
	}
	const doFetch = exchange === "okx" ? okxFetch : fetch;
	const resp = await doFetch(url, {
		method: "GET",
		headers: { Accept: "application/json" },
		signal,
	});
	if (resp.status === 429 || resp.status === 418) {
		noteExchangeRateLimit(group, new Error(`HTTP ${resp.status}`), exchange, resp.headers);
		throw new Error(`HTTP ${resp.status} rate limited on ${exchange}`);
	}
	if (!resp.ok) {
		throw new Error(`HTTP ${resp.status} fetching ${new URL(url).pathname}`);
	}
	const json = await resp.json();
	// Validate exchange-level error envelopes so rate-limit payloads are NEVER mistaken for empty pages (P0-3)
	if (exchange === "okx") {
		if (!json || typeof json !== "object" || String((json as { code?: unknown }).code) !== "0") {
			const code = (json as { code?: unknown } | null)?.code;
			if (String(code) === "50011") {
				noteExchangeRateLimit(group, new Error(`OKX ${code}`), "okx", resp.headers);
			}
			throw new Error(`okx_api_error:${String(code ?? "unknown")}`);
		}
	} else if (exchange === "binance" && json && typeof json === "object" && !Array.isArray(json)) {
		const code = (json as { code?: unknown }).code;
		if (typeof code === "number" && code < 0) {
			if (code === -1003 || code === -1015) {
				noteExchangeRateLimit(group, new Error(`Binance ${code}`), "binance", resp.headers);
			}
			throw new Error(`binance_api_error:${code}`);
		}
	}
	return json;
}

function validateUpstreamEnvelope(exchange: MarketBoardExchange, json: unknown): unknown[] {
	if (exchange === "okx") {
		if (!json || typeof json !== "object") throw new Error("okx_invalid_response");
		const obj = json as { code?: unknown; data?: unknown };
		if (obj.code !== undefined && String(obj.code) !== "0") {
			throw new Error(`okx_api_error:${String(obj.code)}`);
		}
		if (!Array.isArray(obj.data)) throw new Error("funding_history_non_array_response");
		return obj.data;
	}
	if (exchange === "binance" && json && typeof json === "object" && !Array.isArray(json)) {
		const code = (json as { code?: unknown }).code;
		if (typeof code === "number" && code < 0) {
			throw new Error(`binance_api_error:${code}`);
		}
	}
	if (!Array.isArray(json)) {
		throw new Error("funding_history_non_array_response");
	}
	return json;
}

function checksumRecords(records: unknown[]): string {
	return createHash("sha256").update(JSON.stringify(records)).digest("hex").slice(0, 16);
}

/**
 * Credential-free, budget-governed, strictly paginated settled funding-rate reader.
 * Reuses `loadSettledFundingRates` (OKX 80-day bound & `realizedRate` only, Gate sec->ms,
 * duplicate/conflict/page-drop detection). Validates upstream business codes, raw page clock monotonicity,
 * and tight 1.25x interval gap bounds. Never returns a silent empty array as complete proof.
 */
export async function fetchVerifiedResearchFundingHistory(
	exchange: MarketBoardExchange,
	baseSymbol: string,
	startMs: number,
	endMs: number,
	deps: {
		fetcher?: PublicJsonFetcher;
		reserveBudget?: (ex: MarketBoardExchange, weight: number) => boolean;
		nowMs?: number;
		signal?: AbortSignal;
	} = {},
): Promise<{ records: HistoricalFundingPoint[]; meta: VerifiedSeriesMetadata }> {
	const symbol = String(baseSymbol || "").trim().toUpperCase();
	const nowMs = deps.nowMs ?? Date.now();
	const reqStart = Math.floor(startMs);
	const reqEnd = Math.min(Math.floor(endMs), nowMs);
	const gaps: string[] = [];
	const unit: "ms" | "sec_to_ms" = exchange === "gate" ? "sec_to_ms" : "ms";
	const sourceVersion = exchange === "binance"
		? "binance-fapi-v1-fundingRate"
		: exchange === "okx"
			? "okx-v5-public-funding-rate-history"
			: "gate-v4-futures-usdt-funding_rate";

	let pagesFetched = 0;
	let rawClockReversalDetected = false;
	const rawTimestampByMs = new Map<number, number>();

	const makeIncomplete = (reason: string, partial: HistoricalFundingPoint[] = []): { records: HistoricalFundingPoint[]; meta: VerifiedSeriesMetadata } => {
		if (!gaps.includes(reason)) gaps.push(reason);
		return {
			records: partial,
			meta: {
				exchange,
				symbol,
				kind: "funding",
				status: "incomplete",
				requestedStartMs: reqStart,
				requestedEndMs: reqEnd,
				actualFirstMs: partial.length > 0 ? partial[0].timeMs : null,
				actualLastMs: partial.length > 0 ? partial[partial.length - 1].timeMs : null,
				recordCount: partial.length,
				pagesFetched,
				unit,
				sourceVersion,
				contentChecksum: checksumRecords(partial),
				gaps,
			},
		};
	};

	if (!symbol || !Number.isSafeInteger(reqStart) || !Number.isSafeInteger(reqEnd) || reqStart <= 0 || reqStart >= reqEnd) {
		return makeIncomplete("invalid_requested_time_window");
	}
	if (exchange === "okx" && reqStart < nowMs - OKX_MAX_HISTORY_DAYS * DAY_MS) {
		return makeIncomplete(`okx_exceeds_${OKX_MAX_HISTORY_DAYS}d_verification_limit`);
	}

	const reserve = deps.reserveBudget ?? ((ex, w) => tryReserveBoardBudget(ex, true, w));
	const fetchJson = deps.fetcher
		?? ((url) => guardedPublicFetcher(exchange, "funding", 1, url, deps.signal));
	const venueSymbol = exchange === "binance"
		? `${symbol}USDT`
		: exchange === "okx"
			? `${symbol}-USDT-SWAP`
			: `${symbol}_USDT`;

	const pageSize = exchange === "okx" ? 100 : 200;

	let settled: SettledFundingRate[];
	try {
		settled = await loadSettledFundingRates(
			exchange,
			venueSymbol,
			{ startTime: reqStart, endTime: reqEnd, limit: pageSize },
			async (params) => {
				if (deps.signal?.aborted) throw new Error("cancelled");
				if (!reserve(exchange, 1)) {
					throw new Error("research_budget_exhausted");
				}
				pagesFetched++;
				const qs = new URLSearchParams();
				for (const [k, v] of Object.entries(params)) {
					qs.set(k, String(v));
				}
				let url: string;
				if (exchange === "binance") {
					url = `${BINANCE_PUBLIC_BASE}/fapi/v1/fundingRate?${qs.toString()}`;
				} else if (exchange === "okx") {
					url = `${OKX_PUBLIC_BASE}/api/v5/public/funding-rate-history?${qs.toString()}`;
				} else {
					qs.set("contract", venueSymbol);
					url = `${gatePublicRestBaseUrl(false)}/api/v4/futures/usdt/funding_rate?${qs.toString()}`;
				}
				const json = await fetchJson(url);
				const rows = validateUpstreamEnvelope(exchange, json);

				// Check raw upstream page timestamp monotonicity BEFORE sorting (catches genuine clock reversals, P0-3)
				const pageTs: number[] = [];
				for (const row of rows) {
					if (!row || typeof row !== "object") continue;
					const rec = row as Record<string, unknown>;
					if (exchange === "gate") {
						const rawSec = Number(rec.t ?? rec.time ?? rec.timestamp);
						if (Number.isFinite(rawSec) && rawSec > 0) {
							rawTimestampByMs.set(rawSec * 1000, rawSec);
							pageTs.push(rawSec * 1000);
						}
					} else {
						const rawMs = Number(rec.fundingTime);
						if (Number.isFinite(rawMs) && rawMs > 0) {
							rawTimestampByMs.set(rawMs, rawMs);
							pageTs.push(rawMs);
						}
					}
				}
				if (pageTs.length >= 3) {
					let ascViolations = 0;
					let descViolations = 0;
					for (let i = 1; i < pageTs.length; i++) {
						if (pageTs[i] < pageTs[i - 1]) ascViolations++;
						if (pageTs[i] > pageTs[i - 1]) descViolations++;
					}
					if (ascViolations > 0 && descViolations > 0) {
						rawClockReversalDetected = true;
					}
				}
				return rows;
			},
		);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return makeIncomplete(`funding_fetch_error:${msg}`);
	}

	const records: HistoricalFundingPoint[] = settled.map((pt) => ({
		timeMs: pt.t,
		rawTimestamp: rawTimestampByMs.get(pt.t) ?? (exchange === "gate" ? Math.floor(pt.t / 1000) : pt.t),
		rate: pt.r,
		rateType: pt.rateType,
		...(pt.markPrice !== undefined ? { markPrice: pt.markPrice } : {}),
		predictedRateBefore: null,
	}));

	if (rawClockReversalDetected) {
		gaps.push("funding_clock_reversal");
	}
	if (records.length === 0) {
		return makeIncomplete("empty_funding_history_not_proof");
	}

	// Tight gap bound: > 1.25x median settlement interval catches even a single missed settlement (P0-3)
	const diffs: number[] = [];
	for (let i = 1; i < records.length; i++) {
		const d = records[i].timeMs - records[i - 1].timeMs;
		if (d > 0) diffs.push(d);
	}
	const sortedDiffs = [...diffs].sort((a, b) => a - b);
	const typicalIntervalMs = sortedDiffs.length > 0 ? sortedDiffs[Math.floor(sortedDiffs.length / 2)] : 8 * HOUR_MS;
	const maxAllowedGapMs = Math.round(typicalIntervalMs * 1.25);
	for (let i = 1; i < records.length; i++) {
		if (records[i].timeMs - records[i - 1].timeMs > maxAllowedGapMs) {
			gaps.push(`funding_internal_gap:${records[i - 1].timeMs}->${records[i].timeMs}`);
			break;
		}
	}
	if (records[0].timeMs - reqStart > maxAllowedGapMs) {
		gaps.push(`funding_leading_uncovered:${reqStart}->${records[0].timeMs}`);
	}
	if (reqEnd - records[records.length - 1].timeMs > maxAllowedGapMs) {
		gaps.push(`funding_trailing_uncovered:${records[records.length - 1].timeMs}->${reqEnd}`);
	}

	return {
		records,
		meta: {
			exchange,
			symbol,
			kind: "funding",
			status: gaps.length === 0 ? "complete" : "incomplete",
			requestedStartMs: reqStart,
			requestedEndMs: reqEnd,
			actualFirstMs: records[0].timeMs,
			actualLastMs: records[records.length - 1].timeMs,
			recordCount: records.length,
			pagesFetched,
			unit,
			sourceVersion,
			contentChecksum: checksumRecords(records),
			gaps,
		},
	};
}

/**
 * Credential-free, globally rate-limit-aware, paginated 1H kline reader for R1 price scenarios.
 * Validates OKX/Binance error envelopes, raw page monotonicity, full OHLCV duplicate conflicts,
 * and strict 1-hour continuity (> HOUR_MS marks `incomplete`).
 */
export async function fetchVerifiedResearchHourlyKlines(
	exchange: MarketBoardExchange,
	baseSymbol: string,
	startMs: number,
	endMs: number,
	deps: {
		fetcher?: PublicJsonFetcher;
		reserveBudget?: (ex: MarketBoardExchange, weight: number) => boolean;
		nowMs?: number;
		signal?: AbortSignal;
	} = {},
): Promise<{ records: HistoricalHourlyCandle[]; meta: VerifiedSeriesMetadata }> {
	const symbol = String(baseSymbol || "").trim().toUpperCase();
	const nowMs = deps.nowMs ?? Date.now();
	const reqStart = Math.ceil(startMs / HOUR_MS) * HOUR_MS;
	const reqEnd = Math.min(Math.floor(endMs / HOUR_MS) * HOUR_MS, Math.floor(nowMs / HOUR_MS) * HOUR_MS);
	const gaps: string[] = [];
	const unit: "ms" | "sec_to_ms" = exchange === "gate" ? "sec_to_ms" : "ms";
	const sourceVersion = exchange === "binance"
		? "binance-fapi-v1-klines-1h"
		: exchange === "okx"
			? "okx-v5-market-history-candles-1H"
			: "gate-v4-futures-usdt-candlesticks-1h";

	let pagesFetched = 0;
	const byTime = new Map<number, HistoricalHourlyCandle>();
	const makeResult = (forcedIncompleteReason?: string) => {
		if (forcedIncompleteReason && !gaps.includes(forcedIncompleteReason)) {
			gaps.push(forcedIncompleteReason);
		}
		const records = [...byTime.values()].sort((a, b) => a.timeMs - b.timeMs);
		return {
			records,
			meta: {
				exchange,
				symbol,
				kind: "kline_1h" as const,
				status: gaps.length === 0 && records.length > 0 ? ("complete" as const) : ("incomplete" as const),
				requestedStartMs: reqStart,
				requestedEndMs: reqEnd,
				actualFirstMs: records.length > 0 ? records[0].timeMs : null,
				actualLastMs: records.length > 0 ? records[records.length - 1].timeMs : null,
				recordCount: records.length,
				pagesFetched,
				unit,
				sourceVersion,
				contentChecksum: checksumRecords(records),
				gaps,
			},
		};
	};

	if (!symbol || !Number.isSafeInteger(reqStart) || !Number.isSafeInteger(reqEnd) || reqStart <= 0 || reqStart >= reqEnd) {
		return makeResult("invalid_kline_window");
	}

	const reserve = deps.reserveBudget ?? ((ex, w) => tryReserveBoardBudget(ex, true, w));
	const weight = exchange === "binance" ? 2 : 1;
	const fetchJson = deps.fetcher
		?? ((url) => guardedPublicFetcher(exchange, "candles", weight, url, deps.signal));
	const pageLimit = exchange === "okx" ? 100 : exchange === "binance" ? 499 : 200;
	const maxPages = 32;

	// All venue cursors below refer to candle opening times, inclusive.
	let cursorEnd = reqEnd - HOUR_MS;
	try {
		while (cursorEnd >= reqStart && pagesFetched < maxPages) {
			if (deps.signal?.aborted) throw new Error("cancelled");
			if (!reserve(exchange, weight)) {
				return makeResult("research_budget_exhausted");
			}
			pagesFetched++;
			const windowStart = Math.max(reqStart, cursorEnd - (pageLimit - 1) * HOUR_MS);
			let url: string;
			if (exchange === "binance") {
				url = `${BINANCE_PUBLIC_BASE}/fapi/v1/klines?symbol=${encodeURIComponent(symbol)}USDT&interval=1h&startTime=${windowStart}&endTime=${cursorEnd}&limit=${pageLimit}`;
			} else if (exchange === "okx") {
				url = `${OKX_PUBLIC_BASE}/api/v5/market/history-candles?instId=${encodeURIComponent(symbol)}-USDT-SWAP&bar=1H&after=${cursorEnd + 1}&before=${Math.max(0, windowStart - 1)}&limit=${pageLimit}`;
			} else {
				const fromSec = Math.floor(windowStart / 1000);
				const toSec = Math.floor(cursorEnd / 1000);
				url = `${gatePublicRestBaseUrl(false)}/api/v4/futures/usdt/candlesticks?contract=${encodeURIComponent(symbol)}_USDT&interval=1h&from=${fromSec}&to=${toSec}`;
			}
			const json = await fetchJson(url);
			const rawRows = validateUpstreamEnvelope(exchange, json);
			if (rawRows.length === 0) {
				gaps.push(`kline_empty_page:${windowStart}->${cursorEnd}`);
				if (windowStart <= reqStart) break;
				cursorEnd = windowStart - HOUR_MS;
				continue;
			}
			let earliestInPage = Infinity;
			const pageTs: number[] = [];
			for (const row of rawRows) {
				let candle: HistoricalHourlyCandle | null = null;
				if (exchange === "binance" && Array.isArray(row)) {
					candle = {
						timeMs: Number(row[0]),
						open: Number(row[1]),
						high: Number(row[2]),
						low: Number(row[3]),
						close: Number(row[4]),
						volume: Number(row[5]),
					};
				} else if (exchange === "okx" && Array.isArray(row)) {
					candle = {
						timeMs: Number(row[0]),
						open: Number(row[1]),
						high: Number(row[2]),
						low: Number(row[3]),
						close: Number(row[4]),
						volume: Number(row[5]),
					};
				} else if (exchange === "gate" && row && typeof row === "object") {
					const r = row as Record<string, unknown>;
					candle = {
						timeMs: Number(r.t) * 1000,
						open: Number(r.o),
						high: Number(r.h),
						low: Number(r.l),
						close: Number(r.c),
						volume: Number(r.v ?? 0),
					};
				}
				if (
					!candle
					|| !Number.isFinite(candle.timeMs)
					|| !Number.isFinite(candle.open) || candle.open <= 0
					|| !Number.isFinite(candle.high) || candle.high <= 0
					|| !Number.isFinite(candle.low) || candle.low <= 0
					|| !Number.isFinite(candle.close) || candle.close <= 0
				) {
					return makeResult("kline_invalid_candle_row");
				}
				if (candle.timeMs < reqStart || candle.timeMs + HOUR_MS > reqEnd) continue;
				if (!Number.isSafeInteger(candle.timeMs) || candle.timeMs % HOUR_MS !== 0) return makeResult("kline_unaligned");
				if (exchange === "okx" && Array.isArray(row) && row[8] !== undefined && String(row[8]) !== "1") {
					return makeResult("kline_unconfirmed");
				}
				pageTs.push(candle.timeMs);
				const prev = byTime.get(candle.timeMs);
				// Full OHLCV duplicate conflict check (P0-3: high/low directly govern R1 liquidation checks)
				if (
					prev
					&& (
						prev.open !== candle.open
						|| prev.high !== candle.high
						|| prev.low !== candle.low
						|| prev.close !== candle.close
						|| (prev.volume ?? 0) !== (candle.volume ?? 0)
					)
				) {
					return makeResult("kline_duplicate_conflict");
				}
				byTime.set(candle.timeMs, candle);
				if (candle.timeMs < earliestInPage) earliestInPage = candle.timeMs;
			}
			// Check raw page timestamp order (catches clock reversals inside a single page)
			if (pageTs.length >= 3) {
				let ascViol = 0;
				let descViol = 0;
				for (let i = 1; i < pageTs.length; i++) {
					if (pageTs[i] < pageTs[i - 1]) ascViol++;
					if (pageTs[i] > pageTs[i - 1]) descViol++;
				}
				if (ascViol > 0 && descViol > 0) {
					gaps.push("kline_clock_reversal");
				}
			}
			if (windowStart <= reqStart || !Number.isFinite(earliestInPage)) break;
			cursorEnd = Math.min(windowStart - HOUR_MS, earliestInPage - HOUR_MS);
		}
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return makeResult(`kline_fetch_error:${msg}`);
	}

	const sorted = [...byTime.values()].sort((a, b) => a.timeMs - b.timeMs);
	if (sorted.length === 0) {
		return makeResult("empty_kline_history_not_proof");
	}
	// Strict 1-hour continuity check (> HOUR_MS catches even a single missing 1H bar, P0-3)
	if (sorted[0].timeMs !== reqStart) {
		gaps.push(`kline_leading_gap:${reqStart}->${sorted[0].timeMs}`);
	}
	if (reqEnd - sorted[sorted.length - 1].timeMs !== HOUR_MS) {
		gaps.push(`kline_trailing_gap:${sorted[sorted.length - 1].timeMs}->${reqEnd}`);
	}
	for (let i = 1; i < sorted.length; i++) {
		if (sorted[i].timeMs - sorted[i - 1].timeMs > HOUR_MS) {
			gaps.push(`kline_missing_hours:${sorted[i - 1].timeMs}->${sorted[i].timeMs}`);
			break;
		}
	}
	return makeResult();
}

// ============================================================================
// SINGLE-SOURCE-OF-TRUTH PURE REPLAY CORE (EXECUTED DIRECTLY OR IN WORKER)
// ============================================================================

/**
 * Self-contained pure synchronous replay computation (zero external closures, zero I/O, zero credentials).
 * Serialized directly via `.toString()` into the Node `worker_threads` runner so sync and worker paths
 * share one single implementation with zero code duplication or behavioral drift (P2-1).
 */
export function computeHistoricalReplayCore(input: HistoricalReplayComputeInput, executedInWorker = false): HistoricalReplayResult {
	const TIER_DISCLOSURES: Record<HistoricalReplayTier, string> = {
		R0: "R0 离散资金费现金流情景：仅基于已结算历史费率模拟分腿现金流，不提供盘口成交、滑点或盘中保证金精度承诺。",
		R1: "R1 价格情景回放：R0 叠加同周期小时 K 线、独立各所保证金账户与压力冲击区间；小时 K 无法证明盘中次序、精确强平或盘口队列成交。",
		R2: "R2 报价与深度回放：基于带采集时间的双腿盘口与预测费率档案评估部分成交与成本分布；被动挂单队列证据不足时按保守范围报告。",
		R3: "R3 前向或实际记录对照：前向仿真与真实委托/资金账单严格分栏展示，不把模拟成交或测试网流动性等同于实盘成交质量。",
	};

	const gaps = [...(input.globalGaps || [])];
	const hour = 3_600_000;
	const start = Math.max(input.startMs, input.entryTimestampMs);
	const end = Math.min(input.endMs, input.exitTimestampMs);
	const entry = input.tier === "R0" ? start : Math.ceil(start / hour) * hour;
	const exit = input.tier === "R0" ? end : Math.floor(end / hour) * hour;
	if (!(entry < exit)) gaps.push("empty_effective_window");
	const biasDisclosures: string[] = [
		"post_hoc_selection_bias: 当前标的/组合选择发生在历史窗口之后，回放仅用于压力与机制情景分析，不可直接归因为实盘前向超额收益。",
		"survivorship_bias_disclosure: 历史公共接口未覆盖全部退市或更名合约，需单列幸存者偏差。",
		...(input.extraBiasDisclosures || []),
	];
	if (input.weightsAudit.excludedItems.length > 0) {
		biasDisclosures.push(`excluded_watch_avoid_or_zero_weight:${input.weightsAudit.excludedItems.length}项，剩余权重保留现金 ${input.weightsAudit.cashPct}%（不静默归一化）。`);
	}

	const venueAccounts = new Map<MarketBoardExchange, VenueMarginAccountSnapshot>();
	const ensureVenue = (ex: MarketBoardExchange): VenueMarginAccountSnapshot => {
		let acc = venueAccounts.get(ex);
		if (!acc) {
			acc = {
				exchange: ex,
				initialBalanceUsdt: input.initialBalancePerVenueUsdt,
				finalEquityUsdt: input.initialBalancePerVenueUsdt,
				realizedFundingUsdt: 0,
				realizedPricePnlUsdt: 0,
				feesPaidUsdt: 0,
				minEquityUsdt: input.initialBalancePerVenueUsdt,
				maxDrawdownPct: 0,
				peakNotionalUsdt: 0,
				maintenanceMarginRate: input.maintenanceMarginRate,
				liquidationTriggered: false,
				liquidationTruncated: false,
				liquidationAtMs: null,
				liquidationWindowMs: null,
			};
			venueAccounts.set(ex, acc);
		}
		return acc;
	};

	const feeRate = Math.max(0, input.feeBpsPerLeg) / 10000;
	const shockRate = Math.max(0, input.stressShockBps) / 10000;
	const SAME_MS_TOLERANCE = 10;

	let hasAnyPredictedBefore = false;
	const legResults: ReplayLegSummary[] = [];
	let totalNotional = 0;
	let totalNetFunding = 0;
	let totalPricePnl: number | null = input.tier === "R0" ? null : 0;
	let pricePnlComplete = !input.seriesAudits.some((a) => a.kind === "kline_1h" && a.status !== "complete");
	const fundingComplete = !input.seriesAudits.some((a) => a.kind === "funding" && a.status !== "complete");
	let uncoveredPriceNotionalUsdt = 0;
	let totalFees = 0;
	let totalConservative = 0;
	let totalOptimistic = 0;
	let totalAmbiguous = 0;
	let allAmbiguousHighDelta = 0;
	let allAmbiguousLowDelta = 0;

	let r2FramesChecked = 0;
	let r2Disconnected = 0;
	let r2SpreadSum = 0;
	let r2SpreadCount = 0;
	let r2PartialFillCount = 0;

	interface TimelineEvent {
		timeMs: number;
		seq: number;
		exchange: MarketBoardExchange;
		kind: "funding" | "price_wick" | "price_revert" | "close_fee";
		deltaUsdt: number;
	}
	const timelineEvents: TimelineEvent[] = [];
	let eventSeq = 0;

	for (const leg of input.legs) {
		const legGaps = [...(leg.seriesGaps || [])];
		const notional = Math.max(0, leg.notionalUsdt);
		totalNotional += notional;

		const isCross = leg.direction === "cross_arb";
		const openCloseFees = isCross ? notional * feeRate * 4 : notional * feeRate * 2;
		totalFees += openCloseFees;

		if (leg.longExchange) {
			const acc = ensureVenue(leg.longExchange);
			acc.feesPaidUsdt += notional * feeRate * 2;
			acc.peakNotionalUsdt += notional;
		}
		if (leg.shortExchange) {
			const acc = ensureVenue(leg.shortExchange);
			acc.feesPaidUsdt += notional * feeRate * 2;
			acc.peakNotionalUsdt += notional;
		}

		let longFundingUsdt = 0;
		let shortFundingUsdt = 0;
		let ambiguousCount = 0;
		let ambiguousLowDelta = 0;
		let ambiguousHighDelta = 0;
		let fundingCount = 0;

		const processFundingLeg = (
			points: HistoricalFundingPoint[],
			exchange: MarketBoardExchange | null,
			isLong: boolean,
		) => {
			if (!exchange) return;
			ensureVenue(exchange);
			for (const pt of points || []) {
				if (pt.predictedRateBefore != null && Number.isFinite(pt.predictedRateBefore)) {
					hasAnyPredictedBefore = true;
				}
				if (pt.timeMs < entry || pt.timeMs > exit) continue;
				const nearEntry = Math.abs(pt.timeMs - entry) <= SAME_MS_TOLERANCE;
				const nearExit = Math.abs(pt.timeMs - exit) <= SAME_MS_TOLERANCE;
				const cf = (isLong ? -1 : 1) * pt.rate * notional;
				fundingCount++;
				if (nearEntry || nearExit) {
					ambiguousCount++;
					ambiguousLowDelta += Math.min(0, cf);
					ambiguousHighDelta += Math.max(0, cf);
					const baseCf = cf < 0 ? cf : 0;
					if (isLong) longFundingUsdt += baseCf;
					else shortFundingUsdt += baseCf;
					timelineEvents.push({ timeMs: pt.timeMs, seq: eventSeq++, exchange, kind: "funding", deltaUsdt: baseCf });
				} else {
					if (isLong) longFundingUsdt += cf;
					else shortFundingUsdt += cf;
					timelineEvents.push({ timeMs: pt.timeMs, seq: eventSeq++, exchange, kind: "funding", deltaUsdt: cf });
				}
			}
		};

		if (leg.direction === "cross_arb") {
			processFundingLeg(leg.longFunding, leg.longExchange, true);
			processFundingLeg(leg.shortFunding, leg.shortExchange, false);
		} else if (leg.direction === "long") {
			processFundingLeg(leg.longFunding, leg.longExchange, true);
		} else {
			processFundingLeg(leg.shortFunding, leg.shortExchange, false);
		}

		const netFundingUsdt = longFundingUsdt + shortFundingUsdt;
		totalNetFunding += netFundingUsdt;

		let legPricePnl: number | null = null;
		let stressPriceShockUsdt: { adverse: number; favorable: number } | null = null;

		if (input.tier !== "R0") {
			const computeLegSeriesPnl = (
				series: HistoricalHourlyCandle[],
				exchange: MarketBoardExchange | null,
				isLong: boolean,
			): number | null => {
				const candles = (series ?? []).filter(c => c.timeMs >= entry && c.timeMs + hour <= exit);
				if (!exchange || !candles.length || candles.length * hour !== exit - entry ||
					candles.some((c, i) => c.timeMs !== entry + i * hour ||
						![c.open, c.close, c.low, c.high].every(v => Number.isFinite(v) && v > 0) ||
						c.low > Math.min(c.open, c.close) || c.high < Math.max(c.open, c.close))) {
					legGaps.push(`insufficient_1h_candles:${exchange ?? "unknown"}:${leg.symbol}`);
					return null;
				}
				ensureVenue(exchange);
				const entryPx = candles[0].open;
				const exitPx = candles[candles.length - 1].close;
				let prevClose = entryPx;
				for (const c of candles) {
					const worstPx = isLong ? c.low : c.high;
					const stepDelta = ((isLong ? 1 : -1) * (c.close - prevClose) / entryPx) * notional;
					const worstMtmDelta = ((isLong ? 1 : -1) * (worstPx - prevClose) / entryPx) * notional;
					timelineEvents.push({ timeMs: c.timeMs, seq: eventSeq++, exchange, kind: "price_wick", deltaUsdt: worstMtmDelta });
					timelineEvents.push({ timeMs: c.timeMs + hour - 1, seq: eventSeq++, exchange, kind: "price_revert", deltaUsdt: stepDelta - worstMtmDelta });
					prevClose = c.close;
				}
				return ((isLong ? 1 : -1) * (exitPx - entryPx) / entryPx) * notional;
			};

			if (leg.direction === "cross_arb") {
				const lPnl = computeLegSeriesPnl(leg.longCandles, leg.longExchange, true);
				const sPnl = computeLegSeriesPnl(leg.shortCandles, leg.shortExchange, false);
				if (lPnl !== null && sPnl !== null) {
					legPricePnl = lPnl + sPnl;
				} else {
					pricePnlComplete = false;
					uncoveredPriceNotionalUsdt += notional;
				}
			} else if (leg.direction === "long") {
				legPricePnl = computeLegSeriesPnl(leg.longCandles, leg.longExchange, true);
				if (legPricePnl === null) {
					pricePnlComplete = false;
					uncoveredPriceNotionalUsdt += notional;
				}
			} else {
				legPricePnl = computeLegSeriesPnl(leg.shortCandles, leg.shortExchange, false);
				if (legPricePnl === null) {
					pricePnlComplete = false;
					uncoveredPriceNotionalUsdt += notional;
				}
			}

			if (legPricePnl !== null && totalPricePnl !== null) {
				totalPricePnl += legPricePnl;
				stressPriceShockUsdt = {
					adverse: Number((legPricePnl - notional * shockRate).toFixed(4)),
					favorable: Number((legPricePnl + notional * shockRate).toFixed(4)),
				};
			}
		}

		// R2: quote/depth archive check using unified midpoint denominator (v2 Section 4.2, P1-3)
		if (input.tier === "R2") {
			const frames = (leg.quoteDepthFrames ?? []).filter(f => f.observedAt >= entry && f.observedAt <= exit);
			if (frames.length === 0) {
				legGaps.push(`missing_r2_quote_depth_archive:${leg.symbol}`);
			} else {
				for (const f of frames) {
					r2FramesChecked++;
					if (f.disconnected) {
						r2Disconnected++;
						continue;
					}
					if (f.longAsk > 0 && f.shortBid > 0) {
						r2SpreadSum += ((f.shortBid - f.longAsk) / (f.shortBid + f.longAsk)) * 20000;
						r2SpreadCount++;
					}
					if (f.longAskDepthUsdt < notional || f.shortBidDepthUsdt < notional) {
						r2PartialFillCount++;
					}
				}
			}
		}

		// P1-6: in R1+, if price trajectory is missing, do NOT fabricate netTotalPnlUsdt by substituting 0!
		const legNetTotal: number | null = input.tier === "R0"
			? netFundingUsdt - openCloseFees
			: (legPricePnl !== null ? netFundingUsdt + legPricePnl - openCloseFees : null);

		const conservativeLeg = legNetTotal;
		const optimisticLeg = legNetTotal !== null ? legNetTotal + ambiguousHighDelta - ambiguousLowDelta : null;
		if (conservativeLeg !== null && optimisticLeg !== null) {
			totalConservative += conservativeLeg;
			totalOptimistic += optimisticLeg;
		}
		allAmbiguousHighDelta += ambiguousHighDelta;
		allAmbiguousLowDelta += ambiguousLowDelta;
		totalAmbiguous += ambiguousCount;

		for (const g of legGaps) {
			if (!gaps.includes(g)) gaps.push(g);
		}

		legResults.push({
			symbol: leg.symbol,
			candidateKey: leg.candidateKey,
			mode: isCross ? "cross_arb" : "weighted_leg",
			longExchange: leg.longExchange,
			shortExchange: leg.shortExchange,
			direction: leg.direction,
			weightPct: leg.weightPct,
			notionalUsdt: Number(notional.toFixed(4)),
			fundingEventsCount: fundingCount,
			longFundingUsdt: Number(longFundingUsdt.toFixed(6)),
			shortFundingUsdt: Number(shortFundingUsdt.toFixed(6)),
			netFundingUsdt: Number(netFundingUsdt.toFixed(6)),
			pricePnlUsdt: legPricePnl !== null ? Number(legPricePnl.toFixed(6)) : null,
			feesUsdt: Number(openCloseFees.toFixed(6)),
			netTotalPnlUsdt: legNetTotal !== null ? Number(legNetTotal.toFixed(6)) : null,
			sameMsAmbiguousEvents: ambiguousCount,
			sameMsBoundsUsdt: {
				conservative: conservativeLeg !== null ? Number(conservativeLeg.toFixed(6)) : null,
				optimistic: optimisticLeg !== null ? Number(optimisticLeg.toFixed(6)) : null,
			},
			stressPriceShockUsdt,
			dataStatus: legGaps.length === 0 ? "complete" : "incomplete",
			gaps: legGaps,
		});
	}

	if (!hasAnyPredictedBefore) {
		biasDisclosures.push("settled_rate_only_no_lookahead_selection: 历史仅含已结算费率，不含结算前预测费率，禁止将结算率回推为当时选策信号。");
	}

	// Push closing fee events at end of window for every venue (P0-4)
	for (const [ex, acc] of venueAccounts.entries()) {
		if (acc.feesPaidUsdt > 0) {
			timelineEvents.push({
				timeMs: exit,
				seq: eventSeq++,
				exchange: ex,
				kind: "close_fee",
				deltaUsdt: -(acc.feesPaidUsdt * 0.5),
			});
		}
	}

	// Recompute independent account paths for both orderings of the hourly extreme vs funding.
	const simulate = (late: boolean) => {
		const accounts = new Map<MarketBoardExchange, VenueMarginAccountSnapshot>();
		for (const [exchange, acc] of venueAccounts) accounts.set(exchange, { ...acc });
		const events = timelineEvents.map(ev => late && ev.kind === "price_wick"
			? { ...ev, timeMs: ev.timeMs + hour - 2 } : ev);
		events.sort((a, b) => a.timeMs - b.timeMs || a.seq - b.seq);
		const runningEquity = new Map<MarketBoardExchange, number>();
		const runningPeak = new Map<MarketBoardExchange, number>();
		const realizedFundingByVenue = new Map<MarketBoardExchange, number>();
		const realizedPriceByVenue = new Map<MarketBoardExchange, number>();
		const realizedFeeByVenue = new Map<MarketBoardExchange, number>();

		for (const [ex, acc] of accounts.entries()) {
			const openFee = acc.feesPaidUsdt * 0.5;
			const startEq = acc.initialBalanceUsdt - openFee;
			runningEquity.set(ex, startEq);
			runningPeak.set(ex, acc.initialBalanceUsdt);
			realizedFundingByVenue.set(ex, 0);
			realizedPriceByVenue.set(ex, 0);
			realizedFeeByVenue.set(ex, openFee);
			acc.minEquityUsdt = Math.min(acc.minEquityUsdt, startEq);
			const maintReq = acc.peakNotionalUsdt * acc.maintenanceMarginRate;
			if (startEq <= maintReq) {
				acc.liquidationTriggered = true;
				acc.liquidationTruncated = true;
				acc.liquidationAtMs = entry;
			}
		}

		for (const ev of events) {
			const acc = accounts.get(ev.exchange);
			if (!acc) continue;
			// Once liquidated, freeze this venue's account and stop accruing any subsequent rebound gains or funding (P0-4)
			if (acc.liquidationTriggered) {
				acc.liquidationTruncated = true;
				continue;
			}
			const eq = (runningEquity.get(ev.exchange) ?? acc.initialBalanceUsdt) + ev.deltaUsdt;
			runningEquity.set(ev.exchange, eq);
			if (ev.kind === "funding") {
				realizedFundingByVenue.set(ev.exchange, (realizedFundingByVenue.get(ev.exchange) ?? 0) + ev.deltaUsdt);
			} else if (ev.kind === "price_wick" || ev.kind === "price_revert") {
				realizedPriceByVenue.set(ev.exchange, (realizedPriceByVenue.get(ev.exchange) ?? 0) + ev.deltaUsdt);
			} else if (ev.kind === "close_fee") {
				realizedFeeByVenue.set(ev.exchange, (realizedFeeByVenue.get(ev.exchange) ?? 0) + Math.abs(ev.deltaUsdt));
			}
			const peak = Math.max(runningPeak.get(ev.exchange) ?? acc.initialBalanceUsdt, eq);
			runningPeak.set(ev.exchange, peak);
			if (eq < acc.minEquityUsdt) acc.minEquityUsdt = eq;
			if (peak > 0) {
				const dd = ((peak - eq) / peak) * 100;
				if (dd > acc.maxDrawdownPct) acc.maxDrawdownPct = dd;
			}
			const maintReq = acc.peakNotionalUsdt * acc.maintenanceMarginRate;
			if (eq <= maintReq) {
				acc.liquidationTriggered = true;
				acc.liquidationTruncated = true;
				if (input.tier === "R0" || ev.kind === "close_fee" || ev.timeMs >= exit) {
					acc.liquidationAtMs = ev.timeMs;
				} else {
					const startMs = Math.floor(ev.timeMs / hour) * hour;
					acc.liquidationWindowMs = { startMs, endMs: startMs + hour };
				}
				// Cap post-liquidation equity at max(0, eq) — isolated/cross account cannot recover from liquidation
				runningEquity.set(ev.exchange, Math.max(0, eq));
			}
		}

		const venueMarginSnapshots: VenueMarginAccountSnapshot[] = [];
		let anyLiquidation = false;
		let venueNetDeltaSum = 0;
		for (const [ex, acc] of accounts.entries()) {
			const finalEq = runningEquity.get(ex) ?? acc.initialBalanceUsdt;
			acc.finalEquityUsdt = Number(finalEq.toFixed(6));
			acc.realizedFundingUsdt = Number((realizedFundingByVenue.get(ex) ?? 0).toFixed(6));
			acc.realizedPricePnlUsdt = Number((realizedPriceByVenue.get(ex) ?? 0).toFixed(6));
			acc.feesPaidUsdt = Number((realizedFeeByVenue.get(ex) ?? acc.feesPaidUsdt).toFixed(6));
			acc.minEquityUsdt = Number(acc.minEquityUsdt.toFixed(6));
			acc.maxDrawdownPct = Number(acc.maxDrawdownPct.toFixed(4));
			venueNetDeltaSum += finalEq - acc.initialBalanceUsdt;
			if (acc.liquidationTriggered) anyLiquidation = true;
			venueMarginSnapshots.push(acc);
		}
		return { anyLiquidation, venueNetDeltaSum, venueMarginSnapshots };
	};

	const { anyLiquidation, venueNetDeltaSum, venueMarginSnapshots } = simulate(false);

	if (anyLiquidation) {
		biasDisclosures.push("independent_venue_liquidation_truncated: 至少一家交易所独立保证金账户触发强平线，已截断该所后续反弹收益与资金费。");
	}

	let r3Comparison: HistoricalReplayResult["r3Comparison"] = null;
	if (input.tier === "R3") {
		const recs = (input.actualRecords ?? []).filter(r => r.timeMs >= entry && r.timeMs <= exit);
		const fwd = recs.filter((r) => r.source === "forward_simulation");
		const act = recs.filter((r) => r.source === "actual_order_bill");
		if (act.length === 0) {
			gaps.push("r3_no_actual_order_bill_records");
		}
		r3Comparison = {
			forwardSimulatedCount: fwd.length,
			forwardSimulatedNetPnlUsdt: Number(fwd.reduce((s, r) => s + r.netPnlUsdt, 0).toFixed(6)),
			actualRecordCount: act.length,
			actualNetPnlUsdt: Number(act.reduce((s, r) => s + r.netPnlUsdt, 0).toFixed(6)),
			note: "前向仿真与实际委托/资金账单严格分栏，不将模拟成交或测试网流动性视作实盘质量。",
		};
	}

	for (const audit of input.seriesAudits) {
		if (audit.status === "incomplete") {
			for (const g of audit.gaps) {
				const tagged = `${audit.exchange}:${audit.symbol}:${g}`;
				if (!gaps.includes(tagged)) gaps.push(tagged);
			}
		}
	}

	// P1-6 & P0-4: if R1+ price trajectory incomplete -> null total price/net PnL;
	// if any venue liquidated -> use liquidation-truncated sum of independent venue deltas!
	const effectivePricePnl: number | null = input.tier === "R0"
		? null
		: (pricePnlComplete ? Number((totalPricePnl ?? 0).toFixed(6)) : null);
	const effectiveNetTotal: number | null = (entry >= exit || !input.legs.length || !fundingComplete || (input.tier !== "R0" && !pricePnlComplete))
		? null
		: Number((anyLiquidation ? venueNetDeltaSum : (totalNetFunding + (effectivePricePnl ?? 0) - totalFees)).toFixed(6));
	const effectiveConservative: number | null = effectiveNetTotal;
	const effectiveOptimistic: number | null = effectiveNetTotal !== null
		? Number((effectiveNetTotal + (anyLiquidation ? 0 : (allAmbiguousHighDelta - allAmbiguousLowDelta))).toFixed(6))
		: null;

	let hourlyStress: HistoricalReplayResult["hourlyStress"] = null;
	if (input.tier !== "R0" && effectiveNetTotal !== null) {
		const late = simulate(true);
		hourlyStress = {
			earlyExtreme: { liquidation: anyLiquidation, netPnlUsdt: effectiveNetTotal },
			lateExtreme: { liquidation: late.anyLiquidation, netPnlUsdt: Number(late.venueNetDeltaSum.toFixed(6)) },
		};
		biasDisclosures.push("小时内极值相对结算的先后未知，分别模拟极值在小时初和小时末出现，主结果采用小时初情景。");
	}
	return {
		replayTier: input.tier,
		effectiveWindow: entry < exit && (input.tier === "R0" || pricePnlComplete) ? { startMs: entry, endMs: exit } : null,
		hourlyStress,
		tierDisclosure: TIER_DISCLOSURES[input.tier],
		replayKind: input.replayKind,
		executedInWorker,
		dataStatus: gaps.length === 0 ? "complete" : "incomplete",
		requestedWindow: {
			startMs: input.startMs,
			endMs: input.endMs,
			lookbackDays: input.lookbackDays,
		},
		seriesAudits: input.seriesAudits,
		venueMarginAccounts: venueMarginSnapshots,
		sharedMarginPoolUsed: false,
		weightsAudit: input.weightsAudit,
		legs: legResults,
		totals: {
			notionalDeployedUsdt: Number(totalNotional.toFixed(4)),
			netFundingUsdt: Number(totalNetFunding.toFixed(6)),
			pricePnlUsdt: effectivePricePnl,
			pricePnlComplete: input.tier === "R0" ? true : pricePnlComplete,
			uncoveredPriceNotionalUsdt: Number(uncoveredPriceNotionalUsdt.toFixed(4)),
			feesUsdt: Number(totalFees.toFixed(6)),
			netTotalPnlUsdt: effectiveNetTotal,
			sameMsConservativeNetPnlUsdt: effectiveConservative,
			sameMsOptimisticNetPnlUsdt: effectiveOptimistic,
			sameMsAmbiguousEventCount: totalAmbiguous,
			anyVenueLiquidationTriggered: anyLiquidation,
		},
		r2DepthSummary: input.tier === "R2"
			? {
				framesChecked: r2FramesChecked,
				disconnectedFrames: r2Disconnected,
				avgExecutableSpreadBps: r2SpreadCount > 0 ? Number((r2SpreadSum / r2SpreadCount).toFixed(3)) : null,
				estimatedPartialFillRatePct: r2FramesChecked > 0 ? Number(((r2PartialFillCount / r2FramesChecked) * 100).toFixed(2)) : null,
			}
			: null,
		r3Comparison,
		biasDisclosures,
		gaps,
		canApplyToLive: false,
	};
}

// ============================================================================
// BOUNDED NODE `worker_threads` RUNNER (SINGLE-SOURCE-OF-TRUTH FROM CORE FN)
// ============================================================================

function buildWorkerEvalSource(): string {
	return `
const { parentPort, workerData } = require("node:worker_threads");
// Shim esbuild/tsx keepNames helper when serializing computeHistoricalReplayCore via .toString()
const __name = (target, value) => {
  try { Object.defineProperty(target, "name", { value, configurable: true }); } catch {}
  return target;
};
const computeFn = (${computeHistoricalReplayCore.toString()});
try {
  const out = computeFn(workerData, true);
  parentPort.postMessage({ ok: true, result: out });
} catch (err) {
  parentPort.postMessage({ ok: false, error: err && err.message ? err.message : String(err) });
}
`;
}

/**
 * Run pure replay computation inside a bounded Node `worker_threads` Worker.
 * Supports immediate `AbortSignal` termination and memory caps; zero credentials or DB handles enter the worker.
 */
export function runHistoricalReplayInWorker(
	input: HistoricalReplayComputeInput,
	options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<HistoricalReplayResult> {
	if (options.signal?.aborted) {
		return Promise.reject(new Error("cancelled"));
	}
	return new Promise<HistoricalReplayResult>((resolvePromise, rejectPromise) => {
		const worker = new Worker(buildWorkerEvalSource(), {
			eval: true,
			env: {}, execArgv: [],
			workerData: input,
			resourceLimits: {
				maxOldGenerationSizeMb: 128,
				maxYoungGenerationSizeMb: 32,
			},
		});

		let settled = false;
		const cleanup = () => {
			if (timeoutHandle) clearTimeout(timeoutHandle);
			if (options.signal) options.signal.removeEventListener("abort", onAbort);
		};

		const onAbort = () => {
			if (settled) return;
			settled = true;
			cleanup();
			void worker.terminate().catch(() => {});
			rejectPromise(new Error("cancelled"));
		};

		if (options.signal) {
			options.signal.addEventListener("abort", onAbort, { once: true });
		}

		const timeoutMs = Math.max(2_000, Math.min(60_000, options.timeoutMs ?? 20_000));
		const timeoutHandle = setTimeout(() => {
			if (settled) return;
			settled = true;
			cleanup();
			void worker.terminate().catch(() => {});
			rejectPromise(new Error("worker_replay_timeout"));
		}, timeoutMs);
		if (typeof timeoutHandle.unref === "function") timeoutHandle.unref();

		worker.once("message", (msg: { ok: boolean; result?: HistoricalReplayResult; error?: string }) => {
			if (settled) return;
			settled = true;
			cleanup();
			void worker.terminate().catch(() => {});
			if (msg && msg.ok && msg.result) {
				resolvePromise(msg.result);
			} else {
				rejectPromise(new Error(msg?.error || "worker_replay_failed"));
			}
		});

		worker.once("error", (err) => {
			if (settled) return;
			settled = true;
			cleanup();
			void worker.terminate().catch(() => {});
			rejectPromise(err);
		});

		worker.once("exit", (code) => {
			if (settled) return;
			settled = true;
			cleanup();
			rejectPromise(new Error(`worker_exited_prematurely:${code}`));
		});
	});
}

export interface ManifestHistoricalReplayOptions {
	tier?: HistoricalReplayTier;
	lookbackDays?: number;
	notionalPerLegUsdt?: number;
	initialBalancePerVenueUsdt?: number;
	maintenanceMarginRate?: number;
	feeBpsPerLeg?: number;
	stressShockBps?: number;
	quoteDepthBySymbol?: Record<string, HistoricalQuoteDepthFrame[]>;
	actualRecords?: ActualExecutionRecord[];
	nowMs?: number;
	signal?: AbortSignal;
	fetcher?: PublicJsonFetcher;
	reserveBudget?: (ex: MarketBoardExchange, weight: number) => boolean;
	useWorker?: boolean;
}

/**
 * End-to-end tiered historical replay orchestrator for a registered immutable `BoardResearchManifest`.
 */
export async function executeManifestHistoricalReplay(
	manifest: BoardResearchManifest,
	validatedPool: {
		active: BoardResearchManifest["candidates"];
		weightsAudit: HistoricalReplayResult["weightsAudit"];
	},
	options: ManifestHistoricalReplayOptions = {},
): Promise<HistoricalReplayResult> {
	const tier: HistoricalReplayTier = options.tier && ["R0", "R1", "R2", "R3"].includes(options.tier) ? options.tier : "R1";
	const nowMs = options.nowMs ?? Date.now();
	const rawDays = Number(options.lookbackDays ?? 7);
	const lookbackDays = Math.max(1, Math.min(90, Number.isFinite(rawDays) ? Math.floor(rawDays) : 7));
	const endMs = nowMs;
	const startMs = endMs - lookbackDays * DAY_MS;
	const entryMs = tier === "R0" ? startMs : Math.ceil(startMs / HOUR_MS) * HOUR_MS;
	const exitMs = tier === "R0" ? endMs : Math.floor(endMs / HOUR_MS) * HOUR_MS;

	const notionalBase = Math.max(10, Math.min(500_000, Number(options.notionalPerLegUsdt ?? manifest.costAssumptions.referenceNotionalUsdt ?? 1000)));
	const initialBalancePerVenueUsdt = Math.max(50, Math.min(10_000_000, Number(options.initialBalancePerVenueUsdt ?? Math.max(notionalBase * 2, 1000))));
	const maintenanceMarginRate = Math.max(0.001, Math.min(0.25, Number(options.maintenanceMarginRate ?? 0.005)));
	const feeBpsPerLeg = Math.max(0, Math.min(100, Number(options.feeBpsPerLeg ?? manifest.costAssumptions.feeBpsPerLeg ?? 5)));
	const stressShockBps = Math.max(10, Math.min(2000, Number(options.stressShockBps ?? 150)));

	const replayKind: "cross_arb" | "weighted_basket" = manifest.scope === "cross" ? "cross_arb" : "weighted_basket";
	const seriesAudits: VerifiedSeriesMetadata[] = [];
	const globalGaps: string[] = [];
	const extraBiasDisclosures: string[] = [];
	const computeLegs: HistoricalReplayComputeInput["legs"] = [];

	let effectiveLongW = 0;
	let effectiveShortW = 0;
	let effectiveGrossW = 0;
	let usedEqualWeightAssumption = false;
	let usedUndirectedLongScenario = false;

	for (const cand of validatedPool.active) {
		if (options.signal?.aborted) throw new Error("cancelled");
		if (cand.assetClass === "us_equity") {
			globalGaps.push(`us_equity_funding_replay_unsupported:${cand.symbol}`);
			continue;
		}
		const legGaps: string[] = [];
		const isCross = cand.scope === "cross" && Boolean(cand.longExchange) && Boolean(cand.shortExchange);
		if (cand.scope === "cross" && (!cand.longExchange || !cand.shortExchange)) {
			globalGaps.push(`missing_cross_leg_exchange:${cand.symbol}`);
			continue;
		}
		// P1-5: NEVER silently default missing single-venue exchange to "binance"
		if (!isCross && !cand.exchange) {
			globalGaps.push(`missing_candidate_exchange:${cand.symbol}`);
			continue;
		}

		const isExplicitShort = cand.role === "core_short" || cand.role === "hedge_short";
		const isExplicitLong = cand.role === "core_long" || cand.role === "hedge_long";
		if (!isCross && !isExplicitLong && !isExplicitShort) {
			usedUndirectedLongScenario = true;
		}

		const longEx: MarketBoardExchange | null = isCross
			? cand.longExchange!
			: (isExplicitShort ? null : cand.exchange!);
		const shortEx: MarketBoardExchange | null = isCross
			? cand.shortExchange!
			: (isExplicitShort ? cand.exchange! : null);
		const direction: "long" | "short" | "cross_arb" = isCross
			? "cross_arb"
			: (shortEx ? "short" : "long");

		const hasExplicitWeight = typeof cand.weightPct === "number" && Number.isFinite(cand.weightPct) && cand.weightPct > 0;
		const weightPct = hasExplicitWeight
			? cand.weightPct!
			: Number((100 / Math.max(1, validatedPool.active.length)).toFixed(2));
		if (!hasExplicitWeight) usedEqualWeightAssumption = true;

		effectiveGrossW += weightPct;
		if (direction === "long") effectiveLongW += weightPct;
		else if (direction === "short") effectiveShortW += weightPct;

		const legNotional = isCross ? notionalBase : (notionalBase * (weightPct / 100));

		let longFunding: HistoricalFundingPoint[] = [];
		let shortFunding: HistoricalFundingPoint[] = [];
		let longCandles: HistoricalHourlyCandle[] = [];
		let shortCandles: HistoricalHourlyCandle[] = [];

		if (longEx) {
			const fRes = await fetchVerifiedResearchFundingHistory(longEx, cand.symbol, entryMs, exitMs, {
				fetcher: options.fetcher,
				reserveBudget: options.reserveBudget,
				nowMs,
				signal: options.signal,
			});
			longFunding = fRes.records;
			seriesAudits.push(fRes.meta);
			if (fRes.meta.status === "incomplete") legGaps.push(...fRes.meta.gaps.map((g) => `${longEx}:${g}`));

			if (tier !== "R0") {
				const kRes = await fetchVerifiedResearchHourlyKlines(longEx, cand.symbol, entryMs, exitMs, {
					fetcher: options.fetcher,
					reserveBudget: options.reserveBudget,
					nowMs,
					signal: options.signal,
				});
				longCandles = kRes.records;
				seriesAudits.push(kRes.meta);
				if (kRes.meta.status === "incomplete") legGaps.push(...kRes.meta.gaps.map((g) => `${longEx}:${g}`));
			}
		}

		if (shortEx) {
			const fRes = await fetchVerifiedResearchFundingHistory(shortEx, cand.symbol, entryMs, exitMs, {
				fetcher: options.fetcher,
				reserveBudget: options.reserveBudget,
				nowMs,
				signal: options.signal,
			});
			shortFunding = fRes.records;
			seriesAudits.push(fRes.meta);
			if (fRes.meta.status === "incomplete") legGaps.push(...fRes.meta.gaps.map((g) => `${shortEx}:${g}`));

			if (tier !== "R0") {
				const kRes = await fetchVerifiedResearchHourlyKlines(shortEx, cand.symbol, entryMs, exitMs, {
					fetcher: options.fetcher,
					reserveBudget: options.reserveBudget,
					nowMs,
					signal: options.signal,
				});
				shortCandles = kRes.records;
				seriesAudits.push(kRes.meta);
				if (kRes.meta.status === "incomplete") legGaps.push(...kRes.meta.gaps.map((g) => `${shortEx}:${g}`));
			}
		}

		computeLegs.push({
			symbol: cand.symbol,
			candidateKey: cand.candidateKey,
			direction,
			longExchange: longEx,
			shortExchange: shortEx,
			weightPct,
			notionalUsdt: legNotional,
			longFunding,
			shortFunding,
			longCandles,
			shortCandles,
			quoteDepthFrames: options.quoteDepthBySymbol?.[cand.symbol],
			seriesGaps: legGaps,
		});
	}

	if (usedUndirectedLongScenario) {
		extraBiasDisclosures.push("undirected_single_leg_assumed_long_scenario: 清单包含无方向单所候选，本情景回放按等权多头压力基准测算，不代表方向性策略推荐。");
	}
	if (usedEqualWeightAssumption && validatedPool.weightsAudit.grossWeightPct === 0) {
		extraBiasDisclosures.push("equal_weight_scenario_baseline: 清单未提供显式 AI 权重，情景回放采用等权基准分配。");
	}

	// Keep weightsAudit consistent with actual deployed scenario weights when manifest lacked explicit weights (P1-5)
	const syncedWeightsAudit = validatedPool.weightsAudit.grossWeightPct > 0
		? validatedPool.weightsAudit
		: {
			longWeightPct: Number(effectiveLongW.toFixed(2)),
			shortWeightPct: Number(effectiveShortW.toFixed(2)),
			grossWeightPct: Number(effectiveGrossW.toFixed(2)),
			netExposurePct: Number((effectiveLongW - effectiveShortW).toFixed(2)),
			cashPct: Number(Math.max(0, 100 - effectiveGrossW).toFixed(2)),
			overAllocated: effectiveGrossW > 100.01,
			excludedItems: validatedPool.weightsAudit.excludedItems,
		};

	if (computeLegs.length === 0) {
		globalGaps.push("no_replayable_legs_in_manifest");
	}

	const computeInput: HistoricalReplayComputeInput = {
		tier,
		replayKind,
		startMs,
		endMs,
		lookbackDays,
		initialBalancePerVenueUsdt,
		maintenanceMarginRate,
		feeBpsPerLeg,
		stressShockBps,
		entryTimestampMs: entryMs,
		exitTimestampMs: exitMs,
		weightsAudit: syncedWeightsAudit,
		legs: computeLegs,
		seriesAudits,
		actualRecords: options.actualRecords,
		globalGaps,
		extraBiasDisclosures,
	};

	if (options.useWorker === false) {
		return computeHistoricalReplayCore(computeInput, false);
	}
	return runHistoricalReplayInWorker(computeInput, { signal: options.signal });
}
