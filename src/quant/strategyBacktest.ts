import type { OhlcvCandle } from "../backtesting/intelligentBacktest";
import { freezeQuantExitRisk } from "./exitPolicy";
import { prepareResearchDataset, replayQuantRules, type ResearchReplayVariant, type ResearchTrade } from "./researchReplay";
import { QUANT_RULE_PROFILES } from "./rules";
import { DEFAULT_QUANT_CONFIG, evaluateResearchStrategies, quantExecutionHistoryBars, validateQuantConfig, type QuantConfig, type StrategyId } from "./strategies";
import { quantRoundTripCost } from "./costModel";
import { quantTimeframeMs } from "./timeframe";

export const STRATEGY_BACKTEST_POLICY = Object.freeze({ protocol: 1, windowBars: 10000, holdoutFraction: 0.4,
	minimumHoldoutTrades: 100, stressCostFactor: 2 });

/** Fixed, interpretable ATR edges (fraction of price); 1m uses the minute scalp research range. */
export function atrBucketEdges(timeframe: "1m" | "5m" | "15m") {
	return timeframe === "1m" ? [0, 0.0015, 0.002, 0.0029, 0.004, 0.006, Infinity] : [0, 0.002, 0.004, 0.007, 0.012, 0.03, Infinity];
}

const quantile = (values: number[], q: number) => {
	if (!values.length) return null;
	const sorted = [...values].sort((a, b) => a - b), position = (sorted.length - 1) * q, low = Math.floor(position);
	return sorted[low] + (sorted[Math.ceil(position)] - sorted[low]) * (position - low);
};
const distribution = (values: number[]) => ({ p25: quantile(values, 0.25), p50: quantile(values, 0.5), p75: quantile(values, 0.75) });

export function summarizeStrategyTrades(trades: ResearchTrade[]) {
	const returnsBps = trades.map(t => t.pnl / (t.entry * t.quantity) * 10000);
	const gains = trades.filter(t => t.pnl > 0).reduce((n, t) => n + t.pnl, 0), losses = -trades.filter(t => t.pnl < 0).reduce((n, t) => n + t.pnl, 0);
	let equity = 0, peak = 0, maxDrawdownUsdt = 0;
	for (const trade of [...trades].sort((a, b) => a.exitTime - b.exitTime)) {
		equity += trade.pnl; peak = Math.max(peak, equity); maxDrawdownUsdt = Math.max(maxDrawdownUsdt, peak - equity);
	}
	const reasons: Record<string, number> = {};
	for (const trade of trades) reasons[trade.reason] = (reasons[trade.reason] ?? 0) + 1;
	const withAtr = trades.filter(t => typeof t.atrPct === "number" && t.atrPct > 0);
	return {
		trades: trades.length, winRate: trades.length ? trades.filter(t => t.pnl > 0).length / trades.length : 0,
		expectancyBps: returnsBps.length ? returnsBps.reduce((a, b) => a + b, 0) / returnsBps.length : 0,
		netPnlUsdt: trades.reduce((n, t) => n + t.pnl, 0), feesUsdt: trades.reduce((n, t) => n + t.fee, 0),
		profitFactor: losses > 0 ? gains / losses : gains > 0 ? null : 0, maxDrawdownUsdt,
		exitReasons: reasons, timeStopShare: trades.length ? (reasons.max_holding ?? 0) / trades.length : 0,
		mfeAtr: distribution(withAtr.map(t => (t.mfePct ?? 0) / t.atrPct!)), maeAtr: distribution(withAtr.map(t => (t.maePct ?? 0) / t.atrPct!)),
		mfeBars: distribution(trades.map(t => t.mfeBars ?? 0)), holdingBars: distribution(trades.map(t => t.bars ?? 0)),
	};
}

export function bucketStrategyTrades(trades: ResearchTrade[], timeframe: "1m" | "5m" | "15m") {
	const edges = atrBucketEdges(timeframe);
	return edges.slice(0, -1).map((from, i) => {
		const rows = trades.filter(t => typeof t.atrPct === "number" && t.atrPct >= from && t.atrPct < edges[i + 1]);
		const s = summarizeStrategyTrades(rows);
		return { atrFromPct: from * 100, atrToPct: Number.isFinite(edges[i + 1]) ? edges[i + 1] * 100 : null,
			trades: s.trades, winRate: s.winRate, expectancyBps: s.expectancyBps, timeStopShare: s.timeStopShare };
	}).filter(bucket => bucket.trades > 0);
}

