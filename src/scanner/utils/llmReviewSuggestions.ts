/**
 * LLM 后验复盘参数建议队列。
 * 中文注释：该模块只处理“建议”和“人工应用”，不会让 LLM 直接交易或自动改参数。
 */
import { FORWARD_CAPTURE_PATTERN } from "./forwardCaptureLedger";
import { randomUUID } from "node:crypto";
import { createClient } from "../../database/runtimeClient";
import type { InValue } from "@libsql/core/api";
import { generateText } from "ai";
import { createRuntimeOpenAIClient } from "../../agents/llmConfig";
import {
	invalidateRuntimeConfigCache,
	setRuntimeConfigOverrides,
} from "../../utils/runtimeConfig";
import { getChinaTimeISO } from "../../utils/timeUtils";

const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

type DbRow = Record<string, unknown>;

export type ScannerReviewSuggestionStatus =
	| "pending"
	| "approved"
	| "rejected"
	| "applied"
	| "expired"
	| "failed";

export type ScannerReviewSuggestionDirection = "tighten" | "loosen";
export type ScannerReviewSuggestionRiskLevel = "low" | "medium" | "high";

export interface ScannerReviewSuggestionInput {
	scope: string;
	key: string;
	currentValue: unknown;
	suggestedValue: unknown;
	direction: ScannerReviewSuggestionDirection | string;
	evidenceSummary: string;
	reason: string;
	sampleSize: number;
	riskLevel?: ScannerReviewSuggestionRiskLevel | string;
}

export interface ScannerReviewSuggestionRecord {
	id: string;
	status: ScannerReviewSuggestionStatus;
	scope: string;
	key: string;
	currentValue: string;
	suggestedValue: string;
	direction: ScannerReviewSuggestionDirection;
	evidenceSummary: string;
	reason: string;
	sampleSize: number;
	riskLevel: ScannerReviewSuggestionRiskLevel;
	reviewWindowHours: number;
	sourceWindowStart?: string;
	sourceWindowEnd?: string;
	validation: Record<string, unknown>;
	applyResult?: Record<string, unknown>;
	createdAt: string;
	updatedAt: string;
	expiresAt: string;
	approvedBy?: string;
	approvedAt?: string;
	rejectedBy?: string;
	rejectedAt?: string;
	appliedBy?: string;
	appliedAt?: string;
}

export interface ScannerReviewSuggestionRejected {
	key: string;
	reasonCode: string;
	reason: string;
	raw: unknown;
}

export interface ScannerReviewValidationResult {
	accepted: ScannerReviewSuggestionRecord[];
	rejected: ScannerReviewSuggestionRejected[];
}

export interface ScannerLlmReviewSnapshot {
	generatedAt: string;
	window: {
		since: string;
		until: string;
		hours: number;
	};
	currentValues: Record<string, string>;
	forward: {
		total: number;
		pass: number;
		wait: number;
		block: number;
		checked: number;
		success: number;
		avgReturnPct: number;
	};
	reflection: {
		total: number;
		correct: number;
		accuracy: number;
		avgReturnPct: number;
	};
	gate: {
		total: number;
		byReason: Array<{ reasonCode: string; action: string; count: number }>;
	};
	positionCycle: {
		total: number;
		closedFeedback: number;
		realizedPnl: number;
	};
	executions: {
		total: number;
	};
	closeExecutions: {
		total: number;
		realizedPnl: number;
		missingPnl: number;
	};
	llmReviewInput: Record<string, unknown>;
}

export interface ScannerLlmReviewRunResult {
	status: "success" | "failed";
	source: "llm" | "payload";
	message?: string;
	snapshot: ScannerLlmReviewSnapshot;
	saved: ScannerReviewSuggestionRecord[];
	rejected: ScannerReviewSuggestionRejected[];
	rawText?: string;
	createdAt: string;
}

interface RuleBase {
	scope: string;
	label: string;
	minLoosenSamples: number;
}

interface GradeRule extends RuleBase {
	type: "grade";
	allowed: string[];
}

interface NumericRule extends RuleBase {
	type: "number";
	min: number;
	max: number;
	maxLoosenRatio: number;
	maxLoosenAbsolute?: number;
	tightenWhen: "increase" | "decrease";
}

interface BooleanRule extends RuleBase {
	type: "boolean";
	tightenValue: "true" | "false";
}

type SuggestionRule = GradeRule | NumericRule | BooleanRule;

const DEFAULT_REVIEW_RETENTION_DAYS = 30;
const DEFAULT_REVIEW_WINDOW_HOURS = 24;

const GRADE_ORDER = ["C", "B", "A", "S"];

