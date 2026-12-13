import { createLogger } from "../utils/loggerUtils";
import { invalidateRuntimeConfigCache } from "../utils/runtimeConfig";
import {
	type ScalpQuantExecutionMode,
	type ScannerRuntimeConfig,
	applyScannerConfigToInstance,
	loadScannerConfig,
	normalizeScalpQuantExecutionMode,
	saveScannerConfig,
} from "./config";
import {
	type ScalpQuantOptimizationRecord,
	applyScalpQuantOptimizationProposal,
	createScalpQuantOptimizationProposal,
	scalpOptimizationHoldout,
	SCALP_OPTIMIZATION_HOLDOUT,
} from "./scalpQuantOptimization";
import {
	type ScalpQuantReviewSnapshot,
	buildScalpQuantReviewSnapshot,
} from "./scalpQuantReview";
import { recordAgentDecisionAudit } from "./utils/agentDecisionAudit";
import { loadScalpLiveDailyLossUsdt } from "./scalpQuantLiveRisk";
import { scannerEventBus } from "./utils/eventBus";
import { recordScannerGateEvent } from "./utils/gateEvents";

const logger = createLogger({ name: "scalp-quant-auto-mode", level: "info" });

export interface ScalpQuantAutoModeConfig {
	enabled: boolean;
	allowMainnet: boolean;
	minClosedTrades: number;
	minWinRate: number;
	minNetPnlUsdt: number;
	minProfitFactor: number;
	reviewOnUnfavorable: boolean;
	autoApplyLlmGuardUpdates: boolean;
}

export interface ScalpQuantFamilyAutoStats {
	strategyFamily: string;
	closeTrades: number;
	rawCloseTrades: number;
	excludedSamples: number;
	realizedPnl: number;
	fees: number;
	netPnlAfterFees: number;
	winRate: number;
	profitFactor: number;
	feeCompletenessRate: number;
	marketDataCompletenessRate: number;
	sampleReady: boolean;
	holdoutTrades: number;
	holdoutNetPnlAfterFees: number;
	favorable: boolean;
}

export type ScalpQuantAutoModeAction =
	| "hold"
	| "switch_to_direct"
	| "switch_to_paper"
	| "review_unfavorable";

export interface ScalpQuantAutoModeDecision {
	action: ScalpQuantAutoModeAction;
	reasonCode: string;
	reason: string;
	previousMode: ScalpQuantExecutionMode;
	nextMode: ScalpQuantExecutionMode;
	exchange: string;
	isTestnet: boolean;
	mainnetAllowed: boolean;
	dailyLossTriggered: boolean;
	liveDailyLossUsdt: number;
	needsReview: boolean;
	familyStats: ScalpQuantFamilyAutoStats[];
	overall: {
		closeTrades: number;
		netPnlAfterFees: number;
		winRate: number;
		profitFactor: number;
	};
}

export interface ScalpQuantAutoModeRunResult {
	createdAt: string;
	reason: string;
	decision: ScalpQuantAutoModeDecision;
	proposal?: ScalpQuantOptimizationRecord;
	appliedProposal?: ScalpQuantOptimizationRecord;
	error?: string;
}

interface ResolveDecisionInput {
	currentMode: ScalpQuantExecutionMode | string;
	config: ScalpQuantAutoModeConfig;
	snapshot: ScalpQuantReviewSnapshot;
	strategyFamilies: string;
	exchange?: string;
	env?: Record<string, unknown>;
	maxDailyLossUsdt?: number;
	liveDailyLossUsdt?: number;
}

interface RunControllerOptions {
	reason?: string;
	config?: ScalpQuantAutoModeConfig;
	currentMode?: ScalpQuantExecutionMode | string;
	snapshot?: ScalpQuantReviewSnapshot;
	strategyFamilies?: string;
	exchange?: string;
	env?: Record<string, unknown>;
	maxDailyLossUsdt?: number;
	liveDailyLossUsdt?: number;
	applyModeSwitch?: boolean;
	refreshRuntime?: boolean;
	useLlm?: boolean;
}

function parseBoolean(value: unknown, fallback: boolean): boolean {
	if (value === undefined || value === null || value === "") return fallback;
	const normalized = String(value).trim().toLowerCase();
	if (["false", "0", "off", "no"].includes(normalized)) return false;
	if (["true", "1", "on", "yes"].includes(normalized)) return true;
	return fallback;
}

