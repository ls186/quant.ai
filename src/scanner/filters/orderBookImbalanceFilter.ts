import { associateBook } from "../utils/gradeShadow";
import type {
	FilterConfig,
	FilterResult,
	IFilter,
	MarketData,
	ParamSchema,
} from "../types";
import { type OrderBookStats, getOrderBookStats } from "./orderBookStats";

export class OrderBookImbalanceFilter implements IFilter {
	config: FilterConfig = {
		id: "orderbook_imbalance",
		name: "订单簿失衡",
		description: "计算买卖盘压力失衡与价差过滤",
		enabled: true,
		weight: 0.95,
		params: {
			depth: 20,
			thresholdBuy: 0.78,
			thresholdSell: 0.78,
			maxSpreadPercent: 0.02,
			timeWindowConfirm: "15m",
			minPriceChangePct: 0.6,
			cacheTtlMs: 60000,
		},
	};

	async filter(data: MarketData): Promise<FilterResult> {
		const p = this.config.params;
		let stats: OrderBookStats;

		try {
			stats = await getOrderBookStats(data.symbol, p.depth, p.cacheTtlMs);
			associateBook(data,stats);
		} catch (e: unknown) {
			return {
				matched: false,
				score: 0,
				reason: "订单簿获取失败",
				metadata: { error: e instanceof Error ? e.message : String(e) },
				filterId: this.config.id,
				filterWeight: this.config.weight,
				occurredAt: data.timestamp ?? Date.now(),
			};
		}

		const dir = stats.imbalance >= 0.5 ? "long" : "short";
		const imbalanceCondBuy = stats.imbalance >= p.thresholdBuy;
		const imbalanceCondSell = stats.imbalance <= 1 - p.thresholdSell;
		const spreadCond = stats.spreadPct <= p.maxSpreadPercent;

		const priceChangeKey =
			p.timeWindowConfirm === "1m"
				? data.priceChange1m
				: p.timeWindowConfirm === "5m"
					? data.priceChange5m
					: p.timeWindowConfirm === "15m"
						? data.priceChange15m
						: data.priceChange1h;
		const priceConfirm = Number.isFinite(priceChangeKey)
			? Math.abs(priceChangeKey as number) >= p.minPriceChangePct
			: true;

		const matched =
			spreadCond &&
			priceConfirm &&
			((dir === "long" && imbalanceCondBuy) ||
				(dir === "short" && imbalanceCondSell));

		let score = 0;
		if (matched) {
			const imbalanceStrength =
				Math.abs(stats.imbalance - 0.5) / Math.max(p.thresholdBuy - 0.5, 0.01);
			const imScore = Math.min(80, imbalanceStrength * 60 + 20);
			const spreadRatio = Math.min(1, stats.spreadPct / p.maxSpreadPercent);
			const spScore = (1 - spreadRatio) * 20;
			score = imScore + spScore;
		}

		return {
			matched,
			score: Math.min(score, 100),
			reason: matched
				? `订单簿${dir === "long" ? "买盘" : "卖盘"}显著占优，价差可接受`
				: "不满足失衡或价差/价格确认条件",
			metadata: {
				imbalance: +stats.imbalance.toFixed(4),
				spreadPct: +stats.spreadPct.toFixed(4),
				bidSize: stats.bidSize,
				askSize: stats.askSize,
				bidNotional: +stats.bidNotional.toFixed(2),
				askNotional: +stats.askNotional.toFixed(2),
				depthNotional: +stats.depthNotional.toFixed(2),
				depthNotional5Bps: +stats.depthNotional5Bps.toFixed(2),
				depthNotional10Bps: +stats.depthNotional10Bps.toFixed(2),
				quantoMultiplier: stats.quantoMultiplier,
				priceConfirm,
				direction: dir,
				depth: p.depth,
			},
			filterId: this.config.id,
			filterWeight: this.config.weight,
			occurredAt: data.timestamp ?? Date.now(),
		};
	}

	validateParams(params: Record<string, unknown>): boolean {
		return (
			typeof params.depth === "number" &&
			params.depth >= 5 &&
			params.depth <= 100 &&
			typeof params.thresholdBuy === "number" &&
			params.thresholdBuy > 0.5 &&
			params.thresholdBuy < 1 &&
			typeof params.thresholdSell === "number" &&
			params.thresholdSell > 0.5 &&
			params.thresholdSell < 1 &&
			typeof params.maxSpreadPercent === "number" &&
			params.maxSpreadPercent > 0 &&
			params.maxSpreadPercent <= 2 &&
			(params.timeWindowConfirm === undefined ||
				(typeof params.timeWindowConfirm === "string" &&
					["1m", "5m", "15m", "1h"].includes(params.timeWindowConfirm))) &&
			(params.minPriceChangePct === undefined ||
				(typeof params.minPriceChangePct === "number" &&
					params.minPriceChangePct >= 0 &&
					params.minPriceChangePct <= 10)) &&
			(params.cacheTtlMs === undefined ||
				(typeof params.cacheTtlMs === "number" && params.cacheTtlMs >= 5000))
		);
	}

	updateConfig(newConfig: Partial<FilterConfig>): void {
		this.config = {
			...this.config,
			...newConfig,
			params: { ...this.config.params, ...newConfig.params },
		};
	}

	getParamsSchema(): ParamSchema[] {
		return [
			{
				key: "depth",
				label: "订单簿深度档数",
				type: "number",
				default: 20,
				min: 5,
				max: 100,
				step: 1,
				description: "用于计算不平衡度的档位数量",
			},
			{
				key: "thresholdBuy",
				label: "买盘阈值",
				type: "number",
				default: 0.78,
				min: 0.51,
				max: 0.95,
				step: 0.01,
				description: "imbalance 达到该比例视为买盘占优",
			},
			{
				key: "thresholdSell",
				label: "卖盘阈值",
				type: "number",
				default: 0.78,
				min: 0.51,
				max: 0.95,
				step: 0.01,
				description: "imbalance 低于(1-阈值)视为卖盘占优",
			},
			{
				key: "maxSpreadPercent",
				label: "最大价差(%)",
				type: "number",
				default: 0.02,
				min: 0.01,
				max: 2,
				step: 0.01,
				description: "价差超过该阈值视为流动性不足",
			},
			{
				key: "timeWindowConfirm",
				label: "价格确认窗口",
				type: "select",
				default: "15m",
				options: [
					{ label: "1分钟", value: "1m" },
					{ label: "5分钟", value: "5m" },
					{ label: "15分钟", value: "15m" },
					{ label: "1小时", value: "1h" },
				],
				description: "近端价格变化确认窗口",
			},
			{
				key: "minPriceChangePct",
				label: "最小价格变化(%)",
				type: "number",
				default: 0.6,
				min: 0,
				max: 10,
				step: 0.1,
				description: "近端价格变化的最小阈值",
			},
			{
				key: "cacheTtlMs",
				label: "订单簿缓存TTL(ms)",
				type: "number",
				default: 60000,
				min: 5000,
				max: 300000,
				step: 1000,
				description: "每个symbol的订单簿缓存时间",
			},
		];
	}
}
