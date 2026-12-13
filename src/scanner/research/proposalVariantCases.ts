import { replayObservationId, type CapturedAggregationInputs } from './capturedAggregationReplay';
import { inspectRecordedDispatch, type compareObservedDispatch, type compareProposalDispatch } from './scannerReplayDispatchEvidence';
import type { auditProposalDownstreamEvidence } from './proposalDownstreamEvidence';

type Comparison = ReturnType<typeof compareProposalDispatch>;
type Archive = Pick<CapturedAggregationInputs, 'signalDispatch' | 'clock' | 'sealedAt' | 'emittedSignalIds'>;
type TargetRows = Awaited<ReturnType<typeof auditProposalDownstreamEvidence>>['rows'];
type Dispatch = NonNullable<ReturnType<typeof inspectRecordedDispatch>>['delivered'][number];

function executionForDispatch(dispatch: Dispatch, row: TargetRows[number] | undefined) {
  if (!row || row.signalId !== dispatch.signalId ||
    row.observationId !== replayObservationId({ symbol: dispatch.symbol, timestamp: dispatch.observedAt }) ||
    row.scannerDispatch.status !== 'observed' || row.scannerDispatch.exactSignalHash !== dispatch.exactSignalHash ||
    row.scannerDispatch.route !== dispatch.route) return { variantExecution: 'not_evaluated' };
  const variantExecution = row.openingOrder.status === 'verified_fill' && row.settlement.status === 'verified_closed'
    ? 'verified_testnet_settlement' : row.openingOrder.status === 'verified_fill'
      ? 'verified_testnet_open' : row.openingOrder.status === 'verified_unfilled'
        ? 'verified_testnet_unfilled' : 'observed_target_dispatch';
  return { variantExecution, variantEvidence: {
    signalId: dispatch.signalId, environmentId: row.environmentId, dispatchHash: dispatch.exactSignalHash,
    model: row.modelSignalBinding.status, ai: row.ai.status, cooldown: row.cooldown.status, rateLimit: row.rateLimit.status,
    account: row.account.status, book: row.book.status, openingOrder: row.openingOrder.status, settlement: row.settlement.status,
  } };
}

/** Post-aggregation route changes can have their own target account outcome. */
export function bindRecordedDispatchCases(comparison: ReturnType<typeof compareObservedDispatch>, targetRows: TargetRows) {
  if (comparison.status !== 'changed') return [];
  const ledger = new Map(targetRows.map(row => [row.signalId, row]));
  if (ledger.size !== targetRows.length) return [];
  return comparison.cases.map(change => ({ ...change, ...(change.target
    ? executionForDispatch(change.target, ledger.get(change.target.signalId))
    : { variantExecution: 'observed_target_not_dispatched' }) }));
}

/** Attach factual target-account outcomes only after the caller has compared both complete batches. */
export function bindProposalVariantCases(comparison: Comparison, target: Archive, targetRows: TargetRows) {
  const recorded = inspectRecordedDispatch(target);
  if (comparison.status !== 'changed' || !recorded) return comparison.cases;
  const aggregate = new Map(recorded.aggregate.map(signal => [JSON.stringify([signal.symbol, signal.observedAt]), signal]));
  const delivered = new Map(recorded.delivered.map(signal => [signal.signalId, signal]));
  const ledger = new Map(targetRows.map(row => [row.signalId, row]));
  if (aggregate.size !== recorded.aggregate.length || ledger.size !== targetRows.length) return comparison.cases;
  return comparison.cases.map(change => {
    const observed = aggregate.get(change.observationId);
    if (!change.variant) return observed ? change : { ...change, variantExecution: 'observed_target_not_emitted' };
    if (!observed || observed.payloadHash !== change.variant.payloadHash || observed.side !== change.variant.side) return change;
    const dispatch = delivered.get(observed.signalId);
    if (!dispatch) return { ...change, variantExecution: 'observed_target_not_dispatched', variantEvidence: { signalId: observed.signalId } };
    return { ...change, ...executionForDispatch(dispatch, ledger.get(observed.signalId)) };
  });
}
