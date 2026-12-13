/** OHLC 无法确定同根路径：止损优先，跳空按开盘不利价格成交。 */
export function intrabarStopPrice(candle: { open: number; high: number; low: number }, stop: number, side: "long" | "short"): number | null {
  if (![candle.open, candle.high, candle.low, stop].every(v => Number.isFinite(v) && v > 0)) return null;
  if (side === "long" && candle.low <= stop) return Math.min(candle.open, stop);
  if (side === "short" && candle.high >= stop) return Math.max(candle.open, stop);
  return null;
}
