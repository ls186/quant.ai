import {createHash} from 'node:crypto';
import type {Client} from '@libsql/client';
import {assertQuantEnvironment} from '../quant/environment';
import {matchesPositionExitBasis,type PositionExitBasis} from '../quant/exitContext';
import {assertPositionCycleOwner} from '../scanner/utils/positionCycleOwnership';
import {validateStructureExitPlan,structureExitPlanHash} from '../quant/structureExitPlan';
import {ensurePositionExitReviewTable,evaluateStructureExitReview,getPositionExitReviewConfig,
  type PositionExitReviewDecision,type PositionExitReviewRequest} from './positionExitReviewService';

const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export interface StructureReviewResult {reviewId?:number;status:PositionExitReviewDecision['status']|'pending'|'disabled';
  executable:boolean;observationOnly:boolean;alertRequired:boolean;duplicate:boolean;decision?:PositionExitReviewDecision}

/** Persist a single read-only review per trigger. This function cannot authorize an order. */
export async function reviewStructureExitObservation(db:Client,eventId:string):Promise<StructureReviewResult> {
  return reviewStructureExit(db,eventId,false);
}
export async function reviewStructureExitForExecution(db:Client,eventId:string):Promise<StructureReviewResult> {
  return reviewStructureExit(db,eventId,true);
}
async function reviewStructureExit(db:Client,eventId:string,execution:boolean):Promise<StructureReviewResult> {
  const base={executable:false,observationOnly:!execution};
  const config=await getPositionExitReviewConfig();
  if(!config.enabled) return {...base,status:'disabled',alertRequired:execution,duplicate:false};
  const event=(await db.execute({sql:"SELECT * FROM quant_events WHERE id=? AND strategy='structure_exit_observer' AND status='triggered'",args:[eventId]})).rows[0];
  if(!event) throw new Error('结构复核缺少持久化触发记录');
  const evidence=JSON.parse(String(event.payload));
  if(execution) assertQuantEnvironment('testnet',evidence.environment);
  const plan=validateStructureExitPlan(evidence.plan,evidence.plan?.side);
  const rule=plan.rules.find(row=>row.id===evidence.ruleId);
  if(!rule || rule.action.kind!=='review' || evidence.executed!==false || evidence.status!=='triggered' ||
    plan.mode!==(execution?'execute':'observe') || evidence.mode!==plan.mode ||
    structureExitPlanHash(plan)!==evidence.planHash || !Number.isSafeInteger(evidence.closedAt) || !Number.isSafeInteger(evidence.observedAt) ||
    evidence.closedAt<=0 || evidence.closedAt>evidence.observedAt || evidence.observedAt>Date.now())
    throw new Error('结构复核触发协议无效');
  const observationKey=JSON.stringify([evidence.environment,evidence.positionUid,evidence.planHash,rule.id]);
  const triggerKey=JSON.stringify([evidence.environment,evidence.positionUid,evidence.planHash,rule.id,evidence.closedAt]);
  if(evidence.triggerKey!==triggerKey || eventId!==`structure-observe:${hash([evidence.symbol,evidence.candidateId,observationKey])}:${evidence.closedAt}` ||
    event.symbol!==evidence.symbol || Number(event.bar_close)!==evidence.closedAt) throw new Error('结构复核触发身份不一致');
  const position=(await db.execute({sql:'SELECT * FROM positions WHERE position_uid=? AND ABS(CAST(quantity AS REAL))>0',args:[evidence.positionUid]})).rows[0];
  const owners=(await db.execute({sql:'SELECT * FROM position_cycle_candidates WHERE linked_position_uid=?',args:[evidence.positionUid]})).rows;
  if(!position || owners.length!==1 || owners[0].id!==evidence.candidateId) throw new Error('结构复核仓位已结束或归属改变');
  const owner=owners[0],environment=assertPositionCycleOwner(owner,position),context=JSON.parse(String(owner.execution_context));
  if(environment.id!==evidence.environment || context.phase!=='filled' || context.positionUid!==position.position_uid ||
    String(context.orderId)!==String(position.entry_order_id) || structureExitPlanHash(context.openPlan.structureExit)!==evidence.planHash)
    throw new Error('结构复核冻结计划或入场身份改变');
  if(!config.profiles.includes(String(position.risk_profile))) return {...base,status:'disabled',alertRequired:execution,duplicate:false};
  const deadlineAt=evidence.observedAt+rule.action.timeoutMs;
  const proposed=rule.action.maxPercentage??100,actionKind=proposed===100?'close':'reduce';
  const request:PositionExitReviewRequest={symbol:String(position.symbol),side:position.side as 'long'|'short',positionUid:String(position.position_uid),
    riskProfile:String(position.risk_profile),timeHorizon:String(position.time_horizon||position.risk_profile),actionKind,source:'structure_exit',
    reasonCode:execution?'structure_review_execution':'structure_review_only',proposedPercentage:proposed,
    currentPrice:Number(position.current_price)||undefined,entryPrice:Number(position.entry_price)||undefined,
    metadata:{triggerKey,eventId,environment:environment.id,planHash:evidence.planHash,candidateId:evidence.candidateId,
      observationOnly:!execution,deadlineAt,quantity:Number(position.quantity),entryOrderId:String(position.entry_order_id),
      positionBasis:{positionUid:String(position.position_uid),side:position.side,quantity:Number(position.quantity),entryPrice:Number(position.entry_price),
        leverage:Number(position.leverage),partialClosePercentage:Number(position.partial_close_percentage||0)},evidence}};
  await ensurePositionExitReviewTable(db);
  const key=`structure:${hash(eventId)}`;
  const reserved=await db.execute({sql:`INSERT INTO position_exit_reviews(review_key,symbol,side,position_uid,risk_profile,time_horizon,
    action_kind,source,reason_code,proposed_percentage,status,reason,request_json,created_at)
    VALUES(?,?,?,?,?,?,?,'structure_exit',?,?,'pending','结构复核待完成',?,?) ON CONFLICT DO NOTHING`,
    args:[key,request.symbol,request.side,request.positionUid!,request.riskProfile,request.timeHorizon!,actionKind,request.reasonCode,proposed,JSON.stringify(request),new Date().toISOString()]});
  const read=async()=> (await db.execute({sql:'SELECT * FROM position_exit_reviews WHERE review_key=? AND source=\'structure_exit\'',args:[key]})).rows[0];
  let stored=await read();
  if(!stored) throw new Error('结构复核预约记录缺失');
  let decision:PositionExitReviewDecision|undefined;
  if(stored.status==='pending' && Date.now()>=deadlineAt) decision={status:'timeout',finalActionKind:'close',finalPercentage:0,reason:'结构复核截止时间已过；需要告警，不构成持有结论'};
  else if(reserved.rowsAffected===1) {
    decision=await evaluateStructureExitReview(request,Math.min(config.timeoutMs,deadlineAt-Date.now()));
    if(Date.now()>=deadlineAt && decision.status!=='timeout') decision={...decision,status:'timeout',finalActionKind:'close',finalPercentage:0,reason:'结构复核结果晚于冻结截止时间；需要告警'};
    if(decision.status==='approved'||decision.status==='modified') {
      const current=(await db.execute({sql:'SELECT * FROM positions WHERE position_uid=?',args:[evidence.positionUid]})).rows;
      const currentOwners=(await db.execute({sql:'SELECT * FROM position_cycle_candidates WHERE linked_position_uid=?',args:[evidence.positionUid]})).rows;
      try {
        if(current.length!==1 || currentOwners.length!==1 || current[0].quantity!==position.quantity ||
          current[0].entry_order_id!==position.entry_order_id || currentOwners[0].execution_context!==owner.execution_context ||
          currentOwners[0].id!==owner.id) throw new Error('仓位或冻结计划已变化');
        assertPositionCycleOwner(currentOwners[0],current[0]);
        if(execution && !matchesPositionExitBasis(request.metadata!.positionBasis as PositionExitBasis,current[0]))
          throw new Error('复核期间仓位风险基础改变');
      } catch {decision={...decision,status:'error',finalActionKind:'close',finalPercentage:0,reason:'结构复核期间仓位或归属改变，结果失效；需要重新观察'};}
    }
  }
  if(decision) {
    await db.execute({sql:`UPDATE position_exit_reviews SET status=?,final_action_kind=?,final_percentage=?,reason=?,confidence=?,
      defer_minutes=?,response_json=? WHERE id=? AND status='pending'`,args:[decision.status,decision.finalActionKind,decision.finalPercentage,
      decision.reason,decision.confidence??null,decision.deferMinutes??null,JSON.stringify({...decision,observationOnly:!execution,
        executable:execution&&(decision.status==='approved'||decision.status==='modified')}),stored.id]});
    stored=await read();
  }
  const status=String(stored.status) as StructureReviewResult['status'];
  const response=JSON.parse(String(stored.response_json));
  const eligible=execution && (status==='approved'||status==='modified');
  const expired=eligible&&Date.now()>=deadlineAt;
  return {...base,executable:eligible&&!expired,reviewId:Number(stored.id),status,alertRequired:status==='timeout'||status==='error'||expired,duplicate:reserved.rowsAffected===0,
    ...(status!=='pending'?{decision:{...response,reviewId:Number(stored.id)}}:{})};
}
