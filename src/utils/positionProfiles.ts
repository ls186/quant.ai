import type { StrategyParams, TradingStrategy } from "../strategies/types";
import { getExchangeCapabilities } from "../services/exchangeCapabilities";

export type PositionRiskProfile = "long_term" | "medium_term" | "short_term" | "scalp";
export type PositionTimeHorizon = PositionRiskProfile;
export type PositionEntryEngine = "long_trend" | "medium_swing" | "short_intraday" | "scalp_micro";
export type PositionCooldownScope = "symbol_side_profile";

type MonitorMinHoldMs = NonNullable<StrategyParams["monitoringConfig"]>["minHoldMs"];

export interface PositionProfileDefinition {
  id: PositionRiskProfile;
  label: string;
  entryEngine: PositionEntryEngine;
  maxLeverage: number;
  maxHoldingHours: number;
  maxSingleMarginPercent: number;
  cooldownScope: PositionCooldownScope;
  extremeStopLossPercent: number;
  stopLoss: StrategyParams["stopLoss"];
  minHoldMs: MonitorMinHoldMs;
  entryGate: {
    regimeScoreMin: number;
    allowChopProbe: boolean;
    maxSpread: number;
    depthMultiplier: number;
    minVolumeRatio: number;
    hardChopAdx: number;
    minConfirmationChecks: number;
  };
  partialTakeProfit: StrategyParams["partialTakeProfit"];
  trailingStop: StrategyParams["trailingStop"];
}

