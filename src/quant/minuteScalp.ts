import { closedRegimeCandles } from "../utils/closedRegimeCandles";
import { candleOpenTimeMs } from "../utils/candleTiming";
import { quantEntryPlan, quantMinRewardRisk } from "./entryPlan";
import { quantMinimumStopForRewardRisk, quantRoundTripCost, quantCostEvidence } from "./costModel";
import { bookImbalanceOpposes, holdingCrossesFundingSettlement } from "./microstructure";

/** Entry-time book veto; the 10 bps resting-size imbalance is read with the same quote that gates freshness. */
export function assertMinuteScalpBook(signal: Pick<QuantSignal, "strategy" | "side">, imbalance: number | null | undefined) {
  if (signal.strategy === "minute_scalp" && bookImbalanceOpposes(signal.side, imbalance))
    throw new QuantEntryBlockedError("quant_minute_scalp_book_imbalance", "盘口 10 bps 内挂单明显逆向，放弃分钟剥头皮入场", {imbalance});
}
import { QuantEntryBlockedError } from "./entryGuard";
import type { QuantConfig, QuantEvaluation, QuantSignal } from "./strategies";
import type { QuantEntryRules, QuantRuleProfile } from "./rules";

// Versioned, fixed first-release policy. Existing strategies keep their own cadence.
export const MINUTE_SCALP = Object.freeze({ signalAgeMs: 30_000, quoteAgeMs: 2_000,
  scanBudgetMs: 15_000, maxSymbols: 4, maxHoldingHours: 10 / 60, targetAtrMultiple: 2.5,
  minAtrFraction: 0.0015, maxAtrFraction: 0.006, maxStopFraction: 0.004, maxTargetFraction: 0.01 });

/** The same capped price distances are used by both cost diagnostics and actual signals. */
export function minuteScalpDistances(atrFraction: number) {
  return {stopPct: Math.max(MINUTE_SCALP.minAtrFraction, Math.min(MINUTE_SCALP.maxStopFraction, atrFraction)),
    targetPct: Math.min(MINUTE_SCALP.maxTargetFraction, atrFraction * MINUTE_SCALP.targetAtrMultiple)};
}

export function minuteScalpCostProfile(config: QuantConfig) {
  const cost = quantRoundTripCost(config), minRewardRisk = quantMinRewardRisk(config);
  // Both distances saturate at 0.4% ATR. Above that point neither edge nor net R/R can improve.
  const cap = minuteScalpDistances(MINUTE_SCALP.maxAtrFraction);
  const maxRewardRisk = (cap.targetPct - cost) / (cap.stopPct + cost);
  const maxEdgeBps = (cap.targetPct - cost) * 10000;
  const floor = Math.max(MINUTE_SCALP.minAtrFraction,
    quantMinimumStopForRewardRisk(MINUTE_SCALP.targetAtrMultiple, cost, minRewardRisk),
    (cost + config.minEdgeBps / 10000) / MINUTE_SCALP.targetAtrMultiple);
  const feasible = maxRewardRisk >= minRewardRisk && maxEdgeBps >= config.minEdgeBps && floor <= MINUTE_SCALP.maxAtrFraction;
  return {costEvidence: quantCostEvidence(config), feasible, minAtrFraction: feasible ? floor : null, costBps: cost * 10000, maxRewardRisk, maxEdgeBps,
    reason: feasible ? "" : `分钟剥头皮扣费配置无可行入场区间：往返成本 ${(cost * 10000).toFixed(2)} bps，止盈上限 ${(cap.targetPct * 100).toFixed(2)}%、止损上限 ${(cap.stopPct * 100).toFixed(2)}%；最高扣费盈亏比 ${maxRewardRisk.toFixed(4)}（要求 ≥${minRewardRisk}），最大净空间 ${maxEdgeBps.toFixed(2)} bps（要求 ≥${config.minEdgeBps}）。提高 ATR 无法解除此限制`};
}

