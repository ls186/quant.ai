import type { ExchangeCapabilities, SupportedExchange } from "../exchangeCapabilities";

export type MarketBoardExchange = SupportedExchange;
export type MarketBoardScope = MarketBoardExchange | "cross";

export type SingleBoardCategory =
	| "gainers"
	| "losers"
	| "volume"
	| "funding_high"
	| "funding_low"
	| "funding_abs"
	| "volatility"
	| "spread"
	| "momentum_5m"
	| "oi"
	| "new_listing"
	| "us_equity";

export type CrossBoardCategory = "cross_arb" | "cross_spread";

export type BoardCategory = SingleBoardCategory | CrossBoardCategory;

export type BoardViewMode = "raw" | "curated";

export type CuratedQualityTier = "review_ready" | "screened_only" | "excluded";

export interface DiscreteFundingEvent {
	leg: "long" | "short";
	settlementTimeMs: number;
	notionalUsdt: number;
	rate: number;
}

export interface CrossScenarioAccountingInput {
	longEntryPrice: number;
	shortEntryPrice: number;
	longExitPrice: number;
	shortExitPrice: number;
	longQty: number;
	shortQty?: number;
	feeBpsPerLeg: number;
	entryTimeMs: number;
	exitTimeMs: number;
	fundingEvents: DiscreteFundingEvent[];
	extraSlippageUsdt?: number;
}

export interface CrossScenarioAccountingResult {
	entrySpreadBps: number;
	pricePnlUsdt: number;
	totalFeeUsdt: number;
	fundingCashflowUsdt: number;
	includedFundingEvents: number;
	excludedFutureFundingEvents: number;
	maxCumulativeAdvanceUsdt: number;
	netPnlUsdt: number;
	netReturnOnSingleLegNotionalBps: number | null;
	netReturnOnDualLegNotionalBps: number | null;
	discreteBreakEvenEventIndex: number | null;
	breakEvenLabel: string;
}

export interface CuratedAlternateDirection {
	candidateKey: string;
	selectionId?: string;
	longExchange: MarketBoardExchange;
	shortExchange: MarketBoardExchange;
	tier: CuratedQualityTier;
	entryPriceSpreadBps: number | null;
	dailyFundingSpreadPct: number | null;
	annualizedSpreadPct: number | null;
	nextWindowFundingBps: number | null;
	minLegVolume24h: number;
	gateFailures: string[];
}

export interface CuratedMeta {
	ruleVersion: string;
	tier: CuratedQualityTier;
	depthStage: "orderbook_screen_only" | "insufficient_quote";
	gateFailures: string[];
	/** At most 3 primary ranking drivers. */
	topDrivers: string[];
	/** Single largest uncertainty for transparent review. */
	primaryUncertainty: string;
	quoteAgeMs: number;
	fundingAgeMs?: number | null;
	nextWindowFundingBps?: number | null;
	/** Sensitivity only. Assumes the current forecast repeats for the entire window. */
	continuationFundingBps?: number | null;
	nextWindowConvergenceNetBps?: number | null;
	nextWindowFlatNetBps?: number | null;
	nextWindowWidenNetBps?: number | null;
	maxAdvanceFundingBps?: number | null;
	breakEvenStatus?: string;
	alternateDirections?: CuratedAlternateDirection[];
}
export type BoardRowTag =
	| "new_listing"
	| "high_funding"
	| "negative_funding"
	| "high_volatility"
	| "tight_spread"
	| "held"
	| "us_equity"
	| "settlement_mismatch";

export interface InstrumentRef {
	venue: MarketBoardExchange;
	network: "mainnet" | "testnet";
	assetClass: "crypto_perp" | "us_equity";
	nativeInstrumentId: string;
	underlyingId: string;
	settleCcy: "USDT";
	type: "linear_perp";
	contractVersion: string;
	unitScale: number;
}

export type SelectionResolveStatus =
	| "unchanged"
	| "updated"
	| "no_longer_matches"
	| "unavailable"
	| "superseded"
	| "selection_expired"
	| "legacy_reselect_required";

