import { createClient } from "../database/runtimeClient";
import type { InValue } from "@libsql/core/api";
import { generateText } from "ai";
import { randomUUID } from "node:crypto";
import { createRuntimeOpenAIClient } from "../agents/llmConfig";
import { createLogger } from "../utils/loggerUtils";
import {
	loadScannerConfig,
	saveScannerConfig,
	type ScannerRuntimeConfig,
} from "./config";
import {
	buildScalpQuantReviewSnapshot,
	type ScalpQuantReviewSnapshot,
} from "./scalpQuantReview";
import { recordAgentDecisionAudit } from "./utils/agentDecisionAudit";

const logger = createLogger({ name: "scalp-quant-optimization", level: "info" });

const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

export type ScalpQuantOptimizationSource = "llm" | "deterministic";
export type ScalpQuantOptimizationStatus = "proposed" | "applied" | "rejected";

export interface ScalpQuantOptimizationPayload {
	summary?: string;
	rationale?: string;
	updates?: Record<string, unknown>;
	runtimeUpdates?: Record<string, unknown>;
	patches?: Array<{
		key?: string;
		runtimeKey?: string;
		proposedValue?: unknown;
		value?: unknown;
		reason?: string;
	}>;
}

export interface ScalpQuantOptimizationGuardResult {
	approvedUpdates: Record<string, string>;
	rejectedUpdates: Array<{
		key: string;
		proposedValue: unknown;
		reason: string;
	}>;
	warnings: string[];
	requiresHumanApproval: true;
	safeToApply: boolean;
	performanceGate: {
		closeTrades: number;
		netPnlAfterFees: number;
		winRate: number;
		holdout: { trades: number; netPnlAfterFees: number; passed: boolean };
		favorable: boolean;
	};
}

export interface ScalpQuantOptimizationRecord {
	id: string;
	status: ScalpQuantOptimizationStatus;
	source: ScalpQuantOptimizationSource;
	createdAt: string;
	reviewedAt?: string | null;
	appliedAt?: string | null;
	reviewWindowMinutes: number;
	snapshot: ScalpQuantReviewSnapshot;
	proposal: ScalpQuantOptimizationPayload;
	guard: ScalpQuantOptimizationGuardResult;
	llmRawText?: string | null;
	appliedRuntime?: Record<string, string> | null;
}

export interface ScalpQuantOptimizationApplyOptions {
	auditSource?: "manual" | "auto";
	auditSummary?: string;
	auditReason?: string;
}

export const SCALP_QUANT_OPTIMIZATION_ALLOWED_RUNTIME_KEYS = [
	"SCANNER_SCALP_QUANT_MIN_SCORE",
	"SCANNER_SCALP_QUANT_COOLDOWN_MS",
	"SCANNER_SCALP_QUANT_MAX_PER_MINUTE",
	"SCANNER_SCALP_QUANT_TOP_N",
	"SCANNER_SCALP_QUANT_RANKING_WINDOW_MS",
	"SCANNER_SCALP_MIN_EDGE_BPS",
	"SCANNER_SCALP_MAX_SPREAD_BPS",
	"SCANNER_SCALP_MIN_DEPTH_10BPS_USDT",
	"SCANNER_SCALP_FUNDING_BLACKOUT_MINUTES",
	"SCANNER_SCALP_MAX_PAYING_FUNDING_RATE",
	"SCANNER_SCALP_RISK_MAX_LEVERAGE",
	"SCANNER_SCALP_RISK_MAX_POSITION_PERCENT",
	"SCANNER_SCALP_RISK_STOP_LOSS_PCT",
	"SCANNER_SCALP_RISK_TAKE_PROFIT_PCT",
	"SCANNER_SCALP_RISK_MAX_CONSECUTIVE_LOSSES",
	"SCANNER_SCALP_RISK_LOSS_PAUSE_MINUTES",
	"SCANNER_SCALP_RISK_MAX_DAILY_LOSS_USDT",
] as const;

type AllowedRuntimeKey =
	(typeof SCALP_QUANT_OPTIMIZATION_ALLOWED_RUNTIME_KEYS)[number];

type RuntimeSpec = {
	type: "int" | "float";
	min: number;
	max: number;
	defaultValue: string;
};

