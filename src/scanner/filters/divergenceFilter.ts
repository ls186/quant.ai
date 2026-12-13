import { IFilter, FilterConfig, FilterResult, MarketData, ParamSchema } from "../types";
import { scannerMarketDataCache } from "../../services/scannerMarketDataCache";
import { toContract } from "../../utils/contractUtils";
import { IndicatorMemo, indicatorMemoKey } from "../utils/indicatorMemo";

type Candle = any;

function ema(values: number[], period: number): number {
  if (!values || values.length === 0) return 0;
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return Number.isFinite(e) ? e : 0;
}

function rsi(values: number[], period: number): number[] {
  if (!values || values.length < period + 1) return Array(values.length).fill(50);
  const out: number[] = [];
  let gains = 0, losses = 0;
  for (let i = 1; i <= period; i++) {
    const ch = values[i] - values[i - 1];
    if (ch > 0) gains += ch; else losses -= ch;
  }
  out[period] = 100 - 100 / (1 + (gains / Math.max(losses, 1e-9)));
  for (let i = period + 1; i < values.length; i++) {
    const ch = values[i] - values[i - 1];
    gains = (gains * (period - 1) + Math.max(ch, 0)) / period;
    losses = (losses * (period - 1) + Math.max(-ch, 0)) / period;
    out[i] = 100 - 100 / (1 + (gains / Math.max(losses, 1e-9)));
  }
  for (let i = 0; i < values.length; i++) if (!Number.isFinite(out[i])) out[i] = 50;
  return out;
}

function macd(values: number[]): number[] {
  if (!values || values.length < 26) return Array(values.length).fill(0);
  const ema12Arr: number[] = [];
  const ema26Arr: number[] = [];
  let e12 = values[0], e26 = values[0];
  const k12 = 2 / (12 + 1), k26 = 2 / (26 + 1);
  for (let i = 1; i < values.length; i++) {
    e12 = values[i] * k12 + e12 * (1 - k12);
    e26 = values[i] * k26 + e26 * (1 - k26);
    ema12Arr[i] = e12; ema26Arr[i] = e26;
  }
  return values.map((_, i) => (ema12Arr[i] ?? 0) - (ema26Arr[i] ?? 0));
}

function findPivots(values: number[], lookback: number): { highs: number[]; lows: number[] } {
  const highs: number[] = []; const lows: number[] = [];
  const start = Math.max(2, values.length - lookback);
  for (let i = start; i < values.length - 1; i++) {
    if (values[i] > values[i - 1] && values[i] > values[i + 1]) highs.push(i);
    if (values[i] < values[i - 1] && values[i] < values[i + 1]) lows.push(i);
  }
  return { highs, lows };
}

const dvCache = new IndicatorMemo<{closes:number[];volumes:number[];highs:number[];lows:number[];indSeries:number[]}>();

export class DivergenceFilter implements IFilter {
  config: FilterConfig = {
    id: "divergence",
    name: "价格与指标背离",
    description: "检测RSI/MACD与价格的看涨/看跌背离",
    enabled: true,
    weight: 0.65,  // 优化：降低反转信号权重，减少单点背离主导评分
    params: {
      timeframe: "15m",
      indicator: "RSI",
      pivotLookback: 30,
      minDivergenceStrength: 1.5,
      requireVolume: true,
      volumeRatioThreshold: 1.5,
      confirmNextCandle: true,
      cacheTtlMs: 120000,
      fetchLimit: 150,
    },
  };

