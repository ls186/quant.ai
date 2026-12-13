import { z } from 'zod';
import { identityHash } from '../../backtesting/experimentIdentity';
import { persistedBacktestConfigurationHash, readBacktestApplicationRows } from '../../backtesting/backtestApplicationProjection';
import { capturedBookRequestKey, capturedCandleRequestKey, capturedScannerMarketSource, indexCapturedBooks, indexCapturedCandleRows, prepareCapturedAggregationReplay,
  usableCaptureBook, usableCaptureCandles, type CapturedAggregationInputs } from './capturedAggregationReplay';
import type { AggregationReplayArm } from './aggregationReplayInput';
import { auditProposalDownstreamEvidence } from './proposalDownstreamEvidence';
import { compareObservedDispatch, inspectRecordedDispatch } from './scannerReplayDispatchEvidence';
import type { prepareProposalScannerReplay } from './proposalScannerReplay';
import type { Client } from '@libsql/client';

type Projection = Awaited<ReturnType<typeof prepareProposalScannerReplay>>['binding']['projection'];
type BaselineEvidence = Pick<Awaited<ReturnType<typeof auditProposalDownstreamEvidence>>, 'rows'>;
const zeroExposure = z.object({ positions: z.literal(0), orders: z.literal(0) });
const flatBoundary = z.object({ sha256: z.string(), payload: z.object({
  protocol: z.literal('proposal_testnet_flat_boundary_v1'), proposalHash: z.string(), baselineCaptureHash: z.string(),
  targetConfigHash: z.string(), environmentId: z.string(), startedAt: z.number().int(), completedAt: z.number().int(),
  before: zeroExposure, after: zeroExposure,
}).strict() }).strict();
type FlatBoundary = { flatBoundary: unknown; baselineEvidence: BaselineEvidence };

export function compareProposalTargetPolicies(expected: AggregationReplayArm, recorded: AggregationReplayArm,
  expectedPipeline: CapturedAggregationInputs['pipeline'], recordedPipeline: CapturedAggregationInputs['pipeline'], candleReadFaults: number) {
  if (candleReadFaults) return { status: 'input_unverified' as const, supplied: {}, conflicts: [] };
  const components = ({ filters, aggregator, deduplicator, structureMode }: AggregationReplayArm) =>
    ({ filters: Object.entries(filters), aggregator, deduplicator, structureMode });
  const conflicts = Object.keys(recorded.runtime).filter(key => Object.hasOwn(expected.runtime, key) && expected.runtime[key] !== recorded.runtime[key]).sort();
  if (conflicts.length || identityHash(components(expected)) !== identityHash(components(recorded)) ||
    identityHash(expectedPipeline) !== identityHash(recordedPipeline)) return { status: 'mismatch' as const, supplied: {}, conflicts };
  const supplied = Object.fromEntries(Object.entries(recorded.runtime).filter(([key]) => !Object.hasOwn(expected.runtime, key)));
  return { status: 'compatible' as const, supplied, conflicts };
}

