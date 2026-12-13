import type { MarketData } from "../types";
import { candleOpenTimeMs } from "../../utils/candleTiming";
import { readBeforeScanDeadline } from "./readDeadline";

const MINUTE = 60_000;
export const CLOSED_MINUTE_FIELDS = [
  "priceChange1m", "priceChange3m", "priceChange5m", "priceChange15m", "priceChange1h",
  "volume1m", "volume5m", "volume15m", "volume1h", "volumeAvg1m", "volumeRatio1m",
  "volumeAvg5m", "volumeAvg15m", "volumeAvg1h", "volumeClosedAtMs",
] as const;

/** Missing/zero-volume minutes remain distinct; never substitute an older positive bucket. */
export function closedMinuteMetrics(raw: unknown[], nowMs: number): Partial<MarketData> {
  const result: Partial<MarketData> = { volumeSource: "closed_1m_candles" };
  for (const field of CLOSED_MINUTE_FIELDS) result[field] = undefined;
  const rows = new Map<number, { close: number; volume?: number }>();
  const conflicts = new Set<number>();
  for (const candle of raw) {
    const row = candle as any;
    const open = candleOpenTimeMs(row);
    if (open === undefined || open % MINUTE !== 0 || open + MINUTE > nowMs) continue;
    if (row?.confirm === "0" || row?.confirm === 0 || row?.confirm === false || row?.x === false) continue;
    const close = Number(Array.isArray(row) ? row[4] : row?.c ?? row?.close);
    const rawVolume = Array.isArray(row) ? row[5] : row?.v ?? row?.volume;
    const parsedVolume = rawVolume === undefined || rawVolume === null || rawVolume === "" ? NaN : Number(rawVolume);
    if (!Number.isFinite(close) || close <= 0) continue;
    // Prefer exchange quote turnover; CCXT OHLCV fallback uses base volume × close.
    const quoteRaw = Array.isArray(row) ? row[7] : row?.sum ?? row?.quoteVolume;
    const quote = quoteRaw === undefined || quoteRaw === null || quoteRaw === "" ? parsedVolume * close : Number(quoteRaw);
    const volume = Number.isFinite(quote) && quote >= 0 ? quote : undefined;
    const previous = rows.get(open);
    if (previous && (previous.close !== close || previous.volume !== volume)) conflicts.add(open);
    rows.set(open, { close, volume });
  }
  for (const open of conflicts) rows.delete(open);
  const closedAt = Math.floor(nowMs / MINUTE) * MINUTE;
  const latestOpen = closedAt - MINUTE;
  if (!rows.has(latestOpen)) return result;
  result.volumeClosedAtMs = closedAt;
  const window = (count: number, offset = 0) => {
    const values = [];
    for (let i = offset; i < offset + count; i++) {
      const value = rows.get(latestOpen - i * MINUTE);
      if (!value) return undefined;
      values.push(value);
    }
    return values;
  };
  for (const [count, priceKey, volumeKey, averageKey] of [
    [1, "priceChange1m", "volume1m", "volumeAvg1m"],
    [3, "priceChange3m", undefined, undefined],
    [5, "priceChange5m", "volume5m", "volumeAvg5m"],
    [15, "priceChange15m", "volume15m", "volumeAvg15m"],
    [60, "priceChange1h", "volume1h", "volumeAvg1h"],
  ] as const) {
    const prices = window(count + 1);
    if (prices) result[priceKey] = (prices[0].close / prices[count].close - 1) * 100;
    if (!volumeKey || !averageKey) continue;
    const volumes = window(count);
    if (volumes?.every(row => row.volume !== undefined)) {
      result[volumeKey] = volumes.reduce((sum, row) => sum + row.volume!, 0);
    }
    // 1m uses five prior minutes; longer windows use the preceding, non-overlapping window.
    const history = window(count === 1 ? 5 : count, count);
    if (history?.every(row => row.volume !== undefined)) {
      const sum = history.reduce((total, row) => total + row.volume!, 0);
      result[averageKey] = count === 1 ? sum / 5 : sum;
    }
  }
  if (result.volume1m !== undefined && result.volumeAvg1m !== undefined && result.volumeAvg1m > 0) {
    result.volumeRatio1m = result.volume1m / result.volumeAvg1m;
  }
  return result;
}

/** Work on snapshots so a timeout cannot mutate data already consumed by a later scan. */
export async function attachClosedMinuteMetrics(
  input: MarketData[], load: (symbol: string) => Promise<unknown[]>, nowMs = Date.now(), deadline?: AbortSignal,
): Promise<MarketData[]> {
  const output = input.map(row => ({ ...row, ...closedMinuteMetrics([], nowMs) }));
  for (let offset = 0; offset < output.length && !deadline?.aborted; offset += 4) {
    await Promise.allSettled(output.slice(offset, offset + 4).map(async row => {
      Object.assign(row, closedMinuteMetrics(await readBeforeScanDeadline(deadline, () => load(row.symbol)), nowMs));
    }));
  }
  return output;
}