const RUNTIME_SPECS: Record<AllowedRuntimeKey, RuntimeSpec> = {
	SCANNER_SCALP_QUANT_MIN_SCORE: {
		type: "int",
		min: 70,
		max: 95,
		defaultValue: "82",
	},
	SCANNER_SCALP_QUANT_COOLDOWN_MS: {
		type: "int",
		min: 60_000,
		max: 900_000,
		defaultValue: "300000",
	},
	SCANNER_SCALP_QUANT_MAX_PER_MINUTE: {
		type: "int",
		min: 1,
		max: 6,
		defaultValue: "2",
	},
	SCANNER_SCALP_QUANT_TOP_N: {
		type: "int",
		min: 1,
		max: 3,
		defaultValue: "1",
	},
	SCANNER_SCALP_QUANT_RANKING_WINDOW_MS: {
		type: "int",
		min: 1_000,
		max: 60_000,
		defaultValue: "5000",
	},
	SCANNER_SCALP_MIN_EDGE_BPS: {
		type: "float",
		min: 1,
		max: 50,
		defaultValue: "25",
	},
	SCANNER_SCALP_MAX_SPREAD_BPS: {
		type: "float",
		min: 1,
		max: 20,
		defaultValue: "3",
	},
	SCANNER_SCALP_MIN_DEPTH_10BPS_USDT: {
		type: "int",
		min: 10_000,
		max: 5_000_000,
		defaultValue: "100000",
	},
	SCANNER_SCALP_FUNDING_BLACKOUT_MINUTES: {
		type: "int",
		min: 0,
		max: 60,
		defaultValue: "5",
	},
	SCANNER_SCALP_MAX_PAYING_FUNDING_RATE: {
		type: "float",
		min: 0.0001,
		max: 0.003,
		defaultValue: "0.0008",
	},
	SCANNER_SCALP_RISK_MAX_LEVERAGE: {
		type: "int",
		min: 1,
		max: 6,
		defaultValue: "3",
	},
	SCANNER_SCALP_RISK_MAX_POSITION_PERCENT: {
		type: "float",
		min: 0.01,
		max: 0.08,
		defaultValue: "0.04",
	},
	SCANNER_SCALP_RISK_STOP_LOSS_PCT: {
		type: "float",
		min: 0.003,
		max: 0.02,
		defaultValue: "0.006",
	},
	SCANNER_SCALP_RISK_TAKE_PROFIT_PCT: {
		type: "float",
		min: 0.004,
		max: 0.04,
		defaultValue: "0.009",
	},
	SCANNER_SCALP_RISK_MAX_CONSECUTIVE_LOSSES: {
		type: "int",
		min: 1,
		max: 5,
		defaultValue: "2",
	},
	SCANNER_SCALP_RISK_LOSS_PAUSE_MINUTES: {
		type: "int",
		min: 10,
		max: 240,
		defaultValue: "45",
	},
	SCANNER_SCALP_RISK_MAX_DAILY_LOSS_USDT: {
		type: "float",
		min: 5,
		max: 200,
		defaultValue: "20",
	},
};

const RUNTIME_TO_SCANNER_FIELD: Record<AllowedRuntimeKey, keyof ScannerRuntimeConfig> = {
	SCANNER_SCALP_QUANT_MIN_SCORE: "scalpQuantMinScore",
	SCANNER_SCALP_QUANT_COOLDOWN_MS: "scalpQuantCooldownMs",
	SCANNER_SCALP_QUANT_MAX_PER_MINUTE: "scalpQuantMaxPerMinute",
	SCANNER_SCALP_QUANT_TOP_N: "scalpQuantTopN",
	SCANNER_SCALP_QUANT_RANKING_WINDOW_MS: "scalpQuantRankingWindowMs",
	SCANNER_SCALP_MIN_EDGE_BPS: "scalpMinEdgeBps",
	SCANNER_SCALP_MAX_SPREAD_BPS: "scalpMaxSpreadBps",
	SCANNER_SCALP_MIN_DEPTH_10BPS_USDT: "scalpMinDepth10BpsUsdt",
	SCANNER_SCALP_FUNDING_BLACKOUT_MINUTES: "scalpFundingBlackoutMinutes",
	SCANNER_SCALP_MAX_PAYING_FUNDING_RATE: "scalpMaxPayingFundingRate",
	SCANNER_SCALP_RISK_MAX_LEVERAGE: "scalpRiskMaxLeverage",
	SCANNER_SCALP_RISK_MAX_POSITION_PERCENT: "scalpRiskMaxPositionPercent",
	SCANNER_SCALP_RISK_STOP_LOSS_PCT: "scalpRiskStopLossPct",
	SCANNER_SCALP_RISK_TAKE_PROFIT_PCT: "scalpRiskTakeProfitPct",
	SCANNER_SCALP_RISK_MAX_CONSECUTIVE_LOSSES:
		"scalpRiskMaxConsecutiveLosses",
	SCANNER_SCALP_RISK_LOSS_PAUSE_MINUTES: "scalpRiskLossPauseMinutes",
	SCANNER_SCALP_RISK_MAX_DAILY_LOSS_USDT: "scalpRiskMaxDailyLossUsdt",
};

function isAllowedRuntimeKey(key: string): key is AllowedRuntimeKey {
	return (SCALP_QUANT_OPTIMIZATION_ALLOWED_RUNTIME_KEYS as readonly string[]).includes(
		key,
	);
}

