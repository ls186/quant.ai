import {
	type ScalpQuantAutoModeRunResult,
	runScalpQuantAutoModeController,
} from "../scanner/scalpQuantAutoModeController";
import {
	type ScalpQuantOptimizationRecord,
	createScalpQuantOptimizationProposal,
} from "../scanner/scalpQuantOptimization";
import { isTradingLoopsEnabled } from "../system/tradingLoopsSwitch";
import { createLogger } from "../utils/loggerUtils";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";

const logger = createLogger({
	name: "scalp-quant-optimization-scheduler",
	level: "info",
});

export interface ScalpQuantOptimizationSchedulerConfig {
	enabled: boolean;
	reviewEnabled: boolean;
	autoDirectEnabled: boolean;
	intervalMinutes: number;
	windowMinutes: number;
	limit: number;
	useLlm: boolean;
}

export interface ScalpQuantOptimizationScheduleState {
	now: number;
	lastRunAt: number;
	running: boolean;
}

export interface ScalpQuantOptimizationScheduleDecision {
	shouldRun: boolean;
	reasonCode: "ready" | "disabled" | "already_running" | "cooldown";
	reason: string;
	nextRunAt?: number;
}

let timer: NodeJS.Timeout | null = null;
let running = false;
let starting = false;
let lastRunAt = 0;
let lastResult: {
	status: "success" | "skipped" | "failed";
	reasonCode?: string;
	message?: string;
	proposal?: ScalpQuantOptimizationRecord;
	autoMode?: ScalpQuantAutoModeRunResult;
	createdAt: string;
} | null = null;

function parseBoolean(value: unknown, fallback: boolean): boolean {
	if (value === undefined || value === null || value === "") return fallback;
	const normalized = String(value).trim().toLowerCase();
	if (["false", "0", "off", "no"].includes(normalized)) return false;
	if (["true", "1", "on", "yes"].includes(normalized)) return true;
	return fallback;
}

function clampInteger(
	value: unknown,
	fallback: number,
	min: number,
	max: number,
) {
	const parsed = Math.floor(Number(value));
	if (!Number.isFinite(parsed)) return fallback;
	return Math.max(min, Math.min(max, parsed));
}

export function normalizeScalpQuantOptimizationSchedulerConfig(
	input: Record<string, unknown>,
): ScalpQuantOptimizationSchedulerConfig {
	const reviewEnabled = parseBoolean(
		input.enabled ?? input.reviewEnabled,
		false,
	);
	const autoDirectEnabled = parseBoolean(input.autoDirectEnabled, false);
	return {
		enabled: reviewEnabled || autoDirectEnabled,
		reviewEnabled,
		autoDirectEnabled,
		intervalMinutes: clampInteger(input.intervalMinutes, 240, 30, 24 * 60),
		windowMinutes: clampInteger(input.windowMinutes, 240, 30, 24 * 60),
		limit: clampInteger(input.limit, 120, 20, 500),
		useLlm: parseBoolean(input.useLlm, true),
	};
}

export function resolveScalpQuantOptimizationScheduleDecision(
	config: ScalpQuantOptimizationSchedulerConfig,
	state: ScalpQuantOptimizationScheduleState,
): ScalpQuantOptimizationScheduleDecision {
	if (!config.enabled) {
		return {
			shouldRun: false,
			reasonCode: "disabled",
			reason: "短线量化自动优化调度未启用",
		};
	}
	if (state.running) {
		return {
			shouldRun: false,
			reasonCode: "already_running",
			reason: "短线量化优化提案生成中，跳过并发触发",
		};
	}
	const intervalMs = Math.max(30, config.intervalMinutes) * 60_000;
	if (state.lastRunAt > 0 && state.now - state.lastRunAt < intervalMs) {
		return {
			shouldRun: false,
			reasonCode: "cooldown",
			reason: "短线量化自动优化未到调度间隔",
			nextRunAt: state.lastRunAt + intervalMs,
		};
	}
	return {
		shouldRun: true,
		reasonCode: "ready",
		reason: "短线量化自动优化已到调度时间",
	};
}

export async function loadScalpQuantOptimizationSchedulerConfig(): Promise<ScalpQuantOptimizationSchedulerConfig> {
	const enabled = await getRuntimeString(
		"SCANNER_SCALP_OPTIMIZATION_REVIEW_ENABLED",
		process.env.SCANNER_SCALP_OPTIMIZATION_REVIEW_ENABLED || "false",
	);
	const useLlm = await getRuntimeString(
		"SCANNER_SCALP_OPTIMIZATION_USE_LLM",
		process.env.SCANNER_SCALP_OPTIMIZATION_USE_LLM || "true",
	);
	const autoDirectEnabled = await getRuntimeString(
		"SCANNER_SCALP_AUTO_DIRECT_ENABLED",
		process.env.SCANNER_SCALP_AUTO_DIRECT_ENABLED || "false",
	);
	return normalizeScalpQuantOptimizationSchedulerConfig({
		enabled,
		autoDirectEnabled,
		useLlm,
		intervalMinutes: await getRuntimeNumber(
			"SCANNER_SCALP_OPTIMIZATION_INTERVAL_MINUTES",
			Number.parseInt(
				process.env.SCANNER_SCALP_OPTIMIZATION_INTERVAL_MINUTES || "240",
				10,
			) || 240,
		),
		windowMinutes: await getRuntimeNumber(
			"SCANNER_SCALP_OPTIMIZATION_WINDOW_MINUTES",
			Number.parseInt(
				process.env.SCANNER_SCALP_OPTIMIZATION_WINDOW_MINUTES || "240",
				10,
			) || 240,
		),
		limit: await getRuntimeNumber(
			"SCANNER_SCALP_OPTIMIZATION_REVIEW_LIMIT",
			Number.parseInt(
				process.env.SCANNER_SCALP_OPTIMIZATION_REVIEW_LIMIT || "120",
				10,
			) || 120,
		),
	});
}

