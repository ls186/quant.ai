import { evidenceScore, effectivePriceThreshold } from "../utils/signalEvidence";
/**
 * quant.ai - 量比异常检测过滤器
 * 检测成交量异常放大的情况
 */
import { IFilter, FilterConfig, FilterResult, MarketData, ParamSchema } from "../types";
import { getWindowMetrics } from "../utils/marketWindow";
import { makeMissingDataResult } from "../utils/filterResultUtils";
import { getCoreSignalProfile } from "../utils/symbolTier";

export class VolumeRatioFilter implements IFilter {
  config: FilterConfig = {
    id: "volume_ratio",
    name: "量比异常",
    description: "检测成交量异常放大",
    enabled: true,
    weight: 0.8,  // [2025-12-14 优化] 0.7 → 0.8，成交量确认很重要
    params: {
      ratioThreshold: 2.0,         // 量比阈值（优化：3 → 2.0，降低门槛提高敏感度）
      timeWindow: "5m",            // 时间窗口（1m/5m/15m/1h）
      priceChangeMin: 0.5,         // 最小价格变化%（可选）
    },
  };

  async filter(data: MarketData): Promise<FilterResult> {
    const { ratioThreshold, timeWindow, priceChangeMin } = this.config.params;
    const profile = getCoreSignalProfile(data.symbol);
    const effectiveRatioThreshold = Math.max(profile.minVolumeMultiplier, ratioThreshold * profile.volumeThresholdFactor);
    const effectivePriceChangeMin = priceChangeMin > 0
      ? effectivePriceThreshold(priceChangeMin * profile.priceThresholdFactor, profile.minPriceThresholdPct, data)
      : 0;
    const { currentVolume, avgVolume, priceChange } = getWindowMetrics(data, timeWindow);

    // 数据不完整
    if (
      currentVolume === undefined ||
      avgVolume === undefined ||
      !Number.isFinite(currentVolume) || !Number.isFinite(avgVolume) ||
      currentVolume < 0 || avgVolume <= 0 ||
      (effectivePriceChangeMin > 0 && (priceChange === undefined || !Number.isFinite(priceChange)))
    ) {
      return makeMissingDataResult(this, "成交量数据不完整", { currentVolume, avgVolume }, data.timestamp ?? Date.now());
    }

    // 计算量比
    const volumeRatio = currentVolume / avgVolume;

    // 检查量比是否超过阈值
    const volumeCondition = volumeRatio >= effectiveRatioThreshold;

    // 可选：检查价格是否也有变化
    let priceCondition = true;
    const priceChangeAbs = priceChange ? Math.abs(priceChange) : 0;

    if (effectivePriceChangeMin > 0 && priceChange !== undefined) {
      priceCondition = priceChangeAbs >= effectivePriceChangeMin;
    }

    const matched = volumeCondition && priceCondition;

    const score = matched ? evidenceScore([
      volumeRatio / effectiveRatioThreshold,
      ...(effectivePriceChangeMin > 0 ? [priceChangeAbs / effectivePriceChangeMin] : []),
    ]) : 0;

    return {
      matched,
      score: Math.min(score, 100),
      reason: matched
        ? `${timeWindow}量比${volumeRatio.toFixed(2)}倍${priceChangeMin > 0 ? `，价格变化${priceChangeAbs.toFixed(2)}%` : ''}`
        : `量比正常 (${volumeRatio.toFixed(2)}x < ${ratioThreshold}x${!priceCondition ? `，价格变化不足${priceChangeAbs.toFixed(2)}%` : ''})`,
      metadata: {
        direction: Number.isFinite(priceChange) && priceChange !== 0 ? (priceChange! > 0 ? 'long' : 'short') : undefined,
        volumeRatio,
        currentVolume,
        avgVolume,
        priceChange: priceChangeAbs,
        timeWindow,
        symbolTier: profile.tier,
        effectiveRatioThreshold,
        effectivePriceChangeMin,
        volumeCondition,
        priceCondition,
      },
      filterId: this.config.id,
      filterWeight: this.config.weight,
      occurredAt: data.timestamp ?? Date.now(),
    };
  }

  validateParams(params: Record<string, any>): boolean {
    return (
      typeof params.ratioThreshold === "number" &&
      params.ratioThreshold > 0 &&
      typeof params.timeWindow === "string" &&
      ["1m", "5m", "15m", "1h"].includes(params.timeWindow) &&
      typeof params.priceChangeMin === "number" &&
      params.priceChangeMin >= 0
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
        key: "ratioThreshold",
        label: "量比阈值",
        type: "number",
        default: 2.0,
        min: 1,
        max: 10,
        step: 0.5,
        description: "成交量相对于平均值的最小倍数",
      },
      {
        key: "timeWindow",
        label: "时间窗口",
        type: "select",
        default: "5m",
        options: [
          { label: "1分钟", value: "1m" },
          { label: "5分钟", value: "5m" },
          { label: "15分钟", value: "15m" },
          { label: "1小时", value: "1h" },
        ],
        description: "检测的时间窗口",
      },
      {
        key: "priceChangeMin",
        label: "最小价格变化 (%)",
        type: "number",
        default: 0.5,
        min: 0,
        max: 10,
        step: 0.1,
        description: "同时要求的最小价格变化（0表示不要求）",
      },
    ];
  }
}
