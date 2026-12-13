import { IFilter, FilterConfig, FilterResult, MarketData, ParamSchema } from "../types";
import { observeScannerCandleRead } from '../research/scannerReplayCapture';
import { scannerMarketDataCache } from "../../services/scannerMarketDataCache";
import { createScannerMarketClient } from "../../services/scannerMarketClient";
import { toContract } from "../../utils/contractUtils";
import { candleDurationMs } from "../../utils/candleTiming";
import { closedRegimeCandles } from "../../utils/closedRegimeCandles";
import type { CandleWindowEvidence } from "../utils/candidateEvidence";

type Candle = any;

function linearFit(values: number[]): { slope: number; intercept: number } {
  // 中文注释：最小二乘线性拟合 y = a*x + b，用于估计通道中心线
  const n = values.length;
  const xs = Array.from({ length: n }, (_, i) => i);
  const sumX = xs.reduce((a, b) => a + b, 0);
  const sumY = values.reduce((a, b) => a + b, 0);
  const sumXY = xs.reduce((acc, x, i) => acc + x * values[i], 0);
  const sumXX = xs.reduce((acc, x) => acc + x * x, 0);
  const denom = n * sumXX - sumX * sumX;
  const slope = denom !== 0 ? (n * sumXY - sumX * sumY) / denom : 0;
  const intercept = n !== 0 ? (sumY - slope * sumX) / n : 0;
  return { slope, intercept };
}

function parallelChannelOffsets(highs: number[], lows: number[], center: { slope: number; intercept: number }): { supportOffset: number; resistOffset: number } {
  // 中文注释：构造与中心线平行的支撑/压力线偏移，
  // 取 low - centerLine 的最小值作为支撑偏移，取 high - centerLine 的最大值作为压力偏移
  const n = Math.min(highs.length, lows.length);
  let minLowOff = Number.POSITIVE_INFINITY;
  let maxHighOff = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < n; i++) {
    const yCenter = center.slope * i + center.intercept;
    minLowOff = Math.min(minLowOff, lows[i] - yCenter);
    maxHighOff = Math.max(maxHighOff, highs[i] - yCenter);
  }
  // 中文注释：若数据异常，兜底为0偏移
  if (!Number.isFinite(minLowOff)) minLowOff = 0;
  if (!Number.isFinite(maxHighOff)) maxHighOff = 0;
  return { supportOffset: minLowOff, resistOffset: maxHighOff };
}

function pct(n: number): number { return n * 100; }

const minimumChannelCandles = 20;

export class TrendChannelFilter implements IFilter {
  config: FilterConfig = {
    id: "trend_channel",
    name: "趋势通道识别",
    description: "拟合近端K线的上/下沿通道，评估方向与位置",
    enabled: true,
    weight: 1.0,  // [2025-12-14 优化] 1.2 → 1.0，趋势通道有效但不应过度主导
    params: {
      timeframe: "4h",          // 中文注释：计算通道的K线周期
      lookback: 60,              // 中文注释：回看K线数量（建议40-60）
      minSlopePctPerBar: 0.02,   // 中文注释：最小斜率阈值（每根K线的百分比变化，收紧）
      nearTolerancePct: 0.45,    // 中文注释：距支撑/压力的“接近”容差（%，适配4h加密波段回踩）
      widthPctMin: 0.4,          // 中文注释：通道宽度下限（%），过窄不触发
      widthPctMax: 16.0,         // 中文注释：通道宽度上限（%），适配60根4h加密趋势振幅
      recentTouchBars: 3,        // 中文注释：最近N根是否触碰支撑/压力（辅助条件）
      requireVolume: true,       // 中文注释：是否要求量能确认（降低误触发）
      volumeRatioThreshold: 1.2, // 中文注释：量比阈值（当前/平均）
      useCache: true,            // 中文注释：优先使用共享缓存（降低调用）
    },
  };

