import { getRuntimeNumber } from "../utils/runtimeConfig";

export interface PositionOwnershipLike {
  opened_strategy?: unknown;
  openedStrategy?: unknown;
  intent_note?: unknown;
  intentNote?: unknown;
  source?: unknown;
}

export const DEFAULT_AI_LOOP_MAX_POSITIONS = 1;
export const DEFAULT_AI_LOOP_MAX_LEVERAGE = 3;

function readStr(value: unknown): string {
  return String(value ?? "").trim();
}

export function isMidTerm4hPosition(row?: PositionOwnershipLike | null): boolean {
  if (!row) return false;
  const strategy = readStr(row.opened_strategy ?? row.openedStrategy).toLowerCase();
  const note = readStr(row.intent_note ?? row.intentNote).toLowerCase();
  const source = readStr(row.source).toLowerCase();
  return (
    strategy.startsWith("midterm_4h") ||
    source.startsWith("midterm_4h") ||
    note.includes("midterm_4h") ||
    note.includes("4h中长线")
  );
}

export function isMultiQuantOwnedPosition(row?: PositionOwnershipLike | null): boolean {
  if (!row) return false;
  const strategy = readStr(row.opened_strategy ?? row.openedStrategy).toLowerCase();
  const note = readStr(row.intent_note ?? row.intentNote).toLowerCase();
  const source = readStr(row.source).toLowerCase();
  return (
    strategy.startsWith("multi_quant:") ||
    source === "multi_quant" ||
    note.includes("multi_quant") ||
    note.includes('"multiquant"') ||
    note.includes("quant_strategy")
  );
}

/**
 * 判断一条持仓是否由独立量化引擎（15m 多策略量化或 4H 中长线趋势引擎）托管。
 * 量化托管仓位对 AI 循环保持只读可见（用于总敞口、方向和全局持仓上限判断），
 * 但禁止 AI 调用平仓、加仓或风控覆盖工具主动干预。
 */
export function isQuantManagedPosition(row?: PositionOwnershipLike | null): boolean {
  return isMultiQuantOwnedPosition(row) || isMidTerm4hPosition(row);
}

export function getQuantPositionOwnerTag(row?: PositionOwnershipLike | null): string {
  if (isMidTerm4hPosition(row)) return "量化托管·只读(4H)";
  if (isMultiQuantOwnedPosition(row)) return "量化托管·只读(15m)";
  return "AI自管";
}

/** Display only. Trading authority also requires matching order and ledger evidence. */
export function decisionOwnerLabel(row?: PositionOwnershipLike | null): string {
  if (isQuantManagedPosition(row)) return getQuantPositionOwnerTag(row);
  if (row?.source === "llm" || row?.source === "scanner") return "AI自管";
  return "归属待核验·只读";
}

export async function getAiLoopMaxPositions(): Promise<number> {
  const n = await getRuntimeNumber("AI_LOOP_MAX_POSITIONS", DEFAULT_AI_LOOP_MAX_POSITIONS);
  if (!Number.isFinite(n)) return DEFAULT_AI_LOOP_MAX_POSITIONS;
  return Math.max(0, Math.min(10, Math.floor(n)));
}

export async function getAiLoopMaxLeverage(): Promise<number> {
  const n = await getRuntimeNumber("AI_LOOP_MAX_LEVERAGE", DEFAULT_AI_LOOP_MAX_LEVERAGE);
  if (!Number.isFinite(n)) return DEFAULT_AI_LOOP_MAX_LEVERAGE;
  return Math.max(1, Math.min(20, Math.floor(n)));
}
