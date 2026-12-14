// Run with node --import tsx scripts/scanner-lab.test.ts after building the isolated worker.
import { createClient } from "@libsql/client";
import { scannerLabDefaults } from "../src/config/advancedSettings";
import { initializeAdvancedSettings, readAdvancedSettings, saveAdvancedSettings, reloadAdvancedSettings } from "../src/services/advancedSettingsService";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { marketAt, historyWindow, type Bar } from "../src/backtesting/scannerLab/history";
import { compare, evaluateArm, label } from "../src/backtesting/scannerLab/compare";

const from = Date.UTC(2026, 5, 1);
const bars: Bar[] = Array.from({ length: 1840 }, (_, i) => {
	const price = i < 1440 ? 100 : 105;
	return {
		t: from + (i - 1440) * 60000,
		o: price,
		h: price + 1,
		l: price - 1,
		c: price,
		v: i === 1440 ? 350 : 2,
		q: price * (i === 1440 ? 350 : 2),
	};
});
const history = { BTC: bars };
const observation = marketAt("BTC", bars, 1441);
assert.equal(observation.volume1m, 36750);
assert.equal(observation.volumeAvg1m, 200);
const changed = structuredClone(bars);
for (const b of changed.slice(1441)) b.c = b.o = b.h = b.l = 400;
assert.deepEqual(marketAt("BTC", changed, 1441), observation);
assert.deepEqual(historyWindow(changed, from + 60000, "15m", 60), historyWindow(bars, from + 60000, "15m", 60));
assert.equal(label(history, { symbol: "BTC", at: from, side: "long" }, 15, 14)?.net, -14);
assert.equal(label(history, { symbol: "BTC", at: bars.at(-1)!.t, side: "short" }, 60, 0), undefined);
const funding = { BTC: [{ at: from + 60000, rate: 0.001, mark: 105 }] };
assert.equal(label(history, { symbol: "BTC", at: from, side: "long" }, 15, 14, funding)?.net, -24);
assert.equal(label(history, { symbol: "BTC", at: from, side: "short" }, 15, 14, funding)?.net, -4);
const config = {
	runtime: {},
	filters: ["momentum_surge", "volume_ratio", "breakout", "spread_quality", "open_interest_anomaly"].map(
		(id) => ({ id, enabled: true, weight: 1 }),
	),
	bridge: { lowLiquidityMinGrade: "S", bridgeMinGrade: "B", llmTriggerMinGrade: "A" },
	aggregator: { minGrade: "B" },
	dedup: { cooldownMs: 300000 },
};
const data = { from, end: from + 60 * 60000, history, config };
const a = await evaluateArm(data),
	b = await evaluateArm(data);
assert.deepEqual(a, b);
assert.equal(a.counts.raw, 60);
assert(a.counts.primary > 0);
assert(a.excluded.includes("spread_quality") && a.excluded.includes("open_interest_anomaly"));
const off = await evaluateArm({ ...data, config: { ...config, filters: [] } });
assert.equal(off.counts.primary, 0);
assert(compare(a, off, history, 14, from).changes.stage > 0);
const captured = await evaluateArm({
	...data,
	frames: [{ at: from + 60000, market: [observation], reads: [], books: [], gates: [] }],
});
assert.equal(captured.checked, 1);
assert.equal(captured.diverged, 1);
assert(captured.missing.book > 0 && captured.missing.oi > 0);
const event = { symbol: "BTC", at: from, stage: "selected", side: "long", matched: [] };
const delta = compare({ rows: [event] }, { rows: [{ ...event, side: "short" }] }, history, 14, from);
assert.equal(delta.changes.reversed, 1);
assert.equal(delta.metrics.variant[2].n, 1);
const bundle = readFileSync("dist/scanner-replay.mjs", "utf8");
assert(!/\bfetch\s*\(|@libsql|node:fs|node:http|from "openai"|node:child_process/.test(bundle));
console.log(
	"PASS scanner replay isolation, frozen time, same settings, missing data, filtering, cost and reversal checks",
);

async function testReplaySettings() {
	const db = createClient({ url: "file::memory:?cache=shared" });
	try {
		await initializeAdvancedSettings(db);
		const { revision, settings } = await readAdvancedSettings(db);
		assert.equal(settings.filter(s => s.group === "scannerLab").length, 7);
		assert(!settings.some(s => /^BACKTEST_(PROPOSAL_)?LLM_(MAX_TOKENS|TIMEOUT_MS|TEMPERATURE)$/.test(s.key)));
		const save = (updates: Record<string,string>) => saveAdvancedSettings(db, { revision, updates });
		await assert.rejects(save({ SCANNER_LAB_SYMBOLS: "BTC,BTCUSDT" }));
		await assert.rejects(save({ SCANNER_LAB_SYMBOLS: "BTC,ETH", SCANNER_LAB_HOURS: "49" }));
		await assert.rejects(save({ SCANNER_LAB_HORIZON: "120" }));
		await assert.rejects(save({ SCANNER_LAB_FEE_BPS: "-1" }));
		const before = scannerLabDefaults();
		const saved = await save({ SCANNER_LAB_SYMBOLS: "btc, SOLUSDT", SCANNER_LAB_HOURS: "48",
			SCANNER_LAB_SOURCE: "capture", SCANNER_LAB_FEE_BPS: "0", SCANNER_LAB_SLIPPAGE_BPS: "1.5",
			SCANNER_LAB_HORIZON: "240", SCANNER_LAB_CAPTURE: "false" });
		assert.deepEqual(scannerLabDefaults(), before);
		await reloadAdvancedSettings(db, saved.revision, "scannerLab");
		assert.deepEqual(scannerLabDefaults(), { symbols:"BTC,SOL", hours:48, fee:0, slippage:1.5, source:"capture", horizon:240 });
		assert.equal(process.env.SCANNER_LAB_CAPTURE, "false");
		console.log("PASS scanner defaults validation, persistence and group reload");
	} finally {
		db.close();
	}
}
testReplaySettings().catch(error => { console.error(error); process.exitCode = 1; });
