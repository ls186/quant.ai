import { AsyncLocalStorage } from "node:async_hooks";
import type { RiskDecisionObservation } from "./riskObservation";

export const VALIDATION_PROFIT_EXIT_REASON = "validation_net_profit";

/** Allow floating-point representation noise, preserving exchange quantity changes. */
export function matchesExitQuantity(size: number, quantity: number): boolean {
  return Number.isFinite(size) && Number.isFinite(quantity) && size > 0 && quantity > 0 &&
    Math.abs(size - quantity) <= 4 * Number.EPSILON * Math.max(size, quantity);
}

/** The exposure that a soft-exit decision actually reviewed, before waiting for AI. */
export interface PositionExitBasis {
  positionUid: string;
  side: "long" | "short";
  quantity: number;
  entryPrice: number;
  leverage: number;
  partialClosePercentage: number;
}

export function capturePositionExitBasis(position: Omit<PositionExitBasis, "positionUid"> & {positionUid?: string}): PositionExitBasis | undefined {
  const {positionUid, side, quantity, entryPrice, leverage, partialClosePercentage} = position;
  return positionUid ? {positionUid, side, quantity, entryPrice, leverage, partialClosePercentage} : undefined;
}

export function matchesPositionExitBasis(basis: PositionExitBasis, position?: Record<string, unknown>): boolean {
  return !!position && position.position_uid === basis.positionUid && position.side === basis.side &&
    [basis.entryPrice, basis.leverage].every(value => Number.isFinite(value) && value > 0) &&
    Number.isFinite(basis.partialClosePercentage) && basis.partialClosePercentage >= 0 && basis.partialClosePercentage < 100 &&
    matchesExitQuantity(basis.quantity, Number(position.quantity)) && Number(position.entry_price) === basis.entryPrice &&
    Number(position.leverage) === basis.leverage && Number(position.partial_close_percentage ?? 0) === basis.partialClosePercentage;
}

/** Internal provenance, separate from model/tool arguments; persisted before submitting a close. */
export interface TradeExitContext {
  source: string;
  reason: string;
  metadata?: Record<string, unknown>;
  positionBasis?: PositionExitBasis;
  /** An opportunistic quote must still be current when its exit is authorized. */
  submitBefore?: number;
  /** Sell floor for a long, buy ceiling for a short. */
  validationLimitPrice?: number;
  riskObservation?: RiskDecisionObservation;
  /** Internal immutable authorization, rechecked under the close tool's existing symbol lock. */
  reductionRequestId?:string;
}
export const tradeExitContext = new AsyncLocalStorage<TradeExitContext>();
