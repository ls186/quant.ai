import { applyForwardGradePolicy, g1ReviewAllowed } from "./reviewGate";
import { loadScannerConfig, type Grade, type ScannerRuntimeConfig } from "./config";
import { scannerEvidence, skipped, type PortfolioSink, type SignalBatch } from "./portfolioSignals";
import type { Signal } from "./types";
import type { ScannerBridgeTerminalEvent } from "./types/decision";
import { scannerEventBus } from "./utils/eventBus";
import { scannerReasonCodeLabel, scannerRouteLabel } from "./utils/labels";
import { directionFromSignalMetadata, normalizeSignalDirection } from "./utils/signalDirection";
import { markSignalAsProcessed, saveScannerBridgeTerminal } from "./utils/signalPersistence";
import { recordScannerGateEvent } from "./utils/gateEvents";
import type { PositionCycleTargetProfile } from "./utils/positionCycleCandidates";
import { bridgeOrderContext } from "./utils/bridgeOrderRecovery";
import { quantEnvironment } from "../quant/environment";
import { runDecisionOnce, type TradingDecisionOutcome } from "../scheduler/tradingLoop";
import { isTradingLoopsEnabled } from "../system/tradingLoopsSwitch";
import { createLogger } from "../utils/loggerUtils";
import { normalizeBaseSymbol } from "../utils/indicators";
import { getRuntimeNumber } from "../utils/runtimeConfig";

const logger = createLogger({ name: "scanner-signal-bridge", level: "info" });

export type BridgeSignal = {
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

export type ForwardExecutionPolicy = {
	decision: string;
	originalDecision: string;
	executionPolicy: "normal" | "degrade" | "block";
	isBlock: boolean;
	isDegrade: boolean;
	reasonCodes: string[];
	riskFamilies: string[];
};

type DirectSide = "long" | "short" | "";

type DecisionForwardResult = {
	forwarded: boolean;
	reasonCode: string;
	reason: string;
	outcome?: TradingDecisionOutcome;
};

const gradeOrder: Record<Grade, number> = { S: 4, A: 3, B: 2, C: 1 };

let installed = false;
let cachedConfig: ScannerRuntimeConfig | null = null;
let portfolioSink: PortfolioSink | undefined;
let signalListener: ((signal: Signal) => void) | null = null;
let highQualityListener: ((signal: Signal) => void) | null = null;
let configListener: (() => void) | null = null;

// 分钟级 & 小时级 LLM 触发滑窗配额
const minuteSlots: number[] = [];
const hourSlots: number[] = [];

function normalizeSymbol(input: string): string {
	return normalizeBaseSymbol(input);
}

function normalizeForwardReasonCode(code?: string): string {
	const raw = String(code || "unknown")
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_]+/g, "_")
		.replace(/^_+|_+$/g, "");
	return raw || "unknown";
}

function getTokenizedSignalSymbol(signal: Signal): string | undefined {
	const marketData = (signal.marketData || {}) as unknown as Record<string, unknown>;
	const rawSymbol = String(signal.symbol || marketData.symbol || "").trim();
	const assetClass = String(marketData.assetClass || signal.metadata?.assetClass || "");
	if (assetClass === "tokenized_equity_spot" || /x$/i.test(rawSymbol)) {
		const cleaned = rawSymbol.replace(/[^a-zA-Z0-9]/g, "");
		return cleaned ? cleaned.replace(/x$/i, "x") : undefined;
	}
	return undefined;
}

// TRX and AVAX also end in X. Only override the legacy suffix heuristic
// for positively identified perpetuals from the portfolio scanner.
function portfolioEquitySignal(signal: Signal): boolean {
	return (
		signal.metadata?.assetClass === "tokenized_equity_spot" ||
		(signal.marketData?.assetClass !== "crypto_perp" && !!getTokenizedSignalSymbol(signal))
	);
}

