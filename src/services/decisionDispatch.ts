import {AsyncLocalStorage} from 'node:async_hooks';
import {createHash,randomUUID} from 'node:crypto';
import type {Client} from '@libsql/client';
import {gapRetryScope,readGapRetry,failGapReview,clearGapFailures,type GapRetryScope,type GapRetryState} from './gapReviewRetry';
import type {LlmUsage} from '../utils/llmUsage';
import {consumeScannerEntryAlert,type ScannerEntryReminderSnapshot} from '../scanner/utils/scannerEntryAlert';

export const DISPATCH_DEFAULTS={enabled:false,gapMinutes:60,minIntervalMinutes:10,executeGapExits:false};
export type DispatchConfig=typeof DISPATCH_DEFAULTS;
export type DispatchSource='scanner'|'alert'|'periodic'|'gap';
export type DispatchTiming = { remainingMs?: number; reserveMs?: number; signalAgeMs?: number; signalLifetimeMs?: number };
export type DispatchOutcome={started:boolean;completed:boolean;reasonCode:string;message:string;iteration?:number;openedPosition?:boolean;openedSignalId?:string;reviews?:PositionReview[];executionSummary?:unknown;dispatchTiming?:DispatchTiming};
export type PositionReview={positionUid:string;action:'hold'|'reduce'|'close'|'tighten_stop'|'add';percentage?:number;reason:string};
export type DispatchJob={id:string;symbol:string;candidateId?:string;options:any;sources:DispatchSource[];events:string[];
  status:'pending'|'running'|'completed'|'failed'|'expired'|'interrupted'|'skipped';createdAt:number;expiresAt:number;updatedAt:number;
  result?:DispatchOutcome;reviews?:any[];executions?:any[];environment:string;
  gapScope?:GapRetryScope;retry?:GapRetryState;
  modelCall?:{model:string;startedAt:number;durationMs?:number;finishReason:string;usage:LlmUsage;textChars?:number;reasoningChars?:number;httpStatus?:number;maxOutputTokens:number;timeoutMs:number}};
