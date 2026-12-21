import assert from "node:assert/strict";
import {
	type OhlcvBar,
	type PostTp1StopMode,
	runMidTerm4hSimulation,
	validateQuantLabConfig,
} from "../../src/backtesting/quantLabBacktester";

/**
 * Deterministic synthetic 4H uptrend fixture:
 * 1) 70-day steady bull trend on BTC + ETH so EMA20 > EMA50 > EMA100 > EMA200 with high ADX & ER.
 * 2) Clean pullback to 4H EMA20 fills the passive GTX long limit order.
 * 3) Price rallies past +2.0R (triggers 50% TP1), then pulls back to entry price
 *    (would stop out "breakeven" mode) before resuming cleanly to +4.0R TP2.
 */
function buildSyntheticBars(): {
	barsBySymbol: Map<string, OhlcvBar[]>;
	windowStartMs: number;
	windowEndMs: number;
} {
	const HOUR_MS = 3600_000;
	const startMs = Date.UTC(2026, 0, 1, 0);
	const warmupHours = 62 * 24;
	const testHours = 12 * 24;
	const totalHours = warmupHours + testHours;

	const btc: OhlcvBar[] = [];
	const eth: OhlcvBar[] = [];

	for (let i = 0; i < totalHours; i++) {
		const t = startMs + i * HOUR_MS;
		// BTC steady uptrend for macro alignment
		const btcP = 50000 + i * 25;
		btc.push({
			t,
			o: btcP - 20,
			h: btcP + 60,
			l: btcP - 60,
			c: btcP,
			v: 1000,
		});

		// ETH steady uptrend during warmup (~2200 at windowStart, EMA20 ~2170, 1R >= 2% ≈ 44),
		// then scripted pullback to touch EMA20 -> rally +2.3R (triggers TP1) -> retest entry (-0.15R) -> rally +4.5R (TP2)
		const base = 1000 + warmupHours * 0.8; // 2190.4
		let o = 1000 + i * 0.8;
		let h = o + 3;
		let l = o - 3;
		let c = o + 0.6;

		const rel = i - warmupHours;
		if (rel >= 0 && rel < 4) {
			// Window start bar closes ~1.5% above EMA20 (~2160) -> qualifies & places GTX buy at EMA20 (~2160)
			o = base;
			h = base + 4;
			l = base - 2;
			c = base + 2;
		} else if (rel >= 4 && rel < 8) {
			// Pullback dips cleanly to EMA20 (~2160) to fill the GTX buy limit, staying well above SL (~2116)
			o = base;
			h = base + 2;
			l = base - 40;
			c = base - 20;
		} else if (rel >= 8 && rel < 20) {
			// Rally to ~2270 (+2.5R from ~2160, triggers 50% TP1 at +2.0R ≈ 2248, stays below +4.0R ≈ 2336)
			const step = rel - 7;
			o = base - 20 + step * 8;
			h = o + 10;
			l = o - 2;
			c = o + 8;
		} else if (rel >= 20 && rel < 28) {
			// Retest dips slightly below entry (~2152, about -0.2R): triggers breakeven stop (~2163),
			// while staying safely above half_risk (-0.5R ≈ 2138) and initial stop (-1.0R ≈ 2116).
			o = base - 10;
			h = base;
			l = base - 38;
			c = base - 24;
		} else if (rel >= 28 && rel < 72) {
			// Strong trend continuation past +4.0R TP2 (~2336 -> ~2420)
			const step = rel - 27;
			o = base - 20 + step * 7;
			h = o + 12;
			l = o - 2;
			c = o + 7;
		} else if (rel >= 72) {
			const top = base + 290;
			o = top + (rel - 72) * 0.5;
			h = o + 3;
			l = o - 3;
			c = o + 0.3;
		}

		eth.push({ t, o, h, l, c, v: 500 });
	}

	return {
		barsBySymbol: new Map([
			["BTC", btc],
			["ETH", eth],
		]),
		windowStartMs: startMs + warmupHours * HOUR_MS,
		windowEndMs: startMs + (totalHours - 1) * HOUR_MS,
	};
}

const { barsBySymbol, windowStartMs, windowEndMs } = buildSyntheticBars();

function runMode(mode: PostTp1StopMode, select?: (at:number)=>ReadonlySet<string>) {
	const cfg = validateQuantLabConfig({
		strategy: "midterm_4h_ema20_gtx",
		symbols: ["ETH"],
		days: 60,
		folds: 2,
		initialEquity: 1000,
		riskPercent: 1.0,
		maxConcurrent: 1,
		minAdx: 15,
		minEr: 0.1,
		slAtrMult: 2.5,
		tpRMultiple: 4.0,
		postTp1StopMode: mode,
	});
	return runMidTerm4hSimulation(cfg, barsBySymbol, windowStartMs, windowEndMs, {
		cachedSymbols: 2,
		fetchedSymbols: 0,
		startedAt: Date.now(),
	},new Map(),select);
}

import {compareTrendUniverses} from "../../src/backtesting/trendUniverseReplay";
const history=new Map<number,{observedAt:number;allowed:string[]}>();
for(let t=windowStartMs;t<=windowEndMs;t+=14400000)history.set(t,{observedAt:t-1,allowed:["ETH"]});
const comparison=compareTrendUniverses(validateQuantLabConfig({strategy:"midterm_4h_ema20_gtx",symbols:["ETH"],days:60,folds:2,minAdx:15,minEr:.1}),barsBySymbol,windowStartMs,windowEndMs,history,["ETH"]);
assert.equal(comparison.missing,0);
assert.equal(comparison.approximated,history.size);
assert.equal(comparison.views.get(windowStartMs)?.has("ETH"),true);
assert.equal(comparison.fixed.summary.trades,comparison.dynamic.summary.trades);
const beRes = runMode("breakeven");
const replay = runMode("breakeven",()=>new Set(["ETH"]));
assert.deepEqual(replay.trades,beRes.trades);
assert.equal(runMode("breakeven",()=>new Set()).summary.trades,0);
const halfRes = runMode("half_risk");
const keepRes = runMode("keep_initial");

// Sanity: trades occurred and tripleBarrier diagnostics populated.
assert(beRes.summary.trades >= 1, "expected at least 1 simulated 4H trade");
assert(
	beRes.summary.tripleBarrier,
	"expected tripleBarrier summary on 4H result",
);
assert(halfRes.summary.tripleBarrier);
assert(keepRes.summary.tripleBarrier);

// Under the retest-then-resume path, breakeven gets stopped out on the remaining 50%
// whereas half_risk and keep_initial survive the retest and capture +4.0R TP2.
assert(
	keepRes.summary.netPnlUsdt > beRes.summary.netPnlUsdt,
	`expected keep_initial (${keepRes.summary.netPnlUsdt}) > breakeven (${beRes.summary.netPnlUsdt})`,
);
assert(
	halfRes.summary.netPnlUsdt > beRes.summary.netPnlUsdt,
	`expected half_risk (${halfRes.summary.netPnlUsdt}) > breakeven (${beRes.summary.netPnlUsdt})`,
);

console.log(
	`PASS midTerm4hPostTp1Study: breakeven=${beRes.summary.netPnlUsdt}, half_risk=${halfRes.summary.netPnlUsdt}, keep_initial=${keepRes.summary.netPnlUsdt}`,
);
