import { seedConfiguredAccountHistory } from "../../src/database/accountHistorySeed";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { ensureNativeProtection } from "../../src/services/nativeProtection";
import { pendingNativeProtections, prepareNativeProtection } from "../../src/services/nativeProtectionJournal";
import { clearAccountHaltAfterReconciliation, getAccountHalt, inspectAndApplyAccountSafety,
  isNativeLegHalt, latchAccountHalt } from "../../src/services/accountSafety";
import { nativeReductionReason, retryNativeReductions } from "../../src/services/nativeProtectionReduction";
import { resumeNativeStopCleanup } from "../../src/services/nativeProtectionCleanup";
import { recoverTransientReadHalt } from "../../src/services/automaticHaltRecovery";
import { ensureCryptoNativeProtectionOrEmergencyClose } from "../../src/services/cryptoOrderGateway";
import { initQuantStorage } from "../../src/quant/storage";
import { bindRuntimeOwner, quantEnvironment } from "../../src/quant/environment";
import { stopDetails } from "./helpers/protectiveStops";

async function settledRecovery(url: string) {
  let db = createClient({ url });
  await db.executeMultiple(CREATE_TABLES_SQL);
  await bindRuntimeOwner(db);
  await initQuantStorage(db);
  await db.execute(`INSERT INTO positions(position_uid,exchange,symbol,side,quantity,entry_price,current_price,
    liquidation_price,unrealized_pnl,leverage,entry_order_id,opened_at,risk_profile,opened_strategy,stop_loss)
    VALUES('managed','binance','ETH','long',0.04,3000,3005,0,0,2,'101','2026-01-01','medium_term','llm_resting_limit',2900)`);
  const contract = "ETH_USDT", environment = quantEnvironment().id;
  const key = "safety:native_stop:ETH_USDT:long";
  let qty = 0.04, posts = 0, cancels = 0, closes = 0, visible = false;
  let submittedId = "";
  const stop = stopDetails(contract, "801", "long", 2900);
  const client: any = {
    getPositions: async () => [{ contract: "BTC_USDT", positionSide: "LONG", size: 2 },
      ...(qty ? [{ contract, size: qty, positionSide: "LONG", markPrice: 3005, entryPrice: 3000, leverage: 2 }] : [])],
    getContractInfo: async () => ({ priceTick: 0.01 }),
    getOpenOrders: async () => [], getOpenConditionalOrders: async () => [],
    getProtectiveStop: async () => visible ? stop : null,
    getProtectiveStopByClientId: async (_c: string, id: string) => visible && id === submittedId ? stop : null,
    findProtectiveStop: async () => visible && stop.active ? stop : null,
    cancelProtectiveStop: async () => { cancels++; },
    placeProtectiveStop: async (_c: string, _side: string, price: number, id: string) => {
      posts++;
      if (posts === 1) {
        assert.equal(price, 2900);
        submittedId = id;
        throw new Error("connection lost in flight");
      }
      throw new Error("Binance POST /fapi/v1/algoOrder failed: 400 (code -1111) Precision");
    },
  };
  // Do not let the simulated external leg participate in protection installation.
  const allPositions = client.getPositions;
  client.getPositions = async () => (await allPositions()).slice(1);
  // The exchange accepts the in-flight POST 1536ms after fill while the application is down.
  const filledAt = Date.now();
  await assert.rejects(ensureNativeProtection(db, client), /connection lost in flight/);
  assert.equal((await pendingNativeProtections(db))[0].clientOrderId, submittedId);
  db.close();
  await new Promise(resolve => setTimeout(resolve, Math.max(0, filledAt + 1536 - Date.now())));
  visible = true;
  db = createClient({ url });
  await ensureNativeProtection(db, client);
  assert.equal((await pendingNativeProtections(db)).length, 0);
  await db.execute("UPDATE positions SET stop_loss=2910");
  await assert.rejects(ensureNativeProtection(db, client), /保留旧止损/);
  // Exercise the former 1161ms replacement gap independently of the initial placement delay.
  assert.deepEqual([posts, cancels], [1, 0]);
  db.close();
  await new Promise(resolve => setTimeout(resolve, 1161));
  db = createClient({ url });
  await assert.rejects(ensureNativeProtection(db, client), /保留旧止损/);
  assert.equal((await getAccountHalt(db))?.closeRequired, false);
  assert.equal(JSON.parse(String((await db.execute({ sql:"SELECT value FROM system_config WHERE key=?",args:[key] })).rows[0].value)).price, 2900);
  assert.deepEqual([posts, cancels], [1, 0]);
  stop.active = false;
  await assert.rejects(ensureNativeProtection(db, client), /-1111/);
  assert.equal((await db.execute("SELECT 1 FROM system_config WHERE key GLOB 'safety:native_rejection:*'")).rows.length, 1);
  assert.equal((await pendingNativeProtections(db)).length, 0);
  assert.equal((await getAccountHalt(db))?.reason, nativeReductionReason);
  db.close(); db = createClient({ url });
  await assert.rejects(ensureNativeProtection(db, client), /明确拒绝/);
  assert.deepEqual([posts, cancels], [2, 0]);
  client.getPositions = allPositions;
  const reduce = () => retryNativeReductions(db, client, async owner => {
    assert.deepEqual(owner, { positionUid: "managed", symbol: "ETH", side: "long" });
    if (++closes === 1) throw Error("close failed before send");
    qty = 0;
    await db.execute("DELETE FROM positions");
  });
  qty = 0.05;
  assert.equal(await reduce(), false);
  qty = 0.04;
  await db.execute("UPDATE positions SET source='exchange_manual'");
  assert.equal(await reduce(), false);
  assert.equal(closes, 0);
  await db.execute("UPDATE positions SET source='llm'");
  await assert.rejects(reduce(), /close failed/);
  db.close(); db = createClient({ url });
  assert(await reduce());
  assert(await reduce());
  assert.equal(closes, 2);
  client.getPositions = async () => [];
  await ensureNativeProtection(db, client);
  // Simulate death immediately after the durable write, before POST.
  visible = false;
  await prepareNativeProtection(db, key, { contract, side:"long", environment,
    pending: { clientOrderId: "before", price: 2910, createdAt: Date.now() } });
  db.close(); db = createClient({ url });
  await assert.rejects(ensureNativeProtection(db, client), /禁止重复提交/);
  const now = new Date().toISOString();
  await db.execute({ sql: `INSERT INTO quant_order_intents(client_order_id,environment,execution,symbol,action,
    order_id,status,request_json,context_json,created_at,updated_at)
    VALUES('close',?,'testnet','ETH','close','201','completed',?,?,?,?)`,
    args:[environment, JSON.stringify({contract, reduceOnly:true, size:-0.04}),
      JSON.stringify({position:{position_uid:"managed"}}), now, now] });
  await assert.rejects(ensureNativeProtection(db, client), /禁止重复提交/);
  await db.execute({sql: `INSERT INTO trades(order_id,symbol,side,position_uid,type,status,quantity,price,leverage,timestamp)
    VALUES('201','ETH','long','managed','close','filled',0.04,3005,2,?)`,args:[now]});
  await assert.rejects(ensureNativeProtection(db, client), /禁止重复提交/);
  for (const method of ["getOpenOrders", "getOpenConditionalOrders"]) {
    client[method] = async () => [{ contract }];
    await assert.rejects(ensureNativeProtection(db, client), /保留.*追踪/);
    client[method] = async () => [];
  }
  const restart = () => { db.close(); db = createClient({url}); };
  const backlog = () => pendingNativeProtections(db, {entryContract:contract});
  for (let i=0; i<3; i++) {
    restart();
    await assert.rejects(resumeNativeStopCleanup(db,client), /清理未完成/);
    await assert.rejects(ensureNativeProtection(db,client), /禁止重复提交/);
    assert.equal((await backlog())[0].clientOrderId, "before");
  }
  assert.equal((await db.execute("SELECT 1 FROM system_config WHERE key='safety:native_flat_audit:before'")).rows.length, 1);
  // Reopen exactly the erroneous legacy checkpoint: audit retained, pointer gone, no algo ID.
  await db.execute("UPDATE native_protection_intents SET status='closed' WHERE client_id='before'");
  await db.execute({sql:"DELETE FROM system_config WHERE key=?",args:[key]});
  restart();
  assert.equal((await backlog()).length, 1);
  await assert.rejects(clearAccountHaltAfterReconciliation(db,client), /原生保护单仍待恢复/);
  assert.equal(await recoverTransientReadHalt(db,client,Date.now()+120000),false);
  await assert.rejects(resumeNativeStopCleanup(db,client), /清理未完成/);
  assert.equal((await db.execute("SELECT status FROM native_protection_intents WHERE client_id='before'")).rows[0].status,"submitted");

  const late = {...stopDetails(contract,"802","long",2910),clientOrderId:"before"};
  const external = {...late,id:"999",clientOrderId:"external"};
  client.getOpenConditionalOrders = async () => [external];
  client.getProtectiveStopByClientId = async () => external;
  await assert.rejects(ensureNativeProtection(db,client), /不一致/);
  client.getProtectiveStopByClientId = async () => late;
  client.getPositions = async () => [{contract, size:0.02, positionSide:"LONG"}];
  await assert.rejects(resumeNativeStopCleanup(db,client), /清理未完成/);
  await assert.rejects(ensureNativeProtection(db,client), /不接管新仓/);
  assert.equal(cancels, 0);
  // The original client ID becomes visible before the list. A rejected cancel must remain retryable.
  client.getPositions = async () => [];
  client.cancelProtectiveStop = async (_contract:string,id:string) => {
    assert.equal(id,late.id);
    if (++cancels === 1) throw Error("cancel rejected");
    late.active=false;
    throw Error("cancel ACK timeout");
  };
  await assert.rejects(ensureNativeProtection(db,client), /cancel rejected/);
  assert.equal((await backlog())[0].orderId,late.id);
  restart();
  await assert.rejects(ensureNativeProtection(db,client), /cancel ACK timeout/);
  assert.equal((await backlog()).length,1);
  restart();
  await resumeNativeStopCleanup(db,client);
  assert.equal(cancels,2);
  assert.equal((await backlog()).length,0);
  assert.equal(external.active,true);

  // List-only evidence permits one identity-bound cancel, never terminal settlement.
  const next = {...late, id:"803", clientOrderId:"listed", active:true};
  const prepare = (clientOrderId:string) => prepareNativeProtection(db,key,{contract,side:"long",environment,
    pending:{clientOrderId,price:2910,createdAt:Date.now()}});
  await prepare(next.clientOrderId);
  client.getProtectiveStopByClientId = async () => null;
  client.getProtectiveStop = async () => null;
  client.getOpenConditionalOrders = async () => [external,next];
  client.cancelProtectiveStop = async (_contract:string,id:string) => {assert.equal(id,next.id); cancels++;};
  await assert.rejects(ensureNativeProtection(db,client), /终态未确认/);
  restart();
  await assert.rejects(resumeNativeStopCleanup(db,client), /清理未完成/);
  assert.equal(cancels,3);
  client.getOpenConditionalOrders = async () => [];
  await assert.rejects(ensureNativeProtection(db,client), /终态未知/);
  client.getProtectiveStop = async () => ({...next,active:false});
  await ensureNativeProtection(db,client);
  assert.equal((await backlog()).length,0);
  // Exchange auto-cancelled a different submission. No DELETE is needed.
  await prepare("expired");
  client.getProtectiveStopByClientId = async () => ({...next,id:"804",clientOrderId:"expired",active:false});
  await ensureNativeProtection(db,client);
  assert.equal(cancels,3);
  assert.equal((await backlog()).length,0);
  assert.equal((await getAccountHalt(db))?.closeRequired, true);
  assert.equal(posts, 2);
  // No local pointer or position remains. An unrelated active stop still prevents reset.
  const beforeReset = await getAccountHalt(db);
  assert.equal((await db.execute({sql:"SELECT 1 FROM system_config WHERE key=?",args:[key]})).rows.length, 0);
  client.getOpenConditionalOrders = async () => [external];
  await assert.rejects(clearAccountHaltAfterReconciliation(db,client), /仍有持仓\/挂单，不能解除熔断/);
  assert.deepEqual(await getAccountHalt(db), beforeReset);
  assert.equal(cancels, 3);
  client.getOpenConditionalOrders = async () => [];
  await clearAccountHaltAfterReconciliation(db,client);
  assert.equal(await getAccountHalt(db),null);
  await prepare("lost-pointer");
  await db.execute({sql:"DELETE FROM system_config WHERE key=?",args:[key]});
  const orphan = {...next,id:"805",clientOrderId:"lost-pointer"};
  client.getOpenConditionalOrders = async () => [external,orphan].filter(s => s.active);
  client.getProtectiveStopByClientId = async () => orphan;
  client.cancelProtectiveStop = async (_c:string,id:string) => {
    assert.equal(id,orphan.id);
    cancels++;
    orphan.active = false;
  };
  restart();
  await resumeNativeStopCleanup(db,client);
  assert.equal(cancels,4);
  assert.equal(external.active,true);
  assert.equal((await backlog()).length,0);
  db.close();
}

