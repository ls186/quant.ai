/**
 * 市场扫描器运行时配置（持久化）
 * 中文注释：负责从数据库读取/写入扫描器相关配置，并提供便捷方法给运行时使用
 */
import { createClient } from "../database/runtimeClient";
import { createLogger } from "../utils/loggerUtils";
import { DISCOVERY_FIELDS, loadDiscoveryConfig, pickDiscoveryConfig, validateDiscoveryConfig, type DiscoveryConfig } from "./discoveryConfig";

const logger = createLogger({ name: "scanner-config", level: "info" });

// 中文注释：数据库客户端（使用与系统一致的 DATABASE_URL）
const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

// 中文注释：配置键的约定（以 runtime: 前缀存入 system_config 表）
const KEYS = {
	SCALP_PAPER_VALIDATION_ENABLED: "runtime:SCANNER_SCALP_PAPER_VALIDATION_ENABLED",
	SCALP_TESTNET_VALIDATION_ENABLED: "runtime:SCANNER_SCALP_TESTNET_VALIDATION_ENABLED",
	MIN_GRADE: "runtime:SCANNER_MIN_GRADE",
	BRIDGE_MIN_GRADE: "runtime:SCANNER_BRIDGE_MIN_GRADE",
	LLM_TRIGGER_MIN_GRADE: "runtime:SCANNER_LLM_TRIGGER_MIN_GRADE",
	LLM_TRIGGER_MAX_PER_MINUTE: "runtime:SCANNER_LLM_TRIGGER_MAX_PER_MINUTE",
	POSITION_CYCLE_LLM_MIN_GRADE:
		"runtime:SCANNER_POSITION_CYCLE_LLM_MIN_GRADE",
	POSITION_CYCLE_LLM_MIN_SCORE:
		"runtime:SCANNER_POSITION_CYCLE_LLM_MIN_SCORE",
	POSITION_CYCLE_LLM_MAX_PER_HOUR:
		"runtime:SCANNER_POSITION_CYCLE_LLM_MAX_PER_HOUR",
	LLM_REVIEW_HIGH_VALUE_ONLY: "runtime:SCANNER_LLM_REVIEW_HIGH_VALUE_ONLY",
	LLM_REVIEW_MIN_FORWARD_WIN_PROBABILITY:
		"runtime:SCANNER_LLM_REVIEW_MIN_FORWARD_WIN_PROBABILITY",
	LLM_REVIEW_MIN_RISK_REWARD: "runtime:SCANNER_LLM_REVIEW_MIN_RISK_REWARD",
	LLM_REVIEW_MAX_UNCERTAINTY: "runtime:SCANNER_LLM_REVIEW_MAX_UNCERTAINTY",
	LLM_REVIEW_REQUIRE_FORWARD_PASS:
		"runtime:SCANNER_LLM_REVIEW_REQUIRE_FORWARD_PASS",
	LLM_OPPORTUNITY_REVIEW_ENABLED:
		"runtime:SCANNER_LLM_OPPORTUNITY_REVIEW_ENABLED",
	LLM_OPPORTUNITY_REVIEW_SCORE_MIN:
		"runtime:SCANNER_LLM_OPPORTUNITY_REVIEW_SCORE_MIN",
	REST_ENABLED: "runtime:SCANNER_REST_ENABLED",
	WS_ENABLED: "runtime:SCANNER_WS_ENABLED",
	REST_INTERVAL: "runtime:SCANNER_REST_INTERVAL",
	PROCESS_INTERVAL: "runtime:SCANNER_PROCESS_INTERVAL",
	SIGNAL_COOLDOWN: "runtime:SCANNER_SIGNAL_COOLDOWN",
	USE_SHARED_CACHE: "runtime:SCANNER_USE_SHARED_CACHE",
	CACHE_TTL_MS: "runtime:MARKET_CACHE_TTL_MS",
	CACHE_MAX_CONCURRENCY: "runtime:MARKET_CACHE_MAX_CONCURRENCY",
	CACHE_MIN_FETCH_INTERVAL_MS: "runtime:MARKET_CACHE_MIN_FETCH_INTERVAL_MS",
	FUNDING_RATE_TTL_MS: "runtime:FUNDING_RATE_CACHE_TTL_MS",
	OPEN_INTEREST_TTL_MS: "runtime:OPEN_INTEREST_CACHE_TTL_MS",
	MAX_SCAN_SYMBOLS: "runtime:SCANNER_MAX_SCAN_SYMBOLS",
	BLACKLIST_DISCOVERY_ONLY: "runtime:SCANNER_BLACKLIST_DISCOVERY_ONLY",
	LOW_LIQUIDITY_MIN_GRADE: "runtime:SCANNER_LOW_LIQUIDITY_MIN_GRADE",
	// 去重器配置键（新增持久化）
	DEDUP_GRADE_MS: "runtime:SCANNER_DEDUP_GRADE_COOLDOWN_MS",
	DEDUP_COOLDOWN_MS: "runtime:SCANNER_DEDUP_COOLDOWN_MS",
	DEDUP_CLEANUP_INTERVAL: "runtime:SCANNER_DEDUP_CLEANUP_INTERVAL",
	DEDUP_MIN_SCORE_DELTA: "runtime:SCANNER_DEDUP_MIN_SCORE_DELTA",
	DEDUP_GRADE_UPGRADE_BYPASS: "runtime:SCANNER_DEDUP_GRADE_UPGRADE_BYPASS",
	DEDUP_FINGERPRINT_BY_FILTERS: "runtime:SCANNER_DEDUP_FINGERPRINT_BY_FILTERS",
	// 聚合器配置键（冲突/依赖/强度/动态严重度/时序容忍）
	AGG_CONFLICT_PENALTY: "runtime:AGG_CONFLICT_PENALTY",
	AGG_WARNING_PENALTY: "runtime:AGG_WARNING_PENALTY",
	AGG_PENALIZE_EACH_ERROR: "runtime:AGG_PENALIZE_EACH_ERROR",
	AGG_DEPS_PENALTY: "runtime:AGG_DEPS_PENALTY",
	AGG_SKIP_IF_MISSING_DEPS: "runtime:AGG_SKIP_IF_MISSING_DEPS",
	AGG_ENABLE_INTENSITY_PENALTY: "runtime:AGG_ENABLE_INTENSITY_PENALTY",
	AGG_INTENSITY_THRESHOLD_SCORE: "runtime:AGG_INTENSITY_THRESHOLD_SCORE",
	AGG_INTENSITY_THRESHOLD_WEIGHT: "runtime:AGG_INTENSITY_THRESHOLD_WEIGHT",
	AGG_ERROR_INTENSITY_PENALTY: "runtime:AGG_ERROR_INTENSITY_PENALTY",
	AGG_WARNING_INTENSITY_PENALTY: "runtime:AGG_WARNING_INTENSITY_PENALTY",
	AGG_ENABLE_DYNAMIC_SEVERITY: "runtime:AGG_ENABLE_DYNAMIC_SEVERITY",
	AGG_DYNAMIC_SEVERITY_SCORE_THRESHOLD:
		"runtime:AGG_DYNAMIC_SEVERITY_SCORE_THRESHOLD",
	AGG_DYNAMIC_SEVERITY_WEIGHT_THRESHOLD:
		"runtime:AGG_DYNAMIC_SEVERITY_WEIGHT_THRESHOLD",
	AGG_TEMPORAL_WINDOW_MS: "runtime:AGG_TEMPORAL_WINDOW_MS",
	AGG_TEMPORAL_TOLERANCE_MODE: "runtime:AGG_TEMPORAL_TOLERANCE_MODE",
	// 前瞻评估配置键
	FORWARD_EVAL_ENABLED: "runtime:FORWARD_EVAL_ENABLED",
	FORWARD_HORIZON_MINUTES: "runtime:FORWARD_HORIZON_MINUTES",
	FORWARD_MIN_WIN_PROBABILITY: "runtime:FORWARD_MIN_WIN_PROBABILITY",
	FORWARD_MIN_RISK_REWARD: "runtime:FORWARD_MIN_RISK_REWARD",
	FORWARD_MAX_UNCERTAINTY: "runtime:FORWARD_MAX_UNCERTAINTY",
	FORWARD_WAIT_AS_BLOCK: "runtime:FORWARD_WAIT_AS_BLOCK",
	FORWARD_REGIME_THRESHOLDS: "runtime:FORWARD_REGIME_THRESHOLDS",
	// 扫描自主交易配置键
	AUTO_ENABLED: "runtime:SCANNER_AUTO_ENABLED",
	AUTO_MIN_GRADE: "runtime:SCANNER_AUTO_MIN_GRADE",
	AUTO_FORWARD_TO_TRADING: "runtime:SCANNER_AUTO_FORWARD_TO_TRADING",
	AUTO_MODEL_NAME: "runtime:SCANNER_AUTO_MODEL_NAME",
	AUTO_TEMPERATURE: "runtime:SCANNER_AUTO_TEMPERATURE",
	AUTO_MAX_STEPS: "runtime:SCANNER_AUTO_MAX_STEPS",
	AUTO_MAX_TOKENS: "runtime:SCANNER_AUTO_MAX_TOKENS",
	AUTO_MAX_POSITIONS_PER_SYMBOL:
		"runtime:SCANNER_AUTO_MAX_POSITIONS_PER_SYMBOL",
	AUTO_COOLDOWN_MS: "runtime:SCANNER_AUTO_COOLDOWN_MS",
	AUTO_RATE_LIMIT_PER_MINUTE: "runtime:SCANNER_AUTO_RATE_LIMIT_PER_MINUTE",
	AUTO_CONFIDENCE_THRESHOLD: "runtime:SCANNER_AUTO_CONFIDENCE_THRESHOLD",
	AUTO_DRY_RUN: "runtime:SCANNER_AUTO_DRY_RUN",
	// 直接信号开仓（绕过LLM决策）配置键
	DIRECT_OPEN_ENABLED: "runtime:SCANNER_DIRECT_OPEN_ENABLED",
	DIRECT_OPEN_MIN_GRADE: "runtime:SCANNER_DIRECT_OPEN_MIN_GRADE",
	DIRECT_OPEN_REQUIRE_DIRECTION:
		"runtime:SCANNER_DIRECT_OPEN_REQUIRE_DIRECTION",
	DIRECT_OPEN_USE_ENTRY_WINDOW: "runtime:SCANNER_DIRECT_OPEN_USE_ENTRY_WINDOW",
	DIRECT_OPEN_MAX_LEVERAGE: "runtime:SCANNER_DIRECT_OPEN_MAX_LEVERAGE",
	DIRECT_OPEN_MAX_POSITION_PERCENT:
		"runtime:SCANNER_DIRECT_OPEN_MAX_POSITION_PERCENT",
	DIRECT_OPEN_COOLDOWN_MS: "runtime:SCANNER_DIRECT_OPEN_COOLDOWN_MS",
	DIRECT_OPEN_RATE_LIMIT_PER_MINUTE:
		"runtime:SCANNER_DIRECT_OPEN_RATE_LIMIT_PER_MINUTE",
	DIRECT_OPEN_BLOCKED_REGIMES:
		"runtime:SCANNER_DIRECT_OPEN_BLOCKED_REGIMES",
	DIRECT_OPEN_PERFORMANCE_GUARD_ENABLED:
		"runtime:SCANNER_DIRECT_OPEN_PERFORMANCE_GUARD_ENABLED",
	DIRECT_OPEN_PERFORMANCE_MIN_SAMPLES:
		"runtime:SCANNER_DIRECT_OPEN_PERFORMANCE_MIN_SAMPLES",
	DIRECT_OPEN_PERFORMANCE_WINDOW_SIZE:
		"runtime:SCANNER_DIRECT_OPEN_PERFORMANCE_WINDOW_SIZE",
	DIRECT_OPEN_PERFORMANCE_MAX_CONSECUTIVE_LOSSES:
		"runtime:SCANNER_DIRECT_OPEN_PERFORMANCE_MAX_CONSECUTIVE_LOSSES",
	DIRECT_OPEN_PERFORMANCE_MIN_PROFIT_FACTOR:
		"runtime:SCANNER_DIRECT_OPEN_PERFORMANCE_MIN_PROFIT_FACTOR",
	DIRECT_OPEN_RANKING_ENABLED:
		"runtime:SCANNER_DIRECT_OPEN_RANKING_ENABLED",
	DIRECT_OPEN_RANKING_WINDOW_MS:
		"runtime:SCANNER_DIRECT_OPEN_RANKING_WINDOW_MS",
	DIRECT_OPEN_TOP_N: "runtime:SCANNER_DIRECT_OPEN_TOP_N",
	DIRECT_OPEN_MAX_PER_DIRECTION:
		"runtime:SCANNER_DIRECT_OPEN_MAX_PER_DIRECTION",
	DIRECT_OPEN_MAX_PER_CLUSTER:
		"runtime:SCANNER_DIRECT_OPEN_MAX_PER_CLUSTER",
	SHORT_CYCLE_FREQUENCY_ENABLED:
		"runtime:SCANNER_SHORT_CYCLE_FREQUENCY_ENABLED",
	SHORT_CYCLE_LLM_FALLBACK_ENABLED:
		"runtime:SCANNER_SHORT_CYCLE_LLM_FALLBACK_ENABLED",
	SHORT_CYCLE_FREQUENCY_MODE:
		"runtime:SCANNER_SHORT_CYCLE_FREQUENCY_MODE",
	SHORT_CYCLE_SCALP_COOLDOWN_MS:
		"runtime:SCANNER_SHORT_CYCLE_SCALP_COOLDOWN_MS",
	SHORT_CYCLE_SHORT_TERM_COOLDOWN_MS:
		"runtime:SCANNER_SHORT_CYCLE_SHORT_TERM_COOLDOWN_MS",
	SHORT_CYCLE_RATE_LIMIT_PER_MINUTE:
		"runtime:SCANNER_SHORT_CYCLE_RATE_LIMIT_PER_MINUTE",
	SHORT_CYCLE_LOSS_WINDOW_MINUTES:
		"runtime:SCANNER_SHORT_CYCLE_LOSS_WINDOW_MINUTES",
	SHORT_CYCLE_MAX_RECENT_LOSSES:
		"runtime:SCANNER_SHORT_CYCLE_MAX_RECENT_LOSSES",
	SHORT_CYCLE_LOSS_PAUSE_MINUTES:
		"runtime:SCANNER_SHORT_CYCLE_LOSS_PAUSE_MINUTES",
	SCALP_QUANT_ENABLED: "runtime:SCANNER_SCALP_QUANT_ENABLED",
	SCALP_QUANT_EXECUTION_MODE:
		"runtime:SCANNER_SCALP_QUANT_EXECUTION_MODE",
	SCALP_QUANT_MIN_SCORE: "runtime:SCANNER_SCALP_QUANT_MIN_SCORE",
	SCALP_QUANT_COOLDOWN_MS: "runtime:SCANNER_SCALP_QUANT_COOLDOWN_MS",
	SCALP_QUANT_MAX_PER_MINUTE:
		"runtime:SCANNER_SCALP_QUANT_MAX_PER_MINUTE",
	SCALP_QUANT_TOP_N: "runtime:SCANNER_SCALP_QUANT_TOP_N",
	SCALP_QUANT_RANKING_WINDOW_MS:
		"runtime:SCANNER_SCALP_QUANT_RANKING_WINDOW_MS",
	SCALP_QUANT_LLM_FALLBACK_ENABLED:
		"runtime:SCANNER_SCALP_QUANT_LLM_FALLBACK_ENABLED",
	SCALP_QUANT_AGGRESSIVE_DIRECT_ENABLED:
		"runtime:SCANNER_SCALP_QUANT_AGGRESSIVE_DIRECT_ENABLED",
	SCALP_QUANT_SHORT_BACKOFF_MS:
		"runtime:SCANNER_SCALP_QUANT_SHORT_BACKOFF_MS",
	SCALP_BOOTSTRAP_MAX_OPENED_TRADES:
		"runtime:SCANNER_SCALP_BOOTSTRAP_MAX_OPENED_TRADES",
	SCALP_MIN_EDGE_BPS: "runtime:SCANNER_SCALP_MIN_EDGE_BPS",
	SCALP_MAX_SPREAD_BPS: "runtime:SCANNER_SCALP_MAX_SPREAD_BPS",
	SCALP_MIN_DEPTH_10BPS_USDT:
		"runtime:SCANNER_SCALP_MIN_DEPTH_10BPS_USDT",
	SCALP_FUNDING_BLACKOUT_MINUTES:
		"runtime:SCANNER_SCALP_FUNDING_BLACKOUT_MINUTES",
	SCALP_MAX_PAYING_FUNDING_RATE:
		"runtime:SCANNER_SCALP_MAX_PAYING_FUNDING_RATE",
	SCALP_STRATEGY_FAMILIES: "runtime:SCANNER_SCALP_STRATEGY_FAMILIES",
	SCALP_RISK_MAX_LEVERAGE: "runtime:SCANNER_SCALP_RISK_MAX_LEVERAGE",
	SCALP_RISK_MAX_POSITION_PERCENT:
		"runtime:SCANNER_SCALP_RISK_MAX_POSITION_PERCENT",
	SCALP_RISK_STOP_LOSS_PCT: "runtime:SCANNER_SCALP_RISK_STOP_LOSS_PCT",
	SCALP_RISK_TAKE_PROFIT_PCT:
		"runtime:SCANNER_SCALP_RISK_TAKE_PROFIT_PCT",
	SCALP_RISK_MAX_CONSECUTIVE_LOSSES:
		"runtime:SCANNER_SCALP_RISK_MAX_CONSECUTIVE_LOSSES",
	SCALP_RISK_LOSS_PAUSE_MINUTES:
		"runtime:SCANNER_SCALP_RISK_LOSS_PAUSE_MINUTES",
	SCALP_RISK_MAX_DAILY_LOSS_USDT:
		"runtime:SCANNER_SCALP_RISK_MAX_DAILY_LOSS_USDT",
	SCALP_OPTIMIZATION_REVIEW_ENABLED:
		"runtime:SCANNER_SCALP_OPTIMIZATION_REVIEW_ENABLED",
	SCALP_OPTIMIZATION_INTERVAL_MINUTES:
		"runtime:SCANNER_SCALP_OPTIMIZATION_INTERVAL_MINUTES",
	SCALP_OPTIMIZATION_WINDOW_MINUTES:
		"runtime:SCANNER_SCALP_OPTIMIZATION_WINDOW_MINUTES",
	SCALP_OPTIMIZATION_REVIEW_LIMIT:
		"runtime:SCANNER_SCALP_OPTIMIZATION_REVIEW_LIMIT",
	SCALP_OPTIMIZATION_USE_LLM:
		"runtime:SCANNER_SCALP_OPTIMIZATION_USE_LLM",
	SCALP_AUTO_DIRECT_ENABLED:
		"runtime:SCANNER_SCALP_AUTO_DIRECT_ENABLED",
	SCALP_AUTO_DIRECT_ALLOW_MAINNET:
		"runtime:SCANNER_SCALP_AUTO_DIRECT_ALLOW_MAINNET",
	SCALP_AUTO_DIRECT_MIN_CLOSED_TRADES:
		"runtime:SCANNER_SCALP_AUTO_DIRECT_MIN_CLOSED_TRADES",
	SCALP_AUTO_DIRECT_MIN_WIN_RATE:
		"runtime:SCANNER_SCALP_AUTO_DIRECT_MIN_WIN_RATE",
	SCALP_AUTO_DIRECT_MIN_NET_PNL_USDT:
		"runtime:SCANNER_SCALP_AUTO_DIRECT_MIN_NET_PNL_USDT",
	SCALP_AUTO_REVIEW_ON_UNFAVORABLE:
		"runtime:SCANNER_SCALP_AUTO_REVIEW_ON_UNFAVORABLE",
	SCALP_AUTO_APPLY_LLM_GUARD_UPDATES:
		"runtime:SCANNER_SCALP_AUTO_APPLY_LLM_GUARD_UPDATES",
	// 分层扫描配置键
	TIERED_SCAN_ENABLED: "runtime:SCANNER_TIERED_SCAN_ENABLED",
	TIERED_COARSE_INTERVAL: "runtime:SCANNER_TIERED_COARSE_INTERVAL",
	TIERED_FINE_INTERVAL: "runtime:SCANNER_TIERED_FINE_INTERVAL",
	TIERED_POOL_SIZE: "runtime:SCANNER_TIERED_POOL_SIZE",
	TIERED_MIN_VOLUME: "runtime:SCANNER_TIERED_MIN_VOLUME",
	TIERED_MAX_SPREAD_PCT: "runtime:SCANNER_TIERED_MAX_SPREAD_PCT",
	// Reflection 后验准入配置键
	REFLECTION_GATE_ENABLED: "runtime:SCANNER_REFLECTION_GATE_ENABLED",
	REFLECTION_MIN_ACCURACY: "runtime:SCANNER_REFLECTION_MIN_ACCURACY",
	REFLECTION_MIN_SAMPLES: "runtime:SCANNER_REFLECTION_MIN_SAMPLES",
	REFLECTION_ACTION: "runtime:SCANNER_REFLECTION_ACTION",
} as const;

