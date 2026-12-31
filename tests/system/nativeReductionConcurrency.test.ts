import "./helpers/safetyPreload.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createClient } from "../../src/database/runtimeClient";
import { ensureDatabaseWal } from "../../src/database/wal";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { initQuantStorage } from "../../src/quant/storage";
import { bindRuntimeOwner, quantEnvironment } from "../../src/quant/environment";
import { pendingQuantOrders, prepareQuantOrder, submitQuantOrder } from "../../src/quant/orderJournal";
import { recoverQuantOrders } from "../../src/quant/orderRecovery";
import { latchLegReduction, retryNativeReductions } from "../../src/services/nativeProtectionReduction";
import { recheckOwnedClose } from "../../src/services/automaticCloseGuard";
import { stopDetails } from "./helpers/protectiveStops";

process.env.TRADING_ACCOUNT_ID = "offline-nativeReductionConcurrency";
const [role,dir] = process.argv.slice(2);
const root = dir || mkdtempSync(join(tmpdir(),"leg-concurrency-"));
const venues = ["gate","binance","okx"];
const databaseUrl = (name: string) => `file:${join(root, `${name}.db`).replaceAll("\\", "/")}`;
const connect = (name: string) => createClient({ url: databaseUrl(name) });
const contract = "BTC_USDT";
const leg = {symbol:"BTC",positionUid:"btc",side:"long" as const,entryId:"101",haltReason:"native_stop_failed:BTC"};
const waitFor = async (path:string) => {
  for(let i=0;i<1000;i++) {
    if (existsSync(path)) return;
    await delay(20);
  }
  throw Error("barrier timeout: "+path);
};
const child = (task:string) => new Promise<void>((resolve,reject)=>{
  const p = spawn(process.execPath,[...process.execArgv,fileURLToPath(import.meta.url),task,root],
    {stdio:"inherit",windowsHide:true});
  p.on("error",reject);
  p.on("exit",code=>code===0 ? resolve() : reject(Error(task+" exit "+code)));
});

