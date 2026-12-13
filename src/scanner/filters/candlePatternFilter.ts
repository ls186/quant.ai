import { IFilter, FilterConfig, FilterResult, MarketData, ParamSchema } from "../types";
import { scannerMarketDataCache } from "../../services/scannerMarketDataCache";
import { toContract } from "../../utils/contractUtils";

type Candle = any;

interface OHLC { o: number; h: number; l: number; c: number; v?: number }

function parseCandles(candles: Candle[]): OHLC[] {
  return (candles || []).map((c: any) => {
    if (c && typeof c === "object" && "o" in c) {
      return { o: +c.o, h: +c.h, l: +c.l, c: +c.c, v: +c.v };
    }
    if (Array.isArray(c)) {
      return { o: +c[5], h: +c[3], l: +c[4], c: +c[2], v: +c[1] };
    }
    return { o: 0, h: 0, l: 0, c: 0, v: 0 };
  }).filter(k => Number.isFinite(k.o) && Number.isFinite(k.h) && Number.isFinite(k.l) && Number.isFinite(k.c));
}

function bodySize(k: OHLC) { return Math.abs(k.c - k.o); }
function rangeSize(k: OHLC) { return Math.abs(k.h - k.l); }
function upperShadow(k: OHLC) { return Math.max(0, (k.h - Math.max(k.c, k.o))); }
function lowerShadow(k: OHLC) { return Math.max(0, (Math.min(k.c, k.o) - k.l)); }

function isBullishEngulfing(a: OHLC, b: OHLC, strictness: number) {
  const cond1 = a.c < a.o && b.c > b.o; // 先跌后涨
  const cond2 = (b.c > a.o) && (b.o < a.c); // 实体完全吞没
  const cond3 = bodySize(b) >= bodySize(a) * (1 + strictness * 0.5);
  return cond1 && cond2 && cond3;
}

function isBearishEngulfing(a: OHLC, b: OHLC, strictness: number) {
  const cond1 = a.c > a.o && b.c < b.o;
  const cond2 = (b.o > a.c) && (b.c < a.o);
  const cond3 = bodySize(b) >= bodySize(a) * (1 + strictness * 0.5);
  return cond1 && cond2 && cond3;
}

function isHammer(b: OHLC, strictness: number) {
  const body = bodySize(b), rng = rangeSize(b);
  const ls = lowerShadow(b), us = upperShadow(b);
  const cond1 = ls >= body * (2 + strictness) && us <= body * (0.5 + strictness * 0.2);
  const cond2 = body / rng <= 0.4 + strictness * 0.1; // 实体占比小
  return cond1 && cond2;
}

function isShootingStar(b: OHLC, strictness: number) {
  const body = bodySize(b), rng = rangeSize(b);
  const ls = lowerShadow(b), us = upperShadow(b);
  const cond1 = us >= body * (2 + strictness) && ls <= body * (0.5 + strictness * 0.2);
  const cond2 = body / rng <= 0.4 + strictness * 0.1;
  return cond1 && cond2;
}

function isDoji(b: OHLC, strictness: number) {
  const rng = rangeSize(b);
  const cond = bodySize(b) <= rng * (0.1 + strictness * 0.05);
  return cond;
}

const cpCache: Map<string, { ts: number; candles: OHLC[] }> = new Map();

export class CandlePatternFilter implements IFilter {
  config: FilterConfig = {
    id: "candle_pattern",
    name: "K线形态反转",
    description: "识别经典反转形态（吞没/锤子/射击之星/十字星等）",
    enabled: true,
    weight: 0.7,  // [2025-12-14 优化] 0.6 → 0.7，略微提升形态权重
    params: {
      timeframe: "15m",
      patternsEnabled: ["bullish_engulfing","bearish_engulfing","hammer","shooting_star","doji"],
      strictness: 0.7,
      requireVolume: true,  // 要求成交量确认提高信号质量
      volumeRatioThreshold: 1.5,
      confirmNextCandle: true,
      cacheTtlMs: 120000,
      fetchLimit: 100,
    },
  };

