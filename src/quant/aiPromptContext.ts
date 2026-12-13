/** Lossless OHLCV encoding: retain every price, volume and timestamp in the audit input. */
export function compactAiPromptContext(context: unknown): unknown {
  if (!context || typeof context !== "object" || Array.isArray(context)) return context;
  const result = {...context as Record<string, unknown>};
  for (const key of ["hourly", "execution", "globalBtcHourly"]) {
    const snapshot = result[key] as any;
    // Unknown encodings must remain intact; never overwrite an existing column contract.
    if (!snapshot || Object.hasOwn(snapshot,"candleColumns") ||
      !Number.isFinite(snapshot.durationMs) || snapshot.durationMs <= 0 ||
      !Array.isArray(snapshot.candles) || !snapshot.candles.length || !snapshot.candles.every((bar: any) =>
      bar && Object.keys(bar).every(k => ["openTime","closeTime","o","h","l","c","v"].includes(k)) &&
      [bar.openTime,bar.closeTime,bar.o,bar.h,bar.l,bar.c,bar.v].every(Number.isFinite) &&
      bar.closeTime === bar.openTime + snapshot.durationMs)) continue;
    result[key] = {...snapshot, candleColumns:["openTime","o","h","l","c","v"],
      candles:snapshot.candles.map((bar: any) => [bar.openTime,bar.o,bar.h,bar.l,bar.c,bar.v])};
  }
  // BTC's own hourly evidence is identical to the global context; preserve an explicit reference.
  if (result.hourly && JSON.stringify(result.globalBtcHourly) === JSON.stringify(result.hourly)) {
    result.globalBtcHourly = {sameAs:"hourly"};
  }
  return result;
}
