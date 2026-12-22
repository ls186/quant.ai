import type { FilterResult } from "../types";
import { directionalEvidenceV2, evidenceDirection } from "./signalEvidence";

const familyById: Record<string, string> = {
  macd_cross: "momentum", momentum_surge: "momentum",
  breakout: "structure", bollinger_squeeze_breakout: "structure",
  divergence: "reversal", candle_pattern: "reversal", rsi_extreme: "reversal",
  volume_ratio: "volume", open_interest_anomaly: "positioning", oi_anomaly: "positioning",
  ma_alignment: "trend_background", trend_channel: "trend_background",
};
const qualityIds = new Set(["spread_quality", "depth_quality", "orderbook_imbalance"]);

/** Shared family extraction. G1 uses the evidence mean as a ceiling before risk gates. */
export function shadowEvidenceScore(results: FilterResult[]) {
  const direction = directionalEvidenceV2(results.filter(result => !qualityIds.has(result.filterId ?? "")));
  const families: Record<string, { score: number; filters: string[] }> = {};
  const quality: Record<string, { matched: boolean; score: number | null }> = {};
  const unique = new Map<string, FilterResult>();
  for (const result of results) {
    const id = result.filterId;
    if (!id) continue;
    if (qualityIds.has(id)) {
      const previous = quality[id];
      quality[id] = { matched: result.matched && (previous?.matched ?? true),
        score: Number.isFinite(result.score) && previous?.score !== null ? Math.min(result.score, previous?.score ?? Infinity) : null };
      continue;
    }
    if (!result.matched || !Number.isFinite(result.score) || !Number.isFinite(result.filterWeight ?? 1) || (result.filterWeight ?? 1) <= 0) continue;
    if (!unique.has(id) || unique.get(id)!.score > result.score) unique.set(id, result);
  }
  for (const [id, result] of unique) {
    const family = familyById[id];
    if (!family || !direction.direction || evidenceDirection(result) !== direction.direction) continue;
    const score = Math.max(0, Math.min(100, result.score));
    if (!families[family]) families[family] = { score, filters: [id] };
    else { families[family].score = Math.max(families[family].score, score); families[family].filters.push(id); }
  }
  const independent = Object.entries(families).filter(([family]) => family !== "trend_background");
  const score = !direction.conflict && independent.length
    ? independent.reduce((sum, [, evidence]) => sum + evidence.score, 0) / independent.length : null;
  return { protocol: 1, rule: "family-evidence-v1", direction: direction.direction ?? null,
    conflict: direction.conflict, families, independentFamilies: independent.length, evidenceScore: score,
    executionQuality: quality, grade: null, admission: "not_evaluated",
    reason: "No calibrated grade thresholds; original liquidity and risk gates remain authoritative" };
}
