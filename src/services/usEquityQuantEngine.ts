import {
	DEFAULT_QUANT_CONFIG,
	type QuantConfig,
	type StrategyId,
	evaluateStrategies,
} from "../quant/strategies";
import { alignOrderPrice } from "../utils/orderUtils";
import {
	type UsEquityQuantStrategyId,
	getUsEquitySector,
} from "./tokenizedStockContractConfig";
import {
	type TokenizedStockSessionInfo,
	classifyTokenizedStockSession,
	isUsEquityOpenCloseNoiseWindow,
} from "./tokenizedStockContractSession";

export interface NormalizedEquityCandle {
	t: number;
	o: number;
	h: number;
	l: number;
	c: number;
	v: number;
}

export interface UsEquityQuantSignal {
	symbol: string;
	strategy: UsEquityQuantStrategyId;
	side: "long" | "short";
	entry: number;
	suggestedLimitPrice?: number;
	stopLoss: number;
	takeProfit: number;
	rewardRisk: number;
	edgeBps: number;
	score: number;
	regime: string;
	reason: string;
	sector: { id: string; label: string };
}

export interface UsEquityStrategyCheckDiagnostic {
	strategy: UsEquityQuantStrategyId;
	enabled: boolean;
	triggered: boolean;
	side?: "long" | "short";
	reason: string;
}

export interface UsEquityQuantEvaluation {
	symbol: string;
	sector: { id: string; label: string };
	regime: string;
	bestSignal: UsEquityQuantSignal | null;
	signals: UsEquityQuantSignal[];
	diagnostics: UsEquityStrategyCheckDiagnostic[];
	features: {
		price: number;
		ema20_1h: number | null;
		ema50_1h: number | null;
		atr14_1h: number | null;
		atrPct_1h: number | null;
		filteredBars15m: number;
		filteredBars1h: number;
	};
}

export interface UsEquityQuantOptions {
	symbol: string;
	candles15m: unknown[];
	candles1h: unknown[];
	candles4h?: unknown[];
	enabledStrategies: UsEquityQuantStrategyId[];
	stopAtrMult: number;
	takeProfitRMultiple: number;
	tickSize?: number;
	nowMs?: number;
	session?: TokenizedStockSessionInfo;
	benchmarkTrend?: {
		spy?: "bullish" | "bearish" | "neutral" | "unknown";
		qqq?: "bullish" | "bearish" | "neutral" | "unknown";
	};
	spreadBps?: number;
	feeBpsPerSide?: number;
	slippageBpsPerSide?: number;
}

function num(value: unknown, fallback = 0): number {
	const n = Number(value);
	return Number.isFinite(n) ? n : fallback;
}

export function normalizeEquityCandles(rawCandles: unknown[]): NormalizedEquityCandle[] {
	return (Array.isArray(rawCandles) ? rawCandles : [])
		.map((row) => {
			if (Array.isArray(row)) {
				const rawT = num(row[0]);
				return {
					t: rawT > 0 && rawT < 1e11 ? rawT * 1000 : rawT,
					o: num(row[1]),
					h: num(row[2]),
					l: num(row[3]),
					c: num(row[4]),
					v: num(row[5]),
				};
			}
			const r = row && typeof row === "object" ? (row as Record<string, unknown>) : {};
			const rawT = num(r.t ?? r.time ?? r.timestamp);
			return {
				t: rawT > 0 && rawT < 1e11 ? rawT * 1000 : rawT,
				o: num(r.o ?? r.open),
				h: num(r.h ?? r.high),
				l: num(r.l ?? r.low),
				c: num(r.c ?? r.close),
				v: num(r.v ?? r.volume),
			};
		})
		.filter((c) => c.t > 0 && c.o > 0 && c.h > 0 && c.l > 0 && c.c > 0)
		.sort((a, b) => a.t - b.t);
}

/**
 * 剔除美东周末休市（周六/周日）的薄流动性假 K 线，防止均线、ATR 与 ADX 被非交易时段污染。
 * 当样本过少（如测试网/新上线标的）时自动回退保留全量，保证不中断。
 */
