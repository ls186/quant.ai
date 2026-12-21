// Archived readiness probe. No live or testnet submissions after V3.1.
if (process.argv.length) throw Error("1m strategy retired");
/** Testnet read-only critical-path probe: deliberately blocks immediately before every order POST.
 * Uses a separate evidence-only journal, never the trading ledger, and cannot execute a trade. */
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AsyncLocalStorage} from 'node:async_hooks';
import {monitorEventLoopDelay} from 'node:perf_hooks';
import {smokeOptions,smokeTransportGuard} from '../tests/system/helpers/binanceSmokeGuard';
import { binancePrivateRestBaseUrl } from "../src/services/binanceEndpointConfig";
import {OrderNotSubmittedError} from '../src/services/orderSubmissionError';
import {createSmokeLatency} from '../tests/system/helpers/smokeLatency';
const options=smokeOptions(process.env,false,false,false,undefined,true),output=process.argv[2];
assert(output,'Output path required');
const rounds=Number(process.env.MINUTE_READINESS_ROUNDS||30),gapMs=Number(process.env.MINUTE_READINESS_GAP_MS||15000);
assert(Number.isInteger(rounds)&&rounds>=1&&rounds<=240,'Readiness rounds must be 1–240');
assert(Number.isInteger(gapMs)&&gapMs>=5000&&gapMs<=60000,'Readiness interval must be 5–60 seconds');
const serviceAfter=Number(process.env.MINUTE_READINESS_SERVICE_AFTER||-1);
assert(Number.isInteger(serviceAfter)&&serviceAfter>=-1&&serviceAfter<rounds);
const tags=new AsyncLocalStorage<string>(),requestSources:any[]=[],limiterSamples:any[]=[];
let localOrigin='',activeNetwork=0,activeLimiter=0,service:any,serviceEvidence:any;
const eventLoop=monitorEventLoopDelay({resolution:20});eventLoop.enable();
const runtime=mkdtempSync(join(tmpdir(),'minute-scalp-readiness-'));
Object.assign(process.env,{DATABASE_URL:`file:${join(runtime,'probe.db').replaceAll('\\','/')}`,BINANCE_USE_WEBSOCKET:'false',
  TRADING_LOOPS_ENABLED:serviceAfter>=0?'true':'false',NOTIFICATION_ENABLED:'false',ENABLE_TELEGRAM_COMMANDS:'false',SCANNER_MARKET_DATA_SOURCE:'execution',
  SCANNER_WS_ENABLED:'false',SCANNER_REST_ENABLED:'true',BINANCE_FAPI_BASE_URL:binancePrivateRestBaseUrl(true),
  TRADING_SYMBOLS:'BTC,ETH',SYMBOL_FILTER_MODE:'whitelist',TELEGRAM_ENABLED:'false'});
