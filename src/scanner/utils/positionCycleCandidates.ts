import { ensurePositionCycleCandidateTable as initializeCandidateTable } from "./positionCycleCandidateSchema";
import { expirePositionCycleReviews } from "./positionCycleReview";
import { createClient } from "../../database/runtimeClient";
import { type Client } from "@libsql/client";
import { createLogger } from "../../utils/loggerUtils";
import { getChinaTimeISO } from "../../utils/timeUtils";
import { quantEnvironment, assertQuantEnvironment, type QuantEnvironment } from "../../quant/environment";
import { persistCandidateTransition } from "./positionCycleTransition";

const logger = createLogger({
	name: "scanner-position-cycle-candidates",
	level: "info",
});

const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

export type PositionCycleTargetProfile = "medium_term" | "long_term";

export type PositionCycleCandidateStatus =
	| "created"
	| "promoted_to_llm"
	| "opened"
	| "rejected"
	| "expired"
	| "closed_feedback";

export interface PositionCycleCandidateRecord {
	id: string;
	symbol: string;
	side: "long" | "short";
	targetProfile: PositionCycleTargetProfile;
	sourceSignalId?: string;
	grade: string;
	score: number;
	timeframes: string[];
	evidence: unknown;
	forwardEvaluation: unknown;
	status: PositionCycleCandidateStatus;
	linkedPositionUid?: string;
	expiresAt: string;
	createdAt: string;
	updatedAt: string;
	closedAt?: string;
	realizedPnl?: number;
	feedback?: unknown;
	executionEnvironment?: QuantEnvironment;
}

export interface UpsertPositionCycleCandidateInput {
	id?: string;
	symbol: string;
	side: "long" | "short";
	targetProfile: PositionCycleTargetProfile;
	sourceSignalId?: string;
	grade: string;
	score: number;
	timeframes?: string[];
	evidence?: unknown;
	forwardEvaluation?: unknown;
	status?: PositionCycleCandidateStatus;
	expiresAt?: string;
	createdAt?: string;
}

export interface ListPositionCycleCandidatesOptions {
	status?: PositionCycleCandidateStatus;
	targetProfile?: PositionCycleTargetProfile;
	limit?: number;
}

export interface FindPositionCycleCandidateOptions {
	symbol: string;
	side: "long" | "short";
	targetProfile: PositionCycleTargetProfile;
	now?: string;
}



function safeJsonParse<T>(value: unknown, fallback: T): T {
	if (value === undefined || value === null || value === "") return fallback;
	try {
		return JSON.parse(String(value)) as T;
	} catch {
		return fallback;
	}
}

function safeJsonStringify(value: unknown, fallback: string): string {
	try {
		return JSON.stringify(value ?? JSON.parse(fallback));
	} catch {
		return fallback;
	}
}

function normalizeStatus(value: unknown): PositionCycleCandidateStatus {
	const status = String(value || "created");
	if (
		status === "created" ||
		status === "promoted_to_llm" ||
		status === "opened" ||
		status === "rejected" ||
		status === "expired" ||
		status === "closed_feedback"
	) {
		return status;
	}
	return "created";
}

function normalizeTargetProfile(value: unknown): PositionCycleTargetProfile {
	return String(value || "") === "long_term" ? "long_term" : "medium_term";
}

function normalizeSide(value: unknown): "long" | "short" {
	return String(value || "").toLowerCase() === "short" ? "short" : "long";
}

function normalizeSymbolForCandidate(value: unknown): string {
	return String(value || "")
		.trim()
		.toUpperCase()
		.replace(/[-_]?USDT(?:[-_]?SWAP)?$/i, "")
		.replace(/[-_]?PERP$/i, "")
		.replace(/[-_]?SWAP$/i, "")
		.replace(/[^A-Z0-9]/g, "");
}

function candidateIdFromInput(
	input: UpsertPositionCycleCandidateInput,
): string {
	const symbol = normalizeSymbolForCandidate(input.symbol);
	const source =
		input.sourceSignalId ||
		input.createdAt ||
		`${symbol}-${input.side}-${input.targetProfile}`;
	return `cycle_${source}_${symbol}_${input.side}_${input.targetProfile}`
		.replace(/[^a-zA-Z0-9_-]+/g, "_")
		.slice(0, 180);
}

