import type { SignalCandidate, Signal } from "../types";
import { shadowEvidenceScore } from "./shadowEvidenceScore";

/** Called with the G0 closed window. Keeps the old score as a ceiling, never as bonus evidence. */
export function scannerEntry(candidate: SignalCandidate, baseline: number, marketFactor: number) {
  const evidence = shadowEvidenceScore(candidate.filterResults);
  const { direction, independentFamilies, evidenceScore } = evidence;
  const { price, indicatorShadow } = candidate.marketData;
  const values = indicatorShadow?.values;
  const distance = values && values.atr > 0 && values.ema20 > 0 && price > 0 && direction
    ? (direction === "long" ? 1 : -1) * (price - values.ema20) / values.atr : NaN;
  const extensionAtr = Number.isFinite(distance) ? distance : null;
  const blocked = extensionAtr === null || extensionAtr >= 3;
  const capS = independentFamilies < 2 || extensionAtr === null || extensionAtr >= 2;
  const score = evidenceScore === null || !Number.isFinite(baseline) || !Number.isFinite(marketFactor)
    ? 0 : Math.max(0, Math.min(baseline, evidenceScore * marketFactor));
  return { version: "family-atr-v1", baseline, score, direction, independentFamilies,
    families: evidence.families, evidenceScore, extensionAtr, blocked, capS };
}

export type ScannerEntry = ReturnType<typeof scannerEntry>;
export function applyEntryCap(grade: Signal["grade"], entry?: ScannerEntry): Signal["grade"] {
  return grade === "S" && entry?.capS ? "A" : grade;
}
