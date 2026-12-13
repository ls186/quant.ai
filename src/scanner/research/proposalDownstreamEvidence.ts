import type { Client } from '@libsql/client';
import { z } from 'zod';
import { proveOpeningFills } from '../../quant/openFillProof';
import { provePositionFillLedger } from '../../quant/positionFillLedger';
import type { ExecutionFill } from '../../services/executionFills';
import { verifyCapturedPair, verifyCapturedRecord } from '../../services/executionSnapshotCapture';
import type { CapturedAggregationInputs } from './capturedAggregationReplay';
import { replayObservationId } from './capturedAggregationReplay';
import { inspectRecordedDispatch } from './scannerReplayDispatchEvidence';
import { tapeHash } from './executionChainTape';

const record = z.record(z.string(), z.unknown());
const envelope = z.object({ payload: record, sha256: z.string() });
const executionPairs = z.array(z.object({ input: envelope, output: envelope.optional() })).max(1000);
type ExecutionPair = z.infer<typeof executionPairs>[number];
const observedRead = z.object({ name: z.string(), status: z.string(), startedAt: z.number().int(), completedAt: z.number().int(), value: z.unknown() });
const modelInput = z.object({ id: z.string(), startedAt: z.number().int(), completedAt: z.number().int(), build: record,
  environment: z.object({ id: z.string(), exchange: z.string(), network: z.string(), account: z.string() }),
  input: z.object({ route: z.enum(['scanner_auto', 'trading_loop']), correlationId: z.string().min(1), sourceSignalId: z.string().optional(),
    sourceSignalHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    prompt: z.string(), model: z.string(), symbols: z.array(z.string()),
  }),
  capturedSymbols: z.array(z.string()), observations: z.array(observedRead),
});
const orderReceipt = z.object({ protocol: z.literal(1), clientOrderId: z.string(), environment: z.string(), orderId: z.string().min(1),
  contract: z.string(), size: z.number().finite(), filledSize: z.number().finite().nonnegative(), isTerminal: z.boolean() });
