import { assertConditionalRiskClear, ConditionalRiskError } from "./conditionalRisk";
import { fetchCryptoRiskAccount, readCryptoRiskAccount, readCryptoRiskRows, CryptoRiskReadError } from "./cryptoRiskReads";
import { midTermEntryBudget } from "./midTermEntryBudget";
import { assertFreshMidTermEntry, readMidTermOpeningFills } from "./midTermEntryGuard";
import { assertEntryAuthorized } from "./instrumentEntryGuard";
import {trendMode, pinnedTrend, rankedTrend, stageTrend} from "../marketDiscovery/trendUniverse";
import { pinConfigured4h } from "../marketDiscovery/fourHourView";
import { prepareQuantOrder, submitQuantOrder, pendingQuantOrders, updateQuantOrder, type QuantOrderIntent } from "../quant/orderJournal";
import { confirmQuantOrder } from "../quant/orderConfirmation";
import { poolExchangeState, poolNear } from "../quant/positionPoolProof";
import { latchAccountHalt } from "./accountSafety";
import { assertQuantEnvironment } from "../quant/environment";
import type { Client } from "@libsql/client";
import { createClient } from "../database/runtimeClient";
import { createExchangeClient, getExchangeCapabilities, getExchangeType, type IExchangeClient } from "./exchangeClient";
import { inspectAndApplyAccountSafety, readEntryEvidence, assertAccountRiskIncreaseAllowed, getAccountHalt, effectiveAccountSafetyMode } from "./accountSafety";
import { tryAcquireTradeExecution } from "../utils/tradeExecutionLock";
import { placeLlmRestingLimitOrder, getActiveLlmRestingOrders } from "./restingLimitOrderService";
import { quantEnvironment } from "../quant/environment";
import { closedRegimeCandles } from "../utils/closedRegimeCandles";
import { computeEfficiencyRatio, computeWilderAdx14 } from "../quant/regimeQuality";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";
import { calculateEntrySizing, updateEntrySizing, writeEntrySizingAudit } from "./entryRiskSizing";
import { effectiveLocalStopPrice, writeTightenedSoftStopNote } from "../quant/softStop";
import { createLogger } from "../utils/loggerUtils";
import { RISK_PARAMS } from "../config/riskParams";
import { closePositionTool } from "../tools/trading/tradeExecution";
import { tradeExitContext } from "../quant/exitContext";
import { tryAcquireSymbolActionLock, releaseSymbolActionLock, clearMonitoringCache, markCooldown } from "../utils/monitoring";
import { buildExchangePositionKey, buildPositionProfileActionKey, normalizePositionRiskProfile } from "../utils/positionProfiles";
import { getChinaTimeISO } from "../utils/timeUtils";
import { resolveManualTimeoutOverride } from "./manualPositionOpsService";
import { ensureNativeProtection } from "./nativeProtection";
import {
  assertCryptoCrossEngineRiskBudget,
  ensureCryptoNativeProtectionOrEmergencyClose,
  submitManagedCryptoOrder,
} from "./cryptoOrderGateway";
import { stampTradeAttribution } from "./tradeSourceAttribution";
import { acquireAdmission, type Admission } from "../portfolio/admission";
import { evaluateCurrentEventRisk } from "./eventRiskOverlay";
import { alignOrderPrice, contractNumber, floorOrderQuantity, meetsMinimumNotional, readContractQuantityRules } from "../utils/orderUtils";
import {
  evaluateFundingCrowding,
  getSymbolFundingCrowding,
  normalizeFundingCrowdingMode,
  type FundingCrowdingMode,
  type FundingCrowdingStats,
} from "./fundingCrowdingFilter";

const logger = createLogger({ name: "midterm-4h-trend", level: "info" });
const defaultDb = createClient({ url: process.env.DATABASE_URL || "file:./.voltagent/trading.db" });
const FOUR_HOURS_MS = 4 * 3600_000;
export const MIDTERM_4H_SCHEDULE = { intervalMs: 5 * 60_000, alignOffsetMs: 15_000 } as const;
const DAY_MS = 24 * 3600_000;
const initializedDbs = new WeakSet<object>();

export const DEFAULT_MIDTERM_4H_SYMBOLS = "ETH,SOL,BNB,XRP,DOGE,ADA,ZEC";
export const MIDTERM_4H_EMA20_STRATEGY = "midterm_4h_ema20_gtx";
export const MIDTERM_4H_KELTNER_STRATEGY = "midterm_4h_keltner_trail";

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

function wilderAtrSeries(bars: Array<{ h: number | string; l: number | string; c: number | string }>, period = 14): number[] {
  const out = new Array<number>(bars.length).fill(0);
  if (bars.length < period + 1) return out;
  let sum = 0;
  let atr = 0;
  for (let i = 1; i < bars.length; i++) {
    const h = Number(bars[i].h);
    const l = Number(bars[i].l);
    const pc = Number(bars[i - 1].c);
    const tr = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    if (i <= period) {
      sum += tr;
      if (i === period) {
        atr = sum / period;
        out[i] = Number.isFinite(atr) ? atr : 0;
      }
    } else {
      atr = (atr * (period - 1) + tr) / period;
      out[i] = Number.isFinite(atr) ? atr : 0;
    }
  }
  return out;
}

function wilderAtr14(bars: Array<{ h: number | string; l: number | string; c: number | string }>, period = 14): number {
  const series = wilderAtrSeries(bars, period);
  return series.length ? series[series.length - 1] : 0;
}

function computeWilderRsi14(closes: number[], period = 14): number {
  if (closes.length <= period) return 50;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gain += diff;
    else loss -= diff;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + (diff > 0 ? diff : 0)) / period;
    avgLoss = (avgLoss * (period - 1) + (diff < 0 ? -diff : 0)) / period;
  }
  if (avgLoss <= 0) return 100;
  const rs = avgGain / avgLoss;
  const rsi = 100 - 100 / (1 + rs);
  return Number.isFinite(rsi) ? rsi : 50;
}

function extractBestBidAsk(book: any): { bid: number; ask: number } {
  const bids = Array.isArray(book?.bids) ? book.bids : [];
  const asks = Array.isArray(book?.asks) ? book.asks : [];
  const rawBid = bids[0];
  const rawAsk = asks[0];
  const bid = Number(Array.isArray(rawBid) ? rawBid[0] : (rawBid?.p ?? rawBid?.price ?? 0));
  const ask = Number(Array.isArray(rawAsk) ? rawAsk[0] : (rawAsk?.p ?? rawAsk?.price ?? 0));
  return { bid, ask };
}

export interface MidTerm4hKeltnerConfig {
  keltnerMult?: number;
  minEr?: number;
  maxExtAtr?: number;
  max48hMovePct?: number;
  /** 4H RSI(14) 极端衰竭拦截阈值：空单 RSI14 < 阈值、多单 RSI14 > (100-阈值) 时拒绝追突破；0=关闭，默认 25。 */
  rsiExhaustionThreshold?: number;
  slAtrMult?: number;
  minStopPct?: number;
  maxStopPct?: number;
  trailAtrMult?: number;
  maxHoldingHours?: number;
  requireDailyMacro?: boolean;
}

export interface MidTerm4hKeltnerSetupResult {
  qualified: boolean;
  symbol: string;
  barClose: number;
  side?: "long" | "short";
  closePrice?: number;
  stopLoss?: number;
  stopPct?: number;
  recommendedLeverage?: number;
  trailAtrMult?: number;
  maxHoldingHours?: number;
  metrics: {
    ema20: number;
    ema50: number;
    ema100: number;
    ema200: number;
    adx14: number;
    atr14: number;
    er20: number;
    upperBand: number;
    lowerBand: number;
    extensionAtr: number;
    move48hPct?: number;
    rsi14?: number;
    distancePct: number;
    btcEma20?: number;
    btcEma50?: number;
    btc1dEma20?: number;
    btc1dEma50?: number;
  };
  reason: string;
}

export interface Precomputed4hSliceIndicators {
  closes: number[];
  closePrice: number;
  prevClose: number;
  ema20: number;
  prevEma20: number;
  ema50: number;
  ema100: number;
  ema200: number;
  atr14: number;
  prevAtr14: number;
  adx14: number;
  er20: number;
  distancePct: number;
}

export interface PrecomputedBtcMacro {
  btc4hOk: boolean;
  btcEma20?: number;
  btcEma50?: number;
  btc1dOk: boolean;
  btc1dEma20?: number;
  btc1dEma50?: number;
}

export function precompute4hSliceIndicators(
  rawBars4h: any[],
  now = Date.now(),
): Precomputed4hSliceIndicators | { error: string } {
  let closed: any[];
  try {
    closed = closedRegimeCandles(rawBars4h, FOUR_HOURS_MS, now, 205);
  } catch (err) {
    return { error: `4H K线不足或无效: ${String((err as any)?.message || err)}` };
  }
  const closes = closed.map((b) => Number(b.c));
  if (closes.length < 205 || closes.some((v) => !Number.isFinite(v) || v <= 0)) {
    return { error: "4H 收盘价存在无效值" };
  }
  const e20Arr = emaSeries(closes, 20);
  const e50Arr = emaSeries(closes, 50);
  const e100Arr = emaSeries(closes, 100);
  const e200Arr = emaSeries(closes, 200);
  const atrArr = wilderAtrSeries(closed, 14);
  const lastIdx = closes.length - 1;
  const closePrice = closes[lastIdx];
  const ema20 = e20Arr[lastIdx];
  return {
    closes,
    closePrice,
    prevClose: closes[lastIdx - 1],
    ema20,
    prevEma20: e20Arr[lastIdx - 1],
    ema50: e50Arr[lastIdx],
    ema100: e100Arr[lastIdx],
    ema200: e200Arr[lastIdx],
    atr14: atrArr[lastIdx],
    prevAtr14: atrArr[lastIdx - 1],
    adx14: computeWilderAdx14(closed, 14),
    er20: computeEfficiencyRatio(closes, 20),
    distancePct: ema20 > 0 ? Math.abs(closePrice - ema20) / ema20 : 0,
  };
}

export function precomputeBtcMacro(
  rawBtcBars4h: any[] | undefined,
  rawBtcBars1d: any[] | undefined,
  now = Date.now(),
  includeDaily = true,
): PrecomputedBtcMacro {
  let btc4hOk = false;
  let btcEma20: number | undefined;
  let btcEma50: number | undefined;
  try {
    const btcClosed = closedRegimeCandles(rawBtcBars4h ?? [], FOUR_HOURS_MS, now, 60);
    btc4hOk = true;
    const btcCloses = btcClosed.map((b) => Number(b.c));
    if (btcCloses.every((v) => Number.isFinite(v) && v > 0)) {
      const b20 = emaSeries(btcCloses, 20);
      const b50 = emaSeries(btcCloses, 50);
      btcEma20 = b20[b20.length - 1];
      btcEma50 = b50[b50.length - 1];
    }
  } catch {
    btc4hOk = false;
  }

  let btc1dOk = false;
  let btc1dEma20: number | undefined;
  let btc1dEma50: number | undefined;
  if (includeDaily) {
    try {
      const btcDailyClosed = closedRegimeCandles(rawBtcBars1d ?? [], DAY_MS, now, 55);
      btc1dOk = true;
      const btcDailyCloses = btcDailyClosed.map((b) => Number(b.c));
      if (btcDailyCloses.every((v) => Number.isFinite(v) && v > 0)) {
        const d20 = emaSeries(btcDailyCloses, 20);
        const d50 = emaSeries(btcDailyCloses, 50);
        btc1dEma20 = d20[d20.length - 1];
        btc1dEma50 = d50[d50.length - 1];
      }
    } catch {
      btc1dOk = false;
    }
  }

  return { btc4hOk, btcEma20, btcEma50, btc1dOk, btc1dEma20, btc1dEma50 };
}

/**
 * Pure deterministic 4H Keltner Channel Breakout + Daily BTC Macro + Anti-Chase evaluator.
 * 3-year 16-coin bull->chop->bear empirical proof:
 *  - Standalone on 7 majors: 6/6 half-year folds positive, PF 1.58, CAGR 18.7%, MaxDD 12.5%, Calmar 1.50
 *  - Shared-account Dual-4H with EMA20 GTX + Funding Z-Block: 6/6 folds positive, PF 1.68, CAGR 34.4%, MaxDD 9.4%, Calmar 3.65.
 */
