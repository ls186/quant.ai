import { verifyForwardExperiment, type ForwardExperimentProtocol } from './forwardExperimentProtocol';
import { buildForwardOutcomeReportAsync, type ForwardReportRow } from './forwardOutcomeReport';
import { settleForwardOutcome } from './forwardOutcomeProtocol';
import { forwardCostIdentity } from './forwardCostModel';

function record(value: unknown): Record<string, any> {
  try { const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

/** Offline descriptive evaluation only. Completeness and registration provenance require a separate audit. */
export async function evaluateForwardExperiment(inputRows: ForwardReportRow[], input: ForwardExperimentProtocol, asOf: number) {
  verifyForwardExperiment(input);
  if (!Number.isSafeInteger(asOf) || asOf < input.registeredAt) throw new Error('invalid_experiment_as_of');
  const protocol = structuredClone(input);
  const envelope = { experimentId: protocol.id, protocolHash: protocol.hash, asOf, automaticPromotion: false,
    primaryMetric: protocol.primaryMetric, recommendation: null,
    limitations: ['Provided rows do not establish complete capture coverage.',
      'File hashes do not establish trusted preregistration time or uniqueness.',
      'Nonoverlapping observations remain correlated; no significance or executable-profit claim.',
      'Training uses the current supplied snapshot with settlement cutoff, not a historical database reconstruction.'] };
  // Do not expose interim metrics that could encourage stopping when results look favourable.
  if (asOf < protocol.holdout.to) return { ...envelope, status: 'awaiting_fixed_end', training: null, holdout: null, difference: null };
  const rows = structuredClone(inputRows);
  async function partition(kind: 'training' | 'holdout') {
    const window = { ...protocol[kind], asOf: kind === 'training' ? protocol.registeredAt : asOf };
    const scoped: ForwardReportRow[] = [];
    let purged = 0, outsideScope = 0, unknownScope = 0;
    for (const row of rows) {
      const at = Number(row.timestamp);
      if (!Number.isSafeInteger(at) || row.timestamp === null || row.timestamp === undefined) throw new Error('invalid_experiment_row_time');
      if (at < window.from - 1441 * 60000 || at >= window.to || !protocol.symbols.includes(String(row.symbol))) continue;
      const frozen = record(row.forward_protocol);
      const validation = settleForwardOutcome(frozen as any, { source: frozen.source, symbol: frozen.symbol, candles: [], now: window.asOf });
      if (validation.status === 'invalid') {
        if (at >= window.from) unknownScope++;
        scoped.push(row); continue;
      }
      if (frozen.source.exchange !== protocol.source.exchange || frozen.source.environment !== protocol.source.environment
        || frozen.source.market !== protocol.source.market || frozen.horizonMinutes !== protocol.horizonMinutes) {
        if (at >= window.from) outsideScope++;
        continue;
      }
      if (at >= window.from && frozen.targetAt >= window.to) { purged++; continue; }
      scoped.push(row);
    }
    // This cohort is fixed once, before either threshold is applied. Missing/invalid outcomes still reserve time.
    const shared = await buildForwardOutcomeReportAsync(scoped, window);
    const ids = new Set(shared.effectiveIds);
    const effective = scoped.filter(row => ids.has(String(row.id)));
    let missingPrediction = 0, mismatchedCost = 0;
    const eligible = effective.filter(row => {
      const value = record(row.evaluation).winProbability;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) { missingPrediction++; return false; }
      return true;
    });
    // Never substitute a different cost model in the preregistered net-return metric.
    const costChecked = eligible.map(row => {
      if (protocol.primaryMetric !== 'simulated_net_return_pct') return row;
      const evaluation = record(row.evaluation);
      if (forwardCostIdentity(evaluation.simulatedCostModel) === protocol.costModelIdentity) return row;
      mismatchedCost++;
      return { ...row, evaluation: JSON.stringify({ ...evaluation, simulatedCostModel: { status: 'unconfigured' } }) };
    });
    async function arm(threshold: number) {
      const selected = costChecked.filter(row => record(row.evaluation).winProbability >= threshold);
      const report = await buildForwardOutcomeReportAsync(selected, window);
      const metrics = report.raw;
      const net = protocol.primaryMetric === 'simulated_net_return_pct';
      const usable = net ? metrics.simulatedNetSamples : metrics.resolved;
      const reasons: string[] = [];
      if (usable < protocol.minEffectiveSamplesPerArm) reasons.push('insufficient_effective_samples');
      if (metrics.dueMissingRate === null || metrics.dueMissingRate > protocol.maxDueMissingRate) reasons.push('missing_rate_not_satisfied');
      if (net && metrics.simulatedCostMissingSamples > 0) reasons.push('missing_frozen_costs');
      return { threshold, ids: selected.map(row => String(row.id)), metrics, usable, reasons,
        value: net ? metrics.simulatedNetReturnPct : metrics.meanDirectionReturnPct };
    }
    const baseline = await arm(protocol.baselineMinProbability), challenger = await arm(protocol.challengerMinProbability);
    const reasons = [...new Set([...baseline.reasons, ...challenger.reasons])];
    if (missingPrediction) reasons.push('missing_prediction');
    if (mismatchedCost) reasons.push('cost_identity_mismatch');
    if (unknownScope || shared.legacyRows || shared.raw.invalid || shared.raw.unverified) reasons.push('unverified_input_evidence');
    return { window, purged, outsideScope, unknownScope, missingPrediction, mismatchedCost,
      sharedIds: shared.effectiveIds, sharedMetrics: shared.raw, overlapExcluded: shared.overlapExcluded,
      baseline, challenger, reasons };
  }
  const training = await partition('training'), holdout = await partition('holdout');
  const sufficient = holdout.reasons.length === 0;
  return { ...envelope, status: sufficient ? 'descriptive_only' : 'insufficient_evidence', training, holdout,
    difference: sufficient && holdout.baseline.value !== null && holdout.challenger.value !== null
      ? holdout.challenger.value - holdout.baseline.value : null };
}
