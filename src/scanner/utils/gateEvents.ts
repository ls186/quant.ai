import { reportGatePreflightFailed } from '../../database/reportGateRetention';
import {readRetentionConfig, trimGateDiagnostics} from '../../database/dataRetention';
import { recordGateShadow } from './gateShadowOutcomes';
/**
 * 扫描链路统一 gate 事件持久化。
 */
import { createClient } from "../../database/runtimeClient";
import type { InValue, Client } from "@libsql/core/api";
import { createLogger } from "../../utils/loggerUtils";
import { incMetric } from "../../utils/metrics";
import { readGateRetentionRows } from "../../utils/runtimeConfig";
import { getChinaTimeISO } from "../../utils/timeUtils";
import type { ScannerGateAction, ScannerGateEvent } from "../types/decision";
import { scannerEventBus } from "./eventBus";
import { recordScannerReplayGate } from "../research/scannerReplayCapture";
import {
	scannerGateActionLabel,
	scannerGateIdLabel,
	scannerGateStageLabel,
	scannerReasonCodeLabel,
	scannerRiskFamilyLabel,
} from "./labels";

const logger = createLogger({ name: "scanner-gate-events", level: "info" });

const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

type DbRow = Record<string, unknown>;

export interface ScannerGateStatsQuery {
	since?: string;
	until?: string;
	symbol?: string;
	stage?: string;
	action?: ScannerGateAction | string;
	riskFamily?: string;
	reasonCode?: string;
	limit?: number;
}

export interface ScannerGateStats {
	generatedAt: string;
	window: {
		since?: string;
		until: string;
	};
	total: number;
	byStageAction: Array<{
		stage: string;
		stageLabel: string;
		action: ScannerGateAction;
		actionLabel: string;
		label: string;
		count: number;
	}>;
	byRiskFamily: Array<{ riskFamily: string; label: string; count: number }>;
	reasonCodes: Array<{ reasonCode: string; label: string; count: number }>;
	originalToEffectiveGrade: Array<{
		originalGrade: string;
		effectiveGrade: string;
		count: number;
	}>;
	recent: ScannerGateEvent[];
}

const recentGateEvents: ScannerGateEvent[] = [];
const memoryStats = {
	total: 0,
	byStageAction: new Map<string, number>(),
	byRiskFamily: new Map<string, number>(),
	reasonCodes: new Map<string, number>(),
	originalToEffectiveGrade: new Map<string, number>(),
};

let ensurePromise: Promise<void> | null = null;
let lastPrunedAt = 0;
let pruneRunning = false;
const PRUNE_INTERVAL_MS = 5 * 60 * 1000;
const PRUNE_MAX_BATCHES_PER_TICK = 4;
const NO_PRIMARY_SUMMARY_INTERVAL_MS = 5 * 60 * 1000;
let noPrimaryAccumulator: {
	windowStartedAt: number;
	total: number;
	bySymbol: Map<string, number>;
} = {
	windowStartedAt: 0,
	total: 0,
	bySymbol: new Map(),
};

function isNoPrimaryStructureNoise(event: ScannerGateEvent): boolean {
	return (
		event.stage === "pipeline" &&
		event.gateId === "candidate_evidence" &&
		event.reasonCode === "no_primary_structure"
	);
}

