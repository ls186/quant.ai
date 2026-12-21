/**
 * quant.ai - Scanner 执行漏斗只读聚合。
 * 这里不新增交易写入点，只把已有信号、前瞻、归因、AI、影子账户和执行摘要拼成观察视图。
 */
import { FORWARD_CAPTURE_PATTERN } from "./forwardCaptureLedger";
import { createClient } from "../../database/runtimeClient";
import type { InValue, Transaction, Client } from "@libsql/core/api";
import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { readHoldingEvidence } from "../../quant/holdingQuery";
import { buildHistoricalEntries, type EntrySettlement } from "./historicalEntries";
import { readScannerDecisionAudit } from "./scannerDecisionAudit";
import { readFunnelSourceWatermarks, type FunnelSourceWatermark } from "./funnelSourceCoverage";
import { buildScannerSignalCohort } from "./signalCohort";
import { buildQuantSignalCohort } from "./quantSignalCohort";
import type { HoldingEvidence } from "../../quant/holdingDiagnostics";
import { inspectPositionFundingEvidence } from "../../quant/positionFundingEvidence";
import { createLogger } from "../../utils/loggerUtils";
import type {
	ScannerExecutionEvent,
	ScannerExecutionStage,
} from "../types/decision";
import { getRecentScannerGateEvents, getScannerGateStats, readScannerGateSnapshot } from "./gateEvents";
import {
	scannerExecutionStageLabel,
	scannerReasonCodeLabel,
	scannerRouteLabel,
} from "./labels";

const logger = createLogger({
	name: "scanner-execution-funnel",
	level: "info",
});

const sourceClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});
const readSnapshot = new AsyncLocalStorage<{tx: Transaction; until: string}>();
const dbClient: Pick<Client, 'execute'> = {
	execute: async (statement) => {
		const reader = readSnapshot.getStore();
		if (!reader) throw new Error('Scanner funnel requires a read snapshot');
		// Local SQLite resolves synchronously: awaiting it alone does not let protection timers run.
		await yieldToEventLoop();
		const started = performance.now();
		try {
			return await reader.tx.execute(statement);
		} finally {
			const durationMs = Math.round(performance.now() - started);
			if (durationMs >= 1500) {
				// Only SQL structure, never bound values or returned trading evidence.
				const sql = typeof statement === 'string' ? statement : statement.sql;
				logger.warn({durationMs, sql}, '执行漏斗只读查询耗时较长');
			}
		}
	},
};

async function readEntrySettlements(evidence: HoldingEvidence): Promise<EntrySettlement[]> {
	const tables = await dbClient.execute(`SELECT name FROM sqlite_master WHERE type='table'
		AND name IN ('quant_position_funding_checks','quant_position_funding_proofs','quant_exchange_fills')`);
	if (tables.rows.length !== 3) return [];
	const byPosition = (environment: unknown, uid: unknown) => JSON.stringify([environment, uid]);
	const ownedFills = new Map<string, HoldingEvidence['fills']>();
	// Proofs hash the original ledger rows. The summary projection may omit fields or allocate pooled fills.
	const rawFills = (await dbClient.execute(`SELECT f.* FROM quant_exchange_fills f
		JOIN quant_position_funding_checks c ON c.environment=f.environment AND c.position_uid=f.position_uid
		WHERE c.proof_id IS NOT NULL AND c.last_error IS NULL ORDER BY f.contract,f.fill_id LIMIT 100001`)).rows;
	if (rawFills.length > 100000) return [];
	for (const fill of rawFills) {
		const key = byPosition(fill.environment, fill.position_uid);
		const group = ownedFills.get(key) ?? [];
		group.push(fill);
		ownedFills.set(key, group);
	}
	const positions = new Map<string, HoldingEvidence['positions']>();
	for (const position of evidence.positions) {
		const key = String(position.position_uid);
		const group = positions.get(key) ?? [];
		group.push(position);
		positions.set(key, group);
	}
	const observedAt = Date.now();
	const rows = (await dbClient.execute(`SELECT c.*,p.payload,p.observed_at,p.environment AS proof_environment,p.position_uid AS proof_uid
		FROM quant_position_funding_checks c JOIN quant_position_funding_proofs p ON p.id=c.proof_id WHERE c.last_error IS NULL`)).rows;
	const settlements: EntrySettlement[] = [];
	for (const row of rows) {
		const environment = String(row.environment), positionUid = String(row.position_uid);
		const fills = ownedFills.get(byPosition(environment, positionUid));
		if (!fills) continue;
		const checked = inspectPositionFundingEvidence({ environment, positionUid, observedAt, checkpoint: row,
			proof: { id: row.proof_id, payload: row.payload, observed_at: row.observed_at,
				environment: row.proof_environment, position_uid: row.proof_uid }, fills, positions: positions.get(positionUid) ?? [] });
		if (!checked.verified || !checked.result) continue;
		const result = checked.result;
		const openingOrders = new Set(fills.filter(fill => fill.type === 'open' && fill.timestamp === result.from).map(fill => String(fill.order_id)));
		if (openingOrders.size !== 1) continue;
		settlements.push({ environment, positionUid, openingOrderId: [...openingOrders][0], closedAt: result.through,
			grossUsdt: result.grossPnl, feeUsdt: result.tradingFee, fundingUsdt: result.fundingFee, netUsdt: result.netPnlAfterFunding });
	}
	return settlements;
}

type DbRow = Record<string, unknown>;
type SqlArgs = InValue[];

const STAGE_ORDER: ScannerExecutionStage[] = [
	"candidate",
	"signal",
	"forward",
	"bridge",
	"position_cycle",
	"direct_open",
	"auto_ai",
	"llm",
	"paper",
	"order",
	"position",
	"outcome",
];

export interface ScannerExecutionFunnelQuery {
	since?: string;
	until?: string;
	outcomesUntil?: string;
	symbol?: string;
	route?: string;
	reasonCode?: string;
	limit?: number;
}

