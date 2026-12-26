import "./helpers/offlineTrading.mjs";
import "./helpers/verifiedBinance";
import assert from "node:assert/strict";
import { createClient, type TransactionMode } from "@libsql/client";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { seedConfiguredAccountHistory } from "../../src/database/accountHistorySeed";
import { quantDb, initQuantStorage } from "../../src/quant/storage";
import { quantEnvironment } from "../../src/quant/environment";
import { BinanceClient } from "../../src/services/binanceClient";
import { terminalKey, markTerminal, persistTerminal } from "../../src/services/nativeStopTerminal";
import { suspendStopBuffer } from "../../src/services/nativeStopRevision";
import { prepareQuantOrder, submitQuantOrder } from "../../src/quant/orderJournal";
import { acquireAdmission } from "../../src/portfolio/admission";
import { bindExecutionOwner } from "../../src/quant/environment";
import { assertAccountRiskIncreaseAllowed } from "../../src/services/accountSafety";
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
  wireBatch: null, wireBatchPending: null, wireBatchReplace: null, wireBatchRetry: null, wireBatchWriter: null,
  wireTerminal: null, wirePending: null, wireReplace: null, wireRetry: null,
  unknownReceipt: null, halt: null, writer: null, owner: null, mode: null, policy: null, margin: null, clock: null, journal: null,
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
    const dispatch = !reason && !["late", "retry", "clean"].includes(mode);
    if (locked && !reason && mode !== "clean") continue;
    if (["clock", "wireRetry", "wireBatchRetry"].includes(mode) && venue !== "binance") continue;
    const label = [venue, locked, mode].join("-");
    const originalFetch = globalThis.fetch;
    const db = createClient({ url: "file:" + join(root, label + ".db").replaceAll("\\", "/") });
    try {
      await db.executeMultiple(CREATE_TABLES_SQL);
      await initQuantStorage(db);
      await initRestingLimitOrdersStorage(db);
      await seedConfiguredAccountHistory(db, 1000);
      let sends = 0, reads = 0, callbacks = 0, appeared = false;
      const account = { total: 1000, available: 900, unrealisedPnl: 0 };
      const client: any = {
        getFuturesAccount: async () => account,
        getPositions: async () => [],
        getOpenOrders: async () => [],
        getOpenConditionalOrders: mode === "missing" ? undefined : async () => {
          reads++;
          if (callbacks) {
            if (mode === "halt" || mode === "clock" || mode === "journal") await latchAccountHalt(db, "last-query", true);
            if (mode === "writer") await db.execute("DELETE FROM system_config WHERE key GLOB 'entry-writer:*'");
            if (mode === "owner") await db.execute("DELETE FROM system_config WHERE key='safety:execution_environment'");
            if (mode === "margin") account.available = 1;
            if (mode === "mode" || mode === "policy") await db.execute({
              sql: "INSERT OR REPLACE INTO system_config(key,value,updated_at) VALUES(?,?,datetime('now'))",
              args: mode === "mode" ? ["runtime:OPERATION_SAFETY_MODE", "reduce_only"] : ["runtime:SYMBOL_BLACKLIST", "ETH"],
            });
          }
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
          if (mode === "unknownReceipt") throw Error("lost reply");
          return { ...req, id: "901", status: "open", filled: 0, left: req.size };
        },
      };
      if (mode === "journal") {
        await bindExecutionOwner(db);
        const id = await prepareQuantOrder(db, { execution: "testnet", symbol: "ETH", action: "open",
          request: { contract: "ETH_USDT", size: 1 },
          context: { signal: { expiresAt: Date.now() + 60000 }, config: {}, intentNote: "fixture" } as any });
        const admit = async () => { await assertAccountRiskIncreaseAllowed(db, client.getFuturesAccount, 40); };
        await assert.rejects(submitQuantOrder(db, client, id, admit, admit), /account_safety_blocked/);
        await assert.rejects(submitQuantOrder(db, client, id, admit, admit), /禁止重发/);
        assert.equal(callbacks, 1);
        assert.equal(sends, 0);
        assert(await getAccountHalt(db));
        const rows = (await db.execute("SELECT status,order_id FROM quant_order_intents")).rows;
        assert.deepEqual(rows.map(r => [r.status, r.order_id]), [["aborted", null]]);
        continue;
      }
      const wire = mode.startsWith("wire");
      let posts = 0;

      if (wire) {
        const pointer = { environment: quantEnvironment().id, contract: "ETH_USDT", side: "long", id: "801", price: 96 };
        const key = terminalKey(pointer.environment, pointer.contract, pointer.side, pointer.id);
        await db.execute({ sql: "INSERT INTO system_config(key,value,updated_at) VALUES ('safety:native_stop:ETH_USDT:long',?,?)",
          args: [JSON.stringify(pointer), new Date().toISOString()] });
        client.getPositions = async () => callbacks ? [{ contract: pointer.contract, size: 1, positionSide: "LONG" }] : [];
        client.getOpenConditionalOrders = async () => {
          if (!callbacks) return [];
          if (mode === "wirePending") markTerminal(key);
          if (mode === "wireTerminal" || (mode === "wireRetry" && posts === 1)) await persistTerminal(db, key, pointer.id);
          if (mode === "wireReplace") await persistTerminal(db, terminalKey(pointer.environment, pointer.contract, pointer.side, "802"), "802");
          return [stop];
        };
        if (venue !== "binance") {
          const adapter = venue === "gate" ? new GateClient("fixture", "fixture", true)
            : new OkxClient("fixture", "fixture", "fixture", true, false);
          Object.assign(adapter, {
            getContractInfo: client.getContractInfo, assertTradingInstrumentAvailable: async () => {},
            ensureDualMode: async () => {}, setPositionMode: async () => {}, ensureTimeOffset: async () => {},
            getTradingConfiguration: async () => ({ hedgeMode: true, marginType: "CROSSED", leverage: 2 }),
          });
          globalThis.fetch = async (raw, opts) => {
            assert.equal(opts?.method, "POST");
            assert(new URL(String(raw)).pathname.endsWith(venue === "gate" ? "/futures/usdt/orders" : "/api/v5/trade/order"));
            posts++;
            sends++;
            return new Response(JSON.stringify(venue === "gate"
              ? { id: "901", contract: "ETH_USDT", size: "0.8", left: "0.8", status: "open", price: "99" }
              : { code: "0", data: [{ ordId: "901", sCode: "0" }] }), { headers: { "content-type": "application/json" } });
          };
          client.placeOrder = adapter.placeOrder.bind(adapter);
        }
      }
      if (mode === "clock" || (wire && venue === "binance")) {
        const b = new BinanceClient("fixture", "fixture", true, false);
        const response = (status: number, body: unknown) => ({
          res: { ok: status === 200, status, headers: new Headers({ "content-type": "application/json" }) }, text: JSON.stringify(body),
        });
        Object.assign(b, { getContractInfo: client.getContractInfo, ensureModes: async () => ({ leverage: 2 }),
          fetchText: async (raw: string, opts: any) => {
            const path = new URL(raw).pathname;
            if (path === "/fapi/v1/time") return response(200, { serverTime: Date.now() });
            if (path === "/fapi/v1/order" && opts.method === "POST") {
              posts++;
              if (mode === "clock") callbacks++;
              if ((mode === "clock" || mode === "wireRetry" || mode === "wireBatchRetry") && posts === 1) return response(400, { code: -1021, msg: "timestamp" });
              sends++;
              return response(200, { orderId: "901" });
            }
            throw Error(path);
          } });
        client.placeOrder = b.placeOrder.bind(b);
      }
      if (wire) {
        const send = client.placeOrder;
        client.placeOrder = (req: any) => send({ ...req, beforeSend: async () => {
          callbacks++;
          await req.beforeSend();
        } });
      }
      if (mode.startsWith("wireBatch")) {
        const retry = mode === "wireBatchRetry";
        const pending = mode === "wireBatchPending";
        const healthy = mode === "wireBatchReplace";
        const env = quantEnvironment().id;
        const second = { ...stop, algoId: "803", id: "803", symbol: "BTCUSDT", instId: "BTC-USDT-SWAP",
          initial: { ...stop.initial, contract: "BTC_USDT" } };
        await db.execute({ sql: "INSERT INTO system_config(key,value,updated_at) VALUES ('safety:native_stop:BTC_USDT:long',?,datetime('now'))",
          args: [JSON.stringify({ environment: env, contract: "BTC_USDT", side: "long", id: "803", price: 96 })] });
        client.getPositions = async () => ["ETH_USDT", "BTC_USDT"].map(contract => ({ contract, size: 1, positionSide: "LONG" }));
        client.getOpenConditionalOrders = async () => pending ? [second, stop] : [stop, second];
        const key = terminalKey(env, pending ? "BTC_USDT" : "ETH_USDT", "long", pending ? "803" : healthy ? "802" : "801");
        await bindExecutionOwner(db);
        const writer = await acquireAdmission(db, "quant");
        const other = createClient({ url: "file:" + join(root, label + ".db").replaceAll(String.fromCharCode(92), "/") });
        try {
          const id = await prepareQuantOrder(db, { execution: "testnet", symbol: "ETH", action: "open",
            request: { contract: "ETH_USDT", size: 0.8, price: 99, tif: "gtx", expectedLeverage: 2 },
            context: { signal: { expiresAt: Date.now() + 90000 }, config: {}, intentNote: "fixture" } as any });
          let armed = false, injected = false;
          const transaction = db.transaction.bind(db);
          db.transaction = async (kind?: TransactionMode) => {
            const tx = await transaction(kind);
            if (!armed || !pending) return tx;
            const execute = tx.execute.bind(tx);
            tx.execute = (async (stmt: any) => {
              const rows = await execute(stmt);
              // Invalidate the first ID after SQLite has already produced the entire result.
              if (stmt.sql?.includes("json_each") && stmt.args[0].includes("803") && stmt.args[0].includes("801")) {
                markTerminal(key);
                injected = true;
              }
              return rows;
            }) as typeof tx.execute;
            return tx;
          };
          const admit = async () => { await assertAccountRiskIncreaseAllowed(db, client.getFuturesAccount, 40); };
          const result = submitQuantOrder(db, client, id, admit, async () => {
            await admit();
            if (callbacks !== (retry ? 2 : 1)) return;
            armed = true;
            if (pending) return;
            if (mode === "wireBatchWriter") await other.execute("DELETE FROM system_config WHERE key GLOB 'entry-writer:*'");
            else await other.execute({ sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,datetime('now'))",
              args: [key, healthy ? "802" : "801"] });
            injected = true;
          }, writer);
          if (healthy) await result;
          else await assert.rejects(result, mode === "wireBatchWriter" ? /risk_writer_expired/ : /conditional_ownership_unverified/);
          assert(injected, label);
          await assert.rejects(submitQuantOrder(db, client, id), /禁止重发/);
          assert.equal(posts, Number(retry) + Number(healthy), label);
          assert.equal(sends, Number(healthy), label);
          assert.equal(callbacks, retry ? 2 : 1, label);
          const rows = (await db.execute("SELECT status,order_id FROM quant_order_intents")).rows;
          assert.deepEqual(rows.map(r => [r.status, r.order_id]), [healthy ? ["acknowledged", "901"] : ["aborted", null]]);
        } finally {
          if (pending) await persistTerminal(db, key, "803");
          await writer.release();
          other.close();
        }
        assert.equal((await db.execute("SELECT 1 FROM system_config WHERE key GLOB 'entry-writer:*'")).rows.length, 0);
        continue;
      }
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
      }, { db, client }).catch(error => {
        if (!["owner", "margin", "policy"].includes(mode)) throw error;
        assert.equal(error.constructor.name, "OrderNotSubmittedError");
        return { success: false, reasonCode: String(error.message) };
      });
      if (wire) {
        const ok = mode === "wireReplace";
        assert.equal(result.success, ok, label + JSON.stringify(result));
        if (!ok) assert.equal(result.reasonCode, "conditional_ownership_unverified", label);
        assert.equal(callbacks, mode === "wireRetry" ? 2 : 1, label);
        assert.equal(posts, Number(ok || mode === "wireRetry"), label);
        assert.equal(sends, Number(ok), label);
        const rows = (await db.execute("SELECT status,order_id FROM llm_resting_orders")).rows;
        assert.deepEqual(rows.map(r => [r.status, r.order_id]), [ok ? ["open", "901"] : ["failed", null]]);
        assert.equal((await db.execute("SELECT 1 FROM system_config WHERE key GLOB 'entry-writer:*'")).rows.length, 0);
        assert.equal(await getAccountHalt(db), null);
        if (mode === "wirePending") await persistTerminal(db, terminalKey(quantEnvironment().id, "ETH_USDT", "long", "801"), "801");
        console.log("GTX", label, { callbacks, posts, sends });
        continue;
      }
      if (mode === "unknownReceipt") {
        assert.equal(result.reasonCode, "receipt_pending");
        assert.equal(sends, 1);
        const rows = (await db.execute("SELECT status,order_id FROM llm_resting_orders")).rows;
        assert.deepEqual(rows.map(r => [r.status, r.order_id]), [["uncertain", null]]);
        assert.equal((await db.execute("SELECT 1 FROM system_config WHERE key GLOB 'entry-writer:*'")).rows.length, 0);
        continue;
      }
      if (dispatch) {
        assert.equal(result.success, false, label);
        assert.equal(callbacks, 1, label);
        assert.equal(sends, 0, label);
        const expected = { owner: /绑定丢失/, margin: /可用保证金不足/, policy: /explicit_deny/, writer: /^risk_writer_expired$/ };
        assert.match(result.reasonCode ?? "", expected[mode as keyof typeof expected] ?? /^account_safety_blocked$/, label);
        assert.equal(!!await getAccountHalt(db), ["halt", "clock"].includes(mode));
        const rows = (await db.execute("SELECT status,order_id FROM llm_resting_orders")).rows;
        assert.deepEqual(rows.map(r => [r.status, r.order_id]), [["failed", null]]);
        assert.equal((await db.execute("SELECT 1 FROM system_config WHERE key GLOB 'entry-writer:*'")).rows.length, 0);
        if (mode === "owner") assert.equal((await db.execute("SELECT 1 FROM system_config WHERE key='safety:execution_environment'")).rows.length, 0);
        continue;
      }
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
        const verifyTerminals = await assertConditionalRiskClear(db, client);
        const key = terminalKey(pointer.environment, pointer.contract, pointer.side);
        for (const marker of [key, key + ":" + pointer.id, terminalKey(pointer.environment, pointer.contract, "unknown") + ":" + pointer.id]) {
          await db.execute({ sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,datetime('now'))", args: [marker, pointer.id] });
          await assert.rejects(assertConditionalRiskClear(db, client), /conditional_ownership_unverified/);
          await assert.rejects(verifyTerminals(), /conditional_ownership_unverified/);
          await db.execute({ sql: "DELETE FROM system_config WHERE key=?", args: [marker] });
        }
        const list = client.getOpenConditionalOrders;
        client.getOpenConditionalOrders = async () => {
          await suspendStopBuffer(db, pointer.environment, pointer.contract);
          return list();
        };
        await assert.rejects(assertConditionalRiskClear(db, client), /conditional_ownership_unverified/);
        client.getOpenConditionalOrders = list;
        await assertConditionalRiskClear(db, client);
        client.getPositions = async () => [{ contract: "ETH_USDT", size: -1, positionSide: "SHORT" }];
        await assert.rejects(assertConditionalRiskClear(db, client), /conditional_without_position/);
      }
    } finally { globalThis.fetch = originalFetch; db.close(); }
  }
  console.log("PASS conditional risk", venue);
}
const okx = new OkxClient("fixture", "fixture", "fixture", true, false);
Object.assign(okx, { ensureTimeOffset: async () => {} });
let pages = 0;
const paginated = Object.create(OkxClient.prototype);
paginated.request = async () => {
  pages++;
  return Array.from({ length: 100 }, (_, i) => ({ algoId: String(pages * 100 + i) }));
};
await assert.rejects(assertConditionalRiskClear(quantDb, paginated), /conditional_orders_unknown/);
assert.equal(pages, 16);
const originalFetch = globalThis.fetch;
let requests = 0;
try {
  globalThis.fetch = async raw => {
    assert.equal(new URL(String(raw)).pathname, "/api/v5/trade/orders-algo-pending");
    requests++;
    return new Response(JSON.stringify({ code: "50011", msg: "busy" }), { status: 429 });
  };
  const start = Date.now();
  for (let i = 0; i < 2; i++) await assert.rejects(assertConditionalRiskClear(quantDb, okx), /conditional_orders_unknown/);
  assert.equal(requests, 1);
  assert(Date.now() - start < 6000);
} finally { globalThis.fetch = originalFetch; }
quantDb.close();
