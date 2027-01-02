import { insideXsecProtection, priceXsec, repriceXsecPassiveRetry, type XsecBounds } from "./xsecExecution";
import { closingOrderDeadline } from "../marketDiscovery/equitySupply";
import { assertDispatchOpen, finalAuthorization, type LocalCheck } from "./dispatchSafety";
import { assertConditionalRiskClear } from "./conditionalRisk";
import { checkEquityEntry, type EquityEntryWindow } from "./equityEntryFreshness";
import {linkManualReceipt} from "../api/manualReceipts";
import { isProxyEntry, proxyMessages, proxyStopBlock, readProxyStops } from "./equityProxyCooldown";
import {US_EQUITY_CRYPTO_PROXY_BASES,US_EQUITY_IBS_CORE_BASES} from "./usEquityThreeEngines";
import { assertEntryAuthorized, entryRestriction, revocationReason, verifyEntryReceipt } from "./instrumentEntryGuard";
import { randomBytes, randomUUID } from "node:crypto";
import { createClient } from "../database/runtimeClient";
import {
	createExchangeClient,
	createExchangeClientForExecutionMode,
} from "./exchangeClient";
import { addOrderQuantities, alignOrderPrice, assertOrderQuantity, contractNumber, floorOrderQuantity, meetsMinimumNotional, parseFilledOrder, protectedIocPrice, readContractQuantityRules, subtractOrderQuantity } from "../utils/orderUtils";
import { assertQuantEnvironment, checkExecutionOwner, quantEnvironment, type QuantEnvironment } from "../quant/environment";
import { isTokenizedStockModuleEnabled } from "../config/tokenizedStockModule";
import { getExchangeCapabilities } from "./exchangeCapabilities";
import { equityRestingTimings } from "./equityRestingTimings";
import { assertQuantLeverage, assertQuantLeverageConfirmation } from "../quant/leverage";
import { calculateCloseSizePlan } from "../utils/closeSizePlan";
import { validateExchangePositions } from "../utils/positionStateUtils";
import { captureTradeExecutionState, isPositionSnapshotCurrent, tryAcquirePositionReconciliation, tryAcquireTradeExecution } from "../utils/tradeExecutionLock";
import { assertRuntimeConfigSnapshot, getRuntimeString, getRuntimeStringUncached, withRuntimeConfigSnapshot } from "../utils/runtimeConfig";
import { riskConfigRevision } from "../quant/riskConfigRevision";
import { latchAccountHalt, assertAccountRiskIncreaseAllowed, effectiveAccountSafetyMode, getAccountHalt, inspectAndApplyAccountSafety, isFreshVerifiedLiveAccountRisk, isVerifiedAccountDrawdownBlocked, type AccountSafetyInput, type LiveAccountRisk } from "./accountSafety";
import { evaluateCurrentEventRisk } from "./eventRiskOverlay";
import { acquireAdmission, type Admission } from "../portfolio/admission";
import { OrderNotSubmittedError } from "./orderSubmissionError";
import { ProtectiveStopAlreadyExistsError, ProtectiveStopPositionMissingError, ProtectiveStopTriggerCrossedError } from "./protectiveStopConflict";
import type { ExecutionFill, ExecutionFillRange } from "./executionFills";
import { assertPendingOrdersReduceOnly, ManagedRestingOrders, type PendingOrderRisk } from "./pendingOrderRisk";
import { protectiveStopMatches, type ProtectiveStopDetails } from "./protectiveStopDetails";
import { syncNativeTakeProfitForContract } from "./nativeTakeProfit";
import { isExternalObserveOnlyPosition, isUsEquityExchangeSymbol } from "./externalPositionPolicy";
import { readTokenizedStockExecutionOwnership, TOKENIZED_ORDER_SCHEMA } from "./tokenizedStockOrderOwnership";
import { claimTokenizedOrder, readTokenizedOrder, reconcileTokenizedOrder, submitTokenizedOrder,
  type TokenizedFill, type TokenizedOrder, type TokenizedOrderContext } from "./tokenizedStockOrderExecution";
import { getLatestTokenizedStockContextSnapshot } from "./tokenizedStockContextService";
import {
	type TokenizedStockContractExecutionMode,
	type TokenizedStockContractRef,
	getTokenizedStockContractSettings,
	getUsEquitySector,
	isTokenizedStockLiveExecutionAllowed,
	isTokenizedStockContractSymbol,
	isUsEquityThreeEngineStrategy,
	normalizeTokenizedStockContract,
	occupiedEquityContracts,
	DEFAULT_MAX_CONCURRENT_POSITIONS,
	DEFAULT_RESTING_MAX_CONCURRENT,
	resolveThreeEngineMarginCaps,
} from "./tokenizedStockContractConfig";
import {
	type TokenizedStockSessionInfo,
	classifyTokenizedStockSession,
	getSessionRiskProfile,
	isUsEquityIntradayCloseWindow,
	isUsEquityPreWeekendWindow,
} from "./tokenizedStockContractSession";

type DbClient = ReturnType<typeof createClient>;

export type TokenizedStockContractSide = "long" | "short";
export type TokenizedStockContractStatus = "OPEN" | "CLOSED";
export type TokenizedStockContractReasonSeverity = "block" | "warn";

export interface TokenizedStockContractMarketInput {
	exchangeTimestamp?: number | null;
	price: number;
	markPrice?: number;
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
	xsecBounds?: XsecBounds;
	symbol: string;
	side: TokenizedStockContractSide;
	leverage: number;
	marginUsdt: number;
	confidence: number;
	market: TokenizedStockContractMarketInput;
	stopLoss?: number;
	takeProfit?: number;
	riskUsd?: number;
	atrPct?: number;
	maxHoldingHours?: number;
	session?: TokenizedStockSessionInfo;
	strategy?: string;
	source?: string;
	llmDecisionId?: string;
	idempotencyKey?: string;
}

export function isTokenizedStockAutoManagePaused(position: Pick<TokenizedStockContractPosition, "metadata"> | null | undefined): boolean {
	const meta = (position?.metadata && typeof position.metadata === "object" ? position.metadata : {}) as Record<string, any>;
	return Boolean(
		meta.manualProtection?.pauseAutoManage === true ||
		meta.manualTimeoutOverride?.pauseAutoManage === true ||
		meta.autoManagePaused === true,
	);
}

function isThreeEngineTokenizedPosition(position: Pick<TokenizedStockContractPosition, "source" | "metadata">): boolean {
	const meta = (position.metadata && typeof position.metadata === "object" ? position.metadata : {}) as Record<string, any>;
	return (
		isUsEquityThreeEngineStrategy(String(meta.strategy || "")) ||
		isUsEquityThreeEngineStrategy(String(position.source || ""))
	);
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
  getOpenOrders?: (contract?:string)=>Promise<unknown[]>;
  getOpenConditionalOrders?: (contract?:string)=>Promise<unknown[]>;
	setLeverage?: (contract: string, leverage: number) => Promise<unknown>;
	placeOrder?: (params: {
		contract: string;
		size: number;
		price?: number;
		tif?: "ioc" | "gtc" | "gtx";
		reduceOnly?: boolean;
		clientOrderId?: string;
		expectedLeverage?: number;
		beforeSend?: () => Promise<void>;
	}) => Promise<{ id?: string | number; status?: string; submissionReceipt?: { filled?: number } } & Record<string, unknown>>;
	cancelOrder?: (orderId: string, contract?: string) => Promise<unknown>;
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
	getProtectiveStopByClientId?: (contract: string, clientOrderId: string) => Promise<ProtectiveStopDetails | null>;
	findProtectiveStop?: (contract: string, side: "long" | "short") => Promise<ProtectiveStopDetails | null>;
	cancelProtectiveStop?: (contract: string, orderId: string) => Promise<unknown>;
	placeNativeTakeProfit?: (contract: string, side: "long" | "short", triggerPrice: number, clientOrderId?: string) => Promise<string>;
	findNativeTakeProfit?: (contract: string, side: "long" | "short") => Promise<{ id: string; contract: string; side: "long" | "short"; triggerPrice: number; active: boolean } | null>;
	cancelNativeTakeProfit?: (contract: string, orderId: string) => Promise<unknown>;
};

export type TokenizedStockRestingOrderStatus =
	| "preparing"
	| "uncertain"
	| "open"
	| "filled"
	| "partially_filled"
	| "cancelled"
	| "expired"
	| "failed";

export interface TokenizedStockRestingOrder {
	id: string;
	environment: string;
	executionMode: "dry_run" | "testnet" | "live";
	symbol: string;
	contract: string;
	side: TokenizedStockContractSide;
	orderId: string | null;
	limitPrice: number;
	quantity: number;
	leverage: number;
	marginUsdt: number;
	notionalUsdt: number;
	stopLoss: number;
	takeProfit: number | null;
	invalidationPrice: number;
	runawayPrice: number;
	ttlMinutes: number;
	expiresAt: string;
	maxHoldingHours: number | null;
	strategy: string | null;
	source: string;
	llmDecisionId?: string;
	intentNote: string | null;
	status: TokenizedStockRestingOrderStatus;
	filledQuantity: number;
	avgFillPrice: number | null;
	cancelReason: string | null;
	positionId: string | null;
	createdAt: string;
	updatedAt: string;
	metadata?: Record<string, unknown>;
}

// Manual, repriced, paused and partially executed orders are never AI cancellation targets.
export function canPlannerCancelRestingOrder(order: TokenizedStockRestingOrder) {
	return order.status === "open" && !!order.orderId && !!order.llmDecisionId && order.filledQuantity === 0 &&
		!order.metadata?.autoManagePaused && !order.metadata?.manualProtection &&
		(order.source === "us_equity_portfolio_planner:gtx" ||
			(!!order.strategy && order.source === `us_equity_quant_ai:${order.strategy}:gtx`));
}

export interface TokenizedStockRestingOrderInput {
	xsecBounds?: XsecBounds;
	symbol: string;
	side: TokenizedStockContractSide;
	limitPrice: number;
	stopLoss: number;
	takeProfit?: number;
	leverage: number;
	marginUsdt: number;
	confidence: number;
	ttlMinutes?: number;
	invalidationPrice?: number;
	maxHoldingHours?: number;
	market?: TokenizedStockContractMarketInput;
	session?: TokenizedStockSessionInfo;
	strategy?: string;
	source?: string;
	llmDecisionId?: string;
	intentNote?: string;
	allowExistingPositionAdd?: boolean;
	bypassRestingEnabledGate?: boolean;
	pauseAutoManage?: boolean;
}

type XsecRejectedLimits = {
	quantity: number;
	marginUsdt: number;
	riskUsd: number;
	stopLoss: number;
	takeProfit: number;
};

type XsecRetry = XsecRejectedLimits & {
	executionMode: TokenizedStockContractExecutionMode;
	scope: string;
	revision: number;
	mode: string;
	runtimeDigest: string;
	runtimeRevision: string;
};

export interface TokenizedStockRestingOrderResult {
	rejectedXsec?: XsecRejectedLimits;
 state?:string; intentId?:string;
	success: boolean;
	dryRun?: boolean;
	reasonCode?: string;
	message: string;
	order?: TokenizedStockRestingOrder;
}

export interface TokenizedStockRestingSyncSummary {
	checked: number;
	settled: number;
	cancelled: number;
	actions: Array<{
		id: string;
		symbol: string;
		action: "filled" | "partially_filled" | "cancelled" | "expired" | "rejected" | "error";
		detail: string;
	}>;
}

export interface TokenizedStockContractOpenResult {
 state?:string; intentId?:string;
	success: boolean;
	duplicate?: boolean;
	dryRun?: boolean;
	message: string;
	risk: TokenizedStockContractRiskResult;
	position?: TokenizedStockContractPosition;
	order?: unknown;
}

