import assert from "node:assert/strict";
import "./helpers/safetyPreload.mjs";
import { ADVANCED_SETTINGS } from "../../src/config/advancedSettings";
import { RISK_PARAMS } from "../../src/config/riskParams";
import { bootstrapSchema } from "../../src/database/bootstrapSchema";
import { buildPortfolioSnapshot } from "../../src/portfolio/snapshot";
import { defaults as portfolioDefaults } from "../../src/portfolio/policy";
import { isPositionAutoManagePaused } from "../../src/quant/executionContext";
import { isMultiQuantOwnedPosition } from "../../src/quant/quantPositionOwnership";
import { quantDb } from "../../src/quant/storage";
import { QUICK_COPILOT_FIELDS } from "../../src/services/configQuickCopilot";
import { resolveManualTimeoutOverride } from "../../src/services/manualPositionOpsService";
import { runMidTerm4hTrendScan } from "../../src/services/midTermTrendEngine";
import {
	DEFAULT_US_EQUITY_ENABLED_STRATEGIES,
	getTokenizedStockContractSettings,
	isUsEquityThreeEngineStrategy,
} from "../../src/services/tokenizedStockContractConfig";
import { isTokenizedStockAutoManagePaused } from "../../src/services/tokenizedStockContractTradingService";
import { adjudicateUsEquityPlan } from "../../src/services/tokenizedStockPortfolioPlanner";
import {
	calculatePnlPercent,
	computeEmaLatest,
	computeMacdLatest,
	computeWilderAtr,
	computeWilderRsiSeries,
	normalizeBaseSymbol,
} from "../../src/utils/indicators";
import { getRuntimeNumber, setRuntimeConfigOverrides } from "../../src/utils/runtimeConfig";

