import { inspectBacktestScannerReplay, liveBacktestReplayRequired, scannerReplayBlockReason, ScannerReplayApplicationError } from './scannerReplayApplicationGate';
import { assertBacktestApplicationEnabled } from './applicationControl';
import { assertBacktestApplicationTarget, backtestApplicationSnapshotHash, projectBacktestApplication, readBacktestApplicationRows, type BacktestApplicationTarget } from './backtestApplicationProjection';
import { randomUUID } from 'node:crypto';
import { developmentEvidence, runResearchAssistant, researchAuditSummary, readResearchAudits, researchProposal, researchProtocol, type ResearchAudit } from './backtestResearchAssistant';
import { freezeStressPolicy, type ExecutionEvidence } from './executionModels/stressReport';
import { persistBacktestArtifact, type ArtifactRef, type LedgerEvent } from './backtestArtifacts';
import { identityHash, backtestBuildIdentity } from './experimentIdentity';
import { getBacktestSnapshot } from './configSnapshot';
import { persistExperimentConfig, persistExperimentInput, readExperiment, completeExperiment, evidenceBlockReason, observeResearchInterval, type HoldoutEvidence } from './experimentStore';
import { getBacktestEnv, getBacktestStrategyParams, withBacktestConfigSnapshot } from "./configSnapshot";
import { evaluateAntiChase } from '../scanner/utils/antiChase';
import { PULLBACK_DEPTH_RULES, TrendPullbackConfirmation, evaluateReversalConfirmation, StagedReversionConfirmation, evaluateFamilyEvidence, missingFamilyConditions, FAMILY_CONFIRMATION, type ResearchStrategyFamily } from "./strategyFamilies";
import { directionalEvidence } from "../scanner/utils/signalEvidence";
import { trailingAtrPct } from "./volatilityNormalization";
import { buildBacktestManifest, type BacktestManifest } from './backtestManifest';
import { runStrictWalkForward, type StrictValidationProtocol, type TrainingSearchResult } from './strictWalkForward';
import { buildPortfolioEquity, positionEquityAt, type PositionEquityPoint, type AccountEquityPoint } from './portfolioAccounting';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { intrabarStopPrice } from "./intrabarStop";
import fs from 'node:fs';
import { resolveBacktestCsvPath, assertNoLegacyBacktestCsv } from './backtestPaths';
import path from 'node:path';
import { createClient } from "../database/runtimeClient";
import { type Grade, type ScannerRuntimeConfig, scannerConfigStatements } from '../scanner/config';
import { createDefaultFilters } from '../scanner/filters';
import { type ForwardEvaluationThresholds, ForwardEvaluator, type MarketRegime } from '../scanner/signals/forwardEvaluator';
import { SignalScorer } from '../scanner/signals/signalScorer';
import { SCANNER_GRADE_COOLDOWN_MS, canBypassScannerSignalCooldown, scannerSignalCooldownMs } from '../scanner/signals/signalDeduplicator';
import type { FilterConfig, FilterResult, IFilter, MarketData, SignalCandidate } from '../scanner/types';
import { scannerFilterConfigStatement } from '../scanner/utils/filterPersistence';
import type { ForwardCalibrationSummary } from '../scanner/utils/forwardEvaluationPersistence';
import type { SignalReflectionSummary } from '../scanner/utils/signalPersistence';
import { getStrategyParams } from '../strategies';
import type { StrategyParams, TradingStrategy } from '../strategies/types';
import { createLogger } from '../utils/loggerUtils';
import { invalidateRuntimeConfigCache } from '../utils/runtimeConfig';
import type { TradePerformanceSummary } from './tradePerformanceService';
import {
	computeTripleBarrierSample,
	summarizeTripleBarrier,
	type TripleBarrierSample,
	type TripleBarrierSummary,
} from './tripleBarrierDiagnostics';

const logger = createLogger({ name: 'intelligent-backtest', level: 'info' });
const dbClient = createClient({
	url: process.env.DATABASE_URL || 'file:./.voltagent/trading.db',
});

export interface OhlcvCandle {
	timestamp: number;
	open: number;
	high: number;
	low: number;
	close: number;
	volume: number;
	funding_rate?: number;
}

export interface BacktestInput {
	parentExperimentId?: string;
	executionEvidence?: ExecutionEvidence;
	stressPolicy?: ReturnType<typeof freezeStressPolicy>;
	experimentId?: string;
	applicationConfigHash?: string;
	attemptId?: string;
	evaluationTimeMs?: number;
	/** Offline comparison only; never valid with holdout/application. */
	researchLegacyAntiChase?: boolean;
	/** Research-only, fitted on an earlier training prefix. Never auto-applied. */
	thresholdNormalization?: { referenceAtrPct: number; fittedThroughTime: number };
	symbol: string;
	candles: OhlcvCandle[];
	/** Earlier candles may warm indicators, but only signals in this window are traded. */
	evaluationStartTime?: number;
	multiTimeframeCandles?: Record<string, OhlcvCandle[]>;
	oosValidation?: boolean;
	timeframeMinutes: number;
	horizonBars: number;
	feeRate: number;
	minTrades: number;
	minWinRate: number;
	minProfitFactor: number;
	minExpectancyPct: number;
	useLlm: boolean;
	apply: boolean;
	topN: number;
	maxGridSeeds?: number;
	proposalStyles?: Array<'conservative' | 'balanced' | 'aggressive'>;
	generateAiProposals?: boolean;
	livePerformance?: TradePerformanceSummary;
	forwardCalibration?: ForwardCalibrationSummary;
	signalReflection?: SignalReflectionSummary;
	protectionRuntimeOverrides?: Partial<ProtectionBacktestUpdate>;
	onProgress?: (update: BacktestProgressUpdate) => void | Promise<void>;
}

export interface BacktestProgressUpdate {
	phase: string;
	percent: number;
	message: string;
	[key: string]: unknown;
}

export interface RuntimeBacktestUpdate {
	minSignalGrade: Grade;
	bridgeMinGrade: Grade;
	enableForwardEvaluation: boolean;
	forwardHorizonMinutes: number;
	forwardMinWinProbability: number;
	forwardMinRiskReward: number;
	forwardMaxUncertainty: number;
	forwardWaitAsBlock: boolean;
	forwardRegimeThresholds: Record<string, ForwardEvaluationThresholds>;
	dedupMinScoreDelta: number;
	dedupCooldownMs: number;
	dedupGradeUpgradeBypass: boolean;
	directOpenEnabled: boolean;
	directOpenMinGrade: Grade;
	directOpenRequireDirection: boolean;
	directOpenUseEntryWindow: boolean;
	directOpenMaxLeverage: number;
	directOpenMaxPositionPercent: number;
	directOpenCooldownMs: number;
	directOpenRateLimitPerMinute: number;
}

export interface ProtectionBacktestUpdate {
	ENABLE_REGIME_GATE: boolean;
	REGIME_SCORE_THRESHOLD: number;
	OPEN_MAX_SPREAD: number;
	OPEN_LIQUIDITY_DEPTH_MULTIPLIER: number;
	SCANNER_DIRECT_OPEN_DEPTH_MULTIPLIER: number;
	SCANNER_DECISION_SYMBOL_SCOPE_ENABLED: boolean;
	ENABLE_IDLE_TRIAL_OVERRIDE: boolean;
	IDLE_TRIAL_MAX_SPREAD: number;
	IDLE_TRIAL_IMBALANCE_TOLERANCE: number;
	IDLE_TRIAL_DIRECTIONAL_BIAS: number;
	PRICE_SPIKE_PERCENT: number;
	ANTI_CHASE_MODE: 'monitor' | 'degrade' | 'block';
	VOLUME_SPIKE_MULTIPLIER?: number;
	ANTI_CHASE_EMA_DEVIATION_PCT: number;
	ANTI_CHASE_CONSECUTIVE_MOVE_PCT: number;
	OPEN_SLIPPAGE_WARN_PERCENT: number;
	OPEN_SLIPPAGE_ROLLBACK_PERCENT: number;
	PROBE_IN_CHOP_ENABLED: boolean;
	PROBE_IN_CHOP_SCORE_MIN: number;
	PROBE_IN_CHOP_VOL_RATIO_MIN: number;
	PROBE_IN_CHOP_CAP_PERCENT: number;
	PROBE_IN_CHOP_MAX_LEVERAGE: number;
	CHOP_HIGH_SCORE_ENABLED: boolean;
	CHOP_HIGH_SCORE_MIN: number;
	CHOP_HIGH_SCORE_CAP_PERCENT: number;
	CHOP_HIGH_SCORE_MAX_LEVERAGE: number;
	AI_RISK_TOOL_GUARD_ENABLED: boolean;
	AI_RISK_TOOL_MAX_STOP_LOSS_WIDEN_PERCENT: number;
	AI_RISK_TOOL_MAX_TRAILING_STOP_LOOSEN_PERCENT: number;
	AI_RISK_TOOL_MIN_PARTIAL_CLOSE_PERCENT: number;
	TRAILING_CONFIRMATION_CHECKS: number;
	STOPLOSS_CONFIRMATION_CHECKS: number;
	STOPLOSS_STATUS_LOG_EVERY: number;
	PARTIAL_PROFIT_CONFIRMATION_CHECKS: number;
	TRAILING_PEAK_HOLD_MS: number;
	MIN_PROFIT_FLOOR_PERCENT: number;
	STOPLOSS_PROFIT_AWARE_FLOOR_PERCENT: number;
	MIN_HOLD_MS_PARTIAL: number;
	MIN_HOLD_MS_TRAILING: number;
	MIN_HOLD_MS_STOPLOSS: number;
	MIN_HOLD_MS_PYRAMID_ADD: number;
	MIN_HOLD_MS_DYNAMIC_REDUCE: number;
	TIME_DECAY_ENABLED: boolean;
	TIME_DECAY_PER_HOUR: number;
	TIME_DECAY_MAX: number;
	TIME_DECAY_DISABLE_ON_PROFIT: boolean;
	FUNDING_RATE_MONITOR_ENABLED: boolean;
	FUNDING_RATE_WARNING_PERCENT: number;
	FUNDING_RATE_CRITICAL_PERCENT: number;
	FUNDING_RATE_TRIGGER_AI_REVIEW: boolean;
	GLOBAL_RISK_OVERRIDE_ENABLED: boolean;
	GLOBAL_STOP_LOSS_LOW: number;
	GLOBAL_STOP_LOSS_MID: number;
	GLOBAL_STOP_LOSS_HIGH: number;
	GLOBAL_TRAILING_STOP_L1_TRIGGER: number;
	GLOBAL_TRAILING_STOP_L1_STOP_AT: number;
	GLOBAL_TRAILING_STOP_L2_TRIGGER: number;
	GLOBAL_TRAILING_STOP_L2_STOP_AT: number;
	GLOBAL_TRAILING_STOP_L3_TRIGGER: number;
	GLOBAL_TRAILING_STOP_L3_STOP_AT: number;
	GLOBAL_PARTIAL_PROFIT_S1_TRIGGER: number;
	GLOBAL_PARTIAL_PROFIT_S1_CLOSE_PCT: number;
	GLOBAL_PARTIAL_PROFIT_S2_TRIGGER: number;
	GLOBAL_PARTIAL_PROFIT_S2_CLOSE_PCT: number;
	GLOBAL_PARTIAL_PROFIT_S3_TRIGGER: number;
	GLOBAL_PARTIAL_PROFIT_S3_CLOSE_PCT: number;
	DYNAMIC_REDUCE_CONFIRMATION_CHECKS: number;
	DYNREDUCE_MIN_PNL_PCT: number;
	DYNREDUCE_MAX_ACCUMULATED_PCT: number;
	DYNREDUCE_MIN_NET_PNL_USDT: number;
	DYNREDUCE_MIN_FEE_COVER_MULTIPLIER: number;
	DYNREDUCE_ALLOW_LOSS_REDUCE: boolean;
	DYNREDUCE_LOSS_MIN_PNL_PCT: number;
	DYNREDUCE_LOSS_CONFIRMATION_CHECKS: number;
	LOW_EFFICIENCY_EXIT_ENABLED: boolean;
	LOW_EFFICIENCY_EXIT_MIN_MINUTES: number;
	LOW_EFFICIENCY_EXIT_MAX_ABS_PNL_PCT: number;
	LOW_EFFICIENCY_EXIT_MIN_NET_PNL_USDT: number;
	LOW_EFFICIENCY_EXIT_FEE_COVER_MULTIPLIER: number;
	BACKTEST_SIMULATE_PARTIAL_PROFIT: boolean;
	BACKTEST_SIMULATE_TRAILING_STOP: boolean;
	BACKTEST_SIMULATE_STOP_LOSS: boolean;
	BACKTEST_SIMULATE_DYNAMIC_REDUCE: boolean;
	BACKTEST_SIMULATE_PYRAMID_ADD: boolean;
}

export interface FilterBacktestUpdate {
	id: string;
	name: string;
	enabled: boolean;
	weight: number;
	params: Record<string, any>;
}

export interface BacktestStrategySpec {
	researchOnly?: boolean;
	name: string;
	family: 'trend_following' | 'breakout' | 'mean_reversion' | 'hybrid';
	style: 'conservative' | 'balanced' | 'aggressive';
	timeframeMinutes: number;
	horizonBars?: number;
	horizonMinutes?: number;
	entryRules: Array<{
		filterId: string;
		weight: number;
		params: Record<string, unknown>;
	}>;
	riskRules: {
		minSignalGrade: Grade;
		maxLeverage: number;
		maxPositionPercent: number;
	};
}

export interface BacktestProposal {
	researchOnly?: boolean;
	/** Explicitly research-only independent family; never accepted by parameter application. */
	researchFamily?: ResearchStrategyFamily;
	name: string;
	style: 'conservative' | 'balanced' | 'aggressive';
	reason: string;
	strategySpec?: BacktestStrategySpec;
	filters: FilterBacktestUpdate[];
	runtime: RuntimeBacktestUpdate;
	protectionRuntime?: ProtectionBacktestUpdate;
}

export interface BacktestMetrics {
	trades: number;
	wins: number;
	losses: number;
	winRate: number;
	avgReturnPct: number;
	expectancyPct: number;
	profitFactor: number;
	maxDrawdownPct: number;
	realizedMaxDrawdownPct?: number;
	longTrades: number;
	shortTrades: number;
	score: number;
	scoreBreakdown?: BacktestScoreBreakdown;
	forwardEvaluated: number;
	forwardBlocked: number;
	forwardWaited: number;
	partialExits: number;
	horizonExits: number;
	trailingExits: number;
	stopLossExits: number;
	dynamicReductions: number;
	pyramidAdds: number;
	lowEfficiencyExits: number;
	timeframeSources?: BacktestTimeframeAttribution;
	portfolioSignals?: number;
	portfolioAccepted?: number;
	portfolioSkippedOverlap?: number;
	portfolioSkippedCooldown?: number;
	portfolioSkippedDedup?: number;
	portfolioSkippedMaxPositions?: number;
	portfolioSkippedCapital?: number;
	avgMarginReturnPct?: number;
	grossAccountReturnPct?: number;
	/** Net account return in percent of initial equity; legacy grossAccountReturnPct is retained. */
	netAccountReturnPct?: number;
	profitFactorStatus?: 'finite' | 'no_losses' | 'no_trades';
	positionPercent?: number;
	avgFundingCostPct?: number;
	avgSlippageCostPct?: number;
	/** Margin-percent costs. Slippage is already embedded in execution prices. */
	avgFeeCostPct?: number;
	avgGrossExecutionReturnPct?: number;
	signalFunnel?: BacktestSignalFunnel;
	tripleBarrier?: TripleBarrierSummary;
}

export interface BacktestSignalFunnel {
	familyRejected?: number;
	familyMissing?: Record<string, number>;
	familyCombinations?: Record<string, number>;
	antiChase?: { evaluated: number; blocked: number; downgraded: number; reasons: Record<string, number> };
	stagedConfirmation?: Record<string, number>;
	pullback?: { counts: Record<string, number>; events: TrendPullbackConfirmation['events']; traces: TrendPullbackConfirmation['traces'] };
	directionRejected?: number;
	filters?: Record<string, { evaluated: number; matched: number; scoreSum: number; failures: Record<string, number> }>;
	scoring?: { count: number; rawSum: number; marketCapAdjustedSum: number; resonanceBonusSum: number; protectionBlocked: number; adjustedSum: number; finalSum: number; degraded: number; grades: Record<string, number>; contributions: Record<string, number> };
	evaluatedBars: number;
	insufficientFilters: number;
	protectionBlocked: number;
	gradeRejected: number;
	forwardRejected: number;
	generatedSignals: number;
}

export interface BacktestScoreBreakdown {
	dominantRegime: MarketRegime | 'mixed';
	regimeCounts: Record<string, number>;
	components: Record<string, number>;
	weights: Record<string, number>;
	legacyScore: number;
	/** Comparable performance score, excluding sample weight and sample penalty. */
	performanceScore?: number;
}

export interface BacktestTimeframeAttribution {
	totalSignals: number;
	byTimeframe: Array<{
		timeframe: string;
		count: number;
		share: number;
	}>;
	byFeature: Record<string, string>;
}

export interface BacktestTradeSample {
	entryTime: string;
	exitTime: string;
	direction: 'long' | 'short';
	entryPrice: number;
	exitPrice: number;
	returnPct: number;
	marginReturnPct?: number;
	positionPercent?: number;
	fundingCostPct?: number;
	slippageCostPct?: number;
	feeCostPct?: number;
	grossExecutionReturnPct?: number;
	exitReason: BacktestPositionOutcome['reason'];
	maxFavorablePct: number;
	maxAdversePct: number;
	tripleBarrier?: TripleBarrierSample;
	grade: Grade;
	score: number;
	matchedFilters: string[];
}

export interface BacktestResult {
	searchCandidates?: Array<{ candidateHash: string; proposal: BacktestProposal; metrics: BacktestMetrics; retained: boolean; reason: string }>;
	ledger?: Array<BacktestTradeSample & { symbol: string; signalTime: string; quantity: number; leverage: number; marginUsdt: number; netPnlUsdt: number; events: LedgerEvent[] }>;
	validationStatus?: 'research_only' | 'training_only' | 'final_locked';
	proposal: BacktestProposal;
	metrics: BacktestMetrics;
	tradeSamples?: BacktestTradeSample[];
	slippageAssumption?: ReturnType<typeof resolveBacktestSlippageAssumption>;
	equityCurve?: AccountEquityPoint[];
	oosValidation?: BacktestOosCandidateValidation;
	walkForwardValidation?: BacktestWalkForwardValidation;
	monteCarloValidation?: BacktestMonteCarloValidation;
}

export interface BacktestOosCandidateValidation {
	metrics: BacktestMetrics;
	trainScore: number;
	oosScore: number;
	degradationPct: number;
	overfitRisk: boolean;
	passed: boolean;
	reasons: string[];
}

export interface BacktestOosValidation {
	role?: 'final_holdout';
	enabled: boolean;
	skippedReason?: string;
	trainCandles: number;
	oosCandles: number;
	trainEndTime?: string;
	oosStartTime?: string;
	selected?: BacktestOosCandidateValidation;
}

export interface BacktestWalkForwardFold {
	selectionSkipped?: boolean;
	selectedProposal?: BacktestProposal;
	trainingMetrics?: BacktestMetrics;
	searchedProposals?: number;
	trainingEvaluations?: number;
	index: number;
	trainCandles: number;
	testCandles: number;
	trainStartTime?: string;
	trainEndTime?: string;
	testStartTime?: string;
	testEndTime?: string;
	metrics: BacktestMetrics;
	degradationPct: number;
	passed: boolean;
	reasons: string[];
}

export interface BacktestWalkForwardValidation {
	mode?: 'reoptimized';
	enabled: boolean;
	skippedReason?: string;
	folds: BacktestWalkForwardFold[];
	evaluatedFolds: number;
	passedFolds: number;
	passRate: number;
	avgTrades: number;
	avgScore: number;
	avgExpectancyPct: number;
	avgProfitFactor: number;
	worstDegradationPct: number;
	stable: boolean;
	reasons: string[];
}

export interface BacktestMonteCarloValidation {
	enabled: boolean;
	skippedReason?: string;
	iterations: number;
	trades: number;
	medianTotalReturnPct: number;
	p25TotalReturnPct: number;
	p10TotalReturnPct: number;
	worstTotalReturnPct: number;
	lossProbability: number;
	p90MaxDrawdownPct: number;
	stable: boolean;
	reasons: string[];
}

export interface BacktestExperimentStage {
	name: string;
	status: 'done' | 'skipped';
	summary?: Record<string, unknown>;
}

export interface BacktestBestStrategyOutput {
	proposalName: string;
	style: BacktestProposal['style'];
	reason: string;
	score: number;
	qualityGatePassed: boolean;
	scoreBreakdown?: BacktestScoreBreakdown;
	oosValidation?: BacktestOosCandidateValidation;
	walkForwardValidation?: BacktestWalkForwardValidation;
	monteCarloValidation?: BacktestMonteCarloValidation;
	runtime: RuntimeBacktestUpdate;
	protectionRuntime?: ProtectionBacktestUpdate;
	strategySpec?: BacktestStrategySpec;
}

export interface BacktestExperimentSummary {
	pipeline: BacktestExperimentStage[];
	bestStrategyOutput: BacktestBestStrategyOutput;
}

export interface IntelligentBacktestResult {
	researchAudits?: Array<Omit<ResearchAudit, 'rawResponse'>>;
	artifacts?: ArtifactRef[];
	runId?: number;
	evidence?: HoldoutEvidence;
	validationProtocol?: StrictValidationProtocol;
	manifest?: BacktestManifest;
	selected: BacktestResult;
	candidates: BacktestResult[];
	llmDecision?: {
		selectedIndex: number;
		reason: string;
		warnings: string[];
		rawText: string;
	};
	qualityGate: BacktestQualityGate;
	diagnostics: BacktestDiagnostics;
	livePerformance?: TradePerformanceSummary;
	forwardCalibration?: ForwardCalibrationSummary;
	signalReflection?: SignalReflectionSummary;
	oosValidation?: BacktestOosValidation;
	experiment?: BacktestExperimentSummary;
	applied: boolean;
}

export interface BacktestQualityGate {
	passed: boolean;
	reasons: string[];
	thresholds: {
		minTrades: number;
		minWinRate: number;
		minProfitFactor: number;
		minExpectancyPct: number;
	};
}

export interface BacktestPerformanceStage {
	name: string;
	durationMs: number;
	count?: number;
	details?: Record<string, string | number | boolean | null | undefined>;
}

export interface BacktestPerformanceDiagnostics {
	startedAt: string;
	finishedAt: string;
	totalMs: number;
	proposalCount: number;
	evaluatedCount: number;
	candidateCount: number;
	walkForwardCandidateCount: number;
	stages: BacktestPerformanceStage[];
	warnings: string[];
}

export interface BacktestDiagnostics {
	dataHealth: {
		candles: number;
		startTime?: string;
		endTime?: string;
		expectedIntervalMs: number;
		gaps: number;
		maxGapMs: number;
		segments: number;
		largestSegmentCandles: number;
		gapDetails: Array<{
			from: string;
			to: string;
			gapHours: number;
		}>;
		staleHours: number;
		fundingRateCandles: number;
		fundingRateMissingCandles: number;
		fundingRateCoveragePct: number;
		multiTimeframes?: Array<{
			timeframe: string;
			candles: number;
			startTime?: string;
			endTime?: string;
		}>;
		warnings: string[];
	};
	candidateWarnings: string[];
	signalReplay?: BacktestSignalReplaySummary;
	performance?: BacktestPerformanceDiagnostics;
}

export interface BacktestSignalReplayBucket {
	key: string;
	signals: number;
	wins: number;
	winRate: number;
	avgReturnPct: number;
	profitFactor: number;
	longSignals: number;
	shortSignals: number;
}

export interface BacktestSignalReplaySummary {
	totalSignals: number;
	evaluatedSignals: number;
	skippedSignals: number;
	overall: BacktestSignalReplayBucket;
	byGrade: BacktestSignalReplayBucket[];
	byDirection: BacktestSignalReplayBucket[];
	warnings: string[];
}

interface GridSeed {
	name: string;
	style: 'conservative' | 'balanced' | 'aggressive';
	momentumPrice: number;
	momentumVolume: number;
	volumeRatio: number;
	breakoutThreshold: number;
	breakoutVolume: number;
	rsiOversold: number;
	rsiOverbought: number;
	minGrade: Grade;
	weightMode: 'balanced' | 'trend' | 'reversal';
}

const GRADE_RANK: Record<Grade, number> = { C: 0, B: 1, A: 2, S: 3 };

interface BacktestTimeframeContext {
	key: string;
	timeframeMinutes: number;
	candles: OhlcvCandle[];
	closes: number[];
	rsiValues: number[];
}

interface BacktestWalkForwardSlice {
	index: number;
	train: OhlcvCandle[];
	test: OhlcvCandle[];
}

interface BacktestWalkForwardSlicePlan {
	enabled: boolean;
	skippedReason?: string;
	folds: BacktestWalkForwardSlice[];
}

type BacktestMarketData = MarketData & {
	_backtestTimeframeSources?: Record<string, string>;
};

function validateBacktestCandles(candles: OhlcvCandle[]): void {
	let previous = -Infinity;
	for (const candle of candles) {
		if (![candle.timestamp, candle.open, candle.high, candle.low, candle.close, candle.volume].every(Number.isFinite)
			|| candle.timestamp <= previous || candle.timestamp <= 0 || candle.low <= 0
			|| candle.low > Math.min(candle.open, candle.close) || candle.high < Math.max(candle.open, candle.close)
			|| candle.volume < 0 || (candle.funding_rate !== undefined && !Number.isFinite(candle.funding_rate))) throw new Error(`回测K线无效或时间重复: ${candle.timestamp}`);
		previous = candle.timestamp;
	}
}

