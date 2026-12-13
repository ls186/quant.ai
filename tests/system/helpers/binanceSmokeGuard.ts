import assert from "node:assert/strict";
import {mkdtempSync,readFileSync,realpathSync,copyFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,basename,dirname} from "node:path";
import {exchangeIdentifier} from "../../../src/utils/exchangeIdentifier";
import {exchangeDecimal} from "../../../src/utils/exchangeDecimal";

export function smokeWorkspace(resume?: string, now = Date.now()) {
  if(!resume)return {runtime:mkdtempSync(join(tmpdir(),"binance-quant-smoke-"))};
  const runtime=realpathSync(resume),temporary=realpathSync(tmpdir());
  assert(dirname(runtime)===temporary&&basename(runtime).startsWith("binance-quant-smoke-"),"Resume only an isolated smoke directory");
  assert.equal(realpathSync(join(runtime,"trading.db")),join(runtime,"trading.db"),"Resume refuses a redirected database");
  const previous=JSON.parse(readFileSync(join(runtime,"report.json"),"utf8"));
  assert(previous.protocol===1&&realpathSync(previous.runtime)===runtime&&previous.status!=="running","Previous smoke is missing or still running");
  assert(previous.options?.execute===true,"Resume requires an execution ledger");
  const lastOpen=previous.cases?.at(-1)?.open;
  if(lastOpen?.success===false && lastOpen.eligibleAt!==undefined){
    // Check the original JSON timestamp before archiving, opening the ledger or accessing the exchange.
    const timestamp=lastOpen.eligibleAt;
    assert(typeof timestamp==="string" && /(?:Z|[+-]\d{2}:\d{2})$/.test(timestamp),"Resume retry deadline requires an explicit timezone");
    const deadline=Date.parse(timestamp);
    assert(Number.isFinite(deadline)&&Number.isFinite(now),"Invalid resume retry deadline");
    assert(now>=deadline,`Resume must wait until ${timestamp}`);
  }
  const previousReport=join(runtime,`report-before-resume-${Date.now()}.json`);copyFileSync(join(runtime,"report.json"),previousReport);
  return {runtime,previousReport,previousEnvironment:String(previous.environment),previousOptions:previous.options};
}

/** Only an explicit pre-submit cooldown may schedule another attempt; unknown orders never qualify. */
export function smokeCooldownUntil(result: any, now=Date.now()): number | null {
  if(result?.success!==false||result.reasonCode!=="recent_close_cooldown"||result.quantOrderIntentId)return null;
  const deadline=Date.parse(result.eligibleAt),delay=Number(result.retryAfterMs);
  assert(Number.isFinite(deadline)&&deadline>now&&deadline<=now+1800000&&Number.isFinite(delay)&&delay>0&&delay<=1800000,"Invalid smoke cooldown window");
  return deadline+1000;
}

