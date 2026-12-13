import type { Client } from "@libsql/client";
import { initQuantStorage, quantDb } from "./storage";
import { loadResearchFunding } from "./researchFunding";
import { recordPaperFunding, recordPaperFundingCoverage } from "./paperFundingStore";
import { quantSimulationSource } from "./simulationExecution";
import { createLogger } from "../utils/loggerUtils";
import { createSerialTaskScheduler, type SerialTaskScheduler } from "../utils/serialScheduler";

const logger=createLogger({name:"quant-paper-funding",level:"info"});
const cursors=new WeakMap<Client,string>();
const pending=new WeakMap<Client,Promise<{recorded:number;errors:string[]}>>();
/** Bounded round-robin: failed histories cannot starve other open or closed positions. */
export function refreshClosedPaperFunding(db:Client=quantDb,loadFunding=loadResearchFunding) {
  const existing=pending.get(db);if(existing)return existing;
  const task=refresh(db,loadFunding).finally(()=>pending.delete(db));pending.set(db,task);return task;
}
async function refresh(db:Client,loadFunding:typeof loadResearchFunding) {
  await initQuantStorage(db);
  const positions=(await db.execute({sql:`SELECT p.id,p.symbol,p.status,p.opened_at,p.closed_at,s.observed_at,e.payload AS entry_payload
    FROM quant_paper_positions p JOIN quant_events e ON e.id=p.id JOIN quant_paper_exit_state s ON s.position_id=p.id
    WHERE p.status IN ('open','closed') AND p.id>? AND EXISTS(SELECT 1 FROM quant_paper_exit_observations o WHERE o.position_id=p.id)
      AND ((p.status='closed' AND NOT EXISTS(SELECT 1 FROM quant_paper_funding_audits a WHERE a.position_id=p.id)) OR
        (p.status='open' AND NOT EXISTS(SELECT 1 FROM quant_paper_funding_coverage f WHERE f.position_id=p.id AND f.through>=s.observed_at)))
    ORDER BY p.id LIMIT 2`,args:[cursors.get(db)??""]})).rows;
  if(!positions.length)cursors.delete(db);
  let recorded=0;const errors:string[]=[];
  for(const p of positions) {
    cursors.set(db,String(p.id));
    let timer:ReturnType<typeof setTimeout>|undefined;
    try {
      const source=quantSimulationSource(),payload=JSON.parse(String(p.entry_payload));
      if(payload.simulation?.source!==source)throw new Error("纸面资金费行情来源与开仓不一致");
      const through=Number(p.status==="open"?p.observed_at:p.closed_at);
      const funding=await Promise.race([loadFunding(String(p.symbol),Number(p.opened_at),through),
        new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error("纸面资金费读取超时")),15000);})]);
      if(quantSimulationSource()!==source)throw new Error("纸面资金费读取期间行情来源变化");
      const save=p.status==="open"?recordPaperFundingCoverage:recordPaperFunding;
      if((await save(db,String(p.id),funding,100000)).recorded)recorded++;
    } catch(error) {
      const message=String(error).slice(0,500);errors.push(`${p.id}: ${message}`);
      logger.warn({positionId:p.id,error:message},"纸面资金费尚未入账，等待后续重试");
    } finally{clearTimeout(timer);}
  }
  return {recorded,errors};
}
let scheduler:SerialTaskScheduler|undefined;
export function startPaperFundingMonitor() {
  if(scheduler)return;
  scheduler=createSerialTaskScheduler({name:"quant-paper-funding",intervalMs:60000,task:async()=>{await refreshClosedPaperFunding();},
    onError:error=>logger.error("纸面资金费采集失败",error)});
  scheduler.start({runImmediately:true});
}
export function stopPaperFundingMonitor(){scheduler?.stop();scheduler=undefined;}
