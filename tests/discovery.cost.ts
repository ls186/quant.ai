import "./system/helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
Object.assign(process.env, {
	EXCHANGE: "binance",
	BINANCE_USE_TESTNET: "true",
	SCANNER_MARKET_DATA_SOURCE: "execution",
});
const { SharedMarketDataCache } = await import(
	"../src/services/SharedMarketDataCache"
);
const { scannerEventBus } = await import("../src/scanner/utils/eventBus");
const { withConsumer, discoveryCosts } = await import(
	"../src/marketDiscovery/cost"
);
const { scheduleExchangeRequest } = await import(
	"../src/services/exchangeRateLimiter"
);
const { compareViews } = await import("../src/marketDiscovery/shadow");
const { issue, fillQuotes } = await import("../src/marketDiscovery/quality");
const samples = 10;
const consumers = ["quant", "signal"];
const latencies: Record<string, number[]> = {};
let calls = 0;
const client = {
	getFuturesTicker: async () =>
		scheduleExchangeRequest(
			"ticker",
			async () => {
				calls++;
				await wait(5);
				return { last: "100" };
			},
			"binance",
		),
};
const cache = new SharedMarketDataCache({ clientFactory: () => client });
let compared = 0;
for (let i = 0; i < samples; i++) {
	const symbol = "DEMO" + i + "_USDT";
	const row = {
		symbol,
		price: 100,
		timestamp: Date.now(),
		high24h: 110,
		low24h: 90,
		volume24h: 30000000,
		priceChange24h: 5,
	};
	scannerEventBus.emit("market:snapshots", [row]);
	const read = async (consumer: string, baseline: boolean) => {
		const name = consumer + (baseline ? ".uncached" : ".event");
		const start = performance.now();
		const price = await withConsumer(name, async () =>
			baseline
				? Number((await client.getFuturesTicker()).last)
				: (await cache.getTicker(symbol)).price,
		);
		(latencies[name] ??= []).push(performance.now() - start);
		return { symbol, price };
	};
	await Promise.all(
		consumers.map(async (c) => {
			const [a, b] = await Promise.all([read(c, true), read(c, false)]);
			const view = {
				scope: "fixture",
				batchId: i,
				route: "scanner" as const,
				budgetMs: 15000,
				status: "ready" as const,
				items: [a],
			};
			assert.deepEqual(compareViews(view, { ...view, items: [b] }), []);
			compared++;
		}),
	);
}
assert.equal(calls, samples * 2);
const t = Date.now();
const pool = Array.from({ length: 12 }, (_, i) => ({
	symbol: "BOOK" + i + "_USDT",
	timestamp: t,
	price: 100,
	volume24h: 30000000,
	quoteVolume24h: 30000000,
	quoteVolume24hAt: t,
	high24h: 101,
	low24h: 95,
	priceChange24h: 5,
	...(i < 4 ? { bid: 100, ask: 100.01 } : {}),
}));
const before = pool.filter((r) => !issue(r, Date.now())).length;
const quality = await fillQuotes(
	pool,
	async () => {
		await wait(5);
		return { bids: [[100]], asks: [[100.01]], exchangeTimestamp: Date.now() };
	},
	"fixture",
);
const after = pool.filter((r) => !issue(r, Date.now())).length;
assert.equal(after, 10);
const result = {
	fixture: "offline, 5 ms simulated I/O, uncached control vs same-source event",
	samples,
	compared,
	calls,
	quality: { before, after, ...quality },
	p95Ms: Object.fromEntries(
		Object.entries(latencies).map(([k, v]) => [
			k,
			+v.sort((a, b) => a - b)[Math.ceil(v.length * 0.95) - 1].toFixed(3),
		]),
	),
	counters: discoveryCosts(),
};
await mkdir("reports", { recursive: true });
await writeFile("reports/discovery-cost.json", JSON.stringify(result, null, 2));
console.log(result.p95Ms, { compared, before, after });
