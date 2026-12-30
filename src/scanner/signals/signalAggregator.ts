import { shadowSymbolSideCooldown, refreshSymbolSideCooldownPolicy } from '../utils/symbolSideCooldown';
import { liveSignalCooldown, cooldownCandidate } from '../utils/durableSignalCooldown';
import { evaluateAntiChase } from '../utils/antiChase';
import { scoreReachability } from '../utils/scoreReachability';
import { AggregationEvidence } from '../utils/aggregationEvidence';
import { controlledAScore } from "../reviewGate";
import { forwardAtrCandidate, projectIndicatorCandidate } from '../utils/indicatorComparison';
import { closedMacdEvent } from '../utils/closedMacdEvent';
import { applyEntryCost, entryCostCapture } from "../utils/entryCost";
import { gradeShadow } from "../utils/gradeShadow";
import { structureEntry } from "../utils/structureEntry";
import { scannerEntry, applyEntryCap } from "../utils/scannerEntry";
import { shadowEvidenceScore } from '../utils/shadowEvidenceScore';
import { marketRiskLabels } from '../utils/marketRiskLabels';
import { independentTriggers } from '../utils/independentTriggers';
import { directionalEvidence, directionalEvidenceV2, evidenceDirection, withMaAlignmentAsBackground } from "../utils/signalEvidence";
/**
 * quant.ai - 信号聚合器
 * 将信号候选转换为最终信号，集成冲突检测和分层评分
 */
import { createClient } from "../../database/runtimeClient";
import { createLogger } from "../../utils/loggerUtils";
import { getRuntimeNumber as readRuntimeNumber, getRuntimeString as readRuntimeString } from "../../utils/runtimeConfig";
import { observeScannerPolicyRead } from '../research/scannerReplayCapture';
import { getChinaTimeISO } from "../../utils/timeUtils";
import { incMetric } from "../../utils/metrics";
import { SignalCandidate, Signal } from "../types";
import { SignalScorer } from "./signalScorer";
import { SignalDeduplicator } from "./signalDeduplicator";
import { FilterGroupManager } from "./filterGroupManager";
import type { ConflictResult } from "./filterGroupManager";
import { getSymbolTier } from "../utils/symbolTier";
import { ForwardEvaluator, type ForwardEvaluation, type ForwardEvaluationThresholds, type MarketRegime } from "./forwardEvaluator";
import { scannerEventBus } from "../utils/eventBus";
import { BlockedDecisionDedupe } from "./blockedDecisionDedupe";
import { saveForwardEvaluation } from "../utils/forwardEvaluationPersistence";
import { recordScannerGateEvent } from "../utils/gateEvents";
import { directionFromFilterMetadata, normalizeSignalDirection } from "../utils/signalDirection";
import { resolvePositionCycleCandidateContextFromMetadata } from "../utils/positionCycleSignalContext";

const logger = createLogger({ name: "signal-aggregator", level: "info" });
const dbClient = createClient({ url: process.env.DATABASE_URL || "file:./.voltagent/trading.db" });
const LIQUIDITY_FILTER_IDS = new Set(["orderbook_imbalance", "spread_quality", "depth_quality"]);
const S_GRADE_STRUCTURAL_CONFIRMATION_IDS = new Set([
  "ma_alignment",
  "breakout",
  "macd_cross",
  "trend_channel",
  "bollinger_squeeze_breakout",
  "pullback_entry_window",
  "entry_window",
]);
// These codes correspond to predicates that can block ForwardEvaluator independently.
const FORWARD_BLOCK_THRESHOLD_CODES = [
  "forward_low_liquidity",
  "forward_risk_reward_low",
  "forward_win_probability_low",
  "forward_uncertainty_high",
];
const blockedDecisionDedupe = new BlockedDecisionDedupe();
export function getBlockedDecisionDedupeStats() {
  return blockedDecisionDedupe.getStats();
}
const getRuntimeString = (key: string, def: string) => observeScannerPolicyRead(key, readRuntimeString(key, def));
const getRuntimeNumber = (key: string, def: number) => observeScannerPolicyRead(key, readRuntimeNumber(key, def));

type BlockedDecisionContext = {
  score?: number;
  grade?: "S" | "A" | "B" | "C";
  direction?: "long" | "short";
};

function applyPositionCycleMetadataFields(
  metadata: Record<string, any>,
  direction?: "long" | "short"
): Record<string, any> {
  const context = resolvePositionCycleCandidateContextFromMetadata(metadata, direction);
  metadata.positionCycleCandidateEligible = context.eligible;
  metadata.positionCycleReasonCode = context.reasonCode;
  metadata.positionCycleReason = context.reason;
  metadata._positionCycle = context;
  if (context.eligible) {
    metadata.positionCycleTargetProfile = context.targetProfile;
    metadata.timeframe = context.timeframe;
    metadata.timeframeSource = context.timeframeSource;
  } else {
    delete metadata.positionCycleTargetProfile;
    if (metadata.timeframeSource === "trend_channel" || metadata.timeframeSource === "ma_alignment") {
      delete metadata.timeframe;
      delete metadata.timeframeSource;
    }
  }
  return metadata;
}

