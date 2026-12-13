import { createHash } from "node:crypto";
import type { MarketData } from "../types";
import type { ForwardPriceSource } from "../utils/forwardOutcomeProtocol";
import { computeIndicatorSnapshot } from "../utils/indicatorContract";
import { closedRegimeCandles } from "../../utils/closedRegimeCandles";

export type DiscoveryFrame = { market: MarketData; candles: unknown[]; sourceKey: string; candleSource: ForwardPriceSource };
export type DiscoveryQueuePolicy = {
  limit: number; quietSlots: number; trendSlots: number; minVolume24h: number; maxSpreadBps: number;
  maxQuoteAgeMs: number; quietMaxAtrPct: number; quietMaxCompression: number;
  trendMinChangePct: number; trendMaxChangePct: number; trendMinEfficiency: number;
};
export type DiscoveryQueueInput = { now: number; baselineSymbols: string[]; frames: DiscoveryFrame[]; policy: DiscoveryQueuePolicy };
const base = (symbol: string) => symbol.toUpperCase().replace(/[-_]?USDT$/, "");
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** A counterfactual queue over supplied local candles only. No ticker requests, no execution,
 * no automatic parameter selection, and no inference of full-universe recall from this subset.
 */
export function compareDiscoveryQueues(input: DiscoveryQueueInput) {
  const { now, policy: p } = input;
  if (!Number.isSafeInteger(now) || now <= 0 ||
    ![p.limit, p.quietSlots, p.trendSlots].every(n => Number.isInteger(n) && n >= 0) ||
    p.limit < 1 || p.quietSlots + p.trendSlots > p.limit ||
    ![p.minVolume24h, p.maxSpreadBps, p.maxQuoteAgeMs, p.quietMaxAtrPct, p.quietMaxCompression,
      p.trendMinChangePct, p.trendMaxChangePct, p.trendMinEfficiency].every(n => finite(n) && n > 0) ||
    p.trendMinChangePct > p.trendMaxChangePct || p.trendMinEfficiency > 1 || p.quietMaxCompression >= 1) {
    throw new Error("invalid_frozen_discovery_policy");
  }
  const seen = new Set<string>();
  for (const frame of input.frames) {
    const symbol = base(frame.market.symbol);
    if (!symbol || seen.has(symbol)) throw new Error("duplicate_discovery_symbol");
    seen.add(symbol);
  }
  const excluded: Array<{ symbol: string; reason: string }> = [];
  const measured = input.frames.flatMap(frame => {
    const market = frame.market, symbol = base(market.symbol);
    const reject = (reason: string) => { excluded.push({ symbol, reason }); return []; };
    if (!Number.isSafeInteger(market.timestamp) || market.timestamp > now || now - market.timestamp > p.maxQuoteAgeMs) return reject("quote_stale_or_future");
    if (!finite(market.volume24h) || market.volume24h < p.minVolume24h ||
      !finite(market.bid) || !finite(market.ask) || market.bid <= 0 || market.ask < market.bid) return reject("liquidity_unknown_or_insufficient");
    const spreadBps = (market.ask - market.bid) / ((market.ask + market.bid) / 2) * 10000;
    if (spreadBps > p.maxSpreadBps) return reject("spread_exceeds_frozen_policy");
    const source = market.priceSource, candles = frame.candleSource;
    if (!source || !candles || !["binance", "okx", "gate"].includes(source.exchange) ||
      !["live", "testnet"].includes(source.environment) || source.market !== "linear_perpetual" || !frame.sourceKey ||
      source.exchange !== candles.exchange || source.environment !== candles.environment || source.market !== candles.market) return reject("source_unknown_or_mismatched");
    const snapshot = computeIndicatorSnapshot(frame.candles as any[], "15m", now, frame.sourceKey);
    if (snapshot.status !== "valid") return reject(`candles_${snapshot.status}`);
    const bars = closedRegimeCandles(frame.candles as any[], 900000, now, 60);
    const closes = bars.map(row => Number(row.c));
    const ranges = bars.slice(1).map((row, i) => Math.max(Number(row.h) - Number(row.l),
      Math.abs(Number(row.h) - closes[i]), Math.abs(Number(row.l) - closes[i])));
    const historicalAtr = ranges.slice(-28, -14).reduce((a, b) => a + b, 0) / 14;
    const atr = snapshot.values!.atr, atrPct = atr / snapshot.referencePrice! * 100;
    const compression = historicalAtr > 0 ? atr / historicalAtr : null;
    const recent = closes.slice(-21), change = recent.at(-1)! - recent[0];
    const path = recent.slice(1).reduce((sum, close, i) => sum + Math.abs(close - recent[i]), 0);
    const changePct = change / recent[0] * 100, efficiency = path > 0 ? Math.abs(change) / path : 0;
    const quiet = compression !== null && compression <= p.quietMaxCompression && atrPct <= p.quietMaxAtrPct;
    const slow = Math.abs(changePct) >= p.trendMinChangePct && Math.abs(changePct) <= p.trendMaxChangePct && efficiency >= p.trendMinEfficiency;
    return [{ symbol, closedAt: snapshot.closedAt!, atrPct, compression, changePct, efficiency,
      side: changePct > 0 ? "long" : changePct < 0 ? "short" : null, spreadBps,
      quiet, slow, sourceEvidence: "declared_source_match", sourceKey: frame.sourceKey }];
  });
  const available = new Map(measured.map(row => [row.symbol, row]));
  const baseline = [...new Set(input.baselineSymbols.map(base))];
  // Baseline IDs without complete local inputs cannot be silently replaced and compared.
  if (baseline.length > p.limit || baseline.some(symbol => !seen.has(symbol))) throw new Error("baseline_outside_supplied_universe_or_capacity");
  const validBaseline = baseline.filter(symbol => available.has(symbol));
  const quiet = measured.filter(row => row.quiet).sort((a, b) => a.compression! - b.compression! || a.symbol.localeCompare(b.symbol));
  const trend = measured.filter(row => row.slow).sort((a, b) => b.efficiency - a.efficiency || a.symbol.localeCompare(b.symbol));
  const selected = new Set<string>();
  for (const [queue, slots] of [[quiet, p.quietSlots], [trend, p.trendSlots]] as const) {
    let used = 0;
    for (const row of queue) {
      if (used >= slots) break;
      if (!selected.has(row.symbol)) { selected.add(row.symbol); used++; }
    }
  }
  for (const symbol of validBaseline) {
    if (selected.size >= p.limit) break;
    selected.add(symbol);
  }
  const variant = [...selected].map(symbol => ({
    ...available.get(symbol)!,
    discoverySources: [
      ...(baseline.includes(symbol) ? ["baseline"] : []),
      ...(available.get(symbol)!.quiet ? ["quiet_compression"] : []),
      ...(available.get(symbol)!.slow ? ["slow_trend"] : []),
    ],
  }));
  return { protocol: "discovery_queues_v1", mode: "offline_shadow", now, policy: p, policyHash: hash(p), inputHash: hash(input),
    capacity: p.limit, additionalMarketRequests: 0, rawSymbols: input.frames.length, eligibleSymbols: measured.length,
    excluded, suppliedBaseline: baseline, baselineExcluded: baseline.filter(symbol => !available.has(symbol)), baseline: validBaseline, variant,
    added: [...selected].filter(symbol => !validBaseline.includes(symbol)),
    removed: validBaseline.filter(symbol => !selected.has(symbol)),
    outcomeEvidence: "not_evaluated", execution: "not_called",
    limitation: "Frozen policy hypotheses and supplied candle subset only; discoveries are not executable signals or measured recall." };
}
