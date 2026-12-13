import { IFilter, FilterConfig, FilterResult, MarketData, ParamSchema } from "../types";
import { observeScannerCandleRead } from '../research/scannerReplayCapture';
import { getWindowMetrics } from "../utils/marketWindow";
import { createScannerMarketClient } from "../../services/scannerMarketClient";
import { scannerMarketDataCache } from "../../services/scannerMarketDataCache";
import { toContract } from "../../utils/contractUtils";

type Candle = any;

function sma(values: number[], period: number): number {
  if (!values || values.length < period) return 0;
  const recent = values.slice(-period);
  const sum = recent.reduce((a, b) => a + b, 0);
  return sum / period;
}

function stdDev(values: number[], period: number): number {
  if (!values || values.length < period) return 0;
  const recent = values.slice(-period);
  const mean = sma(values, period);
  const variance = recent.reduce((s, v) => s + Math.pow(v - mean, 2), 0) / period;
  return Math.sqrt(variance);
}

function bollingerWidthNorm(closes: number[], period: number, k: number): number {
  if (!closes || closes.length < period) return 0;
  const mid = sma(closes, period);
  const sd = stdDev(closes, period);
  const upper = mid + k * sd;
  const lower = mid - k * sd;
  const width = upper - lower;
  return mid > 0 ? width / mid : 0;
}

interface BbCacheEntry {
  ts: number;
  bbWidthNorm: number;
  history: number[];
}

const bbCache: Map<string, BbCacheEntry> = new Map();

export class BollingerSqueezeBreakoutFilter implements IFilter {
  config: FilterConfig = {
    id: "bollinger_squeeze_breakout",
    name: "波动率突破（布林挤压）",
    description: "检测布林带挤压后的方向性突破并量能确认",
    enabled: true,
    weight: 1.2,  // [2025-12-14 优化] 1.1 → 1.2，挤压突破是高质量信号
    params: {
      timeframe: "15m",
      period: 20,
      k: 2,
      squeezeThreshold: 0.05,
      squeezeLookback: 10,
      breakoutPct: 1.0,
      minExpansionPct: 20,
      direction: "auto",
      requireVolume: true,
      volumeRatioThreshold: 1.5,
      cacheTtlMs: 120000,
      dataSource: "aggregated",
      fetchLimit: 100,
    },
  };

