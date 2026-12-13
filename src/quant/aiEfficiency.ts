import type { Client } from '@libsql/client';
import { createHash } from 'node:crypto';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { LLM_TOKEN_FIELDS, normalizeLlmUsage, type LlmTokenField } from '../utils/llmUsage';
import { summarizeQuantAiCadence } from './aiCadence';

type Row = Record<string, any>;
function parse(value: unknown): any {
  try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return null; }
}
const label = (value: unknown) => typeof value === 'string' && value.length ? value : 'unknown';
const number = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
type Call = { chain: string; model: string; environment: string; execution: string; provider: string; endpointHash: string;
  protocol: number | null; scope: string; usage: unknown; status: string; complete: boolean | null; duration: number | null };
type Tokens = Record<LlmTokenField, { tokens: number | null; reportedCalls: number; overflow: boolean }>;

export async function summarizeAiEfficiency(quant: Row[], decisions: Row[], portfolio: Row[] = []) {
  const calls: Call[] = [];
  let malformedDecisionRows = 0, decisionRowsWithoutCall = 0, multipleCallsPerDecision = 0;
  let processed = 0;
  for (const row of quant) {
    if(++processed%32===0)await yieldLoop();
    const usage = parse(row.usage_json);
    calls.push({ chain: 'quant_selector', model: label(row.model), environment: label(row.environment), execution: label(row.execution),
      provider: label(row.provider), endpointHash: /^[a-f0-9]{64}$/.test(String(row.endpoint_hash)) ? row.endpoint_hash : 'unknown',
      protocol: number(row.protocol) ? row.protocol : null, scope: label(usage?.scope), usage,
      status: label(row.status), complete: null,
      duration: number(row.created_at) && number(row.completed_at) && row.completed_at >= row.created_at ? row.completed_at-row.created_at : null });
  }
  for (const row of portfolio) {
    if(++processed%32===0)await yieldLoop();
    const usage=parse(row.usage);
    calls.push({chain:'portfolio',model:label(row.model),environment:label(row.environment),
      execution:label(row.environment?.split(':')[1]),provider:'unknown',endpointHash:'unknown',
      protocol:null,scope:label(usage?.scope),usage,status:label(usage?.finishReason),
      complete:usage?.finishReason ? usage.finishReason==='stop' : null,
      duration:number(usage?.latencyMs)?usage.latencyMs:null});
  }
  for (const row of decisions) {
    if(++processed%32===0)await yieldLoop();
    const actions = parse(row.actions_taken);
    if (!Array.isArray(actions)) { malformedDecisionRows++; continue; }
    const generated = actions.filter(action => ['agent.generateText','agent.finalizeDecision'].includes(action?.toolName));
    if (!generated.length) decisionRowsWithoutCall++;
    if (generated.length > 1) multipleCallsPerDecision++;
    for (const action of generated) {
      if(calls.length>=20000)throw new Error('ai_efficiency_window_too_large');
      const output = action.output || {}, input = action.input || {};
      const identity=action.callIdentity;
      const attributed=identity?.version===1&&identity.environmentBasis==='configured_at_call_start'&&
        /^(binance|okx|gate):(testnet|live):([a-f0-9]{24}|unconfigured)$/.test(String(identity.environment))&&
        identity.environment.split(':')[1]===identity.execution&&/^[a-f0-9]{64}$/.test(String(identity.endpointHash));
      let provider='unknown';
      if(attributed)try{const url=new URL(identity.provider);if(['https:','http:'].includes(url.protocol)&&url.origin===identity.provider)provider=url.origin;}catch{}
      const recovery = action.toolName === 'agent.finalizeDecision';
      const recoveryAudit = generated.find(item=>item.toolName==='agent.finalizeDecision')?.output;
      calls.push({ chain: recovery ? 'main_decision_recovery' : 'main_trading_agent', model: label(input.model), environment: attributed?identity.environment:'unknown',
        execution:attributed?identity.execution:'unknown',provider,
        endpointHash:attributed?identity.endpointHash:typeof input.baseUrl === 'string' ? hash(input.baseUrl) : 'unknown', protocol: null,
        scope: output.usage?.scope ? label(output.usage.scope) : 'legacy_scope_unknown', usage: output.usage,
        status: action.isError === true ? 'error' : action.isError === false ? 'returned' : 'unknown',
        complete: recovery ? typeof output.status === 'string' ? output.status === 'recovered' : null :
          generated.filter(item=>item.toolName==='agent.generateText').length === 1 && typeof recoveryAudit?.initial?.complete === 'boolean'
            ? recoveryAudit.initial.complete : generated.length === 1 && (row.completion === 0 || row.completion === 1) ? row.completion === 1 : null,
        duration: number(output.durationMs) ? output.durationMs : null });
    }
  }
  const groups = new Map<string, { identity: Omit<Call,'usage'|'status'|'complete'|'duration'>; calls: number; statuses: Record<string,number>;
    complete: number; incomplete: number; unknownCompletion: number; durations: number[]; tokens: Tokens }>();
  for (let i=0; i<calls.length; i++) {
    if (i%64===0) await yieldLoop();
    const { usage, status, complete, duration, ...identity } = calls[i], key = JSON.stringify(identity);
    let group = groups.get(key);
    if (!group) { group = { identity, calls: 0, statuses: {}, complete:0, incomplete:0, unknownCompletion:0, durations:[],
      tokens:Object.fromEntries(LLM_TOKEN_FIELDS.map(field=>[field,{tokens:null,reportedCalls:0,overflow:false}])) as Tokens }; groups.set(key,group); }
    group.calls++;group.statuses[status]=(group.statuses[status]||0)+1;
    if(complete===true)group.complete++;else if(complete===false)group.incomplete++;else group.unknownCompletion++;
    if(duration!==null)group.durations.push(duration);
    const normalized=normalizeLlmUsage(usage);
    for(const field of LLM_TOKEN_FIELDS) if(normalized[field]!==undefined){
      const item=group.tokens[field]; item.reportedCalls++;
      if(!item.overflow){const sum=(item.tokens??0)+normalized[field]!;item.overflow=!Number.isSafeInteger(sum);item.tokens=item.overflow?null:sum;}
    }
  }
  return { cadence:summarizeQuantAiCadence(quant), counts:{quantAttempts:quant.length,mainDecisionRows:decisions.length,mainRecordedCalls:calls.length-quant.length-portfolio.length,portfolioCalls:portfolio.length,
    malformedDecisionRows,decisionRowsWithoutCall,multipleCallsPerDecision}, groups:[...groups.values()].map(group=>{
    const duration=group.durations.sort((a,b)=>a-b), percentile=(p:number)=>duration.length?duration[Math.max(0,Math.ceil(duration.length*p)-1)]:null;
    return {...group.identity,calls:group.calls,statuses:group.statuses,tokens:group.tokens,
      completion:{complete:group.complete,incomplete:group.incomplete,unknown:group.unknownCompletion},
      activeSelectionRate:group.identity.chain==='quant_selector'&&group.calls?(group.statuses.active||0)/group.calls:null,
      durationMs:{samples:duration.length,missing:group.calls-duration.length,p50:percentile(.5),p95:percentile(.95),p99:percentile(.99)},billedCost:null};
  }),limitations:[
    'Quant attempts are selected by created_at; main calls are attributed by the persisted decision timestamp, not exact provider start time.',
    'Main recorded calls omit failures that never produced an action audit; missing rows cannot be counted from this snapshot.',
    'Active selector status is adoption at completion, not a trade, profit, or verified forecast outcome.',
    'Usage scopes are separated; legacy and reported usage may not cover every SDK step. Cached/reasoning tokens are components, not additions to total tokens.',
    'Completed_steps_only usage covers observed steps before interruption; failed or unobserved requests may incur additional usage and are not estimated.',
    'Main call environment is the configuration captured before generation, not proof of the exchange client or actual order environment; legacy attribution remains unknown.',
    'Quant duration includes local validation and persistence before completion; main duration follows the stored generateText audit.',
    'No price assumptions, provider bill estimate, forecast score or causal quality claim is inferred from token counts.'
  ]};
}

