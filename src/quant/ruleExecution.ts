import { randomUUID } from "node:crypto";
import { quantDb as db,loadQuantConfig } from "./storage";
import { initRuleRegistry,loadRuleVersion,ruleHash,shadowMarketIdentity,type QuantRuleVersion } from "./ruleRegistry";
import { verifyRuleShadow, RULE_SHADOW_VERIFICATION_PROTOCOL } from "./ruleShadowVerification";
import { assertQuantEnvironment,bindQuantEnvironment,quantEnvironment } from "./environment";
import { freezeQuantExitRisk } from "./exitPolicy";
import { QUANT_MIN_REWARD_RISK_FLOOR } from "./entryPlan";
import { evaluateResearchStrategies,type QuantConfig,type QuantSignal } from "./strategies";
import { scannerUsesMainnet } from "../services/scannerMarketSource";
import { invalidateRuleExecution } from "./ruleExecutionState";

export type RuleExecutionRef={trialId:string;versionId:string;revision:number};
const fields=["timeframe","direction","marginUsdt","leverage","maxPositions","maxTotalMarginUsdt","maxDailyLossUsdt","maxTradeLossUsdt",
  "maxPortfolioLossUsdt","maxSideNotionalUsdt","maxCorrelatedLossUsdt","minEdgeBps","maxSpreadBps","minDepthUsdt","feeBpsPerSide","slippageBpsPerSide"] as const;
const tighteningFields=[["minRewardRisk",QUANT_MIN_REWARD_RISK_FLOOR],["maxStrategyLossShare",1]] as const;
export const ruleExecutionConfigHash=(c:QuantConfig)=>ruleHash([...fields.map(k=>[k,c[k]]),
  ...tighteningFields.filter(([k,neutral])=>(c[k]??neutral)!==neutral).map(([k])=>[k,c[k]])]);
