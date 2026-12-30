import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import type { ExecutionFill } from "../../src/services/executionFills";

Object.assign(process.env, { EXCHANGE: "binance", BINANCE_API_KEY: "offline", BINANCE_USE_TESTNET: "true" });
const { quantEnvironment } = await import("../../src/quant/environment");
const { reconcileLocalPositionsWithExchange, repairTradeReconciliationMismatch, ensureTradeReconciliationTable } = await import("../../src/utils/tradeReconciliation");
const { loadScalpLiveDailyLossUsdt, getShanghaiDayStartIso } = await import("../../src/quant/scalpLiveRisk");
const { initQuantStorage } = await import("../../src/quant/storage");
const env = quantEnvironment(), now = Date.now() - 60000;
const openFill: ExecutionFill = { id: "1", orderId: "entry", contract: "BTC_USDT", positionSide: "long", side: "buy", quantity: 2, price: 100, fee: 0.1, feeCurrency: "USDT", realizedPnl: 0, timestamp: now };
const exitFill: ExecutionFill = { ...openFill, id: "2", orderId: "native-stop", side: "sell", quantity: 1, price: 99, fee: 0.05, realizedPnl: -1, timestamp: now + 1000 };
async function fixture() {
  const folder = mkdtempSync(join(tmpdir(), "quant-fill-reconciliation-"));
  const db = createClient({ url: `file:${join(folder, "test.db").replaceAll("\\", "/")}` });
  await db.executeMultiple(CREATE_TABLES_SQL);
  await ensureTradeReconciliationTable(db);
  await db.execute({ sql: "INSERT INTO system_config(key,value,updated_at) VALUES('quant:execution_environment',?,?)", args: [JSON.stringify(env), new Date().toISOString()] });
  await db.execute({ sql: `INSERT INTO positions(position_uid,exchange,exchange_position_key,symbol,quantity,entry_price,current_price,liquidation_price,unrealized_pnl,leverage,side,entry_order_id,opened_at,time_horizon,risk_profile,source,opened_strategy,intent_note)
    VALUES('position','binance','binance:BTC:long','BTC',2,100,99,50,-2,20,'long','entry',?,'scalp','scalp','scanner','multi_quant:trend_pullback:v2',?)`,
    args: [new Date(now + 100).toISOString(), JSON.stringify({ multiQuant: { strategy: "trend_pullback", version: 2, signalId: "signal:test", environment: env, execution: "testnet" } })] });
  await db.execute({ sql: "INSERT INTO trades(order_id,symbol,position_uid,time_horizon,risk_profile,side,type,price,quantity,leverage,fee,timestamp,status) VALUES('entry','BTC','position','scalp','scalp','long','open',100,2,20,99,?,'filled')", args: [new Date(now).toISOString()] });
  let remaining = 1, fills = [openFill, exitFill];
  const client = { getPositions: async () => remaining ? [{ contract: "BTC_USDT", size: String(remaining), positionSide: "LONG", entryPrice: "100", markPrice: "99", leverage: "20" }] : [],
    getExecutionFills: async () => fills, getContractInfo: async () => ({ quantoMultiplier: 1 }) };
  return { db, client, setRemaining: (n: number) => { remaining = n; }, setFills: (f: ExecutionFill[]) => { fills = f; } };
}
// A prior-version GTX entry may be proven while still open. No synthetic exit.
{
  const f = await fixture();
  const {recoverRestingFillHistory} = await import("../../src/quant/restingFillHistory");
  await initQuantStorage(f.db);
  await f.db.executeMultiple(`
    CREATE TABLE llm_resting_orders(environment,contract,side,order_id,status,symbol,filled_quantity,created_at);
    INSERT INTO llm_resting_orders VALUES('${env.id}','BTC_USDT','long','entry','filled','BTC',2,'${new Date(now-1000).toISOString()}');
    UPDATE trades SET opened_strategy='midterm_4h_ema20_gtx',fee=0.1;
    UPDATE positions SET opened_strategy='midterm_4h_ema20_gtx',quantity=1;
  `);
  f.setFills([openFill]);
  await recoverRestingFillHistory(f.db,f.client,Date.now());
  assert.equal((await f.db.execute("SELECT * FROM quant_exchange_fills")).rows.length,0);
  await f.db.executeMultiple("UPDATE positions SET quantity=2; UPDATE quant_position_funding_checks SET checked_at=0;");
  for(let i=0;i<2;i++)await recoverRestingFillHistory(f.db,f.client,Date.now());
  const recovered=(await f.db.execute("SELECT type FROM quant_exchange_fills")).rows;
  assert.deepEqual(recovered.map(x=>x.type),["open"]);
  assert.equal((await f.db.execute("SELECT quantity FROM positions")).rows[0].quantity,2);
  f.db.close();
}
// Only independently matched, already-flat orders are eligible for historical repair.
{
  const f = await fixture();
  const { syncPositionFunding } = await import("../../src/quant/positionFunding");
  await initQuantStorage(f.db);
  await f.db.executeMultiple(`
    UPDATE system_config SET key='safety:execution_environment' WHERE key='quant:execution_environment';
    DELETE FROM positions;
    CREATE TABLE llm_resting_orders(environment,contract,side,order_id,status,symbol,filled_quantity,created_at);
    INSERT INTO llm_resting_orders VALUES('${env.id}','BTC_USDT','long','entry','filled','BTC',2,'${new Date(now-1000).toISOString()}');
    UPDATE trades SET opened_strategy='portfolio',fee=0.1;
    INSERT INTO trades(order_id,symbol,position_uid,time_horizon,risk_profile,side,type,price,quantity,leverage,fee,pnl,timestamp,status)
      VALUES('native-stop','BTC','position','scalp','scalp','long','close',99,2,20,0.2,-2.2,'${new Date(now+1000).toISOString()}','filled');
  `);
  const history = () => syncPositionFunding(f.db,{
    ...f.client, getFundingRateHistory: async () => [], getFundingPayments: async () => [],
    getPositionStatements: async () => [],
  });
  await history();
  assert.equal((await f.db.execute("SELECT * FROM quant_exchange_fills")).rows.length,0);
  assert.equal((await f.db.execute("SELECT * FROM quant_position_funding_checks WHERE last_error IS NOT NULL")).rows.length,1);
  await f.db.execute("UPDATE quant_position_funding_checks SET checked_at=0");
  f.setFills([openFill,{...exitFill,quantity:2,fee:0.1,realizedPnl:-2}]);
  await history();
  await history();
  assert.equal((await f.db.execute("SELECT * FROM quant_exchange_fills")).rows.length,2);
  assert.equal((await f.db.execute("SELECT * FROM trades")).rows.length,2);
  f.db.close();
}
// A resting position opened before fill persistence, including Gate-style fills without realizedPnl.
for (const strategy of ["portfolio","midterm_4h_ema20_gtx","llm_resting_limit"]) {
  const f = await fixture();
  const { dayLoss } = await import("../../src/portfolio/loss");
  const { hasRecentQuantOpen } = await import("../../src/quant/testnetCadence");
  await f.db.executeMultiple(`
    UPDATE system_config SET key='safety:execution_environment' WHERE key='quant:execution_environment';
    UPDATE positions SET opened_strategy='${strategy}',intent_note='',risk_profile='medium_term';
    UPDATE trades SET opened_strategy='${strategy}',risk_profile='medium_term',fee=0.1;
    CREATE TABLE llm_resting_orders(environment,contract,side,order_id,status,symbol,filled_quantity,created_at);
    INSERT INTO llm_resting_orders VALUES('${env.id}','BTC_USDT','long','entry','filled','BTC',2,'${new Date(now-300000).toISOString()}');
  `);
  const run = () => reconcileLocalPositionsWithExchange({ dbClient: f.db, exchangeClient: f.client });
  const first = { ...exitFill, realizedPnl: undefined };
  f.setFills([openFill,first]);
  const result = (await run())[0];
  assert.equal(result.repaired,true,result.reason);
  assert.equal(await hasRecentQuantOpen(f.db,env.id,now-1),false);
  f.setRemaining(0);
  f.setFills([openFill,first,{...first,id:"3",timestamp:now+2000}]);
  if (strategy === "portfolio") {
    await f.db.execute("CREATE TRIGGER reject_fill BEFORE INSERT ON quant_exchange_fills BEGIN SELECT RAISE(ABORT,'fixture'); END");
    assert.equal((await run())[0].repaired,false);
    assert.equal((await f.db.execute("SELECT quantity FROM positions")).rows[0].quantity,1);
    assert.equal((await f.db.execute("SELECT quantity FROM trades WHERE type='close'")).rows[0].quantity,1);
    await f.db.execute("DROP TRIGGER reject_fill");
  }
  assert.equal((await run())[0].repaired,true);
  assert.equal((await f.db.execute("SELECT * FROM positions")).rows.length,0);
  assert.equal((await f.db.execute("SELECT * FROM quant_exchange_fills")).rows.length,3);
  const closed = (await f.db.execute("SELECT quantity,pnl FROM trades WHERE type='close'")).rows;
  assert.equal(closed.length,1);
  assert.equal(closed[0].quantity,2);
  assert(Math.abs(Number(closed[0].pnl)+2.2)<1e-8);
  assert(Math.abs(await dayLoss(f.db, env.id, now+2000)-2.2)<1e-8);
  f.db.close();
}

