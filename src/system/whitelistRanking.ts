import type { QuantEnvironment } from "../quant/environment";

export const whitelistMetrics = ["spread", "turnover", "gainers", "losers"] as const;
export type WhitelistMetric = typeof whitelistMetrics[number];

function numeric(value: unknown): number {
  return typeof value === "number" || (typeof value === "string" && value.trim())
    ? Number(value) : NaN;
}

export function rankWhitelistSymbols(
  exchange: QuantEnvironment["exchange"],
  rows: Record<string, unknown>[],
  allowed: Set<string>,
  metric: WhitelistMetric,
  limit: number,
): string[] {
  const scores = new Map<string, number>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const symbol = exchange === "binance" ? /^([A-Z0-9]+)USDT$/.exec(String(row.symbol))?.[1]
      : exchange === "okx" ? /^([A-Z0-9]+)-USDT-SWAP$/.exec(String(row.instId))?.[1]
      : /^([A-Z0-9]+)_USDT$/.exec(String(row.contract))?.[1];
    if (!symbol || !allowed.has(symbol)) continue;

    let score: number;
    if (metric === "spread") {
      const bid = numeric(row.bidPrice ?? row.bidPx ?? row.highestBid ?? row.highest_bid);
      const ask = numeric(row.askPrice ?? row.askPx ?? row.lowestAsk ?? row.lowest_ask);
      if (!(ask >= bid && bid > 0)) continue;
      score = (ask - bid) / ((ask + bid) / 2);
    } else if (metric === "turnover") {
      score = exchange === "okx" ? numeric(row.volCcy24h) * numeric(row.last)
        : numeric(row.quoteVolume ?? row.volume24hQuote ?? row.volume_24h_quote);
      if (!(score > 0)) continue;
    } else {
      const open = numeric(row.open24h);
      const last = numeric(row.last);
      score = exchange === "okx"
        ? (open > 0 && last > 0 ? (last / open - 1) * 100 : NaN)
        : numeric(row.priceChangePercent ?? row.changePercentage ?? row.change_percentage);
      if (metric === "gainers" ? score <= 0 : score >= 0) continue;
    }
    if (Number.isFinite(score)) scores.set(symbol, score);
  }
  const ascending = metric === "spread" || metric === "losers";
  return [...scores].sort(([a, x], [b, y]) => (ascending ? x - y : y - x) || a.localeCompare(b))
    .slice(0, limit).map(([symbol]) => symbol);
}
