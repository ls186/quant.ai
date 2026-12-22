import { createHash } from 'node:crypto';
import type { ForwardOutcomeProtocol } from './forwardOutcomeProtocol';

export interface ForwardCostAssumptions {
  assumption: string;
  notionalUsdt: number;
  feeBpsPerSide: number;
  slippageBpsPerSide: number;
  spreadBps: number;
  // Positive means paid; negative means received. Null must not silently become zero.
  fundingCostBps: number | null;
  modelCostUsdt: number | null;
}
export interface FrozenForwardCostModel extends ForwardCostAssumptions {
  version: 1;
  capturedAt: number;
  hash: string;
}
export type ForwardCostCapture = { status: 'unconfigured' }
  | { status: 'invalid'; reason: string; rawHash: string }
  | { status: 'configured'; model: FrozenForwardCostModel };
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function freezeForwardCostModel(input: ForwardCostAssumptions, capturedAt: number): FrozenForwardCostModel {
  if (!input || typeof input.assumption !== 'string' || !input.assumption.trim() || input.assumption.length > 256) throw new Error('invalid_cost_assumption');
  if (!Number.isSafeInteger(capturedAt) || capturedAt <= 0) throw new Error('invalid_cost_capture_time');
  if (typeof input.notionalUsdt !== 'number' || !Number.isFinite(input.notionalUsdt) || input.notionalUsdt <= 0) throw new Error('invalid_cost_notional');
  for (const value of [input.feeBpsPerSide, input.slippageBpsPerSide, input.spreadBps]) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value >= 10000) throw new Error('invalid_execution_cost');
  }
  if (input.slippageBpsPerSide + input.spreadBps / 2 >= 10000) throw new Error('invalid_execution_cost');
  if (input.fundingCostBps !== null && (typeof input.fundingCostBps !== 'number' || !Number.isFinite(input.fundingCostBps)
    || Math.abs(input.fundingCostBps) >= 10000)) throw new Error('invalid_funding_cost');
  if (input.modelCostUsdt !== null && (typeof input.modelCostUsdt !== 'number' || !Number.isFinite(input.modelCostUsdt)
    || input.modelCostUsdt < 0)) throw new Error('invalid_model_cost');
  const fields = { assumption: input.assumption, notionalUsdt: input.notionalUsdt, feeBpsPerSide: input.feeBpsPerSide,
    slippageBpsPerSide: input.slippageBpsPerSide, spreadBps: input.spreadBps,
    fundingCostBps: input.fundingCostBps, modelCostUsdt: input.modelCostUsdt };
  return { ...fields, version: 1, capturedAt, hash: hash([1, fields, capturedAt]) };
}

/** Frozen scenario assumptions, also used when the scanner entry guard is enabled. No defaults are borrowed from the execution account. */
export function captureForwardCostModel(raw: string | undefined, capturedAt: number): ForwardCostCapture {
  if (!raw?.trim()) return { status: 'unconfigured' };
  try {
    if (raw.length > 4096) throw new Error('cost_config_too_large');
    return { status: 'configured', model: freezeForwardCostModel(JSON.parse(raw), capturedAt) };
  } catch (error) {
    return { status: 'invalid', reason: error instanceof Error ? error.message : 'invalid_cost_config', rawHash: hash(raw) };
  }
}

/** Stable sampling identity excludes capture time so duplicate observations remain duplicates. */
export function forwardCostIdentity(capture: ForwardCostCapture | undefined): string {
  if (!capture || capture.status === 'unconfigured') return 'unconfigured';
  if (capture.status === 'invalid') return `invalid:${capture.rawHash}`;
  if (capture.status !== 'configured' || !capture.model) return `invalid:${hash(capture)}`;
  const { capturedAt: _at, hash: _hash, ...assumptions } = capture.model;
  return hash(assumptions);
}

export function modelForwardCosts(protocol: ForwardOutcomeProtocol, outcomePrice: number, capture: ForwardCostCapture | undefined) {
  const unavailable = (reason: string) => ({ status: 'unavailable' as const, reason, netReturnPct: null });
  if (!capture || capture.status === 'unconfigured') return unavailable('cost_model_unconfigured');
  if (capture.status === 'invalid') return unavailable('cost_model_invalid');
  let model: FrozenForwardCostModel;
  try {
    model = freezeForwardCostModel(capture.model, capture.model.capturedAt);
    if (capture.model.version !== 1 || model.hash !== capture.model.hash) return unavailable('cost_model_hash_mismatch');
    if (model.capturedAt > protocol.targetAt) return unavailable('cost_model_captured_after_target');
  } catch { return unavailable('cost_model_invalid'); }
  return simulateForwardCosts(protocol, outcomePrice, model);
}

/** Scenario analysis only. Formal reports must use modelForwardCosts with frozen assumptions. */
export function simulateForwardCosts(protocol: Pick<ForwardOutcomeProtocol,'entryPrice'|'direction'>, outcomePrice:number, model:FrozenForwardCostModel) {
  const unavailable = (reason: string) => ({ status:'unavailable' as const, reason, netReturnPct:null });
  if (!Number.isFinite(outcomePrice) || outcomePrice <= 0 || !Number.isFinite(protocol.entryPrice) || protocol.entryPrice <= 0
    || !['long', 'short'].includes(protocol.direction)) return unavailable('invalid_cost_price');
  const sign = protocol.direction === 'long' ? 1 : -1;
  const impact = (model.slippageBpsPerSide + model.spreadBps / 2) / 10000;
  const entryExecutionPrice = protocol.entryPrice * (1 + sign * impact);
  const exitExecutionPrice = outcomePrice * (1 - sign * impact);
  const quantity = model.notionalUsdt / entryExecutionPrice;
  if (quantity <= 0 || entryExecutionPrice <= 0 || exitExecutionPrice <= 0) return unavailable('nonfinite_cost_result');
  const grossPnlUsdt = sign * quantity * (exitExecutionPrice - entryExecutionPrice);
  const feesUsdt = quantity * (entryExecutionPrice + exitExecutionPrice) * model.feeBpsPerSide / 10000;
  const fundingCostUsdt = model.fundingCostBps === null ? null : model.notionalUsdt * model.fundingCostBps / 10000;
  const netPnlUsdt = fundingCostUsdt === null || model.modelCostUsdt === null ? null : grossPnlUsdt - feesUsdt - fundingCostUsdt - model.modelCostUsdt;
  const netReturnPct = netPnlUsdt === null ? null : netPnlUsdt / model.notionalUsdt * 100;
  if (![entryExecutionPrice, exitExecutionPrice, quantity, grossPnlUsdt, feesUsdt, fundingCostUsdt, netPnlUsdt, netReturnPct]
    .every(value => value === null || Number.isFinite(value))) return unavailable('nonfinite_cost_result');
  return {
    status: netReturnPct === null ? 'partial' as const : 'modeled' as const,
    reason: netReturnPct === null ? 'funding_or_model_cost_unknown' : '',
    notionalUsdt: model.notionalUsdt, entryExecutionPrice, exitExecutionPrice, quantity, grossPnlUsdt, feesUsdt,
    fundingCostUsdt, modelCostUsdt: model.modelCostUsdt, netPnlUsdt, netReturnPct, modelHash: model.hash,
    returnKind: 'hypothetical_fixed_notional_linear_perpetual' as const,
  };
}