const SUGGESTION_RULES: Record<string, SuggestionRule> = {
	SCANNER_DIRECT_OPEN_MIN_GRADE: {
		type: "grade",
		scope: "direct_open",
		label: "直开最低等级",
		minLoosenSamples: 30,
		allowed: ["A", "S"],
	},
	SCANNER_DIRECT_OPEN_MAX_LEVERAGE: {
		type: "number",
		scope: "direct_open",
		label: "直开最大杠杆",
		minLoosenSamples: 30,
		min: 1,
		max: 12,
		maxLoosenRatio: 0.25,
		maxLoosenAbsolute: 2,
		tightenWhen: "decrease",
	},
	SCANNER_DIRECT_OPEN_MAX_POSITION_PERCENT: {
		type: "number",
		scope: "direct_open",
		label: "直开单笔仓位上限",
		minLoosenSamples: 30,
		min: 0.005,
		max: 0.15,
		maxLoosenRatio: 0.25,
		maxLoosenAbsolute: 0.02,
		tightenWhen: "decrease",
	},
	SCANNER_DIRECT_OPEN_COOLDOWN_MS: {
		type: "number",
		scope: "direct_open",
		label: "直开冷却",
		minLoosenSamples: 30,
		min: 60_000,
		max: 3_600_000,
		maxLoosenRatio: 0.25,
		tightenWhen: "increase",
	},
	SCANNER_DIRECT_OPEN_RATE_LIMIT_PER_MINUTE: {
		type: "number",
		scope: "direct_open",
		label: "直开每分钟上限",
		minLoosenSamples: 30,
		min: 1,
		max: 6,
		maxLoosenRatio: 0.25,
		maxLoosenAbsolute: 1,
		tightenWhen: "decrease",
	},
	SCANNER_DIRECT_OPEN_TOP_N: {
		type: "number",
		scope: "direct_open",
		label: "直开排序 TopN",
		minLoosenSamples: 30,
		min: 1,
		max: 5,
		maxLoosenRatio: 0.25,
		maxLoosenAbsolute: 1,
		tightenWhen: "decrease",
	},
	SCANNER_DIRECT_OPEN_MAX_PER_DIRECTION: {
		type: "number",
		scope: "direct_open",
		label: "直开同方向上限",
		minLoosenSamples: 30,
		min: 1,
		max: 3,
		maxLoosenRatio: 0.25,
		maxLoosenAbsolute: 1,
		tightenWhen: "decrease",
	},
	SCANNER_DIRECT_OPEN_MAX_PER_CLUSTER: {
		type: "number",
		scope: "direct_open",
		label: "直开同板块上限",
		minLoosenSamples: 30,
		min: 1,
		max: 3,
		maxLoosenRatio: 0.25,
		maxLoosenAbsolute: 1,
		tightenWhen: "decrease",
	},
	SCANNER_SHORT_CYCLE_SCALP_COOLDOWN_MS: {
		type: "number",
		scope: "short_cycle",
		label: "scalp 冷却",
		minLoosenSamples: 30,
		min: 60_000,
		max: 1_800_000,
		maxLoosenRatio: 0.25,
		tightenWhen: "increase",
	},
	SCANNER_SHORT_CYCLE_SHORT_TERM_COOLDOWN_MS: {
		type: "number",
		scope: "short_cycle",
		label: "short_term 冷却",
		minLoosenSamples: 30,
		min: 120_000,
		max: 3_600_000,
		maxLoosenRatio: 0.25,
		tightenWhen: "increase",
	},
	SCANNER_SHORT_CYCLE_RATE_LIMIT_PER_MINUTE: {
		type: "number",
		scope: "short_cycle",
		label: "短周期每分钟上限",
		minLoosenSamples: 30,
		min: 1,
		max: 6,
		maxLoosenRatio: 0.25,
		maxLoosenAbsolute: 1,
		tightenWhen: "decrease",
	},
	SCANNER_SHORT_CYCLE_MAX_RECENT_LOSSES: {
		type: "number",
		scope: "short_cycle",
		label: "短周期亏损压力阈值",
		minLoosenSamples: 30,
		min: 1,
		max: 5,
		maxLoosenRatio: 0.25,
		maxLoosenAbsolute: 1,
		tightenWhen: "decrease",
	},
	SCANNER_SHORT_CYCLE_LOSS_PAUSE_MINUTES: {
		type: "number",
		scope: "short_cycle",
		label: "短周期亏损暂停分钟",
		minLoosenSamples: 30,
		min: 15,
		max: 240,
		maxLoosenRatio: 0.25,
		tightenWhen: "increase",
	},
	SCANNER_LOW_LIQUIDITY_MIN_GRADE: {
		type: "grade",
		scope: "scanner",
		label: "低流动性最低等级",
		minLoosenSamples: 40,
		allowed: ["A", "S"],
	},
	FORWARD_MIN_WIN_PROBABILITY: {
		type: "number",
		scope: "forward",
		label: "前瞻最低胜率",
		minLoosenSamples: 30,
		min: 0.45,
		max: 0.85,
		maxLoosenRatio: 0.08,
		maxLoosenAbsolute: 0.05,
		tightenWhen: "increase",
	},
	FORWARD_MIN_RISK_REWARD: {
		type: "number",
		scope: "forward",
		label: "前瞻最低 RR",
		minLoosenSamples: 30,
		min: 0.35,
		max: 2.5,
		maxLoosenRatio: 0.15,
		maxLoosenAbsolute: 0.15,
		tightenWhen: "increase",
	},
	FORWARD_MAX_UNCERTAINTY: {
		type: "number",
		scope: "forward",
		label: "前瞻最大不确定性",
		minLoosenSamples: 30,
		min: 0.1,
		max: 0.8,
		maxLoosenRatio: 0.12,
		maxLoosenAbsolute: 0.06,
		tightenWhen: "decrease",
	},
	FORWARD_WAIT_AS_BLOCK: {
		type: "boolean",
		scope: "forward",
		label: "前瞻等待作为阻止",
		minLoosenSamples: 30,
		tightenValue: "true",
	},
};

let ensurePromise: Promise<void> | null = null;

function runtimeKey(key: string): string {
	return key.startsWith("runtime:") ? key : `runtime:${key}`;
}

function nowIso(now?: Date): string {
	return (now || new Date()).toISOString();
}

