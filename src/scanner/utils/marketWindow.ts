/**
 * 市场窗口工具函数
 * 统一按时间窗口提取价格变化、当前成交量与平均成交量
 */
import { MarketData } from "../types";

export type TimeWindow = "1m" | "5m" | "15m" | "1h" | "24h";

export interface WindowMetrics {
  priceChange?: number;
  currentVolume?: number;
  avgVolume?: number;
}

/**
 * 根据时间窗口从 MarketData 选择对应的字段
 */
export function getWindowMetrics(data: MarketData, window: TimeWindow): WindowMetrics {
  switch (window) {
    case "1m":
      return {
        priceChange: data.priceChange1m,
        currentVolume: data.volume1m,
        // 均量必须使用相同窗口；缺失时交由过滤器拒绝。
        avgVolume: data.volumeAvg1m,
      };
    case "5m":
      return {
        priceChange: data.priceChange5m,
        currentVolume: data.volume5m,
        avgVolume: data.volumeAvg5m,
      };
    case "15m":
      return {
        priceChange: data.priceChange15m,
        currentVolume: data.volume15m,
        // 不以 1h 均量替代 15m 均量。
        avgVolume: data.volumeAvg15m,
      };
    case "1h":
    default:
      return {
        priceChange: data.priceChange1h,
        currentVolume: data.volume1h,
        avgVolume: data.volumeAvg1h,
      };
    case "24h":
      return {
        priceChange: data.priceChange24h,
        currentVolume: data.volume24h,
        avgVolume: data.volumeAvg24h,
      };
  }
}
