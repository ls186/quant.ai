export function fixtureBinanceContracts(symbols: string[], market: Record<string, string> = {}) {
  return { symbols: symbols.map(symbol => ({ symbol, filters: [
    { filterType: "LOT_SIZE", minQty: "0.001", maxQty: "100000", stepSize: "0.001" },
    { filterType: "MARKET_LOT_SIZE", minQty: "0.001", maxQty: "100000", stepSize: "0.001", ...market },
    { filterType: "MIN_NOTIONAL", notional: "5" },
    { filterType: "PRICE_FILTER", tickSize: "0.01", minPrice: "0.01", maxPrice: "1000000" },
  ] })) };
}
