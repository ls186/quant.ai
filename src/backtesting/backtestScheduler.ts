import { inspectBacktestScannerReplay, scannerReplayBlockReason } from './scannerReplayApplicationGate';
import { assertBacktestApplicationEnabled, backtestApplicationDisabled } from './applicationControl';
import { assertBacktestApplicationTarget, backtestApplicationSnapshotHash, projectBacktestApplication, readBacktestApplicationRows, type BacktestApplicationTarget } from './backtestApplicationProjection';
import { backtestSummary } from './backtestArtifacts';
import { randomUUID } from 'node:crypto';
import { persistExperimentConfig, readExperiment, completeExperiment, evidenceBlockReason } from './experimentStore';
import { identityHash, backtestBuildIdentity } from './experimentIdentity';
import { withBacktestConfigSnapshot, captureBacktestConfig, getBacktestEnv, getBacktestSnapshot, type ResolvedBacktestConfig } from "./configSnapshot";
import path from "node:path";
import { resolveBacktestCsvPath, assertBacktestCsvIdentity } from "./backtestPaths";
import { createHash } from "node:crypto";
import { createClient } from "../database/runtimeClient";
import {
	type ForwardCalibrationSummary,
	getForwardCalibrationSummary,
} from "../scanner/utils/forwardEvaluationPersistence";
import { createLogger } from "../utils/loggerUtils";
import {
	type BacktestProposal,
	type BacktestProgressUpdate,
	type BacktestStrategySpec,
	type IntelligentBacktestResult,
	type ProtectionBacktestUpdate,
	applyBacktestProposal,
	backtestProposalWritePlan,
	analyzeBacktestDataHealth,
	evaluateBacktestQuality,
	loadCandlesFromCsv,
	runIntelligentBacktest,
} from "./intelligentBacktest";
import { buildBacktestDataSmokeReport, type BacktestDataSmokeReport } from "./backtestDataSmokeReport";
import type { Grade } from "../scanner/config";
import {
	clearBacktestCsvFile,
	collectLatestBacktestCandles,
	fetchAndSaveBacktestData,
	getDefaultBacktestCsvPath,
	repairBacktestCsvData,
} from "./backtestDataService";
import { getRecentTradePerformance, getTradePerformance } from "./tradePerformanceService";
import type { TradePerformanceSummary } from "./tradePerformanceService";
import { getSignalReflectionSummary, getSignalReflectionSummaryForStrategySpecApplication, runSignalReflection } from "../scanner/utils/signalPersistence";
import { backfillStrategySpecAttribution, ensureStrategySpecAttribution } from "../utils/strategySpecAttribution";

const logger = createLogger({ name: "backtest-scheduler", level: "info" });

const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

export interface BacktestSchedulerConfig {
	parentExperimentId?: string;
	enabled: boolean;
	csvPath: string;
	symbol: string;
	timeframeMinutes: number;
	horizonBars: number;
	feeRate: number;
	minTrades: number;
	minWinRate: number;
	minProfitFactor: number;
	minExpectancyPct: number;
	topN: number;
	maxGridSeeds: number;
	proposalStyles: Array<"conservative" | "balanced" | "aggressive">;
	generateAiProposals: boolean;
	useLlm: boolean;
	oosValidation: boolean;
	autoApply: boolean;
	refreshDataBeforeRun: boolean;
	dataFetchLimit: number;
	dataTimeframe: string;
	multiTimeframes: string[];
	liveTradeLookback: number;
	reflectionEnabled: boolean;
	reflectionHorizonMinutes: number;
	reflectionLimit: number;
	runtimeDataCollectionEnabled: boolean;
	runtimeDataCollectionIntervalMinutes: number;
	runtimeDataCollectionLimit: number;
	intervalHours: number;
}

export interface BacktestSchedulerState {
	running: boolean;
	lastRunAt?: string;
	lastError?: string;
	lastDataCollectAt?: string;
	lastDataCollectError?: string;
	nextRunAt?: string;
	config: BacktestSchedulerConfig;
	lastResult?: IntelligentBacktestResult;
	livePerformance?: TradePerformanceSummary;
	forwardCalibration?: ForwardCalibrationSummary;
	signalReflection?: Awaited<ReturnType<typeof getSignalReflectionSummary>>;
	latestStrategySpecApplication?: any;
	latestStrategySpecLifecycle?: any;
}

export interface StrategySpecApplyResult {
	strategySpecId: number;
	strategySpecHash: string | null;
	selectedName: string;
	source: "strategy_spec_run" | "strategy_spec_json";
	runId: number | null;
	forced: boolean;
	appliedAt: string;
}

export interface BacktestRunOptions {
	experimentId?: string;
	attemptId?: string;
	frozenConfig?: BacktestSchedulerConfig;
	frozenProtection?: Partial<ProtectionBacktestUpdate>;
	onProgress?: (update: BacktestProgressUpdate) => void | Promise<void>;
}

export interface BacktestApplyExpectation extends BacktestApplicationTarget { proposalHash: string; currentConfigHash: string; runId?: number }

export interface BacktestApplyPreview {
	expectation?: BacktestApplyExpectation;
	configurationProjection?: Awaited<ReturnType<typeof previewBacktestConfiguration>>;
	scannerReplay?: Awaited<ReturnType<typeof inspectBacktestScannerReplay>>;
	source: StrategySpecApplicationSource;
	forceRequired: boolean;
	applicationBlocked?: boolean;
	canApply: boolean;
	selectedName: string | null;
	qualityGate: IntelligentBacktestResult["qualityGate"] | null;
	metrics: Record<string, unknown>;
	runtime: Record<string, unknown>;
	filters: Array<Record<string, unknown>>;
	protection: ProtectionBacktestUpdate | null;
	warnings: string[];
}

type StrategySpecApplicationSource = "latest" | "candidate" | "history" | "strategy_spec" | "auto";
type BacktestApplyMetadata = IntelligentBacktestResult & {
	forceApplied?: boolean;
	manualSelectedIndex?: number;
};

const STRATEGY_SPEC_FILTER_NAMES: Record<string, string> = {
	momentum_surge: "大动能检测",
	breakout: "高爆发检测",
	volume_ratio: "量比异常",
	rsi_extreme: "RSI极值",
};

const CONFIG_KEY = "runtime:INTELLIGENT_BACKTEST_CONFIG";
let timer: NodeJS.Timeout | null = null;
let dataCollectorTimer: NodeJS.Timeout | null = null;
let running = false;
let collectingData = false;
let dataOperation: string | null = null;
let applyingBacktest = false;
let strategySpecAttributionBackfilled = false;
let lastRunAt: string | undefined;
let lastError: string | undefined;
let lastDataCollectAt: string | undefined;
let lastDataCollectError: string | undefined;
let lastResult: IntelligentBacktestResult | undefined;

export function getDefaultBacktestConfig(): BacktestSchedulerConfig {
	return {
		enabled: (process.env.INTELLIGENT_BACKTEST_ENABLED || "false").toLowerCase() === "true",
		csvPath: resolveBacktestCsvPath(process.env.INTELLIGENT_BACKTEST_CSV || path.resolve("data_cache", "BTCUSDT", "15m.csv")),
		symbol: process.env.INTELLIGENT_BACKTEST_SYMBOL || "BTC_USDT",
		timeframeMinutes: Number.parseInt(process.env.INTELLIGENT_BACKTEST_TIMEFRAME_MINUTES || "15", 10) || 15,
		horizonBars: Number.parseInt(process.env.INTELLIGENT_BACKTEST_HORIZON_BARS || "4", 10) || 4,
		feeRate: Number.parseFloat(process.env.INTELLIGENT_BACKTEST_FEE_RATE || "0.0005"),
		minTrades: Number.parseInt(process.env.INTELLIGENT_BACKTEST_MIN_TRADES || "20", 10) || 20,
		minWinRate: Number.parseFloat(process.env.INTELLIGENT_BACKTEST_MIN_WIN_RATE || "0.52") || 0.52,
		minProfitFactor: Number.parseFloat(process.env.INTELLIGENT_BACKTEST_MIN_PROFIT_FACTOR || "1.2") || 1.2,
		minExpectancyPct: Number.parseFloat(process.env.INTELLIGENT_BACKTEST_MIN_EXPECTANCY_PCT || "0.05") || 0.05,
		topN: Number.parseInt(process.env.INTELLIGENT_BACKTEST_TOP_N || "10", 10) || 10,
		maxGridSeeds: Number.parseInt(process.env.INTELLIGENT_BACKTEST_MAX_GRID_SEEDS || "96", 10) || 96,
		proposalStyles: parseProposalStyles(process.env.INTELLIGENT_BACKTEST_PROPOSAL_STYLES),
		generateAiProposals: (process.env.INTELLIGENT_BACKTEST_GENERATE_AI_PROPOSALS || "false").toLowerCase() === "true",
		useLlm: (process.env.INTELLIGENT_BACKTEST_USE_LLM || "false").toLowerCase() === "true",
		oosValidation: (process.env.INTELLIGENT_BACKTEST_OOS_VALIDATION || "true").toLowerCase() !== "false",
		autoApply: (process.env.INTELLIGENT_BACKTEST_AUTO_APPLY || "false").toLowerCase() === "true",
		refreshDataBeforeRun: (process.env.INTELLIGENT_BACKTEST_REFRESH_DATA || "true").toLowerCase() !== "false",
		dataFetchLimit: Number.parseInt(process.env.INTELLIGENT_BACKTEST_DATA_LIMIT || "1000", 10) || 1000,
		dataTimeframe: process.env.INTELLIGENT_BACKTEST_DATA_TIMEFRAME || "15m",
		multiTimeframes: parseMultiTimeframes(process.env.INTELLIGENT_BACKTEST_MULTI_TIMEFRAMES),
		liveTradeLookback: Number.parseInt(process.env.INTELLIGENT_BACKTEST_LIVE_TRADE_LOOKBACK || "80", 10) || 80,
		reflectionEnabled: (process.env.INTELLIGENT_BACKTEST_REFLECTION_ENABLED || "true").toLowerCase() !== "false",
		reflectionHorizonMinutes: Number.parseInt(process.env.INTELLIGENT_BACKTEST_REFLECTION_HORIZON_MINUTES || "60", 10) || 60,
		reflectionLimit: Number.parseInt(process.env.INTELLIGENT_BACKTEST_REFLECTION_LIMIT || "200", 10) || 200,
		runtimeDataCollectionEnabled: (process.env.INTELLIGENT_BACKTEST_COLLECT_ENABLED || "false").toLowerCase() === "true",
		runtimeDataCollectionIntervalMinutes: Number.parseFloat(process.env.INTELLIGENT_BACKTEST_COLLECT_INTERVAL_MINUTES || "15") || 15,
		runtimeDataCollectionLimit: Number.parseInt(process.env.INTELLIGENT_BACKTEST_COLLECT_LIMIT || "30", 10) || 30,
		intervalHours: Number.parseFloat(process.env.INTELLIGENT_BACKTEST_INTERVAL_HOURS || "24") || 24,
	};
}

