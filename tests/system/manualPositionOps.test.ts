import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import {
  resolveManualTimeoutOverride,
  isProtectiveExchangeOrder,
  updateCryptoPositionProtection,
  updateCryptoPositionTimeout,
  previewCryptoPositionAdd,
  cancelUnifiedManualOrder,
} from "../../src/services/manualPositionOpsService";
import { reconcileLocalPositionsWithExchange } from "../../src/utils/tradeReconciliation";
import { quantEnvironment } from "../../src/quant/environment";
import { nativeProtectionPrefix } from "../../src/services/nativeProtectionJournal";
import { getRequiredNativeStopPrice } from "../../src/services/nativeProtection";
import { nativeTakeProfitPrefix } from "../../src/services/nativeTakeProfit";

const tempDbFiles: string[] = [];
async function createInMemoryPositionsDb() {
  const file = path.join(os.tmpdir(), `quant-manual-ops-test-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.db`);
  tempDbFiles.push(file);
  const db = createClient({ url: `file:${file}` });
  await db.execute(`
    CREATE TABLE positions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      position_uid TEXT,
      exchange TEXT DEFAULT 'binance',
      exchange_position_key TEXT,
      entry_order_id TEXT,
      symbol TEXT,
      side TEXT,
      quantity REAL,
      entry_price REAL,
      current_price REAL,
      leverage REAL,
      stop_loss REAL,
      profit_target REAL,
      risk_profile TEXT,
      time_horizon TEXT,
      source TEXT,
      opened_strategy TEXT,
      intent_note TEXT,
      breakeven_reanchor_flag INTEGER DEFAULT 0,
      status TEXT,
      opened_at TEXT,
      updated_at TEXT
    )
  `);
  await db.execute(`
    CREATE TABLE llm_resting_orders (
      id TEXT PRIMARY KEY,
      environment TEXT,
      symbol TEXT,
      contract TEXT,
      side TEXT,
      order_id TEXT,
      limit_price REAL,
      quantity REAL,
      leverage REAL,
      margin_usdt REAL,
      stop_loss REAL,
      take_profit REAL,
      invalidation_price REAL,
      runaway_price REAL,
      risk_profile TEXT,
      time_horizon TEXT,
      position_cycle_candidate_id TEXT,
      intent_note TEXT,
      exit_risk_json TEXT,
      owner TEXT,
      status TEXT,
      filled_quantity REAL DEFAULT 0,
      avg_fill_price REAL,
      cancel_reason TEXT,
      expires_at TEXT,
      created_at TEXT,
      updated_at TEXT
    )
  `);
  await db.execute(`
    CREATE TABLE runtime_config (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT
    )
  `);
  await db.execute(`
    CREATE TABLE system_config (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT
    )
  `);
  await db.execute(`
    CREATE TABLE account_safety_state (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT
    )
  `);
  return db;
}

function createMockExchangeClient(overrides: Record<string, any> = {}): any {
  let stopOrderSeq = 1000;
  return {
    getFuturesTicker: async () => ({ markPrice: 100, last: 100 }),
    getContractInfo: async () => ({
      tickSize: 0.01,
      priceTick: 0.01,
      order_price_round: "0.01",
      order_size_min: 0.01,
      order_size_max: 10000,
      order_size_round: 0.01,
      marketOrderSizeMin: 0.01,
      marketOrderSizeMax: 10000,
      marketLotSize: 0.01,
      lotSize: 0.01,
      quanto_multiplier: "1",
      quantoMultiplier: 1,
      minNotional: 5,
    }),
    getFuturesAccount: async () => ({ available: 500, total: 1000, unrealisedPnl: 0 }),
    getFuturesPositions: async () => ([
      {
        contract: "SOL_USDT",
        size: -2,
        entry_price: 105,
        mark_price: 100,
        leverage: 2,
      },
    ]),
    getOpenOrders: async () => ([
      { id: "ord-limit-1", contract: "SOL_USDT", type: "LIMIT", reduceOnly: false, closePosition: false, status: "NEW" },
      { id: "ord-stop-1", contract: "SOL_USDT", type: "STOP_MARKET", reduceOnly: true, closePosition: true, status: "NEW" },
    ]),
    getOpenTriggerOrders: async () => ([
      { id: "ord-stop-1", contract: "SOL_USDT", type: "STOP_MARKET", closePosition: true, stopPrice: 112 },
    ]),
    placeProtectiveStop: async () => ({ id: `stop-${++stopOrderSeq}`, status: "NEW" }),
    cancelProtectiveStop: async () => ({ success: true }),
    getOrder:async(id:string,contract:string)=>({id,contract,status:"cancelled",filled:0}),
    cancelOrder: async (orderId: string) => ({ id: orderId, status: "CANCELED" }),
    ...overrides,
  };
}

