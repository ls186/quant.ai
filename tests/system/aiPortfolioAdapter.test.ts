import { getAccountHalt, latchAccountHalt, clearAccountHaltAfterReconciliation } from "../../src/services/accountSafety";
import { bindRuntimeOwner } from "../../src/quant/environment";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
const emergency = process.argv.includes("--missing-stop");
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { defaults } from "../../src/portfolio/policy";
import { auditCycle } from "../../src/portfolio/audit";
import { decisionSource } from "../../src/portfolio/decisionHistory";
import { history, saveConfiguration } from "../../src/portfolio/store";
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
import { recoverQuantOrders } from "../../src/quant/orderRecovery";
import { recoverPortfolio } from "../../src/portfolio/recovery";
process.env.TRADING_ACCOUNT_ID = "offline-aiPortfolioAdapter";
assert.equal(process.env.BINANCE_API_KEY, "offline-fixture");
const db = createClient({ url: process.env.DATABASE_URL! });
const now = Date.now();
await db.executeMultiple(CREATE_TABLES_SQL);
await bindRuntimeOwner(db);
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
const { BinanceClient } = await import("../../src/services/binanceClient");
BinanceClient.prototype.getAllContracts = async () => ["BTC","ETH","SOL"].map(base => ({
	name: base+"_USDT", status:"TRADING",contractType:"PERPETUAL",quoteAsset:"USDT",marginAsset:"USDT"
}));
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
				t: Math.floor(Date.now() / ms) * ms - (80 - i) * ms,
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
		return emergency ? order : { ...order, submissionReceipt: { ...order } };
	},
	getOrder: async () => {
		if (!stopPosts) readsBeforeStop++;
		return order;
	},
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
let readsBeforeStop = 0, localRowsAtStop = -1;
let stopPosts = 0,
	lookups = 0,
	stopClientId = "";
