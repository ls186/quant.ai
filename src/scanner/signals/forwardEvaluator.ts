/**
 * 前瞻评估器
 *
 * 说明：这里不是“预测未来价格”，而是把候选信号转换成可审计的概率判断：
 * - 当前市场状态是否支持该方向
 * - 未来一个短窗口内胜率、预期收益、预期回撤是否值得下注
 * - 是否应该等待二次确认，避免评分系统追在行情末端
 */
import type { FilterResult, MarketData, SignalCandidate } from "../types";
import type { ForwardCostCapture } from '../utils/forwardCostModel';
import {
	directionFromFilterMetadata,
	normalizeSignalDirection,
} from "../utils/signalDirection";
import {
	type MarketRegime,
	type RegimeDetection,
	RegimeDetector,
} from "./regimeDetector";

export type { MarketRegime } from "./regimeDetector";

export interface ForwardEvaluationThresholds {
	minWinProbability: number;
	minRiskReward: number;
	maxUncertainty: number;
}

export interface ForwardEvaluation {
  atrReturnMultiple?: number;
  entryCost?: ReturnType<typeof import("../utils/entryCost").entryCost>;
  structureEntry?: ReturnType<typeof import("../utils/structureEntry").structureEntry>["rule"];
  scannerEntry?: import("../utils/scannerEntry").ScannerEntry;
  atrInput?: ReturnType<typeof import('../utils/indicatorComparison').forwardAtrCandidate>['evidence'];
  probabilityEvidence?: { kind: "heuristic"; version: "legacy-forward-v1" | "atr-snr-forward-v2"; calibratedProbability: null };
	simulatedCostModel?: ForwardCostCapture;
	horizonMinutes: number;
	direction?: "long" | "short";
	regime: MarketRegime;
	winProbability: number;
	expectedReturnPct: number;
	expectedDrawdownPct: number;
	riskReward: number;
	uncertainty: number;
	decision: "pass" | "wait" | "block";
	originalDecision?: "pass" | "wait" | "block";
	executionPolicy?: "normal" | "degrade" | "block";
	reasonCodes?: string[];
	riskFamilies?: string[];
	reasons: string[];
	thresholds: ForwardEvaluationThresholds;
	thresholdSources?: Record<keyof ForwardEvaluationThresholds, "regime" | "global">;
	scoreBreakdown?: Record<string, unknown>;
	regimeDetection?: RegimeDetection;
}

export interface ForwardEvaluatorConfig extends ForwardEvaluationThresholds {
	horizonMinutes: number;
	regimeThresholds?: Partial<
		Record<MarketRegime, Partial<ForwardEvaluationThresholds>>
	>;
}

const DEFAULT_CONFIG: ForwardEvaluatorConfig = {
	horizonMinutes: 30,
	minWinProbability: 0.56,
	minRiskReward: 1.15,
	maxUncertainty: 0.72,
};

const clamp = (value: number, min: number, max: number) =>
	Math.max(min, Math.min(max, value));

const finite = (value: unknown, fallback = 0) => {
	const n = Number(value);
	return Number.isFinite(n) ? n : fallback;
};

export class ForwardEvaluator {
	private config: ForwardEvaluatorConfig;
	private regimeDetector: RegimeDetector;

	constructor(config?: Partial<ForwardEvaluatorConfig>) {
		this.config = { ...DEFAULT_CONFIG, ...config };
		this.regimeDetector = new RegimeDetector();
	}

