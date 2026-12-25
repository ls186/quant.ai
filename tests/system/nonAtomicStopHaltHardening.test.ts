import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { quantEnvironment } from "../../src/quant/environment";
import { effectiveLocalStopPrice } from "../../src/quant/softStop";
import { updateCryptoPositionProtection } from "../../src/services/manualPositionOpsService";
import { getRequiredNativeStopPrice } from "../../src/services/nativeProtection";
import { nativeProtectionPrefix, initNativeProtectionJournal } from "../../src/services/nativeProtectionJournal";
import { ensurePositionCycleCandidateTable } from "../../src/scanner/utils/positionCycleCandidateSchema";

async function createTestDb(dbPath: string) {
	const db = createClient({ url: `file:${dbPath}` });
	await db.execute(`
		CREATE TABLE positions (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			position_uid TEXT UNIQUE,
			exchange TEXT DEFAULT 'binance',
			exchange_position_key TEXT,
			symbol TEXT NOT NULL,
			side TEXT NOT NULL,
			quantity REAL NOT NULL,
			entry_price REAL NOT NULL,
			current_price REAL,
			leverage REAL DEFAULT 2,
			stop_loss REAL,
			profit_target REAL,
			entry_order_id TEXT,
			breakeven_reanchor_flag INTEGER DEFAULT 0,
			risk_profile TEXT DEFAULT 'medium_term',
			time_horizon TEXT DEFAULT 'medium_term',
			source TEXT DEFAULT 'llm',
			opened_strategy TEXT DEFAULT 'portfolio',
			intent_note TEXT,
			status TEXT DEFAULT 'OPEN',
			opened_at TEXT,
			updated_at TEXT
		)
	`);
	await db.execute(`
		CREATE TABLE system_config (
			key TEXT PRIMARY KEY,
			value TEXT,
			updated_at TEXT
		)
	`);
	await db.execute(`
		CREATE TABLE runtime_config (
			key TEXT PRIMARY KEY,
			value TEXT,
			updated_at TEXT
		)
	`);
	await ensurePositionCycleCandidateTable(db);
	await initNativeProtectionJournal(db);
	return db;
}

