import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { bootstrapSchema } from "../../src/database/bootstrapSchema";
import { defaults } from "../../src/portfolio/policy";
import { buildPortfolioSnapshot, type SnapshotInput } from "../../src/portfolio/snapshot";
import { adjudicate, baseline, portfolioPrompt } from "../../src/portfolio/planner";
import { evaluatePortfolio } from "../../src/portfolio/runtime";
import { dueReview } from "../../src/portfolio/review";
import { signalBatch } from "../../src/scanner/portfolioSignals";
import { positionFingerprint } from "../../src/services/decisionDispatch";
import { repriceXsecPassiveRetry } from "../../src/services/xsecExecution";
import { effectiveQuantMinDepthUsdt } from "../../src/quant/entryGuard";

const hour = 3_600_000;
const now = Date.UTC(2027, 0, 2, 12, 0, 0);

function makeHourlyBars(closes: number[], halfRange = 0.6) {
  return closes.map((c, i) => ({
    t: now - (closes.length - i) * hour,
    o: c,
    h: c + halfRange,
    l: c - halfRange,
    c,
    v: 100,
  }));
}

function makeMarket(symbol: string, closes: number[], halfRange = 0.6) {
  const last = closes[closes.length - 1];
  return {
    symbol,
    hourly: makeHourlyBars(closes, halfRange),
    observedAt: now - 1000,
    bid: last - 0.01,
    ask: last + 0.01,
    buyCapacity: 100_000,
    sellCapacity: 100_000,
    tick: 0.01,
    step: 0.01,
    min: 0.01,
    max: 10_000,
    multiplier: 1,
    minNotional: 5,
    funding: 0,
    openInterest: 1000,
  };
}

function baseSnapshotInput(overrides: Partial<SnapshotInput> = {}): SnapshotInput {
  const flatCloses = Array.from({ length: 80 }, () => 100);
  const fadingCloses = Array.from({ length: 80 }, (_, i) => (i < 75 ? 100 : 100 - (i - 74) * 0.35));
  return {
    environment: "binance:live:test-p1",
    epoch: "epoch-p1",
    cycle: "101",
    asOf: now,
    policy: { ...defaults, mode: "execute" },
    account: {
      basis: "exchange_equity",
      asOf: now,
      equity: 500,
      wallet: 500,
      dailyLoss: 0,
      available: 420,
      blocked: false,
      warn: false,
      remainingLoss: 30,
      maxPositions: 5,
      aiSlots: 3,
      aiLeverage: 3,
      held: 1,
      reserved: 0,
      aiHeld: 1,
      aiReserved: 0,
    },
    allowed: ["BTC", "ETH"],
    holdings: [
      {
        uid: "pos-decay-1",
        symbol: "SOL",
        owner: "ai",
        side: "long",
        strategy: "portfolio",
        quantity: 0.7,
        entry: 100,
        mark: 98.25,
        stop: 97, // initialRiskDist = 3 -> unrealizedR = -1.75 / 3 = -0.583R
        leverage: 3,
        risk: 2.1,
        notional: 68.78,
        protected: true,
        canExit: true,
        fingerprint: "fp-decay-1",
        profile: "medium_term",
        openedAtMs: now - 7 * hour,
        thesis: { id: "t1", invalidAt: 97, expires: now + 24 * hour, reason: "trend" },
      },
    ],
    orders: [],
    markets: [
      makeMarket("BTC", flatCloses, 0.4),
      makeMarket("ETH", flatCloses, 0.4),
      makeMarket("SOL", fadingCloses, 0.5),
    ],
    blocks: [],
    events: [],
    ...overrides,
  };
}

