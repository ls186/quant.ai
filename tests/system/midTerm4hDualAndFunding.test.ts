import test from "node:test";
import { setRuntimeConfigOverrides } from "../../src/utils/runtimeConfig";
import assert from "node:assert/strict";
import {
  computeFundingCrowdingStats,
  evaluateFundingCrowding,
} from "../../src/services/fundingCrowdingFilter";
import {
  evaluate4hKeltnerBreakoutSetup,
  evaluate4hKeltnerTrailPlan,
  MIDTERM_4H_EMA20_STRATEGY,
  MIDTERM_4H_KELTNER_STRATEGY,
} from "../../src/services/midTermTrendEngine";
import {
  isMidTerm4hKeltnerPosition,
  isMidTerm4hTrendPosition,
  resolvePositionMonitorOwnership,
} from "../../src/quant/executionContext";
import {
  runQuantLabBacktest,
  validateQuantLabConfig,
  type OhlcvBar,
} from "../../src/backtesting/quantLabBacktester";

setRuntimeConfigOverrides({ ACCOUNT_GLOBAL_MAX_COMBINED_MARGIN_PCT: "0.90" });
const HOUR_MS = 3_600_000;
const FOUR_H_MS = 4 * HOUR_MS;
const DAY_MS = 24 * HOUR_MS;

function makeTrendBars(count: number, stepMs: number, startPrice: number, driftPerBar: number, endTs: number, lastSpikeAtr = 0) {
  const out: Array<{ t: number; o: number; h: number; l: number; c: number; v: number }> = [];
  const lastClosedOpen = Math.floor(endTs / stepMs) * stepMs - stepMs;
  const startTs = lastClosedOpen - (count - 1) * stepMs;
  let px = startPrice;
  for (let i = 0; i < count; i++) {
    const t = startTs + i * stepMs;
    const o = px;
    let c = o + driftPerBar;
    const range = Math.max(0.004 * o, Math.abs(driftPerBar) * 1.6);
    if (i === count - 1 && lastSpikeAtr !== 0) {
      c = o + range * lastSpikeAtr;
    }
    const h = Math.max(o, c) + range * 0.4;
    const l = Math.min(o, c) - range * 0.4;
    out.push({ t, o, h, l, c, v: 1000 });
    px = c;
  }
  return out;
}

test("fundingCrowdingFilter computes causal 30D Z-score and enforces directional modes", () => {
  const baseTime = Date.parse("2026-12-01T00:00:00Z");
  const rows = [];
  for (let i = 0; i < 60; i++) {
    // Oscillate tightly around +0.01%
    rows.push({ t: baseTime + i * 8 * HOUR_MS, r: 0.0001 + (i % 2 === 0 ? 0.00001 : -0.00001) });
  }
  // Latest settlement spikes to +0.035% (high Z-score > 2.0, below 0.04% abs cap)
  rows.push({ t: baseTime + 60 * 8 * HOUR_MS, r: 0.00035 });

  const stats = computeFundingCrowdingStats("ETH", rows);
  assert.ok(stats);
  assert.equal(stats.symbol, "ETH");
  assert.equal(stats.sampleCount, 60);
  assert.ok(stats.zScore > 5, `expected high Z-score, got ${stats.zScore}`);

  // Long entry is crowded -> blocked by z_block, scaled 0.5 by z_half, allowed by abs_block (0.035% < 0.04%)
  const longZBlock = evaluateFundingCrowding("long", stats, { mode: "z_block" });
  assert.equal(longZBlock.allowed, false);
  assert.equal(longZBlock.riskScale, 0);

  const longZHalf = evaluateFundingCrowding("long", stats, { mode: "z_half" });
  assert.equal(longZHalf.allowed, true);
  assert.equal(longZHalf.riskScale, 0.5);

  const longAbs = evaluateFundingCrowding("long", stats, { mode: "abs_block" });
  assert.equal(longAbs.allowed, true);

  // Short entry is PAID funding when funding is positive -> NEVER blocked!
  const shortZBlock = evaluateFundingCrowding("short", stats, { mode: "z_block" });
  assert.equal(shortZBlock.allowed, true);
  assert.equal(shortZBlock.riskScale, 1);

  // Extreme absolute funding (+0.055%) blocks both abs_block and z_block for long
  rows.push({ t: baseTime + 61 * 8 * HOUR_MS, r: 0.00055 });
  const extremeStats = computeFundingCrowdingStats("ETH", rows);
  assert.equal(evaluateFundingCrowding("long", extremeStats, { mode: "abs_block" }).allowed, false);
  assert.equal(evaluateFundingCrowding("long", extremeStats, { mode: "off" }).allowed, true);
});

