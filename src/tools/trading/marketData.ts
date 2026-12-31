import { alignedPreviewOpen, type GateDiagnostics } from "../../portfolio/gateStudy";
import { computeWilderAdx14 } from "../../quant/regimeQuality";
import { observedFundingRate } from "../../services/fundingRateHistory";
import { scannerMarketDataCache } from "../../services/scannerMarketDataCache";
import { scannerMarketSource } from "../../services/scannerMarketSource";
import { closedRegimeCandles } from "../../utils/closedRegimeCandles";
import { candleDurationMs, candleOpenTimeMs } from "../../utils/candleTiming";
/**
 * quant.ai - AI 加密货币自动交易系统
 * Copyright (C) 2025 sixi
 * 
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 * 
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 * 
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

/**
 * 市场数据工具
 */
import { createTool } from "@voltagent/core";
import { z } from "zod";
import { createExchangeClient } from "../../services/exchangeClient";
import { sharedMarketDataCache } from "../../services/SharedMarketDataCache"; // 中文注释：共享行情缓存服务，避免重复API调用
import { RISK_PARAMS } from "../../config/riskParams";
import { createLogger } from "../../utils/loggerUtils";
import { getFundingRateFromCache, setFundingRateCache } from "../../services/cacheTools";
import { getQuantoMultiplier } from "../../utils/contractUtils";
import { aggregateTakerVolume15m, takerVolumePeriodSchema } from "../../utils/rubikTakerVolume";
import { queryRubikRatio, rubikRatioPeriodSchema } from "../../utils/rubikRatioPeriod";

/**
 * 确保数值是有效的有限数字，否则返回默认值
 */
function ensureFinite(value: number, defaultValue: number = 0): number {
  if (!Number.isFinite(value)) {
    return defaultValue;
  }
  return value;
}

// 中文注释：统一规范化符号（去除USDT后缀、横线/下划线、PERP等），返回基础币种，如 "ETHUSDT" → "ETH"
function normalizeSymbol(input: string): string {
  let s = String(input || "").trim().toUpperCase();
  // 去除常见后缀
  s = s.replace(/[_-]?USDT$/i, "");
  s = s.replace(/USDT$/i, "");
  s = s.replace(/[-_]?PERP$/i, "");
  // 仅保留字母数字
  s = s.replace(/[^A-Z0-9]/g, "");
  return s;
}

/**
 * 确保数值在指定范围内
 */
function ensureRange(value: number, min: number, max: number, defaultValue?: number): number {
  if (!Number.isFinite(value)) {
    return defaultValue !== undefined ? defaultValue : (min + max) / 2;
  }
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

// 计算 EMA
function calculateEMA(prices: number[], period: number) {
  if (!prices || prices.length === 0) return 0;
  const k = 2 / (period + 1);
  let ema = prices[0];
  for (let i = 1; i < prices.length; i++) {
    ema = prices[i] * k + ema * (1 - k);
  }
  return Number.isFinite(ema) ? ema : 0;
}

// 计算 RSI
function calculateRSI(prices: number[], period: number) {
  if (!prices || prices.length < period + 1) return 50; // 数据不足，返回中性值
  
  let gains = 0;
  let losses = 0;

  for (let i = prices.length - period; i < prices.length; i++) {
    if (i === 0) continue; // 跳过第一个元素，避免访问 prices[-1]
    const change = prices[i] - prices[i - 1];
    if (change > 0) gains += change;
    else losses -= change;
  }

  const avgGain = gains / period;
  const avgLoss = losses / period;
  
  if (avgLoss === 0) return avgGain > 0 ? 100 : 50;
  
  const rs = avgGain / avgLoss;
  const rsi = 100 - 100 / (1 + rs);
  
  // 确保RSI在0-100范围内
  return ensureRange(rsi, 0, 100, 50);
}

// 计算 MACD
function calculateMACD(prices: number[]) {
  if (!prices || prices.length < 26) return 0; // 数据不足
  const ema12 = calculateEMA(prices, 12);
  const ema26 = calculateEMA(prices, 26);
  const macd = ema12 - ema26;
  return Number.isFinite(macd) ? macd : 0;
}

// 计算 ATR
function calculateATR(candles: any[], period: number) {
  if (!candles || candles.length < 2) return 0;
  
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    let high: number, low: number, prevClose: number;
    
    // 处理对象格式（FuturesCandlestick）
    if (candles[i] && typeof candles[i] === 'object' && 'h' in candles[i]) {
      high = Number.parseFloat(candles[i].h);
      low = Number.parseFloat(candles[i].l);
      prevClose = Number.parseFloat(candles[i - 1].c);
    }
    // 处理数组格式（兼容旧代码）
    else if (Array.isArray(candles[i])) {
      high = Number.parseFloat(candles[i][3]);
      low = Number.parseFloat(candles[i][4]);
      prevClose = Number.parseFloat(candles[i - 1][2]);
    } else {
      continue;
    }
    
    if (Number.isFinite(high) && Number.isFinite(low) && Number.isFinite(prevClose)) {
      const tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
      trs.push(tr);
    }
  }
  
  if (trs.length === 0) return 0;
  return trs.slice(-period).reduce((a, b) => a + b, 0) / Math.min(period, trs.length);
}

// 计算 SMA（简单移动平均）
function calculateSMA(values: number[], period: number) {
  if (!values || values.length < period) return 0;
  const recent = values.slice(-period);
  const sum = recent.reduce((a, b) => a + b, 0);
  return sum / period;
}

