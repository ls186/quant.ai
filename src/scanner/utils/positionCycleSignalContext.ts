import type { PositionCycleTargetProfile } from "./positionCycleCandidates";
import { inferPositionCycleTargetProfileFromTimeframe } from "./positionCycleCandidates";
import {
  directionFromFilterMetadata,
  directionFromSignalMetadata,
  normalizeSignalDirection,
  type SignalDirection,
} from "./signalDirection";

export type PositionCycleSignalReasonCode =
  | "position_cycle_candidate_created"
  | "position_cycle_no_structural_timeframe"
  | "position_cycle_direction_conflict";

export interface PositionCycleSignalContext {
  eligible: boolean;
  targetProfile: PositionCycleTargetProfile | null;
  timeframe: string | null;
  timeframeSource: string | null;
  reasonCode: PositionCycleSignalReasonCode;
  reason: string;
  directionAligned: boolean;
  structureFilters: string[];
  diagnostics: PositionCycleSignalDiagnostics;
}

export interface PositionCycleSignalDiagnostics {
  receivedTimeframes: string[];
  timeframeSource: string | null;
  structureFilters: string[];
  directionExpected: SignalDirection | null;
  directionObserved: SignalDirection | null;
  directionAligned: boolean;
  missingFields: string[];
  reasonCode: PositionCycleSignalReasonCode;
  reason: string;
}

const STRUCTURAL_FILTER_IDS = [
  "trend_channel",
  "ma_alignment",
  "bollinger_squeeze_breakout",
  "candle_pattern",
  "divergence",
] as const;