async function restingGuard(url:string) {
  const db = createClient({url});
  await db.executeMultiple(CREATE_TABLES_SQL);
  await bindRuntimeOwner(db);
  await initQuantStorage(db);
  const symbols = ["ETH","BTC","SOL"];
  for (const symbol of symbols) {
    await db.execute({sql:`INSERT INTO positions(position_uid,exchange,symbol,side,quantity,entry_price,current_price,
      liquidation_price,unrealized_pnl,leverage,entry_order_id,opened_at,risk_profile,opened_strategy,stop_loss,source)
      VALUES(?,'binance',?,'long',0.05,3000,3005,0,0,2,?,'2026-01-01','medium_term',?,2900,?)`,
      args:[symbol,symbol,String(101+symbols.indexOf(symbol)),symbol==="SOL"?"exchange_manual":"llm_resting_limit",
        symbol==="SOL"?"exchange_manual":"llm"]});
  }
  const stops = new Map<string,ReturnType<typeof stopDetails>>();
  let posts = 0, cancels = 0, closes = 0;
  const client:any = {
    getPositions:async()=>symbols.map(s=>({contract:s+"_USDT",positionSide:"LONG",size:0.05,
      entryPrice:3000,markPrice:3005,leverage:2})),
    getOpenOrders:async()=>[],getOpenConditionalOrders:async()=>[],
    getContractInfo:async()=>({priceTick:0.01}),
    getProtectiveStop:async(c:string)=>stops.get(c) ?? null,
    findProtectiveStop:async(c:string)=>stops.get(c) ?? null,
    placeProtectiveStop:async(c:string,side:"long",price:number)=>{
      const stop=stopDetails(c,String(801+posts++),side,price);
      stops.set(c,stop);
      return stop.id;
    },
    cancelProtectiveStop:async()=>{cancels++;},
  };
  await ensureNativeProtection(db,client);
  await db.execute("UPDATE positions SET stop_loss=2910 WHERE symbol='ETH'");
  const guard = () => ensureCryptoNativeProtectionOrEmergencyClose({db,client,symbol:"ETH",side:"long",
    positionUid:"ETH",quantity:0.05,allowEmergencyClose:true,haltReason:"resting_fill_protection_failed:ETH:101",
    emergencyCloseFn:async()=>{closes++;return {success:true};}});
  const result = await guard();
  assert.equal(result.protected,true);
  const eth = stops.get("ETH_USDT")!;
  assert.deepEqual(result.retainedStop,{orderId:eth.id,actual:2900,target:2910});
  assert.deepEqual([posts,cancels,closes],[2,0,0]);
  assert.equal((await getAccountHalt(db))?.closeRequired,false);
  assert.equal(stops.has("SOL_USDT"),false);
  assert.equal(stops.get("BTC_USDT")?.active,true);
  const positions = client.getPositions;
  client.getPositions = async () => (await positions()).map((p:any) =>
    p.contract==="ETH_USDT" ? {...p,size:0.07} : p);
  assert.equal((await guard()).protected,false);
  assert.equal((await getAccountHalt(db))?.closeRequired,false);
  assert.equal(closes,0);
  eth.closeAll = false;
  assert.equal((await guard()).protected,false);
  assert.equal((await getAccountHalt(db))?.closeRequired,false);
  assert.equal(closes,0);
  client.getPositions = positions;
  assert.equal((await guard()).protected,false);
  assert.equal(closes,1);
  assert.equal((await getAccountHalt(db))?.closeRequired,true);
  assert.equal((await getAccountHalt(db))?.reason,nativeReductionReason);
  client.getPositions = async () => (await positions()).map((p:any) =>
    p.contract==="ETH_USDT" ? {...p,size:0.07} : p);
  assert.equal((await guard()).protected,false);
  assert.equal(closes,1,"a stale reduction record cannot authorize closing mixed exposure");
  db.close();
}

