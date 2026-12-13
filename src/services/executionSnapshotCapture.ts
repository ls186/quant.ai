import {createHash,randomUUID} from "node:crypto";
import {mkdir,open} from "node:fs/promises";
import {resolve,join} from "node:path";
import type {IExchangeClient} from "./exchangeClient";
import {quantEnvironment} from "../quant/environment";
import {createLogger} from "../utils/loggerUtils";
import {captureReadProvenance} from "./readProvenance";
import {quantExecutionHistoryBars} from '../quant/strategies';
import {buildIdentity} from '../utils/buildIdentity';
import type { FrozenScannerBridgeInput } from '../scanner/research/executionChainTape';

const logger=createLogger({name:"execution-snapshot-capture",level:"info"});
const digest=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
export type CaptureInput={symbols:string[];model:string;prompt:string;route:string;correlationId?:string;
  sourceSignalId?:string;
  sourceSignalHash?:string;
  bridgeInput?: FrozenScannerBridgeInput;
  quantSelection?:{attemptId:string;config:unknown;observedAt:number};
  settings?:{temperature?:number;maxOutputTokens?:number;maxSteps?:number}};
type Observation={name:string;startedAt:number;completedAt:number;status:"ok"|"unavailable";value?:unknown;provenance?:unknown};
type CaptureDependencies={client:IExchangeClient;directory:string;now?:()=>number;budgetMs?:number};
const pendingReads=new WeakSet<object>();

async function persist(directory:string,name:string,body:unknown) {
  const payload=JSON.stringify({payload:body,sha256:digest(body)});
  if(Buffer.byteLength(payload)>16*1024*1024) throw new Error("capture_size_limit");
  await mkdir(directory,{recursive:true});
  // Exclusive, fsynced records: a crash may leave an invalid file, never an apparently valid empty result.
  const file=await open(join(directory,name),"wx",0o600);
  try {await file.writeFile(payload);await file.sync();} finally {await file.close();}
}

/** Verifies integrity only. This is an observation journal, not a synthetic v1 replay tape. */
export function verifyCapturedRecord(record:{payload:unknown;sha256:string}) {
  if(!record||record.sha256!==digest(record.payload)) throw new Error("capture_hash_mismatch");
  return record.payload;
}

/** Read-only adapters. Missing endpoints/timeouts stay explicit; no balances, books or fees are invented. */
export async function collectExecutionSnapshot(client:IExchangeClient,symbols:string[],now=Date.now,budgetMs=5000,historyBars=100) {
  if(pendingReads.has(client)) throw new Error("capture_previous_read_pending");
  if(!Number.isFinite(budgetMs)||budgetMs<=0||budgetMs>5000) throw new Error("invalid_capture_budget");
  if(!Number.isSafeInteger(historyBars)||historyBars<100||historyBars>300)throw new Error('invalid_capture_history_limit');
  const observations:Observation[]=[];
  const deadline=Date.now()+budgetMs;
  const read=async(name:string,call:()=>Promise<unknown>)=>{
    const startedAt=now();let timer:NodeJS.Timeout|undefined;
    try {
      const left=deadline-Date.now();
      if(left<=0) throw new Error("capture_budget_exhausted");
      pendingReads.add(client);
      const request=captureReadProvenance(call).finally(()=>pendingReads.delete(client));
      const captured=await Promise.race([request,new Promise<never>((_,reject)=>{
        timer=setTimeout(()=>reject(new Error("capture_timeout")),left);
      })]);
      const {value,provenance}=captured;
      if(value===undefined) throw new Error("capture_missing_response");
      observations.push({name,startedAt,completedAt:now(),status:"ok",value:structuredClone(value),provenance});
    } catch {observations.push({name,startedAt,completedAt:now(),status:"unavailable"});}
    finally {if(timer)clearTimeout(timer);}
  };
  await read("account",()=>client.getFuturesAccount());
  await read("positions",()=>client.getPositions(2,{forceRefresh:true}));
  await read("pendingOrders",()=>client.getOpenOrders());
  for(const symbol of symbols) {
    const contract=`${symbol}_USDT`;
    await read(`${symbol}:book`,()=>client.getOrderBook(contract,20));
    await read(`${symbol}:instrument`,()=>client.getContractInfo(contract));
    await read(`${symbol}:fees`,()=>client.getFeeRates(contract));
    await read(`${symbol}:funding`,()=>client.getFundingRate(contract));
    for(const interval of ["5m","15m","1h","4h","1d"])
      await read(`${symbol}:candles:${interval}`,()=>client.getFuturesCandles(contract,interval,historyBars));
  }
  return observations;
}

