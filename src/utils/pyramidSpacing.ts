import { closedRegimeCandles } from "./closedRegimeCandles";

/** 趋势加仓只允许沿盈利方向推进；缺少已收盘 ATR 数据时不增加风险。 */
export function hasPyramidSpacing(input: {
  candles: any[];
  side: "long" | "short";
  referencePrice: number;
  currentPrice: number;
  minAtrUnits: number;
  now?: number;
}): boolean {
  const { side, referencePrice, currentPrice, minAtrUnits } = input;
  if (![referencePrice, currentPrice, minAtrUnits].every(Number.isFinite) || referencePrice <= 0 || currentPrice <= 0 || minAtrUnits < 0) return false;
  const advance = side === "long" ? currentPrice - referencePrice : referencePrice - currentPrice;
  if (advance <= 0) return false;
  if (minAtrUnits === 0) return true;
  let candles: any[];
  try {
    candles = closedRegimeCandles(input.candles, 3_600_000, input.now ?? Date.now(), 15).slice(-15);
  } catch { return false; }
  let total = 0;
  for (let i = 1; i < candles.length; i++) {
    const high = Number(candles[i].h), low = Number(candles[i].l), previousClose = Number(candles[i - 1].c);
    if (![high, low, previousClose].every(value => Number.isFinite(value) && value > 0) || high < low) return false;
    total += Math.max(high - low, Math.abs(high - previousClose), Math.abs(low - previousClose));
  }
  const atr = total / 14;
  return atr > 0 && advance >= minAtrUnits * atr;
}