function toBridgeSignal(signal: Signal): BridgeSignal {
	const md = (signal.metadata || {}) as Record<string, unknown>;
	const captured = md._forwardEvaluation ?? md.forwardEvaluation;
	const forwardEvaluation =
		captured && typeof captured === "object"
			? (captured as Record<string, unknown>)
			: undefined;
	return {
		signalId: signal.id,
		grade: String(signal.grade || ""),
		score: Number(signal.score || 0),
		filters: Array.isArray(signal.filters) ? signal.filters.map(String) : [],
		metadata: md,
		forwardEvaluation,
		forwardSummary: typeof md.forwardSummary === "string" ? md.forwardSummary : undefined,
		timestamp: new Date(Number(signal.timestamp) || Date.now()).toISOString(),
		triggerPrice: Number(signal.triggerPrice ?? signal.marketData?.price ?? 0) || undefined,
	};
}

function inferSide(signal: Signal, bridgeSignal: BridgeSignal): DirectSide {
	const fromSignal = normalizeSignalDirection(signal.direction);
	if (fromSignal === "long" || fromSignal === "short") return fromSignal;
	const fromMeta = directionFromSignalMetadata(bridgeSignal.metadata);
	if (fromMeta === "long" || fromMeta === "short") return fromMeta;
	return "";
}

async function refreshBridgeConfig(): Promise<ScannerRuntimeConfig> {
	cachedConfig = await loadScannerConfig();
	return cachedConfig;
}

async function reserveReviewQuota(isPositionCycle: boolean): Promise<
	| { release: () => void }
	| { release?: undefined; forwarded: false; reasonCode: string; reason: string; outcome: TradingDecisionOutcome }
> {
	const now = Date.now();
	const cfg = cachedConfig || (await refreshBridgeConfig());
	const maxPerMinute = Math.max(
		1,
		await getRuntimeNumber("SCANNER_LLM_TRIGGER_MAX_PER_MINUTE", cfg.llmTriggerMaxPerMinute || 1),
	);
	while (minuteSlots.length > 0 && now - minuteSlots[0] >= 60_000) minuteSlots.shift();
	if (minuteSlots.length >= maxPerMinute) {
		return {
			forwarded: false,
			reasonCode: "llm_rate_limited",
			reason: `LLM 触发达到每分钟上限 (${maxPerMinute})`,
			outcome: skipped("llm_rate_limited"),
		};
	}
	minuteSlots.push(now);
	const releaseMinuteSlot = () => {
		const idx = minuteSlots.indexOf(now);
		if (idx >= 0) minuteSlots.splice(idx, 1);
	};
	let releaseHourSlot: (() => void) | undefined;
	if (isPositionCycle) {
		const maxPerHour = Math.max(1, cfg.positionCycleLlmMaxPerHour || 4);
		while (hourSlots.length > 0 && now - hourSlots[0] >= 3_600_000) hourSlots.shift();
		if (hourSlots.length >= maxPerHour) {
			releaseMinuteSlot();
			return {
				forwarded: false,
				reasonCode: "position_cycle_llm_rate_limited",
				reason: "中长周期 LLM 每小时触发上限阻止",
				outcome: skipped("position_cycle_llm_rate_limited"),
			};
		}
		hourSlots.push(now);
		releaseHourSlot = () => {
			const idx = hourSlots.indexOf(now);
			if (idx >= 0) hourSlots.splice(idx, 1);
		};
	}
	return {
		release() {
			releaseMinuteSlot();
			releaseHourSlot?.();
		},
	};
}