// 计算标准差
function calculateStdDev(values: number[], period: number) {
  if (!values || values.length < period) return 0;
  const recent = values.slice(-period);
  const mean = calculateSMA(values, period);
  const variance = recent.reduce((s, v) => s + Math.pow(v - mean, 2), 0) / period;
  return Math.sqrt(variance);
}

// 计算布林带宽度（归一化）
function calculateBollingerBandwidth(closes: number[], period: number = 20, k: number = 2) {
  if (!closes || closes.length < period) return 0;
  const mid = calculateSMA(closes, period);
  const sd = calculateStdDev(closes, period);
  const upper = mid + k * sd;
  const lower = mid - k * sd;
  const width = upper - lower;
  const normalized = mid > 0 ? width / mid : 0;
  return ensureFinite(normalized, 0);
}

// 计算 Choppiness Index（盘整指数）
function calculateChoppinessIndex(candles: any[], period: number = 14) {
  if (!candles || candles.length < period + 1) return 50;
  // 生成 TR 数组
  const trs: number[] = [];
  const highs: number[] = [];
  const lows: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    let high: number, low: number, prevClose: number;
    if (candles[i] && typeof candles[i] === 'object' && 'h' in candles[i]) {
      high = Number.parseFloat(candles[i].h);
      low = Number.parseFloat(candles[i].l);
      prevClose = Number.parseFloat(candles[i - 1].c);
    } else if (Array.isArray(candles[i])) {
      high = Number.parseFloat(candles[i][3]);
      low = Number.parseFloat(candles[i][4]);
      prevClose = Number.parseFloat(candles[i - 1][2]);
    } else {
      continue;
    }
    if (Number.isFinite(high) && Number.isFinite(low) && Number.isFinite(prevClose)) {
      const tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
      trs.push(tr);
      highs.push(high);
      lows.push(low);
    }
  }
  if (trs.length < period) return 50;
  const trSum = trs.slice(-period).reduce((a, b) => a + b, 0);
  const highN = Math.max(...highs.slice(-period));
  const lowN = Math.min(...lows.slice(-period));
  const denom = highN - lowN;
  if (denom <= 0) return 50;
  const ci = 100 * Math.log10(trSum / denom) / Math.log10(period);
  return ensureRange(ci, 0, 100, 50);
}

// 计算 ADX（简化版Wilder）
function calculateADX(candles: any[], period: number = 14) {
  if (!candles || candles.length < period + 2) return 20;
  const dmPlusArr: number[] = [];
  const dmMinusArr: number[] = [];
  const trArr: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    let h: number, l: number, ph: number, pl: number, pc: number;
    if (candles[i] && typeof candles[i] === 'object' && 'h' in candles[i]) {
      h = Number.parseFloat(candles[i].h);
      l = Number.parseFloat(candles[i].l);
      ph = Number.parseFloat(candles[i - 1].h);
      pl = Number.parseFloat(candles[i - 1].l);
      pc = Number.parseFloat(candles[i - 1].c);
    } else if (Array.isArray(candles[i])) {
      h = Number.parseFloat(candles[i][3]);
      l = Number.parseFloat(candles[i][4]);
      ph = Number.parseFloat(candles[i - 1][3]);
      pl = Number.parseFloat(candles[i - 1][4]);
      pc = Number.parseFloat(candles[i - 1][2]);
    } else {
      continue;
    }
    const upMove = h - ph;
    const downMove = pl - l;
    const dmPlus = (upMove > downMove && upMove > 0) ? upMove : 0;
    const dmMinus = (downMove > upMove && downMove > 0) ? downMove : 0;
    const tr = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    dmPlusArr.push(dmPlus);
    dmMinusArr.push(dmMinus);
    trArr.push(tr);
  }
  if (dmPlusArr.length < period || dmMinusArr.length < period || trArr.length < period) return 20;
  // Legacy execution DX uses rolling sums. Wilder smoothing is evaluated separately.
  const smooth = (arr: number[]) => arr.slice(-period).reduce((a, b) => a + b, 0);
  const dmPlusSmooth = smooth(dmPlusArr);
  const dmMinusSmooth = smooth(dmMinusArr);
  const trSmooth = smooth(trArr);
  if (trSmooth <= 0) return 20;
  const diPlus = 100 * (dmPlusSmooth / trSmooth);
  const diMinus = 100 * (dmMinusSmooth / trSmooth);
  const dx = Math.abs(diPlus - diMinus) / (diPlus + diMinus) * 100;
  return ensureRange(dx, 0, 100, 20);
}

/**
 * 计算技术指标
 * 
 * K线数据格式：FuturesCandlestick 对象
 * {
 *   t: number,    // 时间戳
 *   v: number,    // 成交量
 *   c: string,    // 收盘价
 *   h: string,    // 最高价
 *   l: string,    // 最低价
 *   o: string,    // 开盘价
 *   sum: string   // 总成交额
 * }
 */
export interface EffectiveCandleVolumeMetrics {
  rawVolume: number;
  effectiveVolume: number;
  avgVolume: number;
  volumeRatio: number;
  barProgress: number;
  isUnclosed: boolean;
}

/**
 * 计算 K 线等效成交量与量比：
 * 当最后一根 K 线尚未收盘时，以「前一根完整收盘棒 × (1 - 当前棒进度) + 当前棒实时成交量」
 * 构造平滑的 1-bar 滚动等效成交量，并与已完成历史棒均量比值，避免换棒初期误杀正常趋势量能。
 */
