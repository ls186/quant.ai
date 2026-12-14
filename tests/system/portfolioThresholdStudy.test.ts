import assert from "node:assert/strict";
import {studySample,trialBatch,reviewTrial,studyOutcome} from "../../src/portfolio/thresholdStudy";
import {defaults} from "../../src/portfolio/policy";
const now = Date.UTC(2026,10,1);
const row = {
    id:1, symbol:"ENS_USDT", exchange:"binance",network:"testnet",market:"linear_perpetual",
    at:now,side:"long",price:100,grade:"A",reason:"forward_win_probability_low",
    win:.54,rr:1.4,score:86,regime:"breakout"
};
const a=studySample(row)!;
const b=studySample({...row,id:2,grade:"B",reason:"below_aggregator_min_grade"})!;
const s=studySample({...row,id:3,symbol:"SOL",grade:"S",score:95})!;
assert(a.signal.readOnly && b.signal.readOnly && s.signal.readOnly);
for(const patch of [{side:null},{grade:"C"},{reason:"opposing_direction_evidence"},
    {network:"live"},{exchange:"gate"},{reason:"signal_emitted"},{reason:"pre_llm_open_gate"}])
    assert.equal(studySample({...row,...patch}), null);
assert.deepEqual(trialBatch([a,b,s,a],now),[s,a]);
assert.deepEqual(trialBatch([a,s],now+90000),[]);
assert.deepEqual(trialBatch([a,studySample({...row,id:4,side:"short"})!],now),[]);
let calls=0;
const input={policy:{...defaults,mode:"execute" as const},equity:5000,allowed:["ENS","SOL"],markets:[],now:()=>now,
    complete:async()=>{calls++;throw Error("unexpected_model_call");}};
await assert.rejects(reviewTrial({...input,samples:[b]}),/trial_scope/);
await assert.rejects(reviewTrial({...input,samples:[{...a,signal:{...a.signal,readOnly:false}}]}),/trial_scope/);
const noMarket=await reviewTrial({...input,samples:[a]});
assert(noMarket.blocks.includes("market_coverage"));
assert.equal(calls,0);
const bars=Array.from({length:15},(_,i)=>({openAt:now+i*60000,open:100,close:101,high:102,low:99}));
assert.equal(studyOutcome(a,15,bars,now,24),null);
assert.equal(studyOutcome(a,15,bars.slice(1),now+16*60000,24),null);
const outcome=studyOutcome(a,15,bars,now+16*60000,24)!;
assert(Math.abs(outcome.netPct-0.76)<1e-8);
assert.equal(outcome.adversePct,-1);
console.log("PASS isolated threshold study, grade B observation, side conflicts, expiry and net outcome");
