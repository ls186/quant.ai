import { fork } from 'node:child_process';
import { resolve } from 'node:path';
import { reportWindow } from './reportSnapshot';
import { ensureForwardReportSchema } from './forwardEvaluationPersistence';

type Range = {from:string;to:string};
type Job = {key:string;promise:Promise<unknown>};

function query(input:Range, url:string, model:string) {
  return new Promise<unknown>((done, fail) => {
    const child = fork(resolve('dist/forward-report.cjs'), [], {
      execArgv:['--max-old-space-size=192'],
      env:{DATABASE_URL:url, SCANNER_FORWARD_COST_MODEL_JSON:model, SystemRoot:process.env.SystemRoot},
      stdio:['ignore','ignore','ignore','ipc'], serialization:'advanced',
    });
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

// One child per process. Reuse only a successful snapshot of the same exact window.
let active: Job | undefined;
let cache: (Job & {until:number}) | undefined;
export async function loadIsolatedReport(input:Range) {
  const {from,to}=reportWindow(input);
  const url=process.env.DATABASE_URL || 'file:./.voltagent/trading.db';
  const model=process.env.SCANNER_FORWARD_COST_MODEL_JSON || '';
  const key=JSON.stringify([url,model,from,to]);
  if (cache?.key===key && cache.until>Date.now()) return cache.promise;
  if (active) {
    if (active.key===key) return active.promise;
    throw Error('forward_report_busy');
  }
  const promise=ensureForwardReportSchema().then(()=>query(input,url,model));
  active={key,promise};
  try {
    const result=await promise;
    cache={key,promise,until:Date.now()+30000};
    return result;
  } finally { active=undefined; }
}
