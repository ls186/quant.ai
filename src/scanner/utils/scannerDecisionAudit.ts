const outcomes = [
  'scanner_llm_hold', 'scanner_llm_reject', 'scanner_llm_deferred_entry', 'scanner_llm_open_without_tool',
  'scanner_llm_open_reported', 'scanner_llm_open_tool_called', 'scanner_llm_incomplete',
] as const;
type Outcome = typeof outcomes[number];

type ScannerDecisionAudit = {
  version: 1;
  signalId: string;
  symbol: string;
  grade: string | null;
  score: number | null;
  outcome: Outcome;
  deferredAlertId?: string;
};

type Trigger = {
  details: string;
  symbol: string;
  signal?: {signalId?: string; grade?: string; score?: number};
  scannerEntryRecheck?: {origin: {signal: {signalId: string}}};
};

export function buildScannerDecisionAudit(trigger: Trigger | undefined, facts: {
  complete: boolean;
  newPositionDecision?: string;
  openedPosition: boolean;
  actions: readonly {toolName: string}[];
  deferredScannerAlertId?: string;
}): ScannerDecisionAudit | undefined {
  if (!trigger || (!trigger.details.startsWith('scanner:') && !trigger.scannerEntryRecheck)) return;
  const signal = trigger.signal;
  const recheckId = trigger.scannerEntryRecheck?.origin.signal.signalId;
  if (signal?.signalId && recheckId && signal.signalId !== recheckId) return;
  const signalId = signal?.signalId || recheckId;
  if (!signalId || !trigger.symbol) return;
  let outcome: Outcome = 'scanner_llm_incomplete';
  const deferredAlertId = !trigger.scannerEntryRecheck && facts.deferredScannerAlertId?.trim();
  if (facts.openedPosition) outcome = 'scanner_llm_open_reported';
  else if (facts.actions.some(action => action.toolName === 'openPosition')) outcome = 'scanner_llm_open_tool_called';
  else if (deferredAlertId) outcome = 'scanner_llm_deferred_entry';
  else if (facts.complete) {
    if (facts.newPositionDecision === 'hold') outcome = 'scanner_llm_hold';
    if (facts.newPositionDecision === 'reject') outcome = 'scanner_llm_reject';
    if (facts.newPositionDecision === 'open') outcome = 'scanner_llm_open_without_tool';
  }
  return {version: 1, signalId, symbol: trigger.symbol, grade: signal?.grade || null,
    score: typeof signal?.score === 'number' && Number.isFinite(signal.score) ? signal.score : null, outcome,
    ...(outcome === 'scanner_llm_deferred_entry' && deferredAlertId ? {deferredAlertId} : {})};
}

export function readScannerDecisionAudit(value: unknown): ScannerDecisionAudit | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const row = value as Record<string, unknown>;
  if (row.version !== 1 || typeof row.signalId !== 'string' || !row.signalId ||
    typeof row.symbol !== 'string' || !row.symbol || (row.grade !== null && typeof row.grade !== 'string') ||
    (row.score !== null && (typeof row.score !== 'number' || !Number.isFinite(row.score))) ||
    !outcomes.includes(row.outcome as Outcome)) return;
  if (row.outcome === 'scanner_llm_deferred_entry'
    ? typeof row.deferredAlertId !== 'string' || !row.deferredAlertId.trim()
    : row.deferredAlertId !== undefined) return;
  return {version: 1, signalId: row.signalId, symbol: row.symbol, grade: row.grade, score: row.score, outcome: row.outcome as Outcome,
    ...(typeof row.deferredAlertId === 'string' ? {deferredAlertId: row.deferredAlertId} : {})};
}
