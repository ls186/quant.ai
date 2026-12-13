import { buildHoldingDiagnostics, evidenceTime, object, type HoldingEvidence, type EvidenceRow, type HoldingWindow } from '../../quant/holdingDiagnostics';

const symbolKey = (value: unknown) => String(value || '').toUpperCase().replace(/[-_]?USDT$/, '');
const candidateEnvironment = (value: unknown): string | null => {
  const id = object(value).id || value;
  return typeof id === 'string' && /^(binance|okx|gate):(testnet|live):[a-f0-9]{24}$/.test(id) ? id : null;
};
type Owner = 'scanner' | 'quant' | 'unknown';
const origins = ['scanner', 'quantRegular', 'quantCadence', 'other', 'unknown'] as const;
type Origin = typeof origins[number];
export type EntrySettlement = {
  environment: string; positionUid: string; openingOrderId: string; closedAt: number;
  grossUsdt: number; feeUsdt: number; fundingUsdt: number; netUsdt: number;
};

function summarize(entries: {closedAt: number | null; status: string; netUsdt: number | null}[], total: number) {
  const settled = entries.filter(entry => entry.netUsdt !== null)
    .sort((a, b) => a.closedAt! - b.closedAt!);
  const positive = settled.filter(entry => entry.netUsdt! > 1e-8);
  const negative = settled.filter(entry => entry.netUsdt! < -1e-8);
  const gains = positive.reduce((sum, entry) => sum + entry.netUsdt!, 0);
  const losses = -negative.reduce((sum, entry) => sum + entry.netUsdt!, 0);
  let balance = 0, peak = 0, maxRealizedDrawdownUsdt = 0;
  // Fills closed at the same instant do not establish an intratimestamp order.
  const netByClosedAt = new Map<number, number>();
  for (const entry of settled) {
    const at = entry.closedAt!;
    netByClosedAt.set(at, (netByClosedAt.get(at) ?? 0) + entry.netUsdt!);
  }
  for (const net of netByClosedAt.values()) {
    balance += net;
    peak = Math.max(peak, balance);
    maxRealizedDrawdownUsdt = Math.max(maxRealizedDrawdownUsdt, peak - balance);
  }
  return {opened: entries.length, share: total ? entries.length / total : null,
    closed: entries.filter(entry => entry.status === 'closed').length, settled: settled.length,
    wins: positive.length, losses: negative.length, flat: settled.length - positive.length - negative.length,
    winRate: settled.length ? positive.length / settled.length : null,
    netUsdt: settled.length ? balance : null, meanNetUsdt: settled.length ? balance / settled.length : null,
    profitFactor: losses > 0 ? gains / losses : null,
    maxRealizedDrawdownUsdt: settled.length ? maxRealizedDrawdownUsdt : null};
}

type BeforeFundingProof = { grossUsdt: number; feeUsdt: number; netUsdt: number };

function summarizeBeforeFunding(entries: {closedAt: number | null; status: string; beforeFunding: BeforeFundingProof | null}[]) {
  const {closed, settled, wins, losses, flat, winRate, netUsdt, meanNetUsdt, profitFactor, maxRealizedDrawdownUsdt} =
    summarize(entries.map(entry => ({...entry, netUsdt: entry.beforeFunding?.netUsdt ?? null})), entries.length);
  return {closed, verified: settled, wins, losses, flat, winRate,
    grossUsdt: settled ? entries.reduce((sum, entry) => sum + (entry.beforeFunding?.grossUsdt ?? 0), 0) : null,
    feeUsdt: settled ? entries.reduce((sum, entry) => sum + (entry.beforeFunding?.feeUsdt ?? 0), 0) : null,
    netBeforeFundingUsdt: netUsdt, meanBeforeFundingUsdt: meanNetUsdt, profitFactor, maxRealizedDrawdownUsdt};
}

