import { closedRegimeCandles } from "./closedRegimeCandles";

/** Re-evaluate on a new closed 15m bar; this is a retry hint, never an entry authorization. */
export function entryWindowWait(message: string, observedAt: number, now = Date.now()) {
	const interval = 15 * 60_000;
	const eligibleAtMs = Math.max(now + 1000, (Math.floor(observedAt / interval) + 1) * interval + 2000);
	return {
		success: false as const,
		reasonCode: "entry_window_wait" as const,
		action: "wait" as const,
		phase: "entry_window", candleBasis: "closed", message,
		retryAfterMs: eligibleAtMs - now,
		eligibleAt: new Date(eligibleAtMs).toISOString(),
	};
}

/** Normalize the adapter's object/legacy array format before validating an aligned closed history. */
export function entryWindowCandles(raw: any[], duration: number, now: number) {
	if (!Array.isArray(raw)) throw new Error("Missing entry window candles");
	const normalized = raw.map(row => Array.isArray(row)
		? { t: row[0], v: row[1], c: row[2], h: row[3], l: row[4], o: row[5] }
		: row);
	const closed = closedRegimeCandles(normalized, duration, now);
	for (const row of closed) {
		if (Number(row.h) < Math.max(Number(row.o), Number(row.c), Number(row.l)) ||
			Number(row.l) > Math.min(Number(row.o), Number(row.c))) throw new Error("Invalid entry window OHLC");
	}
	return closed;
}
