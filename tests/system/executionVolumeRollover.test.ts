import assert from "node:assert/strict";
import {
	calculateIndicators,
	computeEffectiveCandleVolume,
} from "../../src/tools/trading/marketData";
import {
	classifyExecutionMarketGate,
	resolveIndicatorVolumeRatio,
} from "../../src/tools/trading/tradeExecution";

const BAR_15M = 900_000;
const BASE_OPEN = Date.UTC(2026, 11, 25, 10, 0, 0);

function makeCandles(
	volumes: number[],
	opts?: {
		unit?: "ms" | "sec" | "array";
		startOpenMs?: number;
		durationMs?: number;
		lastConfirm?: string | boolean;
	},
) {
	const unit = opts?.unit ?? "ms";
	const start = opts?.startOpenMs ?? BASE_OPEN;
	const dur = opts?.durationMs ?? BAR_15M;
	return volumes.map((v, idx) => {
		const openMs = start + idx * dur;
		const closePrice = 100 + idx * 0.2;
		const isLast = idx === volumes.length - 1;
		if (unit === "array") {
			return [
				String(openMs),
				String(v),
				String(closePrice),
				String(closePrice + 0.5),
				String(closePrice - 0.5),
				String(closePrice - 0.1),
			];
		}
		const t = unit === "sec" ? Math.floor(openMs / 1000) : openMs;
		return {
			t,
			o: String(closePrice - 0.1),
			h: String(closePrice + 0.5),
			l: String(closePrice - 0.5),
			c: String(closePrice),
			v: String(v),
			...(isLast && opts?.lastConfirm !== undefined
				? { confirm: opts.lastConfirm }
				: {}),
		};
	});
}