function addDays(date: Date, days: number): Date {
	return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

function normalizeKey(value: unknown): string {
	return String(value || "")
		.trim()
		.replace(/^runtime:/, "")
		.toUpperCase();
}

function normalizeText(value: unknown): string {
	return String(value ?? "").trim();
}

function normalizeRiskLevel(value: unknown): ScannerReviewSuggestionRiskLevel {
	const text = normalizeText(value).toLowerCase();
	return text === "high" || text === "medium" || text === "low"
		? text
		: "medium";
}

function normalizeDirection(
	value: unknown,
): ScannerReviewSuggestionDirection | undefined {
	const text = normalizeText(value).toLowerCase();
	return text === "tighten" || text === "loosen" ? text : undefined;
}

function normalizeBoolValue(value: unknown): string | undefined {
	const text = normalizeText(value).toLowerCase();
	if (["true", "1", "yes", "on"].includes(text)) return "true";
	if (["false", "0", "no", "off"].includes(text)) return "false";
	return undefined;
}

function gradeRank(value: string): number {
	return GRADE_ORDER.indexOf(value.toUpperCase());
}

function rejectSuggestion(
	raw: unknown,
	key: string,
	reasonCode: string,
	reason: string,
): ScannerReviewSuggestionRejected {
	return { key, reasonCode, reason, raw };
}

function compareDirection(
	rule: NumericRule,
	current: number,
	suggested: number,
) {
	if (suggested === current) return "same";
	const increased = suggested > current;
	if (rule.tightenWhen === "increase") {
		return increased ? "tighten" : "loosen";
	}
	return increased ? "loosen" : "tighten";
}

function numericLoosenTooWide(
	rule: NumericRule,
	current: number,
	suggested: number,
): boolean {
	const delta = Math.abs(suggested - current);
	const ratioBase = Math.max(Math.abs(current), 0.000001);
	const ratio = delta / ratioBase;
	const absoluteLimit = rule.maxLoosenAbsolute ?? Number.POSITIVE_INFINITY;
	return ratio > rule.maxLoosenRatio || delta > absoluteLimit;
}

function validateOneSuggestion(
	raw: unknown,
	options: {
		currentValues?: Record<string, unknown>;
		reviewWindowHours: number;
		now: Date;
		sourceWindowStart?: string;
		sourceWindowEnd?: string;
	},
): {
	record?: ScannerReviewSuggestionRecord;
	rejected?: ScannerReviewSuggestionRejected;
} {
	const item = (raw || {}) as ScannerReviewSuggestionInput;
	const key = normalizeKey(item.key);
	const rule = SUGGESTION_RULES[key];
	if (!rule) {
		return {
			rejected: rejectSuggestion(
				raw,
				key,
				"key_not_allowed",
				"参数不在 LLM 建议 allowlist 中",
			),
		};
	}

	const direction = normalizeDirection(item.direction);
	if (!direction) {
		return {
			rejected: rejectSuggestion(
				raw,
				key,
				"direction_invalid",
				"建议方向必须是 tighten 或 loosen",
			),
		};
	}

	const evidenceSummary = normalizeText(item.evidenceSummary);
	const reason = normalizeText(item.reason);
	if (!evidenceSummary || !reason) {
		return {
			rejected: rejectSuggestion(
				raw,
				key,
				"evidence_required",
				"建议必须包含证据摘要和理由",
			),
		};
	}

	const sampleSize = Math.floor(Number(item.sampleSize || 0));
	if (!Number.isFinite(sampleSize) || sampleSize <= 0) {
		return {
			rejected: rejectSuggestion(
				raw,
				key,
				"sample_size_invalid",
				"建议必须包含有效样本数",
			),
		};
	}
	if (direction === "loosen" && sampleSize < rule.minLoosenSamples) {
		return {
			rejected: rejectSuggestion(
				raw,
				key,
				"loosen_sample_too_small",
				"放宽建议样本数不足",
			),
		};
	}

	const currentValue = normalizeText(
		options.currentValues?.[key] ?? item.currentValue,
	);
	const suggestedValue = normalizeText(item.suggestedValue);
	if (!currentValue || !suggestedValue) {
		return {
			rejected: rejectSuggestion(
				raw,
				key,
				"value_required",
				"建议必须包含当前值和建议值",
			),
		};
	}

	if (rule.type === "grade") {
		const currentGrade = currentValue.toUpperCase();
		const suggestedGrade = suggestedValue.toUpperCase();
		if (gradeRank(currentGrade) < 0 || gradeRank(suggestedGrade) < 0) {
			return {
				rejected: rejectSuggestion(
					raw,
					key,
					"grade_invalid",
					"等级值不在允许范围内",
				),
			};
		}
		const delta = gradeRank(suggestedGrade) - gradeRank(currentGrade);
		const actualDirection =
			delta > 0 ? "tighten" : delta < 0 ? "loosen" : "same";
		if (actualDirection === "same") {
			return {
				rejected: rejectSuggestion(
					raw,
					key,
					"value_unchanged",
					"建议值与当前值相同",
				),
			};
		}
		if (actualDirection !== direction) {
			return {
				rejected: rejectSuggestion(
					raw,
					key,
					"direction_mismatch",
					"建议方向与数值变化不一致",
				),
			};
		}
		if (direction === "loosen" && Math.abs(delta) > 1) {
			return {
				rejected: rejectSuggestion(
					raw,
					key,
					"grade_loosen_too_wide",
					"等级放宽最多只能降低一档",
				),
			};
		}
		if (
			!rule.allowed.includes(currentGrade) ||
			!rule.allowed.includes(suggestedGrade)
		) {
			return {
				rejected: rejectSuggestion(
					raw,
					key,
					"grade_invalid",
					"等级值不在该参数允许范围内",
				),
			};
		}
	}

	if (rule.type === "number") {
		const currentNumber = Number.parseFloat(currentValue);
		const suggestedNumber = Number.parseFloat(suggestedValue);
		if (!Number.isFinite(currentNumber) || !Number.isFinite(suggestedNumber)) {
			return {
				rejected: rejectSuggestion(
					raw,
					key,
					"number_invalid",
					"数值参数必须是有效数字",
				),
			};
		}
		const actualDirection = compareDirection(
			rule,
			currentNumber,
			suggestedNumber,
		);
		if (actualDirection === "same") {
			return {
				rejected: rejectSuggestion(
					raw,
					key,
					"value_unchanged",
					"建议值与当前值相同",
				),
			};
		}
		if (actualDirection !== direction) {
			return {
				rejected: rejectSuggestion(
					raw,
					key,
					"direction_mismatch",
					"建议方向与数值变化不一致",
				),
			};
		}
		if (
			direction === "loosen" &&
			numericLoosenTooWide(rule, currentNumber, suggestedNumber)
		) {
			return {
				rejected: rejectSuggestion(
					raw,
					key,
					"numeric_loosen_too_wide",
					"数值放宽幅度超过单次上限",
				),
			};
		}
		if (suggestedNumber < rule.min || suggestedNumber > rule.max) {
			return {
				rejected: rejectSuggestion(
					raw,
					key,
					"number_out_of_range",
					"建议值超出允许范围",
				),
			};
		}
	}

	if (rule.type === "boolean") {
		const currentBool = normalizeBoolValue(currentValue);
		const suggestedBool = normalizeBoolValue(suggestedValue);
		if (!currentBool || !suggestedBool) {
			return {
				rejected: rejectSuggestion(
					raw,
					key,
					"boolean_invalid",
					"布尔参数必须是 true/false",
				),
			};
		}
		if (currentBool === suggestedBool) {
			return {
				rejected: rejectSuggestion(
					raw,
					key,
					"value_unchanged",
					"建议值与当前值相同",
				),
			};
		}
		const actualDirection =
			suggestedBool === rule.tightenValue ? "tighten" : "loosen";
		if (actualDirection !== direction) {
			return {
				rejected: rejectSuggestion(
					raw,
					key,
					"direction_mismatch",
					"建议方向与布尔值变化不一致",
				),
			};
		}
	}

	const createdAt = nowIso(options.now);
	return {
		record: {
			id: randomUUID(),
			status: "pending",
			scope: rule.scope,
			key,
			currentValue,
			suggestedValue,
			direction,
			evidenceSummary,
			reason,
			sampleSize,
			riskLevel: normalizeRiskLevel(item.riskLevel),
			reviewWindowHours: options.reviewWindowHours,
			sourceWindowStart: options.sourceWindowStart,
			sourceWindowEnd: options.sourceWindowEnd,
			validation: {
				rule: rule.label,
				minLoosenSamples: rule.minLoosenSamples,
			},
			createdAt,
			updatedAt: createdAt,
			expiresAt: addDays(
				options.now,
				DEFAULT_REVIEW_RETENTION_DAYS,
			).toISOString(),
		},
	};
}

export function validateScannerReviewSuggestions(
	payload: unknown,
	options: {
		currentValues?: Record<string, unknown>;
		reviewWindowHours?: number;
		now?: Date;
		sourceWindowStart?: string;
		sourceWindowEnd?: string;
	} = {},
): ScannerReviewValidationResult {
	const now = options.now || new Date();
	let parsed = payload;
	if (typeof payload === "string") {
		try {
			parsed = JSON.parse(payload);
		} catch {
			return {
				accepted: [],
				rejected: [
					rejectSuggestion(
						payload,
						"",
						"json_invalid",
						"LLM 输出不是合法 JSON",
					),
				],
			};
		}
	}
	const parsedObject =
		parsed && typeof parsed === "object"
			? (parsed as { suggestions?: unknown })
			: {};
	const suggestions = Array.isArray(parsedObject.suggestions)
		? parsedObject.suggestions
		: [];
	if (suggestions.length === 0) {
		return {
			accepted: [],
			rejected: [
				rejectSuggestion(
					parsed,
					"",
					"suggestions_empty",
					"LLM 输出缺少 suggestions 数组",
				),
			],
		};
	}

	const accepted: ScannerReviewSuggestionRecord[] = [];
	const rejected: ScannerReviewSuggestionRejected[] = [];
	for (const raw of suggestions) {
		const result = validateOneSuggestion(raw, {
			currentValues: options.currentValues,
			reviewWindowHours:
				options.reviewWindowHours || DEFAULT_REVIEW_WINDOW_HOURS,
			now,
			sourceWindowStart: options.sourceWindowStart,
			sourceWindowEnd: options.sourceWindowEnd,
		});
		if (result.record) accepted.push(result.record);
		if (result.rejected) rejected.push(result.rejected);
	}
	return { accepted, rejected };
}

export function getScannerReviewSuggestionAllowedKeys(): string[] {
	return Object.keys(SUGGESTION_RULES).sort();
}

export async function ensureScannerReviewSuggestionTables(): Promise<void> {
	if (!ensurePromise) {
		ensurePromise = dbClient
			.executeMultiple(`
CREATE TABLE IF NOT EXISTS scanner_review_suggestions (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  scope TEXT NOT NULL,
  config_key TEXT NOT NULL,
  current_value TEXT NOT NULL,
  suggested_value TEXT NOT NULL,
  direction TEXT NOT NULL,
  evidence_summary TEXT NOT NULL,
  llm_reason TEXT NOT NULL,
  sample_size INTEGER NOT NULL,
  risk_level TEXT NOT NULL,
  review_window_hours INTEGER NOT NULL,
  source_window_start TEXT,
  source_window_end TEXT,
  validation_json TEXT NOT NULL DEFAULT '{}',
  apply_result_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  approved_by TEXT,
  approved_at TEXT,
  rejected_by TEXT,
  rejected_at TEXT,
  applied_by TEXT,
  applied_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_scanner_review_suggestions_status ON scanner_review_suggestions(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scanner_review_suggestions_key ON scanner_review_suggestions(config_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scanner_review_suggestions_expires ON scanner_review_suggestions(expires_at);
CREATE TABLE IF NOT EXISTS scanner_review_suggestion_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  suggestion_id TEXT NOT NULL,
  action TEXT NOT NULL,
  actor TEXT,
  old_status TEXT,
  new_status TEXT,
  old_value TEXT,
  new_value TEXT,
  reason TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scanner_review_suggestion_audit_suggestion ON scanner_review_suggestion_audit(suggestion_id, created_at DESC);
			`)
			.then(() => undefined);
	}
	return ensurePromise;
}

function safeJsonParse(value: unknown): Record<string, unknown> {
	if (!value) return {};
	try {
		const parsed = JSON.parse(String(value));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? parsed
			: {};
	} catch {
		return {};
	}
}

async function tableExists(table: string): Promise<boolean> {
	try {
		const result = await dbClient.execute({
			sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
			args: [table],
		});
		return result.rows.length > 0;
	} catch {
		return false;
	}
}

function numberFromRow(row: DbRow | undefined, key: string): number {
	const value = row?.[key];
	const parsed = Number(value || 0);
	return Number.isFinite(parsed) ? parsed : 0;
}

function compactReasonRows(rows: DbRow[]) {
	return rows.map((row) => ({
		reasonCode: String(row.reason_code || row.reasonCode || "unknown"),
		action: String(row.action || "unknown"),
		count: numberFromRow(row, "count"),
	}));
}

function rowToSuggestion(row: DbRow): ScannerReviewSuggestionRecord {
	return {
		id: String(row.id || ""),
		status: String(row.status || "pending") as ScannerReviewSuggestionStatus,
		scope: String(row.scope || ""),
		key: String(row.config_key || ""),
		currentValue: String(row.current_value || ""),
		suggestedValue: String(row.suggested_value || ""),
		direction: String(
			row.direction || "tighten",
		) as ScannerReviewSuggestionDirection,
		evidenceSummary: String(row.evidence_summary || ""),
		reason: String(row.llm_reason || ""),
		sampleSize: Number(row.sample_size || 0),
		riskLevel: String(
			row.risk_level || "medium",
		) as ScannerReviewSuggestionRiskLevel,
		reviewWindowHours: Number(
			row.review_window_hours || DEFAULT_REVIEW_WINDOW_HOURS,
		),
		sourceWindowStart: row.source_window_start
			? String(row.source_window_start)
			: undefined,
		sourceWindowEnd: row.source_window_end
			? String(row.source_window_end)
			: undefined,
		validation: safeJsonParse(row.validation_json),
		applyResult: safeJsonParse(row.apply_result_json),
		createdAt: String(row.created_at || ""),
		updatedAt: String(row.updated_at || ""),
		expiresAt: String(row.expires_at || ""),
		approvedBy: row.approved_by ? String(row.approved_by) : undefined,
		approvedAt: row.approved_at ? String(row.approved_at) : undefined,
		rejectedBy: row.rejected_by ? String(row.rejected_by) : undefined,
		rejectedAt: row.rejected_at ? String(row.rejected_at) : undefined,
		appliedBy: row.applied_by ? String(row.applied_by) : undefined,
		appliedAt: row.applied_at ? String(row.applied_at) : undefined,
	};
}

async function getSuggestion(
	id: string,
): Promise<ScannerReviewSuggestionRecord | null> {
	await ensureScannerReviewSuggestionTables();
	const result = await dbClient.execute({
		sql: "SELECT * FROM scanner_review_suggestions WHERE id = ? LIMIT 1",
		args: [id],
	});
	const row = result.rows[0] as DbRow | undefined;
	return row ? rowToSuggestion(row) : null;
}

async function recordAudit(params: {
	suggestionId: string;
	action: string;
	actor?: string;
	oldStatus?: string;
	newStatus?: string;
	oldValue?: string;
	newValue?: string;
	reason?: string;
	metadata?: Record<string, unknown>;
}) {
	await dbClient.execute({
		sql: `INSERT INTO scanner_review_suggestion_audit
			(suggestion_id, action, actor, old_status, new_status, old_value, new_value, reason, metadata_json, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		args: [
			params.suggestionId,
			params.action,
			params.actor || null,
			params.oldStatus || null,
			params.newStatus || null,
			params.oldValue || null,
			params.newValue || null,
			params.reason || null,
			JSON.stringify(params.metadata || {}),
			getChinaTimeISO(),
		],
	});
}

export async function saveScannerReviewSuggestions(
	suggestions: ScannerReviewSuggestionRecord[],
): Promise<void> {
	await ensureScannerReviewSuggestionTables();
	for (const item of suggestions) {
		await dbClient.execute({
			sql: `INSERT OR IGNORE INTO scanner_review_suggestions
				(id, status, scope, config_key, current_value, suggested_value, direction, evidence_summary, llm_reason, sample_size, risk_level, review_window_hours, source_window_start, source_window_end, validation_json, apply_result_json, created_at, updated_at, expires_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			args: [
				item.id,
				item.status,
				item.scope,
				item.key,
				item.currentValue,
				item.suggestedValue,
				item.direction,
				item.evidenceSummary,
				item.reason,
				item.sampleSize,
				item.riskLevel,
				item.reviewWindowHours,
				item.sourceWindowStart || null,
				item.sourceWindowEnd || null,
				JSON.stringify(item.validation || {}),
				JSON.stringify(item.applyResult || {}),
				item.createdAt,
				item.updatedAt,
				item.expiresAt,
			],
		});
		await recordAudit({
			suggestionId: item.id,
			action: "created",
			newStatus: item.status,
			newValue: item.suggestedValue,
			metadata: { key: item.key, direction: item.direction },
		});
	}
}

export async function listScannerReviewSuggestions(
	options: {
		status?: ScannerReviewSuggestionStatus | string;
		limit?: number;
	} = {},
): Promise<ScannerReviewSuggestionRecord[]> {
	await ensureScannerReviewSuggestionTables();
	const limit = Math.max(
		1,
		Math.min(200, Math.floor(Number(options.limit || 50))),
	);
	const args: InValue[] = [];
	let where = "";
	if (options.status) {
		where = "WHERE status = ?";
		args.push(String(options.status));
	}
	args.push(limit);
	const result = await dbClient.execute({
		sql: `SELECT * FROM scanner_review_suggestions ${where} ORDER BY created_at DESC LIMIT ?`,
		args,
	});
	return result.rows.map((row) => rowToSuggestion(row as DbRow));
}

export async function approveScannerReviewSuggestion(
	id: string,
	options: { actor?: string } = {},
): Promise<ScannerReviewSuggestionRecord | null> {
	await ensureScannerReviewSuggestionTables();
	const existing = await getSuggestion(id);
	if (!existing || existing.status !== "pending") return existing;
	const now = getChinaTimeISO();
	await dbClient.execute({
		sql: `UPDATE scanner_review_suggestions
			SET status = 'approved', approved_by = ?, approved_at = ?, updated_at = ?
			WHERE id = ? AND status = 'pending'`,
		args: [options.actor || null, now, now, id],
	});
	await recordAudit({
		suggestionId: id,
		action: "approved",
		actor: options.actor,
		oldStatus: existing.status,
		newStatus: "approved",
	});
	return getSuggestion(id);
}

export async function rejectScannerReviewSuggestion(
	id: string,
	options: { actor?: string; reason?: string } = {},
): Promise<ScannerReviewSuggestionRecord | null> {
	await ensureScannerReviewSuggestionTables();
	const existing = await getSuggestion(id);
	if (!existing || existing.status !== "pending") return existing;
	const now = getChinaTimeISO();
	await dbClient.execute({
		sql: `UPDATE scanner_review_suggestions
			SET status = 'rejected', rejected_by = ?, rejected_at = ?, updated_at = ?,
				apply_result_json = ?
			WHERE id = ? AND status = 'pending'`,
		args: [
			options.actor || null,
			now,
			now,
			JSON.stringify({ reason: options.reason || "人工拒绝" }),
			id,
		],
	});
	await recordAudit({
		suggestionId: id,
		action: "rejected",
		actor: options.actor,
		oldStatus: existing.status,
		newStatus: "rejected",
		reason: options.reason,
	});
	return getSuggestion(id);
}

async function readRuntimeConfigValue(
	key: string,
): Promise<string | undefined> {
	try {
		const result = await dbClient.execute({
			sql: "SELECT value FROM system_config WHERE key = ? LIMIT 1",
			args: [runtimeKey(key)],
		});
		const value = result.rows[0]?.value;
		if (value !== undefined && value !== null) return String(value);
	} catch {}
	const envValue = process.env[normalizeKey(key)];
	return envValue === undefined ? undefined : String(envValue);
}

async function loadAllowedCurrentValues(): Promise<Record<string, string>> {
	const values: Record<string, string> = {};
	for (const key of getScannerReviewSuggestionAllowedKeys()) {
		const value = await readRuntimeConfigValue(key);
		if (value !== undefined) values[key] = value;
	}
	return values;
}

export async function buildScannerLlmReviewSnapshot(
	options: {
		windowHours?: number;
		limit?: number;
		now?: Date;
	} = {},
): Promise<ScannerLlmReviewSnapshot> {
	const now = options.now || new Date();
	const windowHours = Math.max(
		1,
		Math.min(168, Math.floor(Number(options.windowHours || 24))),
	);
	const limit = Math.max(
		10,
		Math.min(500, Math.floor(Number(options.limit || 100))),
	);
	const since = new Date(now.getTime() - windowHours * 60 * 60 * 1000);
	const sinceIso = since.toISOString();
	const untilIso = now.toISOString();
	const sinceMs = since.getTime();
	const untilMs = now.getTime();

	const currentValues = await loadAllowedCurrentValues();

	let forward = {
		total: 0,
		pass: 0,
		wait: 0,
		block: 0,
		checked: 0,
		success: 0,
		avgReturnPct: 0,
	};
	if (await tableExists("scanner_forward_evaluations")) {
		const result = await dbClient.execute({
			sql: `SELECT
					COUNT(*) AS total,
					SUM(CASE WHEN decision = 'pass' THEN 1 ELSE 0 END) AS pass,
					SUM(CASE WHEN decision = 'wait' THEN 1 ELSE 0 END) AS wait,
					SUM(CASE WHEN decision = 'block' THEN 1 ELSE 0 END) AS block,
					SUM(CASE WHEN outcome_status = 'resolved' THEN 1 ELSE 0 END) AS checked,
					SUM(CASE WHEN outcome_success = 1 THEN 1 ELSE 0 END) AS success,
					AVG(CASE WHEN outcome_return_pct IS NOT NULL THEN outcome_return_pct ELSE NULL END) AS avgReturnPct
				FROM scanner_forward_evaluations
				WHERE forward_dedupe_key GLOB ? AND timestamp BETWEEN ? AND ?`,
			args: [FORWARD_CAPTURE_PATTERN, sinceMs, untilMs],
		});
		const row = result.rows[0] as DbRow | undefined;
		forward = {
			total: numberFromRow(row, "total"),
			pass: numberFromRow(row, "pass"),
			wait: numberFromRow(row, "wait"),
			block: numberFromRow(row, "block"),
			checked: numberFromRow(row, "checked"),
			success: numberFromRow(row, "success"),
			avgReturnPct: numberFromRow(row, "avgReturnPct"),
		};
	}

	let reflection = {
		total: 0,
		correct: 0,
		accuracy: 0,
		avgReturnPct: 0,
	};
	if (await tableExists("signal_reflections")) {
		const result = await dbClient.execute({
			sql: `SELECT
					COUNT(*) AS total,
					SUM(CASE WHEN was_correct = 1 THEN 1 ELSE 0 END) AS correct,
					AVG(CASE WHEN return_pct IS NOT NULL THEN return_pct ELSE NULL END) AS avgReturnPct
				FROM signal_reflections
				WHERE julianday(evaluated_at) BETWEEN julianday(?) AND julianday(?)`,
			args: [sinceIso, untilIso],
		});
		const row = result.rows[0] as DbRow | undefined;
		const total = numberFromRow(row, "total");
		const correct = numberFromRow(row, "correct");
		reflection = {
			total,
			correct,
			accuracy: total > 0 ? correct / total : 0,
			avgReturnPct: numberFromRow(row, "avgReturnPct"),
		};
	}

	let gate: ScannerLlmReviewSnapshot["gate"] = { total: 0, byReason: [] };
	if (await tableExists("scanner_gate_events")) {
		const totalResult = await dbClient.execute({
			sql: "SELECT COUNT(*) AS total FROM scanner_gate_events WHERE julianday(created_at) BETWEEN julianday(?) AND julianday(?)",
			args: [sinceIso, untilIso],
		});
		const reasonResult = await dbClient.execute({
			sql: `SELECT reason_code, action, COUNT(*) AS count
				FROM scanner_gate_events
				WHERE julianday(created_at) BETWEEN julianday(?) AND julianday(?)
				GROUP BY reason_code, action
				ORDER BY count DESC
				LIMIT ?`,
			args: [sinceIso, untilIso, Math.min(20, limit)],
		});
		gate = {
			total: numberFromRow(totalResult.rows[0] as DbRow | undefined, "total"),
			byReason: compactReasonRows(reasonResult.rows as DbRow[]),
		};
	}

	let positionCycle = { total: 0, closedFeedback: 0, realizedPnl: 0 };
	if (await tableExists("position_cycle_candidates")) {
		const result = await dbClient.execute({
			sql: `SELECT
					COUNT(*) AS total,
					SUM(CASE WHEN status = 'closed_feedback' THEN 1 ELSE 0 END) AS closedFeedback,
					SUM(CASE WHEN realized_pnl IS NOT NULL THEN realized_pnl ELSE 0 END) AS realizedPnl
				FROM position_cycle_candidates
				WHERE julianday(created_at) BETWEEN julianday(?) AND julianday(?)
					OR julianday(updated_at) BETWEEN julianday(?) AND julianday(?)
					OR julianday(closed_at) BETWEEN julianday(?) AND julianday(?)`,
			args: [sinceIso, untilIso, sinceIso, untilIso, sinceIso, untilIso],
		});
		const row = result.rows[0] as DbRow | undefined;
		positionCycle = {
			total: numberFromRow(row, "total"),
			closedFeedback: numberFromRow(row, "closedFeedback"),
			realizedPnl: numberFromRow(row, "realizedPnl"),
		};
	}

	let executions = { total: 0 };
	if (await tableExists("scanner_executions")) {
		const result = await dbClient.execute({
			sql: "SELECT COUNT(*) AS total FROM scanner_executions WHERE julianday(created_at) BETWEEN julianday(?) AND julianday(?)",
			args: [sinceIso, untilIso],
		});
		executions = {
			total: numberFromRow(result.rows[0] as DbRow | undefined, "total"),
		};
	}

	// positions contains active exposure only; realized closes (including partial closes) live in trades.
	let closeExecutions = { total: 0, realizedPnl: 0, missingPnl: 0 };
	if (await tableExists("trades")) {
		const result = await dbClient.execute({
			sql: `SELECT
					COUNT(*) AS total,
					COALESCE(SUM(pnl), 0) AS realizedPnl,
					SUM(CASE WHEN pnl IS NULL THEN 1 ELSE 0 END) AS missingPnl
				FROM trades
				WHERE type = 'close' AND status = 'filled'
					AND julianday(timestamp) BETWEEN julianday(?) AND julianday(?)`,
			args: [sinceIso, untilIso],
		});
		const row = result.rows[0] as DbRow | undefined;
		closeExecutions = {
			total: numberFromRow(row, "total"),
			realizedPnl: numberFromRow(row, "realizedPnl"),
			missingPnl: numberFromRow(row, "missingPnl"),
		};
	}

	const llmReviewInput = {
		window: { since: sinceIso, until: untilIso, hours: windowHours },
		forward,
		reflection,
		gate,
		positionCycle,
		executions,
		closeExecutions,
		currentValues,
		allowedKeys: getScannerReviewSuggestionAllowedKeys(),
	};

	return {
		generatedAt: untilIso,
		window: { since: sinceIso, until: untilIso, hours: windowHours },
		currentValues,
		forward,
		reflection,
		gate,
		positionCycle,
		executions,
		closeExecutions,
		llmReviewInput,
	};
}

function extractJsonFromText(text: string): unknown {
	const raw = String(text || "").trim();
	if (!raw) throw new Error("LLM 后验复盘返回空响应");
	try {
		return JSON.parse(raw);
	} catch {}
	const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];
	if (fenced) {
		try {
			return JSON.parse(fenced.trim());
		} catch {}
	}
	const start = raw.indexOf("{");
	const end = raw.lastIndexOf("}");
	if (start >= 0 && end > start) {
		try {
			return JSON.parse(raw.slice(start, end + 1));
		} catch {}
	}
	throw new Error("LLM 后验复盘未返回有效 JSON");
}

