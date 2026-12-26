import "./helpers/safetyPreload.mjs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { bindRuntimeOwner } from "../../src/quant/environment";
import assert from "node:assert/strict";
import { GateClient } from "../../src/services/gateClient";
import { OkxClient } from "../../src/services/okxClient";
import { PositionSnapshotInvalidatedError } from "../../src/services/exchangeReadFailure";
import { assertCryptoCrossEngineRiskBudget } from "../../src/services/cryptoOrderGateway";
import { placeLlmRestingLimitOrder } from "../../src/services/restingLimitOrderService";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { quantDb as db, initQuantStorage } from "../../src/quant/storage";
import { setRuntimeConfigOverrides } from "../../src/utils/runtimeConfig";

type Venue = "gate" | "okx";
// Entry policy also reads the process-wide quantDb. Each child gets a fresh
// DATABASE_URL from safetyPreload, including when launched by the gateway test.
const selected = process.argv[2];
if (!selected) {
  for (const venue of ["gate", "okx"]) {
    execFileSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), venue],
      { stdio: "inherit", windowsHide: true });
  }
  db.close();
  process.exit(0);
}
assert(selected === "gate" || selected === "okx");
const venues: Venue[] = [selected];
process.env.EXCHANGE = selected;
process.env.TRADING_ACCOUNT_ID = `offline-delivery-${selected}`;
const sol = {
  gate: [{ contract: "SOL_USDT", mode: "dual_long", quanto_multiplier: "1", size: "20", entry_price: "100", mark_price: "100", leverage: "2", margin: "1000" }],
  okx: [{ instId: "SOL-USDT-SWAP", posSide: "long", ctVal: "1", ctValCcy: "SOL", pos: "20", avgPx: "100", markPx: "100", lever: "2", imr: "1000" }],
};
function deferred() {
  let resolve!: (rows: unknown[]) => void;
  const promise = new Promise<unknown[]>(done => { resolve = done; });
  return { promise, resolve };
}
function adapter(venue: Venue, request: () => unknown) {
  const client = venue === "gate"
    ? new GateClient("offline", "offline", true)
    : new OkxClient("offline", "offline", "offline", true, false);
  return Object.assign(client, { request }) as any;
}