async function recordBlockedCandidateDecision(
  candidate: SignalCandidate,
  reasonCode: string,
  reason: string,
  context: BlockedDecisionContext = {},
): Promise<void> {
  const key = `${candidate.symbol}|${reasonCode}|${reason}`;
  const now = Date.now();
  if (!blockedDecisionDedupe.accept(key, now)) return;
  const triggerPrice = Number(candidate.marketData?.price || 0) || undefined;
  const filters = candidate.filterResults
    .map((item) => item.filterId)
    .filter((filterId): filterId is string => Boolean(filterId));
  const score = Number(context.score);
  void recordScannerGateEvent({
    stage: "aggregator",
    gateId: "candidate_block",
    action: "block",
    reasonCode,
    riskFamilies: reasonCode.includes("rsi") ? ["price_extension"] : ["signal_quality"],
    originalGrade: context.grade,
    effectiveGrade: context.grade,
    symbol: candidate.symbol,
    side: context.direction,
    score: Number.isFinite(score) ? score : undefined,
    metadata: { reason, filters },
  });
  try {
    await dbClient.execute({
      sql: `INSERT INTO agent_decisions (timestamp, iteration, market_analysis, decision, actions_taken, account_value, positions_count)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [
        getChinaTimeISO(),
        0,
        JSON.stringify({
          source: "scanner:aggregator",
          symbol: candidate.symbol,
          triggerPrice,
          grade: context.grade,
          score: Number.isFinite(score) ? score : undefined,
          direction: context.direction,
          marketData: candidate.marketData,
          filters,
          signal: {
            symbol: candidate.symbol,
            timestamp: candidate.timestamp,
            triggerPrice,
            grade: context.grade,
            score: Number.isFinite(score) ? score : undefined,
            direction: context.direction,
            filters,
            marketData: candidate.marketData,
            metadata: {
              trigger_price: triggerPrice,
              finalGrade: context.grade,
              score: Number.isFinite(score) ? score : undefined,
              direction: context.direction,
            },
          },
          reasonCode,
        }),
        `Scanner 候选信号被拦截：${candidate.symbol}，${reason}`,
        JSON.stringify([{
          step: 0,
          toolName: "scannerSignalBlocker",
          input: {
            symbol: candidate.symbol,
            side: context.direction,
            triggerPrice,
            grade: context.grade,
            score: Number.isFinite(score) ? score : undefined,
          },
          output: { reasonCode, reason, triggerPrice, grade: context.grade, score: Number.isFinite(score) ? score : undefined },
          isError: false,
        }]),
        0,
        0,
      ],
    });
  } catch (error) {
    logger.warn(`记录Scanner拦截决策失败: ${String(error)}`);
  }
}

function parseForwardRegimeThresholds(
  value: string | undefined,
  fallback?: Partial<Record<MarketRegime, Partial<ForwardEvaluationThresholds>>>,
): Partial<Record<MarketRegime, Partial<ForwardEvaluationThresholds>>> | undefined {
  if (!value || !value.trim()) return fallback;
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== "object") return fallback;
    return parsed as Partial<Record<MarketRegime, Partial<ForwardEvaluationThresholds>>>;
  } catch {
    return fallback;
  }
}

/**
 * 信号聚合器配置
 */
export interface SignalAggregatorConfig {
  minGrade: "S" | "A" | "B" | "C";     // 最小信号等级
  enableConflictDetection: boolean;    // 启用冲突检测
  enableLayeredScoring: boolean;       // 启用分层评分
  conflictPenalty: number;             // Error冲突惩罚（评分乘数，0.85 = -15%）
  warningPenalty?: number;             // Warning冲突惩罚（默认不惩罚=1.0）
  penalizeEachError?: boolean;         // 每个Error冲突叠加惩罚（默认true）
  depsPenalty?: number;                // 依赖缺失惩罚（评分乘数，默认0.90）
  skipIfMissingDeps?: boolean;         // 依赖缺失是否跳过信号（默认false）
  enableIntensityPenalty?: boolean;    // 开启强度惩罚（基于分数/权重阈值）
  intensityThresholdScore?: number;    // 强度阈值-分数（默认80）
  intensityThresholdWeight?: number;   // 强度阈值-权重（默认1.0）
  errorIntensityPenalty?: number;      // Error强度惩罚乘数（默认0.95）
  warningIntensityPenalty?: number;    // Warning强度惩罚乘数（默认0.98）
  enableDynamicSeverity?: boolean;     // 开启动态严重度提升（默认true）
  dynamicSeverityScoreThreshold?: number; // 动态严重度分数阈值（默认80）
  dynamicSeverityWeightThreshold?: number; // 动态严重度权重阈值（默认1.0）
  temporalWindowMs?: number;           // 时序容忍窗口（默认60000ms）
  temporalToleranceMode?: "deescalate" | "ignore" | "none"; // 时序容忍模式（默认deescalate）
  enableSVeto?: boolean;               // 开启S级否决（默认true）
  orderbookMaxSpreadPct?: number;      // 订单簿最大允许价差（默认0.0025 = 0.25%）
  orderbookMinDepth?: number;          // 订单簿最小深度门槛（bid+ask，默认1000）
  enableForwardEvaluation?: boolean;   // 是否启用前瞻评估
  forwardHorizonMinutes?: number;       // 前瞻评估窗口
  forwardMinWinProbability?: number;    // 最小预测胜率
  forwardMinRiskReward?: number;        // 最小风险收益比
  forwardMaxUncertainty?: number;       // 最大不确定性
  forwardWaitAsBlock?: boolean;         // 等待确认是否阻止本轮信号
  forwardRegimeThresholds?: Partial<Record<MarketRegime, Partial<ForwardEvaluationThresholds>>>; // 按行情状态覆盖前瞻阈值
  onDemandIndicatorRefresh?: (item: SignalCandidate["marketData"], now?: number) => Promise<SignalCandidate["marketData"]>; // 15m整点切换瞬间对高分候选按需补拉收盘指标（通过依赖注入避免污染离线回放包）
}

/**
 * 信号聚合器
 */
export class SignalAggregator {
  private config: SignalAggregatorConfig;
  private scorer: SignalScorer;
  private deduplicator: SignalDeduplicator;
  private filterGroupManager: FilterGroupManager;
  private forwardEvaluator: ForwardEvaluator;
  private onDemandIndicatorRefresh?: (item: SignalCandidate["marketData"], now?: number) => Promise<SignalCandidate["marketData"]>;
  // 运行统计（中文注释：用于监控冲突与依赖情况）
  private stats = {
    candidatesProcessed: 0,
    signalsEmitted: 0,
    conflictErrorTotal: 0,
    conflictWarningTotal: 0,
    depsMissingTotal: 0,
    forwardBlockedTotal: 0,
    forwardWaitTotal: 0,
  };

  constructor(
    scorer: SignalScorer,
    deduplicator: SignalDeduplicator,
    config?: Partial<SignalAggregatorConfig>
  ) {
    this.scorer = scorer;
    this.deduplicator = deduplicator;
    this.filterGroupManager = new FilterGroupManager();
    const { onDemandIndicatorRefresh, ...serializableConfig } = config || {};
    this.onDemandIndicatorRefresh = onDemandIndicatorRefresh;
    this.config = {
      minGrade: "B",
      enableConflictDetection: true,      // 中文注释：默认启用冲突检测
      enableLayeredScoring: true,         // 中文注释：启用分层评分以提升覆盖度要求
      conflictPenalty: 0.85,
      warningPenalty: 1.0,                // 中文注释：Warning默认不惩罚
      penalizeEachError: true,            // 中文注释：多个Error按次叠加
      depsPenalty: 0.9,                   // 中文注释：依赖缺失惩罚-10%
      skipIfMissingDeps: false,           // 中文注释：缺失依赖按评分惩罚处理
      enableIntensityPenalty: true,       // 中文注释：默认开启强度惩罚
      intensityThresholdScore: 80,
      intensityThresholdWeight: 1.0,
      errorIntensityPenalty: 0.95,
      warningIntensityPenalty: 0.98,
      enableDynamicSeverity: true,
      dynamicSeverityScoreThreshold: 80,
      dynamicSeverityWeightThreshold: 1.0,
      temporalWindowMs: 60000,
      temporalToleranceMode: "deescalate",
      enableSVeto: true,
      orderbookMaxSpreadPct: 0.02,
      orderbookMinDepth: 1000,
      enableForwardEvaluation: true,
      forwardHorizonMinutes: 30,
      forwardMinWinProbability: 0.56,
      forwardMinRiskReward: 1.15,
      forwardMaxUncertainty: 0.72,
      forwardWaitAsBlock: false,
      forwardRegimeThresholds: {},
      ...serializableConfig,
    };
    this.forwardEvaluator = this.createForwardEvaluator();

    logger.info("Signal Aggregator 初始化", this.config);
  }

  /**
   * 生成信号
   * @param candidates 信号候选数组
   * @returns 最终信号数组
   */
  async generateSignals(candidates: SignalCandidate[], controlledA = false): Promise<Signal[]> {
    const signals: Signal[] = [];
    this.stats.candidatesProcessed += candidates.length;
    // 中文注释：收集“覆盖度不足（缺少信号层）”的符号，统一合并日志，避免刷屏
    const insufficientCoverageSymbols: string[] = [];

    const maAlignmentBackgroundOnly = process.env.SCANNER_MA_ALIGNMENT_BACKGROUND_ONLY === "true";
    let onDemandIndicatorRefreshes = 0;
    const MAX_ON_DEMAND_INDICATOR_REFRESHES_PER_BATCH = 4;
    for (const observedCandidate of candidates) {
      const originalCandidate = maAlignmentBackgroundOnly && observedCandidate.marketData.assetClass !== "tokenized_equity_spot"
        ? { ...observedCandidate, filterResults: withMaAlignmentAsBackground(observedCandidate.filterResults) }
        : observedCandidate;
      let gradePass: Record<string, unknown> | undefined;
      const trace = new AggregationEvidence();
      const observationSignalId = this.generateSignalId(originalCandidate);
      const indicatorComparison: Record<string, unknown> = {
        protocol: 1, variant: "closed-indicator-consumers-v1", scope: "consumer_only",
        antiChase: { status: "not_evaluated", reason: "upstream_not_passed" },
        forward: { status: "not_evaluated", reason: "upstream_not_passed" },
      };
      try {
      trace.enter("direction");
      const legacyEvidence = directionalEvidence(originalCandidate.filterResults);
      const v2 = directionalEvidenceV2(originalCandidate.filterResults);
      const v2Summary={...v2,usable:undefined};
      const directionMode = await getRuntimeString('SCANNER_DIRECTION_EVIDENCE_MODE', process.env.SCANNER_DIRECTION_EVIDENCE_MODE || 'shadow');
      const evidence = directionMode === 'v2' ? {...legacyEvidence,...v2} : legacyEvidence;
      const penalty = Math.max(0,Math.min(1,await getRuntimeNumber('SCANNER_COUNTER_TREND_PENALTY',Number(process.env.SCANNER_COUNTER_TREND_PENALTY ?? 0.85))));
      const shadowRules: Record<string, unknown> = directionMode === 'legacy' ? {} : {directionV2:{...v2,usable:undefined,
        legacyEligible:legacyEvidence.eligible, scoreMultiplier:v2.counterTrend?penalty:1,maxGrade:v2.counterTrend?'A':'S'}};
      shadowRules.indicatorConsumers = indicatorComparison;
      // Observations only: do not alter live score, evidence, grade, or emission policy.
      try {
        shadowRules.closedMacd = closedMacdEvent(originalCandidate, Date.now());
        shadowRules.familyScore = shadowEvidenceScore(originalCandidate.filterResults);
        shadowRules.marketRiskLabels = marketRiskLabels(originalCandidate);
        shadowRules.independentStructures = independentTriggers(originalCandidate, originalCandidate.filterResults);
      } catch {
        shadowRules.researchObservation = { status: "error", reason: "shadow_observation_failed" };
      }
      const gateShadow = {price:originalCandidate.marketData.price, observedAt:originalCandidate.timestamp,
        candidateEvidence: originalCandidate.evidence,
        indicatorShadow: originalCandidate.marketData.indicatorShadow,
        scoreReachability: scoreReachability(originalCandidate.symbol, this.config.enableLayeredScoring, this.config.minGrade, originalCandidate.marketData.assetClass !== "tokenized_equity_spot"),
        source:originalCandidate.marketData.priceSource, rules:shadowRules};
      const structure = originalCandidate.marketData.assetClass === "tokenized_equity_spot" ? undefined :
        structureEntry({...originalCandidate,filterResults:evidence.conflict ? originalCandidate.filterResults : evidence.usable});
      if (structure) shadowRules.structureEntry = {...structure.rule,
        indicatorsReady:projectIndicatorCandidate(originalCandidate,originalCandidate.timestamp).status==="ready"};
      // Major-only strong-trend RSI 75->85 buffer:
      // Keep strict g2_rsi_conflict_v1 veto for all non-majors (shadow data shows negative expectancy on alts).
      // Only for major crypto symbols with confirmed strong-trend MA alignment (>=80) + breakout/trend structure
      // and RSI still inside the relaxed 85/15 strong-trend ceiling, downgrade opposing rsi_extreme from a hard
      // direction conflict so downstream antiChase & forward evaluation can judge it cleanly.
      // When SCANNER_MA_ALIGNMENT_BACKGROUND_ONLY=true stripped ma_alignment solely because rsi_extreme opposed
      // the primary trigger(s), restore same-direction ma_alignment from observedCandidate ONLY for this buffer check.
      const bufferStructure = (() => {
        if (
          !maAlignmentBackgroundOnly ||
          !evidence.conflict ||
          originalCandidate.marketData.assetClass === "tokenized_equity_spot" ||
          getSymbolTier(originalCandidate.symbol) !== "major"
        ) {
          return structure;
        }
        const nonRsiNonMa = observedCandidate.filterResults.filter(
          (r) => r.filterId !== "ma_alignment" && r.filterId !== "rsi_extreme",
        );
        const nonRsiEvidence = directionalEvidence(nonRsiNonMa);
        if (nonRsiEvidence.conflict || !nonRsiEvidence.direction) {
          return structure;
        }
        const restoredResults = observedCandidate.filterResults.filter(
          (r) => r.filterId !== "ma_alignment" || evidenceDirection(r) === nonRsiEvidence.direction,
        );
        return structureEntry({ ...observedCandidate, filterResults: restoredResults });
      })();
      const majorTrendRsiBuffer = (() => {
        if (
          !evidence.conflict ||
          !bufferStructure?.rule?.conflict ||
          !bufferStructure.rule.eligible ||
          !bufferStructure.rule.side ||
          originalCandidate.marketData.assetClass === "tokenized_equity_spot" ||
          getSymbolTier(originalCandidate.symbol) !== "major"
        ) {
          return null;
        }
        const side = bufferStructure.rule.side;
        const qualified = bufferStructure.rule.qualified || [];
        if (!qualified.includes("breakout") && !qualified.includes("trend")) return null;
        const maRes = bufferStructure.evidence.usable.find((r) => r.filterId === "ma_alignment");
        const maScore = Number(maRes?.score ?? 0);
        if (!maRes || maScore < 80 || directionFromFilterMetadata("ma_alignment", maRes.metadata) !== side) {
          return null;
        }
        const rsiRes = originalCandidate.filterResults.find((r) => r.filterId === "rsi_extreme" && r.matched);
        if (typeof rsiRes?.metadata?.rsi !== "number" || !Number.isFinite(rsiRes.metadata.rsi)) return null;
        const rsiVal = rsiRes.metadata.rsi;
        const relaxedMax = Math.min(100, Number(rsiRes?.metadata?.rsiSellZone ?? 75) + 10);
        const relaxedMin = Math.max(0, Number(rsiRes?.metadata?.rsiBuyZone ?? 25) - 10);
        if (side === "long" && rsiVal > relaxedMax) return null;
        if (side === "short" && rsiVal < relaxedMin) return null;
        return { applied: true, side, rsi: rsiVal, maScore, relaxedMax, relaxedMin };
      })();
      const activeStructure = majorTrendRsiBuffer ? bufferStructure : structure;
      if (majorTrendRsiBuffer) {
        shadowRules.majorTrendRsiBuffer = majorTrendRsiBuffer;
        if (activeStructure) {
          shadowRules.structureEntry = {
            ...activeStructure.rule,
            indicatorsReady: projectIndicatorCandidate(originalCandidate, originalCandidate.timestamp).status === "ready",
          };
        }
      }
      if (!evidence.eligible && !majorTrendRsiBuffer) {
        trace.finish("reject", evidence.conflict ? "opposing_direction_evidence" : "insufficient_direction_evidence");
        if (directionMode === 'shadow' && v2.eligible && shadowRules.directionV2)
          Object.assign(shadowRules.directionV2 as Record<string, unknown>,
            this.shadowDirectionGrade(originalCandidate, v2.usable, v2.counterTrend, penalty));
        void recordScannerGateEvent({ stage: 'aggregator', gateId: 'direction_evidence_gate', action: 'block',
          reasonCode: evidence.conflict ? 'opposing_direction_evidence' : 'insufficient_direction_evidence',
          riskFamilies: ['signal_quality', 'direction_conflict'], symbol: originalCandidate.symbol,
          signalId: observationSignalId, side:v2.direction,
          metadata: { gateShadow, v2:v2Summary, long: legacyEvidence.long.map(r => r.filterId), short: legacyEvidence.short.map(r => r.filterId), neutral: legacyEvidence.neutral.map(r => r.filterId) } });
        continue;
      }
      if (activeStructure && (!activeStructure.rule.eligible || (activeStructure.rule.conflict && !majorTrendRsiBuffer))) {
        trace.finish("reject", "structure_unconfirmed");
        void recordScannerGateEvent({stage:"aggregator", gateId:"structure_entry", action:"block",
          reasonCode:"structure_unconfirmed", riskFamilies:["signal_quality"], symbol:originalCandidate.symbol,
          signalId:observationSignalId,side:activeStructure.rule.side,metadata:{gateShadow}});
        continue;
      }
      trace.finish("pass");
      const candidate = { ...originalCandidate, filterResults: activeStructure?.evidence.usable ?? evidence.usable };
      const filterIds = candidate.filterResults.map((r) => r.filterId!);

      // 冲突检测
      trace.enter("conflicts");
      let conflictInfo: ConflictResult | undefined;
      if (this.config.enableConflictDetection) {
        conflictInfo = this.filterGroupManager.detectConflicts(candidate.filterResults);
      }
      trace.finish("not_evaluated", "pending_conflict_severity");

      // 依赖校验（如确认层需至少一个核心信号）
      trace.enter("dependencies");
      const missingDeps = this.filterGroupManager.validateDependencies(filterIds);
      if (missingDeps.length > 0 && this.config.skipIfMissingDeps) {
        trace.finish("reject", "aggregator_missing_dependencies");
        logger.warn(
          `依赖缺失，跳过信号: ${candidate.symbol}, 缺失 ${missingDeps.join(",")}`
        );
        void recordScannerGateEvent({
          stage: "aggregator",
          gateId: "dependency_gate",
          action: "block",
          reasonCode: "aggregator_missing_dependencies",
          riskFamilies: ["signal_quality"],
          symbol: candidate.symbol,
          side: this.getDirectionalVote(candidate),
          signalId: observationSignalId,
          metadata: { gateShadow, missingDeps, filters: filterIds },
        });
        continue;
      }
      trace.finish("pass", missingDeps.length ? "missing_dependencies_penalized" : undefined);

      // 计算评分（根据配置选择普通评分或分层评分）
      trace.enter("scoring");
      let { score, layeredScoreInfo } = this.baseScore(candidate, true);
      const baseAfterMarket = score;
      const requiresSnapshot = candidate.marketData.assetClass !== "tokenized_equity_spot";
      const snapshot = projectIndicatorCandidate(candidate, Date.now());
      const readEntry = () => {
        const current = scannerEntry(candidate, baseAfterMarket, this.scorer.getMarketCapFactor(candidate.symbol));
        shadowRules.scannerEntry = current;
        try {
          // The depth book is bound to the original observation, including on a refresh.
          shadowRules.gradeShadow = gradeShadow(originalCandidate.marketData,originalCandidate.timestamp,current);
        } catch { /* A research diagnostic must never change a live decision. */ }
        return current;
      };
      let entry = requiresSnapshot && snapshot.status === "ready" ? readEntry() : undefined;
      if (entry) score = entry.score;
      // Replay the exact factors in order if a cold candidate acquires a lower evidence ceiling.
      const deferredPenalties = requiresSnapshot && !entry && this.onDemandIndicatorRefresh ? [] as number[] : undefined;
      const penalize = (factor: number) => {
        score *= factor;
        deferredPenalties?.push(factor);
      };
      trace.finish("pass");
      trace.enter("coverage");

      if (layeredScoreInfo) {
        // 中文注释：要求至少包含“信号层”，否则直接跳过，避免仅环境/确认层触发
        if (!layeredScoreInfo.coverage.hasSignal) {
          trace.finish("reject", "aggregator_insufficient_signal_layer");
          insufficientCoverageSymbols.push(candidate.symbol);
          void recordScannerGateEvent({
            stage: "aggregator",
            gateId: "coverage_gate",
            action: "block",
            reasonCode: "aggregator_insufficient_signal_layer",
            riskFamilies: ["signal_quality"],
            symbol: candidate.symbol,
            side: this.getDirectionalVote(candidate),
            score,
            metadata: { gateShadow, v2:v2Summary, coverage: layeredScoreInfo.coverage, filters: filterIds },
          });
          continue;
        }
      }
      trace.finish(layeredScoreInfo ? "pass" : "not_evaluated", layeredScoreInfo ? undefined : "layered_scoring_disabled");

      // 中文注释：方向一致性与关键子信号时序一致性硬门槛
      trace.enter("temporal");
      if (!this.passesDirectionAndTemporalConsistency(candidate)) {
        trace.finish("reject", "aggregator_direction_temporal_conflict");
        logger.warn(`方向/时序一致性未通过，跳过: ${candidate.symbol}`);
        void recordScannerGateEvent({
          stage: "aggregator",
          gateId: "direction_temporal_gate",
          action: "block",
          reasonCode: "aggregator_direction_temporal_conflict",
          riskFamilies: ["direction_conflict"],
          symbol: candidate.symbol,
          side: this.getDirectionalVote(candidate),
          score,
          metadata: { gateShadow, v2:v2Summary, filters: filterIds },
        });
        continue;
      }
      trace.finish("pass");

      // 应用冲突严重度动态调整与惩罚
      trace.enter("conflicts");
      if (conflictInfo && conflictInfo.hasConflict) {
        // 构造上下文：分数、权重、发生时间
        const byId = new Map<string, { score: number; weight: number; occurredAt?: number }>();
        for (const r of candidate.filterResults) {
          if (r.filterId) byId.set(r.filterId, { score: r.score, weight: r.filterWeight || 1, occurredAt: r.occurredAt });
        }

        // 时序容忍与动态严重度调整
        const adjustedConflicts = [] as typeof conflictInfo.conflicts;
        for (const c of conflictInfo.conflicts) {
          let severity = c.severity;
          const a = byId.get(c.filter1);
          const b = byId.get(c.filter2);
          if (a && b) {
            // 时序容忍
            if (this.config.temporalToleranceMode !== "none") {
              const tA = a.occurredAt ?? candidate.timestamp;
              const tB = b.occurredAt ?? candidate.timestamp;
              const diff = Math.abs(tA - tB);
              if (diff > 0 && diff <= (this.config.temporalWindowMs ?? 60000)) {
                if (this.config.temporalToleranceMode === "ignore") {
                  continue; // 忽略该冲突
                } else if (this.config.temporalToleranceMode === "deescalate" && severity === "error") {
                  severity = "warning"; // 降级
                }
              }
            }

            // 动态严重度提升（仅在当前为 Warning 时）
            if (this.config.enableDynamicSeverity && severity === "warning" && !c.directionAligned) {
              const highScore = a.score >= (this.config.dynamicSeverityScoreThreshold ?? 80) && b.score >= (this.config.dynamicSeverityScoreThreshold ?? 80);
              const highWeight = a.weight >= (this.config.dynamicSeverityWeightThreshold ?? 1.0) && b.weight >= (this.config.dynamicSeverityWeightThreshold ?? 1.0);
              if (highScore && highWeight) {
                severity = "error";
              }
            }
          }

          adjustedConflicts.push({ ...c, severity });
        }

        // 用调整后的冲突替换，并使用局部不可空引用
        conflictInfo = { ...conflictInfo, conflicts: adjustedConflicts, hasConflict: adjustedConflicts.length > 0 } as any;
        const ci = conflictInfo as ConflictResult;

        const errorCount = ci.conflicts.filter((c: { severity: "warning" | "error" }) => c.severity === "error").length;
        const warningCount = ci.conflicts.filter((c: { severity: "warning" | "error" }) => c.severity === "warning").length;

        this.stats.conflictErrorTotal += errorCount;
        this.stats.conflictWarningTotal += warningCount;

        if (errorCount > 0) {
          trace.finish("reject", "aggregator_conflict_error");
          // 中文注释：出现Error级冲突时直接跳过该候选，避免方向矛盾导致逆向交易
          logger.warn(`Error级冲突，跳过信号: ${candidate.symbol}, 次数 ${errorCount}`);
          void recordScannerGateEvent({
            stage: "aggregator",
            gateId: "conflict_gate",
            action: "block",
            reasonCode: "aggregator_conflict_error",
            riskFamilies: ["direction_conflict"],
            symbol: candidate.symbol,
            side: this.getDirectionalVote(candidate),
            score,
            signalId: observationSignalId,
            metadata: { gateShadow, conflicts: ci.conflicts, filters: filterIds },
          });
          continue;
        }

        if (warningCount > 0 && (this.config.warningPenalty ?? 1) < 1) {
          const penalty = Math.pow(this.config.warningPenalty!, warningCount);
          penalize(penalty);
          logger.warn(
            `Warning冲突惩罚: ${candidate.symbol}, 次数 ${warningCount}, 乘数 ${penalty.toFixed(3)}, 新评分 ${score.toFixed(1)}`
          );
        }

        // 强度惩罚：当冲突双方均为高分/高权重时额外乘以强度惩罚
        if (this.config.enableIntensityPenalty) {
          const byId = new Map<string, { score: number; weight: number }>();
          for (const r of candidate.filterResults) {
            if (r.filterId) byId.set(r.filterId, { score: r.score, weight: r.filterWeight || 1 });
          }
          for (const c of ci.conflicts) {
            const a = byId.get(c.filter1);
            const b = byId.get(c.filter2);
            if (!a || !b) continue;
            const highScore = a.score >= (this.config.intensityThresholdScore ?? 80) && b.score >= (this.config.intensityThresholdScore ?? 80);
            const highWeight = a.weight >= (this.config.intensityThresholdWeight ?? 1.0) && b.weight >= (this.config.intensityThresholdWeight ?? 1.0);
            if (highScore && highWeight) {
              const ip = c.severity === "error" ? (this.config.errorIntensityPenalty ?? 1) : (this.config.warningIntensityPenalty ?? 1);
              if (ip < 1) {
                penalize(ip);
                logger.warn(`强度惩罚: ${candidate.symbol}, 冲突 ${c.filter1}↔${c.filter2}, 级别 ${c.severity}, 乘数 ${ip}, 新评分 ${score.toFixed(1)}`);
              }
            }
          }
        }
      }
      trace.finish(this.config.enableConflictDetection ? "pass" : "not_evaluated",
        this.config.enableConflictDetection ? undefined : "conflict_detection_disabled");

      // 应用依赖缺失惩罚
      trace.enter("scoring");
      if (missingDeps.length > 0 && !this.config.skipIfMissingDeps) {
        penalize(this.config.depsPenalty!);
        this.stats.depsMissingTotal += 1;
        logger.warn(
          `依赖缺失惩罚: ${candidate.symbol}, 缺失 ${missingDeps.join(",")}, 新评分 ${score.toFixed(1)}`
        );
      }

      if(directionMode==='v2' && v2.counterTrend) penalize(penalty);
      const gradeMode=await getRuntimeString('SCANNER_GRADE_MODE',process.env.SCANNER_GRADE_MODE || 'shadow');
      // Burst rate limiting raises minGrade to S; B mode must not bypass that protection.
      const effectiveMinGrade=gradeMode==='b' && this.config.minGrade!=='S' ? 'B' : this.config.minGrade;
      let indicatorRefresh: { reason: string; previousScore: number; recovered: boolean } | undefined;
      // The preliminary score is only an upper bound for spending the refresh budget.
      // Grade, vetoes, anti-chase and forward evaluation run once, on the same final input.
      if (deferredPenalties && this.onDemandIndicatorRefresh && snapshot.status !== "ready" &&
          onDemandIndicatorRefreshes < MAX_ON_DEMAND_INDICATOR_REFRESHES_PER_BATCH &&
          this.meetsMinGrade(this.scorer.gradeSignal(score), effectiveMinGrade) &&
          ["awaiting_closed_snapshot", "missing_indicators", "stale_or_future_indicators", "fetch_budget_exhausted"].includes(snapshot.reason)) {
        onDemandIndicatorRefreshes++;
        indicatorRefresh = {reason: snapshot.reason, previousScore: score, recovered: false};
        incMetric("signals:indicator_on_demand_attempted", 1);
        const refreshed = await this.onDemandIndicatorRefresh(candidate.marketData, Date.now()).catch(() => undefined);
        if (refreshed && (refreshed.indicatorShadow?.closedAt ?? Infinity) <= candidate.timestamp) {
          const next = projectIndicatorCandidate({...candidate, marketData: {
            ...candidate.marketData, indicatorShadow: refreshed.indicatorShadow,
          }}, Date.now());
          if (next.status === "ready") {
            candidate.marketData = next.candidate.marketData;
            gateShadow.indicatorShadow = candidate.marketData.indicatorShadow;
            if (activeStructure) shadowRules.structureEntry = {...activeStructure.rule, indicatorsReady: true};
            entry = readEntry();
            score = deferredPenalties.reduce((value, factor) => value * factor, entry.score);
            indicatorRefresh.recovered = true;
            incMetric("signals:indicator_on_demand_recovered", 1);
          }
        }
      }
      const computedGrade = applyEntryCap(this.scorer.gradeSignal(score), entry);
      const gradeBeforeVeto = directionMode==='v2' && v2.counterTrend && computedGrade==='S' ? 'A' : computedGrade;
      trace.finish("pass");

      // 中文注释：应用S级否决规则（在矛盾/极值/质量不达标时将S降为A）
      trace.enter("s_veto");
      const { finalGrade, sVetoHit, sVetoReasons } =
        (this.config.enableSVeto !== false)
          ? this.applySVetoRules(candidate, gradeBeforeVeto)
          : { finalGrade: gradeBeforeVeto, sVetoHit: false, sVetoReasons: [] };
      trace.finish(this.config.enableSVeto !== false ? "pass" : "not_evaluated",
        this.config.enableSVeto === false ? "s_veto_disabled" : sVetoHit ? "grade_degraded" : undefined);
      if (sVetoHit && finalGrade !== gradeBeforeVeto) {
        void recordScannerGateEvent({
          stage: "aggregator",
          gateId: "s_grade_veto",
          action: "degrade",
          reasonCode: "aggregator_s_grade_veto",
          riskFamilies: ["signal_quality"],
          originalGrade: gradeBeforeVeto,
          effectiveGrade: finalGrade,
          symbol: candidate.symbol,
          side: this.getDirectionalVote(candidate),
          score,
          metadata: { reasons: sVetoReasons, filters: filterIds },
        });
      }

      trace.enter("anti_chase");
      const antiChase = await this.applyAntiChaseRules(candidate, finalGrade, indicatorComparison);
      if (antiChase.blocked) {
        trace.finish("reject", "anti_chase_blocked");
        void recordScannerGateEvent({ signalId: observationSignalId, stage: "aggregator", gateId: "anti_chase_gate",
          action: "block", reasonCode: "anti_chase_blocked", symbol: candidate.symbol,
          side: this.getDirectionalVote(candidate), score, metadata: { gateShadow, reasons: antiChase.reasons } });
        incMetric("signals:anti_chase_blocked", 1);
        await recordBlockedCandidateDecision(
          candidate,
          "anti_chase_blocked",
          antiChase.reasons.join("；") || "防追涨杀跌规则阻止",
          { score, grade: finalGrade, direction: this.getDirectionalVote(candidate) },
        );
        continue;
      }
      trace.finish("pass");
      const finalGradeAC = antiChase.finalGrade;
      if (finalGradeAC !== finalGrade) incMetric("signals:anti_chase_degraded", 1);
      const adjustedRiskFamilies = finalGradeAC !== finalGrade ? ["price_extension"] : [];
      if (finalGradeAC !== finalGrade) {
        void recordScannerGateEvent({
          stage: "aggregator",
          gateId: "anti_chase_gate",
          action: "degrade",
          reasonCode: "anti_chase_degrade",
          riskFamilies: ["price_extension"],
          originalGrade: finalGrade,
          effectiveGrade: finalGradeAC,
          symbol: candidate.symbol,
          side: this.getDirectionalVote(candidate),
          score,
          metadata: { reasons: antiChase.reasons, filters: filterIds },
        });
      }

      // Isolated gate comparisons; these are not claims that downstream execution would pass.
      trace.enter("grade");
      shadowRules.gradeB = {eligible:['S','A','B'].includes(finalGradeAC), score, grade:finalGradeAC,
        legacyEligible:this.meetsMinGrade(finalGradeAC)};
      const gradePassed=gradeMode==='b' ? ['S','A','B'].includes(finalGradeAC) && this.meetsMinGrade(finalGradeAC,effectiveMinGrade) : this.meetsMinGrade(finalGradeAC);
      if(gradeMode==='legacy') delete shadowRules.gradeB;
      // 检查是否达到最小等级
      const scoreBreakdown = {
        ...(layeredScoreInfo ? {
          mode: "layered", layers: layeredScoreInfo.layerScores, weights: layeredScoreInfo.layerWeights,
          coverage: layeredScoreInfo.coverage, qualityMultiplier: layeredScoreInfo.qualityMultiplier,
          capped: layeredScoreInfo.totalScore, marketFactor: this.scorer.getMarketCapFactor(candidate.symbol),
        } : { mode: "ordinary" }),
        baseAfterMarket, finalScore: score, grade: finalGradeAC, minimum: effectiveMinGrade,
        ...(indicatorRefresh ? {indicatorRefresh} : {}),
      };
      if (!gradePassed) {
        trace.finish("reject", "below_aggregator_min_grade");
        void recordScannerGateEvent({
          stage: "aggregator",
          gateId: "min_grade_gate",
          action: "block",
          reasonCode: "below_aggregator_min_grade",
          riskFamilies: ["signal_quality"],
          originalGrade: gradeBeforeVeto,
          effectiveGrade: finalGradeAC,
          symbol: candidate.symbol,
          side: this.getDirectionalVote(candidate),
          score,
          metadata: { gateShadow, v2:v2Summary, minGrade: effectiveMinGrade, configuredMinGrade: this.config.minGrade, gradeMode,
            scoreReachability: { ...scoreReachability(candidate.symbol, this.config.enableLayeredScoring, effectiveMinGrade, !!entry), scoreBreakdown }, filters: filterIds },
        });
        continue;
      }
      trace.finish("pass");

      // Preserve the decision before downstream gates, including waits and deduplicated signals.
      if (shadowRules.gradeShadow) {
        gradePass = { score, grade:finalGradeAC, minGrade:effectiveMinGrade, price:gateShadow.price,
          observedAt:gateShadow.observedAt, source:gateShadow.source,
          rules:{structureEntry:shadowRules.structureEntry, gradeShadow:shadowRules.gradeShadow} };
      }
      trace.enter("forward");
      const aggregatedDirection = this.getAggregatedDirection(candidate, { score, grade: finalGradeAC });
      let forwardEvaluation = await this.applyForwardEvaluation(candidate, score, aggregatedDirection, indicatorComparison,
        controlledA && !(entry && entry.baseline >= 90) && controlledAScore(finalGradeAC, score) && candidate.marketData.assetClass !== "tokenized_equity_spot");
      // Retain the observation and the original decision, even when entry is unsafe.
      if (forwardEvaluation && entry) {
        forwardEvaluation.scannerEntry = entry;
        forwardEvaluation.structureEntry = activeStructure?.rule;
      }
      const projection = projectIndicatorCandidate(candidate, Date.now());
      const unverified = requiresSnapshot && (!entry || projection.status !== "ready");
      if (unverified || entry?.blocked) {
        const reasonCode = unverified ? "forward_indicator_unverified" : "forward_atr_extension";
        const reason = unverified ? "收盘指标未核验，仅观察" : "追价距离过大或无法核验，仅观察";
        if (!forwardEvaluation) {
          void recordScannerGateEvent({ signalId:observationSignalId, stage:"forward",
            gateId:unverified ? "indicator_snapshot" : "atr_extension", action:"block", reasonCode,
            symbol:candidate.symbol, score, metadata:{entry, reason:projection.status === "ready" ? reasonCode : projection.reason} });
          trace.finish("reject",reasonCode);
          continue;
        }
        forwardEvaluation = {...forwardEvaluation, originalDecision:forwardEvaluation.originalDecision ?? forwardEvaluation.decision,
          decision:"block", executionPolicy:"block",
          reasonCodes:[reasonCode,...(forwardEvaluation.reasonCodes??[]).filter(c=>c!=="forward_pass")],
          reasons:[reason,...forwardEvaluation.reasons]};
      }
      if (forwardEvaluation) {
        if (entry && requiresSnapshot && process.env.SCANNER_ENTRY_COST_GUARD === "true") {
          applyEntryCost(forwardEvaluation, candidate.marketData,
            entryCostCapture(candidate.marketData, process.env.SCANNER_FORWARD_COST_MODEL_JSON, Date.now()));
        }
        forwardEvaluation.scoreBreakdown = { ...scoreBreakdown, gradeGateScore: scoreBreakdown.finalScore, finalScore: score };
        const event = { candidate, evaluation: forwardEvaluation, score, grade: finalGradeAC };
        const captured = await saveForwardEvaluation(event);
        incMetric(`signals:forward_capture_${captured.status}`, 1);
        // Listener failures must not prevent the common pass/wait/block observation from being stored.
        try {
          scannerEventBus.emit("scanner:forward_evaluation", event);
        } catch (error) {
          logger.warn(`前瞻观察通知失败: ${String(error)}`);
        }
      }
      const forwardPolicy = forwardEvaluation?.executionPolicy || (forwardEvaluation?.decision === "block" ? "block" : "normal");
      if (forwardEvaluation && (forwardEvaluation.decision !== "pass" || forwardPolicy !== "normal")) {
        if (forwardEvaluation.decision === "wait") this.stats.forwardWaitTotal += 1;
        if (forwardEvaluation.decision === "block") this.stats.forwardBlockedTotal += 1;
        incMetric(`signals:forward_${forwardEvaluation.decision}`, 1);
        logger.info(
          `前瞻评估${forwardEvaluation.decision === "wait" ? "等待确认" : "阻止"}: ${candidate.symbol}, ` +
          `方向=${forwardEvaluation.direction || "-"}, regime=${forwardEvaluation.regime}, ` +
          `胜率=${(forwardEvaluation.winProbability * 100).toFixed(1)}%, ` +
          `RR=${forwardEvaluation.riskReward.toFixed(2)}, 不确定性=${forwardEvaluation.uncertainty.toFixed(2)}, ` +
          `原因=${forwardEvaluation.reasons.slice(0, 4).join("; ")}`
        );
        const reasonCodes = forwardEvaluation.reasonCodes ?? [];
        const bindingReasonCodes = FORWARD_BLOCK_THRESHOLD_CODES.filter(code => reasonCodes.includes(code));
        const policyReason = forwardEvaluation.decision === "wait"
          ? (forwardPolicy === "block" ? "forward_wait_block" : "forward_wait_degrade")
          : `forward_${forwardEvaluation.decision}`;
        void recordScannerGateEvent({
          signalId: observationSignalId,
          stage: "forward",
          gateId: "forward_evaluation",
          action: forwardPolicy === "block" ? "block" : forwardEvaluation.decision === "wait" ? "wait" : "degrade",
          reasonCode: reasonCodes.includes("forward_indicator_unverified") ? "forward_indicator_unverified" : reasonCodes.includes("forward_atr_extension") ? "forward_atr_extension" : reasonCodes.find(c => c.startsWith("forward_cost_")) || bindingReasonCodes[0] || policyReason,
          riskFamilies: forwardEvaluation.riskFamilies || ["forward_quality"],
          originalGrade: finalGradeAC,
          effectiveGrade: forwardPolicy === "degrade" ? (finalGradeAC === "S" ? "A" : finalGradeAC === "A" ? "B" : finalGradeAC) : finalGradeAC,
          symbol: candidate.symbol,
          side: forwardEvaluation.direction || aggregatedDirection,
          score,
          metadata: {
            gateShadow,
            decision: forwardEvaluation.decision,
            originalDecision: forwardEvaluation.originalDecision,
            executionPolicy: forwardEvaluation.executionPolicy,
            reasonCodes,
            bindingReasonCodes,
            thresholdEvidence: {
              riskReward: forwardEvaluation.riskReward,
              winProbability: forwardEvaluation.winProbability,
              uncertainty: forwardEvaluation.uncertainty,
              limits: forwardEvaluation.thresholds,
              sources: forwardEvaluation.thresholdSources,
            },
            reasons: forwardEvaluation.reasons.slice(0, 6),
            regime: forwardEvaluation.regime,
          },
        });
        const blockAsHardGate = String(await getRuntimeString("FORWARD_BLOCK_AS_HARD_GATE", process.env.FORWARD_BLOCK_AS_HARD_GATE || "true")).toLowerCase() === "true";
        if (forwardPolicy === "block" || (forwardEvaluation.decision === "block" && blockAsHardGate)) {
          trace.finish("reject", "forward_block");
          continue;
        }
      }
      trace.finish(forwardEvaluation ? "pass" : "not_evaluated", forwardEvaluation ? forwardEvaluation.executionPolicy : "forward_disabled");

      // Persistence and policy reads can cross a 15-minute boundary.
      if (requiresSnapshot && projectIndicatorCandidate(candidate, Date.now()).status!=="ready") {
        void recordScannerGateEvent({signalId:observationSignalId,stage:"forward",gateId:"indicator_snapshot",
          action:"block",reasonCode:"forward_indicator_unverified",symbol:candidate.symbol,score,
          metadata:{reason:"expired_before_emit"}});
        continue;
      }
      // 构建信号
      trace.enter("cooldown");
      const triggerPrice = Number(candidate.marketData?.price || 0) || 0;
      const signal: Signal = {
        id: observationSignalId,
        symbol: candidate.symbol,
        timestamp: candidate.timestamp,
        score,
        grade: finalGradeAC,
        filters: filterIds,
        marketData: candidate.marketData,
        metadata: this.buildMetadata(candidate, conflictInfo, layeredScoreInfo, missingDeps, {
          gradeBeforeVeto,
          finalGrade: finalGradeAC,
          sVetoHit,
          sVetoReasons,
          forwardEvaluation,
          adjustedRiskFamilies,
        }),
        triggerPrice,
        direction: aggregatedDirection,
      };

      // 将触发价与方向写入元数据，兼容历史表结构
      try {
        signal.metadata = applyPositionCycleMetadataFields({
          ...signal.metadata,
          trigger_price: triggerPrice,
          direction: aggregatedDirection || undefined,
          scannerEntry: entry,
          structureEntry: activeStructure?.rule,
          _antiChase: antiChase.reasons.length ? { reasons: antiChase.reasons } : undefined,
        }, aggregatedDirection);
      } catch {}

      const cooldownPolicy=await refreshSymbolSideCooldownPolicy();
      const cooldownMode=cooldownPolicy.mode;
      if(cooldownMode==='shadow' && aggregatedDirection) {
        shadowRules.unifiedCooldown=shadowSymbolSideCooldown.assess({id:signal.id,symbol:signal.symbol,side:aggregatedDirection,score,grade:signal.grade},
          Date.now(),cooldownPolicy.cooldownMs,cooldownPolicy.minScoreDelta);
      }
      signal.metadata.gateShadow=gateShadow;
      if(cooldownMode==='unified' && aggregatedDirection) {
        signal.metadata.unifiedCooldownScope=cooldownCandidate(signal).scope;
        try {
          shadowRules.unifiedCooldown=await liveSignalCooldown.assess(cooldownCandidate(signal), Date.now(), cooldownPolicy);
        } catch(error) {
          shadowRules.unifiedCooldown={eligible:false,reason:"cooldown_store_unavailable",error:String(error)};
        }
        signal.metadata.unifiedCooldownPolicy={cooldownMs:cooldownPolicy.cooldownMs,minScoreDelta:cooldownPolicy.minScoreDelta};
      }
      signal.metadata.gateCalibrationGradeMode=gradeMode;
      signal.metadata.unifiedCooldownAdmission=cooldownMode==='unified' && (shadowRules.unifiedCooldown as any)?.eligible===true;
      // Keep the legacy decision as an explicit comparison, without evaluating its mutating clock twice.
      if(requiresSnapshot && projectIndicatorCandidate(candidate, Date.now()).status!=="ready"){
        trace.finish("reject","forward_indicator_unverified");
        continue;
      }
      const legacyEmit=cooldownMode==='unified' ? undefined : this.deduplicator.shouldEmit(signal);
      if(shadowRules.unifiedCooldown) (shadowRules.unifiedCooldown as Record<string,unknown>).legacyEligible=legacyEmit;
      if (cooldownMode==='unified' ? signal.metadata.unifiedCooldownAdmission : legacyEmit) {
        trace.finish("pass");
        trace.enter("emit");
        signals.push(signal);
        this.stats.signalsEmitted += 1;
        trace.finish("pass");
        signal.metadata.aggregationEvidence = trace.snapshot();
        void recordScannerGateEvent({
          signalId: signal.id,
          stage: "aggregator",
          gateId: "signal_emit",
          action: "pass",
          reasonCode: "signal_emitted",
          riskFamilies: [
            ...(adjustedRiskFamilies || []),
            ...(forwardEvaluation?.riskFamilies || []),
          ],
          originalGrade: gradeBeforeVeto,
          effectiveGrade: finalGradeAC,
          symbol: signal.symbol,
          side: aggregatedDirection,
          score,
          metadata: { gateShadow, v2:v2Summary, filters: filterIds },
        });
      } else {
        trace.finish("reject", "signal_deduplicated");
        void recordScannerGateEvent({
          signalId: signal.id,
          stage: "aggregator",
          gateId: "signal_deduplicator",
          action: "dedup",
          reasonCode: "signal_deduplicated",
          riskFamilies: ["dedup"],
          originalGrade: gradeBeforeVeto,
          effectiveGrade: finalGradeAC,
          symbol: signal.symbol,
          side: aggregatedDirection,
          score,
          metadata: { gateShadow, v2:v2Summary, filters: filterIds },
        });
      }
      } catch (error) {
        trace.fail();
        throw error;
      } finally {
        const aggregationEvidence = trace.snapshot();
        void recordScannerGateEvent({
          signalId: observationSignalId, stage: "aggregator", gateId: "aggregation_terminal",
          action: aggregationEvidence.outcome === "emitted" ? "pass" : "block",
          reasonCode: `aggregation_${aggregationEvidence.outcome}`, symbol: originalCandidate.symbol,
          metadata: { candidateEvidence: originalCandidate.evidence ?? null, aggregationEvidence, indicatorComparison, ...(gradePass ? {gradePass} : {}) },
        }).catch(error => logger.warn(`聚合终态审计失败: ${String(error)}`));
      }
    }

    if (insufficientCoverageSymbols.length > 0) {
      const preview = insufficientCoverageSymbols.slice(0, 30); // 中文注释：限长度，避免过长日志
      const more = insufficientCoverageSymbols.length - preview.length;
      const suffix = more > 0 ? `, 以及 ${more} 个更多...` : "";
      logger.warn(`覆盖度不足（缺少信号层），跳过: ${preview.join(", ")}（共 ${insufficientCoverageSymbols.length} 个）${suffix}`);
    }
    if (signals.length > 0) {
      logger.info(`生成了 ${signals.length} 个信号 (来自 ${candidates.length} 个候选)`);
    }

    return signals;
  }

  /**
   * 中文注释：检查方向一致性与关键子信号时序一致性
   * - 方向一致性：订单簿与核心信号（形态/背离/MACD/突破）需同向
   * - 时序一致性：关键子信号发生时间差 ≤ temporalWindowMs
   */
  private passesDirectionAndTemporalConsistency(candidate: SignalCandidate): boolean {
    const tWin = this.config.temporalWindowMs ?? 30000;
    const maxSpread = this.config.orderbookMaxSpreadPct ?? 0.02;
    const minDepth = this.config.orderbookMinDepth ?? 1000;
    const byId = new Map<string, { dir?: string; occurredAt?: number }>();
    for (const r of candidate.filterResults) {
      const meta = r.metadata || {};
      const dir = directionFromFilterMetadata(r.filterId, meta);
      byId.set(r.filterId!, { dir, occurredAt: r.occurredAt ?? candidate.timestamp });
    }

    const obRes = candidate.filterResults.find(r => r.filterId === "orderbook_imbalance");
    const ob = byId.get("orderbook_imbalance");
    if (!ob || !ob.dir) return true; // 无订单簿方向信息时不拦截
    // 中文注释：订单簿价差与深度硬门槛
    try {
      const meta = (obRes?.metadata || {}) as any;
      const spread = Number(meta.spreadPct || 0);
      const bidSize = Number(meta.bidSize || 0);
      const askSize = Number(meta.askSize || 0);
      const depthNotional = Number(meta.depthNotional10Bps || meta.depthNotional || 0);
      const price = Number(candidate.marketData?.price || 0);
      // 中文注释：优先使用订单簿过滤器提供的USDT名义深度；旧数据缺失时才退回 raw size 估算。
      const depth = depthNotional > 0 ? depthNotional : (price > 0 ? (bidSize + askSize) * price : bidSize + askSize);
      if (spread > maxSpread) return false;
      if (depth < minDepth) return false;
    } catch {}

    const coreIds = [
      "candle_pattern",
      "divergence",
      "macd_cross",
      "breakout",
      "trend_channel",
      "ma_alignment",
      "bollinger_squeeze_breakout",
    ];
    for (const id of coreIds) {
      const c = byId.get(id);
      if (!c) continue;
      // 方向矛盾直接否决
      if (c.dir && c.dir !== ob.dir) return false;
      // 时序差超阈值直接否决
      const diff = Math.abs((c.occurredAt ?? candidate.timestamp) - (ob.occurredAt ?? candidate.timestamp));
      if (diff > tWin) return false;
    }
    return true;
  }

  /**
   * 归一化并聚合方向（支持加权投票）
   */
  private getDirectionalVote(candidate: SignalCandidate): 'long' | 'short' | undefined {
    const directionalResults = candidate.filterResults.filter((result) => {
      const direction = directionFromFilterMetadata(
        result.filterId,
        result.metadata || {},
      );
      return direction === "long" || direction === "short";
    });
    const nonRsiResults = directionalResults.filter(
      (result) => result.filterId !== "rsi_extreme",
    );

    let nonRsiLongScore = 0;
    let nonRsiShortScore = 0;
    for (const result of nonRsiResults) {
      const direction = directionFromFilterMetadata(
        result.filterId,
        result.metadata || {},
      );
      const power = (result.score || 0) * (result.filterWeight || 1);
      if (direction === "long") nonRsiLongScore += power;
      if (direction === "short") nonRsiShortScore += power;
    }
    const coherentNonRsiDirection =
      nonRsiLongScore > 0 && nonRsiShortScore === 0
        ? "long"
        : nonRsiShortScore > 0 && nonRsiLongScore === 0
          ? "short"
          : undefined;

    let longScore = 0;
    let shortScore = 0;
    for (const result of directionalResults) {
      const direction = directionFromFilterMetadata(
        result.filterId,
        result.metadata || {},
      );
      if (
        result.filterId === "rsi_extreme" &&
        coherentNonRsiDirection &&
        direction !== coherentNonRsiDirection
      ) {
        continue;
      }
      const power = (result.score || 0) * (result.filterWeight || 1);
      if (direction === "long") longScore += power;
      if (direction === "short") shortScore += power;
    }

    if (longScore === 0 && shortScore === 0) return undefined;
    if (longScore > shortScore) return "long";
    if (shortScore > longScore) return "short";

    const orderbook = candidate.filterResults.find(
      (result) => result.filterId === "orderbook_imbalance",
    );
    return normalizeSignalDirection(orderbook?.metadata?.direction);
  }

  private getAggregatedDirection(
    candidate: SignalCandidate,
    context: Omit<BlockedDecisionContext, "direction"> = {},
  ): 'long' | 'short' | undefined {
    const direction = this.getDirectionalVote(candidate);
    if (!direction) return undefined;

    const rsiRes = candidate.filterResults.find(
      (result) => result.filterId === "rsi_extreme",
    );
    if (!rsiRes?.metadata || typeof rsiRes.metadata.rsi !== "number") {
      return direction;
    }

    let rsiMin = typeof rsiRes.metadata.rsiBuyZone === "number"
      ? rsiRes.metadata.rsiBuyZone
      : undefined;
    let rsiMax = typeof rsiRes.metadata.rsiSellZone === "number"
      ? rsiRes.metadata.rsiSellZone
      : undefined;
    const trendRes = candidate.filterResults.find(
      (result) => result.filterId === "ma_alignment",
    );
    const bbRes = candidate.filterResults.find(
      (result) => result.filterId === "bollinger_squeeze_breakout",
    );
    const strongTrend =
      (trendRes?.score || 0) >= 80 &&
      directionFromFilterMetadata("ma_alignment", trendRes?.metadata) === direction;
    const strongMomentum =
      (bbRes?.score || 0) >= 80 &&
      directionFromFilterMetadata(
        "bollinger_squeeze_breakout",
        bbRes?.metadata,
      ) === direction;
    if (strongTrend || strongMomentum) {
      if (rsiMin !== undefined) rsiMin = Math.max(0, rsiMin - 10);
      if (rsiMax !== undefined) rsiMax = Math.min(100, rsiMax + 10);
    }

    const rsi = rsiRes.metadata.rsi;
    if (direction === "short" && rsiMin !== undefined && rsi < rsiMin) {
      const reason = `RSI极端超卖保护(阈值${rsiMin}): RSI=${rsi.toFixed(2)}，拦截做空`;
      logger.warn(`${reason.replace(": RSI", `: ${candidate.symbol} RSI`)}`);
      void recordBlockedCandidateDecision(
        candidate,
        "rsi_extreme_oversold_short",
        reason,
        { ...context, direction },
      );
      return undefined;
    }
    if (direction === "long" && rsiMax !== undefined && rsi > rsiMax) {
      const reason = `RSI极端超买保护(阈值${rsiMax}): RSI=${rsi.toFixed(2)}，拦截做多`;
      logger.warn(`${reason.replace(": RSI", `: ${candidate.symbol} RSI`)}`);
      void recordBlockedCandidateDecision(
        candidate,
        "rsi_extreme_overbought_long",
        reason,
        { ...context, direction },
      );
      return undefined;
    }

    return direction;
  }

  /**
   * 生成信号ID
   */
  private generateSignalId(candidate: SignalCandidate): string {
    return `sig_${candidate.timestamp}_${candidate.symbol}`;
  }

  /**
   * 构建元数据（包含冲突信息和分层评分）
   */
  private buildMetadata(
    candidate: SignalCandidate,
    conflictInfo?: { hasConflict: boolean; conflicts: any[] },
    layeredScoreInfo?: any,
    missingDeps?: string[],
    extra?: {
      gradeBeforeVeto?: "S" | "A" | "B" | "C";
      finalGrade?: "S" | "A" | "B" | "C";
      sVetoHit?: boolean;
      sVetoReasons?: string[];
      forwardEvaluation?: ForwardEvaluation;
      adjustedRiskFamilies?: string[];
    }
  ): Record<string, any> {
    const metadata: Record<string, any> = { candidateEvidence: candidate.evidence };

    // 过滤器详细信息
    for (const result of candidate.filterResults) {
      metadata[result.filterId!] = {
        score: result.score,
        reason: result.reason,
        ...result.metadata,
      };
    }

    // 冲突信息
    if (conflictInfo && conflictInfo.hasConflict) {
      metadata._conflicts = {
        hasConflict: true,
        count: conflictInfo.conflicts.length,
        details: conflictInfo.conflicts.map((c) => ({
          filters: [c.filter1, c.filter2],
          reason: c.reason,
          severity: c.severity,
          directionAligned: c.directionAligned,
        })),
      };
    }

    // 分层评分信息
    if (layeredScoreInfo) {
      metadata._layeredScore = {
        environment: layeredScoreInfo.layerScores.environment,
        signal: layeredScoreInfo.layerScores.signal,
        confirmation: layeredScoreInfo.layerScores.confirmation,
        coverage: layeredScoreInfo.coverage,
        qualityMultiplier: layeredScoreInfo.qualityMultiplier,
      };
    }

    // 依赖信息
    if (missingDeps && missingDeps.length > 0) {
      metadata._dependencies = {
        missing: missingDeps,
      };
    }

    // 中文注释：输出分级前后与S否决信息，便于复盘与观测
    if (extra) {
      metadata._grading = {
        gradeBeforeVeto: extra.gradeBeforeVeto,
        finalGrade: extra.finalGrade,
        sVetoHit: extra.sVetoHit ?? false,
        sVetoReasons: extra.sVetoReasons || [],
      };
      if (extra.forwardEvaluation) {
        metadata._forwardEvaluation = extra.forwardEvaluation;
      }
      metadata._riskFamilies = {
        confidenceAdjusted: extra.adjustedRiskFamilies || [],
        forward: extra.forwardEvaluation?.riskFamilies || [],
      };
    }

    return applyPositionCycleMetadataFields(metadata);
  }

  /**
   * 前瞻评估：把“过滤器共振”再转换成胜率、风险收益比与不确定性判断。
   * 该模块默认启用；可通过 FORWARD_EVAL_ENABLED=false 回退到旧逻辑。
   */
  private async applyForwardEvaluation(
    candidate: SignalCandidate,
    score: number,
    direction?: "long" | "short",
    comparison?: Record<string, unknown>,
    requirePortfolioEvidence = false,
  ): Promise<ForwardEvaluation | undefined> {
    const enabledRaw = await getRuntimeString(
      "FORWARD_EVAL_ENABLED",
      String(this.config.enableForwardEvaluation !== false),
    );
    const enabled = enabledRaw.toLowerCase() !== "false";
    if (!enabled && !requirePortfolioEvidence) {
      if (comparison) comparison.forward = { status: "not_evaluated", reason: "forward_disabled" };
      return undefined;
    }

    const minWinProbability = await getRuntimeNumber(
      "FORWARD_MIN_WIN_PROBABILITY",
      this.config.forwardMinWinProbability ?? 0.56,
    );
    const minRiskReward = await getRuntimeNumber(
      "FORWARD_MIN_RISK_REWARD",
      this.config.forwardMinRiskReward ?? 1.15,
    );
    const maxUncertainty = await getRuntimeNumber(
      "FORWARD_MAX_UNCERTAINTY",
      this.config.forwardMaxUncertainty ?? 0.72,
    );
    const horizonMinutes = await getRuntimeNumber(
      "FORWARD_HORIZON_MINUTES",
      this.config.forwardHorizonMinutes ?? 30,
    );
    const regimeThresholdsRaw = await getRuntimeString(
      "FORWARD_REGIME_THRESHOLDS",
      JSON.stringify(this.config.forwardRegimeThresholds || {}),
    );
    const regimeThresholds = parseForwardRegimeThresholds(
      regimeThresholdsRaw,
      this.config.forwardRegimeThresholds,
    );
    this.forwardEvaluator = new ForwardEvaluator({
      horizonMinutes,
      minWinProbability,
      minRiskReward,
      maxUncertainty,
      regimeThresholds,
    });

    const forwardInput = forwardAtrCandidate(candidate, Date.now());
    const evaluation: ForwardEvaluation = {
      ...this.forwardEvaluator.evaluate(forwardInput.candidate, score, direction),
      atrInput: forwardInput.evidence,
    };
    if (comparison) {
      try {
      const projected = projectIndicatorCandidate(candidate, Date.now());
      comparison.forward = projected.status === "ready"
        ? { status: "evaluated", basis: projected.provenance.basis, stage: "raw_forward_before_execution_policy",
            baseline: evaluation, legacyInput: this.forwardEvaluator.evaluate(candidate, score, direction),
            variant: this.forwardEvaluator.evaluate(projected.candidate, score, direction) }
        : projected;
      } catch {
        comparison.forward = { status: "error", reason: "shadow_comparison_failed" };
      }
    }
    const waitAsBlockRaw = await getRuntimeString(
      "FORWARD_WAIT_AS_BLOCK",
      String(this.config.forwardWaitAsBlock === true),
    );
    const waitAsBlock = waitAsBlockRaw.toLowerCase() === "true";
    const reasonCodes = new Set(evaluation.reasonCodes || []);
    if (evaluation.decision === "block" && !this.isHardForwardBlock(evaluation)) {
      reasonCodes.delete("forward_block");
      reasonCodes.add("forward_timing_degrade");
      return {
        ...evaluation,
        decision: "wait",
        originalDecision: "block",
        executionPolicy: "degrade",
        reasonCodes: Array.from(reasonCodes),
        riskFamilies: Array.from(new Set([...(evaluation.riskFamilies || []), "price_extension"])),
        reasons: [
          ...evaluation.reasons,
          "前瞻阻断仅由追价/过热/时机类因素触发，转为等待或降级复查",
        ],
      };
    }
    if (evaluation.decision === "wait") {
      reasonCodes.add(waitAsBlock ? "forward_wait_block" : "forward_wait_degrade");
      return {
        ...evaluation,
        originalDecision: "wait",
        executionPolicy: waitAsBlock ? "block" : "degrade",
        reasonCodes: Array.from(reasonCodes),
        riskFamilies: Array.from(new Set([...(evaluation.riskFamilies || []), "forward_quality"])),
        reasons: [
          ...evaluation.reasons,
          waitAsBlock
            ? "前瞻等待按运行配置硬拦"
            : "前瞻等待透传：执行层按降级/降仓处理",
        ],
      };
    }
    if (evaluation.decision === "block") {
      reasonCodes.add("forward_block");
      return {
        ...evaluation,
        originalDecision: "block",
        executionPolicy: "block",
        reasonCodes: Array.from(reasonCodes),
      };
    }
    return {
      ...evaluation,
      originalDecision: "pass",
      executionPolicy: "normal",
      reasonCodes: Array.from(reasonCodes),
    };
  }

  private isHardForwardBlock(evaluation: ForwardEvaluation): boolean {
    const codes = new Set(evaluation.reasonCodes || []);
    const hardCodes = [
      "forward_direction_missing",
      "forward_momentum_against",
      "forward_daily_direction_against",
      "forward_low_liquidity",
      "forward_data_insufficient",
      "forward_win_probability_low",
      "forward_unconfirmed_breakout",
    ];
    return hardCodes.some((code) => codes.has(code));
  }

  private createForwardEvaluator(): ForwardEvaluator {
    return new ForwardEvaluator({
      horizonMinutes: this.config.forwardHorizonMinutes ?? 30,
      minWinProbability: this.config.forwardMinWinProbability ?? 0.56,
      minRiskReward: this.config.forwardMinRiskReward ?? 1.15,
      maxUncertainty: this.config.forwardMaxUncertainty ?? 0.72,
      regimeThresholds: this.config.forwardRegimeThresholds,
    });
  }

  /**
   * 防追涨杀跌规则（2025-12-11 优化：增强价格偏离检测）
   *
   * 检测维度：
   * 1. 短期价格涨跌幅 + 量比异常 → 追涨杀跌信号
   * 2. RSI极端值与方向矛盾 → 超买追多/超卖追空
   * 3. 布林带高度扩张 → 突破后追入风险
   * 4. [新增] 多时间窗口价格偏离检测 → 检测连续运动
   * 5. [新增] 当前价格相对EMA偏离 → 超涨超跌检测
   * 6. [新增] MACD动能衰减检测 → 动能背离风险
   */
  private async applyAntiChaseRules(
    candidate: SignalCandidate,
    finalGrade: "S" | "A" | "B" | "C",
    comparison?: Record<string, unknown>,
  ): Promise<{ finalGrade: "S" | "A" | "B" | "C"; blocked: boolean; reasons: string[] }> {
    const reasons: string[] = [];
    let blocked = false;
    let outGrade = finalGrade;
    try {
      const mode = await getRuntimeString("ANTI_CHASE_MODE", "degrade");
      const spikePct = await getRuntimeNumber("PRICE_SPIKE_PERCENT", 1);
      const volMult = await getRuntimeNumber("VOLUME_SPIKE_MULTIPLIER", 2);
      // 中文注释：新增运行时配置参数
      const emaDeviationPct = await getRuntimeNumber("ANTI_CHASE_EMA_DEVIATION_PCT", 2); // EMA偏离阈值（默认2%）
      const consecutiveMovePct = await getRuntimeNumber("ANTI_CHASE_CONSECUTIVE_MOVE_PCT", 3); // 连续运动阈值（默认3%）

      const ob = candidate.filterResults.find(r => r.filterId === 'orderbook_imbalance');
      const side = normalizeSignalDirection(ob?.metadata?.direction) || this.getDirectionalVote(candidate);
      const decision = evaluateAntiChase(candidate, finalGrade, side, { mode, spikePct, volMult, emaDeviationPct, consecutiveMovePct });
      reasons.push(...decision.reasons); blocked = decision.blocked; outGrade = decision.finalGrade;
      if (comparison) {
        try {
        const projected = projectIndicatorCandidate(candidate, Date.now());
        comparison.antiChase = projected.status === "ready"
          ? { status: "evaluated", basis: projected.provenance.basis, settings: { mode, spikePct, volMult, emaDeviationPct, consecutiveMovePct },
              baseline: decision, variant: evaluateAntiChase(projected.candidate, finalGrade, side, { mode, spikePct, volMult, emaDeviationPct, consecutiveMovePct }) }
          : projected;
        } catch {
          comparison.antiChase = { status: "error", reason: "shadow_comparison_failed" };
        }
      }
      // 中文注释：记录防追涨检测日志
      if (reasons.length > 0) {
        logger.debug(`防追涨检测: ${candidate.symbol}, 触发${reasons.length}项: ${reasons.join(', ')}, 等级${finalGrade}→${outGrade}${blocked ? ' [已阻止]' : ''}`);
      }
    } catch (e) {
      logger.error(`防追涨规则执行异常: ${e}`);
    }
    return { finalGrade: outGrade, blocked, reasons };
  }

  /**
   * 检查是否达到最小等级
   */
  /** 分层评分或普通评分；分层评分同样应用币种市值因子。 */
  private baseScore(candidate: SignalCandidate, log: boolean) {
    if (!this.config.enableLayeredScoring) {
      return { score: this.scorer.calculateFinalScore(candidate), layeredScoreInfo: undefined };
    }
    const symbolTier = getSymbolTier(candidate.symbol);
    const liquidityWeightFactor = symbolTier === "major" ? 0.5 : symbolTier === "medium" ? 0.75 : 1;
    const layeredScoreInfo = this.filterGroupManager.calculateLayeredScore(candidate.filterResults.map((r) => ({
      filterId: r.filterId!,
      score: r.score,
      weight: (r.filterWeight || 1) * (LIQUIDITY_FILTER_IDS.has(String(r.filterId || "")) ? liquidityWeightFactor : 1),
    })));
    let score = layeredScoreInfo.totalScore;
    // 中文注释：分层评分也必须应用币种流动性/市值惩罚，避免小市值合约被覆盖度加成推到高等级。
    const marketCapFactor = this.scorer.getMarketCapFactor(candidate.symbol);
    if (marketCapFactor < 1) {
      score *= marketCapFactor;
      if (log) logger.debug(`市值因子惩罚: ${candidate.symbol} 因子=${marketCapFactor.toFixed(2)}, 分层评分调整后=${score.toFixed(1)}`);
    }
    return { score, layeredScoreInfo };
  }

  /** 方向门影子比较的近似等级：不含冲突惩罚、前瞻评估、防追涨和 S 级否决等后续环节。 */
  private shadowDirectionGrade(candidate: SignalCandidate, usable: SignalCandidate["filterResults"], counterTrend: boolean, penalty: number) {
    const { score: base, layeredScoreInfo } = this.baseScore({ ...candidate, filterResults: usable }, false);
    const score = counterTrend ? base * penalty : base;
    const computed = this.scorer.gradeSignal(score);
    const grade = counterTrend && computed === "S" ? "A" : computed;
    const hasSignalLayer = layeredScoreInfo ? layeredScoreInfo.coverage.hasSignal : true;
    return { shadowScore: score, shadowGrade: grade, gradeEligible: hasSignalLayer && this.meetsMinGrade(grade), approximate: true };
  }

  private meetsMinGrade(grade: "S" | "A" | "B" | "C", minGrade: string = this.config.minGrade): boolean {
    const gradeOrder: Record<string, number> = {
      S: 4,
      A: 3,
      B: 2,
      C: 1,
    };

    return gradeOrder[grade] >= gradeOrder[minGrade];
  }

  /**
   * 更新配置
   */
  updateConfig(newConfig: Partial<SignalAggregatorConfig>): void {
    Object.assign(this.config, newConfig);
    this.forwardEvaluator = this.createForwardEvaluator();
    logger.info("配置已更新", this.config);
  }

  /**
   * 获取统计信息
   */
  getStats() {
    return {
      config: this.config,
      deduplicator: this.deduplicator.getStats(),
      aggregator: this.stats,
      maAlignmentBackgroundOnly: process.env.SCANNER_MA_ALIGNMENT_BACKGROUND_ONLY === "true",
    };
  }

  /**
   * 列出冲突规则（转发管理器规则）
   */
  listConflictRules() {
    // 中文注释：仅用于可视化与API输出
    return this.filterGroupManager.listConflictRules();
  }

  /**
   * 中文注释：S级否决规则
   * - 若初始分级为S，检查以下条件，命中则将S降为A，并记录原因：
   *   0) [2025-12-14新增] 单过滤器信号不允许评为S级（必须多维确认）
   *   0.5) [2025-12-14新增] 同类型过滤器不能叠加评为S级（如：两个动量类信号）
   *   1) 订单簿方向与蜡烛形态方向相反（如：long vs bearish shooting_star）
   *   2) RSI 极值（做多且 RSI>85；做空且 RSI<15）
   *   3) 关键子信号的发生时间相差过大（>3s），存在时序不一致
   *   4) 订单簿价差过大（>0.02%），流动性质量不足
   */
  private applySVetoRules(
    candidate: SignalCandidate,
    gradeBeforeVeto: "S" | "A" | "B" | "C"
  ): { finalGrade: "S" | "A" | "B" | "C"; sVetoHit: boolean; sVetoReasons: string[] } {
    let finalGrade = gradeBeforeVeto;
    const reasons: string[] = [];

    if (gradeBeforeVeto !== "S") {
      return { finalGrade, sVetoHit: false, sVetoReasons: reasons };
    }

    // [2025-12-14 新增] 0) 单过滤器硬性否决：S级必须至少2个过滤器确认
    // 中文注释：单个过滤器无法准确判断入场时机，S级信号必须多维度确认
    const filterCount = candidate.filterResults.length;
    if (filterCount < 2) {
      reasons.push(`单过滤器信号(${filterCount}个)不允许评为S级，需多维确认`);
      return { finalGrade: "A", sVetoHit: true, sVetoReasons: reasons };
    }

    // [2025-12-14 新增] 0.5) 多类型过滤器约束：同类型过滤器不能叠加评为S级
    // 中文注释：定义过滤器类型分类，同类型信号质量相近，不应叠加
    const filterTypeMap: Record<string, string> = {
      // 动量类
      macd_cross: "momentum",
      momentum_surge: "momentum",
      // 突破类
      breakout: "breakout",
      bollinger_squeeze_breakout: "breakout",
      // 趋势类
      ma_alignment: "trend",
      trend_channel: "trend",
      // 反转类
      divergence: "reversal",
      candle_pattern: "reversal",
      rsi_extreme: "reversal",
      // 流动性类
      orderbook_imbalance: "liquidity",
      volume_ratio: "liquidity",
      depth_quality: "liquidity",
      spread_quality: "liquidity",
      open_interest_anomaly: "liquidity",
    };

    const filterIds = candidate.filterResults.map(r => r.filterId).filter((id): id is string => !!id);
    const hasStructuralConfirmation = filterIds.some((id) =>
      S_GRADE_STRUCTURAL_CONFIRMATION_IDS.has(id),
    );
    if (!hasStructuralConfirmation) {
      reasons.push("S级缺少结构确认（ma_alignment/breakout/macd_cross/trend_channel/回踩窗口），最高降为A");
      return { finalGrade: "A", sVetoHit: true, sVetoReasons: reasons };
    }

    const typeSet = new Set<string>();
    for (const fid of filterIds) {
      const ftype = filterTypeMap[fid];
      if (ftype) typeSet.add(ftype);
    }

    // S级要求至少2个不同类型的过滤器
    if (typeSet.size < 2) {
      const types = Array.from(typeSet);
      reasons.push(`同类型过滤器(${types.join(",")})不允许评为S级，需不同类型确认`);
      return { finalGrade: "A", sVetoHit: true, sVetoReasons: reasons };
    }

    // 中文注释：提取关键过滤器结果与元数据
    const byId = new Map<string, { r: any; meta: Record<string, any> }>();
    for (const r of candidate.filterResults) {
      if (r.filterId) byId.set(r.filterId, { r, meta: r.metadata || {} });
    }

    const ob = byId.get("orderbook_imbalance");
    const cp = byId.get("candle_pattern");
    const rsiMeta = byId.get("rsi_extreme");

    // 1) 方向矛盾：订单簿 vs 蜡烛形态
    const obDir = normalizeSignalDirection(ob?.meta?.direction);
    const cpDir = normalizeSignalDirection(cp?.meta?.dir); // bullish / bearish
    if (obDir === "long" && cpDir === "short") {
      reasons.push("订单簿看多但形态看跌（方向矛盾）");
    }
    if (obDir === "short" && cpDir === "long") {
      reasons.push("订单簿看空但形态看涨（方向矛盾）");
    }

    // 2) RSI 极值门槛
    const rsi = (rsiMeta?.meta?.rsi ?? candidate.marketData?.rsi) as number | undefined;
    if (typeof rsi === "number") {
      if (obDir === "long" && rsi > 85) {
        reasons.push(`RSI=${rsi} 极度超买，不允许评为S做多`);
      }
      if (obDir === "short" && rsi < 15) {
        reasons.push(`RSI=${rsi} 极度超卖，不允许评为S做空`);
      }
    }

    // 3) 时序不一致（发生时间差过大）
    const tOb = ob?.r?.occurredAt ?? candidate.timestamp;
    const tCp = cp?.r?.occurredAt ?? candidate.timestamp;
    const diff = Math.abs((tOb as number) - (tCp as number));
    if (diff > 3000) {
      reasons.push(`子信号时间戳差 ${diff}ms 超过容忍阈值`);
    }

    // 4) 订单簿价差质量
    const spreadPct = ob?.meta?.spreadPct;
    if (typeof spreadPct === "number" && spreadPct > 0.02) {
      reasons.push(`订单簿价差 ${spreadPct}% 过大，流动性不足`);
    }

    // 命中任意否决条件则将 S 降为 A
    if (reasons.length > 0) {
      finalGrade = "A";
    }

    return { finalGrade, sVetoHit: reasons.length > 0, sVetoReasons: reasons };
  }
}
