import { z } from 'zod';
import { identityHash } from '../../backtesting/experimentIdentity';
import { candleDurationMs, candleOpenTimeMs } from '../../utils/candleTiming';
import type { MarketData } from '../types';
import type { FilterPipelineConfig } from '../pipeline/filterPipeline';
import type { AggregationReplayArm, AggregationReplayInput } from './aggregationReplayInput';
import type { BookReadRequest } from './scannerReplayCapture';

const record = z.record(z.string(), z.unknown());
const nonnegative = z.number().finite().nonnegative();
const bookStats = z.object({
  contract: z.string().min(1), depth: z.number().int().positive(), observedAt: z.number().int().positive(),
  bidTop: z.number().finite().positive(), askTop: z.number().finite().positive(), mid: z.number().finite().positive(),
  spreadPct: nonnegative, bidSize: nonnegative, askSize: nonnegative, bidNotional: nonnegative, askNotional: nonnegative,
  depthNotional: nonnegative, depthNotional5Bps: nonnegative, depthNotional10Bps: nonnegative,
  bidDepthNotional10Bps: nonnegative, askDepthNotional10Bps: nonnegative, quantoMultiplier: nonnegative,
  imbalance: nonnegative.max(1),
});
const captureSchema = z.object({
  protocol: z.literal('scanner_aggregation_observation_v1'), startedAt: z.number().int().positive(),
  sealedAt: z.number().int().positive(), contentHash: z.string(), configurationHash: z.string(),
  configurationStable: z.boolean().nullable(), build: record,
  persistedConfigHashAfter: z.string().nullable().optional(),
  observation: z.array(z.object({ ordinal: z.number().int().nonnegative(), market: record })).min(1).max(5000),
  configuration: z.object({
    marketSource: z.enum(['execution', 'binance_mainnet']).optional(),
    persistedConfigHash: z.string().nullable().optional(),
    replayLiquidityCheckedAt: z.number().int().positive().optional(),
    executionEnvironmentId: z.string().optional(),
    filters: z.array(z.object({ id: z.string().min(1) }).passthrough()).min(1),
    pipeline: z.object({ enabled: z.boolean(), parallelExecution: z.boolean(), batchSize: z.number().int().positive().max(5000) }),
    aggregator: record, deduplicator: record, maAlignmentBackgroundOnly: z.boolean(),
  }).passthrough(),
  outcome: z.object({ status: z.enum(['complete', 'incomplete']), emittedSignalIds: z.array(z.string()).max(4096).optional() }),
  gateObservations: z.array(z.object({ gateId: z.string(), symbol: z.string(), observedAt: z.number().optional(), candidateId: z.string().optional(),
    stage: z.string().optional(), reasonCode: z.string().optional(), action: z.string().optional(), stages: z.record(z.string(), z.string()).optional(),
    signalId: z.string().optional(), side: z.enum(['long', 'short']).optional(), recordedAt: z.number().int().positive().optional(),
  })).max(4096),
  signalDispatch: z.object({
    payloadHashVersion: z.union([z.literal(1), z.literal(2)]).optional(),
    complete: z.boolean(), omitted: z.number().int().nonnegative(),
    events: z.array(z.object({
      route: z.enum(['aggregation', 'high_quality', 'normal']), signalId: z.string().min(1), symbol: z.string().min(1),
      side: z.enum(['long', 'short']).optional(), observedAt: z.number().int().positive(), recordedAt: z.number().int().positive(),
      payloadHash: z.string().regex(/^[a-f0-9]{64}$/), exactSignalHash: z.string().regex(/^[a-f0-9]{64}$/),
    })).max(4096),
  }).optional(),
  candleReads: z.array(z.object({
    phase: z.enum(['filters', 'aggregation']), access: z.enum(['scanner_cache', 'explicit_client_cache', 'scanner_client_direct',
      'scanner_cache_closed_window', 'scanner_client_closed_window']),
    consumer: z.object({ candidateId: z.string(), filterId: z.string() }).optional(),
    contract: z.string(), timeframe: z.string(), limit: z.number().int().positive(), requestedAt: z.number().int(), receivedAt: z.number().int().optional(),
    status: z.enum(['pending', 'failed', 'omitted', 'returned']), rows: z.array(z.unknown()).max(10000).optional(),
  })).max(4096),
  bookReads: z.array(z.object({
    phase: z.enum(['filters', 'aggregation']), consumer: z.object({ candidateId: z.string(), filterId: z.string() }).optional(),
    request: z.object({ symbol: z.string().min(1), depth: z.number().int().positive(), cacheTtlMs: nonnegative, observedMultiplier: nonnegative.optional() }),
    requestedAt: z.number().int(), receivedAt: z.number().int().optional(),
    status: z.enum(['pending', 'failed', 'omitted', 'returned']), stats: bookStats.optional(),
  })).max(4096).optional(),
  policyReads: z.array(z.object({ key: z.string(), value: z.union([z.string(),z.number()]) })).max(4096),
  phaseTimeouts: z.object({ filters: z.number().optional(), aggregation: z.number().optional() }),
  omittedReads: z.number().int().nonnegative(), omittedGateObservations: z.number().int().nonnegative(), omittedPolicyReads: z.number().int().nonnegative(),
});

