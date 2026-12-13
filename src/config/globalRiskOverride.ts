/**
 * 全局风险参数覆盖（优先级最高）
 *
 * 用途：
 * 1. 为所有策略（包括绕过LLM的直接开仓）提供统一的止盈止损参数
 * 2. 可通过运行时配置动态调整，无需修改策略代码
 * 3. 优先级：全局覆盖 > 策略配置 > 默认值
 */

import { createLogger } from "../utils/loggerUtils";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";

const logger = createLogger({ name: "global-risk-override", level: "info" });
let lastLoggedOverrideSignature: string | null = null;

export const GLOBAL_RISK_GROUP_FALLBACKS = {
  stopLoss: { low: -2, mid: -1.5, high: -1.2 },
  trailingStop: { level1: { trigger: 8, stopAt: 4 }, level2: { trigger: 15, stopAt: 8 }, level3: { trigger: 25, stopAt: 15 } },
  partialTakeProfit: { stage1: { trigger: 10, closePercent: 40 }, stage2: { trigger: 18, closePercent: 80 }, stage3: { trigger: 28, closePercent: 100 } },
};

export interface GlobalRiskOverride {
	// 止损参数（百分比）
	stopLoss?: {
		low: number; // 低杠杆止损
		mid: number; // 中杠杆止损
		high: number; // 高杠杆止损
	};

	// 移动止盈参数
	trailingStop?: {
		level1: { trigger: number; stopAt: number };
		level2: { trigger: number; stopAt: number };
		level3: { trigger: number; stopAt: number };
	};

	// 分批止盈参数
	partialTakeProfit?: {
		stage1: { trigger: number; closePercent: number };
		stage2: { trigger: number; closePercent: number };
		stage3: { trigger: number; closePercent: number };
	};
}

/**
 * 从运行时配置读取全局止盈止损覆盖
 * 如果未配置则返回null，使用策略自身配置
 */
