import {MAX_EXCHANGE_CLOCK_SKEW_MS,spreadBps,qualityEnabled} from "../../marketDiscovery/quality";
import { observedFundingRate } from "../../services/fundingRateHistory";
import { scannerUsesMainnet } from "../../services/scannerMarketSource";
/**
 * quant.ai - 市场数据聚合器
 * 合并 REST 和 WebSocket 数据，维护全市场状态
 */
import { createLogger } from "../../utils/loggerUtils";
import { MarketData, MarketSnapshot, TickData } from "../types";
import {
	getFundingRateFromCache,
	getOpenInterestFromCache,
	setFundingRateCache,
	setOpenInterestCache,
} from "../../services/cacheTools";
import { createScannerMarketClient } from "../../services/scannerMarketClient";
import { scannerEventBus } from "../utils/eventBus";
import { RollingWindowSeries } from "../utils/timeSeriesWindows";
import { scannerMarketDataCache } from "../../services/scannerMarketDataCache";
import { attachIndicators } from "../../services/indicatorService";
import {
	getSymbolFilterMode,
	getAllowedSymbols,
	registerDiscoveredSymbol,
} from "../../system/symbolRegistry";
import { discoveryReader } from "../../marketDiscovery/compatibility";

const logger = createLogger({ name: "market-data-aggregator", level: "info" });

function normalizeBaseSymbol(symbol: unknown): string {
	return String(symbol || "")
		.toUpperCase()
		.replace(/[-_]?USDT$/i, "")
		.trim();
}

function getCandidateBaseSet(): Set<string> | null {
	const manager = discoveryReader.read("aggregator");
	if (!manager?.running) {
		return null;
	}
	return new Set(
		manager.symbols.map((symbol) => normalizeBaseSymbol(symbol)),
	);
}

/**
 * 市场数据条目（内部）
 */
interface MarketDataEntry extends MarketData {
	lastRestUpdate: number; // 最后REST更新时间
	lastWsUpdate: number; // 最后WS更新时间
}

/**
 * 聚合器配置
 */
export interface MarketDataAggregatorConfig {
	useOpenInterestCache?: boolean;
	fetchOpenInterestIfMissing?: boolean;
	derivativeEnrichMaxFetches?: number;
	enabled: boolean;
	dataExpiry: number; // 数据过期时间（毫秒）
	minUpdateInterval: number; // 最小更新间隔（毫秒）
	processInterval: number; // 处理间隔（毫秒）
	useFundingRateCache?: boolean; // 是否使用统一资金费率缓存填充
	fetchFundingRateIfMissing?: boolean; // 若快照/缓存缺失是否回退直连交易所
}

const HL20_TTL_MS = 120_000;

/**
 * 市场数据聚合器
 * 负责合并来自不同源的市场数据，并定期触发过滤引擎
 */
export class MarketDataAggregator {
	private config: MarketDataAggregatorConfig;
	private marketState: Map<string, MarketDataEntry> = new Map();
	private processTimer?: NodeJS.Timeout;
	private lastProcessTime: number = 0;
	// 中文注释：每个symbol的滑窗时间序列，用于计算短周期价格变化与近似成交量
	private series: Map<string, RollingWindowSeries> = new Map();
	// 中文注释：20周期高低点的简单缓存，减少重复K线拉取
	private hl20Cache: Map<
		string,
		{ ts: number; high20?: number; low20?: number }
	> = new Map();
	// 中文注释：限制同时进行的HL20获取数量，避免触发交易所限流
	private hlFetchesInFlight: number = 0;
	private maxHlFetches: number = 5;
	// 中文注释：REST 快照高频进入时按 symbol 合并为最新值，避免异步监听器重入放大远程请求。
	private pendingSnapshots: Map<string, MarketSnapshot> = new Map();
	private snapshotDrainRunning = false;
	private processRunning = false;
	private processPending = false;
	private processResumeTimer?: ReturnType<typeof setTimeout>;
	private skippedOrMergedProcessCount = 0;
	private lastProcessDurationMs = 0;
	private processOverrunCount = 0;
	private enrichmentRunning = false;
	private enrichmentPending = false;
	private enrichmentSkippedCount = 0;
	// 中文注释：stop/reset 后使在途异步任务失效，防止旧实例继续发射扫描事件。
	private lifecycleGeneration = 0;
	private disposed = false;
	private readonly snapshotsListener = (snapshots: MarketSnapshot[]) => {
		void this.enqueueSnapshots(snapshots);
	};
	private readonly tickListener = (tick: TickData) => {
		this.handleTick(tick);
	};

