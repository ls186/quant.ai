import type { Client } from "@libsql/client";
import { createHash } from "node:crypto";
import { initQuantStorage, quantDb } from "./storage";
import { readAiForecastReportRows, summarizeAiForecastRows } from "./aiForecast";
import { summarizeQuantAiUsage } from "./aiUsage";
import { summarizeAiAdoption } from "./aiAdoption";

const parse=(value:unknown)=>{try{const parsed=JSON.parse(String(value||"{}"));return parsed&&typeof parsed==="object"&&!Array.isArray(parsed)?parsed:{};}catch{return {};}};
export async function readAiEvaluationFeedbackRows(db:Pick<Client,'execute'>){
  // Keep the latest-window sort narrow. The full payload and attribution checks
  // are read afterwards, within this same atomic statement.
  const rows=(await db.execute(`WITH selected AS MATERIALIZED (
    SELECT audit_order,execution,symbol,selection_decision_id,selection_model,selection_protocol,selection_environment,
      ROW_NUMBER() OVER (ORDER BY instant DESC,audit_order DESC) AS report_order
    FROM (SELECT rowid AS audit_order,julianday(created_at) AS instant,execution,symbol,
      CASE WHEN json_valid(payload) THEN json_extract(payload,'$.selector.decisionId') END AS selection_decision_id,
      CASE WHEN json_valid(payload) THEN json_extract(payload,'$.selector.model') END AS selection_model,
      CASE WHEN json_valid(payload) THEN json_extract(payload,'$.selector.protocol') END AS selection_protocol,
      CASE WHEN json_valid(payload) THEN json_extract(payload,'$.selectionEnvironment') END AS selection_environment
      FROM quant_events INDEXED BY quant_events_evaluation_read WHERE id LIKE 'evaluation:%'
      ORDER BY julianday(created_at) DESC,+rowid DESC LIMIT 500)
  ) SELECT selected.report_order,e.id,e.execution,e.payload,e.status,
    a.provider AS selection_provider,a.endpoint_hash AS selection_endpoint_hash
    FROM selected JOIN quant_events e ON e.rowid=selected.audit_order
    LEFT JOIN quant_ai_attempts a ON a.id=selected.selection_decision_id
      AND a.status='active' AND a.execution=selected.execution AND a.symbol=selected.symbol
      AND a.model=selected.selection_model
      AND a.protocol=selected.selection_protocol
      AND a.environment=selected.selection_environment`)).rows;
  return rows.sort((a,b)=>Number(a.report_order)-Number(b.report_order)).map(({report_order,...row})=>row);
}
async function readFeedbackSnapshot(db:Pick<Client,'transaction'>){
  // Read related mutable rows from one short snapshot; never mix pre-close positions with post-close fills.
  const tx=await db.transaction("read");
  try{
  const events=(await tx.execute("SELECT * FROM quant_events WHERE id LIKE 'signal:%' ORDER BY julianday(created_at) DESC,id DESC LIMIT 500")).rows;
  // Freeze IDs from this event window; malformed historical JSON cannot break the status API.
  const payloads=new Map(events.map(e=>[String(e.id),parse(e.payload)]));
  const ids=(values:unknown[])=>[...new Set(values.filter((v):v is string=>typeof v==="string"&&v.length>0))];
  const readIds=async(sql:string,values:string[])=>values.length?(await tx.execute({sql:`${sql} (${values.map(()=>"?").join(",")})`,args:values})).rows:[];
  const forecastRows=await readAiForecastReportRows(tx);
  const referencedIds=ids([...payloads.values()].map(p=>p.signal?.selection?.decisionId)),referenced=new Set(referencedIds);
  const attemptMap=new Map(forecastRows.filter(a=>typeof a.id==='string'&&referenced.has(a.id)).map(a=>[String(a.id),a]));
  const attempts=await readIds("SELECT * FROM quant_ai_attempts WHERE id IN",referencedIds.filter(id=>!attemptMap.has(id)));
  for(const attempt of attempts)attemptMap.set(String(attempt.id),attempt);
  const paper=await readIds("SELECT id,symbol,strategy,side,status,pnl FROM quant_paper_positions WHERE id IN",events.map(e=>String(e.id)));
  const paperMap=new Map(paper.map(p=>[String(p.id),p]));
  const tables=(await tx.execute("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('trades','positions')")).rows.map(r=>String(r.name));
  const active=new Set(tables.includes("positions")?(await tx.execute("SELECT position_uid FROM positions WHERE ABS(CAST(quantity AS REAL))>0")).rows.map(r=>String(r.position_uid)):[]);
  const pending=(await tx.execute("SELECT context_json FROM quant_order_intents WHERE status NOT IN ('completed','unfilled','aborted')")).rows;
  for(const p of pending){const uid=parse(p.context_json).position?.position_uid;if(uid)active.add(String(uid));}
  const trades=tables.includes("trades")?await readIds("SELECT position_uid,symbol,side,type,quantity,pnl FROM trades WHERE status='filled' AND position_uid IN",ids([...payloads.values()].map(p=>p.result?.positionUid))):[];
  // Match the original time-index sampling for otherwise tied NULL legacy IDs
  // in every created_at/id window, not just the prediction evidence window.
  const counts=(await tx.execute("SELECT environment,provider,endpoint_hash AS endpointHash,model,protocol,status,COUNT(*) AS count FROM (SELECT environment,provider,endpoint_hash,model,protocol,status FROM quant_ai_attempts INDEXED BY quant_ai_attempts_time ORDER BY created_at DESC,id DESC LIMIT 500) GROUP BY environment,provider,endpoint_hash,model,protocol,status")).rows;
  const usageRows=(await tx.execute(`SELECT a.environment,a.execution,a.provider,a.endpoint_hash,a.model,a.protocol,u.usage_json
    FROM (SELECT id,environment,execution,provider,endpoint_hash,model,protocol FROM quant_ai_attempts INDEXED BY quant_ai_attempts_time ORDER BY created_at DESC,id DESC LIMIT 500) a
    LEFT JOIN quant_ai_usage u ON u.attempt_id=a.id`)).rows;
  const usage=summarizeQuantAiUsage(usageRows.map(row=>({environment:row.environment,execution:row.execution,provider:row.provider,
    endpoint_hash:row.endpoint_hash,model:row.model,protocol:row.protocol,usage_json:row.usage_json})));
  // Unary + preserves the integer rowid tiebreaker while allowing the compact
  // projection index; neither path can supply that expression without tie sorting.
  const adoptionSql=`SELECT environment,execution,provider,endpoint_hash,model,protocol,status,choice_json,config_json,
    CASE WHEN json_valid(input_json) THEN json_extract(input_json,'$.forecastTarget.source') END AS market_source
    FROM quant_ai_attempts
    ORDER BY created_at DESC,+rowid DESC LIMIT 500`;
  const adoptionIndex=" INDEXED BY quant_ai_attempts_adoption_read";
  const adoptionAttempts=(await tx.execute(adoptionSql.replace("FROM quant_ai_attempts", "FROM quant_ai_attempts"+adoptionIndex)).catch(error=>{
    // Older read-only snapshots can predate the covering index.
    if(!(error instanceof Error)||!error.message.endsWith("no such index: quant_ai_attempts_adoption_read"))throw error;
    return tx.execute(adoptionSql);
  })).rows;
  // Include blocked final evaluations; otherwise conflicts vanish and older policies reappear.
  // rowid resolves same-millisecond ties by insertion order, unlike arbitrary policy hashes.
  const evaluations=await readAiEvaluationFeedbackRows(tx);
  const adoption=summarizeAiAdoption(adoptionAttempts,evaluations);
  await tx.commit();return {events,payloads,attemptMap,paperMap,active,trades,counts,usage,adoption,forecastRows};
  }finally{tx.close();}
}

