import type { PositionCycleTargetProfile } from "./utils/positionCycleCandidates";
import type { BridgeSignal, ForwardExecutionPolicy } from "./signalBridge";
import type { ScannerRuntimeConfig, Grade } from "./config";
import { getRuntimeString } from "../utils/runtimeConfig";

export const gradeOrder: Record<Grade, number> = { S: 4, A: 3, B: 2, C: 1 };

export function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

export function getForwardExecutionPolicy(signal: BridgeSignal): ForwardExecutionPolicy {
	const forward = signal.forwardEvaluation || {};
	const decision = String(forward.decision || "").toLowerCase();
	const originalDecision = String(forward.originalDecision || decision || "").toLowerCase();
	const rawPolicy = String(forward.executionPolicy || "").toLowerCase();
	const executionPolicy =
		rawPolicy === "block" || decision === "block"
			? "block"
			: rawPolicy === "degrade" || originalDecision === "wait" || decision === "wait"
				? "degrade"
				: "normal";
	const reasonCodes = Array.isArray(forward.reasonCodes)
		? forward.reasonCodes.map((item) => String(item)).filter(Boolean)
		: [];
	const riskFamilies = Array.isArray(forward.riskFamilies)
		? forward.riskFamilies.map((item) => String(item)).filter(Boolean)
		: [];
	return {
		decision,
		originalDecision,
		executionPolicy,
		isBlock: executionPolicy === "block",
		isDegrade: executionPolicy === "degrade",
		reasonCodes,
		riskFamilies,
	};
}

export function getForwardBlockReason(signal: BridgeSignal): string | undefined {
	const policy = getForwardExecutionPolicy(signal);
	const forward = signal.forwardEvaluation || {};
	if (!policy.isBlock) return undefined;
	const reasons = Array.isArray(forward.reasons)
		? forward.reasons.map((item) => String(item)).filter(Boolean)
		: [];
	const detail = reasons.length > 0 ? `；原因：${reasons.slice(0, 4).join("；")}` : "";
	return `${signal.forwardSummary || "前瞻评估为 block"}，禁止进入执行链${detail}`;
}

export function gradeMeets(grade: string, minGrade: Grade): boolean {
	return (gradeOrder[grade as Grade] || 0) >= gradeOrder[minGrade];
}

