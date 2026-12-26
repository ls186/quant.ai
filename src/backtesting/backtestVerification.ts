/**
 * 回测严谨度验证工具集（借鉴 TalyxTerminal strategy_validation 思想）：
 * 1. 截断一致性前视偏差检验（Lookahead Truncation Check）：在样本 60% 处截断未来数据重跑，
 *    逐笔核对截断点之前的权益曲线与成交记录，捕获任何隐蔽未来函数/前视泄漏。
 * 2. 成本敏感度压力测试矩阵（1.0x / 1.5x / 2.0x 手续费与滑点缩放）。
 * 3. PSR（Probabilistic Sharpe Ratio）与 DSR（Deflated Sharpe Ratio）统计显著性评估。
 */
import type { FundingRatePoint } from "../services/fundingCrowdingFilter";
import {
	type OhlcvBar,
	type QuantLab4hEvalCache,
	type QuantLabBacktestConfig,
	type QuantLabBacktestResult,
	runMidTerm4hSimulation,
	runMidTerm4hSimulationAsync,
	runRange15mSimulation,
	runRange15mSimulationAsync,
	validateQuantLabConfig,
} from "./quantLabBacktester";
import {
	type UsEquityBacktestInput,
	type UsEquityBacktestResult,
	runUsEquityBacktest,
} from "../services/usEquityBacktestService";

export interface LookaheadMismatch {
	kind: "equity" | "trades";
	detail: string;
	firstTimestamp?: number;
	fullValue?: unknown;
	truncatedValue?: unknown;
	maxAbsDiff?: number;
}

export interface LookaheadCheckResult {
	status: "clean" | "mismatch" | "inconclusive";
	engine: "quant_lab_4h" | "quant_lab_15m" | "us_equity";
	cutFraction: number;
	cutTime: number;
	fullTradesBeforeCut: number;
	truncatedTradesBeforeCut: number;
	maxEquityDiff: number;
	mismatches: LookaheadMismatch[];
	checkedAt: number;
}

export interface SharpeSignificanceMetrics {
	sampleCount: number;
	meanReturn: number;
	stdReturn: number;
	sharpePerTrade: number;
	skewness: number;
	kurtosis: number;
	psr: number;
	dsr: number;
	effectiveTrials: number;
}

export interface CostSensitivityPoint {
	costMultiplier: number;
	trades: number;
	winRatePct: number;
	netPnlUsdt: number;
	returnPct: number;
	profitFactor: number;
	maxDrawdownPct: number;
	psr: number;
}

export interface CostSensitivityReport {
	baselineReturnPct: number;
	points: CostSensitivityPoint[];
	survivesStress15x: boolean;
	survivesStress20x: boolean;
	degradationPct20x: number | null;
}

