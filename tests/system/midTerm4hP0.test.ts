import "./helpers/offlineTrading.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { ADVANCED_SETTINGS, validateAdvancedValue } from "../../src/config/advancedSettings";
import { initQuantLabStorage, validateQuantLabConfig } from "../../src/backtesting/quantLabBacktester";
import { previewQuantLabApply } from "../../src/backtesting/quantLabApply";
import { MIDTERM_4H_SCHEDULE, runMidTerm4hTrendScan } from "../../src/services/midTermTrendEngine";
import { createSerialTaskScheduler } from "../../src/utils/serialScheduler";

const strategy = "midterm_4h_dual_trend";
test("Dual 4H advanced limits and lab defaults agree", () => {
  const cfg = validateQuantLabConfig({ strategy });
  const fields = ADVANCED_SETTINGS.filter(s => s.group === "midterm4h");
  assert.equal(fields.length, 21);
  const postTp1Setting = fields.find(s => s.key === "MIDTERM_4H_POST_TP1_STOP_MODE")!;
  assert.equal(postTp1Setting.defaultValue, "breakeven");
  assert.equal(validateAdvancedValue(postTp1Setting, "half_risk"), "half_risk");
  assert.equal(validateAdvancedValue(postTp1Setting, "keep_initial"), "keep_initial");
  for (const [suffix, value] of Object.entries({
    TREND_MIN_ADX: cfg.minAdx, TREND_MIN_ER: cfg.minEr, TREND_SL_ATR_MULT: cfg.slAtrMult,
    TREND_TP_R_MULTIPLE: cfg.tpRMultiple, TREND_TTL_HOURS: cfg.ttlHours, KELTNER_MIN_ER: cfg.keltnerMinEr,
    KELTNER_RSI_EXHAUSTION: cfg.keltnerRsiExhaustion, TREND_MAX_SAME_SIDE: cfg.maxSameSide,
  })) {
    const setting = fields.find(s => s.key === "MIDTERM_4H_" + suffix)!;
    assert.equal(setting.defaultValue, String(value));
    assert.equal(validateAdvancedValue(setting, String(value)), String(value));
    assert.throws(() => validateAdvancedValue(setting, String(setting.min! - 0.01)));
    assert.throws(() => validateAdvancedValue(setting, String(setting.max! + 0.01)));
  }
});

test("preview handles missing legacy TP and independent Keltner ER without writing live settings", async () => {
  const db = createClient({url: "file::memory:"});
  try {
    await initQuantLabStorage(db);
    await db.execute("CREATE TABLE system_config(key TEXT PRIMARY KEY, value TEXT)");
    const cfg = validateQuantLabConfig({strategy, keltnerMinEr: 0.39, minEr: 0.17});
    delete cfg.tpRMultiple;
    for (const mode of [strategy, "midterm_4h_ema20_gtx"]) {
      const result = {config: {...cfg, strategy: mode}, summary: {trades: 30, netPnlUsdt: 1, profitFactor: 2}};
      await db.execute({sql: "INSERT INTO quant_lab_backtest_runs(id,strategy,config_json,summary_json,result_json,created_at) VALUES(?,?,'{}','{}',?,datetime('now'))",args:[mode,mode,JSON.stringify(result)]});
      const {diffs} = await previewQuantLabApply(mode, db);
      const diff = (suffix: string) => diffs.find(d => d.key === "MIDTERM_4H_" + suffix);
      assert.equal(diff("TREND_TP_R_MULTIPLE")?.nextValue, "4");
      assert.equal(diff("TREND_TP_R_MULTIPLE")?.changed, false);
      assert.equal(diff("TREND_MIN_ER")?.nextValue, "0.17");
      assert.equal(diff("KELTNER_MIN_ER")?.nextValue, mode === strategy ? "0.39" : undefined);
    }
    assert.equal((await db.execute("SELECT * FROM system_config")).rows.length, 0);
  } finally { db.close(); }
});

test("4H maintenance stays aligned after a slow run without replaying missed ticks", async t => {
  const close = Date.UTC(2026, 11, 18, 4);
  let now = close - 32_000;
  t.mock.method(Date, "now", () => now);
  const scheduler = createSerialTaskScheduler({
    name: "test-4h", ...MIDTERM_4H_SCHEDULE,
    task: () => { now = close + 320_000; },
  });
  try {
    scheduler.start();
    assert.equal(scheduler.getStatus().nextRunAt, new Date(close + 15_000).toISOString());
    await scheduler.trigger();
    assert.equal(scheduler.getStatus().nextRunAt, new Date(close + 615_000).toISOString());
    assert.equal(scheduler.getStatus().runCount, 1);
  } finally { scheduler.stop(); }
});

