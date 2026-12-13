import { readBeforeScanDeadline } from "../scanner/utils/readDeadline";
import { IndicatorMemo } from "../scanner/utils/indicatorMemo";
import { closedRegimeCandles, ClosedRegimeCoverageError } from "../utils/closedRegimeCandles";

const hour = 3_600_000;
const verifiedHourlyWindows = new IndicatorMemo<unknown[]>();

interface ClosedCandleWindowOptions {
  duration: number;
  now: number;
  minimum: number;
  deadline?: AbortSignal;
  entryAllowed: () => boolean;
  cachedRolling: () => unknown[] | undefined;
  hourlyReuse?: { scope: string; expectedRows: number };
  readBounded: (closedThrough: number) => Promise<unknown[]>;
  readRolling: () => Promise<unknown[]>;
}

export async function readQuantClosedCandleWindow(options: ClosedCandleWindowOptions) {
  const { duration, now, minimum, deadline } = options;
  const closedThrough = Math.floor(now / duration) * duration;
  const check = (rows: unknown[]) => {
    closedRegimeCandles(rows, duration, now, minimum);
    return rows;
  };
  deadline?.throwIfAborted();

  const cached = options.cachedRolling();
  if (cached) {
    try {
      return { rows: check(cached), source: "rolling_cache" } as const;
    } catch (error) {
      if (!(error instanceof ClosedRegimeCoverageError)) throw error;
    }
  }

  const reuse = duration === hour ? options.hourlyReuse : undefined;
  const retained = reuse && verifiedHourlyWindows.get(reuse.scope, now);
  if (retained) return { rows: check(retained), source: "verified_hourly_cache" } as const;

  const bounded = await readBeforeScanDeadline(deadline, () => options.readBounded(closedThrough));
  try {
    const closed = closedRegimeCandles(bounded, duration, now, minimum);
    if (reuse && closed.length >= reuse.expectedRows && options.entryAllowed() && closed.every(row =>
      Number(row.h) >= Math.max(Number(row.o), Number(row.c)) && Number(row.l) <= Math.min(Number(row.o), Number(row.c)))) {
      verifiedHourlyWindows.set(reuse.scope, "1h", now, hour, closed);
    }
    return { rows: bounded, source: "bounded" } as const;
  } catch (error) {
    if (!(error instanceof ClosedRegimeCoverageError) || !options.entryAllowed()) throw error;
    const rolling = await readBeforeScanDeadline(deadline, options.readRolling);
    return { rows: check(rolling), source: "rolling_fallback" } as const;
  }
}