function rowToCandidate(
	row: Record<string, unknown>,
): PositionCycleCandidateRecord {
	return {
		id: String(row.id || ""),
		symbol: String(row.symbol || ""),
		side: normalizeSide(row.side),
		targetProfile: normalizeTargetProfile(row.target_profile),
		sourceSignalId: row.source_signal_id
			? String(row.source_signal_id)
			: undefined,
		grade: String(row.grade || ""),
		score: Number(row.score || 0),
		timeframes: safeJsonParse<string[]>(row.timeframes, []),
		evidence: safeJsonParse(row.evidence_json, {}),
		forwardEvaluation: safeJsonParse(row.forward_evaluation_json, {}),
		status: normalizeStatus(row.status),
		linkedPositionUid: row.linked_position_uid
			? String(row.linked_position_uid)
			: undefined,
		expiresAt: String(row.expires_at || ""),
		createdAt: String(row.created_at || ""),
		updatedAt: String(row.updated_at || ""),
		closedAt: row.closed_at ? String(row.closed_at) : undefined,
		realizedPnl:
			row.realized_pnl === null || row.realized_pnl === undefined
				? undefined
				: Number(row.realized_pnl),
		feedback: safeJsonParse(row.feedback_json, {}),
		executionEnvironment: safeJsonParse(row.execution_environment, undefined),
	};
}

export function ensurePositionCycleCandidateTable(client: Client = dbClient): Promise<void> {
 return initializeCandidateTable(client);
}

export function inferPositionCycleTargetProfileFromTimeframe(
	timeframe: unknown,
): PositionCycleTargetProfile | null {
	const normalized = String(timeframe || "")
		.trim()
		.toLowerCase();
	if (["30m", "1h", "2h"].includes(normalized)) return "medium_term";
	if (["4h", "6h", "8h", "12h", "1d", "3d", "1w"].includes(normalized)) return "long_term";
	return null;
}

export async function getPositionCycleCandidate(
	id: string,
): Promise<PositionCycleCandidateRecord | null> {
	await ensurePositionCycleCandidateTable();
	const result = await dbClient.execute({
		sql: "SELECT * FROM position_cycle_candidates WHERE id = ? LIMIT 1",
		args: [id],
	});
	const row = result.rows[0] as Record<string, unknown> | undefined;
	return row ? rowToCandidate(row) : null;
}

export async function expirePositionCycleCandidates(
	nowIso = new Date().toISOString(),
): Promise<number> {
	await ensurePositionCycleCandidateTable();
	await expirePositionCycleReviews(dbClient, nowIso);
	const result = await dbClient.execute({
		sql: `UPDATE position_cycle_candidates
			SET status = 'expired',
				claim_token = NULL,
				claimed_at = NULL,
				updated_at = ?
			WHERE status IN ('created', 'promoted_to_llm')
				AND (
					claim_token IS NULL
					OR claim_token = ''
					OR datetime(claimed_at) <= datetime(?, '-45 minutes')
				)
				AND (julianday(expires_at) IS NULL OR julianday(expires_at) <= julianday(?))`,
		args: [getChinaTimeISO(), nowIso, nowIso],
	});
	return Number((result as { rowsAffected?: number }).rowsAffected || 0);
}