export interface SelectionSnapshotSummary {
	symbol: string;
	scope: MarketBoardScope;
	board: BoardCategory;
	assetClass: "crypto_perp" | "us_equity";
	exchange?: MarketBoardExchange;
	longExchange?: MarketBoardExchange;
	shortExchange?: MarketBoardExchange;
	price?: number | null;
	entryPriceSpreadBps?: number | null;
	maxPriceSpreadBps?: number | null;
	dailyFundingSpreadPct?: number | null;
	annualizedSpreadPct?: number | null;
	fundingRate?: number | null;
	fundingAnnualizedPct?: number | null;
	minLegVolume24h?: number | null;
	quoteVolume24h?: number | null;
	openInterestBase?: number | null;
	openInterestUsd?: number | null;
	oiAt?: number;
	oiWindowStartAt?: number | null;
	oiChange15mPct?: number | null;
	oiBaseChange15mPct?: number | null;
	spreadBps?: number | null;
	liquidityGrade?: "A" | "B" | "C";
	settlementMismatch?: boolean;
	observedAt: number;
	rank?: number;
}

export interface SelectionRecord {
	selectionId: string;
	candidateKey: string;
	scope: MarketBoardScope;
	board: BoardCategory;
	assetClass: "crypto_perp" | "us_equity";
	symbol: string;
	filterHash: string;
	rank: number;
	selectedAt: number;
	observedAt: number;
	instrumentRef?: InstrumentRef;
	longInstrumentRef?: InstrumentRef;
	shortInstrumentRef?: InstrumentRef;
	summary: SelectionSnapshotSummary;
}

export interface SelectedVsAnalyzedDiff {
	selectionId: string;
	candidateKey: string;
	status: SelectionResolveStatus;
	reasonCode?: string;
	selectedAt: number;
	analyzedAt: number;
	longExchange?: MarketBoardExchange;
	shortExchange?: MarketBoardExchange;
	selectedPrice?: number | null;
	analyzedPrice?: number | null;
	selectedEntrySpreadBps?: number | null;
	analyzedEntrySpreadBps?: number | null;
	selectedAnnualizedSpreadPct?: number | null;
	analyzedAnnualizedSpreadPct?: number | null;
	fundingDirectionFlipped?: boolean;
	priceDirectionFlipped?: boolean;
}

export interface SelectionResolveItem {
	inputId: string;
	selectionId: string | null;
	candidateKey: string | null;
	symbol: string | null;
	status: SelectionResolveStatus;
	reasonCode: string;
	reason: string;
	original: SelectionSnapshotSummary | null;
	current: SelectionSnapshotSummary | null;
	alternateCandidate?: {
		selectionId: string;
		candidateKey: string;
		summary: SelectionSnapshotSummary;
	} | null;
}

export interface SelectionResolveRequest {
	selectionIds?: string[];
	legacySymbols?: string[];
	scope?: MarketBoardScope;
	board?: BoardCategory;
	assetClass?: "crypto_perp" | "us_equity";
}

export interface SelectionResolveResponse {
	requestId: string;
	contractVersion: number;
	asOf: number;
	items: SelectionResolveItem[];
}

export interface MarketBoardRow {
	/** Exchange event time, separate from the HTTP refresh time. */
	bookAt?: number;
	fundingAt?: number;
	candidateKey?: string;
	selectionId?: string;
	instrumentRef?: InstrumentRef;

	symbol: string;
	contract: string;
	exchange: MarketBoardExchange;
	assetClass: "crypto_perp" | "us_equity";
	price: number;
	bid: number | null;
	ask: number | null;
	spreadBps: number | null;
	priceChange5m: number | null;
	priceChange15m: number | null;
	priceChange1h: number | null;
	priceChange24h: number;
	quoteVolume24h: number;
	quoteVolumeIsEstimate: boolean;
	high24h: number | null;
	low24h: number | null;
	amplitude24hPct: number | null;
	rangePos24h: number | null;
	fundingRate: number | null;
	fundingIntervalHours: number;
	fundingDailyPct: number | null;
	fundingAnnualizedPct: number | null;
	nextFundingTimeMs: number | null;
	markPrice: number | null;
	indexPrice: number | null;
	basisBps: number | null;
	openInterestBase?: number | null;
	openInterestUsd: number | null;
	/** Actual OI sample times, independent of quote updates. */
	oiAt?: number | null;
	oiWindowStartAt?: number | null;
	/** USD notional change used by the original formula field. */
	oiChange15mPct: number | null;
	/** Quantity change in units of instrumentRef.underlyingId. */
	oiBaseChange15mPct?: number | null;
	freshness?: {
		quote: "live" | "delayed" | "stale" | "unavailable";
		book: "live" | "delayed" | "stale" | "unavailable";
		funding: "live" | "delayed" | "stale" | "unavailable";
		quoteAgeMs: number | null;
	};
	listedAtMs: number | null;
	listedDays: number | null;
	sparkline: number[];
	tags: BoardRowTag[];
	sectorLabel?: string;
	quantStrategy?: string | null;
	quantScore?: number | null;
	observedAt: number;
	curated?: CuratedMeta;
}

