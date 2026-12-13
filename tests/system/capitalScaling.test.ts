import assert from "node:assert/strict";
import { buildCapitalScalingPlan } from "../../src/services/capitalScaling";
import { DEFAULT_QUANT_CONFIG, validateQuantConfig, type QuantConfig } from "../../src/quant/strategies";

const baseQuant: QuantConfig = validateQuantConfig({
  ...DEFAULT_QUANT_CONFIG,
  mode: "multi",
  execution: "live",
  selection: "rules",
  strategies: ["range_reversion"],
  timeframe: "15m",
  direction: "both",
  marginUsdt: 55,
  leverage: 2,
  maxPositions: 2,
  maxTotalMarginUsdt: 110,
  maxSideNotionalUsdt: 240,
  maxTradeLossUsdt: 1.2,
  maxPortfolioLossUsdt: 5,
  maxCorrelatedLossUsdt: 4,
  maxDailyLossUsdt: 6,
  minEdgeBps: 20,
  maxSpreadBps: 3,
  slippageBpsPerSide: 2,
});

// Suite 1: 200U -> 300U deposit scaling matches our verified live 300U tier
{
  const plan = buildCapitalScalingPlan({
    liveEquityUsdt: 294.19,
    targetCapitalUsdt: 300,
    currentQuant: baseQuant,
    currentAccount: { stopLossUsdt: 160, maxLossUsdt: 30, takeProfitUsdt: 20000 },
  });
  assert.equal(plan.canApply, true);
  assert.equal(plan.blockReason, null);
  assert.equal(plan.impliedCapitalUsdt, 200);
  assert.equal(plan.needsAttention, true);
  assert.equal(plan.proposedQuant.marginUsdt, 80);
  assert.equal(plan.proposedQuant.maxTotalMarginUsdt, 160);
  assert.equal(plan.proposedQuant.maxSideNotionalUsdt, 360);
  assert.equal(plan.proposedQuant.maxTradeLossUsdt, 1.8);
  assert.equal(plan.proposedQuant.maxPortfolioLossUsdt, 7.5);
  assert.equal(plan.proposedQuant.maxCorrelatedLossUsdt, 6);
  assert.equal(plan.proposedQuant.maxDailyLossUsdt, 9);
  assert.equal(plan.proposedAccount.stopLossUsdt, 245);
  assert.equal(plan.proposedAccount.maxLossUsdt, 45);
  assert.equal(plan.proposedAccount.takeProfitUsdt, 20000);
  // Proposed quant config must strictly pass validateQuantConfig
  const validated = validateQuantConfig(plan.proposedQuant);
  assert.deepEqual(validated.strategies, ["range_reversion"]);
  assert.equal(validated.leverage, 2);
}

// Suite 2: Safety guard MUST block raising stopLossUsdt before deposit arrives
{
  const plan = buildCapitalScalingPlan({
    liveEquityUsdt: 194.35,
    targetCapitalUsdt: 300,
    currentQuant: baseQuant,
    currentAccount: { stopLossUsdt: 160, maxLossUsdt: 30, takeProfitUsdt: 20000 },
  });
  assert.equal(plan.canApply, false);
  assert.ok(plan.blockReason?.includes("误触发账户熔断"));
}

// Suite 3: Scaling up to 1000U stays valid across all validateQuantConfig bounds
{
  const plan = buildCapitalScalingPlan({
    liveEquityUsdt: 995,
    targetCapitalUsdt: 1000,
    currentQuant: baseQuant,
    currentAccount: { stopLossUsdt: 245, maxLossUsdt: 45, takeProfitUsdt: 20000 },
  });
  assert.equal(plan.canApply, true);
  assert.equal(plan.proposedQuant.marginUsdt, 270);
  assert.equal(plan.proposedQuant.maxTotalMarginUsdt, 540);
  assert.equal(plan.proposedQuant.maxTradeLossUsdt, 6);
  assert.equal(plan.proposedQuant.maxPortfolioLossUsdt, 25);
  assert.equal(plan.proposedQuant.maxCorrelatedLossUsdt, 20);
  assert.equal(plan.proposedQuant.maxDailyLossUsdt, 30);
  assert.equal(plan.proposedAccount.stopLossUsdt, 820);
  assert.equal(plan.proposedAccount.maxLossUsdt, 150);
  validateQuantConfig(plan.proposedQuant);
}

// Suite 4: Already aligned at 300U -> needsAttention=false and changedCount=0
{
  const quant300: QuantConfig = {
    ...baseQuant,
    marginUsdt: 80,
    maxTotalMarginUsdt: 160,
    maxSideNotionalUsdt: 360,
    maxTradeLossUsdt: 1.8,
    maxPortfolioLossUsdt: 7.5,
    maxCorrelatedLossUsdt: 6,
    maxDailyLossUsdt: 9,
  };
  const plan = buildCapitalScalingPlan({
    liveEquityUsdt: 294.19,
    targetCapitalUsdt: 300,
    currentQuant: quant300,
    currentAccount: { stopLossUsdt: 245, maxLossUsdt: 45, takeProfitUsdt: 20000 },
  });
  assert.equal(plan.needsAttention, false);
  assert.equal(plan.changedCount, 0);
}

// Suite 5: Quant-only scaling ignores accountStopLoss guard and leaves account risk untouched
{
  const plan = buildCapitalScalingPlan({
    liveEquityUsdt: 294.19,
    targetCapitalUsdt: 300,
    currentQuant: baseQuant,
    currentAccount: { stopLossUsdt: 160, maxLossUsdt: 30, takeProfitUsdt: 20000 },
    includeQuantBudget: true,
    includeAccountRisk: false,
  });
  assert.equal(plan.canApply, true);
  assert.equal(plan.proposedAccount.stopLossUsdt, 160);
  assert.equal(plan.proposedAccount.maxLossUsdt, 30);
  assert.equal(plan.proposedQuant.marginUsdt, 80);
}

console.log("PASS capitalScaling: 300U/1000U scaling, pre-deposit halt guard, alignment detection, partial group toggle");