export function loadCandlesFromCsv(filePath: string): OhlcvCandle[] {
	filePath = resolveBacktestCsvPath(filePath);
	assertNoLegacyBacktestCsv(filePath);
	const raw = fs.readFileSync(filePath, 'utf8');
	const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
	const candles: OhlcvCandle[] = [];

	for (let i = 0; i < lines.length; i++) {
		const cols = lines[i].split(',').map((v) => v.trim());
		if (i === 0 && cols[0].replace(/^\uFEFF/, '').toLowerCase() === 'timestamp') continue;
		if (cols.length < 6) throw new Error(`CSV 第 ${i + 1} 行缺少 OHLCV 字段`);

		const parsed = cols.slice(0, 6).map((v) => v === '' ? Number.NaN : Number(v));
		if (!parsed.every(Number.isFinite)) throw new Error(`CSV 第 ${i + 1} 行含无效数字`);

		const [timestamp, open, high, low, close, volume] = parsed;
		const funding_rate = cols[6] ? Number(cols[6]) : undefined;
		if (funding_rate !== undefined && !Number.isFinite(funding_rate)) throw new Error(`CSV 第 ${i + 1} 行资金费率无效`);
		candles.push({
			timestamp,
			open,
			high,
			low,
			close,
			volume,
			...(Number.isFinite(funding_rate) ? { funding_rate } : {}),
		});
	}

	candles.sort((a, b) => a.timestamp - b.timestamp);
	validateBacktestCandles(candles);
	return candles;
}

function emaSeries(values: number[], period: number): number[] {
	if (values.length === 0) return [];
	const out: number[] = [];
	const k = 2 / (period + 1);
	let ema = values[0];
	out[0] = ema;
	for (let i = 1; i < values.length; i++) {
		ema = values[i] * k + ema * (1 - k);
		out[i] = ema;
	}
	return out;
}

function rsiSeries(values: number[], period: number): number[] {
	const out = Array(values.length).fill(50) as number[];
	if (values.length <= period) return out;

	let gains = 0;
	let losses = 0;
	for (let i = 1; i <= period; i++) {
		const change = values[i] - values[i - 1];
		if (change >= 0) gains += change;
		else losses -= change;
	}

	let avgGain = gains / period;
	let avgLoss = losses / period;
	out[period] = 100 - 100 / (1 + avgGain / Math.max(avgLoss, 1e-9));

	for (let i = period + 1; i < values.length; i++) {
		const change = values[i] - values[i - 1];
		avgGain = (avgGain * (period - 1) + Math.max(change, 0)) / period;
		avgLoss = (avgLoss * (period - 1) + Math.max(-change, 0)) / period;
		out[i] = 100 - 100 / (1 + avgGain / Math.max(avgLoss, 1e-9));
	}

	return out.map((v) => (Number.isFinite(v) ? v : 50));
}

function pctChange(candles: OhlcvCandle[], index: number, bars: number): number | undefined {
	if (index - bars < 0) return undefined;
	const prev = candles[index - bars].close;
	const current = candles[index].close;
	return prev > 0 ? ((current - prev) / prev) * 100 : undefined;
}

function sumVolume(candles: OhlcvCandle[], end: number, bars: number): number | undefined {
	if (end - bars + 1 < 0) return undefined;
	let total = 0;
	for (let i = end - bars + 1; i <= end; i++) total += candles[i].volume;
	return total;
}

function avgVolume(candles: OhlcvCandle[], end: number, bars: number, windows: number): number | undefined {
	if (end - bars * windows + 1 < 0) return undefined;
	let total = 0;
	let count = 0;
	for (let start = end - bars * windows + 1; start <= end; start += bars) {
		const vol = sumVolume(candles, start + bars - 1, bars);
		if (vol === undefined) continue;
		total += vol;
		count++;
	}
	return count > 0 ? total / count : undefined;
}

function parseTimeframeMinutes(key: string): number | undefined {
	const match = /^(\d+)([mhd])$/i.exec(String(key || '').trim());
	if (!match) return undefined;
	const value = Number.parseInt(match[1], 10);
	const unit = match[2].toLowerCase();
	if (!Number.isFinite(value) || value <= 0) return undefined;
	if (unit === 'm') return value;
	if (unit === 'h') return value * 60;
	return value * 24 * 60;
}

function findCandleIndexAtOrBefore(candles: OhlcvCandle[], timestamp: number): number {
	let left = 0;
	let right = candles.length - 1;
	let found = -1;
	while (left <= right) {
		const mid = Math.floor((left + right) / 2);
		if (candles[mid].timestamp <= timestamp) {
			found = mid;
			left = mid + 1;
		} else {
			right = mid - 1;
		}
	}
	return found;
}

function buildTimeframeContext(key: string, timeframeMinutes: number, candles: OhlcvCandle[]): BacktestTimeframeContext | undefined {
	const sorted = [...candles].filter((candle) => Number.isFinite(candle.timestamp) && Number.isFinite(candle.close) && candle.close > 0).sort((a, b) => a.timestamp - b.timestamp);
	if (sorted.length === 0) return undefined;
	const closes = sorted.map((k) => k.close);
	return {
		key,
		timeframeMinutes,
		candles: sorted,
		closes,
		rsiValues: rsiSeries(closes, 14),
	};
}

function buildAuxiliaryTimeframeContexts(input: BacktestInput): BacktestTimeframeContext[] {
	const contexts: BacktestTimeframeContext[] = [];
	for (const [key, candles] of Object.entries(input.multiTimeframeCandles || {})) {
		const minutes = parseTimeframeMinutes(key);
		if (!minutes || !Array.isArray(candles) || candles.length < 20) continue;
		const context = buildTimeframeContext(key, minutes, candles);
		if (context) contexts.push(context);
	}
	return contexts.sort((a, b) => a.timeframeMinutes - b.timeframeMinutes);
}

function chooseTimeframeContext(contexts: BacktestTimeframeContext[], targetMinutes: number): BacktestTimeframeContext {
	const eligible = contexts.filter((context) => context.timeframeMinutes <= targetMinutes);
	return eligible.at(-1) || contexts[0];
}

function pctChangeFromContext(context: BacktestTimeframeContext, timestamp: number, minutes: number): number | undefined {
	const index = findCandleIndexAtOrBefore(context.candles, timestamp - context.timeframeMinutes * 60_000);
	if (index < 0) return undefined;
	return pctChange(context.candles, index, Math.max(1, Math.round(minutes / context.timeframeMinutes)));
}

function sumVolumeFromContext(context: BacktestTimeframeContext, timestamp: number, minutes: number): number | undefined {
	const index = findCandleIndexAtOrBefore(context.candles, timestamp - context.timeframeMinutes * 60_000);
	if (index < 0) return undefined;
	return sumVolume(context.candles, index, Math.max(1, Math.round(minutes / context.timeframeMinutes)));
}

function avgVolumeFromContext(context: BacktestTimeframeContext, timestamp: number, minutes: number, windows: number): number | undefined {
	const index = findCandleIndexAtOrBefore(context.candles, timestamp - context.timeframeMinutes * 60_000);
	if (index < 0) return undefined;
	const bars = Math.max(1, Math.round(minutes / context.timeframeMinutes));
	return avgVolume(context.candles, index, bars, windows);
}

function recordSource(sources: Record<string, string>, feature: string, context: BacktestTimeframeContext): void {
	sources[feature] = context.key;
}

function buildMarketData(symbol: string, candles: OhlcvCandle[], index: number, timeframeMinutes: number, rsiValues: number[], timeframeContexts: BacktestTimeframeContext[] = []): BacktestMarketData {
	const current = candles[index];
	const decisionTime = current.timestamp + timeframeMinutes * 60_000;
	const referenceWindow = candles.slice(Math.max(0, index - 20), index);
	const closeWindow = referenceWindow.length > 0 ? referenceWindow : [current];
	const high20 = Math.max(...closeWindow.map((k) => k.close));
	const low20 = Math.min(...closeWindow.map((k) => k.close));
	const atrWindow = candles.slice(Math.max(1, index - 13), index + 1);
	const atr =
		atrWindow.length > 0
			? atrWindow.reduce((sum, candle, offset) => {
					const prev = candles[Math.max(0, index - atrWindow.length + offset)]?.close ?? candle.close;
					return sum + Math.max(candle.high - candle.low, Math.abs(candle.high - prev), Math.abs(candle.low - prev));
				}, 0) / atrWindow.length
			: undefined;
	const contexts = timeframeContexts.length > 0 ? timeframeContexts : [buildTimeframeContext(`${timeframeMinutes}m`, timeframeMinutes, candles)!];
	const ctx = (minutes: number) => chooseTimeframeContext(contexts, minutes);
	const sourceContexts = {
		m1: ctx(1),
		m5: ctx(5),
		m15: ctx(15),
		h1: ctx(60),
	};
	const sources: Record<string, string> = {};
	recordSource(sources, 'priceChange1m', sourceContexts.m1);
	recordSource(sources, 'priceChange5m', sourceContexts.m5);
	recordSource(sources, 'priceChange15m', sourceContexts.m15);
	recordSource(sources, 'priceChange1h', sourceContexts.h1);
	recordSource(sources, 'volume1m', sourceContexts.m1);
	recordSource(sources, 'volume5m', sourceContexts.m5);
	recordSource(sources, 'volume15m', sourceContexts.m15);
	recordSource(sources, 'volume1h', sourceContexts.h1);
	recordSource(sources, 'volumeAvg1m', sourceContexts.m1);
	recordSource(sources, 'volumeAvg5m', sourceContexts.m5);
	recordSource(sources, 'volumeAvg15m', sourceContexts.m15);
	recordSource(sources, 'volumeAvg1h', sourceContexts.h1);

	return {
		symbol,
		price: current.close,
		timestamp: decisionTime,
		priceChange1m: pctChangeFromContext(sourceContexts.m1, decisionTime, 1),
		priceChange5m: pctChangeFromContext(sourceContexts.m5, decisionTime, 5),
		priceChange15m: pctChangeFromContext(sourceContexts.m15, decisionTime, 15),
		priceChange1h: pctChangeFromContext(sourceContexts.h1, decisionTime, 60),
		priceChange24h: pctChangeFromContext(sourceContexts.h1, decisionTime, 24 * 60),
		volume1m: sumVolumeFromContext(sourceContexts.m1, decisionTime, 1),
		volume5m: sumVolumeFromContext(sourceContexts.m5, decisionTime, 5),
		volume15m: sumVolumeFromContext(sourceContexts.m15, decisionTime, 15),
		volume1h: sumVolumeFromContext(sourceContexts.h1, decisionTime, 60),
		volumeAvg1m: avgVolumeFromContext(sourceContexts.m1, decisionTime, 1, 20),
		volumeAvg5m: avgVolumeFromContext(sourceContexts.m5, decisionTime, 5, 12),
		volumeAvg15m: avgVolumeFromContext(sourceContexts.m15, decisionTime, 15, 8),
		volumeAvg1h: avgVolumeFromContext(sourceContexts.h1, decisionTime, 60, 8),
		high24h: Math.max(...candles.slice(Math.max(0, index - Math.max(1, Math.round((24 * 60) / timeframeMinutes))), index + 1).map((k) => k.high)),
		low24h: Math.min(...candles.slice(Math.max(0, index - Math.max(1, Math.round((24 * 60) / timeframeMinutes))), index + 1).map((k) => k.low)),
		high20,
		low20,
		atr,
		rsi: rsiValues[index],
		funding_rate: Number.isFinite(Number(current.funding_rate)) ? Number(current.funding_rate) : undefined,
		_backtestTimeframeSources: sources,
	};
}

function inferDirection(results: FilterResult[], closes: number[], index: number): 'long' | 'short' {
	let longScore = 0;
	let shortScore = 0;

	for (const result of results) {
		const weight = result.filterWeight ?? 1;
		const metadata = result.metadata ?? {};
		const rawDirection = [metadata.direction, metadata.signalType, metadata.dir, metadata.actualDirection]
			.map(value => String(value ?? '').toLowerCase())
			.find(value => ['long', 'short', 'bullish', 'bearish', 'up', 'down'].includes(value)) || '';
		const normalized = rawDirection === 'bullish' || rawDirection === 'up' ? 'long' : rawDirection === 'bearish' || rawDirection === 'down' ? 'short' : rawDirection;
		if (normalized === 'long') longScore += result.score * weight;
		if (normalized === 'short') shortScore += result.score * weight;
	}

	if (longScore > shortScore) return 'long';
	if (shortScore > longScore) return 'short';

	const ema20 = emaSeries(closes.slice(0, index + 1), 20).at(-1) ?? closes[index];
	const ema50 = emaSeries(closes.slice(0, index + 1), 50).at(-1) ?? closes[index];
	return ema20 >= ema50 ? 'long' : 'short';
}