export const dispatchContext=new AsyncLocalStorage<{job:DispatchJob;positions:any[];valid:boolean;leaseOwner?:string}>();
const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const JOB='audit:decision-dispatch:', COVER='decision-coverage:', EVENT='decision-event:';
const LEASE='decision-dispatch:lease';
const leaseMs=35*60_000; // Longer than the bounded main-agent timeout; never reclaim an active call.
export function positionFingerprint(p:any){return hash([p.position_uid,p.entry_order_id,p.symbol,p.side,p.quantity,p.entry_price,p.leverage,p.stop_loss,p.profit_target,p.partial_close_percentage,p.intent_note,p.source,p.opened_strategy,p.risk_profile,p.time_horizon]);}
export function dispatchPositionGuard(p:any):string|undefined {
  const context=dispatchContext.getStore();if(!context)return;
  if(!context.valid)return '评估执行权已失效';
  const original=context.positions.find(row=>row.position_uid===p?.position_uid);
  if(!original||positionFingerprint(original)!==positionFingerprint(p))return 'LLM 评估期间仓位、止损或退出计划已变化，请重新评估';
}
export function dispatchCallGuard():string|undefined {
  const context=dispatchContext.getStore();return context&&!context.valid?'统一评估已结束或执行权失效，禁止迟到工具调用':undefined;
}
export async function dispatchExecutionGuard(db:Pick<Client,'execute'>):Promise<string|undefined>{
  const context=dispatchContext.getStore();if(!context)return;
  const expired=dispatchCallGuard();if(expired)return expired;
  if(context.leaseOwner){
    const lease=await read<{owner:string;until:number}>(db,LEASE);
    if(lease?.owner!==context.leaseOwner||lease.until<=Date.now())return "评估执行权已失效";
  }
  const {quantEnvironment}=await import('../quant/environment');
  if(context.job.environment!==quantEnvironment().id)return '评估期间交易账户或环境已变化';
  const config=await loadDispatchConfig(db);
  if(!config.enabled)return '统一评估调度已关闭，禁止执行旧结果';
  if(context.job.sources.every(s=>s==='gap')&&!config.executeGapExits)return '补漏执行已关闭，仅记录建议';
}
export function validateDispatchConfig(value:unknown):DispatchConfig {
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('调度配置必须是对象');
  if(Object.keys(value).some(k=>!Object.hasOwn(DISPATCH_DEFAULTS,k)))throw new Error('未知调度参数');
  const c={...DISPATCH_DEFAULTS,...value};
  if(typeof c.enabled!=='boolean'||typeof c.executeGapExits!=='boolean')throw new Error('开关必须为布尔值');
  for(const k of ['gapMinutes','minIntervalMinutes'] as const)if(!Number.isInteger(c[k])||c[k]<1||c[k]>1440)throw new Error(`${k} 必须为 1–1440 分钟`);
  if(c.minIntervalMinutes>c.gapMinutes)throw new Error('最小间隔不能超过补漏间隔');return c;
}
export async function loadDispatchConfig(db:Pick<Client,'execute'>){
  const {getRuntimeStringUncached}=await import('../utils/runtimeConfig');
  return validateDispatchConfig(JSON.parse(await getRuntimeStringUncached('UNIFIED_DECISION_DISPATCH',JSON.stringify(DISPATCH_DEFAULTS),db)));
}
export async function saveDispatchConfig(db:Client,value:unknown){
  const config=validateDispatchConfig(value);
  await db.batch([statement('runtime:UNIFIED_DECISION_DISPATCH',config),statement(`audit:dispatch-config:${randomUUID()}`,config)],'write');
  const {invalidateRuntimeConfigCache}=await import('../utils/runtimeConfig');invalidateRuntimeConfigCache(['UNIFIED_DECISION_DISPATCH']);return config;
}
function statement(key:string,value:unknown){return {sql:'INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at',args:[key,JSON.stringify(value),new Date().toISOString()]};}
async function read<T>(db:Pick<Client,'execute'>,key:string):Promise<T|undefined>{const row=(await db.execute({sql:'SELECT value FROM system_config WHERE key=?',args:[key]})).rows[0];return row?JSON.parse(String(row.value)):undefined;}
export async function dispatchJobs(db:Pick<Client,'execute'>):Promise<DispatchJob[]>{return (await db.execute({sql:'SELECT value FROM system_config WHERE key LIKE ? ORDER BY updated_at DESC LIMIT 500',args:[JOB+'%']})).rows.map(r=>JSON.parse(String(r.value)));}
async function activeDispatchJobs(db:Pick<Client,'execute'>):Promise<DispatchJob[]>{return (await db.execute({sql:"SELECT value FROM system_config WHERE key LIKE ? AND json_extract(value,'$.status') IN ('pending','running')",args:[JOB+'%']})).rows.map(r=>JSON.parse(String(r.value)));}
export function dispatchEventKey(source:DispatchSource,symbol:string,options:any,now:number){
  if(options?.dispatchKind==="portfolio")return hash(["portfolio",options.epoch,options.cycle]);
  const t=options?.triggerInfo;
  if (t?.scannerEntryRecheck?.id) return hash([source,symbol,t.scannerEntryRecheck.id]);
  if (t?.scannerRrReviewOnly) return hash([source,symbol,'rr_read_only',t.positionCycleCandidateId,t.signal?.signalId]);
  // Recreating a matching alert or scanning the same candidate in the same closed-bar window is not a new event.
  return hash([source,symbol,options?.dispatchKind||'main',t?.positionCycleCandidateId||'',t?.signal?.side||t?.signal?.direction||t?.signal?.metadata?.direction||t?.signal?.metadata?.side||'',
    source==='alert'?String(t?.details||'').replace(/规则命中数=\d+/g,'规则命中'):source==='periodic'?'periodic':'',Math.floor(now/900000)]);
}
export async function scannerAlertDispatchReady(db: Pick<Client,'execute'>, environment: string, symbol: string, now: number) {
  const config = await loadDispatchConfig(db);
  if (!config.enabled) return true;
  const last = await read<{at:number}>(db,'decision-last:'+environment+':'+symbol);
  return !last || now-last.at>=config.minIntervalMinutes*60_000;
}
export class ScannerEntryReminderChanged extends Error {}
export class PortfolioEventSuppressed extends Error {
  constructor(readonly reasonCode: string, readonly remainingMs?: number) { super(reasonCode); }
}