export interface ScannerExecutionFunnel {
	generatedAt: string;
	window: {
		since: string;
		until: string;
	};
	filters: {
		symbol?: string;
		route?: string;
		reasonCode?: string;
		limit: number;
	};
	linkMode: "signal_id_or_symbol_time_window";
	sourceTables: Record<string, number>;
	historicalEntries: ReturnType<typeof buildHistoricalEntries> | null;
	scannerSignalCohort: ReturnType<typeof buildScannerSignalCohort> | null;
	quantSignalCohort: ReturnType<typeof buildQuantSignalCohort> | null;
	conversionSemantics: 'activity_ratios_not_cohort_conversion';
	coverage: {
		complete: boolean;
		failedSources: string[];
		missingSources: string[];
		mode: 'activity';
		consistency: 'read_transaction';
		historyCompleteness: 'unverified';
		watermarkScope: 'all_retained_source_rows';
		sourceWatermarks: FunnelSourceWatermark[];
	};
	totals: {
		events: number;
		signals: number;
		forwardBlocks: number;
		bridgeBlocks: number;
		positionCycle: number;
		directOpen: number;
		autoAi: number;
		llm: number;
		paper: number;
		orders: number;
		positions: number;
		outcomes: number;
	};
	uniqueTotals: {
		signals: number;
		positionCycleCandidates: number;
		llmReviews: number;
		paperOrders: number;
		orders: number;
		positions: number;
	};
	conversions: {
		positionCycleFromSignals: number;
		llmFromSignals: number;
		paperFromSignals: number;
		ordersFromSignals: number;
	};
	stages: Array<{
		stage: ScannerExecutionStage;
		label: string;
		count: number;
		rateFromSignals: number;
		rateFromPrevious: number;
		displayRate: number | null;
		displayRateLabel: string;
		displayRateBaseStage?: ScannerExecutionStage;
		displayRateBaseLabel?: string;
		displayRateBaseCount: number | null;
	}>;
	routes: Array<{ route: string; label: string; count: number }>;
	reasonCodes: Array<{ reasonCode: string; label: string; count: number }>;
	positionCycleRejections: Array<{
		category: string;
		label: string;
		count: number;
	}>;
	gateEvents: {
		byStageAction: Array<{
			stage: string;
			stageLabel: string;
			action: string;
			actionLabel: string;
			label: string;
			count: number;
		}>;
		byRiskFamily: Array<{ riskFamily: string; label: string; count: number }>;
		originalToEffectiveGrade: Array<{
			originalGrade: string;
			effectiveGrade: string;
			count: number;
		}>;
		recent: Awaited<ReturnType<typeof getRecentScannerGateEvents>>;
	};
	recentEvents: Array<
		ScannerExecutionEvent & {
			stageLabel: string;
			routeLabel?: string;
			reasonLabel?: string;
		}
	>;
}

function clampLimit(value: unknown): number {
	const parsed = Number.parseInt(String(value || ""), 10);
	if (!Number.isFinite(parsed)) return 120;
	return Math.max(20, Math.min(500, parsed));
}

function parseSince(value?: string): Date {
	if (value) {
		const ms = Date.parse(value);
		if (Number.isFinite(ms)) return new Date(ms);
		const numeric = Number(value);
		if (Number.isFinite(numeric) && numeric > 0) return new Date(numeric);
	}
	return new Date(Date.now() - 24 * 60 * 60 * 1000);
}

function normalizeSymbol(value: unknown): string {
	return String(value || "")
		.trim()
		.toUpperCase()
		.replace(/[-_]?USDT$/, "");
}

function asNumber(value: unknown, fallback = 0): number {
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : fallback;
}

function compatibilityTimeSlot(value: unknown): string {
	const ms = Date.parse(String(value || ""));
	if (!Number.isFinite(ms)) return String(value || "").slice(0, 16);
	return String(Math.floor(ms / 60_000));
}

function scoreFingerprint(value: unknown): string {
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed.toFixed(4) : "";
}

function attributionCompatibilityKey(input: {
	symbol: unknown;
	route: unknown;
	reasonCode: unknown;
	grade: unknown;
	score: unknown;
	createdAt: unknown;
}): string {
	return [
		normalizeSymbol(input.symbol),
		String(input.route || ""),
		String(input.reasonCode || ""),
		String(input.grade || ""),
		scoreFingerprint(input.score),
		compatibilityTimeSlot(input.createdAt),
	].join("|");
}

function stableEventFingerprint(event: ScannerExecutionEvent): string {
	return [
		normalizeSymbol(event.symbol),
		event.direction || "",
		event.grade || "",
		compatibilityTimeSlot(event.createdAt),
	].join("|");
}

function detailId(event: ScannerExecutionEvent, ...keys: string[]): string {
	for (const key of keys) {
		const value = event.detail?.[key];
		if (value !== undefined && String(value).trim()) return String(value).trim();
	}
	return "";
}

function uniqueKeysForStage(
	events: ScannerExecutionEvent[],
	stage: ScannerExecutionStage,
	detailKeys: string[] = [],
): Set<string> {
	return new Set(
		events
			.filter((event) => event.stage === stage)
			.map(
				(event) =>
					detailId(event, ...detailKeys) ||
					event.signalId ||
					stableEventFingerprint(event),
			),
	);
}

function parseJsonAny(value: unknown): unknown {
	if (!value) return undefined;
	if (typeof value === "object") return value;
	try {
		return JSON.parse(String(value));
	} catch {
		return undefined;
	}
}

function parseJsonObject(value: unknown): Record<string, unknown> {
	const parsed = parseJsonAny(value);
	return parsed && typeof parsed === "object" && !Array.isArray(parsed)
		? (parsed as Record<string, unknown>)
		: {};
}

function normalizeDirection(value: unknown): "long" | "short" | undefined {
	const text = String(value || "")
		.trim()
		.toLowerCase();
	if (["long", "buy", "bullish", "多", "做多"].includes(text)) return "long";
	if (["short", "sell", "bearish", "空", "做空"].includes(text)) return "short";
	return undefined;
}

function stageFromAttributionRoute(
	route: string,
	reasonCode: string,
): ScannerExecutionStage {
	const routeKey = route.toLowerCase();
	const reasonKey = reasonCode.toLowerCase();
	if (routeKey.includes("position_cycle") || reasonKey.includes("position_cycle"))
		return "position_cycle";
	if (routeKey.includes("direct_open")) return "direct_open";
	if (routeKey.includes("auto_ai")) return "auto_ai";
	if (routeKey.includes("llm")) return "llm";
	if (routeKey.includes("paper")) return "paper";
	if (routeKey.includes("order")) return "order";
	if (routeKey.includes("position")) return "position";
	if (
		routeKey.includes("blocked") ||
		routeKey.includes("ignored") ||
		reasonKey.includes("block")
	) {
		return "bridge";
	}
	return "bridge";
}

function stageFromAgentDecision(
	source: string,
	decision: string,
): ScannerExecutionStage {
	const key = `${source} ${decision}`.toLowerCase();
	if (key.includes("scanner:aggregator")) return "candidate";
	if (key.includes("auto_ai")) return "auto_ai";
	if (key.includes("bridge") && key.includes("拦截")) return "bridge";
	if (
		key.includes("direct_open") ||
		key.includes("scannersignaldirectopen") ||
		key.includes("直接信号开仓")
	) {
		return "direct_open";
	}
	return "llm";
}