test("evaluate4hKeltnerBreakoutSetup validates fresh breakout, anti-chase cap, and BTC 4H+1D macro", () => {
  const now = Math.floor(Date.parse("2026-12-15T16:00:00Z") / FOUR_H_MS) * FOUR_H_MS + 60_000;
  // Uptrend then steady consolidation above EMA200, then crisp breakout bar on last bar
  const symBars = makeTrendBars(230, FOUR_H_MS, 100, 0.25, now);
  // Flatten last 18 bars with healthy two-way consolidation so prevClose <= prevUpper and RSI14 stays healthy (<75)
  for (let i = symBars.length - 18; i < symBars.length - 1; i++) {
    const prevC = symBars[i - 1].c;
    const delta = i % 2 === 0 ? -0.45 : 0.48;
    symBars[i] = { t: symBars[i].t, o: prevC, h: Math.max(prevC, prevC + delta) + 0.35, l: Math.min(prevC, prevC + delta) - 0.35, c: prevC + delta, v: 1000 };
  }
  const prevC = symBars[symBars.length - 2].c;
  // Last bar breaks cleanly above EMA20 + 2.2*ATR without exceeding +1.2*ATR extension
  symBars[symBars.length - 1] = {
    t: symBars[symBars.length - 1].t,
    o: prevC,
    h: prevC + 3.2,
    l: prevC - 0.3,
    c: prevC + 3.0,
    v: 2500,
  };

  const btc4hBull = makeTrendBars(100, FOUR_H_MS, 60000, 120, now);
  const btc1dBull = makeTrendBars(70, DAY_MS, 50000, 400, now);
  const btc1dBear = makeTrendBars(70, DAY_MS, 90000, -400, now);

  const ok = evaluate4hKeltnerBreakoutSetup("SOL", symBars, btc4hBull, btc1dBull, { keltnerMult: 2.2, maxExtAtr: 1.2 }, now);
  assert.equal(ok.qualified, true, ok.reason);
  assert.equal(ok.side, "long");
  assert.ok(ok.stopLoss && ok.stopLoss < ok.closePrice!);
  assert.equal(ok.trailAtrMult, 2.8);

  // Pure straight-up vertical bars (RSI14 ~ 100 > 75) must be blocked by default RSI14 exhaustion gate
  const exhaustedBars = makeTrendBars(230, FOUR_H_MS, 100, 0.25, now);
  for (let i = exhaustedBars.length - 10; i < exhaustedBars.length - 1; i++) {
    const pc = exhaustedBars[i - 1].c;
    exhaustedBars[i] = { t: exhaustedBars[i].t, o: pc, h: pc + 0.5, l: pc - 0.5, c: pc + 0.05, v: 1000 };
  }
  const exPrev = exhaustedBars[exhaustedBars.length - 2].c;
  exhaustedBars[exhaustedBars.length - 1] = { t: exhaustedBars[exhaustedBars.length - 1].t, o: exPrev, h: exPrev + 2.5, l: exPrev - 0.3, c: exPrev + 2.3, v: 2500 };
  const blockedRsi = evaluate4hKeltnerBreakoutSetup("SOL", exhaustedBars, btc4hBull, btc1dBull, { keltnerMult: 2.2, maxExtAtr: 1.2 }, now);
  assert.equal(blockedRsi.qualified, false);
  assert.match(blockedRsi.reason, /RSI14/);

  // Counter-trend BTC 1D blocks breakout
  const blockedDaily = evaluate4hKeltnerBreakoutSetup("SOL", symBars, btc4hBull, btc1dBear, { keltnerMult: 2.2, maxExtAtr: 1.2 }, now);
  assert.equal(blockedDaily.qualified, false);
  assert.match(blockedDaily.reason, /日线/);

  // Giant parabolic spike (>0.6x ATR default / >1.2x ATR past upper band) blocked by anti-chase filter
  const chasedBars = symBars.map((b) => ({ ...b }));
  chasedBars[chasedBars.length - 1].c = prevC + 12.0;
  chasedBars[chasedBars.length - 1].h = prevC + 12.5;
  const blockedChase = evaluate4hKeltnerBreakoutSetup("SOL", chasedBars, btc4hBull, btc1dBull, { keltnerMult: 2.2, maxExtAtr: 1.2 }, now);
  assert.equal(blockedChase.qualified, false);
  assert.match(blockedChase.reason, /防追高/);

  // B6 default maxExtAtr=0.6 & max48hMovePct=10% blocks late-stage 48h waterfall floor short (like DOGE -10.1% / 48h)
  const btc4hBear = makeTrendBars(100, FOUR_H_MS, 90000, -120, now);
  const dogeBars = makeTrendBars(230, FOUR_H_MS, 200, -0.25, now);
  // 48h two-leg selloff: drop -6.5% over first 4 bars, consolidate at -5.5% for 7 bars (keeping prevClose well above prevLower),
  // then flush on the final bar to -12.0% over 48h (fresh modest cross <= 0.6 ATR below lowerBand)
  const base48Idx = dogeBars.length - 13;
  const base48Price = dogeBars[base48Idx].c;
  for (let i = base48Idx + 1; i <= base48Idx + 4; i++) {
    const frac = (i - base48Idx) / 4;
    const prev = dogeBars[i - 1].c;
    const nextC = base48Price * (1 - frac * 0.065);
    dogeBars[i] = {
      t: dogeBars[i].t,
      o: prev,
      h: Math.max(prev, nextC) + base48Price * 0.014,
      l: Math.min(prev, nextC) - base48Price * 0.014,
      c: nextC,
      v: 1800,
    };
  }
  for (let i = base48Idx + 5; i < dogeBars.length - 1; i++) {
    const prev = dogeBars[i - 1].c;
    const nextC = base48Price * 0.945;
    dogeBars[i] = {
      t: dogeBars[i].t,
      o: prev,
      h: Math.max(prev, nextC) + base48Price * 0.014,
      l: Math.min(prev, nextC) - base48Price * 0.014,
      c: nextC,
      v: 1400,
    };
  }
  const dogePrev = dogeBars[dogeBars.length - 2].c;
  // First verify B6 default maxExtAtr=0.6 blocks a 1.15x ATR over-extended breakout
  const dogeOverExt = dogeBars.map((b) => ({ ...b }));
  dogeOverExt[dogeOverExt.length - 1] = {
    t: dogeBars[dogeBars.length - 1].t,
    o: dogePrev,
    h: dogePrev + base48Price * 0.004,
    l: base48Price * 0.876,
    c: base48Price * 0.880,
    v: 3000,
  };
  const blockedExt06 = evaluate4hKeltnerBreakoutSetup("DOGE", dogeOverExt, btc4hBear, btc1dBear, { keltnerMult: 2.2 }, now);
  assert.equal(blockedExt06.qualified, false);
  assert.match(blockedExt06.reason, /> 0\.6×ATR（防追高拦截）/);

  // Next verify modest breakout (<=0.6 ATR past lowerBand) with -10.5% 48h move is blocked by 48h late-chase guard
  const dogeFinal = base48Price * 0.895; // -10.5% in 48h, fresh modest cross (<=0.6 ATR) below lowerBand
  dogeBars[dogeBars.length - 1] = {
    t: dogeBars[dogeBars.length - 1].t,
    o: dogePrev,
    h: dogePrev + base48Price * 0.004,
    l: dogeFinal - base48Price * 0.004,
    c: dogeFinal,
    v: 3000,
  };
  const blocked48h = evaluate4hKeltnerBreakoutSetup("DOGE", dogeBars, btc4hBear, btc1dBear, { keltnerMult: 2.2, maxExtAtr: 1.2 }, now);
  assert.equal(blocked48h.qualified, false, `Expected 48h waterfall block, got: ${blocked48h.reason}`);
  assert.match(blocked48h.reason, /防末段追单拦截/);
  assert.ok((blocked48h.metrics.move48hPct ?? 0) > 10);

  // Disabling 48h guard alone still gets blocked by RSI14 < 25 extreme exhaustion guard; disabling both allows it through
  const stillBlockedByRsi = evaluate4hKeltnerBreakoutSetup("DOGE", dogeBars, btc4hBear, btc1dBear, { keltnerMult: 2.2, maxExtAtr: 1.2, max48hMovePct: 0 }, now);
  assert.equal(stillBlockedByRsi.qualified, false);
  assert.match(stillBlockedByRsi.reason, /RSI14/);
  const allowedWhenBothOff = evaluate4hKeltnerBreakoutSetup("DOGE", dogeBars, btc4hBear, btc1dBear, { keltnerMult: 2.2, maxExtAtr: 1.2, max48hMovePct: 0, rsiExhaustionThreshold: 0 }, now);
  assert.equal(allowedWhenBothOff.qualified, true, allowedWhenBothOff.reason);
});

