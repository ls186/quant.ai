import { quantDb } from "./storage";
import { syncQuantFunding } from "./fundingLedger";
import { syncPositionFunding } from "./positionFunding";
import { createExchangeClient } from "../services/exchangeClient";
import { createLogger } from "../utils/loggerUtils";
import { createSerialTaskScheduler, type SerialTaskScheduler } from "../utils/serialScheduler";

const logger=createLogger({name:"quant-funding",level:"info"});
const ACCOUNT_FUNDING_REFRESH_MS = 30_000;
let scheduler:SerialTaskScheduler|undefined;
let positionScheduler:SerialTaskScheduler|undefined;

/** Shared one-shot tasks for the independent scheduler and isolated historical driver. */
export async function runQuantFundingCycle(){
  const binding=await quantDb.execute("SELECT value FROM system_config WHERE key='quant:execution_environment'");
  if(!binding.rows.length)return;
  // Refresh one polling interval before the 60-second admission proof expires.
  await syncQuantFunding(quantDb,createExchangeClient(),{maxAgeMs:ACCOUNT_FUNDING_REFRESH_MS});
}
export async function runPositionFundingCycle(){
  const binding=await quantDb.execute("SELECT value FROM system_config WHERE key='quant:execution_environment'");
  if(!binding.rows.length)return;
  await syncPositionFunding(quantDb,createExchangeClient());
}
/** Funding pagination runs independently of protection, with an application-owned connection. */
export function startQuantFundingMonitor(){
  if(scheduler)return;
  scheduler=createSerialTaskScheduler({
    name:"quant-funding",intervalMs:ACCOUNT_FUNDING_REFRESH_MS,
    task:runQuantFundingCycle,
    onError:error=>logger.warn(`量化资金费核验未完成，新增量化风险须等待核验：${String(error)}`),
  });
  scheduler.start({runImmediately:true});
  // Historical position statements can be slow; do not delay fresh account cash-flow checks.
  positionScheduler=createSerialTaskScheduler({
    name:"position-funding",intervalMs:30000,
    task:runPositionFundingCycle,
    onError:error=>logger.warn(`仓位资金费归属核验未完成：${String(error)}`),
  });
  positionScheduler.start({runImmediately:true});
}

export function stopQuantFundingMonitor(){
  scheduler?.stop();scheduler=undefined;
  positionScheduler?.stop();positionScheduler=undefined;
  // An in-flight read may still commit its verified evidence. quantDb remains open
  // for the application lifetime; no caller-owned reconciliation connection escapes.
}