  async filter(data: MarketData): Promise<FilterResult> {
    const p = this.config.params;
    const contract = toContract(data.symbol);
    let completedCandles: Candle[];
    let candleRead: CandleWindowEvidence | undefined;
    try {
      const candles = p.useCache ? await scannerMarketDataCache.getCandles(contract, p.timeframe, p.lookback)
        : await observeScannerCandleRead(contract, p.timeframe, p.lookback,
          () => createScannerMarketClient().getFuturesCandles(contract, p.timeframe, p.lookback), 'scanner_client_direct');
      const duration = candleDurationMs(p.timeframe);
      const now = Date.now();
      const marketTime = Math.min(data.timestamp ?? now, now);
      if ((process.env.EXCHANGE || "gate").toLowerCase() === "binance" && duration) {
        const through = Math.floor(marketTime / duration) * duration;
        // Keep the prior lookback depth, which allocated one row to the forming candle.
        const limit = p.lookback - 1;
        try {
          completedCandles = closedRegimeCandles(candles, duration, through, minimumChannelCandles).slice(-limit);
        } catch {
          candleRead = { rollingCount: candles.length, through, recovered: false };
          const bounded = await observeScannerCandleRead(contract, p.timeframe, limit, () => p.useCache
            ? scannerMarketDataCache.getCandlesThrough(contract, p.timeframe, limit, through)
            : createScannerMarketClient().getFuturesCandles(contract, p.timeframe, limit, 1, { endTime: through - 1 }),
          p.useCache ? 'scanner_cache_closed_window' : 'scanner_client_closed_window');
          candleRead.boundedCount = bounded.length;
          completedCandles = closedRegimeCandles(bounded, duration, through, minimumChannelCandles).slice(-limit);
          candleRead.recovered = true;
        }
      } else {
        completedCandles = candles.slice(0, -1);
      }
    } catch (e: any) {
      return {
        matched: false,
        score: 0,
        reason: "获取K线失败",
        metadata: { error: String(e?.message || e), ...(candleRead && { candleRead }) },
        filterId: this.config.id,
        filterWeight: this.config.weight,
        occurredAt: data.timestamp ?? Date.now(),
      };
    }

    const closes: number[] = completedCandles.map((c: any) => {
      if (c && typeof c === "object" && "c" in c) return Number.parseFloat(String(c.c));
      if (Array.isArray(c)) return Number.parseFloat(String(c[2]));
      return NaN;
    }).filter((n: number) => Number.isFinite(n));
    const highs: number[] = completedCandles.map((c: any) => {
      if (c && typeof c === "object" && "h" in c) return Number.parseFloat(String(c.h));
      if (Array.isArray(c)) return Number.parseFloat(String(c[3]));
      return NaN;
    }).filter((n: number) => Number.isFinite(n));
    const lows: number[] = completedCandles.map((c: any) => {
      if (c && typeof c === "object" && "l" in c) return Number.parseFloat(String(c.l));
      if (Array.isArray(c)) return Number.parseFloat(String(c[4]));
      return NaN;
    }).filter((n: number) => Number.isFinite(n));

    if (closes.length < minimumChannelCandles || highs.length < minimumChannelCandles || lows.length < minimumChannelCandles) {
      return {
        matched: false,
        score: 0,
        reason: "K线不足以拟合通道",
        metadata: { size: closes.length },
        filterId: this.config.id,
        filterWeight: this.config.weight,
        occurredAt: data.timestamp ?? Date.now(),
      };
    }

    const center = linearFit(closes);
    const { supportOffset, resistOffset } = parallelChannelOffsets(highs, lows, center);
    const n = closes.length;
    const lastIdx = n - 1;
    const lastClose = closes[lastIdx];
    const centerLast = center.slope * lastIdx + center.intercept;
    const supportLast = centerLast + supportOffset;
    const resistLast = centerLast + resistOffset;

    // 中文注释：通道宽度与斜率（归一化到价格百分比/每根K线）
    const mid = centerLast;
    const widthAbs = resistLast - supportLast;
    const widthPct = mid > 0 ? pct(widthAbs / mid) : 0;
    const slopePctPerBar = mid > 0 ? pct(center.slope / mid) : 0;

    // 中文注释：位置与方向判定
    const nearTol = (this.config.params.nearTolerancePct as number);
    const distToSupportPct = mid > 0 ? pct(Math.abs(lastClose - supportLast) / mid) : 0;
    const distToResistPct = mid > 0 ? pct(Math.abs(resistLast - lastClose) / mid) : 0;
    const nearSupport = distToSupportPct <= nearTol;
    const nearResistance = distToResistPct <= nearTol;
    const upChannel = center.slope > 0;
    const downChannel = center.slope < 0;

    // 中文注释：通道宽度范围约束（过窄/过宽均不触发）
    const widthMinOk = widthPct >= (this.config.params.widthPctMin as number);
    const widthMaxOk = widthPct <= (this.config.params.widthPctMax as number);

    // 中文注释：最近N根是否触碰支撑/压力（低容差），提高匹配质量
    const recentBars = Math.min(this.config.params.recentTouchBars as number, Math.min(highs.length, lows.length));
    let recentTouchSupport = false;
    let recentTouchResist = false;
    for (let k = 0; k < recentBars; k++) {
      const idx = lastIdx - k;
      const cMid = center.slope * idx + center.intercept;
      const cSup = cMid + supportOffset;
      const cRes = cMid + resistOffset;
      const lowPct = cMid > 0 ? pct(Math.abs(lows[idx] - cSup) / cMid) : 999;
      const highPct = cMid > 0 ? pct(Math.abs(highs[idx] - cRes) / cMid) : 999;
      if (lowPct <= nearTol * 0.6) recentTouchSupport = true;
      if (highPct <= nearTol * 0.6) recentTouchResist = true;
    }

    // 中文注释：量能确认（使用传入的市场数据，1h窗口）
    const volNow = Number((data as any).volume1h ?? (data as any).volume24h ?? 0);
    const volAvg = Number((data as any).volumeAvg1h ?? (data as any).volumeAvg24h ?? 1);
    const volRatio = volAvg > 0 ? (volNow / volAvg) : 1;
    const volOk = (this.config.params.requireVolume as boolean) ? (volRatio >= (this.config.params.volumeRatioThreshold as number)) : true;

    // 中文注释：匹配规则
    // 上升通道且靠近支撑 → 做多；下降通道且靠近压力 → 做空；
    // [2025-12-14 修正] 移除 closeAboveCenter/closeBelowCenter 限制，因为靠近支撑通常意味着在中心线下方
    // [2025-12-14 优化] 放宽单根K线量能要求，允许量能稍低但结构完整
    let matched = false;
    let score = 0;
    let signalDir: "long" | "short" | "none" = "none";
    let reason = "";

    const slopeOk = Math.abs(slopePctPerBar) >= (this.config.params.minSlopePctPerBar as number);
    const widthOk = widthMinOk && widthMaxOk;
    
    // 确保价格未有效跌破/突破通道（在容差范围内）
    const validSupportHold = (lastClose >= supportLast - (widthAbs * nearTol * 0.5));
    const validResistHold = (lastClose <= resistLast + (widthAbs * nearTol * 0.5));

    // 量能确认：如果要求量能，允许 0.8 倍均量即可，避免漏掉缩量回踩
    const volThreshold = (this.config.params.volumeRatioThreshold as number);
    const effectiveVolOk = (this.config.params.requireVolume as boolean) 
      ? (volRatio >= Math.min(volThreshold, 0.8)) 
      : true;

    if (upChannel && slopeOk && widthOk && effectiveVolOk && (nearSupport || recentTouchSupport) && validSupportHold) {
      matched = true;
      signalDir = "long";
      // 中文注释：评分由斜率强度、位置接近度与通道宽度共同决定
      const slopeScore = Math.min(Math.abs(slopePctPerBar) * 300, 40); // 斜率越大越靠近满分
      const posScore = Math.min((nearTol - distToSupportPct) / Math.max(nearTol, 0.1) * 40, 40);
      const widthScore = Math.min(widthPct * 0.5, 20); // 宽度越合理得分越高，过窄/过宽均限制
      const volScore = (this.config.params.requireVolume ? Math.min(volRatio / Math.max(volThreshold, 1) * 10, 10) : 0);
      score = Math.max(0, Math.min(100, slopeScore + posScore + widthScore + volScore));
      reason = `上升通道，靠近支撑${recentTouchSupport ? '/近期触碰' : ''}，斜率${slopePctPerBar.toFixed(3)}%/bar，宽度${widthPct.toFixed(2)}%，量比${volRatio.toFixed(2)}x`;
    } else if (downChannel && slopeOk && widthOk && effectiveVolOk && (nearResistance || recentTouchResist) && validResistHold) {
      matched = true;
      signalDir = "short";
      const slopeScore = Math.min(Math.abs(slopePctPerBar) * 300, 40);
      const posScore = Math.min((nearTol - distToResistPct) / Math.max(nearTol, 0.1) * 40, 40);
      const widthScore = Math.min(widthPct * 0.5, 20);
      const volScore = (this.config.params.requireVolume ? Math.min(volRatio / Math.max(volThreshold, 1) * 10, 10) : 0);
      score = Math.max(0, Math.min(100, slopeScore + posScore + widthScore + volScore));
      reason = `下降通道，靠近压力${recentTouchResist ? '/近期触碰' : ''}，斜率${slopePctPerBar.toFixed(3)}%/bar，宽度${widthPct.toFixed(2)}%，量比${volRatio.toFixed(2)}x`;
    } else {
      matched = false;
      score = 0;
      reason = "通道斜率/宽度/贴近度/量能未满足";
    }

    return {
      matched,
      score,
      reason,
      metadata: {
        channelSlopePctPerBar: slopePctPerBar,
        channelWidthPct: widthPct,
        nearSupport,
        nearResistance,
        recentTouchSupport,
        recentTouchResist,
        direction: signalDir,
        centerLast,
        supportLast,
        resistLast,
        lastClose,
        timeframe: p.timeframe,
        lookback: p.lookback,
        ...(candleRead && { candleRead }),
        widthBounds: { min: this.config.params.widthPctMin, max: this.config.params.widthPctMax },
        volume: { now: volNow, avg: volAvg, ratio: volRatio, require: this.config.params.requireVolume, threshold: this.config.params.volumeRatioThreshold },
      },
      filterId: this.config.id,
      filterWeight: this.config.weight,
      occurredAt: data.timestamp ?? Date.now(),
    };
  }

