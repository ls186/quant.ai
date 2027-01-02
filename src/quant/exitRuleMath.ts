import type { StrategyParams } from "../strategies/types";

type TimeDecay = NonNullable<StrategyParams["monitoringConfig"]>["timeDecay"];
export function calculateSoftStopThreshold(input: {
  baseThreshold: number; volatilityFactor: number; openedAt: number; now: number;
  pnlPercent: number; timeDecay?: TimeDecay; peakPnlPercent: number;
  minProfitFloor: number; profitAwareFloor: number; extremeStopLoss: number;
  protection?: { profile: string; atrPercent: number; leverage: number; atrMultiple: number; minAgeMs: number; minBufferPricePercent?: number };
}) {
  const { volatilityFactor, timeDecay: decay } = input;
  const adjustedByVol = Number.isFinite(volatilityFactor) && volatilityFactor > 0
    ? input.baseThreshold / volatilityFactor : input.baseThreshold;
  let timeDecayFactor = 1;
  const holdingHours = (input.now - input.openedAt) / 3600000;
  let actualDecay = 0;
  if (decay?.enabled && input.openedAt > 0 && (input.pnlPercent < 0 || !decay.disableOnProfit)) {
    // Preserve the existing monitor's zero-as-default semantics; changing it is a separate policy change.
    const maxDecay = decay.maxDecay || 0.3;
    actualDecay = Math.min(holdingHours * (decay.decayPerHour || 0.02), maxDecay);
    timeDecayFactor = Math.max(1 - actualDecay, 1 - maxDecay);
  }
  const adjustedByTime = adjustedByVol * timeDecayFactor;
  const p = input.protection;
  const extended = p?.profile === "medium_term" || p?.profile === "long_term";
  // Use the same horizon floor with missing and valid ATR: recovery cannot shrink
  // the profit buffer. Percentages here are price percentages until multiplied by leverage.
  const defaultMinBuffer = p?.profile === "long_term" ? 2 : 1.5;
  const configuredMinBuffer = p?.minBufferPricePercent;
  const minBufferPricePercent = Number.isFinite(configuredMinBuffer) && configuredMinBuffer! > 0
    ? configuredMinBuffer! : defaultMinBuffer;
  const validLeverage = !!p && Number.isFinite(p.leverage) && p.leverage > 0;
  const validAtr = !!p && Number.isFinite(p.atrPercent) && p.atrPercent > 0
    && Number.isFinite(p.atrMultiple) && p.atrMultiple > 0;
  const buffer = extended ? Math.max(Math.abs(input.profitAwareFloor), validLeverage
    ? Math.max(minBufferPricePercent, validAtr ? p!.atrPercent * p!.atrMultiple : 0) * p!.leverage
    : Math.abs(adjustedByTime)) : Math.abs(input.profitAwareFloor);
  const activation = extended ? Math.max(input.minProfitFloor, buffer * 2) : input.minProfitFloor;
  const mature = !extended || (input.openedAt > 0 && input.now - input.openedAt >= p!.minAgeMs);
  const profitAwareActive = (!extended || validLeverage) && mature && input.peakPnlPercent >= activation;
  const profitAwareFloor = profitAwareActive ? (extended ? -buffer : input.profitAwareFloor) : adjustedByTime;
  return { profitAwareActive, activation, buffer, adjustedByVol, adjustedByTime, timeDecayFactor, actualDecay, holdingHours, profitAwareFloor,
    adjustedThreshold: Math.max(adjustedByTime, profitAwareFloor, input.extremeStopLoss) };
}

/** A skipped observation (lock, cooldown, stale data) must not be passed as recovery. */
export function nextAccumulatedConfirmation(previous: number, triggered: boolean) {
  return triggered ? previous + 1 : previous;
}

export function nextTrailingConfirmation(previous: number, triggered: boolean, drawdown: number, drawdownNeed: number) {
  if (triggered) return previous + 1;
  return drawdownNeed > 0 && drawdown < drawdownNeed * 0.5 ? 0 : previous;
}

export type SameBasisConfirmation = { signature: string; count: number };
export function nextSameBasisConfirmation(previous: SameBasisConfirmation | undefined, signature: string, triggered: boolean): SameBasisConfirmation | undefined {
  if (!triggered) return undefined;
  return { signature, count: previous?.signature === signature ? previous.count + 1 : 1 };
}

