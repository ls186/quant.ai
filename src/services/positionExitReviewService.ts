import {withExecutionSnapshot} from "./executionSnapshotCapture";
import { lowEfficiencySignal } from "../quant/dynamicReduceMath";
import {z} from "zod";
import { createClient } from "../database/runtimeClient";
import { type Client } from "@libsql/client";
import { generateText } from "ai";
import { createRuntimeOpenAIClient } from "../agents/llmConfig";
import { recordAgentDecisionAudit } from "../scanner/utils/agentDecisionAudit";
import { createLogger } from "../utils/loggerUtils";
import {
	normalizePositionRiskProfile,
	normalizePositionTimeHorizon,
	type PositionRiskProfile,
	type PositionTimeHorizon,
} from "../utils/positionProfiles";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";
import { getChinaTimeISO } from "../utils/timeUtils";

const logger = createLogger({ name: "position-exit-review", level: "info" });

const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

export type PositionExitReviewStatus =
	| "approved"
	| "deferred"
	| "rejected"
	| "modified"
	| "timeout"
	| "error";

export type PositionExitReviewActionKind = "close" | "partial_close" | "reduce";

export type PositionExitReviewSource =
	| "low_efficiency_exit"
	| "dynamic_reduce"
	| "loss_reduce_recovery_exit"
	| "structure_exit"
	| "partial_profit";

export interface PositionExitReviewRequest {
	symbol: string;
	side: "long" | "short";
	positionUid?: string | null;
	riskProfile: PositionRiskProfile | string;
	timeHorizon?: PositionTimeHorizon | string | null;
	actionKind: PositionExitReviewActionKind;
	source: PositionExitReviewSource;
	reasonCode: string;
	proposedPercentage: number;
	force?: boolean;
	pnlPct?: number;
	holdingMinutes?: number;
	trendScore?: number;
	directionOk?: boolean;
	currentPrice?: number;
	entryPrice?: number;
	grossPnlUsdt?: number;
	closeFeeEstimate?: number;
	metadata?: Record<string, unknown>;
}

export interface PositionExitReviewDecision {
	status: PositionExitReviewStatus;
	finalActionKind: PositionExitReviewActionKind;
	finalPercentage: number;
	reason: string;
	confidence?: number;
	deferMinutes?: number;
	rawText?: string;
	reviewId?: number;
}

export interface PositionExitReviewResult {
	executable: boolean;
	decision: PositionExitReviewDecision;
	finalActionKind: PositionExitReviewActionKind;
	finalPercentage: number;
	reviewed: boolean;
	cooldownHit?: boolean;
}

export interface PositionExitReviewRecord {
	id: number;
	reviewKey: string;
	symbol: string;
	side: string;
	positionUid?: string;
	riskProfile: string;
	timeHorizon?: string;
	actionKind: string;
	source: string;
	reasonCode: string;
	proposedPercentage: number;
	finalActionKind?: string;
	finalPercentage?: number;
	status: string;
	reason?: string;
	confidence?: number;
	deferMinutes?: number;
	request?: Record<string, unknown>;
	response?: Record<string, unknown>;
	executed: boolean;
	createdAt: string;
}

type ReviewTextProvider = (request: PositionExitReviewRequest, prompt: string, signal: AbortSignal) => Promise<string>;

let reviewTextProviderForTest: ReviewTextProvider | null = null;
const tablePromises = new WeakMap<Client,Promise<void>>();

export function __setPositionExitReviewTextProviderForTest(provider: ReviewTextProvider | null) {
	reviewTextProviderForTest = provider;
}

function normalizeBoolText(value: unknown, fallback = false): boolean {
	const text = String(value ?? String(fallback)).trim().toLowerCase();
	return ["1", "true", "yes", "on"].includes(text);
}

function splitList(value: string): string[] {
	return value
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean);
}

function boundedPercent(value: unknown, fallback: number): number {
	const parsed = Number.parseFloat(String(value ?? ""));
	if (!Number.isFinite(parsed)) return fallback;
	return Math.max(0, Math.min(100, parsed));
}

function safeJsonParse(value: string): Record<string, unknown> | null {
	try {
		const parsed = JSON.parse(value);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? parsed as Record<string, unknown>
			: null;
	} catch {
		return null;
	}
}

function extractJsonObject(text: string): Record<string, unknown> | null {
	const direct = safeJsonParse(text.trim());
	if (direct) return direct;
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end <= start) return null;
	return safeJsonParse(text.slice(start, end + 1));
}