const nativeFetch=globalThis.fetch;
const latency=createSmokeLatency(globalThis.fetch),guard=smokeTransportGuard(options,latency.fetch);
let blockedPosts=0,dispatchAt=0;
globalThis.fetch=async(input,init)=>{
  const url=new URL(typeof input==='string'||input instanceof URL?input:input.url);
  const method=(init?.method||(input instanceof Request?input.method:'GET')).toUpperCase();
  if(localOrigin&&url.origin===localOrigin){assert.equal(method,'GET');return nativeFetch(input,{...init,redirect:'error'});}
  if(method==='POST'&&url.pathname==='/fapi/v1/order'){
    assert.equal(tags.getStore(),'probe','Background services must never attempt exchange orders');
    assert(url.protocol==='https:'&&url.origin===binancePrivateRestBaseUrl(true)&&!url.port&&!url.username&&!url.password);
    assert.equal(url.searchParams.get('type'),'LIMIT');assert.equal(url.searchParams.get('timeInForce'),'IOC');
    assert.equal(url.searchParams.get('symbol'),options.symbol+'USDT');
    blockedPosts++;dispatchAt=Date.now();
    // No call to any transport. This error truthfully means not submitted; journal must be aborted.
    throw new OrderNotSubmittedError('readiness_probe_never_submits');
  }
  const observation={source:tags.getStore()||'setup',path:url.pathname,startedAt:Date.now(),durationMs:0};
  requestSources.push(observation);activeNetwork++;const started=performance.now();
  try{return await guard.fetch(input,init);}finally{observation.durationMs=performance.now()-started;activeNetwork--;}
};
const {createClient}=await import('@libsql/client');
const {CREATE_TABLES_SQL}=await import('../src/database/schema');
const {createExchangeClient}=await import('../src/services/exchangeClient');
const {DEFAULT_QUANT_CONFIG}=await import('../src/quant/strategies');
const {initQuantStorage,writeQuantConfig}=await import('../src/quant/storage');
const {bindQuantEnvironment,quantEnvironment}=await import('../src/quant/environment');
const {quantExecutionContext,validateQuantExecution,assertQuantEntryAllowed}=await import('../src/quant/executionContext');
const {buildOpenOrderExecutionParams}=await import('../src/services/openOrderExecution');
const {captureQuantEntryEstimate}=await import('../src/quant/entryEstimate');
const {riskConfigRevision}=await import('../src/quant/riskConfigRevision');
const {withRuntimeConfigSnapshot}=await import('../src/utils/runtimeConfig');
const {prepareQuantOrder,submitQuantOrder,pendingQuantOrders}=await import('../src/quant/orderJournal');
const {floorOrderQuantity}=await import('../src/utils/orderUtils');
const {tryAcquireTradeExecution}=await import('../src/utils/tradeExecutionLock');
const {exchangeRateLimiter}=await import('../src/services/exchangeRateLimiter');
const originalAcquire=exchangeRateLimiter.acquire.bind(exchangeRateLimiter);
exchangeRateLimiter.acquire=async(exchange,group)=>{
  const started=performance.now(),sample={source:tags.getStore()||'setup',group,startedAt:Date.now(),waitMs:0};
  limiterSamples.push(sample);activeLimiter++;
  try{await originalAcquire(exchange,group);}finally{sample.waitMs=performance.now()-started;activeLimiter--;}
};
// The real open-position tool already imports the trading agent before accepting a signal.
// Match that module lifecycle without preloading quotes, settings or risk decisions.
await import('../src/agents/tradingAgent');
const db=createClient({url:process.env.DATABASE_URL!});await db.executeMultiple(CREATE_TABLES_SQL);await initQuantStorage(db);await bindQuantEnvironment(db,'testnet');
if(serviceAfter>=0){const {initDatabase}=await import('../src/database/init');await initDatabase({exitOnError:false});}
const client=createExchangeClient(),contract=options.symbol+'_USDT',samples:any[]=[];
const persist=()=>writeFileSync(output,JSON.stringify({status:'readiness_only_no_orders',runtime,rounds,gapMs,samples,blockedPosts,
  serviceAfter,service:serviceEvidence||(service?{origin:service.origin,stats:service.snapshot(),apiSamples:service.apiSamples}:undefined),
  requestSources,limiterSamples,activeNetwork,activeLimiter,eventLoop:{p95Ms:eventLoop.percentile(95)/1e6,maxMs:eventLoop.max/1e6},
  transport:guard.calls,latency:latency.snapshot(),limitations:['critical_segment_only_not_full_risk_pipeline','no_exchange_order_POST_reached_network','no_profit_or_fill_stability_claim']},null,2));
