import { quantTimeframeMs } from "./timeframe";
import { advanceShadowProtocolArm,initialAccountShadowState } from "./ruleShadowProtocol";
import { createHash } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { quantDb as db } from "./storage";
import { initRuleRegistry, loadRuleVersion, ruleHash } from "./ruleRegistry";
import { recordShadowPrecision, recordShadowExitCoverage, type ShadowState } from "./ruleShadowEngine";
import { buildRuleShadowReport, RULE_SHADOW_POLICY } from "./ruleShadowReport";
import { closedRegimeCandles } from "../utils/closedRegimeCandles";
import { candleOpenTimeMs } from "../utils/candleTiming";
import { loadResearchFunding, validateResearchFunding, type ResearchFunding } from "./researchFunding";
import { auditShadowFunding, type ShadowEntryEvidence, type ShadowClosedEvidence } from "./ruleShadowFunding";

export const RULE_SHADOW_VERIFICATION_PROTOCOL=3;
const SEGMENTED_SHADOW_VERIFICATION_PROTOCOL=4;
const inflight=new Map<string,Promise<Awaited<ReturnType<typeof verify>>>>();
function requireEvidence(condition:unknown,message:string):asserts condition {
  if(!condition)throw new Error(`影子证据复核失败：${message}`);
}
/** Recompute on demand. A saved report, UI badge or prior proof cannot authorize execution. */
export function verifyRuleShadow(runId:string,loadFunding=loadResearchFunding){
  const existing=inflight.get(runId);if(existing)return existing;
  if(inflight.size)throw new Error("另一项影子证据正在复核，请稍后重试");
  const task=verify(runId,loadFunding).finally(()=>inflight.delete(runId));inflight.set(runId,task);return task;
}
async function verify(runId:string,loadFunding:(symbol:string,from:number,through:number)=>Promise<ResearchFunding>){
  await initRuleRegistry();
  const initial=(await db.execute({sql:"SELECT * FROM quant_rule_shadow_runs WHERE id=?",args:[runId]})).rows[0];
  requireEvidence(initial?.status==="completed","只能复核已结束的试验");
  const version=await loadRuleVersion(String(initial.version_id));
  // Completed rows and their inputs/trades are immutable. Page them without a
  // long read transaction, which could hold up time-sensitive execution writes.
  const run=initial;
  const finalState=JSON.parse(String(run.state_json)),storedReport=JSON.parse(String(run.report_json));
  requireEvidence([2,3,4,5].includes(finalState.protocol)&&storedReport?.protocol===finalState.protocol,"旧试验缺少可重放协议，请重新运行独立影子试验");
  const protocol=finalState.protocol as 2|3|4|5;
  const proofProtocol=protocol===5?5:protocol===4?SEGMENTED_SHADOW_VERIFICATION_PROTOCOL:RULE_SHADOW_VERIFICATION_PROTOCOL;
  const start=Number(run.started_at),end=Number(run.ended_at),revision=Number(run.revision);
  requireEvidence(Number.isSafeInteger(start)&&start>0&&Number.isSafeInteger(end)&&end>=start&&end<=Date.now(),"试验起止时间无效");
  requireEvidence(Number.isSafeInteger(revision)&&revision>=1&&revision<=3_000_000,"试验修订范围无效或超出复核容量");
  const audit=(await db.execute({sql:`SELECT * FROM quant_rule_audit WHERE version_id=? AND
    json_extract(CASE WHEN json_valid(payload) THEN payload ELSE '{}' END,'$.runId')=?`,args:[run.version_id,runId]})).rows;
  const started=audit.filter(r=>r.action==="shadow_started"),completed=audit.filter(r=>r.action==="shadow_completed"),stops=audit.filter(r=>r.action==="shadow_stop_requested"),errors=audit.filter(r=>r.action==="shadow_observation_failed");
  requireEvidence(started.length===1&&Number(started[0].created_at)===start&&completed.length===1&&Number(completed[0].created_at)===end&&stops.length<=1,"起止或停止审计不完整");
  requireEvidence(ruleHash(JSON.parse(String(completed[0].payload)).report)===ruleHash(storedReport),"报告与完成审计不一致");
  const startProof=JSON.parse(String(started[0].payload)),initialization=startProof.accountInitialization;
  if(protocol===5)requireEvidence(startProof.protocol===5&&initialization?.source===run.source&&initialization?.contract===`${version.symbol}_USDT`&&initialization?.startedAt===start,"账户初始配置审计缺失或身份不一致");
  else requireEvidence(startProof.protocol===undefined||startProof.protocol===protocol,"不能降级已审计的影子协议");
  const revisions=new Set<number>();
  for(const row of [...stops,...errors]){
    const r=JSON.parse(String(row.payload)).revision;
    requireEvidence(Number.isSafeInteger(r)&&r>0&&r<=revision&&!revisions.has(r),"错误/停止修订证据不一致");revisions.add(r);
  }
  const stopRevision=stops.length?Number(JSON.parse(String(stops[0].payload)).revision):undefined;
  const tradeRows=(await db.execute({sql:"SELECT * FROM quant_rule_shadow_trades WHERE run_id=? ORDER BY arm,entry_bar",args:[runId]})).rows;
  const trades=new Map(tradeRows.map(r=>[`${r.arm}:${r.entry_bar}`,r]));
  const totals={candidate:{trades:0,pnl:0},baseline:{trades:0,pnl:0}};
  const quantityLegs=new Map<string,NonNullable<ShadowClosedEvidence["quantityLegs"]>>();
  const entryEvidence:ShadowEntryEvidence[]=[],closedEvidence:ShadowClosedEvidence[]=[];
  const state:ShadowState=protocol===5?initialAccountShadowState(initialization):{protocol,candidate:{},baseline:{},errors:errors.length,gaps:0,...(protocol>=3?{precisionErrors:0}:{}),...(protocol>=4?{exitCoverage:{observations:0,missing:0,reviewSubstitutes:0}}:{})};
  if(protocol===5)state.errors=errors.length;
  const previous={raw:new Map<number,string>(),hourly:new Map<number,string>()};
  const digest=createHash("sha256");let cursor=0,lastTime=start,observations=0,lastStopping=false;
  while(true){
    const page=(await db.execute({sql:`SELECT t.*,i.payload AS input_json FROM quant_rule_shadow_ticks t
      LEFT JOIN quant_rule_shadow_inputs i ON i.hash=t.input_hash WHERE t.run_id=? AND t.sequence>? ORDER BY t.sequence LIMIT 128`,args:[runId,cursor]})).rows;
    if(!page.length)break;
    for(const tick of page){
      const sequence=Number(tick.sequence),now=Number(tick.observed_at),payload=JSON.parse(String(tick.payload)),series=JSON.parse(String(tick.input_json));
      requireEvidence((!lastStopping||(protocol>=4&&(state.candidate.position||state.baseline.position)))&&Number.isSafeInteger(sequence)&&sequence>cursor&&sequence<=revision&&!revisions.has(sequence),"观察序列缺失、重复或停止后仍有观察");
      requireEvidence(Number.isSafeInteger(now)&&(observations===0?now>=lastTime:now>lastTime)&&now<=end,"观察时间不是严格递增或超出试验区间");
      requireEvidence(payload.protocol===protocol&&typeof payload.stopping==="boolean"&&payload.source===run.source,"观察协议或行情来源不一致");
      requireEvidence(series&&ruleHash(series)===tick.input_hash,"行情输入缺失或哈希不一致");
      const normalized={raw:closedRegimeCandles(series.raw,quantTimeframeMs(version.timeframe),protocol>=4?(series.marketObservedAt??now):now),hourly:version.timeframe==="1m"?[]:closedRegimeCandles(series.hourly,3600000,protocol>=4?(series.marketObservedAt??now):now),...(protocol>=3?{instrument:series.instrument}:{}),...(protocol>=4?{exits:series.exits,...(series.priceEvidence?{priceEvidence:series.priceEvidence}:{}),...(series.marketObservedAt!==undefined?{marketObservedAt:series.marketObservedAt}:{})}:{}) ,...(protocol===5?{funding:series.funding??null}:{})};
      requireEvidence(ruleHash(normalized)===tick.input_hash,"保存行情不是完整已收盘输入");
      for(const key of ["raw","hourly"] as const){
        const current=new Map<number,string>();
        for(const row of normalized[key]){
          const time=candleOpenTimeMs(row)!,value=JSON.stringify([row.o,row.h,row.l,row.c,row.v].map(Number));
          requireEvidence(!previous[key].has(time)||previous[key].get(time)===value,"已收盘行情在后续观察中被修订");
          current.set(time,value);
        }
        previous[key]=current;
      }
      const q=payload.quote;
      requireEvidence(q&&[q.price,q.bid,q.ask].every(n=>typeof n==="number"&&Number.isFinite(n)&&n>0)&&q.ask>=q.bid&&
        [q.bidDepth,q.askDepth].every(n=>typeof n==="number"&&Number.isFinite(n)&&(protocol>=3?n>=0:n>0)),"报价或深度无效");
      const stopping=(stopRevision!==undefined&&sequence>stopRevision)||now-start>=RULE_SHADOW_POLICY.maximumDays*86400000;
      requireEvidence(payload.stopping===stopping,"停止状态与请求或最长试验期限不一致");
      if(now-lastTime>RULE_SHADOW_POLICY.maximumGapMs)state.gaps++;
      const input={...normalized,observedAt:now,source:payload.source,quote:q};
      recordShadowPrecision(state,version,input);
      const candidate=advanceShadowProtocolArm(state,"candidate",version,input,start,stopping,protocol);
      const baseline=advanceShadowProtocolArm(state,"baseline",version,input,start,stopping,protocol);
      recordShadowExitCoverage(state,[...candidate.events,...baseline.events]);
      for(const arm of ["candidate","baseline"] as const){
        const p=state[arm].position;
        if(p?.openedAt===now)entryEvidence.push({arm,signal:p.signal,entry:p.entry,quantity:p.quantity,openedAt:now,
          priorDailyLoss:Math.max(0,(state[arm].dayLoss||0)-p.entry*p.quantity*version.config.feeBpsPerSide/10000-
            (protocol===5?(state.accounts?.[arm].fundingPaid?.amount??0):0))});
      }
      requireEvidence(ruleHash(payload.events)===ruleHash([...candidate.events,...baseline.events])&&ruleHash(payload.trades)===ruleHash([...candidate.trades,...baseline.trades]),"信号、成交或费用不能由原始观察重现");
      if(protocol>=4)for(const e of [...candidate.events,...baseline.events])if(e.kind==="exit_observation"&&e.settlement) {
        const legs=quantityLegs.get(e.arm)??[];
        legs.push({at:now,quantity:e.settlement.quantity,lastHeldAt:e.before.lastObservedAt||e.event.openedAt});
        quantityLegs.set(e.arm,legs);
      }
      for(const t of [...candidate.trades,...baseline.trades]){
        const key=`${t.arm}:${t.entryBar}`,saved=trades.get(key);
        requireEvidence(saved&&Number(saved.entry_time)===t.entryTime&&Number(saved.exit_time)===t.exitTime&&Number(saved.pnl)===t.pnl&&ruleHash(JSON.parse(String(saved.payload)))===ruleHash(t),"成交账本与重放不一致");
        trades.delete(key);const total=totals[t.arm as keyof typeof totals];total.trades++;total.pnl+=t.pnl;
        closedEvidence.push({...t,lastHeldAt:lastTime,...(protocol>=4?{quantityLegs:quantityLegs.get(t.arm)}:{})});
        quantityLegs.delete(t.arm);
      }
      revisions.add(sequence);cursor=sequence;lastTime=now;lastStopping=stopping;observations++;
      digest.update(JSON.stringify([sequence,now,tick.input_hash,ruleHash(payload)]));
    }
    await yieldToEventLoop();
  }
  requireEvidence(revisions.size===revision&&trades.size===0,"修订或成交证据存在缺失/多余记录");
  requireEvidence(Number(run.last_tick||start)===lastTime&&!state.candidate.position&&!state.baseline.position,"最后观察或最终空仓状态不一致");
  if(!lastStopping){
    requireEvidence(stopRevision===revision,"空仓结束缺少最终停止请求");
    if(end-lastTime>RULE_SHADOW_POLICY.maximumGapMs)state.gaps++;
  }else requireEvidence(end===lastTime,"最终结算时间与观察不一致");
  requireEvidence(ruleHash(state)===ruleHash(finalState),"最终状态、错误或采样缺口不一致");
  const report=buildRuleShadowReport(version.protocol,start,end,state,observations,totals.candidate,totals.baseline);
  requireEvidence(ruleHash(report)===ruleHash(storedReport),"汇总报告不能由逐笔证据重现");
  const previousProof=(await db.execute({sql:"SELECT payload FROM quant_rule_shadow_verifications WHERE run_id=? AND protocol=?",args:[runId,proofProtocol]})).rows[0];
  const retained=previousProof?JSON.parse(String(previousProof.payload)):undefined;
  const fundingSnapshot=closedEvidence.length?validateResearchFunding(retained?retained.fundingSnapshot:await loadFunding(version.symbol,start,end),start,end):null;
  if(protocol===5&&fundingSnapshot)for(const arm of ["candidate","baseline"] as const) {
    const captured=state.accounts?.[arm].funding;
    if(captured)requireEvidence(ruleHash(fundingSnapshot.events.filter(e=>e.t<=captured.through))===ruleHash(captured.events),"最终资金费与运行期间保存的历史前缀不一致");
  }
  const fundingAudit=fundingSnapshot?auditShadowFunding(version,String(run.source),start,end,fundingSnapshot,entryEvidence,closedEvidence,protocol>=4?"segmented":"constant"):null;
  const quantityAudit={protocol:1,passed:protocol>=3&&observations>0&&state.precisionErrors===0,errors:state.precisionErrors??null,
    limitations:[protocol===5?"已重放保存的数量约束与部分成交腿；未验证真实撮合、交易所保证金档位及最低金额参考价偏离":"仅重放保存的市价数量约束；未验证部分成交、平仓拆单与最低金额参考价偏离"]};
  const eligible=protocol<4&&quantityAudit.passed&&report.conclusion==="needs_execution_validation"&&fundingAudit?.passed===true;
  const proof={protocol:proofProtocol,runId,versionId:String(run.version_id),source:String(run.source),revision,
    inputDigest:digest.digest("hex"),reportHash:ruleHash(report),observations,verified:true,
    ...(protocol>=4?{exitAudit:{protocol:1,replayed:true,coverage:state.exitCoverage,fundingQuantityTimelineVerified:fundingAudit?.quantityTimelineVerified===true,eligible:false}}:{}),
    ...(protocol===5?{accountAudit:{protocol:1,replayed:true,initialization,coverage:state.accountCoverage,
      final:state.accountSummary,halts:{candidate:state.accounts!.candidate.halt,baseline:state.accounts!.baseline.halt},eligible:false}}:{}),
    fundingSnapshot,fundingHash:fundingSnapshot?ruleHash(fundingSnapshot):null,fundingAudit,quantityAudit,
    eligibleForExecutionValidation:eligible,eligibleForExecution:false,
    reason:protocol===5?"已从启动审计重放两组账户、运行资金费及退出；完整仲裁、真实价格源与执行验收未完成，不可晋升":protocol===4?"事件、分段数量及资金费输入已重放；动态退出、实际价格源等验收仍未完成，不可晋升":eligible?"逐笔、数量约束及资金费复核通过，可进入测试网执行验证；尚未启用规则":"逐笔证据一致，但影子、数量约束或资金费成本条件未满足；不可晋升"};
  const tx=await db.transaction("write");
  try {
    const encoded=JSON.stringify(proof),saved=(await tx.execute({sql:"SELECT payload FROM quant_rule_shadow_verifications WHERE run_id=? AND protocol=?",args:[runId,proofProtocol]})).rows[0];
    requireEvidence(!saved||saved.payload===encoded,"相同试验及协议的复核凭据内容变化");
    if(!saved)await tx.execute({sql:"INSERT INTO quant_rule_shadow_verifications VALUES(?,?,?,?)",args:[runId,proofProtocol,encoded,Date.now()]});
    await tx.commit();
  }finally{tx.close();}
  return {verification:proof};
}