async function runOnce(reason: string): Promise<typeof lastResult> {
	if (!(await isTradingLoopsEnabled())) {
		lastResult = {
			status: "skipped",
			reasonCode: "trading_loops_disabled",
			message: "自动交易循环总开关已关闭",
			createdAt: new Date().toISOString(),
		};
		return lastResult;
	}
	const config = await loadScalpQuantOptimizationSchedulerConfig();
	const decision = resolveScalpQuantOptimizationScheduleDecision(config, {
		now: Date.now(),
		lastRunAt,
		running,
	});
	if (!decision.shouldRun) {
		lastResult = {
			status: "skipped",
			reasonCode: decision.reasonCode,
			message: decision.reason,
			createdAt: new Date().toISOString(),
		};
		return lastResult;
	}
	running = true;
	lastRunAt = Date.now();
	try {
		let autoMode: ScalpQuantAutoModeRunResult | undefined;
		if (config.autoDirectEnabled) {
			autoMode = await runScalpQuantAutoModeController({
				reason,
				useLlm: config.useLlm,
			});
			if (
				autoMode.decision.action === "switch_to_direct" ||
				autoMode.decision.action === "switch_to_paper" ||
				autoMode.decision.action === "review_unfavorable"
			) {
				lastResult = {
					status: autoMode.error ? "failed" : "success",
					reasonCode: autoMode.decision.reasonCode,
					message: autoMode.error || autoMode.decision.reason,
					proposal: autoMode.appliedProposal || autoMode.proposal,
					autoMode,
					createdAt: new Date().toISOString(),
				};
				return lastResult;
			}
		}
		if (!config.reviewEnabled) {
			lastResult = {
				status: "skipped",
				reasonCode: autoMode?.decision.reasonCode || "review_disabled",
				message: autoMode?.decision.reason || "短线量化自动复核未启用",
				autoMode,
				createdAt: new Date().toISOString(),
			};
			return lastResult;
		}
		const proposal = await createScalpQuantOptimizationProposal({
			limit: config.limit,
			sinceMinutes: config.windowMinutes,
			useLlm: config.useLlm,
		});
		lastResult = {
			status: "success",
			reasonCode: "proposal_created",
			message: `短线量化自动优化已生成待审批提案：${reason}`,
			proposal,
			autoMode,
			createdAt: new Date().toISOString(),
		};
		logger.info(`短线量化自动优化已生成待审批提案: ${proposal.id}`);
		return lastResult;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		lastResult = {
			status: "failed",
			reasonCode: "proposal_failed",
			message,
			createdAt: new Date().toISOString(),
		};
		logger.warn(`短线量化自动优化提案生成失败: ${lastResult.message}`);
		return lastResult;
	} finally {
		running = false;
	}
}

export async function startScalpQuantOptimizationScheduler(): Promise<void> {
	if (starting) return;
	starting = true;
	try {
		stopScalpQuantOptimizationScheduler();
		const config = await loadScalpQuantOptimizationSchedulerConfig();
		if (!config.enabled) {
			logger.info("短线量化自动优化调度器未启用");
			return;
		}
		if (!(await isTradingLoopsEnabled())) {
			logger.info("自动交易循环总开关已关闭，不启动短线量化自动优化调度器");
			return;
		}
		const intervalMs = Math.max(30, config.intervalMinutes) * 60_000;
		timer = setInterval(() => {
			void runOnce("scheduled");
		}, intervalMs);
		logger.info(
			`短线量化自动优化调度器已启动，间隔 ${config.intervalMinutes} 分钟`,
		);
	} finally {
		starting = false;
	}
}

export function stopScalpQuantOptimizationScheduler(): void {
	if (!timer) return;
	clearInterval(timer);
	timer = null;
	logger.info("短线量化自动优化调度器已停止");
}

export async function restartScalpQuantOptimizationScheduler(): Promise<void> {
	stopScalpQuantOptimizationScheduler();
	await startScalpQuantOptimizationScheduler();
}

export async function runScalpQuantOptimizationReviewNow() {
	const previousLastRunAt = lastRunAt;
	lastRunAt = 0;
	try {
		return await runOnce("manual");
	} finally {
		if (lastResult?.status !== "success") lastRunAt = previousLastRunAt;
	}
}

export function getScalpQuantOptimizationSchedulerStatus() {
	return {
		scheduled: Boolean(timer),
		running,
		lastRunAt: lastRunAt > 0 ? new Date(lastRunAt).toISOString() : null,
		lastResult,
	};
}