	constructor(config?: Partial<MarketDataAggregatorConfig>) {
		this.config = {
			enabled: true,
			dataExpiry: 300000, // 5分钟过期
			minUpdateInterval: 1000, // 最小1秒更新间隔
			processInterval: 5000, // 每5秒处理一次
			useFundingRateCache: true,
			fetchFundingRateIfMissing: false,
			useOpenInterestCache: true,
			get fetchOpenInterestIfMissing() { return (process.env.SCANNER_FETCH_OI_IF_MISSING || "true") !== "false"; },
			get derivativeEnrichMaxFetches() { return Number.parseInt(process.env.SCANNER_DERIVATIVE_ENRICH_MAX_FETCHES || "10") || 10; },
			...config,
		};

		logger.info("Market Data Aggregator 初始化", this.config);

		// 监听事件
		this.setupEventListeners();
	}

	/**
	 * 设置事件监听器
	 */
	private setupEventListeners(): void {
		// 监听 REST 快照
		scannerEventBus.on("market:snapshots", this.snapshotsListener);

		// 监听 WebSocket Tick
		scannerEventBus.on("market:tick", this.tickListener);
	}

	/**
	 * 启动
	 */
	start(): void {
		if (this.disposed) {
			logger.warn("Market Data Aggregator 已释放，不能重新启动");
			return;
		}
		if (!this.config.enabled) {
			logger.warn("Market Data Aggregator 未启用");
			return;
		}

		if (this.processTimer) return;

		// 启动定时处理
		this.processTimer = setInterval(() => {
			this.process();
		}, this.config.processInterval);

		logger.info("Market Data Aggregator 已启动");
	}

	/**
	 * 停止
	 */
	stop(): void {
		if (this.processResumeTimer) clearTimeout(this.processResumeTimer);
		this.processResumeTimer = undefined;
		if (this.processTimer) {
			clearInterval(this.processTimer);
			this.processTimer = undefined;
		}

		logger.info("Market Data Aggregator 已停止");
	}

	cancelPendingWork(): void {
		if (this.processResumeTimer) clearTimeout(this.processResumeTimer);
		this.processResumeTimer = undefined;
		this.lastProcessTime = 0;
		this.lifecycleGeneration += 1;
		this.pendingSnapshots.clear();
		this.snapshotDrainRunning = false;
		this.processRunning = false;
		this.processPending = false;
		this.enrichmentRunning = false;
		this.enrichmentPending = false;
	}

	/**
	 * 释放聚合器资源。
	 * 中文注释：实例销毁时必须解除全局事件总线监听，避免重建后重复处理市场数据。
	 */
	dispose(): void {
		this.disposed = true;
		this.stop();
		this.cancelPendingWork();
		scannerEventBus.off("market:snapshots", this.snapshotsListener);
		scannerEventBus.off("market:tick", this.tickListener);
	}

	private isActive(generation: number): boolean {
		return !this.disposed && generation === this.lifecycleGeneration;
	}

	/**
	 * 处理 REST 快照
	 */
	private async enqueueSnapshots(snapshots: MarketSnapshot[]): Promise<void> {
		const generation = this.lifecycleGeneration;
		if (!this.isActive(generation)) return;
		if (!Array.isArray(snapshots) || snapshots.length === 0) return;

		for (const snapshot of snapshots) {
			const symbol = String(snapshot?.symbol || "");
			if (!symbol) continue;
			if (this.pendingSnapshots.has(symbol)) {
				this.skippedOrMergedProcessCount++;
			}
			const prevPending = this.pendingSnapshots.get(symbol);
			const shouldReplacePending =
				!prevPending ||
				prevPending.timestamp < snapshot.timestamp ||
				(prevPending.timestamp === snapshot.timestamp &&
					(Boolean(snapshot.snapshotId) ||
						(snapshot.bid !== undefined &&
							snapshot.ask !== undefined &&
							(prevPending.bid === undefined || prevPending.ask === undefined))));
			if (shouldReplacePending) this.pendingSnapshots.set(symbol, snapshot);
		}

		if (this.snapshotDrainRunning) {
			this.skippedOrMergedProcessCount++;
			return;
		}

		this.snapshotDrainRunning = true;
		try {
			while (this.isActive(generation) && this.pendingSnapshots.size > 0) {
				const batch = Array.from(this.pendingSnapshots.values());
				this.pendingSnapshots.clear();
				await this.handleSnapshots(batch, generation);
			}
		} catch (error) {
			logger.error("处理合并市场快照失败:", error);
			scannerEventBus.emit("scanner:error", error as Error);
		} finally {
			if (this.isActive(generation)) this.snapshotDrainRunning = false;
		}
	}

