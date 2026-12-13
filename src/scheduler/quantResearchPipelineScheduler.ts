import {
	inspectQuantResearchEligibility,
	normalizePipelineSymbols,
	runQuantResearchPipelineCycle,
	type QuantResearchPipelineConfig,
	type QuantResearchPipelineCycleResult,
} from "../quant/researchPipeline";
import { isTradingLoopsEnabled } from "../system/tradingLoopsSwitch";
import { registerAdvancedReload } from "../utils/advancedSettingsRuntime";
import { createLogger } from "../utils/loggerUtils";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";

const logger = createLogger({
	name: "quant-research-pipeline-scheduler",
	level: "info",
});

type LastPipelineRun = {
	status: "success" | "skipped" | "failed";
	trigger: "scheduled" | "manual" | "reconcile";
	reasonCode?: string;
	message?: string;
	result?: QuantResearchPipelineCycleResult;
	createdAt: string;
} | null;

let timer: NodeJS.Timeout | null = null;
let initialTimer: NodeJS.Timeout | null = null;
let reconcileTimer: NodeJS.Timeout | null = null;
let running = false;
let generation = 0;
let scheduledIntervalMs: number | null = null;
let lastRunAt = 0;
let lastManualRunAt = 0;
let lastResult: LastPipelineRun = null;

const MANUAL_COOLDOWN_MS = 60_000;
const RECONCILE_DELAYS_MS = [45_000, 120_000, 240_000];

function parseBoolean(value: unknown, fallback: boolean): boolean {
	if (value === undefined || value === null || value === "") return fallback;
	const normalized = String(value).trim().toLowerCase();
	if (["false", "0", "off", "no"].includes(normalized)) return false;
	if (["true", "1", "on", "yes"].includes(normalized)) return true;
	return fallback;
}

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
	const parsed = Math.floor(Number(value));
	if (!Number.isFinite(parsed)) return fallback;
	return Math.max(min, Math.min(max, parsed));
}

export function normalizeQuantResearchPipelineConfig(
	input: Record<string, unknown>,
): QuantResearchPipelineConfig {
	return {
		enabled: parseBoolean(input.enabled, false),
		intervalMinutes: clampInteger(input.intervalMinutes, 360, 30, 7 * 24 * 60),
		windowBars: clampInteger(input.windowBars, 2400, 800, 10000),
		maxConcurrentShadows: clampInteger(input.maxConcurrentShadows, 3, 1, 5),
		symbolCooldownMinutes: clampInteger(input.symbolCooldownMinutes, 360, 30, 7 * 24 * 60),
		symbols: normalizePipelineSymbols(input.symbols as string | string[] | undefined),
		autoRegister: parseBoolean(input.autoRegister, true),
		autoStartShadow: parseBoolean(input.autoStartShadow, true),
		autoVerifyShadow: parseBoolean(input.autoVerifyShadow, true),
		maxDataStaleHours: clampInteger(input.maxDataStaleHours, 2, 1, 48),
	};
}