function numberOrFallback(value: unknown, fallback: number): number {
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : fallback;
}

function clampNumber(
	value: unknown,
	fallback: number,
	min: number,
	max: number,
): number {
	const parsed = Number(value);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.max(min, Math.min(max, parsed));
}

function parseStrategyFamilies(value: unknown): string[] {
	return String(value || "momentum_breakout,lob_momentum")
		.split(",")
		.map((item) => item.trim().toLowerCase())
		.filter(Boolean);
}

function exchangeUsesTestnet(
	exchange: string,
	env: Record<string, unknown> = process.env,
): boolean {
	const normalized = String(exchange || "gate")
		.trim()
		.toLowerCase();
	if (normalized === "binance")
		return parseBoolean(env.BINANCE_USE_TESTNET, false);
	if (normalized === "okx") return parseBoolean(env.OKX_USE_TESTNET, false);
	if (normalized === "gate") return parseBoolean(env.GATE_USE_TESTNET, false);
	return parseBoolean(env[`${normalized.toUpperCase()}_USE_TESTNET`], false);
}

function decision(
	input: Omit<ScalpQuantAutoModeDecision, "reason"> & { reason?: string },
): ScalpQuantAutoModeDecision {
	const reasons: Record<string, string> = {
		scalp_quant_auto_direct_disabled: "短线量化自动 Direct 未启用",
		scalp_quant_auto_direct_shadow_mode:
			"短线量化处于 shadow 模式，自动控制器只在 paper/direct 间切换",
		scalp_quant_auto_direct_sample_not_ready:
			"短线量化 paper closed trades 样本不足",
		scalp_quant_auto_direct_ready: "短线量化样本、扣费后收益和胜率均达标",
		scalp_quant_auto_direct_mainnet_not_allowed:
			"主网自动 Direct 未开启专用允许开关",
		scalp_quant_auto_direct_degraded:
			"短线量化 Direct 表现恶化，自动降级 paper",
		scalp_quant_auto_review_unfavorable:
			"短线量化样本达标但收益或胜率不达标，触发自动复核",
		scalp_quant_auto_direct_daily_loss: "短线量化当日亏损已触发自动降级",
		scalp_quant_auto_direct_hold: "短线量化自动模式无需切换",
	};
	return {
		...input,
		reason: input.reason || reasons[input.reasonCode] || input.reasonCode,
	};
}

export function normalizeScalpQuantAutoModeConfig(
	input: Partial<ScalpQuantAutoModeConfig> = {},
): ScalpQuantAutoModeConfig {
	return {
		enabled: parseBoolean(input.enabled, false),
		allowMainnet: parseBoolean(input.allowMainnet, false),
		minClosedTrades: Math.floor(
			clampNumber(input.minClosedTrades, 50, 0, 1000),
		),
		minWinRate: clampNumber(input.minWinRate, 0.52, 0, 1),
		minNetPnlUsdt: clampNumber(input.minNetPnlUsdt, 0, -1000, 100000),
		minProfitFactor: clampNumber(input.minProfitFactor, 1, 0, 100),
		reviewOnUnfavorable: parseBoolean(input.reviewOnUnfavorable, true),
		autoApplyLlmGuardUpdates: parseBoolean(
			input.autoApplyLlmGuardUpdates,
			true,
		),
	};
}

