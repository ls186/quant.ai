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

function emaPrev(values: number[], period: number): number {
  if (!values || values.length < 2) return 0;
  return ema(values.slice(0, -1), period);
}

const tfCache = new IndicatorMemo<{closes:number[];fast:number;slow:number;fastPrev:number}>();

export class MaAlignmentFilter implements IFilter {
  config: FilterConfig = {
    id: "ma_alignment",
    name: "均线排列一致性",
    description: "检测多周期EMA排列与斜率一致性",
    enabled: true,
    weight: 1.0,  // 优化：0.85 → 1.0，提升多周期趋势确认权重
    params: {
      timeframes: ["5m", "15m", "1h"],
      emaFast: 20,
      emaSlow: 50,
      minSlope: 0.05,
      direction: "auto",
      cacheTtlMs: 120000,
      fetchLimit: 120,
    },
  };

  async filter(data: MarketData): Promise<FilterResult> {
    const p = this.config.params;
    const contract = toContract(data.symbol);
    const now = Date.now();

    const results: { tf: string; fast: number; slow: number; slopePct: number; aligned: boolean }[] = [];
    try {
      for (const tf of p.timeframes) {
        const cacheKey = indicatorMemoKey(data.symbol,tf,[p.fetchLimit,p.emaFast,p.emaSlow,p.cacheTtlMs]);
        let derived = tfCache.get(cacheKey,now);
        if (!derived) {
          const candles: Candle[] = await scannerMarketDataCache.getCandles(contract, tf, p.fetchLimit);
          const closes = (candles || []).slice(0, -1).map((c: any) => (c && typeof c === "object" && "c" in c) ? Number.parseFloat(String(c.c)) : Array.isArray(c) ? Number.parseFloat(String(c[2])) : NaN).filter((n: number) => Number.isFinite(n));
          derived={closes,fast:ema(closes,p.emaFast),slow:ema(closes,p.emaSlow),fastPrev:emaPrev(closes,p.emaFast)};
          tfCache.set(cacheKey,tf,now,p.cacheTtlMs,derived);
        }
        const {closes,fast,slow,fastPrev}=derived;
        if (!closes || closes.length < Math.max(p.emaSlow, 10)) {
          return { matched: false, score: 0, reason: "K线数据不足", metadata: { timeframe: tf }, filterId: this.config.id, filterWeight: this.config.weight, occurredAt: data.timestamp ?? Date.now() };
        }
        const slopePct = fastPrev > 0 ? ((fast - fastPrev) / fastPrev) * 100 : 0;
        const aligned = fast >= slow;
        results.push({ tf, fast, slow, slopePct, aligned });
      }
    } catch (e: any) {
      return { matched: false, score: 0, reason: "指标计算失败", metadata: { error: String(e?.message || e) }, filterId: this.config.id, filterWeight: this.config.weight, occurredAt: data.timestamp ?? Date.now() };
    }

    // 确定最大周期作为主趋势
    const tfOrder = ["1m", "3m", "5m", "15m", "30m", "1h", "4h"];
    const sortedTFs = [...results].sort((a, b) => tfOrder.indexOf(b.tf) - tfOrder.indexOf(a.tf)); // 降序，第一个是最大周期
    
    // [2025-12-14 深度专业优化] 寻找“主导趋势” (Dominant Trend)
    // 盲目跟随最大周期可能导致滞后（例如4h均线还在纠缠，但1h已经走出强趋势）。
    // 逻辑：从大到小遍历，找到第一个斜率显著（> minSlope * 0.5）的周期作为主导趋势。
    // 如果最大周期（如4h）斜率极低（走平），则不应作为否决条件，而应顺应次级周期（如1h）的突破。
    
    const significantSlopeThreshold = Math.max(0.05, p.minSlope * 0.5); // 显著斜率门槛
    const dominantTrend = sortedTFs.find(r => Math.abs(r.slopePct) >= significantSlopeThreshold) || sortedTFs[0];
    const majorTF = sortedTFs[0]; // 绝对最大周期（用于参考）

    // 如果没有指定方向，则由主导趋势决定方向
    let targetDir: "long" | "short" | "none" = "none";
    
    if (p.direction !== "auto") {
      targetDir = p.direction as "long" | "short";
    } else {
      if (dominantTrend.aligned) {
        targetDir = "long";
      } else {
        targetDir = "short";
      }
    }

    // [2025-12-14 优化] 智能趋势否决
    // 1. 如果主导趋势方向不明确（代码层面已由dominantTrend解决），则不匹配。
    // 2. 检查“绝对最大周期”是否与目标方向发生“强冲突”。
    //    - 如果 4h 是平的（weak conflict），允许 1h 带着走（Breakout）。
    //    - 如果 4h 是强力反向（strong conflict），则必须否决（Don't fight the trend）。
    
    const majorIsStronglyOpposed = 
      (targetDir === "long" && !majorTF.aligned && Math.abs(majorTF.slopePct) >= significantSlopeThreshold) ||
      (targetDir === "short" && majorTF.aligned && Math.abs(majorTF.slopePct) >= significantSlopeThreshold);

    if (majorIsStronglyOpposed && p.direction === "auto") {
       return {
         matched: false,
         score: 0,
         reason: `绝对最大周期(${majorTF.tf})强力反向，主导趋势(${dominantTrend.tf})无法逆转`,
         metadata: { results, majorTrendTF: majorTF.tf, dominantTrendTF: dominantTrend.tf },
         filterId: this.config.id,
         filterWeight: this.config.weight,
         occurredAt: data.timestamp ?? Date.now(),
       };
    }

    const dir = targetDir;
    const signedSlope = (slopePct: number) => (dir === "long" ? slopePct : dir === "short" ? -slopePct : 0);

    // Reject when the largest timeframe EMA is already turning decisively against the proposed direction.
    if (signedSlope(majorTF.slopePct) <= -p.minSlope) {
      return {
        matched: false,
        score: 0,
        reason: `最大周期(${majorTF.tf})均线斜率已反向(${majorTF.slopePct.toFixed(3)}%)，不符合${dir === "long" ? "多" : "空"}头推进`,
        metadata: { results, majorTrendTF: majorTF.tf, dominantTrendTF: dominantTrend.tf, direction: dir },
        filterId: this.config.id,
        filterWeight: this.config.weight,
        occurredAt: data.timestamp ?? Date.now(),
      };
    }

    // [2025-12-14 优化] 支持部分一致性（如3个周期中有2个一致），避免因单一周期微小偏差漏掉强趋势
    // 斜率必须与方向同向，避免滞后排列下拐头急跌被误判为高分多头。
    const alignedCount = results.filter(r => dir === "long" ? r.aligned : !r.aligned).length;
    const slopeCount = results.filter(r => signedSlope(r.slopePct) >= p.minSlope).length;
    const total = results.length;
    const alignRatio = alignedCount / total;
    
    // 允许部分匹配：一致性占比 >= 0.66 (即3个里至少2个)
    const alignedPartial = alignRatio >= 0.66;
    const slopePartial = (slopeCount / total) >= 0.5; // 斜率要求稍低，只要过半即可

    const matched = alignedPartial && slopePartial;
    let score = 0;
    if (matched) {
      // 基础分：一致性比例 * 50
      const alignScore = Math.min(50, alignRatio * 50);
      // 斜率分：仅累计同向斜率强度
      const slopeAvg = results.reduce((s, r) => s + Math.max(0, signedSlope(r.slopePct)), 0) / total;
      const slopeScore = Math.min(30, (slopeAvg / Math.max(p.minSlope, 0.01)) * 30);
      // 完整性奖励：如果全匹配，额外加分
      const bonus = (alignedCount === total && slopeCount === total) ? 20 : 0;
      
      score = alignScore + slopeScore + bonus;
    }

    return {
      matched,
      score: Math.min(score, 100),
      reason: matched 
        ? `主趋势(${dominantTrend.tf})确认，多周期均线${alignedCount}/${total}一致，方向${dir === 'long' ? '多' : '空'}，同向平均斜率${(results.reduce((s, r) => s + Math.max(0, signedSlope(r.slopePct)), 0) / total).toFixed(3)}%` 
        : `均线一致性不足 (${alignedCount}/${total}) 或同向斜率不足 (${slopeCount}/${total})`,
      metadata: {
        direction: dir,
        results,
        minSlope: p.minSlope,
        timeframes: p.timeframes,
        majorTrendTF: majorTF.tf,
        dominantTrendTF: dominantTrend.tf,
        alignedCount,
        slopeCount
      },
      filterId: this.config.id,
      filterWeight: this.config.weight,
      occurredAt: data.timestamp ?? Date.now(),
    };
  }

