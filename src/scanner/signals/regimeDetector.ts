/**
 * 行情状态检测器
 *
 * 中文注释：只负责把候选信号所处的市场环境归类，不参与胜率和阈值判断。
 * 这样前瞻预测可以按 regime 切换阈值，后续回测也能按 regime 统计真实胜率。
 */
import type { MarketData, SignalCandidate } from "../types";

export type MarketRegime =
	| "trend_up"
	| "trend_down"
	| "range"
	| "breakout"
	| "fake_breakout_risk"
	| "high_volatility"
	| "low_liquidity"
	| "unclear";

export interface RegimeDetection {
	regime: MarketRegime;
	reasons: string[];
	metrics: {
		priceChange5m: number;
		priceChange15m: number;
		priceChange1h: number;
		atrPct: number;
		spreadPct: number;
		volumeRatio: number;
		hasBreakout: boolean;
	};
}

const finite = (value: unknown, fallback = 0) => {
	const n = Number(value);
	return Number.isFinite(n) ? n : fallback;
};

export class RegimeDetector {
	detect(candidate: SignalCandidate): RegimeDetection {
		const data = candidate.marketData || ({} as MarketData);
		const priceChange5m = finite(data.priceChange5m);
		const priceChange15m = finite(data.priceChange15m);
		const priceChange1h = finite(data.priceChange1h);
		const currentPrice = finite(data.price);
		const atrPct =
			currentPrice > 0 ? (Math.abs(finite(data.atr)) / currentPrice) * 100 : 0;
		const spreadPct = this.getSpreadPct(data);
		const volumeRatio = this.getVolumeRatio(data);
		const hasBreakout = candidate.filterResults.some(
			(r) =>
				r.filterId === "breakout" ||
				r.filterId === "bollinger_squeeze_breakout",
		);

		const reasons: string[] = [];
		let regime: MarketRegime = "unclear";

		if (spreadPct > 0.0035) {
			regime = "low_liquidity";
			reasons.push("盘口价差偏大，流动性质量不足");
		} else if (
			Math.abs(priceChange5m) >= 2.2 ||
			Math.abs(priceChange15m) >= 4 ||
			atrPct >= 2.8
		) {
			regime = "high_volatility";
			reasons.push("短周期价格或ATR波动过高");
		} else if (hasBreakout && volumeRatio < 1.15) {
			regime = "fake_breakout_risk";
			reasons.push("突破信号缺少量能确认，存在假突破风险");
		} else if (hasBreakout) {
			regime = "breakout";
			reasons.push("过滤器链检测到突破类结构");
		} else if (priceChange15m > 0.35 && priceChange1h > 0.8) {
			regime = "trend_up";
			reasons.push("15分钟与1小时动量同向向上");
		} else if (priceChange15m < -0.35 && priceChange1h < -0.8) {
			regime = "trend_down";
			reasons.push("15分钟与1小时动量同向向下");
		} else if (
			typeof data.priceChange15m === "number" && Number.isFinite(data.priceChange15m) &&
			typeof data.priceChange1h === "number" && Number.isFinite(data.priceChange1h) &&
			Math.abs(priceChange15m) < 0.35 &&
			Math.abs(priceChange1h) < 0.8
		) {
			regime = "range";
			reasons.push("短中周期动量收敛，处于震荡区间");
		} else {
			reasons.push("多周期状态未形成清晰分类或关键行情缺失");
		}

		return {
			regime,
			reasons,
			metrics: {
				priceChange5m,
				priceChange15m,
				priceChange1h,
				atrPct,
				spreadPct,
				volumeRatio,
				hasBreakout,
			},
		};
	}

	private getSpreadPct(data: MarketData): number {
		const bid = finite(data.bid);
		const ask = finite(data.ask);
		const price = finite(data.price);
		const mid = price > 0 ? price : bid > 0 && ask > 0 ? (bid + ask) / 2 : 0;
		if (bid > 0 && ask > 0 && mid > 0) return Math.max(0, (ask - bid) / mid);
		const spread = finite(data.spread);
		return mid > 0 && spread > 0 ? spread / mid : 0;
	}

	private getVolumeRatio(data: MarketData): number {
		const now = finite(data.volume5m || data.volume15m || data.volume1h);
		const avg = finite(
			data.volumeAvg5m || data.volumeAvg15m || data.volumeAvg1h,
			0,
		);
		if (now > 0 && avg > 0) return now / avg;
		return 1;
	}
}
