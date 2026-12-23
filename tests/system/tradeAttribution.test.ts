import test from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import {
	classifyPosition,
	classifyRestingOrder,
	loadTradeAttribution,
} from "../../src/services/tradeAttribution";
import {
	assertFreshMidTermEntry,
	readMidTermOpeningFills,
} from "../../src/services/midTermEntryGuard";
import {
	checkOrderBeforeSend,
	OrderNotSubmittedError,
} from "../../src/services/orderSubmissionError";
import type { ExecutionFill } from "../../src/services/executionFills";

const ema = "midterm_4h_ema20_gtx";
const keltner = "midterm_4h_keltner_trail";
const note = (strategy: string) =>
	JSON.stringify({ midTermTrend4h: { strategy } });
const medium = { risk_profile: "medium_term", time_horizon: "medium_term" };

test("distinct opening strategies take precedence over the shared holding period", () => {
	assert.equal(
		classifyPosition({ ...medium, opened_strategy: ema }),
		"midterm_4h_ema20",
	);
	assert.equal(
		classifyPosition({ ...medium, intent_note: note(keltner) }),
		"midterm_4h_keltner",
	);
	assert.equal(
		classifyPosition({
			...medium,
			opened_strategy: ema,
			intent_note: note(keltner),
		}),
		"unattributed",
	);
	assert.equal(
		classifyPosition({ ...medium, source: "midterm_4h_trend" }),
		"unattributed",
	);
	assert.equal(
		classifyPosition({
			...medium,
			source: "llm",
			intent_note: `mentions ${ema}`,
		}),
		"legacy_midterm",
	);
	assert.equal(
		classifyPosition({
			...medium,
			source: "llm",
			opened_strategy: "portfolio",
		}),
		"portfolio_ai",
	);
	assert.equal(
		classifyPosition({ intent_note: "portfolio:cycle" }),
		"portfolio_ai",
	);
	assert.equal(
		classifyPosition({ opened_strategy: "multi_quant:range_reversion:v2" }),
		"crypto_quant",
	);
	assert.equal(
		classifyPosition({ risk_profile: "scalp", time_horizon: "scalp" }),
		"unattributed",
	);
	assert.equal(
		classifyPosition({ risk_profile: "scalp", time_horizon: "medium_term" }),
		"unattributed",
	);
	assert.equal(classifyPosition({ intent_note: "malformed" }), "unattributed");
	assert.equal(
		classifyRestingOrder({ owner: "midterm_4h_trend" }),
		"midterm_4h_ema20",
	);
	assert.equal(
		classifyRestingOrder({ strategy_version: "midterm_4h_trend:v1" }),
		"midterm_4h_ema20",
	);
	assert.equal(
		classifyRestingOrder({ strategy_version: "midterm_4h_ema20_gtx:v1" }),
		"midterm_4h_ema20",
	);
	assert.equal(
		classifyRestingOrder({ strategy_version: "portfolio_gtx:abc" }),
		"portfolio_ai",
	);
	assert.equal(
		classifyRestingOrder({ owner: "llm", intent_note: note(ema) }),
		"unattributed",
	);
});

const trade = (orderId: string) => ({
	symbol: "SOL",
	side: "long",
	environment: "scope",
	positionUid: `uid-${orderId}`,
	openOrderIds: [orderId],
	closeOrderIds: [`exit-${orderId}`],
	riskProfile: "medium_term",
	timeHorizon: "medium_term",
});

