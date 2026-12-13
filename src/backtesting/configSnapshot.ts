import { AsyncLocalStorage } from "node:async_hooks";
import { getStrategyParams } from "../strategies";
import type { StrategyParams, TradingStrategy } from "../strategies/types";

// Explicit allowlist: never persist credentials or arbitrary environment variables.
export const BACKTEST_ENV_KEYS = [
  "AI_MODEL_NAME",
  "BACKTEST_RESEARCH_ENABLED",
  "BACKTEST_RESEARCH_MAX_CANDIDATES",
  "BACKTEST_RESEARCH_MAX_TOKENS",
  "BACKTEST_RESEARCH_TIMEOUT_MS",
  "BACKTEST_EXECUTION_STRESS_ENABLED",
  "BACKTEST_STRESS_SEED",
  "BACKTEST_STRESS_ITERATIONS",
  "BACKTEST_STRESS_BLOCK_HOURS",
  "BACKTEST_FUNDING_HISTORY_FETCH_ENABLED",
  "BACKTEST_FUNDING_INTERVAL_HOURS",
  "BACKTEST_LLM_MAX_TOKENS",
  "BACKTEST_LLM_MODEL",
  "BACKTEST_LLM_TEMPERATURE",
  "BACKTEST_LLM_TIMEOUT_MS",
  "BACKTEST_PROPOSAL_LLM_MAX_TOKENS",
  "BACKTEST_PROPOSAL_LLM_TEMPERATURE",
  "BACKTEST_PROPOSAL_LLM_TIMEOUT_MS",
  "BACKTEST_SIMULATE_DYNAMIC_REDUCE",
  "BACKTEST_SIMULATE_PARTIAL_PROFIT",
  "BACKTEST_SIMULATE_PYRAMID_ADD",
  "BACKTEST_SIMULATE_STOP_LOSS",
  "BACKTEST_SIMULATE_TRAILING_STOP",
  "BACKTEST_SLIPPAGE_PERCENT",
  "INITIAL_BALANCE",
  "INTELLIGENT_BACKTEST_BLOCK_DATA_GAPS",
  "INTELLIGENT_BACKTEST_BLOCK_LOW_FUNDING_COVERAGE",
  "INTELLIGENT_BACKTEST_BLOCK_MONTE_CARLO",
  "INTELLIGENT_BACKTEST_BLOCK_STALE_DATA",
  "INTELLIGENT_BACKTEST_FINAL_HOLDOUT_FRACTION",
  "INTELLIGENT_BACKTEST_FUNDING_BACKFILL_MAX_AGE_HOURS",
  "INTELLIGENT_BACKTEST_FUNDING_COVERAGE_WARN",
  "INTELLIGENT_BACKTEST_MAX_GAPS_BLOCK",
  "INTELLIGENT_BACKTEST_MAX_GAP_HOURS_BLOCK",
  "INTELLIGENT_BACKTEST_MAX_GRID_SEEDS",
  "INTELLIGENT_BACKTEST_MONTE_CARLO_ITERATIONS",
  "INTELLIGENT_BACKTEST_MONTE_CARLO_MAX_LOSS_PROBABILITY",
  "INTELLIGENT_BACKTEST_MONTE_CARLO_MAX_P90_DRAWDOWN_PCT",
  "INTELLIGENT_BACKTEST_MONTE_CARLO_MIN_P10_RETURN_PCT",
  "INTELLIGENT_BACKTEST_MONTE_CARLO_MIN_TRADES",
  "INTELLIGENT_BACKTEST_PERF_WARN_MS",
  "INTELLIGENT_BACKTEST_SLIPPAGE_PERCENT",
  "INTELLIGENT_BACKTEST_STAGE_WARN_MS",
  "INTELLIGENT_BACKTEST_STALE_HOURS_BLOCK",
  "INTELLIGENT_BACKTEST_WALK_FORWARD_CANDIDATES",
  "INTELLIGENT_BACKTEST_WALK_FORWARD_FOLDS",
  "MAX_LEVERAGE",
  "MAX_POSITIONS",
  "SCANNER_AUTO_MAX_POSITIONS_PER_SYMBOL",
  "TRADING_STRATEGY"
] as const;
export interface ResolvedBacktestConfig {
  version: 1;
  environment: Record<string, string | null>;
  strategyParams: StrategyParams;
}
const snapshots = new AsyncLocalStorage<ResolvedBacktestConfig>();
export function captureBacktestConfig(): ResolvedBacktestConfig {
  const environment = Object.fromEntries(BACKTEST_ENV_KEYS.map(key => [key, process.env[key] ?? null]));
  const strategy = (environment.TRADING_STRATEGY || 'balanced') as TradingStrategy;
  const leverage = Number.parseInt(environment.MAX_LEVERAGE || '15', 10) || 15;
  return { version: 1, environment, strategyParams: structuredClone(getStrategyParams(strategy, leverage)) };
}
export function getBacktestSnapshot(): ResolvedBacktestConfig {
  return structuredClone(snapshots.getStore() || captureBacktestConfig());
}
export function getBacktestStrategyParams(): StrategyParams {
  return structuredClone((snapshots.getStore() || captureBacktestConfig()).strategyParams);
}
export function withBacktestConfigSnapshot<T>(run: () => T, supplied?: ResolvedBacktestConfig): T {
  if (!supplied && snapshots.getStore()) return run();
  const snapshot = structuredClone(supplied || captureBacktestConfig());
  if (snapshot.version !== 1 || !snapshot.strategyParams || !snapshot.environment) throw new Error('回测配置快照无效');
  return snapshots.run(snapshot, run);
}
export function getBacktestEnv(key: string): string | undefined {
  const snapshot = snapshots.getStore();
  return snapshot ? snapshot.environment[key] ?? undefined : process.env[key];
}
