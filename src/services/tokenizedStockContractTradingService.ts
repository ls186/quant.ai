import { randomUUID } from "node:crypto";
import { createClient } from "../database/runtimeClient";
import {
	createExchangeClient,
	createExchangeClientForExecutionMode,
} from "./exchangeClient";
import { alignOrderPrice, assertOrderQuantity, floorOrderQuantity, readContractQuantityRules, subtractOrderQuantity } from "../utils/orderUtils";
import { assertQuantEnvironment, quantEnvironment, type QuantEnvironment } from "../quant/environment";
import { assertQuantLeverage, assertQuantLeverageConfirmation } from "../quant/leverage";
import { calculateCloseSizePlan } from "../utils/closeSizePlan";
import { validateExchangePositions } from "../utils/positionStateUtils";
import { tryAcquireTradeExecution } from "../utils/tradeExecutionLock";
import { assertRuntimeConfigSnapshot, getRuntimeStringUncached, withRuntimeConfigSnapshot } from "../utils/runtimeConfig";
import { assertAccountRiskIncreaseAllowed, getAccountHalt, type AccountSafetyInput } from "./accountSafety";
import type { ExecutionFill, ExecutionFillRange } from "./executionFills";
import { assertPendingOrdersReduceOnly, type PendingOrderRisk } from "./pendingOrderRisk";
import { protectiveStopMatches, type ProtectiveStopDetails } from "./protectiveStopDetails";
import { readTokenizedStockExecutionOwnership, TOKENIZED_ORDER_SCHEMA } from "./tokenizedStockOrderOwnership";
import { claimTokenizedOrder, readTokenizedOrder, reconcileTokenizedOrder, submitTokenizedOrder,
  type TokenizedFill, type TokenizedOrder, type TokenizedOrderContext } from "./tokenizedStockOrderExecution";
import { getLatestTokenizedStockContextSnapshot } from "./tokenizedStockContextService";
import {
	type TokenizedStockContractRef,
	getTokenizedStockContractSettings,
	getUsEquitySector,
	isTokenizedStockLiveExecutionAllowed,
	normalizeTokenizedStockContract,
} from "./tokenizedStockContractConfig";
import {
	type TokenizedStockSessionInfo,
	classifyTokenizedStockSession,
	getSessionRiskProfile,
	isUsEquityPreWeekendWindow,
} from "./tokenizedStockContractSession";

type DbClient = ReturnType<typeof createClient>;

export type TokenizedStockContractSide = "long" | "short";
export type TokenizedStockContractStatus = "OPEN" | "CLOSED";
export type TokenizedStockContractReasonSeverity = "block" | "warn";

export interface TokenizedStockContractMarketInput {
	price: number;
	bid?: number;
	ask?: number;
	depthUsdt?: number;
	referencePrice?: number;
	referenceStale?: boolean;
	referenceAgeMinutes?: number;
}

export interface TokenizedStockContractRiskReason {
	reasonCode: string;
	message: string;
	severity: TokenizedStockContractReasonSeverity;
}

export interface TokenizedStockContractRiskResult {
	allowed: boolean;
	reasons: TokenizedStockContractRiskReason[];
	warnings: TokenizedStockContractRiskReason[];
	normalized: TokenizedStockContractRef;
	session: TokenizedStockSessionInfo;
	exposure: {
		budgetUsdt: number;
		symbolMarginUsdt: number;
		totalMarginUsdt: number;
		projectedSymbolMarginPct: number;
		projectedTotalMarginPct: number;
		notionalUsdt: number;
	};
	market: {
		price: number;
		spreadBps?: number;
		referencePrice?: number;
		referenceDeviationPct?: number;
		referenceSource?: "input" | "context_snapshot";
		referenceStale?: boolean;
		depthRequiredUsdt: number;
	};
}

export interface TokenizedStockContractPosition {
	positionId: string;
	assetClass: "tokenized_equity_derivative";
	symbol: string;
	contract: string;
	side: TokenizedStockContractSide;
	status: TokenizedStockContractStatus;
	leverage: number;
	quantity: number;
	entryPrice: number;
	markPrice: number;
	marginUsdt: number;
	notionalUsdt: number;
	unrealizedPnl: number;
	stopLoss?: number | null;
	takeProfit?: number | null;
	nativeStopOrderId?: string | null;
	riskUsd?: number | null;
	maxHoldingHours?: number | null;
	openedAt: string;
	updatedAt: string;
	source: string;
	llmDecisionId?: string;
	idempotencyKey?: string;
	metadata?: Record<string, unknown>;
}

export interface TokenizedStockContractTrade {
	id: number;
	positionId: string;
	timestamp: string;
	symbol: string;
	contract: string;
	side: TokenizedStockContractSide;
	type: "open" | "close";
	quantity: number;
	price: number;
	marginUsdt: number;
	notionalUsdt: number;
	leverage: number;
	source: string;
	orderId?: string;
	idempotencyKey?: string;
	metadata?: Record<string, unknown>;
}

export interface TokenizedStockContractState {
	positions: TokenizedStockContractPosition[];
	trades: TokenizedStockContractTrade[];
	generatedAt: string;
}

export interface TokenizedStockContractOpenInput {
	symbol: string;
	side: TokenizedStockContractSide;
	leverage: number;
	marginUsdt: number;
	confidence: number;
	market: TokenizedStockContractMarketInput;
	stopLoss?: number;
	takeProfit?: number;
	riskUsd?: number;
	maxHoldingHours?: number;
	session?: TokenizedStockSessionInfo;
	source?: string;
	llmDecisionId?: string;
	idempotencyKey?: string;
}

export interface TokenizedStockContractCloseInput {
	positionId: string;
	percent?: number;
	price?: number;
	source?: string;
	llmDecisionId?: string;
	idempotencyKey?: string;
}

export type ExecutionClient = {
	setLeverage?: (contract: string, leverage: number) => Promise<unknown>;
	placeOrder?: (params: {
		contract: string;
		size: number;

		reduceOnly?: boolean;
		clientOrderId?: string;
		expectedLeverage?: number;
		beforeSend?: () => Promise<void>;
	}) => Promise<{ id?: string | number } | Record<string, unknown>>;
	getFuturesAccount?: () => Promise<AccountSafetyInput & { available?: unknown }>;
	getPendingOrderRisk?: () => Promise<PendingOrderRisk[]>;
	getPositions?: (retries?: number, options?: { forceRefresh?: boolean }) => Promise<unknown>;
	getOrderByClientId?: (clientOrderId: string, contract: string) => Promise<unknown>;
	getExecutionFills?: (contract: string, range: ExecutionFillRange) => Promise<ExecutionFill[]>;
	getOrder?: (orderId: string, contract?: string) => Promise<unknown>;
	getContractInfo?: (contract: string) => Promise<Record<string, unknown>>;
	getFuturesTicker?: (contract: string) => Promise<Record<string, unknown>>;
	getOrderBook?: (contract: string, limit?: number) => Promise<unknown>;
	placeProtectiveStop?: (
		contract: string,
		side: "long" | "short",
		triggerPrice: number,
		clientOrderId?: string,
	) => Promise<string>;
	getProtectiveStop?: (contract: string, orderId: string) => Promise<ProtectiveStopDetails | null>;
	cancelProtectiveStop?: (contract: string, orderId: string) => Promise<unknown>;
};

export interface TokenizedStockContractOpenResult {
	success: boolean;
	duplicate?: boolean;
	dryRun?: boolean;
	message: string;
	risk: TokenizedStockContractRiskResult;
	position?: TokenizedStockContractPosition;
	order?: unknown;
}

export interface TokenizedStockContractCloseResult {
	success: boolean;
	duplicate?: boolean;
	dryRun?: boolean;
	message: string;
	position?: TokenizedStockContractPosition;
	trade?: TokenizedStockContractTrade;
	order?: unknown;
}

const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

let storageReady: Promise<void> | null = null;