export const POSITION_PROFILES: Record<PositionRiskProfile, PositionProfileDefinition> = {
  long_term: {
    id: "long_term",
    label: "长期单",
    entryEngine: "long_trend",
    maxLeverage: 5,
    maxHoldingHours: 720,
    maxSingleMarginPercent: 0.3,
    cooldownScope: "symbol_side_profile",
    extremeStopLossPercent: -18,
    stopLoss: { low: -10, mid: -8, high: -6 },
    minHoldMs: {
      partialProfit: 30 * 60_000,
      trailingStop: 20 * 60_000,
      stopLoss: 5 * 60_000,
      pyramidAdd: 120 * 60_000,
      dynamicReduce: 30 * 60_000,
    },
    entryGate: {
      regimeScoreMin: 55,
      allowChopProbe: false,
      maxSpread: 2,
      depthMultiplier: 6,
      minVolumeRatio: 1.05,
      hardChopAdx: 18,
      minConfirmationChecks: 3,
    },
    partialTakeProfit: {
      stage1: { trigger: 30, closePercent: 30 },
      stage2: { trigger: 60, closePercent: 60 },
      stage3: { trigger: 120, closePercent: 100 },
    },
    trailingStop: {
      level1: { trigger: 35, stopAt: 12 },
      level2: { trigger: 70, stopAt: 35 },
      level3: { trigger: 120, stopAt: 80 },
    },
  },
  medium_term: {
    id: "medium_term",
    label: "中期单",
    entryEngine: "medium_swing",
    maxLeverage: 10,
    maxHoldingHours: 168,
    maxSingleMarginPercent: 0.3,
    cooldownScope: "symbol_side_profile",
    extremeStopLossPercent: -12,
    stopLoss: { low: -7, mid: -6, high: -5 },
    minHoldMs: {
      partialProfit: 10 * 60_000,
      trailingStop: 5 * 60_000,
      stopLoss: 2 * 60_000,
      pyramidAdd: 30 * 60_000,
      dynamicReduce: 10 * 60_000,
    },
    entryGate: {
      regimeScoreMin: 35,
      allowChopProbe: true,
      maxSpread: 3,
      depthMultiplier: 5,
      minVolumeRatio: 1,
      hardChopAdx: 15,
      minConfirmationChecks: 2,
    },
    partialTakeProfit: {
      stage1: { trigger: 15, closePercent: 30 },
      stage2: { trigger: 30, closePercent: 60 },
      stage3: { trigger: 60, closePercent: 100 },
    },
    trailingStop: {
      level1: { trigger: 18, stopAt: 6 },
      level2: { trigger: 35, stopAt: 18 },
      level3: { trigger: 60, stopAt: 38 },
    },
  },
  short_term: {
    id: "short_term",
    label: "短期单",
    entryEngine: "short_intraday",
    maxLeverage: 15,
    maxHoldingHours: 24,
    maxSingleMarginPercent: 0.18,
    cooldownScope: "symbol_side_profile",
    extremeStopLossPercent: -6,
    stopLoss: { low: -4, mid: -3.5, high: -3 },
    minHoldMs: {
      partialProfit: 5 * 60_000,
      trailingStop: 3 * 60_000,
      stopLoss: 45_000,
      pyramidAdd: 10 * 60_000,
      dynamicReduce: 5 * 60_000,
    },
    entryGate: {
      regimeScoreMin: 40,
      allowChopProbe: true,
      maxSpread: 2,
      depthMultiplier: 4,
      minVolumeRatio: 1.1,
      hardChopAdx: 16,
      minConfirmationChecks: 2,
    },
    partialTakeProfit: {
      stage1: { trigger: 6, closePercent: 35 },
      stage2: { trigger: 12, closePercent: 70 },
      stage3: { trigger: 24, closePercent: 100 },
    },
    trailingStop: {
      level1: { trigger: 8, stopAt: 2.5 },
      level2: { trigger: 15, stopAt: 7 },
      level3: { trigger: 25, stopAt: 14 },
    },
  },
  scalp: {
    id: "scalp",
    label: "超短线单",
    entryEngine: "scalp_micro",
    maxLeverage: 20,
    maxHoldingHours: 4,
    maxSingleMarginPercent: 0.08,
    cooldownScope: "symbol_side_profile",
    extremeStopLossPercent: -3,
    stopLoss: { low: -2, mid: -1.6, high: -1.2 },
    minHoldMs: {
      partialProfit: 90_000,
      trailingStop: 60_000,
      stopLoss: 15_000,
      pyramidAdd: 3 * 60_000,
      dynamicReduce: 90_000,
    },
    entryGate: {
      regimeScoreMin: 30,
      allowChopProbe: true,
      maxSpread: 1.2,
      depthMultiplier: 3,
      minVolumeRatio: 0.9,
      hardChopAdx: 12,
      minConfirmationChecks: 1,
    },
    partialTakeProfit: {
      stage1: { trigger: 2, closePercent: 40 },
      stage2: { trigger: 4, closePercent: 75 },
      stage3: { trigger: 8, closePercent: 100 },
    },
    trailingStop: {
      level1: { trigger: 3, stopAt: 1 },
      level2: { trigger: 5, stopAt: 2.5 },
      level3: { trigger: 8, stopAt: 5 },
    },
  },
};

export function normalizePositionRiskProfile(value: unknown): PositionRiskProfile {
  const normalized = String(value || "").trim().toLowerCase().replace(/-/g, "_");
  if (normalized === "long" || normalized === "longterm" || normalized === "long_term") return "long_term";
  if (normalized === "medium" || normalized === "mid" || normalized === "mediumterm" || normalized === "medium_term") return "medium_term";
  if (normalized === "short" || normalized === "shortterm" || normalized === "short_term") return "short_term";
  if (normalized === "scalp" || normalized === "ultra_short" || normalized === "ultrashort") return "scalp";
  return "medium_term";
}

export function normalizePositionTimeHorizon(value: unknown, fallback?: PositionRiskProfile): PositionTimeHorizon {
  return normalizePositionRiskProfile(value || fallback || "medium_term");
}

export function mapStrategyToPositionProfile(strategy: TradingStrategy | string | undefined): PositionRiskProfile {
  const key = String(strategy || "").trim().toLowerCase();
  if (key === "medium-long") return "long_term";
  if (key === "swing-trend") return "medium_term";
  if (key === "ultra-short" || key === "rebate-farming") return "scalp";
  if (key === "scanner-driven" || key === "aggressive" || key === "aggressive-team") return "short_term";
  return "medium_term";
}