export function filterEquityCandlesBySession(
	candles: NormalizedEquityCandle[],
	mode: "weekday_only" | "regular_only" | "all" = "weekday_only",
	minFallbackCount = 30,
): NormalizedEquityCandle[] {
	if (mode === "all" || candles.length <= minFallbackCount) return candles;
	const filtered = candles.filter((bar) => {
		const info = classifyTokenizedStockSession(new Date(bar.t));
		if (mode === "regular_only") return info.session === "regular";
		return info.session !== "closed";
	});
	return filtered.length >= minFallbackCount ? filtered : candles;
}

function computeEma(values: number[], period: number): number | null {
	if (values.length < period) return null;
	const k = 2 / (period + 1);
	let ema = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
	for (let i = period; i < values.length; i++) {
		ema = values[i] * k + ema * (1 - k);
	}
	return Number.isFinite(ema) ? ema : null;
}

function computeAtr14(bars: NormalizedEquityCandle[]): number | null {
	if (bars.length < 15) return null;
	const trs: number[] = [];
	for (let i = 1; i < bars.length; i++) {
		const prev = bars[i - 1].c;
		const tr = Math.max(
			bars[i].h - bars[i].l,
			Math.abs(bars[i].h - prev),
			Math.abs(bars[i].l - prev),
		);
		if (Number.isFinite(tr) && tr >= 0) trs.push(tr);
	}
	if (trs.length < 14) return null;
	const slice = trs.slice(-14);
	return slice.reduce((a, b) => a + b, 0) / slice.length;
}

function aggregateTo4h(hourly: NormalizedEquityCandle[]): NormalizedEquityCandle[] {
	const buckets = new Map<number, NormalizedEquityCandle>();
	const span = 4 * 3_600_000;
	for (const bar of hourly) {
		const key = Math.floor(bar.t / span) * span;
		const existing = buckets.get(key);
		if (!existing) {
			buckets.set(key, { ...bar, t: key });
		} else {
			existing.h = Math.max(existing.h, bar.h);
			existing.l = Math.min(existing.l, bar.l);
			existing.c = bar.c;
			existing.v += bar.v;
		}
	}
	return [...buckets.values()].sort((a, b) => a.t - b.t);
}

/**
 * 构造美股永续专属量化参数档位（复用 src/quant/strategies.ts 内核，不修改加密全局常量）。
 */
export function createUsEquityQuantConfig(options: {
	enabledStrategies: UsEquityQuantStrategyId[];
	feeBpsPerSide?: number;
	slippageBpsPerSide?: number;
	maxSpreadBps?: number;
}): QuantConfig {
	const coreStrategies: StrategyId[] = [];
	if (options.enabledStrategies.includes("trend_pullback")) coreStrategies.push("trend_pullback");
	if (options.enabledStrategies.includes("volatility_breakout")) {
		coreStrategies.push("volatility_breakout");
	}
	return {
		...DEFAULT_QUANT_CONFIG,
		mode: "multi",
		strategies: coreStrategies.length ? coreStrategies : ["trend_pullback"],
		timeframe: "15m",
		direction: "both",
		minEdgeBps: 6,
		minRewardRisk: 1.4,
		maxSpreadBps: options.maxSpreadBps ?? 18,
		minDepthUsdt: 25_000,
		feeBpsPerSide: options.feeBpsPerSide ?? 4,
		slippageBpsPerSide: options.slippageBpsPerSide ?? 2,
	};
}