/** Contiguous windows; each evaluates only bars after the previous window's last evaluated bar, so no trade is counted twice. */
export function strategyBacktestWindows(candles: OhlcvCandle[], timeframe: "1m" | "5m" | "15m", windowBars: number = STRATEGY_BACKTEST_POLICY.windowBars, now = Date.now()) {
	const windows: Array<{ data: ReturnType<typeof prepareResearchDataset>; begin: number; end: number }> = [];
	let from = 0, evaluatedThrough = -Infinity;
	while (from < candles.length) {
		const slice = candles.slice(from, from + windowBars);
		if (slice.length < 800) break;
		let data: ReturnType<typeof prepareResearchDataset>;
		try { data = prepareResearchDataset(slice, timeframe, now); } catch (error) {
			if (String(error).includes("缺少策略预热")) break;
			throw error;
		}
		const begin = Math.max(data.startIndex, data.candles.findIndex(c => c.timestamp > evaluatedThrough));
		if (begin < 0 || begin >= data.candles.length) break;
		windows.push({ data, begin, end: data.candles.length });
		evaluatedThrough = data.candles.at(-1)!.timestamp;
		if (from + windowBars >= candles.length) break;
		from += windowBars - data.startIndex;
	}
	if (!windows.length) throw new Error("历史数据不足以形成一个包含预热的回测窗口");
	return windows;
}

/** Only the largest contiguous run is used; gaps must not be bridged by synthetic bars. */
export function largestContiguousRun(candles: OhlcvCandle[], timeframe: "1m" | "5m" | "15m") {
	const duration = quantTimeframeMs(timeframe), sorted = [...candles].sort((a, b) => a.timestamp - b.timestamp);
	let best: OhlcvCandle[] = [], current: OhlcvCandle[] = [];
	for (const candle of sorted) {
		if (candle.timestamp % duration !== 0) continue;
		const previous = current.at(-1);
		if (previous && candle.timestamp === previous.timestamp) continue;
		if (previous && candle.timestamp - previous.timestamp !== duration) { if (current.length > best.length) best = current; current = []; }
		current.push({ timestamp: candle.timestamp, open: candle.open, high: candle.high, low: candle.low, close: candle.close, volume: candle.volume });
	}
	return current.length > best.length ? current : best;
}

export type StrategyBacktestOptions = { symbol: string; timeframe: "1m" | "5m" | "15m"; strategies?: StrategyId[];
	config?: Partial<QuantConfig>; windowBars?: number; now?: number; variants?: Record<string, ResearchReplayVariant> };

/** Research-only comparison variants; "baseline" is the unchanged live entry/exit model. */
export function defaultStrategyVariants(strategy: StrategyId): Record<string, ResearchReplayVariant> {
	return strategy === "minute_scalp"
		? { baseline: {}, maker: { entryExecution: "maker" }, maker_breakeven_1atr: { entryExecution: "maker", breakevenAtrMultiple: 1 },
			maker_hold_20m: { entryExecution: "maker", maxHoldingMinutes: 20 } }
		: { baseline: {}, maker: { entryExecution: "maker" }, breakeven_1atr: { breakevenAtrMultiple: 1 } };
}

type Windows = ReturnType<typeof strategyBacktestWindows>;
const signalHorizonBars = (strategy: StrategyId, timeframe: "1m" | "5m" | "15m") =>
	Math.max(1, Math.round((strategy === "minute_scalp" ? 10 / 60 : strategy === "range_reversion" ? 1 : strategy === "volatility_breakout" ? 2 : 4) * 3600000 / quantTimeframeMs(timeframe)));

/**
 * Gross forward outcome of the price pattern alone, independent of the cost gate (and, for 1m,
 * of the ATR band), so a strategy that never trades can still be judged on whether its setup moves price.
 */
