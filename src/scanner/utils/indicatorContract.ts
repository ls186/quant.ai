import { closedRegimeCandles } from "../../utils/closedRegimeCandles";
import { candleDurationMs, candleOpenTimeMs } from "../../utils/candleTiming";
import type { CandleWindowEvidence } from "./candidateEvidence";

export interface IndicatorSnapshot {
  schema: "closed-indicators-v1";
  symbol?: string;
  timeframe: string;
  sourceKey: string;
  observedAt: number;
  provenance?: {
    basis: "configured_route";
    route: import("./forwardOutcomeProtocol").ForwardPriceSource | null;
    priceSource: import("./forwardOutcomeProtocol").ForwardPriceSource | null;
    status: "configured_route_match" | "mismatch" | "unknown";
  };
  status: "valid" | "missing" | "stale" | "insufficient_history" | "invalid" | "fetch_error" | "budget_exhausted";
  reason?: string;
  closedAt?: number;
  candleRead?: CandleWindowEvidence;
  referencePrice?: number; // Last closed-bar price; never the changing live ticker.
  closedVolumeRatio?: number | null; // Last closed bar / previous 20 closed bars.
  values?: { rsi: number; rsi7: number; atr: number; ema20: number; macd: number; previousMacd: number };
}

/** Aliases are accepted only when all supplied values agree. Missing is never neutral. */
export function readIndicator(input: Record<string, unknown>, names: string[]) {
  const supplied = names.filter(name => input[name] !== undefined);
  if (!supplied.length) return { status: "missing" as const, value: undefined };
  const values = supplied.map(name => input[name]);
  if (values.some(value => typeof value !== "number" || !Number.isFinite(value))) {
    return { status: "invalid" as const, value: undefined };
  }
  if (values.some(value => value !== values[0])) return { status: "conflict" as const, value: undefined };
  return { status: "valid" as const, value: values[0] as number };
}

function rsi(closes: number[], period: number): number {
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    gain += Math.max(0, closes[i] - closes[i - 1]);
    loss += Math.max(0, closes[i - 1] - closes[i]);
  }
  gain /= period; loss /= period;
  for (let i = period + 1; i < closes.length; i++) {
    gain = (gain * (period - 1) + Math.max(0, closes[i] - closes[i - 1])) / period;
    loss = (loss * (period - 1) + Math.max(0, closes[i - 1] - closes[i])) / period;
  }
  return gain === 0 && loss === 0 ? 50 : loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
}

/** Closed scanner contract: Wilder RSI, first-close seeded EMA/DIF, last 14 TR arithmetic ATR.
 * Use exactly 60 contiguous closed bars so rolling, bounded and replay reads seed identically.
 */
export function computeIndicatorSnapshot(raw: any[], timeframe: string, now: number, sourceKey: string): IndicatorSnapshot {
  const base: IndicatorSnapshot = { schema: "closed-indicators-v1", timeframe, observedAt: now, sourceKey, status: "invalid" };
  const duration = candleDurationMs(timeframe);
  if (!duration) return { ...base, reason: "unsupported_timeframe" };
  if (!raw.length) return { ...base, status: "missing", reason: "missing_candles" };
  try {
    if (raw.some(row => {
      const open = candleOpenTimeMs(row);
      return open === undefined || open % duration !== 0;
    })) throw new Error("invalid_candle_time");
    const closed = raw.filter(row => {
      const open = candleOpenTimeMs(row);
      return open !== undefined && open + duration <= now && ![false, 0, "0"].includes(row.confirm) && row.x !== false;
    });
    if (closed.length < 60) return { ...base, status: "insufficient_history", reason: "requires_60_closed_bars" };
    for (let i = 0; i < closed.length; i++) {
      if (i && candleOpenTimeMs(closed[i])! <= candleOpenTimeMs(closed[i - 1])!) throw new Error("unordered_candles");
      const row = closed[i];
      if (Number(row.h) < Math.max(Number(row.o), Number(row.c), Number(row.l)) ||
          Number(row.l) > Math.min(Number(row.o), Number(row.c))) throw new Error("invalid_ohlc");
    }
    const lastClose = candleOpenTimeMs(closed.at(-1))! + duration;
    if (lastClose !== Math.floor(now / duration) * duration) return { ...base, status: "stale", reason: "stale_closed_bar" };
    const bars = closedRegimeCandles(closed.slice(-60), duration, now, 60);
    const closes = bars.map(row => Number(row.c));
    let ema12 = closes[0], ema26 = closes[0], ema20 = closes[0], previousMacd = 0;
    for (let i = 1; i < closes.length; i++) {
      previousMacd = ema12 - ema26;
      ema12 += (closes[i] - ema12) * 2 / 13;
      ema26 += (closes[i] - ema26) * 2 / 27;
      ema20 += (closes[i] - ema20) * 2 / 21;
    }
    const tr = bars.slice(-14).map((row, i) => {
      const previous = closes[closes.length - 15 + i];
      return Math.max(Number(row.h) - Number(row.l), Math.abs(Number(row.h) - previous), Math.abs(Number(row.l) - previous));
    });
    const averageVolume = bars.slice(-21, -1).reduce((sum, row) => sum + Number(row.v), 0) / 20;
    return { ...base, status: "valid", closedAt: lastClose, referencePrice: closes.at(-1)!,
      closedVolumeRatio: averageVolume > 0 ? Number(bars.at(-1)!.v) / averageVolume : null,
      values: { rsi: rsi(closes, 14), rsi7: rsi(closes, 7), atr: tr.reduce((a, b) => a + b, 0) / 14,
        ema20, macd: ema12 - ema26, previousMacd } };
  } catch (error) {
    return { ...base, status: "invalid", reason: error instanceof Error ? error.message : "calculation_failed" };
  }
}