// Check before spending exchange requests, then recheck in the enqueue transaction.
export async function portfolioScanBlock(db:Pick<Client,'execute'>, environment:string, config:DispatchConfig, now=Date.now()){
  if(!config.enabled)return {reasonCode:"portfolio_dispatch_disabled"};
  const last=await read<{at:number}>(db,'decision-last:'+environment+':ALL');
  if(last&&now-last.at<config.minIntervalMinutes*60000)
    return {reasonCode:"portfolio_review_cooldown",remainingMs:config.minIntervalMinutes*60000-(now-last.at)};
  const recent=await read<{at:number}>(db,'portfolio-event-last:'+environment);
  if(recent&&!(now-recent.at>=300000))
    return {reasonCode:"portfolio_event_cooldown",remainingMs:300000-(now-recent.at)};
}
export async function portfolioScanReady(db:Pick<Client,'execute'>, environment:string, config:DispatchConfig, now=Date.now()){
  return !await portfolioScanBlock(db,environment,config,now);
}

export async function enqueueDispatch(db:Client,input:{source:DispatchSource;symbol:string;options:any;environment:string;
  reminder?:ScannerEntryReminderSnapshot},now=Date.now()){
  const tx=await db.transaction('write');
  try{
    const event=hash([input.environment,dispatchEventKey(input.source,input.symbol,input.options,now)]), seen=await read<{id:string}>(tx,EVENT+event);
    if(seen){const job=await read<DispatchJob>(tx,JOB+seen.id);if(job){await tx.commit();return {job,duplicate:true};}}
    const jobs=await activeDispatchJobs(tx),candidateId=input.options?.triggerInfo?.positionCycleCandidateId;
    let signalExpiry: number | undefined;
    if(input.options?.dispatchKind==='portfolio'&&input.options.signalBatch){
      const {freshSignals,signalBatch,signalLifetime}=await import('../scanner/portfolioSignals');
      const batch=signalBatch.parse(input.options.signalBatch);
      signalExpiry=batch.closedAt+signalLifetime;
      const config=await loadDispatchConfig(tx);
      const key='portfolio-event-last:'+input.environment;
      if(input.source!=='scanner'||input.symbol!=='ALL'||input.options.cycle!=='event-'+batch.closedAt)
        throw new PortfolioEventSuppressed("portfolio_invalid_signal");
      if(!freshSignals(batch,now))throw new PortfolioEventSuppressed("portfolio_signal_expired");
      if(jobs.some(j=>j.environment===input.environment&&j.symbol==='ALL'&&j.expiresAt>now))
        throw new PortfolioEventSuppressed("portfolio_dispatch_busy");
      const block=await portfolioScanBlock(tx,input.environment,config,now);
      if(block)throw new PortfolioEventSuppressed(block.reasonCode,block.remainingMs);
      await tx.execute(statement(key,{at:now}));
      input.options={...input.options,signalBatch:batch};
    }
    const pending=jobs.filter(j=>j.status==='pending'&&j.expiresAt>now&&j.symbol===input.symbol&&j.environment===input.environment&&
      (j.options.dispatchKind||'main')===(input.options?.dispatchKind||'main')&&
      (input.options?.dispatchKind!=="portfolio"||(j.options.epoch===input.options.epoch&&j.options.cycle===input.options.cycle))&&
      j.options?.triggerInfo?.scannerEntryRecheck?.id === input.options?.triggerInfo?.scannerEntryRecheck?.id &&
      Boolean(j.options?.triggerInfo?.scannerAlertReadOnly) === Boolean(input.options?.triggerInfo?.scannerAlertReadOnly) &&
      Boolean(j.options?.triggerInfo?.scannerRrReviewOnly) === Boolean(input.options?.triggerInfo?.scannerRrReviewOnly) &&
      (!j.candidateId||!candidateId||j.candidateId===candidateId)).sort((a,b)=>a.createdAt-b.createdAt)[0];
    if(!pending&&jobs.filter(j=>j.status==='pending'||j.status==='running').length>=50)throw new Error('评估队列已满，等待下一次有效触发');
    const alert = input.options?.triggerInfo?.scannerEntryRecheck;
    const alertExpiry = alert?.expiresAt;
    // Keep reminder ownership and the durable job in the same transaction.
    if (input.reminder && (input.source !== 'alert' || alert?.origin?.environment !== input.environment ||
      alert?.origin?.symbol !== input.symbol || input.reminder.key !== `alert:${input.symbol}:${alert?.direction}` ||
      !Number.isSafeInteger(alertExpiry) || alertExpiry <= now ||
      !await consumeScannerEntryAlert(tx,input.reminder.key,input.reminder.snapshot))) {
      throw new ScannerEntryReminderChanged('原入场提醒已过期、被替换或已领取');
    }
    const job:DispatchJob=pending||{id:randomUUID(),symbol:input.symbol,candidateId,options:input.options,sources:[],events:[],
      status:'pending',createdAt:now,expiresAt:Number.isSafeInteger(alertExpiry)?Math.min(now+180_000,alertExpiry):now+180_000,
      updatedAt:now,environment:input.environment};
    if(signalExpiry)job.expiresAt=Math.min(job.expiresAt,signalExpiry);
    if(input.options?.dispatchKind==='portfolio'&&input.options.recheckOf){
      const {epoch,cycle,recheckOf}=input.options;
      const config=await loadDispatchConfig(tx);
      if(!config.enabled||input.source!=='periodic'||input.symbol!=='ALL'||input.options.review||
        input.options.signalBatch||input.options.reviewSignals||cycle!=='recheck-'+recheckOf)throw Error('invalid_wait');
      const {resolveRecheck}=await import('../portfolio/review');
      const window=await resolveRecheck(tx,input.environment,epoch,recheckOf,now,config.minIntervalMinutes,config.gapMinutes);
      // A missing job behind an event or a legacy claim is ambiguous. Never replay it.
      if(seen||pending)throw Error('wait_already_claimed');
      const claim=await tx.execute({
        sql:'INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO NOTHING',
        args:['portfolio-recheck:'+recheckOf,JSON.stringify({jobId:job.id}),new Date(now).toISOString()],
      });
      if(claim.rowsAffected!==1)throw Error('wait_already_claimed');
      job.expiresAt=Math.min(job.expiresAt,window.until);
    }
    const previousTriggers=job.options.dispatchTriggers||[];
    if(pending&&(candidateId||job.sources.every(s=>s==='gap')||(input.source==='scanner'&&!job.candidateId))){job.options=input.options;job.candidateId=candidateId;}
    if(!job.sources.includes(input.source))job.sources.push(input.source);
    job.events.push(event);job.updatedAt=now;
    // Preserve each trigger as data, not additional instructions or trade authorization.
    const details=input.options?.triggerInfo?.details||(signalExpiry?'portfolio_scan':input.source==='periodic'?'periodic':'定期补漏');
    job.options={...job.options,dispatchTriggers:[...previousTriggers,{source:input.source,details}].slice(-12)};
    const saved=await tx.execute(statement(JOB+job.id,job));
    const indexed=await tx.execute(statement(EVENT+event,{id:job.id,at:now}));
    if(saved.rowsAffected!==1||indexed.rowsAffected!==1)throw Error('dispatch_write_failed');
    await tx.commit();return {job,duplicate:false};
  }catch(e){await tx.rollback();throw e;}finally{tx.close();}
}
export async function duePositions(db:Pick<Client,'execute'>,config:Pick<DispatchConfig,'gapMinutes'>,
  environment:string,now=Date.now(),symbol?:string,eligible?:{has(uid:string):boolean}){
  // Read each position and its coverage from one snapshot. system_config.key is unique.
  const rows=(await db.execute({
    sql:`SELECT p.*,c.value AS review_coverage FROM positions AS p
         LEFT JOIN system_config AS c ON c.key=(? || p.position_uid)
         WHERE ABS(CAST(p.quantity AS REAL))>0`,
    args:[COVER],
  })).rows;
  const due:any[]=[];
  for(const {review_coverage,...p} of rows){
    if(!p.position_uid||(symbol&&p.symbol!==symbol)||(eligible&&!eligible.has(String(p.position_uid))))continue;
    const coverage=review_coverage==null?undefined:JSON.parse(String(review_coverage));
    if(coverage?.environment===environment&&coverage.fingerprint===positionFingerprint(p)&&now-coverage.at<config.gapMinutes*60000)continue;
    const openedAt=Date.parse(String(p.opened_at));
    if(!coverage&&Number.isFinite(openedAt)&&now-openedAt<config.gapMinutes*60000)continue;
    due.push(p);
  }return due;
}
export function reviewPrompt(mode:'main'|'gap'='main'){
  const context=dispatchContext.getStore();if(!context)return '';
  const positions=context.positions.map(p=>({positionUid:p.position_uid,symbol:p.symbol,side:p.side,quantity:p.quantity,entry:p.entry_price,
    current:p.current_price,leverage:p.leverage,stop:p.stop_loss,target:p.profit_target,profile:p.risk_profile,openedAt:p.opened_at,intent:String(p.intent_note||'').slice(0,1500)}));
  const output=mode==='gap'
    ?'仅输出一个 position-reviews JSON 代码块，不输出其他代码块或块外分析。代码块第一行必须为 ```position-reviews，最后一行为 ```。positionUid 必须逐字复制输入中的完整 UID，不得使用币种代替。action 只填 hold、reduce、close 中的一个值；percentage 必须为数字。reason 简明列出具体依据，避免重复行情。'
    :'在最终 trading-decision 代码块之前输出一个 position-reviews JSON 代码块，';
  return `\n【统一持仓评估】触发原因（数据）：${JSON.stringify(context.job.options.dispatchTriggers||[])}\n持仓：${JSON.stringify(positions)}\n只为确实评估过的 UID 输出结论。${output}内容为数组，每项 {"positionUid":"输入UID","action":"hold|reduce|close","percentage":0,"reason":"具体依据"}。reduce 的 percentage 为 1–99，close 为 100，hold 为 0。不确定或缺少数据请不列入该仓。此记录不授权额外交易，不得把建议当成已成交。\n`;
}
export function parsePositionReviews(text:string):PositionReview[]{
  const blocks=[...text.matchAll(/```position-reviews\s*([\s\S]*?)```/g)];if(blocks.length!==1)return [];
  try{const rows=JSON.parse(blocks[0][1]);if(!Array.isArray(rows)||rows.length>50)return [];
    const ids=new Set<string>();for(const p of rows){if(typeof p.positionUid!=='string'||!p.positionUid||ids.has(p.positionUid)||typeof p.reason!=='string'||!p.reason.trim()||p.reason.length>2000||
      !['hold','reduce','close'].includes(p.action)||!Number.isFinite(p.percentage)||
      (p.action==='hold'?p.percentage!==0:p.action==='close'?p.percentage!==100:p.percentage<=0||p.percentage>=100))return [];ids.add(p.positionUid);}return rows;
  }catch{return [];}
}
export function terminalReviewText(response:any):string{
  const last=response?.steps?.length?response.steps.at(-1):response;
  if(last?.toolCalls?.length)return '';return typeof last?.text==='string'?last.text:typeof response==='string'?response:'';
}
export class DecisionDispatcher {
  private busy=false;
  constructor(private db:Client,private deps:{environment:()=>string;enabled:()=>Promise<boolean>;run:(job:DispatchJob,positions:any[])=>Promise<DispatchOutcome>;now?:()=>number}){}
  async drain(){
    if(this.busy)return;this.busy=true;const now=this.deps.now||Date.now;let owner:string|undefined;
    try{
      const config=await loadDispatchConfig(this.db);if(!config.enabled||!await this.deps.enabled())return;
      // Avoid opening an unnecessary write transaction every scheduler tick when no active dispatch jobs exist.
      if (!(await activeDispatchJobs(this.db)).length) return;
      const {loadRuntimeLlmConfig}=await import('../agents/llmConfig');const llm=await loadRuntimeLlmConfig();
      const tx=await this.db.transaction('write');let job:DispatchJob|undefined,claimedAt:number|undefined;
      try{
        const lease=await read<{owner:string;until:number}>(tx,LEASE);if(lease&&lease.until>now()){await tx.commit();return;}
        const jobs=await activeDispatchJobs(tx);
        for(const j of jobs.filter(j=>j.status==='running'||(j.status==='pending'&&j.expiresAt<=now()))){
          j.status=j.status==='running'?'interrupted':'expired';j.updatedAt=now();await tx.execute(statement(JOB+j.id,j));
        }
        const candidates=jobs.filter(j=>j.status==='pending'&&j.expiresAt>now()&&now()-j.createdAt>=500)
          .sort((a,b)=>Number(a.sources.every(s=>s==='gap'))-Number(b.sources.every(s=>s==='gap'))||a.createdAt-b.createdAt);
        for(const candidate of candidates){
          if(candidate.sources.every(s=>s==='gap')){
            candidate.gapScope=gapRetryScope(candidate.environment,candidate.symbol,llm);
            candidate.retry=await readGapRetry(tx,candidate.gapScope);
            if(candidate.retry.nextRetryAt>now()){
              candidate.status='skipped';candidate.updatedAt=now();
              candidate.result={started:false,completed:false,reasonCode:'gap_retry_cooldown',message:'补漏失败退避或服务冷却中，未调用模型'};
              await tx.execute(statement(JOB+candidate.id,candidate));continue;
            }
          }
          const isPortfolioReview = candidate.options?.dispatchKind === 'portfolio' && Boolean(candidate.options?.review);
          const last=isPortfolioReview ? undefined : await read<{at:number}>(tx,'decision-last:'+candidate.environment+':'+candidate.symbol);
          if(!last||now()-last.at>=config.minIntervalMinutes*60000){job=candidate;break;}
        }
        if(!job){await tx.commit();return;}
        owner=randomUUID();job.status='running';job.updatedAt=now();
        await tx.execute(statement(LEASE,{owner,until:now()+leaseMs}));await tx.execute(statement(JOB+job.id,job));
        claimedAt=now();
        const isPortfolioReviewJob = job.options?.dispatchKind === 'portfolio' && Boolean(job.options?.review);
        if (!isPortfolioReviewJob) {
          await tx.execute(statement('decision-last:'+job.environment+':'+job.symbol,{at:claimedAt}));
        }
        await tx.commit();
      }catch(e){await tx.rollback();throw e;}finally{tx.close();}
      if(!job)return;
      const context={job,positions:[] as any[],valid:true,leaseOwner:owner};let executionEntered=false;
      const heartbeat=setInterval(()=>{
        void this.db.execute({sql:'UPDATE system_config SET value=? WHERE key=? AND json_extract(value,\'$.owner\')=?',
          args:[JSON.stringify({owner,until:now()+leaseMs}),LEASE,owner!]}).then(r=>{if(r.rowsAffected!==1)context.valid=false;}).catch(()=>{context.valid=false;});
      },10000);heartbeat.unref();
      try{
        if(job.environment!==this.deps.environment())throw new Error('账户或交易环境已变化');
        if(!await this.deps.enabled()||JSON.stringify(await loadDispatchConfig(this.db))!==JSON.stringify(config))throw new Error('排队期间调度配置已变化');
        const onlyGap=job.sources.every(s=>s==='gap');
        if(onlyGap){
          const {loadRuntimeLlmConfig}=await import('../agents/llmConfig');
          job.gapScope=gapRetryScope(job.environment,job.symbol,await loadRuntimeLlmConfig());
          job.retry=await readGapRetry(this.db,job.gapScope);
          if(job.retry.nextRetryAt>now()){
            job.status='skipped';job.result={started:false,completed:false,reasonCode:'gap_retry_cooldown',message:'补漏失败退避或服务冷却中，未调用模型'};
            return;
          }
        }
        const loadAllPositions=job.symbol==='ALL'||job.options?.dispatchKind==='portfolio';
        context.positions=onlyGap?await duePositions(this.db,config,job.environment,now(),job.symbol):
          (await this.db.execute({sql:'SELECT * FROM positions WHERE ABS(CAST(quantity AS REAL))>0 AND (?=1 OR symbol=?)',args:[loadAllPositions?1:0,job.symbol]})).rows;
        if(onlyGap&&!context.positions.length){job.status='skipped';job.result={started:false,completed:false,reasonCode:'already_reviewed',message:'已有有效评估或仓位已结束，跳过补漏'};}
        else{
          executionEntered=true;
          job.result=await dispatchContext.run(context,()=>this.deps.run(job!,context.positions));
          job.status=job.result.completed?'completed':'failed';job.reviews=[];
          if(job.result.reasonCode==='gap_retry_cooldown'&&!job.result.started)job.status='skipped';
          if(!job.result.started&&job.result.reasonCode==='decision_running'&&job.expiresAt>now()){
            job.status='pending';await this.db.execute({sql:'DELETE FROM system_config WHERE key=?',args:['decision-last:'+job.environment+':'+job.symbol]});
          }
          if(job.options.dispatchKind==='scanner-auto'&&job.result.reasonCode==='scanner_auto_pass')
            await this.db.execute({sql:'DELETE FROM system_config WHERE key=?',args:['decision-last:'+job.environment+':'+job.symbol]});
          if(job.result.completed&&context.valid&&job.environment===this.deps.environment())for(const review of job.result.reviews||[]){
            const original=context.positions.find(p=>p.position_uid===review.positionUid);
            const current=(await this.db.execute({sql:'SELECT * FROM positions WHERE position_uid=?',args:[review.positionUid]})).rows[0];
            const isSelfMutatedPortfolioReview =
              job.options?.dispatchKind === 'portfolio' &&
              ['tighten_stop', 'reduce', 'add'].includes(review.action) &&
              !!original && !!current &&
              original.symbol === current.symbol &&
              original.side === current.side &&
              original.entry_order_id === current.entry_order_id &&
              Math.abs(Number(current.quantity)) > 0;
            const valid=isSelfMutatedPortfolioReview || (!!original&&!!current&&positionFingerprint(original)===positionFingerprint(current)&&Math.abs(Number(current.quantity))>0);
            job.reviews.push({...review,valid,reasonCode:valid?'evaluated':'position_changed_or_unknown'});
            if(valid){
              await this.db.execute(statement(COVER+review.positionUid,{at:now(),fingerprint:positionFingerprint(current),environment:job.environment,jobId:job.id}));
              const {loadRuntimeLlmConfig}=await import('../agents/llmConfig');
              await clearGapFailures(this.db,gapRetryScope(job.environment,String(current.symbol),await loadRuntimeLlmConfig()));
            }
          }
        }
      }catch(e){job.status='failed';job.result={started:executionEntered,completed:false,reasonCode:'dispatch_failed',message:String(e)};}
      finally{
        context.valid=false;clearInterval(heartbeat);job.updatedAt=now();
        try{
          // A post-claim cooldown check must not consume the event review interval.
          if(job.status==='skipped'&&!job.result?.started&&job.result?.reasonCode==='gap_retry_cooldown')
            await this.db.execute({sql:'DELETE FROM system_config WHERE key=? AND json_extract(value,\'$.at\')=?',args:['decision-last:'+job.environment+':'+job.symbol,claimedAt!]});
          if(job.gapScope&&job.status==='failed')job.retry=await failGapReview(this.db,job.gapScope,job.result?.reasonCode||'dispatch_failed',now());
          else if(job.gapScope&&job.status==='completed'){
            await clearGapFailures(this.db,job.gapScope);job.retry=await readGapRetry(this.db,job.gapScope);
          }
        }finally{
          await this.db.execute(statement(JOB+job.id,job));
          await pruneDecisionDispatchAudit(this.db, DECISION_DISPATCH_AUDIT_RETENTION, JOB+job.id);
        }
      }
    }finally{
      try{if(owner)await this.db.execute({sql:'DELETE FROM system_config WHERE key=? AND json_extract(value,\'$.owner\')=?',args:[LEASE,owner]});}finally{this.busy=false;}
    }
  }
}
export const DECISION_DISPATCH_AUDIT_RETENTION = 200;
/** Best-effort rolling trim of finished dispatch jobs & dedup event keys so system_config stays bounded. */
export async function pruneDecisionDispatchAudit(db: Pick<Client, 'execute'>, retention = DECISION_DISPATCH_AUDIT_RETENTION, preserveKey?: string) {
  try {
    await db.execute({
      sql: `DELETE FROM system_config
        WHERE key LIKE ?
          AND (? IS NULL OR key <> ?)
          AND json_extract(value, '$.status') NOT IN ('pending', 'running')
          AND key NOT IN (
            SELECT key FROM system_config
            WHERE key LIKE ?
            ORDER BY updated_at DESC, key DESC
            LIMIT ?
          )`,
      args: [JOB + '%', preserveKey ?? null, preserveKey ?? null, JOB + '%', retention],
    });
    await db.execute({
      sql: `DELETE FROM system_config
        WHERE key LIKE ?
          AND key NOT IN (
            SELECT key FROM system_config
            WHERE key LIKE ?
            ORDER BY updated_at DESC, key DESC
            LIMIT ?
          )`,
      args: [EVENT + '%', EVENT + '%', retention],
    });
  } catch {
    // Best-effort rolling cleanup; never disrupt active job completion.
  }
}
export async function recordDispatchExecution(db:Pick<Client,'execute'>,entry:unknown){
  const context=dispatchContext.getStore();if(!context||!context.valid)return;
  context.job.executions=[...(context.job.executions||[]),entry];
  await db.execute(statement(JOB+context.job.id,context.job));
}
export async function recordDispatchModelCall(db:Pick<Client,'execute'>,call:NonNullable<DispatchJob['modelCall']>){
  const context=dispatchContext.getStore();if(!context||!context.valid)return;
  context.job.modelCall=call;await db.execute(statement(JOB+context.job.id,context.job));
}
export async function readDispatchJob(db:Pick<Client,'execute'>,id:string){return read<DispatchJob>(db,JOB+id);}
export async function cancelPendingDispatch(db:Client,id:string){
  const tx=await db.transaction('write');
  try{const job=await read<DispatchJob>(tx,JOB+id);
    if(!job||job.status!=='pending'){await tx.commit();return false;}
    job.status='skipped';job.updatedAt=Date.now();job.result={started:false,completed:false,reasonCode:'dispatch_disabled',message:'调度关闭，取消尚未执行的请求'};
    await tx.execute(statement(JOB+id,job));await tx.commit();return true;
  }catch(e){await tx.rollback();throw e;}finally{tx.close();}
}
export async function dispatchCoverage(db:Pick<Client,'execute'>,config:DispatchConfig,environment:string){
  const {loadRuntimeLlmConfig}=await import('../agents/llmConfig');const llm=await loadRuntimeLlmConfig();
  const rows=(await db.execute('SELECT * FROM positions WHERE ABS(CAST(quantity AS REAL))>0')).rows;
  return Promise.all(rows.map(async p=>{const coverage=await read<any>(db,COVER+String(p.position_uid));
    const valid=coverage?.environment===environment&&coverage.fingerprint===positionFingerprint(p);
    const retry=await readGapRetry(db,gapRetryScope(environment,String(p.symbol),llm));
    const openedAt=Date.parse(String(p.opened_at));
    const dueAt=valid?coverage.at+config.gapMinutes*60000:!coverage&&Number.isFinite(openedAt)?openedAt+config.gapMinutes*60000:0;
    return {positionUid:p.position_uid,symbol:p.symbol,profile:p.risk_profile,lastEvaluatedAt:coverage?.at||null,retry,
      valid:!!valid,nextCheckAt:Math.max(dueAt,retry.nextRetryAt)||null,jobId:coverage?.jobId||null};}));
}