function safeJsonObject(value: unknown): Record<string, unknown> {
	try {
		const parsed = JSON.parse(String(value || '{}'));
		return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

function normalizeSignalSymbol(symbol: string): string {
	return String(symbol || '')
		.trim()
		.toUpperCase()
		.replace('-USDT', '_USDT');
}

function signalSymbolVariants(symbol: string): string[] {
	const normalized = normalizeSignalSymbol(symbol);
	const base = normalized.replace('_USDT', '');
	return Array.from(new Set([normalized, base, `${base}_USDT`, `${base}-USDT`].filter(Boolean)));
}

function normalizeSignalDirection(value: unknown): 'long' | 'short' | undefined {
	const raw = String(value || '')
		.trim()
		.toLowerCase();
	if (raw === 'long' || raw === 'bullish' || raw === 'up') return 'long';
	if (raw === 'short' || raw === 'bearish' || raw === 'down') return 'short';
	return undefined;
}

function cloneFiltersWithProposal(proposal: BacktestProposal): IFilter[] {
	const filters = createDefaultFilters();
	const proposalById = new Map(proposal.filters.map((cfg) => [cfg.id, cfg]));
	for (const filter of filters) {
		const next = proposalById.get(filter.config.id);
		if (!next) {
			filter.updateConfig({ enabled: false });
			continue;
		}
		filter.updateConfig({
			enabled: next.enabled,
			weight: next.weight,
			params: next.params,
		});
	}
	return filters;
}

function buildProposal(seed: GridSeed, timeframeMinutes: number, protectionRuntimeOverrides?: Partial<ProtectionBacktestUpdate>, horizonBars = 4): BacktestProposal {
	const normalizedHorizonBars = Math.max(1, Math.floor(Number(horizonBars) || 4));
	const horizonMinutes = Math.max(timeframeMinutes, timeframeMinutes * normalizedHorizonBars);
	const timeWindow = timeframeMinutes <= 5 ? '5m' : timeframeMinutes <= 15 ? '15m' : '1h';
	const styleAdjust =
		seed.style === 'conservative'
			? {
					weight: 0.9,
					winProb: 0.04,
					rr: 0.08,
					uncertainty: -0.06,
					cooldown: 1.8,
				}
			: seed.style === 'aggressive'
				? {
						weight: 1.12,
						winProb: -0.03,
						rr: -0.05,
						uncertainty: 0.05,
						cooldown: 0.65,
					}
				: { weight: 1, winProb: 0, rr: 0, uncertainty: 0, cooldown: 1 };
	const weights =
		seed.weightMode === 'trend'
			? {
					momentum: 1.1 * styleAdjust.weight,
					breakout: 1.1 * styleAdjust.weight,
					volume: 0.8,
					rsi: 0.55,
				}
			: seed.weightMode === 'reversal'
				? {
						momentum: 0.8 * styleAdjust.weight,
						breakout: 0.8 * styleAdjust.weight,
						volume: 0.75,
						rsi: 1.0 * styleAdjust.weight,
					}
				: {
						momentum: 1.0 * styleAdjust.weight,
						breakout: 1.0 * styleAdjust.weight,
						volume: 0.8,
						rsi: 0.75,
					};

	return {
		name: seed.name,
		style: seed.style,
		reason: `${styleName(seed.style)}风格候选：由智能回测按风险偏好生成，等待样本外和实盘小仓验证。`,
		strategySpec: {
			name: seed.name,
			family: seed.weightMode === 'trend' ? 'trend_following' : seed.weightMode === 'reversal' ? 'mean_reversion' : 'hybrid',
			style: seed.style,
			timeframeMinutes,
			horizonBars: normalizedHorizonBars,
			horizonMinutes,
			entryRules: [
				{
					filterId: 'momentum_surge',
					weight: weights.momentum,
					params: {
						priceChangeThreshold: seed.momentumPrice,
						volumeMultiplier: seed.momentumVolume,
						timeWindow,
					},
				},
				{
					filterId: 'breakout',
					weight: weights.breakout,
					params: {
						lookbackPeriod: 20,
						breakoutThreshold: seed.breakoutThreshold,
						volumeMultiplier: seed.breakoutVolume,
					},
				},
				{
					filterId: 'volume_ratio',
					weight: weights.volume,
					params: { ratioThreshold: seed.volumeRatio, timeWindow },
				},
				{
					filterId: 'rsi_extreme',
					weight: weights.rsi,
					params: {
						rsiOversold: seed.rsiOversold,
						rsiOverbought: seed.rsiOverbought,
					},
				},
			],
			riskRules: {
				minSignalGrade: seed.minGrade,
				maxLeverage: seed.style === 'conservative' ? 3 : seed.style === 'aggressive' ? 8 : 5,
				maxPositionPercent: seed.style === 'conservative' ? 0.06 : seed.style === 'aggressive' ? 0.16 : 0.1,
			},
		},
		filters: [
			{
				id: 'momentum_surge',
				name: '大动能检测',
				enabled: true,
				weight: weights.momentum,
				params: {
					priceChangeThreshold: seed.momentumPrice,
					volumeMultiplier: seed.momentumVolume,
					timeWindow,
					direction: 'both',
					requireVolume: true,
				},
			},
			{
				id: 'breakout',
				name: '高爆发检测',
				enabled: true,
				weight: weights.breakout,
				params: {
					lookbackPeriod: 20,
					breakoutThreshold: seed.breakoutThreshold,
					volumeConfirmation: true,
					volumeMultiplier: seed.breakoutVolume,
				},
			},
			{
				id: 'volume_ratio',
				name: '量比异常',
				enabled: true,
				weight: weights.volume,
				params: {
					ratioThreshold: seed.volumeRatio,
					timeWindow,
					priceChangeMin: Math.max(0.2, seed.momentumPrice / 4),
				},
			},
			{
				id: 'rsi_extreme',
				name: 'RSI极值检测',
				enabled: seed.weightMode !== 'trend',
				weight: weights.rsi,
				params: {
					rsiOversold: seed.rsiOversold,
					rsiBuyZone: Math.max(5, seed.rsiOversold - 5),
					rsiOverbought: seed.rsiOverbought,
					rsiSellZone: Math.min(95, seed.rsiOverbought + 5),
					direction: 'both',
					requireConfirmation: seed.weightMode === 'reversal',
				},
			},
		],
		runtime: {
			minSignalGrade: seed.minGrade,
			bridgeMinGrade: seed.minGrade === 'S' ? 'S' : 'A',
			enableForwardEvaluation: true,
			forwardHorizonMinutes: horizonMinutes,
			forwardMinWinProbability: clamp((seed.minGrade === 'S' ? 0.62 : 0.58) + styleAdjust.winProb, 0.5, 0.72),
			forwardMinRiskReward: clamp((seed.weightMode === 'trend' ? 1.2 : 1.12) + styleAdjust.rr, 1.02, 1.45),
			forwardMaxUncertainty: clamp((seed.minGrade === 'S' ? 0.56 : 0.64) + styleAdjust.uncertainty, 0.45, 0.72),
			forwardWaitAsBlock: seed.style !== 'aggressive',
			forwardRegimeThresholds: buildForwardRegimeThresholds(seed),
			dedupMinScoreDelta: seed.minGrade === 'S' ? 12 : 16,
			dedupCooldownMs: Math.round((timeframeMinutes <= 5 ? 180_000 : 300_000) * styleAdjust.cooldown),
			dedupGradeUpgradeBypass: seed.style !== 'conservative',
			directOpenEnabled: seed.style === 'aggressive' && seed.minGrade === 'S',
			directOpenMinGrade: seed.minGrade === 'S' ? 'S' : 'A',
			directOpenRequireDirection: true,
			directOpenUseEntryWindow: seed.style !== 'aggressive',
			directOpenMaxLeverage: seed.style === 'conservative' ? 3 : seed.style === 'aggressive' ? 8 : 5,
			directOpenMaxPositionPercent: seed.style === 'conservative' ? 0.06 : seed.style === 'aggressive' ? 0.16 : 0.1,
			directOpenCooldownMs: Math.round((seed.style === 'aggressive' ? 360_000 : 600_000) * styleAdjust.cooldown),
			directOpenRateLimitPerMinute: seed.style === 'conservative' ? 2 : seed.style === 'aggressive' ? 6 : 4,
		},
		protectionRuntime: buildProtectionRuntime(seed, timeframeMinutes, protectionRuntimeOverrides),
	};
}

function buildForwardRegimeThresholds(seed: GridSeed): Record<string, ForwardEvaluationThresholds> {
	const strict = seed.minGrade === 'S' || seed.style === 'conservative';
	const aggressive = seed.style === 'aggressive';
	const nudge = strict ? 0.03 : aggressive ? -0.02 : 0;
	const rrNudge = strict ? 0.08 : aggressive ? -0.05 : 0;
	const uncertaintyNudge = strict ? -0.04 : aggressive ? 0.04 : 0;
	const t = (minWinProbability: number, minRiskReward: number, maxUncertainty: number): ForwardEvaluationThresholds => ({
		minWinProbability: clamp(minWinProbability + nudge, 0.48, 0.76),
		minRiskReward: clamp(minRiskReward + rrNudge, 1.0, 1.8),
		maxUncertainty: clamp(maxUncertainty + uncertaintyNudge, 0.38, 0.82),
	});
	return {
		range: t(0.58, 1.22, 0.62),
		breakout: t(0.57, 1.16, 0.66),
		fake_breakout_risk: t(0.64, 1.42, 0.52),
		high_volatility: t(0.62, 1.36, 0.54),
		low_liquidity: t(0.68, 1.55, 0.48),
		unclear: t(0.6, 1.28, 0.58),
	};
}

function buildProtectionRuntime(seed: GridSeed, timeframeMinutes: number, overrides?: Partial<ProtectionBacktestUpdate>): ProtectionBacktestUpdate {
	const strict = seed.minGrade === 'S' || seed.style === 'conservative';
	const reversal = seed.weightMode === 'reversal';
	const trend = seed.weightMode === 'trend';
	const aggressive = seed.style === 'aggressive';
	return {
		ENABLE_REGIME_GATE: true,
		REGIME_SCORE_THRESHOLD: strict ? 45 : aggressive ? 30 : trend ? 34 : 38,
		OPEN_MAX_SPREAD: strict ? 1.5 : aggressive ? 3.0 : 2.2,
		OPEN_LIQUIDITY_DEPTH_MULTIPLIER: strict ? 6 : aggressive ? 3 : 5,
		SCANNER_DIRECT_OPEN_DEPTH_MULTIPLIER: strict ? 3 : aggressive ? 1.5 : 2,
		SCANNER_DECISION_SYMBOL_SCOPE_ENABLED: true,
		ENABLE_IDLE_TRIAL_OVERRIDE: !strict,
		IDLE_TRIAL_MAX_SPREAD: aggressive ? 1.8 : 1.2,
		IDLE_TRIAL_IMBALANCE_TOLERANCE: strict ? 0.03 : aggressive ? 0.08 : 0.05,
		IDLE_TRIAL_DIRECTIONAL_BIAS: strict ? 0.58 : aggressive ? 0.52 : 0.54,
		PRICE_SPIKE_PERCENT: aggressive ? 2.2 : trend ? 2.4 : reversal ? 1.2 : 1.6,
		ANTI_CHASE_MODE: strict ? 'block' : aggressive ? 'monitor' : 'degrade',
		ANTI_CHASE_EMA_DEVIATION_PCT: aggressive ? 3.4 : trend ? 3.2 : reversal ? 2.0 : 2.6,
		ANTI_CHASE_CONSECUTIVE_MOVE_PCT: aggressive ? 4.4 : trend ? 4.2 : reversal ? 2.8 : 3.4,
		OPEN_SLIPPAGE_WARN_PERCENT: strict ? 1.2 : aggressive ? 2.4 : 1.8,
		OPEN_SLIPPAGE_ROLLBACK_PERCENT: strict ? 0.8 : aggressive ? 1.6 : 1.2,
		PROBE_IN_CHOP_ENABLED: !strict || aggressive,
		PROBE_IN_CHOP_SCORE_MIN: strict ? 90 : 86,
		PROBE_IN_CHOP_VOL_RATIO_MIN: strict ? 1.5 : 1.25,
		PROBE_IN_CHOP_CAP_PERCENT: aggressive ? 0.08 : strict ? 0.04 : 0.06,
		PROBE_IN_CHOP_MAX_LEVERAGE: aggressive ? 4 : strict ? 2 : 3,
		CHOP_HIGH_SCORE_ENABLED: true,
		CHOP_HIGH_SCORE_MIN: aggressive ? 72 : strict ? 82 : 76,
		CHOP_HIGH_SCORE_CAP_PERCENT: aggressive ? 0.12 : strict ? 0.06 : 0.09,
		CHOP_HIGH_SCORE_MAX_LEVERAGE: aggressive ? 6 : strict ? 3 : 5,
		AI_RISK_TOOL_GUARD_ENABLED: true,
		AI_RISK_TOOL_MAX_STOP_LOSS_WIDEN_PERCENT: strict ? 1 : aggressive ? 2 : 1.5,
		AI_RISK_TOOL_MAX_TRAILING_STOP_LOOSEN_PERCENT: strict ? 0.5 : aggressive ? 1 : 0.8,
		AI_RISK_TOOL_MIN_PARTIAL_CLOSE_PERCENT: strict ? 15 : aggressive ? 10 : 12,
		TRAILING_CONFIRMATION_CHECKS: strict ? 4 : aggressive ? 2 : 3,
		STOPLOSS_CONFIRMATION_CHECKS: strict ? 3 : 2,
		STOPLOSS_STATUS_LOG_EVERY: 10,
		PARTIAL_PROFIT_CONFIRMATION_CHECKS: strict ? 4 : aggressive ? 2 : 3,
		TRAILING_PEAK_HOLD_MS: strict ? 180_000 : aggressive ? 90_000 : 120_000,
		MIN_PROFIT_FLOOR_PERCENT: strict ? 3.5 : aggressive ? 2.5 : 3,
		STOPLOSS_PROFIT_AWARE_FLOOR_PERCENT: strict ? -0.5 : aggressive ? -1.0 : -0.8,
		MIN_HOLD_MS_PARTIAL: Math.max(180_000, timeframeMinutes * (aggressive ? 8_000 : 12_000)),
		MIN_HOLD_MS_TRAILING: Math.max(120_000, timeframeMinutes * (aggressive ? 7_000 : 10_000)),
		MIN_HOLD_MS_STOPLOSS: 30_000,
		MIN_HOLD_MS_PYRAMID_ADD: strict ? 900_000 : aggressive ? 420_000 : 600_000,
		MIN_HOLD_MS_DYNAMIC_REDUCE: strict ? 420_000 : aggressive ? 180_000 : 300_000,
		TIME_DECAY_ENABLED: true,
		TIME_DECAY_PER_HOUR: strict ? 0.03 : aggressive ? 0.015 : 0.02,
		TIME_DECAY_MAX: strict ? 0.25 : aggressive ? 0.35 : 0.3,
		TIME_DECAY_DISABLE_ON_PROFIT: true,
		FUNDING_RATE_MONITOR_ENABLED: true,
		FUNDING_RATE_WARNING_PERCENT: -0.5,
		FUNDING_RATE_CRITICAL_PERCENT: -1.0,
		FUNDING_RATE_TRIGGER_AI_REVIEW: true,
		GLOBAL_RISK_OVERRIDE_ENABLED: true,
		GLOBAL_STOP_LOSS_LOW: strict ? -8 : aggressive ? -14 : -10,
		GLOBAL_STOP_LOSS_MID: strict ? -6 : aggressive ? -11 : -8,
		GLOBAL_STOP_LOSS_HIGH: strict ? -4.5 : aggressive ? -8 : -6,
		GLOBAL_TRAILING_STOP_L1_TRIGGER: strict ? 5 : aggressive ? 8 : 6,
		GLOBAL_TRAILING_STOP_L1_STOP_AT: strict ? 2.2 : aggressive ? 3.2 : 2.6,
		GLOBAL_TRAILING_STOP_L2_TRIGGER: strict ? 10 : aggressive ? 15 : 12,
		GLOBAL_TRAILING_STOP_L2_STOP_AT: strict ? 5 : aggressive ? 7 : 6,
		GLOBAL_TRAILING_STOP_L3_TRIGGER: strict ? 18 : aggressive ? 26 : 22,
		GLOBAL_TRAILING_STOP_L3_STOP_AT: strict ? 10 : aggressive ? 14 : 12,
		GLOBAL_PARTIAL_PROFIT_S1_TRIGGER: strict ? 6 : aggressive ? 10 : 8,
		GLOBAL_PARTIAL_PROFIT_S1_CLOSE_PCT: strict ? 35 : aggressive ? 25 : 30,
		GLOBAL_PARTIAL_PROFIT_S2_TRIGGER: strict ? 12 : aggressive ? 18 : 15,
		GLOBAL_PARTIAL_PROFIT_S2_CLOSE_PCT: strict ? 70 : aggressive ? 55 : 65,
		GLOBAL_PARTIAL_PROFIT_S3_TRIGGER: strict ? 20 : aggressive ? 30 : 25,
		GLOBAL_PARTIAL_PROFIT_S3_CLOSE_PCT: 100,
		DYNAMIC_REDUCE_CONFIRMATION_CHECKS: strict ? 3 : aggressive ? 1 : 2,
		DYNREDUCE_MIN_PNL_PCT: aggressive ? 0.1 : 0.2,
		DYNREDUCE_MAX_ACCUMULATED_PCT: strict ? 25 : aggressive ? 40 : 30,
		DYNREDUCE_MIN_NET_PNL_USDT: strict ? 1.5 : aggressive ? 0.5 : 1,
		DYNREDUCE_MIN_FEE_COVER_MULTIPLIER: strict ? 3 : aggressive ? 1.5 : 2,
		DYNREDUCE_ALLOW_LOSS_REDUCE: aggressive,
		DYNREDUCE_LOSS_MIN_PNL_PCT: strict ? 1.5 : aggressive ? 0.8 : 1.2,
		DYNREDUCE_LOSS_CONFIRMATION_CHECKS: strict ? 4 : aggressive ? 2 : 3,
		LOW_EFFICIENCY_EXIT_ENABLED: true,
		LOW_EFFICIENCY_EXIT_MIN_MINUTES: strict ? 180 : aggressive ? 90 : 120,
		LOW_EFFICIENCY_EXIT_MAX_ABS_PNL_PCT: strict ? 0.8 : aggressive ? 1.4 : 1,
		LOW_EFFICIENCY_EXIT_MIN_NET_PNL_USDT: strict ? 0.4 : aggressive ? 0.1 : 0.2,
		LOW_EFFICIENCY_EXIT_FEE_COVER_MULTIPLIER: strict ? 2.5 : aggressive ? 1.5 : 2,
		BACKTEST_SIMULATE_PARTIAL_PROFIT: true,
		BACKTEST_SIMULATE_TRAILING_STOP: true,
		BACKTEST_SIMULATE_STOP_LOSS: true,
		BACKTEST_SIMULATE_DYNAMIC_REDUCE: true,
		BACKTEST_SIMULATE_PYRAMID_ADD: trend || aggressive,
		...overrides,
	};
}

function hasUsableForwardCalibration(summary?: ForwardCalibrationSummary): summary is ForwardCalibrationSummary & {successRate:number;avgReturnPct:number} {
  // This API currently contains only legacy_unverified observations, including persisted pre-scope reports.
  // Strict outcome reports require a separate validated experiment protocol before calibration may consume them.
  return false;
}

function blendThreshold(current: number, suggested: number | undefined, min: number, max: number): number {
	if (!Number.isFinite(Number(suggested))) return current;
	const blended = current * 0.65 + Number(suggested) * 0.35;
	return clamp(blended, min, max);
}

function applyForwardCalibrationToProposal(proposal: BacktestProposal, summary?: ForwardCalibrationSummary): BacktestProposal {
	if (!hasUsableForwardCalibration(summary)) return proposal;
	const recommendation = summary.recommendation || {};
	return {
		...proposal,
		reason: `${proposal.reason} 已结合前瞻评估真实结算样本(${summary.total}条)校准运行阈值。`,
		runtime: {
			...proposal.runtime,
			forwardMinWinProbability: blendThreshold(proposal.runtime.forwardMinWinProbability, recommendation.suggestedMinWinProbability, 0.5, 0.74),
			forwardMinRiskReward: blendThreshold(proposal.runtime.forwardMinRiskReward, recommendation.suggestedMinRiskReward, 1.02, 1.8),
			forwardMaxUncertainty: blendThreshold(proposal.runtime.forwardMaxUncertainty, recommendation.suggestedMaxUncertainty, 0.42, 0.82),
			forwardRegimeThresholds: calibrateForwardRegimeThresholds(proposal.runtime.forwardRegimeThresholds, recommendation),
		},
	};
}

function buildForwardCalibrationVariants(proposals: BacktestProposal[], summary?: ForwardCalibrationSummary): BacktestProposal[] {
	if (!hasUsableForwardCalibration(summary)) return proposals;
	const variants: BacktestProposal[] = [];
	for (const proposal of proposals) {
		variants.push({
			...proposal,
			name: `${proposal.name}-forward-calibration-off`,
			reason: `${proposal.reason} 未使用前瞻校准建议，保留原始前瞻阈值作为对照候选。`,
		});
		variants.push(
			applyForwardCalibrationToProposal(
				{
					...proposal,
					name: `${proposal.name}-forward-calibrated`,
				},
				summary,
			),
		);
	}
	return variants;
}

function calibrateForwardRegimeThresholds(
	thresholds: Record<string, ForwardEvaluationThresholds>,
	recommendation: ForwardCalibrationSummary['recommendation'],
): Record<string, ForwardEvaluationThresholds> {
	const next: Record<string, ForwardEvaluationThresholds> = {};
	for (const [regime, value] of Object.entries(thresholds || {})) {
		next[regime] = {
			...value,
			minWinProbability: blendThreshold(Number(value.minWinProbability), recommendation.suggestedMinWinProbability, 0.48, 0.78),
			minRiskReward: blendThreshold(Number(value.minRiskReward), recommendation.suggestedMinRiskReward, 1, 1.9),
			maxUncertainty: blendThreshold(Number(value.maxUncertainty), recommendation.suggestedMaxUncertainty, 0.35, 0.85),
		};
	}
	return next;
}

function relaxForwardThresholds(thresholds: Record<string, ForwardEvaluationThresholds>, level: number): Record<string, ForwardEvaluationThresholds> {
	const next: Record<string, ForwardEvaluationThresholds> = {};
	for (const [regime, value] of Object.entries(thresholds || {})) {
		next[regime] = {
			minWinProbability: clamp(Number(value.minWinProbability) - 0.035 * level, 0.48, 0.78),
			minRiskReward: clamp(Number(value.minRiskReward) - 0.08 * level, 1, 1.9),
			maxUncertainty: clamp(Number(value.maxUncertainty) + 0.05 * level, 0.35, 0.85),
		};
	}
	return next;
}

function buildForwardRelaxedProposal(proposal: BacktestProposal, level: number): BacktestProposal {
	return {
		...proposal,
		name: `${proposal.name}-forward-relaxed-${level}`,
		reason: `${proposal.reason} 前瞻评估在历史样本中过度拦截，已生成第 ${level} 档放宽校准候选，避免样本数失真。`,
		runtime: {
			...proposal.runtime,
			forwardMinWinProbability: clamp(proposal.runtime.forwardMinWinProbability - 0.035 * level, 0.48, 0.78),
			forwardMinRiskReward: clamp(proposal.runtime.forwardMinRiskReward - 0.08 * level, 1, 1.9),
			forwardMaxUncertainty: clamp(proposal.runtime.forwardMaxUncertainty + 0.05 * level, 0.35, 0.85),
			forwardWaitAsBlock: level <= 1 ? proposal.runtime.forwardWaitAsBlock : false,
			forwardRegimeThresholds: relaxForwardThresholds(proposal.runtime.forwardRegimeThresholds, level),
		},
	};
}

function buildForwardDisabledProposal(proposal: BacktestProposal): BacktestProposal {
	return {
		...proposal,
		name: `${proposal.name}-forward-off`,
		reason: `${proposal.reason} 前瞻评估在历史样本中过度拦截，已加入关闭前瞻评估的候选，由回测结果决定是否保留该保护。`,
		runtime: {
			...proposal.runtime,
			enableForwardEvaluation: false,
			forwardWaitAsBlock: false,
		},
	};
}

function needsForwardRelaxation(result: BacktestResult, input: BacktestInput): boolean {
	const minimumCandidateTrades = Math.max(5, Math.floor(input.minTrades / 2));
	const forwardTouched = result.metrics.forwardBlocked + result.metrics.forwardWaited;
	if (result.metrics.trades >= minimumCandidateTrades) return false;
	if (result.metrics.forwardEvaluated <= 0 || forwardTouched <= 0) return false;
	return forwardTouched / Math.max(1, result.metrics.forwardEvaluated) >= 0.35;
}

function buildGrid(
	timeframeMinutes: number,
	enabledStyles?: BacktestInput['proposalStyles'],
	protectionRuntimeOverrides?: Partial<ProtectionBacktestUpdate>,
	maxGridSeeds?: number,
	horizonBars = 4,
): BacktestProposal[] {
	const styleSet = new Set(enabledStyles?.length ? enabledStyles : ['conservative', 'balanced', 'aggressive']);
	const balancedSeeds: GridSeed[] = [];
	if (styleSet.has('balanced')) {
		for (const minGrade of ['A', 'S'] as Grade[]) {
			for (const weightMode of ['balanced', 'trend', 'reversal'] as const) {
				for (const momentumPrice of [1.0, 1.5, 2.0, 2.8]) {
					for (const momentumVolume of [1.4, 1.8, 2.2]) {
						for (const volumeRatio of [1.5, 2.0, 2.6]) {
							for (const breakoutThreshold of [0.2, 0.4, 0.7]) {
								balancedSeeds.push({
									name: `balanced-${weightMode}-m${momentumPrice}-v${volumeRatio}-b${breakoutThreshold}-${minGrade}`,
									style: 'balanced',
									momentumPrice,
									momentumVolume,
									volumeRatio,
									breakoutThreshold,
									breakoutVolume: momentumVolume,
									rsiOversold: weightMode === 'reversal' ? 28 : 25,
									rsiOverbought: weightMode === 'reversal' ? 72 : 75,
									minGrade,
									weightMode,
								});
							}
						}
					}
				}
			}
		}
	}
	const styleSeeds = buildStyleSeeds().filter((seed) => styleSet.has(seed.style));
	const seeds = [...styleSeeds, ...balancedSeeds];
	const limit = Math.max(0, Math.floor(Number(maxGridSeeds ?? getBacktestEnv("INTELLIGENT_BACKTEST_MAX_GRID_SEEDS") ?? 96)));
	const limitedSeeds = limit > 0 ? selectDiverseGridSeeds(seeds, styleSeeds, limit) : seeds;
	return limitedSeeds.map((seed) => buildProposal(seed, timeframeMinutes, protectionRuntimeOverrides, horizonBars));
}

function selectDiverseGridSeeds(seeds: GridSeed[], prioritySeeds: GridSeed[], limit: number): GridSeed[] {
	if (seeds.length <= limit) return seeds;
	const selected: GridSeed[] = [];
	const used = new Set<string>();
	const push = (seed: GridSeed | undefined) => {
		if (!seed || used.has(seed.name) || selected.length >= limit) return;
		selected.push(seed);
		used.add(seed.name);
	};

	// 中文注释：先保留手工基础种子，再对大网格按风格/权重/等级分桶抽样，避免上限截断后参数集中在一小片区域。
	for (const seed of prioritySeeds) push(seed);
	const remainingLimit = limit - selected.length;
	if (remainingLimit <= 0) return selected;

	const buckets = new Map<string, GridSeed[]>();
	for (const seed of seeds) {
		if (used.has(seed.name)) continue;
		const key = `${seed.style}|${seed.weightMode}|${seed.minGrade}`;
		const bucket = buckets.get(key) || [];
		bucket.push(seed);
		buckets.set(key, bucket);
	}
	const bucketEntries = Array.from(buckets.entries()).sort(([a], [b]) => a.localeCompare(b));
	const quotas = allocateBucketQuotas(
		bucketEntries.map(([, bucket]) => bucket.length),
		remainingLimit,
	);
	const sampledBuckets = bucketEntries.map(([, bucket], index) => takeSpread(bucket, quotas[index]));
	let cursor = 0;
	while (selected.length < limit) {
		let added = false;
		for (const bucket of sampledBuckets) {
			if (cursor < bucket.length) {
				push(bucket[cursor]);
				added = true;
			}
			if (selected.length >= limit) break;
		}
		if (!added) break;
		cursor++;
	}
	return selected;
}

function allocateBucketQuotas(sizes: number[], limit: number): number[] {
	const quotas = sizes.map(() => 0);
	let remaining = Math.min(
		limit,
		sizes.reduce((sum, size) => sum + size, 0),
	);
	while (remaining > 0) {
		let added = false;
		for (let i = 0; i < sizes.length && remaining > 0; i++) {
			if (quotas[i] >= sizes[i]) continue;
			quotas[i]++;
			remaining--;
			added = true;
		}
		if (!added) break;
	}
	return quotas;
}

function takeSpread<T>(items: T[], count: number): T[] {
	if (count <= 0) return [];
	if (count >= items.length) return [...items];
	if (count === 1) return [items[Math.floor((items.length - 1) / 2)]];
	const out: T[] = [];
	const used = new Set<number>();
	for (let i = 0; i < count; i++) {
		const index = Math.round((i * (items.length - 1)) / (count - 1));
		if (!used.has(index)) {
			out.push(items[index]);
			used.add(index);
		}
	}
	for (let i = 0; out.length < count && i < items.length; i++) {
		if (!used.has(i)) out.push(items[i]);
	}
	return out;
}

function buildStyleSeeds(): GridSeed[] {
	return [
		{
			name: 'conservative-reversal-m1.2-v2.2-b0.2-S',
			style: 'conservative',
			momentumPrice: 1.2,
			momentumVolume: 2.2,
			volumeRatio: 2.4,
			breakoutThreshold: 0.2,
			breakoutVolume: 2.2,
			rsiOversold: 24,
			rsiOverbought: 76,
			minGrade: 'S',
			weightMode: 'reversal',
		},
		{
			name: 'conservative-balanced-m1.5-v2.0-b0.4-S',
			style: 'conservative',
			momentumPrice: 1.5,
			momentumVolume: 2.0,
			volumeRatio: 2.2,
			breakoutThreshold: 0.4,
			breakoutVolume: 2.0,
			rsiOversold: 25,
			rsiOverbought: 75,
			minGrade: 'S',
			weightMode: 'balanced',
		},
		{
			name: 'adaptive-balanced-m1.8-v1.8-b0.4-A',
			style: 'balanced',
			momentumPrice: 1.8,
			momentumVolume: 1.8,
			volumeRatio: 2.0,
			breakoutThreshold: 0.4,
			breakoutVolume: 1.8,
			rsiOversold: 27,
			rsiOverbought: 73,
			minGrade: 'A',
			weightMode: 'balanced',
		},
		{
			name: 'aggressive-trend-m2.2-v1.5-b0.7-A',
			style: 'aggressive',
			momentumPrice: 2.2,
			momentumVolume: 1.5,
			volumeRatio: 1.6,
			breakoutThreshold: 0.7,
			breakoutVolume: 1.5,
			rsiOversold: 30,
			rsiOverbought: 70,
			minGrade: 'A',
			weightMode: 'trend',
		},
		{
			name: 'aggressive-breakout-m2.8-v1.4-b0.7-A',
			style: 'aggressive',
			momentumPrice: 2.8,
			momentumVolume: 1.4,
			volumeRatio: 1.5,
			breakoutThreshold: 0.7,
			breakoutVolume: 1.4,
			rsiOversold: 30,
			rsiOverbought: 70,
			minGrade: 'A',
			weightMode: 'trend',
		},
	];
}

function styleName(style: GridSeed['style']): string {
	if (style === 'conservative') return '保守';
	if (style === 'aggressive') return '激进';
	return '均衡';
}

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value));
}

function evaluateProtectionGate(data: MarketData, protection?: ProtectionBacktestUpdate, legacyAntiChase = false): 'pass' | 'degrade' | 'block' {
	if (!protection) return 'pass';
	if (protection.ENABLE_REGIME_GATE && Number.isFinite(data.spread)) {
		const maxSpread = Math.max(0.1, Number(protection.OPEN_MAX_SPREAD) || 3);
		if (Math.abs(Number(data.spread)) > maxSpread) return 'block';
	}
	if (protection.FUNDING_RATE_MONITOR_ENABLED && Number.isFinite(data.funding_rate)) {
		const fundingRatePercent = Number(data.funding_rate) * 100;
		if (fundingRatePercent <= Number(protection.FUNDING_RATE_CRITICAL_PERCENT || -1)) return 'degrade';
	}
	if (!legacyAntiChase) return 'pass';
	const priceMoves = [data.priceChange1m, data.priceChange5m, data.priceChange15m, data.priceChange1h].filter((v): v is number => Number.isFinite(v));
	const maxAbsMove = priceMoves.length > 0 ? Math.max(...priceMoves.map((v) => Math.abs(v))) : 0;
	const threshold = Math.max(0.1, Number(protection.PRICE_SPIKE_PERCENT) || 1);
	if (maxAbsMove < threshold) return 'pass';
	return protection.ANTI_CHASE_MODE === 'block' ? 'block' : protection.ANTI_CHASE_MODE === 'monitor' ? 'pass' : 'degrade';
}

interface BacktestPositionOutcome {
	events?: LedgerEvent[];
	equityPath?: PositionEquityPoint[];
	reservedMarginWeight?: number;
	returnPct: number;
	reason: 'horizon' | 'partial_profit' | 'trailing_stop' | 'stop_loss' | 'dynamic_reduce' | 'low_efficiency';
	entryPrice: number;
	exitIndex: number;
	exitPrice: number;
	maxFavorablePct: number;
	maxAdversePct: number;
	partialExits: number;
	dynamicReductions: number;
	pyramidAdds: number;
	lowEfficiencyExit: boolean;
	fundingCostPct: number;
	slippageCostPct: number;
	feeCostPct?: number;
	grossExecutionReturnPct?: number;
	tripleBarrier?: TripleBarrierSample;
}

type BacktestLot = { entry: number; weight: number };

interface BacktestTradeCandidate {
	symbol: string;
	signalTimeMs: number;
	exitIndex: number;
	entryTimeMs: number;
	exitTimeMs: number;
	direction: 'long' | 'short';
	entryPrice: number;
	exitPrice: number;
	marginReturnPct: number;
	outcome: BacktestPositionOutcome;
	grade: Grade;
	score: number;
	matchedFilters: string[];
	regime?: string;
	timeframeSources?: Record<string, string>;
}

type AcceptedBacktestTrade = BacktestTradeCandidate & {
	accountReturnPct: number;
	positionPercent: number;
};

interface BacktestPortfolioReplay {
	trades: AcceptedBacktestTrade[];
	totalSignals: number;
	skippedOverlap: number;
	skippedCooldown: number;
	skippedDedup: number;
	skippedMaxPositions: number;
	skippedCapital: number;
	positionPercent: number;
}

function parseTradingStrategy(): TradingStrategy {
	const strategy = String(getBacktestEnv("TRADING_STRATEGY") || 'balanced');
	const allowed = new Set([
		'conservative',
		'balanced',
		'aggressive',
		'aggressive-team',
		'ultra-short',
		'swing-trend',
		'medium-long',
		'rebate-farming',
		'ai-autonomous',
		'multi-agent-consensus',
		'alpha-beta',
		'scanner-driven',
	]);
	return allowed.has(strategy) ? (strategy as TradingStrategy) : 'balanced';
}

function buildBacktestRiskParams(protection?: ProtectionBacktestUpdate): StrategyParams {
	const params = {
		...getBacktestStrategyParams(),
	} as StrategyParams;
	if (!protection) return params;
	params.stopLoss = {
		low: protection.GLOBAL_STOP_LOSS_LOW ?? params.stopLoss.low,
		mid: protection.GLOBAL_STOP_LOSS_MID ?? params.stopLoss.mid,
		high: protection.GLOBAL_STOP_LOSS_HIGH ?? params.stopLoss.high,
	};
	params.trailingStop = {
		level1: {
			trigger: protection.GLOBAL_TRAILING_STOP_L1_TRIGGER ?? params.trailingStop.level1.trigger,
			stopAt: protection.GLOBAL_TRAILING_STOP_L1_STOP_AT ?? params.trailingStop.level1.stopAt,
		},
		level2: {
			trigger: protection.GLOBAL_TRAILING_STOP_L2_TRIGGER ?? params.trailingStop.level2.trigger,
			stopAt: protection.GLOBAL_TRAILING_STOP_L2_STOP_AT ?? params.trailingStop.level2.stopAt,
		},
		level3: {
			trigger: protection.GLOBAL_TRAILING_STOP_L3_TRIGGER ?? params.trailingStop.level3.trigger,
			stopAt: protection.GLOBAL_TRAILING_STOP_L3_STOP_AT ?? params.trailingStop.level3.stopAt,
		},
	};
	params.partialTakeProfit = {
		stage1: {
			trigger: protection.GLOBAL_PARTIAL_PROFIT_S1_TRIGGER ?? params.partialTakeProfit.stage1.trigger,
			closePercent: protection.GLOBAL_PARTIAL_PROFIT_S1_CLOSE_PCT ?? params.partialTakeProfit.stage1.closePercent,
		},
		stage2: {
			trigger: protection.GLOBAL_PARTIAL_PROFIT_S2_TRIGGER ?? params.partialTakeProfit.stage2.trigger,
			closePercent: protection.GLOBAL_PARTIAL_PROFIT_S2_CLOSE_PCT ?? params.partialTakeProfit.stage2.closePercent,
		},
		stage3: {
			trigger: protection.GLOBAL_PARTIAL_PROFIT_S3_TRIGGER ?? params.partialTakeProfit.stage3.trigger,
			closePercent: protection.GLOBAL_PARTIAL_PROFIT_S3_CLOSE_PCT ?? params.partialTakeProfit.stage3.closePercent,
		},
	};
	params.monitoringConfig = {
		...(params.monitoringConfig || {}),
		minHoldMs: {
			...(params.monitoringConfig?.minHoldMs || {}),
			partialProfit: protection.MIN_HOLD_MS_PARTIAL,
			trailingStop: protection.MIN_HOLD_MS_TRAILING,
			stopLoss: protection.MIN_HOLD_MS_STOPLOSS,
			pyramidAdd: protection.MIN_HOLD_MS_PYRAMID_ADD,
			dynamicReduce: protection.MIN_HOLD_MS_DYNAMIC_REDUCE,
		},
		timeDecay: {
			enabled: protection.TIME_DECAY_ENABLED,
			decayPerHour: protection.TIME_DECAY_PER_HOUR,
			maxDecay: protection.TIME_DECAY_MAX,
			disableOnProfit: protection.TIME_DECAY_DISABLE_ON_PROFIT,
		},
		fundingRateMonitor: {
			enabled: protection.FUNDING_RATE_MONITOR_ENABLED,
			warningThresholdPercent: protection.FUNDING_RATE_WARNING_PERCENT,
			criticalThresholdPercent: protection.FUNDING_RATE_CRITICAL_PERCENT,
			triggerAiReviewOnCritical: protection.FUNDING_RATE_TRIGGER_AI_REVIEW,
		},
	};
	return params;
}

