/**
 * Public Binance European Options (eapi.binance.com) macro volatility & skew context
 * for BTC and ETH. Strictly read-only, unauthenticated, cached, and timeout-bounded.
 *
 * Design principles:
 * - Never infer dealer net GEX sign; `gammaPeakStrike` is unsigned `gamma * OI`.
 * - Missing contracts/fields remain `null`, never coerced to zero.
 * - Point-in-time `observedAtMs` is preserved so callers can reject stale snapshots.
 */

export interface OptionsExpirySummary {
	expiry: string;
	expiryMs: number;
	hoursToExpiry: number;
	maxPain: number | null;
	pcrOi: number | null;
	atmStrike: number | null;
	atmIv: number | null;
	rr25: number | null;
	callWall: number | null;
	putWall: number | null;
	gammaPeakStrike: number | null;
}

export interface OptionsAssetSnapshot {
	underlying: "BTC" | "ETH";
	indexPrice: number | null;
	observedAtMs: number;
	nearestExpiry: OptionsExpirySummary | null;
}

export interface OptionsMacroContext {
	source: "binance_eapi";
	observedAtMs: number;
	btc: OptionsAssetSnapshot | null;
	eth: OptionsAssetSnapshot | null;
}

const EAPI_BASE = "https://eapi.binance.com";
const CACHE_TTL_MS = 180_000; // 3 minutes
const FETCH_TIMEOUT_MS = 4_000;

let cachedMacro: OptionsMacroContext | null = null;

function finite(value: unknown): number | null {
	if (value === null || value === undefined || value === "") return null;
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
}

function round(value: number, digits = 4): number {
	return Number(value.toFixed(digits));
}

/** Piecewise-linear minimum aggregate expiry intrinsic value strike (ties take lower strike). */
export function computeMaxPain(
	callOi: ReadonlyMap<number, number>,
	putOi: ReadonlyMap<number, number>,
): number | null {
	const strikes = Array.from(new Set([...callOi.keys(), ...putOi.keys()])).sort(
		(a, b) => a - b,
	);
	let totalCall = 0;
	let totalPut = 0;
	for (const v of callOi.values()) totalCall += v;
	for (const v of putOi.values()) totalPut += v;
	if (strikes.length === 0 || totalCall + totalPut <= 0) return null;

	let slope = -totalPut;
	for (const k of strikes) {
		slope += (callOi.get(k) ?? 0) + (putOi.get(k) ?? 0);
		if (slope >= 0) return k;
	}
	return strikes[strikes.length - 1];
}

/** Linear interpolation of 25-delta IV without extrapolation. */
export function interpolateIv25(
	points: ReadonlyArray<readonly [number, number]>,
): number | null {
	const sorted = [...points].sort((a, b) => a[0] - b[0]);
	let prev: readonly [number, number] | null = null;
	for (const [delta, iv] of sorted) {
		if (delta === 0.25) return iv;
		if (delta > 0.25) {
			if (!prev) return null;
			const [d0, v0] = prev;
			return v0 + ((iv - v0) * (0.25 - d0)) / (delta - d0);
		}
		prev = [delta, iv];
	}
	return null;
}

