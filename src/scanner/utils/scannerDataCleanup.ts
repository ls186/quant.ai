/**
 * Scanner 诊断数据清理工具。
 * 中文注释：这里统一 API、脚本和测试的清理口径，默认 dry-run，避免误删交易诊断数据。
 */
import type { Client } from "@libsql/client";
import type { InValue } from "@libsql/core/api";

export const SCANNER_CLEANUP_TABLES = [
	"market_signals",
	"scanner_gate_events",
	"scanner_signal_attributions",
	"scanner_forward_evaluations",
	"scanner_forward_capture_attempts",
] as const;

export type ScannerCleanupTable = (typeof SCANNER_CLEANUP_TABLES)[number];

type DbRow = Record<string, unknown>;

export interface ScannerDataCleanupInput {
	all?: boolean;
	days?: number;
	symbol?: string;
	grade?: string;
	dry?: boolean;
	includeDerived?: boolean;
	tables?: string[] | string;
	retentionDays?: Record<string, number | undefined>;
	now?: number;
}

export interface ScannerCleanupTableResult {
	table: ScannerCleanupTable;
	matchedCount: number;
	deletedCount: number;
	mode: string;
	cutoff?: number | string;
	cutoffCompleted?: number;
	cutoffPending?: number;
}

export interface ScannerDataCleanupResult {
	dry: boolean;
	all: boolean;
	days: number;
	tables: ScannerCleanupTableResult[];
	matchedCount: number;
	deletedCount: number;
	mode: string;
}

const allowedTables = new Set<string>(SCANNER_CLEANUP_TABLES);

const DEFAULT_RETENTION_DAYS: Record<ScannerCleanupTable, number> = {
	market_signals: 30,
	scanner_gate_events: 30,
	scanner_signal_attributions: 30,
	scanner_forward_evaluations: 90,
	scanner_forward_capture_attempts: 90,
};

const DEFAULT_FORWARD_PENDING_DAYS = 14;

function normalizeSymbol(value: unknown): string {
	return String(value || "")
		.trim()
		.toUpperCase()
		.replace(/[-_]?USDT$/, "");
}

function normalizeGrade(value: unknown): string {
	const grade = String(value || "")
		.trim()
		.toUpperCase();
	return ["S", "A", "B", "C"].includes(grade) ? grade : "";
}

function normalizeTables(
	input: ScannerDataCleanupInput,
): ScannerCleanupTable[] {
	const hasExplicitTables = Array.isArray(input.tables)
		? input.tables.length > 0
		: typeof input.tables === "string" && input.tables.trim().length > 0;
	const rawTables = Array.isArray(input.tables)
		? input.tables
		: typeof input.tables === "string" && input.tables.trim()
			? input.tables.split(",")
			: [];
	const selected = rawTables
		.map((item) => String(item || "").trim())
		.filter((item) => allowedTables.has(item)) as ScannerCleanupTable[];
	if (selected.length > 0) return Array.from(new Set(selected));
	if (hasExplicitTables) return [];
	if (input.includeDerived) return [...SCANNER_CLEANUP_TABLES];
	return ["market_signals"];
}

function retentionFor(
	input: ScannerDataCleanupInput,
	table: ScannerCleanupTable,
	fallback: number,
): number {
	const specific = Number(input.retentionDays?.[table]);
	const generic = Number(input.days);
	const value =
		Number.isFinite(specific) && specific > 0
			? specific
			: Number.isFinite(generic) && generic > 0
				? generic
				: fallback;
	return Math.max(1, Math.min(3650, value));
}

function forwardPendingRetention(input: ScannerDataCleanupInput): number {
	const specific = Number(
		input.retentionDays?.scanner_forward_evaluations_pending ??
			input.retentionDays?.forward_pending,
	);
	const generic = Number(input.days);
	const value =
		Number.isFinite(specific) && specific > 0
			? specific
			: Number.isFinite(generic) && generic > 0
				? generic
				: DEFAULT_FORWARD_PENDING_DAYS;
	return Math.max(1, Math.min(3650, value));
}

function createdAtOlderThan(column: string, cutoffMs: number) {
	return {
		sql: `((strftime('%s', ${column}) * 1000) < ? OR ${column} < ?)`,
		args: [cutoffMs, new Date(cutoffMs).toISOString()] satisfies InValue[],
	};
}

async function tableExists(
	client: Client,
	table: ScannerCleanupTable,
): Promise<boolean> {
	const result = await client.execute({
		sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
		args: [table],
	});
	return result.rows.length > 0;
}

function addSymbolFilter(
	table: ScannerCleanupTable,
	where: string[],
	args: InValue[],
	symbol: string,
) {
	if (!symbol) return;
	if (table === "market_signals") {
		where.push("UPPER(symbol) = ?");
		args.push(symbol);
		return;
	}
	where.push("UPPER(symbol) LIKE ?");
	args.push(`%${symbol}%`);
}