function numberOrFallback(value: unknown, fallback: number): number {
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizeRuntimeValue(key: AllowedRuntimeKey, value: unknown): string | null {
	const spec = RUNTIME_SPECS[key];
	const parsed = Number(value);
	if (!Number.isFinite(parsed)) return null;
	const bounded = spec.type === "int" ? Math.round(parsed) : parsed;
	if (bounded < spec.min || bounded > spec.max) return null;
	if (spec.type === "int") return String(Math.round(bounded));
	return String(Number(bounded.toFixed(6)));
}

function normalizeProposalUpdates(
	payload: ScalpQuantOptimizationPayload,
): Record<string, unknown> {
	const updates: Record<string, unknown> = {
		...(payload.updates || {}),
		...(payload.runtimeUpdates || {}),
	};
	for (const patch of payload.patches || []) {
		const key = String(patch.runtimeKey || patch.key || "").trim();
		if (!key) continue;
		updates[key] = patch.proposedValue ?? patch.value;
	}
	return updates;
}

function normalizeJsonObject(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	return value as Record<string, unknown>;
}

function parseJsonObject(value: unknown): Record<string, unknown> {
	try {
		return normalizeJsonObject(JSON.parse(String(value || "{}")));
	} catch {
		return {};
	}
}

function parseJsonPayloadCandidate(
	candidate: string,
): ScalpQuantOptimizationPayload {
	const parsed = JSON.parse(candidate);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("LLM 提案 JSON 必须是对象");
	}
	return parsed as ScalpQuantOptimizationPayload;
}

export function parseScalpQuantOptimizationLlmText(
	text: string,
): ScalpQuantOptimizationPayload {
	const raw = String(text || "").trim();
	if (!raw) throw new Error("LLM 提案为空");
	const candidates = [raw];
	const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1]?.trim();
	if (fenced) candidates.push(fenced);
	const start = raw.indexOf("{");
	const end = raw.lastIndexOf("}");
	if (start >= 0 && end > start) {
		candidates.push(raw.slice(start, end + 1));
	}
	const errors: string[] = [];
	for (const candidate of candidates) {
		if (!candidate) continue;
		try {
			return parseJsonPayloadCandidate(candidate);
		} catch (error) {
			errors.push(error instanceof Error ? error.message : String(error));
		}
	}
	const detail = errors.find(Boolean) || "未找到 JSON 对象";
	throw new Error(`LLM 提案 JSON 解析失败，可能是模型回复被截断：${detail}`);
}

export const SCALP_OPTIMIZATION_HOLDOUT = { fraction: 0.4, minimumTrades: 12 } as const;

/** Loosening needs the most recent closes (out of sample relative to older evidence) to stay net positive too. */
export function scalpOptimizationHoldout(samples: ReadonlyArray<{ timestamp: string; netPnl: number }> | undefined,
	minimumTrades: number = SCALP_OPTIMIZATION_HOLDOUT.minimumTrades) {
	const ordered = [...(samples || [])]
		.filter((sample) => Number.isFinite(Date.parse(sample.timestamp)) && Number.isFinite(sample.netPnl))
		.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
	const holdout = ordered.slice(ordered.length - Math.ceil(ordered.length * SCALP_OPTIMIZATION_HOLDOUT.fraction));
	const netPnlAfterFees = holdout.reduce((sum, sample) => sum + sample.netPnl, 0);
	return {
		trades: holdout.length,
		netPnlAfterFees,
		passed: holdout.length >= Math.max(1, minimumTrades) && netPnlAfterFees > 0,
	};
}

function getPerformanceGate(snapshot: ScalpQuantReviewSnapshot) {
	const closeTrades = Math.max(0, Math.floor(Number(snapshot.shadow.closeTrades || 0)));
	const netPnlAfterFees = numberOrFallback(snapshot.shadow.netPnlAfterFees, 0);
	const winRate = numberOrFallback(snapshot.shadow.winRate, 0);
	const holdout = scalpOptimizationHoldout(snapshot.shadow.samples);
	return {
		closeTrades,
		netPnlAfterFees,
		winRate,
		holdout,
		favorable: closeTrades >= 30 && netPnlAfterFees > 0 && winRate >= 0.52 && holdout.passed,
	};
}

function isLooseningChange(
	key: AllowedRuntimeKey,
	current: number,
	next: number,
): boolean {
	switch (key) {
		case "SCANNER_SCALP_QUANT_MIN_SCORE":
		case "SCANNER_SCALP_QUANT_COOLDOWN_MS":
		case "SCANNER_SCALP_QUANT_RANKING_WINDOW_MS":
		case "SCANNER_SCALP_MIN_EDGE_BPS":
		case "SCANNER_SCALP_MIN_DEPTH_10BPS_USDT":
		case "SCANNER_SCALP_FUNDING_BLACKOUT_MINUTES":
		case "SCANNER_SCALP_RISK_LOSS_PAUSE_MINUTES":
			return next < current;
		case "SCANNER_SCALP_QUANT_MAX_PER_MINUTE":
		case "SCANNER_SCALP_QUANT_TOP_N":
		case "SCANNER_SCALP_MAX_SPREAD_BPS":
		case "SCANNER_SCALP_MAX_PAYING_FUNDING_RATE":
		case "SCANNER_SCALP_RISK_MAX_LEVERAGE":
		case "SCANNER_SCALP_RISK_MAX_POSITION_PERCENT":
		case "SCANNER_SCALP_RISK_STOP_LOSS_PCT":
		case "SCANNER_SCALP_RISK_TAKE_PROFIT_PCT":
		case "SCANNER_SCALP_RISK_MAX_CONSECUTIVE_LOSSES":
		case "SCANNER_SCALP_RISK_MAX_DAILY_LOSS_USDT":
			return next > current;
	}
}

