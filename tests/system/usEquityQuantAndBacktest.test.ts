import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";

Object.assign(process.env, {
	EXCHANGE: "binance",
	BINANCE_USE_TESTNET: "true",
	BINANCE_USE_WEBSOCKET: "false",
	TOKENIZED_STOCK_MODULE_ENABLED: "true",
	TOKENIZED_STOCK_CONTRACT_ENABLED: "true",
	TOKENIZED_STOCK_CONTRACT_WATCHLIST: "NVDAUSDT,AMDUSDT,COINUSDT,SPYUSDT,QQQUSDT",
	TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE: "dry_run",
	TOKENIZED_STOCK_CONTRACT_BUDGET_USDT: "500",
	TOKENIZED_STOCK_CONTRACT_MAX_LEVERAGE: "2",
	TOKENIZED_STOCK_CONTRACT_MAX_SYMBOL_MARGIN_PCT: "0.40",
	TOKENIZED_STOCK_CONTRACT_MAX_TOTAL_MARGIN_PCT: "0.80",
	TOKENIZED_STOCK_CONTRACT_RISK_PERCENT: "1.0",
	TOKENIZED_STOCK_CONTRACT_MAX_CONCURRENT_POSITIONS: "3",
	TOKENIZED_STOCK_CONTRACT_MAX_SECTOR_POSITIONS: "1",
	TOKENIZED_STOCK_CONTRACT_WEEKEND_GUARD: "block_new",
	TOKENIZED_STOCK_CONTRACT_ALLOW_OVERNIGHT_ENTRIES: "false",
	TOKENIZED_STOCK_CONTRACT_BREAKEVEN_R_MULTIPLE: "1.2",
});

const actualNow = Date.now;
const fridayRegular = Date.parse("2026-12-04T15:00:00Z"); // Friday 10:00 ET
const fridayPreWeekend = Date.parse("2026-12-04T20:45:00Z"); // Friday 15:45 ET
const weekdayOvernight = Date.parse("2026-12-03T03:00:00Z"); // Wed 22:00 ET
Date.now = () => fridayRegular;

const db = createClient({ url: process.env.DATABASE_URL! });
const { CREATE_TABLES_SQL } = await import("../../src/database/schema");
await db.executeMultiple(CREATE_TABLES_SQL);

const {
	getUsEquitySector,
	parseEnabledQuantStrategies,
} = await import("../../src/services/tokenizedStockContractConfig");
const {
	classifyTokenizedStockSession,
	computeNext15mBarCloseDelayMs,
	isUsEquityOpenCloseNoiseWindow,
	isUsEquityOrbAlignedScheduleWindow,
	isUsEquityPreWeekendWindow,
} = await import("../../src/services/tokenizedStockContractSession");
const {
	dropUnclosedEquityCandles,
	evaluateUsEquityQuantSignals,
	filterEquityCandlesBySession,
} = await import("../../src/services/usEquityQuantEngine");
const {
	computeTokenizedStockContractSchedulerIntervalMs,
} = await import("../../src/scheduler/tokenizedStockContractLoop");
const tradingService = await import("../../src/services/tokenizedStockContractTradingService");
const planner = await import("../../src/services/tokenizedStockPortfolioPlanner");
const { runUsEquityBacktest } = await import("../../src/services/usEquityBacktestService");
const { setRuntimeConfigOverrides, clearRuntimeConfigOverrides } = await import("../../src/utils/runtimeConfig");

function makeTrendPullback1h(endTs: number, count = 160) {
	// Strong uptrend over 158 bars, then pullback touch to EMA20 and bullish close on last bar
	const bars: Array<{ t: number; o: number; h: number; l: number; c: number; v: number }> = [];
	let px = 100;
	for (let i = 0; i < count; i++) {
		const t = endTs - (count - 1 - i) * 3_600_000;
		const isPullback = i === count - 2;
		const isBounce = i === count - 1;
		const o = px;
		let c = px + 0.55;
		let l = o - 0.35;
		let h = c + 0.35;
		if (isPullback) {
			c = px - 2.6;
			l = c - 1.2;
			h = o + 0.2;
		} else if (isBounce) {
			c = px + 2.8;
			l = px - 0.8;
			h = c + 0.4;
		}
		bars.push({ t, o, h, l, c, v: 5000 });
		px = c;
	}
	return bars;
}

function makeSyntheticHistory1h(endTs: number, count = 240) {
	const bars: Array<{ t: number; o: number; h: number; l: number; c: number; v: number }> = [];
	let px = 120;
	for (let i = 0; i < count; i++) {
		const t = endTs - (count - 1 - i) * 3_600_000;
		const wave = Math.sin(i / 7) * 1.4;
		const drift = 0.28;
		const o = px;
		const c = Math.max(50, px + drift + wave * 0.65);
		const h = Math.max(o, c) + 1.2;
		const l = Math.min(o, c) - 1.2;
		bars.push({ t, o, h, l, c, v: 4000 });
		px = c;
	}
	return bars;
}