function buildScannerLlmReviewPrompt(
	snapshot: ScannerLlmReviewSnapshot,
): string {
	return `你是 quant.ai 的 Scanner 后验复盘助手。只输出 JSON，不要 Markdown。
目标：根据最近 ${snapshot.window.hours} 小时 Scanner 信号、gate、前瞻评估、候选闭环和已平仓结果，生成“需要人工审批”的参数建议。

硬性约束：
- 你不能下单、平仓、加仓、减仓，也不能要求系统自动执行交易。
- 你只能建议 allowlist 中的 runtime 参数：${getScannerReviewSuggestionAllowedKeys().join(", ")}
- 禁止建议 API key、交易所、模型配置、账户级止损/止盈、profile 出场参数。
- 放宽建议必须有充分样本，且只能小幅放宽；样本不足时只建议收紧或观察。
- evidenceSummary 引用快照字段路径及原值，reason 写出推翻建议的条件；证据不足可返回空 suggestions。
- 每条建议必须包含 evidenceSummary、reason、sampleSize、direction。
- closeExecutions 是全账户已成交平仓记录，包含分批平仓，不是完整仓位数，也不是扫描策略独立绩效。missingPnl 表示盈亏缺失记录，不得把它们当作零盈亏样本；不得仅据全账户盈亏放宽扫描参数。

输出格式：
{
  "suggestions": [
    {
      "scope": "scanner|direct_open|short_cycle|forward",
      "key": "FORWARD_MIN_RISK_REWARD",
      "currentValue": "0.55",
      "suggestedValue": "0.65",
      "direction": "tighten|loosen",
      "evidenceSummary": "中文证据摘要",
      "reason": "中文理由",
      "sampleSize": 30,
      "riskLevel": "low|medium|high"
    }
  ]
}

复盘快照：
${JSON.stringify(snapshot.llmReviewInput, null, 2)}`;
}

