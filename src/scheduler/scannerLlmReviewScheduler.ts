import { registerAdvancedReload } from "../utils/advancedSettingsRuntime";
import {
	type ScannerLlmReviewRunResult,
	runScannerLlmReview,
} from "../scanner/utils/llmReviewSuggestions";
import { isTradingLoopsEnabled } from "../system/tradingLoopsSwitch";
import { createLogger } from "../utils/loggerUtils";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";

const logger = createLogger({
	name: "scanner-llm-review-scheduler",
	level: "info",
});

export interface ScannerLlmReviewSchedulerConfig {
	enabled: boolean;
	intervalMinutes: number;
	windowHours: number;
	limit: number;
	useLlm: boolean;
}

export interface ScannerLlmReviewScheduleState {
	now: number;
	lastRunAt: number;
	running: boolean;
}

export interface ScannerLlmReviewScheduleDecision {
	shouldRun: boolean;
	reasonCode: "ready" | "disabled" | "already_running" | "cooldown";
	reason: string;
	nextRunAt?: number;
}

type LastResult = {
	status: "success" | "skipped" | "failed";
	reasonCode?: string;
	message?: string;
	review?: ScannerLlmReviewRunResult;
	createdAt: string;
} | null;

let timer: NodeJS.Timeout | null = null;
let running = false;
let generation = 0;
let scheduledIntervalMs: number | null = null;
let lastRunAt = 0;
let lastManualRunAt = 0;
let lastResult: LastResult = null;

const MANUAL_COOLDOWN_MS = 5 * 60_000;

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

export function normalizeScannerLlmReviewSchedulerConfig(
	input: Record<string, unknown>,
): ScannerLlmReviewSchedulerConfig {
	return {
		enabled: parseBoolean(input.enabled, false),
		intervalMinutes: clampInteger(
			input.intervalMinutes,
			24 * 60,
			60,
			7 * 24 * 60,
		),
		windowHours: clampInteger(input.windowHours, 24, 1, 168),
		limit: clampInteger(input.limit, 100, 10, 500),
		useLlm: parseBoolean(input.useLlm, true),
	};
}

export function resolveScannerLlmReviewScheduleDecision(
	config: ScannerLlmReviewSchedulerConfig,
	state: ScannerLlmReviewScheduleState,
): ScannerLlmReviewScheduleDecision {
	if (!config.enabled) {
		return {
			shouldRun: false,
			reasonCode: "disabled",
			reason: "Scanner LLM 后验复盘调度未启用",
		};
	}
	if (state.running) {
		return {
			shouldRun: false,
			reasonCode: "already_running",
			reason: "Scanner LLM 后验复盘正在运行，跳过并发触发",
		};
	}
	const intervalMs = Math.max(60, config.intervalMinutes) * 60_000;
	if (state.lastRunAt > 0 && state.now - state.lastRunAt < intervalMs) {
		return {
			shouldRun: false,
			reasonCode: "cooldown",
			reason: "Scanner LLM 后验复盘未到调度间隔",
			nextRunAt: state.lastRunAt + intervalMs,
		};
	}
	return {
		shouldRun: true,
		reasonCode: "ready",
		reason: "Scanner LLM 后验复盘已到调度时间",
	};
}

export async function loadScannerLlmReviewSchedulerConfig(): Promise<ScannerLlmReviewSchedulerConfig> {
	const enabled = await getRuntimeString(
		"SCANNER_LLM_REVIEW_SCHEDULE_ENABLED",
		process.env.SCANNER_LLM_REVIEW_SCHEDULE_ENABLED || "false",
	);
	const useLlm = await getRuntimeString(
		"SCANNER_LLM_REVIEW_USE_LLM",
		process.env.SCANNER_LLM_REVIEW_USE_LLM || "true",
	);
	return normalizeScannerLlmReviewSchedulerConfig({
		enabled,
		useLlm,
		intervalMinutes: await getRuntimeNumber(
			"SCANNER_LLM_REVIEW_INTERVAL_MINUTES",
			Number.parseInt(
				process.env.SCANNER_LLM_REVIEW_INTERVAL_MINUTES || "1440",
				10,
			) || 1440,
		),
		windowHours: await getRuntimeNumber(
			"SCANNER_LLM_REVIEW_WINDOW_HOURS",
			Number.parseInt(
				process.env.SCANNER_LLM_REVIEW_WINDOW_HOURS || "24",
				10,
			) || 24,
		),
		limit: await getRuntimeNumber(
			"SCANNER_LLM_REVIEW_LIMIT",
			Number.parseInt(process.env.SCANNER_LLM_REVIEW_LIMIT || "100", 10) || 100,
		),
	});
}