export function verifyCapturedPair(inputRecord:Parameters<typeof verifyCapturedRecord>[0],
  outputRecord?:Parameters<typeof verifyCapturedRecord>[0]) {
  const input=verifyCapturedRecord(inputRecord) as any;
  if(input?.protocol!=="execution_snapshot_input_v1"||typeof input.id!=="string"||
    !input.environment?.id||!Number.isSafeInteger(input.completedAt)||!Array.isArray(input.observations))
    throw new Error("invalid_capture_input");
  if(!outputRecord) return {id:input.id,status:"pending_or_crashed",eligibleForPromotion:false};
  const output=verifyCapturedRecord(outputRecord) as any;
  if(output?.protocol!=="execution_snapshot_output_v1"||output.id!==input.id||
    output.inputHash!==inputRecord.sha256||!Number.isSafeInteger(output.startedAt)||
    !Number.isSafeInteger(output.completedAt)||output.startedAt<input.completedAt||output.completedAt<output.startedAt||
    !["received","model_error"].includes(output.status)) throw new Error("capture_pair_mismatch");
  return {id:input.id,status:output.status==="model_error"?"model_error":
    output.environmentUnchanged&&input.completeReadSet?"observed":"incomplete",
    eligibleForPromotion:false,costKnown:false};
}

/**
 * Called around the real model invocation. Captured reads are observational; only the exact saved
 * prompt is asserted to have been sent to the model. Model costs remain unknown without a billing receipt.
 * Disabled by default; opt-in requires an explicit testnet account and a dedicated local output directory.
 */
export async function withExecutionSnapshot<T>(input:CaptureInput,generate:()=>Promise<T>,dependencies?:CaptureDependencies):Promise<T> {
  if(!dependencies&&process.env.EXECUTION_SNAPSHOT_CAPTURE!=="true") return generate();
  const env=quantEnvironment();
  if(env.network!=="testnet"||env.account==="unconfigured"||!["okx","binance"].includes(env.exchange))
    return generate();
  const requestedSymbols=[...new Set(input.symbols.map(s=>s.replace(/_USDT$/,"")))];
  if(!requestedSymbols.length||requestedSymbols.some(s=>!/^[A-Z0-9]+$/.test(s))) return generate();
  const symbols=requestedSymbols.slice(0,8);
  let directory:string,id:string,inputHash:string;
  const now=dependencies?.now??Date.now;
  try {
    const configured=dependencies?.directory??process.env.EXECUTION_SNAPSHOT_DIRECTORY;
    if(!configured) throw new Error("capture_directory_required");
    if(!process.env.EXECUTION_SNAPSHOT_SOURCE_VERSION?.trim()) throw new Error("capture_source_version_required");
    directory=resolve(configured);id=randomUUID();
    const client=dependencies?.client??(await import("./exchangeClient")).createExchangeClient();
    const bridgeInput = input.bridgeInput && structuredClone(input.bridgeInput);
    const startedAt=now();
    const historyBars=input.route==='quant_selector'?Math.max(100,quantExecutionHistoryBars('5m')+1):100;
    const observations=await collectExecutionSnapshot(client,symbols,now,dependencies?.budgetMs,historyBars);
    if(quantEnvironment().id!==env.id) throw new Error("capture_environment_changed");
    const body={protocol:"execution_snapshot_input_v1",id,environment:env,build:buildIdentity,
      sourceVersion:process.env.EXECUTION_SNAPSHOT_SOURCE_VERSION??null,startedAt,completedAt:now(),
      input:{...input,bridgeInput,symbols:requestedSymbols},capturedSymbols:symbols,observations,decisionContext:"exact_user_prompt_only",
      completeReadSet:requestedSymbols.length===symbols.length&&observations.every(o=>o.status==="ok"),eligibleForPromotion:false};
    inputHash=digest(body);
    await persist(directory,`${id}.input.json`,body);
  } catch {
    logger.warn("执行快照采集未完成；保持原模型调用，不生成完整历史证明");
    return generate();
  }
  const startedAt=now();
  let result:T;
  try {result=await generate();}
  catch(error) {
    try {await persist(directory,`${id}.output.json`,{protocol:"execution_snapshot_output_v1",id,inputHash,
      startedAt,completedAt:now(),status:"model_error",costUsdt:null});}
    catch {logger.warn("模型失败回执未持久化；保留已保存的输入快照");}
    throw error;
  }
  try {
    const response=result as {text?:unknown;usage?:unknown;totalUsage?:unknown;steps?:unknown;response?:{id?:unknown}};
    await persist(directory,`${id}.output.json`,{protocol:"execution_snapshot_output_v1",id,inputHash,
      startedAt,completedAt:now(),status:"received",environmentUnchanged:quantEnvironment().id===env.id,
      text:typeof response?.text==="string"?response.text:null,usage:response?.totalUsage??response?.usage??null,
      steps:response?.steps??null,providerRequestId:response?.response?.id??null,costUsdt:null});
  } catch {logger.warn("AI 快照输出未持久化；不重试模型或交易工具");}
  return result;
}