/** Build a single-expiry profile by joining openInterest rows with mark Greeks/IV. */
export function buildOptionsExpiryProfile(params: {
	underlying: string;
	expiry: string;
	expiryMs: number;
	nowMs: number;
	indexPrice: number | null;
	oiRows: ReadonlyArray<Record<string, unknown>>;
	markRows: ReadonlyArray<Record<string, unknown>>;
}): OptionsExpirySummary {
	const { underlying, expiry, expiryMs, nowMs, indexPrice, oiRows, markRows } =
		params;

	interface ContractData {
		strike: number;
		side: "C" | "P";
		oi?: number;
		iv?: number;
		delta?: number;
		gamma?: number;
	}

	const contracts = new Map<string, ContractData>();
	const upsert = (row: Record<string, unknown>) => {
		const sym = String(row.symbol ?? "");
		const parts = sym.split("-");
		if (
			parts.length !== 4 ||
			parts[0] !== underlying ||
			parts[1] !== expiry ||
			(parts[3] !== "C" && parts[3] !== "P")
		) {
			return null;
		}
		const strike = finite(parts[2]);
		if (strike === null || strike <= 0) return null;
		let item = contracts.get(sym);
		if (!item) {
			item = { strike, side: parts[3] };
			contracts.set(sym, item);
		}
		return item;
	};

	for (const row of oiRows) {
		const item = upsert(row);
		if (!item) continue;
		const oi = finite(row.sumOpenInterest);
		if (oi !== null && oi >= 0) item.oi = oi;
	}
	for (const row of markRows) {
		const item = upsert(row);
		if (!item) continue;
		const iv = finite(row.markIV);
		const delta = finite(row.delta);
		const gamma = finite(row.gamma);
		if (iv !== null && iv > 0) item.iv = iv;
		if (delta !== null) item.delta = delta;
		if (gamma !== null && gamma >= 0) item.gamma = gamma;
	}

	const callOi = new Map<number, number>();
	const putOi = new Map<number, number>();
	const callWings: Array<readonly [number, number]> = [];
	const putWings: Array<readonly [number, number]> = [];
	const strikeIvs = new Map<number, { C?: number; P?: number }>();
	const grossGamma = new Map<number, number>();

	let totalCallOi = 0;
	let totalPutOi = 0;

	for (const item of contracts.values()) {
		if (item.iv !== undefined) {
			const bucket = strikeIvs.get(item.strike) ?? {};
			bucket[item.side] = item.iv;
			strikeIvs.set(item.strike, bucket);
			if (item.delta !== undefined) {
				const absDelta = item.side === "C" ? item.delta : -item.delta;
				if (absDelta >= 0 && absDelta <= 1) {
					if (item.side === "C") callWings.push([absDelta, item.iv]);
					else putWings.push([absDelta, item.iv]);
				}
			}
		}
		if (item.oi !== undefined) {
			if (item.side === "C") {
				callOi.set(item.strike, item.oi);
				totalCallOi += item.oi;
			} else {
				putOi.set(item.strike, item.oi);
				totalPutOi += item.oi;
			}
			if (item.oi > 0 && item.gamma !== undefined) {
				grossGamma.set(
					item.strike,
					(grossGamma.get(item.strike) ?? 0) + item.oi * item.gamma,
				);
			}
		}
	}

	let atmStrike: number | null = null;
	let atmIv: number | null = null;
	if (indexPrice !== null && indexPrice > 0 && contracts.size > 0) {
		let bestDist = Number.POSITIVE_INFINITY;
		for (const k of strikeIvs.keys()) {
			const d = Math.abs(k - indexPrice);
			if (
				d < bestDist ||
				(d === bestDist && (atmStrike === null || k < atmStrike))
			) {
				bestDist = d;
				atmStrike = k;
			}
		}
		if (atmStrike !== null) {
			const pair = strikeIvs.get(atmStrike);
			if (pair?.C !== undefined && pair?.P !== undefined) {
				atmIv = round((pair.C + pair.P) / 2, 4);
			}
		}
	}

	const callIv25 = interpolateIv25(callWings);
	const putIv25 = interpolateIv25(putWings);
	const rr25 =
		callIv25 !== null && putIv25 !== null ? round(callIv25 - putIv25, 4) : null;

	const topWall = (map: Map<number, number>): number | null => {
		let bestStrike: number | null = null;
		let bestOi = 0;
		for (const [k, v] of map.entries()) {
			if (
				v > bestOi ||
				(v === bestOi && v > 0 && (bestStrike === null || k < bestStrike))
			) {
				bestOi = v;
				bestStrike = k;
			}
		}
		return bestStrike;
	};

	let gammaPeakStrike: number | null = null;
	let maxGamma = 0;
	for (const [k, g] of grossGamma.entries()) {
		if (g > maxGamma) {
			maxGamma = g;
			gammaPeakStrike = k;
		}
	}

	return {
		expiry,
		expiryMs,
		hoursToExpiry: round((expiryMs - nowMs) / 3_600_000, 2),
		maxPain:
			callOi.size > 0 && putOi.size > 0 ? computeMaxPain(callOi, putOi) : null,
		pcrOi:
			totalCallOi > 0 && putOi.size > 0
				? round(totalPutOi / totalCallOi, 3)
				: null,
		atmStrike,
		atmIv,
		rr25,
		callWall: topWall(callOi),
		putWall: topWall(putOi),
		gammaPeakStrike,
	};
}