const post = client.placeProtectiveStop!.bind(client);
Object.assign(client, {
	placeProtectiveStop: async (
		contract: string,
		side: "long" | "short",
		price: number,
		key: string,
	) => {
		stopPosts++;
		localRowsAtStop = (await db.execute("SELECT * FROM positions")).rows.length;
		stopClientId = key;
		if (!emergency) await post(contract, side, price, key);
		throw Error("ECONNRESET");
	},
	getProtectiveStopByClientId: async (contract: string, key: string) => {
		assert.equal(key, stopClientId);
		if (++lookups === 1 || emergency) return null;
		return client.getProtectiveStop!(contract, "native-stop");
	},
});
let conflictingClose = true;
if (emergency) {
	const enter = client.placeOrder.bind(client),
		positions = client.getPositions.bind(client);
	const fills = client.getExecutionFills.bind(client);
	const lookup = client.getOrder.bind(client);
	let exitOrder: any;
	Object.assign(client, {
		getPositions: async () => (exitOrder ? [] : positions()),
		placeOrder: async (p: any) => {
			if (!p.reduceOnly) return enter(p);
			assert.equal(p.contract, order.contract);
			assert.equal(p.size, -order.size);
			await p.beforeSend?.();
			submitted++;
			return (exitOrder = {
				...p,
				id: "988",
				status: "filled",
				filled: order.size,
				left: 0,
				fill_price: 100,
			});
		},
		getOrder: async (id: string, contract: string) => exitOrder ?? lookup(id, contract),
		getExecutionFills: async (...args: any[]) => {
			const open = await (fills as any)(...args);
			return exitOrder
				? [
						...open,
						{
							...open[0],
							id: "f2",
							side: conflictingClose ? "buy" : "sell",
							orderId: "988",
						},
					]
				: open;
		},
	});
}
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
assert.equal(stopPosts, 1, JSON.stringify(result));
assert.equal(localRowsAtStop, 0, "native stop must precede position accounting");
assert.equal(readsBeforeStop, emergency ? 1 : 0, "only bare ACK needs a read before protection");
assert(lookups >= 2);
if (emergency) {
	assert.equal(submitted, 2, JSON.stringify(result));
	assert.equal(result.reasonCode, "receipt_pending");
	assert.equal(
		(await db.execute("SELECT status FROM account_risk_reservations")).rows[0]
			.status,
		"uncertain",
	);
	conflictingClose = false;
	// Match startup: settle the emergency close before reconciling its portfolio reservation.
	const recovered = await recoverQuantOrders(db, client);
	assert.deepEqual(recovered.map(item => item.status), ["completed"], JSON.stringify(recovered));
	await recoverPortfolio(db, client);
	const settledState = async () => ({
		trades: (await db.execute("SELECT order_id,type,fee,quantity FROM trades ORDER BY type")).rows,
		reservations: (await db.execute("SELECT status,remaining FROM account_risk_reservations")).rows,
		halt: (await db.execute("SELECT value FROM system_config WHERE key='safety:account_halt'")).rows,
	});
	const settled = await settledState();
	assert.deepEqual(settled.trades.map(row => [row.type, row.fee]), [["close", 0.02], ["open", 0.01]]);
	assert.deepEqual(settled.reservations.map(row => [row.status, row.remaining]), [["released", 0]]);
	assert.deepEqual(await recoverQuantOrders(db, client), []);
	await recoverPortfolio(db, client);
	assert.deepEqual(await settledState(), settled, "repeated startup must not change settlement or halt");
	assert.equal(submitted, 2);
	assert.equal(stopPosts, 1);
	assert.equal((await db.execute("SELECT fee FROM trades WHERE type='open'")).rows[0].fee,0.01);
	assert.equal((await db.execute("SELECT fee FROM trades WHERE type='close'")).rows[0].fee,0.02);
	assert.equal(
		(await db.execute("SELECT count(*) n FROM positions WHERE ABS(quantity)>0"))
			.rows[0].n,
		0,
	);
	assert.equal(
		(await db.execute("SELECT reason FROM ai_portfolio_cycles")).rows[0].reason,
		"closed_after_fill",
	);
	assert.equal(
		(await db.execute("SELECT remaining FROM account_risk_reservations"))
			.rows[0].remaining,
		0,
	);
	assert.equal(
		(await db.execute("SELECT status FROM native_protection_intents")).rows[0]
			.status,
		"submitted",
	);
	assert(
		JSON.parse(
			String(
				(
					await db.execute(
						"SELECT value FROM system_config WHERE key='safety:account_halt'",
					)
				).rows[0].value,
			),
		).closeRequired,
	);
	db.close();
	console.log("PASS unprotected portfolio emergency close");
} else {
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
	assert.equal((await db.execute("SELECT fee FROM trades WHERE type='open'")).rows[0].fee, 0.01);
	const original = order;
	const oldCandles = client.getFuturesCandles.bind(client);
	Object.assign(client, {
		getExecutionFills: async () => [0,1].map(i=>({
			id: "exit-"+i, contract:original.contract, side:"sell", positionSide:"long",
			orderId:"988", quantity:original.size/2, price:100, fee:i ? 0.002 : 0.003,
			feeCurrency:"USDT", timestamp:Date.now(),
		})),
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
	const closed = (await db.execute("SELECT fee,pnl FROM trades WHERE type='close'")).rows[0];
	assert.equal(closed.fee,0.015);
	assert.equal(closed.pnl,-0.015);
	// Verify IOC slight adverse price drift within approved band succeeds while out-of-band drift rejects with portfolio_quote.
	{
		await db.execute("UPDATE trades SET timestamp=datetime('now','-6 hours')");
		let liveBid = 99.99, liveAsk = 100;
		let driftedOrder: any = null;
		let driftSubmitted = 0;
		Object.assign(client, {
			getFuturesCandles: oldCandles,
			getOrderBook: async () => ({
				bids: [{ p: liveBid, s: 160000 }],
				asks: [{ p: liveAsk, s: 100000 }],
			}),
			getPositions: async () =>
				driftedOrder
					? [{
						contract: driftedOrder.contract,
						size: driftedOrder.size,
						positionSide: "long",
						markPrice: driftedOrder.fill_price,
						entryPrice: driftedOrder.fill_price,
						leverage: 1,
					}]
					: [],
			placeOrder: async (p: any) => {
				await p.beforeSend();
				driftSubmitted++;
				driftedOrder = {
					...p,
					id: "990",
					status: "filled",
					orderType: "limit",
					positionSide: "long",
					filled: p.size,
					left: 0,
					fill_price: p.price,
				};
				return { ...driftedOrder, submissionReceipt: { ...driftedOrder } };
			},
			getOrder: async () => driftedOrder,
			getOrderByClientId: async () => driftedOrder,
			getExecutionFills: async () => driftedOrder ? [{
				id: "f-drift",
				contract: driftedOrder.contract,
				side: "buy",
				positionSide: "long",
				orderId: "990",
				quantity: driftedOrder.size,
				price: driftedOrder.fill_price,
				fee: 0.01,
				feeCurrency: "USDT",
				timestamp: Date.now(),
			}] : [],
			placeProtectiveStop: async (contract: string, side: "long" | "short", price: number, key: string) =>
				post(contract, side, price, key),
			getProtectiveStopByClientId: async (contract: string) =>
				client.getProtectiveStop!(contract, "native-stop"),
		});
		// Out-of-band jump (+2%) must still be rejected with portfolio_quote and 0 orders sent.
		const sOut = await capturePortfolio({
			db, client, ...cfg, cycle: "3", allowed: ["BTC", "ETH", "SOL"], risk,
			eventRisk: async () => ({ blocked: false, reasons: [] }),
		});
		const pOut = baseline(sOut);
		assert.notEqual(pOut.preferred, "cash");
		job.options.cycle = sOut.cycle;
		const resOut = await dispatchContext.run(
			{ job, leaseOwner: "fixture", valid: true, positions: [] },
			() => evaluatePortfolio(db, sOut, {
				now: Date.now,
				assertCurrent: async () => {},
				complete: async () => {
					liveBid = 101.99; liveAsk = 102.00;
					return { text: JSON.stringify(pOut), model: "fixture", usage: {} };
				},
				execute: (snapshot, v) => executePortfolio(db, client, snapshot, v, async () => {}, risk),
			}),
		);
		assert.equal(resOut.reasonCode, "portfolio_quote", JSON.stringify(resOut));
		assert.equal(driftSubmitted, 0);
		const [blocked] = await history(db, sOut.environment, 1, sOut.snapshotId);
		const selected = blocked.actions.find(a => a.action === "select")!;
		assert.equal(selected.status, "released");
		const {quoteRejection} = JSON.parse(String(selected.receipt));
		assert.deepEqual(auditCycle(blocked).audit.quoteRejection,quoteRejection);
		const {receivedAt, blockedAt, ...details} = quoteRejection;
		assert(receivedAt >= sOut.asOf && receivedAt <= blockedAt && blockedAt <= Date.now());
		const [low, high] = sOut.candidates.find(c => c.id === pOut.preferred)!.range;
		assert.deepEqual(details, {stage:"before_submission", symbol:sOut.candidates.find(c => c.id === pOut.preferred)!.quote.symbol, side:"long", bookSide:"ask",
			price:102, snapshotPrice:100, low, high});
		const reserved = (await db.execute({sql:"SELECT status,remaining FROM account_risk_reservations WHERE id=?",
			args:[selected.intent_id]})).rows[0];
		assert.equal(reserved.status, "released");
		assert.equal(reserved.remaining, 0);

		// Only the final book loses depth. Both allocation failure and a smaller valid
		// allocation must release the IOC reservation without dispatch.
		for (const depth of [0.01, 0.1]) {
			liveBid = 99.99; liveAsk = 100;
			const s = await capturePortfolio({
				db, client, ...cfg, cycle: "depth-" + depth, allowed: ["BTC", "ETH", "SOL"], risk,
				eventRisk: async () => ({ blocked: false, reasons: [] }),
			});
			const plan = baseline(s);
			job.options.cycle = s.cycle;
			const thin = Object.assign(Object.create(client), {
				getOrderBook: async () => ({bids:[{p:liveBid,s:160000}],asks:[{p:liveAsk,s:depth}]}),
			});
			const result = await dispatchContext.run({ job, leaseOwner: "fixture", valid: true, positions: [] },
				() => evaluatePortfolio(db, s, {
					now: Date.now, assertCurrent: async () => {},
					complete: async () => ({ text: JSON.stringify(plan), model: "fixture", usage: {} }),
					execute: (snapshot, v) => executePortfolio(db, thin, snapshot, v, async () => {}, risk),
				}));
			assert.equal(result.reasonCode, "budget_changed");
			assert.equal(driftSubmitted, 0);
			const [cycle] = await history(db, s.environment, 1, s.snapshotId);
			const action = cycle.actions.find(a => a.action === "select")!;
			assert.equal(action.status, "released");
			const {budgetRejection} = JSON.parse(String(action.receipt));
			assert.equal(budgetRejection.reason, depth === 0.01 ? "minimum_order" : "micro_drift");
			assert.equal(budgetRejection.capacity, depth * 100);
			assert.equal(budgetRejection.execution, "ioc");
			if (depth === 0.1) {
				assert.equal(budgetRejection.limit, "liquidity");
				assert.deepEqual(budgetRejection.failures.map((f: any) => f.check), ["quantity"]);
			}
			assert.equal(auditCycle(cycle).audit.group, "blocked");
			assert.deepEqual(auditCycle(cycle).audit.budgetRejection, budgetRejection);
		}
		// In-band slight adverse drift (+0.08%, inside approved band) must succeed and respect range & risk cap.
		liveBid = 99.99; liveAsk = 100.00;
		const sIn = await capturePortfolio({
			db, client, ...cfg, cycle: "4", allowed: ["BTC", "ETH", "SOL"], risk,
			eventRisk: async () => ({ blocked: false, reasons: [] }),
		});
		const pIn = baseline(sIn);
		const picked = sIn.candidates.find((c) => c.id === pIn.preferred)!;
		assert(picked.range[1] > 100.1, `expected wider range[1] > 100.1, got ${picked.range[1]}`);
		job.options.cycle = sIn.cycle;
		const resIn = await dispatchContext.run(
			{ job, leaseOwner: "fixture", valid: true, positions: [] },
			() => evaluatePortfolio(db, sIn, {
				now: Date.now,
				assertCurrent: async () => {},
				complete: async () => {
					liveBid = 100.07; liveAsk = 100.08;
					return { text: JSON.stringify(pIn), model: "fixture", usage: {} };
				},
				execute: (snapshot, v) => executePortfolio(db, client, snapshot, v, async () => {}, risk),
			}),
		);
		assert.equal(resIn.reasonCode, "settled", JSON.stringify(resIn));
		const [settled] = await history(db,sIn.environment,1,sIn.snapshotId);
		assert.equal(auditCycle(settled).audit.filled,true);
		assert.equal(driftSubmitted, 1);
		assert(driftedOrder.price > 100 && driftedOrder.price <= picked.range[1], `unexpected drifted price ${driftedOrder.price}`);
		const driftedPos = (
			await db.execute({
				sql: "SELECT entry_price, stop_loss, profit_target FROM positions WHERE symbol = ? AND ABS(quantity) > 0",
				args: [picked.quote.symbol],
			})
		).rows[0];
		assert(driftedPos, "expected opened portfolio position row");
		const expectedFallbackTp =
			picked.quote.side === "long"
				? picked.quote.entry + (picked.quote.entry - picked.quote.stop) * 3
				: Math.max(picked.quote.entry - (picked.quote.stop - picked.quote.entry) * 3, picked.quote.entry * 0.1);
		assert(
			Number(driftedPos.profit_target) > 0 &&
				Math.abs(Number(driftedPos.profit_target) - expectedFallbackTp) <= 0.02,
			`expected 3R fallback profit_target near ${expectedFallbackTp}, got ${driftedPos.profit_target}`,
		);
	}
	// Verify AI Portfolio v2 execution fixes:
	// (a) Portfolio GTX uses 90-minute TTL and does not fail resting_budget_changed when margin > equity*0.15;
	// (b) currentEntry survives <= 5% micro-drift in equity/budget while still rejecting a large budget collapse.
	{
		await db.execute("DELETE FROM positions");
		await db.execute("DELETE FROM trades");
		await db.execute("DELETE FROM account_risk_reservations");
		await db.execute("DELETE FROM ai_position_theses");
		const origRestingEnv = process.env.LLM_RESTING_LIMIT_ORDER_ENABLED;
		const origLoopsEnv = process.env.TRADING_LOOPS_ENABLED;
		process.env.LLM_RESTING_LIMIT_ORDER_ENABLED = "true";
		process.env.TRADING_LOOPS_ENABLED = "true";
		try {
			await (await import("../../src/system/operationMode")).setOperationMode("trading_loop");
			const gtxCfg = await saveConfiguration(db, {
				...defaults,
				mode: "execute",
				resting: true,
				leverage: 2,
				riskPercent: 0.8,
				tradeLoss: 2.5,
				aiLoss: 5,
				dailyLoss: 10,
				accountLoss: 15,
				marginLimit: 80,
				grossLimit: 250,
				sideLimit: 250,
				symbolLimit: 200,
			});
			let liveEquity = 290;
			let liveAvailable = 250;
			let restingSubmitted = 0;
			const gtxRisk = (): any => ({
				status: "verified",
				basis: "exchange_equity",
				currentEquity: liveEquity,
				remainingLossCapacity: null,
				blockNew: false,
				warn: false,
				observedAt: new Date().toISOString(),
			});
			const gtxClient = Object.assign(Object.create(Object.getPrototypeOf(client)), client, {
				getFuturesAccount: async () => ({
					total: liveEquity,
					available: liveAvailable,
					unrealisedPnl: 0,
				}),
				getPositions: async () => [],
				getOrderBook: async () => ({
					bids: [{ p: 99.99, s: 160000 }],
					asks: [{ p: 100, s: 100000 }],
				}),
				getOpenOrders: async () => [],
				getPendingOrderRisk: async () => [],
				placeOrder: async (p: any) => {
					await p.beforeSend?.();
					restingSubmitted++;
					return {
						...p,
						id: "gtx-901",
						status: "open",
						orderType: "limit",
						positionSide: "long",
						filled: 0,
						left: p.size,
					};
				},
				getOrder: async () => ({
					id: "gtx-901",
					status: "open",
					filled: 0,
					left: 1,
				}),
			});
			for (const kind of ["read", "valuation", "conditional"]) {
				const bad = await capturePortfolio({
					db, client: gtxClient, ...gtxCfg, cycle: "gtx-fault-" + kind,
					allowed: ["BTC", "ETH", "SOL"], risk: gtxRisk,
					eventRisk: async () => ({ blocked: false, reasons: [] }),
				});
				const plan = baseline(bad);
				plan.choices.find(c => c.action === "select")!.execution = "gtx";
				job.options.epoch = bad.epoch;
				job.options.cycle = bad.cycle;
				let atTransport = false;
				const faulty = Object.assign(Object.create(gtxClient), {
					getOpenConditionalOrders: async () => atTransport ? [{ algoId: "801", symbol: "SOLUSDT", reduceOnly: true }] : [],
					placeOrder: async (request: any) => {
						atTransport = true;
						return gtxClient.placeOrder(request);
					},
					getPositions: async () => {
						if (kind === "conditional") return [];
						if (kind === "read") throw Error("private adapter response");
						return [{ contract: "BNB_USDT", size: "0.06", positionSide: "LONG" }];
					},
				});
				const denied = await dispatchContext.run(
					{ job, leaseOwner: "fixture", valid: true, positions: [] },
					() => evaluatePortfolio(db, bad, {
						now: Date.now, assertCurrent: async () => {},
						complete: async () => ({ text: JSON.stringify(plan), model: "fixture", usage: {} }),
						execute: (snapshot, v) => executePortfolio(db, faulty, snapshot, v, async () => {}, gtxRisk),
					}),
				);
				if (kind === "conditional") {
					assert(atTransport);
					assert.equal(denied.reasonCode, "conditional_without_position", JSON.stringify(denied));
					await recoverPortfolio(db, gtxClient);
					await recoverPortfolio(db, gtxClient);
					const released = await db.execute({
						sql: `SELECT r.status,r.remaining,o.status AS resting_status,o.order_id,o.cancel_reason
							FROM account_risk_reservations r JOIN llm_resting_orders o ON o.id=r.id
							WHERE r.cycle_id=?`,
						args: [bad.snapshotId],
					});
					assert.deepEqual(released.rows.map(r => [r.status,r.remaining,r.resting_status,r.order_id,r.cancel_reason]),
						[["released", 0, "failed", null, "conditional_without_position"]]);
					assert.equal(restingSubmitted, 0);
					continue;
				}
				assert.equal(denied.reasonCode, "cross_engine_positions_read_failed", JSON.stringify(denied));
				const rows = (await db.execute({
					sql: `SELECT r.status,r.remaining,a.receipt,a.status AS action_status FROM account_risk_reservations r
						JOIN ai_portfolio_actions a ON a.intent_id=r.id
						JOIN ai_portfolio_execution_steps s ON s.cycle_id=r.cycle_id AND s.target=a.target
						WHERE r.cycle_id=? AND s.status='released' AND s.stage='quote'`,
					args: [bad.snapshotId],
				})).rows;
				assert.deepEqual(rows.map(r => [r.status,r.remaining,r.receipt,r.action_status]),
					[["released", 0, null, "released"]]);
				const [cycle] = await history(db, bad.environment, 1, bad.snapshotId);
				const source = await decisionSource(db, true, { size: 10, offset: 0 });
				const projection = (await db.execute({
					sql: "SELECT portfolio FROM " + source.sql + " WHERE id=?", args: [...source.args, "portfolio:" + bad.snapshotId],
				})).rows[0];
				const log = JSON.parse(String(projection.portfolio));
				assert.equal(cycle.reason, denied.reasonCode);
				assert.doesNotMatch(JSON.stringify([denied, cycle, log]), /private adapter response/);
				assert.equal(log.reason, denied.reasonCode);
				await recoverPortfolio(db, gtxClient);
				await recoverPortfolio(db, gtxClient);
				assert.equal(restingSubmitted, 0);
			}
			for (const retry of [false, true]) {
				const snapshot = await capturePortfolio({
					db, client: gtxClient, ...gtxCfg, cycle: "gtx-lease-" + retry,
					allowed: ["BTC", "ETH", "SOL"], risk: gtxRisk,
					eventRisk: async () => ({ blocked: false, reasons: [] }),
				});
				const plan = baseline(snapshot);
				plan.choices.find(c => c.action === "select")!.execution = "gtx";
				job.options.epoch = snapshot.epoch;
				job.options.cycle = snapshot.cycle;
				let posts = 0, attempts = 0, checks = 0, armed = false;
				const exchange = new BinanceClient("fixture", "fixture", true, false);
				const response = (status: number, body: unknown) => ({
					res: { ok: status === 200, status, headers: new Headers({ "content-type": "application/json" }) },
					text: JSON.stringify(body),
				});
				const racing = Object.assign(Object.create(gtxClient), {
					getOpenConditionalOrders: async () => {
						armed = attempts === (retry ? 2 : 1);
						return [];
					},
					placeOrder: async (req: any) => {
						Object.assign(exchange, {
							getContractInfo: gtxClient.getContractInfo, ensureModes: async () => ({ leverage: req.expectedLeverage }),
							fetchText: async (raw: string, opts: any) => {
								const path = new URL(raw).pathname;
								if (path === "/fapi/v1/time") return response(200, { serverTime: Date.now() });
								assert.equal(path, "/fapi/v1/order");
								assert.equal(opts.method, "POST");
								posts++;
								if (retry && posts === 1) return response(400, { code: -1021, msg: "timestamp" });
								return response(200, { orderId: "901" });
							},
						});
						return exchange.placeOrder({ ...req, beforeSend: async () => { attempts++; await req.beforeSend(); } });
					},
				});
				const assertCurrent = async () => {
					if (armed && ++checks === 3) await latchAccountHalt(db, "last-portfolio-check", true);
				};
				const denied = await dispatchContext.run(
					{ job, leaseOwner: "fixture", valid: true, positions: [] },
					() => evaluatePortfolio(db, snapshot, {
						now: Date.now, assertCurrent: async () => {},
						complete: async () => ({ text: JSON.stringify(plan), model: "fixture", usage: {} }),
						execute: (s, v) => executePortfolio(db, racing, s, v, assertCurrent, gtxRisk),
					}),
				);
				assert.equal(denied.reasonCode, "account_safety_blocked", JSON.stringify(denied));
				assert.equal((await getAccountHalt(db))?.reason, "last-portfolio-check");
				await recoverPortfolio(db, racing);
				await recoverPortfolio(db, racing);
				assert.equal(attempts, retry ? 2 : 1);
				assert.equal(posts, Number(retry));
				const rows = (await db.execute({
					sql: "SELECT r.status,r.remaining,o.status AS ord,o.order_id FROM account_risk_reservations r JOIN llm_resting_orders o ON o.id=r.id WHERE r.cycle_id=?",
					args: [snapshot.snapshotId],
				})).rows;
				assert.deepEqual(rows.map(r => [r.status, r.remaining, r.ord, r.order_id]), [["released", 0, "failed", null]]);
				assert.equal((await db.execute("SELECT 1 FROM system_config WHERE key GLOB 'entry-writer:*'")).rows.length, 0);
				await clearAccountHaltAfterReconciliation(db, gtxClient);
			}
			const sGtx = await capturePortfolio({
				db,
				client: gtxClient,
				...gtxCfg,
				cycle: "gtx-v2-1",
				allowed: ["BTC", "ETH", "SOL"],
				risk: gtxRisk,
				eventRisk: async () => ({ blocked: false, reasons: [] }),
			});
			const gtxPlan = baseline(sGtx);
			const gtxChoice = gtxPlan.choices.find((c) => c.action === "select")!;
			const gtxCand = sGtx.candidates.find((c) => c.id === gtxChoice.candidateId)!;
			assert(gtxCand.makerPrice, "expected makerPrice on GTX candidate");
			assert(
				gtxCand.budget.ok && gtxCand.budget.margin > 290 * 0.15,
				`expected approved margin (${gtxCand.budget.ok ? gtxCand.budget.margin : 0}) > 290*0.15 (43.5)`,
			);
			gtxChoice.execution = "gtx";
			job.options.epoch = sGtx.epoch;
			job.options.cycle = sGtx.cycle;
			// (a1) Simulate ~2% live equity tick down during LLM latency -> must still succeed (micro-drift <= 5%).
			const beforePlaceMs = Date.now();
			const gtxRes = await dispatchContext.run(
				{ job, leaseOwner: "fixture", valid: true, positions: [] },
				() =>
					evaluatePortfolio(db, sGtx, {
						now: Date.now,
						assertCurrent: async () => {},
						complete: async () => {
							liveEquity = 285; // ~1.7% micro-drift
							return { text: JSON.stringify(gtxPlan), model: "fixture", usage: {} };
						},
						execute: (snapshot, v) =>
							executePortfolio(db, gtxClient, snapshot, v, async () => {}, gtxRisk),
					}),
			);
			assert.equal(gtxRes.reasonCode, "portfolio_resting", JSON.stringify(gtxRes));
			assert.equal(restingSubmitted, 1);
			const restingRow = (
				await db.execute("SELECT expires_at, margin_usdt FROM llm_resting_orders WHERE status='open' ORDER BY created_at DESC LIMIT 1")
			).rows[0];
			assert(restingRow, "expected open portfolio resting order row");
			const ttlMin = (Date.parse(String(restingRow.expires_at)) - beforePlaceMs) / 60000;
			assert(
				ttlMin >= 85 && ttlMin <= 95,
				`expected portfolio GTX TTL ~90m, got ${ttlMin.toFixed(1)}m`,
			);

			// (a2) Large equity collapse (-35%) must still strictly reject with budget_changed.
			await db.execute("DELETE FROM llm_resting_orders");
			await db.execute("DELETE FROM account_risk_reservations");
			liveEquity = 290;
			const sCollapse = await capturePortfolio({
				db,
				client: gtxClient,
				...gtxCfg,
				cycle: "gtx-v2-2",
				allowed: ["BTC", "ETH", "SOL"],
				risk: gtxRisk,
				eventRisk: async () => ({ blocked: false, reasons: [] }),
			});
			const collapsePlan = baseline(sCollapse);
			collapsePlan.choices.find((c) => c.action === "select")!.execution = "gtx";
			job.options.cycle = sCollapse.cycle;
			const collapseRes = await dispatchContext.run(
				{ job, leaseOwner: "fixture", valid: true, positions: [] },
				() =>
					evaluatePortfolio(db, sCollapse, {
						now: Date.now,
						assertCurrent: async () => {},
						complete: async () => {
							liveEquity = 180; // -38% real drop -> must reject!
							return { text: JSON.stringify(collapsePlan), model: "fixture", usage: {} };
						},
						execute: (snapshot, v) =>
							executePortfolio(db, gtxClient, snapshot, v, async () => {}, gtxRisk),
					}),
			);
			assert.equal(collapseRes.reasonCode, "budget_changed", JSON.stringify(collapseRes));
			assert.equal(restingSubmitted, 1, "no order should be submitted on large budget collapse");
			await recoverPortfolio(db, gtxClient);
			const [denied] = await history(db, sCollapse.environment, 1, sCollapse.snapshotId);
			const selected = denied.actions.find(a => a.action === "select")!;
			assert.equal(denied.status, "failed");
			assert.equal(denied.reason, "budget_changed");
			assert.equal(selected.status, "failed");
			const receipt = JSON.parse(String(selected.receipt));
			assert.equal(receipt.execution, "gtx");
			assert.equal(receipt.orderId, null);
			assert.equal(receipt.quantity, 0);
			const evidence = receipt.budgetRejection;
			assert.equal(evidence.execution, "gtx");
			assert.equal(evidence.reason, "micro_drift");
			assert.equal(evidence.requested, receipt.requested);
			assert(evidence.requested > evidence.allowed * 1.05);
			assert.deepEqual(evidence.failures.map((f: any) => f.check), ["quantity", "risk"]);
			assert(evidence.failures.every((f: any) => f.actual > f.ceiling));
			assert.equal(auditCycle(denied).audit.group, "blocked");
			assert.deepEqual(auditCycle(denied).audit.budgetRejection, evidence);
			const steps = (await db.execute({
				sql:"SELECT stage,reason FROM ai_portfolio_execution_steps WHERE cycle_id=? AND status='failed'",
				args:[sCollapse.snapshotId],
			})).rows;
			assert.deepEqual(steps.map(x => [x.stage,x.reason]), [["recheck","budget_changed"]]);
			// Missing, inconsistent or mixed receipts must still surface as incidents.
			for (const patch of [
				{orderId:"unknown"}, {quantity:1}, {uid:"unknown"}, {state:"uncertain"},
				{price:100}, {fee:0.1}, {limit:0}, {budgetRejection:{...evidence, capacity:null}},
				{budgetRejection:{...evidence, failures:evidence.failures.slice(1)}},
				{budgetRejection:undefined}, {budgetRejection:{...evidence, reason:"untrusted"}},
				{budgetRejection:{...evidence, side:"short"}}, {budgetRejection:{...evidence, failures:[]}},
				{budgetRejection:{...evidence, requested:0}}, {budgetRejection:{...evidence, execution:"ioc"}},
			]) {
				const audit = auditCycle({...denied, actions:[{...selected, receipt:JSON.stringify({...receipt,...patch})}]}).audit;
				assert.equal(audit.group, "issue");
				assert.equal(audit.budgetRejection, null);
			}
		} finally {
			if (origRestingEnv === undefined) delete process.env.LLM_RESTING_LIMIT_ORDER_ENABLED;
			else process.env.LLM_RESTING_LIMIT_ORDER_ENABLED = origRestingEnv;
			if (origLoopsEnv === undefined) delete process.env.TRADING_LOOPS_ENABLED;
			else process.env.TRADING_LOOPS_ENABLED = origLoopsEnv;
		}
	}
	db.close();
	console.log("PASS portfolio adapter");
	execFileSync(
		process.execPath,
		[...process.execArgv, process.argv[1], "--missing-stop"],
		{ stdio: "inherit", windowsHide: true },
	);
}
