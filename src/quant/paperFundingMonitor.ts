import type { Client } from "@libsql/client";
import { initQuantStorage, quantDb } from "./storage";
import { loadResearchFunding } from "./researchFunding";
import { recordPaperFunding, recordPaperFundingCoverage } from "./paperFundingStore";
import { quantSimulationSource } from "./simulationExecution";
import { createLogger } from "../utils/loggerUtils";
import { createSerialTaskScheduler, type SerialTaskScheduler } from "../utils/serialScheduler";
import { exchangeRateLimiter } from "../services/exchangeRateLimiter";
import { quantEnvironment } from "./environment";
import { paperFundingMaxAgeMs } from "./paperFundingGuard";

const logger=createLogger({name:"quant-paper-funding",level:"info"});
const cursors = new WeakMap<Client,{cursor:string; retry:Map<string,number>; loading:Set<string>}>();
const FUNDING_BATCH_SIZE = 2;
const pending=new WeakMap<Client,Promise<{recorded:number;errors:string[]}>>();
/** Bounded round-robin: failed histories cannot starve other open or closed positions. */
export function refreshClosedPaperFunding(db:Client=quantDb,loadFunding=loadResearchFunding) {
  const existing=pending.get(db);if(existing)return existing;
  const task=refresh(db,loadFunding).finally(()=>pending.delete(db));pending.set(db,task);return task;
}
async function refresh(db:Client,loadFunding:typeof loadResearchFunding) {
  await initQuantStorage(db);
  const state = cursors.get(db) ?? {cursor:"",retry:new Map<string,number>(),loading:new Set<string>()};
  cursors.set(db,state);
  const now = Date.now(), due = now - Math.floor(paperFundingMaxAgeMs()/2);
  for (const [id,until] of state.retry) if (until<=now) state.retry.delete(id);
  // Rotate within the eligible set, wrapping during this same tick. A 5 s local
  // poll is not a 5 s exchange poll: keep fresh proofs and finalized audits.
  const positions=(await db.execute({sql:`SELECT p.id,p.symbol,p.status,p.opened_at,p.closed_at,s.observed_at,e.payload AS entry_payload
    FROM quant_paper_positions p JOIN quant_events e ON e.id=p.id JOIN quant_paper_exit_state s ON s.position_id=p.id
    WHERE p.status IN ('open','closed') AND p.id NOT IN (SELECT value FROM json_each(?))
      AND EXISTS(SELECT 1 FROM quant_paper_exit_observations o WHERE o.position_id=p.id)
      AND ((p.status='closed' AND NOT EXISTS(SELECT 1 FROM quant_paper_funding_audits a WHERE a.position_id=p.id)) OR
        (p.status='open' AND NOT EXISTS(SELECT 1 FROM quant_paper_funding_coverage f
          WHERE f.position_id=p.id AND f.through>=MIN(s.observed_at,?))))
    ORDER BY (p.id<=?),p.id LIMIT ?`,
    args:[JSON.stringify([...state.retry.keys(),...state.loading]),due+1,state.cursor,FUNDING_BATCH_SIZE]})).rows;
  let recorded=0;const errors:string[]=[];
  for(const p of positions) {
    // The exchange adapter still acquires its own permit. Don't put paper
    // history ahead of queued reads or accumulate timed-out requests.
    if(state.loading.size>=FUNDING_BATCH_SIZE || exchangeRateLimiter.fundingPrefetchCapacity(quantEnvironment().exchange)<1) break;
    const id=String(p.id);
    state.cursor=id;
    let timer:ReturnType<typeof setTimeout>|undefined;
    try {
      const source=quantSimulationSource(),payload=JSON.parse(String(p.entry_payload));
      if(payload.simulation?.source!==source)throw new Error("纸面资金费行情来源与开仓不一致");
      const through=Number(p.status==="open"?p.observed_at:p.closed_at);
      const load=loadFunding(String(p.symbol),Number(p.opened_at),through);
      state.loading.add(id);
      const funding=await Promise.race([load.finally(()=>state.loading.delete(id)),
        new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error("纸面资金费读取超时")),15000);})]);
      if(quantSimulationSource()!==source)throw new Error("纸面资金费读取期间行情来源变化");
      const save=p.status==="open"?recordPaperFundingCoverage:recordPaperFunding;
      if((await save(db,String(p.id),funding,100000)).recorded)recorded++;
    } catch(error) {
      state.retry.set(id,Date.now()+30000);
      const message=String(error).slice(0,500);errors.push(`${p.id}: ${message}`);
      logger.warn({positionId:p.id,error:message},"纸面资金费尚未入账，等待后续重试");
    } finally{clearTimeout(timer);}
  }
  return {recorded,errors};
}
let scheduler:SerialTaskScheduler|undefined;
export function startPaperFundingMonitor() {
  if(scheduler)return;
  scheduler=createSerialTaskScheduler({name:"quant-paper-funding",intervalMs:5000,task:async()=>{await refreshClosedPaperFunding();},
    onError:error=>logger.error("纸面资金费采集失败",error)});
  scheduler.start({runImmediately:true});
}
export function stopPaperFundingMonitor(){scheduler?.stop();scheduler=undefined;}
