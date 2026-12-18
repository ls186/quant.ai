import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import {
	computeTripleBarrierSample,
	summarizeTripleBarrier,
} from "../../src/backtesting/tripleBarrierDiagnostics";
import { bootstrapSchema } from "../../src/database/bootstrapSchema";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { capturePortfolio } from "../../src/portfolio/capture";
import { baseline, portfolioPrompt } from "../../src/portfolio/planner";
import { defaults } from "../../src/portfolio/policy";
import { evaluatePortfolio } from "../../src/portfolio/runtime";
import { saveConfiguration } from "../../src/portfolio/store";
import { computeTradeflowFeatures } from "../../src/quant/tradeflowFeatures";
import { computeDynamicVolumeProfile } from "../../src/quant/volumeProfile";

// ---------------------------------------------------------------------------
// 1. Tradeflow & CVD divergence tests
// ---------------------------------------------------------------------------
{
	const t0 = 1_700_000_000;
	const missingTbv = Array.from({ length: 24 }, (_, i) => ({
		t: t0 + i * 3600,
		o: 100,
		h: 101,
		l: 99,
		c: 100,
		v: 100,
	}));
	const noFlow = computeTradeflowFeatures(missingTbv, 3600);
	assert.equal(noFlow.available, false);
	assert.equal(noFlow.reason, "missing_taker_buy_volume");

	// Bullish divergence: price makes lower close on bar 24 while CVD stays above prior low.
	const bullishBars = Array.from({ length: 25 }, (_, i) => {
		const isFirstLow = i === 10;
		const isLatestLow = i === 24;
		const close = isLatestLow
			? 90
			: isFirstLow
				? 92
				: 100 - Math.abs(i - 10) * 0.2;
		const buy = i <= 10 ? 20 : 80; // heavy selling into bar 10, net buying afterwards
		return {
			t: t0 + i * 3600,
			o: close + 0.5,
			h: close + 1.5,
			l: close - 1.5,
			c: close,
			v: 100,
			tbv: buy,
		};
	});
	const bullish = computeTradeflowFeatures(bullishBars, 3600);
	assert.equal(bullish.available, true);
	assert.equal(bullish.contiguousBars, 25);
	assert.equal(bullish.divergence, "bullish");
	assert(
		bullish.windows["1h"] && bullish.windows["4h"] && bullish.windows["24h"],
	);

	// Gap resets contiguous segment to post-gap bars only.
	const withGap = [
		...bullishBars.slice(0, 10),
		...bullishBars.slice(12), // 2-hour gap
	];
	const gapped = computeTradeflowFeatures(withGap, 3600);
	assert.equal(gapped.available, true);
	assert.equal(gapped.contiguousBars, 13);

	// Invalid takerBuy > volume fails cleanly on latest bar.
	const invalid = computeTradeflowFeatures(
		[{ t: t0, o: 100, h: 101, l: 99, c: 100, v: 10, tbv: 15 }],
		3600,
	);
	assert.equal(invalid.available, false);
}

