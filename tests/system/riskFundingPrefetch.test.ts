import "./helpers/safetyPreload.mjs";
import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";

const { CREATE_TABLES_SQL } = await import("../../src/database/schema");
const { initQuantStorage, quantDb: db } = await import("../../src/quant/storage");
const { createExchangeClient } = await import("../../src/services/exchangeClient");
const { discoveryReader } = await import("../../src/marketDiscovery/compatibility");
const { __riskCoordinatorReplay: replay, buildFundingPrefetchSymbols, getLatestFundingRate } =
  await import("../../src/scheduler/riskCoordinator");

const { ExchangeRateLimiter } = await import("../../src/services/exchangeRateLimiter");
for (const [venue, capacity] of [["binance", 7], ["okx", 3], ["gate", 6]] as const) {
  const limiter = new ExchangeRateLimiter();
  assert.equal(limiter.fundingPrefetchCapacity(venue), capacity);
  assert.equal(limiter.fundingPrefetchCapacity(venue), capacity, "checking headroom does not debit tokens");
  const queued = limiter.acquire(venue, "funding");
  assert.equal(limiter.fundingPrefetchCapacity(venue), 0, "yield to an existing reader");
  await queued;
  assert.equal(limiter.fundingPrefetchCapacity(venue), capacity - 1);
}
const busy = new ExchangeRateLimiter();
await busy.acquire("binance", "candles", 899);
assert.equal(busy.fundingPrefetchCapacity("binance"), 1, "honor shared public weight");
await busy.acquire("binance", "funding");
assert.equal(busy.fundingPrefetchCapacity("binance"), 0);
assert.ok(busy.fundingPrefetchCapacity("okx") > 0);
const { RiskFundingPrefetch } = await import("../../src/scheduler/riskFundingPrefetch");
const { quantEnvironment } = await import("../../src/quant/environment");
const { temporarilyUnavailable } = await import("../../src/system/instrumentAvailability");
const { setFundingRateCache } = await import("../../src/services/cacheTools");
const { RestRateLimitFuseStore } = await import("../../src/services/restRateLimitFuse");
const { exchangeRateLimiter } = await import("../../src/services/exchangeRateLimiter");
const fuses = new RestRateLimitFuseStore();
fuses.openFuseSync({ exchange: "gate", endpointGroup: "funding", retryAt: Date.now() + 60000,
  reason: "HTTP 429", now: Date.now() });
