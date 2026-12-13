import { randomUUID } from 'node:crypto';
import { persistBacktestArtifact, type ArtifactRef } from './backtestArtifacts';
import { experimentDb, reserveHoldout, finishHoldout, registerBacktestProtocol, observeResearchInterval } from './experimentStore';
import { getBacktestEnv } from "./configSnapshot";
import type {
  BacktestInput, BacktestResult, BacktestOosValidation, BacktestWalkForwardValidation,
  BacktestWalkForwardFold, OhlcvCandle,
} from './intelligentBacktest';

export interface StrictValidationProtocol {
  mode: 'strict_walk_forward';
  selectionPolicy: 'train_only_grid';
  holdoutFraction: number;
  developmentCandles: number;
  holdoutCandles: number;
  developmentEndTime: string;
  holdoutStartTime: string;
  holdoutEndTime: string;
  lockedProposalName: string;
  holdoutEvaluations: number;
  externalSummariesExcluded: true;
  aiSelectionExcluded: true;
}

export interface TrainingSearchResult {
  candidates: BacktestResult[];
  selected: BacktestResult;
  proposalCount: number;
  evaluationCount: number;
}

export interface WalkForwardSlice {
  index: number;
  train: OhlcvCandle[];
  test: OhlcvCandle[];
}

export interface StrictValidationDependencies {
  search(input: BacktestInput): Promise<TrainingSearchResult>;
  evaluate(input: BacktestInput, proposal: BacktestResult['proposal']): Promise<BacktestResult>;
  slices(input: BacktestInput): { enabled: boolean; skippedReason?: string; folds: WalkForwardSlice[] };
  validationInput(input: BacktestInput, train: OhlcvCandle[], test: OhlcvCandle[]): BacktestInput;
  fold(slice: WalkForwardSlice, metrics: BacktestResult['metrics'], trainScore: number, input: BacktestInput): BacktestWalkForwardFold;
  summarize(folds: BacktestWalkForwardFold[], input: BacktestInput, reason?: string): BacktestWalkForwardValidation;
  score(metrics: BacktestResult['metrics']): number;
  oos(train: BacktestResult, test: BacktestResult, input: BacktestInput): NonNullable<BacktestResult['oosValidation']>;
  progress(input: BacktestInput, update: { phase: string; percent: number; message: string }): Promise<void>;
}

export function resolveFinalHoldoutFraction(): number {
  const value = Number(getBacktestEnv("INTELLIGENT_BACKTEST_FINAL_HOLDOUT_FRACTION") || '0.2');
  if (!Number.isFinite(value) || value < 0.1 || value > 0.4) {
    throw new Error('最终留出比例必须在 0.1–0.4 之间');
  }
  return value;
}

/** Cut primary AND auxiliary data at the last available close before selecting parameters. */
export function pastOnlyInput(input: BacktestInput, candles: OhlcvCandle[]): BacktestInput {
  const cutoff = (candles.at(-1)?.timestamp ?? -Infinity) + input.timeframeMinutes * 60_000;
  const auxiliary: Record<string, OhlcvCandle[]> = {};
  for (const [key, data] of Object.entries(input.multiTimeframeCandles || {})) {
    const match = /^(\d+)(m|h|d)$/.exec(key);
    if (!match) throw new Error(`无法确定辅助周期的收盘时间：${key}`);
    const minutes = Number(match[1]) * (match[2] === 'd' ? 1440 : match[2] === 'h' ? 60 : 1);
    auxiliary[key] = data.filter(c => c.timestamp + minutes * 60_000 <= cutoff);
  }
  return {
    ...input, candles, multiTimeframeCandles: auxiliary, evaluationStartTime: undefined,
    livePerformance: undefined, forwardCalibration: undefined, signalReflection: undefined,
    useLlm: false, generateAiProposals: false, apply: false,
  };
}

