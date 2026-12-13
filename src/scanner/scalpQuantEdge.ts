export type ScalpEdgeReasonCode =
	| "complete"
	| "scalp_quant_spread_missing"
	| "scalp_quant_depth_missing"
	| "scalp_quant_edge_input_invalid";

export type ScalpEdgeStrategyFamily =
	| "momentum_breakout"
	| "lob_momentum"
	| "range_reversion"
	| "funding_aware_filter";

export interface ScalpEdgeInput {
	direction: "long" | "short";
	strategyFamily: ScalpEdgeStrategyFamily;
	priceChangePct: {
		oneMinute?: number;
		threeMinute?: number;
		fiveMinute?: number;
		fifteenMinute?: number;
	};
	spreadBps?: number;
	depthNotional10Bps?: number;
	minDepthNotional10Bps: number;
	takerFeeRate: number;
	fundingRate?: number;
	paysFunding: boolean;
}

export interface ScalpEdgeResult {
	complete: boolean;
	reasonCode: ScalpEdgeReasonCode;
	expectedMoveBps: number;
	costBps: number;
	edgeBps: number;
	components: {
		directionalMomentumBps: number;
		captureFactor: number;
		feeBps: number;
		spreadBps: number;
		depthSlippageBps: number;
		fundingBps: number;
	};
}

function incompleteEdge(reasonCode: ScalpEdgeReasonCode): ScalpEdgeResult {
	return {
		complete: false,
		reasonCode,
		expectedMoveBps: 0,
		costBps: 0,
		edgeBps: 0,
		components: {
			directionalMomentumBps: 0,
			captureFactor: 0,
			feeBps: 0,
			spreadBps: 0,
			depthSlippageBps: 0,
			fundingBps: 0,
		},
	};
}

/**
 * 使用15m主结构与1m/3m/5m择时动量估算可捕获空间，并扣除完整往返成本。
 */
export function estimateScalpEdge(input: ScalpEdgeInput): ScalpEdgeResult {
	if (!Number.isFinite(input.spreadBps)) {
		return incompleteEdge("scalp_quant_spread_missing");
	}
	if (!Number.isFinite(input.depthNotional10Bps)) {
		return incompleteEdge("scalp_quant_depth_missing");
	}
	// NaN 比较不会触发 edge < threshold，必须在计算前拒绝异常数据。
	if (
		Number(input.spreadBps) < 0 || Number(input.depthNotional10Bps) <= 0 ||
		!Number.isFinite(input.minDepthNotional10Bps) || input.minDepthNotional10Bps <= 0 ||
		!Number.isFinite(input.takerFeeRate) || input.takerFeeRate < 0 ||
		(input.fundingRate !== undefined && !Number.isFinite(input.fundingRate)) ||
		Object.values(input.priceChangePct).some(value => value !== undefined && !Number.isFinite(value))
	) return incompleteEdge("scalp_quant_edge_input_invalid");

	const directionSign = input.direction === "long" ? 1 : -1;
	// 均值回归使用入场前的反向偏离估算回归空间；动量策略仍只计算同向动量。
	const setupSign =
		input.strategyFamily === "range_reversion" ? -directionSign : directionSign;
	const directionalChangesBps = [
		Number(input.priceChangePct.oneMinute || 0) * setupSign * 100,
		Number(input.priceChangePct.threeMinute || 0) * setupSign * 100,
		Number(input.priceChangePct.fiveMinute || 0) * setupSign * 100,
		Number(input.priceChangePct.fifteenMinute || 0) * setupSign * 100,
	].map((value) => Math.max(0, value));
	const directionalMomentumBps =
		directionalChangesBps[0] * 0.4 +
		directionalChangesBps[1] * 0.25 +
		directionalChangesBps[2] * 0.15 +
		directionalChangesBps[3] * 0.2;
	const captureFactor =
		input.strategyFamily === "momentum_breakout"
			? 0.65
			: input.strategyFamily === "lob_momentum"
				? 0.55
				: 0.45;
	const expectedMoveBps = Math.min(40, directionalMomentumBps * captureFactor);
	const feeBps = Math.max(0, input.takerFeeRate) * 2 * 10_000;
	const spreadBps = Math.max(0, Number(input.spreadBps));
	const depthSlippageBps =
		Number(input.depthNotional10Bps) < input.minDepthNotional10Bps * 2
			? 1.5
			: 0.75;
	const fundingBps = input.paysFunding
		? Math.abs(Number(input.fundingRate || 0)) * 10_000
		: 0;
	const costBps = feeBps + spreadBps + depthSlippageBps + fundingBps;

	return {
		complete: true,
		reasonCode: "complete",
		expectedMoveBps,
		costBps,
		edgeBps: expectedMoveBps - costBps,
		components: {
			directionalMomentumBps,
			captureFactor,
			feeBps,
			spreadBps,
			depthSlippageBps,
			fundingBps,
		},
	};
}
