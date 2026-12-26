import "./helpers/offlineTrading.mjs";
import "./helpers/verifiedBinance";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { initQuantStorage } from "../../src/quant/storage";
import { initPortfolio, claimCycle, recordPlan } from "../../src/portfolio/store";
import { buildPortfolioSnapshot, type Market } from "../../src/portfolio/snapshot";
import { adjudicate, baseline } from "../../src/portfolio/planner";
import { executePortfolio } from "../../src/portfolio/executor";
import { exitPermission, readBook } from "../../src/portfolio/capture";
import { ensureNativeProtection } from "../../src/services/nativeProtection";
import { getAccountHalt, latchAccountHalt } from "../../src/services/accountSafety";
import { clearProtectedAccountHaltAfterManualReconciliation } from "../../src/services/protectedHaltRecovery";
import { dispatchContext, positionFingerprint } from "../../src/services/decisionDispatch";
import { bindRuntimeOwner, quantEnvironment } from "../../src/quant/environment";
import { effectiveLocalStopPrice, readSoftStopLoss, writeTightenedSoftStopNote } from "../../src/quant/softStop";
import { effectiveProfileMaxMarginPercent, clampMarginForPositionProfile } from "../../src/utils/positionProfiles";
import { normalizeExchangeOpenOrders } from "../../src/utils/openOrdersFormat";
import { loadQuantStrategyHealth } from "../../src/quant/strategyHealth";
import { mockNativeStops } from "./helpers/protectiveStops";
import { positionExposure } from "../../src/services/positionExposure";

process.env.TRADING_ACCOUNT_ID = "offline-p0SafetyHardening";
const tmp = mkdtempSync(join(tmpdir(), "p0-safety-hardening-"));

