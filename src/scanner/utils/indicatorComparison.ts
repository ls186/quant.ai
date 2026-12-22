import type { MarketData, SignalCandidate } from "../types";
import type { IndicatorSnapshot } from "./indicatorContract";
import type { ForwardPriceSource } from "./forwardOutcomeProtocol";
import { candleDurationMs } from "../../utils/candleTiming";
import { scannerUsesMainnet } from "../../services/scannerMarketSource";
import { publicPriceSource } from "../../services/marketPriceSource";
import { gatePublicRestBaseUrl } from "../../services/gateEndpointConfig";
import { getOkxRestBaseUrls } from "../../services/okxEndpointConfig";
import { binancePublicRestBaseUrls } from "../../services/binanceEndpointConfig";

/** Routing assumption only, never proof of which endpoint served a historical candle. */
export function configuredIndicatorSource(): ForwardPriceSource | null {
  if (scannerUsesMainnet()) return { exchange: "binance", environment: "live", market: "linear_perpetual" };
  const exchange = (process.env.EXCHANGE || "gate").toLowerCase();
  if (exchange === "binance") {
    try {
      const sources = binancePublicRestBaseUrls(process.env.BINANCE_USE_TESTNET === "true").map(base => publicPriceSource(`${base}/fapi/v1/klines`));
      return sources.length && sources.every(source => source && sourceEqual(source, sources[0]!)) ? sources[0]! : null;
    } catch { return null; }
  }
  if (exchange === "gate") {
    try { return publicPriceSource(gatePublicRestBaseUrl(process.env.GATE_USE_TESTNET==="true")+"/api/v4/futures/usdt/candlesticks") ?? null; }
    catch { return null; }
  }
  // OKX public candle requests do not send the simulated-trading header.
  if (exchange === "okx") {
    const sources = getOkxRestBaseUrls().map(base => publicPriceSource(`${base}/api/v5/market/candles`));
    return sources.length && sources.every(source => source && sourceEqual(source, sources[0]!)) ? sources[0]! : null;
  }
  return null;
}
function sourceEqual(a: ForwardPriceSource, b: ForwardPriceSource) {
  return a.exchange === b.exchange && a.environment === b.environment && a.market === b.market;
}

/** Formal forward evaluation consumes only the validated closed ATR (price units).
 * Unverified observations can still be studied without substituting stale ATR.
 */
export function forwardAtrCandidate(candidate: SignalCandidate, now: number) {
  const projected = projectIndicatorCandidate(candidate, now);
  if (projected.status !== 'ready') return {
    candidate: { ...candidate, marketData: { ...candidate.marketData, atr: undefined } },
    evidence: { source: 'legacy_input' as const, status: 'unverified' as const, reason: projected.reason },
  };
  const snapshot = candidate.marketData.indicatorShadow!;
  return {
    candidate: { ...candidate, marketData: { ...candidate.marketData, atr: projected.candidate.marketData.atr } },
    evidence: { source: 'closed-indicators-v1' as const, status: 'validated' as const,
      basis: projected.provenance.basis, timeframe: snapshot.timeframe, closedAt: snapshot.closedAt,
      atr: snapshot.values!.atr, unit: 'price' as const },
  };
}
export function bindIndicatorSource(snapshot: IndicatorSnapshot, market: MarketData, route: ForwardPriceSource | null): IndicatorSnapshot {
  const status = !route || !market.priceSource ? "unknown"
    : sourceEqual(route, market.priceSource) ? "configured_route_match" : "mismatch";
  return { ...snapshot, provenance: { basis: "configured_route", route, priceSource: market.priceSource ?? null, status } };
}

/** Pure shadow projection: no mutations, no alias conflicts created by overlaying new values. */
export function projectIndicatorCandidate(candidate: SignalCandidate, now: number):
  { status: "ready"; candidate: SignalCandidate; provenance: NonNullable<IndicatorSnapshot["provenance"]> }
  | { status: "not_evaluated"; reason: string } {
  const snapshot = candidate.marketData.indicatorShadow;
  if (!snapshot || snapshot.status !== "valid" || !snapshot.values) return { status: "not_evaluated", reason: snapshot?.reason ?? snapshot?.status ?? "missing_indicators" };
  if (snapshot.schema !== "closed-indicators-v1") return { status: "not_evaluated", reason: "unsupported_indicator_schema" };
  if (snapshot.symbol !== candidate.symbol || candidate.marketData.symbol !== candidate.symbol)
    return {status:"not_evaluated",reason:"indicator_symbol_mismatch"};
  if (snapshot.timeframe !== "15m") return {status:"not_evaluated",reason:"wrong_indicator_timeframe"};
  const duration = candleDurationMs(snapshot.timeframe);
  if (!duration || !Number.isFinite(snapshot.observedAt) || snapshot.observedAt > now || snapshot.observedAt < (snapshot.closedAt ?? Infinity) ||
      snapshot.closedAt !== Math.floor(now / duration) * duration) return { status: "not_evaluated", reason: "stale_or_future_indicators" };
  const provenance = snapshot.provenance;
  if (!provenance || provenance.status !== "configured_route_match" || !provenance.route || !candidate.marketData.priceSource ||
      !sourceEqual(provenance.route, candidate.marketData.priceSource)) return { status: "not_evaluated", reason: "source_unverified_or_mismatched" };
  const values = snapshot.values;
  if (![values.rsi, values.rsi7, values.atr, values.ema20, values.macd, values.previousMacd].every(Number.isFinite) ||
      values.rsi < 0 || values.rsi > 100 || values.rsi7 < 0 || values.rsi7 > 100 || values.atr <= 0 || values.ema20 <= 0) {
    return { status: "not_evaluated", reason: "invalid_indicator_values" };
  }
  const marketData: MarketData & Record<string, unknown> = { ...candidate.marketData, ...values };
  for (const alias of ["rsi14", "rsi_14", "rsi_7", "ema_20"]) delete marketData[alias];
  return { status: "ready", candidate: { ...candidate, marketData }, provenance };
}
