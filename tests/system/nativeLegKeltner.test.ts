import "./helpers/safetyPreload.mjs";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { bindRuntimeOwner, quantEnvironment } from "../../src/quant/environment";
import { prepareQuantOrder, submitQuantOrder } from "../../src/quant/orderJournal";
import { recoverQuantOrders } from "../../src/quant/orderRecovery";
import { freezePositionPoolSnapshot, poolPositions } from "../../src/quant/positionPoolProof";
import { getAccountHalt } from "../../src/services/accountSafety";
import { ensureCryptoNativeProtectionOrEmergencyClose } from "../../src/services/cryptoOrderGateway";
import { ExchangeReadUnavailableError } from "../../src/services/exchangeReadFailure";
import { initMidTermTrendStorage } from "../../src/services/midTermTrendEngine";
import { ensureNativeProtection } from "../../src/services/nativeProtection";
import { retryNativeReductions } from "../../src/services/nativeProtectionReduction";
import { mockNativeStops } from "./helpers/protectiveStops";

process.env.TRADING_ACCOUNT_ID = "offline-nativeLegKeltner";
async function exercise(fresh: boolean) {
  const url="file:"+join(mkdtempSync(join(tmpdir(),"leg-keltner-")),"test.db").replaceAll("\\","/");
  let db=createClient({url});
  try {
    await db.executeMultiple(CREATE_TABLES_SQL);
    await bindRuntimeOwner(db);
    await initMidTermTrendStorage(db);
    const contract="BTC_USDT", stamp=Date.now()-1000;
    const common={execution:"testnet" as const,environmentId:quantEnvironment().id,symbol:"BTC"};
    let remaining=0, submits=0, faults=0, withEth=false, unavailable=false;
    let order={id:"101",contract,status:"finished",size:3,filled:2,fill_price:100};
    const entry={id:"01",orderId:"101",contract,positionSide:"long",side:"buy",quantity:2,
      price:100,fee:0.1,feeCurrency:"USDT",realizedPnl:0,timestamp:stamp};
    const fills=[entry];
    const stops=mockNativeStops("stop-1");
    const position=(symbol:string,size:number)=>({contract:symbol+"_USDT",size:String(size),
      positionSide:"LONG",entryPrice:"100",markPrice:"100",leverage:"2"});
    const client:any={
      ...stops, placeOrder:async()=>{submits++;return order;},
      getOrder:async()=>order, getOrderByClientId:async()=>order, getExecutionFills:async()=>fills,
      getOpenOrders:async()=>[],getOpenConditionalOrders:async()=>[],getPendingOrderRisk:async()=>[],
      getContractInfo:async()=>({quantoMultiplier:1,lotSize:1,priceTick:0.01,takerFeeRate:0.0005}),
      getPositions:async()=>[...(remaining?[position("BTC",remaining)]:[]),...(withEth?[position("ETH",1)]:[])],
      getProtectiveStop:async(c:string,id:string)=>{
        if (unavailable && c==="ETH_USDT") { faults++; throw new ExchangeReadUnavailableError("ETH 429"); }
        return stops.getProtectiveStop(c,id);
      },
    };
    const addEth=async()=>{
      await db.execute(`INSERT INTO positions(position_uid,exchange,symbol,side,quantity,entry_price,current_price,
        liquidation_price,unrealized_pnl,leverage,entry_order_id,opened_at,risk_profile,opened_strategy,stop_loss)
        VALUES('healthy','binance','ETH','long',1,100,100,0,0,2,'eth-entry','2026-01-01','medium_term','manual',95)`);
      withEth=true;
      await ensureNativeProtection(db,client);
      unavailable=true;
    };
    if (fresh) await addEth();
    const id=await prepareQuantOrder(db,{...common,action:"open",
      request:{contract,size:3,price:101,tif:"ioc",expectedLeverage:2},
      context:{keltner:{setup:{side:"long",reason:"fixture",metrics:{adx14:25,er20:0.4,atr14:2,extensionAtr:0.1}} as any,
        effectiveRiskPct:1,equity:1000,available:800,fundingStats:null,barClose:stamp,leverage:2,
        tick:0.01,stopDist:5,multiplier:1,liveCount:0,expiresAt:Date.now()+30000}}});
    await submitQuantOrder(db,client,id);
    remaining=2;
    assert.equal((await recoverQuantOrders(db,client))[0]?.status,"completed");
    const btc=(await poolPositions(db,"BTC","long"))[0];
    assert.equal(btc.stop_loss,95);
    if (!fresh) {
      const pool=await freezePositionPoolSnapshot(db,client,[btc]);
      const add=await prepareQuantOrder(db,{...common,action:"open",request:{contract,size:2,price:0},
        context:{position:btc,positionAddition:{version:1,reason:"dashboard_manual_add",persistLayer:true,
          maxMargin:150,pool,expiresAt:Date.now()+60000}}});
      order={...order,id:"102",size:2,filled:1};
      await submitQuantOrder(db,client,add);
      remaining=3;
      fills.push({...entry,id:"02",orderId:"102",quantity:1,fee:0.05,timestamp:Date.now()});
      assert.equal((await recoverQuantOrders(db,client))[0]?.status,"completed");
      await addEth();
      const result=await ensureCryptoNativeProtectionOrEmergencyClose({db,client,symbol:"BTC",side:"long",
        positionUid:String(btc.position_uid),quantity:3,haltReason:"keltner_protection:BTC:101",allowEmergencyClose:false});
      assert.equal(result.protected,true);
    }
    assert(faults>0);
    assert.equal((await getAccountHalt(db))?.closeRequired,false);
    const targets=async()=> (await db.execute("SELECT 1 FROM system_config WHERE key GLOB 'safety:native_reduction:*'")).rows;
    assert.equal((await targets()).length,0);
    const proof=await stops.getProtectiveStop(contract,"stop-1");
    assert(proof?.active && proof.closeAll && proof.reduceOnly && proof.triggerPrice===95);
    unavailable=false;
    // A pure read outage of the tracked BTC stop also conveys no close authority.
    client.getProtectiveStop=async(c:string,id:string)=>{
      if (c===contract) throw new ExchangeReadUnavailableError("BTC 429");
      return stops.getProtectiveStop(c,id);
    };
    let closes=0;
    const unknown=await ensureCryptoNativeProtectionOrEmergencyClose({db,client,symbol:"BTC",side:"long",
      positionUid:String(btc.position_uid),quantity:remaining,haltReason:"keltner_protection:BTC:101",
      allowEmergencyClose:true,maxRetries:0,emergencyCloseFn:async()=>{closes++;return {success:false};}});
    assert(!unknown.protected && !unknown.emergencyClosed);
    assert.equal(closes,0);
    assert.equal((await getAccountHalt(db))?.reason,"native_stop_verification_failed");
    assert.equal((await targets()).length,0);
    client.getProtectiveStop=stops.getProtectiveStop;
    await ensureNativeProtection(db,client);
    db.close(); db=createClient({url});
    assert.deepEqual(await recoverQuantOrders(db,client),[]);
    assert(await retryNativeReductions(db,client,async()=>assert.fail("healthy BTC must never be reduced")));
    assert.equal((await targets()).length,0);
    assert.equal((await poolPositions(db,"BTC","long"))[0].quantity,remaining);
    assert.equal(submits,fresh?1:2);
  } finally { db.close(); }
}

await exercise(true);
await exercise(false);
console.log("PASS Keltner receipt recovery and post-add guard isolate ETH 429 from verified BTC");
