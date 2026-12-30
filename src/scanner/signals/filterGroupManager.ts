/**
 * quant.ai - 过滤器分组管理器
 * 将过滤器按功能分层，实现分层评分和冲突检测
 */
import { createLogger } from "../../utils/loggerUtils";
import type { FilterResult } from "../types";
import { directionFromFilterMetadata } from "../utils/signalDirection";

const logger = createLogger({ name: "filter-group-manager", level: "info" });

/**
 * 过滤器分组类型
 * [2025-12-11 优化] 新增流动性层，将订单簿深度、价差等纳入硬性门槛
 */
export enum FilterGroup {
  ENVIRONMENT = "environment",  // 环境层：市场环境判断
  SIGNAL = "signal",            // 信号层：核心交易信号
  CONFIRMATION = "confirmation", // 确认层：辅助确认
  LIQUIDITY = "liquidity",      // [新增] 流动性层：订单簿深度、价差、成交量质量
}

/**
 * 过滤器分组定义
 */
export interface FilterGroupDefinition {
  id: string;
  name: string;
  group: FilterGroup;
  layer: number;              // 层级优先级（1最高）
  weight: number;             // 分组权重
  conflictsWith?: string[];   // 冲突的过滤器ID列表
  requiresAny?: string[];     // 需要任意一个前置过滤器
  description?: string;
}

/**
 * 冲突检测结果
 */
export interface ConflictResult {
  hasConflict: boolean;
  conflicts: Array<{
    filter1: string;
    filter2: string;
    reason: string;
    severity: "warning" | "error";
    directionAligned?: boolean;
  }>;
}

/**
 * 分层评分结果
 * [2025-12-11 优化] 新增流动性层
 */
export interface LayeredScore {
  totalScore: number;
  layerWeights: Record<string, number>;
  layerScores: {
    environment: number;
    signal: number;
    confirmation: number;
    liquidity: number;  // [新增] 流动性层分数
  };
  coverage: {
    hasEnvironment: boolean;
    hasSignal: boolean;
    hasConfirmation: boolean;
    hasLiquidity: boolean;  // [新增] 是否有流动性确认
  };
  qualityMultiplier: number;  // 质量乘数（基于覆盖度）
  liquidityGate: boolean;     // [新增] 流动性门槛是否通过
}

/**
 * 过滤器分组管理器
 */
export class FilterGroupManager {
  private groups: Map<string, FilterGroupDefinition> = new Map();
  // 数据驱动的冲突规则映射：使用规范化键 "id1|id2"（按字母排序）
  private conflictRules: Map<string, { reason: string; severity: "warning" | "error" }> = new Map();

  constructor() {
    this.initializeDefaultGroups();
    this.initializeConflictRules();
    logger.info("FilterGroupManager 初始化完成");
  }

