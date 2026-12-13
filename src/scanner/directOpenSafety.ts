import type { PositionRiskProfile } from "../utils/positionProfiles";

export interface DirectOpenRegimeGuardInput {
	regime?: string | null;
	blockedRegimes: string[];
	configSource?: "default" | "env" | "runtime" | string;
	riskProfile?: PositionRiskProfile;
}

export interface DirectOpenRegimeGuardResult {
	allowed: boolean;
	reasonCode: "pass" | "scanner_direct_open_regime_blocked";
	regime: string;
	configSource: string;
}

function normalizeRegime(value: unknown): string {
	return String(value || "")
		.trim()
		.toLowerCase();
}

export function evaluateDirectOpenRegimeGuard(
	input: DirectOpenRegimeGuardInput,
): DirectOpenRegimeGuardResult {
	const regime = normalizeRegime(input.regime);
	const blocked = new Set(
		input.blockedRegimes.map(normalizeRegime).filter(Boolean),
	);
	if (input.riskProfile === "scalp") blocked.delete("breakout");
	const allowed = !regime || !blocked.has(regime);
	return {
		allowed,
		reasonCode: allowed ? "pass" : "scanner_direct_open_regime_blocked",
		regime: regime || "unknown",
		configSource: input.configSource || "default",
	};
}

export interface SegmentLossPressureInput {
	netPnls: number[];
	minSamples: number;
	windowSize: number;
	maxConsecutiveLosses: number;
	minProfitFactor: number;
}

export interface SegmentPerformanceSample {
	symbol: string;
	side: string;
	riskProfile: string;
	netPnl: number;
}

export interface SegmentPerformanceKey {
	symbol: string;
	side: string;
	riskProfile: string;
}

function normalizeSegmentSymbol(value: string): string {
	return String(value || "")
		.trim()
		.toUpperCase()
		.replace(/[-_]?USDT$/, "");
}

export function selectSegmentNetPnls(
	samples: SegmentPerformanceSample[],
	key: SegmentPerformanceKey,
): number[] {
	const symbol = normalizeSegmentSymbol(key.symbol);
	const side = String(key.side || "").toLowerCase();
	const riskProfile = String(key.riskProfile || "unknown").toLowerCase();
	return samples
		.filter(
			(sample) =>
				normalizeSegmentSymbol(sample.symbol) === symbol &&
				String(sample.side || "").toLowerCase() === side &&
				String(sample.riskProfile || "unknown").toLowerCase() === riskProfile,
		)
		.map((sample) => Number(sample.netPnl))
		.filter(Number.isFinite);
}

export interface SegmentLossPressureResult {
	blocked: boolean;
	reasonCode: "pass" | "insufficient_sample" | "segment_loss_pressure";
	samples: number;
	netPnl: number;
	profitFactor: number | null;
	consecutiveLosses: number;
	reasons: string[];
}

export function evaluateSegmentLossPressure(
	input: SegmentLossPressureInput,
): SegmentLossPressureResult {
	const windowSize = Math.max(1, Math.floor(input.windowSize));
	const netPnls = input.netPnls
		.map(Number)
		.filter(Number.isFinite)
		.slice(-windowSize);
	let grossProfit = 0;
	let grossLoss = 0;
	for (const pnl of netPnls) {
		if (pnl > 0) grossProfit += pnl;
		else if (pnl < 0) grossLoss += Math.abs(pnl);
	}
	const netPnl = netPnls.reduce((sum, pnl) => sum + pnl, 0);
	const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : null;
	let consecutiveLosses = 0;
	for (let index = netPnls.length - 1; index >= 0; index -= 1) {
		if (netPnls[index] >= 0) break;
		consecutiveLosses += 1;
	}
	if (netPnls.length < Math.max(1, Math.floor(input.minSamples))) {
		return {
			blocked: false,
			reasonCode: "insufficient_sample",
			samples: netPnls.length,
			netPnl,
			profitFactor,
			consecutiveLosses,
			reasons: [],
		};
	}
	const reasons: string[] = [];
	if (consecutiveLosses >= Math.max(1, input.maxConsecutiveLosses)) {
		reasons.push("consecutive_losses");
	}
	if (profitFactor !== null && profitFactor < input.minProfitFactor) {
		reasons.push("profit_factor");
	}
	if (netPnl < 0) reasons.push("negative_net_pnl");
	return {
		blocked: reasons.length > 0,
		reasonCode: reasons.length > 0 ? "segment_loss_pressure" : "pass",
		samples: netPnls.length,
		netPnl,
		profitFactor,
		consecutiveLosses,
		reasons,
	};
}
