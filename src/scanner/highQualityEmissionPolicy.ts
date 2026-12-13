import {
	type SignalDirection,
	directionFromFilterMetadata,
	normalizeSignalDirection,
} from "./utils/signalDirection";

const HARD_DIRECTION_FILTERS = new Set([
	"orderbook_imbalance",
	"candle_pattern",
	"divergence",
	"macd_cross",
	"breakout",
	"momentum_surge",
	"bollinger_squeeze_breakout",
	"rsi_extreme",
	"open_interest_anomaly",
	"oi_anomaly",
]);

const ENVIRONMENT_DIRECTION_FILTERS = new Set([
	"ma_alignment",
	"trend_channel",
]);

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function directionForFilter(
	metadata: Record<string, unknown>,
	filterId: string,
): SignalDirection | undefined {
	return directionFromFilterMetadata(filterId, asRecord(metadata[filterId]));
}

export function shouldBypassHighQualityExecutionGate(
	metadata: unknown,
): boolean {
	const meta = asRecord(metadata);
	if (meta.positionCycleCandidateEligible !== true) return false;
	const targetProfile = String(
		meta.positionCycleTargetProfile ||
			asRecord(meta._positionCycle).targetProfile ||
			"",
	);
	return targetProfile === "medium_term" || targetProfile === "long_term";
}

export function shouldPassHighQualityDirectionalConsistency(
	side: unknown,
	metadata: unknown,
): boolean {
	const normalizedSide = normalizeSignalDirection(side);
	if (!normalizedSide) return true;
	const meta = asRecord(metadata);
	let hasHardDirectionSupport = false;

	for (const filterId of HARD_DIRECTION_FILTERS) {
		const direction = directionForFilter(meta, filterId);
		if (!direction) continue;
		if (direction !== normalizedSide) return false;
		hasHardDirectionSupport = true;
	}

	if (hasHardDirectionSupport) return true;

	let hasEnvironmentDirection = false;
	let hasEnvironmentSupport = false;
	for (const filterId of ENVIRONMENT_DIRECTION_FILTERS) {
		const direction = directionForFilter(meta, filterId);
		if (!direction) continue;
		hasEnvironmentDirection = true;
		if (direction === normalizedSide) hasEnvironmentSupport = true;
	}

	// 中文注释：只有环境层给出明确反向且没有任何核心/流动性入场支持时，才在发射前硬拦。
	if (hasEnvironmentDirection && !hasEnvironmentSupport) return false;
	return true;
}