export function evaluate4hKeltnerBreakoutSetup(
  rawSymbol: string,
  rawBars4h: any[],
  rawBtcBars4h: any[] | undefined,
  rawBtcBars1d: any[] | undefined,
  cfg: MidTerm4hKeltnerConfig = {},
  now = Date.now(),
  precomputed?: { slice?: Precomputed4hSliceIndicators; btc?: PrecomputedBtcMacro },
): MidTerm4hKeltnerSetupResult {
  const symbol = normalizeSymbol(rawSymbol);
  const keltnerMult = cfg.keltnerMult ?? 2.2;
  const minEr = cfg.minEr ?? 0.20;
  const maxExtAtr = cfg.maxExtAtr ?? 0.6;
  const max48hMovePct = cfg.max48hMovePct ?? 10;
  const rsiExhaustionThreshold = cfg.rsiExhaustionThreshold ?? 25;
  const slAtrMult = cfg.slAtrMult ?? 2.5;
  const minStopPct = cfg.minStopPct ?? 0.02;
  const maxStopPct = cfg.maxStopPct ?? 0.10;
  const trailAtrMult = cfg.trailAtrMult ?? 2.8;
  const maxHoldingHours = cfg.maxHoldingHours ?? 336;
  const requireDailyMacro = cfg.requireDailyMacro !== false;

  const emptyMetrics: MidTerm4hKeltnerSetupResult["metrics"] = {
    ema20: 0, ema50: 0, ema100: 0, ema200: 0, adx14: 0, atr14: 0, er20: 0,
    upperBand: 0, lowerBand: 0, extensionAtr: 0, distancePct: 0,
  };
  const barClose = Math.floor(now / FOUR_HOURS_MS) * FOUR_HOURS_MS;

  const sliceData = precomputed?.slice ?? precompute4hSliceIndicators(rawBars4h, now);
  if ("error" in sliceData) {
    return { qualified: false, symbol, barClose, metrics: emptyMetrics, reason: sliceData.error };
  }
  const {
    closes,
    closePrice,
    prevClose,
    ema20,
    prevEma20,
    ema50,
    ema100,
    ema200,
    atr14,
    prevAtr14,
    adx14,
    er20,
    distancePct,
  } = sliceData;
  const lastIdx = closes.length - 1;

  const upperBand = ema20 + atr14 * keltnerMult;
  const lowerBand = ema20 - atr14 * keltnerMult;
  const prevUpper = prevEma20 + prevAtr14 * keltnerMult;
  const prevLower = prevEma20 - prevAtr14 * keltnerMult;

  let btcEma20: number | undefined;
  let btcEma50: number | undefined;
  if (symbol !== "BTC") {
    if (precomputed?.btc) {
      if (!precomputed.btc.btc4hOk) {
        return {
          qualified: false,
          symbol,
          barClose,
          metrics: { ema20, ema50, ema100, ema200, adx14, atr14, er20, upperBand, lowerBand, extensionAtr: 0, distancePct },
          reason: "缺少 BTC 4H 宏观趋势数据",
        };
      }
      btcEma20 = precomputed.btc.btcEma20;
      btcEma50 = precomputed.btc.btcEma50;
    } else {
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
          metrics: { ema20, ema50, ema100, ema200, adx14, atr14, er20, upperBand, lowerBand, extensionAtr: 0, distancePct },
          reason: "缺少 BTC 4H 宏观趋势数据",
        };
      }
    }
  }

  let btc1dEma20: number | undefined;
  let btc1dEma50: number | undefined;
  if (requireDailyMacro) {
    if (precomputed?.btc) {
      if (!precomputed.btc.btc1dOk) {
        return {
          qualified: false,
          symbol,
          barClose,
          metrics: {
            ema20, ema50, ema100, ema200, adx14, atr14, er20, upperBand, lowerBand, extensionAtr: 0, distancePct,
            ...(btcEma20 !== undefined ? { btcEma20, btcEma50 } : {}),
          },
          reason: "缺少 BTC 日线宏观趋势数据",
        };
      }
      btc1dEma20 = precomputed.btc.btc1dEma20;
      btc1dEma50 = precomputed.btc.btc1dEma50;
    } else {
      try {
        const btcDailyClosed = closedRegimeCandles(rawBtcBars1d ?? [], DAY_MS, now, 55);
        const btcDailyCloses = btcDailyClosed.map((b) => Number(b.c));
        if (btcDailyCloses.every((v) => Number.isFinite(v) && v > 0)) {
          const d20 = emaSeries(btcDailyCloses, 20);
          const d50 = emaSeries(btcDailyCloses, 50);
          btc1dEma20 = d20[d20.length - 1];
          btc1dEma50 = d50[d50.length - 1];
        }
      } catch {
        return {
          qualified: false,
          symbol,
          barClose,
          metrics: {
            ema20, ema50, ema100, ema200, adx14, atr14, er20, upperBand, lowerBand, extensionAtr: 0, distancePct,
            ...(btcEma20 !== undefined ? { btcEma20, btcEma50 } : {}),
          },
          reason: "缺少 BTC 日线宏观趋势数据",
        };
      }
    }
  }

  const baseMetrics: MidTerm4hKeltnerSetupResult["metrics"] = {
    ema20, ema50, ema100, ema200, adx14, atr14, er20, upperBand, lowerBand,
    extensionAtr: 0, distancePct,
    ...(btcEma20 !== undefined ? { btcEma20, btcEma50 } : {}),
    ...(btc1dEma20 !== undefined ? { btc1dEma20, btc1dEma50 } : {}),
  };

  if (!(atr14 > 0) || !(prevAtr14 > 0)) {
    return { qualified: false, symbol, barClose, metrics: baseMetrics, reason: "4H ATR 无效" };
  }

  const brokeLong = closePrice > upperBand && prevClose <= prevUpper && closePrice > ema200;
  const brokeShort = closePrice < lowerBand && prevClose >= prevLower && closePrice < ema200;
  if (!brokeLong && !brokeShort) {
    return { qualified: false, symbol, barClose, metrics: baseMetrics, reason: `未触发 4H Keltner(${keltnerMult.toFixed(1)}×ATR) 顺 EMA200 首次突破` };
  }

  const side: "long" | "short" = brokeLong ? "long" : "short";
  const dir = side === "long" ? 1 : -1;
  const extensionAtr = (side === "long" ? closePrice - upperBand : lowerBand - closePrice) / atr14;
  const base48hClose = closes[lastIdx - 12];
  const move48hPct = base48hClose > 0 ? ((closePrice - base48hClose) / base48hClose) * 100 * dir : 0;
  const rsi14 = computeWilderRsi14(closes, 14);
  const metrics = {
    ...baseMetrics,
    extensionAtr,
    move48hPct: Number(move48hPct.toFixed(2)),
    rsi14: Number(rsi14.toFixed(1)),
  };

  if (er20 < minEr) {
    return { qualified: false, symbol, barClose, side, metrics, reason: `4H Keltner 突破效率比 ER(${er20.toFixed(2)}) < ${minEr}（噪声突破）` };
  }
  if (maxExtAtr > 0 && extensionAtr > maxExtAtr) {
    return { qualified: false, symbol, barClose, side, metrics, reason: `4H Keltner 破带幅度 ${extensionAtr.toFixed(2)}×ATR > ${maxExtAtr.toFixed(1)}×ATR（防追高拦截）` };
  }
  if (max48hMovePct > 0 && move48hPct > max48hMovePct) {
    return { qualified: false, symbol, barClose, side, metrics, reason: `4H Keltner 突破前 48h 同向累计涨跌幅 ${move48hPct.toFixed(2)}% > ${max48hMovePct.toFixed(1)}%（防末段追单拦截）` };
  }
  if (
    rsiExhaustionThreshold > 0 &&
    ((side === "short" && rsi14 < rsiExhaustionThreshold) ||
      (side === "long" && rsi14 > 100 - rsiExhaustionThreshold))
  ) {
    const bound = side === "short" ? `< ${rsiExhaustionThreshold}` : `> ${100 - rsiExhaustionThreshold}`;
    return {
      qualified: false,
      symbol,
      barClose,
      side,
      metrics,
      reason: `4H Keltner 突破时 RSI14(${rsi14.toFixed(1)}) ${bound}，已处极端衰竭区（防地板追空/山顶追多拦截）`,
    };
  }

  if (symbol !== "BTC") {
    if (btcEma20 === undefined || btcEma50 === undefined) {
      return { qualified: false, symbol, barClose, side, metrics, reason: "BTC 4H EMA 不可用" };
    }
    const btc4hOk = side === "long" ? btcEma20 > btcEma50 : btcEma20 < btcEma50;
    if (!btc4hOk) {
      return {
        qualified: false,
        symbol,
        barClose,
        side,
        metrics,
        reason: `BTC 4H 宏观方向反向（EMA20=${btcEma20.toFixed(0)} vs EMA50=${btcEma50.toFixed(0)}），禁止逆大盘突破`,
      };
    }
  }

  if (requireDailyMacro) {
    if (btc1dEma20 === undefined || btc1dEma50 === undefined) {
      return { qualified: false, symbol, barClose, side, metrics, reason: "BTC 日线 EMA 不可用" };
    }
    const btc1dOk = side === "long" ? btc1dEma20 > btc1dEma50 : btc1dEma20 < btc1dEma50;
    if (!btc1dOk) {
      return {
        qualified: false,
        symbol,
        barClose,
        side,
        metrics,
        reason: `BTC 日线宏观方向反向（1D EMA20=${btc1dEma20.toFixed(0)} vs EMA50=${btc1dEma50.toFixed(0)}），禁止逆日线突破`,
      };
    }
  }

  const stopDist = Math.max(atr14 * slAtrMult, closePrice * minStopPct);
  const stopPct = stopDist / closePrice;
  if (stopPct > maxStopPct) {
    return {
      qualified: false,
      symbol,
      barClose,
      side,
      metrics,
      reason: `Keltner 结构止损幅度 ${(stopPct * 100).toFixed(2)}% 超出上限 ${(maxStopPct * 100).toFixed(1)}%`,
    };
  }

  const stopLoss = closePrice - dir * stopDist;
  const recommendedLeverage = Math.max(1, Math.min(3, Math.floor(0.11 / stopPct)));

  return {
    qualified: true,
    symbol,
    barClose,
    side,
    closePrice,
    stopLoss,
    stopPct,
    recommendedLeverage,
    trailAtrMult,
    maxHoldingHours,
    metrics,
    reason: `4H Keltner(${keltnerMult.toFixed(1)}) ${side === "long" ? "向上" : "向下"}首次突破 (ER=${er20.toFixed(2)}, 破带 ${extensionAtr.toFixed(2)}ATR, 顺 BTC 4H+1D)，保护性 IOC 追势入场 (SL ${(stopPct * 100).toFixed(2)}%, Chandelier ${trailAtrMult.toFixed(1)}ATR 追踪)`,
  };
}

export interface KeltnerTrailPlanInput {
  side: "long" | "short";
  entryPrice: number;
  currentPrice: number;
  currentStopLoss: number | null;
  initialStopLoss?: number | null;
  stopPct?: number | null;
  peakPrice?: number | null;
  atr14: number;
  trailAtrMult?: number;
  breakevenR?: number;
  trailActivateR?: number;
  breakevenMoved?: boolean;
  minChangePct?: number;
}

export interface KeltnerTrailPlanResult {
  nextPeakPrice: number;
  favR: number;
  breakevenMoved: boolean;
  nextStopLoss: number | null;
  shouldTighten: boolean;
  reason: string;
}

/**
 * Pure deterministic Chandelier ATR Trailing Stop + 1.5R Breakeven planner for 4H Keltner positions.
 * Monotonically tightens stop loss ONLY when improvement >= minChangePct and safely away from currentPrice.
 */