async function accountEscalation(url:string) {
  const old = "resting_fill_protection_failed:ETH:101";
  const floor = "account_equity_floor_reached";
  for (const mode of ["legacy","reverse","concurrent","drawdown","missing"]) {
    const path = url+"-"+mode;
    let db = createClient({url:path});
    await db.executeMultiple(CREATE_TABLES_SQL);
    await bindRuntimeOwner(db);
    await initQuantStorage(db);
    const account = (total:string) => inspectAndApplyAccountSafety(db,{total,unrealisedPnl:"0"});
    if (mode==="drawdown") await seedConfiguredAccountHistory(db, 1000);
    const leg = () => latchAccountHalt(db,old,true);
    if (mode==="concurrent") {
      await Promise.all([leg(),account("20"),latchAccountHalt(db,nativeReductionReason,true)]);
    } else if (mode==="reverse") {
      await account("20");
      await leg();
    } else {
      const prior = await leg();
      assert(isNativeLegHalt(prior));
      if (mode==="missing") {
        await assert.rejects(account("unknown"));
        assert.deepEqual(await getAccountHalt(db),prior);
        db.close();
        continue;
      }
      if (mode==="drawdown") {
        await account("750");
      } else {
        await account("50");
      }
      assert.deepEqual((await getAccountHalt(db))?.previousHalt,prior);
    }
    db.close();
    db = createClient({url:path});
    const stored = (await getAccountHalt(db))!;
    assert.equal(stored.reason,mode==="drawdown"?"account_drawdown_force_close":floor);
    assert.equal(stored.closeScope,"account");
    assert.equal(isNativeLegHalt(stored),false);
    assert.equal(stored.closeRequired,true);
    assert.deepEqual(await leg(),stored);
    db.close();
  }
}

