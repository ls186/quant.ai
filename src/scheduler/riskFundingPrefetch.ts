import { RISK_PARAMS } from "../config/riskParams";
import { discoveryReader } from "../marketDiscovery/compatibility";
import { quantEnvironment } from "../quant/environment";
import { CACHE_TTLS, getFundingRateFromCache, setFundingRateCache } from "../services/cacheTools";
import type { IExchangeClient } from "../services/exchangeClient";
import { exchangeRateLimiter } from "../services/exchangeRateLimiter";
import { observedFundingRate } from "../services/fundingRateHistory";
import { markUnavailable, policySymbol, temporaryRestrictions } from "../system/instrumentAvailability";

type FundingReader = Pick<IExchangeClient, "getFundingRate">;
const maxBackgroundReadsPerTick = 3;

function heldSymbols(positions: unknown[]) {
  return [...new Set(positions.map(position => {
    const row = position as { contract?: unknown; symbol?: unknown };
    return policySymbol(String(row.contract || row.symbol || ""));
  }).filter(Boolean))];
}

async function fundingPool(held: string[]) {
  const limit = Math.max(1, Number.parseInt(process.env.RISK_FUNDING_SYMBOL_LIMIT || "40", 10) || 40);
  if (held.length >= limit) return held;
  const { getCoreSymbols } = await import("../system/symbolRegistry");
  const core = await getCoreSymbols().catch(() => RISK_PARAMS.TRADING_SYMBOLS);
  const candidates = discoveryReader.read("funding")?.symbols || [];
  const unavailable = new Set(temporaryRestrictions().map(row => row.symbol));
  const symbols = new Set(held);
  for (const raw of [...candidates, ...core]) {
    const symbol = policySymbol(raw);
    if (symbol && !unavailable.has(symbol)) symbols.add(symbol);
    if (symbols.size >= limit) break;
  }
  return [...symbols];
}

export function buildFundingPrefetchSymbols(positions: unknown[]) {
  return fundingPool(heldSymbols(positions));
}

/** Position reads precede settlement monitoring. Only spare capacity may warm the candidate cache. */
export class RiskFundingPrefetch {
  private stopped = false;
  private generation = 0;
  private warming = false;
  private cursor = 0;

  stop() {
    this.stopped = true;
  }

  async run(client: FundingReader, scope: string, positions: unknown[], monitor: () => Promise<void>) {
    const generation = ++this.generation;
    const current = () => !this.stopped && this.generation === generation && quantEnvironment().id === scope;
    if (!current()) return;
    const held = heldSymbols(positions);
    const concurrency = Math.max(1, Number.parseInt(process.env.RISK_FUNDING_FETCH_CONCURRENCY || "3", 10) || 3);
    const refresh = async (symbol: string) => {
      if (!current() || getFundingRateFromCache(symbol) !== null) return;
      const started = Date.now();
      // A newer reader, the next risk tick or a restart supersedes this observation.
      const publishable = () => current() && Date.now() - started < CACHE_TTLS.fundingRate &&
        getFundingRateFromCache(symbol) === null;
      try {
        const value = await client.getFundingRate(`${symbol}_USDT`);
        const rate = observedFundingRate(value?.r ?? value?.funding_rate ?? value?.rate);
        if (Number.isFinite(rate) && publishable()) setFundingRateCache(symbol, rate);
      } catch (error) {
        if (publishable()) markUnavailable(scope, symbol, "funding", error);
      }
    };

    let next = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, held.length) }, async () => {
      while (next < held.length && current()) await refresh(held[next++]);
    }));
    if (!current()) return;
    await monitor();

    if (this.warming || !current()) return;
    this.warming = true;
    // Never queue another batch behind slow discovery, HTTP or adapter retries.
    void this.warm(held, concurrency, current, refresh)
      .catch(() => { /* Optional discovery failures can be retried on the next tick. */ })
      .finally(() => { this.warming = false; });
  }

  private async warm(held: string[], concurrency: number, current: () => boolean, refresh: (symbol: string) => Promise<void>) {
    const candidates = (await fundingPool(held)).slice(held.length);
    if (!candidates.length || !current()) return;
    const capacity = exchangeRateLimiter.fundingPrefetchCapacity(quantEnvironment().exchange);
    const count = Math.min(maxBackgroundReadsPerTick, concurrency, capacity);
    const batch: string[] = [];
    // Advance past failed reads as well so a missing instrument cannot starve the tail.
    for (let i = 0; i < candidates.length && batch.length < count; i++) {
      this.cursor %= candidates.length;
      const symbol = candidates[this.cursor++];
      if (getFundingRateFromCache(symbol) === null) batch.push(symbol);
    }
    await Promise.all(batch.map(refresh));
  }
}
