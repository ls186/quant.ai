import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { defaults } from "../../src/portfolio/policy";
import { saveConfiguration } from "../../src/portfolio/store";
import { capturePortfolio } from "../../src/portfolio/capture";
import { baseline } from "../../src/portfolio/planner";
import { evaluatePortfolio } from "../../src/portfolio/runtime";
import { executePortfolio } from "../../src/portfolio/executor";
import {
	dispatchContext,
	saveDispatchConfig,
	DISPATCH_DEFAULTS,
} from "../../src/services/decisionDispatch";
import { createExchangeClient } from "../../src/services/exchangeClient";
import { mockNativeStops } from "./helpers/protectiveStops";
assert.equal(process.env.BINANCE_API_KEY, "offline-fixture");
const db = createClient({ url: process.env.DATABASE_URL! });
const now = Date.now();
await db.executeMultiple(CREATE_TABLES_SQL);
await db.execute({
	sql: "INSERT INTO system_config(key,value,updated_at) VALUES('decision-dispatch:lease',?,?)",
	args: [
		JSON.stringify({ owner: "fixture", until: now + 90000 }),
		new Date().toISOString(),
	],
});
await saveDispatchConfig(db, { ...DISPATCH_DEFAULTS, enabled: true });
const cfg = await saveConfiguration(db, { ...defaults, mode: "execute" });
const risk = (): any => ({
	status: "verified",
	basis: "exchange_equity",
	currentEquity: 500,
	remainingLossCapacity: null,
	blockNew: false,
	warn: false,
	observedAt: new Date(now).toISOString(),
});
let order: any,
	submitted = 0;
