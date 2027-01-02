import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createClient} from '@libsql/client';
import {CREATE_TABLES_SQL} from '../../src/database/schema';
import {DecisionDispatcher,DISPATCH_DEFAULTS,dispatchContext,dispatchPositionGuard,dispatchCallGuard,dispatchEventKey,dispatchJobs,
  duePositions,enqueueDispatch,loadDispatchConfig,saveDispatchConfig,validateDispatchConfig,parsePositionReviews,
  positionFingerprint,terminalReviewText,reviewPrompt,dispatchCoverage,cancelPendingDispatch,readDispatchJob} from '../../src/services/decisionDispatch';

async function main(){
  const url=`file:${join(mkdtempSync(join(tmpdir(),'decision-dispatch-')),'test.db').replaceAll('\\','/')}`;
  process.env.DATABASE_URL=url;
  const db=createClient({url}),peer=createClient({url});await db.executeMultiple(CREATE_TABLES_SQL);
  let now=Date.now();const environment='fixture:testnet:account';
  const config={...DISPATCH_DEFAULTS,enabled:true,gapMinutes:60,minIntervalMinutes:1};
  assert.deepEqual(await loadDispatchConfig(db),DISPATCH_DEFAULTS);
  await saveDispatchConfig(db,config);
  assert.throws(()=>validateDispatchConfig({gapMinutes:1,minIntervalMinutes:2}));
  assert.throws(()=>validateDispatchConfig({executeGapExits:'true'}));
  await db.execute({sql:"INSERT INTO positions(position_uid,symbol,side,quantity,entry_price,current_price,leverage,entry_order_id,opened_at,stop_loss,risk_profile,liquidation_price,unrealized_pnl) VALUES('p1','BTC','long',2,100,101,2,'entry',?,90,'medium_term',50,2)",args:[new Date(now-7200000).toISOString()]});
  const original=(await db.execute("SELECT * FROM positions WHERE position_uid='p1'")).rows[0];
  const submit=(source:'scanner'|'alert'|'gap',symbol='BTC',candidateId?:string)=>enqueueDispatch(db,{source,symbol,environment,options:{triggerInfo:{symbol,details:'threshold=101',positionCycleCandidateId:candidateId}}},now);
  const gap=await submit('gap');const alert=await submit('alert');const scanner=await submit('scanner','BTC','candidate-a');
  assert.equal(gap.job.id,scanner.job.id);assert.equal(alert.job.id,scanner.job.id);
  assert.deepEqual(scanner.job.sources,['gap','alert','scanner']);assert.equal(scanner.job.candidateId,'candidate-a');
  assert.deepEqual(scanner.job.options.dispatchTriggers.map((t:any)=>t.source),['gap','alert','scanner'],'Promotion must retain all merged trigger evidence');
  assert.equal((await submit('scanner','BTC','candidate-a')).duplicate,true);
  const other=await submit('scanner','BTC','candidate-b');assert.notEqual(other.job.id,scanner.job.id,'Distinct candidate ownership must not merge');
  assert.equal(dispatchEventKey('alert','BTC',{triggerInfo:{details:'same'}},now),dispatchEventKey('alert','BTC',{triggerInfo:{details:'same'}},now+1));
  let calls=0,release!:()=>void,entered!:()=>void;
  const reached=new Promise<void>(r=>entered=r),wait=new Promise<void>(r=>release=r);
  const runner=new DecisionDispatcher(db,{environment:()=>environment,enabled:async()=>true,now:()=>now,run:async(job,positions)=>{
    calls++;assert.equal(positions.length,1);assert(reviewPrompt().includes('p1'));assert.equal(dispatchPositionGuard(original),undefined);
    assert(dispatchPositionGuard({...original,quantity:1}));assert(dispatchPositionGuard({...original,stop_loss:95}));
    assert.notEqual(positionFingerprint(original),positionFingerprint({...original,intent_note:'changed'}));
    entered();await wait;return {started:true,completed:true,reasonCode:'ok',message:'ok',reviews:[{positionUid:'p1',action:'hold',percentage:0,reason:'趋势保持'}]};
  }});
  now+=1000;const running=runner.drain();await reached;
  const second=new DecisionDispatcher(peer,{environment:()=>environment,enabled:async()=>true,now:()=>now,run:async()=>{throw new Error('Must not overlap');}});
  await second.drain();assert.equal(calls,1,'Durable lease excludes a second worker');
  const activeJob=(await dispatchJobs(db)).find(j=>j.status==='running')!;
  assert.equal(await cancelPendingDispatch(peer,activeJob.id),false,'Disabling must not relabel an in-flight decision as never started');
  const during=await submit('alert','ETH');assert.notEqual(during.job.id,scanner.job.id);
  release();await running;
  const cancelled=await submit('alert','CANCEL');assert.equal(await cancelPendingDispatch(db,cancelled.job.id),true);
  assert.equal((await dispatchJobs(db)).find(j=>j.id===cancelled.job.id)?.status,'skipped');
  let reads=0;
  const measured={execute:async (query:Parameters<typeof db.execute>[0])=>{reads++;return db.execute(query);}};
  assert.equal((await duePositions(measured,config,environment,now,undefined,new Set(['p1']))).length,0,'Explicit UID conclusion covers only unchanged exposure');
  assert.equal(reads,1,'Gap polling must fetch positions and their review coverage in one read');
  assert.equal((await dispatchCoverage(db,config,environment))[0].valid,true);
  // A cooldown on BTC must not block a ready ETH task at the head of the same queue.
  now+=1000;let next='';const drain=new DecisionDispatcher(db,{environment:()=>environment,enabled:async()=>true,now:()=>now,run:async job=>{
    next=job.symbol;return {started:true,completed:true,reasonCode:'ok',message:'no positions',reviews:[]};}});
  await drain.drain();assert.equal(next,'ETH');
  now+=61000;await drain.drain();assert.equal(next,'BTC');
  const freshGap=await enqueueDispatch(db,{source:'gap',symbol:'BTC',environment,options:{}},now+900000);
  now+=901000;await drain.drain();assert.equal((await dispatchJobs(db)).find(j=>j.id===freshGap.job.id)?.status,'skipped','Fresh coverage skips pending gap');
  await db.execute("UPDATE positions SET stop_loss=95 WHERE position_uid='p1'");
  const changed=await duePositions(db,config,environment,now);
  assert.equal(changed.length,1,'Stop changes invalidate old coverage');
  assert.deepEqual({...changed[0]},{...original,stop_loss:95},'Only the position itself can be exposed to the dispatcher');
  assert.equal((await duePositions(db,config,environment,now,undefined,new Set(['p2']))).length,0);
  assert.equal((await duePositions(db,config,environment,now,'ETH')).length,0);
  assert.equal((await duePositions(db,config,'another-account',now)).length,1);
  // A model may return success without a per-position conclusion; that must not suppress the next gap.
  assert.equal((await dispatchCoverage(db,config,environment))[0].valid,false);
  const text='```position-reviews\n[{"positionUid":"p1","action":"hold","percentage":0,"reason":"ok"}]\n```';
  assert.equal(parsePositionReviews(text).length,1);assert.equal(parsePositionReviews(text+text).length,0);
  assert.equal(parsePositionReviews(text.replace('"hold"','"open"')).length,0);
  assert.equal(parsePositionReviews(text.replace('"percentage":0','"percentage":101')).length,0);
  assert.equal(terminalReviewText({text,steps:[{text},{text:'',toolCalls:[{}]}]}),'');
  assert(dispatchContext.run({job:scanner.job,positions:[original],valid:false},()=>dispatchCallGuard()));
  const expired=await enqueueDispatch(db,{source:'alert',symbol:'OLD',environment,options:{}},now);
  now+=181000;await drain.drain();assert.equal((await dispatchJobs(db)).find(j=>j.id===expired.job.id)?.status,'expired');
  // Restart evidence is marked interrupted; no potentially executed tool is replayed.
  const interrupted={...expired.job,id:'crashed',status:'running'};
  await db.execute({sql:"INSERT INTO system_config(key,value,updated_at) VALUES('audit:decision-dispatch:crashed',?,datetime('now'))",args:[JSON.stringify(interrupted)]});
  await drain.drain();assert.equal((await dispatchJobs(db)).find(j=>j.id==='crashed')?.status,'interrupted');
  const accountA=await enqueueDispatch(db,{source:'alert',symbol:'ACCOUNT',environment,options:{}},now);
  const accountB=await enqueueDispatch(db,{source:'alert',symbol:'ACCOUNT',environment:'other-account',options:{}},now);
  assert.equal(accountB.duplicate,false,'Matching events in different accounts must not suppress each other');
  assert.notEqual(accountA.job.id,accountB.job.id);
  await cancelPendingDispatch(db,accountA.job.id);await cancelPendingDispatch(db,accountB.job.id);
  const hidden=await submit('alert','HIDDEN');
  await db.batch(Array.from({length:501},(_,i)=>({sql:'INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)',args:[
    `audit:decision-dispatch:history-${i}`,JSON.stringify({...expired.job,id:`history-${i}`,status:'completed'}),'2099-01-01T00:00:00.000Z']})),'write');
  assert(!(await dispatchJobs(db)).some(j=>j.id===hidden.job.id),'Fixture must bury the active task below the history page');
  assert.equal((await submit('alert','HIDDEN')).duplicate,true);
  const hiddenMerge=await submit('scanner','HIDDEN');assert.equal(hiddenMerge.job.id,hidden.job.id,'Merging must see all active jobs');
  now+=1000;
  const throwing=new DecisionDispatcher(db,{environment:()=>environment,enabled:async()=>true,now:()=>now,run:async()=>{throw new Error('Failure after execution entered');}});
  await throwing.drain();
  const failed=await readDispatchJob(db,hidden.job.id);
  assert.equal(failed?.status,'failed','Active jobs must execute even when history is longer than 500 rows');
  assert.equal(failed?.result?.started,true,'A failure after entering execution is not evidence that no work started');
  const {createDecisionDispatchRoutes}=await import('../../src/api/decisionDispatchRoutes');
  const app=createDecisionDispatchRoutes(c=>c.req.header('Authorization')==='Bearer test'?undefined:c.json({success:false},403),db);
  assert.equal((await app.request('http://localhost/')).status,403);
  assert.equal((await app.request('http://localhost/',{method:'PUT',headers:{Authorization:'Bearer test','Content-Type':'application/json'},body:JSON.stringify({gapMinutes:0})})).status,400);
  const result=await (await app.request('http://localhost/',{headers:{Authorization:'Bearer test'}})).json() as any;
  assert(result.success);assert(result.jobs.length);assert.equal(result.positions[0].positionUid,'p1');
  // Portfolio self-mutating review actions (tighten_stop / reduce / add) must refresh coverage with the new fingerprint
  const pfJob=await enqueueDispatch(db,{source:'periodic',symbol:'ALL',environment,options:{dispatchKind:'portfolio',epoch:'ep1',cycle:'c1'}},now+100000);
  now+=101000;
  const pfRunner=new DecisionDispatcher(db,{environment:()=>environment,enabled:async()=>true,now:()=>now,run:async()=>{
    await db.execute("UPDATE positions SET stop_loss=98 WHERE position_uid='p1'");
    return {started:true,completed:true,reasonCode:'portfolio_review',message:'ok',reviews:[{positionUid:'p1',action:'tighten_stop',reason:'intact'}]};
  }});
  await pfRunner.drain();
  const covAfterTighten=(await dispatchCoverage(db,config,environment)).find(c=>c.positionUid==='p1');
  assert.equal(covAfterTighten?.valid,true,'Portfolio tighten_stop must update coverage fingerprint');
  assert.equal((await readDispatchJob(db,pfJob.job.id))?.reviews?.[0]?.reasonCode,'evaluated');
  // Portfolio alert review with a single or multi-symbol focus must load all active positions so non-first symbols (e.g. UB alongside BTC/BSB) pass dispatchPositionGuard and refresh coverage.
  await db.execute({sql:"INSERT INTO positions(position_uid,symbol,side,quantity,entry_price,current_price,leverage,entry_order_id,opened_at,stop_loss,risk_profile,liquidation_price,unrealized_pnl) VALUES('ub-1','UB','short',12871,0.07648,0.07205,2,'ub-entry',?,0.07639,'medium_term',0.11,57)",args:[new Date(now-7200000).toISOString()]});
  const ubRow=(await db.execute("SELECT * FROM positions WHERE position_uid='ub-1'")).rows[0];
  const pfAlertJob=await enqueueDispatch(db,{source:'alert',symbol:'BTC',environment,options:{dispatchKind:'portfolio',review:'alert',focusSymbols:['BTC','UB'],epoch:'ep1',cycle:'alert-1-BTC-UB'}},now+200000);
  now+=201000;
  let alertPositionsCount=0;
  const pfAlertRunner=new DecisionDispatcher(db,{environment:()=>environment,enabled:async()=>true,now:()=>now,run:async(_job,positions)=>{
    alertPositionsCount=positions.length;
    assert.equal(dispatchPositionGuard(ubRow),undefined,'Portfolio alert review must include non-first symbol in dispatchContext.positions');
    await db.execute("UPDATE positions SET quantity=9653 WHERE position_uid='ub-1'");
    return {started:true,completed:true,reasonCode:'portfolio_review',message:'ok',reviews:[{positionUid:'ub-1',action:'reduce',percentage:25,reason:'portfolio_profit_take'}]};
  }});
  await pfAlertRunner.drain();
  assert.equal(alertPositionsCount,2,'Portfolio alert review must load full active position book');
  const ubCov=(await dispatchCoverage(db,config,environment)).find(c=>c.positionUid==='ub-1');
  assert.equal(ubCov?.valid,true,'Portfolio alert reduce on non-first symbol must refresh coverage fingerprint');
  assert.equal((await readDispatchJob(db,pfAlertJob.job.id))?.reviews?.[0]?.reasonCode,'evaluated');
  peer.close();db.close();console.log('PASS unified dispatch merging, dedup, cross-worker lease, candidate isolation, cooldown fairness, gap coverage, stale positions, crash recovery and authenticated API');
}
main().catch(e=>{console.error(e);process.exitCode=1;});
