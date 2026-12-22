import type { Client } from "@libsql/client";
import { captureForwardCostModel, modelForwardCosts } from "./forwardCostModel";
import { freezeForwardOutcome, settleForwardOutcome } from "./forwardOutcomeProtocol";
import { conflictGate, structures } from "./structureEntry";
import type { ScannerGateEvent } from "../types/decision";

type Db = Pick<Client,"execute">;

// No signal or action is created. Reserve one direction per source and overlapping window.
export async function recordConflict(db:Db, event:ScannerGateEvent, eventId:number, cooldown:number) {
  const capture = event.metadata?.gateShadow as any;
  const rule = capture?.rules?.structureEntry;
  if (!rule?.conflict || rule.version!=="structure-v1" || !structures.includes(rule.family) ||
      !rule.indicatorsReady || rule.side===rule.riskSide || !["long","short"].includes(rule.riskSide) ||
      event.reasonCode!=="opposing_direction_evidence" || event.action!=="block") return;
  const p = freezeForwardOutcome({symbol:event.symbol,source:capture.source,observedAt:capture.observedAt,
    entryPrice:capture.price,direction:rule.side,horizonMinutes:30});
  const cost = captureForwardCostModel(process.env.SCANNER_FORWARD_COST_MODEL_JSON,Date.now());
  const scope = JSON.stringify([p.source.exchange,p.source.environment,p.source.market]);
  await db.execute({sql:`INSERT INTO scanner_gate_shadow_outcomes
    (gate_event_id,signal_id,symbol,side,gate_id,reason_code,shadow_rules_json,reference_price,
     reference_at,horizon_ms,protocol_json,outcome_status,created_at)
    SELECT ?,?,?,?,?,?,?,?,?,?,?, 'pending',? WHERE NOT EXISTS (
      SELECT 1 FROM scanner_gate_shadow_outcomes WHERE symbol=? AND gate_id=?
      AND reference_at>=? AND json_extract(shadow_rules_json,'$.scope')=?
      AND (json_extract(protocol_json,'$.targetAt')>? OR reference_at>?))`,
    args:[eventId,event.signalId??null,p.symbol,p.direction,conflictGate,event.reasonCode,
      JSON.stringify({rule,cost,scope}),p.entryPrice,p.observedAt,1800000,JSON.stringify(p),new Date().toISOString(),
      p.symbol,conflictGate,p.observedAt-Math.max(cooldown,1860000),scope,p.observedAt,p.observedAt-cooldown]});
}

export async function conflictReport(db:Db,from:number,to:number,asOf:number) {
  const args=[conflictGate,from,to];
  const where="FROM scanner_gate_shadow_outcomes WHERE gate_id=? AND reference_at>=? AND reference_at<?";
  const budget=(await db.execute({sql:"SELECT count(*) n,sum(length(outcome_evidence)) bytes "+where,args})).rows[0];
  if(Number(budget.n)>3000 || Number(budget.bytes)>12000000) return null;
  const rows=(await db.execute({sql:"SELECT * "+where,args})).rows;
  const groups=structures.map(family=>({family,total:0,resolved:0,positive:0,netSamples:0,netPositive:0,netSum:0}));
  let unconfirmed=0,pending=0,unavailable=0;
  for(const r of rows) {
    try {
      const {rule,cost,scope}=JSON.parse(String(r.shadow_rules_json));
      const p=JSON.parse(String(r.protocol_json));
      const group=groups.find(g=>g.family===rule.family);
      if(!group || rule.version!=="structure-v1" || !rule.conflict || !rule.indicatorsReady ||
        !["long","short"].includes(rule.riskSide) || rule.riskSide===rule.side ||
        p.direction!==rule.side || p.direction!==r.side || p.symbol!==r.symbol || p.observedAt!==r.reference_at ||
        p.horizonMinutes!==30 || p.entryPrice!==r.reference_price ||
        scope!==JSON.stringify([p.source.exchange,p.source.environment,p.source.market]) ||
        settleForwardOutcome(p,{source:p.source,symbol:p.symbol,candles:[],now:asOf}).status==="invalid")
        throw Error("invalid_conflict");
      if(!rule.eligible){unconfirmed++;continue;}
      group.total++;
      if(r.outcome_status==="pending"){pending++;continue;}
      const e=JSON.parse(String(r.outcome_evidence));
      if(r.outcome_status!=="resolved" || !Number.isSafeInteger(e.resolvedAt) || e.resolvedAt>asOf)
        throw Error("missing_outcome");
      const result=settleForwardOutcome(p,{source:p.source,symbol:p.symbol,candles:e.candles,now:e.resolvedAt});
      if(result.status!=="resolved" || result.candleHash!==e.candleHash || result.inputHash!==e.inputHash ||
        result.directionReturnPct!==r.outcome_return_pct || result.directionReturnPct!==e.directionReturnPct ||
        result.outcomePrice!==e.outcomePrice) throw Error("replay_mismatch");
      const net=modelForwardCosts(p,result.outcomePrice,cost).netReturnPct;
      group.resolved++;
      if(result.directionReturnPct>0) group.positive++;
      if(net!==null){group.netSamples++;group.netSum+=net;if(net>0) group.netPositive++;}
    } catch { unavailable++; }
  }
  return {observations:rows.length,unconfirmed,pending,unavailable,
    groups:groups.map(({netSum,...g})=>({...g,meanNetPct:g.netSamples?netSum/g.netSamples:null}))};
}
