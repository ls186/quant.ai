import { evidenceScore, effectivePriceThreshold } from "../utils/signalEvidence";
/**
 * quant.ai - 高爆发检测过滤器
 * 检测价格突破近期高点/低点的情况
 */
import { IFilter, FilterConfig, FilterResult, MarketData, ParamSchema } from "../types";
import { scannerMarketDataCache } from "../../services/scannerMarketDataCache";
import { toContract } from "../../utils/contractUtils";
import { makeMissingDataResult } from "../utils/filterResultUtils";
import { getCoreSignalProfile } from "../utils/symbolTier";

type Candle = any;

export class BreakoutFilter implements IFilter {
  config: FilterConfig = {
    id: "breakout",
    name: "高爆发检测",
    description: "检测价格突破近期高点或低点",
    enabled: true,
    weight: 1.0,  // 优化：0.9 → 1.0，提升关键突破信号权重
    params: {
      lookbackPeriod: 20,          // 回看周期（蜡烛数）
      breakoutThreshold: 0.5,      // 突破阈值（%）
      volumeConfirmation: true,    // 是否需要成交量确认
      volumeMultiplier: 1.5,       // 成交量确认倍数
    },
  };

  async filter(data: MarketData): Promise<FilterResult> {
    const { lookbackPeriod, breakoutThreshold, volumeConfirmation, volumeMultiplier } = this.config.params;
    const profile = getCoreSignalProfile(data.symbol);
    const effectiveBreakoutThreshold = effectivePriceThreshold(breakoutThreshold * profile.priceThresholdFactor, profile.minPriceThresholdPct, data);
    const effectiveVolumeMultiplier = Math.max(profile.minVolumeMultiplier, volumeMultiplier * profile.volumeThresholdFactor);

    // 根据 lookbackPeriod 选择参考高低点
    // 支持 20 周期（优先使用聚合器填充的 high20/low20；缺失时用共享K线计算）
    let reference: string = "24h";
    let high = data.high24h;
    let low = data.low24h;
    if (lookbackPeriod === 20) {
      if (data.high20 || data.low20) {
        high = data.high20 ?? high;
        low = data.low20 ?? low;
        reference = "20周期";
      } else {
        try {
          const contract = toContract(data.symbol);
          const candles: Candle[] = await scannerMarketDataCache.getCandles(contract, "15m", 60);
          const closes = candles.slice(0, -1).map((c: Candle) => (
            c && typeof c === "object" && "c" in c ? Number.parseFloat(String(c.c)) : Array.isArray(c) ? Number.parseFloat(String(c[2])) : NaN
          )).filter(Number.isFinite).slice(-20);
          if (closes.length) {
            high = Math.max(...closes) || high;
            low = Math.min(...closes) || low;
          }
          reference = "20周期";
        } catch {}
      }
    }
    const currentPrice = data.price;

    if (!high || !low) {
      return makeMissingDataResult(this, "缺少高低点数据", { high, low, reference }, data.timestamp ?? Date.now());
    }

    // 计算突破阈值价格
    const highBreakoutPrice = high * (1 + effectiveBreakoutThreshold / 100);
    const lowBreakoutPrice = low * (1 - effectiveBreakoutThreshold / 100);

    // 检查是否突破
    const isHighBreakout = currentPrice >= highBreakoutPrice;
    const isLowBreakout = currentPrice <= lowBreakoutPrice;

    // 成交量确认
    let volumeConfirmed = true;
    let volumeRatio = 1;

    if (volumeConfirmation) {
      // Select a complete pair from one window; never mix 1h and 5m volumes.
      const pair = data.volume1h !== undefined && data.volumeAvg1h !== undefined
        ? [data.volume1h, data.volumeAvg1h] : [data.volume5m, data.volumeAvg5m];
      const [currentVolume, avgVolume] = pair;
      if (currentVolume !== undefined && avgVolume !== undefined &&
          Number.isFinite(currentVolume) && Number.isFinite(avgVolume) && currentVolume >= 0 && avgVolume > 0) {
        volumeRatio = currentVolume / avgVolume;
        volumeConfirmed = volumeRatio >= effectiveVolumeMultiplier;
      } else {
        volumeConfirmed = false;
      }
    }

    const matched = (isHighBreakout || isLowBreakout) && volumeConfirmed;

    const breakoutPercent = isHighBreakout ? (currentPrice / high - 1) * 100 : (1 - currentPrice / low) * 100;
    const score = matched ? evidenceScore([
      // Boundary roundoff must not turn an otherwise matched condition into zero evidence.
      Math.max(1, breakoutPercent / effectiveBreakoutThreshold),
      ...(volumeConfirmation ? [volumeRatio / effectiveVolumeMultiplier] : []),
    ]) : 0;

    const directionKey = isHighBreakout ? "long" : isLowBreakout ? "short" : "none";
    const directionDisplay = isHighBreakout ? "向上" : isLowBreakout ? "向下" : "无";

    return {
      matched,
      score: Math.min(score, 100),
      reason: matched
        ? `${directionDisplay}突破(${reference}) - 价格${currentPrice.toFixed(2)}，${isHighBreakout ? '高点' : '低点'}${(isHighBreakout ? high : low)?.toFixed(2)}${volumeConfirmation ? `，成交量${volumeRatio.toFixed(2)}x` : ''}`
        : `无突破(${reference}) (价格${currentPrice.toFixed(2)}, 区间${low?.toFixed(2)}-${high?.toFixed(2)})`,
      metadata: {
        isHighBreakout,
        isLowBreakout,
        high,
        low,
        currentPrice,
        volumeConfirmed,
        volumeRatio,
        symbolTier: profile.tier,
        effectiveBreakoutThreshold,
        effectiveVolumeMultiplier,
        direction: directionKey, // 标准化为 long/short
        directionDisplay,        // 保留中文用于展示
        timeframe: "15m",
        reference,
      },
      filterId: this.config.id,
      filterWeight: this.config.weight,
      occurredAt: data.timestamp ?? Date.now(),
    };
  }

  validateParams(params: Record<string, any>): boolean {
    return (
      typeof params.lookbackPeriod === "number" &&
      params.lookbackPeriod > 0 &&
      typeof params.breakoutThreshold === "number" &&
      params.breakoutThreshold >= 0 &&
      typeof params.volumeConfirmation === "boolean" &&
      typeof params.volumeMultiplier === "number" &&
      params.volumeMultiplier > 0
    );
  }

  updateConfig(newConfig: Partial<FilterConfig>): void {
    this.config = {
      ...this.config,
      ...newConfig,
      params: {
        ...this.config.params,
        ...newConfig.params,
      },
    };
  }

  getParamsSchema(): ParamSchema[] {
    return [
      {
        key: "lookbackPeriod",
        label: "回看周期",
        type: "number",
        default: 20,
        min: 5,
        max: 100,
        step: 5,
        description: "用于确定高低点的K线数量",
      },
      {
        key: "breakoutThreshold",
        label: "突破阈值 (%)",
        type: "number",
        default: 0.5,
        min: 0,
        max: 5,
        step: 0.1,
        description: "超过高/低点的最小百分比",
      },
      {
        key: "volumeConfirmation",
        label: "成交量确认",
        type: "boolean",
        default: true,
        description: "是否需要成交量放大确认",
      },
      {
        key: "volumeMultiplier",
        label: "成交量倍数",
        type: "number",
        default: 1.5,
        min: 1,
        max: 5,
        step: 0.5,
        description: "成交量确认所需的倍数",
      },
    ];
  }
}
