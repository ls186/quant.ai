/**
 * Pure Injectable 3-Venue Execution Protocol Adapters & Static-IP Egress Budget Slicer
 * (Review Refinement #5 + v2 Section 8.2).
 *
 * Hard Isolation Rules:
 * - ZERO imports from `binanceClient.ts`, `okxClient.ts`, `gateClient.ts`, `exchangeRateLimiter.ts`,
 *   `installExecutionCostObserver`, or main `*UserDataStream.ts`.
 * - Static IP egress budget slicing: Binance arb execution capped at 300 weight/min
 *   (main 1200 + arb-exec 300 + board/research 165 = 1665 < 2400/min static-IP limit).
 * - Reads optional shared read-only 429/418 fuse flag so main trading cooldown immediately blocks new arb risk
 *   while preserving emergency de-risk / reconciliation queries.
 * - Exact 3-venue hedge/reduce IOC protocol mapping:
 *   - Binance: `side + positionSide` (`BUY/LONG`, `SELL/LONG`, `SELL/SHORT`, `BUY/SHORT`), NEVER passes `reduceOnly`, `timeInForce = "IOC"`.
 *   - OKX: `side + posSide + tdMode = "cross"`, `ordType = "ioc"`, native contract size.
 *   - Gate: signed quantity + `reduce_only` for partial reductions (only full-side flatten uses `auto_size`), `tif = "ioc"`,
 *     `text = "t-..."` (<= 28 bytes), all 64-bit integer IDs preserved strictly as strings.
 * - High-level intent `open | reduce | close`; NEVER emits `"protected_ioc"` or silently falls back to GTC / market!
 */

import { formatDecimal, parseDecimal } from "../services/arbPaper/decimalMath";
import { buildCrossExchangeClientOrderId } from "../services/exchangeCapabilities";
import type { ArbVenue } from "../services/arbPaper/sizingAligner";
import type { ArbHighLevelIntent, ArbNetworkKind } from "./types";

// ============================================================================
// STATIC-IP EGRESS BUDGET SLICER & SHARED READ-ONLY 429/418 FUSE
// ============================================================================

export interface ArbEgressBudgetConfig {
	binanceWeightPerMin: number;
	okxUnitsPerMin: number;
	gateUnitsPerMin: number;
	/** Optional shared read-only 429/418 fuse check from host/main process. */
	isSharedFuseActive?: (exchange: ArbVenue) => boolean;
	nowMs?: () => number;
}

export const DEFAULT_ARB_EGRESS_LIMITS = {
	binanceWeightPerMin: 300, // Static IP budget slice: 1200 (main) + 300 (arb-exec) + 165 (boards) = 1665 < 2400
	okxUnitsPerMin: 60,
	gateUnitsPerMin: 60,
} as const;

export class ArbEgressBudgetSlicer {
	private readonly limits: Record<ArbVenue, number>;
	private readonly buckets: Record<ArbVenue, Array<{ ts: number; weight: number }>> = {
		binance: [],
		okx: [],
		gate: [],
	};
	private readonly localCooldownUntil: Record<ArbVenue, number> = { binance: 0, okx: 0, gate: 0 };
	private readonly isSharedFuseActive?: (exchange: ArbVenue) => boolean;
	private readonly nowFn: () => number;

	constructor(config: Partial<ArbEgressBudgetConfig> = {}) {
		this.limits = {
			binance: Math.min(300, Math.max(10, config.binanceWeightPerMin ?? DEFAULT_ARB_EGRESS_LIMITS.binanceWeightPerMin)),
			okx: Math.min(120, Math.max(10, config.okxUnitsPerMin ?? DEFAULT_ARB_EGRESS_LIMITS.okxUnitsPerMin)),
			gate: Math.min(120, Math.max(10, config.gateUnitsPerMin ?? DEFAULT_ARB_EGRESS_LIMITS.gateUnitsPerMin)),
		};
		this.isSharedFuseActive = config.isSharedFuseActive;
		this.nowFn = config.nowMs ?? Date.now;
	}

	private prune(exchange: ArbVenue, now: number): number {
		const cutoff = now - 60_000;
		const arr = this.buckets[exchange];
		let keepIdx = 0;
		while (keepIdx < arr.length && arr[keepIdx].ts <= cutoff) keepIdx++;
		if (keepIdx > 0) arr.splice(0, keepIdx);
		let used = 0;
		for (const item of arr) used += item.weight;
		return used;
	}

