import type { ScannerAction } from "../types/decision";

const actions = new Set(["enter_long", "enter_short", "monitor", "collect_more_data", "recommend_trade", "ignore"]);

/** Treat model output as untrusted input, before saving or executing it. */
export function validateScannerAutoDecision(value: unknown): {
	action: ScannerAction; confidence: number; reasoning: string; requestedData: string[]; ttlMs: number;
} {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("扫描端 AI 返回值必须是对象");
	const input = value as Record<string, unknown>;
	if (typeof input.action !== "string" || !actions.has(input.action)) throw new Error("扫描端 AI 动作无效");
	if (typeof input.confidence !== "number" || !Number.isFinite(input.confidence) || input.confidence < 0 || input.confidence > 1)
		throw new Error("扫描端 AI 置信度必须是 0 到 1 的有限数值");
	const ttlMs = input.ttlMs ?? 300_000;
	if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error("扫描端 AI 有效期无效");
	return {
		action: input.action as ScannerAction, confidence: input.confidence,
		reasoning: typeof input.reasoning === "string" ? input.reasoning.slice(0, 4000) : "扫描端 AI 未给出理由",
		requestedData: Array.isArray(input.requestedData) ? input.requestedData.filter((item): item is string => typeof item === "string").slice(0, 20) : [],
		ttlMs: Math.min(ttlMs, 300_000),
	};
}