export async function loadBacktestConfig(): Promise<BacktestSchedulerConfig> {
	const defaults = getDefaultBacktestConfig();
	let stored = defaults;
	try {
		const res = await dbClient.execute({
			sql: "SELECT value FROM system_config WHERE key = ?",
			args: [CONFIG_KEY],
		});
		const raw = res.rows?.[0]?.value;
		if (!raw) return defaults;
		const parsed = JSON.parse(String(raw));
		stored = { ...defaults, ...parsed };
	} catch {
		return defaults;
	}
	return normalizeBacktestConfig(stored);
}

export async function saveBacktestConfig(updates: Partial<BacktestSchedulerConfig>): Promise<BacktestSchedulerConfig> {
	const current = await loadBacktestConfig();
	const next = normalizeBacktestConfig({ ...current, ...updates });
	assertBacktestCsvIdentity(next.csvPath, next.symbol, next.dataTimeframe);
	await dbClient.execute({
		sql: "INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)",
		args: [CONFIG_KEY, JSON.stringify(next), new Date().toISOString()],
	});
	rescheduleBacktest(next);
	rescheduleDataCollector(next);
	return next;
}

export function normalizeBacktestConfig(config: BacktestSchedulerConfig): BacktestSchedulerConfig {
	const finite = (value: unknown, fallback: number): number =>
		value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value)) ? Number(value) : fallback;
	return {
		parentExperimentId: typeof config.parentExperimentId === 'string' && /^[a-zA-Z0-9:_-]{1,100}$/.test(config.parentExperimentId) ? config.parentExperimentId : undefined,
		enabled: parseBacktestBool(config.enabled),
		csvPath: resolveBacktestCsvPath(String(config.csvPath || path.resolve("data_cache", "BTCUSDT", "15m.csv"))),
		symbol: String(config.symbol || "BTC_USDT").trim().toUpperCase(),
		timeframeMinutes: Math.max(1, Math.floor(Number(config.timeframeMinutes) || 15)),
		horizonBars: Math.max(1, Math.floor(Number(config.horizonBars) || 4)),
		feeRate: Math.max(0, finite(config.feeRate, 0.0005)),
		minTrades: Math.max(1, Math.floor(Number(config.minTrades) || 20)),
		minWinRate: Math.max(0, Math.min(1, finite(config.minWinRate, 0.52))),
		minProfitFactor: Math.max(0, finite(config.minProfitFactor, 1.2)),
		minExpectancyPct: finite(config.minExpectancyPct, 0.05),
		topN: Math.max(1, Math.min(30, Math.floor(Number(config.topN) || 10))),
		maxGridSeeds: Math.max(0, Math.min(500, Math.floor(finite(config.maxGridSeeds, 96)))),
		proposalStyles: parseProposalStyles((config as any).proposalStyles),
		generateAiProposals: parseBacktestBool((config as any).generateAiProposals),
		useLlm: parseBacktestBool(config.useLlm),
		oosValidation: (config as any).oosValidation !== false,
		autoApply: parseBacktestBool(config.autoApply),
		refreshDataBeforeRun: parseBacktestBool(config.refreshDataBeforeRun),
		dataFetchLimit: Math.max(200, Math.min(5000, Math.floor(Number(config.dataFetchLimit) || 1000))),
		dataTimeframe: String(config.dataTimeframe || `${Math.max(1, Math.floor(Number(config.timeframeMinutes) || 15))}m`),
		multiTimeframes: parseMultiTimeframes((config as any).multiTimeframes),
		liveTradeLookback: Math.max(10, Math.min(500, Math.floor(Number(config.liveTradeLookback) || 80))),
		reflectionEnabled: (config as any).reflectionEnabled !== false,
		reflectionHorizonMinutes: Math.max(5, Math.min(1440, Math.floor(Number((config as any).reflectionHorizonMinutes) || 60))),
		reflectionLimit: Math.max(1, Math.min(1000, Math.floor(Number((config as any).reflectionLimit) || 200))),
		runtimeDataCollectionEnabled: parseBacktestBool(config.runtimeDataCollectionEnabled),
		runtimeDataCollectionIntervalMinutes: Math.max(1, Number(config.runtimeDataCollectionIntervalMinutes) || 15),
		runtimeDataCollectionLimit: Math.max(5, Math.min(200, Math.floor(Number(config.runtimeDataCollectionLimit) || 30))),
		intervalHours: Math.max(0.25, Number(config.intervalHours) || 24),
	};
}

function parseBacktestBool(value: unknown): boolean {
	if (typeof value === "boolean") return value;
	const normalized = String(value ?? "").trim().toLowerCase();
	if (["true", "1", "yes", "y", "on", "启用", "开启", "是"].includes(normalized)) return true;
	if (["false", "0", "no", "n", "off", "禁用", "关闭", "否", ""].includes(normalized)) return false;
	return Boolean(value);
}

function parseProposalStyles(value: unknown): Array<"conservative" | "balanced" | "aggressive"> {
	const allowed = new Set(["conservative", "balanced", "aggressive"]);
	const raw = Array.isArray(value)
		? value
		: String(value || "conservative,balanced,aggressive").split(",");
	const styles = raw
		.map((item) => String(item || "").trim().toLowerCase())
		.filter((item): item is "conservative" | "balanced" | "aggressive" => allowed.has(item));
	return styles.length ? Array.from(new Set(styles)) : ["conservative", "balanced", "aggressive"];
}

function parseMultiTimeframes(value: unknown): string[] {
	const raw = Array.isArray(value)
		? value
		: String(value || "5m,15m,1h").split(",");
	const normalized = raw
		.map((item) => String(item || "").trim().toLowerCase())
		.filter((item) => /^\d+[mh]$/.test(item))
		.map((item) => {
			const minutes = timeframeToMinutes(item);
			return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
		});
	return normalized.length ? Array.from(new Set(normalized)) : ["5m", "15m", "1h"];
}

function computeMultiTimeframeLimit(config: BacktestSchedulerConfig, timeframe: string): number {
	const primaryMinutes = Math.max(1, timeframeToMinutes(config.dataTimeframe));
	const targetMinutes = Math.max(1, timeframeToMinutes(timeframe));
	const scaled = Math.ceil(config.dataFetchLimit * (primaryMinutes / targetMinutes));
	return Math.max(200, Math.min(5000, scaled));
}

async function refreshMultiTimeframeDatasets(config: BacktestSchedulerConfig): Promise<void> {
	const primary = timeframeToMinutes(config.dataTimeframe);
	for (const timeframe of config.multiTimeframes) {
		if (timeframeToMinutes(timeframe) === primary) continue;
		await fetchAndSaveBacktestData({
			symbol: config.symbol,
			timeframe,
			limit: computeMultiTimeframeLimit(config, timeframe),
			savePath: getDefaultBacktestCsvPath(config.symbol, timeframe),
		});
	}
}

async function collectMultiTimeframeDatasets(config: BacktestSchedulerConfig): Promise<void> {
	const primary = timeframeToMinutes(config.dataTimeframe);
	for (const timeframe of config.multiTimeframes) {
		if (timeframeToMinutes(timeframe) === primary) continue;
		await collectLatestBacktestCandles({
			symbol: config.symbol,
			timeframe,
			limit: computeMultiTimeframeLimit({
				...config,
				dataFetchLimit: config.runtimeDataCollectionLimit,
			}, timeframe),
			savePath: getDefaultBacktestCsvPath(config.symbol, timeframe),
			minLimit: 5,
			minRequiredCandles: 5,
		});
	}
}

function loadMultiTimeframeCandles(config: BacktestSchedulerConfig): Record<string, ReturnType<typeof loadCandlesFromCsv>> {
	const out: Record<string, ReturnType<typeof loadCandlesFromCsv>> = {};
	const primary = timeframeToMinutes(config.dataTimeframe);
	for (const timeframe of config.multiTimeframes) {
		if (timeframeToMinutes(timeframe) === primary) continue;
		try {
			const filePath = getDefaultBacktestCsvPath(config.symbol, timeframe);
			const candles = loadCandlesFromCsv(filePath);
			if (candles.length > 0) out[timeframe] = candles;
		} catch {
			// 中文注释：辅助周期缺失时回测仍可退化为主周期，避免因为旁路数据阻断主流程。
		}
	}
	return out;
}

function beginDataOperation(name: string): void {
	if (running) throw new Error("智能回测正在运行，请等待完成后再操作数据");
	if (collectingData) throw new Error("回测数据操作正在运行，请等待完成后再运行回测");
	if (dataOperation) throw new Error(`回测数据操作正在运行：${dataOperation}`);
	dataOperation = name;
	collectingData = true;
	lastDataCollectError = undefined;
}

function endDataOperation(): void {
	dataOperation = null;
	collectingData = false;
}

async function loadBacktestSimulationRuntime(): Promise<Partial<ProtectionBacktestUpdate>> {
	const keys = [
		"BACKTEST_SIMULATE_PARTIAL_PROFIT",
		"BACKTEST_SIMULATE_TRAILING_STOP",
		"BACKTEST_SIMULATE_STOP_LOSS",
		"BACKTEST_SIMULATE_DYNAMIC_REDUCE",
		"BACKTEST_SIMULATE_PYRAMID_ADD",
	] as const;
	const out: Partial<ProtectionBacktestUpdate> = {};
  let rows: Array<any> = [];
  try {
    rows = (await dbClient.execute({ sql: `SELECT key,value FROM system_config WHERE key IN (${keys.map(() => '?').join(',')})`, args: keys.map(key => `runtime:${key}`) })).rows;
  } catch { /* Isolated/offline databases may not have runtime configuration. */ }
  for (const key of keys) {
    const raw = rows.find(row => row.key === `runtime:${key}`)?.value ?? getBacktestEnv(key);
    if (raw !== undefined) (out as any)[key] = String(raw).toLowerCase() === 'true';
  }
	return out;
}

