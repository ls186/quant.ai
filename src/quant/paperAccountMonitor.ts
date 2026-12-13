import type { Client } from "@libsql/client";
import { initQuantStorage,loadQuantConfig,quantDb } from "./storage";
import { recordPaperAccountObservation } from "./paperAccountStore";
import { paperAccountHash } from "./paperAccountValuation";
import { quantSimulationSource } from "./simulationExecution";
import { scannerMarketDataCache } from "../services/scannerMarketDataCache";
import type { MarkPriceObservation } from "../services/markPriceObservation";
import { createLogger } from "../utils/loggerUtils";
import { createSerialTaskScheduler,type SerialTaskScheduler } from "../utils/serialScheduler";

const logger=createLogger({name:"quant-paper-account",level:"info"});
const DEFAULT_IDLE_HEARTBEAT_MS=60*60_000;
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
const pending=new WeakMap<Client,Promise<Awaited<ReturnType<typeof recordPaperAccountObservation>>>>();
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
  let timer:ReturnType<typeof setTimeout>|undefined;
  try {
    const marks=await Promise.race([Promise.all([...contracts].map(loadMark)),
      new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error("纸面账户标记价采集超时")),2000);})]);
    return await recordPaperAccountObservation(db,{source,...config,observedAt:Date.now(),marks},config.policy,async tx=>{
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
 * Avoid appending identical empty-account snapshots every 5s when running live/testnet with zero paper positions.
 * Keeps full 5s cadence whenever execution==='paper' or any paper position is open, and immediately records on policy change or heartbeat.
 */
export async function shouldRecordPeriodicPaperObservation(
  db:Client=quantDb,
  nowMs=Date.now(),
  heartbeatMs=readIdleHeartbeatMs(),
  executionOverride?:string,
):Promise<boolean> {
  await initQuantStorage(db);
  const openRow=(await db.execute("SELECT 1 FROM quant_paper_positions WHERE status='open' LIMIT 1")).rows[0];
  if(openRow)return true;
  const execution=executionOverride??(await loadQuantConfig(db).catch(()=>null))?.execution;
  if(execution==="paper")return true;
  const source=quantSimulationSource();
  const latest=(await db.execute({sql:"SELECT observed_at,payload FROM quant_paper_account_observations WHERE source=? ORDER BY revision DESC LIMIT 1",args:[source]})).rows[0];
  if(!latest)return true;
  const lastObservedAt=Number(latest.observed_at);
  if(!Number.isFinite(lastObservedAt)||nowMs-lastObservedAt>=heartbeatMs)return true;
  try {
    const config=await readPaperAccountConfig(db);
    const parsed=JSON.parse(String(latest.payload||"{}"));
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