export function computeEffectiveCandleVolume(
  candles: any[],
  volumes: number[],
  options?: { durationMs?: number; nowMs?: number },
): EffectiveCandleVolumeMetrics {
  const rawVolume = ensureFinite(volumes.at(-1) || 0);
  const durationMs = options?.durationMs;
  if (
    typeof durationMs === "number" &&
    Number.isFinite(durationMs) &&
    durationMs > 0 &&
    candles.length >= 2 &&
    volumes.length >= 2
  ) {
    const lastCandle = candles.at(-1);
    const openMs = candleOpenTimeMs(lastCandle);
    const nowMs = options?.nowMs ?? Date.now();
    const explicitUnclosed = Boolean(
      lastCandle &&
      typeof lastCandle === "object" &&
      ([false, 0, "0"].includes((lastCandle as Record<string, unknown>).confirm as any) ||
        (lastCandle as Record<string, unknown>).x === false),
    );
    const timeUnclosed = openMs !== undefined && openMs + durationMs > nowMs;
    if (explicitUnclosed || timeUnclosed) {
      const closedVolumes = volumes.slice(0, -1);
      const avgVolume = ensureFinite(
        closedVolumes.length > 0
          ? closedVolumes.reduce((a, b) => a + b, 0) / closedVolumes.length
          : 0,
      );
      const prevClosedVolume = ensureFinite(closedVolumes.at(-1) || 0);
      const barProgress =
        openMs !== undefined
          ? ensureRange((nowMs - openMs) / durationMs, 0, 1, 0)
          : 0;
      const effectiveVolume = ensureFinite(
        prevClosedVolume * (1 - barProgress) + rawVolume,
      );
      const volumeRatio = ensureFinite(
        avgVolume > 0 ? effectiveVolume / avgVolume : 0,
        0,
      );
      return {
        rawVolume,
        effectiveVolume,
        avgVolume,
        volumeRatio,
        barProgress,
        isUnclosed: true,
      };
    }
  }
  const avgVolume = ensureFinite(
    volumes.length > 0 ? volumes.reduce((a, b) => a + b, 0) / volumes.length : 0,
  );
  const volumeRatio = ensureFinite(
    avgVolume > 0 ? rawVolume / avgVolume : 1,
    1,
  );
  return {
    rawVolume,
    effectiveVolume: rawVolume,
    avgVolume,
    volumeRatio,
    barProgress: 1,
    isUnclosed: false,
  };
}

export function calculateIndicators(
  candles: any[],
  options?: { durationMs?: number; nowMs?: number },
) {
  if (!candles || candles.length === 0) {
    return {
      currentPrice: 0,
      ema20: 0,
      ema50: 0,
      macd: 0,
      rsi7: 50,
      rsi14: 50,
      volume: 0,
      avgVolume: 0,
      atr3: 0,
      atr14: 0,
    };
  }

  // 处理对象格式的K线数据（Gate.io API返回的是对象，不是数组）
  const closes = candles
    .map((c) => {
      // 如果是对象格式（FuturesCandlestick）
      if (c && typeof c === 'object' && 'c' in c) {
        return Number.parseFloat(c.c);
      }
      // 如果是数组格式（兼容旧代码）
      if (Array.isArray(c)) {
        return Number.parseFloat(c[2]);
      }
      return NaN;
    })
    .filter(n => Number.isFinite(n));

  const volumes = candles
    .map((c) => {
      // 如果是对象格式（FuturesCandlestick）
      if (c && typeof c === 'object' && 'v' in c) {
        const vol = Number.parseFloat(c.v);
        // 验证成交量：必须是有限数字且非负
        return Number.isFinite(vol) && vol >= 0 ? vol : 0;
      }
      // 如果是数组格式（兼容旧代码）
      if (Array.isArray(c)) {
        const vol = Number.parseFloat(c[1]);
        return Number.isFinite(vol) && vol >= 0 ? vol : 0;
      }
      return 0;
    })
    .filter(n => n >= 0); // 过滤掉负数成交量

  if (closes.length === 0 || volumes.length === 0) {
    return {
      currentPrice: 0,
      ema20: 0,
      ema50: 0,
      macd: 0,
      rsi7: 50,
      rsi14: 50,
      volume: 0,
      avgVolume: 0,
      atr3: 0,
      atr14: 0,
    };
  }

  const vol = computeEffectiveCandleVolume(candles, volumes, options);

  return {
    currentPrice: ensureFinite(closes.at(-1) || 0),
    ema20: ensureFinite(calculateEMA(closes, 20)),
    ema50: ensureFinite(calculateEMA(closes, 50)),
    macd: ensureFinite(calculateMACD(closes)),
    rsi7: ensureRange(calculateRSI(closes, 7), 0, 100, 50),
    rsi14: ensureRange(calculateRSI(closes, 14), 0, 100, 50),
    volume: vol.rawVolume,
    rawVolume: vol.rawVolume,
    effectiveVolume: vol.effectiveVolume,
    avgVolume: vol.avgVolume,
    atr3: ensureFinite(calculateATR(candles, 3)),
    atr14: ensureFinite(calculateATR(candles, 14)),
    volumeRatio: vol.volumeRatio,
    volumeBarProgress: vol.barProgress,
    volumeBarUnclosed: vol.isUnclosed,
    bbWidthNorm: ensureFinite(calculateBollingerBandwidth(closes, 20, 2)),
    choppiness14: ensureFinite(calculateChoppinessIndex(candles, 14)),
    adx14: ensureFinite(calculateADX(candles, 14)),
    atrPct14: ensureFinite((calculateATR(candles, 14)) / (ensureFinite(closes.at(-1) || 1)))
  };
}

