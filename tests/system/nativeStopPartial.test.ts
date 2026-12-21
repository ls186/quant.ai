import {dayLoss} from "../../src/portfolio/loss";
import "./helpers/safetyPreload.mjs";
import assert from "node:assert/strict";
import {createClient} from "@libsql/client";
import {CREATE_TABLES_SQL} from "../../src/database/schema";
import {initQuantStorage} from "../../src/quant/storage";
import {initNativeProtectionJournal} from "../../src/services/nativeProtectionJournal";
import {quantEnvironment} from "../../src/quant/environment";
import {OrderLookupNotFoundError} from "../../src/services/orderLookupNotFound";
import {recoverNativeCloseRace} from "../../src/quant/nativeCloseRaceRecovery";
import {recordPendingExecution,syncBusinessReceipts} from "../../src/services/receiptSync";
const db=createClient({url:process.env.DATABASE_URL!});
const env=quantEnvironment().id, t=Date.now()-600000,contract="LUNA2_USDT",id="q"+"1".repeat(24);
const iso=(ms:number)=>new Date(t+ms).toISOString();
try{
await db.executeMultiple(CREATE_TABLES_SQL);
await initQuantStorage(db);
await initNativeProtectionJournal(db);
await db.executeMultiple(`
INSERT INTO positions(position_uid,exchange,symbol,quantity,entry_price,current_price,liquidation_price,unrealized_pnl,leverage,side,entry_order_id,opened_at,opened_strategy)
VALUES('uid','binance','LUNA2',7465,0.02914,0.02782,0,0,2,'long','1','${iso(0)}','portfolio');
INSERT INTO trades(order_id,symbol,position_uid,side,type,price,quantity,leverage,timestamp,status)
VALUES('1','LUNA2','uid','long','open',0.02914,9954,2,'${iso(0)}','filled'),('2','LUNA2','uid','long','close',0.02782,2489,2,'${iso(1000)}','filled');
INSERT INTO native_protection_intents VALUES('stop','${env}','${contract}','long',0.02685,${t},'algo','verified',${t});
INSERT INTO system_config(key,value,updated_at) VALUES('safety:account_halt','{"reason":"unknown_close_order:LUNA2:${id}","triggeredAt":"${iso(4100)}","closeRequired":false}','${iso(4100)}');
`);
const position=(await db.execute("SELECT * FROM positions")).rows[0];
const ctx={position,legacyClose:{quantity:7465,side:"long",entryPrice:.02914,leverage:2,multiplier:1,partialClosedPercent:25}};
await db.execute({sql:"INSERT INTO quant_order_intents(client_order_id,environment,execution,symbol,action,status,request_json,context_json,created_at,updated_at) VALUES(?,?,'testnet','LUNA2','close','uncertain',?,?,?,?)",args:[id,env,JSON.stringify({contract,size:-7465,reduceOnly:true,price:0,clientOrderId:id}),JSON.stringify(ctx),iso(4000),iso(4100)]});
const intent=(await db.execute("SELECT * FROM quant_order_intents")).rows[0] as any;
const missing=new OrderLookupNotFoundError("binance",contract,id);
const fills=[9954,2489,7465].map((quantity,i)=>({id:String(i+1),orderId:String(i+1),contract,quantity,side:i?"sell":"buy",positionSide:"long",timestamp:t+i*1000,price:[.02914,.02782,.02642][i],fee:.01,feeCurrency:"USDT"}));
const client:any={getExecutionFills:async()=>fills,getContractInfo:async()=>({quantoMultiplier:1}),
getOrder:async()=>({contract,id:"3",size:-7465,filled:7465,status:"filled",positionSide:"long",clientOrderId:"stop",orderType:"market",closePosition:true,reduceOnly:true}),
getProtectiveStop:async()=>({id:"algo",contract,side:"long",active:false,closeAll:true,markPrice:true,stopMarket:true,reduceOnly:true,execution:{orderId:"3",clientOrderId:"stop",quantity:7465,triggeredAt:t+2000}}),
getOpenOrders:async()=>[],getOpenConditionalOrders:async()=>[],getPositions:async()=>[],getOrderByClientId:async()=>{throw missing}};
await recordPendingExecution(db,"stop_loss","LUNA2","uid",{quantOrderIntentId:id});
const recover=()=>recoverNativeCloseRace(db,client,intent,missing);
await db.execute("UPDATE trades SET quantity=2488 WHERE order_id='2'");
await assert.rejects(recover,/历史成交/);
await db.execute("UPDATE trades SET quantity=2489,pnl=-3.3276834815 WHERE order_id='2'");
assert.equal(await recover(),true);
await syncBusinessReceipts(db,client);
assert.equal((await db.execute("SELECT * FROM positions")).rows.length,0);
assert.equal((await db.execute("SELECT * FROM trades")).rows.length,3);
assert.equal((await db.execute("SELECT status FROM quant_order_intents")).rows[0].status,"unfilled");
assert.match(String((await db.execute("SELECT decision FROM agent_decisions")).rows[0].decision),/原生止损已成交/);
assert.equal((await db.execute("SELECT * FROM system_config WHERE key='safety:account_halt'")).rows.length,1);
// A legacy entry has no quant opening fills. Its native close must count exactly once.
const dayStart=Math.floor((t+28800000)/86400000)*86400000-28800000;
const loss=await dayLoss(db,env,dayStart+5000);
const pnl=Number((await db.execute("SELECT pnl FROM trades WHERE order_id='3'")).rows[0].pnl);
assert.ok(Math.abs(loss+pnl-3.3276834815)<1e-8);
await db.execute("UPDATE trades SET pnl=pnl+1 WHERE order_id='3'");
await assert.rejects(dayLoss(db,env,dayStart+5000),/daily_loss_unknown/);
console.log("PASS nativeStopPartial");
}finally{db.close();}
