import { bindRuntimeOwner } from "../../src/quant/environment";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { defaults } from "../../src/portfolio/policy";
import { buildPortfolioSnapshot } from "../../src/portfolio/snapshot";
import { adjudicate, baseline } from "../../src/portfolio/planner";
import {
	claimCycle,
	initPortfolio,
	recordPlan,
	saveConfiguration,
} from "../../src/portfolio/store";
import { evaluatePortfolio } from "../../src/portfolio/runtime";
import { executePortfolio } from "../../src/portfolio/executor";
import { recoverPortfolio } from "../../src/portfolio/recovery";
import { markSending, reserveEntry } from "../../src/portfolio/reservation";
import { acquireAdmission } from "../../src/portfolio/admission";
import { archiveSnapshots } from "../../src/database/portfolioArchive";
import {
	prepareQuantOrder,
	updateQuantOrder,
} from "../../src/quant/orderJournal";
import {
	entryStep,
	latestPortfolioSteps,
	portfolioQuoteBlock,
} from "../../src/portfolio/executionDiagnostics";

process.env.TRADING_ACCOUNT_ID = "offline-aiPortfolioDiagnostics";
assert.equal(process.env.BINANCE_API_KEY, "offline-fixture");
assert.equal(process.env.BINANCE_USE_TESTNET, "true");
assert.ok(process.env.DATABASE_URL);
const db = createClient({ url: process.env.DATABASE_URL });
try {
	await db.executeMultiple(CREATE_TABLES_SQL);
	await bindRuntimeOwner(db);
	assert.deepEqual(await latestPortfolioSteps(db, ["missing"]), []);
	await initPortfolio(db);
	const approval = { price: 100, leverage: 2 };
	const quote = {
		...approval,
		exchange: "binance",
		source: "orderbook",
		side: "long",
		executionType: "protected_ioc",
	};
	assert.equal(portfolioQuoteBlock(approval, quote), null);
	assert.equal(
		portfolioQuoteBlock(approval, { ...quote, price: 101 })?.reasonCode,
		"portfolio_price_changed",
	);
	assert.equal(
		portfolioQuoteBlock(approval, { ...quote, side: "short", price: 99 })
			?.reasonCode,
		"portfolio_price_changed",
	);
	assert.equal(
		portfolioQuoteBlock(approval, { ...quote, leverage: 1 })?.reasonCode,
		"portfolio_leverage_changed",
	);
	assert.equal(
		portfolioQuoteBlock(approval, { ...quote, source: "ticker" })?.reasonCode,
		"portfolio_quote_unavailable",
	);
	assert.equal(
		portfolioQuoteBlock(approval, { ...quote, executionType: "market" })
			?.reasonCode,
		"portfolio_execution_type",
	);
	const cfg = await saveConfiguration(db, {
		...defaults,
		mode: "execute",
		trigger: "event",
	});
	const now = Date.now();
	const end = Math.floor(now / 3600000) * 3600000;
	const markets = ["BTC", "ETH", "SOL"].map((symbol, j) => ({
		symbol,
		bid: 99.99,
		ask: 100,
		observedAt: now,
		buyCapacity: 100,
		sellCapacity: 100,
		tick: 0.01,
		step: 0.001,
		min: 0.001,
		max: 10,
		multiplier: 1,
		minNotional: 5,
		funding: null,
		openInterest: null,
		hourly: Array.from({ length: 73 }, (_, i) => {
			const c = 100 + (i - 72) * (j + 1) * 0.01;
			return {
				t: end - (73 - i) * 3600000,
				o: c,
				h: c + 1,
				l: c - 1,
				c,
				v: 10,
			};
		}),
	}));
	const snapshot = (cycle: string, age = 1000) =>
		buildPortfolioSnapshot({
			...cfg,
			cycle,
			asOf: now,
			markets,
			allowed: ["ETH", "SOL"],
			blocks: [],
			events: [],
			holdings: [],
			orders: [],
			account: {
				basis: "exchange_equity",
				asOf: now,
				equity: 500,
				wallet: 500,
				available: 500,
				dailyLoss: 0,
				remainingLoss: null,
				blocked: false,
				warn: false,
				maxPositions: 1,
				aiSlots: 1,
				aiLeverage: 2,
				held: 0,
				reserved: 0,
				aiHeld: 0,
				aiReserved: 0,
			},
			signalBatch: {
				closedAt: now - age,
				signals: ["ETH", "SOL"].map((symbol) => ({
					symbol,
					signalId: `scan-${symbol}`,
					timestamp: now - age,
					side: "long" as const,
					originalGrade: "A" as const,
					grade: "A" as const,
					score: 90,
					filters: [],
					triggerPrice: 100,
					readOnly: false,
				})),
			},
		});
	const query = async (cycleId: string) =>
		(
			await db.execute({
				sql: `SELECT a.status, c.status cycle,c.reason FROM ai_portfolio_actions a
			JOIN ai_portfolio_cycles c ON a.cycle_id=c.id WHERE a.cycle_id=? AND a.action='select'`,
				args: [cycleId],
			})
		).rows[0];
	let calls = 0;
	let writes = 0;
	let reads = 0;
	const client = {
		placeOrder: async () => {
			writes++;
			throw Error("never send");
		},
		getOrderByClientId: async () => {
			reads++;
			throw Error("opaque private failure");
		},
	} as unknown as Parameters<typeof executePortfolio>[1];
	const evaluate = async (
		cycle: string,
		age: number,
		delay: number,
		error?: string,
	) => {
		const s = await snapshot(cycle, age);
		let time = now;
		const result = await evaluatePortfolio(db, s, {
			now: () => time,
			assertCurrent: async () => {},
			complete: async () => {
				calls++;
				time += delay;
				return {
					text: JSON.stringify(baseline(s)),
					model: "fixture",
					usage: { latencyMs: delay },
				};
			},
			execute: (input, v) =>
				executePortfolio(
					db,
					client,
					input,
					v,
					async () => {
						throw Error(error || "unexpected execution");
					},
					() => null,
				),
		});
		return { s, result };
	};
	assert.equal(
		(await evaluate("old", 90000, 0)).result.reasonCode,
		"portfolio_signal_expired",
	);
	assert.equal(
		(await evaluate("no-time", 85000, 0)).result.reasonCode,
		"portfolio_entry_deadline",
	);
	assert.equal(calls, 0);
	const late = await evaluate("late", 80000, 5001);
	assert.equal(late.result.reasonCode, "portfolio_entry_deadline");
	assert.equal((await query(late.s.snapshotId)).status, "rejected");
	const expired = await evaluate("expired", 80000, 10000);
	assert.equal(expired.result.reasonCode, "portfolio_signal_expired");
	const denied = await evaluate("denied", 1000, 0, "risk_writer_busy");
	assert.equal(denied.result.reasonCode, "risk_writer_busy");
	const [step] = await latestPortfolioSteps(db, [denied.s.snapshotId]);
	assert.equal(step.stage, "preflight");
	assert.equal(step.status, "rejected");
	assert.equal(step.reason, "risk_writer_busy");
	assert.equal(step.signalAgeMs, step.elapsedMs + 1000);
	assert.equal(
		(await evaluate("denied", 1000, 0)).result.reasonCode,
		"duplicate_cycle",
	);
	const masked = await evaluate("masked", 1000, 0, "opaque private failure");
	assert.equal(masked.result.reasonCode, "portfolio_execution_failed");
	assert.equal(
		(
			await db.execute(
				"SELECT count(*) n FROM ai_portfolio_actions WHERE status='validated'",
			)
		).rows[0].n,
		0,
	);
	assert.equal(
		(
			await db.execute(
				"SELECT count(*) n FROM ai_portfolio_actions WHERE action='reject' AND status='reviewed'",
			)
		).rows[0].n,
		3,
	);
	const prepare = async (name: string) => {
		const s = await snapshot(name);
		const plan = baseline(s);
		const v = adjudicate(s, plan, now);
		assert(v.entry);
		assert(await claimCycle(db, s, plan));
		await recordPlan(db, s, v, "fixture", {}, now);
		return { s, v };
	};
	const legacy = await prepare("interrupted");
	await db.execute({
		sql: "UPDATE ai_portfolio_cycles SET status='rejected',reason='portfolio_execution_unavailable' WHERE id=?",
		args: [legacy.s.snapshotId],
	});
	await recoverPortfolio(db, client);
	assert.equal((await query(legacy.s.snapshotId)).status, "rejected");
	const exit = await prepare("unfilled-exit");
	const cycle = exit.s.snapshotId;
	const uid = "exit-uid";
	const exitId = await prepareQuantOrder(db, {
		execution: "testnet",
		symbol: "ETH",
		action: "close",
		request: { contract: "ETH_USDT", size: -1, reduceOnly: true },
		context: {
			position: { position_uid: uid },
			exitContext: {
				source: "unified_position_review",
				reason: "portfolio_exit",
				metadata: { cycle },
			},
		},
	});
	await db.batch(
		[
			{
				sql: "UPDATE ai_portfolio_cycles SET status='check_required' WHERE id=?",
				args: [cycle],
			},
			{
				sql: `UPDATE ai_portfolio_actions SET status='check_required',action='close',intent_id=?,target=?
			WHERE cycle_id=? AND action='select'`,
				args: [exitId, `position:${uid}`, cycle],
			},
		],
		"write",
	);
	await updateQuantOrder(db, exitId, "uncertain");
	await recoverPortfolio(db, client);
	const exitState = async () =>
		(
			await db.execute({
				sql: `SELECT a.status AS action_status,c.status AS cycle_status FROM ai_portfolio_actions a
			JOIN ai_portfolio_cycles c ON a.cycle_id=c.id WHERE a.cycle_id=? AND a.action='close'`,
				args: [cycle],
			})
		).rows[0];
	assert.equal((await exitState()).action_status, "check_required");
	await updateQuantOrder(db, exitId, "unfilled", "exit-order");
	await recoverPortfolio(db, client);
	assert.equal((await exitState()).action_status, "rejected");
	assert.equal((await exitState()).cycle_status, "failed");
	// A pending GTX row is dispatched independently. Expiry cannot prove non-submission.
	await db.execute(
		"CREATE TABLE llm_resting_orders(id TEXT PRIMARY KEY,owner TEXT,decision_id TEXT,environment TEXT,status TEXT)",
	);
	const resting = await prepare("resting");
	const restingId = await reserveEntry(db, resting.s, resting.v);
	await db.execute({
		sql: "INSERT INTO llm_resting_orders VALUES(?,'portfolio',?,?,'preparing')",
		args: [restingId, resting.s.snapshotId, cfg.environment],
	});
	await db.execute({
		sql: "UPDATE ai_portfolio_cycles SET expires=? WHERE id=?",
		args: [now - 1, resting.s.snapshotId],
	});
	await recoverPortfolio(db, client);
	assert.equal((await query(resting.s.snapshotId)).status, "reserved");
	await assert.rejects(acquireAdmission(db, "new"), /risk_reservation_pending/);
	await db.execute("DELETE FROM llm_resting_orders");
	await recoverPortfolio(db, client);
	assert.equal((await query(resting.s.snapshotId)).status, "released");
	const { s, v } = await prepare("pending");
	const id = await reserveEntry(db, s, v);
	assert.ok(v.entry);
	const request = {
		intent: "offline",
		size: v.entry.sizing.quantity,
		price: 100,
		leverage: v.entry.sizing.leverage,
	};
	await entryStep(db, s, "quote", Date.now());
	await assert.rejects(
		markSending(db, s, id, request, () => {
			throw Error("portfolio_quote_stale");
		}),
		/portfolio_quote_stale/,
	);
	assert.equal((await query(s.snapshotId)).status, "reserved");
	await markSending(db, s, id, request);
	await recoverPortfolio(db, client);
	await recoverPortfolio(db, client);
	assert.equal(reads, 2);
	assert.equal(writes, 0);
	assert.equal((await query(s.snapshotId)).status, "uncertain");
	assert.equal(
		(
			await db.execute(
				"SELECT count(*) n FROM ai_portfolio_execution_steps WHERE status='uncertain'",
			)
		).rows[0].n,
		1,
	);
	assert.equal(
		(
			await db.execute(
				"SELECT remaining FROM account_risk_reservations WHERE status='uncertain'",
			)
		).rows[0].remaining,
		request.size,
	);
	assert.equal(
		JSON.parse(
			String(
				(
					await db.execute(
						"SELECT receipt FROM ai_portfolio_actions WHERE status='uncertain'",
					)
				).rows[0].receipt,
			),
		).intent,
		"offline",
	);
	await assert.rejects(acquireAdmission(db, "new"), /risk_reservation_pending/);
	const archive = await archiveSnapshots(db, {
		days: 60,
		now: now + 62 * 86400000,
		limit: 100,
		dry: false,
	});
	assert.equal(archive.failed, 0);
	assert(archive.archived > 0);
	assert.equal(
		(await latestPortfolioSteps(db, [denied.s.snapshotId])).length,
		0,
	);
	assert.equal((await query(denied.s.snapshotId)).reason, "risk_writer_busy");
	assert.equal(
		(await latestPortfolioSteps(db, [s.snapshotId]))[0].status,
		"uncertain",
	);
	for (const table of [
		"ai_portfolio_execution_steps",
		"ai_portfolio_cycles",
		"ai_portfolio_actions",
	])
		assert(
			!JSON.stringify(
				(await db.execute(`SELECT * FROM ${table}`)).rows,
			).includes("opaque private failure"),
		);
	console.log(
		"PASS portfolio diagnostics, expiry, late quote rollback, redaction and uncertain submission recovery",
	);
} finally {
	db.close();
}