export function evaluate4hKeltnerTrailPlan(input: KeltnerTrailPlanInput): KeltnerTrailPlanResult {
  const { side, entryPrice, currentPrice, atr14 } = input;
  const trailAtrMult = input.trailAtrMult ?? 2.8;
  const breakevenR = input.breakevenR ?? 1.5;
  const trailActivateR = input.trailActivateR ?? 1.2;
  const minChangePct = input.minChangePct ?? 0.001;

  const basePeak = Number.isFinite(Number(input.peakPrice)) && Number(input.peakPrice) > 0
    ? Number(input.peakPrice)
    : entryPrice;
  const nextPeakPrice = side === "long"
    ? Math.max(basePeak, entryPrice, currentPrice)
    : Math.min(basePeak, entryPrice, currentPrice);

  let rDist = 0;
  if (Number.isFinite(Number(input.stopPct)) && Number(input.stopPct) > 0 && Number(input.stopPct) < 0.5) {
    rDist = entryPrice * Number(input.stopPct);
  } else if (Number.isFinite(Number(input.initialStopLoss)) && Number(input.initialStopLoss) > 0) {
    rDist = Math.abs(entryPrice - Number(input.initialStopLoss));
  } else if (Number.isFinite(Number(input.currentStopLoss)) && Number(input.currentStopLoss) > 0) {
    rDist = Math.abs(entryPrice - Number(input.currentStopLoss));
  }

  const favR = rDist > 0
    ? (side === "long" ? nextPeakPrice - entryPrice : entryPrice - nextPeakPrice) / rDist
    : 0;

  let breakevenMoved = Boolean(input.breakevenMoved);
  const curStop = Number.isFinite(Number(input.currentStopLoss)) && Number(input.currentStopLoss) > 0
    ? Number(input.currentStopLoss)
    : null;
  let candidateStop = curStop;

  if (favR >= breakevenR) {
    breakevenMoved = true;
    const beStop = side === "long" ? entryPrice * 1.0015 : entryPrice * 0.9985;
    if (candidateStop === null || (side === "long" ? beStop > candidateStop : beStop < candidateStop)) {
      candidateStop = beStop;
    }
  }

  if ((breakevenMoved || favR >= trailActivateR) && Number.isFinite(atr14) && atr14 > 0) {
    const chandelier = side === "long"
      ? nextPeakPrice - atr14 * trailAtrMult
      : nextPeakPrice + atr14 * trailAtrMult;
    if (chandelier > 0 && (candidateStop === null || (side === "long" ? chandelier > candidateStop : chandelier < candidateStop))) {
      candidateStop = chandelier;
    }
  }

  // Must stay safely on the protective side of currentPrice (at least 0.2% buffer)
  const safeStopOk = candidateStop !== null && (
    side === "long" ? candidateStop < currentPrice * 0.998 : candidateStop > currentPrice * 1.002
  );

  if (!safeStopOk || candidateStop === null) {
    return {
      nextPeakPrice,
      favR,
      breakevenMoved,
      nextStopLoss: curStop,
      shouldTighten: false,
      reason: `未达收紧条件 (favR=${favR.toFixed(2)}R, peak=${nextPeakPrice.toFixed(4)})`,
    };
  }

  const improved = curStop === null
    ? true
    : side === "long"
      ? candidateStop > curStop && (candidateStop - curStop) / curStop >= minChangePct
      : candidateStop < curStop && (curStop - candidateStop) / curStop >= minChangePct;

  return {
    nextPeakPrice,
    favR,
    breakevenMoved,
    nextStopLoss: improved ? candidateStop : curStop,
    shouldTighten: improved,
    reason: improved
      ? `Chandelier ${trailAtrMult.toFixed(1)}×ATR 追踪收紧 (favR=${favR.toFixed(2)}R, peak=${nextPeakPrice.toFixed(4)}, SL ${curStop?.toFixed(4) ?? "无"} -> ${candidateStop.toFixed(4)})`
      : `止损变动不足 ${(minChangePct * 100).toFixed(2)}% (favR=${favR.toFixed(2)}R)`,
  };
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
  precomputed?: { slice?: Precomputed4hSliceIndicators; btc?: PrecomputedBtcMacro },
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

  const sliceData = precomputed?.slice ?? precompute4hSliceIndicators(rawBars4h, now);
  if ("error" in sliceData) {
    return { qualified: false, symbol, barClose, metrics: emptyMetrics, reason: sliceData.error };
  }
  const { closePrice, ema20, ema50, ema100, ema200, adx14, atr14, er20, distancePct } = sliceData;

  let btcEma20: number | undefined;
  let btcEma50: number | undefined;
  if (symbol !== "BTC") {
    if (precomputed?.btc) {
      if (!precomputed.btc.btc4hOk) {
        return {
          qualified: false,
          symbol,
          barClose,
          metrics: { ema20, ema50, ema100, ema200, adx14, atr14, er20, distancePct },
          reason: "缺少 BTC 4H 宏观趋势数据",
        };
      }
      btcEma20 = precomputed.btc.btcEma20;
      btcEma50 = precomputed.btc.btcEma50;
    } else {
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
  if (!reversalEnabled || !getExchangeCapabilities(getExchangeType()).supportsPostOnly) {
    return { checked: 0, exited: 0, errors: 0, btcBars4h: deps.btcBars4h };
  }

  await initMidTermTrendStorage(db);

  const posRes = await db.execute(
    `SELECT position_uid, symbol, side, quantity, entry_price, leverage, risk_profile, opened_at, intent_note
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
    // 隐患 5 修复：勾选「暂停该仓后台自动管理」时跳过 4H 共振反转自动离场
    if (resolveManualTimeoutOverride(row.intent_note, 168, row.opened_at ? Date.parse(String(row.opened_at)) : 0).pauseAutoManage) {
      continue;
    }

    const revEventId = `mt4h_rev:${envId}:${symbol}:${barClose}`;
    const already = await db.execute({
      sql: "SELECT status, details_json FROM midterm_trend_events WHERE id=?",
      args: [revEventId],
    });
    if (already.rows.length > 0) {
      const existingStatus = String(already.rows[0].status || "");
      // Never retry already-succeeded exits or uncertain in-flight receipt_pending exits.
      if (existingStatus === "reversal_exit" || existingStatus === "receipt_pending") continue;
      // Allow up to 3 retry attempts within the same 4H bar after a definite close failure.
      let priorAttempts = 1;
      try {
        const parsed = JSON.parse(String(already.rows[0].details_json || "{}"));
        if (Number.isFinite(Number(parsed?.attempts))) priorAttempts = Number(parsed.attempts);
      } catch {}
      if (priorAttempts >= 3) continue;
    }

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
          sql: `INSERT OR REPLACE INTO midterm_trend_events(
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
        let prevAttempts = 0;
        if (already.rows.length > 0) {
          prevAttempts = 1;
          try {
            const parsed = JSON.parse(String(already.rows[0].details_json || "{}"));
            if (Number.isFinite(Number(parsed?.attempts))) prevAttempts = Number(parsed.attempts);
          } catch {}
        }
        const nextAttempts = prevAttempts + 1;
        const nextStatus = res?.state === "reconciling" ? "receipt_pending" : "reversal_exit_failed";
        logger.warn(`${symbol} 4H 共振反转离场平仓未成功 (${nextStatus}, 尝试 ${nextAttempts}/3): ${failMsg}`);
        await db.execute({
          sql: `INSERT OR REPLACE INTO midterm_trend_events(
            id, environment, symbol, bar_close, status, side, limit_price, stop_loss, take_profit, reason, details_json, created_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
          args: [
            revEventId, envId, symbol, barClose, nextStatus, side,
            null, null, null, res?.state === "reconciling" ? "反转退出待核验" : `${evalRes.reason}（执行失败: ${failMsg}）`,
            JSON.stringify({ metrics: evalRes.metrics, intentId: res?.quantOrderIntentId, error: failMsg, attempts: nextAttempts }), nowIso,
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

/**
 * Live 4H Keltner Breakout position manager:
 *  1) Enforces 336h (14d) max holding time;
 *  2) Reconstructs peak favorable price from intent_note + live mark + closed 4H candles since opened_at;
 *  3) Tightens stop loss monotonically via 1.5R breakeven & Chandelier 2.8×ATR trail and syncs Binance native STOP_MARKET immediately.
 */
export async function runMidTerm4hKeltnerTrailAndTimeoutCheck(
  deps: {
    db?: Client;
    client?: IExchangeClient;
    now?: number;
    closeExecutor?: (args: { symbol: string; side: "long" | "short"; positionUid?: string; percentage: number; force: boolean }) => Promise<any>;
  } = {},
): Promise<{ checked: number; tightened: number; timedOut: number; errors: number }> {
  const now = deps.now ?? Date.now();
  const barClose = Math.floor(now / FOUR_HOURS_MS) * FOUR_HOURS_MS;
  const db = deps.db ?? defaultDb;

  if (!getExchangeCapabilities(getExchangeType()).supportsPostOnly) {
    return { checked: 0, tightened: 0, timedOut: 0, errors: 0 };
  }

  await initMidTermTrendStorage(db);

  const posRes = await db.execute(
    `SELECT id, position_uid, symbol, side, quantity, entry_price, current_price, stop_loss, leverage, risk_profile, opened_at, intent_note
     FROM positions
     WHERE opened_strategy='${MIDTERM_4H_KELTNER_STRATEGY}' AND ABS(CAST(quantity AS REAL)) > 0`,
  );
  const openRows = posRes.rows as any[];
  if (!openRows.length) {
    return { checked: 0, tightened: 0, timedOut: 0, errors: 0 };
  }

  const envId = quantEnvironment().id;
  const client = deps.client ?? createExchangeClient();
  const closeExec = deps.closeExecutor ?? ((args) => closePositionTool.execute!(args));
  const defaultTrailAtr = Math.max(1.8, Math.min(4.5, await getRuntimeNumber("MIDTERM_4H_KELTNER_TRAIL_ATR", 2.8)));

  let checked = 0;
  let tightened = 0;
  let timedOut = 0;
  let errors = 0;
  let needNativeSync = false;

  for (const row of openRows) {
    const symbol = normalizeSymbol(String(row.symbol || ""));
    const side = String(row.side || "").toLowerCase() === "short" ? "short" : "long";
    const positionUid = row.position_uid ? String(row.position_uid) : undefined;
    const entryPrice = Number(row.entry_price || 0);
    const currentStopLoss = Number(row.stop_loss) > 0 ? Number(row.stop_loss) : null;
    if (!symbol || !(entryPrice > 0)) continue;

    let parsedNote: any = {};
    try {
      if (row.intent_note) parsedNote = typeof row.intent_note === "string" ? JSON.parse(row.intent_note) : row.intent_note;
    } catch {
      parsedNote = {};
    }
    const meta = parsedNote?.midTermTrend4h && typeof parsedNote.midTermTrend4h === "object" ? parsedNote.midTermTrend4h : {};
    const baseMaxHoldingHours = Number.isFinite(Number(meta.maxHoldingHours)) && Number(meta.maxHoldingHours) > 0
      ? Number(meta.maxHoldingHours)
      : 336;
    const openedAtMs = row.opened_at ? new Date(String(row.opened_at)).getTime() : 0;
    const manualTimeout = resolveManualTimeoutOverride(parsedNote, baseMaxHoldingHours, openedAtMs);
    const maxHoldingHours = manualTimeout.disableAutoTimeout ? Infinity : manualTimeout.effectiveMaxHoldingHours;

    try {
      checked++;
      // 1. Check max holding timeout (respecting manualTimeoutOverride & pauseAutoManage)
      if (!manualTimeout.pauseAutoManage && Number.isFinite(openedAtMs) && openedAtMs > 0 && Number.isFinite(maxHoldingHours) && now - openedAtMs >= maxHoldingHours * 3600_000) {
        const timeoutEventId = `mt4h_ktmo:${envId}:${symbol}:${barClose}`;
        const already = await db.execute({ sql: "SELECT id FROM midterm_trend_events WHERE id=?", args: [timeoutEventId] });
        if (already.rows.length > 0) continue;

        const actionKey = buildPositionProfileActionKey({
          symbol,
          side,
          riskProfile: normalizePositionRiskProfile(row.risk_profile || "medium_term"),
          positionUid,
        });
        const lock = tryAcquireSymbolActionLock(actionKey, "midterm-4h-keltner-timeout");
        if (!lock) continue;
        const nowIso = new Date().toISOString();
        let res: any = null;
        try {
          logger.warn(`【4H Keltner 限时离场】${symbol} ${side.toUpperCase()} 持仓已达 ${maxHoldingHours}h 上限`);
          res = await tradeExitContext.run(
            {
              source: "midterm_4h_keltner_timeout",
              reason: "midterm_4h_keltner_max_holding",
              metadata: { barClose, maxHoldingHours, openedAt: row.opened_at },
            },
            () => closeExec({ symbol, side, positionUid, percentage: 100, force: true }),
          );
        } finally {
          releaseSymbolActionLock(lock);
          markCooldown(actionKey);
        }
        if (res?.success) {
          timedOut++;
          clearMonitoringCache(`${symbol}_USDT`);
          const exitPrice = Number(res.exitPrice || row.current_price || 0);
          const pnl = Number(res.pnl || 0);
          await db.execute({
            sql: `INSERT OR IGNORE INTO midterm_trend_events(
              id, environment, symbol, bar_close, status, side, limit_price, stop_loss, take_profit, reason, details_json, created_at
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
            args: [
              timeoutEventId, envId, symbol, barClose, "keltner_timeout_exit", side,
              exitPrice > 0 ? exitPrice : null, currentStopLoss, null,
              `4H Keltner 达最大持仓上限 ${maxHoldingHours}h 限时平仓`,
              JSON.stringify({ exitPrice, pnl, maxHoldingHours }), nowIso,
            ],
          });
        } else {
          errors++;
        }
        continue;
      }

      if (manualTimeout.pauseAutoManage) {
        continue;
      }

      // 2. Reconstruct peak price + 4H ATR14 and evaluate Chandelier trailing stop
      const bars4h = await client.getFuturesCandles(`${symbol}_USDT`, "4h", 60);
      const closed = closedRegimeCandles(bars4h, FOUR_HOURS_MS, now, 20);
      const atr14 = wilderAtr14(closed, 14);
      if (!(atr14 > 0)) continue;

      let livePrice = Number(row.current_price || 0);
      try {
        const ticker = await client.getFuturesTicker(`${symbol}_USDT`);
        const tPx = Number(ticker?.mark_price ?? ticker?.markPrice ?? ticker?.last ?? ticker?.close ?? 0);
        if (Number.isFinite(tPx) && tPx > 0) livePrice = tPx;
      } catch {
        // Fallback to closed bar close or DB current_price
      }
      if (!(livePrice > 0)) livePrice = Number(closed[closed.length - 1]?.c || entryPrice);

      let peakPrice = Number.isFinite(Number(meta.peakPrice)) && Number(meta.peakPrice) > 0
        ? Number(meta.peakPrice)
        : entryPrice;
      for (const b of closed) {
        const bt = Number(b.t ?? b.time ?? 0);
        const btMs = bt < 1e12 ? bt * 1000 : bt;
        if (openedAtMs > 0 && btMs + FOUR_HOURS_MS < openedAtMs) continue;
        const bh = Number(b.h);
        const bl = Number(b.l);
        if (side === "long" && Number.isFinite(bh) && bh > peakPrice) peakPrice = bh;
        if (side === "short" && Number.isFinite(bl) && bl > 0 && bl < peakPrice) peakPrice = bl;
      }
      if (side === "long" && livePrice > peakPrice) peakPrice = livePrice;
      if (side === "short" && livePrice < peakPrice) peakPrice = livePrice;

      const trailAtrMult = Number.isFinite(Number(meta.trailAtrMult)) && Number(meta.trailAtrMult) > 0
        ? Number(meta.trailAtrMult)
        : defaultTrailAtr;

      const effectiveCurrentStop = effectiveLocalStopPrice(side, currentStopLoss, parsedNote);
      const plan = evaluate4hKeltnerTrailPlan({
        side,
        entryPrice,
        currentPrice: livePrice,
        currentStopLoss: effectiveCurrentStop,
        initialStopLoss: Number(meta.initialStopLoss) > 0 ? Number(meta.initialStopLoss) : null,
        stopPct: Number(meta.stopPct) > 0 ? Number(meta.stopPct) : null,
        peakPrice,
        atr14,
        trailAtrMult,
        breakevenR: Number(meta.breakevenR) > 0 ? Number(meta.breakevenR) : 1.5,
        trailActivateR: Number(meta.trailActivateR) > 0 ? Number(meta.trailActivateR) : 1.2,
        breakevenMoved: Boolean(meta.breakevenMoved),
        minChangePct: 0.001,
      });

      const peakChanged = Math.abs(plan.nextPeakPrice - (Number(meta.peakPrice) || 0)) / Math.max(1e-9, entryPrice) > 0.0005;
      const beChanged = plan.breakevenMoved !== Boolean(meta.breakevenMoved);

      if (plan.shouldTighten && plan.nextStopLoss !== null) {
        const trailExecRelease = tryAcquireTradeExecution(symbol, false);
        if (!trailExecRelease) continue;
        try {
          let alignedStop = plan.nextStopLoss;
          try {
            const info = await client.getContractInfo(`${symbol}_USDT`);
            const tick = Number(info?.priceTick ?? info?.tickSize ?? info?.price_tick ?? 0);
            if (tick > 0) {
              alignedStop = alignOrderPrice(plan.nextStopLoss, tick, side === "long" ? "down" : "up");
            }
          } catch {}

          // Re-read latest intent_note inside execution lock so concurrent manual edits are never clobbered
          let freshParsedNote: Record<string, any> = parsedNote;
          try {
            const latestRow = (await db.execute({
              sql: positionUid
                ? "SELECT intent_note FROM positions WHERE position_uid = ? AND ABS(CAST(quantity AS REAL)) > 0 LIMIT 1"
                : "SELECT intent_note FROM positions WHERE id = ? AND ABS(CAST(quantity AS REAL)) > 0 LIMIT 1",
              args: [positionUid || row.id],
            })).rows[0] as any;
            if (latestRow?.intent_note) {
              const p = JSON.parse(String(latestRow.intent_note));
              if (p && typeof p === "object") freshParsedNote = p;
            }
          } catch {}
          if (freshParsedNote?.manualProtection?.pauseAutoManage === true || freshParsedNote?.manualTimeoutOverride?.pauseAutoManage === true) {
            continue;
          }

          const supportsAtomicAmend = typeof client.amendProtectiveStop === "function";
          const hasExistingNativeStop = Number.isFinite(Number(currentStopLoss)) && Number(currentStopLoss) > 0;
          if (!supportsAtomicAmend && hasExistingNativeStop) {
            const baseNote = JSON.stringify({
              ...freshParsedNote,
              midTermTrend4h: {
                ...meta,
                strategy: MIDTERM_4H_KELTNER_STRATEGY,
                peakPrice: Number(plan.nextPeakPrice.toFixed(6)),
                breakevenMoved: plan.breakevenMoved,
                lastTrailBarClose: barClose,
                lastTrailAtr14: Number(atr14.toFixed(6)),
              },
            });
            const softNote = writeTightenedSoftStopNote(baseNote, side, alignedStop, "midterm_4h_keltner_trail");
            await db.execute({
              sql: positionUid
                ? "UPDATE positions SET intent_note = ? WHERE position_uid = ? AND ABS(CAST(quantity AS REAL)) > 0"
                : "UPDATE positions SET intent_note = ? WHERE id = ? AND ABS(CAST(quantity AS REAL)) > 0",
              args: [softNote, positionUid || row.id],
            });
            tightened++;
            logger.warn(`【4H Keltner 移动止损·软硬分层】${symbol} ${side.toUpperCase()} — 保留原生止损 ${currentStopLoss}，本地软追踪止损收紧至 ${alignedStop}（${plan.reason}）`);
          } else {
            const syncedManualProt =
              freshParsedNote?.manualProtection && typeof freshParsedNote.manualProtection === "object"
                ? {
                    manualProtection: {
                      ...freshParsedNote.manualProtection,
                      stopLoss: alignedStop,
                      updatedAt: new Date().toISOString(),
                    },
                  }
                : {};
            const updatedNote = JSON.stringify({
              ...freshParsedNote,
              ...syncedManualProt,
              midTermTrend4h: {
                ...meta,
                strategy: MIDTERM_4H_KELTNER_STRATEGY,
                peakPrice: Number(plan.nextPeakPrice.toFixed(6)),
                breakevenMoved: plan.breakevenMoved,
                lastTrailBarClose: barClose,
                lastTrailAtr14: Number(atr14.toFixed(6)),
              },
            });
            await db.execute({
              sql: positionUid
                ? "UPDATE positions SET stop_loss = ?, intent_note = ? WHERE position_uid = ? AND ABS(CAST(quantity AS REAL)) > 0"
                : "UPDATE positions SET stop_loss = ?, intent_note = ? WHERE id = ? AND ABS(CAST(quantity AS REAL)) > 0",
              args: [alignedStop, updatedNote, positionUid || row.id],
            });
            tightened++;
            needNativeSync = true;
            logger.warn(`【4H Keltner 移动止损】${symbol} ${side.toUpperCase()} — ${plan.reason}`);
          }
          const trailEventId = `mt4h_ktrail:${envId}:${symbol}:${barClose}`;
          await db.execute({
            sql: `INSERT OR IGNORE INTO midterm_trend_events(
              id, environment, symbol, bar_close, status, side, limit_price, stop_loss, take_profit, reason, details_json, created_at
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
            args: [
              trailEventId, envId, symbol, barClose, "keltner_trail_tightened", side,
              livePrice, alignedStop, null, plan.reason,
              JSON.stringify({ peakPrice: plan.nextPeakPrice, favR: plan.favR, atr14, trailAtrMult, prevStopLoss: currentStopLoss }),
              new Date().toISOString(),
            ],
          });
        } finally {
          trailExecRelease();
        }
      } else if (peakChanged || beChanged) {
        // Persist peakPrice watermark under execution lock with fresh intent_note re-read so concurrent manual edits are never overwritten.
        const wmRelease = tryAcquireTradeExecution(symbol, false);
        if (wmRelease) {
          try {
            const freshRow = (await db.execute({
              sql: positionUid
                ? "SELECT intent_note FROM positions WHERE position_uid = ? AND ABS(CAST(quantity AS REAL)) > 0"
                : "SELECT intent_note FROM positions WHERE id = ? AND ABS(CAST(quantity AS REAL)) > 0",
              args: [positionUid || row.id],
            })).rows[0] as any;
            if (freshRow) {
              let freshNote: Record<string, any> = {};
              try {
                const parsed = JSON.parse(String(freshRow.intent_note || "{}"));
                if (parsed && typeof parsed === "object") freshNote = parsed;
              } catch {
                freshNote = parsedNote;
              }
              const freshMeta = (freshNote.midTermTrend4h && typeof freshNote.midTermTrend4h === "object")
                ? freshNote.midTermTrend4h : meta;
              const updatedNote = JSON.stringify({
                ...freshNote,
                midTermTrend4h: {
                  ...freshMeta,
                  strategy: MIDTERM_4H_KELTNER_STRATEGY,
                  peakPrice: Number(plan.nextPeakPrice.toFixed(6)),
                  breakevenMoved: plan.breakevenMoved,
                },
              });
              await db.execute({
                sql: positionUid
                  ? "UPDATE positions SET intent_note = ? WHERE position_uid = ? AND ABS(CAST(quantity AS REAL)) > 0"
                  : "UPDATE positions SET intent_note = ? WHERE id = ? AND ABS(CAST(quantity AS REAL)) > 0",
                args: [updatedNote, positionUid || row.id],
              });
            }
          } finally {
            wmRelease();
          }
        }
      }
    } catch (err) {
      errors++;
      logger.warn({ symbol, err: String(err) }, "4H Keltner 追踪止损/超时检查异常");
    }
  }

  if (needNativeSync) {
    try {
      await ensureNativeProtection(db, client);
    } catch (nativeErr: any) {
      logger.warn(`4H Keltner 移动止损原生单同步延迟（下轮风控将自动补同步）: ${nativeErr?.message || nativeErr}`);
    }
  }

  return { checked, tightened, timedOut, errors };
}

interface KeltnerEntryExecResult {
  entryTiming?: { checkedAt: number };
  success: boolean;
  intentId?: string;
  reasonCode?: string;
  message: string;
  orderId?: string;
  fillPrice?: number;
  stopLoss?: number;
  quantity?: number;
  marginUsdt?: number;
  leverage?: number;
}

/**
 * Execute a protected IOC breakout entry for the 4H Keltner Breakout engine on Binance USDT-M,
 * record position + trade atomically, and immediately attach a native exchange STOP_MARKET.
 */
export async function executeMidTerm4hKeltnerEntry(
  input: {
    symbol: string;
    setup: MidTerm4hKeltnerSetupResult;
    riskPercent: number;
    riskScale: number;
    equity: number;
    available: number;
    fundingStats: FundingCrowdingStats | null;
    barClose: number;
    sameSideCount: number;
  },
  deps: { db: Client; client: IExchangeClient },
): Promise<KeltnerEntryExecResult> {
  const { db, client } = deps;
  const { symbol, setup, riskPercent, riskScale, equity, available, fundingStats, barClose } = input;
  const side = setup.side!;
  let intentId: string | undefined;
  const stopPct = setup.stopPct!;
  const globalMaxLeverage = Math.max(1, Math.floor(await getRuntimeNumber("MAX_LEVERAGE", RISK_PARAMS.MAX_LEVERAGE)));
  const leverage = Math.max(1, Math.min(setup.recommendedLeverage!, globalMaxLeverage));
  const contract = `${symbol}_USDT`;

  let admission: Admission | null = null;
  let execRelease: (() => void) | null = null;
  try {
    const eventRisk = await evaluateCurrentEventRisk("open", { client: db });
    if (eventRisk?.action === "block") {
      return {
        success: false,
        reasonCode: "event_risk_window",
        message: `宏观事件风控窗口暂停突破开仓：${eventRisk.reasons.join("；")}`,
      };
    }
  } catch (err) {
    logger.warn({ symbol, err: String(err) }, "4H Keltner 检查宏观事件风控失败，回退基础策略");
  }

  try {
    execRelease = tryAcquireTradeExecution(symbol, true);
    if (!execRelease) {
      return { success: false, reasonCode: "symbol_busy", message: `${symbol} 当前存在并发交易执行，跳过 Keltner 突破开仓` };
    }
    admission = await acquireAdmission(db, "4h");
    await admission.check();
    const { account } = await readEntryEvidence(db, () => readCryptoRiskAccount(() => client.getFuturesAccount()));
    await assertAccountRiskIncreaseAllowed(db, async () => account);
    await assertConditionalRiskClear(db, client);
    const quoteRequestedAt = Date.now();
    const [contractInfo, book, livePositions, activeResting] = await Promise.all([
      client.getContractInfo(contract),
      client.getOrderBook(contract, 5),
      readCryptoRiskRows("positions", () => client.getPositions(2, { forceRefresh: true })),
      readCryptoRiskRows("resting_orders", () => getActiveLlmRestingOrders(db)),
    ]);

    if (livePositions.some((p: any) => normalizeSymbol(String(p.contract || p.symbol || "")) === symbol && Math.abs(Number(p.size || 0)) > 0)) {
      return { success: false, reasonCode: "position_already_open", message: `${symbol} 交易所已有持仓，跳过 Keltner 突破开仓` };
    }
    if (activeResting.some((o) => normalizeSymbol(o.symbol) === symbol)) {
      return { success: false, reasonCode: "duplicate_symbol_resting_order", message: `${symbol} 已有活动限价挂单，跳过 Keltner 突破开仓以防双倍/对冲成交` };
    }
    const maxPositions = Math.max(1, Math.floor(await getRuntimeNumber("MAX_POSITIONS", RISK_PARAMS.MAX_POSITIONS)));
    const liveOpenCount = livePositions.filter((p: any) => Math.abs(Number(p.size || 0)) > 0).length;
    if (liveOpenCount >= maxPositions) {
      return { success: false, reasonCode: "max_positions_reached", message: `交易所活跃持仓数(${liveOpenCount})已达全局上限(${maxPositions})` };
    }

    const { bid, ask } = extractBestBidAsk(book);
    if (!(bid > 0) || !(ask > 0) || ask < bid) {
      return { success: false, reasonCode: "invalid_orderbook", message: `无法获取 ${symbol} 有效盘口报价` };
    }

    const refPrice = side === "long" ? ask : bid;
    const iocProtPct = Math.max(0.05, Math.min(0.5, await getRuntimeNumber("OPEN_IOC_PROTECTION_PERCENT", 0.1))) / 100;
    const tick = Number(contractInfo?.priceTick ?? contractInfo?.tickSize ?? contractInfo?.price_tick ?? 0);
    const rawIocPrice = side === "long" ? ask * (1 + iocProtPct) : bid * (1 - iocProtPct);
    const iocPrice = tick > 0
      ? alignOrderPrice(rawIocPrice, tick, side === "long" ? "down" : "up")
      : rawIocPrice;
    const stopDist = Math.abs((setup.closePrice ?? refPrice) - setup.stopLoss!);
    const rawStop = side === "long" ? refPrice - stopDist : refPrice + stopDist;
    const alignedStop = tick > 0
      ? alignOrderPrice(rawStop, tick, side === "long" ? "down" : "up")
      : rawStop;

    if (side === "long" ? alignedStop >= refPrice : alignedStop <= refPrice) {
      return { success: false, reasonCode: "invalid_stop_price", message: `Keltner 止损价 ${alignedStop} 与现价 ${refPrice} 方向无效` };
    }

    const sameSideDecayEnabled = (
      await getRuntimeString(
        "MIDTERM_4H_SAME_SIDE_RISK_DECAY_ENABLED",
        process.env.MIDTERM_4H_SAME_SIDE_RISK_DECAY_ENABLED || "false",
      )
    ).toLowerCase() === "true";
    const { effectiveRiskPct, marginBudget } = midTermEntryBudget({
      engine: "keltner", equity, available, riskPercent, riskScale, leverage, stopPct,
      sameSideCount: input.sameSideCount,
      sameSideDecayEnabled,
    });
    if (!(marginBudget > 0)) {
      return { success: false, reasonCode: "insufficient_margin", message: `可用保证金不足 (${available.toFixed(2)} U)` };
    }

    const rules = readContractQuantityRules(contractInfo, "limit");
    const minNotional = contractNumber(contractInfo?.minNotional ?? 5);
    const qty = floorOrderQuantity((marginBudget * leverage) / (rules.multiplier * iocPrice), rules.step, rules.max);
    if (!Number.isFinite(qty) || qty < rules.min) {
      return { success: false, reasonCode: "below_min_quantity", message: `计算下单量 ${qty} 低于最小数量 ${rules.min}` };
    }
    if (!meetsMinimumNotional(qty * rules.multiplier, refPrice, minNotional)) {
      return { success: false, reasonCode: "below_min_notional", message: `名义价值低于交易所最小要求 ${minNotional} U` };
    }

    const crossBudget = await assertCryptoCrossEngineRiskBudget({
      db,
      client,
      symbol,
      side,
      requiredMarginUsdt: (qty * rules.multiplier * iocPrice) / leverage,
      notionalUsdt: qty * rules.multiplier * iocPrice,
      channel: "midterm_4h",
      accountSnapshot: account,
      positionsSnapshot: livePositions,
    });
    if (!crossBudget.allowed) {
      return {
        success: false,
        reasonCode: crossBudget.reasonCode || "cross_engine_budget_exceeded",
        message: crossBudget.message || "跨引擎账户总风险预算不足，拦截 4H Keltner 开仓",
      };
    }

    await admission.check();
    await assertEntryAuthorized(symbol);
    await client.setLeverage(contract, leverage);
    const env = quantEnvironment();
    const snapshot: KeltnerSnapshot = {
      setup, effectiveRiskPct, equity, available, fundingStats, barClose, leverage, tick,
      stopDist, multiplier:rules.multiplier, liveCount:livePositions.length, expiresAt:Date.now()+30000,
    };
    const timing = { barClose, quoteRequestedAt, exchangeTimestamp: book.exchangeTimestamp,
      quoteMaxAgeMs: Number(await getRuntimeString("QUANT_ENTRY_QUOTE_MAX_AGE_MS", "30000")) };
    let entryTiming = assertFreshMidTermEntry(timing);
    const managed = await submitManagedCryptoOrder({
      db,
      client,
      symbol,
      action: "open",
      execution: env.network,
      environmentId: env.id,
      request: { contract, size: side === "long" ? qty : -qty, price: iocPrice, tif: "ioc", expectedLeverage: leverage },
      context: { keltner: snapshot },
      onPrepared: (id) => { intentId = id; },
      beforeTransport: async () => {
        await admission!.check();
        await assertAccountRiskIncreaseAllowed(db, () => fetchCryptoRiskAccount(client), (qty * rules.multiplier * iocPrice) / leverage);
        await assertEntryAuthorized(symbol);
        entryTiming = assertFreshMidTermEntry(timing);
      },
    });
    if (managed.unfilled) {
      return { success: false, orderId: managed.orderId, reasonCode: "ioc_unfilled", message: "4H IOC 已确认终结，零成交" };
    }
    const intent = (await pendingQuantOrders(db, symbol)).find(row => row.client_order_id === managed.intentId)!;
    const releaseExecOnce = () => {
      if (execRelease) {
        const fn = execRelease;
        execRelease = null;
        fn();
      }
    };
    return { ...await settleKeltnerEntry(db, client, intent, managed.orderId, managed.filledSize, releaseExecOnce), entryTiming };
  } catch (err: any) {
    if (err instanceof CryptoRiskReadError || err instanceof ConditionalRiskError) return { success: false, reasonCode: err.reasonCode, message: err.message };
    if (intentId && (await pendingQuantOrders(db,symbol)).some(row=>row.client_order_id===intentId)) {
      await latchAccountHalt(db,`unknown_open_order:${symbol}:${intentId}`);
      return {success:false,intentId,reasonCode:"receipt_pending",message:"4H IOC 成交待核验，禁止重复提交"};
    }
    return {
      success: false,
      reasonCode: /^midterm_4h_(signal_expired|quote_stale)$/.test(err?.message) ? err.message : "keltner_exec_error",
      message: err?.message || String(err),
    };
  } finally {
    if (admission) {
      await admission.release().catch(() => {});
    }
    execRelease?.();
  }
}

export interface KeltnerSnapshot {
  setup: MidTerm4hKeltnerSetupResult;
  effectiveRiskPct:number; equity:number; available:number; fundingStats:FundingCrowdingStats|null;
  barClose:number; leverage:number; tick:number; stopDist:number; multiplier:number; liveCount:number; expiresAt:number;
}

export async function writeKeltnerOutcome(db:Pick<Client,"execute">,intent:QuantOrderIntent,status:string,
  orderId?:string,price?:number,stop?:number,quantity?:number) {
  const {setup,barClose}:KeltnerSnapshot = JSON.parse(intent.context_json).keltner;
  const id = `mt4h:${intent.environment}:${intent.symbol}:${barClose}`;
  const reason = quantity ? `4H IOC 已成交 ${quantity} @ ${price}` :
    status==="blocked:ioc_unfilled" ? "4H IOC 已确认终结，零成交" : "4H IOC 未提交";
  await db.execute({sql:`INSERT INTO midterm_trend_events
    (id,environment,symbol,bar_close,status,side,limit_price,stop_loss,take_profit,reason,details_json,created_at)
    VALUES(?,?,?,?,?,?,?,?,NULL,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,reason=excluded.reason,
    limit_price=excluded.limit_price,stop_loss=excluded.stop_loss,details_json=excluded.details_json
    WHERE midterm_trend_events.status='receipt_pending'`,
    args:[id,intent.environment,intent.symbol,barClose,status,setup.side!,price??null,stop??null,reason,
      JSON.stringify({metrics:setup.metrics,orderResult:{success:!!quantity,orderId,quantity,fillPrice:price,stopLoss:stop,intentId:intent.client_order_id}}),intent.created_at]});
}

export async function settleKeltnerEntry(db:Client, client:IExchangeClient, intent:QuantOrderIntent, orderId:string, filledQty:number, onBeforeEmergencyClose?: () => void) {
    assertQuantEnvironment(intent.execution,intent.environment);
    const {setup,effectiveRiskPct,equity,available,fundingStats,barClose,leverage,tick,stopDist,multiplier,liveCount}:KeltnerSnapshot =
      JSON.parse(intent.context_json).keltner;
    const symbol=intent.symbol, side=setup.side!, contract=symbol+"_USDT", maxNotional=equity*0.30;
    const request=JSON.parse(intent.request_json);
    if (intent.action!=="open" || (intent.order_id && intent.order_id!==orderId) || request.contract!==contract ||
        request.tif!=="ioc" || request.reduceOnly || request.clientOrderId!==intent.client_order_id ||
        Math.sign(request.size)!==(side==="long"?1:-1) || !(filledQty>0 && filledQty<=Math.abs(request.size)+1e-10))
      throw Error("4H IOC order mismatch");
    const entry = await readMidTermOpeningFills(client, {
      orderId, contract, side, startTime: Date.parse(intent.created_at) - 120000, filledSize: filledQty,
    });
    const fillPrice=entry.price,totalFee=entry.fee;
    if (side==="long" ? fillPrice>request.price+1e-9 : fillPrice<request.price-1e-9) throw Error("4H IOC price mismatch");
    const finalStopRaw = side === "long" ? fillPrice - stopDist : fillPrice + stopDist;
    const finalStop = tick > 0
      ? alignOrderPrice(finalStopRaw, tick, side === "long" ? "down" : "up")
      : finalStopRaw;
    const actualMargin = Number(((filledQty * multiplier * fillPrice) / leverage).toFixed(2));
    const actualRiskUsd = Number((filledQty * multiplier * Math.abs(fillPrice - finalStop)).toFixed(4));
    const exchange = assertQuantEnvironment(intent.execution,intent.environment).exchange;
    const positionUid = `${symbol}-${side}-medium_term-${orderId}`;
    const exchangePosKey = buildExchangePositionKey({ exchange, symbol, side });
    const openedAt = getChinaTimeISO(entry.openedAt);

    const intentNote = JSON.stringify({
      midTermTrend4h: {
        strategy: MIDTERM_4H_KELTNER_STRATEGY,
        barClose,
        initialStopLoss: Number(finalStop.toFixed(6)),
        stopPct: Number((Math.abs(fillPrice - finalStop) / fillPrice).toFixed(5)),
        trailAtrMult: setup.trailAtrMult ?? 2.8,
        breakevenR: 1.5,
        trailActivateR: 1.2,
        maxHoldingHours: setup.maxHoldingHours ?? 336,
        peakPrice: Number(fillPrice.toFixed(6)),
        breakevenMoved: false,
        adx14: Number(setup.metrics.adx14.toFixed(2)),
        er20: Number(setup.metrics.er20.toFixed(3)),
        atr14: Number(setup.metrics.atr14.toFixed(6)),
        extensionAtr: Number(setup.metrics.extensionAtr.toFixed(3)),
        fundingRate: fundingStats ? Number(fundingStats.latestRate.toFixed(6)) : null,
        fundingZScore: fundingStats ? Number(fundingStats.zScore.toFixed(2)) : null,
      },
      summary: setup.reason,
    });

    if (!(finalStop>0 && (side==="long"?finalStop<fillPrice:finalStop>fillPrice))) throw Error("4H invalid stop");
    const exposure = poolExchangeState(await client.getPositions(2,{forceRefresh:true}),symbol,side);
    const tx = await db.transaction("write");
    let replay = false;
    try {
      const current = (await tx.execute({sql:"SELECT * FROM quant_order_intents WHERE client_order_id=?",args:[intent.client_order_id]})).rows[0];
      if (current?.status!=="accounting" || current.order_id!==orderId || current.environment!==intent.environment ||
          current.context_json!==intent.context_json || current.request_json!==intent.request_json) throw Error("4H intent changed");
      const saved = (await tx.execute({sql:"SELECT * FROM trades WHERE symbol=? AND order_id=?",args:[symbol,orderId]})).rows;
      replay = saved.length>0;
      if (replay) {
        const t = saved[0];
        if (saved.length!==1 || t.position_uid!==positionUid || t.type!=="open" || t.side!==side ||
            t.status!=="filled" || Number(t.quantity)!==filledQty || Number(t.price)!==fillPrice)
          throw Error("4H fill ownership conflict");
      } else {
        const priceTol = Math.max(1e-10, Math.abs(fillPrice) * 1e-8, tick > 0 ? tick * 0.51 : 0);
        if (!poolNear(exposure.quantity,filledQty) || Math.abs(exposure.price - fillPrice) > priceTol || Math.abs(exposure.leverage - leverage) > 1e-6)
          throw Error("4H exchange position not yet verified");
        const active = await tx.execute({sql:"SELECT 1 FROM positions WHERE symbol=? AND ABS(quantity)>0",args:[symbol]});
        if (active.rows.length) throw Error("4H position ownership conflict");
        await tx.execute({
          sql: `INSERT INTO positions(
          position_uid, exchange, exchange_position_key, symbol, quantity, entry_price, current_price,
          liquidation_price, unrealized_pnl, leverage, side, profit_target, stop_loss, entry_order_id,
          opened_at, risk_usd, time_horizon, risk_profile, source, opened_strategy, intent_note
          ) VALUES(?,?,?,?,?,?,?,0,0,?,?,?,?,?,?,?,?,?,?,?,?)`,
          args: [
            positionUid, exchange, exchangePosKey, symbol, filledQty, fillPrice, fillPrice,
            leverage, side, null, finalStop, orderId,
            openedAt, actualRiskUsd, "medium_term", "medium_term",
            "midterm_4h_trend", MIDTERM_4H_KELTNER_STRATEGY, intentNote,
          ],
        });
        await tx.execute({
          sql: `INSERT INTO trades(
          order_id, symbol, position_uid, time_horizon, risk_profile, side, type, price, quantity, leverage, fee, timestamp, status
          ) VALUES(?,?,?,?,?,?,'open',?,?,?,?,?,'filled')`,
          args: [
            orderId, symbol, positionUid, "medium_term", "medium_term",
            side, fillPrice, filledQty, leverage, totalFee, openedAt,
          ],
        });
      }
      for (const fill of entry.fills) {
        const prior=(await tx.execute({sql:"SELECT * FROM quant_exchange_fills WHERE environment=? AND contract=? AND fill_id=?",
          args:[intent.environment,contract,fill.id]})).rows[0];
        if (replay) {
          if (!prior || prior.position_uid!==positionUid || prior.order_id!==orderId || prior.payload!==JSON.stringify(fill))
            throw Error("4H replay evidence mismatch");
        } else {
          if (prior) throw Error("4H fill already attributed");
          await tx.execute({sql:`INSERT INTO quant_exchange_fills(environment,contract,fill_id,position_uid,order_id,payload,timestamp,risk_profile,type,pnl)
            VALUES(?,?,?,?,?,?,?,'medium_term','open',NULL)`,
            args:[intent.environment,contract,fill.id,positionUid,orderId,JSON.stringify(fill),fill.timestamp]});
        }
      }
      await stampTradeAttribution(tx,{orderId,positionUid,type:"open",orderSource:"midterm_4h_trend",openedStrategy:MIDTERM_4H_KELTNER_STRATEGY});
      await writeKeltnerOutcome(tx,intent,"keltner_filled",orderId,fillPrice,finalStop,filledQty);
      await tx.commit();
    } catch (txErr) {
      await tx.rollback().catch(() => {});
      throw txErr;
    }
    finally { tx.close(); }

    clearMonitoringCache(contract);
    await updateQuantOrder(db,intent.client_order_id,"completed",orderId);

    // Immediately sync Binance native STOP_MARKET protection; emergency-flatten if protection fails on a fresh fill
    const prot = await ensureCryptoNativeProtectionOrEmergencyClose({
      db,
      client,
      symbol,
      side,
      positionUid,
      quantity: filledQty,
      haltReason: `keltner_protection:${symbol}:${orderId}`,
      allowEmergencyClose: !replay && Boolean(onBeforeEmergencyClose),
      onBeforeEmergencyClose,
    });
    if (!prot.protected && prot.emergencyClosed) {
      return {
        success: false,
        orderId,
        reasonCode: "native_stop_failed_emergency_closed",
        message: `4H Keltner 开仓后原生止损安装失败，已自动紧急平仓消除裸仓风险: ${prot.error}`,
      };
    }

    // Record unified sizing & decision audit
    if (!replay) try {
      const envId = quantEnvironment().id;
      const sizing = calculateEntrySizing({
        equity,
        riskPercent: effectiveRiskPct,
        entryPrice: fillPrice,
        stopPrice: finalStop,
        side,
        leverage,
        costBps: 14,
        marginCaps: [
          { reason: "4H 单仓名义上限（权益 30%）", value: maxNotional / leverage },
          { reason: "4H 单仓保证金上限（权益 15%）", value: equity * 0.15 },
          { reason: "可用保证金 85% 保护上限", value: available * 0.85 },
        ],
      });
      updateEntrySizing(sizing, actualMargin, leverage, "4H Keltner IOC 突破成交", fillPrice);
      await writeEntrySizingAudit(db, {
        id: `mt4hk-${symbol.toLowerCase()}-${barClose}`,
        symbol,
        route: "midterm_4h",
        execution: envId.includes(":testnet:") ? "testnet" : "live",
        status: "filled",
        sizing,
        advisoryMargin: actualMargin,
        orderId,
        message: `4H Keltner 突破 IOC 已成交 @ ${fillPrice.toFixed(4)}（SL=${finalStop.toFixed(4)}，Chandelier ${setup.trailAtrMult ?? 2.8}×ATR 追踪）`,
      });
      await db.execute({
        sql: `INSERT INTO agent_decisions
              (timestamp, iteration, market_analysis, decision, actions_taken, account_value, positions_count)
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: [
          openedAt,
          0,
          JSON.stringify({ trigger: MIDTERM_4H_KELTNER_STRATEGY, symbol, side, barClose, fillPrice, stopLoss: finalStop, leverage, metrics: setup.metrics }),
          `【4H Keltner 突破开仓】${symbol} ${side === "long" ? "做多" : "做空"} ${leverage}x @ ${fillPrice.toFixed(4)}\n初始止损: ${finalStop.toFixed(4)} · Chandelier ${setup.trailAtrMult ?? 2.8}×ATR 移动止盈\n理由: ${setup.reason}`,
          JSON.stringify([{ action: "open_position", strategy: MIDTERM_4H_KELTNER_STRATEGY, symbol, side, price: fillPrice, stopLoss: finalStop, orderId }]),
          equity,
          liveCount + 1,
        ],
      });
    } catch (auditErr) {
      logger.warn({ symbol, err: String(auditErr) }, "4H Keltner 审计记录写入跳过");
    }

    return {
      success: true,
      orderId,
      fillPrice,
      stopLoss: finalStop,
      quantity: filledQty,
      marginUsdt: actualMargin,
      leverage,
      message: `4H Keltner 突破 IOC 已成交 @ ${fillPrice.toFixed(4)} (${leverage}x, SL=${finalStop.toFixed(4)}, Chandelier ${setup.trailAtrMult ?? 2.8}×ATR)`,
    };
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
  keltnerOpened?: number;
  fundingBlocked?: number;
  errors: number;
  reversalExits?: number;
  keltnerTrailTightened?: number;
  keltnerTimeouts?: number;
}

/**
 * Scan closed 4H candles on configured liquid majors under the Shared-Account Dual-4H Architecture:
 *  - Engine A (Keltner Breakout Trail): 4H Keltner(2.2) breakout + BTC 4H & 1D macro + Anti-Chase(1.2×ATR) + Chandelier 2.8×ATR trail
 *  - Engine B (EMA20 GTX Pullback): 4H EMA20/50/100/200 stack + ADX>=22 + ER>=0.25 + BTC 4H macro + passive GTX limit at EMA20
 * Shared risk governance: strict same-symbol mutex, real 30D Funding Rate Z-Score crowding filter,
 * trend-quality ranking (ER + ADX), maxConcurrent & maxSameSide caps. Zero LLM tokens.
 */
export async function runMidTerm4hTrendScan(
  deps: { db?: Client; client?: IExchangeClient; now?: number; allowNewEntries?: boolean } = {},
): Promise<MidTerm4hScanSummary> {
  const now = deps.now ?? Date.now();
  const barClose = Math.floor(now / FOUR_HOURS_MS) * FOUR_HOURS_MS;
  const db = deps.db ?? defaultDb;

  // Always manage existing 4H positions first (even when new entries are paused/disabled)
  const reversalRes = await runMidTerm4hReversalExitCheck({ db, client: deps.client, now });
  const keltnerTrailRes = await runMidTerm4hKeltnerTrailAndTimeoutCheck({ db, client: deps.client, now });
  const baseErrors = reversalRes.errors + keltnerTrailRes.errors;

  if (deps.allowNewEntries === false) {
    return {
      skipped: true,
      reason: "trading_loops_disabled",
      barClose,
      evaluated: 0,
      qualified: 0,
      placed: 0,
      keltnerOpened: 0,
      fundingBlocked: 0,
      errors: baseErrors,
      reversalExits: reversalRes.exited,
      keltnerTrailTightened: keltnerTrailRes.tightened,
      keltnerTimeouts: keltnerTrailRes.timedOut,
    };
  }

  const enabled = (await getRuntimeString(
    "MIDTERM_4H_TREND_ENGINE_ENABLED",
    process.env.MIDTERM_4H_TREND_ENGINE_ENABLED || "false",
  )).trim().toLowerCase() === "true";
  if (!enabled) {
    return {
      skipped: true,
      reason: "disabled",
      barClose,
      evaluated: 0,
      qualified: 0,
      placed: 0,
      keltnerOpened: 0,
      fundingBlocked: 0,
      errors: baseErrors,
      reversalExits: reversalRes.exited,
      keltnerTrailTightened: keltnerTrailRes.tightened,
      keltnerTimeouts: keltnerTrailRes.timedOut,
    };
  }

  if (!getExchangeCapabilities(getExchangeType()).supportsPostOnly) {
    return {
      skipped: true,
      reason: "exchange_unsupported",
      barClose,
      evaluated: 0,
      qualified: 0,
      placed: 0,
      keltnerOpened: 0,
      fundingBlocked: 0,
      errors: baseErrors,
      reversalExits: reversalRes.exited,
      keltnerTrailTightened: keltnerTrailRes.tightened,
      keltnerTimeouts: keltnerTrailRes.timedOut,
    };
  }

  await initMidTermTrendStorage(db);

  const halt = await getAccountHalt(db);
  const configuredSafety = await getRuntimeString("OPERATION_SAFETY_MODE", process.env.OPERATION_SAFETY_MODE || "normal");
  if (halt || effectiveAccountSafetyMode(configuredSafety, halt) !== "normal") {
    return {
      skipped: true,
      reason: `safety:${halt?.reason || configuredSafety}`,
      barClose,
      evaluated: 0,
      qualified: 0,
      placed: 0,
      keltnerOpened: 0,
      fundingBlocked: 0,
      errors: baseErrors,
      reversalExits: reversalRes.exited,
      keltnerTrailTightened: keltnerTrailRes.tightened,
      keltnerTimeouts: keltnerTrailRes.timedOut,
    };
  }

  const keltnerEnabled = (await getRuntimeString(
    "MIDTERM_4H_KELTNER_ENABLED",
    process.env.MIDTERM_4H_KELTNER_ENABLED || "true",
  )).trim().toLowerCase() === "true";
  const ema20Enabled = (await getRuntimeString(
    "MIDTERM_4H_EMA20_ENABLED",
    process.env.MIDTERM_4H_EMA20_ENABLED || "true",
  )).trim().toLowerCase() === "true";
  if (!keltnerEnabled && !ema20Enabled) {
    return {
      skipped: true,
      reason: "all_sub_engines_disabled",
      barClose,
      evaluated: 0,
      qualified: 0,
      placed: 0,
      keltnerOpened: 0,
      fundingBlocked: 0,
      errors: baseErrors,
      reversalExits: reversalRes.exited,
      keltnerTrailTightened: keltnerTrailRes.tightened,
      keltnerTimeouts: keltnerTrailRes.timedOut,
    };
  }

  const symbolsRaw = await getRuntimeString(
    "MIDTERM_4H_TREND_SYMBOLS",
    process.env.MIDTERM_4H_TREND_SYMBOLS || DEFAULT_MIDTERM_4H_SYMBOLS,
  );
  const configuredSymbols = parseConfiguredSymbols(symbolsRaw);
  const { getAllowedSymbols } = await import("../system/symbolRegistry");
  const allowed = new Set(await getAllowedSymbols());
  const envId = quantEnvironment().id;
   const mode = await trendMode();
   const pinned = await pinnedTrend(db,envId,barClose);
   if (mode === "auto") {
     await stageTrend(db,deps.client ?? createExchangeClient(),envId,now)
       .catch(error=>logger.warn({error:String(error)},"4H 候选预选失败，保留当前周期快照"));
   }
   const initial = pinned ?? (mode === "auto"
     ? (await rankedTrend(db,envId,barClose,allowed)).map(r=>r.symbol)
     : configuredSymbols);
   const symbols = initial.filter(s=>allowed.has(s) && s!=="BTC" && (mode==="auto" || configuredSymbols.includes(s)));
   if (quantEnvironment().id !== envId) throw Error("4h_environment_changed");

  const existing = await db.execute({
    sql: "SELECT symbol FROM midterm_trend_events WHERE environment=? AND bar_close=? AND id LIKE 'mt4h:%'",
    args: [envId, barClose],
  });
  const doneSet = new Set(existing.rows.map((r: any) => String(r.symbol)));
  const pendingSymbols = await pinConfigured4h(db, envId, barClose, symbols, doneSet);
  if (!pendingSymbols.length) {
    return {
      skipped: true,
      reason: "bar_already_evaluated",
      barClose,
      evaluated: 0,
      qualified: 0,
      placed: 0,
      keltnerOpened: 0,
      fundingBlocked: 0,
      errors: baseErrors,
      reversalExits: reversalRes.exited,
      keltnerTrailTightened: keltnerTrailRes.tightened,
      keltnerTimeouts: keltnerTrailRes.timedOut,
    };
  }

  if (!doneSet.size) {
    // A missing record can also mean trading was paused. Never replay an old entry.
    const previous = await db.execute({
      sql: "SELECT MAX(bar_close) AS last_close FROM midterm_trend_events WHERE environment=? AND bar_close<? AND id LIKE 'mt4h:%'",
      args: [envId, barClose],
    });
    const lastClose = Number(previous.rows[0]?.last_close);
    if (lastClose > 0 && barClose - lastClose > FOUR_HOURS_MS) {
      logger.warn({ lastClose, barClose, missingBars: (barClose - lastClose) / FOUR_HOURS_MS - 1 }, "4H 评估记录缺轮");
    }
  }

  const riskPercent = Math.max(0.2, Math.min(1.5, await getRuntimeNumber("MIDTERM_4H_TREND_RISK_PERCENT", 1.0)));
  const maxConcurrent = Math.max(1, Math.min(5, Math.floor(await getRuntimeNumber("MIDTERM_4H_TREND_MAX_CONCURRENT", 4))));
  const maxSameSide = Math.max(1, Math.min(5, Math.floor(await getRuntimeNumber("MIDTERM_4H_TREND_MAX_SAME_SIDE", 2))));
  const maxPositions = Math.max(1, Math.floor(await getRuntimeNumber("MAX_POSITIONS", RISK_PARAMS.MAX_POSITIONS)));
  const fundingFilterMode = normalizeFundingCrowdingMode(
    await getRuntimeString("MIDTERM_4H_FUNDING_FILTER_MODE", process.env.MIDTERM_4H_FUNDING_FILTER_MODE || "z_block"),
    "z_block",
  );
  const rawPostTp1StopMode = (
    await getRuntimeString("MIDTERM_4H_POST_TP1_STOP_MODE", process.env.MIDTERM_4H_POST_TP1_STOP_MODE || "breakeven")
  ).trim().toLowerCase();
  const postTp1StopMode: "breakeven" | "half_risk" | "keep_initial" =
    rawPostTp1StopMode === "half_risk" || rawPostTp1StopMode === "keep_initial" ? rawPostTp1StopMode : "breakeven";

  const setupCfg: MidTerm4hSetupConfig = {
    minAdx: Math.max(12, Math.min(40, await getRuntimeNumber("MIDTERM_4H_TREND_MIN_ADX", 22))),
    minEr: Math.max(0.05, Math.min(0.6, await getRuntimeNumber("MIDTERM_4H_TREND_MIN_ER", 0.25))),
    slAtrMult: Math.max(1.2, Math.min(5.0, await getRuntimeNumber("MIDTERM_4H_TREND_SL_ATR_MULT", 2.5))),
    tpRMultiple: Math.max(1.5, Math.min(6.0, await getRuntimeNumber("MIDTERM_4H_TREND_TP_R_MULTIPLE", 4.0))),
    ttlMinutes: Math.round(Math.max(4, Math.min(24, await getRuntimeNumber("MIDTERM_4H_TREND_TTL_HOURS", 12))) * 60),
  };
  const keltnerCfg: MidTerm4hKeltnerConfig = {
    keltnerMult: Math.max(1.5, Math.min(3.5, await getRuntimeNumber("MIDTERM_4H_KELTNER_MULT", 2.2))),
    minEr: Math.max(0.05, Math.min(0.6, await getRuntimeNumber("MIDTERM_4H_KELTNER_MIN_ER", 0.20))),
    maxExtAtr: Math.max(0.3, Math.min(3.0, await getRuntimeNumber("MIDTERM_4H_KELTNER_MAX_EXT_ATR", 0.6))),
    max48hMovePct: Math.max(0, Math.min(50, await getRuntimeNumber("MIDTERM_4H_KELTNER_MAX_48H_MOVE_PCT", 10))),
    rsiExhaustionThreshold: Math.max(0, Math.min(40, await getRuntimeNumber("MIDTERM_4H_KELTNER_RSI_EXHAUSTION", 25))),
    slAtrMult: setupCfg.slAtrMult,
    trailAtrMult: Math.max(1.8, Math.min(4.5, await getRuntimeNumber("MIDTERM_4H_KELTNER_TRAIL_ATR", 2.8))),
    maxHoldingHours: 336,
    requireDailyMacro: true,
  };

  const client = deps.client ?? createExchangeClient();
  let btcBars4h: any[];
  let btcBars1d: any[] | undefined;
  try {
    btcBars4h = await client.getFuturesCandles("BTC_USDT", "4h", 240);
    // Do not persist a negative signal if the exchange has not published the close yet.
    closedRegimeCandles(btcBars4h, FOUR_HOURS_MS, now, 60);
    if (keltnerEnabled) {
      btcBars1d = await client.getFuturesCandles("BTC_USDT", "1d", 90);
      closedRegimeCandles(btcBars1d, DAY_MS, now, 55);
    }
  } catch (err) {
    logger.warn({ err: String(err) }, "4H 中长线引擎读取 BTC 4H/1D K线失败，稍后重试");
    return { skipped: true, reason: "btc_candles_failed", barClose, evaluated: 0, qualified: 0, placed: 0, errors: baseErrors + 1 };
  }

  let equity = 0;
  let available = 0;
  let openPositions: any[] = [];
  let activeResting: Awaited<ReturnType<typeof getActiveLlmRestingOrders>>;
  try {
    const [acc, pos] = await Promise.all([
      readEntryEvidence(db, () => readCryptoRiskAccount(() => client.getFuturesAccount())),
      readCryptoRiskRows("positions", () => client.getPositions(2, { forceRefresh: true })),
    ]);
    await inspectAndApplyAccountSafety(db, acc.account);
    activeResting = await readCryptoRiskRows("resting_orders", () => getActiveLlmRestingOrders(db));
    ({ equity, available } = acc);
    openPositions = pos.filter((p: any) => Math.abs(Number(p.size || 0)) > 0);
  } catch (err) {
    logger.warn({ err: String(err) }, "4H 中长线引擎读取账户/持仓失败，稍后重试");
    return { skipped: true, reason: err instanceof CryptoRiskReadError ? err.reasonCode : "account_read_failed", barClose, evaluated: 0, qualified: 0, placed: 0, errors: baseErrors + 1 };
  }

  const midTermActiveResting = activeResting.filter((o: any) => String(o.owner || "") === "midterm_4h_trend");
  const openPosSymbols = new Set(openPositions.map((p: any) => normalizeSymbol(String(p.contract || p.symbol || ""))));
  const midTermPosRows = (
    await db.execute(
      `SELECT symbol, side FROM positions
       WHERE opened_strategy IN ('${MIDTERM_4H_EMA20_STRATEGY}', '${MIDTERM_4H_KELTNER_STRATEGY}')
         AND ABS(CAST(quantity AS REAL)) > 0`,
    )
  ).rows as any[];
  let currentMidTermCount = midTermPosRows.length + midTermActiveResting.length;
  const sideCounts: Record<"long" | "short", number> = { long: 0, short: 0 };
  for (const r of midTermPosRows) {
    const s = String(r.side || "").toLowerCase();
    if (s === "long" || s === "short") sideCounts[s]++;
  }
  for (const o of midTermActiveResting) {
    const s = String(o.side || "").toLowerCase();
    if (s === "long" || s === "short") sideCounts[s]++;
  }

  interface RankedCandidate {
    symbol: string;
    engine: "keltner" | "ema20_gtx";
    side: "long" | "short";
    score: number;
    riskScale: number;
    fundingStats: FundingCrowdingStats | null;
    fundingReason: string;
    keltnerSetup?: MidTerm4hKeltnerSetupResult;
    ema20Setup?: MidTerm4hSetupResult;
    metricsPayload: Record<string, unknown>;
  }

  const candidates: RankedCandidate[] = [];
  let evaluated = 0;
  let qualified = 0;
  let placed = 0;
  let keltnerOpened = 0;
  let fundingBlocked = 0;
  let errors = 0;

  // Stage 1a: Bounded 4-way concurrent prefetch of 4H candles across pending symbols
  // (keeps evaluation order, DB writes, and Stage 2 execution strictly deterministic & serial).
  const STAGE1_CONCURRENCY = 4;
  const prefetchedBars4h = new Map<string, { bars4h?: any[]; error?: unknown }>();
  for (let i = 0; i < pendingSymbols.length; i += STAGE1_CONCURRENCY) {
    const chunk = pendingSymbols.slice(i, i + STAGE1_CONCURRENCY);
    await Promise.all(
      chunk.map(async (symbol) => {
        try {
          const bars4h = symbol === "BTC" ? btcBars4h : await client.getFuturesCandles(`${symbol}_USDT`, "4h", 240);
          prefetchedBars4h.set(symbol, { bars4h });
        } catch (error) {
          prefetchedBars4h.set(symbol, { error });
        }
      }),
    );
  }

  // Stage 1b: Evaluate all pending symbols (strict same-symbol mutex: Keltner priority over EMA20 GTX)
  for (const symbol of pendingSymbols) {
    const eventId = `mt4h:${envId}:${symbol}:${barClose}`;
    const nowIso = new Date().toISOString();
    try {
      const prefetched = prefetchedBars4h.get(symbol);
      if (prefetched?.error) throw prefetched.error;
      const bars4h = prefetched?.bars4h ?? (symbol === "BTC" ? btcBars4h : await client.getFuturesCandles(`${symbol}_USDT`, "4h", 240));
      // Leave this symbol pending for the next serial tick on incomplete data.
      closedRegimeCandles(bars4h, FOUR_HOURS_MS, now, 205);
      evaluated++;

      const kSetup = keltnerEnabled
        ? evaluate4hKeltnerBreakoutSetup(symbol, bars4h, btcBars4h, btcBars1d, keltnerCfg, now)
        : null;
      const eSetup = (!kSetup?.qualified && ema20Enabled)
        ? evaluate4hEma20PullbackSetup(symbol, bars4h, btcBars4h, setupCfg, now)
        : null;

      if (!kSetup?.qualified && !eSetup?.qualified) {
        const primaryMetrics = (eSetup?.metrics ?? kSetup?.metrics ?? {}) as Record<string, unknown>;
        const mergedMetrics = {
          ...primaryMetrics,
          ...(kSetup?.metrics?.btc1dEma20 ? { btc1dEma20: kSetup.metrics.btc1dEma20, btc1dEma50: kSetup.metrics.btc1dEma50 } : {}),
        };
        const reasonParts = [
          kSetup ? `Keltner: ${kSetup.reason}` : null,
          eSetup ? `EMA20: ${eSetup.reason}` : null,
        ].filter(Boolean);
        await db.execute({
          sql: `INSERT OR IGNORE INTO midterm_trend_events(
            id, environment, symbol, bar_close, status, side, limit_price, stop_loss, take_profit, reason, details_json, created_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
          args: [
            eventId, envId, symbol, barClose, "evaluated", eSetup?.side ?? kSetup?.side ?? null,
            null, null, null, reasonParts.join(" | "), JSON.stringify(mergedMetrics), nowIso,
          ],
        });
        continue;
      }

      const engine: "keltner" | "ema20_gtx" = kSetup?.qualified ? "keltner" : "ema20_gtx";
      const side = (engine === "keltner" ? kSetup!.side! : eSetup!.side!);
      const metricsObj = (engine === "keltner" ? kSetup!.metrics : eSetup!.metrics) as Record<string, unknown>;

      // Funding rate 30D Z-Score crowding gate (shared by both 4H engines)
      const fundingStats = fundingFilterMode !== "off"
        ? await getSymbolFundingCrowding(symbol, client, { nowMs: now })
        : null;
      const frDecision = evaluateFundingCrowding(side, fundingStats, { mode: fundingFilterMode });
      const enrichedMetrics: Record<string, unknown> = {
        ...metricsObj,
        engine,
        ...(kSetup?.metrics?.btc1dEma20 ? { btc1dEma20: kSetup.metrics.btc1dEma20, btc1dEma50: kSetup.metrics.btc1dEma50 } : {}),
        ...(fundingStats ? { fundingRate: fundingStats.latestRate, fundingZScore: Number(fundingStats.zScore.toFixed(2)) } : {}),
      };

      if (!frDecision.allowed) {
        fundingBlocked++;
        logger.info(`[4H双引擎拥挤度拦截] ${symbol} ${engine} ${side.toUpperCase()} — ${frDecision.reason}`);
        await db.execute({
          sql: `INSERT OR IGNORE INTO midterm_trend_events(
            id, environment, symbol, bar_close, status, side, limit_price, stop_loss, take_profit, reason, details_json, created_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
          args: [
            eventId, envId, symbol, barClose, "blocked:funding_crowding", side,
            engine === "keltner" ? (kSetup!.closePrice ?? null) : (eSetup!.limitPrice ?? null),
            engine === "keltner" ? (kSetup!.stopLoss ?? null) : (eSetup!.stopLoss ?? null),
            engine === "ema20_gtx" ? (eSetup!.takeProfit ?? null) : null,
            frDecision.reason, JSON.stringify({ metrics: enrichedMetrics, funding: frDecision }), nowIso,
          ],
        });
        continue;
      }

      qualified++;
      // Trend-quality ranking (ER + ADX, never chasing 7d RS; Keltner gets priority tier +100)
      const er20 = Number((metricsObj as any).er20 || 0);
      const adx14 = Number((metricsObj as any).adx14 || 0);
      const score = (engine === "keltner" ? 100 : 0) + er20 * 100 + adx14;
      candidates.push({
        symbol,
        engine,
        side,
        score,
        riskScale: frDecision.riskScale,
        fundingStats,
        fundingReason: frDecision.reason,
        keltnerSetup: kSetup ?? undefined,
        ema20Setup: eSetup ?? undefined,
        metricsPayload: enrichedMetrics,
      });
    } catch (err) {
      errors++;
      logger.warn({ symbol, err: String(err) }, "4H 中长线引擎单币种评估异常");
    }
  }

  // Stage 2: Execute top-ranked candidates respecting shared concurrency & directional limits
  candidates.sort((a, b) => b.score - a.score);
  for (const cand of candidates) {
    const { symbol, engine, side, riskScale, fundingStats, metricsPayload } = cand;
    const eventId = `mt4h:${envId}:${symbol}:${barClose}`;
    const nowIso = new Date().toISOString();
    const refPx = engine === "keltner" ? (cand.keltnerSetup!.closePrice ?? null) : (cand.ema20Setup!.limitPrice ?? null);
    const refSl = engine === "keltner" ? (cand.keltnerSetup!.stopLoss ?? null) : (cand.ema20Setup!.stopLoss ?? null);
    const refTp = engine === "ema20_gtx" ? (cand.ema20Setup!.takeProfit ?? null) : null;

    try {
      if (openPosSymbols.has(symbol)) {
        await db.execute({
          sql: `INSERT OR IGNORE INTO midterm_trend_events(
            id, environment, symbol, bar_close, status, side, limit_price, stop_loss, take_profit, reason, details_json, created_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
          args: [
            eventId, envId, symbol, barClose, "skipped_open_position", side,
            refPx, refSl, refTp, "已有实盘持仓，跳过开仓/挂单", JSON.stringify(metricsPayload), nowIso,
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
            eventId, envId, symbol, barClose, "skipped_capacity", side,
            refPx, refSl, refTp,
            `4H 双引擎并发已达上限 (${currentMidTermCount}/${maxConcurrent}, total=${openPositions.length + activeResting.length}/${maxPositions})`,
            JSON.stringify(metricsPayload), nowIso,
          ],
        });
        continue;
      }

      if (sideCounts[side] >= maxSameSide) {
        await db.execute({
          sql: `INSERT OR IGNORE INTO midterm_trend_events(
            id, environment, symbol, bar_close, status, side, limit_price, stop_loss, take_profit, reason, details_json, created_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
          args: [
            eventId, envId, symbol, barClose, "skipped_same_side", side,
            refPx, refSl, refTp,
            `4H 同向持仓/挂单已达上限（${side === "long" ? "做多" : "做空"} ${sideCounts[side]}/${maxSameSide}）`,
            JSON.stringify(metricsPayload), nowIso,
          ],
        });
        continue;
      }

      if (engine === "keltner" && cand.keltnerSetup) {
        const res = await executeMidTerm4hKeltnerEntry(
          { symbol, setup: cand.keltnerSetup, sameSideCount: sideCounts[side], riskPercent, riskScale, equity, available, fundingStats, barClose },
          { db, client },
        );
        if (res.success) {
          placed++;
          keltnerOpened++;
          currentMidTermCount++;
          sideCounts[side]++;
          openPosSymbols.add(symbol);
          openPositions.push({ contract: `${symbol}_USDT`, symbol, size: res.quantity || 1 });
          logger.info(`[4H Keltner 突破] 已成交: ${symbol} ${side.toUpperCase()} @ ${res.fillPrice} (${res.leverage}x, SL=${res.stopLoss}, orderId=${res.orderId})`);
        } else {
          logger.info(`[4H Keltner 突破] ${symbol} 执行回执: ${res.reasonCode} - ${res.message}`);
        }
        await db.execute({
          sql: `INSERT OR IGNORE INTO midterm_trend_events(
            id, environment, symbol, bar_close, status, side, limit_price, stop_loss, take_profit, reason, details_json, created_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
          args: [
            eventId, envId, symbol, barClose, res.success ? "keltner_filled" : res.reasonCode==="receipt_pending" ? "receipt_pending" : `blocked:${res.reasonCode || "rejected"}`,
            side, res.fillPrice ?? refPx, res.stopLoss ?? refSl, null,
            res.message, JSON.stringify({ metrics: { ...metricsPayload, signalAt: barClose }, orderResult: res }), nowIso,
          ],
        });
        continue;
      }

      // Engine B: EMA20 GTX Pullback resting limit order
      const setup = cand.ema20Setup!;
      const leverage = setup.recommendedLeverage!;
      const ema20SameSideDecayEnabled = (
        await getRuntimeString(
          "MIDTERM_4H_SAME_SIDE_RISK_DECAY_ENABLED",
          process.env.MIDTERM_4H_SAME_SIDE_RISK_DECAY_ENABLED || "false",
        )
      ).toLowerCase() === "true";
      const { effectiveRiskPct, maxNotional, amountUsdt } = midTermEntryBudget({
        engine: "ema20_gtx", equity, available, riskPercent, riskScale, leverage, stopPct: setup.stopPct!,
        sameSideCount: sideCounts[side],
        sameSideDecayEnabled: ema20SameSideDecayEnabled,
      });

      const intentNote = JSON.stringify({
        midTermTrend4h: {
          strategy: MIDTERM_4H_EMA20_STRATEGY,
          barClose,
          adx14: Number(setup.metrics.adx14.toFixed(2)),
          er20: Number(setup.metrics.er20.toFixed(3)),
          ema20: Number(setup.metrics.ema20.toFixed(6)),
          ema200: Number(setup.metrics.ema200.toFixed(6)),
          stopPct: Number(setup.stopPct!.toFixed(5)),
          tpR: setupCfg.tpRMultiple ?? 4.0,
          fundingRate: fundingStats ? Number(fundingStats.latestRate.toFixed(6)) : null,
          fundingZScore: fundingStats ? Number(fundingStats.zScore.toFixed(2)) : null,
        },
        summary: setup.reason,
      });

      const res = await placeLlmRestingLimitOrder(
        {
          symbol,
          side: setup.side!,
          limitPrice: setup.limitPrice!,
          stopLoss: setup.stopLoss!,
          takeProfit: setup.takeProfit!,
          leverage,
          amountUsdt,
          riskProfile: "medium_term",
          timeHorizon: "medium_term",
          ttlMinutes: setup.ttlMinutes ?? 720,
          invalidationPrice: setup.stopLoss!,
          intentNote,
          sourceMode: "midterm_4h_trend",
          signalBarClose: barClose,
        },
        { db, client },
      );

      try {
        if (equity > 0 && setup.limitPrice! > 0 && setup.stopLoss! > 0 && leverage >= 1) {
          const sizing = calculateEntrySizing({
            equity,
            riskPercent: effectiveRiskPct,
            entryPrice: setup.limitPrice!,
            stopPrice: setup.stopLoss!,
            side: setup.side!,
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
              res.limitPrice ?? setup.limitPrice!,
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
              ? `4H EMA20 被动 GTX 挂单已提交（目标 ${(setupCfg.tpRMultiple ?? 4).toFixed(1)}R=${setup.takeProfit!.toFixed(4)}，TTL=${Math.round((setup.ttlMinutes ?? 720) / 60)}h）`
              : `4H 挂单未提交：${res.reasonCode || "rejected"} · ${res.message}`,
          });
        }
      } catch (auditErr) {
        logger.warn({ symbol, err: String(auditErr) }, "4H 中长线定仓审计记录写入跳过");
      }

      if (res.success) {
        placed++;
        currentMidTermCount++;
        sideCounts[side]++;
        activeResting = await getActiveLlmRestingOrders(db);
        logger.info(
          `[4H中长线直通] 已挂被动 GTX 限价单: ${symbol} ${setup.side!.toUpperCase()} @ ${res.limitPrice} (${leverage}x, SL=${res.stopLoss}, TP=${setup.takeProfit!.toFixed(4)}, TTL=12h, orderId=${res.orderId})`,
        );
      } else {
        logger.info(`[4H中长线直通] ${symbol} 挂单未通过风控/盘口: ${res.reasonCode} - ${res.message}`);
      }

      await db.execute({
        sql: `INSERT OR IGNORE INTO midterm_trend_events(
          id, environment, symbol, bar_close, status, side, limit_price, stop_loss, take_profit, reason, details_json, created_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        args: [
          eventId, envId, symbol, barClose, res.success ? "placed" : res.state==="reconciling"?"receipt_pending":`blocked:${res.reasonCode || "rejected"}`,
          setup.side!, res.limitPrice ?? setup.limitPrice!, res.stopLoss ?? setup.stopLoss!, setup.takeProfit!,
          res.message, JSON.stringify({ metrics: { ...metricsPayload, signalAt: barClose }, orderResult: res }), nowIso,
        ],
      });
    } catch (err) {
      errors++;
      logger.warn({ symbol, err: String(err) }, "4H 中长线引擎候选执行异常");
    }
  }

  return {
    skipped: false,
    barClose,
    evaluated,
    qualified,
    placed,
    keltnerOpened,
    fundingBlocked,
    errors: errors + baseErrors,
    reversalExits: reversalRes.exited,
    keltnerTrailTightened: keltnerTrailRes.tightened,
    keltnerTimeouts: keltnerTrailRes.timedOut,
  };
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
    btc1dEma20?: number | null;
    btc1dEma50?: number | null;
    fundingRate?: number | null;
    fundingZScore?: number | null;
    engine?: string | null;
  };
}

export interface MidTerm4hStatusSnapshot {
  enabled: boolean;
  environment: string;
  exchange: string;
  config: {
    poolMode:"auto"|"fixed";
    selectedSymbols:string[];
    symbols: string[];
    riskPercent: number;
    maxConcurrent: number;
    maxSameSide: number;
    ttlHours: number;
    slAtrMult: number;
    minStopPct: number;
    maxStopPct: number;
    tpRMultiple: number;
    minAdx: number;
    minEr: number;
    reversalExitEnabled: boolean;
    keltnerEnabled: boolean;
    ema20Enabled: boolean;
    fundingFilterMode: FundingCrowdingMode;
    postTp1StopMode: "breakeven" | "half_risk" | "keep_initial";
    keltnerMinEr: number;
    keltnerMult: number;
    keltnerTrailAtr: number;
    keltnerMaxExtAtr: number;
    keltnerMax48hMovePct: number;
    keltnerRsiExhaustion: number;
  };
  latestBarClose: number | null;
  nextBarClose: number;
  btcMacro: {
    ema20: number | null;
    ema50: number | null;
    bias: "long" | "short" | "unknown";
    dailyEma20: number | null;
    dailyEma50: number | null;
    dailyBias: "long" | "short" | "unknown";
  };
  activePositions: Array<{
    symbol: string;
    side: string;
    strategy: string;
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
    btc1dEma20: null,
    btc1dEma50: null,
    fundingRate: null,
    fundingZScore: null,
    engine: null,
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
      btc1dEma20: num(m?.btc1dEma20),
      btc1dEma50: num(m?.btc1dEma50),
      fundingRate: numZeroOk(m?.fundingRate),
      fundingZScore: numZeroOk(m?.fundingZScore),
      engine: typeof m?.engine === "string" ? m.engine : null,
    };
  } catch {
    return empty;
  }
}

/**
 * Read-only live status snapshot for the Dual-4H mid-term trend engine (dashboard & API).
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
  const keltnerEnabled = (await getRuntimeString(
    "MIDTERM_4H_KELTNER_ENABLED",
    process.env.MIDTERM_4H_KELTNER_ENABLED || "true",
  )).trim().toLowerCase() === "true";
  const ema20Enabled = (await getRuntimeString(
    "MIDTERM_4H_EMA20_ENABLED",
    process.env.MIDTERM_4H_EMA20_ENABLED || "true",
  )).trim().toLowerCase() === "true";
  const symbolsRaw = await getRuntimeString(
    "MIDTERM_4H_TREND_SYMBOLS",
    process.env.MIDTERM_4H_TREND_SYMBOLS || DEFAULT_MIDTERM_4H_SYMBOLS,
  );
  const symbols = parseConfiguredSymbols(symbolsRaw);
  const riskPercent = Math.max(0.2, Math.min(1.5, await getRuntimeNumber("MIDTERM_4H_TREND_RISK_PERCENT", 1.0)));
  const maxConcurrent = Math.max(1, Math.min(5, Math.floor(await getRuntimeNumber("MIDTERM_4H_TREND_MAX_CONCURRENT", 4))));
  const maxSameSide = Math.max(1, Math.min(5, Math.floor(await getRuntimeNumber("MIDTERM_4H_TREND_MAX_SAME_SIDE", 2))));
  const minAdx = Math.max(12, Math.min(40, await getRuntimeNumber("MIDTERM_4H_TREND_MIN_ADX", 22)));
  const minEr = Math.max(0.05, Math.min(0.6, await getRuntimeNumber("MIDTERM_4H_TREND_MIN_ER", 0.25)));
  const slAtrMult = Math.max(1.2, Math.min(5.0, await getRuntimeNumber("MIDTERM_4H_TREND_SL_ATR_MULT", 2.5)));
  const tpRMultiple = Math.max(1.5, Math.min(6.0, await getRuntimeNumber("MIDTERM_4H_TREND_TP_R_MULTIPLE", 4.0)));
  const ttlHours = Math.round(Math.max(4, Math.min(24, await getRuntimeNumber("MIDTERM_4H_TREND_TTL_HOURS", 12))));
  const reversalExitEnabled = (await getRuntimeString(
    "MIDTERM_4H_TREND_REVERSAL_EXIT_ENABLED",
    process.env.MIDTERM_4H_TREND_REVERSAL_EXIT_ENABLED || "true",
  )).trim().toLowerCase() === "true";
  const fundingFilterMode = normalizeFundingCrowdingMode(
    await getRuntimeString("MIDTERM_4H_FUNDING_FILTER_MODE", process.env.MIDTERM_4H_FUNDING_FILTER_MODE || "z_block"),
    "z_block",
  );
  const rawPostTp1StopMode = (
    await getRuntimeString("MIDTERM_4H_POST_TP1_STOP_MODE", process.env.MIDTERM_4H_POST_TP1_STOP_MODE || "breakeven")
  ).trim().toLowerCase();
  const postTp1StopMode: "breakeven" | "half_risk" | "keep_initial" =
    rawPostTp1StopMode === "half_risk" || rawPostTp1StopMode === "keep_initial" ? rawPostTp1StopMode : "breakeven";
  const keltnerMinEr = Math.max(0.05, Math.min(0.6, await getRuntimeNumber("MIDTERM_4H_KELTNER_MIN_ER", 0.20)));
  const keltnerMult = Math.max(1.5, Math.min(3.5, await getRuntimeNumber("MIDTERM_4H_KELTNER_MULT", 2.2)));
  const keltnerTrailAtr = Math.max(1.8, Math.min(4.5, await getRuntimeNumber("MIDTERM_4H_KELTNER_TRAIL_ATR", 2.8)));
  const keltnerMaxExtAtr = Math.max(0.3, Math.min(3.0, await getRuntimeNumber("MIDTERM_4H_KELTNER_MAX_EXT_ATR", 0.6)));
  const keltnerMax48hMovePct = Math.max(0, Math.min(50, await getRuntimeNumber("MIDTERM_4H_KELTNER_MAX_48H_MOVE_PCT", 10)));
  const keltnerRsiExhaustion = Math.max(0, Math.min(40, await getRuntimeNumber("MIDTERM_4H_KELTNER_RSI_EXHAUSTION", 25)));

  const envId = quantEnvironment().id;
  const exchange = getExchangeType();
  const nextBarClose = Math.floor(now / FOUR_HOURS_MS) * FOUR_HOURS_MS + FOUR_HOURS_MS;

  let latestBarClose: number | null = null;
  let queryEnv = envId;
  const latestRes = await db.execute({
    sql: "SELECT MAX(bar_close) AS max_bar FROM midterm_trend_events WHERE environment=? AND id LIKE 'mt4h:%'",
    args: [envId],
  });
  if (Number(latestRes.rows[0]?.max_bar) > 0) {
    latestBarClose = Number(latestRes.rows[0].max_bar);
  }
   const poolMode = await trendMode();
   const {getAllowedSymbols}=await import("../system/symbolRegistry");
   const permitted = new Set(await getAllowedSymbols().catch(()=>[] as string[]));
   const pinned = await pinnedTrend(db,envId,nextBarClose-FOUR_HOURS_MS);
   const watched = poolMode==="fixed"?symbols:pinned??[];
   const selectedSymbols = watched.filter(s=>s!=="BTC" && permitted.has(s) && (!pinned || pinned.includes(s)));

   const bySymbol = new Map<string, MidTerm4hSymbolStatus>();
  let btcEma20: number | null = null;
  let btcEma50: number | null = null;
  let btc1dEma20: number | null = null;
  let btc1dEma50: number | null = null;

  if (latestBarClose) {
    const rowsRes = await db.execute({
      sql: `SELECT symbol, status, side, limit_price, stop_loss, take_profit, reason, details_json, created_at
            FROM midterm_trend_events
            WHERE environment=? AND bar_close=? AND id LIKE 'mt4h:%'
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
      if (btc1dEma20 === null && metrics.btc1dEma20 && metrics.btc1dEma50) {
        btc1dEma20 = metrics.btc1dEma20;
        btc1dEma50 = metrics.btc1dEma50;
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

  const symbolsStatus: MidTerm4hSymbolStatus[] = watched.map((sym) => {
     const blocked = !permitted.has(sym) || sym==="BTC";
     const found = !blocked && enabled && selectedSymbols.includes(sym) && latestBarClose===nextBarClose-FOUR_HOURS_MS && bySymbol.get(sym);
    if (found) return found;
    return {
      symbol: sym,
      status: !enabled?"disabled":blocked?"excluded":!selectedSymbols.includes(sym)?"not_selected":"pending",
      side: null,
      limitPrice: null,
      stopLoss: null,
      takeProfit: null,
      reason: !enabled?"引擎已停用":blocked?"未通过全局范围或合约检查":!selectedSymbols.includes(sym)?"本轮未入选":"等待下一根 4H 收盘扫描",
      createdAt: null,
      metrics: parseDetailsMetrics(null),
    };
  });
  const btcMacro: MidTerm4hStatusSnapshot["btcMacro"] = {
    ema20: btcEma20,
    ema50: btcEma50,
    bias: btcEma20 && btcEma50 ? (btcEma20 > btcEma50 ? "long" : btcEma20 < btcEma50 ? "short" : "unknown") : "unknown",
    dailyEma20: btc1dEma20,
    dailyEma50: btc1dEma50,
    dailyBias: btc1dEma20 && btc1dEma50 ? (btc1dEma20 > btc1dEma50 ? "long" : btc1dEma20 < btc1dEma50 ? "short" : "unknown") : "unknown",
  };

  let activePositions: MidTerm4hStatusSnapshot["activePositions"] = [];
  try {
    const posRes = await db.execute(
      `SELECT symbol, side, opened_strategy, quantity, entry_price, current_price, unrealized_pnl, leverage, stop_loss, profit_target, opened_at
       FROM positions
       WHERE opened_strategy IN ('${MIDTERM_4H_EMA20_STRATEGY}', '${MIDTERM_4H_KELTNER_STRATEGY}')
         AND ABS(CAST(quantity AS REAL)) > 0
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
      const strategy = String(r.opened_strategy || MIDTERM_4H_EMA20_STRATEGY);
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
        strategy,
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
      poolMode, selectedSymbols,
      symbols,
      riskPercent,
      maxConcurrent,
      maxSameSide,
      ttlHours,
      slAtrMult,
      minStopPct: 2.0,
      maxStopPct: 9.0,
      tpRMultiple,
      minAdx,
      minEr,
      reversalExitEnabled,
      keltnerEnabled,
      ema20Enabled,
      fundingFilterMode,
      postTp1StopMode,
      keltnerMinEr,
      keltnerMult,
      keltnerTrailAtr,
      keltnerMaxExtAtr,
      keltnerMax48hMovePct,
      keltnerRsiExhaustion,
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