async function runBacktestNowWithSnapshot(
	overrides: Partial<BacktestSchedulerConfig> = {},
	options: BacktestRunOptions = {},
): Promise<IntelligentBacktestResult> {
	if (running) throw new Error("已有智能回测正在运行");
	if (dataOperation) throw new Error(`回测数据操作正在运行：${dataOperation}`);
	if (collectingData) throw new Error("回测数据操作正在运行，请等待完成后再运行回测");
	running = true;
	lastError = undefined;
	try {
		await emitBacktestRunProgress(options, {
			phase: "config",
			percent: 5,
			message: "正在加载回测配置",
		});
		const config = options.frozenConfig ? structuredClone(options.frozenConfig) : normalizeBacktestConfig({ ...(await loadBacktestConfig()), ...overrides });
		const archived = options.experimentId ? await readExperiment(options.experimentId) : null;
		if (!archived?.input && config.refreshDataBeforeRun) {
			await emitBacktestRunProgress(options, {
				phase: "fetch_data",
				percent: 8,
				message: "正在刷新回测K线数据",
				symbol: config.symbol,
				timeframe: config.dataTimeframe,
			});
			const fetched = await fetchAndSaveBacktestData({
				symbol: config.symbol,
				timeframe: config.dataTimeframe,
				limit: config.dataFetchLimit,
				savePath: config.csvPath,
			});
			config.csvPath = fetched.savedPath;
			config.timeframeMinutes = timeframeToMinutes(fetched.timeframe);
			config.dataTimeframe = fetched.timeframe;
			await refreshMultiTimeframeDatasets(config);
		}
		const candles = archived?.input?.candles || loadCandlesFromCsv(assertBacktestCsvIdentity(config.csvPath, config.symbol, config.dataTimeframe));
		const multiTimeframeCandles = archived?.input?.multiTimeframeCandles || loadMultiTimeframeCandles(config);
		await emitBacktestRunProgress(options, {
			phase: "load_data",
			percent: 15,
			message: "回测数据读取完成",
			candles: candles.length,
			multiTimeframes: Object.keys(multiTimeframeCandles),
		});
		const livePerformance = await getRecentTradePerformance(config.liveTradeLookback);
		const forwardCalibration = await getForwardCalibrationSummary(500);
		await emitBacktestRunProgress(options, {
			phase: "live_context",
			percent: 18,
			message: "实盘表现和前瞻校准已加载",
			liveTrades: livePerformance.trades,
		});
		const signalReflection = config.reflectionEnabled
			? await runSignalReflection({ horizonMinutes: config.reflectionHorizonMinutes, limit: config.reflectionLimit, overwrite: true })
			: await getSignalReflectionSummary(500);
		const protectionRuntimeOverrides = options.frozenProtection || await loadBacktestSimulationRuntime();
		await emitBacktestRunProgress(options, {
			phase: "engine",
			percent: 20,
			message: "开始执行智能回测引擎",
		});
		const result = await runIntelligentBacktest({
			parentExperimentId: config.parentExperimentId,
			experimentId: options.experimentId,
			attemptId: options.attemptId,
			symbol: config.symbol,
			candles,
			multiTimeframeCandles,
			timeframeMinutes: config.timeframeMinutes,
			horizonBars: config.horizonBars,
			feeRate: config.feeRate,
			minTrades: config.minTrades,
			minWinRate: config.minWinRate,
			minProfitFactor: config.minProfitFactor,
			minExpectancyPct: config.minExpectancyPct,
			topN: config.topN,
			maxGridSeeds: config.maxGridSeeds,
			proposalStyles: config.proposalStyles,
			generateAiProposals: config.generateAiProposals,
			useLlm: config.useLlm,
			oosValidation: config.oosValidation,
			apply: config.autoApply,
			livePerformance,
			forwardCalibration,
			signalReflection,
			protectionRuntimeOverrides,
			onProgress: options.onProgress,
		});
		if (result.applied) await applyResultToRuntime(result);
		lastResult = result;
		lastRunAt = new Date().toISOString();
		await emitBacktestRunProgress(options, {
			phase: "persist",
			percent: 99,
			message: "正在保存回测结果",
			selected: result.selected?.proposal?.name,
		});
		const runId = await persistBacktestRun(config, result);
		result.runId = runId;
		if (options.experimentId) await completeExperiment(options.experimentId, result);
		if (result.applied) {
			await recordStrategySpecApplication({
				source: "auto",
				force: false,
				result,
				runId,
			}).catch((error) => logger.warn(`记录自动应用StrategySpec失败: ${String(error)}`));
		}
		logger.info(`智能回测完成: ${result.selected.proposal.name}, applied=${result.applied}`);
		await emitBacktestRunProgress(options, {
			phase: "succeeded",
			percent: 100,
			message: "智能回测已完成",
			selected: result.selected?.proposal?.name,
			runId,
		});
		return backtestSummary(result);
	} catch (error: any) {
		lastError = String(error?.message || error);
		logger.error(`智能回测失败: ${lastError}`);
		await emitBacktestRunProgress(options, {
			phase: "failed",
			percent: 100,
			message: lastError,
		});
		throw error;
	} finally {
		running = false;
	}
}

async function emitBacktestRunProgress(options: BacktestRunOptions, update: BacktestProgressUpdate): Promise<void> {
	if (!options.onProgress) return;
	try {
		await options.onProgress({
			...update,
			percent: Math.max(0, Math.min(100, Math.round(Number(update.percent) || 0))),
		});
	} catch (error) {
		logger.warn(`智能回测调度进度回调失败，已忽略: ${String(error)}`);
	}
}

export async function fetchBacktestDataset(
	overrides: Partial<BacktestSchedulerConfig> = {},
	options: {replaceExisting?: boolean; confirmation?: string} = {},
): Promise<{ config: BacktestSchedulerConfig; savedPath: string; backupPath?: string; candles: number; symbol: string; timeframe: string }> {
	if(options.replaceExisting && (!overrides.csvPath || options.confirmation!==`REPLACE ${overrides.csvPath}`))throw new Error('覆盖拉取需要明确确认目标 CSV 路径');
	if (running) throw new Error("智能回测正在运行，请等待完成后再采集数据");
	if (dataOperation) throw new Error(`回测数据操作正在运行：${dataOperation}`);
	beginDataOperation("fetch-data");
	try {
		const config = normalizeBacktestConfig({ ...(await loadBacktestConfig()), ...overrides });
		const fetched = await fetchAndSaveBacktestData({
			symbol: config.symbol,
			timeframe: config.dataTimeframe,
			limit: config.dataFetchLimit,
			savePath: config.csvPath,
			mergeExisting: !options.replaceExisting,
			backupExisting: options.replaceExisting,
		});
		const next = await saveBacktestConfig({
			...config,
			csvPath: fetched.savedPath,
			timeframeMinutes: timeframeToMinutes(fetched.timeframe),
			dataTimeframe: fetched.timeframe,
		});
		if(!options.replaceExisting)await refreshMultiTimeframeDatasets(next);
		return {
			config: next,
			savedPath: fetched.savedPath,
			candles: fetched.candles.length,
			backupPath: fetched.backupPath,
			symbol: fetched.symbol,
			timeframe: fetched.timeframe,
		};
	} catch (error: any) {
		lastDataCollectError = String(error?.message || error);
		throw error;
	} finally {
		endDataOperation();
	}
}

export async function collectBacktestDataNow(
	overrides: Partial<BacktestSchedulerConfig> = {},
): Promise<{ config: BacktestSchedulerConfig; savedPath: string; candles: number; symbol: string; timeframe: string }> {
	if (collectingData) throw new Error("回测数据采集正在运行");
	collectingData = true;
	lastDataCollectError = undefined;
	try {
		const config = normalizeBacktestConfig({ ...(await loadBacktestConfig()), ...overrides });
		const fetched = await collectLatestBacktestCandles({
			symbol: config.symbol,
			timeframe: config.dataTimeframe,
			limit: config.runtimeDataCollectionLimit,
			savePath: config.csvPath,
		});
		const next = await saveBacktestConfig({
			...config,
			csvPath: fetched.savedPath,
			timeframeMinutes: timeframeToMinutes(fetched.timeframe),
			dataTimeframe: fetched.timeframe,
		});
		await collectMultiTimeframeDatasets(next);
		lastDataCollectAt = new Date().toISOString();
		return {
			config: next,
			savedPath: fetched.savedPath,
			candles: fetched.candles.length,
			symbol: fetched.symbol,
			timeframe: fetched.timeframe,
		};
	} catch (error: any) {
		lastDataCollectError = String(error?.message || error);
		throw error;
	} finally {
		collectingData = false;
	}
}

export async function repairBacktestDataset(
	overrides: Partial<BacktestSchedulerConfig> = {},
): Promise<{
	config: BacktestSchedulerConfig;
	savedPath: string;
	candles: number;
	beforeCandles: number;
	fetchedCandles: number;
	repairedGaps: number;
	tailFetched: boolean;
	symbol: string;
	timeframe: string;
}> {
	if (collectingData) throw new Error("回测数据采集正在运行");
	collectingData = true;
	lastDataCollectError = undefined;
	try {
		const config = normalizeBacktestConfig({ ...(await loadBacktestConfig()), ...overrides });
		const repaired = await repairBacktestCsvData({
			symbol: config.symbol,
			timeframe: config.dataTimeframe,
			limit: config.runtimeDataCollectionLimit,
			savePath: config.csvPath,
		});
		const next = await saveBacktestConfig({
			...config,
			csvPath: repaired.savedPath,
			timeframeMinutes: timeframeToMinutes(repaired.timeframe),
			dataTimeframe: repaired.timeframe,
		});
		lastDataCollectAt = new Date().toISOString();
		return {
			config: next,
			savedPath: repaired.savedPath,
			candles: repaired.candles.length,
			beforeCandles: repaired.beforeCandles,
			fetchedCandles: repaired.fetchedCandles,
			repairedGaps: repaired.repairedGaps,
			tailFetched: repaired.tailFetched,
			symbol: repaired.symbol,
			timeframe: repaired.timeframe,
		};
	} catch (error: any) {
		lastDataCollectError = String(error?.message || error);
		throw error;
	} finally {
		collectingData = false;
	}
}

