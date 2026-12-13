import { closedRegimeCandles } from "../utils/closedRegimeCandles";
import type { QuantSignal } from "./strategies";

export type QuantAdxGateMode = "off" | "shadow" | "block";
export type QuantBtcLeaderMode = "off" | "shadow" | "scale" | "block";
export type QuantHtfExtremeMode = "off" | "shadow" | "scale";

export interface QuantLeaderSnapshot {
  symbol: "BTC";
  regime: "trend_up" | "trend_down" | "range";
  adx14: number;
  close: number;
  sma20: number;
  sma50: number;
  smaLong: number;
  aboveLongSma: boolean;
  return1hPct: number;
  barCount: number;
}

export interface QuantRegimeGuardConfig {
  adxGateMode: QuantAdxGateMode;
  trendMinAdx: number;
  rangeMaxAdx: number;
  btcLeaderMode: QuantBtcLeaderMode;
  btcLeaderMin1hReturnPct: number;
  htfExtremeMode: QuantHtfExtremeMode;
  htfExtremeUpper: number;
  htfExtremeLower: number;
  riskScaleFactor: number;
  minRiskScale: number;
}

export interface QuantRegimeGuardResult {
  allowed: boolean;
  blockedCode?: string;
  blockedReason?: string;
  adjustedRiskScale: number;
  appliedScaleReasons: string[];
  evidence: {
    adx: {
      mode: QuantAdxGateMode;
      hourlyAdx14: number | null;
      trendMinAdx: number;
      rangeMaxAdx: number;
      violated: boolean;
      action: "none" | "shadow" | "block";
    };
    btcLeader: {
      mode: QuantBtcLeaderMode;
      available: boolean;
      applicable: boolean;
      opposed: boolean;
      action: "none" | "shadow" | "scale" | "block";
      snapshot: QuantLeaderSnapshot | null;
    };
    htfExtreme: {
      mode: QuantHtfExtremeMode;
      applicable: boolean;
      htfRangePos: number | null;
      hourlyAdx14: number | null;
      triggered: boolean;
      action: "none" | "shadow" | "scale";
    };
    originalRiskScale: number;
    finalRiskScale: number;
  };
}

function parseMode<T extends string>(raw: string | undefined, allowed: readonly T[], fallback: T): T {
  const text = String(raw ?? "").trim().toLowerCase() as T;
  return allowed.includes(text) ? text : fallback;
}

function parseNumber(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
}

export function readQuantRegimeGuardConfig(env: Record<string, string | undefined> = process.env): QuantRegimeGuardConfig {
  return {
    adxGateMode: parseMode(env.QUANT_ADX_REGIME_GATE_MODE, ["off", "shadow", "block"] as const, "shadow"),
    trendMinAdx: parseNumber(env.QUANT_TREND_MIN_ADX, 25, 0, 60),
    rangeMaxAdx: parseNumber(env.QUANT_RANGE_MAX_ADX, 22, 5, 60),
    btcLeaderMode: parseMode(env.QUANT_BTC_LEADER_FILTER_MODE, ["off", "shadow", "scale", "block"] as const, "shadow"),
    btcLeaderMin1hReturnPct: parseNumber(env.QUANT_BTC_LEADER_MIN_1H_RETURN_PCT, 0.6, 0.05, 10),
    htfExtremeMode: parseMode(env.QUANT_HTF_EXTREME_RISK_SCALE_MODE, ["off", "shadow", "scale"] as const, "shadow"),
    htfExtremeUpper: 0.85,
    htfExtremeLower: 0.15,
    riskScaleFactor: 0.5,
    minRiskScale: 0.4,
  };
}