export async function loadQuantResearchPipelineConfig(): Promise<QuantResearchPipelineConfig> {
	const enabled = await getRuntimeString(
		"QUANT_RESEARCH_PIPELINE_ENABLED",
		process.env.QUANT_RESEARCH_PIPELINE_ENABLED || "false",
	);
	const symbols = await getRuntimeString(
		"QUANT_RESEARCH_PIPELINE_SYMBOLS",
		process.env.QUANT_RESEARCH_PIPELINE_SYMBOLS || "",
	);
	const autoRegister = await getRuntimeString(
		"QUANT_RESEARCH_PIPELINE_AUTO_REGISTER",
		process.env.QUANT_RESEARCH_PIPELINE_AUTO_REGISTER || "true",
	);
	const autoStartShadow = await getRuntimeString(
		"QUANT_RESEARCH_PIPELINE_AUTO_START_SHADOW",
		process.env.QUANT_RESEARCH_PIPELINE_AUTO_START_SHADOW || "true",
	);
	const autoVerifyShadow = await getRuntimeString(
		"QUANT_RESEARCH_PIPELINE_AUTO_VERIFY_SHADOW",
		process.env.QUANT_RESEARCH_PIPELINE_AUTO_VERIFY_SHADOW || "true",
	);
	return normalizeQuantResearchPipelineConfig({
		enabled,
		symbols,
		autoRegister,
		autoStartShadow,
		autoVerifyShadow,
		intervalMinutes: await getRuntimeNumber(
			"QUANT_RESEARCH_PIPELINE_INTERVAL_MINUTES",
			Number.parseInt(process.env.QUANT_RESEARCH_PIPELINE_INTERVAL_MINUTES || "360", 10) || 360,
		),
		windowBars: await getRuntimeNumber(
			"QUANT_RESEARCH_PIPELINE_WINDOW_BARS",
			Number.parseInt(process.env.QUANT_RESEARCH_PIPELINE_WINDOW_BARS || "2400", 10) || 2400,
		),
		maxConcurrentShadows: await getRuntimeNumber(
			"QUANT_RESEARCH_PIPELINE_MAX_SHADOWS",
			Number.parseInt(process.env.QUANT_RESEARCH_PIPELINE_MAX_SHADOWS || "3", 10) || 3,
		),
		symbolCooldownMinutes: await getRuntimeNumber(
			"QUANT_RESEARCH_PIPELINE_SYMBOL_COOLDOWN_MINUTES",
			Number.parseInt(process.env.QUANT_RESEARCH_PIPELINE_SYMBOL_COOLDOWN_MINUTES || "360", 10) || 360,
		),
		maxDataStaleHours: await getRuntimeNumber(
			"QUANT_RESEARCH_PIPELINE_MAX_STALE_HOURS",
			Number.parseInt(process.env.QUANT_RESEARCH_PIPELINE_MAX_STALE_HOURS || "2", 10) || 2,
		),
	});
}

function clearReconcileTimer() {
	if (reconcileTimer) {
		clearTimeout(reconcileTimer);
		reconcileTimer = null;
	}
}

function scheduleFollowUpReconcile(attemptIndex: number, expectedGeneration: number) {
	clearReconcileTimer();
	if (attemptIndex >= RECONCILE_DELAYS_MS.length) return;
	const delayMs = RECONCILE_DELAYS_MS[attemptIndex];
	reconcileTimer = setTimeout(() => {
		reconcileTimer = null;
		if (expectedGeneration !== generation) return;
		void runFollowUpReconcile(attemptIndex, expectedGeneration).catch((error) =>
			logger.warn({ error: String(error) }, "量化研究流水线后续收敛检查失败"),
		);
	}, delayMs);
	reconcileTimer.unref?.();
}

async function runFollowUpReconcile(attemptIndex: number, expectedGeneration: number) {
	if (expectedGeneration !== generation) return;
	if (running) {
		scheduleFollowUpReconcile(attemptIndex + 1, expectedGeneration);
		return;
	}
	running = true;
	try {
		const config = await loadQuantResearchPipelineConfig();
		const eligibilityBefore = await inspectQuantResearchEligibility(config);
		if (eligibilityBefore.activeResearchCount > 0) {
			scheduleFollowUpReconcile(attemptIndex + 1, expectedGeneration);
			return;
		}
		const result = await runQuantResearchPipelineCycle(config, { reconcileOnly: true });
		lastResult = {
			status: "success",
			trigger: "reconcile",
			reasonCode: "reconciled",
			message: `收敛完成：注册 ${result.registeredVersions.length} 个版本，启动 ${result.startedShadows.length} 个影子，复核 ${result.verifiedShadows.length} 个影子`,
			result,
			createdAt: new Date().toISOString(),
		};
		if (result.registeredVersions.length || result.startedShadows.length || result.verifiedShadows.length) {
			logger.info(
				{
					registered: result.registeredVersions.length,
					startedShadows: result.startedShadows.length,
					verifiedShadows: result.verifiedShadows.length,
				},
				"量化研究流水线后台收敛完成",
			);
		}
	} finally {
		running = false;
	}
}