export async function clearBacktestDataset(
	overrides: Partial<BacktestSchedulerConfig> = {},
): Promise<{ config: BacktestSchedulerConfig; deleted: boolean; filePath: string; message: string }> {
	beginDataOperation("clear-data");
	try {
		const config = normalizeBacktestConfig({ ...(await loadBacktestConfig()), ...overrides });
		const result = clearBacktestCsvFile(config.csvPath);
		return {
			config,
			deleted: result.deleted,
			filePath: result.filePath,
			message: result.message,
		};
	} catch (error: any) {
		lastDataCollectError = String(error?.message || error);
		throw error;
	} finally {
		endDataOperation();
	}
}

export async function checkBacktestDataset(
	overrides: Partial<BacktestSchedulerConfig> = {},
): Promise<{
	config: BacktestSchedulerConfig;
	filePath: string;
	health: ReturnType<typeof analyzeBacktestDataHealth>;
}> {
	const config = normalizeBacktestConfig({ ...(await loadBacktestConfig()), ...overrides });
	const candles = loadCandlesFromCsv(assertBacktestCsvIdentity(config.csvPath, config.symbol, config.dataTimeframe));
	return {
		config,
		filePath: config.csvPath,
		health: analyzeBacktestDataHealth(candles, config.timeframeMinutes),
	};
}

export async function buildBacktestSmokeReport(
	overrides: Partial<BacktestSchedulerConfig> = {},
): Promise<{
	config: BacktestSchedulerConfig;
	filePath: string;
	report: BacktestDataSmokeReport;
}> {
	const config = normalizeBacktestConfig({ ...(await loadBacktestConfig()), ...overrides });
	const candles = loadCandlesFromCsv(assertBacktestCsvIdentity(config.csvPath, config.symbol, config.dataTimeframe));
	return {
		config,
		filePath: config.csvPath,
		report: buildBacktestDataSmokeReport(candles, {
			symbol: config.symbol,
			timeframeMinutes: config.timeframeMinutes,
			source: "csv",
			filePath: config.csvPath,
			minCandles: Math.max(200, config.minTrades * 5),
		}),
	};
}

export async function previewBacktestApplication(input: {
	source?: StrategySpecApplicationSource;
	runId?: number;
	index?: number;
	id?: number | string;
	force?: boolean;
} = {}): Promise<BacktestApplyPreview> {
	const config = await loadBacktestConfig();
	const source = input.source || "latest";
	const warnings: string[] = [];
	let result: IntelligentBacktestResult | undefined;
	let selected: IntelligentBacktestResult["selected"] | undefined;
	let qualityGate: IntelligentBacktestResult["qualityGate"] | null = null;

	if (source === "candidate" && input.runId) {
		result = (await getBacktestRunById(input.runId))?.result;
	} else if (source === "history") {
		const run = await getBacktestRunById(Number(input.id));
		result = run?.result as IntelligentBacktestResult | undefined;
		if (!result) warnings.push("未找到指定历史回测记录");
	} else if (source === "strategy_spec") {
		const latestRun = await getLatestBacktestRunForStrategySpec(Number(input.id));
		if (latestRun?.result) {
			result = latestRun.result;
		} else {
			const version = await getStrategySpecVersion(String(input.id || ""));
			if (version?.spec && isBacktestStrategySpec(version.spec)) {
				const proposal = buildProposalFromStrategySpec(version.spec);
				selected = {
					proposal,
					metrics: {
						trades: 0,
						wins: 0,
						losses: 0,
						winRate: 0,
						avgReturnPct: 0,
						expectancyPct: 0,
						profitFactor: 0,
						maxDrawdownPct: 0,
						longTrades: 0,
						shortTrades: 0,
						score: 0,
						forwardEvaluated: 0,
						forwardBlocked: 0,
						forwardWaited: 0,
						partialExits: 0,
						horizonExits: 0,
						trailingExits: 0,
						stopLossExits: 0,
						dynamicReductions: 0,
						pyramidAdds: 0,
						lowEfficiencyExits: 0,
					},
				} as IntelligentBacktestResult["selected"];
				qualityGate = {
					passed: false,
					reasons: ["StrategySpec 尚无关联回测记录，需要强制应用才允许预览后的提交"],
					thresholds: {
						minTrades: config.minTrades,
						minWinRate: config.minWinRate,
						minProfitFactor: config.minProfitFactor,
						minExpectancyPct: config.minExpectancyPct,
					},
				};
			}
			if (!selected) warnings.push("未找到指定 StrategySpec 或内容不可应用");
		}
	} else {
		if (!lastResult) {
			const latest = (await getBacktestHistory(1))[0]?.result as IntelligentBacktestResult | undefined;
			if (latest?.selected?.proposal) lastResult = latest;
		}
		result = lastResult;
	}

	if (source === "candidate") {
		const index = Math.floor(Number(input.index));
		selected = result?.candidates?.[index];
		if (!selected) warnings.push(`候选方案 #${input.index} 不存在`);
		else qualityGate = evaluateCandidateQuality(selected, config, result);
	} else if (!selected) {
		selected = result?.selected;
		qualityGate = result?.qualityGate || null;
	}

	if (!selected?.proposal) {
		return {
			source,
			forceRequired: true,
			canApply: false,
			selectedName: null,
			qualityGate,
			metrics: {},
			runtime: {},
			filters: [],
			protection: null,
			warnings,
		};
	}

	const evidenceReason = result ? evidenceBlockReason(result) : null;
	if (evidenceReason) { qualityGate = { ...(qualityGate || { thresholds: { minTrades: config.minTrades, minWinRate: config.minWinRate, minProfitFactor: config.minProfitFactor, minExpectancyPct: config.minExpectancyPct } }), passed: false, reasons: [...(qualityGate?.reasons || []), evidenceReason] }; }
	const forceRequired = qualityGate?.passed !== true;
	const applicationBlocked = backtestApplicationDisabled() || !!(selected.proposal.researchOnly || selected.proposal.strategySpec?.researchOnly || result?.researchAudits?.some(a=>a.kind==='candidates' && (a.accepted?.length || 0)>0));
	if (backtestApplicationDisabled()) warnings.push('回测应用已暂停：兼容回退期间禁止自动、手动和强制应用。');
	else if (applicationBlocked) warnings.push('AI 候选研究实验禁止应用，强制确认也不能放行。');
	const rows = await readApplicationSnapshot();
	const configurationProjection = Array.isArray(selected.proposal.filters) && selected.proposal.runtime
		? projectBacktestApplication(selected.proposal, backtestProposalWritePlan(selected.proposal), rows) : undefined;
	const scannerReplay = configurationProjection && await inspectBacktestScannerReplay(configurationProjection);
	const scannerReplayReason = scannerReplay && scannerReplayBlockReason(scannerReplay);
	if (scannerReplayReason) warnings.push(scannerReplayReason);
	return {
		source,
		expectation: { proposalHash: configurationProjection?.proposalHash ?? identityHash(selected.proposal), currentConfigHash: await backtestApplicationSnapshotHash(rows),
			baselineConfigHash: configurationProjection?.baselineConfigHash, targetConfigHash: configurationProjection?.targetConfigHash, runId: result?.runId },
		configurationProjection,
		scannerReplay,
		forceRequired,
		applicationBlocked: applicationBlocked || Boolean(scannerReplayReason),
		canApply: !applicationBlocked && !scannerReplayReason && (!forceRequired || Boolean(input.force)),
		selectedName: selected.proposal.name,
		qualityGate,
		metrics: selected.metrics as unknown as Record<string, unknown>,
		runtime: selected.proposal.runtime as unknown as Record<string, unknown>,
		filters: selected.proposal.filters as unknown as Array<Record<string, unknown>>,
		protection: selected.proposal.protectionRuntime || null,
		warnings,
	};
}

export async function applyLastBacktestResult(force = false, expected?: BacktestApplyExpectation): Promise<void> {
	assertBacktestApplicationEnabled();
	if (applyingBacktest) throw new Error("回测参数正在应用中，请勿重复提交");
	applyingBacktest = true;
	try {
	if (!lastResult) {
		const latest = await getBacktestHistory(1);
		const saved = latest[0]?.result as IntelligentBacktestResult | undefined;
		if (saved?.selected?.proposal) lastResult = saved;
	}
	if (!lastResult) throw new Error("没有可应用的最近回测结果");
	assertEvidenceForApplication(lastResult, force);
	await assertApplicationExpectation(lastResult, lastResult.selected.proposal, expected);
	if (!force && lastResult.qualityGate && !lastResult.qualityGate.passed) {
		throw new Error(`回测质量门槛未通过，禁止应用：${lastResult.qualityGate.reasons.join("；")}`);
	}
	await applyBacktestProposal(lastResult.selected.proposal, expected);
	await applyResultToRuntime(lastResult);
	lastResult.applied = true;
	if (force) (lastResult as any).forceApplied = true;
	await persistBacktestRun(await loadBacktestConfig(), lastResult);
	await recordStrategySpecApplication({
		source: "latest",
		force,
		result: lastResult,
	}).catch((error) => logger.warn(`记录StrategySpec应用失败: ${String(error)}`));
	} finally {
		applyingBacktest = false;
	}
}

export async function applyBacktestCandidate(candidateIndex: number, force = false, expected?: BacktestApplyExpectation): Promise<void> {
	assertBacktestApplicationEnabled();
	if (applyingBacktest) throw new Error("回测参数正在应用中，请勿重复提交");
	applyingBacktest = true;
	try {
	if (expected?.runId) {
		const target = (await getBacktestRunById(expected.runId))?.result;
		if (!target) throw new Error("历史实验不存在");
		lastResult = target;
	}
	if (!lastResult) {
		const latest = await getBacktestHistory(1);
		const saved = latest[0]?.result as IntelligentBacktestResult | undefined;
		if (saved?.selected?.proposal) lastResult = saved;
	}
	if (!lastResult) throw new Error("没有可应用的最近回测结果");
	const index = Math.floor(Number(candidateIndex));
	const candidate = lastResult.candidates?.[index];
	if (!candidate?.proposal) throw new Error(`候选方案 #${candidateIndex} 不存在`);
	const config = await loadBacktestConfig();
	const qualityGate = evaluateCandidateQuality(candidate, config, lastResult);
	assertEvidenceForApplication(lastResult, force);
	await assertApplicationExpectation(lastResult, candidate.proposal, expected);
	if (!force && !qualityGate.passed) {
		throw new Error(`候选方案未通过质量门槛，禁止应用：${qualityGate.reasons.join("；")}`);
	}
	const nextResult: IntelligentBacktestResult = {
		...lastResult,
		validationProtocol: candidate.validationStatus === 'final_locked' ? lastResult.validationProtocol : undefined,
		selected: candidate,
		qualityGate,
		applied: true,
	};
	(nextResult as any).manualSelectedIndex = index;
	if (force) (nextResult as any).forceApplied = true;
	await applyBacktestProposal(candidate.proposal, expected);
	await applyResultToRuntime(nextResult);
	lastResult = nextResult;
	await persistBacktestRun(config, nextResult);
	await recordStrategySpecApplication({
		source: "candidate",
		force,
		result: nextResult,
		candidateIndex: index,
	}).catch((error) => logger.warn(`记录StrategySpec应用失败: ${String(error)}`));
	} finally {
		applyingBacktest = false;
	}
}

