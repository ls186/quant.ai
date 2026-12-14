import type { QuantConfig } from "../quant/strategies";
import type { Policy as PortfolioPolicy } from "../portfolio/policy";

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
  group: "quant" | "account" | "portfolio";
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
  currentPortfolio?: PortfolioPolicy;
  includeQuantBudget?: boolean;
  includeAccountRisk?: boolean;
  includePortfolioBudget?: boolean;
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
  includePortfolioBudget: boolean;
  canApply: boolean;
  blockReason: string | null;
  warnings: string[];
  ratios: CapitalScalingRatios;
  proposedQuant: QuantConfig;
  proposedAccount: CapitalScalingAccountRisk;
  proposedPortfolio?: PortfolioPolicy;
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
  const includePortfolioBudget = Boolean(input.currentPortfolio) && input.includePortfolioBudget === true;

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

  let proposedPortfolio: PortfolioPolicy | undefined;
  if (input.currentPortfolio) {
    const p = input.currentPortfolio;
    if (includePortfolioBudget) {
      const pTradeLoss = clamp(round1(Math.max(1, targetCapitalUsdt * (p.riskPercent / 100) * 1.5)), 1, 1000);
      const pAiLoss = clamp(round1(Math.max(pTradeLoss * 2, targetCapitalUsdt * 0.01)), pTradeLoss, 2000);
      const pGroupLoss = clamp(round1(Math.max(pTradeLoss * 1.5, targetCapitalUsdt * 0.008)), pTradeLoss, pAiLoss);
      const pAccountLoss = clamp(round1(Math.max(pAiLoss * 2, targetCapitalUsdt * ratios.portfolioLossPct)), pAiLoss, 5000);
      const pDailyLoss = clamp(round1(Math.max(pAccountLoss, targetCapitalUsdt * ratios.dailyLossPct)), pAccountLoss, 5000);
      const pMarginLimit = clamp(roundToStep(targetCapitalUsdt * 0.25, targetCapitalUsdt >= 200 ? 5 : 1, "nearest"), 10, 50000);
      const pSymbolLimit = clamp(roundToStep(pMarginLimit * Math.max(1, p.leverage) * 2, 10, "nearest"), 20, 200000);
      const pSideLimit = clamp(roundToStep(pSymbolLimit * 2.5, 10, "nearest"), pSymbolLimit, 500000);
      const pGrossLimit = clamp(roundToStep(pSideLimit * 1.6, 10, "nearest"), pSideLimit, 1000000);
      proposedPortfolio = {
        ...p,
        tradeLoss: pTradeLoss,
        accountLoss: pAccountLoss,
        aiLoss: pAiLoss,
        dailyLoss: pDailyLoss,
        groupLoss: pGroupLoss,
        strategyLoss: pAiLoss,
        grossLimit: pGrossLimit,
        sideLimit: pSideLimit,
        symbolLimit: pSymbolLimit,
        marginLimit: pMarginLimit,
      };
    } else {
      proposedPortfolio = { ...p };
    }
  }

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

  if (includePortfolioBudget && input.currentPortfolio && proposedPortfolio) {
    const portfolioFields: Array<[keyof PortfolioPolicy, string]> = [
      ["tradeLoss", "组合单笔损失上限"],
      ["aiLoss", "组合 AI 风险预算"],
      ["groupLoss", "组合相关组风险预算"],
      ["strategyLoss", "组合策略风险预算"],
      ["accountLoss", "组合账户风险预算"],
      ["dailyLoss", "组合日内损失预算"],
      ["marginLimit", "组合单笔保证金上限"],
      ["symbolLimit", "组合单币名义上限"],
      ["sideLimit", "组合单方向名义上限"],
      ["grossLimit", "组合总名义上限"],
    ];
    for (const [key, label] of portfolioFields) {
      const current = Number(input.currentPortfolio[key]);
      const proposed = Number(proposedPortfolio[key]);
      changes.push({
        group: "portfolio",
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

  if (!includeQuantBudget && !includeAccountRisk && !includePortfolioBudget) {
    blockReason = "请至少勾选一项要联动更新的参数组（15m 量化预算、账户风控线或 AI 组合预算）";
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
    includePortfolioBudget,
    canApply: blockReason === null,
    blockReason,
    warnings,
    ratios,
    proposedQuant,
    proposedAccount,
    ...(proposedPortfolio ? { proposedPortfolio } : {}),
    changes,
    changedCount: changes.filter((c) => c.changed).length,
  };
}
