import type { QuantConfig } from "../quant/strategies";

export interface CapitalScalingRatios {
  marginPerTradePct: number;
  tradeLossPct: number;
  portfolioLossPct: number;
  correlatedLossPct: number;
  dailyLossPct: number;
  accountStopLossRatio: number;
  accountMaxLossPct: number;
}

export const DEFAULT_CAPITAL_SCALING_RATIOS: Readonly<CapitalScalingRatios> = {
  marginPerTradePct: 0.27,
  tradeLossPct: 0.006,
  portfolioLossPct: 0.025,
  correlatedLossPct: 0.02,
  dailyLossPct: 0.03,
  accountStopLossRatio: 0.82,
  accountMaxLossPct: 0.15,
};

export interface CapitalScalingAccountRisk {
  stopLossUsdt: number;
  maxLossUsdt: number;
  takeProfitUsdt: number;
}

export interface CapitalScalingDiffItem {
  group: "quant" | "account";
  key: string;
  label: string;
  current: number;
  proposed: number;
  unit: string;
  changed: boolean;
}

export interface CapitalScalingPlanInput {
  liveEquityUsdt: number;
  targetCapitalUsdt?: number;
  currentQuant: QuantConfig;
  currentAccount: CapitalScalingAccountRisk;
  includeQuantBudget?: boolean;
  includeAccountRisk?: boolean;
  accountStopLossRatio?: number;
  accountMaxLossPct?: number;
  ratios?: Partial<CapitalScalingRatios>;
}