export function buildScalpQuantFamilyAutoStats(
	snapshot: ScalpQuantReviewSnapshot,
	strategyFamilies: string | string[],
	config: ScalpQuantAutoModeConfig,
): ScalpQuantFamilyAutoStats[] {
	const families = Array.isArray(strategyFamilies)
		? strategyFamilies
				.map((item) => String(item).trim().toLowerCase())
				.filter(Boolean)
		: parseStrategyFamilies(strategyFamilies);
	return families.map((strategyFamily) => {
		const familySamples = (snapshot.shadow.samples || []).filter(
			(sample) => sample.strategyFamily === strategyFamily,
		);
		const samples = familySamples.filter(
			(sample) => sample.feeCompleteness && sample.marketDataComplete,
		);
		const realizedPnl = samples.reduce(
			(sum, sample) => sum + sample.realizedPnl,
			0,
		);
		const fees = samples.reduce((sum, sample) => sum + sample.totalFees, 0);
		const netPnlAfterFees = samples.reduce(
			(sum, sample) => sum + sample.netPnl,
			0,
		);
		const grossProfit = samples.reduce(
			(sum, sample) => sum + Math.max(0, sample.netPnl),
			0,
		);
		const grossLoss = samples.reduce(
			(sum, sample) => sum + Math.max(0, -sample.netPnl),
			0,
		);
		const profitFactor =
			grossLoss > 0
				? grossProfit / grossLoss
				: grossProfit > 0
					? Number.POSITIVE_INFINITY
					: 0;
		const wins = samples.filter((sample) => sample.won).length;
		const winRate = samples.length > 0 ? wins / samples.length : 0;
		const sampleReady = samples.length >= config.minClosedTrades;
		const holdout = scalpOptimizationHoldout(samples, Math.ceil(config.minClosedTrades * SCALP_OPTIMIZATION_HOLDOUT.fraction));
		return {
			strategyFamily,
			closeTrades: samples.length,
			rawCloseTrades: familySamples.length,
			excludedSamples: familySamples.length - samples.length,
			realizedPnl,
			fees,
			netPnlAfterFees,
			winRate,
			profitFactor,
			feeCompletenessRate:
				familySamples.length > 0
					? familySamples.filter((sample) => sample.feeCompleteness).length /
						familySamples.length
					: 1,
			marketDataCompletenessRate:
				familySamples.length > 0
					? familySamples.filter((sample) => sample.marketDataComplete).length /
						familySamples.length
					: 1,
			sampleReady,
			holdoutTrades: holdout.trades,
			holdoutNetPnlAfterFees: holdout.netPnlAfterFees,
			favorable:
				sampleReady &&
				netPnlAfterFees > config.minNetPnlUsdt &&
				winRate >= config.minWinRate &&
				profitFactor >= config.minProfitFactor &&
				holdout.passed,
		};
	});
}

export function resolveScalpQuantAutoModeDecision(
	input: ResolveDecisionInput,
): ScalpQuantAutoModeDecision {
	const previousMode = normalizeScalpQuantExecutionMode(input.currentMode);
	const exchange = String(input.exchange || input.env?.EXCHANGE || "gate")
		.trim()
		.toLowerCase();
	const isTestnet = exchangeUsesTestnet(exchange, input.env);
	const mainnetAllowed = isTestnet || input.config.allowMainnet;
	const familyStats = buildScalpQuantFamilyAutoStats(
		input.snapshot,
		input.strategyFamilies,
		input.config,
	);
	const eligibleSamples = (input.snapshot.shadow.samples || []).filter(
		(sample) => sample.feeCompleteness && sample.marketDataComplete,
	);
	const closeTrades = eligibleSamples.length;
	const netPnlAfterFees = eligibleSamples.reduce(
		(sum, sample) => sum + sample.netPnl,
		0,
	);
	const winRate =
		closeTrades > 0
			? eligibleSamples.filter((sample) => sample.won).length / closeTrades
			: 0;
	const grossProfit = eligibleSamples.reduce(
		(sum, sample) => sum + Math.max(0, sample.netPnl),
		0,
	);
	const grossLoss = eligibleSamples.reduce(
		(sum, sample) => sum + Math.max(0, -sample.netPnl),
		0,
	);
	const profitFactor =
		grossLoss > 0
			? grossProfit / grossLoss
			: grossProfit > 0
				? Number.POSITIVE_INFINITY
				: 0;
	const maxDailyLoss = Math.max(0, numberOrFallback(input.maxDailyLossUsdt, 0));
	const liveDailyLossUsdt = numberOrFallback(
		input.liveDailyLossUsdt,
		Number.POSITIVE_INFINITY,
	);
	const dailyLossTriggered =
		maxDailyLoss > 0 && liveDailyLossUsdt >= maxDailyLoss;
	const base = {
		previousMode,
		nextMode: previousMode,
		exchange,
		isTestnet,
		mainnetAllowed,
		dailyLossTriggered,
		liveDailyLossUsdt,
		needsReview: false,
		familyStats,
		overall: { closeTrades, netPnlAfterFees, winRate, profitFactor },
	};

	if (!input.config.enabled) {
		return decision({
			...base,
			action: "hold",
			reasonCode: "scalp_quant_auto_direct_disabled",
		});
	}
	if (previousMode === "shadow") {
		return decision({
			...base,
			action: "hold",
			reasonCode: "scalp_quant_auto_direct_shadow_mode",
		});
	}
	if (!mainnetAllowed) {
		if (previousMode === "direct") {
			return decision({
				...base,
				action: "switch_to_paper",
				nextMode: "paper",
				reasonCode: "scalp_quant_auto_direct_mainnet_not_allowed",
			});
		}
		return decision({
			...base,
			action: "hold",
			reasonCode: "scalp_quant_auto_direct_mainnet_not_allowed",
		});
	}
	if (dailyLossTriggered) {
		return decision({
			...base,
			action: previousMode === "direct" ? "switch_to_paper" : "hold",
			nextMode: previousMode === "direct" ? "paper" : previousMode,
			reasonCode: "scalp_quant_auto_direct_daily_loss",
		});
	}

	const allSamplesReady =
		familyStats.length > 0 && familyStats.every((item) => item.sampleReady);
	const allFavorable =
		allSamplesReady && familyStats.every((item) => item.favorable);
	const anyUnfavorableReady = familyStats.some(
		(item) => item.sampleReady && !item.favorable,
	);

	if (previousMode === "direct") {
		if (!allSamplesReady) {
			return decision({
				...base,
				action: "switch_to_paper",
				nextMode: "paper",
				reasonCode: "scalp_quant_auto_direct_sample_not_ready",
			});
		}
		if (
			anyUnfavorableReady ||
			netPnlAfterFees <= input.config.minNetPnlUsdt ||
			winRate < input.config.minWinRate ||
			profitFactor < input.config.minProfitFactor
		) {
			return decision({
				...base,
				action: "switch_to_paper",
				nextMode: "paper",
				reasonCode: "scalp_quant_auto_direct_degraded",
			});
		}
		return decision({
			...base,
			action: "hold",
			reasonCode: "scalp_quant_auto_direct_hold",
		});
	}

	if (!allSamplesReady) {
		return decision({
			...base,
			action: "hold",
			reasonCode: "scalp_quant_auto_direct_sample_not_ready",
		});
	}
	if (allFavorable) {
		return decision({
			...base,
			action: "switch_to_direct",
			nextMode: "direct",
			reasonCode: "scalp_quant_auto_direct_ready",
		});
	}
	if (input.config.reviewOnUnfavorable) {
		return decision({
			...base,
			action: "review_unfavorable",
			reasonCode: "scalp_quant_auto_review_unfavorable",
			needsReview: true,
		});
	}
	return decision({
		...base,
		action: "hold",
		reasonCode: "scalp_quant_auto_direct_hold",
	});
}