function chooseBacktestLeverage(params: StrategyParams, proposal: BacktestProposal): number {
	const fromProposal = Number(proposal.runtime.directOpenMaxLeverage || 0);
	const fallback = Number.parseFloat(String(params.leverageRecommend?.normal || params.leverageMin || 1).replace(/[^\d.]/g, ''));
	// 候选的最大杠杆是上限，不能被策略推荐的最小杠杆反向抬高。
	return clamp(fromProposal || fallback || 1, 1, Math.max(1, params.leverageMax || fromProposal || 1));
}

function weightedEntry(lots: BacktestLot[]): number {
	const total = lots.reduce((sum, lot) => sum + lot.weight, 0);
	if (total <= 0) return 0;
	// weight 表示保证金权重，币数量与 entry 成反比。
	return total / lots.reduce((sum, lot) => sum + lot.weight / lot.entry, 0);
}

function positionPnlPercent(lots: BacktestLot[], price: number, direction: 'long' | 'short', leverage: number): number {
	const entry = weightedEntry(lots);
	if (entry <= 0 || price <= 0) return 0;
	const raw = ((price - entry) / entry) * 100;
	return (direction === 'long' ? raw : -raw) * leverage;
}

function closeLotsProRata(lots: BacktestLot[], closeWeight: number, price: number, direction: 'long' | 'short', leverage: number): number {
	const total = lots.reduce((sum, lot) => sum + lot.weight, 0);
	if (total <= 0 || closeWeight <= 0) return 0;
	const ratio = Math.min(1, closeWeight / total);
	let realized = 0;
	for (const lot of lots) {
		const weight = lot.weight * ratio;
		const raw = lot.entry > 0 ? ((price - lot.entry) / lot.entry) * 100 : 0;
		realized += weight * (direction === 'long' ? raw : -raw) * leverage;
		lot.weight -= weight;
	}
	for (let i = lots.length - 1; i >= 0; i--) {
		if (lots[i].weight <= 1e-6) lots.splice(i, 1);
	}
	return realized;
}

function getStopLossThreshold(params: StrategyParams, leverage: number): number {
	const lowThreshold = params.leverageMin + (params.leverageMax - params.leverageMin) / 3;
	const midThreshold = params.leverageMin + ((params.leverageMax - params.leverageMin) * 2) / 3;
	if (leverage > midThreshold) return params.stopLoss.high;
	if (leverage > lowThreshold) return params.stopLoss.mid;
	return params.stopLoss.low;
}

function applyTimeDecayToStopLoss(threshold: number, pnlPercent: number, holdHours: number, protection?: ProtectionBacktestUpdate): number {
	if (!protection?.TIME_DECAY_ENABLED) return threshold;
	if (pnlPercent > 0 && protection.TIME_DECAY_DISABLE_ON_PROFIT) return threshold;
	const decay = Math.min(protection.TIME_DECAY_MAX, Math.max(0, holdHours * protection.TIME_DECAY_PER_HOUR));
	return threshold * (1 - decay);
}

function checkBacktestPartial(params: StrategyParams, pnlPercent: number, closedPct: number): { closePct: number; totalPct: number } | undefined {
	const stages = [params.partialTakeProfit.stage1, params.partialTakeProfit.stage2, params.partialTakeProfit.stage3];
	for (const stage of stages) {
		if (pnlPercent >= stage.trigger && closedPct < stage.closePercent) {
			return {
				closePct: Math.max(0, stage.closePercent - closedPct),
				totalPct: stage.closePercent,
			};
		}
	}
	return undefined;
}

function checkBacktestTrailing(params: StrategyParams, peakPnl: number, currentPnl: number, minProfitFloor: number): boolean {
	const levels = [params.trailingStop.level3, params.trailingStop.level2, params.trailingStop.level1];
	for (const level of levels) {
		if (peakPnl >= level.trigger) {
			const drawdownNeed = Math.max(0, peakPnl - level.stopAt);
			const drawdownNow = Math.max(0, peakPnl - currentPnl);
			return drawdownNow >= drawdownNeed && currentPnl >= minProfitFloor;
		}
	}
	return false;
}

function directionalMomentumScore(candles: OhlcvCandle[], index: number, direction: 'long' | 'short'): number {
	const lookback = Math.max(0, index - 3);
	const start = candles[lookback]?.close || candles[index].close;
	const end = candles[index].close;
	const raw = start > 0 ? ((end - start) / start) * 100 : 0;
	const signed = direction === 'long' ? raw : -raw;
	return clamp(0.5 + signed / 3, 0, 1);
}

function resolveBacktestAccountEquityUsdt(): number {
	const parsed = Number.parseFloat(getBacktestEnv("INITIAL_BALANCE") || '1000');
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 1000;
}

function resolveBacktestSlippageAssumption(protection?: ProtectionBacktestUpdate) {
	const primary = getBacktestEnv("INTELLIGENT_BACKTEST_SLIPPAGE_PERCENT");
	const secondary = getBacktestEnv("BACKTEST_SLIPPAGE_PERCENT");
	const explicit = Number.parseFloat(primary || secondary || '');
	if (Number.isFinite(explicit) && explicit >= 0) return { percent: clamp(explicit, 0, 10),
		source: primary ? 'INTELLIGENT_BACKTEST_SLIPPAGE_PERCENT' : 'BACKTEST_SLIPPAGE_PERCENT', calibrated: false };
	return { percent: 0.18, source: 'independent_default', calibrated: false };
}
function resolveBacktestSlippagePercent(protection?: ProtectionBacktestUpdate): number {
	return resolveBacktestSlippageAssumption(protection).percent;
}

function applyAdverseSlippage(price: number, direction: 'long' | 'short', action: 'entry' | 'exit', slippagePct: number): number {
	if (price <= 0 || slippagePct <= 0) return price;
	const ratio = slippagePct / 100;
	const worseUp = (direction === 'long' && action === 'entry') || (direction === 'short' && action === 'exit');
	return price * (worseUp ? 1 + ratio : 1 - ratio);
}

function estimateCloseReturnPct(lots: BacktestLot[], closeWeight: number, price: number, direction: 'long' | 'short', leverage: number): number {
	const total = lots.reduce((sum, lot) => sum + lot.weight, 0);
	if (total <= 0 || closeWeight <= 0) return 0;
	const ratio = Math.min(1, closeWeight / total);
	let realized = 0;
	for (const lot of lots) {
		const weight = lot.weight * ratio;
		const raw = lot.entry > 0 ? ((price - lot.entry) / lot.entry) * 100 : 0;
		realized += weight * (direction === 'long' ? raw : -raw) * leverage;
	}
	return realized;
}

function estimateCloseGrossPnlUsdt(lots: BacktestLot[], closeWeight: number, price: number, direction: 'long' | 'short', leverage: number, marginUnitUsdt: number): number {
	return (estimateCloseReturnPct(lots, closeWeight, price, direction, leverage) / 100) * marginUnitUsdt;
}

function fundingCostPctForInterval(candle: OhlcvCandle, intervalMs: number, direction: 'long' | 'short', leverage: number, protection?: ProtectionBacktestUpdate): number {
	if (intervalMs <= 0) return 0; // 监控开关不能免除交易所资金费用。
	const fundingRate = Number(candle.funding_rate);
	if (!Number.isFinite(fundingRate) || fundingRate === 0) return 0;
	const fundingIntervalHours = Math.max(1, Number.parseFloat(getBacktestEnv("BACKTEST_FUNDING_INTERVAL_HOURS") || '8') || 8);
	const periods = intervalMs / 3_600_000 / fundingIntervalHours;
	const directionalCost = direction === 'long' ? fundingRate : -fundingRate;
	return directionalCost * leverage * 100 * periods;
}

function pyramidAddWeight(params: StrategyParams, layer: number): number {
	return Math.min(0.35, Math.max(0.05, 0.2 * Math.pow(params.pyramidConfig?.decay || 0.6, layer)));
}

function plannedMarginWeight(params: StrategyParams, proposal: BacktestProposal): number {
	if (!proposal.protectionRuntime?.BACKTEST_SIMULATE_PYRAMID_ADD || !params.pyramidConfig) return 1;
	const layers = Math.max(0, Math.floor(params.pyramidConfig.max_layers || 0));
	let weight = 1;
	for (let layer = 0; layer < layers; layer++) weight += pyramidAddWeight(params, layer);
	return weight;
}

function simulatePositionLifecycle(
	candles: OhlcvCandle[],
	entryIndex: number,
	horizonBars: number,
	direction: 'long' | 'short',
	input: BacktestInput,
	proposal: BacktestProposal,
): BacktestPositionOutcome {
	const protection = proposal.protectionRuntime;
	const params = buildBacktestRiskParams(protection);
	const leverage = chooseBacktestLeverage(params, proposal);
	const slippagePct = resolveBacktestSlippagePercent(protection);
	const marginUnitUsdt = resolveBacktestAccountEquityUsdt() * resolveBacktestPositionPercent(proposal);
	const entryCandle = candles[entryIndex + 1];
	if (!entryCandle) throw new Error('信号之后没有可成交的K线');
	const entryTimeMs = entryCandle.timestamp;
	const intervalMs = input.timeframeMinutes * 60_000;
	const reservedMarginWeight = plannedMarginWeight(params, proposal);
	const entryExecutionPrice = applyAdverseSlippage(entryCandle.open, direction, 'entry', slippagePct);
	const lots: BacktestLot[] = [{ entry: entryExecutionPrice, weight: 1 }];
	const maxIndex = Math.min(candles.length - 1, entryIndex + horizonBars);
	const feePct = input.feeRate * leverage * 100;
	let realized = -feePct;
	let entryFees = feePct;
	let grossExecutionReturnPct = 0;
	let exitFees = 0;
	let fundingCostPct = 0;
	let slippageCostPct = slippagePct > 0 ? leverage * slippagePct : 0;
	let closedOriginalPct = 0;
	let peakPnl = 0;
	let maxFavorablePct = 0;
	let maxAdversePct = 0;
	let partialExits = 0;
	let dynamicReductions = 0;
	let pyramidAdds = 0;
	let lowEfficiencyExit = false;
	let lastReduceIndex = -9999;
	let lastAddIndex = -9999;
	let reason: BacktestPositionOutcome['reason'] = 'horizon';
	let exitIndex = maxIndex;
	let exitPrice = candles[maxIndex].close;
	const events: LedgerEvent[] = [];
	const event = (timestamp: number, type: string, price: number | null, quantityDelta: number, grossPnlUsdt = 0, feeUsdt = 0, fundingUsdt = 0) => {
		events.push({ sequence: events.length + 1, timestamp, type, price, quantityDelta, grossPnlUsdt, feeUsdt, fundingUsdt, cashFlowUsdt: grossPnlUsdt - feeUsdt - fundingUsdt });
	};
	event(entryTimeMs, 'entry', entryExecutionPrice, marginUnitUsdt * leverage / entryExecutionPrice, 0, feePct * marginUnitUsdt / 100);

	const equityPath: PositionEquityPoint[] = [];
	const recordEquity = (timestamp: number, price: number, phase: 'entry' | 'close') => {
		const marginWeight = lots.reduce((sum, lot) => sum + lot.weight, 0);
		const point: PositionEquityPoint = {
			timestamp, phase, marginWeight,
			realizedReturnPct: realized - exitFees,
			equityReturnPct: realized - exitFees + estimateCloseReturnPct(lots, marginWeight, price, direction, leverage),
		};
		const previous = equityPath.at(-1);
		if (previous?.timestamp === timestamp && previous.phase === phase) equityPath[equityPath.length - 1] = point;
		else equityPath.push(point);
	};
	recordEquity(entryTimeMs, entryCandle.open, 'entry');

	const closeWeight = (weight: number, price: number, index: number) => {
		const executionPrice = applyAdverseSlippage(price, direction, 'exit', slippagePct);
		exitIndex = index;
		exitPrice = executionPrice;
		const actual = Math.min(
			weight,
			lots.reduce((sum, lot) => sum + lot.weight, 0),
		);
		const totalWeight = lots.reduce((sum, lot) => sum + lot.weight, 0);
		const exitNotionalWeight = totalWeight > 0
			? lots.reduce((sum, lot) => sum + lot.weight * executionPrice / lot.entry, 0) * actual / totalWeight
			: 0;
		const closedQuantity = lots.reduce((sum, lot) => sum + lot.weight * marginUnitUsdt * leverage / lot.entry, 0) * (totalWeight > 0 ? actual / totalWeight : 0);
		const closedPnl = closeLotsProRata(lots, actual, executionPrice, direction, leverage);
		event(candles[index].timestamp + intervalMs, 'exit', executionPrice, -closedQuantity, closedPnl * marginUnitUsdt / 100, exitNotionalWeight * feePct * marginUnitUsdt / 100);
		realized += closedPnl;
		grossExecutionReturnPct += closedPnl;
		exitFees += exitNotionalWeight * feePct;
		slippageCostPct += actual * leverage * slippagePct;
		if (lots.length === 0) recordEquity(candles[index].timestamp + intervalMs, executionPrice, 'close');
		return actual;
	};

	for (let j = entryIndex + 1; j <= maxIndex && lots.length > 0; j++) {
		const candle = candles[j];
		const previousTimestamp = candles[j - 1]?.timestamp ?? candles[entryIndex].timestamp;
		const intervalFundingCostPct = fundingCostPctForInterval(candles[j - 1], candle.timestamp - previousTimestamp, direction, leverage, protection)
			* lots.reduce((sum, lot) => sum + lot.weight * (j === entryIndex + 1 ? entryCandle.open : candles[j - 1].close) / lot.entry, 0);
		if (intervalFundingCostPct !== 0) {
			fundingCostPct += intervalFundingCostPct;
			realized -= intervalFundingCostPct;
			event(candle.timestamp + intervalMs, 'funding', null, 0, 0, 0, intervalFundingCostPct * marginUnitUsdt / 100);
		}
		const holdMs = candle.timestamp + intervalMs - entryTimeMs;
		const holdMinutes = holdMs / 60_000;
		const holdHours = holdMs / 3_600_000;
		const pnl = positionPnlPercent(lots, candle.close, direction, leverage);
		peakPnl = Math.max(peakPnl, pnl);
		maxFavorablePct = Math.max(maxFavorablePct, positionPnlPercent(lots, direction === "long" ? candle.high : candle.low, direction, leverage));
		maxAdversePct = Math.min(maxAdversePct, positionPnlPercent(lots, direction === "long" ? candle.low : candle.high, direction, leverage));

		if (protection?.BACKTEST_SIMULATE_STOP_LOSS !== false && holdMs >= (protection?.MIN_HOLD_MS_STOPLOSS ?? 0)) {
			const stopLoss = applyTimeDecayToStopLoss(getStopLossThreshold(params, leverage), positionPnlPercent(lots, j === entryIndex + 1 ? entryCandle.open : candles[j - 1].close, direction, leverage), holdHours, protection);
			const stopPrice = weightedEntry(lots) * (1 + (direction === "long" ? 1 : -1) * stopLoss / (100 * leverage));
			const triggeredPrice = intrabarStopPrice(candle, stopPrice, direction);
			if (triggeredPrice !== null) {
				closeWeight(
					lots.reduce((sum, lot) => sum + lot.weight, 0),
					triggeredPrice,
					j,
				);
				reason = 'stop_loss';
				events.at(-1)!.type = reason;
				break;
			}
		}

		if (protection?.BACKTEST_SIMULATE_PARTIAL_PROFIT !== false && holdMs >= (protection?.MIN_HOLD_MS_PARTIAL ?? 0)) {
			const partial = checkBacktestPartial(params, pnl, closedOriginalPct);
			if (partial) {
				const closed = closeWeight(partial.closePct / 100, candle.close, j);
				if (closed > 0) {
					closedOriginalPct = partial.totalPct;
					partialExits++;
					reason = 'partial_profit';
					events.at(-1)!.type = reason;
				}
			}
		}

		if (protection?.BACKTEST_SIMULATE_TRAILING_STOP !== false && lots.length > 0 && holdMs >= (protection?.MIN_HOLD_MS_TRAILING ?? 0)) {
			const floor = Math.max(0, Number(protection?.MIN_PROFIT_FLOOR_PERCENT ?? 3));
			if (checkBacktestTrailing(params, peakPnl, pnl, floor)) {
				closeWeight(
					lots.reduce((sum, lot) => sum + lot.weight, 0),
					candle.close,
					j,
				);
				reason = 'trailing_stop';
				events.at(-1)!.type = reason;
				break;
			}
		}

		if (protection?.BACKTEST_SIMULATE_DYNAMIC_REDUCE !== false && lots.length > 0 && holdMs >= (protection?.MIN_HOLD_MS_DYNAMIC_REDUCE ?? 0)) {
			const trendScore = directionalMomentumScore(candles, j, direction);
			const threshold = params.dynamicReduceConfig?.threshold ?? 0.65;
			const canReduceLoss = protection?.DYNREDUCE_ALLOW_LOSS_REDUCE || pnl >= (protection?.DYNREDUCE_MIN_PNL_PCT ?? 0.2);
			const cooldownBars = Math.max(1, Math.round(((params.dynamicReduceConfig?.cooldown_minutes ?? 10) * 60_000) / (input.timeframeMinutes * 60_000)));
			if (
				trendScore < threshold &&
				canReduceLoss &&
				j - lastReduceIndex >= cooldownBars &&
				dynamicReductions * (params.dynamicReduceConfig?.base_reduce_pct ?? 10) < (protection?.DYNREDUCE_MAX_ACCUMULATED_PCT ?? 30)
			) {
				const reducePct = clamp(params.dynamicReduceConfig?.base_reduce_pct ?? 10, params.dynamicReduceConfig?.min_reduce ?? 5, params.dynamicReduceConfig?.max_reduce ?? 35);
				const closeWeightTarget = reducePct / 100;
				const executionPrice = applyAdverseSlippage(candle.close, direction, 'exit', slippagePct);
				const grossPnlUsdt = estimateCloseGrossPnlUsdt(lots, closeWeightTarget, executionPrice, direction, leverage, marginUnitUsdt);
				const closeFeeEstimateUsdt = closeWeightTarget * (feePct / 100) * marginUnitUsdt;
				const minRequiredPnlUsdt = Math.max(Number(protection?.DYNREDUCE_MIN_NET_PNL_USDT ?? 1), closeFeeEstimateUsdt * Number(protection?.DYNREDUCE_MIN_FEE_COVER_MULTIPLIER ?? 3));
				// 中文注释：盈利减仓必须覆盖绝对收益和手续费门槛，亏损减仓仅在显式允许时放行。
				const closed = pnl > 0 && grossPnlUsdt < minRequiredPnlUsdt
					? 0 : closeWeight(closeWeightTarget, candle.close, j);
				if (closed > 0) {
					dynamicReductions++;
					lastReduceIndex = j;
					reason = 'dynamic_reduce';
					events.at(-1)!.type = reason;
				}
			}
		}

		if (j < maxIndex && protection?.BACKTEST_SIMULATE_PYRAMID_ADD && params.pyramidConfig && lots.length > 0 && holdMs >= (protection?.MIN_HOLD_MS_PYRAMID_ADD ?? 0)) {
			const trendScore = directionalMomentumScore(candles, j, direction);
			const maxLayers = Math.max(0, params.pyramidConfig.max_layers || 0);
			const minGapBars = Math.max(1, Math.round((protection.MIN_HOLD_MS_PYRAMID_ADD || 600_000) / (input.timeframeMinutes * 60_000)));
			if (pyramidAdds < maxLayers && j - lastAddIndex >= minGapBars && pnl >= params.pyramidConfig.min_upl_pct && trendScore >= params.pyramidConfig.trend_score_threshold) {
				const addWeight = pyramidAddWeight(params, pyramidAdds);
				const usedWeight = lots.reduce((sum, lot) => sum + lot.weight, 0);
				const allocatedEquity = reservedMarginWeight + (realized - exitFees + estimateCloseReturnPct(lots, usedWeight, candle.close, direction, leverage)) / 100;
				if (usedWeight + addWeight + addWeight * feePct / 100 <= allocatedEquity + 1e-9) {
					lots.push({
						entry: applyAdverseSlippage(candle.close, direction, 'entry', slippagePct),
						weight: addWeight,
					});
					realized -= addWeight * feePct;
					entryFees += addWeight * feePct;
					event(candle.timestamp + intervalMs, 'pyramid_add', lots.at(-1)!.entry, addWeight * marginUnitUsdt * leverage / lots.at(-1)!.entry, 0, addWeight * feePct * marginUnitUsdt / 100);
					slippageCostPct += addWeight * leverage * slippagePct;
					pyramidAdds++;
					lastAddIndex = j;
				}
			}
		}

		if (protection?.LOW_EFFICIENCY_EXIT_ENABLED && lots.length > 0 && holdMinutes >= protection.LOW_EFFICIENCY_EXIT_MIN_MINUTES) {
			const totalWeight = lots.reduce((sum, lot) => sum + lot.weight, 0);
			const executionPrice = applyAdverseSlippage(candle.close, direction, 'exit', slippagePct);
			const grossPnlUsdt = estimateCloseGrossPnlUsdt(lots, totalWeight, executionPrice, direction, leverage, marginUnitUsdt);
			const closeFeeEstimateUsdt = totalWeight * (feePct / 100) * marginUnitUsdt;
			const minRequiredPnlUsdt = Math.max(Number(protection.LOW_EFFICIENCY_EXIT_MIN_NET_PNL_USDT ?? 0.2), closeFeeEstimateUsdt * Number(protection.LOW_EFFICIENCY_EXIT_FEE_COVER_MULTIPLIER ?? 2));
			if (Math.abs(pnl) <= protection.LOW_EFFICIENCY_EXIT_MAX_ABS_PNL_PCT && (pnl <= 0 || grossPnlUsdt >= minRequiredPnlUsdt)) {
				closeWeight(
					lots.reduce((sum, lot) => sum + lot.weight, 0),
					candle.close,
					j,
				);
				lowEfficiencyExit = true;
				reason = 'low_efficiency';
				events.at(-1)!.type = reason;
				break;
			}
		}
		recordEquity(candle.timestamp + intervalMs, candle.close, 'close');
	}

	if (lots.length > 0) {
		reason = 'horizon';
		closeWeight(
			lots.reduce((sum, lot) => sum + lot.weight, 0),
			candles[maxIndex].close,
			maxIndex,
		);
		events.at(-1)!.type = 'horizon';
	}

	const initialStopMarginPct = Math.abs(getStopLossThreshold(params, leverage));
	const riskPriceFrac = initialStopMarginPct > 0 ? initialStopMarginPct / (100 * leverage) : 0;
	const firstPartialPct = params.partialTakeProfit?.stage1?.trigger;
	const tpMarginPct =
		Number.isFinite(firstPartialPct) && firstPartialPct >= initialStopMarginPct
			? firstPartialPct
			: initialStopMarginPct * 1.5;
	const tpPriceFrac = tpMarginPct > 0 ? tpMarginPct / (100 * leverage) : 0;
	const realizedReturnPct = realized - exitFees;
	const tripleBarrier =
		riskPriceFrac > 0 && tpPriceFrac > 0 && maxIndex > entryIndex
			? computeTripleBarrierSample({
					direction,
					entryPrice: entryExecutionPrice,
					stopPrice: entryExecutionPrice * (1 + (direction === 'long' ? -1 : 1) * riskPriceFrac),
					tpPrice: entryExecutionPrice * (1 + (direction === 'long' ? 1 : -1) * tpPriceFrac),
					futureCandles: candles.slice(entryIndex + 1, maxIndex + 1),
					realizedMarginReturnPct: realizedReturnPct,
					leverage,
				}) ?? undefined
			: undefined;

	return {
		equityPath,
		events,
		reservedMarginWeight,
		returnPct: realizedReturnPct,
		reason,
		entryPrice: entryExecutionPrice,
		exitIndex,
		exitPrice,
		maxFavorablePct,
		maxAdversePct,
		partialExits,
		dynamicReductions,
		pyramidAdds,
		lowEfficiencyExit,
		fundingCostPct,
		slippageCostPct,
		feeCostPct: entryFees + exitFees,
		grossExecutionReturnPct,
		...(tripleBarrier ? { tripleBarrier } : {}),
	};
}

