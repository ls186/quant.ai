import { createClient } from "../database/runtimeClient";
import { getRuntimeNumber, getRuntimeString } from "./runtimeConfig";

type DbClient = ReturnType<typeof createClient>;

export type TradeActionKind =
	| "force_close"
	| "close"
	| "partial_close"
	| "reduce"
	| "add"
	| "open";

export type TradeActionDecisionKind = "observed" | "selected" | "suppressed";

export interface TradeActionIntent {
	actionId?: string;
	cycleId?: string;
	symbol: string;
	side?: "long" | "short";
	positionUid?: string;
	riskProfile?: string;
	timeHorizon?: string;
	actionKind: TradeActionKind;
	source: string;
	priority?: number;
	percentage?: number;
	amountUsdt?: number;
	force?: boolean;
	reasonCode: string;
	message?: string;
	metadata?: Record<string, unknown>;
	createdAt?: string;
}

export interface TradeActionMonitorOptions {
	cycleId?: string;
	mode?: "execute" | "evaluate";
}

export interface TradeActionDecision {
	intent: Required<
		Pick<
			TradeActionIntent,
			| "actionId"
			| "symbol"
			| "actionKind"
			| "source"
			| "reasonCode"
			| "createdAt"
		>
	> &
		TradeActionIntent;
	decision: TradeActionDecisionKind;
	conflictKey: string;
	reasonCode: string;
	shadowOnly: boolean;
	selectedActionId?: string;
}

interface RankOptions {
	shadowOnly?: boolean;
	enforce?: boolean;
	now?: Date | string;
}

interface RecordOptions extends RankOptions {
	client?: DbClient;
	cycleId?: string;
}

const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});
const ensuredTradeActionArbitrationClients = new WeakSet<Pick<DbClient,'execute'>>();
const tradeActionArbitrationPrunedAt = new WeakMap<DbClient, number>();
const TRADE_ACTION_ARBITRATION_PRUNE_INTERVAL_MS = 10 * 60 * 1000;

const PRIORITY_BY_SOURCE: Record<string, number> = {
	account_close_all: 1000,
	stop_loss_price: 900,
	stop_loss: 900,
	max_holding: 850,
	trailing_stop: 700,
	loss_reduce_recovery_exit: 650,
	low_efficiency_exit: 650,
	dynamic_reduce: 650,
	partial_profit: 600,
	pyramid_add: 350,
	scanner_direct_open: 300,
	scanner_ai_open: 300,
	llm_open: 300,
	open: 300,
};

