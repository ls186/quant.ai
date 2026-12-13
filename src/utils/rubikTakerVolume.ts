import { z } from "zod";

export const takerVolumePeriodSchema = z.enum(["5m", "15m", "1H", "1D"]).default("5m")
  .describe("时间粒度：5m/15m/1H/1D；15m 由完整的三个 5m 样本聚合");

export interface TakerVolumePoint {
  ts: number;
  buyVol: number;
  sellVol: number;
  buySellRatio: number;
}

function point(ts: number, buyVol: number, sellVol: number): TakerVolumePoint {
  return { ts, buyVol, sellVol, buySellRatio: buyVol + sellVol > 0 ? buyVol / (buyVol + sellVol) : 0 };
}

// OKX returns newest-first [ts, sellVol, buyVol] rows.
export function normalizeTakerVolume(rows: unknown): TakerVolumePoint[] {
  if (!Array.isArray(rows)) return [];
  const points = new Map<number, TakerVolumePoint>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const values = Array.isArray(row)
      ? [row[0], row[2], row[1]]
      : [row.ts ?? row.timestamp, row.buyVol ?? row.takerBuyVol ?? row.buy, row.sellVol ?? row.takerSellVol ?? row.sell];
    if (values.some(value => value == null || String(value).trim() === "")) continue;
    const [ts, buyVol, sellVol] = values.map(Number);
    if (![ts, buyVol, sellVol].every(Number.isFinite) || ts < 0 || buyVol < 0 || sellVol < 0) continue;
    points.set(ts, point(ts, buyVol, sellVol));
  }
  return [...points.values()].sort((a, b) => a.ts - b.ts);
}

export function aggregateTakerVolume15m(points: TakerVolumePoint[]): TakerVolumePoint[] {
  const step = 5 * 60_000;
  const buckets = new Map<number, Map<number, TakerVolumePoint>>();
  for (const p of points) {
    if (p.ts % step !== 0) continue;
    const ts = Math.floor(p.ts / (3 * step)) * 3 * step;
    const bucket = buckets.get(ts) ?? new Map<number, TakerVolumePoint>();
    bucket.set(p.ts, p);
    buckets.set(ts, bucket);
  }
  return [...buckets.entries()]
    .filter(([, bucket]) => bucket.size === 3)
    .map(([ts, bucket]) => point(ts,
      [...bucket.values()].reduce((sum, p) => sum + p.buyVol, 0),
      [...bucket.values()].reduce((sum, p) => sum + p.sellVol, 0)))
    .sort((a, b) => a.ts - b.ts);
}
