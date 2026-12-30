import assert from "node:assert/strict";
import {freezeForwardOutcome, openingTrades, settleForwardOutcome} from "../../src/scanner/utils/forwardOutcomeProtocol";
import {buildForwardOutcomeReportAsync} from "../../src/scanner/utils/forwardOutcomeReport";
import {freezeForwardCostModel} from "../../src/scanner/utils/forwardCostModel";

const source={exchange:"binance",environment:"testnet",market:"linear_perpetual"} as const;
const start=1800000000000+100;
const model=freezeForwardCostModel({assumption:"fixture",notionalUsdt:100,feeBpsPerSide:2,slippageBpsPerSide:1,
  spreadBps:2,fundingCostBps:1,modelCostUsdt:0},start);
function sample(index:number,grade:string,close:number,direction:"long"|"short"="long"){
  const timestamp=start+index*120000,symbol="BTC_USDT";
  const p=freezeForwardOutcome({source,symbol,direction,entryPrice:100,observedAt:timestamp,horizonMinutes:1});
  const trades=[{a:1,p:"110",T:timestamp},{a:2,p:"95",T:p.fullBarsStartAt-1}];
  assert.equal(openingTrades(p,[{...trades[0],T:timestamp-1}]),undefined);
  assert.equal(openingTrades(p,[{...trades[0],T:p.fullBarsStartAt}]),undefined);
  assert.equal(openingTrades(p,[trades[0],{...trades[1],a:3}]),undefined);
  assert.equal(openingTrades(p,Array.from({length:1000},(_,a)=>({...trades[0],a}))),undefined);
  const opening=openingTrades(p,trades)!;
  const snapshot={source,symbol,now:p.targetAt,candles:[{openAt:p.fullBarsStartAt,open:100,close,high:102,low:98}]};
  const partial=settleForwardOutcome(p,snapshot);
  assert(partial.status==="resolved" && partial.mfePct===null && partial.fullBarsMfePct===2);
  const outcome=settleForwardOutcome(p,{...snapshot,opening});
  assert(outcome.status==="resolved");
  assert.deepEqual([outcome.mfePct,outcome.maePct],direction==="long"?[10,-5]:[5,-10]);
  assert.equal(settleForwardOutcome(p,{...snapshot,opening:{...opening,inputHash:"wrong"}}).status,"invalid");
  return {id:String(index),timestamp,symbol,grade,forward_protocol:p,candidate:{timestamp,symbol,marketData:{price:100,priceSource:source}},
    evaluation:{horizonMinutes:1,direction,simulatedCostModel:index===0?{status:"configured",model}:{status:"unconfigured"}},
    outcome_status:"resolved",outcome_price:close,outcome_return_pct:outcome.directionReturnPct,outcome_success:Number(outcome.directionReturnPct>0),
    outcome_mfe_pct:outcome.mfePct,outcome_mae_pct:outcome.maePct,outcome_evidence:{...snapshot,...outcome,opening}};
}
const rows=[sample(0,"A",101),sample(1,"S",99),sample(2,"S",99,"short")];
const window={from:start,to:start+400000,asOf:start+400000};
const report=await buildForwardOutcomeReportAsync(rows,window,model);
assert.equal(report.effective.costCoverage,1/3);
assert.equal(report.effective.costEvidence.estimated,1);
assert.equal(report.effective.costEvidence.actual,null);
assert.equal(report.retrospective?.samples,3);
assert.equal(report.effective.mfeAvailable,3);
assert.equal(report.gradeComparison.sharedStrata,1);
assert.equal(report.gradeComparison.matchedGrossGapPct,-2);
assert.equal(report.gradeComparison.matchedHitGap,-1);
const mixed = rows.map((row,i)=> i===0 ? row : {...row,evaluation:{...row.evaluation,scannerEntry:{version:"family-atr-v1",blocked:i===1}}});
const split = await buildForwardOutcomeReportAsync(mixed,window);
assert.equal(split.gradeComparison.sharedStrata,0);
assert.equal(split.entryComparison?.observations,2);
assert.equal(split.entryComparison?.blocked,1);
assert.equal(split.entryComparison?.grades[0].n,0);
const next = mixed.map((row,i)=>i===1 ? {...row,evaluation:{...row.evaluation,structureEntry:{version:"structure-v1"}}} : row);
const g2 = await buildForwardOutcomeReportAsync(next,window);
assert.equal(g2.entryComparison?.version,"G2");
assert.equal(g2.entryComparison?.observations,1);
assert.deepEqual(g2.groups.grade.map(r=>r.key).sort(),["G1 · S","G2 · S","previous · A"]);
assert.equal(g2.gradeComparison.grades[0].n,0);
const verified=sample(0,"A",101);
const closedAt=start-start%900000;
const snapshot={schema:"closed-indicators-v1",timeframe:"15m",observedAt:start,closedAt,status:"valid",
  symbol:verified.symbol,values:{rsi:50,rsi7:50,atr:1,ema20:101,macd:0,previousMacd:0},
  provenance:{status:"configured_route_match",route:source}};