  async filter(data: MarketData): Promise<FilterResult> {
    const p = this.config.params;
    const marketWindow = (["1m", "5m", "15m", "1h", "24h"].includes(p.timeframe)
      ? p.timeframe
      : "1h") as "1m" | "5m" | "15m" | "1h" | "24h";
    const { priceChange, currentVolume, avgVolume } = getWindowMetrics(data, marketWindow);

    const volumeRatio = currentVolume !== undefined && avgVolume ? currentVolume / avgVolume : NaN;
    const now = Date.now();
    const cacheKey = `${data.symbol}|${p.timeframe}|${p.period}|${p.k}`;
    let bb = 0;
    let hist: number[] = [];

    const cached = bbCache.get(cacheKey);
    if (cached && (now - cached.ts) < p.cacheTtlMs) {
      bb = cached.bbWidthNorm;
      hist = cached.history.slice();
    } else {
      if (p.dataSource === "lazy_fetch") {
        try {
          const client = createScannerMarketClient();
          const contract = toContract(data.symbol);
          const candles: Candle[] = await observeScannerCandleRead(contract, p.timeframe, p.fetchLimit,
            () => client.getFuturesCandles(contract, p.timeframe, p.fetchLimit), 'scanner_client_direct');
          const closes: number[] = (candles || []).slice(0, -1).map((c: any) => {
            if (c && typeof c === "object" && "c" in c) return Number.parseFloat(String(c.c));
            if (Array.isArray(c)) return Number.parseFloat(String(c[2]));
            return NaN;
          }).filter((n: number) => Number.isFinite(n));
          bb = bollingerWidthNorm(closes, p.period, p.k);
          hist = [];
          const look = Math.min(p.squeezeLookback * 2, closes.length);
          for (let i = look; i >= 1; i--) {
            const arr = closes.slice(0, -i + 1);
            if (arr.length >= p.period) hist.push(bollingerWidthNorm(arr, p.period, p.k));
          }
          bbCache.set(cacheKey, { ts: now, bbWidthNorm: bb, history: hist.slice(-p.squeezeLookback) });
        } catch (e: any) {
          return { matched: false, score: 0, reason: "K线获取失败", metadata: { error: String(e?.message || e), symbol: data.symbol, timeframe: p.timeframe }, filterId: this.config.id, filterWeight: this.config.weight, occurredAt: data.timestamp ?? Date.now() };
        }
      } else {
        try {
          const contract = toContract(data.symbol);
          const candles: Candle[] = await scannerMarketDataCache.getCandles(contract, p.timeframe, p.fetchLimit);
          const closes: number[] = (candles || []).slice(0, -1).map((c: any) => {
            if (c && typeof c === "object" && "c" in c) return Number.parseFloat(String(c.c));
            if (Array.isArray(c)) return Number.parseFloat(String(c[2]));
            return NaN;
          }).filter((n: number) => Number.isFinite(n));
          bb = bollingerWidthNorm(closes, p.period, p.k);
          hist = [];
          const look = Math.min(p.squeezeLookback * 2, closes.length);
          for (let i = look; i >= 1; i--) {
            const arr = closes.slice(0, -i + 1);
            if (arr.length >= p.period) hist.push(bollingerWidthNorm(arr, p.period, p.k));
          }
          bbCache.set(cacheKey, { ts: now, bbWidthNorm: bb, history: hist.slice(-p.squeezeLookback) });
        } catch (e: any) {
          return { matched: false, score: 0, reason: "缓存获取失败", metadata: { error: String(e?.message || e), symbol: data.symbol, timeframe: p.timeframe }, filterId: this.config.id, filterWeight: this.config.weight, occurredAt: data.timestamp ?? Date.now() };
        }
      }
    }

    if (priceChange === undefined) {
      return { matched: false, score: 0, reason: "数据不完整", metadata: { priceChange, volumeRatio, bbWidthNorm: bb }, filterId: this.config.id, filterWeight: this.config.weight, occurredAt: data.timestamp ?? Date.now() };
    }

    const squeezeAvg = hist.length ? hist.reduce((a, b) => a + b, 0) / hist.length : NaN;
    const inSqueeze = Number.isFinite(squeezeAvg) ? squeezeAvg <= p.squeezeThreshold : false;
    const priceAbs = Math.abs(priceChange);
    let priceCond = false;
    if (p.direction === "long") priceCond = priceChange >= p.breakoutPct;
    else if (p.direction === "short") priceCond = priceChange <= -p.breakoutPct;
    else priceCond = priceAbs >= p.breakoutPct;

    const expansionPct = Number.isFinite(squeezeAvg) && squeezeAvg > 0 ? ((bb - squeezeAvg) / squeezeAvg) * 100 : 0;
    const expansionCond = Number.isFinite(expansionPct) ? expansionPct >= p.minExpansionPct : false;
    const volCond = p.requireVolume ? (Number.isFinite(volumeRatio) && volumeRatio >= p.volumeRatioThreshold) : true;

    const matched = inSqueeze && priceCond && expansionCond && volCond;
    let score = 0;
    if (matched) {
      const priceScore = Math.min((priceAbs / Math.max(p.breakoutPct, 0.1)) * 50, 50);
      const expandScore = Math.min((expansionPct / Math.max(p.minExpansionPct, 1)) * 30, 30);
      const volScore = (p.requireVolume && Number.isFinite(volumeRatio)) ? Math.min((volumeRatio / Math.max(p.volumeRatioThreshold, 1)) * 20, 20) : 0;
      score = priceScore + expandScore + volScore;
    }

    const dir = p.direction === "auto" ? (priceChange >= 0 ? "long" : "short") : p.direction;
    return {
      matched,
      score: Math.min(score, 100),
      reason: matched ? `挤压后${dir === "short" ? "向下" : "向上"}突破，扩张${expansionPct.toFixed(2)}%${p.requireVolume && Number.isFinite(volumeRatio) ? `，量比${volumeRatio.toFixed(2)}x` : ""}` : `不满足挤压突破条件` ,
      metadata: {
        bbWidthNorm: bb,
        preSqueezeAvg: squeezeAvg,
        expansionPct,
        priceChange,
        volumeRatio,
        direction: dir,
        timeWindow: p.timeframe,
        inSqueeze,
        priceCond,
        expansionCond,
        volCond,
      },
      filterId: this.config.id,
      filterWeight: this.config.weight,
      occurredAt: data.timestamp ?? Date.now(),
    };
  }