export function buildScalpQuantAutoModeConfigFromScanner(
	cfg: ScannerRuntimeConfig,
): ScalpQuantAutoModeConfig {
	return normalizeScalpQuantAutoModeConfig({
		enabled: cfg.scalpPaperValidationEnabled !== false && cfg.scalpAutoDirectEnabled,
		allowMainnet: cfg.scalpAutoDirectAllowMainnet,
		minClosedTrades: cfg.scalpAutoDirectMinClosedTrades,
		minWinRate: cfg.scalpAutoDirectMinWinRate,
		minNetPnlUsdt: cfg.scalpAutoDirectMinNetPnlUsdt,
		minProfitFactor: cfg.directOpenPerformanceMinProfitFactor,
		reviewOnUnfavorable: cfg.scalpAutoReviewOnUnfavorable,
		autoApplyLlmGuardUpdates: cfg.scalpAutoApplyLlmGuardUpdates,
	});
}

async function refreshScannerRuntimeConfig(keys: string[]) {
	invalidateRuntimeConfigCache(keys);
	try {
		const [{ getMarketScanner }, cfg] = await Promise.all([
			import("./marketScanner"),
			loadScannerConfig(),
		]);
		applyScannerConfigToInstance(getMarketScanner(), cfg);
	} catch (error) {
		logger.warn(`刷新短线量化自动模式运行时配置失败: ${String(error)}`);
	}
	try {
		scannerEventBus.emit("config:scanner_updated");
	} catch {}
}

async function refreshScannerRuntimeConfigIfNeeded(
	keys: string[],
	options: Pick<RunControllerOptions, "refreshRuntime">,
) {
	if (options.refreshRuntime === false) {
		invalidateRuntimeConfigCache(keys);
		return;
	}
	await refreshScannerRuntimeConfig(keys);
}

