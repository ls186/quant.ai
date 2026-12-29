import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import {
	emptyUniverseMinutes,
	readEquityWindow,
	readPortfolioWindow,
	readQuantWindow,
	readTrendWindow,
	summarizeClosed,
	timingSummary,
	diagnosticCode,
} from "../../src/services/operationalMetrics";
import {
	checkEquityEntry,
	equityEntryBlock,
} from "../../src/services/equityEntryFreshness";
import type { ClosedTradeRow } from "../../src/services/closedTradeLedger";

const now = Date.parse("2026-12-16T16:00:00Z");
const start = now - 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const env = "binance:testnet:fixture";
assert.ok(process.env.DATABASE_URL);
const db = createClient({ url: process.env.DATABASE_URL });
try {
	await db.executeMultiple(`
		CREATE TABLE quant_events(id TEXT,execution TEXT,created_at TEXT,status TEXT,bar_close INTEGER,payload TEXT);
		CREATE TABLE tokenized_stock_contract_cycles(environment TEXT,execution_mode TEXT,status TEXT,reason TEXT,
			usage_json TEXT,proposal_json TEXT,actions_json TEXT,as_of TEXT,updated_at TEXT);
		CREATE TABLE ai_portfolio_cycles(id TEXT,environment TEXT,mode TEXT,as_of INTEGER,status TEXT,updated INTEGER,reason TEXT);
		CREATE TABLE ai_portfolio_actions(cycle_id TEXT,action TEXT,status TEXT,target TEXT);
		CREATE TABLE midterm_trend_events(id TEXT,environment TEXT,status TEXT,created_at TEXT,details_json TEXT);
		CREATE TABLE llm_resting_orders(environment TEXT,owner TEXT,filled_quantity REAL,created_at TEXT);
	`);
	// More than all former display limits. Include both endpoints and the same instant in UTC+08.
	const count = 103;
	const times = [
		start - 1,
		...Array.from({ length: count }, (_, i) => start + i),
		now,
	];
	const queries = times.flatMap((t, i) => {
		const at = t === start ? "2026-12-16T00:00:00.000+08:00" : iso(t);
		return [
			{
				sql: "INSERT INTO quant_events VALUES(?,? ,?,'evaluated',?,NULL)",
				args: [`evaluation:${i}`, "live", at, t],
			},
			{
				sql: "INSERT INTO tokenized_stock_contract_cycles VALUES(?, 'testnet','hold',NULL,'{}','{}','[]',?,?)",
				args: [env, at, iso(t + 9000)],
			},
			{
				sql: "INSERT INTO ai_portfolio_cycles VALUES(?,?,'execute',?,'reviewed',?,NULL)",
				args: [String(i), env, t - 5000, t],
			},
			{
				sql: "INSERT INTO midterm_trend_events VALUES(?,?,'evaluated',?,NULL)",
				args: [`mt4h:${i}`, env, at],
			},
		];
	});
	await db.batch(queries, "write");
	await db.executeMultiple(`
		INSERT INTO quant_events VALUES('evaluation:paper','paper','${iso(start)}','evaluated',${start},NULL),
			('signal:failure','live','${iso(start)}','error',${start},'bad'),
			('signal:1:validation','live','${iso(start)}','opened',${start},NULL),
			('signal:1','live','${iso(start)}','blocked',${start},'{"reasonCode":"quant_blocked","entryTiming":{"stages":"bad"}}'),
			('signal:2','live','${iso(start)}','opened',${start},'{"entryTiming":{"stages":[{"stage":"submission","startedAt":${start + 2500}},{"stage":"fill_confirmation","endedAt":${start + 15500}}]}}');
		UPDATE ai_portfolio_cycles SET status='rejected',reason='portfolio_signal_expired' WHERE id='1';
		UPDATE ai_portfolio_cycles SET status='released',reason='closed_after_fill' WHERE id='3';
		INSERT INTO ai_portfolio_actions VALUES('1','select','validated','A'),('2','select','uncertain','B'),
			('2','reduce','settled','C'),('3','select','released','D');
		UPDATE tokenized_stock_contract_cycles SET status='executed',reason='equity_quote_stale',usage_json='{"latencyMs":500}',
			proposal_json='{"plan":{"select":{"symbol":"A"}}}',actions_json='[{"entryCheckMs":16320}]' WHERE as_of='${iso(start + 1)}';
		INSERT INTO tokenized_stock_contract_cycles VALUES('${env}','dry_run','hold',NULL,NULL,NULL,NULL,'${iso(start)}','${iso(start)}'),
			('other','testnet','hold',NULL,NULL,NULL,NULL,'${iso(start)}','${iso(start)}');
		INSERT INTO llm_resting_orders VALUES('${env}','midterm_4h_trend',0,'${iso(start)}'),
			('${env}','midterm_4h_trend',0.3,'${iso(start)}'),('other','midterm_4h_trend',1,'${iso(start)}');
		UPDATE midterm_trend_events SET status='keltner_filled',details_json='{"metrics":{"signalAt":1000},"orderResult":{"entryTiming":{"checkedAt":4321}}}' WHERE id='mt4h:3';
		UPDATE midterm_trend_events SET status='placed' WHERE id IN ('mt4h:1','mt4h:2');
	`);
	const q = (await readQuantWindow(db, now, "live")).funnel;
	assert.deepEqual(
		[q.evaluated, q.signals, q.executed, q.blocked, q.topBlockReason],
		[count, 3, 1, 1, "quant_blocked"],
	);
	assert.equal(q.errors, 1);
	assert.deepEqual(
		[q.timings?.submission?.p95Ms, q.timings?.confirmation?.p50Ms],
		[2500, 13000],
	);
	await db.executeMultiple(`
		ALTER TABLE ai_portfolio_cycles ADD COLUMN snapshot TEXT;
		ALTER TABLE ai_portfolio_cycles ADD COLUMN usage TEXT;
		UPDATE ai_portfolio_cycles SET snapshot='{"signalBatch":{"closedAt":${start - 15500}}}',usage='{"latencyMs":1200}' WHERE id='1';
	`);
	const pf = (await readPortfolioWindow(db, now, env, true)).funnel;
	assert.deepEqual(
		[pf.evaluated, pf.signals, pf.filled, pf.pending, pf.rejected, pf.expired],
		[count, 3, 1, 1, 1, 1],
	);
	assert.deepEqual(
		[
			pf.timings?.intake?.p50Ms,
			pf.timings?.signal?.p50Ms,
			pf.timings?.model?.p50Ms,
		],
		[10500, 15500, 1200],
	);
	const eq = await readEquityWindow(db, now, env, "testnet");
	assert.deepEqual(
		[eq.evaluated, eq.signals, eq.executed, eq.expired],
		[count, 1, 1, 1],
	);
	assert.deepEqual(
		[
			eq.timings?.entry?.p50Ms,
			eq.timings?.cycle?.p95Ms,
			eq.timings?.model?.count,
		],
		[16320, 9000, 1],
	);
	const mt = await readTrendWindow(db, now, env, true);
	assert.deepEqual(
		[
			mt.funnel.evaluated,
			mt.placed,
			mt.ema,
			mt.keltner,
			mt.funnel.filled,
			mt.funnel.blocked,
		],
		[count, 2, 1, 1, 2, 0],
	);
	assert.equal(mt.funnel.timings?.recheck?.p50Ms, 3321);
	assert.equal(timingSummary([-1, Number.NaN]), undefined);
	assert.equal(diagnosticCode("bad detail not a code"), null);
	const closed = [2, -1, null].map(
		(netPnlUsdt) => ({ netPnlUsdt, issues: [] }) as unknown as ClosedTradeRow,
	);
	const p = summarizeClosed(closed);
	assert.deepEqual(
		[p.trades, p.pendingTrades, p.netPnlUsdt, p.winRatePct, p.profitFactor],
		[3, 1, null, 50, 2],
	);
	assert.equal(p.verifiedNetSubtotalUsdt, 1);
	assert.equal(summarizeClosed([]).netPnlUsdt, null);
	await db.execute("CREATE TABLE universe_snapshots(scope,consumer,generated_at,payload)");
	for (let i = 0; i <= 16; i++) {
		await db.execute({
			sql: "INSERT INTO universe_snapshots VALUES('paper','15m',?,?)",
			args: [now - i * 60000, JSON.stringify({policyRevision: 2, symbols: []})],
		});
	}
	assert.equal(await emptyUniverseMinutes(db, "paper", 2, now), 16);
	assert.equal(await emptyUniverseMinutes(db, "live", 2, now), null);
	assert.equal(await emptyUniverseMinutes(db, "paper", 3, now), null);
	assert.equal(await emptyUniverseMinutes(db, "paper", 2, now + 120000), null);
	await db.execute({sql:"UPDATE universe_snapshots SET payload=? WHERE generated_at=?",
		args:[JSON.stringify({policyRevision: 2, symbols: ["BTC"]}), now - 300000]});
	assert.equal(await emptyUniverseMinutes(db, "paper", 2, now), 4);
} finally {
	db.close();
}

