import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { reconcileExitReceipt } from "../../src/portfolio/recovery";

const db = createClient({url:":memory:"});
try {
  await db.executeMultiple(`
    CREATE TABLE ai_portfolio_actions(cycle_id,target,action,intent_id,status,receipt,updated);
    CREATE TABLE ai_portfolio_cycles(id,environment,status,updated);
    CREATE TABLE quant_order_intents(client_order_id,environment,action,context_json,order_id,symbol,status);
    CREATE TABLE trades(position_uid,order_id,type,status,symbol,quantity,price,pnl,fee);
    INSERT INTO ai_portfolio_cycles VALUES('cycle','demo','check_required',0);
    INSERT INTO ai_portfolio_actions VALUES('cycle','position:uid','reduce','intent','check_required','{"reasonCode":"receipt_pending"}',0);
    INSERT INTO quant_order_intents VALUES('intent','demo','close','{"position":{"position_uid":"uid"}}','334429922','LUNA2','uncertain');
    INSERT INTO trades VALUES('uid','334429922','close','filled','LUNA2',2489,0.02782,-3.33,0.042);
  `);
  const read = async () => (await db.execute("SELECT * FROM ai_portfolio_actions")).rows[0];
  const pending = await read();
  const run = (env="demo",safe=true) => reconcileExitReceipt(db,env,pending,async uid=>safe && uid==="uid");
  await run();
  assert.equal((await read()).status,"check_required");
  await db.execute("UPDATE quant_order_intents SET status='completed'");
  await run("other");
  await run("demo",false);
  await db.execute("UPDATE trades SET quantity=0");
  await run();
  assert.equal((await read()).status,"check_required");
  await db.execute("UPDATE trades SET quantity=2489");
  await run();
  const row = await read();
  assert.equal(row.status,"settled");
  assert.equal(JSON.parse(String(row.receipt)).quantity,2489);
  assert.equal(JSON.parse(String(row.receipt)).reasonCode,undefined,"Settled exit receipt must clear stale receipt_pending reasonCode");
  assert.equal((await db.execute("SELECT status FROM ai_portfolio_cycles")).rows[0].status,"reviewed");
  await run();
  assert.deepEqual(await read(),row);
  await db.execute("UPDATE ai_portfolio_actions SET status='check_required',receipt='{}'");
  await db.execute("UPDATE quant_order_intents SET status='unfilled'");
  await run();
  assert.equal((await read()).status,"rejected");
  await db.execute("CREATE TABLE quant_events(id,symbol,status,payload)");
  await db.execute("UPDATE ai_portfolio_cycles SET status='check_required'");
  await db.execute("UPDATE ai_portfolio_actions SET status='check_required',receipt='{}'");
  await db.execute("UPDATE quant_order_intents SET status='unfilled',order_id=NULL");
  await run();
  assert.equal((await read()).status,"rejected");
  assert.equal((await db.execute("SELECT status FROM ai_portfolio_cycles")).rows[0].status,"failed");

  // P0-2 regression: submitQuantOrder must honor manualOpen.expiresAt and throw OrderNotSubmittedError (aborted, never uncertain) when expired.
  const { CREATE_TABLES_SQL } = await import("../../src/database/schema");
  const { prepareQuantOrder, submitQuantOrder } = await import("../../src/quant/orderJournal");
  const { OrderNotSubmittedError } = await import("../../src/services/orderSubmissionError");
  Object.assign(process.env, { EXCHANGE: "binance", BINANCE_USE_TESTNET: "true", BINANCE_API_KEY: "fixture" });
  const jdb = createClient({ url: ":memory:" });
  try {
    await jdb.executeMultiple(CREATE_TABLES_SQL);
    const expiredId = await prepareQuantOrder(jdb, {
      execution: "testnet",
      symbol: "BTC",
      action: "open",
      request: { contract: "BTC_USDT", size: 1, price: 100, tif: "ioc" },
      context: {
        manualOpen: {
          version: 1,
          symbol: "BTC",
          side: "long",
          leverage: 2,
          multiplier: 1,
          requestedMargin: 50,
          maxMargin: 100,
          expiresAt: Date.now() - 1000,
        } as any,
      },
    });
    await assert.rejects(
      () => submitQuantOrder(jdb, { getOpenConditionalOrders: async () => [], placeOrder: async (req: any) => { await req.beforeSend?.(); return { id: "never" }; } }, expiredId),
      (err: unknown) => err instanceof OrderNotSubmittedError,
    );
    assert.equal(
      (await jdb.execute({ sql: "SELECT status FROM quant_order_intents WHERE client_order_id=?", args: [expiredId] })).rows[0].status,
      "aborted",
      "Expired manualOpen must abort before submit instead of marking uncertain",
    );
  } finally {
    jdb.close();
  }
} finally { db.close(); }
