import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { ensureNativeProtection } from "../../src/services/nativeProtection";
import { pendingNativeProtections } from "../../src/services/nativeProtectionJournal";
import { clearAccountHaltAfterReconciliation, latchAccountHalt } from "../../src/services/accountSafety";
import { stopDetails } from "./helpers/protectiveStops";

async function main() {
  Object.assign(process.env, { EXCHANGE:"binance",BINANCE_API_KEY:"fixture",BINANCE_API_SECRET:"fixture",BINANCE_USE_TESTNET:"true",BINANCE_USE_WEBSOCKET:"false" });
  const folder=mkdtempSync(join(tmpdir(),"native-recovery-")),source=join(folder,"source.db"),file=join(folder,"test.db");
  const seed=createClient({url:`file:${source.replaceAll("\\","/")}`});await seed.executeMultiple(CREATE_TABLES_SQL);seed.close();copyFileSync(source,file);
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
  console.log("PASS native protection submission recovery: durable intent, atomic writes, lost ACK, reopen, identity, entry/halt gate, flat cleanup, unsupported exchange, actual adapters");
}
main().then(()=>process.exit(0)).catch(error=>{console.error(error);process.exit(1);});