test("evaluate4hKeltnerTrailPlan tightens monotonically via 1.5R breakeven and Chandelier 2.8x ATR", () => {
  // Initial long @ 100, SL @ 95 (1R = 5, stopPct = 5%), ATR14 = 2.0
  const early = evaluate4hKeltnerTrailPlan({
    side: "long",
    entryPrice: 100,
    currentPrice: 104,
    currentStopLoss: 95,
    stopPct: 0.05,
    peakPrice: 104,
    atr14: 2.0,
    trailAtrMult: 2.8,
  });
  assert.equal(early.shouldTighten, false);
  assert.equal(early.breakevenMoved, false);

  // At +1.6R (price 108): triggers 1.5R breakeven (100.15) and Chandelier (108 - 5.6 = 102.4 > 100.15)
  const trailing = evaluate4hKeltnerTrailPlan({
    side: "long",
    entryPrice: 100,
    currentPrice: 108,
    currentStopLoss: 95,
    stopPct: 0.05,
    peakPrice: 108,
    atr14: 2.0,
    trailAtrMult: 2.8,
  });
  assert.equal(trailing.shouldTighten, true);
  assert.equal(trailing.breakevenMoved, true);
  assert.ok(trailing.nextStopLoss! > 102 && trailing.nextStopLoss! < 103);

  // Price pulls back slightly to 105: stop NEVER loosens backwards below 102.4
  const pullback = evaluate4hKeltnerTrailPlan({
    side: "long",
    entryPrice: 100,
    currentPrice: 105,
    currentStopLoss: trailing.nextStopLoss,
    stopPct: 0.05,
    peakPrice: 108,
    atr14: 2.5,
    trailAtrMult: 2.8,
    breakevenMoved: true,
  });
  assert.equal(pullback.shouldTighten, false);
  assert.equal(pullback.nextStopLoss, trailing.nextStopLoss);
});

