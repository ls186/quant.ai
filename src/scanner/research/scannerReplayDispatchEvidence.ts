import { identityHash } from '../../backtesting/experimentIdentity';
import type { CapturedAggregationInputs } from './capturedAggregationReplay';

type ReplaySignalIdentity = {
  signalId: string; symbol: string; side?: 'long' | 'short'; observedAt: number; payloadHash: string;
};
const identity = ({ symbol, side, observedAt, payloadHash }: ReplaySignalIdentity) => ({ symbol, side, observedAt, payloadHash });
const observation = ({ symbol, observedAt }: ReplaySignalIdentity) => JSON.stringify([symbol, observedAt]);
const sameSignal = (before: ReplaySignalIdentity, after: ReplaySignalIdentity) =>
  before.signalId === after.signalId && before.symbol === after.symbol && before.side === after.side &&
  before.observedAt === after.observedAt;

export function inspectRecordedDispatch(capture: Pick<CapturedAggregationInputs, 'signalDispatch' | 'clock' | 'sealedAt' | 'emittedSignalIds'>) {
  const archive = capture.signalDispatch;
  if (!archive?.complete || archive.omitted) return undefined;
  const aggregate = archive.events.filter(event => event.route === 'aggregation');
  const delivered = archive.events.filter(event => event.route !== 'aggregation');
  const byId = new Map(aggregate.map(event => [event.signalId, event]));
  if (byId.size !== aggregate.length || aggregate.length !== capture.emittedSignalIds.length ||
    aggregate.some((row, index) => row.signalId !== capture.emittedSignalIds[index]) ||
    new Set(delivered.map(row => row.signalId)).size !== delivered.length ||
    archive.events.some(row => row.recordedAt < capture.clock || row.recordedAt > capture.sealedAt) ||
    delivered.some(row => {
      const source = byId.get(row.signalId);
      return !source || !sameSignal(source, row) || row.recordedAt < source.recordedAt;
    })) return undefined;
  return { aggregate, delivered };
}

type DispatchSource = Pick<CapturedAggregationInputs, 'signalDispatch' | 'clock' | 'sealedAt' | 'emittedSignalIds'>;

export function compareObservedDispatch(baseline: DispatchSource, target: DispatchSource) {
  const before = inspectRecordedDispatch(baseline)?.delivered;
  const after = inspectRecordedDispatch(target)?.delivered;
  if (!before || !after) return { status: 'missing' as const, cases: [] };
  const index = (events: typeof before) => new Map(events.map(event => [observation(event), event]));
  const byBaseline = index(before), byTarget = index(after);
  if (byBaseline.size !== before.length || byTarget.size !== after.length)
    return { status: 'ambiguous' as const, cases: [] };
  const comparable = (event: typeof before[number]) => ({ ...identity(event), route: event.route });
  const cases = [...new Set([...byBaseline.keys(), ...byTarget.keys()])].flatMap(observationId => {
    const baseline = byBaseline.get(observationId), target = byTarget.get(observationId);
    if (baseline && target && identityHash(comparable(baseline)) === identityHash(comparable(target))) return [];
    return [{ observationId, baseline, target }];
  });
  const baselineCommonOrder = [...byBaseline.keys()].filter(id => byTarget.has(id));
  const targetCommonOrder = [...byTarget.keys()].filter(id => byBaseline.has(id));
  const orderChanged = baselineCommonOrder.some((id, index) => id !== targetCommonOrder[index]);
  return { status: cases.length || orderChanged ? 'changed' as const : 'unchanged' as const,
    baselineCount: before.length, targetCount: after.length, orderChanged, cases };
}

export function compareProposalDispatch(capture: DispatchSource, baseline: ReplaySignalIdentity[], variant: ReplaySignalIdentity[]) {
  const recorded = inspectRecordedDispatch(capture);
  const byObservation = (signals: ReplaySignalIdentity[]) => new Map(signals.map(signal => [observation(signal), signal]));
  const before = byObservation(baseline), after = byObservation(variant);
  const archived = byObservation(recorded?.aggregate ?? []);
  const cases = [...new Set([...before.keys(), ...after.keys()])].flatMap(observationId => {
    const baseline = before.get(observationId), variant = after.get(observationId);
    if (baseline && variant && identityHash(identity(baseline)) === identityHash(identity(variant))) return [];
    return [{ observationId, observedSignalId: archived.get(observationId)?.signalId,
      status: baseline ? variant ? 'payload_changed' : 'removed' : 'added', baseline, variant, variantExecution: 'not_evaluated' }];
  });
  const unambiguous = before.size === baseline.length && after.size === variant.length;
  const matchesObserved = recorded && unambiguous && identityHash(recorded.aggregate.map(identity)) === identityHash(baseline.map(identity));
  const unchanged = matchesObserved && !cases.length && identityHash(baseline.map(identity)) === identityHash(variant.map(identity));
  return { status: !recorded ? 'missing' : !matchesObserved ? 'baseline_mismatch' : unchanged ? 'unchanged' : 'changed',
    aggregationOrderChanged: identityHash([...before.keys()]) !== identityHash([...after.keys()]),
    recordedDispatches: recorded?.delivered.length, cases };
}