function normalizeStatus(value: unknown): PositionExitReviewStatus | null {
	const status = String(value || "").trim().toLowerCase();
	if (
		status === "approved" ||
		status === "deferred" ||
		status === "rejected" ||
		status === "modified" ||
		status === "timeout" ||
		status === "error"
	) {
		return status;
	}
	return null;
}

function normalizeActionKind(value: unknown, fallback: PositionExitReviewActionKind): PositionExitReviewActionKind {
	const kind = String(value || "").trim().toLowerCase();
	if (kind === "close" || kind === "partial_close" || kind === "reduce") return kind;
	return fallback;
}

function canUseModifiedAction(
	original: PositionExitReviewActionKind,
	modified: PositionExitReviewActionKind,
): boolean {
	if (original === "close") return true;
	if (original === "partial_close" || original === "reduce") return modified !== "close";
	return false;
}

function buildReviewKey(request: PositionExitReviewRequest): string {
	const profile = normalizePositionRiskProfile(request.riskProfile);
	const stage = String(request.metadata?.stage || "").trim();
	const positionKey = request.positionUid || `${request.symbol}:${request.side}:${profile}`;
	return [
		positionKey,
		request.source,
		request.reasonCode || request.source,
		request.actionKind,
		stage,
	].filter(Boolean).join(":");
}

export async function ensurePositionExitReviewTable(db:Client=dbClient): Promise<void> {
	let ensureTablePromise=tablePromises.get(db);
	if (!ensureTablePromise) {
		ensureTablePromise = (async () => {
			await db.execute(`
CREATE TABLE IF NOT EXISTS position_exit_reviews (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	review_key TEXT NOT NULL,
	symbol TEXT NOT NULL,
	side TEXT NOT NULL,
	position_uid TEXT,
	risk_profile TEXT NOT NULL,
	time_horizon TEXT,
	action_kind TEXT NOT NULL,
	source TEXT NOT NULL,
	reason_code TEXT NOT NULL,
	proposed_percentage REAL NOT NULL,
	final_action_kind TEXT,
	final_percentage REAL,
	status TEXT NOT NULL,
	reason TEXT,
	confidence REAL,
	defer_minutes REAL,
	request_json TEXT NOT NULL DEFAULT '{}',
	response_json TEXT NOT NULL DEFAULT '{}',
	executed INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL
)`);
			await db.execute("CREATE INDEX IF NOT EXISTS idx_position_exit_reviews_created ON position_exit_reviews(created_at)");
			await db.execute("CREATE INDEX IF NOT EXISTS idx_position_exit_reviews_key ON position_exit_reviews(review_key, created_at)");
			await db.execute("CREATE INDEX IF NOT EXISTS idx_position_exit_reviews_symbol ON position_exit_reviews(symbol, created_at)");
			await db.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_position_exit_reviews_structure ON position_exit_reviews(review_key) WHERE source='structure_exit'");
		})().catch((error) => {
			tablePromises.delete(db);
			throw error;
		});
		tablePromises.set(db,ensureTablePromise);
	}
	return ensureTablePromise;
}

export async function getPositionExitReviewConfig() {
	const enabled = normalizeBoolText(
		await getRuntimeString("POSITION_EXIT_LLM_REVIEW_ENABLED", process.env.POSITION_EXIT_LLM_REVIEW_ENABLED || "true"),
		true,
	);
	const profiles = splitList(
		await getRuntimeString("POSITION_EXIT_LLM_REVIEW_PROFILES", process.env.POSITION_EXIT_LLM_REVIEW_PROFILES || "medium_term,long_term"),
	);
	const sources = splitList(
		await getRuntimeString(
			"POSITION_EXIT_LLM_REVIEW_SOURCES",
			process.env.POSITION_EXIT_LLM_REVIEW_SOURCES || "low_efficiency_exit,dynamic_reduce,loss_reduce_recovery_exit,partial_profit",
		),
	);
	const timeoutMs = Math.max(1, await getRuntimeNumber("POSITION_EXIT_LLM_REVIEW_TIMEOUT_MS", 20_000));
	const cooldownMinutes = Math.max(1, await getRuntimeNumber("POSITION_EXIT_LLM_REVIEW_COOLDOWN_MINUTES", 30));
	return { enabled, profiles, sources, timeoutMs, cooldownMinutes };
}