  validateParams(params: Record<string, any>): boolean {
    return (
      typeof params.timeframe === "string" && ["1m","5m","15m","1h","4h","24h"].includes(params.timeframe) &&
      typeof params.period === "number" && params.period > 5 &&
      typeof params.k === "number" && params.k > 0 && params.k <= 4 &&
      typeof params.squeezeThreshold === "number" && params.squeezeThreshold > 0 && params.squeezeThreshold < 1 &&
      typeof params.squeezeLookback === "number" && params.squeezeLookback >= 3 && params.squeezeLookback <= 50 &&
      typeof params.breakoutPct === "number" && params.breakoutPct > 0 && params.breakoutPct <= 20 &&
      typeof params.minExpansionPct === "number" && params.minExpansionPct >= 5 && params.minExpansionPct <= 200 &&
      typeof params.direction === "string" && ["auto","long","short"].includes(params.direction) &&
      (params.requireVolume === undefined || typeof params.requireVolume === "boolean") &&
      (params.volumeRatioThreshold === undefined || (typeof params.volumeRatioThreshold === "number" && params.volumeRatioThreshold >= 1)) &&
      (params.cacheTtlMs === undefined || (typeof params.cacheTtlMs === "number" && params.cacheTtlMs >= 10000)) &&
      (params.dataSource === undefined || ["lazy_fetch","aggregated"].includes(params.dataSource)) &&
      (params.fetchLimit === undefined || (typeof params.fetchLimit === "number" && params.fetchLimit >= 50 && params.fetchLimit <= 500))
    );
  }

  updateConfig(newConfig: Partial<FilterConfig>): void {
    this.config = { ...this.config, ...newConfig, params: { ...this.config.params, ...newConfig.params } };
  }

  getParamsSchema(): ParamSchema[] {
    return [
      { key: "timeframe", label: "K线周期", type: "select", default: "15m", options: [
        { label: "1分钟", value: "1m" },
        { label: "5分钟", value: "5m" },
        { label: "15分钟", value: "15m" },
        { label: "1小时", value: "1h" },
        { label: "4小时", value: "4h" },
      ], description: "用于计算布林带与挤压窗口的周期" },
      { key: "period", label: "布林周期", type: "number", default: 20, min: 5, max: 100, step: 1, description: "布林带计算的周期长度" },
      { key: "k", label: "标准差倍数", type: "number", default: 2, min: 1, max: 4, step: 0.5, description: "布林带上下轨的标准差倍数" },
      { key: "squeezeThreshold", label: "挤压阈值(归一化)", type: "number", default: 0.05, min: 0.01, max: 0.2, step: 0.01, description: "布林带宽度归一化低于该值视为挤压" },
      { key: "squeezeLookback", label: "挤压持续周期", type: "number", default: 10, min: 3, max: 50, step: 1, description: "需要持续处于挤压状态的周期数" },
      { key: "breakoutPct", label: "突破幅度(%)", type: "number", default: 1.0, min: 0.2, max: 20, step: 0.1, description: "挤压后价格突破所需的最小百分比" },
      { key: "minExpansionPct", label: "带宽扩张要求(%)", type: "number", default: 20, min: 5, max: 200, step: 1, description: "突破时布林宽度相对挤压均值的最小扩张百分比" },
      { key: "direction", label: "方向", type: "select", default: "auto", options: [
        { label: "自动判定", value: "auto" },
        { label: "做多", value: "long" },
        { label: "做空", value: "short" },
      ], description: "突破方向设置，自动依据价格变化" },
      { key: "requireVolume", label: "量能确认", type: "boolean", default: true, description: "是否要求成交量放大确认" },
      { key: "volumeRatioThreshold", label: "量比阈值", type: "number", default: 1.5, min: 1, max: 10, step: 0.1, description: "当前成交量相对平均成交量的最小倍数" },
      { key: "cacheTtlMs", label: "缓存TTL(ms)", type: "number", default: 120000, min: 10000, max: 600000, step: 1000, description: "每symbol+周期的K线与布林计算缓存时间" },
      { key: "dataSource", label: "数据来源", type: "select", default: "aggregated", options: [
        { label: "懒加载(直连交易所)", value: "lazy_fetch" },
        { label: "聚合指标(缓存复用)", value: "aggregated" },
      ], description: "布林带数据来源模式" },
      { key: "fetchLimit", label: "K线数量", type: "number", default: 100, min: 50, max: 500, step: 10, description: "一次拉取的K线数量上限" },
    ];
  }
}
