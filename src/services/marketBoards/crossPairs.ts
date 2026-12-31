// Pure calculations shared by the board and its CPU worker. No market I/O.
import type { BoardRowTag, CrossExchangeArbRow, CrossVenueLegQuote, MarketBoardRow } from "./types";

export const MAX_QUOTE_AGE_MS = 40_000;
export const MAX_FUNDING_AGE_MS = 75_000;
export const MAX_LEG_SKEW_MS = 20_000;
export const NEXT_WINDOW_HOURS = 8;

// Cache only the next time a fixed set of public rows can produce a different
// ranking. Source identity alone is insufficient at an age or settlement boundary.
const boundaries = new WeakMap<readonly MarketBoardRow[], { evaluatedAt: number; expiresAt: number }>();
export function rankingExpiresAt(rows: readonly MarketBoardRow[], now: number): number {
	const known = boundaries.get(rows);
	if (known && now >= known.evaluatedAt && now < known.expiresAt) return known.expiresAt;
	let expiresAt = Number.POSITIVE_INFINITY;
	for (const row of rows) {
		for (const at of [row.observedAt + MAX_QUOTE_AGE_MS + 1, (row.bookAt ?? row.observedAt) + MAX_QUOTE_AGE_MS + 1,
			(row.fundingAt ?? row.observedAt) + MAX_FUNDING_AGE_MS + 1, row.nextFundingTimeMs]) {
			if (at != null && at > now && at < expiresAt) expiresAt = at;
		}
		// A settlement entering the rolling forecast can change its score before the next tick.
		if (!row.nextFundingTimeMs || row.nextFundingTimeMs <= now) continue;
		const first = row.nextFundingTimeMs - NEXT_WINDOW_HOURS * 3_600_000;
		const period = row.fundingIntervalHours * 3_600_000;
		if (first > now) expiresAt = Math.min(expiresAt, first);
		else if (Number.isFinite(period) && period > 0) {
			const next = first + (Math.floor((now - first) / period) + 1) * period;
			if (next > now && next < expiresAt) expiresAt = next;
		}
	}
	boundaries.set(rows, { evaluatedAt: now, expiresAt });
	return expiresAt;
}

export function recent(at: number, maxAge: number, now = Date.now()): boolean {
	return Number.isFinite(at) && at > 0 && at <= now + 5_000 && now - at <= maxAge;
}

function round(n: number, digits = 2): number {
	return Number(n.toFixed(digits));
}

export function legQuote(r: MarketBoardRow): CrossVenueLegQuote {
	return {
		exchange: r.exchange, price: r.price, bid: r.bid, ask: r.ask, spreadBps: r.spreadBps,
		observedAt: r.observedAt, bookAt: r.bookAt, fundingAt: r.fundingAt,
		fundingRate: r.fundingRate, fundingIntervalHours: r.fundingIntervalHours,
		dailyFundingPct: r.fundingDailyPct, annualizedFundingPct: r.fundingAnnualizedPct,
		nextFundingTimeMs: r.nextFundingTimeMs, quoteVolume24h: r.quoteVolume24h,
		openInterestUsd: r.openInterestUsd, basisBps: r.basisBps,
	};
}

function priceGapBps(high: number, low: number) {
	return round((high - low) * 20_000 / (high + low));
}

/**
 * Evaluate an explicitly ordered (long -> short) cross-exchange pair WITHOUT
 * swapping venues or reversing direction. Used by selection resolution and
 * portfolio analysis so locked user selections never drift silently.
 */
