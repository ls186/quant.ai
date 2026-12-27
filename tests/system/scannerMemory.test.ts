// node --expose-gc --import tsx tests/system/scannerMemory.test.ts
import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
Object.assign(process.env, {
  EXCHANGE: "binance", BINANCE_USE_TESTNET: "true", SCANNER_MARKET_DATA_SOURCE: "execution",
  MARKET_CACHE_MAX_ENTRIES: "32", MARKET_CACHE_MIN_FETCH_INTERVAL_MS: "0",
});
const { sharedMarketDataCache, SharedMarketDataCache } = await import("../../src/services/SharedMarketDataCache");
const { scannerMarketDataCache } = await import("../../src/services/scannerMarketDataCache");
const { MarketDataAggregator } = await import("../../src/scanner/dataAcquisition/marketDataAggregator");
const { BlockedDecisionDedupe } = await import("../../src/scanner/signals/blockedDecisionDedupe");
const { SignalAggregator, getBlockedDecisionDedupeStats } = await import("../../src/scanner/signals/signalAggregator");
const { createClient } = await import("@libsql/client");
const db = createClient({ url: process.env.DATABASE_URL! });
await db.execute("CREATE TABLE agent_decisions(timestamp,iteration,market_analysis,decision,actions_taken,account_value,positions_count)");

