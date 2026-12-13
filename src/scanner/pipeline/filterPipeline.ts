/**
 * quant.ai - 过滤器管道
 * 执行所有启用的过滤器并生成信号候选
 */
import { createLogger } from "../../utils/loggerUtils";
import { randomUUID } from "node:crypto";
import { candidateEvidence, type CandidateEvidence } from "../utils/candidateEvidence";
import { withScannerReplayFilter } from '../research/scannerReplayCapture';
import { recordScannerGateEvent } from "../utils/gateEvents";
import { runtimeMonitoring } from "../../services/runtimeMonitoring";
import { readBeforeScanDeadline } from "../utils/readDeadline";
import type { FilterRegistry } from "../filters/filterRegistry";
import type {
	FilterResult,
	IFilter,
	MarketData,
	SignalCandidate,
} from "../types";

const logger = createLogger({ name: "filter-pipeline", level: "info" });
const PRIMARY_SIGNAL_FILTER_IDS = new Set([
	"macd_cross",
	"breakout",
	"momentum_surge",
	"orderbook_imbalance",
]);
const DERIVATIVE_ONLY_FILTER_IDS = new Set([
	"open_interest_anomaly",
	"oi_anomaly",
]);
const SECONDARY_FILTER_IDS = new Set([
	"bollinger_squeeze_breakout",
	"ma_alignment",
	"trend_channel",
	"divergence",
	"candle_pattern",
]);

function getFiltersForAsset(data: MarketData, filters: IFilter[]): IFilter[] {
	if (!data.assetClass || data.assetClass === "crypto_perp") return filters;
	return filters.filter(
		(filter) => !DERIVATIVE_ONLY_FILTER_IDS.has(String(filter.config.id || "")),
	);
}

/**
 * 过滤器管道配置
 */
export interface FilterPipelineConfig {
	enabled: boolean;
	parallelExecution: boolean; // 是否并行执行过滤器
	batchSize: number; // 批次大小（避免一次处理太多）
}

/**
 * 过滤器管道
 * 负责执行所有启用的过滤器
 */
export class FilterPipeline {
	private config: FilterPipelineConfig;
	private registry: FilterRegistry;

	constructor(
		registry: FilterRegistry,
		config?: Partial<FilterPipelineConfig>,
		private readonly recordEvidence = recordScannerGateEvent,
	) {
		this.registry = registry;
		this.config = {
			enabled: true,
			parallelExecution: true,
			batchSize: 5,
			...config,
		};

		logger.info("Filter Pipeline 初始化", this.config);
	}

	/**
	 * 处理市场数据
	 * @param marketData 市场数据数组
	 * @returns 信号候选数组
	 */
	async process(marketData: MarketData[], signal?: AbortSignal): Promise<SignalCandidate[]> {
		if (!this.config.enabled) {
			return [];
		}

		const startTime = Date.now();
		const scanId = randomUUID();
		const enabledFilters = this.registry.getEnabled();

		if (enabledFilters.length === 0) {
			logger.warn("没有启用的过滤器");
			return [];
		}

		logger.debug(
			`开始处理 ${marketData.length} 个交易对，使用 ${enabledFilters.length} 个过滤器`,
		);

		// 分批处理
		const candidates: SignalCandidate[] = [];

		for (let i = 0; i < marketData.length; i += this.config.batchSize) {
			signal?.throwIfAborted();
			const batch = marketData.slice(i, i + this.config.batchSize);
			const batchCandidates = await this.processBatch(batch, enabledFilters, scanId, signal);
			signal?.throwIfAborted();
			candidates.push(...batchCandidates);
		}

		const elapsed = Date.now() - startTime;
		logger.info(
			`过滤完成: ${marketData.length} 个交易对, ${candidates.length} 个候选信号, 耗时 ${elapsed}ms`,
		);

		return candidates;
	}

