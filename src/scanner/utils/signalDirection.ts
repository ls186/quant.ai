export type SignalDirection = "long" | "short";

/**
 * 中文注释：统一扫描信号方向归一化，避免各模块分别识别 long/short、bullish/bearish、up/down 和中文方向导致错判。
 */
export function normalizeSignalDirection(
	value: unknown,
): SignalDirection | undefined {
	const text = String(value ?? "")
		.trim()
		.toLowerCase();
	if (!text || text === "none" || text === "neutral") return undefined;

	if (
		text === "long" ||
		text === "buy" ||
		text === "bull" ||
		text === "bullish" ||
		text === "up" ||
		text === "rise" ||
		text === "rising" ||
		text.includes("向上") ||
		text.includes("上涨") ||
		text.includes("看涨") ||
		text.includes("上破") ||
		text.includes("金叉") ||
		text === "多" ||
		text === "做多" ||
		text === "多头"
	) {
		return "long";
	}

	if (
		text === "short" ||
		text === "sell" ||
		text === "bear" ||
		text === "bearish" ||
		text === "down" ||
		text === "fall" ||
		text === "falling" ||
		text.includes("向下") ||
		text.includes("下跌") ||
		text.includes("看跌") ||
		text.includes("下破") ||
		text.includes("死叉") ||
		text === "空" ||
		text === "做空" ||
		text === "空头"
	) {
		return "short";
	}

	return undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function firstDirection(...values: unknown[]): SignalDirection | undefined {
	for (const value of values) {
		const direction = normalizeSignalDirection(value);
		if (direction) return direction;
	}
	return undefined;
}

export function directionFromFilterMetadata(
	filterId: unknown,
	metadata: unknown,
): SignalDirection | undefined {
	const id = String(filterId ?? "");
	const meta = asRecord(metadata);

	if (id === "momentum_surge") {
		return firstDirection(meta.actualDirection, meta.direction);
	}

	if (id === "breakout") {
		return firstDirection(meta.direction, meta.directionDisplay);
	}

	if (id === "candle_pattern") {
		return firstDirection(meta.dir, meta.direction);
	}

	if (id === "divergence") {
		return firstDirection(meta.kind, meta.direction);
	}

	if (id === "open_interest_anomaly" || id === "oi_anomaly") {
		return firstDirection(meta.dir, meta.direction);
	}

	return firstDirection(
		meta.direction,
		meta.signalType,
		meta.dir,
		meta.kind,
		meta.actualDirection,
	);
}

export function directionFromSignalMetadata(
	metadata: unknown,
): SignalDirection | undefined {
	const meta = asRecord(metadata);
	const candidates: unknown[] = [
		meta.direction,
		asRecord(meta.orderbook_imbalance).direction,
		asRecord(meta.macd_cross).signalType,
		asRecord(meta.breakout).direction,
		asRecord(meta.breakout).directionDisplay,
		asRecord(meta.candle_pattern).dir,
		asRecord(meta.divergence).kind,
		asRecord(meta.momentum_surge).actualDirection,
		asRecord(meta.rsi_extreme).signalType,
		asRecord(meta.open_interest_anomaly).dir,
		asRecord(meta.oi_anomaly).dir,
		asRecord(meta._forwardEvaluation).direction,
	];

	for (const candidate of candidates) {
		const direction = normalizeSignalDirection(candidate);
		if (direction) return direction;
	}
	return undefined;
}