function gradeCooldowns(raw?: string): Partial<Record<Grade, number>> | undefined {
	if (!raw) return;
	try {
		const values = JSON.parse(raw);
		if (values && typeof values === "object" && !Array.isArray(values) &&
			Object.entries(values).every(([key, ms]) => /^[SABC]$/.test(key) && typeof ms === "number" && Number.isSafeInteger(ms) && ms >= 0))
			return values;
	} catch {
		// Keep built-in defaults for invalid legacy rows.
	}
}

export type Grade = "S" | "A" | "B" | "C";
export type ScalpQuantExecutionMode = "shadow" | "paper" | "direct";

export const SCANNER_CORE_DEFAULTS = {
	minSignalGrade: "B" as Grade,
	restEnabled: true,
	wsEnabled: false,
	restInterval: 10_000,
	processInterval: 5_000,
	signalCooldown: 300_000,
	maxScanSymbols: 50,
	blacklistDiscoveryOnly: true,
	lowLiquidityMinGrade: "S" as Grade,
	tieredScanEnabled: true,
	tieredCoarseInterval: 60_000,
	tieredFineInterval: 15_000,
	tieredPoolSize: 30,
	tieredMinVolume: 10_000_000,
	tieredMaxSpreadPct: 0.003,
	scalpQuantEnabled: false,
	scalpQuantExecutionMode: "shadow" as ScalpQuantExecutionMode,
	scalpQuantMinScore: 82,
	scalpQuantCooldownMs: 300_000,
	scalpQuantMaxPerMinute: 2,
	scalpQuantTopN: 1,
	scalpQuantRankingWindowMs: 5_000,
	scalpQuantAggressiveDirectEnabled: false,
	scalpQuantShortBackoffMs: 20_000,
	scalpBootstrapMaxOpenedTrades: 10,
	scalpMinEdgeBps: 25,
	scalpMaxSpreadBps: 3,
	scalpMinDepth10BpsUsdt: 100_000,
	scalpFundingBlackoutMinutes: 5,
	scalpMaxPayingFundingRate: 0.0008,
	scalpStrategyFamilies: "momentum_breakout,lob_momentum",
} as const;

export function normalizeScalpQuantExecutionMode(
	value: unknown,
): ScalpQuantExecutionMode {
	const mode = String(value || "shadow").trim().toLowerCase();
	if (mode === "paper" || mode === "direct") return mode;
	return "shadow";
}

export interface ScannerRuntimeConfig extends DiscoveryConfig {
	minSignalGrade: Grade; // 中文注释：最小信号准入等级
	bridgeMinGrade: Grade; // 中文注释：信号进入执行桥的最小等级，直接开仓与LLM共用入口
	portfolioControlledA?: boolean;
	llmTriggerMinGrade: Grade; // 中文注释：触发LLM的最小信号等级
	llmTriggerMaxPerMinute: number; // 中文注释：每分钟触发LLM的最大次数
	llmReviewHighValueOnly: boolean; // 中文注释：是否只把高价值候选交给 LLM 审查
	positionCycleLlmMinGrade: Grade; // 中文注释：中长周期候选进入主 LLM 的最低等级
	positionCycleLlmMinScore: number; // 中文注释：中长周期候选进入主 LLM 的最低分
	positionCycleLlmMaxPerHour: number; // 中文注释：中长周期候选每小时最多触发主 LLM 次数
	llmReviewMinForwardWinProbability: number;
	llmReviewMinRiskReward: number;
	llmReviewMaxUncertainty: number;
	llmReviewRequireForwardPass: boolean;
	llmOpportunityReviewEnabled: boolean;
	llmOpportunityReviewScoreMin: number;
	restEnabled: boolean; // 中文注释：是否启用 REST 轮询
	wsEnabled: boolean; // 中文注释：是否启用 WebSocket 数据流
	restInterval: number; // 中文注释：REST 轮询间隔（毫秒）
	processInterval: number; // 中文注释：数据处理间隔（毫秒）
	signalCooldown: number; // 中文注释：信号冷却时间（毫秒）
	useSharedCache: boolean; // 中文注释：是否启用共享行情缓存
	cacheTtlMs: number; // 中文注释：共享缓存TTL（毫秒）
	cacheMaxConcurrency: number;
	cacheMinFetchIntervalMs: number;
	fundingRateCacheTtlMs: number;
	openInterestCacheTtlMs: number; // 中文注释：未平仓量缓存TTL（毫秒）
	maxScanSymbols: number; // 中文注释：每轮进入完整过滤器链的最大币种数
	blacklistDiscoveryOnly: boolean; // 中文注释：黑名单模式只开放发现，精扫仍受候选池/上限约束
	// 中文注释：去重器持久化配置
	dedupCooldownMs: number;
	dedupCooldownByGrade?: Partial<Record<Grade, number>>;
	lowLiquidityMinGrade: Grade; // 低流动性信号进入后续链路的最低等级
	dedupCleanupInterval: number;
	dedupMinScoreDelta: number;
	dedupGradeUpgradeBypass: boolean;
	dedupFingerprintByFilters: boolean;
	// 中文注释：聚合器持久化配置
	conflictPenalty: number;
	warningPenalty: number;
	penalizeEachError: boolean;
	depsPenalty: number;
	skipIfMissingDeps: boolean;
	enableIntensityPenalty: boolean;
	intensityThresholdScore: number;
	intensityThresholdWeight: number;
	errorIntensityPenalty: number;
	warningIntensityPenalty: number;
	enableDynamicSeverity: boolean;
	dynamicSeverityScoreThreshold: number;
	dynamicSeverityWeightThreshold: number;
	temporalWindowMs: number;
	temporalToleranceMode: "deescalate" | "ignore" | "none";
	// 前瞻评估配置
	enableForwardEvaluation: boolean;
	forwardHorizonMinutes: number;
	forwardMinWinProbability: number;
	forwardMinRiskReward: number;
	forwardMaxUncertainty: number;
	forwardWaitAsBlock: boolean;
	forwardRegimeThresholds: Record<string, Record<string, number>>;
	// 扫描自主交易
	autoEnabled: boolean; // 是否启用扫描端到端自主交易
	autoMinGrade: Grade; // 触发自主交易的最小信号等级
	autoForwardToTrading: boolean; // 未尝试执行时是否继续转发到交易循环
	autoModelName?: string; // 自主交易模型名
	autoTemperature: number; // 温度
	autoMaxSteps: number; // 最大工具步数
	autoMaxTokens: number; // 最大输出tokens
	autoMaxPositionsPerSymbol: number; // 每符号最大持仓数
	autoCooldownMs: number; // 同向开仓冷却窗口
	autoRateLimitPerMinute: number; // 每分钟自主交易触发限速
	autoConfidenceThreshold: number; // 自主交易建议的置信度阈值（0-1）
	autoDryRun: boolean; // 沙盒模式（只执行工具链不真实下单）
	// 中文注释：直接信号开仓（绕过LLM决策）
	directOpenEnabled: boolean; // 是否启用直接信号开仓
	directOpenMinGrade: Grade; // 触发直接开仓的最小信号等级
	directOpenRequireDirection: boolean; // 是否必须具备明确方向（long/short）
	directOpenUseEntryWindow: boolean; // 是否要求通过“入场窗口”确认（由执行端判定）
	directOpenMaxLeverage: number; // 直接开仓的杠杆上限
	directOpenMaxPositionPercent: number; // 单笔最大仓位占净值百分比（0-1）
	directOpenCooldownMs: number; // 同符号同向直接开仓冷却窗口（毫秒）
	directOpenRateLimitPerMinute: number; // 每分钟允许的直接开仓触发上限
	directOpenBlockedRegimes: string[]; // 禁止自动直开的市场状态，不影响影子盘和 LLM
	directOpenBlockedRegimesSource: "default" | "env" | "runtime";
	directOpenPerformanceGuardEnabled: boolean;
	directOpenPerformanceMinSamples: number;
	directOpenPerformanceWindowSize: number;
	directOpenPerformanceMaxConsecutiveLosses: number;
	directOpenPerformanceMinProfitFactor: number;
	directOpenRankingEnabled: boolean; // 是否启用直开候选窗口排序
	directOpenRankingWindowMs: number; // 直开候选收集窗口（毫秒）
	directOpenTopN: number; // 每个排序窗口最多放行的直开候选数
	directOpenMaxPerDirection: number; // 每个排序窗口同方向最多放行数，0 表示不限制
	directOpenMaxPerCluster: number; // 每个排序窗口同板块最多放行数，0 表示不限制
	shortCycleFrequencyEnabled: boolean; // 是否启用短周期自适应直开频率
	shortCycleLlmFallbackEnabled: boolean; // 短周期直开/扫描端AI未处理后，是否允许转主LLM兜底
	shortCycleFrequencyMode: "balanced" | "conservative" | "aggressive"; // 短周期频率模式
	scalpDirectOpenCooldownMs: number; // scalp 同符号同向直开冷却
	shortTermDirectOpenCooldownMs: number; // short_term 同符号同向直开冷却
	shortCycleRateLimitPerMinute: number; // 短周期直开每分钟上限
	shortCycleLossWindowMinutes: number; // 短周期亏损压力统计窗口
	shortCycleMaxRecentLosses: number; // 窗口内触发降频的亏损笔数
	shortCycleLossPauseMinutes: number; // 亏损压力降频持续时间
	scalpQuantEnabled: boolean; // 是否启用短线量化 lane
	scalpQuantExecutionMode: ScalpQuantExecutionMode; // 短线量化执行模式：shadow/paper/direct
	scalpQuantMinScore: number; // 短线量化放行最低分
	scalpQuantCooldownMs: number; // 同币同向短线量化冷却
	scalpQuantMaxPerMinute: number; // 短线量化每分钟最多发射数
	scalpQuantTopN: number; // 每轮短线量化最多入选候选数
	scalpQuantRankingWindowMs: number; // 短线量化排序观察窗口
	scalpQuantLlmFallbackEnabled: boolean; // 直开质量样本未就绪时是否转主 LLM 复核
	scalpPaperValidationEnabled: boolean; // Direct 是否要求 Paper 历史质量验证，默认开启
	scalpTestnetValidationEnabled: boolean; // 仅测试网：严格量化信号小额执行验证，不放宽入场条件
	scalpQuantAggressiveDirectEnabled: boolean; // 测试网进攻直开：允许高分单证据短线窗口进入 direct
	scalpQuantShortBackoffMs: number; // 下游拒绝后的短退避时长，至少 1 秒
	scalpBootstrapMaxOpenedTrades: number; // 测试网引导累计成功开仓上限
	scalpMinEdgeBps: number; // 短线扣费后最小 edge，单位 bps
	scalpMaxSpreadBps: number; // 短线最大允许价差，单位 bps
	scalpMinDepth10BpsUsdt: number; // 10bps 深度最小名义金额
	scalpFundingBlackoutMinutes: number; // 资金费率结算前黑窗分钟数
	scalpMaxPayingFundingRate: number; // 支付方向最大可接受资金费率
	scalpStrategyFamilies: string; // 允许进入短线 lane 的策略族列表
	scalpRiskMaxLeverage: number; // 短线独立风控：最大杠杆
	scalpRiskMaxPositionPercent: number; // 短线独立风控：单笔最大净值占比
	scalpRiskStopLossPct: number; // 短线独立风控：建议止损幅度，供复盘和后续执行策略使用
	scalpRiskTakeProfitPct: number; // 短线独立风控：建议止盈幅度，供复盘和后续执行策略使用
	scalpRiskMaxConsecutiveLosses: number; // 短线独立风控：连续亏损降频阈值
	scalpRiskLossPauseMinutes: number; // 短线独立风控：亏损后暂停分钟数
	scalpRiskMaxDailyLossUsdt: number; // 短线独立风控：每日最大亏损预算
	scalpOptimizationReviewEnabled: boolean; // 短线量化自动复核：是否定期生成待审批优化提案
	scalpOptimizationIntervalMinutes: number; // 短线量化自动复核：调度间隔
	scalpOptimizationWindowMinutes: number; // 短线量化自动复核：回看窗口
	scalpOptimizationReviewLimit: number; // 短线量化自动复核：样本上限
	scalpOptimizationUseLlm: boolean; // 短线量化自动复核：是否使用LLM生成建议
	scalpAutoDirectEnabled: boolean; // 短线量化自动模式：是否允许 paper/direct 自动切换
	scalpAutoDirectAllowMainnet: boolean; // 短线量化自动模式：是否允许主网自动切 direct
	scalpAutoDirectMinClosedTrades: number; // 短线量化自动 Direct：每个策略族最小 closed trades
	scalpAutoDirectMinWinRate: number; // 短线量化自动 Direct：最小胜率
	scalpAutoDirectMinNetPnlUsdt: number; // 短线量化自动 Direct：最小扣费后收益
	scalpAutoReviewOnUnfavorable: boolean; // 样本达标但表现不达标时是否触发 LLM 复核
	scalpAutoApplyLlmGuardUpdates: boolean; // 是否自动应用 guard 允许的 LLM 参数更新
	// 分层扫描配置
	// 分层扫描配置
	tieredScanEnabled: boolean;
	tieredCoarseInterval: number;
	tieredFineInterval: number;
	tieredPoolSize: number;
	tieredMinVolume: number;
	tieredMaxSpreadPct: number;
	// Reflection 后验准入
	reflectionGateEnabled: boolean;
	reflectionMinAccuracy: number;
	reflectionMinSamples: number;
	reflectionAction: "degrade" | "block";
}

/**
 * 读取持久化配置（缺失则回退到环境变量与默认值）
 */
