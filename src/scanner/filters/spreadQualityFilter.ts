import { associateBook } from "../utils/gradeShadow";
import type {
	FilterConfig,
	FilterResult,
	IFilter,
	MarketData,
	ParamSchema,
} from "../types";
import { getOrderBookStats } from "./orderBookStats";

export class SpreadQualityFilter implements IFilter {
	config: FilterConfig = {
		id: "spread_quality",
		name: "价差质量",
		description: "检查订单簿买卖一价差是否适合自动开仓",
		enabled: true,
		weight: 0.75,
		params: {
			depth: 20,
			maxSpreadPercent: 0.02,
			excellentSpreadPercent: 0.005,
			cacheTtlMs: 60000,
		},
	};

	async filter(data: MarketData): Promise<FilterResult> {
		const p = this.config.params;
		try {
			const stats = await getOrderBookStats(data.symbol, p.depth, p.cacheTtlMs);
			associateBook(data,stats);
			const matched = stats.spreadPct <= p.maxSpreadPercent;
			const spreadRatio = Math.min(1, stats.spreadPct / p.maxSpreadPercent);
			const excellentBonus =
				stats.spreadPct <= p.excellentSpreadPercent ? 10 : 0;
			const score = matched
				? Math.min(100, 70 + (1 - spreadRatio) * 20 + excellentBonus)
				: 0;

			return {
				matched,
				score,
				reason: matched
					? `价差质量良好 ${stats.spreadPct.toFixed(4)}%`
					: `价差过大 ${stats.spreadPct.toFixed(4)}%`,
				metadata: {
					spreadPct: +stats.spreadPct.toFixed(4),
					observedAt: stats.observedAt,
					maxSpreadPercent: p.maxSpreadPercent,
					bidTop: stats.bidTop,
					askTop: stats.askTop,
					depth: p.depth,
				},
				filterId: this.config.id,
				filterWeight: this.config.weight,
				occurredAt: data.timestamp ?? Date.now(),
			};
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
	}

	validateParams(params: Record<string, unknown>): boolean {
		return (
			typeof params.depth === "number" &&
			params.depth >= 5 &&
			params.depth <= 100 &&
			typeof params.maxSpreadPercent === "number" &&
			params.maxSpreadPercent > 0 &&
			params.maxSpreadPercent <= 2 &&
			typeof params.excellentSpreadPercent === "number" &&
			params.excellentSpreadPercent >= 0 &&
			params.excellentSpreadPercent <= params.maxSpreadPercent &&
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
				description: "读取订单簿的档位数量",
			},
			{
				key: "maxSpreadPercent",
				label: "最大价差(%)",
				type: "number",
				default: 0.02,
				min: 0.01,
				max: 2,
				step: 0.01,
				description: "高于该价差则不计为流动性确认",
			},
			{
				key: "excellentSpreadPercent",
				label: "优秀价差(%)",
				type: "number",
				default: 0.005,
				min: 0,
				max: 2,
				step: 0.001,
				description: "低于该价差时给予额外加分",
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