export const initRuleExecution=initRuleRegistry;
function compatible(c:QuantConfig,v:QuantRuleVersion){
  if(c.timeframe!=="15m"||v.timeframe!=="15m")throw Error("quant_period_retired");
  assertQuantEnvironment("testnet");
  if(c.mode!=="multi"||c.execution!=="testnet"||c.selection!=="rules"||scannerUsesMainnet())
    throw new Error("版本执行验证要求多策略、测试网、规则自适应及执行交易所行情；请先保存对应配置");
  if(v.protocol!==2||!c.strategies.includes(v.proposal.strategy)||ruleExecutionConfigHash(c)!==ruleExecutionConfigHash(v.config)||
    ruleHash(freezeQuantExitRisk({maxHoldingHours:4}))!==ruleHash(v.exitRisk))
    throw new Error("当前周期、方向、杠杆、预算、成本或退出风控与固定版本不一致，暂停版本新开仓");
}
export async function startRuleExecutionTrial(versionId:string,shadowRunId:string,verify=verifyRuleShadow){
  await initRuleExecution();const version=await loadRuleVersion(versionId),c=await loadQuantConfig();compatible(c,version);
  if(await ruleExecutionSlot(version.symbol,c))throw new Error("该币种已有执行验证，请先显式回退后再启用其他试验");
  const proof=(await verify(shadowRunId)).verification;
  if(proof.protocol!==RULE_SHADOW_VERIFICATION_PROTOCOL||proof.fundingAudit?.passed!==true||proof.quantityAudit?.passed!==true||!proof.verified||!proof.eligibleForExecutionValidation||proof.versionId!==versionId||proof.runId!==shadowRunId||proof.source!==shadowMarketIdentity())
    throw new Error("必须选择同一规则版本、同一行情来源且逐笔复核通过的影子试验");
  const current=await loadQuantConfig();compatible(current,version);
  const environment=await bindQuantEnvironment(db,"testnet"),id=randomUUID(),now=Date.now();
  invalidateRuleExecution();
  await db.batch([
    {sql:"INSERT INTO quant_rule_execution_trials VALUES(?,?,?,?,?,'active',0,?,?,?,NULL)",args:[id,versionId,shadowRunId,environment.id,version.symbol,ruleExecutionConfigHash(current),JSON.stringify(proof),now]},
    {sql:"INSERT INTO quant_rule_audit VALUES(?,?,'execution_trial_started',?,?)",args:[randomUUID(),versionId,JSON.stringify({trialId:id,environment:environment.id,shadowRunId}),now]},
  ],"write");
  return {id,status:"active"};
}
async function changeTrial(id:string,rollback:boolean){
  await initRuleExecution();const row=(await db.execute({sql:"SELECT * FROM quant_rule_execution_trials WHERE id=?",args:[id]})).rows[0];
  if(!row||row.environment!==quantEnvironment().id||row.status==="rolled_back"||(!rollback&&row.status!=="active"))throw new Error("执行验证不存在、环境不匹配或状态已变化");
  invalidateRuleExecution();const status=rollback?"rolled_back":"stopped",now=Date.now();
  const tx=await db.transaction("write");
  try{
    const changed=await tx.execute({sql:"UPDATE quant_rule_execution_trials SET status=?,revision=revision+1,stopped_at=? WHERE id=? AND revision=?",args:[status,now,id,row.revision]});
    if(changed.rowsAffected!==1)throw new Error("执行验证状态已变化，请刷新后重试");
    await tx.execute({sql:"INSERT INTO quant_rule_audit VALUES(?,?,?, ?,?)",args:[randomUUID(),row.version_id,rollback?"execution_trial_rolled_back":"execution_trial_stopped",JSON.stringify({trialId:id,revision:Number(row.revision)+1,existingPositions:"unchanged"}),now]});
    await tx.commit();
  }finally{tx.close();}
  return {id,status};
}
export const stopRuleExecutionTrial=(id:string)=>changeTrial(id,false);
export const rollbackRuleExecutionTrial=(id:string)=>changeTrial(id,true);
export async function listRuleExecutionTrials(){
  await initRuleExecution();
  const rows=(await db.execute({sql:`SELECT t.id,version_id AS versionId,shadow_run_id,proof_json,symbol,status,revision,started_at AS startedAt,stopped_at AS stoppedAt,
    (SELECT payload FROM quant_rule_execution_reports r WHERE r.trial_id=t.id ORDER BY created_at DESC,rowid DESC LIMIT 1) AS report_json
    FROM quant_rule_execution_trials t WHERE environment=? ORDER BY (status IN ('active','stopped')) DESC,started_at DESC LIMIT 100`,args:[quantEnvironment().id]})).rows;
  return rows.map(({report_json,proof_json,shadow_run_id,...row})=>{
    let costVerificationRequired=false;
    try{requireCurrentCostProof({proof_json,shadow_run_id,version_id:row.versionId});}catch{costVerificationRequired=true;}
    return {...row,costVerificationRequired,report:report_json?JSON.parse(String(report_json)):null};
  });
}
export async function ruleExecutionSlot(symbol:string,c:QuantConfig){
  if(c.execution!=="testnet")return;
  await initRuleExecution();
  return (await db.execute({sql:"SELECT * FROM quant_rule_execution_trials WHERE environment=? AND symbol=? AND status IN ('active','stopped')",args:[quantEnvironment().id,symbol]})).rows[0];
}
function requireCurrentCostProof(slot:Record<string,unknown>){
  const proof=JSON.parse(String(slot.proof_json));
  if(proof?.protocol!==RULE_SHADOW_VERIFICATION_PROTOCOL||proof.fundingAudit?.passed!==true||proof.quantityAudit?.passed!==true||proof.verified!==true||
    proof.eligibleForExecutionValidation!==true||proof.versionId!==slot.version_id||proof.runId!==slot.shadow_run_id||proof.source!==shadowMarketIdentity())
    throw new Error("执行验证缺少当前资金费及数量约束复核凭据；请回退并重新复核后启用，已有仓位继续按原规则退出");
}
export async function evaluateRuleExecution(slot:NonNullable<Awaited<ReturnType<typeof ruleExecutionSlot>>>,c:QuantConfig,raw:any[],hourly:any[],now:number){
  if(slot.status!=="active")throw new Error("版本已暂停新开仓；须显式回退后才恢复标准规则");
  requireCurrentCostProof(slot);
  const version=await loadRuleVersion(String(slot.version_id));compatible(c,version);
  if(slot.config_hash!==ruleExecutionConfigHash(c))throw new Error("执行验证配置指纹不一致");
  const result=evaluateResearchStrategies(version.symbol,raw,hourly,{...c,strategies:[version.proposal.strategy]},now,version.proposal.rules);
  const ruleVersion:RuleExecutionRef={trialId:String(slot.id),versionId:String(slot.version_id),revision:Number(slot.revision)};
  return {...result,signals:result.signals.map(s=>({...s,ruleProfile:"registered" as const,ruleVersion}))};
}
/** Internal execution capability only: the tool/HTTP/AI input cannot supply this context. */
export async function assertRuleExecutionSignal(signal:QuantSignal,config:QuantConfig){
  const slot=await ruleExecutionSlot(signal.symbol,config),ref=signal.ruleVersion;
  if(!ref&&signal.ruleProfile!=="registered"){
    if(slot)throw new Error("该币种已分配给固定版本，禁止标准信号绕过版本状态");
    return;
  }
  if(!ref||signal.ruleProfile!=="registered"||!slot||slot.status!=="active"||slot.id!==ref.trialId||slot.version_id!==ref.versionId||Number(slot.revision)!==ref.revision)
    throw new Error("规则版本执行授权已暂停、回退或不匹配");
  requireCurrentCostProof(slot);
  const version=await loadRuleVersion(ref.versionId),current=await loadQuantConfig();compatible(current,version);
  if(config.mode!=="multi"||config.execution!=="testnet"||config.selection!=="rules"||!config.strategies.includes(version.proposal.strategy))throw new Error("实际执行选择方式与固定版本不一致");
  if(slot.config_hash!==ruleExecutionConfigHash(current)||signal.strategy!==version.proposal.strategy||signal.symbol!==version.symbol)
    throw new Error("规则版本或运行配置发生变化");
  for(const field of fields){
    if(field==="marginUsdt"||field==="maxTradeLossUsdt"){
      if(!(Number.isFinite(config[field])&&config[field]>0&&config[field]<=current[field]))throw new Error("实际执行预算超过固定版本");
    }else if(config[field]!==current[field])throw new Error("实际执行上下文与固定版本不一致");
  }
}
