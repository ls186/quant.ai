import { createHash } from 'node:crypto';
import { freezeForwardOutcome, type ForwardPriceSource } from './forwardOutcomeProtocol';

export interface ForwardExperimentInput {
  id: string;
  source: ForwardPriceSource;
  symbols: string[];
  horizonMinutes: number;
  training: { from: number; to: number };
  holdout: { from: number; to: number };
  primaryMetric: 'mean_direction_return_pct' | 'simulated_net_return_pct';
  /** Required for simulated net returns; the report cost-model identity freezes all assumptions. */
  costModelIdentity: string | null;
  baselineMinProbability: number;
  challengerMinProbability: number;
  minEffectiveSamplesPerArm: number;
  maxDueMissingRate: number;
}
export interface ForwardExperimentProtocol extends ForwardExperimentInput {
  version: 1;
  registeredAt: number;
  changedParameter: 'minProbability';
  selectionRule: 'shared_nonoverlapping_cohort_before_threshold_filter';
  stoppingRule: 'fixed_holdout_end_no_early_success';
  automaticPromotion: false;
  hash: string;
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)]));
  return value;
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const fail = (): never => { throw new Error('invalid_forward_experiment'); };
const probability = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

/** Register BEFORE the holdout begins. Caller supplies its clock, never a user-entered registration date. */
export function freezeForwardExperiment(input: ForwardExperimentInput, now = Date.now()): ForwardExperimentProtocol {
  if (!input || typeof input !== 'object') return fail();
  const allowed = ['id','source','symbols','horizonMinutes','training','holdout','primaryMetric','costModelIdentity',
    'baselineMinProbability','challengerMinProbability','minEffectiveSamplesPerArm','maxDueMissingRate'];
  if (Object.keys(input).length !== allowed.length || Object.keys(input).some(key => !allowed.includes(key))) return fail();
  if (typeof input.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(input.id)
    || !Array.isArray(input.symbols) || !input.symbols.length || input.symbols.length > 500
    || input.symbols.some(symbol => typeof symbol !== 'string' || !/^[A-Z0-9]+_USDT$/.test(symbol))
    || new Set(input.symbols).size !== input.symbols.length) return fail();
  for (const window of [input.training, input.holdout]) {
    if (!window || Object.keys(window).sort().join(',') !== 'from,to'
      || ![window.from, window.to].every(value => Number.isSafeInteger(value) && value > 0) || window.from >= window.to) return fail();
  }
  if (!Number.isSafeInteger(now) || input.training.to > now || input.holdout.from <= now) return fail();
  // One full maximum configured horizon plus minute-close rounding separates the two partitions.
  if (!Number.isInteger(input.horizonMinutes) || input.horizonMinutes < 1 || input.horizonMinutes > 1440
    || input.holdout.from - input.training.to < (input.horizonMinutes + 1) * 60000) return fail();
  if (!input.source || Object.keys(input.source).sort().join(',') !== 'environment,exchange,market') return fail();
  freezeForwardOutcome({ symbol: input.symbols[0], source: input.source, observedAt: now, entryPrice: 1, direction: 'long', horizonMinutes: input.horizonMinutes });
  if (!['mean_direction_return_pct','simulated_net_return_pct'].includes(input.primaryMetric)
    || (input.primaryMetric === 'simulated_net_return_pct' ? typeof input.costModelIdentity !== 'string' || !/^[a-f0-9]{64}$/.test(input.costModelIdentity) : input.costModelIdentity !== null)
    || !probability(input.baselineMinProbability) || !probability(input.challengerMinProbability)
    || input.baselineMinProbability === input.challengerMinProbability
    || !Number.isSafeInteger(input.minEffectiveSamplesPerArm) || input.minEffectiveSamplesPerArm < 1
    || !probability(input.maxDueMissingRate) || input.maxDueMissingRate === 1) return fail();
  const body = { ...structuredClone(input), symbols: [...input.symbols].sort(), version: 1 as const, registeredAt: now,
    changedParameter: 'minProbability' as const, selectionRule: 'shared_nonoverlapping_cohort_before_threshold_filter' as const,
    stoppingRule: 'fixed_holdout_end_no_early_success' as const, automaticPromotion: false as const };
  return { ...body, hash: digest(body) };
}

/** Hash checks detect accidental edits, not trusted timestamps or external data completeness. */
export function verifyForwardExperiment(protocol: ForwardExperimentProtocol): void {
  if (!protocol || typeof protocol !== 'object') return fail();
  const { hash, version, registeredAt, changedParameter, selectionRule, stoppingRule, automaticPromotion, ...input } = protocol;
  const expected = freezeForwardExperiment(input, registeredAt);
  if (digest(protocol) !== digest(expected)) throw new Error('forward_experiment_protocol_mismatch');
}

/** Both partitions are [from,to); outcomes touching the next boundary are purged, never shifted. */
export function classifyForwardExperimentTime(protocol: ForwardExperimentProtocol, observedAt: number, targetAt: number) {
  verifyForwardExperiment(protocol);
  if (![observedAt,targetAt].every(Number.isSafeInteger) || targetAt <= observedAt) return fail();
  if (observedAt >= protocol.training.from && observedAt < protocol.training.to) {
    return targetAt < protocol.training.to ? 'training' : 'purged_training_boundary';
  }
  if (observedAt >= protocol.holdout.from && observedAt < protocol.holdout.to) {
    return targetAt < protocol.holdout.to ? 'holdout' : 'purged_holdout_boundary';
  }
  return 'outside';
}
