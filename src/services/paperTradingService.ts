import { SCALP_EXIT_PROFILES, SCALP_STRATEGY_FAMILY_EXIT_PROFILE } from "../scanner/scalpExitProfiles";
import { isTokenizedStockModuleEnabled } from "../config/tokenizedStockModule";
import { createClient, type Client } from "../database/runtimeClient";
import type {
	AssetClass,
	TokenizedEquityProofOfReserves,
	TokenizedEquityQuote,
	TokenizedEquityReferencePrice,
} from "../types/instrument";
import { createLogger } from "../utils/loggerUtils";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";
import { createExchangeClient } from "./exchangeClient";
import {
	buildScalpFifteenMinuteExitContext,
	evaluateScalpFifteenMinuteExitTrigger,
	type ScalpFifteenMinuteExitContext,
} from "../scanner/scalpQuantLiveRisk";
import { sharedMarketDataCache } from "./SharedMarketDataCache";
import { applyPaperExecutionFriction } from "./paperExecutionPrice";
import { describePaperSignalEconomics } from "./paperSignalEconomics";
import { paperPriceTrace, paperTraceId } from "./paperPriceTrace";
import { captureReadProvenance } from "./readProvenance";
import {
	type PaperTradingPerformance,
	buildPaperTradingPerformance,
	calculatePaperCloseTradePnl,
} from "./paperTradingPerformance";
import {
	getReferenceMaxAgeMinutes,
	getStockReferencePrice,
	normalizeUnderlyingSymbol,
} from "./stockReferencePriceProvider";
import {
	XStocksClient,
	getTokenizedEquityInstrumentId,
	normalizeTokenizedEquitySymbol,
} from "./xstocksClient";

const logger = createLogger({ name: "paper-trading", level: "info" });

const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

export type PaperStrategy = {
	name: string;
	balance: number;
	initialBalance: number;
	positionSizePct: number;
	takeProfitPct: number;
	stopLossPct: number;
	minGrade: "S" | "A" | "B";
	leverage: number;
	equity?: number;
	availableBalance?: number;
	marginUsed?: number;
	unrealizedPnl?: number;
	realizedPnl?: number;
	positions?: number;
	trades?: number;
};

export type PaperPosition = {
	id?: number;
	symbol: string;
	side: "long" | "short";
	assetClass?: AssetClass;
	instrumentId?: string;
	venue?: string;
	underlyingSymbol?: string;
	quantity?: number;
	multiplier?: number;
	entryPrice: number;
	currentPrice?: number;
	amountUsdt: number;
	marginUsed: number;
	notionalUsdt: number;
	leverage: number;
	openedAt: string;
	source: string;
	strategy?: string;
	route?: string;
	grade?: string;
	unrealizedPnl?: number;
	unrealizedPnlPct?: number;
	openFee?: number;
	metadata?: Record<string, unknown>;
};

export type PaperTrade = {
	id?: number;
	timestamp: string;
	symbol: string;
	side: "long" | "short";
	type: "open" | "close";
	assetClass?: AssetClass;
	instrumentId?: string;
	venue?: string;
	underlyingSymbol?: string;
	quantity?: number;
	multiplier?: number;
	price: number;
	amountUsdt: number;
	pnl?: number;
	fee?: number;
	source: string;
	strategy?: string;
	route?: string;
	grade?: string;
	priceSource?: string;
	metadata?: Record<string, unknown>;
};

export type PaperSourceBreakdownItem = {
	key: string;
	label: string;
	count: number;
};

export type PaperState = {
	enabled: boolean;
	balance: number;
	initialBalance: number;
	equity: number;
	availableBalance: number;
	marginUsed: number;
	unrealizedPnl: number;
	strategies: PaperStrategy[];
	positions: PaperPosition[];
	trades: PaperTrade[];
	tradesTotal?: number;
	sourceBreakdown?: Record<string, number>;
	sourceBreakdownItems?: PaperSourceBreakdownItem[];
	performance: PaperTradingPerformance;
	closedLoopScope?: string;
	updatedAt?: string;
};

export type PaperClosedPerformanceSample = {
	symbol: string;
	side: "long" | "short";
	riskProfile: string;
	netPnl: number;
	timestamp: string;
};

type PaperTradingStateOptions = {
	tradesLimit?: number;
	tradesOffset?: number;
	strategy?: string;
	symbol?: string;
};

type PaperTradingTradePageOptions = {
	page?: number;
	pageSize?: number;
	strategy?: string;
	symbol?: string;
};

type PaperAccountRow = {
	id: number;
	name: string;
	enabled: number;
	balance: number;
	initial_balance: number;
	position_size_pct: number;
	take_profit_pct: number;
	stop_loss_pct: number;
	min_grade: string;
	leverage: number;
	updated_at: string;
};

type PaperPositionRow = {
	id: number;
	symbol: string;
	side: string;
	asset_class?: string | null;
	instrument_id?: string | null;
	venue?: string | null;
	underlying_symbol?: string | null;
	quantity?: number | null;
	multiplier?: number | null;
	strategy: string;
	entry_price: number;
	current_price: number;
	amount_usdt: number;
	margin_used: number;
	notional_usdt: number;
	leverage: number;
	opened_at: string;
	source: string;
	route: string | null;
	grade: string | null;
	unrealized_pnl: number;
	unrealized_pnl_pct: number;
	open_fee: number;
	metadata_json: string | null;
	updated_at: string;
};

type PaperTradeRow = {
	id: number;
	timestamp: string;
	symbol: string;
	side: string;
	type: string;
	asset_class?: string | null;
	instrument_id?: string | null;
	venue?: string | null;
	underlying_symbol?: string | null;
	quantity?: number | null;
	multiplier?: number | null;
	price: number;
	amount_usdt: number;
	pnl: number | null;
	fee: number | null;
	source: string;
	route: string | null;
	strategy: string;
	grade: string | null;
	price_source: string | null;
	metadata_json: string | null;
};

type UnknownRecord = Record<string, unknown>;

const LEGACY_KEY = "paper_trading:state";
const CLOSED_LOOP_SCOPE = "最终执行候选";
const gradeWeight: Record<string, number> = { S: 3, A: 2, B: 1 };
const PAPER_SOURCE_LABELS: Record<string, string> = {
	direct_open: "直接开仓",
	direct_open_failed: "直接开仓失败",
	auto_ai: "扫描端 AI",
	"scanner:auto_ai": "扫描端 AI",
	llm: "主 LLM 审查",
	llm_forwarded: "主 LLM 转交",
	agent_api: "Agent API",
	"scanner:high_quality_signal": "历史 Scanner 信号",
	"scanner:executable_candidate": "Scanner 执行候选",
	"scanner:scalp_quant_candidate": "短线量化候选",
	legacy: "旧状态导入",
	unknown: "未知来源",
};
let tickerTimer: NodeJS.Timeout | null = null;
let tickerRunning = false;
let tickerStarting = false;
let tickerGeneration = 0;
let stateMutationQueue: Promise<unknown> = Promise.resolve();
let storageReady: Promise<void> | null = null;

const PAPER_TRADING_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS system_config (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS paper_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 0,
  balance REAL NOT NULL,
  initial_balance REAL NOT NULL,
  position_size_pct REAL NOT NULL,
  take_profit_pct REAL NOT NULL,
  stop_loss_pct REAL NOT NULL,
  min_grade TEXT NOT NULL,
  leverage REAL NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS paper_positions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  asset_class TEXT NOT NULL DEFAULT 'crypto_perp',
  instrument_id TEXT,
  venue TEXT,
  underlying_symbol TEXT,
  quantity REAL,
  multiplier REAL NOT NULL DEFAULT 1,
  strategy TEXT NOT NULL,
  entry_price REAL NOT NULL,
  current_price REAL NOT NULL,
  amount_usdt REAL NOT NULL,
  margin_used REAL NOT NULL,
  notional_usdt REAL NOT NULL,
  leverage REAL NOT NULL,
  opened_at TEXT NOT NULL,
  source TEXT NOT NULL,
  route TEXT,
  grade TEXT,
  unrealized_pnl REAL NOT NULL DEFAULT 0,
  unrealized_pnl_pct REAL NOT NULL DEFAULT 0,
  open_fee REAL NOT NULL DEFAULT 0,
  metadata_json TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE(symbol, strategy)
);

CREATE TABLE IF NOT EXISTS paper_trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  type TEXT NOT NULL,
  asset_class TEXT NOT NULL DEFAULT 'crypto_perp',
  instrument_id TEXT,
  venue TEXT,
  underlying_symbol TEXT,
  quantity REAL,
  multiplier REAL NOT NULL DEFAULT 1,
  price REAL NOT NULL,
  amount_usdt REAL NOT NULL,
  pnl REAL,
  fee REAL,
  source TEXT NOT NULL,
  route TEXT,
  strategy TEXT NOT NULL,
  grade TEXT,
  price_source TEXT,
  metadata_json TEXT
);

CREATE TABLE IF NOT EXISTS paper_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL,
  event_type TEXT NOT NULL,
  symbol TEXT,
  strategy TEXT,
  source TEXT,
  route TEXT,
  reason TEXT,
  metadata_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_paper_positions_symbol ON paper_positions(symbol);
