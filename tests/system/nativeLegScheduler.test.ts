import "./helpers/safetyPreload.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { stopDetails } from "./helpers/protectiveStops";

// Start a second process on the same isolated ledger. No singleton client,
// symbol lock or in-memory stop from the opening pass survives this boundary.
process.env.TRADING_ACCOUNT_ID = "offline-nativeLegScheduler";
const restart = process.argv[2];
if (restart) process.env.DATABASE_URL = restart;
Object.assign(process.env,{EXCHANGE:"gate",TRADING_SYMBOLS:"BTC",SYMBOL_BLACKLIST:""});
const {quantDb:db,initQuantStorage} = await import("../../src/quant/storage");
const {CREATE_TABLES_SQL} = await import("../../src/database/schema");
const {createExchangeClient} = await import("../../src/services/exchangeClient");
const {openPositionTool} = await import("../../src/tools/trading/tradeExecution");
const {setRuntimeConfigOverrides} = await import("../../src/utils/runtimeConfig");
const {getAccountHalt} = await import("../../src/services/accountSafety");
const {__riskCoordinatorReplay:replay} = await import("../../src/scheduler/riskCoordinator");
const {ExchangeReadUnavailableError} = await import("../../src/services/exchangeReadFailure");
const {latchLegReduction} = await import("../../src/services/nativeProtectionReduction");
const {bindRuntimeOwner,quantEnvironment} = await import("../../src/quant/environment");
await db.executeMultiple(CREATE_TABLES_SQL);
await bindRuntimeOwner(db);
await initQuantStorage(db);
setRuntimeConfigOverrides({EXECUTION_MARKET_GATE_ENABLED:"false",ENABLE_REGIME_GATE:"false"});
const client = createExchangeClient();
const contract = "BTC_USDT";
let qty = restart ? 0.0001 : 0;
let stop: ReturnType<typeof stopDetails> | null = null;
let ethReads = 0;
let ordinary:any[] = [], conditional:any[] = [];
const sent:number[] = [];
const orders = new Map<string,any>();
const position = (size:number) => ({contract,size,entryPrice:100,markPrice:100,leverage:2,
  positionSide:size>0?"long":"short",margin:50,unrealizedPnl:0,liquidationPrice:50});
const contracts = async()=>[{name:contract,status:"TRADING",quoteAsset:"USDT",marginAsset:"USDT",
  contractType:"PERPETUAL",network:"testnet"}];