  validateParams(params: Record<string, any>): boolean {
    return (
      typeof params.timeframe === "string" && ["1m","5m","15m","1h","4h"].includes(params.timeframe) &&
      typeof params.lookback === "number" && params.lookback >= 30 && params.lookback <= 200 &&
      typeof params.minSlopePctPerBar === "number" && params.minSlopePctPerBar >= 0 && params.minSlopePctPerBar <= 1 &&
      typeof params.nearTolerancePct === "number" && params.nearTolerancePct > 0 && params.nearTolerancePct <= 5 &&
      typeof params.widthPctMin === "number" && params.widthPctMin >= 0 && params.widthPctMin <= 10 &&
      typeof params.widthPctMax === "number" && params.widthPctMax > 0 && params.widthPctMax <= 20 && params.widthPctMax >= params.widthPctMin &&
      typeof params.recentTouchBars === "number" && params.recentTouchBars >= 1 && params.recentTouchBars <= 10 &&
      (params.requireVolume === undefined || typeof params.requireVolume === "boolean") &&
      (params.volumeRatioThreshold === undefined || (typeof params.volumeRatioThreshold === "number" && params.volumeRatioThreshold >= 1)) &&
      (params.useCache === undefined || typeof params.useCache === "boolean")
    );
  }

  updateConfig(newConfig: Partial<FilterConfig>): void {
    this.config = { ...this.config, ...newConfig, params: { ...this.config.params, ...newConfig.params } };
  }