async function run() {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "quant-p0-halt-hardening-"));
	const dbPath = path.join(tmpDir, "test.db");
	const db = await createTestDb(dbPath);
	const prevEnv = {
		EXCHANGE: process.env.EXCHANGE,
		BINANCE_USE_TESTNET: process.env.BINANCE_USE_TESTNET,
		OKX_USE_TESTNET: process.env.OKX_USE_TESTNET,
		GATE_USE_TESTNET: process.env.GATE_USE_TESTNET,
		BINANCE_API_KEY: process.env.BINANCE_API_KEY,
		OKX_API_KEY: process.env.OKX_API_KEY,
		GATE_API_KEY: process.env.GATE_API_KEY,
	};

	try {
		process.env.EXCHANGE = "binance";
		process.env.BINANCE_USE_TESTNET = "true";
		process.env.BINANCE_API_KEY = "test-binance-key";
		const binanceEnv = quantEnvironment().id;
		const nowIso = new Date().toISOString();

		// =========================================================================
		// P0-1: Dashboard manual SL tighten / moveToBreakeven on Binance (no atomic amend)
		//       MUST use layered softStop, preserve native stop, and NEVER latch account halt.
		// =========================================================================
		await db.execute({
			sql: `INSERT INTO positions (
				position_uid, exchange, symbol, side, quantity, entry_price, current_price,
				leverage, stop_loss, profit_target, risk_profile, time_horizon, source, opened_strategy, intent_note, opened_at, updated_at
			) VALUES (?, 'binance', 'BCH', 'long', 9.845, 187.9, 192.0, 2, 183.37, 201.49, 'medium_term', 'medium_term', 'llm', 'portfolio', ?, ?, ?)`,
			args: ["bch-pos-1", JSON.stringify({ portfolio: "p1" }), nowIso, nowIso],
		});
		await db.execute({
			sql: "INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?)",
			args: [
				`${nativeProtectionPrefix}BCH_USDT:long`,
				JSON.stringify({
					id: "algo-bch-18337",
					price: 183.37,
					contract: "BCH_USDT",
					side: "long",
					environment: binanceEnv,
					retiredIds: [],
				}),
				nowIso,
			],
		});
		await db.execute({
			sql: `INSERT INTO native_protection_intents (client_id, environment, contract, side, price, created_at, order_id, status, updated_at)
			      VALUES ('cid-bch-1', ?, 'BCH_USDT', 'long', 183.37, ?, 'algo-bch-18337', 'verified', ?)`,
			args: [binanceEnv, Date.now(), Date.now()],
		});

		const cancelledIds: string[] = [];
		const placedPrices: number[] = [];
		const binanceMockClient: any = {
			getFuturesTicker: async () => ({ markPrice: 192.0, last: 192.0 }),
			getContractInfo: async () => ({
				tickSize: 0.01,
				priceTick: 0.01,
				order_price_round: "0.01",
				quantoMultiplier: 1,
			}),
			getPositions: async () => [
				{
					contract: "BCH_USDT",
					size: 9.845,
					entryPrice: 187.9,
					markPrice: 192.0,
					leverage: 2,
					positionSide: "LONG",
				},
			],
			getProtectiveStop: async (_c: string, id: string) =>
				id === "algo-bch-18337"
					? {
							id: "algo-bch-18337",
							contract: "BCH_USDT",
							active: true,
							side: "long",
							triggerPrice: 183.37,
							markPrice: true,
							stopMarket: true,
							closeAll: true,
							reduceOnly: true,
							expiresAt: null,
						}
					: null,
			findProtectiveStop: async () => ({
				id: "algo-bch-18337",
				contract: "BCH_USDT",
				active: true,
				side: "long",
				triggerPrice: 183.37,
				markPrice: true,
				stopMarket: true,
				closeAll: true,
				reduceOnly: true,
				expiresAt: null,
			}),
			cancelProtectiveStop: async (_c: string, id: string) => {
				cancelledIds.push(id);
			},
			placeProtectiveStop: async (_c: string, _s: string, p: number) => {
				placedPrices.push(p);
				return "unexpected-stop";
			},
		};

		const beRes = await updateCryptoPositionProtection(
			{ positionUid: "bch-pos-1", moveToBreakeven: true },
			{ db, client: binanceMockClient },
		);
		assert.equal(beRes.success, true, `expected layered breakeven success, got: ${JSON.stringify(beRes)}`);
		assert.equal((beRes as any).layeredSoftStop, true);
		assert.equal((beRes as any).nativeSynced, true);
		assert.equal((beRes as any).nativeStopPrice, 183.37);
		assert.ok((beRes as any).softStopPrice > 187.9, `expected softStop > 187.9, got ${(beRes as any).softStopPrice}`);
		assert.deepEqual(cancelledIds, []);
		assert.deepEqual(placedPrices, []);

		const haltAfterBe = (
			await db.execute("SELECT key FROM system_config WHERE key IN ('safety:account_halt','safety:native_protection_failure')")
		).rows;
		assert.equal(haltAfterBe.length, 0, "Manual breakeven on Binance must NOT latch account halt");

		const bchRow = (
			await db.execute("SELECT stop_loss, intent_note FROM positions WHERE position_uid='bch-pos-1'")
		).rows[0];
		assert.equal(Number(bchRow.stop_loss), 183.37, "Hard stop_loss in DB stays aligned with Binance native stop");
		const effStop = effectiveLocalStopPrice("long", Number(bchRow.stop_loss), bchRow.intent_note);
		assert.equal(effStop, (beRes as any).softStopPrice, "Local high-frequency monitor immediately enforces tightened softStop");

		// =========================================================================
		// P0-2: Winning pyramid add raises entry_price (100 -> 105).
		//       On Binance/Gate (!amendProtectiveStop), nativeStopAnchorEntryPrice=100 keeps
		//       disaster floor at 94 (zero non-atomic amend halt!).
		//       On OKX (amendProtectiveStop present), disaster floor tightens to 98.7.
		// =========================================================================
		const nonAtomicClient = {
			getContractInfo: async () => ({ priceTick: 0.01, tickSize: 0.01 }),
		} as any;
		const atomicClient = {
			getContractInfo: async () => ({ priceTick: 0.01, tickSize: 0.01 }),
			amendProtectiveStop: async () => {},
		} as any;

		const pyramidRow = {
			entry_price: 105,
			leverage: 2,
			risk_profile: "medium_term",
			stop_loss: 94,
			opened_strategy: "portfolio",
			intent_note: JSON.stringify({ nativeStopAnchorEntryPrice: 100 }),
		};
		const binanceAddStop = await getRequiredNativeStopPrice(
			db,
			nonAtomicClient,
			{ contract: "ETH_USDT", size: 2, leverage: 2, entryPrice: 105, markPrice: 110 },
			"long",
			[pyramidRow],
			{ hasExistingTrackedStop: true },
		);
		assert.equal(binanceAddStop, 94, `Non-atomic venue must retain anchored disaster floor 94, got ${binanceAddStop}`);

		const okxAddStop = await getRequiredNativeStopPrice(
			db,
			atomicClient,
			{ contract: "ETH_USDT", size: 2, leverage: 2, entryPrice: 105, markPrice: 110 },
			"long",
			[pyramidRow],
			{ hasExistingTrackedStop: false },
		);
		assert.equal(okxAddStop, 98.7, `Atomic venue (OKX) must tighten disaster floor to 98.7, got ${okxAddStop}`);

		// =========================================================================
		// P0-3a: safeFromMark flip-flop guard on Binance/Gate
		//        When a tracked non-atomic disaster stop already exists (hasExistingTrackedStop=true),
		//        price drifting away so safeFromMark flips true MUST NOT demand non-atomic amend.
		// =========================================================================
		const ordinaryRow = {
			entry_price: 100,
			leverage: 2,
			risk_profile: "medium_term",
			stop_loss: 99,
			opened_strategy: "midterm_4h_ema20_gtx",
			intent_note: JSON.stringify({}),
		};
		// Initial placement with mark=102 -> safeFromMark=true -> places 99 directly
		const initialTight = await getRequiredNativeStopPrice(
			db,
			nonAtomicClient,
			{ contract: "SOL_USDT", size: 5, leverage: 2, entryPrice: 100, markPrice: 102 },
			"long",
			[ordinaryRow],
			{ hasExistingTrackedStop: false },
		);
		assert.equal(initialTight, 99);

		// Already has tracked disaster stop (94) on Binance/Gate, now mark=102 flips safeFromMark=true -> stays 94 (no halt!)
		const existingTracked = await getRequiredNativeStopPrice(
			db,
			nonAtomicClient,
			{ contract: "SOL_USDT", size: 5, leverage: 2, entryPrice: 100, markPrice: 102 },
			"long",
			[ordinaryRow],
			{ hasExistingTrackedStop: true },
		);
		assert.equal(existingTracked, 94, `Tracked non-atomic stop must not flip-flop to 99, got ${existingTracked}`);

		// OKX (atomic amend) still tightens to 99
		const okxFlip = await getRequiredNativeStopPrice(
			db,
			atomicClient,
			{ contract: "SOL_USDT", size: 5, leverage: 2, entryPrice: 100, markPrice: 102 },
			"long",
			[ordinaryRow],
			{ hasExistingTrackedStop: false },
		);
		assert.equal(okxFlip, 99);

		// =========================================================================
		// P0-3b: position_cycle_candidates provisional stop inherits openPlan.stopPrice
		//        across Binance, OKX, and Gate.io
		// =========================================================================
		for (const venue of ["binance", "okx", "gate"] as const) {
			process.env.EXCHANGE = venue;
			process.env.OKX_USE_TESTNET = "true";
			process.env.GATE_USE_TESTNET = "true";
			process.env.OKX_API_KEY = "test-okx-key";
			process.env.GATE_API_KEY = "test-gate-key";
			const venueEnv = quantEnvironment().id;

			await db.execute({
				sql: `INSERT INTO position_cycle_candidates (
				        id, source_signal_id, symbol, side, target_profile, grade, score, status, claim_token,
				        execution_context, execution_environment, expires_at, created_at, updated_at
				      ) VALUES (?, ?, 'AVAX', 'long', 'medium_term', 'A', 85, 'promoted_to_llm', 'tok-1', ?, ?, ?, ?, ?)`,
				args: [
					`cand-${venue}`,
					`sig-${venue}`,
					JSON.stringify({
						phase: "submitting",
						leverage: 2,
						request: { contract: "AVAX_USDT", size: 10, reduceOnly: false },
						openPlan: {
							riskProfile: "medium_term",
							stopPrice: 38.5,
							exitRisk: { protocol: 1, riskProfile: "medium_term", extremeRoiPercent: -12, maxHoldingHours: 168 },
						},
					}),
					JSON.stringify({ id: venueEnv }),
					new Date(Date.now() + 3600_000).toISOString(),
					nowIso,
					nowIso,
				],
			});

			const provStop = await getRequiredNativeStopPrice(
				db,
				nonAtomicClient,
				{ contract: "AVAX_USDT", size: 10, leverage: 2, entryPrice: 40, markPrice: 40.2 },
				"long",
				[],
				{ hasExistingTrackedStop: false },
			);
			assert.equal(
				provStop,
				38.5,
				`${venue} position_cycle provisional stop must inherit openPlan.stopPrice 38.5 (not 37.6 disaster floor), got ${provStop}`,
			);
		}

		console.log(
			"PASS nonAtomicStopHaltHardening: P0-1 manual layered tighten, P0-2 pyramid anchor, P0-3 safeFromMark & 3-venue cycle provisional stop",
		);
	} finally {
		for (const [k, v] of Object.entries(prevEnv)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		db.close();
		try {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		} catch {}
	}
}

run().catch((error) => {
	console.error(error);
	process.exit(1);
});