async function runScheduledOnce(): Promise<LastPipelineRun> {
	if (running) {
		lastResult = {
			status: "skipped",
			trigger: "scheduled",
			reasonCode: "already_running",
			message: "量化规则自动研究流水线正在执行，跳过并发触发",
			createdAt: new Date().toISOString(),
		};
		return lastResult;
	}
	const currentGeneration = generation;
	running = true;
	try {
		if (!(await isTradingLoopsEnabled())) {
			lastResult = {
				status: "skipped",
				trigger: "scheduled",
				reasonCode: "trading_loops_disabled",
				message: "自动交易总开关关闭，跳过量化规则自动研究流水线",
				createdAt: new Date().toISOString(),
			};
			return lastResult;
		}
		const config = await loadQuantResearchPipelineConfig();
		if (currentGeneration !== generation || !timer) return lastResult;
		if (!config.enabled) {
			lastResult = {
				status: "skipped",
				trigger: "scheduled",
				reasonCode: "disabled",
				message: "量化规则自动研究流水线未启用",
				createdAt: new Date().toISOString(),
			};
			return lastResult;
		}
		const intervalMs = Math.max(30, config.intervalMinutes) * 60_000;
		if (lastRunAt > 0 && Date.now() - lastRunAt < intervalMs * 0.9) {
			return lastResult;
		}
		lastRunAt = Date.now();
		const result = await runQuantResearchPipelineCycle(config);
		lastResult = {
			status: result.errors.length > 0 && !result.queuedResearch && !result.registeredVersions.length && !result.startedShadows.length && !result.verifiedShadows.length ? "failed" : "success",
			trigger: "scheduled",
			reasonCode: result.queuedResearch ? "research_queued" : "cycle_completed",
			message: result.queuedResearch
				? `已为 ${result.queuedResearch.symbol} 发起独立 OOS 研究（${result.queuedResearch.bars} 根 K 线）`
				: `巡检完成：注册 ${result.registeredVersions.length}，启动影子 ${result.startedShadows.length}，复核影子 ${result.verifiedShadows.length}`,
			result,
			createdAt: new Date().toISOString(),
		};
		if (result.queuedResearch) {
			scheduleFollowUpReconcile(0, currentGeneration);
		}
		return lastResult;
	} catch (error) {
		lastResult = {
			status: "failed",
			trigger: "scheduled",
			reasonCode: "cycle_failed",
			message: error instanceof Error ? error.message : String(error),
			createdAt: new Date().toISOString(),
		};
		logger.warn({ error: lastResult.message }, "量化规则自动研究流水线执行失败");
		return lastResult;
	} finally {
		running = false;
	}
}

export async function triggerQuantResearchPipelineRun(options: {
	symbol?: string;
	reconcileOnly?: boolean;
} = {}): Promise<LastPipelineRun> {
	if (running) {
		throw new Error("量化自动研究流水线正在运行，请稍后刷新状态");
	}
	const now = Date.now();
	if (!options.reconcileOnly && lastManualRunAt > 0 && now - lastManualRunAt < MANUAL_COOLDOWN_MS) {
		const waitSec = Math.ceil((MANUAL_COOLDOWN_MS - (now - lastManualRunAt)) / 1000);
		throw new Error(`手动触发冷却中，请 ${waitSec} 秒后重试`);
	}
	const currentGeneration = generation;
	running = true;
	if (!options.reconcileOnly) lastManualRunAt = now;
	try {
		const config = await loadQuantResearchPipelineConfig();
		const result = await runQuantResearchPipelineCycle(config, options);
		lastResult = {
			status: result.errors.length > 0 && !result.queuedResearch && !result.registeredVersions.length && !result.startedShadows.length && !result.verifiedShadows.length ? "failed" : "success",
			trigger: "manual",
			reasonCode: result.queuedResearch ? "research_queued" : "cycle_completed",
			message: result.queuedResearch
				? `已为 ${result.queuedResearch.symbol} 发起独立 OOS 研究（${result.queuedResearch.bars} 根 K 线）`
				: `流水线执行完成：注册 ${result.registeredVersions.length}，启动影子 ${result.startedShadows.length}，复核影子 ${result.verifiedShadows.length}`,
			result,
			createdAt: new Date().toISOString(),
		};
		if (result.queuedResearch) {
			scheduleFollowUpReconcile(0, currentGeneration);
		}
		return lastResult;
	} catch (error) {
		lastResult = {
			status: "failed",
			trigger: "manual",
			reasonCode: "cycle_failed",
			message: error instanceof Error ? error.message : String(error),
			createdAt: new Date().toISOString(),
		};
		throw error;
	} finally {
		running = false;
	}
}