export async function strategyPatternStudy(windows: Windows, config: QuantConfig, strategy: StrategyId) {
	const horizon = signalHorizonBars(strategy, config.timeframe), roundTripCostBps = quantRoundTripCost(config) * 10000;
	const rows: Array<{ atrPct: number; grossBps: number; mfeAtr: number; maeAtr: number; targetFirst: boolean | null; fullSignal: boolean }> = [];
	const ignorable = (reason: string) => reason.includes("扣费") || reason === "分钟波动不在研究范围" || reason.startsWith("分钟波动低于扣费下限");
	for (const { data, begin, end } of windows) {
		const bars = data.candles.map(r => ({ t: r.timestamp / 1000, o: r.open, h: r.high, l: r.low, c: r.close, v: r.volume }));
		const hourly = data.hourly.map(r => ({ t: r.timestamp / 1000, o: r.open, h: r.high, l: r.low, c: r.close, v: r.volume }));
		let hourlyEnd = 0;
		for (let i = begin; i + horizon <= end; i++) {
			if (i % 256 === 0) await new Promise(resolve => setImmediate(resolve));
			const bar = data.candles[i];
			while (hourlyEnd < data.hourly.length && data.hourly[hourlyEnd].timestamp + 3600000 <= bar.timestamp) hourlyEnd++;
			const evaluation = evaluateResearchStrategies("RESEARCH", bars.slice(Math.max(0, i - quantExecutionHistoryBars(config.timeframe)), i), hourly.slice(Math.max(0, hourlyEnd - 80), hourlyEnd), config, bar.timestamp, QUANT_RULE_PROFILES.standard);
			const diagnostic = evaluation.diagnostics.find(d => d.strategy === strategy);
			const atrPct = Number(evaluation.features.atrPct) / 100;
			for (const check of diagnostic?.checks ?? []) {
				if (!check.failed.every(ignorable) || !(atrPct > 0)) continue;
				const sign = check.side === "long" ? 1 : -1, entry = bar.open, path = data.candles.slice(i, i + horizon);
				let targetFirst: boolean | null = null, mfe = 0, mae = 0;
				for (const step of path) {
					const favorable = sign * ((sign > 0 ? step.high : step.low) / entry - 1), adverse = -sign * ((sign > 0 ? step.low : step.high) / entry - 1);
					if (targetFirst === null && adverse >= atrPct) targetFirst = false;
					else if (targetFirst === null && favorable >= 2.5 * atrPct) targetFirst = true;
					mfe = Math.max(mfe, favorable); mae = Math.max(mae, adverse);
				}
				rows.push({ atrPct, grossBps: sign * (path.at(-1)!.close / entry - 1) * 10000, mfeAtr: mfe / atrPct, maeAtr: mae / atrPct, targetFirst, fullSignal: check.failed.length === 0 });
			}
		}
	}
	const mean = (values: number[]) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
	const decided = rows.filter(r => r.targetFirst !== null);
	const edges = atrBucketEdges(config.timeframe);
	return { protocol: 1, horizonBars: horizon, roundTripCostBps, setups: rows.length, fullSignals: rows.filter(r => r.fullSignal).length,
		meanGrossBps: mean(rows.map(r => r.grossBps)), medianGrossBps: quantile(rows.map(r => r.grossBps), 0.5),
		shareGrossAboveCost: rows.length ? rows.filter(r => r.grossBps > roundTripCostBps).length / rows.length : 0,
		targetFirstShare: decided.length ? decided.filter(r => r.targetFirst).length / decided.length : null,
		mfeAtr: distribution(rows.map(r => r.mfeAtr)), maeAtr: distribution(rows.map(r => r.maeAtr)),
		atrPct: distribution(rows.map(r => r.atrPct * 100)),
		atrBuckets: edges.slice(0, -1).map((from, i) => {
			const bucket = rows.filter(r => r.atrPct >= from && r.atrPct < edges[i + 1]);
			return { atrFromPct: from * 100, atrToPct: Number.isFinite(edges[i + 1]) ? edges[i + 1] * 100 : null, setups: bucket.length, meanGrossBps: mean(bucket.map(r => r.grossBps)) };
		}).filter(b => b.setups > 0),
		note: "形态出现后下一根开盘入场、持有至策略时长的毛收益；未扣费、未经过 ATR 门槛与成本闸门，仅用于判断形态本身是否有方向性" };
}