async function accumulateNoPrimaryStructure(
	symbol: string,
	nowMs = Date.now(),
): Promise<void> {
	if (noPrimaryAccumulator.windowStartedAt === 0) {
		noPrimaryAccumulator.windowStartedAt = nowMs;
	}
	noPrimaryAccumulator.total += 1;
	noPrimaryAccumulator.bySymbol.set(
		symbol,
		(noPrimaryAccumulator.bySymbol.get(symbol) || 0) + 1,
	);
	if (nowMs - noPrimaryAccumulator.windowStartedAt < NO_PRIMARY_SUMMARY_INTERVAL_MS) {
		return;
	}
	const snapshot = {
		windowStartedAt: new Date(noPrimaryAccumulator.windowStartedAt).toISOString(),
		windowEndedAt: new Date(nowMs).toISOString(),
		totalSuppressed: noPrimaryAccumulator.total,
		bySymbol: Object.fromEntries(noPrimaryAccumulator.bySymbol.entries()),
	};
	noPrimaryAccumulator = {
		windowStartedAt: nowMs,
		total: 0,
		bySymbol: new Map(),
	};
	await ensureTable();
	await dbClient.execute({
		sql: `INSERT INTO scanner_gate_events
			(signal_id, stage, gate_id, action, reason_code, risk_families, original_grade, effective_grade, symbol, side, score, metadata_json, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		args: [
			null,
			"pipeline",
			"candidate_evidence",
			"block",
			"no_primary_structure_summary",
			"[]",
			null,
			null,
			"ALL",
			null,
			null,
			JSON.stringify(snapshot),
			getChinaTimeISO(),
		] satisfies InValue[],
	});
	await pruneScannerGateEvents();
}

function ensureTable(): Promise<void> {
	if (!ensurePromise) {
		ensurePromise = dbClient
			.executeMultiple(`
CREATE TABLE IF NOT EXISTS scanner_gate_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  signal_id TEXT,
  stage TEXT NOT NULL,
  gate_id TEXT NOT NULL,
  action TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  risk_families TEXT NOT NULL DEFAULT '[]',
  original_grade TEXT,
  effective_grade TEXT,
  symbol TEXT NOT NULL,
  side TEXT,
  score REAL,
  metadata_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scanner_gate_events_created ON scanner_gate_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scanner_gate_events_symbol_created ON scanner_gate_events(symbol, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scanner_gate_events_stage_action_created ON scanner_gate_events(stage, action, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scanner_gate_events_reason_created ON scanner_gate_events(reason_code, created_at DESC);
			`)
			.then(() => undefined);
	}
	return ensurePromise;
}

async function pruneScannerGateEvents(): Promise<void> {
	if (pruneRunning) return;
	const now = Date.now();
	if (now - lastPrunedAt < PRUNE_INTERVAL_MS) return;
	lastPrunedAt = now;
	pruneRunning = true;
	try {
		const started = performance.now();
		const config = readRetentionConfig();
		if (!config.enabled) return;
		const raw = await readGateRetentionRows(dbClient);
		if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1) throw new Error("Invalid gate retention row cap");
		const retentionRows = Math.max(1000, Math.min(200000, Number(raw)));
		const batches = Math.min(PRUNE_MAX_BATCHES_PER_TICK, config.maxBatches);
		for (let i = 0; i < batches && performance.now() - started < 200; i += 1) {
			await trimGateDiagnostics(dbClient, retentionRows, config, i > 0);
			if (i + 1 < batches) {
				await new Promise<void>((resolve) => setImmediate(resolve));
			}
		}
	} catch {
		reportGatePreflightFailed(dbClient);
		// 中文注释：清理失败不影响扫描链路，下一轮节流窗口再尝试。
	} finally {
		pruneRunning = false;
	}
}

function parseLimit(value: unknown): number {
	const parsed = Number.parseInt(String(value || ""), 10);
	if (!Number.isFinite(parsed)) return 120;
	return Math.max(20, Math.min(500, parsed));
}

function normalizeSymbol(value: unknown): string {
	return String(value || "")
		.trim()
		.toUpperCase()
		.replace(/[-_]?USDT$/, "");
}

// Older compatibility rows wrote bridge grade rejections as passes.
const reportedGateAction = (alias = "") =>
	`CASE WHEN ${alias}gate_id = 'ignored' AND ${alias}reason_code = 'below_bridge_min_grade' THEN 'block' ELSE ${alias}action END`;

function buildGateWhere(
	input: ScannerGateStatsQuery,
	alias = "",
): { clause: string; args: InValue[] } {
	const args: InValue[] = [];
	const where: string[] = [];
	const column = `${alias}created_at`;
	if (input.since) {
		const sinceMs = Date.parse(input.since);
		if (Number.isFinite(sinceMs)) {
			where.push(
				`julianday(${column}) >= julianday(?)`,
			);
			args.push(new Date(sinceMs).toISOString());
		} else {
			where.push(`${column} >= ?`);
			args.push(input.since);
		}
	}
	if (input.until) {
		const untilMs = Date.parse(input.until);
		if (!Number.isFinite(untilMs)) throw new Error('Invalid gate window end');
		where.push(`julianday(${column}) < julianday(?)`);
		args.push(new Date(untilMs).toISOString());
	}
	const symbol = normalizeSymbol(input.symbol);
	if (symbol) {
		where.push(`UPPER(${alias}symbol) LIKE ?`);
		args.push(`%${symbol}%`);
	}
	const stage = String(input.stage || "").trim();
	if (stage) {
		where.push(`${alias}stage = ?`);
		args.push(stage);
	}
	const action = String(input.action || "").trim();
	if (action) {
		where.push(`(${reportedGateAction(alias)}) = ?`);
		args.push(action);
	}
	const reasonCode = String(input.reasonCode || "").trim();
	if (reasonCode) {
		where.push(`${alias}reason_code = ?`);
		args.push(reasonCode);
	}
	const riskFamily = String(input.riskFamily || "").trim();
	if (riskFamily) {
		where.push(`${alias}risk_families LIKE ?`);
		args.push(`%${JSON.stringify(riskFamily)}%`);
	}
	return {
		clause: where.length ? `WHERE ${where.join(" AND ")}` : "",
		args,
	};
}

function parseJsonArray(value: unknown): string[] {
	if (Array.isArray(value)) return value.map((item) => String(item));
	try {
		const parsed = JSON.parse(String(value || "[]"));
		return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
	} catch {
		return [];
	}
}

function parseJsonObject(value: unknown): Record<string, unknown> | undefined {
	if (!value) return undefined;
	if (typeof value === "object" && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	try {
		const parsed = JSON.parse(String(value));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

function incMap(map: Map<string, number>, key: string) {
	if (!key) return;
	map.set(key, (map.get(key) || 0) + 1);
}

function decorateGateEvent(event: ScannerGateEvent): ScannerGateEvent {
	const riskFamilies = event.riskFamilies || [];
	return {
		...event,
		stageLabel: scannerGateStageLabel(event.stage),
		gateIdLabel: scannerGateIdLabel(event.gateId),
		actionLabel: scannerGateActionLabel(event.action),
		reasonLabel: scannerReasonCodeLabel(event.reasonCode),
		riskFamilyLabels: riskFamilies.map(scannerRiskFamilyLabel),
	};
}

function rememberInMemory(event: ScannerGateEvent) {
	memoryStats.total += 1;
	incMap(memoryStats.byStageAction, `${event.stage}|${event.action}`);
	incMap(memoryStats.reasonCodes, event.reasonCode);
	if (event.originalGrade || event.effectiveGrade) {
		incMap(
			memoryStats.originalToEffectiveGrade,
			`${event.originalGrade || "-"}|${event.effectiveGrade || "-"}`,
		);
	}
	for (const family of event.riskFamilies || []) {
		incMap(memoryStats.byRiskFamily, family);
	}
	recentGateEvents.unshift(event);
	if (recentGateEvents.length > 200) recentGateEvents.pop();
}

function snapshotMetadata(metadata: ScannerGateEvent["metadata"]) {
	if (!metadata) return undefined;
	// Shadow rule objects keep changing after the event; non-cloneable metadata must not drop the event.
	try { return structuredClone(metadata); } catch { return metadata; }
}

function normalizeGateEvent(event: ScannerGateEvent): ScannerGateEvent {
	return decorateGateEvent({
		...event,
    metadata: snapshotMetadata(event.metadata),
		stage: String(event.stage || "unknown"),
		gateId: String(event.gateId || "unknown_gate"),
		action: event.action || "block",
		reasonCode: String(event.reasonCode || "unknown"),
		riskFamilies: Array.from(
			new Set(
				(event.riskFamilies || []).map((item) => String(item)).filter(Boolean),
			),
		),
		symbol: String(event.symbol || "").toUpperCase(),
		side:
			event.side === "long" || event.side === "short" ? event.side : undefined,
		score:
			event.score === undefined || event.score === null
				? undefined
				: Number(event.score),
		createdAt: event.createdAt || getChinaTimeISO(),
	});
}

function compactCandidateEvidence(raw: unknown): Record<string, unknown> | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const ce = raw as Record<string, unknown>;
	return {
		...(ce.protocol !== undefined ? { protocol: ce.protocol } : {}),
		...(ce.candidateId !== undefined ? { candidateId: ce.candidateId } : {}),
		...(ce.scanId !== undefined ? { scanId: ce.scanId } : {}),
		...(ce.source !== undefined ? { source: ce.source } : {}),
		...(ce.ruleVersion !== undefined ? { ruleVersion: ce.ruleVersion } : {}),
		...(ce.observedAt !== undefined ? { observedAt: ce.observedAt } : {}),
	};
}

function compactAggregationEvidence(raw: unknown): Record<string, unknown> | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const ae = raw as Record<string, unknown>;
	let stages: Record<string, unknown> | undefined;
	if (ae.stages && typeof ae.stages === "object" && !Array.isArray(ae.stages)) {
		const kept: Record<string, unknown> = {};
		for (const [stageName, stageVal] of Object.entries(ae.stages as Record<string, unknown>)) {
			if (stageVal && typeof stageVal === "object" && !Array.isArray(stageVal)) {
				const st = stageVal as Record<string, unknown>;
				if (st.status === "not_evaluated") continue;
				kept[stageName] = {
					...(st.status !== undefined ? { status: st.status } : {}),
					...(st.reason !== undefined ? { reason: st.reason } : {}),
				};
			}
		}
		if (Object.keys(kept).length > 0) stages = kept;
	}
	return {
		...(ae.protocol !== undefined ? { protocol: ae.protocol } : {}),
		...(ae.scope !== undefined ? { scope: ae.scope } : {}),
		...(ae.outcome !== undefined ? { outcome: ae.outcome } : {}),
		...(ae.reason !== undefined ? { reason: ae.reason } : {}),
		...(stages ? { stages } : {}),
	};
}

/**
 * 瘦身写入 SQLite 的高频 gate 事件 metadata_json，消除每条 ~1.4-3.5KB 的重复过滤器全文膨胀；
 * 保留所有下游报表（scanner_report_gates）、诊断与审计依赖字段，且内存对象保持完整供 recordGateShadow 消费。
 */
export function compactGateMetadataForStorage(
	event: ScannerGateEvent,
): Record<string, unknown> | undefined {
	const meta = event.metadata;
	if (!meta || typeof meta !== "object" || Array.isArray(meta)) return meta;
	const isHighFreqRoutine =
		event.gateId === "candidate_evidence" ||
		event.gateId === "aggregation_terminal" ||
		event.gateId === "direction_evidence_gate" ||
		event.gateId === "min_grade_gate" ||
		event.gateId === "structure_entry" ||
		event.gateId === "anti_chase_gate";
	if (!isHighFreqRoutine) return meta;

	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(meta)) {
		if (k === "candidateEvidence" || k === "evidence") {
			out[k] = compactCandidateEvidence(v);
			continue;
		}
		if (k === "aggregationEvidence") {
			out[k] = compactAggregationEvidence(v);
			continue;
		}
		if (k === "gateShadow" && v && typeof v === "object" && !Array.isArray(v)) {
			const gs = v as Record<string, unknown>;
			const ish = gs.indicatorShadow && typeof gs.indicatorShadow === "object" && !Array.isArray(gs.indicatorShadow)
				? gs.indicatorShadow as Record<string, unknown>
				: undefined;
			const rules = gs.rules && typeof gs.rules === "object" && !Array.isArray(gs.rules)
				? gs.rules as Record<string, unknown>
				: undefined;
			const se = rules?.structureEntry && typeof rules.structureEntry === "object" && !Array.isArray(rules.structureEntry)
				? rules.structureEntry as Record<string, unknown>
				: undefined;
			const rsiBuf = rules?.majorTrendRsiBuffer && typeof rules.majorTrendRsiBuffer === "object" && !Array.isArray(rules.majorTrendRsiBuffer)
				? rules.majorTrendRsiBuffer as Record<string, unknown>
				: undefined;
			const compactRules = se || rsiBuf ? {
				...(se ? { structureEntry: { family: se.family, side: se.side, eligible: se.eligible, conflict: se.conflict } } : {}),
				...(rsiBuf ? { majorTrendRsiBuffer: { applied: rsiBuf.applied, side: rsiBuf.side, rsi: rsiBuf.rsi, maScore: rsiBuf.maScore } } : {}),
			} : undefined;
			out.gateShadow = {
				...(gs.price !== undefined ? { price: gs.price } : {}),
				...(gs.observedAt !== undefined ? { observedAt: gs.observedAt } : {}),
				...(gs.source !== undefined ? { source: gs.source } : {}),
				...(gs.scoreReachability !== undefined ? { scoreReachability: gs.scoreReachability } : {}),
				...(gs.candidateEvidence !== undefined ? { candidateEvidence: compactCandidateEvidence(gs.candidateEvidence) } : {}),
				...(ish ? { indicatorShadow: { status: ish.status, reason: ish.reason, closedAt: ish.closedAt } } : {}),
				...(compactRules ? { rules: compactRules } : {}),
			};
			continue;
		}
		out[k] = v;
	}
	return out;
}

export async function recordScannerGateEvent(
	event: ScannerGateEvent,
): Promise<void> {
	const normalized = normalizeGateEvent(event);
	if (!normalized.symbol) return;
	rememberInMemory(normalized);
	incMetric(`scanner_gate:${normalized.stage}:${normalized.action}`, 1);
	incMetric(`scanner_gate_reason:${normalized.reasonCode}`, 1);
	try {
		recordScannerReplayGate(normalized);
	} catch {}
	try {
		scannerEventBus.emit("scanner:gate_event", normalized);
	} catch {}
	try {
		if (
			isNoPrimaryStructureNoise(normalized) &&
			process.env.SCANNER_GATE_EVENT_PERSIST_NO_PRIMARY_STRUCTURE !== "true"
		) {
			await accumulateNoPrimaryStructure(normalized.symbol);
			return;
		}
		await ensureTable();
		const storageMeta = compactGateMetadataForStorage(normalized);
		const inserted = await dbClient.execute({
			sql: `INSERT INTO scanner_gate_events
				(signal_id, stage, gate_id, action, reason_code, risk_families, original_grade, effective_grade, symbol, side, score, metadata_json, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			args: [
				normalized.signalId || null,
				normalized.stage,
				normalized.gateId,
				normalized.action,
				normalized.reasonCode,
				JSON.stringify(normalized.riskFamilies || []),
				normalized.originalGrade || null,
				normalized.effectiveGrade || null,
				normalized.symbol,
				normalized.side || null,
				Number.isFinite(Number(normalized.score))
					? Number(normalized.score)
					: null,
				storageMeta ? JSON.stringify(storageMeta) : null,
				normalized.createdAt || getChinaTimeISO(),
			] satisfies InValue[],
		});
		await recordGateShadow(normalized, Number(inserted.lastInsertRowid));
		await pruneScannerGateEvents();
	} catch (error) {
		incMetric("scanner_gate:persistence_error", 1);
		logger.warn(`保存 Scanner gate 事件失败: ${String(error)}`);
	}
}

function eventFromRow(row: DbRow): ScannerGateEvent {
	const side = String(row.side || "");
	const score = Number(row.score);
	return decorateGateEvent({
		signalId: row.signal_id ? String(row.signal_id) : undefined,
		stage: String(row.stage || "unknown"),
		gateId: String(row.gate_id || "unknown_gate"),
		action: String(row.reported_action || "block") as ScannerGateAction,
		reasonCode: String(row.reason_code || "unknown"),
		riskFamilies: parseJsonArray(row.risk_families),
		originalGrade: row.original_grade ? String(row.original_grade) : undefined,
		effectiveGrade: row.effective_grade
			? String(row.effective_grade)
			: undefined,
		symbol: String(row.symbol || ""),
		side: side === "long" || side === "short" ? side : undefined,
		score: Number.isFinite(score) ? score : undefined,
		metadata: parseJsonObject(row.metadata_json),
		createdAt: String(row.created_at || ""),
	});
}

function mapToRows(map: Map<string, number>) {
	return Array.from(map.entries()).sort((a, b) => b[1] - a[1]);
}

function memoryGateStats(limit: number): ScannerGateStats {
	return {
		generatedAt: new Date().toISOString(),
		window: { until: new Date().toISOString() },
		total: memoryStats.total,
		byStageAction: mapToRows(memoryStats.byStageAction).map(([key, count]) => {
			const [stage, action] = key.split("|");
			const stageLabel = scannerGateStageLabel(stage);
			const actionLabel = scannerGateActionLabel(action);
			return {
				stage,
				stageLabel,
				action: action as ScannerGateAction,
				actionLabel,
				label: `${stageLabel} / ${actionLabel}`,
				count,
			};
		}),
		byRiskFamily: mapToRows(memoryStats.byRiskFamily).map(
			([riskFamily, count]) => ({
				riskFamily,
				label: scannerRiskFamilyLabel(riskFamily),
				count,
			}),
		),
		reasonCodes: mapToRows(memoryStats.reasonCodes).map(
			([reasonCode, count]) => ({
				reasonCode,
				label: scannerReasonCodeLabel(reasonCode),
				count,
			}),
		),
		originalToEffectiveGrade: mapToRows(
			memoryStats.originalToEffectiveGrade,
		).map(([key, count]) => {
			const [originalGrade, effectiveGrade] = key.split("|");
			return { originalGrade, effectiveGrade, count };
		}),
		recent: recentGateEvents.slice(0, limit),
	};
}

export async function getRecentScannerGateEvents(
	input: ScannerGateStatsQuery = {},
	reader?: Pick<Client, 'execute'>,
	allRows = false,
): Promise<ScannerGateEvent[]> {
	const limit = reader && allRows ? -1 : parseLimit(input.limit);
	try {
		if (!reader) await ensureTable();
		const where = buildGateWhere(input);
		const args = [...where.args];
		args.push(limit);
		const result = await (reader || dbClient).execute({
			sql: `SELECT *, ${reportedGateAction()} AS reported_action FROM scanner_gate_events
				${where.clause}
				ORDER BY id DESC LIMIT ?`,
			args,
		});
		return (result.rows as DbRow[]).map(eventFromRow);
	} catch (error) {
		if (reader) throw error;
		logger.warn(`读取 Scanner gate 事件失败，回退到内存: ${String(error)}`);
		return recentGateEvents.slice(0, limit);
	}
}

/** One request-local snapshot for the funnel's activity list and gate aggregates.
 * Keep raw SQL grouping semantics (including null/empty groups) and never truncate
 * the aggregation population to the presentation limit. No cross-request cache.
 */
export async function readScannerGateSnapshot(input: ScannerGateStatsQuery, reader: Pick<Client, 'execute'>, compact = false) {
	// Large diagnostic payloads only need to cross the driver boundary for visible rows.
	const deferred = new Map<unknown,number>();
	// Decode a single plain object per row instead of allocating a driver accessor per column.
	const pageSize = compact ? 512 : 256;
	const projection = compact ? `json_object(
		'id',id,'created_at',created_at,'signal_id',signal_id,'symbol',symbol,'gate_id',gate_id,
		'reason_code',reason_code,'reported_action',${reportedGateAction()},'stage',stage,
		'risk_families',risk_families,'original_grade',original_grade,'effective_grade',effective_grade,
		'side',side,'score',score,'metadata_json',
		CASE WHEN stage IN ('aggregator','pipeline') AND reason_code NOT LIKE '%no_structural_timeframe%'
		  AND substr(metadata_json,1,1)='{' AND instr(metadata_json,'compatibilityAttribution')=0
		  THEN NULL ELSE metadata_json END,'has_payload',metadata_json IS NOT NULL) AS compact_row`
		: `*, ${reportedGateAction()} AS reported_action`;
	const where = buildGateWhere(input);
	const rows: DbRow[] = [];
	// LIMIT on matching rows alone can still scan the entire history on the last page.
	// The retention expression index supports mixed UTC offsets and the rowid tie-break.
	const indexed = !!input.since && !!input.until && (await reader.execute(
		"SELECT 1 FROM sqlite_master WHERE type='index' AND tbl_name='scanner_gate_events' AND name='idx_retention_scanner_gate_events'",
	)).rows.length > 0;
	let before: DbRow | undefined;
	for (;;) {
		await new Promise<void>(resolve => setImmediate(resolve));
		const args = [...where.args];
		let cursor = '';
		if (before) {
			cursor = where.clause ? ' AND ' : ' WHERE ';
			if (indexed) {
				cursor += 'julianday(created_at) <= julianday(?) AND (julianday(created_at), id) < (julianday(?), ?)';
				args.push(before.created_at as InValue, before.created_at as InValue, before.id as InValue);
			} else {
				cursor += 'id < ?';
				args.push(before.id as InValue);
			}
		}
		const order = indexed ? 'julianday(created_at) DESC, id DESC' : 'id DESC';
		const page = (await reader.execute({
			sql: `SELECT ${projection} FROM scanner_gate_events ${where.clause}${cursor} ORDER BY ${order} LIMIT ${pageSize}`,
			args,
		})).rows as DbRow[];
		const batch = compact ? page.map(row => JSON.parse(String(row.compact_row)) as DbRow) : page;
		rows.push(...batch);
		if (batch.length < pageSize) break;
		before = batch[batch.length - 1];
	}
	// Consumers and stable ties in stats depend on newest insertion first.
	if (indexed) rows.sort((a, b) => Number(b.id) - Number(a.id));
	const events: ScannerGateEvent[] = [];
	for (let i = 0; i < rows.length; i++) {
		if (i % 256 === 0) await new Promise<void>(resolve => setImmediate(resolve));
		const row = rows[i], event = eventFromRow(row);
		if (compact && row.has_payload && row.metadata_json == null) {
			event.metadata = {};
			deferred.set(event.metadata,Number(row.id));
		}
		events.push(event);
	}
	async function hydrate(visible: unknown[]) {
		const pending = new Map<number,object>();
		for (const payload of visible) {
			const id = deferred.get(payload);
			if (id !== undefined) pending.set(id,payload as object);
		}
		const ids = [...pending.keys()];
		for (let start=0; start<ids.length; start+=64) {
			const args = ids.slice(start,start+64);
			const result = await reader.execute({
				sql:`SELECT id,metadata_json FROM scanner_gate_events WHERE id IN (${args.map(()=>'?').join(',')})`, args,
			});
			for (const row of result.rows) Object.assign(pending.get(Number(row.id))!,parseJsonObject(row.metadata_json));
		}
	}
	return {events, hydrate, stats: (reasonCode: string | undefined, limit: number): ScannerGateStats => {
		const reason = String(reasonCode || '').trim();
		const selected = reason ? rows.filter(row => row.reason_code === reason) : rows;
		const group = (columns: string[], coalesce = false) => {
			const counts = new Map<string, {values: (string | null)[]; count: number}>();
			for (const row of selected) {
				const values = columns.map(column => row[column] == null ? (coalesce ? '-' : null) : String(row[column]));
				const key = JSON.stringify(values), previous = counts.get(key);
				if (previous) previous.count++; else counts.set(key, {values, count: 1});
			}
			return [...counts.values()].sort((a,b) => {
				if (a.count !== b.count) return b.count-a.count;
				for (let i=0;i<a.values.length;i++) {
					const x=a.values[i],y=b.values[i];
					const order=x===y?0:x===null?-1:y===null?1:Buffer.compare(Buffer.from(x),Buffer.from(y));
					if (order) return order;
				}
				return 0;
			});
		};
		// The old family query scans in rowid order. Preserve stable tie ordering.
		const families = new Map<string,number>();
		for (const row of [...selected].reverse()) for (const family of parseJsonArray(row.risk_families)) incMap(families,family);
		return {generatedAt:new Date().toISOString(),window:{since:input.since,until:input.until || new Date().toISOString()},total:selected.length,
			byStageAction:group(['stage','reported_action']).map(({values:[s,a],count})=>{
				const stage=s || '',action=(a || 'block') as ScannerGateAction;
				const stageLabel=scannerGateStageLabel(stage),actionLabel=scannerGateActionLabel(action);
				return {stage,action,stageLabel,actionLabel,label:`${stageLabel} / ${actionLabel}`,count};
			}),
			byRiskFamily:mapToRows(families).map(([riskFamily,count])=>({riskFamily,label:scannerRiskFamilyLabel(riskFamily),count})),
			reasonCodes:group(['reason_code']).map(({values:[reasonCode],count})=>({reasonCode:reasonCode || '',label:scannerReasonCodeLabel(reasonCode),count})),
			originalToEffectiveGrade:group(['original_grade','effective_grade'],true).map(({values:[originalGrade,effectiveGrade],count})=>({originalGrade:originalGrade || '-',effectiveGrade:effectiveGrade || '-',count})),
			recent:events.filter((_,index)=>!reason || rows[index].reason_code===reason).slice(0,parseLimit(limit))};
	}};
}

export async function getScannerGateStats(
	input: ScannerGateStatsQuery = {},
	reader?: Pick<Client, 'execute'>,
): Promise<ScannerGateStats> {
	const limit = parseLimit(input.limit);
	try {
		if (!reader) await ensureTable();
		const queryDb = reader || dbClient;
		const where = buildGateWhere(input, "e.");
		const totalResult = await queryDb.execute({
			sql: `SELECT COUNT(*) AS count FROM scanner_gate_events e ${where.clause}`,
			args: [...where.args],
		});
		const byStageActionResult = await queryDb.execute({
			sql: `SELECT e.stage AS stage, ${reportedGateAction("e.")} AS action, COUNT(*) AS count
				FROM scanner_gate_events e ${where.clause}
				GROUP BY 1, 2
				ORDER BY count DESC`,
			args: [...where.args],
		});
		const reasonResult = await queryDb.execute({
			sql: `SELECT e.reason_code AS reason_code, COUNT(*) AS count
				FROM scanner_gate_events e ${where.clause}
				GROUP BY e.reason_code
				ORDER BY count DESC`,
			args: [...where.args],
		});
		const gradeResult = await queryDb.execute({
			sql: `SELECT COALESCE(e.original_grade, '-') AS original_grade,
					COALESCE(e.effective_grade, '-') AS effective_grade,
					COUNT(*) AS count
				FROM scanner_gate_events e ${where.clause}
				GROUP BY COALESCE(e.original_grade, '-'), COALESCE(e.effective_grade, '-')
				ORDER BY count DESC`,
			args: [...where.args],
		});
		const familyResult = await queryDb.execute({
			sql: `SELECT e.risk_families AS risk_families
				FROM scanner_gate_events e ${where.clause}`,
			args: [...where.args],
		});
		const byRiskFamily = new Map<string, number>();
		for (const row of familyResult.rows as DbRow[]) {
			for (const family of parseJsonArray(row.risk_families)) {
				incMap(byRiskFamily, family);
			}
		}
		const recent = await getRecentScannerGateEvents({ ...input, limit }, reader);
		return {
			generatedAt: new Date().toISOString(),
			window: { since: input.since, until: input.until || new Date().toISOString() },
			total: Number(totalResult.rows[0]?.count || 0),
			byStageAction: (byStageActionResult.rows as DbRow[]).map((row) => {
				const stage = String(row.stage || "");
				const action = String(row.action || "block") as ScannerGateAction;
				const stageLabel = scannerGateStageLabel(stage);
				const actionLabel = scannerGateActionLabel(action);
				return {
					stage,
					stageLabel,
					action,
					actionLabel,
					label: `${stageLabel} / ${actionLabel}`,
					count: Number(row.count || 0),
				};
			}),
			byRiskFamily: mapToRows(byRiskFamily).map(([riskFamily, count]) => ({
				riskFamily,
				label: scannerRiskFamilyLabel(riskFamily),
				count,
			})),
			reasonCodes: (reasonResult.rows as DbRow[]).map((row) => ({
				reasonCode: String(row.reason_code || ""),
				label: scannerReasonCodeLabel(row.reason_code),
				count: Number(row.count || 0),
			})),
			originalToEffectiveGrade: (gradeResult.rows as DbRow[]).map((row) => ({
				originalGrade: String(row.original_grade || "-"),
				effectiveGrade: String(row.effective_grade || "-"),
				count: Number(row.count || 0),
			})),
			recent,
		};
	} catch (error) {
		if (reader) throw error;
		logger.warn(`统计 Scanner gate 事件失败，回退到内存: ${String(error)}`);
		return memoryGateStats(limit);
	}
}