  /**
   * 初始化默认分组
   */
  private initializeDefaultGroups(): void {
    const defaultGroups: FilterGroupDefinition[] = [
      // === 环境层 (Layer 1) ===
      {
        id: "ma_alignment",
        name: "均线排列一致性",
        group: FilterGroup.ENVIRONMENT,
        layer: 1,
        weight: 1.0,
        description: "多周期EMA排列判断趋势环境",
      },
      {
        id: "bollinger_squeeze_breakout",
        name: "布林挤压突破",
        group: FilterGroup.ENVIRONMENT,
        layer: 1,
        weight: 1.1,
        description: "波动率挤压后的突破，预示趋势启动",
      },
      {
        id: "trend_channel",
        name: "趋势通道识别",
        group: FilterGroup.ENVIRONMENT,
        layer: 1,
        weight: 1.0,
        description: "多周期趋势通道与价格位置",
      },

      // === 信号层 (Layer 2) ===
      {
        id: "macd_cross",
        name: "MACD交叉检测",
        group: FilterGroup.SIGNAL,
        layer: 2,
        weight: 1.2,
        conflictsWith: ["divergence"],  // MACD金叉与MACD背离冲突
        description: "MACD金叉/死叉核心趋势信号",
      },
      {
        id: "breakout",
        name: "高爆发检测",
        group: FilterGroup.SIGNAL,
        layer: 2,
        weight: 1.0,
        description: "价格突破近期高低点",
      },
      {
        id: "divergence",
        name: "价格指标背离",
        group: FilterGroup.SIGNAL,
        layer: 2,
        weight: 0.75,
        conflictsWith: ["macd_cross", "momentum_surge"],  // 背离与趋势信号冲突
        description: "RSI/MACD与价格背离，反转信号",
      },
      {
        id: "candle_pattern",
        name: "K线形态反转",
        group: FilterGroup.SIGNAL,
        layer: 2,
        weight: 0.75,
        conflictsWith: ["momentum_surge"],  // 反转形态与动能冲突
        description: "吞没、锤子、十字星等反转形态",
      },
      {
        id: "momentum_surge",
        name: "大动能检测",
        group: FilterGroup.SIGNAL,
        layer: 2,
        weight: 0.9,
        conflictsWith: ["divergence", "candle_pattern"],  // 动能与反转冲突
        description: "价格和成交量同步异常放大",
      },

      // === 确认层 (Layer 3) ===
      {
        id: "volume_ratio",
        name: "量比异常",
        group: FilterGroup.CONFIRMATION,
        layer: 3,
        weight: 0.5,  // [2025-12-11优化] 降低权重，防止单独量比触发高分
        description: "成交量确认，辅助信号",
      },
      {
        id: "oi_anomaly",
        name: "持仓量异动",
        group: FilterGroup.CONFIRMATION,
        layer: 3,
        weight: 1.0,
        requiresAny: ["macd_cross", "breakout", "momentum_surge"],  // 需要有核心信号
        description: "资金流向确认，需配合核心信号",
      },
      {
        id: "open_interest_anomaly",
        name: "持仓量异动（别名）",
        group: FilterGroup.CONFIRMATION,
        layer: 3,
        weight: 1.0,
        requiresAny: ["macd_cross", "breakout", "momentum_surge"],
        description: "资金流向确认，需配合核心信号",
      },
      {
        id: "rsi_extreme",
        name: "RSI极值检测",
        group: FilterGroup.CONFIRMATION,
        layer: 3,
        weight: 1.0,
        description: "超买超卖确认",
      },

      // === [2025-12-11新增] 流动性层 (Layer 4) ===
      {
        id: "orderbook_imbalance",
        name: "订单簿失衡",
        group: FilterGroup.LIQUIDITY,
        layer: 4,
        weight: 1.2,  // 流动性层高权重
        description: "买卖盘压力与流动性确认",
      },
      {
        id: "spread_quality",
        name: "价差质量",
        group: FilterGroup.LIQUIDITY,
        layer: 4,
        weight: 1.0,
        description: "订单簿价差是否在合理范围",
      },
      {
        id: "depth_quality",
        name: "深度质量",
        group: FilterGroup.LIQUIDITY,
        layer: 4,
        weight: 1.0,
        description: "订单簿深度是否足够",
      },
    ];

    for (const group of defaultGroups) {
      this.groups.set(group.id, group);
    }

    logger.info(`已注册 ${defaultGroups.length} 个过滤器分组`);
  }

  /**
   * 初始化数据驱动的冲突规则
   * 说明：即使某个过滤器未在其定义中声明 conflictsWith，此处规则也会生效
   */
  private initializeConflictRules(): void {
    const addRule = (
      a: string,
      b: string,
      reason: string,
      severity: "warning" | "error"
    ) => {
      const key = this.makePairKey(a, b);
      this.conflictRules.set(key, { reason, severity });
    };

    // 趋势 vs 反转（Error级别）
    addRule("momentum_surge", "divergence", "趋势信号与反转信号冲突", "error");
    addRule("macd_cross", "divergence", "MACD趋势与MACD背离冲突", "error");

    // 动能 vs 反转形态（Error级别）
    addRule("momentum_surge", "candle_pattern", "动能信号与反转形态冲突", "error");
  }

  /**
   * 生成规范化的冲突键（保证对称）
   */
  private makePairKey(a: string, b: string): string {
    return [a, b].sort().join("|");
  }

  /**
   * 获取过滤器分组信息
   */
  getGroup(filterId: string): FilterGroupDefinition | undefined {
    return this.groups.get(filterId);
  }

