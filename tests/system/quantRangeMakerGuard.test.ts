import assert from "node:assert/strict";
import { DEFAULT_QUANT_CONFIG, type QuantConfig, type QuantSignal } from "../../src/quant/strategies";
import { QuantEntryBlockedError, isLiquidityRejection } from "../../src/quant/entryGuard";
import { quantEntryPlan } from "../../src/quant/entryPlan";
import { assertRangeMakerSignal, assertRangeMakerQuote, type RangeMakerQuote } from "../../src/quant/rangeMakerGuard";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { bindExecutionOwner } from "../../src/quant/environment";
import { captureQuantEntryEstimate, refreshQuantEntryEstimate } from "../../src/quant/entryEstimate";
import { prepareQuantOrder, submitQuantOrder } from "../../src/quant/orderJournal";
import { checkOrderBeforeSend, OrderNotSubmittedError } from "../../src/services/orderSubmissionError";
import { withRuntimeConfigSnapshot } from "../../src/utils/runtimeConfig";
import { riskConfigRevision } from "../../src/quant/riskConfigRevision";
import { quantExecutionContext, validateQuantExecution } from "../../src/quant/executionContext";

const now = 1_800_000_000_000;
const config: QuantConfig = { ...DEFAULT_QUANT_CONFIG, mode: "multi", execution: "testnet" };
const signal = { symbol: "ETH", strategy: "range_reversion", entryCostMode: "maker",
  side: "long", entry: 100, stopPct: 0.012, targetPct: 0.021, maxPriceRisk: 0.015,
  barClose: now - 30_000, expiresAt: now + 870_000, ruleProfile: "standard", version: 2, maxHoldingHours: 2 } as QuantSignal;
const quote: RangeMakerQuote = { reference: 100, requestedAt: now - 100, exchangeTimestamp: now - 50,
  limit: 99.95, priceTick: 0.01, offsetBps: 5 };
for (const reason of ["depth","spread","price_gap"]) assert.ok(isLiquidityRejection("scanner_execution_"+reason));
assert.equal(isLiquidityRejection("scanner_execution_data_invalid"),false);
assert.equal(isLiquidityRejection("scanner_execution_ready"),false);
const lowEdge = { ...signal, stopPct: 0.006, targetPct: 0.0104 };
// Supply the isolated policy store and contract catalogue used at dispatch.
Object.assign(process.env, { EXCHANGE: "binance", BINANCE_USE_TESTNET: "true", TRADING_SYMBOLS: "BTC,ETH" });
const { quantDb } = await import("../../src/quant/storage");
await quantDb.execute("CREATE TABLE IF NOT EXISTS system_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT)");
const { BinanceClient } = await import("../../src/services/binanceClient");
BinanceClient.prototype.getAllContracts = async () => ["BTC","ETH"].map(s => ({
  name: s+"_USDT", status:"TRADING", contractType:"PERPETUAL", quoteAsset:"USDT", marginAsset:"USDT",
})) as any;
const enabled = process.env.QUANT_RANGE_GTX_COST_GUARD;
const code = (why: string) => (error: unknown) =>
  error instanceof QuantEntryBlockedError && (error.evidence as { guardReason?: string })?.guardReason === why;