const TIMEFRAME_RANK: Record<string, number> = {
  "1m": 1,
  "3m": 2,
  "5m": 3,
  "15m": 4,
  "30m": 5,
  "1h": 6,
  "2h": 7,
  "4h": 8,
  "6h": 9,
  "8h": 10,
  "12h": 11,
  "1d": 12,
  "3d": 13,
  "1w": 14,
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function normalizeTimeframe(value: unknown): string | null {
  const raw = asString(value);
  if (!raw) return null;
  const normalized = raw.toLowerCase();
  return TIMEFRAME_RANK[normalized] ? normalized : raw;
}

function targetFromTimeframe(value: unknown): PositionCycleTargetProfile | null {
  const timeframe = normalizeTimeframe(value);
  return timeframe ? inferPositionCycleTargetProfileFromTimeframe(timeframe) : null;
}

function pickPositionCycleTimeframe(values: unknown[]): string | null {
  let best: string | null = null;
  let bestRank = -1;
  for (const value of values) {
    const timeframe = normalizeTimeframe(value);
    if (!timeframe || !targetFromTimeframe(timeframe)) continue;
    const rank = TIMEFRAME_RANK[timeframe.toLowerCase()] ?? 0;
    if (rank > bestRank) {
      best = timeframe;
      bestRank = rank;
    }
  }
  return best;
}

function extractFilterTimeframe(filterId: string, filterMeta: Record<string, unknown>): string | null {
  if (filterId === "ma_alignment") {
    const direct = pickPositionCycleTimeframe([
      filterMeta.dominantTrendTF,
      filterMeta.majorTrendTF,
      filterMeta.timeframe,
    ]);
    if (direct) return direct;
    const timeframes = Array.isArray(filterMeta.timeframes) ? filterMeta.timeframes : [];
    return pickPositionCycleTimeframe(timeframes);
  }

  if (filterId === "bollinger_squeeze_breakout") {
    return pickPositionCycleTimeframe([filterMeta.timeframe, filterMeta.timeWindow]);
  }

  return pickPositionCycleTimeframe([filterMeta.timeframe]);
}

function explicitNonPositionCycleProfile(metadata: Record<string, unknown>): boolean {
  const riskProfile = asString(metadata.riskProfile)?.toLowerCase();
  const timeHorizon = asString(metadata.timeHorizon)?.toLowerCase();
  const explicitProfile = riskProfile || timeHorizon;
  return explicitProfile === "scalp" || explicitProfile === "short_term";
}

function explicitPositionCycleProfile(metadata: Record<string, unknown>): PositionCycleTargetProfile | null {
  const riskProfile = asString(metadata.riskProfile)?.toLowerCase();
  const timeHorizon = asString(metadata.timeHorizon)?.toLowerCase();
  const explicitProfile = riskProfile || timeHorizon;
  if (explicitProfile === "medium_term" || explicitProfile === "long_term") return explicitProfile;
  return null;
}

function collectReceivedTimeframes(metadata: Record<string, unknown>): string[] {
  const values: unknown[] = [metadata.timeframe];
  for (const filterId of STRUCTURAL_FILTER_IDS) {
    const filterMeta = asRecord(metadata[filterId]);
    if (!filterMeta) continue;
    values.push(
      filterMeta.timeframe,
      filterMeta.timeWindow,
      filterMeta.dominantTrendTF,
      filterMeta.majorTrendTF,
      ...(Array.isArray(filterMeta.timeframes) ? filterMeta.timeframes : []),
    );
  }
  return Array.from(
    new Set(values.map(normalizeTimeframe).filter((value): value is string => Boolean(value))),
  ).sort(
    (left, right) =>
      (TIMEFRAME_RANK[left.toLowerCase()] ?? Number.MAX_SAFE_INTEGER) -
      (TIMEFRAME_RANK[right.toLowerCase()] ?? Number.MAX_SAFE_INTEGER),
  );
}

function buildDiagnostics(input: {
  metadata: Record<string, unknown>;
  structureFilters: string[];
  timeframeSource: string | null;
  directionExpected: SignalDirection | null;
  directionObserved: SignalDirection | null;
  directionAligned: boolean;
  reasonCode: PositionCycleSignalReasonCode;
  reason: string;
}): PositionCycleSignalDiagnostics {
  const receivedTimeframes = collectReceivedTimeframes(input.metadata);
  const missingFields: string[] = [];
  if (!receivedTimeframes.some((timeframe) => targetFromTimeframe(timeframe))) {
    missingFields.push("structural_timeframe");
  }
  if (!input.directionExpected) missingFields.push("direction");
  return {
    receivedTimeframes,
    timeframeSource: input.timeframeSource,
    structureFilters: input.structureFilters,
    directionExpected: input.directionExpected,
    directionObserved: input.directionObserved,
    directionAligned: input.directionAligned,
    missingFields,
    reasonCode: input.reasonCode,
    reason: input.reason,
  };
}

function buildNoStructuralContext(
  metadata: Record<string, unknown>,
  structureFilters: string[],
  aggregateDirection: SignalDirection | null,
): PositionCycleSignalContext {
  const reasonCode = "position_cycle_no_structural_timeframe";
  const reason = "信号未包含可确认中长周期的结构过滤器或主周期";
  return {
    eligible: false,
    targetProfile: null,
    timeframe: null,
    timeframeSource: null,
    reasonCode,
    reason,
    directionAligned: true,
    structureFilters,
    diagnostics: buildDiagnostics({
      metadata,
      structureFilters,
      timeframeSource: null,
      directionExpected: aggregateDirection,
      directionObserved: null,
      directionAligned: true,
      reasonCode,
      reason,
    }),
  };
}

export function resolvePositionCycleCandidateContextFromMetadata(
  metadata: unknown,
  signalDirection?: SignalDirection | string | null
): PositionCycleSignalContext {
  const meta = asRecord(metadata) ?? {};
  const structureFilters = STRUCTURAL_FILTER_IDS.filter((filterId) => asRecord(meta[filterId]));
  const aggregateDirection =
    normalizeSignalDirection(signalDirection) ??
    directionFromSignalMetadata(meta) ??
    normalizeSignalDirection(meta.direction) ??
    null;

  if (explicitNonPositionCycleProfile(meta)) {
    return buildNoStructuralContext(meta, structureFilters, aggregateDirection);
  }

  const structuralCandidates = STRUCTURAL_FILTER_IDS.flatMap((filterId) => {
    const filterMeta = asRecord(meta[filterId]);
    if (!filterMeta) return [];
    const timeframe = extractFilterTimeframe(filterId, filterMeta);
    const targetProfile = timeframe ? inferPositionCycleTargetProfileFromTimeframe(timeframe) : null;
    if (!timeframe || !targetProfile) return [];
    return [{
      filterId,
      timeframe,
      targetProfile,
      direction: directionFromFilterMetadata(filterId, filterMeta) ?? null,
    }];
  });

  if (structuralCandidates.length > 0) {
    const primary = structuralCandidates[0];
    const structuralDirections = new Set(
      structuralCandidates
        .map((candidate) => candidate.direction)
        .filter((direction): direction is SignalDirection => Boolean(direction)),
    );
    const conflict = aggregateDirection
      ? structuralCandidates.find(
          (candidate) => candidate.direction && candidate.direction !== aggregateDirection,
        )
      : structuralDirections.size > 1
        ? structuralCandidates.find(
            (candidate) => candidate.direction && candidate.direction !== primary.direction,
          )
        : undefined;
    if (conflict) {
      const reasonCode = "position_cycle_direction_conflict";
      const reason = "中长周期结构方向与聚合信号方向冲突";
      return {
        eligible: false,
        targetProfile: null,
        timeframe: conflict.timeframe,
        timeframeSource: conflict.filterId,
        reasonCode,
        reason,
        directionAligned: false,
        structureFilters,
        diagnostics: buildDiagnostics({
          metadata: meta,
          structureFilters,
          timeframeSource: conflict.filterId,
          directionExpected: aggregateDirection,
          directionObserved: conflict.direction,
          directionAligned: false,
          reasonCode,
          reason,
        }),
      };
    }

    const reasonCode = "position_cycle_candidate_created";
    const reason = "已识别可进入主 LLM 复核的中长周期结构候选";
    return {
      eligible: true,
      targetProfile: primary.targetProfile,
      timeframe: primary.timeframe,
      timeframeSource: primary.filterId,
      reasonCode,
      reason,
      directionAligned: true,
      structureFilters,
      diagnostics: buildDiagnostics({
        metadata: meta,
        structureFilters,
        timeframeSource: primary.filterId,
        directionExpected: aggregateDirection,
        directionObserved: primary.direction ?? aggregateDirection,
        directionAligned: true,
        reasonCode,
        reason,
      }),
    };
  }

  const explicitTarget = explicitPositionCycleProfile(meta);
  const topLevelTimeframe = normalizeTimeframe(meta.timeframe);
  const topLevelTarget = topLevelTimeframe ? inferPositionCycleTargetProfileFromTimeframe(topLevelTimeframe) : null;
  const targetProfile = explicitTarget ?? topLevelTarget;
  if (targetProfile && topLevelTimeframe) {
    const timeframeSource = asString(meta.timeframeSource) ?? "metadata";
    const reasonCode = "position_cycle_candidate_created";
    const reason = "已识别可进入主 LLM 复核的中长周期结构候选";
    return {
      eligible: true,
      targetProfile,
      timeframe: topLevelTimeframe,
      timeframeSource,
      reasonCode,
      reason,
      directionAligned: true,
      structureFilters,
      diagnostics: buildDiagnostics({
        metadata: meta,
        structureFilters,
        timeframeSource,
        directionExpected: aggregateDirection,
        directionObserved: aggregateDirection,
        directionAligned: true,
        reasonCode,
        reason,
      }),
    };
  }

  return buildNoStructuralContext(meta, structureFilters, aggregateDirection);
}