/** Classifies actual entry lifecycles. Routing labels and nearby timestamps are not ownership proof. */
export function buildHistoricalEntries(evidence: HoldingEvidence, candidates: EvidenceRow[], window: HoldingWindow, symbol?: string,
  settlements: EntrySettlement[] = [], outcomesUntil = window.to) {
  if (!Number.isSafeInteger(outcomesUntil) || outcomesUntil < window.to) throw new Error('Invalid entry settlement cutoff');
  const diagnostics = buildHoldingDiagnostics(evidence, {...window, to: outcomesUntil});
  const settlementsByPosition = new Map<string, EntrySettlement[]>();
  for (const settlement of settlements) {
    const key = JSON.stringify([settlement.environment, settlement.positionUid]);
    const group = settlementsByPosition.get(key) ?? [];
    group.push(settlement);
    settlementsByPosition.set(key, group);
  }
  const all = diagnostics.lifecycles;
  const items = all.filter(lifecycle => lifecycle.scope === 'within_window' && lifecycle.openedAt !== null &&
    lifecycle.openedAt < window.to &&
    (!symbol || symbolKey(lifecycle.symbol).includes(symbolKey(symbol)))).map(lifecycle => {
    const sameUid = all.filter(other => other.positionUid === lifecycle.positionUid);
    const knownEnvironments = new Set(evidence.fills.filter(fill => fill.position_uid === lifecycle.positionUid &&
      (evidenceTime(fill.timestamp) ?? Infinity) < window.to).map(fill => String(fill.environment)));
    const matchingCandidates = candidates.filter(candidate => candidate.linked_position_uid === lifecycle.positionUid &&
      symbolKey(candidate.symbol) === symbolKey(lifecycle.symbol) &&
      (evidenceTime(candidate.created_at) ?? Infinity) < window.to);
    const candidateEnvironments = new Set(matchingCandidates.map(candidate => candidateEnvironment(candidate.execution_environment)).filter(Boolean));
    const scopedCandidate = matchingCandidates.filter(candidate => {
      const environment = candidateEnvironment(candidate.execution_environment);
      if (candidate.execution_environment && !environment) return false;
      if (lifecycle.environment && environment) return environment === lifecycle.environment;
      return sameUid.length === 1 && knownEnvironments.size <= 1 && candidateEnvironments.size <= 1;
    });
    const openingOrderIds = new Set([
      ...evidence.fills.filter(fill => fill.position_uid === lifecycle.positionUid && fill.environment === lifecycle.environment &&
        fill.type === 'open' && (evidenceTime(fill.timestamp) ?? Infinity) < window.to).map(fill => String(fill.order_id)),
      ...evidence.trades.filter(trade => trade.position_uid === lifecycle.positionUid && trade.type === 'open' &&
        trade.status === 'filled' && sameUid.length === 1 && (evidenceTime(trade.timestamp) ?? Infinity) < window.to).map(trade => String(trade.order_id)),
    ]);
    const quantOrders = evidence.orders.filter(order => order.action === 'open' && order.environment === lifecycle.environment &&
      symbolKey(order.symbol) === symbolKey(lifecycle.symbol) && openingOrderIds.has(String(order.order_id)) &&
      (evidenceTime(order.created_at) ?? Infinity) < window.to && typeof object(object(order.context_json).signal).strategy === 'string');
    const frozenQuant = evidence.positions.some(position => position.position_uid === lifecycle.positionUid && sameUid.length === 1 && knownEnvironments.size <= 1 &&
      symbolKey(position.symbol) === symbolKey(lifecycle.symbol) &&
      (evidenceTime(position.opened_at) ?? Infinity) < window.to &&
      (Object.keys(object(object(position.intent_note).multiQuant)).length > 0 || String(position.opened_strategy || '').startsWith('multi_quant:')));
    const hasScanner = scopedCandidate.length > 0, hasQuant = quantOrders.length > 0 || frozenQuant;
    const owner: Owner = hasScanner === hasQuant ? 'unknown' : hasScanner ? 'scanner' : 'quant';
    const validation = new Set(quantOrders.map(order => object(object(order.context_json).signal).validation ?? null));
    const origin: Origin = owner === 'scanner' ? 'scanner' : owner === 'quant' && validation.size === 1
      ? validation.has('testnet_cadence') ? 'quantCadence' : validation.has(null) ? 'quantRegular' : 'unknown'
      : 'unknown';
    const exactSettlements = (settlementsByPosition.get(JSON.stringify([lifecycle.environment, lifecycle.positionUid])) ?? [])
      .filter(settlement => openingOrderIds.has(settlement.openingOrderId) && settlement.closedAt === lifecycle.closedAt);
    const settlement = exactSettlements.length === 1 && lifecycle.status === 'closed' && lifecycle.evidenceBasis === 'owned_fills' && !lifecycle.issues.length
      ? exactSettlements[0] : undefined;
    const netUsdt = settlement && [settlement.grossUsdt, settlement.feeUsdt, settlement.fundingUsdt, settlement.netUsdt].every(Number.isFinite)
      && lifecycle.feeUsdt !== null && Math.abs(settlement.feeUsdt - lifecycle.feeUsdt) < 1e-6
      && lifecycle.realizedGrossPnlUsdt !== null && Math.abs(settlement.grossUsdt - lifecycle.realizedGrossPnlUsdt) < 1e-6
      && Math.abs(settlement.grossUsdt - settlement.feeUsdt + settlement.fundingUsdt - settlement.netUsdt) < 1e-6
      ? settlement.netUsdt : null;
    const beforeFunding = lifecycle.environment && lifecycle.status === 'closed' &&
      lifecycle.evidenceBasis === 'owned_fills' && !lifecycle.issues.length &&
      lifecycle.realizedGrossPnlUsdt !== null && lifecycle.feeUsdt !== null &&
      lifecycle.realizedNetBeforeFundingUsdt !== null &&
      [lifecycle.realizedGrossPnlUsdt, lifecycle.feeUsdt, lifecycle.realizedNetBeforeFundingUsdt].every(Number.isFinite)
      ? {grossUsdt: lifecycle.realizedGrossPnlUsdt, feeUsdt: lifecycle.feeUsdt, netUsdt: lifecycle.realizedNetBeforeFundingUsdt}
      : null;
    return {environment: lifecycle.environment, positionUid: lifecycle.positionUid, symbol: lifecycle.symbol,
      openingOrderIds: [...openingOrderIds],
      openedAt: lifecycle.openedAt!, closedAt: lifecycle.closedAt, status: lifecycle.status,
      owner, origin, netUsdt, beforeFunding, ownershipReason: hasScanner && hasQuant ? 'conflicting_ownership' : owner === 'unknown' ? 'no_exact_ownership' :
        hasScanner ? 'linked_candidate' : quantOrders.length ? 'frozen_quant_order' : 'frozen_quant_position',
      evidenceBasis: lifecycle.evidenceBasis, issues: lifecycle.issues};
  });
  const byOrigin = Object.fromEntries(origins.map(origin =>
    [origin, summarize(items.filter(item => item.origin === origin), items.length)])) as Record<Origin, ReturnType<typeof summarize>>;
  const entriesByEnvironment = new Map<string, typeof items>();
  for (const item of items) {
    if (!item.environment) continue;
    const entries = entriesByEnvironment.get(item.environment);
    if (entries) entries.push(item);
    else entriesByEnvironment.set(item.environment, [item]);
  }
  const beforeFunding = {
    unscopedClosed: items.filter(item => item.status === 'closed' && !item.environment).length,
    byEnvironment: [...entriesByEnvironment].sort(([a], [b]) => a.localeCompare(b)).map(([environment, entries]) => ({
      environment, total: summarizeBeforeFunding(entries),
      byOrigin: Object.fromEntries(origins.map(origin => [origin, summarizeBeforeFunding(entries.filter(item => item.origin === origin))])) as
        Record<Origin, ReturnType<typeof summarizeBeforeFunding>>,
    })),
  };
  const summarizeAfterFunding = (entries: typeof items) => {
    const summary = summarize(entries, entries.length);
    return {closed: summary.closed, verified: summary.settled, netUsdt: summary.netUsdt,
      maxRealizedDrawdownUsdt: summary.maxRealizedDrawdownUsdt};
  };
  const afterFunding = {
    byEnvironment: [...entriesByEnvironment].sort(([a], [b]) => a.localeCompare(b)).map(([environment, entries]) => ({
      environment, total: summarizeAfterFunding(entries),
      byOrigin: Object.fromEntries(origins.map(origin => [origin, summarizeAfterFunding(entries.filter(item => item.origin === origin))])) as
        Record<Origin, ReturnType<typeof summarizeAfterFunding>>,
    })),
  };
  return {
    window, outcomesUntil, population: 'lifecycles_first_opened_in_window' as const,
	filters: {symbol: symbol || null, eventRouteApplied: false, eventReasonApplied: false},
    openedLifecycleCount: items.length,
    byOrigin, beforeFunding, afterFunding,
    byOwner: {scanner: items.filter(item => item.owner === 'scanner').length,
      quant: items.filter(item => item.owner === 'quant').length, unknown: items.filter(item => item.owner === 'unknown').length},
    closedByWindowEnd: items.filter(item => item.status === 'closed').length,
    openAtWindowEnd: items.filter(item => item.status === 'open').length,
    incompleteLifecycleCount: items.filter(item => item.status === 'incomplete').length,
    fillBackedLifecycleCount: items.filter(item => item.evidenceBasis === 'owned_fills').length,
    aggregateOnlyLifecycleCount: items.filter(item => item.evidenceBasis === 'aggregate_trades').length,
    unknownEnvironmentCount: items.filter(item => !item.environment).length,
    missingSources: evidence.missingTables, excludedEvidence: diagnostics.excludedEvidence,
    items: items.sort((a, b) => b.openedAt - a.openedAt || a.positionUid.localeCompare(b.positionUid)),
  };
}
