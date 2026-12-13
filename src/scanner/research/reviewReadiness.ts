import { compareResearch, type ResearchManifest, type ResearchOutcome } from "./validationProtocol";

export type PortfolioReviewEvidence = {
  protocol: 1; comparisonKey: string; frozenBefore: number;
  baselineDrawdownUsdt: number; variantDrawdownUsdt: number;
  baselineMaxAdverseBps: number; variantMaxAdverseBps: number;
  regatedStressSamples: number; regatedStressExpectancyBps: number;
  fullShadowPassed: boolean; linkageComplete: boolean; rollbackTested: boolean;
  claimedCoverage: string[]; // Explicit regime|side pairs; never generalize shorts to both directions.
};

/** Versioned net-vs-net review, kept separate from the legacy 0.17%-adjusted report. */
export function researchReviewReadiness(
  baseline: { manifest: ResearchManifest; rows: ResearchOutcome[] },
  variant: { manifest: ResearchManifest; rows: ResearchOutcome[] },
  portfolio?: PortfolioReviewEvidence,
) {
  const comparison = compareResearch(baseline, variant), reasons: string[] = [];
  const result = comparison.variant, control = comparison.baseline;
  if (!comparison.freshHoldout) reasons.push("fresh_unseen_holdout_required");
  if (result.samples < 100 || control.samples < 100) reasons.push("minimum_100_samples_per_arm");
  if (result.interval.blocks < 7 || control.interval.blocks < 7) reasons.push("minimum_7_distinct_dates_per_arm");
  if (!(result.expectancyBps !== null && control.expectancyBps !== null && result.expectancyBps > 0 && result.expectancyBps >= control.expectancyBps)) reasons.push("positive_comparable_net_expectancy_required");
  if (!(result.interval.lower !== null && result.interval.lower > 0)) reasons.push("positive_date_block_lower_bound_required");
  if (!(result.fixedSetDoubleExecutionCostBps !== null && result.fixedSetDoubleExecutionCostBps > 0)) reasons.push("fixed_set_double_cost_failed_or_missing");
  for (const arm of [comparison.denominators.baseline, comparison.denominators.variant]) {
    if (arm.insufficient || arm.legacy) reasons.push("unresolved_evidence_quality_requires_review");
  }
  const validPortfolio = portfolio?.protocol === 1 && portfolio.comparisonKey === comparison.comparisonKey &&
    Number.isSafeInteger(portfolio.frozenBefore) && portfolio.frozenBefore < variant.manifest.splitAt;
  if (!validPortfolio) reasons.push("frozen_comparable_portfolio_evidence_required");
  else {
    const p = portfolio!;
    if (![p.baselineDrawdownUsdt, p.variantDrawdownUsdt, p.baselineMaxAdverseBps, p.variantMaxAdverseBps].every(value => Number.isFinite(value) && value >= 0) ||
      p.variantDrawdownUsdt > p.baselineDrawdownUsdt || p.variantMaxAdverseBps > p.baselineMaxAdverseBps) reasons.push("portfolio_risk_worsened_or_unknown");
    if (!Number.isInteger(p.regatedStressSamples) || p.regatedStressSamples < 100 ||
        !Number.isFinite(p.regatedStressExpectancyBps) || p.regatedStressExpectancyBps <= 0) reasons.push("regated_stress_insufficient_or_failed");
    if (p.fullShadowPassed !== true || p.linkageComplete !== true || p.rollbackTested !== true) reasons.push("operational_evidence_incomplete");
    if (!p.claimedCoverage?.length) reasons.push("coverage_claim_required");
    for (const label of p.claimedCoverage ?? []) {
      const coverage = comparison.coverage[label];
      if (!coverage || coverage.samples < 100 || coverage.interval.lower === null || coverage.interval.lower <= 0 ||
          coverage.fixedSetDoubleExecutionCostBps === null || coverage.fixedSetDoubleExecutionCostBps <= 0) reasons.push(`coverage_insufficient:${label}`);
    }
  }
  return { protocol: "net_review_v1", eligibleForReview: reasons.length === 0, autoEnable: false,
    reasons: [...new Set(reasons)], comparison, portfolio: portfolio ?? null };
}