CREATE INDEX IF NOT EXISTS idx_paper_positions_strategy ON paper_positions(strategy);
CREATE INDEX IF NOT EXISTS idx_paper_trades_timestamp ON paper_trades(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_paper_trades_symbol ON paper_trades(symbol);
CREATE INDEX IF NOT EXISTS idx_paper_trades_strategy ON paper_trades(strategy);
CREATE INDEX IF NOT EXISTS idx_paper_trades_source_route ON paper_trades(source, route);
CREATE INDEX IF NOT EXISTS idx_paper_events_timestamp ON paper_events(timestamp DESC);
`;

function enqueueStateMutation<T>(task: () => Promise<T>): Promise<T> {
	const next = stateMutationQueue.then(task, task);
	stateMutationQueue = next.catch(() => {});
	return next;
}

function defaultStrategies(balance: number): PaperStrategy[] {
	return [
		{
			name: "balanced",
			balance,
			initialBalance: balance,
			positionSizePct: 0.1,
			takeProfitPct: 0.03,
			stopLossPct: 0.02,
			minGrade: "A",
			leverage: 1,
		},
		{
			name: "strict-s",
			balance,
			initialBalance: balance,
			positionSizePct: 0.08,
			takeProfitPct: 0.04,
			stopLossPct: 0.018,
			minGrade: "S",
			leverage: 1,
		},
		{
			name: "aggressive",
			balance,
			initialBalance: balance,
			positionSizePct: 0.15,
			takeProfitPct: 0.025,
			stopLossPct: 0.025,
			minGrade: "B",
			leverage: 1,
		},
	];
}

function normalizeSymbol(symbol: string): string {
	const raw = String(symbol || "")
		.trim()
		.replace(/[/_-]?USD[T]?$/i, "")
		.replace(/[^a-zA-Z0-9]/g, "");
	if (!raw) return "";
	if (/x$/i.test(raw) && raw.length > 2) {
		return normalizeTokenizedEquitySymbol(raw);
	}
	return raw.toUpperCase();
}

function normalizeAssetClass(value: unknown): AssetClass {
	const text = String(value || "crypto_perp");
	if (text === "tokenized_equity_spot") return "tokenized_equity_spot";
	if (text === "tokenized_equity_derivative")
		return "tokenized_equity_derivative";
	return "crypto_perp";
}

function isTokenizedEquityPosition(position: PaperPosition): boolean {
	return position.assetClass === "tokenized_equity_spot";
}

function safeNumber(value: unknown, fallback = 0): number {
	const num = Number(value);
	return Number.isFinite(num) ? num : fallback;
}

function safePositive(value: unknown, fallback: number): number {
	const num = safeNumber(value, fallback);
	return num > 0 ? num : fallback;
}

function safeGrade(value: unknown): "S" | "A" | "B" {
	const grade = String(value || "A").toUpperCase();
	return grade === "S" || grade === "A" || grade === "B" ? grade : "A";
}

function getPaperSourceLabel(key: string): string {
	const normalized = String(key || "unknown").trim() || "unknown";
	if (PAPER_SOURCE_LABELS[normalized]) return PAPER_SOURCE_LABELS[normalized];
	if (normalized.startsWith("scanner:")) {
		return `Scanner ${normalized.replace(/^scanner:/, "").replace(/_/g, " ")}`;
	}
	return normalized.replace(/_/g, " ");
}

function buildSourceBreakdownItems(
	sourceBreakdown: Record<string, number>,
): PaperSourceBreakdownItem[] {
	return Object.entries(sourceBreakdown)
		.map(([key, count]) => ({
			key,
			label: getPaperSourceLabel(key),
			count: safeNumber(count, 0),
		}))
		.filter((item) => item.count > 0)
		.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

function encodeJson(value: unknown): string | null {
	if (value === undefined || value === null) return null;
	try {
		return JSON.stringify(value);
	} catch {
		return null;
	}
}

function decodeJson(value: unknown): Record<string, unknown> | undefined {
	if (!value) return undefined;
	try {
		const parsed = JSON.parse(String(value));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? parsed
			: undefined;
	} catch {
		return undefined;
	}
}

function asRecord(value: unknown): UnknownRecord {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as UnknownRecord)
		: {};
}

function asRecordArray(value: unknown): UnknownRecord[] {
	return Array.isArray(value) ? value.map(asRecord) : [];
}

function buildTradeWhere(options: PaperTradingStateOptions): {
	where: string;
	args: Array<string | number>;
} {
	const clauses: string[] = [];
	const args: Array<string | number> = [];
	const strategy = String(options.strategy || "").trim();
	const symbol = normalizeSymbol(String(options.symbol || ""));
	if (strategy) {
		clauses.push("strategy = ?");
		args.push(strategy);
	}
	if (symbol) {
		clauses.push("symbol = ?");
		args.push(symbol);
	}
	return {
		where: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
		args,
	};
}

function normalizeLegacyState(input: unknown): PaperState {
	const parsed = asRecord(input);
	const balance = safePositive(parsed?.balance, 1000);
	const initialBalance = safePositive(
		parsed?.initialBalance ?? parsed?.balance,
		balance,
	);
	const strategyItems = asRecordArray(parsed.strategies);
	const positionItems = asRecordArray(parsed.positions);
	const tradeItems = asRecordArray(parsed.trades);
	const strategies =
		strategyItems.length > 0
			? strategyItems.map((item) => ({
					name: String(item.name || "balanced"),
					balance: safePositive(item.balance, balance),
					initialBalance: safePositive(item.initialBalance, initialBalance),
					positionSizePct: safePositive(item.positionSizePct, 0.1),
					takeProfitPct: safePositive(item.takeProfitPct, 0.03),
					stopLossPct: safePositive(item.stopLossPct, 0.02),
					minGrade: safeGrade(item.minGrade),
					leverage: safePositive(item.leverage, 1),
				}))
			: defaultStrategies(balance);
	const positions: PaperPosition[] =
		positionItems.length > 0
			? positionItems
					.map((position) => {
						const symbol = normalizeSymbol(String(position.symbol || ""));
						const side =
							String(position.side || "").toLowerCase() === "short"
								? "short"
								: "long";
						const marginUsed = safePositive(
							position.marginUsed ?? position.amountUsdt,
							0,
						);
						const leverage = safePositive(position.leverage, 1);
						return {
							symbol,
							side,
							entryPrice: safePositive(position.entryPrice, 0),
							currentPrice: safePositive(
								position.currentPrice ?? position.entryPrice,
								0,
							),
							amountUsdt: safePositive(
								position.amountUsdt ?? marginUsed,
								marginUsed,
							),
							marginUsed,
							notionalUsdt: safePositive(
								position.notionalUsdt,
								marginUsed * leverage,
							),
							leverage,
							openedAt: String(position.openedAt || new Date().toISOString()),
							source: String(position.source || "legacy"),
							strategy: String(position.strategy || "balanced"),
							route: position.route ? String(position.route) : undefined,
							grade: position.grade ? String(position.grade) : undefined,
							unrealizedPnl: safeNumber(position.unrealizedPnl, 0),
							unrealizedPnlPct: safeNumber(position.unrealizedPnlPct, 0),
							openFee: safeNumber(position.openFee, 0),
						} as PaperPosition;
					})
					.filter(
						(position: PaperPosition) =>
							position.symbol && position.entryPrice > 0,
					)
			: [];
	const trades: PaperTrade[] =
		tradeItems.length > 0
			? tradeItems
					.map(
						(trade) =>
							({
								timestamp: String(trade.timestamp || new Date().toISOString()),
								symbol: normalizeSymbol(String(trade.symbol || "")),
								side:
									String(trade.side || "").toLowerCase() === "short"
										? "short"
										: "long",
								type:
									String(trade.type || "").toLowerCase() === "close"
										? "close"
										: "open",
								price: safePositive(trade.price, 0),
								amountUsdt: safePositive(trade.amountUsdt, 0),
								pnl:
									trade.pnl === undefined
										? undefined
										: safeNumber(trade.pnl, 0),
								fee:
									trade.fee === undefined
										? undefined
										: safeNumber(trade.fee, 0),
								source: String(trade.source || "legacy"),
								strategy: String(trade.strategy || "balanced"),
								route: trade.route ? String(trade.route) : undefined,
								grade: trade.grade ? String(trade.grade) : undefined,
								priceSource: trade.priceSource
									? String(trade.priceSource)
									: undefined,
							}) as PaperTrade,
					)
					.filter((trade: PaperTrade) => trade.symbol && trade.price > 0)
			: [];
	const marginUsed = positions.reduce(
		(sum, position) => sum + safeNumber(position.marginUsed, 0),
		0,
	);
	const unrealizedPnl = positions.reduce(
		(sum, position) => sum + safeNumber(position.unrealizedPnl, 0),
		0,
	);
	return {
		enabled: Boolean(parsed?.enabled),
		balance,
		initialBalance,
		equity: balance + unrealizedPnl,
		availableBalance: balance - marginUsed,
		marginUsed,
		unrealizedPnl,
		strategies,
		positions,
		trades,
		performance: buildPaperTradingPerformance({
			trades,
			balance,
			initialBalance,
			openPositions: positions.length,
		}),
		updatedAt: String(parsed?.updatedAt || ""),
	};
}

async function insertPaperEvent(input: {
	eventType: string;
	symbol?: string;
	strategy?: string;
	source?: string;
	route?: string;
	reason?: string;
	metadata?: Record<string, unknown>;
}, executor: Pick<Client, "execute"> = dbClient): Promise<void> {
	await executor.execute({
		sql: `INSERT INTO paper_events (timestamp, event_type, symbol, strategy, source, route, reason, metadata_json)
		      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		args: [
			new Date().toISOString(),
			input.eventType,
			input.symbol || null,
			input.strategy || null,
			input.source || null,
			input.route || null,
			input.reason || null,
			encodeJson(input.metadata),
		],
	});
}

async function seedDefaultAccounts(
	balance: number,
	enabled = false,
): Promise<void> {
	const now = new Date().toISOString();
	for (const strategy of defaultStrategies(balance)) {
		await dbClient.execute({
			sql: `INSERT INTO paper_accounts
			      (name, enabled, balance, initial_balance, position_size_pct, take_profit_pct, stop_loss_pct, min_grade, leverage, created_at, updated_at)
			      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			      ON CONFLICT(name) DO UPDATE SET
			        enabled = excluded.enabled,
			        balance = excluded.balance,
			        initial_balance = excluded.initial_balance,
			        position_size_pct = excluded.position_size_pct,
			        take_profit_pct = excluded.take_profit_pct,
			        stop_loss_pct = excluded.stop_loss_pct,
			        min_grade = excluded.min_grade,
			        leverage = excluded.leverage,
			        updated_at = excluded.updated_at`,
			args: [
				strategy.name,
				enabled ? 1 : 0,
				strategy.balance,
				strategy.initialBalance,
				strategy.positionSizePct,
				strategy.takeProfitPct,
				strategy.stopLossPct,
				strategy.minGrade,
				strategy.leverage,
				now,
				now,
			],
		});
	}
}

