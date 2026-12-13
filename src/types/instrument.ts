export type AssetClass =
	| "crypto_perp"
	| "tokenized_equity_spot"
	| "tokenized_equity_derivative";

export type TradingMode = "perp" | "spot" | "derivative";

export type ComplianceStatus =
	| "tradable"
	| "halted"
	| "restricted"
	| "unknown";

export interface Instrument {
	id: string;
	assetClass: AssetClass;
	symbol: string;
	underlyingSymbol?: string;
	venue: string;
	quoteAsset: string;
	tradingMode: TradingMode;
	allowShort: boolean;
	maxLeverage: number;
	multiplier?: number;
	complianceStatus: ComplianceStatus;
	provider?: string;
	raw?: Record<string, unknown>;
	updatedAt?: string;
}

export interface TokenizedEquityQuote {
	symbol: string;
	instrumentId: string;
	price: number;
	quoteAsset: string;
	multiplier: number;
	provider: string;
	venue: string;
	timestamp: string;
	raw?: Record<string, unknown>;
}

export interface TokenizedEquityProofOfReserves {
	symbol: string;
	timestamp?: string;
	sharesHeld?: number;
	circulatingSupply?: number;
	reserveRatio?: number;
	status: "ok" | "missing" | "stale" | "under_reserved" | "unknown";
	raw?: Record<string, unknown>;
}

export interface TokenizedEquityReferencePrice {
	underlyingSymbol: string;
	price: number;
	currency: string;
	provider: string;
	marketSession: "open" | "closed" | "delayed" | "unknown";
	stale: boolean;
	timestamp: string;
	ageMinutes?: number;
	raw?: Record<string, unknown>;
}

export interface TokenizedEquitySystemStatus {
	symbol: string;
	status: "ok" | "halted" | "restricted" | "unknown";
	tradingHalted?: boolean;
	reason?: string;
	timestamp: string;
	raw?: Record<string, unknown>;
}

export interface TokenizedEquityHealth {
	symbol: string;
	underlyingSymbol: string;
	quote?: TokenizedEquityQuote;
	proof?: TokenizedEquityProofOfReserves;
	reference?: TokenizedEquityReferencePrice;
	systemStatus?: TokenizedEquitySystemStatus;
	xStockComparablePrice?: number;
	priceDeviationPct?: number;
	referenceAgeMinutes?: number;
	proofAgeHours?: number;
	allowedForAutoPaper: boolean;
	reasons: string[];
	warnings: string[];
	updatedAt: string;
}

export interface TokenizedEquityAutoPolicy {
	enabled: boolean;
	minGrade: "S" | "A" | "B" | "C";
	positionPct: number;
	maxOrderUsdt: number;
	cooldownMinutes: number;
	watchlist: string[];
	referenceProvider: string;
	referenceMaxAgeMinutes: number;
	syncEnabled: boolean;
	syncIntervalMs: number;
}

export interface TokenizedEquityRebalanceTarget {
	symbol: string;
	targetPct: number;
}

export interface TokenizedEquityRebalanceSuggestion {
	symbol: string;
	action: "buy" | "sell" | "hold";
	currentPct: number;
	targetPct: number;
	driftPct: number;
	notionalUsdt: number;
	quantityEstimate?: number;
	status: "ok" | "blocked" | "hold";
	reasons: string[];
}

export interface TokenizedEquityRebalancePolicy {
	enabled: boolean;
	mode: "suggest_only";
	targets: TokenizedEquityRebalanceTarget[];
	driftPct: number;
	minTradeUsdt: number;
	maxSuggestionUsdt: number;
	maxTotalExposurePct: number;
	watchlist: string[];
	warnings: string[];
	reasons: string[];
}

export interface TokenizedEquityRebalancePlan {
	enabled: boolean;
	mode: "suggest_only";
	equityUsdt: number;
	targets: TokenizedEquityRebalanceTarget[];
	suggestions: TokenizedEquityRebalanceSuggestion[];
	warnings: string[];
	reasons: string[];
	generatedAt: string;
}

export interface TokenizedEquityAutoState {
	symbol: string;
	lastSignalId?: string;
	lastAction: string;
	lastReasonCode: string;
	lastReason: string;
	cooldownUntil?: string;
	lastBuyAt?: string;
	lastCheckedAt: string;
	updatedAt: string;
	metadata?: Record<string, unknown>;
}

export interface TokenizedEquityExitPolicy {
	enabled: boolean;
	takeProfitPct: number;
	stopLossPct: number;
	maxHoldHours: number;
	maxPriceDeviationPct: number;
}

export interface TokenizedEquityExitSuggestion {
	symbol: string;
	action: "sell" | "hold";
	currentPct: number;
	notionalUsdt: number;
	quantityEstimate?: number;
	status: "ok" | "blocked" | "hold";
	reasons: string[];
	holdHours?: number;
	unrealizedPnlPct?: number;
}

export interface TokenizedEquityExitPlan {
	enabled: boolean;
	equityUsdt: number;
	policy: TokenizedEquityExitPolicy;
	suggestions: TokenizedEquityExitSuggestion[];
	warnings: string[];
	reasons: string[];
	generatedAt: string;
}

export interface TokenizedEquityPerformanceItem {
	symbol: string;
	source: string;
	strategy: string;
	openCount: number;
	closeCount: number;
	winCount: number;
	winRate: number;
	realizedPnl: number;
	unrealizedPnl: number;
	fees: number;
	averageHoldingHours?: number;
}