export async function upsertPositionCycleCandidate(
	input: UpsertPositionCycleCandidateInput,
): Promise<PositionCycleCandidateRecord> {
	await ensurePositionCycleCandidateTable();
	await expirePositionCycleCandidates();
	const id = input.id || candidateIdFromInput(input);
	const symbol = normalizeSymbolForCandidate(input.symbol);
	const now = getChinaTimeISO();
	const existing = await getPositionCycleCandidate(id);
	if (existing && !["created", "promoted_to_llm"].includes(existing.status)) {
		return existing;
	}
	if (input.status && !["created", "promoted_to_llm"].includes(input.status)) {
		throw new Error("候选创建或刷新不能跳过开仓与反馈状态流转");
	}
	const createdAt = existing?.createdAt || input.createdAt || now;
	const expiresAt =
		existing?.expiresAt || input.expiresAt ||
		new Date(
			Date.now() +
				(input.targetProfile === "long_term" ? 14 : 3) * 24 * 60 * 60 * 1000,
		).toISOString();
	if (!Number.isFinite(Date.parse(expiresAt))) {
		throw new Error("候选过期时间无效");
	}
	const status =
		existing?.status === "promoted_to_llm"
			? existing.status
			: input.status || "created";
	const timeframes = safeJsonStringify(input.timeframes || [], "[]");
	const evidence = safeJsonStringify(input.evidence || {}, "{}");
	const forwardEvaluation = safeJsonStringify(
		input.forwardEvaluation || {},
		"{}",
	);

	// 冲突分支也必须检查当前状态：前面的读取之后，候选可能已被领取或关联成交。
	// 同一信号的身份和期限保持不变，只有尚未执行的有效候选可以刷新证据。
	await dbClient.execute({
		sql: `INSERT INTO position_cycle_candidates
			(id, symbol, side, target_profile, source_signal_id, grade, score, timeframes, evidence_json, forward_evaluation_json, status, linked_position_uid, expires_at, created_at, updated_at, closed_at, realized_pnl, feedback_json)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET
				grade = excluded.grade,
				score = excluded.score,
				timeframes = excluded.timeframes,
				evidence_json = excluded.evidence_json,
				forward_evaluation_json = excluded.forward_evaluation_json,
				status = CASE
					WHEN position_cycle_candidates.status = 'promoted_to_llm' THEN position_cycle_candidates.status
					ELSE excluded.status
				END,
				updated_at = excluded.updated_at
			WHERE position_cycle_candidates.status IN ('created', 'promoted_to_llm')
				AND (position_cycle_candidates.claim_token IS NULL OR position_cycle_candidates.claim_token = '')
				AND COALESCE(json_extract(position_cycle_candidates.feedback_json,'$.review.state'),'') NOT IN ('running','waiting_alert')
				AND position_cycle_candidates.symbol = excluded.symbol
				AND position_cycle_candidates.side = excluded.side
				AND position_cycle_candidates.target_profile = excluded.target_profile
				AND position_cycle_candidates.source_signal_id IS excluded.source_signal_id
				AND julianday(position_cycle_candidates.expires_at) > julianday(excluded.updated_at)`,
		args: [
			id,
			symbol,
			input.side,
			input.targetProfile,
			input.sourceSignalId || null,
			input.grade,
			Number(input.score || 0),
			timeframes,
			evidence,
			forwardEvaluation,
			status,
			existing?.linkedPositionUid || null,
			expiresAt,
			createdAt,
			now,
			existing?.closedAt || null,
			existing?.realizedPnl ?? null,
			safeJsonStringify(existing?.feedback || {}, "{}"),
		],
	});

	const saved = await getPositionCycleCandidate(id);
	if (!saved) throw new Error(`中长周期候选保存失败: ${id}`);
	return saved;
}

export async function listPositionCycleCandidates(
	options: ListPositionCycleCandidatesOptions = {},
): Promise<PositionCycleCandidateRecord[]> {
	await ensurePositionCycleCandidateTable();
	await expirePositionCycleCandidates();
	const where: string[] = [];
	const args: Array<string | number> = [];
	if (options.status) {
		where.push("status = ?");
		args.push(options.status);
	}
	if (options.targetProfile) {
		where.push("target_profile = ?");
		args.push(options.targetProfile);
	}
	const limit = Math.max(
		1,
		Math.min(200, Math.floor(Number(options.limit || 50))),
	);
	const result = await dbClient.execute({
		sql: `SELECT * FROM position_cycle_candidates
			${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
			ORDER BY updated_at DESC
			LIMIT ?`,
		args: [...args, limit],
	});
	return (result.rows as Array<Record<string, unknown>>).map(rowToCandidate);
}