async function testPortfolioMomentumDecayGuard() {
  // 1. Stalled underwater holding (7h held, -0.583R, adverse 4h): unlocks both canDecayReduce & canDecayClose.
  const snap = await buildPortfolioSnapshot(baseSnapshotInput());
  const h = snap.holdings[0];
  assert.equal(h.profitControls?.canDecayReduce, true, "7h underwater fading trade should allow decay reduce");
  assert.equal(h.profitControls?.canDecayClose, true, "7h <= -0.45R trade should allow decay close");
  assert.equal(h.profitControls?.momentumDecay?.stage, "stalled");

  const prompt = portfolioPrompt(snap);
  assert.match(prompt, /canDecayReduce/);
  assert.match(prompt, /canDecayClose/);
  assert.match(prompt, /momentumDecay/);

  const closeVerdict = adjudicate(
    snap,
    {
      ...baseline(snap),
      reviews: [
        {
          positionUid: h.uid,
          action: "close",
          thesis: h.exitEvidence as any,
          evidenceIds: [h.evidenceId],
        },
      ],
    },
    now,
  );
  assert.equal(closeVerdict.exits.length, 1);
  assert.equal(closeVerdict.exits[0].percentage, 100);
  assert.equal(closeVerdict.exits[0].reason, "portfolio_momentum_decay");

  const reduceVerdict = adjudicate(
    snap,
    {
      ...baseline(snap),
      reviews: [
        {
          positionUid: h.uid,
          action: "reduce",
          reduction: "half",
          thesis: h.exitEvidence as any,
          evidenceIds: [h.evidenceId],
        },
      ],
    },
    now,
  );
  assert.equal(reduceVerdict.exits.length, 1);
  assert.equal(reduceVerdict.exits[0].percentage, 50);
  assert.ok(["portfolio_momentum_decay", "portfolio_weakening"].includes(reduceVerdict.exits[0].reason));

  // 2. Young holding (2h held): must NOT unlock decay reduce/close; adjudicate still blocks premature close.
  const youngSnap = await buildPortfolioSnapshot(
    baseSnapshotInput({
      cycle: "102",
      holdings: [{ ...baseSnapshotInput().holdings[0], openedAtMs: now - 2 * hour }],
    }),
  );
  const youngH = youngSnap.holdings[0];
  assert.equal(youngH.profitControls?.canDecayReduce, undefined);
  assert.equal(youngH.profitControls?.canDecayClose, undefined);
  assert.throws(
    () =>
      adjudicate(
        youngSnap,
        {
          ...baseline(youngSnap),
          reviews: [
            {
              positionUid: youngH.uid,
              action: "close",
              thesis: youngH.exitEvidence as any,
              evidenceIds: [youngH.evidenceId],
            },
          ],
        },
        now,
      ),
    /exit_evidence/,
  );

  // 3. Small/dust position where partial reduce is blocked (notional=16 -> 25% = 4 < 6),
  // but rawWeakening & unrealizedR <= -0.35: canDecayClose must unlock full exit so it isn't trapped in HOLD.
  const dustSnap = await buildPortfolioSnapshot(
    baseSnapshotInput({
      cycle: "103",
      holdings: [
        {
          ...baseSnapshotInput().holdings[0],
          notional: 16,
          mark: 98.8, // -0.4R
          openedAtMs: now - 5 * hour,
        },
      ],
    }),
  );
  const dustH = dustSnap.holdings[0];
  assert.equal(dustH.exitEvidence, "intact", "dust position still preserves weakening churn guard");
  assert.equal(dustH.profitControls?.canDecayReduce, undefined, "dust position still disallows partial reduce");
  assert.equal(dustH.profitControls?.canDecayClose, true, "dust weakening underwater position unlocks full decay close");

  // Expiry/funding are separate pre-existing causes of weakening even before hour four.
  const small = dustSnap.holdings[0];
  const expired = await buildPortfolioSnapshot(baseSnapshotInput({
    holdings: [{ ...baseSnapshotInput().holdings[0], mark: small.mark, notional: 16,
      openedAtMs: now - 3 * hour, thesis: { ...small.thesis!, expires: now - 60_000 } }],
  }));
  assert.equal(expired.holdings[0].profitControls?.canDecayClose, true, "early thesis expiry keeps the small-position exit");
  const impossibleOpen = await buildPortfolioSnapshot(baseSnapshotInput({
    holdings: [{ ...baseSnapshotInput().holdings[0], mark: small.mark, notional: 16,
      openedAtMs: now + hour, thesis: { ...small.thesis!, expires: now - 60_000 } }],
  }));
  assert.equal(impossibleOpen.holdings[0].profitControls?.canDecayClose, undefined, "a future open time cannot authorize a decay exit");
  const invalidSize = await buildPortfolioSnapshot(baseSnapshotInput({
    holdings: [{...baseSnapshotInput().holdings[0], notional: 0, mark: small.mark, openedAtMs: now - 5 * hour}],
  }));
  assert.equal(invalidSize.holdings[0].profitControls?.canDecayClose, undefined, "an unknown size is not a dust balance");

  // Cooldown alone must never turn a quarter reduction into permission to close the remainder.
  for (const side of ["long", "short"] as const) {
    const sign = side === "long" ? 1 : -1;
    const mark = 100 - 1.2 * sign;
    const closes = Array.from({ length: 80 }, (_, i) => i < 75 ? 100 : 100 - sign * (i - 74) * 0.24);
    const base = baseSnapshotInput();
    const position = base.holdings[0];
    const stop = 100 - 3 * sign;
    for (const [label, age, reduced] of [
      ["ordinary", 5, false], ["in cooldown", 5, true], ["missing open time", null, false],
    ] as const) {
      const s = await buildPortfolioSnapshot({
        ...base,
        markets: [...base.markets.slice(0, 2), makeMarket("SOL", closes, 0.5)],
        holdings: [{
          ...position, side, mark, quantity: 0.75, notional: mark * 0.75, risk: 2.25, stop,
          thesis: { ...position.thesis!, invalidAt: stop },
          openedAtMs: age === null ? null : now - age * hour,
          lastReduceAtMs: reduced ? now - 60_000 : null,
        }],
      });
      const held = s.holdings[0];
      assert.throws(() => adjudicate(s, {
        ...baseline(s),
        reviews: [{ positionUid: held.uid, action: "close", thesis: held.exitEvidence, evidenceIds: [held.evidenceId] }],
      }, now), /exit_evidence/, side + " " + label);
      if (age === null) assert.equal(held.profitControls?.momentumDecay, undefined);
    }
  }
}