test("late 4H candles remain pending, recover once and deduplicate within the bar", async t => {
  const { setRuntimeConfigOverrides, clearRuntimeConfigOverrides } = await import("../../src/utils/runtimeConfig");
  const db = createClient({url:"file::memory:?cache=shared"});
  const previousEnv = { EXCHANGE: process.env.EXCHANGE, BINANCE_API_KEY: process.env.BINANCE_API_KEY,
    BINANCE_API_SECRET: process.env.BINANCE_API_SECRET, BINANCE_USE_TESTNET: process.env.BINANCE_USE_TESTNET };
  const settings = {
    MIDTERM_4H_TREND_ENGINE_ENABLED: true, MIDTERM_4H_TREND_SYMBOLS: "ETH,SOL",
    MIDTERM_4H_KELTNER_ENABLED: true, MIDTERM_4H_EMA20_ENABLED: true, OPERATION_SAFETY_MODE: "normal",
  };
  const close = Date.UTC(2026, 11, 18, 4);
  const calls: string[] = [];
  let late = true;
  const client = {
    getPositions: async () => [],
    getFuturesAccount: async () => ({ total: 100, available: 100, unrealisedPnl: 0 }),
    async getFuturesCandles(symbol: string, tf: string, limit: number) {
      calls.push(symbol);
      const ms = tf === "4h" ? 14400000 : 86400000;
      const bars = Array.from({length: limit}, (_,i) => ({
        t: Math.floor(close/ms)*ms - (limit-i)*ms, o:100,h:101,l:99,c:100,v:10,
      }));
      if (late && symbol === "SOL_USDT") bars.pop();
      return bars;
    },
  } as any;
  try {
    process.env.EXCHANGE = "binance";
    process.env.BINANCE_USE_TESTNET = "true";
    process.env.BINANCE_API_KEY = process.env.BINANCE_API_SECRET = "offline-fixture";
    const { quantDb } = await import("../../src/quant/storage");
    await quantDb.execute("CREATE TABLE IF NOT EXISTS system_config(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)");
    const { BinanceClient } = await import("../../src/services/binanceClient");
    t.mock.method(BinanceClient.prototype, "getAllContracts", async () =>
      ["ETH", "SOL"].map(base => ({ name: base + "_USDT", status: "TRADING", contractType: "PERPETUAL", quoteAsset: "USDT", marginAsset: "USDT" })));
    setRuntimeConfigOverrides(settings);
    await db.execute("CREATE TABLE system_config(key TEXT PRIMARY KEY, value TEXT)");
    await db.execute("CREATE TABLE positions(id,position_uid,symbol,side,quantity,entry_price,current_price,stop_loss,leverage,risk_profile,opened_at,intent_note,opened_strategy)");
    const first = await runMidTerm4hTrendScan({client,db,now:close+15000});
    assert.equal(first.evaluated,1,JSON.stringify(first));
    assert.equal(first.errors,1);
    late = false;
    const retry = await runMidTerm4hTrendScan({client,db,now:close+315000});
    assert.equal(retry.evaluated,1);
    assert.equal(retry.errors,0);
    assert.equal((await runMidTerm4hTrendScan({client,db,now:close+615000})).reason,"bar_already_evaluated");
    assert.equal(calls.filter(s => s === "BTC_USDT").length,4);
    assert.equal(calls.filter(s => s === "ETH_USDT").length,1);
    assert.equal(calls.filter(s => s === "SOL_USDT").length,2);
    assert.equal((await db.execute("SELECT * FROM midterm_trend_events WHERE status='evaluated'")).rows.length,2);
    // A managed position outside both the configured pool and directory still gets exit checks.
    await db.execute("INSERT INTO positions(symbol, side, quantity, entry_price, opened_strategy) VALUES('ADA','long',1,100,'midterm_4h_ema20_gtx')");
    const paused = await runMidTerm4hTrendScan({client,db,now:close+620000,allowNewEntries:false});
    assert.equal(paused.placed,0);
    assert.equal(paused.errors,0);
    assert.equal(calls.filter(s => s === "ADA_USDT").length,1);
  } finally {
    clearRuntimeConfigOverrides(Object.keys(settings));
    for (const [key,value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    db.close();
  }
});
