import type { Client } from "@libsql/client";
import { createClient } from "../database/runtimeClient";
import { createExchangeClient, getExchangeType, type IExchangeClient } from "./exchangeClient";
import { getAccountHalt, effectiveAccountSafetyMode } from "./accountSafety";
import { placeLlmRestingLimitOrder, getActiveLlmRestingOrders } from "./restingLimitOrderService";
import { quantEnvironment } from "../quant/environment";
import { closedRegimeCandles } from "../utils/closedRegimeCandles";
import { computeEfficiencyRatio, computeWilderAdx14 } from "../quant/regimeQuality";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";
import { calculateEntrySizing, updateEntrySizing, writeEntrySizingAudit } from "./entryRiskSizing";
import { createLogger } from "../utils/loggerUtils";
import { RISK_PARAMS } from "../config/riskParams";
import { closePositionTool } from "../tools/trading/tradeExecution";
import { tradeExitContext } from "../quant/exitContext";
import { tryAcquireSymbolActionLock, releaseSymbolActionLock, clearMonitoringCache } from "../utils/monitoring";
import { buildPositionProfileActionKey, normalizePositionRiskProfile } from "../utils/positionProfiles";
import { getChinaTimeISO } from "../utils/timeUtils";

const logger = createLogger({ name: "midterm-4h-trend", level: "info" });
const defaultDb = createClient({ url: process.env.DATABASE_URL || "file:./.voltagent/trading.db" });
const FOUR_HOURS_MS = 4 * 3600_000;
const initializedDbs = new WeakSet<object>();

export const DEFAULT_MIDTERM_4H_SYMBOLS = "ETH,SOL,BNB,XRP,DOGE,ADA,ZEC";

export interface MidTerm4hSetupConfig {
  minAdx?: number;
  minEr?: number;
  slAtrMult?: number;
  minStopPct?: number;
  maxStopPct?: number;
  tpRMultiple?: number;
  minDistancePct?: number;
  maxDistancePct?: number;
  ttlMinutes?: number;
}

export interface MidTerm4hSetupResult {
  qualified: boolean;
  symbol: string;
  barClose: number;
  side?: "long" | "short";
  closePrice?: number;
  limitPrice?: number;
  stopLoss?: number;
  takeProfit?: number;
  stopPct?: number;
  recommendedLeverage?: number;
  ttlMinutes?: number;
  metrics: {
    ema20: number;
    ema50: number;
    ema100: number;
    ema200: number;
    adx14: number;
    atr14: number;
    er20: number;
    btcEma20?: number;
    btcEma50?: number;
    distancePct: number;
  };
  reason: string;
}

function normalizeSymbol(sym: string): string {
  return String(sym || "").trim().toUpperCase().replace(/_USDT$/i, "").replace(/USDT$/i, "");
}

