export type QuantTimeframe = "1m" | "5m" | "15m";
export function quantTimeframeMs(timeframe: QuantTimeframe): number {
  const duration = { "1m": 60_000, "5m": 300_000, "15m": 900_000 }[timeframe];
  if (!duration) throw new Error("无效量化信号周期");
  return duration;
}
