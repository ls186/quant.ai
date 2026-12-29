import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { quantEnvironment } from "../../src/quant/environment";
import { fundingHash } from "../../src/quant/fundingEvidence";
import { POOL_ALLOCATION_SQL } from "../../src/quant/poolAllocationSchema";
import { matchOkxPositionFunding } from "../../src/quant/positionFundingMatch";
import { POSITION_FUNDING_SQL } from "../../src/quant/positionFundingSchema";
import { loadClosedTradeLedger } from "../../src/services/closedTradeLedger";
import type { ExecutionFill } from "../../src/services/executionFills";

assert.ok(process.env.DATABASE_URL);
const db = createClient({ url: process.env.DATABASE_URL });
const day = 86_400_000;
const now = Date.parse("2026-12-16T00:00:00Z");
const from = now - 7 * day;
const before = from - 2 * day;
const after = now - day;
Object.assign(process.env, {
	EXCHANGE: "binance",
	BINANCE_USE_TESTNET: "true",
	TRADING_ACCOUNT_ID: "offline-ledger",
});
const env = quantEnvironment().id;
const iso = (ms: number) => new Date(ms).toISOString();
const near = (a: number | null, b: number) =>
	assert.ok(a !== null && Math.abs(a - b) < 1e-8, `${a} != ${b}`);