  /**
   * 按分组类型获取过滤器列表
   */
  getFiltersByGroup(group: FilterGroup): FilterGroupDefinition[] {
    return Array.from(this.groups.values()).filter((g) => g.group === group);
  }

  /**
   * 检测过滤器冲突
   * @param filterResults 触发的过滤器结果列表
   * @returns 冲突检测结果
   */
  detectConflicts(filterResults: FilterResult[]): ConflictResult {
    const conflicts: ConflictResult["conflicts"] = [];
    const results = filterResults.filter((item) => item.filterId);

    for (let i = 0; i < results.length; i++) {
      const filter1Id = results[i].filterId!;
      const filter1 = this.groups.get(filter1Id);
      if (!filter1) continue;

      for (let j = i + 1; j < results.length; j++) {
        const filter2Id = results[j].filterId!;
        const ruleFromList = filter1.conflictsWith?.includes(filter2Id) ?? false;
        const ruleFromMap = this.conflictRules.get(this.makePairKey(filter1Id, filter2Id));
        if (ruleFromList || ruleFromMap) {
          const filter2 = this.groups.get(filter2Id);
          const direction1 = directionFromFilterMetadata(filter1Id, results[i].metadata);
          const direction2 = directionFromFilterMetadata(filter2Id, results[j].metadata);
          const baseSeverity = ruleFromMap?.severity ?? this.getConflictSeverity(filter1, filter2);
          const sameDirection = direction1 && direction2 && direction1 === direction2;
          conflicts.push({
            filter1: filter1Id,
            filter2: filter2Id,
            reason: `${ruleFromMap?.reason ?? this.getConflictReason(filter1, filter2)}${sameDirection ? "（方向同向，降级为观察）" : ""}`,
            severity: sameDirection ? "warning" : baseSeverity,
            directionAligned: Boolean(sameDirection),
          });
        }
      }
    }

    return {
      hasConflict: conflicts.length > 0,
      conflicts,
    };
  }

  /**
   * 注册冲突规则（数据驱动）
   */
  registerConflictRule(
    a: string,
    b: string,
    reason: string,
    severity: "warning" | "error"
  ): void {
    const key = this.makePairKey(a, b);
    this.conflictRules.set(key, { reason, severity });
    logger.info(`已注册冲突规则: ${a} ↔ ${b} (${severity})`);
  }

  /**
   * 移除冲突规则
   */
  removeConflictRule(a: string, b: string): void {
    const key = this.makePairKey(a, b);
    this.conflictRules.delete(key);
    logger.info(`已移除冲突规则: ${a} ↔ ${b}`);
  }

  /**
   * 列出所有冲突规则
   */
  listConflictRules(): Array<{ pair: string; reason: string; severity: "warning" | "error" }> {
    return Array.from(this.conflictRules.entries()).map(([pair, v]) => ({ pair, reason: v.reason, severity: v.severity }));
  }

  /**
   * 获取冲突原因
   */
  private getConflictReason(
    filter1: FilterGroupDefinition,
    filter2: FilterGroupDefinition | undefined
  ): string {
    if (!filter2) return "未知冲突";

    // 优先使用数据驱动规则
    const rule = this.conflictRules.get(this.makePairKey(filter1.id, filter2.id));
    if (rule) return rule.reason;

    // 趋势 vs 反转
    if (
      (filter1.id === "momentum_surge" && filter2.id === "divergence") ||
      (filter1.id === "divergence" && filter2.id === "momentum_surge")
    ) {
      return "趋势信号与反转信号冲突";
    }

    if (
      (filter1.id === "momentum_surge" && filter2.id === "candle_pattern") ||
      (filter1.id === "candle_pattern" && filter2.id === "momentum_surge")
    ) {
      return "动能信号与反转形态冲突";
    }

    // MACD金叉 vs MACD背离
    if (
      (filter1.id === "macd_cross" && filter2.id === "divergence") ||
      (filter1.id === "divergence" && filter2.id === "macd_cross")
    ) {
      return "MACD趋势与MACD背离冲突";
    }

    return `${filter1.name}与${filter2.name}信号方向冲突`;
  }