/**
 * 获取市场价格工具
 */
export function mergeTickerSnapshot(input: {
  symbol: string;
  contract: string;
  cached?: { price: number; bid?: number; ask?: number };
  remote?: Record<string, unknown>;
}) {
  const remote = input.remote || {};
  const cachedPrice = Number(input.cached?.price);
  const remoteBid = Number.parseFloat(String(remote.bid || remote.bestBid || ""));
  const remoteAsk = Number.parseFloat(String(remote.ask || remote.bestAsk || ""));
  return {
    symbol: input.symbol,
    contract: input.contract,
    lastPrice:
      Number.isFinite(cachedPrice) && cachedPrice > 0
        ? cachedPrice
        : Number.parseFloat(String(remote.last || remote.price || "0")),
    markPrice: Number.parseFloat(String(remote.markPrice || "0")),
    indexPrice: Number.parseFloat(String(remote.indexPrice || "0")),
    highPrice24h: Number.parseFloat(String(remote.high24h || "0")),
    lowPrice24h: Number.parseFloat(String(remote.low24h || "0")),
    volume24h: Number.parseFloat(String(remote.volume24h || "0")),
    change24h: Number.parseFloat(String(remote.changePercentage || "0")),
    bid:
      input.cached?.bid !== undefined
        ? input.cached.bid
        : Number.isFinite(remoteBid)
          ? remoteBid
          : undefined,
    ask:
      input.cached?.ask !== undefined
        ? input.cached.ask
        : Number.isFinite(remoteAsk)
          ? remoteAsk
          : undefined,
  };
}

export const getMarketPriceTool = createTool({
  name: "getMarketPrice",
  description: "获取指定币种的实时市场价格",
  parameters: z.object({
    symbol: z.string()
      .transform((s) => normalizeSymbol(s))
      .refine((sym) => /^[A-Z0-9]{2,20}$/.test(sym), { message: 'symbol格式不合法' })
      .describe("币种代码"),
  }),
  execute: async ({ symbol }) => {
    const client = createExchangeClient();
    const contract = `${symbol}_USDT`;
    // 中文注释：优先使用共享缓存获取价格，缺失字段回退交易所API
    try {
      const t = await sharedMarketDataCache.getTicker(contract);
      if (Number.isFinite(t.price) && t.price > 0) {
        return mergeTickerSnapshot({ symbol, contract, cached: t });
      }
    } catch {}
    const ticker = await client.getFuturesTicker(contract);
    return mergeTickerSnapshot({ symbol, contract, remote: ticker });
  },
});

/**
 * 获取技术指标工具
 */
export const getTechnicalIndicatorsTool = createTool({
  name: "getTechnicalIndicators",
  description: "获取指定币种的技术指标（EMA、MACD、RSI等）",
  parameters: z.object({
    symbol: z.string()
      .transform((s) => normalizeSymbol(s))
      .refine((sym) => /^[A-Z0-9]{2,20}$/.test(sym), { message: 'symbol格式不合法' })
      .describe("币种代码"),
    interval: z.enum(["1m", "3m", "5m", "15m", "30m", "1h", "4h"]).default("5m").describe("K线周期"),
    limit: z.number().default(100).describe("K线数量"),
  }),
  execute: async ({ symbol, interval, limit }) => {
    const contract = `${symbol}_USDT`;
    // 中文注释：改用共享缓存获取K线，避免工具层重复请求
    const candles = await sharedMarketDataCache.getCandles(contract, interval, limit);
    const indicators = calculateIndicators(candles, {
      durationMs: candleDurationMs(interval),
      nowMs: Date.now(),
    });
    
    return {
      symbol,
      interval,
      ...indicators,
      timestamp: new Date().toISOString(),
    };
  },
});

/**
 * 获取多周期K线聚合工具（供AI一次性获取多窗口数据）
 */