async function testSkippedHoldReview(trigger: "periodic" | "event") {
  const dir = mkdtempSync(join(tmpdir(), "portfolio-skip-"));
  const db = createClient({ url: "file:" + join(dir, "test.db").replaceAll("\\", "/") });
  try {
    await db.executeMultiple(CREATE_TABLES_SQL);
    await bootstrapSchema(db);
    const base = baseSnapshotInput();
    const holding = base.holdings[0];
    const opened = now - 2 * hour;
    await db.execute({
      sql: `INSERT INTO positions(position_uid,symbol,side,quantity,entry_price,current_price,liquidation_price,
        unrealized_pnl,leverage,entry_order_id,opened_at,source,opened_strategy,stop_loss)
        VALUES(?, 'SOL','long',0.7,100,100.3,70,0.21,3,'open-sol',?,'llm','portfolio',97)`,
      args: [holding.uid, new Date(opened).toISOString()],
    });
    const fingerprint = positionFingerprint((await db.execute("SELECT * FROM positions")).rows[0]);
    const skip = async (at: number) => {
      const flat = Array.from({length: 80}, () => 100);
      const snap = await buildPortfolioSnapshot({
        ...base, asOf: at, cycle: String(at), policy: { ...base.policy, trigger },
        account: { ...base.account, asOf: at },
        allowed: ["BTC", "ETH", "SOL"],
        holdings: [{ ...holding, mark: 100.3, fingerprint, openedAtMs: opened }],
        markets: ["BTC", "ETH", "SOL"].map(symbol => {
          const market = makeMarket(symbol, flat);
          return { ...market, observedAt: at - 1000,
            hourly: market.hourly.map(bar => ({ ...bar, t: bar.t + Math.floor((at - now) / hour) * hour })) };
        }),
        ...(trigger === "event" && { signalBatch: signalBatch.parse({closedAt: at, signals: [{
          signalId: "sol-new", timestamp: at, symbol: "SOL", side: "short", score: 80, grade: "A", originalGrade: "A",
          triggerPrice: 100, filters: [], readOnly: false,
        }]}) }),
      });
      const outcome = await evaluatePortfolio(db, snap, {
        now: () => at, assertCurrent: async () => {},
        complete: async () => assert.fail("a skipped cycle cannot refresh model coverage"),
        execute: async () => assert.fail("cannot execute a skipped cycle"),
      });
      assert.equal(outcome.reasonCode, "no_actionable_review");
    };
    const covered = (at: number) => db.execute({
      sql: "INSERT OR REPLACE INTO system_config(key,value,updated_at) VALUES(?,?,?)",
      args: ["decision-coverage:" + holding.uid, JSON.stringify({at, fingerprint, environment: base.environment}), new Date(at).toISOString()],
    });
    const due = (at: number, gap = 60) => dueReview(db, {
      getOrderBook: async () => assert.fail("a HOLD wakeup must never revive an entry wait"),
    }, base.environment, base.epoch, at, gap, 10);

    await covered(now);
    await skip(now);
    assert.equal(await due(now + hour - 1), null);
    await skip(now + hour - 15_000);
    assert.equal(await due(now + hour, 0), null);
    const results = await Promise.all([due(now + hour), due(now + hour)]);
    assert.deepEqual(results.filter(Boolean), [{focusSymbols: ["SOL"]}], trigger + " must wake exactly once, without old signals");
    await skip(now + hour + 10_000);
    assert.equal(await due(now + hour + 30_000), null, "new skips cannot repeat a wakeup during dispatch cooldown");
    await covered(now + hour + 40_000);
    assert.equal(await due(now + 2 * hour), null, "a completed review refreshes coverage");
    assert.deepEqual(await due(now + 2 * hour + 40_000), {focusSymbols: ["SOL"]});
    await db.execute("UPDATE positions SET symbol='SOL_USDT'");
    assert.deepEqual(await due(now + 3 * hour), {focusSymbols: ["SOL"]}, "normalize ledger symbols like portfolio capture");
    await db.execute({sql:"UPDATE positions SET intent_note=?",args:[JSON.stringify({manualProtection:{pauseAutoManage:true}})]});
    assert.equal(await due(now + 4 * hour), null, "manual protection paused automatic management");
    await db.execute("DELETE FROM system_config WHERE key LIKE 'decision-coverage:%'");
    await db.execute({sql:"UPDATE positions SET intent_note=NULL,opened_at=?",args:[new Date(now+4*hour).toISOString()]});
    assert.equal(await due(now + 5 * hour - 1), null, "without coverage, wait one gap after opening");
    assert.deepEqual(await due(now + 5 * hour), {focusSymbols:["SOL"]});
    await db.execute("UPDATE positions SET quantity=0");
    assert.equal(await due(now + 6 * hour), null, "closed positions are never reactivated");
    await db.execute("UPDATE positions SET quantity=0.7,position_uid='different-sol'");
    assert.equal(await due(now + 6 * hour), null, "a new holding of the same symbol has no inherited permissions");
  } finally {
    db.close();
  }
}

