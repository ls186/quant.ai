import type { StrategyParams } from "../strategies/types";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";
import { normalizePositionRiskProfile } from "../utils/positionProfiles";
import { isMidTerm4hTrendPosition, isMultiQuantPosition, isPortfolioPosition } from "./executionContext";
import { computeWilderAdx14 } from "./regimeQuality";

export interface RangeAdaptiveExitConfig {
  enabled: boolean;
  maxAdx: number;
  triggerScale: number;
  postTp1BreakevenEnabled: boolean;
  postTp1BreakevenBufferPct: number;
}

export interface RangeAdaptiveExitAdjustment {
  params: StrategyParams;
  applied: boolean;
  scale: number;
  hourlyAdx14: number | null;
  reason: string;
}

export interface PostTp1BreakevenDecision {
  shouldTighten: boolean;
  stopPrice: number | null;
  reason: string;
}

function parseRuntimeBoolean(value: string | undefined, fallback: boolean): boolean {
  const raw = String(value ?? "").trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === "true" || raw === "1" || raw === "yes" || raw === "on") return true;
  if (raw === "false" || raw === "0" || raw === "no" || raw === "off") return false;
  return fallback;
}

function clamp(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

export async function readRangeAdaptiveExitConfig(): Promise<RangeAdaptiveExitConfig> {
  const [enabledRaw, maxAdxRaw, scaleRaw, beEnabledRaw, beBufferRaw] = await Promise.all([
    getRuntimeString("RANGE_ADAPTIVE_EXIT_ENABLED", process.env.RANGE_ADAPTIVE_EXIT_ENABLED || "false"),
    getRuntimeNumber("RANGE_ADAPTIVE_MAX_ADX", Number(process.env.RANGE_ADAPTIVE_MAX_ADX || 22)),
    getRuntimeNumber("RANGE_ADAPTIVE_TRIGGER_SCALE", Number(process.env.RANGE_ADAPTIVE_TRIGGER_SCALE || 0.7)),
    getRuntimeString("POST_TP1_BREAKEVEN_ENABLED", process.env.POST_TP1_BREAKEVEN_ENABLED || "false"),
    getRuntimeNumber("POST_TP1_BREAKEVEN_BUFFER_PCT", Number(process.env.POST_TP1_BREAKEVEN_BUFFER_PCT || 0.18)),
  ]);
  return {
    enabled: parseRuntimeBoolean(enabledRaw, false),
    maxAdx: clamp(maxAdxRaw, 5, 60, 22),
    triggerScale: clamp(scaleRaw, 0.4, 1.0, 0.7),
    postTp1BreakevenEnabled: parseRuntimeBoolean(beEnabledRaw, false),
    postTp1BreakevenBufferPct: clamp(beBufferRaw, 0.05, 2.0, 0.18),
  };
}

export function isMultiQuantManagedPosition(input: {
  intentNote?: unknown;
  openedStrategy?: unknown;
}): boolean {
  const note = typeof input.intentNote === "string" ? input.intentNote : undefined;
  return (
    isMultiQuantPosition(note) ||
    String(input.openedStrategy || "").trim().startsWith("multi_quant:")
  );
}

/**
 * 震荡态自适应止盈仅作用于非量化固定退出的中/长周期持仓：
 * - 绝不干扰 multi_quant 15m 规则仓位、midterm_4h 4H 趋势引擎仓位与 portfolio AI 组合仓位的专属退出契约；
 * - 短线/超短线止盈阈值本身已紧凑，无需再压缩。
 */
export function isRangeAdaptiveEligiblePosition(input: {
  riskProfile?: unknown;
  intentNote?: unknown;
  openedStrategy?: unknown;
}): boolean {
  if (
    isMultiQuantManagedPosition(input) ||
    isMidTerm4hTrendPosition(input.intentNote, input.openedStrategy) ||
    isPortfolioPosition(input.intentNote, input.openedStrategy)
  ) return false;
  const profile = normalizePositionRiskProfile(input.riskProfile);
  return profile === "medium_term" || profile === "long_term";
}

function toOhlcBar(raw: any, index: number): { t: number; h: number; l: number; c: number } | null {
  if (!raw) return null;
  if (Array.isArray(raw)) {
    const t = Number(raw[0] ?? index);
    const h = Number(raw[2]);
    const l = Number(raw[3]);
    const c = Number(raw[4]);
    if (![h, l, c].every(v => Number.isFinite(v) && v > 0)) return null;
    return { t: Number.isFinite(t) ? t : index, h, l, c };
  }
  const t = Number(raw.t ?? raw.time ?? raw.timestamp ?? index);
  const h = Number(raw.h ?? raw.high);
  const l = Number(raw.l ?? raw.low);
  const c = Number(raw.c ?? raw.close);
  if (![h, l, c].every(v => Number.isFinite(v) && v > 0)) return null;
  return { t: Number.isFinite(t) ? t : index, h, l, c };
}

export function computeHourlyAdxFromCandles(rawCandles: any[]): number | null {
  if (!Array.isArray(rawCandles) || rawCandles.length < 29) return null;
  const bars: Array<{ t: number; h: number; l: number; c: number }> = [];
  for (let i = 0; i < rawCandles.length; i++) {
    const bar = toOhlcBar(rawCandles[i], i);
    if (bar) bars.push(bar);
  }
  if (bars.length < 29) return null;
  bars.sort((a, b) => a.t - b.t);
  return computeWilderAdx14(bars);
}

/**
 * 当小时 ADX(14) 处于震荡区间时，收紧中/长周期持仓的分批止盈与移动止盈阈值，
 * 避免反弹/区间行情中盈利反复回吐。绝不放宽任何止损参数。
 */
export function applyRangeAdaptiveExitParams(
  params: StrategyParams,
  input: {
    config: RangeAdaptiveExitConfig;
    eligible: boolean;
    hourlyAdx14: number | null;
  },
): RangeAdaptiveExitAdjustment {
  const { config, eligible, hourlyAdx14 } = input;
  if (!config.enabled) {
    return { params, applied: false, scale: 1, hourlyAdx14, reason: "disabled" };
  }
  if (!eligible) {
    return { params, applied: false, scale: 1, hourlyAdx14, reason: "position_not_eligible" };
  }
  if (hourlyAdx14 === null || !Number.isFinite(hourlyAdx14)) {
    return { params, applied: false, scale: 1, hourlyAdx14: null, reason: "adx_unavailable" };
  }
  if (hourlyAdx14 > config.maxAdx) {
    return { params, applied: false, scale: 1, hourlyAdx14, reason: "trending_regime" };
  }

  const scale = clamp(config.triggerScale, 0.4, 1.0, 0.7);
  if (scale >= 0.9999) {
    return { params, applied: false, scale: 1, hourlyAdx14, reason: "scale_unity" };
  }

  const round2 = (v: number) => Math.max(0.01, Math.round(v * 100) / 100);
  const nextPartial = params.partialTakeProfit
    ? {
        stage1: { ...params.partialTakeProfit.stage1, trigger: round2(params.partialTakeProfit.stage1.trigger * scale) },
        stage2: { ...params.partialTakeProfit.stage2, trigger: round2(params.partialTakeProfit.stage2.trigger * scale) },
        stage3: { ...params.partialTakeProfit.stage3, trigger: round2(params.partialTakeProfit.stage3.trigger * scale) },
      }
    : params.partialTakeProfit;

  const nextTrailing = params.trailingStop
    ? {
        level1: {
          trigger: round2(params.trailingStop.level1.trigger * scale),
          stopAt: round2(params.trailingStop.level1.stopAt * scale),
        },
        level2: {
          trigger: round2(params.trailingStop.level2.trigger * scale),
          stopAt: round2(params.trailingStop.level2.stopAt * scale),
        },
        level3: {
          trigger: round2(params.trailingStop.level3.trigger * scale),
          stopAt: round2(params.trailingStop.level3.stopAt * scale),
        },
      }
    : params.trailingStop;

  return {
    params: {
      ...params,
      partialTakeProfit: nextPartial,
      trailingStop: nextTrailing,
    },
    applied: true,
    scale,
    hourlyAdx14,
    reason: `range_adx_${hourlyAdx14.toFixed(1)}_le_${config.maxAdx}`,
  };
}

/**
 * 仅在 TP1 分批止盈真实成交且仍有剩余仓位后，将剩余仓位止损收紧至“含手续费缓冲的保本位”：
 * - 做多：entryPrice * (1 + bufferPct/100)，严格位于入场价上方且低于当前价；
 * - 做空：entryPrice * (1 - bufferPct/100)，严格位于入场价下方且高于当前价；
 * - 严格只收紧、绝不放宽已有更紧止损。
 */
export function computePostTp1BreakevenStop(input: {
  side: "long" | "short";
  entryPrice: number;
  currentPrice: number;
  currentStopLoss: number | null;
  bufferPct: number;
  finalTotalClosedPercent: number;
  stage1ClosePercent: number;
  isQuant: boolean;
}): PostTp1BreakevenDecision {
  if (input.isQuant) {
    return { shouldTighten: false, stopPrice: null, reason: "quant_fixed_exit_excluded" };
  }
  if (!Number.isFinite(input.entryPrice) || input.entryPrice <= 0 || !Number.isFinite(input.currentPrice) || input.currentPrice <= 0) {
    return { shouldTighten: false, stopPrice: null, reason: "invalid_prices" };
  }
  if (!Number.isFinite(input.finalTotalClosedPercent) || input.finalTotalClosedPercent >= 99.5) {
    return { shouldTighten: false, stopPrice: null, reason: "position_fully_closed" };
  }
  const minStage1Closed = Math.max(1, (Number.isFinite(input.stage1ClosePercent) ? input.stage1ClosePercent : 30) - 0.5);
  if (input.finalTotalClosedPercent < minStage1Closed) {
    return { shouldTighten: false, stopPrice: null, reason: "before_tp1" };
  }

  const bufferRatio = clamp(input.bufferPct, 0.05, 2.0, 0.18) / 100;
  const candidateStop = input.side === "long"
    ? input.entryPrice * (1 + bufferRatio)
    : input.entryPrice * (1 - bufferRatio);

  if (input.side === "long" && candidateStop >= input.currentPrice) {
    return { shouldTighten: false, stopPrice: null, reason: "candidate_crosses_current_price" };
  }
  if (input.side === "short" && candidateStop <= input.currentPrice) {
    return { shouldTighten: false, stopPrice: null, reason: "candidate_crosses_current_price" };
  }

  const existingStop = input.currentStopLoss !== null && Number.isFinite(input.currentStopLoss) && input.currentStopLoss > 0
    ? input.currentStopLoss
    : null;
  if (existingStop !== null) {
    if (input.side === "long" && candidateStop <= existingStop) {
      return { shouldTighten: false, stopPrice: null, reason: "existing_stop_already_tighter" };
    }
    if (input.side === "short" && candidateStop >= existingStop) {
      return { shouldTighten: false, stopPrice: null, reason: "existing_stop_already_tighter" };
    }
  }

  return {
    shouldTighten: true,
    stopPrice: candidateStop,
    reason: "tighten_to_fee_buffered_breakeven",
  };
}

export interface MidTerm4hPartialTpPlan {
  triggered: boolean;
  reason: string;
  oneR: number | null;
  rMultiple: number | null;
  triggerPrice: number | null;
  closePercent: number;
  totalClosedPercent: number;
  breakevenStopPrice: number | null;
}

/**
 * 4H 中长线趋势引擎（midterm_4h_ema20_gtx）专属 TP1 分批止盈与保本计划（2 年牛熊回测方案 10）：
 * - 以开仓冻结 stopPct（fallback 当前止损距）计算 1R；
 * - 顺向达到 +triggerR（默认 +2.0R）且尚未分批时，平仓 50% 落袋；
 * - 同步计算含费保本止损位（默认 +0.15% 缓冲），由调用方单向收紧本地 stop_loss 与 Binance 原生 STOP_MARKET；
 * - 内置最小名义价值防粉尘保护：拆仓后平仓半仓与留存半仓均须 >= minSliceNotionalUsdt（默认 5.5 USDT）。
 */
export function evaluateMidTerm4hPartialTpPlan(input: {
  side: "long" | "short";
  entryPrice: number;
  currentPrice: number;
  currentStopLoss: number | null;
  intentNote?: unknown;
  alreadyClosedPercent: number;
  quantity: number;
  quantoMultiplier?: number;
  triggerR?: number;
  closePercent?: number;
  breakevenBufferPct?: number;
  minSliceNotionalUsdt?: number;
  postTp1StopMode?: "breakeven" | "half_risk" | "keep_initial";
}): MidTerm4hPartialTpPlan {
  const triggerR = clamp(input.triggerR ?? 2.0, 1.0, 5.0, 2.0);
  const closePercent = clamp(input.closePercent ?? 50, 10, 80, 50);
  const breakevenBufferPct = clamp(input.breakevenBufferPct ?? 0.15, 0.05, 2.0, 0.15);
  const minSliceNotionalUsdt = clamp(input.minSliceNotionalUsdt ?? 5.5, 1, 1000, 5.5);
  const baseFail = (reason: string, oneR: number | null = null, rMultiple: number | null = null, triggerPrice: number | null = null): MidTerm4hPartialTpPlan => ({
    triggered: false,
    reason,
    oneR,
    rMultiple,
    triggerPrice,
    closePercent,
    totalClosedPercent: closePercent,
    breakevenStopPrice: null,
  });

  if (![input.entryPrice, input.currentPrice, input.quantity].every(v => Number.isFinite(v) && v > 0)) {
    return baseFail("invalid_position_metrics");
  }
  if (Number.isFinite(input.alreadyClosedPercent) && input.alreadyClosedPercent >= Math.max(1, closePercent - 5)) {
    return baseFail("already_took_tp1");
  }

  // 优先读取开仓冻结 stopPct 计算 1R，避免后续保本移损污染原始 R 距离
  let oneR: number | null = null;
  try {
    const parsed = typeof input.intentNote === "string" ? JSON.parse(input.intentNote) : input.intentNote;
    const stopPct = Number((parsed as any)?.midTermTrend4h?.stopPct);
    if (Number.isFinite(stopPct) && stopPct > 0 && stopPct < 0.5) {
      oneR = input.entryPrice * stopPct;
    }
  } catch {}
  if (oneR === null && input.currentStopLoss !== null && Number.isFinite(input.currentStopLoss) && input.currentStopLoss > 0) {
    const isProtective = input.side === "long" ? input.currentStopLoss < input.entryPrice : input.currentStopLoss > input.entryPrice;
    if (isProtective) oneR = Math.abs(input.entryPrice - input.currentStopLoss);
  }
  if (oneR === null || !Number.isFinite(oneR) || oneR <= 0) {
    return baseFail("missing_initial_risk_r");
  }

  const move = input.side === "long" ? (input.currentPrice - input.entryPrice) : (input.entryPrice - input.currentPrice);
  const rMultiple = move / oneR;
  const triggerPrice = input.side === "long" ? input.entryPrice + triggerR * oneR : input.entryPrice - triggerR * oneR;

  if (rMultiple < triggerR) {
    return baseFail("below_tp1_r_threshold", oneR, rMultiple, triggerPrice);
  }

  const quanto = Number.isFinite(input.quantoMultiplier) && (input.quantoMultiplier as number) > 0 ? (input.quantoMultiplier as number) : 1;
  const totalNotional = input.quantity * input.currentPrice * quanto;
  const closeFrac = closePercent / 100;
  const closeNotional = totalNotional * closeFrac;
  const remainNotional = totalNotional * (1 - closeFrac);
  if (closeNotional < minSliceNotionalUsdt || remainNotional < minSliceNotionalUsdt) {
    return baseFail("slice_below_min_notional_dust_guard", oneR, rMultiple, triggerPrice);
  }

  const stopMode =
    input.postTp1StopMode === "keep_initial" || input.postTp1StopMode === "half_risk"
      ? input.postTp1StopMode
      : "breakeven";

  let nextStopPrice: number | null = null;
  if (stopMode === "breakeven") {
    const beDecision = computePostTp1BreakevenStop({
      side: input.side,
      entryPrice: input.entryPrice,
      currentPrice: input.currentPrice,
      currentStopLoss: input.currentStopLoss,
      bufferPct: breakevenBufferPct,
      finalTotalClosedPercent: closePercent,
      stage1ClosePercent: closePercent,
      isQuant: false,
    });
    nextStopPrice = beDecision.shouldTighten ? beDecision.stopPrice : null;
  } else if (stopMode === "half_risk") {
    const candidate = input.side === "long" ? input.entryPrice - 0.5 * oneR : input.entryPrice + 0.5 * oneR;
    const validSide = input.side === "long" ? candidate > 0 && candidate < input.currentPrice : candidate > input.currentPrice;
    const tightens =
      input.currentStopLoss === null ||
      !Number.isFinite(input.currentStopLoss) ||
      input.currentStopLoss <= 0 ||
      (input.side === "long" ? candidate > input.currentStopLoss : candidate < input.currentStopLoss);
    if (validSide && tightens) {
      nextStopPrice = candidate;
    }
  }
  // "keep_initial": deliberately keep original structural stop loss untouched (nextStopPrice = null).

  return {
    triggered: true,
    reason: `midterm_4h_tp1_hit_${triggerR.toFixed(1)}r`,
    oneR,
    rMultiple,
    triggerPrice,
    closePercent,
    totalClosedPercent: closePercent,
    breakevenStopPrice: nextStopPrice,
  };
}