export const getOHLCVBundleTool = createTool({
  name: "getOHLCVBundle",
  description: "获取多周期K线窗口用于统一特征计算",
  parameters: z.object({
    symbol: z.string()
      .transform((s) => normalizeSymbol(s))
      .refine((sym) => /^[A-Z0-9]{2,20}$/.test(sym), { message: 'symbol格式不合法' })
      .describe("币种代码"),
    intervals: z.array(z.enum(["1m","3m","5m","15m","30m","1h","4h"]))
      .default(["5m","15m","1h"]).describe("需要的周期集合"),
    // 中文注释：默认值曾导致返回数据体积过大，增加安全上限参数与压缩选项以避免AI调用失败
    limit: z.number().default(200).describe("每个周期的K线数量（将按总上限自动收缩）"),
    maxTotal: z.number().default(600).describe("多周期合计的K线总上限，用于控制返回体积"),
    compact: z.boolean().default(true).describe("是否压缩为纯数值数组 [t,o,h,l,c,v] 以降低体积"),
    // 中文注释：输出模式，默认仅返回收盘价与成交量，进一步缩小体积
    mode: z.enum(["closeVolume", "full"]).default("closeVolume").describe("压缩输出模式：closeVolume 仅返回 [t,c,v]；full 返回 [t,o,h,l,c,v]"),
  }),
  execute: async ({ symbol, intervals, limit, maxTotal, compact, mode }) => {
    // 中文注释：为避免一次性返回过多数据导致Token溢出，这里对区间数量与每周期limit做动态收缩
    const contract = `${symbol}_USDT`;

    // 最多允许4个周期，超出则截断（按调用方提供的顺序）
    const safeIntervals = Array.isArray(intervals) ? intervals.slice(0, 4) : ["5m","15m","1h"];
    // 合计上限安全范围（50~2000），默认600
    const totalCap = Number.isFinite(maxTotal) ? Math.min(Math.max(maxTotal, 50), 2000) : 600;
    // 计算每个周期的安全limit：不超过调用方传入的limit，同时不超过总上限的平均值
    const perLimit = Math.max(
      10, // 每周期至少10根，保证基本指标计算
      Math.min(limit ?? 200, Math.floor(totalCap / Math.max(safeIntervals.length, 1)))
    );

    const data: Record<string, any[]> = {};
    for (const itv of safeIntervals) {
      const candles = await sharedMarketDataCache.getCandles(contract, itv, perLimit);
      if (compact) {
        // 中文注释：将对象/数组格式统一压缩为数值数组 [t,o,h,l,c,v]，显著减少JSON体积
        data[itv] = (candles || []).map((c: any) => {
          // 中文注释：解析对象格式（交易所返回）
          if (c && typeof c === "object" && "t" in c) {
            const t = Number.parseFloat(String(c.t));
            const o = Number.parseFloat(String(c.o ?? 0));
            const h = Number.parseFloat(String(c.h ?? 0));
            const l = Number.parseFloat(String(c.l ?? 0));
            const close = Number.parseFloat(String(c.c ?? 0));
            const v = Number.parseFloat(String(c.v ?? 0));
            // 根据模式输出
            return mode === "closeVolume"
              ? [t, close, v] // 极简模式：时间戳、收盘价、成交量
              : [t, o, h, l, close, v];
          }
          // 中文注释：解析旧数组格式 [t, v, c, h, l, o]
          if (Array.isArray(c)) {
            const t = Number.parseFloat(String(c[0] ?? 0));
            const v = Number.parseFloat(String(c[1] ?? 0));
            const close = Number.parseFloat(String(c[2] ?? 0));
            const high = Number.parseFloat(String(c[3] ?? 0));
            const low = Number.parseFloat(String(c[4] ?? 0));
            const open = Number.parseFloat(String(c[5] ?? 0));
            return mode === "closeVolume"
              ? [t, close, v]
              : [t, open, high, low, close, v];
          }
          // 异常数据行，占位
          return mode === "closeVolume" ? [0, 0, 0] : [0, 0, 0, 0, 0, 0];
        });
      } else {
        // 保留原始格式（对象或数组），但已通过 perLimit 收缩数量
        data[itv] = candles || [];
      }
    }

    return {
      symbol,
      data,
      meta: {
        intervalsUsed: safeIntervals,
        perIntervalLimitUsed: perLimit,
        maxTotalUsed: totalCap,
        compact: !!compact,
        mode,
      },
      timestamp: new Date().toISOString(),
    };
  },
});

/**
 * 获取微结构数据（订单簿不平衡度、spread 等）
 */
export const getMicrostructureTool = createTool({
  name: "getMicrostructure",
  description: "计算订单簿不平衡度/挂单密度与价差",
  parameters: z.object({
    symbol: z.string()
      .transform((s) => normalizeSymbol(s))
      .refine((sym) => /^[A-Z0-9]{2,20}$/.test(sym), { message: 'symbol格式不合法' })
      .describe("币种代码"),
    depth: z.number().default(20).describe("订单簿前N档")
  }),
  execute: async ({ symbol, depth }) => {
    const client = createExchangeClient();
    const contract = `${symbol}_USDT`;
    const orderBook = await client.getOrderBook(contract, depth);
    const bids: { price: number; size: number }[] = orderBook.bids?.slice(0, depth).map((b: any) => ({ price: +b.p, size: +b.s })) || [];
    const asks: { price: number; size: number }[] = orderBook.asks?.slice(0, depth).map((a: any) => ({ price: +a.p, size: +a.s })) || [];
    const bidSize = bids.reduce((sum: number, b: { price: number; size: number }) => sum + (Number.isFinite(b.size) ? b.size : 0), 0);
    const askSize = asks.reduce((sum: number, a: { price: number; size: number }) => sum + (Number.isFinite(a.size) ? a.size : 0), 0);
    let quantoMultiplier = 1;
    try {
      quantoMultiplier = await getQuantoMultiplier(contract);
    } catch {}
    const bidNotional = bids.reduce((sum: number, b: { price: number; size: number }) => sum + (Number.isFinite(b.price) && Number.isFinite(b.size) ? b.price * b.size * quantoMultiplier : 0), 0);
    const askNotional = asks.reduce((sum: number, a: { price: number; size: number }) => sum + (Number.isFinite(a.price) && Number.isFinite(a.size) ? a.price * a.size * quantoMultiplier : 0), 0);
    const depthNotional = bidNotional + askNotional;
    const imbalance = depthNotional > 0 ? bidNotional / depthNotional : (bidSize + askSize) > 0 ? bidSize / (bidSize + askSize) : 0.5;
    const spread = (asks[0]?.price || 0) - (bids[0]?.price || 0);
    // 中文日志：输出微结构关键指标，便于调试与复盘
    logger.info(`[Microstructure] ${symbol} depth=${depth} imbalance=${ensureRange(imbalance,0,1,0.5).toFixed(3)} spread=${ensureFinite(spread,0).toFixed(2)} bidNotional=${ensureFinite(bidNotional,0).toFixed(2)} askNotional=${ensureFinite(askNotional,0).toFixed(2)}`);
    return {
      symbol,
      bids,
      asks,
      bidSize: ensureFinite(bidSize, 0),
      askSize: ensureFinite(askSize, 0),
      bidNotional: ensureFinite(bidNotional, 0),
      askNotional: ensureFinite(askNotional, 0),
      depthNotional: ensureFinite(depthNotional, 0),
      quantoMultiplier: ensureFinite(quantoMultiplier, 1),
      imbalance: ensureRange(imbalance, 0, 1, 0.5),
      spread: ensureFinite(spread, 0),
      timestamp: new Date().toISOString(),
    };
  },
});