export async function passesLlmHighValueGate(
	signal: BridgeSignal,
	cfg: ScannerRuntimeConfig,
	targetProfile: PositionCycleTargetProfile | null,
	enableRrReview?: boolean,
): Promise<{ ok: boolean; reason: string; retestFloor?: number; readOnly?: boolean }> {
	if (!cfg.llmReviewHighValueOnly) return { ok: true, reason: "未启用高价值审查门槛" };
	const forward = signal.forwardEvaluation || {};
	const policy = getForwardExecutionPolicy(signal);
	const decision = String(forward.decision || "").toLowerCase();
	if (!decision) {
		return { ok: true, reason: "未找到前瞻评估，转交 LLM 复核" };
	}
	if (policy.isBlock) {
		return {
			ok: false,
			reason: getForwardBlockReason(signal) || "前瞻评估为 block",
		};
	}
	const win = Number(forward.winProbability || 0);
	const rr = Number(forward.riskReward || 0);
	const uncertainty = typeof forward.uncertainty === "number" ? forward.uncertainty : 1;
	const opportunityReviewEnabled = cfg.llmOpportunityReviewEnabled !== false;
	const opportunityScoreMin = Number.isFinite(cfg.llmOpportunityReviewScoreMin)
		? cfg.llmOpportunityReviewScoreMin
		: 92;
	if (opportunityReviewEnabled && signal.grade === "S" && signal.score >= opportunityScoreMin) {
		return {
			ok: true,
			reason: `S级高分机会进入 LLM 复核：score=${signal.score.toFixed(1)} >= ${opportunityScoreMin}`,
		};
	}
	if (cfg.llmReviewRequireForwardPass && decision !== "pass" && !policy.isDegrade) {
		return { ok: false, reason: `前瞻决策不是 pass：${decision || "unknown"}` };
	}
	if (win < cfg.llmReviewMinForwardWinProbability) {
		return {
			ok: false,
			reason: `前瞻胜率 ${win.toFixed(3)} < ${cfg.llmReviewMinForwardWinProbability}`,
		};
	}
	if (rr < cfg.llmReviewMinRiskReward) {
		const retestFloor =
			rr > 0 && uncertainty <= cfg.llmReviewMaxUncertainty
				? Math.max(1.1, cfg.llmReviewMinRiskReward)
				: undefined;
		const reason = `风险收益 ${rr.toFixed(2)} < ${cfg.llmReviewMinRiskReward}`;
		if (
			targetProfile &&
			signal.signalId &&
			gradeMeets(signal.grade, "A") &&
			policy.isDegrade &&
			policy.originalDecision === "block" &&
			asRecord(forward.atrInput)?.status === "validated" &&
			Number.isFinite(win) &&
			Number.isFinite(rr) &&
			Number.isFinite(uncertainty) &&
			retestFloor !== undefined &&
			policy.reasonCodes.includes("forward_risk_reward_low") &&
			policy.reasonCodes.every(
				(code) => code === "forward_risk_reward_low" || code === "forward_timing_degrade",
			) &&
			(enableRrReview ?? (await getRuntimeString("SCANNER_LLM_RR_READ_ONLY_REVIEW", "false")) === "true")
		) {
			return { ok: true, readOnly: true, reason, retestFloor };
		}
		return {
			ok: false,
			reason,
			retestFloor,
		};
	}
	if (uncertainty > cfg.llmReviewMaxUncertainty) {
		return {
			ok: false,
			reason: `不确定性 ${uncertainty.toFixed(2)} > ${cfg.llmReviewMaxUncertainty}`,
		};
	}
	return { ok: true, reason: "达到 LLM 高价值审查门槛" };
}

export function degradeGradeOnce(grade: string): string {
	if (grade === "S") return "A";
	if (grade === "A") return "B";
	if (grade === "B") return "C";
	return grade;
}

export function applyForwardGradePolicy(
	grade: string,
	bridgeSignal: BridgeSignal,
): { effectiveGrade: string; policy: ForwardExecutionPolicy } {
	const policy = getForwardExecutionPolicy(bridgeSignal);
	const riskMetadata = asRecord(bridgeSignal.metadata?._riskFamilies) || {};
	const alreadyAdjusted = Array.isArray(riskMetadata.confidenceAdjusted)
		? riskMetadata.confidenceAdjusted.map((item) => String(item))
		: [];
	const overlapsAdjustedFamily = policy.riskFamilies.some((family) => alreadyAdjusted.includes(family));
	const effectiveGrade = policy.isDegrade && !overlapsAdjustedFamily ? degradeGradeOnce(grade) : grade;
	if (effectiveGrade !== bridgeSignal.grade) bridgeSignal.grade = effectiveGrade;
	return { effectiveGrade, policy };
}

export function isForwardPassForReview(signal: BridgeSignal): boolean {
	const forward = signal.forwardEvaluation || {};
	const policy = getForwardExecutionPolicy(signal);
	const decision = String(forward.decision || "").toLowerCase();
	return decision === "pass" && !policy.isBlock && !policy.isDegrade;
}

export function isOriginalSToEffectiveAReviewPath(
	originalGrade: string,
	effectiveGrade: string,
	signal: BridgeSignal,
): boolean {
	return originalGrade === "S" && effectiveGrade === "A" && isForwardPassForReview(signal);
}

export function isGradeBReviewRoute(originalGrade: string, metadata: BridgeSignal["metadata"]): boolean {
	return (
		originalGrade === "B" &&
		metadata?.gateCalibrationGradeMode === "b" &&
		metadata?.gateCalibrationBRoute === "llm"
	);
}

