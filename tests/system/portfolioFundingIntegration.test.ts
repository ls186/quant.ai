import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import {
  buildPortfolioSnapshot,
  type Holding,
  type Market,
} from "../../src/portfolio/snapshot";
import { adjudicate, portfolioPrompt } from "../../src/portfolio/planner";
import {
  calculateAccumulatedFunding,
  getAccumulatedFundingByPosition,
  hasRecentFundingAlert,
  resetAccumulatedFunding,
} from "../../src/scheduler/fundingRateMonitor";

const hour = 3600_000;
const now = Date.now();

function makeHourly(basePrice: number, driftPerBar: number, count = 80) {
  const start = Math.floor(now / hour) * hour - count * hour;
  return Array.from({ length: count }, (_, i) => {
    const o = basePrice * (1 + driftPerBar * i);
    const c = basePrice * (1 + driftPerBar * (i + 1));
    const hi = Math.max(o, c) * 1.004;
    const lo = Math.min(o, c) * 0.996;
    return { t: Math.floor((start + i * hour) / 1000), o, h: hi, l: lo, c, v: 5000 };
  });
}

function makeMarket(symbol: string, last: number, drift = 0.001, funding = 0.0001): Market {
  const hourly = makeHourly(last / (1 + drift * 80), drift, 80);
  return {
    symbol,
    hourly,
    observedAt: now - 1000,
    bid: last * 0.9999,
    ask: last * 1.0001,
    buyCapacity: 100_000,
    sellCapacity: 100_000,
    tick: 0.001,
    step: 0.1,
    min: 0.1,
    max: 100_000,
    multiplier: 1,
    minNotional: 5,
    funding,
    openInterest: 1_000_000,
  };
}

const basePolicy = {
  mode: "execute" as const,
  resting: true,
  riskPercent: 1,
  costBps: 24,
  maxSpreadBps: 10,
  tradeLoss: 80,
  accountLoss: 300,
  aiLoss: 150,
  dailyLoss: 300,
  groupLoss: 120,
  strategyLoss: 150,
  grossLimit: 20_000,
  sideLimit: 12_500,
  symbolLimit: 5_000,
  marginLimit: 1_250,
  leverage: 2,
  ttlSeconds: 90,
};

function makeAccount(held: number) {
  return {
    basis: "binance_testnet",
    asOf: now - 1000,
    equity: 5000,
    wallet: 5000,
    available: 4000,
    dailyLoss: 0,
    remainingLoss: 500,
    blocked: false,
    warn: false,
    accountSlots: 6,
    aiSlots: 3,
    accountHeld: held,
    aiHeld: held,
    accountReserved: 0,
    aiReserved: 0,
  };
}

function makeHolding(overrides: Partial<Holding> = {}): Holding {
  return {
    uid: "pos-acu-long",
    fingerprint: "fp-acu-1",
    symbol: "ACU",
    side: "long",
    owner: "ai",
    strategy: "portfolio",
    quantity: 1000,
    entry: 1.0,
    mark: 1.005, // ~+0.1R (well below profitCloseMinR)
    stop: 0.95,
    leverage: 2,
    risk: 52,
    notional: 1005,
    protected: true,
    canExit: true,
    profile: "medium_term",
    openedAtMs: now - 20 * hour,
    thesis: { id: "th-1", invalidAt: 0.95, expires: now + 24 * hour, reason: "trend" },
    ...overrides,
  };
}