export async function loadScannerConfig(frozenRuntimeRows?: readonly Record<string, unknown>[]): Promise<ScannerRuntimeConfig> {
	try {
		const rows = frozenRuntimeRows ?? (await dbClient.execute({
			sql: `SELECT key, value FROM system_config WHERE key LIKE 'runtime:%'`,
			args: [],
		})).rows;
		const kv: Record<string, string> = {};
		for (const row of rows)
			kv[String(row.key)] = String(row.value);

		const parseBool = (v: any, def: boolean) => {
			if (v === undefined) return def;
			const s = String(v).trim().toLowerCase();
			return s !== "false" && s !== "0";
		};
		const parseNumber = (v: any, def: number) => {
			if (v === undefined) return def;
			const n = Number.parseInt(String(v));
			return Number.isFinite(n) ? n : def;
		};
		const parseFloatNumber = (v: any, def: number) => {
			if (v === undefined) return def;
			const n = Number.parseFloat(String(v));
			return Number.isFinite(n) ? n : def;
		};
		const parsePositiveInt = (v: unknown, def: number, min = 1) => {
			if (v === undefined) return def;
			const n = Number(v);
			return Number.isFinite(n) ? Math.max(min, Math.floor(n)) : def;
		};
		const parseJsonObject = <T extends Record<string, any>>(
			v: any,
			def: T,
		): T => {
			if (v === undefined || v === null || String(v).trim() === "") return def;
			try {
				const parsed = JSON.parse(String(v));
				return parsed && typeof parsed === "object" && !Array.isArray(parsed)
					? (parsed as T)
					: def;
			} catch {
				return def;
			}
		};
		const parseStringList = (value: unknown, fallback: string[]): string[] => {
			if (value === undefined || value === null) return [...fallback];
			const raw = String(value).trim();
			if (!raw) return [];
			try {
				const parsed = JSON.parse(raw);
				if (Array.isArray(parsed)) {
					return parsed.map((item) => String(item).trim()).filter(Boolean);
				}
			} catch {}
			return raw.split(",").map((item) => item.trim()).filter(Boolean);
		};

		const env = process.env;

		const policy = parseJsonObject<{policy?: {controlledA?: boolean}}>(kv["runtime:AI_PORTFOLIO"], {}).policy;
		const cfg: ScannerRuntimeConfig = {
			...loadDiscoveryConfig(kv, env),
			portfolioControlledA: policy?.controlledA === true,
			minSignalGrade: (kv[KEYS.MIN_GRADE] ||
				env.SCANNER_MIN_GRADE ||
				SCANNER_CORE_DEFAULTS.minSignalGrade) as Grade,
			bridgeMinGrade: (kv[KEYS.BRIDGE_MIN_GRADE] ||
				env.SCANNER_BRIDGE_MIN_GRADE ||
				kv[KEYS.LLM_TRIGGER_MIN_GRADE] ||
				env.SCANNER_LLM_TRIGGER_MIN_GRADE ||
				"A") as Grade,
			llmTriggerMinGrade: (kv[KEYS.LLM_TRIGGER_MIN_GRADE] ||
				env.SCANNER_LLM_TRIGGER_MIN_GRADE ||
				"A") as Grade,
			llmTriggerMaxPerMinute: parseNumber(
				kv[KEYS.LLM_TRIGGER_MAX_PER_MINUTE] ??
					env.SCANNER_LLM_TRIGGER_MAX_PER_MINUTE,
				10,
			),
			positionCycleLlmMinGrade: (kv[KEYS.POSITION_CYCLE_LLM_MIN_GRADE] ||
				env.SCANNER_POSITION_CYCLE_LLM_MIN_GRADE ||
				"A") as Grade,
			positionCycleLlmMinScore: parseFloatNumber(
				kv[KEYS.POSITION_CYCLE_LLM_MIN_SCORE] ??
					env.SCANNER_POSITION_CYCLE_LLM_MIN_SCORE,
				86,
			),
			positionCycleLlmMaxPerHour: parseNumber(
				kv[KEYS.POSITION_CYCLE_LLM_MAX_PER_HOUR] ??
					env.SCANNER_POSITION_CYCLE_LLM_MAX_PER_HOUR,
				6,
			),
			llmReviewHighValueOnly: parseBool(
				kv[KEYS.LLM_REVIEW_HIGH_VALUE_ONLY] ??
					env.SCANNER_LLM_REVIEW_HIGH_VALUE_ONLY,
				true,
			),
			llmReviewMinForwardWinProbability: Number.parseFloat(
				kv[KEYS.LLM_REVIEW_MIN_FORWARD_WIN_PROBABILITY] ??
					env.SCANNER_LLM_REVIEW_MIN_FORWARD_WIN_PROBABILITY ??
					"0.62",
			),
			llmReviewMinRiskReward: Number.parseFloat(
				kv[KEYS.LLM_REVIEW_MIN_RISK_REWARD] ??
					env.SCANNER_LLM_REVIEW_MIN_RISK_REWARD ??
					"1.15",
			),
			llmReviewMaxUncertainty: Number.parseFloat(
				kv[KEYS.LLM_REVIEW_MAX_UNCERTAINTY] ??
					env.SCANNER_LLM_REVIEW_MAX_UNCERTAINTY ??
					"0.62",
			),
			llmReviewRequireForwardPass: parseBool(
				kv[KEYS.LLM_REVIEW_REQUIRE_FORWARD_PASS] ??
					env.SCANNER_LLM_REVIEW_REQUIRE_FORWARD_PASS,
				false,
			),
			llmOpportunityReviewEnabled: parseBool(
				kv[KEYS.LLM_OPPORTUNITY_REVIEW_ENABLED] ??
					env.SCANNER_LLM_OPPORTUNITY_REVIEW_ENABLED,
				true,
			),
			llmOpportunityReviewScoreMin: Number.parseFloat(
				kv[KEYS.LLM_OPPORTUNITY_REVIEW_SCORE_MIN] ??
					env.SCANNER_LLM_OPPORTUNITY_REVIEW_SCORE_MIN ??
					"92",
			),
			restEnabled: parseBool(
				kv[KEYS.REST_ENABLED] ?? env.SCANNER_REST_ENABLED,
				SCANNER_CORE_DEFAULTS.restEnabled,
			),
			wsEnabled: parseBool(
				kv[KEYS.WS_ENABLED] ?? env.SCANNER_WS_ENABLED,
				SCANNER_CORE_DEFAULTS.wsEnabled,
			),
			restInterval: parseNumber(
				kv[KEYS.REST_INTERVAL] ?? env.SCANNER_REST_INTERVAL,
				SCANNER_CORE_DEFAULTS.restInterval,
			),
			processInterval: parseNumber(
				kv[KEYS.PROCESS_INTERVAL] ?? env.SCANNER_PROCESS_INTERVAL,
				SCANNER_CORE_DEFAULTS.processInterval,
			),
			signalCooldown: parseNumber(
				kv[KEYS.SIGNAL_COOLDOWN] ?? env.SCANNER_SIGNAL_COOLDOWN,
				SCANNER_CORE_DEFAULTS.signalCooldown,
			),
			useSharedCache: parseBool(
				kv[KEYS.USE_SHARED_CACHE] ?? env.SCANNER_USE_SHARED_CACHE,
				true,
			),
			cacheTtlMs: parseNumber(
				kv[KEYS.CACHE_TTL_MS] ?? env.MARKET_CACHE_TTL_MS,
				120_000,
			),
			cacheMaxConcurrency: parseNumber(
				kv[KEYS.CACHE_MAX_CONCURRENCY] ?? env.MARKET_CACHE_MAX_CONCURRENCY,
				3,
			),
			cacheMinFetchIntervalMs: parseNumber(
				kv[KEYS.CACHE_MIN_FETCH_INTERVAL_MS] ??
					env.MARKET_CACHE_MIN_FETCH_INTERVAL_MS,
				300,
			),
			fundingRateCacheTtlMs: parseNumber(
				kv[KEYS.FUNDING_RATE_TTL_MS] ?? env.FUNDING_RATE_CACHE_TTL_MS,
				300_000,
			),
			openInterestCacheTtlMs: parseNumber(
				kv[KEYS.OPEN_INTEREST_TTL_MS] ?? env.OPEN_INTEREST_CACHE_TTL_MS,
				300_000,
			),
			maxScanSymbols: parseNumber(
				kv[KEYS.MAX_SCAN_SYMBOLS] ?? env.SCANNER_MAX_SCAN_SYMBOLS,
				SCANNER_CORE_DEFAULTS.maxScanSymbols,
			),
			blacklistDiscoveryOnly: parseBool(
				kv[KEYS.BLACKLIST_DISCOVERY_ONLY] ??
					env.SCANNER_BLACKLIST_DISCOVERY_ONLY,
				SCANNER_CORE_DEFAULTS.blacklistDiscoveryOnly,
			),
			// 去重器配置（持久化/环境变量回退）
			lowLiquidityMinGrade: (kv[KEYS.LOW_LIQUIDITY_MIN_GRADE] ||
				env.SCANNER_LOW_LIQUIDITY_MIN_GRADE ||
				SCANNER_CORE_DEFAULTS.lowLiquidityMinGrade) as Grade,
			dedupCooldownByGrade: gradeCooldowns(kv[KEYS.DEDUP_GRADE_MS]),
			dedupCooldownMs: parseNumber(
				kv[KEYS.DEDUP_COOLDOWN_MS] ?? env.SCANNER_DEDUP_COOLDOWN_MS,
				parseNumber(
					kv[KEYS.SIGNAL_COOLDOWN] ?? env.SCANNER_SIGNAL_COOLDOWN,
					300_000,
				),
			),
			dedupCleanupInterval: parseNumber(
				kv[KEYS.DEDUP_CLEANUP_INTERVAL] ?? env.SCANNER_DEDUP_CLEANUP_INTERVAL,
				60_000,
			),
			dedupMinScoreDelta: parseNumber(
				kv[KEYS.DEDUP_MIN_SCORE_DELTA] ?? env.SCANNER_DEDUP_MIN_SCORE_DELTA,
				20,
			),
			dedupGradeUpgradeBypass: parseBool(
				kv[KEYS.DEDUP_GRADE_UPGRADE_BYPASS] ??
					env.SCANNER_DEDUP_GRADE_UPGRADE_BYPASS,
				false,
			),
			dedupFingerprintByFilters: parseBool(
				kv[KEYS.DEDUP_FINGERPRINT_BY_FILTERS] ??
					env.SCANNER_DEDUP_FINGERPRINT_BY_FILTERS,
				false,
			),
			conflictPenalty: Number.parseFloat(
				kv[KEYS.AGG_CONFLICT_PENALTY] ?? env.AGG_CONFLICT_PENALTY ?? "0.85",
			),
			warningPenalty: Number.parseFloat(
				kv[KEYS.AGG_WARNING_PENALTY] ?? env.AGG_WARNING_PENALTY ?? "1.0",
			),
			penalizeEachError: parseBool(
				kv[KEYS.AGG_PENALIZE_EACH_ERROR] ?? env.AGG_PENALIZE_EACH_ERROR,
				true,
			),
			depsPenalty: Number.parseFloat(
				kv[KEYS.AGG_DEPS_PENALTY] ?? env.AGG_DEPS_PENALTY ?? "0.9",
			),
			skipIfMissingDeps: parseBool(
				kv[KEYS.AGG_SKIP_IF_MISSING_DEPS] ?? env.AGG_SKIP_IF_MISSING_DEPS,
				false,
			),
			enableIntensityPenalty: parseBool(
				kv[KEYS.AGG_ENABLE_INTENSITY_PENALTY] ??
					env.AGG_ENABLE_INTENSITY_PENALTY,
				true,
			),
			intensityThresholdScore: parseNumber(
				kv[KEYS.AGG_INTENSITY_THRESHOLD_SCORE] ??
					env.AGG_INTENSITY_THRESHOLD_SCORE,
				80,
			),
			intensityThresholdWeight: Number.parseFloat(
				kv[KEYS.AGG_INTENSITY_THRESHOLD_WEIGHT] ??
					env.AGG_INTENSITY_THRESHOLD_WEIGHT ??
					"1.0",
			),
			errorIntensityPenalty: Number.parseFloat(
				kv[KEYS.AGG_ERROR_INTENSITY_PENALTY] ??
					env.AGG_ERROR_INTENSITY_PENALTY ??
					"0.95",
			),
			warningIntensityPenalty: Number.parseFloat(
				kv[KEYS.AGG_WARNING_INTENSITY_PENALTY] ??
					env.AGG_WARNING_INTENSITY_PENALTY ??
					"0.98",
			),
			enableDynamicSeverity: parseBool(
				kv[KEYS.AGG_ENABLE_DYNAMIC_SEVERITY] ?? env.AGG_ENABLE_DYNAMIC_SEVERITY,
				true,
			),
			dynamicSeverityScoreThreshold: parseNumber(
				kv[KEYS.AGG_DYNAMIC_SEVERITY_SCORE_THRESHOLD] ??
					env.AGG_DYNAMIC_SEVERITY_SCORE_THRESHOLD,
				80,
			),
			dynamicSeverityWeightThreshold: Number.parseFloat(
				kv[KEYS.AGG_DYNAMIC_SEVERITY_WEIGHT_THRESHOLD] ??
					env.AGG_DYNAMIC_SEVERITY_WEIGHT_THRESHOLD ??
					"1.0",
			),
			temporalWindowMs: parseNumber(
				kv[KEYS.AGG_TEMPORAL_WINDOW_MS] ?? env.AGG_TEMPORAL_WINDOW_MS,
				60000,
			),
			temporalToleranceMode: (kv[KEYS.AGG_TEMPORAL_TOLERANCE_MODE] ||
				env.AGG_TEMPORAL_TOLERANCE_MODE ||
				"deescalate") as "deescalate" | "ignore" | "none",
			enableForwardEvaluation: parseBool(
				kv[KEYS.FORWARD_EVAL_ENABLED] ?? env.FORWARD_EVAL_ENABLED,
				true,
			),
			forwardHorizonMinutes: parseNumber(
				kv[KEYS.FORWARD_HORIZON_MINUTES] ?? env.FORWARD_HORIZON_MINUTES,
				30,
			),
			forwardMinWinProbability: Number.parseFloat(
				kv[KEYS.FORWARD_MIN_WIN_PROBABILITY] ??
					env.FORWARD_MIN_WIN_PROBABILITY ??
					"0.56",
			),
			forwardMinRiskReward: Number.parseFloat(
				kv[KEYS.FORWARD_MIN_RISK_REWARD] ??
					env.FORWARD_MIN_RISK_REWARD ??
					"1.15",
			),
			forwardMaxUncertainty: Number.parseFloat(
				kv[KEYS.FORWARD_MAX_UNCERTAINTY] ??
					env.FORWARD_MAX_UNCERTAINTY ??
					"0.72",
			),
			forwardWaitAsBlock: parseBool(
				kv[KEYS.FORWARD_WAIT_AS_BLOCK] ?? env.FORWARD_WAIT_AS_BLOCK,
				false,
			),
			forwardRegimeThresholds: parseJsonObject(
				kv[KEYS.FORWARD_REGIME_THRESHOLDS] ?? env.FORWARD_REGIME_THRESHOLDS,
				{},
			),
			// 扫描自主交易（读取持久化或环境变量）
			autoEnabled: parseBool(
				kv[KEYS.AUTO_ENABLED] ?? env.SCANNER_AUTO_ENABLED,
				false,
			),
			autoMinGrade: (kv[KEYS.AUTO_MIN_GRADE] ||
				env.SCANNER_AUTO_MIN_GRADE ||
				"A") as Grade,
			autoForwardToTrading: parseBool(
				kv[KEYS.AUTO_FORWARD_TO_TRADING] ?? env.SCANNER_AUTO_FORWARD_TO_TRADING,
				false,
			),
			autoModelName: (kv[KEYS.AUTO_MODEL_NAME] ||
				env.SCANNER_AUTO_MODEL_NAME ||
				env.AI_MODEL_NAME) as string,
			autoTemperature: Number.parseFloat(
				kv[KEYS.AUTO_TEMPERATURE] ?? env.SCANNER_AUTO_TEMPERATURE ?? "0.2",
			),
			autoMaxSteps: parseNumber(
				kv[KEYS.AUTO_MAX_STEPS] ?? env.SCANNER_AUTO_MAX_STEPS,
				10,
			),
			autoMaxTokens: parseNumber(
				kv[KEYS.AUTO_MAX_TOKENS] ?? env.SCANNER_AUTO_MAX_TOKENS,
				1200,
			),
			autoMaxPositionsPerSymbol: parseNumber(
				kv[KEYS.AUTO_MAX_POSITIONS_PER_SYMBOL] ??
					env.SCANNER_AUTO_MAX_POSITIONS_PER_SYMBOL,
				1,
			),
			autoCooldownMs: parseNumber(
				kv[KEYS.AUTO_COOLDOWN_MS] ?? env.SCANNER_AUTO_COOLDOWN_MS,
				300_000,
			),
			autoRateLimitPerMinute: parseNumber(
				kv[KEYS.AUTO_RATE_LIMIT_PER_MINUTE] ??
					env.SCANNER_AUTO_RATE_LIMIT_PER_MINUTE,
				10,
			),
			autoConfidenceThreshold: Number.parseFloat(
				kv[KEYS.AUTO_CONFIDENCE_THRESHOLD] ??
					env.SCANNER_AUTO_CONFIDENCE_THRESHOLD ??
					"0.7",
			),
			autoDryRun: parseBool(
				kv[KEYS.AUTO_DRY_RUN] ?? env.SCANNER_AUTO_DRY_RUN,
				true,
			),
			// 直接信号开仓（读取持久化或环境变量）
			directOpenEnabled: parseBool(
				kv[KEYS.DIRECT_OPEN_ENABLED] ?? env.SCANNER_DIRECT_OPEN_ENABLED,
				false,
			),
			directOpenMinGrade: (kv[KEYS.DIRECT_OPEN_MIN_GRADE] ||
				env.SCANNER_DIRECT_OPEN_MIN_GRADE ||
				"S") as Grade,
			directOpenRequireDirection: parseBool(
				kv[KEYS.DIRECT_OPEN_REQUIRE_DIRECTION] ??
					env.SCANNER_DIRECT_OPEN_REQUIRE_DIRECTION,
				true,
			),
			directOpenUseEntryWindow: parseBool(
				kv[KEYS.DIRECT_OPEN_USE_ENTRY_WINDOW] ??
					env.SCANNER_DIRECT_OPEN_USE_ENTRY_WINDOW,
				true,
			),
			directOpenMaxLeverage:
				Number.parseInt(
					String(
							kv[KEYS.DIRECT_OPEN_MAX_LEVERAGE] ??
							env.SCANNER_DIRECT_OPEN_MAX_LEVERAGE ??
							"10",
					),
				) || 10,
			directOpenMaxPositionPercent:
				Number.parseFloat(
					String(
						kv[KEYS.DIRECT_OPEN_MAX_POSITION_PERCENT] ??
							env.SCANNER_DIRECT_OPEN_MAX_POSITION_PERCENT ??
							"0.18",
					),
				) || 0.18,
			directOpenCooldownMs:
				Number.parseInt(
					String(
						kv[KEYS.DIRECT_OPEN_COOLDOWN_MS] ??
							env.SCANNER_DIRECT_OPEN_COOLDOWN_MS ??
							"600000",
					),
				) || 600_000,
			directOpenRateLimitPerMinute:
				Number.parseInt(
					String(
						kv[KEYS.DIRECT_OPEN_RATE_LIMIT_PER_MINUTE] ??
							env.SCANNER_DIRECT_OPEN_RATE_LIMIT_PER_MINUTE ??
							"6",
					),
				) || 6,
			directOpenBlockedRegimes: parseStringList(
				kv[KEYS.DIRECT_OPEN_BLOCKED_REGIMES] ??
					env.SCANNER_DIRECT_OPEN_BLOCKED_REGIMES,
				["breakout", "fake_breakout_risk"],
			),
			directOpenBlockedRegimesSource:
				kv[KEYS.DIRECT_OPEN_BLOCKED_REGIMES] !== undefined
					? "runtime"
					: env.SCANNER_DIRECT_OPEN_BLOCKED_REGIMES !== undefined
						? "env"
						: "default",
			directOpenPerformanceGuardEnabled: parseBool(
				kv[KEYS.DIRECT_OPEN_PERFORMANCE_GUARD_ENABLED] ??
					env.SCANNER_DIRECT_OPEN_PERFORMANCE_GUARD_ENABLED,
				true,
			),
			directOpenPerformanceMinSamples: parsePositiveInt(
				kv[KEYS.DIRECT_OPEN_PERFORMANCE_MIN_SAMPLES] ??
					env.SCANNER_DIRECT_OPEN_PERFORMANCE_MIN_SAMPLES,
				10,
			),
			directOpenPerformanceWindowSize: parsePositiveInt(
				kv[KEYS.DIRECT_OPEN_PERFORMANCE_WINDOW_SIZE] ??
					env.SCANNER_DIRECT_OPEN_PERFORMANCE_WINDOW_SIZE,
				20,
			),
			directOpenPerformanceMaxConsecutiveLosses: parsePositiveInt(
				kv[KEYS.DIRECT_OPEN_PERFORMANCE_MAX_CONSECUTIVE_LOSSES] ??
					env.SCANNER_DIRECT_OPEN_PERFORMANCE_MAX_CONSECUTIVE_LOSSES,
				3,
			),
			directOpenPerformanceMinProfitFactor: parseFloatNumber(
				kv[KEYS.DIRECT_OPEN_PERFORMANCE_MIN_PROFIT_FACTOR] ??
					env.SCANNER_DIRECT_OPEN_PERFORMANCE_MIN_PROFIT_FACTOR,
				0.7,
			),
			// 分层扫描（读取持久化或环境变量）- 默认启用
			directOpenRankingEnabled: parseBool(
				kv[KEYS.DIRECT_OPEN_RANKING_ENABLED] ??
					env.SCANNER_DIRECT_OPEN_RANKING_ENABLED,
				true,
			),
			directOpenRankingWindowMs:
				Number.parseInt(
					String(
						kv[KEYS.DIRECT_OPEN_RANKING_WINDOW_MS] ??
							env.SCANNER_DIRECT_OPEN_RANKING_WINDOW_MS ??
							"15000",
					),
				) || 15_000,
			directOpenTopN:
				Number.parseInt(
					String(
						kv[KEYS.DIRECT_OPEN_TOP_N] ??
							env.SCANNER_DIRECT_OPEN_TOP_N ??
							"2",
					),
				) || 2,
			directOpenMaxPerDirection: Math.max(
				0,
				Number.parseInt(
					String(
						kv[KEYS.DIRECT_OPEN_MAX_PER_DIRECTION] ??
							env.SCANNER_DIRECT_OPEN_MAX_PER_DIRECTION ??
							"1",
					),
				) || 0,
			),
			directOpenMaxPerCluster: Math.max(
				0,
				Number.parseInt(
					String(
						kv[KEYS.DIRECT_OPEN_MAX_PER_CLUSTER] ??
							env.SCANNER_DIRECT_OPEN_MAX_PER_CLUSTER ??
							"1",
					),
				) || 0,
			),
			shortCycleFrequencyEnabled: parseBool(
				kv[KEYS.SHORT_CYCLE_FREQUENCY_ENABLED] ??
					env.SCANNER_SHORT_CYCLE_FREQUENCY_ENABLED,
				true,
			),
			shortCycleLlmFallbackEnabled: parseBool(
				kv[KEYS.SHORT_CYCLE_LLM_FALLBACK_ENABLED] ??
					env.SCANNER_SHORT_CYCLE_LLM_FALLBACK_ENABLED,
				true,
			),
			shortCycleFrequencyMode: (String(
				kv[KEYS.SHORT_CYCLE_FREQUENCY_MODE] ??
					env.SCANNER_SHORT_CYCLE_FREQUENCY_MODE ??
					"balanced",
			).toLowerCase() === "conservative"
				? "conservative"
				: String(
					kv[KEYS.SHORT_CYCLE_FREQUENCY_MODE] ??
						env.SCANNER_SHORT_CYCLE_FREQUENCY_MODE ??
						"balanced",
				).toLowerCase() === "aggressive"
					? "aggressive"
					: "balanced"),
			scalpDirectOpenCooldownMs: parseNumber(
				kv[KEYS.SHORT_CYCLE_SCALP_COOLDOWN_MS] ??
					env.SCANNER_SHORT_CYCLE_SCALP_COOLDOWN_MS,
				180_000,
			),
			shortTermDirectOpenCooldownMs: parseNumber(
				kv[KEYS.SHORT_CYCLE_SHORT_TERM_COOLDOWN_MS] ??
					env.SCANNER_SHORT_CYCLE_SHORT_TERM_COOLDOWN_MS,
				600_000,
			),
			shortCycleRateLimitPerMinute: parseNumber(
				kv[KEYS.SHORT_CYCLE_RATE_LIMIT_PER_MINUTE] ??
					env.SCANNER_SHORT_CYCLE_RATE_LIMIT_PER_MINUTE,
				4,
			),
			shortCycleLossWindowMinutes: parseNumber(
				kv[KEYS.SHORT_CYCLE_LOSS_WINDOW_MINUTES] ??
					env.SCANNER_SHORT_CYCLE_LOSS_WINDOW_MINUTES,
				90,
			),
			shortCycleMaxRecentLosses: parseNumber(
				kv[KEYS.SHORT_CYCLE_MAX_RECENT_LOSSES] ??
					env.SCANNER_SHORT_CYCLE_MAX_RECENT_LOSSES,
				3,
			),
			shortCycleLossPauseMinutes: parseNumber(
				kv[KEYS.SHORT_CYCLE_LOSS_PAUSE_MINUTES] ??
					env.SCANNER_SHORT_CYCLE_LOSS_PAUSE_MINUTES,
				30,
			),
			scalpQuantEnabled: parseBool(
				kv[KEYS.SCALP_QUANT_ENABLED] ?? env.SCANNER_SCALP_QUANT_ENABLED,
				SCANNER_CORE_DEFAULTS.scalpQuantEnabled,
			),
			scalpQuantExecutionMode: normalizeScalpQuantExecutionMode(
				kv[KEYS.SCALP_QUANT_EXECUTION_MODE] ??
					env.SCANNER_SCALP_QUANT_EXECUTION_MODE ??
					SCANNER_CORE_DEFAULTS.scalpQuantExecutionMode,
			),
			scalpQuantMinScore: parseNumber(
				kv[KEYS.SCALP_QUANT_MIN_SCORE] ?? env.SCANNER_SCALP_QUANT_MIN_SCORE,
				SCANNER_CORE_DEFAULTS.scalpQuantMinScore,
			),
			scalpQuantCooldownMs: parseNumber(
				kv[KEYS.SCALP_QUANT_COOLDOWN_MS] ??
					env.SCANNER_SCALP_QUANT_COOLDOWN_MS,
				SCANNER_CORE_DEFAULTS.scalpQuantCooldownMs,
			),
			scalpQuantMaxPerMinute: parseNumber(
				kv[KEYS.SCALP_QUANT_MAX_PER_MINUTE] ??
					env.SCANNER_SCALP_QUANT_MAX_PER_MINUTE,
				SCANNER_CORE_DEFAULTS.scalpQuantMaxPerMinute,
			),
			scalpQuantTopN: parseNumber(
				kv[KEYS.SCALP_QUANT_TOP_N] ?? env.SCANNER_SCALP_QUANT_TOP_N,
				SCANNER_CORE_DEFAULTS.scalpQuantTopN,
			),
			scalpQuantRankingWindowMs: parseNumber(
				kv[KEYS.SCALP_QUANT_RANKING_WINDOW_MS] ??
					env.SCANNER_SCALP_QUANT_RANKING_WINDOW_MS,
				SCANNER_CORE_DEFAULTS.scalpQuantRankingWindowMs,
			),
			scalpQuantLlmFallbackEnabled: parseBool(
				kv[KEYS.SCALP_QUANT_LLM_FALLBACK_ENABLED] ??
					env.SCANNER_SCALP_QUANT_LLM_FALLBACK_ENABLED,
				false,
			),
			scalpPaperValidationEnabled: parseBool(kv[KEYS.SCALP_PAPER_VALIDATION_ENABLED] ?? env.SCANNER_SCALP_PAPER_VALIDATION_ENABLED, true),
			scalpTestnetValidationEnabled: parseBool(kv[KEYS.SCALP_TESTNET_VALIDATION_ENABLED] ?? env.SCANNER_SCALP_TESTNET_VALIDATION_ENABLED, false),
			scalpQuantAggressiveDirectEnabled: parseBool(
				kv[KEYS.SCALP_QUANT_AGGRESSIVE_DIRECT_ENABLED] ??
					env.SCANNER_SCALP_QUANT_AGGRESSIVE_DIRECT_ENABLED,
				SCANNER_CORE_DEFAULTS.scalpQuantAggressiveDirectEnabled,
			),
			scalpQuantShortBackoffMs: parsePositiveInt(
				kv[KEYS.SCALP_QUANT_SHORT_BACKOFF_MS] ??
					env.SCANNER_SCALP_QUANT_SHORT_BACKOFF_MS,
				SCANNER_CORE_DEFAULTS.scalpQuantShortBackoffMs,
				1_000,
			),
			scalpBootstrapMaxOpenedTrades: Math.min(
				100,
				parsePositiveInt(
					kv[KEYS.SCALP_BOOTSTRAP_MAX_OPENED_TRADES] ??
						env.SCANNER_SCALP_BOOTSTRAP_MAX_OPENED_TRADES,
					SCANNER_CORE_DEFAULTS.scalpBootstrapMaxOpenedTrades,
				),
			),
			scalpMinEdgeBps: Number.parseFloat(
				kv[KEYS.SCALP_MIN_EDGE_BPS] ??
					env.SCANNER_SCALP_MIN_EDGE_BPS ??
					String(SCANNER_CORE_DEFAULTS.scalpMinEdgeBps),
			),
			scalpMaxSpreadBps: Number.parseFloat(
				kv[KEYS.SCALP_MAX_SPREAD_BPS] ??
					env.SCANNER_SCALP_MAX_SPREAD_BPS ??
					String(SCANNER_CORE_DEFAULTS.scalpMaxSpreadBps),
			),
			scalpMinDepth10BpsUsdt: parseNumber(
				kv[KEYS.SCALP_MIN_DEPTH_10BPS_USDT] ??
					env.SCANNER_SCALP_MIN_DEPTH_10BPS_USDT,
				SCANNER_CORE_DEFAULTS.scalpMinDepth10BpsUsdt,
			),
			scalpFundingBlackoutMinutes: parseNumber(
				kv[KEYS.SCALP_FUNDING_BLACKOUT_MINUTES] ??
					env.SCANNER_SCALP_FUNDING_BLACKOUT_MINUTES,
				SCANNER_CORE_DEFAULTS.scalpFundingBlackoutMinutes,
			),
			scalpMaxPayingFundingRate: Number.parseFloat(
				kv[KEYS.SCALP_MAX_PAYING_FUNDING_RATE] ??
					env.SCANNER_SCALP_MAX_PAYING_FUNDING_RATE ??
					String(SCANNER_CORE_DEFAULTS.scalpMaxPayingFundingRate),
			),
			scalpStrategyFamilies:
				kv[KEYS.SCALP_STRATEGY_FAMILIES] ??
				env.SCANNER_SCALP_STRATEGY_FAMILIES ??
				SCANNER_CORE_DEFAULTS.scalpStrategyFamilies,
			scalpRiskMaxLeverage: parseNumber(
				kv[KEYS.SCALP_RISK_MAX_LEVERAGE] ??
					env.SCANNER_SCALP_RISK_MAX_LEVERAGE,
				3,
			),
			scalpRiskMaxPositionPercent: Number.parseFloat(
				kv[KEYS.SCALP_RISK_MAX_POSITION_PERCENT] ??
					env.SCANNER_SCALP_RISK_MAX_POSITION_PERCENT ??
					"0.04",
			),
			scalpRiskStopLossPct: Number.parseFloat(
				kv[KEYS.SCALP_RISK_STOP_LOSS_PCT] ??
					env.SCANNER_SCALP_RISK_STOP_LOSS_PCT ??
					"0.006",
			),
			scalpRiskTakeProfitPct: Number.parseFloat(
				kv[KEYS.SCALP_RISK_TAKE_PROFIT_PCT] ??
					env.SCANNER_SCALP_RISK_TAKE_PROFIT_PCT ??
					"0.009",
			),
			scalpRiskMaxConsecutiveLosses: parseNumber(
				kv[KEYS.SCALP_RISK_MAX_CONSECUTIVE_LOSSES] ??
					env.SCANNER_SCALP_RISK_MAX_CONSECUTIVE_LOSSES,
				2,
			),
			scalpRiskLossPauseMinutes: parseNumber(
				kv[KEYS.SCALP_RISK_LOSS_PAUSE_MINUTES] ??
					env.SCANNER_SCALP_RISK_LOSS_PAUSE_MINUTES,
				45,
			),
			scalpRiskMaxDailyLossUsdt: Number.parseFloat(
				kv[KEYS.SCALP_RISK_MAX_DAILY_LOSS_USDT] ??
					env.SCANNER_SCALP_RISK_MAX_DAILY_LOSS_USDT ??
					"20",
			),
			scalpOptimizationReviewEnabled: parseBool(
				kv[KEYS.SCALP_OPTIMIZATION_REVIEW_ENABLED] ??
					env.SCANNER_SCALP_OPTIMIZATION_REVIEW_ENABLED,
				false,
			),
			scalpOptimizationIntervalMinutes: parseNumber(
				kv[KEYS.SCALP_OPTIMIZATION_INTERVAL_MINUTES] ??
					env.SCANNER_SCALP_OPTIMIZATION_INTERVAL_MINUTES,
				240,
			),
			scalpOptimizationWindowMinutes: parseNumber(
				kv[KEYS.SCALP_OPTIMIZATION_WINDOW_MINUTES] ??
					env.SCANNER_SCALP_OPTIMIZATION_WINDOW_MINUTES,
				240,
			),
			scalpOptimizationReviewLimit: parseNumber(
				kv[KEYS.SCALP_OPTIMIZATION_REVIEW_LIMIT] ??
					env.SCANNER_SCALP_OPTIMIZATION_REVIEW_LIMIT,
				120,
			),
			scalpOptimizationUseLlm: parseBool(
				kv[KEYS.SCALP_OPTIMIZATION_USE_LLM] ??
					env.SCANNER_SCALP_OPTIMIZATION_USE_LLM,
				true,
			),
			scalpAutoDirectEnabled: parseBool(
				kv[KEYS.SCALP_AUTO_DIRECT_ENABLED] ??
					env.SCANNER_SCALP_AUTO_DIRECT_ENABLED,
				false,
			),
			scalpAutoDirectAllowMainnet: parseBool(
				kv[KEYS.SCALP_AUTO_DIRECT_ALLOW_MAINNET] ??
					env.SCANNER_SCALP_AUTO_DIRECT_ALLOW_MAINNET,
				false,
			),
			scalpAutoDirectMinClosedTrades: parseNumber(
				kv[KEYS.SCALP_AUTO_DIRECT_MIN_CLOSED_TRADES] ??
					env.SCANNER_SCALP_AUTO_DIRECT_MIN_CLOSED_TRADES,
				50,
			),
			scalpAutoDirectMinWinRate: parseFloatNumber(
				kv[KEYS.SCALP_AUTO_DIRECT_MIN_WIN_RATE] ??
					env.SCANNER_SCALP_AUTO_DIRECT_MIN_WIN_RATE,
				0.52,
			),
			scalpAutoDirectMinNetPnlUsdt: parseFloatNumber(
				kv[KEYS.SCALP_AUTO_DIRECT_MIN_NET_PNL_USDT] ??
					env.SCANNER_SCALP_AUTO_DIRECT_MIN_NET_PNL_USDT,
				0,
			),
			scalpAutoReviewOnUnfavorable: parseBool(
				kv[KEYS.SCALP_AUTO_REVIEW_ON_UNFAVORABLE] ??
					env.SCANNER_SCALP_AUTO_REVIEW_ON_UNFAVORABLE,
				true,
			),
			scalpAutoApplyLlmGuardUpdates: parseBool(
				kv[KEYS.SCALP_AUTO_APPLY_LLM_GUARD_UPDATES] ??
					env.SCANNER_SCALP_AUTO_APPLY_LLM_GUARD_UPDATES,
				true,
			),
			tieredScanEnabled: parseBool(
				kv[KEYS.TIERED_SCAN_ENABLED] ?? env.SCANNER_TIERED_SCAN_ENABLED,
				SCANNER_CORE_DEFAULTS.tieredScanEnabled,
			),
			tieredCoarseInterval: parseNumber(
				kv[KEYS.TIERED_COARSE_INTERVAL] ?? env.SCANNER_TIERED_COARSE_INTERVAL,
				SCANNER_CORE_DEFAULTS.tieredCoarseInterval,
			),
			tieredFineInterval: parseNumber(
				kv[KEYS.TIERED_FINE_INTERVAL] ?? env.SCANNER_TIERED_FINE_INTERVAL,
				SCANNER_CORE_DEFAULTS.tieredFineInterval,
			),
			tieredPoolSize: parseNumber(
				kv[KEYS.TIERED_POOL_SIZE] ?? env.SCANNER_TIERED_POOL_SIZE,
				SCANNER_CORE_DEFAULTS.tieredPoolSize,
			),
			tieredMinVolume: parseNumber(
				kv[KEYS.TIERED_MIN_VOLUME] ?? env.SCANNER_TIERED_MIN_VOLUME,
				SCANNER_CORE_DEFAULTS.tieredMinVolume,
			),
			tieredMaxSpreadPct: Number.parseFloat(
				kv[KEYS.TIERED_MAX_SPREAD_PCT] ??
					env.SCANNER_TIERED_MAX_SPREAD_PCT ??
					String(SCANNER_CORE_DEFAULTS.tieredMaxSpreadPct),
			),
			reflectionGateEnabled: parseBool(
				kv[KEYS.REFLECTION_GATE_ENABLED] ??
					env.SCANNER_REFLECTION_GATE_ENABLED,
				true,
			),
			reflectionMinAccuracy: Number.parseFloat(
				kv[KEYS.REFLECTION_MIN_ACCURACY] ??
					env.SCANNER_REFLECTION_MIN_ACCURACY ??
					"0.38",
			),
			reflectionMinSamples: parseNumber(
				kv[KEYS.REFLECTION_MIN_SAMPLES] ??
					env.SCANNER_REFLECTION_MIN_SAMPLES,
				8,
			),
			reflectionAction: (kv[KEYS.REFLECTION_ACTION] ||
				env.SCANNER_REFLECTION_ACTION ||
				"degrade") as "degrade" | "block",
		};

		return cfg;
	} catch (e) {
		logger.warn(`读取扫描器配置失败，使用环境变量或默认: ${String(e)}`);
		const env = process.env;
		const envScalpAutoDirectMinClosedTrades = Number.parseInt(
			env.SCANNER_SCALP_AUTO_DIRECT_MIN_CLOSED_TRADES ?? "50",
		);
		return {
			...loadDiscoveryConfig({}, env),
			minSignalGrade: (env.SCANNER_MIN_GRADE ||
				SCANNER_CORE_DEFAULTS.minSignalGrade) as Grade,
			bridgeMinGrade: (env.SCANNER_BRIDGE_MIN_GRADE ||
				env.SCANNER_LLM_TRIGGER_MIN_GRADE ||
				"A") as Grade,
			llmTriggerMinGrade: (env.SCANNER_LLM_TRIGGER_MIN_GRADE || "A") as Grade,
			llmTriggerMaxPerMinute:
				Number.parseInt(env.SCANNER_LLM_TRIGGER_MAX_PER_MINUTE || "10") || 10,
			positionCycleLlmMinGrade:
				(env.SCANNER_POSITION_CYCLE_LLM_MIN_GRADE || "A") as Grade,
			positionCycleLlmMinScore:
				Number.parseFloat(env.SCANNER_POSITION_CYCLE_LLM_MIN_SCORE || "86") || 86,
			positionCycleLlmMaxPerHour:
				Number.parseInt(env.SCANNER_POSITION_CYCLE_LLM_MAX_PER_HOUR || "6") || 6,
			llmReviewHighValueOnly:
				(env.SCANNER_LLM_REVIEW_HIGH_VALUE_ONLY || "true").toLowerCase() !==
				"false",
			llmReviewMinForwardWinProbability: Number.parseFloat(
				env.SCANNER_LLM_REVIEW_MIN_FORWARD_WIN_PROBABILITY || "0.62",
			),
			llmReviewMinRiskReward: Number.parseFloat(
				env.SCANNER_LLM_REVIEW_MIN_RISK_REWARD || "1.15",
			),
			llmReviewMaxUncertainty: Number.parseFloat(
				env.SCANNER_LLM_REVIEW_MAX_UNCERTAINTY || "0.62",
			),
			llmReviewRequireForwardPass:
				(
					env.SCANNER_LLM_REVIEW_REQUIRE_FORWARD_PASS || "false"
				).toLowerCase() !== "false",
			llmOpportunityReviewEnabled:
				(env.SCANNER_LLM_OPPORTUNITY_REVIEW_ENABLED || "true").toLowerCase() !==
				"false",
			llmOpportunityReviewScoreMin: Number.parseFloat(
				env.SCANNER_LLM_OPPORTUNITY_REVIEW_SCORE_MIN || "92",
			),
			restEnabled:
				(
					env.SCANNER_REST_ENABLED ||
					String(SCANNER_CORE_DEFAULTS.restEnabled)
				).toLowerCase() !== "false",
			wsEnabled:
				(
					env.SCANNER_WS_ENABLED ||
					String(SCANNER_CORE_DEFAULTS.wsEnabled)
				).toLowerCase() !== "false",
			restInterval:
				Number.parseInt(
					env.SCANNER_REST_INTERVAL ||
						String(SCANNER_CORE_DEFAULTS.restInterval),
				) || SCANNER_CORE_DEFAULTS.restInterval,
			processInterval:
				Number.parseInt(
					env.SCANNER_PROCESS_INTERVAL ||
						String(SCANNER_CORE_DEFAULTS.processInterval),
				) || SCANNER_CORE_DEFAULTS.processInterval,
			signalCooldown:
				Number.parseInt(
					env.SCANNER_SIGNAL_COOLDOWN ||
						String(SCANNER_CORE_DEFAULTS.signalCooldown),
				) || SCANNER_CORE_DEFAULTS.signalCooldown,
			useSharedCache:
				(env.SCANNER_USE_SHARED_CACHE || "true").toLowerCase() !== "false",
			cacheTtlMs:
				Number.parseInt(env.MARKET_CACHE_TTL_MS || "120000") || 120_000,
			cacheMaxConcurrency:
				Number.parseInt(env.MARKET_CACHE_MAX_CONCURRENCY || "3") || 3,
			cacheMinFetchIntervalMs:
				Number.parseInt(env.MARKET_CACHE_MIN_FETCH_INTERVAL_MS || "300") || 300,
			fundingRateCacheTtlMs:
				Number.parseInt(env.FUNDING_RATE_CACHE_TTL_MS || "300000") || 300000,
			openInterestCacheTtlMs:
				Number.parseInt(env.OPEN_INTEREST_CACHE_TTL_MS || "300000") || 300000,
			maxScanSymbols:
				Number.parseInt(
					env.SCANNER_MAX_SCAN_SYMBOLS ||
						String(SCANNER_CORE_DEFAULTS.maxScanSymbols),
				) || SCANNER_CORE_DEFAULTS.maxScanSymbols,
			blacklistDiscoveryOnly:
				(
					env.SCANNER_BLACKLIST_DISCOVERY_ONLY ||
					String(SCANNER_CORE_DEFAULTS.blacklistDiscoveryOnly)
				).toLowerCase() !== "false",
			// 去重器回退默认值（支持环境变量覆盖）
			lowLiquidityMinGrade: (env.SCANNER_LOW_LIQUIDITY_MIN_GRADE ||
				SCANNER_CORE_DEFAULTS.lowLiquidityMinGrade) as Grade,
			dedupCooldownMs:
				Number.parseInt(
					env.SCANNER_DEDUP_COOLDOWN_MS ||
						env.SCANNER_SIGNAL_COOLDOWN ||
						"300000",
				) || 300000,
			dedupCleanupInterval:
				Number.parseInt(env.SCANNER_DEDUP_CLEANUP_INTERVAL || "60000") || 60000,
			dedupMinScoreDelta:
				Number.parseInt(env.SCANNER_DEDUP_MIN_SCORE_DELTA || "20") || 20,
			dedupGradeUpgradeBypass:
				(env.SCANNER_DEDUP_GRADE_UPGRADE_BYPASS || "false").toLowerCase() !==
				"false",
			dedupFingerprintByFilters:
				(env.SCANNER_DEDUP_FINGERPRINT_BY_FILTERS || "false").toLowerCase() !==
				"false",
			// 中文注释：聚合器回退默认值（支持环境变量覆盖）
			conflictPenalty: Number.parseFloat(env.AGG_CONFLICT_PENALTY || "0.85"),
			warningPenalty: Number.parseFloat(env.AGG_WARNING_PENALTY || "1.0"),
			penalizeEachError:
				(env.AGG_PENALIZE_EACH_ERROR || "true").toLowerCase() !== "false",
			depsPenalty: Number.parseFloat(env.AGG_DEPS_PENALTY || "0.9"),
			skipIfMissingDeps:
				(env.AGG_SKIP_IF_MISSING_DEPS || "false").toLowerCase() !== "false",
			enableIntensityPenalty:
				(env.AGG_ENABLE_INTENSITY_PENALTY || "true").toLowerCase() !== "false",
			intensityThresholdScore:
				Number.parseInt(env.AGG_INTENSITY_THRESHOLD_SCORE || "80") || 80,
			intensityThresholdWeight:
				Number.parseFloat(env.AGG_INTENSITY_THRESHOLD_WEIGHT || "1.0") || 1.0,
			errorIntensityPenalty: Number.parseFloat(
				env.AGG_ERROR_INTENSITY_PENALTY || "0.95",
			),
			warningIntensityPenalty: Number.parseFloat(
				env.AGG_WARNING_INTENSITY_PENALTY || "0.98",
			),
			enableDynamicSeverity:
				(env.AGG_ENABLE_DYNAMIC_SEVERITY || "true").toLowerCase() !== "false",
			dynamicSeverityScoreThreshold:
				Number.parseInt(env.AGG_DYNAMIC_SEVERITY_SCORE_THRESHOLD || "80") || 80,
			dynamicSeverityWeightThreshold:
				Number.parseFloat(env.AGG_DYNAMIC_SEVERITY_WEIGHT_THRESHOLD || "1.0") ||
				1.0,
			temporalWindowMs:
				Number.parseInt(env.AGG_TEMPORAL_WINDOW_MS || "60000") || 60000,
			temporalToleranceMode: (env.AGG_TEMPORAL_TOLERANCE_MODE ||
				"deescalate") as "deescalate" | "ignore" | "none",
			enableForwardEvaluation:
				(env.FORWARD_EVAL_ENABLED || "true").toLowerCase() !== "false",
			forwardHorizonMinutes:
				Number.parseInt(env.FORWARD_HORIZON_MINUTES || "30") || 30,
			forwardMinWinProbability: Number.parseFloat(
				env.FORWARD_MIN_WIN_PROBABILITY || "0.56",
			),
			forwardMinRiskReward: Number.parseFloat(
				env.FORWARD_MIN_RISK_REWARD || "1.15",
			),
			forwardMaxUncertainty: Number.parseFloat(
				env.FORWARD_MAX_UNCERTAINTY || "0.72",
			),
			forwardWaitAsBlock:
				(env.FORWARD_WAIT_AS_BLOCK || "false").toLowerCase() === "true",
			forwardRegimeThresholds: (() => {
				try {
					const parsed = JSON.parse(env.FORWARD_REGIME_THRESHOLDS || "{}");
					return parsed && typeof parsed === "object" && !Array.isArray(parsed)
						? parsed
						: {};
				} catch {
					return {};
				}
			})(),
			// 扫描自主交易（环境变量回退）
			autoEnabled:
				(env.SCANNER_AUTO_ENABLED || "false").toLowerCase() !== "false",
			autoMinGrade: (env.SCANNER_AUTO_MIN_GRADE || "A") as Grade,
			autoForwardToTrading:
				(env.SCANNER_AUTO_FORWARD_TO_TRADING || "false").toLowerCase() !==
				"false",
			autoModelName: (env.SCANNER_AUTO_MODEL_NAME ||
				env.AI_MODEL_NAME) as string,
			autoTemperature: Number.parseFloat(env.SCANNER_AUTO_TEMPERATURE || "0.2"),
			autoMaxSteps: Number.parseInt(env.SCANNER_AUTO_MAX_STEPS || "10") || 10,
			autoMaxTokens:
				Number.parseInt(env.SCANNER_AUTO_MAX_TOKENS || "1200") || 1200,
			autoMaxPositionsPerSymbol:
				Number.parseInt(env.SCANNER_AUTO_MAX_POSITIONS_PER_SYMBOL || "1") || 1,
			autoCooldownMs:
				Number.parseInt(env.SCANNER_AUTO_COOLDOWN_MS || "300000") || 300000,
			autoRateLimitPerMinute:
				Number.parseInt(env.SCANNER_AUTO_RATE_LIMIT_PER_MINUTE || "10") || 10,
			autoConfidenceThreshold: Number.parseFloat(
				env.SCANNER_AUTO_CONFIDENCE_THRESHOLD || "0.7",
			),
			autoDryRun:
				(env.SCANNER_AUTO_DRY_RUN || "true").toLowerCase() !== "false",
			// 直接信号开仓（环境变量回退）
			directOpenEnabled:
				(env.SCANNER_DIRECT_OPEN_ENABLED || "false").toLowerCase() !== "false",
			directOpenMinGrade: (env.SCANNER_DIRECT_OPEN_MIN_GRADE || "S") as Grade,
			directOpenRequireDirection:
				(env.SCANNER_DIRECT_OPEN_REQUIRE_DIRECTION || "true").toLowerCase() !==
				"false",
			directOpenUseEntryWindow:
				(env.SCANNER_DIRECT_OPEN_USE_ENTRY_WINDOW || "true").toLowerCase() !==
				"false",
			directOpenMaxLeverage:
				Number.parseInt(env.SCANNER_DIRECT_OPEN_MAX_LEVERAGE || "10") || 10,
			directOpenMaxPositionPercent:
				Number.parseFloat(
					env.SCANNER_DIRECT_OPEN_MAX_POSITION_PERCENT || "0.18",
				) || 0.18,
			directOpenCooldownMs:
				Number.parseInt(env.SCANNER_DIRECT_OPEN_COOLDOWN_MS || "600000") ||
				600000,
			directOpenRateLimitPerMinute:
				Number.parseInt(env.SCANNER_DIRECT_OPEN_RATE_LIMIT_PER_MINUTE || "6") ||
				6,
			directOpenBlockedRegimes: (() => {
				const raw = env.SCANNER_DIRECT_OPEN_BLOCKED_REGIMES;
				if (raw === undefined) return ["breakout", "fake_breakout_risk"];
				if (!raw.trim()) return [];
				try {
					const parsed = JSON.parse(raw);
					if (Array.isArray(parsed)) return parsed.map(String).filter(Boolean);
				} catch {}
				return raw.split(",").map((item) => item.trim()).filter(Boolean);
			})(),
			directOpenBlockedRegimesSource:
				env.SCANNER_DIRECT_OPEN_BLOCKED_REGIMES !== undefined
					? "env"
					: "default",
			directOpenPerformanceGuardEnabled:
				(env.SCANNER_DIRECT_OPEN_PERFORMANCE_GUARD_ENABLED || "true").toLowerCase() !==
				"false",
			directOpenPerformanceMinSamples:
				Number.parseInt(env.SCANNER_DIRECT_OPEN_PERFORMANCE_MIN_SAMPLES || "10") ||
				10,
			directOpenPerformanceWindowSize:
				Number.parseInt(env.SCANNER_DIRECT_OPEN_PERFORMANCE_WINDOW_SIZE || "20") ||
				20,
			directOpenPerformanceMaxConsecutiveLosses:
				Number.parseInt(
					env.SCANNER_DIRECT_OPEN_PERFORMANCE_MAX_CONSECUTIVE_LOSSES || "3",
				) || 3,
			directOpenPerformanceMinProfitFactor:
				Number.parseFloat(
					env.SCANNER_DIRECT_OPEN_PERFORMANCE_MIN_PROFIT_FACTOR || "0.7",
				) || 0.7,
			// 分层扫描（环境变量回退）- 默认启用
			directOpenRankingEnabled:
				(env.SCANNER_DIRECT_OPEN_RANKING_ENABLED || "true").toLowerCase() !==
				"false",
			directOpenRankingWindowMs:
				Number.parseInt(env.SCANNER_DIRECT_OPEN_RANKING_WINDOW_MS || "15000") ||
				15000,
			directOpenTopN:
				Number.parseInt(env.SCANNER_DIRECT_OPEN_TOP_N || "2") || 2,
			directOpenMaxPerDirection: Math.max(
				0,
				Number.parseInt(env.SCANNER_DIRECT_OPEN_MAX_PER_DIRECTION || "1") || 0,
			),
			directOpenMaxPerCluster: Math.max(
				0,
				Number.parseInt(env.SCANNER_DIRECT_OPEN_MAX_PER_CLUSTER || "1") || 0,
			),
			shortCycleFrequencyEnabled:
				(env.SCANNER_SHORT_CYCLE_FREQUENCY_ENABLED || "true").toLowerCase() !==
				"false",
			shortCycleLlmFallbackEnabled:
				(
					env.SCANNER_SHORT_CYCLE_LLM_FALLBACK_ENABLED || "true"
				).toLowerCase() !== "false",
			shortCycleFrequencyMode:
				(env.SCANNER_SHORT_CYCLE_FREQUENCY_MODE || "balanced").toLowerCase() === "conservative"
					? "conservative"
					: (env.SCANNER_SHORT_CYCLE_FREQUENCY_MODE || "balanced").toLowerCase() === "aggressive"
						? "aggressive"
						: "balanced",
			scalpDirectOpenCooldownMs:
				Number.parseInt(env.SCANNER_SHORT_CYCLE_SCALP_COOLDOWN_MS || "180000") ||
				180000,
			shortTermDirectOpenCooldownMs:
				Number.parseInt(env.SCANNER_SHORT_CYCLE_SHORT_TERM_COOLDOWN_MS || "600000") ||
				600000,
			shortCycleRateLimitPerMinute:
				Number.parseInt(env.SCANNER_SHORT_CYCLE_RATE_LIMIT_PER_MINUTE || "4") ||
				4,
			shortCycleLossWindowMinutes:
				Number.parseInt(env.SCANNER_SHORT_CYCLE_LOSS_WINDOW_MINUTES || "90") ||
				90,
			shortCycleMaxRecentLosses:
				Number.parseInt(env.SCANNER_SHORT_CYCLE_MAX_RECENT_LOSSES || "3") ||
				3,
			shortCycleLossPauseMinutes:
				Number.parseInt(env.SCANNER_SHORT_CYCLE_LOSS_PAUSE_MINUTES || "30") ||
				30,
			scalpQuantEnabled:
				(
					env.SCANNER_SCALP_QUANT_ENABLED ||
					String(SCANNER_CORE_DEFAULTS.scalpQuantEnabled)
				).toLowerCase() !== "false",
			scalpQuantExecutionMode: normalizeScalpQuantExecutionMode(
				env.SCANNER_SCALP_QUANT_EXECUTION_MODE ??
					SCANNER_CORE_DEFAULTS.scalpQuantExecutionMode,
			),
			scalpQuantMinScore:
				Number.parseInt(
					env.SCANNER_SCALP_QUANT_MIN_SCORE ||
						String(SCANNER_CORE_DEFAULTS.scalpQuantMinScore),
				) || SCANNER_CORE_DEFAULTS.scalpQuantMinScore,
			scalpQuantCooldownMs:
				Number.parseInt(
					env.SCANNER_SCALP_QUANT_COOLDOWN_MS ||
						String(SCANNER_CORE_DEFAULTS.scalpQuantCooldownMs),
				) || SCANNER_CORE_DEFAULTS.scalpQuantCooldownMs,
			scalpQuantMaxPerMinute:
				Number.parseInt(
					env.SCANNER_SCALP_QUANT_MAX_PER_MINUTE ||
						String(SCANNER_CORE_DEFAULTS.scalpQuantMaxPerMinute),
				) || SCANNER_CORE_DEFAULTS.scalpQuantMaxPerMinute,
			scalpQuantTopN:
				Number.parseInt(
					env.SCANNER_SCALP_QUANT_TOP_N ||
						String(SCANNER_CORE_DEFAULTS.scalpQuantTopN),
				) || SCANNER_CORE_DEFAULTS.scalpQuantTopN,
			scalpQuantRankingWindowMs:
				Number.parseInt(
					env.SCANNER_SCALP_QUANT_RANKING_WINDOW_MS ||
						String(SCANNER_CORE_DEFAULTS.scalpQuantRankingWindowMs),
				) || SCANNER_CORE_DEFAULTS.scalpQuantRankingWindowMs,
			scalpQuantLlmFallbackEnabled:
				(env.SCANNER_SCALP_QUANT_LLM_FALLBACK_ENABLED || "false").toLowerCase() !==
				"false",
			scalpPaperValidationEnabled: (env.SCANNER_SCALP_PAPER_VALIDATION_ENABLED || "true").trim().toLowerCase() !== "false",
			scalpTestnetValidationEnabled: (env.SCANNER_SCALP_TESTNET_VALIDATION_ENABLED || "false").toLowerCase() === "true",
			scalpQuantAggressiveDirectEnabled:
				(
					env.SCANNER_SCALP_QUANT_AGGRESSIVE_DIRECT_ENABLED ||
					String(SCANNER_CORE_DEFAULTS.scalpQuantAggressiveDirectEnabled)
				).toLowerCase() === "true",
			scalpQuantShortBackoffMs: Math.max(
				1_000,
				Number.isFinite(Number(env.SCANNER_SCALP_QUANT_SHORT_BACKOFF_MS))
					? Math.floor(Number(env.SCANNER_SCALP_QUANT_SHORT_BACKOFF_MS))
					: SCANNER_CORE_DEFAULTS.scalpQuantShortBackoffMs,
			),
			scalpBootstrapMaxOpenedTrades: Math.min(
				100,
				Math.max(
					1,
					Number.isFinite(Number(env.SCANNER_SCALP_BOOTSTRAP_MAX_OPENED_TRADES))
						? Math.floor(Number(env.SCANNER_SCALP_BOOTSTRAP_MAX_OPENED_TRADES))
						: SCANNER_CORE_DEFAULTS.scalpBootstrapMaxOpenedTrades,
				),
			),
			scalpMinEdgeBps:
				Number.parseFloat(
					env.SCANNER_SCALP_MIN_EDGE_BPS ||
						String(SCANNER_CORE_DEFAULTS.scalpMinEdgeBps),
				) || SCANNER_CORE_DEFAULTS.scalpMinEdgeBps,
			scalpMaxSpreadBps:
				Number.parseFloat(
					env.SCANNER_SCALP_MAX_SPREAD_BPS ||
						String(SCANNER_CORE_DEFAULTS.scalpMaxSpreadBps),
				) || SCANNER_CORE_DEFAULTS.scalpMaxSpreadBps,
			scalpMinDepth10BpsUsdt:
				Number.parseInt(
					env.SCANNER_SCALP_MIN_DEPTH_10BPS_USDT ||
						String(SCANNER_CORE_DEFAULTS.scalpMinDepth10BpsUsdt),
				) || SCANNER_CORE_DEFAULTS.scalpMinDepth10BpsUsdt,
			scalpFundingBlackoutMinutes:
				Number.isFinite(Number(env.SCANNER_SCALP_FUNDING_BLACKOUT_MINUTES))
					? Number.parseInt(env.SCANNER_SCALP_FUNDING_BLACKOUT_MINUTES || "0")
					: SCANNER_CORE_DEFAULTS.scalpFundingBlackoutMinutes,
			scalpMaxPayingFundingRate:
				Number.parseFloat(
					env.SCANNER_SCALP_MAX_PAYING_FUNDING_RATE ||
						String(SCANNER_CORE_DEFAULTS.scalpMaxPayingFundingRate),
				) || SCANNER_CORE_DEFAULTS.scalpMaxPayingFundingRate,
			scalpStrategyFamilies:
				env.SCANNER_SCALP_STRATEGY_FAMILIES ??
				SCANNER_CORE_DEFAULTS.scalpStrategyFamilies,
			scalpRiskMaxLeverage:
				Number.parseInt(env.SCANNER_SCALP_RISK_MAX_LEVERAGE || "3") || 3,
			scalpRiskMaxPositionPercent:
				Number.parseFloat(
					env.SCANNER_SCALP_RISK_MAX_POSITION_PERCENT || "0.04",
				) || 0.04,
			scalpRiskStopLossPct:
				Number.parseFloat(env.SCANNER_SCALP_RISK_STOP_LOSS_PCT || "0.006") ||
				0.006,
			scalpRiskTakeProfitPct:
				Number.parseFloat(env.SCANNER_SCALP_RISK_TAKE_PROFIT_PCT || "0.009") ||
				0.009,
			scalpRiskMaxConsecutiveLosses:
				Number.parseInt(
					env.SCANNER_SCALP_RISK_MAX_CONSECUTIVE_LOSSES || "2",
				) || 2,
			scalpRiskLossPauseMinutes:
				Number.parseInt(env.SCANNER_SCALP_RISK_LOSS_PAUSE_MINUTES || "45") ||
				45,
			scalpRiskMaxDailyLossUsdt:
				Number.parseFloat(env.SCANNER_SCALP_RISK_MAX_DAILY_LOSS_USDT || "20") ||
				20,
			scalpOptimizationReviewEnabled:
				(env.SCANNER_SCALP_OPTIMIZATION_REVIEW_ENABLED || "false").toLowerCase() ===
				"true",
			scalpOptimizationIntervalMinutes:
				Number.parseInt(env.SCANNER_SCALP_OPTIMIZATION_INTERVAL_MINUTES || "240") ||
				240,
			scalpOptimizationWindowMinutes:
				Number.parseInt(env.SCANNER_SCALP_OPTIMIZATION_WINDOW_MINUTES || "240") ||
				240,
			scalpOptimizationReviewLimit:
				Number.parseInt(env.SCANNER_SCALP_OPTIMIZATION_REVIEW_LIMIT || "120") ||
				120,
			scalpOptimizationUseLlm:
				(env.SCANNER_SCALP_OPTIMIZATION_USE_LLM || "true").toLowerCase() !==
				"false",
			scalpAutoDirectEnabled:
				(env.SCANNER_SCALP_AUTO_DIRECT_ENABLED || "false").toLowerCase() ===
				"true",
			scalpAutoDirectAllowMainnet:
				(env.SCANNER_SCALP_AUTO_DIRECT_ALLOW_MAINNET || "false").toLowerCase() ===
				"true",
			scalpAutoDirectMinClosedTrades:
				Number.isFinite(envScalpAutoDirectMinClosedTrades)
					? envScalpAutoDirectMinClosedTrades
					: 50,
			scalpAutoDirectMinWinRate:
				Number.parseFloat(env.SCANNER_SCALP_AUTO_DIRECT_MIN_WIN_RATE || "0.52") ||
				0.52,
			scalpAutoDirectMinNetPnlUsdt:
				Number.parseFloat(
					env.SCANNER_SCALP_AUTO_DIRECT_MIN_NET_PNL_USDT || "0",
				) || 0,
			scalpAutoReviewOnUnfavorable:
				(env.SCANNER_SCALP_AUTO_REVIEW_ON_UNFAVORABLE || "true").toLowerCase() !==
				"false",
			scalpAutoApplyLlmGuardUpdates:
				(env.SCANNER_SCALP_AUTO_APPLY_LLM_GUARD_UPDATES || "true").toLowerCase() !==
				"false",
			tieredScanEnabled:
				(
					env.SCANNER_TIERED_SCAN_ENABLED ||
					String(SCANNER_CORE_DEFAULTS.tieredScanEnabled)
				).toLowerCase() !== "false",
			tieredCoarseInterval:
				Number.parseInt(
					env.SCANNER_TIERED_COARSE_INTERVAL ||
						String(SCANNER_CORE_DEFAULTS.tieredCoarseInterval),
				) || SCANNER_CORE_DEFAULTS.tieredCoarseInterval,
			tieredFineInterval:
				Number.parseInt(
					env.SCANNER_TIERED_FINE_INTERVAL ||
						String(SCANNER_CORE_DEFAULTS.tieredFineInterval),
				) || SCANNER_CORE_DEFAULTS.tieredFineInterval,
			tieredPoolSize:
				Number.parseInt(
					env.SCANNER_TIERED_POOL_SIZE ||
						String(SCANNER_CORE_DEFAULTS.tieredPoolSize),
				) || SCANNER_CORE_DEFAULTS.tieredPoolSize,
			tieredMinVolume:
				Number.parseInt(
					env.SCANNER_TIERED_MIN_VOLUME ||
						String(SCANNER_CORE_DEFAULTS.tieredMinVolume),
				) || SCANNER_CORE_DEFAULTS.tieredMinVolume,
			tieredMaxSpreadPct:
				Number.parseFloat(
					env.SCANNER_TIERED_MAX_SPREAD_PCT ||
						String(SCANNER_CORE_DEFAULTS.tieredMaxSpreadPct),
				) || SCANNER_CORE_DEFAULTS.tieredMaxSpreadPct,
			reflectionGateEnabled:
				(env.SCANNER_REFLECTION_GATE_ENABLED || "true").toLowerCase() !==
				"false",
			reflectionMinAccuracy:
				Number.parseFloat(env.SCANNER_REFLECTION_MIN_ACCURACY || "0.38") ||
				0.38,
			reflectionMinSamples:
				Number.parseInt(env.SCANNER_REFLECTION_MIN_SAMPLES || "8") || 8,
			reflectionAction: (env.SCANNER_REFLECTION_ACTION || "degrade") as
				| "degrade"
				| "block",
		};
	}
}

