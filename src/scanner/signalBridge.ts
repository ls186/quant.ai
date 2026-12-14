import {scannerEvidence, skipped, type PortfolioSink} from "./portfolioSignals";
import {captureNewsShadowEvidence, recordRuntimeNewsShadowAssessment} from "../services/newsInsightService";
import {withExecutionSnapshot} from "../services/executionSnapshotCapture";
import type { FrozenScannerBridgeInput } from "./research/executionChainTape";
import { scannerDispatchedSignalHash } from "./research/scannerReplayCapture";
import { bridgeOrderContext } from "./utils/bridgeOrderRecovery";
import {quantEnvironment} from "../quant/environment";
import { readScannerDecisionHistory } from "../database/scannerDecisionSchema";
import { recordBridgeTerminal } from "./utils/bridgeTerminalJournal";
/**
 * Scanner 信号桥接
 *
 * 中文注释：统一处理扫描器信号到 LLM 决策/直接开仓的桥接，避免入口和 API
 * 分别注册监听器导致重复触发或互相清理监听器。
 */
import { createClient } from "../database/runtimeClient";
import { type Client } from "@libsql/client";
import { generateText, stepCountIs } from "ai";
import {dispatchContext,loadDispatchConfig,recordDispatchExecution,type DispatchOutcome} from '../services/decisionDispatch';
import { getStrategyParams } from "../agents/tradingAgent";
import { createRuntimeOpenAIClient } from "../agents/llmConfig";
import { RISK_PARAMS } from "../config/riskParams";
import { resolveDirectOpenLimits } from "../config/marketGateProfile";
import {
	runDecisionOnce,
	type TradingDecisionOutcome,
} from "../scheduler/tradingLoop";
import { createExchangeClient } from "../services/exchangeClient";
import {
	notifyScannerSignal,
	notifySystemError,
} from "../services/notificationService";
import {
	buyTokenizedEquityPaper,
	getPaperTradingClosedPerformanceSamples,
	getPaperTradingState,
	simulatePaperSignal,
} from "../services/paperTradingService";
import {
	getTokenizedEquityAutoPolicy,
	getTokenizedEquityHealth,
	gradeMeetsTokenizedAutoMin,
} from "../services/tokenizedEquityDataSyncService";
import {
	getTokenizedEquityAutoState,
	recordTokenizedEquityAutoState,
} from "../services/tokenizedEquityAutoStateService";
import { normalizeTokenizedEquitySymbol } from "../services/xstocksClient";
import { getOperationMode } from "../system/operationMode";
import { isTradingLoopsEnabled } from "../system/tradingLoopsSwitch";
import {
	addToBlacklist,
	getAllowedSymbols,
	getSymbolFilterMode,
	isSymbolAllowed,
	registerDiscoveredSymbol,
} from "../system/symbolRegistry";
import {
	openPositionTool,
	precheckOpenPosition,
} from "../tools/trading/tradeExecution";
import { autoSetDynamicRiskRulesTool } from "../tools/trading/riskConfigTool";
import { checkCircuitBreaker } from "../utils/circuitBreaker";
import { createLogger } from "../utils/loggerUtils";
import { incMetric } from "../utils/metrics";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";
import { getChinaTimeISO } from "../utils/timeUtils";
import {
	POSITION_PROFILES,
	type PositionRiskProfile,
} from "../utils/positionProfiles";
import {
	type Grade,
	loadScannerConfig,
	normalizeScalpQuantExecutionMode,
} from "./config";
import {
	gradeMeetsDirectOpenPolicy,
	isShortCycleRiskProfile,
	resolveShortCycleFrequencyPolicy,
	type ShortCycleFrequencyPolicy,
	type ShortCycleLossStats,
} from "./shortCycleFrequencyGovernor";
import {
	type ScalpQuantOpenOutcome,
	type ScalpQuantOpenOutcomeKind,
	recordScalpQuantDirectOpenResult,
} from "./scalpQuantLane";
import { buildScalpQuantReviewSnapshot } from "./scalpQuantReview";
import {
	buildScalpLiveExitPolicy,
	loadScalpLiveDailyLossUsdt,
	persistScalpLiveExitPolicy,
} from "./scalpQuantLiveRisk";
import { SCALP_EXIT_PROFILES, resolveScalpExitProfileId } from "./scalpExitProfiles";
import { shouldForceLlmReviewOnlyForDowngradedSignal } from "./reviewPathPolicy";
import type { Signal } from "./types";
import type {
	ScannerBridgeTerminalEvent,
	ScannerDecision,
} from "./types/decision";
import {
	evaluateDirectOpenRegimeGuard,
	evaluateSegmentLossPressure,
	selectSegmentNetPnls,
} from "./directOpenSafety";
import { scannerEventBus } from "./utils/eventBus";
import { validateScannerAutoDecision } from "./utils/autoAiDecision";
import { recordScannerGateEvent } from "./utils/gateEvents";
import { scannerReasonCodeLabel, scannerRouteLabel } from "./utils/labels";
import {
	rejectPositionCycleCandidate,
	upsertPositionCycleCandidate,
	type PositionCycleTargetProfile,
} from "./utils/positionCycleCandidates";
import { resolvePositionCycleCandidateContextFromMetadata } from "./utils/positionCycleSignalContext";
import {
	getSignalReflectionSummary,
	markSignalAsProcessed,
	saveScannerDecision,
	saveTradeExecutionSummary,
} from "./utils/signalPersistence";
import type { SignalReflectionSummary } from "./utils/signalPersistence";
import {
	directionFromSignalMetadata,
	normalizeSignalDirection,
} from "./utils/signalDirection";

const logger = createLogger({ name: "scanner-signal-bridge", level: "info" });

const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

type DecisionForwardResult = {
	forwarded: boolean;
	reasonCode: string;
	reason: string;
	outcome?: TradingDecisionOutcome;
};

const gradeOrder: Record<Grade, number> = { S: 4, A: 3, B: 2, C: 1 };

type BridgeSignal = {
	signalId?: string;
	sourceSignalHash?: string;
	grade: string;
	score: number;
	filters: string[];
	metadata: Record<string, unknown>;
	forwardEvaluation?: Record<string, unknown>;
	forwardSummary?: string;
	timestamp: string;
	triggerPrice?: number;
};

type DirectSide = "long" | "short" | "";

async function captureScannerRrRetest(symbol: string, side: DirectSide, signal: BridgeSignal,
	targetProfile: PositionCycleTargetProfile | null, floor: number | undefined) {
	if (floor === undefined || !signal.signalId || (signal.grade !== 'A' && signal.grade !== 'S') ||
		(side !== 'long' && side !== 'short')) return;
	const exchange = (process.env.EXCHANGE || 'gate').toUpperCase();
	if (process.env[`${exchange}_USE_TESTNET`] !== 'true') return;
	const now = Date.now();
	const signalAt = Date.parse(signal.timestamp);
	if (!Number.isFinite(signalAt) || signalAt > now || now - signalAt > 60000) return;
	const timeframe = getSignalTimeframe(signal.metadata);
	const cohort = targetProfile === 'medium_term' && timeframe === '1h' ? 'medium_1h'
		: !targetProfile && isShortCycleRiskProfile(inferScannerPositionProfile(signal)) ? 'short_cycle' : undefined;
	const market = asRecord(signal.metadata.gateShadow);
	const source = asRecord(market?.source);
	const forward = signal.forwardEvaluation;
	if (!cohort || !forward || forward.direction !== side) return;
	const {freezeScannerRrRetest} = await import('./utils/scannerRrRetest');
	const plan = freezeScannerRrRetest({cohort, floor, returnPct: Number(forward.expectedReturnPct),
		drawdownPct: Number(forward.expectedDrawdownPct)});
	await recordScannerGateEvent({signalId: signal.signalId, stage: 'bridge', gateId: `scanner_rr_retest_${cohort}`,
		action: 'wait', reasonCode: 'scanner_rr_shadow_retest', symbol, side, score: signal.score, effectiveGrade: signal.grade,
		metadata: { gateShadow: {price: signal.triggerPrice, source, observedAt: signalAt,
			rules: {scannerRrRetest: plan, capturedAt: now, originalRiskReward: forward.riskReward}} }});
}

function buildExecutablePaperMetadata(
	signal: BridgeSignal,
): Record<string, unknown> {
	return {
		...(signal.metadata || {}),
		signalId: signal.signalId,
		score: signal.score,
		filters: signal.filters,
		forwardEvaluation: signal.forwardEvaluation,
		closedLoopScope: "最终可执行候选",
	};
}

let installed = false;
let portfolioSink: PortfolioSink | undefined;
let signalListener: ((signal: Signal) => void) | null = null;
let highQualityListener: ((signal: Signal) => void) | null = null;
let scalpQuantListener: ((signal: Signal) => void) | null = null;
let configListener: (() => void) | null = null;

let bridgeMinGrade: Grade = "A";
let llmMaxPerMinute = 10;
const llmMinuteWindow = { start: Date.now(), count: 0 };
const positionCycleLlmHourWindow = { start: Date.now(), count: 0 };
let attributionLastPrunedAt = 0;
const ATTRIBUTION_PRUNE_INTERVAL_MS = 10 * 60 * 1000;
const perCandleTriggerMap = new Map<string, number>();
const directOpenRateWindow: { start: number; count: number } = {
	start: Date.now(),
	count: 0,
};
const directOpenCooldownMap = new Map<string, number>();
const autoRateWindow: { start: number; count: number } = {
	start: Date.now(),
	count: 0,
};
const autoCooldownMap = new Map<string, number>();
let shortCycleLossPressureUntil = 0;
let shortCycleLossStatsCache: {
	loadedAt: number;
	windowMinutes: number;
	stats: ShortCycleLossStats;
} | null = null;

type DirectOpenRankResult = "opened" | "pass" | "blocked";

function shouldAttemptNormalDirectOpen(
	cfg: Pick<Awaited<ReturnType<typeof loadScannerConfig>>, "directOpenEnabled">,
): boolean {
	return cfg.directOpenEnabled === true;
}

function shouldAttemptScalpQuantDirectOpen(
	cfg: Pick<
		Awaited<ReturnType<typeof loadScannerConfig>>,
		"scalpQuantEnabled" | "scalpQuantExecutionMode"
	>,
): boolean {
	return (
		cfg.scalpQuantEnabled === true &&
		normalizeScalpQuantExecutionMode(cfg.scalpQuantExecutionMode) === "direct"
	);
}

function shouldFallbackScalpQuantToLlm(
	enabled: boolean,
	reasonCode: string,
): boolean {
	// 量化准入失败必须保持拒绝，不能转主 LLM 绕过质量门或另套 S 级规则。
	return false;
}

function resolveScalpQuantLlmOutcome(
	result: DecisionForwardResult,
): { outcome: ScalpQuantOpenOutcomeKind; reasonCode: string } {
	if (!result.forwarded) {
		return { outcome: "rejected", reasonCode: result.reasonCode };
	}
	if (result.outcome?.openedPosition === true) {
		return {
			outcome: "llm_opened",
			reasonCode: "scalp_quant_llm_open_success",
		};
	}
	return {
		outcome: "forwarded",
		reasonCode: "scalp_quant_forwarded_to_llm",
	};
}

type ScalpQuantDirectGateStats = {
	closeTrades?: number;
	rawCloseTrades?: number;
	excludedSamples?: number;
	netPnlAfterFees?: number;
	winRate?: number;
	profitFactor?: number;
	feeCompletenessRate?: number;
	marketDataCompletenessRate?: number;
};

type ScalpQuantDirectModeGateInput = {
	cfg: Pick<
		Awaited<ReturnType<typeof loadScannerConfig>>,
		| "scalpQuantEnabled"
		| "scalpQuantExecutionMode"
		| "scalpQuantAggressiveDirectEnabled"
		| "scalpBootstrapMaxOpenedTrades"
		| "scalpRiskMaxDailyLossUsdt"
		| "scalpAutoDirectEnabled"
		| "scalpAutoDirectAllowMainnet"
		| "scalpAutoDirectMinClosedTrades"
		| "scalpAutoDirectMinWinRate"
		| "scalpAutoDirectMinNetPnlUsdt"
		| "directOpenPerformanceMinProfitFactor"
	> &
		Partial<
			Pick<
				Awaited<ReturnType<typeof loadScannerConfig>>,
				"scalpStrategyFamilies" | "scalpTestnetValidationEnabled" | "scalpPaperValidationEnabled"
			>
		>;
	exchange?: string;
	env?: Record<string, string | undefined>;
	strategyFamily?: string;
	paperStats?: ScalpQuantDirectGateStats;
	liveDailyLossUsdt?: number;
	bootstrapCandidate?: boolean;
	strictCandidate?: boolean;
	bootstrapOpenedTrades?: number;
};

type ScalpQuantDirectMode = "paper_quality" | "paper_validation_disabled" | "testnet_bootstrap" | "blocked";

type ScalpQuantDirectModeGateResult = {
	allowed: boolean;
	mode: ScalpQuantDirectMode;
	reasonCode: string;
	reason: string;
};

function resolveScalpQuantDirectSuccessReasonCode(
	mode: ScalpQuantDirectMode,
): "scalp_quant_direct_open_success" | "scalp_quant_testnet_bootstrap_opened" {
	return mode === "testnet_bootstrap"
		? "scalp_quant_testnet_bootstrap_opened"
		: "scalp_quant_direct_open_success";
}

function normalizeCsvSet(value: unknown, fallback: string[]): Set<string> {
	if (value === undefined || value === null) return new Set(fallback);
	const items = String(value)
		.split(",")
		.map((item) => item.trim().toLowerCase())
		.filter(Boolean);
	return new Set(items);
}

function exchangeUsesTestnet(
	exchange: string | undefined,
	env: Record<string, string | undefined>,
): boolean {
	const name = String(exchange || env.EXCHANGE || "gate")
		.trim()
		.toLowerCase();
	const isTrue = (value: unknown) =>
		String(value || "")
			.trim()
			.toLowerCase() === "true";
	if (name === "binance") return isTrue(env.BINANCE_USE_TESTNET);
	if (name === "okx") return isTrue(env.OKX_USE_TESTNET);
	if (name === "gate" || name === "gateio") return isTrue(env.GATE_USE_TESTNET);
	const key = `${name.toUpperCase()}_USE_TESTNET`;
	return isTrue(env[key]);
}

function resolveScalpQuantDirectModeGate(
	input: ScalpQuantDirectModeGateInput,
): ScalpQuantDirectModeGateResult {
	if (!shouldAttemptScalpQuantDirectOpen(input.cfg)) {
		return {
			allowed: false,
			mode: "blocked",
			reasonCode: "scalp_quant_direct_disabled",
			reason: "短线量化未处于 direct 执行模式",
		};
	}
	const allowedFamilies = normalizeCsvSet(input.cfg.scalpStrategyFamilies, [
		"momentum_breakout",
		"lob_momentum",
	]);
	const strategyFamily = String(input.strategyFamily || "")
		.trim()
		.toLowerCase();
	const isTestnet = exchangeUsesTestnet(
		input.exchange,
		input.env || process.env,
	);
	const testnetRangeBootstrap =
		input.bootstrapCandidate === true &&
		isTestnet &&
		strategyFamily === "range_reversion";
	if (!allowedFamilies.has(strategyFamily) && !testnetRangeBootstrap) {
		return {
			allowed: false,
			mode: "blocked",
			reasonCode: "scalp_quant_direct_strategy_not_allowed",
			reason: `策略族 ${strategyFamily || "unknown"} 未纳入 direct 白名单`,
		};
	}
	const maxDailyLoss = Number(input.cfg.scalpRiskMaxDailyLossUsdt || 20);
	const parsedLiveDailyLoss = Number(input.liveDailyLossUsdt);
	const liveDailyLossUsdt = Number.isFinite(parsedLiveDailyLoss)
		? Math.max(0, parsedLiveDailyLoss)
		: Number.POSITIVE_INFINITY;
	if (maxDailyLoss > 0 && liveDailyLossUsdt >= maxDailyLoss) {
		return {
			allowed: false,
			mode: "blocked",
			reasonCode: "scalp_quant_direct_daily_loss_limit",
			reason: `短线量化实盘当日亏损 ${liveDailyLossUsdt.toFixed(2)} USDT 已触发上限`,
		};
	}
	const strictValidation =
		input.cfg.scalpTestnetValidationEnabled === true &&
		input.strictCandidate === true &&
		isTestnet;
	if (input.bootstrapCandidate === true || strictValidation) {
		if (!isTestnet) {
			return {
				allowed: false,
				mode: "blocked",
				reasonCode: "scalp_quant_testnet_bootstrap_blocked_mainnet",
				reason: "测试网 bootstrap 禁止用于主网",
			};
		}
		if (!strictValidation && input.cfg.scalpQuantAggressiveDirectEnabled !== true) {
			return {
				allowed: false,
				mode: "blocked",
				reasonCode: "scalp_quant_testnet_bootstrap_disabled",
				reason: "测试网 bootstrap 进攻探索开关未开启",
			};
		}
		const parsedBootstrapLimit = Number(
			input.cfg.scalpBootstrapMaxOpenedTrades ?? 10,
		);
		const bootstrapLimit = Number.isFinite(parsedBootstrapLimit)
			? Math.max(1, Math.floor(parsedBootstrapLimit))
			: 10;
		const parsedBootstrapOpenedTrades = Number(input.bootstrapOpenedTrades);
		const bootstrapOpenedTrades = Number.isFinite(parsedBootstrapOpenedTrades)
			? Math.max(0, Math.floor(parsedBootstrapOpenedTrades))
			: bootstrapLimit;
		if (bootstrapOpenedTrades >= bootstrapLimit) {
			return {
				allowed: false,
				mode: "blocked",
				reasonCode: "scalp_quant_testnet_bootstrap_limit_reached",
				reason: "测试网 bootstrap 累计开仓额度已用尽",
			};
		}
		return {
			allowed: true,
			mode: "testnet_bootstrap",
			reasonCode: strictValidation ? "scalp_quant_testnet_validation_allowed" : "scalp_quant_testnet_bootstrap_allowed",
			reason: strictValidation ? "严格量化信号通过，进入有额度上限的测试网小额执行验证" : "测试网 bootstrap 质量门通过",
		};
	}
	if (input.cfg.scalpPaperValidationEnabled === false) {
		if (input.strictCandidate !== true) {
			return { allowed: false, mode: "blocked", reasonCode: "scalp_quant_strict_signal_required",
				reason: "关闭 Paper 验证仍要求严格量化信号通过" };
		}
		if (!isTestnet && !(input.cfg.scalpAutoDirectEnabled === true && input.cfg.scalpAutoDirectAllowMainnet === true)) {
			return { allowed: false, mode: "blocked", reasonCode: "scalp_quant_direct_requires_testnet",
				reason: "主网仍需同时开启自动 Direct 和主网允许开关" };
		}
		return { allowed: true, mode: "paper_validation_disabled", reasonCode: "scalp_quant_paper_validation_disabled",
			reason: "Paper 历史验证已关闭，严格量化信号通过，继续执行交易风控" };
	}
	const paperStats = input.paperStats || {};
	const closeTrades = Math.max(
		0,
		Math.floor(Number(paperStats.closeTrades || 0)),
	);
	const netPnlAfterFees = Number(paperStats.netPnlAfterFees || 0);
	const winRate = Number(paperStats.winRate || 0);
	const profitFactor = Number(paperStats.profitFactor);
	const parsedMinClosedTrades = Number(
		input.cfg.scalpAutoDirectMinClosedTrades ?? 50,
	);
	const minClosedTrades = Number.isFinite(parsedMinClosedTrades)
		? Math.max(1, Math.floor(parsedMinClosedTrades))
		: 50;
	const minWinRate = Number(input.cfg.scalpAutoDirectMinWinRate || 0.52);
	const minNetPnlUsdt = Number(input.cfg.scalpAutoDirectMinNetPnlUsdt || 0);
	const minProfitFactor = Math.max(
		0,
		Number(input.cfg.directOpenPerformanceMinProfitFactor ?? 1),
	);
	const paperFailure =
		closeTrades < minClosedTrades
			? {
					reasonCode: "scalp_quant_direct_sample_not_ready",
					reason: `短线量化 paper closed trades ${closeTrades} < ${minClosedTrades}`,
				}
			: winRate < minWinRate
				? {
						reasonCode: "scalp_quant_direct_win_rate_not_ready",
						reason: `短线量化 paper 胜率 ${(winRate * 100).toFixed(2)}% < ${(minWinRate * 100).toFixed(2)}%`,
					}
				: paperStats.profitFactor === undefined ||
					Number.isNaN(profitFactor) ||
					profitFactor < minProfitFactor
					? {
							reasonCode: "scalp_quant_direct_profit_factor_not_ready",
							reason: `短线量化 paper 利润因子 ${paperStats.profitFactor === undefined || Number.isNaN(profitFactor) ? "缺失" : profitFactor.toFixed(2)} < ${minProfitFactor.toFixed(2)}`,
						}
					: netPnlAfterFees <= minNetPnlUsdt
					? {
							reasonCode: "scalp_quant_direct_net_pnl_not_ready",
							reason: `短线量化 paper 扣费后净收益 ${netPnlAfterFees.toFixed(2)} USDT 未超过 ${minNetPnlUsdt.toFixed(2)} USDT`,
						}
					: null;
	if (!paperFailure) {
		const mainnetDirectAllowed =
			input.cfg.scalpAutoDirectEnabled === true &&
			input.cfg.scalpAutoDirectAllowMainnet === true;
		if (!isTestnet && !mainnetDirectAllowed) {
			return {
				allowed: false,
				mode: "blocked",
				reasonCode: "scalp_quant_direct_requires_testnet",
				reason:
					"短线量化 direct 主网放行需要同时开启自动 Direct 和主网允许开关",
			};
		}
		return {
			allowed: true,
			mode: "paper_quality",
			reasonCode: "scalp_quant_direct_allowed",
			reason: "短线量化 paper 质量门通过",
		};
	}
	return { allowed: false, mode: "blocked", ...paperFailure };
}

type DirectOpenRankingCandidate = {
	symbol: string;
	side: DirectSide;
	signal: BridgeSignal;
	queuedAt: number;
	bypassDirectOpenEnabled?: boolean;
	rejectReason?: string;
	rejectReasonCode?: string;
	resolve: (result: DirectOpenRankResult) => void;
};

type DirectOpenRankingCandidateSnapshot = {
	symbol: string;
	side: DirectSide;
	grade: string;
	score: number;
	cluster: string;
	queuedAt: number;
	queuedAgeMs: number;
	rankScore: number;
	status?: "selected" | "rejected" | "pending";
	reasonCode?: string;
	reason?: string;
};

type DirectOpenRankingWindowSnapshot = {
	flushedAt: string;
	total: number;
	selected: number;
	rejected: number;
	candidates: DirectOpenRankingCandidateSnapshot[];
};

const directOpenRankingQueue: DirectOpenRankingCandidate[] = [];
let directOpenRankingTimer: ReturnType<typeof setTimeout> | null = null;
let directOpenRankingFlushing = false;
const directOpenRankingRecentWindows: DirectOpenRankingWindowSnapshot[] = [];

async function isScannerBridgeExecutionActive(): Promise<boolean> {
	if (!installed || !(await isTradingLoopsEnabled())) return false;
	return (await getOperationMode()) === "market_scanner";
}

function recordInactiveDirectOpenBlock(
	symbol: string,
	signal: BridgeSignal,
): void {
	recordSignalAttribution({
		symbol,
		grade: String(signal.grade || ""),
		score: signal.score,
		route: "blocked",
		reasonCode: "direct_open_bridge_inactive",
		reason: "Scanner 桥接未安装、自动交易已关闭或运行模式已切换",
	});
}

function cancelDirectOpenRankingQueue(reason: string): void {
	if (directOpenRankingTimer) {
		clearTimeout(directOpenRankingTimer);
		directOpenRankingTimer = null;
	}
	const candidates = directOpenRankingQueue.splice(0);
	for (const candidate of candidates) {
		recordSignalAttribution({
			symbol: candidate.symbol,
			grade: String(candidate.signal.grade || ""),
			score: candidate.signal.score,
			route: "blocked",
			reasonCode: "direct_open_ranking_cancelled",
			reason: `直开排序候选已取消: ${reason}`,
		});
		candidate.resolve("blocked");
	}
	if (candidates.length > 0) {
		logger.info(`已取消 ${candidates.length} 个直开排序候选: ${reason}`);
	}
}

type SignalAttribution = {
	timestamp: string;
	symbol: string;
	grade: string;
	effectiveGrade?: string;
	score: number;
	route: string;
	reasonCode: string;
	reason: string;
	signalId?: string;
	side?: "long" | "short";
	metadata?: Record<string, unknown>;
};

const attributionStats: Record<string, number> = {};
const recentAttributions: SignalAttribution[] = [];
let attributionTableReady: Promise<void> | null = null;

type CandleTriggerReservation = {
	key: string;
	slot: number;
};

type ForwardExecutionPolicy = {
	decision: string;
	originalDecision: string;
	executionPolicy: "normal" | "degrade" | "block";
	isBlock: boolean;
	isDegrade: boolean;
	reasonCodes: string[];
	riskFamilies: string[];
};

export function getScannerRouteLabel(route: string): string {
	return scannerRouteLabel(route);
}

export function getScannerReasonCodeLabel(code: string): string {
	return scannerReasonCodeLabel(code);
}

function ensureAttributionTable(): Promise<void> {
	if (!attributionTableReady) {
		attributionTableReady = dbClient
			.executeMultiple(`
			CREATE TABLE IF NOT EXISTS scanner_signal_attributions (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				timestamp TEXT NOT NULL,
				symbol TEXT NOT NULL,
				grade TEXT NOT NULL,
				score REAL NOT NULL,
				route TEXT NOT NULL,
				reason_code TEXT NOT NULL,
				reason TEXT NOT NULL,
				created_at TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_scanner_signal_attributions_created ON scanner_signal_attributions(created_at DESC);
			CREATE INDEX IF NOT EXISTS idx_scanner_signal_attributions_symbol ON scanner_signal_attributions(symbol);
			CREATE INDEX IF NOT EXISTS idx_scanner_signal_attributions_reason ON scanner_signal_attributions(reason_code);
		`)
			.then(() => undefined);
	}
	return attributionTableReady;
}

async function pruneSignalAttributions(): Promise<void> {
	try {
		const now = Date.now();
		if (now - attributionLastPrunedAt < ATTRIBUTION_PRUNE_INTERVAL_MS) return;
		attributionLastPrunedAt = now;
		const configuredRows = Math.floor(
			await getRuntimeNumber(
				"SCANNER_SIGNAL_ATTRIBUTION_RETENTION_ROWS",
				10000,
			),
		);
		const retentionRows = Number.isFinite(configuredRows)
			? Math.max(1000, Math.min(200000, configuredRows))
			: 10000;
		await dbClient.execute({
			sql: `DELETE FROM scanner_signal_attributions
			      WHERE id NOT IN (
			        SELECT id FROM scanner_signal_attributions
			        ORDER BY created_at DESC, id DESC
			        LIMIT ?
			      )`,
			args: [retentionRows],
		});
	} catch {
		// 中文注释：兼容归因表清理失败不影响扫描桥接主流程。
	}
}