export async function withPortfolioQuota(
	batch: SignalBatch,
	send: () => Promise<import("../services/decisionDispatch").DispatchOutcome>,
) {
	const quota = await reserveReviewQuota(batch.signals.some((s) => !!s.profile));
	if (!quota.release) return skipped(quota.reasonCode);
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
		portfolio?: { submit: PortfolioSink; original: Signal; effectiveGrade: string };
	},
	run: typeof runDecisionOnce = runDecisionOnce,
): Promise<DecisionForwardResult> {
	const destination = positionCycle?.portfolio;
	const quota = destination ? undefined : await reserveReviewQuota(!!positionCycle?.targetProfile);
	if (quota && !quota.release) return quota;
	const evidence =
		destination &&
		scannerEvidence(
			destination.original,
			symbol,
			positionCycle?.side || "",
			destination.effectiveGrade,
			signal.forwardEvaluation,
			!!positionCycle?.rrReadOnly,
			positionCycle?.targetProfile,
		);
	const outcome = destination
		? evidence?.success
			? await destination.submit(evidence.data)
			: skipped("portfolio_invalid_signal")
		: await bridgeOrderContext.run({ signalId: signal.signalId || "", symbol }, () =>
				run({
					focusSymbols: [symbol],
					strategyOverride: "scanner-driven",
					triggerInfo: {
						symbol,
						details: positionCycle?.rrReadOnly ? `${details}:rr_read_only` : details,
						signal,
						scannerRrReviewOnly: positionCycle?.rrReadOnly || undefined,
						scannerAlertReadOnly: positionCycle?.rrReadOnly || undefined,
						positionCycleCandidateId: positionCycle?.candidateId || undefined,
						positionCycleTargetProfile: positionCycle?.targetProfile || undefined,
					},
				}),
			);
	if (!outcome.started) {
		quota?.release();
		const reasonCode = normalizeForwardReasonCode(outcome.reasonCode);
		return {
			forwarded: false,
			reasonCode: destination ? reasonCode : `llm_not_started_${reasonCode}`,
			reason: destination && outcome.dispatchTiming ? scannerReasonCodeLabel(reasonCode, outcome.message)
				: `LLM 决策未启动：${outcome.message || outcome.reasonCode || "未知原因"}`,
			outcome,
		};
	}
	const reasonCode = outcome.completed
		? positionCycle?.rrReadOnly
			? "llm_rr_read_only_completed"
			: "llm_forwarded"
		: `llm_started_${normalizeForwardReasonCode(outcome.reasonCode)}`;
	return {
		forwarded: true,
		reasonCode,
		reason: outcome.completed
			? positionCycle?.rrReadOnly
				? "前瞻盈亏比未达门槛，主 AI 只读复核已完成"
				: outcome.openedPosition
					? "LLM 复核已完成，有开仓回报"
					: "LLM 复核已完成，未取得已成交开仓回报"
			: `LLM 已启动但未完成：${outcome.message || outcome.reasonCode || "未知原因"}`,
		outcome,
	};
}

async function emitTerminal(params: {
	thresholdEvidence: Record<string, unknown>;
	signal: Signal;
	symbol: string;
	grade: string;
	score: number;
	route: string;
	reasonCode: string;
	reason: string;
	side: DirectSide;
	accepted: boolean;
}) {
	const terminal: ScannerBridgeTerminalEvent = {
		signalId: params.signal.id,
		symbol: params.symbol,
		grade: params.grade,
		effectiveGrade: params.grade,
		direction: params.side || undefined,
		route: params.route,
		reasonCode: params.reasonCode,
		accepted: params.accepted,
		createdAt: new Date().toISOString(),
	};
	scannerEventBus.emit("scanner:bridge_terminal", terminal);
	await saveScannerBridgeTerminal(terminal).catch(() => {});
	await markSignalAsProcessed(params.signal.id).catch(() => {});
	void recordScannerGateEvent({
		signalId: params.signal.id,
		stage: "signal_bridge",
		gateId: params.route,
		action: params.accepted ? "pass" : "block",
		reasonCode: params.reasonCode,
		symbol: params.symbol,
		side: params.side || undefined,
		score: params.score,
		effectiveGrade: params.grade,
		riskFamilies: [],
		metadata: { reason: params.reason, thresholdEvidence: params.thresholdEvidence },
	});
}