async function testPortfolioRedundantHoldThrottling() {
  const db = createClient({
    url: "file:" + join(mkdtempSync(join(tmpdir(), "p1-portfolio-hold-")), "test.db").replaceAll("\\", "/"),
  });
  try {
    await db.executeMultiple(CREATE_TABLES_SQL);
    await bootstrapSchema(db);
    const flatCloses = Array.from({ length: 80 }, () => 100);
    // Intact holding (2h held, +0.1R -> no profitControls actions, no candidates)
    const calmSnap = await buildPortfolioSnapshot(
      baseSnapshotInput({
        cycle: "201",
        holdings: [
          {
            ...baseSnapshotInput().holdings[0],
            mark: 100.3, // +0.1R, intact, no stopTargets, no profit/decay controls
            openedAtMs: now - 2 * hour,
          },
        ],
        markets: [
          makeMarket("BTC", flatCloses, 0.4),
          makeMarket("ETH", flatCloses, 0.4),
          makeMarket("SOL", flatCloses, 0.5),
        ],
      }),
    );
    assert.equal(calmSnap.candidates.length, 0);
    assert.equal(calmSnap.holdings[0].exitEvidence, "intact");

    let calls = 0;
    const res = await evaluatePortfolio(db, calmSnap, {
      now: () => now,
      assertCurrent: async () => {},
      complete: async () => {
        calls++;
        throw Error("must not call LLM on non-actionable intact HOLD cycle");
      },
      execute: async () => {
        throw Error("must not execute on skipped HOLD cycle");
      },
    });
    assert.equal(calls, 0);
    assert.equal(res.started, false);
    assert.equal(res.completed, true);
    assert.equal(res.reasonCode, "no_actionable_review");

    // Once the holding enters momentum decay, LLM MUST be called to evaluate close/reduce/hold!
    const decaySnap = await buildPortfolioSnapshot(baseSnapshotInput({ cycle: "202" }));
    assert.equal(decaySnap.candidates.length, 0);
    assert.equal(decaySnap.holdings[0].profitControls?.canDecayClose, true);
    let decayCalls = 0;
    const decayRes = await evaluatePortfolio(db, decaySnap, {
      now: () => now,
      assertCurrent: async () => {},
      complete: async () => {
        decayCalls++;
        return { text: JSON.stringify(baseline(decaySnap)), model: "fixture", usage: { tokens: 10 } };
      },
      execute: async () => ({ started: true, completed: true, reasonCode: "portfolio_review", message: "ok" }),
    });
    assert.equal(decayCalls, 1, "actionable decay holding must invoke LLM");
    assert.equal(decayRes.reasonCode, "portfolio_review");

    // Alert/funding cycles MUST still invoke LLM even if holding is intact.
    const alertSnap = await buildPortfolioSnapshot(
      baseSnapshotInput({
        cycle: "alert-203",
        holdings: [
          {
            ...baseSnapshotInput().holdings[0],
            mark: 100.3,
            openedAtMs: now - 2 * hour,
          },
        ],
        markets: [
          makeMarket("BTC", flatCloses, 0.4),
          makeMarket("ETH", flatCloses, 0.4),
          makeMarket("SOL", flatCloses, 0.5),
        ],
      }),
    );
    let alertCalls = 0;
    await evaluatePortfolio(db, alertSnap, {
      now: () => now,
      assertCurrent: async () => {},
      complete: async () => {
        alertCalls++;
        return { text: JSON.stringify(baseline(alertSnap)), model: "fixture", usage: { tokens: 10 } };
      },
      execute: async () => ({ started: true, completed: true, reasonCode: "portfolio_review", message: "ok" }),
    });
    assert.equal(alertCalls, 1, "alert-* cycle must not be throttled");
  } finally {
    db.close();
  }
}

