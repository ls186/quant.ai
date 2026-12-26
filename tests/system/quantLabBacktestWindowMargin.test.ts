import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import {
  loadQuantLabSimulationInputs, runMidTerm4hSimulation, runRange15mSimulation,
  type QuantLabBacktestConfig, type QuantLab4hEvalCache, type QuantLabBacktestResult,
} from "../../src/backtesting/quantLabBacktester";
import { createReplayMargin } from "../../src/backtesting/quantLabMargin";
import { createClient } from "@libsql/client";
import { clearRuntimeConfigOverrides, setRuntimeConfigOverrides } from "../../src/utils/runtimeConfig";

const H = 3600000, M = H / 4;
const meta = { cachedSymbols: 0, fetchedSymbols: 0, startedAt: 0 };
const cfg: QuantLabBacktestConfig = {
  strategy: "range_reversion_15m_gtx", symbols: ["ETH"], days: 60, initialEquity: 1000,
  riskPercent: 2, maxConcurrent: 5, folds: 2, maxHourAdx: 100, min2hReturnPct: 0,
  rsi14Oversold: 45, rsi7Oversold: 45,
};
function deterministic({ id, createdAt, durationMs, ...result }: QuantLabBacktestResult) {
  return result;
}

async function main() {
  Object.assign(process.env, {
    ACCOUNT_GLOBAL_MAX_COMBINED_MARGIN_PCT: "0.90", CRYPTO_GLOBAL_MAX_GROSS_MARGIN_PCT: "0.90",
    CRYPTO_GLOBAL_MAX_NET_SIDE_NOTIONAL_MULT: "0",
  });
  const bars = Array.from({ length: 313 }, (_, i) => {
    const c = 100 + Math.sin(i * 0.4);
    return { t: i * M, o: c, h: c + 0.36, l: c - 0.36, c, v: 100 };
  });
  const future = [313, 314].map(i => ({ ...bars[312], t: i * M, c: 120, h: 121 }));
  const range = (rows: typeof bars, end = 313 * M, overrides = {}) =>
    runRange15mSimulation({ ...cfg, ...overrides }, new Map([["ETH", rows]]), 311 * M, end, meta);
  const closed = range(bars);
  assert.equal(closed.recentTrades[0].exitReason, "end_of_test");
  assert.equal(closed.recentTrades[0].exitTime, 313 * M);
  assert.equal(closed.recentTrades[0].exitPrice, 99.239745);
  for (const end of [313 * M, 313 * M + M / 2]) {
    assert.deepEqual(deterministic(range([...bars, ...future], end)), deterministic(range(bars, end)));
  }
  assert.equal(range(bars, 313 * M - 1).summary.trades, 0);
  const stop = [...bars.slice(0, 312), { ...bars[312], l: 95 }];
  const stopped = range(stop);
  assert.equal(stopped.recentTrades[0].exitReason, "stop_loss");
  assert.equal(stopped.summary.maxGrossMarginPct, 20);
  assert.equal(range(stop, 313 * M, { leverage: 1, maxTotalMarginUsdt: 40 }).recentTrades[0].notional, 40);

  const start = 840 * H;
  const hours = Array.from({ length: 842 }, (_, i) => ({ t: i * H, o: 101, c: 101, h: 102, l: 100, v: 1 }));
  const ema = { ...cfg, strategy: "midterm_4h_ema20_gtx" as const, grossMarginLimit: 0.20 };
  function trend(rows: typeof hours, symbols = ["ETH"], end = start + 2 * H, source?: Map<string, typeof hours>, limit = 0.2) {
    const cache: QuantLab4hEvalCache = new Map();
    for (const symbol of symbols) cache.set(`${start}:${symbol}`, { eSetup: {
      qualified: true, symbol, barClose: start, side: "long", limitPrice: 100,
      stopLoss: 95, takeProfit: 115, stopPct: 0.05, recommendedLeverage: 2, reason: "fixture",
      metrics: { ema20: 100, ema50: 99, ema100: 98, ema200: 97, adx14: 30, atr14: 1, er20: 0.5, distancePct: 0 },
    } });
    return runMidTerm4hSimulation({ ...ema, symbols, grossMarginLimit: limit }, source ?? new Map(symbols.map(s => [s, rows])),
      start, end, meta, new Map(), undefined, cache);
  }
  const extra = [842, 843].map(i => ({ ...hours[841], t: i * H, h: 125, c: 120 }));
  const held = trend(hours);
  assert.equal(held.recentTrades[0].exitReason, "end_of_test");
  assert.equal(held.recentTrades[0].exitTime, 842 * H);
  assert.equal(held.recentTrades[0].exitPrice, 101);
  assert.deepEqual(deterministic(trend([...hours, ...extra])), deterministic(held));
  assert.equal(trend(hours, ["ETH", "SOL"], 841 * H).summary.maxGrossMarginPct, 20);
  assert.equal(trend(hours.filter(b => b.t !== start - H)).summary.trades, 0);
  const crash = [...hours.slice(0, 841), { ...hours[841], l: 90 }];
  const fills = trend(crash, ["ETH", "SOL"]);
  assert.equal(fills.summary.maxAdmissionMarginPct, 20);
  assert.equal(fills.summary.trades, 2);
  assert.ok(fills.recentTrades.every(t => t.exitReason === "stop_loss" && t.pnlUsdt < 0));
  assert.equal(fills.recentTrades[1].notional, 300);
  assert.equal(fills.recentTrades[0].notional, 100); // both fills precede any stop
  assert.ok(trend([...hours.slice(0, 841), { ...hours[841], l: 96, c: 96 }], ["ETH", "SOL"])
    .summary.maxGrossMarginPct! > 20);

  // After marking a loss on ETH, SOL must resize while the third reservation stays locked.
  const delayed = new Map([["ETH", [...hours.slice(0, 841), { ...hours[841], l: 96, c: 96 }, { ...hours[841], t: 842 * H }]],
    ["SOL", [...hours.slice(0, 841), { ...hours[841], l: 101 }, { ...hours[841], t: 842 * H }]],
    ["XRP", [...hours.slice(0, 841), { ...hours[841], l: 101 }, { ...hours[841], t: 842 * H, l: 101 }]]]);
  const resized = trend(hours, ["ETH", "SOL", "XRP"], 843 * H, delayed, 0.4);
  assert.equal(resized.recentTrades.find(t => t.symbol === "SOL")?.notional, 290.4);
  assert.equal(resized.summary.maxAdmissionMarginPct, 40);

  // The 844h decision cannot consume an exit first observed at 845h.
  function dual(mode: "first" | "recycle" | "resting" | "tie" | "short", reverse = false,
    maxConcurrent = 1, ttlHours = 12, append = false) {
    const symbols = reverse ? ["SOL", "ETH"] : ["ETH", "SOL"];
    const cache: QuantLab4hEvalCache = new Map();
    for (const symbol of symbols) for (const barClose of [start, start + 4 * H]) {
      const enabled = mode === "tie" ? barClose === start : (symbol === "ETH") === (barClose === start);
      const gtx = mode === "resting" && symbol === "ETH";
      const setup = {
        symbol, barClose, side: mode === "short" ? "short" as const : "long" as const,
        closePrice: 100, limitPrice: 100, stopLoss: mode === "short" ? 105 : 95,
        takeProfit: 115, stopPct: 0.05, recommendedLeverage: 2, reason: "timing",
        metrics: { ema20: 100, ema50: 99, ema100: 98, ema200: 97, adx14: 30, atr14: 1,
          er20: 0.5, distancePct: 0, upperBand: 102, lowerBand: 98, extensionAtr: 0 },
      };
      cache.set(`${barClose}:${symbol}`, {
        kSetup: { ...setup, qualified: enabled && !gtx }, eSetup: { ...setup, qualified: enabled && gtx },
      });
    }
    const data = new Map(symbols.map(symbol => [symbol, Array.from({ length: append ? 849 : 846 }, (_, i) => {
      const hit = symbol === "ETH" && i === (mode === "first" || mode === "short" ? 840 : 844);
      const c = i >= 846 ? 150 : mode === "resting" && i < 844 ? 101 : 100;
      return { t: i * H, o: c, c, h: hit && mode === "short" ? 110 : c + 1,
        l: hit && mode !== "tie" ? 90 : c, v: 10 };
    })]));
    return runMidTerm4hSimulation({ ...cfg, strategy: "midterm_4h_dual_trend", symbols, ttlHours,
      fundingFilterMode: "off", maxConcurrent, grossMarginLimit: 0.30 }, data, start, 846 * H,
      meta, new Map(), undefined, cache);
  }
  for (const reverse of [false, true]) {
    for (const mode of ["first", "short"] as const) {
      const result = dual(mode, reverse);
      const eth = result.recentTrades.find(t => t.symbol === "ETH")!;
      assert.deepEqual([eth.entryTime / H, eth.exitTime / H, eth.exitReason, eth.pnlUsdt],
        [840, 841, "stop_loss", -15.42]);
      assert.equal(result.recentTrades[0].symbol, "SOL");
      assert.equal(result.summary.maxAdmissionMarginPct, 15);
      assert.deepEqual(deterministic(dual(mode, reverse, 1, 12, true)), deterministic(result));
    }
    for (const mode of ["recycle", "resting"] as const) {
      const single = dual(mode, reverse);
      assert.deepEqual(single.recentTrades.map(t => [t.symbol, t.exitTime / H, t.exitReason]),
        [["ETH", 845, "stop_loss"]]);
      const both = dual(mode, reverse, 2);
      assert.equal(both.summary.maxAdmissionMarginPct, 30);
      assert.ok(both.recentTrades.every(t => t.notional === 300));
      assert.equal(both.summary.trades, 2);
      assert.deepEqual(deterministic(dual(mode, reverse, 2, 12, true)), deterministic(both));
    }
    assert.equal(dual("tie", reverse).recentTrades[0].symbol, "ETH");
    assert.deepEqual(dual("resting", reverse, 1, 4).recentTrades.map(t => t.symbol), ["SOL"]);
    const symbols = reverse ? ["SOL", "ETH"] : ["ETH", "SOL"];
    const simultaneous = runRange15mSimulation({ ...cfg, symbols, maxConcurrent: 1 },
      new Map(symbols.map(sym => [sym, stop])), 311 * M, 313 * M, meta);
    assert.deepEqual(simultaneous.recentTrades.map(t => t.symbol), ["ETH"]);
  }

  const book = createReplayMargin({ grossMarginLimit: 0.2, maxNetSideNotionalMult: 0.4 }, () => 1000,
    new Map([["ETH", { symbol: "ETH", side: "long", notional: 200, leverage: 2, entryPrice: 100 }]]),
    new Map([["SOL", { side: "long", notional: 100, leverage: 2 }]]));
  book.marks.set("ETH", 90);
  assert.equal(book.budget("short", 4).notional, 184);
  assert.equal(createReplayMargin({ grossMarginLimit: 1 }, () => 1000, new Map()).budget("short", 1).notional, 900);
  assert.equal(book.budget("long", 4).notional, 92);
  assert.equal(createReplayMargin({}, () => 0, new Map()).budget("long", 2).notional, 0);
  process.env.ACCOUNT_GLOBAL_MAX_COMBINED_MARGIN_PCT = "0.10";
  process.env.CRYPTO_GLOBAL_MAX_NET_SIDE_NOTIONAL_MULT = "0.2";
  setRuntimeConfigOverrides({ ACCOUNT_GLOBAL_MAX_COMBINED_MARGIN_PCT: 0.12,
    CRYPTO_GLOBAL_MAX_GROSS_MARGIN_PCT: 0.15, CRYPTO_GLOBAL_MAX_NET_SIDE_NOTIONAL_MULT: 0.5 });
  for (const config of [cfg, ema]) {
    const rows = config === cfg ? bars : hours;
    const step = config === cfg ? M : H;
    const inputs = await loadQuantLabSimulationInputs(config, {
      now: rows.length * step, loadBars: async () => [...rows, ...(config === cfg ? future : extra)],
    });
    assert.deepEqual(inputs.barsBySymbol.get("BTC"), rows);
    assert.equal(inputs.config.grossMarginLimit, 0.12);
    assert.equal(inputs.config.maxNetSideNotionalMult, 0.5);
    const frozen = JSON.parse(JSON.stringify(inputs.config));
    assert.deepEqual(frozen.marginSnapshot, { combined: 0.12, crypto: 0.15, side: 0.5 });
    assert.equal(createReplayMargin(frozen, () => 1000, new Map()).budget("long", 2).notional, 240);
  }
  for (const bad of ["", "0.09", "1.1", "0.2x", "1e-1"]) {
    setRuntimeConfigOverrides({ ACCOUNT_GLOBAL_MAX_COMBINED_MARGIN_PCT: bad });
    await assert.rejects(loadQuantLabSimulationInputs(cfg, { loadBars: async () => [] }), /联合保证金/);
  }
  const key = "ACCOUNT_GLOBAL_MAX_COMBINED_MARGIN_PCT";
  clearRuntimeConfigOverrides([key]);
  const db = createClient({ url: "file::memory:" });
  try {
    const read = () => loadQuantLabSimulationInputs(cfg, { db, loadBars: async () => [] });
    await assert.rejects(read(), /system_config/);
    await db.execute("CREATE TABLE system_config (key TEXT PRIMARY KEY, value TEXT)");
    assert.equal((await read()).config.marginSnapshot?.combined, 0.1);
    delete process.env[key];
    assert.equal((await read()).config.marginSnapshot?.combined, 0.9);
    await db.execute({ sql: "INSERT INTO system_config VALUES (?, '0.25')", args: ["runtime:" + key] });
    const prior = await read();
    assert.equal(prior.config.marginSnapshot?.combined, 0.25);
    await db.execute("UPDATE system_config SET value='0.11'");
    assert.equal((await read()).config.marginSnapshot?.combined, 0.11);
    assert.equal(createReplayMargin(prior.config, () => 1000, new Map()).limits.marginSnapshot.combined, 0.25);
    await db.execute("UPDATE system_config SET value=NULL");
    await assert.rejects(read(), /联合保证金/);
  } finally {
    db.close();
  }
  assert.throws(() => createReplayMargin({ marginSnapshot: { combined: 0, side: 0, crypto: 0.9 } },
    () => 1000, new Map()), /联合保证金/);
}
main().then(() => { console.log("PASS quantLabBacktestWindowMargin"); process.exit(0); })
  .catch(error => { console.error(error); process.exit(1); });
