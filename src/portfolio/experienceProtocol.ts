/**
 * AI Portfolio 经验自进化协议（借鉴 TalyxTerminal bots/experience.py）。
 *
 * 核心治理约束：
 * 1. 不可变事实账本（`ai_portfolio_experience_ledger`）与可演进教训库（`ai_portfolio_experience_lessons`）严格分离，
 *    禁止任何更新/覆盖历史实验与实盘结果数字。
 * 2. 严格晋升门槛：同一教训须在 30 天滚动窗口内复现 >= 3 次且跨越 >= 2 个独立任务/周期（`distinctTasks >= 2`），
 *    才具备晋升常驻指令（`standing`）资格。
 * 3. 三档治理模式（`AI_PORTFOLIO_EXPERIENCE_MODE`）：
 *    - `off`（默认）：不读取、不注入、不自动晋升，确保零意外 Prompt 漂移；
 *    - `ask`：达标后进入 `pending_approval`，需显式审批后晋升；
 *    - `auto`：达标且未超上限时自动晋升为 `standing`。
 * 4. 常驻指令硬上限 `12` 条（`EXPERIENCE_STANDING_HARD_CAP = 12`），防止 Prompt 膨胀与注意力稀释。
 * 5. 整理（`consolidateExperienceLessons`）前自动备份快照，支持一键回滚（`rollbackExperienceLessons`），且绝不修改不可变账本。
 */
import crypto from "node:crypto";
import type { Client } from "@libsql/client";
import { getRuntimeString, invalidateRuntimeConfigCache } from "../utils/runtimeConfig";

export type ExperienceMode = "off" | "ask" | "auto";
export type ExperienceLessonStatus = "candidate" | "pending_approval" | "standing" | "archived";

export const EXPERIENCE_PROMOTE_MIN_OCCURRENCES = 3;
export const EXPERIENCE_PROMOTE_MIN_TASKS = 2;
export const EXPERIENCE_RECURRENCE_WINDOW_DAYS = 30;
export const EXPERIENCE_STANDING_HARD_CAP = 12;
export const EXPERIENCE_MAX_BACKUPS = 20;

export interface ExperienceLedgerEntry {
	id: string;
	environment: string;
	taskId: string;
	symbol: string | null;
	strategy: string | null;
	action: string | null;
	hypothesis: string;
	outcome: string;
	deltaR: number | null;
	runRef: string | null;
	createdAt: number;
}

export interface ExperienceOccurrence {
	taskId: string;
	ledgerId: string | null;
	at: number;
}

export interface ExperienceLesson {
	id: string;
	environment: string;
	signature: string;
	title: string;
	ruleText: string;
	applicability: string;
	status: ExperienceLessonStatus;
	occurrences: ExperienceOccurrence[];
	occurrenceCount30d: number;
	distinctTasks30d: number;
	promotedAt: number | null;
	updatedAt: number;
}

export interface ExperienceLessonSummary {
	id: string;
	title: string;
	ruleText: string;
	applicability: string;
	occurrences30d: number;
	distinctTasks30d: number;
}

export interface ExperienceBackupSummary {
	id: string;
	environment: string;
	reason: string;
	lessonCount: number;
	createdAt: number;
}

const initializedDbs = new WeakSet<object>();

export function getExperienceMode(): ExperienceMode {
	const raw = String(
		getRuntimeString("AI_PORTFOLIO_EXPERIENCE_MODE", process.env.AI_PORTFOLIO_EXPERIENCE_MODE || "off"),
	)
		.trim()
		.toLowerCase();
	if (raw === "ask" || raw === "auto") return raw;
	return "off";
}

export function normalizeLessonSignature(title: string, applicability: string): string {
	const norm = `${title.trim().toLowerCase()}|${applicability.trim().toLowerCase()}`.replace(/\s+/g, " ");
	return crypto.createHash("sha256").update(norm).digest("hex").slice(0, 24);
}

export function computeRecurrence30d(
	occurrences: ExperienceOccurrence[],
	now = Date.now(),
): { count: number; distinctTasks: number } {
	const cutoff = now - EXPERIENCE_RECURRENCE_WINDOW_DAYS * 86_400_000;
	const recent = occurrences.filter((o) => Number.isFinite(o.at) && o.at >= cutoff && o.at <= now + 60_000);
	const tasks = new Set(recent.map((o) => o.taskId).filter(Boolean));
	return { count: recent.length, distinctTasks: tasks.size };
}

