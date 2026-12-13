import type { SignalCandidate } from "../types";
import { projectIndicatorCandidate } from "./indicatorComparison";
const valid = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** Orthogonal labels, without changing the compatible single-regime gate. */
export function marketRiskLabels(candidate: SignalCandidate, now = Date.now()) {
  const data = candidate.marketData;
  const projected = projectIndicatorCandidate(candidate, now);
  const atr = projected.status === "ready" ? projected.candidate.marketData.atr : undefined;
  const atrPct = valid(atr) && valid(data.price) && data.price > 0 ? atr / data.price * 100 : null;
  const spread = valid(data.bid) && valid(data.ask) && data.bid > 0 && data.ask >= data.bid
    ? (data.ask - data.bid) / ((data.ask + data.bid) / 2) : null;
  const volatilityInputs = [data.priceChange5m, data.priceChange15m, data.priceChange1h, atrPct];
  const highVolatility = volatilityInputs.some((value, index) => valid(value) && Math.abs(value) >= [2.2, 4, 4, 2.8][index])
    ? true : volatilityInputs.every(valid) ? false : null;
  const trend = valid(data.priceChange15m) && valid(data.priceChange1h)
    ? data.priceChange15m > 0.35 && data.priceChange1h > 0.8 ? "up"
      : data.priceChange15m < -0.35 && data.priceChange1h < -0.8 ? "down"
      : Math.abs(data.priceChange15m) < 0.35 && Math.abs(data.priceChange1h) < 0.8 ? "range" : "unclear"
    : "unknown";
  return { protocol: 1, trend, highVolatility, lowLiquidity: spread === null ? null : spread > 0.0035,
    dataUnknown: !volatilityInputs.every(valid) || spread === null,
    atrPct, spreadFraction: spread, liquidityBasis: "spread_only", indicatorStatus: projected.status,
    admission: "unchanged" };
}
