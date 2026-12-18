/**
 * Causal tradeflow & CVD divergence features computed strictly from closed candles.
 *
 * Uses native exchange taker-buy volume (`tbv` / `takerBuyVolume`) when present.
 * Never fabricates missing taker data and never extrapolates intrabar orderflow.
 */

export interface TradeflowCandleInput {
	t?: number | string;
	timestamp?: number | string;
	o?: number | string;
	open?: number | string;
	h?: number | string;
	high?: number | string;
	l?: number | string;
	low?: number | string;
	c?: number | string;
	close?: number | string;
	v?: number | string;
	volume?: number | string;
	tbv?: number | string | null;
	takerBuyVolume?: number | string | null;
}

export interface TradeflowWindowStats {
	bars: number;
	delta: number;
	volume: number;
	imbalance: number | null;
	priceChange: number;
	cvdSlopePerHour: number;
	efficiency: number | null;
}

export interface CvdSwingAnchor {
	/** Relative bar offset where 0 is the latest closed candle in the window. */
	offset: number;
	price: number;
	cvd: number;
}

export interface CvdPivotSummary {
	lows: CvdSwingAnchor[];
	highs: CvdSwingAnchor[];
	bullishDivergence: boolean;
	bearishDivergence: boolean;
}

export interface TradeflowFeatures {
	available: boolean;
	reason?: string;
	intervalSec: number;
	contiguousBars: number;
	asOfMs: number | null;
	latestDelta: number | null;
	cvd: number | null;
	imbalance: number | null;
	divergence: "bullish" | "bearish" | null;
	windows: Record<string, TradeflowWindowStats>;
	pivots: CvdPivotSummary | null;
}

interface NormalizedBar {
	openMs: number;
	open: number;
	high: number;
	low: number;
	close: number;
	volume: number;
	takerBuy: number;
}

const WINDOW_SPECS: ReadonlyArray<readonly [string, number]> = [
	["15m", 900],
	["1h", 3600],
	["4h", 14400],
	["24h", 86400],
];

function parseFinite(value: unknown): number {
	if (value === null || value === undefined || value === "") return Number.NaN;
	const n = Number(value);
	return Number.isFinite(n) ? n : Number.NaN;
}

function normalizeOpenMs(raw: TradeflowCandleInput): number {
	const t = parseFinite(raw.t ?? raw.timestamp);
	if (!Number.isFinite(t) || t <= 0) return Number.NaN;
	// Seconds timestamps (< 1e11) are converted to ms.
	return t < 1e11 ? Math.round(t * 1000) : Math.round(t);
}

function normalizeBar(raw: TradeflowCandleInput): NormalizedBar | null {
	const openMs = normalizeOpenMs(raw);
	const open = parseFinite(raw.o ?? raw.open);
	const high = parseFinite(raw.h ?? raw.high);
	const low = parseFinite(raw.l ?? raw.low);
	const close = parseFinite(raw.c ?? raw.close);
	const volume = parseFinite(raw.v ?? raw.volume);
	const takerBuy = parseFinite(raw.tbv ?? raw.takerBuyVolume);
	if (
		![openMs, open, high, low, close, volume, takerBuy].every(Number.isFinite)
	) {
		return null;
	}
	if (
		open <= 0 ||
		high <= 0 ||
		low <= 0 ||
		close <= 0 ||
		high < Math.max(open, close) ||
		low > Math.min(open, close) ||
		volume < 0 ||
		takerBuy < 0 ||
		takerBuy > volume * (1 + 1e-9)
	) {
		return null;
	}
	return {
		openMs,
		open,
		high,
		low,
		close,
		volume,
		takerBuy: Math.min(takerBuy, volume),
	};
}

function estimateAtr(bars: NormalizedBar[], period = 14): number {
	if (bars.length === 0) return 0;
	const trs: number[] = [];
	for (let i = 0; i < bars.length; i++) {
		const cur = bars[i];
		const prevClose = i > 0 ? bars[i - 1].close : cur.open;
		const tr = Math.max(
			cur.high - cur.low,
			Math.abs(cur.high - prevClose),
			Math.abs(cur.low - prevClose),
		);
		if (Number.isFinite(tr) && tr >= 0) trs.push(tr);
	}
	const tail = trs.slice(-period);
	if (tail.length === 0) return 0;
	return tail.reduce((acc, x) => acc + x, 0) / tail.length;
}

/**
 * Extract recent ATR-filtered swing highs/lows paired with cumulative CVD
 * to objectively identify price-vs-CVD divergences without issuing trade calls.
 */