async function fetchJson(
	path: string,
	params?: Record<string, string>,
	transport: typeof fetch = fetch,
): Promise<unknown> {
	const url = new URL(path, EAPI_BASE);
	if (params) {
		for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
	}
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
	try {
		const resp = await transport(url.toString(), {
			signal: controller.signal,
		});
		if (!resp.ok) return null;
		return await resp.json();
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

function findNearestExpiry(
	exchangeInfo: unknown,
	underlying: "BTC" | "ETH",
	nowMs: number,
): { expiry: string; expiryMs: number } | null {
	const symbols =
		exchangeInfo &&
		typeof exchangeInfo === "object" &&
		Array.isArray((exchangeInfo as { optionSymbols?: unknown[] }).optionSymbols)
			? (exchangeInfo as { optionSymbols: Array<Record<string, unknown>> })
					.optionSymbols
			: [];
	let best: { expiry: string; expiryMs: number } | null = null;
	for (const row of symbols) {
		const parts = String(row.symbol ?? "").split("-");
		if (
			parts.length !== 4 ||
			parts[0] !== underlying ||
			parts[1].length !== 6
		) {
			continue;
		}
		const expMs = finite(row.expiryDate);
		if (expMs === null || expMs <= nowMs) continue;
		if (!best || expMs < best.expiryMs) {
			best = { expiry: parts[1], expiryMs: Math.round(expMs) };
		}
	}
	return best;
}

/**
 * Read cached BTC/ETH public options macro context (refreshing at most once per 3 minutes).
 * Never throws: returns `null` when upstream is unreachable or timed out.
 */
export async function readOptionsMacroContext(options?: {
	now?: number;
	forceRefresh?: boolean;
	transport?: typeof fetch;
}): Promise<OptionsMacroContext | null> {
	const nowMs = options?.now ?? Date.now();
	const transport = options?.transport ?? fetch;

	if (
		!options?.forceRefresh &&
		cachedMacro &&
		nowMs >= cachedMacro.observedAtMs &&
		nowMs - cachedMacro.observedAtMs < CACHE_TTL_MS
	) {
		return cachedMacro;
	}

	const [exchangeInfo, markRaw] = await Promise.all([
		fetchJson("/eapi/v1/exchangeInfo", undefined, transport),
		fetchJson("/eapi/v1/mark", undefined, transport),
	]);
	if (!exchangeInfo) return cachedMacro;

	const markRows = Array.isArray(markRaw)
		? (markRaw as Array<Record<string, unknown>>)
		: [];

	const loadAsset = async (
		underlying: "BTC" | "ETH",
	): Promise<OptionsAssetSnapshot | null> => {
		const term = findNearestExpiry(exchangeInfo, underlying, nowMs);
		if (!term) return null;
		const [indexRaw, oiRaw] = await Promise.all([
			fetchJson(
				"/eapi/v1/index",
				{ underlying: `${underlying}USDT` },
				transport,
			),
			fetchJson(
				"/eapi/v1/openInterest",
				{ underlyingAsset: underlying, expiration: term.expiry },
				transport,
			),
		]);
		const indexPrice =
			indexRaw && typeof indexRaw === "object"
				? finite((indexRaw as { indexPrice?: unknown }).indexPrice)
				: null;
		const oiRows = Array.isArray(oiRaw)
			? (oiRaw as Array<Record<string, unknown>>)
			: [];
		const nearestExpiry = buildOptionsExpiryProfile({
			underlying,
			expiry: term.expiry,
			expiryMs: term.expiryMs,
			nowMs,
			indexPrice,
			oiRows,
			markRows,
		});
		return {
			underlying,
			indexPrice,
			observedAtMs: nowMs,
			nearestExpiry,
		};
	};

	const [btc, eth] = await Promise.all([loadAsset("BTC"), loadAsset("ETH")]);
	if (!btc && !eth) return null;

	const snapshot: OptionsMacroContext = {
		source: "binance_eapi",
		observedAtMs: nowMs,
		btc,
		eth,
	};
	if (!options?.transport) {
		cachedMacro = snapshot;
	}
	return snapshot;
}
