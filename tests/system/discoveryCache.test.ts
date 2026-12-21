import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
Object.assign(process.env, {
	EXCHANGE: "binance",
	BINANCE_USE_TESTNET: "true",
	SCANNER_MARKET_DATA_SOURCE: "execution",
});
const { SharedMarketDataCache } = await import(
	"../../src/services/SharedMarketDataCache"
);
const { scannerEventBus } = await import("../../src/scanner/utils/eventBus");
const { discoveryCosts, withConsumer } = await import(
	"../../src/marketDiscovery/cost"
);
const { scheduleExchangeRequest } = await import(
	"../../src/services/exchangeRateLimiter"
);
let calls = 0,
	candles = 0;
const end = Math.floor(Date.now() / 60000) * 60000;
const client = {
	getFuturesTicker: async () => ({ last: String(100 + ++calls) }),
	getFuturesCandles: async (_c: string, _i: string, n: number) => {
		candles++;
		return Array.from({ length: n }, (_, i) => ({
			t: (end - (n - i) * 60000) / 1000,
		}));
	},
};
const cache = new SharedMarketDataCache({
	clientFactory: () => client,
	minFetchIntervalMs: 0,
});
const s = "BTC_USDT",
	start = Date.now() - 250;
const sample = {
	symbol: s,
	price: 17,
	timestamp: start,
	volume24h: 1,
	high24h: 18,
	low24h: 15,
	priceChange24h: 1,
};
scannerEventBus.emit("market:snapshots", [sample]);
scannerEventBus.emit("market:snapshots", [
	{ ...sample, timestamp: start - 10, price: 9 },
]);
assert.equal(
	(await cache.getTicker("BTC-USDT", undefined, { includeTimestamp: true }))
		.observedAt,
	start,
);
assert.equal((await cache.getTicker(s)).price, 17);
assert.equal(calls, 0);
await cache.getTicker(s, client);
await cache.getTicker(s, { ...client });
assert.equal(calls, 2);
process.env.BINANCE_USE_TESTNET = "false";
scannerEventBus.emit("market:snapshots", [
	{
		...sample,
		priceSource: {
			exchange: "binance",
			environment: "testnet",
			market: "linear_perpetual",
		},
	},
]);
assert.equal(cache.peekTicker(s), undefined);
await withConsumer("quant", () =>
	Promise.all([cache.getTicker(s), cache.getTicker(s)]),
);
assert.equal(calls, 3);
await Promise.all(
	[0, 0].map((maxAgeMs) => cache.getTicker(s, undefined, { maxAgeMs })),
);
assert.equal(calls, 5);
await Promise.all([
	cache.getCandles(s, "1m", 5),
	cache.getCandles(s, "1m", 10),
]);
assert.equal(candles, 1);
await cache.getCandlesThrough(s, "1m", 5, end);
assert.equal(candles, 2);
await cache.getCandlesThrough(s, "1m", 5, end - 60000);
assert.equal(candles, 3);
await cache.getCandles(s, "1m", 5, client);
assert.equal(candles, 4);
await withConsumer("quant", () =>
	scheduleExchangeRequest("ticker", async () => 1, "binance"),
);
const costs = discoveryCosts();
assert.equal(costs["quant|binance|ticker|limiter_wait"].count, 1);
assert.equal(costs["quant|binance:false|ticker|joined"].count, 1);
console.log("PASS discovery cache", JSON.stringify(costs));
