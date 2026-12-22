import { getMarketCapFactor, getSymbolTier } from "./symbolTier";

/** Optimistic ceiling before downstream penalties, not a promise of admission. */
export function scoreReachability(symbol: string, layered: boolean, minimumGrade: "S" | "A" | "B" | "C", familyCap = false) {
  const factor = getMarketCapFactor(symbol);
  const ceiling = Math.min(100, 100 * factor * (layered || familyCap ? 1 : 1.15));
  const threshold = { S: 90, A: 80, B: 70, C: 0 }[minimumGrade];
  return { protocol: 1 as const, mode: layered ? "layered" : "ordinary",
    symbolTier: getSymbolTier(symbol), marketCapFactor: factor, ceiling,
    minimumGrade, threshold, reachable: ceiling >= threshold,
    scope: "optimistic_before_downstream_penalties",
    reason: ceiling < threshold ? `理论最高 ${ceiling}，低于 ${minimumGrade} 门槛 ${threshold}` : "理论可达，仍需通过后续风险门" };
}
