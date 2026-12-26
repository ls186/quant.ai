import "./helpers/offlineTrading.mjs";
import "./helpers/verifiedBinance";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { seedConfiguredAccountHistory } from "../../src/database/accountHistorySeed";
import { quantDb, initQuantStorage } from "../../src/quant/storage";
import { quantEnvironment } from "../../src/quant/environment";
import { GateClient } from "../../src/services/gateClient";
import { OkxClient } from "../../src/services/okxClient";
import { runTradingStartupCheck } from "../../src/utils/tradingStartupCheck";
import { assertConditionalRiskClear } from "../../src/services/conditionalRisk";
import { latchAccountHalt, getAccountHalt, clearAccountHaltAfterReconciliation } from "../../src/services/accountSafety";
import { initRestingLimitOrdersStorage, placeLlmRestingLimitOrder } from "../../src/services/restingLimitOrderService";

Object.assign(process.env, {
  TRADING_ACCOUNT_ID: "offline-conditional-risk",
  GATE_API_KEY: "offline-fixture", GATE_API_SECRET: "offline-fixture",
  BINANCE_USE_TESTNET: "true", GATE_USE_TESTNET: "true", OKX_USE_TESTNET: "true",
});
await quantDb.executeMultiple(CREATE_TABLES_SQL);
await initQuantStorage(quantDb);
Object.assign(process.env, { MIDTERM_4H_TREND_ENGINE_ENABLED: "true", TRADING_SYMBOLS: "BTC,ETH,SOL", SYMBOL_BLACKLIST: "" });
GateClient.prototype.getAllContracts = OkxClient.prototype.getAllContracts = async () => [{
  instId: "ETH-USDT-SWAP", name: "ETH_USDT", symbol: "ETHUSDT", status: "TRADING", state: "live",
  quoteAsset: "USDT", marginAsset: "USDT", contractType: "PERPETUAL", network: "testnet",
}] as any;
const root = mkdtempSync(join(tmpdir(), "conditional-risk-"));
const reasons = {
  stop: "conditional_without_position", entry: "conditional_without_position",
  error: "conditional_orders_unknown", invalid: "conditional_orders_invalid",
  sparse: "conditional_orders_invalid", missing: "conditional_orders_unsupported",
  late: null, retry: null, clean: null,
};
for (const venue of ["binance", "gate", "okx"]) {
  process.env.EXCHANGE = venue;
  const stop = venue === "binance" ? {
    algoId: "801", symbol: "ETHUSDT", side: "SELL", positionSide: "LONG", closePosition: true,
    algoType: "CONDITIONAL", orderType: "STOP_MARKET", triggerPrice: "96", algoStatus: "NEW",
    priceProtect: false, workingType: "MARK_PRICE", goodTillDate: 0,
  } : venue === "gate" ? {
    id: "801", order_type: "close-long-position", status: "open", create_time: Date.now() / 1000,
    initial: { contract: "ETH_USDT", size: 0, close: true, reduce_only: true, price: "0", tif: "ioc" },
    trigger: { rule: 2, price: "96", price_type: 1, strategy_type: 0, expiration: 3600 },
  } : {
    algoId: "801", instId: "ETH-USDT-SWAP", side: "sell", posSide: "long", closeFraction: "1",
    state: "live", ordType: "conditional", slOrdPx: "-1", slTriggerPxType: "mark", slTriggerPx: "96",
  };
  for (const locked of [false, true]) for (const [mode, reason] of Object.entries(reasons)) {
    if (locked && (mode === "late" || mode === "retry")) continue;
    const label = [venue, locked, mode].join("-");
    const db = createClient({ url: "file:" + join(root, label + ".db").replaceAll("\\", "/") });
    try {
      await db.executeMultiple(CREATE_TABLES_SQL);
      await initQuantStorage(db);
      await initRestingLimitOrdersStorage(db);
      await seedConfiguredAccountHistory(db, 1000);
      let sends = 0, reads = 0, callbacks = 0, appeared = false;
      const client: any = {
        getFuturesAccount: async () => ({ total: 1000, available: 900, unrealisedPnl: 0 }),
        getPositions: async () => [],
        getOpenOrders: async () => [],
        getOpenConditionalOrders: mode === "missing" ? undefined : async () => {
          reads++;
          if (mode === "error") throw Error("private response");
          if (mode === "invalid") return {};
          if (mode === "sparse") return Array(1);
          if (mode === "entry") return [{ ...stop, side: "buy", closePosition: false, initial: { contract: "ETH_USDT", size: 1 } }];
          return mode === "stop" || appeared ? [stop] : [];
        },
        getFuturesTicker: async () => ({ last: 100, markPrice: 100 }),
        getContractInfo: async () => ({ quantoMultiplier: 1, lotSize: 0.01, orderSizeMin: 0.01,
          orderSizeMax: 1000, marketOrderSizeMax: 1000, priceTick: 0.01, minNotional: 5 }),
        getOrderBook: async () => ({ exchangeTimestamp: Date.now(), bids: [{ p: 99.99, s: 10000 }], asks: [{ p: 100, s: 10000 }] }),
        setLeverage: async () => {},
        cancelOrder: async () => assert.fail("unknown order"),
        cancelProtectiveStop: async () => assert.fail("unknown stop"),
        placeOrder: async (req: any) => {
          if (mode === "retry") {
            callbacks++;
            await req.beforeSend(); // First attempt rejected before acceptance.
          }
          appeared = mode === "late" || mode === "retry";
          callbacks++;
          await req.beforeSend();
          sends++;
          return { ...req, id: "901", status: "open", filled: 0, left: req.size };
        },
      };
      if (locked) await latchAccountHalt(db, "fixture", true);
      const original = await getAccountHalt(db);
      const start = await runTradingStartupCheck({ dbClient: db, exchangeClient: client });
      assert.deepEqual(start.riskIncrease, { allowed: !locked && !reason,
        reasonCode: reason ?? (locked ? "account_safety_blocked" : null) }, label);
      reads = 0;
      const result = await placeLlmRestingLimitOrder({
        symbol: "ETH", side: "long", amountUsdt: 40, leverage: 2, riskProfile: "medium_term", timeHorizon: "medium_term",
        limitPrice: 99, stopLoss: 96, ttlMinutes: 20, sourceMode: "midterm_4h_trend",
        signalBarClose: Math.floor(Date.now() / 14400000) * 14400000, takeProfit: 105, invalidationPrice: 96, intentNote: "offline",
      }, { db, client });
      const ok = !locked && mode === "clean";
      assert.equal(result.success, ok, label + JSON.stringify(result));
      if (!ok) assert.equal(result.reasonCode, locked ? "account_safety_blocked" : reason ?? "conditional_without_position", label);
      assert.equal(sends, Number(ok), label);
      assert.equal(callbacks, mode === "retry" ? 2 : mode === "late" || ok ? 1 : 0, label);
      if (!locked && mode !== "missing") assert(reads >= callbacks + 1, label);
      assert.deepEqual(await getAccountHalt(db), original);
      assert.equal((await db.execute("SELECT 1 FROM system_config WHERE key GLOB 'entry-writer:*'")).rows.length, 0);
      if (!ok) assert.equal((await db.execute("SELECT 1 FROM llm_resting_orders WHERE status <> 'failed'")).rows.length, 0);
      if (locked) {
        if (mode === "clean") {
          await clearAccountHaltAfterReconciliation(db, client);
          assert.equal(await getAccountHalt(db), null);
        } else {
          await assert.rejects(clearAccountHaltAfterReconciliation(db, client));
          assert.deepEqual(await getAccountHalt(db), original);
        }
      }
      if (!locked && mode === "stop") {
        client.getPositions = async () => [{ contract: "ETH_USDT", size: 1, positionSide: "LONG" }];
        await assert.rejects(assertConditionalRiskClear(db, client), /conditional_ownership_unverified/);
        const pointer = { environment: quantEnvironment().id, contract: "ETH_USDT", side: "long", id: "801", price: 96 };
        await db.execute({ sql: "INSERT INTO system_config(key,value,updated_at) VALUES ('safety:native_stop:ETH_USDT:long',?,?)",
          args: [JSON.stringify(pointer), new Date().toISOString()] });
        await assertConditionalRiskClear(db, client);
        client.getPositions = async () => [{ contract: "ETH_USDT", size: -1, positionSide: "SHORT" }];
        await assert.rejects(assertConditionalRiskClear(db, client), /conditional_without_position/);
      }
    } finally { db.close(); }
  }
  console.log("PASS conditional risk", venue);
}
quantDb.close();
