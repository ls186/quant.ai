import { quantTimeframeMs } from "./timeframe";
import { closedRegimeCandles } from "../utils/closedRegimeCandles";
import { candleOpenTimeMs } from "../utils/candleTiming";
import type { QuantConfig, QuantEvaluation } from "./strategies";
import { makeAiForecastTarget } from "./aiForecastTarget";
import { QUANT_RULE_PROFILES } from "./rules";

/** Same frozen context for the production selector and the tool-free preview. */
export function buildQuantSelectionContext(symbol: string, source: string, raw: any[], hourly: any[],
  config: QuantConfig, evaluation: QuantEvaluation, observedAt: number, btc?: ReturnType<typeof aiMarketSnapshot>) {
  return { symbol, forecastTarget: makeAiForecastTarget(symbol, source, hourly, observedAt),
    globalBtcHourly: btc || null, regime: evaluation.regime,
    hourly: aiMarketSnapshot(hourly, 3600000, observedAt),
    execution: aiMarketSnapshot(raw, quantTimeframeMs(config.timeframe), observedAt, 25),
    features: evaluation.features, strategyDiagnostics: evaluation.diagnostics,
    ruleThresholds: QUANT_RULE_PROFILES.standard, configuredDirection: config.direction };
}

/** Timestamped evidence only; never include the unfinished trigger candle. */
export function aiMarketSnapshot(raw: any[], duration: number, now: number, limit = 50) {
  const rows = closedRegimeCandles(raw, duration, now);
  const candles = rows.slice(-limit).map(row => {
    const openTime = candleOpenTimeMs(row)!;
    const o = Number(row.o), h = Number(row.h), l = Number(row.l), c = Number(row.c);
    if (h < Math.max(o, c) || l > Math.min(o, c) || h < l) throw new Error("AI 行情高低价无效");
    return {openTime, closeTime:openTime+duration, o, h, l, c, v:Number(row.v)};
  });
  const mean = (values: number[]) => values.reduce((sum,n)=>sum+n,0)/values.length;
  const closes = rows.map(row=>Number(row.c)), sma20 = mean(closes.slice(-20)), sma50 = mean(closes.slice(-50));
  return {durationMs:duration, closedThrough:candles.at(-1)!.closeTime, validatedBars:rows.length,
    sma20, sma50, separationPct:(sma20/sma50-1)*100, candles};
}