	private async handleSnapshots(
		snapshots: MarketSnapshot[],
		generation: number,
	): Promise<void> {
		const now = Date.now();
		// 中文注释：预先读取符号过滤模式与允许列表（10秒级缓存），用于控制后续K线拉取
		let mode: "whitelist" | "blacklist" = "whitelist";
		let allowed: string[] = [];
		try {
			mode = await getSymbolFilterMode();
			allowed = await getAllowedSymbols();
		} catch {}
		if (!this.isActive(generation)) return;
		const allowedSet = new Set(
			allowed.map((symbol) => normalizeBaseSymbol(symbol)),
		);
		const candidateSet = mode === "blacklist" ? getCandidateBaseSet() : null;
		const allowExpensiveFetch = (symbol: string) =>
			mode !== "blacklist" ||
			candidateSet === null ||
			candidateSet.has(normalizeBaseSymbol(symbol));

		for (const snapshot of snapshots) {
			if (!this.isActive(generation)) return;
			const existing = this.marketState.get(snapshot.symbol);
			if(!Number.isFinite(snapshot.timestamp)||snapshot.timestamp<=0||snapshot.timestamp>now+MAX_EXCHANGE_CLOCK_SKEW_MS)continue;
			if(existing && existing.lastRestUpdate>=snapshot.timestamp){
				if(existing.lastRestUpdate===snapshot.timestamp && snapshot.snapshotId){
					existing.snapshotId=snapshot.snapshotId;
					const hasBook=snapshot.bid!==undefined && snapshot.ask!==undefined && snapshot.quoteReceivedAt;
					const missingBook=existing.bid===undefined || existing.ask===undefined;
					if(hasBook && (missingBook || (snapshot.quoteAt??0)>(existing.quoteAt??0))){
						Object.assign(existing,{quoteAt:snapshot.quoteAt,quoteReceivedAt:snapshot.quoteReceivedAt,
							bid:snapshot.bid,ask:snapshot.ask,spreadBps:spreadBps(snapshot.bid,snapshot.ask)});
					}
				}
				continue;
			}

			// 中文注释：统一填充资金费率（优先快照→缓存→直连）
			let fundingRate = snapshot.funding_rate;
			try {
				if (!Number.isFinite(fundingRate)) {
					if (this.config.useFundingRateCache) {
						const cached = getFundingRateFromCache(scannerUsesMainnet() ? "scanner:mainnet:" + snapshot.symbol : snapshot.symbol);
						if (cached !== null && Number.isFinite(cached))
							fundingRate = cached;
					}
					if (
						!Number.isFinite(fundingRate) &&
						this.config.fetchFundingRateIfMissing &&
						allowExpensiveFetch(snapshot.symbol)
					) {
						const client = createScannerMarketClient();
						const contract = this.toContract(snapshot.symbol);
						const fr: any = await client.getFundingRate(contract);
						if (!this.isActive(generation)) return;
						const r = observedFundingRate(fr?.r ?? fr?.funding_rate);
						if (Number.isFinite(r)) {
							fundingRate = r;
							try {
								setFundingRateCache(scannerUsesMainnet() ? "scanner:mainnet:" + snapshot.symbol : snapshot.symbol, r);
							} catch {}
						}
					}
				}
			} catch {}

			// 创建或更新市场数据
			const entry: MarketDataEntry = {
				symbol: snapshot.symbol,
				price: snapshot.price,
				priceSource: snapshot.priceSource ? { ...snapshot.priceSource } : undefined,
				timestamp: snapshot.timestamp, assembledAt:now,receivedAt:snapshot.receivedAt??snapshot.timestamp,
				timeBasis:snapshot.timeBasis,snapshotId:snapshot.snapshotId,
				quoteAt:snapshot.quoteAt??snapshot.timestamp,quoteReceivedAt:snapshot.quoteReceivedAt,
				spreadBps:spreadBps(snapshot.bid,snapshot.ask),
				assetClass: snapshot.assetClass || "crypto_perp",
				instrumentId: snapshot.instrumentId,
				venue: snapshot.venue,
				underlyingSymbol: snapshot.underlyingSymbol,
				tradingMode: snapshot.tradingMode,
				lastRestUpdate: Number.isFinite(snapshot.timestamp) && snapshot.timestamp <= now + MAX_EXCHANGE_CLOCK_SKEW_MS ? snapshot.timestamp : 0,
				lastWsUpdate: existing?.lastWsUpdate || 0,

				// 从快照更新
				volume24h: snapshot.volume24h,
				quoteVolume24h: snapshot.quoteVolume24h,
				quoteVolume24hAt: snapshot.quoteVolume24hAt,
				quoteVolume24hSource: snapshot.quoteVolume24hSource,
				priceChange24h: snapshot.priceChange24h,
				high24h: snapshot.high24h,
				low24h: snapshot.low24h,
				bid: snapshot.bid,
				ask: snapshot.ask,
				funding_rate: fundingRate,
				open_interest: snapshot.open_interest,

				// 保留现有的短期数据（如果有）
				priceChange1m: existing?.priceChange1m,
				priceChange5m: existing?.priceChange5m,
				priceChange15m: existing?.priceChange15m,
				priceChange1h: existing?.priceChange1h,
				volume1m: existing?.volume1m,
				volume5m: existing?.volume5m,
				volume15m: existing?.volume15m,
				volume1h: existing?.volume1h,
				volumeAvg5m: existing?.volumeAvg5m,
				volumeAvg1h: existing?.volumeAvg1h,
				volumeAvg24h: existing?.volumeAvg24h,
			};

			const latest=this.marketState.get(snapshot.symbol);
			if(latest && latest.lastWsUpdate>=snapshot.timestamp){
				Object.assign(entry,{
					price:latest.price,priceSource:latest.priceSource,timestamp:latest.timestamp,
					lastWsUpdate:latest.lastWsUpdate,receivedAt:latest.receivedAt,timeBasis:latest.timeBasis,
					priceChange1m:latest.priceChange1m,priceChange5m:latest.priceChange5m,
					priceChange15m:latest.priceChange15m,priceChange1h:latest.priceChange1h,
					volume1m:latest.volume1m,volume5m:latest.volume5m,
					volume15m:latest.volume15m,volume1h:latest.volume1h,
					volumeAvg5m:latest.volumeAvg5m,volumeAvg1h:latest.volumeAvg1h,volumeAvg24h:latest.volumeAvg24h,
					high20:latest.high20,low20:latest.low20,
				});
				if(!qualityEnabled() || ((latest.quoteAt??0)>=(entry.quoteAt??0)&&(latest.bid!==undefined||latest.ask!==undefined)))
					Object.assign(entry,{bid:latest.bid,ask:latest.ask,quoteAt:latest.quoteAt,
						quoteReceivedAt:latest.quoteReceivedAt,spreadBps:latest.spreadBps});
				if((latest.quoteVolume24hAt??0)>(entry.quoteVolume24hAt??0))Object.assign(entry,{
					quoteVolume24h:latest.quoteVolume24h,quoteVolume24hAt:latest.quoteVolume24hAt,quoteVolume24hSource:latest.quoteVolume24hSource});
				this.marketState.set(snapshot.symbol,entry);
			} else {
				this.marketState.set(snapshot.symbol, entry);

				// 中文注释：更新时间序列滑窗，并计算短周期指标与均值
				const s = this.getSeries(snapshot.symbol);
				s.updateFromSnapshot(snapshot.price, snapshot.volume24h, snapshot.timestamp);
				this.applyComputedWindows(entry, s);
			}

			// 中文注释：异步更新20周期高低点（15m周期下取最近20根收盘的极值，简化版本）
			try {
				const base = normalizeBaseSymbol(snapshot.symbol);
				if (mode === "blacklist") {
					// 黑名单模式下，注册已发现币种，并仅对允许列表进行HL计算
					try {
						registerDiscoveredSymbol(base);
					} catch {}
				}
				// 仅对允许的币种计算HL20，避免无关交易对触发额外K线请求
				if (allowedSet.has(base) && allowExpensiveFetch(base)) {
					void this.updateHighLow20(snapshot.symbol, generation);
				}
			} catch {}
		}

		logger.info(`更新了 ${snapshots.length} 个交易对数据（REST）`);

		// 立即触发一次处理
		if (this.isActive(generation)) void this.process(true, generation);
	}