assert.equal(new ExchangeRateLimiter(fuses).fundingPrefetchCapacity("gate"), 0);
const scope = quantEnvironment().id;
const noop = async () => {};
async function until(done: () => boolean) {
  const deadline = Date.now() + 4000;
  while (!done()) {
    assert.ok(Date.now() < deadline, "timed out waiting for an offline funding read");
    await turn();
  }
  await turn();
}
await db.executeMultiple(CREATE_TABLES_SQL);
await initQuantStorage(db);
const read = discoveryReader.read;
const pool = Array.from({ length: 40 }, (_, i) => `PREF${i}_USDT`);
Object.assign(discoveryReader, { read: () => ({ symbols: pool }) });
const tick = () => replay.cycle(["risk-coordinator"]);
let release!: () => void;
const slow = new Promise<void>(resolve => { release = resolve; });
const calls: string[] = [];
const client = createExchangeClient();
let writes = 0;
const write = async () => { writes++; throw Error("unexpected order"); };
Object.assign(client, {
  getFuturesAccount: async () => ({ total: 500, available: 500, unrealisedPnl: 0 }),
  getPositions: async () => [],
  getOpenOrders: async () => [],
  getOpenConditionalOrders: async () => [],
  placeOrder: write, cancelOrder: write,
  getFundingRate: async (contract: string) => {
    calls.push(contract);
    await slow;
    return { r: "0.0001" };
  },
});
process.env.RISK_FUNDING_SYMBOL_LIMIT = "40";
process.env.RISK_FUNDING_FETCH_CONCURRENCY = "3";
replay.start();
try {
  let finished = false;
  const first = tick().then(() => { finished = true; });
  try {
    await until(() => calls.length > 0);
    assert.ok(finished, "a slow candidate must not block the risk coordinator");
    await tick();
    assert.deepEqual(calls, pool.slice(0, 3), "one bounded batch, no backlog across ticks");
  } finally {
    replay.stop();
    release();
    await first;
    await turn();
  }
  assert.equal(getLatestFundingRate("PREF0"), null, "stopped coordinator cannot publish late results");
  assert.equal(writes, 0);
  process.env.RISK_FUNDING_SYMBOL_LIMIT = "1";
  assert.deepEqual(await buildFundingPrefetchSymbols([
    { contract: "BTC_USDT" }, { symbol: "ETHUSDT" }, { symbol: "btc" },
  ]), ["BTC", "ETH"], "a candidate limit must never truncate held contracts");

  const funding = new RiskFundingPrefetch();
  const held = ["HELD", "ZERO", "MISSING", "BAD", "GONE"].map(symbol => ({ symbol }));
  let active = 0, peak = 0, checked = 0;
  const seen: string[] = [];
  process.env.RISK_FUNDING_FETCH_CONCURRENCY = "2";
  const positions = { async getFundingRate(contract: string) {
    seen.push(contract);
    peak = Math.max(peak, ++active);
    await turn();
    active--;
    if (contract === "GONE_USDT") throw Error("CONTRACT_NOT_FOUND");
    if (contract === "BAD_USDT") throw Error("HTTP 429");
    if (contract === "MISSING_USDT") return { r: "" };
    if (contract === "ZERO_USDT") return { funding_rate: "0" };
    return { rate: "-0.0002" };
  }};
  await funding.run(positions, scope, [...held, { contract: "ZERO_USDT" }], async () => {
    assert.equal(active, 0);
    assert.equal(getLatestFundingRate("HELD"), -0.0002);
    assert.equal(getLatestFundingRate("ZERO"), 0);
    assert.equal(getLatestFundingRate("MISSING"), null);
    assert.equal(temporarilyUnavailable("BAD"), false);
    assert.equal(temporarilyUnavailable("GONE"), true);
    checked++;
  });
  assert.equal(checked, 1);
  assert.equal(peak, 2);
  assert.deepEqual(seen, held.map(row => row.symbol + "_USDT"));
  await funding.run(positions, scope, held.slice(0, 2), noop);
  assert.equal(seen.length, held.length, "fresh zero and negative observations remain cache hits");
  await turn();

  process.env.RISK_FUNDING_SYMBOL_LIMIT = "40";
  process.env.RISK_FUNDING_FETCH_CONCURRENCY = "20";
  const fetched: string[] = [];
  const candidates = { async getFundingRate(contract: string) {
    fetched.push(contract);
    if (contract === pool[0]) throw Error("network timeout");
    return { r: "0.0001" };
  }};
  setFundingRateCache("PREF1", 0);
  for (let i = 1; i <= 13; i++) {
    let monitored = false;
    await funding.run(candidates, scope, [], async () => { monitored = true; });
    assert.equal(monitored, true);
    await until(() => fetched.length >= i * 3);
    assert.equal(fetched.length, i * 3, "at most three optional requests per risk window");
  }
  assert.deepEqual(fetched, pool.filter(s => s !== pool[1]), "rotate past errors and cached symbols");
  assert.equal(getLatestFundingRate("PREF0"), null);
  assert.equal(getLatestFundingRate("PREF1"), 0);
  assert.equal(getLatestFundingRate("PREF39"), 0.0001);

  const capacity = exchangeRateLimiter.fundingPrefetchCapacity;
  try {
    let consulted = false;
    exchangeRateLimiter.fundingPrefetchCapacity = () => { consulted = true; return 0; };
    const paused = new RiskFundingPrefetch();
    let offered = 0;
    await paused.run({ getFundingRate: async () => { offered++; return { r: "0.5" }; } },
      scope, [{ symbol: "LIVE" }], noop);
    await until(() => consulted);
    assert.equal(getLatestFundingRate("LIVE"), 0.5);
    assert.equal(offered, 1, "only held positions may read without spare capacity");
    paused.stop();
  } finally {
    exchangeRateLimiter.fundingPrefetchCapacity = capacity;
  }

  process.env.RISK_FUNDING_SYMBOL_LIMIT = "1";
  for (const scenario of ["promotion", "newer", "stop", "scope", "lateError"]) {
    const symbol = scenario.toUpperCase();
    pool[0] = symbol + "_USDT";
    const worker = new RiskFundingPrefetch();
    let finish: (() => void) | undefined;
    const pending = { async getFundingRate() {
      await new Promise<void>(resolve => { finish = resolve; });
      if (scenario === "lateError") throw Error("CONTRACT_NOT_FOUND");
      return { r: "0.01" };
    }};
    await worker.run(pending, scope, [], noop);
    await until(() => Boolean(finish));
    const oldExchange = process.env.EXCHANGE;
    try {
      if (scenario === "promotion") {
        await worker.run({ getFundingRate: async () => ({ r: "0.02" }) }, scope, [{ symbol }],
          async () => assert.equal(getLatestFundingRate(symbol), 0.02));
      } else if (scenario === "newer") setFundingRateCache(symbol, 0.02);
      else if (scenario === "scope") process.env.EXCHANGE = "gate";
      else worker.stop();
      finish!();
      await turn();
    } finally {
      process.env.EXCHANGE = oldExchange;
      worker.stop();
    }
    assert.equal(getLatestFundingRate(symbol), ["promotion", "newer"].includes(scenario) ? 0.02 : null);
    assert.equal(temporarilyUnavailable(symbol), false);
  }
} finally {
  discoveryReader.read = read;
  db.close();
}
console.log("PASS risk funding prefetch");
