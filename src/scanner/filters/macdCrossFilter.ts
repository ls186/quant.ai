/**
 * quant.ai - MACD交叉过滤器
 * 检测MACD金叉/死叉信号
 */
import { IFilter, FilterConfig, FilterResult, MarketData, ParamSchema } from "../types";

export class MacdCrossFilter implements IFilter {
  // 存储每个symbol的上一次MACD数据，用于检测交叉
  private lastClosedEvent = new Map<string,number>();
  private previousMacd: Map<string, number> = new Map();

  config: FilterConfig = {
    id: "macd_cross",
    name: "MACD交叉检测",
    description: "检测MACD金叉/死叉信号",
    enabled: true,
    weight: 0.8,  // [2025-12-14 优化] 1.2 → 0.8，加密市场MACD假信号多，降低主导权重
    params: {
      minMacdAbs: 0.0005,        // MACD最小绝对值（过滤噪音）
      direction: "both",          // 方向（long/short/both）
      requireStrength: true,      // 是否要求强度确认
      minStrength: 0.001,         // 最小交叉强度
      requireVolume: true,        // 是否要求成交量确认（优化：false → true，提高信号质量）
      volumeMultiplier: 1.5,      // 成交量倍数要求
    },
  };

  async filter(data: MarketData): Promise<FilterResult> {
    const { minMacdAbs, direction, requireStrength, minStrength, requireVolume, volumeMultiplier } = this.config.params;
    const symbol = data.symbol;

    // 检查MACD数据是否存在
    if (data.macd === undefined || data.macd === null) {
      return {
        matched: false,
        score: 0,
        reason: "MACD数据缺失",
        metadata: { macd: data.macd },
        filterId: this.config.id,
        filterWeight: this.config.weight,
        occurredAt: data.timestamp ?? Date.now(),
      };
    }

    const currentMacd = data.macd;
    const boundary=data.indicatorShadow?.closedAt;
    const stream=JSON.stringify([symbol,data.priceSource,data.indicatorShadow?.timeframe]);
    if(data.previousMacd!==undefined && boundary!==undefined){
      // Each closed DIF pair is an event, not a fresh cross on every ticker update.
      if((this.lastClosedEvent.get(stream)??0)>=boundary){
        return {matched:false,score:0,reason:"MACD无显著变化",filterId:this.config.id,
          filterWeight:this.config.weight,occurredAt:data.timestamp,metadata:{closedAt:boundary,duplicate:true}};
      }
      this.lastClosedEvent.set(stream,boundary);
    }
    const previousMacd = data.previousMacd ?? this.previousMacd.get(symbol);

    // 更新历史数据
    if (data.previousMacd === undefined) this.previousMacd.set(symbol, currentMacd);

    // 第一次数据，无法判断交叉
    if (previousMacd === undefined) {
      return {
        matched: false,
        score: 0,
        reason: "等待历史数据",
        metadata: { currentMacd, previousMacd: null },
        filterId: this.config.id,
        filterWeight: this.config.weight,
        occurredAt: data.timestamp ?? Date.now(),
      };
    }

    // 计算交叉强度（MACD变化量）
    const crossStrength = Math.abs(currentMacd - previousMacd);

    // 成交量确认
    const volumeRatio = data.volume1h && data.volumeAvg1h ? data.volume1h / data.volumeAvg1h : NaN;
    const volumeConfirmed = requireVolume
      ? (Number.isFinite(volumeRatio) && volumeRatio >= volumeMultiplier)
      : true;

    let matched = false;
    let score = 0;
    let reason = "";
    let crossType: "golden_cross" | "death_cross" | null = null;
    let signalType: "long" | "short" | null = null;

    // 检测金叉（MACD从负转正或从下方穿越信号线）
    // 简化判断：MACD从负转正或从较小值变大
    if ((direction === "long" || direction === "both") && previousMacd < 0 && currentMacd > 0) {
      const strengthOk = requireStrength ? crossStrength >= minStrength : true;

      if (strengthOk && volumeConfirmed) {
        matched = true;
        crossType = "golden_cross";
        signalType = "long";

        // [2025-12-14 修复] 评分下调：基础50分 + 强度加分15分 + 成交量加分10分 = 最高75分
        // 中文注释：单个MACD信号不足以判断入场时机，需要配合其他过滤器确认
        const baseScore = 50;
        const strengthScore = Math.min((crossStrength / minMacdAbs) * 15, 15);
        const volumeScore = requireVolume && Number.isFinite(volumeRatio)
          ? Math.min((volumeRatio / volumeMultiplier) * 10, 10)
          : 0;

        score = baseScore + strengthScore + volumeScore;
        reason = `MACD金叉 (${previousMacd.toFixed(4)} → ${currentMacd.toFixed(4)})${requireVolume && Number.isFinite(volumeRatio) ? `，成交量${volumeRatio.toFixed(2)}x` : ''}`;
      } else {
        reason = !strengthOk
          ? `金叉强度不足 (${crossStrength.toFixed(4)} < ${minStrength})`
          : `金叉但成交量不足 (${volumeRatio?.toFixed(2) || 'N/A'}x < ${volumeMultiplier}x)`;
      }
    }
    // 检测死叉（MACD从正转负或从上方穿越信号线）
    else if ((direction === "short" || direction === "both") && previousMacd > 0 && currentMacd < 0) {
      const strengthOk = requireStrength ? crossStrength >= minStrength : true;

      if (strengthOk && volumeConfirmed) {
        matched = true;
        crossType = "death_cross";
        signalType = "short";

        // [2025-12-14 修复] 评分下调：基础50分 + 强度加分15分 + 成交量加分10分 = 最高75分
        // 中文注释：单个MACD信号不足以判断入场时机，需要配合其他过滤器确认
        const baseScore = 50;
        const strengthScore = Math.min((crossStrength / minMacdAbs) * 15, 15);
        const volumeScore = requireVolume && Number.isFinite(volumeRatio)
          ? Math.min((volumeRatio / volumeMultiplier) * 10, 10)
          : 0;

        score = baseScore + strengthScore + volumeScore;
        reason = `MACD死叉 (${previousMacd.toFixed(4)} → ${currentMacd.toFixed(4)})${requireVolume && Number.isFinite(volumeRatio) ? `，成交量${volumeRatio.toFixed(2)}x` : ''}`;
      } else {
        reason = !strengthOk
          ? `死叉强度不足 (${crossStrength.toFixed(4)} < ${minStrength})`
          : `死叉但成交量不足 (${volumeRatio?.toFixed(2) || 'N/A'}x < ${volumeMultiplier}x)`;
      }
    }
    // 检测动能变化（即使没有跨越零轴，也检测MACD快速变化）
    else if (crossStrength >= minMacdAbs * 3) {
      const isPositive = currentMacd > previousMacd;
      const canTradeLong = direction === "long" || direction === "both";
      const canTradeShort = direction === "short" || direction === "both";

      if ((isPositive && canTradeLong) || (!isPositive && canTradeShort)) {
        if (volumeConfirmed) {
          matched = true;
          signalType = isPositive ? "long" : "short";
          crossType = null; // 不是标准金叉/死叉

          // [2025-12-14 修复] 动能信号评分进一步下调：基础40分 + 强度15分 + 成交量10分 = 最高65分
          // 中文注释：动能变化信号比金叉/死叉更弱，需要更严格的多维确认
          const baseScore = 40;
          const strengthScore = Math.min((crossStrength / (minMacdAbs * 3)) * 15, 15);
          const volumeScore = requireVolume && Number.isFinite(volumeRatio)
            ? Math.min((volumeRatio / volumeMultiplier) * 10, 10)
            : 0;

          score = baseScore + strengthScore + volumeScore;
          reason = `MACD${isPositive ? '上升' : '下降'}动能 (${previousMacd.toFixed(4)} → ${currentMacd.toFixed(4)})`;
        } else {
          reason = `MACD动能变化但成交量不足`;
        }
      } else {
        reason = `MACD=${currentMacd.toFixed(4)}，方向不匹配`;
      }
    }
    else {
      // 未匹配
      reason = `MACD无显著变化 (${previousMacd.toFixed(4)} → ${currentMacd.toFixed(4)})`;
    }

    return {
      matched,
      score: Math.min(score, 100),
      reason,
      metadata: {
        currentMacd,
        previousMacd,
        crossStrength,
        crossType,
        signalType,
        volumeRatio,
        volumeConfirmed,
      },
      filterId: this.config.id,
      filterWeight: this.config.weight,
      occurredAt: data.timestamp ?? Date.now(),
    };
  }