	noteRateLimitHit(exchange: ArbVenue, retryAfterMs = 15_000): void {
		const now = this.nowFn();
		this.localCooldownUntil[exchange] = Math.max(this.localCooldownUntil[exchange], now + Math.max(1_000, retryAfterMs));
	}

	/**
	 * Try to acquire static-IP egress budget for an arb request.
	 * - `priority = "new_risk"` is blocked whenever shared 429/418 fuse or local cooldown is active, or budget > 85%.
	 * - `priority = "de_risk_or_reconcile"` is allowed up to 100% of the isolated slice (never blocked by new-risk headroom).
	 */
	tryAcquire(
		exchange: ArbVenue,
		weight: number,
		priority: "new_risk" | "de_risk_or_reconcile",
	): { allowed: boolean; reason: string | null; used: number; limit: number } {
		const now = this.nowFn();
		const used = this.prune(exchange, now);
		const limit = this.limits[exchange];

		if (priority === "new_risk") {
			if (this.isSharedFuseActive?.(exchange)) {
				return { allowed: false, reason: `shared_host_429_418_fuse_active:${exchange}`, used, limit };
			}
			if (this.localCooldownUntil[exchange] > now) {
				return { allowed: false, reason: `arb_local_rate_limit_cooldown:${exchange}`, used, limit };
			}
			const newRiskCap = Math.floor(limit * 0.85);
			if (used + weight > newRiskCap) {
				return { allowed: false, reason: `arb_egress_new_risk_budget_full:${exchange}`, used, limit };
			}
		} else if (used + weight > limit) {
			return { allowed: false, reason: `arb_egress_slice_exhausted:${exchange}`, used, limit };
		}

		this.buckets[exchange].push({ ts: now, weight });
		return { allowed: true, reason: null, used: used + weight, limit };
	}

	getSnapshot(): Record<ArbVenue, { used: number; limit: number; coolingDown: boolean; sharedFuseActive: boolean }> {
		const now = this.nowFn();
		const snap = {} as Record<ArbVenue, { used: number; limit: number; coolingDown: boolean; sharedFuseActive: boolean }>;
		for (const ex of ["binance", "okx", "gate"] as ArbVenue[]) {
			snap[ex] = {
				used: this.prune(ex, now),
				limit: this.limits[ex],
				coolingDown: this.localCooldownUntil[ex] > now,
				sharedFuseActive: Boolean(this.isSharedFuseActive?.(ex)),
			};
		}
		return snap;
	}
}

// ============================================================================
// PURE 3-VENUE ORDER PAYLOAD BUILDERS (ZERO RUNTIME CLIENT COUPLING)
// ============================================================================

export interface BuildVenueOrderParams {
	exchange: ArbVenue;
	intentAction: ArbHighLevelIntent;
	contractId: string;
	positionSide: "LONG" | "SHORT";
	nativeQty: string;
	protectiveLimitPrice: string;
	clientOrderId: string;
	/** Only true for Gate full-side flatten via verified `auto_size` semantics. */
	fullSideFlatten?: boolean;
}

export interface VenueProtocolPayload {
	exchange: ArbVenue;
	endpointPath: string;
	side: "BUY" | "SELL";
	positionSide: "LONG" | "SHORT";
	clientOrderId: string;
	/** Wire-encoded clientOrderId (e.g. Gate `t-` prefix <= 28 bytes). */
	wireClientOrderId: string;
	body: Record<string, string | boolean | number>;
}

/**
 * Generate cross-exchange alphanumeric clientOrderId (<= 26 bytes, no underscores).
 * Distinct prefixes: `ao` (open), `ar` (reduce), `ac` (close).
 */
export function buildArbClientOrderId(intentAction: ArbHighLevelIntent, economicSymbol: string): string {
	const prefix = intentAction === "open" ? "ao" : intentAction === "reduce" ? "ar" : "ac";
	return buildCrossExchangeClientOrderId(prefix, economicSymbol, 6);
}

/**
 * Build exact exchange-native IOC protective limit order payload obeying v2 Section 8.2:
 * - Binance hedge mode: `side + positionSide`, NO `reduceOnly` parameter!
 * - OKX hedge mode: `side + posSide + tdMode="cross"`, `ordType="ioc"`.
 * - Gate hedge mode: signed `size` + `reduce_only: true` for partial reduce, `tif="ioc"`, `text="t-..."` (<= 28 bytes).
 */