const cycleCheckpoint = z.object({ phase: z.enum(['submitting', 'filled']), actionIntentId: z.string().min(1),
  request: z.object({ clientOrderId: z.string().min(1), contract: z.string(), size: z.number().finite() }),
  orderId: z.string().min(1).optional(), positionUid: z.string().min(1).optional(),
  fillQuantity: z.number().finite().positive().optional(), fillPrice: z.number().finite().positive().optional(),
});
const symbolKey = (symbol: string) => symbol.toUpperCase().replace(/[-_]?USDT$/, '');
const time = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const numeric = (value: unknown) => (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Number.isFinite(Number(value));
function candidateTime(value: unknown) {
  const text = String(value);
  const from = /T\d{2}:\d{2}:\d{2}(?:\.\d{3})?(?:Z|[+-]\d{2}:\d{2})$/.test(text) ? Date.parse(text) : NaN;
  // Candidate timestamps in China time can have second precision.
  const through = /T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/.test(text) ? from + 999 : from;
  return { from, through };
}
const unknown = (reason: string) => ({ status: 'unknown' as const, reason });
const observed = { status: 'observed' as const };
const rateLimitReasons = new Set(['high_quality_rate_limited', 'direct_open_rate_limited', 'auto_ai_rate_limited', 'llm_rate_limited', 'position_cycle_llm_rate_limited']);

type Identity = { signalId: string; symbol: string; environmentId: string; side: 'long' | 'short'; emittedAt: number };
type Reader = Pick<Client, 'execute'>;

function sourceSignal(input: { route?: unknown; correlationId?: unknown; sourceSignalId?: unknown }) {
  if (input.route === 'scanner_auto') return input.correlationId;
  if (input.route === 'trading_loop') return input.sourceSignalId;
}

type RecordedDispatch = NonNullable<ReturnType<typeof inspectRecordedDispatch>>['delivered'][number];
const missingModel = (reason: string) => ({ account: unknown(reason), book: unknown(reason), ai: unknown(reason), modelSignalBinding: unknown(reason) });

function modelEvidence(identity: Identity, build: Record<string, unknown>, pairs: ExecutionPair[], dispatch?: RecordedDispatch) {
  if (pairs.length !== 1) return missingModel(pairs.length ? 'ambiguous_model_capture' : 'missing_model_capture');
  const pair = pairs[0];
  try {
    const verified = verifyCapturedPair(pair.input, pair.output);
    const input = modelInput.parse(verifyCapturedRecord(pair.input));
    const [exchange, network, account] = identity.environmentId.split(':');
    if (!/^[a-f0-9]{64}$/.test(String(build.sourceHash)) || input.build.sourceHash !== build.sourceHash ||
      input.build.mode !== 'bundled' || build.mode !== 'bundled' || input.build.commit !== build.commit ||
      input.environment.id !== identity.environmentId || input.environment.exchange !== exchange || input.environment.network !== network ||
      input.environment.account !== account || sourceSignal(input.input) !== identity.signalId || input.startedAt < identity.emittedAt ||
      input.completedAt < input.startedAt || !input.capturedSymbols.includes(identity.symbol) || !input.input.symbols.includes(identity.symbol)) {
      return missingModel('model_capture_identity_mismatch');
    }
    const fingerprint = input.input.sourceSignalHash;
    if (fingerprint && (!dispatch || dispatch.exactSignalHash !== fingerprint || dispatch.recordedAt > input.startedAt))
      return missingModel('model_capture_dispatch_hash_mismatch');
    const modelSignalBinding = fingerprint ? { status: 'verified' as const, hash: fingerprint }
      : { status: 'legacy_unverified' as const, reason: 'model_capture_dispatch_hash_unavailable' };
    const read = (name: string) => {
      const rows = input.observations.filter(row => row.name === name);
      if (rows.length !== 1) return;
      const row = rows[0];
      if (row.status === 'ok' && row.startedAt >= input.startedAt && row.completedAt >= row.startedAt && row.completedAt <= input.completedAt)
        return row;
    };
    const accountRead = read('account');
    const state = accountRead?.value as Record<string, unknown> | undefined;
    const positions = read('positions'), pendingOrders = read('pendingOrders');
    const validPositions = Array.isArray(positions?.value) && positions.value.every(value =>
      typeof value?.contract === 'string' && value.contract.length > 0 && numeric(value.size));
    const validOrders = Array.isArray(pendingOrders?.value) && pendingOrders.value.every(value => typeof value?.contract === 'string' && value.contract.length > 0);
    const book = read(`${identity.symbol}:book`);
    const bookShape = z.object({ exchangeTimestamp: z.number().int().positive(),
      bids: z.array(z.object({ p: z.union([z.string(), z.number()]), s: z.union([z.string(), z.number()]) })).min(1),
      asks: z.array(z.object({ p: z.union([z.string(), z.number()]), s: z.union([z.string(), z.number()]) })).min(1),
    }).safeParse(book?.value);
    const bookValid = bookShape.success && book && bookShape.data.exchangeTimestamp <= book.completedAt &&
      [...bookShape.data.bids, ...bookShape.data.asks].every(row => numeric(row.p) && numeric(row.s) && Number(row.p) > 0 && Number(row.s) > 0) &&
      Number(bookShape.data.bids[0].p) < Number(bookShape.data.asks[0].p);
    const output = pair.output?.payload;
    return {
      modelSignalBinding,
      account: accountRead && positions && pendingOrders && numeric(state?.total) && numeric(state?.available) && validPositions && validOrders
        ? { ...observed, balanceAt: accountRead.completedAt, positionsAt: positions.completedAt, ordersAt: pendingOrders.completedAt }
        : unknown('missing_account_exposure_reads'),
      book: bookValid ? { ...observed, receivedAt: book.completedAt, exchangeAt: bookShape.data.exchangeTimestamp }
        : unknown('missing_or_unverifiable_book'),
      ai: output?.status === 'received' && output.environmentUnchanged === true && typeof output.text === 'string' &&
        typeof output.providerRequestId === 'string' && output.providerRequestId.length && verified.status !== 'pending_or_crashed'
        ? { ...observed, inputHash: pair.input.sha256, outputHash: pair.output!.sha256, model: input.input.model, providerRequestId: output.providerRequestId }
        : unknown('missing_or_failed_model_output'),
    };
  } catch { return missingModel('invalid_model_capture'); }
}

async function cooldownEvidence(db: Reader, tables: Set<string>, id: Identity) {
  if (!tables.has('scanner_cooldown_receipts')) return unknown('missing_cooldown_ledger');
  const { rows } = await db.execute({ sql: 'SELECT * FROM scanner_cooldown_receipts WHERE signal_id=? AND environment_id=? LIMIT 2', args: [id.signalId, id.environmentId] });
  const row = rows[0];
  const [exchange, network] = id.environmentId.split(':');
  if (rows.length !== 1 || row.symbol !== id.symbol || row.side !== id.side ||
    row.scope !== JSON.stringify(['main_scanner_v1', exchange, network]) || !time(row.reserved_at) || row.reserved_at < id.emittedAt ||
    !['pending', 'accepted', 'rejected'].includes(String(row.status)) ||
    (row.status === 'accepted' && (!time(row.accepted_at) || row.accepted_at < row.reserved_at))) return unknown('missing_or_conflicting_cooldown_receipt');
  return { ...observed, reservedAt: row.reserved_at, disposition: row.status };
}

async function rateLimitEvidence(db: Reader, tables: Set<string>, id: Identity) {
  if (!tables.has('scanner_bridge_terminals')) return unknown('missing_bridge_terminal_ledger');
  const { rows } = await db.execute({ sql: 'SELECT * FROM scanner_bridge_terminals WHERE signal_id=? AND environment_id=? ORDER BY observed_at LIMIT 101',
    args: [id.signalId, id.environmentId] });
  const [exchange, network] = id.environmentId.split(':');
  const scope = JSON.stringify(['main_scanner_v1', exchange, network]);
  if (rows.length > 100 || rows.some(row => row.scope !== scope || row.symbol !== id.symbol || row.side !== id.side ||
    !time(row.observed_at) || row.observed_at < id.emittedAt || row.id !== tapeHash([row.signal_id, row.environment_id, row.scope, row.symbol,
      row.side, row.outcome, row.reason_code, row.route, row.observed_at]))) return unknown('conflicting_bridge_terminal_evidence');
  const rateLimits = rows.filter(row => row.outcome === 'rejected' && rateLimitReasons.has(String(row.reason_code)));
  return rateLimits.length ? { ...observed, rejections: rateLimits.map(row => ({ at: row.observed_at, route: row.route, reason: row.reason_code })) }
    : unknown('no_bound_rate_limit_rejection');
}

async function openingEvidence(db: Reader, tables: Set<string>, id: Identity, dispatch?: RecordedDispatch) {
  if (!['quant_order_observations', 'quant_exchange_fills', 'trades'].every(name => tables.has(name))) {
    return unknown('missing_opening_ledger');
  }
  const bridge = tables.has('scanner_bridge_orders') ? (await db.execute({
    sql: 'SELECT * FROM scanner_bridge_orders WHERE signal_id=? AND environment_id=? LIMIT 2', args: [id.signalId, id.environmentId],
  })).rows : [];
  const cycles = tables.has('position_cycle_candidates') ? (await db.execute({
    sql: 'SELECT * FROM position_cycle_candidates WHERE source_signal_id=? AND execution_context IS NOT NULL LIMIT 2', args: [id.signalId],
  })).rows : [];
  if (bridge.length + cycles.length !== 1) return unknown('missing_or_conflicting_opening_checkpoint');
  const order = bridge[0] ?? cycles[0];
  const created = cycles.length ? candidateTime(order.created_at) : { from: order.created_at, through: order.created_at };
  const admissionAt = dispatch?.recordedAt ?? id.emittedAt;
  if (order.symbol !== id.symbol || order.side !== id.side || !time(created.from) || !time(created.through) || created.through < admissionAt) {
    return unknown('missing_or_conflicting_opening_checkpoint');
  }
  const createdAt = Math.max(created.from, admissionAt);
  try {
    const cycle = cycles.length ? cycleCheckpoint.parse(JSON.parse(String(order.execution_context))) : undefined;
    const updatedAt = cycle ? candidateTime(order.updated_at).through : undefined;
    if (cycle) {
      const [exchange, network, account] = id.environmentId.split(':');
      const environment = JSON.parse(String(order.execution_environment));
      if (!dispatch || environment.id !== id.environmentId || environment.exchange !== exchange ||
        environment.network !== network || environment.account !== account || !time(updatedAt) || updatedAt < createdAt ||
        (cycle.phase === 'filled' ? !['opened', 'closed_feedback'].includes(String(order.status)) ||
          !cycle.positionUid || cycle.positionUid !== order.linked_position_uid || !cycle.orderId || !cycle.fillQuantity || !cycle.fillPrice
          : order.status !== 'rejected' || !!order.linked_position_uid)) return unknown('conflicting_position_cycle_checkpoint');
    }
    const request = cycle?.request ?? JSON.parse(String(order.request_json));
    const contract = `${id.symbol}_USDT`, clientOrderId = cycle?.request.clientOrderId ?? String(order.client_order_id);
    if (!clientOrderId || request.clientOrderId !== clientOrderId || request.contract !== contract ||
      !Number.isFinite(request.size) || Math.sign(request.size) !== (id.side === 'long' ? 1 : -1)) return unknown('opening_request_identity_mismatch');
    const intents = tables.has('position_action_intents') ? (await db.execute({
      sql: 'SELECT * FROM position_action_intents WHERE intent_id=? LIMIT 2',
      args: [cycle?.actionIntentId ?? String(order.action_intent_id)],
    })).rows : [];
    const intent = intents[0];
    const expectedKey = `${id.environmentId.split(':')[0]}:${id.symbol}:${id.side}`;
    const recovery = cycle?.phase === 'submitting' ? JSON.parse(String(order.feedback_json ?? '{}')).executionRecovery : undefined;
    const recoveryAt = recovery ? candidateTime(recovery.observedAt).through : undefined;
    const recoveredWithoutFill = recovery?.outcome === 'confirmed_unfilled' && recovery.clientOrderId === clientOrderId &&
      time(recoveryAt) && recoveryAt >= createdAt;
    const orderId = cycle?.orderId ?? intent?.order_id ?? (recoveredWithoutFill ? recovery.orderId : undefined);
    if (typeof orderId !== 'string' || !orderId || intents.length > 1 ||
      (recovery && (!recoveredWithoutFill || recovery.orderId !== orderId)) ||
      (intent && (intent.order_id !== orderId || intent.symbol !== id.symbol || intent.side !== id.side || intent.action !== 'open' || intent.exchange_position_key !== expectedKey)))
      return unknown('missing_opening_order_identity');
    const observations = (await db.execute({ sql: 'SELECT * FROM quant_order_observations WHERE client_order_id=? ORDER BY observed_at LIMIT 1001', args: [clientOrderId] })).rows;
    if (observations.length > 1000 || (!observations.length && cycle?.phase !== 'filled')) return unknown('missing_or_excess_opening_receipts');
    let previous: z.infer<typeof orderReceipt> | undefined;
    for (const observation of observations) {
      const payload = JSON.parse(String(observation.payload));
      const receipt = orderReceipt.parse(payload);
      if (observation.id !== tapeHash(payload) || !time(observation.observed_at) || observation.observed_at < createdAt ||
        receipt.clientOrderId !== clientOrderId || receipt.environment !== id.environmentId || receipt.orderId !== orderId ||
        receipt.contract !== contract || receipt.size !== request.size || receipt.filledSize > Math.abs(request.size) ||
        (previous && (receipt.filledSize < previous.filledSize || (previous.isTerminal && (!receipt.isTerminal || previous.filledSize !== receipt.filledSize))))) {
        return unknown('conflicting_opening_receipts');
      }
      previous = receipt;
    }
    if (previous && !previous.isTerminal) return unknown('opening_order_not_terminal');
    const filledSize = previous?.filledSize ?? cycle?.fillQuantity;
    if (filledSize === undefined || filledSize > Math.abs(request.size) ||
      (cycle?.phase === 'filled' && !matchesAmount(filledSize, cycle.fillQuantity!)) ||
      (cycle?.phase === 'submitting' && filledSize !== 0)) return unknown('conflicting_opening_receipts');
    const fills = (await db.execute({ sql: `SELECT * FROM quant_exchange_fills WHERE environment=? AND contract=? AND order_id=? LIMIT 1001`,
      args: [id.environmentId, contract, orderId] })).rows;
    const trades = (await db.execute({ sql: 'SELECT * FROM trades WHERE symbol=? AND order_id=? LIMIT 2', args: [id.symbol, orderId] })).rows;
    if (!filledSize) {
      if (!tables.has('positions')) return unknown('unavailable_local_positions_for_unfilled_order');
      const positions = (await db.execute({ sql: 'SELECT quantity FROM positions WHERE symbol=? AND entry_order_id=? LIMIT 2', args: [id.symbol, orderId] })).rows;
      const terminalAt = observations.at(-1)?.observed_at;
      if (!time(terminalAt)) return unknown('opening_order_not_terminal');
      const zeroConfirmed = intent ? ['pending', 'uncertain', 'failed'].includes(String(intent.status))
        : recoveredWithoutFill && time(recoveryAt) && terminalAt <= recoveryAt;
      return fills.length || !zeroConfirmed ||
        [...trades, ...positions].some(row => !numeric(row.quantity) || Number(row.quantity) !== 0)
        ? unknown('unfilled_order_conflicts_with_local_ledger') : { status: 'verified_unfilled' as const, orderId, terminalAt };
    }
    const endTime = observations.at(-1)?.observed_at ?? updatedAt;
    if (fills.length > 1000 || !time(endTime)) return unknown('invalid_opening_fill_window');
    const records: ExecutionFill[] = fills.map(row => JSON.parse(String(row.payload)));
    const trade = trades[0];
    const committed = intent ? intent.status === 'committed' : cycle?.phase === 'filled';
    if (!committed || trades.length !== 1 || trade.type !== 'open' || trade.status !== 'filled' || trade.side !== id.side ||
      typeof trade.position_uid !== 'string' || !trade.position_uid || !numeric(trade.quantity) || Math.abs(Number(trade.quantity) - filledSize) > 1e-9 ||
      (cycle && trade.position_uid !== cycle.positionUid) ||
      fills.some((row, index) => row.fill_id !== records[index].id || row.type !== 'open' || row.timestamp !== records[index].timestamp ||
        records[index].orderId !== orderId || row.position_uid !== trade.position_uid)) return unknown('opening_fill_assignment_mismatch');
    const proof = proveOpeningFills(records, { orderId, contract, side: id.side, startTime: createdAt, endTime, filledSize });
    if (!numeric(trade.price) || Math.abs(Number(trade.price) - proof.price) > 1e-8 ||
      (cycle?.fillPrice !== undefined && Math.abs(cycle.fillPrice - proof.price) > 1e-8)) return unknown('opening_fill_price_mismatch');
    return { status: 'verified_fill' as const, orderId, positionUid: trade.position_uid, quantity: proof.quantity, fillCount: proof.fills.length,
      checkpoint: cycle ? 'position_cycle' as const : 'scanner_bridge' as const };
  } catch { return unknown('invalid_or_incomplete_opening_fill_evidence'); }
}

type VerifiedOpening = Extract<Awaited<ReturnType<typeof openingEvidence>>, { status: 'verified_fill' }>;
const matchesAmount = (value: unknown, expected: number) => numeric(value) && Number.isFinite(expected) &&
  Math.abs(Number(value) - expected) <= Math.max(1e-10, Math.abs(expected) * 1e-9);

async function settlementEvidence(db: Reader, tables: Set<string>, id: Identity, opening: VerifiedOpening) {
  if (!tables.has('positions')) return unknown('missing_position_ledger');
  const { positionUid, orderId } = opening;
  const contract = `${id.symbol}_USDT`;
  const [positions, fills, trades] = await Promise.all([
    db.execute({ sql: 'SELECT quantity FROM positions WHERE position_uid=? OR (symbol=? AND entry_order_id=?)',
      args: [positionUid, id.symbol, orderId] }),
    db.execute({ sql: `SELECT f.*, EXISTS(SELECT 1 FROM quant_exchange_fills other WHERE other.environment=f.environment
        AND other.contract=f.contract AND other.order_id=f.order_id AND other.position_uid<>f.position_uid) AS shared
      FROM quant_exchange_fills f WHERE f.position_uid=? LIMIT 1001`, args: [positionUid] }),
    db.execute({ sql: 'SELECT * FROM trades WHERE position_uid=? LIMIT 1001', args: [positionUid] }),
  ]);
  if (positions.rows.some(row => !matchesAmount(row.quantity, 0))) return unknown('position_not_flat');
  if (fills.rows.length > 1000 || trades.rows.length > 1000) return unknown('excess_settlement_records');
  const closeFills = fills.rows.filter(row => row.type === 'close');
  if (!closeFills.length) return unknown('missing_close_fills');
  const openingSide = id.side === 'long' ? 'buy' : 'sell';
  const input: ExecutionFill[] = [];
  for (const row of fills.rows) {
    const fill: ExecutionFill = JSON.parse(String(row.payload));
    const open = row.type === 'open';
    if (row.environment !== id.environmentId || row.contract !== contract || row.shared !== 0 ||
      row.fill_id !== fill.id || row.order_id !== fill.orderId || row.timestamp !== fill.timestamp ||
      (open ? fill.orderId !== orderId || fill.side !== openingSide || row.pnl !== null :
        row.type !== 'close' || fill.side === openingSide || !Number.isFinite(fill.realizedPnl))) {
      return unknown('settlement_fill_identity_mismatch');
    }
    input.push(fill);
  }
  if (input.length - closeFills.length !== opening.fillCount) return unknown('settlement_opening_fills_changed');
  const through = Math.max(...input.map(fill => fill.timestamp));
  // Exchange PnL is mandatory here. The ledger only allocates the actual entry fee and deducts trading fees.
  const proof = provePositionFillLedger({ fills: input, contract, side: id.side, entryOrderId: orderId,
    openings: [{ orderId, quantity: opening.quantity }], startTime: id.emittedAt, endTime: through,
    multiplier: 1, grossPnl: fill => fill.realizedPnl! });
  if (proof.quantity !== 0) return unknown('position_not_flat');
  if (closeFills.some(row => !matchesAmount(row.pnl, proof.accounted.get(String(row.fill_id))!.pnl))) {
    return unknown('settlement_fill_pnl_mismatch');
  }
  const entry = trades.rows.find(row => row.type === 'open' && row.order_id === orderId);
  if (!entry || !matchesAmount(entry.fee, proof.entries.get(orderId)!.fee) ||
    trades.rows.length !== proof.closeOrders.size + 1) return unknown('settlement_trade_ledger_mismatch');
  for (const [exitOrderId, exit] of proof.closeOrders) {
    const rows = trades.rows.filter(row => row.type === 'close' && row.order_id === exitOrderId);
    const row = rows[0];
    if (rows.length !== 1 || row.symbol !== id.symbol || row.side !== id.side || row.status !== 'filled' ||
      row.timestamp !== exit.timestamp || !matchesAmount(row.quantity, exit.quantity) || !matchesAmount(row.price, exit.price) ||
      !matchesAmount(row.fee, exit.fee) || !matchesAmount(row.pnl, exit.pnl)) return unknown('settlement_trade_ledger_mismatch');
  }
  return { status: 'verified_closed' as const, closeOrders: proof.closeOrders.size, fillCount: closeFills.length, closedAt: through,
    netPnlBeforeFunding: [...proof.closeOrders.values()].reduce((total, exit) => total + exit.pnl, 0) };
}

async function optionalLedgerRead<T>(read: () => Promise<T>, reason: string) {
  try { return await read(); } catch { return unknown(reason); }
}

/** Link factual baseline evidence only. Counterfactual variants cannot borrow historical model or order receipts. */
export async function auditProposalDownstreamEvidence(capture: CapturedAggregationInputs, rawPairs: unknown, db: Reader) {
  const pairs = executionPairs.parse(rawPairs ?? []);
  const bySignal = new Map<string, ExecutionPair[]>();
  for (const pair of pairs) {
    const input = pair.input.payload.input as Record<string, unknown> | undefined;
    const id = input && sourceSignal(input);
    if (typeof id === 'string') bySignal.set(id, [...(bySignal.get(id) ?? []), pair]);
  }
  const tables = new Set((await db.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map(row => String(row.name)));
  const rows = [];
  const archivedDispatch = inspectRecordedDispatch(capture);
  const uniqueSignals = [...new Set(capture.emittedSignalIds)];
  for (const signalId of uniqueSignals) {
    const terminal = capture.recordedGates.filter(gate => gate.signalId === signalId && gate.gateId === 'aggregation_terminal' && gate.action === 'pass');
    const emitted = capture.recordedGates.filter(gate => gate.signalId === signalId && gate.gateId === 'signal_emit' && gate.action === 'pass');
    const gate = terminal[0], signal = emitted[0];
    const observationId = gate?.observedAt === undefined ? undefined : replayObservationId({ symbol: gate.symbol, timestamp: gate.observedAt });
    const environmentId = capture.executionEnvironmentId;
    const candidateId = observationId ? capture.caseIds[observationId] : undefined;
    const emittedAt = signal?.recordedAt, side = signal?.side;
    const symbol = symbolKey(gate?.symbol ?? '');
    const linked = capture.status === 'complete' && terminal.length === 1 && emitted.length === 1 && candidateId && candidateId === gate.candidateId &&
      time(emittedAt) && emittedAt >= capture.clock && emittedAt <= capture.sealedAt && side && /^[A-Z0-9]+$/.test(symbol) &&
      symbol === symbolKey(signal.symbol) && environmentId && /^(binance|okx|gate):(testnet|live):[a-f0-9]{24}$/.test(environmentId);
    const id = linked ? { signalId, environmentId, symbol, side, emittedAt } : undefined;
    const unlinked = unknown('missing_exact_emission_identity');
    const dispatch = archivedDispatch?.delivered.find(row => row.signalId === signalId);
    const model = id ? modelEvidence(id, capture.build, bySignal.get(signalId) ?? [], dispatch) : missingModel(unlinked.reason);
    const openingOrder = id ? await optionalLedgerRead(() => openingEvidence(db, tables, id, dispatch), 'unavailable_opening_ledger') : unlinked;
    const settlement = id && openingOrder.status === 'verified_fill'
      ? await optionalLedgerRead(() => settlementEvidence(db, tables, id, openingOrder), 'unavailable_or_invalid_settlement_ledger')
      : unknown('no_verified_opening_fill');
    rows.push({ signalId, observationId, candidateId, environmentId, ...model,
      scannerDispatch: dispatch ? { ...observed, route: dispatch.route, recordedAt: dispatch.recordedAt, payloadHash: dispatch.payloadHash, exactSignalHash: dispatch.exactSignalHash }
        : unknown(archivedDispatch ? 'signal_not_dispatched' : 'scanner_dispatch_not_recorded'),
      cooldown: id ? await optionalLedgerRead(() => cooldownEvidence(db, tables, id), 'unavailable_cooldown_ledger') : unlinked,
      openingOrder,
      rateLimit: id ? await optionalLedgerRead(() => rateLimitEvidence(db, tables, id), 'unavailable_bridge_terminal_ledger') : unlinked,
      settlement,
    });
  }
  return { protocol: 'proposal_downstream_evidence_v1', scope: 'observed_baseline_only', rows,
    unattachedModelCaptures: pairs.length - uniqueSignals.reduce((total, id) => total + (bySignal.get(id)?.length ?? 0), 0),
    counterfactual: 'not_evaluated', eligibleForPromotion: false, fullDownstreamPassed: false };
}