async function tableExists(name: string): Promise<boolean> {
	const result = await dbClient.execute({
		sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
		args: [name],
	});
	if (!result.rows.length) throw new Error(`funnel_source_missing:${name}`);
	return true;
}

function textWindowWhere(column: string): string {
	return `(julianday(${column}) >= julianday(? / 1000.0, 'unixepoch') AND julianday(${column}) < julianday(?))`;
}

function timeWindowArgs(since: Date): SqlArgs {
	return [since.getTime(), readSnapshot.getStore()!.until];
}

function symbolWhere(args: SqlArgs, symbol?: string): string {
	const normalized = normalizeSymbol(symbol);
	if (!normalized) return "";
	args.push(`%${normalized}%`);
	return " AND UPPER(symbol) LIKE ?";
}

function pushEvent(
	target: ScannerExecutionEvent[],
	event: ScannerExecutionEvent,
) {
	if (!event.symbol) return;
	target.push({
		...event,
		createdAt: event.createdAt || new Date().toISOString(),
	});
}

async function appendMarketSignals(
	events: ScannerExecutionEvent[],
	since: Date,
	sourceLimit: number,
	symbol?: string,
): Promise<number> {
	if (!(await tableExists("market_signals"))) return 0;
	const args = timeWindowArgs(since);
	const sql = `SELECT * FROM market_signals
		WHERE ${textWindowWhere("COALESCE(NULLIF(created_at, ''), datetime(timestamp / 1000.0, 'unixepoch'))")}${symbolWhere(args, symbol)}
		ORDER BY timestamp DESC LIMIT ?`;
	args.push(sourceLimit);
	const result = await dbClient.execute({ sql, args });
	for (const row of result.rows as DbRow[]) {
		const metadata = parseJsonObject(row.metadata);
		const forwardMetadata = parseJsonObject(metadata._forwardEvaluation);
		const processed =
			Number(row.processed || 0) !== 0 || row.processed === true;
		pushEvent(events, {
			signalId: String(row.id || ""),
			symbol: String(row.symbol || ""),
			stage: "signal",
			route: processed ? "processed" : "pending",
			reasonCode: processed ? "signal_processed" : "signal_created",
			grade: String(row.grade || ""),
			score: asNumber(row.score),
			direction: normalizeDirection(
				metadata.direction || forwardMetadata.direction,
			),
			createdAt: String(
				row.created_at ||
					new Date(asNumber(row.timestamp, Date.now())).toISOString(),
			),
			detail: {
				processed,
				filters: parseJsonAny(row.filters) || [],
				triggerPrice: metadata.trigger_price,
				forwardDecision: forwardMetadata.decision,
			},
		});
	}
	return result.rows.length;
}

function stageFromGateStage(stage: string): ScannerExecutionStage {
	const key = String(stage || "").toLowerCase();
	if (key.includes("scalp_quant")) return "signal";
	if (key.includes("position_cycle")) return "position_cycle";
	if (key.includes("forward")) return "forward";
	if (key.includes("bridge")) return "bridge";
	if (key.includes("direct_open")) return "direct_open";
	if (key.includes("auto_ai")) return "auto_ai";
	if (key.includes("llm")) return "llm";
	if (key.includes("paper")) return "paper";
	if (key.includes("open_position") || key.includes("pre_trade"))
		return "order";
	if (key.includes("market_scanner") || key.includes("emission"))
		return "signal";
	return "candidate";
}

async function appendGateEvents(
	events: ScannerExecutionEvent[],
	since: Date,
	sourceLimit: number,
	symbol?: string,
	compatibilityAttributionKeys?: Set<string>,
	preloaded?: Awaited<ReturnType<typeof readScannerGateSnapshot>>,
): Promise<number> {
	await tableExists('scanner_gate_events');
	const gateEvents = preloaded?.events ?? await getRecentScannerGateEvents({
		since: since.toISOString(),
		until: readSnapshot.getStore()!.until,
		symbol,
		limit: sourceLimit,
	}, dbClient, true);
	for (const [index, event] of gateEvents.entries()) {
		if (index % 256 === 0) await yieldToEventLoop();
		if (event.metadata?.compatibilityAttribution === true) {
			compatibilityAttributionKeys?.add(
				attributionCompatibilityKey({
					symbol: event.symbol,
					route: event.gateId,
					reasonCode: event.reasonCode,
					// The compatibility row stores the grade entering the gate.
					grade: event.originalGrade || event.effectiveGrade || "",
					score: event.score,
					createdAt: event.createdAt,
				}),
			);
		}
		pushEvent(events, {
			signalId: event.signalId,
			symbol: event.symbol,
			stage: stageFromGateStage(event.stage),
			route: String(event.stage || "")
				.toLowerCase()
				.includes("scalp_quant")
				? "scalp_quant"
				: String(event.stage || "").toLowerCase().includes("position_cycle")
					? "position_cycle"
				: event.action,
			reasonCode: event.reasonCode,
			grade: event.effectiveGrade || event.originalGrade || "",
			score: asNumber(event.score),
			direction: event.side,
			createdAt: event.createdAt || new Date().toISOString(),
			detail: {
				gateStage: event.stage,
				gateId: event.gateId,
				action: event.action,
				riskFamilies: event.riskFamilies || [],
				originalGrade: event.originalGrade,
				effectiveGrade: event.effectiveGrade,
				metadata: event.metadata,
			},
		});
	}
	return gateEvents.length;
}

