import type { ForwardExperimentProtocol } from './forwardExperimentProtocol';

const object = (value: unknown): Record<string, any> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Conservative gate on exported registrations. It cannot measure unregistered outages or prove provenance. */
export function assessForwardExperimentCoverage(protocol: ForwardExperimentProtocol, snapshot: unknown) {
  const data = object(snapshot), source = object(data.source), capture = object(data.capture);
  const reasons: string[] = [];
  if (data.kind !== 'forward_experiment_snapshot' || data.version !== 1 || data.protocolHash !== protocol.hash
    || source.completeStoredWindows !== true || source.lookbackMinutes !== 1441
    || !count(source.rowsRead) || !Array.isArray(data.rows) || source.rowsRead !== data.rows.length) reasons.push('complete_export_not_verified');
  if (!count(source.readAt) || source.readAt < protocol.holdout.to) reasons.push('snapshot_predates_holdout_end');
  if (count(source.readAt) && source.readAt > Date.now()) reasons.push('snapshot_time_in_future');
  const partitions = {} as Record<'training' | 'holdout', { reasons: string[]; registeredUnits: number | null; retainedUnits: number | null }>;
  for (const name of ['training', 'holdout'] as const) {
    const entry = object(capture[name]), window = object(object(data.windows)[name]), issues: string[] = [];
    if (window.from !== protocol[name].from || window.to !== protocol[name].to) issues.push('capture_window_mismatch');
    if (entry.status !== 'available') issues.push('capture_ledger_unavailable');
    else {
      if (!['registered_attempts_for_frozen_symbols_all_sources_and_horizons','registered_attempts_for_frozen_symbols_source_and_horizon'].includes(entry.scope)) issues.push('unsupported_capture_scope');
      if (entry.scope === 'registered_attempts_for_frozen_symbols_source_and_horizon') {
        if (!count(entry.unknownScopeAttempts) || !count(entry.outOfScopeAttempts)) issues.push('invalid_scope_counts');
        if (entry.unknownScopeAttempts !== 0) issues.push('unknown_capture_scope');
      }
      const fields = ['registeredAttempts', 'failedAttempts', 'unfinishedAttempts', 'registeredUnits', 'retainedUnits', 'missingUnits'];
      if (fields.some(key => !count(entry[key])) || entry.retainedUnits > entry.registeredUnits
        || entry.registeredUnits > entry.registeredAttempts
        || entry.failedAttempts + entry.unfinishedAttempts > entry.registeredAttempts
        || entry.missingUnits !== entry.registeredUnits - entry.retainedUnits
        || entry.registeredUnitRetentionRate !== (entry.registeredUnits ? entry.retainedUnits / entry.registeredUnits : null)) issues.push('invalid_capture_counts');
      if (!count(entry.recordingStartedAt) || entry.recordingStartedAt > protocol[name].from || entry.windowPredatesLedger !== false) issues.push('window_predates_capture_ledger');
      if (entry.registeredUnits === 0) issues.push('no_registered_units');
      if (entry.missingUnits > 0) issues.push('registered_observations_missing');
      if (entry.failedAttempts > 0) issues.push('capture_attempts_failed');
      if (entry.unfinishedAttempts > 0) issues.push('capture_attempts_unfinished');
      // Exporters must not turn an unmeasurable population into a claimed zero or complete coverage.
      if (entry.unregisteredAttempts !== null || entry.completeCaptureCoverage !== false) issues.push('unsupported_capture_completeness_claim');
    }
    partitions[name] = { reasons: issues, registeredUnits: count(entry.registeredUnits) ? entry.registeredUnits : null,
      retainedUnits: count(entry.retainedUnits) ? entry.retainedUnits : null };
    reasons.push(...issues.map(reason => `${name}:${reason}`));
  }
  return { status: reasons.length ? 'requires_review' : 'registered_retention_checks_passed', reasons, partitions,
    completeCaptureCoverage: null, registrationProvenanceVerified: false,
    limitations: ['Legacy counts span all sources and horizons; scoped counts still require unknown-scope attempts to be resolved.',
      'Passing registration-retention checks does not prove all scan attempts were captured or the input file is authentic.'] };
}
