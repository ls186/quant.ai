import type { Client, Row } from "@libsql/client";
import { assertQuantEnvironment } from "../../quant/environment";
import { persistPositionCycleTransitionPlan, validatePositionCycleTransitionPlan } from "../../utils/positionCycleRelations";
import type { PositionCycleExecutionContext } from "./positionCycleRecovery";

/** Link/recovery transaction must save the original relation before releasing candidate ownership. */
export async function persistCandidateTransition(db: Pick<Client, "execute">, candidate: Row,
	context: PositionCycleExecutionContext | null, positionUid: string): Promise<string | null> {
	const plan = context?.openPlan?.transition;
	if (!plan) return null; // Legacy entries cannot acquire a relation inferred from today's positions.
	validatePositionCycleTransitionPlan(plan, String(candidate.symbol), String(candidate.side), String(candidate.target_profile));
	const environment = JSON.parse(String(candidate.execution_environment));
	assertQuantEnvironment(environment.network, environment.id);
	if (context.phase !== "filled" || context.positionUid !== positionUid || plan.sourceExchange !== environment.exchange ||
		plan.metadata.positionCycleCandidateId !== candidate.id)
		throw new Error("候选冻结周期关系与成交或账户归属冲突");
	return persistPositionCycleTransitionPlan(db, plan, positionUid);
}