function normalCdf(x: number): number {
	// Abramowitz & Stegun 7.1.26 approximation (error < 1.5e-7)
	const sign = x < 0 ? -1 : 1;
	const absX = Math.abs(x) / Math.SQRT2;
	const t = 1 / (1 + 0.3275911 * absX);
	const poly =
		(((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t);
	const erf = 1 - poly * Math.exp(-absX * absX);
	return 0.5 * (1 + sign * erf);
}

/**
 * 计算 Bailey & López de Prado 概率夏普比率 (PSR) 与多试验消偏夏普比率 (DSR)。
 */
export function computeProbabilisticSharpeRatio(
	returns: number[],
	options: { benchmarkSharpe?: number; effectiveTrials?: number } = {},
): SharpeSignificanceMetrics {
	const clean = returns.filter((r) => Number.isFinite(r));
	const n = clean.length;
	const effectiveTrials = Math.max(1, Math.floor(options.effectiveTrials ?? 1));
	const benchmark = options.benchmarkSharpe ?? 0;

	if (n < 3) {
		return {
			sampleCount: n,
			meanReturn: n > 0 ? clean.reduce((a, b) => a + b, 0) / n : 0,
			stdReturn: 0,
			sharpePerTrade: 0,
			skewness: 0,
			kurtosis: 3,
			psr: 0.5,
			dsr: 0.5,
			effectiveTrials,
		};
	}

	const mean = clean.reduce((a, b) => a + b, 0) / n;
	let m2 = 0;
	let m3 = 0;
	let m4 = 0;
	for (const r of clean) {
		const d = r - mean;
		const d2 = d * d;
		m2 += d2;
		m3 += d2 * d;
		m4 += d2 * d2;
	}
	const variance = m2 / (n - 1);
	const std = Math.sqrt(Math.max(0, variance));
	if (!(std > 1e-12)) {
		const psr = mean > benchmark ? 1 : mean < benchmark ? 0 : 0.5;
		return {
			sampleCount: n,
			meanReturn: Number(mean.toFixed(6)),
			stdReturn: 0,
			sharpePerTrade: 0,
			skewness: 0,
			kurtosis: 3,
			psr,
			dsr: psr,
			effectiveTrials,
		};
	}

	const sr = mean / std;
	const popStd = Math.sqrt(m2 / n);
	const skewness = popStd > 1e-12 ? (m3 / n) / (popStd ** 3) : 0;
	const kurtosis = popStd > 1e-12 ? (m4 / n) / (popStd ** 4) : 3;
	const denomSq = Math.max(1e-9, 1 - skewness * sr + ((kurtosis - 1) / 4) * sr * sr);
	const zPsr = ((sr - benchmark) * Math.sqrt(n - 1)) / Math.sqrt(denomSq);
	const psr = normalCdf(zPsr);

	// 多参数试验期望最大噪声夏普阈值（Euler-Mascheroni 近似）
	let srStar = benchmark;
	if (effectiveTrials > 1) {
		const eulerGamma = 0.5772156649;
		const z1 = Math.sqrt(2 * Math.log(effectiveTrials));
		const z2 = Math.sqrt(2 * Math.log(Math.max(2, effectiveTrials / Math.E)));
		const expectedMaxNoiseSr = ((1 - eulerGamma) * z1 + eulerGamma * z2) / Math.sqrt(n - 1);
		srStar = Math.max(benchmark, expectedMaxNoiseSr);
	}
	const zDsr = ((sr - srStar) * Math.sqrt(n - 1)) / Math.sqrt(denomSq);
	const dsr = normalCdf(zDsr);

	return {
		sampleCount: n,
		meanReturn: Number(mean.toFixed(6)),
		stdReturn: Number(std.toFixed(6)),
		sharpePerTrade: Number(sr.toFixed(4)),
		skewness: Number(skewness.toFixed(4)),
		kurtosis: Number(kurtosis.toFixed(4)),
		psr: Number(psr.toFixed(4)),
		dsr: Number(dsr.toFixed(4)),
		effectiveTrials,
	};
}

function runQuantLabSim(
	config: QuantLabBacktestConfig,
	barsBySymbol: Map<string, OhlcvBar[]>,
	windowStartMs: number,
	windowEndMs: number,
	fundingBySymbol: Map<string, FundingRatePoint[]>,
	evalCache?: QuantLab4hEvalCache,
): QuantLabBacktestResult {
	const meta = { cachedSymbols: barsBySymbol.size, fetchedSymbols: 0, startedAt: Date.now() };
	const is4h = config.strategy === "midterm_4h_ema20_gtx" || config.strategy === "midterm_4h_dual_trend";
	return is4h
		? runMidTerm4hSimulation(config, barsBySymbol, windowStartMs, windowEndMs, meta, fundingBySymbol, undefined, evalCache)
		: runRange15mSimulation(config, barsBySymbol, windowStartMs, windowEndMs, meta);
}

async function runQuantLabSimAsync(
	config: QuantLabBacktestConfig,
	barsBySymbol: Map<string, OhlcvBar[]>,
	windowStartMs: number,
	windowEndMs: number,
	fundingBySymbol: Map<string, FundingRatePoint[]>,
	evalCache?: QuantLab4hEvalCache,
): Promise<QuantLabBacktestResult> {
	const meta = { cachedSymbols: barsBySymbol.size, fetchedSymbols: 0, startedAt: Date.now() };
	const is4h = config.strategy === "midterm_4h_ema20_gtx" || config.strategy === "midterm_4h_dual_trend";
	return is4h
		? runMidTerm4hSimulationAsync(config, barsBySymbol, windowStartMs, windowEndMs, meta, fundingBySymbol, undefined, {
				evalCache,
			})
		: runRange15mSimulationAsync(config, barsBySymbol, windowStartMs, windowEndMs, meta);
}

function compareQuantLabLookahead(
	fullRes: QuantLabBacktestResult,
	truncRes: QuantLabBacktestResult,
	meta: { engine: "quant_lab_4h" | "quant_lab_15m"; cutFraction: number; cutTime: number; tol: number; checkedAt: number },
): LookaheadCheckResult {
	const { engine, cutFraction, cutTime, tol, checkedAt } = meta;
	// A prefix settles open positions artificially. Only natural exits can match the longer run.
	const fullTrades = (fullRes.calendarTrades ?? fullRes.recentTrades)
		.filter((tr) => tr.exitReason !== "end_of_test" && tr.exitTime <= cutTime)
		.sort((a, b) => a.entryTime - b.entryTime || a.exitTime - b.exitTime || a.symbol.localeCompare(b.symbol));
	const truncTrades = (truncRes.calendarTrades ?? truncRes.recentTrades)
		.filter((tr) => tr.exitReason !== "end_of_test" && tr.exitTime <= cutTime)
		.sort((a, b) => a.entryTime - b.entryTime || a.exitTime - b.exitTime || a.symbol.localeCompare(b.symbol));

	const mismatches: LookaheadMismatch[] = [];
	if (fullTrades.length !== truncTrades.length) {
		mismatches.push({
			kind: "trades",
			detail: `截断点前成交数不一致: full=${fullTrades.length}, truncated=${truncTrades.length}`,
			fullValue: fullTrades.length,
			truncatedValue: truncTrades.length,
		});
	} else {
		for (let i = 0; i < fullTrades.length; i++) {
			const a = fullTrades[i];
			const b = truncTrades[i];
			const priceDiff = Math.max(Math.abs(a.entryPrice - b.entryPrice), Math.abs(a.exitPrice - b.exitPrice));
			const pnlDiff = Math.abs(a.pnlUsdt - b.pnlUsdt);
			if (
				a.symbol !== b.symbol ||
				a.side !== b.side ||
				a.entryTime !== b.entryTime ||
				a.exitTime !== b.exitTime ||
				a.exitReason !== b.exitReason ||
				priceDiff > tol ||
				pnlDiff > tol
			) {
				mismatches.push({
					kind: "trades",
					detail: `第 ${i + 1} 笔交易在截断重跑后出现偏移 (${a.symbol} ${a.side})`,
					firstTimestamp: a.entryTime,
					fullValue: a,
					truncatedValue: b,
					maxAbsDiff: Math.max(priceDiff, pnlDiff),
				});
				break;
			}
		}
	}

	// 比对截断点之前的重合权益曲线节点
	const truncEqMap = new Map<number, number>();
	for (const pt of truncRes.equityCurve) {
		if (pt.t < cutTime) truncEqMap.set(pt.t, pt.equity);
	}
	let maxEquityDiff = 0;
	let firstEqDiffTs: number | undefined;
	let firstEqFull: number | undefined;
	let firstEqTrunc: number | undefined;
	for (const pt of fullRes.equityCurve) {
		if (pt.t > cutTime) continue;
		const truncVal = truncEqMap.get(pt.t);
		if (truncVal === undefined) continue;
		const diff = Math.abs(pt.equity - truncVal);
		if (diff > maxEquityDiff) maxEquityDiff = diff;
		if (diff > tol && firstEqDiffTs === undefined) {
			firstEqDiffTs = pt.t;
			firstEqFull = pt.equity;
			firstEqTrunc = truncVal;
		}
	}
	if (firstEqDiffTs !== undefined) {
		mismatches.push({
			kind: "equity",
			detail: `截断点前权益曲线出现前视偏移 (maxAbsDiff=${maxEquityDiff.toFixed(6)})`,
			firstTimestamp: firstEqDiffTs,
			fullValue: firstEqFull,
			truncatedValue: firstEqTrunc,
			maxAbsDiff: maxEquityDiff,
		});
	}

	return {
		status: mismatches.length === 0 ? "clean" : "mismatch",
		engine,
		cutFraction,
		cutTime,
		fullTradesBeforeCut: fullTrades.length,
		truncatedTradesBeforeCut: truncTrades.length,
		maxEquityDiff: Number(maxEquityDiff.toFixed(6)),
		mismatches,
		checkedAt,
	};
}

function toCostSensitivityPoint(mult: number, res: QuantLabBacktestResult): CostSensitivityPoint {
	const tradeReturns = (res.calendarTrades ?? res.recentTrades).map((t) => t.pnlPct / 100);
	const sig = computeProbabilisticSharpeRatio(tradeReturns);
	return {
		costMultiplier: mult,
		trades: res.summary.trades,
		winRatePct: res.summary.winRatePct,
		netPnlUsdt: res.summary.netPnlUsdt,
		returnPct: res.summary.returnPct,
		profitFactor: res.summary.profitFactor,
		maxDrawdownPct: res.summary.maxDrawdownPct,
		psr: sig.psr,
	};
}

function buildCostSensitivityReport(points: CostSensitivityPoint[]): CostSensitivityReport {
	const base = points.find((p) => Math.abs(p.costMultiplier - 1.0) < 1e-6) ?? points[0];
	const p15 = points.find((p) => Math.abs(p.costMultiplier - 1.5) < 1e-6);
	const p20 = points.find((p) => Math.abs(p.costMultiplier - 2.0) < 1e-6);
	const degradationPct20x =
		base && p20 && Math.abs(base.returnPct) > 1e-6
			? Number((((base.returnPct - p20.returnPct) / Math.abs(base.returnPct)) * 100).toFixed(2))
			: null;

	return {
		baselineReturnPct: base?.returnPct ?? 0,
		points,
		survivesStress15x: Boolean(p15 && p15.netPnlUsdt > 0 && p15.profitFactor >= 1.0),
		survivesStress20x: Boolean(p20 && p20.netPnlUsdt > 0 && p20.profitFactor >= 1.0),
		degradationPct20x,
	};
}

/**
 * Quant Lab 加密回测截断一致性前视偏差检验（4H 双引擎/单引擎 & 15m 震荡回归）。
 */
export function runQuantLabLookaheadCheck(input: {
	config: Partial<QuantLabBacktestConfig>;
	barsBySymbol: Map<string, OhlcvBar[]>;
	fundingBySymbol?: Map<string, FundingRatePoint[]>;
	windowStartMs: number;
	windowEndMs: number;
	cutFraction?: number;
	tolerance?: number;
}): LookaheadCheckResult {
	const checkedAt = Date.now();
	const cfg = validateQuantLabConfig(input.config);
	const is4h = cfg.strategy === "midterm_4h_ema20_gtx" || cfg.strategy === "midterm_4h_dual_trend";
	const engine = is4h ? "quant_lab_4h" : "quant_lab_15m";
	const stepMs = is4h ? 3_600_000 : 900_000;
	const cutFraction = Math.min(0.85, Math.max(0.25, input.cutFraction ?? 0.6));
	const tol = input.tolerance ?? 1e-4;
	const span = input.windowEndMs - input.windowStartMs;

	if (span < stepMs * 10) {
		return {
			status: "inconclusive",
			engine,
			cutFraction,
			cutTime: input.windowStartMs,
			fullTradesBeforeCut: 0,
			truncatedTradesBeforeCut: 0,
			maxEquityDiff: 0,
			mismatches: [],
			checkedAt,
		};
	}

	const cutTime =
		input.windowStartMs + Math.floor((span * cutFraction) / stepMs) * stepMs;
	const fundingFull = input.fundingBySymbol ?? new Map<string, FundingRatePoint[]>();

	const fullRes = runQuantLabSim(cfg, input.barsBySymbol, input.windowStartMs, input.windowEndMs, fundingFull);

	// 截断至已收线行情，资金费率事件不含下一根开盘时刻
	const truncBars = new Map<string, OhlcvBar[]>();
	for (const [sym, bars] of input.barsBySymbol.entries()) {
		truncBars.set(sym, bars.filter((b) => b.t + stepMs <= cutTime));
	}
	const truncFunding = new Map<string, FundingRatePoint[]>();
	for (const [sym, rows] of fundingFull.entries()) {
		truncFunding.set(sym, rows.filter((r) => r.t < cutTime));
	}

	const truncRes = runQuantLabSim(cfg, truncBars, input.windowStartMs, cutTime, truncFunding);
	return compareQuantLabLookahead(fullRes, truncRes, { engine, cutFraction, cutTime, tol, checkedAt });
}

/**
 * Quant Lab 加密回测成本敏感度压力测试矩阵（默认 1.0x / 1.5x / 2.0x）。
 */
export function runQuantLabCostSensitivity(input: {
	config: Partial<QuantLabBacktestConfig>;
	barsBySymbol: Map<string, OhlcvBar[]>;
	fundingBySymbol?: Map<string, FundingRatePoint[]>;
	windowStartMs: number;
	windowEndMs: number;
	multipliers?: number[];
	baseline1xResult?: QuantLabBacktestResult;
	evalCache?: QuantLab4hEvalCache;
}): CostSensitivityReport {
	const multipliers = (input.multipliers?.length ? input.multipliers : [1.0, 1.5, 2.0]).map((m) =>
		Number(Math.max(0.5, Math.min(5.0, m)).toFixed(2)),
	);
	const funding = input.fundingBySymbol ?? new Map<string, FundingRatePoint[]>();
	const sharedCache: QuantLab4hEvalCache = input.evalCache ?? new Map();
	const points: CostSensitivityPoint[] = [];

	for (const mult of multipliers) {
		const res =
			Math.abs(mult - 1.0) < 1e-6 && input.baseline1xResult
				? input.baseline1xResult
				: runQuantLabSim(
						validateQuantLabConfig({ ...input.config, costMultiplier: mult }),
						input.barsBySymbol,
						input.windowStartMs,
						input.windowEndMs,
						funding,
						sharedCache,
					);
		points.push(toCostSensitivityPoint(mult, res));
	}

	return buildCostSensitivityReport(points);
}

/**
 * 异步非阻塞（周期让出事件循环）组合严谨度验证：
 * 1. 全量 1.0x 基线仿真（同时缓存同一窗口内的 4H 纯信号评估结果，供 1.5x/2.0x 成本压测复用，零语义差异）；
 * 2. 60% 截断重跑（不使用缓存，保证防前视验证 100% 独立）；
 * 3. 成本敏感度压测（1.0x 直接复用全量基线，消除重复全量重跑，总耗时降低约 5x–9x 且不阻塞 Node 事件循环）。
 */
export async function runQuantLabVerificationAsync(input: {
	config: Partial<QuantLabBacktestConfig>;
	barsBySymbol: Map<string, OhlcvBar[]>;
	fundingBySymbol?: Map<string, FundingRatePoint[]>;
	windowStartMs: number;
	windowEndMs: number;
	cutFraction?: number;
	tolerance?: number;
	multipliers?: number[];
	onProgress?: (stage: string, progressPct: number) => void;
}): Promise<{
	lookahead: LookaheadCheckResult;
	costSensitivity: CostSensitivityReport;
	checkedAt: string;
}> {
	const checkedAtMs = Date.now();
	const cfgBase = validateQuantLabConfig({ ...input.config, costMultiplier: 1.0 });
	const is4h = cfgBase.strategy === "midterm_4h_ema20_gtx" || cfgBase.strategy === "midterm_4h_dual_trend";
	const engine = is4h ? "quant_lab_4h" : "quant_lab_15m";
	const stepMs = is4h ? 3_600_000 : 900_000;
	const cutFraction = Math.min(0.85, Math.max(0.25, input.cutFraction ?? 0.6));
	const tol = input.tolerance ?? 1e-4;
	const span = input.windowEndMs - input.windowStartMs;
	const fundingFull = input.fundingBySymbol ?? new Map<string, FundingRatePoint[]>();
	const multipliers = (input.multipliers?.length ? input.multipliers : [1.0, 1.5, 2.0]).map((m) =>
		Number(Math.max(0.5, Math.min(5.0, m)).toFixed(2)),
	);

	// 仅在同一窗口的成本缩放压测间共享纯行情信号评估缓存，截断前视检验严格独立不使用该缓存
	const evalCache: QuantLab4hEvalCache = new Map();

	input.onProgress?.("阶段 1/3：运行 1.0x 全量基线仿真…", 18);
	const fullRes = await runQuantLabSimAsync(
		cfgBase,
		input.barsBySymbol,
		input.windowStartMs,
		input.windowEndMs,
		fundingFull,
		is4h ? evalCache : undefined,
	);

	let lookahead: LookaheadCheckResult;
	if (span < stepMs * 10) {
		lookahead = {
			status: "inconclusive",
			engine,
			cutFraction,
			cutTime: input.windowStartMs,
			fullTradesBeforeCut: 0,
			truncatedTradesBeforeCut: 0,
			maxEquityDiff: 0,
			mismatches: [],
			checkedAt: checkedAtMs,
		};
	} else {
		const cutTime = input.windowStartMs + Math.floor((span * cutFraction) / stepMs) * stepMs;
		input.onProgress?.(`阶段 2/3：截断 ${Math.round(cutFraction * 100)}% 未来数据独立重跑防前视核对…`, 52);
		const truncBars = new Map<string, OhlcvBar[]>();
		for (const [sym, bars] of input.barsBySymbol.entries()) {
			truncBars.set(sym, bars.filter((b) => b.t + stepMs <= cutTime));
		}
		const truncFunding = new Map<string, FundingRatePoint[]>();
		for (const [sym, rows] of fundingFull.entries()) {
			truncFunding.set(sym, rows.filter((r) => r.t < cutTime));
		}
		const truncRes = await runQuantLabSimAsync(cfgBase, truncBars, input.windowStartMs, cutTime, truncFunding);
		lookahead = compareQuantLabLookahead(fullRes, truncRes, {
			engine,
			cutFraction,
			cutTime,
			tol,
			checkedAt: checkedAtMs,
		});
	}

	const points: CostSensitivityPoint[] = [];
	const stressMults = multipliers.filter((m) => Math.abs(m - 1.0) >= 1e-6);
	let stressDone = 0;
	for (const mult of multipliers) {
		if (Math.abs(mult - 1.0) < 1e-6) {
			points.push(toCostSensitivityPoint(mult, fullRes));
			continue;
		}
		const pct = 72 + Math.round((stressDone / Math.max(1, stressMults.length)) * 22);
		input.onProgress?.(`阶段 3/3：执行 ${mult.toFixed(1)}x 手续费/滑点成本压测…`, pct);
		const stressCfg = validateQuantLabConfig({ ...input.config, costMultiplier: mult });
		const stressRes = await runQuantLabSimAsync(
			stressCfg,
			input.barsBySymbol,
			input.windowStartMs,
			input.windowEndMs,
			fundingFull,
			is4h ? evalCache : undefined,
		);
		points.push(toCostSensitivityPoint(mult, stressRes));
		stressDone++;
	}

	const costSensitivity = buildCostSensitivityReport(points);
	input.onProgress?.("严谨度验证完成", 100);
	return {
		lookahead,
		costSensitivity,
		checkedAt: new Date().toISOString(),
	};
}

/**
 * 美股永续回测截断一致性前视偏差检验。
 */
export async function runUsEquityLookaheadCheck(input: {
	backtestInput: Omit<UsEquityBacktestInput, "disableCache" | "enableCache">;
	cutFraction?: number;
	tolerance?: number;
}): Promise<LookaheadCheckResult> {
	const checkedAt = Date.now();
	const cutFraction = Math.min(0.85, Math.max(0.25, input.cutFraction ?? 0.6));
	const tol = input.tolerance ?? 1e-3;
	const baseClient = input.backtestInput.client;
	if (!baseClient) {
		return {
			status: "inconclusive",
			engine: "us_equity",
			cutFraction,
			cutTime: 0,
			fullTradesBeforeCut: 0,
			truncatedTradesBeforeCut: 0,
			maxEquityDiff: 0,
			mismatches: [],
			checkedAt,
		};
	}

	const fullRes = await runUsEquityBacktest({
		...input.backtestInput,
		disableCache: true,
		enableCache: false,
	});
	const startMs = Date.parse(fullRes.dataWindow.startAt);
	const endMs = Date.parse(fullRes.dataWindow.endAt);
	if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs - startMs < 24 * 3_600_000) {
		return {
			status: "inconclusive",
			engine: "us_equity",
			cutFraction,
			cutTime: startMs || 0,
			fullTradesBeforeCut: 0,
			truncatedTradesBeforeCut: 0,
			maxEquityDiff: 0,
			mismatches: [],
			checkedAt,
		};
	}

	const cutTime = Math.floor((startMs + (endMs - startMs) * cutFraction) / 3_600_000) * 3_600_000;
	const truncClient = {
		getFuturesCandles: async (
			symbol: string,
			interval: string,
			limit?: number,
			retries?: number,
			range?: { startTime?: number; endTime?: number },
		) => {
			const effectiveRange =
				range && (range.startTime !== undefined || range.endTime !== undefined)
					? {
							...range,
							endTime: range.endTime !== undefined ? Math.min(range.endTime, cutTime) : cutTime,
						}
					: { endTime: cutTime };
			const bars = await baseClient.getFuturesCandles(symbol, interval, limit, retries, effectiveRange);
			return bars.filter((b: any) => {
				const rawT = Number(b.t ?? b.timestamp ?? b.openTime ?? 0);
				const ms = rawT > 0 && rawT < 1e12 ? rawT * 1000 : rawT;
				return ms <= cutTime;
			});
		},
	};
	const truncRes = await runUsEquityBacktest({
		...input.backtestInput,
		client: truncClient,
		disableCache: true,
		enableCache: false,
	});

	// 排除截断尾部的强制 end_of_test 平仓，使用全量成交（不受展示 100 笔截断污染）严格比对所有自然平仓且 exitTime <= cutTime 的成交
	const normalizeTrades = (res: UsEquityBacktestResult) =>
		(res.allTrades ?? res.trades)
			.filter((t) => t.exitReason !== "end_of_test" && Date.parse(t.exitTime) <= cutTime)
			.sort(
				(a, b) =>
					Date.parse(a.entryTime) - Date.parse(b.entryTime) ||
					Date.parse(a.exitTime) - Date.parse(b.exitTime) ||
					a.symbol.localeCompare(b.symbol),
			);

	const fullTrades = normalizeTrades(fullRes);
	const truncTrades = normalizeTrades(truncRes);
	const mismatches: LookaheadMismatch[] = [];

	if (fullTrades.length !== truncTrades.length) {
		mismatches.push({
			kind: "trades",
			detail: `美股回测截断点前自然平仓笔数不一致: full=${fullTrades.length}, truncated=${truncTrades.length}`,
			fullValue: fullTrades.length,
			truncatedValue: truncTrades.length,
		});
	} else {
		for (let i = 0; i < fullTrades.length; i++) {
			const a = fullTrades[i];
			const b = truncTrades[i];
			const diff = Math.max(
				Math.abs(a.entryPrice - b.entryPrice),
				Math.abs(a.exitPrice - b.exitPrice),
				Math.abs(a.netPnlUsdt - b.netPnlUsdt),
			);
			if (
				a.symbol !== b.symbol ||
				a.strategy !== b.strategy ||
				a.side !== b.side ||
				a.entryTime !== b.entryTime ||
				a.exitTime !== b.exitTime ||
				a.exitReason !== b.exitReason ||
				diff > tol
			) {
				mismatches.push({
					kind: "trades",
					detail: `第 ${i + 1} 笔美股成交截断重跑偏移 (${a.symbol} ${a.strategy})`,
					firstTimestamp: Date.parse(a.entryTime),
					fullValue: a,
					truncatedValue: b,
					maxAbsDiff: diff,
				});
				break;
			}
		}
	}

	return {
		status: mismatches.length === 0 ? "clean" : "mismatch",
		engine: "us_equity",
		cutFraction,
		cutTime,
		fullTradesBeforeCut: fullTrades.length,
		truncatedTradesBeforeCut: truncTrades.length,
		maxEquityDiff: 0,
		mismatches,
		checkedAt,
	};
}

/**
 * 美股永续回测成本敏感度压力测试矩阵（手续费、滑点、资金费同步缩放）。
 */
export async function runUsEquityCostSensitivity(input: {
	backtestInput: UsEquityBacktestInput;
	multipliers?: number[];
}): Promise<CostSensitivityReport> {
	const multipliers = (input.multipliers?.length ? input.multipliers : [1.0, 1.5, 2.0]).map((m) =>
		Number(Math.max(0.5, Math.min(5.0, m)).toFixed(2)),
	);
	const baseFee = input.backtestInput.feeBpsPerSide ?? 4;
	const baseSlip = input.backtestInput.slippageBpsPerSide ?? 2;
	const baseFunding = input.backtestInput.fundingBpsPer8h ?? 1.0;
	const points: CostSensitivityPoint[] = [];

	for (const mult of multipliers) {
		const res = await runUsEquityBacktest({
			...input.backtestInput,
			feeBpsPerSide: Number((baseFee * mult).toFixed(2)),
			slippageBpsPerSide: Number((baseSlip * mult).toFixed(2)),
			fundingBpsPer8h: Number((baseFunding * mult).toFixed(2)),
			disableCache: true,
			enableCache: false,
		});
		const tradeReturns = (res.allTrades ?? res.trades).map((t) =>
			t.marginUsdt > 0 ? t.netPnlUsdt / t.marginUsdt : 0,
		);
		const sig = computeProbabilisticSharpeRatio(tradeReturns);
		points.push({
			costMultiplier: mult,
			trades: res.summary.totalTrades,
			winRatePct: res.summary.winRatePct,
			netPnlUsdt: res.summary.netPnlUsdt,
			returnPct: res.summary.returnPct,
			profitFactor: res.summary.profitFactor,
			maxDrawdownPct: res.summary.maxDrawdownPct,
			psr: sig.psr,
		});
	}

	const base = points.find((p) => Math.abs(p.costMultiplier - 1.0) < 1e-6) ?? points[0];
	const p15 = points.find((p) => Math.abs(p.costMultiplier - 1.5) < 1e-6);
	const p20 = points.find((p) => Math.abs(p.costMultiplier - 2.0) < 1e-6);
	const degradationPct20x =
		base && p20 && Math.abs(base.returnPct) > 1e-6
			? Number((((base.returnPct - p20.returnPct) / Math.abs(base.returnPct)) * 100).toFixed(2))
			: null;

	return {
		baselineReturnPct: base?.returnPct ?? 0,
		points,
		survivesStress15x: Boolean(p15 && p15.netPnlUsdt > 0 && p15.profitFactor >= 1.0),
		survivesStress20x: Boolean(p20 && p20.netPnlUsdt > 0 && p20.profitFactor >= 1.0),
		degradationPct20x,
	};
}