async function appendForwardEvaluations(
	events: ScannerExecutionEvent[],
	since: Date,
	sourceLimit: number,
	symbol?: string,
): Promise<number> {
	if (!(await tableExists("scanner_forward_evaluations"))) return 0;
	const args = timeWindowArgs(since);
	args.unshift(FORWARD_CAPTURE_PATTERN);
	const sql = `SELECT * FROM scanner_forward_evaluations
		WHERE forward_dedupe_key GLOB ? AND ${textWindowWhere("COALESCE(NULLIF(created_at, ''), datetime(timestamp / 1000.0, 'unixepoch'))")}${symbolWhere(args, symbol)}
		ORDER BY timestamp DESC LIMIT ?`;
	args.push(sourceLimit);
	const result = await dbClient.execute({ sql, args });
	for (const row of result.rows as DbRow[]) {
		const evaluation = parseJsonObject(row.evaluation);
		const candidate = parseJsonObject(row.candidate);
		const decision = String(row.decision || evaluation.decision || "unknown");
		const createdAt = String(
			row.created_at ||
				new Date(asNumber(row.timestamp, Date.now())).toISOString(),
		);
		pushEvent(events, {
			symbol: String(row.symbol || candidate.symbol || ""),
			stage: "candidate",
			route: "forward_evaluated",
			reasonCode: "candidate_forward_evaluated",
			grade: String(row.grade || ""),
			score: asNumber(row.score),
			direction: normalizeDirection(evaluation.direction),
			createdAt,
			detail: {
				regime: row.regime || evaluation.regime,
				forwardOriginalDecision:
					evaluation.originalDecision || evaluation.decision,
				executionPolicy: evaluation.executionPolicy,
				riskFamilies: Array.isArray(evaluation.riskFamilies)
					? evaluation.riskFamilies
					: [],
				filterCount: Array.isArray(candidate.filterResults)
					? candidate.filterResults.length
					: undefined,
			},
		});
		pushEvent(events, {
			symbol: String(row.symbol || candidate.symbol || ""),
			stage: "forward",
			route: decision,
			reasonCode: `forward_${decision}`,
			grade: String(row.grade || ""),
			score: asNumber(row.score),
			direction: normalizeDirection(evaluation.direction),
			createdAt,
			detail: {
				regime: row.regime || evaluation.regime,
				forwardOriginalDecision:
					evaluation.originalDecision || evaluation.decision,
				executionPolicy: evaluation.executionPolicy,
				riskFamilies: Array.isArray(evaluation.riskFamilies)
					? evaluation.riskFamilies
					: [],
				winProbability: asNumber(row.win_probability),
				riskReward: asNumber(row.risk_reward),
				uncertainty: asNumber(row.uncertainty),
				reasons: Array.isArray(evaluation.reasons)
					? evaluation.reasons.slice(0, 5)
					: [],
			},
		});
		const outcomeStatus = String(row.outcome_status || "");
		if (outcomeStatus && outcomeStatus !== "pending") {
			const outcomeSuccess = Number(row.outcome_success || 0) !== 0;
			pushEvent(events, {
				symbol: String(row.symbol || candidate.symbol || ""),
				stage: "outcome",
				route: decision,
				reasonCode: outcomeSuccess
					? "forward_outcome_success"
					: "forward_outcome_miss",
				grade: String(row.grade || ""),
				score: asNumber(row.score),
				direction: normalizeDirection(evaluation.direction),
				createdAt: row.outcome_checked_at
					? new Date(asNumber(row.outcome_checked_at, Date.now())).toISOString()
					: String(
							row.created_at ||
								new Date(asNumber(row.timestamp, Date.now())).toISOString(),
						),
				detail: {
					status: outcomeStatus,
					returnPct: asNumber(row.outcome_return_pct),
					mfePct: asNumber(row.outcome_mfe_pct),
					maePct: asNumber(row.outcome_mae_pct),
				},
			});
		}
	}
	return result.rows.length;
}

function positionCycleReasonCodeFromRow(
	status: string,
	feedback: Record<string, unknown>,
): string {
	if (status === "promoted_to_llm") return "position_cycle_promoted_to_llm";
	if (status === "opened") return "position_cycle_opened";
	if (status === "rejected")
		return String(feedback.reasonCode || "position_cycle_rejected");
	if (status === "expired") return "position_cycle_expired";
	if (status === "closed_feedback") return "position_cycle_closed_feedback";
	return "position_cycle_candidate_created";
}

async function appendPositionCycleCandidates(
	events: ScannerExecutionEvent[],
	since: Date,
	sourceLimit: number,
	symbol?: string,
): Promise<number> {
	if (!(await tableExists("position_cycle_candidates"))) return 0;
	const args: SqlArgs = [
		...timeWindowArgs(since),
		...timeWindowArgs(since),
	];
	const sql = `SELECT * FROM position_cycle_candidates
		WHERE (${textWindowWhere("created_at")} OR ${textWindowWhere("updated_at")})${symbolWhere(args, symbol)}
		ORDER BY updated_at DESC, created_at DESC LIMIT ?`;
	args.push(sourceLimit);
	const result = await dbClient.execute({ sql, args });
	for (const row of result.rows as DbRow[]) {
		const status = String(row.status || "created");
		const evidence = parseJsonObject(row.evidence_json);
		const feedback = parseJsonObject(row.feedback_json);
		pushEvent(events, {
			signalId: String(row.source_signal_id || ""),
			symbol: String(row.symbol || ""),
			stage: "position_cycle",
			route: "position_cycle",
			reasonCode: positionCycleReasonCodeFromRow(status, feedback),
			grade: String(row.grade || ""),
			score: asNumber(row.score),
			direction: normalizeDirection(row.side),
			createdAt: String(
				row.updated_at || row.created_at || new Date().toISOString(),
			),
			detail: {
				candidateId: row.id,
				status,
				targetProfile: row.target_profile,
				timeframes: parseJsonAny(row.timeframes) || [],
				sourceSignalId: row.source_signal_id,
				linkedPositionUid: row.linked_position_uid,
				evidence,
				forwardEvaluation: parseJsonObject(row.forward_evaluation_json),
				feedback,
				expiresAt: row.expires_at,
				realizedPnl: row.realized_pnl,
			},
		});
	}
	return result.rows.length;
}

async function appendAttributions(
	events: ScannerExecutionEvent[],
	since: Date,
	sourceLimit: number,
	symbol?: string,
	compatibilityAttributionKeys?: Set<string>,
): Promise<number> {
	if (!(await tableExists("scanner_signal_attributions"))) return 0;
	const args = timeWindowArgs(since);
	const sql = `SELECT * FROM scanner_signal_attributions
		WHERE ${textWindowWhere("created_at")}${symbolWhere(args, symbol)}
		ORDER BY id DESC LIMIT ?`;
	args.push(sourceLimit);
	const result = await dbClient.execute({ sql, args });
	let appended = 0;
	for (const row of result.rows as DbRow[]) {
		const route = String(row.route || "");
		const reasonCode = String(row.reason_code || "");
		const createdAt = String(
			row.created_at || row.timestamp || new Date().toISOString(),
		);
		const compatibilityKey = attributionCompatibilityKey({
			symbol: row.symbol,
			route,
			reasonCode,
			grade: row.grade,
			score: row.score,
			createdAt,
		});
		if (compatibilityAttributionKeys?.has(compatibilityKey)) continue;
		pushEvent(events, {
			symbol: String(row.symbol || ""),
			stage: stageFromAttributionRoute(route, reasonCode),
			route,
			reasonCode,
			grade: String(row.grade || ""),
			score: asNumber(row.score),
			createdAt,
			detail: { reason: String(row.reason || "") },
		});
		appended += 1;
	}
	return appended;
}