function validateLooseningDelta(
	key: AllowedRuntimeKey,
	current: number,
	next: number,
	favorable: boolean,
): string | null {
	if (!isLooseningChange(key, current, next)) return null;
	if (key === "SCANNER_SCALP_RISK_STOP_LOSS_PCT") {
		return "禁止自动放宽短线止损幅度";
	}
	if (key === "SCANNER_SCALP_RISK_MAX_DAILY_LOSS_USDT") {
		return "禁止自动提高短线每日亏损上限";
	}
	if (!favorable) {
		return "样本或扣费后收益未达标，禁止自动放宽短线量化/风控参数";
	}
	switch (key) {
		case "SCANNER_SCALP_QUANT_MIN_SCORE":
			return current - next > 3 ? "短线最低分单次下调不得超过 3 分" : null;
		case "SCANNER_SCALP_QUANT_COOLDOWN_MS":
			return next < current * 0.8 ? "短线冷却单次缩短不得超过 20%" : null;
		case "SCANNER_SCALP_QUANT_RANKING_WINDOW_MS":
			return next < current * 0.5 ? "排序窗口单次缩短不得超过 50%" : null;
		case "SCANNER_SCALP_MIN_EDGE_BPS":
			return current - next > 3 ? "短线 edge 门槛单次下调不得超过 3bps" : null;
		case "SCANNER_SCALP_MIN_DEPTH_10BPS_USDT":
			return next < current * 0.8 ? "10bps 深度门槛单次下调不得超过 20%" : null;
		case "SCANNER_SCALP_FUNDING_BLACKOUT_MINUTES":
			return next < current * 0.8 ? "资金费率黑窗单次缩短不得超过 20%" : null;
		case "SCANNER_SCALP_QUANT_MAX_PER_MINUTE":
		case "SCANNER_SCALP_QUANT_TOP_N":
		case "SCANNER_SCALP_RISK_MAX_LEVERAGE":
		case "SCANNER_SCALP_RISK_MAX_CONSECUTIVE_LOSSES":
			return next - current > 1 ? "单次提高幅度不得超过 1" : null;
		case "SCANNER_SCALP_MAX_SPREAD_BPS":
			return next > current + 1 ? "短线最大价差单次放宽不得超过 1bps" : null;
		case "SCANNER_SCALP_MAX_PAYING_FUNDING_RATE":
			return next > current * 1.25 ? "支付方向资金费率上限单次放宽不得超过 25%" : null;
		case "SCANNER_SCALP_RISK_MAX_POSITION_PERCENT":
		case "SCANNER_SCALP_RISK_TAKE_PROFIT_PCT":
			return next > current * 1.2 ? "单次提高幅度不得超过 20%" : null;
		case "SCANNER_SCALP_RISK_LOSS_PAUSE_MINUTES":
			return next < current * 0.8 ? "亏损暂停时间单次缩短不得超过 20%" : null;
		default:
			return null;
	}
}

export function guardScalpQuantOptimizationProposal(
	payload: ScalpQuantOptimizationPayload,
	snapshot: ScalpQuantReviewSnapshot,
	currentRuntime: Record<string, unknown> = {},
): ScalpQuantOptimizationGuardResult {
	const approvedUpdates: Record<string, string> = {};
	const rejectedUpdates: ScalpQuantOptimizationGuardResult["rejectedUpdates"] = [];
	const warnings: string[] = [];
	const performanceGate = getPerformanceGate(snapshot);
	const updates = normalizeProposalUpdates(payload);
	if (performanceGate.closeTrades === 0) {
		for (const [key, proposedValue] of Object.entries(updates)) {
			rejectedUpdates.push({
				key,
				proposedValue,
				reason: "零成交没有性能证据，禁止自动收紧或放宽参数",
			});
		}
		warnings.push(
			"短线量化零成交，优化器进入冷启动保护：保持参数不变并优先积累受控样本",
		);
		return {
			approvedUpdates,
			rejectedUpdates,
			warnings,
			requiresHumanApproval: true,
			safeToApply: false,
			performanceGate,
		};
	}

	for (const [rawKey, proposedValue] of Object.entries(updates)) {
		const key = rawKey.trim();
		if (!isAllowedRuntimeKey(key)) {
			rejectedUpdates.push({
				key,
				proposedValue,
				reason:
					key === "SCANNER_SCALP_QUANT_EXECUTION_MODE"
						? "执行模式必须人工显式切换，优化提案不得自动改为 direct"
						: "不在短线量化优化白名单内",
			});
			continue;
		}
		const normalized = normalizeRuntimeValue(key, proposedValue);
		if (normalized === null) {
			const spec = RUNTIME_SPECS[key];
			rejectedUpdates.push({
				key,
				proposedValue,
				reason: `参数超出允许范围 ${spec.min}-${spec.max}`,
			});
			continue;
		}
		const current = numberOrFallback(
			currentRuntime[key],
			Number(RUNTIME_SPECS[key].defaultValue),
		);
		const next = Number(normalized);
		const rejectReason = validateLooseningDelta(
			key,
			current,
			next,
			performanceGate.favorable,
		);
		if (rejectReason) {
			rejectedUpdates.push({ key, proposedValue, reason: rejectReason });
			continue;
		}
		approvedUpdates[key] = normalized;
	}

	if (performanceGate.closeTrades < 30) {
		warnings.push("短线样本不足 30 笔，guard 仅允许收紧或保守调整");
	}
	if (performanceGate.netPnlAfterFees <= 0) {
		warnings.push("短线扣费后收益非正，guard 禁止自动放宽频率、仓位或杠杆");
	}
	if (!performanceGate.holdout.passed) {
		warnings.push(`最近 ${Math.round(SCALP_OPTIMIZATION_HOLDOUT.fraction * 100)}% 留出样本（${performanceGate.holdout.trades} 笔）未达到至少 ${SCALP_OPTIMIZATION_HOLDOUT.minimumTrades} 笔且扣费后为正，禁止自动放宽`);
	}
	if (Object.keys(approvedUpdates).length === 0) {
		warnings.push("本次提案没有可审批应用的安全参数");
	}

	return {
		approvedUpdates,
		rejectedUpdates,
		warnings,
		requiresHumanApproval: true,
		safeToApply: Object.keys(approvedUpdates).length > 0,
		performanceGate,
	};
}