export function resolvePositionProfile(input?: {
  riskProfile?: unknown;
  timeHorizon?: unknown;
  strategy?: TradingStrategy | string;
}): {
  riskProfile: PositionRiskProfile;
  timeHorizon: PositionTimeHorizon;
  definition: PositionProfileDefinition;
} {
  const fallback = mapStrategyToPositionProfile(input?.strategy);
  const riskProfile = normalizePositionRiskProfile(input?.riskProfile || input?.timeHorizon || fallback);
  const timeHorizon = normalizePositionTimeHorizon(input?.timeHorizon || riskProfile, riskProfile);
  return {
    riskProfile,
    timeHorizon,
    definition: POSITION_PROFILES[riskProfile],
  };
}

export function applyPositionProfileToParams(
  base: StrategyParams,
  riskProfile: PositionRiskProfile,
): StrategyParams {
  const profile = POSITION_PROFILES[riskProfile];
  return {
    ...base,
    leverageMax: Math.min(base.leverageMax, profile.maxLeverage),
    stopLoss: profile.stopLoss,
    monitoringConfig: {
      ...(base.monitoringConfig || {}),
      minHoldMs: {
        ...(base.monitoringConfig?.minHoldMs || {}),
        ...profile.minHoldMs,
      },
    },
    partialTakeProfit: profile.partialTakeProfit,
    trailingStop: profile.trailingStop,
  };
}

export function getPositionExtremeStopLossPercent(
  riskProfile: PositionRiskProfile,
  globalExtremeStopLossPercent: number,
): number {
  return Math.max(POSITION_PROFILES[riskProfile].extremeStopLossPercent, globalExtremeStopLossPercent);
}

export function getPositionMaxHoldingHours(
  riskProfile: PositionRiskProfile,
  globalMaxHoldingHours: number,
): number {
  const profileHours = POSITION_PROFILES[riskProfile].maxHoldingHours;
  return Number.isFinite(profileHours) && profileHours > 0 ? profileHours : globalMaxHoldingHours;
}

export function clampLeverageForPositionProfile(
  leverage: number,
  riskProfile: PositionRiskProfile,
  globalMaxLeverage: number,
): number {
  const maxLeverage = Math.min(POSITION_PROFILES[riskProfile].maxLeverage, globalMaxLeverage);
  return Math.max(1, Math.min(maxLeverage, Math.floor(Number.isFinite(leverage) ? leverage : 1)));
}

export function effectiveProfileMaxMarginPercent(
  riskProfile: PositionRiskProfile,
  leverage?: number,
  isQuant = false,
  totalBalance?: number,
): number {
  const base = POSITION_PROFILES[riskProfile].maxSingleMarginPercent;
  if (!Number.isFinite(leverage) || (leverage as number) <= 0) return base;
  const lev = Math.max(1, Number(leverage));
  if (riskProfile === "scalp" && lev < 5) {
    // Low-leverage scalp/quant trades on small accounts may need extra margin% strictly to clear
    // exchange min-notional (~110 USDT on BTC). On larger accounts where `totalBalance * base`
    // already clears the min-notional floor, strictly enforce the base 8% cap so small-cap scalp
    // orders cannot blow up to 38% of equity.
    const capPct = isQuant ? Math.min(0.38, base * (10 / Math.max(2, lev))) : Math.min(0.25, base * (5 / lev));
    if (Number.isFinite(totalBalance) && (totalBalance as number) > 0) {
      const minNotionalFloorMargin = 110 / lev;
      const baseMargin = (totalBalance as number) * base;
      if (baseMargin >= minNotionalFloorMargin) return base;
      const floorPct = minNotionalFloorMargin / (totalBalance as number);
      return Math.max(base, Math.min(capPct, floorPct));
    }
    return Math.max(base, capPct);
  }
  return base;
}

export function clampMarginForPositionProfile(
  amountUsdt: number,
  riskProfile: PositionRiskProfile,
  totalBalance: number,
  leverage?: number,
  isQuant = false,
): number {
  if (!Number.isFinite(totalBalance) || totalBalance <= 0) return 0;
  const maxPct = effectiveProfileMaxMarginPercent(riskProfile, leverage, isQuant, totalBalance);
  return Math.max(0, Math.min(amountUsdt, totalBalance * maxPct));
}

