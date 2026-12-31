/**
 * Isolated Arbitrage Execution Service Core Types & Contracts (M2.2b — v2 Section 8).
 *
 * Hard defaults:
 * - Execution mode defaults strictly to `"off"`.
 * - Live caps default strictly to `0` (cannot execute live without explicit operator deployment manifest + limits).
 * - Zero dependency on main trading singletons (`trading.db`, `exchangeClient`, `exchangeRateLimiter`).
 */

import type { ArbVenue, ResidualLimitConfig } from "../services/arbPaper/sizingAligner";

export type ArbExecMode = "off" | "paper" | "testnet" | "live";

/** Dimension 1: Portfolio / hedge pair lifecycle status */
export type ArbPositionStatus =
	| "RESERVED"
	| "OPENING"
	| "RECONCILING_UNKNOWN"
	| "CANCELLED_VERIFIED"
	| "IMBALANCED"
	| "HEDGED_ACTIVE"
	| "REDUCING"
	| "CLOSING"
	| "FLAT_PENDING_ACCOUNTING"
	| "CLOSED_RECONCILED";

/** Dimension 2: Single-leg order lifecycle status (NOT_FOUND !== REJECTED_EXPLICIT) */
export type ArbLegOrderStatus =
	| "INTENT_CREATED"
	| "SEND_STARTED"
	| "ACKED"
	| "PARTIALLY_FILLED"
	| "FILLED"
	| "CANCEL_PENDING"
	| "CANCELLED_VERIFIED"
	| "REJECTED_EXPLICIT"
	| "UNKNOWN_OUTCOME";

/** Dimension 3: Account admission status */
export type ArbAccountAdmissionStatus =
	| "UNVERIFIED"
	| "ADMITTED"
	| "RESTRICTED_NO_NEW_RISK"
	| "HALTED";

/** Dimension 4: Financial accounting / settlement status */
export type ArbAccountingStatus =
	| "NOT_STARTED"
	| "ACTIVE"
	| "PENDING_LATE_FILLS"
	| "CONFLICT_REVIEW_REQUIRED"
	| "RECONCILED";

export type ArbHighRiskAction =
	| "open"
	| "reduce"
	| "close"
	| "halt"
	| "recovery_confirm"
	| "binding_save"
	| "conflict_resolve";

/** Distinct verbatim Chinese confirmation phrases per high-risk action (UI guardrail; never replaces backend step-up auth). */
export const ARB_CONFIRM_PHRASES: Record<ArbHighRiskAction, string> = {
	open: "确认隔离套利开仓",
	reduce: "确认套利超额减险",
	close: "确认套利全额平仓",
	halt: "确认冻结套利新增风险",
	recovery_confirm: "确认完成核账并解除熔断",
	binding_save: "确认保存隔离账户绑定",
	conflict_resolve: "确认人工复核账单冲突",
};

export type ArbNetworkKind = "testnet" | "mainnet";

/** Canonical identity key: `venue:network:tradingUid:marginDomain` */
export type AccountIdentityKey = `${ArbVenue}:${ArbNetworkKind}:${string}:${string}`;

export interface ArbAccountProofInput {
	exchange: ArbVenue;
	network: ArbNetworkKind;
	accountAlias: string;
	/** SHA-256 hex fingerprint of the API key (raw key/secret NEVER stored in DB or returned by API). */
	keyFingerprint: string;
	tradingUid: string;
	mainUid?: string | null;
	marginDomain: string;
	endpointUrl: string;
	isSimulatedHeader?: boolean;
	/** Verified permissions snapshot */
	permissions: {
		futuresTrade: boolean;
		readOnly: boolean;
		enableWithdrawals: boolean;
		enableInternalTransfer: boolean;
	};
	/** Account mode verification */
	positionMode: "hedge" | "oneway" | "unknown";
	marginMode: "cross" | "isolated" | "portfolio" | "unknown";
	/** OKX collateral guarantee check or Binance/Gate subaccount isolation proof */
	sharesCollateralWithMain: boolean;
	/** Optional offline HMAC-signed manifest binding (required for live when exchange omits futures UID) */
	signedOfflineManifest?: {
		mainUid: string;
		subUid: string;
		keyFingerprint: string;
		issuedAt: number;
		expiresAt: number;
		signatureHex: string;
	} | null;
	proofSource: "exchange_api" | "offline_signed_manifest" | "testnet_endpoint_check";
	credentialGeneration: number;
	verifiedAt: number;
	proofTtlMs?: number;
}

export interface ArbAccountBindingRecord {
	bindingId: string;
	environment: ArbExecMode;
	exchange: ArbVenue;
	network: ArbNetworkKind;
	accountAlias: string;
	identityKey: AccountIdentityKey;
	keyFingerprint: string;
	tradingUid: string;
	mainUid: string | null;
	marginDomain: string;
	credentialGeneration: number;
	proofSource: string;
	verifiedAt: number;
	expiresAt: number;
	admissionStatus: ArbAccountAdmissionStatus;
	admissionReasons: string[];
	updatedAt: string;
}

/** Main system registered identity descriptors (redacted: NEVER carries raw secrets). */
export interface MainAccountIdentityDescriptor {
	exchange: ArbVenue;
	network: ArbNetworkKind;
	keyFingerprint: string;
	tradingUid?: string | null;
	marginDomain?: string | null;
	mainUid?: string | null;
}

