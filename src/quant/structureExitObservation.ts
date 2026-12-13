import {createHash} from 'node:crypto';
import type {Client,Transaction} from '@libsql/client';
import {observeStructureExitPlan,validateStructureExitPlan,structureExitPlanHash} from './structureExitPlan';

type Input=Parameters<typeof observeStructureExitPlan>[0];
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Caller provides frozen ownership and candles. Uses the existing event ledger; never submits an action. */
export async function persistStructureExitObservation(db:Client,input:Omit<Input,'lastObservedBars'> & {symbol:string;candidateId:string},
  validateBinding?:(reader:Transaction)=>Promise<void>) {
  if(!/^[A-Z0-9]+(?:_USDT)?$/.test(input.symbol) || !input.candidateId.trim()) throw new Error('结构观察缺少币种或候选关联');
  const plan=validateStructureExitPlan(input.plan,input.side),planHash=structureExitPlanHash(plan);
  // Validate account/time before opening a write transaction.
  observeStructureExitPlan({...input,plan});
  const tx=await db.transaction('write');
  try {
    await validateBinding?.(tx);
    const previous:Record<string,number>={};
    const scopes=new Map<string,string>();
    for(const rule of plan.rules) {
      const key=JSON.stringify([input.environment,input.positionUid,planHash,rule.id]);
      const scope=`structure-observe:${digest([input.symbol,input.candidateId,key])}:`;
      scopes.set(rule.id,scope);
      const rows=await tx.execute({sql:`SELECT MAX(bar_close) AS latest FROM quant_events
        WHERE id>=? AND id<? AND strategy='structure_exit_observer' AND status IN ('triggered','clear')`,args:[scope,`${scope}~`]});
      const latest=rows.rows[0]?.latest;
      if(latest!==null && latest!==undefined) previous[key]=Number(latest);
    }
    const results=observeStructureExitPlan({...input,plan,lastObservedBars:previous});
    const saved=[];
    for(const result of results) {
      if(result.status==='duplicate') {saved.push({...result,eventId:`${scopes.get(result.ruleId)}${result.closedAt}`,persisted:false});continue;}
      // Data failures are diagnostic evidence, never a confirmation or a terminal hold decision.
      const suffix=result.status==='unavailable'?`unavailable:${Math.floor(input.now/60000)}`:String(result.closedAt);
      const eventId=`${scopes.get(result.ruleId)}${suffix}`;
      const written=await tx.execute({sql:`INSERT INTO quant_events
        (id,symbol,strategy,bar_close,execution,status,reason,payload,created_at) VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO NOTHING`,args:[eventId,input.symbol,'structure_exit_observer',
        result.status==='unavailable'?input.now:result.closedAt,input.environment.split(':')[1],result.status,result.reason,
        JSON.stringify({...result,symbol:input.symbol,candidateId:input.candidateId,plan}),new Date(input.now).toISOString()]});
      saved.push({...result,eventId,persisted:written.rowsAffected===1});
    }
    await tx.commit();
    return saved;
  } catch(error) {await tx.rollback();throw error;} finally {tx.close();}
}
