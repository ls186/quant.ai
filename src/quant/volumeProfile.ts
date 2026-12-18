/**
 * Point-in-time dynamic Volume Profile computed from closed OHLCV candles.
 *
 * Key anti-lookahead guarantee:
 * The breakout reference Value Area (`frozenVal`, `frozenVah`) is constructed
 * strictly from bars preceding the final 2 closed candles (including bin size
 * selection), preventing recent price extremes or volume spikes from distorting
 * acceptance/rejection classification.
 */

export interface VolumeProfileCandleInput {
	t?: number | string;
	timestamp?: number | string;
	h?: number | string;
	high?: number | string;
	l?: number | string;
	low?: number | string;
	c?: number | string;
	close?: number | string;
	v?: number | string;
	volume?: number | string;
}

export interface StaticVolumeProfile {
	binSize: number;
	poc: number;
	val: number;
	vah: number;
	totalVolume: number;
	hvnLevels: Array<{ price: number; sharePct: number }>;
}

export type VolumeProfileLocation = "above_vah" | "inside_va" | "below_val";
export type VolumeProfileMigration = "up" | "down" | "flat";
export type VolumeProfileShift = "up" | "down" | "flat" | "mixed";
export type VolumeProfileEvent =
	| "accept_above"
	| "reject_above"
	| "accept_below"
	| "reject_below"
	| "none";

export interface DynamicVolumeProfile {
	available: boolean;
	reason?: string;
	binSize: number;
	windowBars: number;
	poc: number;
	vah: number;
	val: number;
	frozenVal: number;
	frozenVah: number;
	location: VolumeProfileLocation;
	pocMigration: VolumeProfileMigration;
	valueAreaShift: VolumeProfileShift;
	event: VolumeProfileEvent;
	distancePocAtr: number | null;
	distanceVahAtr: number | null;
	distanceValAtr: number | null;
}

interface NormalizedVpBar {
	openMs: number | null;
	high: number;
	low: number;
	close: number;
	volume: number;
}

const MAX_PROFILE_BINS = 120;
const HVN_MIN_RATIO = 1.5;

function parseFinite(value: unknown): number {
	if (value === null || value === undefined || value === "") return Number.NaN;
	const n = Number(value);
	return Number.isFinite(n) ? n : Number.NaN;
}

function roundTo(value: number, digits = 8): number {
	return Number(value.toFixed(digits));
}

/** Adaptive human-readable price bin (~0.025% of price snapped to 1/2/5 * 10^k). */
export function nicePriceBin(price: number): number {
	const target = Math.max(price * 0.00025, 1e-9);
	const exponent = Math.floor(Math.log10(target));
	const mantissa = target / 10 ** exponent;
	const step =
		mantissa < 1.5 ? 1 : mantissa < 3.5 ? 2 : mantissa < 7.5 ? 5 : 10;
	return Number((step * 10 ** exponent).toPrecision(10));
}

function binIndex(price: number, binSize: number): number {
	return Math.floor(price / binSize + 1e-9);
}

