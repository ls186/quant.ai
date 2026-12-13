import { validateQuantConfig } from './strategies';
import { minuteScalpCostProfile } from './minuteScalp';

/** Opt-in testnet adjustment. Tighten the accepted book; never discount fees or expand risk budgets. */
export function minuteScalpTestnetProfile(input: unknown) {
  const before = validateQuantConfig(input, {allowInfeasibleSaved:true});
  if (before.mode !== 'multi' || before.execution !== 'testnet' || before.timeframe !== '1m' ||
      before.strategies.length !== 1 || before.strategies[0] !== 'minute_scalp')
    throw new Error('仅可调整已启用的测试网分钟剥头皮配置');
  const config = validateQuantConfig({...before,
    maxSpreadBps: Math.min(before.maxSpreadBps, 3),
    minDepthUsdt: Math.max(before.minDepthUsdt, 100000),
  });
  const cost = minuteScalpCostProfile(config);
  if (!cost.feasible) throw new Error(`${cost.reason}；保留原费用和风控，不自动降低门槛`);
  return {config, cost, changes: (['maxSpreadBps', 'minDepthUsdt'] as const)
    .filter(key => before[key] !== config[key]).map(key => ({key, before: before[key], after: config[key]}))};
}
