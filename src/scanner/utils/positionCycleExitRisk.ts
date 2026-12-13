import type { Client } from "@libsql/client";
import {
	getPositionExtremeStopLossPercent,
	getPositionMaxHoldingHours,
	type PositionRiskProfile,
} from "../../utils/positionProfiles";
import { assertPositionCycleOwner } from "./positionCycleOwnership";
import { assertQuantEnvironment } from "../../quant/environment";

export interface PositionCycleExitRisk {
	protocol: 1;
	riskProfile: PositionRiskProfile;
	extremeRoiPercent: number;
	maxHoldingHours: number;
}

export function validateCycleExitRisk(
	risk: PositionCycleExitRisk,
	profile: string,
) {
	if (
		!risk ||
		risk.protocol !== 1 ||
		risk.riskProfile !== profile ||
		!["medium_term", "long_term"].includes(profile) ||
		!Number.isFinite(risk.extremeRoiPercent) ||
		risk.extremeRoiPercent >= 0 ||
		risk.extremeRoiPercent <= -100 ||
		!Number.isFinite(risk.maxHoldingHours) ||
		risk.maxHoldingHours <= 0
	)
		throw new Error("候选冻结退出风险无效或版本不支持");
	return risk;
}

/** Freeze risk ceilings before submission; later stricter protection still takes priority. */
export function freezeCycleExitRisk(
	profile: PositionRiskProfile,
): PositionCycleExitRisk {
	const globalStop = Number(process.env.EXTREME_STOP_LOSS_PERCENT || -30);
	if (!Number.isFinite(globalStop) || globalStop >= 0)
		throw new Error("候选退出风险缺少有效账户止损阈值");
	return validateCycleExitRisk(
		{
			protocol: 1,
			riskProfile: profile,
			extremeRoiPercent: getPositionExtremeStopLossPercent(profile, globalStop),
			maxHoldingHours: getPositionMaxHoldingHours(
				profile,
				Number(process.env.MAX_HOLDING_HOURS || 36),
			),
		},
		profile,
	);
}

/** Read only the original candidate's execution checkpoint; never backfill legacy risk from today's config. */
export async function readPositionCycleExitRisk(
	db: Client,
	position: Record<string, any>,
): Promise<PositionCycleExitRisk | undefined> {
	if (
		!["medium_term", "long_term"].includes(String(position.risk_profile)) ||
		String(position.opened_strategy || "").startsWith("multi_quant:")
	)
		return;
	// Older schemas cannot contain this snapshot. Protection reads must not run migrations.
	if (!(await db.execute("PRAGMA table_info(position_cycle_candidates)")).rows.some(row => row.name === "execution_context")) return;
	const rows = (
		await db.execute({
			// Keep normal ownership indexed; inspect JSON only for still-owned pending entries.
			sql: `SELECT * FROM position_cycle_candidates WHERE linked_position_uid=?
    UNION ALL SELECT * FROM position_cycle_candidates
    WHERE status IN ('created','promoted_to_llm') AND claim_token IS NOT NULL AND linked_position_uid IS NOT ?
      AND json_extract(CASE WHEN json_valid(execution_context) THEN execution_context ELSE '{}' END,'$.positionUid')=?`,
			args: [String(position.position_uid), String(position.position_uid), String(position.position_uid)],
		})
	).rows;
	if (!rows.length) return;
	if (rows.length !== 1) throw new Error("候选冻结退出风险存在多个入场归属");
	const candidate = rows[0];
	const context = candidate.execution_context
		? JSON.parse(String(candidate.execution_context))
		: undefined;
	const plan = context?.openPlan;
	if (!plan || (plan.version === 1 && plan.exitRisk === undefined)) return;
	// A close may commit after the caller read its position snapshot. Retain the original risk;
	// this read authorizes no order and must not misclassify that completed close as corruption.
	if (candidate.status === "opened" || candidate.status === "closed_feedback")
		assertPositionCycleOwner(candidate, position, true);
	else {
		const environment = JSON.parse(String(candidate.execution_environment));
		const activeEnvironment = assertQuantEnvironment(environment.network, environment.id);
		if (
			!["created", "promoted_to_llm"].includes(String(candidate.status)) ||
			!candidate.claim_token ||
			candidate.symbol !== position.symbol ||
			candidate.side !== position.side ||
			candidate.target_profile !== position.risk_profile ||
			environment.exchange !== position.exchange ||
			environment.account !== activeEnvironment.account || environment.exchange !== activeEnvironment.exchange ||
			(candidate.linked_position_uid &&
				candidate.linked_position_uid !== position.position_uid) ||
			context?.phase !== "filled" ||
			context.positionUid !== position.position_uid ||
			String(context.orderId) !== String(position.entry_order_id)
		)
			throw new Error("待补链候选冻结退出风险与成交仓位不一致");
	}
	if (
		![1, 2].includes(plan.version) ||
		context.phase !== "filled" ||
		context.positionUid !== position.position_uid ||
		String(context.orderId) !== String(position.entry_order_id) ||
		plan.riskProfile !== position.risk_profile
	)
		throw new Error("候选冻结退出风险与原始入场归属不一致");
	return validateCycleExitRisk(plan.exitRisk, String(position.risk_profile));
}