/**
 * 市场状态识别（Regime）工具：趋势/横盘/高波动
 */
function regimeReading(adx: number, bb: number, ci: number, atrPct: number) {
    // 阈值（可在风险配置中外部化）
    const TREND_ADX = 22;
    const CHOP_ADX = 18;
    const BB_COMPRESS = 0.02; // ~2% 布林宽度归一化视为压缩
    const CI_CHOP = 61;
    const VOL_HIGH = 0.012; // ATR% 高波动阈值
    let regime: "trend" | "chop" | "volatile" = "chop";
    if (atrPct >= VOL_HIGH) regime = "volatile";
    if (adx >= TREND_ADX && bb > BB_COMPRESS && ci <= 55) regime = "trend";
    if (adx <= CHOP_ADX || bb <= BB_COMPRESS || ci >= CI_CHOP) regime = "chop";
    // 评分：趋势↑、压缩↓、盘整↓、高波动中性
    let score = 50;
    score += Math.min(30, (adx - TREND_ADX));
    score += Math.min(20, (bb - BB_COMPRESS) * 100);
    score -= Math.max(0, ci - 55);
    score = ensureRange(score, 0, 100, 50);
    return {regime, score};
}

// Hold the 15m sample, BB width, CI and ATR constant, including the live bar if present.
// Missing or misaligned history is never treated as a zero ADX observation.
export function compareRegimeAdx(candles: any[], asOf: number, dx14: number, bb: number, ci: number,
  atrPct: number): GateDiagnostics["adx"] {
  try {
    const lastOpen = alignedPreviewOpen(candles, asOf, 900_000);
    if (candles.length < 29 || !lastOpen || ![dx14, bb, ci, atrPct].every(Number.isFinite)) return null;
    const bars = candles.map(row => {
      const h = Number(row?.h ?? row?.[3]), l = Number(row?.l ?? row?.[4]), c = Number(row?.c ?? row?.[2]);
      if (!(h >= c && c >= l && l > 0 && Number.isFinite(h))) throw Error("invalid_adx_sample");
      return {h,l,c};
    });
    const wilder14 = computeWilderAdx14(bars);
    if (!Number.isFinite(wilder14)) return null;
    return {basis:"latest", asOf, lastOpen, bars:bars.length, dx14, wilder14,
      live:regimeReading(dx14,bb,ci,atrPct), wilder:regimeReading(wilder14,bb,ci,atrPct)};
  } catch {
    return null;
  }
}

export async function getMarketRegime(symbol: string, source: "scanner" | "execution" = "execution", study?: GateDiagnostics) {
    const contract = `${symbol}_USDT`;
    const cache = source === "scanner" ? scannerMarketDataCache : sharedMarketDataCache;
    const now = Date.now();
    // Scanner strategy checks use the signal market and fully closed candles.
    const raw15m = await cache.getCandles(contract, "15m", 120);
    const candles15m = source === "scanner" ? closedRegimeCandles(raw15m, 900_000, now) : raw15m;
    const raw5m = await cache.getCandles(contract, "5m", 120);
    const candles5m = source === "scanner" ? closedRegimeCandles(raw5m, 300_000, now) : raw5m;
    const indicators15m = calculateIndicators(candles15m, { durationMs: 900_000, nowMs: now });
    const indicators5m = calculateIndicators(candles5m, { durationMs: 300_000, nowMs: now });
    const adx = ensureFinite(indicators15m.adx14 ?? 0, 20);
    const bb = ensureFinite(indicators15m.bbWidthNorm ?? 0, 0);
    const ci = ensureFinite(indicators15m.choppiness14 ?? 50, 50);
    const atrPct = ensureFinite(indicators15m.atrPct14 ?? 0, 0);
    const {regime,score} = regimeReading(adx, bb, ci, atrPct);
    if (study && source === "execution") {
      study.adx = compareRegimeAdx(candles15m, now, adx, bb, ci, atrPct);
    }
    // 中文日志：输出Regime识别的关键指标与判定结果
    logger.info(`[Regime] ${symbol} regime=${regime} score=${score.toFixed(1)} ADX=${adx.toFixed(2)} BB%=${(bb*100).toFixed(2)} CI=${ci.toFixed(2)} ATR%=${(atrPct*100).toFixed(2)}`);
    return {
      symbol,
      regime,
      score,
      adx14: ensureFinite(adx, 20),
      bbWidthNorm: ensureFinite(bb, 0),
      choppiness14: ensureFinite(ci, 50),
      atrPct14: ensureFinite(atrPct, 0),
      marketDataSource: source === "scanner" ? scannerMarketSource() : "execution",
      candleBasis: source === "scanner" ? "closed" : "latest",
      indicators15m,
      indicators5m,
      timestamp: new Date().toISOString(),
    };
}

export const getRegimeTool = createTool({
  name: "getRegime",
  description: "识别市场状态（趋势/横盘/高波动）并给出评分与解释",
  parameters: z.object({
    symbol: z.string()
      .transform((s) => normalizeSymbol(s))
      .refine((sym) => /^[A-Z0-9]{2,20}$/.test(sym), { message: 'symbol格式不合法' })
      .describe("币种代码")
  }),
  execute: async ({ symbol }) => {
    return getMarketRegime(symbol);
  }
});

