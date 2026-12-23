import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

async function main() {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "quant-dust-apply-"));
	const dbFile = path.join(tmpDir, "test.db");
	process.env.DATABASE_URL = `file:${dbFile}`;

	const { addOrderQuantities, snapOrderQuantityToLot } = await import("../../src/utils/orderUtils");
	const { calculateCloseSizePlan } = await import("../../src/utils/closeSizePlan");
	const { createClient } = await import("../../src/database/runtimeClient");
	const {
		clearRuntimeConfigOverrides,
		getRuntimeNumber,
		getRuntimeString,
		setRuntimeConfigOverrides,
	} = await import("../../src/utils/runtimeConfig");
	const { initQuantLabStorage } = await import("../../src/backtesting/quantLabBacktester");
	const { previewQuantLabApply, applyQuantLabRunToLive } = await import("../../src/backtesting/quantLabApply");
	const {
		saveUsEquityBacktestRun,
		previewUsEquityBacktestApply,
		applyUsEquityBacktestToLive,
	} = await import("../../src/services/usEquityBacktestLabService");
	const {
		selectUnrecordedTokenizedCloseFills,
		computeTokenizedClosePnl,
	} = await import("../../src/services/tokenizedStockContractTradingService");

	// 1. Exact decimal multi-fill addition & IEEE-754 drift snapping
	assert.equal(addOrderQuantities([0.04, 0.3]), 0.34, "0.04 + 0.30 must equal exact 0.34");
	assert.equal(addOrderQuantities([0.1, 0.2, 0.29]), 0.59, "0.1 + 0.2 + 0.29 must equal exact 0.59");
	assert.equal(snapOrderQuantityToLot(0.33999999999999997, 0.01), 0.34);
	assert.equal(snapOrderQuantityToLot(0.00999999999999997, 0.01), 0.01);
	assert.equal(snapOrderQuantityToLot(0.5900000000000001, 0.01), 0.59);
	assert.equal(snapOrderQuantityToLot(0.004, 0.01), 0.004, "genuine sub-lot dust must not round up");
	assert.equal(snapOrderQuantityToLot(0.0099, 0.01), 0.0099, "non-epsilon sub-lot quantity must not round up");

	// 2. Close size plans for drifted positions (GOOGL 0.34 -> 0.00999999999999997 & NVDA 0.5900000000000001)
	const planGooglOrig = calculateCloseSizePlan({
		quantity: 0.33999999999999997,
		percentage: 100,
		lotSize: 0.01,
		minSize: 0.01,
	});
	assert.equal(planGooglOrig.closeSize, 0.34);
	assert.equal(planGooglOrig.remainingSize, 0);
	assert.equal(planGooglOrig.isFullClose, true);

	const planGooglResidual = calculateCloseSizePlan({
		quantity: 0.00999999999999997,
		percentage: 100,
		lotSize: 0.01,
		minSize: 0.01,
	});
	assert.equal(planGooglResidual.closeSize, 0.01);
	assert.equal(planGooglResidual.remainingSize, 0);
	assert.equal(planGooglResidual.isFullClose, true);

	const planNvda = calculateCloseSizePlan({
		quantity: 0.5900000000000001,
		percentage: 100,
		lotSize: 0.01,
		minSize: 0.01,
	});
	assert.equal(planNvda.closeSize, 0.59);
	assert.equal(planNvda.remainingSize, 0);
	assert.equal(planNvda.isFullClose, true);

	const planGenuineSubLot = calculateCloseSizePlan({
		quantity: 0.004,
		percentage: 100,
		lotSize: 0.01,
		minSize: 0.01,
	});
	assert.equal(planGenuineSubLot.closeSize, 0.004);
	assert.equal(planGenuineSubLot.isFullClose, true);

	// 3. Quant Lab Apply: must sync overrides/env/lowercase enum and clear diffs on re-preview
	const db = createClient({ url: `file:${dbFile}` });
	try {
		setRuntimeConfigOverrides({
			MIDTERM_4H_FUNDING_FILTER_MODE: "off",
			MIDTERM_4H_KELTNER_MULT: "2.0",
			MIDTERM_4H_KELTNER_MAX_EXT_ATR: "1.2",
			MIDTERM_4H_KELTNER_MAX_48H_MOVE_PCT: "0",
			MIDTERM_4H_KELTNER_ENABLED: "false",
		});
		const quantRunId = "ql_regression_dual4h";
		const quantResult = {
			id: quantRunId,
			generatedAt: new Date().toISOString(),
			durationMs: 120,
			config: {
				strategy: "midterm_4h_dual_trend",
				label: "Dual-4H Regression",
				symbols: ["ETH", "SOL", "BNB", "XRP", "DOGE", "ADA", "ZEC"],
				days: 365,
				initialEquity: 1000,
				riskPercent: 1.0,
				maxConcurrent: 4,
				maxSameSide: 3,
				keltnerMult: 2.2,
				keltnerTrailAtr: 2.8,
				keltnerMaxExtAtr: 0.6,
				keltnerMax48hMovePct: 10,
				fundingFilterMode: "z_block",
				applyRealFunding: true,
				minAdx: 22,
				minEr: 0.25,
				slAtrMult: 2.5,
				tpRMultiple: 3.0,
				ttlHours: 12,
				maxHourAdx: 22,
				rsi14Oversold: 26,
				rsi7Oversold: 14,
				min2hReturnPct: 1.5,
				rangeTargetAtr: 2.6,
				postSlCooldownMinutes: 60,
				folds: 4,
			},
			summary: {
				initialEquity: 1000,
				finalEquity: 1420,
				netPnlUsdt: 420,
				returnPct: 42,
				trades: 65,
				wins: 34,
				losses: 31,
				winRatePct: 52.3,
				profitFactor: 1.65,
				maxDrawdownPct: 9.2,
				calmarRatio: 3.2,
				expectancyR: 0.35,
				positiveFolds: 4,
				totalFolds: 4,
			},
			folds: [],
			bySymbol: [],
			equityCurve: [],
			trades: [],
		};
		await initQuantLabStorage(db);
		await db.execute({
			sql: `INSERT INTO quant_lab_backtest_runs (id, strategy, label, config_json, summary_json, result_json, created_at)
			      VALUES (?, ?, ?, ?, ?, ?, ?)`,
			args: [
				quantRunId,
				quantResult.config.strategy,
				quantResult.config.label,
				JSON.stringify(quantResult.config),
				JSON.stringify(quantResult.summary),
				JSON.stringify(quantResult),
				quantResult.generatedAt,
			],
		});

		const qlPreview1 = await previewQuantLabApply(quantRunId, db);
		const frDiff = qlPreview1.diffs.find((d) => d.key === "MIDTERM_4H_FUNDING_FILTER_MODE");
		assert.equal(frDiff?.nextValue, "z_block", "MIDTERM_4H_FUNDING_FILTER_MODE must remain lowercase z_block");
		assert.ok(qlPreview1.diffs.some((d) => d.key === "MIDTERM_4H_KELTNER_ENABLED" && d.nextValue === "true"));

		await applyQuantLabRunToLive(quantRunId, { acknowledged: true, forceUnsafe: false }, db);
		assert.equal(
			await getRuntimeString("MIDTERM_4H_FUNDING_FILTER_MODE", "off"),
			"z_block",
			"runtimeConfig override must immediately reflect applied lowercase z_block",
		);
		assert.equal(await getRuntimeNumber("MIDTERM_4H_KELTNER_MULT", 0), 2.2);
		assert.equal(await getRuntimeNumber("MIDTERM_4H_KELTNER_MAX_EXT_ATR", 0), 0.6);
		assert.equal(await getRuntimeNumber("MIDTERM_4H_KELTNER_MAX_48H_MOVE_PCT", -1), 10);
		assert.equal(await getRuntimeString("MIDTERM_4H_KELTNER_ENABLED", "false"), "true");

		const qlPreview2 = await previewQuantLabApply(quantRunId, db);
		assert.equal(qlPreview2.changedCount, 0, "Re-previewing immediately after Quant Lab apply must show 0 diffs");

		// 4. US Equity Lab Apply: must sync overrides/env immediately and clear diffs on re-preview
		setRuntimeConfigOverrides({
			TOKENIZED_STOCK_CONTRACT_RISK_PERCENT: "0.4",
			TOKENIZED_STOCK_CONTRACT_PREMARKET_GATE_MODE: "off",
		});
		const eqRunId = "eqbt_regression_apply";
		await saveUsEquityBacktestRun(
			{
				id: eqRunId,
				generatedAt: new Date().toISOString(),
				durationMs: 100,
				params: {
					label: "ORB Strict Test",
					symbols: ["NVDAUSDT", "TSLAUSDT", "GOOGLUSDT"],
					enabledStrategies: ["orb_30m_regular"],
					days: 115,
					folds: 3,
					budgetUsdt: 1000,
					riskPercent: 1.0,
					stopAtrMult: 1.5,
					takeProfitRMultiple: 2.4,
					breakevenRMultiple: 1.2,
					maxHoldingHours: 36,
					maxConcurrentPositions: 2,
					maxSectorPositions: 1,
					weekendGuardMode: "block_new",
					allowOvernightEntries: false,
					executionStyle: "market",
					preMarketGateMode: "strict",
				} as any,
				dataWindow: {
					startAt: new Date().toISOString(),
					endAt: new Date().toISOString(),
					interval: "15m",
					spyReturnPct: 2,
					qqqReturnPct: 3,
					cachedSymbols: 3,
					fetchedSymbols: 0,
				},
				summary: {
					initialEquity: 1000,
					finalEquity: 1180,
					totalTrades: 32,
					wins: 20,
					losses: 12,
					winRatePct: 62.5,
					profitFactor: 1.75,
					netPnlUsdt: 180,
					returnPct: 18,
					maxDrawdownPct: 5.5,
					calmarRatio: 3.1,
					positiveFolds: 3,
					totalFolds: 3,
				} as any,
				folds: [],
				bySymbol: [],
				byStrategy: [],
				equityCurve: [],
				trades: [],
			} as any,
			db,
		);

		const eqApplied = await applyUsEquityBacktestToLive(eqRunId, { force: false }, db);
		assert.ok(eqApplied.appliedKeys.length > 0);
		assert.equal(await getRuntimeNumber("TOKENIZED_STOCK_CONTRACT_RISK_PERCENT", 0), 1.0);
		assert.equal(await getRuntimeString("TOKENIZED_STOCK_CONTRACT_PREMARKET_GATE_MODE", "off"), "strict");

		const eqPreviewAfter = await previewUsEquityBacktestApply(eqRunId, db);
		assert.equal(eqPreviewAfter.changedCount, 0, "Re-previewing immediately after US Equity apply must show 0 diffs");

		// 5. Reconciled close fill deduplication: GOOGL partial manual close + residual stop-loss must NOT double-count prior profit
		const exchangeFills = [
			{ id: "49289131", orderId: "1122218144", side: "buy", price: 260.03, quantity: 0.33, fee: 0.03432396, realizedPnl: 0.22478823 },
			{ id: "49317962", orderId: "1123069153", side: "buy", price: 263.31, quantity: 0.01, fee: 0.00105324, realizedPnl: -0.02598823 },
		];
		const onlyStopFills = selectUnrecordedTokenizedCloseFills({
			fills: exchangeFills,
			closingSide: "buy",
			stopOrderId: "1123069153",
			recordedFillIds: new Set(["49289131"]),
			recordedOrderIds: new Set(["1122218144"]),
		});
		assert.equal(onlyStopFills.length, 1);
		assert.equal(onlyStopFills[0].id, "49317962");
		const stopPnl = computeTokenizedClosePnl({
			side: "short",
			entryPrice: 260.711176,
			exitPrice: onlyStopFills[0].price,
			quantity: onlyStopFills[0].quantity,
			multiplier: 1,
			fills: onlyStopFills,
		});
		assert.equal(computeTokenizedClosePnl({side:"long",entryPrice:100,exitPrice:101,quantity:1,
			multiplier:1,fills:[{fee:-0.01}]}).realizedPnl,1.01);
		assert.equal(stopPnl.fee, 0.001053);
		assert.equal(stopPnl.grossPnl, -0.025988);
		assert.equal(stopPnl.realizedPnl, -0.027041);

		// Also works without stopOrderId (external manual close on Binance) purely via recordedFillIds / recordedOrderIds dedup
		const externalCloseFills = selectUnrecordedTokenizedCloseFills({
			fills: exchangeFills,
			closingSide: "buy",
			recordedFillIds: new Set(["49289131"]),
			recordedOrderIds: new Set(["1122218144"]),
		});
		assert.equal(externalCloseFills.length, 1);
		assert.equal(externalCloseFills[0].id, "49317962");
	} finally {
		clearRuntimeConfigOverrides([
			"MIDTERM_4H_FUNDING_FILTER_MODE",
			"MIDTERM_4H_KELTNER_MULT",
			"MIDTERM_4H_KELTNER_MAX_EXT_ATR",
			"MIDTERM_4H_KELTNER_MAX_48H_MOVE_PCT",
			"MIDTERM_4H_KELTNER_ENABLED",
			"MIDTERM_4H_EMA20_ENABLED",
			"TOKENIZED_STOCK_CONTRACT_RISK_PERCENT",
			"TOKENIZED_STOCK_CONTRACT_PREMARKET_GATE_MODE",
		]);
		db.close();
		try {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		} catch {
			// Windows libsql WAL handle may release asynchronously on process exit.
		}
	}

	console.log("PASS: dustCloseAndBacktestApply.test.ts");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