async function emergencyRestart(url: string, exchange: string) {
  process.env.EXCHANGE = exchange;
  process.env[exchange.toUpperCase()+"_USE_TESTNET"] = "true";
  process.env.TRADING_ACCOUNT_ID = "fixture-owner";
  const environment = quantEnvironment().id;
  let db = createClient({url});
  await db.executeMultiple(CREATE_TABLES_SQL);
  await bindRuntimeOwner(db);
  await initQuantStorage(db);
  for (const side of ["long","short"]) {
    await db.execute({sql:`INSERT INTO positions(position_uid,exchange,symbol,side,quantity,entry_price,current_price,
      liquidation_price,unrealized_pnl,leverage,entry_order_id,opened_at,risk_profile,opened_strategy,stop_loss)
      VALUES(?,?,'BTC',?,3,100,100,0,0,2,?,'2026-01-01','medium_term','manual',?)`,
      args:[side,exchange,side,"entry-"+side,side==="long"?90:110]});
  }
  let qty = 3, shortQty = 3, open = false;
  let ordinary: unknown[] = [], conditional: unknown[] = [];
  const client:any = {
    getPositions: async () => [{contract:"BTC_USDT",size:qty,positionSide:"LONG"},
      {contract:"BTC_USDT",size:-shortQty,positionSide:"SHORT"},{contract:"ETH_USDT",size:2,positionSide:"LONG"}],
    getOpenOrders: async () => open ? [{reduceOnly:true}] : ordinary,
    getOpenConditionalOrders: async () => conditional,
  };
  let attempts = 0;
  let released = false;
  client.getContractInfo=async()=>({priceTick:0.01});
  client.findProtectiveStop=async()=>released ? stopDetails("BTC_USDT","809","long",99) : null;
  await ensureCryptoNativeProtectionOrEmergencyClose({db,client,symbol:"BTC",side:"long",positionUid:"long",
    quantity:3,haltReason:"keltner_protection:BTC:entry-long",maxRetries:0,allowEmergencyClose:true,
    onBeforeEmergencyClose:()=>{released=true;},
    emergencyCloseFn:async()=>{attempts++;return {success:false};}});
  assert(released);
  assert.equal(attempts,0,"protection recovered at entry lock release");
  assert(await retryNativeReductions(db,client,async()=>assert.fail("recovered stop")));
  released=false;
  const now=new Date().toISOString();
  await ensureCryptoNativeProtectionOrEmergencyClose({db,client,symbol:"BTC",side:"long",positionUid:"long",
    quantity:3,haltReason:"keltner_protection:BTC:entry-long",maxRetries:0,allowEmergencyClose:true,
    emergencyCloseFn:async()=>{
      const stored = (await db.execute("SELECT value FROM system_config WHERE key='safety:native_reduction:long'")).rows[0];
      assert.deepEqual(JSON.parse(String(stored.value)),{environment,contract:"BTC_USDT",symbol:"BTC",side:"long",
        positionUid:"long",entryId:"entry-long",quantity:3});
      await db.execute({sql:`INSERT INTO quant_order_intents(client_order_id,environment,execution,symbol,action,
          status,request_json,context_json,created_at,updated_at) VALUES('unknown',?,'testnet','BTC','close','uncertain',
          '{}','{"position":{"position_uid":"long"}}',?,?)`,
          args:[environment,now,now]});
      attempts++;
      if (exchange === "okx") throw Error("lost receipt");
      return {success:false};
    }});
  assert.equal(attempts,1);
  assert(isNativeLegHalt((await getAccountHalt(db))!));
  assert.equal((await getAccountHalt(db))?.closeRequired,true);
  db.close();
  db=createClient({url});
  const calls:string[]=[];
  const retry=()=>retryNativeReductions(db,client,async owner=>{calls.push(owner.positionUid);});
  process.env.TRADING_ACCOUNT_ID="other";
  await retry();
  process.env.TRADING_ACCOUNT_ID="fixture-owner";
  assert.equal(await retry(),false,exchange+" must retain the target across restart");
  await db.execute("UPDATE quant_order_intents SET status='completed',order_id='exit' WHERE client_order_id='unknown'");
  await retry();
  qty=1;
  await retry();
  await db.execute("UPDATE positions SET quantity=1 WHERE position_uid='long'");
  await retry();
  await db.execute(`INSERT INTO trades(order_id,symbol,position_uid,side,type,quantity,price,leverage,timestamp,status)
    VALUES ('entry-long','BTC','long','long','open',3,100,2,'2026-01-01','filled'),
    ('exit','BTC','long','long','close',2,101,2,'2026-01-02','filled')`);
  open=true;
  await retry();
  open=false;
  ordinary=[{contract:"BTC_USDT",positionSide:"SHORT",size:2,is_reduce_only:true}];
  conditional=[{contract:"BTC_USDT",side:"buy",id:"unclear"}];
  await retry();
  conditional=[exchange==="gate" ? {initial:{contract:"BTC_USDT",auto_size:"close_short",reduce_only:true}} :
    exchange==="binance" ? {symbol:"BTCUSDT",positionSide:"SHORT",side:"BUY",closePosition:true} :
      {instId:"BTC-USDT-SWAP",posSide:"short",side:"buy",closeFraction:"1"}];
  assert.deepEqual(calls,[]);
  await retry();
  assert.deepEqual(calls,["long"]);
  ordinary=[]; conditional=[];
  await ensureCryptoNativeProtectionOrEmergencyClose({db,client,symbol:"BTC",side:"short",positionUid:"short",
    quantity:3,haltReason:"native_stop_failed:BTC",maxRetries:0,allowEmergencyClose:false});
  const dual:string[]=[];
  await assert.rejects(retryNativeReductions(db,client,async owner=>{
    dual.push(owner.side);
    if (owner.side==="long") throw Error("failed before dispatch");
    shortQty=0;
    await db.execute("DELETE FROM positions WHERE position_uid='short'");
  }),/failed before dispatch/);
  assert.deepEqual(dual.sort(),["long","short"]);
  assert.equal((await db.execute("SELECT 1 FROM system_config WHERE key='safety:native_reduction:short'")).rows.length,0);
  await db.execute("UPDATE positions SET entry_order_id='new' WHERE position_uid='long'");
  await retry();
  await db.execute("UPDATE positions SET position_uid='replacement',entry_order_id='entry-long' WHERE position_uid='long'");
  await retry();
  assert.deepEqual(calls,["long"]);
  db.close();
  delete process.env.TRADING_ACCOUNT_ID;
}