async function ensureScalpQuantOptimizationTable() {
	await dbClient.executeMultiple(`
CREATE TABLE IF NOT EXISTS scalp_quant_policy_proposals (
	id TEXT PRIMARY KEY,
	status TEXT NOT NULL,
	source TEXT NOT NULL,
	created_at TEXT NOT NULL,
	reviewed_at TEXT,
	applied_at TEXT,
	review_window_minutes INTEGER NOT NULL,
	snapshot_json TEXT NOT NULL,
	proposal_json TEXT NOT NULL,
	guard_json TEXT NOT NULL,
	llm_raw_text TEXT,
	applied_runtime_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_scalp_quant_policy_proposals_created
	ON scalp_quant_policy_proposals(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scalp_quant_policy_proposals_status
	ON scalp_quant_policy_proposals(status, created_at DESC);
`);
}

function rowToRecord(row: Record<string, unknown>): ScalpQuantOptimizationRecord {
	return {
		id: String(row.id || ""),
		status: String(row.status || "proposed") as ScalpQuantOptimizationStatus,
		source: String(row.source || "deterministic") as ScalpQuantOptimizationSource,
		createdAt: String(row.created_at || ""),
		reviewedAt: row.reviewed_at ? String(row.reviewed_at) : null,
		appliedAt: row.applied_at ? String(row.applied_at) : null,
		reviewWindowMinutes: Math.max(1, Math.floor(Number(row.review_window_minutes || 0))),
		snapshot: parseJsonObject(row.snapshot_json) as unknown as ScalpQuantReviewSnapshot,
		proposal: parseJsonObject(row.proposal_json) as ScalpQuantOptimizationPayload,
		guard: parseJsonObject(row.guard_json) as unknown as ScalpQuantOptimizationGuardResult,
		llmRawText: row.llm_raw_text ? String(row.llm_raw_text) : null,
		appliedRuntime: row.applied_runtime_json
			? (parseJsonObject(row.applied_runtime_json) as Record<string, string>)
			: null,
	};
}

export async function listScalpQuantOptimizationProposals(options: {
	limit?: number;
	status?: ScalpQuantOptimizationStatus;
} = {}): Promise<ScalpQuantOptimizationRecord[]> {
	await ensureScalpQuantOptimizationTable();
	const limit = Math.max(1, Math.min(100, Math.floor(Number(options.limit || 20))));
	const args: InValue[] = [];
	let where = "";
	if (options.status) {
		where = "WHERE status = ?";
		args.push(options.status);
	}
	args.push(limit);
	const result = await dbClient.execute({
		sql: `SELECT * FROM scalp_quant_policy_proposals
		      ${where}
		      ORDER BY created_at DESC LIMIT ?`,
		args,
	});
	return (result.rows as Record<string, unknown>[]).map(rowToRecord);
}

export async function getScalpQuantOptimizationProposal(
	id: string,
): Promise<ScalpQuantOptimizationRecord | null> {
	await ensureScalpQuantOptimizationTable();
	const result = await dbClient.execute({
		sql: "SELECT * FROM scalp_quant_policy_proposals WHERE id = ?",
		args: [id],
	});
	const row = result.rows[0] as Record<string, unknown> | undefined;
	return row ? rowToRecord(row) : null;
}

export async function loadScalpQuantOptimizationCurrentRuntime(): Promise<
	Record<string, string>