// ---------------------------------------------------------------------------
// 2. Anti-lookahead Dynamic Volume Profile tests
// ---------------------------------------------------------------------------
{
	const t0 = 1_700_000_000;
	// 24 prior bars around 100, 24 current bars centered around 102, last 2 bars test frozen VA.
	const buildSeries = (
		penultimateClose: number,
		lastClose: number,
		spikeVol = 100,
	) => {
		const bars = Array.from({ length: 48 }, (_, i) => {
			const base = i < 24 ? 100 : 102;
			return {
				t: t0 + i * 3600,
				h: base + 1,
				l: base - 1,
				c: base,
				v: 100,
			};
		});
		bars[46] = {
			t: t0 + 46 * 3600,
			h: Math.max(penultimateClose, 102) + 0.5,
			l: Math.min(penultimateClose, 102) - 0.5,
			c: penultimateClose,
			v: spikeVol,
		};
		bars[47] = {
			t: t0 + 47 * 3600,
			h: Math.max(lastClose, 102) + 0.5,
			l: Math.min(lastClose, 102) - 0.5,
			c: lastClose,
			v: spikeVol,
		};
		return bars;
	};

	const acceptUp = computeDynamicVolumeProfile(buildSeries(106, 107, 100), {
		intervalSec: 3600,
		atr: 2,
	});
	const hugeSpike = computeDynamicVolumeProfile(
		buildSeries(106, 120, 500_000),
		{
			intervalSec: 3600,
			atr: 2,
		},
	);
	assert(acceptUp && hugeSpike);
	// Frozen reference VA must be strictly invariant to the last 2 bars' extremes & volume.
	assert.equal(acceptUp.frozenVal, hugeSpike.frozenVal);
	assert.equal(acceptUp.frozenVah, hugeSpike.frozenVah);
	assert.equal(acceptUp.event, "accept_above");
	assert.equal(acceptUp.pocMigration, "up");
	assert.equal(acceptUp.valueAreaShift, "up");
	assert.equal(acceptUp.location, "above_vah");
	assert(typeof acceptUp.distancePocAtr === "number");

	const rejectUp = computeDynamicVolumeProfile(buildSeries(106, 102, 100), {
		intervalSec: 3600,
		atr: 2,
	});
	assert.equal(rejectUp?.event, "reject_above");

	const acceptDown = computeDynamicVolumeProfile(buildSeries(96, 95, 100), {
		intervalSec: 3600,
		atr: 2,
	});
	assert.equal(acceptDown?.event, "accept_below");

	const rejectDown = computeDynamicVolumeProfile(buildSeries(96, 102, 100), {
		intervalSec: 3600,
		atr: 2,
	});
	assert.equal(rejectDown?.event, "reject_below");
}

// ---------------------------------------------------------------------------
// 3. Portfolio snapshot microstructure + single controlled repair retry tests
// ---------------------------------------------------------------------------
{
	const db = createClient({
		url: `file:${join(
			mkdtempSync(join(tmpdir(), "portfolio-micro-")),
			"test.db",
		).replaceAll("\\", "/")}`,
	});
	const now = Date.UTC(2026, 3, 20, 12);
	try {
		await db.executeMultiple(CREATE_TABLES_SQL);
		await bootstrapSchema(db);
		const config = await saveConfiguration(db, { ...defaults, mode: "shadow" });
		const makeClient = (includeTbv: boolean) => ({
			getPositions: async () => [],
			getPendingOrderRisk: async () => [],
			getFuturesAccount: async () => ({ total: 500, available: 450 }),
			getFuturesCandles: async (symbol: string) =>
				Array.from({ length: 80 }, (_, i) => {
					const c = 100 + (i - 79) * (symbol.startsWith("SOL") ? 0.06 : 0.01);
					return {
						t: now - (80 - i) * 3600000,
						o: c,
						h: c + 1,
						l: c - 1,
						c,
						v: 100,
						...(includeTbv ? { tbv: 62 } : {}),
					};
				}),
			getOrderBook: async () => ({
				bids: [{ p: 99.99, s: 10 }],
				asks: [{ p: 100, s: 10 }],
			}),
			getContractInfo: async () => ({
				priceTick: 0.01,
				lotSize: 0.001,
				orderSizeMin: 0.001,
				orderSizeMax: 100,
				quantoMultiplier: 1,
				minNotional: 5,
			}),
			getOpenInterest: async () => ({ openInterest: 50 }),
			getFundingRate: async () => ({ r: 0 }),
		});

		const captureWith = (cycle: string, includeTbv: boolean) =>
			capturePortfolio({
				db,
				client: makeClient(includeTbv) as unknown as Parameters<
					typeof capturePortfolio
				>[0]["client"],
				...config,
				cycle,
				allowed: ["ETH", "SOL", "BTC"],
				now: () => now,
				eventRisk: async () => ({ blocked: false, reasons: [] }),
				risk: () =>
					({
						status: "verified",
						basis: "exchange_equity",
						currentEquity: 500,
						remainingLossCapacity: null,
						blockNew: false,
						warn: false,
						observedAt: new Date(now).toISOString(),
					}) as unknown as ReturnType<
						NonNullable<Parameters<typeof capturePortfolio>[0]["risk"]>
					>,
			});

		const snapWithFlow = await captureWith("micro-1", true);
		const solFact = snapWithFlow.universe.find((u) => u.symbol === "SOL");
		assert(solFact?.microstructure?.vp);
		assert(solFact?.microstructure?.flow);
		assert(portfolioPrompt(snapWithFlow).includes("microstructure"));

		const snapWithoutFlow = await captureWith("micro-2", false);
		const solNoFlow = snapWithoutFlow.universe.find((u) => u.symbol === "SOL");
		assert(solNoFlow?.microstructure?.vp);
		assert.equal(solNoFlow?.microstructure?.flow, undefined);

		// Repair retry succeeds when first output violates selection_conflict and TTL is sufficient.
		const validPlan = baseline(snapWithFlow);
		const doubleSelect = structuredClone(validPlan);
		for (const c of doubleSelect.choices) {
			c.action = "select";
			c.reasonCode = "relative_strength";
		}
		let repairCalls = 0;
		const repaired = await evaluatePortfolio(db, snapWithFlow, {
			now: () => now,
			assertCurrent: async () => {},
			complete: async (prompt) => {
				repairCalls++;
				if (repairCalls === 1) {
					return {
						text: JSON.stringify(doubleSelect),
						model: "fixture",
						usage: {},
					};
				}
				assert(prompt.includes("selection_conflict"));
				return { text: JSON.stringify(validPlan), model: "fixture", usage: {} };
			},
		});
		assert.equal(repairCalls, 2);
		assert.equal(repaired.reasonCode, "portfolio_shadow");

		// When remaining TTL < 15s, no repair retry should be attempted.
		const lowTtlSnap = await captureWith("micro-low-ttl", true);
		const lowTtlBad = structuredClone(baseline(lowTtlSnap));
		for (const c of lowTtlBad.choices) {
			c.action = "select";
			c.reasonCode = "relative_strength";
		}
		let lowTtlCalls = 0;
		const lowTtlRes = await evaluatePortfolio(db, lowTtlSnap, {
			now: () => lowTtlSnap.expiresAt - 5_000,
			assertCurrent: async () => {},
			complete: async () => {
				lowTtlCalls++;
				return { text: JSON.stringify(lowTtlBad), model: "fixture", usage: {} };
			},
		});
		assert.equal(lowTtlCalls, 1);
		assert.equal(lowTtlRes.reasonCode, "portfolio_selection_conflict");
	} finally {
		db.close();
	}
}