export async function createScannerLlmReviewSuggestionsFromPayload(params: {
	payload: unknown;
	snapshot: ScannerLlmReviewSnapshot;
	source?: string;
}): Promise<
	ScannerReviewValidationResult & { saved: ScannerReviewSuggestionRecord[] }
> {
	const validation = validateScannerReviewSuggestions(params.payload, {
		currentValues: params.snapshot.currentValues,
		reviewWindowHours: params.snapshot.window.hours,
		sourceWindowStart: params.snapshot.window.since,
		sourceWindowEnd: params.snapshot.window.until,
	});
	const saved = validation.accepted.map((item) => ({
		...item,
		validation: {
			...item.validation,
			source: params.source || "llm",
			generatedAt: params.snapshot.generatedAt,
		},
	}));
	await saveScannerReviewSuggestions(saved);
	return { ...validation, saved };
}

export async function runScannerLlmReview(
	options: {
		windowHours?: number;
		limit?: number;
		payload?: unknown;
		useLlm?: boolean;
	} = {},
): Promise<ScannerLlmReviewRunResult> {
	const snapshot = await buildScannerLlmReviewSnapshot(options);
	try {
		if (options.payload) {
			const result = await createScannerLlmReviewSuggestionsFromPayload({
				payload: options.payload,
				snapshot,
				source: "payload",
			});
			return {
				status: "success",
				source: "payload",
				snapshot,
				saved: result.saved,
				rejected: result.rejected,
				createdAt: getChinaTimeISO(),
			};
		}
		if (options.useLlm === false) {
			return {
				status: "success",
				source: "payload",
				message: "未启用 LLM，本次仅生成复盘快照",
				snapshot,
				saved: [],
				rejected: [],
				createdAt: getChinaTimeISO(),
			};
		}
		const { openai, modelName, apiKey } = await createRuntimeOpenAIClient();
		if (!apiKey)
			throw new Error("OPENAI_API_KEY 未配置，无法运行 LLM 后验复盘");
		const response = await generateText({
			model: openai.chat(modelName),
			prompt: buildScannerLlmReviewPrompt(snapshot),
			temperature: 0.1,
			maxOutputTokens: 1600,
			abortSignal: AbortSignal.timeout(120_000),
			maxRetries: 0,
		});
		const payload = extractJsonFromText(response.text);
		const result = await createScannerLlmReviewSuggestionsFromPayload({
			payload,
			snapshot,
			source: "llm",
		});
		return {
			status: "success",
			source: "llm",
			snapshot,
			saved: result.saved,
			rejected: result.rejected,
			rawText: response.text,
			createdAt: getChinaTimeISO(),
		};
	} catch (error) {
		return {
			status: "failed",
			source: "llm",
			message: error instanceof Error ? error.message : String(error),
			snapshot,
			saved: [],
			rejected: [],
			createdAt: getChinaTimeISO(),
		};
	}
}