test("historical evidence is exact, environment scoped and does not duplicate partial exits", async () => {
	const db = createClient({ url: ":memory:" });
	try {
		await db.executeMultiple(`
      CREATE TABLE llm_resting_orders(environment TEXT,symbol TEXT,side TEXT,order_id TEXT,owner TEXT,strategy_version TEXT);
      INSERT INTO llm_resting_orders VALUES
        ('scope','SOL','long','1','midterm_4h_trend','midterm_4h_ema20_gtx:v1'),
        ('other','SOL','long','1','portfolio',NULL),
        ('scope','ETH','long','2','midterm_4h_trend',NULL),
        ('scope','SOL','short','2','midterm_4h_trend',NULL),
        ('scope','SOL','long','3',NULL,NULL),
        ('scope','SOL','long','4','portfolio',NULL);
      CREATE TABLE midterm_trend_events(environment TEXT,symbol TEXT,side TEXT,status TEXT,details_json TEXT);
      INSERT INTO midterm_trend_events VALUES
        ('scope','SOL','long','keltner_filled','{"orderResult":{"orderId":"5"}}'),
        ('scope','SOL','long','keltner_filled','{"orderResult":{"orderId":"4"}}'),
        ('scope','SOL','long','placed','{"orderResult":{"orderId":"1"}}'),
        ('scope','SOL','long','placed','malformed'),
        ('scope','SOL','long','blocked:ioc_unfilled','{"orderResult":{"orderId":"2"}}');
      CREATE TABLE ai_position_theses(environment TEXT,uid TEXT,revision INTEGER);
      INSERT INTO ai_position_theses VALUES ('scope','uid-6',1),('scope','uid-6',2),('other','uid-2',1);
      CREATE TABLE quant_order_intents(environment TEXT,symbol TEXT,action TEXT,order_id TEXT,context_json TEXT);
      INSERT INTO quant_order_intents VALUES
        ('scope','SOL','close','exit-7','{"position":{"position_uid":"uid-7","side":"long","opened_strategy":"midterm_4h_keltner_trail"}}'),
        ('scope','SOL','close','exit-2','{"position":{"position_uid":"wrong","side":"long","opened_strategy":"portfolio"}}'),
        ('scope','SOL','open','8','{"signal":{"side":"long","symbol":"SOL","strategy":"range_reversion"}}');`);
		const rows = ["1", "2", "3", "4", "5", "6", "7", "8"].map(trade);
		rows[4].closeOrderIds.push("second-exit");
		const snapshot = JSON.stringify(rows);
		assert.deepEqual(await loadTradeAttribution(db, rows, "scope"), [
			"midterm_4h_ema20",
			"legacy_midterm",
			"legacy_midterm",
			"unattributed",
			"midterm_4h_keltner",
			"portfolio_ai",
			"midterm_4h_keltner",
			"crypto_quant",
		]);
		assert.equal(JSON.stringify(rows), snapshot);
		assert.deepEqual(await loadTradeAttribution(db, [trade("1")], "other"), [
			"unattributed",
		]);
		assert.deepEqual(
			await loadTradeAttribution(db, [{ ...trade("1"), environment: null }]),
			["unattributed"],
		);
		assert.deepEqual(await loadTradeAttribution(db, []), []);
	} finally {
		db.close();
	}
});

test("legacy schema and a missing position preserve only the supported category", async () => {
	const db = createClient({ url: ":memory:" });
	try {
		const row = { ...trade("42"), positionUid: "different-uid" };
		assert.deepEqual(await loadTradeAttribution(db, [row]), ["legacy_midterm"]);
		await db.execute(
			"CREATE TABLE llm_resting_orders(environment TEXT,symbol TEXT,side TEXT,order_id TEXT,intent_note TEXT)",
		);
		await db.execute({
			sql: "INSERT INTO llm_resting_orders VALUES(?,?,?,?,?)",
			args: ["scope", "SOL", "long", "42", note(ema)],
		});
		assert.deepEqual(await loadTradeAttribution(db, [row]), [
			"midterm_4h_ema20",
		]);
		assert.deepEqual(
			await loadTradeAttribution(db, [
				{ ...row, openOrderIds: [], riskProfile: "", timeHorizon: "" },
			]),
			["unattributed"],
		);
	} finally {
		db.close();
	}
});

test("compact journal evidence must identify one completed order or the exact closing UID", async () => {
	const db = createClient({ url: ":memory:" });
	try {
		await db.executeMultiple(`
      CREATE TABLE quant_order_intents(environment TEXT,symbol TEXT,action TEXT,order_id TEXT,status TEXT,context_json TEXT);
      INSERT INTO quant_order_intents VALUES
        ('scope','SOL','open','1','completed','{"signal":{"strategy":"range_reversion"}}'),
        ('scope','SOL','open','2','unfilled','{"signal":{"strategy":"range_reversion"}}'),
        ('scope','SOL','close','exit-3','completed','{"position":{"position_uid":"uid-3","opened_strategy":"multi_quant:range_reversion:v1"}}'),
        ('scope','SOL','open','4','completed','{"signal":{"strategy":"range_reversion","side":"short"}}');
      CREATE TABLE quant_events(id TEXT PRIMARY KEY,symbol TEXT,status TEXT,payload TEXT);
      INSERT INTO quant_events VALUES
        ('exit:live:uid-5:exit-5','SOL','reduced','{"environment":{"id":"scope"},"positionUid":"uid-5","orderId":"exit-5"}'),
        ('exit:live:uid-6:exit-6','SOL','closed','{"environment":{"id":"other"},"positionUid":"uid-6","orderId":"exit-6"}');`);
		const rows = ["1", "2", "3", "4", "5", "6"].map((id) => ({
			...trade(id),
			riskProfile: "scalp",
			timeHorizon: "scalp",
		}));
		assert.deepEqual(await loadTradeAttribution(db, rows), [
			"crypto_quant",
			"unattributed",
			"crypto_quant",
			"unattributed",
			"crypto_quant",
			"unattributed",
		]);
		assert.deepEqual(
			await loadTradeAttribution(db, [
				rows[0],
				{ ...rows[0], positionUid: "other" },
			]),
			["unattributed", "unattributed"],
		);
	} finally {
		db.close();
	}
});