> {
	const cfg = await loadScannerConfig();
	return {
		SCANNER_SCALP_QUANT_MIN_SCORE: String(cfg.scalpQuantMinScore),
		SCANNER_SCALP_QUANT_COOLDOWN_MS: String(cfg.scalpQuantCooldownMs),
		SCANNER_SCALP_QUANT_MAX_PER_MINUTE: String(cfg.scalpQuantMaxPerMinute),
		SCANNER_SCALP_QUANT_TOP_N: String(cfg.scalpQuantTopN),
		SCANNER_SCALP_QUANT_RANKING_WINDOW_MS: String(
			cfg.scalpQuantRankingWindowMs,
		),
		SCANNER_SCALP_MIN_EDGE_BPS: String(cfg.scalpMinEdgeBps),
		SCANNER_SCALP_MAX_SPREAD_BPS: String(cfg.scalpMaxSpreadBps),
		SCANNER_SCALP_MIN_DEPTH_10BPS_USDT: String(cfg.scalpMinDepth10BpsUsdt),
		SCANNER_SCALP_FUNDING_BLACKOUT_MINUTES: String(
			cfg.scalpFundingBlackoutMinutes,
		),
		SCANNER_SCALP_MAX_PAYING_FUNDING_RATE: String(
			cfg.scalpMaxPayingFundingRate,
		),
		SCANNER_SCALP_RISK_MAX_LEVERAGE: String(cfg.scalpRiskMaxLeverage),
		SCANNER_SCALP_RISK_MAX_POSITION_PERCENT: String(
			cfg.scalpRiskMaxPositionPercent,
		),
		SCANNER_SCALP_RISK_STOP_LOSS_PCT: String(cfg.scalpRiskStopLossPct),
		SCANNER_SCALP_RISK_TAKE_PROFIT_PCT: String(cfg.scalpRiskTakeProfitPct),
		SCANNER_SCALP_RISK_MAX_CONSECUTIVE_LOSSES: String(
			cfg.scalpRiskMaxConsecutiveLosses,
		),
		SCANNER_SCALP_RISK_LOSS_PAUSE_MINUTES: String(
			cfg.scalpRiskLossPauseMinutes,
		),
		SCANNER_SCALP_RISK_MAX_DAILY_LOSS_USDT: String(
			cfg.scalpRiskMaxDailyLossUsdt,
		),
	};
}

export async function createScalpQuantOptimizationProposalFromPayload(params: {
	source: ScalpQuantOptimizationSource;
	reviewWindowMinutes: number;
	snapshot: ScalpQuantReviewSnapshot;
	payload: ScalpQuantOptimizationPayload;
	currentRuntime?: Record<string, unknown>;
	llmRawText?: string;
}): Promise<ScalpQuantOptimizationRecord> {
	await ensureScalpQuantOptimizationTable();
	const id = `scalp-opt-${randomUUID()}`;
	const now = new Date().toISOString();
	const currentRuntime =
		params.currentRuntime || (await loadScalpQuantOptimizationCurrentRuntime());
	const guard = guardScalpQuantOptimizationProposal(
		params.payload,
		params.snapshot,
		currentRuntime,
	);
	await dbClient.execute({
		sql: `INSERT INTO scalp_quant_policy_proposals
		      (id, status, source, created_at, reviewed_at, applied_at, review_window_minutes,
		       snapshot_json, proposal_json, guard_json, llm_raw_text, applied_runtime_json)
		      VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, NULL)`,
		args: [
			id,
			"proposed",
			params.source,
			now,
			Math.max(1, Math.floor(Number(params.reviewWindowMinutes || 240))),
			JSON.stringify(params.snapshot),
			JSON.stringify(params.payload),
			JSON.stringify(guard),
			params.llmRawText || null,
		],
	});
	const saved = await getScalpQuantOptimizationProposal(id);
	if (!saved) throw new Error("短线量化优化提案落库失败");
	if (params.source === "llm") {
		try {
			await recordAgentDecisionAudit({
				decision: "短线量化LLM复核生成提案",
				marketAnalysis: params.payload.summary || "LLM 已生成短线量化优化提案",
				actionsTaken: JSON.stringify({
					proposalId: saved.id,
					source: saved.source,
					approvedUpdates: saved.guard.approvedUpdates,
					rejectedUpdates: saved.guard.rejectedUpdates,
				}),
				result: JSON.stringify({
					proposalId: saved.id,
					llmRawText: params.llmRawText || "",
					snapshot: params.snapshot,
					proposal: params.payload,
					guard: saved.guard,
				}),
			});
		} catch (error) {
			logger.warn(`记录短线量化LLM复核提案审计失败: ${String(error)}`);
		}
	}
	return saved;
}