function safeNumber(value: unknown, fallback = 0): number {
	const num = Number(value);
	return Number.isFinite(num) ? num : fallback;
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
	if (typeof value !== "string" || !value.trim()) return undefined;
	try {
		const parsed = JSON.parse(value);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

function addReason(
	target: TokenizedStockContractRiskReason[],
	reasonCode: string,
	message: string,
	severity: TokenizedStockContractReasonSeverity,
) {
	target.push({ reasonCode, message, severity });
}

function getSpreadBps(market: TokenizedStockContractMarketInput): number | undefined {
	const bid = safeNumber(market.bid, 0);
	const ask = safeNumber(market.ask, 0);
	if (!(bid > 0) || !(ask > 0) || ask < bid) return undefined;
	const mid = (bid + ask) / 2;
	return mid > 0 ? ((ask - bid) / mid) * 10_000 : undefined;
}

function parseOrderBookLevel(level: unknown): { price: number; size: number } | null {
	if (Array.isArray(level)) {
		const price = safeNumber(level[0]);
		const size = Math.abs(safeNumber(level[1]));
		return price > 0 && size > 0 ? { price, size } : null;
	}
	const row = level && typeof level === "object" ? level as Record<string, unknown> : {};
	const price = safeNumber(row.price ?? row.p);
	const size = Math.abs(safeNumber(row.size ?? row.s ?? row.amount ?? row.quantity ?? row.q));
	return price > 0 && size > 0 ? { price, size } : null;
}

async function resolveTrustedExecutionMarket(
	client: ExecutionClient,
	contract: string,
	quantoMultiplier = 1,
): Promise<TokenizedStockContractMarketInput> {
	if (!client.getFuturesTicker || !client.getOrderBook) {
		throw new Error("交易所客户端缺少可信行情接口");
	}
	const [ticker, orderBook] = await Promise.all([
		client.getFuturesTicker(contract),
		client.getOrderBook(contract, 10),
	]);
	const book = orderBook && typeof orderBook === "object"
		? orderBook as Record<string, unknown>
		: {};
	const bids = (Array.isArray(book.bids) ? book.bids : [])
		.map(parseOrderBookLevel)
		.filter((item): item is { price: number; size: number } => Boolean(item));
	const asks = (Array.isArray(book.asks) ? book.asks : [])
		.map(parseOrderBookLevel)
		.filter((item): item is { price: number; size: number } => Boolean(item));
	const bid = bids[0]?.price;
	const ask = asks[0]?.price;
	const price = safeNumber(ticker.last ?? ticker.price ?? ticker.markPrice, 0);
	const referencePrice = safeNumber(ticker.indexPrice ?? ticker.index_price, 0);
	return {
		price,
		bid,
		ask,
		depthUsdt: [...bids, ...asks].reduce(
			(sum, level) => sum + level.price * level.size * quantoMultiplier,
			0,
		),
		referencePrice: referencePrice > 0 ? referencePrice : undefined,
		referenceStale: false,
	};
}

function getQuantoMultiplier(info: Record<string, unknown> | undefined): number {
	const multiplier = safeNumber(
		info?.quantoMultiplier ?? info?.quanto_multiplier ?? info?.ctVal ?? info?.contractSize,
		1,
	);
	return multiplier > 0 ? multiplier : 1;
}

export async function resolveTokenizedStockContractTrustedMarket(
	symbol: string,
	options: { client?: ExecutionClient } = {},
): Promise<TokenizedStockContractMarketInput> {
	const settings = await getTokenizedStockContractSettings();
	const normalized = normalizeTokenizedStockContract(symbol);
	const client =
		options.client ||
		(settings.executionMode === "dry_run"
			? (createExchangeClient() as ExecutionClient)
			: (createExchangeClientForExecutionMode(
					settings.executionMode,
				) as ExecutionClient));
	const contractInfo = client.getContractInfo
		? await client.getContractInfo(normalized.contract)
		: undefined;
	return resolveTrustedExecutionMarket(
		client,
		normalized.contract,
		getQuantoMultiplier(contractInfo),
	);
}

function toOptionalPositive(value: unknown): number | null {
	const num = Number(value);
	return Number.isFinite(num) && num > 0 ? num : null;
}

function toPosition(row: Record<string, unknown>): TokenizedStockContractPosition {
	const metadata = decodeJson(row.metadata_json);
	return {
		positionId: String(row.position_id || ""),
		assetClass: "tokenized_equity_derivative",
		symbol: String(row.symbol || ""),
		contract: String(row.contract || ""),
		side: String(row.side || "long") === "short" ? "short" : "long",
		status: String(row.status || "OPEN") === "CLOSED" ? "CLOSED" : "OPEN",
		leverage: safeNumber(row.leverage, 1),
		quantity: safeNumber(row.quantity, 0),
		entryPrice: safeNumber(row.entry_price, 0),
		markPrice: safeNumber(row.mark_price, 0),
		marginUsdt: safeNumber(row.margin_usdt, 0),
		notionalUsdt: safeNumber(row.notional_usdt, 0),
		unrealizedPnl: safeNumber(row.unrealized_pnl, 0),
		stopLoss: toOptionalPositive(row.stop_loss ?? metadata?.stopLoss),
		takeProfit: toOptionalPositive(row.take_profit ?? metadata?.takeProfit),
		nativeStopOrderId:
			String(row.native_stop_order_id ?? metadata?.nativeStopOrderId ?? "").trim() || null,
		riskUsd: toOptionalPositive(row.risk_usd ?? metadata?.riskUsd),
		maxHoldingHours: toOptionalPositive(row.max_holding_hours ?? metadata?.maxHoldingHours),
		openedAt: String(row.opened_at || ""),
		updatedAt: String(row.updated_at || ""),
		source: String(row.source || ""),
		llmDecisionId: row.llm_decision_id ? String(row.llm_decision_id) : undefined,
		idempotencyKey: row.idempotency_key
			? String(row.idempotency_key)
			: undefined,
		metadata,
	};
}

function toTrade(row: Record<string, unknown>): TokenizedStockContractTrade {
	return {
		id: safeNumber(row.id, 0),
		positionId: String(row.position_id || ""),
		timestamp: String(row.timestamp || ""),
		symbol: String(row.symbol || ""),
		contract: String(row.contract || ""),
		side: String(row.side || "long") === "short" ? "short" : "long",
		type: String(row.type || "open") === "close" ? "close" : "open",
		quantity: safeNumber(row.quantity, 0),
		price: safeNumber(row.price, 0),
		marginUsdt: safeNumber(row.margin_usdt, 0),
		notionalUsdt: safeNumber(row.notional_usdt, 0),
		leverage: safeNumber(row.leverage, 1),
		source: String(row.source || ""),
		orderId: row.order_id ? String(row.order_id) : undefined,
		idempotencyKey: row.idempotency_key
			? String(row.idempotency_key)
			: undefined,
		metadata: decodeJson(row.metadata_json),
	};
}

async function ensureStorage(client: DbClient = dbClient): Promise<void> {
	if (client !== dbClient) {
		await createTables(client);
		return;
	}
	if (!storageReady) {
		storageReady = createTables(client).catch((error) => {
			storageReady = null;
			throw error;
		});
	}
	await storageReady;
}

async function createTables(client: DbClient): Promise<void> {
	await client.executeMultiple(`
${TOKENIZED_ORDER_SCHEMA}
CREATE TABLE IF NOT EXISTS tokenized_stock_contract_positions (
  position_id TEXT PRIMARY KEY,
  asset_class TEXT NOT NULL,
  symbol TEXT NOT NULL,
  contract TEXT NOT NULL,
  side TEXT NOT NULL,
  status TEXT NOT NULL,
  leverage REAL NOT NULL,
  quantity REAL NOT NULL,
  entry_price REAL NOT NULL,
  mark_price REAL NOT NULL,
  margin_usdt REAL NOT NULL,
  notional_usdt REAL NOT NULL,
  unrealized_pnl REAL NOT NULL DEFAULT 0,
  stop_loss REAL,
  take_profit REAL,
  native_stop_order_id TEXT,
  risk_usd REAL,
  max_holding_hours INTEGER,
  opened_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  source TEXT NOT NULL,
  llm_decision_id TEXT,
  idempotency_key TEXT UNIQUE,
  metadata_json TEXT
);

CREATE TABLE IF NOT EXISTS tokenized_stock_contract_trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  position_id TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  symbol TEXT NOT NULL,
  contract TEXT NOT NULL,
  side TEXT NOT NULL,
  type TEXT NOT NULL,
  quantity REAL NOT NULL,
  price REAL NOT NULL,
  margin_usdt REAL NOT NULL,
  notional_usdt REAL NOT NULL,
  leverage REAL NOT NULL,
  source TEXT NOT NULL,
  order_id TEXT,
  idempotency_key TEXT UNIQUE,
  metadata_json TEXT
);

CREATE TABLE IF NOT EXISTS tokenized_stock_contract_risk_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL,
  symbol TEXT NOT NULL,
  contract TEXT NOT NULL,
  side TEXT NOT NULL,
  allowed INTEGER NOT NULL,
  reasons_json TEXT NOT NULL,
  warnings_json TEXT NOT NULL,
  metadata_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_tokenized_stock_contract_positions_status ON tokenized_stock_contract_positions(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_tokenized_stock_contract_trades_timestamp ON tokenized_stock_contract_trades(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_tokenized_stock_contract_risk_events_timestamp ON tokenized_stock_contract_risk_events(timestamp DESC);
`);
	const cols = new Set(
		(await client.execute("PRAGMA table_info(tokenized_stock_contract_positions)")).rows.map((r) => String(r.name)),
	);
	const migrations: Array<[string, string]> = [
		["stop_loss", "ALTER TABLE tokenized_stock_contract_positions ADD COLUMN stop_loss REAL"],
		["take_profit", "ALTER TABLE tokenized_stock_contract_positions ADD COLUMN take_profit REAL"],
		["native_stop_order_id", "ALTER TABLE tokenized_stock_contract_positions ADD COLUMN native_stop_order_id TEXT"],
		["risk_usd", "ALTER TABLE tokenized_stock_contract_positions ADD COLUMN risk_usd REAL"],
		["max_holding_hours", "ALTER TABLE tokenized_stock_contract_positions ADD COLUMN max_holding_hours INTEGER"],
	];
	for (const [col, sql] of migrations) {
		if (!cols.has(col)) {
			try {
				await client.execute(sql);
			} catch {}
		}
	}
}

async function getOpenPositions(): Promise<TokenizedStockContractPosition[]> {
	await ensureStorage();
	const result = await dbClient.execute({
		sql: "SELECT * FROM tokenized_stock_contract_positions WHERE status = 'OPEN' ORDER BY opened_at ASC",
		args: [],
	});
	return (result.rows as unknown as Record<string, unknown>[]).map(toPosition);
}

async function findDuplicatePosition(
	idempotencyKey?: string,
): Promise<TokenizedStockContractPosition | undefined> {
	if (!idempotencyKey) return undefined;
	await ensureStorage();
	const result = await dbClient.execute({
		sql: "SELECT * FROM tokenized_stock_contract_positions WHERE idempotency_key = ? LIMIT 1",
		args: [idempotencyKey],
	});
	const row = result.rows[0] as Record<string, unknown> | undefined;
	return row ? toPosition(row) : undefined;
}

async function recordRiskEvent(params: {
	risk: TokenizedStockContractRiskResult;
	side: TokenizedStockContractSide;
	metadata?: Record<string, unknown>;
}) {
	await ensureStorage();
	await dbClient.execute({
		sql: `INSERT INTO tokenized_stock_contract_risk_events
		      (timestamp, symbol, contract, side, allowed, reasons_json, warnings_json, metadata_json)
		      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		args: [
			new Date().toISOString(),
			params.risk.normalized.symbol,
			params.risk.normalized.contract,
			params.side,
			params.risk.allowed ? 1 : 0,
			JSON.stringify(params.risk.reasons),
			JSON.stringify(params.risk.warnings),
			encodeJson(params.metadata),
		],
	});
}

export async function evaluateTokenizedStockContractRisk(input: {
	symbol: string;
	side: TokenizedStockContractSide;
	leverage: number;
	marginUsdt: number;
	confidence: number;
	market: TokenizedStockContractMarketInput;
	session?: TokenizedStockSessionInfo;
}): Promise<TokenizedStockContractRiskResult> {
	const settings = await getTokenizedStockContractSettings();
	const normalized = normalizeTokenizedStockContract(input.symbol);
	const session = input.session || classifyTokenizedStockSession();
	const sessionRisk = getSessionRiskProfile(session);
	const positions = await getOpenPositions();
	const symbolMarginUsdt = positions
		.filter((position) => position.contract === normalized.contract)
		.reduce((sum, position) => sum + position.marginUsdt, 0);
	const totalMarginUsdt = positions.reduce(
		(sum, position) => sum + position.marginUsdt,
		0,
	);
	const budgetUsdt = settings.budgetUsdt;
	const marginUsdt = Math.max(0, safeNumber(input.marginUsdt, 0));
	const leverage = Math.max(0, safeNumber(input.leverage, 0));
	const price = Math.max(0, safeNumber(input.market.price, 0));
	const notionalUsdt = marginUsdt * leverage;
	const depthRequiredUsdt = notionalUsdt * sessionRisk.depthMultiplier;
	const spreadBps = getSpreadBps(input.market);
	const warnings: TokenizedStockContractRiskReason[] = [];
	const reasons: TokenizedStockContractRiskReason[] = [];
	const watchlistSet = new Set(settings.watchlist.map((item) => item.contract));
	const context = await getLatestTokenizedStockContextSnapshot(normalized.symbol).catch(
		() => null,
	);

	if (!settings.enabled) {
		addReason(reasons, "module_disabled", "美股代币合约模块未启用", "block");
	}
	if (!watchlistSet.has(normalized.contract)) {
		addReason(reasons, "not_watchlisted", "合约不在美股代币合约白名单", "block");
	}
	if (settings.executionMode === "live" && !settings.liveEnabled) {
		addReason(reasons, "live_gate_closed", "主网实盘闸门未开启", "block");
	}
	if (settings.executionMode === "live" && !isTokenizedStockLiveExecutionAllowed()) {
		addReason(
			reasons,
			"live_env_gate_closed",
			"环境变量 TOKENIZED_STOCK_ALLOW_LIVE_EXECUTION 未开启，禁止美股主网实盘下单",
			"block",
		);
	}
	const distinctOpenContracts = new Set(positions.map((position) => position.contract));
	if (
		!distinctOpenContracts.has(normalized.contract) &&
		distinctOpenContracts.size >= settings.maxConcurrentPositions
	) {
		addReason(
			reasons,
			"max_concurrent_positions",
			`美股永续同时持仓数已达上限 ${settings.maxConcurrentPositions}`,
			"block",
		);
	}
	if (!sessionRisk.allowNewEntries) {
		addReason(reasons, "session_closed", "当前时段不允许新开仓", "block");
	}
	if (session.session === "overnight" && !settings.allowOvernightEntries) {
		addReason(reasons, "overnight_entries_disabled", "配置已关闭美东夜盘新开仓", "block");
	}
	if (settings.weekendGuardMode !== "allow" && isUsEquityPreWeekendWindow(session)) {
		addReason(reasons, "pre_weekend_guard", "周五尾盘/周末防跳空保护生效，禁止新开仓", "block");
	}
	const candidateSector = getUsEquitySector(normalized.symbol);
	const sameSectorOpenContracts = new Set(
		positions
			.filter((position) => getUsEquitySector(position.symbol).id === candidateSector.id)
			.map((position) => position.contract),
	);
	if (
		!sameSectorOpenContracts.has(normalized.contract) &&
		sameSectorOpenContracts.size >= settings.maxSectorPositions
	) {
		addReason(
			reasons,
			"sector_limit_exceeded",
			`板块「${candidateSector.label}」持仓已达上限 ${settings.maxSectorPositions}`,
			"block",
		);
	}
	if (context?.overallBias === "no_new_position") {
		addReason(reasons, "context_no_new_position", "标的上下文要求禁止新开仓", "block");
	}
	if (context?.eventRiskLevel === "high") {
		addReason(reasons, "context_event_risk_high", "标的上下文事件风险为 high，默认禁止新开仓", "block");
	}
	if (context?.mappingQuality === "fallback" && context.sourceItems.length > 0) {
		addReason(warnings, "context_mapping_fallback", "标的映射为 fallback，新闻相关性低可信", "warn");
	}
	if (!(price > 0)) {
		addReason(reasons, "invalid_price", "行情价格无效", "block");
	}
	if (!(budgetUsdt > 0)) {
		addReason(reasons, "budget_missing", "美股代币合约预算未配置", "block");
	}
	if (!(marginUsdt > 0)) {
		addReason(reasons, "invalid_margin", "开仓保证金必须大于 0", "block");
	}
	if (leverage < 1 || leverage > settings.maxLeverage) {
		addReason(
			reasons,
			"max_leverage_exceeded",
			`杠杆 ${leverage} 超过模块上限 ${settings.maxLeverage}`,
			"block",
		);
	}
	if (input.confidence < sessionRisk.minConfidence) {
		addReason(
			reasons,
			"llm_confidence_too_low",
			`LLM 置信度 ${input.confidence.toFixed(2)} 低于 ${session.label} 门槛 ${sessionRisk.minConfidence.toFixed(2)}`,
			"block",
		);
	}
	if (spreadBps === undefined) {
		addReason(reasons, "spread_required", "缺少有效买一卖一价", "block");
	} else if (spreadBps > sessionRisk.maxSpreadBps) {
		addReason(
			reasons,
			"spread_too_wide",
			`买卖价差 ${spreadBps.toFixed(2)} bps 超过 ${session.label} 上限 ${sessionRisk.maxSpreadBps} bps`,
			"block",
		);
	}
	const depthUsdt = Math.max(0, safeNumber(input.market.depthUsdt, 0));
	if (!(depthUsdt > 0)) {
		addReason(reasons, "depth_required", "缺少有效订单簿深度", "block");
	} else if (depthUsdt < depthRequiredUsdt) {
		addReason(
			reasons,
			"depth_insufficient",
			`订单簿深度 ${depthUsdt.toFixed(2)} USDT 低于所需 ${depthRequiredUsdt.toFixed(2)} USDT`,
			"block",
		);
	}
	const projectedSymbolMarginPct =
		budgetUsdt > 0
			? (symbolMarginUsdt + marginUsdt) / budgetUsdt
			: Number.POSITIVE_INFINITY;
	const projectedTotalMarginPct =
		budgetUsdt > 0
			? (totalMarginUsdt + marginUsdt) / budgetUsdt
			: Number.POSITIVE_INFINITY;
	const adjustedSymbolLimit = settings.maxSymbolMarginPct * sessionRisk.sizeMultiplier;
	const adjustedTotalLimit = settings.maxTotalMarginPct;
	if (projectedSymbolMarginPct > adjustedSymbolLimit + 1e-9) {
		addReason(
			reasons,
			"symbol_budget_exceeded",
			"单标的保证金占用超过当前时段上限",
			"block",
		);
	}
	if (projectedTotalMarginPct > adjustedTotalLimit + 1e-9) {
		addReason(
			reasons,
			"total_budget_exceeded",
			"美股代币合约总保证金占用超过上限",
			"block",
		);
	}

	const inputReferencePrice = safeNumber(input.market.referencePrice, 0);
	const contextReferencePrice = safeNumber(context?.referencePrice?.price, 0);
	const hasInputReferencePrice = inputReferencePrice > 0;
	const hasContextReferencePrice = contextReferencePrice > 0;
	const referencePrice = hasInputReferencePrice
		? inputReferencePrice
		: contextReferencePrice;
	const referenceSource = hasInputReferencePrice
		? "input"
		: hasContextReferencePrice
			? "context_snapshot"
			: undefined;
	const referenceStale = hasInputReferencePrice
		? input.market.referenceStale === true
		: hasContextReferencePrice
			? context?.referencePrice?.stale === true
			: input.market.referenceStale === true;
	let referenceDeviationPct: number | undefined;
	if (!(referencePrice > 0) || referenceStale) {
		const code = referenceStale
			? "reference_stale"
			: "reference_required";
		const message = referenceStale
			? "底层美股参考价已过期"
			: "缺少底层美股参考价";
		if (sessionRisk.referencePolicy === "hard_block") {
			addReason(reasons, code, message, "block");
		} else {
			addReason(warnings, code, message, "warn");
		}
	}
	if (referencePrice > 0 && price > 0) {
		const maxDeviationPct = Math.max(
			0,
			Number.parseFloat(
				process.env.TOKENIZED_STOCK_CONTRACT_MAX_PRICE_DEVIATION_PCT || "0.05",
			) || 0.05,
		);
		referenceDeviationPct = Math.abs(price - referencePrice) / referencePrice;
		if (referenceDeviationPct > maxDeviationPct) {
			const message = "合约价格与底层参考价偏离超过阈值";
			if (sessionRisk.referencePolicy === "hard_block") {
				addReason(reasons, "reference_deviation_too_wide", message, "block");
			} else {
				addReason(warnings, "reference_deviation_too_wide", message, "warn");
			}
		}
	}

	return {
		allowed: reasons.length === 0,
		reasons,
		warnings,
		normalized,
		session,
		exposure: {
			budgetUsdt,
			symbolMarginUsdt,
			totalMarginUsdt,
			projectedSymbolMarginPct,
			projectedTotalMarginPct,
			notionalUsdt,
		},
		market: {
			price,
			spreadBps,
			referencePrice: referencePrice > 0 ? referencePrice : undefined,
			referenceDeviationPct,
			referenceSource,
			referenceStale,
			depthRequiredUsdt,
		},
	};
}

type TokenizedStoreExecutor = Pick<DbClient, "execute">;

async function loadTokenizedPosition(db: TokenizedStoreExecutor, positionId: string) {
  const row = (await db.execute({ sql: "SELECT * FROM tokenized_stock_contract_positions WHERE position_id=?", args: [positionId] })).rows[0];
  return row ? toPosition(row) : undefined;
}

async function loadTokenizedTrade(db: TokenizedStoreExecutor, key: string, field: "idempotency_key" | "order_id", positionId?: string) {
  const row = (await db.execute({
    sql: `SELECT * FROM tokenized_stock_contract_trades WHERE ${field}=?${positionId ? " AND position_id=?" : ""} LIMIT 1`,
    args: [key, ...(positionId ? [positionId] : [])],
  })).rows[0];
  return row ? toTrade(row) : undefined;
}

async function insertTokenizedPosition(db: TokenizedStoreExecutor, position: TokenizedStockContractPosition) {
  await db.execute({
    sql: `INSERT INTO tokenized_stock_contract_positions
      (position_id,asset_class,symbol,contract,side,status,leverage,quantity,entry_price,mark_price,margin_usdt,notional_usdt,
       unrealized_pnl,stop_loss,take_profit,native_stop_order_id,risk_usd,max_holding_hours,opened_at,updated_at,source,llm_decision_id,idempotency_key,metadata_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    args: [position.positionId, position.assetClass, position.symbol, position.contract, position.side, position.status,
      position.leverage, position.quantity, position.entryPrice, position.markPrice, position.marginUsdt, position.notionalUsdt,
      position.unrealizedPnl, position.stopLoss ?? null, position.takeProfit ?? null, position.nativeStopOrderId ?? null,
      position.riskUsd ?? null, position.maxHoldingHours ?? null, position.openedAt, position.updatedAt, position.source,
      position.llmDecisionId ?? null, position.idempotencyKey ?? null, encodeJson(position.metadata)],
  });
}

async function insertTokenizedTrade(db: TokenizedStoreExecutor, trade: Omit<TokenizedStockContractTrade, "id">) {
  const inserted = await db.execute({
    sql: `INSERT INTO tokenized_stock_contract_trades
      (position_id,timestamp,symbol,contract,side,type,quantity,price,margin_usdt,notional_usdt,leverage,source,order_id,idempotency_key,metadata_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    args: [trade.positionId, trade.timestamp, trade.symbol, trade.contract, trade.side, trade.type, trade.quantity, trade.price,
      trade.marginUsdt, trade.notionalUsdt, trade.leverage, trade.source, trade.orderId ?? null, trade.idempotencyKey ?? null,
      encodeJson(trade.metadata)],
  });
  return { ...trade, id: Number(inserted.lastInsertRowid) };
}

async function settleOpen(db: TokenizedStoreExecutor, basis: TokenizedStockContractPosition, fill: TokenizedFill) {
  const notionalUsdt = fill.quantity * Number(basis.metadata?.quantoMultiplier) * fill.price;
  if (!Number.isFinite(notionalUsdt) || notionalUsdt <= 0) throw new Error("成交名义金额无效");
  const filledAt = fill.fills.length ? new Date(Math.max(...fill.fills.map(row => row.timestamp))).toISOString() : basis.openedAt;
  const position = { ...basis, openedAt: filledAt, updatedAt: filledAt, quantity: fill.quantity, entryPrice: fill.price, markPrice: fill.price,
    notionalUsdt, marginUsdt: notionalUsdt / basis.leverage };
  await insertTokenizedPosition(db, position);
  await insertTokenizedTrade(db, {
    positionId: position.positionId, timestamp: position.openedAt, symbol: position.symbol, contract: position.contract,
    side: position.side, type: "open", quantity: position.quantity, price: position.entryPrice, marginUsdt: position.marginUsdt,
    notionalUsdt: position.notionalUsdt, leverage: position.leverage, source: position.source,
    orderId: fill.orderId, idempotencyKey: position.idempotencyKey, metadata: position.metadata,
  });
  return position;
}

async function settleClose(db: TokenizedStoreExecutor, context: TokenizedOrderContext, fill: TokenizedFill, key?: string) {
  const basis = context.position;
  const current = await loadTokenizedPosition(db, basis.positionId);
  if (!current || current.status !== "OPEN" || current.side !== basis.side || current.contract !== basis.contract ||
      current.metadata?.executionEnvironment !== basis.metadata?.executionEnvironment || current.quantity !== basis.quantity ||
      fill.quantity > current.quantity * (1 + 1e-8)) throw new Error("平仓成交与已保存持仓范围不同");
  const remaining = fill.quantity >= current.quantity * (1 - Number.EPSILON * 8) ? 0 : subtractOrderQuantity(current.quantity, fill.quantity);
  const ratio = remaining / current.quantity;
  const timestamp = new Date(fill.fills.length ? Math.max(...fill.fills.map(row => row.timestamp)) : Date.now()).toISOString();
  const position: TokenizedStockContractPosition = { ...current, status: remaining > 0 ? "OPEN" : "CLOSED", quantity: remaining,
    marginUsdt: current.marginUsdt * ratio, notionalUsdt: current.notionalUsdt * ratio, markPrice: fill.price,
    unrealizedPnl: (fill.price - current.entryPrice) * remaining * context.multiplier * (current.side === "long" ? 1 : -1), updatedAt: timestamp };
  const changed = await db.execute({
    sql: `UPDATE tokenized_stock_contract_positions SET status=?,quantity=?,margin_usdt=?,notional_usdt=?,mark_price=?,unrealized_pnl=?,updated_at=?
      WHERE position_id=? AND status='OPEN' AND quantity=?`,
    args: [position.status, remaining, position.marginUsdt, position.notionalUsdt, position.markPrice, position.unrealizedPnl,
      timestamp, current.positionId, current.quantity],
  });
  if (changed.rowsAffected !== 1) throw new Error("平仓记录已变化，继续等待成交对账");
  const trade = await insertTokenizedTrade(db, {
    positionId: current.positionId, timestamp, symbol: current.symbol, contract: current.contract, side: current.side, type: "close",
    quantity: fill.quantity, price: fill.price, marginUsdt: current.marginUsdt - position.marginUsdt,
    notionalUsdt: fill.quantity * fill.price * context.multiplier, leverage: current.leverage, source: context.source,
    orderId: fill.orderId, idempotencyKey: key, metadata: { executionMode: current.metadata?.executionMode,
      executionEnvironment: current.metadata?.executionEnvironment, llmDecisionId: context.llmDecisionId, percent: context.percent,
      ...(fill.fills.length ? { fills: fill.fills } : {}) },
  });
  return { position, trade };
}

async function settleTokenizedOrder(db: TokenizedStoreExecutor, order: TokenizedOrder, context: TokenizedOrderContext, fill: TokenizedFill) {
  if (order.action === "open") {
    const basis = { ...context.position, metadata: { ...context.position.metadata, fills: fill.fills } };
    await settleOpen(db, basis, fill);
  } else {
    await settleClose(db, context, fill, order.idempotency_key ?? undefined);
  }
}

function recordedRealMode(position: TokenizedStockContractPosition) {
  const mode = position.metadata?.executionMode;
  return mode === "testnet" || mode === "live" ? mode : undefined;
}

async function verifyTokenizedExchangePosition(client: ExecutionClient, contract: string, environment: QuantEnvironment, leverage?: number) {
  const snapshot = await client.getPositions?.(2, { forceRefresh: true });
  validateExchangePositions(snapshot);
  const rows = await getOpenPositions();
  const local = rows.filter(position => position.contract === contract && position.metadata?.executionMode !== "dry_run");
  if (local.some(row => row.metadata?.executionEnvironment !== environment.id))
    throw new Error("美股代币合约已有其他账户或旧版未核对持仓，禁止覆盖归属");
  const exchange = snapshot.filter(row => Number(row.size) !== 0 &&
    normalizeTokenizedStockContract(String(row.contract ?? row.symbol ?? row.instId)).contract === contract);
  for (const side of ["long", "short"] as const) {
    const sides = exchange.filter(row => (String(row.positionSide || row.posSide || "").toLowerCase() === "short" || Number(row.size) < 0 ? "short" : "long") === side);
    const actual = sides.reduce((total, row) => total + Math.abs(Number(row.size)), 0);
    const expected = local.filter(row => row.side === side).reduce((total, row) => total + row.quantity, 0);
    if (Math.abs(actual - expected) > 1e-8 * Math.max(actual, expected))
      throw new Error("交易所持仓与美股代币独立账本数量不一致，必须先核对归属");
    if (leverage !== undefined && sides.some(row => Number(row.leverage) !== leverage))
      throw new Error("原有持仓的实际杠杆与本次批准杠杆不同");
  }
  return exchange.length > 0;
}

async function assertTokenizedAccountSafety(client: ExecutionClient, margin: number) {
  await assertAccountRiskIncreaseAllowed(dbClient, async () => {
    const account = await client.getFuturesAccount?.();
    const available = account?.available;
    if (!account || available === null || available === undefined || String(available).trim() === "" ||
        !Number.isFinite(Number(available)) || Number(available) < margin) throw new Error("账户可用保证金不足或不可核验");
    return account;
  });
}

async function assertTokenizedExecutionMode(environment: QuantEnvironment) {
  const settings = await getTokenizedStockContractSettings();
  if (
    !settings.enabled ||
    settings.executionMode !== environment.network ||
    (environment.network === "live" && (!settings.liveEnabled || !isTokenizedStockLiveExecutionAllowed()))
  )
    throw new Error("美股代币下单期间执行配置发生变化");
}

async function readKnownCryptoRestingOrderIds(environmentId: string): Promise<Set<string>> {
  const ids = new Set<string>();
  try {
    const hasTable = (await dbClient.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='llm_resting_orders' LIMIT 1")).rows.length > 0;
    if (!hasTable) return ids;
    const rows = (await dbClient.execute({
      sql: "SELECT order_id FROM llm_resting_orders WHERE environment=? AND status='open' AND order_id IS NOT NULL AND order_id<>''",
      args: [environmentId],
    })).rows;
    for (const row of rows) {
      const id = String(row.order_id || "").trim();
      if (id) ids.add(id);
    }
  } catch {}
  return ids;
}

async function attachVerifiedNativeStop(
  client: ExecutionClient,
  position: TokenizedStockContractPosition,
  contractInfo: Record<string, unknown> | undefined,
): Promise<string | null> {
  const stopPriceRaw = Number(position.stopLoss || 0);
  if (!(stopPriceRaw > 0) || typeof client.placeProtectiveStop !== "function") return null;
  const tick = Number(contractInfo?.priceTick ?? contractInfo?.tickSize ?? contractInfo?.order_price_round ?? 0.01);
  const stopPrice = Number.isFinite(tick) && tick > 0
    ? alignOrderPrice(stopPriceRaw, tick, position.side === "long" ? "down" : "up")
    : stopPriceRaw;
  if (!(stopPrice > 0)) throw new Error("原生止损触发价无效");
  if (position.side === "long" && stopPrice >= position.entryPrice) {
    throw new Error(`多头原生止损价 ${stopPrice} 不得高于或等于开仓均价 ${position.entryPrice}`);
  }
  if (position.side === "short" && stopPrice <= position.entryPrice) {
    throw new Error(`空头原生止损价 ${stopPrice} 不得低于或等于开仓均价 ${position.entryPrice}`);
  }
  const clientOrderId = `eqsl-${position.positionId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 20)}-${Date.now().toString(36)}`;
  const placed = await client.placeProtectiveStop(
    position.contract,
    position.side,
    stopPrice,
    clientOrderId,
  );
  const orderId = String(placed || "").trim();
  if (!orderId) throw new Error("交易所未返回原生止损订单号");
  if (typeof client.getProtectiveStop === "function") {
    const verified = await client.getProtectiveStop(position.contract, orderId).catch(() => null);
    if (!verified || !protectiveStopMatches(verified, { contract: position.contract, side: position.side, price: stopPrice }, Date.now())) {
      throw new Error(`原生止损单 ${orderId} 核验未通过`);
    }
  }
  const nextMeta = { ...(position.metadata || {}), stopLoss: stopPrice, nativeStopOrderId: orderId };
  await dbClient.execute({
    sql: "UPDATE tokenized_stock_contract_positions SET stop_loss=?, native_stop_order_id=?, metadata_json=?, updated_at=? WHERE position_id=?",
    args: [stopPrice, orderId, encodeJson(nextMeta), new Date().toISOString(), position.positionId],
  });
  position.stopLoss = stopPrice;
  position.nativeStopOrderId = orderId;
  position.metadata = nextMeta;
  return orderId;
}
async function assertTokenizedAccountPermission() {
  const safetyMode = await getRuntimeStringUncached("OPERATION_SAFETY_MODE", process.env.OPERATION_SAFETY_MODE || "normal", dbClient);
  if (safetyMode !== "normal" || await getAccountHalt(dbClient)) throw new Error("账户安全模式禁止增加风险");
}

async function recoverTokenizedOrder(order: TokenizedOrder, client: ExecutionClient) {
  return reconcileTokenizedOrder(dbClient, client, order, settleTokenizedOrder);
}

export async function recoverTokenizedStockContractOrders(options: { client?: ExecutionClient } = {}) {
  const environment = quantEnvironment();
  const ownership = await readTokenizedStockExecutionOwnership(dbClient, environment.id);
  if (!ownership.pending.length) return [];
  assertQuantEnvironment(environment.network, environment.id);
  const client = options.client || createExchangeClientForExecutionMode(environment.network);
  const results: { clientOrderId: string; status: string; reason?: string }[] = [];
  for (const item of ownership.pending) {
    const release = tryAcquireTradeExecution(item.symbol, false);
    if (!release) continue;
    try {
      const order = await readTokenizedOrder(dbClient, item.clientOrderId, "client_order_id");
      if (order) results.push({ clientOrderId: item.clientOrderId, status: await recoverTokenizedOrder(order, client) });
    } catch (error) {
      results.push({ clientOrderId: item.clientOrderId, status: "uncertain", reason: message(error) });
    } finally { release(); }
  }
  return results;
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function readRealOrderResult(order: TokenizedOrder, action: TokenizedOrder["action"], identity: string, client?: ExecutionClient) {
  const context: TokenizedOrderContext = JSON.parse(order.context_json);
  if (order.action !== action || context.identity !== identity) throw new Error("幂等键已用于另一个请求");
  const mode = recordedRealMode(context.position);
  if (!mode) throw new Error("委托缺少可核验交易网络");
  assertQuantEnvironment(mode, order.environment);
  const status = ["completed", "unfilled", "aborted"].includes(order.status) ? order.status
    : await recoverTokenizedOrder(order, client || createExchangeClientForExecutionMode(mode));
  if (status !== "completed") throw new Error(status === "unfilled" ? "订单已终结且零成交" : status === "aborted" ? "订单未发送" : "订单等待交易所成交核对");
  const position = await loadTokenizedPosition(dbClient, context.position.positionId);
  const final = await readTokenizedOrder(dbClient, order.client_order_id, "client_order_id");
  const trade = final?.order_id ? await loadTokenizedTrade(dbClient, final.order_id, "order_id", context.position.positionId) : undefined;
  if (!position || !trade) throw new Error("已结算订单缺少持仓或流水");
  return { position, trade };
}

export async function executeTokenizedStockContractOpen(
  input: TokenizedStockContractOpenInput,
  options: { client?: ExecutionClient } = {},
): Promise<TokenizedStockContractOpenResult> {
  await ensureStorage();
  const settings = await getTokenizedStockContractSettings();
  const normalized = normalizeTokenizedStockContract(input.symbol);
  const identity = JSON.stringify([normalized.contract, input.side, input.leverage, input.marginUsdt]);
  const stored = input.idempotencyKey ? await readTokenizedOrder(dbClient, input.idempotencyKey, "idempotency_key") : undefined;
  let risk = await evaluateTokenizedStockContractRisk(input);
  const real = settings.executionMode !== "dry_run" || !!stored;
  let release: (() => void) | null = null;
  let prepared: TokenizedOrder | undefined;
  let submitting = false;
  try {
    release = tryAcquireTradeExecution(normalized.baseSymbol, true);
    if (!release) throw new Error("账户增仓或该合约操作正在执行");
    if (stored) return { success: true, duplicate: true, dryRun: false, message: "返回已核对的开仓结果", risk,
      ...(await readRealOrderResult(stored, "open", identity, options.client)) };
    const duplicate = await findDuplicatePosition(input.idempotencyKey);
    if (duplicate) {
      if (duplicate.contract !== normalized.contract || duplicate.side !== input.side || duplicate.leverage !== input.leverage ||
          (duplicate.metadata?.executionMode === "dry_run") !== !real)
        throw new Error("幂等键已用于另一个开仓请求");
      if (real) {
        const mode = recordedRealMode(duplicate);
        if (!mode || typeof duplicate.metadata?.executionEnvironment !== "string") throw new Error("旧版实盘持仓需要先核验账户归属");
        assertQuantEnvironment(mode, duplicate.metadata.executionEnvironment);
      }
      return { success: true, duplicate: true, dryRun: !real, message: "幂等键已处理，返回已有美股代币合约持仓", risk, position: duplicate };
    }
    if (input.idempotencyKey && await loadTokenizedTrade(dbClient, input.idempotencyKey, "idempotency_key"))
      throw new Error("幂等键已被另一笔交易使用");
    if (input.side !== "long" && input.side !== "short") throw new Error("开仓方向无效");
    if (real && !Number.isFinite(input.confidence)) throw new Error("开仓置信度无效");

    const mode = settings.executionMode;
    const environment = mode === "dry_run" ? undefined : assertQuantEnvironment(mode);
    const client = mode === "dry_run" ? undefined : options.client || createExchangeClientForExecutionMode(mode);
    if (client && environment) {
      await withRuntimeConfigSnapshot(() => assertTokenizedExecutionMode(environment), dbClient);
      await assertTokenizedAccountPermission();
    }
    const info = await client?.getContractInfo?.(normalized.contract);
    const multiplier = client ? readContractQuantityRules(info, "market").multiplier : 1;
    const markStartedAt = Date.now();
    const trusted = client ? { ...input, session: classifyTokenizedStockSession(new Date(markStartedAt)),
      market: await resolveTrustedExecutionMarket(client, normalized.contract, multiplier) } : input;
    risk = await evaluateTokenizedStockContractRisk(trusted);
    await recordRiskEvent({ risk, side: input.side, metadata: {
      source: input.source, llmDecisionId: input.llmDecisionId, idempotencyKey: input.idempotencyKey,
    } });
    if (!risk.allowed) throw new Error(risk.reasons.map(reason => reason.message).join("，"));
    const stopLossVal = toOptionalPositive(input.stopLoss);
    const takeProfitVal = toOptionalPositive(input.takeProfit);
    const riskUsdVal = toOptionalPositive(input.riskUsd);
    const maxHoldingHoursVal = toOptionalPositive(input.maxHoldingHours ?? settings.maxHoldingHours);
    const timestamp = new Date(Date.now()).toISOString();
    const position = {
      positionId: `tsc_${randomUUID()}`, assetClass: "tokenized_equity_derivative", symbol: normalized.symbol,
      contract: normalized.contract, side: input.side, status: "OPEN", leverage: input.leverage,
      quantity: 0, entryPrice: 0, markPrice: 0, marginUsdt: 0, notionalUsdt: 0, unrealizedPnl: 0,
      stopLoss: stopLossVal, takeProfit: takeProfitVal, nativeStopOrderId: null,
      riskUsd: riskUsdVal, maxHoldingHours: maxHoldingHoursVal,
      openedAt: timestamp, updatedAt: timestamp, source: input.source || "tokenized_stock_contract",
      llmDecisionId: input.llmDecisionId, idempotencyKey: input.idempotencyKey,
      metadata: { session: risk.session, riskWarnings: risk.warnings, market: trusted.market,
        stopLoss: stopLossVal, takeProfit: takeProfitVal, riskUsd: riskUsdVal, maxHoldingHours: maxHoldingHoursVal,
        llmDecisionId: input.llmDecisionId, executionMode: mode, executionEnvironment: environment?.id, quantoMultiplier: multiplier },
    } satisfies TokenizedStockContractPosition;
    const requestedQuantity = risk.exposure.notionalUsdt / (risk.market.price * multiplier);
    if (!client || !environment) {
      const order = { id: `dry_run-${position.positionId}`, dryRun: true };
      const tx = await dbClient.transaction("write");
      try {
        const settled = await settleOpen(tx, position, { orderId: order.id, quantity: requestedQuantity, price: risk.market.price, fills: [] });
        await tx.commit();
        return { success: true, dryRun: true, message: "美股代币合约 dry-run 开仓已写入独立账本", risk, position: settled, order };
      } finally { tx.close(); }
    }
    assertQuantLeverage(input.leverage, info);
    const rules = readContractQuantityRules(info, "market");
    const quantity = floorOrderQuantity(requestedQuantity, rules.step, rules.max);
    assertOrderQuantity(quantity, rules);
    const hasPosition = await verifyTokenizedExchangePosition(client, normalized.contract, environment, input.leverage);
    await assertTokenizedAccountSafety(client, input.marginUsdt);
    prepared = await claimTokenizedOrder(dbClient, environment, "open", {
      contract: normalized.contract, size: input.side === "long" ? quantity : -quantity,
      reduceOnly: false, expectedLeverage: input.leverage,
    }, { identity, position, source: position.source, llmDecisionId: input.llmDecisionId, multiplier }, input.idempotencyKey);
    if (!hasPosition) {
      assertQuantEnvironment(environment.network, environment.id);
      await withRuntimeConfigSnapshot(() => assertTokenizedExecutionMode(environment), dbClient);
      await assertTokenizedAccountPermission();
      assertQuantLeverageConfirmation(await client.setLeverage?.(normalized.contract, input.leverage), input.leverage, risk.exposure.notionalUsdt);
    }
    submitting = true;
    const order = await submitTokenizedOrder(dbClient, client, prepared, async () => {
      const session = classifyTokenizedStockSession(new Date(Date.now()));
      const { value: finalRisk, digest } = await withRuntimeConfigSnapshot(async () => {
        await assertTokenizedExecutionMode(environment);
        return evaluateTokenizedStockContractRisk({ ...trusted, session });
      }, dbClient);
      if (!finalRisk.allowed) throw new Error("美股代币下单期间风险参数或时段发生变化");
      const allowedCryptoRestingIds = await readKnownCryptoRestingOrderIds(environment.id);
      await assertPendingOrdersReduceOnly(client, allowedCryptoRestingIds);
      await verifyTokenizedExchangePosition(client, normalized.contract, environment, input.leverage);
      await assertTokenizedAccountSafety(client, input.marginUsdt);
      await assertRuntimeConfigSnapshot(digest, dbClient);
      await assertTokenizedAccountPermission();
      assertQuantEnvironment(environment.network, environment.id);
      if (Date.now() - markStartedAt >= 15_000) throw new Error("美股代币下单行情已过期");
    });
    const settledResult = await readRealOrderResult(prepared, "open", identity, client);
    if (settledResult.position.stopLoss && typeof client.placeProtectiveStop === "function") {
      try {
        await attachVerifiedNativeStop(client, settledResult.position, info);
      } catch (stopError) {
        release?.();
        release = null;
        await executeTokenizedStockContractClose(
          {
            positionId: settledResult.position.positionId,
            percent: 100,
            source: "native_stop_attach_failed",
            llmDecisionId: input.llmDecisionId,
          },
          { client },
        ).catch(() => null);
        throw new Error(`原生止损挂单失败，已执行紧急平仓保护: ${message(stopError)}`);
      }
    }
    return { success: true, dryRun: false, message: "美股代币合约开仓成交已入账", risk, order, ...settledResult };
  } catch (error) {
    if (prepared && !submitting) await dbClient.execute({
      sql: "UPDATE tokenized_stock_contract_orders SET status='aborted',last_error=? WHERE client_order_id=? AND status='prepared'",
      args: [message(error), prepared.client_order_id],
    });
    return { success: false, message: message(error), risk, order: prepared ? { clientOrderId: prepared.client_order_id } : undefined };
  } finally { release?.(); }
}

export async function executeTokenizedStockContractClose(
  input: TokenizedStockContractCloseInput,
  options: { client?: ExecutionClient } = {},
): Promise<TokenizedStockContractCloseResult> {
  await ensureStorage();
  const percent = input.percent ?? 100;
  const identity = JSON.stringify([input.positionId, percent]);
  const existing = input.idempotencyKey ? await readTokenizedOrder(dbClient, input.idempotencyKey, "idempotency_key") : undefined;
  const initial = await loadTokenizedPosition(dbClient, input.positionId);
  let release: (() => void) | null = null;
  let prepared: TokenizedOrder | undefined;
  try {
    if (!Number.isFinite(percent) || percent <= 0 || percent > 100) throw new Error("平仓比例必须大于 0 且不超过 100");
    if (!initial) throw new Error("未找到可平仓的美股代币合约持仓");
    release = tryAcquireTradeExecution(initial.contract, false);
    if (!release) throw new Error("该合约操作正在执行");
    if (existing) return { success: true, duplicate: true, dryRun: false, message: "返回已核对的平仓结果",
      ...(await readRealOrderResult(existing, "close", identity, options.client)) };
    const duplicate = input.idempotencyKey ? await loadTokenizedTrade(dbClient, input.idempotencyKey, "idempotency_key") : undefined;
    if (duplicate) {
      if (duplicate.type !== "close" || duplicate.positionId !== input.positionId || Number(duplicate.metadata?.percent) !== percent)
        throw new Error("幂等键已用于另一个请求");
      if (initial.metadata?.executionMode !== "dry_run") {
        const mode = recordedRealMode(initial);
        if (!mode || typeof initial.metadata?.executionEnvironment !== "string") throw new Error("旧版实盘持仓需要先核验账户归属");
        assertQuantEnvironment(mode, initial.metadata.executionEnvironment);
      }
      return { success: true, duplicate: true, message: "幂等键已处理，返回已有平仓流水", position: initial, trade: duplicate };
    }
    const position = await loadTokenizedPosition(dbClient, input.positionId);
    if (!position || position.status !== "OPEN") throw new Error("未找到可平仓的美股代币合约持仓");
    const context: TokenizedOrderContext = { identity, position, percent, multiplier: Number(position.metadata?.quantoMultiplier),
      source: input.source || "tokenized_stock_contract", llmDecisionId: input.llmDecisionId };
    if (position.metadata?.executionMode === "dry_run") {
      const price = input.price && input.price > 0 ? input.price : position.markPrice || position.entryPrice;
      const tx = await dbClient.transaction("write");
      try {
        const order = { id: `dry_run-close-${position.positionId}`, dryRun: true };
        const result = await settleClose(tx, { ...context, multiplier: context.multiplier || 1 },
          { orderId: order.id, quantity: position.quantity * percent / 100, price, fills: [] }, input.idempotencyKey);
        await tx.commit();
        return { success: true, dryRun: true, message: "美股代币合约 dry-run 平仓已入账", order, ...result };
      } finally { tx.close(); }
    }
    const mode = recordedRealMode(position);
    const environmentId = position.metadata?.executionEnvironment;
    if (!mode || typeof environmentId !== "string") throw new Error("旧版实盘持仓需要先核验账户归属");
    const environment = assertQuantEnvironment(mode, environmentId);
    const client = options.client || createExchangeClientForExecutionMode(mode);
    const rules = readContractQuantityRules(await client.getContractInfo?.(position.contract), "market");
    if (rules.multiplier !== context.multiplier) throw new Error("合约乘数发生变化，须先核对历史仓位");
    const { closeSize } = calculateCloseSizePlan({ quantity: position.quantity, percentage: percent,
      lotSize: rules.step, minSize: rules.min, maxSize: rules.max });
    if (closeSize < rules.min && closeSize !== position.quantity) throw new Error("减仓数量低于最小下单手数");
    const sameSide = (await getOpenPositions()).filter(row => row.contract === position.contract && row.side === position.side && row.metadata?.executionEnvironment === environment.id);
    if (closeSize < rules.step && sameSide.length > 1) throw new Error("共享交易所仓位的尾量不可使用全平接口");
    await verifyTokenizedExchangePosition(client, position.contract, environment);
    prepared = await claimTokenizedOrder(dbClient, environment, "close", {
      contract: position.contract, size: position.side === "long" ? -closeSize : closeSize, reduceOnly: true,
    }, context, input.idempotencyKey);
    const order = await submitTokenizedOrder(dbClient, client, prepared, async () => {
      await verifyTokenizedExchangePosition(client, position.contract, environment);
      assertQuantEnvironment(mode, environmentId);
    });
    const closeResult = await readRealOrderResult(prepared, "close", identity, client);
    if (
      closeResult.position.status === "CLOSED" &&
      position.nativeStopOrderId &&
      typeof client.cancelProtectiveStop === "function"
    ) {
      await client.cancelProtectiveStop(position.contract, position.nativeStopOrderId).catch(() => null);
    }
    return { success: true, dryRun: false, message: "美股代币合约减仓成交已入账", order, ...closeResult };
  } catch (error) {
    return { success: false, message: message(error), order: prepared ? { clientOrderId: prepared.client_order_id } : undefined };
  } finally { release?.(); }
}


async function refreshOpenPositionMarks(): Promise<void> {
	const positions = await getOpenPositions();
	const clients = new Map<string, ExecutionClient>();
	for (const position of positions) {
		try {
			const recordedMode = String(position.metadata?.executionMode || "dry_run");
			const executionMode = recordedMode === "testnet" || recordedMode === "live"
				? recordedMode
				: "dry_run";
			if (executionMode !== "dry_run") {
				const environment = position.metadata?.executionEnvironment;
				if (typeof environment !== "string") continue;
				assertQuantEnvironment(executionMode, environment);
			}
			let client = clients.get(executionMode);
			if (!client) {
				client = executionMode === "dry_run"
					? createExchangeClient() as ExecutionClient
					: createExchangeClientForExecutionMode(executionMode) as ExecutionClient;
				clients.set(executionMode, client);
			}
			if (!client.getFuturesTicker) continue;
			const ticker = await client.getFuturesTicker(position.contract);
			const markPrice = safeNumber(ticker.markPrice ?? ticker.last ?? ticker.price, 0);
			if (!(markPrice > 0)) continue;
			const quantoMultiplier = Math.max(0, safeNumber(position.metadata?.quantoMultiplier, 1)) || 1;
			const direction = position.side === "long" ? 1 : -1;
			const unrealizedPnl = (markPrice - position.entryPrice) * position.quantity * quantoMultiplier * direction;
			await dbClient.execute({
				sql: `UPDATE tokenized_stock_contract_positions
				      SET mark_price = ?, unrealized_pnl = ?, updated_at = ?
				      WHERE position_id = ? AND status = 'OPEN' AND quantity = ? AND entry_price = ?`,
				args: [markPrice, unrealizedPnl, new Date().toISOString(), position.positionId, position.quantity, position.entryPrice],
			});
		} catch {}
	}
}

export async function getTokenizedStockContractState(
	options: { tradesLimit?: number; refreshMarket?: boolean } = {},
): Promise<TokenizedStockContractState> {
	await ensureStorage();
	if (options.refreshMarket) await refreshOpenPositionMarks();
	const tradesLimit = Math.max(1, Math.min(500, Math.floor(options.tradesLimit || 50)));
	const [positionsRes, tradesRes] = await Promise.all([
		dbClient.execute({
			sql: "SELECT * FROM tokenized_stock_contract_positions WHERE status = 'OPEN' ORDER BY opened_at ASC",
			args: [],
		}),
		dbClient.execute({
			sql: "SELECT * FROM tokenized_stock_contract_trades ORDER BY timestamp DESC, id DESC LIMIT ?",
			args: [tradesLimit],
		}),
	]);
	return {
		positions: (positionsRes.rows as unknown as Record<string, unknown>[]).map(
			toPosition,
		),
		trades: (tradesRes.rows as unknown as Record<string, unknown>[]).map(toTrade),
		generatedAt: new Date().toISOString(),
	};
}

export interface TokenizedStockProtectionAction {
	positionId: string;
	symbol: string;
	action:
		| "stop_reattached"
		| "breakeven_moved"
		| "weekend_closed"
		| "stop_loss_closed"
		| "take_profit_closed"
		| "max_holding_closed"
		| "error";
	detail: string;
}

export async function syncTokenizedStockPositionProtections(options: {
	client?: ExecutionClient;
	nowMs?: number;
} = {}): Promise<TokenizedStockProtectionAction[]> {
	await ensureStorage();
	const nowMs = options.nowMs ?? Date.now();
	const settings = await getTokenizedStockContractSettings();
	const session = classifyTokenizedStockSession(new Date(nowMs));
	const positions = await getOpenPositions();
	if (!positions.length) return [];
	const actions: TokenizedStockProtectionAction[] = [];
	const clients = new Map<string, ExecutionClient>();

	for (const position of positions) {
		try {
			const recordedMode = String(position.metadata?.executionMode || "dry_run");
			const executionMode =
				recordedMode === "testnet" || recordedMode === "live" ? recordedMode : "dry_run";
			let client = options.client || clients.get(executionMode);
			if (!client) {
				client =
					executionMode === "dry_run"
						? (createExchangeClient() as ExecutionClient)
						: (createExchangeClientForExecutionMode(executionMode) as ExecutionClient);
				clients.set(executionMode, client);
			}

			let markPrice = position.markPrice || position.entryPrice;
			if (typeof client.getFuturesTicker === "function") {
				const ticker = await client.getFuturesTicker(position.contract).catch(() => null);
				const livePrice = safeNumber(ticker?.markPrice ?? ticker?.last ?? ticker?.price, 0);
				if (livePrice > 0) markPrice = livePrice;
			}
			const quantoMultiplier = Math.max(0, safeNumber(position.metadata?.quantoMultiplier, 1)) || 1;
			const dir = position.side === "long" ? 1 : -1;
			const unrealizedPnl = (markPrice - position.entryPrice) * position.quantity * quantoMultiplier * dir;
			await dbClient.execute({
				sql: `UPDATE tokenized_stock_contract_positions
				      SET mark_price = ?, unrealized_pnl = ?, updated_at = ?
				      WHERE position_id = ? AND status = 'OPEN' AND quantity = ?`,
				args: [markPrice, unrealizedPnl, new Date(nowMs).toISOString(), position.positionId, position.quantity],
			});

			// 0. Pre-weekend gap protection close
			if (
				settings.weekendGuardMode === "close_before_weekend" &&
				isUsEquityPreWeekendWindow(session)
			) {
				const res = await executeTokenizedStockContractClose(
					{
						positionId: position.positionId,
						percent: 100,
						price: markPrice,
						source: "equity_pre_weekend_guard",
					},
					{ client },
				);
				actions.push({
					positionId: position.positionId,
					symbol: position.symbol,
					action: res.success ? "weekend_closed" : "error",
					detail: res.success
						? `周五尾盘防跳空保护触发，已平仓 @ ${markPrice}`
						: `周五尾盘平仓失败: ${res.message}`,
				});
				continue;
			}

			// 1. Breakeven stop re-anchor when unrealized profit >= breakevenRMultiple * R
			const initialStop = toOptionalPositive(position.metadata?.initialStopLoss ?? position.stopLoss);
			const alreadyBreakeven = position.metadata?.breakevenMoved === true;
			if (
				!alreadyBreakeven &&
				settings.breakevenRMultiple > 0 &&
				initialStop &&
				position.entryPrice > 0
			) {
				const initialRiskDist = Math.abs(position.entryPrice - initialStop);
				const favorableMove = (markPrice - position.entryPrice) * dir;
				if (initialRiskDist > 0 && favorableMove >= initialRiskDist * settings.breakevenRMultiple) {
					const feeBuffer = position.entryPrice * 0.0012;
					const info = await client.getContractInfo?.(position.contract).catch(() => undefined);
					const tick = safeNumber(info?.priceTick ?? info?.tickSize ?? 0.01, 0.01);
					const rawBeStop = position.side === "long" ? position.entryPrice + feeBuffer : position.entryPrice - feeBuffer;
					const beStop = alignOrderPrice(rawBeStop, tick, position.side === "long" ? "up" : "down");
					const validBe =
						(position.side === "long" && beStop < markPrice && beStop > (position.stopLoss || 0)) ||
						(position.side === "short" && beStop > markPrice && beStop < (position.stopLoss || Infinity));
					if (validBe) {
						const prevOrderId = position.nativeStopOrderId;
						position.stopLoss = beStop;
						const nextMeta = {
							...(position.metadata || {}),
							initialStopLoss: initialStop,
							stopLoss: beStop,
							breakevenMoved: true,
							breakevenMovedAt: new Date(nowMs).toISOString(),
						};
						position.metadata = nextMeta;
						if (executionMode !== "dry_run" && typeof client.placeProtectiveStop === "function") {
							if (prevOrderId && typeof client.cancelProtectiveStop === "function") {
								await client.cancelProtectiveStop(position.contract, prevOrderId).catch(() => null);
							}
							await attachVerifiedNativeStop(client, position, info);
						} else {
							await dbClient.execute({
								sql: "UPDATE tokenized_stock_contract_positions SET stop_loss=?, metadata_json=?, updated_at=? WHERE position_id=?",
								args: [beStop, encodeJson(nextMeta), new Date(nowMs).toISOString(), position.positionId],
							});
						}
						actions.push({
							positionId: position.positionId,
							symbol: position.symbol,
							action: "breakeven_moved",
							detail: `浮盈达到 ${settings.breakevenRMultiple}R，止损已上移至保本价 ${beStop}`,
						});
					}
				}
			}

			// 2. Real mode: ensure Binance native protective stop is alive
			if (executionMode !== "dry_run" && position.stopLoss && typeof client.placeProtectiveStop === "function") {
				let stopAlive = false;
				if (position.nativeStopOrderId && typeof client.getProtectiveStop === "function") {
					const verified = await client
						.getProtectiveStop(position.contract, position.nativeStopOrderId)
						.catch(() => null);
					stopAlive = Boolean(
						verified &&
							protectiveStopMatches(
								verified,
								{ contract: position.contract, side: position.side, price: position.stopLoss },
								nowMs,
							),
					);
				}
				if (!stopAlive) {
					const info = await client.getContractInfo?.(position.contract).catch(() => undefined);
					const newOrderId = await attachVerifiedNativeStop(client, position, info);
					if (newOrderId) {
						actions.push({
							positionId: position.positionId,
							symbol: position.symbol,
							action: "stop_reattached",
							detail: `已补挂币安原生止损单 ${newOrderId} @ ${position.stopLoss}`,
						});
					}
				}
			}

			// 2. Dry-run stop-loss trigger (in real mode, native STOP_MARKET executes on exchange)
			if (
				executionMode === "dry_run" &&
				position.stopLoss &&
				((position.side === "long" && markPrice <= position.stopLoss) ||
					(position.side === "short" && markPrice >= position.stopLoss))
			) {
				const res = await executeTokenizedStockContractClose(
					{
						positionId: position.positionId,
						percent: 100,
						price: markPrice,
						source: "equity_stop_loss",
					},
					{ client },
				);
				actions.push({
					positionId: position.positionId,
					symbol: position.symbol,
					action: res.success ? "stop_loss_closed" : "error",
					detail: res.success
						? `模拟止损触发平仓 @ ${markPrice}`
						: `模拟止损平仓失败: ${res.message}`,
				});
				continue;
			}

			// 3. Take-profit trigger
			if (
				position.takeProfit &&
				((position.side === "long" && markPrice >= position.takeProfit) ||
					(position.side === "short" && markPrice <= position.takeProfit))
			) {
				const res = await executeTokenizedStockContractClose(
					{
						positionId: position.positionId,
						percent: 100,
						price: markPrice,
						source: "equity_take_profit",
					},
					{ client },
				);
				actions.push({
					positionId: position.positionId,
					symbol: position.symbol,
					action: res.success ? "take_profit_closed" : "error",
					detail: res.success
						? `触发目标止盈 ${position.takeProfit}，已平仓 @ ${markPrice}`
						: `目标止盈平仓失败: ${res.message}`,
				});
				continue;
			}

			// 4. Max holding hours expiry
			const openedMs = Date.parse(position.openedAt);
			const holdingHours = Number.isFinite(openedMs) ? (nowMs - openedMs) / 3_600_000 : 0;
			if (position.maxHoldingHours && holdingHours >= position.maxHoldingHours) {
				const res = await executeTokenizedStockContractClose(
					{
						positionId: position.positionId,
						percent: 100,
						price: markPrice,
						source: "equity_max_holding_timeout",
					},
					{ client },
				);
				actions.push({
					positionId: position.positionId,
					symbol: position.symbol,
					action: res.success ? "max_holding_closed" : "error",
					detail: res.success
						? `持仓达 ${holdingHours.toFixed(1)}h 上限 (${position.maxHoldingHours}h)，已自动平仓`
						: `超时平仓失败: ${res.message}`,
				});
			}
		} catch (error) {
			actions.push({
				positionId: position.positionId,
				symbol: position.symbol,
				action: "error",
				detail: message(error),
			});
		}
	}
	return actions;
}

export const __tokenizedStockContractTradingTesting = {
	ensureStorage,
};
