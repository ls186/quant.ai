import type { SignalCandidate } from "../types";
import { directionalEvidence, evidenceDirection } from "./signalEvidence";

export const conflictGate = "g2_rsi_conflict_v1";
export const structures = ["breakout","trend","reversal"] as const;
type Structure = typeof structures[number];

// A risk label can veto a trade but cannot originate one. Never remove an existing conflict veto.
export function structureEntry(candidate: SignalCandidate) {
  const all = directionalEvidence(candidate.filterResults);
  const withoutRsi = candidate.filterResults.filter(r => r.filterId !== "rsi_extreme");
  const clean = directionalEvidence(withoutRsi);
  const side = clean.direction;
  const same = clean.usable.filter(r => side && evidenceDirection(r) === side);
  const has = (...ids:string[]) => same.some(r => ids.includes(r.filterId!));
  const rsi = all.usable.find(r=>r.filterId==="rsi_extreme");
  const riskSide = rsi && evidenceDirection(rsi);
  const delta = candidate.marketData.priceChange5m;
  const turn = typeof delta === "number" && Number.isFinite(delta) &&
    (side==="long" ? delta>0 : side==="short" && delta<0);
  const reversal = has("divergence","candle_pattern");
  const confirmedRsi = !!side && riskSide===side && reversal && turn;
  const trend = has("momentum_surge","macd_cross");
  const breakout = has("breakout","bollinger_squeeze_breakout");
  const aligned = has("ma_alignment","trend_channel");
  const volume = clean.usable.some(r => r.filterId==="volume_ratio" ||
    (same.includes(r) && r.metadata?.volumeConfirmed === true && Number(r.metadata.volumeRatio)>1));
  const qualified:Structure[] = [];
  if (breakout && (volume || aligned || trend)) qualified.push("breakout");
  if (trend && (volume || aligned || breakout || (has("macd_cross") && has("momentum_surge")))) qualified.push("trend");
  if (reversal && turn && (confirmedRsi || (has("divergence") && has("candle_pattern")))) qualified.push("reversal");
  const family = qualified[0] ?? (breakout ? "breakout" : trend ? "trend" : reversal ? "reversal" : null);
  const evidence = confirmedRsi ? all : clean;
  const eligible = qualified.length>0 && evidence.eligible;
  const conflict = !!(all.conflict && side && !clean.conflict && riskSide && riskSide!==side && family);
  return {evidence, rule:{version:"structure-v1", family, qualified, side, riskSide, confirmedRsi,
    turn, aligned, volume, eligible, conflict}};
}