export async function ensureExperienceTables(db: Pick<Client, "execute">): Promise<void> {
	if (initializedDbs.has(db as unknown as object)) return;
	await db.execute(`
		CREATE TABLE IF NOT EXISTS ai_portfolio_experience_ledger (
			id TEXT PRIMARY KEY,
			environment TEXT NOT NULL,
			task_id TEXT NOT NULL,
			symbol TEXT,
			strategy TEXT,
			action TEXT,
			hypothesis TEXT NOT NULL,
			outcome TEXT NOT NULL,
			delta_r REAL,
			run_ref TEXT,
			created_at INTEGER NOT NULL
		)
	`);
	await db.execute(
		"CREATE INDEX IF NOT EXISTS idx_exp_ledger_env_created ON ai_portfolio_experience_ledger(environment, created_at DESC)",
	);
	await db.execute(`
		CREATE TABLE IF NOT EXISTS ai_portfolio_experience_lessons (
			id TEXT PRIMARY KEY,
			environment TEXT NOT NULL,
			signature TEXT NOT NULL,
			title TEXT NOT NULL,
			rule_text TEXT NOT NULL,
			applicability TEXT NOT NULL,
			status TEXT NOT NULL,
			occurrences_json TEXT NOT NULL,
			occurrence_count_30d INTEGER NOT NULL DEFAULT 0,
			distinct_tasks_30d INTEGER NOT NULL DEFAULT 0,
			promoted_at INTEGER,
			updated_at INTEGER NOT NULL,
			UNIQUE(environment, signature)
		)
	`);
	await db.execute(
		"CREATE INDEX IF NOT EXISTS idx_exp_lessons_env_status ON ai_portfolio_experience_lessons(environment, status, updated_at DESC)",
	);
	await db.execute(`
		CREATE TABLE IF NOT EXISTS ai_portfolio_experience_backups (
			id TEXT PRIMARY KEY,
			environment TEXT NOT NULL,
			reason TEXT NOT NULL,
			lessons_snapshot_json TEXT NOT NULL,
			created_at INTEGER NOT NULL
		)
	`);
	await db.execute(
		"CREATE INDEX IF NOT EXISTS idx_exp_backups_env_created ON ai_portfolio_experience_backups(environment, created_at DESC)",
	);
	initializedDbs.add(db as unknown as object);
}

function mapLessonRow(row: Record<string, unknown>, now = Date.now()): ExperienceLesson {
	let occurrences: ExperienceOccurrence[] = [];
	try {
		const parsed = JSON.parse(String(row.occurrences_json || "[]"));
		if (Array.isArray(parsed)) {
			occurrences = parsed
				.filter((x) => x && typeof x === "object" && typeof x.taskId === "string" && Number.isFinite(Number(x.at)))
				.map((x) => ({
					taskId: String(x.taskId),
					ledgerId: x.ledgerId ? String(x.ledgerId) : null,
					at: Number(x.at),
				}));
		}
	} catch {}
	const rec = computeRecurrence30d(occurrences, now);
	return {
		id: String(row.id),
		environment: String(row.environment),
		signature: String(row.signature),
		title: String(row.title),
		ruleText: String(row.rule_text),
		applicability: String(row.applicability),
		status: String(row.status) as ExperienceLessonStatus,
		occurrences,
		occurrenceCount30d: rec.count,
		distinctTasks30d: rec.distinctTasks,
		promotedAt: row.promoted_at != null ? Number(row.promoted_at) : null,
		updatedAt: Number(row.updated_at),
	};
}

/**
 * 追加不可变事实记录（Append-Only）：记录单次交易/周期/回测假设与实际结果。
 */