/** An independently run testnet target can supply outcomes for its own account and configuration. */
export async function prepareProposalTargetObservation(rawBaseline: unknown, rawTarget: unknown, executionCaptures: unknown,
  targetDb: Pick<Client, 'execute'>, projection: Projection, boundary?: FlatBoundary) {
  const baseline = prepareCapturedAggregationReplay(rawBaseline, {});
  const target = prepareCapturedAggregationReplay(rawTarget, {});
  const source = baseline.capture!, capture = target.capture!;
  const targetRows = await readBacktestApplicationRows(targetDb);
  if (!projection.changedWrites.length || !targetRows.hasRuntime ||
    persistedBacktestConfigurationHash(targetRows) !== projection.targetConfigHash ||
    capture.configurationStable !== true || capture.persistedConfigHash !== projection.targetConfigHash ||
    capture.persistedConfigHashAfter !== projection.targetConfigHash) throw new Error('proposal_target_config_mismatch');
  const observationsHash = identityHash({ source: baseline.source, observations: baseline.observations });
  if (identityHash({ source: target.source, observations: target.observations }) !== observationsHash)
    throw new Error('proposal_target_observations_mismatch');
  if (capture.build.mode !== 'bundled' || source.build.mode !== 'bundled' ||
    !/^[a-f0-9]{64}$/.test(String(source.build.sourceHash)) || capture.build.sourceHash !== source.build.sourceHash ||
    capture.build.commit !== source.build.commit) throw new Error('proposal_target_build_mismatch');
  const exchange = target.source.exchange;
  const testnet = new RegExp(`^${exchange}:testnet:[a-f0-9]{24}$`);
  if (!testnet.test(capture.executionEnvironmentId ?? '') ||
    !testnet.test(source.executionEnvironmentId ?? '')) throw new Error('proposal_target_environment_not_independent');
  const baselineMarket = capturedScannerMarketSource(baseline), targetMarket = capturedScannerMarketSource(target);
  if (!targetMarket || !baselineMarket || baselineMarket.mode !== targetMarket.mode)
    throw new Error('proposal_target_market_source_mismatch');
  if ((source.signalDispatch?.payloadHashVersion ?? 1) !== (capture.signalDispatch?.payloadHashVersion ?? 1))
    throw new Error('proposal_target_dispatch_hash_version_mismatch');
  const targetDispatch = inspectRecordedDispatch(capture);
  if (capture.status !== 'complete' || capture.coverageWarnings.includes('capture_omissions') || !targetDispatch)
    throw new Error('proposal_target_dispatch_unavailable');
  const sameAccount = capture.executionEnvironmentId === source.executionEnvironmentId;
  let flatBoundaryHash: string | undefined;
  if (sameAccount) {
    if (!boundary) throw new Error('proposal_target_environment_not_independent');
    const proof = flatBoundary.safeParse(boundary.flatBoundary);
    if (!proof.success) throw new Error('proposal_target_flat_boundary_invalid');
    const { payload, sha256 } = proof.data;
    const baselineDispatch = inspectRecordedDispatch(source);
    const baselineSignals = new Set(source.emittedSignalIds);
    if (sha256 !== identityHash(payload) || payload.proposalHash !== projection.proposalHash ||
      payload.baselineCaptureHash !== source.contentHash || payload.targetConfigHash !== projection.targetConfigHash ||
      payload.environmentId !== capture.executionEnvironmentId || source.configurationStable !== true || source.status !== 'complete' ||
      !baselineDispatch || source.coverageWarnings.includes('capture_omissions') || payload.startedAt <= source.sealedAt ||
      payload.completedAt < payload.startedAt || payload.completedAt >= capture.clock ||
      targetDispatch.aggregate.some(signal => baselineSignals.has(signal.signalId))) throw new Error('proposal_target_flat_boundary_invalid');
    const outcomes = new Map(boundary.baselineEvidence.rows.map(row => [row.signalId, row]));
    if (baselineDispatch.delivered.some(({ signalId }) => {
      const row = outcomes.get(signalId);
      if (row?.openingOrder.status === 'verified_unfilled') return Number(row.openingOrder.terminalAt) >= payload.startedAt;
      return row?.settlement.status !== 'verified_closed' || row.settlement.closedAt >= payload.startedAt;
    })) throw new Error('proposal_target_baseline_execution_unresolved');
    flatBoundaryHash = sha256;
  } else if (boundary) throw new Error('proposal_target_unexpected_flat_boundary');
  const baselineCandles = indexCapturedCandleRows(source);
  const candleReadFaults = capture.candleReads.filter(read => {
    const baselineRows = baselineCandles.get(capturedCandleRequestKey(read));
    return baselineRows?.size !== 1 || !usableCaptureCandles(read, capture) || !baselineRows.has(identityHash(read.rows));
  }).length;
  const baselineBooks = indexCapturedBooks(source);
  const bookReadFaults = (capture.bookReads ?? []).filter(read => {
    const baselineStats = baselineBooks.get(capturedBookRequestKey(read.request));
    return baselineStats?.size !== 1 || !usableCaptureBook(read, capture) || !baselineStats.has(identityHash(read.stats));
  }).length;
  const downstream = await auditProposalDownstreamEvidence(capture, executionCaptures, targetDb);
  const { signalDispatch, clock, sealedAt, emittedSignalIds } = capture;
  return {
    dispatchArchive: { signalDispatch, clock, sealedAt, emittedSignalIds },
    replayConfiguration: { arm: target.baseline, pipeline: capture.pipeline, recordedGates: capture.recordedGates },
    evidence: { scope: 'independent_testnet_observation' as const,
      isolation: sameAccount ? 'flat_testnet_boundary' : 'separate_testnet_accounts', ...(flatBoundaryHash && { flatBoundaryHash }),
      captureHash: capture.contentHash, observationsHash, marketSource: targetMarket.mode,
      environmentId: capture.executionEnvironmentId, baselineEnvironmentId: source.executionEnvironmentId,
      targetConfigHash: projection.targetConfigHash, candleReadFaults, bookReadFaults,
      recordedDispatchComparison: candleReadFaults || bookReadFaults ? { status: 'input_unverified' as const, cases: [] } : compareObservedDispatch(source, capture),
      downstream: { ...downstream, scope: 'observed_target_only' as const },
      eligibleForPromotion: false, fullDownstreamPassed: false },
  };
}
