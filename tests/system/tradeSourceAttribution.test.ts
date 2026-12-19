import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import {
	resolveCryptoTradeAttributions,
	resolveEquityTradeAttribution,
	stampTradeAttribution,
} from "../../src/services/tradeSourceAttribution";

async function run() {
	const db = createClient({ url: ":memory:" });
	try {
		await db.executeMultiple(`
			CREATE TABLE trades (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				order_id TEXT NOT NULL,
				symbol TEXT NOT NULL,
				position_uid TEXT,
				time_horizon TEXT DEFAULT 'medium_term',
				risk_profile TEXT DEFAULT 'medium_term',
				side TEXT NOT NULL,
				type TEXT NOT NULL,
				price REAL NOT NULL,
				quantity REAL NOT NULL,
				leverage INTEGER NOT NULL,
				pnl REAL,
				fee REAL,
				timestamp TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'filled',
				order_source TEXT,
				opened_strategy TEXT
			);
			CREATE TABLE positions (
				position_uid TEXT PRIMARY KEY,
				symbol TEXT NOT NULL,
				side TEXT NOT NULL,
				source TEXT,
				opened_strategy TEXT,
				intent_note TEXT
			);
			CREATE TABLE llm_resting_orders (
				id TEXT PRIMARY KEY,
				order_id TEXT,
				owner TEXT,
				intent_note TEXT
			);
			CREATE TABLE midterm_trend_events (
				id TEXT PRIMARY KEY,
				symbol TEXT NOT NULL,
				bar_close INTEGER NOT NULL,
				status TEXT NOT NULL,
				details_json TEXT,
				created_at TEXT NOT NULL
			);
			CREATE TABLE quant_exchange_fills (
				environment TEXT NOT NULL,
				contract TEXT NOT NULL,
				fill_id TEXT NOT NULL,
				position_uid TEXT,
				order_id TEXT
			);
			CREATE TABLE ai_position_theses (
				environment TEXT NOT NULL,
				uid TEXT NOT NULL,
				revision INTEGER NOT NULL,
				cycle_id TEXT NOT NULL,
				thesis TEXT NOT NULL,
				created INTEGER NOT NULL
			);
			CREATE TABLE agent_decisions (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				timestamp TEXT NOT NULL,
				market_analysis TEXT,
				actions_taken TEXT
			);
		`);

		// 1. 直接持久化 & stampTradeAttribution
		await db.execute({
			sql: `INSERT INTO trades(order_id,symbol,position_uid,side,type,price,quantity,leverage,fee,timestamp,status)
			      VALUES('ord-manual-1','ADA','ADA-long-medium_term-ord-manual-1','long','open',0.135,100,3,0.004,'2026-12-19T08:00:00Z','filled')`,
			args: [],
		});
		await stampTradeAttribution(db, {
			orderId: "ord-manual-1",
			positionUid: "ADA-long-medium_term-ord-manual-1",
			type: "open",
			orderSource: "manual",
			openedStrategy: "manual",
			overwrite: true,
		});

		// 2. 历史 4H EMA20 挂单开仓 + 后续交易所止损平仓（positions 已删除，靠 llm_resting_orders + entryOrderId 回溯）
		await db.execute({
			sql: `INSERT INTO llm_resting_orders(id,order_id,owner,intent_note) VALUES('r1','100020','midterm_4h_trend','{"midTermTrend4h":{"strategy":"midterm_4h_ema20_gtx"}}')`,
			args: [],
		});
		await db.execute({
			sql: `INSERT INTO trades(order_id,symbol,position_uid,side,type,price,quantity,leverage,pnl,fee,timestamp,status)
			      VALUES('999020','DOGE','DOGE-short-medium_term-100020','short','close',0.049,3000,3,-4.38,0.075,'2026-12-19T09:15:00Z','filled')`,
			args: [],
		});

		// 3. 历史 4H Keltner 突破开仓（靠 midterm_trend_events 回溯）
		await db.execute({
			sql: `INSERT INTO midterm_trend_events(id,symbol,bar_close,status,details_json,created_at)
			      VALUES('mt1','ZEC',1797600000000,'keltner_filled','{"orderResult":{"orderId":"100030","positionUid":"ZEC-long-medium_term-100030"}}','2026-12-19T08:19:00Z')`,
			args: [],
		});
		await db.execute({
			sql: `INSERT INTO trades(order_id,symbol,position_uid,side,type,price,quantity,leverage,fee,timestamp,status)
			      VALUES('100030','ZEC','ZEC-long-medium_term-100030','long','open',682.06,0.031,3,0.004,'2026-12-19T08:19:00Z','filled')`,
			args: [],
		});

		// 4. 15m 多策略量化成交（靠 quant_exchange_fills 回溯）
		await db.execute({
			sql: `INSERT INTO quant_exchange_fills(environment,contract,fill_id,position_uid,order_id)
			      VALUES('live','XRP_USDT','f1','XRP-short-scalp-100040','100040')`,
			args: [],
		});
		await db.execute({
			sql: `INSERT INTO trades(order_id,symbol,position_uid,time_horizon,risk_profile,side,type,price,quantity,leverage,fee,timestamp,status)
			      VALUES('100040','XRP','XRP-short-scalp-100040','scalp','scalp','short','open',0.7708,54.5,2,0.021,'2026-12-19T02:43:00Z','filled')`,
			args: [],
		});

		// 5. 组合 AI 开仓 + 人工手动平仓（靠 ai_position_theses + agent_decisions 回溯）
		await db.execute({
			sql: `INSERT INTO ai_position_theses(environment,uid,revision,cycle_id,thesis,created)
			      VALUES('live','BTC-long-medium_term-100050',1,'c1','{}',1797600000000)`,
			args: [],
		});
		await db.execute({
			sql: `INSERT INTO agent_decisions(timestamp,market_analysis,actions_taken)
			      VALUES('2026-12-19T10:00:05Z','{"trigger":"manual_close","symbol":"BTC","side":"long","positionUid":"BTC-long-medium_term-100050"}','[]')`,
			args: [],
		});
		await db.execute({
			sql: `INSERT INTO trades(order_id,symbol,position_uid,side,type,price,quantity,leverage,pnl,fee,timestamp,status)
			      VALUES('999050','BTC','BTC-long-medium_term-100050','long','close',96000,0.01,3,12.5,0.4,'2026-12-19T10:00:00Z','filled')`,
			args: [],
		});

		const rowsRes = await db.execute("SELECT * FROM trades ORDER BY id ASC");
		const map = await resolveCryptoTradeAttributions(db, rowsRes.rows as any[]);

		const r1 = map.get(String((rowsRes.rows[0] as any).id));
		assert.equal(r1?.category, "manual");
		assert.equal(r1?.label, "人工");

		const r2 = map.get(String((rowsRes.rows[1] as any).id));
		assert.equal(r2?.category, "quant");
		assert.equal(r2?.key, "midterm_4h_ema20_gtx");
		assert.equal(r2?.label, "4H EMA20");

		const r3 = map.get(String((rowsRes.rows[2] as any).id));
		assert.equal(r3?.category, "quant");
		assert.equal(r3?.key, "midterm_4h_keltner_trail");
		assert.equal(r3?.label, "4H Keltner");

		const r4 = map.get(String((rowsRes.rows[3] as any).id));
		assert.equal(r4?.category, "quant");
		assert.equal(r4?.key, "range_reversion_15m_gtx");
		assert.equal(r4?.label, "15m 区间");

		const r5 = map.get(String((rowsRes.rows[4] as any).id));
		assert.equal(r5?.category, "manual");
		assert.equal(r5?.key, "manual_close");
		assert.equal(r5?.label, "人工平仓");
		assert.ok(r5?.detail.includes("组合 AI"), `expected detail to include 组合 AI, got: ${r5?.detail}`);

		// 6. 美股永续归属测试
		const eqOrb = resolveEquityTradeAttribution({
			type: "open",
			source: "us_equity_quant",
			meta: { strategy: "orb_30m_regular" },
		});
		assert.equal(eqOrb.category, "quant");
		assert.equal(eqOrb.label, "美股 ORB");

		const eqManualClose = resolveEquityTradeAttribution({
			type: "close",
			source: "dashboard_manual_close",
			posMeta: { strategy: "xsec_momentum" },
		});
		assert.equal(eqManualClose.category, "manual");
		assert.equal(eqManualClose.label, "人工平仓");
		assert.ok(eqManualClose.detail.includes("横截面动量"));

		const eqExt = resolveEquityTradeAttribution({
			type: "open",
			source: "exchange_manual",
		});
		assert.equal(eqExt.category, "external");
		assert.equal(eqExt.label, "外部同步");

		// 7. 精简表缺列静默降级测试
		const minimalDb = createClient({ url: ":memory:" });
		try {
			await minimalDb.execute("CREATE TABLE trades (id INTEGER PRIMARY KEY, order_id TEXT, type TEXT)");
			await minimalDb.execute("INSERT INTO trades(order_id, type) VALUES('o1', 'open')");
			await stampTradeAttribution(minimalDb, {
				orderId: "o1",
				type: "open",
				orderSource: "manual",
				openedStrategy: "manual",
			});
		} finally {
			minimalDb.close();
		}

		console.log("tradeSourceAttribution.test.ts PASS");
	} finally {
		db.close();
	}
}

run().catch((err) => {
	console.error(err);
	process.exit(1);
});
