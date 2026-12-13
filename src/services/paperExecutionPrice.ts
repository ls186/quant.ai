export type PaperExecutionSide = "long" | "short";
export type PaperExecutionAction = "open" | "close";

export interface PaperExecutionFrictionInput {
	rawPrice: number;
	spreadBps?: number;
	slippageBps?: number;
	side: PaperExecutionSide;
	action: PaperExecutionAction;
}

export interface PaperExecutionFrictionResult {
	rawPrice: number;
	executionPrice: number;
	spreadBps: number;
	slippageBps: number;
	marketDataComplete: boolean;
}

function finiteNonNegative(value: unknown): number {
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

export function applyPaperExecutionFriction(
	input: PaperExecutionFrictionInput,
): PaperExecutionFrictionResult {
	const rawPrice = Number(input.rawPrice);
	if (!Number.isFinite(rawPrice) || rawPrice <= 0) {
		throw new Error("Paper 成交原始价格必须为正数");
	}
	const spreadComplete =
		Number.isFinite(Number(input.spreadBps)) && Number(input.spreadBps) >= 0;
	const spreadBps = finiteNonNegative(input.spreadBps);
	const slippageBps = finiteNonNegative(input.slippageBps);
	const isBuy =
		(input.side === "long" && input.action === "open") ||
		(input.side === "short" && input.action === "close");
	const direction = isBuy ? 1 : -1;
	const frictionBps = spreadBps / 2 + slippageBps;
	const executionPrice = Number(
		(rawPrice * (1 + (direction * frictionBps) / 10_000)).toFixed(12),
	);
	return {
		rawPrice,
		executionPrice,
		spreadBps,
		slippageBps,
		marketDataComplete: spreadComplete,
	};
}
