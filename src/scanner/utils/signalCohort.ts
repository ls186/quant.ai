import {evidenceTime, object, type EvidenceRow} from '../../quant/holdingDiagnostics';
import type {buildHistoricalEntries} from './historicalEntries';

type Entry = ReturnType<typeof buildHistoricalEntries>['items'][number];
const symbolKey = (value: unknown) => String(value || '').toUpperCase().replace(/[-_]?USDT$/, '');
const environmentId = (value: unknown) => String(object(value).id || value || '');

/** A signal cohort uses exact persisted IDs, never symbol/time proximity as a link. */
export function buildScannerSignalCohort(signals: EvidenceRow[], candidates: EvidenceRow[], entries: Entry[],
  window: {from: number; to: number; outcomesUntil: number}, limit = 100) {
  if (![window.from, window.to, window.outcomesUntil].every(Number.isSafeInteger) ||
    window.from >= window.to || window.outcomesUntil < window.to) throw new Error('Invalid signal cohort window');
  const grouped = new Map<string, EvidenceRow[]>();
  for (const signal of signals) {
    const at = evidenceTime(signal.timestamp) ?? evidenceTime(signal.created_at);
    if (at === null || at < window.from || at >= window.to || !signal.id) continue;
    const id = String(signal.id);
    grouped.set(id, [...(grouped.get(id) || []), signal]);
  }
  const items = [...grouped].map(([signalId, rows]) => {
    const source = rows[0], symbol = symbolKey(source.symbol);
    const createdAt = (evidenceTime(source.timestamp) ?? evidenceTime(source.created_at))!;
    const conflictingSignal = rows.some(row => symbolKey(row.symbol) !== symbol ||
      (evidenceTime(row.timestamp) ?? evidenceTime(row.created_at)) !== createdAt);
    const linkedCandidates = candidates.filter(candidate => candidate.source_signal_id === signalId &&
      symbolKey(candidate.symbol) === symbol &&
      (evidenceTime(candidate.created_at) ?? Infinity) < window.outcomesUntil);
    const linkedEntries = new Map<string, Entry>();
    let ambiguous = conflictingSignal;
    for (const candidate of linkedCandidates) {
      if (!candidate.linked_position_uid) continue;
      const matches = entries.filter(entry => entry.positionUid === candidate.linked_position_uid && symbolKey(entry.symbol) === symbol &&
        entry.openedAt >= createdAt && entry.openedAt < window.outcomesUntil);
      const environment = environmentId(candidate.execution_environment);
      const scoped = environment ? matches.filter(entry => entry.environment === environment ||
        (entry.environment === null && matches.length === 1)) : matches;
      if (!environment && new Set(scoped.map(entry => entry.environment)).size > 1) {ambiguous = true; continue;}
      for (const entry of scoped) {
        if (entry.owner !== 'scanner' || entry.status === 'incomplete') {ambiguous = true; continue;}
        const competingClaim = candidates.some(other => other.source_signal_id && other.source_signal_id !== signalId &&
          other.linked_position_uid === entry.positionUid && symbolKey(other.symbol) === symbol &&
          (evidenceTime(other.created_at) ?? Infinity) <= entry.openedAt &&
          (!other.execution_environment || !entry.environment || environmentId(other.execution_environment) === entry.environment));
        if (competingClaim) {ambiguous = true; continue;}
        linkedEntries.set(JSON.stringify([entry.environment,entry.positionUid]), entry);
      }
    }
    const state = ambiguous ? 'ambiguous' : linkedEntries.size ? 'entry_recorded' : linkedCandidates.length ? 'candidate_only' : 'no_linked_candidate';
    return {signalId, symbol, createdAt, state, candidateIds: [...new Set(linkedCandidates.map(candidate => String(candidate.id)))],
      positionUids: ambiguous ? [] : [...linkedEntries.values()].map(entry => entry.positionUid)};
  }).sort((a,b) => b.createdAt-a.createdAt || a.signalId.localeCompare(b.signalId));
  const entrySignals = items.filter(item => item.state === 'entry_recorded').length;
  return {population: 'market_signals_created_in_window' as const, window, linkMode: 'exact_signal_candidate_position_ids' as const,
    signalCount: items.length, signalsWithRecordedEntry: entrySignals,
    candidateOnly: items.filter(item => item.state === 'candidate_only').length,
    noLinkedCandidate: items.filter(item => item.state === 'no_linked_candidate').length,
    ambiguous: items.filter(item => item.state === 'ambiguous').length,
    observedEntryShare: items.length ? entrySignals/items.length : null,
    limitations: ['仅覆盖扫描信号至中期候选的精确关联链路，不涵盖量化信号或缺少候选关联的直开链路',
      '没有关联结果不等于已拒绝或没有交易；候选当前状态不用于推断过去的未成交原因',
      '份额以已保留账本为依据，缺失关联会低估开仓覆盖，不能解释为策略胜率'],
    items: items.slice(0, Math.max(1, Math.min(500, limit)))};
}