Object.assign(process.env, { TRADING_SYMBOLS: "ETH,SOL", SYMBOL_BLACKLIST: "" });
setRuntimeConfigOverrides({ CRYPTO_GLOBAL_MAX_GROSS_MARGIN_PCT: "0.90" });
await db.executeMultiple(CREATE_TABLES_SQL);
await bindRuntimeOwner(db);
await initQuantStorage(db);
const catalog = async () => ["ETH", "SOL"].map(base => ({
  name: base + "_USDT", symbol: base + "USDT", instId: base + "-USDT-SWAP", state: "live",
  status: "TRADING", quoteAsset: "USDT", marginAsset: "USDT", contractType: "PERPETUAL", network: "testnet",
}));
GateClient.prototype.getAllContracts = catalog;
OkxClient.prototype.getAllContracts = catalog;
const outcomes = [];
for (const venue of venues) {
  let reads = 0, sends = 0, invalidations = 0;
  const second = deferred();
  const exchange = adapter(venue, () => {
    reads++;
    return reads === 1 ? [] : reads === 2 ? second.promise : sol[venue];
  });
  const client: any = {
    getFuturesAccount: async () => ({ total: "1000", available: "900", unrealisedPnl: "0" }),
    getPositions: (retries: number, options: { forceRefresh: boolean }) => {
      assert.equal(options.forceRefresh, true);
      const result = exchange.getPositions(retries, options);
      if (reads === 2) {
        // Resolving queues parsing first. Invalidation runs after publication but before delivery.
        second.resolve([]);
        queueMicrotask(() => {
          assert.deepEqual(exchange.positionsCache?.data, []);
          exchange.invalidatePositionsCache();
          invalidations++;
        });
      }
      return result;
    },
    getContractInfo: async () => ({ quantoMultiplier: 1, lotSize: 0.01, orderSizeMin: 0.01,
      orderSizeMax: 1000, marketOrderSizeMax: 1000, priceTick: 0.01, minNotional: 5 }),
    getOrderBook: async () => ({ bids: [{ p: 99.99, s: 10000 }], asks: [{ p: 100, s: 10000 }] }),
    getOpenConditionalOrders: async () => [],
    setLeverage: async () => {},
    placeOrder: async (req: any) => {
      await req.beforeSend?.();
      sends++;
      return { ...req, id: venue + "-gtx", status: "open", filled: 0, left: req.size };
    },
  };
  const submit = () => placeLlmRestingLimitOrder({
    symbol: "ETH", side: "long", amountUsdt: 39.6, leverage: 2, riskProfile: "medium_term",
    timeHorizon: "medium_term", limitPrice: 99, stopLoss: 96, ttlMinutes: 20,
    bypassFeatureGate: true, allowExistingPositionAdd: true, intentNote: "offline-delivery",
  }, { db, client });
  const gtx = await submit();
  const recheck = await assertCryptoCrossEngineRiskBudget({
    db, client, symbol: "ETH", side: "long", channel: "resting_gtx", requiredMarginUsdt: 39.6, notionalUsdt: 79.2,
  });
  console.log(venue, JSON.stringify({
    reads, invalidations, sends, gtx: gtx.reasonCode ?? gtx.status, recheck: recheck.reasonCode, metrics: recheck.metrics,
  }));
  outcomes.push({ venue, reads, invalidations, sends, gtx, recheck });
  // A newer forced read can supersede an older one without a write. Only this
  // race is retryable on entry. Exercise the actual adapter's classification.
  const originalRead = client.getPositions;
  for (const persistent of [false, true]) {
    let attempts = 0, superseded = 0;
    const racing = adapter(venue, () => sol[venue]);
    client.getPositions = async (retries: number, options: { forceRefresh: boolean }) => {
      assert.equal(options.forceRefresh, true);
      attempts++;
      if (attempts === 1) return []; // Empty preflight, before the budget check.
      if (!persistent && attempts > 2) return racing.getPositions(retries, options);

      const stale = deferred();
      racing.request = () => stale.promise;
      const older = racing.getPositions(retries, options);
      racing.request = () => sol[venue];
      const newer = await racing.getPositions(0, { forceRefresh: true });
      assert.equal(newer[0].contract, "SOL_USDT");
      stale.resolve([]);
      try {
        return await older;
      } catch (error) {
        assert.ok(error instanceof PositionSnapshotInvalidatedError);
        assert.equal(error.causeKind, "read_superseded");
        superseded++;
        throw error;
      }
    };
    const result = await submit();
    assert.equal(result.success, false, venue);
    assert.equal(result.reasonCode, persistent ? "cross_engine_positions_read_failed" : "cross_engine_gross_margin_cap");
    assert.equal(attempts, persistent ? 4 : 3, venue);
    assert.equal(superseded, persistent ? 3 : 1, venue);
    assert.equal(sends, 0, venue);
    console.log(venue, { attempts, superseded, sends, reason: result.reasonCode });
  }
  client.getPositions = originalRead;
  if (sends === 0) {
    // A subsequent verified empty account must still reach the mock transport.
    exchange.request = async () => [];
    const control = await submit();
    assert.ok(control.success, JSON.stringify(control));
    assert.equal(control.marginUsdt, 39.6);
    assert.equal(sends, 1);
  }
}
for (const { venue, reads, invalidations, sends, gtx, recheck } of outcomes) {
  assert.equal(reads, 3, venue);
  assert.equal(invalidations, 1);
  assert.equal(sends, 0, venue);
  assert.equal(gtx.success, false);
  assert.equal(gtx.reasonCode, "cross_engine_positions_read_failed");
  assert.equal(recheck.reasonCode, "cross_engine_gross_margin_cap");
  assert.equal(recheck.metrics.existingCryptoMargin, 1000);
  assert.equal(recheck.metrics.equity, 1000);
  assert.equal(recheck.metrics.maxGrossMarginPct, 0.9);
  assert.equal(recheck.metrics.pendingRestingMargin, 0);
  assert.equal(recheck.metrics.projectedGrossMarginPct, (1000 + 39.6) / 1000);
}
db.close();