try {
  // 1. Soft-stop layering helper invariants
  {
    const note1 = writeTightenedSoftStopNote("", "long", 462, "portfolio_tighten_breakeven");
    assert.equal(readSoftStopLoss(note1), 462);
    assert.equal(effectiveLocalStopPrice("long", 452.48, note1), 462);
    // Monotonic tightening only: never relax soft stop
    const note2 = writeTightenedSoftStopNote(note1, "long", 458, "should_not_relax");
    assert.equal(readSoftStopLoss(note2), 462);
    // Short side takes lower stop
    const sNote = writeTightenedSoftStopNote('{"manualProtection":{"stopLoss":105}}', "short", 99.5, "4h_trail");
    assert.equal(effectiveLocalStopPrice("short", 105, sNote), 99.5);
    // Never mutate manualProtection.stopLoss
    assert.equal(JSON.parse(sNote).manualProtection.stopLoss, 105);
  }

  // 2. Scalp low-leverage 38% margin cap must NOT blow up on large accounts
  {
    // 5000U account at 2x quant scalp: base 8% = 400U margin >= 110/2 = 55U -> strictly 8% (400U)
    assert.equal(effectiveProfileMaxMarginPercent("scalp", 2, true, 5000), 0.08);
    assert.equal(clampMarginForPositionProfile(1000, "scalp", 5000, 2, true), 400);
    // 200U small account at 2x quant scalp: needs 55U margin = 27.5% to clear 110U BTC min notional
    const smallPct = effectiveProfileMaxMarginPercent("scalp", 2, true, 200);
    assert.ok(Math.abs(smallPct - 55 / 200) < 1e-9, `expected 0.275, got ${smallPct}`);
    const clampedSmall = clampMarginForPositionProfile(100, "scalp", 200, 2, true);
    assert.ok(Math.abs(clampedSmall - 55) < 1e-9, `expected ~55, got ${clampedSmall}`);
  }

  // 3. openOrdersFormat respects OKX/Gate quantoMultiplier for notional
  {
    const okxOrders = normalizeExchangeOpenOrders(
      [{ id: "o1", contract: "BTC_USDT", size: 10, price: 60000, side: "buy", ctVal: 0.01 }],
    );
    assert.equal(okxOrders[0].notional, 6000);
    const gateOrders = normalizeExchangeOpenOrders(
      [{ id: "g1", contract: "BTC_USDT", size: 100, price: 60000, side: "buy" }],
      [],
      { BTC_USDT: 0.0001 },
    );
    assert.equal(gateOrders[0].notional, 600);
  }

  // 4. Portfolio exitPermission is decoupled from legacy TRADING_STRATEGY
  {
    const prev = process.env.TRADING_STRATEGY;
    try {
      process.env.TRADING_STRATEGY = "swing-trend";
      const perm = await exitPermission();
      assert.equal(perm.allowed, true);
    } finally {
      if (prev === undefined) delete process.env.TRADING_STRATEGY;
      else process.env.TRADING_STRATEGY = prev;
    }
  }

  // 5. loadQuantStrategyHealth uses real closed trades in testnet/live even if paper table is empty
  {
    const db = createClient({ url: "file:" + join(tmp, "health.db") });
    await db.executeMultiple(CREATE_TABLES_SQL);
    await bindRuntimeOwner(db);
    await initQuantStorage(db);
    for (let i = 0; i < 30; i++) {
      const uid = `SYRUP-short-scalp-${i}`;
      await db.execute({
        sql: `INSERT INTO trades(order_id,symbol,position_uid,time_horizon,risk_profile,side,type,price,quantity,leverage,pnl,fee,timestamp,status,order_source,opened_strategy)
              VALUES(?,'SYRUP',?,'scalp','scalp','short','open',0.07,1000,2,NULL,0.05,'2026-12-24T00:00:00.000Z','filled','scanner','multi_quant:range_reversion:v2')`,
        args: [`open-${i}`, uid],
      });
      await db.execute({
        sql: `INSERT INTO trades(order_id,symbol,position_uid,time_horizon,risk_profile,side,type,price,quantity,leverage,pnl,fee,timestamp,status,order_source,opened_strategy)
              VALUES(?,'SYRUP',?,'scalp','scalp','short','close',0.071,1000,2,-1.5,0.05,'2026-12-24T00:10:00.000Z','filled',NULL,NULL)`,
        args: [`close-${i}`, uid],
      });
    }
    const paperHealth = await loadQuantStrategyHealth(db, "range_reversion", undefined, "paper");
    assert.equal(paperHealth.scale, 1);
    const liveHealth = await loadQuantStrategyHealth(db, "range_reversion", undefined, "testnet");
    assert.equal(liveHealth.scale, 0, "30 consecutive real losses must pause strategy");
    assert.equal(liveHealth.trades, 30);
    db.close();
  }

  // 6. Binance (no amendProtectiveStop) AI Portfolio tighten_stop uses soft-stop layering without latching accountHalt
  {
    Object.assign(process.env, { EXCHANGE: "binance", BINANCE_API_KEY: "offline-p0", BINANCE_USE_TESTNET: "true" });
    const db = createClient({ url: "file:" + join(tmp, "portfolio-soft.db") });
    await db.executeMultiple(CREATE_TABLES_SQL);
    await bindRuntimeOwner(db);
    await initQuantStorage(db);
    await initPortfolio(db);
    const env = quantEnvironment();
    const uid = "BNB-long-medium_term-1001";
    const now = Date.now();
    const hour = 3600_000;
    await db.execute({
      sql: `INSERT INTO positions(position_uid,exchange,symbol,side,quantity,entry_price,current_price,liquidation_price,unrealized_pnl,leverage,stop_loss,entry_order_id,opened_at,risk_profile,time_horizon,source,opened_strategy)
            VALUES(?,'binance','BNB','long',0.1,460,476,0,1.6,2,452,'1001',?,'medium_term','medium_term','llm','portfolio')`,
      args: [uid, new Date(now - 3 * hour).toISOString()],
    });
    await db.execute({
      sql: `INSERT INTO trades(order_id,symbol,position_uid,time_horizon,risk_profile,side,type,price,quantity,leverage,fee,timestamp,status,order_source,opened_strategy)
            VALUES('1001','BNB',?,'medium_term','medium_term','long','open',460,0.1,2,0.01,?,'filled','llm','portfolio')`,
      args: [uid, new Date(now - 3 * hour).toISOString()],
    });
    await db.execute({
      sql: `INSERT INTO ai_position_theses(environment,uid,revision,cycle_id,thesis,created) VALUES(?,?,1,'cycle-seed',?,?)`,
      args: [env.id, uid, JSON.stringify({ id: "t-bnb", invalidAt: 452, expires: now + 24 * hour, reason: "trend", exitPermission: await exitPermission() }), now - 3 * hour],
    });
    const stops = mockNativeStops("stop-bnb-1");
    // Crucially: NO amendProtectiveStop (matching real BinanceClient)
    const client: any = {
      ...stops,
      getPositions: async () => [{
        contract: "BNB_USDT", size: "0.1", positionSide: "LONG", entryPrice: "460", markPrice: "476", leverage: "2",
        exposure: positionExposure("binance", 0.1, { symbol: "BNBUSDT", markPrice: "476", leverage: "2" }),
      }],
      getFuturesAccount: async () => ({ total: 5000, available: 4900, unrealisedPnl: 1.6 }),
      getContractInfo: async () => ({ quantoMultiplier: 1, lotSize: 0.01, orderSizeMin: 0.01, orderSizeMax: 10000, minNotional: 5, priceTick: 0.01 }),
      getOrderBook: async () => ({ bids: [{ p: "475.99", s: "500" }], asks: [{ p: "476.01", s: "500" }], exchangeTimestamp: Date.now() }),
      getFuturesTicker: async () => ({ last: "476", markPrice: "476" }),
      getPendingOrderRisk: async () => [],
    };
    await ensureNativeProtection(db, client);
    const row = (await db.execute({ sql: "SELECT * FROM positions WHERE position_uid=?", args: [uid] })).rows[0];
    const makeHourly = (base: number) => {
      const start = Math.floor(now / hour) * hour - 80 * hour;
      return Array.from({ length: 80 }, (_, i) => {
        const o = base * (0.92 + 0.001 * i);
        const c = base * (0.92 + 0.001 * (i + 1));
        return { t: Math.floor((start + i * hour) / 1000), o, h: Math.max(o, c) * 1.004, l: Math.min(o, c) * 0.996, c, v: 5000 };
      });
    };
    const mk = (symbol: string, last: number): Market => ({
      symbol, hourly: makeHourly(last), observedAt: now - 1000, bid: last * 0.9999, ask: last * 1.0001,
      buyCapacity: 100000, sellCapacity: 100000, tick: 0.01, step: 0.01, min: 0.01, max: 10000, multiplier: 1, minNotional: 5,
      funding: 0.0001, openInterest: 1e7,
    });
    const policy = {
      mode: "execute" as const, resting: true, controlledA: true, waitRecheck: true, trigger: "periodic" as const,
      riskPercent: 1, costBps: 14, maxSpreadBps: 10, tradeLoss: 50, accountLoss: 200, aiLoss: 100, dailyLoss: 200,
      groupLoss: 100, strategyLoss: 100, grossLimit: 10000, sideLimit: 6000, symbolLimit: 3000, marginLimit: 1000, leverage: 2, ttlSeconds: 90,
    };
    await db.execute({
      sql: "INSERT OR REPLACE INTO system_config(key,value,updated_at) VALUES('runtime:AI_PORTFOLIO',?,?)",
      args: [JSON.stringify({ epoch: "ep-soft", policy, environment: env.id }), new Date(now).toISOString()],
    });
    await db.execute({
      sql: "INSERT OR REPLACE INTO system_config(key,value,updated_at) VALUES('operation_mode','trading_loop',?),('runtime:TRADING_LOOPS_ENABLED','true',?)",
      args: [new Date(now).toISOString(), new Date(now).toISOString()],
    });
    const snap = await buildPortfolioSnapshot({
      environment: env.id, epoch: "ep-soft", cycle: "301", asOf: now, policy,
      account: { equity: 5000, available: 4900, warn: false, blockNew: false, remainingLoss: 500, aiMaxPositions: 3, aiLeverage: 2, totalPositions: 1, maxPositions: 5, dailyLoss: 0 },
      allowed: ["BTC", "ETH", "BNB"],
      holdings: [{
        uid, symbol: "BNB", owner: "ai", side: "long", strategy: "portfolio", quantity: 0.1, entry: 460, mark: 476, stop: 452,
        leverage: 2, addCount: 0, risk: 0.8, notional: 47.6, protected: true, fingerprint: positionFingerprint(row),
        profile: "medium_term", canExit: true, openedAtMs: now - 3 * hour,
        thesis: { id: "t-bnb", invalidAt: 452, expires: now + 24 * hour, reason: "trend" },
      }],
      orders: [], markets: [mk("BTC", 64000), mk("ETH", 2000), mk("BNB", 476)], blocks: [], events: [],
      exitPermission: await exitPermission(),
    });
    const plan = {
      version: 1 as const, snapshotId: snap.snapshotId, stance: "normal" as const, evidenceIds: ["account"],
      reviews: [{ positionUid: uid, action: "tighten_stop" as const, thesis: "intact" as const, evidenceIds: [`position-${uid}`], stopTier: "breakeven" as const }],
      choices: snap.candidates.map(c => ({ candidateId: c.id, action: "reject" as const, reasonCode: "risk" as const })),
      preferred: "keep", nextReviewRuleId: "periodic",
    };
    const verdict = adjudicate(snap, plan, now);
    await claimCycle(db, snap, baseline(snap));
    await recordPlan(db, snap, verdict, "test-model", {}, now);
    const out = await dispatchContext.run(
      { valid: true, leaseOwner: "test", positions: [row], job: { sources: ["periodic"], symbol: "ALL", environment: env.id, options: { dispatchKind: "portfolio", epoch: "ep-soft", cycle: "301" } } as any } as any,
      () => executePortfolio(db, client, snap, verdict, async () => {}, () => ({
        status: "verified", basis: "binance_testnet", observedAt: new Date().toISOString(), currentEquity: 5000, warn: false, blockNew: false, remainingLossCapacity: 500,
      })),
    );
    assert.equal(out.completed, true);
    assert.equal(await getAccountHalt(db), null, "Soft-stop tightening on Binance must NEVER latch accountHalt");
    const updatedRow = (await db.execute({ sql: "SELECT stop_loss, intent_note FROM positions WHERE position_uid=?", args: [uid] })).rows[0];
    assert.equal(Number(updatedRow.stop_loss), 452, "Native stop anchor must stay untouched at 452");
    assert.ok((readSoftStopLoss(updatedRow.intent_note) ?? 0) > 460, "Soft stop must be tightened above entry");
    // Next ensureNativeProtection must still succeed cleanly with zero errors
    await ensureNativeProtection(db, client);
    assert.equal(await getAccountHalt(db), null);
    // And readBook reflects effective tightened stop while staying protected
    const book = await readBook(db, client, env.id, policy, Date.now());
    const h = book.holdings.find(x => x.uid === uid)!;
    assert.equal(h.protected, true);
    assert.ok((h.stop ?? 0) > 460);
    db.close();
  }

  // 7. OKX native TP (kind='trigger') passes manual protected halt recovery + failureRevision CAS blocks concurrent fault
  {
    const db = createClient({ url: "file:" + join(tmp, "okx-trigger-recovery.db") });
    await db.executeMultiple(CREATE_TABLES_SQL);
    await bindRuntimeOwner(db);
    await initQuantStorage(db);
    const env = quantEnvironment();
    await db.execute({
      sql: `INSERT INTO positions(position_uid,exchange,symbol,side,quantity,entry_price,current_price,liquidation_price,unrealized_pnl,leverage,stop_loss,entry_order_id,opened_at,risk_profile,time_horizon,source,opened_strategy)
            VALUES('p-okx-1',?,'ETH','long',1,2000,2050,0,50,2,1940,'e-1','2026-12-24T00:00:00.000Z','medium_term','medium_term','llm','portfolio')`,
      args: [env.exchange],
    });
    const nowIso = new Date().toISOString();
    await db.execute({
      sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)",
      args: ["safety:native_stop:ETH_USDT:long", JSON.stringify({ environment: env.id, contract: "ETH_USDT", side: "long", id: "sl-1", price: 1940 }), nowIso],
    });
    await db.execute({
      sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)",
      args: ["safety:native_tp:ETH_USDT:long", JSON.stringify({ environment: env.id, contract: "ETH_USDT", side: "long", id: "tp-1", price: 2200 }), nowIso],
    });
    await db.execute({
      sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)",
      args: ["safety:native_protection_failure", JSON.stringify({ failureRevision: 1 }), nowIso],
    });
    const halt = await latchAccountHalt(db, "native_stop_verification_failed", false);
    let bumpFailureOnSecondRead = false;
    let orderReads = 0;
    const client: any = {
      getPositions: async () => [{ contract: "ETH_USDT", size: 1, positionSide: "LONG", entryPrice: 2000, markPrice: 2050, leverage: 2 }],
      getOpenOrders: async () => [],
      getContractInfo: async () => ({ priceTick: 0.01, quantoMultiplier: 1 }),
      getFuturesAccount: async () => ({ total: 5000, available: 4500, unrealisedPnl: 50 }),
      getProtectiveStop: async () => ({ id: "sl-1", contract: "ETH_USDT", side: "long", active: true, triggerPrice: 1940, closeAll: true, reduceOnly: true, markPrice: true, stopMarket: true, expiresAt: null }),
      getPendingOrderRisk: async () => {
        orderReads++;
        if (bumpFailureOnSecondRead && orderReads === 2) {
          await db.execute({
            sql: "UPDATE system_config SET value=? WHERE key='safety:native_protection_failure'",
            args: [JSON.stringify({ failureRevision: 2 })],
          });
        }
        return [
          { id: "sl-1", contract: "ETH_USDT", kind: "conditional", reduceOnly: true },
          { id: "tp-1", contract: "ETH_USDT", kind: "trigger", reduceOnly: true },
        ];
      },
    };
    // 7a. Concurrent failureRevision bump during verification must reject clear via CAS
    bumpFailureOnSecondRead = true;
    await assert.rejects(
      clearProtectedAccountHaltAfterManualReconciliation(db, client, halt),
      /熔断或故障版本发生变化/,
    );
    assert.ok(await getAccountHalt(db), "Halt must remain active after concurrent failureRevision bump");

    // 7b. Clean run with OKX kind='trigger' native TP succeeds
    bumpFailureOnSecondRead = false;
    orderReads = 0;
    const recovered = await clearProtectedAccountHaltAfterManualReconciliation(db, client, halt);
    assert.equal(recovered.positions, 1);
    assert.equal(await getAccountHalt(db), null);
    db.close();
  }

  console.log("PASS p0SafetyHardening: all 7 P0 regression suites verified");
} finally {
  try {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {}
}