function buildDeterministicProposal(
	snapshot: ScalpQuantReviewSnapshot,
	currentRuntime: Record<string, unknown>,
): ScalpQuantOptimizationPayload {
	const gate = getPerformanceGate(snapshot);
	const minScore = numberOrFallback(
		currentRuntime.SCANNER_SCALP_QUANT_MIN_SCORE,
		82,
	);
	const cooldown = numberOrFallback(
		currentRuntime.SCANNER_SCALP_QUANT_COOLDOWN_MS,
		300_000,
	);
	const maxLeverage = numberOrFallback(
		currentRuntime.SCANNER_SCALP_RISK_MAX_LEVERAGE,
		3,
	);
	const maxPosition = numberOrFallback(
		currentRuntime.SCANNER_SCALP_RISK_MAX_POSITION_PERCENT,
		0.04,
	);
	if (gate.closeTrades === 0) {
		return {
			summary: "短线量化尚无成交样本，保持参数并进入冷启动采样",
			rationale:
				"零成交无法证明策略质量好坏，继续收紧会形成零样本死循环；应先通过受控 Paper 或测试网 bootstrap 积累完整样本。",
			updates: {},
		};
	}
	if (!gate.favorable) {
		return {
			summary: "短线量化表现未达放宽条件，建议先收紧准入和短线风控。",
			rationale:
				"样本不足、扣费后收益为负或胜率不足时，只输出保守提案，不自动提高频率、仓位或杠杆。",
			updates: {
				SCANNER_SCALP_QUANT_MIN_SCORE: Math.min(95, minScore + 2),
				SCANNER_SCALP_QUANT_COOLDOWN_MS: Math.min(
					900_000,
					Math.round(cooldown * 1.2),
				),
				SCANNER_SCALP_RISK_MAX_LEVERAGE: Math.max(1, maxLeverage - 1),
				SCANNER_SCALP_RISK_MAX_POSITION_PERCENT: Math.max(
					0.01,
					Number((maxPosition * 0.8).toFixed(4)),
				),
			},
		};
	}
	return {
		summary: "短线量化近期样本达标，可小幅优化效率，但仍需人工审批。",
		rationale:
			"仅在扣费后净收益为正、样本足够且胜率达标时，允许 guard 审核小幅放宽建议。",
		updates: {
			SCANNER_SCALP_QUANT_COOLDOWN_MS: Math.max(
				60_000,
				Math.round(cooldown * 0.9),
			),
			SCANNER_SCALP_QUANT_TOP_N: Math.min(
				3,
				numberOrFallback(currentRuntime.SCANNER_SCALP_QUANT_TOP_N, 1) + 1,
			),
		},
	};
}

function buildLlmPrompt(
	snapshot: ScalpQuantReviewSnapshot,
	currentRuntime: Record<string, unknown>,
): string {
	return `你是加密货币短线量化策略复盘助手。请只输出 JSON，不要 Markdown。

目标：根据短线量化 shadow/paper 统计，提出“需要人工审批”的参数优化提案。你不能直接开仓、不能切换 direct、不能自动放宽风控。

只能建议这些 runtime keys：
${SCALP_QUANT_OPTIMIZATION_ALLOWED_RUNTIME_KEYS.join(", ")}

硬性规则：
- 禁止输出 SCANNER_SCALP_QUANT_EXECUTION_MODE。
- 零成交时不得调整参数，只能建议进入受控冷启动采样，避免形成零样本死循环。
- 已有成交但样本不足、扣费后净收益为负或胜率不足时，只建议收紧：提高最低分、拉长冷却、降低频率、降低杠杆、降低仓位、降低每日亏损上限。
- 不要提高 SCANNER_SCALP_RISK_MAX_DAILY_LOSS_USDT。
- 不要放宽 SCANNER_SCALP_RISK_STOP_LOSS_PCT。
- 每次调整幅度要小。rationale 引用输入字段路径、原值、样本量和反证条件；证据不足时 updates 为空对象。

请输出：
{
  "summary": "一句话总结",
  "rationale": "简要理由",
  "updates": {
    "SCANNER_SCALP_QUANT_MIN_SCORE": 85
  }
}

当前参数：
${JSON.stringify(currentRuntime, null, 2)}

复盘快照：
${JSON.stringify(snapshot.llmReviewInput, null, 2)}

影子/纸面交易摘要：
${JSON.stringify(snapshot.shadow, null, 2)}

Gate 阻断摘要：
${JSON.stringify(snapshot.gate.byReason, null, 2)}`;
}

async function buildLlmProposal(
	snapshot: ScalpQuantReviewSnapshot,
	currentRuntime: Record<string, unknown>,
): Promise<{ payload: ScalpQuantOptimizationPayload; rawText: string }> {
	const { openai, modelName, apiKey } = await createRuntimeOpenAIClient();
	if (!apiKey) throw new Error("OPENAI_API_KEY 未配置，无法生成 LLM 提案");
	const response = await generateText({
		model: openai.chat(modelName),
		prompt: buildLlmPrompt(snapshot, currentRuntime),
		temperature: 0.1,
		maxOutputTokens: 1200,
	});
	return {
		payload: parseScalpQuantOptimizationLlmText(response.text),
		rawText: response.text,
	};
}