export async function getQuantResearchPipelineStatus() {
	const config = await loadQuantResearchPipelineConfig();
	const eligibility = await inspectQuantResearchEligibility(config);
	return {
		config,
		scheduler: {
			scheduled: Boolean(timer),
			running,
			intervalMs: scheduledIntervalMs,
			lastRunAt: lastRunAt || null,
			nextRunAt: timer && scheduledIntervalMs ? (lastRunAt || Date.now()) + scheduledIntervalMs : null,
		},
		eligibility,
		lastResult,
	};
}

function schedulePipeline(intervalMinutes: number, runInitialCheck = false) {
	scheduledIntervalMs = Math.max(30, intervalMinutes) * 60_000;
	timer = setInterval(() => {
		void runScheduledOnce().catch((error) =>
			logger.warn({ error: String(error) }, "量化规则自动研究流水线定时任务异常"),
		);
	}, scheduledIntervalMs);
	timer.unref?.();
	if (runInitialCheck) {
		const currentGeneration = generation;
		initialTimer = setTimeout(() => {
			initialTimer = null;
			if (currentGeneration !== generation || !timer) return;
			void runScheduledOnce().catch((error) =>
				logger.warn({ error: String(error) }, "量化规则自动研究流水线首次检查异常"),
			);
		}, 15_000);
		initialTimer.unref?.();
	}
}

export async function startQuantResearchPipelineScheduler(): Promise<void> {
	stopQuantResearchPipelineScheduler();
	const currentGeneration = generation;
	const config = await loadQuantResearchPipelineConfig();
	if (!config.enabled || !(await isTradingLoopsEnabled()) || currentGeneration !== generation) return;
	logger.info(
		{
			intervalMinutes: config.intervalMinutes,
			windowBars: config.windowBars,
			maxConcurrentShadows: config.maxConcurrentShadows,
		},
		"启动量化规则自动研究与影子验证流水线",
	);
	schedulePipeline(config.intervalMinutes, true);
}

export function stopQuantResearchPipelineScheduler(): void {
	generation++;
	if (timer) clearInterval(timer);
	timer = null;
	if (initialTimer) clearTimeout(initialTimer);
	initialTimer = null;
	scheduledIntervalMs = null;
	clearReconcileTimer();
}

registerAdvancedReload("quant-research-pipeline", async (updates) => {
	if (!Object.keys(updates).some((key) => key.startsWith("QUANT_RESEARCH_PIPELINE_"))) {
		return () => {};
	}
	const currentGeneration = generation;
	const wasScheduled = Boolean(timer);
	const explicitlyEnabling =
		updates.QUANT_RESEARCH_PIPELINE_ENABLED === "true" &&
		process.env.QUANT_RESEARCH_PIPELINE_ENABLED !== "true";
	const globallyEnabled = await isTradingLoopsEnabled();
	return () => {
		if (currentGeneration !== generation) return;
		stopQuantResearchPipelineScheduler();
		if (
			globallyEnabled &&
			process.env.QUANT_RESEARCH_PIPELINE_ENABLED === "true" &&
			(wasScheduled || explicitlyEnabling)
		) {
			const intervalMinutes =
				Number.parseInt(process.env.QUANT_RESEARCH_PIPELINE_INTERVAL_MINUTES || "360", 10) || 360;
			schedulePipeline(intervalMinutes, explicitlyEnabling);
		}
	};
});
