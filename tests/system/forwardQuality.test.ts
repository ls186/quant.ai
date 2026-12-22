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
rows[0].outcome_evidence.opening.high=111;
assert.equal((await buildForwardOutcomeReportAsync(rows,window)).raw.invalid,1);
console.log("PASS opening evidence, cost isolation and matched grade comparison");
