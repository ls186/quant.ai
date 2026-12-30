import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { createClient } from "@libsql/client";
import { linkManualReceipt,manualReceipts } from "../../src/api/manualReceipts";
import { equityStatus, recordPendingExecution, syncBusinessReceipts } from "../../src/services/receiptSync";
import { cancelAllUnifiedManualOrders, verifyManualOrder } from "../../src/services/manualPositionOpsService";
import { quantEnvironment } from "../../src/quant/environment";

const env=quantEnvironment().id;
const db=createClient({url:process.env.DATABASE_URL!});
try {
  const app=new Hono();
  let sent=0;
  app.use("*",manualReceipts(db));
  app.post("/api/positions/test/reduce",async c=>{
    sent++;
    await linkManualReceipt("q1");
    await new Promise(resolve=>setTimeout(resolve,10));
    return c.json({success:false,state:"reconciling",intentId:"q1"},202);
  });
  const send=(n=1)=>app.request("/api/positions/test/reduce",{method:"POST",headers:{"Idempotency-Key":"test","Content-Type":"application/json"},body:JSON.stringify({n})});
  assert.deepEqual(await Promise.all([send(),send()].map(async r=>(await r).status)),[202,202]);
  assert.equal((await send(2)).status,409);
  assert.equal(sent,1);
  const order=(id:string)=>({id,contract:"BTC_USDT",size:10,status:"cancelled",filled:id==="partial"?4:id==="filled"?10:0});
  const client:any={
    getOpenOrders:async()=>["partial","filled","cancelled","missing","stop"].map(id=>({...order(id),order_type:id==="stop"?"stop_market":"limit"})),
    getOrder:async(id:string)=>{if(id==="missing")throw Error("-2013");return order(id);},
    cancelOrder:async(id:string)=>{assert.notEqual(id,"stop");if(id==="filled")throw Error("raced");}
  };
  const bulk=await cancelAllUnifiedManualOrders({db,client});
  assert.equal(bulk.success,false);
  assert.deepEqual([bulk.cancelledCount,bulk.filled.length,bulk.partial.length,bulk.pending.length,bulk.skippedProtectedCount],[1,1,1,1,1]);
  assert.equal((await cancelAllUnifiedManualOrders({db,client:{...client,getOpenOrders:async()=>{throw Error("timeout");}}})).state,"reconciling");
  assert.equal((await verifyManualOrder(client,"ETH_USDT","filled")).state,"reconciling");
  assert.equal((await verifyManualOrder({...client,getOrder:async()=>({id:"ack",contract:"BTC_USDT"})},"BTC_USDT","ack")).state,"reconciling");
  await db.executeMultiple(`
    CREATE TABLE quant_order_intents(client_order_id TEXT, environment TEXT, status TEXT, order_id TEXT, request_json TEXT);
    CREATE TABLE agent_decisions(id INTEGER PRIMARY KEY,timestamp TEXT,iteration INTEGER,market_analysis TEXT,decision TEXT,actions_taken TEXT,account_value REAL,positions_count INTEGER);
    CREATE TABLE midterm_trend_events(id TEXT,environment TEXT,status TEXT,reason TEXT,details_json TEXT);
    CREATE TABLE tokenized_stock_contract_orders(client_order_id TEXT,environment TEXT,status TEXT,order_id TEXT,observed_quantity REAL,request_json TEXT);
    CREATE TABLE tokenized_stock_contract_cycles(id TEXT,environment TEXT,status TEXT,actions_json TEXT,updated_at TEXT);
    CREATE TABLE IF NOT EXISTS system_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT);
    INSERT INTO quant_order_intents VALUES('q1','${env}','completed','order1','{"size":1}');
    INSERT INTO midterm_trend_events VALUES('exit','${env}','receipt_pending','','{"intentId":"q1"}');
    INSERT INTO tokenized_stock_contract_orders VALUES('s1','${env}','completed','eq1',1,'{"size":1}');
    INSERT INTO tokenized_stock_contract_cycles VALUES('c1','${env}','reconciling','[{"type":"open","state":"reconciling","intentId":"s1","success":false},{"type":"close","success":false,"state":"rejected"}]',null);
    INSERT INTO system_config(key,value) VALUES('audit:decision-dispatch:1','{"environment":"${env}","status":"completed","executions":[{"status":"reconciling","result":{"quantOrderIntentId":"q1"}}]}');`);
  await recordPendingExecution(db,"partial_profit","BTC","p1",{quantOrderIntentId:"q1"});
  await syncBusinessReceipts(db,client,"foreign");
  assert.equal((await send()).status,202);
  for(let i=0;i<2;i++)await syncBusinessReceipts(db,client);
  assert.equal((await send()).status,200);
  assert.equal(sent,1);
  const row=async(table:string)=>(await db.execute("SELECT * FROM "+table)).rows[0];
  assert.equal((await row("midterm_trend_events")).status,"reversal_exit");
  assert.equal(JSON.parse(String((await row("agent_decisions")).actions_taken))[0].status,"filled");
  assert.equal((await row("tokenized_stock_contract_cycles")).status,"partial");
  assert.equal(JSON.parse(String((await row("system_config")).value)).executions[0].status,"filled");
  const rejected = {type:"place_limit",success:false,state:"rejected"};
  for (const state of ["expired","open","failed"]) {
    assert.equal(equityStatus([{...rejected,state,success:state==="open"},rejected]),state==="open"?"resting":state);
  }
  const {closingOrderDeadline} = await import("../../src/marketDiscovery/equitySupply");
  for (const strategy of ["xsec_momentum","ibs_rsi2_daily"]) {
    assert.equal(closingOrderDeadline(strategy,Date.parse("2026-12-29T20:15:06Z")),Date.parse("2026-12-29T20:59:00Z"));
    assert.equal(closingOrderDeadline(strategy,Date.parse("2026-12-24T17:30:06Z")),Date.parse("2026-12-24T17:59:00Z"));
    assert.equal(closingOrderDeadline(strategy,Date.parse("2026-12-29T21:00:00Z")),0);
  }
  assert.equal(closingOrderDeadline("crypto_proxy_zscore",Date.now()),Infinity);
  assert.equal(equityStatus([{type:"open",success:true},{type:"close",success:false,state:"reconciling"}]),"reconciling");
  for(const state of ["expired","cancelled","unfilled","rejected","failed"]){
    assert.equal(equityStatus([{type:"place_limit",success:false,state}]),state);
  }
  assert.equal(equityStatus([{type:"place_limit",success:true,state:"partially_filled"}]),"partial");
  const liveFirst = {type:"place_limit", success:true, state:"open", intentId:"left"};
  const cancelFirst = {type:"cancel_limit", success:true, state:"cancelled", intentId:"left"};
  assert.equal(equityStatus([liveFirst, rejected, cancelFirst]),"cancelled");
  assert.equal(equityStatus([liveFirst, rejected, {...cancelFirst,intentId:"other"}]),"resting");
  assert.equal(equityStatus([liveFirst, rejected, {...cancelFirst,state:"reconciling",success:false}]),"reconciling");
  assert.equal(equityStatus([liveFirst, rejected, {...cancelFirst,state:"filled"}]),"partial");
  await db.executeMultiple(`
    CREATE TABLE tokenized_stock_resting_orders(id TEXT,environment TEXT,order_id TEXT,status TEXT,filled_quantity REAL,cancel_reason TEXT,updated_at TEXT,expires_at TEXT);
    INSERT INTO tokenized_stock_resting_orders VALUES('pltr','${env}','123','expired',0,'exchange_cancelled','2026-12-22T06:20:17Z','2026-12-22T06:20:12Z');
    INSERT INTO tokenized_stock_contract_cycles VALUES('old','${env}','failed','[{"type":"place_limit","intentId":"pltr","orderId":"123","state":"cancelled","success":false}]',null);
    INSERT INTO tokenized_stock_contract_cycles VALUES('other','${env}','failed','[{"type":"place_limit","intentId":"pltr","orderId":"124","state":"cancelled","success":false}]',null);
    INSERT INTO tokenized_stock_contract_cycles VALUES('new','${env}','resting','[{"type":"place_limit","intentId":"pltr","orderId":"123","state":"open","success":true}]',null);`);
  for(let i=0;i<2;i++)await syncBusinessReceipts(db,client);
  const statuses=(await db.execute("SELECT status FROM tokenized_stock_contract_cycles WHERE id!='c1' ORDER BY id")).rows;
  await db.execute({sql:"INSERT INTO tokenized_stock_contract_cycles VALUES('mixed',?,'failed',?,null)",
    args:[env,JSON.stringify([{type:"place_limit",intentId:"pltr",orderId:"123",state:"expired",success:false},rejected])]});
  await syncBusinessReceipts(db,client);
  assert.equal((await db.execute("SELECT status FROM tokenized_stock_contract_cycles WHERE id='mixed'")).rows[0].status,"expired");
  assert.deepEqual(statuses.map(r=>r.status),["expired","expired","failed"]);
  console.log("PASS business receipts");
}finally{db.close();}
