/** Exchange adapters return candle open times in seconds or milliseconds. */
export function candleOpenTimeMs(raw: unknown): number | undefined {
  const row = raw as any;
  const value = Array.isArray(row) ? row[0] : row?.t ?? row?.timestamp ?? row?.time;
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return parsed < 1e12 ? parsed * 1000 : parsed;
}

export function candleDurationMs(timeframe: string): number | undefined {
  const match = /^(\d+)(m|h|d)$/.exec(timeframe);
  if (!match) return undefined;
  const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2]]!;
  const duration = Number(match[1]) * unit;
  return duration > 0 ? duration : undefined;
}
