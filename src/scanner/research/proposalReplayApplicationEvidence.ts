import type { prepareProposalScannerReplay } from './proposalScannerReplay';

export function assessRecordedStageReplay(
  observations: readonly { observationId: string; discovery: { discovered: boolean } }[],
  checks: readonly { observationId: string; gateId: string; stage: string; status: string }[],
) {
  const byObservation = new Map<string, (typeof checks)[number][]>();
  for (const check of checks) {
    const rows = byObservation.get(check.observationId) ?? [];
    rows.push(check);
    byObservation.set(check.observationId, rows);
  }
  const matchedObservations = observations.filter(({ observationId, discovery }) => {
    const rows = byObservation.get(observationId) ?? [];
    return rows.filter(row => row.gateId === 'candidate_evidence' && row.stage === 'discovery').length === 1 &&
      (!discovery.discovered || rows.some(row => row.gateId === 'aggregation_terminal')) &&
      rows.every(row => row.status === 'match');
  }).length;
  const status = checks.some(check => check.status === 'different') ? 'different'
    : observations.length && matchedObservations === observations.length &&
      checks.every(check => check.status === 'match') ? 'match' : 'unknown';
  return { status, matchedObservations };
}

export function assessProposalReplayApplication(
  binding: Awaited<ReturnType<typeof prepareProposalScannerReplay>>['binding'],
  evidence: {
    usable: boolean;
    baseline: Record<string, number>;
    variant: Record<string, number>;
    matchedStages: Set<string>;
    coverageWarnings: string[];
  },
) {
  const unmodeled = new Set(binding.unmodeledWrites);
  const unverified = new Set(binding.runtimeEffectsUnverified);
  const writes = binding.projection.changedWrites.map(key => {
    const stage = binding.modeledGates[key];
    const baseline = stage ? evidence.baseline[stage] ?? 0 : 0;
    const variant = stage ? evidence.variant[stage] ?? 0 : 0;
    const status = unmodeled.has(key) ? 'unmodeled'
      : unverified.has(key) ? 'runtime_override_unverified'
      : !stage || !evidence.usable || !baseline || !variant || !evidence.matchedStages.has(stage) ? 'missing_stage_evidence'
      : stage === 'cooldown' && evidence.coverageWarnings.includes('warm_cache_and_prior_cooldown_state_not_restored') ? 'prior_cooldown_unavailable'
      : 'observed_in_replay';
    return { key, stage, status, baseline, variant };
  });
  return { scope: 'configuration_gate_observation' as const,
    status: !writes.length ? 'no_changes' : writes.every(row => row.status === 'observed_in_replay') ? 'observed' : 'incomplete',
    writes };
}
