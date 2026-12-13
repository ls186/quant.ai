import {randomUUID} from 'node:crypto';
import {resolve} from 'node:path';
import {createDiagnosticWriter} from '../utils/boundedDiagnosticWriter';
import {createLogger} from '../utils/loggerUtils';

type Observation = Record<string, any>;
export type GuardQuote = {strategy?: string; referenceAt?: number; maxAgeMs?: number; estimateHash?: string};
export function quoteAgeEvidence(quote: GuardQuote | undefined, checkedAt: number) {
  const referenceAt = quote?.referenceAt, maxAgeMs = quote?.maxAgeMs;
  const valid = Number.isSafeInteger(referenceAt) && Number.isSafeInteger(checkedAt) && checkedAt >= referenceAt!;
  const ageMs = valid ? checkedAt - referenceAt! : null;
  const limitValid = Number.isSafeInteger(maxAgeMs) && maxAgeMs! > 0;
  return {source: 'frozen_entry_estimate', boundary: 'before_send_observer', checkedAt,
    referenceAt: referenceAt ?? null, ageMs, maxAgeMs: maxAgeMs ?? null,
    estimateHash: quote?.estimateHash ?? null,
    status: referenceAt === undefined ? 'missing_evidence' : !valid || !limitValid ? 'invalid_time'
      : ageMs! >= maxAgeMs! ? 'expired' : 'within_limit'};
}
const distribution = (values: number[]) => {
  const sorted = values.filter(Number.isFinite).sort((a,b) => a-b);
  return {count: sorted.length, p50Ms: sorted[Math.ceil(sorted.length*.5)-1] ?? null,
    p95Ms: sorted[Math.ceil(sorted.length*.95)-1] ?? null, maxMs: sorted.at(-1) ?? null};
};

