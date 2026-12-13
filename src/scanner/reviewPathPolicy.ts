import type { Grade } from "./config";
import {
	gradeMeetsDirectOpenPolicy,
	isShortCycleRiskProfile,
	resolveShortCycleFrequencyPolicy,
	type ShortCycleFrequencyMode,
} from "./shortCycleFrequencyGovernor";

type ReviewPathRiskProfile =
	| "scalp"
	| "short_term"
	| "short-term"
	| "medium_term"
	| "long_term"
	| string;

export type DowngradedReviewPathInput = {
	originalGrade: string;
	effectiveGrade: string;
	forwardPass: boolean;
	riskProfile: ReviewPathRiskProfile;
	directOpenEnabled?: boolean;
	directOpenMinGrade?: Grade | string;
	shortCycleFrequencyEnabled?: boolean;
	shortCycleFrequencyMode?: ShortCycleFrequencyMode | string;
};

export function canUseScannerExecutionForDowngradedShortCycle(
	input: DowngradedReviewPathInput,
): boolean {
	if (!input.directOpenEnabled) return false;
	if (!isShortCycleRiskProfile(input.riskProfile)) return false;
	const policy = resolveShortCycleFrequencyPolicy(
		{
			directOpenMinGrade: (input.directOpenMinGrade || "S") as Grade,
			shortCycleFrequencyEnabled: input.shortCycleFrequencyEnabled,
			shortCycleFrequencyMode: input.shortCycleFrequencyMode,
		},
		input.riskProfile,
	);
	return gradeMeetsDirectOpenPolicy(
		input.effectiveGrade,
		policy.effectiveDirectOpenMinGrade,
	);
}

export function shouldForceLlmReviewOnlyForDowngradedSignal(
	input: DowngradedReviewPathInput,
): boolean {
	const isOriginalSToEffectiveA =
		input.originalGrade === "S" &&
		input.effectiveGrade === "A" &&
		input.forwardPass;
	if (!isOriginalSToEffectiveA) return false;
	// 中文注释：短周期直开已开启时，S 降 A 不再强制只走 LLM；
	// 它会按 A 级小仓直开/扫描端执行链继续受排序、冷却、入场窗口和最终风控保护。
	if (canUseScannerExecutionForDowngradedShortCycle(input)) return false;
	return true;
}
