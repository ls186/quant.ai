import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { prepareQuantOrder, submitQuantOrder } from "../../src/quant/orderJournal";
import { confirmQuantOrder } from "../../src/quant/orderConfirmation";

Object.assign(process.env, { EXCHANGE: "binance", BINANCE_API_KEY: "offline", BINANCE_USE_TESTNET: "true" });
async function main() {
  for (const mode of ["filled","missing","wrong-side","wrong-client","wrong-id","open","no-price","bad-primary","zero"]) {
    const db=createClient({url:":memory:"});
    await db.executeMultiple(CREATE_TABLES_SQL);
    const id=await prepareQuantOrder(db,{execution:"testnet",symbol:"UB",action:"close",
      request:{contract:"UB_USDT",size:2,price:0,reduceOnly:true},context:{position:{position_uid:"fixture"}}});
    let sends=0, primary=0, secondary=0;
    await submitQuantOrder(db,{placeOrder:async()=>{sends++;return {id:"123"};}},id);
    const task=confirmQuantOrder(db,{
      getOrder:async()=>{
        primary++;
        if(mode==="bad-primary")throw Error("invalid order identity");
        throw Error("Binance GET /fapi/v1/order failed: 400 (code -2013) Order does not exist.");
      },
      getOrderByClientId:async(key,contract)=>{
        secondary++;
        assert.equal(key,id);
        if(mode==="missing")throw Error("still missing");
        return {id:mode==="wrong-id"?"124":"123",contract,clientOrderId:mode==="wrong-client"?"other":id,
          size:2,filled:mode==="zero"?0:2,positionSide:mode==="wrong-side"?"long":"short",
          status:mode==="open"?"open":mode==="zero"?"expired":"finished",fill_price:mode==="no-price"?"0":"2.5"};
      },
    },id,99,{maxAttempts:2,retryDelayMs:0});
    const verified=mode==="filled"||mode==="zero";
    if(verified)assert.equal((await task).filledSize,mode==="zero"?0:2);
    else await assert.rejects(task);
    assert.deepEqual([sends,primary,secondary],[1,2,mode==="bad-primary"?0:1]);
    assert.equal((await db.execute("SELECT status FROM quant_order_intents")).rows[0].status,verified?"acknowledged":"uncertain");
    db.close();
  }
  for (const scenario of ["partial-zero", "partial-timeout", "partial-final", "write-failed", "wrong-id", "wrong-contract", "wrong-size", "bad-filled", "zero"] as const) {
    const db = createClient({ url: ":memory:" }); await db.executeMultiple(CREATE_TABLES_SQL);
    const id = await prepareQuantOrder(db, { execution: "testnet", symbol: "BTC", action: "close", request: { contract: "BTC_USDT", size: -2, reduceOnly: true }, context: { position: { position_uid: "fixture" } } });
    let submits = 0, reads = 0;
    await submitQuantOrder(db, { placeOrder: async () => { submits++; return { id: "order" }; } }, id);
    if (scenario === "write-failed") await db.execute("CREATE TRIGGER fail_observation BEFORE INSERT ON quant_order_observations BEGIN SELECT RAISE(ABORT,'disk unavailable'); END");
    const client = { getOrder: async (orderId: string, contract?: string) => {
      assert.equal(orderId, "order"); assert.equal(contract, "BTC_USDT"); reads++;
      if (scenario === "partial-timeout" && reads > 1) throw new Error("connection lost");
      return { id: scenario === "wrong-id" ? "other" : orderId, contract: scenario === "wrong-contract" ? "ETH_USDT" : contract,
        size: scenario === "wrong-size" ? 2 : -2, filled: scenario === "bad-filled" ? " " : scenario === "zero" || (scenario === "partial-zero" && reads > 1) ? 0 : 1,
        status: scenario.startsWith("partial-") && reads === 1 ? "open" : "cancelled", fill_price: "100" };
    } };
    if (scenario === "partial-final" || scenario === "zero") {
      const result = await confirmQuantOrder(db, client, id); assert.equal(result.isTerminal, true);
      assert.equal(result.filledSize, scenario === "zero" ? 0 : 1);
    } else {
      await assert.rejects(() => confirmQuantOrder(db, client, id));
      assert.equal((await db.execute("SELECT status FROM quant_order_intents")).rows[0].status, "uncertain");
      assert.equal(reads, 3);
    }
    const records = (await db.execute("SELECT payload FROM quant_order_observations")).rows.map(row => JSON.parse(String(row.payload)));
    assert.equal(records.length, scenario === "partial-final" ? 2 : scenario.startsWith("partial-") || scenario === "zero" ? 1 : 0);
    assert.equal(submits, 1);
    await assert.rejects(() => submitQuantOrder(db, { placeOrder: async () => { throw new Error("must not run"); } }, id), /禁止重发/);
    db.close();
  }
  console.log("PASS ordinary confirmation retains partial fills, rejects invalid/receding receipts, persists before accounting and never resubmits");

  // GTX Maker TTL expiry: tolerate bounded testnet read-after-cancel convergence lag (>3 polls)
  // without falsely latching unknown_open_order.
  {
    const db = createClient({ url: ":memory:" });
    await db.executeMultiple(CREATE_TABLES_SQL);
    const { initQuantStorage } = await import("../../src/quant/storage");
    const { quantEnvironment } = await import("../../src/quant/environment");
    await initQuantStorage(db);
    const id = "q349fe2fa7c68f838bb3d67c2";
    const nowIso = new Date().toISOString();
    await db.execute({
      sql: `INSERT INTO quant_order_intents
        (client_order_id, environment, execution, symbol, action, order_id, status, request_json, context_json, created_at, updated_at)
        VALUES (?, ?, 'testnet', 'GPS', 'open', '247020463', 'acknowledged', ?, '{}', ?, ?)`,
      args: [
        id,
        quantEnvironment().id,
        JSON.stringify({ contract: "GPS_USDT", size: 100, tif: "gtx", price: "0.01", clientOrderId: id }),
        nowIso,
        nowIso,
      ],
    });
    let cancelCalls = 0;
    let postCancelReads = 0;
    const client = {
      cancelOrder: async (orderId: string, contract?: string) => {
        assert.equal(orderId, "247020463");
        assert.equal(contract, "GPS_USDT");
        cancelCalls++;
      },
      getOrder: async (orderId: string, contract?: string) => {
        if (cancelCalls > 0) postCancelReads++;
        // Simulate Binance testnet read-after-cancel lag: first 4 polls after cancel still return "open"
        const status = cancelCalls > 0 && postCancelReads >= 5 ? "cancelled" : "open";
        return {
          id: orderId,
          contract,
          size: 100,
          filled: 0,
          status,
          fill_price: "0",
        };
      },
    };
    const result = await confirmQuantOrder(db, client, id, 0.01, { waitTtlMs: 30, pollIntervalMs: 20 });
    assert.equal(cancelCalls, 1);
    assert.equal(postCancelReads, 5);
    assert.equal(result.isTerminal, true);
    assert.equal(result.filledSize, 0);
    assert.equal((await db.execute("SELECT status FROM quant_order_intents")).rows[0].status, "acknowledged");
    db.close();
  }
  console.log("PASS GTX Maker TTL cancel tolerates bounded read-after-cancel lag without false unknown_open_order");

  // Portfolio IOC on Binance testnet: tolerate transient -2013 Order does not exist read-after-write lag
  {
    const { confirmTerminalOrder } = await import("../../src/utils/orderUtils");
    let attempts = 0;
    const res = await confirmTerminalOrder(
      {
        getOrder: async (orderId: string, contract?: string) => {
          attempts++;
          if (attempts < 5) {
            throw new Error("Binance GET /fapi/v1/order failed: 400 (code -2013) Order does not exist.");
          }
          return { id: orderId, contract, size: 13371, filled: 13371, status: "closed", fill_price: "0.0813" };
        },
      },
      "195507171",
      "ACU_USDT",
      0.0813,
      { maxAttempts: 8, retryDelayMs: 10 },
    );
    assert.equal(attempts, 5);
    assert.equal(res.isTerminal, true);
    assert.equal(res.filledSize, 13371);
    assert.equal(res.fillPrice, 0.0813);
  }
  console.log("PASS confirmTerminalOrder tolerates transient Binance testnet -2013 read-after-write lag");

  // Market reduce/close on Binance testnet: confirmQuantOrder with bounded convergence options tolerates transient -2013 lag
  {
    const db = createClient({ url: ":memory:" });
    await db.executeMultiple(CREATE_TABLES_SQL);
    const id = await prepareQuantOrder(db, {
      execution: "testnet",
      symbol: "UB",
      action: "close",
      request: { contract: "UB_USDT", size: 1810, price: 0, reduceOnly: true },
      context: { position: { position_uid: "UB-short-fixture" } },
    });
    await submitQuantOrder(db, { placeOrder: async () => ({ id: "514176530" }) }, id);
    let attempts = 0;
    const result = await confirmQuantOrder(
      db,
      {
        getOrder: async (orderId: string, contract?: string) => {
          attempts++;
          if (attempts < 6) {
            throw new Error("Binance GET /fapi/v1/order failed: 400 (code -2013) Order does not exist.");
          }
          return { id: orderId, contract, size: 1810, filled: 1810, status: "closed", fill_price: "0.07216" };
        },
      },
      id,
      0,
      { maxAttempts: 10, retryDelayMs: 10 },
    );
    assert.equal(attempts, 6);
    assert.equal(result.isTerminal, true);
    assert.equal(result.filledSize, 1810);
    assert.equal((await db.execute("SELECT status FROM quant_order_intents")).rows[0].status, "acknowledged");
    db.close();
  }
  console.log("PASS confirmQuantOrder close tolerates bounded Binance testnet -2013 convergence lag without false unknown_close_order");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