async function persistSignalAttribution(
	item: SignalAttribution,
): Promise<void> {
	try {
		await ensureAttributionTable();
		await dbClient.execute({
			sql: `INSERT INTO scanner_signal_attributions
				(timestamp, symbol, grade, score, route, reason_code, reason, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			args: [
				item.timestamp,
				item.symbol,
				item.grade,
				item.score,
				item.route,
				item.reasonCode,
				item.reason,
				getChinaTimeISO(),
			],
		});
		await pruneSignalAttributions();
	} catch (error) {
		logger.warn(`保存Scanner归因失败: ${errorMessage(error)}`);
	}
}

function inferGateStageFromAttribution(
	route: string,
	reasonCode: string,
): string {
	const key = `${route} ${reasonCode}`.toLowerCase();
	if (key.includes("position_cycle")) return "position_cycle";
	if (key.includes("direct_open")) return "direct_open";
	if (key.includes("auto_ai")) return "auto_ai";
	if (key.includes("llm")) return "llm";
	if (key.includes("paper")) return "paper";
	if (key.includes("execution") || key.includes("open_gate")) return "bridge";
	if (key.includes("reflection")) return "bridge";
	return "bridge";
}

function inferGateActionFromAttribution(
	route: string,
	reasonCode: string,
): "pass" | "degrade" | "wait" | "block" | "dedup" | "rate_limit" {
	const key = `${route} ${reasonCode}`.toLowerCase();
	// Admission into an LLM is not a completed decision or a fill.
	if (reasonCode.startsWith('llm_started_')) return 'wait';
	if (
		reasonCode === "position_cycle_no_structural_timeframe" ||
		reasonCode === "position_cycle_direction_conflict"
	) {
		return "block";
	}
	if (key.includes("rate_limited")) return "rate_limit";
	if (key.includes("dedup") || key.includes("cooldown")) return "dedup";
	if (key.includes("wait") || key.includes("timing")) return "wait";
	if (
		key.includes("degrade") ||
		route === "reflection_gate" ||
		route === "forward_policy"
	)
		return "degrade";
	if (route === "blocked" || route === "ignored" || key.includes("block") || key.includes("failed"))
		return "block";
	return "pass";
}

function inferRiskFamiliesFromReason(reasonCode: string): string[] {
	const code = reasonCode.toLowerCase();
	const families = new Set<string>();
	if (code.includes("forward")) families.add("forward_quality");
	if (code.includes("liquidity") || code.includes("depth"))
		families.add("liquidity");
	if (
		code.includes("rsi") ||
		code.includes("timing") ||
		code.includes("market_gate")
	)
		families.add("market_timing");
	if (code.includes("whipsaw") || code.includes("direction_conflict"))
		families.add("direction_conflict");
	if (code.includes("reflection")) families.add("signal_quality");
	if (code.includes("min_grade")) families.add("signal_quality");
	if (code.includes("no_structural_timeframe")) families.add("signal_quality");
	if (code.includes("symbol") || code.includes("circuit"))
		families.add("system_guard");
	return Array.from(families);
}

function recordSignalAttribution(event: Omit<SignalAttribution, "timestamp">) {
	const item: SignalAttribution = {
		...event,
		timestamp: getChinaTimeISO(),
	};
	attributionStats[item.reasonCode] =
		(attributionStats[item.reasonCode] || 0) + 1;
	recentAttributions.unshift(item);
	if (recentAttributions.length > 100) recentAttributions.pop();
	incMetric(`scanner_execution:${item.reasonCode}`, 1);
	void recordScannerGateEvent({
		signalId: item.signalId,
		stage: inferGateStageFromAttribution(item.route, item.reasonCode),
		gateId: item.route || "scanner_bridge",
		action: inferGateActionFromAttribution(item.route, item.reasonCode),
		reasonCode: item.reasonCode,
		riskFamilies: inferRiskFamiliesFromReason(item.reasonCode),
		originalGrade: item.grade,
		effectiveGrade: item.effectiveGrade ?? item.grade,
		symbol: item.symbol,
		side: item.side,
		score: item.score,
		metadata: {
			reason: item.reason,
			compatibilityAttribution: true,
			...(item.metadata || {}),
		},
		createdAt: item.timestamp,
	});
	void persistSignalAttribution(item);
}

function memorySignalAttribution(
	options: {
		limit?: number;
		offset?: number;
		symbol?: string;
		route?: string;
	} = {},
) {
	const limit = Math.max(
		1,
		Math.min(500, Math.trunc(Number(options.limit || 100)) || 100),
	);
	const offset = Math.max(0, Math.trunc(Number(options.offset || 0)) || 0);
	const symbolFilter = String(options.symbol || "")
		.trim()
		.toUpperCase()
		.replace(/[_-]?USDT$/, "");
	const routeFilter = String(options.route || "").trim();
	const filtered = recentAttributions.filter((item) => {
		const symbol = String(item.symbol || "")
			.toUpperCase()
			.replace(/[_-]?USDT$/, "");
		if (symbolFilter && symbol !== symbolFilter) return false;
		if (routeFilter && item.route !== routeFilter) return false;
		return true;
	});
	return {
		stats: { ...attributionStats },
		statsLabels: Object.fromEntries(
			Object.keys(attributionStats).map((code) => [
				code,
				getScannerReasonCodeLabel(code),
			]),
		),
		total: filtered.length,
		limit,
		offset,
		recent: filtered.slice(offset, offset + limit).map((item) => ({
			...item,
			routeLabel: getScannerRouteLabel(item.route),
			reasonLabel: getScannerReasonCodeLabel(item.reasonCode),
		})),
	};
}

export async function getScannerSignalAttribution(
	options: {
		limit?: number;
		offset?: number;
		symbol?: string;
		route?: string;
	} = {},
) {
	try {
		await ensureAttributionTable();
		const limit = Math.max(
			1,
			Math.min(500, Math.trunc(Number(options.limit || 100)) || 100),
		);
		const offset = Math.max(0, Math.trunc(Number(options.offset || 0)) || 0);
		const symbolFilter = String(options.symbol || "")
			.trim()
			.toUpperCase()
			.replace(/[_-]?USDT$/, "");
		const routeFilter = String(options.route || "").trim();
		const where: string[] = [];
		const args: any[] = [];
		if (symbolFilter) {
			where.push(
				"REPLACE(REPLACE(UPPER(symbol), '_USDT', ''), '-USDT', '') = ?",
			);
			args.push(symbolFilter);
		}
		if (routeFilter) {
			where.push("route = ?");
			args.push(routeFilter);
		}
		const whereSql = where.length ? ` WHERE ${where.join(" AND ")}` : "";
		const recentRows = await dbClient.execute({
			sql: `SELECT timestamp, symbol, grade, score, route, reason_code, reason
				FROM scanner_signal_attributions${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
			args: [...args, limit, offset],
		});
		const totalRows = await dbClient.execute({
			sql: `SELECT COUNT(*) AS count FROM scanner_signal_attributions${whereSql}`,
			args,
		});
		const statsRows = await dbClient.execute({
			sql: `SELECT reason_code, COUNT(*) AS count
				FROM scanner_signal_attributions${whereSql} GROUP BY reason_code`,
			args,
		});
		const stats = Object.fromEntries(
			(statsRows.rows as any[]).map((row) => [
				String(row.reason_code),
				Number(row.count || 0),
			]),
		);
		return {
			total: Number((totalRows.rows as any[])?.[0]?.count || 0),
			limit,
			offset,
			stats,
			statsLabels: Object.fromEntries(
				Object.keys(stats).map((code) => [
					code,
					getScannerReasonCodeLabel(code),
				]),
			),
			recent: (recentRows.rows as any[]).map((row) => {
				const item = {
					timestamp: String(row.timestamp || ""),
					symbol: String(row.symbol || ""),
					grade: String(row.grade || ""),
					score: Number(row.score || 0),
					route: String(row.route || ""),
					reasonCode: String(row.reason_code || ""),
					reason: String(row.reason || ""),
				};
				return {
					...item,
					routeLabel: getScannerRouteLabel(item.route),
					reasonLabel: getScannerReasonCodeLabel(item.reasonCode),
				};
			}),
		};
	} catch (error) {
		logger.warn(`读取Scanner归因失败: ${errorMessage(error)}`);
		return memorySignalAttribution(options);
	}
}

export function getScannerSignalBridgeStatus() {
	return {
		installed,
		portfolio: !!portfolioSink,
		signalListener:
			!!signalListener &&
			scannerEventBus.hasListener("scanner:signal", signalListener),
		highQualityListener:
			!!highQualityListener &&
			scannerEventBus.hasListener(
				"scanner:high_quality_signal",
				highQualityListener,
			),
		scalpQuantListener:
			!!scalpQuantListener &&
			scannerEventBus.hasListener(
				"scanner:scalp_quant_signal",
				scalpQuantListener,
			),
		configListener:
			!!configListener &&
			scannerEventBus.hasListener("config:scanner_updated", configListener),
		listenerCounts: {
			signal: scannerEventBus.listenerCount("scanner:signal"),
			highQualitySignal: scannerEventBus.listenerCount(
				"scanner:high_quality_signal",
			),
			scalpQuantSignal: scannerEventBus.listenerCount(
				"scanner:scalp_quant_signal",
			),
			configUpdated: scannerEventBus.listenerCount("config:scanner_updated"),
		},
	};
}

function normalizeSymbol(input: string): string {
	return String(input || "")
		.trim()
		.toUpperCase()
		.replace(/[_-]?USDT$/i, "")
		.replace(/[-_]?PERP$/i, "")
		.replace(/[^A-Z0-9]/g, "");
}

function tfToMs(tf?: string): number {
	const map: Record<string, number> = {
		"1m": 60_000,
		"3m": 180_000,
		"5m": 300_000,
		"15m": 900_000,
		"30m": 1_800_000,
		"1h": 3_600_000,
		"4h": 14_400_000,
	};
	return tf ? (map[tf] ?? 300_000) : 300_000;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object"
		? (value as Record<string, unknown>)
		: undefined;
}

function readString(
	record: Record<string, unknown> | undefined,
	key: string,
): string | undefined {
	const value = record?.[key];
	return typeof value === "string" ? value : undefined;
}

function readStringList(value: unknown): string[] {
	return Array.isArray(value)
		? value.map((item) => String(item)).filter(Boolean)
		: [];
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function parseTimeMs(value: unknown): number {
	const ms = new Date(String(value || "")).getTime();
	return Number.isFinite(ms) ? ms : 0;
}

function normalizeScannerActionSide(
	action: unknown,
): "long" | "short" | undefined {
	const raw = String(action || "").toLowerCase();
	if (raw === "enter_long" || raw === "long") return "long";
	if (raw === "enter_short" || raw === "short") return "short";
	return undefined;
}

async function checkScannerWhipsawGuard(
	symbol: string,
	side: "long" | "short" | "",
): Promise<{
	blocked: boolean;
	reason: string;
	meta?: Record<string, unknown>;
}> {
	if (!side) return { blocked: false, reason: "未识别方向，不执行抖动检测" };
	const enabled =
		(
			await getRuntimeString(
				"SCANNER_BRIDGE_WHIPSAW_GUARD_ENABLED",
				process.env.SCANNER_BRIDGE_WHIPSAW_GUARD_ENABLED || "true",
			)
		).toLowerCase() !== "false";
	if (!enabled) return { blocked: false, reason: "扫描桥接抖动保护未启用" };

	const windowMinutes = Math.max(
		15,
		await getRuntimeNumber(
			"SCANNER_BRIDGE_WHIPSAW_WINDOW_MINUTES",
			Number.parseFloat(
				process.env.SCANNER_BRIDGE_WHIPSAW_WINDOW_MINUTES || "90",
			) || 90,
		),
	);
	const minSignals = Math.max(
		3,
		Math.floor(
			await getRuntimeNumber(
				"SCANNER_BRIDGE_WHIPSAW_MIN_SIGNALS",
				Number.parseFloat(
					process.env.SCANNER_BRIDGE_WHIPSAW_MIN_SIGNALS || "4",
				) || 4,
			),
		),
	);
	const minFlips = Math.max(
		2,
		Math.floor(
			await getRuntimeNumber(
				"SCANNER_BRIDGE_WHIPSAW_MIN_FLIPS",
				Number.parseFloat(
					process.env.SCANNER_BRIDGE_WHIPSAW_MIN_FLIPS || "3",
				) || 3,
			),
		),
	);

	const result = await readScannerDecisionHistory(dbClient, `${symbol}_USDT`);
	const cutoffMs = Date.now() - windowMinutes * 60_000;
	const historical = result.rows
		.map((row: Record<string, unknown>) => ({
			timestamp: String(row.created_at || ""),
			side: normalizeScannerActionSide(row.action),
		}))
		.filter((row) => row.side && parseTimeMs(row.timestamp) >= cutoffMs)
		.sort((a, b) => parseTimeMs(a.timestamp) - parseTimeMs(b.timestamp));
	const current = { timestamp: new Date().toISOString(), side };
	const sequence = [...historical, current];
	if (sequence.length < minSignals)
		return { blocked: false, reason: "扫描信号数量未达到抖动判断阈值" };

	let flips = 0;
	for (let i = 1; i < sequence.length; i++) {
		if (sequence[i].side !== sequence[i - 1].side) flips++;
	}
	if (flips < minFlips)
		return { blocked: false, reason: "扫描信号反转次数未达到抖动判断阈值" };

	const reason = `扫描端 ${windowMinutes} 分钟内出现 ${sequence.length} 次入场方向信号且反转 ${flips} 次，判定为震荡抖动`;
	return {
		blocked: true,
		reason,
		meta: {
			windowMinutes,
			minSignals,
			minFlips,
			signalCount: sequence.length,
			flips,
			directions: sequence.map((item) => item.side),
		},
	};
}

function pickStopLossThresholdByLeverage(
	stopLoss: unknown,
	leverage: number,
): number {
	const rules = asRecord(stopLoss);
	const low = Number(rules?.low ?? -15);
	const mid = Number(rules?.mid ?? -12);
	const high = Number(rules?.high ?? -10);
	if (leverage >= 8) return Number.isFinite(high) ? high : -10;
	if (leverage >= 4) return Number.isFinite(mid) ? mid : -12;
	return Number.isFinite(low) ? low : -15;
}

function calcFallbackStopPrice(params: {
	side: "long" | "short";
	entryPrice: number;
	leverage: number;
	stopLossPercent: number;
}): number | null {
	const entryPrice = params.entryPrice;
	const leverage = Math.max(1, params.leverage);
	const lossPct = Math.abs(params.stopLossPercent);
	if (
		!Number.isFinite(entryPrice) ||
		entryPrice <= 0 ||
		!Number.isFinite(lossPct) ||
		lossPct <= 0
	) {
		return null;
	}
	const priceMovePct = lossPct / leverage / 100;
	const stopPrice =
		params.side === "long"
			? entryPrice * (1 - priceMovePct)
			: entryPrice * (1 + priceMovePct);
	return Number.isFinite(stopPrice) && stopPrice > 0 ? stopPrice : null;
}

async function applyPostOpenRiskGuard(params: {
	symbol: string;
	side: "long" | "short";
	leverage: number;
	entryPrice: number;
	positionUid?: string;
	riskProfile: PositionRiskProfile;
	scalpStopLossPct: number;
	scalpTakeProfitPct: number;
  riskSizing?: {stopPrice:number};
	signal?: BridgeSignal;
}): Promise<{ applied: boolean; reasonCode: string }> {
	const positionUid = String(params.positionUid || "").trim();
  if(params.riskSizing && positionUid) {
    const row=(await dbClient.execute({sql:"SELECT stop_loss FROM positions WHERE position_uid=? AND ABS(CAST(quantity AS REAL))>0",args:[positionUid]})).rows[0];
    const preserved=!!row && Number(row.stop_loss)===params.riskSizing.stopPrice;
    if(!preserved)return {applied:false,reasonCode:"risk_budget_stop_mismatch"};
  }
	if (!positionUid) {
		logger.warn(
			`直接开仓后风控未落库：${params.symbol} ${params.side} post_open_risk_position_uid_missing`,
		);
		return {
			applied: false,
			reasonCode: "post_open_risk_position_uid_missing",
		};
	}
	if (params.riskProfile === "scalp") {
		try {
			const policy = buildScalpLiveExitPolicy({
				positionUid,
				side: params.side,
				entryPrice: params.entryPrice,
				leverage: params.leverage,
				stopLossPct: params.scalpStopLossPct,
				takeProfitPct: params.scalpTakeProfitPct,
				maxHoldingHours: POSITION_PROFILES.scalp.maxHoldingHours,
				familyProfile: params.signal ? getScalpQuantExitProfile(params.signal) : undefined,
			});
      if(params.riskSizing)policy.stopLossPrice=params.side==="long"
        ?Math.max(policy.stopLossPrice,params.riskSizing.stopPrice):Math.min(policy.stopLossPrice,params.riskSizing.stopPrice);
			const result = await persistScalpLiveExitPolicy(async (statement) => {
				const executed = await dbClient.execute({
					sql: statement.sql,
					args: statement.args as any[],
				});
				return { rowsAffected: executed.rowsAffected };
			}, policy);
			if (!result.applied) {
				logger.warn(
					`短线实盘风控未找到逻辑仓：${params.symbol} ${positionUid}`,
				);
			} else {
				logger.info(
					`短线实盘风控已落库：${params.symbol} ${positionUid} stop=${policy.stopLossPrice.toFixed(6)} take=${policy.takeProfitPrice.toFixed(6)}`,
				);
			}
			return result;
		} catch (error) {
			logger.warn(
				`短线实盘风控落库失败：${params.symbol} ${positionUid} ${errorMessage(error)}`,
			);
			return { applied: false, reasonCode: "scalp_live_risk_apply_failed" };
		}
	}
	let riskResult: any = null;
	try {
		riskResult = await autoSetDynamicRiskRulesTool.execute?.({
			symbol: params.symbol,
		});
		if (!riskResult?.success) {
			logger.warn(
				`直接开仓后自动风控设置失败：${params.symbol} ${riskResult?.message || "未知原因"}`,
			);
		}
	} catch (error) {
		logger.warn(
			`直接开仓后自动风控设置异常：${params.symbol} ${errorMessage(error)}`,
		);
	}

	const stopLossPercent = pickStopLossThresholdByLeverage(
		riskResult?.stopLoss,
		params.leverage,
	);
	let stopPrice = calcFallbackStopPrice({
		side: params.side,
		entryPrice: params.entryPrice,
		leverage: params.leverage,
		stopLossPercent,
	});
	if (!stopPrice) {
		return { applied: false, reasonCode: "post_open_risk_price_invalid" };
	}
  if(params.riskSizing)stopPrice=params.side==="long"
    ?Math.max(stopPrice,params.riskSizing.stopPrice):Math.min(stopPrice,params.riskSizing.stopPrice);

	try {
		const result = await dbClient.execute({
			sql: "UPDATE positions SET stop_loss = ? WHERE position_uid = ? AND ABS(CAST(quantity AS REAL)) > 0",
			args: [stopPrice, positionUid],
		});
		if (result.rowsAffected !== 1) {
			return {
				applied: false,
				reasonCode: "post_open_risk_position_not_found",
			};
		}
		logger.info(
			`直接开仓保底止损已落库：${params.symbol} ${positionUid} ${params.side} stop=${stopPrice.toFixed(6)} (${stopLossPercent.toFixed(2)}%, ${params.leverage}x)`,
		);
		return { applied: true, reasonCode: "post_open_risk_applied" };
	} catch (error) {
		logger.warn(
			`直接开仓保底止损落库失败：${params.symbol} ${errorMessage(error)}`,
		);
		return { applied: false, reasonCode: "post_open_risk_apply_failed" };
	}
}

function getSignalTimeframe(meta: Record<string, unknown>): string | undefined {
	// 中文注释：顶层 timeframe 是信号主周期，应优先于 1h/4h 等辅助指标周期，否则短线信号会被误判为中长期候选并跳过直开。
	const primaryTf = readString(meta, "timeframe");
	if (typeof primaryTf === "string") return primaryTf;
	const positionCycle = resolvePositionCycleCandidateContextFromMetadata(meta);
	if (positionCycle.timeframe) return positionCycle.timeframe;
	const candlePatternTf = readString(
		asRecord(meta.candle_pattern),
		"timeframe",
	);
	if (typeof candlePatternTf === "string") return candlePatternTf;
	for (const key of Object.keys(meta || {})) {
		const tf = readString(asRecord(meta[key]), "timeframe");
		if (typeof tf === "string") return tf;
	}
	return undefined;
}

function readExplicitPositionProfile(
	meta: Record<string, unknown>,
): PositionRiskProfile | undefined {
	const aliases: Record<string, PositionRiskProfile> = {
		long: "long_term",
		longterm: "long_term",
		long_term: "long_term",
		medium: "medium_term",
		mid: "medium_term",
		mediumterm: "medium_term",
		medium_term: "medium_term",
		short: "short_term",
		shortterm: "short_term",
		short_term: "short_term",
		scalp: "scalp",
		ultra_short: "scalp",
		ultrashort: "scalp",
	};
	for (const key of [
		"riskProfile",
		"risk_profile",
		"timeHorizon",
		"time_horizon",
	]) {
		const raw = readString(meta, key);
		if (!raw) continue;
		const normalized = raw.trim().toLowerCase().replace(/-/g, "_");
		const profile = aliases[normalized];
		if (profile) return profile;
	}
	return undefined;
}

function inferScannerPositionProfile(
	signal: BridgeSignal,
): PositionRiskProfile {
	const explicitProfile = readExplicitPositionProfile(signal.metadata || {});
	if (explicitProfile) return explicitProfile;
	const timeframe = String(
		getSignalTimeframe(signal.metadata || {}) || "",
	).toLowerCase();
	if (["1m", "3m", "5m"].includes(timeframe)) return "scalp";
	if (["30m", "1h"].includes(timeframe)) return "medium_term";
	if (["4h", "6h", "12h", "1d", "1w"].includes(timeframe)) return "long_term";
	return "short_term";
}

function collectSignalTimeframes(meta: Record<string, unknown>): string[] {
	const found = new Set<string>();
	const visit = (value: unknown) => {
		if (!value || typeof value !== "object") return;
		const record = value as Record<string, unknown>;
		const timeframe = record.timeframe;
		if (typeof timeframe === "string" && timeframe.trim()) {
			found.add(timeframe.trim().toLowerCase());
		}
		for (const child of Object.values(record)) visit(child);
	};
	visit(meta);
	return Array.from(found);
}

function inferPositionCycleCandidateProfile(
	signal: BridgeSignal,
): PositionCycleTargetProfile | null {
	return resolvePositionCycleCandidateContext(signal).targetProfile;
}

function resolvePositionCycleCandidateContext(signal: BridgeSignal) {
	return resolvePositionCycleCandidateContextFromMetadata(
		signal.metadata || {},
		directionFromSignalMetadata(signal.metadata || {}),
	);
}

function getPositionCycleCandidateExpiresAt(
	targetProfile: PositionCycleTargetProfile,
): string {
	const days = targetProfile === "long_term" ? 14 : 3;
	return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

function buildDirectOpenCooldownKey(
	symbol: string,
	side: "long" | "short",
	riskProfile: PositionRiskProfile,
): string {
	return `${symbol}|${side}|${riskProfile}`;
}

async function loadShortCycleLossStats(
	windowMinutes: number,
): Promise<ShortCycleLossStats> {
	const safeWindow = Math.max(15, Math.floor(Number(windowMinutes || 90)));
	const now = Date.now();
	if (
		shortCycleLossStatsCache &&
		shortCycleLossStatsCache.windowMinutes === safeWindow &&
		now - shortCycleLossStatsCache.loadedAt < 30_000
	) {
		return shortCycleLossStatsCache.stats;
	}

	try {
		const rows = await dbClient.execute({
			sql: `SELECT pnl, timestamp, risk_profile, time_horizon
			      FROM trades
			      WHERE type = 'close'
			      ORDER BY id DESC
			      LIMIT 200`,
			args: [],
		});
		const cutoff = now - safeWindow * 60_000;
		let total = 0;
		let losses = 0;
		let wins = 0;
		for (const row of rows.rows as Array<Record<string, unknown>>) {
			const riskProfile = String(
				row.risk_profile || row.time_horizon || "",
			).toLowerCase();
			if (
				riskProfile !== "scalp" &&
				riskProfile !== "short_term" &&
				riskProfile !== "short-term"
			)
				continue;
			const closedAt = Date.parse(String(row.timestamp || ""));
			if (!Number.isFinite(closedAt) || closedAt < cutoff) continue;
			const pnl = Number(row.pnl ?? 0);
			if (!Number.isFinite(pnl)) continue;
			total++;
			if (pnl < 0) losses++;
			if (pnl > 0) wins++;
		}
		const stats = {
			total,
			losses,
			wins,
			winRate: total > 0 ? wins / total : 1,
		};
		shortCycleLossStatsCache = {
			loadedAt: now,
			windowMinutes: safeWindow,
			stats,
		};
		return stats;
	} catch (error) {
		logger.warn(
			`读取短周期亏损压力统计失败，跳过本轮降频判断：${errorMessage(error)}`,
		);
		return { total: 0, losses: 0, wins: 0, winRate: 1 };
	}
}

async function resolveDirectOpenFrequencyPolicy(
	cfg: Awaited<ReturnType<typeof loadScannerConfig>>,
	riskProfile: PositionRiskProfile,
): Promise<ShortCycleFrequencyPolicy> {
	const policyCfg =
		riskProfile === "scalp"
			? {
					...cfg,
					shortCycleMaxRecentLosses: Math.min(
						Math.max(1, Number(cfg.shortCycleMaxRecentLosses || 3)),
						Math.max(1, Number(cfg.scalpRiskMaxConsecutiveLosses || 2)),
					),
					shortCycleLossPauseMinutes: Math.max(
						Math.max(1, Number(cfg.shortCycleLossPauseMinutes || 30)),
						Math.max(1, Number(cfg.scalpRiskLossPauseMinutes || 45)),
					),
				}
			: cfg;
	if (
		policyCfg.shortCycleFrequencyEnabled === false ||
		!isShortCycleRiskProfile(riskProfile)
	) {
		return resolveShortCycleFrequencyPolicy(policyCfg, riskProfile);
	}
	const lossStats = await loadShortCycleLossStats(
		policyCfg.shortCycleLossWindowMinutes,
	);
	let policy = resolveShortCycleFrequencyPolicy(
		policyCfg,
		riskProfile,
		lossStats,
	);
	const now = Date.now();
	if (policy.lossPressureActive) {
		const pauseMs =
			Math.max(1, Number(policyCfg.shortCycleLossPauseMinutes || 30)) * 60_000;
		shortCycleLossPressureUntil = Math.max(
			shortCycleLossPressureUntil,
			now + pauseMs,
		);
	} else if (shortCycleLossPressureUntil > now) {
		policy = resolveShortCycleFrequencyPolicy(policyCfg, riskProfile, {
			...lossStats,
			total: Math.max(lossStats.total, 8),
			losses: Math.max(
				lossStats.losses,
				Math.max(1, Number(policyCfg.shortCycleMaxRecentLosses || 3)),
			),
			winRate: Math.min(lossStats.winRate, 0),
		});
	}
	return policy;
}

function recordDirectOpenMinGradeAttribution(params: {
	symbol: string;
	grade: string;
	score: number;
	frequencyPolicy: ShortCycleFrequencyPolicy;
}) {
	const shortCycle = params.frequencyPolicy.enabled;
	recordSignalAttribution({
		symbol: params.symbol,
		grade: params.grade,
		score: params.score,
		route: "llm",
		reasonCode: shortCycle
			? "direct_open_short_cycle_min_grade"
			: "direct_open_min_grade",
		reason: shortCycle
			? `短周期${params.frequencyPolicy.mode}模式直开门槛=${params.frequencyPolicy.effectiveDirectOpenMinGrade}，当前=${params.grade}，转入审查链路`
			: `直开门槛=${params.frequencyPolicy.effectiveDirectOpenMinGrade}，当前=${params.grade}，转入审查链路`,
	});
}

async function createPositionCycleCandidateFromSignal(params: {
	signal: Signal;
	bridgeSignal: BridgeSignal;
	symbol: string;
	side: DirectSide;
	grade: string;
	effectiveGrade: string;
	targetProfile: PositionCycleTargetProfile;
	source: string;
}): Promise<string | null> {
	if (params.side !== "long" && params.side !== "short") return null;
	const positionCycleContext = resolvePositionCycleCandidateContext(
		params.bridgeSignal,
	);
	const timeframes = Array.from(
		new Set([
			...collectSignalTimeframes(params.bridgeSignal.metadata || {}),
			...(positionCycleContext.timeframe
				? [positionCycleContext.timeframe]
				: []),
		]),
	);
	try {
		const candidate = await upsertPositionCycleCandidate({
			symbol: params.symbol,
			side: params.side,
			targetProfile: params.targetProfile,
			sourceSignalId: params.signal.id,
			grade: params.effectiveGrade,
			score: params.bridgeSignal.score,
			timeframes,
			evidence: {
				source: params.source,
				originalGrade: params.grade,
				effectiveGrade: params.effectiveGrade,
				filters: params.bridgeSignal.filters,
				metadata: params.bridgeSignal.metadata,
				timeframe: positionCycleContext.timeframe,
				timeframeSource: positionCycleContext.timeframeSource,
				reasonCode: positionCycleContext.reasonCode,
				reason: positionCycleContext.reason,
				structureFilters: positionCycleContext.structureFilters,
				diagnostics: positionCycleContext.diagnostics,
				forwardSummary: params.bridgeSignal.forwardSummary,
				triggerPrice: params.bridgeSignal.triggerPrice,
				timestamp: params.bridgeSignal.timestamp,
			},
			forwardEvaluation: params.bridgeSignal.forwardEvaluation || {},
			expiresAt: getPositionCycleCandidateExpiresAt(params.targetProfile),
		});
		recordSignalAttribution({
			signalId: params.bridgeSignal.signalId,
			symbol: params.symbol,
			side: params.side,
			grade: params.effectiveGrade,
			score: params.bridgeSignal.score,
			route: "position_cycle",
			reasonCode: "position_cycle_candidate_created",
			reason: `已创建${params.targetProfile}候选，scanner 端跳过直开和短周期自动 AI，等待主 LLM 复核`,
			metadata: { diagnostics: positionCycleContext.diagnostics },
		});
		return candidate.id;
	} catch (error) {
		logger.warn(
			`创建中长周期候选失败，继续转入 LLM 审查：${params.symbol} ${params.targetProfile} ${errorMessage(error)}`,
		);
		return null;
	}
}

async function markPositionCycleCandidateRejected(
	candidateId: string | null,
	reasonCode: string,
	reason: string,
	context?: Record<string, unknown>,
): Promise<void> {
	if (!candidateId) return;
	try {
		await rejectPositionCycleCandidate(candidateId, {
			reasonCode,
			reason,
			context: context || {},
			rejectedAt: getChinaTimeISO(),
		});
	} catch (error) {
		logger.warn(
			`标记中长周期候选 rejected 失败：${candidateId} ${errorMessage(error)}`,
		);
	}
}

function formatForwardSummary(
	forward: Record<string, unknown> | undefined,
): string | undefined {
	if (!forward) return undefined;
	const win = Number(forward.winProbability || 0);
	const rr = Number(forward.riskReward || 0);
	const uncertainty = Number(forward.uncertainty || 0);
	const regime = String(forward.regime || "-");
	const decision = String(forward.decision || "-");
	const originalDecision = String(forward.originalDecision || decision);
	const executionPolicy = String(forward.executionPolicy || "-");
	return `前瞻评估: decision=${decision}, original=${originalDecision}, policy=${executionPolicy}, regime=${regime}, win=${(win * 100).toFixed(1)}%, rr=${rr.toFixed(2)}, uncertainty=${uncertainty.toFixed(2)}`;
}

function toBridgeSignal(signal: Signal): BridgeSignal {
	const metadata = signal.metadata || {};
	const forwardEvaluation = asRecord(metadata._forwardEvaluation);
	const metadataTriggerPrice = Number(metadata.trigger_price || 0);
	const marketPrice = Number(signal.marketData?.price || 0);
	const triggerPrice =
		Number.isFinite(Number(signal.triggerPrice)) &&
		Number(signal.triggerPrice) > 0
			? Number(signal.triggerPrice)
			: Number.isFinite(metadataTriggerPrice) && metadataTriggerPrice > 0
				? metadataTriggerPrice
				: Number.isFinite(marketPrice) && marketPrice > 0
					? marketPrice
					: undefined;
	return {
		signalId: signal.id,
		sourceSignalHash: scannerDispatchedSignalHash(signal),
		grade: String(signal.grade || ""),
		score: Number(signal.score || 0),
		filters: Array.isArray(signal.filters) ? signal.filters : [],
		metadata,
		forwardEvaluation,
		forwardSummary: formatForwardSummary(forwardEvaluation),
		timestamp: signal.timestamp
			? new Date(Number(signal.timestamp)).toISOString()
			: getChinaTimeISO(),
		triggerPrice,
	};
}

function inferSide(signal: Signal, bridgeSignal: BridgeSignal): DirectSide {
	return (
		normalizeSignalDirection(signal.direction) ||
		directionFromSignalMetadata(bridgeSignal.metadata) ||
		normalizeSignalDirection(bridgeSignal.forwardEvaluation?.direction) ||
		""
	);
}

function resolveScalpQuantOpenOutcomeKind(
	result: DirectOpenRankResult,
): ScalpQuantOpenOutcomeKind {
	if (result === "opened") return "opened";
	if (result === "blocked") return "ranking_rejected";
	return "rejected";
}

function createScalpQuantOpenOutcomeReporter(
	signal: Signal,
	recorder: (
		outcome: ScalpQuantOpenOutcome,
	) => void = recordScalpQuantDirectOpenResult,
): (outcome: ScalpQuantOpenOutcomeKind, reasonCode: string) => void {
	const direction =
		normalizeSignalDirection(signal.direction) ||
		directionFromSignalMetadata(signal.metadata || {});
	let reported = false;
	return (outcome, reasonCode) => {
		if (reported) return;
		reported = true;
		if (direction !== "long" && direction !== "short") {
			logger.warn(`短线量化 outcome 缺少有效方向: ${signal.id}`);
			return;
		}
		recorder({
			signalId: signal.id,
			symbol: signal.symbol,
			direction,
			outcome,
			reasonCode,
		});
	};
}

function getForwardExecutionPolicy(
	signal: BridgeSignal,
): ForwardExecutionPolicy {
	const forward = signal.forwardEvaluation || {};
	const decision = String(forward.decision || "").toLowerCase();
	const originalDecision = String(
		forward.originalDecision || decision || "",
	).toLowerCase();
	const rawPolicy = String(forward.executionPolicy || "").toLowerCase();
	const executionPolicy =
		rawPolicy === "block" || decision === "block"
			? "block"
			: rawPolicy === "degrade" ||
					originalDecision === "wait" ||
					decision === "wait"
				? "degrade"
				: "normal";
	const reasonCodes = Array.isArray(forward.reasonCodes)
		? forward.reasonCodes.map((item) => String(item)).filter(Boolean)
		: [];
	const riskFamilies = Array.isArray(forward.riskFamilies)
		? forward.riskFamilies.map((item) => String(item)).filter(Boolean)
		: [];
	return {
		decision,
		originalDecision,
		executionPolicy,
		isBlock: executionPolicy === "block",
		isDegrade: executionPolicy === "degrade",
		reasonCodes,
		riskFamilies,
	};
}

function degradeGradeOnce(grade: string): string {
	if (grade === "S") return "A";
	if (grade === "A") return "B";
	if (grade === "B") return "C";
	return grade;
}

function applyForwardGradePolicy(
	grade: string,
	bridgeSignal: BridgeSignal,
): { effectiveGrade: string; policy: ForwardExecutionPolicy } {
	const policy = getForwardExecutionPolicy(bridgeSignal);
	const riskMetadata = asRecord(bridgeSignal.metadata?._riskFamilies) || {};
	const alreadyAdjusted = Array.isArray(riskMetadata.confidenceAdjusted)
		? riskMetadata.confidenceAdjusted.map((item) => String(item))
		: [];
	const overlapsAdjustedFamily = policy.riskFamilies.some((family) =>
		alreadyAdjusted.includes(family),
	);
	const effectiveGrade =
		policy.isDegrade && !overlapsAdjustedFamily
			? degradeGradeOnce(grade)
			: grade;
	if (effectiveGrade !== bridgeSignal.grade)
		bridgeSignal.grade = effectiveGrade;
	return { effectiveGrade, policy };
}

function getForwardBlockReason(signal: BridgeSignal): string | undefined {
	const policy = getForwardExecutionPolicy(signal);
	const forward = signal.forwardEvaluation || {};
	if (!policy.isBlock) return undefined;
	const reasons = Array.isArray(forward.reasons)
		? forward.reasons.map((item) => String(item)).filter(Boolean)
		: [];
	const detail =
		reasons.length > 0 ? `；原因：${reasons.slice(0, 4).join("；")}` : "";
	return `${signal.forwardSummary || "前瞻评估为 block"}，禁止进入执行链${detail}`;
}

function gradeMeets(grade: string, minGrade: Grade): boolean {
	return (gradeOrder[grade as Grade] || 0) >= gradeOrder[minGrade];
}

function isForwardPassForReview(signal: BridgeSignal): boolean {
	const forward = signal.forwardEvaluation || {};
	const policy = getForwardExecutionPolicy(signal);
	const decision = String(forward.decision || "").toLowerCase();
	return decision === "pass" && !policy.isBlock && !policy.isDegrade;
}

function isOriginalSToEffectiveAReviewPath(
	originalGrade: string,
	effectiveGrade: string,
	signal: BridgeSignal,
): boolean {
	return (
		originalGrade === "S" &&
		effectiveGrade === "A" &&
		isForwardPassForReview(signal)
	);
}

function isGradeBReviewRoute(originalGrade: string, metadata: BridgeSignal["metadata"]): boolean {
	return originalGrade === "B" && metadata?.gateCalibrationGradeMode === "b" && metadata?.gateCalibrationBRoute === "llm";
}

function canEnterLlmReview(
	originalGrade: string,
	effectiveGrade: string,
	cfg: Awaited<ReturnType<typeof loadScannerConfig>>,
	signal: BridgeSignal,
	positionCycleTargetProfile: PositionCycleTargetProfile | null = null,
): boolean {
	if (isGradeBReviewRoute(originalGrade, signal.metadata)) {
		if (effectiveGrade !== "B") return false;
		return positionCycleTargetProfile
			? canEnterPositionCycleLlmReview(effectiveGrade, cfg, signal, positionCycleTargetProfile)
			: gradeMeets(effectiveGrade, cfg.llmTriggerMinGrade);
	}
	if (
		canEnterPositionCycleLlmReview(
			effectiveGrade,
			cfg,
			signal,
			positionCycleTargetProfile,
		)
	) {
		return true;
	}
	if (gradeMeets(effectiveGrade, cfg.llmTriggerMinGrade)) return true;
	if (canEnterShortCycleFallbackReview(effectiveGrade, cfg, signal))
		return true;
	return isOriginalSToEffectiveAReviewPath(
		originalGrade,
		effectiveGrade,
		signal,
	);
}

function canEnterPositionCycleLlmReview(
	effectiveGrade: string,
	cfg: Awaited<ReturnType<typeof loadScannerConfig>>,
	signal: BridgeSignal,
	positionCycleTargetProfile: PositionCycleTargetProfile | null,
): boolean {
	if (!positionCycleTargetProfile) return false;
	const minGrade = cfg.positionCycleLlmMinGrade || "A";
	const minScore = Number(cfg.positionCycleLlmMinScore ?? 86);
	const score = Number(signal.score || 0);
	return (
		gradeMeets(effectiveGrade, minGrade) &&
		Number.isFinite(score) &&
		score >= (Number.isFinite(minScore) ? minScore : 86)
	);
}

function canEnterShortCycleFallbackReview(
	grade: string,
	cfg: Awaited<ReturnType<typeof loadScannerConfig>>,
	signal: BridgeSignal,
): boolean {
	return (
		cfg.shortCycleLlmFallbackEnabled &&
		isShortCycleRiskProfile(inferScannerPositionProfile(signal)) &&
		gradeMeets(grade, "A")
	);
}

function isLlmReviewOnlyPath(
	originalGrade: string,
	effectiveGrade: string,
	cfg: Awaited<ReturnType<typeof loadScannerConfig>>,
	signal: BridgeSignal,
): boolean {
	if (isGradeBReviewRoute(originalGrade, signal.metadata)) return true;
	return shouldForceLlmReviewOnlyForDowngradedSignal({
		originalGrade,
		effectiveGrade,
		forwardPass: isForwardPassForReview(signal),
		riskProfile: inferScannerPositionProfile(signal),
		directOpenEnabled: cfg.directOpenEnabled,
		directOpenMinGrade: cfg.directOpenMinGrade,
		shortCycleFrequencyEnabled: cfg.shortCycleFrequencyEnabled,
		shortCycleFrequencyMode: cfg.shortCycleFrequencyMode,
	});
}

function shouldRunScannerAutoAi(
	originalGrade: string,
	effectiveGrade: string,
	cfg: Awaited<ReturnType<typeof loadScannerConfig>>,
	signal: BridgeSignal,
): boolean {
	if (isLlmReviewOnlyPath(originalGrade, effectiveGrade, cfg, signal))
		return false;
	return cfg.autoEnabled && gradeMeets(signal.grade, cfg.autoMinGrade);
}

function shouldSkipShortCycleLlmFallback(
	cfg: Awaited<ReturnType<typeof loadScannerConfig>>,
	signal: BridgeSignal,
	positionCycleTargetProfile: PositionCycleTargetProfile | null,
): boolean {
	if (positionCycleTargetProfile) return false;
	if (cfg.shortCycleLlmFallbackEnabled) return false;
	return isShortCycleRiskProfile(inferScannerPositionProfile(signal));
}

function shouldRunPreLlmOpenGateForDownstream(params: {
	directOpenResult: DirectOpenRankResult;
	positionCycleTargetProfile: PositionCycleTargetProfile | null;
	scannerAutoAiWillRun: boolean;
	shortCycleLlmFallbackSkipped: boolean;
	canEnterMainLlmReview: boolean;
}): boolean {
	if (params.positionCycleTargetProfile) return false;
	if (params.directOpenResult !== "pass") return false;
	if (params.scannerAutoAiWillRun) return true;
	return !params.shortCycleLlmFallbackSkipped && params.canEnterMainLlmReview;
}

function buildShortCycleLlmFallbackDisabledReason(
	signal: BridgeSignal,
): string {
	const riskProfile = inferScannerPositionProfile(signal);
	const timeframe = getSignalTimeframe(signal.metadata || {}) || "unknown";
	return `短周期信号(${riskProfile}/${timeframe})未启用主LLM兜底；本次只允许直开或扫描端AI处理，等待下一根K线或下个信号`;
}

function parseLlmJson(text: string): any {
	const trimmed = text.trim();
	try {
		return JSON.parse(trimmed);
	} catch {}
	const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
	if (fenced?.[1]) return JSON.parse(fenced[1].trim());
	const objectStart = trimmed.indexOf("{");
	const objectEnd = trimmed.lastIndexOf("}");
	if (objectStart >= 0 && objectEnd > objectStart) {
		return JSON.parse(trimmed.slice(objectStart, objectEnd + 1));
	}
	throw new Error("未找到可解析的 JSON 内容");
}

async function passesLlmHighValueGate(
	signal: BridgeSignal,
	cfg: Awaited<ReturnType<typeof loadScannerConfig>>,
	targetProfile: PositionCycleTargetProfile | null,
	enableRrReview?: boolean,
): Promise<{ ok: boolean; reason: string; retestFloor?: number; readOnly?: boolean }> {
	if (!cfg.llmReviewHighValueOnly)
		return { ok: true, reason: "未启用高价值审查门槛" };
	const forward = signal.forwardEvaluation || {};
	const policy = getForwardExecutionPolicy(signal);
	const decision = String(forward.decision || "").toLowerCase();
	if (!decision) {
		return { ok: true, reason: "未找到前瞻评估，转交 LLM 复核" };
	}
	if (policy.isBlock) {
		return {
			ok: false,
			reason: getForwardBlockReason(signal) || "前瞻评估为 block",
		};
	}
	const win = Number(forward.winProbability || 0);
	const rr = Number(forward.riskReward || 0);
	const uncertainty = typeof forward.uncertainty === "number" ? forward.uncertainty : 1;
	const opportunityReviewEnabled = cfg.llmOpportunityReviewEnabled !== false;
	const opportunityScoreMin = Number.isFinite(cfg.llmOpportunityReviewScoreMin)
		? cfg.llmOpportunityReviewScoreMin
		: 92;
	if (
		opportunityReviewEnabled &&
		signal.grade === "S" &&
		signal.score >= opportunityScoreMin
	) {
		return {
			ok: true,
			reason: `S级高分机会进入 LLM 复核：score=${signal.score.toFixed(1)} >= ${opportunityScoreMin}`,
		};
	}
	if (
		cfg.llmReviewRequireForwardPass &&
		decision !== "pass" &&
		!policy.isDegrade
	) {
		return { ok: false, reason: `前瞻决策不是 pass：${decision || "unknown"}` };
	}
	if (win < cfg.llmReviewMinForwardWinProbability) {
		return {
			ok: false,
			reason: `前瞻胜率 ${win.toFixed(3)} < ${cfg.llmReviewMinForwardWinProbability}`,
		};
	}
	if (rr < cfg.llmReviewMinRiskReward) {
		const retestFloor = rr > 0 && uncertainty <= cfg.llmReviewMaxUncertainty
			? Math.max(1.1, cfg.llmReviewMinRiskReward) : undefined;
		const reason = `风险收益 ${rr.toFixed(2)} < ${cfg.llmReviewMinRiskReward}`;
		if (
			targetProfile && signal.signalId && gradeMeets(signal.grade, "A") &&
			policy.isDegrade && policy.originalDecision === "block" &&
			asRecord(forward.atrInput)?.status === "validated" &&
			Number.isFinite(win) && Number.isFinite(rr) && Number.isFinite(uncertainty) &&
			retestFloor !== undefined && policy.reasonCodes.includes("forward_risk_reward_low") &&
			policy.reasonCodes.every(code => code === "forward_risk_reward_low" || code === "forward_timing_degrade") &&
			(enableRrReview ?? (await getRuntimeString("SCANNER_LLM_RR_READ_ONLY_REVIEW", "false")) === "true")
		) {
			return { ok: true, readOnly: true, reason, retestFloor };
		}
		return {
			ok: false,
			reason,
			retestFloor,
		};
	}
	if (uncertainty > cfg.llmReviewMaxUncertainty) {
		return {
			ok: false,
			reason: `不确定性 ${uncertainty.toFixed(2)} > ${cfg.llmReviewMaxUncertainty}`,
		};
	}
	return { ok: true, reason: "达到 LLM 高价值审查门槛" };
}

function reserveScannerReviewSlot(window: {start: number; count: number}, duration: number, limit: number, now = Date.now()) {
	if (now - window.start >= duration) {
		window.start = now;
		window.count = 0;
	}
	if (window.count >= limit) return undefined;
	window.count++;
	const start = window.start;
	let released = false;
	return () => {
		if (!released && window.start === start) window.count--;
		released = true;
	};
}

async function isRuntimeEnabled(
	key: string,
	defaultValue = true,
): Promise<boolean> {
	const fallback = defaultValue ? "true" : "false";
	const value = String(
		(await getRuntimeString(key, fallback)) || fallback,
	).toLowerCase();
	return (
		value !== "false" && value !== "0" && value !== "no" && value !== "off"
	);
}

// TRX and AVAX also end in X. Only override the legacy suffix heuristic
// for positively identified perpetuals from the portfolio scanner.
function portfolioEquitySignal(signal: Signal) {
	return signal.metadata?.assetClass === "tokenized_equity_spot" ||
		(signal.marketData?.assetClass !== "crypto_perp" && !!getTokenizedSignalSymbol(signal));
}

function getTokenizedSignalSymbol(signal: Signal): string | undefined {
	const marketData = signal.marketData || {};
	const rawSymbol = String(signal.symbol || marketData.symbol || "");
	const assetClass = String(
		marketData.assetClass || signal.metadata?.assetClass || "",
	);
	if (assetClass === "tokenized_equity_spot" || /x$/i.test(rawSymbol)) {
		const symbol = normalizeTokenizedEquitySymbol(rawSymbol);
		return symbol || undefined;
	}
	return undefined;
}

async function tryTokenizedEquityAutoPaper(params: {
	signal: Signal;
	bridgeSignal: BridgeSignal;
	side: DirectSide;
	grade: string;
}): Promise<"handled" | "pass"> {
	const symbol = getTokenizedSignalSymbol(params.signal);
	if (!symbol) return "pass";
	const policy = await getTokenizedEquityAutoPolicy();
	const score = Number(params.bridgeSignal.score || 0);
	const signalId = String(params.signal.id || "");
	const record = async (
		reasonCode: string,
		reason: string,
		route = "blocked",
		extra: {
			lastAction?: string;
			cooldownUntil?: string;
			lastBuyAt?: string;
			metadata?: Record<string, unknown>;
		} = {},
	) => {
		recordSignalAttribution({
			symbol,
			grade: params.grade,
			score,
			route,
			reasonCode,
			reason,
		});
		await recordTokenizedEquityAutoState({
			symbol,
			lastSignalId: signalId,
			lastAction: extra.lastAction || route,
			lastReasonCode: reasonCode,
			lastReason: reason,
			cooldownUntil: extra.cooldownUntil,
			lastBuyAt: extra.lastBuyAt,
			metadata: {
				grade: params.grade,
				score,
				side: params.side,
				route,
				triggerPrice: params.bridgeSignal.triggerPrice,
				...(extra.metadata || {}),
			},
		}).catch((error) => {
			logger.warn(
				`代币化股票自动状态写入失败：${symbol} ${errorMessage(error)}`,
			);
		});
	};

	if (!policy.watchlist.includes(symbol)) {
		await record(
			"tokenized_auto_not_watchlisted",
			"代币化股票不在自动 watchlist",
			"ignored",
			{
				lastAction: "not_watchlisted",
			},
		);
		await markSignalAsProcessed(params.signal.id).catch(() => {});
		return "handled";
	}
	if (!policy.enabled) {
		await record(
			"tokenized_auto_risk_block",
			"TOKENIZED_EQUITY_AUTO_PAPER_ENABLED 未启用",
			"ignored",
			{ lastAction: "disabled" },
		);
		await markSignalAsProcessed(params.signal.id).catch(() => {});
		return "handled";
	}
	if (!gradeMeetsTokenizedAutoMin(params.grade, policy.minGrade)) {
		await record(
			"tokenized_auto_risk_block",
			`信号等级低于自动影子门槛 ${policy.minGrade}`,
			"blocked",
			{ lastAction: "grade_block" },
		);
		await markSignalAsProcessed(params.signal.id).catch(() => {});
		return "handled";
	}
	if (params.side !== "long") {
		await record(
			"tokenized_auto_risk_block",
			"代币化股票现货自动执行只允许 long 方向",
			"blocked",
			{ lastAction: "direction_block" },
		);
		await markSignalAsProcessed(params.signal.id).catch(() => {});
		return "handled";
	}

	const now = Date.now();
	const cooldownMs = Math.max(1, policy.cooldownMinutes) * 60_000;
	const autoState = await getTokenizedEquityAutoState(symbol).catch(
		() => undefined,
	);
	const cooldownUntilMs = Date.parse(autoState?.cooldownUntil || "");
	if (Number.isFinite(cooldownUntilMs) && cooldownUntilMs > now) {
		const remainMinutes = Math.ceil((cooldownUntilMs - now) / 60_000);
		await record(
			"tokenized_auto_cooldown",
			`自动影子买入冷却中，剩余约 ${remainMinutes} 分钟`,
			"blocked",
			{
				lastAction: "cooldown",
				cooldownUntil: autoState?.cooldownUntil,
			},
		);
		await markSignalAsProcessed(params.signal.id).catch(() => {});
		return "handled";
	}

	const health = (await getTokenizedEquityHealth(symbol))[0];
	if (!health?.allowedForAutoPaper) {
		const reasons = health?.reasons?.length
			? health.reasons.join("; ")
			: "代币化股票健康检查未通过";
		const reasonCode = /参考价|reference/i.test(reasons)
			? "tokenized_auto_reference_stale"
			: "tokenized_auto_risk_block";
		await record(reasonCode, reasons, "blocked", {
			lastAction: "risk_block",
			metadata: { health },
		});
		await markSignalAsProcessed(params.signal.id).catch(() => {});
		return "handled";
	}

	const state = await getPaperTradingState({ tradesLimit: 0 });
	const amountUsdt = Math.min(
		Math.max(0, Number(policy.maxOrderUsdt || 0)),
		Math.max(0, Number(state.equity || state.initialBalance || 0)) *
			Math.max(0, Number(policy.positionPct || 0)),
	);
	if (!(amountUsdt > 0)) {
		await record(
			"tokenized_auto_risk_block",
			"自动影子买入金额为 0",
			"blocked",
			{
				lastAction: "amount_block",
			},
		);
		await markSignalAsProcessed(params.signal.id).catch(() => {});
		return "handled";
	}

	try {
		await buyTokenizedEquityPaper({
			symbol,
			amountUsdt,
			strategy: "balanced",
			source: "scanner_tokenized_equity_auto",
			grade: params.grade,
			reason: "Scanner S 级代币化股票信号自动影子买入",
			idempotencyKey: params.signal.id,
			auto: true,
			metadata: {
				signalId: params.signal.id,
				score,
				filters: params.bridgeSignal.filters,
				triggerPrice: params.bridgeSignal.triggerPrice,
				health,
			},
		});
		const lastBuyAt = new Date(now).toISOString();
		const cooldownUntil = new Date(now + cooldownMs).toISOString();
		await record(
			"tokenized_auto_paper_success",
			`自动影子买入 ${amountUsdt.toFixed(2)} USDT`,
			"tokenized_auto_paper",
			{
				lastAction: "buy_success",
				cooldownUntil,
				lastBuyAt,
				metadata: { amountUsdt, health },
			},
		);
		await markSignalAsProcessed(params.signal.id).catch(() => {});
		return "handled";
	} catch (error) {
		await record(
			"tokenized_auto_risk_block",
			error instanceof Error ? error.message : String(error),
			"blocked",
			{ lastAction: "buy_failed" },
		);
		await markSignalAsProcessed(params.signal.id).catch(() => {});
		return "handled";
	}
}

type ScannerOpenPlan = {
	leverage: number;
	amountUsdt: number;
	totalBalance: number;
	positionPercent: number;
	forwardWasWait: boolean;
};

function normalizePositiveFinite(value: unknown, fallback: number): number {
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function resolveScannerOpenPlanCaps(
	cfg: Pick<
		Awaited<ReturnType<typeof loadScannerConfig>>,
		| "directOpenMaxLeverage"
		| "directOpenMaxPositionPercent"
		| "scalpRiskMaxLeverage"
		| "scalpRiskMaxPositionPercent"
	>,
	signal: BridgeSignal,
): {
	configuredMaxLeverage: number;
	configuredMaxPositionPercent: number;
	appliedRiskProfile: PositionRiskProfile;
} {
	const appliedRiskProfile = inferScannerPositionProfile(signal);
	const directMaxLeverage = normalizePositiveFinite(
		cfg.directOpenMaxLeverage,
		10,
	);
	const directMaxPositionPercent = normalizePositiveFinite(
		cfg.directOpenMaxPositionPercent,
		0.18,
	);
	if (appliedRiskProfile !== "scalp") {
		return {
			configuredMaxLeverage: directMaxLeverage,
			configuredMaxPositionPercent: directMaxPositionPercent,
			appliedRiskProfile,
		};
	}
	const scalpMaxLeverage = Math.min(
		directMaxLeverage,
		normalizePositiveFinite(cfg.scalpRiskMaxLeverage, 3),
	);
	const scalpMaxPositionPercent = Math.min(
		directMaxPositionPercent,
		normalizePositiveFinite(cfg.scalpRiskMaxPositionPercent, 0.04),
	);
	if (isScalpQuantBootstrapCandidate(signal) || signal.metadata?._scalpTestnetValidation === true) {
		return {
			configuredMaxLeverage: Math.min(2, scalpMaxLeverage),
			configuredMaxPositionPercent: Math.min(0.01, scalpMaxPositionPercent),
			appliedRiskProfile,
		};
	}
	return {
		configuredMaxLeverage: scalpMaxLeverage,
		configuredMaxPositionPercent: scalpMaxPositionPercent,
		appliedRiskProfile,
	};
}

async function simulateExecutablePaperCandidate(params: {
	symbol: string;
	side: DirectSide;
	signal: BridgeSignal;
	cfg?: Awaited<ReturnType<typeof loadScannerConfig>>;
	source?: string;
	route: string;
	reason: string;
	rankScore?: number;
	plannedLeverage?: number;
	plannedAmountUsdt?: number;
}) {
	if (params.side !== "long" && params.side !== "short") return;
	try {
		let plannedLeverage = params.plannedLeverage;
		let plannedAmountUsdt = params.plannedAmountUsdt;
		if (
			!Number.isFinite(Number(plannedLeverage)) ||
			!Number.isFinite(Number(plannedAmountUsdt))
		) {
			const cfg = params.cfg || (await loadScannerConfig());
			const plan = await buildScannerOpenPlan(
				cfg,
				params.symbol,
				String(params.signal.grade || "A"),
				params.signal,
			);
			plannedLeverage = Number.isFinite(Number(plannedLeverage))
				? plannedLeverage
				: plan.leverage;
			plannedAmountUsdt = Number.isFinite(Number(plannedAmountUsdt))
				? plannedAmountUsdt
				: plan.amountUsdt;
		}
		await simulatePaperSignal({
			symbol: params.symbol,
			side: params.side,
			price: params.signal.triggerPrice,
			source: params.source || "scanner:executable_candidate",
			route: params.route,
			grade: String(params.signal.grade || "A"),
			rankScore: params.rankScore,
			reason: params.reason,
			plannedLeverage,
			plannedAmountUsdt,
			metadata: buildExecutablePaperMetadata(params.signal),
		});
	} catch (error) {
		logger.warn(
			`影子账户记录最终执行候选失败：${params.symbol} ${errorMessage(error)}`,
		);
	}
}

async function buildScannerOpenPlan(
	cfg: Awaited<ReturnType<typeof loadScannerConfig>>,
	symbol: string,
	grade: string,
	signal: BridgeSignal,
): Promise<ScannerOpenPlan> {
	const account = await createExchangeClient().getFuturesAccount();
	const unrealisedPnl = Number.parseFloat(account.unrealisedPnl || "0");
	const totalBalance = Number.parseFloat(account.total || "0") + unrealisedPnl;
	if (!Number.isFinite(totalBalance) || totalBalance <= 0) {
		throw new Error("scanner_equity_invalid");
	}
	const openPlanCaps = resolveScannerOpenPlanCaps(cfg, signal);
	const directOpenLimits = await resolveDirectOpenLimits({
		symbol,
		configuredMaxLeverage: openPlanCaps.configuredMaxLeverage,
		configuredMaxPositionPercent: openPlanCaps.configuredMaxPositionPercent,
	});
	const leverageCap = Math.max(
		1,
		Math.min(directOpenLimits.maxLeverage, RISK_PARAMS.MAX_LEVERAGE),
	);
	const levSuggest = Math.min(
		leverageCap,
		getStrategyParams("scanner-driven").leverageMax,
	);
	const leverage = Math.max(1, levSuggest);
	const forwardWasWait = getForwardExecutionPolicy(signal).isDegrade;
	const executionAdjustments =
		asRecord(signal.metadata?._executionAdjustments) || {};
	const sizingMultiplierRaw = Number(
		executionAdjustments.sizingMultiplier || 1,
	);
	const sizingMultiplier =
		Number.isFinite(sizingMultiplierRaw) && sizingMultiplierRaw > 0
			? Math.min(1, sizingMultiplierRaw)
			: 1;
	const gradePositionPercent = await getRuntimeNumber(
		forwardWasWait
			? "SCANNER_DIRECT_OPEN_WAIT_POSITION_PERCENT"
			: grade === "S"
				? "SCANNER_DIRECT_OPEN_S_POSITION_PERCENT"
				: "SCANNER_DIRECT_OPEN_A_POSITION_PERCENT",
		forwardWasWait ? 0.04 : grade === "S" ? 0.08 : 0.05,
	);
	const positionPercent = Math.min(
		Math.max(gradePositionPercent, 0),
		Math.min(Math.max(directOpenLimits.maxPositionPercent, 0), 0.18),
	);
	const amountUsdt = totalBalance * positionPercent * sizingMultiplier;
	if (!Number.isFinite(amountUsdt) || amountUsdt <= 0) throw new Error("scanner_margin_budget_invalid");
	return {
		leverage,
		amountUsdt,
		totalBalance,
		positionPercent,
		forwardWasWait,
	};
}

async function checkPreLlmOpenGate(
	symbol: string,
	side: DirectSide,
	cfg: Awaited<ReturnType<typeof loadScannerConfig>>,
	grade: string,
	signal: BridgeSignal,
): Promise<{ ok: boolean; reason: string }> {
	if (!(await isRuntimeEnabled("SCANNER_PRE_LLM_OPEN_GATE_ENABLED", true))) {
		return { ok: true, reason: "未启用 LLM 前开仓预检" };
	}
	if (side !== "long" && side !== "short") {
		return { ok: false, reason: "信号方向不明确，阻止进入 LLM 决策" };
	}

	const plan = await buildScannerOpenPlan(cfg, symbol, grade, signal);
	const leverageOverride = Number.parseFloat(
		await getRuntimeString("SCANNER_PRE_LLM_GATE_LEVERAGE", ""),
	);
	const amountOverride = Number.parseFloat(
		await getRuntimeString("SCANNER_PRE_LLM_GATE_AMOUNT_USDT", ""),
	);
	const leverage = Number.isFinite(leverageOverride)
		? Math.max(
				1,
				Math.min(
					Math.floor(leverageOverride),
					cfg.directOpenMaxLeverage,
					RISK_PARAMS.MAX_LEVERAGE,
				),
			)
		: plan.leverage;
	const amountUsdt = Number.isFinite(amountOverride)
		? Math.max(10, amountOverride)
		: plan.amountUsdt;
	const riskProfile = inferScannerPositionProfile(signal);
	const planLabel =
		Number.isFinite(leverageOverride) || Number.isFinite(amountOverride)
			? "预检覆盖"
			: "Scanner计划";
	const check = await precheckOpenPosition({
		symbol,
		side,
		leverage,
		amountUsdt,
		riskProfile,
		timeHorizon: riskProfile,
	});
	if (check.ok) return { ok: true, reason: "LLM 前开仓预检通过" };

	const blockers = Array.isArray(check.blockers)
		? check.blockers.filter(Boolean)
		: [];
	const reason =
		blockers.length > 0 ? blockers.join("；") : "LLM 前开仓预检未通过";
	return {
		ok: false,
		reason: `${reason}（${planLabel} ${side} ${riskProfile} ${leverage}x ${amountUsdt.toFixed(0)}USDT，净值${plan.totalBalance.toFixed(0)}USDT，Scanner仓位${(plan.positionPercent * 100).toFixed(1)}%）`,
	};
}

function takeAutoRateSlot(limit: number): boolean {
	const now = Date.now();
	if (now - autoRateWindow.start >= 60_000) {
		autoRateWindow.start = now;
		autoRateWindow.count = 0;
	}
	if (autoRateWindow.count >= limit) return false;
	autoRateWindow.count++;
	return true;
}

async function refreshBridgeConfig() {
	const cfg = await loadScannerConfig();
	bridgeMinGrade = cfg.bridgeMinGrade;
	llmMaxPerMinute = Number(cfg.llmTriggerMaxPerMinute || 10);
}

async function ensureSymbolTradable(rawSymbol: string): Promise<string | null> {
	const base = normalizeSymbol(rawSymbol);
	if (!base) return null;

	try {
		registerDiscoveredSymbol(base);
	} catch {}

	const allowed = await isSymbolAllowed(base).catch(() => false);
	if (!allowed) {
		const mode = await getSymbolFilterMode().catch(() => "whitelist" as const);
		if (mode === "whitelist") {
			logger.warn(`信号币种不在白名单，已忽略：${rawSymbol}（基础=${base}）`);
		} else {
			logger.warn(`信号币种在黑名单中，已忽略：${rawSymbol}（基础=${base}）`);
		}
		return null;
	}

	try {
		await createExchangeClient().getFuturesTicker(`${base}_USDT`);
	} catch {
		logger.warn(`交易所不存在该合约，跳过触发：${base}_USDT`);
		try {
			const mode = await getSymbolFilterMode();
			if (mode === "blacklist") await addToBlacklist(base);
		} catch {}
		return null;
	}

	return base;
}

const bridgeBlockedDecisionDedupe = new Map<string, number>();
const CORE_REFLECTION_FILTERS = new Set([
	"momentum_surge",
	"macd_cross",
	"breakout",
	"bollinger_squeeze_breakout",
	"trend_channel",
	"ma_alignment",
	"candle_pattern",
	"divergence",
	"rsi_extreme",
	"open_interest_anomaly",
]);
const LIQUIDITY_REFLECTION_FILTERS = new Set([
	"depth_quality",
	"spread_quality",
	"volume_ratio",
	"orderbook_imbalance",
]);

type ReflectionGateDecision = {
	action: "pass" | "degrade" | "block";
	reason?: string;
	reasonCode?: string;
	riskFamilies?: string[];
	preserveGrade?: boolean;
	sizingMultiplier?: number;
};

let reflectionSummaryCache: {
	loadedAt: number;
	summary: SignalReflectionSummary;
} | null = null;

async function getCachedReflectionSummary(): Promise<SignalReflectionSummary> {
	const now = Date.now();
	if (
		reflectionSummaryCache &&
		now - reflectionSummaryCache.loadedAt < 5 * 60_000
	) {
		return reflectionSummaryCache.summary;
	}
	const summary = await getSignalReflectionSummary(1000);
	reflectionSummaryCache = { loadedAt: now, summary };
	return summary;
}

function findWeakReflectionBucket(params: {
	summary: SignalReflectionSummary;
	symbol: string;
	filters: string[];
	regime: string;
	minSamples: number;
	minAccuracy: number;
}): {
	dimension: string;
	key: string;
	evaluated: number;
	accuracy: number;
	riskFamily: string;
} | null {
	const weakFromChecks = (
		checks: Array<{
			dimension: string;
			key: string;
			bucket?: { evaluated: number; accuracy: number };
			riskFamily: string;
		}>,
	) => {
		for (const item of checks) {
			const evaluated = Number(item.bucket?.evaluated || 0);
			const accuracy = Number(item.bucket?.accuracy || 0);
			if (evaluated >= params.minSamples && accuracy < params.minAccuracy) {
				return {
					dimension: item.dimension,
					key: item.key,
					evaluated,
					accuracy,
					riskFamily: item.riskFamily,
				};
			}
		}
		return null;
	};
	const checks: Array<{
		dimension: string;
		key: string;
		bucket?: { evaluated: number; accuracy: number };
	}> = [
		{
			dimension: "symbol",
			key: params.symbol,
			bucket: params.summary.bySymbol?.[params.symbol],
		},
		{
			dimension: "regime",
			key: params.regime,
			bucket: params.summary.byRegime?.[params.regime],
		},
	];
	const contextWeak = weakFromChecks(
		checks.map((item) => ({ ...item, riskFamily: "statistical_context" })),
	);
	if (contextWeak) return contextWeak;

	const coreChecks: Array<{
		dimension: string;
		key: string;
		bucket?: { evaluated: number; accuracy: number };
		riskFamily: string;
	}> = [];
	const liquidityChecks: Array<{
		dimension: string;
		key: string;
		bucket?: { evaluated: number; accuracy: number };
		riskFamily: string;
	}> = [];
	for (const filter of params.filters) {
		const item = {
			dimension: "filter",
			key: filter,
			bucket: params.summary.byFilter?.[filter],
			riskFamily: LIQUIDITY_REFLECTION_FILTERS.has(filter)
				? "liquidity"
				: "signal_quality",
		};
		if (LIQUIDITY_REFLECTION_FILTERS.has(filter)) liquidityChecks.push(item);
		else if (CORE_REFLECTION_FILTERS.has(filter)) coreChecks.push(item);
		else coreChecks.push(item);
	}
	return weakFromChecks(coreChecks) || weakFromChecks(liquidityChecks);
}

function inferBridgeSignalRegime(bridgeSignal: BridgeSignal): string {
	const metadata = bridgeSignal.metadata as Record<string, any>;
	return String(
		bridgeSignal.forwardEvaluation?.regime ||
			metadata?.forwardEvaluation?.regime ||
			metadata?.regime ||
			metadata?.regimeDetection?.regime ||
			"unknown",
	);
}

async function evaluateReflectionGate(
	symbol: string,
	grade: string,
	bridgeSignal: BridgeSignal,
	cfg: Awaited<ReturnType<typeof loadScannerConfig>>,
): Promise<ReflectionGateDecision> {
	if (!cfg.reflectionGateEnabled) return { action: "pass" };
	const minSamples = Math.max(
		1,
		Math.floor(Number(cfg.reflectionMinSamples || 8)),
	);
	const minAccuracy = Math.max(
		0,
		Math.min(1, Number(cfg.reflectionMinAccuracy || 0.38)),
	);
	const regime = inferBridgeSignalRegime(bridgeSignal);
	const summary = await getCachedReflectionSummary();
	const weak = findWeakReflectionBucket({
		summary,
		symbol,
		filters: bridgeSignal.filters,
		regime,
		minSamples,
		minAccuracy,
	});
	if (!weak) return { action: "pass" };
	const reason = `Reflection 后验偏弱：${weak.dimension}=${weak.key} 样本=${weak.evaluated} 命中率=${(weak.accuracy * 100).toFixed(1)}% < ${(minAccuracy * 100).toFixed(1)}%`;
	if (weak.riskFamily === "liquidity") {
		return {
			action: "degrade",
			reason: `${reason}；流动性族仅降低仓位/杠杆，不直接压低信号等级`,
			reasonCode: "reflection_gate_liquidity_degrade",
			riskFamilies: ["liquidity"],
			preserveGrade: true,
			sizingMultiplier: 0.7,
		};
	}
	const configuredAction =
		cfg.reflectionAction === "block" ? "block" : "degrade";
	if (grade === "S" && configuredAction === "block") {
		return {
			action: "degrade",
			reason,
			reasonCode: "reflection_gate_degrade_s",
			riskFamilies: [weak.riskFamily],
		};
	}
	return {
		action: configuredAction,
		reason,
		reasonCode:
			configuredAction === "block"
				? "reflection_gate_block"
				: "reflection_gate_degrade",
		riskFamilies: [weak.riskFamily],
	};
}

async function recordBridgeBlockedDecision(input: {
	symbol: string;
	side?: string;
	grade: string;
	score: number;
	reasonCode: string;
	reason: string;
	signal: BridgeSignal;
}) {
	const key = `${input.symbol}|${input.reasonCode}|${input.reason}`;
	const now = Date.now();
	const last = bridgeBlockedDecisionDedupe.get(key) || 0;
	if (now - last < 5 * 60 * 1000) return;
	bridgeBlockedDecisionDedupe.set(key, now);
	try {
		await dbClient.execute({
			sql: `INSERT INTO agent_decisions
              (timestamp, iteration, market_analysis, decision, actions_taken, account_value, positions_count)
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
			args: [
				getChinaTimeISO(),
				0,
				JSON.stringify({
					source: "scanner:bridge",
					signal: input.signal,
					reasonCode: input.reasonCode,
				}),
				`Scanner 信号被拦截：${input.symbol} ${input.side || "unknown"}，${input.reason}`,
				JSON.stringify([
					{
						step: 0,
						toolName: "scannerSignalBlocker",
						input: {
							symbol: input.symbol,
							side: input.side,
							grade: input.grade,
							score: input.score,
						},
						output: { reasonCode: input.reasonCode, reason: input.reason },
						isError: false,
					},
				]),
				0,
				0,
			],
		});
	} catch (error) {
		logger.warn(`记录Scanner桥接拦截决策失败: ${errorMessage(error)}`);
	}
}

function emitAiTerminal(symbol: string, details: string, signal: BridgeSignal) {
	try {
		scannerEventBus.emit("ai:terminal", {
			terminalId: "0-892",
			type: "trigger",
			payload: { symbol, details, signal, createdAt: getChinaTimeISO() },
		});
	} catch {}
}

function reserveCandleTrigger(
	symbol: string,
	side: DirectSide,
	signalTimestamp: number | string | undefined,
	bridgeSignal: BridgeSignal,
): CandleTriggerReservation | undefined {
	const tf = getSignalTimeframe(bridgeSignal.metadata || {});
	const tfMs = tfToMs(tf);
	const ts =
		(Number(bridgeSignal.metadata?.entryBarClosedAtMs) > 0 ? Number(bridgeSignal.metadata?.entryBarClosedAtMs) - 1 : 0) ||
		Number(signalTimestamp) ||
		Date.parse(String(signalTimestamp || "")) ||
		Date.now();
	const slot = Math.floor(ts / tfMs);
	const sideKey = side === "long" || side === "short" ? side : "unknown";
	const key = `${symbol}|${tf || "5m"}|${sideKey}`;
	const lastSlot = perCandleTriggerMap.get(key);
	if (lastSlot !== undefined && lastSlot === slot) {
		logger.info(
			`每根 K 线一次策略生效：${symbol} ${sideKey} (${tf || "5m"}) 当前槽位已触发，跳过本次桥接`,
		);
		return undefined;
	}
	perCandleTriggerMap.set(key, slot);
	return { key, slot };
}

function releaseCandleTrigger(
	reservation: CandleTriggerReservation | undefined,
) {
	if (!reservation) return;
	if (perCandleTriggerMap.get(reservation.key) === reservation.slot) {
		perCandleTriggerMap.delete(reservation.key);
	}
}

async function finishBridgeSignal(params: {
	signal: Signal;
	symbol: string;
	grade: string;
	effectiveGrade?: string;
	score: number;
	route: string;
	reasonCode: string;
	reason: string;
	side?: DirectSide;
	bridgeSignal?: BridgeSignal;
	accepted?: boolean;
	candleReservation?: CandleTriggerReservation;
	releaseReservation?: boolean;
	recordAttribution?: boolean;
	markProcessed?: boolean;
}) {
	if (params.recordAttribution !== false) {
		recordSignalAttribution({
			signalId: params.signal.id,
			side: params.side || undefined,
			symbol: params.symbol,
			grade: params.effectiveGrade || params.grade,
			score: params.score,
			route: params.route,
			reasonCode: params.reasonCode,
			reason: params.reason,
		});
	}
	if (params.releaseReservation) releaseCandleTrigger(params.candleReservation);
	const policy = params.bridgeSignal
		? getForwardExecutionPolicy(params.bridgeSignal)
		: undefined;
	const terminal: ScannerBridgeTerminalEvent = {
		signalId: params.signal.id,
		symbol: params.symbol,
		grade: params.grade,
		effectiveGrade: params.effectiveGrade,
		direction:
			params.side === "long" || params.side === "short"
				? params.side
				: params.signal.direction === "long" || params.signal.direction === "short" ? params.signal.direction : undefined,
		route: params.route,
		reasonCode: params.reasonCode,
		accepted: params.accepted === true,
		createdAt: getChinaTimeISO(),
		candleKey: params.candleReservation?.key,
		forwardOriginalDecision: policy?.originalDecision,
		executionPolicy: policy?.executionPolicy,
		riskFamilies: policy?.riskFamilies,
	};
	await recordBridgeTerminal(dbClient, terminal);
	try { scannerEventBus.emit("scanner:bridge_terminal", terminal); }
	catch (error) { logger.warn(`桥接终态已落库，监听器通知失败，保留证据供对账: ${errorMessage(error)}`); }
	if (params.markProcessed !== false) {
		await markSignalAsProcessed(params.signal.id).catch(() => {});
	}
}

async function passesDirectOpenEntryWindow(
	symbol: string,
	side: "long" | "short",
	signal: BridgeSignal,
): Promise<boolean> {
	const triggerPrice = Number(signal.triggerPrice || 0);
	if (!Number.isFinite(triggerPrice) || triggerPrice <= 0) {
		logger.warn(`直接开仓缺少有效信号触发价，改为 LLM 决策桥接：${symbol}`);
		return false;
	}

	try {
		const ticker = await createExchangeClient().getFuturesTicker(
			`${symbol}_USDT`,
		);
		const currentPrice = Number.parseFloat(
			String(ticker.last || ticker.markPrice || "0"),
		);
		if (!Number.isFinite(currentPrice) || currentPrice <= 0) {
			logger.warn(
				`直接开仓入场窗口校验无法获取有效现价，改为 LLM 决策桥接：${symbol}`,
			);
			return false;
		}

		const priceDeviationPct =
			((currentPrice - triggerPrice) / triggerPrice) * 100;
		const deviationAbs = Math.abs(priceDeviationPct);
		const isAdverse =
			(side === "long" && priceDeviationPct > 0) ||
			(side === "short" && priceDeviationPct < 0);
		const warnPct = await getRuntimeNumber(
			"OPEN_SLIPPAGE_WARN_PERCENT",
			Number.parseFloat(
				String(process.env.OPEN_SLIPPAGE_WARN_PERCENT ?? "2"),
			) || 2,
		);
		const rollbackPct = await getRuntimeNumber(
			"OPEN_SLIPPAGE_ROLLBACK_PERCENT",
			Number.parseFloat(
				String(process.env.OPEN_SLIPPAGE_ROLLBACK_PERCENT ?? "0"),
			) || 0,
		);
		const hardThreshold = rollbackPct > 0 ? rollbackPct : warnPct;

		if (isAdverse && deviationAbs >= hardThreshold) {
			logger.warn(
				`直接开仓入场窗口未通过：${symbol} ${side} 信号价=${triggerPrice.toFixed(6)} 当前价=${currentPrice.toFixed(6)} 不利偏离=${priceDeviationPct.toFixed(2)}%，阈值=${hardThreshold}%`,
			);
			return false;
		}

		if (deviationAbs >= warnPct) {
			logger.info(
				`直接开仓入场窗口通过：${symbol} ${side} 信号价=${triggerPrice.toFixed(6)} 当前价=${currentPrice.toFixed(6)} 偏离=${priceDeviationPct.toFixed(2)}%`,
			);
		}
		return true;
	} catch (error: unknown) {
		logger.warn(
			`直接开仓入场窗口校验异常，改为 LLM 决策桥接：${symbol} ${errorMessage(error)}`,
		);
		return false;
	}
}

export function shouldApplyDirectOpenPaperPerformanceGuard(
 signal: BridgeSignal,
 cfg: Pick<Awaited<ReturnType<typeof loadScannerConfig>>, "directOpenPerformanceGuardEnabled" | "scalpPaperValidationEnabled">,
): boolean {
 const approvedStrictBypass = cfg.scalpPaperValidationEnabled === false &&
  signal.metadata?.scalpDirectValidationMode === "paper_validation_disabled" &&
  isStrictScalpQuantValidationCandidate(signal);
 return cfg.directOpenPerformanceGuardEnabled === true && !approvedStrictBypass;
}

async function tryDirectOpen(
	symbol: string,
	side: DirectSide,
	signal: BridgeSignal,
	paperContext?: {
		rankScore?: number;
		reason?: string;
		bypassDirectOpenEnabled?: boolean;
	},
): Promise<boolean> {
	if (!(await isScannerBridgeExecutionActive())) {
		recordInactiveDirectOpenBlock(symbol, signal);
		logger.info(`Scanner 桥接未激活，拒绝直开: ${symbol}`);
		return false;
	}
	const cfg = await loadScannerConfig();
	const grade = String(signal.grade || "");
	const riskProfile = inferScannerPositionProfile(signal);
	const frequencyPolicy = await resolveDirectOpenFrequencyPolicy(
		cfg,
		riskProfile,
	);
	if (
		!paperContext?.bypassDirectOpenEnabled &&
		!shouldAttemptNormalDirectOpen(cfg)
	) {
		return false;
	}
	if (
		!gradeMeetsDirectOpenPolicy(
			grade,
			frequencyPolicy.effectiveDirectOpenMinGrade,
		)
	) {
		recordDirectOpenMinGradeAttribution({
			symbol,
			grade,
			score: signal.score,
			frequencyPolicy,
		});
		return false;
	}

	if (cfg.directOpenRequireDirection && side !== "long" && side !== "short") {
		logger.warn(
			`直接开仓要求明确方向，但信号未能推断：${symbol}，已转交 LLM 决策`,
		);
		return false;
	}

	const forwardBlockReason = getForwardBlockReason(signal);
	if (forwardBlockReason) {
		recordSignalAttribution({
			symbol,
			grade,
			score: signal.score,
			route: "blocked",
			reasonCode: "direct_open_forward_block",
			reason: forwardBlockReason,
		});
		logger.warn(
			`前瞻评估阻止直接开仓：${symbol} ${side || "unknown"}，${forwardBlockReason}`,
		);
		return false;
	}
	const regimeGuard = evaluateDirectOpenRegimeGuard({
		regime: inferBridgeSignalRegime(signal),
		blockedRegimes: cfg.directOpenBlockedRegimes,
		configSource: cfg.directOpenBlockedRegimesSource,
		riskProfile,
	});
	if (!regimeGuard.allowed) {
		const reason = `市场状态 ${regimeGuard.regime} 禁止 Scanner 自动直开，已转入影子盘或 LLM 路径`;
		recordSignalAttribution({
			signalId: signal.signalId,
			symbol,
			side: side || undefined,
			grade,
			score: signal.score,
			route: "blocked",
			reasonCode: regimeGuard.reasonCode,
			reason,
			metadata: {
				regime: regimeGuard.regime,
				configSource: regimeGuard.configSource,
				riskProfile,
			},
		});
		logger.warn(`${reason}: ${symbol} ${side || "unknown"}`);
		return false;
	}
	if (shouldApplyDirectOpenPaperPerformanceGuard(signal, cfg)) {
		try {
			const performanceSamples =
				await getPaperTradingClosedPerformanceSamples(500);
			const segment = {
				symbol,
				side: side || "unknown",
				riskProfile,
			};
			const performance = evaluateSegmentLossPressure({
				netPnls: selectSegmentNetPnls(performanceSamples, segment),
				minSamples: cfg.directOpenPerformanceMinSamples,
				windowSize: cfg.directOpenPerformanceWindowSize,
				maxConsecutiveLosses:
					cfg.directOpenPerformanceMaxConsecutiveLosses,
				minProfitFactor: cfg.directOpenPerformanceMinProfitFactor,
			});
			if (performance.blocked) {
				const reason = `分段历史表现触发亏损压力保护：${symbol} ${segment.side} ${riskProfile}`;
				recordSignalAttribution({
					signalId: signal.signalId,
					symbol,
					side: side || undefined,
					grade,
					score: signal.score,
					route: "blocked",
					reasonCode: "scanner_direct_open_segment_loss_pressure",
					reason,
					metadata: { segment, ...performance },
				});
				logger.warn(reason);
				return false;
			}
		} catch (error) {
			const reason = `分段历史表现读取失败，保守阻止 Scanner 自动直开：${symbol}`;
			recordSignalAttribution({
				signalId: signal.signalId,
				symbol,
				side: side || undefined,
				grade,
				score: signal.score,
				route: "blocked",
				reasonCode: "performance_guard_unavailable",
				reason,
				metadata: {
					riskProfile,
					error: error instanceof Error ? error.message : String(error),
				},
			});
			logger.error(reason, error);
			return false;
		}
	}

	const now = Date.now();
	if (now - directOpenRateWindow.start >= 60_000) {
		directOpenRateWindow.start = now;
		directOpenRateWindow.count = 0;
	}
	if (directOpenRateWindow.count >= frequencyPolicy.rateLimitPerMinute) {
		recordSignalAttribution({
			symbol,
			grade,
			score: signal.score,
			route: "blocked",
			reasonCode: frequencyPolicy.lossPressureActive
				? "direct_open_short_cycle_loss_pressure"
				: "direct_open_rate_limited",
			reason: `直开频率限制已达上限(${frequencyPolicy.rateLimitPerMinute}/min)，${frequencyPolicy.reason}`,
		});
		logger.warn(
			`直接开仓速率限制已达上限(${frequencyPolicy.rateLimitPerMinute}/min)，本次改为 LLM 决策桥接：${symbol}`,
		);
		return false;
	}

	const finalSide: "long" | "short" = side || "long";
	const cooldownKey = buildDirectOpenCooldownKey(
		symbol,
		finalSide,
		riskProfile,
	);
	const lastOpenMs = directOpenCooldownMap.get(cooldownKey) || 0;
	if ((frequencyPolicy.lossPressureActive || !signal.metadata?.unifiedCooldownAdmission || await getRuntimeString('SCANNER_COOLDOWN_MODE',process.env.SCANNER_COOLDOWN_MODE || 'shadow')!=='unified') && lastOpenMs > 0 && now - lastOpenMs < frequencyPolicy.cooldownMs) {
		const remainSeconds = Math.round(
			(frequencyPolicy.cooldownMs - (now - lastOpenMs)) / 1000,
		);
		recordSignalAttribution({
			symbol,
			grade,
			score: signal.score,
			route: "blocked",
			reasonCode: frequencyPolicy.lossPressureActive
				? "direct_open_short_cycle_loss_pressure"
				: "direct_open_cooldown",
			reason: `直开冷却中(${remainSeconds}s remain)，${frequencyPolicy.reason}`,
      signalId:String(signal.metadata?.signalId || "") || undefined,side:finalSide,metadata:{gateShadow:signal.metadata?.gateShadow},
		});
		logger.warn(
			`直接开仓冷却中(${remainSeconds}s remain)：${symbol} ${finalSide}`,
		);
		return false;
	}

	if (
		cfg.directOpenUseEntryWindow &&
		!(await passesDirectOpenEntryWindow(symbol, finalSide, signal))
	) {
		return false;
	}

	const candleReservation = reserveCandleTrigger(
		symbol,
		finalSide,
		signal.timestamp,
		signal,
	);
	if (!candleReservation) return false;

	directOpenRateWindow.count++;
	directOpenCooldownMap.set(cooldownKey, now);

	try {
		if (!side) logger.warn(`未推断方向，默认 long：${symbol}`);
		const openPlan = await buildScannerOpenPlan(cfg, symbol, grade, signal);
		const { leverage, amountUsdt } = openPlan;

		type OpenPositionResult = {
      riskSizing?: {stopPrice:number};
			success: boolean;
			price?: number;
			size?: number;
			message?: string;
			error?: string;
			reasonCode?: string;
			orderId?: string;
			positionUid?: string;
			leverage?: number;
		};
		if (!openPositionTool.execute) {
			logger.warn("直接开仓工具未暴露 execute 方法，改为 LLM 决策");
			releaseCandleTrigger(candleReservation);
			return false;
		}
		if (!(await isScannerBridgeExecutionActive())) {
			directOpenCooldownMap.delete(cooldownKey);
			releaseCandleTrigger(candleReservation);
			recordInactiveDirectOpenBlock(symbol, signal);
			logger.warn(`Scanner 桥接状态已变化，取消直开: ${symbol}`);
			return false;
		}

		const res = (await bridgeOrderContext.run({signalId: signal.signalId || "", symbol}, () => openPositionTool.execute!({
			symbol,
			side: finalSide,
			leverage,
			amountUsdt,
			signalTriggerPrice: cfg.directOpenUseEntryWindow
				? signal.triggerPrice
				: undefined,
			source: "scanner",
			riskProfile,
			timeHorizon: riskProfile,
			intentNote: `扫描器${grade}级${riskProfile}直开：${signal.filters.join(", ") || "无过滤器说明"}`,
		}))) as OpenPositionResult;

		if (!res?.success) {
			const failureReasonCode = String(res?.reasonCode || "direct_open_failed");
			const keepCooldown =
				failureReasonCode === "post_fill_slippage_rollback" ||
				failureReasonCode === "post_fill_slippage_rollback_failed";
			if (!keepCooldown) {
				directOpenCooldownMap.delete(cooldownKey);
			}
			const reason = res?.message || res?.error || "未知原因";
			recordSignalAttribution({
				symbol,
				grade,
				score: signal.score,
				route: "direct_open_failed",
				reasonCode: failureReasonCode,
				reason,
			});
			logger.warn(`直接开仓失败，改为 LLM 决策：${reason}`);
			releaseCandleTrigger(candleReservation);
			return false;
		}

		const postOpenRisk = await applyPostOpenRiskGuard({
			symbol,
			side: finalSide,
			leverage: Number(res.leverage || leverage),
			entryPrice: Number(res.price || signal.triggerPrice || 0),
			positionUid: res.positionUid,
			riskProfile,
			scalpStopLossPct: cfg.scalpRiskStopLossPct,
			scalpTakeProfitPct: cfg.scalpRiskTakeProfitPct,
      riskSizing: res.riskSizing,
			signal,
		});
		if (!postOpenRisk.applied) {
			recordSignalAttribution({
				signalId: signal.signalId,
				symbol,
				side: finalSide,
				grade,
				score: signal.score,
				route: "direct_open_risk_incomplete",
				reasonCode: postOpenRisk.reasonCode,
				reason: `开仓成功但 UID 风控未完整落库：${postOpenRisk.reasonCode}`,
				metadata: {
					orderId: res.orderId,
					positionUid: res.positionUid,
					riskProfile,
				},
			});
		}

		const filtersStr =
			signal.filters.length > 0 ? signal.filters.join(", ") : "无";
		logger.info(
			`直接信号开仓完成：${symbol} ${finalSide} 等级=${grade} 分数=${signal.score.toFixed(1)} 过滤器=[${filtersStr}] 价=${Number(res.price || 0).toFixed(4)} 张=${Number(res.size || 0)} 杠杆=${leverage}x 金额≈${amountUsdt.toFixed(0)} USDT`,
		);

		await simulateExecutablePaperCandidate({
			symbol,
			side: finalSide,
			signal: {
				...signal,
				triggerPrice: Number(res.price || signal.triggerPrice || 0),
			},
			cfg,
			route: "direct_open",
			reason: paperContext?.reason || "直接信号开仓成功",
			rankScore: paperContext?.rankScore,
			plannedLeverage: leverage,
			plannedAmountUsdt: amountUsdt,
		});

		try {
			await dbClient.execute({
				sql: `INSERT INTO agent_decisions
              (timestamp, iteration, market_analysis, decision, actions_taken, account_value, positions_count)
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
				args: [
					getChinaTimeISO(),
					0,
					JSON.stringify({ signal, source: "scanner:signal_bridge" }),
					`直接信号开仓 ${symbol} ${finalSide} 等级=${grade}`,
					JSON.stringify([
						{
							step: 1,
							toolName: "scannerSignalDirectOpen",
							input: {
								symbol,
								side: finalSide,
								grade,
								score: signal.score,
								filters: signal.filters,
								triggerPrice: signal.triggerPrice,
							},
							output: {
								decision: "direct_open",
								leverage,
								amountUsdt,
							},
							isError: false,
						},
						{
							step: 2,
							toolName: "openPosition",
							input: {
								symbol,
								side: finalSide,
								leverage,
								amountUsdt,
								signalTriggerPrice: cfg.directOpenUseEntryWindow
									? signal.triggerPrice
									: undefined,
								source: "scanner",
								riskProfile,
								timeHorizon: riskProfile,
							},
							output: {
								success: true,
								price: res.price,
								size: res.size,
								orderId: res.orderId,
								message: res.message,
							},
							isError: false,
						},
						{
							step: 3,
							toolName: "applyPostOpenRiskGuard",
							input: {
								symbol,
								side: finalSide,
								leverage,
								entryPrice: Number(res.price || signal.triggerPrice || 0),
							},
							output: {
								success: postOpenRisk.applied,
								reasonCode: postOpenRisk.reasonCode,
								positionUid: res.positionUid,
							},
							isError: !postOpenRisk.applied,
						},
					]),
					openPlan.totalBalance,
					1,
				],
			});
		} catch (dbErr) {
			logger.warn(`记录 agent_decisions 失败: ${String(dbErr)}`);
		}

		return true;
	} catch (error: unknown) {
		directOpenCooldownMap.delete(cooldownKey);
		releaseCandleTrigger(candleReservation);
		logger.warn(`直接开仓流程异常，改为 LLM 决策：${errorMessage(error)}`);
		return false;
	}
}

function scoreDirectOpenCandidate(
	candidate: DirectOpenRankingCandidate,
): number {
	const signal = candidate.signal;
	const forward = signal.forwardEvaluation || {};
	const policy = getForwardExecutionPolicy(signal);
	const decision = String(forward.decision || "");
	const winProbability = Number(forward.winProbability || 0);
	const riskReward = Number(forward.riskReward || 0);
	const uncertainty = Number(forward.uncertainty || 0);
	const directionBonus =
		candidate.side === "long" || candidate.side === "short" ? 120 : 0;
	const forwardDecisionBonus = policy.isBlock
		? -500
		: policy.isDegrade
			? -120
			: decision === "pass"
				? 500
				: 0;
	return (
		(gradeOrder[signal.grade as Grade] || 0) * 10_000 +
		Number(signal.score || 0) * 20 +
		Math.max(0, winProbability) * 900 +
		Math.max(0, riskReward) * 180 -
		Math.max(0, uncertainty) * 300 +
		directionBonus +
		forwardDecisionBonus
	);
}

function inferDirectOpenCluster(symbol: string): string {
	const base = String(symbol || "")
		.toUpperCase()
		.replace(/[_-]USDT$/, "");
	if (["BTC", "ETH"].includes(base)) return "major";
	if (["SOL", "JUP", "JTO", "PYTH", "WIF", "BONK"].includes(base))
		return "solana";
	if (["DOGE", "SHIB", "PEPE", "FLOKI", "MEME", "TRUMP"].includes(base))
		return "meme";
	if (["BNB", "OKB", "GT", "CRO"].includes(base)) return "exchange";
	if (
		["ADA", "DOT", "AVAX", "MATIC", "POL", "OP", "ARB", "APT", "SUI"].includes(
			base,
		)
	)
		return "l1_l2";
	if (["TAO", "FET", "ASI", "RENDER", "RNDR", "NEAR", "WLD"].includes(base))
		return "ai";
	return base || "unknown";
}

function snapshotDirectOpenCandidate(
	candidate: DirectOpenRankingCandidate,
	status?: "selected" | "rejected" | "pending",
): DirectOpenRankingCandidateSnapshot {
	return {
		symbol: candidate.symbol,
		side: candidate.side,
		grade: candidate.signal.grade,
		score: Number(candidate.signal.score || 0),
		cluster: inferDirectOpenCluster(candidate.symbol),
		queuedAt: candidate.queuedAt,
		queuedAgeMs: Math.max(0, Date.now() - candidate.queuedAt),
		rankScore: Number(scoreDirectOpenCandidate(candidate).toFixed(2)),
		status,
		reasonCode: candidate.rejectReasonCode,
		reason: candidate.rejectReason,
	};
}

function rememberDirectOpenRankingWindow(
	candidates: DirectOpenRankingCandidate[],
	selected: DirectOpenRankingCandidate[],
	rejected: DirectOpenRankingCandidate[],
) {
	const selectedSet = new Set(selected);
	const snapshot: DirectOpenRankingWindowSnapshot = {
		flushedAt: new Date().toISOString(),
		total: candidates.length,
		selected: selected.length,
		rejected: rejected.length,
		candidates: candidates.map((candidate) =>
			snapshotDirectOpenCandidate(
				candidate,
				selectedSet.has(candidate) ? "selected" : "rejected",
			),
		),
	};
	directOpenRankingRecentWindows.unshift(snapshot);
	directOpenRankingRecentWindows.splice(8);
}

function takeRankedDirectOpenCandidates(
	candidates: DirectOpenRankingCandidate[],
	cfg: Awaited<ReturnType<typeof loadScannerConfig>>,
	policyOverride?: Pick<
		ShortCycleFrequencyPolicy,
		"topN" | "maxPerDirection" | "maxPerCluster"
	>,
): {
	selected: DirectOpenRankingCandidate[];
	rejected: DirectOpenRankingCandidate[];
} {
	const fallbackRiskProfile = candidates[0]
		? inferScannerPositionProfile(candidates[0].signal)
		: "short_term";
	const fallbackPolicy = resolveShortCycleFrequencyPolicy(
		cfg,
		fallbackRiskProfile,
	);
	const topN = Math.max(
		1,
		Math.floor(Number(policyOverride?.topN ?? fallbackPolicy.topN)),
	);
	const maxPerDirection = Math.max(
		0,
		Math.floor(
			Number(policyOverride?.maxPerDirection ?? fallbackPolicy.maxPerDirection),
		),
	);
	const maxPerCluster = Math.max(
		0,
		Math.floor(
			Number(policyOverride?.maxPerCluster ?? fallbackPolicy.maxPerCluster),
		),
	);
	const directionCounts = new Map<string, number>();
	const clusterCounts = new Map<string, number>();
	const selected: DirectOpenRankingCandidate[] = [];
	const rejected: DirectOpenRankingCandidate[] = [];
	const ranked = [...candidates].sort((a, b) => {
		const scoreDelta =
			scoreDirectOpenCandidate(b) - scoreDirectOpenCandidate(a);
		if (Math.abs(scoreDelta) > 1e-9) return scoreDelta;
		return a.queuedAt - b.queuedAt;
	});

	for (const candidate of ranked) {
		const directionKey = candidate.side || "unknown";
		const clusterKey = inferDirectOpenCluster(candidate.symbol);
		const directionCount = directionCounts.get(directionKey) || 0;
		const clusterCount = clusterCounts.get(clusterKey) || 0;
		if (selected.length >= topN) {
			candidate.rejectReasonCode = "direct_open_ranking_topn_limit";
			candidate.rejectReason = `TopN=${topN} 已满`;
			rejected.push(candidate);
			continue;
		}
		if (maxPerDirection > 0 && directionCount >= maxPerDirection) {
			candidate.rejectReasonCode = "direct_open_ranking_direction_limit";
			candidate.rejectReason = `同方向 ${directionKey} 已达窗口上限 ${maxPerDirection}`;
			rejected.push(candidate);
			continue;
		}
		if (maxPerCluster > 0 && clusterCount >= maxPerCluster) {
			candidate.rejectReasonCode = "direct_open_ranking_cluster_limit";
			candidate.rejectReason = `同板块 ${clusterKey} 已达窗口上限 ${maxPerCluster}`;
			rejected.push(candidate);
			continue;
		}
		selected.push(candidate);
		directionCounts.set(directionKey, directionCount + 1);
		clusterCounts.set(clusterKey, clusterCount + 1);
	}

	return { selected, rejected };
}

export const __signalBridgeTesting = {
	portfolioEquitySignal,
	finishBridgeSignal,
	forwardToDecision,
	reserveScannerReviewSlot,
	passesLlmHighValueGate,
	checkScannerWhipsawGuard,
	handleHighQualitySignal,
	handleSignal,
	applyForwardGradePolicy,
	buildExecutablePaperMetadata,
	canEnterLlmReview,
	canEnterPositionCycleLlmReview,
	canEnterShortCycleFallbackReview,
	createScalpQuantBootstrapQuotaLedger: (client: Client = dbClient) =>
		new ScalpQuantBootstrapQuotaLedger(client),
	createScalpQuantOpenOutcomeReporter,
	executeScalpQuantDirectOpenWithQuota,
	executeScalpQuantSelectedDirectOpen,
	forwardScalpQuantToLlm,
	getForwardExecutionPolicy,
	inferGateActionFromAttribution,
	inferScannerPositionProfile,
	inferPositionCycleCandidateProfile,
	resolvePositionCycleCandidateContext,
	gradeMeetsDirectOpenPolicy,
	inferDirectOpenCluster,
	isLlmReviewOnlyPath,
	loadScalpLiveDailyLossUsdt,
	loadScalpQuantBootstrapOpenedTrades,
	persistScalpQuantBridgeError,
	releaseCandleTrigger,
	reserveCandleTrigger,
	resolveScannerOpenPlanCaps,
	resolveShortCycleFrequencyPolicy,
	scoreDirectOpenCandidate,
	shouldSkipShortCycleLlmFallback,
	shouldAttemptNormalDirectOpen,
	shouldAttemptScalpQuantDirectOpen,
	shouldFallbackScalpQuantToLlm,
	resolveScalpQuantLlmOutcome,
	resolveScalpQuantDirectModeGate,
	isStrictScalpQuantValidationCandidate,
	resolveScalpQuantDirectSuccessReasonCode,
	resolveScalpQuantOpenOutcomeKind,
	shouldRunPreLlmOpenGateForDownstream,
	shouldRunScannerAutoAi,
	takeRankedDirectOpenCandidates,
	tryTokenizedEquityAutoPaper,
	tryAutoAiDecision,
	resetCandleTriggerMap: () => perCandleTriggerMap.clear(),
};

export function getDirectOpenRankingState() {
	return {
		pendingCount: directOpenRankingQueue.length,
		flushing: directOpenRankingFlushing,
		hasTimer: !!directOpenRankingTimer,
		pending: directOpenRankingQueue.map((candidate) =>
			snapshotDirectOpenCandidate(candidate, "pending"),
		),
		recentWindows: directOpenRankingRecentWindows,
	};
}

export async function getShortCycleFrequencyState() {
	const cfg = await loadScannerConfig();
	const profiles: PositionRiskProfile[] = [
		"scalp",
		"short_term",
		"medium_term",
		"long_term",
	];
	const policies: Record<string, ShortCycleFrequencyPolicy> = {};
	for (const profile of profiles) {
		policies[profile] = await resolveDirectOpenFrequencyPolicy(cfg, profile);
	}
	const now = Date.now();
	return {
		enabled: cfg.shortCycleFrequencyEnabled !== false,
		mode: cfg.shortCycleFrequencyMode,
		lossPressureUntil:
			shortCycleLossPressureUntil > now
				? new Date(shortCycleLossPressureUntil).toISOString()
				: null,
		lossPressureRemainingMs:
			shortCycleLossPressureUntil > now ? shortCycleLossPressureUntil - now : 0,
		lossStats: shortCycleLossStatsCache?.stats || null,
		policies,
	};
}

async function flushDirectOpenRankingQueue() {
	if (directOpenRankingFlushing) return;
	directOpenRankingFlushing = true;
	if (directOpenRankingTimer) {
		clearTimeout(directOpenRankingTimer);
		directOpenRankingTimer = null;
	}
	const candidates = directOpenRankingQueue.splice(0);
	try {
		if (candidates.length === 0) return;
		const cfg = await loadScannerConfig();
		const selected: DirectOpenRankingCandidate[] = [];
		const rejected: DirectOpenRankingCandidate[] = [];
		const grouped = new Map<
			PositionRiskProfile,
			DirectOpenRankingCandidate[]
		>();
		for (const candidate of candidates) {
			const riskProfile = inferScannerPositionProfile(candidate.signal);
			const list = grouped.get(riskProfile) || [];
			list.push(candidate);
			grouped.set(riskProfile, list);
		}
		for (const [riskProfile, group] of grouped.entries()) {
			const rankingPolicy = await resolveDirectOpenFrequencyPolicy(
				cfg,
				riskProfile,
			);
			const ranked = takeRankedDirectOpenCandidates(group, cfg, rankingPolicy);
			selected.push(...ranked.selected);
			rejected.push(...ranked.rejected);
		}
		rememberDirectOpenRankingWindow(candidates, selected, rejected);
		for (const candidate of rejected) {
			const reason = `直开组合排序未入选：窗口候选=${candidates.length}, ${candidate.rejectReason || "未进入组合名额"}, 评分=${scoreDirectOpenCandidate(candidate).toFixed(1)}`;
			recordSignalAttribution({
				symbol: candidate.symbol,
				grade: candidate.signal.grade,
				score: candidate.signal.score,
				route: "blocked",
				reasonCode:
					candidate.rejectReasonCode || "direct_open_ranking_not_selected",
				reason,
			});
			candidate.resolve("blocked");
		}
		for (const candidate of selected) {
			if (!(await isScannerBridgeExecutionActive())) {
				recordInactiveDirectOpenBlock(candidate.symbol, candidate.signal);
				candidate.resolve("blocked");
				continue;
			}
			const opened = await tryDirectOpen(
				candidate.symbol,
				candidate.side,
				candidate.signal,
				{
					rankScore: Number(scoreDirectOpenCandidate(candidate).toFixed(2)),
					reason: "直开组合排序入选后开仓成功",
					bypassDirectOpenEnabled: candidate.bypassDirectOpenEnabled,
				},
			);
			candidate.resolve(opened ? "opened" : "pass");
		}
	} catch (error) {
		logger.warn(`直开组合排序窗口处理失败：${errorMessage(error)}`);
		for (const candidate of candidates) candidate.resolve("pass");
	} finally {
		directOpenRankingFlushing = false;
		if (directOpenRankingQueue.length > 0 && !directOpenRankingTimer) {
			const cfg = await loadScannerConfig().catch(() => null);
			const windowMs = Math.max(
				1000,
				Math.min(60_000, Number(cfg?.directOpenRankingWindowMs || 15_000)),
			);
			directOpenRankingTimer = setTimeout(
				() => void flushDirectOpenRankingQueue(),
				windowMs,
			);
		}
	}
}

async function tryRankedDirectOpen(
	symbol: string,
	side: DirectSide,
	signal: BridgeSignal,
	options?: { bypassDirectOpenEnabled?: boolean },
): Promise<DirectOpenRankResult> {
	const cfg = await loadScannerConfig();
	const grade = String(signal.grade || "");
	const riskProfile = inferScannerPositionProfile(signal);
	const frequencyPolicy = await resolveDirectOpenFrequencyPolicy(
		cfg,
		riskProfile,
	);
	const directOpenGradeAllowed = gradeMeetsDirectOpenPolicy(
		grade,
		frequencyPolicy.effectiveDirectOpenMinGrade,
	);
	if (
		(!options?.bypassDirectOpenEnabled &&
			!shouldAttemptNormalDirectOpen(cfg)) ||
		(cfg.directOpenRequireDirection && side !== "long" && side !== "short")
	) {
		return "pass";
	}
	if (!directOpenGradeAllowed) {
		recordDirectOpenMinGradeAttribution({
			symbol,
			grade,
			score: signal.score,
			frequencyPolicy,
		});
		return "pass";
	}
	if (!cfg.directOpenRankingEnabled) {
		return (await tryDirectOpen(symbol, side, signal, {
			bypassDirectOpenEnabled: options?.bypassDirectOpenEnabled,
		}))
			? "opened"
			: "pass";
	}

	return new Promise((resolve) => {
		directOpenRankingQueue.push({
			symbol,
			side,
			signal,
			queuedAt: Date.now(),
			bypassDirectOpenEnabled: options?.bypassDirectOpenEnabled,
			resolve,
		});
		if (!directOpenRankingTimer) {
			const windowMs = Math.max(
				1000,
				Math.min(60_000, Number(cfg.directOpenRankingWindowMs || 15_000)),
			);
			directOpenRankingTimer = setTimeout(
				() => void flushDirectOpenRankingQueue(),
				windowMs,
			);
		}
	});
}

type ScalpQuantDirectOpenExecutor = (
	symbol: string,
	side: DirectSide,
	signal: BridgeSignal,
	options: {
		bypassDirectOpenEnabled: true;
		reason: string;
	},
) => Promise<boolean>;

const SCALP_QUANT_BOOTSTRAP_LEDGER_SQL = `
CREATE TABLE IF NOT EXISTS scalp_quant_bootstrap_ledger (
  signal_id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'opened', 'failed')),
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);`;

class ScalpQuantBootstrapQuotaLedger {
	constructor(private readonly client: Client = dbClient) {}

	async ensureTable(): Promise<void> {
		await this.client.executeMultiple(SCALP_QUANT_BOOTSTRAP_LEDGER_SQL);
	}

	async countActive(): Promise<number> {
		await this.ensureTable();
		const result = await this.client.execute(
			"SELECT COUNT(*) AS count FROM scalp_quant_bootstrap_ledger WHERE status IN ('reserved', 'opened')",
		);
		const count = Number(result.rows[0]?.count ?? Number.NaN);
		if (!Number.isFinite(count) || count < 0)
			throw new Error("bootstrap ledger 计数无效");
		return Math.floor(count);
	}

	async reserve(params: {
		signalId: string;
		symbol: string;
		side: string;
		limit: number;
	}): Promise<boolean> {
		await this.ensureTable();
		const now = getChinaTimeISO();
		const result = await this.client.execute({
			sql: `INSERT INTO scalp_quant_bootstrap_ledger
				(signal_id, status, symbol, side, created_at, updated_at)
			SELECT ?, 'reserved', ?, ?, ?, ?
			WHERE (SELECT COUNT(*) FROM scalp_quant_bootstrap_ledger
			       WHERE status IN ('reserved', 'opened')) < ?
			ON CONFLICT(signal_id) DO NOTHING`,
			args: [
				params.signalId,
				params.symbol,
				params.side,
				now,
				now,
				params.limit,
			],
		});
		return Number(result.rowsAffected || 0) === 1;
	}

	async markFailed(signalId: string): Promise<void> {
		await this.client.execute({
			sql: "UPDATE scalp_quant_bootstrap_ledger SET status = 'failed', updated_at = ? WHERE signal_id = ? AND status = 'reserved'",
			args: [getChinaTimeISO(), signalId],
		});
	}

	async markOpened(params: {
		signalId: string;
		symbol: string;
		side: string;
	}): Promise<void> {
		const now = getChinaTimeISO();
		const result = await this.client.execute({
			sql: `INSERT INTO scalp_quant_bootstrap_ledger
				(signal_id, status, symbol, side, created_at, updated_at)
			VALUES (?, 'opened', ?, ?, ?, ?)
			ON CONFLICT(signal_id) DO UPDATE SET
				status = 'opened',
				symbol = excluded.symbol,
				side = excluded.side,
				updated_at = excluded.updated_at`,
			args: [params.signalId, params.symbol, params.side, now, now],
		});
		if (Number(result.rowsAffected || 0) !== 1) {
			throw new Error(
				`bootstrap ledger opened commit 未写入: ${params.signalId}`,
			);
		}
	}
}

async function executeScalpQuantSelectedDirectOpen(
	symbol: string,
	side: DirectSide,
	signal: BridgeSignal,
	executeDirectOpen: ScalpQuantDirectOpenExecutor = tryDirectOpen,
): Promise<"opened" | "pass"> {
	const opened = await executeDirectOpen(symbol, side, signal, {
		bypassDirectOpenEnabled: true,
		reason: "超短专用排序入选后直开",
	});
	return opened ? "opened" : "pass";
}

async function executeScalpQuantDirectOpenWithQuota(params: {
	mode: ScalpQuantDirectMode;
	storedBootstrapOpenedTrades: number;
	bootstrapMaxOpenedTrades?: number;
	signalId?: string;
	symbol: string;
	side: DirectSide;
	signal: BridgeSignal;
	quotaLedger?: ScalpQuantBootstrapQuotaLedger;
	executeDirectOpen?: ScalpQuantDirectOpenExecutor;
	reportOpenOutcome: (
		outcome: ScalpQuantOpenOutcomeKind,
		reasonCode: string,
	) => void;
}): Promise<{
	directOpenResult: DirectOpenRankResult;
	reasonCode: string;
}> {
	const quotaLedger =
		params.quotaLedger || new ScalpQuantBootstrapQuotaLedger();
	const signalId = String(
		params.signalId || params.signal.metadata?.signalId || "",
	);
	let reserved = false;
	if (params.mode === "testnet_bootstrap") {
		try {
			if (!signalId) throw new Error("bootstrap signalId 缺失");
			reserved = await quotaLedger.reserve({
				signalId,
				symbol: params.symbol,
				side: params.side,
				limit: Math.max(
					1,
					Math.floor(Number(params.bootstrapMaxOpenedTrades ?? 10)),
				),
			});
		} catch (error) {
			logger.warn(
				`bootstrap ledger reserve 失败，按额度耗尽处理: ${errorMessage(error)}`,
			);
			reserved = false;
		}
	}
	if (params.mode === "testnet_bootstrap" && !reserved) {
		const reasonCode = "scalp_quant_testnet_bootstrap_limit_reached";
		params.reportOpenOutcome("rejected", reasonCode);
		return { directOpenResult: "blocked", reasonCode };
	}
	try {
		const directOpenResult = await executeScalpQuantSelectedDirectOpen(
			params.symbol,
			params.side,
			params.signal,
			params.executeDirectOpen,
		);
		if (params.mode === "testnet_bootstrap") {
			if (directOpenResult === "opened") {
				await quotaLedger
					.markOpened({
						signalId,
						symbol: params.symbol,
						side: params.side,
					})
					.catch((error) => {
						logger.error(
							`bootstrap ledger commit 失败，保留 reserved 占用: ${errorMessage(error)}`,
						);
					});
			} else {
				await quotaLedger.markFailed(signalId);
			}
		}
		const reasonCode =
			directOpenResult === "opened"
				? resolveScalpQuantDirectSuccessReasonCode(params.mode)
				: "scalp_quant_direct_open_not_taken";
		params.reportOpenOutcome(
			resolveScalpQuantOpenOutcomeKind(directOpenResult),
			reasonCode,
		);
		return { directOpenResult, reasonCode };
	} catch (error) {
		if (params.mode === "testnet_bootstrap" && reserved) {
			await quotaLedger.markFailed(signalId).catch((releaseError) => {
				logger.error(
					`bootstrap ledger failed 状态写入失败: ${errorMessage(releaseError)}`,
				);
			});
		}
		throw error;
	}
}

async function tryAutoAiDecision(
	symbol: string,
	side: DirectSide,
	signal: Signal,
	bridgeSignal: BridgeSignal,
	cfg: Awaited<ReturnType<typeof loadScannerConfig>>,
	generate: (options: Parameters<typeof generateText>[0]) => Promise<{ text: string }> = generateText,
): Promise<"handled" | "pass"> {
	const readNewsEvidence = captureNewsShadowEvidence();
	if (!cfg.autoEnabled || !gradeMeets(bridgeSignal.grade, cfg.autoMinGrade))
		return "pass";
  if(!dispatchContext.getStore()&&(await loadDispatchConfig(dbClient)).enabled){
    const {dispatchDecision}=await import('../scheduler/unifiedDecisionScheduler');
    const outcome=await dispatchDecision({dispatchKind:'scanner-auto',fastArgs:{symbol,side,signal,bridgeSignal},
      triggerInfo:{symbol,signal:bridgeSignal,details:'扫描快速 AI 分诊'}},'scanner',async()=>({started:false,completed:false,reasonCode:'disabled',message:'调度已关闭'}));
    return outcome.reasonCode==='scanner_auto_pass'?'pass':'handled';
  }
	if (!takeAutoRateSlot(Math.max(1, cfg.autoRateLimitPerMinute))) {
		recordSignalAttribution({
			symbol,
			grade: bridgeSignal.grade,
			score: bridgeSignal.score,
			route: "blocked",
			reasonCode: "auto_ai_rate_limited",
			reason: "扫描端AI每分钟触发上限阻止",
		});
		return "pass";
	}

	const finalSide: "long" | "short" | "" =
		side || inferSide(signal, bridgeSignal);
	const cooldownKey = `${symbol}|${finalSide || "unknown"}`;
	const last = autoCooldownMap.get(cooldownKey) || 0;
	if ((!bridgeSignal.metadata?.unifiedCooldownAdmission || await getRuntimeString('SCANNER_COOLDOWN_MODE',process.env.SCANNER_COOLDOWN_MODE || 'shadow')!=='unified') && last > 0 && Date.now() - last < cfg.autoCooldownMs) {
		recordSignalAttribution({
			symbol,
			grade: bridgeSignal.grade,
			score: bridgeSignal.score,
			route: "blocked",
			reasonCode: "auto_ai_cooldown",
      signalId:String(bridgeSignal.metadata?.signalId || "") || undefined,side:finalSide || undefined,metadata:{gateShadow:bridgeSignal.metadata?.gateShadow},
			reason: "扫描端AI同向冷却中",
		});
		return "pass";
	}
	autoCooldownMap.set(cooldownKey, Date.now());

	if (
		cfg.autoDryRun &&
		!(await isRuntimeEnabled("SCANNER_AUTO_DRY_RUN_USE_LLM", false))
	) {
		recordSignalAttribution({
			symbol,
			grade: bridgeSignal.grade,
			score: bridgeSignal.score,
			route: "blocked",
			reasonCode: "auto_ai_dry_run_llm_disabled",
			reason: "扫描端 AI dry-run 不调用模型，仅保留主链路准入判断",
		});
		return cfg.autoForwardToTrading ? "pass" : "handled";
	}

	const { openai, modelName } = await createRuntimeOpenAIClient();
	const model = cfg.autoModelName || modelName;
	const scannerRiskProfile = inferScannerPositionProfile(bridgeSignal);
	const prompt = `你是扫描信号快速执行助手，只做短线机会分诊，不要输出Markdown。

目标：在不绕过系统硬风控的前提下，判断该信号是否值得立即小仓开仓、等待、创建预警或转交主LLM。
本信号若由扫描端执行，会按 riskProfile/timeHorizon=${scannerRiskProfile} 落为独立逻辑仓位；扫描端不得创建 long_term 或 medium_term 仓位。
如果你认为该信号需要中长期判断，请选择 recommend_trade 或 collect_more_data 转交主LLM。

信号：
${JSON.stringify({
	symbol,
	inferredSide: finalSide || "unknown",
	riskProfile: scannerRiskProfile,
	timeHorizon: scannerRiskProfile,
	grade: bridgeSignal.grade,
	score: bridgeSignal.score,
	filters: bridgeSignal.filters,
	forward: bridgeSignal.forwardEvaluation,
	forwardSummary: bridgeSignal.forwardSummary,
	triggerPrice: bridgeSignal.triggerPrice,
	metadata: bridgeSignal.metadata,
	timestamp: bridgeSignal.timestamp,
})}

只输出 JSON：
{
  "action": "enter_long|enter_short|monitor|collect_more_data|recommend_trade|ignore",
  "confidence": 0.0,
  "reasoning": "中文短理由",
  "requestedData": ["可选，需要主LLM补充的数据"],
  "ttlMs": 300000
}

约束：
- 只有当方向明确、信号强、前瞻或结构不矛盾时才选择 enter_long/enter_short。
- 方向已有证据但缺关键指标时选 collect_more_data 并列出缺项；证据齐备需主模型复核时选 recommend_trade。仅等待行情触发选 monitor；候选失效选 ignore。
- 不要建议加大仓位；扫描端只允许小仓试探。
- enter_long/enter_short 只代表开一条新的 ${scannerRiskProfile} 逻辑仓位，不得影响已有长期或中期仓位。`;

	const decisionStartedAt = Date.now();
	const newsEvidence = await readNewsEvidence.wait(300);
	let parsed: ReturnType<typeof validateScannerAutoDecision>;
	try {
		const bridgeInput: FrozenScannerBridgeInput | undefined = bridgeSignal.signalId && finalSide && Object.hasOwn(gradeOrder, bridgeSignal.grade)
			? { ...bridgeSignal, signalId: bridgeSignal.signalId, symbol, side: finalSide, grade: bridgeSignal.grade as Grade } : undefined;
		const response = await withExecutionSnapshot({symbols:[symbol],model,prompt,route:"scanner_auto",correlationId:bridgeSignal.signalId,sourceSignalHash:bridgeSignal.sourceSignalHash,bridgeInput,settings:{temperature:cfg.autoTemperature,maxOutputTokens:cfg.autoMaxTokens,maxSteps:cfg.autoMaxSteps}},()=>generate({
			model: openai.chat(model),
			prompt,
			temperature: cfg.autoTemperature,
			maxOutputTokens: cfg.autoMaxTokens,
			stopWhen: stepCountIs(Math.max(1, cfg.autoMaxSteps)),
			abortSignal: AbortSignal.timeout(60_000),
			maxRetries: 0,
		}));
		parsed = validateScannerAutoDecision(parseLlmJson(response.text));
		await recordDispatchExecution(dbClient,{status:'scanner_assessment',symbol,...parsed});
	} catch (error) {
		await recordDispatchExecution(dbClient,{status:'scanner_assessment_failed',symbol,message:errorMessage(error)});
		logger.warn(
			`扫描端AI决策失败，转交主LLM：${symbol} ${errorMessage(error)}`,
		);
		recordSignalAttribution({ signalId: bridgeSignal.signalId, symbol, grade: bridgeSignal.grade, score: bridgeSignal.score,
			route: "llm", reasonCode: "auto_ai_response_invalid", reason: `扫描端 AI 调用或响应校验失败：${errorMessage(error)}` });
		return "pass";
	}

	const { action, confidence } = parsed;
	const newsReference = bridgeSignal.signalId || `${symbol}:${decisionStartedAt}`;
	void recordRuntimeNewsShadowAssessment({
		origin: "scanner-ai", reference: newsReference, time: new Date(decisionStartedAt), evidence: newsEvidence,
		candidates: [{symbol, baselineAction: action === "enter_long" || action === "enter_short" ? "open" : action}],
	});
	const decision: ScannerDecision = {
		signal,
		action,
		confidence,
		reasoning: parsed.reasoning,
		requestedData: parsed.requestedData,
		toolCalls: [
			{
				name: "scannerAutoAiDecision",
				params: { model, dryRun: cfg.autoDryRun },
			},
		],
		ttlMs: parsed.ttlMs,
	};
	await saveScannerDecision(decision);
	try {
		await dbClient.execute({
			sql: `INSERT INTO agent_decisions
              (timestamp, iteration, market_analysis, decision, actions_taken, account_value, positions_count)
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
			args: [
				getChinaTimeISO(),
				0,
				JSON.stringify({ signal: bridgeSignal, source: "scanner:auto_ai" }),
				`扫描端AI决策 ${symbol}: ${action} conf=${confidence.toFixed(2)} ${decision.reasoning}`,
				JSON.stringify([
					{
						step: 0,
						toolName: "scannerAutoAiDecision",
						input: {
							symbol,
							grade: bridgeSignal.grade,
							score: bridgeSignal.score,
						},
						output: { action, confidence, dryRun: cfg.autoDryRun },
						isError: false,
					},
				]),
				0,
				0,
			],
		});
	} catch (error) {
		logger.warn(`记录扫描端AI决策审计失败: ${errorMessage(error)}`);
	}

	if (action !== "enter_long" && action !== "enter_short") {
		return cfg.autoForwardToTrading ||
			action === "recommend_trade" ||
			action === "collect_more_data"
			? "pass"
			: "handled";
	}
	if (!Number.isFinite(cfg.autoConfidenceThreshold) || cfg.autoConfidenceThreshold < 0 || cfg.autoConfidenceThreshold > 1 || confidence < cfg.autoConfidenceThreshold) {
		recordSignalAttribution({
			symbol,
			grade: bridgeSignal.grade,
			score: bridgeSignal.score,
			route: "llm",
			reasonCode: "auto_ai_low_confidence",
			reason: `扫描端AI置信度 ${confidence.toFixed(2)} < ${cfg.autoConfidenceThreshold}`,
		});
		return "pass";
	}
	if (cfg.autoDryRun) {
		recordSignalAttribution({
			symbol,
			grade: bridgeSignal.grade,
			score: bridgeSignal.score,
			route: "auto_ai",
			reasonCode: "auto_ai_dry_run",
			reason: `dry-run: ${action} conf=${confidence.toFixed(2)}`,
		});
		return cfg.autoForwardToTrading ? "pass" : "handled";
	}

	const finalActionSide = action === "enter_long" ? "long" : "short";
	if (!finalSide || finalActionSide !== finalSide) {
		recordSignalAttribution({ signalId: bridgeSignal.signalId, symbol, grade: bridgeSignal.grade, score: bridgeSignal.score,
			route: "llm", reasonCode: "auto_ai_direction_mismatch", reason: "扫描端 AI 方向与已预检信号不一致，转交主 LLM 重新评估" });
		return "pass";
	}
	let orderAttempted = false;
	try {
		const client = createExchangeClient();
		const latestRiskSnapshot = await import("../scheduler/riskCoordinator")
			.then((module) => module.getLatestPositionsSnapshot())
			.catch(() => []);
		const positionsSnapshot =
			latestRiskSnapshot.length > 0
				? latestRiskSnapshot
				: await client.getPositions();
		const activePositions = positionsSnapshot.filter((p: any) => {
			const size = Math.abs(Number.parseFloat(p.size || "0"));
			const posSymbol = String(p.contract || p.symbol || "")
				.toUpperCase()
				.replace(/[-_]?USDT$/i, "");
			return size > 0 && posSymbol === symbol;
		});
		if (activePositions.length >= Math.max(1, cfg.autoMaxPositionsPerSymbol))
			return "pass";

		const openPlan = await buildScannerOpenPlan(
			cfg,
			symbol,
			bridgeSignal.grade,
			bridgeSignal,
		);
		const leverage = Math.max(
			1,
			Math.min(
				openPlan.leverage,
				getStrategyParams("scanner-driven").leverageMax,
			),
		);
		const amountUsdt = Math.min(openPlan.amountUsdt, openPlan.totalBalance * 0.06);
		if (!(await isScannerBridgeExecutionActive()) || Date.now() - decisionStartedAt >= parsed.ttlMs) {
			recordSignalAttribution({ signalId: bridgeSignal.signalId, symbol, grade: bridgeSignal.grade, score: bridgeSignal.score,
				route: "blocked", reasonCode: "auto_ai_expired_or_disabled", reason: "扫描端 AI 决策已过期或扫描执行已关闭" });
			return "handled";
		}
		orderAttempted = true;
		await recordDispatchExecution(dbClient,{symbol,status:'submitting',action:'open',side:finalActionSide,amountUsdt,leverage});
		const res = (await bridgeOrderContext.run({signalId: bridgeSignal.signalId || "", symbol}, () => openPositionTool.execute!({
			symbol,
			side: finalActionSide,
			leverage,
			amountUsdt,
			signalTriggerPrice: bridgeSignal.triggerPrice,
			source: "scanner",
			riskProfile: scannerRiskProfile,
			timeHorizon: scannerRiskProfile,
			intentNote: `扫描端AI ${scannerRiskProfile} 小仓试探：${decision.reasoning.slice(0, 120)}`,
		}))) as any;
		await recordDispatchExecution(dbClient,{symbol,status:'returned',action:'open',result:res});
		// Once execution has been attempted, this signal ends here, including unknown results.
		// A second LLM must not retry the same signal through another entry path.
		if (!res?.success) {
			recordSignalAttribution({ signalId: bridgeSignal.signalId, symbol, grade: bridgeSignal.grade, score: bridgeSignal.score,
				route: "blocked", reasonCode: res?.reasonCode || "auto_ai_execution_failed",
				reason: res?.message || "扫描端 AI 执行未确认成功，本次信号结束" });
			return "handled";
		}
		void recordRuntimeNewsShadowAssessment({
			origin: "scanner-ai", reference: newsReference, time: new Date(decisionStartedAt), evidence: newsEvidence,
			candidates: [{symbol, baselineAction: "open", phase: "execution"}],
		});
		const autoPostOpenRisk = await applyPostOpenRiskGuard({
			symbol,
			side: finalActionSide,
			leverage: Number(res.leverage || leverage),
			entryPrice: Number(res.price || bridgeSignal.triggerPrice || 0),
			positionUid: res.positionUid,
			riskProfile: scannerRiskProfile,
			scalpStopLossPct: cfg.scalpRiskStopLossPct,
			scalpTakeProfitPct: cfg.scalpRiskTakeProfitPct,
      riskSizing: res.riskSizing,
			signal: bridgeSignal,
		});
		if (!autoPostOpenRisk.applied) {
			recordSignalAttribution({
				signalId: bridgeSignal.signalId,
				symbol,
				side: finalActionSide,
				grade: bridgeSignal.grade,
				score: bridgeSignal.score,
				route: "auto_ai_risk_incomplete",
				reasonCode: autoPostOpenRisk.reasonCode,
				reason: `扫描端 AI 开仓后 UID 风控未完整落库：${autoPostOpenRisk.reasonCode}`,
				metadata: {
					orderId: res.orderId,
					positionUid: res.positionUid,
					riskProfile: scannerRiskProfile,
				},
			});
		}
		await saveTradeExecutionSummary({
			symbol,
			orderId: res.orderId,
			side: finalActionSide,
			leverage,
			amountUsdt,
			entryPrice: Number(res.price || 0),
			createdAt: getChinaTimeISO(),
		});
		await simulateExecutablePaperCandidate({
			symbol,
			side: finalActionSide,
			signal: {
				...bridgeSignal,
				triggerPrice: Number(res.price || bridgeSignal.triggerPrice || 0),
			},
			cfg,
			route: "auto_ai",
			reason: `扫描端AI开仓成功 conf=${confidence.toFixed(2)}`,
			plannedLeverage: leverage,
			plannedAmountUsdt: amountUsdt,
		});
		recordSignalAttribution({
			symbol,
			grade: bridgeSignal.grade,
			score: bridgeSignal.score,
			route: "auto_ai",
			reasonCode: "auto_ai_open_success",
			reason: `扫描端AI开仓成功 ${finalActionSide} conf=${confidence.toFixed(2)}`,
		});
		return "handled";
	} catch (error) {
		logger.warn(
			`扫描端AI执行失败${orderAttempted ? "，本次信号结束并保留执行核对" : "，转交主LLM"}：${symbol} ${errorMessage(error)}`,
		);
		recordSignalAttribution({ signalId: bridgeSignal.signalId, symbol, grade: bridgeSignal.grade, score: bridgeSignal.score,
			route: "blocked", reasonCode: "auto_ai_execution_failed", reason: errorMessage(error), metadata: { orderAttempted } });
		return orderAttempted ? "handled" : "pass";
	}
}

function normalizeForwardReasonCode(reasonCode: string | undefined): string {
	return String(reasonCode || "unknown")
		.replace(/[^a-z0-9_]+/gi, "_")
		.toLowerCase();
}
export async function runUnifiedScannerAuto(input:{symbol:string;side:DirectSide;signal:Signal;bridgeSignal:BridgeSignal}):Promise<DispatchOutcome>{
  let called=false;
  const result=await tryAutoAiDecision(input.symbol,input.side,input.signal,input.bridgeSignal,await loadScannerConfig(),async options=>{
    called=true;return generateText(options);
  });
  const completed=called&&!!dispatchContext.getStore()?.job.executions?.some(e=>e.status==='scanner_assessment');
  return {started:called,completed,reasonCode:result==='pass'?'scanner_auto_pass':'scanner_auto_handled',
    message:called?`扫描快速 AI ${completed?'评估完成':'评估失败或结论无效'}：${result==='pass'?'转交主决策':'已处理'}；未形成逐仓结论的不更新覆盖`:'扫描快速 AI 被原有准入或冷却规则拦截'};
}

async function reserveReviewQuota(hourly: boolean): Promise<{release: () => void} | (DecisionForwardResult & {release?: never})> {
	const releaseMinuteSlot = reserveScannerReviewSlot(llmMinuteWindow, 60_000, llmMaxPerMinute);
	if (!releaseMinuteSlot) {
		logger.warn(`LLM 触发已达每分钟上限：${llmMaxPerMinute}`);
		return {
			forwarded: false,
			reasonCode: "llm_rate_limited",
			reason: "LLM 每分钟触发上限阻止",
		};
	}
	let releaseHourSlot: (() => void) | undefined;
	if (hourly) {
		const cfg = await loadScannerConfig();
		const maxPerHour = Math.max(1, Math.floor(Number(cfg.positionCycleLlmMaxPerHour || 6)));
		releaseHourSlot = reserveScannerReviewSlot(positionCycleLlmHourWindow, 60 * 60_000, maxPerHour);
		if (!releaseHourSlot) {
			logger.warn(`中长周期 LLM 触发已达每小时上限：${maxPerHour}`);
			releaseMinuteSlot();
			return {
				forwarded: false,
				reasonCode: "position_cycle_llm_rate_limited",
				reason: "中长周期 LLM 每小时触发上限阻止",
			};
		}
	}
	return { release() { releaseMinuteSlot(); releaseHourSlot?.(); } };
}

export async function withPortfolioQuota(
	batch: import("./portfolioSignals").SignalBatch,
	send: () => Promise<import("../services/decisionDispatch").DispatchOutcome>,
) {
	const quota = await reserveReviewQuota(batch.signals.some(s => !!s.profile));
	if (!quota.release) return skipped(quota.reasonCode);
	// Keep the slot on an ambiguous error. Only a confirmed skip refunds it.
	const result = await send();
	if (!result.started) quota.release();
	return result;
}

async function forwardToDecision(
	symbol: string,
	details: string,
	signal: BridgeSignal,
	positionCycle?: {
		candidateId?: string | null;
		targetProfile?: PositionCycleTargetProfile | null;
    side?: DirectSide;
		rrReadOnly?: boolean;
		portfolio?: {submit: PortfolioSink; original: Signal; effectiveGrade: string};
	},
	run: typeof runDecisionOnce = runDecisionOnce,
): Promise<DecisionForwardResult> {
	// Portfolio batches may contain several signals. Never bind an entire batch to
	// one legacy scanner order or carry that identity into the scheduler timer.
	const destination = positionCycle?.portfolio;
	// A portfolio slot is reserved once the batch has been selected.
	const quota = destination ? undefined : await reserveReviewQuota(!!positionCycle?.targetProfile);
	if (quota && !quota.release) return quota;
	const evidence = destination && scannerEvidence(destination.original, symbol, positionCycle?.side || "",
		destination.effectiveGrade, signal.forwardEvaluation, !!positionCycle?.rrReadOnly, positionCycle?.targetProfile);
	const outcome = destination
		? evidence?.success ? await destination.submit(evidence.data) : skipped("portfolio_invalid_signal")
		: await bridgeOrderContext.run({signalId: signal.signalId || "", symbol}, () => run({
		focusSymbols: [symbol],
		// 中文注释：扫描器触发的决策强制使用扫描驱动策略，避免沿用平衡/激进等周期策略导致反应变慢。
		strategyOverride: "scanner-driven",
		triggerInfo: {
			symbol,
			details: positionCycle?.rrReadOnly ? `${details}:rr_read_only` : details,
			signal,
      scannerRrReviewOnly: positionCycle?.rrReadOnly || undefined,
      scannerAlertReadOnly: positionCycle?.rrReadOnly || undefined,
      scannerAlertOrigin: !positionCycle?.rrReadOnly && signal.signalId && positionCycle?.side ? {
        symbol, side: positionCycle.side, signal: {...signal, signalId: signal.signalId},
        environment: quantEnvironment().id, candidateId: positionCycle.candidateId || undefined,
        targetProfile: positionCycle.targetProfile || undefined,
      } : undefined,
			positionCycleCandidateId: positionCycle?.candidateId || undefined,
			positionCycleTargetProfile: positionCycle?.targetProfile || undefined,
		},
	}));
	if (!outcome.started) {
		quota?.release();
		const reasonCode = `llm_not_started_${normalizeForwardReasonCode(outcome.reasonCode)}`;
		return {
			forwarded: false,
			reasonCode,
			reason: `LLM 决策未启动：${outcome.message || outcome.reasonCode || "未知原因"}`,
			outcome,
		};
	}
	const reasonCode = outcome.completed
		? positionCycle?.rrReadOnly ? "llm_rr_read_only_completed" : "llm_forwarded"
		: `llm_started_${normalizeForwardReasonCode(outcome.reasonCode)}`;
	return {
		forwarded: true,
		reasonCode,
		reason: outcome.completed
			? positionCycle?.rrReadOnly ? "前瞻盈亏比未达门槛，主 AI 只读复核已完成"
				: outcome.openedPosition ? "LLM 复核已完成，有开仓回报" : "LLM 复核已完成，未取得已成交开仓回报；订单状态以执行审计为准"
			: `LLM 已启动但未完成：${outcome.message || outcome.reasonCode || "未知原因"}`,
		outcome,
	};
}

async function forwardScalpQuantToLlm(params: {
	symbol: string;
	signal: BridgeSignal;
	reportOpenOutcome: (
		outcome: ScalpQuantOpenOutcomeKind,
		reasonCode: string,
	) => void;
	forward?: typeof forwardToDecision;
}): Promise<{
	forwardResult: DecisionForwardResult;
	llmOutcome: ReturnType<typeof resolveScalpQuantLlmOutcome>;
}> {
	const forwardResult = await (params.forward || forwardToDecision)(
		params.symbol,
		"scanner:scalp_quant_signal",
		params.signal,
	);
	const llmOutcome = resolveScalpQuantLlmOutcome(forwardResult);
	params.reportOpenOutcome(llmOutcome.outcome, llmOutcome.reasonCode);
	return { forwardResult, llmOutcome };
}

async function handleHighQualitySignal(signal: Signal, portfolio?: PortfolioSink) {
	let candleReservation: CandleTriggerReservation | undefined;
	let terminalEmitted = false;
	const rejectWithTerminal = async (event: Omit<SignalAttribution, "timestamp">) => {
		const bridgeSignal = terminalBridgeSignal || toBridgeSignal(signal);
		await finishBridgeSignal({ ...event, signal, grade:String(signal.grade || ''), effectiveGrade:event.grade, bridgeSignal,
			side: inferSide(signal, bridgeSignal), accepted: false });
		terminalEmitted = true;
	};
	let terminalSymbol = signal.symbol;
	let terminalSide: DirectSide = "";
	let terminalBridgeSignal: BridgeSignal | undefined;
	let terminalEffectiveGrade: string | undefined;
	const releaseCandleReservation = () => {
		releaseCandleTrigger(candleReservation);
		candleReservation = undefined;
	};
	try {
		if (!(await isTradingLoopsEnabled())) {
			await rejectWithTerminal({symbol:signal.symbol,grade:String(signal.grade||""),score:Number(signal.score||0),
				route:"blocked",reasonCode:"trading_loops_disabled",reason:"自动交易循环已关闭"});
			return;
		}
		if ((await getOperationMode()) !== (portfolio ? "trading_loop" : "market_scanner")) {
			await rejectWithTerminal({symbol:signal.symbol,grade:String(signal.grade||""),score:Number(signal.score||0),
				route:"blocked",reasonCode:"operation_mode_not_scanner",reason:"当前运行模式不接收扫描器交易信号"});
			return;
		}
		const cfg = await loadScannerConfig();
		const grade = String(signal.grade || "");
		const bridgeSignal = toBridgeSignal(signal);
		const inferredSide = inferSide(signal, bridgeSignal);
		if (
			!gradeMeets(grade, signal.metadata?.gateCalibrationGradeMode === 'b' ? 'A' : cfg.bridgeMinGrade) &&
			!canEnterShortCycleFallbackReview(grade, cfg, bridgeSignal)
		) {
			await finishBridgeSignal({
				signal,
				symbol: signal.symbol,
				grade,
				score: Number(signal.score || 0),
				route: "ignored",
				reasonCode: "below_bridge_min_grade",
				reason: `信号低于执行桥接门槛 ${cfg.bridgeMinGrade}`,
			});
			terminalEmitted = true;
			logger.info(
				`高质量信号低于执行桥接门槛，已忽略：${signal.symbol} 等级=${grade}，门槛=${cfg.bridgeMinGrade}`,
			);
			return;
		}

		terminalBridgeSignal = bridgeSignal;
		terminalSide = inferredSide;
		if (portfolio && portfolioEquitySignal(signal)) {
			await rejectWithTerminal({symbol: signal.symbol, grade, score: bridgeSignal.score,
				route:"blocked", reasonCode:"portfolio_scope", reason:"组合扫描不接管代币化股票"});
			return;
		}
		const tokenizedResult = portfolio ? undefined : await tryTokenizedEquityAutoPaper({
			signal,
			bridgeSignal,
			side: inferredSide,
			grade,
		});
		if (tokenizedResult === "handled") {
			await finishBridgeSignal({
				signal,
				symbol: signal.symbol,
				grade,
				score: bridgeSignal.score,
				route: "tokenized_auto_paper",
				reasonCode: "tokenized_auto_paper_success",
				reason: "代币化股票自动影子处理完成",
				side: inferredSide,
				bridgeSignal,
				accepted: true,
				recordAttribution: false,
			});
			terminalEmitted = true;
			return;
		}

		const symbol = await ensureSymbolTradable(signal.symbol);
		terminalSymbol = symbol || signal.symbol;
		if (!symbol) {
			await rejectWithTerminal({
				symbol: signal.symbol,
				grade,
				score: Number(signal.score || 0),
				route: "blocked",
				reasonCode: "symbol_not_tradable",
				reason: "交易对不在白名单、在黑名单或交易所合约不可用",
			});
			await markSignalAsProcessed(signal.id).catch(() => {});
			return;
		}

		const forwardBlockReason = getForwardBlockReason(bridgeSignal);
		if (forwardBlockReason) {
			await rejectWithTerminal({
				symbol,
				grade,
				score: bridgeSignal.score,
				route: "blocked",
				reasonCode: "forward_eval_block",
				reason: forwardBlockReason,
			});
			await recordBridgeBlockedDecision({
				symbol,
				side: inferredSide,
				grade,
				score: bridgeSignal.score,
				reasonCode: "forward_eval_block",
				reason: forwardBlockReason,
				signal: bridgeSignal,
			});
			logger.warn(
				`前瞻评估阻止执行链：${symbol} ${inferredSide || "unknown"}，${forwardBlockReason}`,
			);
			await markSignalAsProcessed(signal.id).catch(() => {});
			return;
		}
		emitAiTerminal(symbol, "scanner:high_quality_signal", bridgeSignal);
		void notifyScannerSignal({
			symbol,
			grade,
			score: bridgeSignal.score,
			filters: bridgeSignal.filters,
			triggerPrice: bridgeSignal.triggerPrice,
			timestamp: bridgeSignal.timestamp,
		});

		const cbStatus = checkCircuitBreaker();
		if (cbStatus.isBlocked) {
			await rejectWithTerminal({
				symbol,
				grade,
				score: bridgeSignal.score,
				route: "blocked",
				reasonCode: "circuit_breaker",
				reason: cbStatus.reason || "熔断器阻止",
			});
			logger.warn(`${cbStatus.reason}，跳过本次信号：${symbol}`);
			releaseCandleReservation();
			await markSignalAsProcessed(signal.id).catch(() => {});
			return;
		}

		const reflectionGate = await evaluateReflectionGate(
			symbol,
			grade,
			bridgeSignal,
			cfg,
		);
		if (reflectionGate.action === "block") {
			await rejectWithTerminal({
				symbol,
				grade,
				score: bridgeSignal.score,
				route: "blocked",
				reasonCode: reflectionGate.reasonCode || "reflection_gate_block",
				reason: reflectionGate.reason || "Reflection 后验准入阻止",
			});
			await recordBridgeBlockedDecision({
				symbol,
				side: inferredSide,
				grade,
				score: bridgeSignal.score,
				reasonCode: reflectionGate.reasonCode || "reflection_gate_block",
				reason: reflectionGate.reason || "Reflection 后验准入阻止",
				signal: bridgeSignal,
			});
			logger.warn(
				`Reflection 准入阻止信号：${symbol} ${inferredSide || "unknown"}，${reflectionGate.reason}`,
			);
			releaseCandleReservation();
			await markSignalAsProcessed(signal.id).catch(() => {});
			return;
		}
		let effectiveGrade =
			reflectionGate.action === "degrade"
				? reflectionGate.preserveGrade
					? grade
					: grade === "S"
						? "A"
						: grade === "A"
							? "B"
							: grade === "B"
								? "C"
								: grade
				: grade;
		if (reflectionGate.action === "degrade") {
			bridgeSignal.grade = effectiveGrade;
			bridgeSignal.metadata = {
				...bridgeSignal.metadata,
				_originalGrade: grade,
				_effectiveGrade: effectiveGrade,
				_executionAdjustments: {
					...(asRecord(bridgeSignal.metadata?._executionAdjustments) || {}),
					sizingMultiplier: reflectionGate.sizingMultiplier,
					reasonCode: reflectionGate.reasonCode,
				},
				_riskFamilies: {
					...(asRecord(bridgeSignal.metadata?._riskFamilies) || {}),
					confidenceAdjusted: Array.from(
						new Set([
							...readStringList(
								asRecord(bridgeSignal.metadata?._riskFamilies)
									?.confidenceAdjusted,
							),
							...(reflectionGate.riskFamilies || []),
						]),
					),
				},
			};
			recordSignalAttribution({
				symbol,
				grade,
				score: bridgeSignal.score,
				route: "reflection_gate",
				reasonCode: reflectionGate.reasonCode || "reflection_gate_degrade",
				reason: `${reflectionGate.reason || "Reflection 后验准入降级"}；${grade} -> ${effectiveGrade}`,
			});
			logger.warn(
				`Reflection 准入降级信号：${symbol} ${grade} -> ${effectiveGrade}，${reflectionGate.reason}`,
			);
		}
		const forwardGradePolicy = applyForwardGradePolicy(
			effectiveGrade,
			bridgeSignal,
		);
		if (forwardGradePolicy.effectiveGrade !== effectiveGrade) {
			recordSignalAttribution({
				signalId: bridgeSignal.signalId,
				symbol,
				side: inferredSide || undefined,
				grade: effectiveGrade,
				effectiveGrade: forwardGradePolicy.effectiveGrade,
				score: bridgeSignal.score,
				route: "forward_policy",
				reasonCode: "forward_wait_degrade",
				reason: `前瞻等待按执行策略降级：${effectiveGrade} -> ${forwardGradePolicy.effectiveGrade}`,
			});
			effectiveGrade = forwardGradePolicy.effectiveGrade;
		}
		terminalEffectiveGrade = effectiveGrade;
		const positionCycleContext =
			resolvePositionCycleCandidateContext(bridgeSignal);
		const positionCycleTargetProfile = positionCycleContext.targetProfile;
		const positionCycleCandidateId = !portfolio && positionCycleTargetProfile
			? await createPositionCycleCandidateFromSignal({
					signal,
					bridgeSignal,
					symbol,
					side: inferredSide,
					grade,
					effectiveGrade,
					targetProfile: positionCycleTargetProfile,
					source: "scanner:high_quality_signal",
				})
			: null;
		if (!positionCycleTargetProfile) {
			recordSignalAttribution({
				signalId: bridgeSignal.signalId,
				symbol,
				side: inferredSide || undefined,
				grade: effectiveGrade,
				score: bridgeSignal.score,
				route: "position_cycle",
				reasonCode: positionCycleContext.reasonCode,
				reason: positionCycleContext.reason,
				metadata: { diagnostics: positionCycleContext.diagnostics },
			});
			const whipsaw = await checkScannerWhipsawGuard(symbol, inferredSide);
			if (whipsaw.blocked) {
				await rejectWithTerminal({
					symbol,
					grade: effectiveGrade,
					score: bridgeSignal.score,
					route: "blocked",
					reasonCode: "signal_whipsaw_cooldown",
					reason: whipsaw.reason,
				});
				await recordBridgeBlockedDecision({
					symbol,
					side: inferredSide,
					grade: effectiveGrade,
					score: bridgeSignal.score,
					reasonCode: "signal_whipsaw_cooldown",
					reason: whipsaw.reason,
					signal: bridgeSignal,
				});
				logger.warn(
					`扫描器抖动保护阻止信号：${symbol} ${inferredSide || "unknown"}，${whipsaw.reason}`,
				);
				releaseCandleReservation();
				await markSignalAsProcessed(signal.id).catch(() => {});
				return;
			}
		}

		const llmReviewOnly = isLlmReviewOnlyPath(
			grade,
			effectiveGrade,
			cfg,
			bridgeSignal,
		);
		if (llmReviewOnly) {
			recordSignalAttribution({
				symbol,
				grade: effectiveGrade,
				score: bridgeSignal.score,
				route: "llm",
				reasonCode: "original_s_effective_a_llm_review_only",
				reason:
					"原始S级被后验降为A级，但前瞻通过，仅允许进入LLM复核，禁止直接开仓",
			});
		}

		const directOpenResult =
			portfolio || llmReviewOnly || positionCycleTargetProfile
				? "pass"
				: await tryRankedDirectOpen(symbol, inferredSide, bridgeSignal);
		if (directOpenResult === "opened") {
			await finishBridgeSignal({
				signal,
				symbol,
				grade,
				effectiveGrade,
				score: bridgeSignal.score,
				route: "direct_open",
				reasonCode: "direct_open_success",
				reason: "直接信号开仓成功",
				side: inferredSide,
				bridgeSignal,
				accepted: true,
			});
			terminalEmitted = true;
			return;
		}
		if (directOpenResult === "blocked") {
			await finishBridgeSignal({
				signal,
				symbol,
				grade,
				effectiveGrade,
				score: bridgeSignal.score,
				route: "blocked",
				reasonCode: "direct_open_ranking_not_selected",
				reason: "直开组合排序未入选",
				side: inferredSide,
				bridgeSignal,
				recordAttribution: false,
			});
			terminalEmitted = true;
			return;
		}

		const scannerAutoAiWillRun =
			!portfolio && !positionCycleTargetProfile &&
			shouldRunScannerAutoAi(grade, effectiveGrade, cfg, bridgeSignal);
		const shortCycleLlmFallbackSkipped = shouldSkipShortCycleLlmFallback(
			cfg,
			bridgeSignal,
			positionCycleTargetProfile,
		);
		const canEnterMainLlmReview = canEnterLlmReview(
			grade,
			effectiveGrade,
			cfg,
			bridgeSignal,
			positionCycleTargetProfile,
		);
		if (
			shouldRunPreLlmOpenGateForDownstream({
				directOpenResult,
				positionCycleTargetProfile,
				scannerAutoAiWillRun,
				shortCycleLlmFallbackSkipped,
				canEnterMainLlmReview,
			})
		) {
			const preLlmGate = await checkPreLlmOpenGate(
				symbol,
				inferredSide,
				cfg,
				effectiveGrade,
				bridgeSignal,
			);
			if (!preLlmGate.ok) {
				await rejectWithTerminal({
					symbol,
					grade: effectiveGrade,
					score: bridgeSignal.score,
					route: "blocked",
					reasonCode: "pre_llm_open_gate",
					reason: preLlmGate.reason,
				});
				await recordBridgeBlockedDecision({
					symbol,
					side: inferredSide,
					grade: effectiveGrade,
					score: bridgeSignal.score,
					reasonCode: "pre_llm_open_gate",
					reason: preLlmGate.reason,
					signal: bridgeSignal,
				});
				logger.warn(
					`LLM 前开仓预检阻止信号：${symbol} ${inferredSide || "unknown"}，${preLlmGate.reason}`,
				);
				releaseCandleReservation();
				await markSignalAsProcessed(signal.id).catch(() => {});
				return;
			}
		}

		if (scannerAutoAiWillRun) {
			candleReservation = reserveCandleTrigger(
				symbol,
				inferredSide,
				signal.timestamp,
				bridgeSignal,
			);
			if (!candleReservation) {
				await finishBridgeSignal({
					signal,
					symbol,
					grade,
					effectiveGrade,
					score: bridgeSignal.score,
					route: "blocked",
					reasonCode: "per_candle_cooldown",
					reason: "同一根 K 线同方向已触发过执行动作",
					side: inferredSide,
					bridgeSignal,
				});
				terminalEmitted = true;
				return;
			}
			const autoResult = await tryAutoAiDecision(
				symbol,
				inferredSide,
				signal,
				bridgeSignal,
				cfg,
			);
			if (autoResult === "handled") {
				await finishBridgeSignal({
					signal,
					symbol,
					grade,
					effectiveGrade,
					score: bridgeSignal.score,
					route: "auto_ai",
					reasonCode: "auto_ai_handled",
					reason: "扫描端 AI 已处理本次信号",
					side: inferredSide,
					bridgeSignal,
					accepted: true,
					candleReservation,
					recordAttribution: false,
				});
				terminalEmitted = true;
				return;
			}
			releaseCandleReservation();
		}

		if (shortCycleLlmFallbackSkipped) {
			await finishBridgeSignal({
				signal,
				symbol,
				grade,
				effectiveGrade,
				score: bridgeSignal.score,
				route: "blocked",
				reasonCode: "short_cycle_llm_fallback_disabled",
				reason: buildShortCycleLlmFallbackDisabledReason(bridgeSignal),
				side: inferredSide,
				bridgeSignal,
			});
			terminalEmitted = true;
			return;
		}

		if (!canEnterMainLlmReview) {
			await rejectWithTerminal({
				symbol,
				grade: effectiveGrade,
				score: bridgeSignal.score,
				route: "blocked",
				reasonCode: "below_llm_min_grade",
				reason: `信号低于 LLM 审查门槛 ${cfg.llmTriggerMinGrade}`,
			});
			await markPositionCycleCandidateRejected(
				positionCycleCandidateId,
				"below_llm_min_grade",
				`信号低于 LLM 审查门槛 ${cfg.llmTriggerMinGrade}`,
				{
					grade,
					effectiveGrade,
					llmTriggerMinGrade: cfg.llmTriggerMinGrade,
					diagnostics: positionCycleContext.diagnostics,
				},
			);
			releaseCandleReservation();
			await markSignalAsProcessed(signal.id).catch(() => {});
			return;
		}
		logger.info(
			`扫描器信号触发 LLM 决策: ${symbol} (${effectiveGrade}级 评分${bridgeSignal.score.toFixed(1)})`,
		);
		const llmGate = await passesLlmHighValueGate(bridgeSignal, cfg, (portfolio || positionCycleCandidateId) ? positionCycleTargetProfile : null);
		if (llmGate.retestFloor !== undefined) {
			void captureScannerRrRetest(symbol, inferredSide, bridgeSignal, positionCycleTargetProfile, llmGate.retestFloor)
				.catch(error => logger.warn(`Scanner 回踩影子采集失败: ${errorMessage(error)}`));
		}
		if (!llmGate.ok) {
			await rejectWithTerminal({
				symbol,
				grade: effectiveGrade,
				score: bridgeSignal.score,
				route: "blocked",
				reasonCode: "llm_not_high_value",
				reason: llmGate.reason,
			});
			await recordBridgeBlockedDecision({
				symbol,
				side: inferredSide,
				grade: effectiveGrade,
				score: bridgeSignal.score,
				reasonCode: "llm_not_high_value",
				reason: llmGate.reason,
				signal: bridgeSignal,
			});
			await markPositionCycleCandidateRejected(
				positionCycleCandidateId,
				"llm_not_high_value",
				llmGate.reason,
				{ grade, effectiveGrade, diagnostics: positionCycleContext.diagnostics },
			);
			releaseCandleReservation();
			await markSignalAsProcessed(signal.id).catch(() => {});
			return;
		}
		candleReservation = reserveCandleTrigger(
			symbol,
			inferredSide,
			signal.timestamp,
			bridgeSignal,
		);
		if (!candleReservation) {
			await markPositionCycleCandidateRejected(
				positionCycleCandidateId,
				"per_candle_cooldown",
				"同一根 K 线同方向已触发过执行动作",
				{ grade, effectiveGrade, diagnostics: positionCycleContext.diagnostics },
			);
			await finishBridgeSignal({
				signal,
				symbol,
				grade,
				effectiveGrade,
				score: bridgeSignal.score,
				route: "blocked",
				reasonCode: "per_candle_cooldown",
				reason: "同一根 K 线同方向已触发过执行动作",
				side: inferredSide,
				bridgeSignal,
			});
			terminalEmitted = true;
			return;
		}
		const forwardResult = await forwardToDecision(
			symbol,
			"scanner:high_quality_signal",
			bridgeSignal,
			{
				candidateId: positionCycleCandidateId,
				targetProfile: positionCycleTargetProfile,
        side: inferredSide,
				rrReadOnly: llmGate.readOnly,
				portfolio: portfolio ? { submit: portfolio, original: signal, effectiveGrade } : undefined,
			},
		);
		const forwarded = forwardResult.forwarded;
		if (!forwarded) {
			await markPositionCycleCandidateRejected(
				positionCycleCandidateId,
				forwardResult.reasonCode,
				forwardResult.reason,
				{
					grade,
					effectiveGrade,
					llmOutcome: forwardResult.outcome,
					diagnostics: positionCycleContext.diagnostics,
				},
			);
		}
		if (!portfolio && forwarded && !positionCycleTargetProfile) {
			await simulateExecutablePaperCandidate({
				symbol,
				side: inferredSide,
				signal: bridgeSignal,
				cfg,
				route: "llm_forwarded",
				reason: "通过全部前置门禁，已转交主 LLM 审查",
			});
		}
		await finishBridgeSignal({
			signal,
			symbol,
			grade,
			effectiveGrade,
			score: bridgeSignal.score,
			route: forwarded ? "llm" : "blocked",
			reasonCode: forwardResult.reasonCode,
			reason: forwardResult.reason,
			side: inferredSide,
			bridgeSignal,
			accepted: forwarded,
			candleReservation,
			releaseReservation: !forwarded,
		});
		terminalEmitted = true;
	} catch (error: unknown) {
		releaseCandleReservation();
		logger.error(`处理扫描器高质量信号失败: ${errorMessage(error)}`);
		if (!terminalEmitted) terminalEmitted = await persistScannerBridgeError(signal, error);
	} finally {
		if (!terminalEmitted && terminalBridgeSignal) {
			const policy = getForwardExecutionPolicy(terminalBridgeSignal);
			const terminal = {
				signalId: signal.id,
				symbol: terminalSymbol,
				grade: String(signal.grade || ""),
				effectiveGrade: terminalEffectiveGrade,
				direction:
					terminalSide === "long" || terminalSide === "short"
						? terminalSide
						: undefined,
				route: "blocked",
				reasonCode: "bridge_terminal_unaccepted",
				accepted: false,
				createdAt: getChinaTimeISO(),
				forwardOriginalDecision: policy.originalDecision,
				executionPolicy: policy.executionPolicy,
				riskFamilies: policy.riskFamilies,
			} satisfies ScannerBridgeTerminalEvent;
			try {
				await recordBridgeTerminal(dbClient, terminal);
				scannerEventBus.emit("scanner:bridge_terminal", terminal);
			} catch (error) {
				logger.warn(`桥接兜底终态未能持久化或通知，占位保留: ${errorMessage(error)}`);
			}
		}
	}
}

async function handleSignal(signal: Signal, portfolio?: PortfolioSink) {
	let candleReservation: CandleTriggerReservation | undefined;
	let shouldMarkProcessed = false;
	let terminalEmitted = false;
	const finishTerminal = async (params: Parameters<typeof finishBridgeSignal>[0]) => {
		await finishBridgeSignal(params);
		terminalEmitted = true;
	};
	const rejectWithTerminal = async (event: Omit<SignalAttribution, "timestamp">) => {
		const bridgeSignal = toBridgeSignal(signal);
		await finishTerminal({ ...event, signal, grade:String(signal.grade || ''), effectiveGrade:event.grade, bridgeSignal,
			side: inferSide(signal, bridgeSignal), accepted: false });
		terminalEmitted = true;
	};
	const releaseCandleReservation = () => {
		releaseCandleTrigger(candleReservation);
		candleReservation = undefined;
	};
	try {
		// A/S signals have exactly one owner: the high_quality_signal listener.
		if (gradeOrder[String(signal.grade) as Grade] >= gradeOrder.A) return;
		if (!(await isTradingLoopsEnabled())) {
			await rejectWithTerminal({symbol:signal.symbol,grade:String(signal.grade||""),score:Number(signal.score||0),
				route:"blocked",reasonCode:"trading_loops_disabled",reason:"自动交易循环已关闭"});
			return;
		}
		if ((await getOperationMode()) !== (portfolio ? "trading_loop" : "market_scanner")) {
			await rejectWithTerminal({symbol:signal.symbol,grade:String(signal.grade||""),score:Number(signal.score||0),
				route:"blocked",reasonCode:"operation_mode_not_scanner",reason:"当前运行模式不接收扫描器交易信号"});
			return;
		}
		const grade = String(signal.grade || "");
		const gradeBReview = isGradeBReviewRoute(grade, signal.metadata);

		shouldMarkProcessed = true;
		if (!gradeMeets(grade, bridgeMinGrade) && !gradeBReview) {
			await finishTerminal({signal,symbol:signal.symbol,grade,score:Number(signal.score||0),
				route:"ignored",reasonCode:"below_bridge_min_grade",reason:"信号低于执行桥接门槛",accepted:false});
			return;
		}

		const bridgeSignal = toBridgeSignal(signal);
		const inferredSide = inferSide(signal, bridgeSignal);
		if (gradeBReview && (portfolio ? portfolioEquitySignal(signal) : getTokenizedSignalSymbol(signal))) {
			await rejectWithTerminal({
				symbol: signal.symbol, grade, score: bridgeSignal.score,
				route: "blocked", reasonCode: "grade_b_tokenized_review_unavailable",
				reason: "当前代币化股票没有B级LLM复核入口",
			});
			return;
		}
		if (portfolio && portfolioEquitySignal(signal)) {
			await rejectWithTerminal({symbol: signal.symbol, grade, score: bridgeSignal.score,
				route:"blocked", reasonCode:"portfolio_scope", reason:"组合扫描不接管代币化股票"});
			return;
		}
		const tokenizedResult = portfolio ? undefined : await tryTokenizedEquityAutoPaper({
			signal,
			bridgeSignal,
			side: inferredSide,
			grade,
		});
		if (tokenizedResult === "handled") {
			await finishTerminal({signal,symbol:signal.symbol,grade,score:bridgeSignal.score,
				route:"tokenized_auto_paper",reasonCode:"tokenized_auto_paper_success",reason:"影子处理完成",
				side:inferredSide,bridgeSignal,accepted:true,recordAttribution:false});
			return;
		}

		const symbol = await ensureSymbolTradable(signal.symbol);
		if (!symbol) {
			await rejectWithTerminal({
				symbol: signal.symbol,
				grade,
				score: Number(signal.score || 0),
				route: "blocked",
				reasonCode: "symbol_not_tradable",
				reason: "交易对不在白名单、在黑名单或交易所合约不可用",
			});
			return;
		}

		const allowedSymbols = await getAllowedSymbols();
		if (!allowedSymbols.includes(symbol)) {
			await rejectWithTerminal({
				symbol,
				grade,
				score: Number(signal.score || 0),
				route: "blocked",
				reasonCode: "symbol_not_allowed",
				reason: "交易对不在允许列表",
			});
			return;
		}

		const cfg = await loadScannerConfig();
		const forwardBlockReason = getForwardBlockReason(bridgeSignal);
		if (forwardBlockReason) {
			await rejectWithTerminal({
				symbol,
				grade,
				score: bridgeSignal.score,
				route: "blocked",
				reasonCode: "forward_eval_block",
				reason: forwardBlockReason,
			});
			await recordBridgeBlockedDecision({
				symbol,
				side: inferredSide,
				grade,
				score: bridgeSignal.score,
				reasonCode: "forward_eval_block",
				reason: forwardBlockReason,
				signal: bridgeSignal,
			});
			logger.warn(
				`前瞻评估阻止执行链：${symbol} ${inferredSide || "unknown"}，${forwardBlockReason}`,
			);
			return;
		}
		emitAiTerminal(symbol, "scanner:signal", bridgeSignal);

		const cbStatus = checkCircuitBreaker();
		if (cbStatus.isBlocked) {
			await rejectWithTerminal({
				symbol,
				grade,
				score: bridgeSignal.score,
				route: "blocked",
				reasonCode: "circuit_breaker",
				reason: cbStatus.reason || "熔断器阻止",
			});
			logger.warn(`${cbStatus.reason}，跳过本次信号：${symbol}`);
			releaseCandleReservation();
			return;
		}

		const reflectionGate = await evaluateReflectionGate(
			symbol,
			grade,
			bridgeSignal,
			cfg,
		);
		if (reflectionGate.action === "block") {
			await rejectWithTerminal({
				symbol,
				grade,
				score: bridgeSignal.score,
				route: "blocked",
				reasonCode: reflectionGate.reasonCode || "reflection_gate_block",
				reason: reflectionGate.reason || "Reflection 后验准入阻止",
			});
			await recordBridgeBlockedDecision({
				symbol,
				side: inferredSide,
				grade,
				score: bridgeSignal.score,
				reasonCode: reflectionGate.reasonCode || "reflection_gate_block",
				reason: reflectionGate.reason || "Reflection 后验准入阻止",
				signal: bridgeSignal,
			});
			logger.warn(
				`Reflection 准入阻止信号：${symbol} ${inferredSide || "unknown"}，${reflectionGate.reason}`,
			);
			releaseCandleReservation();
			return;
		}
		let effectiveGrade =
			reflectionGate.action === "degrade"
				? reflectionGate.preserveGrade
					? grade
					: grade === "S"
						? "A"
						: grade === "A"
							? "B"
							: grade === "B"
								? "C"
								: grade
				: grade;
		if (reflectionGate.action === "degrade") {
			bridgeSignal.grade = effectiveGrade;
			bridgeSignal.metadata = {
				...bridgeSignal.metadata,
				_originalGrade: grade,
				_effectiveGrade: effectiveGrade,
				_executionAdjustments: {
					...(asRecord(bridgeSignal.metadata?._executionAdjustments) || {}),
					sizingMultiplier: reflectionGate.sizingMultiplier,
					reasonCode: reflectionGate.reasonCode,
				},
				_riskFamilies: {
					...(asRecord(bridgeSignal.metadata?._riskFamilies) || {}),
					confidenceAdjusted: Array.from(
						new Set([
							...readStringList(
								asRecord(bridgeSignal.metadata?._riskFamilies)
									?.confidenceAdjusted,
							),
							...(reflectionGate.riskFamilies || []),
						]),
					),
				},
			};
			recordSignalAttribution({
				symbol,
				grade,
				score: bridgeSignal.score,
				route: "reflection_gate",
				reasonCode: reflectionGate.reasonCode || "reflection_gate_degrade",
				reason: `${reflectionGate.reason || "Reflection 后验准入降级"}；${grade} -> ${effectiveGrade}`,
			});
			logger.warn(
				`Reflection 准入降级信号：${symbol} ${grade} -> ${effectiveGrade}，${reflectionGate.reason}`,
			);
		}
		const forwardGradePolicy = applyForwardGradePolicy(
			effectiveGrade,
			bridgeSignal,
		);
		if (forwardGradePolicy.effectiveGrade !== effectiveGrade) {
			recordSignalAttribution({
				signalId: bridgeSignal.signalId,
				symbol,
				side: inferredSide || undefined,
				grade: effectiveGrade,
				effectiveGrade: forwardGradePolicy.effectiveGrade,
				score: bridgeSignal.score,
				route: "forward_policy",
				reasonCode: "forward_wait_degrade",
				reason: `前瞻等待按执行策略降级：${effectiveGrade} -> ${forwardGradePolicy.effectiveGrade}`,
			});
			effectiveGrade = forwardGradePolicy.effectiveGrade;
		}

		const positionCycleContext =
			resolvePositionCycleCandidateContext(bridgeSignal);
		const positionCycleTargetProfile = positionCycleContext.targetProfile;
		const positionCycleCandidateId = !portfolio && positionCycleTargetProfile
			? await createPositionCycleCandidateFromSignal({
					signal,
					bridgeSignal,
					symbol,
					side: inferredSide,
					grade,
					effectiveGrade,
					targetProfile: positionCycleTargetProfile,
					source: "scanner:signal",
				})
			: null;

		if (!positionCycleTargetProfile) {
			recordSignalAttribution({
				signalId: bridgeSignal.signalId,
				symbol,
				side: inferredSide || undefined,
				grade: effectiveGrade,
				score: bridgeSignal.score,
				route: "position_cycle",
				reasonCode: positionCycleContext.reasonCode,
				reason: positionCycleContext.reason,
				metadata: { diagnostics: positionCycleContext.diagnostics },
			});
			const whipsaw = await checkScannerWhipsawGuard(symbol, inferredSide);
			if (whipsaw.blocked) {
				await rejectWithTerminal({
					symbol,
					grade: effectiveGrade,
					score: bridgeSignal.score,
					route: "blocked",
					reasonCode: "signal_whipsaw_cooldown",
					reason: whipsaw.reason,
				});
				await recordBridgeBlockedDecision({
					symbol,
					side: inferredSide,
					grade: effectiveGrade,
					score: bridgeSignal.score,
					reasonCode: "signal_whipsaw_cooldown",
					reason: whipsaw.reason,
					signal: bridgeSignal,
				});
				logger.warn(
					`扫描器抖动保护阻止信号：${symbol} ${inferredSide || "unknown"}，${whipsaw.reason}`,
				);
				releaseCandleReservation();
				return;
			}
		}

		const llmReviewOnly = isLlmReviewOnlyPath(
			grade,
			effectiveGrade,
			cfg,
			bridgeSignal,
		);
		if (llmReviewOnly) {
			recordSignalAttribution({
				symbol,
				grade: effectiveGrade,
				score: bridgeSignal.score,
				route: "llm",
				reasonCode: gradeBReview
					? "grade_b_llm_review_only" : "original_s_effective_a_llm_review_only",
				reason: gradeBReview
					? "B级校准信号进入LLM复核链路" : "原始S级被后验降为A级，前瞻通过后进入LLM复核链路",
			});
		}

		const directOpenResult =
			portfolio || llmReviewOnly || positionCycleTargetProfile
				? "pass"
				: await tryRankedDirectOpen(symbol, inferredSide, bridgeSignal);
		if (directOpenResult === "opened") {
			recordSignalAttribution({
				symbol,
				grade: effectiveGrade,
				score: bridgeSignal.score,
				route: "direct_open",
				reasonCode: "direct_open_success",
				reason: "直接信号开仓成功",
			});
			await finishTerminal({signal,symbol,grade,effectiveGrade,score:bridgeSignal.score,
				route:"direct_open",reasonCode:"direct_open_success",reason:"直接信号开仓成功",
				side:inferredSide,bridgeSignal,accepted:true,recordAttribution:false});
			return;
		}
		if (directOpenResult === "blocked") {
			await finishTerminal({signal,symbol,grade,effectiveGrade,score:bridgeSignal.score,
				route:'blocked',reasonCode:'direct_open_ranking_not_selected',reason:'直开组合排序未入选',
				side:inferredSide,bridgeSignal,recordAttribution:false});
			releaseCandleReservation();
			return;
		}

		const scannerAutoAiWillRun =
			!portfolio && !positionCycleTargetProfile &&
			shouldRunScannerAutoAi(grade, effectiveGrade, cfg, bridgeSignal);
		const shortCycleLlmFallbackSkipped = shouldSkipShortCycleLlmFallback(
			cfg,
			bridgeSignal,
			positionCycleTargetProfile,
		);
		const canEnterMainLlmReview = canEnterLlmReview(
			grade,
			effectiveGrade,
			cfg,
			bridgeSignal,
			positionCycleTargetProfile,
		);
		if (
			shouldRunPreLlmOpenGateForDownstream({
				directOpenResult,
				positionCycleTargetProfile,
				scannerAutoAiWillRun,
				shortCycleLlmFallbackSkipped,
				canEnterMainLlmReview,
			})
		) {
			const preLlmGate = await checkPreLlmOpenGate(
				symbol,
				inferredSide,
				cfg,
				effectiveGrade,
				bridgeSignal,
			);
			if (!preLlmGate.ok) {
				await rejectWithTerminal({
					symbol,
					grade: effectiveGrade,
					score: bridgeSignal.score,
					route: "blocked",
					reasonCode: "pre_llm_open_gate",
					reason: preLlmGate.reason,
				});
				await recordBridgeBlockedDecision({
					symbol,
					side: inferredSide,
					grade: effectiveGrade,
					score: bridgeSignal.score,
					reasonCode: "pre_llm_open_gate",
					reason: preLlmGate.reason,
					signal: bridgeSignal,
				});
				logger.warn(
					`LLM 前开仓预检阻止信号：${symbol} ${inferredSide || "unknown"}，${preLlmGate.reason}`,
				);
				releaseCandleReservation();
				return;
			}
		}

		if (scannerAutoAiWillRun) {
			candleReservation = reserveCandleTrigger(
				symbol,
				inferredSide,
				signal.timestamp,
				bridgeSignal,
			);
			if (!candleReservation) {
				await finishTerminal({
					signal,
					symbol,
					grade,
					effectiveGrade,
					score: bridgeSignal.score,
					route: "blocked",
					reasonCode: "per_candle_cooldown",
					reason: "同一根 K 线同方向已触发过执行动作",
					side: inferredSide,
					bridgeSignal,
				});
				return;
			}
			const autoResult = await tryAutoAiDecision(
				symbol,
				inferredSide,
				signal,
				bridgeSignal,
				cfg,
			);
			if (autoResult === "handled") {
				await finishTerminal({
					signal,
					symbol,
					grade,
					effectiveGrade,
					score: bridgeSignal.score,
					route: "auto_ai",
					reasonCode: "auto_ai_handled",
					reason: "扫描端 AI 已处理本次信号",
					side: inferredSide,
					bridgeSignal,
					accepted: true,
					candleReservation,
					recordAttribution: false,
				});
				return;
			}
			releaseCandleReservation();
		}

		if (shortCycleLlmFallbackSkipped) {
			await finishTerminal({
				signal,
				symbol,
				grade,
				effectiveGrade,
				score: bridgeSignal.score,
				route: "blocked",
				reasonCode: "short_cycle_llm_fallback_disabled",
				reason: buildShortCycleLlmFallbackDisabledReason(bridgeSignal),
				side: inferredSide,
				bridgeSignal,
			});
			return;
		}

		if (!canEnterMainLlmReview) {
			await rejectWithTerminal({
				symbol,
				grade: effectiveGrade,
				score: bridgeSignal.score,
				route: "blocked",
				reasonCode: "below_llm_min_grade",
				reason: `信号低于 LLM 审查门槛 ${cfg.llmTriggerMinGrade}`,
			});
			await markPositionCycleCandidateRejected(
				positionCycleCandidateId,
				"below_llm_min_grade",
				`信号低于 LLM 审查门槛 ${cfg.llmTriggerMinGrade}`,
				{
					grade,
					effectiveGrade,
					llmTriggerMinGrade: cfg.llmTriggerMinGrade,
					diagnostics: positionCycleContext.diagnostics,
				},
			);
			releaseCandleReservation();
			return;
		}
		const llmGate = await passesLlmHighValueGate(bridgeSignal, cfg, (portfolio || positionCycleCandidateId) ? positionCycleTargetProfile : null);
		if (llmGate.retestFloor !== undefined) {
			void captureScannerRrRetest(symbol, inferredSide, bridgeSignal, positionCycleTargetProfile, llmGate.retestFloor)
				.catch(error => logger.warn(`Scanner 回踩影子采集失败: ${errorMessage(error)}`));
		}
		if (!llmGate.ok) {
			await rejectWithTerminal({
				symbol,
				grade: effectiveGrade,
				score: bridgeSignal.score,
				route: "blocked",
				reasonCode: "llm_not_high_value",
				reason: llmGate.reason,
			});
			await recordBridgeBlockedDecision({
				symbol,
				side: inferredSide,
				grade: effectiveGrade,
				score: bridgeSignal.score,
				reasonCode: "llm_not_high_value",
				reason: llmGate.reason,
				signal: bridgeSignal,
			});
			await markPositionCycleCandidateRejected(
				positionCycleCandidateId,
				"llm_not_high_value",
				llmGate.reason,
				{ grade, effectiveGrade, diagnostics: positionCycleContext.diagnostics },
			);
			releaseCandleReservation();
			return;
		}

		candleReservation = reserveCandleTrigger(
			symbol,
			inferredSide,
			signal.timestamp,
			bridgeSignal,
		);
		if (!candleReservation) {
			await markPositionCycleCandidateRejected(
				positionCycleCandidateId,
				"per_candle_cooldown",
				"同一根 K 线同方向已触发过执行动作",
				{ grade, effectiveGrade, diagnostics: positionCycleContext.diagnostics },
			);
			await finishTerminal({
				signal,
				symbol,
				grade,
				effectiveGrade,
				score: bridgeSignal.score,
				route: "blocked",
				reasonCode: "per_candle_cooldown",
				reason: "同一根 K 线同方向已触发过执行动作",
				side: inferredSide,
				bridgeSignal,
			});
			return;
		}
		const forwardResult = await forwardToDecision(
			symbol,
			"scanner:signal",
			bridgeSignal,
			{
				candidateId: positionCycleCandidateId,
				targetProfile: positionCycleTargetProfile,
        side: inferredSide,
				rrReadOnly: llmGate.readOnly,
				portfolio: portfolio ? { submit: portfolio, original: signal, effectiveGrade } : undefined,
			},
		);
		const forwarded = forwardResult.forwarded;
		if (!forwarded) {
			await markPositionCycleCandidateRejected(
				positionCycleCandidateId,
				forwardResult.reasonCode,
				forwardResult.reason,
				{
					grade,
					effectiveGrade,
					llmOutcome: forwardResult.outcome,
					diagnostics: positionCycleContext.diagnostics,
				},
			);
		}
		if (!portfolio && forwarded && !positionCycleTargetProfile) {
			await simulateExecutablePaperCandidate({
				symbol,
				side: inferredSide,
				signal: bridgeSignal,
				cfg,
				route: "llm_forwarded",
				reason: "通过全部前置门禁，已转交主 LLM 审查",
			});
		}
		await finishTerminal({
			signal,
			symbol,
			grade,
			effectiveGrade,
			score: bridgeSignal.score,
			route: forwarded ? "llm" : "blocked",
			reasonCode: forwardResult.reasonCode,
			reason: forwardResult.reason,
			side: inferredSide,
			bridgeSignal,
			accepted: forwarded,
			candleReservation,
			releaseReservation: !forwarded,
		});
	} catch (error: unknown) {
		releaseCandleReservation();
		const message = errorMessage(error);
		logger.warn(`桥接扫描器信号失败: ${message}`);
		if (!terminalEmitted) terminalEmitted = await persistScannerBridgeError(signal, error);
		void notifySystemError("Scanner 信号桥接失败", message, {
			symbol: signal.symbol,
			grade: signal.grade,
			score: signal.score,
		});
	} finally {
		if (shouldMarkProcessed && terminalEmitted)
			await markSignalAsProcessed(signal.id).catch(() => {});
	}
}

function getScalpQuantStrategyFamily(bridgeSignal: BridgeSignal): string {
	const meta = asRecord(bridgeSignal.metadata) || {};
	const scalpMeta = asRecord(meta._scalpQuant) || {};
	return String(meta.strategyFamily || scalpMeta.strategyFamily || "").trim();
}

function getScalpQuantExitProfile(bridgeSignal: BridgeSignal) {
	const meta = asRecord(bridgeSignal.metadata) || {};
	const scalpMeta = asRecord(meta._scalpQuant) || {};
	const id = resolveScalpExitProfileId({
		exitProfileId: String(meta.exitProfileId || scalpMeta.exitProfileId || ""),
		strategyFamily: getScalpQuantStrategyFamily(bridgeSignal),
	});
	return id ? SCALP_EXIT_PROFILES[id] : undefined;
}

function isStrictScalpQuantValidationCandidate(signal: BridgeSignal, nowMs = Date.now()): boolean {
	const barClosedAtMs = Number(signal.metadata?.entryBarClosedAtMs);
	const periodMs = 15 * 60_000;
	return String(asRecord(signal.metadata?._scalpQuant)?.reasonCode || "") === "scalp_quant_pass" &&
		Number.isFinite(barClosedAtMs) && barClosedAtMs > 0 &&
		barClosedAtMs % periodMs === 0 &&
		nowMs >= barClosedAtMs && nowMs - barClosedAtMs < periodMs;
}

function isScalpQuantBootstrapCandidate(signal: BridgeSignal): boolean {
	const scalpMeta = asRecord(signal.metadata?._scalpQuant) || {};
	return (
		String(scalpMeta.reasonCode || "") ===
		"scalp_quant_aggressive_direct_exploration"
	);
}

async function loadScalpQuantDirectGateStats(
	strategyFamily: string,
): Promise<ScalpQuantDirectGateStats> {
	try {
		const snapshot = await buildScalpQuantReviewSnapshot({
			limit: 500,
			sinceMinutes: 24 * 60,
		});
		const normalizedFamily = String(strategyFamily || "")
			.trim()
			.toLowerCase();
		const familySamples = snapshot.shadow.samples.filter(
			(sample) =>
				normalizedFamily && sample.strategyFamily === normalizedFamily,
		);
		const eligibleSamples = familySamples.filter(
			(sample) => sample.feeCompleteness && sample.marketDataComplete,
		);
		const netPnlAfterFees = eligibleSamples.reduce(
			(sum, sample) => sum + sample.netPnl,
			0,
		);
		const grossProfit = eligibleSamples.reduce(
			(sum, sample) => sum + Math.max(0, sample.netPnl),
			0,
		);
		const grossLoss = eligibleSamples.reduce(
			(sum, sample) => sum + Math.max(0, -sample.netPnl),
			0,
		);
		return {
			closeTrades: eligibleSamples.length,
			rawCloseTrades: familySamples.length,
			excludedSamples: familySamples.length - eligibleSamples.length,
			netPnlAfterFees,
			winRate:
				eligibleSamples.length > 0
					? eligibleSamples.filter((sample) => sample.won).length /
						eligibleSamples.length
					: 0,
			profitFactor:
				grossLoss > 0
					? grossProfit / grossLoss
					: grossProfit > 0
						? Number.POSITIVE_INFINITY
						: 0,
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
		};
	} catch (error) {
		logger.warn(
			`读取短线量化 direct gate 复盘统计失败: ${errorMessage(error)}`,
		);
		throw error;
	}
}

type ScalpQuantGateQuery = {
	sql: string;
	args: Array<string | number>;
};

type ScalpQuantGateQueryExecutor = (
	statement: ScalpQuantGateQuery,
) => Promise<{ rows: ReadonlyArray<Record<string, unknown>> }>;

const executeScalpQuantGateQuery: ScalpQuantGateQueryExecutor = async (
	statement,
) => {
	const result = await dbClient.execute(statement);
	return { rows: result.rows as Array<Record<string, unknown>> };
};

async function loadScalpQuantBootstrapOpenedTrades(
	execute: ScalpQuantGateQueryExecutor = executeScalpQuantGateQuery,
	failClosedLimit = 10,
): Promise<number> {
	try {
		if (execute === executeScalpQuantGateQuery) {
			return await new ScalpQuantBootstrapQuotaLedger().countActive();
		}
		const result = await execute({
			sql: `SELECT COUNT(*) AS count
			      FROM scalp_quant_bootstrap_ledger
			      WHERE status IN ('reserved', 'opened')`,
			args: [],
		});
		const count = Number(result.rows[0]?.count ?? 0);
		if (!Number.isFinite(count) || count < 0) {
			throw new Error("测试网 bootstrap 统计返回无效数值");
		}
		return Math.floor(count);
	} catch (error) {
		logger.warn(`读取测试网 bootstrap 开仓次数失败: ${errorMessage(error)}`);
		const parsedLimit = Number(failClosedLimit);
		return Number.isFinite(parsedLimit)
			? Math.max(1, Math.floor(parsedLimit))
			: 10;
	}
}

export async function getScalpQuantBootstrapQuotaStatus(
	configuredLimit = 10,
): Promise<{
	used: number;
	limit: number;
	remaining: number;
	exhausted: boolean;
}> {
	const parsedLimit = Number(configuredLimit);
	const limit = Number.isFinite(parsedLimit)
		? Math.max(1, Math.floor(parsedLimit))
		: 10;
	const used = await loadScalpQuantBootstrapOpenedTrades(
		executeScalpQuantGateQuery,
		limit,
	);
	return {
		used,
		limit,
		remaining: Math.max(0, limit - used),
		exhausted: used >= limit,
	};
}

/** A technical failure is a rejected attempt, not a successful forwarding or an order outcome. */
async function persistScannerBridgeError(signal: Signal, error: unknown) {
  const reason = `扫描器桥接异常：${errorMessage(error)}`;
  await recordScannerGateEvent({
    signalId:signal.id, stage:'bridge', gateId:'scanner_bridge', action:'block',
    reasonCode:'scanner_bridge_error', riskFamilies:['system_guard'],
    symbol:signal.symbol, side:normalizeSignalDirection(signal.direction),
    originalGrade:String(signal.grade || ''), score:signal.score,
    metadata:{reason, errorName:error instanceof Error ? error.name : 'UnknownError'},
  });
  // Avoid re-evaluating the broken bridge metadata while reporting the failure.
  try {
    const terminal = {
      signalId:signal.id, symbol:signal.symbol, grade:String(signal.grade || ''),
      direction:normalizeSignalDirection(signal.direction), route:'blocked',
      reasonCode:'scanner_bridge_error', accepted:false, createdAt:getChinaTimeISO(), riskFamilies:['system_guard'],
    } satisfies ScannerBridgeTerminalEvent;
    await recordBridgeTerminal(dbClient,terminal);
    try { scannerEventBus.emit('scanner:bridge_terminal',terminal); }
    catch (listenerError) { logger.warn(`桥接异常终态已落库，监听失败: ${errorMessage(listenerError)}`); }
  } catch (writeError) {
    logger.warn(`桥接异常终态落库失败，信号保留未处理: ${errorMessage(writeError)}`);
    return false;
  }
  await markSignalAsProcessed(signal.id).catch(error => logger.warn(`桥接异常状态保存失败: ${errorMessage(error)}`));
  return true;
}

async function persistScalpQuantBridgeError(
	signal: Signal,
	error: unknown,
	record: typeof recordScannerGateEvent = recordScannerGateEvent,
): Promise<void> {
	const reason = `处理短线量化信号失败: ${errorMessage(error)}`;
	const side = normalizeSignalDirection(signal.direction);
	await record({
		signalId: signal.id,
		stage: "bridge",
		gateId: "scalp_quant_bridge",
		action: "block",
		reasonCode: "scalp_quant_bridge_error",
		riskFamilies: ["system_guard"],
		originalGrade: String(signal.grade || ""),
		effectiveGrade: String(signal.grade || ""),
		symbol: signal.symbol,
		side,
		score: Number(signal.score || 0),
		metadata: {
			reason,
			side: side || "unknown",
		},
		createdAt: getChinaTimeISO(),
	});
}

async function handleScalpQuantSignal(signal: Signal) {
	const reportOpenOutcome = createScalpQuantOpenOutcomeReporter(signal);
	try {
		if (!(await isTradingLoopsEnabled())) {
			reportOpenOutcome("rejected", "trading_loops_disabled");
			return;
		}
		if ((await getOperationMode()) !== "market_scanner") {
			reportOpenOutcome("rejected", "operation_mode_not_market_scanner");
			return;
		}
		const cfg = await loadScannerConfig();
		if (!cfg.scalpQuantEnabled) {
			reportOpenOutcome("rejected", "scalp_quant_disabled");
			return;
		}
		const bridgeSignal = toBridgeSignal(signal);
		bridgeSignal.metadata = {
			...bridgeSignal.metadata,
			source: "scalp_quant",
			riskProfile: "scalp",
			timeHorizon: "scalp",
		};
		const grade = String(bridgeSignal.grade || signal.grade || "");
		const side = inferSide(signal, bridgeSignal);
		const symbol = await ensureSymbolTradable(signal.symbol);
		if (!symbol) {
			reportOpenOutcome("rejected", "symbol_not_tradable");
			await finishBridgeSignal({
				signal,
				symbol: signal.symbol,
				grade,
				effectiveGrade: grade,
				score: bridgeSignal.score,
				route: "blocked",
				reasonCode: "symbol_not_tradable",
				reason: "短线量化交易对不可用",
				side,
				bridgeSignal,
			});
			return;
		}
		const scalpQuantExecutionMode = normalizeScalpQuantExecutionMode(
			cfg.scalpQuantExecutionMode,
		);
		if (!shouldAttemptScalpQuantDirectOpen(cfg)) {
			reportOpenOutcome("rejected", "scalp_quant_direct_open_not_taken");
			await finishBridgeSignal({
				signal,
				symbol,
				grade,
				effectiveGrade: grade,
				score: bridgeSignal.score,
				route: "blocked",
				reasonCode: "scalp_quant_direct_open_not_taken",
				reason:
					scalpQuantExecutionMode === "paper"
						? "短线量化处于 paper 模式，本次仅保留纸面复盘，不实盘直开"
						: "短线量化处于 shadow 模式，本次只记录信号与过滤统计，不实盘直开",
				side,
				bridgeSignal,
			});
			return;
		}
		const strategyFamily = getScalpQuantStrategyFamily(bridgeSignal);
		const [paperStats, liveDailyLossUsdt, bootstrapOpenedTrades] =
			await Promise.all([
				cfg.scalpPaperValidationEnabled === false ? Promise.resolve(undefined) : loadScalpQuantDirectGateStats(strategyFamily),
				loadScalpLiveDailyLossUsdt(),
				loadScalpQuantBootstrapOpenedTrades(
					undefined,
					cfg.scalpBootstrapMaxOpenedTrades,
				),
			]);
		const directGate = resolveScalpQuantDirectModeGate({
			cfg,
			exchange: process.env.EXCHANGE,
			env: process.env,
			strategyFamily,
			paperStats,
			liveDailyLossUsdt,
			bootstrapCandidate: isScalpQuantBootstrapCandidate(bridgeSignal),
			strictCandidate: isStrictScalpQuantValidationCandidate(bridgeSignal),
			bootstrapOpenedTrades,
		});
		if (!directGate.allowed) {
			reportOpenOutcome("rejected", directGate.reasonCode);
			await finishBridgeSignal({
				signal,
				symbol,
				grade,
				effectiveGrade: grade,
				score: bridgeSignal.score,
				route: "blocked",
				reasonCode: directGate.reasonCode,
				reason: directGate.reason,
				side,
				bridgeSignal,
			});
			return;
		}
		bridgeSignal.metadata = { ...bridgeSignal.metadata, scalpDirectValidationMode: directGate.mode, scalpDirectValidationReason: directGate.reasonCode };
		if (directGate.reasonCode === "scalp_quant_testnet_validation_allowed") {
			bridgeSignal.metadata = { ...bridgeSignal.metadata, _scalpTestnetValidation: true };
		}
		const { directOpenResult, reasonCode: directOpenReasonCode } =
			await executeScalpQuantDirectOpenWithQuota({
				mode: directGate.mode,
				storedBootstrapOpenedTrades: bootstrapOpenedTrades,
				bootstrapMaxOpenedTrades: cfg.scalpBootstrapMaxOpenedTrades,
				signalId: signal.id,
				symbol,
				side,
				signal: bridgeSignal,
				reportOpenOutcome,
			});
		if (directOpenResult === "opened") {
			await finishBridgeSignal({
				signal,
				symbol,
				grade,
				effectiveGrade: grade,
				score: bridgeSignal.score,
				route: "direct_open",
				reasonCode: directOpenReasonCode,
				reason:
					directGate.mode === "testnet_bootstrap"
						? "短线量化测试网 bootstrap 入选并完成直开"
						: directGate.mode === "paper_validation_disabled"
							? "Paper 历史验证已关闭，严格量化信号通过风控并完成直开"
							: "短线量化 paper 质量门通过并完成直开",
				side,
				bridgeSignal,
				accepted: true,
			});
			return;
		}
		const quotaLimitReached =
			directOpenReasonCode === "scalp_quant_testnet_bootstrap_limit_reached";
		await finishBridgeSignal({
			signal,
			symbol,
			grade,
			effectiveGrade: grade,
			score: bridgeSignal.score,
			route: "blocked",
			reasonCode: directOpenReasonCode,
			reason: quotaLimitReached
				? "测试网 bootstrap 累计开仓额度已用尽"
				: "短线量化只允许直开，本次未进入直开，不转主 LLM",
			side,
			bridgeSignal,
		});
	} catch (error) {
		reportOpenOutcome("rejected", "scalp_quant_bridge_error");
		const reason = `处理短线量化信号失败: ${errorMessage(error)}`;
		logger.error(reason);
		await persistScalpQuantBridgeError(signal, error).catch((persistError) => {
			logger.error(`持久化短线桥接异常失败: ${errorMessage(persistError)}`);
		});
		await markSignalAsProcessed(signal.id).catch(() => {});
	}
}

export async function installScannerSignalBridge(isCurrent = () => true, portfolio?: PortfolioSink) {
	if (installed || !isCurrent()) return;
	if (!(await isTradingLoopsEnabled())) {
		logger.info("自动交易循环总开关已关闭，跳过安装 Scanner 桥接");
		return;
	}
	await refreshBridgeConfig();
	if (installed || !isCurrent()) return;

	signalListener = (signal: Signal) => {
		void handleSignal(signal, portfolio);
	};
	highQualityListener = (signal: Signal) => {
		void handleHighQualitySignal(signal, portfolio);
	};
	scalpQuantListener = (signal: Signal) => {
		void handleScalpQuantSignal(signal);
	};
	configListener = () => {
		void refreshBridgeConfig().catch((error) => {
			logger.warn(`刷新 Scanner 桥接配置失败: ${String(error)}`);
		});
	};

	scannerEventBus.on("scanner:signal", signalListener);
	scannerEventBus.on("scanner:high_quality_signal", highQualityListener);
	if (!portfolio) scannerEventBus.on("scanner:scalp_quant_signal", scalpQuantListener);
	scannerEventBus.on("config:scanner_updated", configListener);
	portfolioSink = portfolio;
	installed = true;
	logger.info(portfolio ? "Scanner 到组合 AI 桥接已安装" : "Scanner 到 LLM/直接开仓桥接已安装");
}

export function uninstallScannerSignalBridge() {
	cancelDirectOpenRankingQueue("Scanner 桥接已卸载");
	if (!installed) return;
	if (signalListener) scannerEventBus.off("scanner:signal", signalListener);
	if (highQualityListener)
		scannerEventBus.off("scanner:high_quality_signal", highQualityListener);
	if (scalpQuantListener)
		scannerEventBus.off("scanner:scalp_quant_signal", scalpQuantListener);
	if (configListener)
		scannerEventBus.off("config:scanner_updated", configListener);
	signalListener = null;
	highQualityListener = null;
	scalpQuantListener = null;
	configListener = null;
	portfolioSink = undefined;
	installed = false;
	logger.info("Scanner 到 LLM/直接开仓桥接已卸载");
}