/** Read-only cache fetches may finish in the background; they never authorize late execution. */
export async function waitMinuteScalpData<T>(pending: Promise<T>, startedAt: number): Promise<T> {
  const remaining = MINUTE_SCALP.scanBudgetMs - (Date.now() - startedAt);
  if (remaining <= 0 || remaining > MINUTE_SCALP.scanBudgetMs)
    throw new QuantEntryBlockedError("quant_minute_scalp_scan_slow", "分钟行情扫描超过 15 秒预算", {startedAt});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new QuantEntryBlockedError("quant_minute_scalp_scan_slow", "分钟行情扫描超过 15 秒预算", {startedAt})), remaining);
    })]);
  } finally { clearTimeout(timer); }
}

/** A bounded universe prevents all-market REST work from consuming the entry window. */
export function minuteScalpSymbols(value: string | readonly unknown[] = process.env.QUANT_MINUTE_SCALP_SYMBOLS ?? "BTC,ETH"): string[] {
  const raw = typeof value === "string" ? value.split(",") : [...value];
  const symbols = raw.map(s => typeof s === "string" ? s.trim().toUpperCase().replace(/_USDT$/, "") : "");
  if (!symbols.length || new Set(symbols).size !== symbols.length || symbols.length > MINUTE_SCALP.maxSymbols || symbols.some(s => !/^[A-Z0-9]{2,20}$/.test(s)))
    throw new Error("分钟剥头皮固定币种须为 1–4 个不重复币种，例如 BTC,ETH");
  return symbols;
}

export function assertMinuteScalpTiming(signal: Pick<QuantSignal, "strategy" | "barClose" | "expiresAt">,
  now = Date.now(), quoteRequestedAt?: number) {
  if (signal.strategy !== "minute_scalp") return;
  const ageMs = now - signal.barClose;
  if (![now, signal.barClose, signal.expiresAt].every(Number.isSafeInteger) || ageMs < 0 ||
      ageMs >= MINUTE_SCALP.signalAgeMs || now >= signal.expiresAt)
    throw new QuantEntryBlockedError("quant_minute_scalp_expired", "分钟剥头皮信号超过 30 秒入场窗口", {ageMs, ...MINUTE_SCALP});
  if (quoteRequestedAt !== undefined && (!Number.isSafeInteger(quoteRequestedAt) || now < quoteRequestedAt || now - quoteRequestedAt >= MINUTE_SCALP.quoteAgeMs))
    throw new QuantEntryBlockedError("quant_entry_quote_stale", "分钟剥头皮盘口超过 2 秒有效期（包含 API 耗时）", {quoteRequestedAt, now, maxAgeMs: MINUTE_SCALP.quoteAgeMs});
}

