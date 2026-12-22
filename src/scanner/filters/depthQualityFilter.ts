import { associateBook } from "../utils/gradeShadow";
import type {
	FilterConfig,
	FilterResult,
	IFilter,
	MarketData,
	ParamSchema,
} from "../types";
import { getOrderBookStats } from "./orderBookStats";

export class DepthQualityFilter implements IFilter {
	config: FilterConfig = {
		id: "depth_quality",
		name: "深度质量",
		description: "检查近端订单簿USDT名义深度是否足够承接自动开仓",
		enabled: true,
		weight: 0.75,
		params: {
			depth: 20,
			maxDistanceBps: 10,
			minDepthNotional: 50000,
			excellentDepthNotional: 10000000,
			cacheTtlMs: 60000,
		},
	};

	async filter(data: MarketData): Promise<FilterResult> {
		const p = this.config.params;
		try {
			const stats = await getOrderBookStats(data.symbol, p.depth, p.cacheTtlMs);
			associateBook(data,stats);
			const nearDepthNotional =
				p.maxDistanceBps <= 5
					? stats.depthNotional5Bps
					: stats.depthNotional10Bps;
			const matched = nearDepthNotional >= p.minDepthNotional;
			const depthRatio =
				matched && p.excellentDepthNotional > p.minDepthNotional
					? Math.log10(nearDepthNotional / p.minDepthNotional) /
						Math.log10(p.excellentDepthNotional / p.minDepthNotional)
					: 0;
			const score = matched
				? Math.min(100, 70 + Math.max(0, depthRatio) * 30)
				: 0;

			return {
				matched,
				score,
				reason: matched
					? `近端订单簿深度充足 ${nearDepthNotional.toFixed(2)} USDT`
					: `近端订单簿深度不足 ${nearDepthNotional.toFixed(2)} USDT`,
				metadata: {
					nearDepthNotional: +nearDepthNotional.toFixed(2),
					maxDistanceBps: p.maxDistanceBps,
					depthNotional: +stats.depthNotional.toFixed(2),
					depthNotional5Bps: +stats.depthNotional5Bps.toFixed(2),
					depthNotional10Bps: +stats.depthNotional10Bps.toFixed(2),
					bidNotional: +stats.bidNotional.toFixed(2),
					askNotional: +stats.askNotional.toFixed(2),
					minDepthNotional: p.minDepthNotional,
					excellentDepthNotional: p.excellentDepthNotional,
					quantoMultiplier: stats.quantoMultiplier,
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
			typeof params.maxDistanceBps === "number" &&
			[5, 10].includes(params.maxDistanceBps) &&
			typeof params.minDepthNotional === "number" &&
			params.minDepthNotional >= 0 &&
			typeof params.excellentDepthNotional === "number" &&
			params.excellentDepthNotional >= params.minDepthNotional &&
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
				key: "maxDistanceBps",
				label: "近端距离(bps)",
				type: "select",
				default: 10,
				options: [
					{ label: "5 bps", value: 5 },
					{ label: "10 bps", value: 10 },
				],
				description: "只统计距离中间价该范围内的盘口深度",
			},
			{
				key: "minDepthNotional",
				label: "最小近端深度(USDT)",
				type: "number",
				default: 50000,
				min: 0,
				max: 10000000,
				step: 10000,
				description: "低于该深度则不计为流动性确认",
			},
			{
				key: "excellentDepthNotional",
				label: "优秀近端深度(USDT)",
				type: "number",
				default: 10000000,
				min: 0,
				max: 100000000,
				step: 100000,
				description: "达到该深度时获得满分",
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