export async function appendExperienceLedger(
	db: Pick<Client, "execute">,
	input: Omit<ExperienceLedgerEntry, "id" | "createdAt"> & { now?: number },
): Promise<ExperienceLedgerEntry> {
	await ensureExperienceTables(db);
	const createdAt = input.now ?? Date.now();
	const id = `exp_led_${createdAt}_${crypto.randomBytes(4).toString("hex")}`;
	const entry: ExperienceLedgerEntry = {
		id,
		environment: input.environment,
		taskId: input.taskId.trim(),
		symbol: input.symbol ? input.symbol.trim().toUpperCase() : null,
		strategy: input.strategy ? input.strategy.trim() : null,
		action: input.action ? input.action.trim() : null,
		hypothesis: input.hypothesis.trim().slice(0, 400),
		outcome: input.outcome.trim().slice(0, 400),
		deltaR: input.deltaR !== null && Number.isFinite(input.deltaR) ? Number(input.deltaR.toFixed(4)) : null,
		runRef: input.runRef ? input.runRef.trim().slice(0, 120) : null,
		createdAt,
	};
	await db.execute({
		sql: `INSERT INTO ai_portfolio_experience_ledger
		        (id, environment, task_id, symbol, strategy, action, hypothesis, outcome, delta_r, run_ref, created_at)
		      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		args: [
			entry.id,
			entry.environment,
			entry.taskId,
			entry.symbol,
			entry.strategy,
			entry.action,
			entry.hypothesis,
			entry.outcome,
			entry.deltaR,
			entry.runRef,
			entry.createdAt,
		],
	});
	return entry;
}

/**
 * 记录一条教训复现观测；达到 30 天内 >=3 次且 >=2 独立任务时，按模式进入待审批或自动晋升（受 12 条常驻硬上限保护）。
 */
export async function recordExperienceLessonObservation(
	db: Pick<Client, "execute">,
	input: {
		environment: string;
		title: string;
		ruleText: string;
		applicability: string;
		taskId: string;
		ledgerId?: string | null;
		observedAt?: number;
		mode?: ExperienceMode;
		now?: number;
	},
): Promise<{
	lesson: ExperienceLesson;
	promoted: boolean;
	proposedForApproval: boolean;
	capReached: boolean;
	deduplicated?: boolean;
}> {
	await ensureExperienceTables(db);
	const now = input.now ?? Date.now();
	const observedAt = input.observedAt ?? now;
	const mode = input.mode ?? getExperienceMode();
	const title = input.title.trim().slice(0, 120);
	const ruleText = input.ruleText.trim().slice(0, 240);
	const applicability = input.applicability.trim().slice(0, 120);
	const signature = normalizeLessonSignature(title, applicability);

	const existingRes = await db.execute({
		sql: "SELECT * FROM ai_portfolio_experience_lessons WHERE environment = ? AND signature = ? LIMIT 1",
		args: [input.environment, signature],
	});

	let id: string;
	let status: ExperienceLessonStatus;
	let occurrences: ExperienceOccurrence[];
	let promotedAt: number | null;

	if (existingRes.rows.length > 0) {
		const prev = mapLessonRow(existingRes.rows[0] as Record<string, unknown>, now);
		// 若携带 ledgerId 且该事实账本条目已计入本教训，幂等跳过避免重复聚类虚增复现次数
		if (input.ledgerId && prev.occurrences.some((o) => o.ledgerId === input.ledgerId)) {
			return {
				lesson: prev,
				promoted: false,
				proposedForApproval: false,
				capReached: false,
				deduplicated: true,
			};
		}
		id = prev.id;
		status = prev.status === "archived" ? "candidate" : prev.status;
		occurrences = [...prev.occurrences, { taskId: input.taskId.trim(), ledgerId: input.ledgerId ?? null, at: observedAt }];
		// 保留最近 60 条复现记录防止 JSON 无限膨胀
		if (occurrences.length > 60) occurrences = occurrences.slice(-60);
		promotedAt = prev.promotedAt;
	} else {
		id = `exp_lsn_${now}_${crypto.randomBytes(4).toString("hex")}`;
		status = "candidate";
		occurrences = [{ taskId: input.taskId.trim(), ledgerId: input.ledgerId ?? null, at: observedAt }];
		promotedAt = null;
	}

	const rec = computeRecurrence30d(occurrences, now);
	const meetsThreshold =
		rec.count >= EXPERIENCE_PROMOTE_MIN_OCCURRENCES && rec.distinctTasks >= EXPERIENCE_PROMOTE_MIN_TASKS;

	let promoted = false;
	let proposedForApproval = false;
	let capReached = false;

	if (meetsThreshold && status !== "standing") {
		if (mode === "auto") {
			const standingCountRes = await db.execute({
				sql: "SELECT COUNT(*) AS n FROM ai_portfolio_experience_lessons WHERE environment = ? AND status = 'standing'",
				args: [input.environment],
			});
			const standingCount = Number((standingCountRes.rows[0] as Record<string, unknown>)?.n ?? 0);
			if (standingCount < EXPERIENCE_STANDING_HARD_CAP) {
				status = "standing";
				promotedAt = now;
				promoted = true;
			} else {
				status = "pending_approval";
				capReached = true;
				proposedForApproval = true;
			}
		} else if (mode === "ask") {
			status = "pending_approval";
			proposedForApproval = true;
		}
	}

	await db.execute({
		sql: `INSERT INTO ai_portfolio_experience_lessons
		        (id, environment, signature, title, rule_text, applicability, status, occurrences_json, occurrence_count_30d, distinct_tasks_30d, promoted_at, updated_at)
		      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		      ON CONFLICT(environment, signature) DO UPDATE SET
		        title = excluded.title,
		        rule_text = excluded.rule_text,
		        applicability = excluded.applicability,
		        status = excluded.status,
		        occurrences_json = excluded.occurrences_json,
		        occurrence_count_30d = excluded.occurrence_count_30d,
		        distinct_tasks_30d = excluded.distinct_tasks_30d,
		        promoted_at = excluded.promoted_at,
		        updated_at = excluded.updated_at`,
		args: [
			id,
			input.environment,
			signature,
			title,
			ruleText,
			applicability,
			status,
			JSON.stringify(occurrences),
			rec.count,
			rec.distinctTasks,
			promotedAt,
			now,
		],
	});

	return {
		lesson: {
			id,
			environment: input.environment,
			signature,
			title,
			ruleText,
			applicability,
			status,
			occurrences,
			occurrenceCount30d: rec.count,
			distinctTasks30d: rec.distinctTasks,
			promotedAt,
			updatedAt: now,
		},
		promoted,
		proposedForApproval,
		capReached,
	};
}

export async function approveExperienceLesson(
	db: Pick<Client, "execute">,
	lessonId: string,
	now = Date.now(),
): Promise<ExperienceLesson> {
	await ensureExperienceTables(db);
	const rowRes = await db.execute({
		sql: "SELECT * FROM ai_portfolio_experience_lessons WHERE id = ? LIMIT 1",
		args: [lessonId],
	});
	if (rowRes.rows.length === 0) throw new Error(`未找到经验教训: ${lessonId}`);
	const lesson = mapLessonRow(rowRes.rows[0] as Record<string, unknown>, now);
	if (lesson.status === "standing") return lesson;

	const countRes = await db.execute({
		sql: "SELECT COUNT(*) AS n FROM ai_portfolio_experience_lessons WHERE environment = ? AND status = 'standing'",
		args: [lesson.environment],
	});
	const standingCount = Number((countRes.rows[0] as Record<string, unknown>)?.n ?? 0);
	if (standingCount >= EXPERIENCE_STANDING_HARD_CAP) {
		throw new Error(`常驻经验指令已达硬上限 ${EXPERIENCE_STANDING_HARD_CAP} 条，请先归档旧条目再晋升`);
	}

	await db.execute({
		sql: "UPDATE ai_portfolio_experience_lessons SET status = 'standing', promoted_at = ?, updated_at = ? WHERE id = ?",
		args: [now, now, lessonId],
	});
	return { ...lesson, status: "standing", promotedAt: now, updatedAt: now };
}

export async function archiveExperienceLesson(
	db: Pick<Client, "execute">,
	lessonId: string,
	now = Date.now(),
): Promise<boolean> {
	await ensureExperienceTables(db);
	const res = await db.execute({
		sql: "UPDATE ai_portfolio_experience_lessons SET status = 'archived', updated_at = ? WHERE id = ?",
		args: [now, lessonId],
	});
	return Number(res.rowsAffected || 0) > 0;
}

/**
 * 整理过期候选教训前自动创建备份快照（绝不篡改不可变 ledger），支持通过 rollbackExperienceLessons 一键还原。
 */
export async function consolidateExperienceLessons(
	db: Pick<Client, "execute">,
	input: { environment: string; staleDays?: number; reason?: string; now?: number },
): Promise<{ backupId: string; archivedCount: number; standingCount: number }> {
	await ensureExperienceTables(db);
	const now = input.now ?? Date.now();
	const staleDays = Math.max(7, Math.floor(input.staleDays ?? 60));
	const cutoff = now - staleDays * 86_400_000;

	const allRes = await db.execute({
		sql: "SELECT * FROM ai_portfolio_experience_lessons WHERE environment = ? ORDER BY updated_at DESC",
		args: [input.environment],
	});
	const snapshotRows = allRes.rows as Array<Record<string, unknown>>;
	const backupId = `exp_bak_${now}_${crypto.randomBytes(4).toString("hex")}`;
	await db.execute({
		sql: `INSERT INTO ai_portfolio_experience_backups (id, environment, reason, lessons_snapshot_json, created_at)
		      VALUES (?, ?, ?, ?, ?)`,
		args: [backupId, input.environment, input.reason || "consolidate", JSON.stringify(snapshotRows), now],
	});

	// 裁剪超出保留上限的历史备份
	await db.execute({
		sql: `DELETE FROM ai_portfolio_experience_backups
		      WHERE environment = ? AND id NOT IN (
		        SELECT id FROM ai_portfolio_experience_backups
		        WHERE environment = ? ORDER BY created_at DESC LIMIT ?
		      )`,
		args: [input.environment, input.environment, EXPERIENCE_MAX_BACKUPS],
	});

	// 仅归档长期未复现的 candidate / pending_approval（保留已验证 standing，且永不改 ledger）
	const archivedRes = await db.execute({
		sql: `UPDATE ai_portfolio_experience_lessons
		      SET status = 'archived', updated_at = ?
		      WHERE environment = ?
		        AND status IN ('candidate', 'pending_approval')
		        AND updated_at < ?`,
		args: [now, input.environment, cutoff],
	});

	const standingRes = await db.execute({
		sql: "SELECT COUNT(*) AS n FROM ai_portfolio_experience_lessons WHERE environment = ? AND status = 'standing'",
		args: [input.environment],
	});

	return {
		backupId,
		archivedCount: Number(archivedRes.rowsAffected || 0),
		standingCount: Number((standingRes.rows[0] as Record<string, unknown>)?.n ?? 0),
	};
}

/**
 * 一键回滚至指定备份快照的教训表状态（在事务内原子还原；不可变事实账本 ledger 保持完整不变）。
 */
export async function rollbackExperienceLessons(
	db: Pick<Client, "execute"> & Pick<Client, "transaction">,
	backupId: string,
): Promise<{ environment: string; restoredLessons: number }> {
	await ensureExperienceTables(db);
	const bakRes = await db.execute({
		sql: "SELECT environment, lessons_snapshot_json FROM ai_portfolio_experience_backups WHERE id = ? LIMIT 1",
		args: [backupId],
	});
	if (bakRes.rows.length === 0) throw new Error(`未找到经验备份快照: ${backupId}`);
	const environment = String((bakRes.rows[0] as Record<string, unknown>).environment);
	const snapshotRows = JSON.parse(
		String((bakRes.rows[0] as Record<string, unknown>).lessons_snapshot_json || "[]"),
	) as Array<Record<string, unknown>>;

	const tx = await db.transaction("write");
	try {
		await tx.execute({
			sql: "DELETE FROM ai_portfolio_experience_lessons WHERE environment = ?",
			args: [environment],
		});
		for (const row of snapshotRows) {
			await tx.execute({
				sql: `INSERT INTO ai_portfolio_experience_lessons
				        (id, environment, signature, title, rule_text, applicability, status, occurrences_json, occurrence_count_30d, distinct_tasks_30d, promoted_at, updated_at)
				      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				args: [
					String(row.id),
					String(row.environment),
					String(row.signature),
					String(row.title),
					String(row.rule_text),
					String(row.applicability),
					String(row.status),
					String(row.occurrences_json || "[]"),
					Number(row.occurrence_count_30d ?? 0),
					Number(row.distinct_tasks_30d ?? 0),
					row.promoted_at != null ? Number(row.promoted_at) : null,
					Number(row.updated_at ?? Date.now()),
				],
			});
		}
		await tx.commit();
	} finally {
		tx.close();
	}

	return { environment, restoredLessons: snapshotRows.length };
}

