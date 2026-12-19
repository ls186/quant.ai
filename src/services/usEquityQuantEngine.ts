import {
	type UsEquityQuantStrategyId,
	getUsEquitySector,
} from "./tokenizedStockContractConfig";
import {
	type TokenizedStockSessionInfo,
	classifyTokenizedStockSession,
	getUsEquityEasternDayKey,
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
	score?: number;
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
	require4hAlignment?: boolean;
	orbRange?: { high: number; low: number; bars: number } | null;
	sessionVwap?: number | null;
	orbTodRvol?: number | null;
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
 * 严格剔除尚未闭合的最后一根 K 线（bar.t + barDurationMs > nowMs），避免实盘拿未闭合棒算量比或追插针。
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
 * 计算同美东时段历史相对成交量（Time-of-Day RVOL）。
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

/**
 * 旧美股 4 策略（trend_pullback / volatility_breakout / midterm_4h_trend / orb_30m_regular）已退役，
 * 全面收敛至三引擎（xsec_momentum / ibs_rsi2_daily / crypto_proxy_zscore，见 usEquityThreeEngines.ts）。
 */
export function evaluateUsEquityQuantSignals(options: UsEquityQuantOptions): UsEquityQuantEvaluation {
	const raw1h = normalizeEquityCandles(options.candles1h);
	const raw15m = normalizeEquityCandles(options.candles15m);
	const bars1h = options.preFiltered ? raw1h : filterEquityCandlesBySession(raw1h, "weekday_only");
	const bars15m = options.preFiltered ? raw15m : filterEquityCandlesBySession(raw15m, "weekday_only");
	const price = bars1h[bars1h.length - 1]?.c ?? bars15m[bars15m.length - 1]?.c ?? 0;
	const sessionVwap = options.sessionVwap !== undefined ? options.sessionVwap : computeUsEquitySessionVwap(bars15m);
	return {
		symbol: options.symbol,
		sector: getUsEquitySector(options.symbol),
		regime: "three_engine_only",
		bestSignal: null,
		signals: [],
		diagnostics: options.enabledStrategies.map((strategy) => {
			const isThreeEngine =
				strategy === "xsec_momentum" ||
				strategy === "ibs_rsi2_daily" ||
				strategy === "crypto_proxy_zscore";
			return {
				strategy,
				enabled: isThreeEngine,
				triggered: false,
				reason: isThreeEngine
					? "由美股三引擎 (usEquityThreeEngines) 在日线/跨标的组合周期统一评估"
					: "旧版美股策略已下线，已收敛至三引擎 (xsec_momentum / ibs_rsi2_daily / crypto_proxy_zscore)",
			};
		}),
		features: {
			price,
			ema20_1h: null,
			ema50_1h: null,
			atr14_1h: null,
			atrPct_1h: null,
			sessionVwap,
			vwapDistAtr: null,
			filteredBars15m: bars15m.length,
			filteredBars1h: bars1h.length,
		},
	};
}