export function extractCvdPivots(
	bars: NormalizedBar[],
	cvds: number[],
	atrOverride?: number,
): CvdPivotSummary | null {
	const n = bars.length;
	if (n < 10 || cvds.length !== n) return null;
	const atr =
		atrOverride !== undefined && Number.isFinite(atrOverride) && atrOverride > 0
			? atrOverride
			: estimateAtr(bars);
	if (!(atr > 0)) return null;

	const threshold = atr;
	const wing = 2;
	const candidates: Array<{ idx: number; kind: "H" | "L"; price: number }> = [];

	for (let i = wing; i < n - wing; i++) {
		let isHigh = true;
		let isLow = true;
		for (let j = i - wing; j <= i + wing; j++) {
			if (bars[j].high > bars[i].high) isHigh = false;
			if (bars[j].low < bars[i].low) isLow = false;
		}
		if (isHigh) candidates.push({ idx: i, kind: "H", price: bars[i].high });
		if (isLow) candidates.push({ idx: i, kind: "L", price: bars[i].low });
	}

	const kept: Array<{ idx: number; kind: "H" | "L"; price: number }> = [];
	for (const item of candidates) {
		const last = kept.at(-1);
		if (!last) {
			kept.push(item);
			continue;
		}
		if (item.kind === last.kind) {
			if (
				(item.kind === "H" && item.price > last.price) ||
				(item.kind === "L" && item.price < last.price)
			) {
				kept[kept.length - 1] = item;
			}
		} else if (Math.abs(item.price - last.price) >= threshold) {
			kept.push(item);
		}
	}

	const lows = kept
		.filter((item) => item.kind === "L")
		.map((item) => ({ idx: item.idx, price: item.price }));
	const highs = kept
		.filter((item) => item.kind === "H")
		.map((item) => ({ idx: item.idx, price: item.price }));

	// Include unconfirmed tail extreme if it breaks prior swing or moves >= 1 ATR.
	const tailStart = Math.max(0, n - wing - 1);
	let tailLowIdx = tailStart;
	let tailHighIdx = tailStart;
	for (let i = tailStart + 1; i < n; i++) {
		if (bars[i].low < bars[tailLowIdx].low) tailLowIdx = i;
		if (bars[i].high > bars[tailHighIdx].high) tailHighIdx = i;
	}

	if (lows.length > 0) {
		const prev = lows[lows.length - 1];
		let spanHigh = bars[prev.idx].high;
		for (let i = prev.idx; i <= tailLowIdx; i++) {
			if (bars[i].high > spanHigh) spanHigh = bars[i].high;
		}
		if (
			tailLowIdx > prev.idx &&
			(bars[tailLowIdx].low < prev.price ||
				(tailLowIdx - prev.idx >= 4 &&
					spanHigh - bars[tailLowIdx].low >= threshold))
		) {
			lows.push({ idx: tailLowIdx, price: bars[tailLowIdx].low });
		}
	} else if (tailStart > 0) {
		let priorLowIdx = 0;
		for (let i = 1; i < tailStart; i++) {
			if (bars[i].low < bars[priorLowIdx].low) priorLowIdx = i;
		}
		lows.push(
			{ idx: priorLowIdx, price: bars[priorLowIdx].low },
			{ idx: tailLowIdx, price: bars[tailLowIdx].low },
		);
	}

	if (highs.length > 0) {
		const prev = highs[highs.length - 1];
		let spanLow = bars[prev.idx].low;
		for (let i = prev.idx; i <= tailHighIdx; i++) {
			if (bars[i].low < spanLow) spanLow = bars[i].low;
		}
		if (
			tailHighIdx > prev.idx &&
			(bars[tailHighIdx].high > prev.price ||
				(tailHighIdx - prev.idx >= 4 &&
					bars[tailHighIdx].high - spanLow >= threshold))
		) {
			highs.push({ idx: tailHighIdx, price: bars[tailHighIdx].high });
		}
	} else if (tailStart > 0) {
		let priorHighIdx = 0;
		for (let i = 1; i < tailStart; i++) {
			if (bars[i].high > bars[priorHighIdx].high) priorHighIdx = i;
		}
		highs.push(
			{ idx: priorHighIdx, price: bars[priorHighIdx].high },
			{ idx: tailHighIdx, price: bars[tailHighIdx].high },
		);
	}

	const recentLows = lows.slice(-4).map((p) => ({
		offset: p.idx - (n - 1),
		price: Number(p.price.toFixed(8)),
		cvd: Number(cvds[p.idx].toFixed(6)),
	}));
	const recentHighs = highs.slice(-4).map((p) => ({
		offset: p.idx - (n - 1),
		price: Number(p.price.toFixed(8)),
		cvd: Number(cvds[p.idx].toFixed(6)),
	}));

	if (recentLows.length < 2 && recentHighs.length < 2) return null;

	let bullishDivergence = false;
	if (recentLows.length >= 2) {
		const a = recentLows[recentLows.length - 2];
		const b = recentLows[recentLows.length - 1];
		bullishDivergence = b.price < a.price && b.cvd > a.cvd;
	}

	let bearishDivergence = false;
	if (recentHighs.length >= 2) {
		const a = recentHighs[recentHighs.length - 2];
		const b = recentHighs[recentHighs.length - 1];
		bearishDivergence = b.price > a.price && b.cvd < a.cvd;
	}

	return {
		lows: recentLows,
		highs: recentHighs,
		bullishDivergence,
		bearishDivergence,
	};
}

function unavailable(intervalSec: number, reason: string): TradeflowFeatures {
	return {
		available: false,
		reason,
		intervalSec,
		contiguousBars: 0,
		asOfMs: null,
		latestDelta: null,
		cvd: null,
		imbalance: null,
		divergence: null,
		windows: {},
		pivots: null,
	};
}