  /**
   * 获取冲突严重程度
   */
  private getConflictSeverity(
    filter1: FilterGroupDefinition,
    filter2: FilterGroupDefinition | undefined
  ): "warning" | "error" {
    if (!filter2) return "warning";

    // 优先使用数据驱动规则
    const rule = this.conflictRules.get(this.makePairKey(filter1.id, filter2.id));
    if (rule) return rule.severity;

    // 趋势与反转冲突 = 严重
    if (
      (filter1.id === "momentum_surge" && filter2.id === "divergence") ||
      (filter1.id === "divergence" && filter2.id === "momentum_surge") ||
      (filter1.id === "macd_cross" && filter2.id === "divergence") ||
      (filter1.id === "divergence" && filter2.id === "macd_cross")
    ) {
      return "error";
    }

    return "warning";
  }

  /**
   * 计算分层评分
   * [2025-12-11 优化] 新增流动性层评分
   *
   * @param filterResults 过滤器结果数组 [{filterId, score, weight}]
   * @returns 分层评分结果
   */
  calculateLayeredScore(
    filterResults: Array<{ filterId: string; score: number; weight: number }>
  ): LayeredScore {
    const layerScores = {
      environment: 0,
      signal: 0,
      confirmation: 0,
      liquidity: 0,  // [新增] 流动性层
    };

    const layerWeights = {
      environment: 0,
      signal: 0,
      confirmation: 0,
      liquidity: 0,  // [新增] 流动性层
    };

    const coverage = {
      hasEnvironment: false,
      hasSignal: false,
      hasConfirmation: false,
      hasLiquidity: false,  // [新增] 流动性层
    };

    // 流动性门槛相关变量
    let liquidityGate = true;  // 默认通过
    let spreadScore = 0;
    let depthScore = 0;

    // 按层级累加评分
    for (const result of filterResults) {
      const group = this.groups.get(result.filterId);
      if (!group) continue;

      const layerKey = group.group as keyof typeof layerScores;

      // 中文注释：检查是否是有效的层级键
      if (layerKey in layerScores) {
        layerScores[layerKey] += result.score * result.weight;
        layerWeights[layerKey] += result.weight;
      }

      // 标记覆盖度
      if (layerKey === FilterGroup.ENVIRONMENT) coverage.hasEnvironment = true;
      if (layerKey === FilterGroup.SIGNAL) coverage.hasSignal = true;
      if (layerKey === FilterGroup.CONFIRMATION) coverage.hasConfirmation = true;
      if (layerKey === FilterGroup.LIQUIDITY) coverage.hasLiquidity = true;

      // [新增] 收集流动性相关分数用于门槛判断
      if (result.filterId === "orderbook_imbalance") {
        // 订单簿失衡分数也反映流动性质量
        spreadScore = Math.max(spreadScore, result.score);
      }
      if (result.filterId === "spread_quality") {
        spreadScore = Math.max(spreadScore, result.score);
      }
      if (result.filterId === "depth_quality") {
        depthScore = Math.max(depthScore, result.score);
      }
    }

    // 计算各层平均分
    if (layerWeights.environment > 0) {
      layerScores.environment /= layerWeights.environment;
    }
    if (layerWeights.signal > 0) {
      layerScores.signal /= layerWeights.signal;
    }
    if (layerWeights.confirmation > 0) {
      layerScores.confirmation /= layerWeights.confirmation;
    }
    if (layerWeights.liquidity > 0) {
      layerScores.liquidity /= layerWeights.liquidity;
    }

    // [新增] 流动性门槛检查
    // 中文注释：如果有流动性层过滤器触发，但分数低于60，视为流动性不足
    if (coverage.hasLiquidity && layerScores.liquidity < 60) {
      liquidityGate = false;
      logger.warn(`流动性门槛未通过: 流动性层分数=${layerScores.liquidity.toFixed(1)} < 60`);
    }

    // 计算质量乘数（基于覆盖度）
    let qualityMultiplier = 1.0;
    const baseCoverageCount =
      (coverage.hasEnvironment ? 1 : 0) +
      (coverage.hasSignal ? 1 : 0) +
      (coverage.hasConfirmation ? 1 : 0);

    // [优化] 四层覆盖（含流动性）额外加成
    const fullCoverageCount = baseCoverageCount + (coverage.hasLiquidity ? 1 : 0);

    if (fullCoverageCount === 4) {
      qualityMultiplier = 1.20; // 四层覆盖：+20%（最高质量）
    } else if (baseCoverageCount === 3 && coverage.hasLiquidity) {
      qualityMultiplier = 1.18; // 环境+信号+确认+流动性：+18%
    } else if (baseCoverageCount === 3) {
      qualityMultiplier = 1.15; // 三层覆盖：+15%
    } else if (baseCoverageCount === 2 && coverage.hasSignal && coverage.hasLiquidity) {
      qualityMultiplier = 1.12; // 信号+另一层+流动性：+12%
    } else if (baseCoverageCount === 2 && coverage.hasSignal) {
      qualityMultiplier = 1.08; // 两层覆盖且有信号层：+8%
    } else if (baseCoverageCount === 1 && !coverage.hasSignal) {
      qualityMultiplier = 0.85; // 只有环境/确认层，无信号层：-15%
    }

    // [新增] 流动性门槛惩罚
    if (!liquidityGate && coverage.hasLiquidity) {
      qualityMultiplier *= 0.85;  // 流动性不足时额外惩罚15%
    }

    // 计算总分（加权平均 × 质量乘数）
    const totalWeight =
      layerWeights.environment + layerWeights.signal + layerWeights.confirmation + layerWeights.liquidity;
    let totalScore = 0;
    if (totalWeight > 0) {
      totalScore =
        ((layerScores.environment * layerWeights.environment +
          layerScores.signal * layerWeights.signal +
          layerScores.confirmation * layerWeights.confirmation +
          layerScores.liquidity * layerWeights.liquidity) /
          totalWeight) *
        qualityMultiplier;
    }

    // [2025-12-14 修复] 单过滤器上限保护
    // 中文注释：单个过滤器无法准确判断入场时机，必须限制其最高分数
    // 单过滤器最高65分（最多C级或B级下限），确保S/A级必须多维度确认
    const filterCount = filterResults.length;
    if (filterCount < 2) {
      const singleFilterCap = 65;
      if (totalScore > singleFilterCap) {
        logger.warn(`单过滤器上限保护: ${totalScore.toFixed(1)} → ${singleFilterCap} (过滤器数=${filterCount})`);
        totalScore = singleFilterCap;
      }
    }

    return {
      totalScore: Math.min(100, totalScore),
      layerScores,
      layerWeights,
      coverage,
      qualityMultiplier,
      liquidityGate,
    };
  }