async function appendScannerDecisions(
	events: ScannerExecutionEvent[],
	since: Date,
	sourceLimit: number,
	symbol?: string,
): Promise<number> {
	if (!(await tableExists("scanner_decisions"))) return 0;
	const args = timeWindowArgs(since);
	const sql = `SELECT * FROM scanner_decisions
		WHERE ${textWindowWhere("created_at")}${symbolWhere(args, symbol)}
		ORDER BY created_at DESC LIMIT ?`;
	args.push(sourceLimit);
	const result = await dbClient.execute({ sql, args });
	for (const row of result.rows as DbRow[]) {
		const action = String(row.action || "");
		pushEvent(events, {
			signalId: String(row.signal_id || ""),
			symbol: String(row.symbol || ""),
			stage: "auto_ai",
			route: action,
			reasonCode: `scanner_decision_${action || "unknown"}`,
			score: asNumber(row.confidence),
			direction: normalizeDirection(action.replace("enter_", "")),
			createdAt: String(row.created_at || new Date().toISOString()),
			detail: {
				decisionId: row.id,
				confidence: asNumber(row.confidence),
				reasoning: String(row.reasoning || ""),
				requestedData: parseJsonAny(row.requested_data) || [],
			},
		});
	}
	return result.rows.length;
}

async function appendScannerExecutions(
	events: ScannerExecutionEvent[],
	since: Date,
	sourceLimit: number,
	symbol?: string,
): Promise<number> {
	if (!(await tableExists("scanner_executions"))) return 0;
	const args = timeWindowArgs(since);
	const sql = `SELECT * FROM scanner_executions
		WHERE ${textWindowWhere("created_at")}${symbolWhere(args, symbol)}
		ORDER BY created_at DESC LIMIT ?`;
	args.push(sourceLimit);
	const result = await dbClient.execute({ sql, args });
	for (const row of result.rows as DbRow[]) {
		pushEvent(events, {
			symbol: String(row.symbol || ""),
			stage: "order",
			route: String(row.order_id || "") ? "order" : "execution",
			reasonCode: "scanner_execution_open",
			direction: normalizeDirection(row.side),
			createdAt: String(row.created_at || new Date().toISOString()),
			detail: {
				orderId: row.order_id || row.id,
				leverage: asNumber(row.leverage),
				amountUsdt: asNumber(row.amount_usdt),
				entryPrice: asNumber(row.entry_price),
				alertsCreated: asNumber(row.alerts_created),
			},
		});
	}
	return result.rows.length;
}

async function appendAgentDecisions(
	events: ScannerExecutionEvent[],
	since: Date,
	sourceLimit: number,
	symbol?: string,
): Promise<number> {
	if (!(await tableExists("agent_decisions"))) return 0;
	const args = timeWindowArgs(since);
	let sql = `SELECT * FROM agent_decisions
		WHERE ${textWindowWhere("timestamp")}
		AND (market_analysis LIKE '%scanner%' OR decision LIKE '%Scanner%' OR decision LIKE '%扫描%' OR actions_taken LIKE '%scanner%')`;
	const normalized = normalizeSymbol(symbol);
	if (normalized) {
		sql +=
			" AND (UPPER(market_analysis) LIKE ? OR UPPER(decision) LIKE ? OR UPPER(actions_taken) LIKE ?)";
		args.push(`%${normalized}%`, `%${normalized}%`, `%${normalized}%`);
	}
	sql += " ORDER BY id DESC LIMIT ?";
	args.push(sourceLimit);
	const result = await dbClient.execute({ sql, args });
	for (const row of result.rows as DbRow[]) {
		const marketAnalysis = parseJsonObject(row.market_analysis);
		const metadata = parseJsonObject(marketAnalysis.__meta);
		const scannerDecision = readScannerDecisionAudit(metadata.scannerDecision);
		const source = String(marketAnalysis.source || "");
		const signal = parseJsonObject(marketAnalysis.signal);
		const signalMetadata = parseJsonObject(signal.metadata);
		const symbolText = scannerDecision?.symbol || String(signal.symbol || "");
		if (normalized && !normalizeSymbol(symbolText).includes(normalized))
			continue;
		const decision = String(row.decision || "");
		const actionsTaken = String(row.actions_taken || "");
		const stage = scannerDecision ? "llm" : stageFromAgentDecision(source, `${decision} ${actionsTaken}`);
		pushEvent(events, {
			signalId: scannerDecision?.signalId || String(signal.id || ""),
			symbol: symbolText || "UNKNOWN",
			stage,
			route: scannerDecision ? "llm" : source || (stage === "llm" ? "llm" : stage),
			reasonCode: scannerDecision?.outcome || String(marketAnalysis.reasonCode || `${stage}_decision`),
			grade: scannerDecision?.grade || String(signal.grade || ""),
			score: scannerDecision?.score ?? asNumber(signal.score),
			direction: normalizeDirection(
				signal.direction || signalMetadata.direction,
			),
			createdAt: String(row.timestamp || new Date().toISOString()),
			detail: {
				decisionId: row.id,
				decision,
				actionsTaken,
				...(scannerDecision?.deferredAlertId && { deferredAlertId: scannerDecision.deferredAlertId }),
			},
		});
	}
	return result.rows.length;
}

async function appendPaperTrades(
	events: ScannerExecutionEvent[],
	since: Date,
	sourceLimit: number,
	symbol?: string,
): Promise<number> {
	if (!(await tableExists("paper_trades"))) return 0;
	const args = timeWindowArgs(since);
	const sql = `SELECT * FROM paper_trades
		WHERE ${textWindowWhere("timestamp")}
		AND (source LIKE '%scanner%' OR route LIKE '%scanner%' OR metadata_json LIKE '%scanner%')${symbolWhere(args, symbol)}
		ORDER BY timestamp DESC, id DESC LIMIT ?`;
	args.push(sourceLimit);
	const result = await dbClient.execute({ sql, args });
	for (const row of result.rows as DbRow[]) {
		const metadata = parseJsonObject(row.metadata_json);
		pushEvent(events, {
			symbol: String(row.symbol || ""),
			stage: "paper",
			route: String(row.route || row.source || "paper"),
			reasonCode: `paper_${String(row.type || "trade")}`,
			grade: String(row.grade || metadata.grade || ""),
			direction: normalizeDirection(row.side),
			createdAt: String(row.timestamp || new Date().toISOString()),
			detail: {
				tradeId: row.id,
				type: row.type,
				price: asNumber(row.price),
				amountUsdt: asNumber(row.amount_usdt),
				pnl: asNumber(row.pnl),
				source: row.source,
				reason: metadata.reason,
			},
		});
	}
	return result.rows.length;
}