export function buildVenueIocOrderPayload(params: BuildVenueOrderParams): VenueProtocolPayload {
	const priceDec = parseDecimal(params.protectiveLimitPrice);
	if (priceDec.value <= 0n) {
		throw new Error("protectiveLimitPrice must be strictly positive");
	}
	const priceStr = formatDecimal(priceDec);
	const isGateFlatten = params.exchange === "gate" && Boolean(params.fullSideFlatten) && params.intentAction === "close";
	let qtyDec = parseDecimal(0);
	let qtyStr = "0";
	if (!isGateFlatten) {
		qtyDec = parseDecimal(params.nativeQty);
		if (qtyDec.value <= 0n) {
			throw new Error("nativeQty must be strictly positive");
		}
		qtyStr = formatDecimal(qtyDec);
	}
	// Strip existing `t-` prefix before alphanumeric sanitization so Gate encoding stays <= 28 bytes (P1-6)
	const strippedClientId = String(params.clientOrderId || "").replace(/^t-/i, "");
	const cleanClientId = strippedClientId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 26);
	if (!cleanClientId) throw new Error("clientOrderId must be non-empty alphanumeric");

	const isOpening = params.intentAction === "open";
	const side: "BUY" | "SELL" = isOpening
		? (params.positionSide === "LONG" ? "BUY" : "SELL")
		: (params.positionSide === "LONG" ? "SELL" : "BUY");

	if (params.exchange === "binance") {
		return {
			exchange: "binance",
			endpointPath: "/fapi/v1/order",
			side,
			positionSide: params.positionSide,
			clientOrderId: cleanClientId,
			wireClientOrderId: cleanClientId,
			body: {
				symbol: params.contractId,
				side,
				positionSide: params.positionSide,
				type: "LIMIT",
				timeInForce: "IOC",
				quantity: qtyStr,
				price: priceStr,
				newClientOrderId: cleanClientId,
				// CRITICAL (v2 Section 8.2): NEVER include `reduceOnly` in Binance hedge mode!
			},
		};
	}

	if (params.exchange === "okx") {
		return {
			exchange: "okx",
			endpointPath: "/api/v5/trade/order",
			side,
			positionSide: params.positionSide,
			clientOrderId: cleanClientId,
			wireClientOrderId: cleanClientId,
			body: {
				instId: params.contractId,
				tdMode: "cross",
				side: side.toLowerCase(),
				posSide: params.positionSide.toLowerCase(),
				ordType: "ioc",
				sz: qtyStr,
				px: priceStr,
				clOrdId: cleanClientId,
				...(!isOpening ? { reduceOnly: true } : {}),
			},
		};
	}

	// Gate.io USDT perpetual dual-mode: integer contracts use JSON integer `number`; decimal contracts use signed string (P1-6)
	const wireClientId = `t-${cleanClientId}`.slice(0, 28);
	let gateSize: number | string;
	if (isGateFlatten) {
		gateSize = 0;
	} else if (qtyDec.scale === 0 && Number.isSafeInteger(Number(qtyStr))) {
		const n = Number(qtyStr);
		gateSize = side === "BUY" ? n : -n;
	} else {
		gateSize = side === "BUY" ? qtyStr : `-${qtyStr}`;
	}
	const body: Record<string, string | boolean | number> = {
		contract: params.contractId,
		size: gateSize,
		price: priceStr,
		tif: "ioc",
		text: wireClientId,
	};
	if (!isOpening) {
		body.reduce_only = true;
		if (isGateFlatten) {
			body.size = 0;
			body.auto_size = params.positionSide === "LONG" ? "close_long" : "close_short";
		}
	}
	return {
		exchange: "gate",
		endpointPath: "/api/v4/futures/usdt/orders",
		side,
		positionSide: params.positionSide,
		clientOrderId: cleanClientId,
		wireClientOrderId: wireClientId,
		body,
	};
}

// ============================================================================
// INJECTABLE TRANSPORT INTERFACE (SUPPORTS OFFLINE FAULT INJECTION & TESTNET)
// ============================================================================

export type TransportOrderSubmitResult =
	| {
		kind: "ACKED_OR_FILLED";
		exchangeOrderId: string;
		status: "ACKED" | "PARTIALLY_FILLED" | "FILLED" | "CANCELLED_VERIFIED";
		filledBaseQty: string;
		avgFillPrice: string | null;
		feeUsdt: number;
		fills?: Array<{
			exchangeFillId: string;
			fillBaseQty: string;
			fillPrice: string;
			feeUsdt: number;
			fillTimeMs: number;
		}>;
	}
	| {
		kind: "REJECTED_EXPLICIT";
		errorCode: string;
		message: string;
	}
	| {
		kind: "UNKNOWN_OUTCOME";
		reason: "timeout" | "http_503" | "http_429" | "network_error" | "process_crash_simulated";
		errorCode?: string;
		retryAfterMs?: number;
	};

