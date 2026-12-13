import {createHash} from 'node:crypto';
import type {Client} from '@libsql/client';
import type {LlmClientConfig} from '../agents/llmConfig';

export type GapRetryScope={symbolKey:string;providerKey:string};
export type GapRetryState={failures:number;nextRetryAt:number;providerRetryAt:number;reasonCode?:string};
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function gapRetryScope(environment:string,symbol:string,config:LlmClientConfig):GapRetryScope{
  const provider=digest([environment,config.baseUrl,config.apiKey]);
  return {symbolKey:'decision-gap:retry:'+digest([provider,config.modelName,symbol]),providerKey:'decision-gap:provider:'+provider};
}
async function read(db:Pick<Client,'execute'>,key:string){
  const row=(await db.execute({sql:'SELECT value FROM system_config WHERE key=?',args:[key]})).rows[0];
  return row?JSON.parse(String(row.value)):undefined;
}
function put(key:string,value:unknown){return {sql:'INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at',args:[key,JSON.stringify(value),new Date().toISOString()]};}
export async function readGapRetry(db:Pick<Client,'execute'>,scope:GapRetryScope):Promise<GapRetryState>{
  const symbol=await read(db,scope.symbolKey),provider=await read(db,scope.providerKey);
  return {failures:symbol?.failures||0,nextRetryAt:Math.max(symbol?.nextRetryAt||0,provider?.nextRetryAt||0),providerRetryAt:provider?.nextRetryAt||0,reasonCode:symbol?.reasonCode};
}
// Only missing/failed gap reviews back off; event reviews and hard protection remain independent.
export async function failGapReview(db:Client,scope:GapRetryScope,reasonCode:string,now=Date.now()){
  const tx=await db.transaction('write');
  try{
    const previous=await readGapRetry(tx,scope),failures=Math.min(previous.failures+1,16);
    const delay=Math.min(30*2**(failures-1),240)*60000;
    const providerRetryAt=reasonCode==='provider_busy'?Math.max(previous.providerRetryAt,now+30*60000):previous.providerRetryAt;
    await tx.execute(put(scope.symbolKey,{failures,nextRetryAt:now+delay,reasonCode}));
    if(providerRetryAt>previous.providerRetryAt)await tx.execute(put(scope.providerKey,{nextRetryAt:providerRetryAt}));
    await tx.commit();return {failures,nextRetryAt:Math.max(now+delay,providerRetryAt),providerRetryAt,reasonCode};
  }catch(e){await tx.rollback();throw e;}finally{tx.close();}
}
export async function clearGapFailures(db:Pick<Client,'execute'>,scope:GapRetryScope){
  await db.execute({sql:'DELETE FROM system_config WHERE key=?',args:[scope.symbolKey]});
}
export function classifyGapError(error:unknown):{reasonCode:string;httpStatus?:number}{
  const pending=[error],seen=new Set<unknown>();let busy=false,timeout=false,httpStatus:number|undefined;
  while(pending.length&&seen.size<32){
    const value=pending.pop();if(!value||seen.has(value))continue;seen.add(value);
    const e=typeof value==='object'?value as Record<string,any>:{};
    const status=Number(e.statusCode??e.status);if(Number.isInteger(status)&&status>=400&&status<=599)httpStatus=status;
    const text=typeof value==='string'?value:String(e.message||'');
    busy||=[429,503,529].includes(status)||/service is too busy|overloaded|rate.limit|too many requests/i.test(text);
    timeout||=['TimeoutError','AbortError'].includes(e.name)||/timed? ?out|timeout/i.test(text);
    pending.push(e.cause,e.lastError,...(Array.isArray(e.errors)?e.errors.slice(-16):[]));
  }
  return {reasonCode:busy?'provider_busy':timeout?'model_timeout':'model_error',httpStatus};
}