  async filter(data: MarketData): Promise<FilterResult> {
    const p = this.config.params;
    const contract = toContract(data.symbol);
    const now = Date.now();
    const cacheKey = `${data.symbol}|${p.timeframe}`;
    let ks: OHLC[] = [];
    try {
      const cached = cpCache.get(cacheKey);
      if (cached && (now - cached.ts) < p.cacheTtlMs) {
        ks = cached.candles;
      } else {
        const candles: Candle[] = await scannerMarketDataCache.getCandles(contract, p.timeframe, p.fetchLimit);
        ks = parseCandles(candles.slice(0, -1));
        cpCache.set(cacheKey, { ts: now, candles: ks });
      }
    } catch (e: any) {
      return { matched: false, score: 0, reason: "K线获取失败", metadata: { error: String(e?.message || e) }, filterId: this.config.id, filterWeight: this.config.weight, occurredAt: data.timestamp ?? Date.now() };
    }
    const requiredCandles = p.confirmNextCandle ? 3 : 2;
    if (ks.length < requiredCandles) return { matched: false, score: 0, reason: "数据不足", metadata: {}, filterId: this.config.id, filterWeight: this.config.weight, occurredAt: data.timestamp ?? Date.now() };

    const a = ks.at(p.confirmNextCandle ? -3 : -2)!;
    const b = ks.at(p.confirmNextCandle ? -2 : -1)!;
    const confirmation = ks.at(-1)!;
    const enabled = new Set<string>(p.patternsEnabled || []);
    let matched = false; let kind: string = ""; let dir: "bullish" | "bearish" | "neutral" = "bullish";
    if (!matched && enabled.has("bullish_engulfing") && isBullishEngulfing(a, b, p.strictness)) { matched = true; kind = "bullish_engulfing"; dir = "bullish"; }
    if (!matched && enabled.has("bearish_engulfing") && isBearishEngulfing(a, b, p.strictness)) { matched = true; kind = "bearish_engulfing"; dir = "bearish"; }
    if (!matched && enabled.has("hammer") && isHammer(b, p.strictness)) { matched = true; kind = "hammer"; dir = "bullish"; }
    if (!matched && enabled.has("shooting_star") && isShootingStar(b, p.strictness)) { matched = true; kind = "shooting_star"; dir = "bearish"; }
    if (!matched && enabled.has("doji") && isDoji(b, p.strictness)) {
       matched = true;
       kind = "doji";
       // 优化Doji方向判断：
       // 1. 蜻蜓十字星（下影线长，无上影线）-> 看涨
       // 2. 墓碑十字星（上影线长，无下影线）-> 看跌
       // 3. 普通十字星 -> 中性（neutral），不贡献方向投票
       const us = upperShadow(b);
       const ls = lowerShadow(b);
       const body = bodySize(b);
       const threshold = body * 2; // 影线显著长于实体
       
       if (ls > us * 2 && ls > threshold) dir = "bullish"; // Dragonfly
       else if (us > ls * 2 && us > threshold) dir = "bearish"; // Gravestone
       else dir = "neutral"; // Standard Rickshaw Man
    }

    // 量能确认
    const vols = ks.map(k => k.v || 0);
    const historicalVols = vols.slice(0, -1);
    const avgVol = historicalVols.length ? historicalVols.reduce((x, y) => x + y, 0) / historicalVols.length : 0;
    const volRatio = avgVol > 0 ? ((vols.at(-1) || 0) / avgVol) : 1;
    const volCond = p.requireVolume ? volRatio >= p.volumeRatioThreshold : true;

    const confirmCond = p.confirmNextCandle
      ? (dir === "bullish"
          ? confirmation.c > confirmation.o && confirmation.c > b.c
          : dir === "bearish"
            ? confirmation.c < confirmation.o && confirmation.c < b.c
            : true)
      : true;

    matched = matched && volCond && confirmCond;
    let score = 0;
    if (matched) {
      const confBase = kind.includes("engulfing") ? 60 : kind === "doji" ? 40 : 50;
      const strictBonus = Math.min(20, p.strictness * 20);
      const volScore = p.requireVolume ? Math.min(20, (volRatio / Math.max(p.volumeRatioThreshold, 1)) * 20) : 0;
      score = confBase + strictBonus + volScore;
      // [2025-12-14] 中性十字星评分打折，降低干扰
      if (dir === "neutral") score *= 0.6;
    }

    const kindMap: Record<string, string> = {
      bullish_engulfing: "看涨吞没",
      bearish_engulfing: "看跌吞没",
      hammer: "锤子线",
      shooting_star: "射击之星",
      doji: "十字星",
    };
    const kindLabel = kindMap[kind] || kind;
    const dirText = dir === "bullish" ? "看涨" : dir === "bearish" ? "看跌" : "中性(盘整)";
    
    return {
      matched,
      score: Math.min(score, 100),
      reason: matched ? `检测到形态：${kindLabel}，方向${dirText}` : "未检测到有效形态或确认不足",
      metadata: {
        kind,
        dir,
        strictness: p.strictness,
        volRatio,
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
      Array.isArray(params.patternsEnabled) && params.patternsEnabled.every((x: any) => typeof x === "string") &&
      typeof params.strictness === "number" && params.strictness >= 0 && params.strictness <= 1 &&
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
      ], description: "形态识别的周期" },
      { key: "patternsEnabled", label: "启用形态", type: "multiselect", default: ["bullish_engulfing","bearish_engulfing","hammer","shooting_star","doji"], options: [
        { label: "看涨吞没", value: "bullish_engulfing" },
        { label: "看跌吞没", value: "bearish_engulfing" },
        { label: "锤子线", value: "hammer" },
        { label: "射击之星", value: "shooting_star" },
        { label: "十字星", value: "doji" },
      ], description: "启用的形态（多选）" },
      { key: "strictness", label: "严格度(0-1)", type: "number", default: 0.5, min: 0, max: 1, step: 0.05, description: "形态判定的严格程度" },
      { key: "requireVolume", label: "量能确认", type: "boolean", default: true, description: "是否要求量比达标" },
      { key: "volumeRatioThreshold", label: "量比阈值", type: "number", default: 1.3, min: 1, max: 10, step: 0.1, description: "当前成交量/平均成交量的最小倍数" },
      { key: "confirmNextCandle", label: "下一根确认", type: "boolean", default: false, description: "是否需要下一根K线方向确认" },
      { key: "cacheTtlMs", label: "缓存TTL(ms)", type: "number", default: 120000, min: 10000, max: 600000, step: 1000, description: "每symbol+周期的K线缓存时间" },
      { key: "fetchLimit", label: "K线数量", type: "number", default: 100, min: 50, max: 500, step: 10, description: "一次拉取的K线数量上限" },
    ];
  }
}