// ---------------------------------------------------------------------------
// 4. Triple-Barrier MFE/MAE diagnostics tests
// ---------------------------------------------------------------------------
{
	// Long trade: entry=100, sl=98 (risk=2), tp=103 (1.5R)
	const tpWin = computeTripleBarrierSample({
		direction: "long",
		entryPrice: 100,
		stopPrice: 98,
		tpPrice: 103,
		futureCandles: [
			{ high: 101, low: 99, close: 100.5 },
			{ high: 104, low: 100, close: 103.5 },
			{ high: 106, low: 102, close: 105 },
		],
		realizedMarginReturnPct: 10, // 5x leverage => riskMarginPct = 10%, realizedR = 1.0R
		leverage: 5,
	});
	assert(tpWin);
	assert.equal(tpWin.tbLabel, "tp");
	assert.equal(tpWin.tbBar, 2);
	assert.equal(tpWin.mfeR, 3);
	assert.equal(tpWin.maeR, -0.5);
	assert.equal(tpWin.mfeBar, 3);
	assert.equal(tpWin.holdToTimeR, 2.5);
	assert.equal(tpWin.realizedR, 1);
	assert.equal(tpWin.exitEfficiency, Number((1 / 3).toFixed(4)));

	// Same-bar TP & SL must resolve conservatively to SL.
	const sameBar = computeTripleBarrierSample({
		direction: "short",
		entryPrice: 100,
		stopPrice: 102,
		tpPrice: 97,
		futureCandles: [{ high: 102.5, low: 96.5, close: 98 }],
		realizedMarginReturnPct: -10,
		leverage: 5,
	});
	assert(sameBar);
	assert.equal(sameBar.tbLabel, "sl");
	assert.equal(sameBar.tbBar, 1);

	const summary = summarizeTripleBarrier([tpWin, sameBar]);
	assert(summary);
	assert.equal(summary.count, 2);
	assert.equal(summary.tpRate, 0.5);
	assert.equal(summary.slRate, 0.5);
	assert.equal(summary.prematureExitCount, 2); // both reached >=1R MFE while realizing < 0.5*MFE
}

console.log("PASS microstructureAndDiagnostics.test.ts");
