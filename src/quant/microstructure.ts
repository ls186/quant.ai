/** Shared short-horizon microstructure checks used by the legacy scalp lane and minute_scalp. */
export type FlowDirection = "long" | "short";

/** Taker buy/sell thresholds; values inside the band are treated as no confirmation. */
export const AGGRESSIVE_FLOW = Object.freeze({ buySellRatio: 1.15, buyShare: 0.56, sellShare: 0.44 });
/** Resting-size share within the band; |imbalance| at or beyond this is treated as a clearly one-sided book. */
export const BOOK_IMBALANCE = Object.freeze({ bandBps: 10, opposeThreshold: 0.35 });

export function directionPaysFunding(direction: FlowDirection, fundingRate?: number): boolean {
	if (fundingRate === undefined) return false;
	return direction === "long" ? fundingRate > 0 : fundingRate < 0;
}

export function isInFundingBlackout(nextFundingTime: number | undefined, blackoutMinutes: number, now = Date.now()): boolean {
	if (!nextFundingTime || blackoutMinutes <= 0) return false;
	const remainingMs = nextFundingTime - now;
	return remainingMs >= 0 && remainingMs <= blackoutMinutes * 60_000;
}

/**
 * Whether [start, start+holdingMs] contains a settlement on a fixed UTC grid. Used when the rate is not
 * known in time: a short hold must not carry an unknown funding payment.
 */
export function holdingCrossesFundingSettlement(start: number, holdingMs: number, intervalHours = 8): boolean {
	if (![start, holdingMs, intervalHours].every(Number.isFinite) || holdingMs < 0 || intervalHours <= 0) throw new Error("资金费结算窗口参数无效");
	const interval = intervalHours * 3600000, next = Math.ceil(start / interval) * interval;
	return next <= start + holdingMs;
}

/** (bid − ask) / (bid + ask) notional within ±bandBps of mid; null when either side is empty or data is invalid. */
export function bookImbalance(book: { bids: Array<{ p: number; s: number }>; asks: Array<{ p: number; s: number }> }, bandBps = BOOK_IMBALANCE.bandBps) {
	const bid = Number(book.bids?.[0]?.p), ask = Number(book.asks?.[0]?.p);
	if (!(bid > 0 && ask > bid)) return null;
	const mid = (bid + ask) / 2, band = bandBps / 10000;
	const sum = (rows: Array<{ p: number; s: number }>) => rows.filter(r => Number(r.p) > 0 && Number(r.s) >= 0 && Math.abs(Number(r.p) / mid - 1) <= band)
		.reduce((total, r) => total + Number(r.p) * Number(r.s), 0);
	const bids = sum(book.bids), asks = sum(book.asks);
	return bids + asks > 0 && Number.isFinite(bids + asks) ? (bids - asks) / (bids + asks) : null;
}

/** Veto only: a book clearly stacked against the trade blocks entry; an unknown imbalance does not confirm anything. */
export function bookImbalanceOpposes(side: FlowDirection, imbalance: number | null | undefined, threshold = BOOK_IMBALANCE.opposeThreshold) {
	if (typeof imbalance !== "number" || !Number.isFinite(imbalance)) return false;
	return side === "long" ? imbalance <= -threshold : imbalance >= threshold;
}