export async function getPositionCycleCandidateStats(): Promise<{
	total: number;
	pending: number;
	lastUpdatedAt?: string;
	byStatus: Record<string, number>;
	byTargetProfile: Record<string, number>;
}> {
	await ensurePositionCycleCandidateTable();
	await expirePositionCycleCandidates();
	const [totalRows, statusRows, profileRows, lastRows] = await Promise.all([
		dbClient.execute({
			sql: "SELECT COUNT(*) AS count FROM position_cycle_candidates",
			args: [],
		}),
		dbClient.execute({
			sql: "SELECT status, COUNT(*) AS count FROM position_cycle_candidates GROUP BY status",
			args: [],
		}),
		dbClient.execute({
			sql: "SELECT target_profile, COUNT(*) AS count FROM position_cycle_candidates GROUP BY target_profile",
			args: [],
		}),
		dbClient.execute({
			sql: "SELECT MAX(updated_at) AS last_updated_at FROM position_cycle_candidates",
			args: [],
		}),
	]);
	const byStatus: Record<string, number> = {};
	for (const row of statusRows.rows as Array<Record<string, unknown>>) {
		byStatus[String(row.status || "unknown")] = Number(row.count || 0);
	}
	const byTargetProfile: Record<string, number> = {};
	for (const row of profileRows.rows as Array<Record<string, unknown>>) {
		byTargetProfile[String(row.target_profile || "unknown")] = Number(
			row.count || 0,
		);
	}
	return {
		total: Number((totalRows.rows[0] as Record<string, unknown>)?.count || 0),
		pending:
			Number(byStatus.created || 0) + Number(byStatus.promoted_to_llm || 0),
		lastUpdatedAt: (lastRows.rows[0] as Record<string, unknown>)
			?.last_updated_at
			? String((lastRows.rows[0] as Record<string, unknown>).last_updated_at)
			: undefined,
		byStatus,
		byTargetProfile,
	};
}

export async function updatePositionCycleCandidateStatus(
	id: string,
	status: PositionCycleCandidateStatus,
): Promise<PositionCycleCandidateRecord | null> {
	await ensurePositionCycleCandidateTable();
	if (!["promoted_to_llm", "rejected", "expired"].includes(status)) {
		throw new Error("不允许的候选状态转换");
	}
	await expirePositionCycleCandidates();
	const now = getChinaTimeISO();
	await dbClient.execute({
		sql: `UPDATE position_cycle_candidates
			SET status = ?,
			updated_at = ?
			WHERE id = ?
				AND status IN ('created', 'promoted_to_llm')
				AND (claim_token IS NULL OR claim_token = '')
				AND COALESCE(json_extract(feedback_json,'$.review.state'),'') <> 'running'`,
		args: [status, now, id],
	});
	return getPositionCycleCandidate(id);
}

export async function rejectPositionCycleCandidate(
	id: string,
	feedback?: unknown,
): Promise<PositionCycleCandidateRecord | null> {
	await ensurePositionCycleCandidateTable();
	await expirePositionCycleCandidates();
	const now = getChinaTimeISO();
	await dbClient.execute({
		sql: `UPDATE position_cycle_candidates
			SET status = 'rejected',
			feedback_json = CASE
				WHEN ? IS NULL THEN feedback_json
				ELSE ?
			END,
			updated_at = ?
			WHERE id = ?
				AND status IN ('created', 'promoted_to_llm')
				AND (claim_token IS NULL OR claim_token = '')
				AND COALESCE(json_extract(feedback_json,'$.review.state'),'') <> 'running'`,
		args: [
			feedback === undefined ? null : safeJsonStringify(feedback, "{}"),
			feedback === undefined ? null : safeJsonStringify(feedback, "{}"),
			now,
			id,
		],
	});
	return getPositionCycleCandidate(id);
}

export function promotePositionCycleCandidateToLlm(
	id: string,
): Promise<PositionCycleCandidateRecord | null> {
	return updatePositionCycleCandidateStatus(id, "promoted_to_llm");
}

