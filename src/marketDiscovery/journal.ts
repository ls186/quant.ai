import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { Route, Item } from "./contracts";
import { policySymbol } from "../system/instrumentAvailability";

type Stage = {
	strategySymbols?: string[];
	evaluated: string[];
	deadline: boolean;
	failed: boolean;
	called: boolean;
};
type Input = Item & {
	quoteAt?: number;
	quoteVolume24h?: number;
	snapshotId?: string;
};
type SignalEvent = {
	id: string;
	strategy: string;
	status: string;
	execution: string;
};
const storage = new AsyncLocalStorage<Batch>();
function rowsByBase(rows: readonly Input[]) {
	const out = new Map<string, Input>();
	for (const row of rows) {
		if (!row?.symbol) continue;
		const {
			symbol,
			timestamp,
			price,
			bid,
			ask,
			quoteAt,
			quoteVolume24h,
			snapshotId,
			sources,
		} = row;
		out.set(
			policySymbol(symbol),
			Object.freeze({
				symbol,
				timestamp,
				price,
				bid,
				ask,
				quoteAt,
				quoteVolume24h,
				snapshotId,
				sources: sources && Object.freeze([...sources]),
			}),
		);
	}
	return out;
}
export function createBatch(
	route: Route,
	scope: string,
	id: number,
	formal: readonly Input[],
	raw: readonly Input[],
	excluded: Record<string, string>,
	stage: Stage,
	snapshotId?: string,
) {
	const observations = rowsByBase(raw);
	const selected = rowsByBase(formal);
	const order = [...selected.keys()];
	const reasons = new Map(
		Object.entries(excluded).map(([s, v]) => [policySymbol(s), v]),
	);
	const batch = {
		uid: randomUUID(),
		route,
		scope,
		id,
		snapshotId,
		at: Date.now(),
		order,
		observations,
		selected,
		reasons,
		stage,
		events: new Map<string, Map<string, SignalEvent>>(),
		orders: new Map<string, string>(),
		costs: new Map<string, number>(),
	};
	const ring = history.get(route) ?? [];
	history.set(route, [batch, ...ring].slice(0, 12));
	return batch;
}
type Batch = ReturnType<typeof createBatch>;
const history = new Map<Route, Batch[]>();
export function clearHistory() {
	history.clear();
}
export function runInBatch<T>(batch: Batch | undefined, work: () => T) {
	return batch ? storage.run(batch, work) : work();
}
export function discoveryLink(symbol: string) {
	const b = storage.getStore();
	if (!b) return;
	return {
		batch: b.uid,
		route: b.route,
		snapshotId:
			b.observations.get(policySymbol(symbol))?.snapshotId ?? b.snapshotId,
	};
}
export function trackResult(symbol: string, event: SignalEvent) {
	const b = storage.getStore();
	if (!b) return;
	const key = policySymbol(symbol);
	const results = b.events.get(key) ?? new Map<string, SignalEvent>();
	results.set(event.id, event);
	b.events.set(key, results);
}
export function trackOrder(symbol: string, id: string) {
	const b = storage.getStore();
	if (b) b.orders.set(id, policySymbol(symbol));
}
export function trackCost(key: string) {
	const b = storage.getStore();
	if (b) b.costs.set(key, (b.costs.get(key) ?? 0) + 1);
}
export function readBatches(route: Route, scope: string) {
	return (history.get(route) ?? []).filter((b) => b.scope === scope);
}
export function batchRows(b: Batch, symbols?: string[]) {
	const active = new Set(b.stage.strategySymbols?.map(policySymbol)),
		completed = new Set(b.stage.evaluated.map(policySymbol));
	const ranks = new Map(b.order.map((s, i) => [s, i + 1]));
	const targets = symbols ?? [...new Set([...b.order, ...b.reasons.keys()])];
	return targets.map((symbol) => {
		const quote = b.observations.get(symbol),
			item = b.selected.get(symbol),
			rank = ranks.get(symbol);
		const timestamp = quote?.timestamp ?? item?.timestamp;
		const reason =
			b.reasons.get(symbol) ??
			(!rank
				? "not_observed"
				: completed.has(symbol)
					? "completed"
					: b.stage.failed
						? "failed"
						: b.stage.deadline && active.has(symbol)
							? "deadline"
							: active.has(symbol)
								? "strategy"
								: b.stage.called
									? "dispatched"
									: "selected");
		return {
			symbol,
			rank,
			reason,
			sources: item?.sources,
			snapshotId: quote?.snapshotId ?? b.snapshotId,
			price: quote?.price,
			volume: quote?.quoteVolume24h,
			spreadBps:
				quote?.bid && quote.ask && quote.ask >= quote.bid && quote.bid > 0
					? (20000 * (quote.ask - quote.bid)) / (quote.ask + quote.bid)
					: null,
			timestamp,
			ageMs: timestamp ? Date.now() - timestamp : null,
			events: [...(b.events.get(symbol)?.values() ?? [])],
		};
	});
}