export async function getLowEfficiencyExitMinMinutes(profile: PositionRiskProfile | string): Promise<number> {
	const normalized = normalizePositionRiskProfile(profile);
	const globalMin = Math.max(1, await getRuntimeNumber("LOW_EFFICIENCY_EXIT_MIN_MINUTES", 120));
	if (normalized === "medium_term") {
		return Math.max(globalMin, await getRuntimeNumber("LOW_EFFICIENCY_EXIT_MEDIUM_MIN_MINUTES", 360));
	}
	if (normalized === "long_term") {
		return Math.max(globalMin, await getRuntimeNumber("LOW_EFFICIENCY_EXIT_LONG_MIN_MINUTES", 720));
	}
	return globalMin;
}

export async function shouldTriggerLowEfficiencyExit(input: {
	riskProfile: PositionRiskProfile | string;
	holdingMinutes: number;
	pnlPct: number;
	score: number;
	directionOk: boolean;
	trendThreshold: number;
	maxAbsPnlPct?: number;
}): Promise<boolean> {
	const minExitMinutes = await getLowEfficiencyExitMinMinutes(input.riskProfile);
	const maxAbsPnlPct = Number.isFinite(input.maxAbsPnlPct) ? Number(input.maxAbsPnlPct) : 1;
	return lowEfficiencySignal({...input,minExitMinutes,maxAbsPnlPct});
}

export async function shouldReviewPositionExit(request: PositionExitReviewRequest): Promise<boolean> {
	const config = await getPositionExitReviewConfig();
	if (!config.enabled) return false;
	const profile = normalizePositionRiskProfile(request.riskProfile);
	if (!config.profiles.includes(profile)) return false;
	return config.sources.includes(request.source);
}

async function findRecentReviewInCooldown(
	reviewKey: string,
	cooldownMinutes: number,
): Promise<{ id: number; status: string; reason?: string; createdAt: string } | null> {
	await ensurePositionExitReviewTable();
	const res = await dbClient.execute({
		sql: `SELECT id, status, reason, created_at
		      FROM position_exit_reviews
		      WHERE review_key = ? AND status IN ('deferred','rejected','timeout','error')
		      ORDER BY id DESC LIMIT 1`,
		args: [reviewKey],
	});
	const row = res.rows?.[0] as any;
	if (!row) return null;
	const ts = Date.parse(String(row.created_at || ""));
	if (!Number.isFinite(ts)) return null;
	if (Date.now() - ts > cooldownMinutes * 60_000) return null;
	return {
		id: Number(row.id),
		status: String(row.status || "deferred"),
		reason: row.reason ? String(row.reason) : undefined,
		createdAt: String(row.created_at || ""),
	};
}

function buildReviewPrompt(request: PositionExitReviewRequest): string {
	const profile = normalizePositionRiskProfile(request.riskProfile);
	const horizon = normalizePositionTimeHorizon(request.timeHorizon || profile, profile);
	return [
		"你是一个只读的加密合约中长周期持仓退出复核器。",
		"你不能调用交易工具，不能建议开新仓，只能评估拟执行的软风控退出动作是否现在执行。",
		"硬止损、账户强平、最大持仓超时不经过你；当前输入只来自软风控。",
		"请只输出一个 JSON 对象，不要 Markdown，不要额外解释。",
		"可用 status: approved, deferred, rejected, modified。",
		"modified 只能降低风险动作强度：全平可改为部分减仓；部分减仓比例必须小于等于 proposedPercentage。",
		"proposedPercentage 和 finalPercentage 均表示当前剩余仓位的百分比，不是原始开仓数量的累计平仓比例。",
		"中期仓位默认 360 分钟内更偏向 deferred，长期仓位默认 720 分钟内更偏向 deferred，除非趋势结构已经明确失效。",
		"JSON 字段：status, finalActionKind, finalPercentage, reason, confidence, deferMinutes。",
		...(request.source === "structure_exit" ? [
			request.metadata?.observationOnly===false ? "这是显式授权范围内的结构退出复核；执行器会另行核验仓位与截止时间。不得超过 proposedPercentage。" : "这是结构触发的只读观察复核，不授权交易。",
			"对照原仓论点和触发证据：关键数据缺失时说明缺项和再评估条件；已观测到结构失效时列出具体字段及原值。不得用不宜开反向仓替代持有依据。",
			"必须额外输出 positionUid 和 triggerKey，精确回显输入身份。只接受完整 JSON。拒绝或延后时 finalPercentage 必须为 0。",
		] : []),
		`输入: ${JSON.stringify({
			...request,
			riskProfile: profile,
			timeHorizon: horizon,
		})}`,
	].join("\n");
}