export async function findOpenablePositionCycleCandidateById(
	id: string,
	options: FindPositionCycleCandidateOptions,
): Promise<PositionCycleCandidateRecord | null> {
	await ensurePositionCycleCandidateTable();
	const now = options.now || new Date().toISOString();
	await expirePositionCycleCandidates(now);
	const result = await dbClient.execute({
		sql: `SELECT * FROM position_cycle_candidates
			WHERE id = ?
				AND symbol = ?
				AND side = ?
				AND target_profile = ?
				AND status IN ('created', 'promoted_to_llm')
        AND COALESCE(json_extract(feedback_json,'$.review.state'),'') <> 'waiting_alert'
				AND (claim_token IS NULL OR claim_token = '')
				AND julianday(expires_at) > julianday(?)
			LIMIT 1`,
		args: [
			id,
			normalizeSymbolForCandidate(options.symbol),
			options.side,
			options.targetProfile,
			now,
		],
	});
	const row = result.rows[0] as Record<string, unknown> | undefined;
	return row ? rowToCandidate(row) : null;
}

export async function claimOpenablePositionCycleCandidateById(
	id: string,
	claimToken: string,
	options: FindPositionCycleCandidateOptions,
): Promise<PositionCycleCandidateRecord | null> {
	await ensurePositionCycleCandidateTable();
	if (!claimToken.trim()) throw new Error("候选占用令牌不能为空");
	const environment = quantEnvironment();
	assertQuantEnvironment(environment.network, environment.id);
	const now = options.now || new Date().toISOString();
	await expirePositionCycleCandidates(now);
	const claimed = await dbClient.execute({
		sql: `UPDATE position_cycle_candidates
			SET claim_token = ?, claimed_at = ?, updated_at = ?,
				execution_environment = COALESCE(execution_environment, ?)
			WHERE id = ?
				AND (execution_environment IS NULL OR json_extract(execution_environment, '$.id') = ?)
				AND symbol = ?
				AND side = ?
				AND target_profile = ?
				AND status IN ('created', 'promoted_to_llm')
        AND COALESCE(json_extract(feedback_json,'$.review.state'),'') <> 'waiting_alert'
				AND julianday(expires_at) > julianday(?)
				AND (
					claim_token IS NULL
					OR claim_token = ''
					OR datetime(claimed_at) <= datetime(?, '-45 minutes')
				)
			RETURNING *`,
		args: [
			claimToken,
			now,
			getChinaTimeISO(),
			JSON.stringify(environment),
			id,
			environment.id,
			normalizeSymbolForCandidate(options.symbol),
			options.side,
			options.targetProfile,
			now,
			now,
		],
	});
	const row = claimed.rows[0] as Record<string, unknown> | undefined;
	return row ? rowToCandidate(row) : null;
}

export async function retainPositionCycleCandidateClaim(
	id: string,
	claimToken: string,
): Promise<void> {
	await ensurePositionCycleCandidateTable();
	await dbClient.execute({
		sql: `UPDATE position_cycle_candidates
			SET claimed_at = NULL, updated_at = ?
			WHERE id = ?
				AND claim_token = ?
				AND status IN ('created', 'promoted_to_llm')`,
		args: [getChinaTimeISO(), id, claimToken],
	});
}

export async function releasePositionCycleCandidateClaim(
	id: string,
	claimToken: string,
	confirmedUnfilled = false,
): Promise<void> {
	await ensurePositionCycleCandidateTable();
	await dbClient.execute({
		sql: `UPDATE position_cycle_candidates
			SET claim_token = NULL, claimed_at = NULL, execution_context = NULL, updated_at = ?
			WHERE id = ?
				AND claim_token = ?
				AND status IN ('created','promoted_to_llm')
				AND (execution_context IS NULL OR (? = 1 AND json_extract(execution_context,'$.phase') = 'submitting'))`,
		args: [getChinaTimeISO(), id, claimToken, confirmedUnfilled ? 1 : 0],
	});
}

