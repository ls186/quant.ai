import { projectIndicatorCandidate } from './indicatorComparison';
import { entryCost } from "./entryCost";
import { createHash } from 'node:crypto';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { settleForwardOutcome, type ForwardOutcomeProtocol } from './forwardOutcomeProtocol';
import { simulateForwardCosts, type FrozenForwardCostModel, modelForwardCosts, forwardCostIdentity } from './forwardCostModel';

export type ForwardReportRow = Record<string, unknown>;
type Observation = {
  id: string; at: number; protocol?: ForwardOutcomeProtocol; effective: boolean;
  status: 'resolved' | 'not_due' | 'pending' | 'unverified' | 'invalid'; reason: string;
  dimensions: Record<string, string>; ret: number | null; mfe: number | null; mae: number | null;
  predicted: number | null; delayMs: number | null;
  scenarioNet?: number | null;
  indicatorStatus:string;
  guard?: ReturnType<typeof entryCost>;
  admitted?: boolean;
  entryBlocked:boolean;
  fullMfe?: number; fullMae?: number;
  costs: ReturnType<typeof modelForwardCosts> | null;
};
function record(value: unknown): Record<string, any> {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}
const mean = (values: (number | null)[]) => {
  const present = values.filter((v): v is number => v !== null && Number.isFinite(v));
  return present.length ? present.reduce((sum, v) => sum + v, 0) / present.length : null;
};
const canonical = (value: any): any => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)])) : value;

function strategyPerformance(rows: Observation[]) {
  const checked = rows.filter(o => o.guard);
  const buckets = new Map<string, Observation[]>();
  for (const item of checked) {
    const { structure, grade, regime, source, horizon } = item.dimensions;
    const key = JSON.stringify([structure, grade, regime, source, horizon]);
    const bucket = buckets.get(key) ?? [];
    bucket.push(item);
    buckets.set(key, bucket);
  }
  const groups = Array.from(buckets.values(), items => {
    const { structure: family, grade, regime, source, horizon } = items[0].dimensions;
    const stats = summarize(items);
    const pass = summarize(items.filter(o => o.admitted));
    return { family, grade, regime, source, horizon, observations: items.length, resolved: stats.resolved,
      netSamples: stats.simulatedNetSamples, netHitRate: stats.simulatedNetHitRate, meanNetPct: stats.simulatedNetReturnPct,
      passSamples: pass.simulatedNetSamples, passMeanNetPct: pass.simulatedNetReturnPct };
  });
  const priced = checked.flatMap(o => o.guard && o.guard.status !== "unverified" ? [o.guard] : []);
  return { observations: checked.length, unverified: checked.length - priced.length,
    uncovered: priced.filter(g => g.status === "uncovered").length,
    averageGrossAtr: mean(priced.map(g => g.grossAtr)), averageCostAtr: mean(priced.map(g => g.costAtr)),
    averageNetAtr: mean(priced.map(g => g.netAtr)), groups: groups.sort((a,b) => b.netSamples - a.netSamples) };
}