export interface CrossVenueLegQuote {
	exchange: MarketBoardExchange;
	observedAt?: number;
	bookAt?: number;
	fundingAt?: number;
	price: number;
	bid: number | null;
	ask: number | null;
	spreadBps: number | null;
	fundingRate: number | null;
	fundingIntervalHours: number;
	dailyFundingPct: number | null;
	annualizedFundingPct: number | null;
	nextFundingTimeMs: number | null;
	quoteVolume24h: number;
	openInterestUsd: number | null;
	basisBps: number | null;
}

export interface CrossExchangeArbRow {
	candidateKey?: string;
	selectionId?: string;
	board?: CrossBoardCategory;
	longInstrumentRef?: InstrumentRef;
	shortInstrumentRef?: InstrumentRef;
	symbol: string;
	exchangesCount: number;
	venues: Partial<Record<MarketBoardExchange, CrossVenueLegQuote>>;
	/** Funding board uses daily rate, spread board uses last trade price. */
	longExchange: MarketBoardExchange;
	shortExchange: MarketBoardExchange;
	longFundingRate: number | null;
	shortFundingRate: number | null;
	longIntervalHours: number;
	shortIntervalHours: number;
	/** Normalized daily funding spread in percentage points (e.g. 0.12 means +0.12%/day). */
	dailyFundingSpreadPct: number | null;
	/** Normalized annualized APR in percentage points (dailyFundingSpreadPct * 365). */
	annualizedSpreadPct: number | null;
	/** Executable entry price edge in bps: (shortBid - longAsk) / mid * 10000. Positive = favorable entry basis. */
	entryPriceSpreadBps: number | null;
	/** Absolute last-price gap of the selected, eligible pair. */
	maxPriceSpreadBps: number;
	highestPriceExchange: MarketBoardExchange;
	lowestPriceExchange: MarketBoardExchange;
	/** Signed entry edge, half-spread exit at convergence, and 12 bps assumed fees, floored at zero. */
	estimatedRoundTripCostBps: number;
	/** Days of normalized funding spread needed to recover round-trip friction cost. */
	breakEvenDays: number | null;
	minLegVolume24h: number;
	liquidityGrade: "A" | "B" | "C";
	settlementMismatch: boolean;
	arbScore: number | null;
	tags: BoardRowTag[];
	observedAt: number;
	curated?: CuratedMeta;
}

export interface VenueFeedHealth {
	/** Safe, localized by the UI. Never forward transport error messages. */
	issue?: "local_quota" | "spare_wait" | "upstream_limit" | "expired_quotes" | "unavailable";
	exchange: MarketBoardExchange;
	ok: boolean;
	stale: boolean;
	coolingDown: boolean;
	symbolCount: number;
	fetchedAt: number | null;
	fundingFetchedAt: number | null;
	oiFetchedAt: number | null;
	/** Last normalized crypto snapshot. The top-N sampler has a separate pool. */
	oiCoverage?: {
		at: number;
		denominatorCount: number;
		currentUsdCount: number;
		currentBaseCount: number;
		usdChange15mCount: number;
		baseChange15mCount: number;
	};
	error: string | null;
}

export interface MarketBoardQuery {
	scope: MarketBoardScope;
	board: BoardCategory;
	viewMode?: BoardViewMode;
	query?: string;
	minVolume24h?: number;
	maxSpreadBps?: number;
	excludeStablecoins?: boolean;
	limit?: number;
	sortBy?: string;
	sortDir?: "asc" | "desc";
	onlyPositiveArb?: boolean;
	formulaMode?: "field" | "weighted_template" | "expression";
	weightedTemplateId?: string;
	expression?: string;
	missingPolicy?: "exclude" | "bottom";
}

