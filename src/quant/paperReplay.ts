import type { Client, Row } from "@libsql/client";
import { Worker } from "node:worker_threads";
import { createHash } from "node:crypto";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import type { ExitObservationRow } from "./exitObservationReplay";
import { fingerprintExitRow, summarizePaperExits, type PaperExitSummary } from "./paperExitSequence";
import { replayEpoch } from "./paperReplayGuard";
import type { ReplayBatch, ReplayReply } from "./paperReplayWorker";

type Reader = Pick<Client, "execute">;
type ExitHistory = {full:PaperExitSummary; prefixes:Map<number,PaperExitSummary>};
const REPLAY_PAGE_SIZE = 32;
const MAX_REPLAY_ROWS = 100000;
const verifiedHistories = new Map<string,ExitHistory>();
let replayWorker: Worker | undefined;
let rejectBatch: (()=>void) | undefined;
let replayQueue = Promise.resolve(), queuedReplays = 0, replayGeneration = 0;
const historyChanged = () => new Error("纸面退出证据在核验过程中发生变化");

function retireReplayWorker(target:Worker) {
  if (replayWorker !== target) return;
  replayWorker = undefined;
  rejectBatch?.();
  void target.terminate().catch(()=>{});
}
export function stopPaperReplay() {
  replayGeneration++;
  verifiedHistories.clear();
  if (replayWorker) retireReplayWorker(replayWorker);
}
function startReplayWorker() {
  const entry = import.meta.url.endsWith(".ts") ? "./paperReplayWorker.dev.mjs" : "./paper-replay.cjs";
  const target = new Worker(new URL(entry,import.meta.url),{
    env:{TSX_DISABLE_CACHE:"1"}, execArgv:[],
    resourceLimits:{maxOldGenerationSizeMb:128,maxYoungGenerationSizeMb:24},
  });
  target.on("error",()=>retireReplayWorker(target));
  target.on("exit",()=>retireReplayWorker(target));
  return target;
}
// A single serialized stream means there is never more than one page queued
// to the worker, including during concurrent account and funding refreshes.
function sendReplayBatch(batch:ReplayBatch):Promise<ReplayReply> {
  const target = replayWorker ??= startReplayWorker();
  return new Promise((resolve,reject)=>{
    const timer = setTimeout(()=>retireReplayWorker(target),15000);
    function finish() {
      clearTimeout(timer);
      rejectBatch = undefined;
      target.off("message",receive);
      target.unref();
    }
    function receive(reply:ReplayReply) { finish(); resolve(reply); }
    rejectBatch = ()=>{ finish(); reject(new Error("纸面退出回放线程不可用")); };
    target.once("message",receive);
    target.ref();
    try { target.postMessage(batch); } catch { retireReplayWorker(target); }
  });
}

async function countExitRows(db:Reader,id:string,limit:number) {
  const row=(await db.execute({sql:`SELECT COUNT(*) AS n,MAX(revision) AS last
    FROM quant_paper_exit_observations WHERE position_id=?`,args:[id]})).rows[0];
  const n=Number(row.n);
  if(n>limit) throw new Error("退出回放超出明确读取上限");
  if(n!==Number(row.last)) throw new Error("纸面账户退出或盈亏证据不完整");
  return n;
}
const checkpointKey=(epoch:string,id:string)=>epoch+":"+id;
function coversCutoffs(h:ExitHistory|undefined,n:number,cutoffs:number[]) {
  return h && h.full.replay.observationsVerified===n && cutoffs.every(t=>h.prefixes.has(t));
}

// Only the client outside a write transaction may publish checkpoints. Read
// immutable prefixes in pages, without pinning a WAL reader during CPU work.
async function prepareExitHistory(db:Client,id:string,requested:number[],limit:number,started:number) {
  if(replayGeneration!==started)throw historyChanged();
  const epoch=await replayEpoch(db);
  const n=await countExitRows(db,id,limit);
  if(n<=REPLAY_PAGE_SIZE)return;
  const prior=(await db.execute({sql:"SELECT MAX(through) AS t FROM quant_paper_funding_coverage WHERE position_id=?",args:[id]})).rows[0].t;
  const cutoffs=prior===null ? requested : [...new Set([...requested,Number(prior)])];
  const key=checkpointKey(epoch,id), old=verifiedHistories.get(key);
  if(coversCutoffs(old,n,cutoffs))return;
  const history=await replayExitPages(db,id,n,cutoffs,key,started,old);
  if(epoch!==await replayEpoch(db) || replayGeneration!==started)throw historyChanged();
  if(!verifiedHistories.has(key) && verifiedHistories.size>=10000)verifiedHistories.delete(verifiedHistories.keys().next().value!);
  verifiedHistories.set(key,history);
}

