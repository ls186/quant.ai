import { OrderNotSubmittedError } from "./orderSubmissionError";
import type { IExchangeClient } from "./exchangeClient";
import { proveOpeningFills } from "../quant/openFillProof";

const fourHours = 4 * 60 * 60 * 1000;
export const MIDTERM_MAX_CLOCK_SKEW_MS = 2_000;

export interface MidTermEntryTiming {
	barClose: number;
	quoteRequestedAt: number;
	exchangeTimestamp: number;
	checkedAt: number;
	quoteMaxAgeMs: number;
}

/** Pre-dispatch only. A valid GTX order keeps its own lifetime once accepted. */
export function assertFreshMidTermEntry(
	input: {
		barClose: number;
		quoteRequestedAt: number;
		exchangeTimestamp: unknown;
		quoteMaxAgeMs: number;
	},
	now = Date.now(),
): MidTermEntryTiming {
	const { barClose, quoteRequestedAt, quoteMaxAgeMs } = input;
	if (
		!Number.isSafeInteger(now) ||
		!Number.isSafeInteger(barClose) ||
		barClose <= 0 ||
		barClose % fourHours !== 0 ||
		now < barClose ||
		now >= barClose + fourHours
	)
		throw new OrderNotSubmittedError("midterm_4h_signal_expired");

	// Time spent waiting for the book or other concurrent requests counts too.
	// Binance USDT-M supplies T in milliseconds for both IOC and GTX entries.
	const timestamp = Number(input.exchangeTimestamp);
	if (
		!Number.isSafeInteger(quoteMaxAgeMs) ||
		quoteMaxAgeMs <= 0 ||
		!Number.isSafeInteger(quoteRequestedAt) ||
		quoteRequestedAt < barClose ||
		quoteRequestedAt > now ||
		!Number.isSafeInteger(timestamp) ||
		timestamp <= 0 ||
		timestamp - now > MIDTERM_MAX_CLOCK_SKEW_MS ||
		now - Math.min(quoteRequestedAt, timestamp) >= quoteMaxAgeMs
	)
		throw new OrderNotSubmittedError("midterm_4h_quote_stale");
	return {
		barClose,
		quoteRequestedAt,
		exchangeTimestamp: timestamp,
		checkedAt: now,
		quoteMaxAgeMs,
	};
}

/** A confirmed entry can be protected even if the fee ledger is not yet complete. */
export async function readMidTermOpeningFills(
	client: Pick<IExchangeClient, "getExecutionFills">,
	input: {
		orderId: string;
		contract: string;
		side: "long" | "short";
		filledSize: number;
		startTime: number;
	},
) {
	const endTime = Date.now() + 5_000;
	const fills = await client.getExecutionFills(input.contract, {
		startTime: input.startTime,
		endTime,
		expectedOrder: { id: input.orderId, quantity: input.filledSize },
	});
	return proveOpeningFills(fills, { ...input, endTime });
}
