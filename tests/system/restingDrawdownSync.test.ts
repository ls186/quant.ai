import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import {
	isFreshVerifiedLiveAccountRisk,
	isVerifiedAccountDrawdownBlocked,
	type LiveAccountRisk,
} from "../../src/services/accountSafety";
import {
	initRestingLimitOrdersStorage,
	syncLlmRestingOrders,
} from "../../src/services/restingLimitOrderService";
import { quantEnvironment } from "../../src/quant/environment";

assert.equal(process.env.BINANCE_API_KEY, "offline-fixture");

const now = Date.now();

// 1. Unit checks for verified drawdown helper & freshness guard
const unavailableRisk: LiveAccountRisk = {
	basis: "native_usdt",
	status: "unavailable",
	observedAt: new Date(now).toISOString(),
	liquidationEquity: 278.44,
	currentEquity: null,
	baselineEquity: 200,
	peakEquity: null,
	cumulativeLoss: null,
	remainingLossCapacity: null,
	drawdownPercent: null,
	warn: false,
	blockNew: true,
	noNewThreshold: null,
	stopLossEquity: 50,
	maxLossUsdt: 0,
};
const verifiedPassRisk: LiveAccountRisk = {
	basis: "native_usdt",
	status: "verified",
	observedAt: new Date(now - 2_000).toISOString(),
	liquidationEquity: 278.44,
	currentEquity: 178.44,
	baselineEquity: 200,
	peakEquity: 200.12,
	cumulativeLoss: 0,
	remainingLossCapacity: null,
	drawdownPercent: 10.83,
	warn: true,
	blockNew: false,
	noNewThreshold: 12,
	stopLossEquity: 50,
	maxLossUsdt: 0,
};
const verifiedBlockedRisk: LiveAccountRisk = {
	...verifiedPassRisk,
	currentEquity: 175.0,
	drawdownPercent: 12.55,
	blockNew: true,
};

assert.equal(isVerifiedAccountDrawdownBlocked(unavailableRisk), false);
assert.equal(isVerifiedAccountDrawdownBlocked(verifiedPassRisk), false);
assert.equal(isVerifiedAccountDrawdownBlocked(verifiedBlockedRisk), true);
assert.equal(isFreshVerifiedLiveAccountRisk(unavailableRisk, now), false);
assert.equal(isFreshVerifiedLiveAccountRisk(verifiedPassRisk, now), true);
assert.equal(
	isFreshVerifiedLiveAccountRisk(
		{ ...verifiedPassRisk, observedAt: new Date(now - 20_000).toISOString() },
		now,
	),
	false,
);

// 2. Integration checks on syncLlmRestingOrders
const db = createClient({ url: process.env.DATABASE_URL! });
await db.executeMultiple(CREATE_TABLES_SQL);
await initRestingLimitOrdersStorage(db);

async function insertOpenRestingOrder(id: string) {
	const createdAt = new Date(now - 60_000).toISOString();
	const expiresAt = new Date(now + 30 * 60_000).toISOString();
	await db.execute({
		sql: `INSERT INTO llm_resting_orders (
			id, environment, symbol, contract, side, order_id,
			limit_price, quantity, leverage, margin_usdt, stop_loss, take_profit,
			invalidation_price, runaway_price, risk_profile, time_horizon,
			position_cycle_candidate_id, intent_note, exit_risk_json, owner,
			status, filled_quantity, avg_fill_price, cancel_reason,
			expires_at, created_at, updated_at
		) VALUES (?, ?, 'DOGE', 'DOGE_USDT', 'long', ?, 0.04917, 279, 2, 6.86, 0.04609, 0.05841,
			0.045, 0.055, 'medium_term', 'medium_term', NULL, NULL, NULL, 'llm',
			'open', 0, NULL, NULL, ?, ?, ?)`,
		args: [id, quantEnvironment().id, `ex-${id}`, expiresAt, createdAt, createdAt],
	});
}

