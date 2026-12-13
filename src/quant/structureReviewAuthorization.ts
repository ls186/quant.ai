import {createHash} from 'node:crypto';
import type {Client} from '@libsql/client';
import {assertQuantEnvironment} from './environment';
import {matchesPositionExitBasis} from './exitContext';
import {structureExitPlanHash,validateStructureExitPlan,type StructureExitPlan} from './structureExitPlan';

/** Re-read the persisted result under the action lock; a caller's boolean is never execution evidence. */
export async function readStructureReviewAuthorization(db:Client,reviewId:number,eventId:string,position:Record<string,any>,plan:StructureExitPlan,ruleId:string,now=Date.now()) {
  const validated=validateStructureExitPlan(plan,position.side),rule=validated.rules.find(item=>item.id===ruleId);
  if(validated.version!==2 || validated.mode!=='execute' || rule?.action.kind!=='review' || !rule.action.maxPercentage)
    throw new Error('结构复核不具有冻结执行范围');
  const row=(await db.execute({sql:"SELECT * FROM position_exit_reviews WHERE id=? AND source='structure_exit'",args:[reviewId]})).rows[0];
  if(!row || !['approved','modified'].includes(String(row.status))) throw new Error('结构复核没有已批准结论');
  const request=JSON.parse(String(row.request_json)),response=JSON.parse(String(row.response_json)),meta=request.metadata;
  const key=`structure:${createHash('sha256').update(JSON.stringify(eventId)).digest('hex')}`;
  if(row.review_key!==key || request.source!=='structure_exit' || request.reasonCode!=='structure_review_execution' ||
    meta?.observationOnly!==false || response.observationOnly!==false || response.executable!==true ||
    meta.eventId!==eventId || meta.planHash!==structureExitPlanHash(validated) || meta.evidence?.ruleId!==ruleId ||
    meta.entryOrderId!==String(position.entry_order_id) || request.positionUid!==position.position_uid ||
    request.symbol!==position.symbol || request.side!==position.side || !meta.positionBasis || !matchesPositionExitBasis(meta.positionBasis,position))
    throw new Error('结构复核身份、仓位修订或执行范围不一致');
  assertQuantEnvironment('testnet',meta.environment);
  // The database read may itself wait for a writer; time sampled before it cannot extend approval validity.
  if(!Number.isSafeInteger(meta.deadlineAt) || !Number.isSafeInteger(now) || Math.max(now,Date.now())>=meta.deadlineAt)
    throw new Error('结构复核执行授权已过期');
  const percentage=Number(row.final_percentage),kind=String(row.final_action_kind);
  if(response.status!==row.status || response.finalActionKind!==kind || response.finalPercentage!==percentage ||
    !Number.isFinite(percentage) || percentage<=0 || percentage>rule.action.maxPercentage ||
    !['close','partial_close','reduce'].includes(kind) || (kind==='close' && percentage!==100) ||
    (kind!=='close' && percentage>=100)) throw new Error('结构复核动作或比例无效');
  return {percentage,kind,reviewId,eventId,deadlineAt:meta.deadlineAt as number};
}