const variantSchema = z.object({
  filters: z.record(z.string(), z.object({ enabled: z.boolean().optional(), weight: z.number().optional(), params: record.optional() }).strict()).optional(),
  aggregator: record.optional(), deduplicator: record.optional(), runtime: z.record(z.string(), z.string()).optional(),
}).strict();

type Capture = z.infer<typeof captureSchema>;
type CandleRecord = Capture['candleReads'][number];
type BookRecord = NonNullable<Capture['bookReads']>[number];
export type CapturedAggregationInputs = {
  contentHash: string; configurationHash: string; persistedConfigHash?: string | null; persistedConfigHashAfter?: string | null;
  build: Record<string, unknown>; clock: number; sealedAt: number; replayLiquidityCheckedAt?: number;
  status: Capture['outcome']['status']; configurationStable: Capture['configurationStable'];
  pipeline: FilterPipelineConfig; candleReads: CandleRecord[]; bookReads?: BookRecord[];
  phaseTimeouts: Capture['phaseTimeouts']; caseIds: Record<string, string>;
  recordedGates: Capture['gateObservations'];
  emittedSignalIds: string[]; executionEnvironmentId?: string; signalDispatch?: Capture['signalDispatch'];
  marketSource?: Capture['configuration']['marketSource'];
  coverageWarnings: string[];
};

export const replayObservationId = (market: Pick<MarketData, 'symbol' | 'timestamp'>) => `${market.symbol.toUpperCase()}|${market.timestamp}`;

export function prepareCapturedAggregationReplay(raw: unknown, changes: unknown): AggregationReplayInput {
  const capture = captureSchema.parse(raw);
  const { contentHash, ...payload } = raw as Record<string, unknown>;
  if (identityHash(payload) !== contentHash) throw new Error('capture_hash_mismatch');
  if (identityHash(capture.configuration) !== capture.configurationHash || capture.sealedAt < capture.startedAt) throw new Error('invalid_capture_configuration');
  const { replayLiquidityCheckedAt } = capture.configuration;
  if (replayLiquidityCheckedAt !== undefined && replayLiquidityCheckedAt > capture.sealedAt) throw new Error('invalid_replay_liquidity_clock');
  const variant = variantSchema.parse(changes);
  const observations = capture.observation.map(({ ordinal, market }, index) => {
    if (ordinal !== index) throw new Error('invalid_capture_order');
    return { market: market as unknown as MarketData, candles: {} };
  });
  const source = observations[0].market.priceSource;
  if (!source) throw new Error('capture_missing_price_source');
  const caseIds = new Map<string, string>();
  const candidateIds = new Set<string>();
  for (const gate of capture.gateObservations) {
    if (gate.gateId !== 'candidate_evidence' || !gate.candidateId || gate.observedAt === undefined) continue;
    const key = replayObservationId({ symbol: gate.symbol, timestamp: gate.observedAt });
    if (caseIds.has(key) || candidateIds.has(gate.candidateId)) throw new Error('ambiguous_capture_candidate');
    caseIds.set(key, gate.candidateId);
    candidateIds.add(gate.candidateId);
  }
  const coverageWarnings = [
    'warm_cache_and_prior_cooldown_state_not_restored', 'input_source_declared_not_attested',
    'downstream_inputs_unavailable', 'single_fixed_batch_clock',
  ];
  if (capture.outcome.status !== 'complete') coverageWarnings.push('capture_incomplete');
  if (capture.configurationStable !== true) coverageWarnings.push('capture_configuration_unverified');
  if (capture.omittedReads || capture.omittedGateObservations || capture.omittedPolicyReads) coverageWarnings.push('capture_omissions');
  const policies = new Map<string, string>();
  for (const read of capture.policyReads) {
    const value = String(read.value);
    if (policies.has(read.key) && policies.get(read.key) !== value) throw new Error('ambiguous_capture_policy');
    policies.set(read.key, value);
  }
  policies.set('SCANNER_MA_ALIGNMENT_BACKGROUND_ONLY', String(capture.configuration.maAlignmentBackgroundOnly));
  const runtime = Object.fromEntries(policies);
  const baseline: AggregationReplayArm = { structureMode: 'primary', runtime,
    filters: Object.fromEntries(capture.configuration.filters.map(filter => [filter.id, filter])),
    aggregator: capture.configuration.aggregator, deduplicator: capture.configuration.deduplicator,
  };
  if (Object.keys(baseline.filters).length !== capture.configuration.filters.length) throw new Error('duplicate_capture_filter');
  const variantArm: AggregationReplayArm = {
    ...baseline, runtime: { ...baseline.runtime, ...variant.runtime },
    filters: { ...baseline.filters, ...Object.fromEntries(Object.entries(variant.filters ?? {}).map(([id, config]) => {
      const previous = baseline.filters[id];
      if (!previous) throw new Error(`unknown_capture_variant_filter:${id}`);
      return [id, { ...previous, ...config, ...(config.params && { params: { ...previous.params, ...config.params } }) }];
    })) },
    aggregator: { ...baseline.aggregator, ...variant.aggregator }, deduplicator: { ...baseline.deduplicator, ...variant.deduplicator },
  };
  return { protocol: 1, dataKind: 'historical_snapshot', source, observations, baseline, variant: variantArm,
    capture: { contentHash: capture.contentHash, configurationHash: capture.configurationHash,
      persistedConfigHash: capture.configuration.persistedConfigHash, persistedConfigHashAfter: capture.persistedConfigHashAfter, build: capture.build,
      clock: capture.startedAt, sealedAt: capture.sealedAt, replayLiquidityCheckedAt, status: capture.outcome.status, configurationStable: capture.configurationStable,
      pipeline: capture.configuration.pipeline, candleReads: capture.candleReads, bookReads: capture.bookReads,
      phaseTimeouts: capture.phaseTimeouts, caseIds: Object.fromEntries(caseIds), recordedGates: capture.gateObservations,
      emittedSignalIds: capture.outcome.emittedSignalIds ?? [], executionEnvironmentId: capture.configuration.executionEnvironmentId,
      marketSource: capture.configuration.marketSource, signalDispatch: capture.signalDispatch, coverageWarnings },
  };
}

