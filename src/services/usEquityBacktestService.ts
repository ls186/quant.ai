import {
	type IExchangeClient,
	createExchangeClient,
	createExchangeClientForExecutionMode,
} from "./exchangeClient";
import {
	type UsEquityQuantStrategyId,
	type UsEquityWeekendGuardMode,
	getTokenizedStockContractSettings,
	getUsEquitySector,
	normalizeTokenizedStockContract,
	parseEnabledQuantStrategies,
} from "./tokenizedStockContractConfig";
import {
	classifyTokenizedStockSession,
	getSessionRiskProfile,
	isUsEquityPreWeekendWindow,
} from "./tokenizedStockContractSession";
import {
	type NormalizedEquityCandle,
	evaluateUsEquityQuantSignals,
	filterEquityCandlesBySession,
	normalizeEquityCandles,
} from "./usEquityQuantEngine";

export interface UsEquityBacktestInput {
	symbols?: string[];
	days?: number;
	budgetUsdt?: number;
	riskPercent?: number;
	maxLeverage?: number;
	stopAtrMult?: number;
	takeProfitRMultiple?: number;
	breakevenRMultiple?: number;
	maxHoldingHours?: number;
	enabledStrategies?: UsEquityQuantStrategyId[];
	weekendGuardMode?: UsEquityWeekendGuardMode;
	allowOvernightEntries?: boolean;
	feeBpsPerSide?: number;
	slippageBpsPerSide?: number;
	client?: Pick<IExchangeClient, "getFuturesCandles">;
}

export interface UsEquityBacktestTrade {
	symbol: string;
	sector: string;
	strategy: UsEquityQuantStrategyId;
	side: "long" | "short";
	entryTime: string;
	exitTime: string;
	entryPrice: number;
	exitPrice: number;
	stopLoss: number;
	takeProfit: number;
	marginUsdt: number;
	notionalUsdt: number;
	grossPnlUsdt: number;
	feeUsdt: number;
	netPnlUsdt: number;
	rMultiple: number;
	holdingHours: number;
	exitReason:
		| "stop_loss"
		| "breakeven_stop"
		| "take_profit"
		| "max_holding"
		| "weekend_guard"
		| "end_of_test";
}

export interface UsEquityBacktestGroupMetric {
	key: string;
	label: string;
	trades: number;
	wins: number;
	winRatePct: number;
	netPnlUsdt: number;
	profitFactor: number;
	avgR: number;
}

export interface UsEquityBacktestResult {
	generatedAt: string;
	params: {
		symbols: string[];
		days: number;
		budgetUsdt: number;
		riskPercent: number;
		maxLeverage: number;
		stopAtrMult: number;
		takeProfitRMultiple: number;
		breakevenRMultiple: number;
		maxHoldingHours: number;
		enabledStrategies: UsEquityQuantStrategyId[];
		weekendGuardMode: UsEquityWeekendGuardMode;
		allowOvernightEntries: boolean;
		feeBpsPerSide: number;
		slippageBpsPerSide: number;
	};
	summary: {
		totalTrades: number;
		wins: number;
		losses: number;
		winRatePct: number;
		profitFactor: number;
		netPnlUsdt: number;
		returnPct: number;
		maxDrawdownPct: number;
		totalFeesUsdt: number;
		avgHoldingHours: number;
		expectancyR: number;
		barsEvaluated: number;
	};
	byStrategy: UsEquityBacktestGroupMetric[];
	bySymbol: UsEquityBacktestGroupMetric[];
	equityCurve: Array<{ time: string; equity: number }>;
	trades: UsEquityBacktestTrade[];
	warnings: string[];
}

function clamp(v: number, min: number, max: number): number {
	if (!Number.isFinite(v)) return min;
	return Math.max(min, Math.min(max, v));
}

type BenchmarkTrend = "bullish" | "bearish" | "neutral" | "unknown";

interface BenchmarkTrendPoint {
	t: number;
	trend: BenchmarkTrend;
}

/**
 * 一次性 O(N) 预计算基准 1H EMA20/EMA50 趋势序列，避免回测循环中每根 K 线 O(N) 重算阻塞主线程。
 */