const clock = Date.now;
try {
  delete process.env.QUANT_RANGE_GTX_COST_GUARD;
  const originalRevision = riskConfigRevision();
  assert(quantEntryPlan(lowEdge, config, 100).rewardRisk >= config.minRewardRisk);
  assertRangeMakerSignal(lowEdge, config, now);
  assertRangeMakerQuote(lowEdge, config, quote, now + 60_000);
  process.env.QUANT_RANGE_GTX_COST_GUARD = "true";
  assert.notEqual(riskConfigRevision(), originalRevision);
  assertRangeMakerSignal(signal, config, now);
  assertRangeMakerQuote(signal, config, quote, now);
  assert.throws(() => assertRangeMakerSignal(lowEdge, config, now), code("cost_buffer"));
  assert.throws(() => assertRangeMakerSignal(signal, config, now + 30_000), code("signal_age"));
  assert.throws(() => assertRangeMakerSignal(signal, config, signal.barClose - 1), code("signal_age"));
  assert.throws(() => assertRangeMakerSignal({ ...signal, expiresAt: now }, config, now), code("signal_age"));
  assert.throws(() => assertRangeMakerQuote(signal, config, { ...quote, reference: 99.95 }, now), code("would_cross"));
  assert.throws(() => assertRangeMakerQuote(signal, config, { ...quote, reference: 99.94, limit: 99.89 }, now), code("would_cross"));
  assert.throws(() => assertRangeMakerQuote(signal, config, { ...quote, limit: 99.96 }, now), code("limit_changed"));
  for (const change of [{ requestedAt: now - 5000 }, { requestedAt: now + 1 },
    { exchangeTimestamp: now - 5000 }, { exchangeTimestamp: null }, { exchangeTimestamp: now + 6000 }]) {
    assert.throws(() => assertRangeMakerQuote(signal, config, { ...quote, ...change }, now), code("quote_age"));
  }
  assert.throws(() => assertRangeMakerQuote({ ...signal, barClose: now - 100 }, config,
    { ...quote, exchangeTimestamp: now - 101 }, now), code("quote_age"));
  const short = { ...signal, side: "short" as const };
  assertRangeMakerQuote(short, config, { ...quote, limit: 100.05 }, now);
  assert.throws(() => assertRangeMakerQuote(short, config, { ...quote, limit: 100.06, reference: 100.05 }, now), code("would_cross"));
  // A regular quote may pass the original admission test but lose its cost buffer.
  assert(quantEntryPlan(signal, config, 100.12).rewardRisk >= config.minRewardRisk);
  assert.throws(() => assertRangeMakerQuote(signal, config, { ...quote, reference: 100.12 }, now), code("cost_buffer"));
  for (const s of [{ ...lowEdge, validation: "testnet_cadence" as const },
    { ...lowEdge, strategy: "trend_pullback" as const }, { ...lowEdge, entryCostMode: undefined }])
    assertRangeMakerQuote(s, config, quote, now + 300_000);
  assertRangeMakerQuote(lowEdge, { ...config, timeframe: "5m" }, quote, now + 300_000);
  assertRangeMakerQuote(lowEdge, { ...config, execution: "paper" }, quote, now + 300_000);
  Date.now = () => now;
  const preparation = captureQuantEntryEstimate({
    signal, config, reference: 100, referenceSource: "orderbook", receivedAt: now - 200,
    priceTick: 0.01, execution: { price: 99.95, tif: "gtx", executionType: "passive_maker", makerOffsetBps: 5, ttlMs: 180_000 },
  });
  await quantExecutionContext.run({ signal, config, entryPreparationEstimate: preparation }, async () => {
    const check = (ask: number, exchangeTimestamp: number) => validateQuantExecution("ETH", "long", {
      getContractInfo: async () => ({ quantoMultiplier: 1, orderSizeMin: 1, orderSizeMax: 10000, lotSize: 1, priceTick: 0.01 }),
      getOrderBook: async () => ({ bids: [{ p: ask - 0.01, s: 200000 }], asks: [{ p: ask, s: 200000 }], exchangeTimestamp }),
    }, { type: "limit", quantity: 1, multiplier: 1, price: 99.95, tif: "gtx" });
    await assert.rejects(check(99.95, now), code("would_cross"));
    await assert.rejects(check(100, now - 5000), code("quote_age"));
    await check(100, now - 100);
    const refreshed = quantExecutionContext.getStore()!.entryPreparationEstimate!;
    assert.equal(refreshed.reference.exchangeTimestamp, now - 100);
    assert.equal(refreshed.order.price, preparation.order.price);
  });
  for (const scenario of ["fresh", "delayed", "crossed", "missing", "expired"] as const) {
    const db = createClient({ url: ":memory:" });
    try {
      let time = now, sends = 0;
      Date.now = () => time;
      await db.executeMultiple(CREATE_TABLES_SQL);
      await bindExecutionOwner(db);
      const snapshot = await withRuntimeConfigSnapshot(async () => true, db);
      const admitted = scenario === "expired" ? { ...signal, barClose: now - 59_980 } : signal;
      const estimate = captureQuantEntryEstimate({
        signal: admitted, config, reference: 100, referenceSource: "orderbook", receivedAt: now,
        priceTick: 0.01, runtimeConfigDigest: snapshot.digest,
        execution: { price: 99.95, tif: "gtx", executionType: "passive_maker", makerOffsetBps: 5, ttlMs: 180_000 },
      });
      const refreshed = refreshQuantEntryEstimate(estimate, admitted, config, scenario === "crossed" ? 99.95 : 100,
        now, 0.01, undefined, now);
      const id = await prepareQuantOrder(db, {
        execution: "testnet", action: "open", symbol: "ETH",
        request: { contract: "ETH_USDT", size: 1, price: 99.95, tif: "gtx" },
        context: { signal: admitted, config, intentNote: "offline", entryEstimate: scenario === "missing" ? undefined : refreshed },
      });
      const submit = () => submitQuantOrder(db, { getOpenConditionalOrders: async () => [], placeOrder: async request => {
        await checkOrderBeforeSend(request.beforeSend);
        sends++;
        return { id: "fixture" };
      } }, id, undefined, () => { time += scenario === "delayed" ? 5000 : 20; });
      if (scenario === "fresh") await submit();
      else await assert.rejects(submit, OrderNotSubmittedError);
      assert.equal((await db.execute("SELECT status FROM quant_order_intents")).rows[0].status,
        scenario === "fresh" ? "acknowledged" : "aborted");
      await assert.rejects(submit, /禁止重发/);
      assert.equal(sends, scenario === "fresh" ? 1 : 0);
    } finally {
      Date.now = clock;
      db.close();
    }
  }
  console.log("PASS opt-in range GTX cost, stale quote, crossing, expiry and scope checks");
} finally {
  Date.now = clock;
  if (enabled === undefined) delete process.env.QUANT_RANGE_GTX_COST_GUARD;
  else process.env.QUANT_RANGE_GTX_COST_GUARD = enabled;
}