/**
 * 衍生品数据合集（资金费率/未平仓量）
 */
export const getDerivativesTool = createTool({
  name: "getDerivatives",
  description: "获取资金费率与未平仓量（若不可用则返回占位）",
  parameters: z.object({
    symbol: z.string()
      .transform((s) => String(s || '').trim().toUpperCase())
      .refine((sym) => /^[A-Z0-9]{2,20}$/.test(sym), { message: 'symbol格式不合法' })
  }),
  execute: async ({ symbol }) => {
    const client = createExchangeClient();
    const contract = `${symbol}_USDT`;
    let fundingRate: number | null = null;
    try {
      // 优先命中统一缓存
      const cached = getFundingRateFromCache(symbol);
      if (cached !== null && Number.isFinite(cached)) {
        fundingRate = cached;
        logger.info(`[Derivatives] 命中资金费率缓存 ${symbol}: ${fundingRate}`);
      }
      // 回退：直连交易所并写入缓存
      if (!Number.isFinite(fundingRate)) {
        const fr = await client.getFundingRate(contract);
        const r = observedFundingRate(fr.r);
        fundingRate = Number.isFinite(r) ? r : null;
        if (fundingRate !== null) setFundingRateCache(symbol, fundingRate);
        logger.info(`[Derivatives] 直连获取资金费率 ${symbol}: ${fundingRate}`);
      }
    } catch {}
    // 目前统一接口缺少OI端点，返回占位
    return { symbol, fundingRate, openInterest: 0, timestamp: new Date().toISOString() };
  }
});

/**
 * 获取资金费率工具
 */
export const getFundingRateTool = createTool({
  name: "getFundingRate",
  description: "获取指定币种的资金费率",
  parameters: z.object({
    symbol: z.string()
      .transform((s) => normalizeSymbol(s))
      .refine((sym) => /^[A-Z0-9]{2,20}$/.test(sym), { message: 'symbol格式不合法' })
      .describe("币种代码"),
  }),
  execute: async ({ symbol }) => {
    const client = createExchangeClient();
    const contract = `${symbol}_USDT`;
    // Use the trading-environment cache with its original observation TTL.
    const cached = getFundingRateFromCache(symbol);
    if (cached !== null) {
      const r = cached;
      logger.info(`[FundingRateTool] 命中缓存 ${symbol}: ${r}`);
      return { symbol, fundingRate: r, fundingTime: null, timestamp: new Date().toISOString() };
    }
    // 回退：直连并写入缓存
    const fr = await client.getFundingRate(contract);
    const funding = observedFundingRate(fr?.r);
    if (!Number.isFinite(funding)) return {symbol, fundingRate:null, fundingTime:null, status:"unknown"};
    setFundingRateCache(symbol, funding);
    logger.info(`[FundingRateTool] 直连获取 ${symbol}: ${funding}`);
    return { symbol, fundingRate: funding, fundingTime: fr.t, timestamp: new Date().toISOString() };
  },
});

/**
 * 获取订单簿深度工具
 */
export const getOrderBookTool = createTool({
  name: "getOrderBook",
  description: "获取指定币种的订单簿深度数据",
  parameters: z.object({
    symbol: z.string()
      .transform((s) => normalizeSymbol(s))
      .refine((sym) => /^[A-Z0-9]{2,20}$/.test(sym), { message: 'symbol格式不合法' })
      .describe("币种代码"),
    limit: z.number().default(10).describe("深度档位数量"),
  }),
  execute: async ({ symbol, limit }) => {
    const client = createExchangeClient();
    const contract = `${symbol}_USDT`;
    
    const orderBook = await client.getOrderBook(contract, limit);
    
    const bids = orderBook.bids?.slice(0, limit).map((b: any) => ({
      price: Number.parseFloat(b.p),
      size: Number.parseFloat(b.s),
    })) || [];
    
    const asks = orderBook.asks?.slice(0, limit).map((a: any) => ({
      price: Number.parseFloat(a.p),
      size: Number.parseFloat(a.s),
    })) || [];
    
    return {
      symbol,
      bids,
      asks,
      spread: asks[0]?.price - bids[0]?.price || 0,
      timestamp: new Date().toISOString(),
    };
  },
});

/**
 * 获取合约持仓量工具
 */
export const getOpenInterestTool = createTool({
  name: "getOpenInterest",
  description: "获取指定币种的合约持仓量",
  parameters: z.object({
    symbol: z.string()
      .transform((s) => normalizeSymbol(s))
      .refine((sym) => /^[A-Z0-9]{2,20}$/.test(sym), { message: 'symbol格式不合法' })
      .describe("币种代码"),
  }),
  execute: async ({ symbol }) => {
    const client = createExchangeClient();
    const contract = `${symbol}_USDT`;
    try {
      const oiRes: any = await client.getOpenInterest(contract);
      const openInterest = Number.isFinite(oiRes?.openInterest) ? oiRes.openInterest : 0;
      const ts = oiRes?.timestamp ? new Date(oiRes.timestamp).toISOString() : new Date().toISOString();
      return { symbol, openInterest, timestamp: ts };
    } catch {
      return { symbol, openInterest: 0, timestamp: new Date().toISOString() };
    }
  },
});

/**
 * 获取 OKX Rubik 多空比（按账户）
 * 说明：仅当当前交易所为 OKX 时返回有效数据；其他交易所返回空集
 */