async function recordAutoModeGateEvent(run: ScalpQuantAutoModeRunResult) {
	const action =
		run.decision.action === "switch_to_direct"
			? "pass"
			: run.decision.action === "switch_to_paper"
				? "degrade"
				: run.decision.action === "hold"
					? "wait"
					: "wait";
	await recordScannerGateEvent({
		stage: "scalp_quant",
		gateId: "scalp_quant_auto_mode_controller",
		action,
		reasonCode: run.decision.reasonCode,
		riskFamilies: ["scalp_quant"],
		symbol: "SCALP_AUTO",
		metadata: {
			reason: run.reason,
			decision: run.decision,
			proposalId: run.proposal?.id,
			appliedProposalId: run.appliedProposal?.id,
			error: run.error,
		},
	});
}

async function recordAutoModeAudit(run: ScalpQuantAutoModeRunResult) {
	if (run.decision.action === "hold") return;
	const summary =
		run.decision.action === "switch_to_direct"
			? "短线量化自动切换Direct"
			: run.decision.action === "switch_to_paper"
				? "短线量化自动降级Paper"
				: "短线量化自动复核触发";
	await recordAgentDecisionAudit({
		decision: summary,
		marketAnalysis: run.decision.reason,
		actionsTaken: JSON.stringify({
			previousMode: run.decision.previousMode,
			nextMode: run.decision.nextMode,
			reasonCode: run.decision.reasonCode,
			strategyFamilies: run.decision.familyStats,
		}),
		result: JSON.stringify({
			decision: run.decision,
			proposalId: run.proposal?.id,
			appliedProposalId: run.appliedProposal?.id,
			error: run.error,
		}),
	});
}

export async function runScalpQuantAutoModeController(
	options: RunControllerOptions = {},
): Promise<ScalpQuantAutoModeRunResult> {
	const cfg = await loadScannerConfig();
	const config =
		options.config || buildScalpQuantAutoModeConfigFromScanner(cfg);
	const snapshot =
		options.snapshot ||
		(await buildScalpQuantReviewSnapshot({
			limit: 500,
			sinceMinutes: 24 * 60,
		}));
	const liveDailyLossUsdt =
		options.liveDailyLossUsdt ?? (await loadScalpLiveDailyLossUsdt());
	const decisionResult = resolveScalpQuantAutoModeDecision({
		currentMode: options.currentMode ?? cfg.scalpQuantExecutionMode,
		config,
		snapshot,
		strategyFamilies: options.strategyFamilies ?? cfg.scalpStrategyFamilies,
		exchange: options.exchange ?? process.env.EXCHANGE ?? "gate",
		env: options.env,
		maxDailyLossUsdt: options.maxDailyLossUsdt ?? cfg.scalpRiskMaxDailyLossUsdt,
		liveDailyLossUsdt,
	});
	const run: ScalpQuantAutoModeRunResult = {
		createdAt: new Date().toISOString(),
		reason: options.reason || "scheduled",
		decision: decisionResult,
	};

	try {
		if (
			(decisionResult.action === "switch_to_direct" ||
				decisionResult.action === "switch_to_paper") &&
			options.applyModeSwitch !== false
		) {
			await saveScannerConfig({
				scalpQuantExecutionMode: decisionResult.nextMode,
			});
			await refreshScannerRuntimeConfigIfNeeded(
				["SCANNER_SCALP_QUANT_EXECUTION_MODE"],
				options,
			);
		}

		if (
			decisionResult.action === "review_unfavorable" &&
			config.reviewOnUnfavorable
		) {
			const proposal = await createScalpQuantOptimizationProposal({
				limit: cfg.scalpOptimizationReviewLimit,
				sinceMinutes: cfg.scalpOptimizationWindowMinutes,
				useLlm: options.useLlm ?? cfg.scalpOptimizationUseLlm,
			});
			run.proposal = proposal;
			if (config.autoApplyLlmGuardUpdates && proposal.guard.safeToApply) {
				run.appliedProposal = await applyScalpQuantOptimizationProposal(
					proposal.id,
					{
						auditSource: "auto",
						auditSummary: "短线量化自动复核应用参数",
						auditReason: decisionResult.reason,
					},
				);
				await refreshScannerRuntimeConfigIfNeeded(
					Object.keys(run.appliedProposal.guard.approvedUpdates || {}),
					options,
				);
			}
		}
	} catch (error) {
		run.error = error instanceof Error ? error.message : String(error);
		logger.warn(`短线量化自动模式控制器执行失败: ${run.error}`);
	}

	await Promise.allSettled([
		recordAutoModeGateEvent(run),
		recordAutoModeAudit(run),
	]);
	return run;
}