export async function applyBacktestRun(runId: number, force = false, expected?: BacktestApplyExpectation): Promise<void> {
	assertBacktestApplicationEnabled();
	if (applyingBacktest) throw new Error("回测参数正在应用中，请勿重复提交");
	applyingBacktest = true;
	try {
	const saved = (await getBacktestRunById(runId))?.result as IntelligentBacktestResult | undefined;
	if (!saved?.selected?.proposal) throw new Error("没有找到可应用的历史回测方案");
	assertEvidenceForApplication(saved, force);
	await assertApplicationExpectation(saved, saved.selected.proposal, expected);
	if (!force && saved.qualityGate && !saved.qualityGate.passed) {
		throw new Error(`回测质量门槛未通过，禁止应用：${saved.qualityGate.reasons.join("；")}`);
	}
	await applyBacktestProposal(saved.selected.proposal, expected);
	await applyResultToRuntime(saved);
	saved.applied = true;
	if (force) (saved as any).forceApplied = true;
	lastResult = saved;
	await persistBacktestRun(await loadBacktestConfig(), saved);
	await recordStrategySpecApplication({
		source: "history",
		force,
		result: saved,
		runId,
	}).catch((error) => logger.warn(`记录StrategySpec应用失败: ${String(error)}`));
	} finally {
		applyingBacktest = false;
	}
}

export async function applyStrategySpecVersion(identifier: string, force = false, expected?: BacktestApplyExpectation): Promise<StrategySpecApplyResult> {
	assertBacktestApplicationEnabled();
	if (applyingBacktest) throw new Error("回测参数正在应用中，请勿重复提交");
	applyingBacktest = true;
	try {
		const version = await getStrategySpecVersion(identifier);
		if (!version) throw new Error("StrategySpec 不存在");
		if (!isBacktestStrategySpec(version.spec)) throw new Error("StrategySpec 内容无效，无法回滚");

		const latestRun = await getLatestBacktestRunForStrategySpec(Number(version.id));
		if (latestRun?.result?.selected?.proposal) {
			const result = latestRun.result;
			assertEvidenceForApplication(result, force);
			await assertApplicationExpectation(result, result.selected.proposal, expected);
			if (!force && result.qualityGate && !result.qualityGate.passed) {
				throw new Error(`回测质量门槛未通过，禁止应用：${result.qualityGate.reasons.join("；")}`);
			}
			await applyBacktestProposal(result.selected.proposal, expected);
			await applyResultToRuntime(result);
			result.applied = true;
			if (force) (result as BacktestApplyMetadata).forceApplied = true;
			lastResult = result;
			await persistBacktestRun(await loadBacktestConfig(), result);
			await recordStrategySpecApplication({
				source: "strategy_spec",
				force,
				result,
				runId: latestRun.id,
				strategySpecRef: { id: Number(version.id), hash: String(version.specHash || "") },
			}).catch((error) => logger.warn(`记录StrategySpec应用失败: ${String(error)}`));
			return {
				strategySpecId: Number(version.id),
				strategySpecHash: version.specHash || null,
				selectedName: result.selected.proposal.name,
				source: "strategy_spec_run",
				runId: latestRun.id,
				forced: force,
				appliedAt: new Date().toISOString(),
			};
		}

		if (!force) {
			throw new Error("该 StrategySpec 没有关联可复用回测结果，需 force=true 才能按 spec_json 直接回滚");
		}

		const proposal = buildProposalFromStrategySpec(version.spec);
		await assertApplicationExpectation({} as IntelligentBacktestResult, proposal, expected);
		await applyBacktestProposal(proposal, expected);
		await applyProposalToRuntime(proposal);
		await touchStrategySpecVersion(Number(version.id));
		await insertStrategySpecApplication({
			source: "strategy_spec",
			force,
			runId: null,
			candidateIndex: null,
			strategySpecRef: { id: Number(version.id), hash: String(version.specHash || "") },
			selectedName: proposal.name,
			metrics: {
				trades: 0,
				winRate: 0,
				expectancyPct: 0,
				profitFactor: 0,
				strategySpecOnly: true,
			},
			resultJson: {
				type: "strategy_spec_json_apply",
				warning: "未关联回测结果，已按 spec_json 直接恢复过滤器与运行时风险参数。",
				proposal,
			},
		}).catch((error) => logger.warn(`记录StrategySpec应用失败: ${String(error)}`));
		return {
			strategySpecId: Number(version.id),
			strategySpecHash: version.specHash || null,
			selectedName: proposal.name,
			source: "strategy_spec_json",
			runId: null,
			forced: true,
			appliedAt: new Date().toISOString(),
		};
	} finally {
		applyingBacktest = false;
	}
}

function evaluateCandidateQuality(
	candidate: IntelligentBacktestResult["selected"],
	config: BacktestSchedulerConfig,
	result?: IntelligentBacktestResult,
): IntelligentBacktestResult["qualityGate"] {
	const gate = evaluateBacktestQuality(candidate, config, result?.diagnostics?.dataHealth);
	// A manual candidate path must not bypass the run's recorded safety decision.
	if (candidate.validationStatus === 'final_locked' && result?.qualityGate?.passed === false) {
		gate.reasons = [...new Set([...gate.reasons, ...result.qualityGate.reasons])];
		gate.passed = false;
	}
	return gate;
}

export async function deleteBacktestRun(runId: number): Promise<void> {
	await ensureBacktestTables();
	await dbClient.execute({
		sql: "DELETE FROM intelligent_backtest_runs WHERE id = ?",
		args: [runId],
	});
}

async function applyResultToRuntime(result: IntelligentBacktestResult): Promise<void> {
	await applyProposalToRuntime(result.selected.proposal);
}

async function applyProposalToRuntime(proposal: BacktestProposal): Promise<void> {
	try {
		const [{ getMarketScanner }, { loadScannerConfig, applyScannerConfigToInstance }, { scannerEventBus }] =
			await Promise.all([
				import("../scanner/marketScanner"),
				import("../scanner/config"),
				import("../scanner/utils/eventBus"),
			]);
		const scanner = getMarketScanner();
		for (const filter of proposal.filters) {
			scanner.updateFilterConfig(filter.id, {
				enabled: filter.enabled,
				weight: filter.weight,
				params: filter.params,
			});
		}
		const cfgNow = await loadScannerConfig();
		applyScannerConfigToInstance(scanner, cfgNow);
		scannerEventBus.emit("config:scanner_updated");
	} catch (error) {
		logger.warn(`智能回测配置已写库，但运行时热更新失败: ${String(error)}`);
	}
}

export async function getBacktestState(): Promise<BacktestSchedulerState> {
	const config = await loadBacktestConfig();
	const latestStrategySpecLifecycle = (await getStrategySpecLifecycle(1))[0] || null;
	const latestStrategySpecApplication = latestStrategySpecLifecycle
		? {
			id: latestStrategySpecLifecycle.id,
			createdAt: latestStrategySpecLifecycle.createdAt,
			source: latestStrategySpecLifecycle.source,
			runId: latestStrategySpecLifecycle.runId,
			candidateIndex: latestStrategySpecLifecycle.candidateIndex,
			strategySpecId: latestStrategySpecLifecycle.strategySpecId,
			strategySpecHash: latestStrategySpecLifecycle.strategySpecHash,
			strategySpecName: latestStrategySpecLifecycle.strategySpecName,
			selectedName: latestStrategySpecLifecycle.selectedName,
			forced: latestStrategySpecLifecycle.forced,
			metrics: latestStrategySpecLifecycle.metrics,
		}
		: null;
	const latestPersistedRun = !lastRunAt || !lastResult ? (await getBacktestHistory(1))[0] : null;
	const effectiveLastRunAt = lastRunAt || latestPersistedRun?.createdAt;
	const effectiveLastResult = lastResult || latestPersistedRun?.result;
	return {
		running,
		lastRunAt: effectiveLastRunAt,
		lastError,
		lastDataCollectAt,
		lastDataCollectError,
		nextRunAt: computeNextRunAt(config, effectiveLastRunAt),
		config,
		lastResult: backtestSummary(effectiveLastResult ?? null) ?? undefined,
		livePerformance: effectiveLastResult?.livePerformance || await getRecentTradePerformance(config.liveTradeLookback),
		forwardCalibration: effectiveLastResult?.forwardCalibration || await getForwardCalibrationSummary(500),
		signalReflection: effectiveLastResult?.signalReflection || await getSignalReflectionSummary(500),
		latestStrategySpecApplication,
		latestStrategySpecLifecycle,
	};
}

export async function getBacktestHistory(limit = 10, options: { overview?: boolean } = {}): Promise<any[]> {
	await ensureBacktestTables();
	const res = await dbClient.execute({
		// Project listing fields inside SQLite: legacy results can contain repeated candidates
		// and large validation folds which must only be read when opening a run's detail.
		sql: options.overview ? `SELECT id, created_at, symbol, selected_name, applied, metrics,
		    strategy_spec_id, strategy_spec_hash,
		    CASE WHEN json_valid(result_json) THEN json_object(
		      'qualityGate', json_extract(result_json, '$.qualityGate'),
		      'applied', json_extract(result_json, '$.applied'),
		      'selected', json_object(
		        'proposal', json_object('name', selected_name),
		        'metrics', json_extract(result_json, '$.selected.metrics'),
		        'walkForwardValidation', CASE WHEN json_type(result_json, '$.selected.walkForwardValidation') = 'object' THEN json_object(
		          'enabled', json_extract(result_json, '$.selected.walkForwardValidation.enabled'),
		          'passedFolds', json_extract(result_json, '$.selected.walkForwardValidation.passedFolds'),
		          'evaluatedFolds', json_extract(result_json, '$.selected.walkForwardValidation.evaluatedFolds'),
		          'stable', json_extract(result_json, '$.selected.walkForwardValidation.stable'),
		          'avgExpectancyPct', json_extract(result_json, '$.selected.walkForwardValidation.avgExpectancyPct')) ELSE NULL END,
		        'monteCarloValidation', CASE WHEN json_type(result_json, '$.selected.monteCarloValidation') = 'object' THEN json_object(
		          'enabled', json_extract(result_json, '$.selected.monteCarloValidation.enabled'),
		          'stable', json_extract(result_json, '$.selected.monteCarloValidation.stable'),
		          'p10TotalReturnPct', json_extract(result_json, '$.selected.monteCarloValidation.p10TotalReturnPct'),
		          'lossProbability', json_extract(result_json, '$.selected.monteCarloValidation.lossProbability')) ELSE NULL END))
		    ELSE NULL END AS result_json
		    FROM intelligent_backtest_runs ORDER BY id DESC LIMIT ?`
		    : "SELECT * FROM intelligent_backtest_runs ORDER BY id DESC LIMIT ?",
		args: [Math.max(1, Math.min(100, limit))],
	});
	return (res.rows || []).map(row => ({ ...backtestSummary(mapBacktestRunRow(row)), ...(options.overview ? { resultDetail: 'deferred' } : {}) }));
}

