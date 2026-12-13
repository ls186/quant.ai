import { advanceRiskConfigRevision } from "../quant/riskConfigRevision";
/**
 * 动态风控配置服务（供监控器与工具统一读取）
 */
import type { StrategyParams } from "../strategies/types";
import { getRuntimeNumber } from "../utils/runtimeConfig";
import { applyDynamicPositionRiskConfig } from "./dynamicPositionRiskConfig";
import { riskLayer, rememberRiskResolution } from "../quant/riskObservation";

type StopLossOverride = Partial<StrategyParams["stopLoss"]>;
type TrailingStopOverride = { [K in keyof StrategyParams["trailingStop"]]?: Partial<StrategyParams["trailingStop"][K]> };
type PartialTpOverride = { [K in keyof StrategyParams["partialTakeProfit"]]?: Partial<StrategyParams["partialTakeProfit"][K]> };
type PyramidOverride = Partial<NonNullable<StrategyParams["pyramidConfig"]>>;
type DynamicReduceOverride = Partial<NonNullable<StrategyParams["dynamicReduceConfig"]>>;
type MonitoringOverride = {
  cooldownMs?: number;
  stopLossPriorityBuffer?: number;
  minHoldMs?: {
    partialProfit?: number;
    trailingStop?: number;
    stopLoss?: number;
  };
  atr?: Partial<NonNullable<StrategyParams["monitoringConfig"]>["atr"]>;
};

export interface RiskOverrides {
  /** 止损覆盖（百分比为负值） */
  stopLoss?: StopLossOverride;
  /** 移动止盈覆盖（trigger/stopAt） */
  trailingStop?: TrailingStopOverride;
  /** 分批止盈覆盖（trigger/closePercent） */
  partialTakeProfit?: PartialTpOverride;
  /** 监控运行参数覆盖（冷却、最小持仓、ATR因子等） */
  monitoringConfig?: MonitoringOverride;
  /** 金字塔加仓覆盖 */
  pyramidConfig?: PyramidOverride;
  /** 主动减仓覆盖 */
  dynamicReduceConfig?: DynamicReduceOverride;
}

/** 每symbol的覆盖；使用 "ALL" 作为全局覆盖 */
const overridesBySymbol: Map<string, RiskOverrides> = (globalThis as any).__nof1_risk_overrides || ((globalThis as any).__nof1_risk_overrides = new Map<string, RiskOverrides>());

/** 设置覆盖（symbol级或全局） */
export function setRiskOverrides(symbol: string | "ALL", overrides: RiskOverrides): void {
  advanceRiskConfigRevision();
  overridesBySymbol.set(symbol, mergeRiskOverrides(overridesBySymbol.get(symbol) || {}, overrides));
}

/** 清除覆盖（symbol级或全局） */
export function clearRiskOverrides(symbol: string | "ALL"): void {
  advanceRiskConfigRevision();
  overridesBySymbol.delete(symbol);
}

/** 读取覆盖（合并全局+symbol级） */
export function getRiskOverrides(symbol: string): RiskOverrides {
  const g = overridesBySymbol.get("ALL") || {};
  const s = overridesBySymbol.get(symbol) || {};
  return mergeRiskOverrides(g, s);
}

function mergeRiskOverrides(a: RiskOverrides, b: RiskOverrides): RiskOverrides {
  const out: RiskOverrides = {};
  for (const key of ["stopLoss", "trailingStop", "partialTakeProfit", "monitoringConfig", "pyramidConfig", "dynamicReduceConfig"] as const) {
    if (a[key] || b[key]) (out as Record<string, unknown>)[key] = deepMerge(a[key] || {}, b[key] || {});
  }
  return out;
}

function deepMerge<T extends object>(x: T, y: object): T {
  const out: any = {};
  // Optional tool fields mean "unchanged", not deletion. Clone both sides so callers cannot mutate stored rules.
  for (const source of [x, y]) for (const [k, v] of Object.entries(source || {})) {
    if (v === undefined) continue;
    if (["__proto__", "constructor", "prototype"].includes(k)) throw new Error("风险参数字段非法");
    if (isPlainObject(v)) out[k] = deepMerge(isPlainObject(out[k]) ? out[k] : {}, v);
    else out[k] = v;
  }
  return out as T;
}

function isPlainObject(v: any): v is object {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/**
 * 根据当前策略静态参数与覆盖，生成有效参数快照（只合并风控相关字段）
 * 优先级：Symbol级覆盖 > 全局运行时覆盖 > 调用方已解析的策略/档案默认值
 */
export async function getEffectiveRiskParams(base: StrategyParams, symbol: string): Promise<StrategyParams> {
  return resolveEffectiveRiskParams(base, symbol, true);
}

/** Protective exits must not depend on unrelated pyramid/reduction configuration being valid. */
export async function getEffectiveProtectionParams(base: StrategyParams, symbol: string): Promise<StrategyParams> {
  return resolveEffectiveRiskParams(base, symbol, false);
}

async function resolveEffectiveRiskParams(base: StrategyParams, symbol: string, includeDynamicPosition: boolean): Promise<StrategyParams> {
  // 首先应用全局运行时覆盖（从数据库读取）
  let merged: StrategyParams = { ...base } as StrategyParams;
  const layers = [riskLayer("caller_strategy_profile", base)];
  let globalState: "resolved" | "fallback_after_error" = "resolved";

  try {
    const { applyGlobalRiskOverride } = await import("../config/globalRiskOverride");
    merged = await applyGlobalRiskOverride(merged);
  } catch (e) {
    // 如果模块不存在或加载失败，继续使用原配置
    globalState = "fallback_after_error";
  }
  layers.push(riskLayer("global_runtime_override", merged, globalState));

  if (includeDynamicPosition) {
    merged = await applyDynamicPositionRiskConfig(merged);
    layers.push(riskLayer("dynamic_position_config", merged));
  }

  // 再应用Symbol级覆盖（内存中的动态覆盖）
  const hold = merged.monitoringConfig?.minHoldMs || {};
  merged.monitoringConfig = {
    ...(merged.monitoringConfig || {}),
    minHoldMs: {
      ...hold,
      stopLoss: Math.max(0, await getRuntimeNumber("MIN_HOLD_MS_STOPLOSS", hold.stopLoss ?? 30000)),
      trailingStop: Math.max(0, await getRuntimeNumber("MIN_HOLD_MS_TRAILING", hold.trailingStop ?? 180000)),
      partialProfit: Math.max(0, await getRuntimeNumber("MIN_HOLD_MS_PARTIAL", hold.partialProfit ?? 300000)),
      pyramidAdd: Math.max(0, await getRuntimeNumber("MIN_HOLD_MS_PYRAMID_ADD", hold.pyramidAdd ?? 600000)),
      dynamicReduce: Math.max(0, await getRuntimeNumber("MIN_HOLD_MS_DYNAMIC_REDUCE", hold.dynamicReduce ?? 300000)),
    },
  };
  layers.push(riskLayer("runtime_min_hold", merged));
  const o = getRiskOverrides(symbol);
  const effective = deepMerge(merged, o);
  layers.push(riskLayer("symbol_and_ALL_override", effective));
  rememberRiskResolution(effective, layers);
  return effective;
}
