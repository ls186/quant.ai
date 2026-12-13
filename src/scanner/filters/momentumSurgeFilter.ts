import { evidenceScore, effectivePriceThreshold } from "../utils/signalEvidence";
/**
 * quant.ai - 大动能检测过滤器
 * 检测短期内价格和成交量同时大幅上涨的情况
 */
import { IFilter, FilterConfig, FilterResult, MarketData, ParamSchema } from "../types";
import { getWindowMetrics } from "../utils/marketWindow";
import { makeMissingDataResult } from "../utils/filterResultUtils";
import { getCoreSignalProfile } from "../utils/symbolTier";

export class MomentumSurgeFilter implements IFilter {
  config: FilterConfig = {
    id: "momentum_surge",
    name: "大动能检测",
    description: "检测价格和成交量同时大幅变化",
    enabled: true,
    weight: 1.0,  // [2025-12-14 优化] 0.9 → 1.0，动量突破是重要信号
    params: {
      priceChangeThreshold: 3,     // 价格变化阈值（%）
      volumeMultiplier: 2,          // 成交量倍数
      timeWindow: "15m",            // 时间窗口（优化：1h → 15m，捕获中短期动能）
      direction: "both",            // 方向（优化：up → both，支持做空信号）
      requireVolume: true,           // 是否必须满足成交量条件（与数据传输方式无关）
    },
  };

  async filter(data: MarketData): Promise<FilterResult> {
    const { priceChangeThreshold, volumeMultiplier, timeWindow, direction, requireVolume } = this.config.params;
    const profile = getCoreSignalProfile(data.symbol);
    const effectivePriceChangeThreshold = effectivePriceThreshold(priceChangeThreshold * profile.priceThresholdFactor, profile.minPriceThresholdPct, data);
    const effectiveVolumeMultiplier = Math.max(profile.minVolumeMultiplier, volumeMultiplier * profile.volumeThresholdFactor);
    const { priceChange, currentVolume, avgVolume } = getWindowMetrics(data, timeWindow);

    // 数据不完整，无法判断
    if (
      priceChange === undefined || !Number.isFinite(priceChange) ||
      (requireVolume && (currentVolume === undefined || avgVolume === undefined ||
        !Number.isFinite(currentVolume) || !Number.isFinite(avgVolume) || currentVolume < 0 || avgVolume <= 0))
    ) {
      return makeMissingDataResult(this, "窗口数据缺失", { priceChange, currentVolume, avgVolume, requireVolume }, data.timestamp ?? Date.now());
    }

    // 计算价格变化率
    const priceChangePercentAbs = Math.abs(priceChange);

    // 计算成交量比率
    const volumeRatio = currentVolume !== undefined && avgVolume ? currentVolume / avgVolume : NaN;

    // 计算实际方向（基于价格变化正负）
    const actualDirection = priceChange >= 0 ? "up" : "down";

    // 判断是否匹配
    // 根据方向判断价格条件
    let priceCondition = false;
    if (direction === "up") {
      priceCondition = priceChange >= effectivePriceChangeThreshold;
    } else if (direction === "down") {
      priceCondition = priceChange <= -effectivePriceChangeThreshold;
    } else {
      priceCondition = priceChangePercentAbs >= effectivePriceChangeThreshold;
    }
    const volumeCondition = requireVolume ? volumeRatio >= effectiveVolumeMultiplier : true;
    const matched = priceCondition && volumeCondition;

    const score = matched ? evidenceScore([
      priceChangePercentAbs / effectivePriceChangeThreshold,
      ...(requireVolume ? [volumeRatio / effectiveVolumeMultiplier] : []),
    ]) : 0;

    const dirText = actualDirection === "down" ? "下跌" : "上涨";

    return {
      matched,
      score: Math.min(score, 100),
      reason: matched
        ? `${timeWindow}价格${dirText}${priceChangePercentAbs.toFixed(2)}%${requireVolume && !Number.isNaN(volumeRatio) ? `，成交量${volumeRatio.toFixed(2)}倍` : ''}`
        : `不满足大动能条件 (价格${priceChangePercentAbs.toFixed(2)}%/${priceChangeThreshold}%, ${requireVolume ? `成交量${Number.isNaN(volumeRatio) ? '缺失' : `${volumeRatio.toFixed(2)}x/${volumeMultiplier}x`}` : '成交量非必需'}, 方向${dirText})`,
      metadata: {
        priceChange: priceChangePercentAbs,
        volumeRatio,
        timeWindow,
        symbolTier: profile.tier,
        effectivePriceChangeThreshold,
        effectiveVolumeMultiplier,
        priceCondition,
        volumeCondition,
        direction, // 配置的方向参数
        actualDirection, // 实际触发的方向
        requireVolume,
      },
      // 统一附加过滤器标识与发生时间
      filterId: this.config.id,
      filterWeight: this.config.weight,
      occurredAt: data.timestamp ?? Date.now(),
    };
  }

  validateParams(params: Record<string, any>): boolean {
    return (
      typeof params.priceChangeThreshold === "number" &&
      params.priceChangeThreshold > 0 &&
      typeof params.volumeMultiplier === "number" &&
      params.volumeMultiplier > 0 &&
      typeof params.timeWindow === "string" &&
      ["1m", "5m", "15m", "1h", "24h"].includes(params.timeWindow) &&
      (params.direction === undefined || (
        typeof params.direction === "string" &&
        ["up", "down", "both"].includes(params.direction)
      )) &&
      (params.requireVolume === undefined || typeof params.requireVolume === "boolean")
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
        key: "priceChangeThreshold",
        label: "价格变化阈值 (%)",
        type: "number",
        default: 3,
        min: 0.5,
        max: 20,
        step: 0.5,
        description: "触发所需的最小价格变化百分比",
      },
      {
        key: "volumeMultiplier",
        label: "成交量倍数",
        type: "number",
        default: 2,
        min: 1,
        max: 10,
        step: 0.5,
        description: "成交量相对于平均值的倍数",
      },
      {
        key: "timeWindow",
        label: "时间窗口",
        type: "select",
        default: "15m",
        options: [
          { label: "1分钟", value: "1m" },
          { label: "5分钟", value: "5m" },
          { label: "15分钟", value: "15m" },
          { label: "1小时", value: "1h" },
          { label: "24小时", value: "24h" },
        ],
        description: "检测的时间窗口",
      },
      {
        key: "direction",
        label: "价格方向",
        type: "select",
        default: "both",
        options: [
          { label: "上涨", value: "up" },
          { label: "下跌", value: "down" },
          { label: "双向", value: "both" },
        ],
        description: "判断价格变化方向",
      },
      {
        key: "requireVolume",
        label: "成交量必需",
        type: "boolean",
        default: true,
        description: "是否必须使用成交量条件（REST-only场景可关闭）",
      },
    ];
  }
}
