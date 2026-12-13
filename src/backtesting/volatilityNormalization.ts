import type { OhlcvCandle } from './intelligentBacktest';

/** True-range mean in percent; caller supplies the last observable candle index. */
export function trailingAtrPct(candles: OhlcvCandle[], end: number, period = 14): number {
  if (end < period || end >= candles.length) return NaN;
  let total = 0;
  for (let i = end - period + 1; i <= end; i++) {
    const candle = candles[i];
    const previous = candles[i - 1].close;
    total += Math.max(candle.high - candle.low, Math.abs(candle.high - previous), Math.abs(candle.low - previous));
  }
  return total / period / candles[end].close * 100;
}

export function fitAtrReference(candles: OhlcvCandle[]): number {
  const values = candles.map((_, i) => trailingAtrPct(candles, i)).filter(x => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  if (!values.length) throw new Error('训练前缀没有有效 ATR，不能拟合归一化参考值');
  return values[Math.floor(values.length / 2)];
}