export async function getBacktestRunById(runId: number): Promise<any | null> {
	await ensureBacktestTables();
	const res = await dbClient.execute({
		sql: "SELECT * FROM intelligent_backtest_runs WHERE id = ? LIMIT 1",
		args: [Number(runId)],
	});
	const row = res.rows?.[0] as any;
	return row ? mapBacktestRunRow(row) : null;
}

function mapBacktestRunRow(row: any): any {
	const result = safeJson(row.result_json, null);
	if (result) result.runId = Number(row.id);
	const selected = result?.selected || {};
	return {
		id: row.id,
		createdAt: row.created_at,
		symbol: row.symbol,
		selectedName: row.selected_name,
		applied: Boolean(row.applied),
		metrics: safeJson(row.metrics, {}),
		experiment: safeJson(row.experiment_json, null),
		oosValidation: safeJson(row.oos_json, null) || selected.oosValidation || null,
		walkForwardValidation: selected.walkForwardValidation || null,
		monteCarloValidation: selected.monteCarloValidation || null,
		strategySpecId: row.strategy_spec_id ? Number(row.strategy_spec_id) : null,
		strategySpecHash: row.strategy_spec_hash || null,
		config: safeJson(row.config, {}),
		result,
	};
}

export async function getStrategySpecVersions(limit = 50): Promise<any[]> {
	await ensureBacktestTables();
	const cappedLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
	const res = await dbClient.execute({
		sql: `SELECT s.id, s.spec_hash, s.name, s.source, s.spec_json, s.created_at, s.last_seen_at,
		             COUNT(r.id) AS run_count,
		             MAX(r.created_at) AS last_run_at
		      FROM strategy_specs s
		      LEFT JOIN intelligent_backtest_runs r ON r.strategy_spec_id = s.id
		      GROUP BY s.id
		      ORDER BY s.last_seen_at DESC
		      LIMIT ?`,
		args: [cappedLimit],
	});
	return (res.rows || []).map((row: any) => ({
		id: Number(row.id),
		specHash: String(row.spec_hash || ""),
		name: String(row.name || ""),
		source: String(row.source || ""),
		spec: safeJson(row.spec_json, null),
		createdAt: row.created_at,
		lastSeenAt: row.last_seen_at,
		runCount: Number(row.run_count || 0),
		lastRunAt: row.last_run_at || null,
	}));
}

export async function getStrategySpecComparison(limit = 30): Promise<Array<Record<string, unknown>>> {
	await ensureBacktestTables();
	const cappedLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 30)));
	const specs = await getStrategySpecVersions(cappedLimit);
	const rows = await Promise.all(specs.map(async (spec) => {
		const [latestRunResult, applicationStats, tradePerformance, signalReflection] = await Promise.all([
			dbClient.execute({
				sql: `SELECT id, created_at, applied, metrics
				      FROM intelligent_backtest_runs
				      WHERE strategy_spec_id = ?
				      ORDER BY created_at DESC, id DESC
				      LIMIT 1`,
				args: [spec.id],
			}),
			dbClient.execute({
				sql: `SELECT COUNT(*) AS application_count, MAX(created_at) AS last_applied_at
				      FROM strategy_spec_applications
				      WHERE strategy_spec_id = ?`,
				args: [spec.id],
			}),
			getTradePerformance({
				lookbackTrades: 500,
				strategySpecId: spec.id,
				attributionOnly: true,
			}),
			getSignalReflectionSummaryForStrategySpecApplication({
				strategySpecId: spec.id,
				limit: 5000,
				attributionOnly: true,
			}),
		]);
		const latestRun = latestRunResult.rows[0] as Record<string, unknown> | undefined;
		const appStats = applicationStats.rows[0] as Record<string, unknown> | undefined;
		const latestRunMetrics = latestRun ? safeJson(latestRun.metrics, {}) : {};
		const comparisonScore = computeStrategySpecComparisonScore(latestRunMetrics, tradePerformance, signalReflection);
		return {
			...spec,
			latestRun: latestRun
				? {
						id: Number(latestRun.id),
						createdAt: String(latestRun.created_at || ""),
						applied: Boolean(latestRun.applied),
						metrics: latestRunMetrics,
					}
				: null,
			applicationCount: Number(appStats?.application_count || 0),
			lastAppliedAt: appStats?.last_applied_at || null,
			tradePerformance,
			signalReflection,
			comparisonScore,
		};
	}));
	return rows.sort((a, b) => Number(b.comparisonScore || 0) - Number(a.comparisonScore || 0) || String(b.lastSeenAt || "").localeCompare(String(a.lastSeenAt || "")));
}

function computeStrategySpecComparisonScore(
	metrics: Record<string, unknown>,
	tradePerformance: TradePerformanceSummary,
	signalReflection: { evaluated?: number; accuracy?: number; avgReturnPct?: number },
): number {
	const backtestWinRate = Number(metrics?.winRate || 0);
	const expectancyPct = Number(metrics?.expectancyPct || 0);
	const profitFactor = Number(metrics?.profitFactor || 0);
	const tradeCount = Number(tradePerformance?.trades || 0);
	const tradeWinRate = Number(tradePerformance?.winRate || 0);
	const tradeNetPnl = Number(tradePerformance?.netPnl || 0);
	const signalCount = Number(signalReflection?.evaluated || 0);
	const signalAccuracy = Number(signalReflection?.accuracy || 0);
	const signalAvgReturnPct = Number(signalReflection?.avgReturnPct || 0);
	let score = 0;
	if (Number.isFinite(backtestWinRate)) score += (backtestWinRate - 0.5) * 30;
	if (Number.isFinite(expectancyPct)) score += expectancyPct * 8;
	if (Number.isFinite(profitFactor) && profitFactor > 0) score += Math.min(20, Math.max(-10, (profitFactor - 1) * 8));
	if (tradeCount > 0) {
		const tradeWeight = Math.min(1, tradeCount / 20);
		score += Math.min(25, Math.max(-25, tradeNetPnl));
		score += (tradeWinRate - 0.5) * 15 * tradeWeight;
	}
	if (signalCount > 0) {
		const signalWeight = Math.min(1, signalCount / 50);
		score += (signalAccuracy - 0.5) * 15 * signalWeight;
		score += signalAvgReturnPct * 2;
	}
	return Number(score.toFixed(2));
}

export async function getStrategySpecVersion(identifier: string): Promise<any | null> {
	await ensureBacktestTables();
	const normalized = String(identifier || "").trim();
	if (!normalized) return null;
	const byId = /^\d+$/.test(normalized);
	const specResult = await dbClient.execute({
		sql: `SELECT id, spec_hash, name, source, spec_json, created_at, last_seen_at
		      FROM strategy_specs
		      WHERE ${byId ? "id = ?" : "spec_hash = ?"}
		      LIMIT 1`,
		args: [byId ? Number(normalized) : normalized],
	});
	const specRow = specResult.rows[0] as any;
	if (!specRow) return null;
	const runs = await dbClient.execute({
		sql: `SELECT id, created_at, symbol, selected_name, applied, metrics, experiment_json, oos_json
		      FROM intelligent_backtest_runs
		      WHERE strategy_spec_id = ?
		      ORDER BY created_at DESC
		      LIMIT 20`,
		args: [Number(specRow.id)],
	});
	const applications = await dbClient.execute({
		sql: `SELECT id, created_at, source, run_id, candidate_index, selected_name, forced, metrics
		      FROM strategy_spec_applications
		      WHERE strategy_spec_id = ?
		      ORDER BY created_at DESC
		      LIMIT 20`,
		args: [Number(specRow.id)],
	});
	const recentApplications = await enrichStrategySpecVersionApplications(
		(applications.rows || []).map((row: any) => ({
			id: Number(row.id),
			createdAt: row.created_at,
			source: row.source,
			runId: row.run_id ? Number(row.run_id) : null,
			candidateIndex: row.candidate_index === null || row.candidate_index === undefined ? null : Number(row.candidate_index),
			selectedName: row.selected_name,
			forced: Boolean(row.forced),
			metrics: safeJson(row.metrics, {}),
		})),
		Number(specRow.id),
	);
	return {
		id: Number(specRow.id),
		specHash: String(specRow.spec_hash || ""),
		name: String(specRow.name || ""),
		source: String(specRow.source || ""),
		spec: safeJson(specRow.spec_json, null),
		createdAt: specRow.created_at,
		lastSeenAt: specRow.last_seen_at,
		recentRuns: (runs.rows || []).map((row: any) => ({
			id: row.id,
			createdAt: row.created_at,
			symbol: row.symbol,
			selectedName: row.selected_name,
			applied: Boolean(row.applied),
			metrics: safeJson(row.metrics, {}),
			experiment: safeJson(row.experiment_json, null),
			oosValidation: safeJson(row.oos_json, null),
		})),
		recentApplications,
	};
}

async function enrichStrategySpecVersionApplications(applications: any[], strategySpecId: number): Promise<any[]> {
	return Promise.all(applications.map(async (application) => {
		const windowStart = application.createdAt;
		const windowEnd = await getNextStrategySpecApplicationCreatedAt(application.id, windowStart);
		const [tradePerformance, signalReflection] = await Promise.all([
			getTradePerformance({
				lookbackTrades: 500,
				startAt: windowStart,
				endAt: windowEnd || undefined,
				strategySpecApplicationId: application.id,
				strategySpecId,
			}),
			getSignalReflectionSummaryForStrategySpecApplication({
				strategySpecApplicationId: application.id,
				strategySpecId,
				startAt: windowStart,
				endAt: windowEnd || undefined,
				limit: 5000,
			}),
		]);
		return {
			...application,
			windowStart,
			windowEnd,
			isCurrent: !windowEnd,
			tradePerformance,
			signalReflection,
		};
	}));
}