if (!role) {
  for (const name of [...venues,"stale","crash","sent","renew","protected"]) {
    process.env.EXCHANGE=venues.includes(name)?name:"gate";
    // Match startup and the order journal's reconnect-on-BUSY client. The raw
    // driver can report a successful retry while a fresh reader sees "submitted".
    await ensureDatabaseWal(databaseUrl(name));
    const db=connect(name);
    assert.equal((await db.execute("PRAGMA journal_mode")).rows[0].journal_mode, "wal");
    await db.executeMultiple(CREATE_TABLES_SQL);
    await bindRuntimeOwner(db);
    await initQuantStorage(db);
    await db.execute({sql:`INSERT INTO positions(position_uid,exchange,symbol,side,quantity,entry_price,current_price,
      liquidation_price,unrealized_pnl,leverage,entry_order_id,opened_at,risk_profile,opened_strategy,stop_loss)
      VALUES('btc',?,'BTC','long',0.512,100,100,0,0,2,'101','2026-01-01','medium_term','manual',95)`,
      args:[process.env.EXCHANGE]});
    await latchLegReduction(db,quantEnvironment().id,leg);
    db.close();
  }
  await Promise.all([child("a"),child("b")]);
  for (const name of venues) {
    const db=connect(name);
    const pending = await pendingQuantOrders(db);
    assert.deepEqual(pending.map(o=>o.status),["uncertain"]);
    assert.equal(pending[0].last_error, "lost receipt");
    assert.equal(readFileSync(join(root, `${name}.sent`), "utf8").trim().split("\n").length, 1);
    assert(existsSync(join(root,name+".a")) && existsSync(join(root,name+".b")));
    db.close();
  }
  await child("third");
  for (const name of venues) {
    assert.equal(readFileSync(join(root,name+".sent"),"utf8").trim().split("\n").length,1);
    const db=connect(name);
    assert.equal((await pendingQuantOrders(db)).length,1);
    process.env.EXCHANGE=name;
    const other=await prepareQuantOrder(db,{symbol:"BTC",action:"close",execution:"testnet",
      environmentId:quantEnvironment().id,request:{contract,size:2,price:0,reduceOnly:true},
      context:{emergency:true,position:{position_uid:"other",side:"short"}}});
    assert(other,"pending long must not reserve the short UID");
    db.close();
  }
  await Promise.all([child("late"),child("restore")]);
  await child("crash");
  await child("sent");
  await child("restart");
  for (const name of ["stale","renew","protected","crash"]) assert(!existsSync(join(root,name+".sent")));
  assert.equal(readFileSync(join(root,"sent.sent"),"utf8").trim().split("\n").length,1);
  console.log("PASS independent reduction claims, revocation, replacement and pre/post-send crashes");
} else {
  if (role==="third") {
    const future=Date.now()+365*86400000;
    Date.now=()=>future;
  }
  const names = role==="restart" ? ["crash","sent","renew","protected"] :
    ["a","b","third"].includes(role) ? venues : [role==="late"||role==="restore"?"stale":role];
  for(const name of names) {
    process.env.EXCHANGE=venues.includes(name)?name:"gate";
    const db=connect(name), env=quantEnvironment().id, key=join(root,name);
    const position=(await db.execute("SELECT * FROM positions")).rows[0];
    let covered=role==="restore";
    const client:any={
      getPositions:async()=>[{contract,positionSide:"LONG",size:0.512,markPrice:100,entryPrice:100,leverage:2}],
      getOpenOrders:async()=>[],getOpenConditionalOrders:async()=>[],
      getContractInfo:async()=>({priceTick:0.01}),
      findProtectiveStop:async()=>covered?stopDetails(contract,"809","long",99):null,
      placeOrder:async(o:any)=>{
        if(role==="crash") process.exit(0);
        if(name==="protected") covered=true;
        if(name==="renew"){
          covered=true;
          await retryNativeReductions(db,client,async()=>assert.fail("covered"));
          assert.equal((await db.execute("SELECT 1 FROM system_config WHERE key='safety:native_reduction:btc'")).rows.length,0);
          await latchLegReduction(db,env,leg);
          covered=false;
        }
        await o.beforeSend();
        appendFileSync(key+".sent",o.clientOrderId+"\n");
        if(role==="sent") process.exit(0);
        throw Error("lost receipt");
      },
    };
    if (role==="a" || role==="b") {
      const execute=db.execute.bind(db);
      db.execute=(async (q:any,...args:any[])=>{
        if(q.sql?.includes("INSERT INTO quant_order_intents")){
          writeFileSync(key+"."+role,"");
          await waitFor(key+(role==="a"?".b":".a"));
        }
        return (execute as any)(q,...args);
      }) as typeof db.execute;
    }
    if (role==="late") client.getOpenConditionalOrders=async()=>{
      writeFileSync(key+".snapshot","");await waitFor(key+".restored");return [];
    };
    if (role==="restore") await waitFor(key+".snapshot");
    if (role==="restart" && name==="crash") {
      assert.equal((await pendingQuantOrders(db))[0].status,"prepared");
      assert.equal((await recoverQuantOrders(db,client))[0].status,"aborted");
      db.close(); continue;
    }
    const reduce=()=>retryNativeReductions(db,client,async()=>{
      const id=await prepareQuantOrder(db,{symbol:"BTC",action:"close",environmentId:env,execution:"testnet",
        request:{contract,size:-0.512,price:0,reduceOnly:true},context:{position,emergency:true}});
      return submitQuantOrder(db,client,id,()=>recheckOwnedClose("btc",-0.512));
    });
    try { await reduce(); } catch(error) {
      assert.match(String(error),/lost receipt|降险目标|待核对减仓/);
    }
    if (role==="restore") writeFileSync(key+".restored","");
    if (name==="renew" || name==="protected")
      assert.equal((await db.execute("SELECT status FROM quant_order_intents")).rows[0]?.status,"aborted");
    if (role==="restart" && name==="sent") assert.equal((await pendingQuantOrders(db))[0].status,"submitted");
    db.close();
  }
}