export async function quantAiFeedback(db:Client=quantDb){
  await initQuantStorage(db);
  return readQuantAiFeedback(db);
}

export async function readQuantAiFeedback(db:Pick<Client,'transaction'>){
  const {events,payloads,attemptMap,paperMap,active,trades,counts,usage,adoption,forecastRows}=await readFeedbackSnapshot(db);
  const byPosition=new Map<string,typeof trades>();
  for(const t of trades){const id=String(t.position_uid);if(!byPosition.has(id))byPosition.set(id,[]);byPosition.get(id)!.push(t);}
  const groups=new Map<string,{execution:string;source:string;environment:string|null;provider:string|null;endpointHash:string|null;model:string;protocol:number|null;strategy:string;ruleProfile:string;ruleVersionId:string|null;signals:number;blocked:number;unsettled:number;closed:number;wins:number;pnl:number;closedDecisionIds:Set<string>;confidenceBins:{from:number;to:number;samples:number;wins:number}[]}>();
  const hash=(value:unknown)=>createHash("sha256").update(String(value)).digest("hex");
  // Reuse decoded immutable evidence only within this request, never between snapshots.
  const decoded=new Map<string,{choice:any;config:any}>(),proofChecks=new Map<string,boolean>();
  const validProof=(attempt:NonNullable<ReturnType<typeof attemptMap.get>>)=>{
    const id=String(attempt.id);
    if(!proofChecks.has(id))proofChecks.set(id,attempt.input_hash===hash(attempt.input_json)&&attempt.prompt_hash===hash(attempt.prompt));
    return proofChecks.get(id)!;
  };
  const countedPositions=new Set<string>();
  for(const e of events){
    const payload=payloads.get(String(e.id)),selection=payload.signal?.selection,attempt=attemptMap.get(selection?.decisionId);
    if(attempt&&!decoded.has(String(attempt.id)))decoded.set(String(attempt.id),{choice:parse(attempt.choice_json),config:parse(attempt.config_json)});
    const audit=attempt?decoded.get(String(attempt.id)):undefined,choice=audit?.choice||{},config=audit?.config||{};
    const side=payload.signal?.side,ruleProfile=String(payload.signal?.ruleProfile||"unknown");
    const verified=selection?.source==="ai"&&attempt?.status==="active"&&attempt.symbol===e.symbol&&attempt.model===selection.model&&
      attempt.execution===e.execution&&Number(attempt.protocol)===selection.protocol&&choice.confidence===selection.confidence&&
      typeof choice.confidence==="number"&&Number.isFinite(choice.confidence)&&choice.confidence>=0&&choice.confidence<=1&&
      Array.isArray(choice.strategies)&&choice.strategies.includes(e.strategy)&&
      ["long","short"].includes(side)&&(choice.direction==="both"||choice.direction===side)&&
      ruleProfile===(config.aiRuleSelection==="bounded"?choice.ruleProfile||"standard":"standard")&&
      typeof attempt.environment==="string"&&!!attempt.environment&&typeof attempt.provider==="string"&&!!attempt.provider&&
      /^[a-f0-9]{64}$/.test(String(attempt.endpoint_hash))&&
      validProof(attempt);
    const source=selection?.source==="ai"?(verified?"ai":"unverified_ai"):["manual","rules","fallback_rules","fallback_pause"].includes(selection?.source)?selection.source:"legacy_unattributed";
    const model=verified?String(attempt!.model):"",protocol=verified?Number(attempt!.protocol):null;
    const environment=verified?String(attempt!.environment):null,provider=verified?String(attempt!.provider):null,endpointHash=verified?String(attempt!.endpoint_hash):null;
    const ruleVersionId=typeof payload.signal?.ruleVersion?.versionId==="string"?payload.signal.ruleVersion.versionId:null;
    const id=JSON.stringify([e.execution,source,environment,provider,endpointHash,model,protocol,e.strategy,ruleProfile,ruleVersionId]);
    if(!groups.has(id))groups.set(id,{execution:String(e.execution),source,environment,provider,endpointHash,model,protocol,strategy:String(e.strategy),ruleProfile,ruleVersionId,
      signals:0,blocked:0,unsettled:0,closed:0,wins:0,pnl:0,closedDecisionIds:new Set(),confidenceBins:Array.from({length:5},(_,i)=>({from:(5+i)/10,to:(6+i)/10,samples:0,wins:0}))});
    const group=groups.get(id)!;group.signals++;
    if(e.status==="blocked"||e.status==="error"){group.blocked++;continue;}
    let pnl:number|undefined;
    if(e.execution==="paper"){
      const p=paperMap.get(String(e.id));
      if(p?.status==="closed"&&p.symbol===e.symbol&&p.strategy===e.strategy&&p.side===side&&p.pnl!==null&&Number.isFinite(Number(p.pnl)))pnl=Number(p.pnl);
    }else if(["opened","rolled_back"].includes(String(e.status))){
      const uid=payload.result?.positionUid,rows=byPosition.get(uid)||[],opens=rows.filter(r=>r.type==="open"),closes=rows.filter(r=>r.type==="close");
      const valid=opens.length===1&&closes.length>0&&rows.every(r=>String(r.symbol).replace(/_USDT$/,"")===e.symbol&&r.side===side&&Number.isFinite(Number(r.quantity))&&Number(r.quantity)>0)&&closes.every(r=>r.pnl!==null&&Number.isFinite(Number(r.pnl)));
      if(valid&&!active.has(uid)&&!countedPositions.has(uid)&&Math.abs(Number(opens[0].quantity)-closes.reduce((n,r)=>n+Number(r.quantity),0))<1e-10){
        pnl=closes.reduce((n,r)=>n+Number(r.pnl),0);countedPositions.add(uid);
      }
    }
    if(pnl===undefined){group.unsettled++;continue;}
    group.closed++;group.pnl+=pnl;if(pnl>0)group.wins++;
    if(verified){group.closedDecisionIds.add(String(attempt!.id));const confidence=Number(selection.confidence),bin=group.confidenceBins.find(b=>confidence>=b.from&&(confidence<b.to||(b.to===1&&confidence===1)));if(bin){bin.samples++;if(pnl>0)bin.wins++;}}
  }
  return {observedAt:Date.now(),windowSignals:events.length,maximumSignals:500,attempts:counts,usage,adoption,forecasts:await summarizeAiForecastRows(forecastRows),
    groups:[...groups.values()].map(({closedDecisionIds,...g})=>({...g,closedDecisions:g.source==="ai"?closedDecisionIds.size:null,
      winRate:g.closed?g.wins/g.closed:null,sampleSufficient:g.source==="ai"?closedDecisionIds.size>=20:g.closed>=20})),
    calibration:"not_calibrated",minimumSamples:20,
    limitations:["最近 500 条去重信号；仅完整平仓计入收益，部分平仓及待核对记录不当作完整样本",
      "成交净盈亏已含手续费，未计入无法归属仓位的资金费；影子、测试网和正式盘分别统计",
      "手动、规则和 AI 各组并非同期随机对照，不能据此认定 AI 提升收益",
      "AI 按账户环境、供应商端点、模型和协议分组；至少 20 次不同决策有完整平仓后才标识观察样本充足，同次决策的重复交易不能扩充决策样本",
      "不同决策仍可能在时间和行情上相关；样本数量门槛不代表统计独立、盈利证明或正式盘授权",
      "置信度是选择把握程度，不是单笔盈利概率；分档仅展示观察结果，尚未完成概率校准"]};
}
