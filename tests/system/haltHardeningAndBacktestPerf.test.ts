import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";

process.env.TRADING_ACCOUNT_ID = "offline-haltHardeningAndBacktestPerf";
Object.assign(process.env, { EXCHANGE: "binance", BINANCE_USE_TESTNET: "true" });
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import {
	canRecoverOperationalHalt,
	operationalHaltTarget,
} from "../../src/services/operationalHaltPolicy";
import { bindRuntimeOwner, quantEnvironment } from "../../src/quant/environment";
import {
	ACCOUNT_HALT_KEY,
	ensureAccountHistoryEnvironmentColumn,
	getAccountHalt,
	inspectAndApplyAccountSafety,
	isNativeLegHalt,
	latchAccountHalt,
} from "../../src/services/accountSafety";
import {
	analyzeQuantLabDataQuality,
	type OhlcvBar,
	runMidTerm4hSimulation,
	runMidTerm4hSimulationAsync,
	validateQuantLabConfig,
} from "../../src/backtesting/quantLabBacktester";
import {
	runQuantLabCostSensitivity,
	runQuantLabLookaheadCheck,
	runQuantLabVerificationAsync,
} from "../../src/backtesting/backtestVerification";
import {
	evaluate4hEma20PullbackSetup,
	evaluate4hKeltnerBreakoutSetup,
	precompute4hSliceIndicators,
	precomputeBtcMacro,
} from "../../src/services/midTermTrendEngine";

const HOUR_MS = 3_600_000;

