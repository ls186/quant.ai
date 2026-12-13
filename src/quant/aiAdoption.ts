type Row = Record<string, unknown>;
const parse = (value: unknown): any => { try { return JSON.parse(String(value)); } catch { return null; } };
const threshold = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;

/** Separate call adoption from actual signal filtering; neither is a profit estimate. */
export function summarizeAiAdoption(attempts: Row[], evaluations: Row[]) {
  const calls = new Map<string, any>();
  for (const a of attempts) {
    const identity = {environment:a.environment, execution:a.execution, provider:a.provider,
      endpointHash:a.endpoint_hash, model:a.model, protocol:a.protocol,
      minConfidence:threshold(parse(a.config_json)?.aiMinConfidence), marketSource:a.market_source || 'legacy_unknown'};
    const key = JSON.stringify(identity);
    if (!calls.has(key)) calls.set(key, {...identity, attempts:0, adopted:0, lowConfidence:0, pending:0, rejected:0, unfinished:0,
      readiness:{ready:0, waiting:0, unknown:0, unavailable:0}, confidenceSamples:0, confidenceSum:0});
    const g = calls.get(key); g.attempts++;
    const status = String(a.status);
    g[status === 'active' ? 'adopted' : status === 'not_adopted' ? 'lowConfidence' :
      status === 'pending' ? 'pending' : status === 'rejected' ? 'rejected' : 'unfinished']++;
    const choice = parse(a.choice_json);
    const readiness = Number(a.protocol) >= 8 ? choice?.entryReadiness?.status : undefined;
    g.readiness[['ready','waiting','unknown'].includes(readiness) ? readiness : 'unavailable']++;
    if (typeof choice?.confidence === 'number' && Number.isFinite(choice.confidence) && choice.confidence >= 0 && choice.confidence <= 1) {
      g.confidenceSamples++; g.confidenceSum += choice.confidence;
    }
  }
  const filters = new Map<string, any>();
  const seen = new Set<string>();
  let invalidEvaluations = 0, supersededEvaluations = 0;
  // Caller supplies newest first; remove only the policy suffix, retaining config/bar scope.
  for (const e of evaluations) {
    const base = String(e.id).replace(/:policy:[a-f0-9]{16}$/, '');
    if (seen.has(base)) { supersededEvaluations++; continue; }
    seen.add(base);
    const p = parse(e.payload), s = p?.selector;
    if (!s || !['ai','fallback_rules','fallback_pause'].includes(s.source) ||
      !Number.isSafeInteger(p.ruleSignals) || !Number.isSafeInteger(p.signals) ||
      p.ruleSignals < 0 || p.signals < 0 || p.signals > p.ruleSignals) { invalidEvaluations++; continue; }
    const identity = {environment:p.selectionEnvironment || 'legacy_unknown', execution:e.execution,
      marketSource:p.selectionMarketSource || p.aiMarketChange?.current?.source || 'legacy_unknown',
      minConfidence:threshold(p.config?.aiMinConfidence), provider:e.selection_provider || null, endpointHash:e.selection_endpoint_hash || null,
      source:s.source, model:s.model || null, protocol:s.protocol || null, ruleProfile:s.ruleProfile || 'standard'};
    const key = JSON.stringify(identity);
    if (!filters.has(key)) filters.set(key, {...identity, evaluations:0, withRuleSignals:0, ruleSignals:0, retainedSignals:0, filteredSignals:0, blockedAfterSelection:0});
    const g = filters.get(key); g.evaluations++; if(p.ruleSignals > 0) g.withRuleSignals++;
    g.ruleSignals += p.ruleSignals; g.retainedSignals += p.signals; g.filteredSignals += p.ruleSignals-p.signals;
    if(e.status === 'blocked') g.blockedAfterSelection++;
  }
  return {windowAttempts:attempts.length, windowEvaluations:evaluations.length, invalidEvaluations, supersededEvaluations,
    calls:[...calls.values()].map(({confidenceSum,...g}) => ({...g,
      adoptionRate:g.attempts ? g.adopted/g.attempts : null,
      meanConfidence:g.confidenceSamples ? confidenceSum/g.confidenceSamples : null})),
    filters:[...filters.values()].map(g => ({...g, filterRate:g.ruleSignals ? g.filteredSignals/g.ruleSignals : null})),
    limitations:[
      '最近 500 次调用与最近 500 条扫描记录为独立窗口；采纳率分母包括失败、待确认及未完成调用。无选择证据的扫描单独计为不可归属。',
      '同一评估 ID 的策略刷新只保留窗口内最后版本；不同配置或周期仍分别计数。',
      '筛选数是规则候选被策略/方向过滤的次数，不是唯一订单数；保留候选仍须通过冲突检查和全部执行风控。',
      '旧记录没有成熟度或账户环境时标为未知；不把缺失数据当作未成熟。',
      '采纳与筛选按门槛、行情来源分别统计；供应商归属缺失的筛选记录单独分组，不与已关联记录混合。',
      '规则基线使用当次规则档位；筛掉的候选没有成交反事实，不能由采纳率或筛选率推断收益改善。']};
}
