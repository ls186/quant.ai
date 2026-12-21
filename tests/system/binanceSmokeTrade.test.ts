/** Manual testnet lifecycle check. Default is read-only preflight; --execute submits bounded testnet orders. */
import assert from "node:assert/strict";
import {readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {smokeOptions,smokeTransportGuard,smokeCooldownUntil,smokeWorkspace,smokeTriggeredOrder,smokeMarkSample} from "./helpers/binanceSmokeGuard";
import type {QuantConfig,QuantSignal} from "../../src/quant/strategies";
import {runSmokeEntryProcess} from "./helpers/binanceSmokeEntryProcess";
import {createSmokeLatency} from "./helpers/smokeLatency";
import {MINUTE_SCALP} from "../../src/quant/minuteScalp";

async function main(){
  process.setMaxListeners(50);
  const profileIndex=process.argv.indexOf("--candidate-profile");
  if(profileIndex>=0)assert(process.argv[profileIndex+1]&&!process.argv[profileIndex+1].startsWith("--"),"Candidate profile required");
  const xrpProtectionVisibility=process.argv.includes("--xrp-protection-visibility");
  const xrpProtectionListMiss=process.argv.includes("--xrp-protection-list-miss");
  assert(!xrpProtectionListMiss||xrpProtectionVisibility,"List miss requires XRP protection visibility");
  const xrpRecoveryEntry=process.argv.includes("--xrp-recovery-entry");
  const xrpEarlyProtection=process.argv.includes("--xrp-early-protection");
  assert(!xrpEarlyProtection||xrpRecoveryEntry,"Early protection requires the bounded XRP recovery fixture");
  if(process.argv.includes("--minute-scalp"))throw Error("1m strategy retired");
  const options=smokeOptions(process.env,process.argv.includes("--execute"),process.argv.includes("--native-trigger"),xrpProtectionVisibility||process.argv.includes("--lost-entry-response"),profileIndex<0?undefined:process.argv[profileIndex+1],process.argv.includes("--minute-scalp"),process.argv.includes("--latency-baseline"),process.argv.includes("--validation-profit"),xrpProtectionVisibility,process.argv.includes("--budget-ioc"));
  assert(!xrpRecoveryEntry||(xrpProtectionVisibility&&options.execute),"Recovery entry is limited to the XRP testnet fault scenario");
  const xrpRestHost=process.env.BINANCE_SMOKE_XRP_REST_HOST;
  assert(!xrpRestHost||(xrpProtectionVisibility&&xrpRestHost==="demo-fapi.binance.com"),
    "The XRP test may only select the official Binance demo host");
  const smokeRestHost=options.budgetIoc?"demo-fapi.binance.com":xrpRestHost;
  const openingSide=options.side==="short"?"SELL":"BUY";
  const latencyProbe=options.minuteScalp||options.latencyBaseline;
  // Preserve the current WS-first/REST setting for the minute test; forbid a mainnet WS override.
  const websocket=latencyProbe?(process.env.BINANCE_USE_WEBSOCKET||"true"):"false";
  if(websocket!=="false")assert.equal((process.env.BINANCE_WS_URL||"wss://stream.binancefuture.com/ws").trim(),"wss://stream.binancefuture.com/ws","Minute smoke forbids non-testnet WebSocket destinations");
  const restartRecovery=process.argv.includes("--restart-recovery");
  assert(!restartRecovery||options.lostEntryResponse,"Restart recovery requires --lost-entry-response");
  assert(!restartRecovery||!xrpProtectionVisibility,"XRP protection visibility uses the same-process test guard");
  const resumeIndex=process.argv.indexOf("--resume");
  if(resumeIndex>=0)assert(process.argv[resumeIndex+1]&&!process.argv[resumeIndex+1].startsWith("--"),"Resume directory required");
  const cleanupOnly=process.argv.includes("--cleanup-only");
  assert(!cleanupOnly||(options.validationProfit&&options.execute&&resumeIndex>=0),"Cleanup requires --validation-profit --execute with the original --resume directory");
  const workspace=smokeWorkspace(resumeIndex<0?undefined:process.argv[resumeIndex+1]),{runtime}=workspace;
  if(workspace.previousOptions){
    assert.equal(Boolean(workspace.previousOptions.candidateProfile),Boolean(options.candidateProfile),"Resume lifecycle family mismatch");
    assert.equal(Boolean(workspace.previousOptions.budgetIoc),Boolean(options.budgetIoc),"Resume lifecycle family mismatch");
    if(options.budgetIoc)assert.equal(workspace.previousOptions.side,options.side,"Budget IOC resume requires the original side");
  }
  // Never reuse the operator's trading ledger. An explicit resume preserves this test's history and cooldowns.
  Object.assign(process.env,{DATABASE_URL:"file:"+join(runtime,"trading.db").replaceAll("\\","/"),
    TRADING_MEMORY_DATABASE_URL:"file:"+join(runtime,"memory.db").replaceAll("\\","/"),BINANCE_USE_WEBSOCKET:websocket,
    TRADING_LOOPS_ENABLED:"false",NOTIFICATION_ENABLED:"false",ENABLE_TELEGRAM_COMMANDS:"false",SCANNER_MARKET_DATA_SOURCE:"execution"});
  if(options.budgetIoc)process.env.BINANCE_QUANT_BUDGET_IOC_ENABLED="true";
  const latency=createSmokeLatency(globalThis.fetch);
  const realFetch=globalThis.fetch;
  const transport=smokeTransportGuard(options,smokeRestHost ? (input,init)=>{
    assert(typeof input==="string"||input instanceof URL,"Expected a Binance testnet URL");
    const url=new URL(input);
    url.hostname=smokeRestHost;
    return realFetch(url,init);
  } : latencyProbe?latency.fetch:realFetch,xrpProtectionListMiss);globalThis.fetch=transport.fetch;
  const measure=<T>(stage:string,fn:()=>Promise<T>):Promise<T>=>latencyProbe?latency.measure(stage,fn):fn();
  const {createClient}=await import("@libsql/client");
  const {CREATE_TABLES_SQL}=await import("../../src/database/schema");
  const db=createClient({url:process.env.DATABASE_URL!});await db.executeMultiple(CREATE_TABLES_SQL);
  const {createExchangeClient}=await import("../../src/services/exchangeClient");
  const {closeBinanceWebSocketClient}=await import("../../src/services/binanceWebSocket");
  const {initQuantStorage,writeQuantConfig}=await import("../../src/quant/storage");
  const {quantEnvironment,bindQuantEnvironment}=await import("../../src/quant/environment");
  const {DEFAULT_QUANT_CONFIG}=await import("../../src/quant/strategies");
  const {quantExecutionContext}=await import("../../src/quant/executionContext");
  const {quantRiskMargin,quantEntryPlan,quantSizingPrices}=await import("../../src/quant/entryPlan");
  const {buildOpenOrderExecutionParams}=await import("../../src/services/openOrderExecution");
  const {openPositionTool,closePositionTool}=await import("../../src/tools/trading/tradeExecution");
  const {recoverQuantOrders}=await import("../../src/quant/orderRecovery");
  const {pendingQuantOrders,prepareQuantOrder,submitQuantOrder}=await import("../../src/quant/orderJournal");
  const {ensureNativeProtection}=await import("../../src/services/nativeProtection");
  const {evaluateScannerExecutionBook}=await import("../../src/services/scannerExecutionGuard");
  const {pendingNativeProtections}=await import("../../src/services/nativeProtectionJournal");
  const {protectiveStopMatches}=await import("../../src/services/protectiveStopDetails");
  const {getAccountHalt,latchAccountHalt}=await import("../../src/services/accountSafety");
  const {reconcileLocalPositionsWithExchange}=await import("../../src/utils/tradeReconciliation");
  const {pendingPositionCycleExecutions,recoverPositionCycleCandidateLinks}=await import("../../src/scanner/utils/positionCycleRecovery");
  const candidates=await import("../../src/scanner/utils/positionCycleCandidates");
  const client=createExchangeClient(),contract=options.symbol+"_USDT";
  if(workspace.previousEnvironment)assert.equal(quantEnvironment().id,workspace.previousEnvironment,"Resume account/environment mismatch");
  const report:any={protocol:1,status:"running",startedAt:Date.now(),environment:quantEnvironment().id,options,restartRecovery,cleanupOnly,xrpRecoveryEntry,xrpRestHost,xrpProtectionListMiss,runtime,previousReport:workspace.previousReport,cases:[],
    limitations:["注入标准形状测试信号，只验执行链路，不证明策略收益或 AI 质量","盈亏含实际手续费，仓位资金费归属需独立验证"]};
  const persist=()=>writeFileSync(join(runtime,"report.json"),JSON.stringify({...report,transport:transport.calls,discardedEntries:transport.discardedEntries,
    ...(xrpProtectionVisibility?{protectionVisibility:transport.protectionVisibility}:{}),
    ...(transport.limits.blockedUntil?{restBlockedUntil:transport.limits.blockedUntil}:{}),
    ...(latencyProbe?{latency:latency.snapshot(),testedStrategy:options.minuteScalp?'minute_scalp':'trend_pullback_baseline',minutePolicy:MINUTE_SCALP,websocket}: {})},null,2));
  const active=async()=>{
    const rows=await client.getPositions(2,{forceRefresh:true});
    assert(Array.isArray(rows)&&rows.every(p=>p&&p.size!==null&&p.size!==undefined&&p.size!==""&&Number.isFinite(Number(p.size))),"Invalid positions");
    return rows.filter(p=>Number(p.size)!==0);
  };
  const settle=async()=>{
    if(options.candidateProfile)await recoverPositionCycleCandidateLinks(db,undefined,client);
    for(let i=0;i<3&&(await pendingQuantOrders(db)).length;i++){
      await recoverQuantOrders(db,client);
      if((await pendingQuantOrders(db)).length)await new Promise(r=>setTimeout(r,2000));
    }
  };
  // Close only this fresh ledger's positions. Unknown submissions are queried, never resubmitted.
  const cleanup=async()=>{
    await settle();
    // An exchange stop may already have flattened the position. Reconcile before considering a manual close.
    await reconcileLocalPositionsWithExchange({dbClient:db,exchangeClient:client});
    for(let i=0;i<3;i++){
      const rows=(await db.execute("SELECT position_uid,intent_note FROM positions WHERE ABS(CAST(quantity AS REAL))>0")).rows;
      if(!rows.length)break;
      for(const row of rows){
        const note=JSON.parse(String(row.intent_note));
        if(options.candidateProfile){
          assert(typeof note.cycleSmoke?.candidateId==="string"&&note.cycleSmoke.candidateId.startsWith("cycle:smoke:"),"Refuse unrelated candidate cleanup");
          const owner=await candidates.getPositionCycleCandidate(note.cycleSmoke.candidateId);
          assert.equal(owner?.linkedPositionUid,row.position_uid,"Cleanup requires verified candidate ownership");
        }else assert(note.multiQuant.signalId.startsWith("signal:smoke:"),"Refuse unrelated position cleanup");
        await measure("close_full_tool",()=>closePositionTool.execute!({positionUid:String(row.position_uid),percentage:100,force:true}));
      }
      await settle();
    }
    await ensureNativeProtection(db,client);
  };
  let ownsRun=false;
  try{
    await initQuantStorage(db);await bindQuantEnvironment(db,"testnet");
    if(cleanupOnly){
      const prior=JSON.parse(readFileSync(workspace.previousReport!,"utf8"));
      if(prior.restBlockedUntil)assert(Date.now()>=Number(prior.restBlockedUntil),"Wait until the exchange REST suspension expires");
      const uid=prior.cleanupOnly?prior.cleanupPositionUid:prior.cases?.[0]?.positionUid;
      const protectionId=prior.cleanupOnly?prior.cleanupProtectionId:prior.cases?.[0]?.protection?.id;
      const restoreLeverage=Number(prior.settingsBefore?.leverage);
      assert(prior.cleanupError&&prior.options.validationProfit&&prior.options.symbol===options.symbol&&prior.options.side===options.side&&
        typeof uid==="string"&&Number.isInteger(restoreLeverage)&&restoreLeverage>0,"Cleanup requires the original failed validation position and leverage evidence");
      const rows=(await db.execute("SELECT position_uid,symbol,side,intent_note FROM positions WHERE ABS(CAST(quantity AS REAL))>0")).rows;
      assert(rows.every(row=>row.position_uid===uid&&row.symbol===options.symbol&&row.side===options.side&&
        JSON.parse(String(row.intent_note)).multiQuant.signalId.startsWith("signal:smoke:")),"Refuse unrelated cleanup positions");
      const initial=(await db.execute({sql:"SELECT SUM(json_extract(payload,'$.quantity')) AS quantity FROM quant_exchange_fills WHERE position_uid=? AND type='open'",args:[uid]})).rows[0];
      const originalQuantity=Number(initial.quantity);
      assert(Number.isFinite(originalQuantity)&&originalQuantity>0,"Missing confirmed opening quantity");
      report.settingsBefore=prior.settingsBefore;
      report.cleanupPositionUid=uid;
      report.cleanupProtectionId=protectionId;
      assert((await active()).every(p=>p.contract===contract&&String(p.positionSide).toLowerCase()===options.side&&
        Math.abs(Number(p.size))<=originalQuantity),"Refuse cleanup while unrelated exposure exists");
      assert((await client.getPendingOrderRisk()).every(order=>order.id===protectionId&&order.contract===options.symbol+"USDT"&&
        order.kind==="conditional"&&order.reduceOnly),"Refuse cleanup while unrelated orders exist");
      transport.limits.maximumQuantity=originalQuantity;
      transport.limits.restoreLeverage=restoreLeverage;
      transport.limits.cleanupOnly=true;
      ownsRun=true;
      report.status="cleanup_only";
      return;
    }
    assert.equal((await active()).length,0,"Account already has positions; dedicated empty test account required");
    assert.equal((await client.getPendingOrderRisk()).length,0,"Account already has orders; refusing interference");
    assert.equal((await pendingQuantOrders(db)).length,0,"Previous uncertain quant order requires reconciliation before another run");
    assert.equal((await pendingNativeProtections(db)).length,0,"Previous native protection requires reconciliation before another run");
    assert.equal((await pendingPositionCycleExecutions(db)).length,0,"Previous candidate execution requires reconciliation before another run");
    assert.equal((await db.execute("SELECT COUNT(*) AS n FROM positions WHERE ABS(CAST(quantity AS REAL))>0")).rows[0].n,0,"Previous local position requires reconciliation before another run");
    assert(client.getTradingConfiguration&&client.getLeverageBrackets,"Required read-only APIs unavailable");
    const before=await client.getTradingConfiguration(contract);report.settingsBefore=before;
    assert(before.hedgeMode&&before.marginType==="CROSSED","Requires existing hedge/cross configuration; smoke never switches modes");
    transport.limits.restoreLeverage=before.leverage;
    const info=await client.getContractInfo(contract),ticker=await client.getFuturesTicker(contract),price=Number(ticker.lowestAsk||ticker.last);
    assert(Number.isFinite(price)&&price>0,"Invalid quote");
    const brackets=await client.getLeverageBrackets(contract);
    report.preflight={minQuantity:info.orderSizeMin,step:info.lotSize,price,brackets};
    transport.limits.maximumQuantity=options.margin*Math.max(...options.leverages)/price*1.02;
    persist();console.log(JSON.stringify({stage:"preflight",runtime,options,settings:before,maximumQuantity:transport.limits.maximumQuantity}));
    if(latencyProbe){
      // Sequential uncached private reads, spread over time, without changing the account.
      for(let i=0;i<20;i++){
        await measure("account_query",()=>client.getFuturesAccount());
        assert.equal((await measure("positions_force_refresh",active)).length,0,"Account changed during sampling");
        persist();
        if(i<19)await new Promise(resolve=>setTimeout(resolve,1000));
      }
      assert.equal((await client.getPendingOrderRisk()).length,0,"Orders appeared during sampling");
    }
    if(!options.execute){report.status="preflight_only";return;}
    ownsRun=true;
    for(const leverage of options.leverages){
      const config:QuantConfig={...DEFAULT_QUANT_CONFIG,mode:"multi",execution:"testnet",leverage,marginUsdt:options.margin,maxPositions:1};
      if(options.minuteScalp)Object.assign(config,{timeframe:"1m",strategies:["minute_scalp"],selection:"manual"});
      if(options.budgetIoc)Object.assign(config,{minEdgeBps:50,minRewardRisk:1.2,maxSpreadBps:10,feeBpsPerSide:5,slippageBpsPerSide:10,minDepthUsdt:6000});
      await writeQuantConfig(config);
      const result:any={leverage,attempts:[]};report.cases.push(result);
      if(!xrpRecoveryEntry){
        // Wait only before submitting. Never relax execution limits or retry an uncertain order to obtain a passing test.
        const deadline=Date.now()+120000;let ready=0;result.marketChecks=[];
        console.log(JSON.stringify({stage:"market_wait",leverage,deadline}));
        while(Date.now()<deadline&&ready<2){
          const book=await client.getOrderBook(contract,20);
          const check=evaluateScannerExecutionBook(Number(options.side==='short'?book.bids?.[0]?.p:book.asks?.[0]?.p),book,options.side,{maxDeviationBps:1,maxSpreadBps:options.nativeTrigger?Math.min(config.maxSpreadBps,options.triggerDistanceBps/2):config.maxSpreadBps,minDepthUsdt:config.minDepthUsdt});
          result.marketChecks.push({observedAt:Date.now(),...check});persist();
          ready=check.allowed?ready+1:0;
          if(ready<2)await new Promise(resolve=>setTimeout(resolve,2000));
        }
        assert(ready>=2,"Testnet book did not meet the guarded smoke entry window; no order submitted");
      }
      const tryOpen=async()=>{
      // This injects an executable long signal, not a strategy based on the last trade.
      // A sparse testnet last trade can differ materially from the current ask.
      if(xrpRecoveryEntry){
        await client.setLeverage(contract,leverage);
        assert.equal((await client.getTradingConfiguration!(contract)).leverage,leverage);
      }
      const book=await client.getOrderBook(contract,20),ask=Number(book.asks?.[0]?.p),bid=Number(book.bids?.[0]?.p),entry=options.side==='short'?bid:ask,now=Date.now();
      assert(Number.isFinite(ask)&&Number.isFinite(bid)&&bid>0&&ask>bid,"Invalid smoke entry book");
      const signal:QuantSignal={symbol:options.symbol,side:options.side,strategy:"trend_pullback",version:2,ruleProfile:"standard",selection:{source:"manual"},
        barClose:now,expiresAt:now+120000,entry,stopPct:options.nativeTrigger?options.triggerDistanceBps/10000:0.008,targetPct:0.025,maxHoldingHours:4,regime:"trend_up",edgeBps:233,reason:"testnet execution smoke; injected signal"};
      if(options.validationProfit) Object.assign(signal,{validation:"testnet_cadence",maxHoldingHours:0.5});
      if(options.budgetIoc){
        Object.assign(signal,{stopPct:0.01,targetPct:0.023,regime:signal.side==="short"?"trend_down":"trend_up"});
        assert.throws(()=>quantEntryPlan(signal,config,quantSizingPrices(signal,config,entry).riskPrice),/盈亏比/);
        const execution=await buildOpenOrderExecutionParams({contractInfo:info,executionReferencePrice:entry,side:signal.side,quantBook:{signal,config}});
        assert.equal(execution.executionType,"protected_ioc");
        result.budgetIocPreflight={quote:entry,price:execution.price,plan:quantEntryPlan(signal,config,execution.price)};
      }
      if(options.minuteScalp)Object.assign(signal,{strategy:"minute_scalp",expiresAt:now+MINUTE_SCALP.signalAgeMs,
        stopPct:.004,targetPct:.01,maxHoldingHours:MINUTE_SCALP.maxHoldingHours,edgeBps:83,
        regime:options.side==='short'?'trend_down':'trend_up',reason:"minute scalp testnet execution latency; injected signal, not an observed breakout"});
      const signalId=`signal:smoke:${now}:${leverage}`;
      let opened:any;
      if(xrpRecoveryEntry){
        // Send a real, bounded IOC through the order journal to isolate the post-fill incident.
        const {floorOrderQuantity}=await import("../../src/utils/orderUtils");
        const quantity=floorOrderQuantity(Math.min(transport.limits.maximumQuantity,options.margin*leverage/(ask*1.03)),
          Number(info.lotSize),Number(info.orderSizeMax));
        assert(quantity>=Number(info.orderSizeMin),"XRP recovery fixture is below the minimum quantity");
        const id=await prepareQuantOrder(db,{execution:"testnet",symbol:options.symbol,action:"open",
          request:{contract,size:-quantity,price:bid*0.999,tif:"ioc",expectedLeverage:leverage},
          context:{signal,config,leverage,intentNote:JSON.stringify({multiQuant:{signalId,environment:quantEnvironment(),
            execution:"testnet",strategy:signal.strategy,version:2,ruleProfile:"standard",maxHoldingHours:signal.maxHoldingHours}})}});
        try {
          await submitQuantOrder(db,client,id);
          throw new Error("The accepted entry response was not discarded");
        } catch(error) {
          if(!transport.discardedEntries.some(entry=>entry.clientOrderId===id)) throw error;
          await latchAccountHalt(db,`unknown_open_order:XRP:${id}`);
          opened={success:false,reasonCode:"open_execution_uncertain",quantOrderIntentId:id};
        }
      }else if(options.candidateProfile){
        if(!result.candidateId){
          const candidate=await candidates.upsertPositionCycleCandidate({id:`cycle:smoke:${now}`,symbol:options.symbol,side:"long",
            targetProfile:options.candidateProfile,grade:"A",score:95,timeframes:["1h"],evidence:{source:"testnet_smoke_injected_candidate"}});
          result.candidateId=candidate.id;persist();
        }
        opened=await openPositionTool.execute!({symbol:options.symbol,side:"long",leverage,amountUsdt:options.margin,
          riskProfile:options.candidateProfile,timeHorizon:options.candidateProfile,source:"scanner",positionCycleCandidateId:result.candidateId,
          intentNote:JSON.stringify({cycleSmoke:{candidateId:result.candidateId}})});
      }else if(restartRecovery){
        assert.equal(transport.discardedEntries.length,0,"Never restart an already submitted entry process");
        console.log(JSON.stringify({stage:"entry_process_start",signalId,supervisorPid:process.pid}));
        const worker=await runSmokeEntryProcess(runtime,{options,limits:transport.limits,config,signal,signalId,environmentId:quantEnvironment().id});
        result.entryProcess=worker;
        if(worker.output){transport.calls.push(...worker.output.calls);transport.discardedEntries.push(...worker.output.discardedEntries);}
        persist();assert.equal(worker.code,0,worker.output?.error||"Submitting process failed");assert.equal(worker.timedOut,false);
        assert(worker.pid&&worker.pid!==process.pid);assert.equal(worker.output?.pid,worker.pid);
        opened=worker.output.result;
        console.log(JSON.stringify({stage:"entry_process_exited",pid:worker.pid,supervisorPid:process.pid,exitedAt:worker.exitedAt}));
      }else opened=await measure("open_tool",()=>quantExecutionContext.run({config,signal,environmentId:quantEnvironment().id},()=>openPositionTool.execute!({
        symbol:options.symbol,side:options.side,leverage,amountUsdt:quantRiskMargin(signal,config),riskProfile:"scalp",timeHorizon:"scalp",source:"scanner",
        intentNote:JSON.stringify({multiQuant:{signalId,environment:quantEnvironment(),execution:"testnet",strategy:signal.strategy,version:2,ruleProfile:"standard",maxHoldingHours:signal.maxHoldingHours,validation:signal.validation}})})));
      result.signalId=signalId;result.open=opened;result.attempts.push({signalId,reference:{source:options.side==='short'?"execution_bid":"execution_ask",entry,bid,ask,observedAt:now},result:opened});persist();return opened;
      };
      let opened=await tryOpen();
      const eligibleAt=smokeCooldownUntil(opened);
      if(eligibleAt!==null){
        result.cooldownUntil=eligibleAt;persist();console.log(JSON.stringify({stage:"cooldown_wait",leverage,eligibleAt:new Date(eligibleAt).toISOString()}));
        while(Date.now()<eligibleAt)await new Promise(r=>setTimeout(r,Math.min(30000,eligibleAt-Date.now())));
        opened=await tryOpen();
      }
      if(options.lostEntryResponse){
        assert.equal(opened.success,false);assert.equal(opened.reasonCode,"open_execution_uncertain");
        assert.equal(transport.discardedEntries.length,1,"Must have actually accepted then discarded an exchange response");
        const [discarded]=transport.discardedEntries;
        const before=await pendingQuantOrders(db);assert.equal(before.length,1);
        assert.equal(before[0].client_order_id,discarded.clientOrderId);assert.equal(before[0].order_id,null);
        assert.equal(before[0].status,"uncertain");
        result.halt=await getAccountHalt(db);assert(result.halt&&!result.halt.closeRequired);
        result.recovery={before,attempts:[],pid:process.pid,startedAt:Date.now()};
        if(xrpEarlyProtection){
          assert.equal((await db.execute("SELECT COUNT(*) AS n FROM positions")).rows[0].n,0);
          assert.equal((await active()).length,1);
          await ensureNativeProtection(db,client);
          const {rows}=await db.execute("SELECT order_id,price,status FROM native_protection_intents");
          assert.equal(rows.length,1);assert.equal(rows[0].status,"verified");
          result.earlyProtection=rows[0];persist();
        }
        if(restartRecovery)assert(result.recovery.startedAt>=result.entryProcess.exitedAt,"Recovery must start after submitting process exit");persist();
        for(let i=0;i<3&&(await pendingQuantOrders(db)).length;i++){
          result.recovery.attempts.push(await recoverQuantOrders(db,client));persist();
          if((await pendingQuantOrders(db)).length)await new Promise(r=>setTimeout(r,2000));
        }
        assert.equal((await pendingQuantOrders(db)).length,0,"Recovery incomplete; cleanup will continue querying, never resubmit");
        result.recovery.after=(await db.execute({sql:"SELECT * FROM quant_order_intents WHERE client_order_id=?",args:[discarded.clientOrderId]})).rows[0];
        assert.equal(result.recovery.after.status,"completed");assert.equal(result.recovery.after.order_id,discarded.orderId);
        assert.deepEqual(await getAccountHalt(db),result.halt,"Recovery must retain the original account pause");
        if(xrpProtectionListMiss){
          const {injectedAt,listMissAt,detailRetryAt}=transport.protectionVisibility;
          assert(injectedAt&&listMissAt&&detailRetryAt&&injectedAt<=listMissAt&&listMissAt<=detailRetryAt,
            "Initial detail and list misses must be followed by a real detail confirmation during order recovery");
        }
        const beforeRepeat=(await db.execute("SELECT * FROM trades ORDER BY id")).rows;
        await recoverQuantOrders(db,client);
        assert.deepEqual((await db.execute("SELECT * FROM trades ORDER BY id")).rows,beforeRepeat,"Repeated recovery must not duplicate trades");
        assert.equal(transport.calls.filter(c=>c.orderSide===openingSide).length,1);
        persist();
      }else if(options.validationProfit && opened.reasonCode==="open_execution_uncertain" && opened.quantOrderIntentId){
        // The accepted response can omit the fill average. Recover the same order from the exchange rather than opening again.
        await settle();
        const recovered=(await db.execute({sql:"SELECT status,order_id FROM quant_order_intents WHERE client_order_id=?",args:[opened.quantOrderIntentId]})).rows[0];
        assert(recovered?.status==="completed"&&recovered.order_id,"Validation opening order could not be recovered");
        result.recoveredValidationOpen=recovered;
        result.halt=await getAccountHalt(db);
        assert(result.halt&&!result.halt.closeRequired,"Recovered validation opening must retain a non-liquidating account pause");
        persist();
      }else assert(opened.success,`Opening failed: ${opened.message||opened.error}`);
      const rows=(await db.execute("SELECT * FROM positions WHERE ABS(CAST(quantity AS REAL))>0")).rows;
      assert.equal(rows.length,1);const position=rows[0];result.positionUid=position.position_uid;
      if(options.candidateProfile){
        result.candidateOpened=await candidates.getPositionCycleCandidate(result.candidateId);
        assert.equal(result.candidateOpened.status,"opened");assert.equal(result.candidateOpened.linkedPositionUid,position.position_uid);
        assert.equal(position.risk_profile,options.candidateProfile);assert.equal(position.time_horizon,options.candidateProfile);
        result.entryCheckpoint=JSON.parse(String((await db.execute({sql:"SELECT execution_context FROM position_cycle_candidates WHERE id=?",args:[result.candidateId]})).rows[0].execution_context));
        assert.equal(result.entryCheckpoint.openPlan.version,2);assert(result.entryCheckpoint.openPlan.maxMargin<=options.margin);
        assert.equal(position.stop_loss,result.entryCheckpoint.openPlan.stopPrice);assert.equal(position.profit_target,result.entryCheckpoint.openPlan.targetPrice);
      }
      assert.equal(Number(position.leverage),leverage);
      const live=await active();assert.equal(live.length,1);assert.equal(Number(live[0].leverage),leverage);
      assert(Math.abs(Math.abs(Number(live[0].size))-Number(position.quantity))<1e-10,"Local/exchange quantity mismatch");
      await ensureNativeProtection(db,client);
      const state=JSON.parse(String((await db.execute({sql:"SELECT value FROM system_config WHERE key=?",args:[`safety:native_stop:${contract}:${options.side}`]})).rows[0]?.value));
      assert(state.id&&!state.pending,"Protection must be verified before manual exit");
      result.protection=await client.getProtectiveStop!(contract,state.id);
      const expectedProtection=options.candidateProfile?Number(state.price):Number(position.stop_loss);
      assert(result.protection&&protectiveStopMatches(result.protection,{contract,side:options.side,price:expectedProtection}),"Protection mismatch");
      if(options.candidateProfile){
        const frozenRoi=Number(result.entryCheckpoint.openPlan.exitRisk.extremeRoiPercent);
        assert(frozenRoi<0&&Number.isFinite(frozenRoi));
        const minimumPrice=Number(position.entry_price)*(1-Math.abs(frozenRoi)/100/leverage);
        assert(result.protection.triggerPrice>=minimumPrice-1e-8,"Native catastrophe protection must preserve the frozen risk limit");
      }
      result.settings=await client.getTradingConfiguration(contract);assert.equal(result.settings.leverage,leverage);persist();
      if(xrpProtectionVisibility){
        const fault=transport.protectionVisibility;
        assert(fault.acceptedAt&&fault.injectedAt&&fault.injectedAt>=fault.acceptedAt,"Must inject -2013 after the real stop was accepted");
        assert.equal(state.id,fault.algoId,"Recovery must keep the original stop");
        result.protectionHold=[];
        const end=Date.now()+40_000;
        console.log(JSON.stringify({stage:"xrp_protection_hold",protectionId:state.id,deadline:end}));
        for(;;){
          const snapshot=await active();
          const stop=await client.getProtectiveStop!(contract,state.id);
          const halt=await getAccountHalt(db);
          assert.deepEqual(halt,result.halt,"The original non-liquidating order pause must not escalate");
          assert.equal(snapshot.length,1,"Position must remain open until explicit test cleanup");
          assert.equal(snapshot[0].contract,contract);
          assert.equal(Number(snapshot[0].size),Number(live[0].size));
          assert(protectiveStopMatches(stop,{contract,side:options.side,price:expectedProtection}));
          assert.equal(transport.calls.filter(c=>c.path==="/fapi/v1/algoOrder"&&c.method==="POST").length,1);
          assert.equal(transport.calls.filter(c=>c.path==="/fapi/v1/order"&&c.method==="POST").length,1);
          result.protectionHold.push({at:Date.now(),size:snapshot[0].size,stopId:stop!.id,closeRequired:halt?.closeRequired});persist();
          if(Date.now()>=end)break;
          await new Promise(resolve=>setTimeout(resolve,5000));
        }
      }else if(options.validationProfit){
        const {runStopLossCheck,startStopLossMonitor,stopStopLossMonitor}=await import("../../src/scheduler/stopLossMonitor");
        process.env.RISK_COORDINATOR_MODE="true";
        const deadline=Date.now()+300000;
        console.log(JSON.stringify({stage:"validation_profit_wait",deadline}));
        startStopLossMonitor();
        try {
          while(Date.now()<deadline){
            const row=(await db.execute({sql:"SELECT quantity FROM positions WHERE position_uid=?",args:[position.position_uid]})).rows[0];
            if(!Number(row?.quantity))break;
            const live=await client.getPositions();
            if(!live.some(p=>p.contract===contract&&Number(p.size)!==0))break;
            await runStopLossCheck(live);
            await new Promise(resolve=>setTimeout(resolve,10_000));
          }
        } finally { stopStopLossMonitor(); }
        await settle();
        result.exit=(await db.execute({sql:"SELECT reason,payload FROM quant_events WHERE status='closed' AND id LIKE ?",args:[`exit:live:${position.position_uid}:%`]})).rows;
        persist();
        assert(result.exit.some((row:any)=>row.reason==="validation_net_profit"),"No actual net-profit exit in five minutes; cleanup is not a passing trigger test");
      }else if(options.nativeTrigger){
        result.triggerDeadline=Date.now()+600000;persist();
        result.markObservations=[];
        console.log(JSON.stringify({stage:"native_trigger_wait",leverage,deadline:result.triggerDeadline,protectionId:state.id}));
        let triggered=false;
        while(Date.now()<result.triggerDeadline){
          await client.getFuturesTicker(contract);
          const mark=smokeMarkSample(transport.markReceipts.get(options.symbol+"USDT"),options.symbol);
          result.markObservations.push({...mark,crossed:mark.price<=Number(result.protection.triggerPrice)});
          let stop=await client.getProtectiveStop!(contract,state.id);
          result.triggerReceipt=transport.protectionReceipts.get(state.id);persist();
          if((await active()).length===0){
            // Refresh after the position query: the order may have triggered between the two reads.
            stop=await client.getProtectiveStop!(contract,state.id);
            result.triggerReceipt=transport.protectionReceipts.get(state.id);persist();
            if(!stop?.active&&result.triggerReceipt?.receipt?.actualOrderId){
              result.triggerOrderId=smokeTriggeredOrder(result.triggerReceipt.receipt,{algoId:state.id,symbol:options.symbol,price:Number(result.protection.triggerPrice),startedAt:report.startedAt});
              triggered=true;break;
            }
          }
          assert(stop?.active||["TRIGGERED","FINISHED"].includes(result.triggerReceipt?.receipt?.algoStatus),"Protection ended without triggering");
          await new Promise(r=>setTimeout(r,3000));
        }
        result.sampledTriggerCondition=result.markObservations.some((sample:any)=>sample.crossed)?"crossing_observed":"no_crossing_observed";
        persist();
        assert(triggered,"Native stop did not trigger within 10 minutes; cleanup is not a passing trigger test");
        result.reconciliation=await reconcileLocalPositionsWithExchange({dbClient:db,exchangeClient:client});
        assert.equal((await db.execute("SELECT COUNT(*) AS n FROM positions WHERE ABS(CAST(quantity AS REAL))>0")).rows[0].n,0,"Triggered stop has not reconciled");
      }else if(leverage===20||options.candidateProfile){
        result.partial=await measure("close_partial_tool",()=>closePositionTool.execute!({positionUid:String(position.position_uid),percentage:50,force:true}));
        assert(result.partial.success,`Partial close failed: ${result.partial.message||result.partial.error}`);
        assert(result.partial.closedSize>0&&result.partial.remainingSize>0,"Partial close must leave a verifiable remainder");persist();
        if(options.candidateProfile)assert.equal((await candidates.getPositionCycleCandidate(result.candidateId))?.status,"opened","Partial exit must not finish candidate feedback");
      }
      await cleanup();
      assert.equal((await active()).length,0,"Position remains after closing");
      assert.equal((await client.getPendingOrderRisk()).length,0,"Orders remain after closing");
      assert.equal((await pendingQuantOrders(db)).length,0);assert.equal((await pendingNativeProtections(db)).length,0);
      if(options.candidateProfile)assert.equal((await pendingPositionCycleExecutions(db)).length,0);
      const trades=(await db.execute({sql:"SELECT * FROM trades WHERE position_uid=? AND status='filled'",args:[position.position_uid]})).rows;
      const opens=trades.filter(t=>t.type==="open"),closes=trades.filter(t=>t.type==="close");
      assert.equal(opens.length,1);assert(closes.length>0);
      if(options.nativeTrigger){
        assert.equal(closes.length,1,"Native stop must be the only exit order");assert.equal(String(closes[0].order_id),result.triggerOrderId);
        assert.equal(transport.calls.filter(c=>c.method==="POST"&&c.path==="/fapi/v1/order").length,1,"Trigger test must not submit a manual close");
      }else if(leverage===20||options.candidateProfile)assert(closes.length>=2,"Lifecycle requires distinct partial and final exits");
      assert(Math.abs(Number(opens[0].quantity)-closes.reduce((n,t)=>n+Number(t.quantity),0))<1e-10);
      assert(trades.every(t=>t.fee!==null&&Number.isFinite(Number(t.fee))));
      assert(closes.every(t=>t.pnl!==null&&Number.isFinite(Number(t.pnl))),"Closed P&L must be present");
      result.trades=trades;result.netPnl=closes.reduce((n,t)=>n+Number(t.pnl),0);
      if(options.budgetIoc){
        const {rows}=await db.execute({sql:"SELECT status,request_json,context_json FROM quant_order_intents WHERE order_id=? AND action='open'",args:[String(opens[0].order_id)]});
        assert.equal(rows.length,1);
        assert.equal(rows[0].status,"completed");
        const request=JSON.parse(String(rows[0].request_json)),context=JSON.parse(String(rows[0].context_json));
        const estimate=context.entryEstimate;
        assert.equal(request.tif,"ioc");
        assert.equal(estimate.admissionBasis,"protected_ioc");
        assert.equal(estimate.comparison.budget.allowed,false);
        assert.equal(estimate.comparison.protectedIoc.allowed,true);
        assert.equal(estimate.order.price,request.price);
        assert(options.side==="long"?Number(opens[0].price)<=request.price:Number(opens[0].price)>=request.price,"Fill crossed the IOC limit");
        assert.equal(transport.calls.filter(c=>c.orderSide===openingSide).length,1);
        result.budgetIocExecution={request,estimate,entryTiming:context.entryTiming};
      }
      if(options.minuteScalp){
        const intent=(await db.execute({sql:"SELECT * FROM quant_order_intents WHERE order_id=? AND action='open'",args:[String(opens[0].order_id)]})).rows[0];
        assert(intent,'Minute entry requires durable journal evidence');
        const request=JSON.parse(String(intent.request_json)),context=JSON.parse(String(intent.context_json));
        assert.equal(context.signal.strategy,'minute_scalp');assert.equal(request.tif,'ioc');assert(request.price>0);
        assert.equal(context.entryEstimate.order.executionType,'protected_ioc');
        assert.equal(context.entryEstimate.reference.maxAgeMs,MINUTE_SCALP.quoteAgeMs);
        assert.equal(context.entryEstimate.order.price,request.price);
        assert(options.side==='long'?Number(opens[0].price)<=request.price:Number(opens[0].price)>=request.price,'Actual fill cannot cross the approved IOC limit');
        const dispatch=latency.snapshot().orders.find(o=>o.orderId===String(opens[0].order_id));assert(dispatch);
        const quoteAgeAtSendMs=dispatch.submittedAt-context.entryEstimate.reference.receivedAt;
        assert(quoteAgeAtSendMs>=0&&quoteAgeAtSendMs<MINUTE_SCALP.quoteAgeMs,'Actual POST must use a fresh quote');
        assert(dispatch.submittedAt-context.signal.barClose<MINUTE_SCALP.signalAgeMs);
        result.minuteExecution={request,entryEstimate:context.entryEstimate,quoteAgeAtSendMs,
          signalAgeAtSendMs:dispatch.submittedAt-context.signal.barClose,entryTiming:context.entryTiming};
      }
      result.fills=(await db.execute({sql:"SELECT * FROM quant_exchange_fills WHERE position_uid=?",args:[position.position_uid]})).rows;
      assert(result.fills.length>=2,"Missing immutable fills");
      if(options.candidateProfile){
        result.candidateClosed=await candidates.getPositionCycleCandidate(result.candidateId);
        assert.equal(result.candidateClosed.status,"closed_feedback");
        assert(Math.abs(result.candidateClosed.realizedPnl-result.netPnl)<1e-9,"Candidate feedback must equal actual net exit accounting");
        assert.equal(result.candidateClosed.feedback.fundingIncluded,false);
        await reconcileLocalPositionsWithExchange({dbClient:db,exchangeClient:client});
        assert.deepEqual(await candidates.getPositionCycleCandidate(result.candidateId),result.candidateClosed);
        assert.deepEqual((await db.execute({sql:"SELECT * FROM trades WHERE position_uid=? AND status='filled'",args:[position.position_uid]})).rows,trades);
        assert.equal(transport.calls.filter(call=>call.orderSide==="BUY").length,1);
      }
      if(options.nativeTrigger){
        const before=JSON.stringify(result.trades),fillCount=result.fills.length;
        await reconcileLocalPositionsWithExchange({dbClient:db,exchangeClient:client});
        assert.equal(JSON.stringify((await db.execute({sql:"SELECT * FROM trades WHERE position_uid=? AND status='filled'",args:[position.position_uid]})).rows),before);
        assert.equal((await db.execute({sql:"SELECT COUNT(*) AS n FROM quant_exchange_fills WHERE position_uid=?",args:[position.position_uid]})).rows[0].n,fillCount);
        result.exitEvents=(await db.execute({sql:"SELECT * FROM quant_events WHERE id LIKE ?",args:[`exit:live:${position.position_uid}:%`]})).rows;
        assert.equal(result.exitEvents.length,1);assert.equal(result.exitEvents[0].status,"closed");
        assert.equal((await db.execute("SELECT COUNT(*) AS n FROM system_config WHERE key LIKE 'safety:native_stop:%'")).rows[0].n,0);
      }
      if(options.lostEntryResponse){
        assert.deepEqual(await getAccountHalt(db),result.halt,"Cleanup must not silently clear the unknown-order pause");
        assert.equal(transport.calls.filter(c=>c.orderSide===openingSide).length,1);
      }else if(options.validationProfit&&result.recoveredValidationOpen){
        assert.deepEqual(await getAccountHalt(db),result.halt,"Validation must retain the recovered opening order's pause");
      }else assert.equal(await getAccountHalt(db),null,"Review halt before another case");
      result.status="passed";
      console.log(JSON.stringify({stage:"case_pass",leverage,positionUid:position.position_uid,fillCount:result.fills.length,netPnl:result.netPnl}));persist();
    }
    report.status="passed";
  }catch(error){report.status="failed";report.error=error instanceof Error?error.message:String(error);if(cleanupOnly)report.cleanupError=report.error;throw error;}
  finally{
    try{
      if(ownsRun){
        assert(Date.now()>=transport.limits.blockedUntil,"REST suspended; preserve the original ledger for cleanup");
        await cleanup();report.remainingPositions=await active();report.remainingOrders=await client.getPendingOrderRisk();
        if(!report.remainingPositions.length&&!report.remainingOrders.length&&!(await pendingQuantOrders(db)).length&&!(await pendingNativeProtections(db)).length&&!(await pendingPositionCycleExecutions(db)).length){
          const current=await client.getTradingConfiguration!(contract);
          if(current.leverage!==transport.limits.restoreLeverage){
            await client.setLeverage(contract,transport.limits.restoreLeverage);
            report.settingsAfter=await client.getTradingConfiguration!(contract);
          }else report.settingsAfter=current;
          assert.equal(report.settingsAfter.leverage,transport.limits.restoreLeverage);
        }else throw new Error("Cleanup incomplete; preserve database for reconciliation; do not rerun");
      }
    }catch(error){report.status="failed";report.cleanupError=error instanceof Error?error.message:String(error);process.exitCode=1;}
    report.finishedAt=Date.now();persist();db.close();closeBinanceWebSocketClient();
    console.log(JSON.stringify({status:report.status,runtime,report:join(runtime,"report.json"),cleanupError:report.cleanupError}));
  }
}
main().then(()=>process.exit(process.exitCode||0)).catch(error=>{console.error("Binance quant smoke failed:",error instanceof Error?error.message:String(error));process.exit(1);});