// 2a. Transient native USDT risk unavailability (e.g. observedAt race) MUST NOT falsely cancel resting order
const prevExchange = process.env.EXCHANGE;
const prevBaselineAt = process.env.BINANCE_USDT_RISK_BASELINE_AT;
process.env.EXCHANGE = "binance";
process.env.BINANCE_USDT_RISK_BASELINE_AT = "2026-12-01T00:00:00Z";
try {
	await insertOpenRestingOrder("order-race-1");
	let cancelledCalls = 0;
	let accountReads = 0;
	const raceClient: any = {
		getFuturesAccount: async () => {
			accountReads++;
			// Missing binanceUsdtRisk forces readBinanceUsdtRisk() to throw -> inspectAndApplyAccountSafety returns status='unavailable', blockNew=true
			return { total: "284.96", unrealisedPnl: "-6.52" };
		},
		getOrder: async () => ({ status: "NEW", executedQty: "0", avgPrice: "0" }),
		getFuturesTicker: async () => ({ markPrice: "0.0493" }),
		cancelOrder: async () => {
			cancelledCalls++;
			return { status: "CANCELED" };
		},
	};
	const resRace = await syncLlmRestingOrders({
		db,
		client: raceClient,
		now,
		onlyId: "order-race-1",
	});
	assert.equal(accountReads, 1);
	assert.equal(cancelledCalls, 0);
	assert.equal(resRace.cancelled, 0);
	const rowRace = (
		await db.execute({
			sql: "SELECT status, cancel_reason FROM llm_resting_orders WHERE id=?",
			args: ["order-race-1"],
		})
	).rows[0];
	assert.equal(rowRace.status, "open");
	assert.equal(rowRace.cancel_reason, null);

	// 2b. Fresh verified liveAccountRisk (blockNew=false) reuses coordinator snapshot without redundant account poll
	let cachedAccountReads = 0;
	const cachedClient: any = {
		getFuturesAccount: async () => {
			cachedAccountReads++;
			return { total: "284.96", unrealisedPnl: "-6.52" };
		},
		getOrder: async () => ({ status: "NEW", executedQty: "0", avgPrice: "0" }),
		getFuturesTicker: async () => ({ markPrice: "0.0493" }),
		cancelOrder: async () => {
			throw new Error("should not cancel");
		},
	};
	const resCached = await syncLlmRestingOrders({
		db,
		client: cachedClient,
		now,
		onlyId: "order-race-1",
		liveAccountRisk: verifiedPassRisk,
	});
	assert.equal(cachedAccountReads, 0);
	assert.equal(resCached.cancelled, 0);

	// 2c. Fresh verified liveAccountRisk (blockNew=true) MUST immediately cancel resting order with account_drawdown_block_new
	let blockedCancelCalls = 0;
	const blockedClient: any = {
		getFuturesAccount: async () => {
			throw new Error("should reuse fresh verified liveAccountRisk");
		},
		getOrder: async (id:string,contract:string) => ({
            id,contract,clientOrderId:"order-race-1",
			status: blockedCancelCalls > 0 ? "CANCELED" : "NEW",
			executedQty: "0",
			avgPrice: "0",
		}),
		getFuturesTicker: async () => ({ markPrice: "0.0493" }),
		cancelOrder: async () => {
			blockedCancelCalls++;
			return { status: "CANCELED" };
		},
	};
	const resBlocked = await syncLlmRestingOrders({
		db,
		client: blockedClient,
		now,
		onlyId: "order-race-1",
		liveAccountRisk: verifiedBlockedRisk,
	});
	assert.equal(blockedCancelCalls, 1);
	assert.equal(resBlocked.cancelled, 1);
	const rowBlocked = (
		await db.execute({
			sql: "SELECT status, cancel_reason FROM llm_resting_orders WHERE id=?",
			args: ["order-race-1"],
		})
	).rows[0];
	assert.equal(rowBlocked.status, "cancelled");
	assert.equal(rowBlocked.cancel_reason, "account_drawdown_block_new");
} finally {
	if (prevExchange === undefined) delete process.env.EXCHANGE;
	else process.env.EXCHANGE = prevExchange;
	if (prevBaselineAt === undefined) delete process.env.BINANCE_USDT_RISK_BASELINE_AT;
	else process.env.BINANCE_USDT_RISK_BASELINE_AT = prevBaselineAt;
}

console.log("restingDrawdownSync.test.ts PASS");
