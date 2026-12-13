import {createHash} from 'node:crypto';
import type {Client} from '@libsql/client';
import {initQuantStorage} from './storage';
import {assertQuantEnvironment} from './environment';
import {findPositionCycleOwner} from '../scanner/utils/positionCycleOwnership';
import {structureExitPlanHash,validateStructureExitPlan,type StructureExitPlan} from './structureExitPlan';
import {floorCloseQuantity,subtractOrderQuantity,type readContractQuantityRules} from '../utils/orderUtils';
import {pendingQuantOrders} from './orderJournal';
import {tradeExitContext,type TradeExitContext} from './exitContext';
import {readStructureReviewAuthorization} from './structureReviewAuthorization';

export interface PositionReductionRequest {
  action_key:string;position_uid:string;environment:string;symbol:string;side:string;entry_order_id:string;
  quantity:number;target_remaining:number;context_json:string;created_at:string;
}
export function reductionActionKey(environment:string,uid:string,plan:StructureExitPlan,ruleId:string) {
  return createHash('sha256').update(JSON.stringify([environment,uid,structureExitPlanHash(plan),ruleId])).digest('hex');
}

/** Called under the shared symbol lock. One rule has one target, irrespective of repeated bars. */
export async function requestPositionReduction(db:Client,position:Record<string,any>,plan:StructureExitPlan,ruleId:string,
  rules:ReturnType<typeof readContractQuantityRules>|undefined,context:TradeExitContext) {
  const owner=await findPositionCycleOwner(db,position);
  if(!owner) throw new Error('结构减仓缺少候选归属');
  assertQuantEnvironment('testnet',owner.environment.id);
  const validated=validateStructureExitPlan(plan,position.side),rule=validated.rules.find(row=>row.id===ruleId);
  if(validated.version!==2 || validated.mode!=='execute' || !rule || !['reduce','review'].includes(rule.action.kind)) throw new Error('结构减仓授权协议无效');
  const actionKey=reductionActionKey(owner.environment.id,position.position_uid,validated,ruleId);
  const existing=(await db.execute({sql:'SELECT * FROM quant_reduction_requests WHERE action_key=?',args:[actionKey]})).rows[0];
  if(existing) return existing as unknown as PositionReductionRequest;
  if(!rules || !Object.values(rules).every(n=>Number.isFinite(n)&&n>0) || rules.min>rules.max) throw new Error('结构减仓缺少有效数量规则');
  const approval=rule.action.kind==='review' ? await readStructureReviewAuthorization(db,Number(context.metadata?.structureReviewId),
    String(context.metadata?.eventId),position,validated,ruleId) : undefined;
  const percentage=rule.action.kind==='reduce'?rule.action.percentage:approval?.percentage;
  if(!percentage || percentage>=100 || approval?.kind==='close') throw new Error('结构复核未授权部分减仓');
  const quantity=Number(position.quantity),close=floorCloseQuantity(quantity,rules.step,percentage);
  const target=subtractOrderQuantity(quantity,close);
  if(close<rules.min || target<rules.min || close<=0 || target<=0) throw new Error('结构减仓比例不能形成合法减仓及剩余数量');
  const originalContext=JSON.parse(String(owner.candidate.execution_context));
  if(structureExitPlanHash(originalContext.openPlan?.structureExit)!==structureExitPlanHash(validated)) throw new Error('结构减仓冻结计划不一致');
  const frozen={...context,plan:validated,ruleId,candidateId:owner.candidate.id,entryPrice:Number(position.entry_price),
    leverage:Number(position.leverage),quantityRules:rules,...(approval?{reviewAuthorization:approval}:{})};
  await db.execute({sql:`INSERT INTO quant_reduction_requests(action_key,position_uid,environment,symbol,side,entry_order_id,
    quantity,target_remaining,context_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,args:[actionKey,position.position_uid,owner.environment.id,
    position.symbol,position.side,String(position.entry_order_id),quantity,target,JSON.stringify(frozen),new Date().toISOString()]});
  return (await db.execute({sql:'SELECT * FROM quant_reduction_requests WHERE action_key=?',args:[actionKey]})).rows[0] as unknown as PositionReductionRequest;
}

/** Terminal evidence prevents a completed rule from becoming active again after later position additions. */
export async function pendingPositionReductions(db:Client):Promise<PositionReductionRequest[]> {
  await initQuantStorage(db);
  if(!(await db.execute('SELECT 1 FROM quant_reduction_requests LIMIT 1')).rows.length) return [];
  await db.execute(`INSERT INTO quant_reduction_completions(action_key,remaining,completed_at)
    SELECT r.action_key,COALESCE(p.quantity,0),strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM quant_reduction_requests r
    LEFT JOIN positions p ON p.position_uid=r.position_uid
    JOIN position_cycle_candidates c ON c.id=json_extract(r.context_json,'$.candidateId') AND c.linked_position_uid=r.position_uid
    WHERE json_extract(c.execution_environment,'$.id')=r.environment AND c.symbol=r.symbol AND c.side=r.side
      AND json_extract(c.execution_context,'$.orderId')=r.entry_order_id
      AND ((p.position_uid IS NULL AND c.status='closed_feedback') OR
      (p.entry_order_id=r.entry_order_id AND p.symbol=r.symbol AND p.side=r.side AND CAST(p.quantity AS REAL)-r.target_remaining <=
      min(json_extract(r.context_json,'$.quantityRules.step')/4,
        2.220446049250313e-16*max(r.quantity,CAST(p.quantity AS REAL))*4)))
      AND NOT EXISTS(SELECT 1 FROM quant_reduction_completions c WHERE c.action_key=r.action_key)`);
  return (await db.execute(`SELECT r.* FROM quant_reduction_requests r
    JOIN positions p ON p.position_uid=r.position_uid WHERE CAST(p.quantity AS REAL)>r.target_remaining
    AND NOT EXISTS(SELECT 1 FROM quant_reduction_completions c WHERE c.action_key=r.action_key)
    ORDER BY r.created_at,r.action_key`)).rows as unknown as PositionReductionRequest[];
}

/** The existing close tool calls this while holding its symbol lock, before any order or full-exit request. */
export async function authorizedReductionQuantity(db:Client,actionKey:string,position:Record<string,any>|undefined):Promise<number> {
  const request=(await db.execute({sql:'SELECT * FROM quant_reduction_requests WHERE action_key=?',args:[actionKey]})).rows[0] as unknown as PositionReductionRequest|undefined;
  if(!request || !position || (await db.execute({sql:'SELECT 1 FROM quant_reduction_completions WHERE action_key=?',args:[actionKey]})).rows.length)
    throw new Error('结构减仓授权缺失或已完成');
  assertQuantEnvironment('testnet',request.environment);
  const quantity=Number(position.quantity),context=JSON.parse(request.context_json);
  if(position.position_uid!==request.position_uid || position.symbol!==request.symbol || position.side!==request.side ||
    String(position.entry_order_id)!==request.entry_order_id || !Number.isFinite(quantity) || quantity<=request.target_remaining || quantity>request.quantity ||
    Number(position.entry_price)!==context.entryPrice || Number(position.leverage)!==context.leverage)
    throw new Error('结构减仓期间仓位身份或数量已变化');
  const owner=await findPositionCycleOwner(db,position,String(context.candidateId));
  const frozen=owner && JSON.parse(String(owner.candidate.execution_context));
  if(owner?.environment.id!==request.environment || frozen?.phase!=='filled' || frozen.positionUid!==request.position_uid ||
    String(frozen.orderId)!==request.entry_order_id || structureExitPlanHash(frozen.openPlan?.structureExit)!==structureExitPlanHash(context.plan) ||
    reductionActionKey(request.environment,request.position_uid,context.plan,context.ruleId)!==actionKey)
    throw new Error('结构减仓冻结归属不一致');
  return subtractOrderQuantity(quantity,request.target_remaining);
}

const running=new WeakMap<Client,Promise<Array<{actionKey:string;success:boolean;reason?:string}>>>();
/** Reduction producer only invokes the shared close tool; it never sends exchange requests itself. */
export function continuePositionReductions(db:Client) {
  const existing=running.get(db);if(existing) return existing;
  const work=(async()=>{
    const results:Array<{actionKey:string;success:boolean;reason?:string}>=[];
    for(const request of await pendingPositionReductions(db)) {
      try {
        if((await db.execute({sql:'SELECT 1 FROM quant_exit_requests WHERE position_uid=?',args:[request.position_uid]})).rows.length) continue;
        if((await pendingQuantOrders(db,request.symbol)).length) {results.push({actionKey:request.action_key,success:false,reason:'quant_order_pending'});continue;}
        const position=(await db.execute({sql:'SELECT * FROM positions WHERE position_uid=?',args:[request.position_uid]})).rows[0];
        const limit=await authorizedReductionQuantity(db,request.action_key,position);
        const context=JSON.parse(request.context_json),quantity=Number(position.quantity);
        const {closePositionTool}=await import('../tools/trading/tradeExecution');
        const result:any=await tradeExitContext.run({source:context.source,reason:context.reason,metadata:context.metadata,
          reductionRequestId:request.action_key,positionBasis:{positionUid:request.position_uid,side:request.side as 'long'|'short',quantity,
            entryPrice:Number(position.entry_price),leverage:Number(position.leverage),partialClosePercentage:Number(position.partial_close_percentage||0)}},
          ()=>closePositionTool.execute!({positionUid:request.position_uid,percentage:Math.min(99.99999999999999,limit/quantity*100),force:true}));
        results.push({actionKey:request.action_key,success:result?.success===true,...(result?.success?{}:{reason:result?.reasonCode||result?.message||'reduction_failed'})});
      } catch(error) {results.push({actionKey:request.action_key,success:false,reason:String(error)});}
    }
    await pendingPositionReductions(db);
    return results;
  })().finally(()=>running.delete(db));
  running.set(db,work);return work;
}