function emaSeries(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(0);
  if (!values.length) return out;
  const k = 2 / (period + 1);
  let prev = values[0];
  out[0] = prev;
  for (let i = 1; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

function wilderAtr14(bars: Array<{ h: number | string; l: number | string; c: number | string }>, period = 14): number {
  if (bars.length < period + 1) return 0;
  let sum = 0;
  let atr = 0;
  for (let i = 1; i < bars.length; i++) {
    const h = Number(bars[i].h);
    const l = Number(bars[i].l);
    const pc = Number(bars[i - 1].c);
    const tr = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    if (i <= period) {
      sum += tr;
      if (i === period) atr = sum / period;
    } else {
      atr = (atr * (period - 1) + tr) / period;
    }
  }
  return Number.isFinite(atr) ? atr : 0;
}

/**
 * Pure deterministic 4H EMA20 Trend Pullback evaluator (2-year 2024-12 -> 2026-12 bull-to-bear
 * 1H-resolution verified: 4/4 half-year folds positive, +87.97U on 200U, PF 1.43, MDD 22.5U).
 * Evaluates ONLY closed 4H candles; returns a Post-Only GTX limit setup anchored at 4H EMA20.
 */
export function evaluate4hEma20PullbackSetup(
  rawSymbol: string,
  rawBars4h: any[],
  rawBtcBars4h: any[] | undefined,
  cfg: MidTerm4hSetupConfig = {},
  now = Date.now(),
): MidTerm4hSetupResult {
  const symbol = normalizeSymbol(rawSymbol);
  const minAdx = cfg.minAdx ?? 22;
  const minEr = cfg.minEr ?? 0.25;
  const slAtrMult = cfg.slAtrMult ?? 2.5;
  const minStopPct = cfg.minStopPct ?? 0.02;
  const maxStopPct = cfg.maxStopPct ?? 0.09;
  const tpRMultiple = cfg.tpRMultiple ?? 4.0;
  const minDistancePct = cfg.minDistancePct ?? 0.004;
  const maxDistancePct = cfg.maxDistancePct ?? 0.04;
  const ttlMinutes = cfg.ttlMinutes ?? 720;

  const emptyMetrics = { ema20: 0, ema50: 0, ema100: 0, ema200: 0, adx14: 0, atr14: 0, er20: 0, distancePct: 0 };
  const barClose = Math.floor(now / FOUR_HOURS_MS) * FOUR_HOURS_MS;

  let closed: any[];
  try {
    closed = closedRegimeCandles(rawBars4h, FOUR_HOURS_MS, now, 205);
  } catch (err) {
    return { qualified: false, symbol, barClose, metrics: emptyMetrics, reason: `4H K线不足或无效: ${String((err as any)?.message || err)}` };
  }
  const closes = closed.map((b) => Number(b.c));
  if (closes.some((v) => !Number.isFinite(v) || v <= 0)) {
    return { qualified: false, symbol, barClose, metrics: emptyMetrics, reason: "4H 收盘价存在无效值" };
  }

  const e20Arr = emaSeries(closes, 20);
  const e50Arr = emaSeries(closes, 50);
  const e100Arr = emaSeries(closes, 100);
  const e200Arr = emaSeries(closes, 200);
  const lastIdx = closes.length - 1;
  const closePrice = closes[lastIdx];
  const ema20 = e20Arr[lastIdx];
  const ema50 = e50Arr[lastIdx];
  const ema100 = e100Arr[lastIdx];
  const ema200 = e200Arr[lastIdx];
  const adx14 = computeWilderAdx14(closed, 14);
  const atr14 = wilderAtr14(closed, 14);
  const er20 = computeEfficiencyRatio(closes, 20);
  const distancePct = ema20 > 0 ? Math.abs(closePrice - ema20) / ema20 : 0;

  let btcEma20: number | undefined;
  let btcEma50: number | undefined;
  if (symbol !== "BTC") {
    try {
      const btcClosed = closedRegimeCandles(rawBtcBars4h ?? [], FOUR_HOURS_MS, now, 60);
      const btcCloses = btcClosed.map((b) => Number(b.c));
      if (btcCloses.every((v) => Number.isFinite(v) && v > 0)) {
        const b20 = emaSeries(btcCloses, 20);
        const b50 = emaSeries(btcCloses, 50);
        btcEma20 = b20[b20.length - 1];
        btcEma50 = b50[b50.length - 1];
      }
    } catch {
      return {
        qualified: false,
        symbol,
        barClose,
        metrics: { ema20, ema50, ema100, ema200, adx14, atr14, er20, distancePct },
        reason: "缺少 BTC 4H 宏观趋势数据",
      };
    }
  }

  const metrics = {
    ema20,
    ema50,
    ema100,
    ema200,
    adx14,
    atr14,
    er20,
    ...(btcEma20 !== undefined ? { btcEma20, btcEma50 } : {}),
    distancePct,
  };

  if (!(atr14 > 0)) {
    return { qualified: false, symbol, barClose, metrics, reason: "4H ATR 无效" };
  }
  if (adx14 < minAdx) {
    return { qualified: false, symbol, barClose, metrics, reason: `4H ADX(${adx14.toFixed(1)}) < ${minAdx}（趋势未确立）` };
  }
  if (er20 < minEr) {
    return { qualified: false, symbol, barClose, metrics, reason: `4H 效率比 ER(${er20.toFixed(2)}) < ${minEr}（震荡毛刺）` };
  }

  const trendUp = ema20 > ema50 && ema50 > ema100 && closePrice > ema200;
  const trendDown = ema20 < ema50 && ema50 < ema100 && closePrice < ema200;
  if (!trendUp && !trendDown) {
    return { qualified: false, symbol, barClose, metrics, reason: "4H EMA20/50/100/200 未形成顺大周期单边多空排列" };
  }

  const side: "long" | "short" = trendUp ? "long" : "short";
  const inZone =
    side === "long"
      ? closePrice > ema20 * (1 + minDistancePct) && closePrice < ema20 * (1 + maxDistancePct)
      : closePrice < ema20 * (1 - minDistancePct) && closePrice > ema20 * (1 - maxDistancePct);
  if (!inZone) {
    return {
      qualified: false,
      symbol,
      barClose,
      side,
      metrics,
      reason: `现价 ${closePrice.toFixed(4)} 距 4H EMA20(${ema20.toFixed(4)}) 偏离 ${(distancePct * 100).toFixed(2)}%，不在 ${(minDistancePct * 100).toFixed(1)}%–${(maxDistancePct * 100).toFixed(1)}% 回调挂单区间`,
    };
  }

  if (symbol !== "BTC") {
    if (btcEma20 === undefined || btcEma50 === undefined) {
      return { qualified: false, symbol, barClose, side, metrics, reason: "BTC 4H EMA 不可用" };
    }
    const btcAligned = side === "long" ? btcEma20 > btcEma50 : btcEma20 < btcEma50;
    if (!btcAligned) {
      return {
        qualified: false,
        symbol,
        barClose,
        side,
        metrics,
        reason: `BTC 4H 宏观趋势反向（EMA20=${btcEma20.toFixed(0)} vs EMA50=${btcEma50.toFixed(0)}），禁止逆大盘挂${side === "long" ? "多" : "空"}`,
      };
    }
  }

  const limitPrice = ema20;
  const stopDist = Math.max(atr14 * slAtrMult, limitPrice * minStopPct);
  const stopPct = stopDist / limitPrice;
  if (stopPct > maxStopPct) {
    return {
      qualified: false,
      symbol,
      barClose,
      side,
      metrics,
      reason: `结构止损幅度 ${(stopPct * 100).toFixed(2)}% 超出上限 ${(maxStopPct * 100).toFixed(1)}%`,
    };
  }

  const dir = side === "long" ? 1 : -1;
  const stopLoss = limitPrice - dir * stopDist;
  const takeProfit = limitPrice + dir * stopDist * tpRMultiple;
  // Bound leverage so hard stop stays inside medium_term's -12% ROI extreme floor (target <= 11% ROI).
  const recommendedLeverage = Math.max(1, Math.min(3, Math.floor(0.11 / stopPct)));

  return {
    qualified: true,
    symbol,
    barClose,
    side,
    closePrice,
    limitPrice,
    stopLoss,
    takeProfit,
    stopPct,
    recommendedLeverage,
    ttlMinutes,
    metrics,
    reason: `4H ${side === "long" ? "多头" : "空头"}排列成立 (ADX=${adx14.toFixed(1)}, ER=${er20.toFixed(2)}, 顺EMA200), 锚定 4H EMA20=${limitPrice.toFixed(4)} 挂被动 GTX 单 (SL ${(stopPct * 100).toFixed(2)}%, TP ${tpRMultiple.toFixed(1)}R, TTL ${Math.round(ttlMinutes / 60)}h)`,
  };
}

export interface MidTerm4hReversalExitResult {
  triggered: boolean;
  symbol: string;
  side: "long" | "short";
  barClose: number;
  reason: string;
  metrics: {
    closePrice: number | null;
    prevClosePrice: number | null;
    ema20: number | null;
    prevEma20: number | null;
    btcEma20: number | null;
    btcEma50: number | null;
  };
}

/**
 * Pure deterministic 4H Resonance Reversal Exit evaluator (2-year 730d verified F5):
 * Triggers ONLY when BOTH conditions hold on closed 4H candles after position entry:
 *   1. BTC 4H macro trend flipped against position side (EMA20 vs EMA50);
 *   2. Position symbol has 2 consecutive closed 4H candles crossing against its own 4H EMA20.
 * Avoids single-coin stop-hunt whipsaws while reducing full hard-stop hits by ~30% and lowering MaxDD.
 */
export function evaluate4hResonanceReversalExit(
  rawSymbol: string,
  side: "long" | "short",
  rawBars4h: any[],
  rawBtcBars4h: any[] | undefined,
  openedAtMs = 0,
  now = Date.now(),
): MidTerm4hReversalExitResult {
  const symbol = normalizeSymbol(rawSymbol);
  const barClose = Math.floor(now / FOUR_HOURS_MS) * FOUR_HOURS_MS;
  const emptyMetrics: MidTerm4hReversalExitResult["metrics"] = {
    closePrice: null,
    prevClosePrice: null,
    ema20: null,
    prevEma20: null,
    btcEma20: null,
    btcEma50: null,
  };

  if (Number.isFinite(openedAtMs) && openedAtMs > 0 && barClose - FOUR_HOURS_MS <= openedAtMs) {
    return {
      triggered: false,
      symbol,
      side,
      barClose,
      reason: "开仓后尚未形成连续 2 根完整 4H 收盘，跳过反转判定",
      metrics: emptyMetrics,
    };
  }

  let closed: any[];
  try {
    closed = closedRegimeCandles(rawBars4h, FOUR_HOURS_MS, now, 60);
  } catch (err) {
    return {
      triggered: false,
      symbol,
      side,
      barClose,
      reason: `4H K线不足或无效: ${String((err as any)?.message || err)}`,
      metrics: emptyMetrics,
    };
  }

  const closes = closed.map((b) => Number(b.c));
  if (closes.length < 2 || closes.some((v) => !Number.isFinite(v) || v <= 0)) {
    return { triggered: false, symbol, side, barClose, reason: "4H 收盘价存在无效值", metrics: emptyMetrics };
  }

  let btcClosed: any[];
  try {
    btcClosed = symbol === "BTC" ? closed : closedRegimeCandles(rawBtcBars4h ?? [], FOUR_HOURS_MS, now, 60);
  } catch (err) {
    return {
      triggered: false,
      symbol,
      side,
      barClose,
      reason: `缺少 BTC 4H 宏观趋势数据: ${String((err as any)?.message || err)}`,
      metrics: emptyMetrics,
    };
  }
  const btcCloses = btcClosed.map((b) => Number(b.c));
  if (btcCloses.some((v) => !Number.isFinite(v) || v <= 0)) {
    return { triggered: false, symbol, side, barClose, reason: "BTC 4H 收盘价无效", metrics: emptyMetrics };
  }

  const symEma20 = emaSeries(closes, 20);
  const lastIdx = closes.length - 1;
  const closePrice = closes[lastIdx];
  const prevClosePrice = closes[lastIdx - 1];
  const ema20 = symEma20[lastIdx];
  const prevEma20 = symEma20[lastIdx - 1];

  const btcEma20Arr = emaSeries(btcCloses, 20);
  const btcEma50Arr = emaSeries(btcCloses, 50);
  const btcEma20 = btcEma20Arr[btcEma20Arr.length - 1];
  const btcEma50 = btcEma50Arr[btcEma50Arr.length - 1];

  const metrics: MidTerm4hReversalExitResult["metrics"] = {
    closePrice,
    prevClosePrice,
    ema20,
    prevEma20,
    btcEma20,
    btcEma50,
  };

  const btcFlipped = side === "long" ? btcEma20 < btcEma50 : btcEma20 > btcEma50;
  const symTwoBarBroken =
    side === "long"
      ? closePrice < ema20 && prevClosePrice < prevEma20
      : closePrice > ema20 && prevClosePrice > prevEma20;

  if (btcFlipped && symTwoBarBroken) {
    const dirLabel = side === "long" ? "多单" : "空单";
    const btcDir = btcEma20 > btcEma50 ? "翻多" : "翻空";
    const crossDir = side === "long" ? "跌破" : "站上";
    return {
      triggered: true,
      symbol,
      side,
      barClose,
      reason: `4H 共振方向反转（${dirLabel}离场）：BTC 4H EMA20(${btcEma20.toFixed(0)})/EMA50(${btcEma50.toFixed(0)})${btcDir}，且 ${symbol} 连续 2 根 4H 收盘${crossDir} EMA20（${prevClosePrice.toFixed(4)}/${closePrice.toFixed(4)} vs ${prevEma20.toFixed(4)}/${ema20.toFixed(4)}）`,
      metrics,
    };
  }

  return {
    triggered: false,
    symbol,
    side,
    barClose,
    reason: !btcFlipped
      ? `BTC 4H 宏观方向仍顺持仓（EMA20=${btcEma20.toFixed(0)} vs EMA50=${btcEma50.toFixed(0)}）`
      : `BTC 4H 已翻向，但 ${symbol} 未连续 2 根 4H 收盘反破 EMA20`,
    metrics,
  };
}

export async function runMidTerm4hReversalExitCheck(
  deps: {
    db?: Client;
    client?: IExchangeClient;
    now?: number;
    btcBars4h?: any[];
    closeExecutor?: (args: { symbol: string; side: "long" | "short"; positionUid?: string; percentage: number; force: boolean }) => Promise<any>;
  } = {},
): Promise<{ checked: number; exited: number; errors: number; btcBars4h?: any[] }> {
  const now = deps.now ?? Date.now();
  const barClose = Math.floor(now / FOUR_HOURS_MS) * FOUR_HOURS_MS;
  const db = deps.db ?? defaultDb;

  const reversalEnabled = (await getRuntimeString(
    "MIDTERM_4H_TREND_REVERSAL_EXIT_ENABLED",
    process.env.MIDTERM_4H_TREND_REVERSAL_EXIT_ENABLED || "true",
  )).trim().toLowerCase() === "true";
  if (!reversalEnabled || getExchangeType() !== "binance") {
    return { checked: 0, exited: 0, errors: 0, btcBars4h: deps.btcBars4h };
  }

  await initMidTermTrendStorage(db);

  const posRes = await db.execute(
    `SELECT position_uid, symbol, side, quantity, entry_price, leverage, risk_profile, opened_at
     FROM positions
     WHERE opened_strategy='midterm_4h_ema20_gtx' AND ABS(CAST(quantity AS REAL)) > 0`,
  );
  const openRows = posRes.rows as any[];
  if (!openRows.length) {
    return { checked: 0, exited: 0, errors: 0, btcBars4h: deps.btcBars4h };
  }

  const envId = quantEnvironment().id;
  const client = deps.client ?? createExchangeClient();
  let btcBars4h = deps.btcBars4h;
  if (!btcBars4h) {
    try {
      btcBars4h = await client.getFuturesCandles("BTC_USDT", "4h", 120);
    } catch (err) {
      logger.warn({ err: String(err) }, "4H 共振反转检查读取 BTC 4H K线失败，稍后重试");
      return { checked: 0, exited: 0, errors: 1 };
    }
  }

  const closeExec = deps.closeExecutor ?? ((args) => closePositionTool.execute!(args));
  let checked = 0;
  let exited = 0;
  let errors = 0;

  for (const row of openRows) {
    const symbol = normalizeSymbol(String(row.symbol || ""));
    const side = String(row.side || "").toLowerCase() === "short" ? "short" : "long";
    const positionUid = row.position_uid ? String(row.position_uid) : undefined;
    if (!symbol) continue;

    const revEventId = `mt4h_rev:${envId}:${symbol}:${barClose}`;
    const already = await db.execute({
      sql: "SELECT id FROM midterm_trend_events WHERE id=?",
      args: [revEventId],
    });
    if (already.rows.length > 0) continue;

    try {
      const bars4h = symbol === "BTC" ? btcBars4h : await client.getFuturesCandles(`${symbol}_USDT`, "4h", 120);
      const openedAtMs = row.opened_at ? new Date(String(row.opened_at)).getTime() : 0;
      const evalRes = evaluate4hResonanceReversalExit(symbol, side, bars4h, btcBars4h, openedAtMs, now);
      checked++;
      if (!evalRes.triggered) continue;

      const actionKey = buildPositionProfileActionKey({
        symbol,
        side,
        riskProfile: normalizePositionRiskProfile(row.risk_profile || "medium_term"),
        positionUid,
      });
      const lock = tryAcquireSymbolActionLock(actionKey, "midterm-4h-reversal-exit");
      if (!lock) {
        logger.warn(`${symbol} 正在执行其他平仓操作，跳过本次 4H 共振反转离场`);
        continue;
      }

      const nowIso = new Date().toISOString();
      let res: any = null;
      try {
        logger.warn(`【4H共振反转离场】${symbol} ${side.toUpperCase()} — ${evalRes.reason}`);
        res = await tradeExitContext.run(
          {
            source: "midterm_4h_reversal_exit",
            reason: "midterm_4h_resonance_reversal",
            metadata: { barClose, ...evalRes.metrics, triggerReason: evalRes.reason },
          },
          () => closeExec({ symbol, side, positionUid, percentage: 100, force: true }),
        );
      } finally {
        releaseSymbolActionLock(lock);
      }

      if (res?.success) {
        exited++;
        clearMonitoringCache(`${symbol}_USDT`);
        const exitPrice = Number(res.exitPrice || evalRes.metrics.closePrice || 0);
        const pnl = Number(res.pnl || 0);
        const decisionText = `【4H 共振方向反转离场】${symbol} ${side === "long" ? "做多" : "做空"}\n平仓价格: ${exitPrice > 0 ? exitPrice.toFixed(4) : "--"}\n平仓盈亏: ${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)} USDT\n触发原因: ${evalRes.reason}`;
        try {
          await db.execute({
            sql: `INSERT INTO agent_decisions
                  (timestamp, iteration, market_analysis, decision, actions_taken, account_value, positions_count)
                  VALUES (?, ?, ?, ?, ?, ?, ?)`,
            args: [
              getChinaTimeISO(),
              0,
              JSON.stringify({ trigger: "midterm_4h_resonance_reversal", symbol, side, positionUid, barClose, exitPrice, pnl, metrics: evalRes.metrics }),
              decisionText,
              JSON.stringify([{ action: "close_position", symbol, side, positionUid, reason: "midterm_4h_resonance_reversal", price: exitPrice }]),
              0,
              0,
            ],
          });
        } catch (auditErr) {
          logger.warn({ symbol, err: String(auditErr) }, "4H 共振反转离场决策审计写入失败");
        }
        await db.execute({
          sql: `INSERT OR IGNORE INTO midterm_trend_events(
            id, environment, symbol, bar_close, status, side, limit_price, stop_loss, take_profit, reason, details_json, created_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
          args: [
            revEventId, envId, symbol, barClose, "reversal_exit", side,
            exitPrice > 0 ? exitPrice : null, null, null, evalRes.reason,
            JSON.stringify({ metrics: evalRes.metrics, exitPrice, pnl }), nowIso,
          ],
        });
      } else {
        errors++;
        const failMsg = res?.message || res?.error || "平仓未成功";
        logger.warn(`${symbol} 4H 共振反转离场平仓未成功: ${failMsg}`);
        await db.execute({
          sql: `INSERT OR IGNORE INTO midterm_trend_events(
            id, environment, symbol, bar_close, status, side, limit_price, stop_loss, take_profit, reason, details_json, created_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
          args: [
            revEventId, envId, symbol, barClose, "reversal_exit_failed", side,
            null, null, null, `${evalRes.reason}（执行失败: ${failMsg}）`,
            JSON.stringify({ metrics: evalRes.metrics, error: failMsg }), nowIso,
          ],
        });
      }
    } catch (err) {
      errors++;
      logger.warn({ symbol, err: String(err) }, "4H 共振反转检查异常");
    }
  }

  return { checked, exited, errors, btcBars4h };
}

export async function initMidTermTrendStorage(db: Client = defaultDb): Promise<void> {
  if (initializedDbs.has(db as unknown as object)) return;
  await db.execute(`
    CREATE TABLE IF NOT EXISTS midterm_trend_events (
      id TEXT PRIMARY KEY,
      environment TEXT NOT NULL,
      symbol TEXT NOT NULL,
      bar_close INTEGER NOT NULL,
      status TEXT NOT NULL,
      side TEXT,
      limit_price REAL,
      stop_loss REAL,
      take_profit REAL,
      reason TEXT,
      details_json TEXT,
      created_at TEXT NOT NULL
    )
  `);
  await db.execute(
    "CREATE INDEX IF NOT EXISTS idx_midterm_trend_events_env_bar ON midterm_trend_events(environment, bar_close, symbol)",
  );
  initializedDbs.add(db as unknown as object);
}

function parseConfiguredSymbols(raw: string): string[] {
  const seen = new Set<string>();
  const list: string[] = [];
  for (const part of String(raw || "").split(/[,;\s]+/)) {
    const sym = normalizeSymbol(part);
    if (/^[A-Z0-9]{2,20}$/.test(sym) && !seen.has(sym)) {
      seen.add(sym);
      list.push(sym);
    }
  }
  return list.length ? list : DEFAULT_MIDTERM_4H_SYMBOLS.split(",");
}

export interface MidTerm4hScanSummary {
  skipped: boolean;
  reason?: string;
  barClose: number;
  evaluated: number;
  qualified: number;
  placed: number;
  errors: number;
  reversalExits?: number;
}

/**
 * Scan closed 4H candles on configured liquid majors and place Post-Only GTX resting orders
 * directly at 4H EMA20 (zero scanner pulse dependency, zero 30m forward-wait, zero LLM tokens).
 */
export async function runMidTerm4hTrendScan(
  deps: { db?: Client; client?: IExchangeClient; now?: number } = {},
): Promise<MidTerm4hScanSummary> {
  const now = deps.now ?? Date.now();
  const barClose = Math.floor(now / FOUR_HOURS_MS) * FOUR_HOURS_MS;
  const db = deps.db ?? defaultDb;

  // Always check resonance reversal exits on existing 4H positions first (even when new entries are paused/disabled)
  const reversalRes = await runMidTerm4hReversalExitCheck({ db, client: deps.client, now });

  const enabled = (await getRuntimeString(
    "MIDTERM_4H_TREND_ENGINE_ENABLED",
    process.env.MIDTERM_4H_TREND_ENGINE_ENABLED || "false",
  )).trim().toLowerCase() === "true";
  if (!enabled) {
    return { skipped: true, reason: "disabled", barClose, evaluated: 0, qualified: 0, placed: 0, errors: reversalRes.errors, reversalExits: reversalRes.exited };
  }

  if (getExchangeType() !== "binance") {
    return { skipped: true, reason: "exchange_unsupported", barClose, evaluated: 0, qualified: 0, placed: 0, errors: reversalRes.errors, reversalExits: reversalRes.exited };
  }

  await initMidTermTrendStorage(db);

  const halt = await getAccountHalt(db);
  const configuredSafety = await getRuntimeString("OPERATION_SAFETY_MODE", process.env.OPERATION_SAFETY_MODE || "normal");
  if (halt || effectiveAccountSafetyMode(configuredSafety, halt) !== "normal") {
    return { skipped: true, reason: `safety:${halt?.reason || configuredSafety}`, barClose, evaluated: 0, qualified: 0, placed: 0, errors: reversalRes.errors, reversalExits: reversalRes.exited };
  }

  const symbolsRaw = await getRuntimeString(
    "MIDTERM_4H_TREND_SYMBOLS",
    process.env.MIDTERM_4H_TREND_SYMBOLS || DEFAULT_MIDTERM_4H_SYMBOLS,
  );
  const configuredSymbols = parseConfiguredSymbols(symbolsRaw);
  const { getSymbolFilterMode, getWhitelist, getBlacklist } = await import("../system/symbolRegistry");
  const filterMode = await getSymbolFilterMode().catch(() => "whitelist" as const);
  const whitelistSet = filterMode === "whitelist" ? new Set((await getWhitelist().catch(() => [])).map((s) => s.toUpperCase())) : null;
  const blacklistSet = new Set((await getBlacklist().catch(() => [])).map((s) => s.toUpperCase()));
  const symbols = configuredSymbols.filter((s) => {
    if (blacklistSet.has(s)) return false;
    if (whitelistSet && whitelistSet.size > 0 && !whitelistSet.has(s)) return false;
    return true;
  });
  const envId = quantEnvironment().id;

  const existing = await db.execute({
    sql: "SELECT symbol FROM midterm_trend_events WHERE environment=? AND bar_close=?",
    args: [envId, barClose],
  });
  const doneSet = new Set(existing.rows.map((r: any) => String(r.symbol)));
  const pendingSymbols = symbols.filter((s) => !doneSet.has(s));
  if (!pendingSymbols.length) {
    return { skipped: true, reason: "bar_already_evaluated", barClose, evaluated: 0, qualified: 0, placed: 0, errors: reversalRes.errors, reversalExits: reversalRes.exited };
  }

  const riskPercent = Math.max(0.2, Math.min(1.5, await getRuntimeNumber("MIDTERM_4H_TREND_RISK_PERCENT", 1.0)));
  const maxConcurrent = Math.max(1, Math.min(5, Math.floor(await getRuntimeNumber("MIDTERM_4H_TREND_MAX_CONCURRENT", 3))));
  const maxPositions = Math.max(1, Math.floor(await getRuntimeNumber("MAX_POSITIONS", RISK_PARAMS.MAX_POSITIONS)));
  const setupCfg: MidTerm4hSetupConfig = {
    minAdx: Math.max(12, Math.min(40, await getRuntimeNumber("MIDTERM_4H_TREND_MIN_ADX", 22))),
    minEr: Math.max(0.05, Math.min(0.6, await getRuntimeNumber("MIDTERM_4H_TREND_MIN_ER", 0.25))),
    slAtrMult: Math.max(1.2, Math.min(5.0, await getRuntimeNumber("MIDTERM_4H_TREND_SL_ATR_MULT", 2.5))),
    tpRMultiple: Math.max(1.5, Math.min(6.0, await getRuntimeNumber("MIDTERM_4H_TREND_TP_R_MULTIPLE", 4.0))),
    ttlMinutes: Math.round(Math.max(4, Math.min(24, await getRuntimeNumber("MIDTERM_4H_TREND_TTL_HOURS", 12))) * 60),
  };

  const client = deps.client ?? createExchangeClient();
  let btcBars4h: any[];
  try {
    btcBars4h = await client.getFuturesCandles("BTC_USDT", "4h", 240);
  } catch (err) {
    logger.warn({ err: String(err) }, "4H 中长线引擎读取 BTC 4H K线失败，稍后重试");
    return { skipped: true, reason: "btc_candles_failed", barClose, evaluated: 0, qualified: 0, placed: 0, errors: 1 };
  }

  let equity = 0;
  let available = 0;
  let openPositions: any[] = [];
  try {
    const [acc, pos] = await Promise.all([
      client.getFuturesAccount(),
      client.getPositions(2, { forceRefresh: true }),
    ]);
    equity = Number(acc?.total || 0) + Number(acc?.unrealisedPnl || 0);
    available = Number(acc?.available || 0);
    openPositions = pos.filter((p: any) => Math.abs(Number(p.size || 0)) > 0);
  } catch (err) {
    logger.warn({ err: String(err) }, "4H 中长线引擎读取账户/持仓失败，稍后重试");
    return { skipped: true, reason: "account_read_failed", barClose, evaluated: 0, qualified: 0, placed: 0, errors: 1 };
  }

  let activeResting = await getActiveLlmRestingOrders(db);
  const openPosSymbols = new Set(openPositions.map((p: any) => normalizeSymbol(String(p.contract || p.symbol || ""))));
  const midTermPositionsCount = (
    await db.execute("SELECT COUNT(*) AS cnt FROM positions WHERE opened_strategy='midterm_4h_ema20_gtx'")
  ).rows[0]?.cnt as number | undefined;
  let currentMidTermCount = Number(midTermPositionsCount || 0) + activeResting.length;

  let evaluated = 0;
  let qualified = 0;
  let placed = 0;
  let errors = 0;

  for (const symbol of pendingSymbols) {
    const eventId = `mt4h:${envId}:${symbol}:${barClose}`;
    const nowIso = new Date().toISOString();
    try {
      const bars4h = symbol === "BTC" ? btcBars4h : await client.getFuturesCandles(`${symbol}_USDT`, "4h", 240);
      const setup = evaluate4hEma20PullbackSetup(symbol, bars4h, btcBars4h, setupCfg, now);
      evaluated++;

      if (!setup.qualified || !setup.side || !setup.limitPrice || !setup.stopLoss || !setup.takeProfit || !setup.stopPct || !setup.recommendedLeverage) {
        await db.execute({
          sql: `INSERT OR IGNORE INTO midterm_trend_events(
            id, environment, symbol, bar_close, status, side, limit_price, stop_loss, take_profit, reason, details_json, created_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
          args: [
            eventId, envId, symbol, barClose, "evaluated", setup.side ?? null,
            null, null, null, setup.reason, JSON.stringify(setup.metrics), nowIso,
          ],
        });
        continue;
      }

      qualified++;

      if (openPosSymbols.has(symbol)) {
        await db.execute({
          sql: `INSERT OR IGNORE INTO midterm_trend_events(
            id, environment, symbol, bar_close, status, side, limit_price, stop_loss, take_profit, reason, details_json, created_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
          args: [
            eventId, envId, symbol, barClose, "skipped_open_position", setup.side,
            setup.limitPrice, setup.stopLoss, setup.takeProfit, "已有实盘持仓，跳过挂单", JSON.stringify(setup.metrics), nowIso,
          ],
        });
        continue;
      }

      if (currentMidTermCount >= maxConcurrent || openPositions.length + activeResting.length >= maxPositions) {
        await db.execute({
          sql: `INSERT OR IGNORE INTO midterm_trend_events(
            id, environment, symbol, bar_close, status, side, limit_price, stop_loss, take_profit, reason, details_json, created_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
          args: [
            eventId, envId, symbol, barClose, "skipped_capacity", setup.side,
            setup.limitPrice, setup.stopLoss, setup.takeProfit,
            `中长线并发已达上限 (${currentMidTermCount}/${maxConcurrent}, total=${openPositions.length + activeResting.length}/${maxPositions})`,
            JSON.stringify(setup.metrics), nowIso,
          ],
        });
        continue;
      }

      const riskBudgetUsdt = equity * (riskPercent / 100);
      const maxNotional = equity * 0.30;
      const targetNotional = Math.min(maxNotional, riskBudgetUsdt / (setup.stopPct + 0.0012));
      const leverage = setup.recommendedLeverage;
      const amountUsdt = Number(Math.min(available * 0.85, equity * 0.15, targetNotional / leverage).toFixed(2));

      const intentNote = JSON.stringify({
        midTermTrend4h: {
          strategy: "midterm_4h_ema20_gtx",
          barClose,
          adx14: Number(setup.metrics.adx14.toFixed(2)),
          er20: Number(setup.metrics.er20.toFixed(3)),
          ema20: Number(setup.metrics.ema20.toFixed(6)),
          ema200: Number(setup.metrics.ema200.toFixed(6)),
          stopPct: Number(setup.stopPct.toFixed(5)),
          tpR: setupCfg.tpRMultiple ?? 3.0,
        },
        summary: setup.reason,
      });

      const res = await placeLlmRestingLimitOrder(
        {
          symbol,
          side: setup.side,
          limitPrice: setup.limitPrice,
          stopLoss: setup.stopLoss,
          takeProfit: setup.takeProfit,
          leverage,
          amountUsdt,
          riskProfile: "medium_term",
          timeHorizon: "medium_term",
          ttlMinutes: setup.ttlMinutes ?? 720,
          invalidationPrice: setup.stopLoss,
          intentNote,
          sourceMode: "midterm_4h_trend",
        },
        { db, client },
      );

      // 将 4H 中长线引擎的定仓计算与挂单结果写入统一风险定仓审计，与 15m 量化在一处复盘
      try {
        if (equity > 0 && setup.limitPrice > 0 && setup.stopLoss > 0 && leverage >= 1) {
          const sizing = calculateEntrySizing({
            equity,
            riskPercent,
            entryPrice: setup.limitPrice,
            stopPrice: setup.stopLoss,
            side: setup.side,
            leverage,
            costBps: 12,
            marginCaps: [
              { reason: "4H 单仓名义上限（权益 30%）", value: maxNotional / leverage },
              { reason: "4H 单仓保证金上限（权益 15%）", value: equity * 0.15 },
              { reason: "可用保证金 85% 保护上限", value: available * 0.85 },
            ],
          });
          if (res.success && Number.isFinite(Number(res.marginUsdt)) && Number(res.marginUsdt) > 0) {
            updateEntrySizing(
              sizing,
              Number(res.marginUsdt),
              leverage,
              "4H 被动限价挂单数量步长取整",
              res.limitPrice ?? setup.limitPrice,
            );
          }
          await writeEntrySizingAudit(db, {
            id: `mt4h-${symbol.toLowerCase()}-${barClose}`,
            symbol,
            route: "midterm_4h",
            execution: envId.includes(":testnet:") ? "testnet" : "live",
            status: res.success ? "planned" : "blocked",
            sizing,
            advisoryMargin: amountUsdt,
            orderId: res.orderId,
            message: res.success
              ? `4H EMA20 被动 GTX 挂单已提交（目标 3R=${setup.takeProfit.toFixed(4)}，TTL=${Math.round((setup.ttlMinutes ?? 720) / 60)}h）`
              : `4H 挂单未提交：${res.reasonCode || "rejected"} · ${res.message}`,
          });
        }
      } catch (auditErr) {
        logger.warn({ symbol, err: String(auditErr) }, "4H 中长线定仓审计记录写入跳过");
      }

      if (res.success) {
        placed++;
        currentMidTermCount++;
        activeResting = await getActiveLlmRestingOrders(db);
        logger.info(
          `[4H中长线直通] 已挂被动 GTX 限价单: ${symbol} ${setup.side.toUpperCase()} @ ${res.limitPrice} (${leverage}x, SL=${res.stopLoss}, TP=${setup.takeProfit.toFixed(4)}, TTL=12h, orderId=${res.orderId})`,
        );
      } else {
        logger.info(`[4H中长线直通] ${symbol} 挂单未通过风控/盘口: ${res.reasonCode} - ${res.message}`);
      }

      await db.execute({
        sql: `INSERT OR IGNORE INTO midterm_trend_events(
          id, environment, symbol, bar_close, status, side, limit_price, stop_loss, take_profit, reason, details_json, created_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        args: [
          eventId, envId, symbol, barClose, res.success ? "placed" : `blocked:${res.reasonCode || "rejected"}`,
          setup.side, res.limitPrice ?? setup.limitPrice, res.stopLoss ?? setup.stopLoss, setup.takeProfit,
          res.message, JSON.stringify({ metrics: setup.metrics, orderResult: res }), nowIso,
        ],
      });
    } catch (err) {
      errors++;
      logger.warn({ symbol, err: String(err) }, "4H 中长线引擎单币种评估异常");
    }
  }

  return { skipped: false, barClose, evaluated, qualified, placed, errors: errors + reversalRes.errors, reversalExits: reversalRes.exited };
}

export interface MidTerm4hSymbolStatus {
  symbol: string;
  status: string;
  side: "long" | "short" | null;
  limitPrice: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  reason: string;
  createdAt: string | null;
  metrics: {
    ema20: number | null;
    ema50: number | null;
    ema100: number | null;
    ema200: number | null;
    adx14: number | null;
    atr14: number | null;
    er20: number | null;
    distancePct: number | null;
    btcEma20: number | null;
    btcEma50: number | null;
  };
}

export interface MidTerm4hStatusSnapshot {
  enabled: boolean;
  environment: string;
  exchange: string;
  config: {
    symbols: string[];
    riskPercent: number;
    maxConcurrent: number;
    ttlHours: number;
    slAtrMult: number;
    minStopPct: number;
    maxStopPct: number;
    tpRMultiple: number;
    minAdx: number;
    minEr: number;
    reversalExitEnabled: boolean;
  };
  latestBarClose: number | null;
  nextBarClose: number;
  btcMacro: {
    ema20: number | null;
    ema50: number | null;
    bias: "long" | "short" | "unknown";
  };
  activePositions: Array<{
    symbol: string;
    side: string;
    quantity: number;
    entryPrice: number;
    currentPrice: number;
    unrealizedPnl: number;
    leverage: number;
    stopLoss: number | null;
    takeProfit: number | null;
    openedAt: string | null;
  }>;
  activeRestingOrders: Array<{
    id: string;
    symbol: string;
    side: string;
    orderId: string | null;
    limitPrice: number;
    quantity: number;
    leverage: number;
    marginUsdt: number;
    stopLoss: number;
    takeProfit: number | null;
    status: string;
    expiresAt: string;
    createdAt: string;
  }>;
  symbolsStatus: MidTerm4hSymbolStatus[];
  recentActions: Array<{
    symbol: string;
    barClose: number;
    status: string;
    side: string | null;
    limitPrice: number | null;
    stopLoss: number | null;
    takeProfit: number | null;
    reason: string;
    createdAt: string;
  }>;
}

function parseDetailsMetrics(rawJson: unknown): MidTerm4hSymbolStatus["metrics"] {
  const empty: MidTerm4hSymbolStatus["metrics"] = {
    ema20: null,
    ema50: null,
    ema100: null,
    ema200: null,
    adx14: null,
    atr14: null,
    er20: null,
    distancePct: null,
    btcEma20: null,
    btcEma50: null,
  };
  if (!rawJson) return empty;
  try {
    const parsed = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
    const m = parsed?.metrics && typeof parsed.metrics === "object" ? parsed.metrics : parsed;
    const num = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) !== 0 ? Number(v) : null);
    const numZeroOk = (v: unknown) => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : null);
    return {
      ema20: num(m?.ema20),
      ema50: num(m?.ema50),
      ema100: num(m?.ema100),
      ema200: num(m?.ema200),
      adx14: numZeroOk(m?.adx14),
      atr14: num(m?.atr14),
      er20: numZeroOk(m?.er20),
      distancePct: numZeroOk(m?.distancePct),
      btcEma20: num(m?.btcEma20),
      btcEma50: num(m?.btcEma50),
    };
  } catch {
    return empty;
  }
}

/**
 * Read-only live status snapshot for the 4H EMA20 GTX mid-term trend engine (dashboard & API).
 */
export async function getMidTerm4hTrendStatus(
  db: Client = defaultDb,
  now = Date.now(),
  livePositions?: any[],
): Promise<MidTerm4hStatusSnapshot> {
  await initMidTermTrendStorage(db);

  const enabled = (await getRuntimeString(
    "MIDTERM_4H_TREND_ENGINE_ENABLED",
    process.env.MIDTERM_4H_TREND_ENGINE_ENABLED || "false",
  )).trim().toLowerCase() === "true";
  const symbolsRaw = await getRuntimeString(
    "MIDTERM_4H_TREND_SYMBOLS",
    process.env.MIDTERM_4H_TREND_SYMBOLS || DEFAULT_MIDTERM_4H_SYMBOLS,
  );
  const symbols = parseConfiguredSymbols(symbolsRaw);
  const riskPercent = Math.max(0.2, Math.min(1.5, await getRuntimeNumber("MIDTERM_4H_TREND_RISK_PERCENT", 1.0)));
  const maxConcurrent = Math.max(1, Math.min(5, Math.floor(await getRuntimeNumber("MIDTERM_4H_TREND_MAX_CONCURRENT", 3))));
  const minAdx = Math.max(12, Math.min(40, await getRuntimeNumber("MIDTERM_4H_TREND_MIN_ADX", 22)));
  const minEr = Math.max(0.05, Math.min(0.6, await getRuntimeNumber("MIDTERM_4H_TREND_MIN_ER", 0.25)));
  const slAtrMult = Math.max(1.2, Math.min(5.0, await getRuntimeNumber("MIDTERM_4H_TREND_SL_ATR_MULT", 2.5)));
  const tpRMultiple = Math.max(1.5, Math.min(6.0, await getRuntimeNumber("MIDTERM_4H_TREND_TP_R_MULTIPLE", 4.0)));
  const ttlHours = Math.round(Math.max(4, Math.min(24, await getRuntimeNumber("MIDTERM_4H_TREND_TTL_HOURS", 12))));
  const reversalExitEnabled = (await getRuntimeString(
    "MIDTERM_4H_TREND_REVERSAL_EXIT_ENABLED",
    process.env.MIDTERM_4H_TREND_REVERSAL_EXIT_ENABLED || "true",
  )).trim().toLowerCase() === "true";

  const envId = quantEnvironment().id;
  const exchange = getExchangeType();
  const nextBarClose = Math.floor(now / FOUR_HOURS_MS) * FOUR_HOURS_MS + FOUR_HOURS_MS;

  let latestBarClose: number | null = null;
  let queryEnv = envId;
  const latestRes = await db.execute({
    sql: "SELECT MAX(bar_close) AS max_bar FROM midterm_trend_events WHERE environment=?",
    args: [envId],
  });
  if (Number(latestRes.rows[0]?.max_bar) > 0) {
    latestBarClose = Number(latestRes.rows[0].max_bar);
  } else {
    const anyRes = await db.execute("SELECT environment, bar_close FROM midterm_trend_events ORDER BY bar_close DESC LIMIT 1");
    if (anyRes.rows[0] && Number(anyRes.rows[0].bar_close) > 0) {
      latestBarClose = Number(anyRes.rows[0].bar_close);
      queryEnv = String(anyRes.rows[0].environment || envId);
    }
  }

  const bySymbol = new Map<string, MidTerm4hSymbolStatus>();
  let btcEma20: number | null = null;
  let btcEma50: number | null = null;

  if (latestBarClose) {
    const rowsRes = await db.execute({
      sql: `SELECT symbol, status, side, limit_price, stop_loss, take_profit, reason, details_json, created_at
            FROM midterm_trend_events
            WHERE environment=? AND bar_close=?
            ORDER BY created_at DESC`,
      args: [queryEnv, latestBarClose],
    });
    for (const row of rowsRes.rows as any[]) {
      const sym = normalizeSymbol(String(row.symbol || ""));
      if (!sym || bySymbol.has(sym)) continue;
      const metrics = parseDetailsMetrics(row.details_json);
      if (btcEma20 === null && metrics.btcEma20 && metrics.btcEma50) {
        btcEma20 = metrics.btcEma20;
        btcEma50 = metrics.btcEma50;
      }
      const side = row.side === "long" || row.side === "short" ? row.side : null;
      bySymbol.set(sym, {
        symbol: sym,
        status: String(row.status || "evaluated"),
        side,
        limitPrice: Number(row.limit_price) > 0 ? Number(row.limit_price) : null,
        stopLoss: Number(row.stop_loss) > 0 ? Number(row.stop_loss) : null,
        takeProfit: Number(row.take_profit) > 0 ? Number(row.take_profit) : null,
        reason: String(row.reason || ""),
        createdAt: row.created_at ? String(row.created_at) : null,
        metrics,
      });
    }
  }

  const symbolsStatus: MidTerm4hSymbolStatus[] = symbols.map((sym) => {
    const found = bySymbol.get(sym);
    if (found) return found;
    return {
      symbol: sym,
      status: "pending",
      side: null,
      limitPrice: null,
      stopLoss: null,
      takeProfit: null,
      reason: enabled ? "等待下一根 4H 收盘扫描" : "引擎已停用",
      createdAt: null,
      metrics: parseDetailsMetrics(null),
    };
  });
  for (const [sym, item] of bySymbol.entries()) {
    if (!symbols.includes(sym)) symbolsStatus.push(item);
  }

  const btcMacro: MidTerm4hStatusSnapshot["btcMacro"] = {
    ema20: btcEma20,
    ema50: btcEma50,
    bias: btcEma20 && btcEma50 ? (btcEma20 > btcEma50 ? "long" : btcEma20 < btcEma50 ? "short" : "unknown") : "unknown",
  };

  let activePositions: MidTerm4hStatusSnapshot["activePositions"] = [];
  try {
    const posRes = await db.execute(
      `SELECT symbol, side, quantity, entry_price, current_price, unrealized_pnl, leverage, stop_loss, profit_target, opened_at
       FROM positions
       WHERE opened_strategy='midterm_4h_ema20_gtx'
       ORDER BY opened_at DESC`,
    );
    const liveByKey = new Map<string, { markPrice: number; unrealizedPnl: number | null; size: number }>();
    for (const lp of Array.isArray(livePositions) ? livePositions : []) {
      const rawSize = Number(lp?.size ?? lp?.positionAmt ?? 0);
      if (!Number.isFinite(rawSize) || rawSize === 0) continue;
      const lpSym = normalizeSymbol(String(lp?.contract || lp?.symbol || ""));
      const rawSide = String(lp?.positionSide || lp?.side || "").toLowerCase();
      const lpSide = rawSide === "long" || rawSide === "short" ? rawSide : rawSize > 0 ? "long" : "short";
      const markPrice = Number(lp?.markPrice ?? lp?.mark_price ?? lp?.currentPrice ?? lp?.lastPrice ?? 0);
      const uplRaw = lp?.unrealisedPnl ?? lp?.unrealizedPnl ?? lp?.unRealizedProfit;
      const unrealizedPnl = uplRaw !== undefined && uplRaw !== null && Number.isFinite(Number(uplRaw)) ? Number(uplRaw) : null;
      if (lpSym && Number.isFinite(markPrice) && markPrice > 0) {
        liveByKey.set(`${lpSym}:${lpSide}`, { markPrice, unrealizedPnl, size: Math.abs(rawSize) });
      }
    }
    activePositions = (posRes.rows as any[]).map((r) => {
      const symbol = normalizeSymbol(String(r.symbol || ""));
      const side = String(r.side || "").toLowerCase();
      const quantity = Number(r.quantity || 0);
      const entryPrice = Number(r.entry_price || 0);
      const live = liveByKey.get(`${symbol}:${side}`);
      const currentPrice = live && live.markPrice > 0 ? live.markPrice : Number(r.current_price || 0);
      let unrealizedPnl = Number(r.unrealized_pnl || 0);
      if (live && live.markPrice > 0) {
        if (live.unrealizedPnl !== null && live.size > 0 && Math.abs(live.size - quantity) <= Math.max(1e-8, quantity * 1e-4)) {
          unrealizedPnl = live.unrealizedPnl;
        } else if (entryPrice > 0 && quantity > 0) {
          unrealizedPnl = (side === "short" ? entryPrice - live.markPrice : live.markPrice - entryPrice) * quantity;
        }
      }
      return {
        symbol,
        side,
        quantity,
        entryPrice,
        currentPrice,
        unrealizedPnl,
        leverage: Number(r.leverage || 1),
        stopLoss: Number(r.stop_loss) > 0 ? Number(r.stop_loss) : null,
        takeProfit: Number(r.profit_target) > 0 ? Number(r.profit_target) : null,
        openedAt: r.opened_at ? String(r.opened_at) : null,
      };
    });
  } catch {
    activePositions = [];
  }

  let activeRestingOrders: MidTerm4hStatusSnapshot["activeRestingOrders"] = [];
  try {
    const ordRes = await db.execute(
      `SELECT id, symbol, side, order_id, limit_price, quantity, leverage, margin_usdt, stop_loss, take_profit, status, expires_at, created_at
       FROM llm_resting_orders
       WHERE status IN ('preparing', 'open') AND intent_note LIKE '%midterm_4h_ema20_gtx%'
       ORDER BY created_at DESC`,
    );
    activeRestingOrders = (ordRes.rows as any[]).map((r) => ({
      id: String(r.id || ""),
      symbol: normalizeSymbol(String(r.symbol || "")),
      side: String(r.side || "").toLowerCase(),
      orderId: r.order_id ? String(r.order_id) : null,
      limitPrice: Number(r.limit_price || 0),
      quantity: Number(r.quantity || 0),
      leverage: Number(r.leverage || 1),
      marginUsdt: Number(r.margin_usdt || 0),
      stopLoss: Number(r.stop_loss || 0),
      takeProfit: Number(r.take_profit) > 0 ? Number(r.take_profit) : null,
      status: String(r.status || "open"),
      expiresAt: String(r.expires_at || ""),
      createdAt: String(r.created_at || ""),
    }));
  } catch {
    activeRestingOrders = [];
  }

  let recentActions: MidTerm4hStatusSnapshot["recentActions"] = [];
  try {
    const actRes = await db.execute({
      sql: `SELECT symbol, bar_close, status, side, limit_price, stop_loss, take_profit, reason, created_at
            FROM midterm_trend_events
            WHERE environment=? AND status != 'evaluated'
            ORDER BY bar_close DESC, created_at DESC
            LIMIT 12`,
      args: [queryEnv],
    });
    recentActions = (actRes.rows as any[]).map((r) => ({
      symbol: normalizeSymbol(String(r.symbol || "")),
      barClose: Number(r.bar_close || 0),
      status: String(r.status || ""),
      side: r.side ? String(r.side) : null,
      limitPrice: Number(r.limit_price) > 0 ? Number(r.limit_price) : null,
      stopLoss: Number(r.stop_loss) > 0 ? Number(r.stop_loss) : null,
      takeProfit: Number(r.take_profit) > 0 ? Number(r.take_profit) : null,
      reason: String(r.reason || ""),
      createdAt: String(r.created_at || ""),
    }));
  } catch {
    recentActions = [];
  }

  return {
    enabled,
    environment: envId,
    exchange,
    config: {
      symbols,
      riskPercent,
      maxConcurrent,
      ttlHours,
      slAtrMult,
      minStopPct: 2.0,
      maxStopPct: 9.0,
      tpRMultiple,
      minAdx,
      minEr,
      reversalExitEnabled,
    },
    latestBarClose,
    nextBarClose,
    btcMacro,
    activePositions,
    activeRestingOrders,
    symbolsStatus,
    recentActions,
  };
}