export function getPositionStopLossThreshold(
  riskProfile: PositionRiskProfile,
  leverage: number,
  stopLossOverride?: StrategyParams["stopLoss"],
): { threshold: number; level: string; description: string } {
  const profile = { ...POSITION_PROFILES[riskProfile], stopLoss: stopLossOverride || POSITION_PROFILES[riskProfile].stopLoss };
  const boundedLeverage = Math.max(1, Math.min(profile.maxLeverage, Math.floor(Number.isFinite(leverage) ? leverage : 1)));
  const lowThreshold = Math.ceil(1 + (profile.maxLeverage - 1) * 0.33);
  const midThreshold = Math.ceil(1 + (profile.maxLeverage - 1) * 0.67);

  if (boundedLeverage > midThreshold) {
    return {
      threshold: profile.stopLoss.high,
      level: `${profile.label}/高杠杆`,
      description: `${midThreshold + 1}-${profile.maxLeverage}x 使用 ${profile.stopLoss.high}% 档案止损`,
    };
  }
  if (boundedLeverage > lowThreshold) {
    return {
      threshold: profile.stopLoss.mid,
      level: `${profile.label}/中杠杆`,
      description: `${lowThreshold + 1}-${midThreshold}x 使用 ${profile.stopLoss.mid}% 档案止损`,
    };
  }
  return {
    threshold: profile.stopLoss.low,
    level: `${profile.label}/低杠杆`,
    description: `1-${lowThreshold}x 使用 ${profile.stopLoss.low}% 档案止损`,
  };
}

export function getPositionMinHoldMs(
  riskProfile: PositionRiskProfile,
  kind: keyof NonNullable<MonitorMinHoldMs>,
  fallback: number,
): number {
  const value = POSITION_PROFILES[riskProfile].minHoldMs?.[kind];
  return Number.isFinite(value) && Number(value) >= 0 ? Number(value) : fallback;
}

export function buildPositionProfileActionKey(params: {
  symbol: string;
  side: "long" | "short";
  riskProfile: PositionRiskProfile;
  positionUid?: string | null;
}): string {
  if (params.positionUid) return String(params.positionUid);
  return `${String(params.symbol || "").trim().toUpperCase()}:${params.side}:${params.riskProfile}`;
}

export function normalizeExchangeName(value?: unknown): string {
  return String(value || process.env.EXCHANGE || "gate").trim().toLowerCase();
}

export function isLogicalPositionProfileEnabled(exchange?: string): boolean {
  const configured = String(process.env.MULTI_POSITION_PROFILES_ENABLED || "").trim().toLowerCase();
  if (configured) return !["0", "false", "off", "no"].includes(configured);
  return getExchangeCapabilities(normalizeExchangeName(exchange)).supportsHedgeCrossMode;
}

export function assertExchangeSupportsLogicalProfiles(exchange?: string): void {
  const normalized = normalizeExchangeName(exchange);
  if (!isLogicalPositionProfileEnabled(normalized)) return;
  if (!getExchangeCapabilities(normalized).supportsHedgeCrossMode) {
    throw new Error(`当前交易所 ${normalized} 不支持双向全仓多周期逻辑仓位模式`);
  }
}

export function normalizePositionSide(value: unknown): "long" | "short" {
  return String(value || "").toLowerCase() === "short" ? "short" : "long";
}

export function buildExchangePositionKey(params: {
  exchange?: string;
  symbol: string;
  side: "long" | "short";
}): string {
  return `${normalizeExchangeName(params.exchange)}:${String(params.symbol || "").trim().toUpperCase()}:${params.side}`;
}

export function createPositionUid(params: {
  symbol: string;
  side: "long" | "short";
  riskProfile: PositionRiskProfile;
  timestamp?: number;
  orderId?: string;
}): string {
  const suffix = String(params.orderId || params.timestamp || Date.now())
    .replace(/[^A-Za-z0-9]/g, "")
    .slice(-14);
  return `${String(params.symbol || "").toUpperCase()}-${params.side}-${params.riskProfile}-${suffix}`;
}