  getParamsSchema(): ParamSchema[] {
    return [
      { key: "timeframe", label: "K线周期", type: "select", default: "1h", options: [
        { label: "1分钟", value: "1m" },
        { label: "5分钟", value: "5m" },
        { label: "15分钟", value: "15m" },
        { label: "1小时", value: "1h" },
        { label: "4小时", value: "4h" },
      ], description: "用于拟合趋势通道的周期" },
      { key: "lookback", label: "回看K线数量", type: "number", default: 60, min: 30, max: 200, step: 5, description: "拟合通道的历史K线数量" },
      { key: "minSlopePctPerBar", label: "最小斜率阈值(%/bar)", type: "number", default: 0.02, min: 0, max: 1, step: 0.005, description: "过滤过于平缓的通道" },
      { key: "nearTolerancePct", label: "接近容差(%)", type: "number", default: 0.20, min: 0.1, max: 5, step: 0.05, description: "判定靠近支撑/压力的距离容差" },
      { key: "widthPctMin", label: "宽度下限(%)", type: "number", default: 0.4, min: 0.1, max: 10, step: 0.1, description: "过窄不触发，避免噪音" },
      { key: "widthPctMax", label: "宽度上限(%)", type: "number", default: 6.0, min: 0.5, max: 20, step: 0.1, description: "过宽不触发，避免过大波动" },
      { key: "recentTouchBars", label: "近期触碰根数", type: "number", default: 3, min: 1, max: 10, step: 1, description: "最近N根K线是否触碰支撑/压力作为辅证" },
      { key: "requireVolume", label: "量能确认", type: "boolean", default: true, description: "是否要求成交量相对均量放大" },
      { key: "volumeRatioThreshold", label: "量比阈值", type: "number", default: 1.2, min: 1.0, max: 10, step: 0.1, description: "当前成交量/平均成交量最小倍数" },
      { key: "useCache", label: "使用共享缓存", type: "boolean", default: true, description: "优先从共享缓存读取K线以降低开销" },
    ];
  }
}
