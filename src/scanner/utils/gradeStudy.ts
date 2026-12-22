import { createHash } from "node:crypto";
import type { Client } from "@libsql/client";
import type { ScannerGateEvent } from "../types/decision";
import { freezeForwardOutcome, settleForwardOutcome } from "./forwardOutcomeProtocol";
import { captureForwardCostModel, modelForwardCosts, freezeForwardCostModel } from "./forwardCostModel";
import { structures } from "./structureEntry";
import { gradeGate, type gradeShadow } from "./gradeShadow";

type Db = Pick<Client,"execute">;
type Shadow = NonNullable<ReturnType<typeof gradeShadow>>;
const hash = (value:unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const grades = ["C","B","A","S"];

export async function recordGradeStudy(db:Db, event:ScannerGateEvent, id:number, cooldown:number, passed=false) {
  const capture = event.metadata?.gateShadow as any;
  const rule = capture?.rules?.structureEntry;
  const shadow:Shadow = capture?.rules?.gradeShadow;
  const minimum = String(event.metadata?.minGrade);
  const eligible = passed ? event.gateId==="aggregation_terminal" :
    event.gateId==="min_grade_gate" && event.action==="block" && event.reasonCode==="below_aggregator_min_grade";
  const actual = grades.indexOf(String(event.effectiveGrade));
  if (event.stage!=="aggregator" || !eligible || actual<0 || (actual>=grades.indexOf(minimum))!==passed ||
      !Number.isFinite(event.score) ||
      !grades.includes(minimum) || rule?.version!=="structure-v1" || !rule.eligible || rule.conflict ||
      !rule.indicatorsReady || !structures.includes(rule.family) || shadow?.version!==gradeGate ||
      shadow.direction!==rule.side || (event.side && event.side!==rule.side)) return false;
  const p = freezeForwardOutcome({symbol:event.symbol,source:capture.source,observedAt:capture.observedAt,
    entryPrice:capture.price,direction:shadow.direction,horizonMinutes:30});
  const now = Date.now();
  if (now >= p.targetAt) return false;
  const scope = JSON.stringify([p.source.exchange,p.source.environment,p.source.market]);
  let cost = captureForwardCostModel(process.env.SCANNER_FORWARD_COST_MODEL_JSON,now);
  const q = shadow.quality;
  if (cost.status==="configured" && "spreadBps" in q && q.slipBps!==null && q.notional===cost.model.notionalUsdt) {
    try {
      cost = {status:"configured",model:freezeForwardCostModel({...cost.model,
        spreadBps:Math.max(q.spreadBps,cost.model.spreadBps),
        slippageBpsPerSide:Math.max(q.slipBps,cost.model.slippageBpsPerSide)},now)};
    } catch { cost = {status:"unconfigured"}; }
  }
  const sample = {scope,shadow,minimum,family:rule.family,cost,comparison:1,passed};
  const fingerprint = hash([p,sample,event.score,event.effectiveGrade]);
  // One atomic reservation across directions, including pending and invalid outcomes.
  await db.execute({sql:`INSERT INTO scanner_gate_shadow_outcomes
    (gate_event_id,signal_id,symbol,side,score,grade,gate_id,reason_code,shadow_rules_json,
     reference_price,reference_at,horizon_ms,protocol_json,outcome_status,created_at)
    SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?, 'pending',? WHERE NOT EXISTS (
      SELECT 1 FROM scanner_gate_shadow_outcomes WHERE symbol=? AND gate_id=?
      AND reference_at>=? AND json_extract(shadow_rules_json,'$.sample.scope')=?
      AND (json_extract(protocol_json,'$.targetAt')>? OR reference_at>?))`,
    args:[id,event.signalId??null,p.symbol,p.direction,event.score!,event.effectiveGrade??null,gradeGate,passed?"grade_passed":event.reasonCode,
      JSON.stringify({sample,fingerprint}),p.entryPrice,p.observedAt,1800000,JSON.stringify(p),new Date(now).toISOString(),
      p.symbol,gradeGate,p.observedAt-Math.max(cooldown,1860000),scope,p.observedAt,p.observedAt-cooldown]});
  return true;
}

export async function gradeStudyReport(db:Db,from:number,to:number,asOf:number) {
  const args=[gradeGate,from,to];
  const where="FROM scanner_gate_shadow_outcomes WHERE gate_id=? AND reference_at>=? AND reference_at<?";
  const budget=(await db.execute({sql:"SELECT count(*) n,sum(length(outcome_evidence)) bytes "+where,args})).rows[0];
  if(Number(budget.n)>3000 || Number(budget.bytes)>12000000) return null;
  const rows=(await db.execute({sql:"SELECT * "+where,args})).rows;
  const groups=["liquid","thin","unknown"].map(quality=>({quality,total:0,formal:0,shadow:0,
    above:0,withinAtr:0,resolved:0,netSamples:0,netSum:0,netPositive:0}));
  const arms=["formal","shadow","added","removed","both","neither"].map(arm=>({arm,
    groups:["all","liquid","thin","unknown"].map(quality=>({quality,total:0,netSamples:0,positive:0,sum:0}))}));
  let pending=0,unavailable=0,observations=0,compared=0,comparisonPending=0,comparisonInvalid=0,legacy=0;
  for (const row of rows) {
    let selected:typeof arms[number]["groups"]=[];
    let rejected=false;
    try {
      const {sample,fingerprint}=JSON.parse(String(row.shadow_rules_json));
      const p=JSON.parse(String(row.protocol_json));
      const s:Shadow=sample.shadow;
      const group=groups.find(g=>g.quality===s.quality.status);
      if (!group || s.version!==gradeGate || hash([p,sample,row.score,row.grade])!==fingerprint ||
        p.direction!==row.side || s.direction!==row.side || p.symbol!==row.symbol || p.observedAt!==row.reference_at ||
        p.entryPrice!==row.reference_price || p.horizonMinutes!==30 || row.reason_code!==(sample.passed?"grade_passed":"below_aggregator_min_grade") ||
        !grades.includes(sample.minimum) || !grades.includes(s.grade) ||
        (sample.comparison===1 && (!grades.includes(String(row.grade)) ||
          (grades.indexOf(String(row.grade))>=grades.indexOf(sample.minimum))!==sample.passed)) ||
        settleForwardOutcome(p,{source:p.source,symbol:p.symbol,candles:[],now:asOf}).status==="invalid")
        throw Error("invalid_grade_sample");
      const meets=grades.indexOf(s.grade)>=grades.indexOf(sample.minimum);
      rejected=!sample.passed;
      if(rejected) {
        observations++;
        group.total++;
        group.formal+=Number(row.score);
        group.shadow+=s.score;
        if(meets){group.above++;if(!s.atrBlocked)group.withinAtr++;}
      }
      // Historical rejection-only samples have no simultaneous control population.
      if(sample.comparison===1){
        compared++;
        const formal=sample.passed && !s.atrBlocked;
        const shadow=meets && !s.atrBlocked;
        const segment=formal ? (shadow?"both":"removed") : (shadow?"added":"neither");
        selected=arms.filter(a=>a.arm===segment || (a.arm==="formal" && formal) || (a.arm==="shadow" && shadow))
          .flatMap(a=>a.groups.filter(g=>g.quality==="all" || g.quality===s.quality.status));
        for(const g of selected) g.total++;
      } else legacy++;
      if(row.outcome_status==="pending"){
        if(rejected) pending++;
        if(selected.length) comparisonPending++;
        continue;
      }
      const e=JSON.parse(String(row.outcome_evidence));
      if(row.outcome_status!=="resolved" || !Number.isSafeInteger(e.resolvedAt) || e.resolvedAt>asOf)
        throw Error("missing_grade_outcome");
      const result=settleForwardOutcome(p,{source:p.source,symbol:p.symbol,candles:e.candles,now:e.resolvedAt});
      if(result.status!=="resolved" || result.candleHash!==e.candleHash || result.inputHash!==e.inputHash ||
        result.directionReturnPct!==row.outcome_return_pct || result.directionReturnPct!==e.directionReturnPct ||
        result.outcomePrice!==e.outcomePrice) throw Error("grade_replay_mismatch");
      if(rejected) group.resolved++;
      const net=modelForwardCosts(p,result.outcomePrice,sample.cost).netReturnPct;
      if(net!==null){
        if(rejected){group.netSamples++;group.netSum+=net;if(net>0)group.netPositive++;}
        for(const g of selected){g.netSamples++;g.sum+=net;if(net>0)g.positive++;}
      }
    } catch {
      if(selected.length || !rejected) comparisonInvalid++;
      if(row.reason_code==="below_aggregator_min_grade") unavailable++;
    }
  }
  const comparison={compared,pending:comparisonPending,invalid:comparisonInvalid,legacy,
    arms:arms.map(a=>({arm:a.arm,groups:a.groups.map(({sum,...g})=>({...g,
      meanNetPct:g.netSamples?sum/g.netSamples:null,hitRate:g.netSamples?g.positive/g.netSamples:null}))}))};
  return {observations,comparison,pending,unavailable,groups:groups.map(({formal,shadow,netSum,...g})=>({...g,
    formalMean:g.total?formal/g.total:null,shadowMean:g.total?shadow/g.total:null,
    meanNetPct:g.netSamples?netSum/g.netSamples:null}))};
}