const running = new WeakSet<Client>();
export async function readAiEfficiency(db: Client, input: {from:string;to:string}) {
  const time=(value:string)=>/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/.test(value)?Date.parse(value):NaN;
  const from=time(input.from),to=time(input.to),asOf=Date.now();
  if(![from,to].every(Number.isSafeInteger)||from>=to||to>asOf||to-from>7*86400000)throw new Error('invalid_ai_efficiency_window');
  if(running.has(db))throw new Error('ai_efficiency_busy');running.add(db);
  try {
    const tx=await db.transaction('read');let quant:Row[]=[],decisions:Row[]=[],portfolio:Row[]=[];
    const coverage={quantAttempts:false,quantUsage:false,mainDecisions:false};
    try {
      const tables=new Set((await tx.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map(row=>String(row.name)));
      coverage.quantAttempts=tables.has('quant_ai_attempts');coverage.quantUsage=tables.has('quant_ai_usage');coverage.mainDecisions=tables.has('agent_decisions');
      if(coverage.quantAttempts){
        const budget=(await tx.execute({sql:'SELECT COUNT(*) AS n FROM quant_ai_attempts WHERE created_at>=? AND created_at<?',args:[from,to]})).rows[0];
        if(Number(budget.n)>10000)throw new Error('ai_efficiency_window_too_large');
        if(coverage.quantUsage){
          const usageBudget=(await tx.execute({sql:`SELECT COALESCE(SUM(length(CAST(u.usage_json AS BLOB))),0) AS bytes
            FROM quant_ai_attempts a LEFT JOIN quant_ai_usage u ON u.attempt_id=a.id WHERE a.created_at>=? AND a.created_at<?`,args:[from,to]})).rows[0];
          if(Number(usageBudget.bytes)>16*1024*1024)throw new Error('ai_efficiency_window_too_large');
        }
        quant=(await tx.execute({sql:`SELECT a.id,a.symbol,a.input_hash,a.prompt_hash,a.environment,a.execution,a.provider,a.endpoint_hash,a.model,a.protocol,a.status,a.created_at,a.completed_at,
          ${coverage.quantUsage?'u.usage_json':'NULL AS usage_json'} FROM quant_ai_attempts a ${coverage.quantUsage?'LEFT JOIN quant_ai_usage u ON u.attempt_id=a.id':''}
          WHERE a.created_at>=? AND a.created_at<? ORDER BY a.created_at,a.id`,args:[from,to]})).rows;
      }
      if(tables.has('ai_portfolio_cycles')){
        const where='as_of>=? AND as_of<? AND model IS NOT NULL',args=[from,to];
        const budget=(await tx.execute({sql:`SELECT COUNT(*) AS n,COALESCE(SUM(length(CAST(usage AS BLOB))),0) AS bytes FROM ai_portfolio_cycles WHERE ${where}`,args})).rows[0];
        if(Number(budget.n)>10000||Number(budget.bytes)>16*1024*1024)throw new Error('ai_efficiency_window_too_large');
        portfolio=(await tx.execute({sql:`SELECT model,environment,usage FROM ai_portfolio_cycles WHERE ${where} ORDER BY as_of,id`,args})).rows;
      }
      if(coverage.mainDecisions){
        const where='julianday(timestamp)>=julianday(?) AND julianday(timestamp)<julianday(?)',args=[input.from,input.to];
        const budget=(await tx.execute({sql:`SELECT COUNT(*) AS n,COALESCE(SUM(length(CAST(actions_taken AS BLOB))),0) AS bytes FROM agent_decisions WHERE ${where}`,args})).rows[0];
        if(Number(budget.n)>10000||Number(budget.bytes)>16*1024*1024)throw new Error('ai_efficiency_window_too_large');
        decisions=(await tx.execute({sql:`SELECT id,actions_taken,CASE WHEN json_valid(market_analysis) THEN json_extract(market_analysis,'$.__meta.decisionCompletion.complete') END AS completion FROM agent_decisions WHERE ${where} ORDER BY julianday(timestamp),id`,args})).rows;
      }
    } finally { tx.close(); }
    return {window:{from,to,asOf},coverage,completeStoredWindow:coverage.quantAttempts&&coverage.quantUsage&&coverage.mainDecisions,
      ...await summarizeAiEfficiency(quant,decisions,portfolio)};
  }finally{running.delete(db);}
}
