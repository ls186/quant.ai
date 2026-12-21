import type { MarketSnapshot } from "../scanner/types";

// Only public market data is shared. Each reader applies its own permissions.
type Batch = { at: number; rows: readonly MarketSnapshot[] };
const batches = new Map<string, Batch>();
const requests = new Map<string, Promise<Batch>>();
const retryAfter = new Map<string, number>();
export const batchMetrics = {
	fetched: 0,
	hits: 0,
	joined: 0,
	errors: 0,
	cooling: 0,
};

export function invalidateMarketBatch(key: string) {
	batches.delete(key);
	requests.delete(key);
}

export async function marketBatch(
	key: string,
	read: () => Promise<MarketSnapshot[]>,
	ttl = 30000,
) {
	const now = Date.now();
	const prior = batches.get(key);
	if (prior && prior.at <= now && now - prior.at < ttl) {
		batchMetrics.hits++;
		return prior;
	}
	const pending = requests.get(key);
	if (pending) {
		batchMetrics.joined++;
		return pending;
	}
	if ((retryAfter.get(key) ?? 0) > now) {
		batchMetrics.cooling++;
		return { at: now, rows: [] };
	}
	batchMetrics.fetched++;
	const task = Promise.resolve()
		.then(read)
		.then((rows) => {
			const batch = {
				at: Date.now(),
				rows: Object.freeze(rows.map((r) => Object.freeze({ ...r }))),
			};
			if (requests.get(key) !== task) throw Error("expired_market_batch");
			if (!rows.length) throw Error("empty_market_batch");
			if (batches.size >= 12) batches.delete(batches.keys().next().value!);
			batches.set(key, batch);
			retryAfter.delete(key);
			return batch;
		})
		.catch((error) => {
			if (requests.get(key) !== task) throw error;
			batchMetrics.errors++;
			batches.delete(key);
			retryAfter.set(key, Date.now() + 15000);
			throw error;
		})
		.finally(() => {
			if (requests.get(key) === task) requests.delete(key);
		});
	requests.set(key, task);
	return task;
}
