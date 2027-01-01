import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

async function main() {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "quant-orb-gtx-"));
	const dbFile = path.join(tmpDir, "test.db");
	process.env.DATABASE_URL = `file:${dbFile}`;

	const { evaluateUsEquityQuantSignals } = await import("../../src/services/usEquityQuantEngine");
	const { classifyTokenizedStockSession } = await import("../../src/services/tokenizedStockContractSession");
	const { adjudicateUsEquityPlan, baselineUsEquityPlan } = await import("../../src/services/tokenizedStockPortfolioPlanner");
	const { createClient } = await import("../../src/database/runtimeClient");
	const { clearRuntimeConfigOverrides, getRuntimeNumber } = await import("../../src/utils/runtimeConfig");
	const { saveUsEquityBacktestRun, applyUsEquityBacktestToLive } = await import("../../src/services/usEquityBacktestLabService");

	// 1. Verify ORB 30m generates OR-edge retest GTX limit price + anchored stops and preferMarketExecution=false
	// 2026-12-16 15:15 UTC = 10:15 EST (regular ORB entry window)
	const dayBaseUtc = Date.parse("2026-12-16T14:30:00Z"); // 09:30 EST
	const candles1h: Array<{ t: number; o: number; h: number; l: number; c: number; v: number }> = [];
	for (let i = 0; i < 65; i++) {
		const t = dayBaseUtc - (65 - i) * 3_600_000;
		// Clean bearish 1H downtrend so EMA20 < EMA50
		const close = 132 - i * 0.16;
		candles1h.push({ t, o: close + 0.15, h: close + 0.4, l: close - 0.35, c: close, v: 1000 });
	}
	const candles15m: Array<{ t: number; o: number; h: number; l: number; c: number; v: number }> = [];
	for (let i = 0; i < 24; i++) {
		const t = dayBaseUtc - (24 - i) * 900_000;
		const c = 122.2;
		candles15m.push({ t, o: c, h: c + 0.3, l: c - 0.3, c, v: 400 });
	}
	// OR bar 1 (09:30-09:45 EST): [121.00, 122.50]
	candles15m.push({ t: dayBaseUtc, o: 122.1, h: 122.5, l: 121.2, c: 121.6, v: 600 });
	// OR bar 2 (09:45-10:00 EST): [121.00, 122.50] -> ORH=122.50, ORL=121.00, orRange=1.50
	candles15m.push({ t: dayBaseUtc + 900_000, o: 121.6, h: 122.2, l: 121.0, c: 121.2, v: 620 });
	// Breakout bar (10:00-10:15 EST): closes below ORL (121.00) at 120.40 with strong volume
	const breakT = dayBaseUtc + 1_800_000;
	candles15m.push({ t: breakT, o: 121.2, h: 121.3, l: 120.3, c: 120.4, v: 1200 });

	// 1. Verify legacy ORB 30m is cleanly retired in usEquityQuantEngine
	const evalNow = breakT + 900_000; // 10:15 EST
	const session = classifyTokenizedStockSession(new Date(evalNow));
	const orbEval = evaluateUsEquityQuantSignals({
		symbol: "NVDAUSDT",
		candles15m,
		candles1h,
		enabledStrategies: ["orb_30m_regular"],
		stopAtrMult: 1.8,
		takeProfitRMultiple: 2.2,
		tickSize: 0.01,
		nowMs: evalNow,
		session,
		benchmarkTrend: { spy: "bearish", qqq: "bearish" },
		spreadBps: 2,
		preFiltered: true,
	});
	assert.equal(orbEval.bestSignal, null, "Legacy orb_30m_regular must remain retired");
	assert.equal(orbEval.diagnostics[0]?.enabled, false);

	// Synthetic OR-edge retest signal fixture to verify planner GTX enforcement & side-conflict guard
	const sig: any = {
		strategy: "orb_30m_regular",
		symbol: "NVDAUSDT",
		side: "short",
		entry: 120.4,
		stopLoss: 122.5,
		takeProfit: 115.78,
		score: 78,
		preferMarketExecution: false,
		suggestedLimitPrice: 120.93,
		limitStopLoss: 122.9,
		limitTakeProfit: 116.6,
		reason: "synthetic OR-edge retest fixture",
	};

	// 2. Verify planner enforces OR-edge GTX when restingLimitEnabled=true (even if LLM returns execution="market")
	const mockSnapshot: any = {
		cycleId: "cyc_test_b1",
		asOf: evalNow,
		asOfIso: new Date(evalNow).toISOString(),
		executionMode: "live",
		decisionMode: "quant_ai",
		session,
		sessionRisk: { allowNewEntries: true, minConfidence: 0.65, sizeMultiplier: 1.0, label: "regular" },
		benchmarks: { spy: { trend: "bearish" }, qqq: { trend: "bearish" } },
		account: {
			openCount: 0,
			restingCount: 0,
			maxConcurrentPositions: 3,
			restingLimitEnabled: true,
			restingMaxConcurrent: 2,
			restingMaxTtlMinutes: 45,
			restingMaxDistancePct: 3.0,
		},
		blocks: [],
		holdings: [],
		restingOrders: [],
		candidates: [
			{
				symbol: "NVDAUSDT",
				side: "short",
				price: 120.4,
				bid: 120.39,
				ask: 120.41,
				stopLoss: sig.stopLoss,
				takeProfit: sig.takeProfit,
				score: sig.score,
				quantSignal: sig,
				budget: { ok: true, marginUsdt: 40, leverage: 2 },
			},
		],
	};

	const basePlan = baselineUsEquityPlan(mockSnapshot);
	assert.equal(basePlan.select?.execution, "limit", "Baseline ORB plan must use GTX limit when restingLimitEnabled=true");
	assert.equal(basePlan.select?.limitPrice, 120.93);
	assert.equal(basePlan.select?.ttlMinutes, 45);

	const llmMarketReply = JSON.stringify({
		mode: "enter",
		select: { symbol: "NVDAUSDT", side: "short", execution: "market", confidence: 0.82, thesis: "ORB short" },
		exits: [],
		rationale: "ORB breakdown",
		waitFor: "",
	});
	const adjudicated = adjudicateUsEquityPlan(mockSnapshot, llmMarketReply);
	assert.equal(adjudicated.plan.select?.execution, "limit", "Adjudicator must upgrade ORB market selection to OR-edge GTX when restingLimitEnabled=true");
	assert.equal(adjudicated.plan.select?.limitPrice, 120.93);
	assert.equal(adjudicated.plan.select?.ttlMinutes, 45);

	// And when restingLimitEnabled=false (R0 IOC mode), market execution still works
	const iocSnapshot = { ...mockSnapshot, account: { ...mockSnapshot.account, restingLimitEnabled: false } };
	const iocAdj = adjudicateUsEquityPlan(iocSnapshot, llmMarketReply);
	assert.equal(iocAdj.plan.select?.execution, "market");

	// 2b. When enforceOrbGtx is active and LLM supplies a non-passive limitPrice, snap back to orbSuggestedLimit
	const llmBadLimitReply = JSON.stringify({
		mode: "enter",
		select: { symbol: "NVDAUSDT", side: "short", execution: "limit", limitPrice: 120.1, confidence: 0.82, thesis: "ORB short bad limit" },
		exits: [],
		rationale: "ORB breakdown",
		waitFor: "",
	});
	const snappedAdj = adjudicateUsEquityPlan(mockSnapshot, llmBadLimitReply);
	assert.equal(snappedAdj.plan.select?.execution, "limit");
	assert.equal(snappedAdj.plan.select?.limitPrice, 120.93, "enforceOrbGtx must fall back to orbSuggestedLimit when LLM limitPrice is non-passive");

	// 2c. Adjudicator must reject any snapshot where candidate.side conflicts with quantSignal.side
	const invertedSnapshot = {
		...mockSnapshot,
		candidates: [{ ...mockSnapshot.candidates[0], side: "long" }],
	};
	const llmInvertedReply = JSON.stringify({
		mode: "enter",
		select: { symbol: "NVDAUSDT", side: "long", execution: "market", confidence: 0.85, thesis: "inverted" },
		exits: [],
		rationale: "inverted",
		waitFor: "",
	});
	const invertedAdj = adjudicateUsEquityPlan(invertedSnapshot, llmInvertedReply);
	assert.equal(invertedAdj.plan.mode, "hold", "Inverted quantSignal side must be rejected");
	assert.ok(
		invertedAdj.rejectedReasons.some((r: string) => r.startsWith("quant_signal_side_conflict")),
		`Expected quant_signal_side_conflict, got ${JSON.stringify(invertedAdj.rejectedReasons)}`,
	);

	// 3. Verify midterm_4h_trend rejects floor-crash candle far below 1H EMA20 (like GOOGL 23:45)
	const crash1h = candles1h.slice(0, 64).map((b) => ({ ...b }));
	const lastNormal = crash1h[crash1h.length - 1];
	// Giant 3.5% crash bar that touched EMA20 at open then crashed to floor
	crash1h.push({
		t: lastNormal.t + 3_600_000,
		o: lastNormal.c + 0.5,
		h: lastNormal.c + 1.0,
		l: lastNormal.c * 0.96,
		c: lastNormal.c * 0.965,
		v: 5000,
	});
	const crashEval = evaluateUsEquityQuantSignals({
		symbol: "GOOGLUSDT",
		candles15m,
		candles1h: crash1h,
		enabledStrategies: ["midterm_4h_trend"],
		stopAtrMult: 1.8,
		takeProfitRMultiple: 2.2,
		tickSize: 0.01,
		nowMs: evalNow,
		session,
		benchmarkTrend: { spy: "bearish", qqq: "bearish" },
		spreadBps: 2,
		preFiltered: true,
	});
	assert.equal(crashEval.bestSignal, null, "midterm_4h_trend must reject giant floor-crash candle");

	// 4. Verify B1 (45m) & B2 (60m) backtest apply syncs RESTING_MAX_TTL_MINUTES
	const db = createClient({ url: `file:${dbFile}` });
	try {
		const { CREATE_TABLES_SQL } = await import("../../src/database/schema");
        await db.executeMultiple(CREATE_TABLES_SQL);
        await saveUsEquityBacktestRun(
			{
				id: "eqbt_b2_ttl_test",
				generatedAt: new Date().toISOString(),
				durationMs: 100,
				params: {
					label: "B2 Strict 60m",
					symbols: ["NVDAUSDT", "QQQUSDT"],
					enabledStrategies: ["orb_30m_regular"],
					days: 115,
					folds: 4,
					budgetUsdt: 300,
					riskPercent: 1.0,
					stopAtrMult: 1.8,
					takeProfitRMultiple: 2.2,
					breakevenRMultiple: 1.2,
					maxHoldingHours: 24,
					maxConcurrentPositions: 3,
					maxSectorPositions: 2,
					weekendGuardMode: "block_new",
					allowOvernightEntries: false,
					executionStyle: "gtx",
					gtxTtlMinutes: 60,
					preMarketGateMode: "strict",
				} as any,
				dataWindow: { startAt: new Date().toISOString(), endAt: new Date().toISOString(), interval: "15m", spyReturnPct: 1, qqqReturnPct: 1, cachedSymbols: 2, fetchedSymbols: 0 },
				summary: { initialEquity: 300, finalEquity: 345, totalTrades: 25, wins: 18, losses: 7, winRatePct: 72, profitFactor: 4.5, netPnlUsdt: 45, returnPct: 15, maxDrawdownPct: 1.4, calmarRatio: 30, positiveFolds: 3, totalFolds: 4 } as any,
				folds: [], bySymbol: [], byStrategy: [], equityCurve: [], trades: [],
			} as any,
			db,
		);
		// An old run without a resting limit cannot derive it from the position cap.
		process.env.TOKENIZED_STOCK_CONTRACT_RESTING_MAX_CONCURRENT = "1";
		const applied = await applyUsEquityBacktestToLive("eqbt_b2_ttl_test", { force: false }, db);
		assert.equal(await getRuntimeNumber("TOKENIZED_STOCK_CONTRACT_RESTING_MAX_TTL_MINUTES", 0), 60);
		assert(!applied.appliedKeys.includes("TOKENIZED_STOCK_CONTRACT_RESTING_MAX_CONCURRENT"));
		assert.equal(await getRuntimeNumber("TOKENIZED_STOCK_CONTRACT_RESTING_MAX_CONCURRENT", 1), 1);
	} finally {
		clearRuntimeConfigOverrides([
			"TOKENIZED_STOCK_CONTRACT_RESTING_MAX_TTL_MINUTES",
			"TOKENIZED_STOCK_CONTRACT_RESTING_MAX_CONCURRENT",
			"TOKENIZED_STOCK_CONTRACT_RESTING_LIMIT_ENABLED",
			"TOKENIZED_STOCK_CONTRACT_PREMARKET_GATE_MODE",
		]);
		db.close();
		try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
	}

	console.log("PASS: usEquityOrbRetestGtx.test.ts");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
