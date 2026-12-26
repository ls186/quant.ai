import "./helpers/safetyPreload.mjs";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { initQuantStorage } from "../../src/quant/storage";
import { bindRuntimeOwner, quantEnvironment } from "../../src/quant/environment";
import { pendingQuantOrders, prepareQuantOrder, submitQuantOrder } from "../../src/quant/orderJournal";
import { recoverQuantOrders } from "../../src/quant/orderRecovery";
import { BinanceClient } from "../../src/services/binanceClient";
import { latchLegReduction, retryNativeReductions } from "../../src/services/nativeProtectionReduction";
import { recheckOwnedClose } from "../../src/services/automaticCloseGuard";
import { stopDetails } from "./helpers/protectiveStops";

const dir=mkdtempSync(join(tmpdir(),"binance-clock-"));
process.env.TRADING_ACCOUNT_ID = "offline-binanceReductionClock";
const contract="BTC_USDT", environmentId=quantEnvironment().id;
const response=(status:number,body:unknown)=>({
  res:{ok:status===200,status,headers:new Headers({"content-type":"application/json"})},text:JSON.stringify(body)
});
const rejected=()=>response(400,{code:-1021,msg:"timestamp"});
const info=async()=>({quantoMultiplier:1,lotSize:0.001,orderSizeMin:0.001,marketOrderSizeMax:100,priceTick:0.01});