async function getNextStrategySpecApplicationCreatedAt(applicationId: number, createdAt: string): Promise<string | null> {
	const res = await dbClient.execute({
		sql: `SELECT created_at
		      FROM strategy_spec_applications
		      WHERE strftime('%s', created_at) > strftime('%s', ?)
		         OR (created_at = ? AND id > ?)
		      ORDER BY strftime('%s', created_at) ASC, id ASC
		      LIMIT 1`,
		args: [createdAt, createdAt, applicationId],
	});
	return (res.rows[0] as any)?.created_at || null;
}

async function getLatestBacktestRunForStrategySpec(
	strategySpecId: number,
): Promise<{ id: number; result: IntelligentBacktestResult } | null> {
	if (!Number.isFinite(strategySpecId) || strategySpecId <= 0) return null;
	const res = await dbClient.execute({
		sql: `SELECT id, result_json
		      FROM intelligent_backtest_runs
		      WHERE strategy_spec_id = ?
		      ORDER BY created_at DESC, id DESC
		      LIMIT 1`,
		args: [strategySpecId],
	});
	const row = res.rows[0] as { id?: unknown; result_json?: unknown } | undefined;
	if (!row) return null;
	const result = safeJson(row.result_json, null) as IntelligentBacktestResult | null;
	if (!result?.selected?.proposal) return null;
	return { id: Number(row.id), result };
}

function isBacktestStrategySpec(value: unknown): value is BacktestStrategySpec {
	const spec = value as BacktestStrategySpec | undefined;
	return Boolean(
		spec &&
			typeof spec === "object" &&
			typeof spec.name === "string" &&
			Array.isArray(spec.entryRules) &&
			spec.riskRules &&
			typeof spec.riskRules === "object",
	);
}

function buildProposalFromStrategySpec(spec: BacktestStrategySpec): BacktestProposal {
	if (spec.researchOnly) throw new Error('AI 研究 StrategySpec 禁止回滚应用');
	if (!Array.isArray(spec.entryRules) || spec.entryRules.length === 0) {
		throw new Error("StrategySpec 没有 entryRules，无法回滚过滤器配置");
	}
	const minGrade = normalizeStrategySpecGrade(spec.riskRules?.minSignalGrade, "A");
	const maxLeverage = clampNumber(spec.riskRules?.maxLeverage, 1, 125, 10);
	const maxPositionPercent = clampNumber(spec.riskRules?.maxPositionPercent, 0.001, 1, 0.05);
	const specTimeframeMinutes = clampNumber(spec.timeframeMinutes, 1, 60 * 24, 0);
	const specHorizonBars = clampNumber(spec.horizonBars, 1, 100_000, 0);
	const horizonMinutes = clampNumber(
		spec.horizonMinutes ?? (specTimeframeMinutes > 0 && specHorizonBars > 0 ? specTimeframeMinutes * specHorizonBars : undefined),
		1,
		60 * 24 * 30,
		0,
	);
	const filters = spec.entryRules
		.map((rule) => {
			const filterId = String(rule.filterId || "").trim();
			return {
				id: filterId,
				name: STRATEGY_SPEC_FILTER_NAMES[filterId] || filterId,
				enabled: true,
				weight: Number.isFinite(Number(rule.weight)) ? Number(rule.weight) : 1,
				params: toPlainObject(rule.params),
			};
		})
		.filter((filter) => filter.id.length > 0);
	if (filters.length === 0) throw new Error("StrategySpec 没有有效 entryRules，无法回滚过滤器配置");
	return {
		name: spec.name || "StrategySpec 回滚方案",
		style: normalizeStrategySpecStyle(spec.style),
		reason: "由历史 StrategySpec 直接回滚生成，未重新运行回测，请确认当前行情适配。",
		strategySpec: spec,
		filters,
		runtime: {
			minSignalGrade: minGrade,
			bridgeMinGrade: minGrade,
			...(horizonMinutes > 0 ? { forwardHorizonMinutes: horizonMinutes } : {}),
			directOpenMinGrade: minGrade,
			directOpenMaxLeverage: maxLeverage,
			directOpenMaxPositionPercent: maxPositionPercent,
		} as BacktestProposal["runtime"],
	};
}

function normalizeStrategySpecStyle(value: unknown): BacktestProposal["style"] {
	if (value === "conservative" || value === "balanced" || value === "aggressive") return value;
	return "balanced";
}

function normalizeStrategySpecGrade(value: unknown, fallback: Grade): Grade {
	const grade = String(value || "").toUpperCase();
	return grade === "S" || grade === "A" || grade === "B" || grade === "C" ? grade : fallback;
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
	const numberValue = Number(value);
	if (!Number.isFinite(numberValue)) return fallback;
	return Math.min(max, Math.max(min, numberValue));
}

function toPlainObject(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	return { ...(value as Record<string, unknown>) };
}

export async function getStrategySpecApplications(limit = 50): Promise<any[]> {
	await ensureBacktestTables();
	const cappedLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
	const res = await dbClient.execute({
		sql: `SELECT a.id, a.created_at, a.source, a.run_id, a.candidate_index,
		             a.strategy_spec_id, a.strategy_spec_hash, a.selected_name, a.forced, a.metrics,
		             s.name AS spec_name
		      FROM strategy_spec_applications a
		      LEFT JOIN strategy_specs s ON s.id = a.strategy_spec_id
		      ORDER BY a.created_at DESC
		      LIMIT ?`,
		args: [cappedLimit],
	});
	return (res.rows || []).map((row: any) => ({
		id: Number(row.id),
		createdAt: row.created_at,
		source: row.source,
		runId: row.run_id ? Number(row.run_id) : null,
		candidateIndex: row.candidate_index === null || row.candidate_index === undefined ? null : Number(row.candidate_index),
		strategySpecId: row.strategy_spec_id ? Number(row.strategy_spec_id) : null,
		strategySpecHash: row.strategy_spec_hash || null,
		strategySpecName: row.spec_name || null,
		selectedName: row.selected_name,
		forced: Boolean(row.forced),
		metrics: safeJson(row.metrics, {}),
	}));
}

export async function getStrategySpecLifecycle(limit = 20): Promise<any[]> {
	const cappedLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
	const applications = await getStrategySpecApplications(cappedLimit);
	const lifecycle: any[] = [];
	for (let index = 0; index < applications.length; index++) {
		const application = applications[index];
		const windowStart = application.createdAt;
		const windowEnd = index === 0 ? null : applications[index - 1]?.createdAt || null;
		const [tradePerformance, signalReflection] = await Promise.all([
			getTradePerformance({
				lookbackTrades: 500,
				startAt: windowStart,
				endAt: windowEnd || undefined,
				strategySpecApplicationId: application.id,
				strategySpecId: application.strategySpecId,
			}),
			getSignalReflectionSummaryForStrategySpecApplication({
				strategySpecApplicationId: application.id,
				strategySpecId: application.strategySpecId,
				startAt: windowStart,
				endAt: windowEnd || undefined,
				limit: 5000,
			}),
		]);
		lifecycle.push({
			...application,
			windowStart,
			windowEnd,
			isCurrent: index === 0,
			tradePerformance,
			signalReflection,
		});
	}
	return lifecycle;
}

export async function startBacktestScheduler(): Promise<void> {
	await ensureBacktestTables();
	const config = await loadBacktestConfig();
	rescheduleBacktest(config);
	rescheduleDataCollector(config);
}

export function stopBacktestScheduler(): void {
	if (timer) clearInterval(timer);
	timer = null;
	if (dataCollectorTimer) clearInterval(dataCollectorTimer);
	dataCollectorTimer = null;
}

function rescheduleBacktest(config: BacktestSchedulerConfig): void {
	if (timer) clearInterval(timer);
	timer = null;
	if (!config.enabled) return;
	const intervalMs = Math.max(15 * 60 * 1000, config.intervalHours * 60 * 60 * 1000);
	timer = setInterval(() => {
		runBacktestNow().catch(() => {});
	}, intervalMs);
	logger.info(`智能回测定时器已启用，间隔 ${config.intervalHours} 小时`);
}

function rescheduleDataCollector(config: BacktestSchedulerConfig): void {
	if (dataCollectorTimer) clearInterval(dataCollectorTimer);
	dataCollectorTimer = null;
	if (!config.runtimeDataCollectionEnabled) return;
	const intervalMs = Math.max(60_000, config.runtimeDataCollectionIntervalMinutes * 60 * 1000);
	dataCollectorTimer = setInterval(() => {
		collectBacktestDataNow().catch(() => {});
	}, intervalMs);
	logger.info(`回测数据增量采集已启用，间隔 ${config.runtimeDataCollectionIntervalMinutes} 分钟，每次最近 ${config.runtimeDataCollectionLimit} 根K线`);
}

function computeNextRunAt(config: BacktestSchedulerConfig, baseLastRunAt = lastRunAt): string | undefined {
	if (!config.enabled || !baseLastRunAt) return undefined;
	return new Date(new Date(baseLastRunAt).getTime() + config.intervalHours * 60 * 60 * 1000).toISOString();
}