assert.equal(equityEntryBlock({ asOf: now }, now + 59999), null);
assert.equal(
	equityEntryBlock({ asOf: now }, now + 60000),
	"equity_signal_expired",
);
assert.equal(equityEntryBlock({ asOf: now }, now - 1), "equity_clock_invalid");
assert.equal(
	equityEntryBlock({ asOf: now, barClose: now - 900000 }, now),
	"equity_source_bar_stale",
);
assert.equal(equityEntryBlock({ asOf: now - 1 }, now), "equity_bar_changed");
const noon = Date.parse("2026-12-16T17:00:00Z");
assert.equal(
	equityEntryBlock({ asOf: noon - 1, strategy: "orb_30m_regular" }, noon),
	"equity_orb_window_closed",
);
const close = Date.parse("2026-07-10T20:00:00Z");
assert.equal(
	equityEntryBlock({ asOf: close - 1 }, close),
	"equity_session_changed",
);
const clock = Date.now;
try {
	Date.now = () => now;
	assert.equal(
		checkEquityEntry({ asOf: now }, false, now),
		"equity_quote_stale",
	);
	assert.equal(
		checkEquityEntry({ asOf: now }, false, now, now - 15000),
		"equity_quote_stale",
	);
	assert.equal(checkEquityEntry({ asOf: now }, false, now, now - 14999), null);
	assert.equal(checkEquityEntry({ asOf: now }, false, now, now + 150), null);
	assert.equal(
		checkEquityEntry({ asOf: now }, false, now, now + 2001),
		"equity_quote_stale",
	);
	assert.equal(
		equityEntryBlock({ asOf: now, strategy: "crypto_proxy_zscore", barClose: now - 3_500_000 }, now),
		null,
	);
	assert.equal(
		equityEntryBlock({ asOf: now, strategy: "xsec_momentum", barClose: now - 40_000_000 }, now),
		null,
	);
	assert.equal(
		checkEquityEntry(undefined, false, now - 15000),
		"equity_quote_stale",
	);
	assert.equal(checkEquityEntry(undefined, false, now - 14999), null);
	assert.equal(
		checkEquityEntry({ asOf: start, simulationStartedAt: now }, false),
		"equity_signal_expired",
	);
} finally {
	Date.now = clock;
}
console.log("Operational windows, attribution and latency checks passed.");
