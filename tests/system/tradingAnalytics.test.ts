import { quantEnvironment } from "../../src/quant/environment";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { computeTradingAnalytics, toChinaDateParts } from "../../src/services/tradingAnalyticsService";

async function runTests() {
	// 1. 北京时间跨日边界测试：UTC 2026-12-10T16:30:00Z 应归属 2026-12-11 00:30 CST (周五)
	{
		const parts = toChinaDateParts(Date.parse("2026-12-10T16:30:00Z"));
		assert.equal(parts.dateStr, "2026-12-11");
		assert.equal(parts.monthStr, "2026-12");
		assert.equal(parts.hour, 0);
		assert.equal(parts.weekday, 5); // 2026-12-11 是周五
	}

	// 2. 空数据库（缺可选表）安全返回
	{
		const emptyDb = createClient({ url: ":memory:" });
		const res = await computeTradingAnalytics(emptyDb, {
			assetClass: "all",
			range: "all",
			includeFunding: true,
			nowMs: Date.parse("2026-12-18T12:00:00Z"),
		});
		assert.equal(res.success, true);
		assert.equal(res.summary.totalTrades, 0);
		assert.equal(res.summary.netPnl, 0);
		assert.equal(res.dailySeries.length, 0);
		assert.equal(res.byWeekday.length, 7);
		assert.equal(res.byHour.length, 24);
	}

	// 3. 综合实盘账本测试（加密多腿合并 + 美股兜底PnL + dry_run排除 + 资金费率 + 净值回撤）
	const db = createClient({ url: ":memory:" });
	await db.batch([
		`CREATE TABLE trades (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			order_id TEXT,
			position_uid TEXT,
			symbol TEXT,
			side TEXT,
			type TEXT,
			price REAL,
			quantity REAL,
			leverage INTEGER,
			pnl REAL,
			fee REAL,
			timestamp TEXT,
			status TEXT,
			time_horizon TEXT,
			risk_profile TEXT
		)`,
		`CREATE TABLE positions (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			position_uid TEXT,
			opened_strategy TEXT,
			source TEXT,
			intent_note TEXT
		)`,
		`CREATE TABLE ai_position_theses (
			environment TEXT,
			uid TEXT,
			revision INTEGER,
			cycle_id TEXT,
			thesis TEXT
		)`,
		`CREATE TABLE tokenized_stock_contract_positions (
			position_id TEXT PRIMARY KEY,
			symbol TEXT,
			entry_price REAL,
			opened_at TEXT,
			metadata_json TEXT
		)`,
		`CREATE TABLE tokenized_stock_contract_trades (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			position_id TEXT,
			order_id TEXT,
			symbol TEXT,
			contract TEXT,
			side TEXT,
			type TEXT,
			price REAL,
			quantity REAL,
			leverage REAL,
			source TEXT,
			metadata_json TEXT,
			timestamp TEXT
		)`,
		`CREATE TABLE quant_funding_payments (
			environment TEXT,
			bill_id TEXT,
			contract TEXT,
			amount REAL,
			timestamp INTEGER,
			payload TEXT
		)`,
		`CREATE TABLE account_history (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			timestamp TEXT,
			total_value REAL,
			environment TEXT DEFAULT '${quantEnvironment().id}'
		)`,
	]);

	// 加密交易 1：SOL SHORT 分两腿平仓（同 position_uid），应在 2026-12-11 CST 合并为 1 笔 +12.0 USDT，策略归因 midterm_4h_keltner_trail
	await db.batch([
		`INSERT INTO trades (order_id, position_uid, symbol, side, type, price, quantity, leverage, pnl, fee, timestamp, status, time_horizon, risk_profile)
		 VALUES
		 ('o1', 'uid-sol-1', 'SOL_USDT', 'short', 'open', 60.0, 2.0, 2, NULL, 0.05, '2026-12-10T08:00:00Z', 'filled', 'medium_term', 'medium_term'),
		 ('c1', 'uid-sol-1', 'SOL_USDT', 'short', 'close', 55.0, 1.0, 2, 5.0, 0.03, '2026-12-10T15:00:00Z', 'filled', 'medium_term', 'medium_term'),
		 ('c2', 'uid-sol-1', 'SOL_USDT', 'short', 'close', 53.0, 1.0, 2, 7.0, 0.03, '2026-12-10T17:00:00Z', 'filled', 'medium_term', 'medium_term')`,
		`INSERT INTO positions (position_uid, opened_strategy, source, intent_note)
		 VALUES ('uid-sol-1', 'midterm_4h_keltner_trail', 'quant', '{}')`,
		// 加密交易 2：BTC LONG 亏损 -4.0 USDT（2026-12-12 CST），命中 ai_position_theses -> portfolio_ai
		`INSERT INTO trades (order_id, position_uid, symbol, side, type, price, quantity, leverage, pnl, fee, timestamp, status, time_horizon, risk_profile)
		 VALUES
		 ('o2', 'uid-btc-1', 'BTC_USDT', 'long', 'open', 90000, 0.01, 2, NULL, 0.1, '2026-12-11T18:00:00Z', 'filled', 'short_term', 'short_term'),
		 ('c3', 'uid-btc-1', 'BTC_USDT', 'long', 'close', 89600, 0.01, 2, -4.0, 0.1, '2026-12-12T04:00:00Z', 'filled', 'short_term', 'short_term')`,
		`INSERT INTO ai_position_theses (environment, uid, revision, cycle_id, thesis)
		 VALUES ('live', 'uid-btc-1', 1, 'cyc1', '{}')`,
		// 美股交易 1：NVDA SHORT（2026-12-12 CST），无 meta.realizedPnl，应通过 (entry - close)*qty - fee = (120 - 115)*1 - 0.1 = +4.9 兜底
		`INSERT INTO tokenized_stock_contract_positions (position_id, symbol, entry_price, opened_at, metadata_json)
		 VALUES ('eq-nvda-1', 'NVDAUSDT', 120.0, '2026-12-12T01:00:00Z', '{"executionMode":"testnet","strategy":"orb_30m_regular","quantoMultiplier":1}')`,
		`INSERT INTO tokenized_stock_contract_trades (position_id, order_id, symbol, contract, side, type, price, quantity, leverage, source, metadata_json, timestamp)
		 VALUES
		 ('eq-nvda-1', 'eq-o1', 'NVDAUSDT', 'NVDA_USDT', 'short', 'close', 115.0, 1.0, 2, 'us_equity_quant', '{"fee":0.1}', '2026-12-12T06:00:00Z'),
		 ('eq-unknown', 'eq-unknown', 'MSFTUSDT', 'MSFT_USDT', 'long', 'close', 200.0, 1.0, 2, 'us_equity_quant', '{"realizedPnl":999}', '2026-12-12T07:00:00Z'),
		 ('eq-dry-1', 'eq-d1', 'AAPLUSDT', 'AAPL_USDT', 'long', 'close', 200.0, 1.0, 2, 'us_equity_quant', '{"dry_run":true,"realizedPnl":999}', '2026-12-12T07:00:00Z')`,
		// 资金费率：2026-12-11 CST 收到 +1.5，2026-12-13 CST 支付 -0.5（无平仓单但有资金费率）
		`INSERT INTO quant_funding_payments (environment, bill_id, contract, amount, timestamp, payload)
		 VALUES
		 ('live', 'f1', 'SOL_USDT', 1.5, ${Date.parse("2026-12-11T00:00:00Z")}, '{}'),
		 ('live', 'f2', 'SOL_USDT', -0.5, ${Date.parse("2026-12-13T00:00:00Z")}, '{}')`,
		// 账户历史净值：300 -> 312 -> 297 (-15, -4.81%) -> 310
		`INSERT INTO account_history (timestamp, total_value)
		 VALUES
		 ('2026-12-10T00:00:00Z', 300),
		 ('2026-12-11T02:00:00Z', 312),
		 ('2026-12-12T02:00:00Z', 297),
		 ('2026-12-13T02:00:00Z', 310)`,
		`INSERT INTO account_history (timestamp, total_value, environment)
		 VALUES ('2026-12-09T00:00:00Z', 5000, 'gate:live:0123456789abcdef01234567'),
		        ('2026-12-09T12:00:00Z', 10000, NULL)`,
	]);

	// 3a. 全资产 + 不含资金费率
	const allNoFund = await computeTradingAnalytics(db, {
		assetClass: "all",
		range: "all",
		includeFunding: false,
		nowMs: Date.parse("2026-12-18T12:00:00Z"),
	});
	assert.equal(allNoFund.summary.totalTrades, 3); // dry_run 被排除，SOL两腿合并为1笔
	assert.equal(allNoFund.summary.winTrades, 2);
	assert.equal(allNoFund.summary.lossTrades, 1);
	assert.equal(allNoFund.summary.tradePnl, 12.9); // 12 - 4 + 4.9
	assert.equal(allNoFund.summary.netPnl, 12.9);
	assert.equal(allNoFund.summary.totalFunding, 1.0); // 1.5 - 0.5 仍展示供参考
	assert.equal(allNoFund.dailySeries.length, 2); // 12-11 与 12-12
	assert.equal(allNoFund.dailySeries[0].date, "2026-12-11");
	assert.equal(allNoFund.dailySeries[0].pnl, 12);
	assert.equal(allNoFund.dailySeries[1].date, "2026-12-12");
	assert.equal(allNoFund.dailySeries[1].pnl, 0.9); // -4 + 4.9
	assert.equal(allNoFund.summary.maxDrawdownUsdt, 15);
	assert.equal(allNoFund.summary.maxDrawdownPct, 4.81);
	assert.equal(allNoFund.byStrategy.find((s) => s.key === "midterm_4h_keltner_trail")?.netPnl, 12);
	assert.equal(allNoFund.byStrategy.find((s) => s.key === "portfolio_ai")?.netPnl, -4);
	assert.equal(allNoFund.byStrategy.find((s) => s.key === "us_equity_orb")?.netPnl, 4.9);

	// 3b. 全资产 + 含资金费率
	const allWithFund = await computeTradingAnalytics(db, {
		assetClass: "all",
		range: "all",
		includeFunding: true,
		nowMs: Date.parse("2026-12-18T12:00:00Z"),
	});
	assert.equal(allWithFund.summary.netPnl, 13.9); // 12.9 + 1.0
	assert.equal(allWithFund.dailySeries.length, 3); // 新增 12-13 纯资金费率日
	assert.equal(allWithFund.dailySeries[0].pnl, 13.5); // 12 + 1.5
	assert.equal(allWithFund.dailySeries[2].date, "2026-12-13");
	assert.equal(allWithFund.dailySeries[2].pnl, -0.5);

	// 3c. 仅美股筛选（不混入加密资金费率）
	const eqOnly = await computeTradingAnalytics(db, {
		assetClass: "us_equity",
		range: "all",
		includeFunding: true,
		nowMs: Date.parse("2026-12-18T12:00:00Z"),
	});
	assert.equal(eqOnly.summary.totalTrades, 1);
	assert.equal(eqOnly.summary.netPnl, 4.9);
	assert.equal(eqOnly.summary.totalFunding, 0);
	assert.equal(eqOnly.filters.includeFunding, false);
	assert.equal(eqOnly.bySymbol[0].symbol, "NVDA");

	// 3d. 自定义时间范围筛选（只含 2026-12-12）
	const dayOnly = await computeTradingAnalytics(db, {
		assetClass: "all",
		from: "2026-12-12",
		to: "2026-12-12",
		includeFunding: false,
		nowMs: Date.parse("2026-12-18T12:00:00Z"),
	});
	assert.equal(dayOnly.summary.totalTrades, 2);
	assert.equal(dayOnly.summary.netPnl, 0.9);

	console.log("tradingAnalytics.test.ts: ALL PASSED");
}

runTests().catch((err) => {
	console.error(err);
	process.exit(1);
});