/**
 * 保存持久化配置
 * 中文注释：只写入传入的键（部分更新），不影响未指定的键
 */
export function scannerConfigStatements(updates: Partial<ScannerRuntimeConfig>, now = new Date().toISOString()) {
	if (!updates || Object.keys(updates).length === 0) return [];
	validateDiscoveryConfig(updates);
	const entries: Array<{ key: string; value: string }> = [];
	for (const [key, field] of Object.entries(DISCOVERY_FIELDS)) {
		const value = updates[key as keyof DiscoveryConfig];
		if (value !== undefined) entries.push({ key: `runtime:${field.env}`, value: String(value) });
	}
	if (updates.minSignalGrade !== undefined)
		entries.push({
			key: KEYS.MIN_GRADE,
			value: String(updates.minSignalGrade),
		});
	if (updates.bridgeMinGrade !== undefined)
		entries.push({
			key: KEYS.BRIDGE_MIN_GRADE,
			value: String(updates.bridgeMinGrade),
		});
	if (updates.llmTriggerMinGrade !== undefined)
		entries.push({
			key: KEYS.LLM_TRIGGER_MIN_GRADE,
			value: String(updates.llmTriggerMinGrade),
		});
	if (updates.llmTriggerMaxPerMinute !== undefined)
		entries.push({
			key: KEYS.LLM_TRIGGER_MAX_PER_MINUTE,
			value: String(updates.llmTriggerMaxPerMinute),
		});
	if (updates.positionCycleLlmMinGrade !== undefined)
		entries.push({
			key: KEYS.POSITION_CYCLE_LLM_MIN_GRADE,
			value: String(updates.positionCycleLlmMinGrade),
		});
	if (updates.positionCycleLlmMinScore !== undefined)
		entries.push({
			key: KEYS.POSITION_CYCLE_LLM_MIN_SCORE,
			value: String(updates.positionCycleLlmMinScore),
		});
	if (updates.positionCycleLlmMaxPerHour !== undefined)
		entries.push({
			key: KEYS.POSITION_CYCLE_LLM_MAX_PER_HOUR,
			value: String(updates.positionCycleLlmMaxPerHour),
		});
	if (updates.llmReviewHighValueOnly !== undefined)
		entries.push({
			key: KEYS.LLM_REVIEW_HIGH_VALUE_ONLY,
			value: String(updates.llmReviewHighValueOnly),
		});
	if (updates.llmReviewMinForwardWinProbability !== undefined)
		entries.push({
			key: KEYS.LLM_REVIEW_MIN_FORWARD_WIN_PROBABILITY,
			value: String(updates.llmReviewMinForwardWinProbability),
		});
	if (updates.llmReviewMinRiskReward !== undefined)
		entries.push({
			key: KEYS.LLM_REVIEW_MIN_RISK_REWARD,
			value: String(updates.llmReviewMinRiskReward),
		});
	if (updates.llmReviewMaxUncertainty !== undefined)
		entries.push({
			key: KEYS.LLM_REVIEW_MAX_UNCERTAINTY,
			value: String(updates.llmReviewMaxUncertainty),
		});
	if (updates.llmReviewRequireForwardPass !== undefined)
		entries.push({
			key: KEYS.LLM_REVIEW_REQUIRE_FORWARD_PASS,
			value: String(updates.llmReviewRequireForwardPass),
		});
	if (updates.llmOpportunityReviewEnabled !== undefined)
		entries.push({
			key: KEYS.LLM_OPPORTUNITY_REVIEW_ENABLED,
			value: String(updates.llmOpportunityReviewEnabled),
		});
	if (updates.llmOpportunityReviewScoreMin !== undefined)
		entries.push({
			key: KEYS.LLM_OPPORTUNITY_REVIEW_SCORE_MIN,
			value: String(updates.llmOpportunityReviewScoreMin),
		});
	if (updates.restEnabled !== undefined)
		entries.push({
			key: KEYS.REST_ENABLED,
			value: String(updates.restEnabled),
		});
	if (updates.wsEnabled !== undefined)
		entries.push({ key: KEYS.WS_ENABLED, value: String(updates.wsEnabled) });
	if (updates.restInterval !== undefined)
		entries.push({
			key: KEYS.REST_INTERVAL,
			value: String(updates.restInterval),
		});
	if (updates.processInterval !== undefined)
		entries.push({
			key: KEYS.PROCESS_INTERVAL,
			value: String(updates.processInterval),
		});
	if (updates.signalCooldown !== undefined)
		entries.push({
			key: KEYS.SIGNAL_COOLDOWN,
			value: String(updates.signalCooldown),
		});
	if (updates.useSharedCache !== undefined)
		entries.push({
			key: KEYS.USE_SHARED_CACHE,
			value: String(updates.useSharedCache),
		});
	if (updates.cacheTtlMs !== undefined)
		entries.push({ key: KEYS.CACHE_TTL_MS, value: String(updates.cacheTtlMs) });
	if (updates.cacheMaxConcurrency !== undefined)
		entries.push({
			key: KEYS.CACHE_MAX_CONCURRENCY,
			value: String(updates.cacheMaxConcurrency),
		});
	if (updates.cacheMinFetchIntervalMs !== undefined)
		entries.push({
			key: KEYS.CACHE_MIN_FETCH_INTERVAL_MS,
			value: String(updates.cacheMinFetchIntervalMs),
		});
	if (updates.fundingRateCacheTtlMs !== undefined)
		entries.push({
			key: KEYS.FUNDING_RATE_TTL_MS,
			value: String(updates.fundingRateCacheTtlMs),
		});
	if (updates.openInterestCacheTtlMs !== undefined)
		entries.push({
			key: KEYS.OPEN_INTEREST_TTL_MS,
			value: String(updates.openInterestCacheTtlMs),
		});
	if (updates.maxScanSymbols !== undefined)
		entries.push({
			key: KEYS.MAX_SCAN_SYMBOLS,
			value: String(updates.maxScanSymbols),
		});
	if (updates.blacklistDiscoveryOnly !== undefined)
		entries.push({
			key: KEYS.BLACKLIST_DISCOVERY_ONLY,
			value: String(updates.blacklistDiscoveryOnly),
		});
	if (updates.lowLiquidityMinGrade !== undefined)
		entries.push({
			key: KEYS.LOW_LIQUIDITY_MIN_GRADE,
			value: String(updates.lowLiquidityMinGrade),
		});
	// 去重器配置项
	if (updates.dedupCooldownByGrade !== undefined) {
		const value = JSON.stringify(updates.dedupCooldownByGrade);
		if (!gradeCooldowns(value)) throw Error("Invalid grade cooldown");
		entries.push({ key: KEYS.DEDUP_GRADE_MS, value });
	}
	if (updates.dedupCooldownMs !== undefined)
		entries.push({
			key: KEYS.DEDUP_COOLDOWN_MS,
			value: String(updates.dedupCooldownMs),
		});
	if (updates.dedupCleanupInterval !== undefined)
		entries.push({
			key: KEYS.DEDUP_CLEANUP_INTERVAL,
			value: String(updates.dedupCleanupInterval),
		});
	if (updates.dedupMinScoreDelta !== undefined)
		entries.push({
			key: KEYS.DEDUP_MIN_SCORE_DELTA,
			value: String(updates.dedupMinScoreDelta),
		});
	if (updates.dedupGradeUpgradeBypass !== undefined)
		entries.push({
			key: KEYS.DEDUP_GRADE_UPGRADE_BYPASS,
			value: String(updates.dedupGradeUpgradeBypass),
		});
	if (updates.dedupFingerprintByFilters !== undefined)
		entries.push({
			key: KEYS.DEDUP_FINGERPRINT_BY_FILTERS,
			value: String(updates.dedupFingerprintByFilters),
		});
	// 中文注释：聚合器配置项
	if (updates.conflictPenalty !== undefined)
		entries.push({
			key: KEYS.AGG_CONFLICT_PENALTY,
			value: String(updates.conflictPenalty),
		});
	if (updates.warningPenalty !== undefined)
		entries.push({
			key: KEYS.AGG_WARNING_PENALTY,
			value: String(updates.warningPenalty),
		});
	if (updates.penalizeEachError !== undefined)
		entries.push({
			key: KEYS.AGG_PENALIZE_EACH_ERROR,
			value: String(updates.penalizeEachError),
		});
	if (updates.depsPenalty !== undefined)
		entries.push({
			key: KEYS.AGG_DEPS_PENALTY,
			value: String(updates.depsPenalty),
		});
	if (updates.skipIfMissingDeps !== undefined)
		entries.push({
			key: KEYS.AGG_SKIP_IF_MISSING_DEPS,
			value: String(updates.skipIfMissingDeps),
		});
	if (updates.enableIntensityPenalty !== undefined)
		entries.push({
			key: KEYS.AGG_ENABLE_INTENSITY_PENALTY,
			value: String(updates.enableIntensityPenalty),
		});
	if (updates.intensityThresholdScore !== undefined)
		entries.push({
			key: KEYS.AGG_INTENSITY_THRESHOLD_SCORE,
			value: String(updates.intensityThresholdScore),
		});
	if (updates.intensityThresholdWeight !== undefined)
		entries.push({
			key: KEYS.AGG_INTENSITY_THRESHOLD_WEIGHT,
			value: String(updates.intensityThresholdWeight),
		});
	if (updates.errorIntensityPenalty !== undefined)
		entries.push({
			key: KEYS.AGG_ERROR_INTENSITY_PENALTY,
			value: String(updates.errorIntensityPenalty),
		});
	if (updates.warningIntensityPenalty !== undefined)
		entries.push({
			key: KEYS.AGG_WARNING_INTENSITY_PENALTY,
			value: String(updates.warningIntensityPenalty),
		});
	if (updates.enableDynamicSeverity !== undefined)
		entries.push({
			key: KEYS.AGG_ENABLE_DYNAMIC_SEVERITY,
			value: String(updates.enableDynamicSeverity),
		});
	if (updates.dynamicSeverityScoreThreshold !== undefined)
		entries.push({
			key: KEYS.AGG_DYNAMIC_SEVERITY_SCORE_THRESHOLD,
			value: String(updates.dynamicSeverityScoreThreshold),
		});
	if (updates.dynamicSeverityWeightThreshold !== undefined)
		entries.push({
			key: KEYS.AGG_DYNAMIC_SEVERITY_WEIGHT_THRESHOLD,
			value: String(updates.dynamicSeverityWeightThreshold),
		});
	if (updates.temporalWindowMs !== undefined)
		entries.push({
			key: KEYS.AGG_TEMPORAL_WINDOW_MS,
			value: String(updates.temporalWindowMs),
		});
	if (updates.temporalToleranceMode !== undefined)
		entries.push({
			key: KEYS.AGG_TEMPORAL_TOLERANCE_MODE,
			value: String(updates.temporalToleranceMode),
		});
	// 前瞻评估配置项
	if (updates.enableForwardEvaluation !== undefined)
		entries.push({
			key: KEYS.FORWARD_EVAL_ENABLED,
			value: String(updates.enableForwardEvaluation),
		});
	if (updates.forwardHorizonMinutes !== undefined)
		entries.push({
			key: KEYS.FORWARD_HORIZON_MINUTES,
			value: String(updates.forwardHorizonMinutes),
		});
	if (updates.forwardMinWinProbability !== undefined)
		entries.push({
			key: KEYS.FORWARD_MIN_WIN_PROBABILITY,
			value: String(updates.forwardMinWinProbability),
		});
	if (updates.forwardMinRiskReward !== undefined)
		entries.push({
			key: KEYS.FORWARD_MIN_RISK_REWARD,
			value: String(updates.forwardMinRiskReward),
		});
	if (updates.forwardMaxUncertainty !== undefined)
		entries.push({
			key: KEYS.FORWARD_MAX_UNCERTAINTY,
			value: String(updates.forwardMaxUncertainty),
		});
	if (updates.forwardWaitAsBlock !== undefined)
		entries.push({
			key: KEYS.FORWARD_WAIT_AS_BLOCK,
			value: String(updates.forwardWaitAsBlock),
		});
	if (updates.forwardRegimeThresholds !== undefined)
		entries.push({
			key: KEYS.FORWARD_REGIME_THRESHOLDS,
			value: JSON.stringify(updates.forwardRegimeThresholds),
		});
	// 扫描自主交易配置项
	if (updates.autoEnabled !== undefined)
		entries.push({
			key: KEYS.AUTO_ENABLED,
			value: String(updates.autoEnabled),
		});
	if (updates.autoMinGrade !== undefined)
		entries.push({
			key: KEYS.AUTO_MIN_GRADE,
			value: String(updates.autoMinGrade),
		});
	if (updates.autoForwardToTrading !== undefined)
		entries.push({
			key: KEYS.AUTO_FORWARD_TO_TRADING,
			value: String(updates.autoForwardToTrading),
		});
	if (updates.autoModelName !== undefined)
		entries.push({
			key: KEYS.AUTO_MODEL_NAME,
			value: String(updates.autoModelName),
		});
	if (updates.autoTemperature !== undefined)
		entries.push({
			key: KEYS.AUTO_TEMPERATURE,
			value: String(updates.autoTemperature),
		});
	if (updates.autoMaxSteps !== undefined)
		entries.push({
			key: KEYS.AUTO_MAX_STEPS,
			value: String(updates.autoMaxSteps),
		});
	if (updates.autoMaxTokens !== undefined)
		entries.push({
			key: KEYS.AUTO_MAX_TOKENS,
			value: String(updates.autoMaxTokens),
		});
	if (updates.autoMaxPositionsPerSymbol !== undefined)
		entries.push({
			key: KEYS.AUTO_MAX_POSITIONS_PER_SYMBOL,
			value: String(updates.autoMaxPositionsPerSymbol),
		});
	if (updates.autoCooldownMs !== undefined)
		entries.push({
			key: KEYS.AUTO_COOLDOWN_MS,
			value: String(updates.autoCooldownMs),
		});
	if (updates.autoRateLimitPerMinute !== undefined)
		entries.push({
			key: KEYS.AUTO_RATE_LIMIT_PER_MINUTE,
			value: String(updates.autoRateLimitPerMinute),
		});
	if (updates.autoConfidenceThreshold !== undefined)
		entries.push({
			key: KEYS.AUTO_CONFIDENCE_THRESHOLD,
			value: String(updates.autoConfidenceThreshold),
		});
	if (updates.autoDryRun !== undefined)
		entries.push({ key: KEYS.AUTO_DRY_RUN, value: String(updates.autoDryRun) });
	// 中文注释：直接信号开仓配置项（绕过LLM）
	if (updates.directOpenEnabled !== undefined)
		entries.push({
			key: KEYS.DIRECT_OPEN_ENABLED,
			value: String(updates.directOpenEnabled),
		});
	if (updates.directOpenMinGrade !== undefined)
		entries.push({
			key: KEYS.DIRECT_OPEN_MIN_GRADE,
			value: String(updates.directOpenMinGrade),
		});
	if (updates.directOpenRequireDirection !== undefined)
		entries.push({
			key: KEYS.DIRECT_OPEN_REQUIRE_DIRECTION,
			value: String(updates.directOpenRequireDirection),
		});
	if (updates.directOpenUseEntryWindow !== undefined)
		entries.push({
			key: KEYS.DIRECT_OPEN_USE_ENTRY_WINDOW,
			value: String(updates.directOpenUseEntryWindow),
		});
	if (updates.directOpenMaxLeverage !== undefined)
		entries.push({
			key: KEYS.DIRECT_OPEN_MAX_LEVERAGE,
			value: String(updates.directOpenMaxLeverage),
		});
	if (updates.directOpenMaxPositionPercent !== undefined)
		entries.push({
			key: KEYS.DIRECT_OPEN_MAX_POSITION_PERCENT,
			value: String(updates.directOpenMaxPositionPercent),
		});
	if (updates.directOpenCooldownMs !== undefined)
		entries.push({
			key: KEYS.DIRECT_OPEN_COOLDOWN_MS,
			value: String(updates.directOpenCooldownMs),
		});
	if (updates.directOpenRateLimitPerMinute !== undefined)
		entries.push({
			key: KEYS.DIRECT_OPEN_RATE_LIMIT_PER_MINUTE,
			value: String(updates.directOpenRateLimitPerMinute),
		});
	if (updates.directOpenBlockedRegimes !== undefined)
		entries.push({
			key: KEYS.DIRECT_OPEN_BLOCKED_REGIMES,
			value: JSON.stringify(updates.directOpenBlockedRegimes),
		});
	if (updates.directOpenPerformanceGuardEnabled !== undefined)
		entries.push({
			key: KEYS.DIRECT_OPEN_PERFORMANCE_GUARD_ENABLED,
			value: String(updates.directOpenPerformanceGuardEnabled),
		});
	if (updates.directOpenPerformanceMinSamples !== undefined)
		entries.push({
			key: KEYS.DIRECT_OPEN_PERFORMANCE_MIN_SAMPLES,
			value: String(updates.directOpenPerformanceMinSamples),
		});
	if (updates.directOpenPerformanceWindowSize !== undefined)
		entries.push({
			key: KEYS.DIRECT_OPEN_PERFORMANCE_WINDOW_SIZE,
			value: String(updates.directOpenPerformanceWindowSize),
		});
	if (updates.directOpenPerformanceMaxConsecutiveLosses !== undefined)
		entries.push({
			key: KEYS.DIRECT_OPEN_PERFORMANCE_MAX_CONSECUTIVE_LOSSES,
			value: String(updates.directOpenPerformanceMaxConsecutiveLosses),
		});
	if (updates.directOpenPerformanceMinProfitFactor !== undefined)
		entries.push({
			key: KEYS.DIRECT_OPEN_PERFORMANCE_MIN_PROFIT_FACTOR,
			value: String(updates.directOpenPerformanceMinProfitFactor),
		});
	// 分层扫描配置项
	if (updates.tieredScanEnabled !== undefined)
		entries.push({
			key: KEYS.TIERED_SCAN_ENABLED,
			value: String(updates.tieredScanEnabled),
		});
	if (updates.directOpenRankingEnabled !== undefined)
		entries.push({
			key: KEYS.DIRECT_OPEN_RANKING_ENABLED,
			value: String(updates.directOpenRankingEnabled),
		});
	if (updates.directOpenRankingWindowMs !== undefined)
		entries.push({
			key: KEYS.DIRECT_OPEN_RANKING_WINDOW_MS,
			value: String(updates.directOpenRankingWindowMs),
		});
	if (updates.directOpenTopN !== undefined)
		entries.push({
			key: KEYS.DIRECT_OPEN_TOP_N,
			value: String(updates.directOpenTopN),
		});
	if (updates.directOpenMaxPerDirection !== undefined)
		entries.push({
			key: KEYS.DIRECT_OPEN_MAX_PER_DIRECTION,
			value: String(updates.directOpenMaxPerDirection),
		});
	if (updates.directOpenMaxPerCluster !== undefined)
		entries.push({
			key: KEYS.DIRECT_OPEN_MAX_PER_CLUSTER,
			value: String(updates.directOpenMaxPerCluster),
		});
	if (updates.shortCycleFrequencyEnabled !== undefined)
		entries.push({
			key: KEYS.SHORT_CYCLE_FREQUENCY_ENABLED,
			value: String(updates.shortCycleFrequencyEnabled),
		});
	if (updates.shortCycleLlmFallbackEnabled !== undefined)
		entries.push({
			key: KEYS.SHORT_CYCLE_LLM_FALLBACK_ENABLED,
			value: String(updates.shortCycleLlmFallbackEnabled),
		});
	if (updates.shortCycleFrequencyMode !== undefined)
		entries.push({
			key: KEYS.SHORT_CYCLE_FREQUENCY_MODE,
			value: String(updates.shortCycleFrequencyMode),
		});
	if (updates.scalpDirectOpenCooldownMs !== undefined)
		entries.push({
			key: KEYS.SHORT_CYCLE_SCALP_COOLDOWN_MS,
			value: String(updates.scalpDirectOpenCooldownMs),
		});
	if (updates.shortTermDirectOpenCooldownMs !== undefined)
		entries.push({
			key: KEYS.SHORT_CYCLE_SHORT_TERM_COOLDOWN_MS,
			value: String(updates.shortTermDirectOpenCooldownMs),
		});
	if (updates.shortCycleRateLimitPerMinute !== undefined)
		entries.push({
			key: KEYS.SHORT_CYCLE_RATE_LIMIT_PER_MINUTE,
			value: String(updates.shortCycleRateLimitPerMinute),
		});
	if (updates.shortCycleLossWindowMinutes !== undefined)
		entries.push({
			key: KEYS.SHORT_CYCLE_LOSS_WINDOW_MINUTES,
			value: String(updates.shortCycleLossWindowMinutes),
		});
	if (updates.shortCycleMaxRecentLosses !== undefined)
		entries.push({
			key: KEYS.SHORT_CYCLE_MAX_RECENT_LOSSES,
			value: String(updates.shortCycleMaxRecentLosses),
		});
	if (updates.shortCycleLossPauseMinutes !== undefined)
		entries.push({
			key: KEYS.SHORT_CYCLE_LOSS_PAUSE_MINUTES,
			value: String(updates.shortCycleLossPauseMinutes),
		});
	if (updates.scalpQuantEnabled !== undefined)
		entries.push({
			key: KEYS.SCALP_QUANT_ENABLED,
			value: String(updates.scalpQuantEnabled),
		});
	if (updates.scalpQuantExecutionMode !== undefined)
		entries.push({
			key: KEYS.SCALP_QUANT_EXECUTION_MODE,
			value: normalizeScalpQuantExecutionMode(updates.scalpQuantExecutionMode),
		});
	if (updates.scalpQuantMinScore !== undefined)
		entries.push({
			key: KEYS.SCALP_QUANT_MIN_SCORE,
			value: String(updates.scalpQuantMinScore),
		});
	if (updates.scalpQuantCooldownMs !== undefined)
		entries.push({
			key: KEYS.SCALP_QUANT_COOLDOWN_MS,
			value: String(updates.scalpQuantCooldownMs),
		});
	if (updates.scalpQuantMaxPerMinute !== undefined)
		entries.push({
			key: KEYS.SCALP_QUANT_MAX_PER_MINUTE,
			value: String(updates.scalpQuantMaxPerMinute),
		});
	if (updates.scalpQuantTopN !== undefined)
		entries.push({
			key: KEYS.SCALP_QUANT_TOP_N,
			value: String(updates.scalpQuantTopN),
		});
	if (updates.scalpQuantRankingWindowMs !== undefined)
		entries.push({
			key: KEYS.SCALP_QUANT_RANKING_WINDOW_MS,
			value: String(updates.scalpQuantRankingWindowMs),
		});
	if (updates.scalpQuantLlmFallbackEnabled !== undefined)
		entries.push({
			key: KEYS.SCALP_QUANT_LLM_FALLBACK_ENABLED,
			value: String(updates.scalpQuantLlmFallbackEnabled),
		});
	if (updates.scalpPaperValidationEnabled !== undefined)
		entries.push({ key: KEYS.SCALP_PAPER_VALIDATION_ENABLED, value: String(updates.scalpPaperValidationEnabled) });
	if (updates.scalpTestnetValidationEnabled !== undefined)
		entries.push({ key: KEYS.SCALP_TESTNET_VALIDATION_ENABLED, value: String(updates.scalpTestnetValidationEnabled) });
	if (updates.scalpQuantAggressiveDirectEnabled !== undefined)
		entries.push({
			key: KEYS.SCALP_QUANT_AGGRESSIVE_DIRECT_ENABLED,
			value: String(updates.scalpQuantAggressiveDirectEnabled),
		});
	if (updates.scalpQuantShortBackoffMs !== undefined) {
		const value = Number(updates.scalpQuantShortBackoffMs);
		entries.push({
			key: KEYS.SCALP_QUANT_SHORT_BACKOFF_MS,
			value: String(
				Number.isFinite(value) ? Math.max(1_000, Math.floor(value)) : 20_000,
			),
		});
	}
	if (updates.scalpBootstrapMaxOpenedTrades !== undefined) {
		const value = Number(updates.scalpBootstrapMaxOpenedTrades);
		entries.push({
			key: KEYS.SCALP_BOOTSTRAP_MAX_OPENED_TRADES,
			value: String(
				Number.isFinite(value)
					? Math.min(100, Math.max(1, Math.floor(value)))
					: 10,
			),
		});
	}
	if (updates.scalpMinEdgeBps !== undefined)
		entries.push({
			key: KEYS.SCALP_MIN_EDGE_BPS,
			value: String(updates.scalpMinEdgeBps),
		});
	if (updates.scalpMaxSpreadBps !== undefined)
		entries.push({
			key: KEYS.SCALP_MAX_SPREAD_BPS,
			value: String(updates.scalpMaxSpreadBps),
		});
	if (updates.scalpMinDepth10BpsUsdt !== undefined)
		entries.push({
			key: KEYS.SCALP_MIN_DEPTH_10BPS_USDT,
			value: String(updates.scalpMinDepth10BpsUsdt),
		});
	if (updates.scalpFundingBlackoutMinutes !== undefined)
		entries.push({
			key: KEYS.SCALP_FUNDING_BLACKOUT_MINUTES,
			value: String(updates.scalpFundingBlackoutMinutes),
		});
	if (updates.scalpMaxPayingFundingRate !== undefined)
		entries.push({
			key: KEYS.SCALP_MAX_PAYING_FUNDING_RATE,
			value: String(updates.scalpMaxPayingFundingRate),
		});
	if (updates.scalpStrategyFamilies !== undefined)
		entries.push({
			key: KEYS.SCALP_STRATEGY_FAMILIES,
			value: String(updates.scalpStrategyFamilies),
		});
	if (updates.scalpRiskMaxLeverage !== undefined)
		entries.push({
			key: KEYS.SCALP_RISK_MAX_LEVERAGE,
			value: String(updates.scalpRiskMaxLeverage),
		});
	if (updates.scalpRiskMaxPositionPercent !== undefined)
		entries.push({
			key: KEYS.SCALP_RISK_MAX_POSITION_PERCENT,
			value: String(updates.scalpRiskMaxPositionPercent),
		});
	if (updates.scalpRiskStopLossPct !== undefined)
		entries.push({
			key: KEYS.SCALP_RISK_STOP_LOSS_PCT,
			value: String(updates.scalpRiskStopLossPct),
		});
	if (updates.scalpRiskTakeProfitPct !== undefined)
		entries.push({
			key: KEYS.SCALP_RISK_TAKE_PROFIT_PCT,
			value: String(updates.scalpRiskTakeProfitPct),
		});
	if (updates.scalpRiskMaxConsecutiveLosses !== undefined)
		entries.push({
			key: KEYS.SCALP_RISK_MAX_CONSECUTIVE_LOSSES,
			value: String(updates.scalpRiskMaxConsecutiveLosses),
		});
	if (updates.scalpRiskLossPauseMinutes !== undefined)
		entries.push({
			key: KEYS.SCALP_RISK_LOSS_PAUSE_MINUTES,
			value: String(updates.scalpRiskLossPauseMinutes),
		});
	if (updates.scalpRiskMaxDailyLossUsdt !== undefined)
		entries.push({
			key: KEYS.SCALP_RISK_MAX_DAILY_LOSS_USDT,
			value: String(updates.scalpRiskMaxDailyLossUsdt),
		});
	if (updates.scalpOptimizationReviewEnabled !== undefined)
		entries.push({
			key: KEYS.SCALP_OPTIMIZATION_REVIEW_ENABLED,
			value: String(updates.scalpOptimizationReviewEnabled),
		});
	if (updates.scalpOptimizationIntervalMinutes !== undefined)
		entries.push({
			key: KEYS.SCALP_OPTIMIZATION_INTERVAL_MINUTES,
			value: String(updates.scalpOptimizationIntervalMinutes),
		});
	if (updates.scalpOptimizationWindowMinutes !== undefined)
		entries.push({
			key: KEYS.SCALP_OPTIMIZATION_WINDOW_MINUTES,
			value: String(updates.scalpOptimizationWindowMinutes),
		});
	if (updates.scalpOptimizationReviewLimit !== undefined)
		entries.push({
			key: KEYS.SCALP_OPTIMIZATION_REVIEW_LIMIT,
			value: String(updates.scalpOptimizationReviewLimit),
		});
	if (updates.scalpOptimizationUseLlm !== undefined)
		entries.push({
			key: KEYS.SCALP_OPTIMIZATION_USE_LLM,
			value: String(updates.scalpOptimizationUseLlm),
		});
	if (updates.scalpAutoDirectEnabled !== undefined)
		entries.push({
			key: KEYS.SCALP_AUTO_DIRECT_ENABLED,
			value: String(updates.scalpAutoDirectEnabled),
		});
	if (updates.scalpAutoDirectAllowMainnet !== undefined)
		entries.push({
			key: KEYS.SCALP_AUTO_DIRECT_ALLOW_MAINNET,
			value: String(updates.scalpAutoDirectAllowMainnet),
		});
	if (updates.scalpAutoDirectMinClosedTrades !== undefined)
		entries.push({
			key: KEYS.SCALP_AUTO_DIRECT_MIN_CLOSED_TRADES,
			value: String(updates.scalpAutoDirectMinClosedTrades),
		});
	if (updates.scalpAutoDirectMinWinRate !== undefined)
		entries.push({
			key: KEYS.SCALP_AUTO_DIRECT_MIN_WIN_RATE,
			value: String(updates.scalpAutoDirectMinWinRate),
		});
	if (updates.scalpAutoDirectMinNetPnlUsdt !== undefined)
		entries.push({
			key: KEYS.SCALP_AUTO_DIRECT_MIN_NET_PNL_USDT,
			value: String(updates.scalpAutoDirectMinNetPnlUsdt),
		});
	if (updates.scalpAutoReviewOnUnfavorable !== undefined)
		entries.push({
			key: KEYS.SCALP_AUTO_REVIEW_ON_UNFAVORABLE,
			value: String(updates.scalpAutoReviewOnUnfavorable),
		});
	if (updates.scalpAutoApplyLlmGuardUpdates !== undefined)
		entries.push({
			key: KEYS.SCALP_AUTO_APPLY_LLM_GUARD_UPDATES,
			value: String(updates.scalpAutoApplyLlmGuardUpdates),
		});
	if (updates.tieredCoarseInterval !== undefined)
		entries.push({
			key: KEYS.TIERED_COARSE_INTERVAL,
			value: String(updates.tieredCoarseInterval),
		});
	if (updates.tieredFineInterval !== undefined)
		entries.push({
			key: KEYS.TIERED_FINE_INTERVAL,
			value: String(updates.tieredFineInterval),
		});
	if (updates.tieredPoolSize !== undefined)
		entries.push({
			key: KEYS.TIERED_POOL_SIZE,
			value: String(updates.tieredPoolSize),
		});
	if (updates.tieredMinVolume !== undefined)
		entries.push({
			key: KEYS.TIERED_MIN_VOLUME,
			value: String(updates.tieredMinVolume),
		});
	if (updates.tieredMaxSpreadPct !== undefined)
		entries.push({
			key: KEYS.TIERED_MAX_SPREAD_PCT,
			value: String(updates.tieredMaxSpreadPct),
		});
	if (updates.reflectionGateEnabled !== undefined)
		entries.push({
			key: KEYS.REFLECTION_GATE_ENABLED,
			value: String(updates.reflectionGateEnabled),
		});
	if (updates.reflectionMinAccuracy !== undefined)
		entries.push({
			key: KEYS.REFLECTION_MIN_ACCURACY,
			value: String(updates.reflectionMinAccuracy),
		});
	if (updates.reflectionMinSamples !== undefined)
		entries.push({
			key: KEYS.REFLECTION_MIN_SAMPLES,
			value: String(updates.reflectionMinSamples),
		});
	if (updates.reflectionAction !== undefined)
		entries.push({
			key: KEYS.REFLECTION_ACTION,
			value: String(updates.reflectionAction),
		});

	return entries.map(({key, value}) => ({
		sql: `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)`,
		args: [key, value, now],
	}));
}