async function callReviewLlm(request: PositionExitReviewRequest, timeoutMs: number): Promise<{ text: string; timedOut: boolean }> {
	const prompt = buildReviewPrompt(request);
	const controller = new AbortController();
	const work = reviewTextProviderForTest
		? reviewTextProviderForTest(request, prompt, controller.signal)
		: (async () => {
			const { openai, modelName, apiKey } = await createRuntimeOpenAIClient();
			if (!apiKey) throw new Error("持仓退出复核 LLM 认证缺失，请先配置 OPENAI_API_KEY");
			const response = await withExecutionSnapshot({symbols:[request.symbol],model:modelName,prompt,route:"position_exit_review",correlationId:request.positionUid??undefined,settings:{temperature:0.1,maxOutputTokens:800}},()=>generateText({
				model: openai.chat(modelName),
				prompt,
				temperature: 0.1,
				maxOutputTokens: 800,
				abortSignal: controller.signal,
				maxRetries: 0,
			}));
			return response.text;
		})();
	let timer: NodeJS.Timeout | null = null;
	try {
		const timeout = new Promise<{ text: string; timedOut: true }>((resolve) => {
			timer = setTimeout(() => {
				resolve({ text: "", timedOut: true });
				controller.abort(new Error("持仓退出 LLM 复核超时"));
			}, timeoutMs);
		});
		const result = await Promise.race([
			work.then((text) => ({ text, timedOut: false as const })),
			timeout,
		]);
		return result;
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function normalizeLlmDecision(
	request: PositionExitReviewRequest,
	rawText: string,
	fallbackStatus: PositionExitReviewStatus = "deferred",
	fallbackReason = "LLM 输出无法解析，按保守规则延后退出",
): PositionExitReviewDecision {
	const parsed = extractJsonObject(rawText);
	if (!parsed) {
		return {
			status: fallbackStatus,
			finalActionKind: request.actionKind,
			finalPercentage: 0,
			reason: fallbackReason,
			rawText,
		};
	}
	const status = normalizeStatus(parsed.status) || "deferred";
	const proposed = boundedPercent(request.proposedPercentage, 0);
	const requestedKind = normalizeActionKind(parsed.finalActionKind ?? parsed.actionKind, request.actionKind);
	const requestedPct = boundedPercent(parsed.finalPercentage ?? parsed.percentage ?? proposed, proposed);
	let finalActionKind = request.actionKind;
	let finalPercentage = proposed;
	if (status === "modified") {
		finalActionKind = canUseModifiedAction(request.actionKind, requestedKind) ? requestedKind : request.actionKind;
		finalPercentage = Math.min(proposed, requestedPct);
		if (finalPercentage <= 0) finalPercentage = 0;
	} else if (status === "approved") {
		finalPercentage = proposed;
	} else {
		finalPercentage = 0;
	}
	const confidence = Number.parseFloat(String(parsed.confidence ?? ""));
	const deferMinutes = Number.parseFloat(String(parsed.deferMinutes ?? parsed.defer_minutes ?? ""));
	return {
		status,
		finalActionKind,
		finalPercentage,
		reason: String(parsed.reason || fallbackReason).slice(0, 1000),
		confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : undefined,
		deferMinutes: Number.isFinite(deferMinutes) ? Math.max(0, deferMinutes) : undefined,
		rawText,
	};
}

async function insertReviewAudit(
	request: PositionExitReviewRequest,
	decision: PositionExitReviewDecision,
	reviewKey: string,
): Promise<number | undefined> {
	await ensurePositionExitReviewTable();
	const profile = normalizePositionRiskProfile(request.riskProfile);
	const horizon = normalizePositionTimeHorizon(request.timeHorizon || profile, profile);
	const now = getChinaTimeISO();
	const responseJson = {
		status: decision.status,
		finalActionKind: decision.finalActionKind,
		finalPercentage: decision.finalPercentage,
		reason: decision.reason,
		confidence: decision.confidence,
		deferMinutes: decision.deferMinutes,
		rawText: decision.rawText,
	};
	const result = await dbClient.execute({
		sql: `INSERT INTO position_exit_reviews
		      (review_key, symbol, side, position_uid, risk_profile, time_horizon, action_kind, source, reason_code,
		       proposed_percentage, final_action_kind, final_percentage, status, reason, confidence, defer_minutes,
		       request_json, response_json, executed, created_at)
		      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
		args: [
			reviewKey,
			request.symbol,
			request.side,
			request.positionUid || null,
			profile,
			horizon,
			request.actionKind,
			request.source,
			request.reasonCode || request.source,
			boundedPercent(request.proposedPercentage, 0),
			decision.finalActionKind,
			decision.finalPercentage,
			decision.status,
			decision.reason,
			decision.confidence ?? null,
			decision.deferMinutes ?? null,
			JSON.stringify(request),
			JSON.stringify(responseJson),
			now,
		],
	});
	const id = Number((result as any).lastInsertRowid || 0);
	return Number.isFinite(id) && id > 0 ? id : undefined;
}

async function recordReviewAgentDecision(
	request: PositionExitReviewRequest,
	decision: PositionExitReviewDecision,
	executable: boolean,
) {
	try {
		await recordAgentDecisionAudit({
			decision: `持仓退出 LLM 复核：${request.symbol} ${request.side} ${request.riskProfile} ${request.source} -> ${decision.status}`,
			marketAnalysis: JSON.stringify({
				trigger: "position_exit_llm_review",
				request,
				decision,
			}),
			actionsTaken: JSON.stringify({
				executable,
				finalActionKind: decision.finalActionKind,
				finalPercentage: decision.finalPercentage,
				reason: decision.reason,
			}),
			result: decision.status,
		});
	} catch (error: any) {
		logger.warn(`记录持仓退出复核 agent_decisions 失败: ${error?.message || error}`);
	}
}

export async function markPositionExitReviewExecuted(reviewId: number | undefined, executed = true): Promise<void> {
	if (!reviewId) return;
	try {
		await ensurePositionExitReviewTable();
		await dbClient.execute({
			sql: "UPDATE position_exit_reviews SET executed = ? WHERE id = ? AND source<>'structure_exit'",
			args: [executed ? 1 : 0, reviewId],
		});
	} catch (error: any) {
		logger.warn(`更新持仓退出复核执行状态失败: ${error?.message || error}`);
	}
}

export async function reviewPositionExitBeforeExecution(
	request: PositionExitReviewRequest,
): Promise<PositionExitReviewResult> {
	if (request.source === "structure_exit") return {executable:false,reviewed:false,finalActionKind:request.actionKind,finalPercentage:0,
		decision:{status:"error",finalActionKind:request.actionKind,finalPercentage:0,reason:"结构复核必须通过持久化触发证据入口，禁止通用放行"}};
	const proposed = boundedPercent(request.proposedPercentage, 0);
	const passthrough: PositionExitReviewResult = {
		executable: true,
		reviewed: false,
		finalActionKind: request.actionKind,
		finalPercentage: proposed,
		decision: {
			status: "approved",
			finalActionKind: request.actionKind,
			finalPercentage: proposed,
			reason: "当前退出动作不在中长周期 LLM 复核范围内",
		},
	};
	if (!await shouldReviewPositionExit(request)) return passthrough;
	const config = await getPositionExitReviewConfig();
	const reviewKey = buildReviewKey(request);
	const cooldown = await findRecentReviewInCooldown(reviewKey, config.cooldownMinutes);
	if (cooldown) {
		return {
			executable: false,
			reviewed: true,
			cooldownHit: true,
			finalActionKind: request.actionKind,
			finalPercentage: 0,
			decision: {
				status: "deferred",
				finalActionKind: request.actionKind,
				finalPercentage: 0,
				reason: `复核冷却中，沿用最近 ${cooldown.status} 结论：${cooldown.reason || "延后退出"}`,
				reviewId: cooldown.id,
			},
		};
	}

	let decision: PositionExitReviewDecision;
	try {
		const llm = await callReviewLlm(request, config.timeoutMs);
		decision = llm.timedOut
			? {
				status: "timeout",
				finalActionKind: request.actionKind,
				finalPercentage: 0,
				reason: `LLM 复核超过 ${config.timeoutMs}ms，按保守规则延后退出`,
			}
			: normalizeLlmDecision(request, llm.text);
	} catch (error: any) {
		decision = {
			status: "error",
			finalActionKind: request.actionKind,
			finalPercentage: 0,
			reason: `LLM 复核异常，按保守规则延后退出：${error?.message || error}`,
		};
	}

	if (decision.status === "modified" && decision.finalPercentage <= 0) {
		decision = {
			...decision,
			status: "deferred",
			reason: `${decision.reason || "modified 无有效比例"}；已降级为延后退出`,
		};
	}
	const executable = decision.status === "approved" || decision.status === "modified";
	const reviewId = await insertReviewAudit(request, decision, reviewKey);
	decision.reviewId = reviewId;
	await recordReviewAgentDecision(request, decision, executable);
	return {
		executable,
		reviewed: true,
		finalActionKind: decision.finalActionKind,
		finalPercentage: executable ? Math.min(proposed, boundedPercent(decision.finalPercentage, proposed)) : 0,
		decision,
	};
}

/** Model evaluation only. Structural callers must reserve a persistent review and enforce its deadline. */
export async function evaluateStructureExitReview(request:PositionExitReviewRequest,timeoutMs:number):Promise<PositionExitReviewDecision> {
	let rawText:string|undefined;
	const fail=(status:"error"|"timeout",reason:string,rawText?:string):PositionExitReviewDecision=>({
		status,finalActionKind:request.actionKind,finalPercentage:0,reason,...(rawText?{rawText}:{})});
	if(request.source!=="structure_exit" || !request.positionUid || typeof request.metadata?.triggerKey!=="string" ||
		!Number.isFinite(timeoutMs) || timeoutMs<=0) return fail("error","结构复核缺少触发身份或有效截止时间");
	try {
		const response=await callReviewLlm(request,timeoutMs);
		if(response.timedOut) return fail("timeout","结构复核超时，需要告警；不构成继续持有结论");
		rawText=response.text;
		const parsed=z.object({status:z.enum(["approved","modified","deferred","rejected"]),
			positionUid:z.literal(request.positionUid),triggerKey:z.literal(request.metadata.triggerKey),
			finalActionKind:z.enum(["close","partial_close","reduce"]),finalPercentage:z.number().finite().min(0).max(100),
			reason:z.string().trim().min(1).max(1000),confidence:z.number().finite().min(0).max(1).optional(),
			deferMinutes:z.number().finite().min(0).optional()}).strict().parse(JSON.parse(response.text));
		const approved=parsed.status==="approved" || parsed.status==="modified";
		if((parsed.status==="approved" && (parsed.finalActionKind!==request.actionKind || parsed.finalPercentage!==request.proposedPercentage)) ||
			(!approved && parsed.finalPercentage!==0) || (approved && (parsed.finalPercentage<=0 || parsed.finalPercentage>request.proposedPercentage)) ||
			(approved && !canUseModifiedAction(request.actionKind,parsed.finalActionKind)) ||
			(approved && parsed.finalActionKind==="close" && parsed.finalPercentage!==100))
			return fail("error","结构复核动作超出提议范围或动作与比例矛盾",response.text);
		return {status:parsed.status,finalActionKind:parsed.finalActionKind,finalPercentage:parsed.finalPercentage,reason:parsed.reason,
			confidence:parsed.confidence,deferMinutes:parsed.deferMinutes,rawText:response.text};
	} catch(error) {return fail("error",`结构复核缺少有效完整结论：${error instanceof Error?error.message:String(error)}`,rawText);}
}

export async function listPositionExitReviews(limit = 50): Promise<PositionExitReviewRecord[]> {
	await ensurePositionExitReviewTable();
	const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
	const res = await dbClient.execute({
		sql: `SELECT *
		      FROM position_exit_reviews
		      ORDER BY id DESC
		      LIMIT ?`,
		args: [safeLimit],
	});
	return res.rows.map((row: any) => ({
		id: Number(row.id),
		reviewKey: String(row.review_key || ""),
		symbol: String(row.symbol || ""),
		side: String(row.side || ""),
		positionUid: row.position_uid ? String(row.position_uid) : undefined,
		riskProfile: String(row.risk_profile || ""),
		timeHorizon: row.time_horizon ? String(row.time_horizon) : undefined,
		actionKind: String(row.action_kind || ""),
		source: String(row.source || ""),
		reasonCode: String(row.reason_code || ""),
		proposedPercentage: Number(row.proposed_percentage || 0),
		finalActionKind: row.final_action_kind ? String(row.final_action_kind) : undefined,
		finalPercentage: row.final_percentage === null || row.final_percentage === undefined
			? undefined
			: Number(row.final_percentage),
		status: String(row.status || ""),
		reason: row.reason ? String(row.reason) : undefined,
		confidence: row.confidence === null || row.confidence === undefined ? undefined : Number(row.confidence),
		deferMinutes: row.defer_minutes === null || row.defer_minutes === undefined ? undefined : Number(row.defer_minutes),
		request: safeJsonParse(String(row.request_json || "{}")) || undefined,
		response: safeJsonParse(String(row.response_json || "{}")) || undefined,
		executed: Number(row.executed || 0) === 1,
		createdAt: String(row.created_at || ""),
	}));
}
