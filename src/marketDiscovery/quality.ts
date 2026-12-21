import type { MarketSnapshot } from "../scanner/types";
import { recordCost, withConsumer, withQuoteDeadline } from "./cost";
export const qualityEnabled = () =>
	process.env.MARKET_DISCOVERY_MODE === "shared" &&
	process.env.MARKET_DISCOVERY_QUALITY === "quality-v1";
export const profile = () => (qualityEnabled() ? "quality-v1" : "compat-v1");
export const MAX_EXCHANGE_CLOCK_SKEW_MS = 5000;
export const fresh = (t: unknown, now: number, ttl = 90000) =>
	typeof t === "number" &&
	Number.isSafeInteger(t) &&
	t > 0 &&
	t <= now + MAX_EXCHANGE_CLOCK_SKEW_MS &&
	now - t < ttl;
export function spreadBps(bid?: number, ask?: number) {
	if (
		!Number.isFinite(bid) ||
		!Number.isFinite(ask) ||
		!(bid! > 0) ||
		ask! < bid!
	)
		return null;
	return (20000 * (ask! - bid!)) / (ask! + bid!);
}
export function timing(exchange: unknown, receivedAt: number) {
	const t = Number(exchange);
	const valid = Number.isSafeInteger(t) && t > 0;
	const timestamp = valid ? t : receivedAt;
	return {
		timestamp,
		receivedAt,
		timeBasis: valid ? ("exchange" as const) : ("receipt" as const),
		quoteAt: timestamp,
		quoteVolume24hAt: timestamp,
	};
}
type Row = Partial<MarketSnapshot>;
export function issue(row: Row, now: number) {
	if (
		(row.receivedAt != null && row.receivedAt > now) ||
		!fresh(row.timestamp, now) ||
		!(row.price! > 0) ||
		!Number.isFinite(row.price)
	)
		return "stale_price";
	if (
		!Number.isFinite(row.quoteVolume24h) ||
		row.quoteVolume24h! < 0 ||
		!fresh(row.quoteVolume24hAt, now)
	)
		return "missing_turnover";
	if (row.bid == null || row.ask == null) return "missing_quote";
	if (spreadBps(row.bid, row.ask) === null) return "invalid_quote";
	if (
		(row.quoteReceivedAt != null && row.quoteReceivedAt > now) ||
		!fresh(row.quoteAt ?? row.timestamp, now, 30000)
	)
		return "stale_quote";
	return null;
}
type Book = { exchangeTimestamp?: number | null; bids?: any[]; asks?: any[] };
export async function fillQuotes(
	rows: MarketSnapshot[],
	read: (symbol: string) => Promise<Book>,
	source: string,
	budget = 6,
	timeout = 1500,
) {
	const pending = rows
		.filter((r) =>
			["missing_quote", "stale_quote"].includes(issue(r, Date.now()) || ""),
		)
		.sort((a, b) => b.quoteVolume24h! - a.quoteVolume24h!);
	const skipped = pending.slice(budget).map((r) => r.symbol);
	let sealed = false;
	const updates = new Map<string, Partial<MarketSnapshot>>();
	for (const _ of skipped)
		withConsumer("quality", () => recordCost(source, "book", "budget"));
	let timer: ReturnType<typeof setTimeout> | undefined;
	const requests = pending.slice(0, budget);
	await Promise.race([
		Promise.all(
			requests.map(async (r) => {
				const start = Date.now();
				try {
					const b = await withConsumer("quality", () =>
						withQuoteDeadline(start + timeout, () => read(r.symbol)),
					);
					if (sealed) return;
					const bid = Number(b.bids?.[0]?.p ?? b.bids?.[0]?.[0]),
						ask = Number(b.asks?.[0]?.p ?? b.asks?.[0]?.[0]);
					const quoteAt = b.exchangeTimestamp;
					if (
						!fresh(quoteAt, Date.now(), 30000) ||
						spreadBps(bid, ask) === null
					)
						throw Error("invalid_book");
					updates.set(r.symbol, {
						bid,
						ask,
						quoteAt: quoteAt!,
						quoteReceivedAt: Date.now(),
					});
					withConsumer("quality", () =>
						recordCost(source, "book", "filled", Date.now() - start),
					);
				} catch {
					withConsumer("quality", () =>
						recordCost(source, "book", "failed", Date.now() - start),
					);
				}
			}),
		),
		new Promise<void>((resolve) => {
			timer = setTimeout(resolve, timeout);
		}),
	]);
	sealed = true;
	clearTimeout(timer);
	for (const r of requests) Object.assign(r, updates.get(r.symbol));
	return { skipped, requested: requests.length, filled: updates.size };
}
type QualityScope = { scope: string; revision: number };
let latestQuality:
	| { data: object; scope: string; revision: number; source: string }
	| undefined;
export function publishQuality(
	data: object,
	policy: QualityScope,
	source: string,
) {
	latestQuality = {
		data,
		source,
		scope: policy.scope,
		revision: policy.revision,
	};
}
export function currentQuality(policy: QualityScope, source: string) {
	const q = latestQuality;
	return qualityEnabled() &&
		q &&
		q.scope === policy.scope &&
		q.revision === policy.revision &&
		q.source === source
		? q.data
		: undefined;
}