export interface ArbRiskLimitsConfig {
	/** Max notional per single leg in USDT. Defaults to 0 in `live` mode! */
	maxNotionalPerLegUsdt: number;
	/** Max total active/in-flight hedge positions. Defaults to 0 in `live` mode! */
	maxActivePositions: number;
	/** Max daily realized + unrealized loss before automatic halt. Defaults to 0 in `live` mode! */
	maxDailyLossUsdt: number;
	/** Unified residual limits shared with M2.2a aligner */
	residualLimits: ResidualLimitConfig;
	/** Maximum allowed quote age for preview & submit (stricter than board research TTL) */
	maxQuoteAgeMs: number;
	/** One-time plan TTL in ms (default 15_000) */
	planTtlMs: number;
}

export function defaultRiskLimitsForMode(mode: ArbExecMode): ArbRiskLimitsConfig {
	if (mode === "testnet") {
		return {
			maxNotionalPerLegUsdt: 500,
			maxActivePositions: 2,
			maxDailyLossUsdt: 50,
			residualLimits: { maxRelativeResidualPct: 1.0, maxAbsoluteResidualUsdt: 25 },
			maxQuoteAgeMs: 5_000,
			planTtlMs: 15_000,
		};
	}
	// Both `off`, `paper`, and `live` start with ZERO live risk authority unless explicitly authorized!
	return {
		maxNotionalPerLegUsdt: 0,
		maxActivePositions: 0,
		maxDailyLossUsdt: 0,
		residualLimits: { maxRelativeResidualPct: 1.0, maxAbsoluteResidualUsdt: 25 },
		maxQuoteAgeMs: 5_000,
		planTtlMs: 15_000,
	};
}

export type ArbHighLevelIntent = "open" | "reduce" | "close";

export interface ArbLegIntentRecord {
	intentId: string;
	operationId: string;
	positionId: string;
	legRole: "long" | "short";
	intentAction: ArbHighLevelIntent;
	exchange: ArbVenue;
	network: ArbNetworkKind;
	accountIdentityKey: AccountIdentityKey;
	credentialGeneration: number;
	contractId: string;
	side: "BUY" | "SELL";
	positionSide: "LONG" | "SHORT";
	/** Always IOC with explicit positive protective limit; NEVER GTC or market */
	tif: "ioc";
	protectiveLimitPrice: string;
	requestedNativeQty: string;
	requestedBaseQty: string;
	clientOrderId: string;
	exchangeOrderId: string | null;
	status: ArbLegOrderStatus;
	filledBaseQty: string;
	avgFillPrice: string | null;
	feeUsdt: number;
	lastErrorCode: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface ArbPositionRecord {
	positionId: string;
	environment: ArbExecMode;
	economicSymbol: string;
	longExchange: ArbVenue;
	shortExchange: ArbVenue;
	longAccountKey: AccountIdentityKey;
	shortAccountKey: AccountIdentityKey;
	longContractId: string;
	shortContractId: string;
	version: number;
	positionStatus: ArbPositionStatus;
	accountingStatus: ArbAccountingStatus;
	targetBaseQty: string;
	longConfirmedBaseQty: string;
	shortConfirmedBaseQty: string;
	worstReservedNotionalUsdt: number;
	longWorstInFlightBaseQty: string;
	shortWorstInFlightBaseQty: string;
	realizedFeeUsdt: number;
	realizedFundingUsdt: number;
	dustResidualBaseQty: string;
	planToken: string;
	createdAt: string;
	updatedAt: string;
}

export interface ArbOperationRecord {
	operationId: string;
	environment: ArbExecMode;
	operatorId: string;
	action: ArbHighRiskAction;
	idempotencyKey: string;
	requestFingerprint: string;
	planToken: string | null;
	positionId: string | null;
	status: "ACCEPTED" | "COMPLETED" | "RECONCILING_UNKNOWN" | "FAILED_REJECTED";
	resultJson: Record<string, unknown> | null;
	createdAt: string;
	updatedAt: string;
}

export interface ArbConflictRecord {
	conflictId: string;
	environment: ArbExecMode;
	entityType: "fill" | "funding" | "order";
	exchange: ArbVenue;
	accountKey: string;
	externalId: string;
	existingPayloadJson: string;
	incomingPayloadJson: string;
	status: "open" | "resolved_keep_existing" | "resolved_accept_amendment";
	resolvedBy: string | null;
	resolvedNote: string | null;
	createdAt: string;
	resolvedAt: string | null;
}

export interface ArbHaltState {
	halted: boolean;
	haltId: string | null;
	reason: string | null;
	triggeredBy: string | null;
	triggeredAt: string | null;
	/** Even while halted, operator de-risking & reconciliation ALWAYS remain permitted. */
	allowsNewRisk: boolean;
	allowsDeRiskAndReconcile: true;
}

export interface ArbPrivateStreamEvent {
	eventId: string;
	exchange: ArbVenue;
	network: ArbNetworkKind;
	accountKey: AccountIdentityKey;
	sequence: number;
	eventTimeMs: number;
	receivedAtMs: number;
	category: "order" | "fill" | "position" | "balance" | "adl" | "liquidation" | "manual_trade";
	contractId?: string;
	clientOrderId?: string;
	exchangeOrderId?: string;
	exchangeFillId?: string;
	side?: "BUY" | "SELL";
	positionSide?: "LONG" | "SHORT";
	fillBaseQty?: string;
	fillPrice?: string;
	feeUsdt?: number;
	positionBaseQtyAfter?: string;
	orderStatus?: ArbLegOrderStatus;
}