function testXsecPassiveRetryRepricing() {
  const longTarget = { price: 100, side: "long" as const, stopLoss: 92, takeProfit: 118 };
  const freshLongQuote = { bid: 100.2, ask: 100.25, price: 100.22 };
  const longRetry = repriceXsecPassiveRetry(longTarget, freshLongQuote, 0.01, 2.0, 1);
  assert.ok(longRetry, "valid long passive backoff retry");
  assert.ok(longRetry.suggestedLimitPrice < freshLongQuote.bid, "long retry steps strictly below fresh bid");
  assert.ok(longRetry.suggestedLimitPrice < freshLongQuote.ask, "long retry never crosses ask");
  assert.ok(longRetry.stopLoss < longRetry.suggestedLimitPrice && longRetry.suggestedLimitPrice < longRetry.takeProfit);

  const shortTarget = { price: 200, side: "short" as const, stopLoss: 215, takeProfit: 170 };
  const freshShortQuote = { bid: 199.7, ask: 199.8, price: 199.75 };
  const shortRetry = repriceXsecPassiveRetry(shortTarget, freshShortQuote, 0.05, 2.0, 1);
  assert.ok(shortRetry, "valid short passive backoff retry");
  assert.ok(shortRetry.suggestedLimitPrice > freshShortQuote.ask, "short retry steps strictly above fresh ask");
  assert.ok(shortRetry.suggestedLimitPrice > freshShortQuote.bid, "short retry never crosses bid");
  assert.ok(shortRetry.takeProfit < shortRetry.suggestedLimitPrice && shortRetry.suggestedLimitPrice < shortRetry.stopLoss);

  // Reject out-of-bounds extraTicks or price outside protection bounds.
  assert.equal(repriceXsecPassiveRetry(longTarget, freshLongQuote, 0.01, 2.0, 0), null);
  assert.equal(repriceXsecPassiveRetry(longTarget, freshLongQuote, 0.01, 2.0, 4), null);
  assert.equal(repriceXsecPassiveRetry(longTarget, { bid: 91.5, ask: 91.6, price: 91.55 }, 0.01, 2.0, 1), null);
}

