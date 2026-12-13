/**
 * Regime Gate 助手（纯函数）
 * 中文注释：根据 ADX、布林带宽度与 ATR% 等指标识别市场状态。
 */

export type Regime = "trend" | "chop" | "volatile";

export interface RegimeInput {
  adx: number;              // 趋势强度（0-100）
  bbWidthPercent: number;   // 布林带宽度百分比（%）
  atrPercent: number;       // ATR 相对价格百分比（%）
}

export function classifyRegime(i: RegimeInput): Regime {
  // 高波动优先判定
  if (i.atrPercent >= 5) return "volatile";
  // 趋势判定：ADX 高且带宽扩大
  if (i.adx >= 25 && i.bbWidthPercent >= 2.0) return "trend";
  // 其余视为震荡
  return "chop";
}