function buildBenchmarkTrendSeries(bars: NormalizedEquityCandle[]): BenchmarkTrendPoint[] {
	if (bars.length < 50) return [];
	const k20 = 2 / 21;
	const k50 = 2 / 51;
	let e20 = bars.slice(0, 20).reduce((s, b) => s + b.c, 0) / 20;
	for (let i = 20; i < 50; i++) e20 = bars[i].c * k20 + e20 * (1 - k20);
	let e50 = bars.slice(0, 50).reduce((s, b) => s + b.c, 0) / 50;

	const out: BenchmarkTrendPoint[] = [];
	const classify = (last: number): BenchmarkTrend => {
		const gap = (e20 - e50) / e50;
		if (gap > 0.002 && last >= e20) return "bullish";
		if (gap < -0.002 && last <= e20) return "bearish";
		return "neutral";
	};
	out.push({ t: bars[49].t, trend: classify(bars[49].c) });
	for (let i = 50; i < bars.length; i++) {
		const c = bars[i].c;
		e20 = c * k20 + e20 * (1 - k20);
		e50 = c * k50 + e50 * (1 - k50);
		out.push({ t: bars[i].t, trend: classify(c) });
	}
	return out;
}

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * 分页拉取完整历史 K 线（突破交易所单次 1000 根上限），并自动去重升序排列。
 * 若底层 mock 客户端忽略 range 参数返回重复段，自动检测 earliest 不再前移后安全停止。
 */
async function fetchPaginatedCandles(
	client: Pick<IExchangeClient, "getFuturesCandles">,
	contract: string,
	interval: "15m" | "1h",
	targetBars: number,
): Promise<NormalizedEquityCandle[]> {
	const pageSize = 1000;
	const maxPages = Math.min(7, Math.max(1, Math.ceil(targetBars / pageSize)));
	const byTime = new Map<number, NormalizedEquityCandle>();
	let endTime: number | undefined;
	let prevEarliest = Number.POSITIVE_INFINITY;

	for (let page = 0; page < maxPages; page++) {
		const need = Math.min(pageSize, Math.max(100, targetBars - byTime.size + 20));
		const raw = await client
			.getFuturesCandles(contract, interval, need, 2, endTime ? { endTime } : undefined)
			.catch(() => []);
		const normalized = normalizeEquityCandles(raw);
		if (!normalized.length) break;
		for (const b of normalized) byTime.set(b.t, b);
		const earliest = normalized[0].t;
		if (!(earliest < prevEarliest)) break;
		prevEarliest = earliest;
		if (byTime.size >= targetBars || normalized.length < Math.min(need, 500)) break;
		endTime = earliest - 1;
		await yieldToEventLoop();
	}

	return [...byTime.values()].sort((a, b) => a.t - b.t);
}

function summarizeGroups(
	trades: UsEquityBacktestTrade[],
	keyFn: (tr: UsEquityBacktestTrade) => { key: string; label: string },
): UsEquityBacktestGroupMetric[] {
	const map = new Map<string, { label: string; rows: UsEquityBacktestTrade[] }>();
	for (const tr of trades) {
		const { key, label } = keyFn(tr);
		const entry = map.get(key) || { label, rows: [] };
		entry.rows.push(tr);
		map.set(key, entry);
	}
	return [...map.entries()]
		.map(([key, { label, rows }]) => {
			const wins = rows.filter((r) => r.netPnlUsdt > 0).length;
			const grossWin = rows.filter((r) => r.netPnlUsdt > 0).reduce((s, r) => s + r.netPnlUsdt, 0);
			const grossLoss = Math.abs(
				rows.filter((r) => r.netPnlUsdt < 0).reduce((s, r) => s + r.netPnlUsdt, 0),
			);
			const netPnl = rows.reduce((s, r) => s + r.netPnlUsdt, 0);
			const avgR = rows.reduce((s, r) => s + r.rMultiple, 0) / Math.max(1, rows.length);
			return {
				key,
				label,
				trades: rows.length,
				wins,
				winRatePct: Number(((wins / Math.max(1, rows.length)) * 100).toFixed(1)),
				netPnlUsdt: Number(netPnl.toFixed(2)),
				profitFactor:
					grossLoss > 0
						? Number((grossWin / grossLoss).toFixed(2))
						: grossWin > 0
							? 99
							: 0,
				avgR: Number(avgR.toFixed(2)),
			};
		})
		.sort((a, b) => b.netPnlUsdt - a.netPnlUsdt);
}

