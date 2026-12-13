import { createHash } from "node:crypto";
import type { IFilter, MarketData, SignalCandidate } from "../types";
import { independentTriggers } from "../utils/independentTriggers";

/**
 * Isolated research entrypoint, deliberately not wired to MarketScanner.
 * Callers supply fresh filter instances with local candle/book providers and an offline
 * downstream evaluator. Results from discovery alone can never claim full admission.
 */
export const RESEARCH_DOWNSTREAM_STAGES = [
  "direction", "dependencies", "scoring", "coverage", "temporal", "conflicts", "s_veto",
  "anti_chase", "grade", "forward", "cooldown", "liquidity", "rate_limit",
  "positions", "exposure", "cost", "selection", "execution_eligibility",
] as const;
export type ResearchStage = typeof RESEARCH_DOWNSTREAM_STAGES[number];
export type ResearchStageResult = { status: "pass" | "reject" | "error" | "not_evaluated"; reason: string };
export type ResearchStages = Partial<Record<ResearchStage, ResearchStageResult>>;
export async function evaluateIndependentPipeline(
  data: MarketData,
  filters: IFilter[],
  evaluateDownstream: (candidate: SignalCandidate) => Promise<ResearchStages>,
) {
  if (!Number.isSafeInteger(data.timestamp) || data.timestamp <= 0) throw new Error("frozen_observation_time_required");
  const enabled = filters.filter(filter => filter.config.enabled);
  if (new Set(enabled.map(filter => filter.config.id)).size !== enabled.length) throw new Error("duplicate_filter_configuration");
  const input = structuredClone(data);
  const filterEvidence: Record<string, ResearchStageResult> = {};
  const filterResults: SignalCandidate["filterResults"] = [];
  for (const filter of enabled) {
    try {
      const result = await filter.filter(structuredClone(input));
      const invalid = !Number.isFinite(result.score) || typeof result.matched !== "boolean" ||
        (result.occurredAt !== undefined && (!Number.isFinite(result.occurredAt) || result.occurredAt > data.timestamp));
      const error = invalid || Boolean(result.metadata?.error);
      filterEvidence[filter.config.id] = { status: error ? "error" : result.matched ? "pass" : "reject",
        reason: invalid ? "invalid_or_future_filter_result" : result.reason };
      if (result.matched && !error) filterResults.push({ ...result, filterId: filter.config.id,
        filterWeight: filter.config.weight, occurredAt: result.occurredAt ?? data.timestamp });
    } catch (error) {
      filterEvidence[filter.config.id] = { status: "error", reason: String(error) };
    }
  }
  const candidate: SignalCandidate = { symbol: data.symbol, timestamp: data.timestamp, marketData: input, filterResults };
  const discovery = independentTriggers(candidate, filterResults);
  let evaluated: ResearchStages = {}, evaluationError: string | undefined;
  const filterError = Object.values(filterEvidence).some(result => result.status === "error");
  if (discovery.discovered && !filterError) {
    try { evaluated = await evaluateDownstream(structuredClone(candidate)); }
    catch (error) { evaluationError = String(error); }
  }
  const stages = Object.fromEntries(RESEARCH_DOWNSTREAM_STAGES.map(stage => [stage, evaluated[stage] ?? {
    status: evaluationError ? "error" : "not_evaluated",
    reason: evaluationError ?? (filterError ? "filter_error" : discovery.discovered ? "missing_downstream_evidence" : "no_structure"),
  }])) as Record<ResearchStage, ResearchStageResult>;
  return { protocol: 1, observationId: createHash("sha256").update(JSON.stringify({
    data: input, configs: enabled.map(filter => filter.config), rule: discovery.rule,
  })).digest("hex"), candidate, discovery, filterEvidence, stages,
  fullDownstreamPassed: discovery.discovered && discovery.directionEligible && !filterError && !evaluationError &&
    RESEARCH_DOWNSTREAM_STAGES.every(stage => stages[stage].status === "pass"),
  execution: "not_called" };
}