async function appendPositions(
	events: ScannerExecutionEvent[],
	since: Date,
	sourceLimit: number,
	symbol?: string,
): Promise<number> {
	if (!(await tableExists("positions"))) return 0;
	const args = timeWindowArgs(since);
	const sql = `SELECT * FROM positions
		WHERE ${textWindowWhere("opened_at")}${symbolWhere(args, symbol)}
		ORDER BY opened_at DESC LIMIT ?`;
	args.push(sourceLimit);
	const result = await dbClient.execute({ sql, args });
	for (const row of result.rows as DbRow[]) {
		pushEvent(events, {
			symbol: String(row.symbol || ""),
			stage: "position",
			route: "position",
			reasonCode: "position_opened",
			direction: normalizeDirection(row.side),
			createdAt: String(row.opened_at || new Date().toISOString()),
			detail: {
				positionId: row.id,
				entryOrderId: row.entry_order_id,
				quantity: asNumber(row.quantity),
				entryPrice: asNumber(row.entry_price),
				leverage: asNumber(row.leverage),
				stopLoss: asNumber(row.stop_loss),
			},
		});
	}
	return result.rows.length;
}

function matchesFilters(
	event: ScannerExecutionEvent,
	input: ScannerExecutionFunnelQuery,
): boolean {
	const symbol = normalizeSymbol(input.symbol);
	if (symbol && !normalizeSymbol(event.symbol).includes(symbol)) return false;
	const route = String(input.route || "").trim();
	if (route && String(event.route || "") !== route && event.stage !== route)
		return false;
	const reasonCode = String(input.reasonCode || "").trim();
	if (reasonCode && String(event.reasonCode || "") !== reasonCode) return false;
	return true;
}

function countBy<T extends string>(
	items: ScannerExecutionEvent[],
	getter: (item: ScannerExecutionEvent) => T | undefined,
): Record<T, number> {
	const counts = {} as Record<T, number>;
	for (const item of items) {
		const key = getter(item);
		if (!key) continue;
		counts[key] = (counts[key] || 0) + 1;
	}
	return counts;
}

function rate(numerator: number, denominator: number): number {
	if (!denominator) return 0;
	return Number((numerator / denominator).toFixed(4));
}

function buildDisplayRateMeta(
	stage: ScannerExecutionStage,
	count: number,
	signalCount: number,
) {
	if (stage === "candidate") {
		return {
			displayRate: null,
			displayRateLabel: "独立计数",
			displayRateBaseCount: null,
		};
	}
	if (stage === "signal") {
		return {
			displayRate: signalCount > 0 ? 1 : null,
			displayRateLabel: signalCount > 0 ? "基准" : "无信号",
			displayRateBaseStage: "signal" as ScannerExecutionStage,
			displayRateBaseLabel: scannerExecutionStageLabel("signal"),
			displayRateBaseCount: signalCount,
		};
	}
	if (signalCount <= 0) {
		return {
			displayRate: null,
			displayRateLabel: "无信号",
			displayRateBaseStage: "signal" as ScannerExecutionStage,
			displayRateBaseLabel: scannerExecutionStageLabel("signal"),
			displayRateBaseCount: signalCount,
		};
	}
	if (count > signalCount) {
		return {
			displayRate: null,
			displayRateLabel: "事件数",
			displayRateBaseStage: "signal" as ScannerExecutionStage,
			displayRateBaseLabel: scannerExecutionStageLabel("signal"),
			displayRateBaseCount: signalCount,
		};
	}
	return {
		displayRate: rate(count, signalCount),
		displayRateLabel: "占信号",
		displayRateBaseStage: "signal" as ScannerExecutionStage,
		displayRateBaseLabel: scannerExecutionStageLabel("signal"),
		displayRateBaseCount: signalCount,
	};
}

function buildStages(events: ScannerExecutionEvent[]) {
	const byStage = countBy(events, (event) => event.stage);
	const signalCount = byStage.signal || 0;
	const signalBase = Math.max(1, signalCount);
	let previous = signalBase;
	return STAGE_ORDER.map((stage) => {
		const count = byStage[stage] || 0;
		const row = {
			stage,
			label: stage === 'position' ? '现存仓位记录' : scannerExecutionStageLabel(stage),
			count,
			rateFromSignals: rate(count, signalBase),
			rateFromPrevious: rate(count, previous),
			...buildDisplayRateMeta(stage, count, signalCount),
		};
		if (count > 0) previous = count;
		return row;
	});
}

function toRouteStats(record: Record<string, number>) {
	return Object.entries(record)
		.sort((a, b) => b[1] - a[1])
		.slice(0, 20)
		.map(([route, count]) => ({
			route,
			label: scannerRouteLabel(route),
			count,
		}));
}

function toReasonStats(record: Record<string, number>) {
	return Object.entries(record)
		.sort((a, b) => b[1] - a[1])
		.slice(0, 20)
		.map(([reasonCode, count]) => ({
			reasonCode,
			label: scannerReasonCodeLabel(reasonCode),
			count,
		}));
}

function positionCycleRejectionCategory(event: ScannerExecutionEvent): string | null {
	const reasonCode = String(event.reasonCode || "").toLowerCase();
	if (!reasonCode || reasonCode === "position_cycle_candidate_created") return null;
	if (reasonCode.includes("no_structural_timeframe")) {
		const metadata = parseJsonObject(event.detail?.metadata);
		const diagnostics = parseJsonObject(metadata.diagnostics);
		const received = Array.isArray(diagnostics.receivedTimeframes)
			? diagnostics.receivedTimeframes
			: [];
		return received.length > 0
			? "unsupported_timeframe"
			: "no_structural_timeframe";
	}
	if (reasonCode.includes("direction_conflict")) return "direction_conflict";
	if (
		reasonCode.includes("min_grade") ||
		reasonCode.includes("risk_reward") ||
		reasonCode.includes("rr") ||
		reasonCode.includes("not_high_value")
	) {
		return "threshold_or_rr";
	}
	if (
		reasonCode.includes("cooldown") ||
		reasonCode.includes("rate_limit") ||
		reasonCode.includes("duplicate") ||
		reasonCode.includes("per_candle")
	) {
		return "cooldown_or_dedup";
	}
	if (["rejected", "expired", "blocked"].some((key) => reasonCode.includes(key))) {
		return reasonCode;
	}
	return null;
}

