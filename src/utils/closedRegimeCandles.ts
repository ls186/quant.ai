import { candleOpenTimeMs } from "./candleTiming";

export class ClosedRegimeCoverageError extends Error {
  constructor(public readonly minimumCandles: number, public readonly closedCandles: number,
    public readonly expectedOpen: number, public readonly latestOpen: number | undefined) {
    super("Missing or stale closed regime candles");
  }
}

/** Require a contiguous, current history; never turn missing data into a passing gate. */
export function closedRegimeCandles(raw: any[], duration: number, now: number, minimumCandles = 50): any[] {
  const rows = new Map<number, any>();
  for (const row of raw) {
    const open = candleOpenTimeMs(row);
    if (open === undefined || open % duration !== 0 || open + duration > now) continue;
    if ([false, 0, "0"].includes(row.confirm) || row.x === false) continue;
    if (rows.has(open)) throw new Error("Duplicate regime candle");
    for (const field of ["o", "h", "l", "c", "v"]) {
      const value = row[field];
      if (value === undefined || value === null || value === "" || !Number.isFinite(Number(value)) ||
          (field === "v" ? Number(value) < 0 : Number(value) <= 0)) throw new Error("Invalid regime candle");
    }
    rows.set(open, row);
  }
  const sorted = [...rows.entries()].sort((a, b) => a[0] - b[0]);
  const expectedOpen = Math.floor(now / duration) * duration - duration;
  const latestOpen = sorted.at(-1)?.[0];
  if (sorted.length < Math.max(1, minimumCandles) || latestOpen !== expectedOpen)
    throw new ClosedRegimeCoverageError(minimumCandles, sorted.length, expectedOpen, latestOpen);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i][0] - sorted[i - 1][0] !== duration) throw new Error("Gap in regime candles");
  }
  return sorted.map(([, row]) => row);
}
