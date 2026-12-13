/** Local-only aggregation of the long-running testnet probe, including rejected samples. */
import {readFileSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const input=process.argv[2],output=process.argv[3];assert(input&&output,'Input and output paths required');
const r=JSON.parse(readFileSync(input,'utf8').replace(/^\uFEFF/,''));
const distribution=(values:number[])=>{
  const v=values.filter(Number.isFinite).sort((a,b)=>a-b);
  return {count:v.length,p50Ms:v[Math.ceil(v.length*.5)-1]??null,p95Ms:v[Math.ceil(v.length*.95)-1]??null,
    p99Ms:v[Math.ceil(v.length*.99)-1]??null,maxMs:v.at(-1)??null};
};
const classify=(s:any)=>s.ok?'ready':/价差|深度|偏离|成本|盈亏比/.test(s.error)?'market_or_cost_rejected':
  /过期|超时|时效/.test(s.error)?'timing_rejected':'other_rejected';
const phaseSummary=(phase:string)=>{
  const samples=r.samples.filter((s:any)=>s.phase===phase);
  const requests=(s:any)=>r.requestSources.filter((v:any)=>v.source==='probe'&&v.startedAt>=s.preparationStartedAt&&v.startedAt<s.startedAt+s.durationMs);
  const latency=(stage:string)=>r.latency.samples.filter((v:any)=>v.stage===stage&&samples.some((s:any)=>v.startedAt>=s.startedAt&&v.startedAt<s.startedAt+s.durationMs));
  return {phase,count:samples.length,counts:Object.fromEntries(['ready','market_or_cost_rejected','timing_rejected','other_rejected'].map(c=>[c,samples.filter((s:any)=>classify(s)===c).length])),
    duration:distribution(samples.map((s:any)=>s.durationMs)),preparation:distribution(samples.map((s:any)=>s.preparationMs)),
    quoteAge:distribution(samples.filter((s:any)=>s.ok).map((s:any)=>s.quoteAgeAtWouldSendMs)),
    signalAge:distribution(samples.filter((s:any)=>s.ok).map((s:any)=>s.signalAgeAtWouldSendMs)),
    account:distribution(latency('account_query').filter((s:any)=>s.ok).map((s:any)=>s.durationMs)),
    positions:distribution(latency('positions_force_refresh').filter((s:any)=>s.ok).map((s:any)=>s.durationMs)),
    retries:samples.filter((s:any)=>requests(s).filter((v:any)=>v.path==='/fapi/v1/symbolConfig').length>1).map((s:any)=>s.round),
    rejected:samples.filter((s:any)=>!s.ok).map((s:any)=>({round:s.round,reason:s.error,durationMs:s.durationMs}))};
};
const groups=[...new Set(r.limiterSamples.map((s:any)=>s.group))];
const sources=[...new Set(r.requestSources.map((s:any)=>s.source))];
const summary={generatedAt:new Date().toISOString(),source:input,requestedRounds:r.rounds,completedRounds:r.samples.length,
  elapsedMs:r.samples.length?r.samples.at(-1).startedAt+r.samples.at(-1).durationMs-r.samples[0].startedAt:0,
  gapMs:r.gapMs,phases:['isolated','services'].map(phaseSummary),
  limiter:groups.map(group=>({group,...distribution(r.limiterSamples.filter((s:any)=>s.group===group).map((s:any)=>s.waitMs))})),
  sources:sources.map(source=>({source,requests:r.requestSources.filter((s:any)=>s.source===source).length})),
  network:r.latency.summary.filter((s:any)=>/^(GET|POST)/.test(s.stage)),
  service:r.service?{origin:r.service.origin,scannerBeforeStop:r.service.stats,scannerAfterStop:r.service.stoppedStats,
    apiCount:r.service.apiSamples.length,apiFailures:r.service.apiSamples.filter((s:any)=>s.error||s.status!==200),
    apiLatency:distribution(r.service.apiSamples.map((s:any)=>s.durationMs))}:null,
  eventLoop:r.eventLoop,blockedProbePosts:r.blockedPosts,
  exchangeWrites:r.transport.filter((s:any)=>s.method!=='GET').length,
  outstanding:{network:r.activeNetwork,limiter:r.activeLimiter},
  limitations:['readiness_only_no_actual_exchange_orders','injected_signal_not_full_open_tool',
    'same_process_real_scanner_risk_api_but_no_LLM_or_optional_schedulers','BTC_ETH_whitelist_not_full_market_execution',
    'sequential_phases_not_controlled_network_AB','sample_percentiles_not_long_term_SLA']};
writeFileSync(output,JSON.stringify(summary,null,2));
console.log(JSON.stringify({elapsedMinutes:summary.elapsedMs/60000,phases:summary.phases,limiter:summary.limiter,
  sources:summary.sources,apiCount:summary.service?.apiCount,apiFailures:summary.service?.apiFailures,
  writes:summary.exchangeWrites,outstanding:summary.outstanding},null,2));