export interface TransportOrderQueryResult {
	/** CRITICAL: `NOT_FOUND` does NOT prove `REJECTED` or zero fill (v2 Section 8.4)! */
	kind: "FOUND" | "NOT_FOUND" | "ERROR";
	exchangeOrderId?: string | null;
	status?: "ACKED" | "PARTIALLY_FILLED" | "FILLED" | "CANCELLED_VERIFIED" | "REJECTED_EXPLICIT" | "UNKNOWN_OUTCOME";
	filledBaseQty?: string;
	avgFillPrice?: string | null;
	feeUsdt?: number;
	fills?: Array<{
		exchangeFillId: string;
		fillBaseQty: string;
		fillPrice: string;
		feeUsdt: number;
		fillTimeMs: number;
	}>;
	errorCode?: string;
}

export interface TransportAccountStateSnapshot {
	/** Legacy snapshots without an account identifier are insufficient for final settlement. */
	accountKey?: string;
	exchange: ArbVenue;
	network: ArbNetworkKind;
	observedAt: number;
	positions: Array<{
		contractId: string;
		positionSide: "LONG" | "SHORT";
		baseQty: string;
		entryPrice: string | null;
		markPrice: string | null;
		liquidationPrice: string | null;
		unrealizedPnlUsdt: number;
	}>;
	openOrderIds: string[];
	openConditionalOrderIds: string[];
	/** Raw venue risk metrics (direction preserved per exchange!) */
	riskMetrics: {
		availableBalanceUsdt: number;
		equityUsdt: number;
		maintenanceMarginUsdt: number;
		/** Binance/Gate: maintenance / marginBalance (%) higher=riskier; OKX: mgnRatio = adjEq / mmr lower=riskier! */
		rawMarginMetric: number | null;
		rawMarginMetricName: "marginRatioPct" | "mgnRatio" | "mmrPct";
		rawDirection: "higher_is_riskier" | "lower_is_riskier";
	};
}

export interface TransportHistoryRequest {
	exchange: ArbVenue;
	network: ArbNetworkKind;
	accountKey: string;
	contractId: string;
	sinceMs: number;
	throughMs: number;
}

/** Inclusive window actually covered by the isolated adapter after exhausting pagination.
 * A raw array is provisional and can never be used as proof of complete coverage. */
export interface TransportHistory<T> extends TransportHistoryRequest {
	records: T[];
	complete: boolean;
}

export interface TransportFill {
	exchangeFillId: string;
	exchangeOrderId: string;
	clientOrderId?: string;
	contractId?: string;
	side: "BUY" | "SELL";
	fillBaseQty: string;
	fillPrice: string;
	feeUsdt: number;
	fillTimeMs: number;
}

export interface TransportFundingBill {
	externalBillId: string;
	contractId: string;
	amountUsdt: number;
	fundingTimeMs: number;
}

/**
 * Pure protocol transport injected into `ArbExecutionEngine`.
 * Real testnet/live runner wires dedicated isolated HTTPS clients; unit/fault tests inject deterministic fault simulators.
 */
export interface ArbVenueTransport {
	submitOrder(payload: VenueProtocolPayload, ctx: { network: ArbNetworkKind; accountKey: string }): Promise<TransportOrderSubmitResult>;
	queryOrder(params: {
		signal?: AbortSignal;
		exchange: ArbVenue;
		network: ArbNetworkKind;
		accountKey: string;
		contractId: string;
		clientOrderId: string;
		exchangeOrderId?: string | null;
	}): Promise<TransportOrderQueryResult>;
	cancelOrder(params: {
		exchange: ArbVenue;
		network: ArbNetworkKind;
		accountKey: string;
		contractId: string;
		clientOrderId: string;
		exchangeOrderId?: string | null;
	}): Promise<{ accepted: boolean; alreadyFinal?: boolean; errorCode?: string }>;
	fetchAccountSnapshot(params: {
		exchange: ArbVenue;
		network: ArbNetworkKind;
		accountKey: string;
	}): Promise<TransportAccountStateSnapshot>;
	fetchFills?(params: TransportHistoryRequest): Promise<TransportFill[] | (TransportHistory<TransportFill> & { feesComplete: boolean })>;
	fetchFundingBills?(params: TransportHistoryRequest): Promise<TransportFundingBill[] | (TransportHistory<TransportFundingBill> & { settlementsFinal: boolean })>;
}
