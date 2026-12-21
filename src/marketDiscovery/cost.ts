import { trackCost } from "./journal";
import { AsyncLocalStorage } from "node:async_hooks";
const consumer = new AsyncLocalStorage<string>();
export const withConsumer = <T>(name: string, fn: () => T) =>
	consumer.run(name, fn);
export const attributed = <T>(fallback: string, fn: () => T) =>
	consumer.getStore() ? fn() : withConsumer(fallback, fn);
type Stats = { count: number; totalMs: number; samples: number[] };
const counters = new Map<string, Stats>();
export function recordCost(
	source: string,
	kind: string,
	result: string,
	ms = 0,
) {
	const key = [consumer.getStore() ?? "default", source, kind, result].join(
		"|",
	);
	trackCost(key);
	if (counters.size >= 256 && !counters.has(key)) return;
	const c = counters.get(key) ?? {
		count: 0,
		totalMs: 0,
		samples: [] as number[],
	};
	c.count++;
	c.totalMs += ms;
	c.samples.push(ms);
	if (c.samples.length > 128) c.samples.shift();
	counters.set(key, c);
}
export function discoveryCosts() {
	return Object.fromEntries(
		[...counters].map(([k, c]) => [
			k,
			{
				count: c.count,
				totalMs: c.totalMs,
				p95Ms: [...c.samples].sort((a, b) => a - b)[
					Math.ceil(0.95 * c.samples.length) - 1
				],
			},
		]),
	);
}

const quoteDeadline = new AsyncLocalStorage<number>();
export const withQuoteDeadline = <T>(deadline: number, fn: () => T) =>
	quoteDeadline.run(deadline, fn);
export const quoteExpiresAt = () => quoteDeadline.getStore();
export async function timedRequest<T>(
	source: string,
	kind: string,
	fn: () => Promise<T>,
) {
	const start = Date.now();
	try {
		return await fn();
	} finally {
		recordCost(source, kind, "request", Date.now() - start);
	}
}