/** Small in-memory windows and a non-blocking sink. No database/client imports or market reads. */
export function createRuntimeMonitoring(sink: (event: Observation) => unknown, clock = Date.now) {
  const sessionId = randomUUID(), startedAt = clock();
  const active = new Map<string, Observation>(), filters = new Map<string, {runs:number; errors:number; durations:number[]}>();
  const entries = new Map<string, Observation>(), quotes: Observation[] = [];
  let truncated = 0, sinkFailures = 0;
  const emit = (event: Observation) => {
    try {if (sink({version:1, sessionId, pid:process.pid, observedAt:clock(), ...event}) === false) sinkFailures++;}
    catch {sinkFailures++;}
  };
  const boundedSet = (map: Map<string, any>, key: string, value: unknown, capacity: number) => {
    map.delete(key); map.set(key, value);
    if (map.size > capacity) {map.delete(map.keys().next().value!); truncated++;}
  };
  return {
    beginFilter(filterId: string, symbol: string, scanId: string) {
      const runId = randomUUID(), start = clock();
      const event = {kind:'filter_start', runId, scanId, filterId, symbol, startedAt:start};
      boundedSet(active,runId,event,512); emit(event);
      let finished = false;
      return {
        pending: () => {if (!finished) emit({...event,kind:'filter_pending',elapsedMs:Math.max(0,clock()-start)});},
        finish: (status: 'completed'|'error', matched?: boolean) => {
          if (finished) return; finished = true;
          const durationMs = Math.max(0,clock()-start);
          active.delete(runId);
          const stats = filters.get(filterId) ?? {runs:0,errors:0,durations:[]};
          stats.runs++; if (status === 'error') stats.errors++;
          stats.durations.push(durationMs); if (stats.durations.length > 128) stats.durations.shift();
          boundedSet(filters,filterId,stats,128);
          emit({...event,kind:'filter_end',status,matched:matched ?? null,durationMs});
        },
      };
    },
    recordAll(input: {id:string;symbol:string;strategy:string;bar:number;execution:string;status:string;reason:string;
      payload:any;environment:string}) {
      if (input.strategy !== 'all') return;
      const p = input.payload ?? {};
      if (!p.config?.strategies?.includes('minute_scalp')) return;
      const checks = (Array.isArray(p.strategyDiagnostics) ? p.strategyDiagnostics : [])
        .filter((d:any) => d.strategy === 'minute_scalp').flatMap((d:any) => d.checks ?? [])
        .map((check:any) => ({side:check.side,failed:Array.isArray(check.failed) ? check.failed.map(String) : []}));
      // Do not relabel evaluated-with-no-signal as an execution/risk rejection.
      const event = {kind:'minute_pre_entry',eventId:input.id,symbol:input.symbol,barClose:input.bar,
        environment:input.environment,execution:input.execution,category:'all',status:input.status,
        stage:p.stage ?? (p.ranking ? 'portfolio_ranking' : input.status === 'evaluated' ? 'signal_evaluation' : 'pre_entry'),reason:input.reason,
        ruleSignals:p.ruleSignals ?? null,signals:p.signals ?? null,reasonCode:p.reasonCode ?? null,checks,atrPct:p.features?.atrPct ?? null,
        observedAt:clock()};
      boundedSet(entries,`${input.environment}:${input.execution}:${input.id}`,event,2048); emit(event);
    },
    recordQuote(event: Observation) {
      if (event.strategy !== 'minute_scalp' || !['dispatch','before_send_rejected','submission_error'].includes(event.kind)) return;
      const captured = {kind:'minute_quote_age',phase:event.kind,environment:event.environment,network:event.network,
        intentId:event.intentId,attemptId:event.attemptId,contract:event.contract,lifecycle:event.lifecycle,dispatch:event.dispatch ?? null,
        dispatchCount:event.dispatchCount ?? null,reasonCode:event.reasonCode ?? null,
        observedAt:event.observedAt,quoteAge:event.quoteAge};
      quotes.push(captured); if (quotes.length > 256) {quotes.shift();truncated++;} emit(captured);
    },
    snapshot(scope?: {environment:string;execution:string}) {
      const entryRows = [...entries.values()].filter(e => !scope || e.environment===scope.environment && e.execution===scope.execution);
      const quoteRows = quotes.filter(e => !scope || scope.execution !== 'paper' && e.environment===scope.environment);
      const failedConditions: Record<string,number> = {};
      for (const row of entryRows) for (const check of row.checks) for (const reason of check.failed)
        failedConditions[reason] = (failedConditions[reason] ?? 0) + 1;
      return {sessionId,startedAt,scope,windowed:true,truncated,sinkFailures,
        filters:{active:[...active.values()].map(e => ({...e,elapsedMs:Math.max(0,clock()-e.startedAt)})),
          completed:[...filters].map(([filterId,s]) => ({filterId,runs:s.runs,errors:s.errors,latency:distribution(s.durations)}))},
        preEntry:{retained:entryRows.length,evaluated:entryRows.filter(e=>e.status==='evaluated'&&e.stage==='signal_evaluation').length,
          noSignal:entryRows.filter(e=>e.status==='evaluated'&&e.signals===0).length,
          blocked:entryRows.filter(e=>e.status==='blocked').length,error:entryRows.filter(e=>e.status==='error').length,failedConditions,
          recent:entryRows.slice(-30)},
        quoteAge:{status:quoteRows.length ? 'observed' : 'not_reached',
          // Only successful guard callbacks; this is NOT HTTP send or fill latency.
          dispatch:distribution(quoteRows.filter(e=>e.phase==='dispatch'&&e.quoteAge?.ageMs!=null).map(e=>e.quoteAge.ageMs)),
          rejected:quoteRows.filter(e=>e.phase==='before_send_rejected').length,
          missing:quoteRows.filter(e=>e.quoteAge?.status==='missing_evidence').length,recent:quoteRows.slice(-30)}};
    },
  };
}
export function shouldPersistRuntimeMonitoringEvent(
  event: Observation,
  slowFilterMs = Math.max(50, Number(process.env.RUNTIME_MONITORING_SLOW_FILTER_MS) || 500),
): boolean {
  if (event.kind === 'filter_start') return false;
  if (event.kind === 'filter_end') {
    return event.status === 'error' || Number(event.durationMs ?? 0) >= slowFilterMs;
  }
  return true;
}

const logger = createLogger({name:'runtime-monitoring',level:'info'});
let lastWarning = 0;
const writer = createDiagnosticWriter(resolve('logs/runtime-monitoring.jsonl'), {onError: () => {
  if (Date.now()-lastWarning > 60_000) {lastWarning=Date.now();logger.warn('运行监测写盘失败，请检查磁盘；交易校验保持不变');}
}});
export const runtimeMonitoring = createRuntimeMonitoring(event => {
  if (process.env.RUNTIME_MONITORING_VERBOSE_FILTERS === 'true' || shouldPersistRuntimeMonitoringEvent(event)) {
    return writer.enqueue(event);
  }
  return true;
});
export const runtimeMonitoringWriterStats = writer.stats;
export const flushRuntimeMonitoring = writer.flush;