export async function findLatestOpenablePositionCycleCandidate(
	options: FindPositionCycleCandidateOptions,
): Promise<PositionCycleCandidateRecord | null> {
	await ensurePositionCycleCandidateTable();
	const now = options.now || new Date().toISOString();
	await expirePositionCycleCandidates(now);
	const result = await dbClient.execute({
		sql: `SELECT * FROM position_cycle_candidates
			WHERE symbol = ?
				AND side = ?
				AND target_profile = ?
				AND status IN ('created', 'promoted_to_llm')
				AND (claim_token IS NULL OR claim_token = '')
				AND julianday(expires_at) > julianday(?)
			ORDER BY
				CASE status WHEN 'promoted_to_llm' THEN 0 ELSE 1 END,
				updated_at DESC,
				created_at DESC
			LIMIT 1`,
		args: [
			normalizeSymbolForCandidate(options.symbol),
			options.side,
			options.targetProfile,
			now,
		],
	});
	const row = result.rows[0] as Record<string, unknown> | undefined;
	return row ? rowToCandidate(row) : null;
}

export async function getPositionCycleCandidateByPositionUid(
	positionUid: string,
): Promise<PositionCycleCandidateRecord | null> {
	await ensurePositionCycleCandidateTable();
	if (!positionUid) return null;
	const result = await dbClient.execute({
		sql: `SELECT * FROM position_cycle_candidates
			WHERE linked_position_uid = ?
			ORDER BY updated_at DESC
			LIMIT 1`,
		args: [positionUid],
	});
	const row = result.rows[0] as Record<string, unknown> | undefined;
	return row ? rowToCandidate(row) : null;
}

export async function linkPositionCycleCandidateToPosition(
	id: string,
	positionUid: string,
	claimToken?: string,
): Promise<PositionCycleCandidateRecord | null> {
	await ensurePositionCycleCandidateTable();
	const tx = await dbClient.transaction("write");
	try {
		const candidate = (await tx.execute({ sql: "SELECT * FROM position_cycle_candidates WHERE id=?", args: [id] })).rows[0];
		if (!candidate) return null;
		const replay = candidate.status === "opened" && candidate.linked_position_uid === positionUid;
		const claimed = ["created", "promoted_to_llm"].includes(String(candidate.status)) &&
			String(candidate.claim_token || "") === String(claimToken || "");
		if (!replay && !claimed) return rowToCandidate(candidate);
		await persistCandidateTransition(tx, candidate, candidate.execution_context ? JSON.parse(String(candidate.execution_context)) : null, positionUid);
		if (!replay) {
			const changed = await tx.execute({ sql: `UPDATE position_cycle_candidates
				SET status='opened',linked_position_uid=?,claim_token=NULL,claimed_at=NULL,updated_at=?
				WHERE id=? AND status=? AND claim_token IS ? AND execution_context IS ?`,
				args: [positionUid, getChinaTimeISO(), id, candidate.status, candidate.claim_token, candidate.execution_context] });
			if (changed.rowsAffected !== 1) throw new Error("关联仓位时中长期候选执行权已变化");
		}
		await tx.commit();
	} finally { tx.close(); }
	return getPositionCycleCandidate(id);
}

export async function recordPositionCycleCandidateFeedback(input: {
	id: string;
	realizedPnl?: number;
	feedback?: unknown;
	closedAt?: string;
}): Promise<PositionCycleCandidateRecord | null> {
	await ensurePositionCycleCandidateTable();
	const now = getChinaTimeISO();
	await dbClient.execute({
		sql: `UPDATE position_cycle_candidates
			SET status = 'closed_feedback',
				closed_at = ?,
				realized_pnl = ?,
				feedback_json = ?,
				updated_at = ?
			WHERE id = ?
				AND status IN ('opened', 'closed_feedback')
				AND linked_position_uid IS NOT NULL AND linked_position_uid <> ''`,
		args: [
			input.closedAt || now,
			input.realizedPnl ?? null,
			safeJsonStringify(input.feedback || {}, "{}"),
			now,
			input.id,
		],
	});
	const saved = await getPositionCycleCandidate(input.id);
	if (!saved) {
		logger.warn(`中长周期候选反馈未找到记录: ${input.id}`);
	}
	return saved;
}
