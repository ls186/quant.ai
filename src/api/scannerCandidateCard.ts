import type { RecentForwardEvaluation } from "../scanner/utils/forwardEvaluationPersistence";

function pick(value: unknown, keys: readonly string[]) {
	const source = (value ?? {}) as Record<string, unknown>;
	return Object.fromEntries(keys.filter(key => Object.hasOwn(source, key)).map(key => [key, source[key]]));
}

const profileKeys = ["riskProfile", "risk_profile", "timeHorizon", "time_horizon", "timeframe"];
const filterKeys = ["score", "reason", "direction", "dir", "timeframe", "timeWindow", "timeframes", "dominantTrendTF", "majorTrendTF"];

/** Metadata used by the shared signal renderer, including manual-order direction and risk profile. */
export function scannerCardMetadata(metadata: Record<string, unknown> | null) {
	const meta = metadata ?? {};
	const details = Object.fromEntries(Object.entries(meta)
		.filter(([key, value]) => !key.startsWith("_") && value && typeof value === "object")
		.map(([key, value]) => [key, pick(value, filterKeys)]));
	const forward = meta._forwardEvaluation;
	const reasons = (forward as { reasons?: unknown } | undefined)?.reasons;
	return {
		...details, ...pick(meta, ["trigger_price", ...profileKeys]),
		_forwardEvaluation: forward ? {
			...pick(forward, ["regime", "winProbability", "riskReward", "uncertainty"]),
			reasons: Array.isArray(reasons) ? reasons.slice(0, 3) : undefined,
		} : undefined,
		_forwardOutcome: meta._forwardOutcome ? pick(meta._forwardOutcome,
			["status", "returnPct", "mfePct", "maePct", "success"]) : undefined,
	};
}

export function scannerCandidateCard({ candidate, decision }: RecentForwardEvaluation) {
	return { decision, candidate: {
		...pick(candidate, ["symbol", "timestamp", "score", "grade", "filters", "direction", "triggerPrice", ...profileKeys]),
		marketData: pick(candidate.marketData, ["price"]),
		filterResults: (Array.isArray(candidate.filterResults) ? candidate.filterResults : []).map(filter => ({
			...pick(filter, ["filterId", "filterWeight", "score", "reason"]),
			metadata: pick(filter?.metadata, ["score", "reason"]),
		})),
		metadata: scannerCardMetadata(candidate.metadata),
	}};
}
