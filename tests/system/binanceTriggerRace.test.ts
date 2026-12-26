import { bindRuntimeOwner } from "../../src/quant/environment";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { BinanceClient } from "../../src/services/binanceClient";
import { ensureNativeProtection } from "../../src/services/nativeProtection";
import { getAccountHalt } from "../../src/services/accountSafety";
import { mockNativeStops } from "./helpers/protectiveStops";

process.env.TRADING_ACCOUNT_ID = "offline-binanceTriggerRace";
Object.assign(process.env, { EXCHANGE:"binance",BINANCE_API_KEY:"fixture",BINANCE_API_SECRET:"fixture",BINANCE_USE_TESTNET:"true",BINANCE_USE_WEBSOCKET:"false" });
const raw = { algoId:"123",symbol:"TRBUSDT",positionSide:"SHORT",side:"BUY",algoType:"CONDITIONAL",
  orderType:"STOP_MARKET",closePosition:true,workingType:"MARK_PRICE",priceProtect:false,
  triggerPrice:"11.448",goodTillDate:0,clientAlgoId:"native",actualType:"MARKET",actualQty:"222",
  actualOrderId:"331057488",triggerTime:Date.now() };
function adapter(states:string[]) {
  const api = Object.create(BinanceClient.prototype);
  api.signedFetch = async (path:string, params:any) => {
    assert.equal(path,"/fapi/v1/algoOrder");
    assert.equal(params.algoId,"123");
    return {...raw,algoStatus:states.length>1?states.shift():states[0]};
  };
  return api;
}
for(const mode of ["flat","residual","reopened","alias","invalid","unknown","stuck"]) {
  const db=createClient({url:"file::memory:"});
  await db.executeMultiple(CREATE_TABLES_SQL);
  await bindRuntimeOwner(db);
  const positions=[{contract:"TRB_USDT",size:-222,entryPrice:11.257,leverage:2,positionSide:"SHORT"}];
  const client:any={...mockNativeStops("123"),getContractInfo:async()=>({priceTick:0.001}),getPositions:async()=>positions};
  await ensureNativeProtection(db,client);
  let reads=0,writes=0;
  client.getPositions=async(_:number,opts:any)=>{
    assert.equal(opts.forceRefresh,true);
    if(++reads===1 || mode==="residual" || (reads===3 && mode==="reopened"))return positions;
    if(mode==="alias")return [{...positions[0],contract:"TRBUSDT"}];
    return mode==="invalid"?[{}]:[];
  };
  const api=adapter(mode==="unknown"?["INVALID"]:mode==="stuck"?["TRIGGERING"]:["TRIGGERING","TRIGGERED","FINISHED"]);
  client.getProtectiveStop=api.getProtectiveStop.bind(api);
  client.placeProtectiveStop=client.cancelProtectiveStop=async()=>{writes++;throw Error("unexpected write");};
  if(mode==="flat"){
    await ensureNativeProtection(db,client);
    assert.equal(reads,3);
    assert(!await getAccountHalt(db));
    assert.equal((await db.execute("SELECT status FROM native_protection_intents")).rows[0].status,"verified");
    const { terminalKey } = await import("../../src/services/nativeStopRevision");
    const { quantEnvironment } = await import("../../src/quant/environment");
    assert.equal((await db.execute({ sql: "SELECT value FROM system_config WHERE key=?",
      args: [terminalKey(quantEnvironment().id, "TRB_USDT", "short", "123")] })).rows[0].value, "123");
  }else{
    await assert.rejects(()=>ensureNativeProtection(db,client));
    assert.equal((await getAccountHalt(db))?.reason,"native_stop_verification_failed");
  }
  assert.equal(writes,0);
  db.close();
}
console.log("PASS Binance trigger snapshots and fail-closed guards");