function buildPositionCycleRejections(events: ScannerExecutionEvent[]) {
	const labels: Record<string, string> = {
		no_structural_timeframe: "无结构周期",
		unsupported_timeframe: "不支持的周期",
		direction_conflict: "方向冲突",
		threshold_or_rr: "门槛或风险收益比未通过",
		cooldown_or_dedup: "冷却或去重",
	};
	const unique = new Set<string>();
	const counts: Record<string, number> = {};
	for (const event of events) {
		if (event.stage !== "position_cycle") continue;
		const category = positionCycleRejectionCategory(event);
		if (!category) continue;
		const entityKey =
			event.signalId || detailId(event, "sourceSignalId", "candidateId") || stableEventFingerprint(event);
		const key = `${entityKey}|${category}`;
		if (unique.has(key)) continue;
		unique.add(key);
		counts[category] = (counts[category] || 0) + 1;
	}
	return Object.entries(counts)
		.sort((left, right) => right[1] - left[1])
		.map(([category, count]) => ({
			category,
			label: labels[category] || scannerReasonCodeLabel(category),
			count,
		}));
}

export async function getScannerExecutionFunnel(
	input: ScannerExecutionFunnelQuery = {},
): Promise<ScannerExecutionFunnel> {
	if (input.since && !Number.isFinite(Date.parse(input.since))) throw new Error('Invalid funnel window start');
	const until = input.until ? new Date(input.until) : new Date();
	if (!Number.isFinite(until.getTime())) throw new Error('Invalid funnel window end');
	const outcomesUntil = input.outcomesUntil ? new Date(input.outcomesUntil) : until;
	if (!Number.isFinite(outcomesUntil.getTime()) || outcomesUntil < until) throw new Error('Outcome window must end at or after signal window');
	if (outcomesUntil.getTime() > Date.now()) throw new Error('Outcome window cannot extend into the future');
	const since = parseSince(input.since);
	if (since >= until) throw new Error('Funnel window must have since < until');
	const tx = await sourceClient.transaction('read');
	try {
		return await readSnapshot.run({tx, until: until.toISOString()}, () => aggregateScannerExecutionFunnel({...input, since: since.toISOString(), until: until.toISOString(), outcomesUntil: outcomesUntil.toISOString()}));
	} finally { tx.close(); }
}