/** Wilder's ADX(14) over closed OHLC bars; returns 0 when insufficient history. */
export function computeWilderAdx14(bars: Array<{ h: number | string; l: number | string; c: number | string }>, period = 14): number {
  const n = bars.length;
  if (n < period * 2 + 1) return 0;
  const h = bars.map(b => Number(b.h));
  const l = bars.map(b => Number(b.l));
  const c = bars.map(b => Number(b.c));
  if (![...h, ...l, ...c].every(Number.isFinite)) return 0;

  let atr = 0;
  let smoothPlus = 0;
  let smoothMinus = 0;
  const dxs: number[] = [];

  for (let i = 1; i < n; i++) {
    const tr = Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1]));
    const up = h[i] - h[i - 1];
    const down = l[i - 1] - l[i];
    const pdm = up > down && up > 0 ? up : 0;
    const mdm = down > up && down > 0 ? down : 0;

    if (i <= period) {
      atr += tr;
      smoothPlus += pdm;
      smoothMinus += mdm;
      if (i === period) {
        const pdi = atr > 0 ? (100 * smoothPlus) / atr : 0;
        const mdi = atr > 0 ? (100 * smoothMinus) / atr : 0;
        const dx = pdi + mdi > 0 ? (100 * Math.abs(pdi - mdi)) / (pdi + mdi) : 0;
        dxs.push(dx);
      }
    } else {
      atr = atr - atr / period + tr;
      smoothPlus = smoothPlus - smoothPlus / period + pdm;
      smoothMinus = smoothMinus - smoothMinus / period + mdm;
      const pdi = atr > 0 ? (100 * smoothPlus) / atr : 0;
      const mdi = atr > 0 ? (100 * smoothMinus) / atr : 0;
      const dx = pdi + mdi > 0 ? (100 * Math.abs(pdi - mdi)) / (pdi + mdi) : 0;
      dxs.push(dx);
    }
  }

  if (dxs.length < period) return 0;
  let adx = dxs.slice(0, period).reduce((sum, v) => sum + v, 0) / period;
  for (let i = period; i < dxs.length; i++) {
    adx = (adx * (period - 1) + dxs[i]) / period;
  }
  return Number.isFinite(adx) ? adx : 0;
}

/** Kaufman Efficiency Ratio in [0, 1]: higher values mean cleaner directional movement. */
export function computeEfficiencyRatio(closes: number[], period = 20): number {
  if (closes.length < period + 1) return 0;
  const start = closes.length - period - 1;
  const net = Math.abs(closes[closes.length - 1] - closes[start]);
  let path = 0;
  for (let i = start + 1; i < closes.length; i++) {
    path += Math.abs(closes[i] - closes[i - 1]);
  }
  if (!(path > 0) || !Number.isFinite(net / path)) return 0;
  return Math.max(0, Math.min(1, net / path));
}

/** Rolling HTF Donchian channel percentile in [0, 1] and long-SMA alignment over closed 1h bars. */
export function computeHtfRangePosition(bars: Array<{ h: number | string; l: number | string; c: number | string }>, lookback = 72) {
  const window = bars.slice(-Math.max(20, Math.min(lookback, bars.length)));
  if (!window.length) {
    return { rangePos: 0.5, high: 0, low: 0, smaLong: 0, aboveSmaLong: false };
  }
  const highs = window.map(b => Number(b.h));
  const lows = window.map(b => Number(b.l));
  const closes = window.map(b => Number(b.c));
  const high = Math.max(...highs);
  const low = Math.min(...lows);
  const last = closes[closes.length - 1];
  const smaLong = closes.reduce((s, n) => s + n, 0) / closes.length;
  const rangePos = high > low && Number.isFinite(last)
    ? Math.max(0, Math.min(1, (last - low) / (high - low)))
    : 0.5;
  return { rangePos, high, low, smaLong, aboveSmaLong: last >= smaLong };
}

/** Build a deterministic closed-bar BTC leader snapshot from 1h candles. */
export function summarizeBtcLeader(rawHourly: any[], now: number): QuantLeaderSnapshot | undefined {
  if (!Array.isArray(rawHourly) || rawHourly.length < 50) return undefined;
  let closed: any[];
  try {
    closed = closedRegimeCandles(rawHourly, 3600000, now, 50);
  } catch {
    return undefined;
  }
  if (closed.length < 50) return undefined;
  const closes = closed.map(r => Number(r.c));
  if (closes.some(v => !Number.isFinite(v) || v <= 0)) return undefined;
  const last = closes[closes.length - 1];
  const prev = closes[closes.length - 2];
  const sma20 = closes.slice(-20).reduce((s, n) => s + n, 0) / 20;
  const sma50 = closes.slice(-50).reduce((s, n) => s + n, 0) / 50;
  const separation = sma20 / sma50 - 1;
  const regime: QuantLeaderSnapshot["regime"] =
    Math.abs(separation) < 0.003 ? "range" : separation > 0 ? "trend_up" : "trend_down";
  const adx14 = computeWilderAdx14(closed, 14);
  const htf = computeHtfRangePosition(closed, 72);
  return {
    symbol: "BTC",
    regime,
    adx14,
    close: last,
    sma20,
    sma50,
    smaLong: htf.smaLong,
    aboveLongSma: htf.aboveSmaLong,
    return1hPct: ((last - prev) / prev) * 100,
    barCount: closed.length,
  };
}