export async function runUsEquityBacktest(
	input: UsEquityBacktestInput = {},
): Promise<UsEquityBacktestResult> {
	const settings = await getTokenizedStockContractSettings();
	const symbolsRaw =
		Array.isArray(input.symbols) && input.symbols.length
			? input.symbols
			: settings.watchlist.map((w) => w.symbol);
	const normalizedSymbols = Array.from(
		new Set(
			symbolsRaw
				.map((s) => normalizeTokenizedStockContract(s).symbol)
				.filter(Boolean),
		),
	).slice(0, 8);
	const symbols = normalizedSymbols.length ? normalizedSymbols : ["NVDAUSDT", "TSLAUSDT", "SPYUSDT", "QQQUSDT"];

	const days = Math.round(clamp(Number(input.days ?? 21), 5, 60));
	const budgetUsdt = clamp(Number(input.budgetUsdt ?? (settings.budgetUsdt || 300)), 50, 1_000_000);
	const riskPercent = clamp(Number(input.riskPercent ?? settings.riskPercent), 0.1, 3.0);
	const maxLeverage = clamp(Number(input.maxLeverage ?? settings.maxLeverage), 1, 5);
	const stopAtrMult = clamp(Number(input.stopAtrMult ?? settings.stopAtrMult), 1.0, 5.0);
	const takeProfitRMultiple = clamp(Number(input.takeProfitRMultiple ?? settings.takeProfitRMultiple), 1.0, 6.0);
	const breakevenRMultiple = clamp(Number(input.breakevenRMultiple ?? settings.breakevenRMultiple), 0, 5.0);
	const maxHoldingHours = Math.round(clamp(Number(input.maxHoldingHours ?? settings.maxHoldingHours), 4, 336));
	const enabledStrategies = parseEnabledQuantStrategies(
		input.enabledStrategies || settings.enabledStrategies,
	);
	const weekendGuardMode = input.weekendGuardMode || settings.weekendGuardMode;
	const allowOvernightEntries =
		input.allowOvernightEntries !== undefined
			? Boolean(input.allowOvernightEntries)
			: settings.allowOvernightEntries;
	const feeBpsPerSide = clamp(Number(input.feeBpsPerSide ?? 4), 0, 30);
	const slippageBpsPerSide = clamp(Number(input.slippageBpsPerSide ?? 2), 0, 30);

	const client =
		input.client ||
		(settings.executionMode === "dry_run"
			? createExchangeClient()
			: createExchangeClientForExecutionMode(settings.executionMode));

	const has15mStrategy =
		enabledStrategies.includes("trend_pullback") ||
		enabledStrategies.includes("volatility_breakout");
	const target1h = Math.max(300, days * 24 + 180);
	const target15m = has15mStrategy ? Math.max(400, days * 96 + 140) : 0;
	const warnings: string[] = [];

	const [spyBars, qqqBars] = await Promise.all([
		fetchPaginatedCandles(client, "SPY_USDT", "1h", target1h),
		fetchPaginatedCandles(client, "QQQ_USDT", "1h", target1h),
	]);
	const spyTrendSeries = buildBenchmarkTrendSeries(spyBars);
	const qqqTrendSeries = buildBenchmarkTrendSeries(qqqBars);

	const trades: UsEquityBacktestTrade[] = [];
	let barsEvaluated = 0;

	for (const sym of symbols) {
		const norm = normalizeTokenizedStockContract(sym);
		const sector = getUsEquitySector(sym);
		const [bars1h, bars15m] = await Promise.all([
			fetchPaginatedCandles(client, norm.contract, "1h", target1h),
			has15mStrategy ? fetchPaginatedCandles(client, norm.contract, "15m", target15m) : Promise.resolve([]),
		]);
		if (bars1h.length < 70) {
			warnings.push(`${sym}: 1h 历史 K 线不足 (${bars1h.length} 根)，已跳过`);
			continue;
		}

		// 预先过滤周末薄流动性 K 线并保留完整因果顺序，避免在步进循环内反复做时区解析
		const weekday1h = filterEquityCandlesBySession(bars1h, "weekday_only", 30);
		const weekday15m = bars15m.length ? filterEquityCandlesBySession(bars15m, "weekday_only", 30) : [];
		const use15mStep = has15mStrategy && bars15m.length >= 80;
		const stepBars = use15mStep ? bars15m : bars1h;
		const stepMs = use15mStep ? 15 * 60_000 : 3_600_000;
		const windowStartMs = stepBars[stepBars.length - 1].t - days * 86_400_000;
		const minWarmupIdx = use15mStep ? Math.min(stepBars.length - 1, 100) : Math.min(stepBars.length - 1, 120);
		let startIdx = minWarmupIdx;
		for (let k = minWarmupIdx; k < stepBars.length; k++) {
			if (stepBars[k].t >= windowStartMs) {
				startIdx = k;
				break;
			}
		}

		let openPos: {
			strategy: UsEquityQuantStrategyId;
			side: "long" | "short";
			entryTime: number;
			entryPrice: number;
			initialStop: number;
			currentStop: number;
			takeProfit: number;
			breakevenMoved: boolean;
			marginUsdt: number;
			notionalUsdt: number;
			quantity: number;
			riskUsd: number;
		} | null = null;

		let ptrW1h = 0;
		let ptrW15m = 0;
		let ptrSpy = 0;
		let ptrQqq = 0;
		let lastEvaluated4hBarTime = 0;

		for (let i = startIdx; i < stepBars.length; i++) {
			if ((i - startIdx) % 24 === 0) await yieldToEventLoop();
			const bar = stepBars[i];
			const barCloseMs = bar.t + stepMs;
			barsEvaluated += 1;

			// 严格因果推进已闭合 K 线指针（仅可见 closeTime <= barCloseMs 的 K 线）
			while (ptrW1h < weekday1h.length && weekday1h[ptrW1h].t + 3_600_000 <= barCloseMs) {
				ptrW1h += 1;
			}
			while (ptrW15m < weekday15m.length && weekday15m[ptrW15m].t + 900_000 <= barCloseMs) {
				ptrW15m += 1;
			}
			while (ptrSpy < spyTrendSeries.length && spyTrendSeries[ptrSpy].t + 3_600_000 <= barCloseMs) {
				ptrSpy += 1;
			}
			while (ptrQqq < qqqTrendSeries.length && qqqTrendSeries[ptrQqq].t + 3_600_000 <= barCloseMs) {
				ptrQqq += 1;
			}

			const session = classifyTokenizedStockSession(new Date(bar.t));
			const sessionRisk = getSessionRiskProfile(session);

			// 1. Manage open position first (conservative intrabar order: stop before TP)
			if (openPos) {
				const dir = openPos.side === "long" ? 1 : -1;
				const stopHit =
					openPos.side === "long" ? bar.l <= openPos.currentStop : bar.h >= openPos.currentStop;
				const tpHit =
					openPos.side === "long" ? bar.h >= openPos.takeProfit : bar.l <= openPos.takeProfit;
				const holdingHours = (bar.t - openPos.entryTime) / 3_600_000;
				const weekendExit =
					weekendGuardMode === "close_before_weekend" && isUsEquityPreWeekendWindow(session);

				let exitPrice: number | null = null;
				let exitReason: UsEquityBacktestTrade["exitReason"] | null = null;
				if (stopHit) {
					exitPrice = openPos.currentStop;
					exitReason = openPos.breakevenMoved ? "breakeven_stop" : "stop_loss";
				} else if (tpHit) {
					exitPrice = openPos.takeProfit;
					exitReason = "take_profit";
				} else if (weekendExit) {
					exitPrice = bar.c;
					exitReason = "weekend_guard";
				} else if (holdingHours >= maxHoldingHours) {
					exitPrice = bar.c;
					exitReason = "max_holding";
				} else if (i === stepBars.length - 1) {
					exitPrice = bar.c;
					exitReason = "end_of_test";
				}

				if (exitPrice !== null && exitReason) {
					const grossPnl = (exitPrice - openPos.entryPrice) * openPos.quantity * dir;
					const feeUsdt = openPos.notionalUsdt * ((feeBpsPerSide * 2 + slippageBpsPerSide * 2) / 10_000);
					const netPnl = grossPnl - feeUsdt;
					const rMult = openPos.riskUsd > 0 ? netPnl / openPos.riskUsd : 0;
					trades.push({
						symbol: sym,
						sector: sector.label,
						strategy: openPos.strategy,
						side: openPos.side,
						entryTime: new Date(openPos.entryTime).toISOString(),
						exitTime: new Date(bar.t).toISOString(),
						entryPrice: Number(openPos.entryPrice.toFixed(4)),
						exitPrice: Number(exitPrice.toFixed(4)),
						stopLoss: Number(openPos.initialStop.toFixed(4)),
						takeProfit: Number(openPos.takeProfit.toFixed(4)),
						marginUsdt: Number(openPos.marginUsdt.toFixed(2)),
						notionalUsdt: Number(openPos.notionalUsdt.toFixed(2)),
						grossPnlUsdt: Number(grossPnl.toFixed(3)),
						feeUsdt: Number(feeUsdt.toFixed(3)),
						netPnlUsdt: Number(netPnl.toFixed(3)),
						rMultiple: Number(rMult.toFixed(2)),
						holdingHours: Number(holdingHours.toFixed(1)),
						exitReason,
					});
					openPos = null;
					continue;
				}

				// Update breakeven stop if favorable peak reached breakevenRMultiple * R
				if (!openPos.breakevenMoved && breakevenRMultiple > 0) {
					const initialRiskDist = Math.abs(openPos.entryPrice - openPos.initialStop);
					const favorable =
						openPos.side === "long" ? bar.h - openPos.entryPrice : openPos.entryPrice - bar.l;
					if (initialRiskDist > 0 && favorable >= initialRiskDist * breakevenRMultiple) {
						const buffer = openPos.entryPrice * 0.0012;
						openPos.currentStop =
							openPos.side === "long" ? openPos.entryPrice + buffer : openPos.entryPrice - buffer;
						openPos.breakevenMoved = true;
					}
				}
				continue;
			}

			// 2. Entry gate checks (strictly aligned with live trading service)
			if (!sessionRisk.allowNewEntries) continue;
			if (session.session === "overnight" && !allowOvernightEntries) continue;
			if (weekendGuardMode !== "allow" && isUsEquityPreWeekendWindow(session)) continue;
			if (ptrW1h < 52) continue;

			const latestClosed1hTime = weekday1h[ptrW1h - 1].t;
			const isNew1hClose = latestClosed1hTime > lastEvaluated4hBarTime;
			const strategiesForBar = use15mStep
				? enabledStrategies.filter((st) => st !== "midterm_4h_trend" || isNew1hClose)
				: enabledStrategies;
			if (!strategiesForBar.length) continue;
			if (isNew1hClose && strategiesForBar.includes("midterm_4h_trend")) {
				lastEvaluated4hBarTime = latestClosed1hTime;
			}

			const slice1h = weekday1h.slice(Math.max(0, ptrW1h - 180), ptrW1h);
			const slice15m = weekday15m.slice(Math.max(0, ptrW15m - 120), ptrW15m);
			const spyTrend: BenchmarkTrend = ptrSpy > 0 ? spyTrendSeries[ptrSpy - 1].trend : "unknown";
			const qqqTrend: BenchmarkTrend = ptrQqq > 0 ? qqqTrendSeries[ptrQqq - 1].trend : "unknown";

			const quantEval = evaluateUsEquityQuantSignals({
				symbol: sym,
				candles15m: slice15m,
				candles1h: slice1h,
				enabledStrategies: strategiesForBar,
				stopAtrMult,
				takeProfitRMultiple,
				tickSize: 0.01,
				nowMs: barCloseMs,
				session,
				benchmarkTrend: { spy: spyTrend, qqq: qqqTrend },
				spreadBps: 2,
				feeBpsPerSide,
				slippageBpsPerSide,
				preFiltered: true,
			});

			const sig = quantEval.bestSignal;
			if (!sig) continue;

			const stopPct = Math.abs(sig.entry - sig.stopLoss) / sig.entry;
			if (!(stopPct > 0.002)) continue;
			const targetRiskUsd = budgetUsdt * (riskPercent / 100) * sessionRisk.sizeMultiplier;
			const maxSymbolNotional = budgetUsdt * settings.maxSymbolMarginPct * sessionRisk.sizeMultiplier * maxLeverage;
			const notionalUsdt = Math.min(targetRiskUsd / stopPct, maxSymbolNotional);
			if (notionalUsdt < 5) continue;
			const quantity = notionalUsdt / sig.entry;
			const marginUsdt = notionalUsdt / maxLeverage;
			const actualRiskUsd = notionalUsdt * stopPct;

			openPos = {
				strategy: sig.strategy,
				side: sig.side,
				entryTime: bar.t,
				entryPrice: sig.entry,
				initialStop: sig.stopLoss,
				currentStop: sig.stopLoss,
				takeProfit: sig.takeProfit,
				breakevenMoved: false,
				marginUsdt,
				notionalUsdt,
				quantity,
				riskUsd: actualRiskUsd,
			};
		}
	}

	trades.sort((a, b) => Date.parse(a.exitTime) - Date.parse(b.exitTime));

	// Compute portfolio equity curve & max drawdown
	let equity = budgetUsdt;
	let peak = budgetUsdt;
	let maxDrawdownPct = 0;
	const equityCurve: Array<{ time: string; equity: number }> = [
		{ time: new Date(Date.now() - days * 86_400_000).toISOString(), equity: Number(equity.toFixed(2)) },
	];
	for (const tr of trades) {
		equity += tr.netPnlUsdt;
		if (equity > peak) peak = equity;
		const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
		if (dd > maxDrawdownPct) maxDrawdownPct = dd;
		equityCurve.push({ time: tr.exitTime, equity: Number(equity.toFixed(2)) });
	}

	const totalTrades = trades.length;
	const wins = trades.filter((t) => t.netPnlUsdt > 0).length;
	const losses = totalTrades - wins;
	const grossWin = trades.filter((t) => t.netPnlUsdt > 0).reduce((s, t) => s + t.netPnlUsdt, 0);
	const grossLoss = Math.abs(trades.filter((t) => t.netPnlUsdt < 0).reduce((s, t) => s + t.netPnlUsdt, 0));
	const netPnlUsdt = trades.reduce((s, t) => s + t.netPnlUsdt, 0);
	const totalFeesUsdt = trades.reduce((s, t) => s + t.feeUsdt, 0);
	const avgHoldingHours = totalTrades > 0 ? trades.reduce((s, t) => s + t.holdingHours, 0) / totalTrades : 0;
	const expectancyR = totalTrades > 0 ? trades.reduce((s, t) => s + t.rMultiple, 0) / totalTrades : 0;

	const strategyLabels: Record<string, string> = {
		trend_pullback: "趋势回踩 (15m)",
		volatility_breakout: "波动突破 (15m)",
		midterm_4h_trend: "4H 波段趋势",
	};

	return {
		generatedAt: new Date().toISOString(),
		params: {
			symbols,
			days,
			budgetUsdt,
			riskPercent,
			maxLeverage,
			stopAtrMult,
			takeProfitRMultiple,
			breakevenRMultiple,
			maxHoldingHours,
			enabledStrategies,
			weekendGuardMode,
			allowOvernightEntries,
			feeBpsPerSide,
			slippageBpsPerSide,
		},
		summary: {
			totalTrades,
			wins,
			losses,
			winRatePct: totalTrades > 0 ? Number(((wins / totalTrades) * 100).toFixed(1)) : 0,
			profitFactor:
				grossLoss > 0
					? Number((grossWin / grossLoss).toFixed(2))
					: grossWin > 0
						? 99
						: 0,
			netPnlUsdt: Number(netPnlUsdt.toFixed(2)),
			returnPct: Number(((netPnlUsdt / budgetUsdt) * 100).toFixed(2)),
			maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
			totalFeesUsdt: Number(totalFeesUsdt.toFixed(2)),
			avgHoldingHours: Number(avgHoldingHours.toFixed(1)),
			expectancyR: Number(expectancyR.toFixed(2)),
			barsEvaluated,
		},
		byStrategy: summarizeGroups(trades, (tr) => ({
			key: tr.strategy,
			label: strategyLabels[tr.strategy] || tr.strategy,
		})),
		bySymbol: summarizeGroups(trades, (tr) => ({
			key: tr.symbol,
			label: `${tr.symbol} (${tr.sector})`,
		})),
		equityCurve,
		trades: trades.slice(-50).reverse(),
		warnings,
	};
}
