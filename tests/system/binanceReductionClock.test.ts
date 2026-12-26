import "./helpers/safetyPreload.mjs";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { createClient as runtimeClient } from "../../src/database/runtimeClient";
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

type Race = { retry:boolean; change:"safety"|"quant"|"runtime"|"unchanged"|"missing" };
async function exercise(mode:"covered"|"lost"|"repeat"|"timeout"|"ambiguous"|"duplicate"|"clockDown"|"lateStop"|"lateLookup", race?:Race) {
  const name=race ? race.change+race.retry : mode;
  const connect=()=>(race ? runtimeClient : createClient)({url:"file:"+join(dir,name+".db").replaceAll("\\","/")});
  let db=connect();
  if (race) assert.equal((await db.execute("PRAGMA journal_mode=WAL")).rows[0].journal_mode,"wal");
  await db.executeMultiple(CREATE_TABLES_SQL);
  await bindRuntimeOwner(db);
  await initQuantStorage(db);
  if (race) await db.execute("INSERT INTO system_config(key,value,updated_at) SELECT 'quant:execution_environment',value,updated_at FROM system_config WHERE key='safety:execution_environment'");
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
        if((wires.length===1 && (!race || race.retry)) || mode==="repeat") return rejected();
        return response(200,{orderId:"502"});
      }
    });
    return client;
  };
  let client=adapter();
  const bindings=async()=> (await db.execute("SELECT key,json_extract(value,'$.account') AS account FROM system_config WHERE key IN ('quant:execution_environment','safety:execution_environment') ORDER BY key")).rows;
  let release:Promise<void>|undefined;
  const contend=async()=>{
    if (!race || wires.length!==Number(race.retry)) return;
    const other=connect(), tx=await other.transaction("write");
    const key=race.change==="quant" ? "quant:execution_environment" : "safety:execution_environment";
    const conflict=race.change==="quant" || race.change==="safety";
    try {
      if (race.change==="missing") await tx.execute("DELETE FROM system_config WHERE key IN ('quant:execution_environment','safety:execution_environment')");
      else await tx.execute({sql:"UPDATE system_config SET value=json_set(value,'$.account',?) WHERE key=?",
        args:[conflict ? "other" : quantEnvironment().account,key]});
      // The reader still sees both old values while the other connection holds the write lock.
      assert.deepEqual((await bindings()).map(r=>r.account),Array(2).fill(quantEnvironment().account));
    } catch (error) { tx.close(); other.close(); throw error; }
    // Local WAL reads run as microtasks. The writer holds the FIFO reservation
    // through this turn, so the claim must queue before the next event-loop turn.
    release=new Promise<void>(resolve=>setImmediate(resolve)).then(async()=>{
      try {
        if (race.change==="runtime") process.env.TRADING_ACCOUNT_ID="other";
        await tx.commit();
      } finally { tx.close(); other.close(); }
    });
  };
  const round=()=>retryNativeReductions(db,client,async()=>{
    const id=await prepareQuantOrder(db,{symbol:"BTC",action:"close",execution:"testnet",environmentId,
      request:{contract,size:-0.512,price:0,reduceOnly:true},context:{position,emergency:true,
        legacyClose:{side:"long",quantity:0.512,entryPrice:100,leverage:2,multiplier:1,partialClosedPercent:0}}});
    return submitQuantOrder(db,client,id,()=>recheckOwnedClose("btc",-0.512),race ? contend : undefined);
  });
  if (race) {
    if (race.retry) {
      await assert.rejects(round());
      assert.equal(wires.length,1);
      db.close(); db=connect(); client=adapter();
    }
    const target=async()=> (await db.execute("SELECT * FROM system_config WHERE key='safety:native_reduction:btc'")).rows[0];
    const before=await target();
    assert.ok(before);
    const allowed=race.change==="unchanged" || race.change==="missing";
    const account=process.env.TRADING_ACCOUNT_ID;
    try {
      if (allowed) await round();
      else await assert.rejects(round(),/绑定不一致|账户.*变化/);
      assert.ok(release);
    } finally {
      await release;
      process.env.TRADING_ACCOUNT_ID=account;
      db.close();
    }
    db=connect();
    assert.equal(wires.length,Number(race.retry)+Number(allowed));
    const accounts=await bindings();
    assert.equal(accounts.length,race.change==="missing" ? 0 : 2);
    for (const row of accounts)
      assert.equal(row.account,row.key===race.change+":execution_environment" ? "other" : quantEnvironment().account);
    assert.deepEqual(await target(),before);
    assert.deepEqual((await db.execute("SELECT * FROM positions WHERE position_uid='btc'")).rows[0],position);
    const intents=(await db.execute("SELECT status,order_id FROM quant_order_intents ORDER BY rowid")).rows;
    assert.deepEqual(intents.map(i=>i.status),[...(race.retry ? ["aborted"] : []),allowed ? "acknowledged" : "aborted"]);
    assert.equal(intents.at(-1)!.order_id,allowed ? "502" : null);
    db.close();
    return;
  }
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
for(const retry of [false,true])
  for(const change of ["safety","quant","runtime","unchanged","missing"] as const)
    await exercise("lost",{retry,change});
console.log("PASS WAL owner changes on first dispatch and fresh clock retry");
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
