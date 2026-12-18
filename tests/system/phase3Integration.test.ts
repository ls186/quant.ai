import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { createDecisionDispatchRoutes } from "../../src/api/decisionDispatchRoutes";
import { diagnoseQuantLabResult } from "../../src/backtesting/quantLabLlm";
import { bootstrapSchema } from "../../src/database/bootstrapSchema";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { capturePortfolio } from "../../src/portfolio/capture";
import { baseline } from "../../src/portfolio/planner";
import { defaults } from "../../src/portfolio/policy";
import { evaluatePortfolio } from "../../src/portfolio/runtime";
import { buildPortfolioSnapshot } from "../../src/portfolio/snapshot";
import { initPortfolio, saveConfiguration } from "../../src/portfolio/store";
import {
	quantHoldingHours,
	resolvePositionMonitorOwnership,
} from "../../src/quant/executionContext";
import { evaluateMidTerm4hPartialTpPlan } from "../../src/quant/rangeAdaptiveExit";
import { createCounterfactualSettlementScheduler } from "../../src/scheduler/counterfactualSettlementScheduler";
import { syncTightenedStopToManualProtectionNote } from "../../src/scheduler/partialProfitMonitor";
import {
	buildOptionsExpiryProfile,
	computeMaxPain,
	interpolateIv25,
	readOptionsMacroContext,
} from "../../src/services/optionsMacroService";
import { filterOutTokenizedStockExchangePositions } from "../../src/services/tokenizedStockOrderOwnership";

// ---------------------------------------------------------------------------
// 1. 4H live evaluateMidTerm4hPartialTpPlan postTp1StopMode tests
// ---------------------------------------------------------------------------
{
	const baseInput = {
		side: "long" as const,
		entryPrice: 100,
		currentPrice: 111, // +2.2R (1R = 5)
		currentStopLoss: 95,
		alreadyClosedPercent: 0,
		quantity: 1,
	};

	const be = evaluateMidTerm4hPartialTpPlan({
		...baseInput,
		postTp1StopMode: "breakeven",
	});
	assert.equal(be.triggered, true);
	assert(
		be.breakevenStopPrice !== null &&
			Math.abs(be.breakevenStopPrice - 100.15) < 1e-6,
	);

	const halfRisk = evaluateMidTerm4hPartialTpPlan({
		...baseInput,
		postTp1StopMode: "half_risk",
	});
	assert.equal(halfRisk.triggered, true);
	assert(
		halfRisk.breakevenStopPrice !== null &&
			Math.abs(halfRisk.breakevenStopPrice - 97.5) < 1e-6,
	);

	// Monotonic tightening guard: if current stop is already tighter than -0.5R, never loosen it.
	const alreadyTight = evaluateMidTerm4hPartialTpPlan({
		...baseInput,
		intentNote: JSON.stringify({ midTermTrend4h: { stopPct: 0.05 } }),
		currentStopLoss: 99,
		postTp1StopMode: "half_risk",
	});
	assert.equal(alreadyTight.triggered, true);
	assert.equal(alreadyTight.breakevenStopPrice, null);

	const keepInitial = evaluateMidTerm4hPartialTpPlan({
		...baseInput,
		postTp1StopMode: "keep_initial",
	});
	assert.equal(keepInitial.triggered, true);
	assert.equal(keepInitial.breakevenStopPrice, null);
}