	/**
	 * 处理 WebSocket Tick
	 */
	private handleTick(tick: TickData): void {
		if (this.disposed) return;
		const existing = this.marketState.get(tick.symbol);
		const receivedAt=Date.now();
		if(!Number.isFinite(tick.timestamp)||tick.timestamp<=0||tick.timestamp>receivedAt+MAX_EXCHANGE_CLOCK_SKEW_MS||tick.timestamp<=(existing?.timestamp??0))return;
		const keepBook=qualityEnabled() && existing && tick.bid===undefined && tick.ask===undefined;
		const times={receivedAt,assembledAt:receivedAt,timeBasis:tick.timeBasis??"exchange" as const,
			...(keepBook?{}:{quoteAt:tick.timestamp,quoteReceivedAt:receivedAt,spreadBps:spreadBps(tick.bid,tick.ask)})};

		if (!existing) {
			// 如果没有基础数据，只更新基本信息
			const entry: MarketDataEntry = {
				symbol: tick.symbol,...times,
				price: tick.price,
				priceSource: tick.priceSource ? { ...tick.priceSource } : undefined,
				timestamp: tick.timestamp,
				assetClass: "crypto_perp",
				lastRestUpdate: 0,
				lastWsUpdate: tick.timestamp,
				quoteVolume24h: tick.quoteVolume24h,
				quoteVolume24hAt: tick.quoteVolume24hAt,
				quoteVolume24hSource: tick.quoteVolume24hSource,
				bid: tick.bid,
				ask: tick.ask,
			};

			this.marketState.set(tick.symbol, entry);
			return;
		}

		// 更新实时价格
		Object.assign(existing,times);
		existing.price = tick.price;
		existing.priceSource = tick.priceSource ? { ...tick.priceSource } : undefined;
		existing.timestamp = tick.timestamp;
		existing.lastWsUpdate = tick.timestamp;
		if (tick.quoteVolume24h !== undefined && (tick.quoteVolume24hAt??0)>=(existing.quoteVolume24hAt??0)) {
			existing.quoteVolume24h = tick.quoteVolume24h;
			existing.quoteVolume24hAt = tick.quoteVolume24hAt;
			existing.quoteVolume24hSource = tick.quoteVolume24hSource;
		}
		if(!keepBook){existing.bid = tick.bid;existing.ask = tick.ask;}
		// 中文注释：推送到时间序列并计算短周期窗口指标
		const s = this.getSeries(tick.symbol);
		s.updateFromTick(tick.price, tick.volume, tick.timestamp);
		this.applyComputedWindows(existing, s);
	}