/** Closed 1m breakout, confirmed by complete 5m aggregates from the same source. */
export function evaluateMinuteScalp(symbol: string, raw: any[], config: QuantConfig, now: number,
  ruleProfile: QuantRuleProfile, rules: QuantEntryRules): QuantEvaluation {
  const bars = closedRegimeCandles(raw, 60_000, now, 60);
  if (bars.some(b => Number(b.h) < Math.max(Number(b.o), Number(b.c)) || Number(b.l) > Math.min(Number(b.o), Number(b.c))))
    throw new Error("分钟剥头皮 OHLC 无效");
  const groups = new Map<number, any[]>();
  for (const bar of bars) {
    const bucket = Math.floor(candleOpenTimeMs(bar)! / 300_000) * 300_000;
    groups.set(bucket, [...(groups.get(bucket) ?? []), bar]);
  }
  const five = [...groups.entries()].filter(([t, rows]) => rows.length === 5 && t + 300_000 <= now).map(([, rows]) => Number(rows.at(-1)!.c));
  if (five.length < 7) throw new Error("分钟剥头皮缺少完整 5m 背景");
  const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
  const fast = mean(five.slice(-3)), slow = mean(five.slice(-6)), previousFast = mean(five.slice(-4, -1));
  const regime = fast > slow && fast > previousFast ? "trend_up" : fast < slow && fast < previousFast ? "trend_down" : "range";
  const last = bars.at(-1)!, entry = Number(last.c), history = bars.slice(-11, -1);
  const high = Math.max(...history.map(b => Number(b.h))), low = Math.min(...history.map(b => Number(b.l)));
  const avgVolume = mean(bars.slice(-21, -1).map(b => Number(b.v))), volume = Number(last.v);
  const atr = mean(bars.slice(-14).map((b, i) => Math.max(Number(b.h) - Number(b.l),
    Math.abs(Number(b.h) - Number(bars[bars.length - 15 + i].c)), Math.abs(Number(b.l) - Number(bars[bars.length - 15 + i].c)))));
  const atrPct = atr / entry, barClose = candleOpenTimeMs(last)! + 60_000;
  const costProfile = minuteScalpCostProfile(config);
  const features: Record<string, number> = {entry, atr14: atr, atrPct: atrPct * 100,
    minuteCostFeasible: Number(costProfile.feasible), minuteCostBps: costProfile.costBps,
    minuteMaxRewardRisk: costProfile.maxRewardRisk, minuteMaxEdgeBps: costProfile.maxEdgeBps,
    fiveMinuteFast: fast, fiveMinuteSlow: slow,
    previousHigh10: high, previousLow10: low, rangePct: (high - low) / entry * 100,
    volume, averageVolume20: avgVolume, volumeRatio: avgVolume > 0 ? volume / avgVolume : 0};
  if (costProfile.minAtrFraction !== null) features.minAtrPctForCost = costProfile.minAtrFraction * 100;
  const diagnostic: QuantEvaluation["diagnostics"][number] = {strategy: "minute_scalp", enabled: config.strategies.includes("minute_scalp"), checks: []};
  const signals: QuantSignal[] = [];
  for (const side of ["long", "short"] as const) {
    const location = Number(last.h) > Number(last.l) ? (side === "long" ? entry - Number(last.l) : Number(last.h) - entry) / (Number(last.h) - Number(last.l)) : 0;
    const conditions = {
      "策略未启用": diagnostic.enabled,
      "分钟剥头皮仅使用 1m 周期": config.timeframe === "1m",
      "方向未启用": config.direction === "both" || config.direction === side,
      "5m 背景未同向": regime === (side === "long" ? "trend_up" : "trend_down"),
      "未突破此前十根高低点区间": side === "long" ? entry > high : entry < low,
      "突破量能不足": avgVolume > 0 && volume >= avgVolume * Math.max(1.5, rules.breakoutVolume),
      "区间过宽": (high - low) / entry < Math.min(0.02, rules.breakoutRange),
      "突破收盘位置不足": location >= 0.75,
      "突破实体方向不符": side === "long" ? entry > Number(last.o) : entry < Number(last.o),
      "分钟波动不在研究范围": atrPct >= MINUTE_SCALP.minAtrFraction && atrPct <= MINUTE_SCALP.maxAtrFraction,
      "分钟扣费配置无可行入场区间": costProfile.feasible,
      "分钟波动低于扣费下限": costProfile.minAtrFraction === null || atrPct >= costProfile.minAtrFraction,
      "信号已过期": now >= barClose && now - barClose < MINUTE_SCALP.signalAgeMs,
      "持仓窗口跨越资金费结算": !holdingCrossesFundingSettlement(barClose, MINUTE_SCALP.signalAgeMs + MINUTE_SCALP.maxHoldingHours * 3600000),
    };
    const failed = Object.entries(conditions).filter(([, pass]) => !pass).map(([reason]) => reason);
    diagnostic.checks.push({side, failed});
    if (failed.length) continue;
    // Targets are volatility-derived, never inflated merely to pass the cost gate.
    const {stopPct, targetPct} = minuteScalpDistances(atrPct);
    try {
      const plan = quantEntryPlan({side, entry, stopPct, targetPct}, config, entry);
      signals.push({strategy: "minute_scalp", version: 2, ruleProfile, symbol, side, entry, stopPct, targetPct,
        barClose, expiresAt: barClose + MINUTE_SCALP.signalAgeMs, maxHoldingHours: MINUTE_SCALP.maxHoldingHours,
        regime, edgeBps: plan.edgeBps, reason: "5m 背景同向，1m 放量收盘突破；最长持有 10 分钟",
        volatility: {protocol: 1, period: 14, timeframe: "1m", barClose, atrPrice: atr, atrPriceFraction: atrPct}});
    } catch (error) { failed.push(String(error)); }
  }
  return {signals, regime, features, costEvidence: costProfile.costEvidence, diagnostics: [diagnostic], reason: !costProfile.feasible ? costProfile.reason : signals.length ? "分钟剥头皮信号成立" : "分钟剥头皮结构、时效或扣费空间不足"};
}
