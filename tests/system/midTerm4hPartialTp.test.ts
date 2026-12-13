import assert from "node:assert/strict";
import { evaluateMidTerm4hPartialTpPlan, isRangeAdaptiveEligiblePosition } from "../../src/quant/rangeAdaptiveExit";

const solIntent = JSON.stringify({
  midTermTrend4h: {
    strategy: "midterm_4h_ema20_gtx",
    stopPct: 0.05578,
    tpR: 3,
  },
});

// 1. SOL SHORT @ 58.27 未达 +2.0R (51.77) 时不触发
const before2r = evaluateMidTerm4hPartialTpPlan({
  side: "short",
  entryPrice: 58.27,
  currentPrice: 52.5,
  currentStopLoss: 61.51,
  intentNote: solIntent,
  alreadyClosedPercent: 0,
  quantity: 0.5,
});
assert.equal(before2r.triggered, false);
assert.equal(before2r.reason, "below_tp1_r_threshold");
assert.ok(before2r.rMultiple! > 1.7 && before2r.rMultiple! < 1.9);

// 2. SOL SHORT @ 58.27 触及 +2.0R (51.75) 触发平半 50% + 含费保本 (58.1826)
const hit2r = evaluateMidTerm4hPartialTpPlan({
  side: "short",
  entryPrice: 58.27,
  currentPrice: 51.75,
  currentStopLoss: 61.51,
  intentNote: solIntent,
  alreadyClosedPercent: 0,
  quantity: 0.5,
});
assert.equal(hit2r.triggered, true);
assert.equal(hit2r.closePercent, 50);
assert.equal(hit2r.totalClosedPercent, 50);
assert.ok(hit2r.breakevenStopPrice !== null && Math.abs(hit2r.breakevenStopPrice - 58.27 * 0.9985) < 1e-6);

// 3. 已平半（alreadyClosedPercent=50）不再重复触发
const afterTp1 = evaluateMidTerm4hPartialTpPlan({
  side: "short",
  entryPrice: 58.27,
  currentPrice: 49.0,
  currentStopLoss: 58.18,
  intentNote: solIntent,
  alreadyClosedPercent: 50,
  quantity: 0.25,
});
assert.equal(afterTp1.triggered, false);
assert.equal(afterTp1.reason, "already_took_tp1");

// 4. 极小仓防粉尘保护：总名义 9 USDT 拆半为 4.5 USDT < 5.5 USDT，拒绝强拆
const dust = evaluateMidTerm4hPartialTpPlan({
  side: "short",
  entryPrice: 58.27,
  currentPrice: 51.75,
  currentStopLoss: 61.51,
  intentNote: solIntent,
  alreadyClosedPercent: 0,
  quantity: 0.17,
});
assert.equal(dust.triggered, false);
assert.equal(dust.reason, "slice_below_min_notional_dust_guard");

// 5. 多头对称验证：entry=100, SL=95 (1R=5), +2.0R=110 触发平半并推保本至 100.15
const longHit = evaluateMidTerm4hPartialTpPlan({
  side: "long",
  entryPrice: 100,
  currentPrice: 110.2,
  currentStopLoss: 95,
  alreadyClosedPercent: 0,
  quantity: 0.5,
});
assert.equal(longHit.triggered, true);
assert.ok(longHit.breakevenStopPrice !== null && Math.abs(longHit.breakevenStopPrice - 100.15) < 1e-6);

// 6. 4H 中长线趋势引擎单必须豁免 1h ADX 震荡态自适应止盈计算与日志
assert.equal(
  isRangeAdaptiveEligiblePosition({ riskProfile: "medium_term", intentNote: solIntent, openedStrategy: "midterm_4h_ema20_gtx" }),
  false,
);
assert.equal(
  isRangeAdaptiveEligiblePosition({ riskProfile: "medium_term", intentNote: "", openedStrategy: "midterm_4h_ema20_gtx" }),
  false,
);
assert.equal(
  isRangeAdaptiveEligiblePosition({ riskProfile: "medium_term", intentNote: "AI 自主趋势", openedStrategy: "ai_autonomous" }),
  true,
);

console.log("PASS midTerm4hPartialTp: +2.0R 50% TP1, fee-buffered breakeven, dust guard, adaptive-exit exclusion & dedup verified");