test("revalidate at dispatch after leverage and adapter delays, with separate quote and bar deadlines", async () => {
	const barClose = Date.parse("2026-12-16T00:00:00Z");
	const nextBar = barClose + 4 * 3600000;
	const quote = {
		barClose,
		quoteRequestedAt: barClose + 100,
		exchangeTimestamp: barClose + 200,
		quoteMaxAgeMs: 30000,
	};
	const checked = assertFreshMidTermEntry(quote, barClose + 30099);
	assert.equal(checked.checkedAt, barClose + 30099);
	await assert.rejects(
		checkOrderBeforeSend(() => {
			assertFreshMidTermEntry(quote, barClose + 30100);
		}),
		(error: unknown) =>
			error instanceof OrderNotSubmittedError &&
			error.message === "midterm_4h_quote_stale",
	);
	const late = {
		...quote,
		quoteRequestedAt: nextBar - 10,
		exchangeTimestamp: nextBar - 5,
	};
	assert.doesNotThrow(() => assertFreshMidTermEntry(late, nextBar - 1));
	assert.throws(() => assertFreshMidTermEntry(late, nextBar), /signal_expired/);
	assert.throws(
		() =>
			assertFreshMidTermEntry(
				{ ...quote, barClose: barClose + 1 },
				barClose + 300,
			),
		/signal_expired/,
	);
	assert.throws(
		() => assertFreshMidTermEntry(quote, barClose - 1),
		/signal_expired/,
	);
	assert.doesNotThrow(() =>
		assertFreshMidTermEntry({ ...quote, exchangeTimestamp: barClose + 450 }, barClose + 300),
	);
	for (const exchangeTimestamp of [
		null,
		undefined,
		Number.NaN,
		0,
		barClose - 30000,
		barClose + 2301,
	])
		assert.throws(
			() =>
				assertFreshMidTermEntry(
					{ ...quote, exchangeTimestamp },
					barClose + 300,
				),
			/quote_stale/,
		);
	assert.throws(
		() =>
			assertFreshMidTermEntry({ ...quote, quoteMaxAgeMs: 0 }, barClose + 300),
		/quote_stale/,
	);
});

test("complete signed USDT executions distinguish a maker rebate, zero fee and missing evidence", async () => {
	const input = {
		orderId: "order",
		contract: "SOL_USDT",
		side: "long" as const,
		filledSize: 2,
		startTime: Date.now() - 10000,
	};
	const fill: ExecutionFill = {
		id: "a",
		orderId: "order",
		contract: input.contract,
		side: "buy",
		positionSide: "long",
		price: 100,
		quantity: 1,
		fee: -0.01,
		feeCurrency: "USDT",
		timestamp: input.startTime + 500,
	};
	const read = (fills: ExecutionFill[]) =>
		readMidTermOpeningFills({ getExecutionFills: async () => fills }, input);
	const proof = await read([fill, { ...fill, id: "b", price: 102 }]);
	assert.equal(proof.fee, -0.02);
	assert.equal(proof.price, 101);
	assert.equal((await read([{ ...fill, quantity: 2, fee: 0 }])).fee, 0);
	for (const fills of [
		[],
		[fill],
		[fill, fill],
		[{ ...fill, quantity: 2, feeCurrency: "BNB" }],
		[{ ...fill, quantity: 2, fee: Number.NaN }],
	])
		await assert.rejects(read(fills));
});