export interface MarketBoardSnapshotResponse {
	observedAt?: number;

	scope: MarketBoardScope;
	board: BoardCategory;
	viewMode?: BoardViewMode;
	curatedRuleVersion?: string;
	activeExchange: MarketBoardExchange;
	generatedAt: number;
	totalMatched: number;
	rows: MarketBoardRow[];
	crossRows: CrossExchangeArbRow[];
	venueHealth: Record<MarketBoardExchange, VenueFeedHealth>;
	capabilities: Record<MarketBoardExchange, ExchangeCapabilities>;
	degradedNotice?: string;
}

export interface MarketBoardPreset {
	id: string;
	name: string;
	schemaVersion?: number;
	revision?: number;
	scope: MarketBoardScope;
	board: BoardCategory;
	minVolume24h: number;
	maxSpreadBps: number | null;
	excludeStablecoins: boolean;
	limit: number;
	sortBy?: string;
	sortDir?: "asc" | "desc";
	formulaMode?: "field" | "weighted_template" | "expression";
	weightedTemplateId?: string | null;
	expression?: string | null;
	missingPolicy?: "exclude" | "bottom";
	createdAt: string;
	updatedAt?: string;
}

export type PortfolioAiAnalysisMode = "rank" | "pair" | "parity" | "funding" | "cross_arb";

export interface PortfolioAiAnalysisRequest {
	assetClass?: "crypto_perp" | "us_equity";
	symbols: string[];
	selectionIds?: string[];
	manifestVersion?: number;
	principalKey?: string;
	scope: MarketBoardScope;
	mode: PortfolioAiAnalysisMode;
	includeHoldings?: boolean;
	includeMacro?: boolean;
	customFocus?: string;
	forceRefresh?: boolean;
}

export type LlmFallbackReasonCode =
	| "insufficient_samples"
	| "budget_exceeded"
	| "quote_expired"
	| "llm_timeout"
	| "llm_unavailable"
	| "json_parse_error"
	| "schema_mismatch"
	| "evidence_mismatch"
	| "legs_mismatch"
	| "user_cancelled"
	| "save_failed"
	| "model_not_configured"
	| "provider_cooldown"
	| "quant_only_requested";

export type LlmFallbackStage = "precheck" | "provider" | "parse" | "validate" | "persist" | "quant_only";

export interface QuantCoverageSummary {
	total: number;
	complete: number;
	missingSymbols: Array<{ symbol: string; missingFields: string[] }>;
	affectedMetrics: string[];
	canRunLlm: boolean;
	blockingReasons: string[];
}

export interface QuantSymbolFeaturePack {
	observedAt: number | null;
	assetClass: MarketBoardRow["assetClass"];
	fundingSamples: number;
	candidateKey?: string;
	selectionId?: string;
	selectionStatus?: SelectionResolveStatus;
	selectionReasonCode?: string;
	selectedVsAnalyzed?: SelectedVsAnalyzedDiff | null;
	instrumentRef?: InstrumentRef;
	longInstrumentRef?: InstrumentRef;
	shortInstrumentRef?: InstrumentRef;
	candleSourceVenue?: MarketBoardExchange | null;
	candleSourceScope?: "exact_single" | "long_leg_reference_only" | "single_venue_reference" | "unavailable";

	symbol: string;
	exchange: MarketBoardExchange;
	price: number | null;
	priceChange24h: number | null;
	priceChange1h: number | null;
	priceChange5m: number | null;
	quoteVolume24h: number | null;
	spreadBps: number | null;
	fundingRate: number | null;
	fundingIntervalHours: number;
	fundingAnnualizedPct: number | null;
	fundingCrowdingZ: number | null;
	fundingMeanPerSettlement: number | null;
	openInterestUsd: number | null;
	rsi4h: number | null;
	rangePos10d: number | null;
	atr14hPct: number | null;
	/** Hourly sample deviation of half the long-minus-short log return, in percent. */
	pairVolatility72hPct?: number | null;
	volatilityParityWeightPct: number;
	vpPosition: string | null;
	flowBias: string | null;
	crossArbSummary: {
		longExchange: MarketBoardExchange;
		shortExchange: MarketBoardExchange;
		annualizedSpreadPct: number | null;
		breakEvenDays: number | null;
		entryPriceSpreadBps: number | null;
		settlementMismatch: boolean;
	} | null;
	evidenceId: string;
}

