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

// requireBidAsk must never treat price-only market:snapshots or seedTicker entries as valid bid/ask quotes
let bidAskCalls = 0;
const bidAskCache = new SharedMarketDataCache({
	clientFactory: () => ({
		getFuturesTicker: async (c: string) => {
			bidAskCalls++;
			if (c === "OKX_USDT") return { last: "100", bidPx: "99.9", askPx: "100.1" };
			if (c === "GATE_USDT") return { last: "200", highest_bid: "199.8", lowest_ask: "200.2" };
			return { last: "820.5", bid: "820.4", ask: "820.6" };
		},
	}),
	minFetchIntervalMs: 0,
});
bidAskCache.seedTicker("ZEC_USDT", 820.5, 1.2, Date.now());
const zecQuote = await bidAskCache.getTicker("ZEC_USDT", undefined, { maxAgeMs: 5000, includeTimestamp: true, requireBidAsk: true });
assert.equal(bidAskCalls, 1, "requireBidAsk must bypass price-only seeded ticker");
assert.equal(zecQuote.bid, 820.4);
assert.equal(zecQuote.ask, 820.6);
const zecCached = await bidAskCache.getTicker("ZEC_USDT", undefined, { maxAgeMs: 5000, requireBidAsk: true });
assert.equal(bidAskCalls, 1, "Subsequent requireBidAsk within maxAgeMs should hit valid bid/ask cache");
assert.equal(zecCached.bid, 820.4);
const okxQuote = await bidAskCache.getTicker("OKX_USDT", undefined, { requireBidAsk: true });
assert.deepEqual([okxQuote.bid, okxQuote.ask], [99.9, 100.1]);
const gateQuote = await bidAskCache.getTicker("GATE_USDT", undefined, { requireBidAsk: true });
assert.deepEqual([gateQuote.bid, gateQuote.ask], [199.8, 200.2]);

// Verify Binance, OKX, and Gate getFuturesTicker all expose bid/ask in REST mode
const { BinanceClient } = await import("../../src/services/binanceClient");
const binance = new BinanceClient("key", "secret", true);
(binance as any).useWebSocket = false;
(binance as any).publicFetch = async (path: string) => {
	if (path === "/fapi/v1/premiumIndex") return { markPrice: "820.5", indexPrice: "820.4", lastFundingRate: "0.0001" };
	if (path === "/fapi/v1/ticker/24hr") return { lastPrice: "820.5", highPrice: "830", lowPrice: "810", volume: "100", quoteVolume: "82000", priceChangePercent: "1.5" };
	if (path === "/fapi/v1/ticker/bookTicker") return { bidPrice: "820.40", askPrice: "820.60" };
	throw new Error("unexpected " + path);
};
const binanceTicker = await binance.getFuturesTicker("ZEC_USDT");
assert.deepEqual([binanceTicker.bid, binanceTicker.ask], ["820.40", "820.60"]);

const { OkxClient } = await import("../../src/services/okxClient");
const okx = new OkxClient("key", "secret", "pass", true);
(okx as any).useWebSocket = false;
(okx as any).assertContractExists = async () => {};
(okx as any).request = async (_m: string, path: string) => {
	if (path === "/api/v5/market/ticker") return [{ last: "100", open24h: "99", high24h: "102", low24h: "98", vol24h: "10", volCcy24h: "10", bidPx: "99.95", askPx: "100.05" }];
	if (path === "/api/v5/public/mark-price") return [{ markPx: "100" }];
	throw new Error("unexpected " + path);
};
const okxTicker = await okx.getFuturesTicker("BTC_USDT");
assert.deepEqual([okxTicker.bid, okxTicker.ask], ["99.95", "100.05"]);

const { GateClient } = await import("../../src/services/gateClient");
const gate = new GateClient("key", "secret", true);
(gate as any).request = async () => [{ contract: "BTC_USDT", last: "100", mark_price: "100", index_price: "100", highest_bid: "99.9", lowest_ask: "100.1" }];
const gateTicker = await gate.getFuturesTicker("BTC_USDT");
assert.deepEqual([gateTicker.bid, gateTicker.ask], ["99.9", "100.1"]);

console.log("PASS discovery cache", JSON.stringify(costs));
