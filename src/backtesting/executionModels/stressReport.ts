import { getBacktestEnv } from '../configSnapshot';
import { identityHash } from '../experimentIdentity';
import type { BacktestInput, BacktestResult, OhlcvCandle } from '../intelligentBacktest';
import type { LedgerEvent } from '../backtestArtifacts';

export const STRESS_MODEL_VERSION = 'locked-ledger-stress-v1';
export interface ExecutionEvidence {
  source: string;
  funding?: { start: number; end: number; complete: boolean; events: Array<{ timestamp: number; rate: number; markPrice: number }> };
  fine?: { timeframeMinutes: number; candles: OhlcvCandle[] };
  rules?: { effectiveFrom: number; effectiveTo: number; quantityStep: number; minNotional: number; historical: boolean };
}
export function freezeStressPolicy() {
  const integer = (key: string, fallback: number, min: number, max: number) => {
    const n = Number(getBacktestEnv(key) ?? fallback);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${key} 无效`);
    return n;
  };
  return { version: STRESS_MODEL_VERSION, enabled: getBacktestEnv('BACKTEST_EXECUTION_STRESS_ENABLED') === 'true',
    seed: integer('BACKTEST_STRESS_SEED', 20261018, 1, 2147483647), iterations: integer('BACKTEST_STRESS_ITERATIONS', 200, 50, 1000),
    blockHours: integer('BACKTEST_STRESS_BLOCK_HOURS', 24, 1, 168),
    scenarios: [{ name: '固定基线', feeMultiplier: 1, extraSlippageBps: 0 }, { name: '费用与滑点加压', feeMultiplier: 2, extraSlippageBps: 10 }, { name: '极端成本', feeMultiplier: 3, extraSlippageBps: 30 }],
    orderAssumptions: { fillFraction: .5, rejectionProbability: .05, entryLatencyMs: 1000 },
    fineExitAssumptions: { stopPercent: 1, takePercent: 2, sameBar: 'stop_first', gaps: 'open_price' },
    source: '冻结的研究压力假设，非交易所成交校准', gateEffect: 'none' };
}
export function seededRandom(seed: number) { let state = seed >>> 0; return () => { state = (Math.imul(1664525, state) + 1013904223) >>> 0; return state / 4294967296; }; }
export function quantizeQuantity(quantity: number, step: number): number {
  if (!Number.isFinite(quantity) || !Number.isFinite(step) || quantity < 0 || step <= 0) throw new Error('数量或步长无效');
  return Math.floor(quantity / step + 1e-10) * step;
}
/** Funding settles before fills at exactly the same timestamp. Rates must be actual settlement events. */
export function settledFunding(events: LedgerEvent[], direction: 'long' | 'short', settlements: NonNullable<ExecutionEvidence['funding']>['events']) {
  let total = 0;
  for (const settlement of settlements) {
    const quantity = events.filter(event => event.timestamp < settlement.timestamp).reduce((sum, event) => sum + event.quantityDelta, 0);
    total += Math.max(0, quantity) * settlement.markPrice * settlement.rate * (direction === 'long' ? 1 : -1);
  }
  return total;
}
/** Conservative OHLC conflict policy; gaps execute at the observed open, never at an unreachable stop. */
export function fineBarExit(candle: OhlcvCandle, direction: 'long' | 'short', stop: number, take: number) {
  if (direction === 'long') {
    if (candle.open <= stop) return { price: candle.open, reason: 'stop_gap' };
    if (candle.open >= take) return { price: candle.open, reason: 'take_gap' };
    if (candle.low <= stop) return { price: stop, reason: candle.high >= take ? 'conflict_stop_first' : 'stop' };
    if (candle.high >= take) return { price: take, reason: 'take' };
  } else {
    if (candle.open >= stop) return { price: candle.open, reason: 'stop_gap' };
    if (candle.open <= take) return { price: candle.open, reason: 'take_gap' };
    if (candle.high >= stop) return { price: stop, reason: candle.low <= take ? 'conflict_stop_first' : 'stop' };
    if (candle.low <= take) return { price: take, reason: 'take' };
  }
  return null;
}
function pathStats(values: number[], initial: number) {
  let equity = initial, peak = initial, drawdown = 0;
  for (const value of values) { equity += value; peak = Math.max(peak, equity); drawdown = Math.max(drawdown, (peak - equity) / peak * 100); }
  return { returnPct: (equity / initial - 1) * 100, maxDrawdownPct: drawdown };
}
export function resampling(values: number[], timestamps: number[], initial: number, policy: ReturnType<typeof freezeStressPolicy>) {
  const random = seededRandom(policy.seed), blocks = new Map<number, number[]>(), width = policy.blockHours * 3600000;
  // Empty clock blocks are retained: an inactive interval is not a winning trade.
  const origin = Math.floor(Math.min(...timestamps) / width) * width;
  for (let i = 0; i < values.length; i++) { const bucket = Math.floor((timestamps[i] - origin) / width); blocks.set(bucket, [...(blocks.get(bucket) || []), values[i]]); }
  const count = values.length ? Math.floor((Math.max(...timestamps) - origin) / width) + 1 : 0;
  if (!values.length || count > 100000) return { status: 'insufficient', reason: '无交易或时间跨度超限' };
  const run = (mode: 'trade' | 'time_block') => {
    const stats = Array.from({ length: policy.iterations }, () => {
      const sampled: number[] = [];
      if (mode === 'trade') for (let i = 0; i < values.length; i++) sampled.push(values[Math.floor(random() * values.length)]);
      else for (let i = 0; i < count; i++) sampled.push((blocks.get(Math.floor(random() * count)) || []).reduce((a, b) => a + b, 0));
      return pathStats(sampled, initial);
    });
    const returns = stats.map(s => s.returnPct).sort((a,b) => a-b), dd = stats.map(s => s.maxDrawdownPct).sort((a,b) => a-b);
    return { p10ReturnPct: returns[Math.floor((returns.length-1)*.1)], p90DrawdownPct: dd[Math.floor((dd.length-1)*.9)], lossProbability: returns.filter(v=>v<0).length/returns.length };
  };
  return { status: 'complete', seed: policy.seed, iterations: policy.iterations, blockHours: policy.blockHours, blocks: count,
    trade: run('trade'), timeBlock: run('time_block'), consecutiveLoss: pathStats([...values.filter(v=>v<0),...values.filter(v=>v>=0)],initial),
    assumptions: '固定资金逐笔重采样；时间块按 UTC 固定小时聚合含空块；连续亏损将全部亏损集中前置。非置信保证，不修改质量门槛。' };
}
function validateEvidence(evidence: ExecutionEvidence | undefined) {
  if (!evidence) return;
  if (!evidence.source?.trim()) throw new Error('执行证据缺少来源');
  const f = evidence.funding;
  if (f && typeof f.complete !== 'boolean') throw new Error('结算覆盖声明必须为布尔值');
  if (f && (![f.start,f.end].every(Number.isFinite) || !(f.end > f.start) || f.events.some((e,i)=>!Number.isFinite(e.timestamp)||!Number.isFinite(e.rate)||!Number.isFinite(e.markPrice)||!(e.markPrice>0)||e.timestamp<f.start||e.timestamp>=f.end||(i>0&&e.timestamp<=f.events[i-1].timestamp)))) throw new Error('结算事件无效、重复或乱序');
  const r = evidence.rules;
  if (r && typeof r.historical !== 'boolean') throw new Error('历史合约规则声明必须为布尔值');
  if (r && (![r.effectiveFrom,r.effectiveTo].every(Number.isFinite)||!(r.effectiveTo > r.effectiveFrom)||!Number.isFinite(r.quantityStep)||r.quantityStep<=0||!Number.isFinite(r.minNotional)||r.minNotional<0)) throw new Error('合约规则无效');
  const fine = evidence.fine;
  if (fine && (!Number.isFinite(fine.timeframeMinutes)||!(fine.timeframeMinutes>0)||fine.candles.some((c,i)=>![c.timestamp,c.open,c.high,c.low,c.close].every(Number.isFinite)||c.low<=0||c.high<Math.max(c.open,c.close)||c.low>Math.min(c.open,c.close)||(i>0&&c.timestamp<=fine.candles[i-1].timestamp)))) throw new Error('细周期行情无效');
}
export function buildStressReport(input: BacktestInput, result: BacktestResult, stage: string, initialBalance: number) {
  const policy = input.stressPolicy || freezeStressPolicy();
  const header = { version: STRESS_MODEL_VERSION, stage, policy, policyHash: identityHash(policy), evidenceHash: identityHash(input.executionEvidence || null), gateEffect: 'none', liquidation: 'not_simulated', priceSource: 'OHLCV，非盘口成交或强平模型' };
  if (!policy.enabled) return { ...header, status: 'disabled', reason: '可选执行压力报告默认关闭' };
  const trades = result.ledger;
  if (!trades) return { ...header, status: 'unavailable', reason: '无完整账本' };
  try { validateEvidence(input.executionEvidence); } catch (error) { return { ...header, status: 'invalid_evidence', reason: String(error) }; }
  const evidence = input.executionEvidence, funding = evidence?.funding;
  const start = input.evaluationStartTime ?? input.candles[0]?.timestamp ?? 0, end = (input.candles.at(-1)?.timestamp ?? 0) + input.timeframeMinutes*60000;
  const fundingCovered = !!funding?.complete && funding.start <= start && funding.end >= end;
  const ordered = [...trades].sort((a,b)=>Date.parse(a.exitTime)-Date.parse(b.exitTime));
  const scenarios = policy.scenarios.map(scenario => {
    const pnls = ordered.map(t => t.netPnlUsdt - t.events.reduce((sum,e)=>sum + e.feeUsdt*(scenario.feeMultiplier-1) + Math.abs(e.quantityDelta)*(e.price||0)*scenario.extraSlippageBps/10000,0));
    return { ...scenario, ...pathStats(pnls, initialBalance), netPnlUsdt: pnls.reduce((a,b)=>a+b,0), source: policy.source };
  });
  const exactFunding = fundingCovered ? ordered.map(t=>settledFunding(t.events,t.direction,funding!.events)) : null;
  const fundingReport = exactFunding ? { status: 'provided_settlements', source: evidence!.source, settlementCount: funding!.events.length,
    fundingUsdt: exactFunding.reduce((a,b)=>a+b,0), netPnlUsdt: ordered.reduce((sum,t,i)=>sum+t.netPnlUsdt+t.events.reduce((s,e)=>s+e.fundingUsdt,0)-exactFunding[i],0), boundary: '结算先于同毫秒成交；开仓时刻不付费，平仓时刻持仓付费；以提供的标记价计算' } : { status: 'missing', reason: '缺少覆盖本阶段的完整实际结算事件，未用零费用替代' };
  const fine = evidence?.fine, rules = evidence?.rules, random = seededRandom(policy.seed);
  const execution = { status: 'missing' as string, source: evidence?.source || '未提供', trades: 0, rejected: 0, partialFills: 0, conflicts: 0, gaps: 0, missingWindows: 0, residualQuantity: 0, netPnlUsdt: 0, ruleEvidence: rules?.historical ? 'caller_declared_historical' : 'approximation', reason: '需要覆盖时段的细周期行情和有效合约规则' };
  if (fine && rules && fine.timeframeMinutes < input.timeframeMinutes) {
    execution.status = 'hypothetical_locked_entry_replay';
    execution.reason = '锁定入场意图，独立固定止损止盈压力场景；不复现原动态退出、加仓、资金费或组合资金竞争。入场延迟取后续细周期开盘，部分成交与拒单按固定假设，残仓按期末收盘盯市；未额外模拟盘口滑点或退出延迟，不是更精确的原策略收益。';
    const stepMs = fine.timeframeMinutes*60000;
    for (const t of ordered) {
      const entry = Date.parse(t.entryTime), exit = Date.parse(t.exitTime);
      const bars = fine.candles.filter(c=>c.timestamp>=entry && c.timestamp+stepMs<=exit);
      if (rules.effectiveFrom>entry||rules.effectiveTo<exit||!bars.length||bars[0].timestamp!==entry||bars.at(-1)!.timestamp+stepMs!==exit||bars.some((b,i)=>i>0&&b.timestamp-bars[i-1].timestamp!==stepMs)) { execution.missingWindows++; continue; }
      const fillBar = bars.find(c=>c.timestamp>=entry+policy.orderAssumptions.entryLatencyMs);
      if (!fillBar) { execution.missingWindows++; continue; }
      const quantity = quantizeQuantity(t.quantity*policy.orderAssumptions.fillFraction,rules.quantityStep);
      if (quantity<=0||quantity*fillBar.open<rules.minNotional||random()<policy.orderAssumptions.rejectionProbability) { execution.rejected++; continue; }
      execution.partialFills++; execution.trades++;
      const sign=t.direction==='long'?1:-1, stop=fillBar.open*(1-sign*policy.fineExitAssumptions.stopPercent/100), take=fillBar.open*(1+sign*policy.fineExitAssumptions.takePercent/100);
      let close=bars.at(-1)!.close;
      for (const bar of bars.filter(b=>b.timestamp>=fillBar.timestamp)) { const hit=fineBarExit(bar,t.direction,stop,take); if(hit){ close=hit.price; if(hit.reason==='conflict_stop_first')execution.conflicts++; if(hit.reason.endsWith('_gap'))execution.gaps++; break; } }
      execution.netPnlUsdt += sign*(close-fillBar.open)*quantity - (close+fillBar.open)*quantity*input.feeRate;
      // Fill fraction applies at both ends; remaining inventory is marked to the final visible close.
      let closeQuantity = quantizeQuantity(quantity*policy.orderAssumptions.fillFraction,rules.quantityStep);
      if (closeQuantity*close<rules.minNotional || random()<policy.orderAssumptions.rejectionProbability) { closeQuantity=0; execution.rejected++; }
      const residual = quantity-closeQuantity;
      execution.residualQuantity += residual;
      execution.netPnlUsdt += sign*(bars.at(-1)!.close-close)*residual + close*residual*input.feeRate;
    }
    if(execution.missingWindows) execution.status='partial_coverage';
  }
  return { ...header, status: 'complete', baselineUnchanged: true, scenarios, funding: fundingReport, execution,
    statistics: resampling(ordered.map(t=>t.netPnlUsdt),ordered.map(t=>Date.parse(t.exitTime)),initialBalance,policy),
    warnings: ['滑点已含在基线成交价中，只扣额外压力滑点；结算替换原近似资金费，不重复扣减。','压力回撤为已实现／重采样路径，不代替基线逐根盯市回撤。','未模拟标记价格维持保证金强平；高杠杆结果不能视为可实盘收益。'] };
}