export interface CorrelationMatrixPayload {
	hours: number;
	threshold: number;
	symbols: string[];
	matrix: Array<Array<number | null>>;
	highCorrelationPairs: Array<{ a: string; b: string; correlation: number }>;
	clusters: string[][];
}

export interface HoldingOverlapItem {
	candidateSymbol: string;
	heldSymbol: string;
	heldSide: "long" | "short";
	correlation72h: number | null;
	highOverlap: boolean;
	candidateDirection?: "long" | "short" | "neutral";
	signedOverlap?: number | null;
}

export interface DeterministicPortfolioQuantReport {
	snapshotId: string;
	observedAt: number;
	scope: MarketBoardScope;
	activeExchange: MarketBoardExchange;
	mode: PortfolioAiAnalysisMode;
	symbols: string[];
	features: QuantSymbolFeaturePack[];
	correlation: CorrelationMatrixPayload;
	holdingsOverlap: {
		checked: boolean;
		coverage: "off" | "complete" | "partial" | "unavailable";
		activeHoldingsCount: number;
		overlaps: HoldingOverlapItem[];
		warningCount: number;
	};
	macroContext: {
		optionsSummary: string | null;
		newsSummary: string | null;
		newsDirection: string | null;
	};
	evidenceIds: string[];
	quantCoverage?: QuantCoverageSummary;
	selectionAudit?: {
		manifestVersion: number;
		legacyReselected: boolean;
		items: SelectionResolveItem[];
	};
}

export interface AiPortfolioAllocationItem {
	symbol: string;
	role: "core_long" | "core_short" | "hedge_long" | "hedge_short" | "watch" | "avoid";
	suggestedWeightPct: number;
	executionStyle: "gtx" | "ioc_protected" | "wait" | "avoid";
	rationale: string;
	keyLevelNote: string;
	venueHint?: string;
}

export interface AiPortfolioPairIdea {
	longSymbol: string;
	shortSymbol: string;
	longVenue?: string;
	shortVenue?: string;
	thesis: string;
	riskNote: string;
}

export interface AiPortfolioSynthesis {
	stance: "bullish" | "bearish" | "neutral" | "cautious" | "market_neutral";
	headline: string;
	summary: string;
	riskAlerts: string[];
	allocations: AiPortfolioAllocationItem[];
	pairIdeas: AiPortfolioPairIdea[];
	evidenceIds: string[];
	quantCoverage?: QuantCoverageSummary;
	selectionAudit?: {
		manifestVersion: number;
		legacyReselected: boolean;
		items: SelectionResolveItem[];
	};
}

export interface PortfolioAiAnalysisReport {
	id: string;
	createdAt: string;
	scope: MarketBoardScope;
	activeExchange: MarketBoardExchange;
	mode: PortfolioAiAnalysisMode;
	symbols: string[];
	quant: DeterministicPortfolioQuantReport;
	ai: AiPortfolioSynthesis | null;
	llmStatus: "ok" | "fallback_quant_only";
	llmFallbackReason?: string;
	llmFallbackCode?: LlmFallbackReasonCode;
	llmFallbackStage?: LlmFallbackStage;
	/** Older saved reports have no diagnostic fields. Cache hits never call the model. */
	llmSchemaVersion?: number;
	llmAttempted?: boolean;
	llmFinishReason?: "stop" | "length" | "content-filter" | "tool-calls" | "error" | "other" | "unknown";
	/** A valid all-watch report has zero positive weights. Omitted for rejected output. */
	llmWeightedSymbolCount?: number;
	/** First failed schema field or semantic check. Never contains raw model text. */
	llmValidationIssue?: { path: string; code: string };
	llmBilledInvalid?: boolean;
	storageFailed?: boolean;
	model: string | null;
	durationMs: number;
	usage: { inputTokens: number | null; outputTokens: number | null } | null;
	cached: boolean;
	disclaimer: string;
	principalKey?: string;
}

export type WatchAlertMetric =
	| "price"
	| "priceChange24h"
	| "spreadBps"
	| "fundingAnnualizedPct"
	| "entryPriceSpreadBps"
	| "annualizedSpreadPct";