export async function saveScannerConfig(updates: Partial<ScannerRuntimeConfig>): Promise<void> {
	const statements = scannerConfigStatements(updates);
	if (!statements.length) return;
	await dbClient.batch(statements, "write");
	logger.info(`扫描器配置已保存: ${statements.map(({args}) => args[0]).join(", ")}`);
}

/**
 * 将持久化配置应用到运行中的扫描器实例
 * 中文注释：更新 MarketScanner 的配置，并刷新聚合器的最小等级
 */
export function applyScannerConfigToInstance(
	scanner: import("./marketScanner").MarketScanner,
	cfg: ScannerRuntimeConfig,
): void {
	try {
		// 中文注释：更新主配置（支持在运行时生效的项）
		scanner.updateConfig({
			...pickDiscoveryConfig(cfg),
			minSignalGrade: cfg.minSignalGrade,
			signalCooldown: cfg.signalCooldown,
			restEnabled: cfg.restEnabled,
			wsEnabled: cfg.wsEnabled,
			restInterval: cfg.restInterval,
			processInterval: cfg.processInterval,
			tieredScanEnabled: cfg.tieredScanEnabled,
			coarseScanInterval: cfg.tieredCoarseInterval,
			fineScanInterval: cfg.tieredFineInterval,
			candidatePoolSize: cfg.tieredPoolSize,
			candidateMinVolume: cfg.tieredMinVolume,
			candidateMaxSpreadPct: cfg.tieredMaxSpreadPct,
			maxScanSymbols: cfg.maxScanSymbols,
			blacklistDiscoveryOnly: cfg.blacklistDiscoveryOnly,
			lowLiquidityMinGrade: cfg.lowLiquidityMinGrade,
			scalpQuantEnabled: cfg.scalpQuantEnabled,
			scalpQuantExecutionMode: cfg.scalpQuantExecutionMode,
			scalpQuantMinScore: cfg.scalpQuantMinScore,
			scalpQuantCooldownMs: cfg.scalpQuantCooldownMs,
			scalpQuantMaxPerMinute: cfg.scalpQuantMaxPerMinute,
			scalpQuantTopN: cfg.scalpQuantTopN,
			scalpQuantRankingWindowMs: cfg.scalpQuantRankingWindowMs,
			scalpQuantAggressiveDirectEnabled:
				cfg.scalpQuantAggressiveDirectEnabled,
			scalpQuantShortBackoffMs: cfg.scalpQuantShortBackoffMs,
			scalpBootstrapMaxOpenedTrades: cfg.scalpBootstrapMaxOpenedTrades,
			scalpMinEdgeBps: cfg.scalpMinEdgeBps,
			scalpMaxSpreadBps: cfg.scalpMaxSpreadBps,
			scalpMinDepth10BpsUsdt: cfg.scalpMinDepth10BpsUsdt,
			scalpFundingBlackoutMinutes: cfg.scalpFundingBlackoutMinutes,
			scalpMaxPayingFundingRate: cfg.scalpMaxPayingFundingRate,
			scalpStrategyFamilies: cfg.scalpStrategyFamilies,
		});
		// 中文注释：同步共享缓存运行时配置（如存在）
		try {
			const {
				sharedMarketDataCache,
			} = require("../services/SharedMarketDataCache");
			sharedMarketDataCache.updateRuntimeConfig({
				ttlMs: cfg.cacheTtlMs,
				maxConcurrentFetches: cfg.cacheMaxConcurrency,
				minFetchIntervalMs: cfg.cacheMinFetchIntervalMs,
			});
		} catch {}
		// 中文注释：运行时更新资金费率与未平仓量缓存TTL
		try {
			const {
				setFundingRateTTL,
				setOpenInterestTTL,
			} = require("../services/cacheTools");
			setFundingRateTTL(cfg.fundingRateCacheTtlMs);
			setOpenInterestTTL(cfg.openInterestCacheTtlMs);
		} catch {}
		// 中文注释：聚合器最小等级由 updateConfig 内部同步触发
		try {
			// 中文注释：同步聚合器运行配置（无需重启）
			scanner.getSignalAggregator().updateConfig({
				conflictPenalty: cfg.conflictPenalty,
				warningPenalty: cfg.warningPenalty,
				penalizeEachError: cfg.penalizeEachError,
				depsPenalty: cfg.depsPenalty,
				skipIfMissingDeps: cfg.skipIfMissingDeps,
				enableIntensityPenalty: cfg.enableIntensityPenalty,
				intensityThresholdScore: cfg.intensityThresholdScore,
				intensityThresholdWeight: cfg.intensityThresholdWeight,
				errorIntensityPenalty: cfg.errorIntensityPenalty,
				warningIntensityPenalty: cfg.warningIntensityPenalty,
				enableDynamicSeverity: cfg.enableDynamicSeverity,
				dynamicSeverityScoreThreshold: cfg.dynamicSeverityScoreThreshold,
				dynamicSeverityWeightThreshold: cfg.dynamicSeverityWeightThreshold,
				temporalWindowMs: cfg.temporalWindowMs,
				temporalToleranceMode: cfg.temporalToleranceMode,
				enableForwardEvaluation: cfg.enableForwardEvaluation,
				forwardHorizonMinutes: cfg.forwardHorizonMinutes,
				forwardMinWinProbability: cfg.forwardMinWinProbability,
				forwardMinRiskReward: cfg.forwardMinRiskReward,
				forwardMaxUncertainty: cfg.forwardMaxUncertainty,
				forwardWaitAsBlock: cfg.forwardWaitAsBlock,
				forwardRegimeThresholds: cfg.forwardRegimeThresholds,
			});
		} catch {}
		// 中文注释：同步去重器配置（无需重启），持久化可覆盖运行时参数
		try {
			scanner.updateDeduplicatorConfig({
				cooldownMs: cfg.dedupCooldownMs ?? cfg.signalCooldown,
				...(cfg.dedupCooldownByGrade ? { cooldownByGrade: cfg.dedupCooldownByGrade } : {}),
				cleanupInterval: cfg.dedupCleanupInterval,
				minScoreDelta: cfg.dedupMinScoreDelta,
				gradeUpgradeBypass: cfg.dedupGradeUpgradeBypass,
				fingerprintByFilters: cfg.dedupFingerprintByFilters,
			});
		} catch {}
		// 中文注释：将扫描自主交易配置通过事件广播给路由器
		try {
			const { scannerEventBus } = require("./utils/eventBus");
			scannerEventBus.emit("config:scanner_updated");
		} catch {}
	} catch (e) {
		logger.warn(`应用扫描器配置失败: ${String(e)}`);
	}
}