/** Estimate Volume Profile by uniformly distributing each bar's volume across [low, high]. */
export function computeVolumeProfile(
	bars: ReadonlyArray<{ high: number; low: number; volume: number }>,
	baseBinSize: number,
): StaticVolumeProfile | null {
	if (!Number.isFinite(baseBinSize) || baseBinSize <= 0) return null;
	const positive = bars.filter(
		(b) =>
			Number.isFinite(b.high) &&
			Number.isFinite(b.low) &&
			Number.isFinite(b.volume) &&
			b.low > 0 &&
			b.high >= b.low &&
			b.volume > 0,
	);
	if (positive.length === 0) return null;

	let lo = Number.POSITIVE_INFINITY;
	let hi = Number.NEGATIVE_INFINITY;
	for (const b of positive) {
		if (b.low < lo) lo = b.low;
		if (b.high > hi) hi = b.high;
	}

	const rawBins = Math.max(1, Math.ceil((hi - lo) / baseBinSize));
	const scale = Math.max(1, Math.ceil(rawBins / MAX_PROFILE_BINS));
	const binSize = Number((baseBinSize * scale).toPrecision(10));
	const startIdx = binIndex(lo, binSize);
	const endIdx = binIndex(hi, binSize);
	const count = endIdx - startIdx + 1;
	const volumes = new Array<number>(count).fill(0);

	for (const bar of positive) {
		const a = binIndex(bar.low, binSize);
		const c = binIndex(bar.high, binSize);
		const span = bar.high - bar.low;
		if (a === c || span <= 1e-12) {
			volumes[a - startIdx] += bar.volume;
			continue;
		}
		for (let i = a; i <= c; i++) {
			const segLo = Math.max(bar.low, i * binSize);
			const segHi = Math.min(bar.high, (i + 1) * binSize);
			if (segHi > segLo) {
				volumes[i - startIdx] += (bar.volume * (segHi - segLo)) / span;
			}
		}
	}

	const totalVolume = volumes.reduce((acc, v) => acc + v, 0);
	if (!(totalVolume > 0)) return null;

	let pocOffset = 0;
	for (let i = 1; i < count; i++) {
		if (volumes[i] > volumes[pocOffset]) pocOffset = i;
	}

	let loOffset = pocOffset;
	let hiOffset = pocOffset;
	let accumulated = volumes[pocOffset];
	const target = 0.7 * totalVolume;
	while (accumulated < target) {
		const up = hiOffset + 1 < count ? volumes[hiOffset + 1] : -1;
		const down = loOffset - 1 >= 0 ? volumes[loOffset - 1] : -1;
		if (up < 0 && down < 0) break;
		if (up >= down) {
			hiOffset++;
			accumulated += up;
		} else {
			loOffset--;
			accumulated += down;
		}
	}

	const nonZero = volumes.filter((v) => v > 0);
	const meanNonZero =
		nonZero.reduce((acc, v) => acc + v, 0) / Math.max(1, nonZero.length);
	const hvnIndices: number[] = [];
	for (let i = 0; i < count; i++) {
		const left = i > 0 ? volumes[i - 1] : 0;
		const right = i + 1 < count ? volumes[i + 1] : 0;
		if (
			volumes[i] >= HVN_MIN_RATIO * meanNonZero &&
			volumes[i] >= left &&
			volumes[i] >= right
		) {
			hvnIndices.push(i);
		}
	}
	hvnIndices.sort((a, b) => volumes[b] - volumes[a]);

	return {
		binSize,
		poc: roundTo((startIdx + pocOffset + 0.5) * binSize),
		val: roundTo((startIdx + loOffset) * binSize),
		vah: roundTo((startIdx + hiOffset + 1) * binSize),
		totalVolume: roundTo(totalVolume, 6),
		hvnLevels: hvnIndices.slice(0, 6).map((idx) => ({
			price: roundTo((startIdx + idx + 0.5) * binSize),
			sharePct: roundTo((volumes[idx] / totalVolume) * 100, 2),
		})),
	};
}

function normalizeBar(raw: VolumeProfileCandleInput): NormalizedVpBar | null {
	const t = parseFinite(raw.t ?? raw.timestamp);
	const openMs =
		Number.isFinite(t) && t > 0
			? t < 1e11
				? Math.round(t * 1000)
				: Math.round(t)
			: null;
	const high = parseFinite(raw.h ?? raw.high);
	const low = parseFinite(raw.l ?? raw.low);
	const close = parseFinite(raw.c ?? raw.close);
	const volume = parseFinite(raw.v ?? raw.volume);
	if (![high, low, close, volume].every(Number.isFinite)) return null;
	if (!(low > 0 && low <= close && close <= high && volume >= 0)) return null;
	return { openMs, high, low, close, volume };
}

/**
 * Compute adjacent-window Volume Profile migration & frozen-VA acceptance/rejection.
 */
