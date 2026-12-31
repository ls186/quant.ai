import {trackResult} from "../marketDiscovery/journal";
import {freezeRows} from "../marketDiscovery/snapshotStore";
import {withConsumer} from "../marketDiscovery/cost";
import {qualityEnabled,profile,issue} from "../marketDiscovery/quality";
import { quantScans } from "../scheduler/quantScanCoordinator";
import { sharedDiscovery } from "../marketDiscovery/compatibility";
import { createFeeds, sharedFeeds } from "../marketDiscovery/runtime";
import { beginDiscovery, quote, type DiscoveryTrace } from "../marketDiscovery/metrics";
import { prepareQuantView } from "../marketDiscovery/selection";
import { rollingCapture } from "../backtesting/scannerLab/archive";
import { evaluateLiquidityEvidence } from "./utils/liquidityEvidence";
import { refreshSymbolSideCooldownPolicy, symbolSideCooldownPolicy } from './utils/symbolSideCooldown';
import { liveSignalCooldown, cooldownCandidate } from './utils/durableSignalCooldown';
import { getRuntimeString } from '../utils/runtimeConfig';
import { resolveGateShadowOutcomes } from './utils/gateShadowOutcomes';
import { registerAdvancedReload } from "../utils/advancedSettingsRuntime";
import { runMultiQuant } from "../quant/runtime";
/**
 * quant.ai - 市场扫描器主调度器
 * 整合所有组件，协调数据获取、过滤和信号生成
 *
 * 支持分层扫描模式：
 * - 粗筛层：低频（60s）全市场扫描，筛选活跃币种进入候选池
 * - 精细层：高频（15s）仅扫描候选池中的币种，运行完整过滤器链
 */
import { createLogger } from "../utils/loggerUtils";
import { notifySystemError } from "../services/notificationService";
import { OkxRestPoller } from "./dataAcquisition/okxRestPoller";
import { OkxWebSocketStream } from "./dataAcquisition/okxWebSocketStream";
import { BinanceRestPoller } from "./dataAcquisition/binanceRestPoller";
import { BinanceWebSocketStream } from "./dataAcquisition/binanceWebSocketStream";
import { GateRestPoller } from "./dataAcquisition/gateRestPoller";
import { GateWebSocketStream } from "./dataAcquisition/gateWebSocketStream";
import { MarketDataAggregator } from "./dataAcquisition/marketDataAggregator";
import {
	CandidatePoolManager,
	getCandidatePoolManager,
	resetCandidatePoolManager,
} from "./dataAcquisition/candidatePoolManager";
import { FilterRegistry, createDefaultFilters } from "./filters";
import { FilterPipeline } from "./pipeline/filterPipeline";
import { SignalScorer } from "./signals/signalScorer";
import { SignalDeduplicator } from "./signals/signalDeduplicator";
import { SignalAggregator } from "./signals/signalAggregator";
import { scannerEventBus, type ScannerEvents } from "./utils/eventBus";
import { Signal, MarketSnapshot, type FilterConfig, type MarketData } from "./types";
import { DISCOVERY_FIELDS, loadDiscoveryConfig, pickDiscoveryConfig, type DiscoveryConfig } from "./discoveryConfig";
import type { ScannerBridgeTerminalEvent } from "./types/decision";
import {
	markSignalAsProcessed,
	saveScannerBridgeTerminal,
	saveSignalsToDatabase,
} from "./utils/signalPersistence";
import { recordScannerGateEvent } from "./utils/gateEvents";
import {
	loadScannerConfig,
	applyScannerConfigToInstance,
	SCANNER_CORE_DEFAULTS,
	type ScalpQuantExecutionMode,
} from "./config";
import { applyPersistedFilterConfigs } from "./utils/filterPersistence";
import { resolveForwardEvaluationOutcomes } from "./utils/forwardEvaluationPersistence";
import { getAllowedSymbols } from "../system/symbolRegistry";
import { isTradingLoopsEnabled } from "../system/tradingLoopsSwitch";
import { toContract } from "../utils/contractUtils";
import { getLatestPositionsSnapshot } from "../scheduler/riskCoordinator";
import {
	directionFromSignalMetadata,
	normalizeSignalDirection,
} from "./utils/signalDirection";
import {
	shouldBypassHighQualityExecutionGate,
	shouldPassHighQualityDirectionalConsistency,
} from "./highQualityEmissionPolicy";
import { scannerUsesMainnet, scannerMarketSource } from "../services/scannerMarketSource";
import { attachClosedMinuteMetrics } from "./utils/closedCandleMetrics";
import { getOrderBookStats } from "./filters/orderBookStats";
import { prepareScannerIndicators, refreshSingleScannerIndicator } from "../services/indicatorService";
import { scannerMarketDataCache } from "../services/scannerMarketDataCache";
import { beginScannerReplayCapture, readScannerReplayPersistence, rememberScannerSignalDispatch, scannerReplayCaptureRequested } from "./research/scannerReplayCapture";
import { riskConfigRevision } from "../quant/riskConfigRevision";
import { quantEnvironment } from "../quant/environment";

const logger = createLogger({ name: "market-scanner", level: "info" });

type ScannerSignalGrade = "S" | "A" | "B" | "C";
const signalGradeOrder: Record<ScannerSignalGrade, number> = {
	S: 4,
	A: 3,
	B: 2,
	C: 1,
};

function normalizeSignalGrade(
	grade: unknown,
	fallback: ScannerSignalGrade,
): ScannerSignalGrade {
	const value = String(grade || "")
		.trim()
		.toUpperCase();
	return value === "S" || value === "A" || value === "B" || value === "C"
		? value
		: fallback;
}

export function shouldPassLowLiquiditySignalGate(
	grade: unknown,
	minGrade: unknown,
): boolean {
	const normalizedGrade = normalizeSignalGrade(grade, "C");
	const normalizedMinGrade = normalizeSignalGrade(minGrade, "S");
	return (
		signalGradeOrder[normalizedGrade] >= signalGradeOrder[normalizedMinGrade]
	);
}

function withStartupTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
	label: string,
): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	return Promise.race([
		promise,
		new Promise<T>((_, reject) => {
			timer = setTimeout(
				() => reject(new Error(`${label} 超时 ${timeoutMs}ms`)),
				timeoutMs,
			);
		}),
	]).finally(() => {
		if (timer) clearTimeout(timer);
	});
}

export function resolveScannerTaskTimeoutMs(
	rawValue?: unknown,
	fallbackMs = 12000,
): number {
	const parsed = Number.parseInt(
		String(
			rawValue ?? process.env.SCANNER_PROCESS_TASK_TIMEOUT_MS ?? fallbackMs,
		),
		10,
	);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackMs;
}