export function computeTradeflowFeatures(
	rawCandles: ReadonlyArray<TradeflowCandleInput>,
	intervalSec: number,
	options?: { atr?: number },
): TradeflowFeatures {
	if (!Number.isSafeInteger(intervalSec) || intervalSec <= 0) {
		return unavailable(intervalSec, "invalid_interval");
	}
	if (!Array.isArray(rawCandles) || rawCandles.length === 0) {
		return unavailable(intervalSec, "empty_candles");
	}

	const stepMs = intervalSec * 1000;
	const parsed = rawCandles.map(normalizeBar);
	const latest = parsed.at(-1);
	if (!latest) {
		return unavailable(intervalSec, "missing_taker_buy_volume");
	}

	// Walk backwards from latest bar to find the longest contiguous valid segment.
	let start = parsed.length - 1;
	while (start > 0) {
		const prev = parsed[start - 1];
		const cur = parsed[start];
		if (!prev || !cur) break;
		if (cur.openMs - prev.openMs !== stepMs) break;
		start--;
	}

	const bars = parsed.slice(start) as NormalizedBar[];
	if (bars.length === 0) {
		return unavailable(intervalSec, "no_valid_segment");
	}

	const deltas: number[] = new Array(bars.length);
	const cvds: number[] = new Array(bars.length);
	let acc = 0;
	for (let i = 0; i < bars.length; i++) {
		const d = 2 * bars[i].takerBuy - bars[i].volume;
		acc += d;
		deltas[i] = d;
		cvds[i] = acc;
	}

	const windows: Record<string, TradeflowWindowStats> = {};
	const baseLabel =
		WINDOW_SPECS.find(([, sec]) => sec === intervalSec)?.[0] ??
		`${intervalSec}s`;
	const specs: Array<readonly [string, number]> = [
		[baseLabel, intervalSec],
		...WINDOW_SPECS.filter(([label]) => label !== baseLabel),
	];

	for (const [label, windowSec] of specs) {
		if (windowSec % intervalSec !== 0) continue;
		const count = windowSec / intervalSec;
		if (count > bars.length) continue;
		const segStart = bars.length - count;
		let totalVol = 0;
		let netDelta = 0;
		for (let i = segStart; i < bars.length; i++) {
			totalVol += bars[i].volume;
			netDelta += deltas[i];
		}
		const move = bars[bars.length - 1].close - bars[segStart].open;
		const imbalance = totalVol > 0 ? netDelta / totalVol : null;
		const efficiency =
			Math.abs(netDelta) <= 1e-12 * Math.max(1, totalVol)
				? null
				: move / Math.abs(netDelta);
		windows[label] = {
			bars: count,
			delta: Number(netDelta.toFixed(6)),
			volume: Number(totalVol.toFixed(6)),
			imbalance: imbalance === null ? null : Number(imbalance.toFixed(6)),
			priceChange: Number(move.toFixed(8)),
			cvdSlopePerHour: Number((netDelta / (windowSec / 3600)).toFixed(6)),
			efficiency: efficiency === null ? null : Number(efficiency.toFixed(8)),
		};
	}

	const pivots = extractCvdPivots(bars, cvds, options?.atr);
	let divergence: "bullish" | "bearish" | null = null;
	if (bars.length >= 20) {
		const lastIdx = bars.length - 1;
		let priorMaxClose = Number.NEGATIVE_INFINITY;
		let priorMinClose = Number.POSITIVE_INFINITY;
		let priorMaxCvd = Number.NEGATIVE_INFINITY;
		let priorMinCvd = Number.POSITIVE_INFINITY;
		for (let i = lastIdx - 19; i < lastIdx; i++) {
			if (bars[i].close > priorMaxClose) priorMaxClose = bars[i].close;
			if (bars[i].close < priorMinClose) priorMinClose = bars[i].close;
			if (cvds[i] > priorMaxCvd) priorMaxCvd = cvds[i];
			if (cvds[i] < priorMinCvd) priorMinCvd = cvds[i];
		}
		if (bars[lastIdx].close > priorMaxClose && cvds[lastIdx] <= priorMaxCvd) {
			divergence = "bearish";
		} else if (
			bars[lastIdx].close < priorMinClose &&
			cvds[lastIdx] >= priorMinCvd
		) {
			divergence = "bullish";
		}
	}
	if (!divergence && pivots) {
		if (pivots.bullishDivergence && !pivots.bearishDivergence) {
			divergence = "bullish";
		} else if (pivots.bearishDivergence && !pivots.bullishDivergence) {
			divergence = "bearish";
		}
	}

	const baseWindow = windows[baseLabel];
	return {
		available: true,
		intervalSec,
		contiguousBars: bars.length,
		asOfMs: bars[bars.length - 1].openMs + stepMs,
		latestDelta: Number(deltas[deltas.length - 1].toFixed(6)),
		cvd: Number(cvds[cvds.length - 1].toFixed(6)),
		imbalance: baseWindow?.imbalance ?? null,
		divergence,
		windows,
		pivots,
	};
}