	evaluate(
		candidate: SignalCandidate,
		score: number,
		direction?: "long" | "short",
	): ForwardEvaluation {
		const inferredDirection =
			direction || this.inferDirection(candidate.filterResults);
		const marketData = candidate.marketData || ({} as MarketData);
		const regimeDetection = this.regimeDetector.detect(candidate);
		const regime = regimeDetection.regime;
		const thresholds = this.resolveThresholds(regime);
		const override = this.config.regimeThresholds?.[regime];
		const reasons: string[] = [];
		reasons.push(...regimeDetection.reasons);

		const pc5 = finite(marketData.priceChange5m);
		const pc15 = finite(marketData.priceChange15m);
		const pc1h = finite(marketData.priceChange1h);
		const pc24h = finite(marketData.priceChange24h);
		const currentPrice = finite(marketData.price);
		const atrPct =
			currentPrice > 0
				? (Math.abs(finite(marketData.atr)) / currentPrice) * 100
				: 0;
		const spreadPct = this.getSpreadPct(marketData);
		const volumeRatio = this.getVolumeRatio(marketData);
		const fundingRate = finite(marketData.funding_rate);

		let winProbability = 0.5 + clamp((score - 70) / 100, -0.08, 0.12);
		const directionalMomentum = this.directionalValue(
			inferredDirection,
			pc5,
			pc15,
			pc1h,
		);
		const legacyExpectedReturnPct = Math.max(
			0.12,
			Math.abs(pc15) * 0.18 + Math.abs(pc1h) * 0.08,
		);
		// Use ATR as volatility scale while keeping RR sensitive to score and momentum SNR
		// (momentum / ATR) so low-score, zero-momentum, or noisy high-ATR signals stay gated.
		const scoreReturnTerm = clamp((score - 70) / 100, -0.12, 0.2);
		const momentumSnrTerm =
			atrPct > 0
				? clamp(
						(Math.max(0, directionalMomentum) / Math.max(atrPct, 0.25)) * 0.18,
						0,
						0.36,
					)
				: 0;
		const atrReturnMultiple = 0.72 + scoreReturnTerm + momentumSnrTerm;
		let expectedReturnPct =
			atrPct > 0
				? Math.max(legacyExpectedReturnPct, atrPct * atrReturnMultiple)
				: legacyExpectedReturnPct;
		let expectedDrawdownPct =
			atrPct > 0
				? Math.max(0.15, atrPct * 0.85)
				: Math.max(0.12, Math.abs(pc5) * 0.25 || spreadPct * 100 * 2);
		let uncertainty = 0.34;

		if (!inferredDirection) {
			reasons.push("缺少明确交易方向");
			uncertainty += 0.18;
		}

		if (directionalMomentum > 0) {
			winProbability += clamp(directionalMomentum / 100, 0, 0.08);
			reasons.push("短中周期动量同向");
		} else if (directionalMomentum < 0) {
			winProbability -= clamp(Math.abs(directionalMomentum) / 100, 0, 0.1);
			expectedReturnPct *= 0.75;
			reasons.push("短中周期动量逆向");
		} else {
			uncertainty += 0.08;
			reasons.push("短中周期方向不明确");
		}

		if (regime === "trend_up" && inferredDirection === "long")
			winProbability += 0.05;
		if (regime === "trend_down" && inferredDirection === "short")
			winProbability += 0.05;
		if (regime === "trend_up" && inferredDirection === "short")
			winProbability -= 0.08;
		if (regime === "trend_down" && inferredDirection === "long")
			winProbability -= 0.08;
		const hasSqueezeBreakout = candidate.filterResults.some(
			(r) => r.matched !== false && r.filterId === "bollinger_squeeze_breakout",
		);
		const hasUnconfirmedBreakout =
			candidate.filterResults.some(
				(r) => r.matched !== false && r.filterId === "breakout",
			) && !hasSqueezeBreakout;
		const unconfirmedBreakoutPenalty =
			regime === "breakout" && hasUnconfirmedBreakout;
		if (regime === "breakout") {
			if (unconfirmedBreakoutPenalty) {
				winProbability -= 0.09;
				expectedReturnPct *= 0.82;
				expectedDrawdownPct *= 1.2;
				uncertainty += 0.08;
				reasons.push("单纯区间突破缺少布林挤压收敛确认，存在追高回撤风险");
			} else {
				winProbability += volumeRatio >= 1.5 ? 0.04 : -0.03;
				expectedReturnPct *= volumeRatio >= 1.5 ? 1.15 : 0.85;
			}
		}
		if (regime === "fake_breakout_risk") {
			winProbability -= 0.1;
			uncertainty += 0.16;
			reasons.push("突破缺少量能或方向确认，存在假突破风险");
		}
		if (regime === "high_volatility") {
			expectedDrawdownPct *= 1.45;
			uncertainty += 0.12;
			reasons.push("短期波动过高");
		}
		if (regime === "low_liquidity") {
			winProbability -= 0.12;
			expectedDrawdownPct *= 1.35;
			uncertainty += 0.14;
			reasons.push("流动性或价差质量不足");
		}
		if (regime === "range") {
			expectedReturnPct *= 0.75;
			if (inferredDirection) reasons.push("震荡区间内趋势延续空间有限");
		}

		const oiResult = candidate.filterResults.find(
			(r) => r.filterId === "open_interest_anomaly",
		);
		const oiDirection = this.normalizeDirection(
			String(oiResult?.metadata?.dir || ""),
		);
		if (oiDirection && inferredDirection && oiDirection === inferredDirection) {
			winProbability += 0.04;
			reasons.push("持仓量变化与方向一致");
		} else if (
			oiDirection &&
			inferredDirection &&
			oiDirection !== inferredDirection
		) {
			winProbability -= 0.05;
			uncertainty += 0.05;
			reasons.push("持仓量变化与方向冲突");
		}

		if (Math.abs(fundingRate) > 0.0008) {
			const crowdedLong = inferredDirection === "long" && fundingRate > 0;
			const crowdedShort = inferredDirection === "short" && fundingRate < 0;
			if (crowdedLong || crowdedShort) {
				winProbability -= 0.03;
				uncertainty += 0.04;
				reasons.push("资金费率显示方向拥挤");
			}
		}

		const chaseRisk = this.getChaseRisk(inferredDirection, pc5, pc15, pc1h);
		if (chaseRisk > 0) {
			expectedDrawdownPct *= 1 + chaseRisk;
			winProbability -= 0.04 * chaseRisk;
			uncertainty += 0.06 * chaseRisk;
			reasons.push("入场点偏追价，等待回踩更优");
		}

		let dailyAgainstDirection = false;
		if (pc24h !== 0 && inferredDirection) {
			dailyAgainstDirection =
				(inferredDirection === "long" && pc24h < -4) ||
				(inferredDirection === "short" && pc24h > 4);
			if (dailyAgainstDirection) {
				winProbability -= 0.04;
				uncertainty += 0.04;
				reasons.push("24小时主方向与候选方向相反");
			}
		}

		const availableSignals = this.countAvailableEvidence(
			marketData,
			candidate.filterResults,
		);
		if (availableSignals < 4) {
			uncertainty += (4 - availableSignals) * 0.06;
			reasons.push("前瞻评估可用数据不足");
		}

		winProbability = clamp(winProbability, 0.05, 0.92);
		expectedReturnPct = clamp(expectedReturnPct, 0.05, 8);
		expectedDrawdownPct = clamp(expectedDrawdownPct, 0.05, 8);
		uncertainty = clamp(uncertainty, 0.05, 0.95);
		const riskReward = expectedReturnPct / expectedDrawdownPct;

		let decision: ForwardEvaluation["decision"] = "pass";
		if (
			winProbability < thresholds.minWinProbability ||
			riskReward < thresholds.minRiskReward ||
			uncertainty > thresholds.maxUncertainty ||
			regime === "low_liquidity"
		) {
			decision = "block";
		} else if (
			regime === "fake_breakout_risk" ||
			chaseRisk >= 1 ||
			uncertainty > thresholds.maxUncertainty - 0.08
		) {
			decision = "wait";
		}

		const reasonCodes = this.buildReasonCodes({
			availableSignals,
			chaseRisk,
			dailyAgainstDirection,
			decision,
			directionalMomentum,
			hasDirection: !!inferredDirection,
			regime,
			riskReward,
			unconfirmedBreakout: unconfirmedBreakoutPenalty,
			uncertainty,
			winProbability,
			thresholds,
		});

		return {
			probabilityEvidence: { kind: "heuristic", version: "atr-snr-forward-v2", calibratedProbability: null },
			horizonMinutes: this.config.horizonMinutes,
			direction: inferredDirection,
			regime,
			winProbability: this.round(winProbability),
			atrReturnMultiple,
			expectedReturnPct: this.round(expectedReturnPct),
			expectedDrawdownPct: this.round(expectedDrawdownPct),
			riskReward: this.round(riskReward),
			uncertainty: this.round(uncertainty),
			decision,
			originalDecision: decision,
			executionPolicy: decision === "block" ? "block" : "normal",
			reasonCodes,
			riskFamilies: this.buildRiskFamilies(reasonCodes),
			reasons,
			thresholds,
			thresholdSources: {
				minWinProbability: override?.minWinProbability == null ? "global" : "regime",
				minRiskReward: override?.minRiskReward == null ? "global" : "regime",
				maxUncertainty: override?.maxUncertainty == null ? "global" : "regime",
			},
			regimeDetection,
		};
	}

