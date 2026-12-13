import { appendFile, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { createLogger } from "../utils/loggerUtils";
import { scannerMarketSource } from "../services/scannerMarketSource";
import type { SignalCandidate } from "./types";
import type { ScalpQuantConfigLike, ScalpQuantEvaluation } from "./scalpQuantLane";
const logger=createLogger({name:"scalp-diagnostics",level:"info"});
const recorded=new Map<string,number>();
let pending=0;
let tail=Promise.resolve();
export function recordScalpDiagnostic(candidate:SignalCandidate, config:ScalpQuantConfigLike, evaluation:ScalpQuantEvaluation) {
  if (process.env.SCALP_DIAGNOSTICS_ENABLED !== "true") return;
  const at=Date.now(), minute=Math.floor(at/60000);
  if(recorded.get(candidate.symbol)===minute || pending>=32) return;
  recorded.set(candidate.symbol,minute);
  for(const [key,value] of recorded) if(value<minute-2) recorded.delete(key);
  const directory=process.env.SCALP_DIAGNOSTICS_DIR || "logs/scalp-diagnostics";
  const file=join(directory,new Date(at).toISOString().slice(0,10)+".jsonl");
  const env=Object.fromEntries(["SCANNER_SCALP_15M_STRUCTURE_MIN_PRICE_CHANGE_PCT","SCALP_TAKER_FEE_RATE","PAPER_TRADING_FEE_RATE"].map(k=>[k,process.env[k] ?? null]));
  const line=JSON.stringify({version:1,at,source:scannerMarketSource(),candidate,config,evaluation,env})+"\n";
  pending++;
  tail=tail.then(async()=>{
    await mkdir(directory,{recursive:true});
    const size=await stat(file).then(s=>s.size).catch(()=>0);
    if(size+Buffer.byteLength(line)>64*1024*1024) return;
    await appendFile(file,line);
  }).catch(error=>{logger.warn("写入短线诊断快照失败",error);}).finally(()=>{pending--;});
}
