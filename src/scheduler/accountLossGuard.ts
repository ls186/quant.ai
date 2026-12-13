export type AccountLossGuardReasonCode =
	| "account_equity_floor_reached"
	| "account_max_loss_reached"
	| "pass";

export type AccountLossGuardInput = {
	currentEquity: number;
	stopLossEquity: number;
	initialEquity: number | null;
	maxLossUsdt: number;
	liquidationEquity?: number;
};

export type AccountLossGuardResult = {
	triggered: boolean;
	reasonCode: AccountLossGuardReasonCode;
	currentEquity: number;
	stopLossEquity: number;
	baselineEquity: number | null;
	cumulativeLoss: number;
	maxLossUsdt: number;
	maxLossEnabled: boolean;
	remainingLossCapacity: number | null;
};

function validPositive(value: unknown): number | null {
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function evaluateAccountLossGuard(
	input: AccountLossGuardInput,
): AccountLossGuardResult {
	const currentEquity = Number(input.currentEquity);
	const stopLossEquity = Math.max(0, Number(input.stopLossEquity) || 0);
	const baselineEquity = validPositive(input.initialEquity);
	const maxLossUsdt = Math.max(0, Number(input.maxLossUsdt) || 0);
	const maxLossEnabled = maxLossUsdt > 0;
	const cumulativeLoss = baselineEquity
		? Math.max(0, baselineEquity - currentEquity)
		: 0;
	const remainingLossCapacity = maxLossEnabled
		? Math.max(0, maxLossUsdt - cumulativeLoss)
		: null;
	const liquidationEquity = input.liquidationEquity ?? currentEquity;
	const equityFloorReached =
		Number.isFinite(liquidationEquity) && liquidationEquity <= stopLossEquity;
	const maxLossReached =
		maxLossEnabled &&
		baselineEquity !== null &&
		cumulativeLoss >= maxLossUsdt;
	return {
		triggered: equityFloorReached || maxLossReached,
		reasonCode: equityFloorReached
			? "account_equity_floor_reached"
			: maxLossReached
				? "account_max_loss_reached"
				: "pass",
		currentEquity,
		stopLossEquity,
		baselineEquity,
		cumulativeLoss,
		maxLossUsdt,
		maxLossEnabled,
		remainingLossCapacity,
	};
}