export function smokeOptions(env: NodeJS.ProcessEnv, execute: boolean, nativeTrigger=false, lostEntryResponse=false, candidateProfile?: string, minuteScalp=false, latencyBaseline=false, validationProfit=false, xrpProtectionVisibility=false, budgetIoc=false) {
  assert.equal(env.EXCHANGE,"binance","Smoke requires EXCHANGE=binance");
  assert.equal(env.BINANCE_USE_TESTNET,"true","Smoke forbids mainnet");
  assert(env.BINANCE_API_KEY&&env.BINANCE_API_SECRET,"Testnet credentials required");
  assert(candidateProfile===undefined||candidateProfile==="medium_term"||candidateProfile==="long_term","Invalid candidate profile");
  assert(!candidateProfile||(!nativeTrigger&&!lostEntryResponse),"Candidate smoke cannot combine with quant fault modes");
  assert(!minuteScalp||(!candidateProfile&&!nativeTrigger&&!lostEntryResponse),"Minute scalp smoke cannot combine with other modes");
  assert(!latencyBaseline||(!minuteScalp&&!candidateProfile&&!nativeTrigger&&!lostEntryResponse),"Latency baseline cannot combine with other modes");
  assert(!validationProfit||(!minuteScalp&&!candidateProfile&&!nativeTrigger&&!lostEntryResponse&&!latencyBaseline),"Validation profit cannot combine with other modes");
  assert(!xrpProtectionVisibility||(lostEntryResponse&&!nativeTrigger&&!candidateProfile&&!minuteScalp&&!latencyBaseline&&!validationProfit),
    "XRP protection visibility requires the original order recovery path");
  assert(!budgetIoc||(!nativeTrigger&&!lostEntryResponse&&!candidateProfile&&!minuteScalp&&!latencyBaseline&&!validationProfit&&!xrpProtectionVisibility),
    "Budget IOC smoke cannot combine with other modes");
  const latencyProbe=minuteScalp||latencyBaseline;
  const side=env.BINANCE_SMOKE_SIDE||'long';
  assert(side==='long'||((minuteScalp||xrpProtectionVisibility||budgetIoc)&&side==='short'),'Short smoke requires a supported test mode');
  const symbol=env.BINANCE_SMOKE_SYMBOL||(validationProfit?"XRP":candidateProfile||budgetIoc?"ETH":"BTC");
  const margin=Number(env.BINANCE_SMOKE_AMOUNT_USDT||(validationProfit||budgetIoc?10:20));
  const leverages=(env.BINANCE_SMOKE_LEVERAGES||env.BINANCE_SMOKE_LEVERAGE||(budgetIoc?"5":candidateProfile||latencyProbe||validationProfit?"2":nativeTrigger||lostEntryResponse?"20":"10,20")).split(",").map(Number);
  assert(/^[A-Z0-9]+$/.test(symbol)&&symbol.length<=16,"Invalid smoke symbol");
  assert(Number.isFinite(margin)&&margin>=5&&margin<=20,"Smoke margin must be 5–20 USDT");
  assert(leverages.length>0&&leverages.length<=3&&new Set(leverages).size===leverages.length&&
    leverages.every(n=>Number.isInteger(n)&&n>=(candidateProfile||latencyProbe||validationProfit||xrpProtectionVisibility||budgetIoc?1:10)&&n<=(candidateProfile?5:50)&&n<=Number(env.MAX_LEVERAGE)),"Smoke leverage outside test bounds or MAX_LEVERAGE");
  assert(!budgetIoc||(symbol==="ETH"&&leverages.length===1&&leverages[0]===5&&margin<=10),
    "Budget IOC smoke requires ETH at 5x with at most 10 USDT margin");
  assert(!xrpProtectionVisibility||(symbol==="XRP"&&side==="short"&&leverages.length===1&&leverages[0]===5&&margin<=10),
    "XRP protection visibility requires XRP short at 5x with at most 10 USDT margin");
  assert(!validationProfit||(leverages.length===1&&leverages[0]<=2&&margin<=10),"Validation profit smoke requires one 1–2x leverage and at most 10 USDT margin");
  assert(!candidateProfile||leverages.length===1,"Candidate smoke requires one leverage per run");
  assert(!latencyProbe||(leverages.length===1&&leverages[0]<=20&&['BTC','ETH'].includes(symbol)),"Latency smoke requires BTC/ETH and one 1–20x leverage");
  assert(!nativeTrigger||leverages.length===1,"Native trigger smoke requires one leverage per run");
  assert(!lostEntryResponse||(!nativeTrigger&&leverages.length===1),"Lost entry response requires one leverage and cannot combine with native trigger");
  const triggerDistanceBps=Number(env.BINANCE_SMOKE_TRIGGER_DISTANCE_BPS||5);
  assert(Number.isFinite(triggerDistanceBps)&&triggerDistanceBps>=1&&triggerDistanceBps<=5,"Native trigger distance must be 1–5 bps (never looser than the original smoke stop)");
  const profile: "medium_term" | "long_term" | undefined=candidateProfile;
  return {symbol,side:side as 'long'|'short',margin,leverages,execute,nativeTrigger,lostEntryResponse,triggerDistanceBps,...(profile?{candidateProfile:profile}:{}),...(minuteScalp?{minuteScalp:true}:{}),...(latencyBaseline?{latencyBaseline:true}:{}),...(validationProfit?{validationProfit:true}:{}),...(xrpProtectionVisibility?{xrpProtectionVisibility:true}:{}),...(budgetIoc?{budgetIoc:true}:{})};
}