function parsePositiveInteger(value: unknown, fallback: number): number {
	const parsed = Number.parseInt(String(value ?? ''), 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function resolveBacktestMaxPositions(): number {
	return parsePositiveInteger(getBacktestEnv("MAX_POSITIONS"), 5);
}

function resolveBacktestMaxPositionsPerSymbol(): number {
	return parsePositiveInteger(getBacktestEnv("SCANNER_AUTO_MAX_POSITIONS_PER_SYMBOL"), 1);
}

function resolveBacktestPositionPercent(proposal: BacktestProposal): number {
	const fromRuntime = Number(proposal.runtime.directOpenMaxPositionPercent);
	const fromSpec = Number(proposal.strategySpec?.riskRules?.maxPositionPercent);
	const value = Number.isFinite(fromRuntime) && fromRuntime > 0 ? fromRuntime : fromSpec;
	return clamp(Number.isFinite(value) && value > 0 ? value : 0.1, 0.01, 1);
}

function replayBacktestPortfolio(candidates: BacktestTradeCandidate[], proposal: BacktestProposal): BacktestPortfolioReplay {
	const sorted = [...candidates].sort((a, b) => a.entryTimeMs - b.entryTimeMs);
	const accepted: AcceptedBacktestTrade[] = [];
	const lastDedupSignalBySymbol = new Map<string, BacktestTradeCandidate>();
	const lastDirectOpenBySymbolSide = new Map<string, number>();
	const positionPercent = resolveBacktestPositionPercent(proposal);
	const maxPositions = resolveBacktestMaxPositions();
	const maxPositionsPerSymbol = resolveBacktestMaxPositionsPerSymbol();
	const cooldownPolicy = {
		cooldownMs: Math.max(0, Number(proposal.runtime.dedupCooldownMs || 0)),
		cooldownByGrade: SCANNER_GRADE_COOLDOWN_MS,
		minScoreDelta: Number(proposal.runtime.dedupMinScoreDelta || 0),
		gradeUpgradeBypass: Boolean(proposal.runtime.dedupGradeUpgradeBypass),
		fingerprintByFilters: false,
	};
	const directOpenCooldownMs = Math.max(0, Number(proposal.runtime.directOpenCooldownMs || 0));
	let skippedOverlap = 0;
	let skippedCooldown = 0;
	let skippedDedup = 0;
	let skippedMaxPositions = 0;
	let skippedCapital = 0;

	for (const trade of sorted) {
		const activeTrades = accepted.filter((item) => item.exitTimeMs > trade.entryTimeMs);
		const lastDedup = lastDedupSignalBySymbol.get(trade.symbol);
		if (lastDedup && trade.signalTimeMs - lastDedup.signalTimeMs < scannerSignalCooldownMs(trade.grade, cooldownPolicy)
			&& !canBypassScannerSignalCooldown(
				{ grade: trade.grade, score: trade.score, filters: trade.matchedFilters },
				{ grade: lastDedup.grade, score: lastDedup.score, filters: lastDedup.matchedFilters },
				cooldownPolicy,
			)) {
			skippedDedup++;
			continue;
		}
		lastDedupSignalBySymbol.set(trade.symbol, trade);

		if (activeTrades.length >= maxPositions) {
			skippedMaxPositions++;
			continue;
		}

		const activeSameSymbol = activeTrades.filter((item) => item.symbol === trade.symbol);
		if (activeSameSymbol.length >= maxPositionsPerSymbol) {
			skippedOverlap++;
			continue;
		}

		const activeCapital = activeTrades.reduce((sum, item) => sum + item.positionPercent * (item.outcome.reservedMarginWeight ?? 1), 0);
		const activeLoss = activeTrades.reduce((sum, item) => {
			const point = positionEquityAt(item.outcome.equityPath || [], trade.entryTimeMs);
			return sum + Math.min(0, point?.equityReturnPct ?? 0) * item.positionPercent / 100;
		}, 0);
		const entryPoint = trade.outcome.equityPath?.[0];
		const entryCost = Math.max(0, -(entryPoint?.equityReturnPct ?? 0)) * positionPercent / 100;
		const requiredCapital = positionPercent * (trade.outcome.reservedMarginWeight ?? 1) + entryCost;
		const settledCapital = 1 + accepted
			.filter(item => item.exitTimeMs <= trade.entryTimeMs)
			.reduce((sum, item) => sum + item.accountReturnPct / 100, 0);
		if (activeCapital + requiredCapital > settledCapital + activeLoss + 1e-9) {
			skippedCapital++;
			continue;
		}

		const directOpenKey = `${trade.symbol}|${trade.direction}`;
		const lastDirectOpen = lastDirectOpenBySymbolSide.get(directOpenKey) || 0;
		if (lastDirectOpen > 0 && directOpenCooldownMs > 0 && trade.entryTimeMs - lastDirectOpen < directOpenCooldownMs) {
			skippedCooldown++;
			continue;
		}

		const acceptedTrade: AcceptedBacktestTrade = {
			...trade,
			accountReturnPct: trade.marginReturnPct * positionPercent,
			positionPercent,
		};
		accepted.push(acceptedTrade);
		lastDirectOpenBySymbolSide.set(directOpenKey, trade.entryTimeMs);
	}

	return {
		trades: accepted,
		totalSignals: candidates.length,
		skippedOverlap,
		skippedCooldown,
		skippedDedup,
		skippedMaxPositions,
		skippedCapital,
		positionPercent,
	};
}

function splitContinuousSegments(candles: OhlcvCandle[], timeframeMinutes: number): OhlcvCandle[][] {
	const sorted = [...candles].sort((a, b) => a.timestamp - b.timestamp);
	const expectedIntervalMs = timeframeMinutes * 60_000;
	const segments: OhlcvCandle[][] = [];
	let current: OhlcvCandle[] = [];
	for (const candle of sorted) {
		const prev = current.at(-1);
		if (prev && candle.timestamp - prev.timestamp > expectedIntervalMs * 1.5) {
			if (current.length > 0) segments.push(current);
			current = [];
		}
		current.push(candle);
	}
	if (current.length > 0) segments.push(current);
	return segments;
}

function incrementMap(map: Map<string, number>, key: string, by = 1): void {
	map.set(key, (map.get(key) || 0) + by);
}

function recordTimeframeSources(sources: Record<string, string>, timeframeCounts: Map<string, number>, featureCounts: Map<string, Map<string, number>>): void {
	for (const [feature, timeframe] of Object.entries(sources)) {
		incrementMap(timeframeCounts, timeframe);
		const bucket = featureCounts.get(feature) || new Map<string, number>();
		incrementMap(bucket, timeframe);
		featureCounts.set(feature, bucket);
	}
}

function summarizeTimeframeAttribution(totalSignals: number, timeframeCounts: Map<string, number>, featureCounts: Map<string, Map<string, number>>): BacktestTimeframeAttribution | undefined {
	if (totalSignals <= 0 || timeframeCounts.size === 0) return undefined;
	const total = Array.from(timeframeCounts.values()).reduce((sum, count) => sum + count, 0);
	const byTimeframe = Array.from(timeframeCounts.entries())
		.map(([timeframe, count]) => ({
			timeframe,
			count,
			share: total > 0 ? count / total : 0,
		}))
		.sort((a, b) => b.count - a.count);
	const byFeature: Record<string, string> = {};
	for (const [feature, bucket] of featureCounts.entries()) {
		const dominant = Array.from(bucket.entries()).sort((a, b) => b[1] - a[1])[0];
		if (dominant) byFeature[feature] = dominant[0];
	}
	return {
		totalSignals,
		byTimeframe,
		byFeature,
	};
}

function summarizeSignalReplayBucket(key: string, rows: Array<{ returnPct: number; direction: 'long' | 'short' }>): BacktestSignalReplayBucket {
	let wins = 0;
	let grossWin = 0;
	let grossLoss = 0;
	let longSignals = 0;
	let shortSignals = 0;
	for (const row of rows) {
		if (row.direction === 'long') longSignals++;
		else shortSignals++;
		if (row.returnPct > 0) {
			wins++;
			grossWin += row.returnPct;
		} else {
			grossLoss += Math.abs(row.returnPct);
		}
	}
	const signals = rows.length;
	return {
		key,
		signals,
		wins,
		winRate: signals > 0 ? wins / signals : 0,
		avgReturnPct: signals > 0 ? rows.reduce((sum, row) => sum + row.returnPct, 0) / signals : 0,
		profitFactor: grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 99 : 0,
		longSignals,
		shortSignals,
	};
}

function groupSignalReplayRows(
	rows: Array<{
		grade: string;
		direction: 'long' | 'short';
		returnPct: number;
	}>,
	keyGetter: (row: {
		grade: string;
		direction: 'long' | 'short';
		returnPct: number;
	}) => string,
): BacktestSignalReplayBucket[] {
	const groups = new Map<string, typeof rows>();
	for (const row of rows) {
		const key = keyGetter(row) || 'unknown';
		const list = groups.get(key) || [];
		list.push(row);
		groups.set(key, list);
	}
	return Array.from(groups.entries())
		.map(([key, items]) => summarizeSignalReplayBucket(key, items))
		.sort((a, b) => b.signals - a.signals);
}

async function analyzeHistoricalSignalReplay(input: BacktestInput): Promise<BacktestSignalReplaySummary | undefined> {
	const candles = [...input.candles].sort((a, b) => a.timestamp - b.timestamp);
	const first = candles[0];
	const last = candles.at(-1);
	if (!first || !last || candles.length <= input.horizonBars + 1) return undefined;
	const symbols = signalSymbolVariants(input.symbol);
	const placeholders = symbols.map(() => '?').join(', ');
	try {
		const res = await dbClient.execute({
			sql: `SELECT symbol, timestamp, score, grade, filters, metadata
              FROM market_signals
              WHERE symbol IN (${placeholders})
                AND timestamp >= ?
                AND timestamp <= ?
              ORDER BY timestamp ASC
              LIMIT 2000`,
			args: [...symbols, first.timestamp, last.timestamp],
		});
		const replayRows: Array<{
			grade: string;
			direction: 'long' | 'short';
			returnPct: number;
		}> = [];
		let skippedSignals = 0;
		for (const row of res.rows || []) {
			const timestamp = Number((row as any).timestamp || 0);
			const metadata = safeJsonObject((row as any).metadata);
			const direction = normalizeSignalDirection(metadata.direction);
			const grade = String((row as any).grade || 'C').toUpperCase();
			const index = findCandleIndexAtOrBefore(candles, timestamp);
			if (!direction || index < 0 || index + input.horizonBars >= candles.length) {
				skippedSignals++;
				continue;
			}
			const entryPrice = Number(metadata.trigger_price || metadata.price || 0) || candles[index].close;
			const exitPrice = candles[index + input.horizonBars].close;
			if (entryPrice <= 0 || exitPrice <= 0) {
				skippedSignals++;
				continue;
			}
			const rawReturn = ((exitPrice - entryPrice) / entryPrice) * 100;
			const signedReturn = direction === 'long' ? rawReturn : -rawReturn;
			const returnPct = signedReturn - input.feeRate * 2 * 100;
			replayRows.push({ grade, direction, returnPct });
		}
		const warnings: string[] = [];
		if (replayRows.length < 20) warnings.push(`历史信号回放样本偏少：${replayRows.length} 条`);
		if (skippedSignals > 0) warnings.push(`历史信号回放跳过 ${skippedSignals} 条方向缺失或窗口不足的信号`);
		return {
			totalSignals: (res.rows || []).length,
			evaluatedSignals: replayRows.length,
			skippedSignals,
			overall: summarizeSignalReplayBucket('ALL', replayRows),
			byGrade: groupSignalReplayRows(replayRows, (row) => row.grade),
			byDirection: groupSignalReplayRows(replayRows, (row) => row.direction),
			warnings,
		};
	} catch (error) {
		logger.warn(`历史 market_signals 回放失败，已跳过: ${String(error)}`);
		return undefined;
	}
}

function boundedScore(value: number, floor: number, ceiling: number): number {
	if (ceiling <= floor) return 50;
	return clamp(((value - floor) / (ceiling - floor)) * 100, 0, 100);
}

function inverseScore(value: number, floor: number, ceiling: number): number {
	if (ceiling <= floor) return 50;
	return clamp((1 - (value - floor) / (ceiling - floor)) * 100, 0, 100);
}

function resolveDominantRegime(regimeCounts: Map<string, number>): MarketRegime | 'mixed' {
	let best: MarketRegime | 'mixed' = 'mixed';
	let bestCount = 0;
	let total = 0;
	for (const [regime, count] of regimeCounts) {
		total += count;
		if (count > bestCount) {
			best = regime as MarketRegime;
			bestCount = count;
		}
	}
	if (total === 0) return 'mixed';
	return bestCount / total >= 0.45 ? best : 'mixed';
}

function resolveScoreWeights(regime: MarketRegime | 'mixed'): Record<string, number> {
	if (regime === 'trend_up' || regime === 'trend_down' || regime === 'breakout') {
		return {
			expectancy: 0.25,
			profitFactor: 0.2,
			winRate: 0.12,
			drawdown: 0.15,
			sample: 0.1,
			balance: 0.08,
			stability: 0.1,
		};
	}
	if (regime === 'range') {
		return {
			expectancy: 0.12,
			profitFactor: 0.15,
			winRate: 0.2,
			drawdown: 0.18,
			sample: 0.1,
			balance: 0.05,
			stability: 0.2,
		};
	}
	if (regime === 'high_volatility' || regime === 'low_liquidity' || regime === 'fake_breakout_risk') {
		return {
			expectancy: 0.08,
			profitFactor: 0.16,
			winRate: 0.14,
			drawdown: 0.28,
			sample: 0.16,
			balance: 0.04,
			stability: 0.14,
		};
	}
	return {
		expectancy: 0.18,
		profitFactor: 0.18,
		winRate: 0.16,
		drawdown: 0.2,
		sample: 0.12,
		balance: 0.06,
		stability: 0.1,
	};
}

function calculateBacktestScore(
	input: BacktestInput,
	data: {
		trades: number;
		winRate: number;
		expectancyPct: number;
		profitFactor: number;
		maxDrawdownPct: number;
		longTrades: number;
		shortTrades: number;
		equityCurve: number[];
		regimeCounts: Map<string, number>;
		legacyScore: number;
	},
): { score: number; breakdown: BacktestScoreBreakdown } {
	const dominantRegime = resolveDominantRegime(data.regimeCounts);
	const weights = resolveScoreWeights(dominantRegime);
	const totalDirectionalTrades = data.longTrades + data.shortTrades;
	const longShare = totalDirectionalTrades > 0 ? data.longTrades / totalDirectionalTrades : 0.5;
	const balanceScore = totalDirectionalTrades < 10 ? 55 : inverseScore(Math.abs(longShare - 0.5), 0, 0.5);
	const positiveSteps = data.equityCurve.reduce((sum, value, index, arr) => (index > 0 && value >= arr[index - 1] ? sum + 1 : sum), 0);
	const stabilityScore = data.equityCurve.length > 1 ? (positiveSteps / (data.equityCurve.length - 1)) * 100 : 45;
	const components = {
		expectancy: boundedScore(data.expectancyPct, -0.2, 0.8),
		profitFactor: boundedScore(Math.min(data.profitFactor, 3), 0.8, 2.5),
		winRate: boundedScore(data.winRate * 100, 35, 70),
		drawdown: inverseScore(data.maxDrawdownPct, 1, 12),
		sample: boundedScore(data.trades, Math.max(3, input.minTrades * 0.4), Math.max(10, input.minTrades * 2)),
		balance: balanceScore,
		stability: clamp(stabilityScore, 0, 100),
	};
	let score = 0;
	for (const [key, weight] of Object.entries(weights)) {
		score += (components[key as keyof typeof components] || 0) * weight;
	}
	const performanceScore = data.trades > 0
		? (score - components.sample * weights.sample) / (1 - weights.sample)
		: 0;
	if (data.trades < input.minTrades) score *= Math.max(0.25, data.trades / Math.max(1, input.minTrades));
	return {
		score: Number(score.toFixed(4)),
		breakdown: {
			dominantRegime,
			regimeCounts: Object.fromEntries(data.regimeCounts),
			components: Object.fromEntries(Object.entries(components).map(([key, value]) => [key, Number(value.toFixed(2))])),
			weights,
			legacyScore: Number(data.legacyScore.toFixed(4)),
			performanceScore: Number(performanceScore.toFixed(4)),
		},
	};
}

async function evaluateProposal(input: BacktestInput, proposal: BacktestProposal): Promise<BacktestResult> {
	if ((proposal.researchFamily || input.researchLegacyAntiChase) && (input.apply || input.oosValidation !== false)) throw new Error('独立策略族目前仅允许开发集研究，不允许应用或最终留出验证');
	const scorer = new SignalScorer();
	const filters = cloneFiltersWithProposal(proposal).filter((f) => f.config.enabled);
	const minGrade = proposal.runtime.minSignalGrade;
	const forwardEvaluator =
		proposal.runtime.enableForwardEvaluation === false
			? undefined
			: new ForwardEvaluator({
					horizonMinutes: proposal.runtime.forwardHorizonMinutes,
					minWinProbability: proposal.runtime.forwardMinWinProbability,
					minRiskReward: proposal.runtime.forwardMinRiskReward,
					maxUncertainty: proposal.runtime.forwardMaxUncertainty,
					regimeThresholds: proposal.runtime.forwardRegimeThresholds,
				});
	let forwardEvaluated = 0;
	let forwardBlocked = 0;
	let forwardWaited = 0;
	const tradeCandidates: BacktestTradeCandidate[] = [];
	const signalFunnel: BacktestSignalFunnel = {
		evaluatedBars: 0, insufficientFilters: 0, directionRejected: 0, familyRejected: 0, familyMissing: {}, familyCombinations: {}, protectionBlocked: 0,
		gradeRejected: 0, forwardRejected: 0, generatedSignals: 0,
		filters: {}, scoring: { count: 0, rawSum: 0, marketCapAdjustedSum: 0, resonanceBonusSum: 0, protectionBlocked: 0, adjustedSum: 0, finalSum: 0, degraded: 0, grades: {}, contributions: {} },
	};
	const auxiliaryContexts = buildAuxiliaryTimeframeContexts(input);

	for (const candles of splitContinuousSegments(input.candles, input.timeframeMinutes)) {
		const warmup = Math.max(80, Math.round((24 * 60) / input.timeframeMinutes));
		if (candles.length <= warmup + input.horizonBars) continue;
		const closes = candles.map((k) => k.close);
		const rsiValues = rsiSeries(closes, 14);
		const pullback = proposal.researchFamily?.startsWith('trend_pullback') ? new TrendPullbackConfirmation(proposal.researchFamily !== 'trend_pullback', proposal.researchFamily.startsWith('trend_pullback_atr') ? 'atr' : proposal.researchFamily === 'trend_pullback_level' ? 'level' : 'body', ['trend_pullback_atr_close', 'trend_pullback_atr_hold', 'trend_pullback_atr_progress'].includes(proposal.researchFamily) ? 'close' : proposal.researchFamily === 'trend_pullback_atr_midpoint' ? 'midpoint' : 'extreme', proposal.researchFamily === 'trend_pullback_atr_hold' ? 'hold' : proposal.researchFamily === 'trend_pullback_atr_progress' ? 'progress' : 'none') : undefined;
		if (pullback) {
			Object.assign(pullback.diagnostics, signalFunnel.pullback?.counts);
			pullback.events.push(...(signalFunnel.pullback?.events || []));
			pullback.traces.push(...(signalFunnel.pullback?.traces || []));
			signalFunnel.pullback = { counts: pullback.diagnostics, events: pullback.events, traces: pullback.traces };
		}
		const staged = ['mean_reversion_staged', 'mean_reversion_reversal'].includes(proposal.researchFamily || '') ? new StagedReversionConfirmation(proposal.researchFamily === 'mean_reversion_reversal') : undefined;
		if (staged) Object.assign(staged.diagnostics, signalFunnel.stagedConfirmation);
		const fastEma = emaSeries(closes, FAMILY_CONFIRMATION.fastEma);
		const slowEma = proposal.researchFamily ? emaSeries(closes, FAMILY_CONFIRMATION.slowEma) : [];
		const primaryContext = buildTimeframeContext(`${input.timeframeMinutes}m`, input.timeframeMinutes, candles);
		if (!primaryContext) continue;
		const timeframeContexts = [primaryContext, ...auxiliaryContexts].sort((a, b) => a.timeframeMinutes - b.timeframeMinutes);
		for (let i = warmup; i < candles.length - input.horizonBars; i++) {
			if (input.evaluationStartTime !== undefined && candles[i].timestamp < input.evaluationStartTime) continue;
			if ((i - warmup) % 128 === 0) await yieldToEventLoop();
			signalFunnel.evaluatedBars++;
			const data = buildMarketData(input.symbol, candles, i, input.timeframeMinutes, rsiValues, timeframeContexts);
			Object.assign(data, { ema20: fastEma[i], rsi14: rsiValues[i] });
			if (input.thresholdNormalization) {
				const normalization = input.thresholdNormalization;
				if (!Number.isFinite(normalization.referenceAtrPct) || normalization.referenceAtrPct <= 0
					|| !Number.isFinite(normalization.fittedThroughTime) || normalization.fittedThroughTime > candles[i].timestamp) {
					throw new Error('ATR 参考值必须有效且仅使用当前评估之前的训练数据');
				}
				const atrPct = trailingAtrPct(candles, i - 1);
				if (!Number.isFinite(atrPct) || atrPct <= 0) throw new Error('历史 ATR 无效，不能进行阈值归一化');
				data.signalVolatilityScale = atrPct / normalization.referenceAtrPct;
			}
			let matched: FilterResult[] = [];
			const evaluations = await Promise.all(filters.map(async filter => ({ config: filter.config, result: await filter.filter(data) })));
			const familyContext = proposal.researchFamily ? { price: data.price, previousClose: candles[i - 1].close,
				rsi: rsiValues[i], previousRsi: rsiValues[i - 1], fastEma: fastEma[i], previousFastEma: fastEma[i - 1],
				slowEma: slowEma[i], previousAtr: trailingAtrPct(candles, i - 1) / 100 * candles[i - 1].close } : undefined;
			let familyEvidence = proposal.researchFamily ? evaluateFamilyEvidence(proposal, familyContext!) : [];
			if (proposal.researchFamily === 'mean_reversion_reversal') {
				const config = proposal.filters.find(f => f.id === 'family_reversal_confirmation')!;
				evaluations.push({ config, result: evaluateReversalConfirmation(candles[i], candles.slice(Math.max(0, i - 20), i), familyContext!.previousAtr, config.weight) });
			}
			if (staged) {
				familyEvidence = staged.step(i, familyContext!, familyEvidence, evaluations.find(e => e.config.id === (proposal.researchFamily === 'mean_reversion_reversal' ? 'family_reversal_confirmation' : 'volume_ratio'))?.result);
				signalFunnel.stagedConfirmation = staged.diagnostics;
			}
			for (const result of familyEvidence) {
				evaluations.push({ config: proposal.filters.find(f => f.id === result.filterId)!, result });
			}
			for (const { config, result } of evaluations) {
				const diagnostic = signalFunnel.filters![config.id] ??= { evaluated: 0, matched: 0, scoreSum: 0, failures: {} };
				diagnostic.evaluated++;
				if (result.matched) { diagnostic.matched++; diagnostic.scoreSum += result.score; }
				else {
					const meta = result.metadata || {};
					const reasons: string[] = [];
					if (meta.priceCondition === false) reasons.push('price_condition');
					if (config.id === 'rsi_extreme' && Number.isFinite(meta.rsi)) {
						if (meta.rsi >= meta.rsiOversold && meta.rsi <= meta.rsiOverbought) reasons.push('rsi_neutral');
						if (meta.priceConfirmed === false) reasons.push('price_confirmation');
					}
					if (meta.volumeCondition === false || meta.volumeConfirmed === false) reasons.push('volume_condition');
					if (meta.isHighBreakout === false && meta.isLowBreakout === false) reasons.push('no_breakout');
					if (!reasons.length) reasons.push((result.reason || 'unspecified').replace(/-?\d+(?:\.\d+)?/g, '#'));
					for (const reason of reasons) diagnostic.failures[reason] = (diagnostic.failures[reason] || 0) + 1;
				}
				if (result.matched) {
					matched.push({
						...result,
						filterId: result.filterId ?? config.id,
						filterWeight: result.filterWeight ?? config.weight,
					});
				}
			}
			if (pullback) {
				const setupDirection = directionalEvidence(matched);
				const setupCandidate: SignalCandidate = { symbol: input.symbol, timestamp: data.timestamp, marketData: data, filterResults: matched };
				const validSetup = !missingFamilyConditions(proposal, matched).length && setupDirection.eligible
					&& GRADE_RANK[scorer.gradeSignal(scorer.calculateFinalScore(setupCandidate))] >= GRADE_RANK[minGrade];
				matched = pullback.step(i, candles[i], candles[i - 1], familyEvidence.find(f => f.filterId === 'family_trend_alignment'),
					validSetup ? { direction: setupDirection.direction!, filters: matched, atr: familyContext!.previousAtr,
						level: setupDirection.direction === 'long' ? Math.max(...candles.slice(i - PULLBACK_DEPTH_RULES.levelLookback, i).map(c => c.high)) : Math.min(...candles.slice(i - PULLBACK_DEPTH_RULES.levelLookback, i).map(c => c.low)) } : undefined);
			}
			if (proposal.researchFamily) {
				const combination = matched.map(r => r.filterId).sort().join('+') || 'none';
				signalFunnel.familyCombinations![combination] = (signalFunnel.familyCombinations![combination] || 0) + 1;
			}
			const missingFamily = missingFamilyConditions(proposal, matched);
			for (const condition of missingFamily) signalFunnel.familyMissing![condition] = (signalFunnel.familyMissing![condition] || 0) + 1;
			if (matched.length < 2) {
				signalFunnel.insufficientFilters++;
				continue;
			}

			if (missingFamily.length) { signalFunnel.familyRejected!++; continue; }

			const evidence = directionalEvidence(matched);
			if (!evidence.eligible) {
				signalFunnel.directionRejected!++;
				continue;
			}
			matched = evidence.usable;

			const candidate: SignalCandidate = {
				symbol: input.symbol,
				timestamp: data.timestamp,
				marketData: data,
				filterResults: matched,
			};
			let score = scorer.calculateFinalScore(candidate);
			const scoring = signalFunnel.scoring!;
			// Only signals reaching scoring (>= 2 matches); totals preserve exact arithmetic.
			scoring.count++;
			const rawScore = scorer.calculateScore(candidate);
			scoring.rawSum += rawScore;
			const capAdjusted = rawScore * scorer.getMarketCapFactor(candidate.symbol);
			scoring.marketCapAdjustedSum += capAdjusted;
			scoring.resonanceBonusSum += score - capAdjusted;
			scoring.adjustedSum += score;
			const totalWeight = matched.reduce((sum, r) => sum + (r.filterWeight ?? 1), 0);
			for (const r of matched) scoring.contributions[r.filterId!] = (scoring.contributions[r.filterId!] || 0) + r.score * (r.filterWeight ?? 1) / totalWeight;
			const protectionDecision = evaluateProtectionGate(data, proposal.protectionRuntime, input.researchLegacyAntiChase);
			if (protectionDecision === 'block') {
				signalFunnel.protectionBlocked++;
				scoring.protectionBlocked++;
				continue;
			}
			if (protectionDecision === 'degrade') { score *= 0.86; scoring.degraded++; }
			let grade = scorer.gradeSignal(score);
			if (!input.researchLegacyAntiChase) {
				const p = proposal.protectionRuntime;
				const chase = evaluateAntiChase(candidate, grade, evidence.direction, { mode: p?.ANTI_CHASE_MODE ?? 'degrade',
					spikePct: p?.PRICE_SPIKE_PERCENT ?? 1, volMult: p?.VOLUME_SPIKE_MULTIPLIER ?? 2,
					emaDeviationPct: p?.ANTI_CHASE_EMA_DEVIATION_PCT ?? 2, consecutiveMovePct: p?.ANTI_CHASE_CONSECUTIVE_MOVE_PCT ?? 3 });
				const diagnostic = signalFunnel.antiChase ??= { evaluated: 0, blocked: 0, downgraded: 0, reasons: {} };
				diagnostic.evaluated++;
				for (const reason of chase.reasons) { const key = reason.split(':')[0]; diagnostic.reasons[key] = (diagnostic.reasons[key] || 0) + 1; }
				if (chase.blocked) { diagnostic.blocked++; signalFunnel.protectionBlocked++; scoring.protectionBlocked++; continue; }
				if (chase.finalGrade !== grade) diagnostic.downgraded++;
				grade = chase.finalGrade;
			}
			scoring.finalSum += score;
			scoring.grades[grade] = (scoring.grades[grade] || 0) + 1;
			if (GRADE_RANK[grade] < GRADE_RANK[minGrade]) {
				signalFunnel.gradeRejected++;
				continue;
			}

			const direction = evidence.direction!;
			let tradeRegime: string | undefined;
			if (forwardEvaluator) {
				forwardEvaluated++;
				const forwardEvaluation = forwardEvaluator.evaluate(candidate, score, direction);
				tradeRegime = forwardEvaluation.regime;
				if (forwardEvaluation.decision === 'block') {
					forwardBlocked++;
					signalFunnel.forwardRejected++;
					continue;
				}
				if (forwardEvaluation.decision === 'wait') {
					forwardWaited++;
					if (proposal.runtime.forwardWaitAsBlock) {
						signalFunnel.forwardRejected++;
						continue;
					}
				}
			}
			const outcome = simulatePositionLifecycle(candles, i, input.horizonBars, direction, input, proposal);
			signalFunnel.generatedSignals++;
			tradeCandidates.push({
				symbol: input.symbol,
				signalTimeMs: data.timestamp,
				exitIndex: outcome.exitIndex,
				entryTimeMs: candles[i + 1].timestamp,
				exitTimeMs: (candles[outcome.exitIndex]?.timestamp || candles[i].timestamp) + input.timeframeMinutes * 60_000,
				direction,
				entryPrice: outcome.entryPrice,
				exitPrice: outcome.exitPrice,
				marginReturnPct: outcome.returnPct,
				outcome,
				grade,
				score,
				matchedFilters: matched.map((item) => String(item.filterId || 'unknown')),
				regime: tradeRegime,
				timeframeSources: data._backtestTimeframeSources,
			});
		}
		staged?.finish();
		pullback?.finish();
	}

	const portfolio = replayBacktestPortfolio(tradeCandidates, proposal);
	const accountEquity = buildPortfolioEquity(portfolio.trades);
	const realizedTrades = [...portfolio.trades].sort((a, b) => a.exitTimeMs - b.exitTimeMs);
	const returns = realizedTrades.map((trade) => trade.accountReturnPct);
	let wins = 0;
	let losses = 0;
	let longTrades = 0;
	let shortTrades = 0;
	let partialExits = 0;
	let horizonExits = 0;
	let trailingExits = 0;
	let stopLossExits = 0;
	let dynamicReductions = 0;
	let pyramidAdds = 0;
	let lowEfficiencyExits = 0;
	let grossProfit = 0;
	let grossLoss = 0;
	let fundingCostTotalPct = 0;
	let slippageCostTotalPct = 0;
	let equity = 0;
	const maxDrawdownPct = accountEquity.maxDrawdownPct;
	const equityCurve = accountEquity.points.map(point => point.equity - 100);
	const regimeCounts = new Map<string, number>();
	const timeframeCounts = new Map<string, number>();
	const featureCounts = new Map<string, Map<string, number>>();
	for (const trade of realizedTrades) {
		if (trade.regime) regimeCounts.set(trade.regime, (regimeCounts.get(trade.regime) || 0) + 1);
		if (trade.timeframeSources) recordTimeframeSources(trade.timeframeSources, timeframeCounts, featureCounts);
		partialExits += trade.outcome.partialExits;
		dynamicReductions += trade.outcome.dynamicReductions;
		pyramidAdds += trade.outcome.pyramidAdds;
		if (trade.outcome.reason === 'horizon') horizonExits++;
		if (trade.outcome.reason === 'trailing_stop') trailingExits++;
		if (trade.outcome.reason === 'stop_loss') stopLossExits++;
		if (trade.outcome.lowEfficiencyExit) lowEfficiencyExits++;
		fundingCostTotalPct += trade.outcome.fundingCostPct;
		slippageCostTotalPct += trade.outcome.slippageCostPct;
		if (trade.direction === 'long') longTrades++;
		else shortTrades++;
		if (trade.accountReturnPct > 0) {
			wins++;
			grossProfit += trade.accountReturnPct;
		} else {
			losses++;
			grossLoss += Math.abs(trade.accountReturnPct);
		}
		equity += trade.accountReturnPct;
	}
	const ledger: NonNullable<BacktestResult['ledger']> = portfolio.trades.map((trade) => ({
		symbol: input.symbol,
		signalTime: new Date(trade.signalTimeMs).toISOString(),
		quantity: trade.outcome.events?.[0]?.quantityDelta ?? 0,
		leverage: chooseBacktestLeverage(buildBacktestRiskParams(proposal.protectionRuntime), proposal),
		marginUsdt: resolveBacktestAccountEquityUsdt() * trade.positionPercent,
		netPnlUsdt: trade.accountReturnPct * resolveBacktestAccountEquityUsdt() / 100,
		events: trade.outcome.events || [],
		entryTime: new Date(trade.entryTimeMs).toISOString(),
		exitTime: new Date(trade.exitTimeMs).toISOString(),
		direction: trade.direction,
		entryPrice: trade.entryPrice,
		exitPrice: trade.exitPrice,
		returnPct: trade.accountReturnPct,
		marginReturnPct: trade.marginReturnPct,
		positionPercent: trade.positionPercent,
		fundingCostPct: trade.outcome.fundingCostPct,
		slippageCostPct: trade.outcome.slippageCostPct,
		feeCostPct: trade.outcome.feeCostPct,
		grossExecutionReturnPct: trade.outcome.grossExecutionReturnPct,
		exitReason: trade.outcome.reason,
		maxFavorablePct: trade.outcome.maxFavorablePct,
		maxAdversePct: trade.outcome.maxAdversePct,
		...(trade.outcome.tripleBarrier ? { tripleBarrier: trade.outcome.tripleBarrier } : {}),
		grade: trade.grade,
		score: trade.score,
		matchedFilters: trade.matchedFilters,
	}));
	const tradeSamples: BacktestTradeSample[] = ledger.slice(0, 40).map(({ events: _events, ...trade }) => trade);

	const trades = returns.length;
	const avgReturnPct = trades > 0 ? returns.reduce((a, b) => a + b, 0) / trades : 0;
	const avgMarginReturnPct = trades > 0 ? realizedTrades.reduce((sum, trade) => sum + trade.marginReturnPct, 0) / trades : 0;
	const avgFundingCostPct = trades > 0 ? fundingCostTotalPct / trades : 0;
	const avgSlippageCostPct = trades > 0 ? slippageCostTotalPct / trades : 0;
	const winRate = trades > 0 ? wins / trades : 0;
	const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? 99 : 0;
	const samplePenalty = trades >= input.minTrades ? 1 : Math.max(0.1, trades / input.minTrades);
	const drawdownPenalty = 1 / (1 + Math.max(0, maxDrawdownPct) / 10);
	const expectancyPct = avgReturnPct;
	const legacyScore = (expectancyPct * 40 + winRate * 35 + Math.min(profitFactor, 3) * 8) * samplePenalty * drawdownPenalty;
	const scored = calculateBacktestScore(input, {
		trades,
		winRate,
		expectancyPct,
		profitFactor,
		maxDrawdownPct,
		longTrades,
		shortTrades,
		equityCurve,
		regimeCounts,
		legacyScore,
	});
	const monteCarloValidation = buildMonteCarloValidation(returns, input);
	const tripleBarrierSummary = summarizeTripleBarrier(
		realizedTrades.map((t) => t.outcome.tripleBarrier),
	);

	return {
		proposal,
		...((proposal.researchFamily || input.researchLegacyAntiChase) ? { validationStatus: "research_only" as const } : {}),
		slippageAssumption: resolveBacktestSlippageAssumption(proposal.protectionRuntime),
		tradeSamples,
		ledger,
		equityCurve: accountEquity.points,
		monteCarloValidation,
		metrics: {
			trades,
			wins,
			losses,
			winRate,
			avgReturnPct,
			expectancyPct,
			profitFactor,
			maxDrawdownPct,
			realizedMaxDrawdownPct: accountEquity.realizedMaxDrawdownPct,
			longTrades,
			shortTrades,
			score: scored.score,
			scoreBreakdown: scored.breakdown,
			forwardEvaluated,
			forwardBlocked,
			forwardWaited,
			partialExits,
			horizonExits,
			trailingExits,
			stopLossExits,
			dynamicReductions,
			pyramidAdds,
			lowEfficiencyExits,
			timeframeSources: summarizeTimeframeAttribution(trades, timeframeCounts, featureCounts),
			portfolioSignals: portfolio.totalSignals,
			portfolioAccepted: trades,
			portfolioSkippedOverlap: portfolio.skippedOverlap,
			portfolioSkippedCooldown: portfolio.skippedCooldown,
			portfolioSkippedDedup: portfolio.skippedDedup,
			portfolioSkippedMaxPositions: portfolio.skippedMaxPositions,
			portfolioSkippedCapital: portfolio.skippedCapital,
			avgMarginReturnPct,
			grossAccountReturnPct: equity,
			netAccountReturnPct: equity,
			profitFactorStatus: trades === 0 ? 'no_trades' : grossLoss === 0 ? 'no_losses' : 'finite',
			positionPercent: portfolio.positionPercent,
			avgFundingCostPct,
			avgSlippageCostPct,
			avgFeeCostPct: trades ? realizedTrades.reduce((sum, t) => sum + (t.outcome.feeCostPct ?? 0), 0) / trades : 0,
			avgGrossExecutionReturnPct: trades ? realizedTrades.reduce((sum, t) => sum + (t.outcome.grossExecutionReturnPct ?? 0), 0) / trades : 0,
			signalFunnel,
			...(tripleBarrierSummary ? { tripleBarrier: tripleBarrierSummary } : {}),
		},
	};
}

function buildMonteCarloValidation(returnsPct: number[], input: Pick<BacktestInput, 'minTrades'>): BacktestMonteCarloValidation {
	const validReturns = returnsPct.filter(Number.isFinite);
	const minTrades = Math.max(5, Math.floor(Number.parseInt(getBacktestEnv("INTELLIGENT_BACKTEST_MONTE_CARLO_MIN_TRADES") || '', 10) || Math.min(30, Math.max(10, input.minTrades))));
	if (validReturns.length < minTrades) {
		return {
			enabled: false,
			skippedReason: `交易样本不足：${validReturns.length} < ${minTrades}`,
			iterations: 0,
			trades: validReturns.length,
			medianTotalReturnPct: 0,
			p25TotalReturnPct: 0,
			p10TotalReturnPct: 0,
			worstTotalReturnPct: 0,
			lossProbability: 0,
			p90MaxDrawdownPct: 0,
			stable: false,
			reasons: [],
		};
	}
	const iterations = Math.max(50, Math.min(5000, Number.parseInt(getBacktestEnv("INTELLIGENT_BACKTEST_MONTE_CARLO_ITERATIONS") || '300', 10) || 300));
	const rng = createDeterministicRng(buildMonteCarloSeed(validReturns));
	const totals: number[] = [];
	const drawdowns: number[] = [];
	let losses = 0;
	for (let iteration = 0; iteration < iterations; iteration++) {
		let equity = 0;
		let peak = 0;
		let maxDrawdownPct = 0;
		for (let index = 0; index < validReturns.length; index++) {
			const sampleIndex = Math.floor(rng() * validReturns.length);
			equity += validReturns[sampleIndex] || 0;
			peak = Math.max(peak, equity);
			maxDrawdownPct = Math.max(maxDrawdownPct, ((peak - equity) / (100 + peak)) * 100);
		}
		if (equity < 0) losses++;
		totals.push(equity);
		drawdowns.push(maxDrawdownPct);
	}
	totals.sort((a, b) => a - b);
	drawdowns.sort((a, b) => a - b);
	const medianTotalReturnPct = quantile(totals, 0.5);
	const p25TotalReturnPct = quantile(totals, 0.25);
	const p10TotalReturnPct = quantile(totals, 0.1);
	const worstTotalReturnPct = totals[0] || 0;
	const lossProbability = losses / iterations;
	const p90MaxDrawdownPct = quantile(drawdowns, 0.9);
	const minP10ReturnPct = Number.parseFloat(getBacktestEnv("INTELLIGENT_BACKTEST_MONTE_CARLO_MIN_P10_RETURN_PCT") || '-2');
	const maxLossProbability = clamp(Number.parseFloat(getBacktestEnv("INTELLIGENT_BACKTEST_MONTE_CARLO_MAX_LOSS_PROBABILITY") || '0.45'), 0, 1);
	const maxP90DrawdownPct = Math.max(0.1, Number.parseFloat(getBacktestEnv("INTELLIGENT_BACKTEST_MONTE_CARLO_MAX_P90_DRAWDOWN_PCT") || '12') || 12);
	const reasons: string[] = [];
	if (p10TotalReturnPct < minP10ReturnPct) {
		reasons.push(`P10总收益偏低：${p10TotalReturnPct.toFixed(3)}% < ${minP10ReturnPct.toFixed(3)}%`);
	}
	if (lossProbability > maxLossProbability) {
		reasons.push(`亏损概率偏高：${(lossProbability * 100).toFixed(1)}% > ${(maxLossProbability * 100).toFixed(1)}%`);
	}
	if (p90MaxDrawdownPct > maxP90DrawdownPct) {
		reasons.push(`P90最大回撤偏高：${p90MaxDrawdownPct.toFixed(3)}% > ${maxP90DrawdownPct.toFixed(3)}%`);
	}
	return {
		enabled: true,
		iterations,
		trades: validReturns.length,
		medianTotalReturnPct: Number(medianTotalReturnPct.toFixed(4)),
		p25TotalReturnPct: Number(p25TotalReturnPct.toFixed(4)),
		p10TotalReturnPct: Number(p10TotalReturnPct.toFixed(4)),
		worstTotalReturnPct: Number(worstTotalReturnPct.toFixed(4)),
		lossProbability: Number(lossProbability.toFixed(4)),
		p90MaxDrawdownPct: Number(p90MaxDrawdownPct.toFixed(4)),
		stable: reasons.length === 0,
		reasons,
	};
}

function buildMonteCarloSeed(values: number[]): number {
	let seed = 2166136261;
	for (const value of values) {
		seed ^= Math.round((value + 1000) * 10000);
		seed = Math.imul(seed, 16777619);
	}
	return seed >>> 0;
}

function createDeterministicRng(seed: number): () => number {
	let state = seed || 1;
	return () => {
		state = (Math.imul(1664525, state) + 1013904223) >>> 0;
		return state / 0x100000000;
	};
}

function quantile(sortedAsc: number[], q: number): number {
	if (sortedAsc.length === 0) return 0;
	const position = clamp(q, 0, 1) * (sortedAsc.length - 1);
	const lower = Math.floor(position);
	const upper = Math.ceil(position);
	if (lower === upper) return sortedAsc[lower] || 0;
	const weight = position - lower;
	return (sortedAsc[lower] || 0) * (1 - weight) + (sortedAsc[upper] || 0) * weight;
}

function summarizeForLlm(results: BacktestResult[], livePerformance?: TradePerformanceSummary, forwardCalibration?: ForwardCalibrationSummary): string {
	return JSON.stringify(
		{
			livePerformance,
			forwardCalibration: hasUsableForwardCalibration(forwardCalibration) ? forwardCalibration : undefined,
			candidates: results.map((r, index) => ({
				index,
				name: r.proposal.name,
				style: r.proposal.style,
				reason: r.proposal.reason,
				metrics: r.metrics,
				oosValidation: r.oosValidation,
				walkForwardValidation: r.walkForwardValidation
					? {
							enabled: r.walkForwardValidation.enabled,
							stable: r.walkForwardValidation.stable,
							passedFolds: r.walkForwardValidation.passedFolds,
							evaluatedFolds: r.walkForwardValidation.evaluatedFolds,
							passRate: r.walkForwardValidation.passRate,
							avgExpectancyPct: r.walkForwardValidation.avgExpectancyPct,
							avgProfitFactor: r.walkForwardValidation.avgProfitFactor,
							worstDegradationPct: r.walkForwardValidation.worstDegradationPct,
							reasons: r.walkForwardValidation.reasons,
						}
					: undefined,
				monteCarloValidation: r.monteCarloValidation
					? {
							enabled: r.monteCarloValidation.enabled,
							stable: r.monteCarloValidation.stable,
							trades: r.monteCarloValidation.trades,
							p10TotalReturnPct: r.monteCarloValidation.p10TotalReturnPct,
							lossProbability: r.monteCarloValidation.lossProbability,
							p90MaxDrawdownPct: r.monteCarloValidation.p90MaxDrawdownPct,
							reasons: r.monteCarloValidation.reasons,
						}
					: undefined,
				runtime: r.proposal.runtime,
				protectionRuntime: r.proposal.protectionRuntime,
				filters: r.proposal.filters.map((f) => ({
					id: f.id,
					enabled: f.enabled,
					weight: f.weight,
					params: f.params,
				})),
			})),
		},
		null,
		2,
	);
}

function candidateMetricSignature(result: BacktestResult): string {
	const m = result.metrics;
	return [
		result.proposal.style,
		m.trades,
		m.winRate.toFixed(4),
		m.expectancyPct.toFixed(4),
		m.profitFactor.toFixed(3),
		m.maxDrawdownPct.toFixed(3),
		m.longTrades,
		m.shortTrades,
		m.forwardBlocked,
		m.forwardWaited,
		m.partialExits,
		m.trailingExits,
		m.stopLossExits,
		m.dynamicReductions,
		m.pyramidAdds,
		m.lowEfficiencyExits,
		m.portfolioSignals ?? 0,
		m.portfolioSkippedOverlap ?? 0,
		m.portfolioSkippedCooldown ?? 0,
		m.portfolioSkippedDedup ?? 0,
		m.portfolioSkippedMaxPositions ?? 0,
		m.portfolioSkippedCapital ?? 0,
		(m.avgFundingCostPct ?? 0).toFixed(4),
		(m.avgSlippageCostPct ?? 0).toFixed(4),
	].join('|');
}

function dedupeBacktestResults(results: BacktestResult[]): BacktestResult[] {
	const bySignature = new Map<string, BacktestResult>();
	for (const result of results) {
		const key = candidateMetricSignature(result);
		const existing = bySignature.get(key);
		if (!existing || result.metrics.score > existing.metrics.score) {
			bySignature.set(key, result);
		}
	}
	return Array.from(bySignature.values());
}

function passesQualityGate(result: BacktestResult, input: BacktestInput): boolean {
	const m = result.metrics;
	return m.trades >= input.minTrades && m.winRate >= input.minWinRate && m.profitFactor >= input.minProfitFactor && m.expectancyPct >= input.minExpectancyPct;
}

function qualityRank(result: BacktestResult, input: BacktestInput): number {
	const m = result.metrics;
	let rank = 0;
	if (passesQualityGate(result, input)) rank += 10_000;
	if (m.expectancyPct > 0) rank += 1_000;
	if (m.profitFactor >= 1) rank += 700;
	if (m.trades >= input.minTrades) rank += 500;
	if (m.winRate >= input.minWinRate) rank += 300;
	if (m.maxDrawdownPct <= 2) rank += 120;
	if (m.longTrades > 0 && m.shortTrades > 0) rank += 80;
	return rank;
}

function sortBacktestResults(results: BacktestResult[], input: BacktestInput): BacktestResult[] {
	return [...results].sort((a, b) => {
		const qualityDiff = qualityRank(b, input) - qualityRank(a, input);
		if (qualityDiff !== 0) return qualityDiff;
		return (
			scoreWithLiveGuard(b, input.livePerformance, input.forwardCalibration, input.signalReflection, input.symbol) -
			scoreWithLiveGuard(a, input.livePerformance, input.forwardCalibration, input.signalReflection, input.symbol)
		);
	});
}

function oosQualityRank(result: BacktestResult, input: BacktestInput): number {
	const validation = result.oosValidation;
	if (!validation) return qualityRank(result, input);
	let rank = qualityRank(result, input);
	rank += validation.passed ? 20_000 : -20_000;
	if (validation.overfitRisk) rank -= 2_000;
	if (validation.metrics.expectancyPct > 0) rank += 800;
	if (validation.metrics.profitFactor >= 1) rank += 500;
	if (validation.metrics.trades >= Math.max(3, Math.floor(input.minTrades * 0.25))) rank += 300;
	rank -= Math.round(validation.degradationPct * 1_000);
	return rank;
}

function sortOosValidatedCandidates(results: BacktestResult[], input: BacktestInput): BacktestResult[] {
	return [...results].sort((a, b) => {
		const oosDiff = oosQualityRank(b, input) - oosQualityRank(a, input);
		if (oosDiff !== 0) return oosDiff;
		const oosScoreDiff = (b.oosValidation?.oosScore ?? 0) - (a.oosValidation?.oosScore ?? 0);
		if (oosScoreDiff !== 0) return oosScoreDiff;
		return (
			scoreWithLiveGuard(b, input.livePerformance, input.forwardCalibration, input.signalReflection, input.symbol) -
			scoreWithLiveGuard(a, input.livePerformance, input.forwardCalibration, input.signalReflection, input.symbol)
		);
	});
}

function walkForwardQualityRank(result: BacktestResult): number {
	const validation = result.walkForwardValidation;
	if (!validation) return 0;
	if (!validation.enabled) return 200;
	let rank = validation.stable ? 10_000 : -10_000;
	rank += validation.passedFolds * 800;
	rank += Math.round(validation.passRate * 1_000);
	if (validation.avgExpectancyPct > 0) rank += 800;
	if (validation.avgProfitFactor >= 1) rank += 500;
	rank += Math.round(validation.avgScore);
	rank -= Math.round(validation.worstDegradationPct * 1_000);
	return rank;
}

function sortWalkForwardValidatedCandidates(results: BacktestResult[], input: BacktestInput): BacktestResult[] {
	return [...results].sort((a, b) => {
		const walkDiff = walkForwardQualityRank(b) - walkForwardQualityRank(a);
		if (walkDiff !== 0) return walkDiff;
		const oosDiff = oosQualityRank(b, input) - oosQualityRank(a, input);
		if (oosDiff !== 0) return oosDiff;
		return (
			scoreWithLiveGuard(b, input.livePerformance, input.forwardCalibration, input.signalReflection, input.symbol) -
			scoreWithLiveGuard(a, input.livePerformance, input.forwardCalibration, input.signalReflection, input.symbol)
		);
	});
}

function selectDiverseCandidates(results: BacktestResult[], input: BacktestInput): BacktestResult[] {
	const sorted = sortBacktestResults(dedupeBacktestResults(results), input);
	const topN = Math.max(1, input.topN);
	const enabledStyles = input.proposalStyles?.length ? input.proposalStyles : (['conservative', 'balanced', 'aggressive'] as BacktestProposal['style'][]);
	const selected: BacktestResult[] = [];
	const selectedNames = new Set<string>();
	const perStyleQuota = enabledStyles.length > 1 ? Math.max(1, Math.min(2, Math.floor(topN / enabledStyles.length))) : topN;

	for (const style of enabledStyles) {
		const styleItems = sorted.filter((item) => item.proposal.style === style).slice(0, perStyleQuota);
		for (const item of styleItems) {
			selected.push(item);
			selectedNames.add(item.proposal.name);
		}
	}

	for (const item of sorted) {
		if (selected.length >= topN) break;
		if (selectedNames.has(item.proposal.name)) continue;
		selected.push(item);
		selectedNames.add(item.proposal.name);
	}

	return sortBacktestResults(selected, input).slice(0, topN);
}

export async function applyBacktestProposal(proposal: BacktestProposal, expected?: BacktestApplicationTarget): Promise<void> {
	assertBacktestApplicationEnabled();
	if (proposal.researchOnly || proposal.strategySpec?.researchOnly) throw new Error('AI 研究候选禁止应用，包括强制应用和 StrategySpec 回滚');
	if (proposal.researchFamily) throw new Error("独立策略族仅限研究，禁止应用交易参数");
	const plan = backtestProposalWritePlan(proposal);
	const writes = [...plan.filters, ...plan.runtime, ...plan.protection];
	if (!liveBacktestReplayRequired() && expected?.currentConfigHash === undefined && expected?.targetConfigHash === undefined && expected?.baselineConfigHash === undefined) {
		await dbClient.batch(writes, "write");
	} else {
		const tx = await dbClient.transaction('write');
		try {
			const rows = await readBacktestApplicationRows(tx);
			if (expected?.currentConfigHash !== undefined && expected.currentConfigHash !== await backtestApplicationSnapshotHash(rows)) {
				throw new Error('当前配置已变更，请刷新应用预览后重试');
			}
			const projection = projectBacktestApplication(proposal, plan, rows);
			assertBacktestApplicationTarget(projection, expected);
			const replay = await inspectBacktestScannerReplay(projection);
			const replayReason = scannerReplayBlockReason(replay);
			if (replayReason) throw new ScannerReplayApplicationError(replayReason);
			if (replay.status === 'verified') {
				const { proposalHash, baselineConfigHash, targetConfigHash } = projection;
				writes.push({ sql: 'INSERT OR REPLACE INTO system_config(key,value,updated_at) VALUES(?,?,?)',
					args: [`backtest:scanner_replay:${proposalHash}`, JSON.stringify({ proposalHash, baselineConfigHash, targetConfigHash, reportHash: replay.sha256 }),
						new Date().toISOString()] });
			}
			await tx.batch(writes);
			await tx.commit();
		} finally {
			tx.close();
		}
	}
	for (const { args: [key, value] } of plan.protection) process.env[key.slice("runtime:".length)] = value;
	invalidateRuntimeConfigCache([...plan.runtime, ...plan.protection].map(({args}) => args[0]));
}

export function backtestProposalWritePlan(proposal: BacktestProposal) {
	const now = new Date().toISOString();
	return {
		filters: proposal.filters.map(filter => scannerFilterConfigStatement(filter, now)),
		runtime: scannerConfigStatements(pickBacktestRuntimeConfig(proposal.runtime), now),
		protection: Object.entries(proposal.protectionRuntime ?? {}).map(([key, value]) => ({
			sql: 'INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)',
			args: [`runtime:${key}`, String(value), now] as [string, string, string],
		})),
	};
}

function pickBacktestRuntimeConfig(runtime: Partial<RuntimeBacktestUpdate>): Partial<ScannerRuntimeConfig> {
	return {
		minSignalGrade: runtime.minSignalGrade,
		bridgeMinGrade: runtime.bridgeMinGrade,
		enableForwardEvaluation: runtime.enableForwardEvaluation,
		forwardHorizonMinutes: runtime.forwardHorizonMinutes,
		forwardMinWinProbability: runtime.forwardMinWinProbability,
		forwardMinRiskReward: runtime.forwardMinRiskReward,
		forwardMaxUncertainty: runtime.forwardMaxUncertainty,
		forwardWaitAsBlock: runtime.forwardWaitAsBlock,
		forwardRegimeThresholds: runtime.forwardRegimeThresholds as Record<string, Record<string, number>> | undefined,
		dedupMinScoreDelta: runtime.dedupMinScoreDelta,
		dedupCooldownMs: runtime.dedupCooldownMs,
		dedupGradeUpgradeBypass: runtime.dedupGradeUpgradeBypass,
		directOpenEnabled: runtime.directOpenEnabled,
		directOpenMinGrade: runtime.directOpenMinGrade,
		directOpenRequireDirection: runtime.directOpenRequireDirection,
		directOpenUseEntryWindow: runtime.directOpenUseEntryWindow,
		directOpenMaxLeverage: runtime.directOpenMaxLeverage,
		directOpenMaxPositionPercent: runtime.directOpenMaxPositionPercent,
		directOpenCooldownMs: runtime.directOpenCooldownMs,
		directOpenRateLimitPerMinute: runtime.directOpenRateLimitPerMinute,
	};
}

function pushPerformanceStage(stages: BacktestPerformanceStage[], name: string, startedAtMs: number, count?: number, details?: BacktestPerformanceStage['details']): void {
	stages.push({
		name,
		durationMs: Math.max(0, Date.now() - startedAtMs),
		...(count !== undefined ? { count } : {}),
		...(details ? { details } : {}),
	});
}

function buildBacktestPerformanceDiagnostics(input: {
	startedAtMs: number;
	finishedAtMs: number;
	proposalCount: number;
	evaluatedCount: number;
	candidateCount: number;
	walkForwardCandidateCount: number;
	stages: BacktestPerformanceStage[];
}): BacktestPerformanceDiagnostics {
	const totalMs = Math.max(0, input.finishedAtMs - input.startedAtMs);
	const warnings: string[] = [];
	const warnTotalMs = Math.max(1, Number.parseInt(getBacktestEnv("INTELLIGENT_BACKTEST_PERF_WARN_MS") || '60000', 10) || 60000);
	const warnStageMs = Math.max(1, Number.parseInt(getBacktestEnv("INTELLIGENT_BACKTEST_STAGE_WARN_MS") || '20000', 10) || 20000);
	if (totalMs > warnTotalMs) warnings.push(`回测总耗时偏高：${totalMs}ms > ${warnTotalMs}ms`);
	for (const stage of input.stages) {
		if (stage.durationMs > warnStageMs) {
			warnings.push(`阶段耗时偏高：${stage.name} ${stage.durationMs}ms > ${warnStageMs}ms`);
		}
	}
	const evaluationStage = input.stages.find((stage) => stage.name === 'train_evaluation');
	if (evaluationStage && input.evaluatedCount > 0) {
		const avgMs = evaluationStage.durationMs / Math.max(1, Number(evaluationStage.details?.evaluations || input.evaluatedCount));
		if (avgMs > 2500) warnings.push(`单次候选评估偏慢：${avgMs.toFixed(0)}ms/次`);
	}
	return {
		startedAt: new Date(input.startedAtMs).toISOString(),
		finishedAt: new Date(input.finishedAtMs).toISOString(),
		totalMs,
		proposalCount: input.proposalCount,
		evaluatedCount: input.evaluatedCount,
		candidateCount: input.candidateCount,
		walkForwardCandidateCount: input.walkForwardCandidateCount,
		stages: input.stages,
		warnings,
	};
}

async function searchTrainingCandidates(input: BacktestInput): Promise<TrainingSearchResult> {
	const all = buildGrid(input.timeframeMinutes, input.proposalStyles, input.protectionRuntimeOverrides, input.maxGridSeeds, input.horizonBars);
	const proposals = buildForwardCalibrationVariants(
		Array.from(new Map(all.map(proposal => [proposal.name, proposal])).values()), input.forwardCalibration,
	);
	if (!proposals.length) throw new Error('没有可运行的回测方案风格，请至少选择一种风格');
	const evaluated: BacktestResult[] = [];
	let evaluationCount = 0;
	const evaluate = async (proposal: BacktestProposal) => {
		const result = await evaluateProposal(input, proposal);
		evaluationCount++;
		evaluated.push(result);
		return result;
	};
	for (const proposal of proposals) {
		const result = await evaluate(proposal);
		if (needsForwardRelaxation(result, input)) {
			for (const level of [1, 2]) {
				const relaxed = await evaluate(buildForwardRelaxedProposal(proposal, level));
				if (relaxed.metrics.trades >= Math.max(5, Math.floor(input.minTrades / 2))) break;
			}
			await evaluate(buildForwardDisabledProposal(proposal));
		}
	}
	let researchProposalCount = 0;
	if (input.generateAiProposals && input.oosValidation === false) {
		const templates = all.slice(0, 6);
		const baseline = [...evaluated].sort((a,b)=>b.metrics.score-a.metrics.score)[0];
		const audit = await runResearchAssistant({ experimentId: input.experimentId!, kind: 'candidates', scope: 'research', protocol: researchProtocol(input),
			evidence: developmentEvidence(baseline.metrics, baseline.proposal, all), templates: templates.map(p=>p.strategySpec!), enabled: getBacktestEnv('BACKTEST_RESEARCH_ENABLED') === 'true' });
		researchProposalCount = audit.accepted?.length || 0;
		for (const spec of audit.accepted || []) await evaluate(researchProposal(spec, templates));
	}
	const positive = evaluated.filter(result => result.metrics.trades > 0);
	const qualified = positive.filter(result => result.metrics.trades >= Math.max(1, input.minTrades));
	const candidates = selectDiverseCandidates(qualified.length ? qualified : positive.length ? positive : evaluated, input);
	candidates[0].searchCandidates = evaluated.map(result => ({ candidateHash: identityHash(result.proposal), proposal: result.proposal, metrics: result.metrics,
		retained: candidates.includes(result), reason: result.metrics.trades < Math.max(1, input.minTrades) ? '训练样本不足' : candidates.includes(result) ? '保留候选' : '训练排序或多样性筛选淘汰' }));
	for (const result of evaluated) if (!candidates.includes(result)) delete result.ledger;
	return { candidates, selected: candidates[0], proposalCount: proposals.length + researchProposalCount, evaluationCount };
}

async function runIntelligentBacktestWithSnapshot(input: BacktestInput): Promise<IntelligentBacktestResult> {
	input = { ...input, stressPolicy: freezeStressPolicy() };
	if (input.researchLegacyAntiChase && (input.apply || input.oosValidation !== false)) throw new Error('旧防追涨对照仅允许开发集研究，不允许应用或最终留出验证');
	if (input.thresholdNormalization && (input.apply || input.oosValidation !== false)) {
		throw new Error('ATR 阈值归一化仅允许开发集研究模式，不可应用或用于最终留出验证');
	}
	if (!Number.isFinite(input.timeframeMinutes) || input.timeframeMinutes <= 0
		|| !Number.isInteger(input.horizonBars) || input.horizonBars < 1
		|| !Number.isFinite(input.feeRate) || input.feeRate < 0 || input.feeRate >= 1) {
		throw new Error('回测周期、持仓根数或手续费参数无效');
	}
	validateBacktestCandles(input.candles);
	const now = input.evaluationTimeMs ?? Date.now();
	input = { ...input, candles: input.candles.filter(c => c.timestamp + input.timeframeMinutes * 60_000 <= now) };
	for (const candles of Object.values(input.multiTimeframeCandles || {})) validateBacktestCandles(candles);
	const manifest = buildBacktestManifest(input);
	const performanceStartedAtMs = Date.now();
	const performanceStages: BacktestPerformanceStage[] = [];
	let proposalCount = 0;
	let evaluatedCount = 0;
	let candidateCount = 0;
	let walkForwardCandidateCount = 0;
	await emitBacktestProgress(input, {
		phase: 'prepare',
		percent: 20,
		message: '回测数据已加载，开始生成候选方案',
		candles: input.candles.length,
	});
	if (input.candles.length < 200) {
		throw new Error(`K线数量不足，至少需要 200 根，当前 ${input.candles.length} 根`);
	}
	let candidates: BacktestResult[];
	let selected: BacktestResult;
	let oosValidation: BacktestOosValidation;
	let validationProtocol: StrictValidationProtocol | undefined;
	let artifacts: ArtifactRef[] = [];
	let evidence: HoldoutEvidence = { status: 'research_only', experimentId: input.experimentId!, reason: '研究模式不提供独立验证证据' };
	let llmDecision: IntelligentBacktestResult['llmDecision'];
	const searchStartedAt = Date.now();
	if (input.oosValidation !== false) {
		const strict = await runStrictWalkForward(input, {
			search: searchTrainingCandidates, evaluate: evaluateProposal, slices: buildWalkForwardSlices,
			validationInput: buildValidationInput, fold: buildWalkForwardFoldReport,
			summarize: summarizeWalkForwardFolds, score: validationPerformanceScore,
			oos: buildOosCandidateValidation, progress: emitBacktestProgress,
		});
		({ candidates, selected, oosValidation } = strict);
		validationProtocol = strict.protocol;
		evidence = strict.evidence;
		artifacts = strict.artifacts;
		proposalCount = strict.proposalCount;
		evaluatedCount = strict.evaluationCount;
		walkForwardCandidateCount = strict.walk.evaluatedFolds;
		pushPerformanceStage(performanceStages, 'strict_walk_forward_and_holdout', searchStartedAt, evaluatedCount, {
			folds: strict.walk.evaluatedFolds, holdoutEvaluations: 1,
		});
	} else {
		await observeResearchInterval(input.experimentId!, input.symbol, input.candles[0].timestamp, input.candles.at(-1)!.timestamp + input.timeframeMinutes*60000, 'research');
		const training = await searchTrainingCandidates(input);
		candidates = training.candidates;
		proposalCount = training.proposalCount;
		evaluatedCount = training.evaluationCount;
		selected = candidates[0];
		selected.searchCandidates = training.selected.searchCandidates;
		const artifact = await persistBacktestArtifact(input, selected, 'research');
		if (artifact) artifacts.push(artifact);
		for (const candidate of candidates) candidate.validationStatus = 'research_only';
		oosValidation = { enabled: false, trainCandles: input.candles.length, oosCandles: 0, skippedReason: '研究模式未启用严格前进验证和最终留出集，不允许普通应用' };
		pushPerformanceStage(performanceStages, 'research_training', searchStartedAt, evaluatedCount);
	}
	candidateCount = candidates.length;
	const diagnosticsStartedAt = Date.now();
	const diagnostics = await buildBacktestDiagnostics(input, candidates);
	await runResearchAssistant({ experimentId: input.experimentId!, kind: 'diagnosis', scope: input.oosValidation === false ? 'research' : 'development',
		evidence: developmentEvidence(selected.metrics, selected.proposal, candidates.map(c=>c.proposal)), enabled: input.useLlm && getBacktestEnv('BACKTEST_RESEARCH_ENABLED') === 'true' });
	if (input.oosValidation !== false && selected.oosValidation?.metrics) await runResearchAssistant({ experimentId: input.experimentId!, kind: 'diagnosis', scope: 'holdout_explanation',
		evidence: developmentEvidence(selected.oosValidation.metrics), enabled: input.useLlm && getBacktestEnv('BACKTEST_RESEARCH_ENABLED') === 'true' });
	const researchAudits = (await readResearchAudits(input.experimentId!)).map(researchAuditSummary);
	pushPerformanceStage(performanceStages, 'diagnostics', diagnosticsStartedAt);
	manifest.strategyHash = identityHash(selected.proposal);
	const qualityGate = evaluateBacktestQuality(selected, input, diagnostics.dataHealth);
	const evidenceReason = evidenceBlockReason({ manifest, evidence });
	if (evidenceReason) { qualityGate.passed = false; qualityGate.reasons.push(evidenceReason); }
	await emitBacktestProgress(input, {
		phase: 'quality_gate',
		percent: 94,
		message: qualityGate.passed ? '质量门槛通过，正在整理结果' : '质量门槛未通过，正在整理结果',
		passed: qualityGate.passed,
		selected: selected.proposal.name,
	});
	if (input.apply && qualityGate.passed) {
		const applyStartedAt = Date.now();
		await emitBacktestProgress(input, {
			phase: 'apply_runtime',
			percent: 97,
			message: '质量门槛通过，正在应用方案',
			selected: selected.proposal.name,
		});
		if (!input.applicationConfigHash) throw new Error('自动应用前置身份缺失，请重新运行或人工预览');
		try {
			await applyBacktestProposal(selected.proposal, { currentConfigHash: input.applicationConfigHash });
			pushPerformanceStage(performanceStages, 'apply_runtime', applyStartedAt, 1);
		} catch (error) {
			if (!(error instanceof ScannerReplayApplicationError)) throw error;
			qualityGate.passed = false;
			qualityGate.reasons.push(error.message);
			logger.warn(error.message);
		}
	} else if (input.apply && !qualityGate.passed) {
		logger.warn(`智能回测方案未达质量门槛，已阻止自动应用: ${qualityGate.reasons.join('；')}`);
	}
	const experiment = buildExperimentSummary({
		selected,
		candidates,
		qualityGate,
		oosValidation,
		llmDecision,
	});

	diagnostics.performance = buildBacktestPerformanceDiagnostics({
		startedAtMs: performanceStartedAtMs,
		finishedAtMs: Date.now(),
		proposalCount,
		evaluatedCount,
		candidateCount,
		walkForwardCandidateCount,
		stages: performanceStages,
	});
	await emitBacktestProgress(input, {
		phase: 'completed',
		percent: 99,
		message: '回测计算完成，正在写入结果',
		selected: selected.proposal.name,
		applied: input.apply && qualityGate.passed,
	});

	for (const candidate of candidates) { delete candidate.ledger; delete candidate.searchCandidates; }
	delete selected.ledger;
	return {
		researchAudits,
		validationProtocol,
		artifacts,
		evidence,
		manifest,
		selected,
		candidates,
		llmDecision,
		qualityGate,
		diagnostics,
		livePerformance: input.livePerformance,
		forwardCalibration: input.forwardCalibration,
		signalReflection: input.signalReflection,
		oosValidation,
		experiment,
		applied: input.apply && qualityGate.passed,
	};
}

async function emitBacktestProgress(input: BacktestInput, update: BacktestProgressUpdate): Promise<void> {
	if (!input.onProgress) return;
	try {
		await input.onProgress({
			...update,
			percent: Math.max(0, Math.min(100, Math.round(Number(update.percent) || 0))),
		});
	} catch (error) {
		logger.warn(`智能回测进度回调失败，已忽略: ${String(error)}`);
	}
}

async function buildBacktestDiagnostics(input: BacktestInput, candidates: BacktestResult[]): Promise<BacktestDiagnostics> {
	return {
		dataHealth: analyzeDataHealth(input),
		candidateWarnings: [
			...analyzeCandidateWarnings(candidates, input),
			...(input.oosValidation !== false ? [
				'严格验证：每折仅用过去行情重新选参，下一段仅评估该折锁定方案；最终方案仅按开发集选出，最终留出集不参与候选排序。',
				'严格模式不使用无历史截止时间的实盘/校准/后验汇总，不调用AI生成或裁决；验证沿用过去行情预热，交易不跨验证边界。',
				'最终留出仅保证单次运行内隔离；看过结果后反复改参数或重跑同一留出区间仍会产生人为选参偏差，应冻结实验规则并用新增行情再验证。',
			] : ['研究模式未执行严格前进验证与独立最终留出验证，不允许普通应用。']),
			'撮合假设：收盘信号在下一根开盘叠加滑点成交；退出按K线止损或收盘规则，不模拟盘口深度、订单延迟、最小下单量和强平。',
			'资金费按上一根可见费率和配置周期连续摊计，并非交易所结算时刻逐笔复现。',
			'回撤口径：maxDrawdownPct 包含收盘浮盈亏；realizedMaxDrawdownPct 为已实现权益回撤；蒙特卡洛仍只重采样完整交易收益。',
			'组合收益按初始资金固定仓位累计；回撤包含逐根收盘浮盈亏，非盘中极值；开仓预留配置允许的全部加仓保证金，直至完全退出，资金使用偏保守。',
		],
		signalReplay: await analyzeHistoricalSignalReplay(input),
	};
}

function analyzeDataHealth(input: BacktestInput): BacktestDiagnostics['dataHealth'] {
	const health = analyzeBacktestDataHealth(input.candles, input.timeframeMinutes, input.evaluationTimeMs);
	const multiTimeframes = Object.entries(input.multiTimeframeCandles || {})
		.map(([timeframe, candles]) => {
			const sorted = [...candles].sort((a, b) => a.timestamp - b.timestamp);
			const first = sorted[0];
			const last = sorted.at(-1);
			return {
				timeframe,
				candles: sorted.length,
				startTime: first ? new Date(first.timestamp).toISOString() : undefined,
				endTime: last ? new Date(last.timestamp).toISOString() : undefined,
			};
		})
		.filter((item) => item.candles > 0);
	return {
		...health,
		multiTimeframes,
		warnings: [...health.warnings, ...(multiTimeframes.length === 0 ? ['未加载辅助多周期K线，短周期指标会退化为主周期近似值'] : [])],
	};
}

export function analyzeBacktestDataHealth(candles: OhlcvCandle[], timeframeMinutes: number, evaluationTimeMs = Date.now()): BacktestDiagnostics['dataHealth'] {
	const sorted = [...candles].sort((a, b) => a.timestamp - b.timestamp);
	const expectedIntervalMs = timeframeMinutes * 60_000;
	const segments = splitContinuousSegments(sorted, timeframeMinutes);
	const warnings: string[] = [];
	let gaps = 0;
	let maxGapMs = 0;
	const gapDetails: BacktestDiagnostics['dataHealth']['gapDetails'] = [];
	for (let i = 1; i < sorted.length; i++) {
		const diff = sorted[i].timestamp - sorted[i - 1].timestamp;
		if (diff > expectedIntervalMs * 1.5) {
			gaps++;
			maxGapMs = Math.max(maxGapMs, diff);
			if (gapDetails.length < 5) {
				gapDetails.push({
					from: new Date(sorted[i - 1].timestamp).toISOString(),
					to: new Date(sorted[i].timestamp).toISOString(),
					gapHours: diff / 3_600_000,
				});
			}
		}
	}
	const first = sorted[0];
	const last = sorted.at(-1);
	const staleHours = last ? Math.max(0, (evaluationTimeMs - last.timestamp) / 3_600_000) : 999;
	const fundingRateCandles = sorted.filter((candle) => Number.isFinite(Number(candle.funding_rate))).length;
	const fundingRateMissingCandles = Math.max(0, sorted.length - fundingRateCandles);
	const fundingRateCoveragePct = sorted.length > 0 ? fundingRateCandles / sorted.length : 0;
	const fundingCoverageWarn = clamp(Number.parseFloat(getBacktestEnv("INTELLIGENT_BACKTEST_FUNDING_COVERAGE_WARN") || '0.8'), 0, 1);
	if (sorted.length < 500) warnings.push(`K线样本偏少：${sorted.length} 根`);
	if (gaps > 0) warnings.push(`发现 ${gaps} 处时间断档，最大断档 ${(maxGapMs / 3_600_000).toFixed(2)} 小时`);
	if (segments.length > 1) warnings.push(`回测已按 ${segments.length} 个连续片段分段评估，避免跨断档计算信号`);
	if (staleHours > Math.max(2, timeframeMinutes / 30)) warnings.push(`数据可能不够新，最后一根距今 ${staleHours.toFixed(1)} 小时`);
	if (sorted.length > 0 && fundingRateCoveragePct < fundingCoverageWarn) {
		warnings.push(`资金费率覆盖不足：${(fundingRateCoveragePct * 100).toFixed(1)}% < ${(fundingCoverageWarn * 100).toFixed(1)}%，回测可能低估持仓成本`);
	}
	return {
		candles: sorted.length,
		startTime: first ? new Date(first.timestamp).toISOString() : undefined,
		endTime: last ? new Date(last.timestamp).toISOString() : undefined,
		expectedIntervalMs,
		gaps,
		maxGapMs,
		segments: segments.length,
		largestSegmentCandles: Math.max(0, ...segments.map((segment) => segment.length)),
		gapDetails,
		staleHours,
		fundingRateCandles,
		fundingRateMissingCandles,
		fundingRateCoveragePct: Number(fundingRateCoveragePct.toFixed(4)),
		warnings,
	};
}

function analyzeCandidateWarnings(candidates: BacktestResult[], input: BacktestInput): string[] {
	const warnings: string[] = [];
	if (candidates.length === 0) return warnings;
	const exactMetricKeys = new Map<string, number>();
	for (const candidate of candidates) {
		const m = candidate.metrics;
		const key = [m.trades, m.winRate.toFixed(4), m.expectancyPct.toFixed(4), m.profitFactor.toFixed(3), m.maxDrawdownPct.toFixed(3), m.longTrades, m.shortTrades].join('|');
		exactMetricKeys.set(key, (exactMetricKeys.get(key) || 0) + 1);
	}
	const maxSame = Math.max(...exactMetricKeys.values());
	if (maxSame >= Math.max(3, Math.ceil(candidates.length * 0.4))) {
		warnings.push(`候选结果相似度过高：有 ${maxSame} 个候选指标完全相同，参数区分度可能不足`);
	}
	const lowSample = candidates.filter((c) => c.metrics.trades < input.minTrades).length;
	if (lowSample > 0) warnings.push(`${lowSample} 个候选交易样本低于最小样本 ${input.minTrades}`);
	if (candidates.length >= Math.max(20, input.topN * 2)) warnings.push(`候选数量偏多：${candidates.length} 个，建议关注不同时间段表现，避免参数搜索过拟合`);
	const best = candidates[0]?.metrics;
	if (best && best.trades > 0 && best.trades < Math.max(input.minTrades, Math.floor(input.candles.length / 200))) {
		warnings.push(`最佳候选样本密度偏低：${best.trades} 笔 / ${best.signalFunnel?.evaluatedBars ?? input.candles.length} 根可评估K线，结果可能受少量交易主导`);
	}
	const winRates = candidates.map((c) => c.metrics.winRate).filter(Number.isFinite);
	if (winRates.length >= 3) {
		const minWinRate = Math.min(...winRates);
		const maxWinRate = Math.max(...winRates);
		if (maxWinRate - minWinRate > 0.35) warnings.push(`候选胜率波动过大：${(minWinRate * 100).toFixed(1)}% - ${(maxWinRate * 100).toFixed(1)}%，参数稳定性不足`);
	}
	const singleSymbol = new Set(candidates.map((c) => c.proposal.name.split('-')[0])).size <= 1;
	if (singleSymbol && input.candles.length < 1500) warnings.push('当前主要基于单标的短样本回测，跨币种泛化能力未验证');
	const lowWin = candidates.filter((c) => c.metrics.winRate < input.minWinRate).length;
	if (lowWin > 0) warnings.push(`${lowWin} 个候选胜率低于 ${(input.minWinRate * 100).toFixed(1)}%`);
	const imbalanced = candidates.filter((c) => {
		const total = c.metrics.longTrades + c.metrics.shortTrades;
		if (total < 10) return false;
		const longShare = c.metrics.longTrades / total;
		return longShare < 0.2 || longShare > 0.8;
	}).length;
	if (imbalanced > 0) warnings.push(`${imbalanced} 个候选多空样本明显不均衡`);
	const monteCarloUnstable = candidates.filter((c) => c.monteCarloValidation?.enabled && !c.monteCarloValidation.stable).length;
	if (monteCarloUnstable > 0) warnings.push(`${monteCarloUnstable} 个候选蒙特卡洛稳健性不足，建议关注 P10 收益、亏损概率和回撤分布`);
	const forwardHeavy = candidates.filter((c) => {
		const touched = c.metrics.forwardBlocked + c.metrics.forwardWaited;
		return c.metrics.forwardEvaluated > 0 && touched / Math.max(1, c.metrics.forwardEvaluated) >= 0.35;
	}).length;
	if (forwardHeavy > 0) warnings.push(`${forwardHeavy} 个候选存在前瞻评估高拦截率，已比较放宽或关闭前瞻评估的候选`);
	const forwardOff = candidates.filter((c) => c.proposal.runtime.enableForwardEvaluation === false).length;
	if (forwardOff > 0) warnings.push(`${forwardOff} 个候选使用关闭前瞻评估的对照方案；是否可应用仍须通过全部质量门槛`);
	if (best && best.trades < input.minTrades) {
		warnings.push('当前候选仅供研究：样本不足不能证明策略有效，不应通过降低最小样本数或关闭验证来获得放行');
	}
	if (best?.profitFactor === 99 && best.losses === 0) {
		warnings.push('PF 99 是无亏损交易时的显示占位值，并非可靠的利润因子估计');
	}
	if (input.forwardCalibration && input.forwardCalibration.total < 30) {
		warnings.push(`前瞻校准样本不足：${input.forwardCalibration.total} 条，仅记录不参与强调整`);
	}
	if (hasUsableForwardCalibration(input.forwardCalibration)) {
		for (const note of input.forwardCalibration.recommendation.notes.slice(0, 3)) {
			warnings.push(`前瞻校准：${note}`);
		}
	}
	return warnings;
}

function shouldBlockLowFundingCoverage(): boolean {
	return (getBacktestEnv("INTELLIGENT_BACKTEST_BLOCK_LOW_FUNDING_COVERAGE") || 'true').toLowerCase() !== 'false';
}

function shouldBlockStaleData(): boolean {
	return (getBacktestEnv("INTELLIGENT_BACKTEST_BLOCK_STALE_DATA") || 'true').toLowerCase() !== 'false';
}

function shouldBlockDataGaps(): boolean {
	return (getBacktestEnv("INTELLIGENT_BACKTEST_BLOCK_DATA_GAPS") || 'true').toLowerCase() !== 'false';
}

function shouldBlockMonteCarloValidation(): boolean {
	return (getBacktestEnv("INTELLIGENT_BACKTEST_BLOCK_MONTE_CARLO") || 'false').toLowerCase() === 'true';
}

function dataHealthStaleBlockHours(dataHealth: BacktestDiagnostics['dataHealth']): number {
	const configured = Number.parseFloat(getBacktestEnv("INTELLIGENT_BACKTEST_STALE_HOURS_BLOCK") || '');
	if (Number.isFinite(configured) && configured > 0) return configured;
	const timeframeMinutes = dataHealth.expectedIntervalMs / 60_000;
	return Math.max(2, timeframeMinutes / 30);
}

function dataHealthQualityReasons(dataHealth?: BacktestDiagnostics['dataHealth']): string[] {
	if (!dataHealth) return [];
	const reasons: string[] = [];
	const fundingCoverageWarn = clamp(Number.parseFloat(getBacktestEnv("INTELLIGENT_BACKTEST_FUNDING_COVERAGE_WARN") || '0.8'), 0, 1);
	if (shouldBlockLowFundingCoverage() && dataHealth.candles > 0 && dataHealth.fundingRateCoveragePct < fundingCoverageWarn) {
		reasons.push(`资金费率覆盖不足：${(dataHealth.fundingRateCoveragePct * 100).toFixed(1)}% < ${(fundingCoverageWarn * 100).toFixed(1)}%`);
	}
	if (shouldBlockStaleData()) {
		const staleBlockHours = dataHealthStaleBlockHours(dataHealth);
		if (dataHealth.staleHours > staleBlockHours) {
			reasons.push(`数据过旧：${dataHealth.staleHours.toFixed(1)}小时 > ${staleBlockHours.toFixed(1)}小时`);
		}
	}
	if (shouldBlockDataGaps() && dataHealth.gaps > 0) {
		const maxGapHours = dataHealth.maxGapMs / 3_600_000;
		const maxAllowedGapHours = Math.max(0.01, Number.parseFloat(getBacktestEnv("INTELLIGENT_BACKTEST_MAX_GAP_HOURS_BLOCK") || '6') || 6);
		const maxAllowedGaps = Math.max(0, Number.parseInt(getBacktestEnv("INTELLIGENT_BACKTEST_MAX_GAPS_BLOCK") || '20', 10) || 20);
		if (maxGapHours > maxAllowedGapHours) {
			reasons.push(`最大断档过长：${maxGapHours.toFixed(2)}小时 > ${maxAllowedGapHours.toFixed(2)}小时`);
		} else if (dataHealth.gaps > maxAllowedGaps) {
			reasons.push(`断档数量过多：${dataHealth.gaps} > ${maxAllowedGaps}`);
		}
	}
	return reasons;
}

export function evaluateBacktestQuality(result: BacktestResult, input: Pick<BacktestInput, 'minTrades' | 'minWinRate' | 'minProfitFactor' | 'minExpectancyPct'>, dataHealth?: BacktestDiagnostics['dataHealth']): BacktestQualityGate {
	const metrics = result.metrics;
	const thresholds = {
		minTrades: input.minTrades,
		minWinRate: input.minWinRate,
		minProfitFactor: input.minProfitFactor,
		minExpectancyPct: input.minExpectancyPct,
	};
	const reasons: string[] = [];
	if (result.validationStatus === 'research_only') reasons.push('研究模式未完成严格前进验证与独立最终留出验证');
	if (result.validationStatus === 'training_only') reasons.push('此候选仅参与训练，未锁定且未经过独立最终留出验证');
	if (result.validationStatus === 'final_locked') {
		if (!result.oosValidation) reasons.push('锁定方案缺少最终留出验证');
		if (result.walkForwardValidation?.mode !== 'reoptimized' || !result.walkForwardValidation.enabled) {
			reasons.push(`严格前进验证未完成：${result.walkForwardValidation?.skippedReason || '缺少逐折重新选参记录'}`);
		}
	}
	if (metrics.trades < thresholds.minTrades) reasons.push(`交易样本不足：${metrics.trades} < ${thresholds.minTrades}`);
	if (metrics.winRate < thresholds.minWinRate) reasons.push(`胜率未达标：${(metrics.winRate * 100).toFixed(1)}% < ${(thresholds.minWinRate * 100).toFixed(1)}%`);
	if (metrics.profitFactor < thresholds.minProfitFactor) reasons.push(`利润因子未达标：${metrics.profitFactor.toFixed(2)} < ${thresholds.minProfitFactor.toFixed(2)}`);
	if (metrics.expectancyPct < thresholds.minExpectancyPct) reasons.push(`期望收益未达标：${metrics.expectancyPct.toFixed(3)}% < ${thresholds.minExpectancyPct.toFixed(3)}%`);
	if (result.oosValidation && !result.oosValidation.passed) {
		reasons.push(...result.oosValidation.reasons.map((reason) => `OOS未通过：${reason}`));
	}
	if (result.walkForwardValidation?.enabled && !result.walkForwardValidation.stable) {
		reasons.push(...result.walkForwardValidation.reasons.map((reason) => `多折前进验证不稳定：${reason}`));
	}
	if (shouldBlockMonteCarloValidation() && result.monteCarloValidation?.enabled && !result.monteCarloValidation.stable) {
		reasons.push(...result.monteCarloValidation.reasons.map((reason) => `蒙特卡洛稳健性不足：${reason}`));
	}
	reasons.push(...dataHealthQualityReasons(dataHealth).map((reason) => `数据质量未通过：${reason}`));
	return {
		passed: reasons.length === 0,
		reasons,
		thresholds,
	};
}

function buildExperimentSummary(data: {
	selected: BacktestResult;
	candidates: BacktestResult[];
	qualityGate: BacktestQualityGate;
	oosValidation: BacktestOosValidation;
	llmDecision?: IntelligentBacktestResult['llmDecision'];
}): BacktestExperimentSummary {
	const { selected, candidates, qualityGate, oosValidation, llmDecision } = data;
	return {
		pipeline: [
			{
				name: 'candidate_generation',
				status: 'done',
				summary: { candidates: candidates.length },
			},
			{
				name: 'train_backtest',
				status: 'done',
				summary: {
					selectedScore: selected.metrics.score,
					selectedTrades: selected.metrics.trades,
				},
			},
			{
				name: 'walk_forward_validation',
				status: selected.walkForwardValidation?.enabled ? 'done' : 'skipped',
				summary: selected.walkForwardValidation?.enabled
					? {
							stable: selected.walkForwardValidation.stable,
							passRate: selected.walkForwardValidation.passRate,
							avgExpectancyPct: selected.walkForwardValidation.avgExpectancyPct,
							worstDegradationPct: selected.walkForwardValidation.worstDegradationPct,
						}
					: { reason: selected.walkForwardValidation?.skippedReason },
			},
			{
				name: oosValidation.role === 'final_holdout' ? 'final_holdout_validation' : 'oos_validation',
				status: oosValidation.enabled ? 'done' : 'skipped',
				summary: oosValidation.enabled
					? {
							passed: selected.oosValidation?.passed,
							degradationPct: selected.oosValidation?.degradationPct,
						}
					: { reason: oosValidation.skippedReason },
			},
			{
				name: 'monte_carlo_validation',
				status: selected.monteCarloValidation?.enabled ? 'done' : 'skipped',
				summary: selected.monteCarloValidation?.enabled
					? {
							stable: selected.monteCarloValidation.stable,
							p10TotalReturnPct: selected.monteCarloValidation.p10TotalReturnPct,
							lossProbability: selected.monteCarloValidation.lossProbability,
							p90MaxDrawdownPct: selected.monteCarloValidation.p90MaxDrawdownPct,
						}
					: { reason: selected.monteCarloValidation?.skippedReason },
			},
			{
				name: 'llm_selection',
				status: llmDecision ? 'done' : 'skipped',
				summary: llmDecision
					? {
							selectedIndex: llmDecision.selectedIndex,
							warnings: llmDecision.warnings,
						}
					: undefined,
			},
			{
				name: 'quality_gate',
				status: 'done',
				summary: { passed: qualityGate.passed, reasons: qualityGate.reasons },
			},
		],
		bestStrategyOutput: {
			proposalName: selected.proposal.name,
			style: selected.proposal.style,
			reason: selected.proposal.reason,
			score: selected.metrics.score,
			qualityGatePassed: qualityGate.passed,
			scoreBreakdown: selected.metrics.scoreBreakdown,
			oosValidation: selected.oosValidation,
			walkForwardValidation: selected.walkForwardValidation,
			monteCarloValidation: selected.monteCarloValidation,
			runtime: selected.proposal.runtime,
			protectionRuntime: selected.proposal.protectionRuntime,
			strategySpec: selected.proposal.strategySpec,
		},
	};
}

function buildValidationInput(input: BacktestInput, train: OhlcvCandle[], test: OhlcvCandle[]): BacktestInput {
	return {
		...input,
		// Keep past indicator context (including RSI history), never trade the warmup prefix.
		// evaluateProposal still splits at gaps, so history cannot bridge a data outage.
		candles: [...train, ...test],
		evaluationStartTime: test[0]?.timestamp ?? Infinity,
		apply: false,
		useLlm: false,
		generateAiProposals: false,
	};
}

function validationPerformanceScore(metrics: BacktestMetrics): number {
	return metrics.scoreBreakdown?.performanceScore ?? metrics.score;
}

function resolveWalkForwardFoldCount(): number {
	const raw = Number.parseInt(String(getBacktestEnv("INTELLIGENT_BACKTEST_WALK_FORWARD_FOLDS") || '3'), 10);
	return Math.max(2, Math.min(5, Number.isFinite(raw) ? raw : 3));
}

function resolveWalkForwardCandidateLimit(total: number): number {
	const raw = getBacktestEnv("INTELLIGENT_BACKTEST_WALK_FORWARD_CANDIDATES");
	const parsed = Number.parseInt(String(raw || total), 10);
	return Math.max(1, Math.min(total, Number.isFinite(parsed) ? parsed : total));
}

function buildWalkForwardSlices(input: BacktestInput): BacktestWalkForwardSlicePlan {
	if (input.oosValidation === false) {
		return {
			enabled: false,
			skippedReason: '已关闭 OOS 验证，同步跳过多折前进验证',
			folds: [],
		};
	}
	const sorted = [...input.candles].sort((a, b) => a.timestamp - b.timestamp);
	const warmup = Math.max(80, Math.round((24 * 60) / input.timeframeMinutes));
	// Reserve 40% of development history before the first refit; never use test outcomes to move boundaries.
	const minTrainCandles = Math.max(200, warmup + input.horizonBars + 50, Math.floor(sorted.length * 0.4));
	const minTestCandles = Math.max(warmup + input.horizonBars + 20, Math.floor(input.minTrades * 8));
	if (sorted.length < minTrainCandles + minTestCandles * 2) {
		return {
			enabled: false,
			skippedReason: `K线数量不足，至少需要 ${minTrainCandles + minTestCandles * 2} 根才能做多折前进验证`,
			folds: [],
		};
	}
	const requestedFolds = resolveWalkForwardFoldCount();
	const possibleFolds = Math.floor((sorted.length - minTrainCandles) / minTestCandles);
	const foldCount = Math.max(2, Math.min(requestedFolds, possibleFolds));
	const testSize = Math.floor((sorted.length - minTrainCandles) / foldCount);
	const folds: BacktestWalkForwardSlice[] = [];
	for (let index = 0; index < foldCount; index++) {
		const testStart = minTrainCandles + index * testSize;
		const testEnd = index === foldCount - 1 ? sorted.length : Math.min(sorted.length, testStart + testSize);
		const train = sorted.slice(0, testStart);
		const test = sorted.slice(testStart, testEnd);
		if (train.length >= minTrainCandles && test.length >= minTestCandles) {
			folds.push({ index: index + 1, train, test });
		}
	}
	if (folds.length < 2) {
		return {
			enabled: false,
			skippedReason: '有效前进验证折数不足 2 折',
			folds: [],
		};
	}
	return { enabled: true, folds };
}

function buildWalkForwardFoldReport(slice: BacktestWalkForwardSlice, metrics: BacktestMetrics, trainScore: number, input: BacktestInput): BacktestWalkForwardFold {
	const minFoldTrades = Math.max(2, Math.floor(input.minTrades * 0.15));
	const degradationPct = trainScore > 0 ? Math.max(0, (trainScore - validationPerformanceScore(metrics)) / trainScore) : 0;
	const reasons: string[] = [];
	if (metrics.trades < minFoldTrades) reasons.push(`前进验证交易样本不足：${metrics.trades} < ${minFoldTrades}`);
	if (degradationPct > 0.6) reasons.push(`前进验证评分退化过高：${(degradationPct * 100).toFixed(1)}% > 60.0%`);
	if (metrics.expectancyPct < Math.min(0, input.minExpectancyPct)) {
		reasons.push(`前进验证期望收益为负：${metrics.expectancyPct.toFixed(3)}%`);
	}
	if (metrics.profitFactor < 0.8) reasons.push(`前进验证利润因子偏低：${metrics.profitFactor.toFixed(2)} < 0.80`);
	const trainStart = slice.train[0];
	const trainEnd = slice.train.at(-1);
	const testStart = slice.test[0];
	const testEnd = slice.test.at(-1);
	return {
		index: slice.index,
		trainCandles: slice.train.length,
		testCandles: slice.test.length,
		trainStartTime: trainStart ? new Date(trainStart.timestamp).toISOString() : undefined,
		trainEndTime: trainEnd ? new Date(trainEnd.timestamp).toISOString() : undefined,
		testStartTime: testStart ? new Date(testStart.timestamp).toISOString() : undefined,
		testEndTime: testEnd ? new Date(testEnd.timestamp).toISOString() : undefined,
		metrics,
		degradationPct: Number(degradationPct.toFixed(4)),
		passed: reasons.length === 0,
		reasons,
	};
}

function summarizeWalkForwardFolds(folds: BacktestWalkForwardFold[], input: BacktestInput, skippedReason?: string): BacktestWalkForwardValidation {
	if (folds.length === 0) {
		return {
			enabled: false,
			skippedReason,
			folds: [],
			evaluatedFolds: 0,
			passedFolds: 0,
			passRate: 0,
			avgTrades: 0,
			avgScore: 0,
			avgExpectancyPct: 0,
			avgProfitFactor: 0,
			worstDegradationPct: 0,
			stable: false,
			reasons: [],
		};
	}
	const measuredFolds = folds.filter(fold => !fold.selectionSkipped);
	const evaluatedFolds = measuredFolds.length;
	const denominator = Math.max(1, evaluatedFolds);
	const passedFolds = folds.filter((fold) => fold.passed).length;
	const avgTrades = measuredFolds.reduce((sum, fold) => sum + fold.metrics.trades, 0) / denominator;
	const avgScore = measuredFolds.reduce((sum, fold) => sum + fold.metrics.score, 0) / denominator;
	const avgExpectancyPct = measuredFolds.reduce((sum, fold) => sum + fold.metrics.expectancyPct, 0) / denominator;
	const avgProfitFactor = measuredFolds.reduce((sum, fold) => sum + fold.metrics.profitFactor, 0) / denominator;
	const worstDegradationPct = Math.max(0, ...measuredFolds.map((fold) => fold.degradationPct));
	const passRate = passedFolds / Math.max(1, folds.length);
	const reasons: string[] = [];
	const minPassedFolds = Math.max(2, Math.ceil(folds.length * 0.5));
	if (folds.some(fold => fold.selectionSkipped)) reasons.push('存在训练样本不足的折，已跳过选参和测试');
	if (evaluatedFolds < 2) reasons.push('前进验证有效折数不足 2 折');
	if (passedFolds < minPassedFolds) {
		reasons.push(`前进验证通过折数不足：${passedFolds} < ${minPassedFolds}`);
	}
	if (avgExpectancyPct < Math.min(0, input.minExpectancyPct)) {
		reasons.push(`前进验证平均期望为负：${avgExpectancyPct.toFixed(3)}%`);
	}
	if (avgProfitFactor < 0.9) reasons.push(`前进验证平均利润因子偏低：${avgProfitFactor.toFixed(2)} < 0.90`);
	if (worstDegradationPct > 0.75) reasons.push(`前进验证最差退化过高：${(worstDegradationPct * 100).toFixed(1)}% > 75.0%`);
	return {
		enabled: true,
		folds,
		evaluatedFolds,
		passedFolds,
		passRate: Number(passRate.toFixed(4)),
		avgTrades: Number(avgTrades.toFixed(2)),
		avgScore: Number(avgScore.toFixed(2)),
		avgExpectancyPct: Number(avgExpectancyPct.toFixed(4)),
		avgProfitFactor: Number(avgProfitFactor.toFixed(4)),
		worstDegradationPct: Number(worstDegradationPct.toFixed(4)),
		stable: reasons.length === 0,
		reasons,
	};
}

function buildOosCandidateValidation(trainResult: BacktestResult, oosResult: BacktestResult, input: BacktestInput): BacktestOosCandidateValidation {
	const trainScore = validationPerformanceScore(trainResult.metrics);
	const oosScore = validationPerformanceScore(oosResult.metrics);
	const degradationPct = trainScore > 0 ? Math.max(0, (trainScore - oosScore) / trainScore) : 0;
	const minOosTrades = Math.max(3, Math.floor(input.minTrades * 0.25));
	const reasons: string[] = [];
	if (oosResult.metrics.trades < minOosTrades) reasons.push(`OOS交易样本不足：${oosResult.metrics.trades} < ${minOosTrades}`);
	if (degradationPct > 0.45) reasons.push(`OOS评分退化过高：${(degradationPct * 100).toFixed(1)}% > 45.0%`);
	if (oosResult.metrics.expectancyPct < 0) reasons.push(`OOS期望收益为负：${oosResult.metrics.expectancyPct.toFixed(3)}%`);
	if (oosResult.metrics.profitFactor < 0.9) reasons.push(`OOS利润因子偏低：${oosResult.metrics.profitFactor.toFixed(2)} < 0.90`);
	const overfitRisk = degradationPct > 0.35 || oosResult.metrics.expectancyPct < 0 || (trainResult.metrics.profitFactor >= 1.3 && oosResult.metrics.profitFactor < 0.9);
	return {
		metrics: oosResult.metrics,
		trainScore,
		oosScore,
		degradationPct: Number(degradationPct.toFixed(4)),
		overfitRisk,
		passed: reasons.length === 0,
		reasons,
	};
}

function getSymbolReflectionStats(signalReflection: SignalReflectionSummary, symbol: string) {
	const normalized = String(symbol || '').toUpperCase();
	const base = normalized.replace(/[_-]USDT$/, '');
	return signalReflection.bySymbol?.[normalized] || signalReflection.bySymbol?.[base] || signalReflection.bySymbol?.[`${base}_USDT`];
}

function scoreWithLiveGuard(
	result: BacktestResult,
	livePerformance?: TradePerformanceSummary,
	forwardCalibration?: ForwardCalibrationSummary,
	signalReflection?: SignalReflectionSummary,
	symbol?: string,
): number {
	let score = result.metrics.score;
	if (livePerformance && livePerformance.trades >= 10) {
		const weakLive = livePerformance.winRate < 0.45 || livePerformance.profitFactor < 1 || livePerformance.avgPnl < 0;

		if (weakLive) {
			if (result.proposal.runtime.minSignalGrade === 'S') score *= 1.12;
			if (result.metrics.maxDrawdownPct <= 2) score *= 1.06;
			if (result.metrics.trades < Math.max(10, livePerformance.trades * 0.2)) score *= 0.92;
		} else if (livePerformance.winRate >= 0.55 && livePerformance.profitFactor >= 1.3) {
			if (result.proposal.runtime.minSignalGrade === 'A') score *= 1.04;
		}
	}

	if (signalReflection && signalReflection.evaluated >= 30) {
		if (signalReflection.accuracy < 0.48 || signalReflection.avgReturnPct < 0) {
			if (result.proposal.runtime.minSignalGrade === 'S') score *= 1.06;
			if (result.proposal.style === 'aggressive') score *= 0.95;
		}
		const dominantRegime = result.metrics.scoreBreakdown?.dominantRegime;
		const regimeStats = dominantRegime ? signalReflection.byRegime?.[dominantRegime] : undefined;
		if (regimeStats && regimeStats.evaluated >= 10 && regimeStats.accuracy < 0.45) score *= 0.93;
		const weakFilters = result.proposal.filters.filter((filter) => {
			const stats = signalReflection.byFilter?.[filter.id];
			return stats && stats.evaluated >= 10 && (stats.accuracy < 0.45 || stats.avgReturnPct < 0);
		}).length;
		if (weakFilters > 0) score *= Math.max(0.85, 1 - weakFilters * 0.04);
		const symbolStats = symbol ? getSymbolReflectionStats(signalReflection, symbol) : undefined;
		if (symbolStats && symbolStats.evaluated >= 10 && symbolStats.accuracy < 0.45) score *= 0.94;
	}

	if (hasUsableForwardCalibration(forwardCalibration)) {
		const weakForward = forwardCalibration.successRate < 0.48 || forwardCalibration.avgReturnPct < 0;
		if (weakForward) {
			if (result.proposal.runtime.minSignalGrade === 'S') score *= 1.08;
			if (result.proposal.style === 'aggressive') score *= 0.94;
			if (result.metrics.maxDrawdownPct <= 2) score *= 1.04;
		} else if (forwardCalibration.successRate >= 0.58 && forwardCalibration.avgReturnPct > 0) {
			if (result.proposal.runtime.minSignalGrade === 'A') score *= 1.03;
		}
	}

	return score;
}

export const __intelligentBacktestTestHooks = {
	buildGrid,
	emaSeries,
	rsiSeries,
	evaluateProtectionGate,
	resolveBacktestSlippageAssumption,
	resolveBacktestSlippagePercent,
	chooseBacktestLeverage,
	searchTrainingCandidates,
	validationPerformanceScore,
	emitBacktestProgress,
	evaluateProposal,
	buildValidationInput,
	calculateBacktestScore,
	buildOosCandidateValidation,
	scoreWithLiveGuard,
	hasUsableForwardCalibration,
	buildForwardCalibrationVariants,
	summarizeForLlm,
	buildMarketData,
	buildTimeframeContext,
	weightedEntry,
	plannedMarginWeight,
	buildBacktestRiskParams,
	inferDirection,
	simulatePositionLifecycle,
	replayBacktestPortfolio,
	sortOosValidatedCandidates,
	sortWalkForwardValidatedCandidates,
	buildWalkForwardSlices,
	buildWalkForwardFoldReport,
	summarizeWalkForwardFolds,
	evaluateBacktestQuality,
	buildBacktestPerformanceDiagnostics,
	buildMonteCarloValidation,
};

export function writeBacktestReport(filePath: string, result: IntelligentBacktestResult): void {
	const dir = path.dirname(filePath);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify(result, null, 2), 'utf8');
}

export function runIntelligentBacktest(input: BacktestInput): Promise<IntelligentBacktestResult> {
  // Clone synchronously, before any await/caller mutation, and preserve callback outside JSON.
  const { onProgress, ...data } = input;
  const frozen = structuredClone(data);
  return withBacktestConfigSnapshot(async () => {
    if (frozen.apply) assertBacktestApplicationEnabled();
    if (frozen.researchLegacyAntiChase && (frozen.apply || frozen.oosValidation !== false)) throw new Error('旧防追涨对照仅允许开发集研究，不允许应用或最终留出验证');
    if (frozen.thresholdNormalization && (frozen.apply || frozen.oosValidation !== false)) throw new Error('ATR 阈值归一化仅允许开发集研究模式，不可应用或用于最终留出验证');
    if (!Array.isArray(frozen.candles)) throw new Error('回测行情无效');
    const id = frozen.experimentId || randomUUID();
    if (frozen.parentExperimentId && (frozen.parentExperimentId === id || !(await readExperiment(frozen.parentExperimentId)))) throw new Error('父实验不存在或不能引用自身');
    let record = await readExperiment(id);
    if (!record) {
      const applicationConfigHash = frozen.apply ? await (await import('./backtestScheduler')).backtestApplicationConfigHash() : undefined;
      await persistExperimentConfig(id, { snapshot: getBacktestSnapshot(), applicationConfigHash, buildIdentity: backtestBuildIdentity() });
      record = await readExperiment(id);
    }
    if (record?.result) return { ...record.result, applied: false };
    if (record?.config.buildIdentity && record.config.buildIdentity !== backtestBuildIdentity()) throw new Error('实验构建版本已变更，请创建新实验，不能覆盖原实验继续计算');
    let runInput = { ...frozen, experimentId: id, applicationConfigHash: record!.config.applicationConfigHash };
    if (record?.input) runInput = { ...record.input, experimentId: id, attemptId: frozen.attemptId, apply: frozen.apply };
    else {
      const cutoff = Date.now();
      runInput.evaluationTimeMs = cutoff;
      runInput.candles = runInput.candles.filter(c => c.timestamp + runInput.timeframeMinutes * 60000 <= cutoff);
      await persistExperimentInput(id, runInput);
    }
    const result = await withBacktestConfigSnapshot(() => runIntelligentBacktestWithSnapshot({ ...runInput, onProgress }), record!.config.snapshot);
    await completeExperiment(id, result);
    return result;
  });
}