/** Pure monitor math. Callers own clocks, quotes, position identity, persistence and execution. */
export function checkTrailingStop(params: Pick<StrategyParams, "trailingStop">, peakPnlPercent: number, currentPnlPercent: number, volatilityFactor: number = 1, trendScore: number = 0, minProfitFloor: number = 3): {
  shouldClose: boolean;
  level: string;
  description: string;
  stopAt?: number;
  drawdownNeed?: number;
} {
  if (!params.trailingStop) {
    throw new Error("移动止盈配置不存在");
  }

  const { level1, level2, level3 } = params.trailingStop;

  // 触发与止损线调整：
  // - 高波动：触发点适度提高（更难达到），止损线不抬高（避免轻微回撤被扫出）
  // - 低波动：不降低触发点，不抬高止损线（防止“盈利一回撤就跑”）
  const factorT = volatilityFactor > 1 ? volatilityFactor : 1;
  const stopMult = volatilityFactor > 1 ? (trendScore >= 0.6 ? 0.90 : 0.88) : 1.0;
  const adj = (t: number, s: number) => ({ trigger: t * factorT, stopAt: s * stopMult });
  const levels = [
    { name: "level3", ...adj(level3.trigger, level3.stopAt) },
    { name: "level2", ...adj(level2.trigger, level2.stopAt) },
    { name: "level1", ...adj(level1.trigger, level1.stopAt) },
  ];

  for (const level of levels) {
    // 利润下限用于激活保护；激活后跌穿止盈线不能因当前利润低于下限而取消退出。
    if (peakPnlPercent >= Math.max(level.trigger, minProfitFloor)) {
      const drawdownNeed = Math.max(0, peakPnlPercent - level.stopAt);
      const drawdownNow = Math.max(0, peakPnlPercent - currentPnlPercent);
      if (drawdownNow >= drawdownNeed) {
        return {
          shouldClose: true,
          level: level.name,
          description: `峰值${peakPnlPercent.toFixed(2)}%，需要回撤≥${drawdownNeed.toFixed(2)}%，当前回撤${drawdownNow.toFixed(2)}%，当前盈利${currentPnlPercent.toFixed(2)}%`,
          stopAt: level.stopAt,
          drawdownNeed,
        };
      } else {
        return {
          shouldClose: false,
          level: level.name,
          description: `峰值${peakPnlPercent.toFixed(2)}%，需要回撤≥${drawdownNeed.toFixed(2)}%，当前回撤${drawdownNow.toFixed(2)}%，当前盈利${currentPnlPercent.toFixed(2)}%`,
          stopAt: level.stopAt,
          drawdownNeed,
        };
      }
    }
  }

  // 峰值未达到任何触发点
  return {
    shouldClose: false,
    level: "未触发",
    description: `峰值${peakPnlPercent.toFixed(2)}%，未达到${level1.trigger}%触发点`,
  };
}

export function checkPartialProfit(
  params: Pick<StrategyParams, "partialTakeProfit">,
  currentPnlPercent: number,
  alreadyClosedPercent: number,
  volatilityFactor: number = 1
): {
  shouldClose: boolean;
  stage: string;
  closePercent: number;
  totalClosedPercent: number;
  description: string;
} | null {
  if (!params.partialTakeProfit) {
    return null;
  }

  const { stage1, stage2, stage3 } = params.partialTakeProfit;

  // 按照从低到高的顺序检查（stage1 -> stage2 -> stage3）
  // 每个阶段只触发一次，检查是否已经平仓过
  const stages = [
    { name: "stage1", trigger: stage1.trigger * volatilityFactor, closePercent: stage1.closePercent },
    { name: "stage2", trigger: stage2.trigger * volatilityFactor, closePercent: stage2.closePercent },
    { name: "stage3", trigger: stage3.trigger * volatilityFactor, closePercent: stage3.closePercent },
  ];

  for (const stage of stages) {
    // 检查是否达到触发条件
    if (currentPnlPercent >= stage.trigger) {
      // 检查是否已经平仓过这个阶段
      if (alreadyClosedPercent < stage.closePercent) {
        // 计算本次需要平仓的百分比
        const thisClosePercent = stage.closePercent - alreadyClosedPercent;

        return {
          shouldClose: true,
          stage: stage.name,
          closePercent: thisClosePercent,
          totalClosedPercent: stage.closePercent,
          description: `盈利${currentPnlPercent.toFixed(2)}%，触发${stage.name}分批止盈（${stage.trigger.toFixed(2)}%），平仓${thisClosePercent}%（累计${stage.closePercent}%）`,
        };
      }
    }
  }

  return null;
}

/** Existing live first-reduction profit guard, in USDT rather than ROI. */
export const FIRST_PARTIAL_MIN_PROFIT_USDT = 2;

export type TimedStopConfirmation = { count: number; firstAt: number; lastAt: number; basis: string };
export function nextTimedStopConfirmation(previous: TimedStopConfirmation | undefined,
  triggered: boolean, now: number, windowMs: number, basis: string): TimedStopConfirmation | undefined {
  if (!triggered || !Number.isFinite(now)) return undefined;
  const ttl = Number.isFinite(windowMs) && windowMs > 0 ? windowMs : 60000;
  if (!previous || previous.basis !== basis || now < previous.lastAt || now - previous.firstAt > ttl)
    return { count: 1, firstAt: now, lastAt: now, basis };
  if (now === previous.lastAt) return previous;
  return { ...previous, count: previous.count + 1, lastAt: now };
}
