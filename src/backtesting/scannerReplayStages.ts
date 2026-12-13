import type { ScannerRuntimeConfig } from '../scanner/config';

export const aggregationFields = {
  SCANNER_MIN_GRADE: ['minGrade', 'minSignalGrade'],
  FORWARD_EVAL_ENABLED: ['enableForwardEvaluation', 'enableForwardEvaluation'],
  FORWARD_HORIZON_MINUTES: ['forwardHorizonMinutes', 'forwardHorizonMinutes'],
  FORWARD_MIN_WIN_PROBABILITY: ['forwardMinWinProbability', 'forwardMinWinProbability'],
  FORWARD_MIN_RISK_REWARD: ['forwardMinRiskReward', 'forwardMinRiskReward'],
  FORWARD_MAX_UNCERTAINTY: ['forwardMaxUncertainty', 'forwardMaxUncertainty'],
  FORWARD_WAIT_AS_BLOCK: ['forwardWaitAsBlock', 'forwardWaitAsBlock'],
  FORWARD_REGIME_THRESHOLDS: ['forwardRegimeThresholds', 'forwardRegimeThresholds'],
} satisfies Record<string, [string, keyof ScannerRuntimeConfig]>;

export const deduplicatorFields = {
  SCANNER_DEDUP_COOLDOWN_MS: ['cooldownMs', 'dedupCooldownMs'],
  SCANNER_DEDUP_MIN_SCORE_DELTA: ['minScoreDelta', 'dedupMinScoreDelta'],
  SCANNER_DEDUP_GRADE_UPGRADE_BYPASS: ['gradeUpgradeBypass', 'dedupGradeUpgradeBypass'],
} satisfies Record<string, [string, keyof ScannerRuntimeConfig]>;

export const aggregationPolicies = new Set([
  'FORWARD_EVAL_ENABLED', 'FORWARD_HORIZON_MINUTES', 'FORWARD_MIN_WIN_PROBABILITY', 'FORWARD_MIN_RISK_REWARD',
  'FORWARD_MAX_UNCERTAINTY', 'FORWARD_WAIT_AS_BLOCK', 'FORWARD_REGIME_THRESHOLDS',
  'ANTI_CHASE_MODE', 'PRICE_SPIKE_PERCENT', 'VOLUME_SPIKE_MULTIPLIER', 'ANTI_CHASE_EMA_DEVIATION_PCT', 'ANTI_CHASE_CONSECUTIVE_MOVE_PCT',
]);

export const filterReplayGatePattern = /^filter:[a-z][a-z0-9_]*$/;

/** Only stages the production scanner replay actually runs belong here. */
export function proposalReplayGate(key: string): string | undefined {
  if (filterReplayGatePattern.test(key)) return key;
  if (key === 'runtime:SCANNER_MIN_GRADE') return 'grade';
  if (!key.startsWith('runtime:')) return;
  const name = key.slice('runtime:'.length);
  if (Object.hasOwn(deduplicatorFields, name)) return 'cooldown';
  if (Object.hasOwn(aggregationFields, name)) return 'forward';
  if (aggregationPolicies.has(name)) return 'anti_chase';
}