const CREATE_TRADE_ACTION_ARBITRATION_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS trade_action_arbitrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cycle_id TEXT NOT NULL,
  action_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT,
  position_uid TEXT,
  risk_profile TEXT,
  time_horizon TEXT,
  action_kind TEXT NOT NULL,
  source TEXT NOT NULL,
  priority INTEGER NOT NULL,
  decision TEXT NOT NULL,
  conflict_key TEXT NOT NULL,
  selected_action_id TEXT,
  shadow_only INTEGER NOT NULL DEFAULT 1,
  reason_code TEXT NOT NULL,
  message TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
)`;

const TRADE_ACTION_ARBITRATION_INDEX_SQL = [
	"CREATE INDEX IF NOT EXISTS idx_trade_action_arbitrations_created ON trade_action_arbitrations(created_at DESC)",
	"CREATE INDEX IF NOT EXISTS idx_trade_action_arbitrations_symbol_created ON trade_action_arbitrations(symbol, created_at DESC)",
	"CREATE INDEX IF NOT EXISTS idx_trade_action_arbitrations_cycle ON trade_action_arbitrations(cycle_id)",
	"CREATE INDEX IF NOT EXISTS idx_trade_action_arbitrations_decision ON trade_action_arbitrations(decision, created_at DESC)",
];

function normalizeSymbol(symbol: unknown): string {
	return String(symbol || "")
		.toUpperCase()
		.replace(/[-_]?USDT(?:[-_]?SWAP)?$/i, "");
}

function isTrueText(value: string): boolean {
	return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

export async function isTradeActionArbiterEnabled(): Promise<boolean> {
	const value = await getRuntimeString(
		"TRADE_ACTION_ARBITER_ENABLED",
		process.env.TRADE_ACTION_ARBITER_ENABLED || "true",
	);
	return isTrueText(value);
}

export async function isTradeActionArbiterEnforced(): Promise<boolean> {
	const value = await getRuntimeString(
		"TRADE_ACTION_ARBITER_ENFORCE",
		process.env.TRADE_ACTION_ARBITER_ENFORCE || "false",
	);
	return isTrueText(value);
}

export function getTradeActionPriority(
	intent: Pick<
		TradeActionIntent,
		"source" | "priority" | "actionKind" | "force"
	>,
): number {
	if (Number.isFinite(intent.priority)) return Number(intent.priority);
	const sourcePriority = PRIORITY_BY_SOURCE[String(intent.source || "")];
	if (Number.isFinite(sourcePriority)) return sourcePriority;
	if (intent.actionKind === "force_close" || intent.force) return 800;
	if (intent.actionKind === "close") return 650;
	if (intent.actionKind === "partial_close" || intent.actionKind === "reduce")
		return 550;
	if (intent.actionKind === "add" || intent.actionKind === "open") return 300;
	return 100;
}

export function getTradeActionConflictKey(intent: TradeActionIntent): string {
	const symbol = normalizeSymbol(intent.symbol);
	if (intent.source === "account_close_all") return `symbol:${symbol}`;
	if (intent.positionUid) return `position:${intent.positionUid}`;
	if (intent.side || intent.riskProfile) {
		return `profile:${symbol}:${intent.side || "any"}:${intent.riskProfile || "default"}`;
	}
	return `symbol:${symbol}`;
}

export function createTradeActionIntent(
	input: TradeActionIntent,
): TradeActionDecision["intent"] {
	const symbol = normalizeSymbol(input.symbol);
	const createdAt = input.createdAt || new Date().toISOString();
	const source = String(input.source || input.reasonCode || "unknown");
	const reasonCode = String(input.reasonCode || source);
	const actionId =
		input.actionId ||
		[
			input.cycleId || "cycle",
			source,
			symbol,
			input.positionUid || input.side || input.riskProfile || "any",
			reasonCode,
		].join(":");
	const normalized: TradeActionDecision["intent"] = {
		...input,
		actionId,
		symbol,
		source,
		reasonCode,
		createdAt,
		priority: getTradeActionPriority(input),
		metadata: input.metadata || {},
	};
	return normalized;
}

function compareIntents(
	a: TradeActionDecision["intent"],
	b: TradeActionDecision["intent"],
): number {
	const priorityDiff = getTradeActionPriority(b) - getTradeActionPriority(a);
	if (priorityDiff !== 0) return priorityDiff;
	const aForce = a.force || a.actionKind === "force_close" ? 1 : 0;
	const bForce = b.force || b.actionKind === "force_close" ? 1 : 0;
	if (aForce !== bForce) return bForce - aForce;
	const timeDiff = Date.parse(a.createdAt) - Date.parse(b.createdAt);
	if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
	return a.actionId.localeCompare(b.actionId);
}

export function rankTradeActionIntents(
	intents: TradeActionIntent[],
	options: RankOptions = {},
): TradeActionDecision[] {
	const createdAt =
		options.now instanceof Date
			? options.now.toISOString()
			: typeof options.now === "string"
				? options.now
				: undefined;
	const normalized = intents
		.filter((intent) => intent?.symbol && intent?.actionKind && intent?.source)
		.map((intent) =>
			createTradeActionIntent({
				...intent,
				createdAt: intent.createdAt || createdAt,
			}),
		);
	const accountCloseSymbols = new Set(
		normalized
			.filter((intent) => intent.source === "account_close_all")
			.map((intent) => normalizeSymbol(intent.symbol)),
	);
	const groups = new Map<string, TradeActionDecision["intent"][]>();
	for (const intent of normalized) {
		const symbol = normalizeSymbol(intent.symbol);
		const conflictKey = accountCloseSymbols.has(symbol)
			? `symbol:${symbol}`
			: getTradeActionConflictKey(intent);
		const list = groups.get(conflictKey) || [];
		list.push(intent);
		groups.set(conflictKey, list);
	}

	const decisions: TradeActionDecision[] = [];
	const shadowOnly = options.shadowOnly ?? !options.enforce;
	for (const [conflictKey, group] of groups.entries()) {
		const sorted = [...group].sort(compareIntents);
		const selected = sorted[0];
		for (const intent of sorted) {
			const hasConflict = group.length > 1;
			const isSelected = intent.actionId === selected.actionId;
			const decision: TradeActionDecisionKind = hasConflict
				? isSelected
					? "selected"
					: "suppressed"
				: "observed";
			decisions.push({
				intent,
				decision,
				conflictKey,
				reasonCode: hasConflict
					? isSelected
						? "selected_highest_priority"
						: `suppressed_by_${selected.source}`
					: "observed_no_conflict",
				shadowOnly,
				selectedActionId: hasConflict ? selected.actionId : undefined,
			});
		}
	}
	return decisions.sort(
		(a, b) => Date.parse(b.intent.createdAt) - Date.parse(a.intent.createdAt),
	);
}

export async function ensureTradeActionArbitrationTable(
	client: Pick<DbClient,'execute'> = dbClient,
): Promise<void> {
	if (ensuredTradeActionArbitrationClients.has(client)) return;
	await client.execute({
		sql: CREATE_TRADE_ACTION_ARBITRATION_TABLE_SQL,
		args: [],
	});
	for (const sql of TRADE_ACTION_ARBITRATION_INDEX_SQL) {
		await client.execute({ sql, args: [] });
	}
	ensuredTradeActionArbitrationClients.add(client);
}

async function pruneTradeActionArbitrations(client: DbClient): Promise<void> {
	try {
		const now = Date.now();
		const lastPrunedAt = tradeActionArbitrationPrunedAt.get(client) || 0;
		if (now - lastPrunedAt < TRADE_ACTION_ARBITRATION_PRUNE_INTERVAL_MS) return;
		tradeActionArbitrationPrunedAt.set(client, now);
		const configuredRetentionRows = Math.floor(
			await getRuntimeNumber("TRADE_ACTION_ARBITER_RETENTION_ROWS", 5000),
		);
		const retentionRows = Number.isFinite(configuredRetentionRows)
			? Math.max(500, Math.min(100000, configuredRetentionRows))
			: 5000;
		await client.execute({
			sql: `DELETE FROM trade_action_arbitrations
			      WHERE id NOT IN (
			        SELECT id FROM trade_action_arbitrations
			        ORDER BY created_at DESC, id DESC
			        LIMIT ?
			      )`,
			args: [retentionRows],
		});
	} catch {
		// 中文注释：审计清理失败不应影响交易主流程，下一次节流窗口再尝试。
	}
}

export async function recordTradeActionArbitrationCycle(
	intents: TradeActionIntent[],
	options: RecordOptions = {},
): Promise<TradeActionDecision[]> {
	if (intents.length === 0) return [];
	if (!(await isTradeActionArbiterEnabled())) return [];
	const enforce = options.enforce ?? (await isTradeActionArbiterEnforced());
	const cycleId =
		options.cycleId ||
		intents.find((intent) => intent.cycleId)?.cycleId ||
		`risk-${Date.now()}`;
	const decisions = rankTradeActionIntents(
		intents.map((intent) => ({
			...intent,
			cycleId: intent.cycleId || cycleId,
		})),
		{ ...options, enforce, shadowOnly: options.shadowOnly ?? !enforce },
	);
	const client = options.client || dbClient;
	await ensureTradeActionArbitrationTable(client);
	const statements = decisions.map((decision) => {
		const intent = decision.intent;
		return {
			sql: `INSERT INTO trade_action_arbitrations (
				cycle_id, action_id, symbol, side, position_uid, risk_profile, time_horizon,
				action_kind, source, priority, decision, conflict_key, selected_action_id,
				shadow_only, reason_code, message, payload_json, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			args: [
				intent.cycleId || cycleId,
				intent.actionId,
				intent.symbol,
				intent.side || null,
				intent.positionUid || null,
				intent.riskProfile || null,
				intent.timeHorizon || null,
				intent.actionKind,
				intent.source,
				getTradeActionPriority(intent),
				decision.decision,
				decision.conflictKey,
				decision.selectedActionId || null,
				decision.shadowOnly ? 1 : 0,
				decision.reasonCode,
				intent.message || null,
				JSON.stringify({
					percentage: intent.percentage,
					amountUsdt: intent.amountUsdt,
					force: intent.force,
					metadata: intent.metadata || {},
				}),
				intent.createdAt,
			],
		};
	});
	if (statements.length > 0) {
		await client.batch(statements, "write");
		await pruneTradeActionArbitrations(client);
	}
	return decisions;
}