async function defaultApplyRuntimeValue(
	key: string,
	value: string,
): Promise<void> {
	const now = getChinaTimeISO();
	await dbClient.execute(`CREATE TABLE IF NOT EXISTS system_config (
  key TEXT PRIMARY KEY,
  value TEXT,
  description TEXT,
  updated_at TEXT
)`);
	await dbClient.execute({
		sql: `INSERT OR REPLACE INTO system_config (key, value, description, updated_at)
			VALUES (?, ?, ?, ?)`,
		args: [runtimeKey(key), value, "LLM 后验复盘建议人工应用", now],
	});
	process.env[normalizeKey(key)] = value;
	invalidateRuntimeConfigCache([key]);
	setRuntimeConfigOverrides({ [key]: value });
	const [
		{ applyScannerConfigToInstance, loadScannerConfig },
		{ getMarketScanner },
	] = await Promise.all([import("../config"), import("../marketScanner")]);
	const scanner = getMarketScanner();
	const cfg = await loadScannerConfig();
	applyScannerConfigToInstance(scanner, cfg);
}

async function markSuggestionFailed(
	existing: ScannerReviewSuggestionRecord,
	options: {
		actor?: string;
		reasonCode: string;
		reason: string;
		currentValue?: string;
	},
): Promise<ScannerReviewSuggestionRecord | null> {
	const now = getChinaTimeISO();
	const applyResult = {
		reasonCode: options.reasonCode,
		reason: options.reason,
		expectedValue: existing.currentValue,
		currentValue: options.currentValue,
		suggestedValue: existing.suggestedValue,
	};
	await dbClient.execute({
		sql: `UPDATE scanner_review_suggestions
			SET status = 'failed', updated_at = ?, apply_result_json = ?
			WHERE id = ?`,
		args: [now, JSON.stringify(applyResult), existing.id],
	});
	await recordAudit({
		suggestionId: existing.id,
		action: "failed",
		actor: options.actor,
		oldStatus: existing.status,
		newStatus: "failed",
		oldValue: options.currentValue,
		newValue: existing.suggestedValue,
		reason: options.reason,
		metadata: applyResult,
	});
	return getSuggestion(existing.id);
}