/**
 * Evaluate regime quality, BTC leader alignment, and non-trending HTF extreme risk scaling.
 * Strictly defensive: may only block or shrink riskScale in (0, 1], never enlarges risk or weakens stops.
 */
export function applyQuantRegimeGuards(
  signal: Pick<QuantSignal, "symbol" | "strategy" | "side" | "riskScale" | "validation">,
  features: Record<string, number>,
  btcLeader: QuantLeaderSnapshot | undefined,
  cfg: QuantRegimeGuardConfig = readQuantRegimeGuardConfig(),
): QuantRegimeGuardResult {
  const originalRiskScale = Number.isFinite(signal.riskScale) && (signal.riskScale as number) > 0 && (signal.riskScale as number) <= 1
    ? (signal.riskScale as number)
    : 1;

  // Never interfere with 1m scalp or validation cadence orders.
  if (signal.strategy === "minute_scalp" || signal.validation === "testnet_cadence") {
    return {
      allowed: true,
      adjustedRiskScale: originalRiskScale,
      appliedScaleReasons: [],
      evidence: {
        adx: { mode: cfg.adxGateMode, hourlyAdx14: null, trendMinAdx: cfg.trendMinAdx, rangeMaxAdx: cfg.rangeMaxAdx, violated: false, action: "none" },
        btcLeader: { mode: cfg.btcLeaderMode, available: Boolean(btcLeader), applicable: false, opposed: false, action: "none", snapshot: btcLeader ?? null },
        htfExtreme: { mode: cfg.htfExtremeMode, applicable: false, htfRangePos: null, hourlyAdx14: null, triggered: false, action: "none" },
        originalRiskScale,
        finalRiskScale: originalRiskScale,
      },
    };
  }

  const hourlyAdx14 = Number.isFinite(features.hourlyAdx14) && features.hourlyAdx14 > 0 ? features.hourlyAdx14 : null;
  const htfRangePos = Number.isFinite(features.htfRangePos) ? features.htfRangePos : null;
  const isTrendOrBreakout = signal.strategy === "trend_pullback" || signal.strategy === "volatility_breakout";
  const isRangeReversion = signal.strategy === "range_reversion";

  // 1. ADX Regime Quality Gate
  let adxViolated = false;
  let adxReason: string | undefined;
  if (hourlyAdx14 !== null) {
    if (isTrendOrBreakout && cfg.trendMinAdx > 0 && hourlyAdx14 < cfg.trendMinAdx) {
      adxViolated = true;
      adxReason = `小时 ADX(14)=${hourlyAdx14.toFixed(1)} 低于趋势/突破门槛 ${cfg.trendMinAdx}`;
    } else if (isRangeReversion && hourlyAdx14 > cfg.rangeMaxAdx) {
      adxViolated = true;
      adxReason = `小时 ADX(14)=${hourlyAdx14.toFixed(1)} 高于震荡回归门槛 ${cfg.rangeMaxAdx}`;
    }
  }
  const adxAction: "none" | "shadow" | "block" = !adxViolated || cfg.adxGateMode === "off"
    ? "none"
    : cfg.adxGateMode === "block" ? "block" : "shadow";

  // 2. BTC Leader Alignment
  // - Trend/breakout altcoins: soft scale/block on BTC regime opposition
  // - Range reversion (all symbols): cascade knife-catching guard when BTC 1h jumps >= 1.0%,
  //   or strong BTC trend ADX >= 28 WITH active same-direction 1h momentum (>= 0.20%) opposes entry.
  //   Requiring active 1h momentum avoids 10h post-rally deadlocks when lagging ADX stays >= 28 while BTC is flat/reversing.
  const isBtcSymbol = signal.symbol.replace(/_USDT$/i, "").toUpperCase() === "BTC";
  const btcTrendApplicable = isTrendOrBreakout && !isBtcSymbol;
  const btcRangeCascadeApplicable = isRangeReversion;
  const btcApplicable = btcTrendApplicable || btcRangeCascadeApplicable;
  let btcOpposed = false;
  let btcRangeCascadeTriggered = false;
  if (btcTrendApplicable && btcLeader) {
    if (signal.side === "long") {
      btcOpposed = btcLeader.regime === "trend_down" || (!btcLeader.aboveLongSma && btcLeader.return1hPct <= -cfg.btcLeaderMin1hReturnPct);
    } else {
      btcOpposed = btcLeader.regime === "trend_up" || (btcLeader.aboveLongSma && btcLeader.return1hPct >= cfg.btcLeaderMin1hReturnPct);
    }
  } else if (btcRangeCascadeApplicable && btcLeader) {
    if (signal.side === "long") {
      btcRangeCascadeTriggered =
        btcLeader.return1hPct <= -1.0 ||
        (btcLeader.regime === "trend_down" && btcLeader.adx14 >= 28 && btcLeader.return1hPct <= -0.2);
    } else {
      btcRangeCascadeTriggered =
        btcLeader.return1hPct >= 1.0 ||
        (btcLeader.regime === "trend_up" && btcLeader.adx14 >= 28 && btcLeader.return1hPct >= 0.2);
    }
    btcOpposed = btcRangeCascadeTriggered;
  }
  const btcAction: "none" | "shadow" | "scale" | "block" = !btcOpposed || cfg.btcLeaderMode === "off"
    ? "none"
    : btcRangeCascadeTriggered && (cfg.btcLeaderMode === "scale" || cfg.btcLeaderMode === "block")
      ? "block"
      : cfg.btcLeaderMode;

  // 3. HTF Range Extreme Starter Risk Scaling (only when NOT strongly trending)
  const htfApplicable = isTrendOrBreakout && htfRangePos !== null;
  const htfNotStrongTrend = hourlyAdx14 === null || hourlyAdx14 < cfg.trendMinAdx;
  const htfTriggered = htfApplicable && htfNotStrongTrend && (
    (signal.side === "long" && htfRangePos! >= cfg.htfExtremeUpper) ||
    (signal.side === "short" && htfRangePos! <= cfg.htfExtremeLower)
  );
  const htfAction: "none" | "shadow" | "scale" = !htfTriggered || cfg.htfExtremeMode === "off"
    ? "none"
    : cfg.htfExtremeMode;

  let allowed = true;
  let blockedCode: string | undefined;
  let blockedReason: string | undefined;
  if (adxAction === "block") {
    allowed = false;
    blockedCode = "quant_adx_regime_blocked";
    blockedReason = `Regime 质量拦截：${adxReason}`;
  } else if (btcAction === "block") {
    allowed = false;
    blockedCode = btcRangeCascadeTriggered ? "quant_btc_cascade_blocked" : "quant_btc_leader_blocked";
    blockedReason = btcRangeCascadeTriggered
      ? `BTC 瀑布/单边强推保护：BTC ${btcLeader?.regime}（ADX=${btcLeader ? btcLeader.adx14.toFixed(1) : "0"}, 1h ${btcLeader ? btcLeader.return1hPct.toFixed(2) : "0.00"}%），禁止逆势${signal.side === "long" ? "抄底接飞刀" : "摸顶扛单"}`
      : `BTC 龙头方向冲突拦截：BTC ${btcLeader?.regime}（1h ${btcLeader ? btcLeader.return1hPct.toFixed(2) : "0.00"}%），抑制山寨逆势${signal.side === "long" ? "追多" : "追空"}`;
  }

  let finalRiskScale = originalRiskScale;
  const appliedScaleReasons: string[] = [];
  if (allowed && btcAction === "scale") {
    finalRiskScale = Math.min(finalRiskScale, Math.max(cfg.minRiskScale, finalRiskScale * cfg.riskScaleFactor));
    appliedScaleReasons.push("BTC 龙头逆向");
  }
  if (allowed && htfAction === "scale") {
    finalRiskScale = Math.min(finalRiskScale, Math.max(cfg.minRiskScale, finalRiskScale * cfg.riskScaleFactor));
    appliedScaleReasons.push("大周期区间极值");
  }

  return {
    allowed,
    ...(blockedCode ? { blockedCode, blockedReason } : {}),
    adjustedRiskScale: finalRiskScale,
    appliedScaleReasons,
    evidence: {
      adx: {
        mode: cfg.adxGateMode,
        hourlyAdx14,
        trendMinAdx: cfg.trendMinAdx,
        rangeMaxAdx: cfg.rangeMaxAdx,
        violated: adxViolated,
        action: adxAction,
      },
      btcLeader: {
        mode: cfg.btcLeaderMode,
        available: Boolean(btcLeader),
        applicable: btcApplicable,
        opposed: btcOpposed,
        action: btcAction,
        snapshot: btcLeader ?? null,
      },
      htfExtreme: {
        mode: cfg.htfExtremeMode,
        applicable: htfApplicable,
        htfRangePos,
        hourlyAdx14,
        triggered: htfTriggered,
        action: htfAction,
      },
      originalRiskScale,
      finalRiskScale,
    },
  };
}
