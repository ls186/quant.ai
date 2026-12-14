// Offline diagnostic for the findings in VERGEX_AI_LOOP_ZH.md.
// Run in a separate process. This preload denies network and uses a temporary database.
import "../tests/system/helpers/safetyPreload.mjs";
import { createClient } from "@libsql/client";
import assert from "node:assert/strict";
import { mockNativeStops } from "../tests/system/helpers/protectiveStops.ts";
import { CREATE_TABLES_SQL } from "../src/database/schema.ts";
import { setRuntimeConfigOverrides } from "../src/utils/runtimeConfig.ts";
import {
	withDecisionExecutionContext,
	requireDecisionExecutionState,
} from "../src/utils/decisionExecutionContext.ts";
import {
	cancelLlmRestingLimitOrder,
	initRestingLimitOrdersStorage,
	placeLlmRestingLimitOrder,
	syncLlmRestingOrders,
} from "../src/services/restingLimitOrderService.ts";

const db = createClient({ url: process.env.DATABASE_URL });
await db.executeMultiple(CREATE_TABLES_SQL);
await initRestingLimitOrdersStorage(db);
const input = {
	symbol: "BTC",
	side: "long",
	limitPrice: 99,
	stopLoss: 98,
	leverage: 2,
	amountUsdt: 50,
	riskProfile: "medium_term",
	timeHorizon: "medium_term",
	intentNote: "offline fixture",
};
let filled = 0;
const client = {
	...mockNativeStops(),
	getOrderByClientId: async () => null,
	getPositions: async () =>
		filled
			? [
					{
						contract: "BTC_USDT",
						size: filled,
						entryPrice: 99,
						markPrice: 100,
						leverage: 2,
					},
				]
			: [],
	getFuturesAccount: async () => ({ total: 1000, available: 1000 }),
	getContractInfo: async () => ({
		priceTick: 0.01,
		lotSize: 0.001,
		orderSizeMin: 0.001,
		orderSizeMax: 100,
		quantoMultiplier: 1,
	}),
	getOrderBook: async () => ({ bids: [[99.9]], asks: [[100]] }),
	getFuturesTicker: async () => ({ last: 100 }),
	setLeverage: async () => {},
	getOrder: async () => ({
		status: "open",
		filled: "0.2",
		fill_price: "99",
		size: "1.01",
	}),
};
try {
	for (const scenario of [
		"control",
		"noSlots",
		"leverageCap",
		"observation",
		"inventoryMismatch",
		"lostAck",
		"partial",
	]) {
		await db.execute("DELETE FROM llm_resting_orders");
		setRuntimeConfigOverrides({
			LLM_RESTING_LIMIT_ORDER_ENABLED: true,
			TRADING_LOOPS_ENABLED: true,
			MAX_POSITIONS: 4,
			MAX_LEVERAGE: 5,
			AI_LOOP_MAX_POSITIONS: scenario === "noSlots" ? 0 : 1,
			AI_LOOP_MAX_LEVERAGE: scenario === "leverageCap" ? 1 : 3,
		});
		let sends = 0;
		client.placeOrder = async () => {
			sends++;
			if (scenario === "lostAck") throw new Error("simulated lost ack");
			return { id: "123", status: "open" };
		};
		await withDecisionExecutionContext(async () => {
			requireDecisionExecutionState().scannerAlertReadOnly =
				scenario === "observation";
			requireDecisionExecutionState().inventoryMismatch =
				scenario === "inventoryMismatch";
			try {
				const result = await placeLlmRestingLimitOrder(input, { db, client });
				if (!result.success) console.log(scenario, result.reasonCode);
			} catch (e) {
				if (e.message !== "simulated lost ack") throw e;
			}
		});
		if (scenario === "partial") {
			filled = 0.2;
			client.cancelOrder = async () => {
				assert.ok(await client.isProtectiveStopOpen("BTC_USDT", "native-stop"));
				filled = 0.35;
				client.getOrder = async () => ({
					status: "cancelled",
					filled,
					fill_price: 99,
				});
			};
		}
		const sync = ["lostAck", "partial"].includes(scenario)
			? await syncLlmRestingOrders({ db, client })
			: null;
		const rows = (
			await db.execute("SELECT status,filled_quantity FROM llm_resting_orders")
		).rows;
		const positions = (await db.execute("SELECT COUNT(*) AS n FROM positions"))
			.rows[0].n;
		assert.equal(
			sends,
			["control", "lostAck", "partial"].includes(scenario) ? 1 : 0,
		);
		if (scenario === "lostAck") {
			assert.equal(sync.checked, 1);
			assert.equal(rows[0].status, "uncertain");
			client.getOrderByClientId = async (id, contract) => ({
				id: "124",
				clientOrderId: id,
				contract,
				status: "open",
				filled: 0,
			});
			await syncLlmRestingOrders({ db, client });
			assert.equal(
				(await db.execute("SELECT status FROM llm_resting_orders")).rows[0]
					.status,
				"open",
			);
		}
		if (scenario === "partial") {
			assert.equal(sync.settled, 1);
			assert.equal(positions, 1);
			for (const table of ["positions", "trades"])
				assert.equal(
					(await db.execute("SELECT quantity FROM " + table)).rows[0].quantity,
					0.35,
				);
			assert.equal((await syncLlmRestingOrders({ db, client })).checked, 0);
			filled = 0;
		}
		console.log(JSON.stringify({ scenario, sends, sync, rows, positions }));
	}
	await db.execute("DELETE FROM llm_resting_orders");
	setRuntimeConfigOverrides({ MIDTERM_4H_TREND_ENGINE_ENABLED: true });
	const order = await placeLlmRestingLimitOrder(
		{
			...input,
			sourceMode: "midterm_4h_trend",
			intentNote: JSON.stringify({
				midTermTrend4h: { strategy: "midterm_4h_ema20_gtx" },
			}),
		},
		{ db, client },
	);
	if (!order.success) throw new Error(order.reasonCode);
	let cancels = 0;
	client.cancelOrder = async () => {
		cancels++;
	};
	client.getOrder = async () => ({ status: "cancelled", filled: 0 });
	const result = await withDecisionExecutionContext(() =>
		cancelLlmRestingLimitOrder({ symbol: input.symbol }, { db, client }),
	);
	assert.equal(cancels, 0);
	assert.equal(result.success, false);
	console.log(JSON.stringify({ scenario: "cancel4h", cancels, result }));
} finally {
	db.close();
}
