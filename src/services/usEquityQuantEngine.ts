import {
	DEFAULT_QUANT_CONFIG,
	type QuantConfig,
	type StrategyId,
} from "../quant/strategies";
import { alignOrderPrice } from "../utils/orderUtils";
import {
	type UsEquityQuantStrategyId,
	getUsEquitySector,
} from "./tokenizedStockContractConfig";
import {
	type TokenizedStockSessionInfo,
	classifyTokenizedStockSession,
	getUsEquityEasternDayKey,
	isUsEquityOpenCloseNoiseWindow,
	isUsEquityOrbEntryWindow,
	isUsEquityOrbRangeWindow,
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
	/** 当采用被动限价回测单 (GTX) 在 suggestedLimitPrice 入场时，锚定挂单价的止损与止盈价 */
	limitStopLoss?: number;
	limitTakeProfit?: number;
	stopLoss: number;
	takeProfit: number;
	rewardRisk: number;
	edgeBps: number;
	score: number;
	regime: string;
	reason: string;
	sector: { id: string; label: string };
	/** 为 true 时提示执行层优先走市价/IOC，避免被动 GTX 挂单引发突破逆选择 */
	preferMarketExecution?: boolean;
	/** 为 true 时表示纯日内策略，须在美东 15:45 ET 收盘前自动平仓不隔夜 */
	intradayOnly?: boolean;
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
		sessionVwap: number | null;
		vwapDistAtr: number | null;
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
	/** 当为 true 时，15m 策略（趋势回踩/波动突破）仅放行与 4H EMA12/24 大趋势同向共振的信号 */
	require4hAlignment?: boolean;
	/** 回测场景可选传入当日已归集的 ORB 09:30-10:00 ET 开盘区间，避免重复遍历 */
	orbRange?: { high: number; low: number; bars: number } | null;
	/** 回测场景可选传入当日 09:30 ET 起算的 Session VWAP，避免重复遍历 */
	sessionVwap?: number | null;
	/** 回测场景可选传入同美东时段历史相对成交量 RVOL，避免重复遍历 */
	orbTodRvol?: number | null;
	/** 回测场景已预先剔除周末休市 K 线时置为 true，避免逐根重复做时区过滤 */
	preFiltered?: boolean;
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
 * 严格剔除尚未闭合的最后一根 K 线（bar.t + barDurationMs > nowMs），避免实盘拿刚开盘 1~2 分钟的未闭合棒算量比或追插针。
 */
export function dropUnclosedEquityCandles(
	candles: NormalizedEquityCandle[],
	barDurationMs: number,
	nowMs: number,
): NormalizedEquityCandle[] {
	if (!candles.length || !(barDurationMs > 0) || !(nowMs > 0)) return candles;
	const closed = candles.filter((b) => b.t + barDurationMs <= nowMs);
	return closed.length >= 20 ? closed : candles;
}

/**
 * 计算当日美东常规盘（09:30 ET 起算）成交量加权均价 Session VWAP。
 */
export function computeUsEquitySessionVwap(
	bars15m: NormalizedEquityCandle[],
	targetDayKey?: string,
): number | null {
	if (!bars15m.length) return null;
	const dayKey = targetDayKey || getUsEquityEasternDayKey(new Date(bars15m[bars15m.length - 1].t));
	let pv = 0;
	let vol = 0;
	for (let i = Math.max(0, bars15m.length - 36); i < bars15m.length; i++) {
		const b = bars15m[i];
		const d = new Date(b.t);
		if (getUsEquityEasternDayKey(d) !== dayKey) continue;
		const sess = classifyTokenizedStockSession(d);
		if (sess.session !== "regular") continue;
		const tp = (b.h + b.l + b.c) / 3;
		pv += tp * b.v;
		vol += b.v;
	}
	return vol > 0 ? pv / vol : null;
}

/**
 * 计算同美东时段历史相对成交量（Time-of-Day RVOL）：
 * 拿当前 15m 棒成交量除以过去多个交易日同一美东分钟（如 10:15 ET）的平均成交量，
 * 避免早盘拿 05:00-09:30 ET 盘前低量 K 线做分母产生“假放量”。样本不足 minSampleDays 时返回 null 以便回退。
 */
export function computeUsEquityTimeOfDayRvol(
	bars15m: NormalizedEquityCandle[],
	minSampleDays = 4,
	lookbackDays = 10,
): number | null {
	if (bars15m.length < 30) return null;
	const last = bars15m[bars15m.length - 1];
	const lastDate = new Date(last.t);
	const lastDay = getUsEquityEasternDayKey(lastDate);
	const lastSess = classifyTokenizedStockSession(lastDate);
	if (lastSess.session !== "regular") return null;
	const samples: number[] = [];
	for (let i = bars15m.length - 2; i >= 0 && samples.length < lookbackDays; i--) {
		const b = bars15m[i];
		const d = new Date(b.t);
		if (getUsEquityEasternDayKey(d) === lastDay) continue;
		const s = classifyTokenizedStockSession(d);
		if (s.session === "regular" && s.minutesOfDay === lastSess.minutesOfDay && b.v > 0) {
			samples.push(b.v);
		}
	}
	if (samples.length < minSampleDays) return null;
	const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
	return avg > 0 ? last.v / avg : null;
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

function computeMean(values: number[]): number {
	return values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
}

/**
 * 美股永续专属 15m 趋势回踩策略：
 * - 1H 趋势方向（EMA20/EMA50 分离 >= 0.20% 且斜率同向）
 * - 15m 回踩 EMA20 支撑/阻力区并顺势收盘确认 + 量能不萎缩
 * - 按美股真实点差与用户配置的止损/止盈倍数核算扣费后净优势与净盈亏比，避免加密 1% 硬止损封顶与 15bps 虚高点差造成的死锁
 */
function evaluateTrendPullback15mEquitySignal(input: {
	symbol: string;
	sector: { id: string; label: string };
	bars15m: NormalizedEquityCandle[];
	bars1h: NormalizedEquityCandle[];
	stopAtrMult: number;
	takeProfitRMultiple: number;
	tickSize: number;
	costBpsRoundTrip: number;
}): { signal: UsEquityQuantSignal | null; regime: string; reason: string } {
	if (input.bars15m.length < 30 || input.bars1h.length < 52) {
		return { signal: null, regime: "neutral", reason: "15m/1h 有效K线样本不足" };
	}
	const closes1h = input.bars1h.map((b) => b.c);
	const ema20_1h = computeEma(closes1h, 20);
	const ema20_1hPrev = computeEma(closes1h.slice(0, -1), 20);
	const ema50_1h = computeEma(closes1h, 50);
	const last1h = input.bars1h[input.bars1h.length - 1];
	if (!ema20_1h || !ema20_1hPrev || !ema50_1h || !last1h) {
		return { signal: null, regime: "neutral", reason: "小时均线指标尚未就绪" };
	}

	const sep1h = (ema20_1h - ema50_1h) / ema50_1h;
	const regime = Math.abs(sep1h) < 0.002 ? "range" : sep1h > 0 ? "trend_up" : "trend_down";
	if (regime === "range") {
		return { signal: null, regime, reason: "1H 均线纠缠，无明确趋势方向" };
	}

	const side: "long" | "short" = regime === "trend_up" ? "long" : "short";
	const slopeAligned =
		side === "long"
			? ema20_1h >= ema20_1hPrev && last1h.c >= ema20_1h * 0.998
			: ema20_1h <= ema20_1hPrev && last1h.c <= ema20_1h * 1.002;
	if (!slopeAligned) {
		return {
			signal: null,
			regime,
			reason: side === "long" ? "1H 均线已拐头向下" : "1H 均线已拐头向上",
		};
	}

	const closes15m = input.bars15m.map((b) => b.c);
	const ema20_15m = computeEma(closes15m, 20);
	const atr15m = computeAtr14(input.bars15m);
	const last15m = input.bars15m[input.bars15m.length - 1];
	const prev15m = input.bars15m[input.bars15m.length - 2];
	const hist20 = input.bars15m.slice(-21, -1);
	const avgVol20 = computeMean(hist20.map((b) => b.v));

	if (!ema20_15m || !atr15m || !last15m || !prev15m || !(avgVol20 > 0)) {
		return { signal: null, regime, reason: "15m 回踩指标或量能样本不足" };
	}

	const entry = last15m.c;
	const atrPct = atr15m / entry;
	if (!(atrPct > 0.0008 && atrPct < 0.04)) {
		return { signal: null, regime, reason: `15m ATR 波动 ${(atrPct * 100).toFixed(2)}% 超出有效范围` };
	}

	const touchBand = atr15m * 0.3;
	const touched =
		side === "long"
			? Math.min(last15m.l, prev15m.l) <= ema20_15m + touchBand
			: Math.max(last15m.h, prev15m.h) >= ema20_15m - touchBand;
	if (!touched) {
		return {
			signal: null,
			regime,
			reason: side === "long" ? "15m 尚未回踩触及 EMA20 支撑区" : "15m 尚未反抽触及 EMA20 阻力区",
		};
	}

	const reclaimed =
		side === "long"
			? last15m.c > ema20_15m && last15m.c > prev15m.c
			: last15m.c < ema20_15m && last15m.c < prev15m.c;
	if (!reclaimed) {
		return {
			signal: null,
			regime,
			reason: side === "long" ? "15m 收盘尚未顺势收复均线" : "15m 收盘尚未顺势跌破均线",
		};
	}

	const volRatio = last15m.v / avgVol20;
	if (volRatio < 0.65) {
		return { signal: null, regime, reason: `回踩确认量能偏弱 (${volRatio.toFixed(2)}x)` };
	}

	const stopDist = Math.max(atr15m * input.stopAtrMult, entry * 0.0045);
	const rawStop = side === "long" ? entry - stopDist : entry + stopDist;
	const rawTp =
		side === "long"
			? entry + stopDist * input.takeProfitRMultiple
			: entry - stopDist * input.takeProfitRMultiple;
	const stopLoss = alignOrderPrice(rawStop, input.tickSize, side === "long" ? "down" : "up");
	const takeProfit = alignOrderPrice(rawTp, input.tickSize, side === "long" ? "up" : "down");
	const actualStopDist = Math.abs(entry - stopLoss);
	const actualTpDist = Math.abs(takeProfit - entry);
	const costFraction = input.costBpsRoundTrip / 10_000;
	const riskPct = actualStopDist / entry;
	const rewardPct = actualTpDist / entry;
	const netEdgeBps = (rewardPct - costFraction) * 10_000;
	const netRewardRisk = riskPct + costFraction > 0 ? (rewardPct - costFraction) / (riskPct + costFraction) : 0;

	if (netEdgeBps < 10 || netRewardRisk < 1.35) {
		return {
			signal: null,
			regime,
			reason: `15m 扣费空间不足 (净空间 ${netEdgeBps.toFixed(1)} bps · 净RR ${netRewardRisk.toFixed(2)})`,
		};
	}

	const alignedLimit = alignOrderPrice(ema20_15m, input.tickSize, side === "long" ? "down" : "up");
	const validSuggestedLimit =
		(side === "long" && alignedLimit < entry && alignedLimit > stopLoss) ||
		(side === "short" && alignedLimit > entry && alignedLimit < stopLoss)
			? alignedLimit
			: undefined;

	const trendScore = Math.min(20, Math.abs(sep1h) * 2500);
	const score = Number(
		Math.max(50, Math.min(96, 54 + trendScore + Math.min(14, netEdgeBps * 0.12) + Math.min(8, volRatio * 4))).toFixed(2),
	);

	return {
		regime,
		reason: "15m 顺势回踩 EMA20 命中",
		signal: {
			symbol: input.symbol,
			strategy: "trend_pullback",
			side,
			entry: Number(entry.toFixed(4)),
			...(validSuggestedLimit ? { suggestedLimitPrice: validSuggestedLimit } : {}),
			stopLoss,
			takeProfit,
			rewardRisk: Number(netRewardRisk.toFixed(2)),
			edgeBps: Number(netEdgeBps.toFixed(2)),
			score,
			regime,
			reason: `1H EMA20/50 ${side === "long" ? "多头" : "空头"}趋势 + 15m 回踩 EMA20 收复 (量比 ${volRatio.toFixed(2)}x)`,
			sector: input.sector,
		},
	};
}

/**
 * 美股永续专属 15m 波动突破策略：
 * - 前 20 根 15m 区间充分收敛（宽幅 < 4.5% 且 <= 8.5×ATR），过滤末段追高
 * - 当前 15m 放量（>= 1.25x 均量）收盘突破前 20 根高/低点，且不逆 1H 强趋势
 * - 按美股真实点差与用户配置的止损/止盈倍数核算扣费后净空间与净盈亏比
 */
function evaluateVolatilityBreakout15mEquitySignal(input: {
	symbol: string;
	sector: { id: string; label: string };
	bars15m: NormalizedEquityCandle[];
	bars1h: NormalizedEquityCandle[];
	stopAtrMult: number;
	takeProfitRMultiple: number;
	tickSize: number;
	costBpsRoundTrip: number;
}): { signal: UsEquityQuantSignal | null; regime: string; reason: string } {
	if (input.bars15m.length < 30 || input.bars1h.length < 52) {
		return { signal: null, regime: "neutral", reason: "15m/1h 有效K线样本不足" };
	}
	const closes1h = input.bars1h.map((b) => b.c);
	const ema20_1h = computeEma(closes1h, 20);
	const ema50_1h = computeEma(closes1h, 50);
	const last1h = input.bars1h[input.bars1h.length - 1];
	const atr15m = computeAtr14(input.bars15m);
	const last15m = input.bars15m[input.bars15m.length - 1];
	const hist20 = input.bars15m.slice(-21, -1);
	const avgVol20 = computeMean(hist20.map((b) => b.v));

	if (!ema20_1h || !ema50_1h || !last1h || !atr15m || !last15m || !(avgVol20 > 0)) {
		return { signal: null, regime: "neutral", reason: "15m 突破指标或量能样本不足" };
	}

	const sep1h = (ema20_1h - ema50_1h) / ema50_1h;
	const regime = Math.abs(sep1h) < 0.002 ? "range" : sep1h > 0 ? "trend_up" : "trend_down";
	const entry = last15m.c;
	const atrPct = atr15m / entry;
	if (!(atrPct > 0.0008 && atrPct < 0.04)) {
		return { signal: null, regime, reason: `15m ATR 波动 ${(atrPct * 100).toFixed(2)}% 超出有效范围` };
	}

	const high20 = Math.max(...hist20.map((b) => b.h));
	const low20 = Math.min(...hist20.map((b) => b.l));
	const rangeWidth = high20 - low20;
	const rangePct = rangeWidth / entry;
	const rangeAtr = atr15m > 0 ? rangeWidth / atr15m : 99;
	if (rangePct >= 0.045 || rangeAtr > 8.5) {
		return {
			signal: null,
			regime,
			reason: `前20根区间未收敛 (${(rangePct * 100).toFixed(2)}% / ${rangeAtr.toFixed(1)}×ATR)`,
		};
	}

	const volRatio = last15m.v / avgVol20;
	if (volRatio < 1.25) {
		return { signal: null, regime, reason: `突破量能未达门槛 (${volRatio.toFixed(2)}x < 1.25x)` };
	}

	const side: "long" | "short" | null = entry > high20 ? "long" : entry < low20 ? "short" : null;
	if (!side) {
		return { signal: null, regime, reason: "收盘未突破前20根高低区间" };
	}

	if ((side === "long" && regime === "trend_down") || (side === "short" && regime === "trend_up")) {
		return { signal: null, regime, reason: "突破方向与 1H 主趋势冲突" };
	}

	const ext = side === "long" ? entry - high20 : low20 - entry;
	const body = side === "long" ? entry - last15m.o : last15m.o - entry;
	if (ext > atr15m * 0.9 || body > atr15m * 1.8) {
		return { signal: null, regime, reason: "突破K线延伸过长，避免追单" };
	}

	const overextended1h =
		side === "long" ? last1h.c > ema20_1h * 1.035 : last1h.c < ema20_1h * 0.965;
	if (overextended1h) {
		return { signal: null, regime, reason: "1H 价格偏离均线过远" };
	}

	const stopDist = Math.max(atr15m * input.stopAtrMult, entry * 0.0045);
	const rawStop = side === "long" ? entry - stopDist : entry + stopDist;
	const rawTp =
		side === "long"
			? entry + stopDist * input.takeProfitRMultiple
			: entry - stopDist * input.takeProfitRMultiple;
	const stopLoss = alignOrderPrice(rawStop, input.tickSize, side === "long" ? "down" : "up");
	const takeProfit = alignOrderPrice(rawTp, input.tickSize, side === "long" ? "up" : "down");
	const actualStopDist = Math.abs(entry - stopLoss);
	const actualTpDist = Math.abs(takeProfit - entry);
	const costFraction = input.costBpsRoundTrip / 10_000;
	const riskPct = actualStopDist / entry;
	const rewardPct = actualTpDist / entry;
	const netEdgeBps = (rewardPct - costFraction) * 10_000;
	const netRewardRisk = riskPct + costFraction > 0 ? (rewardPct - costFraction) / (riskPct + costFraction) : 0;

	if (netEdgeBps < 10 || netRewardRisk < 1.35) {
		return {
			signal: null,
			regime,
			reason: `15m 突破扣费空间不足 (净空间 ${netEdgeBps.toFixed(1)} bps · 净RR ${netRewardRisk.toFixed(2)})`,
		};
	}

	const breakoutAnchor = side === "long" ? high20 : low20;
	const alignedLimit = alignOrderPrice(breakoutAnchor, input.tickSize, side === "long" ? "down" : "up");
	const validSuggestedLimit =
		(side === "long" && alignedLimit < entry && alignedLimit > stopLoss) ||
		(side === "short" && alignedLimit > entry && alignedLimit < stopLoss)
			? alignedLimit
			: undefined;

	const volBonus = Math.min(18, (volRatio - 1.0) * 10);
	const score = Number(
		Math.max(52, Math.min(97, 56 + volBonus + Math.min(14, netEdgeBps * 0.12))).toFixed(2),
	);

	return {
		regime,
		reason: "15m 收敛放量突破命中",
		signal: {
			symbol: input.symbol,
			strategy: "volatility_breakout",
			side,
			entry: Number(entry.toFixed(4)),
			...(validSuggestedLimit ? { suggestedLimitPrice: validSuggestedLimit } : {}),
			stopLoss,
			takeProfit,
			rewardRisk: Number(netRewardRisk.toFixed(2)),
			edgeBps: Number(netEdgeBps.toFixed(2)),
			score,
			regime,
			reason: `前20根收敛(${rangeAtr.toFixed(1)}×ATR) + 放量(${volRatio.toFixed(2)}x)收盘突破${side === "long" ? "上沿" : "下沿"}`,
			sector: input.sector,
		},
	};
}

/**
 * 美股常规盘 ORB 30m 开盘区间突破策略（ORB 2.0 / R5 115 天同源消融验证）：
 * - 仅在美东常规盘 10:00–12:00 ET 早盘黄金窗口评估，依据当日 09:30–10:00 ET 前两根 15m 闭合 K 线确定 [ORH, ORL]
 * - 顺 1H EMA20/50 主趋势 + 同美东时段相对成交量 RVOL (>=1.15x) + 当日 Session VWAP 同侧确认
 * - 温和防深追三道护栏：超出 OR 沿 <= 1.0×orRange、距当日 Session VWAP <= 2.2×ATR15m、距 1H EMA20 <= 3.2%
 * - 纯日内持仓，须配合美东 15:45 ET 收盘前自动平仓保护，彻底规避隔夜跳空与周末风险
 */
function evaluateOrb30mRegularEquitySignal(input: {
	symbol: string;
	sector: { id: string; label: string };
	bars15m: NormalizedEquityCandle[];
	bars1h: NormalizedEquityCandle[];
	session: TokenizedStockSessionInfo;
	nowMs: number;
	stopAtrMult: number;
	takeProfitRMultiple: number;
	tickSize: number;
	costBpsRoundTrip: number;
	orbRange?: { high: number; low: number; bars: number } | null;
	sessionVwap?: number | null;
	orbTodRvol?: number | null;
}): { signal: UsEquityQuantSignal | null; regime: string; reason: string } {
	if (!isUsEquityOrbEntryWindow(input.session)) {
		return { signal: null, regime: "neutral", reason: "非美东 ORB 早盘突破窗口（仅 10:00–12:00 ET）" };
	}
	if (input.bars15m.length < 22 || input.bars1h.length < 50) {
		return { signal: null, regime: "neutral", reason: "ORB 所需 15m/1h K 线样本不足" };
	}

	let orh = input.orbRange?.high ?? 0;
	let orl = input.orbRange?.low ?? Number.POSITIVE_INFINITY;
	let orBars = input.orbRange?.bars ?? 0;
	const targetDay = getUsEquityEasternDayKey(new Date(input.bars15m[input.bars15m.length - 1].t));

	if (!input.orbRange) {
		orh = 0;
		orl = Number.POSITIVE_INFINITY;
		orBars = 0;
		for (let i = Math.max(0, input.bars15m.length - 32); i < input.bars15m.length; i++) {
			const b = input.bars15m[i];
			const bDate = new Date(b.t);
			if (getUsEquityEasternDayKey(bDate) !== targetDay) continue;
			const bSession = classifyTokenizedStockSession(bDate);
			if (isUsEquityOrbRangeWindow(bSession)) {
				orh = Math.max(orh, b.h);
				orl = Math.min(orl, b.l);
				orBars += 1;
			}
		}
	}

	if (orBars < 2 || !(orh > orl && orl > 0 && Number.isFinite(orl))) {
		return { signal: null, regime: "neutral", reason: "当日 09:30–10:00 ET 开盘 30m 区间尚未完整" };
	}

	const last15m = input.bars15m[input.bars15m.length - 1];
	const entry = last15m.c;
	const orRange = orh - orl;
	const orRangePct = orRange / entry;
	if (orRangePct < 0.003 || orRangePct > 0.04) {
		return {
			signal: null,
			regime: "neutral",
			reason: `开盘 30m 振幅 ${(orRangePct * 100).toFixed(2)}% 超出有效范围 (0.3%–4.0%)`,
		};
	}

	const hist20 = input.bars15m.slice(-21, -1);
	const avgVol20 = computeMean(hist20.map((b) => b.v));
	const atr15m = computeAtr14(input.bars15m);
	if (!atr15m || !(avgVol20 > 0)) {
		return { signal: null, regime: "neutral", reason: "ORB 15m ATR 或量能基准不足" };
	}

	const fallbackVolRatio = last15m.v / avgVol20;
	const todRvol =
		input.orbTodRvol !== undefined
			? input.orbTodRvol
			: computeUsEquityTimeOfDayRvol(input.bars15m, 4, 10);
	const volRatio = todRvol !== null && Number.isFinite(todRvol) ? todRvol : fallbackVolRatio;
	const volLabel = todRvol !== null ? "时段RVOL" : "量比";
	if (volRatio < 1.15) {
		return { signal: null, regime: "neutral", reason: `ORB 突破${volLabel}不足 (${volRatio.toFixed(2)}x < 1.15x)` };
	}

	const closes1h = input.bars1h.map((b) => b.c);
	const ema20_1h = computeEma(closes1h, 20);
	const ema50_1h = computeEma(closes1h, 50);
	if (!ema20_1h || !ema50_1h) {
		return { signal: null, regime: "neutral", reason: "1H 均线方向尚未就绪" };
	}
	const regime = ema20_1h > ema50_1h ? "trend_up" : ema20_1h < ema50_1h ? "trend_down" : "neutral";

	let side: "long" | "short" | null = null;
	if (entry > orh && ema20_1h > ema50_1h) side = "long";
	else if (entry < orl && ema20_1h < ema50_1h) side = "short";

	if (!side) {
		return {
			signal: null,
			regime,
			reason:
				entry > orh || entry < orl
					? "开盘区间突破方向与 1H 主趋势不一致"
					: `价格仍位于开盘 30m 区间内 (${orl.toFixed(2)}–${orh.toFixed(2)})`,
		};
	}

	// Session VWAP 同侧确认 + 温和防深追三道护栏（避免在恐慌单棒砸穿后地板追空/追高）
	const sessionVwap =
		input.sessionVwap !== undefined
			? input.sessionVwap
			: computeUsEquitySessionVwap(input.bars15m, targetDay);
	if (sessionVwap !== null && sessionVwap > 0) {
		if ((side === "long" && entry < sessionVwap) || (side === "short" && entry > sessionVwap)) {
			return {
				signal: null,
				regime,
				reason: `突破方向逆当日 Session VWAP (${sessionVwap.toFixed(2)})，暂不入场`,
			};
		}
		const vwapDistAtr = (side === "long" ? entry - sessionVwap : sessionVwap - entry) / atr15m;
		if (vwapDistAtr > 2.2) {
			return {
				signal: null,
				regime,
				reason: `价格远离当日 Session VWAP (${vwapDistAtr.toFixed(2)}×ATR > 2.2×ATR)，防追单拦截`,
			};
		}
	}

	const ext = side === "long" ? entry - orh : orl - entry;
	const extOrRatio = orRange > 0 ? ext / orRange : 0;
	if (extOrRatio > 1.0) {
		return {
			signal: null,
			regime,
			reason: `突破超出开盘区间沿 ${extOrRatio.toFixed(2)}×OR (>1.0×OR)，避免地板追单`,
		};
	}

	const ema20DistPct =
		side === "long"
			? ((entry - ema20_1h) / ema20_1h) * 100
			: ((ema20_1h - entry) / ema20_1h) * 100;
	if (ema20DistPct > 3.2) {
		return {
			signal: null,
			regime,
			reason: `价格偏离 1H EMA20 过远 (${ema20DistPct.toFixed(2)}% > 3.2%)，防追单拦截`,
		};
	}

	const stopDist = Math.max(orRange * 0.6, atr15m * input.stopAtrMult, entry * 0.006);
	const rawStop = side === "long" ? entry - stopDist : entry + stopDist;
	const rawTp =
		side === "long"
			? entry + stopDist * input.takeProfitRMultiple
			: entry - stopDist * input.takeProfitRMultiple;
	const stopLoss = alignOrderPrice(rawStop, input.tickSize, side === "long" ? "down" : "up");
	const takeProfit = alignOrderPrice(rawTp, input.tickSize, side === "long" ? "up" : "down");
	const actualStopDist = Math.abs(entry - stopLoss);
	const actualTpDist = Math.abs(takeProfit - entry);
	const costFraction = input.costBpsRoundTrip / 10_000;
	const riskPct = actualStopDist / entry;
	const rewardPct = actualTpDist / entry;
	const netEdgeBps = (rewardPct - costFraction) * 10_000;
	const netRewardRisk =
		riskPct + costFraction > 0 ? (rewardPct - costFraction) / (riskPct + costFraction) : 0;

	if (netEdgeBps < 10 || netRewardRisk < 1.35) {
		return {
			signal: null,
			regime,
			reason: `ORB 扣费空间不足 (净空间 ${netEdgeBps.toFixed(1)} bps · 净RR ${netRewardRisk.toFixed(2)})`,
		};
	}

	const score = Number(
		Math.max(58, Math.min(96, 62 + Math.min(16, (volRatio - 1) * 12) + Math.min(14, netEdgeBps * 0.1))).toFixed(2),
	);

	// B1/B2 115天同源实证：OR 沿回测位 (ORH + 0.05×OR / ORL - 0.05×OR) 挂 Post-Only GTX 限价单
	// 既保留顺势突破过滤，又避免在恐慌单棒地板市价追单；关闭 RESTING_LIMIT_ENABLED 时仍可走保护限价 IOC。
	const rawRetestLimit = side === "long" ? orh + orRange * 0.05 : orl - orRange * 0.05;
	const alignedRetestLimit = alignOrderPrice(rawRetestLimit, input.tickSize, side === "long" ? "down" : "up");
	const validSuggestedLimit =
		(side === "long" && alignedRetestLimit < entry) || (side === "short" && alignedRetestLimit > entry)
			? alignedRetestLimit
			: undefined;
	let limitStopLoss: number | undefined;
	let limitTakeProfit: number | undefined;
	if (validSuggestedLimit !== undefined) {
		const limitStopDist = Math.max(orRange * 0.6, atr15m * input.stopAtrMult, validSuggestedLimit * 0.006);
		limitStopLoss = alignOrderPrice(
			side === "long" ? validSuggestedLimit - limitStopDist : validSuggestedLimit + limitStopDist,
			input.tickSize,
			side === "long" ? "down" : "up",
		);
		limitTakeProfit = alignOrderPrice(
			side === "long"
				? validSuggestedLimit + limitStopDist * input.takeProfitRMultiple
				: validSuggestedLimit - limitStopDist * input.takeProfitRMultiple,
			input.tickSize,
			side === "long" ? "up" : "down",
		);
	}

	return {
		regime,
		reason: "美股常规盘 ORB 30m 开盘区间突破命中",
		signal: {
			symbol: input.symbol,
			strategy: "orb_30m_regular",
			side,
			entry: Number(entry.toFixed(4)),
			...(validSuggestedLimit !== undefined ? { suggestedLimitPrice: validSuggestedLimit } : {}),
			...(limitStopLoss !== undefined ? { limitStopLoss } : {}),
			...(limitTakeProfit !== undefined ? { limitTakeProfit } : {}),
			stopLoss,
			takeProfit,
			rewardRisk: Number(netRewardRisk.toFixed(2)),
			edgeBps: Number(netEdgeBps.toFixed(2)),
			score,
			regime,
			reason: `常规盘开盘30m区间(${orl.toFixed(2)}–${orh.toFixed(2)})顺VWAP放量(${volLabel} ${volRatio.toFixed(2)}x)突破${side === "long" ? "上沿" : "下沿"}${validSuggestedLimit !== undefined ? ` · 回测GTX参考 ${validSuggestedLimit}` : ""} · 日内15:45 ET清仓`,
			sector: input.sector,
			preferMarketExecution: false,
			intradayOnly: true,
		},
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

	// 防地板追空/高位追多护栏：过滤单根大实体急跌/急拉远离 1H EMA20 的极端棒
	const ema20DistPct =
		side === "long" ? ((entry - ema20_1h) / ema20_1h) * 100 : ((ema20_1h - entry) / ema20_1h) * 100;
	const barBody1h = side === "long" ? entry - last1h.o : last1h.o - entry;
	if (ema20DistPct > 3.2 || (ema20DistPct > 1.2 && barBody1h > atr1h * 2.2)) {
		return {
			signal: null,
			reason: `1H 确认棒偏离 EMA20 过远 (${ema20DistPct.toFixed(2)}% / 实体 ${(barBody1h / atr1h).toFixed(2)}×ATR)，防追单拦截`,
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

	const raw15m = options.preFiltered
		? (options.candles15m as NormalizedEquityCandle[])
		: normalizeEquityCandles(options.candles15m);
	const raw1h = options.preFiltered
		? (options.candles1h as NormalizedEquityCandle[])
		: normalizeEquityCandles(options.candles1h);
	const raw4h = options.candles4h
		? options.preFiltered
			? (options.candles4h as NormalizedEquityCandle[])
			: normalizeEquityCandles(options.candles4h)
		: [];

	const bars15m = options.preFiltered ? raw15m : filterEquityCandlesBySession(raw15m, "weekday_only", 30);
	const bars1h = options.preFiltered ? raw1h : filterEquityCandlesBySession(raw1h, "weekday_only", 30);
	const bars4h = raw4h.length
		? options.preFiltered
			? raw4h
			: filterEquityCandlesBySession(raw4h, "weekday_only", 25)
		: [];

	const closes1h = bars1h.map((b) => b.c);
	const ema20_1h = computeEma(closes1h, 20);
	const ema50_1h = computeEma(closes1h, 50);
	const atr14_1h = computeAtr14(bars1h);
	const atr14_15m = computeAtr14(bars15m);
	const lastPrice = bars15m.at(-1)?.c ?? bars1h.at(-1)?.c ?? 0;
	const atrPct_1h = lastPrice > 0 && atr14_1h ? (atr14_1h / lastPrice) * 100 : null;
	const computedSessionVwap =
		options.sessionVwap !== undefined
			? options.sessionVwap
			: computeUsEquitySessionVwap(bars15m);
	const vwapDistAtr =
		computedSessionVwap && computedSessionVwap > 0 && atr14_15m && atr14_15m > 0
			? Number(((lastPrice - computedSessionVwap) / atr14_15m).toFixed(3))
			: null;

	const signals: UsEquityQuantSignal[] = [];
	const diagnostics: UsEquityStrategyCheckDiagnostic[] = [];
	const openCloseNoise = isUsEquityOpenCloseNoiseWindow(session);

	// 预先计算 4H 趋势方向（当开启 15m 顺 4H 共振滤网时使用）
	let trend4hSide: "long" | "short" | "neutral" = "neutral";
	if (options.require4hAlignment) {
		const series4h = bars4h.length >= 25 ? bars4h : aggregateTo4h(bars1h);
		if (series4h.length >= 25) {
			const c4h = series4h.map((b) => b.c);
			const f4 = computeEma(c4h, 12);
			const s4 = computeEma(c4h, 24);
			if (f4 && s4) {
				const gap4 = (f4 - s4) / s4;
				if (gap4 >= 0.002) trend4hSide = "long";
				else if (gap4 <= -0.002) trend4hSide = "short";
			}
		}
	}

	let regime = "neutral";
	const coreEnabled = options.enabledStrategies.filter(
		(s) => s === "trend_pullback" || s === "volatility_breakout",
	);
	const hasValid15mSeries = bars15m.length >= 30 && bars1h.length >= 52;

	if (coreEnabled.length > 0 && !openCloseNoise && hasValid15mSeries) {
		if (coreEnabled.includes("trend_pullback")) {
			const pbRes = evaluateTrendPullback15mEquitySignal({
				symbol: options.symbol,
				sector,
				bars15m,
				bars1h,
				stopAtrMult: options.stopAtrMult,
				takeProfitRMultiple: options.takeProfitRMultiple,
				tickSize,
				costBpsRoundTrip: roundTripCostBps,
			});
			if (pbRes.regime !== "neutral") regime = pbRes.regime;
			if (pbRes.signal && options.require4hAlignment && trend4hSide !== pbRes.signal.side) {
				diagnostics.push({
					strategy: "trend_pullback",
					enabled: true,
					triggered: false,
					reason:
						trend4hSide === "neutral"
							? "4H 均线纠缠，15m 顺 4H 共振滤网拦截"
							: `15m ${pbRes.signal.side === "long" ? "多头" : "空头"}与 4H 大趋势反向，共振滤网拦截`,
				});
			} else if (pbRes.signal) {
				signals.push(pbRes.signal);
				diagnostics.push({
					strategy: "trend_pullback",
					enabled: true,
					triggered: true,
					side: pbRes.signal.side,
					reason: pbRes.signal.reason,
				});
			} else {
				diagnostics.push({
					strategy: "trend_pullback",
					enabled: true,
					triggered: false,
					reason: pbRes.reason,
				});
			}
		}
		if (coreEnabled.includes("volatility_breakout")) {
			const vbRes = evaluateVolatilityBreakout15mEquitySignal({
				symbol: options.symbol,
				sector,
				bars15m,
				bars1h,
				stopAtrMult: options.stopAtrMult,
				takeProfitRMultiple: options.takeProfitRMultiple,
				tickSize,
				costBpsRoundTrip: roundTripCostBps,
			});
			if (regime === "neutral" && vbRes.regime !== "neutral") regime = vbRes.regime;
			if (vbRes.signal && options.require4hAlignment && trend4hSide !== vbRes.signal.side) {
				diagnostics.push({
					strategy: "volatility_breakout",
					enabled: true,
					triggered: false,
					reason:
						trend4hSide === "neutral"
							? "4H 均线纠缠，15m 顺 4H 共振滤网拦截"
							: `15m 突破与 4H 大趋势反向，共振滤网拦截`,
				});
			} else if (vbRes.signal) {
				signals.push(vbRes.signal);
				diagnostics.push({
					strategy: "volatility_breakout",
					enabled: true,
					triggered: true,
					side: vbRes.signal.side,
					reason: vbRes.signal.reason,
				});
			} else {
				diagnostics.push({
					strategy: "volatility_breakout",
					enabled: true,
					triggered: false,
					reason: vbRes.reason,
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

	// 美股常规盘 ORB 30m 开盘区间突破策略（ORB 2.0 / R5：同美东时段 RVOL + Session VWAP + 温和防深追）
	if (options.enabledStrategies.includes("orb_30m_regular")) {
		const orbRes = evaluateOrb30mRegularEquitySignal({
			symbol: options.symbol,
			sector,
			bars15m,
			bars1h,
			session,
			nowMs,
			stopAtrMult: options.stopAtrMult,
			takeProfitRMultiple: options.takeProfitRMultiple,
			tickSize,
			costBpsRoundTrip: roundTripCostBps,
			orbRange: options.orbRange,
			sessionVwap: computedSessionVwap,
			orbTodRvol: options.orbTodRvol,
		});
		if (regime === "neutral" && orbRes.regime !== "neutral") regime = orbRes.regime;
		if (orbRes.signal) {
			signals.push(orbRes.signal);
			diagnostics.push({
				strategy: "orb_30m_regular",
				enabled: true,
				triggered: true,
				side: orbRes.signal.side,
				reason: orbRes.signal.reason,
			});
		} else {
			diagnostics.push({
				strategy: "orb_30m_regular",
				enabled: true,
				triggered: false,
				reason: orbRes.reason,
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
			sessionVwap: computedSessionVwap !== null ? Number(computedSessionVwap.toFixed(4)) : null,
			vwapDistAtr,
			filteredBars15m: bars15m.length,
			filteredBars1h: bars1h.length,
		},
	};
}