const realNow = Date.now;
try {
  let now = realNow();
  Date.now = () => now;
  for (const venue of venues) {
    for (const change of ["invalidate", "rollback", "expiry", "replace", "generation"]) {
      const disrupt = (client: any) => {
        const snapshot = client.positionsCache;
        assert.deepEqual(snapshot.data, []);
        switch (change) {
          case "invalidate": client.invalidatePositionsCache(); break;
          case "rollback": now -= 1; break;
          case "expiry": now += 1500; break;
          case "replace": client.positionsCache = { ...snapshot, data: [] }; break;
          case "generation": client[venue === "gate" ? "positionsRevision" : "positionsGeneration"]++; break;
        }
      };
      // First request (ordinary or forced) and the reader sharing it each owe a delivery check.
      for (const forceRefresh of [false, true]) {
        const reply = deferred();
        let requests = 0;
        const client = adapter(venue, () => ++requests === 1 ? reply.promise : sol[venue]);
        const first = client.getPositions(0, { forceRefresh });
        const follower = client.getPositions(0);
        reply.resolve([]);
        queueMicrotask(() => disrupt(client));
        await Promise.all([first, follower].map(result =>
          assert.rejects(result, PositionSnapshotInvalidatedError, venue + " " + change)));
        assert.equal(requests, 1);
        assert.equal((await client.getPositions())[0].contract, "SOL_USDT");
        assert.equal(requests, 2);
      }
      // An invalidation already queued when a cache hit is requested wins before delivery.
      let requests = 0;
      const client = adapter(venue, () => ++requests === 1 ? [] : sol[venue]);
      assert.deepEqual(await client.getPositions(), []);
      queueMicrotask(() => disrupt(client));
      await assert.rejects(client.getPositions(), PositionSnapshotInvalidatedError, venue + " cache " + change);
      assert.equal((await client.getPositions())[0].contract, "SOL_USDT");
      assert.equal(requests, 2);
    }

    for (const age of [-1, 0, 1499, 1500, 1501]) {
      const old = deferred();
      let requests = 0;
      const client = adapter(venue, () => [old.promise, [], sol[venue]][requests++]);
      const a = client.getPositions(0);
      const follower = client.getPositions(0);
      assert.deepEqual(await client.getPositions(0, { forceRefresh: true }), []);
      now += age;
      old.resolve(sol[venue]);
      if (age >= 0 && age < 1500) {
        assert.deepEqual(await Promise.all([a, follower]), [[], []]);
        assert.deepEqual(await client.getPositions(0), []);
        assert.equal(requests, 2);
      } else {
        await Promise.all([a, follower].map(result => assert.rejects(result, PositionSnapshotInvalidatedError)));
        assert.equal((await client.getPositions(0))[0].contract, "SOL_USDT");
        assert.equal(requests, 3);
      }
    }

    // A newer refresh starts between publication and delivery at the same clock tick.
    const first = deferred(), next = deferred();
    let requests = 0;
    const client = adapter(venue, () => [first.promise, next.promise][requests++]);
    const a = client.getPositions(0, { forceRefresh: true });
    let b!: Promise<any[]>;
    first.resolve([]);
    queueMicrotask(() => { b = client.getPositions(0, { forceRefresh: true }); });
    await assert.rejects(a, PositionSnapshotInvalidatedError);
    const follower = client.getPositions(0);
    next.resolve(sol[venue]);
    assert.equal((await b)[0].contract, "SOL_USDT");
    assert.equal((await follower)[0].contract, "SOL_USDT");
    assert.equal(requests, 2);
  }
} finally {
  Date.now = realNow;
}
console.log("PASS", selected, "position delivery and GTX race");
