import type { StrategyDiagnostic } from './strategies';
import type { QuantCostDiagnostics } from './costDiagnostics';

/** Presentation only: never changes candidate admission or the underlying evidence. */
export function quantRejectionReason(diagnostics: StrategyDiagnostic[], cost: QuantCostDiagnostics): string {
  const names: Record<string, string> = {trend_pullback:'趋势回踩',range_reversion:'均值回归',volatility_breakout:'放量突破'};
  const checks = diagnostics.filter(d => d.enabled).flatMap(d => d.checks.map(c => ({...c,
    label:`${names[d.strategy] || d.strategy}/${c.side === 'long' ? '多' : '空'}`})));
  if (cost.structurePassed > 0) {
    const reasons = checks.filter(c => c.entryCost?.status === 'blocked').map(c => {
      const e = (c.entryCost!.evidence || {}) as {edgeBps?:number;rewardRisk?:number;limits?:{minEdgeBps?:number;minRewardRisk?:number}};
      const parts: string[] = [];
      if (Number.isFinite(e.edgeBps) && Number.isFinite(e.limits?.minEdgeBps) && e.edgeBps! < e.limits!.minEdgeBps!)
        parts.push(`净空间 ${e.edgeBps!.toFixed(2)} < ${e.limits!.minEdgeBps} bps`);
      if (Number.isFinite(e.rewardRisk) && Number.isFinite(e.limits?.minRewardRisk) && e.rewardRisk! < e.limits!.minRewardRisk!)
        parts.push(`净盈亏比 ${e.rewardRisk!.toFixed(3)} < ${e.limits!.minRewardRisk}`);
      return `${c.label}：${parts.join('、') || c.failed.join('、') || c.entryCost!.reasonCode || '成本证据待核对'}`;
    });
    return `结构通过 ${cost.structurePassed} 个候选，成本及扣费后盈亏比拒绝 ${cost.costRejected} 个；${reasons.join('；') || '未产出信号，查看候选诊断'}`;
  }
  const structure = checks.filter(c => c.failed.length).map(c => `${c.label}：${c.failed.join('、')}`).join('；');
  return `结构未通过（候选 0，未进入成本准入）；${structure || '查看结构诊断'}`;
}
