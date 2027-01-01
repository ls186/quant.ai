import "./helpers/offlineTrading.mjs";
import "./helpers/verifiedBinance";
import assert from "node:assert/strict";
import { createClient } from "../../src/database/runtimeClient";
import { acquireDatabaseWrite, databaseWriteKey } from "../../src/database/writeCoordinator";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { bindRuntimeOwner, quantEnvironment } from "../../src/quant/environment";
import { tryAcquireTradeExecution } from "../../src/utils/tradeExecutionLock";
import { stopDetails } from "./helpers/protectiveStops";

Object.assign(process.env, {
	EXCHANGE: "binance", BINANCE_USE_TESTNET: "true", TOKENIZED_STOCK_MODULE_ENABLED: "true",
	TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE: "testnet", TOKENIZED_STOCK_CONTRACT_ENABLED: "true",
	TOKENIZED_STOCK_CONTRACT_WATCHLIST: "NVDAUSDT,TSLAUSDT",
	TRADING_ACCOUNT_ID: "offline-resting-equity",
});
const db = createClient({ url: process.env.DATABASE_URL! });
const service = await import("../../src/services/tokenizedStockContractTradingService");
const { parseBinanceUserDataPayload, binanceUserDataStream: stream } = await import("../../src/services/binanceUserDataStream");
const nowMs = Date.parse("2026-12-16T15:30:00Z");
const env = quantEnvironment().id;
const id = "eqr0123456789abcdef0123";
const orderId = "9223372036854775801";
const symbol = "NVDAUSDT", contract = "NVDA_USDT";
const hint = { symbol, clientOrderId: id };
const order = {
	id: orderId, clientOrderId: id, contract, size: "1", left: "0", filled: "1",
	fill_price: "99", status: "finished", positionSide: "long", orderType: "limit", reduceOnly: false,
};
const event = {
	e: "ORDER_TRADE_UPDATE",
	o: { s: symbol, c: id, ot: "LIMIT", o: "LIMIT", x: "TRADE", X: "FILLED", f: "GTX", S: "BUY", ps: "LONG",
		// The stream is a wake-up only. Neither its numeric ID nor its quantities/prices are proof.
		i: Number(orderId), z: "900", ap: "9999", T: nowMs - 200 },
};
const calls: string[] = [];
let takeProfit: { id: string; contract: string; side: "long"; triggerPrice: number; active: boolean } | null = null;
const client = {
	getPositions: async () => [{ contract, size: 1, positionSide: "long", entryPrice: 99, markPrice: 100, leverage: 2 }],
	getContractInfo: async () => ({ priceTick: 0.01, quantoMultiplier: 1 }),
	getFuturesTicker: async () => ({ markPrice: 100, last: 100 }),
	getOrder: async (oid: string, name?: string) => {
		assert.equal(oid, orderId);
		assert.equal(name, contract);
		calls.push("receipt");
		return order;
	},
	getExecutionFills: async () => [{
		id: "trade", orderId, contract, feeCurrency: "USDT", side: "buy" as const, positionSide: "long" as const,
		price: 99, quantity: 1, fee: 0.02, realizedPnl: 0, timestamp: nowMs - 200,
	}],
	placeProtectiveStop: async (name: string, side: string, price: number) => {
		assert.deepEqual([name, side, price], [contract, "long", 90]);
		calls.push("stop");
		// The ledger is now committed but the native stop ID is not persisted.
		// A concurrent protection pass must not install a second stop.
		if (calls.filter(call => call === "stop").length === 1) {
			const concurrent = await service.syncTokenizedStockPositionProtections({ client, nowMs });
			assert.equal(concurrent.length, 0);
		}
		return "sl-1";
	},
	getProtectiveStop: async () => {
		calls.push("verify");
		return stopDetails(contract, "sl-1", "long", 90);
	},
	findNativeTakeProfit: async () => takeProfit,
	placeNativeTakeProfit: async (name: string, side: "long" | "short", price: number) => {
		calls.push("tp");
		assert.equal(side, "long");
		takeProfit = { id: "tp-1", contract: name, side, triggerPrice: price, active: true };
		return "tp-1";
	},
	cancelNativeTakeProfit: async () => assert.fail("unexpected TP cancel"),
	cancelOrder: async () => assert.fail("unexpected entry cancel"),
	placeOrder: async () => assert.fail("no new trading decision"),
};
async function counts() {
	return (await db.execute(`SELECT (SELECT count(*) FROM tokenized_stock_contract_positions) AS positions,
		(SELECT count(*) FROM tokenized_stock_contract_trades) AS trades`)).rows.map(r => [r.positions, r.trades])[0];
}
try {
	await db.executeMultiple(CREATE_TABLES_SQL);
	await bindRuntimeOwner(db, env);
	await service.listTokenizedStockRestingOrders();
	await db.execute({
		sql: `INSERT INTO tokenized_stock_resting_orders
			(id,order_id,environment,execution_mode,symbol,contract,side,limit_price,quantity,leverage,margin_usdt,
			notional_usdt,stop_loss,take_profit,invalidation_price,runaway_price,ttl_minutes,expires_at,source,status,created_at,updated_at)
			VALUES (?,?,?,'testnet',?,?,'long',99,1,2,49.5,99,90,110,91,105,60,?,'us_equity_quant:xsec_momentum','open',?,?)`,
		args: [id, orderId, env, symbol, contract, new Date(nowMs + 3600000).toISOString(),
			new Date(nowMs - 1000).toISOString(), new Date(nowMs - 1000).toISOString()],
	});

	// A position update may arrive before the fill event or the 5s poll.
	const early = await service.syncTokenizedStockPositionProtections({ client, nowMs });
	assert(!early.some(a => a.action === "external_open_reconciled"), "pending GTX fill was imported as a manual position");
	assert.deepEqual(await counts(), [0, 0]);
	// An unrelated writer must be able to run while the exchange history is
	// being fetched. Trading on the same contract invalidates that snapshot.
	let writerRan = false;
	const external = await service.syncTokenizedStockPositionProtections({
		nowMs,
		client: {
			...client,
			getPositions: async () => [{ ...(await client.getPositions())[0], contract: "TSLA_USDT" }],
			getExecutionFills: async () => {
				const key = databaseWriteKey(process.env.DATABASE_URL!);
				assert(key);
				const done = await acquireDatabaseWrite(key, "concurrent-ledger-write", 200);
				done();
				writerRan = true;
				const unlock = tryAcquireTradeExecution("TSLA", false);
				assert(unlock);
				unlock();
				return [];
			},
		},
	});
	assert(writerRan, "network read held the database writer");
	assert.deepEqual(external, []);
	assert.deepEqual(await counts(), [0, 0]);
	assert.deepEqual(parseBinanceUserDataPayload(event).equityFill, hint);
	for (const patch of [{ c: "manual" }, { c: "eqr" }, { x: "NEW" }, { X: "PARTIALLY_FILLED" }, { ot: "STOP_MARKET" },
		{ R: true }, { cp: true }, { f: "IOC" }]) {
		assert.equal(parseBinanceUserDataPayload({ ...event, o: { ...event.o, ...patch } }).equityFill, undefined);
	}
	const check = service.syncTokenizedStockRestingFill;
	for (const other of [{ ...hint, symbol: "BTCUSDT" }, { ...hint, clientOrderId: "eqr" + "0".repeat(20) }]) {
		await check(other, { client, nowMs });
	}
	for (const mode of ["dry_run", "live"]) {
		await db.execute({ sql: "UPDATE tokenized_stock_resting_orders SET execution_mode=?", args: [mode] });
		await check(hint, { client, nowMs });
	}
	await db.execute("UPDATE tokenized_stock_resting_orders SET execution_mode='testnet', environment='other'");
	await check(hint, { client, nowMs });
	await db.execute({ sql: "UPDATE tokenized_stock_resting_orders SET environment=?", args: [env] });
	// An add to an existing position stays with the regular partial/merge path.
	await db.execute({ sql: "UPDATE tokenized_stock_resting_orders SET intent_note=?", args: [JSON.stringify({ addToPositionId: "existing" })] });
	assert.equal(await check(hint, { client, nowMs }), "ignored");
	await db.execute("UPDATE tokenized_stock_resting_orders SET intent_note=NULL");
	const release = tryAcquireTradeExecution(symbol, false)!;
	try {
		assert.equal(await check(hint, { client, nowMs }), "busy");
		const edit = await service.modifyTokenizedStockRestingOrder({ id, stopLoss: 92 }, { client });
		assert.equal(edit.success, false, "busy edit was reported as successful");
		assert.equal(edit.state, "reconciling", edit.message);
		const cancel = await service.cancelTokenizedStockRestingOrder({ id }, { client, nowMs });
		assert.equal(cancel.state, "reconciling");
	} finally { release(); }
	assert.deepEqual(calls, []);
	assert((await service.modifyTokenizedStockRestingOrder({ id, stopLoss: 91 }, { client })).success);
	assert.equal((await service.listTokenizedStockRestingOrders({ activeOnly: true }))[0].stopLoss, 91);
	assert((await service.modifyTokenizedStockRestingOrder({ id, stopLoss: 90 }, { client })).success);
	for (const patch of [{ status: "open", filled: "0" }, { status: "open", filled: "0.4" }]) {
		await check(hint, { client: { ...client, getOrder: async () => ({ ...order, ...patch }) }, nowMs });
	}
	for (const patch of [{ id: "other" }, { clientOrderId: "other" }, { contract: "OTHER_USDT" }, { reduceOnly: true },
		{ orderType: "market" }, { size: "-1" }, { positionSide: "short" }, { closePosition: true }, { filled: "0.8" }]) {
		await assert.rejects(check(hint, { client: { ...client, getOrder: async () => ({ ...order, ...patch }) }, nowMs }), /receipt_mismatch/);
	}
	const fill = (await client.getExecutionFills())[0];
	// If a poll or cancel follows a rejected notification, it must not
	// silently accept the same contradictory order.
	for (const wrong of [{ positionSide: "short" }, { orderType: "market" }, { closePosition: true }, { size: "-1" }, { filled: "1.1" }]) {
		const contradictory = { ...client,
			getFuturesAccount: async () => { throw Error("offline"); },
			getOrder: async () => ({ ...order, ...wrong }), cancelOrder: async () => {},
		};
		const polled = await service.syncTokenizedStockRestingOrders({ client: contradictory, nowMs, onlyId: id });
		assert.equal(polled.actions[0]?.action, "error");
		assert.match(polled.actions[0].detail, /receipt_mismatch/);
		const cancelled = await service.cancelTokenizedStockRestingOrder({ id }, { client: contradictory, nowMs });
		assert.equal(cancelled.state, "reconciling");
		assert.deepEqual(await counts(), [0, 0]);
	}
	for (const trades of [[], [{ ...fill, quantity: 0.25 }], [{ ...fill, contract: "OTHER_USDT" }],
		[{ ...fill, timestamp: 0 }], [{ ...fill, price: Infinity }], [{ ...fill, fee: NaN }],
		[{ ...fill, quantity: 0.5 }, { ...fill, quantity: 0.5 }]]) {
		const missing = await check(hint, {
			client: { ...client, getOrder: async () => order, getExecutionFills: async () => trades }, nowMs,
		});
		assert.equal(missing, "ignored", "early settlement must wait for complete trade evidence");
	}
	assert.deepEqual(await counts(), [0, 0]);
	assert.deepEqual(calls, []);

	// Pause the poll after its initial order list, then race two notifications against it.
	let resume!: () => void, entered!: () => void;
	const paused = new Promise<void>(resolve => { entered = resolve; });
	const wait = new Promise<void>(resolve => { resume = resolve; });
	const poll = service.syncTokenizedStockRestingOrders({
		client: { ...client, getFuturesAccount: async () => { entered(); await wait; throw Error("offline"); } }, nowMs,
	});
	await paused;
	try {
		await Promise.all([check(hint, { client, nowMs }), check(hint, { client, nowMs })]);
		assert.deepEqual(calls, ["receipt", "stop", "verify", "tp"]);
	} finally { resume(); }
	const result = await poll;
	assert.equal(result.settled, 0);
	assert.equal((await service.modifyTokenizedStockRestingOrder({ id, stopLoss: 92 }, { client })).success, false);
	await check(hint, { client, nowMs });
	assert.deepEqual(calls, ["receipt", "stop", "verify", "tp"]);
	assert.deepEqual(await counts(), [1, 1]);
	const row = (await db.execute("SELECT * FROM tokenized_stock_contract_positions")).rows[0];
	assert.deepEqual([row.quantity, row.entry_price, row.native_stop_order_id, JSON.parse(String(row.metadata_json)).nativeTpOrderId],
		[1, 99, "sl-1", "tp-1"]);
	assert.equal((await db.execute("SELECT status FROM tokenized_stock_resting_orders")).rows[0].status, "filled");
	// Exercise the actual stream dispatcher on a second, short leg. The
	// notification arrives while the placement lock is held, followed by a burst.
	const shortId = "eqr22222222222222222222";
	const shortOrderId = "9223372036854775802";
	const shortSymbol = "TSLAUSDT", shortContract = "TSLA_USDT";
	await db.execute({
		sql: `INSERT INTO tokenized_stock_resting_orders
			(id,order_id,environment,execution_mode,symbol,contract,side,limit_price,quantity,leverage,margin_usdt,
			notional_usdt,stop_loss,invalidation_price,runaway_price,ttl_minutes,expires_at,source,status,created_at,updated_at)
			VALUES (?,?,?,'testnet',?,?,'short',100,1,2,50,100,110,109,95,60,?,'us_equity_quant:xsec_momentum','open',?,?)`,
		args: [shortId, shortOrderId, env, shortSymbol, shortContract, new Date(nowMs + 3600000).toISOString(),
			new Date(nowMs - 1000).toISOString(), new Date(nowMs - 1000).toISOString()],
	});
	const { BinanceClient } = await import("../../src/services/binanceClient");
	const shortEvent = { ...event, o: { ...event.o, c: shortId, s: shortSymbol, ps: "SHORT", S: "SELL" } };
	let reads = 0, stops = 0;
	const shortClient = {
		...client,
		getOrder: async () => {
			reads++;
			return { ...order, id: shortOrderId, clientOrderId: shortId, contract: shortContract,
				size: "-1", positionSide: "short", fill_price: "100" };
		},
		getExecutionFills: async () => [{ ...fill, id: "short", orderId: shortOrderId, contract: shortContract,
			positionSide: "short" as const, side: "sell" as const, price: 100, timestamp: fill.timestamp + 28397 }],
		placeProtectiveStop: async (name: string, side: string, price: number) => {
			assert.deepEqual([name, side, price], [shortContract, "short", 110]);
			stops++;
			return "sl-short";
		},
		getProtectiveStop: async () => stopDetails(shortContract, "sl-short", "short", 110),
	};
	Object.assign(BinanceClient.prototype, shortClient);
	const unlock = tryAcquireTradeExecution(shortSymbol, true)!;
	try {
		Object.assign(stream, { running: true });
		for (let i = 0; i < 25; i++) stream.handleParsedMessage(shortEvent);
		await new Promise(resolve => setTimeout(resolve, 25));
		assert.equal(reads, 0);
		unlock();
		const deadline = Date.now() + 2500;
		while (!stops && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
		assert.deepEqual([reads, stops], [1, 1]);
		assert.deepEqual(await counts(), [2, 2]);
	} finally {
		unlock();
		stream.stop();
	}
	const { equityRestingTimings } = await import("../../src/services/equityRestingTimings");
	const leg = { id, side: "long" as const, environment: env, executionMode: "testnet" as const, updatedAt: new Date(nowMs).toISOString() };
	equityRestingTimings.pair(leg, { ...leg, id: shortId, side: "short", updatedAt: new Date(nowMs + 2449).toISOString() });
	const timing = equityRestingTimings.snapshot(env);
	assert.equal(timing.fills.length, 2);
	assert(timing.fills.every(f => f.source === "stream" && f.stopVerifiedMs !== null));
	assert.deepEqual(timing.fills.map(f => f.takeProfitRequested), [true, false]);
	assert.deepEqual(timing.pairs[0], { ackGapMs: 2449, firstFillGapMs: 28397 });
	assert.equal(equityRestingTimings.snapshot("other").fills.length, 0);
	assert(!JSON.stringify(timing).includes(id));
	assert(!JSON.stringify(timing).includes(env));
	// Even if the stop fails, the internal close must not touch a larger,
	// unexplained exchange position. Halt new risk and keep the evidence.
	const mismatchId = "eqr33333333333333333333";
	const mismatchOid = "9223372036854775803";
	await db.execute({
		sql: `INSERT INTO tokenized_stock_resting_orders
			(id,order_id,environment,execution_mode,symbol,contract,side,limit_price,quantity,leverage,margin_usdt,
			notional_usdt,stop_loss,invalidation_price,runaway_price,ttl_minutes,expires_at,source,status,created_at,updated_at)
			SELECT ?,?,environment,execution_mode,'AAPLUSDT','AAPL_USDT',side,limit_price,quantity,leverage,margin_usdt,
			notional_usdt,stop_loss,invalidation_price,runaway_price,ttl_minutes,expires_at,source,'open',created_at,updated_at
			FROM tokenized_stock_resting_orders WHERE id=?`,
		args: [mismatchId, mismatchOid, id],
	});
	let emergencyOrders = 0, snapshots = 0;
	await assert.rejects(check({ symbol: "AAPLUSDT", clientOrderId: mismatchId }, {
		nowMs,
		client: {
			...client,
			getOrder: async () => ({ ...order, id: mismatchOid, clientOrderId: mismatchId, contract: "AAPL_USDT" }),
			getExecutionFills: async () => [{ ...fill, id: "mismatch", orderId: mismatchOid, contract: "AAPL_USDT" }],
			getPositions: async () => {
				snapshots++;
				return [{ ...(await client.getPositions())[0], contract: "AAPL_USDT", size: 2 }];
			},
			getContractInfo: async () => ({ priceTick: 0.01, quantoMultiplier: 1, lotSize: 0.01, orderSizeMin: 0.01, marketOrderSizeMax: 1000 }),
			placeProtectiveStop: async () => { throw Error("offline stop rejected"); },
			placeOrder: async () => { emergencyOrders++; throw Error("unexpected order"); },
		},
	}), /紧急平仓待核验/);
	assert.deepEqual([snapshots, emergencyOrders], [1, 0]);
	const { getAccountHalt } = await import("../../src/services/accountSafety");
	assert.match((await getAccountHalt(db))?.reason ?? "", /^equity_resting_emergency_close_unconfirmed:/);
	assert.deepEqual(await counts(), [3, 3]);
	console.log("Equity resting fill ownership, receipt and protection races passed");
} finally {
	db.close();
}