	/**
	 * 定期处理数据
	 */
	private async runProcessStep(
		label: string,
		task: () => Promise<void>,
	): Promise<void> {
		const rawTimeout =
			(this.config as any).processTaskTimeoutMs ??
			process.env.SCANNER_PROCESS_TASK_TIMEOUT_MS ??
			"12000";
		const timeoutMs = Number.parseInt(String(rawTimeout), 10);
		if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
			await task();
			return;
		}

		let timer: NodeJS.Timeout | undefined;
		let timedOut = false;
		try {
			await Promise.race([
				task(),
				new Promise<void>((_, reject) => {
					timer = setTimeout(() => {
						timedOut = true;
						reject(new Error(`${label}超时 ${timeoutMs}ms`));
					}, timeoutMs);
				}),
			]);
		} catch (error) {
			if (timedOut) {
				logger.warn(`${label}超过 ${timeoutMs}ms，跳过本轮补齐并继续扫描`);
				return;
			}
			throw error;
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	private getValidData(now: number): MarketDataEntry[] {
		return Array.from(this.marketState.values()).filter((entry) => {
			return now - entry.timestamp < this.config.dataExpiry;
		});
	}

	private scheduleOptionalEnrichment(
		entries: MarketDataEntry[],
		generation: number,
	): void {
		if (!this.isActive(generation)) return;
		if (!Array.isArray(entries) || entries.length === 0) return;

		if (this.enrichmentRunning) {
			this.enrichmentPending = true;
			this.enrichmentSkippedCount++;
			return;
		}

		this.enrichmentRunning = true;
		void this.runOptionalEnrichment(entries, generation);
	}

	private async runOptionalEnrichment(
		entries: MarketDataEntry[],
		generation: number,
	): Promise<void> {
		try {
			// 辅助指标只提升过滤质量，不能阻塞短线主扫描事件。
			await this.runProcessStep("技术指标补齐", () =>
				attachIndicators(entries, {
					timeframe: "15m",
					maxFetchesPerRun: 20,
					fetchLimit: 120,
				}),
			);
			if (!this.isActive(generation)) return;
			await this.runProcessStep("衍生指标补齐", () =>
				this.enrichDerivativeMetrics(entries, generation),
			);
		} catch (error) {
			logger.warn("市场数据辅助补齐失败，跳过本轮并继续扫描", error);
		} finally {
			if (!this.isActive(generation)) return;
			if (this.enrichmentPending) {
				this.enrichmentPending = false;
				void this.runOptionalEnrichment(
					this.getValidData(Date.now()),
					generation,
				);
				return;
			}
			this.enrichmentRunning = false;
		}
	}

	private async process(
		force = false,
		generation = this.lifecycleGeneration,
	): Promise<void> {
		if (!this.isActive(generation)) return;
		if (this.processRunning) {
			this.processPending = true;
			this.skippedOrMergedProcessCount++;
			return;
		}

		const now = Date.now();

		// REST snapshots and timer ticks share one cadence; force must not bypass the work budget.
		const interval = Math.max(this.config.minUpdateInterval, this.config.processInterval, 1);
		const remaining = this.lastProcessTime ? this.lastProcessTime + interval - now : 0;
		if (remaining > 0) {
			this.processPending = true;
			this.skippedOrMergedProcessCount++;
			if (!this.processResumeTimer) this.processResumeTimer = setTimeout(() => {
				this.processResumeTimer = undefined;
				if (this.isActive(generation)) void this.process(false, generation);
			}, remaining);
			return;
		}
		if (this.processResumeTimer) clearTimeout(this.processResumeTimer);
		this.processResumeTimer = undefined;
		this.processPending = false;

		this.processRunning = true;
		const startedAt = Date.now();
		this.lastProcessTime = now;

		try {
			if (!this.isActive(generation)) return;
			// 清理过期数据
			this.cleanupExpiredData(now);

			// 获取所有有效数据
			const validData = this.getValidData(now);

			if (validData.length === 0) {
				return;
			}

			// 中文注释：先发射主扫描事件，技术/OI等补齐只作为后台增强，避免短线链路被远程请求卡住。
			if (!this.isActive(generation)) return;
			scannerEventBus.emit("scanner:process", validData);
			this.scheduleOptionalEnrichment(validData, generation);

			logger.debug(`处理了 ${validData.length} 个交易对数据`);
		} finally {
			if (!this.isActive(generation)) return;
			this.lastProcessDurationMs = Date.now() - startedAt;
			if (this.lastProcessDurationMs > this.config.processInterval) {
				this.processOverrunCount++;
			}
			this.processRunning = false;
			if (this.processPending) {
				this.processPending = false;
				void this.process(true, generation);
			}
		}
	}

	/**
	 * 只读统计，按交易对计数，不遍历或复制价格点。
	 */
	getResourceStats() {
		let seriesPoints = 0;
		for (const window of this.series.values()) seriesPoints += window.pointCount;
		return {
			seriesKeys: this.series.size, seriesPoints, hl20Keys: this.hl20Cache.size,
			hl20Inflight: this.hlFetchesInFlight,
		} as const;
	}

	private cleanupExpiredData(now: number): void {
		for (const [symbol, window] of this.series) {
			if (window.isExpired(now)) this.series.delete(symbol);
		}
		for (const [symbol, entry] of this.hl20Cache) {
			if (now - entry.ts >= HL20_TTL_MS) this.hl20Cache.delete(symbol);
		}

		let expiredCount = 0;

		for (const [symbol, entry] of this.marketState.entries()) {
			if (now - entry.timestamp > this.config.dataExpiry) {
				this.marketState.delete(symbol);
				expiredCount++;
			}
		}

		if (expiredCount > 0) {
			logger.info(`清理了 ${expiredCount} 个过期数据`);
		}
	}

	/**
	 * 获取指定交易对的数据
	 */
	getMarketData(symbol: string): MarketData | undefined {
		return this.marketState.get(symbol);
	}

	/**
	 * 获取所有市场数据
	 */
	getAllMarketData(): MarketData[] {
		return Array.from(this.marketState.values());
	}

	/**
	 * 获取统计信息
	 */
	getStats() {
		const now = Date.now();
		const entries = Array.from(this.marketState.values());

		const restUpdated = entries.filter(
			(e) => now - e.lastRestUpdate < 60000,
		).length;
		const wsUpdated = entries.filter(
			(e) => now - e.lastWsUpdate < 60000,
		).length;

		return {
			totalSymbols: this.marketState.size,
			restUpdated,
			wsUpdated,
			lastProcessTime: this.lastProcessTime,
			lastMarketUpdateTime: entries.reduce((latest, entry) => {
				if (!Number.isFinite(entry.price) || entry.price <= 0) return latest;
				const rest = entry.lastRestUpdate <= now ? entry.lastRestUpdate : 0;
				const ws = entry.lastWsUpdate <= now ? entry.lastWsUpdate : 0;
				return Math.max(latest, rest, ws);
			}, 0),
			processRunning: this.processRunning,
			processPending: this.processPending,
			nextProcessAt: this.lastProcessTime + Math.max(this.config.minUpdateInterval, this.config.processInterval),
			pendingSnapshotSymbols: this.pendingSnapshots.size,
			snapshotDrainRunning: this.snapshotDrainRunning,
			enrichmentRunning: this.enrichmentRunning,
			enrichmentPending: this.enrichmentPending,
			enrichmentSkippedCount: this.enrichmentSkippedCount,
			lastProcessDurationMs: this.lastProcessDurationMs,
			skippedOrMergedProcessCount: this.skippedOrMergedProcessCount,
			processOverrunCount: this.processOverrunCount,
		};
	}

	/**
	 * 更新配置
	 */
	updateConfig(newConfig: Partial<MarketDataAggregatorConfig>): void {
		for (const [key, value] of Object.entries(newConfig)) {
      Object.defineProperty(this.config, key, { value, writable: true, enumerable: true, configurable: true });
    }
		logger.info("配置已更新", this.config);
	}

	/**
	 * 清空所有数据
	 */
	clear(): void {
		this.marketState.clear();
		this.pendingSnapshots.clear();
		this.series.clear();
		this.hl20Cache.clear();
		logger.info("已清空所有市场数据");
	}

	/**
	 * 中文注释：获取或创建指定symbol的滑窗序列
	 */
	private getSeries(symbol: string): RollingWindowSeries {
		let s = this.series.get(symbol);
		if (!s) {
			s = new RollingWindowSeries(24 * 60);
			this.series.set(symbol, s);
		}
		return s;
	}

	/**
	 * 中文注释：将滑窗计算结果填充到 MarketDataEntry
	 */
	private applyComputedWindows(
		entry: MarketDataEntry,
		s: RollingWindowSeries,
	): void {
		entry.priceChange1m = s.getWindowPriceChange(1);
		entry.priceChange3m = s.getWindowPriceChange(3);
		entry.priceChange5m = s.getWindowPriceChange(5);
		entry.priceChange15m = s.getWindowPriceChange(15);
		entry.priceChange1h = s.getWindowPriceChange(60);

		entry.volume1m = s.getCompletedMinuteVolume(1);
		entry.volume5m = s.getWindowVolume(5);
		entry.volume15m = s.getWindowVolume(15);
		entry.volume1h = s.getWindowVolume(60);

		// 中文注释：新增 1m 与 15m 平均量，优先用于短周期量比
		entry.volumeAvg1m = s.getHistoricalMinuteAverage(5, 2);
		entry.volumeRatio1m = s.getMinuteVolumeRatio(5, 2);
		const minuteAvg5m = s.getWindowAvgVolume(5);
		const minuteAvg15m = s.getWindowAvgVolume(15);
		const minuteAvg1h = s.getWindowAvgVolume(60);
		entry.volumeAvg5m = minuteAvg5m === undefined ? undefined : minuteAvg5m * 5;
		entry.volumeAvg15m = minuteAvg15m === undefined ? undefined : minuteAvg15m * 15;
		entry.volumeAvg1h = minuteAvg1h === undefined ? undefined : minuteAvg1h * 60;
		// 中文注释：24h均值使用快照值作为近似
		entry.volumeAvg24h = entry.volume24h;
	}

	/**
	 * 中文注释：按缓存优先、少量直连的方式补齐资金费率和未平仓量。
	 * 只处理允许交易的币种，并对每轮远程补拉设置预算，避免全市场扫描时放大交易所API压力。
	 */
	private async enrichDerivativeMetrics(
		entries: MarketDataEntry[],
		generation: number,
	): Promise<void> {
		if (!this.isActive(generation)) return;
		let mode: "whitelist" | "blacklist" = "whitelist";
		let allowed: string[] = [];
		try {
			mode = await getSymbolFilterMode();
			allowed = await getAllowedSymbols();
		} catch {
			allowed = [];
		}
		if (!this.isActive(generation)) return;
		if (allowed.length === 0) return;

		const allowedSet = new Set(allowed.map((s) => normalizeBaseSymbol(s)));
		const candidateSet = mode === "blacklist" ? getCandidateBaseSet() : null;
		let fetchBudget = Math.max(
			0,
			Number(this.config.derivativeEnrichMaxFetches || 0),
		);
		const client = createScannerMarketClient();

		for (const entry of entries) {
			if (!this.isActive(generation)) return;
			if (entry.assetClass && entry.assetClass !== "crypto_perp") continue;
			const base = normalizeBaseSymbol(entry.symbol);
			if (!allowedSet.has(base)) continue;
			if (mode === "blacklist" && candidateSet && !candidateSet.has(base)) continue;

			if (
				!Number.isFinite(entry.funding_rate) &&
				this.config.useFundingRateCache
			) {
				const cached = getFundingRateFromCache(scannerUsesMainnet() ? "scanner:mainnet:" + entry.symbol : entry.symbol);
				if (cached !== null && Number.isFinite(cached))
					entry.funding_rate = cached;
			}
			if (
				!Number.isFinite(entry.open_interest) &&
				this.config.useOpenInterestCache
			) {
				const cached = getOpenInterestFromCache(scannerUsesMainnet() ? "scanner:mainnet:" + entry.symbol : entry.symbol);
				if (cached !== null && Number.isFinite(cached))
					entry.open_interest = cached;
			}

			const needFunding =
				!Number.isFinite(entry.funding_rate) &&
				this.config.fetchFundingRateIfMissing;
			const needOpenInterest =
				!Number.isFinite(entry.open_interest) &&
				this.config.fetchOpenInterestIfMissing;
			if (!needFunding && !needOpenInterest) continue;
			if (fetchBudget <= 0) break;

			const contract = this.toContract(entry.symbol);
			fetchBudget -= 1;

			if (needFunding) {
				try {
					const fr: any = await client.getFundingRate(contract);
					if (!this.isActive(generation)) return;
					const value = observedFundingRate(
						fr?.r ?? fr?.funding_rate ?? fr?.rate,
					);
					if (Number.isFinite(value)) {
						entry.funding_rate = value;
						setFundingRateCache(scannerUsesMainnet() ? "scanner:mainnet:" + entry.symbol : entry.symbol, value);
					}
				} catch {}
			}

			if (needOpenInterest) {
				try {
					const oi = await client.getOpenInterest(contract);
					if (!this.isActive(generation)) return;
					const value = Number(oi?.openInterest);
					if (Number.isFinite(value)) {
						entry.open_interest = value;
						setOpenInterestCache(scannerUsesMainnet() ? "scanner:mainnet:" + entry.symbol : entry.symbol, value);
					}
				} catch {}
			}
		}
	}

	/**
	 * 中文注释：更新并缓存 20 周期高低点（基于15m收盘价简化计算）
	 * 注意：fetchLimit 与 attachIndicators（120）保持一致，共享 SharedMarketDataCache 缓存 key，
	 * 避免同一 symbol 重复拉取不同 limit 的 K 线（减少约 50% K 线请求量）。
	 */
	private async updateHighLow20(
		symbol: string,
		generation = this.lifecycleGeneration,
	): Promise<void> {
		if (!this.isActive(generation)) return;
		const cache = this.hl20Cache.get(symbol);
		const now = Date.now();
		if (cache && now - cache.ts < HL20_TTL_MS) return;
		if (this.hlFetchesInFlight >= this.maxHlFetches) return;
		try {
			this.hlFetchesInFlight++;
			const contract = this.toContract(symbol);
			// 中文注释：limit=120 与 attachIndicators 一致，共享 SharedMarketDataCache key（原为60，现统一为120）
			const candles: any[] = await scannerMarketDataCache.getCandles(
				contract,
				"15m",
				120,
			);
			if (!this.isActive(generation)) return;
			const closes: number[] = (candles || [])
				.slice(0, -1)
				.map((c: any) => {
					if (c && typeof c === "object" && "c" in c)
						return Number.parseFloat(String(c.c));
					if (Array.isArray(c)) return Number.parseFloat(String(c[2]));
					return NaN;
				})
				.filter((n: number) => Number.isFinite(n));
			const last20 = closes.slice(-20);
			const high20 = last20.length ? Math.max(...last20) : undefined;
			const low20 = last20.length ? Math.min(...last20) : undefined;
			const entry = this.marketState.get(symbol);
			if (entry) {
				entry.high20 = high20;
				entry.low20 = low20;
			}
			this.hl20Cache.set(symbol, { ts: now, high20, low20 });
		} catch {
			// 静默失败
		} finally {
			this.hlFetchesInFlight = Math.max(0, this.hlFetchesInFlight - 1);
		}
	}

	/**
	 * Side-effect-free read-only snapshot of an existing symbol's rolling price series.
	 * Never instantiates streams, fetches candles, or mutates aggregator state.
	 */
	public readImmutableSeriesSnapshot(
		symbol: string,
		maxAgeMs = 70 * 60_000,
		now = Date.now(),
	): ReadonlyArray<{ readonly ts: number; readonly price: number }> | null {
		const base = normalizeBaseSymbol(symbol);
		if (!base) return null;
		const series = this.series.get(base) || this.series.get(`${base}_USDT`) || this.series.get(`${base}USDT`);
		if (!series || series.pointCount === 0) return null;
		const pts = series.readImmutablePoints(maxAgeMs, now);
		return pts.length > 0 ? pts : null;
	}

	/**
	 * 中文注释：标准化 symbol 到合约名（例如 BTC_USDT）
	 */
	private toContract(symbol: string): string {
		const upper = String(symbol || "").toUpperCase();
		let contract = upper;
		if (contract.includes("-USDT"))
			contract = contract.replace("-USDT", "_USDT");
		if (!contract.includes("_USDT")) contract = `${contract}_USDT`;
		return contract;
	}
}