function evaluateMidTerm4hEquitySignal(input: {
	symbol: string;
	sector: { id: string; label: string };
	bars1h: NormalizedEquityCandle[];
	bars4h: NormalizedEquityCandle[];
	stopAtrMult: number;
	takeProfitRMultiple: number;
	tickSize: number;
	costBpsRoundTrip: number;
}): { signal: UsEquityQuantSignal | null; reason: string } {
	const series4h = input.bars4h.length >= 25 ? input.bars4h : aggregateTo4h(input.bars1h);
	if (series4h.length < 25 || input.bars1h.length < 22) {
		return { signal: null, reason: "4H/1H 有效K线样本不足" };
	}
	const closes4h = series4h.map((b) => b.c);
	const emaFast4h = computeEma(closes4h, 12);
	const emaSlow4h = computeEma(closes4h, 24);
	const atr4h = computeAtr14(series4h);
	const closes1h = input.bars1h.map((b) => b.c);
	const ema20_1h = computeEma(closes1h, 20);
	const atr1h = computeAtr14(input.bars1h);
	const last1h = input.bars1h[input.bars1h.length - 1];
	const prev1h = input.bars1h[input.bars1h.length - 2];

	if (!emaFast4h || !emaSlow4h || !atr4h || !ema20_1h || !atr1h || !last1h || !prev1h) {
		return { signal: null, reason: "4H 趋势指标尚未就绪" };
	}

	const trendGap = (emaFast4h - emaSlow4h) / emaSlow4h;
	if (Math.abs(trendGap) < 0.0025) {
		return { signal: null, reason: "4H 快慢均线纠缠，无明确波段方向" };
	}
	const side: "long" | "short" = trendGap > 0 ? "long" : "short";
	const entry = last1h.c;
	// 1H 回踩确认：前一根或当前根触及/接近 1H EMA20，且当前收盘顺势确认
	const pullbackTouch =
		side === "long"
			? Math.min(last1h.l, prev1h.l) <= ema20_1h + atr1h * 0.45 &&
				last1h.c > ema20_1h &&
				last1h.c >= prev1h.c
			: Math.max(last1h.h, prev1h.h) >= ema20_1h - atr1h * 0.45 &&
				last1h.c < ema20_1h &&
				last1h.c <= prev1h.c;

	if (!pullbackTouch) {
		return {
			signal: null,
			reason: side === "long" ? "4H 偏多，但 1H 尚未完成回踩 EMA20 确认" : "4H 偏空，但 1H 尚未完成反抽 EMA20 确认",
		};
	}

	const stopDist = Math.max(atr1h * input.stopAtrMult, entry * 0.008);
	const rawStop = side === "long" ? entry - stopDist : entry + stopDist;
	const rawTp =
		side === "long"
			? entry + stopDist * input.takeProfitRMultiple
			: entry - stopDist * input.takeProfitRMultiple;
	const stopLoss = alignOrderPrice(rawStop, input.tickSize, side === "long" ? "down" : "up");
	const takeProfit = alignOrderPrice(rawTp, input.tickSize, side === "long" ? "up" : "down");
	const actualStopDist = Math.abs(entry - stopLoss);
	const actualTpDist = Math.abs(takeProfit - entry);
	const rewardRisk = actualStopDist > 0 ? actualTpDist / actualStopDist : 0;
	const grossTargetBps = (actualTpDist / entry) * 10_000;
	const edgeBps = grossTargetBps * 0.45 - input.costBpsRoundTrip;
	if (edgeBps < 8 || rewardRisk < 1.5) {
		return { signal: null, reason: `4H 波段净优势不足 (${edgeBps.toFixed(1)} bps)` };
	}

	const trendStrength = Math.min(30, Math.abs(trendGap) * 2000);
	const score = Number((55 + trendStrength + Math.min(15, edgeBps * 0.15)).toFixed(2));
	const alignedLimit = alignOrderPrice(
		ema20_1h,
		input.tickSize,
		side === "long" ? "down" : "up",
	);
	const validSuggestedLimit =
		(side === "long" && alignedLimit < entry && alignedLimit > stopLoss) ||
		(side === "short" && alignedLimit > entry && alignedLimit < stopLoss)
			? alignedLimit
			: undefined;
	return {
		signal: {
			symbol: input.symbol,
			strategy: "midterm_4h_trend",
			side,
			entry: Number(entry.toFixed(4)),
			...(validSuggestedLimit ? { suggestedLimitPrice: validSuggestedLimit } : {}),
			stopLoss,
			takeProfit,
			rewardRisk: Number(rewardRisk.toFixed(2)),
			edgeBps: Number(edgeBps.toFixed(2)),
			score,
			regime: side === "long" ? "trend_up_4h" : "trend_down_4h",
			reason: `4H EMA12/24 ${side === "long" ? "多头" : "空头"}排列 + 1H 回踩 EMA20 顺势确认`,
			sector: input.sector,
		},
		reason: "4H 波段趋势回踩命中",
	};
}

