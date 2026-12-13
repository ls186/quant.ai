import {createHash} from 'node:crypto';
import type {Client} from '@libsql/client';
import {assertQuantEnvironment} from '../quant/environment';
import {requestPositionExit} from '../quant/exitRequests';
import {initQuantStorage} from '../quant/storage';
import {validateStructureExitPlan,structureExitPlanHash} from '../quant/structureExitPlan';
import {assertPositionCycleOwner} from '../scanner/utils/positionCycleOwnership';
import {tryAcquireTradeExecution} from '../utils/tradeExecutionLock';
import {reductionActionKey,requestPositionReduction} from '../quant/reductionRequests';
import type {readContractQuantityRules} from '../utils/orderUtils';
import {reviewStructureExitForExecution} from './structureExitReview';
import {readStructureReviewAuthorization} from '../quant/structureReviewAuthorization';

/** Create durable authorization only. All orders remain owned by continuePositionExits / closePositionTool. */
export async function enqueueStructureExit(db:Client,eventId:string,now=Date.now(),
  getQuantityRules?:(symbol:string)=>Promise<ReturnType<typeof readContractQuantityRules>>) {
  const event=(await db.execute({sql:"SELECT * FROM quant_events WHERE id=? AND strategy='structure_exit_observer' AND status='triggered'",args:[eventId]})).rows[0];
  if(!event) throw new Error('结构退出缺少持久化触发证据');
  const evidence=JSON.parse(String(event.payload));
  const plan=validateStructureExitPlan(evidence.plan,evidence.plan?.side),planHash=structureExitPlanHash(plan);
  const rule=plan.rules.find(row=>row.id===evidence.ruleId);
  if(plan.version!==2 || plan.mode!=='execute' || evidence.mode!=='execute' || evidence.executed!==false ||
    !rule || planHash!==evidence.planHash || evidence.status!=='triggered')
    throw new Error('结构触发不是有效的退出执行协议');
  if(!Number.isSafeInteger(now) || !Number.isSafeInteger(evidence.observedAt) || !Number.isSafeInteger(evidence.closedAt) ||
    evidence.closedAt<=0 || evidence.observedAt<evidence.closedAt || evidence.observedAt>now)
    throw new Error('结构退出触发时间无效');
  const key=JSON.stringify([evidence.environment,evidence.positionUid,planHash,rule.id]);
  const scope=createHash('sha256').update(JSON.stringify([evidence.symbol,evidence.candidateId,key])).digest('hex');
  if(eventId!==`structure-observe:${scope}:${evidence.closedAt}` || event.symbol!==evidence.symbol || Number(event.bar_close)!==evidence.closedAt ||
    evidence.triggerKey!==JSON.stringify([evidence.environment,evidence.positionUid,planHash,rule.id,evidence.closedAt]))
    throw new Error('结构退出触发身份不一致');
  // An existing execution plan remains managed even when admission for NEW plans is switched off.
  assertQuantEnvironment('testnet',evidence.environment);
  // Initialization must not occupy the symbol lock ahead of an urgent protective close.
  await initQuantStorage(db);
  const actionKey=reductionActionKey(evidence.environment,evidence.positionUid,plan,rule.id);
  const priorReduction=rule.action.kind!=='close' ? (await db.execute({sql:'SELECT * FROM quant_reduction_requests WHERE action_key=?',args:[actionKey]})).rows[0] : undefined;
  const priorFull=(await db.execute({sql:'SELECT * FROM quant_exit_requests WHERE position_uid=?',args:[evidence.positionUid]})).rows[0];
  let chosenAction=rule.action.kind,reviewId:number|undefined;
  if(rule.action.kind==='review') {
    if(priorFull) chosenAction='close';
    else if(priorReduction) chosenAction='reduce';
    else {
      const review=await reviewStructureExitForExecution(db,eventId);
      if(!review.executable || !review.reviewId || !review.decision)
        return {queued:false,reason:`structure_review_${review.alertRequired?'attention_':''}${review.status}`};
      reviewId=review.reviewId;
      chosenAction=review.decision.finalActionKind==='close'?'close':'reduce';
    }
  }
  const quantityRules=chosenAction==='reduce'&&!priorReduction&&!priorFull ? await getQuantityRules?.(String(event.symbol)) : undefined;
  if(chosenAction==='reduce'&&!priorReduction&&!priorFull&&!quantityRules) throw new Error('结构减仓缺少交易所数量规则');
  const release=tryAcquireTradeExecution(String(event.symbol),false);
  if(!release) return {queued:false,reason:'execution_busy'};
  try {
    const positions=(await db.execute({sql:'SELECT * FROM positions WHERE position_uid=? AND ABS(CAST(quantity AS REAL))>0',args:[evidence.positionUid]})).rows;
    if(!positions.length) return {queued:false,reason:'position_closed'};
    const owners=(await db.execute({sql:'SELECT * FROM position_cycle_candidates WHERE linked_position_uid=?',args:[evidence.positionUid]})).rows;
    if(positions.length!==1 || owners.length!==1 || owners[0].id!==evidence.candidateId) throw new Error('结构退出仓位归属不唯一');
    const position=positions[0],owner=owners[0],environment=assertPositionCycleOwner(owner,position),context=JSON.parse(String(owner.execution_context));
    if(environment.id!==evidence.environment || context.phase!=='filled' || context.positionUid!==position.position_uid ||
      String(context.orderId)!==String(position.entry_order_id) || structureExitPlanHash(context.openPlan?.structureExit)!==planHash)
      throw new Error('结构退出冻结入场身份已变化');
    const existing=(await db.execute({sql:'SELECT * FROM quant_exit_requests WHERE position_uid=?',args:[evidence.positionUid]})).rows[0];
    if(!existing && !priorReduction && Math.max(now,Date.now())-evidence.closedAt>rule.maxDataAgeMs) return {queued:false,reason:'structure_trigger_expired'};
    if(rule.action.kind==='review' && !existing && !priorReduction) {
      const approval=await readStructureReviewAuthorization(db,reviewId!,eventId,position,plan,rule.id);
      if((approval.kind==='close'?'close':'reduce')!==chosenAction) throw new Error('结构复核动作在排队期间改变');
    }
    if(chosenAction==='reduce') {
      if(existing) return {queued:true,reason:'full_exit_has_priority',positionUid:String(position.position_uid)};
      await requestPositionReduction(db,position,plan,rule.id,quantityRules,{source:'structure_exit',reason:'structure_reduction',metadata:{
        protocol:2,eventId,triggerKey:evidence.triggerKey,planHash,ruleId:rule.id,closedAt:evidence.closedAt,candidateId:evidence.candidateId,
        ...(reviewId?{structureReviewId:reviewId}:{})}});
      return {queued:true,reason:priorReduction?'reduction_already_requested':'structure_reduction_requested',positionUid:String(position.position_uid)};
    }
    const request=await requestPositionExit(db,position,{source:'structure_exit',reason:'structure_invalidated',metadata:{
      protocol:2,eventId,triggerKey:evidence.triggerKey,planHash,ruleId:rule.id,closedAt:evidence.closedAt,candidateId:evidence.candidateId,
      ...(reviewId?{structureReviewId:reviewId}:{})}});
    return {queued:true,reason:existing?'exit_already_requested':'structure_exit_requested',positionUid:request.position_uid};
  } finally {release();}
}

/** Compatibility for callers that were introduced with the full-exit-only phase. */
export const enqueueStructureFullExit=enqueueStructureExit;