// ---------------------------------------------------------------------------
// 2. Options macro math & transport + snapshot freshness gate tests
// ---------------------------------------------------------------------------
{
	const maxPain = computeMaxPain(
		new Map([
			[90000, 10],
			[100000, 50],
			[110000, 20],
		]),
		new Map([
			[90000, 30],
			[100000, 40],
			[110000, 5],
		]),
	);
	assert.equal(maxPain, 100000);

	const iv25 = interpolateIv25([
		[0.15, 0.6],
		[0.35, 0.5],
	]);
	assert(iv25 !== null && Math.abs(iv25 - 0.55) < 1e-9);
	assert.equal(interpolateIv25([[0.35, 0.5]]), null); // no extrapolation

	const nowMs = Date.UTC(2026, 3, 20, 12);
	const expiryMs = nowMs + 48 * 3_600_000;
	const profile = buildOptionsExpiryProfile({
		underlying: "BTC",
		expiry: "260422",
		expiryMs,
		nowMs,
		indexPrice: 100000,
		oiRows: [
			{ symbol: "BTC-260422-95000-P", sumOpenInterest: "120" },
			{ symbol: "BTC-260422-100000-C", sumOpenInterest: "80" },
			{ symbol: "BTC-260422-100000-P", sumOpenInterest: "90" },
			{ symbol: "BTC-260422-105000-C", sumOpenInterest: "150" },
		],
		markRows: [
			{
				symbol: "BTC-260422-95000-P",
				markIV: "0.62",
				delta: "-0.25",
				gamma: "0.0001",
			},
			{
				symbol: "BTC-260422-100000-C",
				markIV: "0.52",
				delta: "0.50",
				gamma: "0.0003",
			},
			{
				symbol: "BTC-260422-100000-P",
				markIV: "0.54",
				delta: "-0.50",
				gamma: "0.0003",
			},
			{
				symbol: "BTC-260422-105000-C",
				markIV: "0.58",
				delta: "0.25",
				gamma: "0.0001",
			},
		],
	});
	assert.equal(profile.callWall, 105000);
	assert.equal(profile.putWall, 95000);
	assert.equal(profile.atmStrike, 100000);
	assert.equal(profile.atmIv, 0.53);
	assert.equal(profile.rr25, -0.04); // 0.58 - 0.62
	assert.equal(profile.gammaPeakStrike, 100000);
	assert.equal(profile.maxPain, 100000);

	// Mock transport end-to-end fetch
	const mockFetch: typeof fetch = async (input) => {
		const url = String(input);
		if (url.includes("/exchangeInfo")) {
			return Response.json({
				optionSymbols: [
					{ symbol: "BTC-260422-100000-C", expiryDate: expiryMs },
					{ symbol: "ETH-260422-3000-C", expiryDate: expiryMs },
				],
			});
		}
		if (url.includes("/mark")) {
			return Response.json([
				{
					symbol: "BTC-260422-100000-C",
					markIV: "0.52",
					delta: "0.50",
					gamma: "0.0003",
				},
				{
					symbol: "BTC-260422-100000-P",
					markIV: "0.54",
					delta: "-0.50",
					gamma: "0.0003",
				},
			]);
		}
		if (url.includes("/index")) {
			return Response.json({
				indexPrice: url.includes("BTC") ? "100000" : "3000",
			});
		}
		return Response.json([
			{ symbol: "BTC-260422-100000-C", sumOpenInterest: "80" },
			{ symbol: "BTC-260422-100000-P", sumOpenInterest: "90" },
		]);
	};
	const macro = await readOptionsMacroContext({
		now: nowMs,
		forceRefresh: true,
		transport: mockFetch,
	});
	assert(macro?.btc?.nearestExpiry?.atmIv === 0.53);

	// Freshness gate in buildPortfolioSnapshot: fresh macro included, stale (>5m) dropped.
	const hourly = Array.from({ length: 80 }, (_, i) => {
		const c = 100 + i * 0.05;
		return {
			t: nowMs - (80 - i) * 3_600_000,
			o: c,
			h: c + 1,
			l: c - 1,
			c,
			v: 100,
		};
	});
	const baseSnapInput = {
		environment: "test",
		epoch: "e1",
		cycle: "c1",
		asOf: nowMs,
		policy: { ...defaults, mode: "shadow" as const },
		account: {
			basis: "exchange_equity",
			asOf: nowMs,
			equity: 500,
			wallet: 500,
			available: 450,
			dailyLoss: 0,
			remainingLoss: null,
			blocked: false,
			warn: false,
			maxPositions: 3,
			aiSlots: 2,
			aiLeverage: 2,
			held: 0,
			reserved: 0,
			aiHeld: 0,
			aiReserved: 0,
		},
		allowed: ["BTC", "ETH"],
		holdings: [],
		orders: [],
		markets: ["BTC", "ETH"].map((symbol) => ({
			symbol,
			hourly,
			observedAt: nowMs,
			bid: 103.9,
			ask: 104,
			buyCapacity: 10000,
			sellCapacity: 10000,
			tick: 0.01,
			step: 0.001,
			min: 0.001,
			max: 100,
			multiplier: 1,
			minNotional: 5,
			funding: 0,
			openInterest: 100,
		})),
		blocks: [],
		events: [],
	};
	const freshSnap = await buildPortfolioSnapshot({
		...baseSnapInput,
		optionsMacro: macro,
	});
	assert(freshSnap.optionsMacro?.btc?.nearestExpiry?.atmIv === 0.53);

	assert(macro);
	const staleSnap = await buildPortfolioSnapshot({
		...baseSnapInput,
		optionsMacro: { ...macro, observedAtMs: nowMs - 400_000 },
	});
	assert.equal(staleSnap.optionsMacro, undefined);
}