  validateParams(params: Record<string, any>): boolean {
    return (
      Array.isArray(params.timeframes) && params.timeframes.length >= 2 && params.timeframes.every((t: any) => ["1m","3m","5m","15m","30m","1h","4h"].includes(t)) &&
      typeof params.emaFast === "number" && params.emaFast > 2 &&
      typeof params.emaSlow === "number" && params.emaSlow > params.emaFast &&
      typeof params.minSlope === "number" && params.minSlope >= 0 && params.minSlope <= 5 &&
      (params.direction === undefined || ["auto","long","short"].includes(params.direction)) &&
      (params.cacheTtlMs === undefined || (typeof params.cacheTtlMs === "number" && params.cacheTtlMs >= 10000)) &&
      (params.fetchLimit === undefined || (typeof params.fetchLimit === "number" && params.fetchLimit >= 50 && params.fetchLimit <= 500))
    );
  }

  updateConfig(newConfig: Partial<FilterConfig>): void {
    this.config = { ...this.config, ...newConfig, params: { ...this.config.params, ...newConfig.params } };
  }

  getParamsSchema(): ParamSchema[] {
    return [
      { key: "timeframes", label: "时间框架集合", type: "multiselect", default: ["5m","15m","1h"], options: [
        { label: "1分钟", value: "1m" },
        { label: "3分钟", value: "3m" },
        { label: "5分钟", value: "5m" },
        { label: "15分钟", value: "15m" },
        { label: "30分钟", value: "30m" },
        { label: "1小时", value: "1h" },
        { label: "4小时", value: "4h" },
      ], description: "参与一致性检测的周期（多选）" },
      { key: "emaFast", label: "快线周期(EMA)", type: "number", default: 20, min: 5, max: 100, step: 1, description: "快线EMA周期" },
      { key: "emaSlow", label: "慢线周期(EMA)", type: "number", default: 50, min: 10, max: 200, step: 1, description: "慢线EMA周期" },
      { key: "minSlope", label: "最小斜率阈值(%)", type: "number", default: 0.05, min: 0, max: 5, step: 0.01, description: "均线斜率的最小百分比阈值" },
      { key: "direction", label: "方向", type: "select", default: "auto", options: [
        { label: "自动判定", value: "auto" },
        { label: "做多一致性", value: "long" },
        { label: "做空一致性", value: "short" },
      ], description: "排列一致性的方向" },
      { key: "cacheTtlMs", label: "缓存TTL(ms)", type: "number", default: 120000, min: 10000, max: 600000, step: 1000, description: "每symbol+周期的K线缓存时间" },
      { key: "fetchLimit", label: "K线数量", type: "number", default: 120, min: 50, max: 500, step: 10, description: "一次拉取的K线数量上限" },
    ];
  }
}
