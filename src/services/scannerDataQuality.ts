const SCANNER_DATA_MAX_AGE_MS = 120_000;

type CacheFreshness = { total: number; fresh: number };
type ScannerDataQualityInput = {
  running: boolean;
  lastProcessTime: number;
  lastMarketUpdateTime: number;
  candles: CacheFreshness;
  derivativeCache: { fundingRate: CacheFreshness; openInterest: CacheFreshness };
  rest: { ok: number; failures: number };
};

function isExpired(cache: CacheFreshness): boolean {
  return cache.total > 0 && cache.fresh === 0;
}

export function evaluateScannerDataQuality(input: ScannerDataQualityInput, now = Date.now()) {
  const age = (timestamp: number) => timestamp > 0 && timestamp <= now ? now - timestamp : null;
  const lastProcessAgeMs = age(input.lastProcessTime);
  const lastMarketUpdateAgeMs = age(input.lastMarketUpdateTime);
  const candleStale = isExpired(input.candles);
  // Derivative enrichment is optional and has an independent request budget.
  const derivativeStale = isExpired(input.derivativeCache.fundingRate) || isExpired(input.derivativeCache.openInterest);
  const reasons: string[] = [];
  if (input.running) {
    if (lastProcessAgeMs === null || lastProcessAgeMs >= SCANNER_DATA_MAX_AGE_MS) reasons.push("scanner_processing_stale");
    if (lastMarketUpdateAgeMs === null || lastMarketUpdateAgeMs >= SCANNER_DATA_MAX_AGE_MS) reasons.push("market_updates_stale");
    if (candleStale) reasons.push("scanner_candles_stale");
    if (input.rest.failures > Math.max(3, input.rest.ok)) reasons.push("rest_failures");
  }
  return { ok: reasons.length === 0, reasons, lastProcessAgeMs, lastMarketUpdateAgeMs, candleStale, derivativeStale };
}
