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

const tempDbFiles: string[] = [];
async function createInMemoryPositionsDb() {
  const file = path.join(os.tmpdir(), `quant-manual-ops-test-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.db`);
  tempDbFiles.push(file);
  const db = createClient({ url: `file:${file}` });
  await db.execute(`
    CREATE TABLE positions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      position_uid TEXT,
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
    getFuturesAccount: async () => ({ available: 500, total: 1000 }),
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
    assert.equal(widenOk.success, true, (widenOk as any).message);
    assert.equal((widenOk as any).stopLoss, 118);
    assert.equal((widenOk as any).takeProfit, 88);
    assert.equal((widenOk as any).pauseAutoManage, false);

    // 3d. 一键保本（做空入场 105，扣费缓冲 0.12% -> ~104.87）
    const beOk = await updateCryptoPositionProtection(
      { positionUid: "pos-sol-1", moveToBreakeven: true },
      { db, client },
    );
    assert.equal(beOk.success, true, (beOk as any).message);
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
    console.log("  ✅ 6. 统一撤单拦截原生止损单并放行普通限价单");
  }

  console.log("🎉 manualPositionOps 全部 6 组单元测试通过！");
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