async function importLegacyState(parsed: unknown): Promise<void> {
	const state = normalizeLegacyState(parsed);
	const now = new Date().toISOString();
	for (const strategy of state.strategies) {
		await dbClient.execute({
			sql: `INSERT INTO paper_accounts
			      (name, enabled, balance, initial_balance, position_size_pct, take_profit_pct, stop_loss_pct, min_grade, leverage, created_at, updated_at)
			      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			args: [
				strategy.name,
				state.enabled ? 1 : 0,
				strategy.balance,
				strategy.initialBalance,
				strategy.positionSizePct,
				strategy.takeProfitPct,
				strategy.stopLossPct,
				strategy.minGrade,
				strategy.leverage,
				now,
				now,
			],
		});
	}
	for (const position of state.positions) {
		await dbClient.execute({
			sql: `INSERT OR IGNORE INTO paper_positions
			      (symbol, side, strategy, entry_price, current_price, amount_usdt, margin_used, notional_usdt, leverage, opened_at, source, route, grade, unrealized_pnl, unrealized_pnl_pct, open_fee, metadata_json, updated_at)
			      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			args: [
				position.symbol,
				position.side,
				position.strategy || "balanced",
				position.entryPrice,
				position.currentPrice || position.entryPrice,
				position.amountUsdt,
				position.marginUsed,
				position.notionalUsdt,
				position.leverage,
				position.openedAt,
				position.source,
				position.route || null,
				position.grade || null,
				position.unrealizedPnl || 0,
				position.unrealizedPnlPct || 0,
				position.openFee || 0,
				encodeJson({ migratedFrom: LEGACY_KEY }),
				now,
			],
		});
	}
	for (const trade of [...state.trades].reverse()) {
		await dbClient.execute({
			sql: `INSERT INTO paper_trades
			      (timestamp, symbol, side, type, price, amount_usdt, pnl, fee, source, route, strategy, grade, price_source, metadata_json)
			      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			args: [
				trade.timestamp,
				trade.symbol,
				trade.side,
				trade.type,
				trade.price,
				trade.amountUsdt,
				trade.pnl ?? null,
				trade.fee ?? null,
				trade.source,
				trade.route || null,
				trade.strategy || "balanced",
				trade.grade || null,
				trade.priceSource || null,
				encodeJson({ migratedFrom: LEGACY_KEY }),
			],
		});
	}
	await insertPaperEvent({
		eventType: "legacy_state_migrated",
		reason: `导入旧影子账户状态：策略 ${state.strategies.length} 个，持仓 ${state.positions.length} 个，流水 ${state.trades.length} 条`,
		metadata: { legacyKey: LEGACY_KEY, legacyUpdatedAt: state.updatedAt },
	});
	logger.info(
		`影子账户旧状态已迁移到表结构：策略 ${state.strategies.length} 个，持仓 ${state.positions.length} 个，流水 ${state.trades.length} 条`,
	);
}

async function initializePaperStorage(): Promise<void> {
	await dbClient.executeMultiple(PAPER_TRADING_TABLES_SQL);
	await ensurePaperTradingAssetColumns();
	const accountCount = await dbClient.execute({
		sql: "SELECT COUNT(*) AS count FROM paper_accounts",
		args: [],
	});
	const accountCountRow = accountCount.rows[0] as UnknownRecord | undefined;
	if (safeNumber(accountCountRow?.count, 0) > 0) return;

	const legacyRow = await dbClient.execute({
		sql: "SELECT value FROM system_config WHERE key = ?",
		args: [LEGACY_KEY],
	});
	const rawLegacy = legacyRow.rows[0]?.value;
	if (rawLegacy) {
		try {
			const parsed = JSON.parse(String(rawLegacy));
			await importLegacyState(parsed);
			return;
		} catch (error) {
			logger.warn(
				`影子账户旧状态迁移失败，改用默认账户: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	await seedDefaultAccounts(1000, false);
	await insertPaperEvent({
		eventType: "default_accounts_seeded",
		reason: "初始化默认影子账户",
	});
}

export async function ensurePaperTradingStorage(): Promise<void> {
	if (!storageReady) {
		storageReady = initializePaperStorage().catch((error) => {
			storageReady = null;
			throw error;
		});
	}
	await storageReady;
}

async function ensurePaperTradingAssetColumns(): Promise<void> {
	const tableColumns: Record<string, Array<{ name: string; sql: string }>> = {
		paper_positions: [
			{
				name: "asset_class",
				sql: "ALTER TABLE paper_positions ADD COLUMN asset_class TEXT NOT NULL DEFAULT 'crypto_perp'",
			},
			{
				name: "instrument_id",
				sql: "ALTER TABLE paper_positions ADD COLUMN instrument_id TEXT",
			},
			{ name: "venue", sql: "ALTER TABLE paper_positions ADD COLUMN venue TEXT" },
			{
				name: "underlying_symbol",
				sql: "ALTER TABLE paper_positions ADD COLUMN underlying_symbol TEXT",
			},
			{
				name: "quantity",
				sql: "ALTER TABLE paper_positions ADD COLUMN quantity REAL",
			},
			{
				name: "multiplier",
				sql: "ALTER TABLE paper_positions ADD COLUMN multiplier REAL NOT NULL DEFAULT 1",
			},
		],
		paper_trades: [
			{
				name: "asset_class",
				sql: "ALTER TABLE paper_trades ADD COLUMN asset_class TEXT NOT NULL DEFAULT 'crypto_perp'",
			},
			{
				name: "instrument_id",
				sql: "ALTER TABLE paper_trades ADD COLUMN instrument_id TEXT",
			},
			{ name: "venue", sql: "ALTER TABLE paper_trades ADD COLUMN venue TEXT" },
			{
				name: "underlying_symbol",
				sql: "ALTER TABLE paper_trades ADD COLUMN underlying_symbol TEXT",
			},
			{ name: "quantity", sql: "ALTER TABLE paper_trades ADD COLUMN quantity REAL" },
			{
				name: "multiplier",
				sql: "ALTER TABLE paper_trades ADD COLUMN multiplier REAL NOT NULL DEFAULT 1",
			},
		],
	};
	for (const [table, columns] of Object.entries(tableColumns)) {
		const info = await dbClient.execute({
			sql: `PRAGMA table_info(${table})`,
			args: [],
		});
		const names = new Set(info.rows.map((row) => String(row.name)));
		for (const column of columns) {
			if (!names.has(column.name)) {
				await dbClient.execute({ sql: column.sql, args: [] });
			}
		}
	}
}

async function getPaperFeeRate(): Promise<number> {
	return Math.max(
		0,
		await getRuntimeNumber(
			"PAPER_TRADING_FEE_RATE",
			Number.parseFloat(process.env.PAPER_TRADING_FEE_RATE || "0.0005") ||
				0.0005,
		),
	);
}

type PaperExitPolicy = {
	takeProfitPct: number;
	stopLossPct: number;
	maxHoldingMs?: number;
	staleMomentumMs?: number;
	takeProfitSource: string;
	stopLossSource: string;
	maxHoldingSource?: string;
	feeCoverSource?: string;
	staleMomentumSource?: string;
	takeProfitReason: string;
	stopLossReason: string;
	maxHoldingReason?: string;
	feeCoverReason?: string;
	staleMomentumReason?: string;
};

const SCALP_QUANT_PAPER_ROUTE = "scanner:scalp_quant_candidate";

function readFiniteMetadataNumber(
	metadata: Record<string, unknown> | undefined,
	key: string,
): number | undefined {
	const direct = Number(metadata?.[key]);
	if (Number.isFinite(direct)) return direct;
	const details = metadata?.details;
	if (!details || typeof details !== "object" || Array.isArray(details)) {
		return undefined;
	}
	const nested = Number((details as Record<string, unknown>)[key]);
	return Number.isFinite(nested) ? nested : undefined;
}

async function getPaperSlippageBps(): Promise<number> {
	return Math.max(
		0,
		await getRuntimeNumber("PAPER_TRADING_SLIPPAGE_BPS", 1),
	);
}

function buildScalpPaperExecutionMetadata(input: {
	metadata?: Record<string, unknown>;
	rawPrice: number;
	executionPrice: number;
	spreadBps: number;
	slippageBps: number;
	spreadComplete: boolean;
}): Record<string, unknown> {
	const depthNotional10Bps = readFiniteMetadataNumber(
		input.metadata,
		"depthNotional10Bps",
	);
	const marketDataComplete =
		input.spreadComplete &&
		depthNotional10Bps !== undefined &&
		depthNotional10Bps > 0;
	return {
		rawPrice: input.rawPrice,
		executionPrice: input.executionPrice,
		spreadBps: input.spreadBps,
		slippageBps: input.slippageBps,
		marketDataComplete,
		executionDataQuality: marketDataComplete ? "complete" : "exploration",
	};
}

const SCALP_PAPER_EXIT_PROFILES = SCALP_EXIT_PROFILES;

const SCALP_FEE_COVER_RETRACE_BUFFER_PCT = 0.0002;

function metadataString(
	metadata: Record<string, unknown> | undefined,
	key: string,
): string {
	if (!metadata) return "";
	const details = asRecord(metadata.details);
	const scalpQuant = asRecord(metadata._scalpQuant);
	return String(metadata[key] || details[key] || scalpQuant[key] || "")
		.trim()
		.toLowerCase();
}

function resolvePaperExitPolicy(
	position: PaperPosition,
	strategy?: PaperStrategy,
): PaperExitPolicy {
	const defaultTakeProfit = strategy?.takeProfitPct ?? 0.03;
	const defaultStopLoss = strategy?.stopLossPct ?? 0.02;
	if (position.route !== SCALP_QUANT_PAPER_ROUTE) {
		return {
			takeProfitPct: defaultTakeProfit,
			stopLossPct: defaultStopLoss,
			takeProfitSource: "paper_take_profit",
			stopLossSource: "paper_stop_loss",
			takeProfitReason: "触发影子止盈",
			stopLossReason: "触发影子止损",
		};
	}
	const strategyFamily = metadataString(position.metadata, "strategyFamily");
	const exitProfileId =
		metadataString(position.metadata, "exitProfileId") ||
		SCALP_STRATEGY_FAMILY_EXIT_PROFILE[strategyFamily] ||
		"scalp_momentum_atr";
	const profile =
		SCALP_PAPER_EXIT_PROFILES[exitProfileId] ||
		SCALP_PAPER_EXIT_PROFILES.scalp_momentum_atr;
	return {
		takeProfitPct: profile.takeProfitPct,
		stopLossPct: profile.stopLossPct,
		maxHoldingMs: profile.maxHoldingMs,
		staleMomentumMs: profile.staleMomentumMs,
		takeProfitSource: "scalp_paper_take_profit",
		stopLossSource: "scalp_paper_stop_loss",
		maxHoldingSource: "scalp_paper_max_holding",
		feeCoverSource: "scalp_paper_fee_cover",
		staleMomentumSource: "scalp_paper_momentum_stale",
		takeProfitReason: "触发短线paper止盈",
		stopLossReason: "触发短线paper止损",
		maxHoldingReason: "短线paper最长持仓到期",
		feeCoverReason: "短线paper浮盈覆盖手续费后回落到保本线",
		staleMomentumReason: "短线paper入场后无动量延续提前退出",
	};
}

function isPaperMaxHoldingReached(
	position: PaperPosition,
	maxHoldingMs: number | undefined,
	nowMs: number,
): boolean {
	if (!maxHoldingMs || maxHoldingMs <= 0) return false;
	const openedAtMs = Date.parse(position.openedAt);
	return Number.isFinite(openedAtMs) && nowMs - openedAtMs >= maxHoldingMs;
}

function toPosition(row: PaperPositionRow): PaperPosition {
	const assetClass = normalizeAssetClass(row.asset_class);
	const quantity = safeNumber(row.quantity, 0);
	const multiplier = safePositive(row.multiplier, 1);
	return {
		id: row.id,
		symbol: row.symbol,
		side: row.side === "short" ? "short" : "long",
		assetClass,
		instrumentId: row.instrument_id || undefined,
		venue: row.venue || undefined,
		underlyingSymbol: row.underlying_symbol || undefined,
		quantity: quantity > 0 ? quantity : undefined,
		multiplier,
		entryPrice: safeNumber(row.entry_price, 0),
		currentPrice: safeNumber(row.current_price, 0),
		amountUsdt: safeNumber(row.amount_usdt, 0),
		marginUsed: safeNumber(row.margin_used, 0),
		notionalUsdt: safeNumber(row.notional_usdt, 0),
		leverage: safeNumber(row.leverage, 1),
		openedAt: row.opened_at,
		source: row.source,
		strategy: row.strategy,
		route: row.route || undefined,
		grade: row.grade || undefined,
		unrealizedPnl: safeNumber(row.unrealized_pnl, 0),
		unrealizedPnlPct: safeNumber(row.unrealized_pnl_pct, 0),
		openFee: safeNumber(row.open_fee, 0),
		metadata: decodeJson(row.metadata_json),
	};
}

function toTrade(row: PaperTradeRow): PaperTrade {
	const quantity = safeNumber(row.quantity, 0);
	return {
		id: row.id,
		timestamp: row.timestamp,
		symbol: row.symbol,
		side: row.side === "short" ? "short" : "long",
		type: row.type === "close" ? "close" : "open",
		assetClass: normalizeAssetClass(row.asset_class),
		instrumentId: row.instrument_id || undefined,
		venue: row.venue || undefined,
		underlyingSymbol: row.underlying_symbol || undefined,
		quantity: quantity > 0 ? quantity : undefined,
		multiplier: safePositive(row.multiplier, 1),
		price: safeNumber(row.price, 0),
		amountUsdt: safeNumber(row.amount_usdt, 0),
		pnl:
			row.pnl === null || row.pnl === undefined
				? undefined
				: safeNumber(row.pnl, 0),
		fee:
			row.fee === null || row.fee === undefined
				? undefined
				: safeNumber(row.fee, 0),
		source: row.source,
		strategy: row.strategy,
		route: row.route || undefined,
		grade: row.grade || undefined,
		priceSource: row.price_source || undefined,
		metadata: decodeJson(row.metadata_json),
	};
}

async function getAccountRows(): Promise<PaperAccountRow[]> {
	const rows = await dbClient.execute({
		sql: "SELECT * FROM paper_accounts ORDER BY id ASC",
		args: [],
	});
	if (rows.rows.length === 0) {
		await seedDefaultAccounts(1000, false);
		const seeded = await dbClient.execute({
			sql: "SELECT * FROM paper_accounts ORDER BY id ASC",
			args: [],
		});
		return seeded.rows as unknown as PaperAccountRow[];
	}
	return rows.rows as unknown as PaperAccountRow[];
}

async function getPositionRows(): Promise<PaperPositionRow[]> {
	const rows = await dbClient.execute({
		sql: "SELECT * FROM paper_positions ORDER BY opened_at DESC, id DESC",
		args: [],
	});
	return rows.rows as unknown as PaperPositionRow[];
}

export async function getPaperTradingState(
	options: PaperTradingStateOptions = {},
): Promise<PaperState> {
	await ensurePaperTradingStorage();
	const accounts = await getAccountRows();
	const positions = (await getPositionRows()).map(toPosition);
	const positionByStrategy = new Map<
		string,
		{ marginUsed: number; unrealizedPnl: number; positions: number }
	>();
	for (const position of positions) {
		const key = position.strategy || "balanced";
		const item = positionByStrategy.get(key) || {
			marginUsed: 0,
			unrealizedPnl: 0,
			positions: 0,
		};
		item.marginUsed += safeNumber(position.marginUsed, 0);
		item.unrealizedPnl += safeNumber(position.unrealizedPnl, 0);
		item.positions += 1;
		positionByStrategy.set(key, item);
	}

	const strategyTradeCounts = new Map<string, number>();
	const tradeCounts = await dbClient.execute({
		sql: "SELECT strategy, COUNT(*) AS count FROM paper_trades GROUP BY strategy",
		args: [],
	});
	for (const row of tradeCounts.rows as unknown as Array<{
		strategy?: unknown;
		count?: unknown;
	}>) {
		strategyTradeCounts.set(
			String(row.strategy || "balanced"),
			safeNumber(row.count, 0),
		);
	}

	const strategies = accounts.map((account) => {
		const stats = positionByStrategy.get(account.name) || {
			marginUsed: 0,
			unrealizedPnl: 0,
			positions: 0,
		};
		const balance = safeNumber(account.balance, 0);
		const initialBalance = safeNumber(account.initial_balance, 0);
		const equity = balance + stats.unrealizedPnl;
		return {
			name: account.name,
			balance,
			initialBalance,
			positionSizePct: safeNumber(account.position_size_pct, 0.1),
			takeProfitPct: safeNumber(account.take_profit_pct, 0.03),
			stopLossPct: safeNumber(account.stop_loss_pct, 0.02),
			minGrade: safeGrade(account.min_grade),
			leverage: safeNumber(account.leverage, 1),
			equity,
			availableBalance: balance - stats.marginUsed,
			marginUsed: stats.marginUsed,
			unrealizedPnl: stats.unrealizedPnl,
			realizedPnl: balance - initialBalance,
			positions: stats.positions,
			trades: strategyTradeCounts.get(account.name) || 0,
		} satisfies PaperStrategy;
	});

	const tradeFilter = buildTradeWhere(options);
	const totalRow = await dbClient.execute({
		sql: `SELECT COUNT(*) AS count FROM paper_trades ${tradeFilter.where}`,
		args: tradeFilter.args,
	});
	const totalCountRow = totalRow.rows[0] as UnknownRecord | undefined;
	const tradesTotal = safeNumber(totalCountRow?.count, 0);
	const tradesLimit = Math.max(
		0,
		Math.min(1000, Math.floor(safeNumber(options.tradesLimit, 200))),
	);
	const tradesOffset = Math.max(
		0,
		Math.floor(safeNumber(options.tradesOffset, 0)),
	);
	let trades: PaperTrade[] = [];
	if (tradesLimit > 0) {
		const tradeRows = await dbClient.execute({
			sql: `SELECT * FROM paper_trades ${tradeFilter.where} ORDER BY timestamp DESC, id DESC LIMIT ? OFFSET ?`,
			args: [...tradeFilter.args, tradesLimit, tradesOffset],
		});
		trades = (tradeRows.rows as unknown as PaperTradeRow[]).map(toTrade);
	}

	const sourceRows = await dbClient.execute({
		sql: "SELECT COALESCE(route, source, 'unknown') AS source_key, COUNT(*) AS count FROM paper_trades WHERE type = 'open' GROUP BY COALESCE(route, source, 'unknown')",
		args: [],
	});
	const sourceBreakdown: Record<string, number> = {};
	for (const row of sourceRows.rows as unknown as Array<{
		source_key?: unknown;
		count?: unknown;
	}>) {
		sourceBreakdown[String(row.source_key || "unknown")] = safeNumber(
			row.count,
			0,
		);
	}
	const sourceBreakdownItems = buildSourceBreakdownItems(sourceBreakdown);

	const balance = strategies.reduce(
		(sum, strategy) => sum + safeNumber(strategy.balance, 0),
		0,
	);
	const initialBalance = strategies.reduce(
		(sum, strategy) => sum + safeNumber(strategy.initialBalance, 0),
		0,
	);
	const marginUsed = strategies.reduce(
		(sum, strategy) => sum + safeNumber(strategy.marginUsed, 0),
		0,
	);
	const unrealizedPnl = strategies.reduce(
		(sum, strategy) => sum + safeNumber(strategy.unrealizedPnl, 0),
		0,
	);
	const enabled = accounts.some(
		(account) => safeNumber(account.enabled, 0) === 1,
	);
	const closedTradeRows = await dbClient.execute({
		sql: "SELECT * FROM paper_trades WHERE type = 'close' ORDER BY timestamp ASC, id ASC",
		args: [],
	});
	const performance = buildPaperTradingPerformance({
		trades: (closedTradeRows.rows as unknown as PaperTradeRow[]).map(toTrade),
		balance,
		initialBalance,
		openPositions: positions.length,
	});
	return {
		enabled,
		balance,
		initialBalance,
		equity: balance + unrealizedPnl,
		availableBalance: balance - marginUsed,
		marginUsed,
		unrealizedPnl,
		strategies,
		positions,
		trades,
		tradesTotal,
		sourceBreakdown,
		sourceBreakdownItems,
		performance,
		closedLoopScope: CLOSED_LOOP_SCOPE,
		updatedAt: accounts.reduce(
			(latest, account) =>
				String(account.updated_at || latest) > latest
					? String(account.updated_at)
					: latest,
			"",
		),
	};
}

export async function getPaperTradingClosedPerformanceSamples(
	limit = 500,
): Promise<PaperClosedPerformanceSample[]> {
	await ensurePaperTradingStorage();
	const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
	const rows = await dbClient.execute({
		sql: "SELECT * FROM paper_trades WHERE type = 'close' ORDER BY timestamp DESC, id DESC LIMIT ?",
		args: [safeLimit],
	});
	return (rows.rows as unknown as PaperTradeRow[])
		.map(toTrade)
		.reverse()
		.map((trade) => ({
			symbol: trade.symbol,
			side: trade.side,
			riskProfile: String(trade.metadata?.riskProfile || "unknown"),
			netPnl: calculatePaperCloseTradePnl(trade).netPnl,
			timestamp: trade.timestamp,
		}));
}

export async function getPaperTradingTrades(
	options: PaperTradingTradePageOptions = {},
) {
	const pageSize = Math.max(
		1,
		Math.min(100, Math.floor(safeNumber(options.pageSize, 20))),
	);
	const page = Math.max(1, Math.floor(safeNumber(options.page, 1)));
	const state = await getPaperTradingState({
		tradesLimit: pageSize,
		tradesOffset: (page - 1) * pageSize,
		strategy: options.strategy,
		symbol: options.symbol,
	});
	return {
		trades: state.trades,
		total: state.tradesTotal || 0,
		page,
		pageSize,
	};
}

export async function savePaperTradingState(state: PaperState): Promise<void> {
	await ensurePaperTradingStorage();
	await resetPaperTrading(state.initialBalance || state.balance || 1000);
	await configurePaperTrading({ enabled: state.enabled });
}

export async function configurePaperTrading(input: {
	enabled?: boolean;
	balance?: number;
	resetInitial?: boolean;
}): Promise<PaperState> {
	return enqueueStateMutation(async () => {
		await ensurePaperTradingStorage();
		if (input.resetInitial && safeNumber(input.balance, 0) > 0) {
			const initial = safePositive(input.balance, 1000);
			await dbClient.execute({ sql: "DELETE FROM paper_positions", args: [] });
			await dbClient.execute({ sql: "DELETE FROM paper_trades", args: [] });
			await dbClient.execute({ sql: "DELETE FROM paper_events", args: [] });
			await dbClient.execute({ sql: "DELETE FROM paper_accounts", args: [] });
			await seedDefaultAccounts(initial, false);
			await insertPaperEvent({
				eventType: "paper_reset",
				reason: `重置影子账户为 ${initial} USDT`,
				metadata: { balance: initial, via: "configurePaperTrading" },
			});
			return getPaperTradingState();
		}
		const now = new Date().toISOString();
		if (input.enabled !== undefined) {
			await dbClient.execute({
				sql: "UPDATE paper_accounts SET enabled = ?, updated_at = ?",
				args: [input.enabled ? 1 : 0, now],
			});
			await insertPaperEvent({
				eventType: input.enabled ? "paper_enabled" : "paper_disabled",
				reason: input.enabled ? "启用影子账户" : "关闭影子账户",
			});
		}
		return getPaperTradingState();
	});
}

export async function resetPaperTrading(
	balanceInput = 1000,
): Promise<PaperState> {
	return enqueueStateMutation(async () => {
		await ensurePaperTradingStorage();
		const initial = safePositive(balanceInput, 1000);
		await dbClient.execute({ sql: "DELETE FROM paper_positions", args: [] });
		await dbClient.execute({ sql: "DELETE FROM paper_trades", args: [] });
		await dbClient.execute({ sql: "DELETE FROM paper_events", args: [] });
		await dbClient.execute({ sql: "DELETE FROM paper_accounts", args: [] });
		await seedDefaultAccounts(initial, false);
		await insertPaperEvent({
			eventType: "paper_reset",
			reason: `重置影子账户为 ${initial} USDT`,
			metadata: { balance: initial },
		});
		return getPaperTradingState();
	});
}

async function fetchLatestPricesForSymbols(
	symbols: string[],
	provenance?: Record<string,unknown>,
): Promise<Record<string, number>> {
	let exchangeClient: ReturnType<typeof createExchangeClient> | null = null;
	const xstocksClient = await XStocksClient.create().catch(() => null);
	const prices: Record<string, number> = {};
	await Promise.all(
		symbols.map(async (symbol) => {
			const base = normalizeSymbol(symbol);
			if (!base) return;
			if (base.endsWith("x")) {
				if (!xstocksClient) return;
				try {
					const quote = await xstocksClient.getQuote(base);
					if (Number.isFinite(quote.price) && quote.price > 0) {
						prices[base] = quote.price;
					}
				} catch (error) {
					logger.warn(
						`xStocks 影子账户获取 ${base} 最新价格失败: ${
							error instanceof Error ? error.message : String(error)
						}`,
					);
				}
				return;
			}
			try {
				exchangeClient = exchangeClient || createExchangeClient();
				const captured = provenance
					? await captureReadProvenance(() => exchangeClient!.getFuturesTicker(`${base}_USDT`))
					: undefined;
				const ticker = captured ? captured.value : await exchangeClient.getFuturesTicker(`${base}_USDT`);
				if (provenance && captured) provenance[base] = captured.provenance;
				const price = Number.parseFloat(ticker.last || ticker.markPrice || "0");
				if (Number.isFinite(price) && price > 0) prices[base] = price;
			} catch (error) {
				logger.warn(
					`影子账户获取 ${base} 最新价格失败: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}),
	);
	return prices;
}

function calculatePaperPositionPnl(
	position: PaperPosition,
	price: number,
): { pnlPct: number; pnl: number; closeNotionalUsdt: number } {
	const entryPrice = safePositive(position.entryPrice, 0);
	if (entryPrice <= 0 || price <= 0) {
		return { pnlPct: 0, pnl: 0, closeNotionalUsdt: 0 };
	}
	if (isTokenizedEquityPosition(position)) {
		const multiplier = safePositive(position.multiplier, 1);
		const quantity = safePositive(
			position.quantity,
			safePositive(position.amountUsdt, 0) / (entryPrice * multiplier),
		);
		const costBasis = quantity * entryPrice * multiplier;
		const currentValue = quantity * price * multiplier;
		const pnl = currentValue - costBasis;
		return {
			pnlPct: costBasis > 0 ? pnl / costBasis : 0,
			pnl,
			closeNotionalUsdt: currentValue,
		};
	}
	const direction = position.side === "long" ? 1 : -1;
	const pnlPct =
		((price - entryPrice) / entryPrice) *
		direction *
		safePositive(position.leverage, 1);
	const pnl = safeNumber(position.marginUsed, 0) * pnlPct;
	return {
		pnlPct,
		pnl,
		closeNotionalUsdt: safeNumber(position.notionalUsdt, 0) * price / entryPrice,
	};
}

type PaperPnlTelemetry = ReturnType<typeof calculatePaperPositionPnl> & {
	openFee: number;
	closeFee: number;
	roundTripFee: number;
	netPnlAfterFees: number;
	feeCoverPnlPct: number;
	mfePnl: number;
	mfePnlPct: number;
	maePnl: number;
	maePnlPct: number;
	lastPnl: number;
	lastPnlPct: number;
	lastNetPnlAfterFees: number;
};

function buildPaperPnlTelemetry(
	position: PaperPosition,
	price: number,
	feeRate: number,
): PaperPnlTelemetry {
	const pnlData = calculatePaperPositionPnl(position, price);
	const metadata = position.metadata || {};
	const openFee = Math.max(0, safeNumber(position.openFee, 0));
	const closeFee = Math.max(0, pnlData.closeNotionalUsdt * Math.max(0, feeRate));
	const roundTripFee = openFee + closeFee;
	const marginUsed = safePositive(position.marginUsed, safePositive(position.amountUsdt, 1));
	const netPnlAfterFees = pnlData.pnl - closeFee - openFee;
	const previousMfePnl = Math.max(0, safeNumber(metadata.mfePnl, 0));
	const previousMfePnlPct = Math.max(0, safeNumber(metadata.mfePnlPct, 0));
	const previousMaePnl = Math.max(0, safeNumber(metadata.maePnl, 0));
	const previousMaePnlPct = Math.max(0, safeNumber(metadata.maePnlPct, 0));
	return {
		...pnlData,
		openFee,
		closeFee,
		roundTripFee,
		netPnlAfterFees,
		feeCoverPnlPct: marginUsed > 0 ? roundTripFee / marginUsed : 0,
		mfePnl: Math.max(previousMfePnl, pnlData.pnl),
		mfePnlPct: Math.max(previousMfePnlPct, pnlData.pnlPct),
		maePnl: Math.max(previousMaePnl, Math.max(0, -pnlData.pnl)),
		maePnlPct: Math.max(previousMaePnlPct, Math.max(0, -pnlData.pnlPct)),
		lastPnl: pnlData.pnl,
		lastPnlPct: pnlData.pnlPct,
		lastNetPnlAfterFees: netPnlAfterFees,
	};
}

function mergePaperPnlTelemetryMetadata(
	position: PaperPosition,
	telemetry: PaperPnlTelemetry,
): Record<string, unknown> {
	return {
		...(position.metadata || {}),
		mfePnl: telemetry.mfePnl,
		mfePnlPct: telemetry.mfePnlPct,
		maePnl: telemetry.maePnl,
		maePnlPct: telemetry.maePnlPct,
		lastPnl: telemetry.lastPnl,
		lastPnlPct: telemetry.lastPnlPct,
		lastNetPnlAfterFees: telemetry.lastNetPnlAfterFees,
		openFee: telemetry.openFee,
		closeFeeEstimate: telemetry.closeFee,
		roundTripFee: telemetry.roundTripFee,
		feeCoverPnlPct: telemetry.feeCoverPnlPct,
	};
}

function isPaperMomentumStale(
	position: PaperPosition,
	policy: PaperExitPolicy,
	telemetry: PaperPnlTelemetry,
	nowMs: number,
): boolean {
	if (!policy.staleMomentumMs || policy.staleMomentumMs <= 0) return false;
	const openedAtMs = Date.parse(position.openedAt);
	if (!Number.isFinite(openedAtMs) || nowMs - openedAtMs < policy.staleMomentumMs)
		return false;
	const minContinuationPnlPct = Math.max(0.0015, telemetry.feeCoverPnlPct);
	return telemetry.pnlPct < minContinuationPnlPct;
}

function isPaperFeeCoverTriggered(
	position: PaperPosition,
	policy: PaperExitPolicy,
	telemetry: PaperPnlTelemetry,
): boolean {
	if (!policy.feeCoverSource || position.route !== SCALP_QUANT_PAPER_ROUTE)
		return false;
	if (telemetry.feeCoverPnlPct <= 0) return false;
	if (telemetry.mfePnlPct + 1e-9 < telemetry.feeCoverPnlPct) return false;
	if (telemetry.netPnlAfterFees < -1e-9) return false;
	if (
		telemetry.pnlPct >
		telemetry.feeCoverPnlPct + SCALP_FEE_COVER_RETRACE_BUFFER_PCT
	)
		return false;
	return true;
}

async function closePositionRow(
	position: PaperPosition,
	price: number,
	input: {
		source: string;
		priceSource: string;
		closeReason?: string;
		feeRate: number;
		slippageBps?: number;
		telemetry?: PaperPnlTelemetry;
		metadata?: Record<string, unknown>;
	},
): Promise<void> {
	const entryPrice = safePositive(position.entryPrice, 0);
	if (entryPrice <= 0 || price <= 0) return;
	const isScalpQuant = position.route === SCALP_QUANT_PAPER_ROUTE;
	const slippageBps = isScalpQuant
		? Math.max(0, input.slippageBps ?? (await getPaperSlippageBps()))
		: 0;
	const execution = isScalpQuant
		? applyPaperExecutionFriction({
			rawPrice: price,
			spreadBps: readFiniteMetadataNumber(position.metadata, "spreadBps"),
			slippageBps,
			side: position.side,
			action: "close",
		})
		: {
			rawPrice: price,
			executionPrice: price,
			spreadBps: 0,
			slippageBps: 0,
			marketDataComplete: true,
		};
	const telemetry =
		isScalpQuant
			? buildPaperPnlTelemetry(position, execution.executionPrice, input.feeRate)
			: input.telemetry || buildPaperPnlTelemetry(position, price, input.feeRate);
	const { pnl, closeNotionalUsdt } = telemetry;
	const closeFee = telemetry.closeFee;
	const realizedPnl = pnl - closeFee;
	const now = new Date().toISOString();
	const closeReason = input.closeReason || input.source;
	const closeMetadata = {
		...mergePaperPnlTelemetryMetadata(position, telemetry),
		...(input.metadata || {}),
		...(isScalpQuant
			? buildScalpPaperExecutionMetadata({
				metadata: position.metadata,
				rawPrice: execution.rawPrice,
				executionPrice: execution.executionPrice,
				spreadBps: execution.spreadBps,
				slippageBps: execution.slippageBps,
				spreadComplete: execution.marketDataComplete,
			})
			: {}),
		closeReason,
		price: execution.executionPrice,
		priceSource: input.priceSource,
		realizedPnl,
		closeNotionalUsdt,
	};
	await dbClient.execute({
		sql: "UPDATE paper_accounts SET balance = balance + ?, updated_at = ? WHERE name = ?",
		args: [realizedPnl, now, position.strategy || "balanced"],
	});
	await dbClient.execute({
		sql: "DELETE FROM paper_positions WHERE id = ?",
		args: [position.id || 0],
	});
	await dbClient.execute({
		sql: `INSERT INTO paper_trades
		      (timestamp, symbol, side, type, asset_class, instrument_id, venue, underlying_symbol, quantity, multiplier, price, amount_usdt, pnl, fee, source, route, strategy, grade, price_source, metadata_json)
		      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		args: [
			now,
			position.symbol,
			position.side,
			"close",
			position.assetClass || "crypto_perp",
			position.instrumentId || null,
			position.venue || null,
			position.underlyingSymbol || null,
			position.quantity || null,
			position.multiplier || 1,
			execution.executionPrice,
			position.marginUsed,
			realizedPnl,
			closeFee,
			input.source,
			position.route || input.source,
			position.strategy || "balanced",
			position.grade || null,
			input.priceSource,
			encodeJson(closeMetadata),
		],
	});
	await insertPaperEvent({
		eventType: "position_closed",
		symbol: position.symbol,
		strategy: position.strategy,
		source: input.source,
		route: position.route,
		reason: closeReason,
		metadata: closeMetadata,
	});
	if(position.route === "llm_forwarded" && typeof position.metadata?.signalId === "string") {
		paperPriceTrace()?.close({id:paperTraceId(position.metadata.signalId,position.strategy||"balanced",position.openedAt),
			at:Date.parse(now),price:execution.executionPrice,reason:input.source,netPnl:realizedPnl-telemetry.openFee});
	}
}

export async function closeAllPaperPositions(
	source = "paper_kill_switch",
): Promise<PaperState> {
	return enqueueStateMutation(async () => {
		await ensurePaperTradingStorage();
		const state = await getPaperTradingState({ tradesLimit: 0 });
		if (state.positions.length === 0) return state;
		const feeRate = await getPaperFeeRate();
		const latestPrices = await fetchLatestPricesForSymbols(
			Array.from(new Set(state.positions.map((position) => position.symbol))),
		);
		for (const position of state.positions) {
			const price = safePositive(
				latestPrices[position.symbol],
				safePositive(position.currentPrice || position.entryPrice, 0),
			);
			const priceSource = latestPrices[position.symbol]
				? "exchange_ticker"
				: "stored_price";
			await closePositionRow(position, price, {
				source,
				priceSource,
				closeReason: source,
				feeRate,
			});
		}
		return getPaperTradingState();
	});
}

export async function updatePaperTradingPrices(
	prices: Record<string, number>,
	priceSource = "manual_tick",
	scalpFifteenMinuteContexts: Record<
		string,
		ScalpFifteenMinuteExitContext | undefined
	> = {},
	priceProvenance: Record<string,unknown> = {},
): Promise<void> {
	return enqueueStateMutation(async () => {
		await ensurePaperTradingStorage();
		const state = await getPaperTradingState({ tradesLimit: 0 });
		const trace = paperPriceTrace();
		const traceFeeRate = trace && state.enabled ? await getPaperFeeRate() : undefined;
		if(trace && state.enabled){
			const policies:Record<string,{takeProfitRoi:number;stopLossRoi:number;feeRate:number}>={};
			for(const position of state.positions){
				if(position.route!=="llm_forwarded"||typeof position.metadata?.signalId!=="string")continue;
				const policy=resolvePaperExitPolicy(position,state.strategies.find(s=>s.name===position.strategy));
				policies[paperTraceId(position.metadata.signalId,position.strategy||"balanced",position.openedAt)]={
					takeProfitRoi:policy.takeProfitPct,stopLossRoi:policy.stopLossPct,feeRate:traceFeeRate!};
			}
			trace.frame({at:Date.now(),prices:Object.fromEntries(Object.entries(prices || {}).map(([s,p])=>[normalizeSymbol(s),p])),
				source:priceSource,provenance:priceProvenance,policies,feeRate:traceFeeRate!});
		}
		if (
			(!state.enabled && !state.positions.some(isTokenizedEquityPosition)) ||
			state.positions.length === 0
		) return;
		const normalizedPrices: Record<string, number> = {};
		for (const [rawSymbol, rawPrice] of Object.entries(prices || {})) {
			const symbol = normalizeSymbol(rawSymbol);
			const price = safeNumber(rawPrice, 0);
			if (symbol && price > 0) normalizedPrices[symbol] = price;
		}
		if (Object.keys(normalizedPrices).length === 0) return;
		const strategyMap = new Map(
			state.strategies.map((strategy) => [strategy.name, strategy]),
		);
		const feeRate = traceFeeRate ?? await getPaperFeeRate();
		const now = new Date().toISOString();
		const nowMs = Date.now();
		for (const position of state.positions) {
			const price = normalizedPrices[position.symbol];
			if (!Number.isFinite(price) || price <= 0) continue;
			const strategy = strategyMap.get(position.strategy || "balanced");
			const exitPolicy = resolvePaperExitPolicy(position, strategy);
			const telemetry = buildPaperPnlTelemetry(position, price, feeRate);
			const metadata = mergePaperPnlTelemetryMetadata(position, telemetry);
			const hitTakeProfit = telemetry.pnlPct >= exitPolicy.takeProfitPct;
			const hitStopLoss = telemetry.pnlPct <= -exitPolicy.stopLossPct;
			const fifteenMinuteExit = evaluateScalpFifteenMinuteExitTrigger({
				side: position.side,
				openedAtMs: Date.parse(position.openedAt),
				nowMs,
				context: scalpFifteenMinuteContexts[position.symbol],
			});
			const hitFifteenMinuteReversal =
				!hitTakeProfit &&
				!hitStopLoss &&
				position.route === SCALP_QUANT_PAPER_ROUTE &&
				fifteenMinuteExit.triggered;
			const hitFeeCover =
				!hitTakeProfit &&
				!hitStopLoss &&
				!hitFifteenMinuteReversal &&
				isPaperFeeCoverTriggered(position, exitPolicy, telemetry);
			const hitMomentumStale =
				!hitTakeProfit &&
				!hitStopLoss &&
				!hitFifteenMinuteReversal &&
				!hitFeeCover &&
				position.route === SCALP_QUANT_PAPER_ROUTE &&
				isPaperMomentumStale(position, exitPolicy, telemetry, nowMs);
			const hitMaxHolding = isPaperMaxHoldingReached(
				position,
				exitPolicy.maxHoldingMs,
				nowMs,
			);
			if (
				!isTokenizedEquityPosition(position) &&
				(hitTakeProfit ||
					hitStopLoss ||
					hitFifteenMinuteReversal ||
					hitFeeCover ||
					hitMomentumStale ||
					hitMaxHolding)
			) {
				const source = hitTakeProfit
					? exitPolicy.takeProfitSource
					: hitStopLoss
						? exitPolicy.stopLossSource
						: hitFifteenMinuteReversal
							? "scalp_paper_15m_reversal"
							: hitFeeCover
								? exitPolicy.feeCoverSource || "scalp_paper_fee_cover"
								: hitMomentumStale
									? exitPolicy.staleMomentumSource ||
										"scalp_paper_momentum_stale"
									: exitPolicy.maxHoldingSource || "paper_max_holding";
				await closePositionRow(position, price, {
					source,
					priceSource,
					closeReason: hitTakeProfit
						? exitPolicy.takeProfitReason
						: hitStopLoss
							? exitPolicy.stopLossReason
							: hitFifteenMinuteReversal
								? "短线paper在15m收盘后出现反向结构"
								: hitFeeCover
									? exitPolicy.feeCoverReason ||
										"短线paper浮盈覆盖手续费后回落到保本线"
									: hitMomentumStale
										? exitPolicy.staleMomentumReason ||
											"短线paper入场后无动量延续提前退出"
										: exitPolicy.maxHoldingReason || "影子最长持仓到期",
					feeRate,
					telemetry,
					metadata: position.route === "llm_forwarded" ? {
						...metadata,
						exitEconomics: describePaperSignalEconomics({side:position.side,
							margin:position.marginUsed,leverage:position.leverage,feeRate,
							takeProfitRoi:exitPolicy.takeProfitPct,stopLossRoi:exitPolicy.stopLossPct,
							observedAt:now,accountLeverage:strategy?.leverage,
							accountPositionSizePct:strategy?.positionSizePct}),
					} : metadata,
				});
				continue;
			}
			await dbClient.execute({
				sql: "UPDATE paper_positions SET current_price = ?, unrealized_pnl = ?, unrealized_pnl_pct = ?, metadata_json = ?, updated_at = ? WHERE id = ?",
				args: [
					price,
					telemetry.pnl,
					telemetry.pnlPct,
					encodeJson(metadata),
					now,
					position.id || 0,
				],
			});
		}
	});
}

export type PaperSignalAdmission = {
	openedStrategies: string[];
	reason: "opened" | "already_opened" | "invalid_signal" | "account_disabled" | "grade_below_minimum" | "symbol_already_open" | "insufficient_available_balance";
};

export async function simulatePaperSignal(input: {
	symbol: string;
	side: "long" | "short" | "";
	price?: number;
	source: string;
	grade?: string;
	route?: string;
	rankScore?: number;
	reason?: string;
	plannedLeverage?: number;
	plannedAmountUsdt?: number;
	metadata?: Record<string, unknown>;
}): Promise<PaperSignalAdmission> {
	const symbol = normalizeSymbol(input.symbol);
	const side =
		input.side === "long" || input.side === "short" ? input.side : "";
	const price = safeNumber(input.price, 0);
	if (!symbol || !side || !Number.isFinite(price) || price <= 0)
		return { openedStrategies: [], reason: "invalid_signal" };
	return enqueueStateMutation(async () => {
		await ensurePaperTradingStorage();
		const feeRate = await getPaperFeeRate();
		const isScalpQuant = input.route === SCALP_QUANT_PAPER_ROUTE;
		const slippageBps = isScalpQuant ? await getPaperSlippageBps() : 0;
		const execution = isScalpQuant
			? applyPaperExecutionFriction({
				rawPrice: price,
				spreadBps: readFiniteMetadataNumber(input.metadata, "spreadBps"),
				slippageBps,
				side,
				action: "open",
			})
			: {
				rawPrice: price,
				executionPrice: price,
				spreadBps: 0,
				slippageBps: 0,
				marketDataComplete: true,
			};
		const grade = String(input.grade || "A").toUpperCase();
		const timestamp = new Date().toISOString();
		const receiptSignalId = typeof input.metadata?.signalId === "string" ? input.metadata.signalId.trim() : "";
		const openedStrategies: string[] = [];
		const traces: Array<Parameters<NonNullable<ReturnType<typeof paperPriceTrace>>["open"]>[0]> = [];
		let hadDuplicate = false;
		let hadInsufficientBalance = false;
		const tx = await dbClient.transaction("write");
		try {
			if (receiptSignalId) {
				const prior = await tx.execute({
				  sql: `SELECT DISTINCT strategy FROM paper_trades
				        WHERE type='open' AND symbol=? AND side=? AND source=? AND route=?
				          AND json_extract(CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END, '$.signalId')=?
				        ORDER BY strategy`,
				  args: [symbol, side, input.source, input.route || input.source, receiptSignalId],
				});
				if (prior.rows.length) return {
				  openedStrategies: prior.rows.map(row => String(row.strategy)), reason: "already_opened",
				};
			}
			const { rows } = await tx.execute({
				sql: `SELECT a.*, COALESCE(SUM(p.margin_used), 0) AS reserved_margin,
					MAX(CASE WHEN p.symbol = ? THEN 1 ELSE 0 END) AS same_symbol
					FROM paper_accounts a LEFT JOIN paper_positions p ON p.strategy = a.name
					WHERE a.enabled = 1 GROUP BY a.id ORDER BY a.id ASC`,
				args: [symbol],
			});
			if (!rows.length) return { openedStrategies, reason: "account_disabled" };
			for (const strategy of rows) {
				if ((gradeWeight[grade] || 0) < gradeWeight[safeGrade(strategy.min_grade)]) continue;
				if (Number(strategy.same_symbol) === 1) {
					hadDuplicate = true;
					continue;
				}
				const balance = safeNumber(strategy.balance, 0);
				const availableBalance = balance - safeNumber(strategy.reserved_margin, 0);
				const name = String(strategy.name);
				const leverage = safePositive(
					input.plannedLeverage,
					safePositive(strategy.leverage, 1),
				);
				const plannedAmount = safeNumber(input.plannedAmountUsdt, 0);
				const amountUsdt =
					plannedAmount > 0
						? plannedAmount
						: Math.max(10, balance * safeNumber(strategy.position_size_pct, 0.1));
				const notionalUsdt = amountUsdt * leverage;
				const openFee = notionalUsdt * feeRate;
				if (!Number.isFinite(openFee) || availableBalance < amountUsdt + openFee) {
					hadInsufficientBalance = true;
					await insertPaperEvent({
						eventType: "open_skipped_insufficient_balance",
						symbol,
						strategy: name,
						source: input.source,
						route: input.route,
						reason: "影子策略可用余额不足",
						metadata: { amountUsdt, openFee, balance, availableBalance },
					}, tx);
					continue;
				}
				const metadata = {
					...(input.metadata || {}),
				...(receiptSignalId && { signalId: receiptSignalId }),
					...(isScalpQuant
						? buildScalpPaperExecutionMetadata({
							metadata: input.metadata,
							rawPrice: execution.rawPrice,
							executionPrice: execution.executionPrice,
							spreadBps: execution.spreadBps,
							slippageBps: execution.slippageBps,
							spreadComplete: execution.marketDataComplete,
						})
						: {}),
					rankScore: input.rankScore,
					reason: input.reason,
					plannedLeverage: input.plannedLeverage,
					plannedAmountUsdt: input.plannedAmountUsdt,
					closedLoopScope: CLOSED_LOOP_SCOPE,
					...(input.route === "llm_forwarded" ? {
						entryEconomics: describePaperSignalEconomics({side,margin:amountUsdt,leverage,feeRate,
							takeProfitRoi:safeNumber(strategy.take_profit_pct, 0.03),stopLossRoi:safeNumber(strategy.stop_loss_pct, 0.02),
							observedAt:timestamp,accountLeverage:safePositive(strategy.leverage, 1),
							accountPositionSizePct:safeNumber(strategy.position_size_pct, 0.1)}),
					} : {}),
				};
				await tx.execute({
					sql: "UPDATE paper_accounts SET balance = balance - ?, updated_at = ? WHERE name = ?",
					args: [openFee, timestamp, name],
				});
				await tx.execute({
					sql: `INSERT INTO paper_positions
					      (symbol, side, strategy, entry_price, current_price, amount_usdt, margin_used, notional_usdt, leverage, opened_at, source, route, grade, unrealized_pnl, unrealized_pnl_pct, open_fee, metadata_json, updated_at)
					      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					args: [
						symbol,
						side,
						name,
						execution.executionPrice,
						execution.executionPrice,
						amountUsdt,
						amountUsdt,
						notionalUsdt,
						leverage,
						timestamp,
						input.source,
						input.route || input.source,
						grade,
						0,
						0,
						openFee,
						encodeJson(metadata),
						timestamp,
					],
				});
				await tx.execute({
					sql: `INSERT INTO paper_trades
					      (timestamp, symbol, side, type, price, amount_usdt, pnl, fee, source, route, strategy, grade, price_source, metadata_json)
					      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					args: [
						timestamp,
						symbol,
						side,
						"open",
						execution.executionPrice,
						amountUsdt,
						null,
						openFee,
						input.source,
						input.route || input.source,
						name,
						grade,
						isScalpQuant
							? "signal_trigger_with_friction"
							: "signal_trigger",
						encodeJson(metadata),
					],
				});
				await insertPaperEvent({
					eventType: "position_opened",
					symbol,
					strategy: name,
					source: input.source,
					route: input.route || input.source,
					reason: input.reason || "最终执行候选进入影子账户",
					metadata,
				}, tx);
				openedStrategies.push(name);
				if(input.route === "llm_forwarded" && typeof input.metadata?.signalId === "string"){
					traces.push({id:paperTraceId(input.metadata.signalId,name,timestamp),
						signalId:input.metadata.signalId,account:name,symbol,side,at:Date.parse(timestamp),
						entry:execution.executionPrice,margin:amountUsdt,leverage,feeRate,
						takeProfitRoi:safeNumber(strategy.take_profit_pct, 0.03),stopLossRoi:safeNumber(strategy.stop_loss_pct, 0.02)});
				}
			}
			await tx.commit();
		} finally {
			tx.close();
		}
		for (const trace of traces) {
			try { paperPriceTrace()?.open(trace); }
			catch (error) { logger.warn(`影子账户价格跟踪登记失败: ${String(error)}`); }
		}
		const reason = openedStrategies.length ? "opened" : hadInsufficientBalance ? "insufficient_available_balance"
			: hadDuplicate ? "symbol_already_open" : "grade_below_minimum";
		return { openedStrategies, reason };
	});
}

type TokenizedEquitySettings = {
	enabled: boolean;
	provider: string;
	mode: "paper" | "live";
	liveEnabled: boolean;
	derivativesEnabled: boolean;
	maxSymbolExposurePct: number;
	maxTotalExposurePct: number;
	proofMaxAgeHours: number;
	maxPriceDeviationPct: number;
	referenceProvider: string;
	referenceMaxAgeMinutes: number;
};

export type TokenizedEquityRiskResult = {
	allowed: boolean;
	reasons: string[];
	warnings: string[];
	settings: TokenizedEquitySettings;
	quote?: TokenizedEquityQuote;
	proof?: TokenizedEquityProofOfReserves;
	reference?: TokenizedEquityReferencePrice;
	xStockComparablePrice?: number;
	priceDeviationPct?: number;
	referenceAgeMinutes?: number;
	exposure: {
		symbolExposureUsdt: number;
		totalExposureUsdt: number;
		projectedSymbolExposurePct: number;
		projectedTotalExposurePct: number;
		accountEquityUsdt: number;
	};
};

async function getRuntimeBoolean(key: string, fallback: boolean): Promise<boolean> {
	const raw = await getRuntimeString(key, process.env[key] || String(fallback));
	const normalized = String(raw).trim().toLowerCase();
	if (["1", "true", "yes", "on", "enabled"].includes(normalized)) return true;
	if (["0", "false", "no", "off", "disabled"].includes(normalized)) return false;
	return fallback;
}

async function getTokenizedEquitySettings(): Promise<TokenizedEquitySettings> {
	const mode = String(
		await getRuntimeString(
			"TOKENIZED_EQUITY_MODE",
			process.env.TOKENIZED_EQUITY_MODE || "paper",
		),
	).toLowerCase();
	return {
		enabled: await getRuntimeBoolean("TOKENIZED_EQUITY_ENABLED", false),
		provider: String(
			await getRuntimeString(
				"TOKENIZED_EQUITY_PROVIDER",
				process.env.TOKENIZED_EQUITY_PROVIDER || "xstocks",
			),
		).toLowerCase(),
		mode: mode === "live" ? "live" : "paper",
		liveEnabled: await getRuntimeBoolean("TOKENIZED_EQUITY_LIVE_ENABLED", false),
		derivativesEnabled: await getRuntimeBoolean(
			"TOKENIZED_EQUITY_DERIVATIVES_ENABLED",
			false,
		),
		maxSymbolExposurePct: await getRuntimeNumber(
			"TOKENIZED_EQUITY_MAX_SYMBOL_EXPOSURE_PCT",
			Number.parseFloat(
				process.env.TOKENIZED_EQUITY_MAX_SYMBOL_EXPOSURE_PCT || "0.1",
			) || 0.1,
		),
		maxTotalExposurePct: await getRuntimeNumber(
			"TOKENIZED_EQUITY_MAX_TOTAL_EXPOSURE_PCT",
			Number.parseFloat(
				process.env.TOKENIZED_EQUITY_MAX_TOTAL_EXPOSURE_PCT || "0.4",
			) || 0.4,
		),
		proofMaxAgeHours: await getRuntimeNumber(
			"TOKENIZED_EQUITY_PROOF_MAX_AGE_HOURS",
			Number.parseFloat(process.env.TOKENIZED_EQUITY_PROOF_MAX_AGE_HOURS || "72") ||
				72,
		),
		maxPriceDeviationPct: await getRuntimeNumber(
			"TOKENIZED_EQUITY_MAX_PRICE_DEVIATION_PCT",
			Number.parseFloat(
				process.env.TOKENIZED_EQUITY_MAX_PRICE_DEVIATION_PCT || "0.05",
			) || 0.05,
		),
		referenceProvider: String(
			await getRuntimeString(
				"TOKENIZED_EQUITY_REFERENCE_PROVIDER",
				process.env.TOKENIZED_EQUITY_REFERENCE_PROVIDER || "stooq",
			),
		).toLowerCase(),
		referenceMaxAgeMinutes: await getReferenceMaxAgeMinutes(),
	};
}

function getTokenizedPositionValue(position: PaperPosition): number {
	const multiplier = safePositive(position.multiplier, 1);
	const price = safePositive(position.currentPrice || position.entryPrice, 0);
	const quantity = safePositive(
		position.quantity,
		safePositive(position.amountUsdt, 0) /
			(safePositive(position.entryPrice, 1) * multiplier),
	);
	return quantity * price * multiplier;
}

function getProofAgeHours(proof?: TokenizedEquityProofOfReserves): number {
	if (!proof?.timestamp) return Number.POSITIVE_INFINITY;
	const timestamp = Date.parse(proof.timestamp);
	if (!Number.isFinite(timestamp)) return Number.POSITIVE_INFINITY;
	return (Date.now() - timestamp) / 3_600_000;
}

export async function getTokenizedEquityRisk(input: {
	symbol: string;
	amountUsdt?: number;
	referencePrice?: number;
	reference?: TokenizedEquityReferencePrice;
	quote?: TokenizedEquityQuote;
	proof?: TokenizedEquityProofOfReserves;
	executionMode?: "manual" | "auto";
	requireFreshReference?: boolean;
}): Promise<TokenizedEquityRiskResult> {
	await ensurePaperTradingStorage();
	const settings = await getTokenizedEquitySettings();
	const symbol = normalizeTokenizedEquitySymbol(input.symbol);
	const amountUsdt = Math.max(0, safeNumber(input.amountUsdt, 0));
	const xstocks = await XStocksClient.create();
	const [quote, proof] = await Promise.all([
		input.quote ? Promise.resolve(input.quote) : xstocks.getQuote(symbol),
		input.proof
			? Promise.resolve(input.proof)
			: xstocks.getProofOfReserves(symbol).catch(() => ({
					symbol,
					status: "missing" as const,
				})),
	]);
	const state = await getPaperTradingState({ tradesLimit: 0 });
	const tokenizedPositions = state.positions.filter(isTokenizedEquityPosition);
	const symbolExposureUsdt = tokenizedPositions
		.filter((position) => position.symbol === symbol)
		.reduce((sum, position) => sum + getTokenizedPositionValue(position), 0);
	const totalExposureUsdt = tokenizedPositions.reduce(
		(sum, position) => sum + getTokenizedPositionValue(position),
		0,
	);
	const accountEquityUsdt = Math.max(1, safePositive(state.equity, state.initialBalance));
	const projectedSymbolExposurePct =
		(symbolExposureUsdt + amountUsdt) / accountEquityUsdt;
	const projectedTotalExposurePct =
		(totalExposureUsdt + amountUsdt) / accountEquityUsdt;
	const reasons: string[] = [];
	const warnings: string[] = [];
	const executionMode = input.executionMode || "manual";
	const requireFreshReference =
		input.requireFreshReference === true || executionMode === "auto";

	if (!isTokenizedStockModuleEnabled()) reasons.push("TOKENIZED_STOCK_MODULE_ENABLED 未启用");
	if (!settings.enabled) reasons.push("TOKENIZED_EQUITY_ENABLED 未启用");
	if (settings.provider !== "xstocks") {
		reasons.push(`不支持的代币化股票数据源: ${settings.provider}`);
	}
	if (settings.mode !== "paper") {
		reasons.push("第一版只允许 TOKENIZED_EQUITY_MODE=paper");
	}
	if (settings.liveEnabled) {
		reasons.push("第一版未实现真实下单，TOKENIZED_EQUITY_LIVE_ENABLED 必须为 false");
	}
	if (quote.price <= 0) reasons.push("xStocks 报价缺失或无效");
	if (quote.multiplier <= 0 || quote.multiplier > 1000) {
		reasons.push("xStocks multiplier 异常");
	}
	if (!proof || proof.status === "missing") {
		reasons.push("储备证明缺失，禁止新增影子仓位");
	} else {
		const proofAge = getProofAgeHours(proof);
		if (proofAge > settings.proofMaxAgeHours) {
			reasons.push("储备证明已过期，禁止新增影子仓位");
		}
		if (proof.status === "under_reserved" || (proof.reserveRatio || 0) < 1) {
			reasons.push("储备比例低于 1:1，禁止新增影子仓位");
		}
	}
	const underlyingSymbol = normalizeUnderlyingSymbol(
		String(quote.raw?.underlyingSymbol || symbol.replace(/x$/i, "")),
	);
	let reference = input.reference;
	const manualReferencePrice = safeNumber(input.referencePrice, 0);
	if (!reference && manualReferencePrice > 0) {
		reference = {
			underlyingSymbol,
			price: manualReferencePrice,
			currency: "USD",
			provider: "manual",
			marketSession: "unknown",
			stale: false,
			timestamp: new Date().toISOString(),
			ageMinutes: 0,
		};
	}
	if (!reference) {
		try {
			reference = await getStockReferencePrice(underlyingSymbol, {
				allowCached: true,
				maxAgeMinutes: settings.referenceMaxAgeMinutes,
				provider: settings.referenceProvider,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (requireFreshReference) {
				reasons.push(`底层参考价缺失或不可用: ${message}`);
			} else {
				warnings.push(`底层参考价缺失或不可用: ${message}`);
			}
		}
	}
	const xStockComparablePrice = quote.price * safePositive(quote.multiplier, 1);
	let priceDeviationPct: number | undefined;
	let referenceAgeMinutes: number | undefined;
	if (reference && reference.price > 0 && xStockComparablePrice > 0) {
		referenceAgeMinutes =
			reference.ageMinutes ??
			Math.max(0, (Date.now() - Date.parse(reference.timestamp)) / 60_000);
		if (reference.stale || referenceAgeMinutes > settings.referenceMaxAgeMinutes) {
			const message = "底层参考价已过期";
			if (requireFreshReference) reasons.push(message);
			else warnings.push(message);
		}
		priceDeviationPct =
			Math.abs(xStockComparablePrice - reference.price) / reference.price;
		if (priceDeviationPct > settings.maxPriceDeviationPct) {
			reasons.push("xStocks 报价与底层参考价偏离超过阈值");
		}
	} else if (!reference) {
		warnings.push("未取得底层参考价，价格偏离检查仅记录为待补充");
	}
	if (projectedSymbolExposurePct > settings.maxSymbolExposurePct) {
		reasons.push("单标的代币化股票敞口超过上限");
	}
	if (projectedTotalExposurePct > settings.maxTotalExposurePct) {
		reasons.push("代币化股票总敞口超过上限");
	}

	return {
		allowed: reasons.length === 0,
		reasons,
		warnings,
		settings,
		quote,
		proof,
		reference,
		xStockComparablePrice,
		priceDeviationPct,
		referenceAgeMinutes,
		exposure: {
			symbolExposureUsdt,
			totalExposureUsdt,
			projectedSymbolExposurePct,
			projectedTotalExposurePct,
			accountEquityUsdt,
		},
	};
}

export async function buyTokenizedEquityPaper(input: {
	symbol: string;
	amountUsdt: number;
	strategy?: string;
	source?: string;
	grade?: string;
	reason?: string;
	referencePrice?: number;
	auto?: boolean;
	idempotencyKey?: string;
	metadata?: Record<string, unknown>;
}): Promise<PaperState> {
	const symbol = normalizeTokenizedEquitySymbol(input.symbol);
	const amountUsdt = safePositive(input.amountUsdt, 0);
	if (!symbol || amountUsdt <= 0) {
		throw new Error("代币化股票影子买入需要有效 symbol 和 amountUsdt");
	}
	return enqueueStateMutation(async () => {
		await ensurePaperTradingStorage();
		const risk = await getTokenizedEquityRisk({
			symbol,
			amountUsdt,
			referencePrice: input.referencePrice,
			executionMode: input.auto ? "auto" : "manual",
			requireFreshReference: input.auto === true,
		});
		if (!risk.allowed) {
			throw new Error(`代币化股票影子买入被风控拒绝: ${risk.reasons.join("; ")}`);
		}
		const state = await getPaperTradingState({ tradesLimit: 0 });
		const strategyName = input.strategy || "balanced";
		const strategy =
			state.strategies.find((item) => item.name === strategyName) ||
			state.strategies[0];
		if (!strategy) throw new Error("影子账户策略不存在");
		if (strategy.availableBalance !== undefined && strategy.availableBalance < amountUsdt) {
			throw new Error("影子账户可用资金不足");
		}
		const quote = risk.quote;
		if (!quote || quote.price <= 0) throw new Error("xStocks 报价无效");
		const feeRate = await getPaperFeeRate();
		const openFee = amountUsdt * feeRate;
		if ((strategy.balance || 0) < amountUsdt + openFee) {
			throw new Error("影子账户余额不足以覆盖买入金额和手续费");
		}
		const multiplier = safePositive(quote.multiplier, 1);
		const quantity = amountUsdt / (quote.price * multiplier);
		const timestamp = new Date().toISOString();
		const metadata = {
			...(input.metadata || {}),
			assetClass: "tokenized_equity_spot",
			provider: quote.provider,
			reason: input.reason,
			riskWarnings: risk.warnings,
			proof: risk.proof,
			reference: risk.reference,
			priceDeviationPct: risk.priceDeviationPct,
			idempotencyKey: input.idempotencyKey,
		};
		if (input.idempotencyKey) {
			const duplicate = await dbClient.execute({
				sql: "SELECT COUNT(*) AS count FROM paper_trades WHERE symbol = ? AND strategy = ? AND asset_class = ? AND metadata_json LIKE ?",
				args: [
					symbol,
					strategy.name,
					"tokenized_equity_spot",
					`%${input.idempotencyKey}%`,
				],
			});
			if (safeNumber((duplicate.rows[0] as UnknownRecord | undefined)?.count, 0) > 0) {
				return getPaperTradingState();
			}
		}
		const existing = state.positions.find(
			(position) =>
				position.symbol === symbol &&
				position.strategy === strategy.name &&
				isTokenizedEquityPosition(position),
		);
		await dbClient.execute({
			sql: "UPDATE paper_accounts SET balance = balance - ?, updated_at = ? WHERE name = ?",
			args: [openFee, timestamp, strategy.name],
		});
		if (existing?.id) {
			const existingMultiplier = safePositive(existing.multiplier, multiplier);
			const existingQuantity = safePositive(
				existing.quantity,
				safePositive(existing.amountUsdt, 0) /
					(safePositive(existing.entryPrice, 1) * existingMultiplier),
			);
			const combinedQuantity = existingQuantity + quantity;
			const combinedCost =
				existingQuantity * existing.entryPrice * existingMultiplier + amountUsdt;
			const combinedEntry = combinedCost / (combinedQuantity * multiplier);
			await dbClient.execute({
				sql: `UPDATE paper_positions
				      SET entry_price = ?, current_price = ?, quantity = ?, multiplier = ?, amount_usdt = amount_usdt + ?, margin_used = margin_used + ?, notional_usdt = notional_usdt + ?, open_fee = open_fee + ?, metadata_json = ?, updated_at = ?
				      WHERE id = ?`,
				args: [
					combinedEntry,
					quote.price,
					combinedQuantity,
					multiplier,
					amountUsdt,
					amountUsdt,
					amountUsdt,
					openFee,
					encodeJson(metadata),
					timestamp,
					existing.id,
				],
			});
		} else {
			await dbClient.execute({
				sql: `INSERT INTO paper_positions
				      (symbol, side, asset_class, instrument_id, venue, underlying_symbol, quantity, multiplier, strategy, entry_price, current_price, amount_usdt, margin_used, notional_usdt, leverage, opened_at, source, route, grade, unrealized_pnl, unrealized_pnl_pct, open_fee, metadata_json, updated_at)
				      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				args: [
					symbol,
					"long",
					"tokenized_equity_spot",
					quote.instrumentId || getTokenizedEquityInstrumentId(symbol),
					quote.venue,
					symbol.replace(/x$/i, "").toUpperCase(),
					quantity,
					multiplier,
					strategy.name,
					quote.price,
					quote.price,
					amountUsdt,
					amountUsdt,
					amountUsdt,
					1,
					timestamp,
					input.source || "tokenized_equity_paper",
					input.source || "tokenized_equity_paper",
					input.grade || "A",
					0,
					0,
					openFee,
					encodeJson(metadata),
					timestamp,
				],
			});
		}
		await dbClient.execute({
			sql: `INSERT INTO paper_trades
			      (timestamp, symbol, side, type, asset_class, instrument_id, venue, underlying_symbol, quantity, multiplier, price, amount_usdt, pnl, fee, source, route, strategy, grade, price_source, metadata_json)
			      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			args: [
				timestamp,
				symbol,
				"long",
				"open",
				"tokenized_equity_spot",
				quote.instrumentId || getTokenizedEquityInstrumentId(symbol),
				quote.venue,
				symbol.replace(/x$/i, "").toUpperCase(),
				quantity,
				multiplier,
				quote.price,
				amountUsdt,
				null,
				openFee,
				input.source || "tokenized_equity_paper",
				input.source || "tokenized_equity_paper",
				strategy.name,
				input.grade || "A",
				"xstocks_quote",
				encodeJson(metadata),
			],
		});
		await insertPaperEvent({
			eventType: "tokenized_equity_opened",
			symbol,
			strategy: strategy.name,
			source: input.source || "tokenized_equity_paper",
			route: "tokenized_equity_paper",
			reason: input.reason || "代币化股票影子买入",
			metadata,
		});
		return getPaperTradingState();
	});
}

export async function sellTokenizedEquityPaper(input: {
	symbol: string;
	strategy?: string;
	quantity?: number;
	amountUsdt?: number;
	percent?: number;
	source?: string;
	reason?: string;
	metadata?: Record<string, unknown>;
}): Promise<PaperState> {
	const symbol = normalizeTokenizedEquitySymbol(input.symbol);
	return enqueueStateMutation(async () => {
		await ensurePaperTradingStorage();
		const settings = await getTokenizedEquitySettings();
		if (!settings.enabled) throw new Error("TOKENIZED_EQUITY_ENABLED 未启用");
		const state = await getPaperTradingState({ tradesLimit: 0 });
		const positions = state.positions.filter(
			(position) =>
				position.symbol === symbol &&
				isTokenizedEquityPosition(position) &&
				(!input.strategy || position.strategy === input.strategy),
		);
		if (positions.length === 0) throw new Error("未找到代币化股票影子持仓");
		const xstocks = await XStocksClient.create();
		const quote = await xstocks.getQuote(symbol);
		if (quote.price <= 0) throw new Error("xStocks 报价无效");
		const feeRate = await getPaperFeeRate();
		let remainingQuantity = safeNumber(input.quantity, 0);
		let remainingAmount = safeNumber(input.amountUsdt, 0);
		const percent =
			input.percent !== undefined
				? Math.min(Math.max(safeNumber(input.percent, 100), 0), 100)
				: undefined;
		const timestamp = new Date().toISOString();
		for (const position of positions) {
			const multiplier = safePositive(position.multiplier, quote.multiplier || 1);
			const positionQuantity = safePositive(
				position.quantity,
				safePositive(position.amountUsdt, 0) /
					(safePositive(position.entryPrice, 1) * multiplier),
			);
			let closeQuantity = positionQuantity;
			if (percent !== undefined) closeQuantity = positionQuantity * (percent / 100);
			if (remainingQuantity > 0) {
				closeQuantity = Math.min(closeQuantity, remainingQuantity);
			}
			if (remainingAmount > 0) {
				closeQuantity = Math.min(
					closeQuantity,
					remainingAmount / (quote.price * multiplier),
				);
			}
			closeQuantity = Math.min(closeQuantity, positionQuantity);
			if (closeQuantity <= 0) continue;
			const closeRatio = closeQuantity / positionQuantity;
			const closeValue = closeQuantity * quote.price * multiplier;
			const costBasis = closeQuantity * position.entryPrice * multiplier;
			const pnl = closeValue - costBasis;
			const closeFee = closeValue * feeRate;
			const realizedPnl = pnl - closeFee;
			const remainingPositionQuantity = positionQuantity - closeQuantity;
			const remainingMargin = safeNumber(position.marginUsed, 0) * (1 - closeRatio);
			await dbClient.execute({
				sql: "UPDATE paper_accounts SET balance = balance + ?, updated_at = ? WHERE name = ?",
				args: [realizedPnl, timestamp, position.strategy || "balanced"],
			});
			if (remainingPositionQuantity <= 1e-12) {
				await dbClient.execute({
					sql: "DELETE FROM paper_positions WHERE id = ?",
					args: [position.id || 0],
				});
			} else {
				const remainingPnl =
					remainingPositionQuantity *
					(quote.price - position.entryPrice) *
					multiplier;
				const remainingCost =
					remainingPositionQuantity * position.entryPrice * multiplier;
				await dbClient.execute({
					sql: `UPDATE paper_positions
					      SET current_price = ?, quantity = ?, amount_usdt = ?, margin_used = ?, notional_usdt = ?, unrealized_pnl = ?, unrealized_pnl_pct = ?, metadata_json = ?, updated_at = ?
					      WHERE id = ?`,
					args: [
						quote.price,
						remainingPositionQuantity,
						remainingCost,
						remainingMargin,
						remainingMargin,
						remainingPnl,
						remainingCost > 0 ? remainingPnl / remainingCost : 0,
						encodeJson({ ...(position.metadata || {}), ...(input.metadata || {}) }),
						timestamp,
						position.id || 0,
					],
				});
			}
			await dbClient.execute({
				sql: `INSERT INTO paper_trades
				      (timestamp, symbol, side, type, asset_class, instrument_id, venue, underlying_symbol, quantity, multiplier, price, amount_usdt, pnl, fee, source, route, strategy, grade, price_source, metadata_json)
				      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				args: [
					timestamp,
					symbol,
					"long",
					"close",
					"tokenized_equity_spot",
					position.instrumentId || quote.instrumentId,
					position.venue || quote.venue,
					position.underlyingSymbol || symbol.replace(/x$/i, "").toUpperCase(),
					closeQuantity,
					multiplier,
					quote.price,
					costBasis,
					realizedPnl,
					closeFee,
					input.source || "tokenized_equity_paper_sell",
					input.source || "tokenized_equity_paper_sell",
					position.strategy || "balanced",
					position.grade || "A",
					"xstocks_quote",
					encodeJson({
						...(input.metadata || {}),
						closeReason: input.reason || "代币化股票影子卖出",
					}),
				],
			});
			if (remainingQuantity > 0) remainingQuantity -= closeQuantity;
			if (remainingAmount > 0) remainingAmount -= closeValue;
		}
		await insertPaperEvent({
			eventType: "tokenized_equity_closed",
			symbol,
			strategy: input.strategy,
			source: input.source || "tokenized_equity_paper_sell",
			route: "tokenized_equity_paper",
			reason: input.reason || "代币化股票影子卖出",
			metadata: input.metadata,
		});
		return getPaperTradingState();
	});
}

export async function getTokenizedEquityPaperState(
	options: PaperTradingStateOptions = {},
): Promise<PaperState & {
	tokenizedExposureUsdt: number;
	tokenizedExposurePct: number;
}> {
	const state = await getPaperTradingState(options);
	const positions = state.positions.filter(isTokenizedEquityPosition);
	const trades = state.trades.filter(
		(trade) => trade.assetClass === "tokenized_equity_spot",
	);
	const tokenizedExposureUsdt = positions.reduce(
		(sum, position) => sum + getTokenizedPositionValue(position),
		0,
	);
	return {
		...state,
		positions,
		trades,
		tokenizedExposureUsdt,
		tokenizedExposurePct:
			state.equity > 0 ? tokenizedExposureUsdt / state.equity : 0,
	};
}

export async function tickPaperTradingPrices(): Promise<void> {
	const state = await getPaperTradingState({ tradesLimit: 0 });
	const traceSymbols = state.enabled ? paperPriceTrace()?.symbols(Date.now()) || [] : [];
	if (state.positions.length === 0 && traceSymbols.length === 0) return;
	if (
		!state.enabled &&
		!state.positions.some((position) => isTokenizedEquityPosition(position))
	) {
		return;
	}
	const symbols = Array.from(
		new Set([...state.positions.map((position) => position.symbol).filter(Boolean),...traceSymbols]),
	);
	if (symbols.length === 0) return;
	const provenance:Record<string,unknown>|undefined = paperPriceTrace() ? {} : undefined;
	const prices = await fetchLatestPricesForSymbols(symbols,provenance);
	const nowMs = Date.now();
	const scalpSymbols = Array.from(
		new Set(
			state.positions
				.filter(
					(position) => position.route === SCALP_QUANT_PAPER_ROUTE,
				)
				.map((position) => position.symbol),
		),
	);
	const scalpFifteenMinuteContexts = Object.fromEntries(
		await Promise.all(
			scalpSymbols.map(async (symbol) => {
				const context = await sharedMarketDataCache
					.getCandles(`${symbol}_USDT`, "15m", 4)
					.then((candles) =>
						buildScalpFifteenMinuteExitContext(candles, nowMs),
					)
					.catch(() => undefined);
				return [symbol, context] as const;
			}),
		),
	);
	await updatePaperTradingPrices(
		prices,
		"exchange_ticker",
		scalpFifteenMinuteContexts,
		provenance,
	);
}

export function startPaperTradingTicker() {
	if (tickerTimer || tickerStarting) return;
	tickerStarting = true;
	const generation = ++tickerGeneration;
	void getRuntimeNumber(
		"PAPER_TRADING_TICK_INTERVAL_MS",
		Number.parseInt(
			process.env.PAPER_TRADING_TICK_INTERVAL_MS || "30000",
			10,
		) || 30000,
	)
		.then((value) => {
			if (generation !== tickerGeneration) return;
			if (tickerTimer) return;
			const intervalMs = Math.max(5000, Number(value) || 30000);
			tickerTimer = setInterval(() => {
				if (tickerRunning) return;
				tickerRunning = true;
				void tickPaperTradingPrices().finally(() => {
					tickerRunning = false;
				});
			}, intervalMs);
		})
		.finally(() => {
			tickerStarting = false;
		});
}

export function stopPaperTradingTicker() {
	tickerStarting = false;
	tickerGeneration += 1;
	if (tickerTimer) {
		clearInterval(tickerTimer);
		tickerTimer = null;
	}
}

export function restartPaperTradingTicker() {
	stopPaperTradingTicker();
	startPaperTradingTicker();
}

export const __paperTradingTesting = {
	ensurePaperTradingStorage,
	normalizeLegacyState,
	normalizeSymbol,
};
