import "./helpers/offlineTrading.mjs";
import "./helpers/verifiedBinance";
import {quantDb} from "../../src/quant/storage";
import {assertWinningAdd} from "../../src/portfolio/autonomy";
import type { InStatement, InArgs } from "@libsql/client";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { initQuantStorage } from "../../src/quant/storage";
import { initPortfolio, claimCycle, recordPlan } from "../../src/portfolio/store";
import { buildPortfolioSnapshot, type Holding, type Market } from "../../src/portfolio/snapshot";
import { adjudicate, baseline } from "../../src/portfolio/planner";
import { executePortfolio } from "../../src/portfolio/executor";
import { ensureNativeProtection } from "../../src/services/nativeProtection";
import { dispatchContext, positionFingerprint, saveDispatchConfig } from "../../src/services/decisionDispatch";
import { bindQuantEnvironment, quantEnvironment } from "../../src/quant/environment";
import { clearRuntimeConfigOverrides, setRuntimeConfigOverrides } from "../../src/utils/runtimeConfig";
import { mockNativeStops } from "./helpers/protectiveStops";

Object.assign(process.env, {
  EXCHANGE: "binance",
  BINANCE_API_KEY: "offline-autonomy-test",
  BINANCE_USE_TESTNET: "true",
  TRADING_STRATEGY: "ai-autonomous",
});

await quantDb.executeMultiple(CREATE_TABLES_SQL);
process.env.TRADING_SYMBOLS="SOL";
const short={entry:100,side:"short",stop:105} as const;
assertWinningAdd(short,94.99,95);
assert.throws(()=>assertWinningAdd(short,94.99,95,1.4),/add_profit_below_threshold/);
assertWinningAdd(short,92.99,93,1.4);
assert.throws(()=>assertWinningAdd(short,94.99,95.001),/add_profit_below_1r/);
assert.throws(()=>assertWinningAdd(short,0,94),/price_changed/);
const hour = 3600_000;
const now = Date.now();

function makeHourly(basePrice: number, driftPerBar: number, count = 80, asOf = now) {
  const start = Math.floor(asOf / hour) * hour - count * hour;
  return Array.from({ length: count }, (_, i) => {
    const o = basePrice * (1 + driftPerBar * i);
    const c = basePrice * (1 + driftPerBar * (i + 1));
    const hi = Math.max(o, c) * 1.004;
    const lo = Math.min(o, c) * 0.996;
    return { t: Math.floor((start + i * hour) / 1000), o, h: hi, l: lo, c, v: 5000 };
  });
}

