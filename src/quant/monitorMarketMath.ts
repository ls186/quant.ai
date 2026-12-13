import type { StrategyParams } from "../strategies/types";
/** Existing monitor formulas, with explicit inputs and no shared market cache. */
export function volatilityFromMarket(candles1h: any[], current: number, params: StrategyParams, kind: string) {
  const window=params.monitoringConfig?.atr?.window??14;
  let atrPercent = 0;
  let factor = 1;
  if (candles1h && candles1h.length > 15 && current > 0) {
    const trs: number[] = [];
    for (let i = 1; i < candles1h.length; i++) {
      const high = Number.parseFloat(candles1h[i].h);
      const low = Number.parseFloat(candles1h[i].l);
      const prevClose = Number.parseFloat(candles1h[i - 1].c);
      const tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
      if (Number.isFinite(tr)) trs.push(tr);
    }
    const w = Math.max(1, Math.min(window, trs.length));
    const atrW = trs.slice(-w).reduce((a, b) => a + b, 0) / w;
    atrPercent = (atrW / current) * 100;
  }
  const atrCfg = params.monitoringConfig?.atr;
  const highTh = atrCfg?.highThresholdPercent ?? 5;
  const lowTh = atrCfg?.lowThresholdPercent ?? 2;
  const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
  const interp = (atr: number, loTh: number, hiTh: number, loF: number, hiF: number) => {
    if (atr <= loTh) return loF;
    if (atr >= hiTh) return hiF;
    const t = (atr - loTh) / Math.max(1e-9, (hiTh - loTh));
    return 1 + t * (hiF - 1);
  };
  if (kind === "partialProfit") {
    const hi = atrCfg?.partialProfitFactorHigh ?? 1.35;
    const lo = atrCfg?.partialProfitFactorLow ?? 0.9;
    factor = interp(atrPercent, lowTh, highTh, lo, hi);
  } else if (kind === "trailingStop") {
    const hi = atrCfg?.trailingStopFactorHigh ?? 1.35;
    const lo = atrCfg?.trailingStopFactorLow ?? 0.9;
    factor = interp(atrPercent, lowTh, highTh, lo, hi);
  } else {
    const hi = atrCfg?.stopLossFactorHigh ?? 1.35;
    const lo = atrCfg?.stopLossFactorLow ?? 0.9;
    factor = interp(atrPercent, lowTh, highTh, lo, hi);
  }
  return { atrPercent, factor };
}

export function trendFromCandles(candles: any[]) {
  const close: number[] = Array.isArray(candles) ? candles.map((c: any) => Number.parseFloat(c.c)).filter((v: number) => Number.isFinite(v)) : [];
  // 中文注释：数据不足（少于60根K线）时，返回 dataReady=false，用于上层跳过触发判断
  if (close.length < 60) return { score: 0, isUp: false, dataReady: false };
  const ema = (arr: number[], n: number) => {
    const k = 2 / (n + 1);
    let e = arr[0];
    for (let i = 1; i < arr.length; i++) e = arr[i] * k + e * (1 - k);
    return e;
  };
  const cur = close[close.length - 1];
  const prev = close[close.length - 2];
  const ema20 = ema(close.slice(-60), 20);
  const ema50 = ema(close.slice(-60), 50);
  const slope20 = ema(close.slice(-61, -1), 20);
  const slope50 = ema(close.slice(-61, -1), 50);
  const up = cur >= ema20 && ema20 >= ema50 && ema20 >= slope20 && ema50 >= slope50;
  const down = cur <= ema20 && ema20 <= ema50 && ema20 <= slope20 && ema50 <= slope50;
  const gap = Math.abs(ema20 - ema50);
  const gapPct = cur > 0 ? (gap / cur) * 100 : 0;
  let score = 0;
  if ((cur > ema20 && ema20 > ema50) || (cur < ema20 && ema20 < ema50)) score += 0.4;
  if ((up && ema20 > slope20) || (down && ema20 < slope20)) score += 0.3;
  if ((up && ema50 > slope50) || (down && ema50 < slope50)) score += 0.2;
  score += Math.max(0, Math.min(0.1, gapPct / 5 * 0.1));
  // 中文注释：返回归一化分数、方向与数据充足标记
  return { score: Math.max(0, Math.min(1, score)), isUp: up, dataReady: true };
}