	private buildReasonCodes(input: {
		availableSignals: number;
		chaseRisk: number;
		dailyAgainstDirection: boolean;
		decision: ForwardEvaluation["decision"];
		directionalMomentum: number;
		hasDirection: boolean;
		regime: MarketRegime;
		riskReward: number;
		unconfirmedBreakout: boolean;
		uncertainty: number;
		winProbability: number;
		thresholds: ForwardEvaluationThresholds;
	}): string[] {
		const codes = new Set<string>();
		if (!input.hasDirection) codes.add("forward_direction_missing");
		if (input.directionalMomentum < 0) codes.add("forward_momentum_against");
		if (input.dailyAgainstDirection) codes.add("forward_daily_direction_against");
		if (input.chaseRisk > 0) codes.add("forward_price_extension");
		if (input.unconfirmedBreakout) codes.add("forward_unconfirmed_breakout");
		if (input.regime === "fake_breakout_risk") codes.add("forward_fake_breakout_risk");
		if (input.regime === "low_liquidity") codes.add("forward_low_liquidity");
		if (input.regime === "high_volatility") codes.add("forward_high_volatility");
		if (input.availableSignals < 4) codes.add("forward_data_insufficient");
		if (input.winProbability < input.thresholds.minWinProbability) codes.add("forward_win_probability_low");
		if (input.riskReward < input.thresholds.minRiskReward) codes.add("forward_risk_reward_low");
		if (input.uncertainty > input.thresholds.maxUncertainty) codes.add("forward_uncertainty_high");
		if (input.decision === "wait") codes.add("forward_wait");
		if (input.decision === "block") codes.add("forward_block");
		return Array.from(codes);
	}