export async function getGlobalRiskOverride(): Promise<GlobalRiskOverride | null> {
	try {
		// 检查是否启用全局覆盖
		const enabled = await getRuntimeString(
			"GLOBAL_RISK_OVERRIDE_ENABLED",
			process.env.GLOBAL_RISK_OVERRIDE_ENABLED || "false",
		);
		if (enabled !== "true") {
			return null;
		}

		const override: GlobalRiskOverride = {};

		// 读取止损配置
		const stopLossLow = await getRuntimeNumber(
			"GLOBAL_STOP_LOSS_LOW",
			Number.parseFloat(process.env.GLOBAL_STOP_LOSS_LOW || "0"),
		);
		const stopLossMid = await getRuntimeNumber(
			"GLOBAL_STOP_LOSS_MID",
			Number.parseFloat(process.env.GLOBAL_STOP_LOSS_MID || "0"),
		);
		const stopLossHigh = await getRuntimeNumber(
			"GLOBAL_STOP_LOSS_HIGH",
			Number.parseFloat(process.env.GLOBAL_STOP_LOSS_HIGH || "0"),
		);

		if (stopLossLow !== 0 || stopLossMid !== 0 || stopLossHigh !== 0) {
			override.stopLoss = {
				low: stopLossLow || GLOBAL_RISK_GROUP_FALLBACKS.stopLoss.low,
				mid: stopLossMid || GLOBAL_RISK_GROUP_FALLBACKS.stopLoss.mid,
				high: stopLossHigh || GLOBAL_RISK_GROUP_FALLBACKS.stopLoss.high,
			};
		}

		// 读取移动止盈配置
		const ts1Trigger = await getRuntimeNumber(
			"GLOBAL_TRAILING_STOP_L1_TRIGGER",
			Number.parseFloat(process.env.GLOBAL_TRAILING_STOP_L1_TRIGGER || "0"),
		);
		const ts1StopAt = await getRuntimeNumber(
			"GLOBAL_TRAILING_STOP_L1_STOP_AT",
			Number.parseFloat(process.env.GLOBAL_TRAILING_STOP_L1_STOP_AT || "0"),
		);
		const ts2Trigger = await getRuntimeNumber(
			"GLOBAL_TRAILING_STOP_L2_TRIGGER",
			Number.parseFloat(process.env.GLOBAL_TRAILING_STOP_L2_TRIGGER || "0"),
		);
		const ts2StopAt = await getRuntimeNumber(
			"GLOBAL_TRAILING_STOP_L2_STOP_AT",
			Number.parseFloat(process.env.GLOBAL_TRAILING_STOP_L2_STOP_AT || "0"),
		);
		const ts3Trigger = await getRuntimeNumber(
			"GLOBAL_TRAILING_STOP_L3_TRIGGER",
			Number.parseFloat(process.env.GLOBAL_TRAILING_STOP_L3_TRIGGER || "0"),
		);
		const ts3StopAt = await getRuntimeNumber(
			"GLOBAL_TRAILING_STOP_L3_STOP_AT",
			Number.parseFloat(process.env.GLOBAL_TRAILING_STOP_L3_STOP_AT || "0"),
		);

		if (ts1Trigger !== 0 || ts2Trigger !== 0 || ts3Trigger !== 0) {
			override.trailingStop = {
				level1: { trigger: ts1Trigger || GLOBAL_RISK_GROUP_FALLBACKS.trailingStop.level1.trigger, stopAt: ts1StopAt || GLOBAL_RISK_GROUP_FALLBACKS.trailingStop.level1.stopAt },
				level2: { trigger: ts2Trigger || GLOBAL_RISK_GROUP_FALLBACKS.trailingStop.level2.trigger, stopAt: ts2StopAt || GLOBAL_RISK_GROUP_FALLBACKS.trailingStop.level2.stopAt },
				level3: { trigger: ts3Trigger || GLOBAL_RISK_GROUP_FALLBACKS.trailingStop.level3.trigger, stopAt: ts3StopAt || GLOBAL_RISK_GROUP_FALLBACKS.trailingStop.level3.stopAt },
			};
		}

		// 读取分批止盈配置
		const pp1Trigger = await getRuntimeNumber(
			"GLOBAL_PARTIAL_PROFIT_S1_TRIGGER",
			Number.parseFloat(process.env.GLOBAL_PARTIAL_PROFIT_S1_TRIGGER || "0"),
		);
		const pp1Close = await getRuntimeNumber(
			"GLOBAL_PARTIAL_PROFIT_S1_CLOSE_PCT",
			Number.parseFloat(process.env.GLOBAL_PARTIAL_PROFIT_S1_CLOSE_PCT || "0"),
		);
		const pp2Trigger = await getRuntimeNumber(
			"GLOBAL_PARTIAL_PROFIT_S2_TRIGGER",
			Number.parseFloat(process.env.GLOBAL_PARTIAL_PROFIT_S2_TRIGGER || "0"),
		);
		const pp2Close = await getRuntimeNumber(
			"GLOBAL_PARTIAL_PROFIT_S2_CLOSE_PCT",
			Number.parseFloat(process.env.GLOBAL_PARTIAL_PROFIT_S2_CLOSE_PCT || "0"),
		);
		const pp3Trigger = await getRuntimeNumber(
			"GLOBAL_PARTIAL_PROFIT_S3_TRIGGER",
			Number.parseFloat(process.env.GLOBAL_PARTIAL_PROFIT_S3_TRIGGER || "0"),
		);
		const pp3Close = await getRuntimeNumber(
			"GLOBAL_PARTIAL_PROFIT_S3_CLOSE_PCT",
			Number.parseFloat(process.env.GLOBAL_PARTIAL_PROFIT_S3_CLOSE_PCT || "0"),
		);

		if (pp1Trigger !== 0 || pp2Trigger !== 0 || pp3Trigger !== 0) {
			override.partialTakeProfit = {
				stage1: { trigger: pp1Trigger || GLOBAL_RISK_GROUP_FALLBACKS.partialTakeProfit.stage1.trigger, closePercent: pp1Close || GLOBAL_RISK_GROUP_FALLBACKS.partialTakeProfit.stage1.closePercent },
				stage2: { trigger: pp2Trigger || GLOBAL_RISK_GROUP_FALLBACKS.partialTakeProfit.stage2.trigger, closePercent: pp2Close || GLOBAL_RISK_GROUP_FALLBACKS.partialTakeProfit.stage2.closePercent },
				stage3: { trigger: pp3Trigger || GLOBAL_RISK_GROUP_FALLBACKS.partialTakeProfit.stage3.trigger, closePercent: pp3Close || GLOBAL_RISK_GROUP_FALLBACKS.partialTakeProfit.stage3.closePercent },
			};
		}

		// 如果有任何配置，仅在首次或配置变化时记录日志，避免高频轮询刷屏
		if (Object.keys(override).length > 0) {
			const signature = JSON.stringify(override);
			if (signature !== lastLoggedOverrideSignature) {
				lastLoggedOverrideSignature = signature;
				logger.info("✅ 全局风险参数覆盖已启用");
				if (override.stopLoss) {
					logger.info(
						`   止损: 低${override.stopLoss.low}% 中${override.stopLoss.mid}% 高${override.stopLoss.high}%`,
					);
				}
				if (override.trailingStop) {
					logger.info(
						`   移动止盈: L1(${override.trailingStop.level1.trigger}%→${override.trailingStop.level1.stopAt}%) L2(${override.trailingStop.level2.trigger}%→${override.trailingStop.level2.stopAt}%) L3(${override.trailingStop.level3.trigger}%→${override.trailingStop.level3.stopAt}%)`,
					);
				}
			}
			return override;
		}

		return null;
	} catch (e: unknown) {
		const message = e instanceof Error ? e.message : String(e);
		logger.warn(`读取全局风险覆盖配置失败: ${message}`);
		return null;
	}
}

/**
 * 应用全局覆盖到策略参数
 * @param strategyParams 策略原始参数
 * @returns 应用覆盖后的参数
 */
export async function applyGlobalRiskOverride<
	T extends Partial<GlobalRiskOverride>,
>(strategyParams: T): Promise<T> {
	const override = await getGlobalRiskOverride();
	if (!override) {
		return strategyParams;
	}

	const result = { ...strategyParams };

	if (override.stopLoss) {
		result.stopLoss = override.stopLoss;
	}

	if (override.trailingStop) {
		result.trailingStop = override.trailingStop;
	}

	if (override.partialTakeProfit) {
		result.partialTakeProfit = override.partialTakeProfit;
	}

	return result;
}