export async function applyScannerReviewSuggestion(
	id: string,
	options: {
		actor?: string;
		applyRuntimeValue?: (key: string, value: string) => Promise<void>;
	} = {},
): Promise<ScannerReviewSuggestionRecord | null> {
	await ensureScannerReviewSuggestionTables();
	const existing = await getSuggestion(id);
	if (!existing) return null;
	if (existing.status !== "approved") return existing;
	if (Date.parse(existing.expiresAt) <= Date.now()) {
		const now = getChinaTimeISO();
		await dbClient.execute({
			sql: "UPDATE scanner_review_suggestions SET status = 'expired', updated_at = ? WHERE id = ?",
			args: [now, id],
		});
		await recordAudit({
			suggestionId: id,
			action: "expired",
			actor: options.actor,
			oldStatus: existing.status,
			newStatus: "expired",
		});
		return getSuggestion(id);
	}

	const currentValue = await readRuntimeConfigValue(existing.key);
	if (currentValue !== existing.currentValue) {
		return markSuggestionFailed(existing, {
			actor: options.actor,
			reasonCode: "current_value_conflict",
			reason: "应用前当前值已变化，需要重新复盘生成建议",
			currentValue,
		});
	}

	try {
		await (options.applyRuntimeValue || defaultApplyRuntimeValue)(
			existing.key,
			existing.suggestedValue,
		);
	} catch (error) {
		return markSuggestionFailed(existing, {
			actor: options.actor,
			reasonCode: "apply_error",
			reason: error instanceof Error ? error.message : String(error),
			currentValue,
		});
	}

	const now = getChinaTimeISO();
	const applyResult = {
		oldValue: currentValue,
		newValue: existing.suggestedValue,
		appliedAt: now,
	};
	await dbClient.execute({
		sql: `UPDATE scanner_review_suggestions
			SET status = 'applied', applied_by = ?, applied_at = ?, updated_at = ?,
				apply_result_json = ?
			WHERE id = ? AND status = 'approved'`,
		args: [options.actor || null, now, now, JSON.stringify(applyResult), id],
	});
	await recordAudit({
		suggestionId: id,
		action: "applied",
		actor: options.actor,
		oldStatus: existing.status,
		newStatus: "applied",
		oldValue: currentValue,
		newValue: existing.suggestedValue,
	});
	return getSuggestion(id);
}