function summarize(observations: Observation[]) {
  const resolved = observations.filter(o => o.status === 'resolved');
  const due = observations.filter(o => o.protocol && o.status !== 'not_due');
  const scores = resolved.filter(o => o.predicted !== null);
  const modeled = resolved.filter(o => o.costs?.status === 'modeled');
  const costReasons: Record<string, number> = {};
  for (const item of resolved) {
    const reason = item.costs?.reason || '';
    if (reason) costReasons[reason] = (costReasons[reason] || 0) + 1;
  }
  const reasons: Record<string, number> = {};
  for (const item of observations) if (item.reason) reasons[item.reason] = (reasons[item.reason] || 0) + 1;
  return {
    indicatorVerified: observations.filter(o=>o.indicatorStatus==="validated").length,
    indicatorReasons: Object.fromEntries([...new Set(observations.map(o=>o.indicatorStatus))].filter(k=>k!=="validated")
      .map(k=>[k,observations.filter(o=>o.indicatorStatus===k).length])),
    observations: observations.length, resolved: resolved.length, due: due.length,
    notDue: observations.filter(o => o.status === 'not_due').length,
    pending: observations.filter(o => o.status === 'pending').length,
    unverified: observations.filter(o => o.status === 'unverified').length,
    invalid: observations.filter(o => o.status === 'invalid').length,
    dueResolutionRate: due.length ? resolved.length / due.length : null,
    dueMissingRate: due.length ? (due.length - resolved.length) / due.length : null,
    directionHitRate: resolved.length ? resolved.filter(o => o.ret! > 0).length / resolved.length : null,
    meanDirectionReturnPct: mean(resolved.map(o => o.ret)),
    mfeAvailable: resolved.filter(o => o.mfe !== null).length, meanMfePct: mean(resolved.map(o => o.mfe)),
    maeAvailable: resolved.filter(o => o.mae !== null).length, meanMaePct: mean(resolved.map(o => o.mae)),
    fullBarSamples: resolved.filter(o => o.fullMfe !== undefined).length,
    fullBarMfePct: mean(resolved.map(o => o.fullMfe ?? null)),
    fullBarMaePct: mean(resolved.map(o => o.fullMae ?? null)),
    scoredPredictions: scores.length,
    // Target is explicitly positive direction-price return, not profitable execution.
    brier: mean(scores.map(o => (o.predicted! - (o.ret! > 0 ? 1 : 0)) ** 2)),
    brierConstantHalf: scores.length ? 0.25 : null,
    meanSettlementDelayMs: mean(resolved.map(o => o.delayMs)), reasons,
    simulatedNetReturnPct: mean(modeled.map(o => o.costs!.netReturnPct)),
    simulatedNetSamples: modeled.length,
    costCoverage: resolved.length ? modeled.length/resolved.length : null,
    openingMissing: resolved.filter(o=>o.mfe===null).length,
    simulatedCostPartialSamples: resolved.filter(o => o.costs?.status === 'partial').length,
    simulatedCostMissingSamples: resolved.length - modeled.length,
    simulatedNetHitRate: modeled.length ? modeled.filter(o => o.costs!.netReturnPct! > 0).length / modeled.length : null,
    costReasons, actualTradeNetReturnPct: null,
    costEvidence: {
      unconfigured: costReasons.cost_model_unconfigured ?? 0,
      estimated: modeled.length,
      incompleteOrInvalid: resolved.length - modeled.length - (costReasons.cost_model_unconfigured ?? 0),
      actual: null, // No trade ledger join in the shadow report.
    },
  };
}

// Diagnostic only. Equal weight per shared stratum limits symbol-mix effects.
// No reranking, resampling, threshold tuning or execution changes.
function compareGrades(rows:Observation[]){
  const settled=rows.filter(o=>o.status==="resolved" && ["A","S"].includes(o.dimensions.grade));
  const strata=new Map<string,{A:number[];S:number[]}>();
  for(const item of settled){
    const d=item.dimensions;
    const key=JSON.stringify([d.scoringVersion,d.source,d.symbol,d.direction,d.horizon,d.regime]);
    const bucket=strata.get(key) ?? {A:[],S:[]};
    bucket[d.grade==="A"?"A":"S"].push(item.ret!);
    strata.set(key,bucket);
  }
  const common=[...strata.values()].filter(s=>s.A.length && s.S.length);
  const grades=["A","S"].map(grade=>{
    const items=settled.filter(o=>o.dimensions.grade===grade);
    const counts=new Map<string,number>();
    for(const o of items)counts.set(o.dimensions.symbol,(counts.get(o.dimensions.symbol)??0)+1);
    const top=[...counts].sort(([a,n],[b,m])=>m-n || a.localeCompare(b))[0];
    const stats=summarize(items);
    return {grade,n:items.length,hit:stats.directionHitRate,gross:stats.meanDirectionReturnPct,
      net:stats.simulatedNetReturnPct,netSamples:stats.simulatedNetSamples,topSymbol:top?.[0]??null,topCount:top?.[1]??0,
      matched:common.reduce((n,s)=>n+(grade==="A"?s.A:s.S).length,0)};
  });
  const hit=(values:number[])=>values.filter(v=>v>0).length/values.length;
  return { grades, sharedStrata:common.length, matchedHitGap:mean(common.map(s=>hit(s.S)-hit(s.A))),
    matchedGrossGapPct:mean(common.map(s=>mean(s.S)!-mean(s.A)!)) };
}