// ---------------------------------------------------------------------------
// 3. Counterfactual settlement scheduler + API endpoint + PUT toggle tests
// ---------------------------------------------------------------------------
{
	const db = createClient({
		url: `file:${join(mkdtempSync(join(tmpdir(), "phase3-cf-")), "test.db").replaceAll("\\", "/")}`,
	});
	const t0 = Date.UTC(2026, 3, 10, 12);
	const tSettled = t0 + 26 * 3_600_000;
	try {
		await db.executeMultiple(CREATE_TABLES_SQL);
		await bootstrapSchema(db);
		await initPortfolio(db);
		const config = await saveConfiguration(db, { ...defaults, mode: "shadow" });
		const client = {
			getPositions: async () => [],
			getPendingOrderRisk: async () => [],
			getFuturesAccount: async () => ({ total: 500, available: 450 }),
			getFuturesCandles: async (symbol: string) =>
				Array.from({ length: 80 }, (_, i) => {
					const c = 100 + (i - 79) * (symbol.startsWith("SOL") ? 0.06 : 0.01);
					return {
						t: t0 - (80 - i) * 3_600_000,
						o: c,
						h: c + 1,
						l: c - 1,
						c,
						v: 100,
					};
				}),
			getOrderBook: async () => ({
				bids: [{ p: 99.99, s: 10 }],
				asks: [{ p: 100, s: 10 }],
			}),
			getContractInfo: async () => ({
				priceTick: 0.01,
				lotSize: 0.001,
				orderSizeMin: 0.001,
				orderSizeMax: 100,
				quantoMultiplier: 1,
				minNotional: 5,
			}),
			getOpenInterest: async () => ({ openInterest: 50 }),
			getFundingRate: async () => ({ r: 0 }),
		};
		const snap = await capturePortfolio({
			db,
			client: client as unknown as Parameters<
				typeof capturePortfolio
			>[0]["client"],
			...config,
			cycle: "p3-cycle-1",
			allowed: ["BTC", "ETH", "SOL"],
			now: () => t0,
			eventRisk: async () => ({ blocked: false, reasons: [] }),
			risk: () =>
				({
					status: "verified",
					basis: "exchange_equity",
					currentEquity: 500,
					remainingLossCapacity: null,
					blockNew: false,
					warn: false,
					observedAt: new Date(t0).toISOString(),
				}) as unknown as ReturnType<
					NonNullable<Parameters<typeof capturePortfolio>[0]["risk"]>
				>,
		});
		await evaluatePortfolio(db, snap, {
			now: () => t0,
			assertCurrent: async () => {},
			complete: async () => ({
				text: JSON.stringify(baseline(snap)),
				model: "fixture",
				usage: {},
			}),
		});

		const scheduler = createCounterfactualSettlementScheduler(db, {
			now: () => tSettled,
			loadFutureCandles: async (_sym, afterMs) => [
				{
					open: 100,
					high: 100.5,
					low: 94,
					close: 95,
					timestampMs: afterMs + 3_600_000,
				},
			],
		});
		scheduler.start();
		try {
			await scheduler.trigger();
		} finally {
			scheduler.stop();
		}

		const app = createDecisionDispatchRoutes(
			(c) =>
				c.req.header("authorization") === "ok"
					? undefined
					: c.text("denied", 401),
			db,
		);
		const headers = {
			authorization: "ok",
			"content-type": "application/json",
		};
		const cfResp = await app.request("/portfolio/counterfactual-cases", {
			headers,
		});
		assert.equal(cfResp.status, 200);
		const cfBody = (await cfResp.json()) as {
			success: boolean;
			activeCount: number;
			recent: unknown[];
		};
		assert.equal(cfBody.success, true);
		assert(cfBody.activeCount >= 1);
		assert(cfBody.recent.length >= 1);

		// Verify PUT /portfolio persists counterfactualRecall toggle cleanly.
		const putResp = await app.request("/portfolio", {
			method: "PUT",
			headers,
			body: JSON.stringify({
				epoch: config.epoch,
				policy: { ...config.policy, counterfactualRecall: true },
			}),
		});
		assert.equal(putResp.status, 200);
		const putBody = (await putResp.json()) as {
			policy: { counterfactualRecall?: boolean };
		};
		assert.equal(putBody.policy.counterfactualRecall, true);
	} finally {
		db.close();
	}
}