async function handleBridgeSignal(signal: Signal, high: boolean, portfolio?: PortfolioSink) {
	const cfg = cachedConfig || (await refreshBridgeConfig());
	const grade = String(signal.grade || "C") as Grade;
	const bridgeSignal = toBridgeSignal(signal);
	const symbol = normalizeSymbol(signal.symbol);
	const side = inferSide(signal, bridgeSignal);
	const minGrade = (cfg.bridgeMinGrade || cfg.llmTriggerMinGrade || "A") as Grade;

	// Snapshot the actual bridge configuration before any async forwarding.
	// Controlled-A thresholds only apply on the exceptional review route.
	const thresholdEvidence = {
		bridgeMinGrade: minGrade, llmTriggerMinGrade: cfg.llmTriggerMinGrade,
		autoMinGrade: { configured: cfg.autoMinGrade, appliedByBridge: false },
		controlledA: {
			enabled: portfolio?.controlledA === true,
			minWinProbability: cfg.llmReviewMinForwardWinProbability,
			minRiskReward: cfg.llmReviewMinRiskReward, maxUncertainty: cfg.llmReviewMaxUncertainty,
		},
	};
	if ((gradeOrder[grade] || 0) < (gradeOrder[minGrade] || 0)) {
		await emitTerminal({
			thresholdEvidence,
			signal,
			symbol,
			grade,
			score: bridgeSignal.score,
			route: "ignored",
			reasonCode: "below_bridge_min_grade",
			reason: `信号低于执行桥接门槛 ${minGrade}`,
			side,
			accepted: false,
		});
		return;
	}

	if (portfolio && portfolioEquitySignal(signal)) {
		await emitTerminal({
			thresholdEvidence,
			signal,
			symbol,
			grade,
			score: bridgeSignal.score,
			route: "blocked",
			reasonCode: "portfolio_scope",
			reason: "组合扫描不接管代币化股票",
			side,
			accepted: false,
		});
		return;
	}

	if (!portfolio) {
		await emitTerminal({
			thresholdEvidence,
			signal,
			symbol,
			grade,
			score: bridgeSignal.score,
			route: "ignored",
			reasonCode: "legacy_bridge_retired",
			reason: "旧扫描直开/AutoAI 出口已退役，仅保留组合 AI 证据桥接",
			side,
			accepted: false,
		});
		return;
	}

	const effectiveGrade = signal.metadata?.scannerEntry?.version === "family-atr-v1"
		? applyForwardGradePolicy(grade, bridgeSignal).effectiveGrade : grade;
	if (!g1ReviewAllowed(grade, effectiveGrade, cfg, bridgeSignal, portfolio.controlledA === true)) {
		await emitTerminal({ thresholdEvidence, signal, symbol, grade, score: bridgeSignal.score, route:"blocked",
			reasonCode:"below_llm_min_grade", reason:scannerReasonCodeLabel("below_llm_min_grade"), side, accepted:false });
		return;
	}
	const forward = await forwardToDecision(
		symbol,
		high ? "scanner:high_quality_signal" : "scanner:signal",
		bridgeSignal,
		{
			side,
			portfolio: { submit: portfolio, original: signal, effectiveGrade },
		},
	);
	await emitTerminal({
		thresholdEvidence: forward.outcome?.dispatchTiming
			? {...thresholdEvidence, dispatch: forward.outcome.dispatchTiming} : thresholdEvidence,
		signal,
		symbol,
		grade,
		score: bridgeSignal.score,
		route: forward.forwarded ? "portfolio_bridge" : "blocked",
		reasonCode: forward.reasonCode,
		reason: forward.reason,
		side,
		accepted: forward.forwarded,
	});
}

async function handleSignal(signal: Signal, portfolio?: PortfolioSink) {
	if ((gradeOrder[String(signal.grade) as Grade] || 0) >= gradeOrder.A) return;
	return handleBridgeSignal(signal, false, portfolio);
}

async function handleHighQualitySignal(signal: Signal, portfolio?: PortfolioSink) {
	return handleBridgeSignal(signal, true, portfolio);
}