Object.assign(verified.candidate.marketData,{symbol:verified.symbol,indicatorShadow:snapshot});
Object.assign(verified.evaluation,{atrInput:{source:"closed-indicators-v1",timeframe:"15m",unit:"price",status:"validated",atr:1,closedAt}});
assert.equal((await buildForwardOutcomeReportAsync([verified],window)).raw.indicatorVerified,1);
snapshot.values.atr=2;
assert.equal((await buildForwardOutcomeReportAsync([verified],window)).raw.indicatorReasons.indicator_evidence_mismatch,1);
rows[0].outcome_evidence.opening.high=111;
assert.equal((await buildForwardOutcomeReportAsync(rows,window)).raw.invalid,1);


import { applyEntryCost, entryCost, entryCostCapture } from "../../src/scanner/utils/entryCost";
const frozen={status:"configured" as const, model};
const wide=entryCostCapture({price:100,bid:99,ask:101},JSON.stringify(model),start);
assert(wide.status==="configured" && wide.model.spreadBps===200);
for(const direction of ["long","short"] as const){
  const forecast={expectedReturnPct:3,atrReturnMultiple:1,direction};
  const check=entryCost(100,1,forecast,frozen);
  assert(check.status==="covered" && check.grossAtr===1);
  const scaled=entryCost(1,0.01,forecast,frozen);
  assert(scaled.status==="covered" && Math.abs(check.netAtr-scaled.netAtr)<1e-10);
  assert.equal(entryCost(100,1,forecast,wide).status,"uncovered");
  assert.equal(entryCost(100,0.01,forecast,frozen).status,"uncovered");
  assert.equal(entryCost(100,1,forecast,undefined).status,"unverified");
  assert.equal(entryCost(100,1,forecast,{...frozen,model:freezeForwardCostModel({...model,fundingCostBps:null},start)}).status,"unverified");
  const blocked:any={...forecast,decision:"pass",executionPolicy:"normal",atrInput:{status:"validated",atr:0.01},reasons:[],reasonCodes:["forward_pass"]};
  applyEntryCost(blocked,{price:100},frozen);
  assert.deepEqual([blocked.decision,blocked.executionPolicy,blocked.originalDecision,...blocked.reasonCodes],["block","block","pass","forward_cost_uncovered"]);
}
const guarded=[sample(0,"A",101),sample(1,"S",99),sample(2,"S",99,"short")].map((row,i)=>{
  const evaluation:any={...row.evaluation,structureEntry:{version:"structure-v1",family:i===2?"trend":"breakout"},
    expectedReturnPct:1,atrReturnMultiple:1,atrInput:{status:"validated",atr:i===1?0.01:1},
    decision:"pass",executionPolicy:"normal",regime:i===2?"trend_down":"range",reasons:[]};
  applyEntryCost(evaluation,{price:100},frozen);
  return {...row,evaluation,decision:evaluation.decision};
});
const perf=(await buildForwardOutcomeReportAsync([...guarded,sample(3,"S",101)],window)).strategyPerformance;
assert.deepEqual([perf.observations,perf.uncovered,perf.groups.length],[3,1,3]);
assert.equal(perf.groups.find(g=>g.grade==="A")?.passSamples,1);
const rejected=perf.groups.find(g=>g.grade==="S" && g.family==="breakout");
assert(rejected && rejected.meanNetPct! < -1 && rejected.passSamples===0 && rejected.passMeanNetPct===null);
assert.equal(perf.groups.find(g=>g.family==="trend")?.netHitRate,1);
guarded[0].evaluation.entryCost.netAtr=99;
assert.equal((await buildForwardOutcomeReportAsync(guarded,window)).strategyPerformance.observations,2);