export async function withScannerTaskTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
	label: string,
	onTimeout?: () => void,
): Promise<T> {
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
	let timer: NodeJS.Timeout | undefined;
	let timedOut = false;
	try {
		return await Promise.race([
			promise,
			new Promise<T>((_, reject) => {
				timer = setTimeout(() => {
					timedOut = true;
					onTimeout?.();
					reject(new Error(`${label}超时 ${timeoutMs}ms`));
				}, timeoutMs);
			}),
		]);
	} catch (error) {
		if (timedOut) await promise.catch(() => undefined);
		throw error;
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * 市场扫描器配置
 */
export interface MarketScannerConfig extends DiscoveryConfig {
	exchange: "okx" | "gate" | "binance"; // 交易所
	restEnabled: boolean; // 启用REST轮询
	wsEnabled: boolean; // 启用WebSocket
	restInterval: number; // REST轮询间隔（毫秒）
	processInterval: number; // 数据处理间隔（毫秒）
	signalCooldown: number; // 信号冷却时间（毫秒）
	minSignalGrade: "S" | "A" | "B" | "C"; // 最小信号等级

	// 分层扫描配置
	tieredScanEnabled: boolean; // 是否启用分层扫描
	coarseScanInterval: number; // 粗筛间隔（毫秒）
	fineScanInterval: number; // 精细扫描间隔（毫秒）
	candidatePoolSize: number; // 候选池最大容量
	candidateMinVolume: number; // 候选最小成交量（USDT）
	candidateMaxSpreadPct: number; // 候选最大买卖价差比例
	maxScanSymbols: number; // 每轮进入完整过滤器链的最大币种数
	blacklistDiscoveryOnly: boolean; // 黑名单模式只开放发现，精扫仍受候选池/上限约束
	lowLiquidityMinGrade: ScannerSignalGrade; // 低流动性信号进入后续链路的最低等级
	scalpQuantEnabled: boolean; // 是否启用短线量化 lane
	scalpQuantExecutionMode: ScalpQuantExecutionMode; // 短线量化执行模式
	scalpQuantMinScore: number; // 短线量化最低评分
	scalpQuantCooldownMs: number; // 短线量化同币同向冷却
	scalpQuantMaxPerMinute: number; // 短线量化每分钟上限
	scalpQuantTopN: number; // 每轮短线量化最多入选数
	scalpQuantRankingWindowMs: number; // 短线量化排序窗口
	scalpQuantAggressiveDirectEnabled: boolean; // 测试网进攻直开探索开关
	scalpQuantShortBackoffMs: number; // 下游拒绝后的短退避时长
	scalpBootstrapMaxOpenedTrades: number; // 测试网引导累计开仓上限
	scalpMinEdgeBps: number; // 短线扣费后最小 edge
	scalpMaxSpreadBps: number; // 短线最大价差 bps
	scalpMinDepth10BpsUsdt: number; // 10bps 深度下限
	scalpFundingBlackoutMinutes: number; // 资金费率黑窗
	scalpMaxPayingFundingRate: number; // 支付方向最大资金费率
	scalpStrategyFamilies: string; // 短线策略族白名单
}

/**
 * 市场扫描器
 */
export class MarketScanner {
	private config: MarketScannerConfig;
	private isRunning: boolean = false;
	private portfolioSource = false;
	private controlledA = false;

	/** In portfolio mode the independent quant scheduler retains ownership. */
	private releaseFeeds?:()=>void;
	private sharedProcess?:ScannerEvents["scanner:process"];
	private pendingVersion?:string;
	isPrimaryScanner() { return this.isRunning && !this.portfolioSource; }
	ownsQuantScan() {
		if (sharedDiscovery()) return quantScans.status().owner==="scanner";
		return this.isRunning && !this.portfolioSource;
	}
	private scannerProcessRunning = false;
	private pendingScannerProcess: any[] | null = null;
	private scannerProcessMergedCount = 0;
	private lastScannerProcessDurationMs = 0;
	private nextScannerStartAt = 0;
	private pendingScannerSince = 0;
	private scannerResumeTimer?: ReturnType<typeof setTimeout>;
	private scannerStageDurationMs = {quant:0,minuteMetrics:0,filters:0};

	// 组件
	private restPoller?: OkxRestPoller | BinanceRestPoller | GateRestPoller;
	private wsStream?: OkxWebSocketStream | BinanceWebSocketStream | GateWebSocketStream;
	private dataAggregator!: MarketDataAggregator;
	private candidatePoolManager?: CandidatePoolManager; // 候选池管理器
	private filterRegistry!: FilterRegistry;
	private filterPipeline!: FilterPipeline;
	private signalScorer!: SignalScorer;
	private signalDeduplicator!: SignalDeduplicator;
	private signalAggregator!: SignalAggregator;
	private wsSubscribed: Set<string> = new Set();

	// 统计
	private stats = {
		totalSignals: 0,
		signalsByGrade: { S: 0, A: 0, B: 0, C: 0 },
		startTime: 0,
	};

	// 中文注释：持仓感知抑制开关与窗口（默认开启，窗口5分钟，可由持久化配置热更新）
	private positionAwareEnabled: boolean = true;
	private positionAwareCooldownMs: number = 300000;
	// 中文注释：高质量信号全局速率限制（滑动窗口1分钟）
	private hqWindowStart: number = Date.now();
	private hqCountInWindow: number = 0;
	private hqMaxPerMinute: number = 10;
	private hqDirectionCounts: Record<"long" | "short", number> = {
		long: 0,
		short: 0,
	};
	private hqClusterCounts: Record<string, number> = {};
	private hqReservations: Map<
		string,
		{ side?: "long" | "short"; cluster: string; windowStart: number }
	> = new Map();
	private burstMinGradeActive: boolean = false;
	private lastForwardOutcomeCheckAt: number = 0;
	private configReadyPromise: Promise<void>;
	private persistedConfigReady = false;
	private disposed = false;
	private lifecycleGeneration = 0;
	private dataAcquisitionGeneration = 0;
	private eventListenerDisposers: Array<() => void> = [];

	constructor(config?: Partial<MarketScannerConfig>) {
		this.config = {
			exchange: ((process.env.EXCHANGE || "okx").toLowerCase() === "binance"
				? "binance"
				: (process.env.EXCHANGE || "okx").toLowerCase() === "gate"
					? "gate"
					: "okx") as any,
			restEnabled: SCANNER_CORE_DEFAULTS.restEnabled,
			wsEnabled: SCANNER_CORE_DEFAULTS.wsEnabled,
			restInterval: SCANNER_CORE_DEFAULTS.restInterval,
			processInterval: SCANNER_CORE_DEFAULTS.processInterval,
			signalCooldown: SCANNER_CORE_DEFAULTS.signalCooldown,
			minSignalGrade: SCANNER_CORE_DEFAULTS.minSignalGrade,
			tieredScanEnabled: SCANNER_CORE_DEFAULTS.tieredScanEnabled,
			coarseScanInterval: SCANNER_CORE_DEFAULTS.tieredCoarseInterval,
			fineScanInterval: SCANNER_CORE_DEFAULTS.tieredFineInterval,
			...loadDiscoveryConfig(),
			candidatePoolSize: SCANNER_CORE_DEFAULTS.tieredPoolSize,
			candidateMinVolume: SCANNER_CORE_DEFAULTS.tieredMinVolume,
			candidateMaxSpreadPct: SCANNER_CORE_DEFAULTS.tieredMaxSpreadPct,
			maxScanSymbols: SCANNER_CORE_DEFAULTS.maxScanSymbols,
			blacklistDiscoveryOnly: SCANNER_CORE_DEFAULTS.blacklistDiscoveryOnly,
			lowLiquidityMinGrade: SCANNER_CORE_DEFAULTS.lowLiquidityMinGrade,
			scalpQuantEnabled: SCANNER_CORE_DEFAULTS.scalpQuantEnabled,
			scalpQuantExecutionMode: SCANNER_CORE_DEFAULTS.scalpQuantExecutionMode,
			scalpQuantMinScore: SCANNER_CORE_DEFAULTS.scalpQuantMinScore,
			scalpQuantCooldownMs: SCANNER_CORE_DEFAULTS.scalpQuantCooldownMs,
			scalpQuantMaxPerMinute: SCANNER_CORE_DEFAULTS.scalpQuantMaxPerMinute,
			scalpQuantTopN: SCANNER_CORE_DEFAULTS.scalpQuantTopN,
			scalpQuantRankingWindowMs: SCANNER_CORE_DEFAULTS.scalpQuantRankingWindowMs,
			scalpQuantAggressiveDirectEnabled:
				SCANNER_CORE_DEFAULTS.scalpQuantAggressiveDirectEnabled,
			scalpQuantShortBackoffMs: SCANNER_CORE_DEFAULTS.scalpQuantShortBackoffMs,
			scalpBootstrapMaxOpenedTrades:
				SCANNER_CORE_DEFAULTS.scalpBootstrapMaxOpenedTrades,
			scalpMinEdgeBps: SCANNER_CORE_DEFAULTS.scalpMinEdgeBps,
			scalpMaxSpreadBps: SCANNER_CORE_DEFAULTS.scalpMaxSpreadBps,
			scalpMinDepth10BpsUsdt: SCANNER_CORE_DEFAULTS.scalpMinDepth10BpsUsdt,
			scalpFundingBlackoutMinutes:
				SCANNER_CORE_DEFAULTS.scalpFundingBlackoutMinutes,
			scalpMaxPayingFundingRate:
				SCANNER_CORE_DEFAULTS.scalpMaxPayingFundingRate,
			scalpStrategyFamilies: SCANNER_CORE_DEFAULTS.scalpStrategyFamilies,
			...config,
		};

		logger.info("Market Scanner 初始化", {
			exchange: this.config.exchange,
			tieredScanEnabled: this.config.tieredScanEnabled,
			restInterval: this.config.restInterval,
		});

		// 初始化组件
		this.initializeComponents();

		// 设置事件监听
		this.setupEventListeners();

		// 中文注释：已收敛为交易循环的“scanner-driven”策略，移除独立路由器

		this.configReadyPromise = this.loadPersistedConfig();
	}
	/**
	 * 中文注释：启动前加载持久化配置，避免 start() 后立即触发 stop/start 造成重复粗筛和请求洪峰。
	 */
	private async loadPersistedConfig(): Promise<void> {
		try {
			const cfg = await loadScannerConfig();
			if (this.disposed) return;
			applyScannerConfigToInstance(this, cfg);
			logger.info("已应用持久化扫描器配置", cfg);
			const positionAwareCooldownMs = Number(cfg.autoCooldownMs);
			if (Number.isFinite(positionAwareCooldownMs) && positionAwareCooldownMs > 0) {
				this.positionAwareCooldownMs = positionAwareCooldownMs;
			}
			const hqMaxPerMinute = Number(cfg.llmTriggerMaxPerMinute);
			if (Number.isFinite(hqMaxPerMinute) && hqMaxPerMinute > 0) {
				this.hqMaxPerMinute = hqMaxPerMinute;
			}
		} catch (e) {
			logger.warn(`加载持久化扫描器配置失败: ${String(e)}`);
		}

		if (this.disposed) return;
		await applyPersistedFilterConfigs(this.filterRegistry);
		if (this.disposed) return;
		this.persistedConfigReady = true;
		this.syncCandidatePoolManager();
	}

	private syncCandidatePoolManager(): void {
		if (sharedDiscovery()) return;
		if (!this.config.tieredScanEnabled) {
			if (this.candidatePoolManager) {
				this.candidatePoolManager.updateConfig({ enabled: false });
				this.candidatePoolManager.stop();
				this.candidatePoolManager = undefined;
			}
			resetCandidatePoolManager();
			return;
		}

		const manager = getCandidatePoolManager();
		const shouldStart = this.isRunning && this.candidatePoolManager !== manager;
		manager.updateConfig({
			...pickDiscoveryConfig(this.config),
			enabled: true,
			maxPoolSize: this.config.candidatePoolSize,
			minPoolSize: Math.min(15, this.config.candidatePoolSize),
			minVolume24h: this.config.candidateMinVolume,
			maxSpreadPct: this.config.candidateMaxSpreadPct,
			coarseScanInterval: this.config.coarseScanInterval,
			fineScanInterval: this.config.fineScanInterval,
		});
		this.candidatePoolManager = manager;
		if (shouldStart) manager.start();
	}

	/**
	 * 初始化所有组件
	 */
	private initializeComponents(): void {
		// 1. 过滤器注册表
		this.filterRegistry = new FilterRegistry();
		const defaultFilters = createDefaultFilters();
		this.filterRegistry.registerMultiple(defaultFilters);
		logger.info(`注册了 ${defaultFilters.length} 个默认过滤器`);

		// 2. 数据获取层
		if (!sharedDiscovery()) {
			const feeds=createFeeds(this.config);
			this.restPoller=feeds.rest;
			this.wsStream=feeds.ws;
			this.dataAggregator = new MarketDataAggregator({processInterval:this.config.processInterval});
		}

		// 4. 过滤管道
		this.filterPipeline = new FilterPipeline(this.filterRegistry);

		// 5. 信号生成层
		this.signalScorer = new SignalScorer();
		// 中文注释：强化信号去重参数，支持通过环境变量调节
		// - 冷却时间：默认来自扫描器配置（signalCooldown）
		// - 评分变化阈值：默认20分，避免短周期重复触发
		// - 关闭同级绕过：在同等级且过滤器组合变化时不再绕过冷却（fingerprintByFilters=false）
		// - 等级提升绕过：默认关闭，避免同一币在冷却期内因升级反复出现；可通过环境变量开启
		const dedupMinScoreDelta = Number.parseInt(
			process.env.SCANNER_DEDUP_MIN_SCORE_DELTA || "20",
		);
		const dedupCooldownMs = this.config.signalCooldown;
		const disableSameLevelBypass =
			(
				process.env.SCANNER_DEDUP_DISABLE_SAME_LEVEL_BYPASS || "true"
			).toLowerCase() !== "false";
		const gradeUpgradeBypass =
			(
				process.env.SCANNER_DEDUP_GRADE_UPGRADE_BYPASS || "false"
			).toLowerCase() !== "false";

		this.signalDeduplicator = new SignalDeduplicator({
			cooldownMs: dedupCooldownMs,
			minScoreDelta: Number.isFinite(dedupMinScoreDelta)
				? dedupMinScoreDelta
				: 20,
			gradeUpgradeBypass: gradeUpgradeBypass,
			fingerprintByFilters: disableSameLevelBypass ? false : true,
		});
    registerAdvancedReload("scanner-deduplicator", updates => () => {
      const next: Record<string, unknown> = {};
      if (updates.SCANNER_DEDUP_DISABLE_SAME_LEVEL_BYPASS !== undefined) {
        next.fingerprintByFilters = updates.SCANNER_DEDUP_DISABLE_SAME_LEVEL_BYPASS === "false";
      }
      if (updates.SCANNER_DEDUP_GRADE_UPGRADE_BYPASS !== undefined) {
        next.gradeUpgradeBypass = updates.SCANNER_DEDUP_GRADE_UPGRADE_BYPASS.toLowerCase() !== "false";
      }
      if (updates.SCANNER_DEDUP_MIN_SCORE_DELTA !== undefined) {
        const delta = Number.parseFloat(updates.SCANNER_DEDUP_MIN_SCORE_DELTA);
        if (Number.isFinite(delta) && delta >= 0) next.minScoreDelta = delta;
      }
      if (Object.keys(next).length > 0) {
        this.signalDeduplicator.updateConfig(next);
      }
    });
		this.signalAggregator = new SignalAggregator(
			this.signalScorer,
			this.signalDeduplicator,
			{
				minGrade: this.config.minSignalGrade,
				onDemandIndicatorRefresh: refreshSingleScannerIndicator,
			},
		);

		logger.info("所有组件初始化完成");
	}

	/**
	 * 设置事件监听器
	 */
	private listen<K extends keyof ScannerEvents>(
		event: K,
		listener: ScannerEvents[K],
	): void {
		scannerEventBus.on(event, listener);
		this.eventListenerDisposers.push(() =>
			scannerEventBus.off(event, listener),
		);
	}

	private setupEventListeners(runQuant = runMultiQuant): void {
		if (!sharedDiscovery()) {
			this.listen(
				"market:coarse_snapshots",
				async (snapshots: MarketSnapshot[]) => {
					if (this.config.tieredScanEnabled) {
						await this.handleCoarseScan(snapshots);
					}
				},
			);
			this.listen("market:fine_snapshots", (snapshots: MarketSnapshot[]) => {
				if (this.config.tieredScanEnabled) this.handleFineScan(snapshots);
			});

		}
		const processBatch:ScannerEvents["scanner:process"] = async (marketData) => {
			if (!this.isRunning) {
				this.pendingScannerProcess = null;
				return;
			}

			if (sharedDiscovery() && !sharedFeeds.current()) return;
			if (this.scannerProcessRunning || Date.now() < this.nextScannerStartAt) {
				this.pendingVersion = sharedDiscovery() ? riskConfigRevision() : undefined;
				this.pendingScannerProcess = Array.isArray(marketData)
					? (sharedDiscovery()?structuredClone(marketData):marketData)
					: [];
				this.scannerProcessMergedCount++;
				if (!this.pendingScannerSince) this.pendingScannerSince = Date.now();
				this.schedulePendingScan();
				return;
			}

			this.clearPendingScan();
			this.scannerStageDurationMs = {quant:0,minuteMetrics:0,filters:0};
			this.scannerProcessRunning = true;
			const startedAt = Date.now();
			const quantGeneration = this.lifecycleGeneration;
			const ticket=sharedDiscovery() && !this.portfolioSource ? quantScans.capture("scanner") : undefined;
			const batchId=ticket ? quantScans.nextBatch() : 0;
			const processTimeoutMs = resolveScannerTaskTimeoutMs();
			let replay: ReturnType<typeof beginScannerReplayCapture>;
			let persistedConfigHash: string | null = null;
			const replayOutcome = { status: 'incomplete' as 'incomplete' | 'complete', candidates: [] as string[], emittedSignalIds: [] as string[] };
			const readReplayConfiguration = () => {
				const aggregator = this.signalAggregator.getStats();
				return {
					marketSource: scannerMarketSource(), configRevision: riskConfigRevision(), persistedConfigHash,
					replayLiquidityCheckedAt: this.replayLiquidityCheckedAt(),
					executionEnvironmentId: quantEnvironment().id,
					filters: this.filterRegistry.getAllConfigs(), pipeline: this.filterPipeline.getStats().config,
					aggregator: aggregator.config, maAlignmentBackgroundOnly: aggregator.maAlignmentBackgroundOnly,
					deduplicator: this.signalDeduplicator.getStats().config,
				};
			};
			try {
				if (sharedDiscovery() && !this.portfolioSource && !ticket) return;
				if (sharedDiscovery()) marketData=structuredClone(marketData);
				const trace = await beginDiscovery(this.portfolioSource ? "portfolio" : "scanner", processTimeoutMs);
				marketData = await this.prepareMarketDataForScan(
					marketData,
					processTimeoutMs, trace,
				);

				if (!this.isRunning || this.lifecycleGeneration !== quantGeneration) return;
				// 多策略只替代超短线通道，异常也不能中断原有中长周期扫描。
				// 等待量化任务结束再继续，避免其他扫描阶段失败后释放锁却遗留量化任务。
				const quantStarted = Date.now();
				const accepted=()=>trace?.dispatch(this.portfolioSource ? "portfolio" : "scanner", processTimeoutMs, marketData);
                if(!ticket)accepted();
				const options = {
					isCurrent: () => this.isRunning && this.lifecycleGeneration === quantGeneration,
					marketReadBudgetMs: processTimeoutMs,
					selectUniverse:true, onAccepted:accepted,onDiscovery: trace?.evaluation,
				};
				const dispatch = () => (ticket
					? quantScans.trigger("scanner",batchId,ticket,marketData,processTimeoutMs,options)
					: withConsumer("quant:legacy",()=>runQuant(marketData,options)));
				const multiQuantActive = this.portfolioSource || await (trace?trace.run(dispatch):dispatch()).catch(error => {
					trace?.failed();
					logger.error("多策略扫描失败，保留常规扫描并暂停旧短线通道", error);
					return true;
				});
				this.scannerStageDurationMs.quant = Date.now() - quantStarted;
				if(ticket && !quantScans.current(ticket)) return;
				if (!this.isRunning || this.lifecycleGeneration !== quantGeneration) return;
				const signalPipelineEnabled = (await getRuntimeString(
					"SCANNER_SIGNAL_PIPELINE_ENABLED",
					process.env.SCANNER_SIGNAL_PIPELINE_ENABLED || "false",
				)).trim().toLowerCase() === "true";
				if (!signalPipelineEnabled) {
					this.scannerStageDurationMs.minuteMetrics = 0;
					this.scannerStageDurationMs.filters = 0;
					return;
				}
				const minuteStarted = Date.now();
				const minuteDeadline = AbortSignal.timeout(processTimeoutMs);
				marketData = await this.prepareClosedMinuteObservations(marketData, minuteStarted, minuteDeadline);
				if (minuteDeadline.aborted) logger.warn("分钟量价读取达到截止时间，保留已核验数据");
				this.scannerStageDurationMs.minuteMetrics = Date.now() - minuteStarted;
				if (!this.isRunning || this.lifecycleGeneration !== quantGeneration) return;

				// 执行过滤
				const filterStarted = Date.now();
				marketData = prepareScannerIndicators(marketData, filterStarted);
				if (marketData.length && scannerReplayCaptureRequested(process.env.SCANNER_REPLAY_CAPTURE_FILE)) {
					persistedConfigHash = await readScannerReplayPersistence();
					if (!this.isRunning || this.lifecycleGeneration !== quantGeneration) return;
					replay = beginScannerReplayCapture(process.env.SCANNER_REPLAY_CAPTURE_FILE, marketData, readReplayConfiguration, readScannerReplayPersistence);
                } else if (marketData.length) {
                    const archive = rollingCapture(quantEnvironment().id);
                    if (archive) replay = beginScannerReplayCapture(archive.path, marketData, readReplayConfiguration, undefined, archive.save);
				}
				const filterDeadline = new AbortController();
				const filterWork = () => withConsumer("signal",()=>this.filterPipeline.process(marketData, filterDeadline.signal));
                const filterBatch=()=>trace?trace.run(filterWork):filterWork();
				const candidates = await withScannerTaskTimeout(
					replay ? replay.run('filters', filterBatch) : filterBatch(),
					processTimeoutMs,
					"扫描过滤链路",
					() => {
						replay?.markTimeout('filters');
						filterDeadline.abort(new Error('扫描过滤截止时间已到'));
					},
				);
				this.scannerStageDurationMs.filters = Date.now() - filterStarted;
                trace?.run(()=>{
                    const passed=new Set(candidates.map(c=>c.symbol));
                    for(const row of marketData)trackResult(row.symbol,{id:"scanner_filter",strategy:"scanner",execution:"filter",status:passed.has(row.symbol)?"passed":"filtered"});
                });
				if (!this.isRunning || this.lifecycleGeneration !== quantGeneration) return;
				if (replay) {
					replayOutcome.candidates = candidates.map(candidate => candidate.symbol);
					if (!candidates.length) {
						replayOutcome.status = 'complete';
						replay.completeDispatch();
						void replay.finish(readReplayConfiguration, replayOutcome);
					}
				}

				if (candidates.length > 0) {
					scannerEventBus.emit("scanner:candidates", candidates);
				}
				if (!this.isRunning || this.lifecycleGeneration !== quantGeneration) return;
				await refreshSymbolSideCooldownPolicy();

				if (candidates.length > 0) {
					// 生成信号
					const ensureForward = this.portfolioSource && this.controlledA &&
						await getRuntimeString("SCANNER_LLM_TRIGGER_MIN_GRADE", process.env.SCANNER_LLM_TRIGGER_MIN_GRADE || "A") === "S";
					const aggregateWork=()=>withConsumer("signal",()=>this.signalAggregator.generateSignals(candidates,ensureForward));
                    const aggregate=()=>trace?trace.run(aggregateWork):aggregateWork();
					const signals = await withScannerTaskTimeout(
						replay ? replay.run('aggregation', aggregate) : aggregate(),
						processTimeoutMs,
						"扫描信号聚合",
						replay && (() => replay?.markTimeout('aggregation')),
					);
					if (!this.isRunning || this.lifecycleGeneration !== quantGeneration) return;
					if (replay) {
						replayOutcome.emittedSignalIds = signals.map(signal => signal.id);
						replayOutcome.status = 'complete';
						for (const signal of signals) replay.recordSignal('aggregation', signal);
					}
					const dispatch = async () => {
						// 中文注释：低流动性品种仅在S级参与（常规时段强制）
						const filteredSignals = signals.filter((sig: any) => {
							const liquidity = evaluateLiquidityEvidence(sig.marketData, sig.metadata, this.replayLiquidityCheckedAt());
							const low = liquidity.requiresHighGrade;
							sig.metadata.liquidityEvidence = liquidity;
							if (
								!low ||
								shouldPassLowLiquiditySignalGate(
									sig.grade,
									this.config.lowLiquidityMinGrade,
								)
							)
								return true;
							void recordScannerGateEvent({
								signalId: sig.id,
								stage: "market_scanner",
								gateId: "low_liquidity_signal_gate",
								action: "block",
								reasonCode: liquidity.status === "unknown" ? "market_scanner_liquidity_unknown" : "market_scanner_low_liquidity_non_s",
								riskFamilies: ["liquidity"],
								originalGrade: sig.grade,
								effectiveGrade: sig.grade,
								symbol: sig.symbol,
								side: this.inferSideFromSignal(sig) || undefined,
								score: sig.score,
								metadata: {
									filters: sig.filters,
									lowLiquidityMinGrade: this.config.lowLiquidityMinGrade,
									liquidity,
								},
							});
							return false;
						});

						trace?.run(()=>{
                            const accepted=new Set(filteredSignals.map(s=>s.id));
                            for(const s of signals)trackResult(s.symbol,{id:s.id,strategy:"scanner",execution:s.grade,status:accepted.has(s.id)?"signal":"liquidity_blocked"});
                        });
                        if (filteredSignals.length > 0) {
							const gradeBCandidates = filteredSignals.filter(signal => signal.grade === "B" && signal.metadata?.gateCalibrationGradeMode === "b");
							if (gradeBCandidates.length) {
								const route = await getRuntimeString("SCANNER_B_GRADE_ROUTE", process.env.SCANNER_B_GRADE_ROUTE || "paper");
								if (!this.isRunning || this.lifecycleGeneration !== quantGeneration) return;
								for (const signal of gradeBCandidates) signal.metadata.gateCalibrationBRoute = route;
							}
							// 发射信号事件
							scannerEventBus.emit("scanner:signals", filteredSignals);

							try {
								await saveSignalsToDatabase(filteredSignals);
							} catch (error) {
								logger.error("批量保存扫描信号失败:", error);
							}

							// 逐个发射信号
							for (const signal of filteredSignals) {
								if (!this.isRunning || this.lifecycleGeneration !== quantGeneration) return;
								const gradeBRoute = signal.metadata?.gateCalibrationBRoute;
								if (gradeBRoute !== undefined && gradeBRoute !== "llm") {
									const reasonCode = "grade_b_disabled";
									void recordScannerGateEvent({
										signalId: signal.id, stage: "market_scanner", gateId: "grade_b_route",
										action: "block", reasonCode, symbol: signal.symbol,
										side: signal.direction, score: signal.score, effectiveGrade: "B", riskFamilies: [],
										metadata: { route: gradeBRoute, gateShadow: signal.metadata.gateShadow },
									});
									await this.finishSignalBeforeBridge(signal, reasonCode, false, false);
									continue;
								}
	              // 中文注释：中长周期候选只进入主 LLM 复核，不应被短线执行门控提前丢弃。
								if (signal.grade === "S" || signal.grade === "A") {
									const positionCycleReview = shouldBypassHighQualityExecutionGate(
										signal.metadata,
									);
									const hqGate = positionCycleReview
										? { ok: true, reason: "中长周期候选进入独立复核链路" }
										: this.reserveHighQualityEmission(signal);
									if (hqGate.ok) {
	                  if (!(await this.reserveUnifiedSignal(signal))) {
	                    this.handleBridgeTerminal({ signalId:signal.id,symbol:signal.symbol,grade:signal.grade,
	                      route:"scanner",reasonCode:"unified_cooldown_not_reserved",accepted:false,createdAt:new Date().toISOString() }, false);
	                    await this.finishSignalBeforeBridge(signal, 'unified_cooldown_not_reserved', false, false);
	                    continue;
	                  }
										void recordScannerGateEvent({
											signalId: signal.id,
											stage: "market_scanner",
											gateId: "high_quality_emission",
											action: "pass",
											reasonCode: "high_quality_emitted",
											riskFamilies: [],
											originalGrade:
												signal.metadata?._grading?.gradeBeforeVeto ||
												signal.grade,
											effectiveGrade: signal.grade,
											symbol: signal.symbol,
											side: this.inferSideFromSignal(signal) || undefined,
											score: signal.score,
											metadata: {
												filters: signal.filters,
												positionCycleReview,
											},
										});
										replay?.recordSignal('high_quality', signal);
										rememberScannerSignalDispatch(signal);
										scannerEventBus.emit("scanner:high_quality_signal", signal);
									} else {
										logger.info(
											`${hqGate.reason}：${signal.symbol}，跳过高质量信号`,
										);
										void recordScannerGateEvent({
											signalId: signal.id,
											stage: "market_scanner",
											gateId: "high_quality_emission",
											action: hqGate.reason.includes("速率")
												? "rate_limit"
												: "block",
											reasonCode: hqGate.reason.includes("速率")
												? "high_quality_rate_limited"
												: "high_quality_emission_blocked",
											riskFamilies: hqGate.reason.includes("暴露")
												? ["portfolio_exposure"]
												: [],
											originalGrade:
												signal.metadata?._grading?.gradeBeforeVeto ||
												signal.grade,
											effectiveGrade: signal.grade,
											symbol: signal.symbol,
											side: this.inferSideFromSignal(signal) || undefined,
											score: signal.score,
											metadata: {
												reason: hqGate.reason,
	                      gateShadow: signal.metadata?.gateShadow,
	                      rank: filteredSignals.indexOf(signal)+1,
	                      windowCount:this.hqCountInWindow,
	                      shadowMaxPerMinute:symbolSideCooldownPolicy.unifiedHqMaxPerMinute,
												filters: signal.filters,
											},
										});
										await this.finishSignalBeforeBridge(signal, hqGate.reason.includes('速率') ? 'high_quality_rate_limited' : 'high_quality_emission_blocked');
									}
								} else {
	                if (!(await this.reserveUnifiedSignal(signal))) {
	                  await this.finishSignalBeforeBridge(signal, 'unified_cooldown_not_reserved', false, false);
	                  continue;
	                }
									void recordScannerGateEvent({
										signalId: signal.id,
										stage: "market_scanner",
										gateId: "normal_signal_emission",
										action: "pass",
										reasonCode: "normal_signal_emitted",
										riskFamilies: [],
										originalGrade:
											signal.metadata?._grading?.gradeBeforeVeto || signal.grade,
										effectiveGrade: signal.grade,
										symbol: signal.symbol,
										side: this.inferSideFromSignal(signal) || undefined,
										score: signal.score,
										metadata: { filters: signal.filters },
									});
									replay?.recordSignal('normal', signal);
									rememberScannerSignalDispatch(signal);
									scannerEventBus.emit("scanner:signal", signal);
								}

								// 更新统计
								this.updateStats(signal);
							}
						}
					};
					if (replay) await replay.runDispatch(dispatch);
					else await dispatch();
					if (!this.isRunning || this.lifecycleGeneration !== quantGeneration) return;
					replay?.completeDispatch();
					void replay?.finish(readReplayConfiguration, replayOutcome);
				}
				if (!this.isRunning || this.lifecycleGeneration !== quantGeneration) return;
				await withScannerTaskTimeout(
					this.maybeResolveForwardEvaluationOutcomes(),
					Math.min(processTimeoutMs, 5000),
					"前瞻结果结算",
				);
			} catch (error) {
				logger.error("处理市场数据失败:", error);
				scannerEventBus.emit("scanner:error", error as Error);
			} finally {
				void replay?.finish(readReplayConfiguration, replayOutcome);
				this.lastScannerProcessDurationMs = Date.now() - startedAt;
				this.scannerProcessRunning = false;
				// Keep healthy start-to-start cadence; leave a short idle window after an overrun.
				const interval = Math.max(1,this.config.processInterval);
				this.nextScannerStartAt = Math.max(startedAt + interval, Date.now() + Math.min(1000,interval));
				this.schedulePendingScan();
			}
		};
		if (sharedDiscovery()) this.sharedProcess=processBatch;
		else this.listen("scanner:process",processBatch);

		// 监听高质量信号（用于触发LLM决策）
		this.listen("scanner:high_quality_signal", (signal) => {
			logger.info(
				`🚨 检测到${signal.grade}级信号: ${signal.symbol} (评分${signal.score.toFixed(1)})`,
			);
			logger.info(`  触发过滤器: ${signal.filters.join(", ")}`);
		});

		this.listen("scanner:bridge_terminal", (event) => {
			this.handleBridgeTerminal(event);
		});

		this.listen("scanner:error", (error) => {
			void notifySystemError("Scanner 异常", error.message || String(error), {
				source: "market_scanner",
			});
		});

		// 配置更新事件触发WS订阅刷新（包括符号黑白名单变更）
		if (sharedDiscovery()) return;
		this.listen("scanner:candidate_pool_updated", () => {
			if (this.config.wsEnabled) {
				this.refreshWsSubscriptions().catch((e) => {
					logger.warn(`候选池更新后刷新WS订阅失败: ${String(e)}`);
				});
			}
		});

		this.listen("config:scanner_updated", () => {
			if (this.config.wsEnabled) {
				this.refreshWsSubscriptions().catch((e) => {
					logger.warn(`刷新WS订阅失败: ${String(e)}`);
				});
			}
		});
	}

	private clearPendingScan(): void {
		if (this.scannerResumeTimer) clearTimeout(this.scannerResumeTimer);
		this.scannerResumeTimer = undefined;
		this.pendingScannerProcess = null;
		this.pendingScannerSince = 0;
	}

	private schedulePendingScan(): void {
		if (!this.isRunning || this.scannerProcessRunning || !this.pendingScannerProcess || this.scannerResumeTimer) return;
		const generation = this.lifecycleGeneration;
		this.scannerResumeTimer = setTimeout(() => {
			this.scannerResumeTimer = undefined;
			if (!this.isRunning || generation !== this.lifecycleGeneration) return;
			const pending = this.pendingScannerProcess;
			this.pendingScannerProcess = null;
			if (this.pendingVersion && this.pendingVersion!==riskConfigRevision()) return;
			if (pending) scannerEventBus.emit("scanner:process", pending);
		}, Math.max(0,this.nextScannerStartAt-Date.now()));
	}

	protected replayLiquidityCheckedAt(): number | undefined {
		return undefined;
	}

	protected prepareClosedMinuteObservations(market: MarketData[], checkedAt: number, deadline: AbortSignal): Promise<MarketData[]> {
		return attachClosedMinuteMetrics(market,
			symbol => scannerMarketDataCache.getCandles(toContract(symbol), "1m", 122), checkedAt, deadline);
	}

	private async prepareMarketDataForScan(
		marketData: any,
		processTimeoutMs: number, trace?: DiscoveryTrace,
	): Promise<any[]> {
		const list = Array.isArray(marketData) ? marketData : [];
		try {
			return await withScannerTaskTimeout(
				this.prepareMarketDataForScanUnsafe(list, trace),
				Math.min(processTimeoutMs, 5000),
				"扫描币种过滤",
			);
		} catch (error) {
			trace?.error();
			logger.warn(
				"扫描币种过滤超时或失败，本轮不生成候选",
				error as any,
			);
			return [];
		}
	}

	private async prepareMarketDataForScanUnsafe(list: any[], trace?: DiscoveryTrace): Promise<any[]> {
		// 中文注释：根据符号过滤配置（白/黑名单）只处理允许的币种。
		const { getSymbolFilterMode, registerDiscoveredSymbol, getAllowedSymbols } =
			await import("../system/symbolRegistry");
		const mode = await getSymbolFilterMode();
		const norm = (s: any) => {
			const raw = String(s?.symbol ?? s?.contract ?? "").toUpperCase();
			return raw.replace("_USDT", "").replace("-USDT", "");
		};
		let preparedMarketData = list;
		let eligible: string[] = [];
		let pool: string[] | null = null;
		if (mode === "blacklist") {
			// 中文注释：黑名单模式下先注册所有观测币种，再按允许集合过滤。
			for (const md of list) {
				try {
					registerDiscoveredSymbol(norm(md));
				} catch {}
			}
			const allowed = await getAllowedSymbols();
			eligible = allowed;
			preparedMarketData = list.filter((md: any) => allowed.includes(norm(md)));
			if (this.config.blacklistDiscoveryOnly && this.candidatePoolManager) {
				const candidateSet = new Set(
					this.candidatePoolManager
						.getCandidateSymbols()
						.map((symbol) => norm({ symbol })),
				);
				if (this.candidatePoolManager.isEnabled()) {
					if (trace || sharedDiscovery()) pool = this.candidatePoolManager.getCandidateSymbols();
					preparedMarketData = preparedMarketData.filter((md: any) =>
						candidateSet.has(norm(md)),
					);
				}
			}
		} else {
			const allowed = await getAllowedSymbols();
			eligible = allowed;
			preparedMarketData = list.filter((md: any) => allowed.includes(norm(md)));
		}


		if(mode==="blacklist" && qualityEnabled()){
			const now=Date.now();
			preparedMarketData=preparedMarketData.filter(md=>!issue(md,now)&&
				this.candidatePoolManager?.verifiedForBatch(md.symbol,md.snapshotId));
		}
		if(sharedDiscovery()){
            const limit=Number(this.config.maxScanSymbols||0);
            const input=preparedMarketData.map(row=>row.symbol?row:{...row,symbol:row.contract});
            const qualified=new Set(preparedMarketData);
            const ranked=prepareQuantView({rows:input,allowed:eligible,limit},pool);
            const sealed=freezeRows(ranked);
            if(trace){
              const picked=new Set(sealed.map(norm));
              const available=new Set(eligible);
              const inPool=pool&&new Set(pool.map(s=>norm({symbol:s})));
              const excluded:Record<string,string>={};
              for(const row of list){
                const symbol=norm(row);
                if(picked.has(symbol))continue;
                excluded[row.symbol]=!available.has(symbol)?"outside_scope":inPool&&!inPool.has(symbol)?"outside_pool":
                  mode==="blacklist"&&qualityEnabled()&&!qualified.has(row)?issue(row,Date.now())||"unverified_batch":"limit";
              }
              trace.compare(sealed.map(quote),()=>[],excluded,list);
            }
            return [...sealed];
        }
        const spread = (md: any) => {
			try {
				const bid = Number(md?.bid || 0);
				const ask = Number(md?.ask || 0);
				const mid = Number(md?.price || (bid && ask ? (bid + ask) / 2 : 0));
				if (bid > 0 && ask >= bid && mid > 0) return (ask - bid) / mid;
			} catch {}
			return 1;
		};
		const avg5m = (md: any) => {
			try {
				return Number(md?.volumeAvg5m || md?.volume5m || 0);
			} catch {
				return 0;
			}
		};
		preparedMarketData = [...preparedMarketData].sort((a: any, b: any) => {
			const sa = spread(a),
				sb = spread(b);
			if (sa !== sb) return sa - sb;
			const va = avg5m(a),
				vb = avg5m(b);
			return vb - va;
		});
		const limit = Number(this.config.maxScanSymbols || 0);
		if (
			Number.isFinite(limit) &&
			limit > 0 &&
			preparedMarketData.length > limit
		) {
			preparedMarketData = preparedMarketData.slice(0, limit);
		}
		if (trace) {
			try {
				const rows = list.map(quote);
				const selected = new Set(preparedMarketData.map(norm));
				const candidates = pool && new Set(pool.map(symbol => norm({symbol})));
				const excluded: Record<string,string> = {};
				for (const row of rows) {
					const base = norm(row);
					if (!selected.has(base)) excluded[row.symbol] = !eligible.includes(base) ? "outside_scope" :
						candidates && !candidates.has(base) ? "outside_pool" : "limit";
				}
				trace.compare(preparedMarketData.map(quote), () =>
					prepareQuantView({rows,allowed:eligible,limit},pool), excluded,list);
			} catch { trace.error(); }
		}
		return preparedMarketData;
	}

	/**
	 * 中文注释：根据信号元数据推断方向（long/short），无明确方向则返回空字符串
	 */
	private inferSideFromSignal(signal: Signal): "long" | "short" | "" {
		try {
			return (
				normalizeSignalDirection(signal.direction) ||
				directionFromSignalMetadata(signal.metadata) ||
				""
			);
		} catch {
			return "";
		}
	}

	/**
	 * 中文注释：同向持仓感知抑制逻辑
	 * - 若存在同符号同方向持仓，且开仓时间在冷却窗口内，则跳过高质量信号的发射
	 * - 若无法获取开仓时间，则仅按“存在同向持仓”进行一次抑制
	 */
	private shouldEmitHighQualityWithPositionAware(signal: Signal): boolean {
		if (!this.positionAwareEnabled) return true;
		// Unified mode replaces only the window length; an existing same-side position still suppresses.
		const windowMs = symbolSideCooldownPolicy.mode==='unified' && signal.metadata?.unifiedCooldownAdmission === true
			? symbolSideCooldownPolicy.cooldownMs : this.positionAwareCooldownMs;
		const side = this.inferSideFromSignal(signal);
		if (!side) return true; // 无方向信息则不抑制
		let positions: any[] = [];
		try {
			positions = getLatestPositionsSnapshot() || [];
		} catch {
			positions = [];
		}
		if (!Array.isArray(positions) || positions.length === 0) return true;
		const sym = String(signal.symbol || "").toUpperCase();
		const now = Date.now();
		for (const p of positions) {
			try {
				const contract = String(p.contract || "").toUpperCase();
				const base = contract.replace("_USDT", "").replace("-USDT", "");
				const size = Number.parseFloat(String(p.size ?? "0"));
				const posSide = size > 0 ? "long" : size < 0 ? "short" : "";
				if (!posSide) continue;
				if (base === sym && posSide === side) {
					const openedRaw = p.create_time ?? p.openedAt ?? 0;
					const openedMs = Number.isFinite(Number(openedRaw))
						? Number(openedRaw)
						: 0;
					if (openedMs > 0) {
						const within = now - openedMs <= windowMs;
						if (within) return false;
						return true;
					}
					return false;
				}
			} catch {}
		}
		return true;
	}

	/**
	 * 中文注释：高质量信号全局速率限制（每分钟最多 hqMaxPerMinute 次）
	 */
	private passesHighQualityRateLimit(limit=this.hqMaxPerMinute): boolean {
		const now = Date.now();
		if (now - this.hqWindowStart >= 60_000) {
			this.hqWindowStart = now;
			this.hqCountInWindow = 0;
			this.hqDirectionCounts = { long: 0, short: 0 };
			this.hqClusterCounts = {};
			this.hqReservations.clear();
			// 中文注释：窗口翻转时恢复聚合器最小等级为运行配置值
			if (this.burstMinGradeActive) {
				this.signalAggregator.updateConfig({
					minGrade: this.config.minSignalGrade,
				});
				this.burstMinGradeActive = false;
			}
		}
		if (this.hqCountInWindow >= limit) {
			// 中文注释：达到上限时提升聚合器最小等级为 S，抑制后续候选
			if (!this.burstMinGradeActive && symbolSideCooldownPolicy.mode!=='unified') {
				this.signalAggregator.updateConfig({ minGrade: "S" });
				this.burstMinGradeActive = true;
			}
			return false;
		}
		return true;
	}

  private async finishSignalBeforeBridge(signal: Signal, reasonCode: string, accepted = false, notify = true) {
    const terminal: ScannerBridgeTerminalEvent = { signalId: signal.id, symbol: signal.symbol,
      grade: signal.grade, direction: this.inferSideFromSignal(signal) || undefined,
      route: 'scanner', reasonCode, accepted, createdAt: new Date().toISOString() };
    // A failed durable write must not become a processed signal with no terminal evidence.
    await saveScannerBridgeTerminal(terminal);
    if (notify) {
      try { scannerEventBus.emit('scanner:bridge_terminal', terminal); }
      catch (error) { logger.warn('发射门控终态已落库，监听器通知失败，等待对账:', error); }
    }
    await markSignalAsProcessed(signal.id);
  }

  private async reserveUnifiedSignal(signal: Signal): Promise<boolean> {
    if (!signal.metadata?.unifiedCooldownAdmission) return true;
    const generation = this.lifecycleGeneration;
    try {
      const policy = signal.metadata.unifiedCooldownPolicy;
      if (!policy) throw new Error("missing_frozen_cooldown_policy");
      const candidate = cooldownCandidate(signal);
      if (signal.metadata.unifiedCooldownScope !== candidate.scope) throw new Error("cooldown_execution_environment_changed");
      const result = await liveSignalCooldown.reserve(candidate, Date.now(), policy);
      if (result.eligible && (!this.isRunning || generation !== this.lifecycleGeneration || cooldownCandidate(signal).scope !== candidate.scope)) {
        await liveSignalCooldown.finish(signal.id,false,Date.now(),"scanner_stopped_before_emission");
        return false;
      }
      void recordScannerGateEvent({ signalId:signal.id,stage:"market_scanner",gateId:"unified_cooldown_reservation",
        action:result.eligible?"pass":"block",reasonCode:result.reason,symbol:signal.symbol,side:signal.direction,
        score:signal.score,metadata:{...result,policy} });
      return result.eligible;
    } catch(error) {
      logger.error(`统一冷却持久化失败，停止该信号发射: ${signal.symbol}`, error);
      void recordScannerGateEvent({ signalId:signal.id,stage:"market_scanner",gateId:"unified_cooldown_reservation",
        action:"block",reasonCode:"cooldown_store_unavailable",symbol:signal.symbol,metadata:{error:String(error)} });
      return false;
    }
  }

	private reserveHighQualityEmission(signal: Signal): {
		ok: boolean;
		reason: string;
	} {
		const side = this.inferSideFromSignal(signal);
		if (!this.shouldEmitHighQualityWithPositionAware(signal)) {
			return { ok: false, reason: "持仓感知抑制" };
		}
		if (!this.passesDirectionalConsistency(signal)) {
			return { ok: false, reason: "方向一致性未通过" };
		}
		if (!this.passesHighQualityRateLimit(symbolSideCooldownPolicy.mode==='unified' && signal.metadata?.unifiedCooldownAdmission ? symbolSideCooldownPolicy.unifiedHqMaxPerMinute : this.hqMaxPerMinute)) {
			return { ok: false, reason: "全局速率限制" };
		}
		if (!this.passesPortfolioBalance(signal)) {
			return { ok: false, reason: "组合方向暴露过度" };
		}
		if (!this.passesSymbolClusterExposure(signal)) {
			return { ok: false, reason: "相关板块暴露过度" };
		}

		this.hqCountInWindow++;
		if (side) this.hqDirectionCounts[side]++;
		const cluster = this.symbolCluster(signal.symbol);
		this.hqClusterCounts[cluster] = (this.hqClusterCounts[cluster] || 0) + 1;
		this.hqReservations.set(signal.id, {
			side: side || undefined,
			cluster,
			windowStart: this.hqWindowStart,
		});
		return { ok: true, reason: "通过" };
	}

	private handleBridgeTerminal(event: ScannerBridgeTerminalEvent, persistCooldown = true): void {
		if (!event.signalId) return;
    if (persistCooldown && liveSignalCooldown.initialized) {
      void liveSignalCooldown.finish(event.signalId,event.accepted,Date.now(),event.reasonCode)
        .catch(error=>logger.error("统一冷却终态写入失败，占位保留待核查:",error));
    }
		const reservation = this.hqReservations.get(event.signalId);
		if (!reservation) return;
		this.hqReservations.delete(event.signalId);
		if (event.accepted) return;
		if (reservation.windowStart !== this.hqWindowStart) return;

		this.hqCountInWindow = Math.max(0, this.hqCountInWindow - 1);
		if (reservation.side) {
			this.hqDirectionCounts[reservation.side] = Math.max(
				0,
				this.hqDirectionCounts[reservation.side] - 1,
			);
		}
		this.hqClusterCounts[reservation.cluster] = Math.max(
			0,
			(this.hqClusterCounts[reservation.cluster] || 0) - 1,
		);
		if (
			this.burstMinGradeActive &&
			this.hqCountInWindow < this.hqMaxPerMinute
		) {
			this.signalAggregator.updateConfig({
				minGrade: this.config.minSignalGrade,
			});
			this.burstMinGradeActive = false;
		}
		logger.info(
			`高质量信号未进入执行，回滚发射预算：${event.symbol} reason=${event.reasonCode}`,
		);
	}

	private symbolCluster(symbol: string): string {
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
			[
				"ADA",
				"DOT",
				"AVAX",
				"MATIC",
				"POL",
				"OP",
				"ARB",
				"APT",
				"SUI",
			].includes(base)
		)
			return "l1_l2";
		if (["TAO", "FET", "ASI", "RENDER", "RNDR", "NEAR", "WLD"].includes(base))
			return "ai";
		return base;
	}

	private passesSymbolClusterExposure(signal: Signal): boolean {
		const cluster = this.symbolCluster(signal.symbol);
		if (!cluster) return true;
		let count = this.hqClusterCounts[cluster] || 0;
		try {
			const positions = getLatestPositionsSnapshot() || [];
			for (const position of positions) {
				const size = Number.parseFloat(String(position?.size ?? "0"));
				if (size === 0) continue;
				const contract = String(position?.contract || position?.symbol || "");
				if (this.symbolCluster(contract) === cluster) count++;
			}
		} catch {}
		if (count >= 2 && signal.grade !== "S") return false;
		return true;
	}

	private passesPortfolioBalance(signal: Signal): boolean {
		const side = this.inferSideFromSignal(signal);
		if (!side) return true;
		let longCount = this.hqDirectionCounts.long;
		let shortCount = this.hqDirectionCounts.short;
		try {
			const positions = getLatestPositionsSnapshot() || [];
			for (const position of positions) {
				const size = Number.parseFloat(String(position?.size ?? "0"));
				if (size > 0) longCount++;
				if (size < 0) shortCount++;
			}
		} catch {}
		const nextLong = longCount + (side === "long" ? 1 : 0);
		const nextShort = shortCount + (side === "short" ? 1 : 0);
		const total = nextLong + nextShort;
		if (total < 3) return true;
		const maxShare = Math.max(nextLong, nextShort) / total;
		if (maxShare > 0.75 && signal.grade !== "S") return false;
		return true;
	}

	/**
	 * 中文注释：流动性分类（低流动性判定）
	 * - 依据价差百分比与短周期平均量进行判定
	 */

	/**
	 * 中文注释：高质量信号方向一致性检查
	 * - 从订单簿与形态/背离/MACD/突破元数据推断方向
	 * - 若存在明确方向且矛盾，则不发射高质量信号
	 */
	private passesDirectionalConsistency(signal: Signal): boolean {
		try {
			return shouldPassHighQualityDirectionalConsistency(
				this.inferSideFromSignal(signal),
				signal.metadata || {},
			);
		} catch {
			return true;
		}
	}

	/**
	 * 处理粗筛扫描（分层扫描模式）
	 * 接收全市场快照，筛选出活跃币种进入候选池
	 */
	private async handleCoarseScan(snapshots: MarketSnapshot[]): Promise<void> {
		if (!this.candidatePoolManager) {
			logger.warn("候选池管理器未初始化，跳过粗筛");
			return;
		}

		try {
			const result = await this.candidatePoolManager.coarseScan(snapshots);
			logger.info(
				`[粗筛] 完成: ${result.totalScanned} -> ${result.candidatesSelected} 个候选`,
			);

			// 发射候选池更新事件
			scannerEventBus.emit("scanner:candidate_pool_updated", {
				poolSize: result.candidatesSelected,
				candidates: result.candidates.map((c) => c.symbol),
			});
		} catch (error) {
			logger.error("[粗筛] 处理失败:", error);
		}
	}

	/**
	 * 处理精细扫描（分层扫描模式）
	 * 只处理候选池中的币种，运行完整过滤器链
	 */
	private handleFineScan(snapshots: MarketSnapshot[]): void {
		if (!this.candidatePoolManager) {
			logger.warn("候选池管理器未初始化，跳过精细扫描");
			return;
		}

		try {
			// 获取候选池中的币种
			const candidateSymbols = new Set(
				this.candidatePoolManager.getCandidateSymbols(),
			);

			if (candidateSymbols.size === 0) {
				logger.debug("[精细扫描] 候选池为空，跳过");
				return;
			}

			// 只保留候选池中的币种
			const filteredSnapshots = snapshots.filter((s) =>
				candidateSymbols.has(s.symbol),
			).map(row=>this.candidatePoolManager!.fineSnapshot(row));

			logger.info(
				`[精细扫描] 处理 ${filteredSnapshots.length}/${snapshots.length} 个候选币种`,
			);

			// 发射给数据聚合器处理（会触发 scanner:process 事件）
			if (filteredSnapshots.length > 0) {
				scannerEventBus.emit("market:snapshots", filteredSnapshots);
			}
		} catch (error) {
			logger.error("[精细扫描] 处理失败:", error);
		}
	}

	/**
	 * 启动扫描器
	 */
	async start(portfolioSource = false, controlledA = false, current:()=>boolean = ()=>true): Promise<void> {
		const startGeneration = this.lifecycleGeneration;
		await this.configReadyPromise;
    if (symbolSideCooldownPolicy.mode === "unified") {
      await liveSignalCooldown.reconcilePending(Date.now()).catch(error=>logger.warn("统一冷却启动对账失败，占位保留:",error));
    }
		if (
			!current() || this.disposed ||
			startGeneration !== this.lifecycleGeneration
		) {
			return;
		}

		if (!(await isTradingLoopsEnabled())) {
			logger.warn("自动交易循环总开关已关闭，跳过启动 Market Scanner");
			return;
		}
		if (
			!current() || this.disposed ||
			startGeneration !== this.lifecycleGeneration
		) {
			return;
		}

		if (this.isRunning) {
			if(sharedDiscovery() && this.portfolioSource!==portfolioSource) throw Error("discovery_bridge_conflict");
			if (portfolioSource) {
				this.portfolioSource = true;
				this.controlledA = controlledA;
			}
			logger.warn("Market Scanner 已在运行");
			return;
		}

		if (sharedDiscovery()) {
			sharedFeeds.configure(this.config);
			let releaseSignal: (() => void) | undefined;
			let releaseQuant: (() => void) | undefined;
			const listener=this.sharedProcess!;
			try {
				releaseSignal=sharedFeeds.acquire(portfolioSource?"portfolio":"scannerSignal");
				releaseQuant=portfolioSource?undefined:sharedFeeds.acquire("quant");
				scannerEventBus.on("scanner:process",listener);
				this.releaseFeeds=()=>{
					scannerEventBus.off("scanner:process",listener);
					releaseSignal?.();
					releaseQuant?.();
				};
				this.candidatePoolManager=sharedFeeds.pool;
				this.signalDeduplicator.start();
			} catch (error) {
				scannerEventBus.off("scanner:process",listener);
				releaseQuant?.();
				releaseSignal?.();
				this.releaseFeeds=undefined;
				throw error;
			}
		} else {
			this.signalDeduplicator.start();
		}
		this.portfolioSource = portfolioSource;
		this.controlledA = portfolioSource && controlledA;
		this.isRunning = true;
		this.stats.startTime = Date.now();

		logger.info("=== Market Scanner 启动 ===");
		if (this.config.tieredScanEnabled) {
			logger.info("分层扫描模式已启用");
			logger.info(`  粗筛间隔: ${this.config.coarseScanInterval / 1000}s`);
			logger.info(`  精细间隔: ${this.config.fineScanInterval / 1000}s`);
			logger.info(`  候选池容量: ${this.config.candidatePoolSize}`);
		}

		// 启动候选池管理器（分层模式）
		if(sharedDiscovery()){
			scannerEventBus.emit("scanner:started");
			return;
		}
		if (this.candidatePoolManager) {
			this.candidatePoolManager.start();
		}

		// 启动数据获取层
		if (this.restPoller) {
			this.restPoller.start();
		}

		if (this.wsStream) {
			const activeWsStream = this.wsStream;
			const timeoutMs = Math.max(
				1000,
				Number.parseInt(
					process.env.SCANNER_WS_START_TIMEOUT_MS || "8000",
					10,
				) || 8000,
			);
			try {
				await withStartupTimeout(
					activeWsStream.connect(),
					timeoutMs,
					"Market Scanner WebSocket 连接",
				);
				if (
					!this.isRunning ||
					this.disposed ||
					startGeneration !== this.lifecycleGeneration
				) {
					activeWsStream.disconnect();
					return;
				}
				// 仅订阅白名单允许的交易对
				try {
					await withStartupTimeout(
						this.refreshWsSubscriptions(),
						timeoutMs,
						"Market Scanner WebSocket 订阅",
					);
				} catch (error) {
					logger.warn(
						"Market Scanner WebSocket 订阅失败，继续使用 REST",
						error as any,
					);
				}
				if (
					!this.isRunning ||
					this.disposed ||
					startGeneration !== this.lifecycleGeneration
				) {
					if (this.wsStream === activeWsStream) activeWsStream.disconnect();
					return;
				}
			} catch (error) {
				logger.warn(
					"Market Scanner WebSocket 启动失败，继续使用 REST",
					error as any,
				);
			}
		}

		if (
			!this.isRunning ||
			this.disposed ||
			startGeneration !== this.lifecycleGeneration
		) {
			return;
		}
		// 启动数据聚合器
		this.dataAggregator.start();

		scannerEventBus.emit("scanner:started");

		logger.info("Market Scanner 已启动");
	}

	/**
	 * 停止扫描器
	 */
	releasePortfolioSource(): void {
		if(this.portfolioSource) this.stop();
	}

	stop(): void {
		if (sharedDiscovery() && this.isPrimaryScanner()) quantScans.activate(null);
		this.clearPendingScan();
		this.nextScannerStartAt = 0;
		this.lifecycleGeneration += 1;
		this.dataAcquisitionGeneration += 1;
		if (!this.isRunning) {
			this.portfolioSource = false;
			return;
		}

		this.isRunning = false;
		this.portfolioSource = false;

		logger.info("停止 Market Scanner...");

		// 停止候选池管理器
		if(this.releaseFeeds){
			this.releaseFeeds();
			this.releaseFeeds=undefined;
			this.candidatePoolManager=undefined;
			this.signalDeduplicator.stop();
			scannerEventBus.emit("scanner:stopped");
			return;
		}
		if (this.candidatePoolManager) {
			this.candidatePoolManager.stop();
		}

		// 停止所有组件
		if (this.restPoller) {
			this.restPoller.stop();
		}

		if (this.wsStream) {
			this.wsStream.disconnect();
		}

		this.dataAggregator.stop();
		this.dataAggregator.cancelPendingWork();
		this.signalDeduplicator.stop();
		this.pendingScannerProcess = null;

		scannerEventBus.emit("scanner:stopped");

		logger.info("Market Scanner 已停止");
	}

	/**
	 * 释放扫描器资源。
	 * 中文注释：重建 Scanner 前必须解绑全局事件监听，避免同一快照被多个旧实例重复处理。
	 */
	dispose(): void {
		this.disposed = true;
		this.stop();
		resetCandidatePoolManager();
		this.candidatePoolManager = undefined;
		this.dataAggregator?.dispose();
		this.signalDeduplicator.stop();
		this.pendingScannerProcess = null;
		for (const disposeListener of this.eventListenerDisposers.splice(0)) {
			disposeListener();
		}
	}

	/**
	 * 更新统计
	 */
	private async maybeResolveForwardEvaluationOutcomes(): Promise<void> {
		const now = Date.now();
		if (now - this.lastForwardOutcomeCheckAt < 60_000) return;
		this.lastForwardOutcomeCheckAt = now;
    if (symbolSideCooldownPolicy.mode === "unified") {
      await liveSignalCooldown.reconcilePending(now).catch(error=>logger.warn("统一冷却定期对账失败，占位保留:",error));
    }
    void resolveGateShadowOutcomes();
		try {
			const result = await resolveForwardEvaluationOutcomes(30);
			if (result.resolved > 0 || result.errors > 0) {
				logger.info(
					`前瞻评估到期结算: checked=${result.checked}, resolved=${result.resolved}, skipped=${result.skipped}, errors=${result.errors}`,
				);
			}
		} catch (error) {
			logger.warn(`前瞻评估到期结算失败: ${String(error)}`);
		}
	}

	/**
	 * 更新统计
	 */
	private updateStats(signal: Signal): void {
		this.stats.totalSignals++;
		this.stats.signalsByGrade[signal.grade]++;
	}

	/**
	 * 获取统计信息
	 */
	getStats() {
		const runtime = this.isRunning ? Date.now() - this.stats.startTime : 0;

		const baseStats = {
			exchange: this.config.exchange,
			sharedDiscovery: sharedDiscovery() ? {...quantScans.status(),consumers:sharedFeeds.consumers(),profile:profile(),tiered:this.config.tieredScanEnabled} : undefined,
			marketDataSource: scannerMarketSource(),
			executionEnvironment: process.env[`${this.config.exchange.toUpperCase()}_USE_TESTNET`] === "true" ? "testnet" : "mainnet",
			isRunning: this.isRunning,
			portfolioSource: this.isRunning && this.portfolioSource,
			runtime,
			runtimeFormatted: this.formatRuntime(runtime),
			signals: this.stats,
			scannerProcess: {
				running: this.scannerProcessRunning,
				pending: this.pendingScannerProcess !== null,
				mergedCount: this.scannerProcessMergedCount,
				lastDurationMs: this.lastScannerProcessDurationMs,
				nextStartAt: this.nextScannerStartAt,
				pendingAgeMs: this.pendingScannerSince ? Date.now()-this.pendingScannerSince : 0,
				stageDurationMs: {...this.scannerStageDurationMs},
			},
			dataAggregator: (sharedDiscovery()?sharedFeeds.aggregator:this.dataAggregator)?.getStats()
				?? {totalSymbols:0,restUpdated:0,wsUpdated:0,lastMarketUpdateTime:0,lastProcessTime:0},
			filterPipeline: this.filterPipeline.getStats(),
			signalAggregator: this.signalAggregator.getStats(),
			filterRegistry: {
				total: this.filterRegistry.count(),
				enabled: this.filterRegistry.countEnabled(),
			},
		};

		// 添加分层扫描统计
		if (this.config.tieredScanEnabled && this.candidatePoolManager) {
			return {
				...baseStats,
				tieredScan: {
					enabled: true,
					candidatePool: this.candidatePoolManager.getStats(),
					config: {
						coarseScanInterval: this.config.coarseScanInterval,
						fineScanInterval: this.config.fineScanInterval,
						candidatePoolSize: this.config.candidatePoolSize,
					},
				},
			};
		}

		return {
			...baseStats,
			tieredScan: { enabled: false },
		};
	}

	/**
	 * 格式化运行时间
	 */
	private formatRuntime(ms: number): string {
		const seconds = Math.floor(ms / 1000);
		const minutes = Math.floor(seconds / 60);
		const hours = Math.floor(minutes / 60);

		if (hours > 0) {
			return `${hours}小时${minutes % 60}分钟`;
		} else if (minutes > 0) {
			return `${minutes}分钟${seconds % 60}秒`;
		} else {
			return `${seconds}秒`;
		}
	}

	/**
	 * 获取过滤器注册表（用于外部配置）
	 */
    hasTemporaryGradeLimit() { return this.burstMinGradeActive; }

    async replaySettings() {
        await this.configReadyPromise;
        const stats=this.signalAggregator.getStats();
        return structuredClone({filters:this.filterRegistry.getAllConfigs(),pipeline:this.filterPipeline.getStats().config,
            dedup:this.getDeduplicatorConfig(),aggregator:stats.config,background:stats.maAlignmentBackgroundOnly});
    }

	getFilterRegistry(): FilterRegistry {
		return this.filterRegistry;
	}

	updateFilterConfig(
		filterId: string,
		updates: Partial<FilterConfig>,
	): boolean {
		// Transport changes never relax configured signal confirmation. Missing
		// closed-candle windows are rejected by the filters themselves.
		return this.filterRegistry.updateFilterConfig(filterId, updates);
	}

	setFilterEnabled(filterId: string, enabled: boolean): boolean {
		return this.updateFilterConfig(filterId, { enabled });
	}

	getPersistableFilterConfig(filterId: string): FilterConfig | undefined {
		const filter = this.filterRegistry.get(filterId);
		if (!filter) return undefined;
		const config: FilterConfig = {
			...filter.config,
			params: { ...filter.config.params },
		};
		return config;
	}

	/**
	 * 获取去重器配置
	 */
	getDeduplicatorConfig() {
		return this.signalDeduplicator.getStats().config;
	}

	/**
	 * 更新去重器配置
	 */
	updateDeduplicatorConfig(
		newConfig: Partial<
			import("./signals/signalDeduplicator").SignalDeduplicatorConfig
		>,
	): void {
		this.signalDeduplicator.updateConfig(newConfig);
	}

	/**
	 * 获取信号聚合器实例（用于API访问规则/统计）
	 */
	getSignalAggregator(): SignalAggregator {
		return this.signalAggregator;
	}

	/**
	 * 获取数据聚合器实例（供工具层读取市场数据，如资金费率）
	 */
	getDataAggregator(): MarketDataAggregator {
		if(sharedDiscovery()){
			if(!sharedFeeds.aggregator) throw Error("discovery_inactive");
			return sharedFeeds.aggregator;
		}
		return this.dataAggregator;
	}

	/**
	 * 更新配置
	 */
	updateConfig(newConfig: Partial<MarketScannerConfig>): void {
		const needsAcquisitionRebuild =
			newConfig.exchange !== undefined ||
			newConfig.restEnabled !== undefined ||
			newConfig.wsEnabled !== undefined;
		const needsAggregatorRestart =
			this.isRunning && newConfig.processInterval !== undefined;
		const needsTieredSync =
			Object.keys(DISCOVERY_FIELDS).some(key => newConfig[key as keyof DiscoveryConfig] !== undefined) ||
			newConfig.tieredScanEnabled !== undefined ||
			newConfig.candidatePoolSize !== undefined ||
			newConfig.candidateMinVolume !== undefined ||
			newConfig.candidateMaxSpreadPct !== undefined ||
			newConfig.coarseScanInterval !== undefined ||
			newConfig.fineScanInterval !== undefined;

		Object.assign(this.config, newConfig);

		if(sharedDiscovery()){
			if(this.isRunning && (needsAcquisitionRebuild || needsTieredSync ||
				newConfig.processInterval!==undefined || newConfig.restInterval!==undefined)){
				quantScans.invalidate();
				this.lifecycleGeneration++;
				this.clearPendingScan();
				sharedFeeds.configure(this.config);
				this.candidatePoolManager=sharedFeeds.pool;
			}
		} else if (needsAcquisitionRebuild) {
			this.rebuildDataAcquisitionComponents();
		} else if (
			this.restPoller &&
			(newConfig.restInterval !== undefined ||
				newConfig.tieredScanEnabled !== undefined ||
				newConfig.coarseScanInterval !== undefined ||
				newConfig.fineScanInterval !== undefined)
		) {
			this.restPoller.updateConfig({
				interval: this.config.restInterval,
				enabled: this.config.restEnabled,
				tieredScanEnabled: this.config.tieredScanEnabled,
				coarseInterval: this.config.coarseScanInterval,
				fineInterval: this.config.fineScanInterval,
			});
		}

		if (!sharedDiscovery() && newConfig.processInterval !== undefined) {
			if (needsAggregatorRestart) this.dataAggregator.stop();
			this.dataAggregator.updateConfig({
				processInterval: this.config.processInterval,
			});
			if (needsAggregatorRestart) this.dataAggregator.start();
		}

		// 中文注释：同步更新去重器与聚合器的关键参数（无需重启）
		if (newConfig.signalCooldown !== undefined) {
			this.signalDeduplicator.updateConfig({
				cooldownMs: this.config.signalCooldown,
			});
		}
		if (newConfig.minSignalGrade !== undefined) {
			this.signalAggregator.updateConfig({
				minGrade: this.config.minSignalGrade,
			});
		}
		if (this.persistedConfigReady && needsTieredSync) {
			this.syncCandidatePoolManager();
		}

		logger.info("配置已更新", this.config);
	}

	/**
	 * 中文注释：仅重建数据采集层，避免重建扫描器本体导致事件监听器重复注册。
	 */
	private rebuildDataAcquisitionComponents(): void {
		const wasRunning = this.isRunning;
		const acquisitionGeneration = ++this.dataAcquisitionGeneration;

		if (this.restPoller) {
			this.restPoller.stop();
			this.restPoller = undefined;
		}
		if (this.wsStream) {
			this.wsStream.disconnect();
			this.wsStream = undefined;
		}
		this.wsSubscribed.clear();

		if (this.config.exchange === "okx") {
			if (this.config.restEnabled) {
				this.restPoller = new OkxRestPoller({
					interval: this.config.restInterval,
					enabled: true,
					tieredScanEnabled: this.config.tieredScanEnabled,
					coarseInterval: this.config.coarseScanInterval,
					fineInterval: this.config.fineScanInterval,
				});
			}
			if (this.config.wsEnabled) {
				this.wsStream = new OkxWebSocketStream({ enabled: true });
			}
		} else if (this.config.exchange === "binance") {
			if (scannerUsesMainnet()) { this.config.restEnabled = true; this.config.wsEnabled = false; }
			if (this.config.restEnabled) {
				this.restPoller = new BinanceRestPoller({
					interval: this.config.restInterval,
					enabled: true,
					tieredScanEnabled: this.config.tieredScanEnabled,
					coarseInterval: this.config.coarseScanInterval,
					fineInterval: this.config.fineScanInterval,
				});
			}
			if (this.config.wsEnabled) {
				this.wsStream = new BinanceWebSocketStream({ enabled: true });
			}
		} else if (this.config.exchange === "gate") {
			if (this.config.restEnabled) {
				this.restPoller = new GateRestPoller({
					pollInterval: this.config.restInterval,
					layeredScan: {
						enabled: this.config.tieredScanEnabled,
						coarseIntervalMs: this.config.coarseScanInterval,
						fineIntervalMs: this.config.fineScanInterval,
					},
				});
			}
		}

		if (!wasRunning) return;

		if (this.restPoller) this.restPoller.start();
		if (this.wsStream) {
			const activeWsStream = this.wsStream;
			const timeoutMs = Math.max(
				1000,
				Number.parseInt(
					process.env.SCANNER_WS_START_TIMEOUT_MS || "8000",
					10,
				) || 8000,
			);
			void withStartupTimeout(
				activeWsStream.connect(),
				timeoutMs,
				"Market Scanner WebSocket 连接",
			)
				.then(() => {
					if (
						!this.isRunning ||
						this.disposed ||
						acquisitionGeneration !== this.dataAcquisitionGeneration ||
						this.wsStream !== activeWsStream
					) {
						if (!this.wsStream || this.wsStream === activeWsStream) {
							activeWsStream.disconnect();
						}
						return;
					}
					return withStartupTimeout(
						this.refreshWsSubscriptions(),
						timeoutMs,
						"Market Scanner WebSocket 订阅",
					);
				})
				.catch((error) =>
					logger.warn("重建 WebSocket 数据流失败，继续使用 REST", error),
				);
		}
	}

	/**
	 * 刷新WebSocket订阅，黑名单模式优先订阅候选池，避免全 universe 订阅过多。
	 */
	private async refreshWsSubscriptions(): Promise<void> {
		if (!this.wsStream || !this.config.wsEnabled) return;
		let allowed: string[] = [];
		try {
			allowed = await getAllowedSymbols();
		} catch {
			allowed = [];
		}

		let targets = allowed;
		try {
			const { getSymbolFilterMode } = await import("../system/symbolRegistry");
			const mode = await getSymbolFilterMode();
			const candidateSymbols =
				this.candidatePoolManager?.getCandidateSymbols() || [];
			if (mode === "blacklist" && candidateSymbols.length > 0) {
				const allowedSet = new Set(allowed);
				targets = candidateSymbols
					.map((symbol) =>
						String(symbol)
							.replace(/[-_]?USDT$/i, "")
							.toUpperCase(),
					)
					.filter((symbol) => allowedSet.size === 0 || allowedSet.has(symbol));
			}
		} catch {}
		const maxSubscriptions = Math.max(
			1,
			Number.parseInt(process.env.SCANNER_WS_MAX_SUBSCRIPTIONS || "50") || 50,
		);
		const targetContracts = new Set<string>(
			targets.slice(0, maxSubscriptions).map((s) => toContract(s)),
		);

		const toUnsub: string[] = [];
		for (const c of this.wsSubscribed) {
			if (!targetContracts.has(c)) toUnsub.push(c);
		}
		if (toUnsub.length > 0) {
			try {
				this.wsStream.unsubscribe(toUnsub);
				toUnsub.forEach((c) => this.wsSubscribed.delete(c));
			} catch {}
		}

		const toSub: string[] = [];
		for (const c of targetContracts) {
			if (!this.wsSubscribed.has(c)) toSub.push(c);
		}
		if (toSub.length > 0) {
			try {
				this.wsStream.subscribe(toSub);
				toSub.forEach((c) => this.wsSubscribed.add(c));
			} catch {}
		}
	}

	/**
	 * 获取候选池管理器（分层扫描模式）
	 */
	getCandidatePoolManager(): CandidatePoolManager | undefined {
		return this.candidatePoolManager;
	}

	/**
	 * 获取候选池中的币种列表
	 */
	getCandidateSymbols(): string[] {
		if (this.candidatePoolManager) {
			return this.candidatePoolManager.getCandidateSymbols();
		}
		return [];
	}

	/**
	 * 检查是否启用了分层扫描
	 */
	isTieredScanEnabled(): boolean {
		return this.config.tieredScanEnabled;
	}

	/**
	 * 打印状态报告
	 */
	printStatus(): void {
		const stats = this.getStats();

		logger.info("\n" + "=".repeat(60));
		logger.info("Market Scanner 状态报告");
		logger.info("=".repeat(60));
		logger.info(`运行状态: ${stats.isRunning ? "运行中" : "已停止"}`);
		logger.info(`运行时长: ${stats.runtimeFormatted}`);
		logger.info(`交易所: ${this.config.exchange.toUpperCase()}`);
		logger.info(
			`分层扫描: ${this.config.tieredScanEnabled ? "已启用" : "未启用"}`,
		);
		if (this.config.tieredScanEnabled && this.candidatePoolManager) {
			const poolStats = this.candidatePoolManager.getStats();
			logger.info(
				`  候选池大小: ${poolStats.poolSize}/${poolStats.maxPoolSize}`,
			);
			logger.info(`  粗筛次数: ${poolStats.totalCoarseScans}`);
			logger.info(`  平均池大小: ${poolStats.avgPoolSize.toFixed(1)}`);
		}
		logger.info(
			`每分钟高质量上限: ${this.hqMaxPerMinute}, 当前窗口计数: ${this.hqCountInWindow}`,
		);
		logger.info(`同向持仓抑制窗口(ms): ${this.positionAwareCooldownMs}`);
		logger.info("\n--- 信号统计 ---");
		logger.info(`总信号数: ${stats.signals.totalSignals}`);
		logger.info(`  S级: ${stats.signals.signalsByGrade.S}`);
		logger.info(`  A级: ${stats.signals.signalsByGrade.A}`);
		logger.info(`  B级: ${stats.signals.signalsByGrade.B}`);
		logger.info(`  C级: ${stats.signals.signalsByGrade.C}`);
		try {
			const dedupCfg = this.getDeduplicatorConfig();
			const cg = (dedupCfg as any).cooldownByGrade || {};
			logger.info("\n--- 去重器配置 ---");
			logger.info(
				`冷却(ms): ${dedupCfg.cooldownMs}, 阈值Δ分: ${dedupCfg.minScoreDelta}, 升级绕过: ${dedupCfg.gradeUpgradeBypass ? "是" : "否"}, 指纹绕过: ${dedupCfg.fingerprintByFilters ? "是" : "否"}`,
			);
			logger.info(`分级冷却: S=${cg.S ?? "-"}, A=${cg.A ?? "-"}`);
		} catch {}
		logger.info("\n--- 数据统计 ---");
		logger.info(`跟踪交易对: ${stats.dataAggregator.totalSymbols}`);
		logger.info(`REST更新: ${stats.dataAggregator.restUpdated}`);
		logger.info(`WS更新: ${stats.dataAggregator.wsUpdated}`);
		logger.info("\n--- 过滤器统计 ---");
		logger.info(`总过滤器: ${stats.filterRegistry.total}`);
		logger.info(`已启用: ${stats.filterRegistry.enabled}`);
		try {
			const snapshot = scannerEventBus.getFilterStatsSnapshot();
			const ids = Object.keys(snapshot);
			logger.info(`\n过滤器耗时与缺失率（分位数）: ${ids.length} 项`);
			for (const id of ids) {
				const s = snapshot[id];
				logger.info(
					`  ${id}: runs=${s.runs}, missRate=${s.missRate.toFixed(2)}%, avg=${s.avgDuration.toFixed(2)}ms, p50=${s.p50.toFixed(2)}ms, p90=${s.p90.toFixed(2)}ms, p99=${s.p99.toFixed(2)}ms`,
				);
			}
		} catch {}
		logger.info("=".repeat(60) + "\n");
	}
}

// 导出单例创建函数
let scannerInstance: MarketScanner | null = null;

export function peekPrimaryScannerRunning() {
	return scannerInstance?.isPrimaryScanner() ?? false;
}

// Sampling must never construct a scanner or acquire a discovery lease.
export function peekScannerResourceStats() {
	const aggregator = sharedDiscovery() ? sharedFeeds.aggregator : scannerInstance?.getDataAggregator();
	return aggregator?.getResourceStats();
}

/**
 * Side-effect-free read-only cold-start accessor for existing scanner rolling series.
 * NEVER constructs a MarketScanner instance or acquires a discovery lease.
 * Enforces exact exchange, assetClass (`crypto_perp`), and mainnet network match (v2 Section 5.1).
 */
export function peekExistingScannerSeries(
	symbol: string,
	expectedExchange: string,
	assetClass: "crypto_perp" | "us_equity" = "crypto_perp",
	maxAgeMs = 70 * 60_000,
	now = Date.now(),
): ReadonlyArray<{ readonly ts: number; readonly price: number }> | null {
	if (assetClass !== "crypto_perp") return null;
	const targetEx = String(expectedExchange || "").trim().toLowerCase();
	const activeEx = String(process.env.EXCHANGE || "gate").trim().toLowerCase();
	if (!targetEx || activeEx !== targetEx) return null;
	// Board feeds always read public MAINNET quotes: never mix testnet scanner prices into mainnet boards!
	const envPrefix = targetEx.toUpperCase();
	const usingTestnet = process.env[`${envPrefix}_USE_TESTNET`] === "true" || (targetEx === "okx" && process.env.OKX_DEMO === "true");
	// A stale discovery lease or invalid source must not block the board's own
	// public feed, or import data from the execution network by mistake.
	try {
		if (!scannerUsesMainnet() && usingTestnet) return null;
		if (sharedDiscovery() && !sharedFeeds.current()) return null;
	} catch {
		return null;
	}
	const aggregator = sharedDiscovery() ? sharedFeeds.aggregator : scannerInstance?.getDataAggregator();
	if (!aggregator) return null;
	return aggregator.readImmutableSeriesSnapshot(symbol, maxAgeMs, now);
}

export function getMarketScanner(
	config?: Partial<MarketScannerConfig>,
): MarketScanner {
	if (!scannerInstance) {
		scannerInstance = new MarketScanner(config);
	}
	return scannerInstance;
}

export function resetMarketScanner(): void {
	if (scannerInstance) {
		scannerInstance.dispose();
		scannerInstance = null;
	}
}
