import { evidenceScore } from "../utils/signalEvidence";
/**
 * quant.ai - RSI极值过滤器
 * 检测RSI超买/超卖信号
 */
import { IFilter, FilterConfig, FilterResult, MarketData, ParamSchema } from "../types";

export class RsiExtremeFilter implements IFilter {
  config: FilterConfig = {
    id: "rsi_extreme",
    name: "RSI极值检测",
    description: "检测RSI超买/超卖信号",
    enabled: true,
    weight: 0.8,  // [2025-12-14 优化] 1.0 → 0.8，极值反转风险大，降低权重
    params: {
      rsiOversold: 30,           // 超卖阈值
      rsiBuyZone: 25,            // 强烈超卖阈值
      rsiOverbought: 70,         // 超买阈值
      rsiSellZone: 75,           // 强烈超买阈值
      direction: "both",         // 方向（long/short/both）
      requireConfirmation: false, // 是否需要价格确认
    },
  };

  async filter(data: MarketData): Promise<FilterResult> {
    const { rsiOversold, rsiBuyZone, rsiOverbought, rsiSellZone, direction, requireConfirmation } = this.config.params;

    // 检查RSI数据是否存在
    if (data.rsi === undefined || data.rsi === null || !Number.isFinite(data.rsi)) {
      return {
        matched: false,
        score: 0,
        reason: "RSI数据缺失",
        metadata: { rsi: data.rsi },
        filterId: this.config.id,
        filterWeight: this.config.weight,
        occurredAt: data.timestamp ?? Date.now(),
      };
    }

    const rsi = data.rsi;
    let matched = false;
    let score = 0;
    let reason = "";
    let signalType: "long" | "short" | null = null;
    let zone: string = "";

    // 价格确认（如果启用）
    const priceConfirmed = requireConfirmation
      ? (data.priceChange5m !== undefined && Math.abs(data.priceChange5m) > 0.5)
      : true;

    // 检测超卖信号（做多）
    if ((direction === "long" || direction === "both")) {
      // 强烈超卖（RSI < rsiBuyZone）
      if (rsi < rsiBuyZone && priceConfirmed) {
        matched = true;
        signalType = "long";
        zone = "extreme_oversold";
        reason = `RSI极度超卖 ${rsi.toFixed(2)} (阈值${rsiBuyZone})`;
      }
      // 超卖（RSI < rsiOversold）
      else if (rsi < rsiOversold && priceConfirmed) {
        matched = true;
        signalType = "long";
        zone = "oversold";
        reason = `RSI超卖 ${rsi.toFixed(2)} (阈值${rsiOversold})`;
      }
    }

    // 检测超买信号（做空）
    if ((direction === "short" || direction === "both") && !matched) {
      // 强烈超买（RSI > rsiSellZone）
      if (rsi > rsiSellZone && priceConfirmed) {
        matched = true;
        signalType = "short";
        zone = "extreme_overbought";
        reason = `RSI极度超买 ${rsi.toFixed(2)} (阈值${rsiSellZone})`;
      }
      // 超买（RSI > rsiOverbought）
      else if (rsi > rsiOverbought && priceConfirmed) {
        matched = true;
        signalType = "short";
        zone = "overbought";
        reason = `RSI超买 ${rsi.toFixed(2)} (阈值${rsiOverbought})`;
      }
    }

    // 未匹配时的原因说明
    if (!matched) {
      if (!priceConfirmed) {
        reason = `RSI=${rsi.toFixed(2)}，但价格未确认`;
      } else if (rsi >= rsiOversold && rsi <= rsiOverbought) {
        reason = `RSI中性 ${rsi.toFixed(2)} (${rsiOversold}-${rsiOverbought})`;
      } else {
        reason = `RSI=${rsi.toFixed(2)}，方向不匹配`;
      }
    }

    // RSI has bounded headroom: threshold=60, half remaining distance=80, extreme=100.
    if (matched) score = evidenceScore([signalType === 'long'
      ? 1 + (rsiOversold - rsi) / rsiOversold
      : 1 + (rsi - rsiOverbought) / (100 - rsiOverbought),
      ...(requireConfirmation ? [Math.abs(data.priceChange5m!) / 0.5] : []),
    ]);

    return {
      matched,
      score: Math.min(score, 100),
      reason,
      metadata: {
        rsi,
        zone,
        signalType,
        priceConfirmed,
        priceChange5m: data.priceChange5m,
        rsiOversold,
        rsiBuyZone,
        rsiOverbought,
        rsiSellZone,
      },
      filterId: this.config.id,
      filterWeight: this.config.weight,
      occurredAt: data.timestamp ?? Date.now(),
    };
  }

  validateParams(params: Record<string, any>): boolean {
    return (
      typeof params.rsiOversold === "number" &&
      params.rsiOversold > 0 &&
      params.rsiOversold < 50 &&
      typeof params.rsiBuyZone === "number" &&
      params.rsiBuyZone > 0 &&
      params.rsiBuyZone < params.rsiOversold &&
      typeof params.rsiOverbought === "number" &&
      params.rsiOverbought > 50 &&
      params.rsiOverbought < 100 &&
      typeof params.rsiSellZone === "number" &&
      params.rsiSellZone > params.rsiOverbought &&
      params.rsiSellZone < 100 &&
      (params.direction === undefined ||
        (typeof params.direction === "string" && ["long", "short", "both"].includes(params.direction))) &&
      (params.requireConfirmation === undefined || typeof params.requireConfirmation === "boolean")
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
        key: "rsiOversold",
        label: "超卖阈值",
        type: "number",
        default: 30,
        min: 10,
        max: 40,
        step: 1,
        description: "RSI低于此值视为超卖（做多信号）",
      },
      {
        key: "rsiBuyZone",
        label: "强烈超卖阈值",
        type: "number",
        default: 25,
        min: 5,
        max: 30,
        step: 1,
        description: "RSI低于此值视为强烈超卖（高分做多信号）",
      },
      {
        key: "rsiOverbought",
        label: "超买阈值",
        type: "number",
        default: 70,
        min: 60,
        max: 90,
        step: 1,
        description: "RSI高于此值视为超买（做空信号）",
      },
      {
        key: "rsiSellZone",
        label: "强烈超买阈值",
        type: "number",
        default: 75,
        min: 70,
        max: 95,
        step: 1,
        description: "RSI高于此值视为强烈超买（高分做空信号）",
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
        key: "requireConfirmation",
        label: "价格确认",
        type: "boolean",
        default: false,
        description: "是否需要5分钟价格变化>0.5%作为确认",
      },
    ];
  }
}