function makeMarket(symbol: string, last: number, drift = 0.001, asOf = now): Market {
  const hourly = makeHourly(last / (1 + drift * 80), drift, 80, asOf);
  return {
    symbol,
    hourly,
    observedAt: asOf - 1000,
    bid: last * 0.9999,
    ask: last * 1.0001,
    buyCapacity: 100_000,
    sellCapacity: 100_000,
    tick: 0.01,
    step: 0.1,
    min: 0.1,
    max: 10_000,
    multiplier: 1,
    minNotional: 5,
    funding: 0.0001,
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

function makeAccount(held: number, asOf = now) {
  return {
    basis: "exchange_equity" as const,
    asOf: asOf - 1000,
    equity: 5000,
    wallet: 5000,
    available: 4000,
    dailyLoss: 0,
    remainingLoss: 500,
    blocked: false,
    warn: false,
    maxPositions: 5,
    aiSlots: 3,
    aiLeverage: 2,
    held,
    reserved: 0,
    aiHeld: held,
    aiReserved: 0,
  };
}

// 1. Snapshot profitControls & Adjudication guardrails (profitable vs losing vs high-profit)
{
  // SOL long: entry 100, stop 95 (1R = 5), mark 108 (+1.6R)
  const solHolding: Holding = {
    uid: "SOL-long-1",
    symbol: "SOL",
    owner: "ai",
    side: "long",
    strategy: "portfolio",
    quantity: 4,
    entry: 100,
    mark: 108,
    stop: 95,
    leverage: 2,
    addCount: 0,
    risk: 22,
    notional: 432,
    protected: true,
    fingerprint: "fp-sol",
    profile: "medium_term",
    canExit: true,
    openedAtMs: now - 3 * hour,
    thesis: { id: "t-sol", invalidAt: 95, expires: now + 24 * hour, reason: "trend" },
  };
  // ETH long: entry 2000, stop 1950 (1R = 50), mark 1980 (-0.4R, losing!)
  const ethHolding: Holding = {
    uid: "ETH-long-1",
    symbol: "ETH",
    owner: "ai",
    side: "long",
    strategy: "portfolio",
    quantity: 0.2,
    entry: 2000,
    mark: 1980,
    stop: 1950,
    leverage: 2,
    addCount: 0,
    risk: 11,
    notional: 396,
    protected: true,
    fingerprint: "fp-eth",
    profile: "medium_term",
    canExit: true,
    openedAtMs: now - 3 * hour,
    thesis: { id: "t-eth", invalidAt: 1950, expires: now + 24 * hour, reason: "trend" },
  };
  // BTC long: entry 60000, stop 58000 (1R = 2000), mark 64200 (+2.1R, high profit!)
  const btcHolding: Holding = {
    uid: "BTC-long-1",
    symbol: "BTC",
    owner: "ai",
    side: "long",
    strategy: "portfolio",
    quantity: 0.01,
    entry: 60000,
    mark: 64200,
    stop: 58000,
    leverage: 2,
    addCount: 2, // already hit maxLayers=2 -> addOption MUST be omitted!
    risk: 22,
    notional: 642,
    protected: true,
    fingerprint: "fp-btc",
    profile: "medium_term",
    canExit: true,
    openedAtMs: now - 6 * hour,
    thesis: { id: "t-btc", invalidAt: 58000, expires: now + 24 * hour, reason: "trend" },
  };

  const snap = await buildPortfolioSnapshot({
    environment: quantEnvironment().id,
    epoch: "ep-1",
    cycle: "100",
    asOf: now,
    policy: basePolicy,
    account: makeAccount(3),
    allowed: ["BTC", "ETH", "SOL"],
    holdings: [solHolding, ethHolding, btcHolding],
    orders: [],
    markets: [
      makeMarket("BTC", 64200, 0.0015),
      makeMarket("ETH", 1980, -0.0002),
      makeMarket("SOL", 108, 0.0015),
    ],
    blocks: [],
    events: [],
    exitPermission: { strategy: "ai-autonomous", allowed: true },
  });

  for (const [mark,reduce,close] of [[104.999,false,false],[105,true,false],[108.999,true,false],[109,true,true]] as const) {
    const edge=await buildPortfolioSnapshot({environment:quantEnvironment().id,epoch:"ep-1",cycle:"edge",asOf:now,
      policy:basePolicy,account:makeAccount(1),allowed:["BTC","ETH","SOL"],holdings:[{...solHolding,mark}],
      orders:[],markets:[makeMarket("BTC",64200),makeMarket("ETH",1980),makeMarket("SOL",mark)],
      blocks:[],events:[],exitPermission:{strategy:"ai-autonomous",allowed:true}});
    const controls=edge.holdings[0].profitControls!;
    assert.equal(controls.canProfitReduce,reduce);
    assert.equal(controls.canProfitClose,close);
    if (!reduce) assert(!controls.addOption);
  }
  const sol = snap.holdings.find((h) => h.symbol === "SOL")!;
  const eth = snap.holdings.find((h) => h.symbol === "ETH")!;
  const btc = snap.holdings.find((h) => h.symbol === "BTC")!;

  assert.equal(sol.profitControls?.unrealizedR, 1.6);
  assert.equal(sol.profitControls?.canProfitReduce, true);
  assert.equal(sol.profitControls?.canProfitClose, false);
  assert(sol.profitControls?.stopTargets.some((t) => t.tier === "breakeven"));
  assert(sol.profitControls?.stopTargets.some((t) => t.tier === "lock_0_5r"));
  assert(sol.profitControls?.addOption?.scales.quarter);
  assert(sol.profitControls?.addOption?.scales.half);
  assert(sol.profitControls!.addOption!.newStop > 100, "add newStop must be >= breakeven");

  // Losing position: NO profit reduce, NO profit close, NO stop targets, NO averaging down!
  assert.equal(eth.profitControls?.unrealizedR, -0.4);
  assert.equal(eth.profitControls?.canProfitReduce, false);
  assert.equal(eth.profitControls?.canProfitClose, false);
  assert.equal(eth.profitControls?.stopTargets.length, 0);
  assert.equal(eth.profitControls?.addOption, undefined);

  // High profit +2.1R with addCount=2: canProfitClose=true, lock_1r available, addOption blocked by maxLayers!
  assert.equal(btc.profitControls?.unrealizedR, 2.1);
  assert.equal(btc.profitControls?.canProfitClose, true);
  assert(btc.profitControls?.stopTargets.some((t) => t.tier === "lock_1r"));
  assert.equal(btc.profitControls?.addOption, undefined);

  const mkPlan = (overrides: Record<string, any>, stance: "normal" | "defensive" = "normal") => ({
    version: 1 as const,
    snapshotId: snap.snapshotId,
    stance,
    evidenceIds: ["account"],
    reviews: snap.holdings.map((h) => ({
      positionUid: h.uid,
      action: "hold" as const,
      thesis: h.exitEvidence as any,
      evidenceIds: [h.evidenceId],
      ...(overrides[h.symbol] || {}),
    })),
    choices: [],
    preferred: "keep",
    nextReviewRuleId: "periodic",
  });

  // Hold snapshot time fixed so only the quote crosses the inclusive freshness limit.
  for (const age of [30_000, 30_001]) {
    const sample = await buildPortfolioSnapshot({
      environment: quantEnvironment().id, epoch: "ep-1", cycle: "age-" + age, asOf: now,
      policy: basePolicy, account: makeAccount(1), allowed: ["SOL"], holdings: [solHolding], orders: [],
      markets: [{ ...makeMarket("SOL", 108), observedAt: now - age }], blocks: [], events: [],
      exitPermission: { strategy: "ai-autonomous", allowed: true },
    });
    const plan = {
      ...mkPlan({}), snapshotId: sample.snapshotId,
      reviews: [{
        positionUid: solHolding.uid, action: "tighten_stop" as const, thesis: "intact" as const,
        stopTier: "breakeven" as const, evidenceIds: [sample.holdings[0].evidenceId],
      }],
    };
    if (age === 30_000) assert.equal(adjudicate(sample, plan, now).stopTightens.length, 1);
    else assert.throws(() => adjudicate(sample, plan, now), { message: "exit_evidence" });
    console.log("PASS quote age", age);
  }

  // Allowed: profit reduce on SOL + tighten_stop on BTC
  const vProfit = adjudicate(snap, mkPlan({
    SOL: { action: "reduce", reduction: "half" },
    BTC: { action: "tighten_stop", stopTier: "lock_1r" },
  }), now);
  assert.equal(vProfit.exits.length, 1);
  assert.equal(vProfit.exits[0].reason, "portfolio_profit_take");
  assert.equal(vProfit.exits[0].percentage, 50);
  assert.equal(vProfit.stopTightens.length, 1);
  assert.equal(vProfit.stopTightens[0].tier, "lock_1r");

  // Allowed: high-profit full close on BTC (+2.1R)
  const vClose = adjudicate(snap, mkPlan({ BTC: { action: "close" } }), now);
  assert.equal(vClose.exits[0].percentage, 100);
  assert.equal(vClose.exits[0].reason, "portfolio_profit_close");

  // Allowed: pyramid add on SOL in normal stance
  const vAdd = adjudicate(snap, mkPlan({ SOL: { action: "add", addScale: "half" } }, "normal"), now);
  assert.equal(vAdd.adds.length, 1);
  assert.equal(vAdd.adds[0].symbol, "SOL");
  assert(vAdd.adds[0].newStop > 100);

  // Blocked: pyramid add in defensive stance
  assert.throws(() => adjudicate(snap, mkPlan({ SOL: { action: "add", addScale: "half" } }, "defensive"), now), /exit_evidence/);
  // Blocked: averaging down on losing ETH
  assert.throws(() => adjudicate(snap, mkPlan({ ETH: { action: "add", addScale: "quarter" } }), now), /exit_evidence/);
  // Blocked: profit reduce on losing ETH
  assert.throws(() => adjudicate(snap, mkPlan({ ETH: { action: "reduce", reduction: "quarter" } }), now), /exit_evidence/);
  // Blocked: add + reduce in same cycle
  assert.throws(() => adjudicate(snap, mkPlan({
    SOL: { action: "add", addScale: "quarter" },
    BTC: { action: "reduce", reduction: "quarter" },
  }), now), /exit_evidence/);
  // Blocked: tighten_stop with unavailable tier
  assert.throws(() => adjudicate(snap, mkPlan({ SOL: { action: "tighten_stop", stopTier: "lock_1r" } }), now), /exit_evidence/);

  console.log("PASS bounded-autonomy snapshot profitControls & adjudicate guardrails");
}

// 2. End-to-end execution: tighten_stop AND pyramid add (atomically tightening native stop)
const addReadFailures: Record<string, string> = {
  "resting-failure": "cross_engine_resting_orders_read_failed",
  "pending-failure": "cross_engine_resting_orders_read_failed",
  "positions-failure": "cross_engine_positions_read_failed",
  "conflicting-precision": "cross_engine_positions_read_failed",
  "gate-expired": "cross_engine_side_notional_cap",
  "gate-multiplier": "cross_engine_positions_read_failed",
  "account-failure": "cross_engine_account_read_failed",
  "invalid-equity": "cross_engine_invalid_equity",
  "hex-equity": "cross_engine_invalid_equity",
};
for (const scenario of ["normal","lease-replaced","dispatch-disabled","stop-timeout","stop-race","pause-race","closed","pullback","late-pullback","read-failure", ...Object.keys(addReadFailures)]) {
  const now=Date.now();
  const file = join(mkdtempSync(join(tmpdir(), "portfolio-autonomy-")), "test.db").replaceAll("\\", "/");
  const db = createClient({ url: `file:${file}` });
  await db.executeMultiple(CREATE_TABLES_SQL);
  await initQuantStorage(db);
  await initPortfolio(db);
  const env = await bindQuantEnvironment(db,"testnet");
  // Match the persisted lease and enabled dispatcher created by the scheduler.
  await saveDispatchConfig(db, { enabled: true });
  await db.execute({
    sql: "INSERT INTO system_config(key,value,updated_at) VALUES('decision-dispatch:lease',?,?)",
    args: [JSON.stringify({ owner: "test", until: now + 90_000 }), new Date(now).toISOString()],
  });
  await db.execute({
    sql: "INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES ('runtime:AI_PORTFOLIO', ?, ?)",
    args: [JSON.stringify({ epoch: "ep-exec", policy: basePolicy, environment: env.id }), new Date().toISOString()],
  });
  await db.execute({
    sql: "INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES ('runtime:TRADING_STRATEGY', 'ai-autonomous', ?)",
    args: [new Date().toISOString()],
  });
  const uid = "SOL-long-medium_term-1001";
  const openedIso = new Date(now - 3 * hour).toISOString();

  await db.execute({
    sql: `INSERT INTO positions (position_uid,exchange,symbol,side,quantity,entry_price,current_price,liquidation_price,unrealized_pnl,leverage,stop_loss,profit_target,entry_order_id,opened_at,risk_profile,time_horizon,source,opened_strategy,intent_note)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    args: [uid, "binance", "SOL", "long", 4, 100, 108, 50, 32, 2, 95, 115, "ord-entry-1", openedIso, "medium_term", "medium_term", "llm", "portfolio", JSON.stringify({ portfolio: "pf1", exitPermission: { strategy: "ai-autonomous", allowed: true } })],
  });
  await db.execute({
    sql: `INSERT INTO trades (order_id,symbol,position_uid,time_horizon,risk_profile,side,type,price,quantity,leverage,fee,timestamp,status)
          VALUES ('ord-entry-1','SOL',?,'medium_term','medium_term','long','open',100,4,2,0.2,?,'filled')`,
    args: [uid, openedIso],
  });
  await db.execute({
    sql: `INSERT INTO quant_exchange_fills (environment,contract,fill_id,position_uid,order_id,payload,timestamp,risk_profile,type,pnl)
          VALUES (?,?,?,?,?,?,?,?,?,NULL)`,
    args: [
      env.id,
      "SOL_USDT",
      "fill-entry-1",
      uid,
      "ord-entry-1",
      JSON.stringify({ id: "fill-entry-1", orderId: "ord-entry-1", contract: "SOL_USDT", side: "buy", price: 100, quantity: 4, fee: 0.2, realizedPnl: 0, timestamp: now - 3 * hour }),
      now - 3 * hour,
      "medium_term",
      "open",
    ],
  });
  await db.execute({
    sql: `INSERT INTO ai_position_theses (environment,uid,revision,cycle_id,thesis,created) VALUES (?,?,1,'c0',?,?)`,
    args: [env.id, uid, JSON.stringify({ id: "t-sol", invalidAt: 95, expires: now + 24 * hour, reason: "trend", exitPermission: { strategy: "ai-autonomous", allowed: true } }), now - 3 * hour],
  });

  const { positionExposure } = await import("../../src/services/positionExposure");
  let remoteQty = 4;
  let remoteEntry = 100;
  let lastOrderId = 500;
  const fills: any[] = [{
    id: "fill-entry-1",
    orderId: "ord-entry-1",
    contract: "SOL_USDT",
    side: "buy",
    positionSide: "long",
    price: 100,
    quantity: 4,
    fee: 0.2,
    feeCurrency: "USDT",
    realizedPnl: 0,
    timestamp: now - 3 * hour,
  }];
  const stops = mockNativeStops("stop-1");
  let injected=false, adding=false, addQuotes=0, failRead=scenario==="read-failure";
  const client: any = {
    getOpenConditionalOrders: async () => [],
    ...stops,
    // The successful tightening scenario requires exchange-side atomic amendment.
    amendProtectiveStop: async (contract: string, _id: string, side: "long" | "short", price: number) =>
      stops.placeProtectiveStop(contract, side, price),
    getPositions: async () => [
      {
        contract: "SOL_USDT", size: String(remoteQty), positionSide: "LONG", entryPrice: String(remoteEntry), markPrice: "108", leverage: "2",
        exposure: positionExposure("binance", remoteQty, { symbol: "SOLUSDT", markPrice: "108", leverage: "2" }),
      },
    ],
    getFuturesAccount: async () => ({ total: 5000, available: 4000, unrealisedPnl: 32 }),
    getContractInfo: async () => ({ quantoMultiplier: 1, lotSize: 0.1, orderSizeMin: 0.1, orderSizeMax: 10000, marketOrderSizeMax: 10000, minNotional: 5, priceTick: 0.01 }),
    getOrderBook: async () => {
      if(!injected && ["stop-race","pause-race","closed"].includes(scenario)){
        injected=true;
        const other=createClient({url:"file:"+file});
        try {
          const change=scenario==="stop-race"?"stop_loss=103":scenario==="closed"?"quantity=0":"intent_note=json_object('manualProtection',json_object('pauseAutoManage',json('true')))";
          await other.execute({sql:"UPDATE positions SET "+change+" WHERE position_uid=?",args:[uid]});
        } finally {other.close();}
      }
      if(adding) addQuotes++;
      const drop=adding && (scenario==="pullback" || scenario==="late-pullback" && addQuotes>=2);
      return { bids:[{p:drop?"104.999":"107.99",s:"500"}],asks:[{p:drop?"105.01":"108.01",s:"500"}],exchangeTimestamp:Date.now() };
    },
    getFuturesTicker: async () => ({ last: "108", markPrice: "108" }),
    getPendingOrderRisk: async () => {
      if(failRead && remoteQty>4 && (await db.execute("SELECT 1 FROM quant_order_intents WHERE status='completed'")).rows.length)
        throw Error("post_fill_timeout");
      return [];
    },
    placeOrder: async (req: any) => {
      // Withdraw authorization after the add was admitted, before its only wire attempt.
      if (scenario === "lease-replaced") {
        await db.execute("UPDATE system_config SET value=json_set(value,'$.owner','other') WHERE key='decision-dispatch:lease'");
      }
      if (scenario === "dispatch-disabled") await saveDispatchConfig(db, { enabled: false });
      await req.beforeSend?.();
      const id = String(++lastOrderId);
      const qty = Math.abs(Number(req.size));
      const fillPrice = 108.01;
      remoteEntry = (remoteQty * remoteEntry + qty * fillPrice) / (remoteQty + qty);
      remoteQty += qty;
      fills.push({
        id: `fill-${id}`,
        orderId: id,
        contract: req.contract,
        side: "buy",
        positionSide: "long",
        price: fillPrice,
        quantity: qty,
        fee: Number((qty * fillPrice * 0.0005).toFixed(4)),
        feeCurrency: "USDT",
        realizedPnl: 0,
        timestamp: Date.now(),
      });
      return { id, status: "closed", filled: qty, fill_price: String(fillPrice) };
    },
    getOrder: async (id: string, contract: string) => {
      const f = fills.find((x) => x.orderId === id);
      return { id, contract, size: f?.quantity ?? 0, filled: f?.quantity ?? 0, status: "closed", fill_price: String(f?.price ?? 108.01) };
    },
    getExecutionFills: async (_contract: string, range: any) =>
      fills.filter((f) => !range?.orderId || f.orderId === range.orderId),
  };

  await ensureNativeProtection(db, client);

  const liveRisk = () => ({
    status: "verified" as const,
    basis: "exchange_equity" as const,
    observedAt: new Date().toISOString(),
    liquidationEquity: 5000,
    currentEquity: 5000,
    baselineEquity: 5000,
    peakEquity: 5000,
    cumulativeLoss: 0,
    drawdownPercent: 0,
    noNewThreshold: 8,
    stopLossEquity: 4500,
    maxLossUsdt: 500,
    warn: false,
    blockNew: false,
    remainingLossCapacity: 500,
  });

  if (scenario==="stop-timeout") client.getProtectiveStop=async()=>{throw Error("stop timeout");};
  // 2a. Execute tighten_stop (breakeven)
  {
    const row = (await db.execute({ sql: "SELECT * FROM positions WHERE position_uid=?", args: [uid] })).rows[0];
    const snap = await buildPortfolioSnapshot({
      environment: env.id,
      epoch: "ep-exec",
      cycle: "201",
      asOf: now,
      policy: basePolicy,
      account: makeAccount(1, now),
      allowed: ["BTC", "ETH", "SOL"],
      holdings: [{
        uid,
        symbol: "SOL",
        owner: "ai",
        side: "long",
        strategy: "portfolio",
        quantity: 4,
        entry: 100,
        mark: 108,
        stop: 95,
        leverage: 2,
        addCount: 0,
        risk: 22,
        notional: 432,
        protected: true,
        fingerprint: positionFingerprint(row),
        profile: "medium_term",
        canExit: true,
        openedAtMs: now - 3 * hour,
        thesis: { id: "t-sol", invalidAt: 95, expires: now + 24 * hour, reason: "trend" },
      }],
      orders: [],
      markets: [
        makeMarket("BTC", 64000, 0.001, now),
        makeMarket("ETH", 2000, 0.001, now),
        makeMarket("SOL", 108, 0.0015, now),
      ],
      blocks: [],
      events: [],
      exitPermission: { strategy: "ai-autonomous", allowed: true },
    });
    const plan = {
      version: 1 as const,
      snapshotId: snap.snapshotId,
      stance: "normal" as const,
      evidenceIds: ["account"],
      reviews: [{
        positionUid: uid,
        action: "tighten_stop" as const,
        thesis: "intact" as const,
        evidenceIds: [`position-${uid}`],
        stopTier: "breakeven" as const,
      }],
      choices: snap.candidates.map((c) => ({
        candidateId: c.id,
        action: "reject" as const,
        reasonCode: "risk" as const,
      })),
      preferred: "keep",
      nextReviewRuleId: "periodic",
    };
    const verdict = adjudicate(snap, plan, now);
    await claimCycle(db, snap, baseline(snap));
    await recordPlan(db, snap, verdict, "test-model", {}, now);
    const out = await dispatchContext.run(
      {
        valid: true,
        leaseOwner: "test",
        positions: [row],
        job: {
          sources: ["periodic"],
          symbol: "ALL",
          environment: env.id,
          options: { dispatchKind: "portfolio", epoch: "ep-exec", cycle: "201" },
        } as any,
      } as any,
      () => executePortfolio(db, client, snap, verdict, async () => {}, liveRisk),
    );
    if (scenario==="stop-timeout") {
      assert.equal(out.completed,false);
      const check=await db.execute("SELECT a.status AS actionStatus,c.status AS cycleStatus FROM ai_portfolio_actions a JOIN ai_portfolio_cycles c ON a.cycle_id=c.id WHERE a.action='tighten_stop'");
      assert.equal(check.rows[0].actionStatus,"check_required");
      assert.equal(check.rows[0].cycleStatus,"check_required");
      db.close();
      continue;
    }
    assert.equal(out.completed, true);
    if (injected) {
      const current=(await db.execute("SELECT stop_loss,quantity FROM positions")).rows[0];
      assert.equal(Number(current.stop_loss),scenario==="stop-race"?103:95);
      assert.equal((await db.execute("SELECT status FROM ai_portfolio_actions WHERE action='tighten_stop'")).rows[0].status,"rejected");
      db.close();
      continue;
    }
    const updatedRow = (await db.execute({ sql: "SELECT stop_loss FROM positions WHERE position_uid=?", args: [uid] })).rows[0];
    assert.equal(Number(updatedRow.stop_loss), 100.12);
    const act = (await db.execute({ sql: "SELECT status, receipt FROM ai_portfolio_actions WHERE cycle_id=? AND target=?", args: [snap.snapshotId, `position:${uid}`] })).rows[0];
    assert.equal(act.status, "settled");
    assert.equal(JSON.parse(String(act.receipt)).newStop, 100.12);
    console.log("PASS executePortfolio tighten_stop atomically updates DB and native exchange stop");
  }

  // 2b. Execute pyramid add (half scale) -> updates qty, weighted entry, layer=1, stop_loss tightened!
  {
    adding=true;
    // Lower stop back to 96 first to verify add atomically tightens stop_loss to >= breakeven (100.12)
    await db.execute({ sql: "UPDATE positions SET stop_loss=96 WHERE position_uid=?", args: [uid] });
    await ensureNativeProtection(db, client);
    const row = (await db.execute({ sql: "SELECT * FROM positions WHERE position_uid=?", args: [uid] })).rows[0];
    const snap = await buildPortfolioSnapshot({
      environment: env.id,
      epoch: "ep-exec",
      cycle: "202",
      asOf: now,
      policy: basePolicy,
      account: makeAccount(1, now),
      allowed: ["BTC", "ETH", "SOL"],
      holdings: [{
        uid,
        symbol: "SOL",
        owner: "ai",
        side: "long",
        strategy: "portfolio",
        quantity: 4,
        entry: 100,
        mark: 108,
        stop: 96,
        leverage: 2,
        addCount: 0,
        risk: 18,
        notional: 432,
        protected: true,
        fingerprint: positionFingerprint(row),
        profile: "medium_term",
        canExit: true,
        openedAtMs: now - 3 * hour,
        thesis: { id: "t-sol", invalidAt: 95, expires: now + 24 * hour, reason: "trend" },
      }],
      orders: [],
      markets: [
        makeMarket("BTC", 64000, 0.001, now),
        makeMarket("ETH", 2000, 0.001, now),
        makeMarket("SOL", 108, 0.0015, now),
      ],
      blocks: [],
      events: [],
      exitPermission: { strategy: "ai-autonomous", allowed: true },
    });
    const plan = {
      version: 1 as const,
      snapshotId: snap.snapshotId,
      stance: "normal" as const,
      evidenceIds: ["account"],
      reviews: [{
        positionUid: uid,
        action: "add" as const,
        thesis: "intact" as const,
        evidenceIds: [`position-${uid}`],
        addScale: "half" as const,
      }],
      choices: snap.candidates.map((c) => ({
        candidateId: c.id,
        action: "reject" as const,
        reasonCode: "risk" as const,
      })),
      preferred: "keep",
      nextReviewRuleId: "periodic",
    };
    const verdict = adjudicate(snap, plan, now);
    await claimCycle(db, snap, baseline(snap));
    await recordPlan(db, snap, verdict, "test-model", {}, now);
    let readFailures = 0;
    const failReadBeforeAdd = async () => { readFailures++; throw Error("offline read failure"); };
    if (scenario === "account-failure") client.getFuturesAccount = failReadBeforeAdd;
    if (scenario === "positions-failure") client.getPositions = failReadBeforeAdd;
    if (scenario === "gate-multiplier" || scenario === "gate-expired") {
      const { GateClient } = await import("../../src/services/gateClient");
      const gate = new GateClient("offline", "offline", true);
      gate.request = async (_method, path) => {
        if (path.endsWith("/contracts/SOL_USDT")) return { name: "SOL_USDT", order_price_round: "0.01",
          order_size_min: "1", quanto_multiplier: scenario === "gate-expired" ? "1" : "0.1", quantoMultiplier: "1" };
        assert.ok(path.endsWith("/positions"));
        readFailures++;
        return [{ contract: "SOL_USDT", size: String(remoteQty), mode: "dual_long", entry_price: String(remoteEntry),
          mark_price: "108", leverage: "2", value: "432", margin: "216" }];
      };
      if (scenario === "gate-expired") {
        const realNow = Date.now;
        try {
          Date.now = () => realNow() - 60001;
          await gate.getContractInfo("SOL_USDT", true);
        } finally { Date.now = realNow; }
        setRuntimeConfigOverrides({ CRYPTO_GLOBAL_MAX_NET_SIDE_NOTIONAL_MULT: "0.0864" });
      } else {
        await assert.rejects(gate.getContractInfo("SOL_USDT", true), /conflicting Gate/);
      }
      client.getPositions = () => gate.getPositions(0, { forceRefresh: true });
    }
    if (scenario === "conflicting-precision") {
      const getPositions = client.getPositions;
      client.getPositions = async () => {
        readFailures++;
        return (await getPositions()).map((row: any) => ({
          ...row, exposure: positionExposure("binance", remoteQty,
            { symbol: "SOLUSDT", markPrice: "108", leverage: "2", lotSz: "0.01" }, { lotSize: 0.1 }),
        }));
      };
    }
    if (scenario === "pending-failure") client.getPendingOrderRisk = failReadBeforeAdd;
    if (scenario === "hex-equity") client.getFuturesAccount = async () => {
      readFailures++;
      return { total: "0x3e8", available: 900, unrealisedPnl: 0 };
    };
    if (scenario === "invalid-equity") client.getFuturesAccount = async () => {
      readFailures++;
      return { total: 5000, available: 4000, unrealisedPnl: -5000 };
    };
    if (scenario === "resting-failure") {
      const execute = db.execute.bind(db);
      db.execute = (async (statement: InStatement, args?: InArgs) => {
        const sql = typeof statement === "string" ? statement : statement.sql;
        if (sql.includes("SELECT 1 FROM sqlite_master WHERE type='table' AND name='llm_resting_orders' LIMIT 1")) {
          readFailures++;
          throw Error("offline resting metadata failure");
        }
        return typeof statement === "string" ? execute(statement, args) : execute(statement);
      }) as typeof db.execute;
    }
    const out = await dispatchContext.run(
      {
        valid: true,
        leaseOwner: "test",
        positions: [row],
        job: {
          sources: ["periodic"],
          symbol: "ALL",
          environment: env.id,
          options: { dispatchKind: "portfolio", epoch: "ep-exec", cycle: "202" },
        } as any,
      } as any,
      () => executePortfolio(db, client, snap, verdict, async () => {}, liveRisk),
    );
    const checkAction=async()=> (await db.execute("SELECT status,receipt,intent_id FROM ai_portfolio_actions WHERE action='add'")).rows[0];
    if (scenario === "lease-replaced" || scenario === "dispatch-disabled") {
      const action = await checkAction();
      assert.equal(action.status, "rejected");
      assert.equal(JSON.parse(String(action.receipt)).reasonCode, "decision_changed");
      assert.equal(lastOrderId, 500, "revoked add must not reach the exchange");
      const intent = (await db.execute({
        sql: "SELECT status,order_id FROM quant_order_intents WHERE client_order_id=?", args: [action.intent_id],
      })).rows[0];
      assert.deepEqual([intent.status, intent.order_id], ["aborted", null]);
      db.close();
      continue;
    }
    if (addReadFailures[scenario]) {
      if (scenario === "gate-expired") {
        clearRuntimeConfigOverrides(["CRYPTO_GLOBAL_MAX_NET_SIDE_NOTIONAL_MULT"]);
      }
      // A usable quantity reaches both the pool proof and the final budget gate.
      assert.equal(readFailures, ["conflicting-precision", "gate-multiplier", "gate-expired"].includes(scenario) ? 2 : 1);
      const row = await checkAction();
      assert.equal(row.status, "rejected");
      assert.equal(JSON.parse(String(row.receipt)).reasonCode, addReadFailures[scenario]);
      assert.equal(lastOrderId, 500, "no add sent");
      db.close();
      continue;
    }
    if(scenario.endsWith("pullback")){
      assert.equal((await checkAction()).status,"rejected");
      assert.equal(JSON.parse(String((await checkAction()).receipt)).reasonCode,"add_profit_below_1r");
      assert.equal(lastOrderId,500);
      db.close();
      continue;
    }
    if(failRead){
      assert.equal(out.completed,false);
      const row=await checkAction();
      assert.equal(row.status,"check_required");
      const receipt=JSON.parse(String(row.receipt));
      assert.equal(receipt.state,"filled");
      assert.equal(receipt.quantity,2);
      assert.equal(receipt.orderId,"501");
      assert.equal(receipt.intentId,row.intent_id);
      const {reconcilePendingPortfolioExits}=await import("../../src/portfolio/recovery");
      await reconcilePendingPortfolioExits(db,client,env.id);
      assert.equal((await checkAction()).status,"check_required");
      failRead=false;
      await reconcilePendingPortfolioExits(db,client,env.id);
      await reconcilePendingPortfolioExits(db,client,env.id);
      assert.equal(lastOrderId,501);
    }else assert.equal(out.completed,true);
    const act = (await db.execute({ sql: "SELECT status, receipt FROM ai_portfolio_actions WHERE cycle_id=? AND target=?", args: [snap.snapshotId, `position:${uid}`] })).rows[0];
    assert.equal(lastOrderId, 501, "exactly one add sent");
    assert.equal(act.status, "settled", `add action failed: ${JSON.stringify(act)}`);
    const afterPos = (await db.execute({ sql: "SELECT quantity, entry_price, stop_loss, pyramid_layer_index FROM positions WHERE position_uid=?", args: [uid] })).rows[0];
    assert.equal(Number(afterPos.quantity), 6); // 4 + 2 (half of 4)
    assert(Number(afterPos.entry_price) > 102 && Number(afterPos.entry_price) < 103);
    assert.equal(Number(afterPos.stop_loss), 100.12);
    assert.equal(Number(afterPos.pyramid_layer_index), 1);
    assert.equal(JSON.parse(String(act.receipt)).quantity, 2);
    assert.equal(JSON.parse(String(act.receipt)).stopPrice, 100.12);
    console.log("PASS executePortfolio pyramid add settles quantity, weighted entry, layer, and tightened native stop");
  }

  db.close();
}