{
  const f = await fixture();
  const run = () => reconcileLocalPositionsWithExchange({ dbClient: f.db, exchangeClient: f.client });
  assert.equal((await run())[0].repaired, true);
  assert.equal(Number((await f.db.execute("SELECT quantity FROM positions")).rows[0].quantity), 1);
  assert.equal(Number((await f.db.execute("SELECT pnl FROM trades WHERE type='close'")).rows[0].pnl), -1.1);
  assert.equal(Number((await f.db.execute("SELECT fee FROM trades WHERE type='open'")).rows[0].fee), 0.1);
  await run(); assert.equal((await f.db.execute("SELECT * FROM trades WHERE type='close'")).rows.length, 1);
  // Same exchange order acquires another fill, including a rebate; one order row, both unique fills.
  f.setRemaining(0); f.setFills([openFill, exitFill, { ...exitFill, id: "3", price: 98, realizedPnl: -2, fee: -0.01, timestamp: now + 2000 }]);
  assert.equal((await run())[0].repaired, true);
  assert.equal((await f.db.execute("SELECT * FROM positions")).rows.length, 0);
  const trades = (await f.db.execute("SELECT * FROM trades WHERE type='close'")).rows;
  assert.equal(trades.length, 1); assert.equal(Number(trades[0].quantity), 2); assert(Math.abs(Number(trades[0].pnl) + 3.14) < 1e-9);
  assert.equal((await f.db.execute("SELECT * FROM quant_exchange_fills")).rows.length, 3);
  const event = (await f.db.execute("SELECT * FROM quant_events WHERE status='closed'")).rows[0];
  assert.deepEqual(JSON.parse(String(event.payload)).fillIds, ["2", "3"]);
  const daily = await loadScalpLiveDailyLossUsdt(async s => ({ rows: (await f.db.execute(s as any)).rows as any }));
  assert(Math.abs(daily - 3.14) < 1e-9);
  await run(); assert.equal((await f.db.execute("SELECT * FROM trades WHERE type='close'")).rows.length, 1);
  f.db.close();
}
{
  const f = await fixture(), day = Date.parse(getShanghaiDayStartIso(new Date()));
  await f.db.execute({ sql: "UPDATE positions SET opened_at=?", args: [new Date(day - 10000).toISOString()] });
  f.setRemaining(0);
  f.setFills([{ ...openFill, timestamp: day - 11000 }, { ...exitFill, timestamp: day - 1 },
    { ...exitFill, id: "3", price: 98, realizedPnl: -2, fee: -0.01, timestamp: day + 1000 }]);
  assert.equal((await reconcileLocalPositionsWithExchange({ dbClient: f.db, exchangeClient: f.client }))[0].repaired, true);
  const daily = await loadScalpLiveDailyLossUsdt(async s => ({ rows: (await f.db.execute(s as any)).rows as any }));
  assert(Math.abs(daily - 1.99) < 1e-9, "Only today's cash loss is debited: yesterday's opening commission must not move to today's close");
  f.db.close();
}
// Missing history, foreign-account attribution, extra opens, bad PnL and changing snapshots must not erase evidence.
for (const scenario of ["missing", "foreign", "external-add", "recorded-add", "pnl", "fee-asset", "moving", "conflicting-fill",
  "stored-pnl", "stored-order", "stored-time", "stored-profile", "stored-type"] as const) {
  const f = await fixture(); f.setRemaining(0);
  const full = { ...exitFill, quantity: 2, realizedPnl: -2 };
  f.setFills([openFill, full]);
  if (scenario === "missing") f.setFills([openFill]);
  if (scenario === "foreign") await f.db.execute("UPDATE positions SET intent_note=json_set(intent_note,'$.multiQuant.environment.id','another-account')");
  if (scenario === "external-add") f.setFills([openFill, full, { ...openFill, id: "4", orderId: "manual", timestamp: now + 3000 }]);
  if (scenario === "recorded-add") {
    await f.db.execute({sql:"INSERT INTO trades(order_id,symbol,position_uid,time_horizon,risk_profile,side,type,price,quantity,leverage,fee,timestamp,status) VALUES('known-add','BTC','position','scalp','scalp','long','open',100,2,20,99,?,'filled')",args:[new Date(now+500).toISOString()]});
    await f.db.execute("UPDATE positions SET quantity=4");
    f.setFills([openFill,{...openFill,id:"4",orderId:"known-add",timestamp:now+500},{...full,quantity:4,realizedPnl:-4}]);
  }
  if (scenario === "pnl") f.setFills([openFill, { ...full, realizedPnl: -50 }]);
  if (scenario === "fee-asset") f.setFills([openFill, { ...full, feeCurrency: "BNB" }]);
  if (scenario === "moving") { let calls = 0; f.client.getPositions = async () => ++calls === 1 ? [] : [{ contract: "BTC_USDT", size: "0.5", positionSide: "LONG", entryPrice: "100", markPrice: "99", leverage: "20" }]; }
  if (scenario === "conflicting-fill") f.setFills([openFill, { ...full, id: "1" }]);
  if (scenario.startsWith("stored-")) {
    // Legacy import: receipt matches, but a denormalized accounting field is wrong.
    await initQuantStorage(f.db);
    await f.db.execute({sql:"INSERT INTO quant_exchange_fills VALUES(?,?,?,?,?,?,?,?,?,?)",args:[env.id,"BTC_USDT",openFill.id,"position",
      scenario==="stored-order"?"wrong":openFill.orderId,JSON.stringify(openFill),scenario==="stored-time"?now-1:now,
      scenario==="stored-profile"?"other":"scalp",scenario==="stored-type"?"close":"open",scenario==="stored-pnl"?99:null]});
  }
  const r = await reconcileLocalPositionsWithExchange({ dbClient: f.db, exchangeClient: f.client });
  assert.equal(r[0].repaired, false, scenario); assert.equal(r[0].action, "noop", scenario);
  assert.equal((await f.db.execute("SELECT * FROM positions")).rows.length, 1, scenario);
  assert.equal((await f.db.execute("SELECT * FROM trades WHERE type='close'")).rows.length, 0, scenario);
  assert.equal(Number((await f.db.execute("SELECT fee FROM trades WHERE type='open'")).rows[0].fee), 99, "Failed settlement must roll back all writes");
  assert.equal((await f.db.execute("SELECT * FROM system_config WHERE key='safety:account_halt'")).rows.length, 1, scenario);
  f.db.close();
}
{
  const f = await fixture(); f.setRemaining(0);
  await f.db.execute("UPDATE positions SET side='short',exchange_position_key='binance:BTC:short'");
  await f.db.execute("UPDATE trades SET side='short'");
  f.setFills([{ ...openFill, side: "sell", positionSide: "short" },
    { ...exitFill, side: "buy", positionSide: "short", quantity: 2, price: 101, realizedPnl: -2 }]);
  assert.equal((await reconcileLocalPositionsWithExchange({ dbClient: f.db, exchangeClient: f.client }))[0].repaired, true);
  assert(Math.abs(Number((await f.db.execute("SELECT pnl FROM trades WHERE type='close'")).rows[0].pnl) + 2.15) < 1e-9);
  f.db.close();
}
{
  const f = await fixture(); f.setRemaining(0);
  await f.db.execute("INSERT INTO positions(position_uid,exchange,exchange_position_key,symbol,quantity,entry_price,current_price,liquidation_price,unrealized_pnl,leverage,side,entry_order_id,opened_at) VALUES('other','binance','binance:BTC:long','BTC',1,100,100,0,0,20,'long','other',datetime('now'))");
  const before=(await f.db.execute("SELECT * FROM positions ORDER BY position_uid")).rows;
  const result = await reconcileLocalPositionsWithExchange({ dbClient: f.db, exchangeClient: f.client });
  assert.equal(result[0].repaired, false); assert.match(result[0].reason, /全平合并仓缺少成员或成交查询能力/);
  assert.deepEqual((await f.db.execute("SELECT * FROM positions ORDER BY position_uid")).rows,before);
  assert.equal((await f.db.execute("SELECT * FROM trades WHERE type='close'")).rows.length,0);
  assert.equal((await f.db.execute("SELECT * FROM system_config WHERE key='safety:account_halt'")).rows.length,1);
  f.db.close();
}
{
  // The mismatch-repair path must use the same settlement guard, not its old direct DELETE.
  const f = await fixture(); f.setRemaining(0); f.setFills([]);
  const repair = await repairTradeReconciliationMismatch({ dbClient: f.db, exchangeClient: f.client,
    reconciliation: { id: 1, orderId: "unknown", symbol: "BTC", side: "long", type: "close", internalOrderStatus: "filled", dbTradeStatus: "filled",
      exchangePositionStatus: "closed", exchangePositionSize: 0, localPositionStatus: "open", localPositionSize: 2, details: {}, createdAt: new Date().toISOString() } });
  // Schema for trade_reconciliations is initialized by the regular scanner in production.
  assert.equal(repair.repaired, false);
  f.db.close();
}
{
  // Multi-level fills on low-price contracts (e.g. 1000PEPE tick 1e-7): Binance order avgPrice
  // rounds to priceTick while userTrades weighted avg retains full precision (up to 0.5 * priceTick diff).
  const f = await fixture();
  await f.db.execute("UPDATE positions SET symbol='1000PEPE', exchange_position_key='binance:1000PEPE:long', quantity=29132, entry_price=0.0037687, leverage=2");
  await f.db.execute("UPDATE trades SET symbol='1000PEPE', quantity=29132, price=0.0037687, leverage=2");
  const pepeClient = {
    getPositions: async () => [],
    getContractInfo: async () => ({ quantoMultiplier: 1, priceTick: 0.0000001 }),
    getExecutionFills: async (): Promise<ExecutionFill[]> => [
      { id: "p1", orderId: "entry", contract: "1000PEPE_USDT", positionSide: "long", side: "buy", quantity: 17234, price: 0.0037687, fee: 0.03247487, feeCurrency: "USDT", realizedPnl: 0, timestamp: now },
      { id: "p2", orderId: "entry", contract: "1000PEPE_USDT", positionSide: "long", side: "buy", quantity: 11898, price: 0.0037688, fee: 0.02242057, feeCurrency: "USDT", realizedPnl: 0, timestamp: now + 1 },
      { id: "p3", orderId: "exit", contract: "1000PEPE_USDT", positionSide: "long", side: "sell", quantity: 29132, price: 0.0038000, fee: 0.0553508, feeCurrency: "USDT", realizedPnl: (0.0038000 - 0.003768740841686118) * 29132, timestamp: now + 2000 },
    ],
  };
  const ok = await reconcileLocalPositionsWithExchange({ dbClient: f.db, exchangeClient: pepeClient });
  assert.equal(ok[0].repaired, true, `Half-tick avgPrice rounding must reconcile cleanly: ${ok[0].reason}`);
  f.db.close();

  // Deviation exceeding half-tick (> 1 tick) must still fail closed and halt.
  const fBad = await fixture();
  await fBad.db.execute("UPDATE positions SET symbol='1000PEPE', exchange_position_key='binance:1000PEPE:long', quantity=29132, entry_price=0.0037685, leverage=2");
  await fBad.db.execute("UPDATE trades SET symbol='1000PEPE', quantity=29132, price=0.0037685, leverage=2");
  const bad = await reconcileLocalPositionsWithExchange({ dbClient: fBad.db, exchangeClient: pepeClient });
  assert.equal(bad[0].repaired, false);
  assert.match(bad[0].reason, /开仓成交与本地剩余成本不一致/);
  fBad.db.close();
}
console.log("PASS fill-backed partial/native settlement, repeated batches, transaction rollback, attribution and day-loss accounting");
process.exit(0);
