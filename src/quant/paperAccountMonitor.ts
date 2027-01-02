import type { Client } from "@libsql/client";
import { initQuantStorage,quantDb } from "./storage";
import { commitPaperAccountObservation } from "./paperAccountStore";
import { preparePaperAccountReplay } from "./paperReplay";
import { paperAccountHash } from "./paperAccountValuation";
import { quantSimulationSource } from "./simulationExecution";
import { scannerMarketDataCache } from "../services/scannerMarketDataCache";
import type { MarkPriceObservation } from "../services/markPriceObservation";
import { createLogger } from "../utils/loggerUtils";
import { createSerialTaskScheduler,type SerialTaskScheduler } from "../utils/serialScheduler";

const logger=createLogger({name:"quant-paper-account",level:"info"});
const DEFAULT_IDLE_HEARTBEAT_MS=60*60_000;
const FIRST_PROOF_GRACE_MS=20000;
type Reader=Pick<Client,"execute">;
/** Share configured risk thresholds, never the real account's capital, history or halt. */
export async function readPaperAccountConfig(db:Reader) {
  const rows=await db.execute("SELECT key,value FROM system_config WHERE key IN ('account_stop_loss_usdt','account_take_profit_usdt','account_max_loss_usdt','runtime:ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT')");
  const values=new Map(rows.rows.map(r=>[String(r.key),String(r.value)]));
  const read=(key:string,env:string,fallback:number)=>Number(values.get(key)??process.env[env]??fallback);
  const initialEquity=Number(process.env.QUANT_PAPER_INITIAL_EQUITY??process.env.INITIAL_BALANCE??1000);
  const policy={stopLossEquity:read("account_stop_loss_usdt","ACCOUNT_STOP_LOSS_USDT",50),
    maxLossUsdt:read("account_max_loss_usdt","ACCOUNT_MAX_LOSS_USDT",0),
    takeProfitEquity:read("account_take_profit_usdt","ACCOUNT_TAKE_PROFIT_USDT",20000),
    drawdownPercent:read("runtime:ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT","ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT",20)};
  if(!Number.isFinite(initialEquity)||initialEquity<=0||!Object.values(policy).every(n=>Number.isFinite(n)&&n>=0))
    throw new Error("纸面账户初始资金或风控配置无效");
  return {initialEquity,policy};
}
const pending=new WeakMap<Client,Promise<Awaited<ReturnType<typeof commitPaperAccountObservation>>>>();
/** One bounded quote batch outside the write transaction; valuation rechecks current ledgers inside it. */
export function refreshPaperAccount(db:Client=quantDb,loadMark:(contract:string)=>Promise<MarkPriceObservation>=contract=>scannerMarketDataCache.getMarkPrice(contract)) {
  const current=pending.get(db);if(current)return current;
  const task=refresh(db,loadMark).finally(()=>pending.delete(db));pending.set(db,task);return task;
}
async function refresh(db:Client,loadMark:(contract:string)=>Promise<MarkPriceObservation>) {
  await initQuantStorage(db);
  const source=quantSimulationSource(),config=await readPaperAccountConfig(db);
  const rows=(await db.execute("SELECT DISTINCT p.symbol,e.payload FROM quant_paper_positions p LEFT JOIN quant_events e ON e.id=p.id WHERE p.status='open' LIMIT 1001")).rows;
  if(rows.length>1000)throw new Error("纸面账户标记价采集超出容量");
  const contracts=new Set<string>();
  for(const row of rows) {
    const origin=JSON.parse(String(row.payload??"null"))?.simulation?.source;
    if(!origin)throw new Error("纸面账户持仓缺少来源");
    if(origin===source)contracts.add(`${row.symbol}_USDT`);
  }
  if(contracts.size>100)throw new Error("纸面账户合约数量超出容量");
  // Do not age marks or reserve a writer during the cold history pass.
  await preparePaperAccountReplay(db,source);
  let timer:ReturnType<typeof setTimeout>|undefined;
  try {
    const marks=await Promise.race([Promise.all([...contracts].map(loadMark)),
      new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error("纸面账户标记价采集超时")),2000);})]);
    return await commitPaperAccountObservation(db,{source,...config,observedAt:Date.now(),marks},config.policy,async tx=>{
      if(quantSimulationSource()!==source||paperAccountHash(await readPaperAccountConfig(tx))!==paperAccountHash(config))
        throw new Error("纸面账户观察期间来源或配置变化");
    });
  }finally{clearTimeout(timer);}
}
function readIdleHeartbeatMs():number {
  const raw=Number(process.env.QUANT_PAPER_IDLE_HEARTBEAT_MS);
  return Number.isFinite(raw)&&raw>=5000?Math.floor(raw):DEFAULT_IDLE_HEARTBEAT_MS;
}
/**
 * Avoid appending identical empty-account snapshots every 5s whenever there are zero open paper positions.
 * Keeps full 5s cadence while any paper position is open, and immediately records on policy/equity change or hourly heartbeat.
 * Paper entry admission (`capturePaperAccountAdmission`) always calls `refreshPaperAccount()` on demand before opening.
 */