async function exercise(mode:"covered"|"lost"|"repeat"|"timeout"|"ambiguous"|"duplicate"|"clockDown"|"lateStop"|"lateLookup") {
  const connect=()=>createClient({url:"file:"+join(dir,mode+".db").replaceAll("\\","/")});
  let db=connect();
  await db.executeMultiple(CREATE_TABLES_SQL);
  await bindRuntimeOwner(db);
  await initQuantStorage(db);
  await db.execute(`INSERT INTO positions(position_uid,exchange,symbol,side,quantity,entry_price,current_price,
    liquidation_price,unrealized_pnl,leverage,entry_order_id,opened_at,risk_profile,opened_strategy,stop_loss)
    VALUES('btc','binance','BTC','long',0.512,100,100,0,0,2,'101','2026-01-01','medium_term','manual',95)`);
  const position=(await db.execute("SELECT * FROM positions")).rows[0];
  await latchLegReduction(db,environmentId,{symbol:"BTC",side:"long",positionUid:"btc",entryId:"101",haltReason:"native_stop_failed:BTC"});
  const wires:string[]=[], lookups:string[]=[];
  let covered=false, clocks=0;
  let postStarted!:()=>void, lookupStarted!:()=>void;
  const posted=new Promise<void>(resolve=>{postStarted=resolve;});
  const looking=new Promise<void>(resolve=>{lookupStarted=resolve;});
  let firstRound:Promise<void>;
  const adapter=()=>{
    const client=new BinanceClient("fixture","fixture",true,false);
    Object.assign(client,{
      getContractInfo:info,getPositions:async()=>[{contract,positionSide:"LONG",size:0.512,entryPrice:100,markPrice:100,leverage:2}],
      getOpenOrders:async()=>[],getOpenConditionalOrders:async()=>[],
      findProtectiveStop:async()=>covered?stopDetails(contract,"901","long",99):null,
      placeProtectiveStop:async()=>{throw Error("offline stop unavailable");},
      fetchText:async(raw:string,options:any)=>{
        const {pathname,searchParams:q}=new URL(raw);
        if(pathname==="/fapi/v1/time"){
          clocks++;
          if(wires.length && mode==="covered") covered=true;
          if(mode==="lateStop" && clocks===3) covered=true;
          if(wires.length && mode==="clockDown") throw Error("clock timeout");
          return response(200,{serverTime:Date.now()});
        }
        if(pathname==="/fapi/v1/allOrders") return response(200,[]);
        assert.equal(pathname,"/fapi/v1/order");
        if(options.method==="GET"){
          lookups.push(q.get("origClientOrderId")!);
          if(mode==="lateLookup"){ lookupStarted(); await firstRound; }
          return response(400,{code:-2013,msg:"Order does not exist."});
        }
        assert.equal(options.method,"POST");
        assert.deepEqual(["symbol","side","positionSide","quantity"].map(k=>q.get(k)),["BTCUSDT","SELL","LONG","0.512"]);
        wires.push(q.get("newClientOrderId")!);
        if(mode==="lateLookup" && wires.length===1){ postStarted(); await looking; }
        if(mode==="timeout") throw Error("timeout -1021");
        if(mode==="ambiguous") return response(400,{code:-1021,msg:"timestamp",orderId:"123"});
        if(mode==="duplicate") return {...rejected(),text:'{"code":-1007,"code":-1021,"msg":"timestamp"}'};
        if(wires.length===1 || mode==="repeat") return rejected();
        return response(200,{orderId:"502"});
      }
    });
    return client;
  };
  let client=adapter();
  const round=()=>retryNativeReductions(db,client,async()=>{
    const id=await prepareQuantOrder(db,{symbol:"BTC",action:"close",execution:"testnet",environmentId,
      request:{contract,size:-0.512,price:0,reduceOnly:true},context:{position,emergency:true,
        legacyClose:{side:"long",quantity:0.512,entryPrice:100,leverage:2,multiplier:1,partialClosedPercent:0}}});
    return submitQuantOrder(db,client,id,()=>recheckOwnedClose("btc",-0.512));
  });
  firstRound=assert.rejects(round());
  if(mode==="lateLookup"){
    await posted;
    assert.deepEqual(await recoverQuantOrders(db,adapter()),[]);
    assert.deepEqual(lookups,[wires[0]]);
  }
  await firstRound;
  assert.equal(wires.length,1);
  const first=(await db.execute("SELECT * FROM quant_order_intents")).rows[0];
  assert.equal(first.client_order_id,wires[0]);
  db.close(); db=connect(); client=adapter();
  if(mode==="timeout" || mode==="ambiguous" || mode==="duplicate"){
    assert.equal(first.status,"uncertain");
    assert.equal((await recoverQuantOrders(db,client))[0].status,"uncertain");
    assert.deepEqual(lookups,[wires[0]]);
    await round();
    assert.equal(wires.length,1);
    assert.equal((await pendingQuantOrders(db)).length,1);
  } else {
    assert.equal(first.status,"aborted");
    const proof=JSON.parse(String(first.last_error));
    assert.equal(proof.code,-1021);
    assert.equal(proof.clientOrderId,wires[0]);
    assert(clocks>=2);
    assert.deepEqual(await recoverQuantOrders(db,client),[]);
    assert.equal(lookups.length,mode==="lateLookup"?1:0);
    if(mode==="covered") {
      assert(covered && await round());
      assert.equal(wires.length,1);
    } else if(mode==="clockDown" || mode==="lateStop") {
      await assert.rejects(round());
      assert.equal(wires.length,1);
      if(mode==="lateStop") assert(covered && await round());
    } else {
      await Promise.allSettled([round(),round()]);
      assert.equal(wires.length,2);
      assert.notEqual(wires[0],wires[1]);
      db.close(); db=connect(); client=adapter();
      await round();
      assert.equal(wires.length,2);
      const pending=await pendingQuantOrders(db);
      if(mode==="repeat"){
        assert.equal(pending.length,0);
        assert.equal((await db.execute("SELECT 1 FROM quant_order_intents WHERE status='aborted'")).rows.length,2);
        assert.equal((await db.execute("SELECT 1 FROM system_config WHERE key='safety:native_reduction:btc'")).rows.length,1);
      } else assert.equal(pending[0].order_id,"502");
    }
  }
  db.close();
}
for(const mode of ["covered","lost","repeat","timeout","ambiguous","duplicate","clockDown","lateStop","lateLookup"] as const)
  await exercise(mode);

// Unscoped hedge-mode reductions still use the adapter's original single clock retry.
const ordinary=new BinanceClient("fixture","fixture",true,false);
let sends=0;
Object.assign(ordinary,{getContractInfo:info,fetchText:async(url:string)=>url.includes("/time")?
  response(200,{serverTime:Date.now()}):++sends===1?rejected():response(200,{orderId:"503"})});
assert.equal((await ordinary.placeOrder({contract,size:-0.512,reduceOnly:true,clientOrderId:"ordinary"})).id,"503");
assert.equal(sends,2);
Object.assign(ordinary,{getContractInfo:async()=>({...await info(),minNotional:0}),ensureModes:async()=>({leverage:2})});
sends=0;
assert.equal((await ordinary.placeOrder({contract,size:0.512,clientOrderId:"entry",expectedLeverage:2})).id,"503");
assert.equal(sends,2);
console.log("PASS Binance timestamp rejection, clock recovery, bounded restart, unknown lookup and ordinary close");
