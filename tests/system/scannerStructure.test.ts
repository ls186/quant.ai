import "./helpers/safetyPreload.mjs";
import assert from "node:assert/strict";
import {createClient} from "@libsql/client";
import {structureEntry,conflictGate} from "../../src/scanner/utils/structureEntry";
import {recordGateShadow} from "../../src/scanner/utils/gateShadowOutcomes";
import {conflictReport} from "../../src/scanner/utils/conflictStudy";
import {settleForwardOutcome} from "../../src/scanner/utils/forwardOutcomeProtocol";

const db=createClient({url:":memory:"});
const source={exchange:"binance",environment:"testnet",market:"linear_perpetual"} as const;
const at=Math.floor(Date.now()/60000)*60000+1;
const symbol="BTC_USDT";
const result=(filterId:string,direction="long")=>({filterId,metadata:{direction},matched:true,score:96,filterWeight:1,reason:"fixture"});
const rsi=result("rsi_extreme"),short=result("rsi_extreme","short"),ma=result("ma_alignment");
const momentum=result("momentum_surge"),breakout=result("breakout"),bar=result("candle_pattern");
const classify=(filterResults:ReturnType<typeof result>[],change=1)=>structureEntry({
  symbol,timestamp:at,marketData:{symbol,timestamp:at,price:100,priceChange5m:change},filterResults});
assert(!classify([rsi,ma]).rule.eligible);
assert(!classify([rsi,bar],-1).rule.eligible);
assert(classify([rsi,bar]).rule.confirmedRsi);
assert.equal(classify([rsi,bar]).rule.family,"reversal");
assert.equal(classify([rsi,ma,momentum]).evidence.usable.length,2);
assert.equal(classify([ma,momentum]).rule.family,"trend");
assert.equal(classify([ma,breakout]).rule.family,"breakout");
assert(!classify([momentum,short,result("divergence","short")]).rule.conflict);
assert(classify([short,ma,breakout]).rule.conflict);
assert(!classify([short,breakout]).rule.eligible);
const rule={...classify([short,ma,breakout]).rule,indicatorsReady:true};
const capture=(id:number,time:number,patch={})=>recordGateShadow({
  symbol,stage:"aggregator",gateId:"direction_evidence_gate",action:"block",reasonCode:"opposing_direction_evidence",
  metadata:{gateShadow:{observedAt:time,price:100,source,rules:{structureEntry:{...rule,...patch}}}}
},id,db);
process.env.SCANNER_GATE_SHADOW_ENABLED="true";
process.env.SCANNER_FORWARD_COST_MODEL_JSON=JSON.stringify({assumption:"test",notionalUsdt:100,
  feeBpsPerSide:2,slippageBpsPerSide:1,spreadBps:2,fundingCostBps:0,modelCostUsdt:0});
try {
  await capture(1,at);
  await capture(2,at+5000,{side:"short",riskSide:"long"});
  await capture(3,at+1800000);
  const rows=(await db.execute("SELECT * FROM scanner_gate_shadow_outcomes")).rows;
  assert.equal(rows.length,1);
  assert.equal(rows[0].side,"long");
  assert.equal(rows[0].gate_id,conflictGate);
  const p=JSON.parse(String(rows[0].protocol_json));
  const report=()=>conflictReport(db,at,at+7200000,at+7200000);
  assert.equal((await report())?.pending,1);
  const candles=Array.from({length:30},(_,i)=>({openAt:p.fullBarsStartAt+i*60000,open:100,high:102,low:98,close:101}));
  const settled=settleForwardOutcome(p,{source,symbol,candles,now:p.targetAt});
  assert(settled.status==="resolved");
  await db.execute({sql:"UPDATE scanner_gate_shadow_outcomes SET outcome_status='resolved',outcome_return_pct=?,outcome_evidence=?",
    args:[settled.directionReturnPct,JSON.stringify({...settled,candles})]});
  const group=(await report())!.groups.find(g=>g.family==="breakout")!;
  assert.deepEqual([group.total,group.resolved,group.positive,group.netSamples,group.netPositive],[1,1,1,1,1]);
  await db.execute("UPDATE scanner_gate_shadow_outcomes SET shadow_rules_json=json_remove(shadow_rules_json,'$.cost')");
  assert.equal((await report())!.groups[0].netSamples,0);
  await db.execute("UPDATE scanner_gate_shadow_outcomes SET outcome_return_pct=-3");
  assert.equal((await report())!.unavailable,1);
  await capture(4,p.targetAt,{eligible:false});
  assert.equal((await report())!.unconfirmed,1);
  assert.equal((await report())!.observations,2);
  const structure = {symbol, stage:"aggregator", gateId:"structure_entry", action:"block",
    reasonCode:"structure_unconfirmed", metadata:{gateShadow:{observedAt:at,price:100,source,rules:{structureEntry:rule}}}} as const;
  await recordGateShadow(structure,5,db);
  await recordGateShadow({...structure,side:"long"},6,db);
  await recordGateShadow({...structure,side:"long"},7,db);
  const captures=(await db.execute("SELECT gate_event_id,side FROM scanner_gate_shadow_outcomes WHERE gate_id='structure_entry'")).rows;
  assert.deepEqual(captures.map(r=>[r.gate_event_id,r.side]),[[6,"long"]]);
  console.log("PASS G2 structure, conflict isolation, overlap, evidence and costs");
} finally {db.close();}
