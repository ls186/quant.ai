import assert from "node:assert/strict";
import "./helpers/offlineTrading.mjs";
import { quantDb } from "../../src/quant/storage";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { matchEquityMaker, runUsEquityBacktest } from "../../src/services/usEquityBacktestService";

const minute = 60_000;
for (const side of ["long", "short"] as const) {
	const order = { side, limitPrice: 100, createdAt: 0, expiresAt: 30 * minute };
	const open = side === "long" ? 102 : 98;
	const untouched = { o: open, l: open, h: open };
	const touched = { o: open, l: 98, h: 102 };
	const bar = { ...touched, t: 0 };
	const match = (quarters: Map<number, typeof touched>) => matchEquityMaker(order, bar, 60 * minute, quarters);
	assert.equal(match(new Map()), "unknown");
	assert.equal(match(new Map([[0, untouched], [15 * minute, untouched], [30 * minute, touched]])), "expired");
	assert.equal(match(new Map([[0, untouched], [15 * minute, touched]])), "filled");
	assert.equal(matchEquityMaker(order, { ...bar, o: 100 }, 60 * minute, new Map()), "crossed");
	assert.equal(matchEquityMaker(order, { ...bar, t: order.expiresAt }, 15 * minute, new Map()), "expired");
	assert.equal(matchEquityMaker(order, bar, 30 * minute, new Map()), "filled");
}

// A controlled residual outlier at bar 240 produces a short. The following
// opening print differs from the signal close, so a same-bar fill cannot pass.
await quantDb.executeMultiple(CREATE_TABLES_SQL);
const hour = 60 * minute;
const start = Date.parse("2026-10-05T00:00:00Z");
const series = (btc: boolean) => Array.from({length: 320}, (_, i) => {
	const common = 0.0005 * i + 0.01 * Math.sin(i / 10);
	const residual = i === 240 ? 0.021 : 0.01 * Math.sin(i);
	const c = (btc ? 60000 : 100) * Math.exp(common + (btc ? 0 : residual));
	const o = !btc && i === 241 ? 113.3 : c;
	return { t: start + i * hour, o, c, h: Math.max(o,c) + 0.1, l: Math.min(o,c) - 0.1, v: 1000 };
});
const stock = series(false);
const btc = series(true);
const result = await runUsEquityBacktest({
	symbols: ["COINUSDT"], days: 14, budgetUsdt: 500, executionStyle: "market",
	enabledStrategies: ["crypto_proxy_zscore"], weekendGuardMode: "allow", disableCache: true,
	client: { getFuturesCandles: async (symbol, interval) =>
		interval !== "1h" ? [] : symbol === "BTC_USDT" ? btc : stock },
});
const first = result.trades[0];
assert.ok(first, "synthetic residual breakout must produce a trade");
assert.equal(first.side, "short");
assert.equal(Date.parse(first.entryTime), stock[241].t);
assert.equal(first.entryPrice, stock[241].o);
assert.ok(Date.parse(first.exitTime) > Date.parse(first.entryTime));
