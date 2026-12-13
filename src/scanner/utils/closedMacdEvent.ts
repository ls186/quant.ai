import { createHash } from "node:crypto";
import type { SignalCandidate } from "../types";
import { projectIndicatorCandidate } from "./indicatorComparison";
import { normalizeSymbolBase } from "./symbolTier";

/** Stateless event reconstruction. Event IDs, not scan observations, are the deduplication key.
 * No legacy absolute threshold is reused for normalized quantities. No execution admission here.
 */
export function closedMacdEvent(candidate: SignalCandidate, now: number) {
  const projected = projectIndicatorCandidate(candidate, now);
  if (projected.status !== "ready") return { protocol: 1 as const, ...projected };
  const snapshot = candidate.marketData.indicatorShadow!;
  const values = snapshot.values!;
  const price = snapshot.referencePrice;
  if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) {
    return { protocol: 1 as const, status: "not_evaluated" as const, reason: "closed_reference_price_missing" };
  }
  const side = values.previousMacd <= 0 && values.macd > 0 ? "long"
    : values.previousMacd >= 0 && values.macd < 0 ? "short" : null;
  const event = side ? "zero_cross" : "no_zero_cross";
  const identity = side ? {
    engine: "main_scanner", rule: "closed-dif-zero-cross-v1",
    symbol: normalizeSymbolBase(candidate.symbol), source: snapshot.provenance!.route,
    inputVersion: snapshot.sourceKey, timeframe: snapshot.timeframe, closedAt: snapshot.closedAt, side,
  } : null;
  return {
    protocol: 1 as const, status: "evaluated" as const, event, side, identity,
    eventId: identity ? createHash("sha256").update(JSON.stringify(identity)).digest("hex") : null,
    referencePrice: price, difPriceFraction: values.macd / price,
    deltaPriceFraction: (values.macd - values.previousMacd) / price,
    difAtrMultiple: values.atr > 0 ? values.macd / values.atr : null,
    deltaAtrMultiple: values.atr > 0 ? (values.macd - values.previousMacd) / values.atr : null,
    background: values.macd > 0 ? "positive" : values.macd < 0 ? "negative" : "neutral",
    closedVolumeRatio: snapshot.closedVolumeRatio ?? null,
    // A measured ratio is evidence, not a fitted volume or normalized-strength policy.
    admission: "not_evaluated", thresholdPolicy: "requires_development_split_calibration",
    sourceEvidence: "configured_route_match",
  };
}