/** The holdout is not passed to search, fold planning, or fold summaries. Never retry a loser on it. */
export async function runStrictWalkForward(input: BacktestInput, deps: StrictValidationDependencies) {
  input = { ...input, experimentId: input.experimentId || randomUUID() };
  const artifacts: ArtifactRef[] = [];
  const holdoutFraction = resolveFinalHoldoutFraction();
  const splitIndex = Math.floor(input.candles.length * (1 - holdoutFraction));
  const development = input.candles.slice(0, splitIndex);
  const holdout = input.candles.slice(splitIndex);
  if (development.length < 200 || holdout.length <= input.horizonBars) {
    throw new Error('严格前进验证数据不足：开发集至少 200 根，最终留出集必须覆盖退出窗口；请补充历史数据');
  }
  const developmentInput = pastOnlyInput(input, development);
  await observeResearchInterval(input.experimentId!, input.symbol, development[0].timestamp, holdout[0].timestamp, 'development');
  const plan = deps.slices(developmentInput);
  const experimentId = input.experimentId || randomUUID();
  await registerBacktestProtocol(experimentId, {
    symbol: input.symbol, timeframeMinutes: input.timeframeMinutes, holdoutFraction,
    start: holdout[0].timestamp, end: holdout.at(-1)!.timestamp + input.timeframeMinutes * 60000,
    selectionPolicy: 'train_only_grid', folds: plan.folds.map(slice => ({
      index: slice.index, trainEnd: slice.train.at(-1)?.timestamp,
      testStart: slice.test[0]?.timestamp, testEnd: slice.test.at(-1)?.timestamp,
    })),
  });
  const folds: BacktestWalkForwardFold[] = [];
  let proposalCount = 0;
  let evaluationCount = 0;
  for (const slice of plan.folds) {
    await deps.progress(input, {
      phase: 'walk_forward_training', percent: 25 + Math.floor(40 * folds.length / plan.folds.length),
      message: `第 ${slice.index}/${plan.folds.length} 折：仅使用过去 ${slice.train.length} 根K线重新选参`,
    });
    // Recreate the entire search from that fold's past, not from finalists selected with later data.
    const training = await deps.search(pastOnlyInput(developmentInput, slice.train));
    proposalCount += training.proposalCount;
    evaluationCount += training.evaluationCount;
    if (training.selected.metrics.trades < Math.max(1, input.minTrades)) {
      const fold = deps.fold(slice, Object.fromEntries(Object.entries(training.selected.metrics).filter(([, value]) => typeof value === 'number').map(([key]) => [key, 0])) as unknown as BacktestResult['metrics'], 0, input);
      folds.push({ ...fold, selectionSkipped: true, passed: false,
        trainingMetrics: training.selected.metrics, searchedProposals: training.proposalCount,
        trainingEvaluations: training.evaluationCount,
        reasons: [`训练交易样本不足：${training.selected.metrics.trades} < ${Math.max(1, input.minTrades)}；未选参，未评估测试集`] });
      continue;
    }
    const lockedProposal = structuredClone(training.selected.proposal);
    const testInput = deps.validationInput(
      pastOnlyInput(developmentInput, [...slice.train, ...slice.test]), slice.train, slice.test,
    );
    const tested = await deps.evaluate(testInput, lockedProposal);
    tested.searchCandidates = training.selected.searchCandidates;
    const artifact = await persistBacktestArtifact(testInput, tested, 'fold', slice.index);
    if (artifact) artifacts.push(artifact);
    const fold = deps.fold(slice, tested.metrics, deps.score(training.selected.metrics), input);
    folds.push({
      ...fold, selectedProposal: lockedProposal, trainingMetrics: training.selected.metrics,
      searchedProposals: training.proposalCount, trainingEvaluations: training.evaluationCount,
    });
  }
  const walk = deps.summarize(folds, input, plan.skippedReason);
  walk.mode = 'reoptimized';
  if (!plan.enabled) {
    walk.stable = false;
    walk.reasons = [plan.skippedReason || '无法完成至少两折前进验证'];
  }

  await deps.progress(input, { phase: 'final_training', percent: 70, message: '前进验证完成，仅使用开发集重新选参并锁定最终方案' });
  // The same selection rule is rerun on all development data. Fold test outcomes do not rank finalists.
  const finalTraining = await deps.search(developmentInput);
  proposalCount += finalTraining.proposalCount;
  evaluationCount += finalTraining.evaluationCount;
  for (const candidate of finalTraining.candidates) candidate.validationStatus = 'training_only';
  if (finalTraining.selected.metrics.trades < Math.max(1, input.minTrades)) {
    throw new Error(`开发集交易样本不足：${finalTraining.selected.metrics.trades} < ${Math.max(1, input.minTrades)}；未锁定方案，最终留出集未评估`);
  }
  const selected = finalTraining.selected;
  selected.proposal = structuredClone(selected.proposal);
  selected.validationStatus = 'final_locked';
  selected.walkForwardValidation = walk;
  const developmentArtifact = await persistBacktestArtifact(developmentInput, selected, 'development');
  if (developmentArtifact) artifacts.push(developmentArtifact);
  await deps.progress(input, { phase: 'final_holdout', percent: 85, message: '方案已锁定，独立最终留出集只评估一次；不重排、不替换候选' });
  const holdoutInput = deps.validationInput(pastOnlyInput(input, input.candles), development, holdout);
  const db = experimentDb();
  let heldOut: BacktestResult;
  let evidence;
  try {
    const reservation = await reserveHoldout(db, {
      experimentId,
      // Conservative across exchange, timeframe and strategy changes; no filename/hash bypass.
      scope: input.symbol.replace(/[^a-z0-9]/gi, '').toUpperCase(),
      start: holdout[0].timestamp, end: holdout.at(-1)!.timestamp + input.timeframeMinutes * 60000,
      proposal: selected.proposal,
    });
    evidence = reservation.evidence;
    heldOut = reservation.cached || await deps.evaluate(holdoutInput, selected.proposal);
    if (!reservation.cached) await finishHoldout(db, evidence.experimentId, heldOut);
  } finally { db.close(); }
  const holdoutArtifact = await persistBacktestArtifact(holdoutInput, heldOut, 'holdout');
  if (holdoutArtifact) artifacts.push(holdoutArtifact);
  selected.oosValidation = deps.oos(selected, heldOut, input);
  const oosValidation: BacktestOosValidation = {
    enabled: true, role: 'final_holdout', trainCandles: development.length, oosCandles: holdout.length,
    trainEndTime: new Date(development.at(-1)!.timestamp).toISOString(),
    oosStartTime: new Date(holdout[0].timestamp).toISOString(), selected: selected.oosValidation,
  };
  const protocol: StrictValidationProtocol = {
    mode: 'strict_walk_forward', selectionPolicy: 'train_only_grid', holdoutFraction,
    developmentCandles: development.length, holdoutCandles: holdout.length,
    developmentEndTime: oosValidation.trainEndTime!, holdoutStartTime: oosValidation.oosStartTime!,
    holdoutEndTime: new Date(holdout.at(-1)!.timestamp).toISOString(),
    lockedProposalName: selected.proposal.name, holdoutEvaluations: 1,
    externalSummariesExcluded: true, aiSelectionExcluded: true,
  };
  return { ...finalTraining, selected, walk, oosValidation, protocol, evidence, artifacts, proposalCount, evaluationCount };
}