export type WatchAlertOperator = "gte" | "lte";

export type WatchAlertRuntimeState = "idle" | "dwelling" | "triggered" | "invalidated";

export interface WatchAlertCondition {
	metric: WatchAlertMetric;
	operator: WatchAlertOperator;
	threshold: number;
	hysteresis: number;
	minDwellSec: number;
	cooldownSec: number;
}

export interface WatchAlertStateSnapshot {
	status: WatchAlertRuntimeState;
	dwellStartedAt: number | null;
	lastSampleAt: number | null;
	lastTriggeredAt: number | null;
	lastMetricValue: number | null;
	invalidReason: string | null;
	triggerCount: number;
}

export interface BoardWatchlistItem {
	id: string;
	candidateKey: string;
	symbol: string;
	scope: MarketBoardScope;
	board: BoardCategory;
	assetClass: "crypto_perp" | "us_equity";
	longExchange?: MarketBoardExchange | null;
	shortExchange?: MarketBoardExchange | null;
	ruleVersion: string;
	condition: WatchAlertCondition | null;
	enabled: boolean;
	runtime: WatchAlertStateSnapshot;
	notes: string;
	createdAt: string;
	updatedAt: string;
}

export interface BoardAlertEvent {
	id: string;
	watchlistId: string;
	candidateKey: string;
	symbol: string;
	ruleVersion: string;
	direction: WatchAlertOperator;
	metric: WatchAlertMetric;
	metricValue: number;
	thresholdValue: number;
	status: "active" | "reviewed" | "invalidated";
	triggeredAt: string;
	reviewedAt: string | null;
	reviewNote: string | null;
}

export interface BoardResearchManifestCandidate {
	symbol: string;
	candidateKey: string;
	selectionId: string | null;
	scope: MarketBoardScope;
	board: BoardCategory;
	assetClass: "crypto_perp" | "us_equity";
	exchange?: MarketBoardExchange | null;
	longExchange?: MarketBoardExchange | null;
	shortExchange?: MarketBoardExchange | null;
	role?: string | null;
	weightPct?: number | null;
	observedAt: number | null;
	/** Newest entry quote timestamp. observedAt is the oldest across price and executable sides. */
	latestQuoteAt?: number | null;
	nextFundingTimeMs?: number | null;
	fundingIntervalHours?: number | null;
	price?: number | null;
	bid?: number | null;
	ask?: number | null;
	longAsk?: number | null;
	shortBid?: number | null;
	fundingRate?: number | null;
	longFundingRate?: number | null;
	shortFundingRate?: number | null;
	longIntervalHours?: number | null;
	shortIntervalHours?: number | null;
	longNextFundingTimeMs?: number | null;
	shortNextFundingTimeMs?: number | null;
	entryPriceSpreadBps?: number | null;
	annualizedSpreadPct?: number | null;
	curatedTier?: CuratedQualityTier | null;
}

export interface BoardResearchManifest {
	manifestId: string;
	parentManifestId: string | null;
	environment: string;
	scope: MarketBoardScope;
	board: BoardCategory;
	viewMode: BoardViewMode;
	mode: PortfolioAiAnalysisMode | "board_selection";
	assetClass: "crypto_perp" | "us_equity";
	ruleVersion: string;
	algorithmVersion: string;
	modelVersion: string | null;
	reportId: string | null;
	selectedAt: number;
	dataAvailableAt: number;
	quantReadyAt: number | null;
	aiReadyAt: number | null;
	firstTradableAt: number | null;
	candidates: BoardResearchManifestCandidate[];
	comparisonGroup: {
		rawTopSymbols: string[];
		curatedTopSymbols: string[];
		quantOnlyParityWeights?: Record<string, number>;
		aiWeights?: Record<string, number> | null;
	};
	costAssumptions: {
		feeBpsPerLeg: number;
		slippageBps: number;
		referenceNotionalUsdt: number;
		fundingWindowHours: number;
	};
	missingReasons: string[];
	evidenceSummary: {
		observationId?: string | null;
		discoveryBatchId?: string | null;
		discoveryReason?: string | null;
		discoveryAccess?: string | null;
		notes?: string | null;
	};
	immutable: true;
	createdAt: string;
}