Object.getPrototypeOf(client).getAllContracts=contracts;
Object.assign(client,{
  assertTradingInstrumentAvailable:async()=>{}, getAllContracts:contracts,
  getPositions:async()=>[...(qty?[position(qty)]:[]),...(restart?[position(-2)]:
    qty?[{...position(1),contract:"ETH_USDT"}]:[])],
  getFuturesAccount:async()=>({total:1000,available:900,unrealisedPnl:0,inDualMode:true}),
  getFuturesTicker:async()=>({last:"100",markPrice:"100",highestBid:"99.99",lowestAsk:"100"}),
  getContractInfo:async(symbol:string)=>{
    if(symbol==="ETH_USDT"){ethReads++;throw new ExchangeReadUnavailableError("ETH 429");}
    return {quantoMultiplier:1,lotSize:0.0001,orderSizeMin:0.0001,orderSizeMax:100,marketOrderSizeMax:100,priceTick:0.01};
  },
  getOrderBook:async()=>({bids:[{p:99.99,s:10000}],asks:[{p:100,s:10000}]}),
  getFuturesCandles:async(_:string,i:string,l:number)=>Array.from({length:l},(_,j)=>{
    const interval=i==="1h"?3600:900;
    return {t:(Math.floor(Date.now()/1000/interval)-l+j)*interval,o:99,h:101,l:98,c:100,v:1000};
  }),
  setLeverage:async()=>({leverage:2}), getFeeRates:async()=>({maker:0.0002,taker:0.0005}),
  getOpenOrders:async()=>ordinary,getOpenConditionalOrders:async()=>conditional,
  findProtectiveStop:async()=>stop,findNativeTakeProfit:async()=>null,
  placeProtectiveStop:async(symbol:string,side:"long"|"short",price:number)=>{
    if(restart || symbol!==contract) throw Error("offline stop rejected");
    stop=stopDetails(contract,"801",side,price);return "801";
  },
  getProtectiveStop:async()=>stop, getProtectiveStopByClientId:async()=>null,
  getOrder:async(id:string)=>orders.get(id),
  placeOrder:async(order:any)=>{
    await order.beforeSend?.();
    const size=Number(order.size);
    sent.push(size);
    assert.equal(order.contract,contract);
    if(size<0) assert.equal(order.reduceOnly,true);
    qty+=size;
    const id=String((restart?300:100)+sent.length);
    const result={id,contract,status:"filled",size:String(size),left:"0",filled:Math.abs(size),fill_price:100,price:100};
    orders.set(id,result);
    return result;
  },
});
const targets=async()=> (await db.execute("SELECT value FROM system_config WHERE key GLOB 'safety:native_reduction:*'")).rows;
const tick=()=>replay.cycle(["account-safety"]);
if (!restart) {
  await openPositionTool.execute!({symbol:"BTC",side:"long",amountUsdt:40,leverage:2,riskProfile:"medium_term",
    timeHorizon:"medium_term",stopLoss:95,source:"manual",intentNote:"offline"} as any,{} as any);
  assert(ethReads>0 && stop && sent.length===1 && qty>0,"ETH 429 must not liquidate verified BTC");
  assert.equal((await getAccountHalt(db))?.closeRequired,false);
  assert.equal((await targets()).length,0);
  const uid=String((await db.execute("SELECT position_uid FROM positions WHERE symbol='BTC'")).rows[0].position_uid);
  const latch=()=>latchLegReduction(db,quantEnvironment().id,{symbol:"BTC",side:"long",
    positionUid:uid,entryId:"101",haltReason:"native_stop_failed:BTC"});
  await latch();
  replay.start();
  await tick();
  replay.stop();
  assert.equal((await targets()).length,0,"fresh protection supersedes a stale reduction");
  assert.equal(sent.length,1);
  assert.equal((await getAccountHalt(db))?.closeRequired,true);
  // Recreate the historical binary subtraction residue with a complete ledger.
  await db.execute("UPDATE positions SET quantity=0.51");
  await db.execute("UPDATE trades SET quantity=0.51 WHERE type='open'");
  await latch();
  await db.execute({sql:"UPDATE positions SET quantity=?",args:[0.51-0.5099]});
  await db.execute({sql:`INSERT INTO trades(order_id,symbol,position_uid,side,type,quantity,price,leverage,timestamp,status)
    VALUES ('201','BTC',?,'long','close',0.5099,100,2,datetime('now'),'filled')`,args:[uid]});
  await db.execute({sql:`INSERT INTO quant_order_intents(client_order_id,environment,execution,symbol,action,
    status,request_json,context_json,created_at,updated_at) VALUES('lost',?,'testnet','BTC','close',
    'uncertain','{}',?,datetime('now'),datetime('now'))`,
    args:[quantEnvironment().id,JSON.stringify({position:{position_uid:uid}})]});
  db.close();
  execFileSync(process.execPath,[...process.execArgv,fileURLToPath(import.meta.url),process.env.DATABASE_URL!],
    {stdio:"inherit",windowsHide:true});
  console.log("PASS scoped leg scheduler: healthy BTC, ETH 429, restart, exact residue, hedge orders");
} else {
  replay.start();
  await tick();
  assert.equal(sent.length,0);
  assert.equal((await targets()).length,1);
  await db.execute("UPDATE quant_order_intents SET status='completed',order_id='201' WHERE client_order_id='lost'");
  qty=0.0002;
  await tick();
  qty=0.0001;
  ordinary=[{contract,reduceOnly:true,size:2}];
  await tick();
  ordinary=[{contract,positionSide:"SHORT",reduceOnly:true,size:2}];
  conditional=[{initial:{contract,reduce_only:true}}];
  await tick();
  assert.equal(sent.length,0);
  conditional=[{initial:{contract,auto_size:"close_short",reduce_only:true}}];
  await Promise.all([tick(),tick()]);
  replay.stop();
  assert.deepEqual(sent,[-0.0001]);
  assert.equal((await targets()).length,0);
  assert.equal((await getAccountHalt(db))?.closeRequired,true);
  db.close();
}
process.exit(0);