const minute = 60_000;
const start = Date.UTC(2026, 0, 1);
let now = start;
const realNow = Date.now;
Date.now = () => now;
const aggregator = new MarketDataAggregator({ fetchOpenInterestIfMissing: false });
const signals = Object.create(SignalAggregator.prototype);
function direction(direction: string, rsi: number) {
  return signals.getAggregatedDirection({
    symbol: "SIM_USDT", timestamp: now, marketData: { price: 100 },
    filterResults: [
      { filterId: "orderbook_imbalance", metadata: { direction }, score: 90 },
      { filterId: "rsi_extreme", metadata: { rsi, rsiBuyZone: 25, rsiSellZone: 75 } },
    ],
  });
}
const dedupe = new BlockedDecisionDedupe();
const caches = [sharedMarketDataCache, scannerMarketDataCache];
const heap: number[] = [];
try {
  for (const [side, edge, blocked] of [["long", 75, 76], ["short", 25, 24]] as const) {
    assert.equal(direction(side, edge), side);
    assert.equal(direction(side, blocked), undefined);
    assert.equal(direction(side, blocked), undefined);
  }
  assert.equal(getBlockedDecisionDedupeStats().entries, 2);
  assert.equal(direction("long", 76.01), undefined);
  assert.equal(getBlockedDecisionDedupeStats().entries, 3);
  assert.equal(dedupe.accept("same", now), true);
  assert.equal(dedupe.accept("same", now + 5 * minute - 1), false);
  assert.equal(dedupe.accept("same", now + 5 * minute), true);
  now += 5 * minute;
  assert.equal(direction("long", 76), undefined);
  assert.equal(getBlockedDecisionDedupeStats().entries, 1);
  // Recording is asynchronous. Poll the isolated database until writes settle.
  for (let i = 0; i < 100; i++) {
    if ((await db.execute("SELECT count(*) AS n FROM agent_decisions")).rows[0].n === 4) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal((await db.execute("SELECT count(*) AS n FROM agent_decisions")).rows[0].n, 4);

  let release!: (value: any[]) => void;
  let calls = 0;
  const client = {
    getFuturesCandles: async (symbol: string, tf: string) => {
      if (symbol === "WAIT") {
        calls++;
        return new Promise<any[]>(resolve => { release = resolve; });
      }
      return [{ t: (start - 3600000) / 1000, symbol, tf }];
    },
  };
  const small = new SharedMarketDataCache({ maxEntries: 2, minFetchIntervalMs: 0, clientFactory: () => client });
  const pending = small.getCandles("WAIT", "1m", 1);
  for (let i = 0; i < 64; i++) await small.getCandles(String(i), "1m", 1);
  assert.equal(small.getStats().candles.inflight, 1);
  const joined = small.getCandles("WAIT", "1m", 1);
  release([{ t: (now - minute) / 1000 }]);
  assert.deepEqual(await joined, await pending);
  assert.equal(calls, 1);
  assert.equal(small.getResourceStats().candleKeys, 2);
  for (const tf of ["1m", "15m"]) await small.getCandles("SIM", tf, 1);
  for (const tf of ["1m", "15m"]) assert.equal(small.getCachedCandles("SIM", tf, 1)?.[0].tf, tf);
  await small.getCandlesThrough("SIM", "1m", 1, start);
  assert.equal(small.getCachedCandlesThrough("SIM", "1m", 1, start - minute), undefined);
  assert.ok(small.getCachedCandlesThrough("SIM", "1m", 1, start));
  now += 2000;
  assert.equal(small.getCachedCandlesThrough("SIM", "1m", 1, start), undefined);
  assert.equal(small.getResourceStats().candleKeys, 0);

  let finishTicker!: (row: { last: number }) => void;
  let tickerCalls = 0;
  const tickerClient = {
    getFuturesTicker() {
      tickerCalls++;
      return new Promise<{ last: number }>(resolve => { finishTicker = resolve; });
    },
  };
  const reading = small.getTicker("WAIT", tickerClient);
  small.seedTicker("fresh", 123);
  small.seedTicker("older", 456, undefined, now - 119999);
  now++;
  small.seedTicker("new", 789);
  assert.equal(small.peekTicker("fresh")?.price, 123);
  assert.equal(small.peekTicker("older"), undefined);
  assert.equal(small.getResourceStats().expiredTickers, 1);
  assert.equal(small.getResourceStats().tickerReads, 1);
  const secondReading = small.getTicker("WAIT", tickerClient);
  finishTicker({ last: 123 });
  assert.deepEqual(await reading, await secondReading);
  assert.equal(tickerCalls, 1);
  assert.equal(small.getResourceStats().tickerReads, 0);
  small.updateRuntimeConfig({ ttlMs: 10000 });
  now += 10000;
  small.getCachedCandles("missing", "1m", 1);
  assert.equal(small.getResourceStats().tickerKeys, 0);

  const base = now;
  const active = aggregator["getSeries"]("ACTIVE");
  const price = (m: number) => 100 + (m % 101);
  // Synthetic one-minute fills compare the projection against raw input prices.
  let trades = 0, pnl = 0, referencePnl = 0;
  for (let m = 0; m <= 72 * 60; m++) {
    now = base + m * minute;
    active.updateFromTick(price(m), undefined, now);
    for (const period of [1, 3, 5, 15, 60, 1440]) {
      const value = active.getWindowPriceChange(period);
      const expected = m < period ? undefined : ((price(m) - price(m - period)) / price(m - period)) * 100;
      assert.equal(value, expected);
    }
    if (m) {
      const side = price(m) > price(m - 1) ? "long" : "short";
      const projected = direction(active.getWindowPriceChange(1)! > 0 ? "long" : "short", 50);
      assert.equal(projected, side);
      const change = price(m + 1) - price(m);
      pnl += projected === "long" ? change : -change;
      referencePnl += side === "long" ? change : -change;
      assert.equal(pnl, referencePnl);
      trades++;
    }
    for (let i = 0; i < 64; i++) {
      const symbol = `S${m}_${i}_USDT`;
      assert.ok(dedupe.accept(symbol + "|rsi|" + (m / 100).toFixed(2), now));
      if (i < 16) {
        aggregator["getSeries"](symbol).updateFromSnapshot(100, 1, now);
        aggregator["hl20Cache"].set(symbol, { ts: now, high20: 101, low20: 99 });
      }
      caches.forEach((cache, index) => cache.seedTicker(symbol, 100 + index));
    }
    aggregator["cleanupExpiredData"](now);
    if (m % 60 === 0) {
      const stats = aggregator.getResourceStats();
      assert.equal(stats.seriesKeys, Math.min(m + 1, 1441) * 16 + 1);
      assert.equal(stats.seriesPoints, Math.min(m + 1, 1441) * 17);
      assert.equal(stats.hl20Keys, Math.min(m + 1, 2) * 16);
      assert.ok(dedupe.getStats().entries <= 321);
      for (const [index, cache] of caches.entries()) {
        assert.equal(cache.peekTicker(`S${m}_63_USDT`)?.price, 100 + index);
        assert.equal(cache.getResourceStats().tickerKeys, 32);
        for (let i = 0; i < 40; i++) await cache.getCandles(String(i), "1m", 1, client);
        assert.equal(cache.getResourceStats().candleKeys, 32);
      }
      if (global.gc && m >= 36 * 60 && m % 360 === 0) {
        global.gc();
        heap.push(process.memoryUsage().heapUsed);
      }
    }
  }
  assert.equal(heap.length, 7, "Run scannerMemory with --expose-gc");
  assert.ok(Math.max(...heap) - Math.min(...heap) < 8 * 1024 * 1024, JSON.stringify(heap));
  now += 1440 * minute + 1;
  aggregator["cleanupExpiredData"](now);
  assert.equal(aggregator.getResourceStats().seriesKeys, 0);
  assert.equal(aggregator.getResourceStats().hl20Keys, 0);
  for (const cache of caches) {
    cache.getCachedCandles("missing", "1m", 1);
    assert.equal(cache.getResourceStats().tickerKeys, 0);
    assert.equal(cache.getResourceStats().candleKeys, 0);
  }
  console.log("PASS scanner memory", { trades, pnl, referencePnl, heap, stats: caches.map(c => c.getResourceStats()) });
} finally {
  Date.now = realNow;
  aggregator.dispose();
  db.close();
}