async function run() {
	// 1. Live 19:15:51 scenario: 51s into a new 15m bar, raw volume is 0.001x avg,
	//    while previous completed 15m bar had healthy 1.0x volume.
	{
		const vols = [...Array(20).fill(100), 0.1];
		const candles = makeCandles(vols, { unit: "ms" });
		const lastOpen = BASE_OPEN + 20 * BAR_15M;
		const nowMs = lastOpen + 51_000; // 51s into 900s bar

		const ind = calculateIndicators(candles, { durationMs: BAR_15M, nowMs });
		assert.equal(ind.volumeBarUnclosed, true);
		assert.ok(
			Math.abs((ind.volumeBarProgress ?? 0) - 51_000 / 900_000) < 1e-6,
			`unexpected barProgress=${ind.volumeBarProgress}`,
		);
		// avgVolume computed only from completed 20 bars (= 100), not dragged down by 0.1
		assert.equal(ind.avgVolume, 100);
		assert.equal(ind.rawVolume, 0.1);
		assert.equal(ind.volume, 0.1);
		const expectedEff = 100 * (1 - 51_000 / 900_000) + 0.1;
		assert.ok(
			Math.abs((ind.effectiveVolume ?? 0) - expectedEff) < 1e-6,
			`expected effectiveVolume=${expectedEff}, got ${ind.effectiveVolume}`,
		);
		const ratio = resolveIndicatorVolumeRatio(
			ind as unknown as Record<string, unknown>,
		);
		assert.ok(ratio > 0.94 && ratio < 0.95, `unexpected ratio=${ratio}`);

		// Execution market gate MUST pass (instead of falsely blocking on raw 0.001 < 0.2)
		const gate = classifyExecutionMarketGate({
			regime: "trend",
			adx14: 28,
			volumeRatio: ratio,
			rsi7: 55,
			side: "long",
			hardChopAdx: 18,
			minVolumeRatio: 0.2,
			shortRsiFloor: 35,
			longRsiCeiling: 65,
		});
		assert.equal(gate.action, "pass");
	}

	// 2. Truly dead liquidity across both previous completed bar & current bar MUST still block/wait
	{
		const vols = [...Array(19).fill(100), 5, 1];
		const candles = makeCandles(vols, { unit: "ms" });
		const lastOpen = BASE_OPEN + 20 * BAR_15M;
		const nowMs = lastOpen + 51_000;

		const ind = calculateIndicators(candles, { durationMs: BAR_15M, nowMs });
		const ratio = resolveIndicatorVolumeRatio(
			ind as unknown as Record<string, unknown>,
		);
		assert.ok(ratio < 0.07, `dead liquidity must remain low, got ${ratio}`);
		const gateTrend = classifyExecutionMarketGate({
			regime: "trend",
			adx14: 28,
			volumeRatio: ratio,
			rsi7: 55,
			side: "long",
			hardChopAdx: 18,
			minVolumeRatio: 0.2,
			shortRsiFloor: 35,
			longRsiCeiling: 65,
		});
		assert.equal(gateTrend.action, "wait");
		assert.equal(gateTrend.reasonCode, "execution_market_timing");

		const gateChop = classifyExecutionMarketGate({
			regime: "chop",
			adx14: 15,
			volumeRatio: ratio,
			rsi7: 55,
			side: "long",
			hardChopAdx: 18,
			minVolumeRatio: 0.2,
			shortRsiFloor: 35,
			longRsiCeiling: 65,
		});
		assert.equal(gateChop.action, "block");
		assert.equal(gateChop.reasonCode, "execution_market_gate");
	}

	// 3. Mid-bar breakout surge smoothly reflects combined rolling volume without small-p explosion
	{
		const vols = [...Array(19).fill(100), 80, 90];
		const candles = makeCandles(vols, { unit: "ms" });
		const lastOpen = BASE_OPEN + 20 * BAR_15M;
		const nowMs = lastOpen + BAR_15M / 2; // 50% progress

		const m = computeEffectiveCandleVolume(candles, vols, {
			durationMs: BAR_15M,
			nowMs,
		});
		assert.equal(m.isUnclosed, true);
		assert.equal(m.barProgress, 0.5);
		assert.equal(m.effectiveVolume, 80 * 0.5 + 90); // 130
		assert.ok(m.volumeRatio > 1.3, `expected surge ratio > 1.3, got ${m.volumeRatio}`);
	}

	// 4. Closed candle (e.g., scanner closedRegimeCandles) preserves exact closed-bar semantics
	{
		const vols = [...Array(20).fill(100), 10];
		const candles = makeCandles(vols, { unit: "ms" });
		const lastOpen = BASE_OPEN + 20 * BAR_15M;
		const nowMs = lastOpen + BAR_15M + 1000; // already closed

		const ind = calculateIndicators(candles, { durationMs: BAR_15M, nowMs });
		assert.equal(ind.volumeBarUnclosed, false);
		assert.equal(ind.volumeBarProgress, 1);
		assert.equal(ind.effectiveVolume, 10);
		assert.equal(ind.rawVolume, 10);
		const ratio = resolveIndicatorVolumeRatio(
			ind as unknown as Record<string, unknown>,
		);
		assert.ok(ratio < 0.12, `closed low-vol candle must stay low, got ${ratio}`);
	}

	// 5. Cross-exchange parity: Gate.io seconds timestamps, OKX confirm="0", and legacy array format
	{
		const vols = [...Array(20).fill(100), 2];
		const lastOpen = BASE_OPEN + 20 * BAR_15M;
		const nowMs = lastOpen + 90_000; // 10% into bar

		const gateSec = calculateIndicators(
			makeCandles(vols, { unit: "sec" }),
			{ durationMs: BAR_15M, nowMs },
		);
		const okxConfirm = calculateIndicators(
			makeCandles(vols, { unit: "ms", lastConfirm: "0" }),
			{ durationMs: BAR_15M, nowMs: lastOpen + BAR_15M + 5000 },
		);
		const arrFmt = calculateIndicators(
			makeCandles(vols, { unit: "array" }),
			{ durationMs: BAR_15M, nowMs },
		);

		assert.equal(gateSec.volumeBarUnclosed, true);
		assert.ok(Math.abs((gateSec.volumeRatio ?? 0) - 0.92) < 1e-6);
		assert.equal(okxConfirm.volumeBarUnclosed, true);
		assert.equal(arrFmt.volumeBarUnclosed, true);
		assert.ok(Math.abs((arrFmt.volumeRatio ?? 0) - 0.92) < 1e-6);
	}

	// 6. resolveIndicatorVolumeRatio fail-closed & legacy fallback
	{
		assert.equal(resolveIndicatorVolumeRatio(undefined), 0);
		assert.equal(resolveIndicatorVolumeRatio({ volume: 50, avgVolume: 0 }), 0);
		assert.equal(resolveIndicatorVolumeRatio({ volume: 50, avgVolume: 100 }), 0.5);
		assert.equal(
			resolveIndicatorVolumeRatio({ volume: 0.1, effectiveVolume: 95, avgVolume: 100 }),
			0.95,
		);
	}

	console.log(
		"PASS executionVolumeRollover: rolling 1-bar equivalent volume ratio across unclosed/closed & 3-venue formats",
	);
}

run().catch((error) => {
	console.error(error);
	process.exit(1);
});