const client = Object.assign(createExchangeClient(), {
	...mockNativeStops(),
	getPendingOrderRisk: async () => [],
	getFuturesAccount: async () => ({
		total: 500,
		available: 450,
		unrealisedPnl: 0,
	}),
	getFuturesCandles: async (symbol: string, interval: string) =>
		Array.from({ length: 80 }, (_, i) => {
			const ms =
				interval === "1h" ? 3600000 : interval === "15m" ? 900000 : 300000;
			const c =
				100 +
				(Math.min(i, 72) - 72 + (i - 79) * 0.12) *
					(symbol.startsWith("SOL") ? 0.16 : 0.01) +
				(i >= 72 && i % 2 === 0 ? -0.22 : 0);
			return {
				t: Math.floor(now / ms) * ms - (80 - i) * ms,
				o: c - 0.05,
				h: c + 0.1,
				l: c - 0.1,
				c,
				v: i === 79 ? 3 : 1,
			};
		}),
	getOrderBook: async () => ({
		bids: [{ p: 99.99, s: 160000 }],
		asks: [{ p: 100, s: 100000 }],
	}),
	getContractInfo: async () => ({
		priceTick: 0.01,
		lotSize: 0.001,
		orderSizeMin: 0.001,
		orderSizeMax: 100,
		marketOrderSizeMax: 100,
		quantoMultiplier: 1,
		minNotional: 5,
	}),
	getOpenInterest: async () => ({ openInterest: 50 }),
	getFundingRate: async () => ({ r: 0 }),
	getPositions: async () =>
		order
			? [
					{
						contract: order.contract,
						size: order.size,
						positionSide: "long",
						markPrice: 100,
						entryPrice: 100,
						leverage: 1,
					},
				]
			: [],
	getFuturesTicker: async () => ({
		last: 100,
		markPrice: 100,
		volume: 10000000,
		quoteVolume: 100000000,
	}),
	getFeeRates: async () => ({ maker: 0.0002, taker: 0.0005 }),
	setLeverage: async () => {},
	getOpenOrders: async () => [],
	getOpenConditionalOrders: async () => [],
	placeOrder: async (p: any) => {
		await p.beforeSend();
		submitted++;
		order = {
			...p,
			id: "987",
			status: "filled",
			orderType: "limit",
			positionSide: "long",
			filled: p.size,
			left: 0,
			fill_price: 100,
		};
		return order;
	},
	getOrder: async () => order,
	getOrderByClientId: async () => order,
	getExecutionFills: async () => [
		{
			id: "f1",
			contract: order.contract,
			side: "buy",
			positionSide: "long",
			orderId: "987",
			quantity: order.size,
			price: 100,
			fee: 0.01,
			feeCurrency: "USDT",
			timestamp: now,
		},
	],
} as any);
const s = await capturePortfolio({
	db,
	client,
	...cfg,
	cycle: "1",
	allowed: ["BTC", "ETH", "SOL"],
	risk,
	eventRisk: async () => ({ blocked: false, reasons: [] }),
});
const plan = baseline(s);
assert.notEqual(plan.preferred, "cash", JSON.stringify(s.blocks));
const job: any = {
	symbol: "ALL",
	sources: ["periodic"],
	environment: s.environment,
	options: { dispatchKind: "portfolio", epoch: s.epoch, cycle: s.cycle },
};
const result = await dispatchContext.run(
	{ job, leaseOwner: "fixture", valid: true, positions: [] },
	() =>
		evaluatePortfolio(db, s, {
			now: Date.now,
			assertCurrent: async () => {},
			complete: async () => ({
				text: JSON.stringify(plan),
				model: "fixture",
				usage: {},
			}),
			execute: (snapshot, v) =>
				executePortfolio(db, client, snapshot, v, async () => {}, risk),
		}),
);
assert.equal(result.reasonCode, "settled", JSON.stringify(result));
assert.equal(submitted, 1);
assert.equal(order.tif, "ioc");
assert.equal(order.price, 100);
assert.equal(
	(await db.execute("SELECT * FROM ai_position_theses")).rows.length,
	1,
);
assert.equal(
	(await db.execute("SELECT * FROM trades WHERE order_id='987'")).rows.length,
	1,
);
// A new plan can only reduce the exact position. Use a completed candle below
// the original stop and a recovered mark, so independent protection remains active.
await db.execute("UPDATE positions SET opened_at=datetime('now','-2 hours')");
const original = order;
const oldCandles = client.getFuturesCandles.bind(client);
Object.assign(client, {
	getFuturesCandles: async (...args: any[]) => {
		const bars = await oldCandles(...args);
		const last = bars.at(-1);
		Object.assign(last, { o: 95, c: 95, h: 96, l: 94 });
		return bars;
	},
	getPositions: async () =>
		order === original
			? [
					{
						contract: original.contract,
						size: original.size,
						positionSide: "long",
						markPrice: 100,
						entryPrice: 100,
						leverage: 1,
					},
				]
			: [],
	placeOrder: async (p: any) => {
		assert(p.reduceOnly);
		await p.beforeSend?.();
		submitted++;
		order = {
			...p,
			id: "988",
			status: "filled",
			filled: Math.abs(p.size),
			left: 0,
			fill_price: 100,
		};
		return order;
	},
});
const review = await capturePortfolio({
	db,
	client,
	...cfg,
	cycle: "2",
	allowed: ["BTC", "ETH", "SOL"],
	risk,
	eventRisk: async () => ({ blocked: false, reasons: [] }),
});
const proposal = baseline(review);
assert.equal(proposal.reviews.length, 1, JSON.stringify(review.holdings));
assert.equal(proposal.reviews[0].thesis, "invalidated");
proposal.reviews[0].action = "close";
proposal.preferred = "cash";
for (const c of proposal.choices) c.action = "reject";
job.options.cycle = review.cycle;
const positions = (await db.execute("SELECT * FROM positions")).rows;
const exit = await dispatchContext.run(
	{ job, leaseOwner: "fixture", valid: true, positions },
	() =>
		evaluatePortfolio(db, review, {
			now: Date.now,
			assertCurrent: async () => {},
			complete: async () => ({
				text: JSON.stringify(proposal),
				model: "fixture",
				usage: {},
			}),
			execute: (snapshot, v) =>
				executePortfolio(db, client, snapshot, v, async () => {}, risk),
		}),
);
assert(
	exit.completed,
	JSON.stringify([
		exit,
		(
			await db.execute(
				"SELECT status,receipt FROM ai_portfolio_actions WHERE action='close'",
			)
		).rows,
	]),
);
assert.equal(submitted, 2);
assert.equal(
	(await db.execute("SELECT * FROM positions WHERE ABS(quantity)>0")).rows
		.length,
	0,
);
db.close();
console.log("PASS portfolio adapter");
