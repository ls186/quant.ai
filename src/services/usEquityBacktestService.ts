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

function computeBenchmarkTrendAt(
	bars: NormalizedEquityCandle[],
	upToTime: number,
): "bullish" | "bearish" | "neutral" | "unknown" {
	const slice = bars.filter((b) => b.t <= upToTime);
	if (slice.length < 50) return "unknown";
	const closes = slice.slice(-60).map((b) => b.c);
	const ema = (p: number) => {
		const k = 2 / (p + 1);
		let e = closes.slice(0, p).reduce((a, b) => a + b, 0) / p;
		for (let i = p; i < closes.length; i++) e = closes[i] * k + e * (1 - k);
		return e;
	};
	const e20 = ema(20);
	const e50 = ema(50);
	const last = closes[closes.length - 1];
	const gap = (e20 - e50) / e50;
	if (gap > 0.002 && last >= e20) return "bullish";
	if (gap < -0.002 && last <= e20) return "bearish";
	return "neutral";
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

	const limit1h = Math.min(1000, Math.max(300, days * 24 + 180));
	const limit15m = Math.min(1000, Math.max(360, days * 48));
	const warnings: string[] = [];

	const [spyRaw, qqqRaw] = await Promise.all([
		client.getFuturesCandles("SPY_USDT", "1h", limit1h).catch(() => []),
		client.getFuturesCandles("QQQ_USDT", "1h", limit1h).catch(() => []),
	]);
	const spyBars = normalizeEquityCandles(spyRaw);
	const qqqBars = normalizeEquityCandles(qqqRaw);

	const trades: UsEquityBacktestTrade[] = [];
	let barsEvaluated = 0;

	for (const sym of symbols) {
		const norm = normalizeTokenizedStockContract(sym);
		const sector = getUsEquitySector(sym);
		const [raw1h, raw15m] = await Promise.all([
			client.getFuturesCandles(norm.contract, "1h", limit1h).catch(() => []),
			client.getFuturesCandles(norm.contract, "15m", limit15m).catch(() => []),
		]);
		const bars1h = normalizeEquityCandles(raw1h);
		const bars15m = normalizeEquityCandles(raw15m);
		if (bars1h.length < 70) {
			warnings.push(`${sym}: 1h 历史 K 线不足 (${bars1h.length} 根)，已跳过`);
			continue;
		}

		// Step bar-by-bar over 1h closed bars (strictly causal: no future data visible)
		const startIdx = Math.max(120, bars1h.length - days * 24);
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

		let ptr15m = 0;
		for (let i = startIdx; i < bars1h.length; i++) {
			const bar = bars1h[i];
			barsEvaluated += 1;
			while (ptr15m < bars15m.length && bars15m[ptr15m].t <= bar.t) {
				ptr15m += 1;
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
				} else if (i === bars1h.length - 1) {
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

			const slice1h = bars1h.slice(Math.max(0, i - 179), i + 1);
			const slice15m = bars15m.slice(Math.max(0, ptr15m - 120), ptr15m);
			const spyTrend = computeBenchmarkTrendAt(spyBars, bar.t);
			const qqqTrend = computeBenchmarkTrendAt(qqqBars, bar.t);

			const quantEval = evaluateUsEquityQuantSignals({
				symbol: sym,
				candles15m: slice15m,
				candles1h: slice1h,
				enabledStrategies,
				stopAtrMult,
				takeProfitRMultiple,
				tickSize: 0.01,
				nowMs: bar.t + 60_000,
				session,
				benchmarkTrend: { spy: spyTrend, qqq: qqqTrend },
				feeBpsPerSide,
				slippageBpsPerSide,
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
