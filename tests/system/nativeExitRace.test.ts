import { nativeExitReceipt } from "../../src/services/nativeExitReceipt";
import { gateProtectiveStop, okxProtectiveStop } from "../../src/services/protectiveStopDetails";
import { syncBusinessReceipts, recordPendingExecution } from "../../src/services/receiptSync";
import { reconcileExitReceipt } from "../../src/portfolio/recovery";
import { freezePositionPoolClose } from "../../src/quant/positionPoolProof";
import { captureEmergencyPool } from "../../src/quant/emergencyPool";
import "./helpers/safetyPreload.mjs";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { initQuantStorage } from "../../src/quant/storage";
import { initNativeProtectionJournal } from "../../src/services/nativeProtectionJournal";
import { quantEnvironment } from "../../src/quant/environment";
import { OrderLookupNotFoundError } from "../../src/services/orderLookupNotFound";
import { recoverNativeCloseRace } from "../../src/quant/nativeCloseRaceRecovery";
import { operationalRecoveryProof } from "../../src/services/operationalHaltPolicy";
import { TOKENIZED_ORDER_SCHEMA } from "../../src/services/tokenizedStockOrderOwnership";
import { reconcileTokenizedOrder } from "../../src/services/tokenizedStockOrderExecution";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const t = Date.now() - 600000,
  id = "q" + "1".repeat(24);