  /**
   * 验证前置依赖
   * @param filterIds 触发的过滤器ID列表
   * @returns 未满足依赖的过滤器列表
   */
  validateDependencies(filterIds: string[]): string[] {
    const missingDeps: string[] = [];

    for (const filterId of filterIds) {
      const group = this.groups.get(filterId);
      if (!group || !group.requiresAny) continue;

      // 检查是否至少有一个前置过滤器
      const hasRequiredFilter = group.requiresAny.some((reqId) =>
        filterIds.includes(reqId)
      );

      if (!hasRequiredFilter) {
        missingDeps.push(filterId);
      }
    }

    return missingDeps;
  }

  /**
   * 获取统计信息
   * [2025-12-11 优化] 新增流动性层统计
   */
  getStats() {
    const byGroup = {
      environment: this.getFiltersByGroup(FilterGroup.ENVIRONMENT).length,
      signal: this.getFiltersByGroup(FilterGroup.SIGNAL).length,
      confirmation: this.getFiltersByGroup(FilterGroup.CONFIRMATION).length,
      liquidity: this.getFiltersByGroup(FilterGroup.LIQUIDITY).length,  // [新增]
    };

    return {
      totalFilters: this.groups.size,
      byGroup,
    };
  }

  /**
   * 注册自定义分组
   */
  registerGroup(group: FilterGroupDefinition): void {
    this.groups.set(group.id, group);
    logger.info(`已注册自定义分组: ${group.id} (${group.name})`);
  }

  /**
   * 更新分组定义
   */
  updateGroup(filterId: string, updates: Partial<FilterGroupDefinition>): void {
    const existing = this.groups.get(filterId);
    if (!existing) {
      logger.warn(`分组不存在: ${filterId}`);
      return;
    }

    this.groups.set(filterId, { ...existing, ...updates });
    logger.info(`已更新分组: ${filterId}`);
  }
}