export async function createScalpQuantOptimizationProposal(options: {
	limit?: number;
	sinceMinutes?: number;
	useLlm?: boolean;
} = {}): Promise<ScalpQuantOptimizationRecord> {
	const sinceMinutes = Math.max(30, Math.min(24 * 60, Number(options.sinceMinutes || 240)));
	const limit = Math.max(20, Math.min(500, Number(options.limit || 120)));
	const [snapshot, currentRuntime] = await Promise.all([
		buildScalpQuantReviewSnapshot({ limit, sinceMinutes }),
		loadScalpQuantOptimizationCurrentRuntime(),
	]);
	if (options.useLlm !== false) {
		try {
			const llm = await buildLlmProposal(snapshot, currentRuntime);
			return await createScalpQuantOptimizationProposalFromPayload({
				source: "llm",
				reviewWindowMinutes: sinceMinutes,
				snapshot,
				payload: llm.payload,
				currentRuntime,
				llmRawText: llm.rawText,
			});
		} catch (error) {
			logger.warn(`LLM 短线量化优化提案失败，降级为确定性提案: ${String(error)}`);
		}
	}
	return await createScalpQuantOptimizationProposalFromPayload({
		source: "deterministic",
		reviewWindowMinutes: sinceMinutes,
		snapshot,
		payload: buildDeterministicProposal(snapshot, currentRuntime),
		currentRuntime,
	});
}

function runtimeUpdatesToScannerConfig(
	updates: Record<string, string>,
): Partial<ScannerRuntimeConfig> {
	const cfg: Partial<ScannerRuntimeConfig> = {};
	for (const [key, value] of Object.entries(updates)) {
		if (!isAllowedRuntimeKey(key)) continue;
		const field = RUNTIME_TO_SCANNER_FIELD[key];
		(cfg as Record<string, unknown>)[field] =
			RUNTIME_SPECS[key].type === "int" ? Number.parseInt(value, 10) : Number(value);
	}
	return cfg;
}

export async function applyScalpQuantOptimizationProposal(
	id: string,
	options: ScalpQuantOptimizationApplyOptions = {},
): Promise<ScalpQuantOptimizationRecord> {
	const proposal = await getScalpQuantOptimizationProposal(id);
	if (!proposal) throw new Error("短线量化优化提案不存在");
	if (proposal.status !== "proposed") {
		throw new Error(`短线量化优化提案状态不允许应用: ${proposal.status}`);
	}
	// 提案可能由旧版本生成；应用前必须使用当前 guard 重新校验，避免旧提案绕过新安全规则。
	const currentRuntime = await loadScalpQuantOptimizationCurrentRuntime();
	const revalidatedGuard = guardScalpQuantOptimizationProposal(
		proposal.proposal,
		proposal.snapshot,
		currentRuntime,
	);
	const approvedUpdates = revalidatedGuard.approvedUpdates || {};
	if (Object.keys(approvedUpdates).length === 0) {
		throw new Error("短线量化优化提案没有 guard 允许的可应用参数");
	}
	await saveScannerConfig(runtimeUpdatesToScannerConfig(approvedUpdates));
	const now = new Date().toISOString();
	await dbClient.execute({
		sql: `UPDATE scalp_quant_policy_proposals
		      SET status = ?, reviewed_at = ?, applied_at = ?, guard_json = ?, applied_runtime_json = ?
		      WHERE id = ?`,
		args: [
			"applied",
			now,
			now,
			JSON.stringify(revalidatedGuard),
			JSON.stringify(approvedUpdates),
			id,
		],
	});
	const updated = await getScalpQuantOptimizationProposal(id);
	if (!updated) throw new Error("短线量化优化提案应用后读取失败");
	if (options.auditSource) {
		try {
			await recordAgentDecisionAudit({
				decision: options.auditSummary || "短线量化优化提案应用参数",
				marketAnalysis:
					options.auditReason || proposal.proposal.summary || "guard 已允许参数应用",
				actionsTaken: JSON.stringify({
					proposalId: id,
					auditSource: options.auditSource,
					approvedUpdates,
					rejectedUpdates: revalidatedGuard.rejectedUpdates,
				}),
				result: JSON.stringify({
					proposalId: id,
					auditSource: options.auditSource,
					appliedRuntime: approvedUpdates,
					guard: revalidatedGuard,
				}),
			});
		} catch (error) {
			logger.warn(`记录短线量化优化提案应用审计失败: ${String(error)}`);
		}
	}
	return updated;
}

export async function rejectScalpQuantOptimizationProposal(
	id: string,
): Promise<ScalpQuantOptimizationRecord> {
	const proposal = await getScalpQuantOptimizationProposal(id);
	if (!proposal) throw new Error("短线量化优化提案不存在");
	if (proposal.status !== "proposed") return proposal;
	const now = new Date().toISOString();
	await dbClient.execute({
		sql: `UPDATE scalp_quant_policy_proposals
		      SET status = ?, reviewed_at = ?
		      WHERE id = ?`,
		args: ["rejected", now, id],
	});
	const updated = await getScalpQuantOptimizationProposal(id);
	if (!updated) throw new Error("短线量化优化提案拒绝后读取失败");
	return updated;
}