export function evaluateDirectedPair(
	long: MarketBoardRow,
	short: MarketBoardRow,
	priceBoard: boolean,
	now: number,
	venues: CrossExchangeArbRow["venues"],
): CrossExchangeArbRow | null {
	if (long.exchange === short.exchange || long.symbol !== short.symbol) return null;
	if (!recent(long.observedAt, MAX_QUOTE_AGE_MS, now) || !recent(short.observedAt, MAX_QUOTE_AGE_MS, now)) return null;
	if (!recent(long.bookAt ?? long.observedAt, MAX_QUOTE_AGE_MS, now) || !recent(short.bookAt ?? short.observedAt, MAX_QUOTE_AGE_MS, now)) return null;
	const times = [long.observedAt, short.observedAt, long.bookAt ?? long.observedAt, short.bookAt ?? short.observedAt];
	if (Math.max(...times) - Math.min(...times) > MAX_LEG_SKEW_MS) return null;
	if (!Number.isFinite(long.price) || !Number.isFinite(short.price) || long.price <= 0 || short.price <= 0) return null;
	if (Math.max(long.price, short.price) > 2 * Math.min(long.price, short.price)) return null;
	if (long.bid === null || long.ask === null || short.bid === null || short.ask === null ||
		long.spreadBps === null || short.spreadBps === null ||
		long.bid <= 0 || long.ask < long.bid || short.bid <= 0 || short.ask < short.bid) return null;

	const longDaily = long.fundingDailyPct;
	const shortDaily = short.fundingDailyPct;
	const funded = longDaily !== null && shortDaily !== null && [long, short].every(r => r.fundingRate !== null &&
		recent(r.fundingAt ?? r.observedAt, MAX_FUNDING_AGE_MS, now) &&
		(r.nextFundingTimeMs === null || r.nextFundingTimeMs > now));
	if (!priceBoard && !funded) return null;

	const lower = long.price <= short.price ? long : short;
	const higher = lower === long ? short : long;
	const daily = funded ? round(shortDaily - longDaily, 6) : null;
	const annual = daily === null ? null : round(daily * 365);
	const volume = Math.min(long.quoteVolume24h, short.quoteVolume24h);
	const spread = Math.max(long.spreadBps, short.spreadBps);
	const entry = priceGapBps(short.bid, long.ask);
	const cost = round(Math.max(0, 12 + (long.spreadBps + short.spreadBps) / 2 - entry));
	const days = daily !== null && daily > 0 ? round(cost / (100 * daily)) : null;
	const mismatch = funded && long.fundingIntervalHours !== short.fundingIntervalHours;
	const grade = volume >= 50_000_000 && spread <= 4 ? "A" : volume >= 10_000_000 && spread <= 12 ? "B" : "C";
	const score = annual === null ? null : round(Math.max(0, Math.min(100,
		Math.min(55, Math.max(0, annual * 0.55)) + (grade === "A" ? 22 : grade === "B" ? 12 : 2) +
		Math.max(-12, Math.min(15, entry * 0.4)) +
		(days === null ? 0 : Math.max(0, Math.min(15, (14 - days) * 1.1))) - (mismatch ? 6 : 0)
	)), 1);
	const tags: BoardRowTag[] = [];
	if (mismatch) tags.push("settlement_mismatch");
	if (spread <= 2) tags.push("tight_spread");
	return {
		board: priceBoard ? "cross_spread" : "cross_arb",
		longInstrumentRef: long.instrumentRef,
		shortInstrumentRef: short.instrumentRef,
		symbol: long.symbol,
		exchangesCount: Object.keys(venues).length,
		venues,
		longExchange: long.exchange,
		shortExchange: short.exchange,
		longFundingRate: long.fundingRate,
		shortFundingRate: short.fundingRate,
		longIntervalHours: long.fundingIntervalHours,
		shortIntervalHours: short.fundingIntervalHours,
		dailyFundingSpreadPct: daily,
		annualizedSpreadPct: annual,
		entryPriceSpreadBps: entry,
		maxPriceSpreadBps: priceGapBps(higher.price, lower.price),
		highestPriceExchange: higher.exchange,
		lowestPriceExchange: lower.exchange,
		estimatedRoundTripCostBps: cost,
		breakEvenDays: days,
		minLegVolume24h: volume,
		liquidityGrade: grade,
		settlementMismatch: mismatch,
		arbScore: score,
		tags,
		observedAt: Math.min(...times),
	};
}