export function smokeMarkSample(captured:{observedAt:number;receipt:any}|undefined,symbol:string,now=Date.now()) {
  assert(captured&&Number.isSafeInteger(captured.observedAt)&&captured.observedAt<=now&&now-captured.observedAt<=15000,"Missing or stale mark receipt");
  assert.equal(captured.receipt?.symbol,symbol+"USDT");
  const price=exchangeDecimal(captured.receipt.markPrice,"Smoke mark price"),time=exchangeDecimal(captured.receipt.time,"Smoke mark timestamp");
  assert(price>0&&Number.isSafeInteger(time)&&time<=captured.observedAt+5000&&captured.observedAt-time<=15000,"Invalid or stale mark price");
  return {price,time,observedAt:captured.observedAt};
}

/** A flat account alone cannot prove that our conditional order caused the exit. */
export function smokeTriggeredOrder(receipt:any,expected:{algoId:string;symbol:string;price:number;startedAt:number},now=Date.now()):string {
  assert.equal(exchangeIdentifier(receipt?.algoId),expected.algoId);
  assert.equal(receipt.symbol,expected.symbol+"USDT");
  assert.equal(receipt.side,"SELL");assert.equal(receipt.positionSide,"LONG");
  assert.equal(receipt.orderType,"STOP_MARKET");assert.equal(receipt.workingType,"MARK_PRICE");
  assert(receipt.closePosition===true||receipt.closePosition==="true");
  assert(["TRIGGERED","FINISHED"].includes(receipt.algoStatus),"Conditional order has not triggered");
  assert(Number(receipt.triggerPrice)===expected.price,"Triggered protection price differs from verified price");
  assert(Number.isSafeInteger(receipt.triggerTime)&&receipt.triggerTime>=expected.startedAt&&receipt.triggerTime<=now,"Missing or invalid trigger time");
  const orderId=exchangeIdentifier(receipt.actualOrderId);assert(orderId!=="0","Missing actual execution order");return orderId;
}

