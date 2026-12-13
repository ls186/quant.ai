import type { FilterResult, SignalCandidate } from "../types";
import { evidenceDirection, directionalEvidenceV2 } from "./signalEvidence";
const families: Record<string, string> = {
  breakout: "breakout", bollinger_squeeze_breakout: "breakout",
  candle_pattern: "reversal", divergence: "reversal",
  momentum_surge: "trend_continuation", macd_cross: "trend_continuation",
  pullback_entry_window: "trend_pullback", entry_window: "trend_pullback",
};

/** Accepts already evaluated filters. Missing inputs remain unknown, never fabricated matches.
 * Used by offline replay; it never runs exchange reads or calls an execution consumer.
 */
export function independentTriggers(candidate: SignalCandidate, evaluated: FilterResult[]) {
  const triggers = evaluated.filter(result => result.matched && families[result.filterId!] && evidenceDirection(result));
  const ids = new Set<string>();
  const unique = triggers.filter(result => {
    const key = `${result.filterId}|${evidenceDirection(result)}`;
    if (ids.has(key)) return false;
    ids.add(key); return true;
  });
  const direction = directionalEvidenceV2(evaluated.filter(result =>
    !["spread_quality", "depth_quality", "orderbook_imbalance"].includes(result.filterId ?? "")));
  return { protocol: 1, rule: "independent-structure-entry-v1",
    symbol: candidate.symbol, observedAt: candidate.timestamp,
    structures: unique.map(result => ({ filterId: result.filterId, family: families[result.filterId!],
      side: evidenceDirection(result), occurredAt: result.occurredAt ?? null })),
    discovered: unique.length > 0, directionEligible: direction.eligible, directionConflict: direction.conflict,
    // A background-only trend, neutral quality or one unconfirmed reversal is not an admission.
    downstream: { status: "not_evaluated", reason: "requires_full_frozen_replay" },
  };
}