/** Scan market and private execution are distinct identities, including in an isolated replay. */
export function capturedScannerMarketSource(input: AggregationReplayInput) {
  const mode = input.capture?.marketSource ?? 'execution';
  const { exchange, environment, market } = input.source;
  const [executionExchange, executionNetwork] = input.capture?.executionEnvironmentId?.split(':') ?? [exchange, environment];
  if (executionExchange !== exchange || !['live', 'testnet'].includes(executionNetwork) || market !== 'linear_perpetual' ||
    (mode === 'binance_mainnet' ? exchange !== 'binance' || environment !== 'live' : environment !== executionNetwork) ||
    input.observations.some(({ market: row }) => !row.priceSource || row.priceSource.exchange !== exchange ||
      row.priceSource.environment !== environment || row.priceSource.market !== market)) return undefined;
  return { mode, executionNetwork };
}

export function usableCaptureCandles(row: CandleRecord, capture: CapturedAggregationInputs): boolean {
  const duration = candleDurationMs(row.timeframe);
  const deadline = capture.phaseTimeouts[row.phase] ?? Infinity;
  return row.status === 'returned' && row.rows !== undefined && duration !== undefined && row.receivedAt !== undefined &&
    row.requestedAt >= capture.clock && row.receivedAt >= row.requestedAt && row.receivedAt <= capture.sealedAt && row.receivedAt < deadline && row.rows.every(candle => {
      const openedAt = candleOpenTimeMs(candle);
      return openedAt !== undefined && openedAt <= capture.clock;
    });
}

export function capturedCandleRequestKey({ contract, timeframe, limit, access }: Pick<CandleRecord, 'contract' | 'timeframe' | 'limit' | 'access'>) {
  return JSON.stringify([contract, timeframe, limit, access]);
}

export function indexCapturedCandleRows(capture: CapturedAggregationInputs) {
  const byRequest = new Map<string, Map<string, unknown[]>>();
  for (const read of capture.candleReads) {
    if (!read.rows || !usableCaptureCandles(read, capture)) continue;
    const key = capturedCandleRequestKey(read);
    const distinctRows = byRequest.get(key) ?? new Map<string, unknown[]>();
    distinctRows.set(identityHash(read.rows), read.rows);
    byRequest.set(key, distinctRows);
  }
  return byRequest;
}

export function capturedBookRequestKey({ symbol, depth, cacheTtlMs, observedMultiplier }: BookReadRequest) {
  return JSON.stringify([symbol, depth, cacheTtlMs, observedMultiplier]);
}

export function usableCaptureBook(read: BookRecord, capture: CapturedAggregationInputs) {
  return read.status === 'returned' && read.stats !== undefined && read.receivedAt !== undefined &&
    read.stats.depth === read.request.depth && read.stats.askTop >= read.stats.bidTop && read.stats.observedAt <= read.receivedAt &&
    read.requestedAt >= capture.clock && read.receivedAt >= read.requestedAt && read.receivedAt <= capture.sealedAt &&
    read.receivedAt < (capture.phaseTimeouts[read.phase] ?? Infinity);
}

export function indexCapturedBooks(capture: CapturedAggregationInputs) {
  const byRequest = new Map<string, Map<string, NonNullable<BookRecord['stats']>>>();
  for (const read of capture.bookReads ?? []) {
    if (!read.stats || !usableCaptureBook(read, capture)) continue;
    const key = capturedBookRequestKey(read.request);
    const distinct = byRequest.get(key) ?? new Map<string, NonNullable<BookRecord['stats']>>();
    distinct.set(identityHash(read.stats), read.stats);
    byRequest.set(key, distinct);
  }
  return byRequest;
}