/** Independent boundary for this manual test. No LLM or production endpoint is reachable. */
export function smokeTransportGuard(options: ReturnType<typeof smokeOptions>, transport: typeof fetch, hideFirstProtectionList=false) {
  assert(!hideFirstProtectionList||options.xrpProtectionVisibility,"List fault is only supported for XRP protection visibility");
  const calls: {method:string;path:string;orderSide?:string}[]=[];
  const discardedEntries: {orderId:string;clientOrderId:string;symbol:string;observedAt:number}[]=[];
  let entrySubmitted=false;
  const openingSide=options.side==='short'?'SELL':'BUY',closingSide=options.side==='short'?'BUY':'SELL';
  const protectionReceipts=new Map<string,{observedAt:number;receipt:any}>();
  const markReceipts=new Map<string,{observedAt:number;receipt:any}>();
  const protectionVisibility: {algoId?:string;acceptedAt?:number;injectedAt?:number;foundInOpenListAt?:number;
    listMissAt?:number;listContainedOrder?:boolean;detailRetryAt?:number}={};
  const limits={maximumQuantity:0,restoreLeverage:0,cleanupOnly:false,blockedUntil:0};
  const guarded:typeof fetch=async(input,init={})=>{
    const url=new URL(typeof input==="string"||input instanceof URL?input:input.url);
    const method=(init.method||(input instanceof Request?input.method:"GET")).toUpperCase();
    assert(Date.now()>=limits.blockedUntil,`Binance testnet REST suspended until ${new Date(limits.blockedUntil).toISOString()}`);
    assert(url.protocol==="https:"&&["testnet.binancefuture.com","demo-fapi.binance.com"].includes(url.hostname)&&
      !url.port&&!url.username&&!url.password,"Smoke forbids non-testnet destinations");
    if(method!=="GET"){
      assert(options.execute,"Preflight does not permit writes; use --execute for testnet trading");
      const q=url.searchParams;
      if(method==="POST"&&url.pathname==="/fapi/v1/leverage"){
        assert.equal(q.get("symbol"),options.symbol+"USDT");
        if(limits.cleanupOnly)assert.equal(Number(q.get("leverage")),limits.restoreLeverage,"Cleanup only restores the original leverage");
        assert([...options.leverages,limits.restoreLeverage].filter(n=>n>0).includes(Number(q.get("leverage"))),"Unexpected leverage change");
      }else if(method==="POST"&&url.pathname==="/fapi/v1/order"){
        assert.equal(q.get("symbol"),options.symbol+"USDT");assert.equal(q.get("positionSide"),(options.side||'long').toUpperCase());
        assert(["BUY","SELL"].includes(q.get("side")||""));
        if(limits.cleanupOnly)assert.equal(q.get("side"),closingSide,"Cleanup forbids opening orders");
        const entryPrefix=options.candidateProfile&&q.get("side")==="BUY"?"c":"q";
        assert(new RegExp(`^${entryPrefix}[a-f0-9]{24}$`).test(q.get("newClientOrderId")||""),"Order requires a durable lifecycle client ID");
        const quantity=Number(q.get("quantity"));
        assert(quantity>0&&Number.isFinite(quantity)&&quantity<=limits.maximumQuantity,"Smoke quantity cap exceeded");
        if((options.minuteScalp||options.xrpProtectionVisibility||options.budgetIoc)&&q.get('side')===openingSide) {
          assert.equal(q.get('type'),'LIMIT','Smoke entry must be an exchange-protected limit');
          assert.equal(q.get('timeInForce'),'IOC','Smoke entry must not rest on the book');
          assert(Number(q.get('price'))>0,'Smoke entry requires a price bound');
        }
        if((options.lostEntryResponse||options.candidateProfile||options.minuteScalp||options.latencyBaseline||options.validationProfit||options.budgetIoc)&&q.get("side")===openingSide){
          assert(!entrySubmitted,"Smoke permits only one entry submission");
          entrySubmitted=true;
        }
      }else if(method==="POST"&&url.pathname==="/fapi/v1/algoOrder"){
        assert(!limits.cleanupOnly,"Cleanup forbids new protective orders");
        assert.equal(q.get("symbol"),options.symbol+"USDT");assert.equal(q.get("side"),closingSide);
        assert.equal(q.get("positionSide"),(options.side||'long').toUpperCase());assert.equal(q.get("closePosition"),"true");
        assert.equal(q.get("type"),"STOP_MARKET");assert(q.get("clientAlgoId"),"Protection requires a durable client ID");
      }else if(method==="DELETE"&&["/fapi/v1/order","/fapi/v1/algoOrder"].includes(url.pathname)){
        assert(q.get("orderId")||q.get("algoId"),"Cancel requires an identified order");
        if(url.pathname==="/fapi/v1/order")assert.equal(q.get("symbol"),options.symbol+"USDT");
      }else throw new Error("Smoke rejects unrelated exchange writes");
    }
    calls.push({method,path:url.pathname,...(method==="POST"&&url.pathname==="/fapi/v1/order"?{orderSide:url.searchParams.get("side")!}:{})});
    if(options.xrpProtectionVisibility&&method==="GET"&&url.pathname==="/fapi/v1/algoOrder"&&
        protectionVisibility.algoId&&url.searchParams.get("algoId")===protectionVisibility.algoId&&!protectionVisibility.injectedAt){
      protectionVisibility.injectedAt=Date.now();
      return Response.json({code:-2013,msg:"Order does not exist."},{status:400});
    }
    const response=await transport(input,{...init,redirect:"error",signal:AbortSignal.any([...(init.signal?[init.signal]:[]),AbortSignal.timeout(20000)])});
    if(response.status===418){
      const body=await response.clone().json().catch(()=>undefined);
      const deadline=Number(/banned until (\d+)/i.exec(String(body?.msg||""))?.[1]);
      limits.blockedUntil=Math.max(Date.now()+60_000,Number.isSafeInteger(deadline)?deadline:0);
    }
    if(options.lostEntryResponse&&method==="POST"&&url.pathname==="/fapi/v1/order"&&url.searchParams.get("side")===openingSide&&response.ok){
      // The actual accepted receipt is test evidence only; recovery must discover the order from its durable client ID.
      const receipt=await response.json();
      assert.equal(receipt.clientOrderId,url.searchParams.get("newClientOrderId"));
      assert.equal(receipt.symbol,options.symbol+"USDT");
      discardedEntries.push({orderId:exchangeIdentifier(receipt.orderId),clientOrderId:receipt.clientOrderId,symbol:receipt.symbol,observedAt:Date.now()});
      throw new TypeError("fetch failed: smoke deliberately discarded the accepted entry response");
    }
    if(options.xrpProtectionVisibility&&method==="POST"&&url.pathname==="/fapi/v1/algoOrder"&&response.ok){
      const receipt=await response.clone().json();
      assert.equal(receipt.clientAlgoId,url.searchParams.get("clientAlgoId"));
      assert.equal(receipt.symbol,options.symbol+"USDT");
      protectionVisibility.algoId ??= exchangeIdentifier(receipt.algoId);
      protectionVisibility.acceptedAt ??= Date.now();
    }
    if(options.xrpProtectionVisibility&&method==="GET"&&url.pathname==="/fapi/v1/openAlgoOrders"&&
        protectionVisibility.injectedAt&&response.ok){
      const rows=await response.clone().json();
      if(hideFirstProtectionList&&!protectionVisibility.listMissAt&&url.searchParams.get("symbol")==="XRPUSDT"){
        assert(Array.isArray(rows),"Expected a real testnet activity list");
        const visible=rows.filter(row=>String(row.algoId)!==protectionVisibility.algoId);
        protectionVisibility.listContainedOrder=rows.length!==visible.length;
        protectionVisibility.listMissAt=Date.now();
        return Response.json(visible);
      }
      if(Array.isArray(rows)&&rows.some(row=>String(row.algoId)===protectionVisibility.algoId&&row.algoStatus==="NEW"))
        protectionVisibility.foundInOpenListAt ??= Date.now();
    }
    if(method==="GET"&&url.pathname==="/fapi/v1/algoOrder"&&response.ok){
      const receipt=await response.clone().json();
      if(receipt?.algoId)protectionReceipts.set(exchangeIdentifier(receipt.algoId),{observedAt:Date.now(),receipt});
      if(hideFirstProtectionList&&protectionVisibility.listMissAt&&
          url.searchParams.get("algoId")===protectionVisibility.algoId&&
          String(receipt?.algoId)===protectionVisibility.algoId&&receipt?.algoStatus==="NEW")
        protectionVisibility.detailRetryAt ??= Date.now();
    }
    if(method==="GET"&&url.pathname==="/fapi/v1/premiumIndex"&&response.ok){
      const receipt=await response.clone().json();
      if(receipt?.symbol)markReceipts.set(String(receipt.symbol),{observedAt:Date.now(),receipt});
    }
    return response;
  };
  return {fetch:guarded,calls,limits,protectionReceipts,markReceipts,discardedEntries,protectionVisibility};
}
