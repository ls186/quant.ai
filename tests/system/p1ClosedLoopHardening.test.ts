import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { initQuantStorage } from "../../src/quant/storage";
import { initPortfolio } from "../../src/portfolio/store";
import { evaluateCounterfactualChoice, saveCounterfactualCase } from "../../src/portfolio/counterfactualCases";
import { buildRecentPerformanceFeedback, runPortfolioAdaptationCycle } from "../../src/portfolio/adaptation";
import { classifyTokenizedStockSession, isNyseHoliday } from "../../src/services/tokenizedStockContractSession";
import { runTokenizedStockContractDecisionOnce } from "../../src/scheduler/tokenizedStockContractLoop";

const tmp = mkdtempSync(join(tmpdir(), "p1-closed-loop-"));

try {
  // 1. NYSE holidays globally return closed session (including 2026-12-25 and post-2028)
  {
    assert.equal(isNyseHoliday("2026-12-25"), true);
    assert.equal(isNyseHoliday("2029-12-25"), true);
    // 2026-12-25 11:00 ET (16:00 UTC) is Friday Christmas -> must be closed, NOT regular!
    const xmas = classifyTokenizedStockSession(new Date("2026-12-25T16:00:00.000Z"));
    assert.equal(xmas.session, "closed");
    // 2026-12-23 11:00 ET (16:00 UTC) is Wednesday non-holiday -> regular
    const normalDay = classifyTokenizedStockSession(new Date("2026-12-23T16:00:00.000Z"));
    assert.equal(normalDay.session, "regular");
  }

  // 2. Non-Binance exchange gracefully skips US Equity loop at top-level capability check
  {
    const prevExchange = process.env.EXCHANGE;
    try {
      process.env.EXCHANGE = "okx";
      const res = await runTokenizedStockContractDecisionOnce("scheduled");
      assert.equal(res.status, "skipped");
      assert.equal(res.reasonCode, "disabled");
      assert.ok(res.message.includes("okx"));
    } finally {
      if (prevExchange === undefined) delete process.env.EXCHANGE;
      else process.env.EXCHANGE = prevExchange;
    }
  }

  // 3. IOC select counterfactual computes non-null executionDeltaR when makerPrice exists
  {
    const baseAsOf = Date.parse("2026-12-20T00:00:00.000Z");
    const snap: any = {
      version: 1,
      snapshotId: "snap-ioc-delta",
      environment: "binance:testnet:test",
      epoch: "ep-1",
      cycle: "c-1",
      asOf: baseAsOf,
      expiresAt: baseAsOf + 90_000,
      policy: { costBps: 20, fallbackTpR: 3 },
      universe: [{ symbol: "SOL", return4h: 0.015, return24h: 0.03, relStrength24h: 0.01, funding: 0.0001, atrPct: 0.02, rsi14: 55 }],
      candidates: [{
        id: "cand-1",
        quote: { symbol: "SOL", side: "long", entry: 100, stop: 95, spreadBps: 2 },
        makerPrice: 99.5,
        facts: { return4h: 0.015, return24h: 0.03, relStrength24h: 0.01, funding: 0.0001, atrPct: 0.02, rsi14: 55 },
      }],
    };
    const proposal: any = {
      version: 1,
      snapshotId: "snap-ioc-delta",
      stance: "normal",
      choices: [{ candidateId: "cand-1", action: "select", execution: "ioc", reasonCode: "relative_strength", rationale: "test" }],
    };
    // Dip touches makerPrice 99.5 then rallies to TP -> GTX earns more than IOC
    const futureCandles = [
      { open: 100, high: 100.2, low: 99.3, close: 100.1, timestampMs: baseAsOf + 3600_000 },
      { open: 100.1, high: 118, low: 100, close: 117, timestampMs: baseAsOf + 7200_000 },
    ];
    const rec = evaluateCounterfactualChoice({
      snapshot: snap,
      proposal,
      candidateId: "cand-1",
      rulePick: true,
      futureCandles,
    });
    assert.ok(rec, "must produce counterfactual record");
    assert.equal(rec!.execution, "ioc");
    assert.ok(rec!.executionDeltaR !== null && rec!.executionDeltaR > 0, `expected positive executionDeltaR on IOC select, got ${rec!.executionDeltaR}`);
  }

  // 4. Adaptation: mixed +08:00 / UTC timestamps in buildRecentPerformanceFeedback + non-select wait/reject do NOT dilute shadowEvaluations
  {
    const db = createClient({ url: "file:" + join(tmp, "adapt.db") });
    await db.executeMultiple(CREATE_TABLES_SQL);
    await initQuantStorage(db);
    await initPortfolio(db);
    const env = "binance:testnet:p1-adapt";
    const asOf = Date.parse("2026-12-25T03:00:00.000Z"); // 2026-12-25 11:00 +08:00
    // Insert a cycle + settled select action + trade closed 1 hour ago in +08:00 format (10:00+08:00 = 02:00Z)
    await db.execute({
      sql: "INSERT INTO ai_portfolio_cycles(id,environment,epoch,cycle,mode,as_of,expires,snapshot,status,updated) VALUES('cy-tz',?,'ep1','1','execute',?,?,?,'settled',?)",
      args: [env, asOf - 7200_000, asOf - 7100_000, "{}", asOf - 7200_000],
    });
    await db.execute({
      sql: "INSERT INTO ai_portfolio_actions(cycle_id,target,action,decision,status,receipt,updated) VALUES('cy-tz','candidate:1','select','{}','settled',?,?)",
      args: [JSON.stringify({ uid: "BNB-tz-1" }), asOf - 7200_000],
    });
    await db.execute({
      sql: "INSERT INTO trades(order_id,symbol,position_uid,side,type,price,quantity,leverage,pnl,fee,timestamp,status) VALUES('o-1','BNB','BNB-tz-1','long','open',460,1,2,NULL,0.1,'2026-12-25T01:00:00.000Z','filled')",
    });
    // Closed at 10:00 +08:00 (= 02:00Z, strictly < asOf 03:00Z). Lexical comparison against '2026-12-25T03:00:00.000Z' would wrongly exclude it!
    await db.execute({
      sql: "INSERT INTO trades(order_id,symbol,position_uid,side,type,price,quantity,leverage,pnl,fee,timestamp,status) VALUES('c-1','BNB','BNB-tz-1','long','close',470,1,2,9.8,0.1,'2026-12-25T10:00:00+08:00','filled')",
    });
    const fb = await buildRecentPerformanceFeedback(db, env, asOf, 14);
    assert.equal(fb.realClosedTrades.count, 1, "must include +08:00 close trade within UTC window");
    assert.ok(Math.abs(fb.realClosedTrades.netPnlUsdt - 9.8) < 1e-6);

    // Verify wait/reject zero samples do NOT inflate shadowEvaluations
    const DAY = 86_400_000;
    const HOUR = 3_600_000;
    for (let i = 0; i < 20; i++) {
      await saveCounterfactualCase(
        db,
        {
          id: `seed-sel-${i}`,
          environment: env,
          cycleId: `cy-seed-${i}`,
          symbol: "ETH",
          side: "long",
          mode: "execute",
          asOf: asOf - 6 * DAY + i * 4 * HOUR,
          settledAt: asOf - 5 * DAY + i * 4 * HOUR,
          action: "select",
          execution: "ioc",
          reasonCode: "relative_strength",
          stance: "normal",
          rationale: "seed",
          deltaR: 0.1,
          actionR: 0.1,
          counterfactualR: 0,
          executionDeltaR: 0.4,
          mfeR: 1.5,
          maeR: -0.5,
          horizonBars: 24,
          features: { "market.return4h": 0.02 },
          archived: false,
        },
        asOf - DAY,
      );
    }
    const created = await runPortfolioAdaptationCycle(db, { environment: env, now: asOf - DAY });
    assert.equal(created.action, "challenger_created");
    assert.ok(created.state.challenger, "challenger should be created");

    // Add 15 wait/reject candidates settled AFTER challenger creation -> must NOT advance shadowEvaluations
    for (let i = 0; i < 15; i++) {
      await saveCounterfactualCase(
        db,
        {
          id: `oos-wait-${i}`,
          environment: env,
          cycleId: `cy-wait-${i}`,
          symbol: "SOL",
          side: "long",
          mode: "execute",
          asOf: asOf - 20 * HOUR + i * 1000,
          settledAt: asOf - 10 * HOUR + i * 1000,
          action: i % 2 === 0 ? "wait" : "reject",
          execution: null,
          reasonCode: "insufficient_evidence",
          stance: "normal",
          rationale: "wait",
          deltaR: 0.2,
          actionR: 0,
          counterfactualR: -0.2,
          executionDeltaR: null,
          mfeR: 0.5,
          maeR: -0.8,
          horizonBars: 24,
          features: { "market.return4h": 0.01 },
          archived: false,
        },
        asOf,
      );
    }
    const afterWaits = await runPortfolioAdaptationCycle(db, { environment: env, now: asOf });
    assert.equal(afterWaits.state.challenger?.shadowEvaluations, 0, "wait/reject zero samples must NOT inflate shadowEvaluations");
    db.close();
  }

  console.log("PASS p1ClosedLoopHardening: all 4 P1 closed-loop suites verified");
} finally {
  try {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {}
}