export async function shouldRecordPeriodicPaperObservation(
  db:Client=quantDb,
  nowMs=Date.now(),
  heartbeatMs=readIdleHeartbeatMs(),
  executionOverride?:string,
):Promise<boolean> {
  await initQuantStorage(db);
  void executionOverride;
  const source=quantSimulationSource();
  const state=(await db.execute(`SELECT COUNT(*) FILTER (WHERE p.status='open') AS n,
    MAX(CASE WHEN p.status='closed' THEN p.closed_at END) AS last_closed,
    MIN(CASE WHEN p.status='open' AND (
      NOT EXISTS(SELECT 1 FROM quant_paper_exit_observations o WHERE o.position_id=p.id) OR
      NOT EXISTS(SELECT 1 FROM quant_paper_funding_coverage f WHERE f.position_id=p.id)) THEN p.opened_at
      WHEN p.status='closed' AND NOT EXISTS(SELECT 1 FROM quant_paper_funding_audits a WHERE a.position_id=p.id)
        THEN p.closed_at END) AS waiting_since FROM quant_paper_positions p`)).rows[0];
  // Only the periodic job waits briefly for the independent exit/funding
  // monitors. Explicit refresh and admission always require complete proof.
  const age = nowMs-Number(state.waiting_since);
  if(state.waiting_since!==null && age>=0 && age<FIRST_PROOF_GRACE_MS)return false;
  if(Number(state.n)>0)return true;
  const latest=(await db.execute({sql:"SELECT observed_at,payload FROM quant_paper_account_observations WHERE source=? ORDER BY revision DESC LIMIT 1",args:[source]})).rows[0];
  if(!latest)return true;
  const lastObservedAt=Number(latest.observed_at);
  if(Number(state.last_closed)>lastObservedAt && Number(state.last_closed)<=nowMs)return true;
  if(!Number.isFinite(lastObservedAt)||nowMs-lastObservedAt>=heartbeatMs)return true;
  try {
    const config=await readPaperAccountConfig(db);
    const parsed=JSON.parse(String(latest.payload||"{}"));
    if(parsed.valuation?.positions?.some((p:{status:string})=>p.status==="open"))return true;
    if(parsed.initialEquity!==config.initialEquity||paperAccountHash(parsed.policy)!==paperAccountHash(config.policy))return true;
  } catch {
    return true;
  }
  return false;
}
let scheduler:SerialTaskScheduler|undefined;
export function startPaperAccountMonitor() {
  if(scheduler)return;
  scheduler=createSerialTaskScheduler({name:"quant-paper-account",intervalMs:5000,
    task:async()=>{
      if(!(await shouldRecordPeriodicPaperObservation()))return;
      await refreshPaperAccount();
    },onError:error=>logger.warn({error:String(error)},"纸面账户观察不可用，保留已有熔断")});
  scheduler.start({runImmediately:true});
}
export function stopPaperAccountMonitor(){scheduler?.stop();scheduler=undefined;}