export interface CapitalScalingPlan {
  liveEquityUsdt: number;
  targetCapitalUsdt: number;
  impliedCapitalUsdt: number;
  driftPercent: number;
  needsAttention: boolean;
  includeQuantBudget: boolean;
  includeAccountRisk: boolean;
  canApply: boolean;
  blockReason: string | null;
  warnings: string[];
  ratios: CapitalScalingRatios;
  proposedQuant: QuantConfig;
  proposedAccount: CapitalScalingAccountRisk;
  changes: CapitalScalingDiffItem[];
  changedCount: number;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function roundToStep(value: number, step: number, mode: "nearest" | "floor" = "nearest"): number {
  if (step <= 0) return value;
  const scaled = value / step;
  const rounded = mode === "floor" ? Math.floor(scaled + 1e-9) : Math.round(scaled);
  return Number((rounded * step).toFixed(6));
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function resolveRatio(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return clamp(n, min, max);
}

/**
 * Pure deterministic capital-scaling planner for 15m Multi-Quant + Account Risk limits.
 * Never mutates V0 strategy entry thresholds, leverage, or Binance USDT risk anchor.
 */
export function buildCapitalScalingPlan(input: CapitalScalingPlanInput): CapitalScalingPlan {
  const liveEquityUsdt = Number.isFinite(input.liveEquityUsdt) && input.liveEquityUsdt > 0
    ? round2(input.liveEquityUsdt)
    : 0;

  const includeQuantBudget = input.includeQuantBudget !== false;
  const includeAccountRisk = input.includeAccountRisk !== false;

  const ratios: CapitalScalingRatios = {
    marginPerTradePct: resolveRatio(input.ratios?.marginPerTradePct, DEFAULT_CAPITAL_SCALING_RATIOS.marginPerTradePct, 0.05, 0.5),
    tradeLossPct: resolveRatio(input.ratios?.tradeLossPct, DEFAULT_CAPITAL_SCALING_RATIOS.tradeLossPct, 0.002, 0.02),
    portfolioLossPct: resolveRatio(input.ratios?.portfolioLossPct, DEFAULT_CAPITAL_SCALING_RATIOS.portfolioLossPct, 0.005, 0.08),
    correlatedLossPct: resolveRatio(input.ratios?.correlatedLossPct, DEFAULT_CAPITAL_SCALING_RATIOS.correlatedLossPct, 0.005, 0.06),
    dailyLossPct: resolveRatio(input.ratios?.dailyLossPct, DEFAULT_CAPITAL_SCALING_RATIOS.dailyLossPct, 0.01, 0.1),
    accountStopLossRatio: resolveRatio(
      input.accountStopLossRatio ?? input.ratios?.accountStopLossRatio,
      DEFAULT_CAPITAL_SCALING_RATIOS.accountStopLossRatio,
      0.5,
      0.92,
    ),
    accountMaxLossPct: resolveRatio(
      input.accountMaxLossPct ?? input.ratios?.accountMaxLossPct,
      DEFAULT_CAPITAL_SCALING_RATIOS.accountMaxLossPct,
      0.05,
      0.4,
    ),
  };

  const defaultTarget = liveEquityUsdt > 0 ? Math.max(20, Math.round(liveEquityUsdt / 5) * 5) : 0;
  const rawTarget = input.targetCapitalUsdt !== undefined && input.targetCapitalUsdt !== null
    ? Number(input.targetCapitalUsdt)
    : defaultTarget;
  const targetCapitalUsdt = Number.isFinite(rawTarget) ? round2(rawTarget) : 0;

  const impliedCapitalUsdt = input.currentQuant.maxTradeLossUsdt > 0
    ? round1(input.currentQuant.maxTradeLossUsdt / ratios.tradeLossPct)
    : 0;
  const driftPercent = impliedCapitalUsdt > 0 && liveEquityUsdt > 0
    ? round1(((liveEquityUsdt - impliedCapitalUsdt) / impliedCapitalUsdt) * 100)
    : 0;
  const needsAttention = liveEquityUsdt > 0 && impliedCapitalUsdt > 0 && Math.abs(driftPercent) >= 15;

  const q = input.currentQuant;
  const maxPositions = Math.max(1, Math.min(5, Math.floor(q.maxPositions || 2)));
  const leverage = Math.max(1, Math.floor(q.leverage || 2));

  // Scale 15m quant fixed-USDT caps proportionally while respecting validateQuantConfig bounds
  const rawMargin = targetCapitalUsdt * ratios.marginPerTradePct;
  const marginStep = rawMargin >= 50 ? 5 : 1;
  const marginUsdt = clamp(roundToStep(rawMargin, marginStep, "nearest"), 5, 1000);
  const maxTotalMarginUsdt = clamp(roundToStep(marginUsdt * maxPositions, marginStep, "nearest"), marginUsdt, 5000);
  const maxSideNotionalUsdt = clamp(
    roundToStep(maxTotalMarginUsdt * leverage * 1.125, 10, "nearest"),
    Math.max(5, marginUsdt * leverage),
    1e7,
  );
  const maxTradeLossUsdt = clamp(round1(targetCapitalUsdt * ratios.tradeLossPct), 0.1, 1000);
  const dailyStep = targetCapitalUsdt * ratios.dailyLossPct >= 5 ? 0.5 : 0.1;
  const maxDailyLossUsdt = clamp(
    roundToStep(targetCapitalUsdt * ratios.dailyLossPct, dailyStep, "nearest"),
    Math.max(1, maxTradeLossUsdt),
    1000,
  );
  const portfolioStep = targetCapitalUsdt * ratios.portfolioLossPct >= 5 ? 0.5 : 0.1;
  const maxPortfolioLossUsdt = clamp(
    roundToStep(targetCapitalUsdt * ratios.portfolioLossPct, portfolioStep, "nearest"),
    maxTradeLossUsdt,
    5000,
  );
  const correlatedStep = targetCapitalUsdt * ratios.correlatedLossPct >= 4 ? 0.5 : 0.1;
  const maxCorrelatedLossUsdt = clamp(
    roundToStep(targetCapitalUsdt * ratios.correlatedLossPct, correlatedStep, "nearest"),
    maxTradeLossUsdt,
    maxPortfolioLossUsdt,
  );

  const proposedQuant: QuantConfig = includeQuantBudget
    ? {
        ...q,
        marginUsdt,
        maxTotalMarginUsdt,
        maxSideNotionalUsdt,
        maxTradeLossUsdt,
        maxPortfolioLossUsdt,
        maxCorrelatedLossUsdt,
        maxDailyLossUsdt,
      }
    : { ...q };

  // Scale account floor & cumulative max-loss guard
  const slStep = targetCapitalUsdt >= 100 ? 5 : 1;
  const stopLossUsdt = Math.max(0, roundToStep(targetCapitalUsdt * ratios.accountStopLossRatio, slStep, "floor"));
  const mlStep = targetCapitalUsdt * ratios.accountMaxLossPct >= 20 ? 5 : 1;
  const maxLossUsdt = Math.max(1, roundToStep(targetCapitalUsdt * ratios.accountMaxLossPct, mlStep, "nearest"));

  const proposedAccount: CapitalScalingAccountRisk = includeAccountRisk
    ? {
        stopLossUsdt,
        maxLossUsdt,
        takeProfitUsdt: input.currentAccount.takeProfitUsdt,
      }
    : { ...input.currentAccount };

  const changes: CapitalScalingDiffItem[] = [];
  if (includeQuantBudget) {
    const quantFields: Array<[keyof QuantConfig, string]> = [
      ["marginUsdt", "15m 单笔保证金"],
      ["maxTotalMarginUsdt", "15m 总保证金上限"],
      ["maxSideNotionalUsdt", "15m 单边名义上限"],
      ["maxTradeLossUsdt", "15m 单笔最大止损"],
      ["maxPortfolioLossUsdt", "15m 组合风险上限"],
      ["maxCorrelatedLossUsdt", "15m 同向相关上限"],
      ["maxDailyLossUsdt", "15m 单日亏损上限"],
    ];
    for (const [key, label] of quantFields) {
      const current = Number(q[key]);
      const proposed = Number(proposedQuant[key]);
      changes.push({
        group: "quant",
        key: String(key),
        label,
        current,
        proposed,
        unit: "USDT",
        changed: Math.abs(current - proposed) > 1e-9,
      });
    }
  }
  if (includeAccountRisk) {
    const accountFields: Array<[keyof CapitalScalingAccountRisk, string]> = [
      ["stopLossUsdt", "账户最低权益止损线"],
      ["maxLossUsdt", "最大累计亏损上限"],
    ];
    for (const [key, label] of accountFields) {
      const current = Number(input.currentAccount[key]);
      const proposed = Number(proposedAccount[key]);
      changes.push({
        group: "account",
        key: String(key),
        label,
        current,
        proposed,
        unit: "USDT",
        changed: Math.abs(current - proposed) > 1e-9,
      });
    }
  }

  const warnings: string[] = [];
  let blockReason: string | null = null;

  if (!includeQuantBudget && !includeAccountRisk) {
    blockReason = "请至少勾选一项要联动更新的参数组（15m 量化预算或账户风控线）";
  } else if (liveEquityUsdt <= 0) {
    blockReason = "当前实时账户权益不可用，请刷新后再试";
  } else if (!Number.isFinite(targetCapitalUsdt) || targetCapitalUsdt < 20 || targetCapitalUsdt > 100_000) {
    blockReason = "目标基准本金需在 20 ~ 100,000 USDT 之间";
  } else if (includeAccountRisk && proposedAccount.stopLossUsdt >= liveEquityUsdt * 0.95) {
    blockReason = `目标账户最低权益止损线（${proposedAccount.stopLossUsdt} USDT）过于接近或高于当前实时权益（${liveEquityUsdt.toFixed(2)} USDT），请先确认追加资金已到账后再应用，避免误触发账户熔断`;
  }

  if (liveEquityUsdt > 0 && targetCapitalUsdt > liveEquityUsdt * 1.15) {
    warnings.push(`目标基准本金（${targetCapitalUsdt} USDT）高于当前实时权益（${liveEquityUsdt.toFixed(2)} USDT）超过 15%，请确认是否已完成划转`);
  }
  if (includeAccountRisk && proposedAccount.stopLossUsdt < input.currentAccount.stopLossUsdt && liveEquityUsdt < impliedCapitalUsdt * 0.95) {
    warnings.push("若本次权益下降来自交易亏损而非提现，不建议主动下调账户最低权益止损线");
  }

  return {
    liveEquityUsdt,
    targetCapitalUsdt,
    impliedCapitalUsdt,
    driftPercent,
    needsAttention,
    includeQuantBudget,
    includeAccountRisk,
    canApply: blockReason === null,
    blockReason,
    warnings,
    ratios,
    proposedQuant,
    proposedAccount,
    changes,
    changedCount: changes.filter((c) => c.changed).length,
  };
}