  async filter(data: MarketData): Promise<FilterResult> {
    const p = this.config.params;
    const contract = toContract(data.symbol);
    const now = Date.now();
    const cacheKey = indicatorMemoKey(data.symbol,p.timeframe,[p.fetchLimit,p.indicator,p.pivotLookback,p.cacheTtlMs]);
    let closes: number[] = []; let volumes: number[] = [];
    let highs:number[]=[],lows:number[]=[],indSeries:number[]=[];
    try {
      const cached = dvCache.get(cacheKey,now);
      if (cached) {
        closes = cached.closes; volumes = cached.volumes;
        highs=cached.highs;lows=cached.lows;indSeries=cached.indSeries;
      } else {
        const candles: Candle[] = await scannerMarketDataCache.getCandles(contract, p.timeframe, p.fetchLimit);
        const completedCandles = (candles || []).slice(0, -1);
        closes = completedCandles.map((c: any) => (c && typeof c === "object" && "c" in c) ? Number.parseFloat(String(c.c)) : Array.isArray(c) ? Number.parseFloat(String(c[2])) : NaN).filter((n: number) => Number.isFinite(n));
        volumes = completedCandles.map((c: any) => (c && typeof c === "object" && "v" in c) ? Number.parseFloat(String(c.v)) : Array.isArray(c) ? Number.parseFloat(String(c[1])) : 0).filter((n: number) => n >= 0);
        ({highs,lows}=findPivots(closes,p.pivotLookback));
        indSeries=p.indicator==="RSI"?rsi(closes,14):macd(closes);
        dvCache.set(cacheKey,p.timeframe,now,p.cacheTtlMs,{closes,volumes,highs,lows,indSeries});
      }
    } catch (e: any) {
      return { matched: false, score: 0, reason: "K线获取失败", metadata: { error: String(e?.message || e) }, filterId: this.config.id, filterWeight: this.config.weight, occurredAt: data.timestamp ?? Date.now() };
    }
    if (closes.length < Math.max(30, p.pivotLookback)) {
      return { matched: false, score: 0, reason: "数据不足", metadata: {}, filterId: this.config.id, filterWeight: this.config.weight, occurredAt: data.timestamp ?? Date.now() };
    }

    const useHighs = highs.slice(-2); const useLows = lows.slice(-2);
    let matched = false; let kind: "bullish" | "bearish" | "none" = "none"; let strength = 0;

    // 看跌背离：价格高点抬高，指标高点降低
    if (useHighs.length === 2) {
      const [i1, i2] = useHighs;
      const priceHigherHigh = closes[i2] > closes[i1];
      const indicatorLowerHigh = indSeries[i2] < indSeries[i1];
      if (priceHigherHigh && indicatorLowerHigh) {
        matched = true; kind = "bearish";
        strength = Math.abs((closes[i2] - closes[i1]) / closes[i1] * 100) + Math.abs((indSeries[i1] - indSeries[i2]) / Math.max(Math.abs(indSeries[i1]), 1e-9) * 100);
      }
    }
    // 看涨背离：价格低点走低，指标低点抬高
    if (!matched && useLows.length === 2) {
      const [j1, j2] = useLows;
      const priceLowerLow = closes[j2] < closes[j1];
      const indicatorHigherLow = indSeries[j2] > indSeries[j1];
      if (priceLowerLow && indicatorHigherLow) {
        matched = true; kind = "bullish";
        strength = Math.abs((closes[j1] - closes[j2]) / closes[j1] * 100) + Math.abs((indSeries[j2] - indSeries[j1]) / Math.max(Math.abs(indSeries[j1]), 1e-9) * 100);
      }
    }

    // 量能确认
    const historicalVolumes = volumes.slice(0, -1);
    const avgVol = historicalVolumes.length ? historicalVolumes.reduce((a, b) => a + b, 0) / historicalVolumes.length : 0;
    const volRatio = avgVol > 0 ? ((volumes.at(-1) || 0) / avgVol) : 1;
    const volCond = p.requireVolume ? volRatio >= p.volumeRatioThreshold : true;

    // 下一根确认（保守实现）：
    // 若开启确认，则基于最后两根收盘价的相对关系进行方向性确认
    // 看涨背离需要最近一根收盘价高于上一根；看跌背离需要最近一根收盘价低于上一根
    const lastClose = closes.at(-1) ?? 0;
    const prevClose = closes.at(-2) ?? lastClose;
    const confirmCond = p.confirmNextCandle
      ? (kind === "bullish" ? (lastClose > prevClose) : (kind === "bearish" ? (lastClose < prevClose) : true))
      : true;

    const strongEnough = strength >= p.minDivergenceStrength;
    matched = matched && volCond && confirmCond && strongEnough;

    let score = 0;
    if (matched) {
      const strScore = Math.min(60, (strength / Math.max(p.minDivergenceStrength, 0.1)) * 60);
      const volScore = p.requireVolume ? Math.min(20, (volRatio / Math.max(p.volumeRatioThreshold, 1)) * 20) : 0;
      const confScore = p.confirmNextCandle ? 20 : 10;
      score = strScore + volScore + confScore;
    }

    return {
      matched,
      score: Math.min(score, 100),
      reason: matched ? `${kind === "bearish" ? "看跌" : "看涨"}背离成立，强度满足` : "未检测到有效背离或确认不足",
      metadata: {
        kind,
        strength,
        volRatio,
        indicator: p.indicator,
        timeframe: p.timeframe,
      },
      filterId: this.config.id,
      filterWeight: this.config.weight,
      occurredAt: data.timestamp ?? Date.now(),
    };
  }