	private async runFilter(
		data: MarketData,
		filter: IFilter,
		scanId: string,
		evidence: CandidateEvidence,
		signal?: AbortSignal,
	): Promise<FilterResult | undefined> {
		signal?.throwIfAborted();
		const startedAt = Date.now();
		const observation = runtimeMonitoring.beginFilter(filter.config.id, data.symbol, scanId);
		const pendingTimer = setTimeout(() => observation.pending(), 5000);
		pendingTimer.unref();
		let result: FilterResult;
		evidence.filters[filter.config.id] = { status: "not_evaluated", reason: "in_flight_at_snapshot" };
		try {
			result = await withScannerReplayFilter(evidence.candidateId, filter.config.id,
				() => readBeforeScanDeadline(signal, () => filter.filter(data)));
			const candleRead = filter.config.id === "trend_channel" ? result.metadata?.candleRead : undefined;
			evidence.filters[filter.config.id] = { status: result.matched ? "pass" : "reject", reason: result.reason,
				...(candleRead && { candleRead }) };
			observation.finish('completed', result.matched);
		} catch (error) {
			evidence.filters[filter.config.id] = { status: "error", reason: String(error) };
			observation.finish('error');
			throw error;
		} finally { clearTimeout(pendingTimer); }
		try {
			const { scannerEventBus } = await import("../utils/eventBus");
			if (!signal?.aborted) scannerEventBus.emit("scanner:filter_run", {
				filterId: filter.config.id,
				durationMs: Date.now() - startedAt,
				matched: result.matched,
				reason: result.reason,
			});
		} catch {}
		if (!result.matched) return undefined;
		return {
			...result,
			filterId: filter.config.id,
			filterWeight: filter.config.weight,
			occurredAt: result.occurredAt ?? (data.timestamp || Date.now()),
		};
	}

	private async runFilters(
		data: MarketData,
		filters: IFilter[],
		scanId: string,
		evidence: CandidateEvidence,
		signal?: AbortSignal,
	): Promise<FilterResult[]> {
		signal?.throwIfAborted();
		if (this.config.parallelExecution) {
			const results = await Promise.all(
				filters.map((filter) => this.runFilter(data, filter, scanId, evidence, signal)),
			);
			return results.filter((result): result is FilterResult => Boolean(result));
		}

		const results: FilterResult[] = [];
		for (const filter of filters) {
			const result = await this.runFilter(data, filter, scanId, evidence, signal);
			if (result) results.push(result);
		}
		return results;
	}

	private async processMarketData(
		data: MarketData,
		enabledFilters: IFilter[],
		scanId: string,
		signal?: AbortSignal,
	): Promise<SignalCandidate | undefined> {
		const filtersForData = getFiltersForAsset(data, enabledFilters);
		const evidence = candidateEvidence(scanId, data, filtersForData);
		let outcome: "pass" | "reject" | "error" = "error";
		try {
		const primaryFilters = filtersForData.filter(
			(filter) => !SECONDARY_FILTER_IDS.has(filter.config.id),
		);
		const secondaryFilters = filtersForData.filter((filter) =>
			SECONDARY_FILTER_IDS.has(filter.config.id),
		);
		const primaryResults = await this.runFilters(data, primaryFilters, scanId, evidence, signal);
		signal?.throwIfAborted();
		const hasPrimarySignal = primaryResults.some((result) =>
			PRIMARY_SIGNAL_FILTER_IDS.has(String(result.filterId || "")),
		);
		if (!hasPrimarySignal) { outcome = "reject"; return undefined; }

		const secondaryResults = await this.runFilters(data, secondaryFilters, scanId, evidence, signal);
		signal?.throwIfAborted();
		outcome = "pass";
		return {
			evidence,
			symbol: data.symbol,
			timestamp: Date.now(),
			marketData: data,
			filterResults: [...primaryResults, ...secondaryResults],
		};
		} finally {
			if (!signal?.aborted) {
				try {
					await this.recordEvidence({ stage: "pipeline", gateId: "candidate_evidence",
						action: outcome === "pass" ? "pass" : "block",
						reasonCode: outcome === "pass" ? "structure_found" : outcome === "reject" ? "no_primary_structure" : "filter_error",
						symbol: data.symbol, metadata: { evidence: structuredClone(evidence), outcome, downstreamStatus: "not_evaluated" } });
				} catch (error) {
					logger.warn(`候选证据写入失败: ${String(error)}`);
				}
			}
		}
	}

	/**
	 * 处理一个批次
	 */
	private async processBatch(
		batch: MarketData[],
		enabledFilters: IFilter[],
		scanId: string,
		signal?: AbortSignal,
	): Promise<SignalCandidate[]> {
		const candidates = await Promise.all(
			batch.map((data) => this.processMarketData(data, enabledFilters, scanId, signal)),
		);
		return candidates.filter(
			(candidate): candidate is SignalCandidate => Boolean(candidate),
		);
	}

	/**
	 * 更新配置
	 */
	updateConfig(newConfig: Partial<FilterPipelineConfig>): void {
		Object.assign(this.config, newConfig);
		logger.info("配置已更新", this.config);
	}

	/**
	 * 获取统计信息
	 */
	getStats() {
		return {
			enabledFiltersCount: this.registry.countEnabled(),
			config: this.config,
		};
	}
}