function addGradeFilter(
	table: ScannerCleanupTable,
	where: string[],
	args: InValue[],
	grade: string,
) {
	if (!grade) return;
	if (table === "scanner_gate_events") {
		where.push(
			"(UPPER(COALESCE(original_grade, '')) = ? OR UPPER(COALESCE(effective_grade, '')) = ?)",
		);
		args.push(grade, grade);
		return;
	}
	if (
		table === "market_signals" ||
		table === "scanner_signal_attributions" ||
		table === "scanner_forward_evaluations" ||
		table === "scanner_forward_capture_attempts"
	) {
		where.push("UPPER(grade) = ?");
		args.push(grade);
	}
}

function buildTableWhere(
	input: ScannerDataCleanupInput,
	table: ScannerCleanupTable,
): {
	whereSql: string;
	args: InValue[];
	mode: string;
	extra: Partial<ScannerCleanupTableResult>;
} {
	const where: string[] = [];
	const args: InValue[] = [];
	const now = Number.isFinite(Number(input.now))
		? Number(input.now)
		: Date.now();
	const all = Boolean(input.all);
	const symbol = normalizeSymbol(input.symbol);
	const grade = normalizeGrade(input.grade);
	const extra: Partial<ScannerCleanupTableResult> = {};
	let mode = "all";

	if (!all) {
		if (table === "scanner_forward_evaluations") {
			const completedDays = retentionFor(
				input,
				"scanner_forward_evaluations",
				DEFAULT_RETENTION_DAYS.scanner_forward_evaluations,
			);
			const pendingDays = forwardPendingRetention(input);
			const completedCutoff = now - completedDays * 24 * 60 * 60 * 1000;
			const pendingCutoff = now - pendingDays * 24 * 60 * 60 * 1000;
			where.push(`(
				(COALESCE(outcome_status, 'pending') IN ('resolved', 'checked', 'completed') AND timestamp < ?)
				OR
				(COALESCE(outcome_status, 'pending') NOT IN ('resolved', 'checked', 'completed') AND timestamp < ?)
			)`);
			args.push(completedCutoff, pendingCutoff);
			extra.cutoffCompleted = completedCutoff;
			extra.cutoffPending = pendingCutoff;
			mode = `forward_completed_${completedDays}_days_pending_${pendingDays}_days`;
		} else if (
			table === "scanner_gate_events" ||
			table === "scanner_signal_attributions"
		) {
			const days = retentionFor(input, table, DEFAULT_RETENTION_DAYS[table]);
			const cutoff = now - days * 24 * 60 * 60 * 1000;
			const timeWhere = createdAtOlderThan("created_at", cutoff);
			where.push(timeWhere.sql);
			args.push(...timeWhere.args);
			extra.cutoff = cutoff;
			mode = `older_than_${days}_days`;
		} else {
			const days = retentionFor(input, table, DEFAULT_RETENTION_DAYS[table]);
			const cutoff = now - days * 24 * 60 * 60 * 1000;
			where.push("timestamp < ?");
			args.push(cutoff);
			extra.cutoff = cutoff;
			mode = `older_than_${days}_days`;
		}
	}

	addSymbolFilter(table, where, args, symbol);
	addGradeFilter(table, where, args, grade);

	return {
		whereSql: where.length ? `WHERE ${where.join(" AND ")}` : "",
		args,
		mode,
		extra,
	};
}

export async function cleanupScannerData(
	client: Client,
	input: ScannerDataCleanupInput = {},
): Promise<ScannerDataCleanupResult> {
	const dry = input.dry !== false;
	const all = Boolean(input.all);
	const tables = normalizeTables(input);
	const defaultDays =
		Number.isFinite(Number(input.days)) && Number(input.days) > 0
			? Number(input.days)
			: DEFAULT_RETENTION_DAYS.market_signals;
	const results: ScannerCleanupTableResult[] = [];

	for (const table of tables) {
		if (!(await tableExists(client, table))) {
			results.push({
				table,
				matchedCount: 0,
				deletedCount: 0,
				mode: "missing",
			});
			continue;
		}

		const { whereSql, args, mode, extra } = buildTableWhere(input, table);
		const countResult = await client.execute({
			sql: `SELECT COUNT(*) AS cnt FROM ${table} ${whereSql}`,
			args,
		});
		const matchedCount = Number(
			(countResult.rows[0] as DbRow | undefined)?.cnt || 0,
		);
		let deletedCount = 0;
		if (!dry && matchedCount > 0) {
			const deleteResult = await client.execute({
				sql: `DELETE FROM ${table} ${whereSql}`,
				args,
			});
			deletedCount = Number(deleteResult.rowsAffected || 0);
		}
		results.push({
			table,
			matchedCount,
			deletedCount,
			mode,
			...extra,
		});
	}

	const matchedCount = results.reduce(
		(sum, item) => sum + item.matchedCount,
		0,
	);
	const deletedCount = results.reduce(
		(sum, item) => sum + item.deletedCount,
		0,
	);
	return {
		dry,
		all,
		days: defaultDays,
		tables: results,
		matchedCount,
		deletedCount,
		mode:
			results.length === 0
				? "empty"
				: results.length === 1
					? results[0]?.mode || "empty"
					: "multi_table",
	};
}