try {
  assert(client.withOrderPreparation&&client.getTradingConfiguration);
  assert.equal((await client.getPositions(2,{forceRefresh:true})).length,0,'Empty test account required');
  assert.equal((await client.getPendingOrderRisk()).length,0,'Empty order book ownership required');
  const settings=await client.getTradingConfiguration(contract);
  const config={...DEFAULT_QUANT_CONFIG,mode:'multi' as const,execution:'testnet' as const,timeframe:'1m' as const,
    strategies:['minute_scalp' as const],selection:'manual' as const,leverage:settings.leverage,marginUsdt:20};
  // Background scanner exercises minute analysis in paper mode; only the probe has a testnet submission context.
  await writeQuantConfig(serviceAfter>=0?{...config,execution:'paper'}:config);
  for(let round=0;round<rounds;round++){
    if(round===serviceAfter){
      const {startMinuteServiceLoad}=await import('../tests/system/helpers/minuteScalpServiceLoad');
      service=await startMinuteServiceLoad(tags,origin=>{localOrigin=origin;});
    }
    tags.enterWith('probe');
    const started=performance.now(),sample:any={round,phase:service?'services':'isolated',startedAt:Date.now(),ok:false};samples.push(sample);
    let release:(()=>void)|undefined;
    try {
      release=tryAcquireTradeExecution(options.symbol,false)||undefined;assert(release,'Shared execution lock unavailable');
      await latency.measure('account_query',()=>client.getFuturesAccount());
      assert.equal((await latency.measure('positions_force_refresh',()=>client.getPositions(2,{forceRefresh:true}))).length,0);
      const info=await client.getContractInfo(contract),book=await client.getOrderBook(contract,20),now=Date.now();
      const side=round%2===0?'long' as const:'short' as const,entry=Number(side==='long'?book.asks[0].p:book.bids[0].p);
      const signal={strategy:'minute_scalp' as const,symbol:options.symbol,side,version:2 as const,ruleProfile:'standard' as const,
        entry,stopPct:.004,targetPct:.01,barClose:now,expiresAt:now+30000,maxHoldingHours:10/60,regime:'trend_up',edgeBps:83,reason:'readiness probe; no submission'};
      const size=floorOrderQuantity(20*settings.leverage/entry,Number(info.lotSize),Number(info.orderSizeMax))*(side==='long'?1:-1);
      const context:any={signal,config:{...config},environmentId:quantEnvironment().id};
      await quantExecutionContext.run(context,async()=>{
        const snapshot=await withRuntimeConfigSnapshot(()=>buildOpenOrderExecutionParams({contractInfo:info,executionReferencePrice:entry,side}));
        const execution=snapshot.value;
        context.entryPreparationEstimate=captureQuantEntryEstimate({signal,config,reference:entry,receivedAt:now,
          referenceSource:'orderbook',execution,priceTick:info.priceTick,configurationRevision:riskConfigRevision(),runtimeConfigDigest:snapshot.digest});
        const request={contract,size,price:execution.price,tif:execution.tif,expectedLeverage:settings.leverage};
        const prepareStarted=performance.now();sample.preparationStartedAt=Date.now();
        await client.withOrderPreparation!(request,async()=>{
          sample.preparationMs=performance.now()-prepareStarted;
          await validateQuantExecution(options.symbol,side,client,{quantity:Math.abs(size),multiplier:1,type:'limit',price:execution.price,tif:'ioc'});
          context.entryEstimate=context.entryPreparationEstimate;delete context.entryPreparationEstimate;
          // Isolated probe owns no positions and never bypasses the actual network boundary.
          const id=await prepareQuantOrder(db,{symbol:options.symbol,action:'open',execution:'testnet',request,
            context:{signal,config:context.config,entryEstimate:context.entryEstimate,
              intentNote:JSON.stringify({multiQuant:{strategy:'minute_scalp',signal,probe:'readiness_only_no_orders'}})}});
          const before=blockedPosts;
          await assert.rejects(submitQuantOrder(db,client,id,async()=>assertQuantEntryAllowed()),/readiness_probe_never_submits/);
          assert.equal(blockedPosts,before+1);
          assert.equal((await db.execute({sql:'SELECT status FROM quant_order_intents WHERE client_order_id=?',args:[id]})).rows[0].status,'aborted');
          sample.quoteAgeAtWouldSendMs=dispatchAt-context.entryEstimate.reference.receivedAt;
          assert(sample.quoteAgeAtWouldSendMs>=0&&sample.quoteAgeAtWouldSendMs<2000);
          sample.signalAgeAtWouldSendMs=dispatchAt-signal.barClose;sample.side=side;sample.ok=true;
        });
      });
    }catch(error){sample.error=error instanceof Error?error.message:String(error);}finally{release?.();}
    sample.durationMs=performance.now()-started;persist();
    if(service)sample.scanner=service.snapshot().scannerProcess;
    console.log(JSON.stringify({round,ok:sample.ok,quoteAgeMs:sample.quoteAgeAtWouldSendMs,error:sample.error}));
    if(round<rounds-1)await new Promise(resolve=>setTimeout(resolve,gapMs));
  }
  assert.equal((await pendingQuantOrders(db)).length,0,'Probe must have no uncertain orders');
  assert(guard.calls.every(c=>c.method==='GET'),'Probe permits only actual GET traffic');
}finally{
  if(service){serviceEvidence={origin:service.origin,stats:service.snapshot(),apiSamples:service.apiSamples};await service.stop();
    serviceEvidence.stoppedStats=service.snapshot();}
  const drainDeadline=Date.now()+30000;
  while((activeNetwork||activeLimiter)&&Date.now()<drainDeadline)await new Promise(resolve=>setTimeout(resolve,250));
  persist();eventLoop.disable();db.close();
}
process.exit(samples.some(s=>!s.ok)?1:0);
