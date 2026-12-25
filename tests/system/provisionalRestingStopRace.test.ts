import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { quantEnvironment } from "../../src/quant/environment";
import { getRequiredNativeStopPrice } from "../../src/services/nativeProtection";
import { initRestingLimitOrdersStorage } from "../../src/services/restingLimitOrderService";

async function run() {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "quant-provisional-stop-"));
	const dbPath = path.join(tmpDir, "test.db");
	const db = createClient({ url: `file:${dbPath}` });
	const prevEnv = {
		EXCHANGE: process.env.EXCHANGE,
		BINANCE_USE_TESTNET: process.env.BINANCE_USE_TESTNET,
		OKX_USE_TESTNET: process.env.OKX_USE_TESTNET,
		GATE_USE_TESTNET: process.env.GATE_USE_TESTNET,
		BINANCE_API_KEY: process.env.BINANCE_API_KEY,
		OKX_API_KEY: process.env.OKX_API_KEY,
		GATE_API_KEY: process.env.GATE_API_KEY,
	};

	const mockClient = {
		getContractInfo: async () => ({ priceTick: 0.01, tickSize: 0.01 }),
	} as any;

	try {
		await initRestingLimitOrdersStorage(db);

		// 1. Reproduce exact BCH_USDT live race on Binance:
		//    Portfolio GTX resting order filled on exchange 2s before local `positions` insert.
		//    Provisional stop MUST equal planned structural stop 183.37 (NOT -12% ROI fallback 176.63!),
		//    so subsequent sync after `positions` insert sees an exact match with ZERO non-atomic reprice halt.
		process.env.EXCHANGE = "binance";
		process.env.BINANCE_USE_TESTNET = "true";
		process.env.BINANCE_API_KEY = "test-binance-key";
		const binanceEnv = quantEnvironment().id;

		await db.execute({
			sql: `INSERT INTO llm_resting_orders (
				id, environment, symbol, contract, side, order_id, limit_price, quantity,
				leverage, margin_usdt, stop_loss, take_profit, invalidation_price, runaway_price,
				risk_profile, time_horizon, owner, intent_note, exit_risk_json, status, expires_at, created_at, updated_at
			) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			args: [
				"pfb8a41ed2e656da771ae31bc018e3",
				binanceEnv,
				"BCH",
				"BCH_USDT",
				"long",
				"2635133544",
				187.9,
				9.845,
				2,
				924.94,
				183.37,
				201.49,
				183.37,
				194.695,
				"medium_term",
				"medium_term",
				"portfolio",
				JSON.stringify({ portfolio: "pfb8a41ed2e656da771ae31bc018e3" }),
				JSON.stringify({ protocol: 1, riskProfile: "medium_term", extremeRoiPercent: -12, maxHoldingHours: 168 }),
				"open",
				new Date(Date.now() + 3600_000).toISOString(),
				new Date().toISOString(),
				new Date().toISOString(),
			],
		});

		const liveExchangePosition = {
			contract: "BCH_USDT",
			size: 9.845,
			leverage: 2,
			entryPrice: 187.9,
			markPrice: 187.85,
		};

		// Before `positions` row exists (provisional window)
		const provisionalStop = await getRequiredNativeStopPrice(
			db,
			mockClient,
			liveExchangePosition,
			"long",
			[],
		);
		assert.equal(
			provisionalStop,
			183.37,
			`Provisional stop must match planned 183.37 (not 176.63 fallback), got ${provisionalStop}`,
		);

		// After `positions` row exists (final reconciled state)
		const reconciledStop = await getRequiredNativeStopPrice(
			db,
			mockClient,
			liveExchangePosition,
			"long",
			[
				{
					entry_price: 187.9,
					leverage: 2,
					risk_profile: "medium_term",
					stop_loss: 183.37,
					opened_strategy: "portfolio",
					intent_note: JSON.stringify({ portfolio: "pfb8a41ed2e656da771ae31bc018e3" }),
				},
			],
		);
		assert.equal(
			provisionalStop,
			reconciledStop,
			`Provisional (${provisionalStop}) and reconciled (${reconciledStop}) stops must match identically`,
		);

		// 2. Also covers `status = 'uncertain'` and `midterm_4h_trend` owner on short side
		await db.execute({
			sql: `INSERT INTO llm_resting_orders (
				id, environment, symbol, contract, side, order_id, limit_price, quantity,
				leverage, margin_usdt, stop_loss, take_profit, invalidation_price, runaway_price,
				risk_profile, time_horizon, owner, intent_note, status, expires_at, created_at, updated_at
			) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			args: [
				"mid4h-eth-short",
				binanceEnv,
				"ETH",
				"ETH_USDT",
				"short",
				"999001",
				3000,
				0.5,
				3,
				500,
				3060,
				2850,
				3060,
				2940,
				"medium_term",
				"medium_term",
				"midterm_4h_trend",
				JSON.stringify({ midTermTrend4h: { strategy: "midterm_4h_ema20_gtx" } }),
				"uncertain",
				new Date(Date.now() + 3600_000).toISOString(),
				new Date().toISOString(),
				new Date().toISOString(),
			],
		});

		const ethProvisional = await getRequiredNativeStopPrice(
			db,
			mockClient,
			{ contract: "ETH_USDT", size: -0.5, leverage: 3, entryPrice: 3000, markPrice: 3005 },
			"short",
			[],
		);
		assert.equal(ethProvisional, 3060, `Expected midterm 4H short stop 3060, got ${ethProvisional}`);

		// 3. Multi-exchange parity: OKX & Gate.io provisional GTX fills also pick up planned stop_loss
		for (const venue of ["okx", "gate"] as const) {
			process.env.EXCHANGE = venue;
			process.env.OKX_USE_TESTNET = "true";
			process.env.GATE_USE_TESTNET = "true";
			process.env.OKX_API_KEY = "test-okx-key";
			process.env.GATE_API_KEY = "test-gate-key";
			const venueEnv = quantEnvironment().id;

			await db.execute({
				sql: `INSERT INTO llm_resting_orders (
					id, environment, symbol, contract, side, order_id, limit_price, quantity,
					leverage, margin_usdt, stop_loss, take_profit, invalidation_price, runaway_price,
					risk_profile, time_horizon, owner, intent_note, status, expires_at, created_at, updated_at
				) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
				args: [
					`gtx-${venue}-sol`,
					venueEnv,
					"SOL",
					"SOL_USDT",
					"long",
					`ord-${venue}`,
					150,
					10,
					2,
					750,
					146.5,
					160,
					146.5,
					155,
					"medium_term",
					"medium_term",
					"portfolio",
					JSON.stringify({ portfolio: `gtx-${venue}-sol` }),
					"open",
					new Date(Date.now() + 3600_000).toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
				],
			});

			const venueStop = await getRequiredNativeStopPrice(
				db,
				mockClient,
				{ contract: "SOL_USDT", size: 10, leverage: 2, entryPrice: 150, markPrice: 150.1 },
				"long",
				[],
			);
			assert.equal(
				venueStop,
				146.5,
				`${venue} provisional GTX fill must use planned stop 146.5, got ${venueStop}`,
			);
		}

		console.log(
			"PASS provisionalRestingStopRace: Binance/OKX/Gate provisional GTX fills inherit planned structural stop_loss identically to reconciled positions",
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