async function main() {
	// =========================================================================
	// 1. Batch 1: operationalHaltPolicy supports portfolio_add & portfolio_stop
	// =========================================================================
	const addReason = "portfolio_add:BTC:q0123456789abcdef01234567";
	const stopReason = "portfolio_stop:BTC_USDT:long";
	assert.deepEqual(operationalHaltTarget(addReason), {
		symbol: "BTC",
		clientOrderId: "q0123456789abcdef01234567",
	});
	assert.deepEqual(operationalHaltTarget(stopReason), {
		symbol: undefined,
		clientOrderId: "BTC_USDT:long",
		action: "portfolio_stop",
	});
	assert.equal(
		canRecoverOperationalHalt({
			reason: addReason,
			closeRequired: false,
			triggeredAt: new Date().toISOString(),
			recoveryVersion: 1,
		}),
		true,
	);
	assert.equal(
		canRecoverOperationalHalt({
			reason: stopReason,
			closeRequired: false,
			triggeredAt: new Date().toISOString(),
			recoveryVersion: 1,
		}),
		true,
	);

	// =========================================================================
	// 2. Batch 2: 3-venue isNativeLegHalt & transientRead preserving recoveryVersion
	// =========================================================================
	assert.equal(
		isNativeLegHalt({
			reason: "resting_fill_protection_failed:BTC_USDT:long",
			closeRequired: true,
			closeScope: "leg",
			triggeredAt: new Date().toISOString(),
		}),
		true,
	);
	assert.equal(
		isNativeLegHalt({
			reason: "native_stop_failed:ETH-USDT-SWAP:short",
			closeRequired: true,
			closeScope: "leg",
			triggeredAt: new Date().toISOString(),
		}),
		true,
	);
	assert.equal(
		isNativeLegHalt({
			reason: "keltner_protection:SOL_USDT:long",
			closeRequired: true,
			closeScope: "leg",
			triggeredAt: new Date().toISOString(),
		}),
		true,
	);
	assert.equal(
		isNativeLegHalt({
			reason: "account_drawdown_force_close",
			closeRequired: true,
			closeScope: "account",
			triggeredAt: new Date().toISOString(),
		}),
		false,
	);

	const tmpDir = mkdtempSync(join(tmpdir(), "halt-hardening-test-"));
	try {
		const dbUrl = `file:${join(tmpDir, "test.db").replace(/\\/g, "/")}`;
		const db = createClient({ url: dbUrl });
		for (const stmt of CREATE_TABLES_SQL.split(";")) {
			const sql = stmt.trim();
			if (sql) await db.execute(sql);
		}
		await ensureAccountHistoryEnvironmentColumn(db);
		await bindRuntimeOwner(db);

		// 2A. Latch operational halt (recoveryVersion=1), then transientRead outage arrives -> must NOT brick autoRecoveryBlocked
		await db.execute({ sql: "DELETE FROM system_config WHERE key=?", args: [ACCOUNT_HALT_KEY] });
		const h1 = await latchAccountHalt(db, stopReason, false);
		assert.equal(h1.recoveryVersion, 1);
		assert.equal(h1.autoRecoveryBlocked, undefined);

		const h2 = await latchAccountHalt(db, "native_stop_verification_failed", false, {
			transientRead: true,
		});
		assert.equal(h2.recoveryVersion, 1, "pure transientRead must NOT wipe recoveryVersion=1");
		assert.equal(h2.autoRecoveryBlocked, undefined, "pure transientRead must NOT set autoRecoveryBlocked");
		const storedHalt = await getAccountHalt(db);
		assert.equal(storedHalt?.recoveryVersion, 1);
		assert.equal(storedHalt?.autoRecoveryBlocked, undefined);

		// 2B. Verify leg-scoped halt inferred automatically for 3-venue prefixes
		await db.execute({ sql: "DELETE FROM system_config WHERE key=?", args: [ACCOUNT_HALT_KEY] });
		const hLeg = await latchAccountHalt(db, "keltner_protection:SOL_USDT:long", true);
		assert.equal(hLeg.closeScope, "leg");
		assert.equal(isNativeLegHalt(hLeg), true);
		await db.execute({ sql: "DELETE FROM system_config WHERE key=?", args: [ACCOUNT_HALT_KEY] });

		// =====================================================================
		// 3. Batch 3: account_history environment isolation (testnet 5000U -> live 500U)
		// =====================================================================
		const nowIso = new Date().toISOString();
		const prevUseTestnet = process.env.BINANCE_USE_TESTNET;
		const prevExchange = process.env.EXCHANGE;
		const prevForceClosePct = process.env.ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT;
		try {
			process.env.EXCHANGE = "binance";
			process.env.BINANCE_USE_TESTNET = "true";
			const testnetEnvId = quantEnvironment().id;
			process.env.BINANCE_USE_TESTNET = "false";
			const liveEnvId = quantEnvironment().id;
			assert.notEqual(testnetEnvId, liveEnvId);

			await db.execute({
				sql: `INSERT INTO account_history (timestamp, total_value, available_cash, wallet_balance_usdt, unrealized_pnl, realized_pnl, return_percent, environment)
				      VALUES (?, ?, ?, ?, 0, 0, 0, ?)`,
				args: [new Date(Date.now() - 3600_000).toISOString(), 5000, 5000, 5000, testnetEnvId],
			});
			await db.execute({
				sql: `INSERT INTO account_history (timestamp, total_value, available_cash, wallet_balance_usdt, unrealized_pnl, realized_pnl, return_percent, environment)
				      VALUES (?, ?, ?, ?, 0, 0, 0, ?)`,
				args: [nowIso, 500, 500, 500, liveEnvId],
			});

			process.env.ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT = "20";

			await assert.rejects(inspectAndApplyAccountSafety(db, { total: 495, unrealisedPnl: 0 }), /绑定不一致/);
			// Start the independent live fixture after checking the testnet binding.
			await db.execute("DELETE FROM system_config WHERE key='safety:execution_environment'");
			const safety = await inspectAndApplyAccountSafety(db, {
				total: 495,
				available: 495,
				unrealisedPnl: 0,
			});
			assert.equal(
				safety.halt,
				null,
				`Switching from 5000U testnet to 500U live must NOT falsely trigger drawdown halt (peak=${safety.risk.peakEquity}, dd=${safety.risk.drawdownPercent})`,
			);
			assert.ok(
				Math.abs((safety.risk.peakEquity ?? 0) - 500) < 1e-6,
				`Expected live peak=500, got ${safety.risk.peakEquity}`,
			);
		} finally {
			if (prevUseTestnet === undefined) delete process.env.BINANCE_USE_TESTNET;
			else process.env.BINANCE_USE_TESTNET = prevUseTestnet;
			if (prevExchange === undefined) delete process.env.EXCHANGE;
			else process.env.EXCHANGE = prevExchange;
			if (prevForceClosePct === undefined) delete process.env.ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT;
			else process.env.ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT = prevForceClosePct;
		}
		db.close();
	} finally {
		try {
			rmSync(tmpDir, { recursive: true, force: true });
		} catch {}
	}

	// =========================================================================
	// 4. Phase 4: Precomputed 4H parity, async verification parity & testnet fake-wick diagnostics
	// =========================================================================
	const startMs = Date.UTC(2025, 0, 1, 0);
	const warmupHours = 65 * 24;
	const testHours = 90 * 24;
	const totalHours = warmupHours + testHours;
	const btc: OhlcvBar[] = [];
	const eth: OhlcvBar[] = [];
	const sol: OhlcvBar[] = [];

	for (let i = 0; i < totalHours; i++) {
		const t = startMs + i * HOUR_MS;
		const wave = Math.sin(i / 48) * 350 + Math.cos(i / 180) * 600;
		const btcC = 60000 + i * 8 + wave * 3;
		btc.push({ t, o: btcC - 40, h: btcC + 140, l: btcC - 140, c: btcC, v: 2000 });

		const ethC = 2200 + i * 0.45 + Math.sin(i / 36) * 45 + Math.cos(i / 140) * 90;
		const ethH = i === warmupHours + 200 ? ethC * 1.22 : ethC + 18; // 1 synthetic fake wick > 15%
		const ethL = ethC - 18;
		eth.push({ t, o: ethC - 5, h: ethH, l: ethL, c: ethC, v: 900 });

		const solC = 120 + i * 0.03 + Math.sin(i / 30) * 4 + Math.cos(i / 110) * 7;
		sol.push({ t, o: solC - 0.5, h: solC + 1.4, l: solC - 1.4, c: solC, v: 700 });
	}

	const windowStartMs = startMs + warmupHours * HOUR_MS;
	const windowEndMs = startMs + (totalHours - 1) * HOUR_MS;
	const barsBySymbol = new Map<string, OhlcvBar[]>([
		["BTC", btc],
		["ETH", eth],
		["SOL", sol],
	]);

	// 4A. Direct precomputed vs raw parity on evaluate4hKeltnerBreakoutSetup & evaluate4hEma20PullbackSetup
	const eth4hSample = eth.filter((_, idx) => idx % 4 === 0).slice(0, 240);
	const btc4hSample = btc.filter((_, idx) => idx % 4 === 0).slice(0, 240);
	const btc1dSample = btc.filter((_, idx) => idx % 24 === 0).slice(0, 90);
	const sampleNow = eth4hSample[eth4hSample.length - 1].t + 4 * HOUR_MS;
	const preSlice = precompute4hSliceIndicators(eth4hSample, sampleNow);
	assert.ok(!("error" in preSlice), "precompute4hSliceIndicators must succeed on 240 valid bars");
	const preBtc = precomputeBtcMacro(btc4hSample, btc1dSample, sampleNow, true);

	const rawK = evaluate4hKeltnerBreakoutSetup("ETH", eth4hSample, btc4hSample, btc1dSample, {}, sampleNow);
	const fastK = evaluate4hKeltnerBreakoutSetup("ETH", eth4hSample, btc4hSample, btc1dSample, {}, sampleNow, {
		slice: preSlice,
		btc: preBtc,
	});
	assert.deepEqual(fastK, rawK, "precomputed Keltner evaluation must be 100% identical to raw");

	const rawE = evaluate4hEma20PullbackSetup("ETH", eth4hSample, btc4hSample, {}, sampleNow);
	const fastE = evaluate4hEma20PullbackSetup("ETH", eth4hSample, btc4hSample, {}, sampleNow, {
		slice: preSlice,
		btc: preBtc,
	});
	assert.deepEqual(fastE, rawE, "precomputed EMA20 evaluation must be 100% identical to raw");

	// 4B. Sync vs Async simulation + Verification parity & non-blocking event-loop yield
	const cfgDual = validateQuantLabConfig({
		strategy: "midterm_4h_dual_trend",
		symbols: ["ETH", "SOL"],
		days: 90,
		folds: 3,
		initialEquity: 300,
		riskPercent: 1.0,
		maxConcurrent: 3,
		applyRealFunding: false,
	});

	const syncSim = runMidTerm4hSimulation(
		cfgDual,
		barsBySymbol,
		windowStartMs,
		windowEndMs,
		{ cachedSymbols: 3, fetchedSymbols: 0, startedAt: Date.now() },
	);
	const asyncSim = await runMidTerm4hSimulationAsync(
		cfgDual,
		barsBySymbol,
		windowStartMs,
		windowEndMs,
		{ cachedSymbols: 3, fetchedSymbols: 0, startedAt: Date.now() },
		new Map(),
		undefined,
		{ yieldSliceMs: 8 },
	);
	assert.deepEqual(asyncSim.summary, syncSim.summary, "async yielded 4H simulation summary must match sync exactly");
	assert.deepEqual(asyncSim.recentTrades, syncSim.recentTrades, "async yielded 4H trades must match sync exactly");
	assert.ok(
		typeof asyncSim.summary.maxAdmissionMarginPct === "number" && asyncSim.summary.maxAdmissionMarginPct <= 90.01,
		`4H backtest must enforce 90% admission cap (got ${asyncSim.summary.maxAdmissionMarginPct}%)`,
	);
	assert.equal(typeof asyncSim.summary.marginCapSkippedCount, "number");

	const syncLookahead = runQuantLabLookaheadCheck({
		config: cfgDual,
		barsBySymbol,
		windowStartMs,
		windowEndMs,
	});
	const syncCost = runQuantLabCostSensitivity({
		config: cfgDual,
		barsBySymbol,
		windowStartMs,
		windowEndMs,
	});

	let timerTicksDuringVerify = 0;
	const progressStages: string[] = [];
	const intervalHandle = setInterval(() => {
		timerTicksDuringVerify++;
	}, 5);
	const asyncVerify = await runQuantLabVerificationAsync({
		config: cfgDual,
		barsBySymbol,
		windowStartMs,
		windowEndMs,
		onProgress: (stage) => progressStages.push(stage),
	});
	clearInterval(intervalHandle);

	assert.equal(asyncVerify.lookahead.status, syncLookahead.status);
	assert.equal(asyncVerify.lookahead.fullTradesBeforeCut, syncLookahead.fullTradesBeforeCut);
	assert.equal(asyncVerify.lookahead.truncatedTradesBeforeCut, syncLookahead.truncatedTradesBeforeCut);
	assert.equal(asyncVerify.lookahead.maxEquityDiff, syncLookahead.maxEquityDiff);
	assert.deepEqual(asyncVerify.costSensitivity, syncCost, "async verification cost sensitivity (with 1.0x reuse + evalCache) must match sync bit-for-bit");
	assert.ok(progressStages.length >= 4, "onProgress must report verification stages");
	assert.ok(timerTicksDuringVerify >= 1, `Event loop must yield during async verification (ticks=${timerTicksDuringVerify})`);

	// 4C. Testnet fake-wick data quality diagnostics
	const testnetQuality = analyzeQuantLabDataQuality(barsBySymbol, windowStartMs, windowEndMs, true);
	assert.equal(testnetQuality.dataSource, "demo_fapi");
	assert.equal(testnetQuality.isTestnetData, true);
	assert.equal(testnetQuality.abnormalWickBars, 1);
	assert.ok(testnetQuality.maxSingleBarRangePct > 20);
	assert.ok(testnetQuality.warnings.length === 1 && testnetQuality.warnings[0].includes("demo-fapi"));
	assert.ok(testnetQuality.warnings[0].includes("ETH"));

	const mainnetCleanQuality = analyzeQuantLabDataQuality(
		new Map([["BTC", btc], ["SOL", sol]]),
		windowStartMs,
		windowEndMs,
		false,
	);
	assert.equal(mainnetCleanQuality.dataSource, "fapi");
	assert.equal(mainnetCleanQuality.isTestnetData, false);
	assert.equal(mainnetCleanQuality.abnormalWickBars, 0);
	assert.equal(mainnetCleanQuality.warnings.length, 0);

	console.log("PASS haltHardeningAndBacktestPerf: all 4 phases verified (halt policies, env isolation, 4H parity, async non-blocking verification, testnet wick diagnostics)");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