// ---------------------------------------------------------------------------
// 4. High-risk audit fix regressions (Keltner 336h, multi-quant ownership,
//    exchange_manual stop sync, unregistered US equity filtering)
// ---------------------------------------------------------------------------
{
	// 4.1 4H Keltner 336h horizon must not be truncated to 168h medium_term fallback.
	assert.equal(
		quantHoldingHours(
			JSON.stringify({
				midTermTrend4h: {
					strategy: "midterm_4h_keltner_trail",
					maxHoldingHours: 336,
				},
			}),
			168,
		),
		336,
	);
	// 15m multi-quant horizon remains strictly capped by fallback.
	assert.equal(
		quantHoldingHours(
			JSON.stringify({ multiQuant: { maxHoldingHours: 2 } }),
			4,
		),
		2,
	);

	// 4.2 Non-range multi-quant positions with frozen exitPolicy are isolated from general monitors.
	const frozenPolicy = {
		stopPrice: 98,
		targetPrice: 105,
		maxHoldingHours: 4,
	};
	for (const strat of [
		"trend_pullback",
		"volatility_breakout",
		"minute_scalp",
	]) {
		const own = resolvePositionMonitorOwnership({
			pureRangeExitEnabled: false,
			openedStrategy: `multi_quant:${strat}:v1`,
			intentNote: JSON.stringify({
				multiQuant: { strategy: strat, exitPolicy: frozenPolicy },
			}),
		});
		assert.equal(own.owner, "quant_15m_pure");
		assert.equal(own.allowGeneralPartialProfit, false);
		assert.equal(own.allowTrailingStop, false);
		assert.equal(own.allowDynamicAdjust, false);
		assert.equal(own.allowGeneralSoftStopLoss, false);
	}
	// range_reversion still respects pureRangeExitEnabled toggle.
	const rangeOff = resolvePositionMonitorOwnership({
		pureRangeExitEnabled: false,
		openedStrategy: "multi_quant:range_reversion:v1",
		intentNote: JSON.stringify({
			multiQuant: { strategy: "range_reversion", exitPolicy: frozenPolicy },
		}),
	});
	assert.equal(rangeOff.owner, "general");

	// 4.3 syncTightenedStopToManualProtectionNote updates stale exchange_manual stop monotonically.
	const noteWithManual = JSON.stringify({
		midTermTrend4h: { strategy: "midterm_4h_ema20_gtx", stopPct: 0.05 },
		manualProtection: { source: "exchange_manual", stopLoss: 95 },
	});
	const tightened = syncTightenedStopToManualProtectionNote(
		noteWithManual,
		"long",
		97.5,
	);
	assert(tightened !== null);
	assert.equal(JSON.parse(tightened).manualProtection.stopLoss, 97.5);
	// Never loosen stop.
	assert.equal(
		syncTightenedStopToManualProtectionNote(noteWithManual, "long", 94),
		null,
	);

	// 4.4 Unregistered US equity perp contracts are filtered out even with empty local DB.
	const emptyDb = createClient({ url: "file::memory:" });
	try {
		const filtered = await filterOutTokenizedStockExchangePositions(
			emptyDb,
			"binance:live",
			[
				{ contract: "NVDA_USDT", size: "1", positionSide: "LONG" },
				{ contract: "BTC_USDT", size: "0.1", positionSide: "LONG" },
			],
		);
		assert.deepEqual(
			filtered.map((p) => p.contract),
			["BTC_USDT"],
		);
	} finally {
		emptyDb.close();
	}
}