async function runScheduledOnce(reason: string): Promise<LastResult> {
	const currentGeneration = generation;
	if (!(await isTradingLoopsEnabled())) {
		lastResult = {
			status: "skipped",
			reasonCode: "trading_loops_disabled",
			message: "自动交易总开关关闭，跳过 Scanner LLM 定时后验复盘",
			createdAt: new Date().toISOString(),
		};
		return lastResult;
	}
	const config = await loadScannerLlmReviewSchedulerConfig();
	if (currentGeneration !== generation || !timer) return lastResult;
	const decision = resolveScannerLlmReviewScheduleDecision(config, {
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
		const review = await runScannerLlmReview({
			windowHours: config.windowHours,
			limit: config.limit,
			useLlm: config.useLlm,
		});
		lastResult = {
			status: review.status,
			reasonCode:
				review.status === "success" ? "review_created" : "review_failed",
			message: review.message || `Scanner LLM 后验复盘完成：${reason}`,
			review,
			createdAt: new Date().toISOString(),
		};
		if (review.status === "success") {
			logger.info(
				`Scanner LLM 后验复盘完成，新增建议 ${review.saved.length} 条`,
			);
		} else {
			logger.warn(`Scanner LLM 后验复盘失败: ${review.message || "unknown"}`);
		}
		return lastResult;
	} catch (error) {
		lastResult = {
			status: "failed",
			reasonCode: "review_failed",
			message: error instanceof Error ? error.message : String(error),
			createdAt: new Date().toISOString(),
		};
		logger.warn(`Scanner LLM 后验复盘调度失败: ${lastResult.message}`);
		return lastResult;
	} finally {
		running = false;
	}
}

function scheduleReview(intervalMinutes: number) {
  scheduledIntervalMs = Math.max(60, intervalMinutes) * 60_000;
  timer = setInterval(() => { void runScheduledOnce("scheduled").catch(error => logger.warn({error}, "复盘调度失败")); }, scheduledIntervalMs);
}
export async function startScannerLlmReviewScheduler(): Promise<void> {
  stopScannerLlmReviewScheduler();
  const currentGeneration = generation;
  const config = await loadScannerLlmReviewSchedulerConfig();
  if (!config.enabled || !(await isTradingLoopsEnabled()) || currentGeneration !== generation) return;
  scheduleReview(config.intervalMinutes);
}
export function stopScannerLlmReviewScheduler(): void {
  generation++;
  if (timer) clearInterval(timer);
  timer = null;
  scheduledIntervalMs = null;
}
registerAdvancedReload("scanner-review", async updates => {
  if (!Object.keys(updates).some(key => key.startsWith("SCANNER_LLM_REVIEW_"))) return () => {};
  const currentGeneration = generation;
  const wasScheduled = Boolean(timer);
  const explicitlyEnabling = updates.SCANNER_LLM_REVIEW_SCHEDULE_ENABLED === "true" && process.env.SCANNER_LLM_REVIEW_SCHEDULE_ENABLED !== "true";
  const globallyEnabled = await isTradingLoopsEnabled();
  return () => {
    if (currentGeneration !== generation) return; // An operator stopped the scheduler while preparing.
    stopScannerLlmReviewScheduler();
    if (globallyEnabled && process.env.SCANNER_LLM_REVIEW_SCHEDULE_ENABLED === "true" && (wasScheduled || explicitlyEnabling)) {
      scheduleReview(Number(process.env.SCANNER_LLM_REVIEW_INTERVAL_MINUTES || 1440));
    }
  };
});

export async function restartScannerLlmReviewScheduler(): Promise<void> {
	stopScannerLlmReviewScheduler();
	await startScannerLlmReviewScheduler();
}

export async function runScannerLlmReviewNow(
	options: {
		windowHours?: number;
		limit?: number;
		useLlm?: boolean;
		force?: boolean;
	} = {},
): Promise<LastResult> {
	if (running) {
		return {
			status: "skipped",
			reasonCode: "already_running",
			message: "Scanner LLM 后验复盘正在运行",
			createdAt: new Date().toISOString(),
		};
	}
	const now = Date.now();
	if (
		!options.force &&
		lastManualRunAt > 0 &&
		now - lastManualRunAt < MANUAL_COOLDOWN_MS
	) {
		return {
			status: "skipped",
			reasonCode: "manual_cooldown",
			message: "手动复盘触发过于频繁，请 5 分钟后再试",
			createdAt: new Date().toISOString(),
		};
	}
	running = true;
	lastManualRunAt = now;
	try {
		const config = await loadScannerLlmReviewSchedulerConfig();
		const review = await runScannerLlmReview({
			windowHours: options.windowHours ?? config.windowHours,
			limit: options.limit ?? config.limit,
			useLlm: options.useLlm ?? config.useLlm,
		});
		lastResult = {
			status: review.status,
			reasonCode:
				review.status === "success"
					? "manual_review_created"
					: "manual_review_failed",
			message: review.message,
			review,
			createdAt: new Date().toISOString(),
		};
		return lastResult;
	} finally {
		running = false;
	}
}

export function getScannerLlmReviewSchedulerStatus() {
	return {
		scheduled: Boolean(timer),
		intervalMs: scheduledIntervalMs,
		running,
		lastRunAt: lastRunAt > 0 ? new Date(lastRunAt).toISOString() : null,
		lastManualRunAt:
			lastManualRunAt > 0 ? new Date(lastManualRunAt).toISOString() : null,
		lastResult,
	};
}
