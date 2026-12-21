/** Absolute liquidity checks use quote turnover, never unlabelled base/contract volume. */
export function quoteTurnover(value: unknown, unit: 'quote' | 'base', price?: number): number | undefined {
  if ((typeof value !== 'number' && typeof value !== 'string') || (typeof value === 'string' && !value.trim())) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return undefined;
  if (unit === 'quote') return n;
  return Number.isFinite(price) && price! > 0 && Number.isFinite(n * price!) ? n * price! : undefined;
}

export function evaluateLiquidityEvidence(md: any, metadata: any = {}, now = Date.now()) {
  // This change covers crypto perpetuals. Preserve the separate tokenized-equity policy.
  if (md?.assetClass === 'tokenized_equity_spot') {
    const bid = Number(md.bid || 0), ask = Number(md.ask || 0);
    const mid = Number(md.price || (bid && ask ? (bid + ask) / 2 : 0));
    const spread = bid > 0 && ask > 0 && mid > 0 ? (ask - bid) / mid : 1;
    const five = Number(md.volumeAvg5m || md.volume5m || 0), day = Number(md.volume24h || 0);
    const low = spread > 0.0025 || (Number.isFinite(five) && five > 0 && five < 1000)
      || (Number.isFinite(day) && day > 0 && day < 10000);
    return {protocol:1, status:low ? 'low' : 'sufficient', requiresHighGrade:low,
      unit:'legacy_unspecified', policy:'tokenized_equity_unchanged'};
  }
  const valid = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  const fresh = (t: unknown, maxAge: number) => valid(t) && t <= now && now - t <= maxAge;
  const book = metadata.spread_quality;
  // The filter's actual cache observation time is required; never relabel a cached quote as fresh.
  const hasBook = book && fresh(book.observedAt, 60_000) && valid(book.bidTop) && valid(book.askTop)
    && book.bidTop > 0 && book.askTop >= book.bidTop;
  const hasTicker = fresh(md?.quoteAt??md?.timestamp, 60_000) && valid(md?.bid) && valid(md?.ask)
    && md.bid > 0 && md.ask >= md.bid;
  const bid = hasBook ? book.bidTop : hasTicker ? md.bid : null;
  const ask = hasBook ? book.askTop : hasTicker ? md.ask : null;
  const spreadPct = bid === null ? null : (ask - bid) / ((ask + bid) / 2) * 100;
  const volume5m = md?.volumeSource === 'closed_1m_candles' && fresh(md.volumeClosedAtMs, 120_000)
    && valid(md.volumeAvg5m) && md.volumeAvg5m >= 0 ? md.volumeAvg5m : null;
  const volume24h = fresh(md?.quoteVolume24hAt, 120_000) && valid(md?.quoteVolume24h)
    && md.quoteVolume24h >= 0 ? md.quoteVolume24h : null;
  const reasons: string[] = [], missing: string[] = [];
  if (spreadPct === null) missing.push('quote_missing_invalid_or_stale');
  else if (spreadPct > 0.25) reasons.push('spread_above_0_25_percent');
  if (volume5m === null) missing.push('closed_5m_quote_turnover_unavailable');
  else if (volume5m < 1000) reasons.push('5m_quote_turnover_below_1000');
  if (volume24h === null) missing.push('24h_quote_turnover_unavailable');
  else if (volume24h < 10000) reasons.push('24h_quote_turnover_below_10000');
  return { protocol: 1, status: reasons.length ? 'low' : missing.length ? 'unknown' : 'sufficient',
    requiresHighGrade: reasons.length > 0 || missing.length > 0, reasons, missing,
    unit: 'USDT', bid, ask, spreadPct, volume5m, volume24h,
    quoteSource: hasBook ? 'same_scan_spread_filter' : hasTicker ? 'market_snapshot' : 'unavailable',
    quoteObservedAt: hasBook ? book.observedAt : hasTicker ? md.timestamp : null,
    volume24hSource: md?.quoteVolume24hSource ?? null };
}