try {
	// 1. Sector mapping & session window helpers
	assert.equal(getUsEquitySector("NVDAUSDT").id, "semiconductors");
	assert.equal(getUsEquitySector("AMDUSDT").id, "semiconductors");
	assert.equal(getUsEquitySector("COINUSDT").id, "crypto_proxies");
	assert.deepEqual(parseEnabledQuantStrategies("trend_pullback,midterm_4h_trend"), [
		"trend_pullback",
		"midterm_4h_trend",
	]);
	assert.equal(isUsEquityPreWeekendWindow(classifyTokenizedStockSession(new Date(fridayRegular))), false);
	assert.equal(isUsEquityPreWeekendWindow(classifyTokenizedStockSession(new Date(fridayPreWeekend))), true);
	assert.equal(
		isUsEquityOpenCloseNoiseWindow(classifyTokenizedStockSession(new Date("2026-12-04T14:32:00Z"))),
		true,
		"09:32 ET must be flagged as open noise window",
	);

	// 2. Weekend K-line session filter
	const mixedBars = [];
	const mondayStart = Date.parse("2026-11-30T15:00:00Z"); // Monday 10:00 ET
	for (let i = 0; i < 168; i++) {
		mixedBars.push({ t: mondayStart + i * 3_600_000, o: 100, h: 101, l: 99, c: 100.5, v: 100 });
	}
	const weekdayOnly = filterEquityCandlesBySession(mixedBars, "weekday_only", 30);
	assert.ok(weekdayOnly.length < mixedBars.length && weekdayOnly.length >= 110, "Weekend closed bars must be filtered out");

	// 3. 4H Swing Trend quant signal & SPY/QQQ alignment filter
	const trend1h = makeTrendPullback1h(fridayRegular, 160);
	const qEvalBull = evaluateUsEquityQuantSignals({
		symbol: "NVDAUSDT",
		candles15m: [],
		candles1h: trend1h,
		enabledStrategies: ["midterm_4h_trend"],
		stopAtrMult: 2.0,
		takeProfitRMultiple: 2.5,
		nowMs: fridayRegular,
		session: classifyTokenizedStockSession(new Date(fridayRegular)),
		benchmarkTrend: { spy: "bullish", qqq: "bullish" },
	});
	assert.ok(qEvalBull.bestSignal, "4H swing uptrend pullback should trigger a long quant signal");
	assert.equal(qEvalBull.bestSignal?.strategy, "midterm_4h_trend");
	assert.equal(qEvalBull.bestSignal?.side, "long");

	const qEvalBlockedByBenchmark = evaluateUsEquityQuantSignals({
		symbol: "NVDAUSDT",
		candles15m: [],
		candles1h: trend1h,
		enabledStrategies: ["midterm_4h_trend"],
		stopAtrMult: 2.0,
		takeProfitRMultiple: 2.5,
		nowMs: fridayRegular,
		session: classifyTokenizedStockSession(new Date(fridayRegular)),
		benchmarkTrend: { spy: "bearish", qqq: "bearish" },
	});
	assert.equal(qEvalBlockedByBenchmark.bestSignal, null, "Counter-trend long signal must be filtered when both SPY & QQQ are bearish");

	// 3b. Dedicated US Equity 15m Trend Pullback & Volatility Breakout (deadlock-free)
	const bars15mPullback: Array<{ t: number; o: number; h: number; l: number; c: number; v: number }> = [];
	let px15 = 120;
	for (let i = 0; i < 60; i++) {
		const t = fridayRegular - (60 - i) * 900_000;
		const o = px15;
		let c = px15 + 0.18;
		let l = o - 0.15;
		let h = c + 0.15;
		let v = 1000;
		if (i === 58) {
			c = px15 - 1.3;
			l = c - 0.5;
			h = o + 0.1;
		} else if (i === 59) {
			c = px15 + 1.65;
			l = px15 - 0.4;
			h = c + 0.25;
			v = 1400;
		}
		bars15mPullback.push({ t, o, h, l, c, v });
		px15 = c;
	}
	const pbEval = evaluateUsEquityQuantSignals({
		symbol: "MSTRUSDT",
		candles15m: bars15mPullback,
		candles1h: trend1h,
		enabledStrategies: ["trend_pullback"],
		stopAtrMult: 1.8,
		takeProfitRMultiple: 2.2,
		nowMs: fridayRegular,
		session: classifyTokenizedStockSession(new Date(fridayRegular)),
		benchmarkTrend: { spy: "bullish", qqq: "bullish" },
		spreadBps: 2,
	});
	assert.ok(pbEval.bestSignal, `15m trend_pullback must trigger on valid US equity pullback: ${JSON.stringify(pbEval.diagnostics)}`);
	assert.equal(pbEval.bestSignal?.strategy, "trend_pullback");
	assert.equal(pbEval.bestSignal?.side, "long");

	const bars15mBreakout: Array<{ t: number; o: number; h: number; l: number; c: number; v: number }> = [];
	for (let i = 0; i < 60; i++) {
		const t = fridayRegular - (60 - i) * 900_000;
		if (i < 59) {
			const base = 150 + Math.sin(i / 3) * 0.55;
			bars15mBreakout.push({ t, o: base - 0.2, h: base + 0.55, l: base - 0.55, c: base + 0.1, v: 1000 });
		} else {
			// Tight consolidation breakout above 20-bar high (~151.1) with volume surge
			bars15mBreakout.push({ t, o: 150.7, h: 151.7, l: 150.6, c: 151.55, v: 2200 });
		}
	}
	const vbEval = evaluateUsEquityQuantSignals({
		symbol: "NVDAUSDT",
		candles15m: bars15mBreakout,
		candles1h: trend1h,
		enabledStrategies: ["volatility_breakout"],
		stopAtrMult: 1.8,
		takeProfitRMultiple: 2.2,
		nowMs: fridayRegular,
		session: classifyTokenizedStockSession(new Date(fridayRegular)),
		benchmarkTrend: { spy: "bullish", qqq: "bullish" },
		spreadBps: 2,
	});
	assert.ok(vbEval.bestSignal, `15m volatility_breakout must trigger on tight range volume breakout: ${JSON.stringify(vbEval.diagnostics)}`);
	assert.equal(vbEval.bestSignal?.strategy, "volatility_breakout");
	assert.equal(vbEval.bestSignal?.side, "long");

	// 3c. Regular-session ORB 30m (ORB 2.0 / R5): valid breakout + anti-chase guards + 10:00-12:00 ET window + 15m bar-close alignment
	const orbWindowTs = Date.parse("2026-12-04T15:15:00Z"); // Friday 10:15 ET
	const trendBasePx = trend1h.at(-1)!.c - 2.5; // realistic distance (~1.5%) above 1h EMA20
	const bars15mOrb: Array<{ t: number; o: number; h: number; l: number; c: number; v: number }> = [];
	for (let i = 0; i < 24; i++) {
		const t = orbWindowTs - (23 - i) * 900_000;
		if (i < 20) {
			bars15mOrb.push({ t, o: trendBasePx - 0.5, h: trendBasePx + 0.1, l: trendBasePx - 1.1, c: trendBasePx - 0.4, v: 1000 });
		} else if (i === 20) {
			// 09:30 ET bar
			bars15mOrb.push({ t, o: trendBasePx - 0.5, h: trendBasePx + 0.9, l: trendBasePx - 1.0, c: trendBasePx + 0.3, v: 1200 });
		} else if (i === 21) {
			// 09:45 ET bar
			bars15mOrb.push({ t, o: trendBasePx + 0.3, h: trendBasePx + 1.1, l: trendBasePx - 0.7, c: trendBasePx + 0.6, v: 1200 });
		} else if (i === 22) {
			// 10:00 ET consolidation inside OR
			bars15mOrb.push({ t, o: trendBasePx + 0.6, h: trendBasePx + 1.0, l: trendBasePx + 0.1, c: trendBasePx + 0.8, v: 1100 });
		} else {
			// 10:15 ET clean breakout above ORH (trendBasePx + 1.1), ext = 0.65 (~0.31x OR), aligned with Session VWAP & RVOL >= 1.15
			bars15mOrb.push({ t, o: trendBasePx + 0.85, h: trendBasePx + 1.95, l: trendBasePx + 0.75, c: trendBasePx + 1.75, v: 2200 });
		}
	}
	const orbEval = evaluateUsEquityQuantSignals({
		symbol: "NVDAUSDT",
		candles15m: bars15mOrb,
		candles1h: trend1h,
		enabledStrategies: ["orb_30m_regular"],
		stopAtrMult: 1.8,
		takeProfitRMultiple: 2.2,
		nowMs: orbWindowTs + 900_000,
		session: classifyTokenizedStockSession(new Date(orbWindowTs)),
		benchmarkTrend: { spy: "bullish", qqq: "bullish" },
		spreadBps: 2,
	});
	assert.ok(orbEval.bestSignal, `ORB 30m must trigger on valid 10:15 ET breakout: ${JSON.stringify(orbEval.diagnostics)}`);
	assert.equal(orbEval.bestSignal?.strategy, "orb_30m_regular");
	assert.equal(orbEval.bestSignal?.preferMarketExecution, false);
	assert.equal(orbEval.bestSignal?.intradayOnly, true);
	assert.ok(
		typeof orbEval.bestSignal?.suggestedLimitPrice === "number" &&
			orbEval.bestSignal.suggestedLimitPrice < orbEval.bestSignal.entry &&
			orbEval.bestSignal.suggestedLimitPrice > orbEval.bestSignal.stopLoss,
		"ORB 30m must provide an OR-edge retest suggestedLimitPrice inside (stopLoss, entry)",
	);
	assert.ok(orbEval.bestSignal?.limitStopLoss && orbEval.bestSignal?.limitTakeProfit, "ORB 30m must anchor limitStopLoss/limitTakeProfit to suggestedLimitPrice");
	assert.ok(orbEval.features.sessionVwap && orbEval.features.sessionVwap > 0, "Session VWAP must be computed");

	// Anti-chase guard: single-bar blowout > 1.0x OR range must be blocked
	const bars15mOrbChase = bars15mOrb.map((b, idx) =>
		idx === bars15mOrb.length - 1
			? { ...b, h: trendBasePx + 4.0, c: trendBasePx + 3.6, v: 2600 }
			: b,
	);
	const orbBlockedChase = evaluateUsEquityQuantSignals({
		symbol: "NVDAUSDT",
		candles15m: bars15mOrbChase,
		candles1h: trend1h,
		enabledStrategies: ["orb_30m_regular"],
		stopAtrMult: 1.8,
		takeProfitRMultiple: 2.2,
		nowMs: orbWindowTs + 900_000,
		session: classifyTokenizedStockSession(new Date(orbWindowTs)),
		benchmarkTrend: { spy: "bullish", qqq: "bullish" },
		spreadBps: 2,
	});
	assert.equal(orbBlockedChase.bestSignal, null, "ORB 30m must block overextended blowout bar (>1.0x OR / >2.2x ATR VWAP)");

	// Time-of-Day RVOL < 1.15 must be blocked even if raw volume looks higher than premarket avg
	const orbBlockedLowTodRvol = evaluateUsEquityQuantSignals({
		symbol: "NVDAUSDT",
		candles15m: bars15mOrb,
		candles1h: trend1h,
		enabledStrategies: ["orb_30m_regular"],
		stopAtrMult: 1.8,
		takeProfitRMultiple: 2.2,
		nowMs: orbWindowTs + 900_000,
		session: classifyTokenizedStockSession(new Date(orbWindowTs)),
		benchmarkTrend: { spy: "bullish", qqq: "bullish" },
		orbTodRvol: 0.92,
	});
	assert.equal(orbBlockedLowTodRvol.bestSignal, null, "ORB 30m must block when Time-of-Day RVOL < 1.15");

	// Lunch window (12:15 ET) must be blocked (golden window is 10:00-12:00 ET)
	const lunchTs = Date.parse("2026-12-04T17:15:00Z"); // Friday 12:15 ET
	const orbBlockedLunch = evaluateUsEquityQuantSignals({
		symbol: "NVDAUSDT",
		candles15m: bars15mOrb,
		candles1h: trend1h,
		enabledStrategies: ["orb_30m_regular"],
		stopAtrMult: 1.8,
		takeProfitRMultiple: 2.2,
		nowMs: lunchTs,
		session: classifyTokenizedStockSession(new Date(lunchTs)),
		benchmarkTrend: { spy: "bullish", qqq: "bullish" },
	});
	assert.equal(orbBlockedLunch.bestSignal, null, "ORB 30m must not trigger during lunch chop (>= 12:00 ET)");

	// Unclosed 15m bar stripping & 15m bar-close scheduler alignment
	const unclosedSample = [
		...bars15mOrb,
		{ t: orbWindowTs + 900_000, o: trendBasePx + 1.75, h: trendBasePx + 1.9, l: trendBasePx + 1.6, c: trendBasePx + 1.8, v: 80 },
	];
	const stripped = dropUnclosedEquityCandles(unclosedSample, 900_000, orbWindowTs + 900_000 + 120_000);
	assert.equal(stripped.length, bars15mOrb.length, "Unclosed current 15m bar must be stripped before signal evaluation");
	const midOrbTs = Date.parse("2026-12-04T15:02:00Z"); // Friday 10:02:00 ET
	assert.equal(isUsEquityOrbAlignedScheduleWindow(classifyTokenizedStockSession(new Date(midOrbTs))), true);
	const alignedDelay = computeTokenizedStockContractSchedulerIntervalMs(
		classifyTokenizedStockSession(new Date(midOrbTs)),
		midOrbTs,
	);
	assert.equal(alignedDelay, computeNext15mBarCloseDelayMs(midOrbTs, 6_000));
	assert.equal(alignedDelay, 13 * 60_000 + 6_000, "ORB window scheduler must align to 10:15:06 ET (+6s after 15m close)");

	// Intraday EOD auto-close at 15:46 ET for ORB positions
	const orbOpen = await tradingService.executeTokenizedStockContractOpen({
		symbol: "NVDAUSDT",
		side: "long",
		leverage: 2,
		marginUsdt: 50,
		confidence: 0.85,
		stopLoss: 198,
		takeProfit: 212,
		riskUsd: 4,
		source: "us_equity_quant:orb_30m_regular",
		market: { price: 202.4, bid: 202.38, ask: 202.42, depthUsdt: 50_000, referencePrice: 202.4 },
		session: classifyTokenizedStockSession(new Date(orbWindowTs)),
		idempotencyKey: "orb-eod-test-1",
	});
	assert.equal(orbOpen.success, true, orbOpen.message);
	const eodTs = Date.parse("2026-12-03T20:46:00Z"); // Thursday 15:46 ET (not pre-weekend!)
	const eodActions = await tradingService.syncTokenizedStockPositionProtections({
		client: { getFuturesTicker: async () => ({ markPrice: 204.0, last: 204.0 }) },
		nowMs: eodTs,
	});
	assert.ok(eodActions.some((a) => a.action === "intraday_eod_closed"), "ORB 30m position must auto-close at >= 15:45 ET");

	// 4. Risk guards: overnight block, pre-weekend block, sector cap, and breakeven stop re-anchor
	const overnightRisk = await tradingService.evaluateTokenizedStockContractRisk({
		symbol: "NVDAUSDT",
		side: "long",
		leverage: 2,
		marginUsdt: 50,
		confidence: 0.9,
		market: { price: 180, bid: 179.98, ask: 180.02, depthUsdt: 50_000, referencePrice: 180 },
		session: classifyTokenizedStockSession(new Date(weekdayOvernight)),
	});
	assert.equal(overnightRisk.allowed, false);
	assert.ok(overnightRisk.reasons.some((r) => r.reasonCode === "overnight_entries_disabled"));

	const preWeekendRisk = await tradingService.evaluateTokenizedStockContractRisk({
		symbol: "NVDAUSDT",
		side: "long",
		leverage: 2,
		marginUsdt: 50,
		confidence: 0.9,
		market: { price: 180, bid: 179.98, ask: 180.02, depthUsdt: 50_000, referencePrice: 180 },
		session: classifyTokenizedStockSession(new Date(fridayPreWeekend)),
	});
	assert.equal(preWeekendRisk.allowed, false);
	assert.ok(preWeekendRisk.reasons.some((r) => r.reasonCode === "pre_weekend_guard"));

	// Open NVDA (semiconductors) in dry_run -> AMD (same sector) must be blocked by maxSectorPositions=1
	const nvdaOpen = await tradingService.executeTokenizedStockContractOpen({
		symbol: "NVDAUSDT",
		side: "long",
		leverage: 2,
		marginUsdt: 60,
		confidence: 0.85,
		stopLoss: 170,
		takeProfit: 210,
		riskUsd: 6,
		market: { price: 180, bid: 179.98, ask: 180.02, depthUsdt: 50_000, referencePrice: 180 },
		session: classifyTokenizedStockSession(new Date(fridayRegular)),
		idempotencyKey: "sector-test-nvda-1",
	});
	assert.equal(nvdaOpen.success, true, nvdaOpen.message);

	const amdSameSector = await tradingService.evaluateTokenizedStockContractRisk({
		symbol: "AMDUSDT",
		side: "long",
		leverage: 2,
		marginUsdt: 60,
		confidence: 0.85,
		market: { price: 140, bid: 139.98, ask: 140.02, depthUsdt: 50_000, referencePrice: 140 },
		session: classifyTokenizedStockSession(new Date(fridayRegular)),
	});
	assert.equal(amdSameSector.allowed, false, "Same-sector AMD must be blocked when NVDA holds the semiconductor slot");
	assert.ok(amdSameSector.reasons.some((r) => r.reasonCode === "sector_limit_exceeded"));

	// Breakeven stop re-anchor when markPrice reaches +1.2R (entry 180, stop 170 => +12 => 192.5)
	const beActions = await tradingService.syncTokenizedStockPositionProtections({
		client: { getFuturesTicker: async () => ({ markPrice: 193, last: 193 }) },
		nowMs: fridayRegular + 300_000,
	});
	assert.ok(beActions.some((a) => a.action === "breakeven_moved"), "Stop must move to breakeven at >= 1.2R");
	const stateAfterBe = await tradingService.getTokenizedStockContractState();
	assert.ok((stateAfterBe.positions[0].stopLoss || 0) > 180, "Breakeven stop must be above entry price to cover fees");

	// Pre-weekend auto close when weekendGuardMode = close_before_weekend
	setRuntimeConfigOverrides({ TOKENIZED_STOCK_CONTRACT_WEEKEND_GUARD: "close_before_weekend" });
	const wkActions = await tradingService.syncTokenizedStockPositionProtections({
		client: { getFuturesTicker: async () => ({ markPrice: 193, last: 193 }) },
		nowMs: fridayPreWeekend,
	});
	assert.ok(wkActions.some((a) => a.action === "weekend_closed"), "Pre-weekend guard must flatten open position when configured");
	clearRuntimeConfigOverrides(["TOKENIZED_STOCK_CONTRACT_WEEKEND_GUARD"]);

	// 5. Planner quant_only mode & wait-recheck adjudication
	setRuntimeConfigOverrides({ TOKENIZED_STOCK_CONTRACT_DECISION_MODE: "quant_only" });
	let llmCalls = 0;
	const closedTrend1h = makeTrendPullback1h(fridayRegular - 3_600_000, 160);
	const quantOnlyClient: any = {
		getTradFiEquityContracts: async () => [
			{ name: "NVDA_USDT", symbol: "NVDAUSDT", status: "TRADING", orderSizeMin: 0.01, lotSize: 0.01, minNotional: 5, tickSize: 0.01 },
		],
		getAllContracts: async () => [],
		getFuturesAccount: async () => ({ total: "1000", available: "1000" }),
		getContractInfo: async () => ({ quantoMultiplier: 1, lotSize: 0.01, orderSizeMin: 0.01, marketOrderSizeMax: 1000, priceTick: 0.01, minNotional: 5 }),
		getFuturesTicker: async () => ({ last: closedTrend1h.at(-1)!.c, markPrice: closedTrend1h.at(-1)!.c, indexPrice: closedTrend1h.at(-1)!.c }),
		getOrderBook: async () => {
			const p = closedTrend1h.at(-1)!.c;
			return { bids: [[p - 0.02, 500]], asks: [[p + 0.02, 500]] };
		},
		getFuturesCandles: async (_c: string, tf: string) => (tf === "1h" ? closedTrend1h : []),
	};
	const quantOnlyCycle = await planner.runUsEquityPortfolioCycle({
		reason: "quant_only_test",
		client: quantOnlyClient,
		nowMs: fridayRegular,
		llmCompleter: async () => {
			llmCalls += 1;
			return { text: "{}", model: "should-not-be-called", usage: {} };
		},
	});
	assert.equal(llmCalls, 0, "quant_only mode must never invoke LLM");
	assert.equal(quantOnlyCycle.status, "executed", `quant_only should execute verified 4H signal: ${quantOnlyCycle.reason}`);
	assert.equal(quantOnlyCycle.proposal?.source, "quant_direct");

	// Wait target adjudication check
	const waitAdj = planner.adjudicateUsEquityPlan(quantOnlyCycle.snapshot!, {
		mode: "wait",
		waitTarget: { symbol: "NVDAUSDT", side: "long", targetLow: 181.5, targetHigh: 183.0, reason: "等回踩小时均线" },
		exits: [],
		rationale: "等待回调入场",
		waitFor: "回踩 181.5-183.0",
	});
	assert.equal(waitAdj.plan.mode, "wait");
	assert.equal(waitAdj.plan.waitTarget?.symbol, "NVDAUSDT");

	// 6. Causal historical K-line backtest engine (portfolio concurrency, Walk-Forward folds, GTX & persistence/apply lab)
	const synthBars = makeSyntheticHistory1h(fridayRegular, 320);
	const btResult = await runUsEquityBacktest({
		symbols: ["NVDAUSDT"],
		days: 10,
		budgetUsdt: 500,
		folds: 3,
		enabledStrategies: ["midterm_4h_trend"],
		weekendGuardMode: "block_new",
		client: {
			getFuturesCandles: async (_c: string, tf: string) => (tf === "1h" ? synthBars : []),
		},
	});
	assert.ok(btResult.summary.barsEvaluated >= 150, "Backtest must evaluate closed 1h bars");
	assert.equal(btResult.folds.length, 3, "Walk-Forward must produce requested fold count");
	assert.ok(Array.isArray(btResult.equityCurve) && btResult.equityCurve.length >= 1);

	// 6b. Lab persistence, prompt parsing, deterministic diagnosis & safe apply preview/apply
	const labSvc = await import("../../src/services/usEquityBacktestLabService");
	await labSvc.saveUsEquityBacktestRun(btResult, db);
	const savedList = await labSvc.listUsEquityBacktestRuns(10, db);
	assert.ok(savedList.some((r) => r.id === btResult.id), "Saved backtest run must appear in history list");

	const parsedPrompt = await labSvc.parsePromptToUsEquityBacktestParams(
		"回测过去60天 MSTR,NVDA 4H波段趋势，使用GTX挂单，止盈2.5R，周五自动平仓，开启4H共振，冷却60分钟",
		btResult.params,
		{ llmConfig: { apiKey: "", baseUrl: "http://127.0.0.1", modelName: "none" } },
	);
	assert.equal(parsedPrompt.params.days, 60);
	assert.equal(parsedPrompt.params.executionStyle, "gtx");
	assert.equal(parsedPrompt.params.takeProfitRMultiple, 2.5);
	assert.equal(parsedPrompt.params.weekendGuardMode, "close_before_weekend");
	assert.equal(parsedPrompt.params.require4hAlignment, true);
	assert.equal(parsedPrompt.params.postSlCooldownMinutes, 60);

	const diag = await labSvc.diagnoseUsEquityBacktestResult(btResult, {
		llmConfig: { apiKey: "", baseUrl: "http://127.0.0.1", modelName: "none" },
	});
	assert.ok(["pass", "caution", "reject"].includes(diag.verdict));
	assert.ok(diag.experiments.length >= 1, "Diagnosis must propose actionable A/B experiments");
	await labSvc.saveUsEquityBacktestDiagnosis(btResult.id, diag, db);
	const fetchedRun = await labSvc.getUsEquityBacktestRun(btResult.id, db);
	assert.equal(fetchedRun?.diagnosis?.verdict, diag.verdict);

	const preview = await labSvc.previewUsEquityBacktestApply(btResult.id, db);
	assert.ok(preview.diffs.length >= 10, "Apply preview must enumerate US equity live parameter diffs");
	assert.ok(
		!preview.diffs.some((d) => d.key === "TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE" || d.key === "TOKENIZED_STOCK_CONTRACT_BUDGET_USDT"),
		"Apply preview must never touch executionMode or budgetUsdt safety rails",
	);
	const applied = await labSvc.applyUsEquityBacktestToLive(btResult.id, { force: true }, db);
	assert.ok(applied.appliedAt, "Applying backtest params must record appliedAt timestamp");
	const deletedOk = await labSvc.deleteUsEquityBacktestRun(btResult.id, db);
	assert.equal(deletedOk, true);

	const perf = await planner.getUsEquityPerformanceSummary();
	assert.ok(perf.totalCycles >= 1);

	// 7. Route A Pre-Market Regime & AI Gate unit tests (A1 + A6 + A5/A5b + bounded AI tightening)
	const pmGate = await import("../../src/services/usEquityPreMarketGate");
	const qBearLowVol = pmGate.evaluateUsEquityPreMarketQuantGate({
		dayKey: "2026-12-15",
		mode: "balanced",
		spyFeature: { close: 580, ema120: 595, ret5d: -0.02, atrPct20h: 0.0019 },
		qqqFeature: { close: 490, ema120: 505, ret5d: -0.025, atrPct20h: 0.0024 },
	});
	assert.equal(qBearLowVol.macroBias, "short_only");
	assert.equal(qBearLowVol.volRegime, "low_vol");
	assert.equal(qBearLowVol.riskScale, 0.5);

	const qDeadStrict = pmGate.evaluateUsEquityPreMarketQuantGate({
		dayKey: "2026-12-15",
		mode: "strict",
		spyFeature: { close: 590, ema120: 590, ret5d: 0.001, atrPct20h: 0.0014 },
		qqqFeature: { close: 500, ema120: 500, ret5d: 0.001, atrPct20h: 0.0016 },
	});
	assert.equal(qDeadStrict.volRegime, "dead_chop");
	assert.equal(qDeadStrict.riskScale, 0);
	assert.equal(qDeadStrict.macroBias, "paused");

	// AI tightening rail: AI cannot override dead-chop pause or loosen quant riskScale
	const mergedDead = pmGate.mergeUsEquityPreMarketGate({
		mode: "strict",
		aiEnabled: true,
		quant: qDeadStrict,
		ai: {
			dayKey: "2026-12-15",
			generatedAt: new Date().toISOString(),
			source: "ai_llm",
			model: "mock",
			biasOverride: "both",
			riskScale: 1,
			blockedSymbols: [],
			eventRiskLevel: "low",
			eventSummary: "平静",
			rationale: "attempt loosen",
		},
	});
	assert.equal(mergedDead.effectiveRiskScale, 0, "AI must never loosen a quant dead-chop pause");
	assert.equal(mergedDead.effectiveBias, "paused");

	const mergedBalanced = pmGate.mergeUsEquityPreMarketGate({
		mode: "balanced",
		aiEnabled: true,
		quant: qBearLowVol,
		ai: {
			dayKey: "2026-12-15",
			generatedAt: new Date().toISOString(),
			source: "ai_llm",
			model: "mock",
			biasOverride: "keep",
			riskScale: 1,
			blockedSymbols: ["TSLAUSDT"],
			eventRiskLevel: "elevated",
			eventSummary: "TSLA 财报日",
			rationale: "屏蔽 TSLA 财报二元风险",
		},
	});
	assert.equal(mergedBalanced.effectiveRiskScale, 0.5, "Effective risk must be min(quant, ai)");
	const chkLong = pmGate.checkUsEquityPreMarketSymbolEntry({
		gate: mergedBalanced,
		symbol: "NVDAUSDT",
		side: "long",
		stockFeature: { close: 130, ema120: 128, ret5d: 0.01, atrPct20h: 0.004 },
	});
	assert.equal(chkLong.allowed, false);
	assert.equal(chkLong.reasonCode, "premarket_macro_bias_blocked");

	const chkEvent = pmGate.checkUsEquityPreMarketSymbolEntry({
		gate: mergedBalanced,
		symbol: "TSLAUSDT",
		side: "short",
		stockFeature: { close: 240, ema120: 250, ret5d: -0.03, atrPct20h: 0.005 },
	});
	assert.equal(chkEvent.allowed, false);
	assert.equal(chkEvent.reasonCode, "premarket_event_symbol_blocked");

	const chkStockHtf = pmGate.checkUsEquityPreMarketSymbolEntry({
		gate: mergedBalanced,
		symbol: "NVDAUSDT",
		side: "short",
		stockFeature: { close: 145, ema120: 135, ret5d: 0.035, atrPct20h: 0.004 },
	});
	assert.equal(chkStockHtf.allowed, false);
	assert.equal(chkStockHtf.reasonCode, "premarket_stock_htf_blocked");

	const chkAllowed = pmGate.checkUsEquityPreMarketSymbolEntry({
		gate: mergedBalanced,
		symbol: "NVDAUSDT",
		side: "short",
		stockFeature: { close: 125, ema120: 132, ret5d: -0.02, atrPct20h: 0.004 },
	});
	assert.equal(chkAllowed.allowed, true);
	assert.equal(chkAllowed.riskScale, 0.5);

	// 8. Portfolio AI equity_perp isolation regression test (assertBookUnchanged must ignore equity_perp holdings)
	const { assertBookUnchanged } = await import("../../src/portfolio/reservation");
	const mockSnapWithEquity: any = {
		holdings: [
			{
				uid: "equity:tsc_r_msft_live_1",
				symbol: "MSFT",
				owner: "equity_perp",
				side: "short",
				fingerprint: "equity:tsc_r_msft_live_1:0.05",
			},
			{
				uid: "SOL-short-medium_term-1",
				symbol: "SOL",
				owner: "quant",
				side: "short",
				fingerprint: "fp-sol",
			},
		],
	};
	const mockCryptoDb: any = {
		execute: async () => ({
			rows: [
				{
					position_uid: "SOL-short-medium_term-1",
					symbol: "SOL_USDT",
					side: "short",
					quantity: 0.5,
					source: "midterm_4h_trend",
					opened_strategy: "midterm_4h_ema20_gtx",
					intent_note: "",
				},
			],
		}),
	};
	// Must NOT throw when focusSymbols is provided (crypto entry or wait/review while MSFT equity_perp is open)
	await assertBookUnchanged(mockCryptoDb, mockSnapWithEquity, ["TRX"]);
	await assertBookUnchanged(mockCryptoDb, mockSnapWithEquity, []);

	// 9. Upgraded Operational Diagnostics checks (event loop, portfolio AI consecutive failures, US equity protection) & dual-market preview validation
	const { buildOperationalDiagnostics } = await import("../../src/services/operationalDiagnostics");
	const { parsePreviewRequest } = await import("../../src/services/decisionPreview");
	const diagOut = buildOperationalDiagnostics({
		observedAt: Date.now(),
		consistent: true,
		pendingOrders: 0,
		model: { configured: true, retryAt: 0, required: false, fallback: "rules" },
		safety: {
			mode: "market_scanner",
			tradingLoopsEnabled: true,
			effectiveSafetyMode: "normal",
			accountHalt: null,
			nativeProtectionFailure: null,
			accountRisk: { observedAt: new Date().toISOString(), totalBalance: 300, lossLocked: false },
			scanner: { isRunning: true },
			scannerBridge: { expected: true, healthy: true, missingServices: [] },
			dataQuality: { ok: true, lastProcessAgeMs: 1000, rest: { ok: 100, failures: 1 } },
			runtimeLoad: {
				process: {
					uptimeSeconds: 3600,
					memory: { rssMb: 420, heapUsedMb: 180 },
					eventLoopDelay: { p95Ms: 32, maxMs: 4200, meanMs: 12 },
				},
				schedulers: {
					"account-safety": { stopped: false, lastFinishedAt: new Date().toISOString(), lastError: null, intervalMs: 15000 },
					"native-protection": { stopped: false, lastFinishedAt: new Date().toISOString(), lastError: null, intervalMs: 15000 },
					"order-recovery": { stopped: false, lastFinishedAt: new Date().toISOString(), lastError: null, intervalMs: 15000 },
				},
			},
		},
		portfolioChannel: {
			mode: "execute",
			enabled: true,
			recentCycles: [
				{ id: "c1", status: "check_required", reason: "portfolio_execution_unavailable", updatedAt: new Date().toISOString() },
				{ id: "c2", status: "rejected", reason: "portfolio_execution_unavailable", updatedAt: new Date().toISOString() },
			],
			consecutiveFailures: 2,
			pendingActions: 0,
			pendingReservations: 0,
		},
		usEquityChannel: {
			enabled: true,
			executionMode: "live",
			decisionMode: "quant_ai",
			session: "regular",
			enabledStrategies: ["orb_30m_regular"],
			preMarketGateMode: "balanced",
			preMarketEffectiveBias: "short_only",
			preMarketRiskScale: 0.5,
			openPositions: 1,
			unprotectedPositions: 0,
			activeResting: 0,
			recentFailedResting24h: 0,
		},
	});
	assert.equal(diagOut.state, "blocked", "Consecutive portfolio failures + 4.2s event loop freeze must surface as blocked");
	assert.equal(diagOut.checks.find((c) => c.id === "event_loop_health")?.status, "blocked");
	assert.equal(diagOut.checks.find((c) => c.id === "portfolio_ai_channel")?.status, "blocked");
	assert.equal(diagOut.checks.find((c) => c.id === "us_equity_channel")?.status, "ok");
	assert.equal(diagOut.telemetry.elMaxMs, 4200);

	// trading_loop with scanner running as portfolioSource must NOT produce unknown trade_runtime
	const diagNowIso = new Date(Date.now()).toISOString();
	const parallelDiag = buildOperationalDiagnostics({
		observedAt: Date.now(),
		consistent: true,
		pendingOrders: 0,
		model: { configured: true, retryAt: 0, required: false, fallback: "rules" },
		safety: {
			mode: "trading_loop",
			tradingLoopsEnabled: true,
			effectiveSafetyMode: "normal",
			accountHalt: null,
			nativeProtectionFailure: null,
			accountRisk: { observedAt: diagNowIso, totalBalance: 300, lossLocked: false },
			tradingLoop: { tradingLoopScheduled: true },
			scanner: { isRunning: true, portfolioSource: true },
			scannerBridge: { expected: true, healthy: true, missingServices: [] },
			runtimeLoad: {
				schedulers: {
					"account-safety": { stopped: false, lastFinishedAt: diagNowIso, lastError: null, intervalMs: 15000 },
					"native-protection": { stopped: false, lastFinishedAt: diagNowIso, lastError: null, intervalMs: 15000 },
					"order-recovery": { stopped: false, lastFinishedAt: diagNowIso, lastError: null, intervalMs: 15000 },
				},
			},
		},
	});
	assert.equal(parallelDiag.checks.find((c) => c.id === "trade_runtime")?.status, "ok", "Portfolio event-source scanner must not trigger trade_runtime unknown");
	assert.equal(parallelDiag.state, "waiting_signal");

	// True conflict (standalone scanner running alongside trading_loop without portfolioSource) must stay unknown
	const conflictDiag = buildOperationalDiagnostics({
		observedAt: Date.now(),
		consistent: true,
		pendingOrders: 0,
		model: { configured: true, retryAt: 0, required: false, fallback: "rules" },
		safety: {
			mode: "trading_loop",
			tradingLoopsEnabled: true,
			effectiveSafetyMode: "normal",
			accountHalt: null,
			nativeProtectionFailure: null,
			accountRisk: { observedAt: diagNowIso, totalBalance: 300, lossLocked: false },
			tradingLoop: { tradingLoopScheduled: true },
			scanner: { isRunning: true, portfolioSource: false },
			runtimeLoad: {
				schedulers: {
					"account-safety": { stopped: false, lastFinishedAt: diagNowIso, lastError: null, intervalMs: 15000 },
					"native-protection": { stopped: false, lastFinishedAt: diagNowIso, lastError: null, intervalMs: 15000 },
					"order-recovery": { stopped: false, lastFinishedAt: diagNowIso, lastError: null, intervalMs: 15000 },
				},
			},
		},
	});
	assert.equal(conflictDiag.checks.find((c) => c.id === "trade_runtime")?.status, "unknown");
	assert.equal(conflictDiag.state, "unknown");

	const eqPreviewReq = parsePreviewRequest({ symbol: "NVDAUSDT", market: "us_equity", runModel: false });
	assert.equal(eqPreviewReq.market, "us_equity");
	assert.equal(eqPreviewReq.symbol, "NVDAUSDT");

	console.log("US Equity Quant Engine, Risk Guards, Pre-Market Gate, Equity Isolation, Ops Diagnostics & Backtest suite PASSED");
} finally {
	clearRuntimeConfigOverrides([
		"TOKENIZED_STOCK_CONTRACT_DECISION_MODE",
		"TOKENIZED_STOCK_CONTRACT_WEEKEND_GUARD",
	]);
	Date.now = actualNow;
	db.close();
}
