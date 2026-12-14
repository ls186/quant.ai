import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { mockNativeStops } from "./helpers/protectiveStops";
Object.assign(process.env, {
	EXCHANGE: "binance",
	BINANCE_USE_TESTNET: "true",
	BINANCE_USE_WEBSOCKET: "false",
});
const { createExchangeClient } = await import(
	"../../src/services/exchangeClient"
);
const { closePositionTool } = await import(
	"../../src/tools/trading/tradeExecution"
);
const db = createClient({ url: process.env.DATABASE_URL! });
await db.executeMultiple(CREATE_TABLES_SQL);
await db.execute(
	"INSERT INTO positions(position_uid,symbol,side,quantity,entry_price,current_price,liquidation_price,unrealized_pnl,leverage,entry_order_id,opened_at,risk_profile,time_horizon) VALUES('race','BTC','long',10,100,100,50,0,5,'entry',datetime('now'),'medium_term','medium_term')",
);
let notify!: () => void, resume!: () => void;
const started = new Promise<void>((r) => (notify = r)),
	finish = new Promise<void>((r) => (resume = r));
let sent = 0,
	filled = false;
Object.assign(createExchangeClient(), mockNativeStops(), {
	getPositions: async () =>
		filled
			? []
			: [
					{
						contract: "BTC_USDT",
						size: "10",
						entryPrice: "100",
						markPrice: "100",
						leverage: "5",
						positionSide: "LONG",
					},
				],
	getFuturesAccount: async () => ({
		total: "1000",
		available: "900",
		unrealisedPnl: "0",
	}),
	getContractInfo: async () => ({
		quantoMultiplier: 1,
		orderSizeMin: 0.001,
		orderSizeMax: 1000,
		lotSize: 0.001,
		marketOrderSizeMax: 1000,
		priceTick: 0.01,
	}),
	getFeeRates: async () => ({ maker: 0.0002, taker: 0.0005 }),
	getOpenOrders: async () => [],
	getOpenConditionalOrders: async () => [],
	placeOrder: async (p: any) => {
		assert(p.reduceOnly);
		sent++;
		notify();
		await finish;
		filled = true;
		return { id: "exit", status: "open" };
	},
	getOrder: async () => ({
		id: "exit",
		contract: "BTC_USDT",
		status: "filled",
		size: "-10",
		left: "0",
		filled: 10,
		fill_price: 100,
	}),
});
const close = (percentage: number) =>
	Promise.resolve(
		closePositionTool.execute!(
			{ positionUid: "race", percentage, force: true } as any,
			{} as any,
		),
	) as Promise<any>;
const first = close(100);
await Promise.race([
	started,
	first.then((r) => {
		throw Error(JSON.stringify(r));
	}),
]);
try {
	for (const pct of [100, 50])
		assert.equal((await close(pct)).reasonCode, "execution_busy");
} finally {
	resume();
}
const result = await first;
assert(result.success, JSON.stringify(result));
assert.equal(sent, 1);
assert.equal(
	(await db.execute("SELECT * FROM trades WHERE order_id='exit'")).rows.length,
	1,
);
db.close();
console.log("inflight close races passed");