test("resolvePositionMonitorOwnership isolates Keltner trail from 2R partial TP1 and general monitors", () => {
  assert.equal(isMidTerm4hTrendPosition(null, MIDTERM_4H_KELTNER_STRATEGY), true);
  assert.equal(isMidTerm4hKeltnerPosition(null, MIDTERM_4H_KELTNER_STRATEGY), true);
  assert.equal(isMidTerm4hKeltnerPosition(null, MIDTERM_4H_EMA20_STRATEGY), false);

  const keltnerOwn = resolvePositionMonitorOwnership({
    pureRangeExitEnabled: true,
    openedStrategy: MIDTERM_4H_KELTNER_STRATEGY,
  });
  assert.equal(keltnerOwn.owner, "midterm_4h");
  assert.equal(keltnerOwn.allowMidTerm4hTp1, false);
  assert.equal(keltnerOwn.allowGeneralPartialProfit, false);
  assert.equal(keltnerOwn.allowTrailingStop, false);
  assert.equal(keltnerOwn.allowDynamicAdjust, false);
  assert.equal(keltnerOwn.allowGeneralSoftStopLoss, false);

  const emaOwn = resolvePositionMonitorOwnership({
    pureRangeExitEnabled: true,
    openedStrategy: MIDTERM_4H_EMA20_STRATEGY,
  });
  assert.equal(emaOwn.owner, "midterm_4h");
  assert.equal(emaOwn.allowMidTerm4hTp1, true);
});

test("Quant Lab supports midterm_4h_dual_trend end-to-end with real funding loader", async () => {
  const cfg = validateQuantLabConfig({
    strategy: "midterm_4h_dual_trend",
    symbols: ["ETH", "SOL"],
    days: 90,
    maxConcurrent: 4,
    maxSameSide: 3,
    fundingFilterMode: "z_block",
    applyRealFunding: true,
  });
  assert.equal(cfg.strategy, "midterm_4h_dual_trend");
  assert.equal(cfg.maxConcurrent, 4);
  assert.equal(cfg.maxSameSide, 3);
  assert.equal(cfg.fundingFilterMode, "z_block");
  assert.equal(cfg.applyRealFunding, true);

  const now = Date.parse("2026-12-15T16:00:00Z");
  const mockLoadBars = async (sym: string, _interval: "1h" | "15m", startMs: number, endMs: number): Promise<OhlcvBar[]> => {
    const bars: OhlcvBar[] = [];
    let px = sym === "BTC" ? 60000 : sym === "ETH" ? 2500 : 120;
    let idx = 0;
    for (let t = startMs; t <= endMs; t += HOUR_MS) {
      // Smooth upward wave + periodic pullbacks/breakouts
      const wave = Math.sin(idx / 36) * 0.004 + 0.00045;
      const o = px;
      const c = o * (1 + wave);
      const h = Math.max(o, c) * 1.003;
      const l = Math.min(o, c) * 0.997;
      bars.push({ t, o, h, l, c, v: 5000 });
      px = c;
      idx++;
    }
    return bars;
  };
  const mockLoadFunding = async (_sym: string, startMs: number, endMs: number) => {
    const out = [];
    for (let t = startMs; t <= endMs; t += 8 * HOUR_MS) {
      out.push({ t, r: 0.0001 });
    }
    return out;
  };

  const result = await runQuantLabBacktest(cfg, {
    now,
    persist: false,
    loadBars: mockLoadBars,
    loadFunding: mockLoadFunding,
  });
  assert.equal(result.config.strategy, "midterm_4h_dual_trend");
  assert.equal(result.dataWindow.interval, "1h");
  assert.ok(result.equityCurve.length >= 2);
});