export async function installScannerSignalBridge(isCurrent = () => true, portfolio?: PortfolioSink) {
	if (!isCurrent()) return;
	if (installed) {
		if (!portfolio || portfolio === portfolioSink) return;
		uninstallScannerSignalBridge();
	}
	if (!(await isTradingLoopsEnabled())) {
		logger.info("自动交易循环总开关已关闭，跳过安装 Scanner 桥接");
		return;
	}
	await refreshBridgeConfig();
	if (!isCurrent()) return;
	if (installed) {
		if (!portfolio || portfolio === portfolioSink) return;
		uninstallScannerSignalBridge();
	}

	signalListener = (signal: Signal) => {
		void handleSignal(signal, portfolio);
	};
	highQualityListener = (signal: Signal) => {
		void handleHighQualitySignal(signal, portfolio);
	};
	configListener = () => {
		void refreshBridgeConfig().catch((error) => {
			logger.warn(`刷新 Scanner 桥接配置失败: ${String(error)}`);
		});
	};

	scannerEventBus.on("scanner:signal", signalListener);
	scannerEventBus.on("scanner:high_quality_signal", highQualityListener);
	scannerEventBus.on("config:scanner_updated", configListener);
	portfolioSink = portfolio;
	installed = true;
	logger.info(portfolio ? "Scanner 到组合 AI 证据桥接已安装" : "Scanner 信号桥接已安装（纯观测）");
}

export function uninstallScannerSignalBridge() {
	if (!installed) return;
	if (signalListener) scannerEventBus.off("scanner:signal", signalListener);
	if (highQualityListener) scannerEventBus.off("scanner:high_quality_signal", highQualityListener);
	if (configListener) scannerEventBus.off("config:scanner_updated", configListener);
	signalListener = null;
	highQualityListener = null;
	configListener = null;
	portfolioSink = undefined;
	installed = false;
	logger.info("Scanner 信号桥接已卸载");
}

export function getScannerSignalBridgeStatus() {
	return {
		installed,
		portfolio: !!portfolioSink,
		signalListener: !!signalListener && scannerEventBus.hasListener("scanner:signal", signalListener),
		highQualityListener:
			!!highQualityListener && scannerEventBus.hasListener("scanner:high_quality_signal", highQualityListener),
		scalpQuantListener: false,
		configListener: !!configListener && scannerEventBus.hasListener("config:scanner_updated", configListener),
		listenerCounts: {
			signal: scannerEventBus.listenerCount("scanner:signal"),
			highQualitySignal: scannerEventBus.listenerCount("scanner:high_quality_signal"),
			scalpQuantSignal: 0,
			configUpdated: scannerEventBus.listenerCount("config:scanner_updated"),
		},
	};
}

export function getScannerReasonCodeLabel(reasonCode?: string): string {
	return scannerReasonCodeLabel(reasonCode);
}

export function getScannerRouteLabel(route?: string): string {
	return scannerRouteLabel(route);
}

export async function getScannerSignalAttribution(_options?: {
	limit?: number;
	offset?: number;
	sinceMinutes?: number;
	symbol?: string;
	route?: string;
}) {
	return {
		total: 0,
		stats: {} as Record<string, number>,
		byRoute: {} as Record<string, number>,
		byReasonCode: {} as Record<string, number>,
		recent: [] as Array<Record<string, unknown>>,
		retired: true,
	};
}

export function getDirectOpenRankingState() {
	return { pendingCount: 0, flushing: false, hasTimer: false, pending: [], recentWindows: [], retired: true };
}

export async function getScalpQuantBootstrapQuotaStatus() {
	return { enabled: false, active: false, used: 0, max: 0, remaining: 0, retired: true };
}

export function getShortCycleFrequencyState() {
	return { enabled: false, recentCount: 0, retired: true };
}

export async function runUnifiedScannerAuto(_fastArgs?: unknown) {
	return skipped("legacy_scanner_auto_retired");
}

export const __signalBridgeTesting = {
	portfolioEquitySignal,
	forwardToDecision,
};