// 1. Severe cumulative funding bleed (1.15% paid + 0.226% current adverse rate) enables weakening & canFundingClose
{
  const acuMarket = makeMarket("ACU", 1.005, 0.0005, 0.002261);
  const btcMarket = makeMarket("BTC", 95000, 0.0002, 0.0001);
  const ethMarket = makeMarket("ETH", 3400, 0.0002, 0.0001);
  const holding = makeHolding({
    fundingCost: {
      adverseCurrentRate: 0.002261,
      accumulatedPercent: 1.1467,
      settlementCount: 5,
      holdingHours: 19.7,
      level: "critical",
    },
  });

  const snap = await buildPortfolioSnapshot({
    environment: "testnet",
    epoch: "e1",
    cycle: "funding-1-ACU",
    asOf: now,
    policy: basePolicy,
    account: makeAccount(1),
    allowed: ["ACU"],
    holdings: [holding],
    orders: [],
    markets: [btcMarket, ethMarket, acuMarket],
    blocks: ["review_only", "funding"],
    events: [],
  });

  const reviewed = snap.holdings.find((h) => h.uid === "pos-acu-long")!;
  assert.equal(reviewed.exitEvidence, "weakening");
  assert.equal(reviewed.profitControls?.canFundingClose, true);
  assert.equal(reviewed.fundingCost?.accumulatedPercent, 1.1467);

  // Model can legally close due to funding bleed
  const closeVerdict = adjudicate(
    snap,
    {
      version: 1,
      snapshotId: snap.snapshotId,
      stance: "normal",
      evidenceIds: [reviewed.evidenceId],
      reviews: [
        {
          positionUid: reviewed.uid,
          action: "close",
          thesis: reviewed.exitEvidence,
          evidenceIds: [reviewed.evidenceId],
        },
      ],
      choices: [],
      preferred: "keep",
      nextReviewRuleId: "periodic",
    },
    now + 1000,
  );
  assert.equal(closeVerdict.exits.length, 1);
  assert.equal(closeVerdict.exits[0].percentage, 100);
  assert.equal(closeVerdict.exits[0].reason, "portfolio_funding_bleed");

  // Model can also legally reduce 50% due to funding bleed
  const reduceVerdict = adjudicate(
    snap,
    {
      version: 1,
      snapshotId: snap.snapshotId,
      stance: "normal",
      evidenceIds: [reviewed.evidenceId],
      reviews: [
        {
          positionUid: reviewed.uid,
          action: "reduce",
          reduction: "half",
          thesis: reviewed.exitEvidence,
          evidenceIds: [reviewed.evidenceId],
        },
      ],
      choices: [],
      preferred: "keep",
      nextReviewRuleId: "periodic",
    },
    now + 1000,
  );
  assert.equal(reduceVerdict.exits.length, 1);
  assert.equal(reduceVerdict.exits[0].percentage, 50);
  assert.equal(reduceVerdict.exits[0].reason, "portfolio_funding_bleed");

  // Prompt mentions fundingCost and canFundingClose guidance
  const prompt = portfolioPrompt(snap);
  assert.match(prompt, /canFundingClose/);
  assert.match(prompt, /fundingCost/);
}

// 2. Normal low funding rate does NOT unlock funding bleed exit
{
  const acuMarket = makeMarket("ACU", 1.005, 0.0005, 0.0001);
  const btcMarket = makeMarket("BTC", 95000, 0.0002, 0.0001);
  const ethMarket = makeMarket("ETH", 3400, 0.0002, 0.0001);
  const holding = makeHolding({
    fundingCost: {
      adverseCurrentRate: 0.0001,
      accumulatedPercent: 0.05,
      settlementCount: 5,
      holdingHours: 19.7,
      level: "normal",
    },
  });

  const snap = await buildPortfolioSnapshot({
    environment: "testnet",
    epoch: "e1",
    cycle: "100",
    asOf: now,
    policy: basePolicy,
    account: makeAccount(1),
    allowed: ["ACU"],
    holdings: [holding],
    orders: [],
    markets: [btcMarket, ethMarket, acuMarket],
    blocks: [],
    events: [],
  });

  const reviewed = snap.holdings.find((h) => h.uid === "pos-acu-long")!;
  assert.equal(reviewed.exitEvidence, "intact");
  assert.equal(reviewed.profitControls?.canFundingClose, undefined);
  assert.throws(
    () =>
      adjudicate(
        snap,
        {
          version: 1,
          snapshotId: snap.snapshotId,
          stance: "normal",
          evidenceIds: [reviewed.evidenceId],
          reviews: [
            {
              positionUid: reviewed.uid,
              action: "close",
              thesis: "intact",
              evidenceIds: [reviewed.evidenceId],
            },
          ],
          choices: [],
          preferred: "keep",
          nextReviewRuleId: "periodic",
        },
        now + 1000,
      ),
    /exit_evidence/,
  );
}

