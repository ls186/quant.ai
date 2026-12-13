/** Test-only submitting process. It exits with an unresolved order; the supervisor owns recovery/cleanup. */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { smokeOptions, smokeTransportGuard } from "./binanceSmokeGuard";
import type { SmokeEntryProcessInput } from "./binanceSmokeEntryProcess";

async function main() {
  process.setMaxListeners(50);
  const requestPath=realpathSync(process.argv[2]),runtime=dirname(requestPath);
  assert(basename(runtime).startsWith("binance-quant-smoke-"));
  assert.match(basename(requestPath),/^entry-process-\d+\.json$/);
  assert.equal(process.env.DATABASE_URL,"file:"+join(runtime,"trading.db").replaceAll("\\","/"));
  const input:SmokeEntryProcessInput=JSON.parse(readFileSync(requestPath,"utf8"));
  const options=smokeOptions(process.env,true,false,true);
  assert.deepEqual(input.options,options);
  assert.equal(input.config.execution,"testnet");assert.equal(input.signal.symbol,options.symbol);
  assert.equal(input.signal.side,"long");assert(options.leverages.includes(input.config.leverage));
  assert(input.signalId.startsWith("signal:smoke:"));
  assert(Number.isFinite(input.limits.maximumQuantity)&&input.limits.maximumQuantity>0);
  const transport=smokeTransportGuard(options,globalThis.fetch);
  Object.assign(transport.limits,input.limits);globalThis.fetch=transport.fetch;
  let result:any,error:string|undefined,executionReference:any;
  const marketChecks:any[]=[];
  try {
    const {quantEnvironment}=await import("../../../src/quant/environment");
    const {quantExecutionContext}=await import("../../../src/quant/executionContext");
    const {quantRiskMargin}=await import("../../../src/quant/entryPlan");
    const {openPositionTool}=await import("../../../src/tools/trading/tradeExecution");
    const {createExchangeClient}=await import("../../../src/services/exchangeClient");
    const {evaluateScannerExecutionBook}=await import("../../../src/services/scannerExecutionGuard");
    assert.equal(quantEnvironment().id,input.environmentId);
    const {config,signalId}=input,client=createExchangeClient();
    // Cold process startup can stale the supervisor's book. Recheck unchanged gates
    // after imports, and refresh only the injected test reference before submission.
    const deadline=Math.min(input.signal.expiresAt-15000,Date.now()+60000);let ready=0,entry=0,bid=0;
    while(Date.now()<deadline&&ready<2){
      const book=await client.getOrderBook(options.symbol+"_USDT",20);entry=Number(book.asks?.[0]?.p);bid=Number(book.bids?.[0]?.p);
      const check=evaluateScannerExecutionBook(entry,book,"long",{maxDeviationBps:1,maxSpreadBps:config.maxSpreadBps,minDepthUsdt:config.minDepthUsdt});
      marketChecks.push({observedAt:Date.now(),...check});ready=check.allowed?ready+1:0;
      if(ready<2)await new Promise(resolve=>setTimeout(resolve,2000));
    }
    assert(ready>=2,"Entry worker book did not meet unchanged smoke execution gates");
    const signal={...input.signal,entry};executionReference={source:"execution_ask",entry,bid,observedAt:Date.now()};
    result=await quantExecutionContext.run({config,signal,environmentId:input.environmentId},()=>openPositionTool.execute!({
      symbol:options.symbol,side:"long",leverage:config.leverage,amountUsdt:quantRiskMargin(signal,config),riskProfile:"scalp",timeHorizon:"scalp",source:"scanner",
      intentNote:JSON.stringify({multiQuant:{signalId,environment:quantEnvironment(),execution:"testnet",strategy:signal.strategy,version:2,ruleProfile:"standard",maxHoldingHours:4}}),
    }));
  } catch(cause) {error=String(cause);}
  writeFileSync(requestPath+".result.json",JSON.stringify({pid:process.pid,result,error,marketChecks,executionReference,calls:transport.calls,discardedEntries:transport.discardedEntries}));
  process.exit(error?1:0);
}
main().catch(error=>{console.error("Smoke entry worker failed:",String(error));process.exit(1);});
