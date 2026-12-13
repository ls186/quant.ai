import type { StrategyParams } from "../strategies/types";
import { getRuntimeString } from "../utils/runtimeConfig";

const pyramidKeys = {
  max_layers: "PYRAMID_MAX_LAYERS", base_add_qty_pct_equity: "PYRAMID_BASE_ADD_PCT", decay: "PYRAMID_DECAY",
  min_upl_pct: "PYRAMID_MIN_UPL_PCT", trend_score_threshold: "PYRAMID_TREND_SCORE_THRESHOLD",
  min_atr_units: "PYRAMID_MIN_ATR_UNITS", max_position_usdt_pct: "PYRAMID_MAX_POS_USDT_PCT",
  profit_risk_share: "PYRAMID_PROFIT_RISK_SHARE", breakevenBufferPct: "PYRAMID_BREAKEVEN_BUFFER_PCT",
} as const;
const reduceKeys = {
  threshold: "DYNREDUCE_THRESHOLD", base_reduce_pct: "DYNREDUCE_BASE_PCT", min_reduce: "DYNREDUCE_MIN_PCT",
  max_reduce: "DYNREDUCE_MAX_PCT", cooldown_minutes: "DYNREDUCE_COOLDOWN_MINUTES",
  profit_threshold_relief: "DYNREDUCE_PROFIT_THRESHOLD_RELIEF", strong_signal_exempt_delta: "DYNREDUCE_STRONG_SIGNAL_EXEMPT_DELTA",
} as const;

/** DB runtime settings remain effective after restart; absent settings preserve the supplied strategy defaults. */
export async function applyDynamicPositionRiskConfig(base: StrategyParams): Promise<StrategyParams> {
  const readNumbers = async (keys: Record<string,string>) => {
    const values: Record<string,number> = {};
    for (const [field,key] of Object.entries(keys)) {
      const raw = await getRuntimeString(key, "");
      if (raw === "") continue;
      const value = Number(raw);
      if (!Number.isFinite(value) || raw.trim() === "") throw new Error(`动态仓位参数 ${key} 不是有效数值`);
      values[field] = value;
    }
    return values;
  };
  const readBoolean = async (key: string) => {
    const raw = await getRuntimeString(key, "");
    if (raw === "") return undefined;
    const normalized = raw.trim().toLowerCase();
    if (normalized !== "true" && normalized !== "false") throw new Error(`动态仓位参数 ${key} 必须是 true/false`);
    return normalized === "true";
  };
  const pyramid = await readNumbers(pyramidKeys), reduce = await readNumbers(reduceKeys);
  const breakeven = await readBoolean("PYRAMID_ENABLE_BREAKEVEN"), runner = await readBoolean("DYNREDUCE_PROFIT_RUNNER_ENABLED");
  return { ...base,
    pyramidConfig: { ...base.pyramidConfig, ...pyramid, ...(breakeven === undefined ? {} : {enableBreakevenAfterAdd:breakeven}) } as StrategyParams["pyramidConfig"],
    dynamicReduceConfig: { ...base.dynamicReduceConfig, ...reduce, ...(runner === undefined ? {} : {profit_runner_enabled:runner}) } as StrategyParams["dynamicReduceConfig"],
  };
}

export function isDynamicPositionRuntimeKey(key: string): boolean {
  return /^(?:runtime:)?(?:PYRAMID_|DYNREDUCE_|DYNAMIC_REDUCE_|LOW_EFFICIENCY_EXIT_|POSITION_EXIT_LLM_REVIEW_|TRADE_ACTION_ARBITER_)/.test(key);
}