export async function getTradeActionArbitrationSummary(
	limit?: number,
	client: DbClient = dbClient,
) {
	const safeLimit = Math.max(
		1,
		Math.min(
			500,
			Math.floor(
				limit ||
					(await getRuntimeNumber("TRADE_ACTION_ARBITER_RECENT_LIMIT", 50)),
			),
		),
	);
	await ensureTradeActionArbitrationTable(client);
	const rowsRes = await client.execute({
		sql: `SELECT id, cycle_id, action_id, symbol, side, position_uid, risk_profile, time_horizon,
		             action_kind, source, priority, decision, conflict_key, selected_action_id,
		             shadow_only, reason_code, message, payload_json, created_at
		      FROM trade_action_arbitrations
		      ORDER BY created_at DESC, id DESC
		      LIMIT ?`,
		args: [safeLimit],
	});
	const recent = rowsRes.rows.map((row) => {
		const record = row as Record<string, unknown>;
		return {
			id: Number(record.id),
			cycleId: String(record.cycle_id),
			actionId: String(record.action_id),
			symbol: String(record.symbol),
			side: record.side ? String(record.side) : undefined,
			positionUid: record.position_uid
				? String(record.position_uid)
				: undefined,
			riskProfile: record.risk_profile
				? String(record.risk_profile)
				: undefined,
			timeHorizon: record.time_horizon
				? String(record.time_horizon)
				: undefined,
			actionKind: String(record.action_kind),
			source: String(record.source),
			priority: Number(record.priority),
			decision: String(record.decision),
			conflictKey: String(record.conflict_key),
			selectedActionId: record.selected_action_id
				? String(record.selected_action_id)
				: undefined,
			shadowOnly: Number(record.shadow_only) === 1,
			reasonCode: String(record.reason_code),
			message: record.message ? String(record.message) : undefined,
			payload: (() => {
				try {
					return JSON.parse(String(record.payload_json || "{}"));
				} catch {
					return {};
				}
			})(),
			createdAt: String(record.created_at),
		};
	});
	const stats = {
		total: recent.length,
		conflicts: new Set(
			recent
				.filter((row) => row.selectedActionId)
				.map((row) => row.cycleId + row.conflictKey),
		).size,
		observed: recent.filter((row) => row.decision === "observed").length,
		selected: recent.filter((row) => row.decision === "selected").length,
		suppressed: recent.filter((row) => row.decision === "suppressed").length,
		bySource: recent.reduce<Record<string, number>>((acc, row) => {
			acc[row.source] = (acc[row.source] || 0) + 1;
			return acc;
		}, {}),
	};
	return {
		enabled: await isTradeActionArbiterEnabled(),
		enforce: await isTradeActionArbiterEnforced(),
		limit: safeLimit,
		stats,
		recent,
	};
}
