import { hasReportHeadroom, reportMemoryBudget, type MemoryBudget } from './reportMemory';
import { getProcessHealthSnapshot } from '../../utils/processHealth';
import { fork } from 'node:child_process';
import { resolve } from 'node:path';
import { reportWindow } from './reportSnapshot';
import { ensureForwardReportSchema } from './forwardEvaluationPersistence';

type Range = {from:string;to:string};
type Job = {key:string;scope:string;to:number;isDay:boolean;promise:Promise<unknown>;background?:AbortController};
const day = 86400000;
const maxAge = 180000;
function settings() {
  const url=process.env.DATABASE_URL || 'file:./.voltagent/trading.db';
  const model=process.env.SCANNER_FORWARD_COST_MODEL_JSON || '';
  return {url,model,scope:JSON.stringify([url,model])};
}

function query(input:Range, url:string, model:string, signal?:AbortSignal) {
  return new Promise<unknown>((done, fail) => {
    signal?.throwIfAborted();
    const child = fork(resolve('dist/forward-report.cjs'), [], {
      execArgv:['--max-old-space-size=192'],
      env:{DATABASE_URL:url, SCANNER_FORWARD_COST_MODEL_JSON:model, SystemRoot:process.env.SystemRoot},
      stdio:['ignore','ignore','ignore','ipc'], serialization:'advanced',
    });
    signal?.addEventListener('abort', () => child.kill('SIGKILL'), {once:true});
    let result:{report?:unknown;error?:string} | undefined;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut=true; child.kill('SIGKILL'); }, 15000);
    child.once('message', data => { if (data && typeof data==='object') result=data as {report?:unknown;error?:string}; });
    child.once('error', error => { clearTimeout(timer); fail(error); });
    child.once('exit', code => {
      clearTimeout(timer);
      if (timedOut) return fail(Error('forward_report_timeout'));
      if (code!==0 || !result?.report) return fail(Error(result?.error || 'forward_report_failed'));
      done(result.report);
    });
    child.send(input, err => { if (err) child.kill(); });
  });
}


// Explicit ranges never substitute a nearby snapshot. Keep one rolling result
// independently so a custom query cannot evict the default dashboard window.
let active: Job | undefined;
let cache: (Job & {until:number}) | undefined;
let rolling: Job | undefined;

async function run(input:Range, background?:AbortController):Promise<unknown> {
  const {from,to}=reportWindow(input);
  const {url,model,scope}=settings();
  const key=JSON.stringify([scope,from,to]);
  if (cache?.key===key && cache.until>Date.now()) return cache.promise;
  if (active) {
    if (active.background?.signal.aborted) {
      await active.promise.catch(()=>undefined);
      return run(input);
    }
    if (active.key===key) {
      active.background=undefined;
      return active.promise;
    }
    if (!active.background || background) throw Error('forward_report_busy');
    // Yield a speculative job to a user query. Wait for exit before forking.
    active.background.abort();
    await active.promise.catch(()=>undefined);
    return run(input);
  }
  const promise=background ? query(input,url,model,background.signal)
    : ensureForwardReportSchema().then(()=>query(input,url,model));
  const job=active={key,scope,to,isDay:to-from===day,promise,background};
  try {
    const result=await promise;
    cache={...job,until:Date.now()+30000};
    if (to-from===day && to<=Date.now() && Date.now()-to<maxAge &&
        (rolling?.scope!==scope || rolling.to<=to)) rolling=job;
    return result;
  } finally { active=undefined; }
}

export function loadIsolatedReport(input:Range) { return run(input); }

function latestRange(now:number) {
  const to=Math.floor(now/30000)*30000;
  return {from:new Date(to-day).toISOString(),to:new Date(to).toISOString()};
}

export async function loadLatestDay() {
  const {scope}=settings();
  const now=Date.now();
  if (rolling?.scope===scope && rolling.to<=now && now-rolling.to<maxAge) return rolling.promise;
  if (active?.isDay && !active.background?.signal.aborted && active.scope===scope && active.to<=now && now-active.to<maxAge) {
    active.background=undefined;
    return active.promise;
  }
  return run(latestRange(now));
}

let scheduled=false;
let retryAt=0;
export async function warmLatestDay(health=getProcessHealthSnapshot(),now=Date.now(),budget?:MemoryBudget) {
  if (active || now<retryAt || health.uptimeSeconds<75 || !hasReportHeadroom(health.memory.rssMb,budget) ||
      !health.eventLoopDelay.samples || health.eventLoopDelay.p95Ms>=100 ||
      health.eventLoopDelay.maxMs>=1000) return false;
  if (rolling?.scope===settings().scope && rolling.to<=now && now-rolling.to<120000) return false;
  const controller=new AbortController();
  try {
    await run(latestRange(now),controller);
    return true;
  } catch {
    if (!controller.signal.aborted) {
      retryAt=now+300000;
      console.warn('[forward-report] Precomputation failed, retry in five minutes');
    }
    return false;
  }
}

export function startReportPrecompute() {
  if (scheduled || process.env.SCANNER_FORWARD_PRECOMPUTE!=='true') return;
  scheduled=true;
  setInterval(async ()=>{
    if (active || Date.now()<retryAt) return;
    const budget=await reportMemoryBudget();
    await warmLatestDay(getProcessHealthSnapshot(),Date.now(),budget);
  },15000).unref();
}
