import "./helpers/offlineTrading.mjs";
import { binancePendingOrderRisk } from "../../src/services/pendingOrderRisk";
import { BinanceClient } from "../../src/services/binanceClient";
import { GateClient } from "../../src/services/gateClient";
import { OkxClient } from "../../src/services/okxClient";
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
    CREATE TABLE tokenized_stock_contract_positions(symbol,side,quantity,entry_price,native_stop_order_id,metadata_json,status,stop_loss,take_profit);
    INSERT INTO tokenized_stock_contract_positions VALUES('COINUSDT','short',0.13,97.29,'stop','{"nativeTpOrderId":"tp"}','OPEN',100.88,93.26);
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
  const algo = (symbol:string, algoId:string, triggerPrice:number, tp=false) => ({
    symbol, algoId, triggerPrice, closePosition:true, side:"BUY", positionSide:"SHORT", algoStatus:"NEW",
    orderType:tp?"TAKE_PROFIT_MARKET":"STOP_MARKET",
  });
  for (const [prototype, sample] of [
    [BinanceClient.prototype,algo("UBUSDT","101",0.06547,true)],
    [GateClient.prototype,{id:"102",status:"open",order_type:"close-short-position",initial:{contract:"UB_USDT",size:0},trigger:{rule:2,price:"0.06547"}}],
    [OkxClient.prototype,{algoId:"103",instId:"UB-USDT-SWAP",posSide:"short",side:"buy",reduceOnly:true,triggerPxType:"mark",triggerPx:"0.06547",state:"live"}],
  ] as const) {
    const adapter = Object.create(prototype);
    const lookup = (rows:unknown[]) => {
      adapter.request = adapter.signedFetch = async () => rows;
      return adapter.findNativeTakeProfit("UB_USDT","short");
    };
    assert.equal(await lookup([]),null);
    assert.equal((await lookup([sample])).triggerPrice,0.06547);
    await assert.rejects(lookup([sample,sample]));
    await assert.rejects(lookup([{...sample,triggerPrice:0,triggerPx:0,trigger:{rule:2,price:"0"}}]));
  }
  const orders=[algo("COINUSDT","stop",100.88),algo("COINUSDT","tp",93.26,true)];
  const client:any={
    getPositions:async()=>[{contract:"COIN_USDT",size:-0.13,entryPrice:97.29}],
    getPendingOrderRisk:async()=>binancePendingOrderRisk(async path=>path.includes("Algo")?orders:[]),
    getOrder:async()=>({id:"43",filled:"0",status:"cancelled"}),
    getExecutionFills:async(c:string)=>c==="COIN_USDT"?[0.07,0.06].map(quantity=>({quantity,price:97.29,side:"sell",orderId:"42"})):[]
  };
  const report=await auditDemoExecution(db,client,now);
  assert.equal(report?.status,"matched",JSON.stringify(report));
  assert.deepEqual(report?.counts,{positions:1,orders:1,fills:2,protections:2,zeroFill:1,receipts:1});
  assert.equal((await readAuditHealth(db,null)).execution.stale,false);
  // Same ledger for AI, quant and manual. Legacy IDs can be empty or stale after replacement.
  const coin=client.getPositions;
  client.getPositions=async()=>[...await coin(),{contract:"UB_USDT",size:-12871,entryPrice:0.07648}];
  await db.execute("INSERT INTO positions VALUES('UB','short',12871,0.07648,NULL,'old')");
  const pointer=async (kind:string,id:string,price:number,extra={})=>db.execute({
    sql:"INSERT OR REPLACE INTO system_config VALUES(?,?,NULL)",
    args:[`safety:native_${kind}:UB_USDT:short`,JSON.stringify({environment:env.id,contract:"UB_USDT",side:"short",id,price,...extra})]
  });
  await pointer("tp","ubtp",0.06547);
  await pointer("stop","ubsl",0.08015,{retiredIds:["old"]});
  const sl=algo("UBUSDT","ubsl",0.08015);
  orders.push(sl,algo("UBUSDT","ubtp",0.06547,true));
  // Multi-fill orders where Binance avgPrice rounds to 7 decimals (e.g. 0.0639283 vs exact VWAP 0.06392829268...)
  // must reconcile cleanly, while real tick-level deviations must still flag a trade mismatch.
  const bsbAdapter = Object.create(BinanceClient.prototype);
  const bsbReceipt = bsbAdapter.normalizeOrderReceipt({
    symbol: "BSBUSDT", orderId: 125557900, clientOrderId: "qf7de3cf1aaf8766968182ad0",
    side: "SELL", status: "FILLED", origQty: "287", executedQty: "287",
    avgPrice: "0.0639283", cumQuote: "18.3474200", price: "0", type: "MARKET",
    positionSide: "BOTH", reduceOnly: true, time: now,
  });
  assert.equal(Number(bsbReceipt.fill_price), 18.34742 / 287);
  await db.execute(`INSERT INTO trades VALUES('BSB','125557900',287,0.0639283,'close','long','filled','${iso}')`);
  const prevFills = client.getExecutionFills;
  client.getExecutionFills = async (c: string) => c === "BSB_USDT" ? [
    { quantity: 87, price: 0.06394, side: "sell", orderId: "125557900" },
    { quantity: 88, price: 0.06394, side: "sell", orderId: "125557900" },
    { quantity: 112, price: 0.06391, side: "sell", orderId: "125557900" },
  ] : prevFills(c);
  assert.equal((await auditDemoExecution(db, client, now))?.status, "matched");
  await db.execute("UPDATE trades SET price=0.06394 WHERE order_id='125557900'");
  assert.deepEqual((await auditDemoExecution(db, client, now))?.issues, ["trade:BSB_USDT:125557900"]);
  await db.execute("DELETE FROM trades WHERE order_id='125557900'");
  client.getExecutionFills = prevFills;

  // 24h window-edge skew: trade filled 5s before the 24h cutoff while its portfolio action settled 5s after
  // must reconcile against the receipt lookback buffer without polluting the 24h exchange-fill ledger.
  const edgeTradeIso = new Date(now - 86400000 - 5000).toISOString();
  const edgeActionUpdated = now - 86400000 + 5000;
  await db.execute(`INSERT INTO trades VALUES('ACU','195507171',13371,0.0813,'open','long','filled','${edgeTradeIso}')`);
  await db.execute({ sql: "INSERT INTO ai_portfolio_cycles VALUES('cyc-edge',?)", args: [env.id] });
  await db.execute({
    sql: "INSERT INTO ai_portfolio_actions VALUES('cyc-edge','settled',?,?)",
    args: [JSON.stringify({ orderId: "195507171", quantity: 13371 }), edgeActionUpdated],
  });
  assert.equal((await auditDemoExecution(db, client, now))?.status, "matched");
  await db.execute("DELETE FROM ai_portfolio_actions WHERE cycle_id='cyc-edge'");
  await db.execute("DELETE FROM ai_portfolio_cycles WHERE id='cyc-edge'");
  await db.execute("DELETE FROM trades WHERE order_id='195507171'");

  const fixed=await auditDemoExecution(db,client,now);
  assert.equal(fixed?.status,"matched",JSON.stringify(fixed));
  assert.equal(fixed?.counts.protections,4);
  orders.push(algo("UBUSDT","old",0.081));
  assert.deepEqual((await auditDemoExecution(db,client,now))?.issues,["untracked_protection:UB_USDT:old"]);
  orders.pop();
  for(const change of [{positionSide:"LONG",side:"SELL"},{orderType:"TAKE_PROFIT_MARKET"},
    {triggerPrice:0.09},{algoStatus:"CANCELED"},{closePosition:false},{symbol:"OTHERUSDT"}]){
    orders[2]={...sl,...change};
    assert((await auditDemoExecution(db,client,now))?.issues.includes("protection:UB_USDT:sl"));
  }
  orders[2]=sl;
  for(const extra of [{environment:"foreign"},{side:"long"},{contract:"OTHER_USDT"},{cleanupPending:true},{retiredIds:["ubsl"]}]){
    await pointer("stop","ubsl",0.08015,extra);
    assert.deepEqual((await auditDemoExecution(db,client,now))?.issues,["protection:UB_USDT:sl"]);
  }
  await pointer("stop","ubsl",0.08015);
  orders.pop();
  assert.deepEqual((await auditDemoExecution(db,client,now))?.issues,["protection:UB_USDT:tp"]);
  client.getPositions=coin;
  await db.execute("DELETE FROM positions");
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