async function main() {
	await bootstrapSchema(quantDb);

	// 1. Dynamic RISK_PARAMS hot-reload + setters (A1 regression) + getRuntimeNumber env fallback
	const prevLev = process.env.MAX_LEVERAGE;
	const prevPos = process.env.MAX_POSITIONS;
	const prevCustomNum = process.env.TEST_AUDIT_ENV_FALLBACK_NUM;
	try {
		process.env.MAX_LEVERAGE = "4";
		process.env.MAX_POSITIONS = "7";
		assert.equal(RISK_PARAMS.MAX_LEVERAGE, 4);
		assert.equal(RISK_PARAMS.MAX_POSITIONS, 7);

		// A1: setter must work in ESM strict mode without throwing TypeError
		(RISK_PARAMS as any).MAX_POSITIONS = 9;
		(RISK_PARAMS as any).MAX_LEVERAGE = 6;
		assert.equal(RISK_PARAMS.MAX_POSITIONS, 9);
		assert.equal(RISK_PARAMS.MAX_LEVERAGE, 6);
		assert.equal(process.env.MAX_POSITIONS, "9");
		assert.equal(process.env.MAX_LEVERAGE, "6");

		process.env.TEST_AUDIT_ENV_FALLBACK_NUM = "42.5";
		const resolved = await getRuntimeNumber("TEST_AUDIT_ENV_FALLBACK_NUM", 10);
		assert.equal(resolved, 42.5);
	} finally {
		if (prevLev === undefined) delete process.env.MAX_LEVERAGE;
		else process.env.MAX_LEVERAGE = prevLev;
		if (prevPos === undefined) delete process.env.MAX_POSITIONS;
		else process.env.MAX_POSITIONS = prevPos;
		if (prevCustomNum === undefined) delete process.env.TEST_AUDIT_ENV_FALLBACK_NUM;
		else process.env.TEST_AUDIT_ENV_FALLBACK_NUM = prevCustomNum;
	}

	// 2. Unified pauseAutoManage (A11 consistency) & multiQuant ownership fallback detection
	const noteMpTrueToFalse = JSON.stringify({
		manualProtection: { pauseAutoManage: true },
		manualTimeoutOverride: { pauseAutoManage: false },
	});
	assert.equal(isPositionAutoManagePaused(noteMpTrueToFalse), true);
	assert.equal(resolveManualTimeoutOverride(noteMpTrueToFalse, 36, Date.now()).pauseAutoManage, true);
	assert.equal(
		isPositionAutoManagePaused(JSON.stringify({ manualTimeoutOverride: { pauseAutoManage: true } })),
		true,
	);
	assert.equal(
		isPositionAutoManagePaused(JSON.stringify({ manualProtection: { pauseAutoManage: false } })),
		false,
	);
	assert.equal(
		isMultiQuantOwnedPosition({
			intent_note: JSON.stringify({ multiQuant: { strategy: "range_reversion" } }),
		}),
		true,
	);

	// 3. US Equity three-engine helpers, zero-value config parsing (A8), & strategyExits merge (A4)
	assert.deepEqual([...DEFAULT_US_EQUITY_ENABLED_STRATEGIES], [
		"xsec_momentum",
		"ibs_rsi2_daily",
		"crypto_proxy_zscore",
	]);
	assert.equal(isUsEquityThreeEngineStrategy("xsec_momentum"), true);
	assert.equal(isUsEquityThreeEngineStrategy("us_equity_quant:ibs_rsi2_daily"), true);
	assert.equal(isUsEquityThreeEngineStrategy("crypto_proxy_zscore"), true);
	assert.equal(isUsEquityThreeEngineStrategy("trend_pullback"), false);
	assert.equal(
		isTokenizedStockAutoManagePaused({
			metadata: { manualProtection: { pauseAutoManage: true } },
		}),
		true,
	);
	assert.equal(
		isTokenizedStockAutoManagePaused({
			metadata: { manualTimeoutOverride: { pauseAutoManage: true } },
		}),
		true,
	);
	assert.equal(isTokenizedStockAutoManagePaused({ metadata: {} }), false);

	const prevBe = process.env.TOKENIZED_STOCK_CONTRACT_BREAKEVEN_R_MULTIPLE;
	try {
		process.env.TOKENIZED_STOCK_CONTRACT_BREAKEVEN_R_MULTIPLE = "0";
		setRuntimeConfigOverrides({ TOKENIZED_STOCK_CONTRACT_BREAKEVEN_R_MULTIPLE: "0" });
		const eqSettings = await getTokenizedStockContractSettings();
		assert.equal(eqSettings.breakevenRMultiple, 0, "A8: legitimate 0 must not be swallowed by || fallback");
	} finally {
		if (prevBe === undefined) delete process.env.TOKENIZED_STOCK_CONTRACT_BREAKEVEN_R_MULTIPLE;
		else process.env.TOKENIZED_STOCK_CONTRACT_BREAKEVEN_R_MULTIPLE = prevBe;
		setRuntimeConfigOverrides({ TOKENIZED_STOCK_CONTRACT_BREAKEVEN_R_MULTIPLE: prevBe ?? "1.2" });
	}

	// A4: quant_ai mode must merge mandatory strategyExits even when LLM returns exits: []
	const adj = adjudicateUsEquityPlan(
		{
			cycleId: "c1",
			asOf: Date.now(),
			asOfIso: new Date().toISOString(),
			environment: "binance:live:test",
			executionMode: "live",
			decisionMode: "quant_ai",
			session: { session: "regular", label: "常规盘", dayOfWeek: 2, minutesOfDay: 660, isTradingDay: true } as any,
			sessionRisk: { allowNewEntries: true, minConfidence: 0.65, maxSpreadBps: 25, sizeMultiplier: 1 } as any,
			benchmarks: {} as any,
			account: {
				openCount: 1,
				restingCount: 0,
				maxConcurrentPositions: 3,
				restingLimitEnabled: true,
				restingMaxConcurrent: 2,
				restingMaxTtlMinutes: 60,
				restingMaxDistancePct: 3,
			} as any,
			blocks: [],
			holdings: [
				{
					positionId: "pos-ibs-1",
					symbol: "NVDAUSDT",
					contract: "NVDA_USDT",
					side: "long",
					externalObserveOnly: false,
					autoManagePaused: false,
				} as any,
				{
					positionId: "pos-ext-2",
					symbol: "TSLAUSDT",
					contract: "TSLA_USDT",
					side: "long",
					externalObserveOnly: true,
					autoManagePaused: true,
				} as any,
			],
			restingOrders: [],
			candidates: [],
			strategyExits: [
				{ positionId: "pos-ibs-1", action: "close", percent: 100, reason: "IBS 破前高退出" },
				{ positionId: "pos-ext-2", action: "close", percent: 100, reason: "外部仓应被拦截" },
			],
		} as any,
		JSON.stringify({ mode: "hold", exits: [], rationale: "模型选择观望" }),
	);
	assert.equal(adj.plan.mode, "manage");
	assert.equal(adj.plan.exits.length, 1);
	assert.equal(adj.plan.exits[0].positionId, "pos-ibs-1");

	// 4. Portfolio snapshot does NOT lock out crypto AI when an external US equity position has no stop
	const now = Date.UTC(2026, 11, 19, 10, 0, 0);
	const hourly = Array.from({ length: 80 }, (_, i) => {
		const c = 100 + i * 0.05;
		return {
			t: now - (80 - i) * 3_600_000,
			o: c - 0.1,
			h: c + 0.5,
			l: c - 0.5,
			c,
			v: 1000,
		};
	});
	const snap = await buildPortfolioSnapshot({
		environment: "binance:live:test",
		epoch: "ep1",
		cycle: "cyc1",
		asOf: now,
		policy: { ...portfolioDefaults, mode: "shadow" },
		account: {
			asOf: now,
			equity: 1000,
			wallet: 1000,
			available: 900,
			dailyLoss: 0,
			remainingLoss: null,
			blocked: false,
			warn: false,
			maxPositions: 5,
			aiSlots: 2,
			aiLeverage: 2,
			held: 1,
			reserved: 0,
			aiHeld: 0,
			aiReserved: 0,
		},
		allowed: ["BTC"],
		holdings: [
			{
				uid: "equity:ext-1",
				symbol: "NVDA",
				owner: "equity_perp",
				side: "long",
				strategy: "us_equity_perp",
				quantity: 1,
				entry: 120,
				mark: 121,
				stop: null,
				risk: 121,
				notional: 121,
				protected: false,
				externalObserveOnly: true,
				fingerprint: "equity:ext-1:1",
				profile: "us_equity_perp",
				canExit: false,
			},
		],
		orders: [],
		markets: [
			{
				symbol: "BTC",
				hourly,
				observedAt: now,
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
			},
		],
		blocks: [],
		events: [],
	});
	assert.equal(snap.blocks.includes("unverified_position"), false);

	// 5. 4H trend scan honors global TRADING_LOOPS_ENABLED gate (allowNewEntries: false)
	const scanBlocked = await runMidTerm4hTrendScan({
		now,
		allowNewEntries: false,
		client: {
			getPositions: async () => [],
		} as any,
	});
	assert.equal(scanBlocked.skipped, true);
	assert.equal(scanBlocked.reason, "trading_loops_disabled");

	// 6. Aligned single-source config defaults
	const pureExitCfg = ADVANCED_SETTINGS.find((s) => s.key === "QUANT_RANGE_PURE_EXIT_ENABLED");
	const cacheConcCfg = ADVANCED_SETTINGS.find((s) => s.key === "MARKET_CACHE_MAX_CONCURRENCY");
	const cacheIntCfg = ADVANCED_SETTINGS.find((s) => s.key === "MARKET_CACHE_MIN_FETCH_INTERVAL_MS");
	const clearAlertsCfg = ADVANCED_SETTINGS.find((s) => s.key === "CLEAR_ALL_ALERTS_ON_START");
	assert.equal(pureExitCfg?.defaultValue, "true");
	assert.equal(cacheConcCfg?.defaultValue, "3");
	assert.equal(cacheIntCfg?.defaultValue, "300");
	assert.equal(clearAlertsCfg?.defaultValue, "false");

	const quickMaxPos = QUICK_COPILOT_FIELDS.find((f) => f.key === "MAX_POSITIONS");
	const quickStrategy = QUICK_COPILOT_FIELDS.find((f) => f.key === "TRADING_STRATEGY");
	const quickInterval = QUICK_COPILOT_FIELDS.find((f) => f.key === "TRADING_INTERVAL_MINUTES");
	assert.equal(quickMaxPos?.defaultValue, "5");
	assert.equal(quickStrategy?.defaultValue, "ai-autonomous");
	assert(quickStrategy?.options?.includes("ai-autonomous"));
	assert.equal(quickInterval?.defaultValue, "20");

	// 7. D2: Unified indicator & symbol math library + Infinity/NaN guards
	assert.equal(normalizeBaseSymbol("BTC-USDT-SWAP"), "BTC");
	assert.equal(normalizeBaseSymbol("eth_usdt"), "ETH");
	assert.equal(calculatePnlPercent(100, 105, "long", 3), 15);
	assert.equal(calculatePnlPercent(100, 95, "short", 2), 10);
	assert.equal(calculatePnlPercent(Number.POSITIVE_INFINITY, 100, "long", 2), 0);
	assert.equal(calculatePnlPercent(100, 105, " long ", 2), 10);
	assert(Math.abs((computeEmaLatest([10, 11, 12, 13, 14], 3) ?? 0) - 13) < 0.5);
	const rsi = computeWilderRsiSeries([10, 11, 12, 13, 14, 15], 2);
	assert.equal(rsi[rsi.length - 1], 100);
	const rsiWithNan = computeWilderRsiSeries([10, Number.NaN, 12, 13], 2);
	assert.equal(rsiWithNan[rsiWithNan.length - 1], null);
	assert((computeWilderAtr(hourly.map((b) => ({ h: b.h, l: b.l, c: b.c })), 14) ?? 0) > 0);
	assert(computeMacdLatest(hourly.map((b) => b.c)) > 0);

	// 8. Pre-release review regression: finiteNumber rejects ""/null (no silent 0 overwrite) & 3-engine diagnostics
	const { normalizeTokenizedStockContractConfigPayload } = await import("../../src/services/tokenizedStockContractConfig");
	const normCfg = normalizeTokenizedStockContractConfigPayload({
		maxSymbolMarginPct: "",
		maxTotalMarginPct: null,
		breakevenRMultiple: "   ",
		riskPercent: "",
	});
	assert(normCfg.maxSymbolMarginPct > 0, "Empty string must fall back to default maxSymbolMarginPct, not 0");
	assert(normCfg.maxTotalMarginPct > 0, "Null must fall back to default maxTotalMarginPct, not 0");
	assert(normCfg.breakevenRMultiple > 0, "Whitespace must fall back to default breakevenRMultiple, not 0");
	assert(normCfg.riskPercent >= 0.5, "Empty string must fall back to default riskPercent");
	const normZeroBe = normalizeTokenizedStockContractConfigPayload({ breakevenRMultiple: "0" });
	assert.equal(normZeroBe.breakevenRMultiple, 0, "Explicit numeric '0' must still be preserved");

	const { evaluateUsEquityQuantSignals } = await import("../../src/services/usEquityQuantEngine");
	const threeDiag = evaluateUsEquityQuantSignals({
		symbol: "NVDAUSDT",
		candles15m: [],
		candles1h: [],
		enabledStrategies: ["ibs_rsi2_daily", "orb_30m_regular"],
		stopAtrMult: 2,
		takeProfitRMultiple: 2.5,
		nowMs: now,
		session: { session: "regular", label: "regular" } as any,
		benchmarkTrend: { spy: "bullish", qqq: "bullish" },
	});
	assert.equal(threeDiag.diagnostics.find((d) => d.strategy === "ibs_rsi2_daily")?.enabled, true);
	assert.equal(threeDiag.diagnostics.find((d) => d.strategy === "orb_30m_regular")?.enabled, false);

	console.log("PASS auditGovernanceRegression.test.ts");
}

main().catch((err) => {
	console.error("FAIL auditGovernanceRegression.test.ts:", err);
	process.exit(1);
});