export interface BoardResearchObservation {
	observationId: string;
	environment: string;
	scope: MarketBoardScope;
	board: BoardCategory;
	viewMode: BoardViewMode;
	ruleVersion: string;
	bucketMinute: number;
	observedAt: number;
	dataAvailableAt: number;
	candidateCount: number;
	topCandidates: Array<{
		symbol: string;
		candidateKey: string;
		rank: number;
		tier?: CuratedQualityTier;
		price?: number | null;
		entryPriceSpreadBps?: number | null;
		annualizedSpreadPct?: number | null;
	}>;
	gaps: string[];
	createdAt: string;
}

export type BoardResearchRunType = "forward_eval" | "scenario_snapshot" | "historical_replay";

export type HistoricalReplayTierType = "R0" | "R1" | "R2" | "R3";

export interface ForwardEvalOutcomeRow {
	outcomeId: string;
	candidateKey: string;
	symbol: string;
	horizonMin: number;
	evaluationMode: "directed" | "undirected_volatility" | "cross_arb";
	status: "evaluated" | "unobserved" | "untradable";
	reason: string;
	selectedAt: number;
	dataAvailableAt: number;
	quantReadyAt: number | null;
	aiReadyAt: number | null;
	firstTradableAt: number;
	evaluatedAt: number;
	entryPrice: number | null;
	evalPrice: number | null;
	absMoveBps?: number | null;
	grossReturnBps: number | null;
	netReturnBps: number | null;
	netPnlUsdt: number | null;
	fundingCashflowCovered?: boolean;
}

export interface ForwardEvaluationSummary {
	researchRunType: BoardResearchRunType;
	evaluationMode: "directed" | "undirected_volatility" | "cross_arb" | "mixed";
	manifestId: string;
	ruleVersion: string;
	viewMode: BoardViewMode;
	primaryHorizonMin: number;
	clocks: {
		selectedAt: number;
		dataAvailableAt: number;
		quantReadyAt: number | null;
		aiReadyAt: number | null;
		firstTradableAt: number;
		evaluatedAt: number;
		waitDelayMs: number;
	};
	counts: {
		manifestTotal: number;
		activeEvaluatedPool: number;
		excludedByRoleOrWeight: number;
		dedupedMergedEvents: number;
		evaluated: number;
		unobserved: number;
		untradable: number;
		allHorizons: {
			evaluated: number;
			unobserved: number;
			untradable: number;
		};
	};
	weightsAudit: {
		longWeightPct: number;
		shortWeightPct: number;
		grossWeightPct: number;
		netExposurePct: number;
		cashPct: number;
		overAllocated: boolean;
		excludedItems: Array<{ symbol: string; reason: string }>;
	};
	coverageRate: number | null;
	avgNetReturnBps: number | null;
	avgAbsMoveBps: number | null;
	costSensitivity: Array<{
		totalFeeBps: number;
		positiveCount: number;
		totalEvaluated: number;
		meanNetBps: number | null;
	}>;
	pairedComparison: {
		rawTopCount: number;
		curatedTopCount: number;
		rawCuratedOverlap: number;
		hasQuantBaseline: boolean;
		hasAiWeights: boolean;
	};
	biasDisclosures: string[];
	verdict: "pending_verification" | "promising_needs_holdout" | "no_clear_edge";
	outcomes: ForwardEvalOutcomeRow[];
}

export interface BoardResearchRun {
	runId: string;
	manifestId: string;
	researchRunType: BoardResearchRunType;
	environment: string;
	status: "running" | "completed" | "cancelled" | "failed";
	/** Always false: board research runs are strictly read-only and never eligible for live apply. */
	canApplyToLive: false;
	createdAt: string;
	startedAt: string | null;
	completedAt: string | null;
	cancelledAt: string | null;
	params: {
		horizonsMinutes: number[];
		cooldownMinutes: number;
		extraSlippageBps: number;
		replayTier?: HistoricalReplayTierType;
		lookbackDays?: number;
		notionalPerLegUsdt?: number;
		initialBalancePerVenueUsdt?: number;
		stressShockBps?: number;
	};
	result: ForwardEvaluationSummary | null;
	historicalReplay?: unknown | null;
	errorMessage: string | null;
}