// Replay only evidence frozen at capture. Never substitute today's market data.
function indicatorStatus(candidate:any, input:any, at:number, symbol:unknown) {
  if (input?.status!=="validated") return String(input?.reason || "missing_indicators");
  if (candidate?.symbol!==symbol || candidate.timestamp!==at || !candidate.marketData ||
      input.source!=="closed-indicators-v1" || input.timeframe!=="15m" || input.unit!=="price")
    return "indicator_evidence_mismatch";
  const projection=projectIndicatorCandidate(candidate,at);
  if (projection.status!=="ready") return projection.reason;
  return input.atr===projection.candidate.marketData.atr &&
    input.closedAt===candidate.marketData.indicatorShadow.closedAt ? "validated" : "indicator_evidence_mismatch";
}

/** Caller supplies the complete window plus 24h+1m lookback for left-boundary overlap. */
function* iterateForwardOutcomeReport(rows: ForwardReportRow[], window: { from: number; to: number; asOf: number }, scenario?:FrozenForwardCostModel) {
  if (![window.from, window.to, window.asOf].every(Number.isSafeInteger) || window.from >= window.to || window.asOf < window.to) {
    throw new Error('invalid_forward_report_window');
  }
  const observations: Observation[] = [];
  const costModels = new Map<string, Record<string, unknown>>();
  const ids = new Set<string>();
  let processed = 0;
  for (const row of rows) {
    if (++processed % 16 === 0) yield;
    const at = Number(row.timestamp);
    if (row.timestamp === null || row.timestamp === undefined || !Number.isSafeInteger(at)) throw new Error('invalid_forward_report_timestamp');
    if (at < window.from - 1441 * 60000 || at >= window.to) continue;
    const id = String(row.id || '');
    if (!id || ids.has(id)) throw new Error('duplicate_or_missing_forward_identity');
    ids.add(id);
    const inWindow = at >= window.from;
    const candidate = record(row.candidate), evaluation = record(row.evaluation), evidence = record(row.outcome_evidence);
    const probability = Number(evaluation.winProbability);
    const scoringVersion = evaluation.structureEntry?.version==="structure-v1" ? "G2" : evaluation.scannerEntry?.version === "family-atr-v1" ? "G1" : "previous";
    const config = { guard: evaluation.entryCost?.version, scoringVersion, horizonMinutes: evaluation.horizonMinutes, thresholds: evaluation.thresholds,
      executionPolicy: evaluation.executionPolicy ?? null, originalDecision: evaluation.originalDecision ?? null,
      costModel: forwardCostIdentity(evaluation.simulatedCostModel) };
    const filters = Array.isArray(candidate.filterResults) ? [...new Set(candidate.filterResults.map((f: any) => String(f?.filterId || 'unknown')))].sort().join('+') : 'unknown';
    const item: Observation = {
      entryBlocked:evaluation.scannerEntry?.blocked === true,
      indicatorStatus:indicatorStatus(candidate,evaluation.atrInput,at,row.symbol),
      id, at, effective: false, status: 'unverified', reason: 'missing_protocol',
      dimensions: { scoringVersion, decision: String(row.decision || 'unknown'), grade: String(row.grade || 'unknown'),
        regime: String(evaluation.regime || 'unknown'), direction: String(evaluation.direction || 'unknown'),
        symbol: String(row.symbol || 'unknown'), source: 'unknown', horizon: String(evaluation.horizonMinutes ?? 'unknown'),
        filters, costModel: config.costModel, configuration: createHash('sha256').update(JSON.stringify(canonical(config))).digest('hex') },
      ret: null, mfe: null, mae: null, delayMs: null, costs: null,
      predicted: typeof evaluation.winProbability === 'number' && probability >= 0 && probability <= 1 ? probability : null,
    };
    observations.push(item);
    if (!row.forward_protocol) { item.reason = String(evidence.reason || 'missing_protocol'); continue; }
    const protocol = record(row.forward_protocol) as ForwardOutcomeProtocol;
    const validation = settleForwardOutcome(protocol, { source: protocol.source, symbol: protocol.symbol, candles: [], now: window.asOf });
    if (validation.status === 'invalid' || protocol.observedAt !== at || protocol.symbol !== row.symbol
      || protocol.direction !== evaluation.direction || protocol.horizonMinutes !== evaluation.horizonMinutes
      || candidate.timestamp !== at || candidate.symbol !== row.symbol || protocol.entryPrice !== candidate.marketData?.price
      || JSON.stringify(canonical(protocol.source)) !== JSON.stringify(canonical(candidate.marketData?.priceSource))) {
      item.status = 'invalid'; item.reason = validation.status === 'invalid' ? validation.reason : 'frozen_input_mismatch'; continue;
    }
    item.protocol = protocol;
    item.dimensions.source = `${protocol.source.exchange}:${protocol.source.environment}:${protocol.source.market}`;
    if (scoringVersion === "G2" && evaluation.entryCost?.version === "atr-cost-v1") {
      const atr = evaluation.atrInput?.status === "validated" ? evaluation.atrInput.atr : undefined;
      const check = entryCost(protocol.entryPrice, atr, { direction: protocol.direction,
        expectedReturnPct: evaluation.expectedReturnPct, atrReturnMultiple: evaluation.atrReturnMultiple }, evaluation.simulatedCostModel);
      const family = evaluation.structureEntry.family;
      if (JSON.stringify(canonical(check)) === JSON.stringify(canonical(evaluation.entryCost))
        && ["trend", "reversal", "breakout"].includes(family)) {
        item.guard = check;
        item.dimensions.structure = family;
        item.admitted = check.status === "covered" && row.decision === "pass" && evaluation.executionPolicy === "normal";
      }
    }
    if (protocol.targetAt > window.asOf) { item.status = 'not_due'; item.reason = 'not_due'; continue; }
    item.status = 'pending'; item.reason = String(evidence.reason || 'not_resolved');
    if (row.outcome_status !== 'resolved') {
      if (row.outcome_status === 'invalid') item.status = 'invalid';
      continue;
    }
    if (!Number.isSafeInteger(evidence.resolvedAt) || evidence.resolvedAt > window.asOf) {
      item.reason = 'outcome_after_cutoff_or_missing_time'; continue;
    }
    const replay = settleForwardOutcome(protocol, { source: evidence.source, symbol: evidence.symbol, candles: evidence.candles, opening:evidence.opening, now: evidence.resolvedAt });
    if (replay.status !== 'resolved' || replay.candleHash !== evidence.candleHash || replay.inputHash !== evidence.inputHash
      || replay.directionReturnPct !== evidence.directionReturnPct || replay.outcomePrice !== evidence.outcomePrice
      || replay.mfePct !== evidence.mfePct || replay.maePct !== evidence.maePct
      || replay.directionReturnPct !== row.outcome_return_pct || replay.outcomePrice !== row.outcome_price
      || replay.mfePct !== row.outcome_mfe_pct || replay.maePct !== row.outcome_mae_pct
      || Number(row.outcome_success) !== (replay.directionReturnPct > 0 ? 1 : 0)) {
      item.status = 'invalid'; item.reason = 'settlement_evidence_mismatch'; continue;
    }
    item.status = 'resolved'; item.reason = ''; item.ret = replay.directionReturnPct;
    item.mfe = replay.mfePct; item.mae = replay.maePct; item.delayMs = replay.delayMs;
    item.fullMfe = replay.fullBarsMfePct;
    item.fullMae = replay.fullBarsMaePct;
    if(scenario && inWindow)item.scenarioNet=simulateForwardCosts(protocol,replay.outcomePrice,scenario).netReturnPct;
    item.costs = modelForwardCosts(protocol, replay.outcomePrice, evaluation.simulatedCostModel);
    if (inWindow && (item.costs.status === 'modeled' || item.costs.status === 'partial')) {
      const { capturedAt: _at, hash: _hash, ...assumptions } = evaluation.simulatedCostModel.model;
      costModels.set(item.dimensions.costModel, assumptions);
    }
  }
  // Choose on frozen inputs, BEFORE examining results. Pending/failed outcomes still reserve their window.
  observations.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  const reserved = new Map<string, number>();
  for (const item of observations) {
    if (!item.protocol) continue;
    const key = `${item.protocol.symbol}|${item.dimensions.source}`;
    if (item.at < (reserved.get(key) ?? -Infinity)) continue;
    item.effective = true;
    reserved.set(key, item.protocol.targetAt);
  }
  const selected = observations.filter(o => o.at >= window.from);
  const effective = selected.filter(o => o.effective);
  const cohort = ["G2","G1","previous"].find(v=>selected.some(o=>o.dimensions.scoringVersion===v)) ?? "previous";
  const graded = effective.filter(o => o.dimensions.scoringVersion === cohort);
  const dimensions = ['scoringVersion','decision', 'grade', 'direction', 'regime', 'symbol', 'source', 'horizon', 'filters', 'configuration', 'costModel'];
  const groups: Record<string, Array<{ key: string; raw: ReturnType<typeof summarize>; effective: ReturnType<typeof summarize> }>> = {};
  for (const dimension of dimensions) {
    yield;
    const buckets = new Map<string, Observation[]>();
    for (const item of selected) { const key = dimension==="grade" ? item.dimensions.scoringVersion+" · "+item.dimensions.grade : item.dimensions[dimension]; const bucket = buckets.get(key) || []; bucket.push(item); buckets.set(key, bucket); }
    if (dimension === 'decision') for (const key of ['pass', 'wait', 'block']) if (!buckets.has(key)) buckets.set(key, []);
    const output = [];
    let summarized = 0;
    for (const [key, items] of [...buckets].sort(([a], [b]) => a.localeCompare(b))) {
      if (++summarized % 32 === 0) yield;
      output.push({ key, raw: summarize(items), effective: summarize(items.filter(o => o.effective)) });
    }
    groups[dimension] = output;
  }

  return {
    protocolVersion: 1, window, scope: 'persisted_candidates_reaching_forward_layer',
    selectionRule: 'first_chronological_nonoverlapping_per_symbol_source_with_1441_minute_lookback',
    selectionUsesOutcomes: false, raw: summarize(selected), effective: summarize(effective),
    strategyPerformance: strategyPerformance(effective),
    gradeComparison: {...compareGrades(graded),version:cohort},
    entryComparison: cohort!=='previous' ? {...compareGrades(graded), version:cohort, observations:graded.length,
      blocked:graded.filter(o=>o.entryBlocked).length} : null,
    retrospective: scenario ? { assumption:scenario.assumption, samples:effective.filter(o=>Number.isFinite(o.scenarioNet)).length,
      meanNetPct:mean(effective.map(o=>o.scenarioNet??null)) } : null,
    overlapExcluded: selected.filter(o => o.protocol && !o.effective).length, groups,
    costModels: [...costModels].sort(([a], [b]) => a.localeCompare(b)).map(([identity, assumptions]) => ({ identity, assumptions })),
    effectiveIds: effective.map(o => o.id),
    captureRetentionRate: null,
    limitations: [
      'Capture attempt coverage must be supplied separately; observations alone cannot measure retention.',
      'Nonoverlapping windows are not independent samples; cross-symbol and market correlations remain.',
      'Window selection starts at the bounded lookback boundary and can differ for differently anchored reports.',
      'Results use the current read snapshot; this is not a historical as-of reconstruction.',
      'Price-direction returns exclude fees, funding, slippage and model costs; no executable-profit claim.',
      'Simulated net returns use explicitly frozen fixed-notional assumptions; missing cost components remain unknown, not zero.',
      'No confidence upgrade, threshold recommendation or automatic parameter change is produced.',
    ],
    recommendation: null,
  };
}

/** Synchronous entry for small offline fixtures; online callers use the cooperative variant. */
export function buildForwardOutcomeReport(rows: ForwardReportRow[], window: { from: number; to: number; asOf: number }) {
  const iterator = iterateForwardOutcomeReport(rows, window);
  for (;;) { const step = iterator.next(); if (step.done) return step.value; }
}

/** Yield only while processing an already closed read snapshot, never while holding a database transaction. */
export async function buildForwardOutcomeReportAsync(rows: ForwardReportRow[], window: { from: number; to: number; asOf: number }, scenario?:FrozenForwardCostModel) {
  const iterator = iterateForwardOutcomeReport(rows, window, scenario);
  await yieldToEventLoop();
  for (;;) {
    const step = iterator.next();
    if (step.done) return step.value;
    await yieldToEventLoop();
  }
}