// ---------------------------------------------------------------------------
// 5. Quant Lab LLM diagnosis: reasoning-model token headroom + JSON mode
// ---------------------------------------------------------------------------
{
	const mockResult = {
		runId: "test-run-1",
		createdAt: new Date().toISOString(),
		config: {
			strategy: "midterm_4h_dual_trend",
			symbols: ["ETH", "SOL"],
			days: 365,
			initialEquity: 300,
			riskPercent: 1,
			maxConcurrent: 3,
			folds: 4,
			tpRMultiple: 4,
			postTp1StopMode: "half_risk",
		},
		dataWindow: { startIso: "2025-01-01", endIso: "2026-01-01", days: 365 },
		summary: {
			trades: 95,
			wins: 45,
			losses: 50,
			winRatePct: 47.4,
			netPnlUsdt: 518.57,
			returnPct: 172.9,
			profitFactor: 1.77,
			maxDrawdownPct: 9.1,
			maxDrawdownUsdt: 50.78,
			positiveFolds: 4,
			totalFolds: 4,
			tripleBarrier: {
				totalTrades: 95,
				tpHits: 40,
				slHits: 45,
				timeHits: 10,
				avgMfeR: 2.3,
				avgMaeR: -0.7,
				avgRealizedR: 0.65,
				avgExitEfficiency: 0.61,
				prematureExitRate: 0.459,
			},
		},
		folds: [],
		bySymbol: [],
		equityCurve: [],
		recentTrades: [],
	} as any;

	// 5.1 Sends max_tokens >= 4096, response_format=json_object, and tripleBarrier in prompt
	const requests: any[] = [];
	const okDiag = await diagnoseQuantLabResult(mockResult, {
		llmConfig: {
			apiKey: "test-key",
			baseUrl: "https://api.deepseek.com",
			modelName: "deepseek-flash",
		},
		fetchImpl: (async (_url: any, init: any) => {
			requests.push(JSON.parse(String(init.body)));
			return new Response(
				JSON.stringify({
					choices: [
						{
							finish_reason: "stop",
							message: {
								content: JSON.stringify({
									verdict: "pass",
									headline: "策略稳健通过",
									overfitRisk: "low",
									overfitReason: "多折全正",
									strengths: ["回撤可控"],
									weaknesses: ["过早止盈率偏高"],
									experiments: [
										{
											title: "测试保留原止损",
											hypothesis: "降低过早止盈率",
											patch: { postTp1StopMode: "keep_initial" },
										},
									],
								}),
							},
						},
					],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as any,
	});
	assert.equal(okDiag.source, "llm");
	assert.equal(okDiag.verdict, "pass");
	assert.equal(okDiag.experiments[0]?.resolvedConfig.postTp1StopMode, "keep_initial");
	assert(requests[0].max_tokens >= 4096);
	assert.deepEqual(requests[0].response_format, { type: "json_object" });
	assert(String(requests[0].messages[1].content).includes("prematureExitRate"));

	// 5.2 Gracefully retries without response_format if provider rejects it with HTTP 400
	let calls = 0;
	const retryDiag = await diagnoseQuantLabResult(mockResult, {
		llmConfig: {
			apiKey: "test-key",
			baseUrl: "https://example.invalid/v1",
			modelName: "custom-model",
		},
		fetchImpl: (async (_url: any, init: any) => {
			calls += 1;
			const body = JSON.parse(String(init.body));
			if (calls === 1) {
				assert.deepEqual(body.response_format, { type: "json_object" });
				return new Response("response_format json_object is not supported", { status: 400 });
			}
			assert.equal(body.response_format, undefined);
			return new Response(
				JSON.stringify({
					choices: [
						{
							finish_reason: "stop",
							message: {
								content: JSON.stringify({
									verdict: "caution",
									headline: "兼容降级成功",
									overfitRisk: "medium",
									overfitReason: "需更多样本",
									strengths: [],
									weaknesses: [],
									experiments: [],
								}),
							},
						},
					],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as any,
	});
	assert.equal(calls, 2);
	assert.equal(retryDiag.source, "llm");

	// 5.3 Clear truncation warning if finish_reason=length exhausts reasoning_tokens
	const truncDiag = await diagnoseQuantLabResult(mockResult, {
		llmConfig: {
			apiKey: "test-key",
			baseUrl: "https://api.deepseek.com",
			modelName: "deepseek-flash",
		},
		fetchImpl: (async () =>
			new Response(
				JSON.stringify({
					choices: [{ finish_reason: "length", message: { content: "" } }],
					usage: { completion_tokens_details: { reasoning_tokens: 4096 } },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			)) as any,
	});
	assert.equal(truncDiag.source, "fallback");
	assert(String(truncDiag.warning || "").includes("长度上限被截断"));
}

console.log("PASS phase3Integration.test.ts");
