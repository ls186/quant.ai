import type { readPolicy } from "../system/instrumentPolicy";
import { policySymbol } from "../system/instrumentAvailability";
import { MAX_EXCHANGE_CLOCK_SKEW_MS, profile } from "./quality";
import { scannerMarketSource } from "../services/scannerMarketSource";
import type { MarketSnapshot } from "../scanner/types";

type Policy = Awaited<ReturnType<typeof readPolicy>>;
const tag = (p: Policy) =>
	JSON.stringify([
		p.scope,
		p.revision,
		p.observedSymbols,
		scannerMarketSource(),
		profile(),
	]);
let watched:
	| {
			tag: string;
			at: number;
			snapshotId: string;
			rows: Map<string, Partial<MarketSnapshot>>;
	  }
	| undefined;
export function observeWatchlist(
	p: Policy,
	rows: readonly MarketSnapshot[],
	snapshotId: string,
) {
	const symbols = new Set(p.observedSymbols);
	const latest = new Map<string, Partial<MarketSnapshot>>();
	if (symbols.size)
		for (const row of rows) {
			const symbol = policySymbol(row.symbol);
			if (
				!symbols.has(symbol) ||
				!row.timestamp ||
				row.timestamp > Date.now() + MAX_EXCHANGE_CLOCK_SKEW_MS ||
				(row.receivedAt ?? 0) > Date.now()
			)
				continue;
			const {
				timestamp,
				price,
				bid,
				ask,
				quoteAt,
				quoteReceivedAt,
				quoteVolume24h,
			} = row;
			latest.set(symbol, {
				timestamp,
				price,
				bid,
				ask,
				quoteAt,
				quoteReceivedAt,
				quoteVolume24h,
			});
		}
	watched = { tag: tag(p), at: Date.now(), snapshotId, rows: latest };
}
export const currentWatch = (p: Policy) =>
	watched?.tag === tag(p) ? watched : undefined;