// 3. Entry candidates: extreme adverse funding (>= 0.15%) is hard-excluded; elevated adverse funding (0.08%) gets discounted & tagged
{
  const btcMarket = makeMarket("BTC", 95000, 0.0001, 0.0001);
  const ethMarket = makeMarket("ETH", 3400, 0.0001, 0.0001);
  const bleedLongMarket = makeMarket("BLEED", 10, 0.0012, 0.0022); // +0.22% adverse for long -> rejected
  const warnLongMarket = makeMarket("WARN", 10, 0.0012, 0.0008); // +0.08% adverse for long -> kept with adverseFundingBps=8
  const cleanLongMarket = makeMarket("CLEAN", 10, 0.0012, 0.0001); // +0.01% normal

  const snap = await buildPortfolioSnapshot({
    environment: "testnet",
    epoch: "e1",
    cycle: "101",
    asOf: now,
    policy: basePolicy,
    account: makeAccount(0),
    allowed: ["BLEED", "WARN", "CLEAN"],
    holdings: [],
    orders: [],
    markets: [btcMarket, ethMarket, bleedLongMarket, warnLongMarket, cleanLongMarket],
    blocks: [],
    events: [],
  });

  assert.ok(
    snap.excluded.some((e) => e.symbol === "BLEED" && e.reason === "adverse_funding"),
    "Extreme adverse funding candidate should be excluded as adverse_funding",
  );
  assert.equal(
    snap.candidates.some((c) => c.quote.symbol === "BLEED"),
    false,
  );
  const warnCand = snap.candidates.find((c) => c.quote.symbol === "WARN")!;
  const cleanCand = snap.candidates.find((c) => c.quote.symbol === "CLEAN")!;
  assert.ok(warnCand && cleanCand);
  assert.equal(warnCand.adverseFundingBps, 8);
  assert.equal(cleanCand.adverseFundingBps, undefined);
  assert.ok(
    warnCand.score < cleanCand.score,
    "Elevated adverse funding candidate should receive score discount",
  );
}

// 4. Persistent funding alert deduplication + positionUid accumulator lookup
{
  const memDb = createClient({ url: ":memory:" });
  await memDb.executeMultiple(CREATE_TABLES_SQL);

  // Position lookup prioritizes exact positionUid and side
  const openedAt = now - 20 * hour;
  calculateAccumulatedFunding(
    "ACU",
    "long",
    openedAt,
    [
      { fundingTime: now - 16 * hour, fundingRate: 0.0025 },
      { fundingTime: now - 8 * hour, fundingRate: 0.0025 },
      { fundingTime: now - 1 * hour, fundingRate: 0.0065 },
    ],
    "uid-acu-exact",
    now,
  );
  const exact = getAccumulatedFundingByPosition("uid-acu-exact", "ACU", "long");
  assert.ok(exact);
  assert.equal(exact.settlementCount, 3);
  assert.ok(Math.abs(exact.accumulatedPercent - 1.15) < 1e-6);
  assert.equal(getAccumulatedFundingByPosition("uid-acu-exact", "ACU", "short"), null);
  resetAccumulatedFunding("ACU");

  // Insert a funding alert 30 minutes ago (settlementCount = 5)
  await memDb.execute({
    sql: `INSERT INTO agent_decisions
          (timestamp, iteration, market_analysis, decision, actions_taken, account_value, positions_count)
          VALUES (?, -1, ?, '【资金费率复盘提醒】ACU 做多', '[]', 0, 0)`,
    args: [
      new Date(now - 30 * 60_000).toISOString(),
      JSON.stringify({
        trigger: "funding_rate_alert",
        symbol: "ACU",
        side: "long",
        accumulatedPercent: 1.1467,
        settlementCount: 5,
        currentFundingRate: 0.002261,
      }),
    ],
  });

  // 30 min later, same settlementCount -> suppressed
  assert.equal(await hasRecentFundingAlert("ACU", "long", 5, 4 * hour, now, memDb), true);
  // 30 min later, even if settlementCount incremented, within 2h minimum gap -> suppressed
  assert.equal(await hasRecentFundingAlert("ACU", "long", 6, 4 * hour, now, memDb), true);
  // 2.5h later, same settlementCount (still < 4h cooldown) -> suppressed
  assert.equal(
    await hasRecentFundingAlert("ACU", "long", 5, 4 * hour, now + 2 * hour, memDb),
    true,
  );
  // 2.5h later, new settlementCount=6 (>5 and >2h gap) -> allowed to alert & review again
  assert.equal(
    await hasRecentFundingAlert("ACU", "long", 6, 4 * hour, now + 2 * hour, memDb),
    false,
  );
  // Different side -> not suppressed
  assert.equal(await hasRecentFundingAlert("ACU", "short", 5, 4 * hour, now, memDb), false);
}

console.log("portfolioFundingIntegration.test.ts PASSED");