  validateParams(params: Record<string, any>): boolean {
    return (
      typeof params.timeframe === "string" && ["1m","3m","5m","15m","30m","1h","4h"].includes(params.timeframe) &&
      ["RSI","MACD"].includes(params.indicator) &&
      typeof params.pivotLookback === "number" && params.pivotLookback >= 20 && params.pivotLookback <= 200 &&
      typeof params.minDivergenceStrength === "number" && params.minDivergenceStrength >= 0 && params.minDivergenceStrength <= 100 &&
      (params.requireVolume === undefined || typeof params.requireVolume === "boolean") &&
      (params.volumeRatioThreshold === undefined || (typeof params.volumeRatioThreshold === "number" && params.volumeRatioThreshold >= 1)) &&
      (params.confirmNextCandle === undefined || typeof params.confirmNextCandle === "boolean") &&
      (params.cacheTtlMs === undefined || (typeof params.cacheTtlMs === "number" && params.cacheTtlMs >= 10000)) &&
      (params.fetchLimit === undefined || (typeof params.fetchLimit === "number" && params.fetchLimit >= 50 && params.fetchLimit <= 500))
    );
  }

  updateConfig(newConfig: Partial<FilterConfig>): void {
    this.config = { ...this.config, ...newConfig, params: { ...this.config.params, ...newConfig.params } };
  }

  getParamsSchema(): ParamSchema[] {
    return [
      { key: "timeframe", label: "K线周期", type: "select", default: "15m", options: [
        { label: "5分钟", value: "5m" },
        { label: "15分钟", value: "15m" },
        { label: "1小时", value: "1h" },
      ], description: "用于背离检测的周期" },
      { key: "indicator", label: "指标类型", type: "select", default: "RSI", options: [
        { label: "RSI", value: "RSI" },
        { label: "MACD", value: "MACD" },
      ], description: "与价格比较的技术指标" },
      { key: "pivotLookback", label: "pivot窗口", type: "number", default: 30, min: 20, max: 200, step: 1, description: "寻找最近两个峰/谷的窗口长度" },
      { key: "minDivergenceStrength", label: "最小背离强度", type: "number", default: 0.5, min: 0, max: 100, step: 0.1, description: "价格与指标差异的综合强度阈值" },
      { key: "requireVolume", label: "量能确认", type: "boolean", default: true, description: "是否要求量比达标" },
      { key: "volumeRatioThreshold", label: "量比阈值", type: "number", default: 1.2, min: 1, max: 10, step: 0.1, description: "当前成交量/平均成交量的最小倍数" },
      { key: "confirmNextCandle", label: "下一根确认", type: "boolean", default: true, description: "是否需要下一根K线方向确认" },
      { key: "cacheTtlMs", label: "缓存TTL(ms)", type: "number", default: 120000, min: 10000, max: 600000, step: 1000, description: "每symbol+周期的K线缓存时间" },
      { key: "fetchLimit", label: "K线数量", type: "number", default: 150, min: 50, max: 500, step: 10, description: "一次拉取的K线数量上限" },
    ];
  }
}