export interface TokenizedStockContractCloseResult {
 state?:string; intentId?:string;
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
		exchangeTimestamp: Number(book.exchangeTimestamp) || null,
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

export interface UsEquityProtectedIocPlan {
	useProtectedIoc: boolean;
	limitPrice?: number;
	tif?: "ioc";
	referencePrice: number;
	protectionBps: number;
	priceTick: number;
}

/**
 * Compute adaptive protected LIMIT IOC parameters for US Equity immediate entries:
 * - Protection band: clamp(0.25 * ATR%, 25 bps, 50 bps); default 35 bps when ATR% unavailable.
 * - Uses fresh top-of-book ask (long) / bid (short) aligned inward to contract price tick.
 * - Falls back to market order if contract metadata has no positive priceTick.
 */
export function computeUsEquityProtectedIocPlan(input: {
	side: TokenizedStockContractSide;
	market: TokenizedStockContractMarketInput;
	contractInfo?: Record<string, unknown>;
	atrPct?: number;
}): UsEquityProtectedIocPlan {
	const atrPct = safeNumber(input.atrPct, 0);
	const protectionBps =
		atrPct > 0
			? Math.max(25, Math.min(50, Math.round(atrPct * 100 * 0.25)))
			: 35;
	const refPrice =
		input.side === "long"
			? safeNumber(input.market.ask, 0) || safeNumber(input.market.price, 0)
			: safeNumber(input.market.bid, 0) || safeNumber(input.market.price, 0);
	const priceTick = safeNumber(
		input.contractInfo?.priceTick ??
			input.contractInfo?.tickSize ??
			input.contractInfo?.orderPriceRound ??
			input.contractInfo?.order_price_round,
		0,
	);
	if (!(priceTick > 0) || !(refPrice > 0)) {
		return {
			useProtectedIoc: false,
			referencePrice: refPrice,
			protectionBps,
			priceTick,
		};
	}
	const limitPrice = protectedIocPrice(
		refPrice,
		protectionBps / 100,
		priceTick,
		input.side,
		"inward",
	);
	return {
		useProtectedIoc: true,
		limitPrice,
		tif: "ioc",
		referencePrice: refPrice,
		protectionBps,
		priceTick,
	};
}

export function evaluateUsEquityIocRetry(input: {
	side: TokenizedStockContractSide;
	signalPrice: number;
	latestReferencePrice: number;
	stopLoss?: number | null;
}): {
	allowed: boolean;
	adverseDriftPct: number;
	maxAdverseDriftPct: number;
	reason: string;
} {
	if (!(input.signalPrice > 0) || !(input.latestReferencePrice > 0)) {
		return {
			allowed: false,
			adverseDriftPct: 0,
			maxAdverseDriftPct: 0.006,
			reason: "缺少有效价格基准，停止二次重试",
		};
	}
	const sl = safeNumber(input.stopLoss, 0);
	const validStop =
		sl > 0 &&
		(input.side === "long" ? sl < input.signalPrice : sl > input.signalPrice);
	const stopDistPct = validStop
		? Math.abs(input.signalPrice - sl) / input.signalPrice
		: 0;
	const maxAdverseDriftPct =
		stopDistPct > 0
			? Math.min(0.015, Math.max(0.004, stopDistPct * 0.4))
			: 0.006;
	const adverseDriftPct =
		input.side === "long"
			? (input.latestReferencePrice - input.signalPrice) / input.signalPrice
			: (input.signalPrice - input.latestReferencePrice) / input.signalPrice;
	if (adverseDriftPct > maxAdverseDriftPct) {
		return {
			allowed: false,
			adverseDriftPct,
			maxAdverseDriftPct,
			reason: `盘口逆向滑移 ${(adverseDriftPct * 100).toFixed(2)}% 超出重试上限 ${(maxAdverseDriftPct * 100).toFixed(2)}%，放弃追单`,
		};
	}
	return {
		allowed: true,
		adverseDriftPct,
		maxAdverseDriftPct,
		reason: "盘口仍在可追单窗口内，允许刷新盘口重试一次 IOC",
	};
}

export function resolveReanchoredStopAfterFill(input: {
	side: TokenizedStockContractSide;
	signalPrice: number;
	actualEntryPrice: number;
	plannedStopLoss: number | null;
	plannedTakeProfit?: number | null;
	priceTick?: number;
}): {
	reanchored: boolean;
	stopLoss: number | null;
	takeProfit: number | null;
	slippageBps: number;
	reason: string;
} {
	const plannedSl = toOptionalPositive(input.plannedStopLoss);
	const plannedTp = toOptionalPositive(input.plannedTakeProfit);
	if (
		!plannedSl ||
		!(input.signalPrice > 0) ||
		!(input.actualEntryPrice > 0)
	) {
		return {
			reanchored: false,
			stopLoss: plannedSl,
			takeProfit: plannedTp,
			slippageBps: 0,
			reason: "no_stop_or_price",
		};
	}
	const validPlanned =
		input.side === "long"
			? plannedSl < input.signalPrice
			: plannedSl > input.signalPrice;
	const origDistPct = validPlanned
		? Math.abs(input.signalPrice - plannedSl) / input.signalPrice
		: 0.025;
	const adverseSlippagePct =
		input.side === "long"
			? (input.actualEntryPrice - input.signalPrice) / input.signalPrice
			: (input.signalPrice - input.actualEntryPrice) / input.signalPrice;
	const slippageBps = Number((adverseSlippagePct * 10_000).toFixed(2));
	const stopInvalidOrTooClose =
		input.side === "long"
			? plannedSl >= input.actualEntryPrice * (1 - 0.002)
			: plannedSl <= input.actualEntryPrice * (1 + 0.002);

	if (!stopInvalidOrTooClose && adverseSlippagePct < 0.001) {
		return {
			reanchored: false,
			stopLoss: plannedSl,
			takeProfit: plannedTp,
			slippageBps,
			reason: "within_tolerance",
		};
	}

	const rawStop =
		input.side === "long"
			? input.actualEntryPrice * (1 - origDistPct)
			: input.actualEntryPrice * (1 + origDistPct);
	const tick = safeNumber(input.priceTick, 0);
	const nextStop =
		tick > 0
			? alignOrderPrice(rawStop, tick, input.side === "long" ? "down" : "up")
			: Number(rawStop.toFixed(6));

	let nextTp = plannedTp;
	if (plannedTp) {
		const tpInvalid =
			input.side === "long"
				? plannedTp <= input.actualEntryPrice * (1 + 0.002)
				: plannedTp >= input.actualEntryPrice * (1 - 0.002);
		if (tpInvalid) {
			const shifted = plannedTp + (input.actualEntryPrice - input.signalPrice);
			nextTp =
				shifted > 0
					? tick > 0
						? alignOrderPrice(shifted, tick, input.side === "long" ? "up" : "down")
						: Number(shifted.toFixed(6))
					: plannedTp;
		}
	}

	return {
		reanchored: true,
		stopLoss: nextStop,
		takeProfit: nextTp,
		slippageBps,
		reason: stopInvalidOrTooClose
			? "stop_invalid_or_too_close_after_fill"
			: "adverse_fill_slippage_reanchor",
	};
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

function toRestingOrder(row: Record<string, unknown>): TokenizedStockRestingOrder {
	const rawMode = String(row.execution_mode || "dry_run");
	const executionMode: TokenizedStockRestingOrder["executionMode"] =
		rawMode === "live" ? "live" : rawMode === "testnet" ? "testnet" : "dry_run";
	return {
		id: String(row.id || ""),
		environment: String(row.environment || ""),
		executionMode,
		symbol: String(row.symbol || ""),
		contract: String(row.contract || ""),
		side: String(row.side || "long") === "short" ? "short" : "long",
		orderId: row.order_id ? String(row.order_id) : null,
		limitPrice: safeNumber(row.limit_price, 0),
		quantity: safeNumber(row.quantity, 0),
		leverage: safeNumber(row.leverage, 1),
		marginUsdt: safeNumber(row.margin_usdt, 0),
		notionalUsdt: safeNumber(row.notional_usdt, 0),
		stopLoss: safeNumber(row.stop_loss, 0),
		takeProfit: toOptionalPositive(row.take_profit),
		invalidationPrice: safeNumber(row.invalidation_price, 0),
		runawayPrice: safeNumber(row.runaway_price, 0),
		ttlMinutes: Math.max(1, Math.round(safeNumber(row.ttl_minutes, 60))),
		expiresAt: String(row.expires_at || ""),
		maxHoldingHours: toOptionalPositive(row.max_holding_hours),
		strategy: row.strategy ? String(row.strategy) : null,
		source: String(row.source || ""),
		llmDecisionId: row.llm_decision_id ? String(row.llm_decision_id) : undefined,
		intentNote: row.intent_note ? String(row.intent_note) : null,
		status: (String(row.status || "open") as TokenizedStockRestingOrderStatus),
		filledQuantity: safeNumber(row.filled_quantity, 0),
		avgFillPrice: toOptionalPositive(row.avg_fill_price),
		cancelReason: row.cancel_reason ? String(row.cancel_reason) : null,
		positionId: row.position_id ? String(row.position_id) : null,
		createdAt: String(row.created_at || ""),
		updatedAt: String(row.updated_at || ""),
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

CREATE TABLE IF NOT EXISTS tokenized_stock_resting_orders (
  id TEXT PRIMARY KEY,
  environment TEXT NOT NULL,
  execution_mode TEXT NOT NULL,
  symbol TEXT NOT NULL,
  contract TEXT NOT NULL,
  side TEXT NOT NULL,
  order_id TEXT,
  limit_price REAL NOT NULL,
  quantity REAL NOT NULL,
  leverage REAL NOT NULL,
  margin_usdt REAL NOT NULL,
  notional_usdt REAL NOT NULL,
  stop_loss REAL NOT NULL,
  take_profit REAL,
  invalidation_price REAL NOT NULL,
  runaway_price REAL NOT NULL,
  ttl_minutes INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  max_holding_hours INTEGER,
  strategy TEXT,
  source TEXT NOT NULL,
  llm_decision_id TEXT,
  intent_note TEXT,
  status TEXT NOT NULL,
  filled_quantity REAL NOT NULL DEFAULT 0,
  avg_fill_price REAL,
  cancel_reason TEXT,
  position_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  metadata_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_tokenized_stock_contract_positions_status ON tokenized_stock_contract_positions(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_tokenized_stock_contract_trades_timestamp ON tokenized_stock_contract_trades(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_tokenized_stock_contract_risk_events_timestamp ON tokenized_stock_contract_risk_events(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_tokenized_stock_resting_orders_status ON tokenized_stock_resting_orders(status, created_at DESC);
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

async function getActiveRestingOrdersInternal(symbol?: string): Promise<TokenizedStockRestingOrder[]> {
	await ensureStorage();
	const normalized = symbol ? normalizeTokenizedStockContract(symbol) : null;
	const result = normalized?.contract
		? await dbClient.execute({
				sql: "SELECT * FROM tokenized_stock_resting_orders WHERE status IN ('preparing','uncertain','open') AND contract = ? ORDER BY created_at DESC",
				args: [normalized.contract],
			})
		: await dbClient.execute({
				sql: "SELECT * FROM tokenized_stock_resting_orders WHERE status IN ('preparing','uncertain','open') ORDER BY created_at DESC",
				args: [],
			});
	return (result.rows as unknown as Record<string, unknown>[]).map(toRestingOrder);
}

async function readActiveRestingOrder(id: string) {
	const row = (await dbClient.execute({
		sql: "SELECT * FROM tokenized_stock_resting_orders WHERE id=? AND status IN ('preparing','uncertain','open')",
		args: [id],
	})).rows[0];
	return row ? toRestingOrder(row) : null;
}

export async function listTokenizedStockRestingOrders(options: {
	activeOnly?: boolean;
	symbol?: string;
	limit?: number;
} = {}): Promise<TokenizedStockRestingOrder[]> {
	await ensureStorage();
	if (options.activeOnly) {
		return getActiveRestingOrdersInternal(options.symbol);
	}
	const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 30)));
	const normalized = options.symbol ? normalizeTokenizedStockContract(options.symbol) : null;
	const result = normalized?.contract
		? await dbClient.execute({
				sql: "SELECT * FROM tokenized_stock_resting_orders WHERE contract = ? ORDER BY created_at DESC LIMIT ?",
				args: [normalized.contract, limit],
			})
		: await dbClient.execute({
				sql: "SELECT * FROM tokenized_stock_resting_orders ORDER BY created_at DESC LIMIT ?",
				args: [limit],
			});
	return (result.rows as unknown as Record<string, unknown>[]).map(toRestingOrder);
}

export async function evaluateTokenizedStockContractRisk(input: {
	symbol: string;
	side: TokenizedStockContractSide;
	leverage: number;
	marginUsdt: number;
	confidence: number;
	market: TokenizedStockContractMarketInput;
	session?: TokenizedStockSessionInfo;
	strategy?: string;
	source?: string;
	ignoreRestingOrderId?: string;
}): Promise<TokenizedStockContractRiskResult> {
	const settings = await getTokenizedStockContractSettings();
	const normalized = normalizeTokenizedStockContract(input.symbol);
	const session = input.session || classifyTokenizedStockSession(new Date(Date.now()));
	const sessionRisk = getSessionRiskProfile(session);
	// Read orders first so a fill between reads cannot free a slot.
	const activeRestingRaw = await getActiveRestingOrdersInternal();
	const positions = await getOpenPositions();
	const activeResting = activeRestingRaw.filter((o) => o.id !== input.ignoreRestingOrderId);
	const symbolMarginUsdt =
		positions
			.filter((position) => position.contract === normalized.contract)
			.reduce((sum, position) => sum + position.marginUsdt, 0) +
		activeResting
			.filter((order) => order.contract === normalized.contract)
			.reduce((sum, order) => sum + order.marginUsdt, 0);
	const totalMarginUsdt =
		positions.reduce((sum, position) => sum + position.marginUsdt, 0) +
		activeResting.reduce((sum, order) => sum + order.marginUsdt, 0);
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
	const strategyKey = String(input.strategy || input.source || "").trim().toLowerCase();
	const strategy = strategyKey.replace(/^us_equity_quant(?:_ai)?:/, "");
	const isXsecStrategy = strategy==="xsec_momentum" && settings.enabledStrategies.includes(strategy);
	const isIbsStrategy = strategy==="ibs_rsi2_daily" && settings.enabledStrategies.includes(strategy) && US_EQUITY_IBS_CORE_BASES.has(normalized.baseSymbol);
	const isCryptoProxyStrategy = strategy==="crypto_proxy_zscore" && settings.enabledStrategies.includes(strategy) && US_EQUITY_CRYPTO_PROXY_BASES.has(normalized.baseSymbol);
	if (isProxyEntry(strategyKey) && US_EQUITY_CRYPTO_PROXY_BASES.has(normalized.baseSymbol)) {
		const stops = await readProxyStops(dbClient, settings.executionMode, quantEnvironment().id, Date.now());
		const block = proxyStopBlock(stops, normalized.symbol, input.side);
		if (block) addReason(reasons, block, proxyMessages[block], "block");
	}
	if(isUsEquityThreeEngineStrategy(strategy)&&!isXsecStrategy&&!isIbsStrategy&&!isCryptoProxyStrategy)
		addReason(reasons,"outside_strategy_scope","策略未启用或合约不在策略范围内","block");
	const distinctOpenContracts = occupiedEquityContracts(positions, activeResting);
	if (activeResting.some(order => order.contract === normalized.contract)) {
		addReason(reasons, "duplicate_symbol_resting_order", "同一美股合约已有活动开仓挂单，须先确认撤单或成交", "block");
	}
	const oppositeOpenPos = positions.find(
		(position) => position.contract === normalized.contract && position.side !== input.side,
	);
	if (oppositeOpenPos) {
		addReason(
			reasons,
			"opposite_side_position_open",
			`${normalized.symbol} 已存在反向持仓（${oppositeOpenPos.side}），禁止双向对冲锁仓`,
			"block",
		);
	}
	if (
		!distinctOpenContracts.has(normalized.contract) &&
		distinctOpenContracts.size >= settings.maxConcurrentPositions
	) {
		addReason(
			reasons,
			"max_concurrent_positions",
			`美股永续同时持仓与活动挂单数已达上限 ${settings.maxConcurrentPositions}`,
			"block",
		);
	}
	if (!isCryptoProxyStrategy) {
		if (!sessionRisk.allowNewEntries) {
			addReason(reasons, "session_closed", "当前时段不允许新开仓", "block");
		}
		if (session.session === "overnight" && !settings.allowOvernightEntries) {
			addReason(reasons, "overnight_entries_disabled", "配置已关闭美东夜盘新开仓", "block");
		}
		if (settings.weekendGuardMode !== "allow" && isUsEquityPreWeekendWindow(session)) {
			addReason(reasons, "pre_weekend_guard", "周五尾盘/周末防跳空保护生效，禁止新开仓", "block");
		}
	}
	try {
		const macroEvent = await evaluateCurrentEventRisk("open", { client: dbClient });
		if (macroEvent?.action === "block") {
			addReason(
				reasons,
				"macro_event_risk_block",
				`宏观事件风控静默窗口禁止新开仓：${macroEvent.reasons.join("；")}`,
				"block",
			);
		}
	} catch {}
	const candidateSector = getUsEquitySector(normalized.symbol);
	const sameSectorOpenContracts = new Set([
		...positions
			.filter((position) => getUsEquitySector(position.symbol).id === candidateSector.id)
			.map((position) => position.contract),
		...activeResting
			.filter((order) => getUsEquitySector(order.symbol).id === candidateSector.id)
			.map((order) => order.contract),
	]);
	if (
		!isXsecStrategy &&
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
	const marginCaps = resolveThreeEngineMarginCaps({
		strategy: input.strategy,
		maxSymbolMarginPct: settings.maxSymbolMarginPct,
		maxTotalMarginPct: settings.maxTotalMarginPct,
		sessionSizeMultiplier: sessionRisk.sizeMultiplier,
	});
	const adjustedSymbolLimit = marginCaps.symbolMarginPct;
	const adjustedTotalLimit = marginCaps.totalMarginPct;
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

export function computeTokenizedClosePnl(input: {
  side: TokenizedStockContractSide;
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  multiplier: number;
  fills?: Array<{ fee?: number; realizedPnl?: number }>;
}): { entryPrice: number; grossPnl: number; fee: number; realizedPnl: number } {
  const dir = input.side === "long" ? 1 : -1;
  const fills = Array.isArray(input.fills) ? input.fills : [];
  const fee = fills.reduce((sum, f) => sum + Number(f?.fee || 0), 0);
  const fillsWithRealized = fills.filter(
    (f) => f?.realizedPnl != null && Number.isFinite(Number(f.realizedPnl)) && Number(f.realizedPnl) !== 0,
  );
  const mult = Number.isFinite(input.multiplier) && input.multiplier > 0 ? input.multiplier : 1;
  const grossFromPrice = (input.exitPrice - input.entryPrice) * input.quantity * mult * dir;
  const grossPnl =
    fillsWithRealized.length > 0
      ? fills.reduce((sum, f) => sum + Number(f?.realizedPnl || 0), 0)
      : grossFromPrice;
  const realizedPnl = Number((grossPnl - fee).toFixed(6));
  return {
    entryPrice: Number(input.entryPrice.toFixed(6)),
    grossPnl: Number(grossPnl.toFixed(6)),
    fee: Number(fee.toFixed(6)),
    realizedPnl,
  };
}

export function selectUnrecordedTokenizedCloseFills<
	T extends { id?: string; orderId?: string; side?: string; price?: number; quantity?: number },
>(input: {
	fills: readonly T[];
	closingSide: "buy" | "sell";
	stopOrderId?: string | null;
	recordedFillIds?: ReadonlySet<string>;
	recordedOrderIds?: ReadonlySet<string>;
}): T[] {
	const recordedFills = input.recordedFillIds ?? new Set<string>();
	const recordedOrders = input.recordedOrderIds ?? new Set<string>();
	const unrecorded = (Array.isArray(input.fills) ? input.fills : []).filter((f) => {
		if (!f || f.side !== input.closingSide) return false;
		if (!(Number(f.price) > 0) || !(Number(f.quantity) > 0)) return false;
		if (f.id && recordedFills.has(String(f.id))) return false;
		if (f.orderId && recordedOrders.has(String(f.orderId))) return false;
		return true;
	});
	const targetOrderId = String(input.stopOrderId || "").trim();
	if (targetOrderId) {
		const exactOrderFills = unrecorded.filter((f) => String(f.orderId || "").trim() === targetOrderId);
		if (exactOrderFills.length > 0) return exactOrderFills;
	}
	return unrecorded;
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
  const pnlMetrics = computeTokenizedClosePnl({
    side: current.side,
    entryPrice: current.entryPrice,
    exitPrice: fill.price,
    quantity: fill.quantity,
    multiplier: context.multiplier,
    fills: fill.fills,
  });
  const trade = await insertTokenizedTrade(db, {
    positionId: current.positionId, timestamp, symbol: current.symbol, contract: current.contract, side: current.side, type: "close",
    quantity: fill.quantity, price: fill.price, marginUsdt: current.marginUsdt - position.marginUsdt,
    notionalUsdt: fill.quantity * fill.price * context.multiplier, leverage: current.leverage, source: context.source,
    orderId: fill.orderId, idempotencyKey: key, metadata: { executionMode: current.metadata?.executionMode,
      executionEnvironment: current.metadata?.executionEnvironment, llmDecisionId: context.llmDecisionId, percent: context.percent,
      entryPrice: pnlMetrics.entryPrice, grossPnl: pnlMetrics.grossPnl, fee: pnlMetrics.fee, realizedPnl: pnlMetrics.realizedPnl,
      ...(fill.fills.length ? { fills: fill.fills } : {}) },
  });
  return { position, trade };
}

async function settleStockAddition(tx:TokenizedStoreExecutor,basis:TokenizedStockContractPosition,fill:TokenizedFill){
  const position=await loadTokenizedPosition(tx,basis.positionId);
  if(!position || position.status!=="OPEN" || position.contract!==basis.contract || position.side!==basis.side ||
    position.quantity!==basis.quantity || position.entryPrice!==basis.entryPrice || position.leverage!==basis.leverage ||
    position.metadata?.executionEnvironment!==basis.metadata?.executionEnvironment)throw Error("美股加仓原持仓已变化，等待核验");
  const {quantity:filledQty,price:fillPrice,orderId}=fill;
  const executionMode=position.metadata?.executionMode;
  const fee=fill.fills.reduce((sum,f)=>sum+f.fee,0);
  const mult = Math.max(0, safeNumber(position.metadata?.quantoMultiplier, 1)) || 1;
		const newQty = addOrderQuantities([position.quantity, filledQty]);
		const newEntry = newQty > 0 ? (position.quantity * position.entryPrice + filledQty * fillPrice) / newQty : position.entryPrice;
		const newNotional = newQty * newEntry * mult;
		const newMargin = newNotional / position.leverage;
		const nowIso = new Date().toISOString();
		const nextMeta: Record<string, any> = {
			...(position.metadata || {}),
			manualAdds: [
				...(Array.isArray(position.metadata?.manualAdds) ? (position.metadata.manualAdds as any[]).slice(-9) : []),
				{ orderId, qty: filledQty, price: fillPrice, at: nowIso },
			],
		};

		await tx.execute({
				sql: `UPDATE tokenized_stock_contract_positions
				      SET quantity = ?, entry_price = ?, notional_usdt = ?, margin_usdt = ?, metadata_json = ?, updated_at = ?
				      WHERE position_id = ? AND status = 'OPEN'`,
				args: [newQty, Number(newEntry.toFixed(6)), newNotional, newMargin, encodeJson(nextMeta), nowIso, position.positionId],
			});
			await tx.execute({
				sql: `INSERT INTO tokenized_stock_contract_trades (
					position_id, timestamp, symbol, contract, side, type, quantity, price,
					margin_usdt, notional_usdt, leverage, source, order_id, idempotency_key, metadata_json
				) VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, 'dashboard_manual_add', ?, ?, ?)`,
				args: [
					position.positionId,
					nowIso,
					position.symbol,
					position.contract,
					position.side,
					filledQty,
					fillPrice,
					(filledQty * fillPrice * mult) / position.leverage,
					filledQty * fillPrice * mult,
					position.leverage,
					orderId,
					"tsct_add_"+position.positionId+"_"+orderId,
					encodeJson({ executionMode, source: "dashboard_manual_add", fee, fills:fill.fills }),
				],
			});

}

async function settleTokenizedOrder(db: TokenizedStoreExecutor, order: TokenizedOrder, context: TokenizedOrderContext, fill: TokenizedFill) {
  if(context.manualAddition){
    if(order.action!=="open" || context.position.metadata?.executionEnvironment!==order.environment ||
      context.position.contract!==order.contract || context.source!=="dashboard_manual_add") throw Error("加仓归属异常");
    return settleStockAddition(db,context.position,fill);
  }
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

const equityRecheckMessage = "交易所美股持仓与本地账本尚未同步，暂停开仓";

async function verifyTokenizedExchangePosition(client: ExecutionClient, contract: string, environment: QuantEnvironment, leverage?: number, entry = false) {
  const snapshot = await client.getPositions?.(2, { forceRefresh: true });
  validateExchangePositions(snapshot);
  const rows = await getOpenPositions();
  // A fill on another contract may precede the user stream or ledger. Never let
  // that gap create an extra slot, and never block exits on this entry-only check.
  if (entry) {
    const known = occupiedEquityContracts(rows.filter(row => row.metadata?.executionEnvironment === environment.id));
    for (const row of snapshot) {
      if (Number(row.size) === 0) continue;
      const other = normalizeTokenizedStockContract(String(row.contract ?? row.symbol ?? row.instId)).contract;
      if (other !== contract && !known.has(other) &&
          (isTokenizedStockContractSymbol(other) || await isUsEquityExchangeSymbol(other)))
        throw new OrderNotSubmittedError(equityRecheckMessage);
    }
  }
  const local = rows.filter(position => position.contract === contract && position.metadata?.executionMode !== "dry_run");
  if (local.some(row => row.metadata?.executionEnvironment !== environment.id))
    throw new Error("美股代币合约已有其他账户或旧版未核对持仓，禁止覆盖归属");
  const exchange = snapshot.filter(row => Number(row.size) !== 0 &&
    normalizeTokenizedStockContract(String(row.contract ?? row.symbol ?? row.instId)).contract === contract);
  for (const side of ["long", "short"] as const) {
    const sides = exchange.filter(row => (String(row.positionSide || row.posSide || "").toLowerCase() === "short" || Number(row.size) < 0 ? "short" : "long") === side);
    const actual = addOrderQuantities(sides.map(row => Math.abs(Number(row.size))));
    const expected = addOrderQuantities(local.filter(row => row.side === side).map(row => row.quantity));
    if (Math.abs(actual - expected) > 1e-8 * Math.max(actual, expected))
      throw new Error("交易所持仓与美股代币独立账本数量不一致，必须先核对归属");
    if (leverage !== undefined && sides.some(row => Number(row.leverage) !== leverage))
      throw new Error("原有持仓的实际杠杆与本次批准杠杆不同");
  }
  return exchange.length > 0;
}

async function assertTokenizedAccountSafety(client: ExecutionClient, margin: number, peerMarginUsdt=0) {
  if (!Number.isFinite(peerMarginUsdt) || peerMarginUsdt<0) throw new OrderNotSubmittedError("xsec_capacity_or_pair_unavailable");
  await assertAccountRiskIncreaseAllowed(dbClient, async () => {
    const account = await client.getFuturesAccount?.();
    if (!account) throw new OrderNotSubmittedError("账户快照不可核验");
    return account;
  }, margin + peerMarginUsdt);
}

// Check the latest saved limits and both ledgers in the same local transaction.
// Only this dispatch's preparing row is exempt. A cancellation request releases nothing.
function checkEquityCapacity(contract: string, preparingId?: string, peerMarginUsdt = 0): LocalCheck {
  return async reader => {
    const readLimit = async (key: string, fallback: number, maximum: number) => {
      const value = Number(await getRuntimeStringUncached(key, String(fallback), reader));
      if (!Number.isInteger(value) || value < 1 || value > maximum)
        throw new OrderNotSubmittedError("美股并发上限无效，禁止新增风险");
      return value;
    };
    const limit = await readLimit("TOKENIZED_STOCK_CONTRACT_MAX_CONCURRENT_POSITIONS", DEFAULT_MAX_CONCURRENT_POSITIONS, 10);
    const { rows } = await reader.execute({
      sql: `SELECT contract, 0 AS resting FROM tokenized_stock_contract_positions WHERE status='OPEN'
            UNION ALL
            SELECT contract, 1 AS resting FROM tokenized_stock_resting_orders
            WHERE status IN ('preparing','uncertain','open') AND (id IS NOT ? OR status<>'preparing')`,
      args: [preparingId ?? null],
    });
    const resting = rows.filter(row => Number(row.resting) === 1);
    if (resting.some(row => normalizeTokenizedStockContract(String(row.contract)).contract === contract))
      throw new OrderNotSubmittedError("duplicate_symbol_resting_order");
    const occupied = occupiedEquityContracts(rows.map(row => ({ contract: String(row.contract) })));
    const needed = peerMarginUsdt > 0 ? 2 : 1;
    if (!occupied.has(contract) && occupied.size + needed > limit) throw new OrderNotSubmittedError("max_concurrent_positions");
    if (preparingId) {
      const maxOrders = await readLimit("TOKENIZED_STOCK_CONTRACT_RESTING_MAX_CONCURRENT", DEFAULT_RESTING_MAX_CONCURRENT, 8);
      if (resting.length + needed > maxOrders) throw new OrderNotSubmittedError("max_concurrent_resting_orders");
    }
  };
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

// Both channels may have resting entries. Only verified open orders on other
// contracts in the bound account can coexist with this entry.
async function readManagedRestingOrders(environmentId: string, target: string) {
  const orders = new ManagedRestingOrders();
  const hasCrypto = (await dbClient.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='llm_resting_orders'")).rows.length > 0;
  const active = "environment=? AND status='open' AND stop_loss>0 AND order_id IS NOT NULL AND order_id<>''";
  const { rows } = await dbClient.execute({
    sql: `SELECT order_id, contract FROM tokenized_stock_resting_orders WHERE ${active} AND execution_mode<>'dry_run'
          ${hasCrypto ? "UNION ALL SELECT order_id, contract FROM llm_resting_orders WHERE " + active : ""}`,
    args: hasCrypto ? [environmentId, environmentId] : [environmentId],
  });
  for (const row of rows) {
    const contract = String(row.contract);
    if (normalizeTokenizedStockContract(contract).contract !== target)
      orders.add(String(row.order_id).trim(), contract);
  }
  return orders;
}

type StopSubmission = { clientId: string; price: number; id?: string };

async function attachVerifiedNativeStop(
  client: ExecutionClient,
  position: TokenizedStockContractPosition,
  contractInfo: Record<string, unknown> | undefined,
  options?: {
    allowProfitLock?: boolean;
    markPrice?: number;
    onSubmitted?: (stop: StopSubmission) => void;
  },
): Promise<string | null> {
  const stopPriceRaw = Number(position.stopLoss || 0);
  if (!(stopPriceRaw > 0) || typeof client.placeProtectiveStop !== "function") return null;
  const tick = Number(contractInfo?.priceTick ?? contractInfo?.tickSize ?? contractInfo?.order_price_round ?? 0.01);
  const stopPrice = Number.isFinite(tick) && tick > 0
    ? alignOrderPrice(stopPriceRaw, tick, position.side === "long" ? "down" : "up")
    : stopPriceRaw;
  if (!(stopPrice > 0)) throw new Error("原生止损触发价无效");
  const refCheckPrice =
    options?.allowProfitLock && Number.isFinite(Number(options.markPrice)) && Number(options.markPrice) > 0
      ? Number(options.markPrice)
      : position.entryPrice;
  if (position.side === "long" && stopPrice >= refCheckPrice) {
    throw new Error(`多头原生止损价 ${stopPrice} 不得高于或等于参考价 ${refCheckPrice}`);
  }
  if (position.side === "short" && stopPrice <= refCheckPrice) {
    throw new Error(`空头原生止损价 ${stopPrice} 不得低于或等于参考价 ${refCheckPrice}`);
  }
  const clientOrderId = `eqsl-${position.positionId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 20)}-${Date.now().toString(36)}`;
  const submit = async (clientId: string) => {
    let id: string | undefined;
    try {
      id = String(await client.placeProtectiveStop!(position.contract, position.side, stopPrice, clientId) || "").trim();
      if (!id) throw new Error("交易所未返回原生止损订单号");
      return id;
    } finally {
      // Retain the exact attempt even if the acknowledgement is lost.
      options?.onSubmitted?.({ clientId, price: stopPrice, id });
    }
  };
  let orderId: string;
  try {
    orderId = await submit(clientOrderId);
  } catch (err) {
    const errText = message(err);
    const isDuplicateCloseStop =
      errText.includes("-4130") || errText.includes("ProtectiveStopAlreadyExists");
    if (
      isDuplicateCloseStop &&
      typeof client.findProtectiveStop === "function" &&
      typeof client.cancelProtectiveStop === "function"
    ) {
      const stale = await client.findProtectiveStop(position.contract, position.side).catch(() => null);
      if (stale?.id) {
        await client.cancelProtectiveStop(position.contract, stale.id);
        const retryClientId = `eqsl-${position.positionId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 18)}r-${Date.now().toString(36)}`;
        orderId = await submit(retryClientId);
      } else {
        throw err;
      }
    } else {
      throw err;
    }
  }
  if (typeof client.getProtectiveStop === "function") {
    const verified = await client.getProtectiveStop(position.contract, orderId).catch(() => null);
    if (!verified || verified.id !== orderId || verified.unresolvedTrigger || verified.execution ||
        !protectiveStopMatches(verified, { contract: position.contract, side: position.side, price: stopPrice }, Date.now())) {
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

async function marketReceipt(intent?:TokenizedOrder){
  if(!intent) return {};
  const row=await readTokenizedOrder(dbClient,intent.client_order_id,"client_order_id").catch(()=>null);
  const intentId=intent.client_order_id;
  if(row?.status==="completed") return {intentId,state:"filled",protectionPending:true};
  if(row?.status==="unfilled" || row?.status==="aborted") return {intentId,state:row.status==="unfilled"?"unfilled":"failed"};
  return {intentId,state:"reconciling",message:"成交待核验，请勿重复提交"};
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
  options: { client?: ExecutionClient; entryWindow?: EquityEntryWindow; peerMarginUsdt?: number } = {},
): Promise<TokenizedStockContractOpenResult> {
  await ensureStorage();
  const settings = await getTokenizedStockContractSettings();
  const normalized = normalizeTokenizedStockContract(input.symbol);
  const identity = JSON.stringify([normalized.contract, input.side, input.leverage, input.marginUsdt]);
  const stored = input.idempotencyKey ? await readTokenizedOrder(dbClient, input.idempotencyKey, "idempotency_key") : undefined;
  let risk = await evaluateTokenizedStockContractRisk(input);
  const real = settings.executionMode !== "dry_run" || !!stored;
  let release: (() => void) | null = null;
  let admission: Admission | null = null;
  let prepared: TokenizedOrder | undefined;
  let submitting = false;
  try {
    release = tryAcquireTradeExecution(normalized.baseSymbol, true);
    if (!release) throw new Error("账户增仓或该合约操作正在执行");
    if (stored) {
      const effectiveStored =
        stored.status === "unfilled" && input.idempotencyKey
          ? (await readTokenizedOrder(dbClient, `${input.idempotencyKey}:ioc_retry1`, "idempotency_key")) || stored
          : stored;
      return { success: true, duplicate: true, dryRun: false, message: "返回已核对的开仓结果", risk,
        ...(await readRealOrderResult(effectiveStored, "open", identity, options.client)) };
    }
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
    await assertEntryAuthorized(normalized.symbol, mode);
    const environment = mode === "dry_run" ? undefined : assertQuantEnvironment(mode);
    const client = mode === "dry_run" ? undefined : options.client || createExchangeClientForExecutionMode(mode);
    if (client && environment) {
      await withRuntimeConfigSnapshot(() => assertTokenizedExecutionMode(environment), dbClient);
      await assertTokenizedAccountPermission();
      admission = await acquireAdmission(dbClient, "equity_perp");
    }
    const info = await client?.getContractInfo?.(normalized.contract);
    const multiplier = client ? readContractQuantityRules(info, "market").multiplier : 1;
    const markStartedAt = Date.now();
    const trusted = client ? { ...input, session: classifyTokenizedStockSession(new Date(markStartedAt)),
      market: await resolveTrustedExecutionMarket(client, normalized.contract, multiplier) } : input;
    const checkWindow = (started: number, market: TokenizedStockContractMarketInput) => {
      if (!options.entryWindow) return;
      const reason = checkEquityEntry(options.entryWindow, mode === "dry_run", started, market.exchangeTimestamp);
      if (reason) throw new OrderNotSubmittedError(reason);
    };
    checkWindow(markStartedAt, trusted.market);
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
        strategy: input.strategy,
        stopLoss: stopLossVal, takeProfit: takeProfitVal, riskUsd: riskUsdVal, maxHoldingHours: maxHoldingHoursVal,
        llmDecisionId: input.llmDecisionId, executionMode: mode, executionEnvironment: environment?.id, quantoMultiplier: multiplier },
    } satisfies TokenizedStockContractPosition;
    const requestedQuantity = risk.exposure.notionalUsdt / (risk.market.price * multiplier);
    if (!client || !environment) {
      await assertEntryAuthorized(normalized.symbol, mode);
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
    const signalPrice = safeNumber(input.market?.price, 0) || risk.market.price;
    const stopLossValInitial = toOptionalPositive(input.stopLoss);
    const takeProfitValInitial = toOptionalPositive(input.takeProfit);
    if (options.entryWindow && !evaluateUsEquityIocRetry({
      side: input.side, signalPrice, stopLoss: stopLossValInitial,
      latestReferencePrice: safeNumber(input.side === "long" ? trusted.market.ask : trusted.market.bid, 0),
    }).allowed) {
      options.entryWindow.onChecked?.(Date.now() - options.entryWindow.asOf, "equity_price_changed");
      throw new OrderNotSubmittedError("equity_price_changed");
    }
    const hasPosition = await verifyTokenizedExchangePosition(client, normalized.contract, environment, input.leverage, true);
    await assertTokenizedAccountSafety(client, input.marginUsdt, options.peerMarginUsdt);
    await assertConditionalRiskClear(dbClient, client);
    if (!hasPosition) {
      assertQuantEnvironment(environment.network, environment.id);
      await withRuntimeConfigSnapshot(() => assertTokenizedExecutionMode(environment), dbClient);
      await assertTokenizedAccountPermission();
      assertQuantLeverageConfirmation(await client.setLeverage?.(normalized.contract, input.leverage), input.leverage, risk.exposure.notionalUsdt);
    }

    let order: unknown;
    let settledResult: { position: TokenizedStockContractPosition; trade: TokenizedStockContractTrade } | undefined;
    let attemptTrusted = trusted;
    let attemptRisk = risk;
    let attemptMarkStartedAt = markStartedAt;

    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) {
        attemptMarkStartedAt = Date.now();
        const refreshedMarket = await resolveTrustedExecutionMarket(client, normalized.contract, multiplier);
        const latestRef =
          input.side === "long"
            ? safeNumber(refreshedMarket.ask, 0) || safeNumber(refreshedMarket.price, 0)
            : safeNumber(refreshedMarket.bid, 0) || safeNumber(refreshedMarket.price, 0);
        const retryDecision = evaluateUsEquityIocRetry({
          side: input.side,
          signalPrice,
          latestReferencePrice: latestRef,
          stopLoss: stopLossValInitial,
        });
        if (!retryDecision.allowed) {
          throw new Error(`保护限价 IOC 未成交且${retryDecision.reason}`);
        }
        attemptTrusted = {
          ...input,
          session: classifyTokenizedStockSession(new Date(attemptMarkStartedAt)),
          market: refreshedMarket,
        };
        attemptRisk = await evaluateTokenizedStockContractRisk(attemptTrusted);
        if (!attemptRisk.allowed) {
          throw new Error(`二次重试风控未通过：${attemptRisk.reasons.map(reason => reason.message).join("，")}`);
        }
        await verifyTokenizedExchangePosition(client, normalized.contract, environment, input.leverage);
        await assertTokenizedAccountSafety(client, input.marginUsdt, options.peerMarginUsdt);
      }

      if (attempt > 0) await assertConditionalRiskClear(dbClient, client);
      checkWindow(attemptMarkStartedAt, attemptTrusted.market);
      if (input.strategy === "xsec_momentum" && input.xsecBounds) {
        const { bid, ask, price } = attemptTrusted.market;
        const book = { bid: Number(bid), ask: Number(ask), price };
        if (!insideXsecProtection(input.side, book, input.xsecBounds.stopLoss, input.xsecBounds.takeProfit) ||
            !insideXsecProtection(input.side, book, stopLossValInitial ?? 0, takeProfitValInitial ?? 0)) {
          throw new OrderNotSubmittedError("equity_price_changed");
        }
      }
      const iocPlan = computeUsEquityProtectedIocPlan({
        side: input.side,
        market: attemptTrusted.market,
        contractInfo: info,
        atrPct: input.atrPct,
      });
      const sizingPrice = iocPlan.useProtectedIoc && iocPlan.limitPrice ? iocPlan.limitPrice : attemptRisk.market.price;
      const attemptRequestedQty = attemptRisk.exposure.notionalUsdt / (sizingPrice * multiplier);
      const quantity = floorOrderQuantity(attemptRequestedQty, rules.step, rules.max);
      assertOrderQuantity(quantity, rules);

      const attemptIdempotencyKey =
        attempt === 0
          ? input.idempotencyKey
          : input.idempotencyKey
            ? `${input.idempotencyKey}:ioc_retry${attempt}`
            : undefined;
      const attemptPosition: TokenizedStockContractPosition = {
        ...position,
        positionId: attempt === 0 ? position.positionId : `tsc_${randomUUID()}`,
        idempotencyKey: attemptIdempotencyKey,
        metadata: {
          ...(position.metadata || {}),
          market: attemptTrusted.market,
          requestedEntryQuantity: quantity,
          orderProtection: {
            mode: iocPlan.useProtectedIoc ? "protected_ioc" : "market",
            protectionBps: iocPlan.protectionBps,
            limitPrice: iocPlan.limitPrice ?? null,
            referencePrice: iocPlan.referencePrice,
            attempt: attempt + 1,
          },
        },
      };

      prepared = await claimTokenizedOrder(
        dbClient,
        environment,
        "open",
        {
          contract: normalized.contract,
          size: input.side === "long" ? quantity : -quantity,
          reduceOnly: false,
          expectedLeverage: input.leverage,
          ...(iocPlan.useProtectedIoc && iocPlan.limitPrice ? { price: iocPlan.limitPrice, tif: iocPlan.tif } : {}),
        },
        { identity, position: attemptPosition, source: attemptPosition.source, llmDecisionId: input.llmDecisionId, multiplier },
        attemptIdempotencyKey,
      );

      submitting = true;
      order = await submitTokenizedOrder(dbClient, client, prepared, async () => {
        const session = classifyTokenizedStockSession(new Date(Date.now()));
        const { value: finalRisk, digest } = await withRuntimeConfigSnapshot(async () => {
          await assertTokenizedExecutionMode(environment);
          return evaluateTokenizedStockContractRisk({ ...attemptTrusted, session });
        }, dbClient);
        if (!finalRisk.allowed) throw new Error("美股代币下单期间风险参数或时段发生变化");
        const managed = await readManagedRestingOrders(environment.id, normalized.contract);
        await assertPendingOrdersReduceOnly(client, managed);
        await verifyTokenizedExchangePosition(client, normalized.contract, environment, input.leverage, true);
        const verifyTerminals = await assertConditionalRiskClear(dbClient, client);
        await assertDispatchOpen(dbClient, environment.id, admission!);
        await assertTokenizedAccountSafety(client, input.marginUsdt, options.peerMarginUsdt);
        await assertRuntimeConfigSnapshot(digest, dbClient);
        await assertTokenizedAccountPermission();
        assertQuantEnvironment(environment.network, environment.id);
        await assertEntryAuthorized(normalized.symbol, mode, dbClient);
        await finalAuthorization(dbClient, environment.id, normalized.symbol, verifyTerminals, admission!, {
          stockMode: mode, stockCapacity: checkEquityCapacity(normalized.contract, undefined, options.peerMarginUsdt),
        })();
        checkWindow(attemptMarkStartedAt, attemptTrusted.market);
        if (Date.now() - attemptMarkStartedAt >= 15_000) throw new Error("美股代币下单行情已过期");
      });

      const orderStatus = await recoverTokenizedOrder(prepared, client);
      if (orderStatus === "unfilled" && iocPlan.useProtectedIoc && attempt === 0) {
        submitting = false;
        continue;
      }
      const latestPrepared = (await readTokenizedOrder(dbClient, prepared.client_order_id, "client_order_id")) || prepared;
      settledResult = await readRealOrderResult(latestPrepared, "open", identity, client);
      risk = attemptRisk;
      break;
    }

    if (!settledResult) {
      throw new Error("保护限价 IOC 订单未成交");
    }

    // Re-anchor stop loss (and take profit if crossed) after real fill to prevent native stop rejection on fast moves
    const reanchor = resolveReanchoredStopAfterFill({
      side: settledResult.position.side,
      signalPrice,
      actualEntryPrice: settledResult.position.entryPrice,
      plannedStopLoss: settledResult.position.stopLoss ?? stopLossValInitial,
      plannedTakeProfit: settledResult.position.takeProfit ?? takeProfitValInitial,
      priceTick: safeNumber(info?.priceTick ?? info?.tickSize ?? info?.order_price_round, 0),
    });
    if (reanchor.reanchored && reanchor.stopLoss) {
      const nextMeta = {
        ...(settledResult.position.metadata || {}),
        stopLoss: reanchor.stopLoss,
        takeProfit: reanchor.takeProfit,
        stopReanchored: {
          fromStopLoss: settledResult.position.stopLoss,
          toStopLoss: reanchor.stopLoss,
          fromTakeProfit: settledResult.position.takeProfit,
          toTakeProfit: reanchor.takeProfit,
          signalPrice,
          actualEntryPrice: settledResult.position.entryPrice,
          slippageBps: reanchor.slippageBps,
          reason: reanchor.reason,
        },
      };
      await dbClient.execute({
        sql: "UPDATE tokenized_stock_contract_positions SET stop_loss=?, take_profit=?, metadata_json=?, updated_at=? WHERE position_id=?",
        args: [reanchor.stopLoss, reanchor.takeProfit ?? null, encodeJson(nextMeta), new Date().toISOString(), settledResult.position.positionId],
      });
      settledResult.position.stopLoss = reanchor.stopLoss;
      settledResult.position.takeProfit = reanchor.takeProfit;
      settledResult.position.metadata = nextMeta;
    }

    if (settledResult.position.stopLoss && typeof client.placeProtectiveStop === "function") {
      try {
        await attachVerifiedNativeStop(client, settledResult.position, info);
      } catch (stopError) {
        release?.();
        release = null;
        const emergency=await executeTokenizedStockContractClose(
          {
            positionId: settledResult.position.positionId,
            percent: 100,
            source: "native_stop_attach_failed",
            llmDecisionId: input.llmDecisionId,
          },
          { client },
        ).catch(() => null);
        const emergencyClosed = Boolean(emergency?.success && emergency.position?.status === "CLOSED");
        if (!emergencyClosed) {
          await latchAccountHalt(dbClient, `equity_emergency_close_unconfirmed:${settledResult.position.symbol}:${settledResult.position.positionId}`).catch(() => {});
          throw new Error("开仓已成交，原生止损失败，紧急平仓待核验");
        }
        return {
          success: false,
          dryRun: false,
          state: "closed",
          message: "开仓已成交，原生止损失败，已紧急平仓",
          risk,
          order: prepared ? { clientOrderId: prepared.client_order_id } : undefined,
          position: emergency!.position,
        };
      }
    }
    const partialXsec = input.strategy === "xsec_momentum" &&
      settledResult.position.quantity < Number(settledResult.position.metadata?.requestedEntryQuantity) - 1e-8;
    return { success: true, dryRun: false, ...(partialXsec ? {state: "partially_filled"} : {}),
      message: "美股代币合约开仓成交已入账", risk, order, ...settledResult };
  } catch (error) {
    if (prepared && !submitting) await dbClient.execute({
      sql: "UPDATE tokenized_stock_contract_orders SET status='aborted',last_error=? WHERE client_order_id=? AND status='prepared'",
      args: [message(error), prepared.client_order_id],
    });
    return { success: false, message: message(error), ...await marketReceipt(prepared || stored), risk, order: prepared ? { clientOrderId: prepared.client_order_id } : undefined };
  } finally {
    await admission?.release().catch(() => {});
    release?.();
  }
}

export async function executeTokenizedStockContractClose(
  input: TokenizedStockContractCloseInput,
  options: { client?: ExecutionClient; recheckHalt?: () => Promise<void> } = {},
): Promise<TokenizedStockContractCloseResult> {
  return closeTokenizedPosition(input, options);
}

// Only the internal resting-fill handler may already own the symbol lock.
// Never accept a lock bypass from an API request or release the outer lock
// before the reduce-only receipt has been reconciled.
async function closeTokenizedPosition(
  input: TokenizedStockContractCloseInput,
  options: { client?: ExecutionClient; recheckHalt?: () => Promise<void> },
  lockedFill?: TokenizedStockContractPosition,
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
    if (!lockedFill) {
      release = tryAcquireTradeExecution(initial.contract, false);
      if (!release) throw new Error("该合约操作正在执行");
    }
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
    if (lockedFill && (position.positionId !== lockedFill.positionId || position.contract !== lockedFill.contract ||
        position.side !== lockedFill.side || position.quantity !== lockedFill.quantity ||
        position.idempotencyKey !== lockedFill.idempotencyKey ||
        position.metadata?.executionEnvironment !== lockedFill.metadata?.executionEnvironment ||
        position.metadata?.executionMode !== lockedFill.metadata?.executionMode))
      throw new Error("挂单成交后持仓已变化，紧急平仓待核验");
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
      await options.recheckHalt?.();
    });
    const closeResult = await readRealOrderResult(prepared, "close", identity, client);
    if (closeResult.position.status === "CLOSED") {
      if (position.nativeStopOrderId && typeof client.cancelProtectiveStop === "function") {
        await client.cancelProtectiveStop(position.contract, position.nativeStopOrderId).catch(() => null);
      }
      const nativeTpId = typeof position.metadata?.nativeTpOrderId === "string" ? position.metadata.nativeTpOrderId : "";
      if (nativeTpId) {
        if (typeof client.cancelNativeTakeProfit === "function") {
          await client.cancelNativeTakeProfit(position.contract, nativeTpId).catch(() => null);
        } else if (typeof client.cancelProtectiveStop === "function") {
          await client.cancelProtectiveStop(position.contract, nativeTpId).catch(() => null);
        }
      }
    }
    return { success: true, dryRun: false, message: "美股代币合约减仓成交已入账", order, ...closeResult };
  } catch (error) {
    return { success: false, message: message(error), ...await marketReceipt(prepared || existing), order: prepared ? { clientOrderId: prepared.client_order_id } : undefined };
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
		| "intraday_eod_closed"
		| "external_stop_reconciled"
		| "external_open_reconciled"
		| "external_size_reconciled"
		| "external_protection_synced"
		| "stop_loss_closed"
		| "take_profit_closed"
		| "max_holding_closed"
		| "error";
	detail: string;
}

let protectionSyncInFlight: Promise<TokenizedStockProtectionAction[]> | null = null;

export async function syncTokenizedStockPositionProtections(options: {
	client?: ExecutionClient;
	nowMs?: number;
} = {}): Promise<TokenizedStockProtectionAction[]> {
	if (!options.client) {
		if (protectionSyncInFlight) return protectionSyncInFlight;
		const run = syncTokenizedStockPositionProtectionsImpl(options).finally(() => {
			if (protectionSyncInFlight === run) protectionSyncInFlight = null;
		});
		protectionSyncInFlight = run;
		return run;
	}
	return syncTokenizedStockPositionProtectionsImpl(options);
}

async function rejectStopMismatch(contract: string): Promise<never> {
	await latchAccountHalt(dbClient, `equity_native_stop_quantity_conflict:${contract}`);
	throw new Error("美股保护单成交与持仓不符，已暂停开仓，请核对交易所持仓和逐笔成交");
}

function inconsistentHedgeSide(row: any) {
	const side = String(row.positionSide || row.posSide || "").toLowerCase();
	return (side === "long" && Number(row.size) < 0) || (side === "short" && Number(row.size) > 0);
}

async function syncTokenizedStockPositionProtectionsImpl(options: {
	client?: ExecutionClient;
	nowMs?: number;
} = {}): Promise<TokenizedStockProtectionAction[]> {
	await ensureStorage();
	const nowMs = options.nowMs ?? Date.now();
	const settings = await getTokenizedStockContractSettings();
	const session = classifyTokenizedStockSession(new Date(nowMs));
	const executionSnapshot = captureTradeExecutionState();
	const positions = await getOpenPositions();
	const actions: TokenizedStockProtectionAction[] = [];
	const restingKeys = new Set<string>();
	const clients = new Map<string, ExecutionClient>();
	const exchangePositionsCache = new Map<string, any[] | null>();

	// -2. 实盘/测试网模式下，先扫描交易所侧外部新开的美股永续持仓并按「仅观测不干预」自动入账
	const activeExecutionMode = settings.executionMode;
	if (activeExecutionMode !== "dry_run" || options.client) {
		try {
			const scanMode: TokenizedStockContractExecutionMode =
				activeExecutionMode === "testnet" || activeExecutionMode === "live" ? activeExecutionMode : "live";
			let scanClient = options.client || clients.get(scanMode);
			if (!scanClient) {
				scanClient = createExchangeClientForExecutionMode(scanMode) as ExecutionClient;
				clients.set(scanMode, scanClient);
			}
			if (typeof scanClient.getPositions === "function") {
				const rawSnap = await scanClient.getPositions(2, { forceRefresh: true }).catch(() => null);
				const exSnapshot = Array.isArray(rawSnap) ? rawSnap : null;
				exchangePositionsCache.set(scanMode, exSnapshot);
				if (exSnapshot && exSnapshot.length > 0) {
					const envId = quantEnvironment().id;
					const ownership = await readTokenizedStockExecutionOwnership(dbClient, envId).catch(() => null);
					const pendingContracts = new Set((ownership?.pending || []).map((o) => String(o.contract).toUpperCase()));
					// Market intents and resting entries have separate ledgers. The
					// exchange position can appear before its GTX fill is settled.
					const resting = await dbClient.execute({
						sql: `SELECT contract,side FROM tokenized_stock_resting_orders
						      WHERE environment=? AND execution_mode<>'dry_run' AND status IN ('preparing','uncertain','open')`,
						args: [envId],
					});
					for (const row of resting.rows) restingKeys.add(`${row.contract}:${row.side}`);
					const localOpenKeys = new Set(
						positions.map((p) => `${p.contract.toUpperCase()}:${p.side}`),
					);
					for (const exRow of exSnapshot) {
						const exSize = Math.abs(Number(exRow?.size || 0));
						if (!(exSize > 0)) continue;
						const ref = normalizeTokenizedStockContract(String(exRow.contract ?? exRow.symbol ?? exRow.instId ?? ""));
						if (!ref.contract) continue;
						if (!(await isUsEquityExchangeSymbol(ref.contract))) continue;
						if (inconsistentHedgeSide(exRow)) await rejectStopMismatch(ref.contract);
						const rawSide = String(exRow.positionSide || exRow.posSide || "").toLowerCase();
						const exSide: TokenizedStockContractSide =
							rawSide === "short" ? "short" : rawSide === "long" ? "long" : Number(exRow.size) < 0 ? "short" : "long";
						const key = `${ref.contract.toUpperCase()}:${exSide}`;
						if (!ownership || localOpenKeys.has(key) || pendingContracts.has(ref.contract.toUpperCase()) ||
							restingKeys.has(key) || !isPositionSnapshotCurrent(ref.contract, executionSnapshot)) continue;

						const entryPrice = safeNumber(exRow.entryPrice ?? exRow.entry_price ?? exRow.avgEntryPrice, 0);
						const markPrice = safeNumber(exRow.markPrice ?? exRow.mark_price ?? exRow.currentPrice, entryPrice);
						if (!(entryPrice > 0)) continue;
						const leverage = Math.max(1, Number.parseInt(String(exRow.leverage || "1"), 10) || 1);
						const info = await scanClient.getContractInfo?.(ref.contract).catch(() => undefined);
						const quantoMultiplier = Math.max(0, safeNumber((info as any)?.quantoMultiplier ?? (info as any)?.quanto_multiplier, 1)) || 1;
						const notionalUsdt = exSize * entryPrice * quantoMultiplier;
						const marginUsdt = notionalUsdt / leverage;
						const unrealizedPnl = safeNumber(
							exRow.unrealisedPnl ?? exRow.unrealizedPnl,
							(markPrice - entryPrice) * exSize * quantoMultiplier * (exSide === "long" ? 1 : -1),
						);

						let detectedSl: number | null = null;
						let detectedSlId: string | null = null;
						let detectedTp: number | null = null;
						let detectedTpId: string | null = null;
						if (typeof scanClient.findProtectiveStop === "function") {
							const st = await scanClient.findProtectiveStop(ref.contract, exSide).catch(() => null);
							if (st?.active && Number(st.triggerPrice) > 0) {
								detectedSl = Number(st.triggerPrice);
								detectedSlId = st.id || null;
							}
						}
						if (typeof scanClient.findNativeTakeProfit === "function") {
							const tp = await scanClient.findNativeTakeProfit(ref.contract, exSide).catch(() => null);
							if (tp?.active && Number(tp.triggerPrice) > 0) {
								detectedTp = Number(tp.triggerPrice);
								detectedTpId = tp.id || null;
							}
						}

						const ts = new Date(nowMs).toISOString();
						const positionId = `eq-ext-${ref.baseSymbol.toLowerCase()}-${exSide}-${nowMs}`;
						const newPosition: TokenizedStockContractPosition = {
							positionId,
							assetClass: "tokenized_equity_derivative",
							symbol: ref.symbol,
							contract: ref.contract,
							side: exSide,
							status: "OPEN",
							quantity: exSize,
							entryPrice,
							markPrice: markPrice || entryPrice,
							leverage,
							marginUsdt,
							notionalUsdt,
							unrealizedPnl,
							stopLoss: detectedSl ?? undefined,
							takeProfit: detectedTp ?? undefined,
							nativeStopOrderId: detectedSlId,
							riskUsd: detectedSl ? Math.abs(entryPrice - detectedSl) * exSize * quantoMultiplier : 0,
							openedAt: ts,
							updatedAt: ts,
							source: "exchange_manual",
							metadata: {
								executionMode: scanMode,
								executionEnvironment: envId,
								quantoMultiplier,
								externalManual: {
									observeOnly: true,
									discoveredAt: ts,
								},
								manualProtection: {
									pauseAutoManage: true,
									source: "exchange_manual",
									...(detectedSl ? { stopLoss: detectedSl } : {}),
									...(detectedTp ? { takeProfit: detectedTp } : {}),
									updatedAt: ts,
								},
								...(detectedSl ? { stopLoss: detectedSl, exchangeStopPrice: detectedSl } : {}),
								...(detectedSlId ? { nativeStopOrderId: detectedSlId } : {}),
								...(detectedTp ? { takeProfit: detectedTp, exchangeTpPrice: detectedTp } : {}),
								...(detectedTpId ? { nativeTpOrderId: detectedTpId } : {}),
							},
						};

						// Do not hold the database writer across an exchange history request.
						const rawFills = await scanClient.getExecutionFills?.(ref.contract, {
							startTime: nowMs - 24 * 3_600_000, endTime: nowMs + 60_000,
						}).catch(() => []);
						const tx = await dbClient.transaction("write");
						try {
							const claimed = await tx.execute({
								sql: `SELECT 1 FROM tokenized_stock_contract_positions
								      WHERE status='OPEN' AND contract=? AND side=?
								      UNION ALL SELECT 1 FROM tokenized_stock_resting_orders
								      WHERE environment=? AND contract=? AND side=? AND execution_mode<>'dry_run'
								      AND status IN ('preparing','uncertain','open') LIMIT 1`,
								args: [ref.contract, exSide, envId, ref.contract, exSide],
							});
							if (claimed.rows.length || envId !== quantEnvironment().id || !isPositionSnapshotCurrent(ref.contract, executionSnapshot)) {
								await tx.commit();
								continue;
							}
							await insertTokenizedPosition(tx, newPosition);
							let recordedOpenFills = 0;
							if (Array.isArray(rawFills)) {
								const openSide = exSide === "long" ? "buy" : "sell";
								const openFills = rawFills.filter(
									(f: any) => String(f?.side || "").toLowerCase() === openSide && Number(f?.quantity) > 0,
								);
								const byOrder = new Map<string, any[]>();
								for (const f of openFills) {
									const oid = String(f.orderId || f.id || "");
									if (!oid) continue;
									const arr = byOrder.get(oid) || [];
									arr.push(f);
									byOrder.set(oid, arr);
								}
								for (const [oid, orderFills] of byOrder.entries()) {
									const existing = await loadTokenizedTrade(tx, oid, "order_id");
									if (existing) continue;
									const qty = addOrderQuantities(orderFills.map((f) => Number(f.quantity || 0)));
									if (!(qty > 0)) continue;
									const weighted = orderFills.reduce((s, f) => s + Number(f.price || 0) * Number(f.quantity || 0), 0);
									const avgPx = weighted / qty;
									const fee = orderFills.reduce((s, f) => s + Number(f.fee || 0), 0);
									const maxTs = Math.max(...orderFills.map((f) => Number(f.timestamp || 0)), nowMs);
									await insertTokenizedTrade(tx, {
										positionId,
										timestamp: new Date(maxTs).toISOString(),
										symbol: ref.symbol,
										contract: ref.contract,
										side: exSide,
										type: "open",
										quantity: qty,
										price: avgPx,
										marginUsdt: (qty * avgPx * quantoMultiplier) / leverage,
										notionalUsdt: qty * avgPx * quantoMultiplier,
										leverage,
										source: "exchange_manual",
										orderId: oid,
										idempotencyKey: `eq-ext-open-${oid}`,
										metadata: {
											executionMode: scanMode,
											executionEnvironment: envId,
											reconciledFromExchange: true,
											fee,
											fills: orderFills,
										},
									});
									recordedOpenFills++;
								}
							}
							await tx.commit();
							localOpenKeys.add(key);
							positions.push(newPosition);
							actions.push({
								positionId,
								symbol: ref.symbol,
								action: "external_open_reconciled",
								detail: `检测到交易所外部新开美股仓位，已按「仅观测不干预」入账（qty=${exSize}, entry=${entryPrice}${recordedOpenFills ? `, 补录 ${recordedOpenFills} 笔开仓成交` : ""}）`,
							});
						} finally {
							tx.close();
						}
					}
				}
			}
		} catch (err) {
			actions.push({
				positionId: "scan",
				symbol: "US_EQUITY",
				action: "error",
				detail: `扫描交易所外部美股持仓失败: ${String((err as any)?.message || err)}`,
			});
		}
	}

	if (!positions.length) return actions;

	const protectionEnvId = quantEnvironment().id;
	const pendingOwnership = await readTokenizedStockExecutionOwnership(dbClient, protectionEnvId).catch(() => null);
	const pendingOrderContracts = new Set((pendingOwnership?.pending || []).map((o) => String(o.contract).toUpperCase()));

	for (const position of positions) {
		try {
			const recordedMode = String(position.metadata?.executionMode || "dry_run");
			const executionMode =
				recordedMode === "testnet" || recordedMode === "live" ? recordedMode : "dry_run";
			if (executionMode !== "dry_run" && (pendingOrderContracts.has(position.contract.toUpperCase()) ||
				!isPositionSnapshotCurrent(position.contract, executionSnapshot))) {
				continue;
			}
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

			// -1. Real mode: detect exchange-side close (e.g. Binance native STOP_MARKET triggered) and auto-reconcile ledger
			if (executionMode !== "dry_run" && typeof client.getPositions === "function") {
				let exSnapshot = exchangePositionsCache.get(executionMode);
				if (exSnapshot === undefined) {
					const rawSnap = await client.getPositions(2, { forceRefresh: true }).catch(() => null);
					exSnapshot = Array.isArray(rawSnap) ? rawSnap : null;
					exchangePositionsCache.set(executionMode, exSnapshot);
				}
				if (!exSnapshot) throw new Error("美股持仓快照不可核验，暂停本轮自动对账与补挂");
				if (exSnapshot) {
					const matchingEx = exSnapshot.filter((row: any) => {
						const sz = Math.abs(Number(row?.size || 0));
						if (!(sz > 0)) return false;
						const cNorm = normalizeTokenizedStockContract(String(row.contract ?? row.symbol ?? row.instId)).contract;
						const rawSide = String(row.positionSide || row.posSide || "").toLowerCase();
						const exSide = rawSide === "short" ? "short" : rawSide === "long" ? "long" : Number(row.size) < 0 ? "short" : "long";
						return cNorm === position.contract && exSide === position.side;
					});
					if (matchingEx.some(inconsistentHedgeSide) || matchingEx.length > 1)
						await rejectStopMismatch(position.contract);
					if (matchingEx.length === 0) {
						let exitPrice = position.stopLoss || markPrice || position.entryPrice;
						let closeSource = "exchange_external_close";
						let stopOrderId: string | undefined;
						if (position.nativeStopOrderId) {
							const stopDetail = await client.getProtectiveStop?.(position.contract, position.nativeStopOrderId);
							if (!stopDetail || stopDetail.unresolvedTrigger || stopDetail.active)
								throw new Error("等待原生保护单终态，暂不结算");
							if (stopDetail.side !== position.side || stopDetail.contract !== position.contract ||
								stopDetail.id !== position.nativeStopOrderId)
								await rejectStopMismatch(position.contract);
							if (stopDetail.execution) {
								if (!stopDetail.execution.orderId || !(stopDetail.execution.quantity > 0) ||
									Math.abs(stopDetail.execution.quantity - position.quantity) > 1e-8 * position.quantity)
									await rejectStopMismatch(position.contract);
								closeSource = "native_stop_triggered";
								stopOrderId = stopDetail.execution.orderId;
							}
						}
						const nativeTpOrderId = typeof position.metadata?.nativeTpOrderId === "string"
							? position.metadata.nativeTpOrderId.trim()
							: "";
						if (!stopOrderId && nativeTpOrderId) {
							const tpDetail = await client.getProtectiveStop?.(position.contract, nativeTpOrderId);
							if (!tpDetail || tpDetail.unresolvedTrigger || tpDetail.active)
								throw new Error("等待原生止盈单终态，暂不结算");
							if (tpDetail.side !== position.side || tpDetail.contract !== position.contract || tpDetail.id !== nativeTpOrderId)
								await rejectStopMismatch(position.contract);
							if (tpDetail.execution) {
								if (!tpDetail.execution.orderId || !(tpDetail.execution.quantity > 0) ||
									Math.abs(tpDetail.execution.quantity - position.quantity) > 1e-8 * position.quantity)
									await rejectStopMismatch(position.contract);
								closeSource = "native_take_profit";
								stopOrderId = tpDetail.execution.orderId;
							}
						}
						let closeFills: Array<Record<string, any>> = [];
						let recordedQuantity = position.quantity;
						if (typeof client.getExecutionFills === "function") {
							const recordedFillIds = new Set<string>();
							const recordedOrderIds = new Set<string>();
							try {
								const priorCloses = await dbClient.execute({
									sql: "SELECT order_id, metadata_json FROM tokenized_stock_contract_trades WHERE position_id = ? AND type = 'close'",
									args: [position.positionId],
								});
								for (const row of priorCloses.rows) {
									if (row.order_id) recordedOrderIds.add(String(row.order_id));
									const meta = row.metadata_json ? JSON.parse(String(row.metadata_json)) : {};
									const prevFills = Array.isArray(meta?.fills) ? meta.fills : [];
									for (const pf of prevFills) {
										if (pf && typeof pf === "object") {
											if ((pf as any).id) recordedFillIds.add(String((pf as any).id));
											if ((pf as any).orderId) recordedOrderIds.add(String((pf as any).orderId));
										}
									}
								}
							} catch { throw new Error("美股历史平仓成交无法核验，暂不结算"); }
							const openedMs = Date.parse(position.openedAt) || nowMs - 3_600_000;
							const fills = await client
								.getExecutionFills(position.contract, {
									startTime: Math.max(0, openedMs - 60_000),
									endTime: nowMs + 60_000,
								})
								.catch(() => []);
							const closingSide = position.side === "long" ? "sell" : "buy";
							const recentCloseFills = selectUnrecordedTokenizedCloseFills({
								fills: Array.isArray(fills) ? fills.filter(f => f.contract === position.contract &&
									f.positionSide === position.side && f.timestamp >= Math.max(0, openedMs - 60_000)) : [],
								closingSide,
								stopOrderId,
								recordedFillIds,
								recordedOrderIds,
							});
							if (recentCloseFills.length > 0) {
								closeFills = recentCloseFills as Array<Record<string, any>>;
								const totalQty = addOrderQuantities(recentCloseFills.map((f) => f.quantity));
								const weighted = recentCloseFills.reduce((s, f) => s + f.price * f.quantity, 0);
								if (!Number.isFinite(totalQty) || totalQty > position.quantity * (1 + 1e-8))
									await rejectStopMismatch(position.contract);
								if (new Set(recentCloseFills.map(f => f.id)).size !== recentCloseFills.length)
									throw new Error("美股平仓成交编号重复，暂不结算");
								if ((closeSource === "native_stop_triggered" || closeSource === "native_take_profit") && recentCloseFills.some(f => String(f.orderId) !== stopOrderId))
									throw new Error("等待原生保护子订单完整成交，暂不结算");
								if ((position.nativeStopOrderId || nativeTpOrderId) && Math.abs(totalQty - position.quantity) > 1e-8 * position.quantity)
									throw new Error("等待受保护持仓的完整平仓成交，暂不结算");
								if (totalQty > 0) {
									exitPrice = weighted / totalQty;
									if (Math.abs(totalQty - position.quantity) <= 1e-8 * position.quantity)
										recordedQuantity = totalQty;
								}
							}
						}
						if ((position.nativeStopOrderId || nativeTpOrderId) && !closeFills.length)
							throw new Error("等待受保护持仓的完整平仓成交，暂不结算");
						const fillOrderIds = [...new Set(closeFills.map((f) => String(f.orderId || "").trim()).filter(Boolean))];
						if (!stopOrderId && fillOrderIds.length === 1) {
							stopOrderId = fillOrderIds[0];
						}
						const ts = new Date(nowMs).toISOString();
						const tx = await dbClient.transaction("write");
						try {
							const changed = await tx.execute({
								sql: `UPDATE tokenized_stock_contract_positions
								      SET status='CLOSED', quantity=0, margin_usdt=0, notional_usdt=0, mark_price=?, unrealized_pnl=0, updated_at=?
								      WHERE position_id=? AND status='OPEN' AND quantity=?`,
								args: [exitPrice, ts, position.positionId, position.quantity],
							});
							if (changed.rowsAffected === 1) {
								const groupedByOrder = !stopOrderId && fillOrderIds.length > 1
									? fillOrderIds.map((oid) => {
										const groupFills = closeFills.filter((f) => String(f.orderId || "").trim() === oid);
										const groupQty = addOrderQuantities(groupFills.map((f) => Number(f.quantity)));
										const groupPrice = groupQty > 0
											? groupFills.reduce((s, f) => s + Number(f.price) * Number(f.quantity), 0) / groupQty
											: exitPrice;
										return { orderId: oid, quantity: groupQty, price: groupPrice, fills: groupFills };
									})
									: [{ orderId: stopOrderId, quantity: recordedQuantity, price: exitPrice, fills: closeFills }];
								for (let idx = 0; idx < groupedByOrder.length; idx++) {
									const chunk = groupedByOrder[idx];
									const reconPnl = computeTokenizedClosePnl({
										side: position.side,
										entryPrice: position.entryPrice,
										exitPrice: chunk.price,
										quantity: chunk.quantity,
										multiplier: quantoMultiplier,
										fills: chunk.fills,
									});
									const share = recordedQuantity > 0 ? chunk.quantity / recordedQuantity : 1;
									await insertTokenizedTrade(tx, {
										positionId: position.positionId,
										timestamp: ts,
										symbol: position.symbol,
										contract: position.contract,
										side: position.side,
										type: "close",
										quantity: chunk.quantity,
										price: chunk.price,
										marginUsdt: position.marginUsdt * share,
										notionalUsdt: chunk.quantity * chunk.price * quantoMultiplier,
										leverage: position.leverage,
										source: closeSource,
										orderId: chunk.orderId,
										idempotencyKey: idx === 0
											? `eq-reconcile-${position.positionId}`
											: `eq-reconcile-${position.positionId}-${chunk.orderId}`,
										metadata: {
											executionMode,
											executionEnvironment: position.metadata?.executionEnvironment,
											reconciledFromExchange: true,
											entryPrice: reconPnl.entryPrice,
											grossPnl: reconPnl.grossPnl,
											fee: reconPnl.fee,
											realizedPnl: reconPnl.realizedPnl,
											...(chunk.fills.length ? { fills: chunk.fills } : {}),
										},
									});
								}
							}
							await tx.commit();
						} finally {
							tx.close();
						}
						actions.push({
							positionId: position.positionId,
							symbol: position.symbol,
							action: "external_stop_reconciled",
							detail: `交易所仓位已归零 (${closeSource})，自动对账平仓结算 @ ${exitPrice.toFixed(4)}`,
						});
						continue;
					}

					// -0.5. Real mode: detect external add / partial close (quantity or entryPrice drift) and reconcile ledger
					const exRow = matchingEx[0];
					const exSize = Math.abs(Number(exRow?.size || 0));
					const exEntry = safeNumber(exRow?.entryPrice ?? exRow?.entry_price ?? exRow?.avgEntryPrice, position.entryPrice);
					const exLev = Math.max(1, Number.parseInt(String(exRow?.leverage || position.leverage || "1"), 10) || position.leverage);
					const sizeChanged = Math.abs(exSize - position.quantity) > 1e-8;
					if (!isPositionSnapshotCurrent(position.contract, executionSnapshot) ||
						(sizeChanged && exSize > position.quantity && restingKeys.has(`${position.contract}:${position.side}`))) continue;
					const entryChanged = exEntry > 0 && Math.abs(exEntry - position.entryPrice) > Math.max(1e-6, position.entryPrice * 0.0002);
					if (sizeChanged || entryChanged || exLev !== position.leverage) {
						const prevQty = position.quantity;
						const prevEntry = position.entryPrice;
						const nextNotional = exSize * exEntry * quantoMultiplier;
						const nextMargin = nextNotional / exLev;
						const nextRiskUsd = position.stopLoss ? Math.abs(exEntry - position.stopLoss) * exSize * quantoMultiplier : 0;
						const ts = new Date(nowMs).toISOString();
						let deltaRecorded = 0;
						if (sizeChanged && typeof client.getExecutionFills === "function") {
							const isAdd = exSize > prevQty;
							const wantSide = isAdd
								? (position.side === "long" ? "buy" : "sell")
								: (position.side === "long" ? "sell" : "buy");
							const openedMs = Date.parse(position.openedAt) || nowMs - 24 * 3_600_000;
							const rawFills = await client
								.getExecutionFills(position.contract, { startTime: Math.max(0, openedMs - 60_000), endTime: nowMs + 60_000 })
								.catch(() => []);
							const matchedFills = (Array.isArray(rawFills) ? rawFills : []).filter(
								(f: any) => String(f?.side || "").toLowerCase() === wantSide && Number(f?.quantity) > 0,
							);
							const byOrder = new Map<string, any[]>();
							for (const f of matchedFills) {
								const oid = String(f.orderId || f.id || "");
								if (!oid) continue;
								const arr = byOrder.get(oid) || [];
								arr.push(f);
								byOrder.set(oid, arr);
							}
							for (const [oid, orderFills] of byOrder.entries()) {
								const dup = await loadTokenizedTrade(dbClient, oid, "order_id");
								if (dup) continue;
								const qty = addOrderQuantities(orderFills.map((f) => Number(f.quantity || 0)));
								if (!(qty > 0)) continue;
								const avgPx = orderFills.reduce((s, f) => s + Number(f.price || 0) * Number(f.quantity || 0), 0) / qty;
								const maxTs = Math.max(...orderFills.map((f) => Number(f.timestamp || 0)), nowMs);
								const pnlInfo = !isAdd
									? computeTokenizedClosePnl({
											side: position.side,
											entryPrice: prevEntry,
											exitPrice: avgPx,
											quantity: qty,
											multiplier: quantoMultiplier,
											fills: orderFills,
										})
									: null;
								const fee = orderFills.reduce((s, f) => s + Number(f.fee || 0), 0);
								await insertTokenizedTrade(dbClient, {
									positionId: position.positionId,
									timestamp: new Date(maxTs).toISOString(),
									symbol: position.symbol,
									contract: position.contract,
									side: position.side,
									type: isAdd ? "open" : "close",
									quantity: qty,
									price: avgPx,
									marginUsdt: (qty * avgPx * quantoMultiplier) / exLev,
									notionalUsdt: qty * avgPx * quantoMultiplier,
									leverage: exLev,
									source: isAdd ? "exchange_external_add" : "exchange_external_partial_close",
									orderId: oid,
									idempotencyKey: `eq-ext-delta-${oid}-${isAdd ? "open" : "close"}`,
									metadata: {
										executionMode,
										executionEnvironment: position.metadata?.executionEnvironment,
										reconciledFromExchange: true,
										fee,
										...(pnlInfo
											? {
													entryPrice: pnlInfo.entryPrice,
													grossPnl: pnlInfo.grossPnl,
													realizedPnl: pnlInfo.realizedPnl,
												}
											: {}),
										fills: orderFills,
									},
								});
								deltaRecorded++;
							}
						}
						await dbClient.execute({
							sql: `UPDATE tokenized_stock_contract_positions
							      SET quantity=?, entry_price=?, leverage=?, margin_usdt=?, notional_usdt=?, risk_usd=?, updated_at=?
							      WHERE position_id=? AND status='OPEN'`,
							args: [exSize, exEntry, exLev, nextMargin, nextNotional, nextRiskUsd, ts, position.positionId],
						});
						position.quantity = exSize;
						position.entryPrice = exEntry;
						position.leverage = exLev;
						position.marginUsdt = nextMargin;
						position.notionalUsdt = nextNotional;
						position.riskUsd = nextRiskUsd;
						actions.push({
							positionId: position.positionId,
							symbol: position.symbol,
							action: "external_size_reconciled",
							detail: `交易所仓位同步更新（qty ${prevQty} -> ${exSize}, entry ${prevEntry} -> ${exEntry}${deltaRecorded ? `, 补录 ${deltaRecorded} 笔外部成交` : ""}）`,
						});
					}

					// -0.25. Real mode: reverse-sync Binance native SL / TP when user modified orders directly on exchange
					const isObserveOnly = isExternalObserveOnlyPosition(position);
					let protectionMetaDirty = false;
					const nextProtMeta: Record<string, any> = { ...(position.metadata || {}) };
					if (typeof client.findProtectiveStop === "function") {
						// null confirms absence. A failed read must preserve the last known protection.
						const exStop = await client.findProtectiveStop(position.contract, position.side).catch(() => undefined);
						if (exStop?.active && Number(exStop.triggerPrice) > 0) {
							const exSlPx = Number(exStop.triggerPrice);
							const validSide = position.side === "long" ? exSlPx < markPrice : exSlPx > markPrice;
							const idChanged = Boolean(exStop.id && exStop.id !== position.nativeStopOrderId);
							const pxChanged = !position.stopLoss || Math.abs(exSlPx - position.stopLoss) > Math.max(1e-6, exSlPx * 1e-5);
							if (validSide && (idChanged || pxChanged)) {
								position.stopLoss = exSlPx;
								position.nativeStopOrderId = exStop.id;
								nextProtMeta.stopLoss = exSlPx;
								nextProtMeta.nativeStopOrderId = exStop.id;
								nextProtMeta.exchangeStopPrice = exSlPx;
								protectionMetaDirty = true;
								actions.push({
									positionId: position.positionId,
									symbol: position.symbol,
									action: "external_protection_synced",
									detail: `检测到交易所原生止损变更，已反向同步止损价 ${exSlPx} (#${exStop.id})`,
								});
							}
						} else if (exStop === null && isObserveOnly && (position.stopLoss || position.nativeStopOrderId)) {
							position.stopLoss = undefined;
							position.nativeStopOrderId = null;
							delete nextProtMeta.stopLoss;
							delete nextProtMeta.nativeStopOrderId;
							delete nextProtMeta.exchangeStopPrice;
							protectionMetaDirty = true;
						}
					}
					if (typeof client.findNativeTakeProfit === "function") {
						const exTp = await client.findNativeTakeProfit(position.contract, position.side).catch(() => undefined);
						if (exTp?.active && Number(exTp.triggerPrice) > 0) {
							const exTpPx = Number(exTp.triggerPrice);
							const idChanged = Boolean(exTp.id && exTp.id !== nextProtMeta.nativeTpOrderId);
							const pxChanged = !position.takeProfit || Math.abs(exTpPx - position.takeProfit) > Math.max(1e-6, exTpPx * 1e-5);
							if (idChanged || pxChanged) {
								position.takeProfit = exTpPx;
								nextProtMeta.takeProfit = exTpPx;
								nextProtMeta.nativeTpOrderId = exTp.id;
								nextProtMeta.exchangeTpPrice = exTpPx;
								protectionMetaDirty = true;
								actions.push({
									positionId: position.positionId,
									symbol: position.symbol,
									action: "external_protection_synced",
									detail: `检测到交易所原生止盈变更，已反向同步止盈价 ${exTpPx} (#${exTp.id})`,
								});
							}
						} else if (exTp === null && (isObserveOnly || nextProtMeta.nativeTpOrderId) && (position.takeProfit || nextProtMeta.nativeTpOrderId)) {
							// 若之前已同步交易所原生止盈但交易所已撤单，反向清空避免图面残留旧线
							position.takeProfit = undefined;
							delete nextProtMeta.takeProfit;
							delete nextProtMeta.nativeTpOrderId;
							delete nextProtMeta.exchangeTpPrice;
							protectionMetaDirty = true;
						}
					}
					if (protectionMetaDirty) {
						position.metadata = nextProtMeta;
						position.riskUsd = position.stopLoss
							? Math.abs(position.entryPrice - position.stopLoss) * position.quantity * quantoMultiplier
							: 0;
						await dbClient.execute({
							sql: `UPDATE tokenized_stock_contract_positions
							      SET stop_loss=?, take_profit=?, native_stop_order_id=?, risk_usd=?, metadata_json=?, updated_at=?
							      WHERE position_id=? AND status='OPEN'`,
							args: [
								position.stopLoss ?? null,
								position.takeProfit ?? null,
								position.nativeStopOrderId ?? null,
								position.riskUsd,
								encodeJson(nextProtMeta),
								new Date(nowMs).toISOString(),
								position.positionId,
							],
						});
					}
				}
			}

			const unrealizedPnl = (markPrice - position.entryPrice) * position.quantity * quantoMultiplier * dir;
			await dbClient.execute({
				sql: `UPDATE tokenized_stock_contract_positions
				      SET mark_price = ?, unrealized_pnl = ?, updated_at = ?
				      WHERE position_id = ? AND status = 'OPEN' AND quantity = ?`,
				args: [markPrice, unrealizedPnl, new Date(nowMs).toISOString(), position.positionId, position.quantity],
			});

			// 外部手动开仓 · 仅观测不干预：跳过所有自动平仓、保本重锚与强制补挂止损
			if (isExternalObserveOnlyPosition(position)) {
				continue;
			}

			const manualTo = (position.metadata?.manualTimeoutOverride && typeof position.metadata.manualTimeoutOverride === "object"
				? position.metadata.manualTimeoutOverride
				: {}) as Record<string, any>;
			const allowOvernightOverride = manualTo.allowOvernight === true;
			const pauseAutoManage = isTokenizedStockAutoManagePaused(position);
			const isThreeEnginePos = isThreeEngineTokenizedPosition(position);
			const closeBucket = Math.floor(nowMs / 60_000);

			// 0. Pre-weekend gap protection close (respect pauseAutoManage and multi-day/24x7 three-engine contracts)
			if (
				!pauseAutoManage &&
				!isThreeEnginePos &&
				settings.weekendGuardMode === "close_before_weekend" &&
				isUsEquityPreWeekendWindow(session)
			) {
				const res = await executeTokenizedStockContractClose(
					{
						positionId: position.positionId,
						percent: 100,
						price: markPrice,
						source: "equity_pre_weekend_guard",
						idempotencyKey: `eq-weekend-${position.positionId}-${closeBucket}`,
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

			// 0b. Intraday EOD protection close for ORB 30m regular-session positions (>= 15:45 ET)
			const isIntradayOrb =
				String(position.source || position.metadata?.strategy || position.metadata?.source || "").includes(
					"orb_30m_regular",
				) || position.metadata?.intradayOnly === true;
			if (!pauseAutoManage && isIntradayOrb && !allowOvernightOverride && isUsEquityIntradayCloseWindow(session)) {
				const res = await executeTokenizedStockContractClose(
					{
						positionId: position.positionId,
						percent: 100,
						price: markPrice,
						source: "equity_intraday_eod_guard",
						idempotencyKey: `eq-eod-${position.positionId}-${closeBucket}`,
					},
					{ client },
				);
				actions.push({
					positionId: position.positionId,
					symbol: position.symbol,
					action: res.success ? "intraday_eod_closed" : "error",
					detail: res.success
						? `美股日内策略（ORB 30m）收盘前（15:45 ET）自动平仓 @ ${markPrice}`
						: `美股日内收盘平仓失败: ${res.message}`,
				});
				continue;
			}

			// 1. Breakeven stop re-anchor when unrealized profit >= breakevenRMultiple * R (exempt three-engine strategies)
			const initialStop = toOptionalPositive(position.metadata?.initialStopLoss ?? position.stopLoss);
			const alreadyBreakeven = position.metadata?.breakevenMoved === true;
			if (
				!pauseAutoManage &&
				!isThreeEnginePos &&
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
						const prevStop = position.stopLoss;
						const prevMeta = position.metadata;
						const supportsAtomicAmend = typeof (client as any).amendProtectiveStop === "function";
						const useLayeredSoftBe =
							executionMode !== "dry_run" &&
							Boolean(prevOrderId) &&
							!supportsAtomicAmend &&
							Number.isFinite(Number(prevStop)) &&
							Number(prevStop) > 0;
						if (useLayeredSoftBe) {
							// 不支持原子改价的交易所（如 Binance）：采用软硬分层保本，保留原原生止损硬单避免先撤后挂造裸仓与熔断，
							// 将保本价写入 metadata.softBreakevenStop 由本地监控实时触发市价平仓。
							const nextMeta = {
								...(position.metadata || {}),
								initialStopLoss: initialStop,
								softBreakevenStop: beStop,
								breakevenMoved: true,
								breakevenMovedAt: new Date(nowMs).toISOString(),
							};
							position.metadata = nextMeta;
							await dbClient.execute({
								sql: "UPDATE tokenized_stock_contract_positions SET metadata_json=?, updated_at=? WHERE position_id=?",
								args: [encodeJson(nextMeta), new Date(nowMs).toISOString(), position.positionId],
							});
							actions.push({
								positionId: position.positionId,
								symbol: position.symbol,
								action: "breakeven_moved",
								detail: `浮盈达到 ${settings.breakevenRMultiple}R，软硬分层保本生效：保留原原生止损 ${prevStop}，本地软保本止损收紧至 ${beStop}`,
							});
						} else {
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
								try {
									await attachVerifiedNativeStop(client, position, info, { allowProfitLock: true, markPrice });
								} catch (reattachErr) {
									console.error(
										`[tokenized-stock] 美股移保本重挂原生止损失败 (${position.symbol} beStop=${beStop} prevStop=${prevStop})，立即回退尝试恢复原止损单避免裸仓:`,
										message(reattachErr),
									);
									position.stopLoss = prevStop;
									position.metadata = prevMeta;
									if (prevStop && prevStop > 0) {
										try {
											await attachVerifiedNativeStop(client, position, info, { allowProfitLock: true, markPrice });
											actions.push({
												positionId: position.positionId,
												symbol: position.symbol,
												action: "stop_reattached",
												detail: `移保本至 ${beStop} 失败，已恢复原原生止损 ${prevStop}`,
											});
											continue;
										} catch (restoreErr) {
											await latchAccountHalt(dbClient, `equity_breakeven_reattach_failed:${position.symbol}`, false).catch(() => {});
											throw restoreErr;
										}
									}
									await latchAccountHalt(dbClient, `equity_breakeven_reattach_failed:${position.symbol}`, false).catch(() => {});
									throw reattachErr;
								}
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
			}

			// 2. Real mode: ensure Binance native protective stop is alive
			if (executionMode !== "dry_run" && position.stopLoss && typeof client.placeProtectiveStop === "function") {
				if (!isPositionSnapshotCurrent(position.contract, executionSnapshot)) continue;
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
					const newOrderId = await attachVerifiedNativeStop(client, position, info, { allowProfitLock: true, markPrice });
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
						idempotencyKey: `eq-sl-${position.positionId}-${closeBucket}`,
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

			// 2b. Real-mode soft breakeven trigger (layered on top of preserved native stop)
			const softBeStop = Number(position.metadata?.softBreakevenStop);
			if (
				executionMode !== "dry_run" &&
				!pauseAutoManage &&
				Number.isFinite(softBeStop) &&
				softBeStop > 0 &&
				((position.side === "long" && markPrice <= softBeStop) ||
					(position.side === "short" && markPrice >= softBeStop))
			) {
				const res = await executeTokenizedStockContractClose(
					{
						positionId: position.positionId,
						percent: 100,
						price: markPrice,
						source: "equity_soft_breakeven",
						idempotencyKey: `eq-softbe-${position.positionId}-${closeBucket}`,
					},
					{ client },
				);
				actions.push({
					positionId: position.positionId,
					symbol: position.symbol,
					action: res.success ? "stop_loss_closed" : "error",
					detail: res.success
						? `触发软保本止损 ${softBeStop}，已市价平仓 @ ${markPrice}`
						: `软保本止损平仓失败: ${res.message}`,
				});
				continue;
			}

			// 3. Take-profit trigger (exempt paused positions and three-engine positions that exit by daily close / Z-score / rebalance)
			// 实盘已挂有交易所原生 TAKE_PROFIT_MARKET 时，本地 30s 兜底加 0.15% 越过缓冲，避免与交易所原生单同秒竞态报 -2022
			const hasActiveNativeTp = Boolean(
				executionMode !== "dry_run" &&
				typeof position.metadata?.nativeTpOrderId === "string" &&
				position.metadata.nativeTpOrderId,
			);
			const tpBufferMult = hasActiveNativeTp ? 0.0015 : 0;
			if (
				!pauseAutoManage &&
				!isThreeEnginePos &&
				position.takeProfit &&
				((position.side === "long" && markPrice >= position.takeProfit * (1 + tpBufferMult)) ||
					(position.side === "short" && markPrice <= position.takeProfit * (1 - tpBufferMult)))
			) {
				const res = await executeTokenizedStockContractClose(
					{
						positionId: position.positionId,
						percent: 100,
						price: markPrice,
						source: "equity_take_profit",
						idempotencyKey: `eq-tp-${position.positionId}-${closeBucket}`,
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

			// 4. Max holding hours expiry (respecting manualTimeoutOverride)
			const openedMs = Date.parse(position.openedAt);
			const holdingHours = Number.isFinite(openedMs) ? (nowMs - openedMs) / 3_600_000 : 0;
			const manualExpMs = Number(manualTo.expiresAtMs);
			const disableAutoTimeout = manualTo.disableAutoTimeout === true;
			const effectiveExpMs = disableAutoTimeout
				? null
				: Number.isFinite(manualExpMs) && manualExpMs > 0
					? manualExpMs
					: position.maxHoldingHours && Number.isFinite(openedMs)
						? openedMs + position.maxHoldingHours * 3_600_000
						: null;
			if (!pauseAutoManage && effectiveExpMs !== null && nowMs >= effectiveExpMs) {
				const res = await executeTokenizedStockContractClose(
					{
						positionId: position.positionId,
						percent: 100,
						price: markPrice,
						source: "equity_max_holding_timeout",
						idempotencyKey: `eq-timeout-${position.positionId}-${closeBucket}`,
					},
					{ client },
				);
				actions.push({
					positionId: position.positionId,
					symbol: position.symbol,
					action: res.success ? "max_holding_closed" : "error",
					detail: res.success
						? `持仓达 ${holdingHours.toFixed(1)}h 到期上限，已自动平仓 @ ${markPrice}`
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

function isBenignRestingCancelError(error: unknown): boolean {
	const msg = String((error as any)?.message || error || "").toLowerCase();
	return (
		msg.includes("-2011") ||
		msg.includes("unknown order") ||
		msg.includes("order does not exist") ||
		msg.includes("already")
	);
}

// A stop can outlive the position if placement succeeded but verification failed.
// Only the exact acknowledged stop can be canceled, under the original lock
// and after a fresh, flat exchange snapshot. A missing lookup is not terminal.
async function confirmRestingStopCleared(
	client: ExecutionClient,
	position: TokenizedStockContractPosition,
	failure: unknown,
	submitted?: StopSubmission,
) {
	const { contract, side } = position;
	const mode = recordedRealMode(position);
	const environment = position.metadata?.executionEnvironment;
	if (!mode || typeof environment !== "string") return false;
	const env = assertQuantEnvironment(mode, environment);
	if (!submitted?.id) {
		const rejected = failure instanceof OrderNotSubmittedError || failure instanceof ProtectiveStopAlreadyExistsError ||
			failure instanceof ProtectiveStopPositionMissingError || failure instanceof ProtectiveStopTriggerCrossedError;
		if (submitted && !rejected) {
			// A lost acknowledgement cannot authorize cancellation by symbol.
			// Only terminal evidence for the exact client ID resolves it.
			const stop = await client.getProtectiveStopByClientId?.(contract, submitted.clientId);
			return !!stop?.id && stop.contract === contract && stop.side === side && stop.stopMarket &&
				stop.active === false && !stop.execution && !stop.unresolvedTrigger;
		}
		if (client.findProtectiveStop) return await client.findProtectiveStop(contract, side) === null;
		const open = await client.getOpenConditionalOrders?.(contract);
		return Array.isArray(open) && open.length === 0;
	}
	const { id, price } = submitted;
	const read = async () => {
		const stop = await client.getProtectiveStop?.(contract, id);
		if (!stop || stop.id !== id || stop.contract !== contract || stop.side !== side ||
			!stop.stopMarket || stop.execution || stop.unresolvedTrigger) return null;
		return stop;
	};
	const existing = await read();
	if (!existing) return false;
	if (existing.active === false) return true;
	if (!client.cancelProtectiveStop || existing.triggerPrice !== price ||
		!protectiveStopMatches(existing, { contract, side, price })) return false;
	if (await verifyTokenizedExchangePosition(client, contract, env) || !(await checkExecutionOwner(dbClient, env.id))) return false;
	assertQuantEnvironment(mode, environment);
	await client.cancelProtectiveStop(contract, id).catch(() => {});
	return (await read())?.active === false;
}

// Keep the optional take-profit adapter outside the emergency close path.
async function protectRestingFill(
	client: ExecutionClient,
	position: TokenizedStockContractPosition,
	ownTerminalFill: boolean,
) {
	let submitted: StopSubmission | undefined;
	try {
		const info = await client.getContractInfo?.(position.contract).catch(() => undefined);
		const nativeStopId = await attachVerifiedNativeStop(client, position, info, {
			onSubmitted: stop => { submitted = stop; },
		});
		return { info, nativeStopId };
	} catch (stopErr) {
		const emergency = ownTerminalFill ? await closeTokenizedPosition(
			{
				positionId: position.positionId,
				percent: 100,
				source: "equity_resting_native_stop_failed_emergency",
			},
			{ client },
			position,
		).catch(() => null) : null;
		const emergencyClosed = Boolean(emergency?.success && emergency.position?.status === "CLOSED");
		const haltOptions = { environment: String(position.metadata?.executionEnvironment) };
		if (!emergencyClosed) {
			await latchAccountHalt(dbClient, `equity_resting_emergency_close_unconfirmed:${position.symbol}:${position.positionId}`,
				false, haltOptions);
			throw new Error(`挂单成交后原生止损安装失败，紧急平仓待核验: ${message(stopErr)}`);
		}
		if (!(await confirmRestingStopCleared(client, position, stopErr, submitted).catch(() => false))) {
			await latchAccountHalt(dbClient, `equity_resting_emergency_stop_unconfirmed:${position.symbol}:${position.positionId}`,
				false, haltOptions);
			throw new Error("挂单成交后已触发紧急平仓，原生止损状态待核验");
		}
		throw new Error(`挂单成交后原生止损安装失败，已触发紧急平仓: ${message(stopErr)}`);
	}
}

async function settleTokenizedStockRestingFill(
	client: ExecutionClient,
	order: TokenizedStockRestingOrder,
	filledSize: number,
	fallbackPrice: number,
	options: { terminal?: boolean; nowMs?: number; source?: "stream" | "poll" | "cancel"; lookupAt?: number } = {},
): Promise<TokenizedStockContractPosition | null> {
	const receiptAt = Date.now();
	const terminal = options.terminal !== false;
	const nowMs = options.nowMs ?? Date.now();
	if (!(filledSize > 0) || !(fallbackPrice > 0)) {
		throw new Error("美股挂单成交数量或价格无效");
	}
	const isReal = order.executionMode !== "dry_run";
	const orderId = String(order.orderId || `dry-rest-${order.id}`);
	let fillPrice = fallbackPrice > 0 ? fallbackPrice : order.limitPrice;
	let totalFee = 0;
	let fills: ExecutionFill[] = [];
	if (isReal && order.orderId && typeof client.getExecutionFills === "function") {
		try {
			const rawFills = await client.getExecutionFills(order.contract, {
				startTime: Math.max(0, Date.parse(order.createdAt) - 60_000),
				endTime: nowMs + 5_000,
				expectedOrder: { id: order.orderId, quantity: filledSize },
			});
			const matched = (rawFills || []).filter((f) => String(f.orderId) === order.orderId);
			if (matched.length > 0) {
				const qtySum = addOrderQuantities(matched.map((f) => Math.abs(safeNumber(f.quantity, 0))));
				const notionalSum = matched.reduce(
					(s, f) => s + Math.abs(safeNumber(f.quantity, 0)) * safeNumber(f.price, 0),
					0,
				);
				if (qtySum > 0 && notionalSum > 0) {
					fillPrice = notionalSum / qtySum;
					fills = matched;
				}
				totalFee = matched.reduce((s, f) => s + safeNumber(f.fee, 0), 0);
			}
		} catch {}
	}

	if (options.source === "stream") {
		// A private notification may precede userTrades visibility. Never
		// accelerate an incomplete receipt into a zero-fee or partial ledger row.
		if (!fills.length || new Set(fills.map(f => f.id)).size !== fills.length ||
			fills.some(f => !f.id || f.contract !== order.contract || f.positionSide !== order.side ||
				f.side !== (order.side === "long" ? "buy" : "sell") || !Number.isFinite(f.quantity) || !(f.quantity > 0) ||
				!Number.isFinite(f.price) || !(f.price > 0) || !Number.isFinite(f.fee) || !f.feeCurrency ||
				!Number.isSafeInteger(f.timestamp) || !(f.timestamp > 0)) ||
			Math.abs(addOrderQuantities(fills.map(f => f.quantity)) - filledSize) > filledSize * 1e-8) return null;
		if (order.executionMode === "dry_run" || !(await checkExecutionOwner(dbClient, order.environment))) return null;
		assertQuantEnvironment(order.executionMode, order.environment);
	}

	const mult = Math.max(0, safeNumber(order.metadata?.quantoMultiplier, 1)) || 1;
	const nowIso = new Date(nowMs).toISOString();
	const positionId = order.positionId || `tsc_r_${order.id.slice(0, 18)}`;
	const finalStatus: TokenizedStockRestingOrderStatus = !terminal
		? "open"
		: filledSize >= order.quantity - 1e-8
			? "filled"
			: "partially_filled";
	const notionalUsdt = filledSize * mult * fillPrice;
	const marginUsdt = notionalUsdt / Math.max(1, order.leverage);
	const riskUsd = Number((filledSize * mult * Math.abs(fillPrice - order.stopLoss)).toFixed(4));
	const positionMeta: Record<string, unknown> = {
		...(order.metadata || {}),
		executionMode: order.executionMode,
		executionEnvironment: order.environment,
		quantoMultiplier: mult,
		restingOrderId: order.id,
		requestedEntryQuantity: order.quantity,
		exchangeOrderId: orderId,
		strategy: order.strategy || undefined,
		intentNote: order.intentNote || undefined,
		initialStopLoss: order.stopLoss,
		stopLoss: order.stopLoss,
		takeProfit: order.takeProfit ?? undefined,
		riskUsd,
		fee: totalFee,
		...(fills.length ? { fills } : {}),
	};

	const writeAt = Date.now();
	const tx = await dbClient.transaction("write");
	let settledPosition: TokenizedStockContractPosition | null = null;
	try {
		const curRow = (
			await tx.execute({
				sql: "SELECT status, filled_quantity, position_id FROM tokenized_stock_resting_orders WHERE id=?",
				args: [order.id],
			})
		).rows[0];
		if (!curRow || !["open", "preparing", "uncertain"].includes(String(curRow.status))) {
			await tx.commit();
			return null;
		}
		let addTargetPosId: string | null = null;
		try {
			const noteObj = order.intentNote ? JSON.parse(String(order.intentNote)) : null;
			if (noteObj && typeof noteObj.addToPositionId === "string" && noteObj.addToPositionId.trim()) {
				addTargetPosId = noteObj.addToPositionId.trim();
			}
		} catch {}
		const targetMergePos = addTargetPosId ? await loadTokenizedPosition(tx, addTargetPosId) : null;
		const existingPos = targetMergePos && targetMergePos.status === "OPEN"
			? targetMergePos
			: await loadTokenizedPosition(tx, positionId);
		const isMergeIntoOther = Boolean(targetMergePos && targetMergePos.status === "OPEN");
		const effectivePosId = isMergeIntoOther ? targetMergePos!.positionId : positionId;
		const priorFilled = safeNumber(curRow.filled_quantity, 0);
		const incrementalFilled = Math.max(0, subtractOrderQuantity(filledSize, priorFilled));
		if (existingPos && isMergeIntoOther) {
			if (incrementalFilled > 1e-10) {
				const mult = Math.max(0, safeNumber(existingPos.metadata?.quantoMultiplier, 1)) || 1;
				const mergedQty = addOrderQuantities([existingPos.quantity, incrementalFilled]);
				const mergedEntry = mergedQty > 0 ? (existingPos.quantity * existingPos.entryPrice + incrementalFilled * fillPrice) / mergedQty : existingPos.entryPrice;
				const mergedNotional = mergedQty * mergedEntry * mult;
				const mergedMargin = mergedNotional / existingPos.leverage;
				const mergedRisk = existingPos.stopLoss ? Math.abs(mergedEntry - existingPos.stopLoss) * mergedQty * mult : (existingPos.riskUsd ?? null);
				settledPosition = {
					...existingPos,
					quantity: mergedQty,
					entryPrice: Number(mergedEntry.toFixed(6)),
					markPrice: fillPrice,
					marginUsdt: mergedMargin,
					notionalUsdt: mergedNotional,
					riskUsd: mergedRisk,
					updatedAt: nowIso,
					metadata: {
						...(existingPos.metadata || {}),
						manualAdds: [
							...(Array.isArray(existingPos.metadata?.manualAdds) ? (existingPos.metadata.manualAdds as any[]).slice(-9) : []),
							{ orderId, qty: incrementalFilled, price: fillPrice, at: nowIso, type: "limit_gtx" },
						],
					},
				};
				await tx.execute({
					sql: `UPDATE tokenized_stock_contract_positions
					      SET quantity=?, entry_price=?, mark_price=?, margin_usdt=?, notional_usdt=?, risk_usd=?, updated_at=?, metadata_json=?
					      WHERE position_id=?`,
					args: [
						settledPosition.quantity,
						settledPosition.entryPrice,
						settledPosition.markPrice,
						settledPosition.marginUsdt,
						settledPosition.notionalUsdt,
						settledPosition.riskUsd ?? null,
						nowIso,
						encodeJson(settledPosition.metadata),
						effectivePosId,
					],
				});
				const addTradeKey = `resting-add-trade-${order.id}`;
				const existingAddTrade = (
					await tx.execute({
						sql: "SELECT id FROM tokenized_stock_contract_trades WHERE idempotency_key=? LIMIT 1",
						args: [addTradeKey],
					})
				).rows[0];
				if (existingAddTrade) {
					await tx.execute({
						sql: `UPDATE tokenized_stock_contract_trades
						      SET quantity=?, price=?, margin_usdt=?, notional_usdt=?, metadata_json=?
						      WHERE idempotency_key=?`,
						args: [filledSize, fillPrice, marginUsdt, notionalUsdt, encodeJson(positionMeta), addTradeKey],
					});
				} else {
					await insertTokenizedTrade(tx, {
						positionId: effectivePosId,
						timestamp: nowIso,
						symbol: order.symbol,
						contract: order.contract,
						side: order.side,
						type: "open",
						quantity: filledSize,
						price: fillPrice,
						marginUsdt,
						notionalUsdt,
						leverage: order.leverage,
						source: "dashboard_manual_limit_add",
						orderId,
						idempotencyKey: addTradeKey,
						metadata: positionMeta,
					});
				}
			} else {
				settledPosition = existingPos;
			}
		} else if (existingPos) {
			settledPosition = {
				...existingPos,
				quantity: filledSize,
				entryPrice: fillPrice,
				markPrice: fillPrice,
				marginUsdt,
				notionalUsdt,
				riskUsd,
				updatedAt: nowIso,
				metadata: { ...(existingPos.metadata || {}), ...positionMeta },
			};
			await tx.execute({
				sql: `UPDATE tokenized_stock_contract_positions
				      SET quantity=?, entry_price=?, mark_price=?, margin_usdt=?, notional_usdt=?, risk_usd=?, updated_at=?, metadata_json=?
				      WHERE position_id=?`,
				args: [
					filledSize,
					fillPrice,
					fillPrice,
					marginUsdt,
					notionalUsdt,
					riskUsd,
					nowIso,
					encodeJson(settledPosition.metadata),
					positionId,
				],
			});
			await tx.execute({
				sql: `UPDATE tokenized_stock_contract_trades
				      SET quantity=?, price=?, margin_usdt=?, notional_usdt=?, metadata_json=?
				      WHERE position_id=? AND type='open'`,
				args: [filledSize, fillPrice, marginUsdt, notionalUsdt, encodeJson(positionMeta), positionId],
			});
		} else {
			settledPosition = {
				positionId,
				assetClass: "tokenized_equity_derivative",
				symbol: order.symbol,
				contract: order.contract,
				side: order.side,
				status: "OPEN",
				leverage: order.leverage,
				quantity: filledSize,
				entryPrice: fillPrice,
				markPrice: fillPrice,
				marginUsdt,
				notionalUsdt,
				unrealizedPnl: 0,
				stopLoss: order.stopLoss,
				takeProfit: order.takeProfit ?? null,
				nativeStopOrderId: null,
				riskUsd,
				maxHoldingHours: order.maxHoldingHours ?? null,
				openedAt: nowIso,
				updatedAt: nowIso,
				source: order.source || "us_equity_resting_gtx",
				llmDecisionId: order.llmDecisionId,
				idempotencyKey: `resting-fill-${order.id}`,
				metadata: positionMeta,
			};
			await insertTokenizedPosition(tx, settledPosition);
			await insertTokenizedTrade(tx, {
				positionId,
				timestamp: nowIso,
				symbol: order.symbol,
				contract: order.contract,
				side: order.side,
				type: "open",
				quantity: filledSize,
				price: fillPrice,
				marginUsdt,
				notionalUsdt,
				leverage: order.leverage,
				source: order.source || "us_equity_resting_gtx",
				orderId,
				idempotencyKey: `resting-fill-trade-${order.id}`,
				metadata: positionMeta,
			});
		}
		await tx.execute({
			sql: `UPDATE tokenized_stock_resting_orders
			      SET status=?, filled_quantity=?, avg_fill_price=?, position_id=?, updated_at=?
			      WHERE id=?`,
			args: [finalStatus, filledSize, fillPrice, effectivePosId, nowIso, order.id],
		});
		await tx.commit();
	} catch (error) {
		await tx.rollback();
		throw error;
	} finally {
		tx.close();
	}

	// Real mode: immediately attach & verify Binance native STOP_MARKET protective stop
	if (isReal && settledPosition && settledPosition.stopLoss && typeof client.placeProtectiveStop === "function") {
		const committedAt = Date.now();
		let stopAt: number | null = null, takeProfitAt: number | null = null;
		// Never flatten a pre-existing position merged with an add, or
		// reduce while the exchange may still fill the remainder.
		const ownTerminalFill = terminal && settledPosition.positionId === positionId &&
			settledPosition.contract === order.contract && settledPosition.side === order.side &&
			settledPosition.quantity === filledSize && settledPosition.idempotencyKey === `resting-fill-${order.id}`;
		try {
			const { info, nativeStopId } = await protectRestingFill(client, settledPosition, ownTerminalFill);
			if (nativeStopId && client.getProtectiveStop) stopAt = Date.now();
			if (settledPosition.takeProfit && settledPosition.takeProfit > 0) {
				const tpSync = await syncNativeTakeProfitForContract(dbClient, client as any, {
					contract: settledPosition.contract,
					side: settledPosition.side,
					takeProfitPrice: settledPosition.takeProfit,
					contractInfo: info,
					persistToSystemConfig: false,
				}).catch(() => null);
				if (tpSync?.synced && tpSync.orderId) {
					takeProfitAt = Date.now();
					settledPosition.metadata = {
						...(settledPosition.metadata || {}),
						nativeTpOrderId: tpSync.orderId,
						exchangeTpPrice: tpSync.triggerPrice,
					};
					await dbClient.execute({
						sql: "UPDATE tokenized_stock_contract_positions SET metadata_json=?, updated_at=? WHERE position_id=?",
						args: [encodeJson(settledPosition.metadata), new Date().toISOString(), settledPosition.positionId],
					}).catch(() => {});
				}
			}
		} finally {
			const times = fills.map(f => f.timestamp).filter(t => Number.isSafeInteger(t) && t > 0);
			equityRestingTimings.record(order.id, {
				environment: order.environment, source: options.source ?? "poll",
				takeProfitRequested: (settledPosition.takeProfit ?? 0) > 0,
				firstFillAt: times.length ? times.reduce((a, b) => Math.min(a, b)) : null,
				lastFillAt: times.length ? times.reduce((a, b) => Math.max(a, b)) : null,
				lookupAt: options.lookupAt ?? receiptAt, receiptAt, writeAt, committedAt, stopAt, takeProfitAt,
			});
		}
	}

	return settledPosition;
}

async function cancelAndFinalizeTokenizedRestingOrder(
	client: ExecutionClient,
	order: TokenizedStockRestingOrder,
	reason: string,
	nowMs = Date.now(),
): Promise<{ status: TokenizedStockRestingOrderStatus; settled: boolean }> {
	const isReal = order.executionMode !== "dry_run";
	if (isReal) {
		if (!order.orderId || !client.cancelOrder || !client.getOrder) throw new Error("resting_cancel_unconfirmed");
		try {
			await client.cancelOrder(order.orderId, order.contract);
		} catch (err) {
			if (!isBenignRestingCancelError(err)) throw err;
		}
		const { parsed, lookupAt } = await readVerifiedRestingReceipt(client, order);
		if (!parsed.isTerminal || parsed.filledSize < order.filledQuantity) {
			throw new Error("美股限价挂单撤单终态尚未确认");
		}
		if (parsed.filledSize > 0) {
			await settleTokenizedStockRestingFill(client, order, parsed.filledSize, parsed.fillPrice, {
				terminal: true,
				nowMs, lookupAt, source: "cancel",
			});
			return {
				status: parsed.filledSize >= order.quantity - 1e-8 ? "filled" : "partially_filled",
				settled: true,
			};
		}
	}
	const finalStatus: TokenizedStockRestingOrderStatus = reason === "ttl_expired" ? "expired" : "cancelled";
	await dbClient.execute({
		sql: "UPDATE tokenized_stock_resting_orders SET status=?, cancel_reason=?, updated_at=? WHERE id=?",
		args: [finalStatus, reason, new Date(nowMs).toISOString(), order.id],
	});
	return { status: finalStatus, settled: false };
}

// Match priceXsec's decimal precision. Equal tick distances such as
// 99.96 - 90.95 and 99.95 - 90.94 must give the same retry risk per unit.
function xsecRetryDistance(price: number, stop: number) {
	return Number(Math.abs(price - stop).toPrecision(14));
}

// Called within the existing final dispatch transaction on every beforeSend,
// including the adapter callback after any rate-limit wait.
async function assertXsecRetryAuthorized(reader: Parameters<LocalCheck>[0], retry: XsecRetry) {
	try {
		const { loadPolicy } = await import("../system/instrumentPolicy");
		const policy = await loadPolicy(reader, "tokenized_equity_derivative", retry.executionMode);
		await assertRuntimeConfigSnapshot(retry.runtimeDigest, reader);
		if (policy.scope === retry.scope && policy.revision === retry.revision &&
			(policy.equityDiscoveryMode ?? "off") === retry.mode) return;
	} catch {
		// No verified policy means no second submission.
	}
	throw new OrderNotSubmittedError("equity_policy_changed");
}

export async function placeTokenizedStockRestingOrder(
	input: TokenizedStockRestingOrderInput,
	options: { client?: ExecutionClient; nowMs?: number; entryWindow?: EquityEntryWindow; peerMarginUsdt?: number; xsecRetry?: XsecRetry } = {},
): Promise<TokenizedStockRestingOrderResult> {
	await ensureStorage();
	const nowMs = options.nowMs ?? Date.now();
	const settings = await getTokenizedStockContractSettings();
	if (options.xsecRetry && (settings.executionMode !== options.xsecRetry.executionMode ||
		settings.executionMode === "dry_run" || !settings.enabled || !settings.enabledStrategies.includes("xsec_momentum")))
		return { success: false, reasonCode: "equity_policy_changed", message: "决策条件已变化" };
	if (!settings.restingLimitEnabled && !input.bypassRestingEnabledGate) {
		return {
			success: false,
			reasonCode: "resting_limit_disabled",
			message: "美股永续被动限价挂单 (GTX) 功能当前未启用。",
		};
	}

	const normalized = normalizeTokenizedStockContract(input.symbol);
	if (!normalized.contract) {
		return { success: false, reasonCode: "invalid_symbol", message: `美股合约代码无效: ${input.symbol}` };
	}
	const side: TokenizedStockContractSide = input.side === "short" ? "short" : "long";
	const limitPriceRaw = safeNumber(input.limitPrice, 0);
	const stopLossRaw = safeNumber(input.stopLoss, 0);
	const takeProfitRaw = toOptionalPositive(input.takeProfit);
	const leverage = Math.max(1, Math.floor(safeNumber(input.leverage, settings.maxLeverage)));
	const marginUsdt = safeNumber(input.marginUsdt, 0);

	if (!(limitPriceRaw > 0) || !(stopLossRaw > 0)) {
		return { success: false, reasonCode: "invalid_price", message: "挂单价与止损价必须为正数。" };
	}
	if (side === "long" && stopLossRaw >= limitPriceRaw) {
		return { success: false, reasonCode: "invalid_stop_loss", message: "做多挂单止损价必须严格低于挂单价。" };
	}
	if (side === "short" && stopLossRaw <= limitPriceRaw) {
		return { success: false, reasonCode: "invalid_stop_loss", message: "做空挂单止损价必须严格高于挂单价。" };
	}
	if (
		takeProfitRaw !== null &&
		((side === "long" && takeProfitRaw <= limitPriceRaw) ||
			(side === "short" && takeProfitRaw >= limitPriceRaw))
	) {
		return { success: false, reasonCode: "invalid_take_profit", message: "止盈价方向与挂单方向冲突。" };
	}

	const release = tryAcquireTradeExecution(normalized.baseSymbol, true);
	if (!release) {
		return { success: false, reasonCode: "symbol_busy", message: `${normalized.symbol} 正在执行其他交易操作，请稍后再试。` };
	}

	let admission: Awaited<ReturnType<typeof acquireAdmission>> | undefined;
	try {
		const execMode = settings.executionMode;
		const isDryRun = execMode === "dry_run";
		if (!isDryRun) {
			admission = await acquireAdmission(dbClient, "equity_perp_resting");
		}
		const client =
			options.client ||
			(execMode === "dry_run"
				? (createExchangeClient() as ExecutionClient)
				: (createExchangeClientForExecutionMode(execMode) as ExecutionClient));

		const [activeOrders, openPositions, contractInfo] = await Promise.all([
			getActiveRestingOrdersInternal(),
			getOpenPositions(),
			client.getContractInfo ? client.getContractInfo(normalized.contract).catch(() => undefined) : Promise.resolve(undefined),
		]);

		if (!input.allowExistingPositionAdd && openPositions.some((p) => p.contract === normalized.contract)) {
			return {
				success: false,
				reasonCode: "position_already_open",
				message: `${normalized.symbol} 当前已有活动持仓，不再重复挂开仓单。`,
			};
		}
		if (activeOrders.some((o) => o.contract === normalized.contract)) {
			return {
				success: false,
				reasonCode: "duplicate_symbol_resting_order",
				message: `${normalized.symbol} 已有活动美股限价挂单，请先观察或撤单后再挂新单。`,
			};
		}
		if (activeOrders.length >= settings.restingMaxConcurrent) {
			return {
				success: false,
				reasonCode: "max_concurrent_resting_orders",
				message: `当前美股活动挂单已达上限 (${activeOrders.length}/${settings.restingMaxConcurrent})。`,
			};
		}

		const rules = readContractQuantityRules(contractInfo, "limit");
		const fallbackTick = options.xsecRetry ? 0 : 0.01;
		const tick = safeNumber(contractInfo?.priceTick ?? contractInfo?.tickSize ?? contractInfo?.price_tick ?? fallbackTick, fallbackTick);
		const minNotional = contractNumber(contractInfo?.minNotional ?? 5);

		const quoteStartedAt = Date.now();
		const market =
			isDryRun && input.market && input.market.price > 0 && input.market.bid && input.market.ask
				? input.market
				: await resolveTrustedExecutionMarket(client, normalized.contract, rules.multiplier);

		const checkWindow = () => {
			if (Date.now() >= deadline) throw new OrderNotSubmittedError("当前时段不允许新开仓");
			if (!options.entryWindow) return;
			const reason = checkEquityEntry(options.entryWindow, isDryRun, quoteStartedAt, market.exchangeTimestamp);
			if (reason) throw new OrderNotSubmittedError(reason);
		};
		const denied = options.entryWindow && checkEquityEntry(options.entryWindow, isDryRun, quoteStartedAt, market.exchangeTimestamp);
		if (denied) return { success: false, reasonCode: denied, message: denied };
		const bid = safeNumber(market.bid, 0);
		const ask = safeNumber(market.ask, 0);
		if (!(bid > 0) || !(ask > 0) || ask < bid) {
			return { success: false, reasonCode: "invalid_orderbook", message: `无法获取 ${normalized.symbol} 有效买卖盘口。` };
		}

		// Refresh the same daily setup against the execution quote, including secondary legs.
		const bounds = input.strategy === "xsec_momentum" ? input.xsecBounds : undefined;
		const retry = options.xsecRetry;
		const target = bounds && { ...bounds, side, price: bounds.signalRefPrice };
		const quote = {bid, ask, price: market.price};
		const fresh = target && (retry
			? repriceXsecPassiveRetry(target, quote, tick, settings.restingMaxDistancePct)
			: priceXsec(target, quote, tick, settings.restingMaxDistancePct, true));
		const invalidationRaw = toOptionalPositive(input.invalidationPrice);
		// The retry must still be inside the decision and the rejected order's boundaries.
		const retryStop = retry && (side === "long" ? Math.max : Math.min)(
			stopLossRaw, invalidationRaw ?? stopLossRaw, retry.stopLoss);
		const retryTake = retry && (side === "long" ? Math.min : Math.max)(takeProfitRaw ?? 0, retry.takeProfit);
		if ((bounds && (!fresh || !insideXsecProtection(side, quote, stopLossRaw, takeProfitRaw ?? 0))) ||
			(retry && (!fresh || !retryStop || !retryTake ||
				!insideXsecProtection(side, quote, retryStop, retryTake) ||
				!insideXsecProtection(side, {...quote, price: fresh.price}, retryStop, retryTake)))) {
			return { success: false, reasonCode: "equity_price_changed", message: "横截面挂单已越过保护价或盘口无效" };
		}
		const alignedLimit = fresh ? fresh.price : tick > 0 ? alignOrderPrice(limitPriceRaw, tick, side === "long" ? "down" : "up") : limitPriceRaw;
		const alignedStop = fresh ? fresh.stopLoss : tick > 0 ? alignOrderPrice(stopLossRaw, tick, side === "long" ? "up" : "down") : stopLossRaw;
		const alignedTp = fresh ? fresh.takeProfit :
			takeProfitRaw !== null && tick > 0
				? alignOrderPrice(takeProfitRaw, tick, side === "long" ? "down" : "up")
				: takeProfitRaw;

		// Strict passive check so GTX rests cleanly without crossing the spread
		if (side === "long" && alignedLimit >= ask) {
			return {
				success: false,
				reasonCode: "limit_not_passive",
				message: `做多被动挂单价 ${alignedLimit} 必须低于卖一价 ${ask}（建议 ≤ 买一价 ${bid}）。`,
			};
		}
		if (side === "short" && alignedLimit <= bid) {
			return {
				success: false,
				reasonCode: "limit_not_passive",
				message: `做空被动挂单价 ${alignedLimit} 必须高于买一价 ${bid}（建议 ≥ 卖一价 ${ask}）。`,
			};
		}

		const isMidTerm4h = input.strategy === "midterm_4h_trend";
		const maxDistancePct = isMidTerm4h ? Math.max(settings.restingMaxDistancePct, 4.5) : settings.restingMaxDistancePct;
		const distancePct =
			side === "long" ? ((bid - alignedLimit) / bid) * 100 : ((alignedLimit - ask) / ask) * 100;
		if (distancePct > maxDistancePct) {
			return {
				success: false,
				reasonCode: "limit_too_far",
				message: `挂单价 ${alignedLimit} 距当前盘口偏离 ${distancePct.toFixed(2)}% 超过上限 ${maxDistancePct}%。`,
			};
		}

		const risk = await evaluateTokenizedStockContractRisk({
			symbol: normalized.symbol,
			side,
			leverage,
			marginUsdt,
			confidence: input.confidence,
			market,
			session: input.session,
			strategy: input.strategy,
			source: input.source,
		});
		if (!risk.allowed) {
			return {
				success: false,
				reasonCode: risk.reasons[0]?.reasonCode || "risk_rejected",
				message: risk.reasons.map((r) => r.message).join("；") || "美股限价挂单未通过风控检查",
			};
		}
		if (!isDryRun) {
			assertQuantLeverage(leverage);
			if (typeof client.getFuturesAccount === "function") {
				await assertAccountRiskIncreaseAllowed(dbClient, () => client.getFuturesAccount!());
			}
			const environment = assertQuantEnvironment(execMode);
			const managed = await readManagedRestingOrders(environment.id, normalized.contract);
			await assertPendingOrdersReduceOnly(client, managed);
			try {
				await verifyTokenizedExchangePosition(client, normalized.contract, environment, leverage, true);
			} catch (error) {
				return { success: false, state: "rejected", reasonCode: "equity_position_recheck", message: message(error) };
			}
			await assertConditionalRiskClear(dbClient, client);
		}

		// Repricing must not increase the planned risk or margin.
		const plannedDistance = retry ? xsecRetryDistance(limitPriceRaw, stopLossRaw) : Math.abs(limitPriceRaw - stopLossRaw);
		const stopDistance = retry ? xsecRetryDistance(alignedLimit, alignedStop) : Math.abs(alignedLimit - alignedStop);
		const plannedRisk = marginUsdt * leverage * plannedDistance / limitPriceRaw;
		const marginLimit = retry ? Math.min(marginUsdt, retry.marginUsdt) : marginUsdt;
		const riskLimit = retry ? Math.min(plannedRisk, retry.riskUsd) : plannedRisk;
		const quantity = floorOrderQuantity(
			Math.min((marginLimit * leverage) / (rules.multiplier * alignedLimit),
				fresh ? riskLimit / (rules.multiplier * stopDistance) : Infinity,
				retry?.quantity ?? Infinity),
			rules.step,
			rules.max,
		);
		if (!Number.isFinite(quantity) || quantity < rules.min) {
			return {
				success: false,
				reasonCode: "below_min_quantity",
				message: `挂单数量 ${quantity} 低于交易所最小下单量 ${rules.min}。`,
			};
		}
		const notionalUsdt = quantity * rules.multiplier * alignedLimit;
		if (!meetsMinimumNotional(quantity * rules.multiplier, alignedLimit, minNotional)) {
			return {
				success: false,
				reasonCode: "below_min_notional",
				message: `挂单名义金额 ${notionalUsdt.toFixed(2)} USDT 低于最低名义金额 ${minNotional} USDT。`,
			};
		}
		const actualMarginUsdt = Number((notionalUsdt / leverage).toFixed(4));

		const maxTtl = isMidTerm4h ? Math.max(settings.restingMaxTtlMinutes, 720) : settings.restingMaxTtlMinutes;
		const requestedMinutes = Math.max(10, Math.min(maxTtl, Math.round(safeNumber(input.ttlMinutes, settings.restingMaxTtlMinutes))));
		const nowIso = new Date(nowMs).toISOString();
		const deadline = closingOrderDeadline(input.strategy, nowMs);
		if (deadline <= nowMs) return { success: false, reasonCode: "session_closed", message: "当前时段不允许新开仓" };
		const expiresMs = Math.min(deadline, nowMs + requestedMinutes * 60_000);
		const expiresAt = new Date(expiresMs).toISOString();
		const ttlMinutes = Math.ceil((expiresMs - nowMs) / 60_000);
		const stopDistanceRatio = Math.abs(alignedLimit - alignedStop) / alignedLimit;
		const invalidationPrice = retryStop
			? (side === "long" ? Math.max : Math.min)(retryStop, alignedStop)
			: fresh ? alignedStop : invalidationRaw ?? alignedStop;
		const runawayPct = Math.max(0.025, Math.min(0.06, stopDistanceRatio * 1.5));
		const runawayBase =
			side === "long" ? Math.max(ask, alignedLimit) : Math.min(bid, alignedLimit);
		const runawayPrice =
			side === "long"
				? Number((runawayBase * (1 + runawayPct)).toFixed(4))
				: Number((runawayBase * (1 - runawayPct)).toFixed(4));

		const envObj = execMode === "dry_run" ? quantEnvironment() : assertQuantEnvironment(execMode);
		const environment = envObj.id;
		const clientOrderId = `eqr${randomBytes(10).toString("hex")}`;
		const meta: Record<string, unknown> = {
			quantoMultiplier: rules.multiplier,
			...(bounds ? {
				signalRefPrice: bounds.signalRefPrice,
				deviationBps: ((side === "long" ? bid : ask) / bounds.signalRefPrice - 1) * 10000,
			} : {}),
			bidAtPlace: bid,
			askAtPlace: ask,
			distancePct: Number(distancePct.toFixed(3)),
			confidence: input.confidence,
			...(input.pauseAutoManage === true
				? {
						autoManagePaused: true,
						manualProtection: {
							stopLoss: alignedStop,
							takeProfit: alignedTp ?? null,
							pauseAutoManage: true,
							source: input.source || "dashboard_manual_gtx",
							updatedAt: nowIso,
						},
					}
				: {}),
		};

		const baseRecord: TokenizedStockRestingOrder = {
			id: clientOrderId,
			environment,
			executionMode: settings.executionMode,
			symbol: normalized.symbol,
			contract: normalized.contract,
			side,
			orderId: isDryRun ? `dry-${clientOrderId}` : null,
			limitPrice: alignedLimit,
			quantity,
			leverage,
			marginUsdt: actualMarginUsdt,
			notionalUsdt: Number(notionalUsdt.toFixed(4)),
			stopLoss: alignedStop,
			takeProfit: alignedTp ?? null,
			invalidationPrice,
			runawayPrice,
			ttlMinutes,
			expiresAt,
			maxHoldingHours: input.maxHoldingHours ?? settings.maxHoldingHours,
			strategy: input.strategy || null,
			source: input.source || "us_equity_resting_gtx",
			llmDecisionId: input.llmDecisionId,
			intentNote: input.intentNote || null,
			status: isDryRun ? "open" : "preparing",
			filledQuantity: 0,
			avgFillPrice: null,
			cancelReason: null,
			positionId: null,
			createdAt: nowIso,
			updatedAt: nowIso,
			metadata: meta,
		};

		await assertEntryAuthorized(normalized.symbol, execMode);
		await dbClient.execute({
			sql: `INSERT INTO tokenized_stock_resting_orders (
				id, environment, execution_mode, symbol, contract, side, order_id, limit_price, quantity, leverage,
				margin_usdt, notional_usdt, stop_loss, take_profit, invalidation_price, runaway_price, ttl_minutes,
				expires_at, max_holding_hours, strategy, source, llm_decision_id, intent_note, status, filled_quantity,
				avg_fill_price, cancel_reason, position_id, created_at, updated_at, metadata_json
			) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,NULL,NULL,NULL,?,?,?)`,
			args: [
				baseRecord.id,
				baseRecord.environment,
				baseRecord.executionMode,
				baseRecord.symbol,
				baseRecord.contract,
				baseRecord.side,
				baseRecord.orderId,
				baseRecord.limitPrice,
				baseRecord.quantity,
				baseRecord.leverage,
				baseRecord.marginUsdt,
				baseRecord.notionalUsdt,
				baseRecord.stopLoss,
				baseRecord.takeProfit,
				baseRecord.invalidationPrice,
				baseRecord.runawayPrice,
				baseRecord.ttlMinutes,
				baseRecord.expiresAt,
				baseRecord.maxHoldingHours,
				baseRecord.strategy,
				baseRecord.source,
				baseRecord.llmDecisionId ?? null,
				baseRecord.intentNote,
				baseRecord.status,
				baseRecord.createdAt,
				baseRecord.updatedAt,
				encodeJson(meta),
			],
		});

		if (isDryRun) {
			return {
				success: true,
				dryRun: true,
				order: baseRecord,
				message: `已模拟挂出 ${normalized.symbol} ${side === "long" ? "做多" : "做空"} Post-Only(GTX) 限价单 @ ${alignedLimit}（止损 ${alignedStop}，有效 ${ttlMinutes} 分钟）。`,
			};
		}

		// Real mode (testnet / live): verify account safety, admission, runtime snapshot, leverage, then place GTX order
		let attempted = false;
		const beforeSend = async () => {
			await admission?.check();
			const { digest } = await withRuntimeConfigSnapshot(async () => {
				await assertTokenizedExecutionMode(envObj);
			}, dbClient);
			const verifyTerminals = await assertConditionalRiskClear(dbClient, client);
			await assertDispatchOpen(dbClient, envObj.id, admission!);
			await assertTokenizedAccountSafety(client, notionalUsdt / leverage, options.peerMarginUsdt);
			await assertRuntimeConfigSnapshot(digest, dbClient);
			await assertEntryAuthorized(normalized.symbol, execMode, dbClient);
			// A different order may have stopped out since the candidate snapshot.
			if (isProxyEntry(input.strategy || input.source)) {
				const stops = await readProxyStops(dbClient, execMode, envObj.id, Date.now());
				const block = proxyStopBlock(stops, normalized.symbol, side);
				if (block) throw new OrderNotSubmittedError(block);
			}
			await finalAuthorization(dbClient, envObj.id, normalized.symbol, verifyTerminals, admission!, {
				stockMode: execMode,
				stockCapacity: async reader => {
					await checkEquityCapacity(normalized.contract, clientOrderId, options.peerMarginUsdt)(reader);
					if (retry) await assertXsecRetryAuthorized(reader, retry);
				},
			})();
			// Local overrides can change without touching the database digest.
			if (retry && riskConfigRevision() !== retry.runtimeRevision)
				throw new OrderNotSubmittedError("equity_policy_changed");
			checkWindow();
		};
		try {
			await beforeSend();
			if (typeof client.setLeverage === "function") {
				await client.setLeverage(normalized.contract, leverage);
			}
			await beforeSend();
			if (typeof client.placeOrder !== "function") {
				throw new OrderNotSubmittedError("交易所客户端缺少 placeOrder 接口");
			}
			const signedSize = side === "long" ? quantity : -quantity;
            await linkManualReceipt(clientOrderId);
            attempted = true;
			const placed = await client.placeOrder({
				contract: normalized.contract,
				size: signedSize,
				price: alignedLimit,
				tif: "gtx",
				clientOrderId,
				expectedLeverage: leverage,
				beforeSend,
			});
			const orderId = String(placed?.id || "").trim();
			const placedStatus = String(placed?.status || "").toLowerCase();
			if (!orderId) {
				throw new Error("resting_missing_receipt");
			}
			if (
				["expired", "cancelled", "canceled", "rejected"].includes(placedStatus) &&
				placed?.submissionReceipt?.filled != null && Number(placed.submissionReceipt.filled) === 0
			) {
				await dbClient.execute({
					sql: "UPDATE tokenized_stock_resting_orders SET order_id=?, status='cancelled', cancel_reason=?, updated_at=? WHERE id=?",
					args: [orderId, `immediate_${placedStatus || "rejected"}`, new Date().toISOString(), clientOrderId],
				});
				return {
					success: false,
					state: placedStatus==="rejected"?"rejected":placedStatus==="expired"?"expired":"cancelled", intentId:clientOrderId,
					reasonCode: "post_only_rejected",
					message: `美股被动限价单 ${normalized.symbol} @ ${alignedLimit} 未能挂上盘口 (${placedStatus})，未成交。`,
				};
			}
			const updatedIso = new Date().toISOString();
            const needsCheck=!["new","open","live"].includes(placedStatus) || Number(placed?.submissionReceipt?.filled)>0;
            await dbClient.execute({
                sql: "UPDATE tokenized_stock_resting_orders SET order_id=?, status=?, updated_at=? WHERE id=?",
                args: [orderId, needsCheck?"uncertain":"open",updatedIso, clientOrderId],
            });
            if(needsCheck)return {success:false,state:"reconciling",intentId:clientOrderId,reasonCode:"receipt_pending",message:"挂单状态待核验，请勿重复提交"};
			const liveOrder: TokenizedStockRestingOrder = {
				...baseRecord,
				orderId,
				status: "open",
				updatedAt: updatedIso,
			};
			return {
				success: true,
				dryRun: false,
				order: liveOrder,
				message: `已在币安挂出 ${normalized.symbol} ${side === "long" ? "做多" : "做空"} Post-Only(GTX) 限价单 @ ${alignedLimit}（orderId=${orderId}，止损 ${alignedStop}，有效 ${ttlMinutes} 分钟）。`,
			};
		} catch (error) {
			const rawMsg = message(error);
			const isPostOnlyCross = attempted &&
				(error instanceof OrderNotSubmittedError || /failed:\s*400\b/.test(rawMsg)) &&
				/\(code -5022\)/.test(rawMsg);
			const isDefiniteExchangeReject =
				error instanceof OrderNotSubmittedError ||

				/\(code -4411\)|\(code -2019\)|\(code -4003\)|\(code -4164\)|\(code -1111\)|TradFi-Perps agreement/i.test(rawMsg);
			const nextStatus: TokenizedStockRestingOrderStatus = isPostOnlyCross
				? "cancelled"
				: attempted && !isDefiniteExchangeReject
					? "uncertain"
					: "failed";
			await dbClient.execute({
				sql: "UPDATE tokenized_stock_resting_orders SET status=?, cancel_reason=?, updated_at=? WHERE id=?",
				args: [nextStatus, rawMsg.slice(0, 300), new Date().toISOString(), clientOrderId],
			});
			if(nextStatus==="uncertain") return {success:false,state:"reconciling",intentId:clientOrderId,reasonCode:"receipt_pending",message:"挂单状态待核验，请勿重复提交"};
            if (isPostOnlyCross) {
                return {
					success: false,
					reasonCode: "post_only_would_cross",
					...(bounds && !retry && alignedTp ? {rejectedXsec: {
						quantity, marginUsdt: notionalUsdt / leverage,
						riskUsd: quantity * rules.multiplier * xsecRetryDistance(alignedLimit, alignedStop),
						stopLoss: alignedStop, takeProfit: alignedTp,
					}} : {}),
					message: `挂单价 ${alignedLimit} 将立即吃单被币安 Post-Only(-5022) 拒绝，未成交；保持观望不追单。`,
				};
			}
			if (error instanceof OrderNotSubmittedError && rawMsg === "equity_policy_changed")
				return { success: false, state: "rejected", reasonCode: rawMsg, message: "决策条件已变化" };
			if (error instanceof OrderNotSubmittedError && rawMsg === "max_concurrent_resting_orders")
				return { success: false, state: "rejected", reasonCode: rawMsg, message: "美股永续活动开仓挂单已达挂单上限" };
			if (error instanceof OrderNotSubmittedError && rawMsg === "duplicate_symbol_resting_order")
				return { success: false, state: "rejected", reasonCode: rawMsg, message: "同一美股合约已有活动开仓挂单，须先确认撤单或成交" };
			if (error instanceof OrderNotSubmittedError && rawMsg === "max_concurrent_positions")
				return { success: false, state: "rejected", reasonCode: rawMsg, message: "美股永续持仓与活动开仓挂单已达合约数上限" };
			if (error instanceof OrderNotSubmittedError && /^(equity|conditional)_[a-z_]+$/.test(rawMsg))
				return { success: false, reasonCode: rawMsg, message: rawMsg };
			if (/code -4411|TradFi-Perps agreement/i.test(rawMsg)) {
				return {
					success: false,
					reasonCode: "tradfi_agreement_required",
					message: "币安账户尚未签署 TradFi-Perps（美股永续）合约协议（-4411），请先在币安网页端/App 打开任意美股永续合约完成协议签署。",
				};
			}
			return {
				success: false,
				state: isDefiniteExchangeReject?"rejected":"failed",
				reasonCode: "resting_submit_failed",
				message: `美股限价挂单提交失败: ${rawMsg}`,
			};
		}
	} finally {
		await admission?.release().catch(() => {});
		release();
	}
}

export async function cancelTokenizedStockRestingOrder(
	params: { id?: string; orderId?: string; symbol?: string; reason?: string },
	options: { client?: ExecutionClient; nowMs?: number; plannerReview?: { contract: string; orderId: string; executionMode: string } } = {},
): Promise<{ success: boolean; state?:string; cancelledCount: number; settledCount: number; message: string }> {
	await ensureStorage();
	const nowMs = options.nowMs ?? Date.now();
	const key = String(params.id || params.orderId || "").trim();
	const rows = key
		? (
				await dbClient.execute({
					sql: "SELECT * FROM tokenized_stock_resting_orders WHERE status IN ('preparing','uncertain','open') AND (id=? OR order_id=?)",
					args: [key, key],
				})
			).rows
		: params.symbol
			? (
					await dbClient.execute({
						sql: "SELECT * FROM tokenized_stock_resting_orders WHERE status IN ('preparing','uncertain','open') AND contract=?",
						args: [normalizeTokenizedStockContract(params.symbol).contract],
					})
				).rows
			: [];
	const targets = (rows as unknown as Record<string, unknown>[]).map(toRestingOrder);
	const review = options.plannerReview;
	if (!targets.length || (key && targets.length !== 1)) {
        return { success:false,state:"reconciling",cancelledCount:0,settledCount:0,message:"未找到活动委托，请核对成交记录" };
	}

	let cancelledCount = 0;
	let settledCount = 0, pending=0, partial=0;
	for (const target of targets) {
		if (target.status !== "open") { pending++; continue; }
		const release = tryAcquireTradeExecution(normalizeTokenizedStockContract(target.symbol).baseSymbol, false);
		if (!release) {pending++;continue;}
		try {
			const order = await readActiveRestingOrder(target.id);
			if (!order || order.status !== "open" || order.contract !== target.contract ||
				(review && (order.id !== params.id || order.orderId !== review.orderId || order.contract !== review.contract ||
					order.executionMode !== review.executionMode || !canPlannerCancelRestingOrder(order))) ||
				(order.executionMode !== "dry_run" && order.environment !== quantEnvironment().id)) {
				pending++;
				continue;
			}
			const client =
				options.client ||
				(order.executionMode === "dry_run"
					? (createExchangeClient() as ExecutionClient)
					: (createExchangeClientForExecutionMode(order.executionMode) as ExecutionClient));
			const res = await cancelAndFinalizeTokenizedRestingOrder(
				client,
				order,
				params.reason || "manual_cancel",
				nowMs,
			);
			if (res.settled) {settledCount++;if(res.status==="partially_filled")partial++;}
            else cancelledCount++;
		} catch {pending++;} finally {
			release();
		}
	}
	if(pending) return {success:false,state:"reconciling",cancelledCount,settledCount,message:`撤单待核验 ${pending} · 已撤单 ${cancelledCount} · 已成交 ${settledCount}`};
 return {
        state:partial?"partially_filled":settledCount?"filled":"cancelled",
		success: true,
		cancelledCount,
		settledCount,
		message: settledCount > 0
			? `撤单前已确认 ${settledCount} 笔成交入账并安装保护，另撤销 ${cancelledCount} 笔挂单。`
			: `已撤销 ${cancelledCount} 笔美股限价挂单。`,
	};
}

async function readVerifiedRestingReceipt(
	client: ExecutionClient,
	order: TokenizedStockRestingOrder,
	source: "stream" | "poll" = "poll",
) {
	const lookupAt = Date.now();
	const raw = order.orderId
		? await client.getOrder?.(order.orderId, order.contract)
		: await client.getOrderByClientId?.(order.id, order.contract);
	if (!raw) throw new Error("resting_receipt_missing");
	const receipt = raw as { id?: string; orderId?: string; size?: string; orderType?: string; positionSide?: string; closePosition?: boolean };
	const receiptId = String(receipt.id ?? receipt.orderId ?? "").trim();
	verifyEntryReceipt(raw, order.orderId || receiptId, order.id, order.contract);
	// Historical recovery clients may omit optional attributes, but no path
	// may accept an explicit contradiction. Early settlement requires all of them.
	const strict = source === "stream";
	const parsed = parseFilledOrder(raw, strict ? 0 : order.limitPrice);
	const signedQuantity = order.side === "long" ? order.quantity : -order.quantity;
	if (receipt.closePosition || parsed.filledSize > order.quantity ||
		((strict || receipt.orderType != null) && receipt.orderType !== "limit") ||
		((strict || receipt.positionSide != null) && receipt.positionSide !== order.side) ||
		((strict || receipt.size != null) && Number(receipt.size) !== signedQuantity)) {
		throw new Error("resting_entry_receipt_mismatch");
	}
	return { parsed, receiptId, lookupAt };
}

/** The stream only wakes reconciliation of one known entry. Non-terminal
 * receipts and partial fills keep the existing poll and cancellation policy. */
export async function syncTokenizedStockRestingFill(
	hint: { symbol: string; clientOrderId: string },
	options: { client?: ExecutionClient; nowMs?: number } = {},
): Promise<"settled" | "busy" | "ignored"> {
	const env = quantEnvironment();
	if (!isTokenizedStockModuleEnabled() || !getExchangeCapabilities(env.exchange).supportsTradFiEquityPerp) return "ignored";
	await ensureStorage();
	const snapshot = captureTradeExecutionState();
	const order = await readActiveRestingOrder(hint.clientOrderId);
	if (!order || order.environment !== env.id || order.executionMode !== env.network ||
		order.symbol !== hint.symbol || order.contract !== normalizeTokenizedStockContract(hint.symbol).contract ||
		order.filledQuantity !== 0 || order.positionId || !(order.stopLoss > 0) ||
		order.source === "dashboard_manual_limit_add" || order.intentNote?.includes("addToPositionId")) return "ignored";
	const release = tryAcquirePositionReconciliation(order.contract, snapshot);
	if (!release) return "busy";
	try {
		if (!order.orderId || order.status === "preparing" || !(await checkExecutionOwner(dbClient, env.id))) return "ignored";
		assertQuantEnvironment(order.executionMode, env.id);
		const client = options.client ?? createExchangeClientForExecutionMode(order.executionMode) as ExecutionClient;
		if (!client.placeProtectiveStop || !client.getProtectiveStop || !client.getExecutionFills) return "ignored";
		const { parsed, lookupAt } = await readVerifiedRestingReceipt(client, order, "stream");
		if (!parsed.isTerminal || !parsed.isFilled) return "ignored";
		if (parsed.filledSize !== order.quantity || !(parsed.fillPrice > 0)) throw new Error("resting_entry_receipt_mismatch");
		assertQuantEnvironment(order.executionMode, env.id);
		const position = await settleTokenizedStockRestingFill(client, order, parsed.filledSize, parsed.fillPrice, {
			terminal: true, nowMs: options.nowMs ?? Date.now(), lookupAt, source: "stream",
		});
		return position ? "settled" : "ignored";
	} finally {
		release();
	}
}

/**
 * 后台每 5 秒自动巡检所有活动中的美股永续被动限价挂单 (Post-Only GTX)：
 * - 无活动挂单时立即返回，零网络请求开销；
 * - dry_run：读最新市价，触及挂单价自动模拟成交入账，超时/失效/踏空/周五守卫自动撤单；
 * - testnet/live：查询币安订单终态，成交/部分成交立即原子入账 + 立即安装币安原生 STOP_MARKET 硬止损；
 *   超时 / 账户熔断 / 周五防跳空 / 跌破失效价 / 踏空偏离 -> 自动撤单并核验终态。
 */
export async function syncTokenizedStockRestingOrders(
	options: { client?: ExecutionClient; nowMs?: number; onlyId?: string; liveAccountRisk?: LiveAccountRisk | null } = {},
): Promise<TokenizedStockRestingSyncSummary> {
	await ensureStorage();
	const targets = options.onlyId
		? [await readActiveRestingOrder(options.onlyId)].filter((o): o is TokenizedStockRestingOrder => !!o)
		: await getActiveRestingOrdersInternal();
	if (!targets.length) {
		return { checked: 0, settled: 0, cancelled: 0, actions: [] };
	}

	const nowMs = options.nowMs ?? Date.now();
	const settings = await getTokenizedStockContractSettings();
	const session = classifyTokenizedStockSession(new Date(nowMs));
	let halt = await getAccountHalt(dbClient).catch(() => null);
	const safetyMode = effectiveAccountSafetyMode(
		await getRuntimeString("OPERATION_SAFETY_MODE", process.env.OPERATION_SAFETY_MODE || "normal").catch(() => "normal"),
		halt,
	);
	let safetyBlocked = Boolean(halt) || safetyMode !== "normal";
	let drawdownBlocked = false;
	if (!targets.every((o) => o.executionMode === "dry_run")) {
		if (isFreshVerifiedLiveAccountRisk(options.liveAccountRisk, nowMs)) {
			drawdownBlocked = isVerifiedAccountDrawdownBlocked(options.liveAccountRisk);
		} else {
			try {
				const probeMode = targets.some((o) => o.executionMode === "live") ? "live" : "testnet";
				const probeClient = options.client || (createExchangeClientForExecutionMode(probeMode) as ExecutionClient);
				if (typeof probeClient.getFuturesAccount === "function") {
					const acc = await probeClient.getFuturesAccount();
					const inspected = await inspectAndApplyAccountSafety(dbClient, acc);
					if (inspected?.halt) {
						halt = inspected.halt;
						safetyBlocked = true;
					}
					drawdownBlocked = isVerifiedAccountDrawdownBlocked(inspected?.risk);
				}
			} catch {}
		}
	}
	let macroBlocked = false;
	try {
		const macroEv = await evaluateCurrentEventRisk("open", { client: dbClient });
		macroBlocked = macroEv?.action === "block";
	} catch {}
	const preWeekendCancel =
		settings.weekendGuardMode !== "allow" && isUsEquityPreWeekendWindow(session);

	let settled = 0;
	let cancelled = 0;
	const actions: TokenizedStockRestingSyncSummary["actions"] = [];

	for (const target of targets) {
		const release = tryAcquireTradeExecution(normalizeTokenizedStockContract(target.symbol).baseSymbol, false);
		if (!release) continue;
		let order = target;
		try {
			// Safety and market checks above may have yielded to a fill or cancel.
			// A stale poll must never reopen a terminal order.
			const current = await readActiveRestingOrder(target.id);
			if (!current || current.contract !== target.contract) continue;
			order = current;
			if (order.environment !== quantEnvironment().id) throw new Error("resting_environment_mismatch");
			const orderMode = order.executionMode;
			const expires = Math.min(Date.parse(order.expiresAt), closingOrderDeadline(order.strategy, Date.parse(order.createdAt)));
			const expired = !Number.isFinite(expires) || nowMs >= expires;
			const isDryRun = orderMode === "dry_run";
			const client =
				options.client ||
				(orderMode === "dry_run"
					? (createExchangeClient() as ExecutionClient)
					: (createExchangeClientForExecutionMode(orderMode) as ExecutionClient));

			if (isDryRun) {
				const ticker = await client.getFuturesTicker?.(order.contract).catch(() => null);
				const mark = safeNumber(ticker?.last ?? ticker?.markPrice ?? ticker?.price, 0);
				const restriction = await entryRestriction(order.symbol, orderMode);
				if (
					!expired && !restriction && mark > 0 &&
					((order.side === "long" && mark <= order.limitPrice) ||
						(order.side === "short" && mark >= order.limitPrice))
				) {
					await settleTokenizedStockRestingFill(client, order, order.quantity, order.limitPrice, {
						terminal: true,
						nowMs,
					});
					settled++;
					actions.push({
						id: order.id,
						symbol: order.symbol,
						action: "filled",
						detail: `模拟限价挂单触价成交 @ ${order.limitPrice}`,
					});
					continue;
				}
				let cancelReason: string | null = revocationReason(restriction);
				if (preWeekendCancel) cancelReason = "pre_weekend_guard";
				else if (expired) cancelReason = "ttl_expired";
				else if (mark > 0) {
					if (order.side === "long" && mark <= order.invalidationPrice) cancelReason = "structure_invalidated";
					else if (order.side === "short" && mark >= order.invalidationPrice) cancelReason = "structure_invalidated";
					else if (order.side === "long" && mark >= order.runawayPrice) cancelReason = "price_ran_away";
					else if (order.side === "short" && mark <= order.runawayPrice) cancelReason = "price_ran_away";
				}
				if (cancelReason) {
					const res = await cancelAndFinalizeTokenizedRestingOrder(client, order, cancelReason, nowMs);
					cancelled++;
					actions.push({
						id: order.id,
						symbol: order.symbol,
						action: res.status === "expired" ? "expired" : "cancelled",
						detail: `模拟挂单自动撤销 (${cancelReason})`,
					});
				}
				continue;
			}

			// Real mode (testnet / live)
			// A missing receipt after a timeout is not proof of non-submission.
			// Keep the intent active so the next poll can reconcile the same client ID.
			const { parsed, receiptId, lookupAt } = await readVerifiedRestingReceipt(client, order);
			if (!order.orderId || order.status==="uncertain" || order.status==="preparing") {
				order.orderId = receiptId;
				await dbClient.execute({
					sql: "UPDATE tokenized_stock_resting_orders SET order_id=?, status='open', updated_at=? WHERE id=?",
					args: [receiptId, new Date(nowMs).toISOString(), order.id],
				});
			}

			if (parsed.filledSize < order.filledQuantity) throw new Error("regressing_resting_receipt");
			if (!parsed.isTerminal && parsed.filledSize > 0) {
				try {
					await settleTokenizedStockRestingFill(client, order, parsed.filledSize, parsed.fillPrice, {
						terminal: false,
						nowMs, lookupAt,
					});
				} finally {
					order.filledQuantity = parsed.filledSize;
					await cancelAndFinalizeTokenizedRestingOrder(client, order, "partial_fill", nowMs);
				}
				settled++;
				actions.push({
					id: order.id,
					symbol: order.symbol,
					action: "partially_filled",
					detail: `美股限价挂单部分成交 ${parsed.filledSize} @ ${parsed.fillPrice}，已入账安装原生止损并撤销余单`,
				});
				continue;
			}

			if (parsed.isTerminal) {
				if (parsed.filledSize > 0) {
					await settleTokenizedStockRestingFill(client, order, parsed.filledSize, parsed.fillPrice, {
						terminal: true,
						nowMs, lookupAt,
					});
					settled++;
					actions.push({
						id: order.id,
						symbol: order.symbol,
						action: parsed.filledSize >= order.quantity - 1e-8 ? "filled" : "partially_filled",
						detail: `美股限价挂单已成交 ${parsed.filledSize} @ ${parsed.fillPrice}，已自动建仓并安装原生止损`,
					});
				} else {
					await dbClient.execute({
						sql: "UPDATE tokenized_stock_resting_orders SET status='expired', cancel_reason=?, updated_at=? WHERE id=?",
						args: [`exchange_${String(parsed.status || "terminal").toLowerCase()}`, new Date(nowMs).toISOString(), order.id],
					});
					cancelled++;
					actions.push({
						id: order.id,
						symbol: order.symbol,
						action: parsed.status==="rejected"?"rejected":parsed.status==="expired" || expired?"expired":"cancelled",
						detail: `交易所挂单终态关闭 (${parsed.status || "terminal"})`,
					});
				}
				continue;
			}

			// Still open on exchange: check auto-cancel guards
			const isCryptoProxyOrder = US_EQUITY_CRYPTO_PROXY_BASES.has(normalizeTokenizedStockContract(order.symbol).baseSymbol)
				&& /^(?:us_equity_quant(?:_ai)?:)?crypto_proxy_zscore$/.test(String(order.strategy || order.source || "").toLowerCase());
			let cancelReason: string | null = null;
			const revoked = revocationReason(await entryRestriction(order.symbol, orderMode));
			if (revoked) {
				cancelReason = revoked;
			} else if (
				!settings.enabled ||
				orderMode !== settings.executionMode ||
				(orderMode === "live" && (!settings.liveEnabled || !isTokenizedStockLiveExecutionAllowed()))
			) {
				cancelReason = "policy_changed";
			} else if (safetyBlocked) {
				cancelReason = `account_safety:${halt?.reason || safetyMode}`;
			} else if (drawdownBlocked) {
				cancelReason = "account_drawdown_block_new";
			} else if (macroBlocked) {
				cancelReason = "macro_event_risk_block";
			} else if (preWeekendCancel && !isCryptoProxyOrder) {
				cancelReason = "pre_weekend_guard";
			} else if (expired) {
				cancelReason = "ttl_expired";
			} else {
				const ticker = await client.getFuturesTicker?.(order.contract).catch(() => null);
				const mark = safeNumber(ticker?.markPrice ?? ticker?.mark_price ?? ticker?.last, 0);
				if (mark > 0) {
					if (order.side === "long" && mark <= order.invalidationPrice) cancelReason = "structure_invalidated";
					else if (order.side === "short" && mark >= order.invalidationPrice) cancelReason = "structure_invalidated";
					else if (order.side === "long" && mark >= order.runawayPrice) cancelReason = "price_ran_away";
					else if (order.side === "short" && mark <= order.runawayPrice) cancelReason = "price_ran_away";
				}
			}
			if (cancelReason) {
				const res = await cancelAndFinalizeTokenizedRestingOrder(client, order, cancelReason, nowMs);
				if (res.settled) {
					settled++;
					actions.push({
						id: order.id,
						symbol: order.symbol,
						action: "filled",
						detail: `撤单核验时确认成交入账并安装原生止损 (${cancelReason})`,
					});
				} else {
					cancelled++;
					actions.push({
						id: order.id,
						symbol: order.symbol,
						action: res.status === "expired" ? "expired" : "cancelled",
						detail: `美股限价挂单已自动撤单 (${cancelReason})`,
					});
				}
			}
		} catch (error) {
			actions.push({
				id: order.id,
				symbol: order.symbol,
				action: "error",
				detail: message(error),
			});
		} finally {
			release();
		}
	}

	return { checked: targets.length, settled, cancelled, actions };
}

export async function updateTokenizedStockPositionProtection(
	params: {
		positionId: string;
		stopLoss?: number;
		takeProfit?: number | null;
		moveToBreakeven?: boolean;
		pauseAutoManage?: boolean;
		confirmHighRisk?: boolean;
	},
	deps: { client?: ExecutionClient } = {},
) {
	await ensureStorage();
	const position = (await getOpenPositions()).find((p) => p.positionId === params.positionId);
	if (!position) return { success: false, message: "未找到对应的在持美股永续仓位" };

	const executionMode = String(position.metadata?.executionMode || "dry_run") as "dry_run" | "testnet" | "live";
	const client =
		deps.client ||
		(executionMode === "dry_run"
			? (createExchangeClient() as ExecutionClient)
			: (createExchangeClientForExecutionMode(executionMode) as ExecutionClient));

	let markPrice = position.markPrice || position.entryPrice;
	if (typeof client.getFuturesTicker === "function") {
		const tk = await client.getFuturesTicker(position.contract).catch(() => null);
		const px = safeNumber(tk?.markPrice ?? tk?.last ?? tk?.price, 0);
		if (px > 0) markPrice = px;
	}
	const info = await client.getContractInfo?.(position.contract).catch(() => undefined);
	const tick = safeNumber(info?.priceTick ?? info?.tickSize ?? 0.01, 0.01);
	const curStop = toOptionalPositive(position.stopLoss);
	const curTp = toOptionalPositive(position.takeProfit);

	let rawStop: number;
	if (params.moveToBreakeven) {
		const buf = position.entryPrice * 0.0012;
		rawStop = position.side === "long" ? position.entryPrice + buf : position.entryPrice - buf;
	} else if (params.stopLoss !== undefined) {
		rawStop = Number(params.stopLoss);
	} else if (curStop) {
		rawStop = curStop;
	} else {
		return { success: false, message: "美股仓位必须保留有效止损价，禁止清空止损" };
	}
	if (!Number.isFinite(rawStop) || rawStop <= 0) return { success: false, message: "止损价格无效" };
	const alignedStop = alignOrderPrice(rawStop, tick, position.side === "long" ? "down" : "up");

	if (position.side === "long" && alignedStop >= markPrice * 0.9995) {
		return { success: false, message: `做多止损价 (${alignedStop}) 必须低于当前价 (${markPrice.toFixed(4)})` };
	}
	if (position.side === "short" && alignedStop <= markPrice * 1.0005) {
		return { success: false, message: `做空止损价 (${alignedStop}) 必须高于当前价 (${markPrice.toFixed(4)})` };
	}

	let alignedTp: number | null = curTp ?? null;
	if (params.takeProfit === null || params.takeProfit === 0) {
		alignedTp = null;
	} else if (params.takeProfit !== undefined) {
		const rawTp = Number(params.takeProfit);
		if (!Number.isFinite(rawTp) || rawTp <= 0) return { success: false, message: "止盈价格无效" };
		alignedTp = alignOrderPrice(rawTp, tick, position.side === "long" ? "up" : "down");
		if (position.side === "long" && alignedTp <= markPrice * 1.0005) {
			return { success: false, message: `做多止盈价 (${alignedTp}) 必须高于当前价 (${markPrice.toFixed(4)})` };
		}
		if (position.side === "short" && alignedTp >= markPrice * 0.9995) {
			return { success: false, message: `做空止盈价 (${alignedTp}) 必须低于当前价 (${markPrice.toFixed(4)})` };
		}
	}

	const isWidening =
		curStop !== undefined && curStop !== null &&
		(position.side === "long" ? alignedStop < curStop - tick * 0.5 : alignedStop > curStop + tick * 0.5);
	const mult = Math.max(0, safeNumber(position.metadata?.quantoMultiplier, 1)) || 1;
	const oldRisk = curStop ? Math.abs(position.entryPrice - curStop) * position.quantity * mult : 0;
	const newRisk = Math.abs(position.entryPrice - alignedStop) * position.quantity * mult;
	const riskDeltaUsdt = Number((newRisk - oldRisk).toFixed(2));
	if (isWidening && !params.confirmHighRisk) {
		return {
			success: false,
			requiresHighRiskConfirm: true,
			riskType: "widen_stop_loss",
			riskDeltaUsdt,
			newRiskUsdt: Number(newRisk.toFixed(2)),
			message: `放宽美股止损（${curStop} → ${alignedStop}）将把预计最大止损风险扩大 +$${Math.max(0, riskDeltaUsdt).toFixed(2)}（新风险 $${newRisk.toFixed(2)}），请在高危确认弹窗中确认。`,
		};
	}

	const release = tryAcquireTradeExecution(position.symbol, false);
	if (!release) return { success: false, message: `${position.symbol} 当前有并发操作进行中，请稍后重试` };
	try {
		const prevOrderId = position.nativeStopOrderId;
		const nowIso = new Date().toISOString();
		const pauseAutoManage = params.pauseAutoManage === true;
		const nextMeta: Record<string, any> = {
			...(position.metadata || {}),
			stopLoss: alignedStop,
			takeProfit: alignedTp,
			...(params.moveToBreakeven ? { breakevenMoved: true, breakevenMovedAt: nowIso } : {}),
			manualProtection: {
				stopLoss: alignedStop,
				takeProfit: alignedTp,
				pauseAutoManage,
				source: "dashboard_manual",
				updatedAt: nowIso,
			},
			...(position.metadata?.manualTimeoutOverride && typeof position.metadata.manualTimeoutOverride === "object"
				? {
						manualTimeoutOverride: {
							...(position.metadata.manualTimeoutOverride as Record<string, any>),
							pauseAutoManage,
							updatedAt: nowIso,
						},
					}
				: {}),
		};
		position.stopLoss = alignedStop;
		position.takeProfit = alignedTp ?? undefined;
		position.metadata = nextMeta;

		let nativeStopOrderId: string | null = prevOrderId ?? null;
		let nativeTpOrderId: string | null = position.metadata?.nativeTpOrderId ? String(position.metadata.nativeTpOrderId) : null;
		let exchangeTpPrice: number | null = Number(position.metadata?.exchangeTpPrice) > 0 ? Number(position.metadata.exchangeTpPrice) : null;
		let nativeTpSynced = executionMode === "dry_run";
		let nativeTpWarning: string | undefined;
		if (executionMode !== "dry_run" && typeof client.placeProtectiveStop === "function") {
			// 币安同向 closePosition=true 只允许 1 张止损单，attachVerifiedNativeStop 内置 -4130 原子替换兜底
			const newId = await attachVerifiedNativeStop(client, position, info, { allowProfitLock: true, markPrice });
			nativeStopOrderId = newId;
			if (prevOrderId && newId && prevOrderId !== newId && typeof client.cancelProtectiveStop === "function") {
				await client.cancelProtectiveStop(position.contract, prevOrderId).catch(() => null);
			}
			const tpSync = await syncNativeTakeProfitForContract(dbClient, client as any, {
				contract: position.contract,
				side: position.side,
				takeProfitPrice: alignedTp,
				contractInfo: info,
				persistToSystemConfig: false,
			});
			nativeTpSynced = tpSync.synced;
			if (tpSync.synced) {
				nativeTpOrderId = tpSync.orderId;
				exchangeTpPrice = tpSync.triggerPrice;
			}
			nativeTpWarning = tpSync.warning;
		}
		nextMeta.nativeTpOrderId = nativeTpOrderId;
		nextMeta.exchangeTpPrice = exchangeTpPrice;
		nextMeta.exchangeStopPrice = alignedStop;

		await dbClient.execute({
			sql: `UPDATE tokenized_stock_contract_positions
			      SET stop_loss = ?, take_profit = ?, native_stop_order_id = ?, metadata_json = ?, updated_at = ?
			      WHERE position_id = ? AND status = 'OPEN'`,
			args: [alignedStop, alignedTp, nativeStopOrderId, encodeJson(nextMeta), nowIso, position.positionId],
		});

		return {
			success: true,
			positionId: position.positionId,
			symbol: position.symbol,
			stopLoss: alignedStop,
			takeProfit: alignedTp,
			nativeStopOrderId,
			exchangeStopPrice: alignedStop,
			nativeTpSynced,
			nativeTpOrderId,
			exchangeTpPrice,
			...(nativeTpWarning ? { nativeTpWarning } : {}),
			pauseAutoManage,
			message: `已更新美股 ${position.symbol} 保护线（止损 $${alignedStop}${nativeStopOrderId ? ` #${nativeStopOrderId}` : ""}${alignedTp ? ` · 止盈 $${alignedTp}${nativeTpOrderId ? ` #${nativeTpOrderId}` : ""}` : " · 已清空止盈"}）`,
		};
	} finally {
		release();
	}
}

export async function previewTokenizedStockPositionAdd(
	params: {
		positionId: string;
		marginUsdt?: number;
		addPercent?: number;
		executionType?: "market" | "limit";
		limitPrice?: number;
	},
	deps: { client?: ExecutionClient } = {},
) {
	await ensureStorage();
	const position = (await getOpenPositions()).find((p) => p.positionId === params.positionId);
	if (!position) return { success: false, message: "未找到对应的在持美股永续仓位" };

	const settings = await getTokenizedStockContractSettings();
	const executionMode = String(position.metadata?.executionMode || "dry_run") as "dry_run" | "testnet" | "live";
	const client =
		deps.client ||
		(executionMode === "dry_run"
			? (createExchangeClient() as ExecutionClient)
			: (createExchangeClientForExecutionMode(executionMode) as ExecutionClient));

	let markPrice = position.markPrice || position.entryPrice;
	if (typeof client.getFuturesTicker === "function") {
		const tk = await client.getFuturesTicker(position.contract).catch(() => null);
		const px = safeNumber(tk?.markPrice ?? tk?.last ?? tk?.price, 0);
		if (px > 0) markPrice = px;
	}
	const info = await client.getContractInfo?.(position.contract).catch(() => undefined);
	const tick = safeNumber(info?.priceTick ?? info?.tickSize ?? 0.01, 0.01);
	const rules = readContractQuantityRules(info || {}, params.executionType === "limit" ? "limit" : "market");
	const mult = Math.max(0, safeNumber(position.metadata?.quantoMultiplier ?? rules.multiplier, 1)) || 1;
	const execType = params.executionType === "limit" ? "limit" : "market";
	const refPrice =
		execType === "limit" && Number(params.limitPrice) > 0
			? alignOrderPrice(Number(params.limitPrice), tick, position.side === "long" ? "down" : "up")
			: markPrice;
	if (!(refPrice > 0)) return { success: false, message: "无法获取有效的美股加仓参考价" };

	let reqQty = 0;
	if (Number.isFinite(Number(params.marginUsdt)) && Number(params.marginUsdt) > 0) {
		reqQty = (Number(params.marginUsdt) * position.leverage) / (refPrice * mult);
	} else if (Number.isFinite(Number(params.addPercent)) && Number(params.addPercent) > 0) {
		reqQty = position.quantity * (Number(params.addPercent) / 100);
	} else {
		return { success: false, message: "请输入追加保证金 (USDT) 或加仓比例" };
	}

	const addQty = floorOrderQuantity(reqQty, rules.step, rules.max);
	if (!(addQty > 0) || addQty < rules.min) {
		return { success: false, message: `加仓数量 (${addQty}) 低于合约最小步长 (${rules.min})` };
	}
	const minNotional = Math.max(5, safeNumber((info as any)?.minNotional ?? (info as any)?.min_notional, 5));
	if (!meetsMinimumNotional(addQty * mult, refPrice, minNotional)) {
		return { success: false, message: `加仓名义金额低于交易所最低要求 ($${minNotional})` };
	}

	const addNotional = addQty * refPrice * mult;
	const addMargin = addNotional / position.leverage;
	const mergedQty = addOrderQuantities([position.quantity, addQty]);
	const mergedEntry = mergedQty > 0 ? (position.quantity * position.entryPrice + addQty * refPrice) / mergedQty : position.entryPrice;
	const dir = position.side === "long" ? 1 : -1;
	const curUnrealized = (markPrice - position.entryPrice) * position.quantity * mult * dir;
	const isLosingAdd = curUnrealized < -0.01;
	const estLiqPrice = position.side === "long"
		? Math.max(0, mergedEntry * (1 - 0.9 / position.leverage))
		: mergedEntry * (1 + 0.9 / position.leverage);
	const curStop = toOptionalPositive(position.stopLoss) ?? null;
	const estRiskUsdt = curStop ? Math.abs(mergedEntry - curStop) * mergedQty * mult : 0;

	const openAll = await getOpenPositions();
	const usedMargin = openAll.reduce((s, p) => s + (p.marginUsdt || 0), 0);
	const budgetUsdt = settings.budgetUsdt || 100;
	const remainingBudget = Math.max(0, budgetUsdt * settings.maxTotalMarginPct - usedMargin);

	const configuredSafety = await getRuntimeString("OPERATION_SAFETY_MODE", process.env.OPERATION_SAFETY_MODE || "normal");
	const halt = await getAccountHalt(dbClient);
	const safetyMode = effectiveAccountSafetyMode(configuredSafety, halt);
	const positionExecutionMode = String(position.metadata?.executionMode || "dry_run");
	const warnings: string[] = [];
	let blockedReason: string | null = null;
	if (!settings.enabled) blockedReason = "美股代币永续模块未启用，禁止加仓";
	else if (positionExecutionMode !== "dry_run" && settings.executionMode !== positionExecutionMode)
		blockedReason = `美股执行模式 (${settings.executionMode}) 与持仓模式 (${positionExecutionMode}) 不一致，禁止加仓`;
	else if (positionExecutionMode === "live" && (!settings.liveEnabled || !isTokenizedStockLiveExecutionAllowed()))
		blockedReason = "美股正式盘实盘执行未开启，禁止实盘加仓";
	else if (halt) blockedReason = "账户处于熔断保护状态，禁止美股加仓";
	else if (safetyMode !== "normal") blockedReason = `当前安全模式 (${safetyMode}) 禁止加仓`;
	else if (addMargin > remainingBudget + 0.5) blockedReason = `超出美股可用预算上限（需 $${addMargin.toFixed(2)}，剩余可用 $${remainingBudget.toFixed(2)}）`;

	if (isLosingAdd) warnings.push(`当前美股仓位浮亏 $${curUnrealized.toFixed(2)}，浮亏加仓将放大回撤风险`);
	if (budgetUsdt > 0 && (estRiskUsdt / budgetUsdt) * 100 > 5) {
		warnings.push(`加仓后按当前止损计算的最大风险 $${estRiskUsdt.toFixed(2)}（占美股预算 ${((estRiskUsdt / budgetUsdt) * 100).toFixed(1)}%）`);
	}

	return {
		success: true,
		allowed: !blockedReason,
		blockedReason,
		requiresHighRiskConfirm: isLosingAdd || warnings.length > 0,
		isLosingAdd,
		warnings,
		preview: {
			positionId: position.positionId,
			symbol: position.symbol,
			side: position.side,
			leverage: position.leverage,
			executionType: execType,
			refPrice: Number(refPrice.toFixed(4)),
			markPrice: Number(markPrice.toFixed(4)),
			currentQty: position.quantity,
			addQty,
			mergedQty,
			currentEntry: Number(position.entryPrice.toFixed(4)),
			mergedEntry: Number(mergedEntry.toFixed(4)),
			currentMargin: Number(position.marginUsdt.toFixed(2)),
			addMargin: Number(addMargin.toFixed(2)),
			exactAddMargin: addMargin,
			mergedMargin: Number((position.marginUsdt + addMargin).toFixed(2)),
			stopLoss: curStop,
			estimatedRiskUsdt: Number(estRiskUsdt.toFixed(2)),
			estimatedRiskPct: budgetUsdt > 0 ? Number(((estRiskUsdt / budgetUsdt) * 100).toFixed(2)) : 0,
			estimatedLiqPrice: Number(estLiqPrice.toFixed(4)),
			currentUnrealizedPnl: Number(curUnrealized.toFixed(2)),
			availableBalance: Number(remainingBudget.toFixed(2)),
		},
	};
}

export async function executeTokenizedStockPositionAdd(
	params: {
        idempotencyKey?:string;
		positionId: string;
		marginUsdt?: number;
		addPercent?: number;
		executionType?: "market" | "limit";
		limitPrice?: number;
		ttlMinutes?: number;
		confirmHighRisk?: boolean;
	},
	deps: { client?: ExecutionClient } = {},
) {
	await ensureStorage();
	const prev = await previewTokenizedStockPositionAdd(params, deps);
	if (!prev.success || !prev.preview) return prev;
	if (!prev.allowed) return { success: false, message: prev.blockedReason || "美股风控禁止加仓" };
	if (prev.requiresHighRiskConfirm && !params.confirmHighRisk) {
		return {
			success: false,
			requiresHighRiskConfirm: true,
			riskType: prev.isLosingAdd ? "losing_add_position" : "high_risk_add_position",
			warnings: prev.warnings,
			preview: prev.preview,
			message: prev.warnings.join("；") || "高危美股加仓需弹窗确认",
		};
	}

	const position = (await getOpenPositions()).find((p) => p.positionId === params.positionId);
	if (!position) return { success: false, message: "美股目标仓位已不存在" };
	const positionMode = position.metadata?.executionMode;
	const environment = quantEnvironment();
	if (positionMode !== "dry_run" && (positionMode !== environment.network || position.metadata?.executionEnvironment !== environment.id))
		return { success: false, message: "美股加仓目标与当前账户或执行环境不一致" };
	const blocked = await entryRestriction(position.symbol, String(positionMode));
	if (blocked) return { success: false, message: blocked };
	const p = prev.preview;

	if (p.executionType === "limit") {
		if (!p.stopLoss) return { success: false, message: "美股仓位缺少止损价，无法限价加仓" };
		return placeTokenizedStockRestingOrder(
			{
				symbol: position.symbol,
				side: position.side,
				limitPrice: p.refPrice,
				stopLoss: p.stopLoss,
				takeProfit: position.takeProfit ?? undefined,
				leverage: position.leverage,
				marginUsdt: p.addMargin,
				confidence: 0.9,
				ttlMinutes: Math.max(10, Math.min(24 * 60, Math.round(Number(params.ttlMinutes) || 60))),
				strategy: String(position.metadata?.strategy || "manual_add_gtx"),
				source: "dashboard_manual_limit_add",
				intentNote: JSON.stringify({ addToPositionId: position.positionId, summary: "美股手动限价加仓 GTX" }),
				allowExistingPositionAdd: true,
				bypassRestingEnabledGate: true,
			},
			deps,
		);
	}

	const executionMode = String(position.metadata?.executionMode || "dry_run") as "dry_run" | "testnet" | "live";
	const client =
		deps.client ||
		(executionMode === "dry_run"
			? (createExchangeClient() as ExecutionClient)
			: (createExchangeClientForExecutionMode(executionMode) as ExecutionClient));

	const release = tryAcquireTradeExecution(position.symbol, true);
	if (!release) return { success: false, message: `${position.symbol} 当前有并发交易执行中，请稍后重试` };

	let admission: Awaited<ReturnType<typeof acquireAdmission>> | null = null;
	try {
		let filledQty = p.addQty;
		let fillPrice = p.markPrice;
		let orderId = `sim_add_${Date.now().toString(36)}`;


		if (executionMode !== "dry_run") {
			let intent: TokenizedOrder | undefined;
			let stored: TokenizedOrder | undefined;
			try {
				await assertTokenizedExecutionMode(environment);
				if (params.idempotencyKey) {
					stored = await readTokenizedOrder(dbClient, params.idempotencyKey, "idempotency_key");
				}
				if (stored) {
					const status = await recoverTokenizedOrder(stored, client);
					if (status !== "completed") {
						return { success: false, message: "美股加仓委托已存在，请核对执行状态", ...await marketReceipt(stored) };
					}
					const row = (await dbClient.execute({ sql: "SELECT fill_evidence_json FROM tokenized_stock_contract_orders WHERE client_order_id=?", args: [stored.client_order_id] })).rows[0];
					const fill: TokenizedFill = JSON.parse(String(row.fill_evidence_json));
					filledQty = fill.quantity; fillPrice = fill.price; orderId = fill.orderId;
				} else {
					admission = await acquireAdmission(dbClient, "equity_perp");
					await assertTokenizedAccountSafety(client, p.exactAddMargin);
					await assertEntryAuthorized(position.symbol, executionMode);
					await assertConditionalRiskClear(dbClient, client);
					const signedSize = position.side === "long" ? p.addQty : -p.addQty;
					await assertTokenizedAccountPermission();
					await verifyTokenizedExchangePosition(client, position.contract, environment, position.leverage);
					intent = await claimTokenizedOrder(
						dbClient,
						environment,
						"open",
						{ contract: position.contract, size: signedSize, price: 0, expectedLeverage: position.leverage, reduceOnly: false },
						{
							identity: JSON.stringify([position.positionId, signedSize]),
							position,
							source: "dashboard_manual_add",
							manualAddition: true,
							multiplier: Number(position.metadata?.quantoMultiplier || 1),
						},
						params.idempotencyKey,
					);
					await submitTokenizedOrder(dbClient, client, intent, async () => {
						await admission!.check();
						await assertTokenizedExecutionMode(environment);
						await assertTokenizedAccountPermission();
						const verifyTerminals = await assertConditionalRiskClear(dbClient, client);
						await assertDispatchOpen(dbClient, environment.id, admission!);
						await assertTokenizedAccountSafety(client, p.exactAddMargin);
						await assertTokenizedExecutionMode(environment);
						await assertTokenizedAccountPermission();
						await assertEntryAuthorized(position.symbol, executionMode, dbClient);
						await finalAuthorization(dbClient, environment.id, position.symbol, verifyTerminals, admission!, {
							stockMode: executionMode, stockCapacity: checkEquityCapacity(position.contract),
						})();
						assertQuantEnvironment(executionMode, environment.id);
					});
					const status = await recoverTokenizedOrder(intent, client);
					if (status !== "completed") throw Error("美股加仓未确认成交");
					const row = (await dbClient.execute({ sql: "SELECT fill_evidence_json FROM tokenized_stock_contract_orders WHERE client_order_id=?", args: [intent.client_order_id] })).rows[0];
					const fill: TokenizedFill = JSON.parse(String(row.fill_evidence_json));
					filledQty = fill.quantity; fillPrice = fill.price; orderId = fill.orderId;
				}
			} catch (error) {
				return { success: false, message: message(error), ...await marketReceipt(intent || stored) };
			}
		} else {
          const tx=await dbClient.transaction("write");
          try{await settleStockAddition(tx,position,{orderId,quantity:filledQty,price:fillPrice,fills:[]});await tx.commit();}
          catch(e){await tx.rollback();throw e;}finally{tx.close();}
        }
        const current=await loadTokenizedPosition(dbClient,position.positionId);
        if(!current)throw Error("加仓持仓待核验");
        const newQty=current.quantity,newEntry=current.entryPrice,nextMeta=current.metadata;
        // 加仓后重新核验原生止损覆盖合并仓位
		let nativeSynced = executionMode === "dry_run";
		if (executionMode !== "dry_run" && position.stopLoss && typeof client.placeProtectiveStop === "function") {
			position.quantity = newQty;
			position.entryPrice = newEntry;
			position.metadata = nextMeta;
			const info = await client.getContractInfo?.(position.contract).catch(() => undefined);
			try {
				await attachVerifiedNativeStop(client, position, info, { allowProfitLock: true, markPrice: p.markPrice });
				nativeSynced = true;
			} catch (err) {
				console.error(`美股加仓后原生止损重挂警告 (${position.symbol}): ${message(err)}`);
			}
		}

		return {
			success: true, state:filledQty<p.addQty?"partially_filled":"filled",
			executionType: "market",
			orderId,
			symbol: position.symbol,
			addedQty: filledQty,
			fillPrice,
			mergedQty: newQty,
			mergedEntry: Number(newEntry.toFixed(4)),
			nativeSynced,
			message: `已加仓美股 ${position.symbol} ${filledQty} @ $${fillPrice.toFixed(4)}，合并数量 ${newQty}、新均价 $${newEntry.toFixed(4)}`,
		};
	} finally {
		await admission?.release().catch(() => {});
		release();
	}
}

export async function updateTokenizedStockPositionTimeout(params: {
	positionId: string;
	deltaHours?: number;
	expiresAtMs?: number | null;
	disableAutoTimeout?: boolean;
	allowOvernight?: boolean;
	pauseAutoManage?: boolean;
	confirmHighRisk?: boolean;
}) {
	await ensureStorage();
	const position = (await getOpenPositions()).find((p) => p.positionId === params.positionId);
	if (!position) return { success: false, message: "未找到对应的在持美股永续仓位" };

	const settings = await getTokenizedStockContractSettings();
	const nowMs = Date.now();
	const openedMs = Date.parse(position.openedAt) || nowMs;
	const curTo = (position.metadata?.manualTimeoutOverride && typeof position.metadata.manualTimeoutOverride === "object"
		? position.metadata.manualTimeoutOverride
		: {}) as Record<string, any>;

	const enablingDisableTimeout = params.disableAutoTimeout === true && curTo.disableAutoTimeout !== true;
	const enablingOvernight = params.allowOvernight === true && curTo.allowOvernight !== true;
	if ((enablingDisableTimeout || enablingOvernight) && !params.confirmHighRisk) {
		return {
			success: false,
			requiresHighRiskConfirm: true,
			riskType: enablingOvernight ? "allow_equity_overnight" : "disable_auto_timeout",
			message: enablingOvernight
				? "允许美股日内单隔夜持有将承受盘后/隔夜跳空风险，请在高危确认弹窗中确认。"
				: "解除美股自动超时限制将使仓位无限期持有（仅依赖止损/止盈），请在高危确认弹窗中确认。",
		};
	}
	const defaultHrs = toOptionalPositive(position.maxHoldingHours ?? settings.maxHoldingHours) ?? 24;
	const curExpMs = Number.isFinite(Number(curTo.expiresAtMs)) && Number(curTo.expiresAtMs) > 0
		? Number(curTo.expiresAtMs)
		: openedMs + defaultHrs * 3_600_000;

	let disableAutoTimeout = curTo.disableAutoTimeout === true;
	let nextExpMs: number | null = disableAutoTimeout ? null : curExpMs;
	if (params.disableAutoTimeout === true) {
		disableAutoTimeout = true;
		nextExpMs = null;
	} else if (params.expiresAtMs !== undefined && params.expiresAtMs !== null) {
		const tMs = Number(params.expiresAtMs);
		if (!Number.isFinite(tMs) || tMs <= nowMs + 5 * 60_000) {
			return { success: false, message: "新的到期时间必须晚于当前时间至少 5 分钟" };
		}
		disableAutoTimeout = false;
		nextExpMs = Math.round(tMs);
	} else if (Number.isFinite(Number(params.deltaHours)) && Number(params.deltaHours) !== 0) {
		const base = nextExpMs && nextExpMs > nowMs ? nextExpMs : nowMs;
		const cand = base + Number(params.deltaHours) * 3_600_000;
		if (cand <= nowMs + 5 * 60_000) {
			return { success: false, message: "调整后的到期时间不能早于当前时间 5 分钟内" };
		}
		disableAutoTimeout = false;
		nextExpMs = Math.round(cand);
	} else if (params.disableAutoTimeout === false && disableAutoTimeout) {
		disableAutoTimeout = false;
		nextExpMs = Math.max(nowMs + 12 * 3_600_000, openedMs + defaultHrs * 3_600_000);
	}

	const allowOvernight = params.allowOvernight !== undefined ? Boolean(params.allowOvernight) : curTo.allowOvernight === true;
	const pauseAutoManage = params.pauseAutoManage !== undefined ? Boolean(params.pauseAutoManage) : curTo.pauseAutoManage === true;
	const nextMaxHours = nextExpMs ? Math.max(1, Math.round((nextExpMs - openedMs) / 3_600_000)) : position.maxHoldingHours ?? defaultHrs;
	const nowIso = new Date(nowMs).toISOString();
	const nextMeta = {
		...(position.metadata || {}),
		manualTimeoutOverride: {
			expiresAtMs: nextExpMs,
			disableAutoTimeout,
			allowOvernight,
			pauseAutoManage,
			updatedAt: nowIso,
		},
		...(position.metadata?.manualProtection && typeof position.metadata.manualProtection === "object"
			? {
					manualProtection: {
						...(position.metadata.manualProtection as Record<string, any>),
						pauseAutoManage,
						updatedAt: nowIso,
					},
				}
			: {}),
	};
	await dbClient.execute({
		sql: "UPDATE tokenized_stock_contract_positions SET max_holding_hours=?, metadata_json=?, updated_at=? WHERE position_id=? AND status='OPEN'",
		args: [nextMaxHours, encodeJson(nextMeta), nowIso, position.positionId],
	});
	return {
		success: true,
		positionId: position.positionId,
		symbol: position.symbol,
		expiresAtMs: nextExpMs,
		disableAutoTimeout,
		allowOvernight,
		pauseAutoManage,
		message: disableAutoTimeout
			? `已解除美股 ${position.symbol} 自动超时限制`
			: nextExpMs
				? `已更新美股 ${position.symbol} 过期时间至 ${new Date(nextExpMs).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}`
				: `已更新美股 ${position.symbol} 持仓托管设置`,
	};
}

export async function verifyTokenizedStockPositionProtection(
	positionId: string,
	deps: { client?: ExecutionClient } = {},
) {
	await ensureStorage();
	const position = (await getOpenPositions()).find((p) => p.positionId === positionId);
	if (!position) return { success: false, message: "未找到对应的在持美股永续仓位" };
	const executionMode = String(position.metadata?.executionMode || "dry_run") as "dry_run" | "testnet" | "live";
	if (executionMode === "dry_run") {
		return {
			success: true,
			positionId,
			symbol: position.symbol,
			stopLoss: position.stopLoss ?? null,
			nativeStopOrderId: null,
			checkedAt: new Date().toISOString(),
			message: `模拟仓位 ${position.symbol} 虚拟止损 $${position.stopLoss ?? "--"} 已核验`,
		};
	}
	const client = deps.client || (createExchangeClientForExecutionMode(executionMode) as ExecutionClient);
	const tk = await client.getFuturesTicker?.(position.contract).catch(() => null);
	const markPrice = safeNumber(tk?.markPrice ?? tk?.last, position.markPrice || position.entryPrice);
	const info = await client.getContractInfo?.(position.contract).catch(() => undefined);
	const orderId = await attachVerifiedNativeStop(client, position, info, { allowProfitLock: true, markPrice });
	const tpSync = await syncNativeTakeProfitForContract(dbClient, client as any, {
		contract: position.contract,
		side: position.side,
		takeProfitPrice: toOptionalPositive(position.takeProfit) ?? null,
		contractInfo: info,
		persistToSystemConfig: false,
	});
	const prevNativeTpOrderId = position.metadata?.nativeTpOrderId ? String(position.metadata?.nativeTpOrderId) : null;
	const prevExchangeTpPrice = Number(position.metadata?.exchangeTpPrice) > 0 ? Number(position.metadata?.exchangeTpPrice) : null;
	const nextNativeTpOrderId = tpSync.synced ? tpSync.orderId : prevNativeTpOrderId;
	const nextExchangeTpPrice = tpSync.synced ? tpSync.triggerPrice : prevExchangeTpPrice;
	const nextMeta = {
		...(position.metadata || {}),
		exchangeStopPrice: position.stopLoss ?? null,
		nativeTpOrderId: nextNativeTpOrderId,
		exchangeTpPrice: nextExchangeTpPrice,
	};
	await dbClient.execute({
		sql: "UPDATE tokenized_stock_contract_positions SET native_stop_order_id=?, metadata_json=?, updated_at=? WHERE position_id=?",
		args: [orderId, encodeJson(nextMeta), new Date().toISOString(), positionId],
	}).catch(() => {});
	return {
		success: true,
		positionId,
		symbol: position.symbol,
		stopLoss: position.stopLoss ?? null,
		takeProfit: position.takeProfit ?? null,
		nativeStopOrderId: orderId,
		exchangeStopPrice: position.stopLoss ?? null,
		nativeTpSynced: tpSync.synced,
		nativeTpOrderId: nextNativeTpOrderId,
		exchangeTpPrice: nextExchangeTpPrice,
		checkedAt: new Date().toISOString(),
		message: `已完成美股 ${position.symbol} 币安原生止损 (${orderId || "--"}) 与原生止盈 (${nextNativeTpOrderId || "未设"}) 核验`,
	};
}

export async function modifyTokenizedStockRestingOrder(
	params: {
		id: string;
		limitPrice?: number;
		stopLoss?: number;
		takeProfit?: number | null;
		extendMinutes?: number;
		ttlMinutes?: number;
	},
	deps: { client?: ExecutionClient } = {},
) {
	await ensureStorage();
	const active = await listTokenizedStockRestingOrders({ activeOnly: true, limit: 50 });
	const matches = active.filter((o) => o.id === params.id || o.orderId === params.id);
	if (matches.length > 1) return { success: false, state: "reconciling", message: "活动委托待核验" };
	const order = matches[0];
	if (!order) return { success: false, message: "未找到可修改的美股活动挂单" };

	const nowMs = Date.now();
	if (order.environment !== quantEnvironment().id) return { success: false, message: "resting_environment_mismatch" };
	const blocked = await entryRestriction(order.symbol, order.executionMode);
	if (blocked) return { success: false, message: blocked };
	const curExpMs = Date.parse(order.expiresAt) || nowMs;
	const nextExpMs =
		Number.isFinite(Number(params.ttlMinutes)) && Number(params.ttlMinutes) > 0
			? nowMs + Math.max(5, Math.min(24 * 60, Math.round(Number(params.ttlMinutes)))) * 60_000
			: Number.isFinite(Number(params.extendMinutes)) && Number(params.extendMinutes) !== 0
				? Math.max(nowMs + 5 * 60_000, curExpMs + Math.round(Number(params.extendMinutes)) * 60_000)
				: curExpMs;
	const deadline = closingOrderDeadline(order.strategy, Date.parse(order.createdAt));
	if (deadline <= nowMs) return { success: false, message: "当前时段不允许新开仓" };
	const nextExpIso = new Date(Math.min(nextExpMs, deadline)).toISOString();

	const priceChanged =
		Number.isFinite(Number(params.limitPrice)) &&
		Number(params.limitPrice) > 0 &&
		Math.abs(Number(params.limitPrice) - order.limitPrice) > 1e-8;
	const slChanged =
		Number.isFinite(Number(params.stopLoss)) &&
		Number(params.stopLoss) > 0 &&
		Math.abs(Number(params.stopLoss) - order.stopLoss) > 1e-8;

	if (!priceChanged) {
		const nextSl = slChanged ? Number(params.stopLoss) : order.stopLoss;
		const nextTp =
			params.takeProfit === undefined
				? order.takeProfit ?? null
				: params.takeProfit === null || !(Number(params.takeProfit) > 0)
					? null
					: Number(params.takeProfit);
		if (order.side === "long" && !(nextSl < order.limitPrice)) {
			return { success: false, message: "做多挂单止损价必须低于挂单价" };
		}
		if (order.side === "short" && !(nextSl > order.limitPrice)) {
			return { success: false, message: "做空挂单止损价必须高于挂单价" };
		}
		const pending = { success: false, state: "reconciling", message: "挂单状态待核验，请勿重复提交" };
		const release = tryAcquireTradeExecution(order.contract, false);
		if (!release) return pending;
		try {
			const updated = await dbClient.execute({
				sql: `UPDATE tokenized_stock_resting_orders SET stop_loss=?, take_profit=?, expires_at=?, updated_at=?
				      WHERE id=? AND environment=? AND status='open' AND updated_at=?`,
				args: [nextSl, nextTp, nextExpIso, new Date(nowMs).toISOString(), order.id, quantEnvironment().id, order.updatedAt],
			});
			if (updated.rowsAffected !== 1) return pending;
		} finally {
			release();
		}
		return {
			success: true,
			id: order.id,
			expiresAt: nextExpIso,
			limitPrice: order.limitPrice,
			stopLoss: nextSl,
			message: `已更新美股 ${order.symbol} 挂单参数（有效至 ${nextExpIso}）`,
		};
	}

	const cancelRes = await cancelTokenizedStockRestingOrder({ id: order.id, reason: "dashboard_manual_reprice" }, deps);
	if (!cancelRes.success) return { success: false, state:cancelRes.state,message:cancelRes.state==="reconciling"?"撤单结果待核验":`美股改价前撤单失败：${cancelRes.message}` };
	if (cancelRes.settledCount > 0) return { success: false,state:cancelRes.state, message: "原美股挂单已成交建仓，未重复挂单" };

	const ttlMin = Math.max(5, Math.min(24 * 60, Math.round((nextExpMs - Date.now()) / 60_000)));
	const nextSl = slChanged ? Number(params.stopLoss) : order.stopLoss;
	const nextTp =
		params.takeProfit === undefined
			? (order.takeProfit ?? undefined)
			: params.takeProfit === null || !(Number(params.takeProfit) > 0)
				? undefined
				: Number(params.takeProfit);
	const placed = await placeTokenizedStockRestingOrder(
		{
			symbol: order.symbol,
			side: order.side,
			limitPrice: Number(params.limitPrice),
			stopLoss: nextSl,
			takeProfit: nextTp,
			leverage: order.leverage,
			marginUsdt: order.marginUsdt,
			confidence: 0.9,
			ttlMinutes: ttlMin,
			strategy: order.strategy || undefined,
			source: "dashboard_manual_reprice",
			intentNote: order.intentNote || "美股手动改价重挂 GTX",
			bypassRestingEnabledGate: true,
			allowExistingPositionAdd:
				order.source === "dashboard_manual_limit_add" ||
				String(order.intentNote || "").includes("addToPositionId"),
		},
		deps,
	);
	return {
		success: placed.success,state:placed.state,
		id: placed.order?.id,
		orderId: placed.order?.orderId,
		expiresAt: placed.order?.expiresAt,
		limitPrice: placed.order?.limitPrice,
		stopLoss: placed.order?.stopLoss,
		message: placed.message,
	};
}

export async function previewTokenizedStockManualOpen(
	params: {
		symbol: string;
		side: TokenizedStockContractSide;
		leverage?: number;
		marginUsdt: number;
		executionType?: "market" | "limit";
		limitPrice?: number;
		stopLoss?: number;
		takeProfit?: number | null;
	},
	deps: { client?: ExecutionClient } = {},
) {
	await ensureStorage();
	const settings = await getTokenizedStockContractSettings();
	const normalized = normalizeTokenizedStockContract(params.symbol);
	if (!normalized.contract) {
		return { success: false, allowed: false, message: `美股合约代码无效: ${params.symbol}` };
	}
	const side: TokenizedStockContractSide = params.side === "short" ? "short" : "long";
	const executionType = params.executionType === "limit" ? "limit" : "market";
	const leverage = Math.max(1, Math.min(Math.max(1, settings.maxLeverage), Math.floor(safeNumber(params.leverage, settings.maxLeverage))));
	const marginUsdt = safeNumber(params.marginUsdt, 0);
	const limitPrice = toOptionalPositive(params.limitPrice);
	const stopLoss = toOptionalPositive(params.stopLoss);
	const takeProfit = toOptionalPositive(params.takeProfit);

	const execMode = settings.executionMode;
	const client =
		deps.client ||
		(execMode === "dry_run"
			? (createExchangeClient() as ExecutionClient)
			: (createExchangeClientForExecutionMode(execMode) as ExecutionClient));

	const [openPositions, contractInfo] = await Promise.all([
		getOpenPositions(),
		client.getContractInfo ? client.getContractInfo(normalized.contract).catch(() => undefined) : Promise.resolve(undefined),
	]);
	const rules = readContractQuantityRules(contractInfo, executionType);
	const market = await resolveTrustedExecutionMarket(client, normalized.contract, rules.multiplier).catch(() => null);
	const markPrice = safeNumber(market?.markPrice || market?.price || 0, 0);
	const bid = safeNumber(market?.bid || markPrice, 0);
	const ask = safeNumber(market?.ask || markPrice, 0);
	const refPrice = executionType === "limit" && limitPrice ? limitPrice : (side === "long" ? (ask || markPrice) : (bid || markPrice));

	const blockers: string[] = [];
	const warnings: string[] = [];
	const existingPos = openPositions.find((p) => p.contract === normalized.contract) || null;
	if (existingPos) {
		blockers.push(`该美股标的当前已有在持仓位（${existingPos.side === "long" ? "做多" : "做空"}），请通过「持仓管理 → 主动加仓」操作。`);
	}
	if (!(marginUsdt > 0)) {
		blockers.push("请输入有效的开仓保证金 (USDT)。");
	}
	if (!(refPrice > 0)) {
		blockers.push("暂无法获取有效实时行情或参考入场价。");
	}
	if (!stopLoss) {
		blockers.push("手动开仓必须设置止损价（成交后自动挂载交易所原生硬止损）。");
	} else if (refPrice > 0) {
		if (side === "long" && stopLoss >= refPrice) blockers.push("做多止损价必须严格低于入场价。");
		if (side === "short" && stopLoss <= refPrice) blockers.push("做空止损价必须严格高于入场价。");
	}
	if (takeProfit && refPrice > 0) {
		if (side === "long" && takeProfit <= refPrice) blockers.push("做多止盈价必须严格高于入场价。");
		if (side === "short" && takeProfit >= refPrice) blockers.push("做空止盈价必须严格低于入场价。");
	}
	if (executionType === "limit") {
		if (!limitPrice) {
			blockers.push("限价挂单 (GTX) 必须填写挂单价格。");
		} else {
			if (side === "long" && ask > 0 && limitPrice >= ask) {
				blockers.push(`做多 GTX 挂单价 ${limitPrice.toFixed(2)} 必须低于卖一价 ${ask.toFixed(2)}。`);
			}
			if (side === "short" && bid > 0 && limitPrice <= bid) {
				blockers.push(`做空 GTX 挂单价 ${limitPrice.toFixed(2)} 必须高于买一价 ${bid.toFixed(2)}。`);
			}
		}
	}

	let riskResult: TokenizedStockContractRiskResult | null = null;
	if (market && marginUsdt > 0) {
		riskResult = await evaluateTokenizedStockContractRisk({
			symbol: normalized.symbol,
			side,
			leverage,
			marginUsdt,
			confidence: 0.9,
			market,
		});
		if (!riskResult.allowed && riskResult.reasons.length) {
			for (const r of riskResult.reasons) {
				const msg = r.message || r.reasonCode;
				if (msg && !blockers.includes(msg)) blockers.push(msg);
			}
		}
	}

	const notionalUsdt = marginUsdt * leverage;
	const estQty = refPrice > 0 ? notionalUsdt / refPrice : 0;
	const liqDist = Math.max(0.01, (1 / leverage) * 0.9);
	const estimatedLiqPrice = refPrice > 0 ? (side === "long" ? refPrice * (1 - liqDist) : refPrice * (1 + liqDist)) : 0;
	const estimatedRiskUsdt = stopLoss && refPrice > 0 ? Math.abs(refPrice - stopLoss) * estQty : 0;
	const estimatedProfitUsdt = takeProfit && refPrice > 0 ? Math.abs(takeProfit - refPrice) * estQty : 0;
	const rr = estimatedRiskUsdt > 0 && estimatedProfitUsdt > 0 ? estimatedProfitUsdt / estimatedRiskUsdt : 0;
	const budgetCap = settings.budgetUsdt * settings.maxTotalMarginPct;
	const usedMargin = openPositions.reduce((s, p) => s + safeNumber(p.marginUsdt, 0), 0);
	const remainingBudget = Math.max(0, budgetCap - usedMargin);

	return {
		success: true,
		allowed: blockers.length === 0,
		blockers,
		warnings,
		existingPositionId: existingPos?.positionId || null,
		preview: {
			symbol: normalized.symbol,
			contract: normalized.contract,
			side,
			executionType,
			refPrice,
			markPrice,
			bid,
			ask,
			leverage,
			maxLeverage: settings.maxLeverage,
			marginUsdt,
			notionalUsdt,
			estQty: Number(estQty.toFixed(4)),
			estimatedLiqPrice,
			estimatedRiskUsdt: Number(estimatedRiskUsdt.toFixed(2)),
			estimatedProfitUsdt: Number(estimatedProfitUsdt.toFixed(2)),
			rr: Number(rr.toFixed(2)),
			remainingBudget: Number(remainingBudget.toFixed(2)),
			openPositionsCount: openPositions.length,
			maxConcurrentPositions: settings.maxConcurrentPositions,
		},
	};
}

export async function executeTokenizedStockManualOpen(
	params: {
		symbol: string;
		side: TokenizedStockContractSide;
		leverage?: number;
		marginUsdt: number;
		executionType?: "market" | "limit";
		limitPrice?: number;
		stopLoss: number;
		takeProfit?: number | null;
		ttlMinutes?: number;
		pauseAutoManage?: boolean;
		idempotencyKey?: string;
	},
	deps: { client?: ExecutionClient } = {},
) {
	await ensureStorage();
	const settings = await getTokenizedStockContractSettings();
	const normalized = normalizeTokenizedStockContract(params.symbol);
	if (!normalized.contract) {
		return { success: false, message: `美股合约代码无效: ${params.symbol}` };
	}
	const side: TokenizedStockContractSide = params.side === "short" ? "short" : "long";
	const executionType = params.executionType === "limit" ? "limit" : "market";
	const leverage = Math.max(1, Math.min(Math.max(1, settings.maxLeverage), Math.floor(safeNumber(params.leverage, settings.maxLeverage))));
	const marginUsdt = safeNumber(params.marginUsdt, 0);
	const stopLoss = safeNumber(params.stopLoss, 0);
	const takeProfit = toOptionalPositive(params.takeProfit);

	if (!(marginUsdt > 0) || !(stopLoss > 0)) {
		return { success: false, message: "保证金与止损价必须为正数。" };
	}

	if (executionType === "limit") {
		const limitPrice = safeNumber(params.limitPrice, 0);
		if (!(limitPrice > 0)) {
			return { success: false, message: "限价挂单必须填写有效挂单价。" };
		}
		const placed = await placeTokenizedStockRestingOrder(
			{
				symbol: normalized.symbol,
				side,
				limitPrice,
				stopLoss,
				takeProfit: takeProfit ?? undefined,
				leverage,
				marginUsdt,
				confidence: 0.9,
				ttlMinutes: Number(params.ttlMinutes) > 0 ? Number(params.ttlMinutes) : 60,
				strategy: "dashboard_manual_gtx",
				source: "dashboard_manual_gtx",
				intentNote: "手动限价开仓 (GTX)",
				bypassRestingEnabledGate: true,
				pauseAutoManage: params.pauseAutoManage === true,
			},
			deps,
		);
		return {
			success: placed.success, state:placed.state || (placed.success?"open":"rejected"),intentId:placed.intentId,
			executionType: "limit",
			order: placed.order,
			reasonCode: placed.reasonCode,
			message: placed.message,
		};
	}

	const execMode = settings.executionMode;
	const client =
		deps.client ||
		(execMode === "dry_run"
			? (createExchangeClient() as ExecutionClient)
			: (createExchangeClientForExecutionMode(execMode) as ExecutionClient));
	const contractInfo = client.getContractInfo ? await client.getContractInfo(normalized.contract).catch(() => undefined) : undefined;
	const rules = readContractQuantityRules(contractInfo, "market");
	const market = await resolveTrustedExecutionMarket(client, normalized.contract, rules.multiplier);
	const refPrice = safeNumber(market.markPrice || market.price || 0, 0);
	if (refPrice > 0) {
		if (side === "long" && stopLoss >= refPrice) {
			return { success: false, message: "做多止损价必须严格低于当前价。" };
		}
		if (side === "short" && stopLoss <= refPrice) {
			return { success: false, message: "做空止损价必须严格高于当前价。" };
		}
		if (takeProfit && ((side === "long" && takeProfit <= refPrice) || (side === "short" && takeProfit >= refPrice))) {
			return { success: false, message: "止盈价方向与开仓方向冲突。" };
		}
	}

	const opened = await executeTokenizedStockContractOpen(
		{
			symbol: normalized.symbol,
			side,
			leverage,
			marginUsdt,
			confidence: 0.9,
			market,
			stopLoss,
			takeProfit: takeProfit ?? undefined,
			source: "dashboard_manual",
			idempotencyKey: params.idempotencyKey,
		},
		{ client },
	);

	if (opened.success && opened.position && (params.pauseAutoManage === true || takeProfit !== undefined)) {
		await updateTokenizedStockPositionProtection(
			{
				positionId: opened.position.positionId,
				stopLoss: opened.position.stopLoss ?? stopLoss,
				takeProfit,
				pauseAutoManage: Boolean(params.pauseAutoManage),
				confirmHighRisk: true,
			},
			{ client },
		).catch(() => null);
	}

	return {
		success: opened.success, state:opened.state || (opened.success?"filled":"rejected"),intentId:opened.intentId,
		executionType: "market",
		position: opened.position,
		order: opened.order,
		message: opened.message,
	};
}

export const __tokenizedStockContractTradingTesting = {
	ensureStorage,
};