export async function getStandingExperienceLessons(
	db: Pick<Client, "execute">,
	environment: string,
	now = Date.now(),
): Promise<ExperienceLessonSummary[]> {
	const tableExists = await db.execute(
		"SELECT 1 FROM sqlite_master WHERE type='table' AND name='ai_portfolio_experience_lessons' LIMIT 1",
	);
	if (tableExists.rows.length === 0) return [];
	const res = await db.execute({
		sql: `SELECT * FROM ai_portfolio_experience_lessons
		      WHERE environment = ? AND status = 'standing'
		      ORDER BY occurrence_count_30d DESC, promoted_at DESC
		      LIMIT ?`,
		args: [environment, EXPERIENCE_STANDING_HARD_CAP],
	});
	return (res.rows as Array<Record<string, unknown>>).map((row) => {
		const l = mapLessonRow(row, now);
		return {
			id: l.id,
			title: l.title,
			ruleText: l.ruleText,
			applicability: l.applicability,
			occurrences30d: l.occurrenceCount30d,
			distinctTasks30d: l.distinctTasks30d,
		};
	});
}

export async function listExperienceBackups(
	db: Pick<Client, "execute">,
	environment: string,
	limit = 10,
): Promise<ExperienceBackupSummary[]> {
	const tableExists = await db.execute(
		"SELECT 1 FROM sqlite_master WHERE type='table' AND name='ai_portfolio_experience_backups' LIMIT 1",
	);
	if (tableExists.rows.length === 0) return [];
	const res = await db.execute({
		sql: `SELECT id, environment, reason, lessons_snapshot_json, created_at
		      FROM ai_portfolio_experience_backups
		      WHERE environment = ?
		      ORDER BY created_at DESC LIMIT ?`,
		args: [environment, Math.max(1, Math.min(20, limit))],
	});
	return (res.rows as Array<Record<string, unknown>>).map((row) => {
		let count = 0;
		try {
			const arr = JSON.parse(String(row.lessons_snapshot_json || "[]"));
			if (Array.isArray(arr)) count = arr.length;
		} catch {}
		return {
			id: String(row.id),
			environment: String(row.environment),
			reason: String(row.reason || ""),
			lessonCount: count,
			createdAt: Number(row.created_at),
		};
	});
}