const read = () => loadClosedTradeLedger(db, now, { environment: env });
let seq = 0;
function fill(
	orderId: string,
	open: boolean,
	quantity: number,
	price: number,
	fee: number,
	timestamp: number,
	contract = "NVDA_USDT",
): ExecutionFill {
	return {
		id: `f${++seq}`,
		orderId,
		contract,
		positionSide: "long",
		side: open ? "buy" : "sell",
		quantity,
		price,
		fee,
		feeCurrency: "USDT",
		realizedPnl: open ? 0 : (price - 100) * quantity,
		timestamp,
	};
}
async function eq(
	uid: string,
	f: ExecutionFill,
	meta: Record<string, unknown> = {},
	source = "equity",
) {
	await db.execute({
		sql: "INSERT INTO tokenized_stock_contract_trades VALUES(NULL,?,?,?,?,?,?,?,?,?,?,?)",
		args: [
			uid,
			iso(f.timestamp),
			"NVDAUSDT",
			"NVDA_USDT",
			"long",
			f.side === "buy" ? "open" : "close",
			f.quantity,
			f.price,
			source,
			f.orderId,
			JSON.stringify({
				executionEnvironment: env,
				executionMode: "testnet",
				quantoMultiplier: 1,
				fills: [f],
				...meta,
			}),
		],
	});
}
async function trade(
	uid: string,
	f: ExecutionFill,
	pnl: number | null,
	fee: number | null,
	stamp = iso(f.timestamp),
	status = "filled",
) {
	await db.execute({
		sql: "INSERT INTO trades VALUES(NULL,?,?,?,'medium_term','medium_term','long',?,?,?,?,?,?,?)",
		args: [
			f.orderId,
			"BTC",
			uid,
			f.side === "buy" ? "open" : "close",
			f.price,
			f.quantity,
			pnl,
			fee,
			stamp,
			status,
		],
	});
}
async function raw(
	uid: string,
	f: ExecutionFill,
	pnl: number | null,
	environment: string,
) {
	await db.execute({
		sql: "INSERT INTO quant_exchange_fills VALUES(?,?,?,?,?,?,?,'medium_term',?,?)",
		args: [
			environment,
			f.contract,
			f.id,
			uid,
			f.orderId,
			JSON.stringify(f),
			f.timestamp,
			f.side === "buy" ? "open" : "close",
			pnl,
		],
	});
}
const originalNow = Date.now;
try {
	assert.deepEqual(await read(), { crypto: [], equity: [] });
	await db.executeMultiple(`
	CREATE TABLE trades(id INTEGER PRIMARY KEY,order_id TEXT,symbol TEXT,position_uid TEXT,time_horizon TEXT,risk_profile TEXT,
		side TEXT,type TEXT,price REAL,quantity REAL,pnl REAL,fee REAL,timestamp TEXT,status TEXT);
	CREATE TABLE tokenized_stock_contract_trades(id INTEGER PRIMARY KEY,position_id TEXT,timestamp TEXT,symbol TEXT,contract TEXT,
		side TEXT,type TEXT,quantity REAL,price REAL,source TEXT,order_id TEXT,metadata_json TEXT);
	CREATE TABLE quant_exchange_fills(environment TEXT,contract TEXT,fill_id TEXT,position_uid TEXT,order_id TEXT,payload TEXT,
		timestamp INTEGER,risk_profile TEXT,type TEXT,pnl REAL,PRIMARY KEY(environment,contract,fill_id));
	CREATE TABLE positions(position_uid TEXT,quantity REAL);
	CREATE TABLE system_config(key TEXT,value TEXT);
	CREATE TABLE quant_funding_payments(environment TEXT,bill_id TEXT,contract TEXT,amount REAL,timestamp INTEGER);
	`);
	await db.batch([...POOL_ALLOCATION_SQL, ...POSITION_FUNDING_SQL]);
	await db.execute({
		sql: "INSERT INTO system_config VALUES('quant:execution_environment',?)",
		args: [JSON.stringify({ id: env })],
	});
	// Include earlier reductions, count each position once and keep negative maker rebates.
	await eq("A", fill("a1", true, 3, 100, -0.03, before));
	await eq("A", fill("a2", false, 1, 104, 0.2, before + day), {
		realizedPnl: 3.8,
		fee: 0.2,
	});
	await eq("A", fill("a3", false, 2, 99, 0.4, after), {
		realizedPnl: -2.4,
		fee: 0.4,
	});
	await eq("dry", fill("d1", true, 1, 100, 0, before), {
		executionMode: "dry_run",
	});
	await eq("dry", fill("d2", false, 1, 105, 0, after), {
		executionMode: "dry_run",
	});
	await eq("active", fill("p1", true, 2, 100, 0.2, before));
	await eq("active", fill("p2", false, 1, 104, 0.2, after));
	const live = {
		executionEnvironment: "binance:live:other",
		executionMode: "live",
	};
	await eq("live", fill("l1", true, 1, 100, 0.1, before), live);
	await eq("live", fill("l2", false, 1, 104, 0.2, after), live);
	const [a] = (await read()).equity;
	assert.deepEqual(
		(await read()).equity.map((r) => r.positionUid),
		["A"],
	);
	near(a.grossPnlUsdt, 2);
	near(a.feesUsdt, 0.57);
	near(a.netBeforeFundingUsdt, 1.43);
	assert.equal(a.netPnlUsdt, null);
	assert.deepEqual(a.closeOrderIds, ["a2", "a3"]);
	await eq("unknown", fill("u1", true, 1, 100, 0.1, before), {
		executionMode: undefined,
		executionEnvironment: undefined,
	});
	await eq("unknown", fill("u2", false, 1, 100, 0.1, after), {
		executionMode: undefined,
		executionEnvironment: undefined,
	});
	const liveRows = (
		await loadClosedTradeLedger(db, now, { equityMode: "live" })
	).equity;
	assert.deepEqual(liveRows.map((r) => r.positionUid).sort(), [
		"live",
		"unknown",
	]);
	assert.equal(
		liveRows.find((r) => r.positionUid === "unknown")?.netBeforeFundingUsdt,
		null,
	);
	near(
		liveRows.find((r) => r.positionUid === "live")?.netBeforeFundingUsdt ??
			null,
		3.7,
	);
	await eq("est", fill("e1", true, 1, 100, 0.1, before));
	await eq("est", fill("e2", false, 1, 95, 0, after), {
		reconciledFromExchange: true,
		fills: [],
		fee: 0,
		realizedPnl: -5,
	});
	await eq("missing", fill("m1", true, 1, 100, 0, before), { fills: [] });
	await eq("missing", fill("m2", false, 1, 95, 0.05, after));
	await eq("dup", fill("du1", true, 2, 100, 0.2, before));
	const earlier = fill("du2", false, 1, 105, 0.2, after);
	await eq("dup", earlier);
	await eq("dup", fill("du3", false, 1, 102, 0.1, after + 5000), {
		fills: [earlier],
		reconciledFromExchange: true,
	});
	const eqRows = (await read()).equity;
	for (const uid of ["est", "missing", "dup"]) {
		const row = eqRows.find((r) => r.positionUid === uid);
		assert.ok(row);
		assert.equal(row.netBeforeFundingUsdt, null);
		assert.equal(row.feesUsdt, null);
		if (uid === "missing") {
			near(row.recordedFeesUsdt, 0.05);
			near(row.grossPnlUsdt, -5);
		} else assert.equal(row.grossPnlUsdt, null);
	}
	// Trade rows carry round-trip fees on close. +08:00 strings must use the same absolute time boundary.
	await trade("T", fill("t1", true, 2, 100, 0.2, before), null, 0.2);
	await trade("T", fill("t2", false, 1, 104, 0.2, from - day), 3.7, 0.3);
	await trade(
		"T",
		fill("t3", false, 1, 99, 0.2, from),
		-1.3,
		0.3,
		"2026-12-09T08:00:00+08:00",
	);
	await trade(
		"old",
		fill("old", false, 1, 99, 0.2, from - 1),
		-1.3,
		0.3,
		"2026-12-09T07:59:59+08:00",
	);
	await trade(
		"pending",
		fill("p", false, 1, 99, 0.2, after),
		-1.3,
		0.3,
		iso(after),
		"pending",
	);
	await trade("future", fill("f", false, 1, 99, 0.2, now + 1), -1.3, 0.3);
	const { crypto } = await read();
	assert.equal(crypto.length, 1);
	near(crypto[0].feesUsdt, 0.6);
	near(crypto[0].grossPnlUsdt, 3);
	near(crypto[0].netBeforeFundingUsdt, 2.4);
	assert.equal(crypto[0].fundingUsdt, null);
	// Adjacent, same-sized executions cannot establish identity when the UID and order link broke.
	await trade(
		"broken-open",
		fill("bo", true, 0.123, 100, 0.1, before),
		null,
		0.1,
	);
	await trade(
		"broken-close",
		fill("bc", false, 0.123, 102, 0, after),
		0.246,
		0,
	);
	const broken = (await read()).crypto.find(
		(r) => r.positionUid === "broken-close",
	);
	assert.ok(broken);
	near(broken.grossPnlUsdt, 0.246);
	assert.equal(broken.openedAt, null);
	assert.equal(broken.netBeforeFundingUsdt, null);
	assert.equal(broken.feesUsdt, null);
	// Never allocate unoriented account income to one or more simultaneous positions.
	await db.execute({
		sql: "INSERT INTO quant_funding_payments VALUES(?,1,'BTC_USDT',11,?)",
		args: [env, after - 5000],
	});
	const entry = fill("r1", true, 1, 100, 0.1, before, "BTC_USDT");
	const exit = fill("r2", false, 1, 101, 0.2, after, "BTC_USDT");
	await trade("R", entry, null, 0.1);
	await trade("R", exit, 0.7, 0.3);
	await raw("R", entry, null, env);
	await raw("R", exit, 0.7, env);
	const r = (await read()).crypto.find((row) => row.positionUid === "R");
	assert.ok(r);
	near(r.netBeforeFundingUsdt, 0.7);
	near(r.openFeesUsdt, 0.1);
	near(r.closeFeesUsdt, 0.2);
	assert.equal(r.fundingUsdt, null);
	assert.equal(r.netPnlUsdt, null);
	// A verified, exclusively owned position statement is the only source of the final cash adjustment.
	const okx = "okx:testnet:demo";
	const first = fill("o1", true, 1, 100, 0.1, before, "BTC_USDT");
	const last = fill("o2", false, 1, 101, 0.2, after, "BTC_USDT");
	await trade("O", first, null, 0.1);
	await trade("O", last, 0.7, 0.3);
	await raw("O", first, null, okx);
	await raw("O", last, 0.7, okx);
	const local = (
		await db.execute(
			"SELECT * FROM quant_exchange_fills WHERE position_uid='O' ORDER BY contract,fill_id",
		)
	).rows;
	const statement = {
		positionId: "45",
		contract: "BTC_USDT",
		fullyClosed: true,
		closeType: "2",
		direction: "long",
		positionSide: "long",
		marginMode: "cross",
		currency: "USDT",
		liquidationPenalty: 0,
		settledPnl: 0,
		createdAt: before,
		updatedAt: after,
		openMaxQuantity: 1,
		closedQuantity: 1,
		grossPnl: 1,
		tradingFee: -0.3,
		fundingFee: -0.15,
		realizedPnl: 0.55,
	} as const;
	const accountFills = [first, last];
	const result = matchOkxPositionFunding(
		okx,
		"O",
		statement,
		accountFills,
		local,
	);
	const proof = {
		protocol: 1,
		statement,
		accountFills,
		environment: okx,
		positionUid: "O",
		observedAt: now,
		localHash: fundingHash(local),
		result,
	};
	const id = fundingHash(proof);
	await db.execute({
		sql: "INSERT INTO quant_position_funding_proofs VALUES(?,?,'O',?,?)",
		args: [id, okx, now, JSON.stringify(proof)],
	});
	await db.execute({
		sql: "INSERT INTO quant_position_funding_checks VALUES(?,'O',?,?,NULL)",
		args: [okx, now, id],
	});
	const okxRow = async () => {
		const row = (
			await loadClosedTradeLedger(db, now, { environment: okx })
		).crypto.find((r) => r.positionUid === "O");
		assert.ok(row);
		return row;
	};
	near((await okxRow()).netPnlUsdt, 0.55);
	assert.equal(
		(await read()).crypto.some((r) => r.positionUid === "O"),
		false,
	);
	await db.execute(
		"UPDATE quant_position_funding_checks SET last_error='refresh failed' WHERE position_uid='O'",
	);
	assert.equal((await okxRow()).netPnlUsdt, null);

	// Exercise the real reconciliation entry points against this local DB and a recording fake only.
	const { positionFundingStatus, syncPositionFunding } = await import(
		"../../src/quant/positionFunding"
	);
	let clock = now;
	Date.now = () => clock;
	await db.executeMultiple(`
		CREATE TABLE tokenized_stock_contract_positions(position_id TEXT PRIMARY KEY,status TEXT,quantity REAL,
			symbol TEXT,contract TEXT,side TEXT,metadata_json TEXT);
		CREATE INDEX eq_uid ON tokenized_stock_contract_trades(position_id);
	`);
	const start = now - 3_600_000;
	async function closed(
		uid: string,
		at: number,
		extra: Record<string, unknown> = {},
	) {
		const first = fill(`${uid}1`, true, 1, 100, -0.01, at);
		const second = fill(`${uid}1`, true, 1, 100, 0.03, at + 1);
		const reduction = fill(`${uid}2`, false, 1, 102, 0.08, at + 1000);
		const stop = fill(`${uid}3`, false, 1, 99, 0.1, at + 2000);
		await eq(
			uid,
			{ ...first, quantity: 2 },
			{ fills: [second, first], ...extra },
		);
		await eq(uid, reduction);
		await eq(
			uid,
			stop,
			{ reconciledFromExchange: true, settlementEvidence: "fills" },
			"native_stop_triggered",
		);
		await db.execute({
			sql: "INSERT INTO tokenized_stock_contract_positions VALUES(?,'CLOSED',0,'NVDAUSDT','NVDA_USDT','long',?)",
			args: [
				uid,
				JSON.stringify({ executionEnvironment: env, executionMode: "testnet" }),
			],
		});
		return [first, second, reduction, stop];
	}
	const valid = await closed("V", start);
	const crossing = await closed("C", start - 10_000);
	const retry = await closed("F", start - 20_000);
	await closed("no-fills", start + 10_000, { fills: [] });
	await closed("wrong-env", start + 20_000, {
		executionEnvironment: "binance:testnet:other",
	});
	const fixtures = [[entry, exit], valid, crossing, retry];
	const calls: string[] = [];
	let selected: ExecutionFill[] = [];
	let failed = true;
	const client = {
		getExecutionFills: async (
			contract: string,
			range: { startTime: number; endTime: number },
		) => {
			calls.push(contract);
			selected =
				fixtures.find((fills) => fills[0].timestamp === range.startTime) ?? [];
			assert.equal(selected.at(-1)?.timestamp, range.endTime);
			return selected;
		},
		getFundingRateHistory: async () => {
			calls.push("rates");
			const at = selected[0].timestamp;
			const prior = {
				t: at - 2_000_000,
				r: 0.0001,
				rateType: "Regular" as const,
			};
			if (selected === retry && failed) return [];
			if (selected === crossing || selected[0] === entry)
				return [prior, { ...prior, t: at + 500 }];
			return [prior];
		},
		getFundingPayments: async () => {
			calls.push("payments");
			return [];
		},
		getPositionStatements: async () => [],
	};
	async function sync(expected?: string) {
		calls.length = 0;
		await syncPositionFunding(db, client);
		assert.deepEqual(calls, expected ? [expected, "rates", "payments"] : []);
	}
	async function equity(uid: string) {
		const row = (
			await loadClosedTradeLedger(db, clock, { environment: env })
		).equity.find((r) => r.positionUid === uid);
		assert.ok(row);
		return row;
	}
	await sync("BTC_USDT"); // Existing crypto due always consumes this round's only slot.
	assert.equal((await equity("V")).netPnlUsdt, null);
	// Generate the proof (not just read it) on a safety-only live-style binding.
	await db.execute("UPDATE system_config SET key='safety:execution_environment' WHERE key='quant:execution_environment'");
	await sync("NVDA_USDT");
	await db.execute("UPDATE system_config SET key='quant:execution_environment' WHERE key='safety:execution_environment'");
	const proven = await equity("V");
	near(proven.netPnlUsdt, 0.8);
	assert.equal(proven.fundingUsdt, 0);
	assert.deepEqual(proven.issues, []);
	assert.ok(
		(await positionFundingStatus(db, env)).positions.some(
			(p) => p.positionUid === "equity:V" && p.status === "verified",
		),
	);
	assert.equal(
		(
			await db.execute(
				"SELECT 1 FROM quant_exchange_fills WHERE contract='NVDA_USDT'",
			)
		).rows.length,
		0,
	);
	assert.equal((await equity("no-fills")).netPnlUsdt, null);
	assert.equal((await equity("wrong-env")).netPnlUsdt, null);

	// Matching PnL alone cannot validate changed fills, duplicate ownership or a different account.
	const setId = async (id: string) =>
		db.execute({
			sql: "UPDATE tokenized_stock_contract_trades SET metadata_json=json_set(metadata_json,'$.fills[0].id',?) WHERE order_id='V3'",
			args: [id],
		});
	await setId("changed");
	assert.equal((await equity("V")).netPnlUsdt, null);
	await setId(valid[3].id);
	await eq("second-owner", valid[3]);
	assert.equal((await equity("V")).netPnlUsdt, null);
	await db.execute(
		"DELETE FROM tokenized_stock_contract_trades WHERE position_id='second-owner'",
	);
	const switchBinding = (id: string) =>
		db.execute({
			sql: "UPDATE system_config SET value=? WHERE key='quant:execution_environment'",
			args: [JSON.stringify({ id })],
		});
	await switchBinding("binance:testnet:other");
	assert.equal((await equity("V")).netPnlUsdt, null);
	assert.ok(
		(await positionFundingStatus(db, env)).positions.some(
			(p) => p.positionUid === "equity:V" && p.status === "pending",
		),
	);
	await switchBinding(env);
	await db.execute(
		"UPDATE tokenized_stock_contract_positions SET quantity=0.1 WHERE position_id='V'",
	);
	assert.ok(!(await read()).equity.some((r) => r.positionUid === "V"));
	await db.execute(
		"UPDATE tokenized_stock_contract_positions SET quantity=0 WHERE position_id='V'",
	);
	near((await equity("V")).netPnlUsdt, 0.8);

	await sync("NVDA_USDT");
	assert.equal(selected, crossing);
	assert.equal((await equity("C")).netPnlUsdt, null);
	await sync("NVDA_USDT");
	assert.equal(selected, retry);
	assert.equal((await equity("F")).fundingUsdt, null);
	await sync();
	clock += 16 * 60_000;
	failed = false;
	await sync("NVDA_USDT");
	assert.equal(selected, retry); // Cross-settlement stays unresolved even beyond the retry cooldown.
	near((await equity("F")).netPnlUsdt, 0.8);
	await sync();
	await raw("conflicting-crypto-uid", retry[0], null, env);
	assert.equal((await equity("F")).netPnlUsdt, null);
	await db.execute(
		"UPDATE quant_position_funding_checks SET last_error='failed' WHERE position_uid='equity:V'",
	);
	assert.equal((await equity("V")).netPnlUsdt, null);
	await db.execute(
		"UPDATE quant_position_funding_checks SET last_error=NULL WHERE position_uid='equity:V'",
	);
	// safety:execution_environment alone must verify cleanly when quant:execution_environment is absent,
	// while conflicting safety vs quant bindings must reject verification.
	await db.execute("DELETE FROM system_config WHERE key='quant:execution_environment'");
	await db.execute({
		sql: "INSERT INTO system_config(key,value) VALUES('safety:execution_environment',?)",
		args: [JSON.stringify({ id: env })],
	});
	near((await equity("V")).netPnlUsdt, 0.8);
	await db.execute({
		sql: "INSERT INTO system_config(key,value) VALUES('quant:execution_environment',?)",
		args: [JSON.stringify({ id: "binance:testnet:other" })],
	});
	assert.equal((await equity("V")).netPnlUsdt, null);
	console.log("closedTradeLedger: all checks passed");
} finally {
	Date.now = originalNow;
	db.close();
}
