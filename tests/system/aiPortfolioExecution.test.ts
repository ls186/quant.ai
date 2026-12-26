import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { bindRuntimeOwner, quantEnvironment } from "../../src/quant/environment";
import { defaults } from "../../src/portfolio/policy";
import {
	claimCycle,
	recordPlan,
	saveConfiguration,
	initPortfolio,
} from "../../src/portfolio/store";
import { adjudicate, baseline } from "../../src/portfolio/planner";
import { buildPortfolioSnapshot } from "../../src/portfolio/snapshot";
import {
	reserveEntry,
	markSending,
	executionAvailable,
	finishReservation,
} from "../../src/portfolio/reservation";
import { acquireAdmission } from "../../src/portfolio/admission";
import {
	resolvePortfolioOrder,
	recoverPortfolio,
} from "../../src/portfolio/recovery";
import { mockNativeStops } from "./helpers/protectiveStops";

process.env.TRADING_ACCOUNT_ID = "offline-aiPortfolioExecution";
const url =
	"file:" +
	join(mkdtempSync(join(tmpdir(), "portfolio-test-")), "fixture.db").replaceAll(
		"\\",
		"/",
	);
const db = createClient({ url }),
	peer = createClient({ url });
try {
	assert.equal(process.env.BINANCE_API_KEY, "offline-fixture");
	assert(executionAvailable());
	await db.execute("PRAGMA journal_mode=WAL");
	await db.executeMultiple(CREATE_TABLES_SQL);
	await bindRuntimeOwner(db);
	await db.execute(
		"CREATE TABLE position_action_intents(intent_id TEXT PRIMARY KEY,status TEXT,order_id TEXT)",
	);
	await initPortfolio(db);
	await initPortfolio(peer);
	const policy = { ...defaults, mode: "execute" as const };
	const cfg = await saveConfiguration(db, policy);
	const now = Date.now(),
		end = Math.floor(now / 3600000) * 3600000;
	const markets = ["BTC", "ETH", "SOL", "ADA"].map((symbol, index) => ({
		symbol,
		hourly: Array.from({ length: 73 }, (_, i) => {
			const c = 100 + (i - 72) * (index + 1) * 0.01;
			return {
				t: end - (73 - i) * 3600000,
				o: c,
				h: c + 1,
				l: c - 1,
				c,
				v: 10,
			};
		}),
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
	}));
	assert.equal(cfg.environment, quantEnvironment().id);
	const prepare = async (symbol: string, cycle: string) => {
		const input = {
			cycle,
			asOf: now,
			...cfg,
			markets,
			blocks: [],
			events: [],
			holdings: [],
			orders: [],
			allowed: [symbol],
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
		};
		const fallback = await buildPortfolioSnapshot(
			{ ...input, allowed: markets.map((m) => m.symbol) },
			async (name) => name === "BTC" ? null : "entry_window_wait",
		);
		assert.deepEqual(fallback.candidates.map(c => c.quote.symbol), ["BTC"]);
		assert.equal(fallback.coverage, 1);
		const blocked = await buildPortfolioSnapshot(
			input,
			async () => "execution_market_gate",
		);
		assert.equal(blocked.candidates.length, 0);
		assert(
			blocked.excluded.some(
				(e) => e.symbol === symbol && e.reason === "execution_market_gate",
			),
		);
		const unavailable = await buildPortfolioSnapshot(input, async () => {
			throw Error("offline");
		});
		assert.equal(unavailable.candidates.length, 0);
		assert(unavailable.excluded.some((e) => e.reason === "check_failed"));
		const s = await buildPortfolioSnapshot(input);
		const plan = baseline(s),
			v = adjudicate(s, plan, now);
		assert(v.entry);
		await claimCycle(db, s, plan);
		await recordPlan(db, s, v, "fixture", {}, now);
		return { s, v };
	};
	const a = await prepare("SOL", "one"),
		b = await prepare("ADA", "two");
	const lock = await acquireAdmission(peer, "quant");
	await assert.rejects(reserveEntry(db, a.s, a.v), /risk_writer_busy/);
	await assert.rejects(acquireAdmission(db, "4h"), /risk_writer_busy/);
	await lock.release();
	const at = String(Date.now() + 2000);
	const competing = await Promise.all(
		[a, b].map(async ({ s }) => {
			const { stdout } = await promisify(execFile)(
				process.execPath,
				[
					"--import",
					"tsx",
					"tests/system/helpers/portfolioWriter.mjs",
					url,
					s.snapshotId,
					at,
				],
				{ timeout: 20000, windowsHide: true },
			);
			return stdout.trim();
		}),
	);
	assert.equal(
		competing.filter((x) => x === "blocked").length,
		1,
		JSON.stringify(competing),
	);
	const index = competing.findIndex((x) => /^pf[0-9a-f]{28}$/.test(x));
	assert(index >= 0);
	const id = competing[index];
	const { s, v } = [a, b][index];
	await assert.rejects(
		acquireAdmission(peer, "gtx"),
		/risk_reservation_pending/,
	);
	const admission = await acquireAdmission(db, "ai", id);
	const q = v.entry!.candidate.quote,
		size = v.entry!.sizing.quantity;
	const request = { intent: "entry1", size, price: q.entry, leverage: 1 };
	await db.execute(
		"INSERT INTO position_action_intents VALUES('entry1','pending',NULL)",
	);
	await markSending(db, s, id, request);
	await assert.rejects(
		markSending(db, s, id, request),
		/reservation_unavailable/,
	);
	assert(!(await finishReservation(db, id, ["reserved"], "released", "late")));
	const contract = q.symbol + "_USDT";
	let queries = 0;
	const client: any = {
		...mockNativeStops(),
		getOrderByClientId: async () => {
			queries++;
			return null;
		},
	};
	await recoverPortfolio(peer, client);
	assert.equal(queries, 0);
	await admission.release();
	await recoverPortfolio(peer, client);
	assert.equal(queries, 1);
	assert.equal(
		(await db.execute("SELECT status FROM account_risk_reservations")).rows[0]
			.status,
		"uncertain",
	);
	const quantity = size / 2;
	Object.assign(client, {
		getOrderByClientId: async () => ({
			id: "987",
			clientOrderId: id,
			contract,
			positionSide: "long",
			orderType: "limit",
			size,
			price: 100,
			filled: quantity,
			fill_price: 100,
			status: "expired",
		}),
		getPositions: async () => [
			{
				contract,
				size: quantity,
				positionSide: "long",
				entryPrice: 100,
				markPrice: 100,
				leverage: 1,
			},
		],
		getExecutionFills: async () => [
			{
				id: "f1",
				orderId: "987",
				contract,
				positionSide: "long",
				side: "buy",
				quantity,
				price: 100,
				fee: 0.01,
				feeCurrency: "USDT",
				timestamp: now,
			},
		],
		getContractInfo: async () => ({
			priceTick: 0.01,
			lotSize: 0.001,
			quantoMultiplier: 1,
		}),
	});
	const lookup = client.getOrderByClientId;
	client.getOrderByClientId = async () => ({ ...(await lookup()), filled: -1 });
	assert.equal(await resolvePortfolioOrder(peer, client, id), false);
	client.getOrderByClientId = lookup;
	const stop = client.getProtectiveStop;
	client.getProtectiveStop = async () => null;
	await assert.rejects(resolvePortfolioOrder(peer, client, id));
	assert.equal(
		(await db.execute("SELECT status FROM account_risk_reservations")).rows[0]
			.status,
		"uncertain",
	);
	// Simulate the provisional fee recorded by the execution tool before recovery.
	await db.execute("UPDATE trades SET fee=9 WHERE order_id='987'");
	client.getProtectiveStop = stop;
	assert(await resolvePortfolioOrder(peer, client, id));
	assert(!(await resolvePortfolioOrder(db, client, id)));
	assert.equal((await db.execute("SELECT fee FROM trades WHERE order_id='987'")).rows[0].fee, 0.01);
	assert.equal(
		(await db.execute("SELECT status FROM account_risk_reservations")).rows[0]
			.status,
		"settled",
	);
	assert.equal(
		(await db.execute("SELECT SUM(quantity) q FROM trades")).rows[0].q,
		quantity,
	);
	assert.equal(
		(await db.execute("SELECT SUM(quantity) q FROM positions")).rows[0].q,
		quantity,
	);
	assert.equal(
		(await db.execute("SELECT COUNT(*) n FROM ai_position_theses")).rows[0].n,
		1,
	);
	assert(await client.isProtectiveStopOpen(contract, "native-stop"));
	await assert.rejects(reserveEntry(peer, a.s, a.v), /inventory_changed/);
	await saveConfiguration(db, { ...policy, mode: "legacy" });
	await assert.rejects(reserveEntry(peer, b.s, b.v), /scope_changed/);
	console.log(
		"PASS competing writers, last slot, stale config, crash recovery, partial IOC accounting, verified stop and idempotency",
	);
} finally {
	db.close();
	peer.close();
}