export const getLongShortAccountRatioTool = createTool({
  name: "getLongShortAccountRatio",
  description: "获取指定币种的账户多空比（OKX Rubik）；周期5m/1H/1D，15m请求回退为5m原始样本，其他交易所暂无数据",
  parameters: z.object({
    symbol: z.string()
      .transform((s) => normalizeSymbol(s))
      .refine((sym) => /^[A-Z0-9]{2,20}$/.test(sym), { message: 'symbol格式不合法' })
      .describe("币种代码"),
    period: rubikRatioPeriodSchema,
    begin: z.number().optional().describe("开始时间（毫秒时间戳，可选）"),
    end: z.number().optional().describe("结束时间（毫秒时间戳，可选）"),
    limit: z.number().optional().describe("返回条数上限（可选）"),
  }),
  execute: async ({ symbol, period, begin, end, limit }) => {
    const client = createExchangeClient();
    return queryRubikRatio(client.getLongShortAccountRatio.bind(client), { symbol, period, begin, end, limit });
  },
});

/**
 * 获取 OKX Rubik 多空比（按持仓/大户）
 * 说明：仅当当前交易所为 OKX 时返回有效数据；其他交易所返回空集
 */
export const getLongShortPositionRatioTool = createTool({
  name: "getLongShortPositionRatio",
  description: "获取指定币种的按持仓多空比（OKX Rubik）；周期5m/1H/1D，15m请求回退为5m原始样本，其他交易所暂无数据",
  parameters: z.object({
    symbol: z.string()
      .transform((s) => normalizeSymbol(s))
      .refine((sym) => /^[A-Z0-9]{2,20}$/.test(sym), { message: 'symbol格式不合法' })
      .describe("币种代码"),
    period: rubikRatioPeriodSchema,
    begin: z.number().optional().describe("开始时间（毫秒时间戳，可选）"),
    end: z.number().optional().describe("结束时间（毫秒时间戳，可选）"),
    limit: z.number().optional().describe("返回条数上限（可选）"),
  }),
  execute: async ({ symbol, period, begin, end, limit }) => {
    const client = createExchangeClient();
    return queryRubikRatio(client.getLongShortPositionRatio.bind(client), { symbol, period, begin, end, limit });
  },
});

/**
 * 获取 OKX Rubik 主动买卖量 (Taker Volume)
 * 说明：仅当当前交易所为 OKX 时返回有效数据；其他交易所返回空集
 */
export const getTakerVolumeTool = createTool({
  name: "getTakerVolume",
  description: "获取指定币种的主动买卖量（OKX Rubik）；支持 5m/15m/1H/1D，15m 由 5m 聚合，其他交易所暂无数据",
  parameters: z.object({
    symbol: z.string()
      .transform((s) => normalizeSymbol(s))
      .refine((sym) => /^[A-Z0-9]{2,20}$/.test(sym), { message: 'symbol格式不合法' })
      .describe("币种代码"),
    // 中文注释：OKX Rubik 接口仅支持 SPOT/CONTRACTS；此处将 FUTURES/SWAP/ANY 自动映射为 CONTRACTS
    instType: z.enum(["SPOT","CONTRACTS","FUTURES","SWAP","ANY"]).default("SWAP").describe("产品类型（OKX仅支持SPOT/CONTRACTS，FUTURES/SWAP/ANY将映射为CONTRACTS）"),
    period: takerVolumePeriodSchema,
    begin: z.number().optional().describe("开始时间（毫秒时间戳，可选）"),
    end: z.number().optional().describe("结束时间（毫秒时间戳，可选）"),
    limit: z.number().int().min(1).max(100).optional().describe("返回最新条数上限；受源数据窗口限制，可能少于此值"),
  }),
  execute: async ({ symbol, instType, period, begin, end, limit }) => {
    const client = createExchangeClient();
    const ccy = symbol;
    const sourcePeriod = period === "15m" ? "5m" : period;
    // 中文注释：统一映射到 OKX 接口支持的类型；非OKX客户端可忽略此差异
    const mappedInstType = (instType === "SPOT") ? "SPOT" : "CONTRACTS";
    let points: any[] = [];
    try {
      points = await client.getTakerVolume(ccy, mappedInstType, sourcePeriod, begin, end);
    } catch (err: any) {
      const msg = String(err?.message || "");
      if (msg.includes("instType") || msg.includes("51000")) {
        // 中文注释：若因 instType 参数报错，回退强制使用 CONTRACTS 再试一次（OKX错误码51000）
        try {
          points = await client.getTakerVolume(ccy, "CONTRACTS", sourcePeriod, begin, end);
        } catch (e2) {
          logger.warn(`Rubik TakerVolume 调用失败回退仍异常: ${symbol} ${mappedInstType} ${period} - ${String(e2)}`);
          points = [];
        }
      } else {
        logger.warn(`Rubik TakerVolume 调用失败: ${symbol} ${mappedInstType} ${period} - ${String(err)}`);
        points = [];
      }
    }
    if (period === "15m") points = aggregateTakerVolume15m(points);
    if (limit !== undefined) points = points.slice(-limit);
    // 中文注释：同时计算最近窗口的买卖占比（若有数据）
    const latest = Array.isArray(points) && points.length > 0 ? points[points.length - 1] : null;
    const latestBuySellRatio = latest ? latest.buySellRatio : 0;
    return {
      symbol,
      instType: mappedInstType,
      period,
      sourcePeriod,
      points,
      latestBuySellRatio,
      timestamp: new Date().toISOString(),
    };
  },
});

const logger = createLogger({ name: "market-data-tools", level: "info" });