async function aggregateScannerExecutionFunnel(
	input: ScannerExecutionFunnelQuery,
): Promise<ScannerExecutionFunnel> {
	const since = parseSince(input.since);
	const until = new Date(input.until!);
	const limit = clampLimit(input.limit);
	// Page size controls presentation only, never the aggregation population.
	const sourceLimit = -1;
	const events: ScannerExecutionEvent[] = [];
	const sourceTables: Record<string, number> = {};
	const failedSources: string[] = [];
	const missingSources: string[] = [];
	const compatibilityAttributionKeys = new Set<string>();
	const sourceWatermarks = await readFunnelSourceWatermarks(dbClient, since.getTime());
	for (const watermark of sourceWatermarks) {
		if (watermark.status === 'failed') failedSources.push(`watermark:${watermark.source}`);
	}

	const collectSource = async (name: string, loader: () => Promise<number>) => {
		const before = events.length;
		const started = performance.now();
		try {
			sourceTables[name] = await loader();
		} catch (error) {
			events.length = before;
			if (String(error).includes('funnel_source_missing:')) missingSources.push(name);
			else {
				failedSources.push(name);
				logger.warn(`聚合Scanner执行漏斗来源失败 ${name}: ${String(error)}`);
			}
		} finally {
			const durationMs = Math.round(performance.now() - started);
			if (durationMs >= 1500) logger.warn({source: name, durationMs}, '执行漏斗来源聚合耗时较长');
		}
	};

	await collectSource("market_signals", () =>
		appendMarketSignals(events, since, sourceLimit, input.symbol),
	);
	await collectSource("scanner_forward_evaluations", () =>
		appendForwardEvaluations(events, since, sourceLimit, input.symbol),
	);
	await collectSource("position_cycle_candidates", () =>
		appendPositionCycleCandidates(events, since, sourceLimit, input.symbol),
	);
	let gateSnapshot: Awaited<ReturnType<typeof readScannerGateSnapshot>> | undefined;
	await collectSource("scanner_gate_events", async () => {
		await tableExists('scanner_gate_events');
		gateSnapshot = await readScannerGateSnapshot({since:since.toISOString(),until:until.toISOString(),symbol:input.symbol}, dbClient, true);
		return appendGateEvents(
			events,
			since,
			sourceLimit,
			input.symbol,
			compatibilityAttributionKeys,
			gateSnapshot,
		);
	});
	await collectSource("scanner_signal_attributions", () =>
		appendAttributions(
			events,
			since,
			sourceLimit,
			input.symbol,
			compatibilityAttributionKeys,
		),
	);
	await collectSource("scanner_decisions", () =>
		appendScannerDecisions(events, since, sourceLimit, input.symbol),
	);
	await collectSource("scanner_executions", () =>
		appendScannerExecutions(events, since, sourceLimit, input.symbol),
	);
	await collectSource("agent_decisions", () =>
		appendAgentDecisions(events, since, sourceLimit, input.symbol),
	);
	await collectSource("paper_trades", () =>
		appendPaperTrades(events, since, sourceLimit, input.symbol),
	);
	await collectSource("positions", () =>
		appendPositions(events, since, sourceLimit, input.symbol),
	);
	let historicalEntries: ReturnType<typeof buildHistoricalEntries> | null = null;
	let cohortEvidence: {evidence: HoldingEvidence; candidates: DbRow[]; settlements: EntrySettlement[]} | undefined;
	// Request-local, snapshot-bound reuse. Never cache a paginated presentation or share across requests.
	const entryReports = new Map<number, ReturnType<typeof buildHistoricalEntries>>();
	const entryReportAt = (to: number) => {
		if (!cohortEvidence) throw new Error('Entry evidence unavailable');
		let report = entryReports.get(to);
		if (!report) {
			report = buildHistoricalEntries(cohortEvidence.evidence, cohortEvidence.candidates,
				{from: since.getTime(), to}, input.symbol, cohortEvidence.settlements);
			entryReports.set(to, report);
		}
		return report;
	};
	await collectSource('historical_entries', async () => {
		const evidence = await readHoldingEvidence(dbClient, 100000, true);
		const candidates = missingSources.includes('position_cycle_candidates') ? [] :
			(await dbClient.execute('SELECT * FROM position_cycle_candidates')).rows;
		if (missingSources.includes('position_cycle_candidates')) evidence.missingTables.push('position_cycle_candidates');
		cohortEvidence = {evidence, candidates, settlements: await readEntrySettlements(evidence)};
		const fullReport = entryReportAt(until.getTime());
		historicalEntries = {...fullReport, items: fullReport.items.slice(0, limit)};
		for (const name of evidence.missingTables) if (!missingSources.includes(name)) missingSources.push(name);
		const count = historicalEntries.openedLifecycleCount;
		return count;
	});
	let scannerSignalCohort: ReturnType<typeof buildScannerSignalCohort> | null = null;
	await collectSource('scanner_signal_cohort', async () => {
		if (!cohortEvidence) throw new Error('Entry evidence unavailable for cohort');
		await tableExists('market_signals');
		const args: SqlArgs = [since.getTime(), until.getTime()];
		const signals = (await dbClient.execute({sql: `SELECT id,symbol,created_at,timestamp FROM market_signals
			WHERE timestamp >= ? AND timestamp < ?${symbolWhere(args, input.symbol)}`, args})).rows;
		const outcomesUntil = Date.parse(input.outcomesUntil!);
		const entries = entryReportAt(outcomesUntil);
		scannerSignalCohort = buildScannerSignalCohort(signals, cohortEvidence.candidates, entries.items,
			{from: since.getTime(), to: until.getTime(), outcomesUntil}, limit);
		return scannerSignalCohort.signalCount;
	});

	let quantSignalCohort: ReturnType<typeof buildQuantSignalCohort> | null = null;
	await collectSource('quant_signal_cohort', async () => {
		if (!cohortEvidence) throw new Error('Entry evidence unavailable for quant cohort');
		await tableExists('quant_events');
		const args = timeWindowArgs(since);
		const signals = (await dbClient.execute({sql: `SELECT * FROM quant_events WHERE id LIKE 'signal:%'
			AND ${textWindowWhere('created_at')}${symbolWhere(args,input.symbol)}`,args})).rows;
		const outcomesUntil=Date.parse(input.outcomesUntil!);
		const entries=entryReportAt(outcomesUntil);
		quantSignalCohort=buildQuantSignalCohort(signals,cohortEvidence.evidence.orders,entries.items,
			{from:since.getTime(),to:until.getTime(),outcomesUntil},limit);
		return quantSignalCohort.signalCount;
	});

	const filtered = events
		.filter((event) => Date.parse(event.createdAt) >= since.getTime() && Date.parse(event.createdAt) < until.getTime())
		.filter((event) => matchesFilters(event, input))
		.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
	const byStage = countBy(filtered, (event) => event.stage);
	const byRoute = countBy(filtered, (event) => event.route);
	const byReason = countBy(filtered, (event) => event.reasonCode);
	const positionCycleCandidateKeys = new Set(
		filtered
			.filter(
				(event) =>
					event.stage === "position_cycle" && Boolean(detailId(event, "candidateId")),
			)
			.map((event) => detailId(event, "candidateId")),
	);
	const uniqueTotals = {
		signals: uniqueKeysForStage(filtered, "signal").size,
		positionCycleCandidates: positionCycleCandidateKeys.size,
		llmReviews: uniqueKeysForStage(filtered, "llm", [
			"decisionId",
			"candidateId",
		]).size,
		paperOrders: uniqueKeysForStage(filtered, "paper", [
			"tradeId",
			"orderId",
		]).size,
		orders: uniqueKeysForStage(filtered, "order", ["orderId"]).size,
		positions: uniqueKeysForStage(filtered, "position", ["positionId"]).size,
	};
	const divide = (value: number, base: number) =>
		base > 0 ? value / base : 0;
	const conversions = {
		positionCycleFromSignals: divide(
			uniqueTotals.positionCycleCandidates,
			uniqueTotals.signals,
		),
		llmFromSignals: divide(uniqueTotals.llmReviews, uniqueTotals.signals),
		paperFromSignals: divide(uniqueTotals.paperOrders, uniqueTotals.signals),
		ordersFromSignals: divide(uniqueTotals.orders, uniqueTotals.signals),
	};
	let gateStats: ScannerExecutionFunnel['gateEvents'] = {byStageAction: [], byRiskFamily: [], originalToEffectiveGrade: [], recent: []};
	try { gateStats = gateSnapshot ? gateSnapshot.stats(input.reasonCode, limit) : await getScannerGateStats({
		since: since.toISOString(),
		until: until.toISOString(),
		symbol: input.symbol,
		reasonCode: input.reasonCode,
		limit,
	}, dbClient); } catch (error) {
		if (!failedSources.includes('scanner_gate_events') && !missingSources.includes('scanner_gate_events')) failedSources.push('scanner_gate_events');
		logger.warn(`统计Scanner gate失败: ${String(error)}`);
	}
	const recentEvents = filtered.slice(0, limit).map((event) => ({
		...event,
		stageLabel: scannerExecutionStageLabel(event.stage),
		routeLabel: event.route ? scannerRouteLabel(event.route) : undefined,
		reasonLabel: event.reasonCode
			? scannerReasonCodeLabel(event.reasonCode)
			: undefined,
	}));

	await gateSnapshot?.hydrate([
		...gateStats.recent.map(event => event.metadata),
		...recentEvents.map(event => event.detail?.metadata),
	]);

	return {
		generatedAt: new Date().toISOString(),
		window: {
			since: since.toISOString(),
			until: until.toISOString(),
		},
		filters: {
			symbol: input.symbol || undefined,
			route: input.route || undefined,
			reasonCode: input.reasonCode || undefined,
			limit,
		},
		linkMode: "signal_id_or_symbol_time_window",
		sourceTables,
		historicalEntries,
		scannerSignalCohort,
		quantSignalCohort,
		conversionSemantics: 'activity_ratios_not_cohort_conversion',
		coverage: {complete: failedSources.length === 0 && missingSources.length === 0,
			failedSources, missingSources, mode: 'activity', consistency: 'read_transaction',
			historyCompleteness: 'unverified', watermarkScope: 'all_retained_source_rows', sourceWatermarks},
		totals: {
			events: filtered.length,
			signals: byStage.signal || 0,
			forwardBlocks: byReason.forward_block || 0,
			bridgeBlocks: filtered.filter(
				(event) =>
					event.stage === "bridge" &&
					String(event.reasonCode || "").includes("block"),
			).length,
			positionCycle: byStage.position_cycle || 0,
			directOpen: byStage.direct_open || 0,
			autoAi: byStage.auto_ai || 0,
			llm: byStage.llm || 0,
			paper: byStage.paper || 0,
			orders: byStage.order || 0,
			positions: byStage.position || 0,
			outcomes: byStage.outcome || 0,
		},
		uniqueTotals,
		conversions,
		stages: buildStages(filtered),
		routes: toRouteStats(byRoute),
		reasonCodes: toReasonStats(byReason),
		positionCycleRejections: buildPositionCycleRejections(filtered),
		gateEvents: {
			byStageAction: gateStats.byStageAction,
			byRiskFamily: gateStats.byRiskFamily,
			originalToEffectiveGrade: gateStats.originalToEffectiveGrade,
			recent: gateStats.recent,
		},
		recentEvents,
	};
}