function stableStringify(value: unknown): string {
	if (value === null || value === undefined) return "null";
	if (typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
	const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
	return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
}

function hashStrategySpec(spec: unknown): string {
	return createHash("sha256").update(stableStringify(spec)).digest("hex");
}

async function ensureBacktestTables(): Promise<void> {
	await dbClient.execute(`
CREATE TABLE IF NOT EXISTS intelligent_backtest_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  symbol TEXT NOT NULL,
  selected_name TEXT NOT NULL,
  applied INTEGER NOT NULL DEFAULT 0,
  metrics TEXT NOT NULL,
  experiment_json TEXT,
  oos_json TEXT,
  strategy_spec_id INTEGER,
  strategy_spec_hash TEXT,
  config TEXT NOT NULL,
  result_json TEXT NOT NULL
)`);
	await dbClient.execute(`
CREATE TABLE IF NOT EXISTS strategy_specs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  spec_hash TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  source TEXT NOT NULL,
  spec_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
)`);
	await dbClient.execute(`
CREATE TABLE IF NOT EXISTS strategy_spec_applications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  source TEXT NOT NULL,
  run_id INTEGER,
  candidate_index INTEGER,
  strategy_spec_id INTEGER,
  strategy_spec_hash TEXT,
  selected_name TEXT NOT NULL,
  forced INTEGER NOT NULL DEFAULT 0,
  metrics TEXT NOT NULL,
  result_json TEXT NOT NULL
)`);
	await dbClient.execute("ALTER TABLE intelligent_backtest_runs ADD COLUMN experiment_json TEXT").catch(() => {});
	await dbClient.execute("ALTER TABLE intelligent_backtest_runs ADD COLUMN oos_json TEXT").catch(() => {});
	await dbClient.execute("ALTER TABLE intelligent_backtest_runs ADD COLUMN strategy_spec_id INTEGER").catch(() => {});
	await dbClient.execute("ALTER TABLE intelligent_backtest_runs ADD COLUMN strategy_spec_hash TEXT").catch(() => {});
	await dbClient.execute("CREATE INDEX IF NOT EXISTS idx_intelligent_backtest_runs_created ON intelligent_backtest_runs(created_at DESC)");
	await dbClient.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_strategy_specs_hash ON strategy_specs(spec_hash)");
	await dbClient.execute("CREATE INDEX IF NOT EXISTS idx_strategy_specs_last_seen ON strategy_specs(last_seen_at DESC)");
	await dbClient.execute("CREATE INDEX IF NOT EXISTS idx_intelligent_backtest_runs_strategy_spec ON intelligent_backtest_runs(strategy_spec_id)");
	await dbClient.execute("CREATE INDEX IF NOT EXISTS idx_strategy_spec_applications_created ON strategy_spec_applications(created_at DESC)");
	await dbClient.execute("CREATE INDEX IF NOT EXISTS idx_strategy_spec_applications_spec ON strategy_spec_applications(strategy_spec_id)");
	await ensureStrategySpecAttribution(dbClient);
	if (!strategySpecAttributionBackfilled) {
		await backfillStrategySpecAttribution(dbClient);
		strategySpecAttributionBackfilled = true;
	}
}

async function upsertStrategySpec(result: IntelligentBacktestResult): Promise<{ id: number; hash: string } | null> {
	const spec = result.selected?.proposal?.strategySpec;
	if (!spec) return null;
	return upsertStrategySpecFromSpec(spec, result.selected?.proposal?.name);
}

async function upsertStrategySpecFromSpec(
	spec: BacktestStrategySpec,
	fallbackName?: string,
	source = "intelligent_backtest",
): Promise<{ id: number; hash: string } | null> {
	const hash = hashStrategySpec(spec);
	const now = new Date().toISOString();
	const name = String(spec.name || fallbackName || "unnamed-strategy-spec");
	await dbClient.execute({
		sql: `INSERT INTO strategy_specs (spec_hash, name, source, spec_json, created_at, last_seen_at)
		      VALUES (?, ?, ?, ?, ?, ?)
		      ON CONFLICT(spec_hash) DO UPDATE SET
		        name = excluded.name,
		        last_seen_at = excluded.last_seen_at`,
		args: [hash, name, source, JSON.stringify(spec), now, now],
	});
	const row = await dbClient.execute({
		sql: "SELECT id FROM strategy_specs WHERE spec_hash = ? LIMIT 1",
		args: [hash],
	});
	const id = Number((row.rows[0] as any)?.id || 0);
	return id > 0 ? { id, hash } : null;
}

async function persistBacktestRun(config: BacktestSchedulerConfig, result: IntelligentBacktestResult): Promise<number | undefined> {
	await ensureBacktestTables();
	const strategySpecRef = await upsertStrategySpec(result);
	const insertResult = await dbClient.execute({
		sql: `INSERT INTO intelligent_backtest_runs
          (created_at, symbol, selected_name, applied, metrics, experiment_json, oos_json, strategy_spec_id, strategy_spec_hash, config, result_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		args: [
			new Date().toISOString(),
			config.symbol,
			result.selected.proposal.name,
			result.applied ? 1 : 0,
			JSON.stringify(result.selected.metrics),
			JSON.stringify(result.experiment || null),
			JSON.stringify(result.oosValidation || null),
			strategySpecRef?.id ?? null,
			strategySpecRef?.hash ?? null,
			JSON.stringify(config),
			JSON.stringify(result.artifacts?.length ? backtestSummary(result) : result),
		],
	});
	const id = Number(insertResult.lastInsertRowid || 0);
	return id > 0 ? id : undefined;
}

async function recordStrategySpecApplication(input: {
	source: StrategySpecApplicationSource;
	force: boolean;
	result: IntelligentBacktestResult;
	runId?: number;
	candidateIndex?: number;
	strategySpecRef?: { id: number; hash: string | null };
}): Promise<void> {
	const strategySpecRef = input.strategySpecRef ?? (await upsertStrategySpec(input.result));
	await insertStrategySpecApplication({
		source: input.source,
		force: input.force,
		runId: input.runId ?? null,
		candidateIndex: input.candidateIndex ?? null,
		strategySpecRef,
		selectedName: input.result.selected.proposal.name,
		metrics: input.result.selected.metrics,
		resultJson: input.result,
	});
}

async function insertStrategySpecApplication(input: {
	source: StrategySpecApplicationSource;
	force: boolean;
	runId?: number | null;
	candidateIndex?: number | null;
	strategySpecRef?: { id: number; hash: string | null } | null;
	selectedName: string;
	metrics: unknown;
	resultJson: unknown;
}): Promise<void> {
	await ensureBacktestTables();
	await dbClient.execute({
		sql: `INSERT INTO strategy_spec_applications
		      (created_at, source, run_id, candidate_index, strategy_spec_id, strategy_spec_hash, selected_name, forced, metrics, result_json)
		      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		args: [
			new Date().toISOString(),
			input.source,
			input.runId ?? null,
			input.candidateIndex ?? null,
			input.strategySpecRef?.id ?? null,
			input.strategySpecRef?.hash ?? null,
			input.selectedName,
			input.force ? 1 : 0,
			JSON.stringify(input.metrics),
			JSON.stringify(input.resultJson),
		],
	});
}

async function touchStrategySpecVersion(strategySpecId: number): Promise<void> {
	if (!Number.isFinite(strategySpecId) || strategySpecId <= 0) return;
	await dbClient.execute({
		sql: "UPDATE strategy_specs SET last_seen_at = ? WHERE id = ?",
		args: [new Date().toISOString(), strategySpecId],
	});
}

function safeJson(raw: any, fallback: any): any {
	try {
		return JSON.parse(String(raw));
	} catch {
		return fallback;
	}
}

function timeframeToMinutes(timeframe: string): number {
	const tf = String(timeframe || "15m").trim().toLowerCase();
	if (tf.endsWith("m")) return Math.max(1, Number.parseInt(tf, 10) || 15);
	if (tf.endsWith("h")) return Math.max(1, (Number.parseInt(tf, 10) || 1) * 60);
	return 15;
}

export function assertEvidenceForApplication(result: IntelligentBacktestResult, force: boolean): void {
  if (result.selected?.proposal.researchOnly || result.selected?.proposal.strategySpec?.researchOnly || result.researchAudits?.some(a=>a.kind==='candidates' && (a.accepted?.length || 0)>0)) throw new Error('含 AI 候选的研究实验禁止应用，强制入口也不例外');
  const reason = evidenceBlockReason(result);
  if (!force && reason) throw new Error(reason);
}

/** Persist at enqueue time, before a hot reload can affect a waiting task. */
export async function prepareBacktestExperiment(overrides: Partial<BacktestSchedulerConfig> = {}): Promise<string> {
  const snapshot = captureBacktestConfig();
  return withBacktestConfigSnapshot(async () => {
    const config = normalizeBacktestConfig({ ...(await loadBacktestConfig()), ...overrides });
    const protection = await loadBacktestSimulationRuntime();
    const experimentId = randomUUID();
    const applicationConfigHash = config.autoApply ? await backtestApplicationConfigHash() : undefined;
    await persistExperimentConfig(experimentId, { snapshot, config, protection, applicationConfigHash, buildIdentity: backtestBuildIdentity() });
    return experimentId;
  }, snapshot);
}

export async function runBacktestNow(overrides: Partial<BacktestSchedulerConfig> = {}, options: BacktestRunOptions = {}): Promise<IntelligentBacktestResult> {
  const experimentId = options.experimentId || await prepareBacktestExperiment(overrides);
  const record = await readExperiment(experimentId);
  if (!record?.config?.snapshot || !record.config.config) throw new Error('实验快照缺失，请明确创建新实验，不能以当前配置恢复');
  if (record.result) {
    if (!record.result.runId) {
      record.result.runId = await persistBacktestRun(record.config.config, record.result);
      await completeExperiment(experimentId, record.result);
    }
    lastResult = { ...record.result, applied: false };
    return backtestSummary(lastResult!);
  }
  return withBacktestConfigSnapshot(() => runBacktestNowWithSnapshot(record.config.config, {
    ...options, experimentId, frozenConfig: record.config.config, frozenProtection: record.config.protection,
  }), record.config.snapshot);
}

async function readApplicationSnapshot() {
  const tx = await dbClient.transaction('read');
  try {
    return await readBacktestApplicationRows(tx);
  } finally {
    tx.close();
  }
}

export async function backtestApplicationConfigHash(): Promise<string> {
  return backtestApplicationSnapshotHash(await readApplicationSnapshot());
}

/** Project the committed rows from one read snapshot, using the same writes as application. */
export async function previewBacktestConfiguration(proposal: BacktestProposal) {
  return projectBacktestApplication(proposal, backtestProposalWritePlan(proposal), await readApplicationSnapshot());
}

export async function assertApplicationExpectation(result: IntelligentBacktestResult, proposal: BacktestProposal, expected?: BacktestApplyExpectation): Promise<void> {
  if (!expected && !result.manifest?.schemaVersion) return;
  if (!expected || expected.proposalHash !== identityHash(proposal) || (expected.runId && expected.runId !== result.runId)) throw new Error('方案身份已变更或缺少应用预览，请重新查看应用条件');
  const rows = await readApplicationSnapshot();
  if (expected.currentConfigHash !== await backtestApplicationSnapshotHash(rows)) throw new Error('当前配置已变更，请刷新应用预览后重试');
  if (expected.baselineConfigHash !== undefined || expected.targetConfigHash !== undefined) {
    assertBacktestApplicationTarget(projectBacktestApplication(proposal, backtestProposalWritePlan(proposal), rows), expected);
	}
}