async function main() {
  Object.assign(process.env, { EXCHANGE:"binance",BINANCE_API_KEY:"fixture",BINANCE_API_SECRET:"fixture",BINANCE_USE_TESTNET:"true",BINANCE_USE_WEBSOCKET:"false" });
  const folder=mkdtempSync(join(tmpdir(),"native-recovery-")),source=join(folder,"source.db"),file=join(folder,"test.db");
  for (const exchange of ["gate","okx","binance"])
    await emergencyRestart("file:"+join(folder,exchange+".db").replaceAll("\\","/"),exchange);
  await restingGuard("file:"+join(folder,"guard.db").replaceAll("\\","/"));
  await accountEscalation("file:"+join(folder,"scope.db").replaceAll("\\","/"));
  await settledRecovery(`file:${join(folder,"settled.db").replaceAll("\\","/")}`);
  const seed=createClient({url:`file:${source.replaceAll("\\","/")}`});await seed.executeMultiple(CREATE_TABLES_SQL);await bindRuntimeOwner(seed);seed.close();copyFileSync(source,file);
  let db=createClient({url:`file:${file.replaceAll("\\","/")}`});
  let sequence=0, quantity=1, loseResponse=true, visible=true, wrongContract=false, loseCancelResponse=false, hideAfterCancel=false, cancellations=0;
  const remote=new Map<string,{clientId:string;details:ReturnType<typeof stopDetails>}>();
  const client:any={getPositions:async()=>quantity?[{contract:"BTC_USDT",size:quantity,entryPrice:100,leverage:20}]:[],getContractInfo:async()=>({priceTick:0.01}),
    getOpenOrders:async()=>[],getOpenConditionalOrders:async()=>[],
    placeProtectiveStop:async(c:string,s:"long"|"short",p:number,clientId:string)=>{
      assert.match(clientId,/^p[a-f0-9]{24}$/);
      const saved=(await db.execute("SELECT * FROM native_protection_intents WHERE status='submitted'")).rows;
      assert.equal(saved.length,1);assert.equal(saved[0].client_id,clientId,"Durable before network call");
      const id=String(++sequence);remote.set(id,{clientId,details:stopDetails(c,id,s,p)});
      if(loseResponse)throw new Error("accepted but response lost");return id;
    },
    getProtectiveStopByClientId:async(c:string,clientId:string)=>{
      const value=[...remote.values()].find(row=>row.clientId===clientId);
      return visible&&value?{...value.details,contract:wrongContract?"ETH_USDT":c}:null;
    },
    getProtectiveStop:async(_c:string,id:string)=>visible?{...remote.get(id)!.details}:null,
    cancelProtectiveStop:async(_c:string,id:string)=>{cancellations++;remote.get(id)!.details.active=false;if(hideAfterCancel)visible=false;if(loseCancelResponse)throw new Error("cancel accepted but response lost");}};
  await assert.rejects(()=>ensureNativeProtection(db,client),/response lost/);assert.equal(sequence,1);
  assert.equal((await pendingNativeProtections(db)).length,1);
  db.close();db=createClient({url:`file:${file.replaceAll("\\","/")}`});
  visible=false;await assert.rejects(()=>ensureNativeProtection(db,client),/禁止重复提交/);assert.equal(sequence,1);
  await latchAccountHalt(db,"native_stop_verification_failed");
  await assert.rejects(()=>clearAccountHaltAfterReconciliation(db,client),/原生保护单仍待恢复/);
  process.env.BINANCE_API_KEY="other-account";visible=true;
  await assert.rejects(()=>ensureNativeProtection(db,client),/账户或交易环境不一致/);assert.equal(sequence,1);
  process.env.BINANCE_API_KEY="fixture";wrongContract=true;
  await assert.rejects(()=>ensureNativeProtection(db,client),/合约或编号不一致/);wrongContract=false;
  await ensureNativeProtection(db,client);assert.equal(sequence,1);assert.equal((await pendingNativeProtections(db)).length,0);
  const intent=(await db.execute("SELECT * FROM native_protection_intents")).rows[0];assert.equal(intent.status,"verified");assert.equal(intent.order_id,"1");
  await assert.rejects(()=>db.execute("UPDATE native_protection_intents SET order_id='other'"),/immutable/);
  await assert.rejects(()=>db.execute("DELETE FROM native_protection_intents"),/immutable/);
  quantity=0;visible=false;
  await assert.rejects(()=>ensureNativeProtection(db,client),/保留追踪/);
  assert.equal(cancellations,0);assert.equal((await pendingNativeProtections(db)).length,1);
  await assert.rejects(()=>clearAccountHaltAfterReconciliation(db,client),/原生保护单仍待恢复/);
  visible=true;loseCancelResponse=true;
  await assert.rejects(()=>ensureNativeProtection(db,client),/cancel accepted/);
  assert.equal(remote.get("1")!.details.active,false);assert.equal(cancellations,1);
  assert.equal((await db.execute("SELECT status FROM native_protection_intents WHERE order_id='1'")).rows[0].status,"verified");
  // A failed local terminal write must retain tracking even after remote cancellation.
  await db.execute("CREATE TRIGGER reject_terminal BEFORE UPDATE ON native_protection_intents WHEN NEW.status='closed' BEGIN SELECT RAISE(ABORT,'terminal write failed'); END");
  await assert.rejects(()=>ensureNativeProtection(db,client),/terminal write failed/);
  assert.equal(cancellations,1);assert.equal((await pendingNativeProtections(db)).length,1);
  await db.execute("DROP TRIGGER reject_terminal");
  db.close();db=createClient({url:`file:${file.replaceAll("\\","/")}`});
  loseCancelResponse=false;await ensureNativeProtection(db,client);assert.equal(cancellations,1,"Recovery queries terminal status instead of sending another cancel");
  assert.equal((await db.execute("SELECT status FROM native_protection_intents WHERE order_id='1'")).rows[0].status,"closed");
  assert.equal((await pendingNativeProtections(db)).length,0);
  await clearAccountHaltAfterReconciliation(db,client);
  // Lost POST response followed by a closed position must still recover and cancel the order.
  quantity=1;await assert.rejects(()=>ensureNativeProtection(db,client),/response lost/);assert.equal(sequence,2);
  quantity=0;visible=false;await assert.rejects(()=>ensureNativeProtection(db,client),/保留追踪/);
  visible=true;hideAfterCancel=true;
  await assert.rejects(()=>ensureNativeProtection(db,client),/保留追踪/);
  assert.equal((await pendingNativeProtections(db)).length,1,"A successful cancel response plus missing detail is not terminal evidence");
  const beforeRetry=cancellations;visible=true;hideAfterCancel=false;
  await ensureNativeProtection(db,client);assert.equal(remote.get("2")!.details.active,false);assert.equal(cancellations,beforeRetry);
  assert.equal((await pendingNativeProtections(db)).length,0);
  assert.equal((await db.execute("SELECT status FROM native_protection_intents WHERE order_id='2'")).rows[0].status,"closed");
  // A durable write failure occurs before the POST. Both writes roll back.
  await db.execute("CREATE TRIGGER reject_pointer BEFORE INSERT ON system_config WHEN NEW.key LIKE 'safety:native_stop:%' BEGIN SELECT RAISE(ABORT,'pointer failed'); END;");
  quantity=1;await assert.rejects(()=>ensureNativeProtection(db,client),/pointer failed/);assert.equal(sequence,2);
  assert.equal((await pendingNativeProtections(db)).length,0);await db.execute("DROP TRIGGER reject_pointer");
  // Exchanges without documented client-ID recovery keep the unknown result, even when flat.
  delete client.getProtectiveStopByClientId;
  await assert.rejects(()=>ensureNativeProtection(db,client),/response lost/);quantity=0;
  await assert.rejects(()=>ensureNativeProtection(db,client),/不能按客户端标识恢复/);assert.equal(sequence,3);
  assert.equal((await pendingNativeProtections(db)).length,1);
  // Even loss of the operational pointer cannot silently lift the entry gate.
  await db.execute("DELETE FROM system_config WHERE key LIKE 'safety:native_stop:%'");
  assert.equal((await pendingNativeProtections(db)).length,1);
  quantity=1;await assert.rejects(()=>ensureNativeProtection(db,client),/恢复指针不一致/);assert.equal(sequence,3);
  db.close();const original=createClient({url:`file:${source.replaceAll("\\","/")}`});
  assert.equal((await original.execute("SELECT name FROM sqlite_master WHERE name='native_protection_intents'")).rows.length,0);original.close();

  const b={algoId:"42",symbol:"BTCUSDT",algoType:"CONDITIONAL",orderType:"STOP_MARKET",side:"SELL",positionSide:"LONG",algoStatus:"NEW",triggerPrice:"99.85",closePosition:true,workingType:"MARK_PRICE",priceProtect:false,goodTillDate:0,clientAlgoId:"pfixture"};
  const { BinanceClient }=await import("../../src/services/binanceClient");const binance=new BinanceClient("fixture","fixture",true,false);
  (binance as any).signedFetch=async(path:string,args:any,method:string)=>{assert.equal(path,"/fapi/v1/algoOrder");assert.equal(args.clientAlgoId,"pfixture");assert(["POST","GET"].includes(method));return b;};
  assert.equal(await binance.placeProtectiveStop("BTC_USDT","long",99.85,"pfixture"),"42");assert.equal((await binance.getProtectiveStopByClientId("BTC_USDT","pfixture"))!.id,"42");
  (binance as any).signedFetch=async()=>({...b,clientAlgoId:"another"});await assert.rejects(()=>binance.getProtectiveStopByClientId("BTC_USDT","pfixture"),/标识不一致/);
  const o={algoId:"42",algoClOrdId:"pfixture",instId:"BTC-USDT-SWAP",state:"live",side:"sell",posSide:"long",ordType:"conditional",closeFraction:"1",slTriggerPx:"99.85",slTriggerPxType:"mark",slOrdPx:"-1"};
  const { OkxClient }=await import("../../src/services/okxClient");const okx=new OkxClient("fixture","fixture","fixture",true,false);
  (okx as any).request=async(method:string,path:string,args:any,body:any)=>{assert.equal(path,"/api/v5/trade/order-algo");assert.equal((method==="GET"?args:body).algoClOrdId,"pfixture");return [o];};
  assert.equal(await okx.placeProtectiveStop("BTC_USDT","long",99.85,"pfixture"),"42");assert.equal((await okx.getProtectiveStopByClientId("BTC_USDT","pfixture"))!.id,"42");
  (okx as any).request=async()=>[o,o];await assert.rejects(()=>okx.getProtectiveStopByClientId("BTC_USDT","pfixture"),/不唯一/);

  // Auto-cancelled stop race on flat cleanup (e.g. Binance TP filled -> -2011 Unknown order sent on DELETE):
  // must re-verify terminal status via getProtectiveStop instead of false-halting, while still failing closed if still active.
  for (const [venue, cancelErrorMsg] of [
    ["binance", "Binance DELETE /fapi/v1/algoOrder failed: 400 (code -2011) Unknown order sent."],
    ["okx", "OKX 撤销保护单失败: 51400 Cancellation failed as the order does not exist"],
    ["gate", "Gate DELETE price_orders failed: 404 AUTO_ORDER_NOT_FOUND"],
  ] as const) {
    const raceDir = mkdtempSync(join(tmpdir(), `np-cancel-race-${venue}-`));
    const raceDb = createClient({ url: `file:${join(raceDir, "test.db").replaceAll("\\", "/")}` });
    await raceDb.executeMultiple(CREATE_TABLES_SQL);
    const prevExchange = process.env.EXCHANGE;
    process.env.EXCHANGE = venue;
    if (venue === "okx") Object.assign(process.env, { OKX_API_KEY: "fixture", OKX_USE_TESTNET: "true" });
    if (venue === "gate") Object.assign(process.env, { GATE_API_KEY: "fixture", GATE_USE_TESTNET: "true" });
    try {
      await bindRuntimeOwner(raceDb);
      await initQuantStorage(raceDb);
      const raceEnv = quantEnvironment().id;
      const raceKey = `safety:native_stop:ZEC_USDT:long`;
      await raceDb.execute({
        sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)",
        args: [raceKey, JSON.stringify({ contract: "ZEC_USDT", side: "long", id: "9001", price: 726.78, environment: raceEnv }), new Date().toISOString()],
      });
      // Case 1: DELETE throws already-gone because exchange auto-cancelled right after TP; next read confirms active=false -> clean close, 0 halt
      let reads = 0;
      const raceClient: any = {
        getPositions: async () => [],
        getOpenOrders: async () => [],
        getOpenConditionalOrders: async () => [],
        getContractInfo: async () => ({ priceTick: 0.01 }),
        placeProtectiveStop: async () => "9002",
        findProtectiveStop: async () => null,
        getProtectiveStop: async (c: string, id: string) => ({
          ...stopDetails(c, id, "long", 726.78, ++reads === 1),
          environment: raceEnv,
        }),
        cancelProtectiveStop: async () => { throw new Error(cancelErrorMsg); },
      };
      await ensureNativeProtection(raceDb, raceClient);
      assert.equal(await getAccountHalt(raceDb), null, `${venue}: confirmed terminal stop after already-gone DELETE must not halt`);
      assert.equal((await raceDb.execute({ sql: "SELECT 1 FROM system_config WHERE key=?", args: [raceKey] })).rows.length, 0);

      // Case 2: Fail-closed when DELETE throws already-gone BUT exchange read still shows active=true
      await raceDb.execute({
        sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)",
        args: [raceKey, JSON.stringify({ contract: "ZEC_USDT", side: "long", id: "9003", price: 726.78, environment: raceEnv }), new Date().toISOString()],
      });
      raceClient.getProtectiveStop = async (c: string, id: string) => ({
        ...stopDetails(c, id, "long", 726.78, true),
        environment: raceEnv,
      });
      await assert.rejects(() => ensureNativeProtection(raceDb, raceClient), /Unknown order|51400|AUTO_ORDER_NOT_FOUND/);
      assert.ok(await getAccountHalt(raceDb), `${venue}: active stop after already-gone DELETE must still fail closed`);
    } finally {
      process.env.EXCHANGE = prevExchange;
      raceDb.close();
    }
  }

  console.log("PASS native protection submission recovery: durable intent, atomic writes, lost ACK, reopen, identity, entry/halt gate, flat cleanup, unsupported exchange, actual adapters");
}
main().then(()=>process.exit(0)).catch(error=>{console.error(error);process.exit(1);});