const iso = (offset: number) => new Date(t + offset).toISOString();
for (const kind of [
  "legacy",
  "quant",
  "candidate",
  "pool",
  "multi",
  "emergency",
  "equity",
  "equityTP",
  "gate",
  "okx",
  "gateTP",
  "okxTP",
]) {
  const exchange = kind.startsWith("gate") ? "gate" : kind.startsWith("okx") ? "okx" : "binance";
  Object.assign(process.env, {
    EXCHANGE: exchange,
    [exchange.toUpperCase() + "_USE_TESTNET"]: "true",
    TRADING_ACCOUNT_ID: "offline",
  });
  const env = quantEnvironment();
  const equity = kind.startsWith("equity"),
    pool = kind === "multi" || kind === "pool" || kind === "emergency",
    tp = kind === "legacy" || kind.endsWith("TP");
  const contract = equity ? "TSLA_USDT" : "BTC_USDT";
  const missing = new OrderLookupNotFoundError(exchange, contract, id);
  const db = createClient({
    url: "file:" + join(mkdtempSync(join(tmpdir(), "native-race-")), "test.db").replaceAll("\\", "/"),
  });
  try {
    await db.executeMultiple(CREATE_TABLES_SQL);
    await initQuantStorage(db);
    await initNativeProtectionJournal(db);
    const fills = [10, 4, 2, 12].map((quantity, i) => ({
      id: String(i + 1),
      orderId: String(i + 1),
      contract,
      quantity,
      side: i < 2 ? "buy" : "sell",
      positionSide: "long",
      timestamp: t + i * 1000,
      price: i < 2 ? 100 : 99,
      fee: 0.01,
      feeCurrency: "USDT",
      realizedPnl: i < 2 ? 0 : -quantity,
    }));
    if (pool) {
      fills[1].timestamp = t + 2500;
    }
    const stop = {
      id: "algo",
      contract,
      side: "long",
      active: false,
      closeAll: true,
      markPrice: true,
      stopMarket: !tp,
      takeProfitMarket: tp,
      reduceOnly: true,
      execution: { orderId: "4", clientOrderId: "native", quantity: 12, triggeredAt: t + 3000 },
    };
    const client: any = {
      getExecutionFills: async () => fills,
      getContractInfo: async () => ({ quantoMultiplier: 1 }),
      getOrder: async () => ({
        contract,
        id: "4",
        size: -12,
        filled: 12,
        status: "filled",
        positionSide: "long",
        clientOrderId: "native",
        orderType: "market",
        closePosition: true,
        reduceOnly: true,
      }),
      getProtectiveStop: async () => stop,
      getOpenOrders: async () => [],
      getOpenConditionalOrders: async () => [],
      getPositions: async () => [],
      getOrderByClientId: async () => {
        throw missing;
      },
    };
    const request = JSON.stringify({ contract, size: kind === "multi" ? -12 : -1, reduceOnly: true, price: 0 });
    if (equity) {
      await db.executeMultiple(
        TOKENIZED_ORDER_SCHEMA +
          `
    CREATE TABLE tokenized_stock_contract_positions(position_id,contract,status,entry_price,native_stop_order_id,metadata_json);
    INSERT INTO tokenized_stock_contract_positions VALUES('u','TSLA_USDT','OPEN',100,'algo','{"nativeTpOrderId":"algo"}');
    CREATE TABLE tokenized_stock_contract_trades(id INTEGER PRIMARY KEY,position_id,contract,side,type,quantity,price,order_id);
   `,
      );
      for (const f of fills.slice(0, -1))
        await db.execute({
          sql: "INSERT INTO tokenized_stock_contract_trades(position_id,contract,side,type,quantity,price,order_id) VALUES('u',?,'long',?,?,?,?)",
          args: [contract, f.side === "buy" ? "open" : "close", f.quantity, f.price, f.orderId],
        });
      const position = {
        positionId: "u",
        contract,
        openedAt: iso(0),
        entryPrice: 100,
        quantity: 12,
        side: "long",
        nativeStopOrderId: tp ? null : "algo",
        metadata: { executionEnvironment: env.id, executionMode: "testnet", nativeTpOrderId: tp ? "algo" : null },
      };
      await db.execute({
        sql: "INSERT INTO tokenized_stock_contract_orders(client_order_id,environment,contract,action,status,request_json,context_json,created_at) VALUES(?,?,?,'close','uncertain',?,?,?)",
        args: [id, env.id, contract, request, JSON.stringify({ position, multiplier: 1 }), t + 4000],
      });
      let calls = 0;
      const run = () =>
        reconcileTokenizedOrder(db, client, { client_order_id: id } as any, async (tx, o, c, f) => {
          assert.equal(f.orderId, "4");
          assert.equal(f.quantity, 12);
          assert.equal(c.source, tp ? "native_take_profit" : "native_stop_triggered");
          calls++;
        });
      client.getOpenOrders = async () => [{}];
      await assert.rejects(run, /挂单/);
      assert.equal(calls, 0);
      client.getOpenOrders = async () => [];
      assert.equal(await run(), "unfilled");
      assert.equal(await run(), "unfilled");
      assert.equal(calls, 1);
    } else {
      const halt = {
        reason: "unknown_close_order:BTC:" + id,
        triggeredAt: iso(4100),
        recoveryVersion: 1,
        closeRequired: false,
      };
      const config: Record<string, unknown> = { "safety:account_halt": halt, "quant:execution_environment": env };
      if (tp)
        config["safety:native_tp:BTC_USDT:long"] = {
          id: "algo",
          contract,
          side: "long",
          environment: env.id,
          updatedAt: iso(0),
        };
      else
        await db.execute({
          sql: "INSERT INTO native_protection_intents VALUES('native',?,?,'long',99,?,'algo','verified',?)",
          args: [env.id, contract, t, t],
        });
      for (const [key, value] of Object.entries(config))
        await db.execute({
          sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)",
          args: [key, JSON.stringify(value), iso(0)],
        });
      for (const uid of pool ? ["u", "v"] : ["u"])
        await db.execute({
          sql: `INSERT INTO positions(position_uid,exchange,symbol,quantity,entry_price,current_price,liquidation_price,unrealized_pnl,leverage,side,entry_order_id,opened_at,opened_strategy,intent_note,risk_profile,time_horizon)
   VALUES(?,'${exchange}','BTC',?,100,99,0,0,2,'long',?,?,?,?,?,?)`,
          args: [
            uid,
            uid === "v" ? 4 : pool ? 8 : 12,
            uid === "u" ? "1" : "2",
            iso(uid === "u" ? 0 : 2500),
            kind === "quant" ? "multi_quant:trend_pullback:v2" : "portfolio",
            JSON.stringify({
              multiQuant: {
                environment: env,
                execution: "testnet",
                strategy: "trend_pullback",
                signalId: "x",
                version: 2,
              },
            }),
            uid === "u" ? "medium_term" : "long_term",
            uid === "u" ? "medium_term" : "long_term",
          ],
        });
      for (const f of fills.slice(0, -1)) {
        const second = pool && f.id === "2",
          profile = second ? "long_term" : "medium_term";
        await db.execute({
          sql: "INSERT INTO trades(order_id,symbol,position_uid,side,type,price,quantity,leverage,timestamp,status,risk_profile,time_horizon) VALUES(?,'BTC',?,'long',?,?,?,2,?,'filled',?,?)",
          args: [
            f.orderId,
            second ? "v" : "u",
            f.side === "buy" ? "open" : "close",
            f.price,
            f.quantity,
            iso(f.timestamp - t),
            profile,
            profile,
          ],
        });
      }
      if (kind === "candidate")
        await db.execute({
          sql: "INSERT INTO position_cycle_candidates(id,symbol,side,target_profile,grade,score,status,linked_position_uid,execution_environment,expires_at,created_at,updated_at) VALUES('candidate','BTC','long','medium_term','A',90,'opened','u',?,?,?,?)",
          args: [JSON.stringify(env), iso(5000), iso(0), iso(0)],
        });
      const rows = (await db.execute("SELECT * FROM positions ORDER BY position_uid")).rows;
      const context: any = { position: rows[0] };
      if (kind === "legacy" || exchange !== "binance")
        context.legacyClose = { side: "long", quantity: 12, entryPrice: 100, multiplier: 1 };
      if (kind === "candidate") context.positionCycleCandidateId = "candidate";
      if (pool) {
        await db.execute("UPDATE trades SET pnl=-2.012,fee=.012 WHERE order_id='3'");
        const exchange = { contract, size: 12, entryPrice: 100, positionSide: "LONG", leverage: 2 };
        if (kind !== "emergency")
          context.positionPool = await freezePositionPoolClose(
            db,
            { ...client, getPositions: async () => [exchange], getExecutionFills: async () => fills.slice(0, -1) },
            rows[0],
          );
        else context.emergencyPool = await captureEmergencyPool(db, rows[0], exchange, 1);
      }
      if (kind === "multi") {
        context.multiTargetExit = {
          version: 1,
          policy: "proportional_requested_quantity",
          positions: rows,
          pool: context.positionPool,
          targets: [
            { positionUid: "u", quantity: 8 },
            { positionUid: "v", quantity: 4 },
          ],
        };
        delete context.positionPool;
        context.exitContext = { source: "tool", reason: "explicit_multi_target_exit" };
      }
      await db.execute({
        sql: "INSERT INTO quant_order_intents(client_order_id,environment,execution,symbol,action,status,request_json,context_json,created_at,updated_at) VALUES(?,?,'testnet','BTC','close','uncertain',?,?,?,?)",
        args: [id, env.id, request, JSON.stringify(context), iso(4000), iso(4100)],
      });
      const intent = (await db.execute("SELECT * FROM quant_order_intents")).rows[0] as any;
      const run = () => recoverNativeCloseRace(db, client, intent, missing);
      assert.equal(await recoverNativeCloseRace(db, client, { ...intent, order_id: "known" }, missing), false);
      assert.equal(await recoverNativeCloseRace(db, client, intent, new Error("timeout")), false);
      if (tp && exchange === "binance") {
        stop.takeProfitMarket = false;
        await assert.rejects(run, /交叉核验/);
        stop.takeProfitMarket = true;
      }
      if (exchange !== "binance") {
        let child = "other";
        const original = client.getOrder;
        client.getOrder = async () =>
          exchange === "okx"
            ? { ...(await original()), algoId: "algo", clientOrderId: "" }
            : {
                ...(await original()),
                positionSide: "LONG",
                auto_size: "close_long",
                size: "0",
                filled: "0",
                left: "0",
                price: "0",
                tif: "IOC",
                status: "finished",
                finish_as: "filled",
              };
        client.getProtectiveStop = async () =>
          exchange === "okx"
            ? okxProtectiveStop(
                [
                  {
                    algoId: "algo",
                    instId: "BTC-USDT-SWAP",
                    state: "effective",
                    posSide: "long",
                    side: "sell",
                    ordType: tp ? "trigger" : "conditional",
                    triggerPx: "110",
                    triggerPxType: "mark",
                    sz: "12",
                    orderPx: "-1",
                    reduceOnly: true,
                    slOrdPx: "-1",
                    slTriggerPxType: "mark",
                    closeFraction: tp ? "" : "1",
                    actualSz: "12",
                    triggerTime: t + 3000,
                    algoClOrdId: "native",
                    ordIdList: [child],
                  },
                ],
                contract,
                "algo",
              )
            : gateProtectiveStop(
                {
                  id: "algo",
                  status: "finished",
                  finish_as: "succeeded",
                  trade_id: child,
                  order_type: "close-long-position",
                  trigger: { price_type: 1, strategy_type: 0, rule: tp ? 1 : 2 },
                  initial: { contract, size: 0, auto_size: "close_long", price: "0", tif: "ioc", text: "t-native" },
                },
                contract,
                "algo",
              );
        await assert.rejects(run, /交叉核验/);
        child = "4";
      }
      client.getOrderByClientId = async () => ({});
      await assert.rejects(run, /已可查询/);
      client.getOrderByClientId = async () => {
        throw missing;
      };
      client.getOpenConditionalOrders = async () => [{ id: "live" }];
      await assert.rejects(run, /挂单/);
      client.getOpenConditionalOrders = async () => [];
      client.getPositions = async () => [{ contract, size: 12 }];
      await assert.rejects(run, /空仓|归零/);
      client.getPositions = async () => [];
      assert.equal(await run(), true);
      assert.equal((await db.execute("SELECT * FROM positions")).rows.length, 0);
      if (kind === "quant") {
        const audit = (await db.execute("SELECT payload FROM quant_events WHERE id='exit:live:u:4'")).rows[0];
        assert.equal(JSON.parse(String(audit.payload)).exitContext.reason, "native_stop");
      }
      if (kind === "candidate")
        assert.equal(
          (await db.execute("SELECT status FROM position_cycle_candidates")).rows[0].status,
          "closed_feedback",
        );
      await operationalRecoveryProof(db, halt as any);
      if (kind === "legacy" || kind === "pool" || exchange !== "binance") {
        await db.executeMultiple(`
          CREATE TABLE IF NOT EXISTS ai_portfolio_actions(cycle_id,target,action,intent_id,status,receipt,updated);
          CREATE TABLE IF NOT EXISTS ai_portfolio_cycles(id,environment,status,updated);
          INSERT INTO ai_portfolio_cycles VALUES('c','${env.id}','check_required',0);
          INSERT INTO ai_portfolio_actions VALUES('c','position:u','reduce','${id}','check_required','{"quantity":0,"reasonCode":"receipt_pending"}',0);
          CREATE TABLE IF NOT EXISTS midterm_trend_events(id,environment,status,reason,details_json);
          INSERT INTO midterm_trend_events VALUES('r','${env.id}','receipt_pending','','{"intentId":"${id}"}');
          CREATE TABLE dashboard_trade_receipts(id,http,response);
          INSERT INTO dashboard_trade_receipts VALUES('d',202,'{"receiptEnvironment":"${env.id}","state":"reconciling","intentId":"${id}"}');
        `);
        await recordPendingExecution(db, "trailing_stop", "BTC", "u", { quantOrderIntentId: id });
        const action = (await db.execute("SELECT * FROM ai_portfolio_actions")).rows[0];
        await reconcileExitReceipt(db, env.id, action, async () => true);
        await syncBusinessReceipts(db, client);
        await syncBusinessReceipts(db, client);
        const source = tp ? "native_take_profit" : "native_stop";
        const recovered = (await db.execute("SELECT * FROM ai_portfolio_actions")).rows[0];
        assert.equal(recovered.status, "settled");
        const manual = (await db.execute("SELECT * FROM dashboard_trade_receipts")).rows[0];
        assert.equal(manual.http, 200);
        for (const raw of [
          manual.response,
          recovered.receipt,
          (await db.execute("SELECT market_analysis FROM agent_decisions")).rows[0].market_analysis,
        ]) {
          const receipt = JSON.parse(String(raw));
          assert.equal(receipt.source, source);
          assert.equal(receipt.quantity, pool ? 8 : 12);
          assert.equal(receipt.orderId, "4");
          assert.equal(receipt.intentState, "unfilled");
        }
        assert.equal((await db.execute("SELECT status FROM midterm_trend_events")).rows[0].status, source);
        if (pool) {
          const peer = await nativeExitReceipt(db, env.id, id, "BTC", "v");
          assert.equal(peer?.quantity, 4);
          assert.equal(peer?.source, source);
        }
      }
      if (pool) {
        await assert.rejects(db.execute("UPDATE quant_pool_fill_allocations SET quantity=0"), /immutable/);
        await db.execute("UPDATE trades SET quantity=0 WHERE order_id='4'");
        await assert.rejects(operationalRecoveryProof(db, halt as any));
      }
    }
    console.log("PASS", kind);
  } finally {
    db.close();
  }
}
