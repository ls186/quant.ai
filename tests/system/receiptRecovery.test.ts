import "./helpers/offlineTrading.mjs";
import {mkdtempSync} from "node:fs";
import {effectiveLocalStopPrice,readSoftStopLoss} from "../../src/quant/softStop";
import {tmpdir} from "node:os";
import {join} from "node:path";
import assert from "node:assert/strict";
import {createClient} from "@libsql/client";
import {CREATE_TABLES_SQL} from "../../src/database/schema";
import {initMidTermTrendStorage} from "../../src/services/midTermTrendEngine";
import {prepareQuantOrder,submitQuantOrder} from "../../src/quant/orderJournal";
import {recoverQuantOrders} from "../../src/quant/orderRecovery";
import {freezePositionPoolSnapshot,poolPositions} from "../../src/quant/positionPoolProof";
import {mockNativeStops} from "./helpers/protectiveStops";
import {settleTp1Stop} from "../../src/quant/tp1Settlement";
import {bindQuantEnvironment} from "../../src/quant/environment";
import {initQuantStorage} from "../../src/quant/storage";
Object.assign(process.env,{EXCHANGE:"binance",BINANCE_USE_TESTNET:"true",BINANCE_API_KEY:"offline",BINANCE_API_SECRET:"offline"});

async function exercise(mode:"zero"|"add"|"tp1"){
 const folder=mkdtempSync(join(tmpdir(),"receipts-"));
 const db=createClient({url:"file:"+join(folder,"test.db").replaceAll("\\","/")});
 try {
 await db.executeMultiple(CREATE_TABLES_SQL);
 await initMidTermTrendStorage(db);
 await initQuantStorage(db);
 const env=await bindQuantEnvironment(db,"testnet");
 const stamp=Date.now()-1000,contract="BTC_USDT";
 let submits=0,missing=true,remaining=0;
 let order={id:"101",contract,status:"finished",size:3,filled:mode==="zero"?0:2,fill_price:100};
 const entry={id:"01",orderId:"101",contract,positionSide:"long",side:"buy",quantity:2,price:100,fee:0.1,feeCurrency:"USDT",realizedPnl:0,timestamp:stamp};
 const fills=[entry];
 const query=async()=>{if(missing)throw Error("Binance GET /fapi/v1/order failed: 400 (code -2013)");return order;};
 const client:any={...mockNativeStops("stop-1"),placeOrder:async()=>{submits++;throw Error("ack lost");},
 getOrder:query,getOrderByClientId:query,getExecutionFills:async()=>fills,getOpenOrders:async()=>[],getOpenConditionalOrders:async()=>[],
 getContractInfo:async()=>({quantoMultiplier:1,priceTick:0.01,takerFeeRate:0.0005}),
 getPositions:async()=>remaining?[{contract,size:String(remaining),positionSide:"LONG",entryPrice:"100",markPrice:"100",leverage:"2"}]:[]};
 const common={execution:"testnet" as const,environmentId:env.id,symbol:"BTC"};
 const lost=async(id:string)=>{
   await assert.rejects(submitQuantOrder(db,client,id),/ack lost/);
   missing=true;
   assert.equal((await recoverQuantOrders(db,client))[0]?.status,"uncertain");
   missing=false;
 };
 const recover=async(status="completed")=>{
   const result=await recoverQuantOrders(db,client);
   assert.equal(result[0]?.status,status,JSON.stringify(result));
   assert.deepEqual(await recoverQuantOrders(db,client),[]);
 };
 const count=async()=>Number((await db.execute("SELECT count(*) n FROM trades")).rows[0].n);
 const id=await prepareQuantOrder(db,{...common,action:"open",request:{contract,size:3,price:101,tif:"ioc",expectedLeverage:2},
 context:{keltner:{setup:{side:"long",reason:"fixture",metrics:{adx14:25,er20:0.4,atr14:2,extensionAtr:0.1}} as any,
 effectiveRiskPct:1,equity:1000,available:800,fundingStats:null,barClose:stamp,leverage:2,tick:0.01,
 stopDist:5,multiplier:1,liveCount:0,expiresAt:Date.now()+30000}}});
 await lost(id);
 assert.equal(await count(),0);
 remaining=order.filled;
 await recover(remaining?"completed":"unfilled");
 assert.equal(await count(),remaining?1:0);
 assert.equal(submits,1);
 if (!remaining) return;
 const position=(await poolPositions(db,"BTC","long"))[0];
 assert.equal(position.stop_loss,95);
 assert.equal(position.quantity,2);
 if(mode==="add"){
   const pool=await freezePositionPoolSnapshot(db,client,[position]);
   const prepareAdd=()=>prepareQuantOrder(db,{...common,action:"open",request:{contract,size:2,price:0},
     context:{position,positionAddition:{version:1,reason:"dashboard_manual_add",manualRequestKey:"same-request",persistLayer:true,maxMargin:150,pool,expiresAt:Date.now()+60000}}});
   const add=await prepareAdd();
   order={...order,id:"102",size:2,filled:1};
   await lost(add);
   assert.equal(await count(),1);
   remaining=3;
   assert.equal((await recoverQuantOrders(db,client))[0]?.status,"uncertain");
   assert.equal(await count(),1);
   fills.push({...entry,id:"02",orderId:"102",quantity:1,fee:0.05,timestamp:Date.now()});
   await recover();
   await assert.rejects(prepareAdd(),/加仓请求已受理/);
   const added=(await db.execute("SELECT * FROM trades WHERE order_id='102'")).rows[0];
   assert.equal(added.quantity,1);assert.equal(added.fee,0.05);
   assert.equal((await poolPositions(db,"BTC","long"))[0].quantity,3);
 } else {
   const exitContext:any={source:"partial_profit_monitor",reason:"partial_profit",positionBasis:{positionUid:position.position_uid,side:"long"},
     metadata:{stage:"midterm_4h_tp1_2r",breakevenStopPrice:100.2,totalClosedPercent:50}};
   const close=await prepareQuantOrder(db,{...common,action:"close",request:{contract,size:-1,price:0,reduceOnly:true},
     context:{position,legacyClose:{side:"long",quantity:2,entryPrice:100,leverage:2,multiplier:1,partialClosedPercent:0},exitContext}});
   order={...order,id:"103",size:-1,filled:1,fill_price:110};
   await lost(close);
   remaining=1;
   await recover();
   // Binance keeps the exchange stop in place. The monitor uses the tighter local stop.
   const stopLayers=async(side:"long"|"short")=>{
     const row=(await poolPositions(db,"BTC",side))[0];
     return [row.stop_loss,readSoftStopLoss(row.intent_note),effectiveLocalStopPrice(side,Number(row.stop_loss),row.intent_note)];
   };
   assert.deepEqual(await stopLayers("long"),[95,100.2,100.2]);
   await db.execute("UPDATE positions SET stop_loss=102");
   await settleTp1Stop(db,exitContext,String(position.position_uid),1);
   assert.deepEqual(await stopLayers("long"),[102,102,102]);
   await db.execute("UPDATE positions SET side='short',stop_loss=105,intent_note='{\"manualProtection\":{\"stopLoss\":99}}'");
   exitContext.positionBasis.side="short";
   exitContext.metadata.breakevenStopPrice=99.8;
   await settleTp1Stop(db,exitContext,String(position.position_uid),1);
   assert.deepEqual(await stopLayers("short"),[105,99,99]);
 }
 assert.equal(submits,2);assert.equal(await count(),2);
 }finally{db.close();}
}
for (const mode of ["zero","tp1","add"] as const) await exercise(mode);
console.log("PASS R1-R3 delayed settlement, no duplicate submission, confirmed zero, partial fill, TP1 stop");