export async function runStrategyBacktest(candles: OhlcvCandle[], options: StrategyBacktestOptions) {
	const { timeframe } = options;
	const strategies = options.strategies ?? (timeframe === "1m" ? ["minute_scalp" as const] : DEFAULT_QUANT_CONFIG.strategies);
	const run = largestContiguousRun(candles, timeframe);
	const windows = strategyBacktestWindows(run, timeframe, options.windowBars, options.now);
	const evaluatedFrom = windows[0].data.candles[windows[0].begin].timestamp, evaluatedThrough = windows.at(-1)!.data.candles.at(-1)!.timestamp;
	const holdoutFrom = evaluatedFrom + Math.floor((evaluatedThrough - evaluatedFrom) * (1 - STRATEGY_BACKTEST_POLICY.holdoutFraction));
	const exitRisk = freezeQuantExitRisk({ maxHoldingHours: 4 });
	const results = [];
	for (const strategy of strategies) {
		const config = validateQuantConfig({ ...DEFAULT_QUANT_CONFIG, ...options.config, mode: "multi", selection: "rules", timeframe, strategies: [strategy] }, {allowInfeasibleSaved:true});
		const variants: Record<string, unknown> = {};
		for (const [name, variant] of Object.entries(options.variants ?? defaultStrategyVariants(strategy))) {
			const byCost: Record<string, { folds: unknown[]; trades: ResearchTrade[]; blockedEntries: number; makerOrders: number; makerMissed: number; breakevenArmed: number }> = {};
			for (const costFactor of [1, STRATEGY_BACKTEST_POLICY.stressCostFactor]) {
				const folds = [], trades: ResearchTrade[] = [];
				let blockedEntries = 0, makerOrders = 0, makerMissed = 0, breakevenArmed = 0;
				for (const window of windows) {
					const replay = await replayQuantRules(window.data, config, QUANT_RULE_PROFILES.standard, { begin: window.begin, end: window.end }, costFactor, exitRisk, undefined, variant);
					trades.push(...replay.trades); blockedEntries += replay.metrics.blockedEntries;
					makerOrders += replay.metrics.makerOrders; makerMissed += replay.metrics.makerMissed; breakevenArmed += replay.metrics.breakevenArmed;
					folds.push({ from: window.data.candles[window.begin].timestamp, through: window.data.candles.at(-1)!.timestamp + window.data.duration,
						...summarizeStrategyTrades(replay.trades) });
				}
				byCost[costFactor] = { folds, trades, blockedEntries, makerOrders, makerMissed, breakevenArmed };
			}
			const base = byCost[1], stress = byCost[STRATEGY_BACKTEST_POLICY.stressCostFactor];
			const training = base.trades.filter(t => t.entryTime < holdoutFrom), holdout = base.trades.filter(t => t.entryTime >= holdoutFrom);
			const holdoutSummary = summarizeStrategyTrades(holdout), holdoutStressSummary = summarizeStrategyTrades(stress.trades.filter(t => t.entryTime >= holdoutFrom));
			const verdict = holdoutSummary.trades < STRATEGY_BACKTEST_POLICY.minimumHoldoutTrades ? "insufficient_samples"
				: holdoutSummary.expectancyBps > 0 && holdoutStressSummary.netPnlUsdt > 0 ? "qualified" : "negative_expectancy";
			variants[name] = { variant, verdict, blockedEntries: base.blockedEntries, makerOrders: base.makerOrders, makerMissed: base.makerMissed, breakevenArmed: base.breakevenArmed,
				all: summarizeStrategyTrades(base.trades), training: summarizeStrategyTrades(training), holdout: holdoutSummary,
				holdoutStress: holdoutStressSummary, atrBuckets: bucketStrategyTrades(base.trades, timeframe),
				holdoutAtrBuckets: bucketStrategyTrades(holdout, timeframe), folds: base.folds };
		}
		results.push({ strategy, variants: variants as Record<string, StrategyVariantResult>, pattern: await strategyPatternStudy(windows, config, strategy) });
	}
	return { protocol: STRATEGY_BACKTEST_POLICY.protocol, policy: STRATEGY_BACKTEST_POLICY, symbol: options.symbol, timeframe,
		data: { bars: run.length, inputBars: candles.length, from: run[0]?.timestamp ?? null, through: run.length ? run.at(-1)!.timestamp + quantTimeframeMs(timeframe) : null,
			windows: windows.length, holdoutFrom },
		results,
		limitations: ["固定规则未在数据上拟合，训练/留出仅用于后续校准时防止数据窥探", "单币单策略、无组合竞争与冷却", "OHLC 同根止损优先，MFE 不计退出根内未知路径",
			"未包含资金费与合约数量约束", "taker 成交价为下一根开盘加价差/滑点代理；maker 仅在后续 K 线严格穿越限价时成交，未模拟排队与部分成交",
			"除 baseline 外的变体仅为离线研究，不改变实盘下单或退出", "结果不授权实盘或自动启用策略"] };
}

export type StrategyVariantResult = { variant: ResearchReplayVariant; verdict: "insufficient_samples" | "qualified" | "negative_expectancy";
	blockedEntries: number; makerOrders: number; makerMissed: number; breakevenArmed: number;
	all: ReturnType<typeof summarizeStrategyTrades>; training: ReturnType<typeof summarizeStrategyTrades>; holdout: ReturnType<typeof summarizeStrategyTrades>;
	holdoutStress: ReturnType<typeof summarizeStrategyTrades>; atrBuckets: ReturnType<typeof bucketStrategyTrades>;
	holdoutAtrBuckets: ReturnType<typeof bucketStrategyTrades>; folds: unknown[] };