// A G1 cap is binding even where the portfolio bridge accepts a lower minimum.
export function g1ReviewAllowed(original: string, effective: string, cfg: ScannerRuntimeConfig,
  signal: BridgeSignal, controlled: boolean) {
  const entry = asRecord(signal.metadata?.scannerEntry) ?? asRecord(signal.forwardEvaluation?.scannerEntry);
  if (!entry || entry.version !== "family-atr-v1") return true;
  if (entry.blocked || (entry.capS && original === "S") || getForwardExecutionPolicy(signal).isBlock ||
      !gradeMeets(effective, cfg.bridgeMinGrade)) return false;
  if (gradeMeets(effective, cfg.llmTriggerMinGrade)) return true;
  return controlled && Number(entry.baseline) < 90 && controlledAReview(original, effective, cfg, signal);
}

export function controlledAScore(grade: string, score: number) {
	// Independent of position-cycle admission. Scores >= 90 are native S signals, even if downgraded upstream.
	return grade === "A" && Number.isFinite(score) && score >= 86 && score < 90;
}

// Additional portfolio route only. Never upgrade a downgraded, blocked or incomplete signal.
export function controlledAReview(original: string, effective: string, cfg: ScannerRuntimeConfig, signal: BridgeSignal) {
	const f = signal.forwardEvaluation;
	if (Number(asRecord(f?.scannerEntry)?.baseline) >= 90 || !controlledAScore(original, signal.score) || effective !== "A" || cfg.llmTriggerMinGrade !== "S" ||
		!gradeMeets(effective, cfg.bridgeMinGrade) ||
		!f || f.decision !== "pass" || getForwardExecutionPolicy(signal).executionPolicy !== "normal") return false;
	const { winProbability: win, riskReward: rr, uncertainty } = f;
	return typeof win === "number" && win >= cfg.llmReviewMinForwardWinProbability && win <= 1 &&
		typeof rr === "number" && Number.isFinite(rr) && rr >= cfg.llmReviewMinRiskReward &&
		typeof uncertainty === "number" && uncertainty >= 0 && uncertainty <= cfg.llmReviewMaxUncertainty;
}

export function reviewEligible(
	originalGrade: string,
	effectiveGrade: string,
	cfg: ScannerRuntimeConfig,
	signal: BridgeSignal,
	positionCycleTargetProfile: PositionCycleTargetProfile | null = null,
	fallback: () => boolean = () => false,
): boolean {
	if (isGradeBReviewRoute(originalGrade, signal.metadata)) {
		if (effectiveGrade !== "B") return false;
		return positionCycleTargetProfile
			? canEnterPositionCycleLlmReview(effectiveGrade, cfg, signal, positionCycleTargetProfile)
			: gradeMeets(effectiveGrade, cfg.llmTriggerMinGrade);
	}
	if (canEnterPositionCycleLlmReview(effectiveGrade, cfg, signal, positionCycleTargetProfile)) {
		return true;
	}
	if (gradeMeets(effectiveGrade, cfg.llmTriggerMinGrade)) return true;
	if (fallback()) return true;
	return isOriginalSToEffectiveAReviewPath(originalGrade, effectiveGrade, signal);
}

export function canEnterPositionCycleLlmReview(
	effectiveGrade: string,
	cfg: ScannerRuntimeConfig,
	signal: BridgeSignal,
	positionCycleTargetProfile: PositionCycleTargetProfile | null,
): boolean {
	if (!positionCycleTargetProfile) return false;
	const minGrade = cfg.positionCycleLlmMinGrade || "A";
	const minScore = Number(cfg.positionCycleLlmMinScore ?? 86);
	const score = Number(signal.score || 0);
	return (
		gradeMeets(effectiveGrade, minGrade) &&
		Number.isFinite(score) &&
		score >= (Number.isFinite(minScore) ? minScore : 86)
	);
}
