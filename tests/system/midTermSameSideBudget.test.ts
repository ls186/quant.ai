import assert from "node:assert/strict";
import test from "node:test";
import { midTermEntryBudget } from "../../src/services/midTermEntryBudget";

const base = {
  engine: "ema20_gtx" as const, equity: 300, available: 200,
  riskPercent: 1, riskScale: 1, leverage: 2, stopPct: 0.044, sameSideCount: 1,
};

test("4H decay defaults off and reproduces both original engine budgets", () => {
  for (const engine of ["ema20_gtx", "keltner"] as const) {
    const legacy = 3 / (base.stopPct + (engine === "keltner" ? 0.0014 : 0.0012)) / base.leverage;
    for (const sameSideCount of [0, 1, 2, 3]) {
      const actual = midTermEntryBudget({ ...base, engine, sameSideCount });
      assert.equal(actual.marginBudget, legacy);
      assert.equal(actual.amountUsdt, engine === "keltner" ? legacy : Number(legacy.toFixed(2)));
      assert.equal(actual.sameSide.scale, 1);
      assert.equal(actual.sameSide.enabled, false);
      assert.equal(actual.effectiveRiskPct, 1);
    }
    const first = midTermEntryBudget({ ...base, engine, sameSideCount: 0, sameSideDecayEnabled: true });
    assert.equal(first.marginBudget, legacy);
    assert.equal(first.sameSide.scale, 1);
  }
});

test("4H additional same-direction entries scale after all margin caps, never up", () => {
  for (const engine of ["ema20_gtx", "keltner"] as const) {
    for (const cap of [{stopPct: 0.02, leverage: 3}, {available: 10}, {leverage: 1}, {available: 0}]) {
      const original = midTermEntryBudget({ ...base, engine, ...cap });
      for (const sameSideCount of [1, 2, 3, 4]) {
        const reduced = midTermEntryBudget({ ...base, engine, ...cap, sameSideCount, sameSideDecayEnabled: true });
        assert.equal(reduced.sameSide.baseMargin, original.marginBudget);
        assert.equal(reduced.sameSide.scale, 1 / (sameSideCount + 1));
        assert.equal(reduced.marginBudget, original.marginBudget * reduced.sameSide.scale);
        assert.ok(reduced.amountUsdt <= reduced.marginBudget + 1e-12);
        assert.ok(reduced.amountUsdt <= original.amountUsdt);
      }
    }
  }
});

test("funding risk reduction composes with same-side scaling and tiny orders cannot round up", () => {
  const scaled = midTermEntryBudget({ ...base, riskScale: 0.5, sameSideDecayEnabled: true });
  assert.equal(scaled.effectiveRiskPct, 0.25);
  assert.equal(scaled.marginBudget, 0.75 / (base.stopPct + 0.0012) / base.leverage);
  assert.equal(midTermEntryBudget({ ...base, available: 0.02, sameSideDecayEnabled: true }).amountUsdt, 0);
  assert.equal(midTermEntryBudget({ ...base, riskScale: 0.5, sameSideCount: 4, sameSideDecayEnabled: true }).effectiveRiskPct, 0.1);
});

test("invalid 4H inputs never yield a positive entry amount", () => {
  for (const invalid of [{sameSideCount: -1}, {sameSideCount: 0.5}, {sameSideCount: NaN},
    {stopPct: 0}, {equity: Infinity}, {available: -1}, {riskScale: 0}, {leverage: 0}])
    assert.throws(() => midTermEntryBudget({ ...base, sameSideDecayEnabled: true, ...invalid }), /midterm_4h_invalid_budget/);
});