  validateParams(params: Record<string, any>): boolean {
    return (
      typeof params.minMacdAbs === "number" &&
      params.minMacdAbs > 0 &&
      (params.direction === undefined ||
        (typeof params.direction === "string" && ["long", "short", "both"].includes(params.direction))) &&
      (params.requireStrength === undefined || typeof params.requireStrength === "boolean") &&
      (params.minStrength === undefined ||
        (typeof params.minStrength === "number" && params.minStrength > 0)) &&
      (params.requireVolume === undefined || typeof params.requireVolume === "boolean") &&
      (params.volumeMultiplier === undefined ||
        (typeof params.volumeMultiplier === "number" && params.volumeMultiplier >= 1))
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
        key: "minMacdAbs",
        label: "MACD最小绝对值",
        type: "number",
        default: 0.0005,
        min: 0.0001,
        max: 0.05,
        step: 0.0001,
        description: "MACD最小绝对值，过滤低波动噪音",
      },
      {
        key: "direction",
        label: "交易方向",
        type: "select",
        default: "both",
        options: [
          { label: "仅做多", value: "long" },
          { label: "仅做空", value: "short" },
          { label: "双向", value: "both" },
        ],
        description: "信号方向选择",
      },
      {
        key: "requireStrength",
        label: "强度确认",
        type: "boolean",
        default: true,
        description: "是否要求交叉强度达到最小值",
      },
      {
        key: "minStrength",
        label: "最小交叉强度",
        type: "number",
        default: 0.001,
        min: 0.0001,
        max: 0.05,
        step: 0.0001,
        description: "MACD变化量最小值",
      },
      {
        key: "requireVolume",
        label: "成交量确认",
        type: "boolean",
        default: true,
        description: "是否要求成交量放大作为确认",
      },
      {
        key: "volumeMultiplier",
        label: "成交量倍数",
        type: "number",
        default: 1.5,
        min: 1.0,
        max: 5.0,
        step: 0.1,
        description: "成交量相对于平均值的倍数要求",
      },
    ];
  }

  /**
   * 重置历史数据（用于重启或清理）
   */
  reset(): void {
    this.previousMacd.clear();
    this.lastClosedEvent.clear();
  }
}
