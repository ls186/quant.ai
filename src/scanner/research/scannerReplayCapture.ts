import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { link, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { identityHash } from '../../backtesting/experimentIdentity';
import { persistedBacktestConfigurationHash, readBacktestApplicationRows } from '../../backtesting/backtestApplicationProjection';
import { buildIdentity } from '../../utils/buildIdentity';
import { createClient } from '../../database/runtimeClient';
import { createLogger } from '../../utils/loggerUtils';
import type { MarketData, Signal } from '../types';
import type { ScannerGateEvent } from '../types/decision';
import type { CandidateEvidence } from '../utils/candidateEvidence';
import type { AggregationEvidence } from '../utils/aggregationEvidence';
import type { OrderBookStats } from '../filters/orderBookStats';

type Phase = 'filters' | 'aggregation';
type Outcome = { status: 'incomplete' | 'complete'; candidates: string[]; emittedSignalIds: string[] };
type SignalRoute = 'aggregation' | 'high_quality' | 'normal';
type SignalObservation = {
  route: SignalRoute; signalId: string; symbol: string; side?: Signal['direction'];
  observedAt: number; recordedAt: number; payloadHash: string; exactSignalHash: string;
};
type FilterConsumer = { candidateId: string; filterId: string };
export type CandleAccess = 'scanner_cache' | 'explicit_client_cache' | 'scanner_client_direct' |
  'scanner_cache_closed_window' | 'scanner_client_closed_window';
type CandleRead = {
  phase: Phase; access: CandleAccess; consumer?: FilterConsumer; contract: string; timeframe: string; limit: number; requestedAt: number;
  receivedAt?: number; status: 'pending' | 'returned' | 'failed' | 'omitted'; rows?: unknown[];
};
export type BookReadRequest = { symbol: string; depth: number; cacheTtlMs: number; observedMultiplier?: number };
type BookRead = Pick<CandleRead, 'phase' | 'consumer' | 'requestedAt' | 'receivedAt' | 'status'> & {
  request: BookReadRequest; stats?: OrderBookStats;
};
type GateObservation = Pick<ScannerGateEvent, 'stage' | 'gateId' | 'symbol' | 'signalId' | 'action' | 'reasonCode'> & {
  scanId?: string; candidateId?: string; observedAt?: number; filterConfigHash?: string;
  recordedAt: number; side?: string;
  stages?: Record<string, string>;
};
type PolicyRead = { phase: Phase; key: string; observedAt: number; value: string | number };
type CaptureState = { sealed: boolean; reads: CandleRead[]; books: BookRead[]; gates: GateObservation[]; policy: PolicyRead[];
  phaseTimeouts: Partial<Record<Phase, number>>; bytes: number; omittedReads: number; omittedGates: number; omittedPolicyReads: number };

const logger = createLogger({ name: 'scanner-replay-capture', level: 'info' });
const context = new AsyncLocalStorage<{ state: CaptureState; phase: Phase; consumer?: FilterConsumer }>();
const dispatchContext = new AsyncLocalStorage<CaptureState>();
const dispatchGates = new Set([
  'low_liquidity_signal_gate', 'grade_b_route', 'high_quality_emission',
  'normal_signal_emission', 'unified_cooldown_reservation',
]);
const pending = new Set<string>();
const dispatchedFingerprints = new WeakMap<Signal, string>();

export function scannerDispatchedSignalHash(signal: Signal): string | undefined {
  return dispatchedFingerprints.get(signal);
}

/** Take the fingerprint before asynchronous bridge listeners can enrich the signal. */
export function rememberScannerSignalDispatch(signal: Signal) {
  if (process.env.EXECUTION_SNAPSHOT_CAPTURE !== 'true' || dispatchedFingerprints.has(signal)) return;
  try { dispatchedFingerprints.set(signal, identityHash(JSON.parse(JSON.stringify(signal)))); }
  catch { /* Missing evidence must never change signal delivery. */ }
}

const maxBytes = 16 * 1024 * 1024;
const maxReads = 4096;
const playback = new AsyncLocalStorage<(contract: string, timeframe: string, limit: number, access: CandleAccess) => Promise<unknown[]>>();
const bookPlayback = new AsyncLocalStorage<(request: BookReadRequest) => Promise<OrderBookStats>>();
const policyAudit = new AsyncLocalStorage<(key: string) => void>();

export function scannerReplayCaptureRequested(filename: string | undefined): filename is string {
  if (!filename?.trim()) return false;
  const destination = resolve(filename);
  return !pending.has(destination) && !existsSync(destination);
}

/** Store the persisted baseline identity without exporting database values. */
export async function readScannerReplayPersistence(): Promise<string | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([readPersistedConfiguration(), new Promise<null>(resolve => {
      timer = setTimeout(() => resolve(null), 250);
    })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readPersistedConfiguration(): Promise<string | null> {
  let db: ReturnType<typeof createClient> | undefined;
  try {
    db = createClient({ url: process.env.DATABASE_URL || 'file:./.voltagent/trading.db' });
    const tx = await db.transaction('read');
    try { return persistedBacktestConfigurationHash(await readBacktestApplicationRows(tx)); }
    finally { tx.close(); }
  } catch {
    logger.warn('扫描回放未能核对持久化配置身份');
    return null;
  } finally {
    try { db?.close(); } catch { /* Evidence reads must not interrupt a scan. */ }
  }
}

/** Research workers use a scoped provider instead of calling the live cache or transport. */
export function withScannerReplayCandleProvider<T>(provider: NonNullable<ReturnType<typeof playback.getStore>>, task: () => Promise<T>): Promise<T> {
  return playback.run(provider, task);
}

export function withScannerReplayBookProvider<T>(provider: NonNullable<ReturnType<typeof bookPlayback.getStore>>, task: () => Promise<T>): Promise<T> {
  return bookPlayback.run(provider, task);
}

export function withScannerReplayPolicyAudit<T>(recordKey: (key: string) => void, task: () => Promise<T>): Promise<T> {
  return policyAudit.run(recordKey, task);
}

// Only effective scanner decision parameters. Never persist arbitrary environment or DB rows.
const capturedPolicies = new Set([
  'SCANNER_DIRECTION_EVIDENCE_MODE', 'SCANNER_COUNTER_TREND_PENALTY', 'SCANNER_GRADE_MODE',
  'FORWARD_BLOCK_AS_HARD_GATE', 'FORWARD_EVAL_ENABLED', 'FORWARD_MIN_WIN_PROBABILITY', 'FORWARD_MIN_RISK_REWARD',
  'FORWARD_MAX_UNCERTAINTY', 'FORWARD_HORIZON_MINUTES', 'FORWARD_REGIME_THRESHOLDS', 'FORWARD_WAIT_AS_BLOCK',
  'ANTI_CHASE_MODE', 'PRICE_SPIKE_PERCENT', 'VOLUME_SPIKE_MULTIPLIER', 'ANTI_CHASE_EMA_DEVIATION_PCT',
  'ANTI_CHASE_CONSECUTIVE_MOVE_PCT',
]);

export function observeScannerPolicyRead<T extends string | number>(key: string, value: Promise<T>): Promise<T> {
  policyAudit.getStore()?.(key);
  const active = context.getStore();
  if (!active || active.state.sealed || !capturedPolicies.has(key)) return value;
  return value.then(result => {
    if (active.state.sealed) return result;
    const bytes = typeof result === 'string' ? Buffer.byteLength(result) : 8;
    if (active.state.policy.length >= maxReads || active.state.bytes + bytes > maxBytes) active.state.omittedPolicyReads++;
    else {
      active.state.policy.push({ phase: active.phase, key, observedAt: Date.now(), value: result });
      active.state.bytes += bytes;
    }
    return result;
  });
}

/** Observe the exact result returned to a recorded scanner phase. */
export function withScannerReplayFilter<T>(candidateId: string, filterId: string, run: () => Promise<T>): Promise<T> {
  const active = context.getStore();
  return active && !active.state.sealed ? context.run({ ...active, consumer: { candidateId, filterId } }, run) : run();
}

export function observeScannerCandleRead<T extends unknown[]>(contract: string, timeframe: string, limit: number, read: () => Promise<T>, access: CandleAccess = 'scanner_cache'): Promise<T> {
  const provider = playback.getStore();
  const readRows = provider ? () => provider(contract, timeframe, limit, access) as Promise<T> : read;
  const active = context.getStore();
  if (!active || active.state.sealed) return readRows();
  const { state, phase } = active;
  if (state.reads.length + state.books.length >= maxReads) {
    state.omittedReads++;
    return readRows();
  }
  const entry: CandleRead = { phase, access, consumer: active.consumer, contract, timeframe, limit, requestedAt: Date.now(), status: 'pending' };
  state.reads.push(entry);
  return readCapturedValue(state, entry, readRows, rows => { entry.rows = rows; });
}

export function observeScannerBookRead(request: BookReadRequest, read: () => Promise<OrderBookStats>): Promise<OrderBookStats> {
  const provider = bookPlayback.getStore();
  const readStats = provider ? () => provider(request) : read;
  const active = context.getStore();
  if (!active || active.state.sealed) return readStats();
  const { state, phase, consumer } = active;
  if (state.reads.length + state.books.length >= maxReads) {
    state.omittedReads++;
    return readStats();
  }
  const entry: BookRead = { phase, consumer, request, requestedAt: Date.now(), status: 'pending' };
  state.books.push(entry);
  return readCapturedValue(state, entry, readStats, stats => { entry.stats = stats; });
}

async function readCapturedValue<T>(state: CaptureState, entry: Pick<CandleRead, 'receivedAt' | 'status'>,
  read: () => Promise<T>, save: (value: T) => void): Promise<T> {
  try {
    const value = await read();
    if (!state.sealed) {
      entry.receivedAt = Date.now();
      entry.status = 'omitted';
      try {
        const json = JSON.stringify(value);
        const size = Buffer.byteLength(json);
        if (state.bytes + size <= maxBytes) {
          save(JSON.parse(json));
          entry.status = 'returned';
          state.bytes += size;
        }
      } catch { /* Preserve scanner results if a snapshot cannot be serialized. */ }
    }
    return value;
  } catch (error) {
    if (!state.sealed) {
      entry.receivedAt = Date.now();
      entry.status = 'failed';
    }
    throw error;
  }
}

/** Include only the observer identity and stage status from the actual gate event. */
export function recordScannerReplayGate(event: ScannerGateEvent): void {
  const { stage, gateId } = event;
  const state = stage === 'market_scanner' && dispatchGates.has(gateId)
    ? dispatchContext.getStore()
    : ['candidate_evidence', 'signal_emit', 'aggregation_terminal', 'min_grade_gate'].includes(gateId)
      ? context.getStore()?.state
      : undefined;
  if (!state || state.sealed) return;
  if (state.gates.length >= maxReads) {
    state.omittedGates++;
    return;
  }
  const candidate = (event.metadata?.candidateEvidence ?? event.metadata?.evidence) as CandidateEvidence | undefined;
  const stages = (event.metadata?.aggregationEvidence as ReturnType<AggregationEvidence['snapshot']> | undefined)?.stages ?? candidate?.filters;
  const { symbol, signalId, action, reasonCode, side } = event;
  state.gates.push({ stage, gateId, symbol, signalId, action, reasonCode, side, recordedAt: Date.now(),
    scanId: candidate?.scanId, candidateId: candidate?.candidateId, observedAt: candidate?.observedAt, filterConfigHash: candidate?.configHash,
    stages: stages && Object.fromEntries(Object.entries(stages).map(([key, value]) => [key, value.status])),
  });
}

export function scannerReplaySignalHash({ id, timestamp, metadata, ...signal }: Signal, version: 1 | 2 = 2) {
  // Replay generates a fresh processing clock and correlation IDs. Retain them in the exact archive.
  const { candidateEvidence, ...details } = metadata;
  const candidate = candidateEvidence as CandidateEvidence | undefined;
  const evidence = candidate && { ...candidate, scanId: undefined, candidateId: undefined };
  const payload = JSON.parse(JSON.stringify({ ...signal, metadata: { ...details, candidateEvidence: evidence } }));
  const shadow = payload.metadata.gateShadow;
  if (version === 2 && shadow) {
    // Gate shadow uses the scan processing timestamp. The market observation time remains in the payload.
    delete shadow.observedAt;
    if (shadow.candidateEvidence) {
      delete shadow.candidateEvidence.scanId;
      delete shadow.candidateEvidence.candidateId;
    }
    if (shadow.rules?.independentStructures) delete shadow.rules.independentStructures.observedAt;
  }
  return identityHash(payload);
}

export function beginScannerReplayCapture(filename: string | undefined, market: readonly MarketData[], readConfiguration: () => object,
  readFinalPersistence?: () => Promise<string | null>, archive?: (payload: unknown) => Promise<void>) {
  if (!market.length || !scannerReplayCaptureRequested(filename)) return;
  const destination = resolve(filename);

  const startedAt = Date.now();
  const state: CaptureState = { sealed: false, reads: [], books: [], gates: [], policy: [], phaseTimeouts: {},
    bytes: 0, omittedReads: 0, omittedGates: 0, omittedPolicyReads: 0 };
  let observation: unknown;
  let configuration: unknown;
  let configurationHash: string;
  try {
    const observationJson = JSON.stringify(market.map((entry, ordinal) => ({ ordinal, market: entry })));
    const configurationJson = JSON.stringify(readConfiguration());
    state.bytes = Buffer.byteLength(observationJson) + Buffer.byteLength(configurationJson);
    if (state.bytes > maxBytes) return;
    observation = JSON.parse(observationJson);
    configuration = JSON.parse(configurationJson);
    configurationHash = identityHash(configuration);
  } catch {
    logger.warn('扫描回放输入无法冻结');
    return;
  }
  const signalDispatch = { payloadHashVersion: 2 as const, complete: false, events: [] as SignalObservation[], omitted: 0 };
  pending.add(destination);

  return {
    run<T>(phase: Phase, task: () => Promise<T>) {
      return context.run({ state, phase }, task);
    },
    runDispatch<T>(task: () => Promise<T>) {
      return dispatchContext.run(state, task);
    },
    recordSignal(route: SignalRoute, signal: Signal) {
      if (state.sealed || signalDispatch.complete) return;
      if (signalDispatch.events.length >= maxReads) { signalDispatch.omitted++; return; }
      try {
        const exactSignalHash = identityHash(JSON.parse(JSON.stringify(signal)));
        signalDispatch.events.push({ route, signalId: signal.id, symbol: signal.symbol, side: signal.direction,
          observedAt: signal.marketData.timestamp, recordedAt: Date.now(), payloadHash: scannerReplaySignalHash(signal), exactSignalHash });
        if (route !== 'aggregation') dispatchedFingerprints.set(signal, exactSignalHash);
      } catch { signalDispatch.omitted++; }
    },
    completeDispatch() {
      if (!state.sealed) signalDispatch.complete = true;
    },
    markTimeout(phase: Phase) {
      if (!state.sealed) state.phaseTimeouts[phase] = Date.now();
    },
    async finish(readFinalConfiguration: () => object, outcome: Outcome) {
      if (state.sealed) return;
      state.sealed = true;
      const temporary = `${destination}.${randomUUID()}.tmp`;
      try {
        const sealedAt = Date.now();
        let configurationStable: boolean | null = null;
        try { configurationStable = identityHash(JSON.parse(JSON.stringify(readFinalConfiguration()))) === configurationHash; }
        catch { /* Missing final configuration cannot certify equality. */ }
        await yieldToEventLoop();
        const persistedConfigHashAfter = await readFinalPersistence?.();
        const payload = {
          protocol: 'scanner_aggregation_observation_v1',
          startedAt, sealedAt, build: buildIdentity, discoverySnapshotIds:[...new Set(market.map(row=>row.snapshotId).filter(Boolean))], observation, configuration, configurationHash,
          configurationStable, persistedConfigHashAfter, outcome, signalDispatch, candleReads: state.reads, bookReads: state.books, omittedReads: state.omittedReads,
          gateObservations: state.gates, omittedGateObservations: state.omittedGates,
          policyReads: state.policy, omittedPolicyReads: state.omittedPolicyReads, phaseTimeouts: state.phaseTimeouts,
          downstreamCoverage: { execution: 'unknown', ai: 'unknown', settlement: 'unknown' },
        };
        if (archive) return await archive(payload);
        const jsonPayload = JSON.parse(JSON.stringify(payload));
        await writeFile(temporary, JSON.stringify({ ...jsonPayload, contentHash: identityHash(jsonPayload) }), { flag: 'wx', mode: 0o600 });
        await link(temporary, destination);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code !== 'EEXIST') logger.warn({ code }, '扫描回放快照写入失败');
      } finally {
        if (!archive) await rm(temporary, { force: true }).catch(() => {});
        pending.delete(destination);
      }
    },
  };
}