export async function getExperienceModeFromDb(db: Pick<Client, "execute">): Promise<ExperienceMode> {
	try {
		const res = await db.execute({
			sql: "SELECT value FROM system_config WHERE key = 'runtime:AI_PORTFOLIO_EXPERIENCE_MODE' LIMIT 1",
			args: [],
		});
		const raw = String((res.rows[0] as Record<string, unknown> | undefined)?.value ?? getExperienceMode())
			.trim()
			.toLowerCase();
		if (raw === "ask" || raw === "auto") return raw;
		return "off";
	} catch {
		return getExperienceMode();
	}
}

export async function setExperienceMode(
	db: Pick<Client, "execute">,
	mode: ExperienceMode,
	now = Date.now(),
): Promise<ExperienceMode> {
	const normalized: ExperienceMode = mode === "ask" || mode === "auto" ? mode : "off";
	await db.execute({
		sql: `INSERT INTO system_config (key, value, updated_at)
		      VALUES ('runtime:AI_PORTFOLIO_EXPERIENCE_MODE', ?, ?)
		      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		args: [normalized, new Date(now).toISOString()],
	});
	invalidateRuntimeConfigCache(["AI_PORTFOLIO_EXPERIENCE_MODE"]);
	return normalized;
}

export interface PortfolioExperienceSummary {
	environment: string;
	mode: ExperienceMode;
	hardCap: number;
	standing: ExperienceLesson[];
	pendingApproval: ExperienceLesson[];
	candidates: ExperienceLesson[];
	recentLedger: ExperienceLedgerEntry[];
	backups: ExperienceBackupSummary[];
}

export async function summarizePortfolioExperience(
	db: Pick<Client, "execute">,
	environment: string,
	options: { ledgerLimit?: number; now?: number } = {},
): Promise<PortfolioExperienceSummary> {
	const now = options.now ?? Date.now();
	const ledgerLimit = Math.max(1, Math.min(30, Math.floor(options.ledgerLimit ?? 12)));
	const mode = await getExperienceModeFromDb(db);
	const hasLessons = (
		await db.execute(
			"SELECT 1 FROM sqlite_master WHERE type='table' AND name='ai_portfolio_experience_lessons' LIMIT 1",
		)
	).rows.length > 0;
	const hasLedger = (
		await db.execute(
			"SELECT 1 FROM sqlite_master WHERE type='table' AND name='ai_portfolio_experience_ledger' LIMIT 1",
		)
	).rows.length > 0;

	const standing: ExperienceLesson[] = [];
	const pendingApproval: ExperienceLesson[] = [];
	const candidates: ExperienceLesson[] = [];

	if (hasLessons) {
		const res = await db.execute({
			sql: `SELECT * FROM ai_portfolio_experience_lessons
			      WHERE environment = ? AND status != 'archived'
			      ORDER BY occurrence_count_30d DESC, updated_at DESC
			      LIMIT 60`,
			args: [environment],
		});
		for (const row of res.rows as Array<Record<string, unknown>>) {
			const lesson = mapLessonRow(row, now);
			if (lesson.status === "standing") standing.push(lesson);
			else if (lesson.status === "pending_approval") pendingApproval.push(lesson);
			else if (lesson.status === "candidate") candidates.push(lesson);
		}
	}

	const recentLedger: ExperienceLedgerEntry[] = [];
	if (hasLedger) {
		const res = await db.execute({
			sql: `SELECT id, environment, task_id, symbol, strategy, action, hypothesis, outcome, delta_r, run_ref, created_at
			      FROM ai_portfolio_experience_ledger
			      WHERE environment = ?
			      ORDER BY created_at DESC LIMIT ?`,
			args: [environment, ledgerLimit],
		});
		for (const row of res.rows as Array<Record<string, unknown>>) {
			recentLedger.push({
				id: String(row.id),
				environment: String(row.environment),
				taskId: String(row.task_id),
				symbol: row.symbol ? String(row.symbol) : null,
				strategy: row.strategy ? String(row.strategy) : null,
				action: row.action ? String(row.action) : null,
				hypothesis: String(row.hypothesis || ""),
				outcome: String(row.outcome || ""),
				deltaR: row.delta_r != null ? Number(row.delta_r) : null,
				runRef: row.run_ref ? String(row.run_ref) : null,
				createdAt: Number(row.created_at),
			});
		}
	}

	const backups = await listExperienceBackups(db, environment, 10);
	return {
		environment,
		mode,
		hardCap: EXPERIENCE_STANDING_HARD_CAP,
		standing: standing.slice(0, EXPERIENCE_STANDING_HARD_CAP),
		pendingApproval,
		candidates: candidates.slice(0, 20),
		recentLedger,
		backups,
	};
}

export interface ExperienceDistillationResult {
	scannedLedgerCount: number;
	clustersMatched: number;
	observationsAdded: number;
	promotedCount: number;
	pendingApprovalCount: number;
}

function actionLabelZh(action: string): string {
	switch (action) {
		case "select_ioc":
			return "IOC 追单";
		case "select_gtx":
			return "GTX 挂单";
		case "select":
			return "开仓选择";
		case "wait":
			return "观望等待";
		case "reject":
			return "拒绝放弃";
		default:
			return action || "决策动作";
	}
}

/**
 * 确定性经验聚类提炼引擎（零 LLM 幻觉）：
 * 从近 30 天不可变事实账本按 `action` 与 `symbol × action` 统计高频负归因与高胜率正向路径，
 * 幂等写入教训库并按当前治理模式触发 `pending_approval` 或 `standing` 晋升。
 */
export async function distillExperienceCandidatesFromLedger(
	db: Pick<Client, "execute">,
	input: { environment: string; windowDays?: number; mode?: ExperienceMode; now?: number },
): Promise<ExperienceDistillationResult> {
	await ensureExperienceTables(db);
	const now = input.now ?? Date.now();
	const windowDays = Math.max(7, Math.min(90, Math.floor(input.windowDays ?? EXPERIENCE_RECURRENCE_WINDOW_DAYS)));
	const mode = input.mode ?? (await getExperienceModeFromDb(db));
	if (mode === "off") {
		return {
			scannedLedgerCount: 0,
			clustersMatched: 0,
			observationsAdded: 0,
			promotedCount: 0,
			pendingApprovalCount: 0,
		};
	}

	const cutoff = now - windowDays * 86_400_000;
	const res = await db.execute({
		sql: `SELECT id, task_id, symbol, action, delta_r, created_at
		      FROM ai_portfolio_experience_ledger
		      WHERE environment = ? AND created_at >= ? AND delta_r IS NOT NULL
		      ORDER BY created_at ASC`,
		args: [input.environment, cutoff],
	});
	const rows = (res.rows as Array<Record<string, unknown>>).map((r) => ({
		id: String(r.id),
		taskId: String(r.task_id || ""),
		symbol: r.symbol ? String(r.symbol).trim().toUpperCase() : "",
		action: r.action ? String(r.action).trim().toLowerCase() : "",
		deltaR: Number(r.delta_r),
		createdAt: Number(r.created_at),
	}));

	if (rows.length < EXPERIENCE_PROMOTE_MIN_OCCURRENCES) {
		return {
			scannedLedgerCount: rows.length,
			clustersMatched: 0,
			observationsAdded: 0,
			promotedCount: 0,
			pendingApprovalCount: 0,
		};
	}

	interface ClusterSpec {
		title: string;
		ruleText: string;
		applicability: string;
		members: typeof rows;
	}
	const clusters: ClusterSpec[] = [];

	const qualifies = (items: typeof rows) => {
		if (items.length < EXPERIENCE_PROMOTE_MIN_OCCURRENCES) return false;
		const tasks = new Set(items.map((x) => x.taskId).filter(Boolean));
		return tasks.size >= EXPERIENCE_PROMOTE_MIN_TASKS;
	};
	const avg = (items: typeof rows) => items.reduce((s, x) => s + x.deltaR, 0) / items.length;

	// 1. 执行路径负归因聚类（IOC / GTX 反复磨损）
	for (const act of ["select_ioc", "select_gtx"] as const) {
		const neg = rows.filter((r) => r.action === act && r.deltaR <= -0.25);
		if (qualifies(neg) && avg(neg) <= -0.25) {
			const meanStr = avg(neg).toFixed(2);
			clusters.push({
				title: act === "select_ioc" ? "IOC 追单高频负归因" : "GTX 挂单高频负归因",
				applicability: `execution:${act}`,
				ruleText:
					act === "select_ioc"
						? `近${windowDays}天 IOC 追单跨多轮产生负归因（均 ΔR ${meanStr}R），相近盘口优先评估 GTX 挂单或提高确信度，避免市价追单滑点`
						: `近${windowDays}天 GTX 挂单跨多轮产生负归因（均 ΔR ${meanStr}R），需收紧逆势接飞刀过滤并确认结构支撑`,
				members: neg,
			});
		}
	}

	// 2. 过度等待踏空聚类（wait 反复错失主趋势）
	const missedWaits = rows.filter((r) => r.action === "wait" && r.deltaR <= -0.35);
	if (qualifies(missedWaits) && avg(missedWaits) <= -0.35) {
		clusters.push({
			title: "高频过度等待踏空",
			applicability: "execution:wait",
			ruleText: `近${windowDays}天多次 wait 错失主升/主跌行情（均 ΔR ${avg(missedWaits).toFixed(2)}R），方向优势清晰且点差正常时应果断择优挂单参与`,
			members: missedWaits,
		});
	}

	// 3. 单标的 × 动作连续负归因聚类
	const bySymAct = new Map<string, typeof rows>();
	for (const r of rows) {
		if (!r.symbol || !r.action || r.deltaR > -0.3) continue;
		const key = `${r.symbol}|${r.action}`;
		const arr = bySymAct.get(key) ?? [];
		arr.push(r);
		bySymAct.set(key, arr);
	}
	for (const [key, items] of bySymAct.entries()) {
		if (!qualifies(items) || avg(items) > -0.3) continue;
		const [sym, act] = key.split("|");
		const actZh = actionLabelZh(act);
		clusters.push({
			title: `${sym} ${actZh}连续负归因`,
			applicability: `symbol:${sym}|action:${act}`,
			ruleText: `近${windowDays}天 ${sym} 的 ${actZh} 跨多轮出现负归因（均 ΔR ${avg(items).toFixed(2)}R），同类入场前需更高相对强弱与量价确认`,
			members: items,
		});
	}

	// 4. 高胜率正向优势执行路径聚类
	for (const act of ["select_gtx", "select_ioc"] as const) {
		const allAct = rows.filter((r) => r.action === act);
		if (!qualifies(allAct)) continue;
		const wins = allAct.filter((r) => r.deltaR > 0);
		const winRate = wins.length / allAct.length;
		const mean = avg(allAct);
		if (winRate >= 0.65 && mean >= 0.35) {
			const actZh = actionLabelZh(act);
			clusters.push({
				title: `${actZh}正向优势执行路径`,
				applicability: `execution:${act}:edge`,
				ruleText: `近${windowDays}天 ${actZh} 跨多轮表现稳健（胜率 ${Math.round(winRate * 100)}% / 均 ΔR +${mean.toFixed(2)}R），相近环境下优先沿用该执行方式`,
				members: wins,
			});
		}
	}

	let observationsAdded = 0;
	let promotedCount = 0;
	let pendingApprovalCount = 0;

	for (const cluster of clusters) {
		for (const m of cluster.members) {
			const resObs = await recordExperienceLessonObservation(db, {
				environment: input.environment,
				title: cluster.title,
				ruleText: cluster.ruleText,
				applicability: cluster.applicability,
				taskId: m.taskId,
				ledgerId: m.id,
				observedAt: m.createdAt,
				mode,
				now,
			});
			if (!resObs.deduplicated) observationsAdded++;
			if (resObs.promoted) promotedCount++;
			if (resObs.proposedForApproval) pendingApprovalCount++;
		}
	}

	return {
		scannedLedgerCount: rows.length,
		clustersMatched: clusters.length,
		observationsAdded,
		promotedCount,
		pendingApprovalCount,
	};
}

export function formatStandingExperiencePrompt(lessons: ExperienceLessonSummary[]): string | null {
	if (!lessons.length) return null;
	const capped = lessons.slice(0, EXPERIENCE_STANDING_HARD_CAP);
	return (
		`已验证常驻组合经验指令（经 30 天跨任务复现晋升，上限 ${EXPERIENCE_STANDING_HARD_CAP} 条，仅在满足适用条件时参考，不得覆盖风控硬护栏）：` +
		JSON.stringify(
			capped.map((l) => ({
				id: l.id,
				title: l.title,
				rule: l.ruleText,
				when: l.applicability,
				seen: `${l.occurrences30d}次/${l.distinctTasks30d}任务`,
			})),
		)
	);
}