function testPaperDynamicDepthFloor() {
  const paperCfg = { execution: "paper" as const, minDepthUsdt: 100_000, marginUsdt: 135, leverage: 2 };
  assert.equal(effectiveQuantMinDepthUsdt(paperCfg, false), 100_000, "disabled flag preserves exact minDepthUsdt");
  assert.equal(effectiveQuantMinDepthUsdt(paperCfg, true, 725.123), 36_257, "use the rounded simulated order");
  assert.equal(effectiveQuantMinDepthUsdt(paperCfg, true, Number.NaN), 100_000);
  assert.equal(effectiveQuantMinDepthUsdt({...paperCfg, timeframe:"5m"}, true, 50), 100_000);
  assert.equal(effectiveQuantMinDepthUsdt({...paperCfg, minDepthUsdt:15_000}, true, 50), 15_000);
  assert.equal(effectiveQuantMinDepthUsdt(paperCfg, true), 30_000, "small paper notional (270U) floors at 30,000 USDT");
  assert.equal(
    effectiveQuantMinDepthUsdt({ ...paperCfg, marginUsdt: 500, leverage: 2 }, true),
    50_000,
    "1000U notional scales to 50x = 50,000 USDT",
  );
  assert.equal(
    effectiveQuantMinDepthUsdt({ ...paperCfg, marginUsdt: 2000, leverage: 2 }, true),
    100_000,
    "never exceeds configured minDepthUsdt",
  );
  assert.equal(
    effectiveQuantMinDepthUsdt({ ...paperCfg, execution: "live" }, true),
    100_000,
    "live execution ALWAYS enforces exact minDepthUsdt",
  );
  assert.equal(
    effectiveQuantMinDepthUsdt({ ...paperCfg, execution: "testnet" }, true),
    100_000,
    "testnet execution ALWAYS enforces exact minDepthUsdt",
  );
}

async function main() {
  await testPortfolioMomentumDecayGuard();
  await testPortfolioRedundantHoldThrottling();
  await testSkippedHoldReview("periodic");
  await testSkippedHoldReview("event");
  testXsecPassiveRetryRepricing();
  testPaperDynamicDepthFloor();
  console.log("p1PortfolioXsecAndPaperDepth.test.ts PASS");
}

await main();
