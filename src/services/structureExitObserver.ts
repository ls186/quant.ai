import type {Client} from '@libsql/client';
import {assertPositionCycleOwner} from '../scanner/utils/positionCycleOwnership';
import {validateCycleOpenPlan} from '../scanner/utils/positionCycleOpenPlan';
import {isPositionAutoManagePaused} from '../quant/executionContext';
import {isExternalObserveOnlyPosition} from './externalPositionPolicy';
import {structureExitHistoryBars,validateStructureExitPlan} from '../quant/structureExitPlan';
import {persistStructureExitObservation} from '../quant/structureExitObservation';

type Timeframe='15m'|'1h'|'4h';
export interface StructureObservationDependencies {
  candles:(contract:string,timeframe:Timeframe,limit:number)=>Promise<unknown[]>;
  now?:()=>number;
  active?:()=>boolean;
  review?:(eventId:string)=>Promise<{alertRequired:boolean}>;
  enqueueExit?:(eventId:string)=>Promise<{queued:boolean;reason:string}>;
  observeEnabled?:boolean;
}

/** Independent observation pass. It has no trading methods and never joins the protective-action await chain. */
export async function runStructureExitObservations(db:Client,deps:StructureObservationDependencies) {
  const report={observed:0,skipped:0,unavailable:0,reviewAlerts:0,exitRequests:0,exitWaiting:[] as string[],errors:[] as {positionUid:string;reason:string}[]};
  const columns=await db.execute('PRAGMA table_info(position_cycle_candidates)');
  if(!columns.rows.some(row=>row.name==='execution_context')) return report;
  const positions=(await db.execute("SELECT * FROM positions WHERE ABS(CAST(quantity AS REAL))>0 AND risk_profile IN ('medium_term','long_term')")).rows;
  for(const position of positions) {
    if(deps.active && !deps.active()) break;
    const uid=String(position.position_uid||'');
    try {
      if(!uid || String(position.opened_strategy||'').startsWith('multi_quant:')) {report.skipped++;continue;}
      if(isExternalObserveOnlyPosition(position as any) || isPositionAutoManagePaused(position.intent_note)) {report.skipped++;continue;}
      const candidates=(await db.execute({sql:'SELECT * FROM position_cycle_candidates WHERE linked_position_uid=?',args:[uid]})).rows;
      if(!candidates.length) {report.skipped++;continue;}
      if(candidates.length!==1) throw new Error('结构观察候选归属不唯一');
      const candidate=candidates[0];
      const context=JSON.parse(String(candidate.execution_context||'null'));
      if(context?.openPlan?.structureExit===undefined) {report.skipped++;continue;}
      const environment=assertPositionCycleOwner(candidate,position);
      if(context.phase!=='filled' || context.positionUid!==uid || String(context.orderId)!==String(position.entry_order_id))
        throw new Error('结构观察与冻结成交身份不一致');
      validateCycleOpenPlan(context.openPlan,position.side as 'long'|'short',String(position.risk_profile));
      const plan=validateStructureExitPlan(context.openPlan.structureExit,position.side as 'long'|'short');
      if(plan.mode==='observe' && deps.observeEnabled===false) {report.skipped++;continue;}
      const limits=new Map<Timeframe,number>();
      for(const rule of plan.rules) limits.set(rule.timeframe,Math.max(limits.get(rule.timeframe)||0,structureExitHistoryBars(rule)+1));
      const candles:Partial<Record<Timeframe,unknown[]>>={};
      for(const [timeframe,limit] of limits) {
        if(deps.active && !deps.active()) return report;
        try {candles[timeframe]=await deps.candles(`${String(position.symbol).replace(/_USDT$/,'')}_USDT`,timeframe,limit);}
        catch {candles[timeframe]=[];}
      }
      if(deps.active && !deps.active()) return report;
      const results=await persistStructureExitObservation(db,{symbol:String(position.symbol),candidateId:String(candidate.id),plan,
        side:position.side as 'long'|'short',environment:environment.id,positionUid:uid,now:(deps.now||Date.now)(),candles},async reader=>{
        if(deps.active && !deps.active()) throw new Error('结构观察已停止');
        const current=(await reader.execute({sql:'SELECT * FROM positions WHERE position_uid=?',args:[uid]})).rows;
        const owners=(await reader.execute({sql:'SELECT * FROM position_cycle_candidates WHERE linked_position_uid=?',args:[uid]})).rows;
        if(current.length!==1 || owners.length!==1 || Number(current[0].quantity)===0 ||
          String(current[0].quantity)!==String(position.quantity) || current[0].entry_order_id!==position.entry_order_id ||
          owners[0].id!==candidate.id || owners[0].execution_context!==candidate.execution_context)
          throw new Error('结构观察期间仓位或冻结计划已变化');
        assertPositionCycleOwner(owners[0],current[0]);
      });
      report.observed+=results.filter(row=>row.persisted).length;
      report.unavailable+=results.filter(row=>row.status==='unavailable').length;
      if(plan.mode==='execute' && deps.enqueueExit) for(const result of results) {
        if(deps.active && !deps.active()) break;
        if(result.status==='triggered'||result.status==='duplicate') {
          const triggered=result.status==='triggered' || (await db.execute({sql:"SELECT 1 FROM quant_events WHERE id=? AND status='triggered'",args:[result.eventId]})).rows.length>0;
          if(triggered) {
            const queued=await deps.enqueueExit(result.eventId);
            if(queued.queued) report.exitRequests++;else report.exitWaiting.push(queued.reason);
          }
        }
      }
      if(plan.mode==='observe' && deps.review) for(const result of results) {
        if(deps.active && !deps.active()) break;
        if((result.status==='triggered'||result.status==='duplicate') && result.action.kind==='review') {
          // A duplicate may represent a prior clear bar. Only a persisted triggered event can enter review.
          const triggered=result.status==='triggered' || (await db.execute({sql:"SELECT 1 FROM quant_events WHERE id=? AND status='triggered'",args:[result.eventId]})).rows.length>0;
          if(triggered && (await deps.review(result.eventId)).alertRequired) report.reviewAlerts++;
        }
      }
      // Yield between positions so SQLite's already-resolved promises cannot monopolize the event loop.
      await new Promise<void>(resolve=>setImmediate(resolve));
    } catch(error) {report.errors.push({positionUid:uid,reason:error instanceof Error?error.message:String(error)});}
  }
  return report;
}
