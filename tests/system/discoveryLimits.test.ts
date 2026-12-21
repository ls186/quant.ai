import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import {
	binancePublicGroup,
	ExchangeRateLimiter,
	publicWeight,
	WeightWindow,
	retryAt,
} from "../../src/services/exchangeRateLimiter";
const w = new WeightWindow(50);
assert.equal(w.reserve(1, publicWeight("/fapi/v1/ticker/24hr")), 0);
assert.equal(w.reserve(2, publicWeight("/fapi/v1/klines", { limit: 1500 })), 0);
assert.equal(w.reserve(3, 1), 59998);
assert.equal(w.reserve(60001, 40), 0);
assert.throws(() => w.reserve(2, 0));
assert.deepEqual(
	[50, 100, 500, 1000].map((limit) => publicWeight("/depth", { limit })),
	[2, 5, 10, 20],
);
assert.equal(retryAt(new Headers({ "retry-after": "30" }), 1), 30001);
assert.equal(
	retryAt(new Headers({ "retry-after": "Sat, 01 Jan 2000 00:00:00 GMT" }), 1),
	946684800000,
);
assert.equal(
	retryAt(new Headers({ "x-gate-ratelimit-reset-timestamp": "1700000000" }), 1),
	1700000000000,
);
const limiter = new ExchangeRateLimiter();
limiter.noteRateLimit("binance", "ticker", "HTTP 418");
assert(limiter.isCoolingDown("binance", "candles"));
assert(!limiter.isCoolingDown("binance", "trading"));
assert(!limiter.isCoolingDown("okx", "ticker"));
await limiter.acquire("gate", "orderbook");
await limiter.acquire("binance", "account");

const { withQuoteDeadline } = await import("../../src/marketDiscovery/cost");
await assert.rejects(
	withQuoteDeadline(Date.now() - 10, () =>
		limiter.acquire("gate", "orderbook"),
	),
	/quote_budget_expired/,
);
await assert.rejects(
	withQuoteDeadline(Date.now() + 1500, () =>
		limiter.acquire("binance", "orderbook"),
	),
	/quote_budget_expired/,
);

assert.equal(binancePublicGroup("/fapi/v1/fundingInfo"), "funding");
assert.equal(binancePublicGroup("/fapi/v1/fundingRate"), "funding");
assert.equal(binancePublicGroup("/fapi/v1/klines"), "candles");
console.log("PASS discovery public request limits");
