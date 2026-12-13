import { GLOBAL_RISK_GROUP_FALLBACKS as fallback } from "./globalRiskOverride";
import { getRuntimeString } from "../utils/runtimeConfig";

export const GLOBAL_RISK_VALUE_KEYS = [
  ...["LOW", "MID", "HIGH"].map(t => `GLOBAL_STOP_LOSS_${t}`),
  ...[1, 2, 3].flatMap(n => [`GLOBAL_TRAILING_STOP_L${n}_TRIGGER`, `GLOBAL_TRAILING_STOP_L${n}_STOP_AT`,
    `GLOBAL_PARTIAL_PROFIT_S${n}_TRIGGER`, `GLOBAL_PARTIAL_PROFIT_S${n}_CLOSE_PCT`]),
];

/** Validate the complete prospective group, including the existing zero/fallback semantics. */
export function validateGlobalRiskValues(values: Record<string, unknown>): string | null {
  const n: Record<string, number> = {};
  for (const key of GLOBAL_RISK_VALUE_KEYS) {
    const value = key in values ? values[key] : 0;
    if ((typeof value !== "number" && typeof value !== "string") || String(value).trim() === "" || !Number.isFinite(Number(value)) ||
      (typeof value === "string" && Number.parseFloat(value) !== Number(value)))
      return `${key} 必须为有限数值`;
    n[key] = Number(value);
    if (key.startsWith("GLOBAL_STOP_LOSS_") ? n[key] > 0 || n[key] <= -100 : n[key] < 0 || (key.endsWith("CLOSE_PCT") && n[key] > 100))
      return `${key} 超出有效范围：止损为 (-100, 0) 的 ROI，平仓比例为 (0, 100]，0 保留继承语义`;
  }
  const stops = ["LOW", "MID", "HIGH"].map((tier, i) => n[`GLOBAL_STOP_LOSS_${tier}`] || [fallback.stopLoss.low, fallback.stopLoss.mid, fallback.stopLoss.high][i]);
  if (stops[0] > stops[1] || stops[1] > stops[2]) return "低、中、高杠杆止损必须依次收紧，不能提高杠杆后扩大 ROI 亏损容忍";
  for (const [prefix, suffix, defaults] of [
    ["GLOBAL_TRAILING_STOP_L", "STOP_AT", Object.values(fallback.trailingStop).map(v => [v.trigger, v.stopAt])],
    ["GLOBAL_PARTIAL_PROFIT_S", "CLOSE_PCT", Object.values(fallback.partialTakeProfit).map(v => [v.trigger, v.closePercent])],
  ] as const) {
    if (![1, 2, 3].some(i => n[`${prefix}${i}_TRIGGER`] !== 0)) continue;
    const levels = [1, 2, 3].map(i => [n[`${prefix}${i}_TRIGGER`] || defaults[i - 1][0], n[`${prefix}${i}_${suffix}`] || defaults[i - 1][1]]);
    if (levels.some(([trigger, protection]) => suffix === "STOP_AT" && protection >= trigger)) return "移动止盈保护 ROI 必须低于对应触发 ROI";
    if (levels[0][0] >= levels[1][0] || levels[1][0] >= levels[2][0] || levels[0][1] > levels[1][1] || levels[1][1] > levels[2][1])
      return "止盈触发值必须逐级提高，保护收益/累计平仓比例不能递减";
  }
  return null;
}

export const SWING_STOP_CONFIG_KEYS = ["STOPLOSS_CONFIRMATION_WINDOW_MS", "STOPLOSS_MEDIUM_PROFIT_ATR_MULTIPLE", "STOPLOSS_LONG_PROFIT_ATR_MULTIPLE",
    "STOPLOSS_MEDIUM_PROFIT_MIN_BUFFER_PRICE_PERCENT", "STOPLOSS_LONG_PROFIT_MIN_BUFFER_PRICE_PERCENT",
    "STOPLOSS_MEDIUM_PROFIT_MIN_AGE_MS", "STOPLOSS_LONG_PROFIT_MIN_AGE_MS"];

export function validateSwingStopConfig(updates: Record<string, unknown>): string | null {
  for (const key of SWING_STOP_CONFIG_KEYS) {
    if (!(key in updates)) continue;
    const raw = updates[key], value = Number(raw);
    const allowZero = key.endsWith("MIN_AGE_MS");
    if ((typeof raw !== "number" && typeof raw !== "string") || String(raw).trim() === "" || !Number.isFinite(value)
      || (allowZero ? value < 0 : value <= 0) || (key.endsWith("_MS") && !Number.isSafeInteger(value)))
      return `${key} 必须为${allowZero ? "非负" : "正"}${key.endsWith("_MS") ? "整数毫秒" : "有限数值"}`;
  }
  return null;
}

export async function validateGlobalRiskUpdate(updates: Record<string, unknown>): Promise<string | null> {
  const swingError = validateSwingStopConfig(updates);
  if (swingError) return swingError;
  if (!GLOBAL_RISK_VALUE_KEYS.some(key => key in updates) && String(updates.GLOBAL_RISK_OVERRIDE_ENABLED) !== "true") return null;
  const merged = Object.fromEntries(await Promise.all(GLOBAL_RISK_VALUE_KEYS.map(async key =>
    [key, key in updates ? updates[key] : await getRuntimeString(key, process.env[key] || "0")])));
  return validateGlobalRiskValues(merged);
}