	private buildRiskFamilies(reasonCodes: string[]): string[] {
		const families = new Set<string>();
		for (const code of reasonCodes) {
			if (code.includes("liquidity")) families.add("liquidity");
			if (code.includes("direction") || code.includes("momentum")) families.add("direction_conflict");
			if (code.includes("extension") || code.includes("breakout")) families.add("price_extension");
			if (
				code.includes("uncertainty") ||
				code.includes("win_probability") ||
				code.includes("risk_reward") ||
				code.includes("data")
			) {
				families.add("forward_quality");
			}
		}
		return Array.from(families);
	}

	private inferDirection(
		results: FilterResult[],
	): "long" | "short" | undefined {
		let longScore = 0;
		let shortScore = 0;
		for (const result of results) {
			const direction = directionFromFilterMetadata(
				result.filterId,
				result.metadata,
			);
			if (!direction) continue;
			const power = finite(result.score) * finite(result.filterWeight, 1);
			if (direction === "long") longScore += power;
			if (direction === "short") shortScore += power;
		}
		if (longScore > shortScore) return "long";
		if (shortScore > longScore) return "short";
		return undefined;
	}

	private resolveThresholds(regime: MarketRegime): ForwardEvaluationThresholds {
		const override = this.config.regimeThresholds?.[regime] || {};
		return {
			minWinProbability:
				override.minWinProbability ?? this.config.minWinProbability,
			minRiskReward: override.minRiskReward ?? this.config.minRiskReward,
			maxUncertainty: override.maxUncertainty ?? this.config.maxUncertainty,
		};
	}

	private normalizeDirection(value: string): "long" | "short" | undefined {
		return normalizeSignalDirection(value);
	}

	private directionalValue(
		direction: "long" | "short" | undefined,
		pc5: number,
		pc15: number,
		pc1h: number,
	): number {
		if (!direction) return 0;
		const signed = direction === "long" ? 1 : -1;
		return signed * (pc5 * 0.4 + pc15 * 0.8 + pc1h * 0.45);
	}

	private getSpreadPct(data: MarketData): number {
		const bid = finite(data.bid);
		const ask = finite(data.ask);
		const price = finite(data.price);
		const mid = price > 0 ? price : bid > 0 && ask > 0 ? (bid + ask) / 2 : 0;
		if (bid > 0 && ask > 0 && mid > 0) return Math.max(0, (ask - bid) / mid);
		const spread = finite(data.spread);
		return mid > 0 && spread > 0 ? spread / mid : 0;
	}

	private getVolumeRatio(data: MarketData): number {
		const now = finite(data.volume5m || data.volume15m || data.volume1h);
		const avg = finite(
			data.volumeAvg5m || data.volumeAvg15m || data.volumeAvg1h,
			0,
		);
		if (now > 0 && avg > 0) return now / avg;
		return 1;
	}

	private getChaseRisk(
		direction: "long" | "short" | undefined,
		pc5: number,
		pc15: number,
		pc1h: number,
	): number {
		if (!direction) return 0;
		const signed = direction === "long" ? 1 : -1;
		const sameSideMove = signed * pc5 > 0.8 && signed * pc15 > 1.5;
		const extendedMove = signed * pc1h > 3;
		return (sameSideMove ? 0.8 : 0) + (extendedMove ? 0.7 : 0);
	}

	private countAvailableEvidence(
		data: MarketData,
		results: FilterResult[],
	): number {
		let count = 0;
		if (Number.isFinite(Number(data.priceChange5m))) count++;
		if (Number.isFinite(Number(data.priceChange15m))) count++;
		if (Number.isFinite(Number(data.priceChange1h))) count++;
		if (
			Number.isFinite(Number(data.volume5m || data.volume15m || data.volume1h))
		)
			count++;
		if (Number.isFinite(Number(data.bid)) && Number.isFinite(Number(data.ask)))
			count++;
		if (results.length >= 2) count++;
		return count;
	}

	private round(value: number): number {
		return Math.round(value * 1000) / 1000;
	}
}