async function runTests() {
  console.log("🧪 开始运行手动仓位与挂单管理单元测试...");

  // 1. resolveManualTimeoutOverride
  {
    const openedMs = Date.UTC(2026, 11, 17, 0, 0, 0);
    const base = resolveManualTimeoutOverride("midterm_entry", 72, openedMs);
    assert.equal(base.disableAutoTimeout, false);
    assert.equal(base.pauseAutoManage, false);
    assert.equal(base.effectiveExpiresAtMs, openedMs + 72 * 3_600_000);

    const customExp = openedMs + 120 * 3_600_000;
    const overridden = resolveManualTimeoutOverride(
      JSON.stringify({ manualTimeoutOverride: { expiresAtMs: customExp, disableAutoTimeout: false, pauseAutoManage: false } }),
      72,
      openedMs,
    );
    assert.equal(overridden.effectiveExpiresAtMs, customExp);
    assert.equal(overridden.disableAutoTimeout, false);
    assert.equal(overridden.pauseAutoManage, false);

    const disabled = resolveManualTimeoutOverride(
      JSON.stringify({ manualTimeoutOverride: { expiresAtMs: null, disableAutoTimeout: true, pauseAutoManage: true } }),
      72,
      openedMs,
    );
    assert.equal(disabled.disableAutoTimeout, true);
    assert.equal(disabled.effectiveExpiresAtMs, null);
    assert.equal(disabled.pauseAutoManage, true);
    console.log("  ✅ 1. resolveManualTimeoutOverride 解析正常");
  }

  // 2. isProtectiveExchangeOrder 严禁撤销保护单
  {
    assert.equal(isProtectiveExchangeOrder({ type: "STOP_MARKET", closePosition: true }), true);
    assert.equal(isProtectiveExchangeOrder({ orderType: "STOP", reduceOnly: true }), true);
    assert.equal(isProtectiveExchangeOrder({ type: "TAKE_PROFIT_MARKET", closePosition: true }), true);
    assert.equal(isProtectiveExchangeOrder({ type: "LIMIT", tif: "GTX", reduceOnly: false }), false);
    assert.equal(isProtectiveExchangeOrder({ type: "LIMIT", tif: "GTX", reduceOnly: true, closePosition: false }), false);
    console.log("  ✅ 2. isProtectiveExchangeOrder 保护单拦截规则正常");
  }

  // 3. 加密仓位修改止损：禁止清空、放宽止损触发高危确认、确认后同步落库且默认保持后台自动管理
  {
    const db = await createInMemoryPositionsDb();
    const client = createMockExchangeClient();
    const nowIso = new Date().toISOString();
    await db.execute({
      sql: `INSERT INTO positions (
        position_uid, symbol, side, quantity, entry_price, current_price, leverage,
        stop_loss, profit_target, risk_profile, time_horizon, source, opened_strategy, intent_note, status, opened_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)`,
      args: ["pos-sol-1", "SOL", "short", 2, 105, 100, 2, 112, 90, "medium_term", "medium_term", "midterm_4h", "midterm_4h_ema20_gtx", "4h_entry", nowIso, nowIso],
    });

    // 3a. 错误方向止损被拒（做空止损必须高于现价 100）
    const wrongSide = await updateCryptoPositionProtection(
      { positionUid: "pos-sol-1", stopLoss: 98 },
      { db, client },
    );
    assert.equal(wrongSide.success, false);

    // 3b. 放宽止损（112 -> 118）未确认高危时返回 requiresHighRiskConfirm=true
    const widenPending = await updateCryptoPositionProtection(
      { positionUid: "pos-sol-1", stopLoss: 118, takeProfit: 88 },
      { db, client },
    );
    assert.equal(widenPending.success, false);
    assert.equal((widenPending as any).requiresHighRiskConfirm, true);

    // 3c. 带 confirmHighRisk=true 提交成功，默认 pauseAutoManage=false
    const widenOk = await updateCryptoPositionProtection(
      { positionUid: "pos-sol-1", stopLoss: 118, takeProfit: 88, confirmHighRisk: true },
      { db, client },
    );
    assert.equal(widenOk.success, false, "Local-only update cannot report exchange success");
    assert.equal((widenOk as any).localSaved, true);
    assert.equal((widenOk as any).stopLoss, 118);
    assert.equal((widenOk as any).takeProfit, 88);
    assert.equal((widenOk as any).pauseAutoManage, false);

    // 3d. 一键保本（做空入场 105，扣费缓冲 0.12% -> ~104.87）
    const beOk = await updateCryptoPositionProtection(
      { positionUid: "pos-sol-1", moveToBreakeven: true },
      { db, client },
    );
    assert.equal(beOk.success, false);
    assert.equal((beOk as any).nativeSynced, false);
    assert.ok(Number((beOk as any).stopLoss) < 105 && Number((beOk as any).stopLoss) > 100);
    console.log("  ✅ 3. 加密仓位止盈止损校验、放宽止损高危拦截、保本与后台托管保留正常");
  }

  // 4. 加密仓位时限调整 + 解除超时高危拦截
  {
    const db = await createInMemoryPositionsDb();
    const nowIso = new Date().toISOString();
    await db.execute({
      sql: `INSERT INTO positions (
        position_uid, symbol, side, quantity, entry_price, current_price, leverage,
        stop_loss, profit_target, risk_profile, time_horizon, source, opened_strategy, intent_note, status, opened_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)`,
      args: ["pos-doge-1", "DOGE", "short", 1000, 0.05, 0.049, 1, 0.055, null, "medium_term", "medium_term", "midterm_4h", "midterm_4h_keltner_trail", "keltner", nowIso, nowIso],
    });

    const disableNeedConfirm = await updateCryptoPositionTimeout(
      { positionUid: "pos-doge-1", disableAutoTimeout: true },
      { db },
    );
    assert.equal(disableNeedConfirm.success, false);
    assert.equal((disableNeedConfirm as any).requiresHighRiskConfirm, true);

    const deltaOk = await updateCryptoPositionTimeout(
      { positionUid: "pos-doge-1", deltaHours: 24 },
      { db },
    );
    assert.equal(deltaOk.success, true);
    assert.equal((deltaOk as any).disableAutoTimeout, false);
    assert.equal((deltaOk as any).pauseAutoManage, false);
    assert.ok(Number((deltaOk as any).expiresAtMs) > Date.now() + 24 * 3_600_000);
    console.log("  ✅ 4. 加密仓位过期时间增减与解除超时高危门禁正常");
  }

  // 5. 加仓推演（盈利/浮亏识别与合并均价精确度）
  {
    const db = await createInMemoryPositionsDb();
    const client = createMockExchangeClient({
      getFuturesTicker: async () => ({ markPrice: 110, last: 110 }), // 做空 105 现价 110 => 浮亏
    });
    const nowIso = new Date().toISOString();
    await db.execute({
      sql: `INSERT INTO positions (
        position_uid, symbol, side, quantity, entry_price, current_price, leverage,
        stop_loss, profit_target, risk_profile, time_horizon, source, opened_strategy, intent_note, status, opened_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)`,
      args: ["pos-sol-lose", "SOL", "short", 2, 105, 110, 2, 115, 95, "medium_term", "medium_term", "midterm_4h", "midterm_4h_ema20_gtx", "4h_entry", nowIso, nowIso],
    });

    const prev = await previewCryptoPositionAdd(
      { positionUid: "pos-sol-lose", addPercent: 100, executionType: "market" },
      { db, client },
    );
    assert.equal(prev.success, true);
    assert.equal(prev.isLosingAdd, true);
    assert.equal(prev.requiresHighRiskConfirm, true);
    assert.equal(prev.preview!.mergedQty, 4);
    assert.equal(prev.preview!.mergedEntry, 107.5);
    console.log("  ✅ 5. 加仓推演合并均价、数量与浮亏加仓高危预警准确");
  }

  // 6. 统一撤单严格拦截交易所原生保护单，放行普通挂单
  {
    const db = await createInMemoryPositionsDb();
    const client = createMockExchangeClient();
    const blockProt = await cancelUnifiedManualOrder(
      { orderId: "ord-stop-1", symbol: "SOL" },
      { db, client },
    );
    assert.equal(blockProt.success, false);
    assert.match(blockProt.message, /保护单/);

    const okLimit = await cancelUnifiedManualOrder(
      { orderId: "ord-limit-1", symbol: "SOL" },
      { db, client },
    );
    assert.equal(okLimit.success, true);

    const attempts: string[] = [];
    const sameId = createMockExchangeClient({
      getOpenOrders: async () => ["NVDA_USDT", "SOL_USDT"].map(contract =>
        ({ id: "999", contract, type: "LIMIT", reduceOnly: false, status: "NEW" })),
      cancelOrder: async (_id: string, contract: string) => {
        attempts.push(contract);
        return { id: _id, status: "CANCELED" };
      },
    });
    const deps = { db, client: sameId };
    assert.equal((await cancelUnifiedManualOrder({ orderId: "999" }, deps)).success, false);
    assert.equal((await cancelUnifiedManualOrder({ orderId: "999", symbol: "ETH" }, deps)).success, false);
    await db.execute({
      sql: "INSERT INTO llm_resting_orders (id, environment, symbol, contract, side, order_id, status) VALUES ('local-sol', ?, 'SOL', 'SOL_USDT', 'long', '999', 'preparing')",
      args: [quantEnvironment().id],
    });
    assert.equal((await cancelUnifiedManualOrder({ orderId: "999", contract: "NVDAUSDT" }, deps)).success, true);
    assert.deepEqual(attempts, ["NVDA_USDT"], "a local crypto order must not intercept an equity cancellation");
    await db.execute({
      sql: "INSERT INTO llm_resting_orders (id, environment, symbol, contract, side, order_id, status) VALUES ('local-btc', ?, 'BTC', 'BTC_USDT', 'long', '999', 'preparing')",
      args: [quantEnvironment().id],
    });
    assert.equal((await cancelUnifiedManualOrder({ orderId: "999" }, deps)).success, false);
    assert.equal((await cancelUnifiedManualOrder({ orderId: "999", symbol: "SOL" }, deps)).success, false);
    assert.deepEqual(attempts, ["NVDA_USDT"]);
    console.log("  ✅ 6. 统一撤单拦截原生止损单并放行普通限价单");
  }

  // 7. 4H 空单高危确认放宽止损，交易所无原子改单能力时保留更紧旧单。
  {
    const db = await createInMemoryPositionsDb();
    await db.execute(`
      CREATE TABLE IF NOT EXISTS native_protection_journal (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        environment TEXT NOT NULL,
        contract TEXT NOT NULL,
        side TEXT NOT NULL,
        client_order_id TEXT,
        order_id TEXT,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    const envId = quantEnvironment().id;
    const nowIso = new Date().toISOString();
    await db.execute({
      sql: `INSERT INTO positions (
        position_uid, symbol, side, quantity, entry_price, current_price, leverage,
        stop_loss, profit_target, risk_profile, time_horizon, source, opened_strategy, intent_note, status, opened_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)`,
      args: ["pos-doge-widen", "DOGE", "short", 1525, 0.04358, 0.04525, 1, 0.04551, null, "medium_term", "medium_term", "midterm_4h", "midterm_4h_keltner_trail", JSON.stringify({ midTermTrend4h: { mode: "keltner" } }), nowIso, nowIso],
    });
    // 写入既有追踪的交易所旧原生止损单 0.04551
    await db.execute({
      sql: "INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?)",
      args: [
        `${nativeProtectionPrefix}DOGE_USDT:short`,
        JSON.stringify({ id: "algo-old-04551", price: 0.04551, contract: "DOGE_USDT", side: "short", environment: envId, retiredIds: [] }),
        nowIso,
      ],
    });

    const stops = new Map<string, any>([
      ["algo-old-04551", {
        id: "algo-old-04551",
        contract: "DOGE_USDT",
        active: true,
        side: "short",
        triggerPrice: 0.04551,
        markPrice: true,
        stopMarket: true,
        closeAll: true,
        reduceOnly: true,
        expiresAt: null,
        environment: envId,
      }],
    ]);
    const cancelledIds: string[] = [];
    const placedPrices: number[] = [];

    const fullClient = createMockExchangeClient({
      getFuturesTicker: async () => ({ markPrice: 0.04525, last: 0.04525 }),
      getContractInfo: async () => ({
        tickSize: 0.00001,
        priceTick: 0.00001,
        order_price_round: "0.00001",
        order_size_min: 1,
        order_size_max: 1000000,
        order_size_round: 1,
        marketOrderSizeMin: 1,
        marketOrderSizeMax: 1000000,
        marketLotSize: 1,
        lotSize: 1,
        quanto_multiplier: "1",
        quantoMultiplier: 1,
        minNotional: 5,
      }),
      getPositions: async () => ([
        { contract: "DOGE_USDT", size: -1525, entryPrice: 0.04358, markPrice: 0.04525, leverage: 1, positionSide: "SHORT" },
      ]),
      getProtectiveStop: async (_c: string, id: string) => stops.get(id) ?? null,
      findProtectiveStop: async () => [...stops.values()].find((s) => s.active) ?? null,
      cancelProtectiveStop: async (_c: string, id: string) => {
        cancelledIds.push(id);
        const cur = stops.get(id);
        if (cur) cur.active = false;
      },
      placeProtectiveStop: async (_c: string, side: string, price: number) => {
        placedPrices.push(price);
        const newId = `algo-new-${placedPrices.length}`;
        stops.set(newId, {
          id: newId,
          contract: "DOGE_USDT",
          active: true,
          side,
          triggerPrice: price,
          markPrice: true,
          stopMarket: true,
          closeAll: true,
          reduceOnly: true,
          expiresAt: null,
          environment: envId,
        });
        return newId;
      },
    });

    const widenRes = await updateCryptoPositionProtection(
      { positionUid: "pos-doge-widen", stopLoss: 0.04667, confirmHighRisk: true },
      { db, client: fullClient },
    );
    assert.equal(widenRes.success, false);
    assert.equal((widenRes as any).nativeSynced, false);
    assert.equal((widenRes as any).localSaved, true);
    assert.equal((widenRes as any).nativeStopOrderId, "algo-old-04551");
    assert.equal((widenRes as any).exchangeStopPrice, 0.04551);
    assert.deepEqual(cancelledIds, []);
    assert.deepEqual(placedPrices, []);
    console.log("  ✅ 7. 人工放宽止损未生效，已保留并回报旧原生止损");
  }

  // 8. 交易所原生止损触发清仓后，全量对账必须自动补录 trades 平仓明细与净盈亏（且幂等防重）
  {
    const db = await createInMemoryPositionsDb();
    await db.execute(`
      CREATE TABLE IF NOT EXISTS trades (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id TEXT NOT NULL,
        symbol TEXT NOT NULL,
        position_uid TEXT,
        time_horizon TEXT,
        risk_profile TEXT,
        side TEXT NOT NULL,
        type TEXT NOT NULL,
        price REAL NOT NULL,
        quantity REAL NOT NULL,
        leverage INTEGER NOT NULL,
        pnl REAL,
        fee REAL,
        timestamp TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'filled'
      )
    `);
    await db.execute(`
      CREATE TABLE IF NOT EXISTS position_reconciliation_audits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol TEXT,
        action TEXT,
        repaired INTEGER,
        reason TEXT,
        exchange_position_status TEXT,
        exchange_position_size REAL,
        exchange_position_side TEXT,
        local_before TEXT,
        local_after TEXT,
        created_at TEXT
      )
    `);
    const openedIso = new Date(Date.now() - 3600_000).toISOString();
    await db.execute({
      sql: `INSERT INTO positions (
        position_uid, exchange, exchange_position_key, symbol, side, quantity, entry_price, current_price, leverage,
        stop_loss, risk_profile, time_horizon, source, opened_strategy, intent_note, status, opened_at, updated_at
      ) VALUES (?, 'binance', 'binance:DOGE:short', 'DOGE', 'short', 1525, 0.04358, 0.04552, 1, 0.04551, 'medium_term', 'medium_term', 'midterm_4h', 'midterm_4h_keltner_trail', '{}', 'OPEN', ?, ?)`,
      args: ["pos-doge-sl-trigger", openedIso, openedIso],
    });
    const recClient = createMockExchangeClient({
      getPositions: async () => [],
      getExecutionFills: async () => ([
        {
          id: "fill-1",
          orderId: "107696810586",
          symbol: "DOGE",
          side: "buy",
          positionSide: "short",
          quantity: 1525,
          price: 0.04552,
          fee: 0.034709,
          realizedPnl: -2.9585,
          timestamp: Date.now() - 5000,
        },
      ]),
    });

    const results = await reconcileLocalPositionsWithExchange({
      dbClient: db,
      exchangeClient: recClient,
      exchangePositions: [],
    });
    assert.equal(results.length, 1);
    assert.equal(results[0].action, "delete_local_position");
    const closeTrades = await db.execute("SELECT * FROM trades WHERE symbol='DOGE' AND type='close'");
    assert.equal(closeTrades.rows.length, 1, "应自动补录 1 笔交易所止损平仓明细");
    assert.equal(String(closeTrades.rows[0].order_id), "107696810586");
    assert.equal(Number(closeTrades.rows[0].quantity), 1525);
    assert.ok(Math.abs(Number(closeTrades.rows[0].price) - 0.04552) < 1e-6);
    assert.ok(Number(closeTrades.rows[0].pnl) < -2.9, "应准确记录含手续费净亏损");
    console.log("  ✅ 8. 交易所原生止损触发清仓已自动补录 trades 明细与真实盈亏");
  }

  // 9. 交易所原生止盈全闭环：设置挂单 -> 改价先撤旧单再重建新单 -> 清空止盈必须撤销交易所止盈单
  {
    const db = await createInMemoryPositionsDb();
    await db.execute(`
      CREATE TABLE IF NOT EXISTS native_protection_journal (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        environment TEXT NOT NULL,
        contract TEXT NOT NULL,
        side TEXT NOT NULL,
        client_order_id TEXT,
        order_id TEXT,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    const envId = quantEnvironment().id;
    const nowIso = new Date().toISOString();
    await db.execute({
      sql: `INSERT INTO positions (
        position_uid, symbol, side, quantity, entry_price, current_price, leverage,
        stop_loss, profit_target, risk_profile, time_horizon, source, opened_strategy, intent_note, status, opened_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)`,
      args: ["pos-sol-tp-sync", "SOL", "short", 0.5, 58.27, 56.0, 1, 61.51, null, "medium_term", "medium_term", "midterm_4h", "midterm_4h_ema20_gtx", "{}", nowIso, nowIso],
    });
    await db.execute({
      sql: "INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?)",
      args: [
        `${nativeProtectionPrefix}SOL_USDT:short`,
        JSON.stringify({ id: "sl-sol-1", price: 61.51, contract: "SOL_USDT", side: "short", environment: envId, retiredIds: [] }),
        nowIso,
      ],
    });

    const slStop: any = {
      id: "sl-sol-1", contract: "SOL_USDT", active: true, side: "short", triggerPrice: 61.51,
      markPrice: true, stopMarket: true, closeAll: true, reduceOnly: true, expiresAt: null, environment: envId,
    };
    let activeTp: any = null;
    let tpSeq = 0;
    const cancelledTpIds: string[] = [];
    const placedTpPrices: number[] = [];
    const syncOrder: string[] = [];

    const tpClient = createMockExchangeClient({
      getFuturesTicker: async () => ({ markPrice: 56.0, last: 56.0 }),
      getPositions: async () => ([
        { contract: "SOL_USDT", size: -0.5, entryPrice: 58.27, markPrice: 56.0, leverage: 1, positionSide: "SHORT" },
      ]),
      getProtectiveStop: async () => { syncOrder.push("stop"); return slStop; },
      findProtectiveStop: async () => slStop,
      findNativeTakeProfit: async () => {
        syncOrder.push("tp");
        return activeTp && activeTp.active ? activeTp : null;
      },
      placeNativeTakeProfit: async (contract: string, side: "long" | "short", price: number) => {
        const id = `tp-sol-${++tpSeq}`;
        placedTpPrices.push(price);
        activeTp = { id, contract, side, triggerPrice: price, active: true };
        return id;
      },
      cancelNativeTakeProfit: async (_c: string, id: string) => {
        cancelledTpIds.push(id);
        if (activeTp && activeTp.id === id) activeTp.active = false;
      },
    });

    // 9a. 首次设止盈 50.0 -> 挂出交易所原生止盈单
    const r1 = await updateCryptoPositionProtection(
      { positionUid: "pos-sol-tp-sync", stopLoss: 61.51, takeProfit: 50.0 },
      { db, client: tpClient },
    );
    assert.equal(r1.success, true);
    assert.equal(syncOrder[0], "stop", "Manual stop verification must precede the first TP query");
    assert(syncOrder.includes("tp"));
    assert.equal((r1 as any).nativeTpSynced, true);
    assert.equal((r1 as any).nativeTpOrderId, "tp-sol-1");
    assert.equal((r1 as any).exchangeTpPrice, 50.0);

    // 9b. 修改止盈 50.0 -> 48.5 -> 必须先撤 tp-sol-1 再以 48.5 重建 tp-sol-2
    const r2 = await updateCryptoPositionProtection(
      { positionUid: "pos-sol-tp-sync", stopLoss: 61.51, takeProfit: 48.5 },
      { db, client: tpClient },
    );
    assert.equal(r2.success, true);
    assert.equal((r2 as any).nativeTpSynced, true);
    assert.equal((r2 as any).nativeTpOrderId, "tp-sol-2");
    assert.equal((r2 as any).exchangeTpPrice, 48.5);
    assert.deepEqual(cancelledTpIds, ["tp-sol-1"]);
    assert.deepEqual(placedTpPrices, [50.0, 48.5]);

    // 9c. 清空止盈 -> 必须撤销 tp-sol-2 并清除 system_config
    const r3 = await updateCryptoPositionProtection(
      { positionUid: "pos-sol-tp-sync", stopLoss: 61.51, takeProfit: null },
      { db, client: tpClient },
    );
    assert.equal(r3.success, true);
    assert.equal((r3 as any).nativeTpSynced, true);
    assert.equal((r3 as any).nativeTpOrderId, null);
    assert.deepEqual(cancelledTpIds, ["tp-sol-1", "tp-sol-2"]);
    const tpCfg = await db.execute({ sql: "SELECT value FROM system_config WHERE key=?", args: [`${nativeTakeProfitPrefix}SOL_USDT:short`] });
    assert.equal(tpCfg.rows.length, 0);
    console.log("  ✅ 9. 原生止盈挂单/改价撤旧重建/清空撤单全闭环验证通过");
  }

  // 10. 后台追踪收紧 stop_loss 后，不得被旧 manualProtection.stopLoss 回退到更松价位
  {
    const db = await createInMemoryPositionsDb();
    const client = createMockExchangeClient({
      getContractInfo: async () => ({
        tickSize: 0.00001, priceTick: 0.00001, order_price_round: "0.00001",
      }),
    });
    const reqPrice = await getRequiredNativeStopPrice(
      db,
      client,
      { contract: "DOGE_USDT", size: -1000, entryPrice: 0.04358, markPrice: 0.041, leverage: 1 },
      "short",
      [{
        entry_price: 0.04358,
        leverage: 1,
        risk_profile: "medium_term",
        opened_strategy: "midterm_4h_keltner_trail",
        stop_loss: 0.043, // 已被追踪止损收紧至 0.043
        intent_note: JSON.stringify({ manualProtection: { source: "dashboard_manual", stopLoss: 0.04667 } }),
      }],
    );
    assert.ok(Math.abs(reqPrice - 0.043) <= 0.00002, `应取更紧的 0.043，而非退回 0.04667，实际 ${reqPrice}`);
    console.log("  ✅ 10. 后台追踪收紧止损与人工止损并存时绝不回退");
  }

  console.log("🎉 manualPositionOps 全部 10 组单元测试通过！");
}

runTests()
  .then(() => {
    for (const f of tempDbFiles) {
      try { fs.rmSync(f, { force: true }); } catch {}
    }
    process.exit(0);
  })
  .catch((err) => {
    for (const f of tempDbFiles) {
      try { fs.rmSync(f, { force: true }); } catch {}
    }
    console.error("❌ manualPositionOps 单元测试失败:", err);
    process.exit(1);
  });
