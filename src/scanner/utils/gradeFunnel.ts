import { reportGates } from "./reportGates";
import type { Client } from "@libsql/client";
import { AGGREGATION_STAGES } from "./aggregationEvidence";

type Terminal = { symbol:string; identity:string; source:string; at:number; stage:string };
const windowMs = 30*60000;

// Count a terminal once. A later pass never replaces an earlier rejection.
export function summarizeTerminals(rows:Terminal[],from:number,to:number) {
  const seen = new Set<string>(), reserved = new Map<string,number>();
  const losses:Record<string,number> = {};
  let duplicates=0, repeats=0, invalid=0, observations=0, emitted=0, raw=0, signals=0;
  for(const row of [...rows].sort((a,b)=>a.at-b.at)) {
    const {at,identity,source,symbol,stage}=row;
    if(at>=to) continue;
    const inside=at>=from;
    if(inside) raw++;
    if(!source || !identity || !symbol || !Number.isSafeInteger(at) || at<=0) {
      if(inside) invalid++;
      continue;
    }
    const key=JSON.stringify([source,symbol]);
    const id=JSON.stringify([key,identity]);
    if(seen.has(id)){if(inside) duplicates++;continue;}
    seen.add(id);
    if(inside && stage==="emitted") signals++;
    if(at<(reserved.get(key)??0)){if(inside) repeats++;continue;}
    reserved.set(key,at+windowMs);
    if(!inside) continue;
    observations++;
    if(stage==="emitted") emitted++;
    else losses[stage]=(losses[stage]??0)+1;
  }
  let remaining=observations;
  const steps=[...AGGREGATION_STAGES,"unverified"].map(stage=>{
    const entered=remaining, lost=losses[stage]??0;
    remaining-=lost;
    return {stage,entered,lost,remaining};
  });
  return {raw,duplicates,repeats,invalid,observations,emitted,signals,steps};
}

export async function gradeFunnel(db:Pick<Client,"execute">,from:number,to:number) {
  const windowArgs = [new Date(from-windowMs).toISOString(),new Date(to).toISOString()];
  // Precheck the 20,000-row cap without reading metadata_json overflow pages or sorting 20k+ JSON payloads.
  const countGates=await reportGates(db,"count");
  const cap=await db.execute({sql:`SELECT COUNT(*) AS n FROM (
    SELECT 1 FROM ${countGates} WHERE stage='aggregator' AND gate_id='aggregation_terminal'
      AND julianday(created_at)>=julianday(?) AND julianday(created_at)<julianday(?)
    LIMIT 20001)`,args:windowArgs});
  if(Number(cap.rows[0]?.n ?? 0)>20000) return null;
  const gates=await reportGates(db,true);
  const {rows}=await db.execute({sql:`WITH terminal AS (
    SELECT id,symbol,signal_id,created_at,CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END AS m
    FROM ${gates} WHERE stage='aggregator' AND gate_id='aggregation_terminal'
      AND julianday(created_at)>=julianday(?) AND julianday(created_at)<julianday(?))
    SELECT symbol,signal_id,created_at,json_extract(m,'$.candidateEvidence.candidateId',
      '$.candidateEvidence.source','$.aggregationEvidence') AS payload
    FROM terminal ORDER BY id LIMIT 20001`,args:windowArgs});
  if(rows.length>20000) return null;
  const items:Terminal[]=[];
  for(const r of rows){
    let stage="unverified",source="",identity="";
    try{
      const [key,s,e]=JSON.parse(String(r.payload));
      identity=String(key||r.signal_id||"");
      if(s.exchange && s.market && s.environment) source=JSON.stringify([s.exchange,s.environment,s.market]);
      if(e.protocol===1 && e.scope==="aggregator_only"){
        const rejected=AGGREGATION_STAGES.find(k=>e.stages[k]?.status==="reject");
        if(e.outcome==="reject" && rejected) stage=rejected;
        if(e.outcome==="emitted" && !rejected && e.stages.emit?.status==="pass") stage="emitted";
      }
    }catch { /* Unverified terminal records never count as emissions. */ }
    items.push({at:Date.parse(String(r.created_at)),identity,
      symbol:String(r.symbol||""),source,stage});
  }
  return summarizeTerminals(items,from,to);
}