export function computeDynamicVolumeProfile(
	rawCandles: ReadonlyArray<VolumeProfileCandleInput>,
	options?: {
		intervalSec?: number;
		atr?: number;
		price?: number;
		maxWindowHours?: number;
	},
): DynamicVolumeProfile | null {
	if (!Array.isArray(rawCandles) || rawCandles.length < 10) return null;

	const parsed: NormalizedVpBar[] = [];
	for (const row of rawCandles) {
		const bar = normalizeBar(row);
		if (!bar) return null;
		parsed.push(bar);
	}

	let bars = parsed;
	const intervalSec = options?.intervalSec;
	if (intervalSec && Number.isSafeInteger(intervalSec) && intervalSec > 0) {
		const stepMs = intervalSec * 1000;
		let start = bars.length - 1;
		while (start > 0) {
			const prev = bars[start - 1].openMs;
			const cur = bars[start].openMs;
			if (prev !== null && cur !== null && cur - prev !== stepMs) break;
			start--;
		}
		bars = bars.slice(start);
	}

	const sec = intervalSec && intervalSec > 0 ? intervalSec : 3600;
	const maxBars = Math.max(10, Math.floor((72 * 3600) / sec));
	if (bars.length > maxBars) {
		bars = bars.slice(-maxBars);
	}

	const maxWindowBars = Math.max(
		4,
		Math.floor(((options?.maxWindowHours ?? 24) * 3600) / sec),
	);
	const n = Math.min(Math.floor((bars.length - 2) / 2), maxWindowBars);
	if (n < 4) return null;

	const price =
		options?.price !== undefined &&
		Number.isFinite(options.price) &&
		options.price > 0
			? options.price
			: bars[bars.length - 1].close;
	const atr =
		options?.atr !== undefined &&
		Number.isFinite(options.atr) &&
		options.atr > 0
			? options.atr
			: null;

	// Bin size for the frozen reference VA uses strictly pre-breakout price.
	const frozenBin = nicePriceBin(bars[bars.length - 3].close);
	const frozen = computeVolumeProfile(
		bars.slice(bars.length - n - 2, bars.length - 2),
		frozenBin,
	);
	const grid = computeVolumeProfile(bars.slice(-2 * n), frozenBin);
	if (!frozen || !grid) return null;

	const prior = computeVolumeProfile(
		bars.slice(bars.length - 2 * n, bars.length - n),
		grid.binSize,
	);
	const current = computeVolumeProfile(bars.slice(-n), grid.binSize);
	if (!prior || !current) return null;

	const pocDiff = current.poc - prior.poc;
	const pocMigration: VolumeProfileMigration =
		pocDiff > 0 ? "up" : pocDiff < 0 ? "down" : "flat";

	const valDiff = current.val - prior.val;
	const vahDiff = current.vah - prior.vah;
	const valueAreaShift: VolumeProfileShift =
		Math.min(valDiff, vahDiff) > 0
			? "up"
			: Math.max(valDiff, vahDiff) < 0
				? "down"
				: valDiff === 0 && vahDiff === 0
					? "flat"
					: "mixed";

	const location: VolumeProfileLocation =
		price > current.vah
			? "above_vah"
			: price < current.val
				? "below_val"
				: "inside_va";

	const before = bars[bars.length - 3].close;
	const first = bars[bars.length - 2].close;
	const last = bars[bars.length - 1].close;
	let event: VolumeProfileEvent = "none";
	if (frozen.val <= before && before <= frozen.vah) {
		if (first > frozen.vah) {
			event =
				last > frozen.vah
					? "accept_above"
					: last >= frozen.val
						? "reject_above"
						: "none";
		} else if (first < frozen.val) {
			event =
				last < frozen.val
					? "accept_below"
					: last <= frozen.vah
						? "reject_below"
						: "none";
		}
	}

	const distAtr = (level: number) =>
		atr ? roundTo((price - level) / atr, 4) : null;

	return {
		available: true,
		binSize: current.binSize,
		windowBars: n,
		poc: current.poc,
		vah: current.vah,
		val: current.val,
		frozenVal: frozen.val,
		frozenVah: frozen.vah,
		location,
		pocMigration,
		valueAreaShift,
		event,
		distancePocAtr: distAtr(current.poc),
		distanceVahAtr: distAtr(current.vah),
		distanceValAtr: distAtr(current.val),
	};
}
