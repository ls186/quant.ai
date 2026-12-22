import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { quantEnvironment } from "../../src/quant/environment";
import { auditDemoExecution, haltTiming, readAuditHealth } from "../../src/services/demoExecutionAudit";

process.env.EXCHANGE="binance";
process.env.BINANCE_USE_TESTNET="true";
const db=createClient({url:":memory:"});
const env=quantEnvironment();
const now=Date.now(), iso=new Date(now-1000).toISOString();
const halt={reason:"unknown_open_order:GPS",closeRequired:false,triggeredAt:iso,initialTriggeredAt:new Date(now-300000).toISOString()};
assert.equal(haltTiming(halt,now)?.overdue,true);
assert.equal(haltTiming({...halt,initialTriggeredAt:undefined},now)?.overdue,false);
assert.equal(haltTiming(null),null);
try {
  await db.executeMultiple(`
    CREATE TABLE system_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT);
    INSERT INTO system_config VALUES('quant:execution_environment','${JSON.stringify(env)}',NULL);
    CREATE TABLE positions(symbol,side,quantity,entry_price,sl_order_id,tp_order_id);
    CREATE TABLE tokenized_stock_contract_positions(symbol,side,quantity,entry_price,native_stop_order_id,metadata_json,status);
    INSERT INTO tokenized_stock_contract_positions VALUES('COINUSDT','short',0.13,97.29,'stop','{"nativeTpOrderId":"tp"}','OPEN');
    CREATE TABLE trades(symbol,order_id,quantity,price,type,side,status,timestamp);
    CREATE TABLE tokenized_stock_contract_trades(symbol,order_id,quantity,price,type,side,timestamp);
    INSERT INTO tokenized_stock_contract_trades VALUES('COINUSDT','42',0.13,97.29,'open','short','${iso}');
    CREATE TABLE quant_order_intents(symbol,order_id,status,environment,updated_at);
    INSERT INTO quant_order_intents VALUES('GPS','43','unfilled','${env.id}','${iso}');
    CREATE TABLE tokenized_stock_resting_orders AS SELECT * FROM quant_order_intents WHERE 0;
    CREATE TABLE llm_resting_orders AS SELECT * FROM quant_order_intents WHERE 0;
    CREATE TABLE tokenized_stock_contract_orders(contract,order_id,status,environment,created_at);
    CREATE TABLE ai_portfolio_actions(cycle_id,status,receipt,updated INTEGER);
    CREATE TABLE ai_portfolio_cycles(id,environment);
    CREATE TABLE tokenized_stock_contract_cycles(actions_json,status,environment,updated_at);
    INSERT INTO tokenized_stock_contract_cycles VALUES('[{"symbol":"COINUSDT","state":"filled","orderId":"42"}]','executed','${env.id}','${iso}');
  `);
  const client:any={
    getPositions:async()=>[{contract:"COIN_USDT",size:-0.13,entryPrice:97.29}],
    getPendingOrderRisk:async()=>["stop","tp"].map(id=>({id,contract:"COINUSDT",reduceOnly:true,kind:"conditional"})),
    getOrder:async()=>({id:"43",filled:"0",status:"cancelled"}),
    getExecutionFills:async(c:string)=>c==="COIN_USDT"?[0.07,0.06].map(quantity=>({quantity,price:97.29,side:"sell",orderId:"42"})):[]
  };
  const report=await auditDemoExecution(db,client,now);
  assert.equal(report?.status,"matched",JSON.stringify(report));
  assert.deepEqual(report?.counts,{positions:1,orders:1,fills:2,protections:2,zeroFill:1,receipts:1});
  assert.equal((await readAuditHealth(db,null)).execution.stale,false);
  await db.executeMultiple(`UPDATE tokenized_stock_contract_trades SET quantity=0.26;
    UPDATE tokenized_stock_contract_cycles SET actions_json=replace(actions_json,'filled','rejected');`);
  client.getPendingOrderRisk=async()=>[];
  client.getPositions=async()=>[];
  client.getOrder=async()=>({id:"43",filled:1,status:"finished"});
  const bad=await auditDemoExecution(db,client,now);
  assert.equal(bad?.status,"mismatch");
  assert.deepEqual(bad?.issues.map(i=>i.split(":")[0]).sort(),["equity_receipt","position","protection","protection","trade","zero_fill"]);
  client.getExecutionFills=async()=>{throw Error("offline")};
  const incomplete=await auditDemoExecution(db,client,now);
  assert.equal(incomplete?.status,"incomplete");
  assert(!incomplete?.issues.some(i=>i.startsWith("trade:")));
  process.env.BINANCE_USE_TESTNET="false";
  assert.equal(await auditDemoExecution(db,client),undefined);
  console.log("PASS demo execution audit");
} finally {db.close();}
