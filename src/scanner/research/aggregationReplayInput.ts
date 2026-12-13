import type { MarketData, FilterConfig } from "../types";
import type { SignalAggregatorConfig } from "../signals/signalAggregator";
import type { SignalDeduplicatorConfig } from "../signals/signalDeduplicator";
import type { ForwardPriceSource } from "../utils/forwardOutcomeProtocol";
import { candleDurationMs, candleOpenTimeMs } from "../../utils/candleTiming";
import type { CapturedAggregationInputs } from './capturedAggregationReplay';

export type AggregationReplayArm = {
  structureMode: "primary" | "independent";
  filters: Record<string, Partial<FilterConfig>>;
  aggregator: Partial<SignalAggregatorConfig>;
  deduplicator?: Partial<SignalDeduplicatorConfig>;
  runtime: Record<string, string>;
};
export type AggregationReplayInput = {
  protocol: 1; dataKind: "synthetic_fixture" | "historical_snapshot"; source: ForwardPriceSource;
  observations: Array<{ market: MarketData; candles: Record<string, unknown[]> }>;
  baseline: AggregationReplayArm; variant: AggregationReplayArm;
  capture?: CapturedAggregationInputs;
};
export function differingPaths(a: unknown, b: unknown, path = ""): string[] {
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().flatMap(key =>
      differingPaths((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], path ? `${path}.${key}` : key));
  }
  return [path];
}
export function validateAggregationReplay(input: AggregationReplayInput, proposalBound = false) {
  if (!["synthetic_fixture", "historical_snapshot"].includes(input.dataKind)) throw new Error("explicit_replay_data_kind_required");
  if (input.protocol !== 1 || !Array.isArray(input.observations) || !input.observations.length || input.observations.length > 5000) throw new Error("invalid_replay_observations");
  if (!input.source || !["binance", "okx", "gate"].includes(input.source.exchange) ||
    !["live", "testnet"].includes(input.source.environment) || input.source.market !== "linear_perpetual") throw new Error("invalid_replay_source");
  for (const arm of [input.baseline, input.variant]) {
    if (!arm || !["primary", "independent"].includes(arm.structureMode) || !arm.filters || !Object.keys(arm.filters).length ||
      !arm.runtime || !arm.aggregator) throw new Error("explicit_replay_configuration_required");
    for (const [key, value] of Object.entries(arm.runtime)) {
      if ((!/^(SCANNER_|FORWARD_|ANTI_CHASE_)/.test(key) && !['PRICE_SPIKE_PERCENT', 'VOLUME_SPIKE_MULTIPLIER'].includes(key)) ||
        /KEY|SECRET|TOKEN|PASSWORD|URL/.test(key) || typeof value !== "string") throw new Error("unsupported_replay_runtime_key");
    }
  }
  const changes = differingPaths(input.baseline, input.variant);
  if (!proposalBound && changes.length !== 1) throw new Error("exactly_one_frozen_variant_change_required");
  const seen = new Set<string>();
  let last = 0;
  for (const observation of input.observations) {
    const { market, candles } = observation;
    if (!market || typeof market.symbol !== "string" || !market.symbol || !Number.isSafeInteger(market.timestamp) ||
      market.timestamp <= 0 || (!input.capture && market.timestamp < last) || (input.capture && market.timestamp > input.capture.clock) ||
      !Number.isFinite(market.price) || market.price <= 0 ||
      !candles || Array.isArray(candles)) throw new Error("invalid_or_unordered_market_snapshot");
    last = market.timestamp;
    if (!market.priceSource || ["exchange", "environment", "market"].some(key =>
      market.priceSource![key as keyof ForwardPriceSource] !== input.source[key as keyof ForwardPriceSource])) throw new Error("replay_source_mismatch");
    const id = `${market.symbol.toUpperCase().replace(/[-_]?USDT$/, "")}|${market.timestamp}`;
    if (seen.has(id)) throw new Error("duplicate_replay_observation");
    seen.add(id);
    for (const [timeframe, raw] of Object.entries(candles)) {
      const duration = candleDurationMs(timeframe);
      if (!duration || !Array.isArray(raw) || !raw.length || raw.length > 10000) throw new Error("invalid_replay_candle_window");
      let previous: number | undefined;
      for (const value of raw) {
        const row = value as Record<string, unknown>, open = candleOpenTimeMs(row);
        if (open === undefined || open % duration !== 0 || open > market.timestamp ||
          (previous !== undefined && open - previous !== duration)) throw new Error("future_unaligned_or_gapped_replay_candles");
        if (["o", "h", "l", "c", "v"].some(key => row[key] === null || row[key] === undefined || row[key] === "" ||
          !Number.isFinite(Number(row[key])) || (key === "v" ? Number(row[key]) < 0 : Number(row[key]) <= 0)) ||
          Number(row.h) < Math.max(Number(row.o), Number(row.c), Number(row.l)) ||
          Number(row.l) > Math.min(Number(row.o), Number(row.c))) throw new Error("invalid_replay_ohlcv");
        previous = open;
      }
      const expectedClosed = Math.floor(market.timestamp / duration) * duration - duration;
      if (!raw.some(row => candleOpenTimeMs(row) === expectedClosed &&
        ![false, 0, "0"].includes((row as any).confirm) && (row as any).x !== false)) throw new Error("stale_replay_candles");
    }
  }
  return { changes, observations: seen.size, sourceEvidence: "declared_source_match" };
}