/**
 * 在单个美股永续标的上运行多策略量化评估（15m/1h 复用加密核心策略引擎 + 美股 4H 波段策略 + SPY/QQQ 大盘过滤）。
 * 实盘决策与历史回测 100% 共享本函数，杜绝回测/实盘口径漂移。
 */
export function evaluateUsEquityQuantSignals(options: UsEquityQuantOptions): UsEquityQuantEvaluation {
	const nowMs = options.nowMs ?? Date.now();
	const session = options.session ?? classifyTokenizedStockSession(new Date(nowMs));
	const sector = getUsEquitySector(options.symbol);
	const tickSize = options.tickSize && options.tickSize > 0 ? options.tickSize : 0.01;
	const feeBps = options.feeBpsPerSide ?? 4;
	const slipBps = options.slippageBpsPerSide ?? 2;
	const spreadBps = options.spreadBps ?? 3;
	const roundTripCostBps = feeBps * 2 + slipBps * 2 + spreadBps;

	const raw15m = normalizeEquityCandles(options.candles15m);
	const raw1h = normalizeEquityCandles(options.candles1h);
	const raw4h = options.candles4h ? normalizeEquityCandles(options.candles4h) : [];

	const bars15m = filterEquityCandlesBySession(raw15m, "weekday_only", 30);
	const bars1h = filterEquityCandlesBySession(raw1h, "weekday_only", 30);
	const bars4h = raw4h.length ? filterEquityCandlesBySession(raw4h, "weekday_only", 25) : [];

	const closes1h = bars1h.map((b) => b.c);
	const ema20_1h = computeEma(closes1h, 20);
	const ema50_1h = computeEma(closes1h, 50);
	const atr14_1h = computeAtr14(bars1h);
	const lastPrice = bars15m.at(-1)?.c ?? bars1h.at(-1)?.c ?? 0;
	const atrPct_1h = lastPrice > 0 && atr14_1h ? (atr14_1h / lastPrice) * 100 : null;

	const signals: UsEquityQuantSignal[] = [];
	const diagnostics: UsEquityStrategyCheckDiagnostic[] = [];
	const openCloseNoise = isUsEquityOpenCloseNoiseWindow(session);

	let regime = "neutral";
	const coreEnabled = options.enabledStrategies.filter(
		(s) => s === "trend_pullback" || s === "volatility_breakout",
	);
	const hasValid15mSpacing =
		raw15m.length >= 60 &&
		raw15m.at(-1)!.t - raw15m.at(-2)!.t > 0 &&
		raw15m.at(-1)!.t - raw15m.at(-2)!.t <= 20 * 60_000;

	if (coreEnabled.length > 0 && !openCloseNoise && hasValid15mSpacing && raw1h.length >= 40) {
		try {
			const quantCfg = createUsEquityQuantConfig({
				enabledStrategies: coreEnabled,
				feeBpsPerSide: feeBps,
				slippageBpsPerSide: slipBps,
				maxSpreadBps: Math.max(15, spreadBps + 5),
			});
			const evalNow = Math.max(nowMs, raw15m.at(-1)!.t + 15 * 60_000 + 1000);
			const coreEval = evaluateStrategies(options.symbol, raw15m, raw1h, quantCfg, evalNow, "standard");
			regime = coreEval.regime || regime;
			for (const strat of coreEnabled) {
				const hit = coreEval.signals.find((s) => s.strategy === strat);
				if (hit) {
					const rawStop =
						hit.side === "long"
							? hit.entry * (1 - hit.stopPct)
							: hit.entry * (1 + hit.stopPct);
					const stopLoss = alignOrderPrice(rawStop, tickSize, hit.side === "long" ? "down" : "up");
					const stopDist = Math.abs(hit.entry - stopLoss);
					const tpRaw =
						hit.side === "long"
							? hit.entry + stopDist * options.takeProfitRMultiple
							: hit.entry - stopDist * options.takeProfitRMultiple;
					const takeProfit = alignOrderPrice(tpRaw, tickSize, hit.side === "long" ? "up" : "down");
					const rr =
						stopDist > 0
							? Math.abs(takeProfit - hit.entry) / stopDist
							: hit.stopPct > 0
								? hit.targetPct / hit.stopPct
								: options.takeProfitRMultiple;
					signals.push({
						symbol: options.symbol,
						strategy: strat,
						side: hit.side,
						entry: Number(hit.entry.toFixed(4)),
						stopLoss,
						takeProfit,
						rewardRisk: Number(rr.toFixed(2)),
						edgeBps: Number(hit.edgeBps.toFixed(2)),
						score: Number(Math.max(45, Math.min(95, 55 + hit.edgeBps * 0.45 + rr * 6)).toFixed(2)),
						regime: coreEval.regime,
						reason: hit.reason || `${strat} 15m 量化信号触发`,
						sector,
					});
					diagnostics.push({
						strategy: strat,
						enabled: true,
						triggered: true,
						side: hit.side,
						reason: hit.reason || "触发",
					});
				} else {
					const diag = coreEval.diagnostics.find((d) => d.strategy === strat);
					const firstFail = diag?.checks?.find((c) => c.failed.length > 0)?.failed.slice(0, 2).join(" / ");
					diagnostics.push({
						strategy: strat,
						enabled: true,
						triggered: false,
						reason: firstFail || coreEval.reason || "未满足入场条件",
					});
				}
			}
		} catch (err) {
			for (const strat of coreEnabled) {
				diagnostics.push({
					strategy: strat,
					enabled: true,
					triggered: false,
					reason: `15m 规则引擎降级跳过: ${err instanceof Error ? err.message : String(err)}`,
				});
			}
		}
	} else {
		for (const strat of coreEnabled) {
			diagnostics.push({
				strategy: strat,
				enabled: true,
				triggered: false,
				reason: openCloseNoise ? "处于美东开/收盘抖动期，暂停 15m 信号" : "15m/1h K线样本不足",
			});
		}
	}

	// 4H 波段趋势策略
	if (options.enabledStrategies.includes("midterm_4h_trend")) {
		const res4h = evaluateMidTerm4hEquitySignal({
			symbol: options.symbol,
			sector,
			bars1h,
			bars4h,
			stopAtrMult: options.stopAtrMult,
			takeProfitRMultiple: options.takeProfitRMultiple,
			tickSize,
			costBpsRoundTrip: roundTripCostBps,
		});
		if (res4h.signal) {
			signals.push(res4h.signal);
			if (regime === "neutral") regime = res4h.signal.regime;
			diagnostics.push({
				strategy: "midterm_4h_trend",
				enabled: true,
				triggered: true,
				side: res4h.signal.side,
				reason: res4h.signal.reason,
			});
		} else {
			diagnostics.push({
				strategy: "midterm_4h_trend",
				enabled: true,
				triggered: false,
				reason: res4h.reason,
			});
		}
	}

	// SPY / QQQ 美股大盘顺势校准：大盘双双逆向时不放行逆势信号
	const spyTrend = options.benchmarkTrend?.spy;
	const qqqTrend = options.benchmarkTrend?.qqq;
	const bothBearish = spyTrend === "bearish" && qqqTrend === "bearish";
	const bothBullish = spyTrend === "bullish" && qqqTrend === "bullish";
	const alignedSignals = signals
		.filter((sig) => {
			if (bothBearish && sig.side === "long") return false;
			if (bothBullish && sig.side === "short") return false;
			return true;
		})
		.map((sig) => {
			const bonus =
				(bothBullish && sig.side === "long") || (bothBearish && sig.side === "short") ? 6 : 0;
			return { ...sig, score: Number((sig.score + bonus).toFixed(2)) };
		})
		.sort((a, b) => b.score - a.score || b.edgeBps - a.edgeBps);

	return {
		symbol: options.symbol,
		sector,
		regime,
		bestSignal: alignedSignals[0] || null,
		signals: alignedSignals,
		diagnostics,
		features: {
			price: Number(lastPrice.toFixed(4)),
			ema20_1h: ema20_1h !== null ? Number(ema20_1h.toFixed(4)) : null,
			ema50_1h: ema50_1h !== null ? Number(ema50_1h.toFixed(4)) : null,
			atr14_1h: atr14_1h !== null ? Number(atr14_1h.toFixed(4)) : null,
			atrPct_1h: atrPct_1h !== null ? Number(atrPct_1h.toFixed(3)) : null,
			filteredBars15m: bars15m.length,
			filteredBars1h: bars1h.length,
		},
	};
}