async function replayExitPages(db:Reader,id:string,n:number,cutoffs:number[],key:string,started:number,old?:ExitHistory) {
  let after=old && old.full.replay.observationsVerified<n &&
    cutoffs.every(t=>t>old.full.at || old.prefixes.has(t)) ? old.full.replay.observationsVerified : 0;
  const prefixes=new Map<number,PaperExitSummary>();
  if(after && old) {
    for(const t of cutoffs) if(old.prefixes.has(t))prefixes.set(t,old.prefixes.get(t)!);
    // A funding read may span three 5 s exit ticks. Retain those cutoffs as
    // well as the last persisted proof, never a growing list of snapshots.
    const recent=[...old.prefixes.values()].sort((a,b)=>b.at-a.at).slice(0,3);
    for(const summary of recent)prefixes.set(summary.at,summary);
  }
  let mayRestart=after>0;
  let full:PaperExitSummary|undefined;
  while(after<n) {
    if(replayGeneration!==started)throw historyChanged();
    const rows=(await db.execute({sql:`SELECT position_id,revision,observed_at,payload FROM quant_paper_exit_observations
      WHERE position_id=? AND revision>? AND revision<=? ORDER BY revision LIMIT ?`,args:[id,after,n,REPLAY_PAGE_SIZE]})).rows;
    if(!rows.length || replayGeneration!==started)throw historyChanged();
    const final=after+rows.length===n;
    const reply=await sendReplayBatch({key,after,rows:rows as unknown as ExitObservationRow[],cutoffs,final});
    if("error" in reply) {
      if(reply.error==="missing" && mayRestart) {
        after=0; prefixes.clear(); mayRestart=false; continue;
      }
      throw new Error("纸面账户退出或盈亏证据不完整");
    }
    if(reply.after!==after+rows.length)throw historyChanged();
    after=reply.after;
    for(const summary of reply.summaries)prefixes.set(summary.at,summary);
    if(final)full=reply.summaries.at(-1);
  }
  if(!full || !full.fingerprint || full.id!==id || full.replay.observationsVerified!==n ||
    replayGeneration!==started)throw historyChanged();
  if(cutoffs.some(t=>!prefixes.has(t)))throw new Error("纸面账户资金费截点缺少退出观察");
  if(full.remaining===0)for(const t of prefixes.keys())if(t!==full.at && !cutoffs.includes(t))prefixes.delete(t);
  return {full,prefixes};
}

function serializeReplay<T>(run:(started:number)=>Promise<T>):Promise<T> {
  if(queuedReplays>=8) return Promise.reject(new Error("纸面退出回放繁忙"));
  const started=replayGeneration;
  queuedReplays++;
  const job=replayQueue.then(()=>run(started)).finally(()=>{queuedReplays--;});
  replayQueue=job.then(()=>{},()=>{});
  return job;
}
export function preparePaperReplay(db:Client,id:string,cutoffs:number[]=[],limit=MAX_REPLAY_ROWS) {
  return serializeReplay(started=>prepareExitHistory(db,id,cutoffs,limit,started));
}
export async function preparePaperAccountReplay(db:Client,source:string) {
  const positions=(await db.execute({sql:`SELECT p.id FROM quant_paper_positions p JOIN quant_events e ON e.id=p.id
    WHERE (SELECT MAX(revision) FROM quant_paper_exit_observations WHERE position_id=p.id)>?
      AND json_extract(e.payload,'$.simulation.source')=? ORDER BY p.status='open',p.id LIMIT 10001`,args:[REPLAY_PAGE_SIZE,source]})).rows;
  if(positions.length>10000)throw new Error("纸面账户持仓历史超出读取上限");
  for(const p of positions) await preparePaperReplay(db,String(p.id));
}

// The infrequent admission check independently reads every persisted byte
// inside its caller's final transaction. Yield between pages for live timers.
async function assertFingerprint(db:Reader,id:string,count:number,expected:string|undefined) {
  const hash=createHash("sha256");
  for(let after=0;after<count;after+=REPLAY_PAGE_SIZE) {
    const rows=(await db.execute({sql:`SELECT position_id,revision,observed_at,payload FROM quant_paper_exit_observations
      WHERE position_id=? AND revision>? ORDER BY revision LIMIT ?`,args:[id,after,REPLAY_PAGE_SIZE]})).rows;
    if(rows.length!==Math.min(count-after,REPLAY_PAGE_SIZE))throw historyChanged();
    for(const row of rows) fingerprintExitRow(hash,row as unknown as ExitObservationRow);
    if(after+REPLAY_PAGE_SIZE<count)await yieldToLoop();
  }
  if(hash.digest("hex")!==expected)throw historyChanged();
}

// Under the final transaction, a changed epoch, count or cutoff invalidates
// reuse. Never fall back to a large synchronous replay under the writer.
export async function readPaperExits(db:Reader,id:string,cutoffs:number[],options:{
  limit?:number; purpose?:"audit"|"commit"|"admission";
}) {
  const {limit=MAX_REPLAY_ROWS,purpose="commit"}=options;
  const count=await countExitRows(db,id,limit);
  if(count>REPLAY_PAGE_SIZE) {
    // Independent read-only audits can inspect old databases and uncommitted
    // snapshots. Never import their state into the live checkpoint cache.
    if(purpose==="audit") {
      const history=await serializeReplay(started=>replayExitPages(db,id,count,cutoffs,"audit",started));
      return {count,history,rows:undefined};
    }
    const h=verifiedHistories.get(checkpointKey(await replayEpoch(db),id));
    if(!h || !coversCutoffs(h,count,cutoffs))throw historyChanged();
    if(purpose==="admission")await assertFingerprint(db,id,count,h.full.fingerprint);
    return {count,history:structuredClone(h),rows:undefined};
  }
  const rows=(await db.execute({sql:"SELECT * FROM quant_paper_exit_observations WHERE position_id=? ORDER BY revision LIMIT ?",
    args:[id,REPLAY_PAGE_SIZE+1]})).rows;
  if(rows.length!==count)throw historyChanged();
  return {count,history:undefined,rows};
}

export function exitHistory(rows:Row[],cutoffs:number[],limit=MAX_REPLAY_ROWS) {
  return summarizePaperExits(rows as unknown as ExitObservationRow[],limit,cutoffs);
}
