import { getBacktestRunById } from '../backtesting/backtestScheduler';
import { registerBacktestArtifactRoutes } from '../backtesting/backtestArtifactRoutes';
import { compareBacktests } from '../backtesting/backtestComparison';
import { prepareBacktestExperiment } from '../backtesting/backtestScheduler';
import { isTokenizedStockModuleEnabled } from "../config/tokenizedStockModule";
import { ADVANCED_SETTINGS, validateAdvancedValue, validateAdvancedRelations } from "../config/advancedSettings";
import { startTokenizedStockContractLoop, stopTokenizedStockContractLoop } from "../scheduler/tokenizedStockContractLoop";
import { restartTokenizedStockContextScheduler, stopTokenizedStockContextScheduler, getTokenizedStockContextSchedulerStatus } from "../scheduler/tokenizedStockContextScheduler";
import { readAdvancedSettings, saveAdvancedSettings, reloadAdvancedSettings, syncRuntimeBackedAdvancedSettings, AdvancedSettingsConflict } from "../services/advancedSettingsService";
import { createQuantHoldingRoutes } from "./quantHoldingRoutes";
import { getAuthTokenTtlMs } from "../config/auth";
import { DASHBOARD_SETTINGS, validateDashboardSettings } from "../config/dashboardSettings";
import { createEntrySizingRoutes } from "./entrySizingRoutes";
import {createDecisionDispatchRoutes} from './decisionDispatchRoutes';
import { createOperationalReviewRoutes } from "./operationalReviewRoutes";
import { createStrategyWorkbenchRoutes } from './strategyWorkbenchRoutes';
import { createStrategyWorkbench } from '../services/strategyWorkbench';
import { createOperationalReviewService } from "../services/operationalReviewService";
import { readDecisionAuditStatus } from "../utils/tradingDecisionCompletion";
import { getPositionMaxHoldingHours, normalizePositionRiskProfile } from "../utils/positionProfiles";
import { nativeProtectionPrefix } from "../services/nativeProtectionJournal";
import { nativeTakeProfitPrefix } from "../services/nativeTakeProfit";
import { streamSSE } from "hono/streaming";
import { exchangeSyncBus, getBinanceUserDataStreamStatus } from "../services/binanceUserDataStream";
import { isExternalObserveOnlyPosition, isUsEquityExchangeSymbol } from "../services/externalPositionPolicy";
import { buildIdentity, processStartedAt } from "../utils/buildIdentity";
import { positionExitProgress, pendingExitProgress, parseClosePercentage, closeResponse } from "./positionCloseStatus";
import { normalizeExchangeOpenOrders, type NormalizedOpenOrder, type OpenOrderIntentMeta } from "../utils/openOrdersFormat";
import { loadQuantConfig, getQuantSignalStats, quantDb } from "../quant/storage";
import { QuantConfigRevisionConflict, quantConfigRevision } from "../quant/configRevision";
import { saveQuantConfig, saveQuantConfigWithRevision, quantStatus } from "../quant/runtime";
import { quantAiFeedback } from "../quant/aiFeedback";
import { createQuantAuditReader, readIsolatedQuantAudit } from "../quant/auditReader";
import { globalRiskFormMetadata } from "../config/globalRiskForm";
import { validateGlobalRiskUpdate, validateSwingStopConfig, SWING_STOP_CONFIG_KEYS } from "../config/globalRiskValidation";
import { createQuantEventRoutes } from "./quantEventRoutes";
import { quantEnvironment } from "../quant/environment";
import { decisionPerformance } from "../portfolio/performance";
import { decisionSource } from "../portfolio/decisionHistory";
import { getTradableBaseSymbols, shouldIncludeInScannerUniverse } from "../system/tradableUniverse";
import { rankWhitelistSymbols, whitelistMetrics } from "../system/whitelistRanking";
import { quantLeverageLimit } from "../quant/leverage";
import { createQuantResearchRoutes } from "./quantResearchRoutes";
import { createQuantRuleRoutes } from "./quantRuleRoutes";
import { readScannerConnectionSettings, saveScannerConnectionSettings } from "../services/scannerConnectionSettings";
import { evaluateAccountSafetySnapshot } from "../quant/accountSafetyMath";
import { getAccountHalt, effectiveAccountSafetyMode, clearAccountHaltAfterReconciliation, readAccountRiskPolicy, type AccountHalt } from "../services/accountSafety";
import {
	PROTECTED_HALT_RECOVERY_PHRASE,
	clearProtectedAccountHaltAfterManualReconciliation,
	readProtectedHaltRecoveryPreview,
} from "../services/protectedHaltRecovery";
import { AccountReconciliationReadError } from "../services/exchangeReadFailure";
import { getNativeProtectionFailure } from "../services/nativeProtectionFailure";
/**
 * quant.ai - AI 加密货币自动交易系统
 * Copyright (C) 2025 sixi
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

/**
 * API 路由
 */
import { Hono, type Context } from "hono";
import { portfolioCandleStream } from "./portfolioCandleStream";
import { PortfolioCandleHub, chartPeriods } from "../services/portfolioCandleHub";
import { getCookie, setCookie } from "hono/cookie";
import { createLlmTestFetch } from "./llmTestTransport";
import { serveStatic } from "@hono/node-server/serve-static";
import { registerGoogleAuthRoutes } from "./googleAuth";
import { generateText } from "ai";
import { readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import {
	createExchangeClient,
	getExchangeType,
	createExchangeClientForExecutionMode,
	resetExchangeClient,
	type IExchangeClient,
} from "../services/exchangeClient";
import { sharedMarketDataCache } from "../services/SharedMarketDataCache";
import { notifySystemError, sendNotification } from "../services/notificationService";
import { getTelegramHealth } from "../services/telegramHealth";
import { getTelegramCommandServiceStatus } from "../services/telegramCommandService";
import { getDerivativeCacheStats } from "../services/cacheTools";
import { evaluateScannerDataQuality } from "../services/scannerDataQuality";
import {
	closeAllPaperPositions,
	configurePaperTrading,
	getPaperTradingState,
	ensurePaperTradingStorage,
	getTokenizedEquityPaperState,
	getTokenizedEquityRisk,
	resetPaperTrading,
	restartPaperTradingTicker,
	simulatePaperSignal,
	buyTokenizedEquityPaper,
	sellTokenizedEquityPaper,
	updatePaperTradingPrices,
} from "../services/paperTradingService";
import {
	normalizeTokenizedEquitySymbol,
	XStocksClient,
} from "../services/xstocksClient";
import {
	getTokenizedEquityAutoPolicy,
	getTokenizedEquityHealth,
	getTokenizedEquityReference,
	getTokenizedEquitySyncStats,
	getTokenizedEquityWatchlist,
	restartTokenizedEquityDataSync,
	syncTokenizedEquityData,
} from "../services/tokenizedEquityDataSyncService";
import {
	getTokenizedEquityRebalancePolicy,
	getTokenizedEquityRebalancePreview,
} from "../services/tokenizedEquityRebalanceService";
import { getTokenizedEquityAutoStates } from "../services/tokenizedEquityAutoStateService";
import { getTokenizedEquityExitPreview } from "../services/tokenizedEquityExitSuggestionService";
import {
	applyTokenizedEquityPaperSuggestion,
	getTokenizedEquityPerformance,
} from "../services/tokenizedEquityClosedLoopService";
import {
	TOKENIZED_STOCK_LIVE_EXECUTION_PHRASE,
	getTokenizedStockContractSettings,
	isTokenizedStockLiveExecutionAllowed,
	normalizeTokenizedStockContract,
	normalizeTokenizedStockContractConfigPayload,
	settingsToTokenizedStockContractConfigPayload,
} from "../services/tokenizedStockContractConfig";
import {
	getBinanceUsEquityCatalog,
	recommendBinanceUsEquityWatchlist,
} from "../services/tokenizedStockContractUniverse";
import {
	getUsEquityPerformanceSummary,
	getUsEquityPreMarketGateStatus,
	listTokenizedStockCycles,
	listTokenizedStockCyclesPaged,
} from "../services/tokenizedStockPortfolioPlanner";
import { runUsEquityBacktest } from "../services/usEquityBacktestService";
import {
	applyUsEquityBacktestToLive,
	deleteUsEquityBacktestRun,
	diagnoseUsEquityBacktestResult,
	getUsEquityBacktestRun,
	listUsEquityBacktestRuns,
	parsePromptToUsEquityBacktestParams,
	previewUsEquityBacktestApply,
	pruneUsEquityBacktestRuns,
	saveUsEquityBacktestDiagnosis,
	saveUsEquityBacktestRun,
} from "../services/usEquityBacktestLabService";
import {
	getTokenizedStockContextConfig,
	getLatestTokenizedStockContextSnapshot,
	getTokenizedStockContextStatus,
	runTokenizedStockContextScan,
} from "../services/tokenizedStockContextService";
import {
	classifyTokenizedStockSession,
	getSessionRiskProfile,
} from "../services/tokenizedStockContractSession";
import {
	cancelTokenizedStockRestingOrder,
	evaluateTokenizedStockContractRisk,
	executeTokenizedStockContractClose,
	executeTokenizedStockManualOpen,
	executeTokenizedStockPositionAdd,
	getTokenizedStockContractState,
	listTokenizedStockRestingOrders,
	modifyTokenizedStockRestingOrder,
	placeTokenizedStockRestingOrder,
	previewTokenizedStockManualOpen,
	previewTokenizedStockPositionAdd,
	updateTokenizedStockPositionProtection,
	updateTokenizedStockPositionTimeout,
	verifyTokenizedStockPositionProtection,
	type TokenizedStockContractSide,
} from "../services/tokenizedStockContractTradingService";
import { placeLlmRestingLimitOrder } from "../services/restingLimitOrderService";
import {
	cancelAllUnifiedManualOrders,
	cancelUnifiedManualOrder,
	executeCryptoPositionAdd,
	modifyRestingOrderByAdmin,
	previewCryptoPositionAdd,
	reduceCryptoPosition,
	resolveManualTimeoutOverride,
	updateCryptoPositionProtection,
	updateCryptoPositionTimeout,
	verifyCryptoPositionProtection,
} from "../services/manualPositionOpsService";
import {
	getTokenizedStockContractLoopStatus,
	runTokenizedStockContractDecisionOnce,
} from "../scheduler/tokenizedStockContractLoop";
import { listPositionExitReviews } from "../services/positionExitReviewService";
import { createLogger } from "../utils/loggerUtils";
import { getTradingStrategy, getStrategyParams } from "../agents/tradingAgent";
import type { TradingStrategy } from "../strategies";
import { RISK_PARAMS } from "../config/riskParams";
import {
	SYSTEM_DEFAULT_ACCOUNT_CONFIG,
	SYSTEM_CONFIG_TEMPLATE_MAP,
	SYSTEM_CONFIG_TEMPLATES,
	SYSTEM_DEFAULT_RUNTIME_CONFIG_MAP,
	SYSTEM_DEFAULT_RUNTIME_CONFIG,
	DEFAULT_TRADING_INTERVAL_MINUTES,
} from "../config/systemDefaultParams";
import type { SystemConfigTemplate } from "../config/systemDefaultParams";
import { SCANNER_FILTER_PRESETS } from "../config/scannerFilterPresets";
import {
	getRuntimeNumber,
	getRuntimeString,
	invalidateRuntimeConfigCache,
	setRuntimeConfigOverrides,
} from "../utils/runtimeConfig";
import { getChinaTimeISO } from "../utils/timeUtils";
import { chinaDateText, chinaReportRange } from "../utils/reportTime";
import { findConfiguredAccountHistorySeed, parseEquityRange, readAccountHistoryRange } from "../database/accountHistoryRange";
import { readAccountEquityChange } from "../database/accountEquityChange";
import { createDashboardSharpeReader } from "../database/dashboardSharpe";
import { getQuantoMultiplier } from "../utils/contractUtils";
import {
	type AccountHistoryQuery,
	aggregateAccountHistory,
	buildAccountHistoryWhere,
	limitAccountHistoryPoints,
	parseAccountHistoryQuery,
} from "../utils/accountHistoryQuery";
import {
	composeLogicalMonitorPositions,
	estimatePositionMargin,
	getExchangePositionSide,
	getLogicalMonitorPositionDisplayPnl,
	getLogicalMonitorPositionGroupQuantityTotals,
} from "../utils/logicalPositionMonitorUtils";
import {
	closePositionTool,
	openPositionTool,
	precheckOpenPosition,
	computeContractAmount,
} from "../tools/trading/tradeExecution";
import {
	ipBlacklistMiddleware,
	getClientIp,
	addIpToBlacklist,
} from "../middleware/ipBlacklist";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { binanceUsdtRiskEnabled, BINANCE_USDT_RISK_PRINCIPAL } from "../services/binanceUsdtRisk";
import {
	getLatestAccountSnapshot,
	getLatestLiveAccountRisk,
	getLatestPositionsSnapshot,
	getRiskCoordinatorRuntimeStatus,
} from "../scheduler/riskCoordinator";
import {
	updateTradingInterval,
	updateAccountRiskThresholds,
	refreshRuntimeSignalConfig,
	applySignalRuntimeOverrides,
	refreshEntryGateConfigFromDB,
	getTradingLoopRuntimeStatus,
} from "../scheduler/tradingLoop";
import {
	getNewsInsightSchedulerStatus,
	restartNewsInsightScheduler,
	runNewsInsightNow,
	syncMacroCalendarNow,
} from "../scheduler/newsInsightScheduler";
import {
	getScalpQuantOptimizationSchedulerStatus,
	restartScalpQuantOptimizationScheduler,
	runScalpQuantOptimizationReviewNow,
} from "../scheduler/scalpQuantOptimizationScheduler";
import {
	getScannerLlmReviewSchedulerStatus,
	runScannerLlmReviewNow,
} from "../scheduler/scannerLlmReviewScheduler";
import { getNewsInsightStatus } from "../services/newsInsightService";
import { getMacroCalendarStatus, invalidateMacroCalendarCache } from "../services/macroEventCalendar";
import {
	FRED_API_KEY_SETTING,
	NEWS_CALENDAR_DEFAULTS,
	NEWS_CALENDAR_SETTING_KEYS,
	validateNewsCalendarSettings,
} from "../config/newsCalendarSettings";
import {
	createOpenAIClient,
	isAllowedLlmTestBaseUrl,
	normalizeLlmTestBaseUrl,
	readRuntimeLlmConfig,
	type LlmClientConfig,
} from "../agents/llmConfig";
import { getMarketScanner } from "../scanner/marketScanner";
import { getScalpQuantRuntimeStats } from "../scanner/scalpQuantLane";
import { buildScalpQuantReviewSnapshot } from "../scanner/scalpQuantReview";
import {
	applyScalpQuantOptimizationProposal,
	createScalpQuantOptimizationProposal,
	listScalpQuantOptimizationProposals,
	rejectScalpQuantOptimizationProposal,
} from "../scanner/scalpQuantOptimization";
import { buildScannerBridgeHealth } from "../scanner/bridgeHealth";
import { scannerEventBus } from "../scanner/utils/eventBus";
import {
	loadScannerConfig,
	saveScannerConfig,
	applyScannerConfigToInstance,
	type ScannerRuntimeConfig,
} from "../scanner/config";
import { DISCOVERY_FIELDS, validateDiscoveryConfig } from "../scanner/discoveryConfig";
import { peekCandidatePoolManager } from "../scanner/dataAcquisition/candidatePoolManager";
import { trackedTickerSymbols, trackedTickerRoles } from "../services/trackedTickerSymbols";
import { scannerMarketDataCache } from "../services/scannerMarketDataCache";
import { scannerUsesMainnet } from "../services/scannerMarketSource";
import {
	getDirectOpenRankingState,
	getScalpQuantBootstrapQuotaStatus,
	getShortCycleFrequencyState,
	getScannerSignalBridgeStatus,
	getScannerSignalAttribution,
} from "../scanner/signalBridge";
import { getLifecycleSqlGroupExpression } from "../utils/tradeLifecycle";
import { computeTradingAnalytics } from "../services/tradingAnalyticsService";
import { getOperationMode, setOperationMode } from "../system/operationMode";
import { getActiveOperationMode, scheduleAutomatedRuntime, stopAutomatedRuntime } from "../system/automatedRuntime";
import { tradingIntervalMs } from "../system/tradingStartupGate";
import { isTradingLoopsEnabled, isTradingLoopsEnabledValue } from "../system/tradingLoopsSwitch";
import {
	refreshAllowedSymbols,
	getSymbolFilterMode,
	getWhitelist,
	getBlacklist,
	getDiscoveredSymbols,
} from "../system/symbolRegistry";
import type { FilterConfig } from "../scanner/types";
import { upsertScannerFilterConfig } from "../scanner/utils/filterPersistence";
import {
	getForwardCalibrationSummary,
	getForwardSymbolRegimeValidation,
	getRecentForwardEvaluations,
} from "../scanner/utils/forwardEvaluationPersistence";
import { getScannerExecutionFunnel } from "../scanner/utils/executionFunnel";
import { scannerCandidateCard, scannerCardMetadata } from "./scannerCandidateCard";
import { createForwardOutcomeReportRoutes } from './forwardOutcomeReportRoutes';
import { createAiEfficiencyRoutes } from './aiEfficiencyRoutes';
import { getScannerGateStats } from "../scanner/utils/gateEvents";
import { cleanupScannerData } from "../scanner/utils/scannerDataCleanup";
import {
	applyScannerReviewSuggestion,
	approveScannerReviewSuggestion,
	listScannerReviewSuggestions,
	rejectScannerReviewSuggestion,
} from "../scanner/utils/llmReviewSuggestions";
import {
	getSignalReflectionSummary,
	runSignalReflection,
} from "../scanner/utils/signalPersistence";
import { ensureTradeReconciliationTable } from "../utils/tradeReconciliation";
import { getTradeActionArbitrationSummary } from "../utils/tradeActionArbiter";
import {
	getLatestTradingStartupCheckResult,
	runTradingStartupCheck,
	setLatestTradingStartupCheckResult,
} from "../utils/tradingStartupCheck";
import { snapshot as metricSnapshot } from "../utils/metrics";
import {
	canAcceptBackgroundJob,
	enqueueBackgroundJob,
	getBackgroundJobRunnerStats,
} from "../services/backgroundJobRunner";
import { getSerialTaskSchedulerStats } from "../utils/serialScheduler";
import { getProcessHealthSnapshot } from "../utils/processHealth";
import { createClient } from "../database/runtimeClient";
import { getQuantShadowStatus } from "../quant/shadowStatus";
import { buildUnifiedPaperState, getUnifiedPaperTrades, paperViewEngine } from "../services/paperTradingView";
import { initDatabase } from "../database/init";
import { normalizeCandles } from "../backtesting/backtestDataService";
import {
	applyLastBacktestResult,
	applyBacktestCandidate,
	applyBacktestRun,
	applyStrategySpecVersion,
	clearBacktestDataset,
	collectBacktestDataNow,
	deleteBacktestRun,
	fetchBacktestDataset,
	buildBacktestSmokeReport,
	checkBacktestDataset,
	getBacktestHistory,
	getBacktestState,
	getStrategySpecApplications,
	getStrategySpecComparison,
	getStrategySpecLifecycle,
	getStrategySpecVersion,
	getStrategySpecVersions,
	previewBacktestApplication,
	repairBacktestDataset,
	runBacktestNow,
	saveBacktestConfig,
} from "../backtesting/backtestScheduler";

const API_AUDIT_REDACT_KEYS = new Set([
	"apikey",
	"apiKey",
	"api_key",
	"api-key",
	"x-api-key",
	"apiSecret",
	"api_secret",
	"api-secret",
	"secret",
	"clientsecret",
	"client_secret",
	"client-secret",
	"password",
	"passphrase",
	"token",
	"access-token",
	"refresh-token",
	"authorization",
]);

function redactAuditResponse(value: unknown, depth = 0): unknown {
	if (value === null || value === undefined) return value;
	if (depth > 6) return "[MaxDepth]";
	if (Array.isArray(value)) return value.slice(0, 100).map((item) => redactAuditResponse(item, depth + 1));
	if (typeof value === "object") {
		const result: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
			result[key] = API_AUDIT_REDACT_KEYS.has(key) || API_AUDIT_REDACT_KEYS.has(key.toLowerCase())
				? "[REDACTED]"
				: redactAuditResponse(item, depth + 1);
		}
		return result;
	}
	return value;
}

function redactActionsTakenForResponse(actionsTaken: unknown): string {
	try {
		const actions = typeof actionsTaken === "string" ? JSON.parse(actionsTaken) : actionsTaken;
		return JSON.stringify(redactAuditResponse(actions));
	} catch {
		return String(actionsTaken || "");
	}
}

const logger = createLogger({
	name: "api-routes",
	level: "info",
});

const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});
const readDashboardSharpe = createDashboardSharpeReader(dbClient);
const readDashboardQuantFeedback = createQuantAuditReader(() =>
	process.env.QUANT_AUDIT_ISOLATED_READ_ENABLED === "true" ? readIsolatedQuantAudit() : quantAiFeedback(),
);

const DATA_QUALITY_NOTIFY_COOLDOWN_MS = 30 * 60 * 1000;
let lastDataQualityOk = true;
let lastDataQualityNotifyAt = 0;

const API_FRONTEND_EXCHANGE_TIMEOUT_MS = () => Math.max(
	1000,
	Number.parseInt(process.env.API_FRONTEND_EXCHANGE_TIMEOUT_MS || "3500", 10) || 3500,
);
const API_FRONTEND_ROUTE_TIMEOUT_MS = () => Math.max(
	1500,
	Number.parseInt(process.env.API_FRONTEND_ROUTE_TIMEOUT_MS || "5000", 10) || 5000,
);
const API_PRICE_CACHE_TTL_MS = () => Math.max(
	1000,
	Number.parseInt(process.env.API_PRICE_CACHE_TTL_MS || "5000", 10) || 5000,
);
const API_PRICE_STALE_TTL_MS = () => Math.max(
	API_PRICE_CACHE_TTL_MS(),
	Number.parseInt(process.env.API_PRICE_STALE_TTL_MS || "120000", 10) || 120000,
);
const API_SLOW_REQUEST_WARN_MS = () => Math.max(
	250,
	Number.parseInt(process.env.API_SLOW_REQUEST_WARN_MS || "1500", 10) || 1500,
);
const API_RECENT_EVENT_LIMIT = () => Math.max(
	20,
	Math.min(200, Number.parseInt(process.env.API_RECENT_EVENT_LIMIT || "80", 10) || 80),
);
const PUBLIC_STATIC_ROOT = path.resolve(process.cwd(), "public");
const PUBLIC_COMPRESSED_STATIC_ROOT = path.resolve(
	process.cwd(),
	process.env.STATIC_PRECOMPRESSED_ROOT || "public-compressed",
);
const STATIC_PRECOMPRESSED_ENABLED = process.env.STATIC_PRECOMPRESSED_ENABLED !== "false";
const STATIC_PRECOMPRESSED_MAX_BYTES = Math.max(
	64 * 1024,
	Number.parseInt(process.env.STATIC_PRECOMPRESSED_MAX_BYTES || String(8 * 1024 * 1024), 10) || 8 * 1024 * 1024,
);
const STATIC_CONTENT_TYPES: Record<string, string> = {
	".css": "text/css; charset=utf-8",
	".csv": "text/csv; charset=utf-8",
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".otf": "font/otf",
	".svg": "image/svg+xml",
	".ttf": "font/ttf",
	".txt": "text/plain; charset=utf-8",
	".wasm": "application/wasm",
	".xml": "application/xml; charset=utf-8",
};

type DashboardPricesPayload = {
	prices: Record<string, number>;
	timestamp: string;
	source: "shared_cache" | "partial" | "stale_cache" | "unavailable";
	stale?: boolean;
	errors?: Record<string, string>;
};

const apiPriceCache = new Map<string, { ts: number; payload: DashboardPricesPayload }>();
const apiPriceInflight = new Map<string, Promise<DashboardPricesPayload>>();
let scannerStatusCache: { ts: number; payload: any } | null = null;
let scannerStatusInflight: Promise<any> | null = null;
const API_SCANNER_STATUS_CACHE_TTL_MS = () => Math.max(
	500,
	Number.parseInt(process.env.API_SCANNER_STATUS_CACHE_TTL_MS || "1500", 10) || 1500,
);
const API_SCANNER_STATUS_STALE_TTL_MS = () => Math.max(
	API_SCANNER_STATUS_CACHE_TTL_MS(),
	Number.parseInt(process.env.API_SCANNER_STATUS_STALE_TTL_MS || "30000", 10) || 30000,
);

type ApiRouteMetric = {
	path: string;
	inflight: number;
	total: number;
	success: number;
	failures: number;
	slow: number;
	totalMs: number;
	maxMs: number;
	lastStatus: number;
	lastDurationMs: number;
	lastAt: string;
};

type ApiRecentEvent = {
	ts: string;
	path: string;
	method: string;
	status: number;
	durationMs: number;
	error?: string;
};

const apiRouteMetrics = new Map<string, ApiRouteMetric>();
const apiRecentEvents: ApiRecentEvent[] = [];
let apiInflightTotal = 0;

function lookupStaticContentType(filePath: string): string {
	return STATIC_CONTENT_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream";
}

function resolvePublicStaticPath(requestPath: string): string | null {
	if (!requestPath || requestPath.includes("\0")) return null;
	let normalizedPath = requestPath;
	if (normalizedPath.endsWith("/")) normalizedPath += "index.html";
	try {
		normalizedPath = decodeURIComponent(normalizedPath);
	} catch {
		return null;
	}
	if (normalizedPath.includes("\0")) return null;
	const relativePath = normalizedPath.replace(/^\/+/, "");
	const resolved = path.resolve(PUBLIC_STATIC_ROOT, relativePath);
	const rootWithSep = PUBLIC_STATIC_ROOT.endsWith(path.sep) ? PUBLIC_STATIC_ROOT : `${PUBLIC_STATIC_ROOT}${path.sep}`;
	if (resolved !== PUBLIC_STATIC_ROOT && !resolved.startsWith(rootWithSep)) return null;
	return resolved;
}

function pickPrecompressedCandidate(acceptEncoding: string, sourcePath: string) {
	const lower = acceptEncoding.toLowerCase();
	const relativePath = path.relative(PUBLIC_STATIC_ROOT, sourcePath);
	if (relativePath.startsWith("..") || path.isAbsolute(relativePath)) return null;
	const compressedBasePath = path.resolve(
		PUBLIC_COMPRESSED_STATIC_ROOT,
		relativePath,
	);
	const rootWithSep = PUBLIC_COMPRESSED_STATIC_ROOT.endsWith(path.sep)
		? PUBLIC_COMPRESSED_STATIC_ROOT
		: `${PUBLIC_COMPRESSED_STATIC_ROOT}${path.sep}`;
	if (
		compressedBasePath !== PUBLIC_COMPRESSED_STATIC_ROOT &&
		!compressedBasePath.startsWith(rootWithSep)
	)
		return null;
	if (/\bbr\b/.test(lower)) return { encoding: "br", filePath: `${compressedBasePath}.br` };
	if (/\bgzip\b/.test(lower)) return { encoding: "gzip", filePath: `${compressedBasePath}.gz` };
	return null;
}

function computeStaticCacheControl(reqPath: string, hasVersionQuery: boolean): string {
	const lower = reqPath.toLowerCase();
	if (lower === "/" || lower.endsWith("/") || lower.endsWith(".html")) {
		return "no-cache";
	}
	if (hasVersionQuery) {
		return "public, max-age=31536000, immutable";
	}
	return "public, max-age=3600";
}

async function precompressedStaticMiddleware(c: Context, next: () => Promise<void>) {
	if (!STATIC_PRECOMPRESSED_ENABLED) {
		await next();
		return;
	}
	const method = c.req.method.toUpperCase();
	if (method !== "GET" && method !== "HEAD") {
		await next();
		return;
	}
	if (c.req.path.startsWith("/api/")) {
		await next();
		return;
	}

	const sourcePath = resolvePublicStaticPath(c.req.path);
	if (!sourcePath || !path.extname(sourcePath)) {
		await next();
		return;
	}

	const candidate = pickPrecompressedCandidate(c.req.header("accept-encoding") || "", sourcePath);
	if (!candidate) {
		await next();
		return;
	}

	const [sourceInfo, compressedInfo] = await Promise.all([
		stat(sourcePath).catch(() => null),
		stat(candidate.filePath).catch(() => null),
	]);
	if (
		!sourceInfo?.isFile() ||
		!compressedInfo?.isFile() ||
		compressedInfo.size <= 0 ||
		compressedInfo.size > STATIC_PRECOMPRESSED_MAX_BYTES ||
		compressedInfo.mtimeMs + 1000 < sourceInfo.mtimeMs
	) {
		await next();
		return;
	}

	const headers = new Headers();
	headers.set("Content-Type", lookupStaticContentType(sourcePath));
	headers.set("Content-Encoding", candidate.encoding);
	headers.set("Last-Modified", sourceInfo.mtime.toUTCString());
	headers.set("Vary", "Accept-Encoding");
	headers.set("Cache-Control", computeStaticCacheControl(c.req.path, Boolean(c.req.query("v"))));
	const etag = `W/"${sourceInfo.size.toString(16)}-${Math.round(sourceInfo.mtimeMs).toString(16)}-${candidate.encoding}"`;
	headers.set("ETag", etag);
	if (c.req.header("if-none-match") === etag) {
		return new Response(null, { status: 304, headers });
	}
	if (method === "HEAD") {
		headers.set("Content-Length", String(compressedInfo.size));
		return new Response(null, { status: 200, headers });
	}
	const payload = await readFile(candidate.filePath);
	// Node adapter derives Content-Length for byte bodies; setting it here duplicates the wire header.
	return new Response(new Uint8Array(payload), { status: 200, headers });
}

function getApiMetric(path: string): ApiRouteMetric {
	const existing = apiRouteMetrics.get(path);
	if (existing) return existing;
	const created: ApiRouteMetric = {
		path,
		inflight: 0,
		total: 0,
		success: 0,
		failures: 0,
		slow: 0,
		totalMs: 0,
		maxMs: 0,
		lastStatus: 0,
		lastDurationMs: 0,
		lastAt: "",
	};
	apiRouteMetrics.set(path, created);
	return created;
}

function pushApiRecentEvent(event: ApiRecentEvent) {
	apiRecentEvents.unshift(event);
	if (apiRecentEvents.length > API_RECENT_EVENT_LIMIT()) apiRecentEvents.length = API_RECENT_EVENT_LIMIT();
}

function getApiRuntimeStats() {
	const routes = Array.from(apiRouteMetrics.values())
		.map((metric) => ({
			path: metric.path,
			inflight: metric.inflight,
			total: metric.total,
			success: metric.success,
			failures: metric.failures,
			slow: metric.slow,
			avgMs: metric.total ? Math.round(metric.totalMs / metric.total) : 0,
			maxMs: Math.round(metric.maxMs),
			lastStatus: metric.lastStatus,
			lastDurationMs: Math.round(metric.lastDurationMs),
			lastAt: metric.lastAt,
		}))
		.sort((a, b) => b.inflight - a.inflight || b.failures - a.failures || b.lastDurationMs - a.lastDurationMs)
		.slice(0, 30);
	return {
		inflightTotal: apiInflightTotal,
		slowWarnMs: API_SLOW_REQUEST_WARN_MS(),
		recentFailures: apiRecentEvents.filter((event) => event.status >= 500).slice(0, 20),
		recentSlow: apiRecentEvents.filter((event) => event.durationMs >= API_SLOW_REQUEST_WARN_MS()).slice(0, 20),
		routes,
	};
}

async function apiRequestMetricsMiddleware(c: Context, next: () => Promise<void>) {
	const path = c.req.path;
	const method = c.req.method;
	const metric = getApiMetric(path);
	const startedAt = Date.now();
	apiInflightTotal += 1;
	metric.inflight += 1;
	let thrown: unknown;
	try {
		await next();
	} catch (error) {
		thrown = error;
		throw error;
	} finally {
		const durationMs = Date.now() - startedAt;
		const status = thrown ? 500 : Number(c.res?.status || 200);
		const nowIso = new Date().toISOString();
		apiInflightTotal = Math.max(0, apiInflightTotal - 1);
		metric.inflight = Math.max(0, metric.inflight - 1);
		metric.total += 1;
		metric.totalMs += durationMs;
		metric.maxMs = Math.max(metric.maxMs, durationMs);
		metric.lastStatus = status;
		metric.lastDurationMs = durationMs;
		metric.lastAt = nowIso;
		if (status >= 500) metric.failures += 1;
		else metric.success += 1;
		if (durationMs >= API_SLOW_REQUEST_WARN_MS()) metric.slow += 1;

		if (status >= 500 || durationMs >= API_SLOW_REQUEST_WARN_MS()) {
			const event: ApiRecentEvent = {
				ts: nowIso,
				path,
				method,
				status,
				durationMs,
				error: thrown instanceof Error ? thrown.message : undefined,
			};
			pushApiRecentEvent(event);
			const logPayload = {
				path,
				method,
				status,
				durationMs,
				inflightTotal: apiInflightTotal,
				error: event.error,
			};
			if (status >= 500) logger.warn(logPayload, "API 请求失败或上游异常");
			else logger.warn(logPayload, "API 慢请求");
		}
	}
}

function parseFiniteNumber(value: unknown, fallback = 0): number {
	const parsed = Number.parseFloat(String(value ?? ""));
	return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizeDashboardBaseSymbol(value: unknown): string {
	return String(value || "")
		.toUpperCase()
		.replace(/[-_]?USDT$/i, "")
		.replace(/[^A-Z0-9]/g, "")
		.trim();
}

function toDashboardContract(symbol: string): string {
	return `${normalizeDashboardBaseSymbol(symbol)}_USDT`;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	return Promise.race([
		promise,
		new Promise<T>((_, reject) => {
			timer = setTimeout(() => reject(new Error(`${label} 超时 ${timeoutMs}ms`)), timeoutMs);
		}),
	]).finally(() => {
		if (timer) clearTimeout(timer);
	});
}

async function readLatestAccountHistorySnapshot(): Promise<{
	timestamp: string;
	total_value: number;
	available_cash: number;
	unrealized_pnl: number;
	return_percent: number;
} | null> {
	const result = await dbClient.execute({
		sql: `SELECT timestamp, total_value, available_cash, unrealized_pnl, return_percent
		      FROM account_history
		      ORDER BY julianday(timestamp) DESC, id DESC
		      LIMIT 1`,
		args: [],
	});
	const row = result.rows[0] as any;
	if (!row) return null;
	return {
		timestamp: String(row.timestamp || new Date().toISOString()),
		total_value: parseFiniteNumber(row.total_value),
		available_cash: parseFiniteNumber(row.available_cash),
		unrealized_pnl: parseFiniteNumber(row.unrealized_pnl),
		return_percent: parseFiniteNumber(row.return_percent),
	};
}

let trackedTickerFallbackInflight: Promise<void> | null = null;
let lastTrackedTickerFallbackAt = 0;
const TRACKED_TICKER_FALLBACK_COOLDOWN_MS = 15_000;

function triggerTrackedTickersBackgroundRefresh(symbols: string[]): void {
	if (!symbols.length || trackedTickerFallbackInflight) return;
	const now = Date.now();
	if (now - lastTrackedTickerFallbackAt < TRACKED_TICKER_FALLBACK_COOLDOWN_MS) return;
	lastTrackedTickerFallbackAt = now;
	trackedTickerFallbackInflight = (async () => {
		const exchangeClient = createExchangeClient() as any;
		const wanted = new Set(symbols.map((s) => s.toUpperCase()));
		// 优先使用单次全市场 24hr 批量接口（~150ms 一次拿齐价格与 24h 涨跌幅，彻底避免 N 次串行请求阻塞页面）
		if (typeof exchangeClient.getWhitelistRankingTickers === "function") {
			try {
				const all = await withTimeout(
					exchangeClient.getWhitelistRankingTickers(false),
					4_000,
					"批量刷新顶部行情条",
				);
				if (Array.isArray(all) && all.length > 0) {
					const ts = Date.now();
					let matched = 0;
					for (const item of all) {
						const rawSym = String(item?.symbol || "").toUpperCase();
						if (!rawSym.endsWith("USDT")) continue;
						const base = rawSym.slice(0, -4);
						if (!wanted.has(base)) continue;
						const price = Number(item?.lastPrice ?? item?.close ?? item?.prevClosePrice);
						const chg = Number(item?.priceChangePercent);
						if (Number.isFinite(price) && price > 0) {
							sharedMarketDataCache.seedTicker(`${base}_USDT`, price, Number.isFinite(chg) ? chg : undefined, ts);
							matched++;
						}
					}
					if (matched > 0) return;
				}
			} catch {
				// 批量接口异常时退回限量单币读取
			}
		}
		const target = symbols.slice(0, 20);
		const concurrency = 4;
		for (let i = 0; i < target.length; i += concurrency) {
			const batch = target.slice(i, i + concurrency);
			await Promise.allSettled(
				batch.map((symbol) =>
					withTimeout(
						sharedMarketDataCache.getTicker(toDashboardContract(symbol), exchangeClient),
						3_000,
						`刷新行情条 ${symbol}`,
					),
				),
			);
		}
	})().catch(() => {}).finally(() => {
		trackedTickerFallbackInflight = null;
	});
}

async function getDashboardPrices(symbols: string[]): Promise<DashboardPricesPayload> {
	const normalizedSymbols = symbols
		.map((symbol) => normalizeDashboardBaseSymbol(symbol))
		.filter(Boolean)
		.slice(0, 20);
	const cacheKey = normalizedSymbols.join(",");
	const now = Date.now();
	const cached = apiPriceCache.get(cacheKey);
	if (cached && now - cached.ts < API_PRICE_CACHE_TTL_MS()) {
		return cached.payload;
	}
	const stalePayload = cached && now - cached.ts < API_PRICE_STALE_TTL_MS() ? cached.payload : null;
	let inflight = apiPriceInflight.get(cacheKey);
	if (!inflight) {
		inflight = (async () => {
			const exchangeClient = createExchangeClient();
			const prices: Record<string, number> = {};
			const errors: Record<string, string> = {};
			await Promise.all(
				normalizedSymbols.map(async (symbol) => {
					try {
						const ticker = await withTimeout(
							sharedMarketDataCache.getTicker(toDashboardContract(symbol), exchangeClient),
							API_FRONTEND_EXCHANGE_TIMEOUT_MS(),
							`读取 ${symbol} 价格`,
						);
						const price = Number(ticker.price);
						if (!Number.isFinite(price) || price <= 0) throw new Error("价格无效");
						prices[symbol] = price;
					} catch (error: any) {
						const stalePrice = Number(stalePayload?.prices?.[symbol] ?? 0);
						prices[symbol] = Number.isFinite(stalePrice) ? stalePrice : 0;
						errors[symbol] = String(error?.message || error);
					}
				}),
			);
			const hasErrors = Object.keys(errors).length > 0;
			const payload: DashboardPricesPayload = {
				prices,
				timestamp: new Date().toISOString(),
				source: hasErrors ? (stalePayload ? "stale_cache" : "partial") : "shared_cache",
				stale: hasErrors || undefined,
				errors: hasErrors ? errors : undefined,
			};
			apiPriceCache.set(cacheKey, { ts: Date.now(), payload });
			return payload;
		})().finally(() => {
			apiPriceInflight.delete(cacheKey);
		});
		apiPriceInflight.set(cacheKey, inflight);
	}
	try {
		return await withTimeout(inflight, API_FRONTEND_ROUTE_TIMEOUT_MS(), "读取价格");
	} catch (error: any) {
		if (stalePayload) {
			return {
				...stalePayload,
				timestamp: new Date().toISOString(),
				source: "stale_cache",
				stale: true,
			};
		}
		return {
			prices: Object.fromEntries(normalizedSymbols.map((symbol) => [symbol, 0])),
			timestamp: new Date().toISOString(),
			source: "unavailable",
			stale: true,
			errors: { _route: String(error?.message || error) },
		};
	}
}

type ReportAction = Record<string, unknown>;
type UnknownRecord = Record<string, unknown>;
type ReportDbRow = {
	timestamp?: unknown;
	market_analysis?: unknown;
	decision?: unknown;
	account_value?: unknown;
	actions_taken?: unknown;
};
function parseJsonObject(value: unknown): Record<string, any> {
	try {
		const parsed = JSON.parse(String(value || "{}"));
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch {
		return {};
	}
}

function parseActionsTaken(row: ReportDbRow): ReportAction[] {
	try {
		const parsed = JSON.parse(String(row.actions_taken || "[]"));
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

function normalizeDecisionSymbolForApi(value: unknown): string {
	return String(value || "")
		.toUpperCase()
		.replace(/[_-]?USDT$/i, "")
		.replace(/[^A-Z0-9]/g, "");
}

function normalizeDecisionSideForApi(value: unknown): string {
	const side = String(value || "").toLowerCase();
	if (["long", "short", "buy", "sell"].includes(side)) return side;
	if (/\blong\b|\bup\b|做多|多头|开多|向上|上涨/.test(side)) return "long";
	if (/\bshort\b|\bdown\b|做空|空头|开空|向下|下跌/.test(side)) return "short";
	if (/\bbuy\b|买入|增配/.test(side)) return "buy";
	if (/\bsell\b|卖出|减仓|平仓/.test(side)) return "sell";
	return "";
}

function readActionInput(action: unknown): UnknownRecord {
	const record = action && typeof action === "object" && !Array.isArray(action) ? action as UnknownRecord : {};
	const input = record.input || record.args || record.arguments || record.parameters;
	return input && typeof input === "object" && !Array.isArray(input) ? input as UnknownRecord : {};
}

function readActionOutput(action: unknown): UnknownRecord {
	const record = action && typeof action === "object" && !Array.isArray(action) ? action as UnknownRecord : {};
	const output = record.output;
	if (!output) return {};
	if (typeof output === "object" && !Array.isArray(output)) return output as UnknownRecord;
	try {
		const parsed = JSON.parse(String(output));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as UnknownRecord : {};
	} catch {
		return {};
	}
}

const decisionPriceKeys = [
	"triggerPrice",
	"signalTriggerPrice",
	"executionPrice",
	"executedPrice",
	"filledPrice",
	"fillPrice",
	"averagePrice",
	"avgPrice",
	"closePrice",
	"exitPrice",
	"currentPrice",
	"current_price",
	"lastPrice",
	"last",
	"markPrice",
	"price",
];

function findDecisionNumberForApi(values: unknown[], keys = decisionPriceKeys, depth = 0): number | undefined {
	if (depth > 3) return undefined;
	for (const value of values) {
		if (value === null || value === undefined) continue;
		if (Array.isArray(value)) {
			const nested = findDecisionNumberForApi(value, keys, depth + 1);
			if (nested !== undefined) return nested;
			continue;
		}
		if (typeof value !== "object") continue;
		const record = value as UnknownRecord;
		for (const key of keys) {
			if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
			const n = Number(record[key]);
			if (Number.isFinite(n) && n > 0) return n;
		}
		const nested = findDecisionNumberForApi(
			Object.values(record).filter((item) => item && typeof item === "object"),
			keys,
			depth + 1,
		);
		if (nested !== undefined) return nested;
	}
	return undefined;
}

function extractDecisionSymbolFromTextForApi(text: string): string {
	const ignore = new Set([
		"USDT",
		"SYSTEM",
		"IDLE",
		"RSI",
		"LLM",
		"AI",
		"MACD",
		"LONG",
		"SHORT",
		"TRUE",
		"FALSE",
		"PROT",
		"HARD",
		"SOFT",
	]);
	const matches = text.match(/\b[A-Z0-9]{2,12}(?:_USDT)?\b/g) || [];
	for (const item of matches) {
		const symbol = normalizeDecisionSymbolForApi(item);
		if (symbol && !ignore.has(symbol)) return symbol;
	}
	return "";
}

function extractDecisionPriceFromTextForApi(text: string): number | undefined {
	const match = text.match(/(?:触发价|执行价|平仓价|减仓价|入场价|当前价|平仓价格|价格|价|price)\s*[：:=]\s*\$?([0-9]+(?:\.[0-9]+)?)/i);
	const price = Number(match?.[1]);
	return Number.isFinite(price) && price > 0 ? price : undefined;
}

function extractDecisionGradeFromTextForApi(text: string): string {
	const match = text.match(/(?:等级|grade)\s*[：:=]\s*([SABCDEF])/i);
	return match?.[1] ? match[1].toUpperCase() : "";
}

function extractDecisionScoreFromTextForApi(text: string): number | undefined {
	const match = text.match(/(?:趋势分数|评分|score)\s*[：:=]\s*([0-9]+(?:\.[0-9]+)?)/i);
	const score = Number(match?.[1]);
	return Number.isFinite(score) ? score : undefined;
}

function inferDecisionSignalReasonForApi(text: string, source: string): string {
	const bracket = text.match(/【([^】]{1,18})】/);
	if (bracket?.[1] && !/复盘|思考|分析|总结|观察/.test(bracket[1])) return bracket[1].trim();
	const lower = text.toLowerCase();
	if (/信号触发|signaltrigger|triggered/.test(lower)) return "信号触发";
	if (/直接信号开仓|direct_open|scannersignaldirectopen/.test(lower)) return "开仓信号";
	if (/扫描端ai|scannerautoaidecision/.test(lower)) return "扫描决策";
	if (/减仓|partial_close|\breduce\b/.test(lower)) return "主动减仓";
	if (/平仓|closeposition|close_position|force_close|止损|止盈|trailing_stop|stop_loss/.test(lower)) return "平仓处理";
	if (/风控|risk/.test(lower)) return "风控配置";
	if (/signal|scanner|trigger/.test(String(source || "").toLowerCase())) return "信号触发";
	return "";
}

function extractDecisionSignalContext(row: ReportDbRow): Record<string, unknown> | null {
	const analysis = parseJsonObject(row.market_analysis);
	const signal = analysis.signal && typeof analysis.signal === "object" ? analysis.signal as UnknownRecord : {};
	const metadata = signal.metadata && typeof signal.metadata === "object" ? signal.metadata as UnknownRecord : {};
	const analysisMarketData = analysis.marketData && typeof analysis.marketData === "object" ? analysis.marketData as UnknownRecord : {};
	const signalMarketData = signal.marketData && typeof signal.marketData === "object" ? signal.marketData as UnknownRecord : {};
	const actions = parseActionsTaken(row);
	const triggerItems = new Set<string>();
	const textParts: string[] = [];
	const appendText = (value: unknown) => {
		if (value === null || value === undefined) return;
		if (Array.isArray(value)) {
			for (const item of value) appendText(item);
			return;
		}
		if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
			const text = String(value).trim();
			if (text) textParts.push(text);
		}
	};
	const appendTrigger = (value: unknown) => {
		if (value === null || value === undefined) return;
		if (Array.isArray(value)) {
			for (const item of value) appendTrigger(item);
			return;
		}
		const text = String(value).trim();
		if (!text) return;
		triggerItems.add(text);
		textParts.push(text);
	};

	appendText(row.decision);
	appendText(analysis.trigger);
	appendText(analysis.source);
	appendText(signal.source);
	appendTrigger(analysis.triggers);
	appendTrigger(signal.triggers);
	appendTrigger(metadata.triggers);

	let symbol = normalizeDecisionSymbolForApi(signal.symbol || analysis.symbol || analysis.contract || signalMarketData.symbol || analysisMarketData.symbol);
	let direction = normalizeDecisionSideForApi(signal.direction || metadata.direction || analysis.direction || analysis.side);
	let actionGrade = "";
	let actionScore: number | undefined;
	for (const action of actions) {
		const input = readActionInput(action);
		const output = readActionOutput(action);
		appendText(action?.toolName);
		appendText(action?.action);
		appendText(action?.type);
		appendText(action?.reason);
		appendText(input.reason);
		appendText(input.action);
		appendText(output.reason);
		appendText(output.action);
		appendText(output.decision);
		appendText(output.message);
		appendTrigger(input.triggers);
		appendTrigger(output.triggers);
		if (!symbol) symbol = normalizeDecisionSymbolForApi(action?.symbol || input.symbol || input.contract || output.symbol || output.contract);
		if (!direction) direction = normalizeDecisionSideForApi(action?.side || input.side || input.direction || output.side || output.direction);
		if (!actionGrade) actionGrade = String(action?.grade || input.grade || output.grade || "");
		if (actionScore === undefined) {
			const score = Number(action?.score ?? input.score ?? output.score);
			if (Number.isFinite(score)) actionScore = score;
		}
	}
	const textBlob = textParts.join("\n");
	if (!symbol) symbol = extractDecisionSymbolFromTextForApi(textBlob);
	if (!direction) direction = normalizeDecisionSideForApi(textBlob);

	const priceCandidates = [
		{ value: signal.triggerPrice, source: "market_analysis.signal.triggerPrice" },
		{ value: signalMarketData.price, source: "market_analysis.signal.marketData.price" },
		{ value: metadata.trigger_price, source: "market_analysis.signal.metadata.trigger_price" },
		{ value: metadata.currentPrice, source: "market_analysis.signal.metadata.currentPrice" },
		{ value: metadata.price, source: "market_analysis.signal.metadata.price" },
		{ value: analysis.triggerPrice, source: "market_analysis.triggerPrice" },
		{ value: analysis.currentPrice, source: "market_analysis.currentPrice" },
		{ value: analysis.exitPrice, source: "market_analysis.exitPrice" },
		{ value: analysisMarketData.price, source: "market_analysis.marketData.price" },
		{ value: analysis.price, source: "market_analysis.price" },
	];
	for (const action of actions) {
		const input = readActionInput(action);
		const output = readActionOutput(action);
		priceCandidates.push(
			{ value: findDecisionNumberForApi([action, input, output]), source: "actions_taken.price" },
		);
	}
	priceCandidates.push({ value: extractDecisionPriceFromTextForApi(textBlob), source: "decision_text.price" });
	let triggerPrice: number | null = null;
	let triggerPriceSource = "";
	for (const candidate of priceCandidates) {
		const price = Number(candidate.value);
		if (Number.isFinite(price) && price > 0) {
			triggerPrice = price;
			triggerPriceSource = candidate.source;
			break;
		}
	}

	const grade = String(signal.grade || metadata.finalGrade || analysis.grade || actionGrade || extractDecisionGradeFromTextForApi(textBlob) || "");
	const textScore = extractDecisionScoreFromTextForApi(textBlob);
	const score = Number(signal.score ?? metadata.score ?? analysis.score ?? actionScore ?? textScore);
	const rawFilters = Array.isArray(signal.filters)
		? signal.filters
		: Array.isArray(analysis.filters)
			? analysis.filters
			: Array.isArray(metadata.filters)
				? metadata.filters
				: [];
	const filters = rawFilters.slice(0, 8).map(String);
	const triggers = Array.from(triggerItems).slice(0, 8);
	const source = String(analysis.source || analysis.__meta?.trigger || analysis.trigger || "");
	const reason = inferDecisionSignalReasonForApi(textBlob, source);
	if (!symbol && !direction && triggerPrice === null && !grade && !Number.isFinite(score) && filters.length === 0 && triggers.length === 0 && !reason) {
		return null;
	}

	return {
		source: source || undefined,
		reason: reason || undefined,
		symbol: symbol || undefined,
		direction: direction || undefined,
		triggerPrice,
		triggerPriceSource: triggerPriceSource || undefined,
		grade: grade || undefined,
		score: Number.isFinite(score) ? score : undefined,
		filters,
		triggers,
	};
}

export interface ApiRoutesOptions {
	portfolioMonitor?: typeof import("../portfolio/monitor").portfolioMonitor;
	decisionReadDb?: import("@libsql/client").Client;
	tokenizedStockContractClient?: Partial<IExchangeClient>;
}

function isLegacyTokenizedEquityApiEnabled(): boolean {
	return String(process.env.LEGACY_TOKENIZED_EQUITY_API_ENABLED || "false")
		.trim()
		.toLowerCase() === "true";
}

function toFiniteNumber(value: unknown, fallback = 0): number {
	const num = Number(value);
	return Number.isFinite(num) ? num : fallback;
}

async function createTokenizedStockContractMarketClient(): Promise<IExchangeClient> {
	const settings = await getTokenizedStockContractSettings();
	return settings.executionMode === "dry_run"
		? createExchangeClient()
		: createExchangeClientForExecutionMode(settings.executionMode);
}

function normalizeTokenizedContractCandle(raw: any) {
	if (Array.isArray(raw)) {
		return {
			time: toFiniteNumber(raw[0]),
			open: toFiniteNumber(raw[1]),
			high: toFiniteNumber(raw[2]),
			low: toFiniteNumber(raw[3]),
			close: toFiniteNumber(raw[4]),
			volume: toFiniteNumber(raw[5]),
		};
	}
	return {
		time: toFiniteNumber(raw?.t ?? raw?.time ?? raw?.timestamp),
		open: toFiniteNumber(raw?.o ?? raw?.open),
		high: toFiniteNumber(raw?.h ?? raw?.high),
		low: toFiniteNumber(raw?.l ?? raw?.low),
		close: toFiniteNumber(raw?.c ?? raw?.close),
		volume: toFiniteNumber(raw?.v ?? raw?.volume),
	};
}

function normalizeOrderBookLevel(level: unknown): { price: number; size: number } | null {
	if (Array.isArray(level)) {
		const price = toFiniteNumber(level[0]);
		const size = toFiniteNumber(level[1]);
		if (!(price > 0) || !(size > 0)) return null;
		return { price, size };
	}
	const raw = (level || {}) as Record<string, unknown>;
	const price = toFiniteNumber(raw.price ?? raw.p);
	const size = toFiniteNumber(raw.size ?? raw.s ?? raw.amount ?? raw.quantity ?? raw.q);
	if (!(price > 0) || !(size > 0)) return null;
	return { price, size };
}

function summarizeOrderBook(orderBook: any) {
	const bids = (Array.isArray(orderBook?.bids) ? orderBook.bids : [])
		.map(normalizeOrderBookLevel)
		.filter(Boolean) as Array<{ price: number; size: number }>;
	const asks = (Array.isArray(orderBook?.asks) ? orderBook.asks : [])
		.map(normalizeOrderBookLevel)
		.filter(Boolean) as Array<{ price: number; size: number }>;
	const bestBid = bids[0]?.price;
	const bestAsk = asks[0]?.price;
	const mid = bestBid && bestAsk ? (bestBid + bestAsk) / 2 : 0;
	const spread = bestBid && bestAsk ? Math.max(0, bestAsk - bestBid) : 0;
	const depthUsdt = [...bids, ...asks].reduce((sum, level) => sum + level.price * level.size, 0);
	return {
		bids,
		asks,
		summary: {
			bestBid,
			bestAsk,
			mid,
			spread,
			spreadBps: mid > 0 ? (spread / mid) * 10_000 : 0,
			depthUsdt,
		},
	};
}

async function ensureSystemConfigTable(): Promise<void> {
	await dbClient.execute(`
		CREATE TABLE IF NOT EXISTS system_config (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL,
			updated_at TEXT NOT NULL
		)
	`);
}

async function saveRuntimeConfigValues(values: Record<string, string>): Promise<void> {
	await ensureSystemConfigTable();
	const nowIso = new Date().toISOString();
	for (const [key, value] of Object.entries(values)) {
		await dbClient.execute({
			sql: "INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)",
			args: [`runtime:${key}`, value, nowIso],
		});
		process.env[key] = value;
	}
	setRuntimeConfigOverrides(values);
}

type ManualOrderPositionProfile =
	| "long_term"
	| "medium_term"
	| "short_term"
	| "scalp";

function normalizeManualOrderProfileValue(
	value: unknown,
): ManualOrderPositionProfile | undefined {
	const normalized = String(value ?? "")
		.trim()
		.toLowerCase()
		.replace(/-/g, "_");
	if (
		normalized === "long_term" ||
		normalized === "medium_term" ||
		normalized === "short_term" ||
		normalized === "scalp"
	) {
		return normalized;
	}
	return undefined;
}

function resolveManualOrderProfile(body: any): {
	riskProfile: ManualOrderPositionProfile;
	timeHorizon: ManualOrderPositionProfile;
} {
	const riskProfile =
		normalizeManualOrderProfileValue(body?.riskProfile) ??
		normalizeManualOrderProfileValue(body?.timeHorizon) ??
		"short_term";
	const timeHorizon =
		normalizeManualOrderProfileValue(body?.timeHorizon) ?? riskProfile;
	return { riskProfile, timeHorizon };
}

export function createApiRoutes(options: ApiRoutesOptions = {}) {
	const app = new Hono();
	const tokenizedStockContractClient = options.tokenizedStockContractClient;

	// IP 黑名单中间件 - 拦截黑名单 IP
	app.use("*", ipBlacklistMiddleware);

	app.use("/api/*", apiRequestMetricsMiddleware);

	const dashboardReadCookie = "quant_dashboard_read";
	const publicReads = new Set(["/api/features", "/api/healthz", "/api/auth/google/status", "/api/auth/google/callback"]);
	app.use("/api/*", async (c, next) => {
		const path = c.req.path;
		if (isReadRequest(c) && !publicReads.has(path) && !path.startsWith("/api/agent/v1/")) {
			c.header("Cache-Control", "no-store");
			const auth = requireDashboardAuth(c);
			if (!auth.ok) return auth.response;
		}
		await next();
	});

	app.get("/api/features", (c) => {
		c.header("Cache-Control", "no-store");
		return c.json({ tokenizedStockModule: isTokenizedStockModuleEnabled() });
	});

	app.get("/api/healthz", (c) => {
		c.header("Cache-Control", "no-store");
		return c.json({ ok: true });
	});

	app.get("/api/healthz/details", (c) => {
		return c.json({
			success: true,
			ok: true,
			pid: process.pid,
			uptimeSeconds: Math.round(process.uptime()),
			startedAt: processStartedAt,
			build: buildIdentity,
			mode: getActiveOperationMode(),
			process: getProcessHealthSnapshot(),
			api: getApiRuntimeStats(),
			timestamp: new Date().toISOString(),
		});
	});

	// 静态文件服务 - 需要使用绝对路径，并为非预压缩回退路径补充 Cache-Control
	app.use("/*", precompressedStaticMiddleware);
	app.use("/*", async (c, next) => {
		await next();
		if (
			(c.req.method === "GET" || c.req.method === "HEAD") &&
			!c.req.path.startsWith("/api/") &&
			c.res.status === 200 &&
			!c.res.headers.has("Cache-Control")
		) {
			c.res.headers.set("Cache-Control", computeStaticCacheControl(c.req.path, Boolean(c.req.query("v"))));
		}
	});
	app.use("/*", serveStatic({ root: "./public" }));
	async function stopAutomatedTradingLoops(reason: string) {
    const stoppedServices: string[] = [];
    const tradingStatus = getTradingLoopRuntimeStatus();
    const newsStatus = getNewsInsightSchedulerStatus();
    const optimizationStatus = getScalpQuantOptimizationSchedulerStatus();
    if (tradingStatus.tradingLoopScheduled) stoppedServices.push("LLM循环");
    if (tradingStatus.signalMonitorRunning) stoppedServices.push("信号监控");
    if (getMarketScanner().getStats().isRunning) stoppedServices.push("市场扫描器");
    if (newsStatus.scheduled || newsStatus.running) stoppedServices.push("新闻洞察");
    if (optimizationStatus.scheduled || optimizationStatus.running) stoppedServices.push("短线量化优化");
    const tokenizedContract = getTokenizedStockContractLoopStatus();
    const tokenizedContext = getTokenizedStockContextSchedulerStatus();
    if (tokenizedContract.started || tokenizedContract.running) stoppedServices.push("美股合约决策");
    if (tokenizedContext.scheduled || tokenizedContext.running) stoppedServices.push("美股背景分析");
    stopAutomatedRuntime();
    logger.warn(`${reason}，已停止自动交易循环: ${stoppedServices.join("、") || "无运行中循环"}`);
    return stoppedServices;
  }

	async function waitForDecisionIdle(timeoutMs = 30_000) {
		const startedAt = Date.now();
		while (getTradingLoopRuntimeStatus().decisionRunning || getTokenizedStockContractLoopStatus().running || getTokenizedStockContextSchedulerStatus().running) {
			if (Date.now() - startedAt >= timeoutMs) return false;
			await new Promise((resolve) => setTimeout(resolve, 1000));
		}
		return true;
	}

	async function runWithTimeout<T>(
		label: string,
		task: () => Promise<T>,
		timeoutMs = Number.parseInt(process.env.CONFIG_APPLY_REFRESH_TIMEOUT_MS || "8000", 10) || 8000,
	): Promise<T> {
		if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return task();
		let timer: NodeJS.Timeout | undefined;
		return Promise.race([
			task(),
			new Promise<T>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`${label}超时 ${timeoutMs}ms`)), timeoutMs);
			}),
		]).finally(() => {
			if (timer) clearTimeout(timer);
		});
	}

	async function bestEffortRefresh(label: string, task: () => Promise<unknown>) {
		try {
			await runWithTimeout(label, task);
		} catch (error) {
			logger.warn(`${label}失败，模板配置已写入，将由后台运行时继续使用最新配置`, error as any);
		}
	}

	function deferAutomatedServiceStart(includeOptional = false) {
    const configuredDelay = Number(process.env.TEMPLATE_SERVICE_START_DELAY_MS || "500");
    scheduleAutomatedRuntime(Math.max(0, Number.isFinite(configuredDelay) ? configuredDelay : 500), { includeOptional });
  }

  async function startTemplateServiceMode(serviceMode: SystemConfigTemplate["serviceMode"]) {
    await setOperationMode(serviceMode === "market_scanner" ? "market_scanner" : "trading_loop");
    const startedServices: string[] = [];
    if (serviceMode === "stopped") return { mode: serviceMode, startedServices };
    if (!(await isTradingLoopsEnabled())) {
      return {
        mode: serviceMode, startedServices,
        skippedReason: "自动交易循环总开关已关闭，模板配置已写入但未自动重启服务",
      };
    }
    deferAutomatedServiceStart(true);
    const startingServices = serviceMode === "market_scanner"
      ? ["市场扫描器", "信号监控", "扫描桥接", "已启用的辅助服务"]
      : ["LLM循环", "信号监控", "已启用的辅助服务"];
    return { mode: serviceMode, startedServices, startingServices };
  }

	async function applyTemplateScannerFilterPreset(
		filterPreset: SystemConfigTemplate["filterPreset"],
	): Promise<{
		preset: SystemConfigTemplate["filterPreset"];
		presetName?: string;
		appliedCount: number;
		failedFilters: string[];
		skipped?: boolean;
	}> {
		const preset = SCANNER_FILTER_PRESETS[filterPreset];
		if (!preset)
			return {
				preset: filterPreset,
				appliedCount: 0,
				failedFilters: [],
				skipped: true,
			};
		const scanner = getMarketScanner();
		const registry = scanner.getFilterRegistry();
		let appliedCount = 0;
		const failedFilters: string[] = [];
		for (const [filterId, presetParams] of Object.entries(
			preset.paramsByFilter,
		)) {
			const filter = registry.get(filterId);
			if (!filter) {
				failedFilters.push(filterId);
				continue;
			}
			const { weight, ...params } = presetParams;
			const updates: Partial<FilterConfig> = { params };
			if (typeof weight === "number") updates.weight = weight;
			const success = scanner.updateFilterConfig(filterId, updates);
			if (!success) {
				failedFilters.push(filterId);
				continue;
			}
			const persistedConfig = scanner.getPersistableFilterConfig(filterId)!;
			await upsertScannerFilterConfig(persistedConfig);
			appliedCount += 1;
		}
		return {
			preset: filterPreset,
			presetName: preset.name,
			appliedCount,
			failedFilters,
		};
	}


	const EXCHANGE_RUNTIME_KEYS = new Set([
		"EXCHANGE",
		"GATE_USE_TESTNET",
		"OKX_USE_TESTNET",
		"BINANCE_USE_TESTNET",
		"BINANCE_USE_WEBSOCKET",
		"BINANCE_WS_URL",
		"OKX_WS_URL",
		"GATE_API_KEY",
		"GATE_API_SECRET",
		"OKX_API_KEY",
		"OKX_API_SECRET",
		"OKX_API_PASSPHRASE",
		"BINANCE_API_KEY",
		"BINANCE_API_SECRET",
	]);
	const EXCHANGE_SECRET_RUNTIME_KEYS = new Set([
		"GATE_API_KEY",
		"GATE_API_SECRET",
		"OKX_API_KEY",
		"OKX_API_SECRET",
		"OKX_API_PASSPHRASE",
		"BINANCE_API_KEY",
		"BINANCE_API_SECRET",
	]);
	const EXCHANGE_IDENTITY_RUNTIME_KEYS = new Set([
		"EXCHANGE",
		"GATE_USE_TESTNET",
		"OKX_USE_TESTNET",
		"BINANCE_USE_TESTNET",
	]);
	const EXCHANGE_PRESERVED_RUNTIME_KEYS = new Set([
		"EXCHANGE",
		"GATE_USE_TESTNET",
		"OKX_USE_TESTNET",
		"BINANCE_USE_TESTNET",
		"BINANCE_USE_WEBSOCKET",
		"BINANCE_WS_URL",
		"OKX_WS_URL",
	]);
	const LLM_PRESERVED_RUNTIME_KEYS = new Set([
		"AI_MODEL_NAME",
		"OPENAI_BASE_URL",
		"OPENAI_API_KEY",
		"AI_MAX_OUTPUT_TOKENS",
		"AI_MAX_STEPS",
		"AI_TEMPERATURE",
		"AI_TOOL_AUDIT_MAX_CHARS",
		"AI_DECISION_TIMEOUT_SECONDS",
		"LLM_HISTORY_DECISIONS_LIMIT",
		"LLM_HISTORY_DECISION_MAX_CHARS",
		"LLM_HISTORY_INCLUDE_TOOL_SUMMARY",
		"LLM_SUB_AGENT_CONTEXT_MODE",
		"LLM_SUB_AGENT_CONTEXT_MAX_CHARS",
		"NEWS_INSIGHT_MODEL_NAME",
	]);
	const TEMPLATE_PRESERVED_RUNTIME_KEYS = new Set([
		...EXCHANGE_PRESERVED_RUNTIME_KEYS,
		...LLM_PRESERVED_RUNTIME_KEYS,
	]);
	const CONFIG_BACKUP_FORMAT = "quant.config.backup";
	const CONFIG_LEGACY_BACKUP_FORMATS = new Set(["nof1.config.backup"]);
	const CONFIG_BACKUP_VERSION = 2;
    const startupDefinitions = new Map(ADVANCED_SETTINGS.map(setting => [setting.key, setting]));
	const CONFIG_SECRET_RUNTIME_KEYS = new Set([
		"OPENAI_API_KEY",
		FRED_API_KEY_SETTING,
		"NOTIFICATION_WEBHOOK_URL",
		"NOTIFICATION_WEBHOOK_SECRET",
		"NOTIFICATION_TELEGRAM_BOT_TOKEN",
		"NOTIFICATION_BARK_URL",
		...EXCHANGE_SECRET_RUNTIME_KEYS,
	]);
	const CONFIG_BACKUP_RUNTIME_KEYS = new Set(
		[...Object.keys(SYSTEM_DEFAULT_RUNTIME_CONFIG_MAP), ...Object.keys(DASHBOARD_SETTINGS)].filter(
			(key) => !CONFIG_SECRET_RUNTIME_KEYS.has(key),
		),
	);
	const CONFIG_BACKUP_ACCOUNT_KEYS = new Map([
		["ACCOUNT_STOP_LOSS_USDT", "account_stop_loss_usdt"],
		["ACCOUNT_TAKE_PROFIT_USDT", "account_take_profit_usdt"],
		["ACCOUNT_MAX_LOSS_USDT", "account_max_loss_usdt"],
	]);
	const NEWS_INSIGHT_RUNTIME_KEYS = [
		"NEWS_INSIGHT_ENABLED",
		"NEWS_INSIGHT_FEED_URLS",
		"NEWS_INSIGHT_INTERVAL_MINUTES",
		"NEWS_INSIGHT_LOOKBACK_HOURS",
		"NEWS_INSIGHT_MAX_ITEMS",
		"NEWS_INSIGHT_PROMPT_MAX_CHARS",
		"NEWS_INSIGHT_MODEL_NAME",
		"NEWS_INSIGHT_TIMEOUT_SECONDS",
		"NEWS_INSIGHT_RETENTION_DAYS",
		...NEWS_CALENDAR_SETTING_KEYS,
	] as const;
	const SCALP_OPTIMIZATION_RUNTIME_KEYS = [
		"SCANNER_SCALP_OPTIMIZATION_REVIEW_ENABLED",
		"SCANNER_SCALP_OPTIMIZATION_INTERVAL_MINUTES",
		"SCANNER_SCALP_OPTIMIZATION_WINDOW_MINUTES",
		"SCANNER_SCALP_OPTIMIZATION_REVIEW_LIMIT",
		"SCANNER_SCALP_OPTIMIZATION_USE_LLM",
		"POSITION_EXIT_LLM_REVIEW_ENABLED",
		"POSITION_EXIT_LLM_REVIEW_PROFILES",
		"POSITION_EXIT_LLM_REVIEW_SOURCES",
		"POSITION_EXIT_LLM_REVIEW_TIMEOUT_MS",
		"POSITION_EXIT_LLM_REVIEW_COOLDOWN_MINUTES",
		"LOW_EFFICIENCY_EXIT_MEDIUM_MIN_MINUTES",
		"LOW_EFFICIENCY_EXIT_LONG_MIN_MINUTES",
		"SCANNER_SCALP_AUTO_DIRECT_ENABLED",
		"SCANNER_SCALP_AUTO_DIRECT_ALLOW_MAINNET",
		"SCANNER_SCALP_AUTO_DIRECT_MIN_CLOSED_TRADES",
		"SCANNER_SCALP_AUTO_DIRECT_MIN_WIN_RATE",
		"SCANNER_SCALP_AUTO_DIRECT_MIN_NET_PNL_USDT",
		"SCANNER_SCALP_AUTO_REVIEW_ON_UNFAVORABLE",
		"SCANNER_SCALP_AUTO_APPLY_LLM_GUARD_UPDATES",
	] as const;

	function normalizeExchangeRuntimeValue(key: string, value: unknown): string {
		const raw = String(value ?? "").trim();
		if (key === "EXCHANGE") {
			const exchange = raw.toLowerCase();
			return exchange === "okx" || exchange === "binance" ? exchange : "gate";
		}
		if (key.endsWith("_USE_TESTNET") || key === "BINANCE_USE_WEBSOCKET") {
			return ["true", "1", "on", "yes"].includes(raw.toLowerCase()) ? "true" : "false";
		}
		return raw;
	}

	async function readEffectiveRuntimeEnvValue(key: string, defaultValue = ""): Promise<string> {
		try {
			const res = await dbClient.execute({
				sql: "SELECT value FROM system_config WHERE key = ?",
				args: [`runtime:${key}`],
			});
			const dbValue = res.rows?.[0]?.value;
			if (typeof dbValue === "string" && dbValue.length > 0) return dbValue;
		} catch {}
		return process.env[key] ?? defaultValue;
	}

	async function readRuntimeConfigValueForTemplate(
		key: string,
		defaultValue = "",
	): Promise<string> {
		try {
			const res = await dbClient.execute({
				sql: "SELECT value FROM system_config WHERE key = ?",
				args: [`runtime:${key}`],
			});
			if (res.rows?.length) return String(res.rows[0]?.value ?? "");
		} catch {}
		return process.env[key] ?? defaultValue;
	}

	async function preserveRuntimeValues(
		runtimeConfig: Array<[string, string]>,
		preservedKeys: Set<string>,
	): Promise<Array<[string, string]>> {
		const nextRuntimeConfig: Array<[string, string]> = [];
		for (const [key, value] of runtimeConfig) {
			if (!preservedKeys.has(key)) {
				nextRuntimeConfig.push([key, value]);
				continue;
			}
			const currentValue = await readRuntimeConfigValueForTemplate(key, value);
			nextRuntimeConfig.push([
				key,
				EXCHANGE_PRESERVED_RUNTIME_KEYS.has(key)
					? normalizeExchangeRuntimeValue(key, currentValue)
					: currentValue,
			]);
		}
		return nextRuntimeConfig;
	}

	async function preserveTemplateRuntimeValues(
		runtimeConfig: Array<[string, string]>,
	): Promise<Array<[string, string]>> {
		return preserveRuntimeValues(runtimeConfig, TEMPLATE_PRESERVED_RUNTIME_KEYS);
	}

	async function preserveDefaultRuntimeValues(
		runtimeConfig: Array<[string, string]>,
	): Promise<Array<[string, string]>> {
		return preserveRuntimeValues(runtimeConfig, LLM_PRESERVED_RUNTIME_KEYS);
	}

	function isPlainRecord(value: unknown): value is Record<string, unknown> {
		return Boolean(value) && typeof value === "object" && !Array.isArray(value);
	}

	function normalizeBackupTimestampForFile(value: Date): string {
		return value.toISOString().replace(/[:.]/g, "-");
	}

	async function readSystemConfigMap(): Promise<Map<string, string>> {
		const res = await dbClient.execute({
			sql: "SELECT key, value FROM system_config WHERE key LIKE 'runtime:%' OR key LIKE 'startup:%' OR key IN ('account_stop_loss_usdt','account_take_profit_usdt','account_max_loss_usdt')",
			args: [],
		});
		const kv = new Map<string, string>();
		for (const row of res.rows) kv.set(String((row as any).key), String((row as any).value ?? ""));
		return kv;
	}

	function pickRuntimeBackupValue(
		key: string,
		kv: Map<string, string>,
	): string {
		const dbKey = `runtime:${key}`;
		if (kv.has(dbKey)) return kv.get(dbKey) || "";
		if (process.env[key] !== undefined) return String(process.env[key]);
		return SYSTEM_DEFAULT_RUNTIME_CONFIG_MAP[key] ?? String((DASHBOARD_SETTINGS as Record<string, {default: unknown}>)[key]?.default ?? "");
	}

	function pickAccountBackupValue(
		envKey: string,
		dbKey: string,
		kv: Map<string, string>,
	): string {
		if (kv.has(dbKey)) return kv.get(dbKey) || "";
		if (process.env[envKey] !== undefined) return String(process.env[envKey]);
		const defaultEntry = SYSTEM_DEFAULT_ACCOUNT_CONFIG.find(([key]) => key === dbKey);
		return defaultEntry?.[1] ?? "";
	}

	function buildConfigBackup(kv: Map<string, string>) {
		const runtimeConfig: Record<string, string> = {};
		for (const key of Array.from(CONFIG_BACKUP_RUNTIME_KEYS).sort()) {
            if (startupDefinitions.has(key)) continue;
			runtimeConfig[key] = pickRuntimeBackupValue(key, kv);
		}
		const accountConfig: Record<string, string> = {};
		for (const [envKey, dbKey] of CONFIG_BACKUP_ACCOUNT_KEYS) {
			accountConfig[envKey] = pickAccountBackupValue(envKey, dbKey, kv);
		}
        const startupConfig = Object.fromEntries(ADVANCED_SETTINGS.map(setting => [setting.key,
            kv.get(`startup:${setting.key}`) ?? kv.get(`runtime:${setting.key}`) ?? process.env[setting.key] ?? setting.defaultValue]));
		return {
            startupConfig,
            restartRequired: true,
			format: CONFIG_BACKUP_FORMAT,
			version: CONFIG_BACKUP_VERSION,
			app: "quant.ai",
			exportedAt: new Date().toISOString(),
			runtimeConfig,
			accountConfig,
			excludedSecretKeys: Array.from(CONFIG_SECRET_RUNTIME_KEYS).sort(),
            scope: "运行参数、账户风控及启动配置；不包含密钥、业务数据、独立表中的过滤器参数和回测任务计划",
			counts: {
				runtime: Object.keys(runtimeConfig).length,
                startup: Object.keys(startupConfig).length,
				account: Object.keys(accountConfig).length,
			},
		};
	}

	function normalizeConfigBackupImport(rawBackup: unknown): {
		ok: true;
		runtimeConfig: Array<[string, string]>;
		accountConfig: Array<[string, string]>;
        startupConfig: Array<[string, string]>;
		skippedKeys: string[];
	} | {
		ok: false;
		message: string;
	} {
		if (!isPlainRecord(rawBackup)) {
			return { ok: false, message: "配置备份格式无效" };
		}
		const backupFormat = String(rawBackup.format || "");
		if (
			(backupFormat !== CONFIG_BACKUP_FORMAT && !CONFIG_LEGACY_BACKUP_FORMATS.has(backupFormat)) ||
			![1, CONFIG_BACKUP_VERSION].includes(Number(rawBackup.version))
		) {
			return { ok: false, message: "配置备份版本不兼容" };
		}
		if (!isPlainRecord(rawBackup.runtimeConfig) && !isPlainRecord(rawBackup.accountConfig) && !isPlainRecord(rawBackup.startupConfig)) {
			return { ok: false, message: "配置备份缺少 runtimeConfig 或 accountConfig" };
		}

		const runtimeConfig: Array<[string, string]> = [];
		const accountConfig: Array<[string, string]> = [];
        const startupConfig: Array<[string, string]> = [];
		const skipped = new Set<string>();
		const addSkipped = (key: string) => {
			if (key) skipped.add(key);
		};

		if (isPlainRecord(rawBackup.runtimeConfig)) {
			for (const [key, value] of Object.entries(rawBackup.runtimeConfig)) {
                const definition = startupDefinitions.get(key);
                if (definition) {
                    try { startupConfig.push([key, validateAdvancedValue(definition, value)]); }
                    catch (error) { return { ok: false, message: String(error) }; }
                    continue;
                }
				if (CONFIG_SECRET_RUNTIME_KEYS.has(key) || !CONFIG_BACKUP_RUNTIME_KEYS.has(key)) {
					addSkipped(key);
					continue;
				}
                if (key === "TRADING_INTERVAL_MINUTES") {
                    try { tradingIntervalMs(value); }
                    catch (error) { return { ok: false, message: (error as Error).message }; }
                }
                const swingValueError = validateSwingStopConfig({ [key]: value });
                if (swingValueError) return { ok: false, message: swingValueError };
				const normalizedValue = EXCHANGE_RUNTIME_KEYS.has(key)
					? normalizeExchangeRuntimeValue(key, value)
					: String(value ?? "");
				runtimeConfig.push([key, normalizedValue]);
			}
		}

		if (isPlainRecord(rawBackup.accountConfig)) {
			for (const [key, value] of Object.entries(rawBackup.accountConfig)) {
				const dbKey =
					CONFIG_BACKUP_ACCOUNT_KEYS.get(key) ||
					(["account_stop_loss_usdt", "account_take_profit_usdt", "account_max_loss_usdt"].includes(key)
						? key
						: undefined);
				if (!dbKey) {
					addSkipped(key);
					continue;
				}
				accountConfig.push([dbKey, String(value ?? "")]);
			}
		}

        if (rawBackup.startupConfig !== undefined) {
            if (!isPlainRecord(rawBackup.startupConfig)) return { ok: false, message: "startupConfig 必须为配置对象" };
            try {
                for (const [key, value] of Object.entries(rawBackup.startupConfig)) {
                    const definition = startupDefinitions.get(key);
                    if (!definition) return { ok: false, message: `不支持的启动配置：${key}` };
                    startupConfig.push([key, validateAdvancedValue(definition, value)]);
                }
                // Cross-field constraints are checked against saved values before applying a partial import.
            } catch (error) { return { ok: false, message: String(error) }; }
        }
		if (runtimeConfig.length + accountConfig.length + startupConfig.length === 0) {
			return { ok: false, message: "配置备份没有可导入的配置项" };
		}
        const swingError = validateSwingStopConfig(Object.fromEntries(runtimeConfig));
        if (swingError) return {ok: false, message: swingError};
        const dashboardError = validateDashboardSettings(Object.fromEntries(runtimeConfig));
        if (dashboardError) return {ok: false, message: dashboardError};
        const newsCalendarError = validateNewsCalendarSettings(Object.fromEntries(runtimeConfig));
        if (newsCalendarError) return {ok: false, message: newsCalendarError};
        for (const [key, value] of accountConfig) {
            const n = Number(value);
            if (!value.trim() || !Number.isFinite(n) || n < 0 || key === "account_take_profit_usdt" && n <= 0)
                return {ok: false, message: `账户风控参数无效：${key}`};
        }
		return {
			ok: true,
			runtimeConfig,
			accountConfig,
            startupConfig,
			skippedKeys: Array.from(skipped).sort(),
		};
	}

	async function findUnsafeExchangeIdentityChange(updates: Record<string, unknown>): Promise<string | null> {
		for (const key of EXCHANGE_IDENTITY_RUNTIME_KEYS) {
			if (updates[key] === undefined) continue;
			const current = normalizeExchangeRuntimeValue(
				key,
				await readEffectiveRuntimeEnvValue(key, key === "EXCHANGE" ? "gate" : "false"),
			);
			const next = normalizeExchangeRuntimeValue(key, updates[key]);
			if (current !== next) return key;
		}
		return null;
	}

	function getAutomationRunningMessage(): string | null {
		const tradingStatus = getTradingLoopRuntimeStatus();
		const scannerStats = getMarketScanner().getStats();
		const running: string[] = [];
		if (tradingStatus.decisionRunning) running.push("AI决策");
		if (tradingStatus.tradingLoopScheduled) running.push("LLM循环");
		if (tradingStatus.signalMonitorRunning) running.push("信号监控");
		if (scannerStats.isRunning) running.push("市场扫描器");
		return running.length > 0 ? `请先停止${running.join("、")}后再切换交易所或测试网` : null;
	}

	function applyExchangeRuntimeEnv(updates: Record<string, unknown>): boolean {
		let changed = false;
		for (const key of EXCHANGE_RUNTIME_KEYS) {
			if (updates[key] === undefined) continue;
			const value = normalizeExchangeRuntimeValue(key, updates[key]);
			if (EXCHANGE_SECRET_RUNTIME_KEYS.has(key) && value.trim() === "") continue;
			if (process.env[key] !== value) {
				process.env[key] = value;
				changed = true;
			}
		}
		if (changed) resetExchangeClient();
		return changed;
	}

	function b64url(s: Buffer | string) {
		const b = Buffer.isBuffer(s) ? s : Buffer.from(s);
		return b
			.toString("base64")
			.replace(/=/g, "")
			.replace(/\+/g, "-")
			.replace(/\//g, "_");
	}
	function b64urlDecode(s: string) {
		const p = s.replace(/-/g, "+").replace(/_/g, "/");
		const pad = p.length % 4 === 0 ? "" : "=".repeat(4 - (p.length % 4));
		return Buffer.from(p + pad, "base64").toString("utf-8");
	}

	// 运维安全状态
	app.post("/api/ops/account-halt/recover", async (c) => {
    const auth = requireDashboardAuth(c);
    if (!auth.ok) return auth.response;
    try {
      const body = await c.req.json();
      if (body.acknowledged !== true || !body.expectedHalt || typeof body.expectedHalt.reason !== "string" || typeof body.expectedHalt.triggeredAt !== "string" || typeof body.expectedHalt.closeRequired !== "boolean") return c.json({success:false,message:"请确认已处理故障并刷新熔断状态"},400);
      if (body.expectedHalt.initialTriggeredAt !== undefined && typeof body.expectedHalt.initialTriggeredAt !== "string") return c.json({success:false,message:"熔断起始时间无效，请刷新后重试"},400);
      if (body.expectedHalt.recoveryVersion !== undefined && body.expectedHalt.recoveryVersion !== 1) return c.json({success:false,message:"熔断版本无效，请刷新后重试"},400);
      if (body.expectedHalt.autoRecoveryBlocked !== undefined && typeof body.expectedHalt.autoRecoveryBlocked !== "boolean") return c.json({success:false,message:"熔断恢复标记无效，请刷新后重试"},400);
      if (body.expectedHalt.recoveryReasons !== undefined && (!Array.isArray(body.expectedHalt.recoveryReasons) || body.expectedHalt.recoveryReasons.some((item: unknown) => typeof item !== "string"))) return c.json({success:false,message:"熔断原因列表无效，请刷新后重试"},400);
      const expected: AccountHalt = {
        reason: body.expectedHalt.reason,
        closeRequired: body.expectedHalt.closeRequired,
        triggeredAt: body.expectedHalt.triggeredAt,
        ...(body.expectedHalt.initialTriggeredAt !== undefined ? { initialTriggeredAt: body.expectedHalt.initialTriggeredAt } : {}),
        ...(body.expectedHalt.recoveryVersion === 1 ? { recoveryVersion: 1 as const } : {}),
        ...(body.expectedHalt.autoRecoveryBlocked !== undefined ? { autoRecoveryBlocked: body.expectedHalt.autoRecoveryBlocked } : {}),
        ...(body.expectedHalt.recoveryReasons !== undefined ? { recoveryReasons: body.expectedHalt.recoveryReasons } : {}),
      };
      if (body.allowProtectedPositions === true) {
        if (String(body.protectedPositionsPhrase || "").trim() !== PROTECTED_HALT_RECOVERY_PHRASE) {
          return c.json({success:false,message:"请输入完整的确认短语后再执行带仓解除"},400);
        }
        if (expected.closeRequired) {
          return c.json({success:false,message:"当前熔断要求先平仓，不支持带仓解除"},409);
        }
        const recovered = await clearProtectedAccountHaltAfterManualReconciliation(dbClient, createExchangeClient(), expected);
        return c.json({
          success: true,
          recoveryBasis: "protected_positions",
          positionCount: recovered.positions,
          protectionCount: recovered.conditionalOrders,
          message: "已核验在持仓位与交易所原生止损，账户熔断已解除并记录审计。请刷新安全状态确认是否允许开仓；原有运行模式、持仓保护和风控阈值仍然有效。",
        });
      }
      await clearAccountHaltAfterReconciliation(dbClient, createExchangeClient(), expected);
      return c.json({success:true,message:"账户熔断已解除并记录审计。请刷新安全状态确认是否允许开仓；原有运行模式和风控阈值仍然有效。"});
    } catch(error: any) {
      if (error instanceof AccountReconciliationReadError) {
        if (error.retryable) c.header("Retry-After", "30");
        return c.json({success:false,message:error.message,phase:error.phase,retryable:error.retryable}, error.retryable ? 503 : 409);
      }
      return c.json({success:false,message:error.message || "恢复失败"},409);
    }
  });

	async function readOpsSafetySnapshot(notify = false) {
			const mode = await getOperationMode();
			const tradingLoopsEnabled = await isTradingLoopsEnabled();
			const safetyMode = await getRuntimeString(
				"OPERATION_SAFETY_MODE",
				process.env.OPERATION_SAFETY_MODE || "normal",
			);
			const deploymentMode = String(process.env.AGENT_DEPLOYMENT_MODE || "local").toLowerCase() === "hosted" ? "hosted" : "local";
			const agentLiveTradingEnabled = String(process.env.AGENT_LIVE_TRADING_ENABLED || "false").toLowerCase() === "true";
			let activeTokens: any[] = [];
			try {
				const tokenRows = await dbClient.execute({
					sql: "SELECT scopes, paper_only, status FROM agent_tokens WHERE status = 'active'",
					args: [],
				});
				activeTokens = (tokenRows.rows || []) as any[];
			} catch {
				activeTokens = [];
			}
			const envAgentHasT = Boolean(process.env.AGENT_API_TOKEN) && parseAgentCsv(process.env.AGENT_API_SCOPES || "R,B").includes("T");
			const activeTTokenCount = activeTokens.filter((row) => parseAgentCsv(row.scopes).includes("T")).length + (envAgentHasT ? 1 : 0);
			const activeNonPaperTTokenCount = activeTokens.filter((row) => parseAgentCsv(row.scopes).includes("T") && Number(row.paper_only ?? 1) === 0).length;
			const liveEndpointAvailable = false;
			const agentLiveAllowed = activeNonPaperTTokenCount > 0 && agentLiveTradingEnabled && deploymentMode === "local" && liveEndpointAvailable;
			const scanner = getMarketScanner();
			const scannerStats = scanner.getStats();
			const scannerBridgeHealth = buildScannerBridgeHealth({
				mode,
				tradingLoopsEnabled,
				scannerRunning: !!scannerStats.isRunning,
				signalBridge: getScannerSignalBridgeStatus(),
			});
			const cacheStats = scannerMarketDataCache.getStats();
			const derivativeCacheStats = getDerivativeCacheStats();
			const restMetrics = metricSnapshot("rest_poller:");
			const restFailures = Object.entries(restMetrics)
				.filter(([key]) => key.endsWith("_failed"))
				.reduce((sum, [, value]) => sum + value, 0);
			const restOk = Object.entries(restMetrics)
				.filter(([key]) => key.endsWith(":fetch_ok"))
				.reduce((sum, [, value]) => sum + value, 0);
			const quality = evaluateScannerDataQuality({
				running: scannerStats.isRunning,
				lastProcessTime: scannerStats.dataAggregator.lastProcessTime,
				lastMarketUpdateTime: scannerStats.dataAggregator.lastMarketUpdateTime,
				candles: cacheStats.candles,
				derivativeCache: derivativeCacheStats,
				rest: { ok: restOk, failures: restFailures },
			});
			if (notify && quality.ok) {
				lastDataQualityOk = true;
			} else if (notify) {
				const now = Date.now();
				if (lastDataQualityOk || now - lastDataQualityNotifyAt >= DATA_QUALITY_NOTIFY_COOLDOWN_MS) {
					lastDataQualityOk = false;
					lastDataQualityNotifyAt = now;
					void notifySystemError("数据质量异常", "Scanner 行情、K线或 REST 状态异常", { ...quality, restOk, restFailures });
				}
			}
			const persistentAccountHalt = await getAccountHalt(dbClient);
			const protectedRecoveryPreview = persistentAccountHalt ? await readProtectedHaltRecoveryPreview(dbClient).catch(() => null) : null;
			const accountSnapshot = getLatestAccountSnapshot();
			const nativeRisk = binanceUsdtRiskEnabled();
			const liveRisk = getLatestLiveAccountRisk();
			const riskUnavailable = !liveRisk || liveRisk.status === "unavailable" || !(Date.now() - Date.parse(liveRisk.observedAt) <= 30_000);
			const { policy: { stopLossEquity: stopLossUsdt, takeProfitEquity: takeProfitUsdt, maxLossUsdt } } = await readAccountRiskPolicy(dbClient);
			const totalBalance = Number(accountSnapshot?.totalBalance ?? 0);
			return {
				success: true,
				mode,
				tradingLoopsEnabled,
				safetyMode,
				effectiveSafetyMode: effectiveAccountSafetyMode(safetyMode, persistentAccountHalt),
				accountHalt: persistentAccountHalt,
				nativeProtectionFailure: await getNativeProtectionFailure(dbClient, persistentAccountHalt),
				protectedRecoveryPreview,
				protectedRecoveryPhrase: PROTECTED_HALT_RECOVERY_PHRASE,
				tradingLoop: getTradingLoopRuntimeStatus(),
				runtimeLoad: {
					process: getProcessHealthSnapshot(),
					backgroundJobs: getBackgroundJobRunnerStats(),
					schedulers: getSerialTaskSchedulerStats(),
					riskCoordinator: getRiskCoordinatorRuntimeStatus(),
					api: getApiRuntimeStats(),
					telegram: {
						...(await getTelegramHealth()),
						command: getTelegramCommandServiceStatus(),
					},
				},
				scanner: scannerStats,
				scannerBridge: scannerBridgeHealth,
				dataQuality: {
					cache: cacheStats,
					derivativeCache: derivativeCacheStats,
					marketData: scannerStats.dataAggregator,
					rest: { ok: restOk, failures: restFailures, metrics: restMetrics },
					...quality,
				},
				accountRisk: {
						observedAt: nativeRisk ? liveRisk?.observedAt ?? null : accountSnapshot?.timestamp ?? null,
					totalBalance,
					stopLossUsdt,
					takeProfitUsdt,
					maxLossUsdt,
					basis: nativeRisk ? "native_usdt" : "exchange_equity",
					baselineEquity: riskUnavailable ? null : liveRisk?.baselineEquity ?? null,
					cumulativeLoss: riskUnavailable ? null : liveRisk?.cumulativeLoss ?? null,
					remainingLossCapacity: riskUnavailable ? null : liveRisk?.remainingLossCapacity ?? null,
					drawdownPercent: riskUnavailable ? null : liveRisk?.drawdownPercent ?? null,
					warn: !riskUnavailable && liveRisk?.warn === true,
					blockNewByDrawdown: !riskUnavailable && liveRisk?.blockNew === true,
					riskBasisUnavailable: riskUnavailable,
					distanceToStopLoss: totalBalance - stopLossUsdt,
					distanceToTakeProfit: takeProfitUsdt - totalBalance,
					lossLocked: Boolean(persistentAccountHalt) || riskUnavailable || liveRisk?.blockNew === true,
					lossReasonCode: persistentAccountHalt?.reason ??
						(riskUnavailable ? "risk_basis_unavailable" : liveRisk?.blockNew ? "account_drawdown_limit" : "pass"),
				},
				apiKeys: {
					openai: Boolean(process.env.OPENAI_API_KEY),
					gate: Boolean(process.env.GATE_API_KEY && process.env.GATE_API_SECRET),
					okx: Boolean(process.env.OKX_API_KEY && process.env.OKX_API_SECRET && process.env.OKX_API_PASSPHRASE),
					binance: Boolean(process.env.BINANCE_API_KEY && process.env.BINANCE_API_SECRET),
				},
				agentTradingGate: {
					deploymentMode,
					paperOrdersEnabled: true,
					liveTradingEnabled: agentLiveTradingEnabled,
					liveEndpointAvailable,
					liveAllowed: agentLiveAllowed,
					activeTTokenCount,
					activeNonPaperTTokenCount,
					gates: [
						{ key: "token_t_scope", label: "存在 T scope token", passed: activeTTokenCount > 0 },
						{ key: "token_non_paper", label: "存在非 paper-only T token", passed: activeNonPaperTTokenCount > 0 },
						{ key: "server_live_enabled", label: "服务端 live 开关", passed: agentLiveTradingEnabled },
						{ key: "deployment_local", label: "local 部署模式", passed: deploymentMode === "local" },
						{ key: "live_endpoint", label: "live 下单端点", passed: false },
					],
				},
				timestamp: new Date().toISOString(),
			};
	}
	app.get("/api/ops/safety-status", async (c) => {
		try { return c.json(await readOpsSafetySnapshot(true)); }
		catch (e: any) { return c.json({success:false,error:String(e?.message || e)},500); }
	});

	app.patch("/api/ops/safety-mode", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok) return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json();
			const safetyMode = String(body?.safetyMode || "normal");
			if (!["normal", "pause_new_positions", "close_only"].includes(safetyMode)) {
				return c.json({ success: false, message: "无效安全模式" }, 400);
			}
			await dbClient.execute({
				sql: "INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)",
				args: ["runtime:OPERATION_SAFETY_MODE", safetyMode, new Date().toISOString()],
			});
			process.env.OPERATION_SAFETY_MODE = safetyMode;
			setRuntimeConfigOverrides({ OPERATION_SAFETY_MODE: safetyMode });
			return c.json({ success: true, safetyMode });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.get("/api/paper-trading/status", async (c) => {
		try {
			const page = Math.max(1, Number.parseInt(c.req.query("page") || "1", 10));
			const pageSize = Math.max(1, Math.min(100, Number.parseInt(c.req.query("pageSize") || "10", 10)));
			const strategy = c.req.query("strategy") || undefined;
			const symbol = c.req.query("symbol") || undefined;
			const includeTrades = c.req.query("includeTrades") !== "0";
			const scanner = await getPaperTradingState({
				// The unified page below owns trade rows; this read supplies account state only.
				tradesLimit: 0,
				strategy,
				symbol,
			});
			const config = {
				feeRate: await getRuntimeNumber("PAPER_TRADING_FEE_RATE", Number.parseFloat(process.env.PAPER_TRADING_FEE_RATE || "0.0005") || 0.0005),
				tickIntervalMs: await getRuntimeNumber("PAPER_TRADING_TICK_INTERVAL_MS", Number.parseFloat(process.env.PAPER_TRADING_TICK_INTERVAL_MS || "30000") || 30000),
			};
			const quant = await getQuantShadowStatus(dbClient).catch((error: unknown) => ({
				status: "error", reason: `多策略影子状态读取失败：${String(error)}`,
			}));
			const engine = paperViewEngine(c.req.query("engine"));
			const view = await buildUnifiedPaperState(dbClient, scanner, engine).catch((error: unknown) => ({
				...scanner, engine, balance:null, equity:null, availableBalance:null, initialBalance:null, valuationMissing:true,
				viewError:`合并总览不完整：${String(error)}`, scannerInitialBalance:scanner.strategies[0]?.initialBalance,
				positions:engine === "quant" ? [] : scanner.positions, strategies:engine === "quant" ? [] : scanner.strategies,
				sourceBreakdownItems:engine === "quant" ? [] : scanner.sourceBreakdownItems,
				performance:{netPnl:null,closeTrades:0,reconciliation:{available:false}},
			}));
			const tradePage = await getUnifiedPaperTrades(dbClient,{engine,page,pageSize,strategy,symbol,includeTrades});
			const state = {...view,trades:includeTrades ? tradePage.trades : [],tradesTotal:tradePage.total};
			return c.json({
				success: true,
				state,
				quant,
				config,
				pagination: {
					page: tradePage.page,
					pageSize: tradePage.pageSize,
					total: state.tradesTotal || 0,
					totalPages: Math.max(1, Math.ceil((state.tradesTotal || 0) / tradePage.pageSize)),
				},
			});
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.get("/api/paper-trading/trades", async (c) => {
		try {
			const page = Math.max(1, Number.parseInt(c.req.query("page") || "1", 10));
			const pageSize = Math.max(1, Math.min(100, Number.parseInt(c.req.query("pageSize") || "20", 10)));
			await ensurePaperTradingStorage();
			const result = await getUnifiedPaperTrades(dbClient, {
				engine: c.req.query("engine"),
				page,
				pageSize,
				strategy: c.req.query("strategy") || undefined,
				symbol: c.req.query("symbol") || undefined,
			});
			return c.json({
				success: true,
				...result,
				totalPages: Math.max(1, Math.ceil((result.total || 0) / result.pageSize)),
			});
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	if (isLegacyTokenizedEquityApiEnabled()) {
	app.get("/api/tokenized-equities/instruments", async (c) => {
		try {
			const refresh = c.req.query("refresh") !== "0";
			const client = await XStocksClient.create();
			let instruments = [];
			try {
				instruments = refresh
					? await client.listAssets({ pageSize: 100, pageLimit: 5 })
					: await client.getCachedInstruments();
			} catch (error) {
				instruments = await client.getCachedInstruments();
				if (instruments.length === 0) throw error;
			}
			return c.json({ success: true, instruments });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.get("/api/tokenized-equities/quote", async (c) => {
		try {
			const symbol = normalizeTokenizedEquitySymbol(c.req.query("symbol") || "");
			if (!symbol) return c.json({ success: false, message: "缺少 symbol" }, 400);
			const client = await XStocksClient.create();
			const [quote, proof] = await Promise.all([
				client.getQuote(symbol),
				client.getProofOfReserves(symbol).catch(() => undefined),
			]);
			return c.json({ success: true, quote, proof });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.get("/api/tokenized-equities/trend", async (c) => {
		try {
			const symbol = normalizeTokenizedEquitySymbol(c.req.query("symbol") || "");
			if (!symbol) return c.json({ success: false, message: "缺少 symbol" }, 400);
			const requestedLimit = Number.parseInt(c.req.query("limit") || "360", 10);
			const limit = Math.max(
				20,
				Math.min(1000, Number.isFinite(requestedLimit) ? requestedLimit : 360),
			);
			const requestedHours = Number.parseFloat(c.req.query("hours") || "168");
			const hours = Math.max(
				1,
				Math.min(24 * 90, Number.isFinite(requestedHours) ? requestedHours : 168),
			);
			const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
			const client = await XStocksClient.create();
			const instruments = await client.getCachedInstruments().catch(() => []);
			const instrument = instruments.find((item) => item.symbol === symbol);
			const underlyingSymbol = String(
				instrument?.underlyingSymbol || symbol.replace(/x$/i, ""),
			).toUpperCase();
			const fallbackMultiplier = Number(instrument?.multiplier || 1) || 1;

			const snapshotResult = await dbClient.execute({
				sql: `SELECT quote, multiplier, reserves_status, reserves_ratio, proof_timestamp, created_at
				      FROM tokenized_equity_market_snapshots
				      WHERE symbol = ? AND quote IS NOT NULL AND quote > 0 AND created_at >= ?
				      ORDER BY created_at ASC, id ASC
				      LIMIT ?`,
				args: [symbol, cutoff, limit],
			});
			const points = (snapshotResult.rows as UnknownRecord[])
				.map((row) => {
					const quote = Number(row.quote || 0);
					const multiplier = Number(row.multiplier || fallbackMultiplier || 1) || 1;
					const timestamp = String(row.created_at || "");
					const time = Math.floor(Date.parse(timestamp) / 1000);
					if (!Number.isFinite(time) || !(quote > 0)) return null;
					return {
						time,
						timestamp,
						quote,
						multiplier,
						price: quote * multiplier,
						reservesStatus: row.reserves_status ? String(row.reserves_status) : undefined,
						reservesRatio:
							row.reserves_ratio === null || row.reserves_ratio === undefined
								? undefined
								: Number(row.reserves_ratio),
						proofTimestamp: row.proof_timestamp ? String(row.proof_timestamp) : undefined,
					};
				})
				.filter(Boolean);

			let referencePoints: Array<{ time: number; timestamp: string; price: number }> = [];
			try {
				const referenceResult = await dbClient.execute({
					sql: `SELECT price, created_at
					      FROM tokenized_equity_reference_snapshots
					      WHERE underlying_symbol = ? AND price > 0 AND created_at >= ?
					      ORDER BY created_at ASC, id ASC
					      LIMIT ?`,
					args: [underlyingSymbol, cutoff, limit],
				});
				referencePoints = (referenceResult.rows as UnknownRecord[])
					.map((row) => {
						const price = Number(row.price || 0);
						const timestamp = String(row.created_at || "");
						const time = Math.floor(Date.parse(timestamp) / 1000);
						if (!Number.isFinite(time) || !(price > 0)) return null;
						return { time, timestamp, price };
					})
					.filter(Boolean) as Array<{ time: number; timestamp: string; price: number }>;
			} catch {
				referencePoints = [];
			}

			return c.json({
				success: true,
				symbol,
				underlyingSymbol,
				source: "cached_snapshots",
				hours,
				limit,
				points,
				referencePoints,
			});
		} catch (e: unknown) {
			return c.json({ success: false, error: e instanceof Error ? e.message : String(e) }, 500);
		}
	});

	app.get("/api/tokenized-equities/risk", async (c) => {
		try {
			const symbol = normalizeTokenizedEquitySymbol(c.req.query("symbol") || "");
			if (!symbol) return c.json({ success: false, message: "缺少 symbol" }, 400);
			const amountUsdt = Number(c.req.query("amountUsdt") || 0);
			const referencePrice = Number(c.req.query("referencePrice") || 0);
			const risk = await getTokenizedEquityRisk({
				symbol,
				amountUsdt: Number.isFinite(amountUsdt) ? amountUsdt : 0,
				referencePrice: Number.isFinite(referencePrice) ? referencePrice : undefined,
			});
			return c.json({ success: true, risk });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.get("/api/tokenized-equities/reference", async (c) => {
		try {
			const symbol = c.req.query("symbol") || c.req.query("underlying") || "";
			if (!symbol) return c.json({ success: false, message: "缺少 symbol" }, 400);
			const reference = await getTokenizedEquityReference(symbol);
			return c.json({ success: true, reference });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.get("/api/tokenized-equities/health", async (c) => {
		try {
			const symbol = c.req.query("symbol") || undefined;
			if (c.req.query("refresh") === "1") {
				await syncTokenizedEquityData({
					symbols: symbol ? [symbol] : undefined,
					force: true,
				}).catch(() => []);
			}
			const health = await getTokenizedEquityHealth(symbol);
			return c.json({
				success: true,
				health,
				sync: getTokenizedEquitySyncStats(),
			});
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.get("/api/tokenized-equities/auto-policy", async (c) => {
		try {
			const policy = await getTokenizedEquityAutoPolicy();
			return c.json({ success: true, policy });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.get("/api/tokenized-equities/auto-state", async (c) => {
		try {
			const rawSymbols = String(c.req.query("symbols") || "")
				.split(/[,\s]+/)
				.filter(Boolean);
			const states = await getTokenizedEquityAutoStates(
				rawSymbols.length > 0 ? rawSymbols : undefined,
			);
			return c.json({ success: true, states });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.get("/api/tokenized-equities/rebalance-policy", async (c) => {
		try {
			const policy = await getTokenizedEquityRebalancePolicy();
			return c.json({ success: true, policy });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.get("/api/tokenized-equities/rebalance-preview", async (c) => {
		try {
			const plan = await getTokenizedEquityRebalancePreview({
				refresh: c.req.query("refresh") === "1",
			});
			return c.json({ success: true, plan });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.get("/api/tokenized-equities/exit-preview", async (c) => {
		try {
			const plan = await getTokenizedEquityExitPreview({
				refresh: c.req.query("refresh") === "1",
			});
			return c.json({ success: true, plan });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.get("/api/tokenized-equities/performance", async (c) => {
		try {
			const performance = await getTokenizedEquityPerformance();
			return c.json({ success: true, performance });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.get("/api/tokenized-equities/watchlist", async (c) => {
		try {
			const watchlist = await getTokenizedEquityWatchlist();
			return c.json({ success: true, watchlist });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.get("/api/tokenized-equities/paper/status", async (c) => {
		try {
			const page = Math.max(1, Number.parseInt(c.req.query("page") || "1", 10));
			const pageSize = Math.max(
				1,
				Math.min(100, Number.parseInt(c.req.query("pageSize") || "20", 10)),
			);
			const state = await getTokenizedEquityPaperState({
				tradesLimit: pageSize,
				tradesOffset: (page - 1) * pageSize,
				strategy: c.req.query("strategy") || undefined,
				symbol: c.req.query("symbol") || undefined,
			});
			const autoPolicy = await getTokenizedEquityAutoPolicy();
			return c.json({
				success: true,
				state,
				config: {
					enabled: await getRuntimeString("TOKENIZED_EQUITY_ENABLED", process.env.TOKENIZED_EQUITY_ENABLED || "false"),
					provider: await getRuntimeString("TOKENIZED_EQUITY_PROVIDER", process.env.TOKENIZED_EQUITY_PROVIDER || "xstocks"),
					mode: await getRuntimeString("TOKENIZED_EQUITY_MODE", process.env.TOKENIZED_EQUITY_MODE || "paper"),
					liveEnabled: await getRuntimeString("TOKENIZED_EQUITY_LIVE_ENABLED", process.env.TOKENIZED_EQUITY_LIVE_ENABLED || "false"),
					maxSymbolExposurePct: await getRuntimeNumber("TOKENIZED_EQUITY_MAX_SYMBOL_EXPOSURE_PCT", 0.1),
					maxTotalExposurePct: await getRuntimeNumber("TOKENIZED_EQUITY_MAX_TOTAL_EXPOSURE_PCT", 0.4),
					watchlist: autoPolicy.watchlist,
					autoPaperEnabled: autoPolicy.enabled,
					autoMinGrade: autoPolicy.minGrade,
					autoPositionPct: autoPolicy.positionPct,
					autoMaxOrderUsdt: autoPolicy.maxOrderUsdt,
					autoCooldownMinutes: autoPolicy.cooldownMinutes,
					referenceProvider: autoPolicy.referenceProvider,
					referenceMaxAgeMinutes: autoPolicy.referenceMaxAgeMinutes,
				},
			});
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.post("/api/tokenized-equities/paper/buy", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok) return c.json({ success: false, message: auth.message }, 403);
			const body = await c.req.json().catch(() => ({}));
			const state = await buyTokenizedEquityPaper({
				symbol: String(body?.symbol || ""),
				amountUsdt: Number(body?.amountUsdt || 0),
				strategy: body?.strategy ? String(body.strategy) : undefined,
				referencePrice: Number.isFinite(Number(body?.referencePrice))
					? Number(body.referencePrice)
					: undefined,
				reason: body?.reason ? String(body.reason) : "Dashboard 影子买入",
				idempotencyKey: body?.idempotencyKey ? String(body.idempotencyKey) : undefined,
				source: "dashboard_tokenized_equity",
				metadata: { source: "dashboard" },
			});
			return c.json({ success: true, state });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.post("/api/tokenized-equities/paper/sell", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok) return c.json({ success: false, message: auth.message }, 403);
			const body = await c.req.json().catch(() => ({}));
			const state = await sellTokenizedEquityPaper({
				symbol: String(body?.symbol || ""),
				strategy: body?.strategy ? String(body.strategy) : undefined,
				quantity: Number.isFinite(Number(body?.quantity))
					? Number(body.quantity)
					: undefined,
				amountUsdt: Number.isFinite(Number(body?.amountUsdt))
					? Number(body.amountUsdt)
					: undefined,
				percent: Number.isFinite(Number(body?.percent))
					? Number(body.percent)
					: undefined,
				reason: body?.reason ? String(body.reason) : "Dashboard 影子卖出",
				source: "dashboard_tokenized_equity",
				metadata: { source: "dashboard" },
			});
			return c.json({ success: true, state });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.post("/api/tokenized-equities/paper/apply-suggestion", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok) return c.json({ success: false, message: auth.message }, 403);
			const body = await c.req.json().catch(() => ({}));
			const result = await applyTokenizedEquityPaperSuggestion({
				source: String(body?.source || "") as "rebalance" | "exit",
				symbol: String(body?.symbol || ""),
				action: String(body?.action || "") as "buy" | "sell",
				amountUsdt: Number.isFinite(Number(body?.amountUsdt))
					? Number(body.amountUsdt)
					: undefined,
				quantity: Number.isFinite(Number(body?.quantity))
					? Number(body.quantity)
					: undefined,
				percent: Number.isFinite(Number(body?.percent))
					? Number(body.percent)
					: undefined,
				strategy: body?.strategy ? String(body.strategy) : undefined,
				confirmText: body?.confirmText ? String(body.confirmText) : undefined,
			});
			return c.json({ success: true, ...result });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});
	}

	app.get("/api/tokenized-stock-contracts/catalog", async (c) => {
		try {
			const forceRefresh = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
			const client = tokenizedStockContractClient || (await createTokenizedStockContractMarketClient().catch(() => undefined));
			const catalog = await getBinanceUsEquityCatalog({
				client,
				forceRefresh,
			});
			return c.json({
				success: true,
				...catalog,
			});
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.post("/api/tokenized-stock-contracts/watchlist/recommend", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
			const client = tokenizedStockContractClient || (await createTokenizedStockContractMarketClient().catch(() => undefined));
			const result = await recommendBinanceUsEquityWatchlist({
				profile: body.profile as any,
				limit: body.limit !== undefined ? Number(body.limit) : undefined,
				minVolume24hUsdt: body.minVolume24hUsdt !== undefined ? Number(body.minVolume24hUsdt) : undefined,
				maxSpreadBps: body.maxSpreadBps !== undefined ? Number(body.maxSpreadBps) : undefined,
				client,
			});
			return c.json({ success: true, result });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.get("/api/tokenized-stock-contracts/status", async (c) => {
		try {
			const session = classifyTokenizedStockSession();
			const client = tokenizedStockContractClient || (await createTokenizedStockContractMarketClient().catch(() => undefined));
			const [settings, state, contextResult, catalogResult, cycles, performance, restingOrders, recentRestingOrders] = await Promise.all([
				getTokenizedStockContractSettings(),
				getTokenizedStockContractState({ refreshMarket: true }),
				getTokenizedStockContextStatus()
					.then((context) => ({ context, error: "" }))
					.catch((error: unknown) => ({
						context: undefined,
						error: String((error as Error)?.message || error),
					})),
				getBinanceUsEquityCatalog({ client })
					.then((catalog) => ({ catalog, error: "" }))
					.catch((error: unknown) => ({
						catalog: undefined,
						error: String((error as Error)?.message || error),
					})),
				listTokenizedStockCyclesPaged({ page: 1, pageSize: 6 }).catch(() => ({
					items: [],
					total: 0,
					page: 1,
					pageSize: 6,
					totalPages: 1,
				})),
				getUsEquityPerformanceSummary().catch(() => null),
				listTokenizedStockRestingOrders({ activeOnly: true }).catch(() => []),
				listTokenizedStockRestingOrders({ limit: 30 }).catch(() => []),
			]);
			if (contextResult.error) {
				logger.warn(`美股代币合约上下文状态读取失败，返回其余可用状态: ${contextResult.error}`);
			}
			// 合并交易所侧外部手动挂出的普通美股限价挂单（排除保护单与已登记的本地 restingOrders）
			let mergedRestingOrders = [...restingOrders];
			if (settings.executionMode !== "dry_run") {
				try {
					const exClient = createExchangeClient();
					if (typeof exClient.getOpenOrders === "function") {
						const rawExOrders = await exClient.getOpenOrders().catch(() => []);
						const knownIds = new Set(
							restingOrders
								.flatMap((r: any) => [r.id, r.exchangeOrderId, r.clientOrderId])
								.filter(Boolean)
								.map((v: any) => String(v)),
						);
						for (const o of Array.isArray(rawExOrders) ? rawExOrders : []) {
							const typ = String((o as any).type || (o as any).orderType || "").toUpperCase();
							if ((o as any).closePosition || typ.includes("STOP") || typ.includes("TAKE_PROFIT")) continue;
							const symRaw = String((o as any).symbol || (o as any).contract || "").toUpperCase();
							if (!symRaw || !(await isUsEquityExchangeSymbol(symRaw))) continue;
							const exId = String((o as any).orderId || (o as any).id || "");
							const cid = String((o as any).clientOrderId || "");
							if ((exId && knownIds.has(exId)) || (cid && knownIds.has(cid))) continue;
							const px = Number((o as any).price || 0);
							const qty = Math.abs(Number((o as any).origQty ?? (o as any).quantity ?? (o as any).size ?? 0));
							if (!(px > 0) || !(qty > 0)) continue;
							const orderSide = String((o as any).side || "").toLowerCase();
							const posSide = String((o as any).positionSide || "").toLowerCase();
							const side = posSide === "short" || (posSide !== "long" && orderSide === "sell") ? "short" : "long";
							const cleanSym = symRaw.replace(/_USDT$/i, "USDT");
							mergedRestingOrders.push({
								id: exId || `ext-eq-${cleanSym}-${px}`,
								exchangeOrderId: exId || undefined,
								symbol: cleanSym,
								contract: `${cleanSym.replace(/USDT$/i, "")}_USDT`,
								side,
								status: "open",
								limitPrice: px,
								quantity: qty,
								marginUsdt: (px * qty) / Math.max(1, settings.maxLeverage || 2),
								leverage: Math.max(1, settings.maxLeverage || 2),
								executionMode: settings.executionMode,
								source: "exchange_external_order",
								reduceOnly: Boolean((o as any).reduceOnly),
								expiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
								createdAt: (o as any).time ? new Date(Number((o as any).time)).toISOString() : new Date().toISOString(),
								updatedAt: (o as any).updateTime ? new Date(Number((o as any).updateTime)).toISOString() : new Date().toISOString(),
							} as any);
						}
					}
				} catch {}
			}
			const usedMarginUsdt =
				state.positions.reduce((s, p) => s + Number(p.marginUsdt || 0), 0) +
				mergedRestingOrders.reduce((s, r) => s + Number(r.marginUsdt || 0), 0);
			const totalRiskUsd = state.positions.reduce((s, p) => s + Number(p.riskUsd || 0), 0);
			const maxTotalMarginUsdt = settings.budgetUsdt * settings.maxTotalMarginPct;
			const warnings: Array<{ source: string; message: string }> = [];
			if (contextResult.error) warnings.push({ source: "context", message: contextResult.error });
			if (catalogResult.error) warnings.push({ source: "catalog", message: catalogResult.error });
			const cyclesList = Array.isArray((cycles as any)?.items) ? (cycles as any).items : [];
			const cyclesMeta = {
				total: Number((cycles as any)?.total ?? cyclesList.length),
				page: Number((cycles as any)?.page ?? 1),
				pageSize: Number((cycles as any)?.pageSize ?? 6),
				totalPages: Number((cycles as any)?.totalPages ?? 1),
			};
			const preMarketGate =
				cyclesList[0]?.snapshot?.preMarketGate ||
				(await getUsEquityPreMarketGateStatus({ forceRefresh: false }).catch(() => null));
			return c.json({
				success: true,
				settings,
				session,
				sessionRisk: getSessionRiskProfile(session),
				scheduler: getTokenizedStockContractLoopStatus(),
				state,
				restingOrders: mergedRestingOrders,
				recentRestingOrders,
				context: contextResult.context,
				cycles: cyclesList,
				cyclesMeta,
				performance,
				benchmarks: cyclesList[0]?.snapshot?.benchmarks || null,
				preMarketGate,
				catalogCount: catalogResult.catalog?.items.length ?? 0,
				presets: catalogResult.catalog?.presets || [],
				liveExecutionAllowed: isTokenizedStockLiveExecutionAllowed(),
				liveExecutionPhrase: TOKENIZED_STOCK_LIVE_EXECUTION_PHRASE,
				riskSummary: {
					budgetUsdt: settings.budgetUsdt,
					usedMarginUsdt: Number(usedMarginUsdt.toFixed(4)),
					remainingMarginUsdt: Number(Math.max(0, maxTotalMarginUsdt - usedMarginUsdt).toFixed(4)),
					maxTotalMarginUsdt: Number(maxTotalMarginUsdt.toFixed(4)),
					openPositions: state.positions.length,
					activeRestingOrders: mergedRestingOrders.length,
					maxConcurrentPositions: settings.maxConcurrentPositions,
					totalRiskUsd: Number(totalRiskUsd.toFixed(4)),
				},
				warnings,
			});
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.get("/api/tokenized-stock-contracts/cycles", async (c) => {
		try {
			const page = Number(c.req.query("page") || 1);
			const pageSize = Number(c.req.query("pageSize") || 6);
			const result = await listTokenizedStockCyclesPaged({ page, pageSize });
			return c.json({ success: true, ...result });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.post("/api/tokenized-stock-contracts/decision/run", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		const result = await runTokenizedStockContractDecisionOnce("dashboard_manual");
		return c.json({ success: result.status !== "failed", result });
	});

	app.post("/api/tokenized-stock-contracts/premarket-gate/refresh", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const preMarketGate = await getUsEquityPreMarketGateStatus({ forceRefresh: true });
			return c.json({ success: true, preMarketGate });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.post("/api/tokenized-stock-contracts/backtest", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
			const symbols = Array.isArray(body.symbols)
				? body.symbols.map((s) => String(s || ""))
				: typeof body.symbols === "string" && body.symbols.trim()
					? body.symbols.split(/[,\s]+/).filter(Boolean)
					: undefined;
			const client =
				tokenizedStockContractClient ||
				(await createTokenizedStockContractMarketClient().catch(() => undefined));
			const result = await runUsEquityBacktest({
				symbols,
				days: body.days !== undefined ? Number(body.days) : undefined,
				budgetUsdt: body.budgetUsdt !== undefined ? Number(body.budgetUsdt) : undefined,
				riskPercent: body.riskPercent !== undefined ? Number(body.riskPercent) : undefined,
				maxLeverage: body.maxLeverage !== undefined ? Number(body.maxLeverage) : undefined,
				stopAtrMult: body.stopAtrMult !== undefined ? Number(body.stopAtrMult) : undefined,
				takeProfitRMultiple:
					body.takeProfitRMultiple !== undefined ? Number(body.takeProfitRMultiple) : undefined,
				breakevenRMultiple:
					body.breakevenRMultiple !== undefined ? Number(body.breakevenRMultiple) : undefined,
				maxHoldingHours:
					body.maxHoldingHours !== undefined ? Number(body.maxHoldingHours) : undefined,
				maxConcurrentPositions:
					body.maxConcurrentPositions !== undefined ? Number(body.maxConcurrentPositions) : undefined,
				maxSectorPositions:
					body.maxSectorPositions !== undefined ? Number(body.maxSectorPositions) : undefined,
				folds: body.folds !== undefined ? Number(body.folds) : undefined,
				executionStyle: body.executionStyle as any,
				gtxTtlMinutes: body.gtxTtlMinutes !== undefined ? Number(body.gtxTtlMinutes) : undefined,
				require4hAlignment:
					body.require4hAlignment !== undefined ? Boolean(body.require4hAlignment) : undefined,
				postSlCooldownMinutes:
					body.postSlCooldownMinutes !== undefined ? Number(body.postSlCooldownMinutes) : undefined,
				enabledStrategies: Array.isArray(body.enabledStrategies)
					? (body.enabledStrategies as any)
					: undefined,
				weekendGuardMode: body.weekendGuardMode as any,
				preMarketGateMode: body.preMarketGateMode as any,
				allowOvernightEntries:
					body.allowOvernightEntries !== undefined
						? Boolean(body.allowOvernightEntries)
						: undefined,
				label: typeof body.label === "string" ? body.label : undefined,
				enableCache: body.disableCache !== true,
				disableCache: Boolean(body.disableCache),
				client: client?.getFuturesCandles
					? (client as Pick<IExchangeClient, "getFuturesCandles">)
					: undefined,
			});
			await saveUsEquityBacktestRun(result, dbClient).catch(() => {});
			let aiDiagnosis = null;
			if (body.includeAiDiagnosis === true) {
				aiDiagnosis = await diagnoseUsEquityBacktestResult(result);
				await saveUsEquityBacktestDiagnosis(result.id, aiDiagnosis, dbClient).catch(() => {});
			}
			return c.json({ success: true, result, aiDiagnosis, appliedAt: null });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e), message: String(e?.message || e) }, 500);
		}
	});

	app.get("/api/tokenized-stock-contracts/backtest/runs", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const limit = Number(c.req.query("limit") || 40);
			const runs = await listUsEquityBacktestRuns(limit, dbClient);
			return c.json({ success: true, runs });
		} catch (e: any) {
			return c.json({ success: false, message: String(e?.message || e) }, 500);
		}
	});

	app.get("/api/tokenized-stock-contracts/backtest/runs/:id", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const record = await getUsEquityBacktestRun(c.req.param("id"), dbClient);
			if (!record) return c.json({ success: false, message: "未找到对应的美股回测记录" }, 404);
			return c.json({
				success: true,
				result: record.result,
				aiDiagnosis: record.diagnosis,
				appliedAt: record.appliedAt,
			});
		} catch (e: any) {
			return c.json({ success: false, message: String(e?.message || e) }, 500);
		}
	});

	app.delete("/api/tokenized-stock-contracts/backtest/runs/:id", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const deleted = await deleteUsEquityBacktestRun(c.req.param("id"), dbClient);
			return c.json({ success: deleted, message: deleted ? "已删除回测记录" : "未找到记录" });
		} catch (e: any) {
			return c.json({ success: false, message: String(e?.message || e) }, 500);
		}
	});

	app.post("/api/tokenized-stock-contracts/backtest/runs/prune", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
			const keep = Number(body.keep ?? 20);
			const deletedCount = await pruneUsEquityBacktestRuns(keep, dbClient);
			return c.json({ success: true, deletedCount });
		} catch (e: any) {
			return c.json({ success: false, message: String(e?.message || e) }, 500);
		}
	});

	app.post("/api/tokenized-stock-contracts/backtest/parse-prompt", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
			const parsed = await parsePromptToUsEquityBacktestParams(
				String(body.prompt || ""),
				(body.currentParams as any) || {},
			);
			return c.json({ success: true, ...parsed });
		} catch (e: any) {
			return c.json({ success: false, message: String(e?.message || e) }, 500);
		}
	});

	app.post("/api/tokenized-stock-contracts/backtest/diagnose", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
			const runId = String(body.runId || "").trim();
			const record = runId ? await getUsEquityBacktestRun(runId, dbClient) : null;
			if (!record) return c.json({ success: false, message: "未找到对应的美股回测记录" }, 404);
			const aiDiagnosis = await diagnoseUsEquityBacktestResult(record.result);
			await saveUsEquityBacktestDiagnosis(runId, aiDiagnosis, dbClient).catch(() => {});
			return c.json({ success: true, aiDiagnosis });
		} catch (e: any) {
			return c.json({ success: false, message: String(e?.message || e) }, 500);
		}
	});

	app.post("/api/tokenized-stock-contracts/backtest/apply/preview", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
			const preview = await previewUsEquityBacktestApply(String(body.runId || "").trim(), dbClient);
			return c.json({ success: true, preview });
		} catch (e: any) {
			return c.json({ success: false, message: String(e?.message || e) }, 400);
		}
	});

	app.post("/api/tokenized-stock-contracts/backtest/apply", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
			const applied = await applyUsEquityBacktestToLive(
				String(body.runId || "").trim(),
				{ force: body.force === true },
				dbClient,
			);
			return c.json({ success: true, ...applied });
		} catch (e: any) {
			return c.json({ success: false, message: String(e?.message || e) }, 400);
		}
	});

	app.post("/api/tokenized-stock-contracts/open/preview", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
			const side: TokenizedStockContractSide =
				String(body.side || "long").toLowerCase() === "short" ? "short" : "long";
			const result = await previewTokenizedStockManualOpen({
				symbol: String(body.symbol || ""),
				side,
				leverage: body.leverage !== undefined ? Number(body.leverage) : undefined,
				marginUsdt: Number(body.marginUsdt ?? body.amountUsdt ?? 0),
				executionType: String(body.executionType || "market").toLowerCase() === "limit" ? "limit" : "market",
				limitPrice: Number(body.limitPrice) > 0 ? Number(body.limitPrice) : undefined,
				stopLoss: Number(body.stopLoss) > 0 ? Number(body.stopLoss) : undefined,
				takeProfit: body.takeProfit === null || body.takeProfit === "" ? null : (Number(body.takeProfit) > 0 ? Number(body.takeProfit) : undefined),
			});
			return c.json(result, result.success ? 200 : 400);
		} catch (e: any) {
			return c.json({ success: false, allowed: false, message: String(e?.message || e) }, 500);
		}
	});

	app.post("/api/tokenized-stock-contracts/open", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
			const side: TokenizedStockContractSide =
				String(body.side || "long").toLowerCase() === "short" ? "short" : "long";
			const result = await executeTokenizedStockManualOpen({
				symbol: String(body.symbol || ""),
				side,
				leverage: body.leverage !== undefined ? Number(body.leverage) : undefined,
				marginUsdt: Number(body.marginUsdt ?? body.amountUsdt ?? 0),
				executionType: String(body.executionType || "market").toLowerCase() === "limit" ? "limit" : "market",
				limitPrice: Number(body.limitPrice) > 0 ? Number(body.limitPrice) : undefined,
				stopLoss: Number(body.stopLoss ?? 0),
				takeProfit: body.takeProfit === null || body.takeProfit === "" ? null : (Number(body.takeProfit) > 0 ? Number(body.takeProfit) : undefined),
				ttlMinutes: Number(body.ttlMinutes) > 0 ? Number(body.ttlMinutes) : undefined,
				pauseAutoManage: body.pauseAutoManage === true,
				idempotencyKey: c.req.header("Idempotency-Key") || (body.idempotencyKey ? String(body.idempotencyKey) : undefined),
			});
			openOrdersCache = null;
			return c.json(result, result.success ? 200 : 400);
		} catch (e: any) {
			return c.json({ success: false, message: String(e?.message || e) }, 500);
		}
	});

	app.post("/api/tokenized-stock-contracts/positions/:positionId/close", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const body = await c.req.json().catch(() => ({}));
			const result = await executeTokenizedStockContractClose({
				positionId: c.req.param("positionId"),
				percent: body?.percent === undefined ? 100 : Number(body.percent),
				price: Number(body?.price) > 0 ? Number(body.price) : undefined,
				source: "dashboard_manual",
				idempotencyKey: c.req.header("Idempotency-Key") || (body?.idempotencyKey ? String(body.idempotencyKey) : undefined),
			});
			return c.json({ success: result.success, message: result.message, result }, result.success ? 200 : 400);
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.get("/api/tokenized-stock-contracts/resting-orders", async (c) => {
		try {
			const activeOnly = String(c.req.query("activeOnly") || "false").toLowerCase() === "true";
			const symbol = c.req.query("symbol") || undefined;
			const limit = Number(c.req.query("limit") || 30);
			const orders = await listTokenizedStockRestingOrders({ activeOnly, symbol, limit });
			return c.json({ success: true, orders });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.post("/api/tokenized-stock-contracts/resting-orders", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
			const side: TokenizedStockContractSide =
				String(body.side || "long").toLowerCase() === "short" ? "short" : "long";
			const result = await placeTokenizedStockRestingOrder({
				symbol: String(body.symbol || ""),
				side,
				limitPrice: Number(body.limitPrice),
				stopLoss: Number(body.stopLoss),
				takeProfit: Number(body.takeProfit) > 0 ? Number(body.takeProfit) : undefined,
				leverage: Number(body.leverage || 2),
				marginUsdt: Number(body.marginUsdt),
				confidence: Number(body.confidence ?? 0.85),
				ttlMinutes: Number(body.ttlMinutes) > 0 ? Number(body.ttlMinutes) : undefined,
				invalidationPrice: Number(body.invalidationPrice) > 0 ? Number(body.invalidationPrice) : undefined,
				strategy: body.strategy ? String(body.strategy) : undefined,
				source: "dashboard_manual_gtx",
				intentNote: body.intentNote ? String(body.intentNote) : "美股工作台手动 Post-Only(GTX) 挂单",
			});
			return c.json({ success: result.success, result }, result.success ? 200 : 400);
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.post("/api/tokenized-stock-contracts/resting-orders/:orderId/cancel", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
			const result = await cancelTokenizedStockRestingOrder({
				id: c.req.param("orderId"),
				reason: body?.reason ? String(body.reason) : "dashboard_manual_cancel",
			});
			openOrdersCache = null;
			return c.json({ success: result.success, message: result.message, result }, result.success ? 200 : 400);
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.patch("/api/tokenized-stock-contracts/resting-orders/:orderId", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
			const result = await modifyTokenizedStockRestingOrder({
				id: c.req.param("orderId"),
				limitPrice: body.limitPrice !== undefined ? Number(body.limitPrice) : undefined,
				stopLoss: body.stopLoss !== undefined ? Number(body.stopLoss) : undefined,
				takeProfit: body.takeProfit === null ? null : body.takeProfit !== undefined ? Number(body.takeProfit) : undefined,
				extendMinutes: body.extendMinutes !== undefined ? Number(body.extendMinutes) : undefined,
				ttlMinutes: body.ttlMinutes !== undefined ? Number(body.ttlMinutes) : undefined,
			});
			openOrdersCache = null;
			return c.json({ success: result.success, result, message: result.message }, result.success ? 200 : 400);
		} catch (e: any) {
			return c.json({ success: false, message: String(e?.message || e) }, 500);
		}
	});

	app.patch("/api/tokenized-stock-contracts/positions/:positionId/protection", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
			const result: any = await updateTokenizedStockPositionProtection({
				positionId: c.req.param("positionId"),
				stopLoss: body.stopLoss !== undefined ? Number(body.stopLoss) : undefined,
				takeProfit: body.takeProfit === null ? null : body.takeProfit !== undefined ? Number(body.takeProfit) : undefined,
				moveToBreakeven: body.moveToBreakeven === true,
				pauseAutoManage: body.pauseAutoManage === true,
				confirmHighRisk: body.confirmHighRisk === true,
			});
			return c.json(result, result.success ? 200 : result.requiresHighRiskConfirm ? 409 : 400);
		} catch (e: any) {
			return c.json({ success: false, message: String(e?.message || e) }, 500);
		}
	});

	app.post("/api/tokenized-stock-contracts/positions/:positionId/add/preview", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
			const result = await previewTokenizedStockPositionAdd({
				positionId: c.req.param("positionId"),
				marginUsdt: body.marginUsdt !== undefined ? Number(body.marginUsdt) : undefined,
				addPercent: body.addPercent !== undefined ? Number(body.addPercent) : undefined,
				executionType: body.executionType === "limit" ? "limit" : "market",
				limitPrice: body.limitPrice !== undefined ? Number(body.limitPrice) : undefined,
			});
			return c.json(result, result.success ? 200 : 400);
		} catch (e: any) {
			return c.json({ success: false, message: String(e?.message || e) }, 500);
		}
	});

	app.post("/api/tokenized-stock-contracts/positions/:positionId/add", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
			const result: any = await executeTokenizedStockPositionAdd({
				positionId: c.req.param("positionId"),
				marginUsdt: body.marginUsdt !== undefined ? Number(body.marginUsdt) : undefined,
				addPercent: body.addPercent !== undefined ? Number(body.addPercent) : undefined,
				executionType: body.executionType === "limit" ? "limit" : "market",
				limitPrice: body.limitPrice !== undefined ? Number(body.limitPrice) : undefined,
				ttlMinutes: body.ttlMinutes !== undefined ? Number(body.ttlMinutes) : undefined,
				confirmHighRisk: body.confirmHighRisk === true,
			});
			openOrdersCache = null;
			return c.json(result, result.success ? 200 : result.requiresHighRiskConfirm ? 409 : 400);
		} catch (e: any) {
			return c.json({ success: false, message: String(e?.message || e) }, 500);
		}
	});

	app.patch("/api/tokenized-stock-contracts/positions/:positionId/timeout", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
			const result: any = await updateTokenizedStockPositionTimeout({
				positionId: c.req.param("positionId"),
				deltaHours: body.deltaHours !== undefined ? Number(body.deltaHours) : undefined,
				expiresAtMs: body.expiresAtMs === null ? null : body.expiresAtMs !== undefined ? Number(body.expiresAtMs) : undefined,
				disableAutoTimeout: body.disableAutoTimeout !== undefined ? Boolean(body.disableAutoTimeout) : undefined,
				allowOvernight: body.allowOvernight !== undefined ? Boolean(body.allowOvernight) : undefined,
				pauseAutoManage: body.pauseAutoManage !== undefined ? Boolean(body.pauseAutoManage) : undefined,
				confirmHighRisk: body.confirmHighRisk === true,
			});
			return c.json(result, result.success ? 200 : result.requiresHighRiskConfirm ? 409 : 400);
		} catch (e: any) {
			return c.json({ success: false, message: String(e?.message || e) }, 500);
		}
	});

	app.post("/api/tokenized-stock-contracts/positions/:positionId/verify-protection", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const result = await verifyTokenizedStockPositionProtection(c.req.param("positionId"));
			return c.json(result, result.success ? 200 : 400);
		} catch (e: any) {
			return c.json({ success: false, message: String(e?.message || e) }, 500);
		}
	});

	app.get("/api/tokenized-stock-contracts/candles", async (c) => {
		try {
			const normalized = normalizeTokenizedStockContract(String(c.req.query("symbol") || ""));
			if (!normalized.contract) return c.json({ success: false, message: "缺少 symbol" }, 400);
			const interval = String(c.req.query("interval") || "5m").toLowerCase();
			const allowedIntervals = new Set(["1m", "3m", "5m", "15m", "30m", "1h", "4h", "1d"]);
			const safeInterval = allowedIntervals.has(interval) ? interval : "5m";
			const limit = Math.max(
				1,
				Math.min(500, Number.parseInt(c.req.query("limit") || "200", 10) || 200),
			);
			const client = tokenizedStockContractClient || await createTokenizedStockContractMarketClient();
			if (!client.getFuturesCandles) {
				return c.json({ success: false, message: "当前交易所客户端不支持 K 线接口" }, 500);
			}
			const rawCandles = await sharedMarketDataCache.getCandles(
				normalized.contract,
				safeInterval,
				limit,
				client,
			);
			const candles = (Array.isArray(rawCandles) ? rawCandles : [])
				.map(normalizeTokenizedContractCandle)
				.filter((item) => item.open > 0 && item.high > 0 && item.low > 0 && item.close > 0);
			return c.json({
				success: true,
				symbol: normalized.symbol,
				contract: normalized.contract,
				interval: safeInterval,
				limit,
				candles,
			});
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.get("/api/tokenized-stock-contracts/orderbook", async (c) => {
		try {
			const normalized = normalizeTokenizedStockContract(String(c.req.query("symbol") || ""));
			if (!normalized.contract) return c.json({ success: false, message: "缺少 symbol" }, 400);
			const limit = Math.max(
				1,
				Math.min(50, Number.parseInt(c.req.query("limit") || "10", 10) || 10),
			);
			const client = tokenizedStockContractClient || await createTokenizedStockContractMarketClient();
			if (!client.getOrderBook) {
				return c.json({ success: false, message: "当前交易所客户端不支持盘口接口" }, 500);
			}
			const [rawOrderBook, rawTicker] = await Promise.all([
				client.getOrderBook(normalized.contract, limit),
				client.getFuturesTicker
					? client.getFuturesTicker(normalized.contract).catch(() => null)
					: Promise.resolve(null),
			]);
			const normalizedOrderBook = summarizeOrderBook(rawOrderBook);
			const lastPrice = Number(rawTicker?.last ?? rawTicker?.price ?? 0) || normalizedOrderBook.summary?.mid || null;
			const markPrice = Number(rawTicker?.markPrice ?? rawTicker?.mark_price ?? 0) || null;
			const indexPrice = Number(rawTicker?.indexPrice ?? rawTicker?.index_price ?? 0) || null;
			const indexDeviationBps =
				lastPrice && indexPrice && indexPrice > 0
					? Number((((lastPrice - indexPrice) / indexPrice) * 10_000).toFixed(2))
					: null;
			const fundingRate =
				rawTicker?.fundingRate !== undefined && Number.isFinite(Number(rawTicker.fundingRate))
					? Number(rawTicker.fundingRate)
					: null;
			const quoteVolume24h =
				rawTicker?.quoteVolume24h !== undefined && Number.isFinite(Number(rawTicker.quoteVolume24h))
					? Number(rawTicker.quoteVolume24h)
					: null;
			const changePercent24h =
				rawTicker?.changePercent24h !== undefined && Number.isFinite(Number(rawTicker.changePercent24h))
					? Number(rawTicker.changePercent24h)
					: null;
			return c.json({
				success: true,
				symbol: normalized.symbol,
				contract: normalized.contract,
				limit,
				lastPrice,
				markPrice,
				indexPrice,
				indexDeviationBps,
				fundingRate,
				quoteVolume24h,
				changePercent24h,
				...normalizedOrderBook,
			});
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.get("/api/tokenized-stock-contracts/context", async (c) => {
		try {
			const symbol = String(c.req.query("symbol") || "");
			const normalized = normalizeTokenizedStockContract(symbol);
			if (!normalized.symbol) return c.json({ success: false, message: "缺少 symbol" }, 400);
			const snapshot = await getLatestTokenizedStockContextSnapshot(normalized.symbol);
			return c.json({
				success: true,
				symbol: normalized.symbol,
				snapshot,
			});
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.get("/api/tokenized-stock-contracts/context/status", async (c) => {
		try {
			const status = await getTokenizedStockContextStatus();
			return c.json({ success: true, ...status });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.post("/api/tokenized-stock-contracts/context/run", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;

		try {
			const client = tokenizedStockContractClient || await createTokenizedStockContractMarketClient();
			if (!client.getFuturesCandles) {
				return c.json({ success: false, message: "当前交易所客户端不支持 K 线接口" }, 500);
			}
			const result = await runTokenizedStockContextScan({
				candleClient: client as Pick<IExchangeClient, "getFuturesCandles">,
			});
			return c.json({ success: result.status !== "failed", result });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.get("/api/tokenized-stock-contracts/config", async (c) => {
		try {
			const [settings, context] = await Promise.all([
				getTokenizedStockContractSettings(),
				getTokenizedStockContextConfig(),
			]);
			return c.json({
				success: true,
				config: settingsToTokenizedStockContractConfigPayload(settings),
				settings,
				context,
			});
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.post("/api/tokenized-stock-contracts/config", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;

		try {
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
			const prevSettings = await getTokenizedStockContractSettings();
			const config = normalizeTokenizedStockContractConfigPayload(body);
			const requestingLive = config.executionMode === "live" || config.liveEnabled;
			const wasAlreadyLive = prevSettings.executionMode === "live" && prevSettings.liveEnabled;
			if (requestingLive && !wasAlreadyLive) {
				if (!isTokenizedStockLiveExecutionAllowed()) {
					return c.json(
						{
							success: false,
							error: "服务器未开启环境变量 TOKENIZED_STOCK_ALLOW_LIVE_EXECUTION=true，禁止启用美股永续正式盘实盘",
						},
						403,
					);
				}
				const confirmation = String(body.confirmation || "").trim();
				if (confirmation !== TOKENIZED_STOCK_LIVE_EXECUTION_PHRASE) {
					return c.json(
						{
							success: false,
							error: `启用美股永续正式盘实盘必须逐字输入确认短语：${TOKENIZED_STOCK_LIVE_EXECUTION_PHRASE}`,
						},
						400,
					);
				}
			}
			const updates: Record<string, string> = {
				TOKENIZED_STOCK_CONTRACT_ENABLED: config.enabled ? "true" : "false",
				TOKENIZED_STOCK_CONTRACT_WATCHLIST: config.watchlist,
				TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE: config.executionMode,
				TOKENIZED_STOCK_CONTRACT_BUDGET_USDT: String(config.budgetUsdt),
				TOKENIZED_STOCK_CONTRACT_MAX_LEVERAGE: String(config.maxLeverage),
				TOKENIZED_STOCK_CONTRACT_MAX_SYMBOL_MARGIN_PCT: String(config.maxSymbolMarginPct),
				TOKENIZED_STOCK_CONTRACT_MAX_TOTAL_MARGIN_PCT: String(config.maxTotalMarginPct),
				TOKENIZED_STOCK_CONTRACT_LIVE_ENABLED: config.liveEnabled ? "true" : "false",
				TOKENIZED_STOCK_CONTRACT_RISK_PERCENT: String(config.riskPercent),
				TOKENIZED_STOCK_CONTRACT_STOP_ATR_MULT: String(config.stopAtrMult),
				TOKENIZED_STOCK_CONTRACT_TP_R_MULTIPLE: String(config.takeProfitRMultiple),
				TOKENIZED_STOCK_CONTRACT_MAX_HOLDING_HOURS: String(config.maxHoldingHours),
				TOKENIZED_STOCK_CONTRACT_MAX_CONCURRENT_POSITIONS: String(config.maxConcurrentPositions),
				TOKENIZED_STOCK_CONTRACT_DECISION_MODE: String(config.decisionMode || "quant_ai"),
				TOKENIZED_STOCK_CONTRACT_ENABLED_STRATEGIES: Array.isArray(config.enabledStrategies)
					? config.enabledStrategies.join(",")
					: "trend_pullback,volatility_breakout,midterm_4h_trend",
				TOKENIZED_STOCK_CONTRACT_WEEKEND_GUARD: String(config.weekendGuardMode || "block_new"),
				TOKENIZED_STOCK_CONTRACT_MAX_SECTOR_POSITIONS: String(config.maxSectorPositions ?? 1),
				TOKENIZED_STOCK_CONTRACT_ALLOW_OVERNIGHT_ENTRIES: config.allowOvernightEntries ? "true" : "false",
				TOKENIZED_STOCK_CONTRACT_BREAKEVEN_R_MULTIPLE: String(config.breakevenRMultiple ?? 1.2),
				TOKENIZED_STOCK_CONTRACT_RESTING_LIMIT_ENABLED: config.restingLimitEnabled ? "true" : "false",
				TOKENIZED_STOCK_CONTRACT_RESTING_MAX_CONCURRENT: String(config.restingMaxConcurrent ?? 2),
				TOKENIZED_STOCK_CONTRACT_RESTING_MAX_TTL_MINUTES: String(config.restingMaxTtlMinutes ?? 120),
				TOKENIZED_STOCK_CONTRACT_RESTING_MAX_DISTANCE_PCT: String(config.restingMaxDistancePct ?? 3.0),
				TOKENIZED_STOCK_CONTRACT_PREMARKET_GATE_MODE: String(config.preMarketGateMode || "balanced"),
				TOKENIZED_STOCK_CONTRACT_PREMARKET_AI_ADVISOR: config.preMarketAiAdvisorEnabled === false ? "false" : "true",
			};
			const hasContextObject =
				body.context && typeof body.context === "object" && !Array.isArray(body.context);
			const contextBody = hasContextObject
				? (body.context as Record<string, unknown>)
				: body;
			if (
				contextBody.contextEnabled !== undefined ||
				contextBody.enabledContext !== undefined ||
				(hasContextObject && contextBody.enabled !== undefined)
			) {
				const raw =
					contextBody.contextEnabled ??
					contextBody.enabledContext ??
					(hasContextObject ? contextBody.enabled : undefined);
				updates.TOKENIZED_STOCK_CONTEXT_ENABLED = raw ? "true" : "false";
			}
			if (contextBody.contextFeedUrls !== undefined) {
				updates.TOKENIZED_STOCK_CONTEXT_FEED_URLS = String(contextBody.contextFeedUrls || "");
			}
			if (contextBody.contextIntervalMinutes !== undefined) {
				updates.TOKENIZED_STOCK_CONTEXT_INTERVAL_MINUTES = String(contextBody.contextIntervalMinutes || 60);
			}
			if (contextBody.contextLookbackHours !== undefined) {
				updates.TOKENIZED_STOCK_CONTEXT_LOOKBACK_HOURS = String(contextBody.contextLookbackHours || 72);
			}
			if (contextBody.contextMaxItemsPerSymbol !== undefined) {
				updates.TOKENIZED_STOCK_CONTEXT_MAX_ITEMS_PER_SYMBOL = String(contextBody.contextMaxItemsPerSymbol || 12);
			}
			if (contextBody.contextPromptMaxChars !== undefined) {
				updates.TOKENIZED_STOCK_CONTEXT_PROMPT_MAX_CHARS = String(contextBody.contextPromptMaxChars || 2400);
			}
			if (contextBody.contextModelName !== undefined) {
				updates.TOKENIZED_STOCK_CONTEXT_MODEL_NAME = String(contextBody.contextModelName || "");
			}
			if (contextBody.contextRetentionDays !== undefined) {
				updates.TOKENIZED_STOCK_CONTEXT_RETENTION_DAYS = String(contextBody.contextRetentionDays || 14);
			}
			if (contextBody.underlyingMap !== undefined) {
				updates.TOKENIZED_STOCK_UNDERLYING_MAP = String(contextBody.underlyingMap || "{}");
			}
			await saveRuntimeConfigValues(updates);
            stopTokenizedStockContractLoop();
            stopTokenizedStockContextScheduler();
            if (config.enabled && await isTradingLoopsEnabled()) {
                await startTokenizedStockContractLoop();
                await restartTokenizedStockContextScheduler();
            }
			const [settings, context] = await Promise.all([
				getTokenizedStockContractSettings(),
				getTokenizedStockContextConfig(),
			]);
			return c.json({
				success: true,
				config: settingsToTokenizedStockContractConfigPayload(settings),
				settings,
				context,
			});
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.get("/api/tokenized-stock-contracts/risk", async (c) => {
		try {
			const side =
				String(c.req.query("side") || "long").toLowerCase() === "short"
					? "short"
					: "long";
			const risk = await evaluateTokenizedStockContractRisk({
				symbol: String(c.req.query("symbol") || ""),
				side: side as TokenizedStockContractSide,
				leverage: Number(c.req.query("leverage") || 0),
				marginUsdt: Number(c.req.query("marginUsdt") || 0),
				confidence: Number(c.req.query("confidence") || 0),
				market: {
					price: Number(c.req.query("price") || 0),
					bid: Number.isFinite(Number(c.req.query("bid")))
						? Number(c.req.query("bid"))
						: undefined,
					ask: Number.isFinite(Number(c.req.query("ask")))
						? Number(c.req.query("ask"))
						: undefined,
					depthUsdt: Number.isFinite(Number(c.req.query("depthUsdt")))
						? Number(c.req.query("depthUsdt"))
						: undefined,
					referencePrice: Number.isFinite(Number(c.req.query("referencePrice")))
						? Number(c.req.query("referencePrice"))
						: undefined,
					referenceStale:
						String(c.req.query("referenceStale") || "false").toLowerCase() ===
						"true",
				},
			});
			return c.json({ success: true, risk });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.post("/api/paper-trading/config", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok) return c.json({ success: false, message: auth.message }, 403);
			const body = await c.req.json();
			const runtimeUpdates: Record<string, string> = {};
			const feeRate = Number(body?.feeRate);
			if (Number.isFinite(feeRate) && feeRate >= 0) runtimeUpdates.PAPER_TRADING_FEE_RATE = String(feeRate);
			const tickIntervalMs = Number(body?.tickIntervalMs);
			if (Number.isFinite(tickIntervalMs) && tickIntervalMs >= 5000) runtimeUpdates.PAPER_TRADING_TICK_INTERVAL_MS = String(tickIntervalMs);
			const nowIso = new Date().toISOString();
			for (const [key, value] of Object.entries(runtimeUpdates)) {
				await dbClient.execute({
					sql: "INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)",
					args: [`runtime:${key}`, value, nowIso],
				});
				process.env[key] = value;
			}
			if (Object.keys(runtimeUpdates).length > 0) setRuntimeConfigOverrides(runtimeUpdates);
			const state = await configurePaperTrading({ enabled: body?.enabled });
			if (runtimeUpdates.PAPER_TRADING_TICK_INTERVAL_MS) restartPaperTradingTicker();
			return c.json({ success: true, state });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.post("/api/paper-trading/tick", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok) return c.json({ success: false, message: auth.message }, 403);
			const body = await c.req.json();
			const prices = body?.prices && typeof body.prices === "object" ? body.prices : {};
			await updatePaperTradingPrices(prices, "frontend_tick");
			return c.json({ success: true, state: await getPaperTradingState() });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.post("/api/paper-trading/close-all", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok) return c.json({ success: false, message: auth.message }, 403);
			const state = await closeAllPaperPositions("manual_paper_close_all");
			return c.json({ success: true, state });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.post("/api/paper-trading/reset", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok) return c.json({ success: false, message: auth.message }, 403);
			const body = await c.req.json().catch(() => ({}));
			const state = await resetPaperTrading(Number(body?.balance || 1000));
			return c.json({ success: true, state });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.post("/api/telegram/chat-id-guide", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok) return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json().catch(() => ({}));
			const normalizeBotToken = (raw: string) => raw.trim()
				.replace(/^https:\/\/api\.telegram\.org\/bot/i, "")
				.replace(/\/getUpdates.*$/i, "")
				.replace(/^bot/i, "")
				.trim();
			const inputToken = normalizeBotToken(String(body?.botToken || ""));
			const storedToken = normalizeBotToken(await getRuntimeString("NOTIFICATION_TELEGRAM_BOT_TOKEN", process.env.NOTIFICATION_TELEGRAM_BOT_TOKEN || ""));
			const botToken = inputToken || storedToken;
			if (!botToken) return c.json({ success: false, message: "请先配置 Telegram Bot Token" }, 400);
			if (!/^\d+:[A-Za-z0-9_-]+$/.test(botToken)) return c.json({ success: false, message: "Bot Token 格式不正确。请粘贴 BotFather 给出的完整 token，不是机器人用户名" }, 400);
			const res = await fetch(`https://api.telegram.org/bot${botToken}/getUpdates`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ timeout: 0, allowed_updates: ["message"] }),
			});
			if (!res.ok) {
				const detail = await res.text().catch(() => "");
				const message = res.status === 404 ? "Bot Token 无效或未保存，请确认 token 来自 BotFather" : `Telegram getUpdates 失败: HTTP ${res.status}`;
				return c.json({ success: false, message, detail }, 502);
			}
			const data: any = await res.json();
			const chats = Array.isArray(data?.result)
				? data.result
					.map((item: any) => item?.message?.chat)
					.filter(Boolean)
					.map((chat: any) => ({ id: String(chat.id), type: chat.type || "", title: chat.title || chat.username || [chat.first_name, chat.last_name].filter(Boolean).join(" ") || String(chat.id) }))
				: [];
			const unique = Array.from(new Map(chats.map((chat: any) => [chat.id, chat])).values());
			return c.json({ success: true, chats: unique });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.post("/api/notifications/test", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok) return c.json({ success: false, message: auth.message }, 403);

			const delivery = await sendNotification({
				type: "notification.test",
				level: "info",
				title: "通知测试",
				message: "quant.ai 通知通道测试成功",
				data: { source: "dashboard", timestamp: new Date().toISOString() },
			});
			if (delivery.delivered === 0) {
				return c.json(
					{
						success: false,
						message: "通知通道未投递成功，请检查配置和网络",
						delivery,
					},
					502,
				);
			}
			return c.json({ success: true, delivery });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.post("/api/config/llm/test", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;

		const startedAt = Date.now();
		const timeoutMs = 15000;
		try {
			const body = await c.req.json().catch(() => ({}));
			const savedConfig = await readRuntimeLlmConfig();
			const modelName = String(body?.modelName || savedConfig.modelName).trim();
			const rawBaseUrl = String(body?.baseUrl || savedConfig.baseUrl).trim();
			const suppliedKey = typeof body?.apiKey === "string" ? body.apiKey.trim() : "";
			const apiKey = suppliedKey || savedConfig.apiKey;

			if (!modelName) {
				return c.json({ success: false, message: "LLM 模型名不能为空" }, 400);
			}
			if (!rawBaseUrl) {
				return c.json({ success: false, message: "LLM Base URL 不能为空" }, 400);
			}
			const baseUrl = normalizeLlmTestBaseUrl(rawBaseUrl);
			if (!baseUrl) {
				return c.json({ success: false, message: "LLM Base URL 必须是有效的 HTTPS 服务地址" }, 400);
			}
			if (!apiKey) {
				return c.json(
					{
						success: false,
						message: "LLM API Key 未配置，请先填写或保存 OPENAI_API_KEY",
					},
					400,
				);
			}
			if (!isAllowedLlmTestBaseUrl(baseUrl)) {
				return c.json({ success: false, message: "LLM Base URL 未列入连接测试允许列表" }, 400);
			}
			if (!suppliedKey && baseUrl !== normalizeLlmTestBaseUrl(savedConfig.baseUrl)) {
				return c.json({ success: false, message: "更换 LLM 服务地址时，请输入该服务的 API Key" }, 400);
			}
			const config: LlmClientConfig = { modelName, baseUrl, apiKey };

			const controller = new AbortController();
			const timer = setTimeout(() => {
				controller.abort(new Error(`LLM 连接测试超时：${timeoutMs / 1000}s`));
			}, timeoutMs);
			try {
				const openai = createOpenAIClient(config, createLlmTestFetch(config.baseUrl));
				const response = await generateText({
					model: openai.chat(config.modelName),
					prompt: "请只回复 OK，用于 quant.ai LLM 配置连通性测试。",
					temperature: 0,
					maxOutputTokens: 8,
					abortSignal: controller.signal,
				});
				const outputPreview =
					String(response.text || "").trim().slice(0, 80) || "空响应";
				return c.json({
					success: true,
					message: "LLM 连接测试成功",
					modelName: config.modelName,
					baseUrl: config.baseUrl,
					latencyMs: Date.now() - startedAt,
					outputPreview,
				});
			} finally {
				clearTimeout(timer);
			}
		} catch (e: unknown) {
			const error = e as { message?: unknown };
			const message = String(error?.message || e || "未知错误");
			return c.json(
				{
					success: false,
					message: `LLM 连接测试失败：${message}`,
					latencyMs: Date.now() - startedAt,
				},
				502,
			);
		}
	});

	app.post("/api/ops/risk-drill", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok) return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json();
			const scenario = String(body?.scenario || "");
			const account = getLatestAccountSnapshot();
			const scannerStats = getMarketScanner().getStats();
			const positions = getLatestPositionsSnapshot() || [];
			const handlers: Record<string, () => Record<string, unknown> | Promise<Record<string, unknown>>> = {
				account_drawdown: async () => {
					const { policy, warningThreshold, noNewThreshold } = await readAccountRiskPolicy(dbClient);
					const live = getLatestLiveAccountRisk();
					const peak = live?.peakEquity ?? account?.totalBalance;
					const thresholds = { warning: warningThreshold, noNewPosition: noNewThreshold, forceClose: policy.drawdownPercent };
					if (typeof peak !== "number" || !Number.isFinite(peak) || peak <= 0)
						return { action: "risk_basis_unavailable", drawdown: null, thresholds };
					const equity = peak * 0.7;
					const decision = evaluateAccountSafetySnapshot({ protocol: 1, currentEquity: equity,
						initialEquity: live?.baselineEquity ?? peak, peakEquity: peak, policy });
					const drawdown = decision.drawdownPercent;
					return {
						action: decision.selected ? "force_close_all" : drawdown >= noNewThreshold ? "block_new_positions"
							: drawdown >= warningThreshold ? "warn" : "pass",
						reasonCode: decision.selected, drawdown, thresholds,
					};
				},
				order_failure: () => ({ action: "reject_and_log", affectedPositions: positions.length, retry: false }),
				exchange_disconnect: () => ({ action: "keep_risk_monitors_alive_and_surface_error", scannerRunning: scannerStats.isRunning }),
				price_crash: () => ({ action: "position_level_stop_loss_or_extreme_stop", openPositions: positions.length, extremeStopLossPercent: RISK_PARAMS.EXTREME_STOP_LOSS_PERCENT }),
				websocket_no_data: () => ({ action: "fallback_to_rest", scannerLastProcessTime: scannerStats.dataAggregator?.lastProcessTime || null }),
			};
			const run = handlers[scenario];
			if (!run) return c.json({ success: false, message: "无效演练场景" }, 400);
			return c.json({ success: true, scenario, dryRun: true, result: await run(), timestamp: new Date().toISOString() });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	// 信号质量指标
	app.get("/api/metrics/signals", async (c) => {
		try {
			const data = metricSnapshot("signals:");
			return c.json({
				success: true,
				metrics: data,
				timestamp: new Date().toISOString(),
			});
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	// 运行时参数（system_config）
	const RUNTIME_KEYS = new Set([
		"PRICE_SPIKE_PERCENT",
		"VOLUME_SPIKE_MULTIPLIER",
		"ANTI_CHASE_MODE",
		"ANTI_CHASE_EMA_DEVIATION_PCT",
		"ANTI_CHASE_CONSECUTIVE_MOVE_PCT",
		"SCANNER_DIRECT_OPEN_ENABLED",
		"SCANNER_DIRECT_OPEN_MIN_GRADE",
		"SCANNER_DIRECT_OPEN_REQUIRE_DIRECTION",
		"SCANNER_DIRECT_OPEN_USE_ENTRY_WINDOW",
		"SCANNER_DIRECT_OPEN_MAX_LEVERAGE",
		"SCANNER_DIRECT_OPEN_MAX_POSITION_PERCENT",
		"SCANNER_DIRECT_OPEN_COOLDOWN_MS",
		"SCANNER_DIRECT_OPEN_RATE_LIMIT_PER_MINUTE",
		"SCANNER_DIRECT_OPEN_RANKING_ENABLED",
		"SCANNER_DIRECT_OPEN_RANKING_WINDOW_MS",
		"SCANNER_DIRECT_OPEN_TOP_N",
		"SCANNER_DIRECT_OPEN_MAX_PER_DIRECTION",
		"SCANNER_DIRECT_OPEN_MAX_PER_CLUSTER",
		"SCANNER_DIRECT_OPEN_S_POSITION_PERCENT",
		"SCANNER_DIRECT_OPEN_A_POSITION_PERCENT",
		"SCANNER_DIRECT_OPEN_WAIT_POSITION_PERCENT",
		"SCANNER_SHORT_CYCLE_FREQUENCY_ENABLED",
		"SCANNER_SHORT_CYCLE_LLM_FALLBACK_ENABLED",
		"SCANNER_SHORT_CYCLE_FREQUENCY_MODE",
		"SCANNER_LOW_LIQUIDITY_MIN_GRADE",
		"SCANNER_SHORT_CYCLE_SCALP_COOLDOWN_MS",
		"SCANNER_SHORT_CYCLE_SHORT_TERM_COOLDOWN_MS",
		"SCANNER_SHORT_CYCLE_RATE_LIMIT_PER_MINUTE",
		"SCANNER_SHORT_CYCLE_LOSS_WINDOW_MINUTES",
		"SCANNER_SHORT_CYCLE_MAX_RECENT_LOSSES",
		"SCANNER_SHORT_CYCLE_LOSS_PAUSE_MINUTES",
		"SCANNER_POSITION_CYCLE_LLM_MIN_GRADE",
		"SCANNER_POSITION_CYCLE_LLM_MIN_SCORE",
		"SCANNER_POSITION_CYCLE_LLM_MAX_PER_HOUR",
		"SCANNER_SCALP_QUANT_ENABLED",
		"SCANNER_SCALP_QUANT_EXECUTION_MODE",
		"SCANNER_SCALP_QUANT_MIN_SCORE",
		"SCANNER_SCALP_QUANT_COOLDOWN_MS",
		"SCANNER_SCALP_QUANT_MAX_PER_MINUTE",
		"SCANNER_SCALP_QUANT_TOP_N",
		"SCANNER_SCALP_QUANT_RANKING_WINDOW_MS",
		"SCANNER_SCALP_QUANT_LLM_FALLBACK_ENABLED",
		"SCANNER_SCALP_QUANT_AGGRESSIVE_DIRECT_ENABLED",
		"SCANNER_SCALP_QUANT_SHORT_BACKOFF_MS",
		"SCANNER_SCALP_BOOTSTRAP_MAX_OPENED_TRADES",
		"SCANNER_SCALP_MIN_EDGE_BPS",
		"SCANNER_SCALP_MAX_SPREAD_BPS",
		"SCANNER_SCALP_MIN_DEPTH_10BPS_USDT",
		"SCANNER_SCALP_FUNDING_BLACKOUT_MINUTES",
		"SCANNER_SCALP_MAX_PAYING_FUNDING_RATE",
		"SCANNER_SCALP_STRATEGY_FAMILIES",
		"SCANNER_SCALP_RISK_MAX_LEVERAGE",
		"SCANNER_SCALP_RISK_MAX_POSITION_PERCENT",
		"SCANNER_SCALP_RISK_STOP_LOSS_PCT",
		"SCANNER_SCALP_RISK_TAKE_PROFIT_PCT",
		"SCANNER_SCALP_RISK_MAX_CONSECUTIVE_LOSSES",
		"SCANNER_SCALP_RISK_LOSS_PAUSE_MINUTES",
		"SCANNER_SCALP_RISK_MAX_DAILY_LOSS_USDT",
		"SCANNER_SCALP_OPTIMIZATION_REVIEW_ENABLED",
		"SCANNER_SCALP_OPTIMIZATION_INTERVAL_MINUTES",
		"SCANNER_SCALP_OPTIMIZATION_WINDOW_MINUTES",
		"SCANNER_SCALP_OPTIMIZATION_REVIEW_LIMIT",
		"SCANNER_SCALP_OPTIMIZATION_USE_LLM",
		"POSITION_EXIT_LLM_REVIEW_ENABLED",
		"POSITION_EXIT_LLM_REVIEW_PROFILES",
		"POSITION_EXIT_LLM_REVIEW_SOURCES",
		"POSITION_EXIT_LLM_REVIEW_TIMEOUT_MS",
		"POSITION_EXIT_LLM_REVIEW_COOLDOWN_MINUTES",
		"LOW_EFFICIENCY_EXIT_MEDIUM_MIN_MINUTES",
		"LOW_EFFICIENCY_EXIT_LONG_MIN_MINUTES",
		"SCANNER_SCALP_AUTO_DIRECT_ENABLED",
		"SCANNER_SCALP_AUTO_DIRECT_ALLOW_MAINNET",
		"SCANNER_SCALP_AUTO_DIRECT_MIN_CLOSED_TRADES",
		"SCANNER_SCALP_AUTO_DIRECT_MIN_WIN_RATE",
		"SCANNER_SCALP_AUTO_DIRECT_MIN_NET_PNL_USDT",
		"SCANNER_SCALP_AUTO_REVIEW_ON_UNFAVORABLE",
		"SCANNER_SCALP_AUTO_APPLY_LLM_GUARD_UPDATES",
		"SCANNER_AUTO_DRY_RUN_USE_LLM",
		"SCANNER_PRE_LLM_OPEN_GATE_ENABLED",
		"SCANNER_PRE_LLM_GATE_LEVERAGE",
		"SCANNER_PRE_LLM_GATE_AMOUNT_USDT",
		"SCANNER_ALERT_LIMIT_ENABLED",
		"SCANNER_ALERT_LIMIT_SCOPE",
		"SCANNER_ALERT_MAX_PER_SCOPE",
		"SCANNER_ALERT_BATCH_TTL_MINUTES",
		"MARKET_GATE_PROFILE_MODE",
		"TESTNET_GATE_RELAXED",
		"TESTNET_DEPTH_MULTIPLIER_CAP",
		"TESTNET_REALTIME_VOLUME_RATIO_CAP",
		"SCANNER_TIERED_MIN_VOLUME_BY_TIER",
		"SCANNER_TIERED_MAX_SPREAD_BY_TIER",
		"SCANNER_TESTNET_TIERED_MIN_VOLUME",
		"SCANNER_TESTNET_TIERED_MAX_SPREAD_PCT",
		"SMALL_SYMBOL_DIRECT_OPEN_MAX_POSITION_PERCENT",
		"SMALL_SYMBOL_DIRECT_OPEN_MAX_LEVERAGE",
		"MEDIUM_SYMBOL_DIRECT_OPEN_MAX_POSITION_PERCENT",
		"MEDIUM_SYMBOL_DIRECT_OPEN_MAX_LEVERAGE",
		"TOKENIZED_EQUITY_ENABLED",
		"TOKENIZED_EQUITY_PROVIDER",
		"TOKENIZED_EQUITY_MODE",
		"TOKENIZED_EQUITY_LIVE_ENABLED",
		"TOKENIZED_EQUITY_DERIVATIVES_ENABLED",
		"TOKENIZED_EQUITY_MAX_SYMBOL_EXPOSURE_PCT",
		"TOKENIZED_EQUITY_MAX_TOTAL_EXPOSURE_PCT",
		"TOKENIZED_EQUITY_PROOF_MAX_AGE_HOURS",
		"TOKENIZED_EQUITY_MAX_PRICE_DEVIATION_PCT",
		"TOKENIZED_EQUITY_WATCHLIST",
		"TOKENIZED_EQUITY_SYNC_ENABLED",
		"TOKENIZED_EQUITY_SYNC_INTERVAL_MS",
		"TOKENIZED_EQUITY_REFERENCE_PROVIDER",
		"TOKENIZED_EQUITY_REFERENCE_MAX_AGE_MINUTES",
		"TOKENIZED_EQUITY_AUTO_PAPER_ENABLED",
		"TOKENIZED_EQUITY_AUTO_MIN_GRADE",
		"TOKENIZED_EQUITY_AUTO_POSITION_PCT",
		"TOKENIZED_EQUITY_AUTO_MAX_ORDER_USDT",
		"TOKENIZED_EQUITY_AUTO_COOLDOWN_MINUTES",
		"TOKENIZED_EQUITY_REBALANCE_ENABLED",
		"TOKENIZED_EQUITY_TARGET_WEIGHTS_JSON",
		"TOKENIZED_EQUITY_REBALANCE_DRIFT_PCT",
		"TOKENIZED_EQUITY_REBALANCE_MIN_TRADE_USDT",
		"TOKENIZED_EQUITY_REBALANCE_MAX_SUGGESTION_USDT",
		"TOKENIZED_EQUITY_REBALANCE_MODE",
		"TOKENIZED_EQUITY_EXIT_SUGGESTIONS_ENABLED",
		"TOKENIZED_EQUITY_EXIT_TAKE_PROFIT_PCT",
		"TOKENIZED_EQUITY_EXIT_STOP_LOSS_PCT",
		"TOKENIZED_EQUITY_EXIT_MAX_HOLD_HOURS",
		"TOKENIZED_EQUITY_EXIT_MAX_PRICE_DEVIATION_PCT",
		"XSTOCKS_API_BASE_URL",
	]);

	app.get("/api/runtime-config", async (c) => {
		try {
			const keys = Array.from(RUNTIME_KEYS);
			const out: Record<string, string> = {};
			const pickDefault = (key: string) => process.env[key] ?? SYSTEM_DEFAULT_RUNTIME_CONFIG_MAP[key] ?? "";
			for (const k of keys) {
				const res = await dbClient.execute({
					sql: "SELECT value FROM system_config WHERE key = ?",
					args: ["runtime:" + k],
				});
				const v = res.rows?.[0]?.value as string | undefined;
				out[k] = typeof v === "string" ? v : pickDefault(k);
			}
			return c.json({ success: true, config: out });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});

	app.patch("/api/runtime-config", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json();
			const updates = body?.updates || body || {};
			const entries = Object.entries(updates).filter(([k]) =>
				RUNTIME_KEYS.has(k),
			);
			if (entries.length === 0)
				return c.json({ success: false, message: "无允许更新的键" }, 400);
			for (const [k, v] of entries) {
				await dbClient.execute({
					sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
					args: ["runtime:" + k, String(v), new Date().toISOString()],
				});
			}
			setRuntimeConfigOverrides(Object.fromEntries(entries));
			if (
				entries.some(
					([key]) =>
						key.startsWith("TOKENIZED_EQUITY") || key === "XSTOCKS_API_BASE_URL",
				)
			) {
				restartTokenizedEquityDataSync();
			}
			const scalpOptimizationUpdates: Record<string, string> = {};
			for (const [k, v] of entries) {
				if (!SCALP_OPTIMIZATION_RUNTIME_KEYS.includes(k as any)) continue;
				scalpOptimizationUpdates[k] = String(v);
				process.env[k] = String(v);
			}
			if (Object.keys(scalpOptimizationUpdates).length > 0) {
				setRuntimeConfigOverrides(scalpOptimizationUpdates);
				await restartScalpQuantOptimizationScheduler();
			}
			return c.json({ success: true });
		} catch (e: any) {
			return c.json({ success: false, error: String(e?.message || e) }, 500);
		}
	});
	function sign(payloadB64: string, secret: string) {
		const h = createHmac("sha256", secret);
		h.update(payloadB64);
		return b64url(h.digest());
	}
	function getBearerToken(c: Context): string | undefined {
		const bearer = c.req.header("Authorization") || "";
		return bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
	}
	function verifyToken(token: string | undefined, secret: string) {
		if (!token || !secret)
			return { ok: false, message: "认证未启用或令牌缺失" };
		try {
			const [p, s] = String(token).split(".");
			if (!p || !s) return { ok: false, message: "令牌格式错误" };
			const expected = sign(p, secret);
			if (!safeEqualString(s, expected)) return { ok: false, message: "令牌签名错误" };
			const payloadStr = b64urlDecode(p);
			const payload = JSON.parse(payloadStr);
			const expiresAt = payload.exp;
			if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || Date.now() >= expiresAt)
				return { ok: false, message: "令牌已过期" };
			return { ok: true, expiresAt, method: payload.method === "google" ? "google" as const : "password" as const };
		} catch (e: any) {
			return { ok: false, message: e?.message || "令牌校验失败" };
		}
	}
	function isReadRequest(c: Context): boolean {
		return c.req.method === "GET" || c.req.method === "HEAD";
	}
	function setDashboardReadCookie(c: Context, token: string, maxAge: number) {
		const trustProxy = /^(1|true|yes)$/i.test((process.env.TRUST_PROXY_HEADERS || process.env.TRUST_PROXY || "").trim());
		setCookie(c, dashboardReadCookie, token, {
			path: "/api",
			httpOnly: true,
			secure: process.env.NODE_ENV === "production" || new URL(c.req.url).protocol === "https:" ||
				(trustProxy && c.req.header("X-Forwarded-Proto") === "https"),
			sameSite: "Strict",
			maxAge,
		});
	}
	function requireDashboardAuth(c: Context) {
		const secret = process.env.CLOSE_POSITION_PASSWORD || "";
		const read = isReadRequest(c) && !c.req.path.startsWith("/api/agent/v1/");
		const token = getBearerToken(c) ?? (read ? getCookie(c, dashboardReadCookie) : undefined);
		const auth = verifyToken(token, secret);
		if (!auth.ok) return { ok: false, response: c.json({ success: false, message: auth.message }, 403) };
		return { ok: true };
	}

	async function issueDashboardSession(c: Context, secret: string, method: "password" | "google") {
		const ttl = getAuthTokenTtlMs(await getRuntimeString("AUTH_TOKEN_TTL_HOURS", process.env.AUTH_TOKEN_TTL_HOURS || "24"));
		const iat = Date.now();
		const exp = iat + ttl;
		const payload = b64url(JSON.stringify({ iat, exp, method, id: randomBytes(16).toString("base64url") }));
		const token = `${payload}.${sign(payload, secret)}`;
		setDashboardReadCookie(c, token, Math.floor(ttl / 1000));
		return { token, expiresAt: new Date(exp).toISOString() };
	}

	registerGoogleAuthRoutes(app, {
		db: dbClient,
		ensureConfigTable: ensureSystemConfigTable,
		getSession(c) {
			const token = getBearerToken(c);
			const auth = verifyToken(token, process.env.CLOSE_POSITION_PASSWORD || "");
			if (token && auth.ok && auth.method) return { token, method: auth.method };
		},
		issueSession(c) {
			const secret = process.env.CLOSE_POSITION_PASSWORD;
			if (!secret) throw new Error("认证未启用");
			return issueDashboardSession(c, secret, "google");
		},
	});

	async function ensureAgentAuditTable() {
		await dbClient.execute(`CREATE TABLE IF NOT EXISTS agent_tokens (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			name TEXT NOT NULL,
			token_prefix TEXT NOT NULL,
			token_hash TEXT NOT NULL UNIQUE,
			scopes TEXT NOT NULL,
			instruments TEXT NOT NULL DEFAULT '*',
			paper_only INTEGER NOT NULL DEFAULT 1,
			rate_limit_per_min INTEGER NOT NULL DEFAULT 60,
			max_order_notional_usdt REAL NOT NULL DEFAULT 0,
			daily_notional_usdt REAL NOT NULL DEFAULT 0,
			status TEXT NOT NULL DEFAULT 'active',
			expires_at TEXT,
			last_used_at TEXT,
			created_at TEXT NOT NULL
		)`);
		await dbClient.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_tokens_hash ON agent_tokens(token_hash)");
		await dbClient.execute("ALTER TABLE agent_tokens ADD COLUMN max_order_notional_usdt REAL NOT NULL DEFAULT 0").catch(() => {});
		await dbClient.execute("ALTER TABLE agent_tokens ADD COLUMN daily_notional_usdt REAL NOT NULL DEFAULT 0").catch(() => {});
		await dbClient.execute("CREATE INDEX IF NOT EXISTS idx_agent_tokens_status ON agent_tokens(status)");
		await dbClient.execute("CREATE INDEX IF NOT EXISTS idx_agent_tokens_created ON agent_tokens(created_at DESC)");
		await dbClient.execute(`CREATE TABLE IF NOT EXISTS agent_order_usage (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			token_key TEXT NOT NULL,
			token_id INTEGER,
			usage_date TEXT NOT NULL,
			symbol TEXT NOT NULL,
			notional_usdt REAL NOT NULL,
			created_at TEXT NOT NULL
		)`);
		await dbClient.execute("CREATE INDEX IF NOT EXISTS idx_agent_order_usage_token_date ON agent_order_usage(token_key, usage_date)");
		await dbClient.execute(`CREATE TABLE IF NOT EXISTS agent_idempotency (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			token_key TEXT NOT NULL,
			token_id INTEGER,
			route TEXT NOT NULL,
			scope TEXT NOT NULL,
			idempotency_key TEXT NOT NULL,
			request_hash TEXT NOT NULL,
			response_json TEXT NOT NULL,
			status_code INTEGER NOT NULL,
			created_at TEXT NOT NULL,
			UNIQUE(token_key, route, idempotency_key)
		)`);
		await dbClient.execute("CREATE INDEX IF NOT EXISTS idx_agent_idempotency_created ON agent_idempotency(created_at DESC)");
		await dbClient.execute(`CREATE TABLE IF NOT EXISTS agent_jobs (
			job_id TEXT PRIMARY KEY,
			token_key TEXT NOT NULL,
			token_id INTEGER,
			kind TEXT NOT NULL,
			status TEXT NOT NULL,
			request_json TEXT NOT NULL,
			result_json TEXT,
			error TEXT,
			progress_json TEXT,
			idempotency_key TEXT,
			created_at TEXT NOT NULL,
			started_at TEXT,
			finished_at TEXT
		)`);
		await dbClient.execute("CREATE INDEX IF NOT EXISTS idx_agent_jobs_token_created ON agent_jobs(token_key, created_at DESC)");
		await dbClient.execute("CREATE INDEX IF NOT EXISTS idx_agent_jobs_status ON agent_jobs(status)");
		await dbClient.execute("CREATE INDEX IF NOT EXISTS idx_agent_jobs_kind ON agent_jobs(kind)");
		await dbClient.execute(`CREATE TABLE IF NOT EXISTS agent_api_audit (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			created_at TEXT NOT NULL,
			route TEXT NOT NULL,
			scope TEXT NOT NULL,
			status INTEGER NOT NULL,
			message TEXT,
			token_id INTEGER,
			agent_name TEXT,
			method TEXT,
			idempotency_key TEXT,
			duration_ms INTEGER,
			request_summary TEXT,
			response_summary TEXT
		)`);
		await dbClient.execute("ALTER TABLE agent_api_audit ADD COLUMN token_id INTEGER").catch(() => {});
		await dbClient.execute("ALTER TABLE agent_api_audit ADD COLUMN agent_name TEXT").catch(() => {});
		await dbClient.execute("ALTER TABLE agent_api_audit ADD COLUMN method TEXT").catch(() => {});
		await dbClient.execute("ALTER TABLE agent_api_audit ADD COLUMN idempotency_key TEXT").catch(() => {});
		await dbClient.execute("ALTER TABLE agent_api_audit ADD COLUMN duration_ms INTEGER").catch(() => {});
		await dbClient.execute("ALTER TABLE agent_api_audit ADD COLUMN request_summary TEXT").catch(() => {});
		await dbClient.execute("ALTER TABLE agent_api_audit ADD COLUMN response_summary TEXT").catch(() => {});
		await dbClient.execute("CREATE INDEX IF NOT EXISTS idx_agent_api_audit_created ON agent_api_audit(created_at DESC)");
		await dbClient.execute("CREATE INDEX IF NOT EXISTS idx_agent_api_audit_token ON agent_api_audit(token_id)");
	}

	type AgentTokenContext = {
		id?: number;
		name: string;
		scopes: string[];
		instruments: string[];
		paperOnly: boolean;
		rateLimitPerMinute: number;
		maxOrderNotionalUsdt: number;
		dailyNotionalUsdt: number;
		status: string;
		source: "db" | "env";
	};

	function safeJsonPreview(value: unknown, maxLength = 4000): string {
		try {
			const text = JSON.stringify(redactAuditResponse(value));
			return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
		} catch {
			return "";
		}
	}

	function hashAgentToken(token: string): string {
		return createHash("sha256").update(token).digest("hex");
	}

	function stableStringify(value: unknown): string {
		if (value === null || value === undefined) return "null";
		if (typeof value !== "object") return JSON.stringify(value);
		if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
		const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
		return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
	}

	function hashAgentRequest(body: unknown): string {
		return createHash("sha256").update(stableStringify(body ?? {})).digest("hex");
	}

	function safeEqualString(left: string, right: string): boolean {
		const a = Buffer.from(left);
		const b = Buffer.from(right);
		return a.length === b.length && timingSafeEqual(a, b);
	}

	function parseAgentCsv(value: unknown, fallback = ""): string[] {
		const raw = String(value ?? fallback);
		const parts = raw.split(",").map((item) => item.trim()).filter(Boolean);
		return parts.length > 0 ? parts : (fallback ? [fallback] : []);
	}

	function tokenAllowsInstrument(token: AgentTokenContext, symbol: string): boolean {
		if (token.instruments.includes("*")) return true;
		const normalized = String(symbol || "").toUpperCase();
		return token.instruments.some((item) => item.toUpperCase() === normalized);
	}

	const agentRateBuckets = new Map<string, number[]>();

	function checkAgentRateLimit(token: AgentTokenContext): boolean {
		const limit = Math.max(1, Math.floor(Number(token.rateLimitPerMinute || 60)));
		const key = token.id ? `db:${token.id}` : `env:${token.name}`;
		const now = Date.now();
		const windowStart = now - 60_000;
		const bucket = (agentRateBuckets.get(key) || []).filter((timestamp) => timestamp >= windowStart);
		if (bucket.length >= limit) {
			agentRateBuckets.set(key, bucket);
			return false;
		}
		bucket.push(now);
		agentRateBuckets.set(key, bucket);
		return true;
	}

	async function writeAgentAudit(params: {
		route: string;
		scope: string;
		status: number;
		message?: string;
		token?: AgentTokenContext;
		method?: string;
		idempotencyKey?: string;
		durationMs?: number;
		requestSummary?: unknown;
		responseSummary?: unknown;
	}) {
		try {
			await ensureAgentAuditTable();
			await dbClient.execute({
				sql: `INSERT INTO agent_api_audit
					(created_at, route, scope, status, message, token_id, agent_name, method, idempotency_key, duration_ms, request_summary, response_summary)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				args: [
					new Date().toISOString(),
					params.route,
					params.scope,
					params.status,
					params.message || "",
					params.token?.id ?? null,
					params.token?.name || null,
					params.method || null,
					params.idempotencyKey || null,
					Number.isFinite(params.durationMs) ? Math.round(Number(params.durationMs)) : null,
					params.requestSummary === undefined ? null : safeJsonPreview(params.requestSummary),
					params.responseSummary === undefined ? null : safeJsonPreview(params.responseSummary),
				],
			});
		} catch {}
	}

	async function requireAgentScope(c: any, scope: "R" | "B" | "T") {
		const bearer = c.req.header("Authorization") || "";
		const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : "";
		const idempotencyKey = c.req.header("Idempotency-Key") || undefined;
		if (!token) {
			await writeAgentAudit({ route: c.req.path, scope, status: 401, message: "missing_token", method: c.req.method, idempotencyKey });
			return { ok: false, response: c.json({ success: false, message: "Agent token 无效" }, 401) };
		}

		await ensureAgentAuditTable();
		const tokenHash = hashAgentToken(token);
		const tokenResult = await dbClient.execute({
			sql: `SELECT id, name, scopes, instruments, paper_only, rate_limit_per_min,
			             max_order_notional_usdt, daily_notional_usdt, status, expires_at
			      FROM agent_tokens WHERE token_hash = ? LIMIT 1`,
			args: [tokenHash],
		});
		const row = tokenResult.rows[0] as any;
		let tokenContext: AgentTokenContext | undefined;
		if (row) {
			tokenContext = {
				id: Number(row.id),
				name: String(row.name || "agent"),
				scopes: parseAgentCsv(row.scopes),
				instruments: parseAgentCsv(row.instruments, "*"),
				paperOnly: Number(row.paper_only ?? 1) !== 0,
				rateLimitPerMinute: Math.max(1, Math.floor(Number(row.rate_limit_per_min || 60))),
				maxOrderNotionalUsdt: Math.max(0, Number(row.max_order_notional_usdt || 0)),
				dailyNotionalUsdt: Math.max(0, Number(row.daily_notional_usdt || 0)),
				status: String(row.status || "active"),
				source: "db",
			};
			if (tokenContext.status !== "active") {
				await writeAgentAudit({ route: c.req.path, scope, status: 401, message: `token_${tokenContext.status}`, token: tokenContext, method: c.req.method, idempotencyKey });
				return { ok: false, response: c.json({ success: false, message: "Agent token 已停用" }, 401) };
			}
			if (row.expires_at && Date.now() > Date.parse(String(row.expires_at))) {
				await writeAgentAudit({ route: c.req.path, scope, status: 401, message: "token_expired", token: tokenContext, method: c.req.method, idempotencyKey });
				return { ok: false, response: c.json({ success: false, message: "Agent token 已过期" }, 401) };
			}
		} else {
			const configuredToken = process.env.AGENT_API_TOKEN || "";
			if (!configuredToken || !safeEqualString(token, configuredToken)) {
				await writeAgentAudit({ route: c.req.path, scope, status: 401, message: "invalid_token", method: c.req.method, idempotencyKey });
				return { ok: false, response: c.json({ success: false, message: "Agent token 无效" }, 401) };
			}
			tokenContext = {
				name: "env-agent-token",
				scopes: parseAgentCsv(process.env.AGENT_API_SCOPES || "R,B"),
				instruments: ["*"],
				paperOnly: true,
				rateLimitPerMinute: Math.max(1, Math.floor(Number(process.env.AGENT_API_RATE_LIMIT_PER_MIN || 600))),
				maxOrderNotionalUsdt: Math.max(0, Number(process.env.AGENT_API_MAX_ORDER_NOTIONAL_USDT || 0)),
				dailyNotionalUsdt: Math.max(0, Number(process.env.AGENT_API_DAILY_NOTIONAL_USDT || 0)),
				status: "active",
				source: "env",
			};
		}

		if (!tokenContext.scopes.includes(scope)) {
			await writeAgentAudit({ route: c.req.path, scope, status: 403, message: "scope_denied", token: tokenContext, method: c.req.method, idempotencyKey });
			return { ok: false, response: c.json({ success: false, message: `Agent scope ${scope} 未授权` }, 403) };
		}
		if (!checkAgentRateLimit(tokenContext)) {
			await writeAgentAudit({ route: c.req.path, scope, status: 429, message: "rate_limited", token: tokenContext, method: c.req.method, idempotencyKey });
			return { ok: false, response: c.json({ success: false, message: "Agent token 请求过于频繁" }, 429) };
		}
		if (tokenContext.id) {
			await dbClient.execute({
				sql: "UPDATE agent_tokens SET last_used_at = ? WHERE id = ?",
				args: [new Date().toISOString(), tokenContext.id],
			}).catch(() => {});
		}
		return { ok: true, token: tokenContext };
	}

	async function requireAgentAdmin(c: any) {
		const secret = process.env.CLOSE_POSITION_PASSWORD || "";
		const bearer = c.req.header("Authorization") || "";
		const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
		const auth = verifyToken(token, secret);
		if (!auth.ok) return { ok: false, response: c.json({ success: false, message: auth.message }, 403) };
		return { ok: true };
	}

	function normalizeAgentScopes(value: unknown): string[] {
		const allowed = new Set(["R", "B", "T"]);
		const scopes = Array.isArray(value) ? value.map(String) : parseAgentCsv(value || "R,B");
		const normalized = Array.from(new Set(scopes.map((item) => item.trim().toUpperCase()).filter((item) => allowed.has(item))));
		return normalized.length > 0 ? normalized : ["R"];
	}

	function buildAgentTokenPlain(): string {
		return `nof1_agent_${randomBytes(32).toString("hex")}`;
	}

	function agentTokenKey(token: AgentTokenContext): string {
		return token.id ? `db:${token.id}` : `env:${token.name}`;
	}

	function getDashboardBacktestToken(): AgentTokenContext {
		return {
			name: "dashboard-backtest",
			scopes: ["R", "B"],
			instruments: ["*"],
			paperOnly: true,
			rateLimitPerMinute: 60,
			maxOrderNotionalUsdt: 0,
			dailyNotionalUsdt: 0,
			status: "active",
			source: "env",
		};
	}

	function estimateAgentPaperOrderNotional(state: Awaited<ReturnType<typeof getPaperTradingState>>, symbol: string, grade: string): number {
		if (!state.enabled) return 0;
		const gradeWeight: Record<string, number> = { S: 3, A: 2, B: 1 };
		const signalWeight = gradeWeight[String(grade || "A").toUpperCase()] || 0;
		let notional = 0;
		for (const strategy of state.strategies || []) {
			if (signalWeight < (gradeWeight[String(strategy.minGrade || "A")] || 0)) continue;
			if ((state.positions || []).some((pos) => pos.symbol === symbol && (pos.strategy || "balanced") === strategy.name)) continue;
			const leverage = Math.max(1, Number(strategy.leverage || 1));
			const amountUsdt = Math.max(10, Number(strategy.balance || 0) * Number(strategy.positionSizePct || 0));
			notional += amountUsdt * leverage;
		}
		return Math.max(0, notional);
	}

	async function getAgentDailyNotionalUsage(token: AgentTokenContext): Promise<number> {
		await ensureAgentAuditTable();
		const date = new Date().toISOString().slice(0, 10);
		const res = await dbClient.execute({
			sql: "SELECT SUM(notional_usdt) AS total FROM agent_order_usage WHERE token_key = ? AND usage_date = ?",
			args: [agentTokenKey(token), date],
		});
		return Number((res.rows[0] as any)?.total || 0);
	}

	async function recordAgentOrderUsage(token: AgentTokenContext, symbol: string, notionalUsdt: number): Promise<void> {
		if (!Number.isFinite(notionalUsdt) || notionalUsdt <= 0) return;
		await ensureAgentAuditTable();
		await dbClient.execute({
			sql: `INSERT INTO agent_order_usage (token_key, token_id, usage_date, symbol, notional_usdt, created_at)
			      VALUES (?, ?, ?, ?, ?, ?)`,
			args: [agentTokenKey(token), token.id ?? null, new Date().toISOString().slice(0, 10), symbol, notionalUsdt, new Date().toISOString()],
		});
	}

	async function readAgentIdempotency(c: any, token: AgentTokenContext, scope: "B" | "T", body: unknown): Promise<{
		key?: string;
		requestHash?: string;
		replay?: { body: unknown; status: number };
		conflict?: boolean;
	}> {
		const key = c.req.header("Idempotency-Key") || "";
		if (!key) return {};
		await ensureAgentAuditTable();
		const requestHash = hashAgentRequest(body);
		const tokenKey = agentTokenKey(token);
		const existing = await dbClient.execute({
			sql: `SELECT request_hash, response_json, status_code
			      FROM agent_idempotency
			      WHERE token_key = ? AND route = ? AND idempotency_key = ?
			      LIMIT 1`,
			args: [tokenKey, c.req.path, key],
		});
		const row = existing.rows[0] as any;
		if (!row) return { key, requestHash };
		if (String(row.request_hash || "") !== requestHash) return { key, requestHash, conflict: true };
		let bodyJson: unknown = { success: false, message: "幂等缓存响应解析失败" };
		try {
			bodyJson = JSON.parse(String(row.response_json || "{}"));
		} catch {}
		return { key, requestHash, replay: { body: bodyJson, status: Number(row.status_code || 200) } };
	}

	async function saveAgentIdempotency(params: {
		c: any;
		token: AgentTokenContext;
		scope: "B" | "T";
		key?: string;
		requestHash?: string;
		responseBody: unknown;
		status: number;
	}) {
		if (!params.key || !params.requestHash) return;
		await ensureAgentAuditTable();
		await dbClient.execute({
			sql: `INSERT OR IGNORE INTO agent_idempotency
				(token_key, token_id, route, scope, idempotency_key, request_hash, response_json, status_code, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			args: [
				agentTokenKey(params.token),
				params.token.id ?? null,
				params.c.req.path,
				params.scope,
				params.key,
				params.requestHash,
				JSON.stringify(params.responseBody),
				params.status,
				new Date().toISOString(),
			],
		});
	}

	function newAgentJobId(): string {
		return `agent_job_${randomBytes(16).toString("hex")}`;
	}

	function parseJsonValue(value: unknown): unknown {
		if (value === null || value === undefined) return null;
		try {
			return JSON.parse(String(value));
		} catch {
			return null;
		}
	}

	type BacktestJobAction = "run" | "fetch-data" | "collect-data" | "repair-data" | "smoke";

	function normalizeBacktestJobAction(value: unknown): BacktestJobAction {
		const action = String(value || "run").trim().toLowerCase();
		if (action === "fetch-data" || action === "collect-data" || action === "repair-data" || action === "smoke") {
			return action;
		}
		return "run";
	}

	function getBacktestJobStartMessage(action: BacktestJobAction): string {
		switch (action) {
			case "fetch-data":
				return "回测K线拉取已开始";
			case "collect-data":
				return "回测K线增量采集已开始";
			case "repair-data":
				return "回测数据修复已开始";
			case "smoke":
				return "回测数据健康检查已开始";
			default:
				return "智能回测已开始";
		}
	}

	function getBacktestJobDoneMessage(action: BacktestJobAction): string {
		switch (action) {
			case "fetch-data":
				return "回测K线拉取已完成";
			case "collect-data":
				return "回测K线增量采集已完成";
			case "repair-data":
				return "回测数据修复已完成";
			case "smoke":
				return "回测数据健康检查已完成";
			default:
				return "智能回测已完成";
		}
	}

	async function abandonStaleAgentJobs(kind = "backtest"): Promise<number> {
		await ensureAgentAuditTable();
		const staleMinutes = Math.max(5, Number.parseFloat(process.env.BACKTEST_JOB_ABANDON_AFTER_MINUTES || "180") || 180);
		const cutoff = new Date(Date.now() - staleMinutes * 60 * 1000).toISOString();
		const now = new Date().toISOString();
		const result = await dbClient.execute({
			sql: `UPDATE agent_jobs
			      SET status = 'abandoned', finished_at = ?, error = COALESCE(error, ?), progress_json = ?
			      WHERE kind = ? AND status = 'running' AND started_at IS NOT NULL AND started_at < ?`,
			args: [
				now,
				`任务运行超过 ${staleMinutes} 分钟，已标记为 abandoned`,
				JSON.stringify({ phase: "abandoned", percent: 100, message: `任务运行超过 ${staleMinutes} 分钟，已标记为 abandoned` }),
				kind,
				cutoff,
			],
		});
		return Number((result as any).rowsAffected || 0);
	}

	async function createAgentJob(params: {
		token: AgentTokenContext;
		kind: string;
		requestPayload: unknown;
		idempotencyKey?: string;
	}): Promise<{ jobId: string; status: string; kind: string; createdAt: string; experimentId?: string }> {
		await ensureAgentAuditTable();
		if (params.kind === "backtest") {
      await abandonStaleAgentJobs(params.kind);
      const payload = params.requestPayload as any;
      if (normalizeBacktestJobAction(payload?.action) === 'run') {
        payload._experimentId = await prepareBacktestExperiment({ ...(payload?.config || {}), autoApply: false });
      }
    }
		const jobId = newAgentJobId();
		const createdAt = new Date().toISOString();
		await dbClient.execute({
			sql: `INSERT INTO agent_jobs
				(job_id, token_key, token_id, kind, status, request_json, idempotency_key, created_at)
				VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)`,
			args: [
				jobId,
				agentTokenKey(params.token),
				params.token.id ?? null,
				params.kind,
				JSON.stringify(params.requestPayload ?? {}),
				params.idempotencyKey || null,
				createdAt,
			],
		});
		return { jobId, status: "queued", kind: params.kind, createdAt, experimentId: (params.requestPayload as any)?._experimentId };
	}

	async function updateAgentJob(jobId: string, fields: {
		status?: string;
		result?: unknown;
		error?: string;
		progress?: unknown;
		startedAt?: string;
		finishedAt?: string;
	}) {
		const assignments: string[] = [];
		const args: any[] = [];
		if (fields.status !== undefined) {
			assignments.push("status = ?");
			args.push(fields.status);
		}
		if (fields.result !== undefined) {
			assignments.push("result_json = ?");
			args.push(JSON.stringify(fields.result));
		}
		if (fields.error !== undefined) {
			assignments.push("error = ?");
			args.push(fields.error.slice(0, 6000));
		}
		if (fields.progress !== undefined) {
			assignments.push("progress_json = ?");
			args.push(JSON.stringify(fields.progress));
		}
		if (fields.startedAt !== undefined) {
			assignments.push("started_at = ?");
			args.push(fields.startedAt);
		}
		if (fields.finishedAt !== undefined) {
			assignments.push("finished_at = ?");
			args.push(fields.finishedAt);
		}
		if (assignments.length === 0) return;
		args.push(jobId);
		await dbClient.execute({
			sql: `UPDATE agent_jobs SET ${assignments.join(", ")} WHERE job_id = ?`,
			args,
		});
	}

	async function markAgentJobRunning(jobId: string, progress?: unknown): Promise<boolean> {
		const result = await dbClient.execute({
			sql: `UPDATE agent_jobs
			      SET status = 'running', started_at = ?, progress_json = ?
			      WHERE job_id = ? AND status = 'queued'`,
			args: [
				new Date().toISOString(),
				JSON.stringify(progress || { phase: "running", percent: 10, message: "智能回测已开始" }),
				jobId,
			],
		});
		return Number((result as any).rowsAffected || 0) > 0;
	}

	async function runBacktestAgentJob(jobId: string, requestPayload: any) {
		const started = await markAgentJobRunning(jobId);
		if (!started) return;
		try {
			if (!requestPayload?._experimentId) throw new Error('任务缺少实验快照，请创建新实验');
			const result = await runBacktestNow(
				{ ...(requestPayload?.config || {}), autoApply: false },
				{
					experimentId: requestPayload?._experimentId,
					attemptId: jobId,
					onProgress: (progress) => updateAgentJob(jobId, { progress }),
				},
			);
			await updateAgentJob(jobId, {
				status: "succeeded",
				result,
				finishedAt: new Date().toISOString(),
				progress: {
					phase: "succeeded",
					percent: 100,
					message: "智能回测已完成",
					selected: result.selected?.proposal?.name,
					applied: result.applied,
				},
			});
		} catch (error: any) {
			await updateAgentJob(jobId, {
				status: "failed",
				error: String(error?.message || error),
				finishedAt: new Date().toISOString(),
				progress: { phase: "failed", percent: 100, message: String(error?.message || error) },
			});
		}
	}

	async function runBacktestAgentJobV2(jobId: string, requestPayload: any) {
		const action = normalizeBacktestJobAction(requestPayload?.action);
		const started = await markAgentJobRunning(jobId, {
			phase: "running",
			percent: 10,
			message: getBacktestJobStartMessage(action),
			action,
		});
		if (!started) return;
		await updateAgentJob(jobId, {
			progress: {
				phase: "running",
				percent: 10,
				message: getBacktestJobStartMessage(action),
				action,
			},
		});
		try {
			const config = requestPayload?.config || {};
			let result: unknown;
			if (action === "fetch-data") {
				const dataset = await fetchBacktestDataset(config,{replaceExisting:requestPayload?.replaceExisting===true,confirmation:requestPayload?.confirmation});
				result = { action, dataset, state: await getBacktestState() };
			} else if (action === "collect-data") {
				const dataset = await collectBacktestDataNow(config);
				result = { action, dataset, state: await getBacktestState() };
			} else if (action === "repair-data") {
				const dataset = await repairBacktestDataset(config);
				result = { action, dataset, state: await getBacktestState() };
			} else if (action === "smoke") {
				const dataset = await buildBacktestSmokeReport(config);
				result = { action, dataset, state: await getBacktestState() };
			} else {
				if (!requestPayload?._experimentId) throw new Error('任务缺少实验快照，请创建新实验');
				result = await runBacktestNow(
					{ ...config, autoApply: false },
					{
						experimentId: requestPayload?._experimentId,
					attemptId: jobId,
					onProgress: (progress) => updateAgentJob(jobId, { progress }),
					},
				);
			}

			await updateAgentJob(jobId, {
				status: "succeeded",
				result,
				finishedAt: new Date().toISOString(),
				progress: {
					phase: "succeeded",
					percent: 100,
					message: action==='fetch-data'&&requestPayload?.replaceExisting===true
						? `回测 CSV 已重新拉取并覆盖：${(result as any)?.dataset?.savedPath}；旧文件备份：${(result as any)?.dataset?.backupPath || '原文件不存在'}`
						: getBacktestJobDoneMessage(action),
					action,
					selected: (result as any)?.selected?.proposal?.name,
					applied: (result as any)?.applied,
				},
			});
		} catch (error: any) {
			await updateAgentJob(jobId, {
				status: "failed",
				error: String(error?.message || error),
				finishedAt: new Date().toISOString(),
				progress: { phase: "failed", percent: 100, message: String(error?.message || error), action },
			});
			throw error;
		}
	}

	function scheduleAgentJobExecution(jobId: string, requestPayload: any): { accepted: boolean; reason?: string } {
		const scheduled = enqueueBackgroundJob({
			id: jobId,
			kind: String(requestPayload?.kind || "backtest"),
			run: () => runBacktestAgentJobV2(jobId, requestPayload),
		});
		if (!scheduled.accepted) {
			void updateAgentJob(jobId, {
				status: "failed",
				error: scheduled.reason || "background_job_queue_full",
				finishedAt: new Date().toISOString(),
				progress: { phase: "failed", percent: 100, message: "后台作业队列已满，请稍后重试" },
			});
		}
		return scheduled;
	}

	async function getAgentJobById(jobId: string): Promise<Record<string, unknown> | null> {
		await ensureAgentAuditTable();
		const result = await dbClient.execute({
			sql: `SELECT job_id, token_key, token_id, kind, status, request_json, result_json, error, progress_json,
			             idempotency_key, created_at, started_at, finished_at
			      FROM agent_jobs WHERE job_id = ? LIMIT 1`,
			args: [jobId],
		});
		const row = result.rows[0] as any;
		if (!row) return null;
		return {
			job_id: row.job_id,
			token_key: row.token_key || null,
			token_id: row.token_id ?? null,
			kind: row.kind,
			status: row.status,
			request: parseJsonValue(row.request_json),
			result: parseJsonValue(row.result_json),
			error: row.error || null,
			progress: parseJsonValue(row.progress_json),
			idempotency_key: row.idempotency_key || null,
			created_at: row.created_at,
			started_at: row.started_at || null,
			finished_at: row.finished_at || null,
		};
	}

	function toPublicAgentJob(job: Record<string, unknown> | null): Record<string, unknown> | null {
		if (!job) return null;
		const { token_key: _tokenKey, ...publicJob } = job;
		return publicJob;
	}

	function cloneAgentJobRequestForRetry(request: unknown, sourceJobId: string): Record<string, unknown> {
		const payload = request && typeof request === "object" && !Array.isArray(request)
			? { ...(request as Record<string, unknown>) }
			: {};
		payload._retryOf = sourceJobId;
		payload._retryCreatedAt = new Date().toISOString();
		return payload;
	}

	async function createRetryAgentJob(jobId: string, ownerToken?: AgentTokenContext): Promise<{
		sourceJob: Record<string, unknown> | null;
		job: Record<string, unknown> | null;
		requestPayload: Record<string, unknown> | null;
		retried: boolean;
		reason?: string;
	}> {
		const sourceJob = await getAgentJobById(jobId);
		if (!sourceJob) return { sourceJob: null, job: null, requestPayload: null, retried: false, reason: "not_found" };
		const status = String(sourceJob.status || "").toLowerCase();
		const kind = String(sourceJob.kind || "");
		if (kind !== "backtest") {
			return { sourceJob, job: null, requestPayload: null, retried: false, reason: "unsupported_kind" };
		}
		if (!["failed", "cancelled", "canceled", "abandoned"].includes(status)) {
			return { sourceJob, job: null, requestPayload: null, retried: false, reason: "not_retryable_status" };
		}
		const tokenKey = String(sourceJob.token_key || "").trim();
		if (!tokenKey) return { sourceJob, job: null, requestPayload: null, retried: false, reason: "missing_token_key" };
		if (ownerToken && tokenKey !== agentTokenKey(ownerToken)) {
			return { sourceJob: null, job: null, requestPayload: null, retried: false, reason: "not_found" };
		}
		const retryJobId = newAgentJobId();
		const createdAt = new Date().toISOString();
		const requestPayload = cloneAgentJobRequestForRetry(sourceJob.request, jobId);
		const tokenId = Number(ownerToken?.id ?? sourceJob.token_id);
		const normalizedTokenId = Number.isFinite(tokenId) && tokenId > 0 ? tokenId : null;
		await dbClient.execute({
			sql: `INSERT INTO agent_jobs
				(job_id, token_key, token_id, kind, status, request_json, idempotency_key, progress_json, created_at)
				VALUES (?, ?, ?, ?, 'queued', ?, NULL, ?, ?)`,
			args: [
				retryJobId,
				tokenKey,
				normalizedTokenId,
				kind,
				JSON.stringify(requestPayload),
				JSON.stringify({ phase: "queued", percent: 0, message: "重试任务已创建", retryOf: jobId }),
				createdAt,
			],
		});
		return { sourceJob, job: await getAgentJobById(retryJobId), requestPayload, retried: true };
	}

	async function cancelQueuedAgentJob(jobId: string, ownerToken?: AgentTokenContext): Promise<{ job: Record<string, unknown> | null; cancelled: boolean }> {
		const existing = await getAgentJobById(jobId);
		const tokenKey = ownerToken ? agentTokenKey(ownerToken) : "";
		if (existing && tokenKey && String(existing.token_key || "") !== tokenKey) {
			return { job: null, cancelled: false };
		}
		if (!existing || String(existing.status || "") !== "queued") {
			return { job: existing, cancelled: false };
		}
		const finishedAt = new Date().toISOString();
		const args: any[] = [
			finishedAt,
			JSON.stringify({ phase: "cancelled", percent: 100, message: "任务已取消" }),
			jobId,
		];
		const ownerWhere = tokenKey ? " AND token_key = ?" : "";
		if (tokenKey) args.push(tokenKey);
		const result = await dbClient.execute({
			sql: `UPDATE agent_jobs
			      SET status = 'cancelled', finished_at = ?, progress_json = ?
			      WHERE job_id = ? AND status = 'queued'${ownerWhere}`,
			args,
		});
		return { job: await getAgentJobById(jobId), cancelled: Number((result as any).rowsAffected || 0) > 0 };
	}

	async function getAgentJobForToken(jobId: string, token: AgentTokenContext): Promise<Record<string, unknown> | null> {
		await ensureAgentAuditTable();
		const result = await dbClient.execute({
			sql: `SELECT job_id, kind, status, request_json, result_json, error, progress_json,
			             idempotency_key, created_at, started_at, finished_at
			      FROM agent_jobs WHERE job_id = ? AND token_key = ? LIMIT 1`,
			args: [jobId, agentTokenKey(token)],
		});
		const row = result.rows[0] as any;
		if (!row) return null;
		return {
			jobId: row.job_id,
			kind: row.kind,
			status: row.status,
			request: parseJsonValue(row.request_json),
			result: parseJsonValue(row.result_json),
			error: row.error || null,
			progress: parseJsonValue(row.progress_json),
			idempotencyKey: row.idempotency_key || null,
			createdAt: row.created_at,
			startedAt: row.started_at || null,
			finishedAt: row.finished_at || null,
		};
	}

	function isAgentJobTerminal(status: unknown): boolean {
		return ["succeeded", "failed", "cancelled", "canceled", "abandoned"].includes(String(status || ""));
	}

	function encodeAgentJobSse(event: string, data: unknown): Uint8Array {
		const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
		return new TextEncoder().encode(payload);
	}

	async function listAgentJobsForToken(token: AgentTokenContext, kind?: string, limit = 20): Promise<Array<Record<string, unknown>>> {
		await ensureAgentAuditTable();
		const cappedLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
		const args: any[] = [agentTokenKey(token)];
		let where = "token_key = ?";
		if (kind) {
			where += " AND kind = ?";
			args.push(kind);
		}
		args.push(cappedLimit);
		const result = await dbClient.execute({
			sql: `SELECT job_id, kind, status, error, progress_json, idempotency_key, created_at, started_at, finished_at
			      FROM agent_jobs WHERE ${where} ORDER BY created_at DESC LIMIT ?`,
			args,
		});
		return result.rows.map((row: any) => ({
			jobId: row.job_id,
			kind: row.kind,
			status: row.status,
			error: row.error || null,
			progress: parseJsonValue(row.progress_json),
			idempotencyKey: row.idempotency_key || null,
			createdAt: row.created_at,
			startedAt: row.started_at || null,
			finishedAt: row.finished_at || null,
		}));
	}

	function normalizeAgentJobStatusFilter(value: unknown): string | null {
		const status = String(value || "").trim().toLowerCase();
		if (!status || status === "all") return null;
		const allowedStatuses = new Set(["queued", "running", "succeeded", "failed", "cancelled", "canceled", "abandoned"]);
		return allowedStatuses.has(status) ? status : null;
	}

	function normalizeAgentJobKindFilter(value: unknown): string | null {
		const kind = String(value || "").trim().slice(0, 80);
		return kind && kind !== "all" ? kind : null;
	}

	function normalizeAgentJobTokenIdFilter(value: unknown): number | null {
		const raw = String(value || "").trim();
		if (!/^\d+$/.test(raw)) return null;
		const tokenId = Number.parseInt(raw, 10);
		return Number.isFinite(tokenId) && tokenId > 0 ? tokenId : null;
	}

	function normalizeAgentJobLimit(value: unknown, fallback = 50): number {
		const limit = Number.parseInt(String(value || ""), 10);
		if (!Number.isFinite(limit)) return fallback;
		return Math.max(1, Math.min(100, limit));
	}

	function normalizeAgentAuditScopeFilter(value: unknown): string | null {
		const scope = String(value || "").trim().toUpperCase();
		if (!scope || scope === "ALL") return null;
		return ["R", "B", "T"].includes(scope) ? scope : null;
	}

	function normalizeAgentAuditRouteFilter(value: unknown): string | null {
		const route = String(value || "").trim().slice(0, 120);
		return route || null;
	}

	function buildAgentAuditStatusFilter(value: unknown): { sql: string; args: any[]; value: string } | null {
		const status = String(value || "").trim().toLowerCase();
		if (!status || status === "all") return null;
		if (/^[1-5]xx$/.test(status)) {
			const start = Number.parseInt(status[0] || "0", 10) * 100;
			return { sql: "status >= ? AND status < ?", args: [start, start + 100], value: status };
		}
		if (/^\d{3}$/.test(status)) {
			const exact = Number.parseInt(status, 10);
			return { sql: "status = ?", args: [exact], value: status };
		}
		if (status === "error") return { sql: "status >= ?", args: [400], value: status };
		if (status === "success") return { sql: "status >= ? AND status < ?", args: [200, 300], value: status };
		return null;
	}

	function normalizeAgentTokenStatusFilter(value: unknown): string | null {
		const status = String(value || "").trim().toLowerCase();
		if (!status || status === "all") return null;
		const allowedStatuses = new Set(["active", "revoked", "expired", "inactive"]);
		return allowedStatuses.has(status) ? status : null;
	}

	function normalizeAgentTokenPaperOnlyFilter(value: unknown): number | null {
		const paperOnly = String(value || "").trim().toLowerCase();
		if (!paperOnly || paperOnly === "all") return null;
		if (["1", "true", "yes", "paper"].includes(paperOnly)) return 1;
		if (["0", "false", "no", "live"].includes(paperOnly)) return 0;
		return null;
	}

	function normalizeAgentTokenKeywordFilter(value: unknown): string | null {
		const keyword = String(value || "").trim().slice(0, 120);
		return keyword || null;
	}

	app.get("/api/agent/v1/admin/tokens", async (c) => {
		const admin = await requireAgentAdmin(c);
		if (!admin.ok) return admin.response;
		try {
			await ensureAgentAuditTable();
			const rows = await dbClient.execute({
				sql: `SELECT id, name, token_prefix, scopes, instruments, paper_only, rate_limit_per_min,
				             max_order_notional_usdt, daily_notional_usdt,
				             status, expires_at, last_used_at, created_at
				      FROM agent_tokens ORDER BY id DESC`,
				args: [],
			});
			return c.json({ success: true, tokens: rows.rows });
		} catch (error: any) {
			return c.json({ success: false, message: String(error?.message || error) }, 500);
		}
	});

	app.get("/api/agent/v1/admin/overview", async (c) => {
		const admin = await requireAgentAdmin(c);
		if (!admin.ok) return admin.response;
		try {
			await ensureAgentAuditTable();
			const jobStatusFilter = normalizeAgentJobStatusFilter(c.req.query("jobStatus") ?? c.req.query("status"));
			const jobKindFilter = normalizeAgentJobKindFilter(c.req.query("jobKind") ?? c.req.query("kind"));
			const jobTokenIdFilter = normalizeAgentJobTokenIdFilter(c.req.query("jobTokenId") ?? c.req.query("tokenId"));
			const jobLimit = normalizeAgentJobLimit(c.req.query("jobLimit") ?? c.req.query("limit"), 50);
			const auditScopeFilter = normalizeAgentAuditScopeFilter(c.req.query("auditScope"));
			const auditStatusFilter = buildAgentAuditStatusFilter(c.req.query("auditStatus"));
			const auditTokenIdFilter = normalizeAgentJobTokenIdFilter(c.req.query("auditTokenId"));
			const auditRouteFilter = normalizeAgentAuditRouteFilter(c.req.query("auditRoute"));
			const auditLimit = normalizeAgentJobLimit(c.req.query("auditLimit"), 80);
			const tokenStatusFilter = normalizeAgentTokenStatusFilter(c.req.query("tokenStatus"));
			const tokenScopeFilter = normalizeAgentAuditScopeFilter(c.req.query("tokenScope"));
			const tokenPaperOnlyFilter = normalizeAgentTokenPaperOnlyFilter(c.req.query("tokenPaperOnly"));
			const tokenKeywordFilter = normalizeAgentTokenKeywordFilter(c.req.query("tokenKeyword"));
			const tokenLimit = normalizeAgentJobLimit(c.req.query("tokenLimit"), 100);
			const tokenWhere: string[] = [];
			const tokenArgs: any[] = [];
			if (tokenStatusFilter) {
				tokenWhere.push("status = ?");
				tokenArgs.push(tokenStatusFilter);
			}
			if (tokenScopeFilter) {
				tokenWhere.push("scopes LIKE ?");
				tokenArgs.push(`%${tokenScopeFilter}%`);
			}
			if (tokenPaperOnlyFilter !== null) {
				tokenWhere.push("paper_only = ?");
				tokenArgs.push(tokenPaperOnlyFilter);
			}
			if (tokenKeywordFilter) {
				tokenWhere.push("(name LIKE ? OR token_prefix LIKE ? OR instruments LIKE ?)");
				tokenArgs.push(`%${tokenKeywordFilter}%`, `%${tokenKeywordFilter}%`, `%${tokenKeywordFilter}%`);
			}
			const tokenWhereSql = tokenWhere.length ? `WHERE ${tokenWhere.join(" AND ")}` : "";
			const jobWhere: string[] = [];
			const jobArgs: any[] = [];
			if (jobStatusFilter) {
				jobWhere.push("status = ?");
				jobArgs.push(jobStatusFilter);
			}
			if (jobKindFilter) {
				jobWhere.push("kind = ?");
				jobArgs.push(jobKindFilter);
			}
			if (jobTokenIdFilter) {
				jobWhere.push("token_id = ?");
				jobArgs.push(jobTokenIdFilter);
			}
			const jobWhereSql = jobWhere.length ? `WHERE ${jobWhere.join(" AND ")}` : "";
			const auditWhere: string[] = [];
			const auditArgs: any[] = [];
			if (auditScopeFilter) {
				auditWhere.push("scope = ?");
				auditArgs.push(auditScopeFilter);
			}
			if (auditStatusFilter) {
				auditWhere.push(auditStatusFilter.sql);
				auditArgs.push(...auditStatusFilter.args);
			}
			if (auditTokenIdFilter) {
				auditWhere.push("token_id = ?");
				auditArgs.push(auditTokenIdFilter);
			}
			if (auditRouteFilter) {
				auditWhere.push("route LIKE ?");
				auditArgs.push(`%${auditRouteFilter}%`);
			}
			const auditWhereSql = auditWhere.length ? `WHERE ${auditWhere.join(" AND ")}` : "";
			const [tokens, tokenSummary, audit, jobs, jobSummary] = await Promise.all([
				dbClient.execute({
					sql: `SELECT id, name, token_prefix, scopes, instruments, paper_only, rate_limit_per_min,
					             max_order_notional_usdt, daily_notional_usdt,
					             status, expires_at, last_used_at, created_at
					      FROM agent_tokens ${tokenWhereSql} ORDER BY id DESC LIMIT ?`,
					args: [...tokenArgs, tokenLimit],
				}),
				dbClient.execute({
					sql: `SELECT
					       SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active_tokens,
					       SUM(CASE WHEN status <> 'active' THEN 1 ELSE 0 END) AS revoked_tokens
					      FROM agent_tokens`,
					args: [],
				}),
				dbClient.execute({
					sql: `SELECT created_at, route, scope, status, message, token_id, agent_name, method,
					             idempotency_key, duration_ms
					      FROM agent_api_audit ${auditWhereSql} ORDER BY id DESC LIMIT ?`,
					args: [...auditArgs, auditLimit],
				}),
				dbClient.execute({
					sql: `SELECT job_id, token_id, kind, status, error, progress_json, idempotency_key,
					             created_at, started_at, finished_at
					      FROM agent_jobs ${jobWhereSql} ORDER BY created_at DESC LIMIT ?`,
					args: [...jobArgs, jobLimit],
				}),
				dbClient.execute({
					sql: `SELECT COUNT(*) AS running_jobs FROM agent_jobs WHERE status IN ('queued', 'running')`,
					args: [],
				}),
			]);
			return c.json({
				success: true,
				tokens: tokens.rows,
				audit: audit.rows,
				jobs: (jobs.rows || []).map((row: any) => ({
					...row,
					progress: parseJsonValue(row.progress_json),
					progress_json: undefined,
				})),
				summary: {
					activeTokens: Number((tokenSummary.rows?.[0] as any)?.active_tokens || 0),
					revokedTokens: Number((tokenSummary.rows?.[0] as any)?.revoked_tokens || 0),
					recentAudit: audit.rows.length,
					runningJobs: Number((jobSummary.rows?.[0] as any)?.running_jobs || 0),
				},
				filters: {
					tokenStatus: tokenStatusFilter || "",
					tokenScope: tokenScopeFilter || "",
					tokenPaperOnly: tokenPaperOnlyFilter === null ? "" : String(tokenPaperOnlyFilter),
					tokenKeyword: tokenKeywordFilter || "",
					tokenLimit,
					jobStatus: jobStatusFilter || "",
					jobKind: jobKindFilter || "",
					jobTokenId: jobTokenIdFilter || "",
					jobLimit,
					auditScope: auditScopeFilter || "",
					auditStatus: auditStatusFilter?.value || "",
					auditTokenId: auditTokenIdFilter || "",
					auditRoute: auditRouteFilter || "",
					auditLimit,
				},
			});
		} catch (error: any) {
			return c.json({ success: false, message: String(error?.message || error) }, 500);
		}
	});

	app.post("/api/agent/v1/admin/tokens", async (c) => {
		const admin = await requireAgentAdmin(c);
		if (!admin.ok) return admin.response;
		try {
			await ensureAgentAuditTable();
			const body = await c.req.json().catch(() => ({}));
			const name = String(body?.name || "agent-token").trim().slice(0, 80) || "agent-token";
			const scopes = normalizeAgentScopes(body?.scopes);
			const instruments = Array.isArray(body?.instruments)
				? body.instruments.map((item: unknown) => String(item).trim().toUpperCase()).filter(Boolean)
				: parseAgentCsv(body?.instruments || "*", "*").map((item) => item.toUpperCase());
			const cleanInstruments = instruments.length > 0 ? Array.from(new Set(instruments)) : ["*"];
			const deploymentMode = String(process.env.AGENT_DEPLOYMENT_MODE || "local").toLowerCase() === "hosted" ? "hosted" : "local";
			if (deploymentMode === "hosted" && scopes.includes("T")) {
				return c.json({ success: false, message: "hosted 模式禁止创建 T scope Agent token" }, 403);
			}
			const paperOnly = deploymentMode === "hosted" ? 1 : (body?.paperOnly === false || body?.paper_only === false ? 0 : 1);
			const rateLimit = Math.max(1, Math.min(600, Math.floor(Number(body?.rateLimitPerMinute ?? body?.rate_limit_per_min ?? 60) || 60)));
			const maxOrderNotional = Math.max(0, Math.min(1_000_000, Number(body?.maxOrderNotionalUsdt ?? body?.max_order_notional_usdt ?? 0) || 0));
			const dailyNotional = Math.max(0, Math.min(10_000_000, Number(body?.dailyNotionalUsdt ?? body?.daily_notional_usdt ?? 0) || 0));
			const expiresInDays = Number(body?.expiresInDays ?? body?.expires_in_days ?? 0);
			const expiresAt = Number.isFinite(expiresInDays) && expiresInDays > 0
				? new Date(Date.now() + Math.min(3650, expiresInDays) * 24 * 60 * 60 * 1000).toISOString()
				: null;
			const plainToken = buildAgentTokenPlain();
			const tokenPrefix = plainToken.slice(0, 18);
			const now = new Date().toISOString();
			const result = await dbClient.execute({
				sql: `INSERT INTO agent_tokens
					(name, token_prefix, token_hash, scopes, instruments, paper_only, rate_limit_per_min, max_order_notional_usdt, daily_notional_usdt, status, expires_at, created_at)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?) RETURNING id`,
				args: [
					name,
					tokenPrefix,
					hashAgentToken(plainToken),
					scopes.join(","),
					cleanInstruments.join(","),
					paperOnly,
					rateLimit,
					maxOrderNotional,
					dailyNotional,
					expiresAt,
					now,
				],
			});
			const id = Number((result.rows[0] as any)?.id || 0);
			return c.json({
				success: true,
				token: plainToken,
				record: {
					id,
					name,
					token_prefix: tokenPrefix,
					scopes,
					instruments: cleanInstruments,
					paper_only: paperOnly,
					rate_limit_per_min: rateLimit,
					max_order_notional_usdt: maxOrderNotional,
					daily_notional_usdt: dailyNotional,
					status: "active",
					expires_at: expiresAt,
					created_at: now,
				},
			});
		} catch (error: any) {
			return c.json({ success: false, message: String(error?.message || error) }, 500);
		}
	});

	app.delete("/api/agent/v1/admin/tokens/:id", async (c) => {
		const admin = await requireAgentAdmin(c);
		if (!admin.ok) return admin.response;
		try {
			await ensureAgentAuditTable();
			const id = Number.parseInt(c.req.param("id"), 10);
			if (!Number.isFinite(id) || id <= 0) return c.json({ success: false, message: "无效 token id" }, 400);
			await dbClient.execute({
				sql: "UPDATE agent_tokens SET status = 'revoked' WHERE id = ?",
				args: [id],
			});
			return c.json({ success: true, id, status: "revoked" });
		} catch (error: any) {
			return c.json({ success: false, message: String(error?.message || error) }, 500);
		}
	});

	app.post("/api/agent/v1/admin/jobs/:jobId/cancel", async (c) => {
		const admin = await requireAgentAdmin(c);
		if (!admin.ok) return admin.response;
		try {
			const jobId = String(c.req.param("jobId") || "").trim();
			if (!jobId) return c.json({ success: false, message: "无效 jobId" }, 400);
			const { job, cancelled } = await cancelQueuedAgentJob(jobId);
			if (!job) return c.json({ success: false, message: "Agent job 不存在" }, 404);
			if (!cancelled) {
				return c.json({
					success: false,
					message: "仅 queued 状态的 Agent job 可取消，运行中任务不会被伪取消",
					job: toPublicAgentJob(job),
				}, 409);
			}
			return c.json({ success: true, job: toPublicAgentJob(job) });
		} catch (error: any) {
			return c.json({ success: false, message: String(error?.message || error) }, 500);
		}
	});

	app.post("/api/agent/v1/admin/jobs/:jobId/retry", async (c) => {
		const admin = await requireAgentAdmin(c);
		if (!admin.ok) return admin.response;
		try {
			const jobId = String(c.req.param("jobId") || "").trim();
			if (!jobId) return c.json({ success: false, message: "无效 jobId" }, 400);
			if (!canAcceptBackgroundJob()) {
				return c.json({ success: false, message: "后台作业队列已满，请稍后重试", runner: getBackgroundJobRunnerStats() }, 429);
			}
			const retry = await createRetryAgentJob(jobId);
			if (!retry.sourceJob) return c.json({ success: false, message: "Agent job 不存在" }, 404);
			if (!retry.retried || !retry.job || !retry.requestPayload) {
				return c.json({
					success: false,
					message: "仅 failed/cancelled/abandoned 的 backtest job 可安全重试",
					reason: retry.reason || "not_retryable",
					job: toPublicAgentJob(retry.sourceJob),
				}, 409);
			}
			const newJobId = String(retry.job.job_id || "");
			const requestPayload = retry.requestPayload;
			scheduleAgentJobExecution(newJobId, requestPayload);
			return c.json({ success: true, job: toPublicAgentJob(retry.job), retryOf: jobId }, 202);
		} catch (error: any) {
			return c.json({ success: false, message: String(error?.message || error) }, 500);
		}
	});

	app.get("/api/agent/v1/whoami", async (c) => {
		const auth = await requireAgentScope(c, "R");
		if (!auth.ok) return auth.response;
		const token = auth.token as AgentTokenContext;
		return c.json({
			success: true,
			token: {
				id: token.id ?? null,
				name: token.name,
				scopes: token.scopes,
				instruments: token.instruments,
				paperOnly: token.paperOnly,
				rateLimitPerMinute: token.rateLimitPerMinute,
				source: token.source,
			},
		});
	});

	app.get("/api/agent/v1/health", async (c) => {
		const scopes = String(process.env.AGENT_API_SCOPES || "R,B").split(",").map((item) => item.trim()).filter(Boolean);
		return c.json({ success: true, service: "agent-v1", scopes, trading: "paper-only", dbTokens: true });
	});

	async function getScannerDirectOpenRankingSnapshot() {
		const cfg = await loadScannerConfig();
		const state = getDirectOpenRankingState();
		const shortCycleFrequency = await getShortCycleFrequencyState();
		return {
			config: {
				enabled: cfg.directOpenRankingEnabled,
				windowMs: cfg.directOpenRankingWindowMs,
				topN: cfg.directOpenTopN,
				maxPerDirection: cfg.directOpenMaxPerDirection,
				maxPerCluster: cfg.directOpenMaxPerCluster,
			},
			shortCycleFrequency,
			state,
			summary: {
				pendingCount: Number(state.pendingCount || 0),
				recentWindowCount: Array.isArray(state.recentWindows) ? state.recentWindows.length : 0,
				lastWindow: Array.isArray(state.recentWindows) ? state.recentWindows[0] || null : null,
			},
		};
	}

	app.get("/api/agent/v1/backtest/state", async (c) => {
		const auth = await requireAgentScope(c, "R");
		if (!auth.ok) return auth.response;
		const startedAt = Date.now();
		const token = auth.token as AgentTokenContext;
		try {
			const state = await getBacktestState();
			await writeAgentAudit({ route: c.req.path, scope: "R", status: 200, token, method: c.req.method, durationMs: Date.now() - startedAt });
			return c.json({ success: true, state });
		} catch (error: any) {
			await writeAgentAudit({ route: c.req.path, scope: "R", status: 500, message: String(error?.message || error), token, method: c.req.method, durationMs: Date.now() - startedAt });
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/agent/v1/scanner/direct-open-ranking", async (c) => {
		const auth = await requireAgentScope(c, "R");
		if (!auth.ok) return auth.response;
		const startedAt = Date.now();
		const token = auth.token as AgentTokenContext;
		try {
			const ranking = await getScannerDirectOpenRankingSnapshot();
			await writeAgentAudit({
				route: c.req.path,
				scope: "R",
				status: 200,
				token,
				method: c.req.method,
				durationMs: Date.now() - startedAt,
				responseSummary: {
					pendingCount: ranking.summary.pendingCount,
					recentWindowCount: ranking.summary.recentWindowCount,
				},
			});
			return c.json({ success: true, ranking });
		} catch (error: any) {
			await writeAgentAudit({ route: c.req.path, scope: "R", status: 500, message: String(error?.message || error), token, method: c.req.method, durationMs: Date.now() - startedAt });
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/agent/v1/backtest/history", async (c) => {
		const auth = await requireAgentScope(c, "R");
		if (!auth.ok) return auth.response;
		const startedAt = Date.now();
		const token = auth.token as AgentTokenContext;
		try {
			const limit = Number.parseInt(c.req.query("limit") || "10", 10);
			const history = await getBacktestHistory(limit);
			await writeAgentAudit({ route: c.req.path, scope: "R", status: 200, token, method: c.req.method, durationMs: Date.now() - startedAt, requestSummary: { limit } });
			return c.json({ success: true, history });
		} catch (error: any) {
			await writeAgentAudit({ route: c.req.path, scope: "R", status: 500, message: String(error?.message || error), token, method: c.req.method, durationMs: Date.now() - startedAt });
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/agent/v1/strategy-specs", async (c) => {
		const auth = await requireAgentScope(c, "R");
		if (!auth.ok) return auth.response;
		const startedAt = Date.now();
		const token = auth.token as AgentTokenContext;
		try {
			const limit = Number.parseInt(c.req.query("limit") || "50", 10);
			const specs = await getStrategySpecVersions(limit);
			await writeAgentAudit({ route: c.req.path, scope: "R", status: 200, token, method: c.req.method, durationMs: Date.now() - startedAt, requestSummary: { limit }, responseSummary: { count: specs.length } });
			return c.json({ success: true, specs });
		} catch (error: any) {
			await writeAgentAudit({ route: c.req.path, scope: "R", status: 500, message: String(error?.message || error), token, method: c.req.method, durationMs: Date.now() - startedAt });
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/agent/v1/strategy-spec-applications", async (c) => {
		const auth = await requireAgentScope(c, "R");
		if (!auth.ok) return auth.response;
		const startedAt = Date.now();
		const token = auth.token as AgentTokenContext;
		try {
			const limit = Number.parseInt(c.req.query("limit") || "50", 10);
			const applications = await getStrategySpecApplications(limit);
			await writeAgentAudit({ route: c.req.path, scope: "R", status: 200, token, method: c.req.method, durationMs: Date.now() - startedAt, requestSummary: { limit }, responseSummary: { count: applications.length } });
			return c.json({ success: true, applications });
		} catch (error: any) {
			await writeAgentAudit({ route: c.req.path, scope: "R", status: 500, message: String(error?.message || error), token, method: c.req.method, durationMs: Date.now() - startedAt });
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/agent/v1/strategy-spec-lifecycle", async (c) => {
		const auth = await requireAgentScope(c, "R");
		if (!auth.ok) return auth.response;
		const startedAt = Date.now();
		const token = auth.token as AgentTokenContext;
		try {
			const limit = Number.parseInt(c.req.query("limit") || "20", 10);
			const lifecycle = await getStrategySpecLifecycle(limit);
			await writeAgentAudit({ route: c.req.path, scope: "R", status: 200, token, method: c.req.method, durationMs: Date.now() - startedAt, requestSummary: { limit }, responseSummary: { count: lifecycle.length } });
			return c.json({ success: true, lifecycle });
		} catch (error: any) {
			await writeAgentAudit({ route: c.req.path, scope: "R", status: 500, message: String(error?.message || error), token, method: c.req.method, durationMs: Date.now() - startedAt });
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/agent/v1/strategy-spec-comparison", async (c) => {
		const auth = await requireAgentScope(c, "R");
		if (!auth.ok) return auth.response;
		const startedAt = Date.now();
		const token = auth.token as AgentTokenContext;
		try {
			const limit = Number.parseInt(c.req.query("limit") || "30", 10);
			const comparison = await getStrategySpecComparison(limit);
			await writeAgentAudit({ route: c.req.path, scope: "R", status: 200, token, method: c.req.method, durationMs: Date.now() - startedAt, requestSummary: { limit }, responseSummary: { count: comparison.length } });
			return c.json({ success: true, comparison });
		} catch (error: any) {
			await writeAgentAudit({ route: c.req.path, scope: "R", status: 500, message: String(error?.message || error), token, method: c.req.method, durationMs: Date.now() - startedAt });
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/agent/v1/strategy-specs/:id", async (c) => {
		const auth = await requireAgentScope(c, "R");
		if (!auth.ok) return auth.response;
		const startedAt = Date.now();
		const token = auth.token as AgentTokenContext;
		try {
			const id = String(c.req.param("id") || "");
			const spec = await getStrategySpecVersion(id);
			if (!spec) {
				await writeAgentAudit({ route: c.req.path, scope: "R", status: 404, message: "strategy_spec_not_found", token, method: c.req.method, durationMs: Date.now() - startedAt, requestSummary: { id } });
				return c.json({ success: false, message: "StrategySpec 不存在" }, 404);
			}
			await writeAgentAudit({ route: c.req.path, scope: "R", status: 200, token, method: c.req.method, durationMs: Date.now() - startedAt, requestSummary: { id }, responseSummary: { id: spec.id, runCount: spec.recentRuns?.length || 0 } });
			return c.json({ success: true, spec });
		} catch (error: any) {
			await writeAgentAudit({ route: c.req.path, scope: "R", status: 500, message: String(error?.message || error), token, method: c.req.method, durationMs: Date.now() - startedAt });
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/agent/v1/jobs/backtest", async (c) => {
		const auth = await requireAgentScope(c, "B");
		if (!auth.ok) return auth.response;
		const startedAt = Date.now();
		const token = auth.token as AgentTokenContext;
		const idempotencyKey = c.req.header("Idempotency-Key") || undefined;
		const body = await c.req.json().catch(() => ({}));
		const idem = await readAgentIdempotency(c, token, "B", body);
		if (idem.conflict) {
			await writeAgentAudit({ route: c.req.path, scope: "B", status: 409, message: "idempotency_conflict", token, method: c.req.method, idempotencyKey, durationMs: Date.now() - startedAt, requestSummary: body });
			return c.json({ success: false, message: "Idempotency-Key 已被不同请求体使用" }, 409);
		}
		if (idem.replay) {
			await writeAgentAudit({ route: c.req.path, scope: "B", status: idem.replay.status, message: "idempotent_replay", token, method: c.req.method, idempotencyKey, durationMs: Date.now() - startedAt, requestSummary: body });
			return c.json(idem.replay.body as any, idem.replay.status as any);
		}
		try {
			if (!canAcceptBackgroundJob()) {
				return c.json({ success: false, message: "后台作业队列已满，请稍后重试", runner: getBackgroundJobRunnerStats() }, 429);
			}
			const job = await createAgentJob({
				token,
				kind: "backtest",
				requestPayload: body,
				idempotencyKey,
			});
			const responseBody = { success: true, job };
			await saveAgentIdempotency({ c, token, scope: "B", key: idem.key, requestHash: idem.requestHash, responseBody, status: 202 });
			await writeAgentAudit({ route: c.req.path, scope: "B", status: 202, message: `job=${job.jobId}`, token, method: c.req.method, idempotencyKey, durationMs: Date.now() - startedAt, requestSummary: body, responseSummary: job });
			scheduleAgentJobExecution(job.jobId, body);
			return c.json(responseBody, 202);
		} catch (error: any) {
			await writeAgentAudit({ route: c.req.path, scope: "B", status: 500, message: String(error?.message || error), token, method: c.req.method, idempotencyKey, durationMs: Date.now() - startedAt });
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/agent/v1/jobs", async (c) => {
		const auth = await requireAgentScope(c, "R");
		if (!auth.ok) return auth.response;
		const startedAt = Date.now();
		const token = auth.token as AgentTokenContext;
		try {
			const jobs = await listAgentJobsForToken(token, c.req.query("kind"), Number.parseInt(c.req.query("limit") || "20", 10));
			await writeAgentAudit({ route: c.req.path, scope: "R", status: 200, token, method: c.req.method, durationMs: Date.now() - startedAt, requestSummary: { kind: c.req.query("kind") || null, limit: c.req.query("limit") || null }, responseSummary: { count: jobs.length } });
			return c.json({ success: true, jobs });
		} catch (error: any) {
			await writeAgentAudit({ route: c.req.path, scope: "R", status: 500, message: String(error?.message || error), token, method: c.req.method, durationMs: Date.now() - startedAt });
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/agent/v1/jobs/:jobId/cancel", async (c) => {
		const auth = await requireAgentScope(c, "B");
		if (!auth.ok) return auth.response;
		const startedAt = Date.now();
		const token = auth.token as AgentTokenContext;
		const jobId = String(c.req.param("jobId") || "").trim();
		try {
			if (!jobId) {
				await writeAgentAudit({ route: c.req.path, scope: "B", status: 400, message: "invalid_job_id", token, method: c.req.method, durationMs: Date.now() - startedAt });
				return c.json({ success: false, message: "无效 jobId" }, 400);
			}
			const { job, cancelled } = await cancelQueuedAgentJob(jobId, token);
			if (!job) {
				await writeAgentAudit({ route: c.req.path, scope: "B", status: 404, message: "job_not_found", token, method: c.req.method, durationMs: Date.now() - startedAt, requestSummary: { jobId } });
				return c.json({ success: false, message: "Agent job 不存在或无权访问" }, 404);
			}
			if (!cancelled) {
				await writeAgentAudit({ route: c.req.path, scope: "B", status: 409, message: "job_not_queued", token, method: c.req.method, durationMs: Date.now() - startedAt, requestSummary: { jobId }, responseSummary: { status: job.status } });
				return c.json({ success: false, message: "仅 queued 状态的 Agent job 可取消", job: toPublicAgentJob(job) }, 409);
			}
			await writeAgentAudit({ route: c.req.path, scope: "B", status: 200, message: "job_cancelled", token, method: c.req.method, durationMs: Date.now() - startedAt, requestSummary: { jobId }, responseSummary: { status: job.status } });
			return c.json({ success: true, job: toPublicAgentJob(job) });
		} catch (error: any) {
			await writeAgentAudit({ route: c.req.path, scope: "B", status: 500, message: String(error?.message || error), token, method: c.req.method, durationMs: Date.now() - startedAt, requestSummary: { jobId } });
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/agent/v1/jobs/:jobId/retry", async (c) => {
		const auth = await requireAgentScope(c, "B");
		if (!auth.ok) return auth.response;
		const startedAt = Date.now();
		const token = auth.token as AgentTokenContext;
		const jobId = String(c.req.param("jobId") || "").trim();
		try {
			if (!jobId) {
				await writeAgentAudit({ route: c.req.path, scope: "B", status: 400, message: "invalid_job_id", token, method: c.req.method, durationMs: Date.now() - startedAt });
				return c.json({ success: false, message: "无效 jobId" }, 400);
			}
			if (!canAcceptBackgroundJob()) {
				await writeAgentAudit({ route: c.req.path, scope: "B", status: 429, message: "background_job_queue_full", token, method: c.req.method, durationMs: Date.now() - startedAt, requestSummary: { jobId } });
				return c.json({ success: false, message: "后台作业队列已满，请稍后重试", runner: getBackgroundJobRunnerStats() }, 429);
			}
			const retry = await createRetryAgentJob(jobId, token);
			if (!retry.sourceJob) {
				await writeAgentAudit({ route: c.req.path, scope: "B", status: 404, message: "job_not_found", token, method: c.req.method, durationMs: Date.now() - startedAt, requestSummary: { jobId } });
				return c.json({ success: false, message: "Agent job 不存在或无权访问" }, 404);
			}
			if (!retry.retried || !retry.job || !retry.requestPayload) {
				await writeAgentAudit({ route: c.req.path, scope: "B", status: 409, message: retry.reason || "job_not_retryable", token, method: c.req.method, durationMs: Date.now() - startedAt, requestSummary: { jobId }, responseSummary: { status: retry.sourceJob.status } });
				return c.json({
					success: false,
					message: "仅 failed/cancelled/abandoned 的 backtest job 可安全重试",
					reason: retry.reason || "not_retryable",
					job: toPublicAgentJob(retry.sourceJob),
				}, 409);
			}
			const newJobId = String(retry.job.job_id || "");
			const requestPayload = retry.requestPayload;
			scheduleAgentJobExecution(newJobId, requestPayload);
			await writeAgentAudit({ route: c.req.path, scope: "B", status: 202, message: `retry=${newJobId}`, token, method: c.req.method, durationMs: Date.now() - startedAt, requestSummary: { jobId }, responseSummary: { jobId: newJobId } });
			return c.json({ success: true, job: toPublicAgentJob(retry.job), retryOf: jobId }, 202);
		} catch (error: any) {
			await writeAgentAudit({ route: c.req.path, scope: "B", status: 500, message: String(error?.message || error), token, method: c.req.method, durationMs: Date.now() - startedAt, requestSummary: { jobId } });
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/agent/v1/jobs/:jobId", async (c) => {
		const auth = await requireAgentScope(c, "R");
		if (!auth.ok) return auth.response;
		const startedAt = Date.now();
		const token = auth.token as AgentTokenContext;
		try {
			const jobId = String(c.req.param("jobId") || "");
			const job = await getAgentJobForToken(jobId, token);
			if (!job) {
				await writeAgentAudit({ route: c.req.path, scope: "R", status: 404, message: "job_not_found", token, method: c.req.method, durationMs: Date.now() - startedAt, requestSummary: { jobId } });
				return c.json({ success: false, message: "Agent job 不存在或无权访问" }, 404);
			}
			await writeAgentAudit({ route: c.req.path, scope: "R", status: 200, token, method: c.req.method, durationMs: Date.now() - startedAt, requestSummary: { jobId }, responseSummary: { status: job.status } });
			return c.json({ success: true, job });
		} catch (error: any) {
			await writeAgentAudit({ route: c.req.path, scope: "R", status: 500, message: String(error?.message || error), token, method: c.req.method, durationMs: Date.now() - startedAt });
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/agent/v1/jobs/:jobId/stream", async (c) => {
		const auth = await requireAgentScope(c, "R");
		if (!auth.ok) return auth.response;
		const startedAt = Date.now();
		const token = auth.token as AgentTokenContext;
		const jobId = String(c.req.param("jobId") || "");
		const firstJob = await getAgentJobForToken(jobId, token);
		if (!firstJob) {
			await writeAgentAudit({ route: c.req.path, scope: "R", status: 404, message: "job_not_found", token, method: c.req.method, durationMs: Date.now() - startedAt, requestSummary: { jobId } });
			return c.json({ success: false, message: "Agent job 不存在或无权访问" }, 404);
		}
		await writeAgentAudit({ route: c.req.path, scope: "R", status: 200, token, method: c.req.method, durationMs: Date.now() - startedAt, requestSummary: { jobId }, responseSummary: { status: firstJob.status, stream: true } });
		let closed = false;
		let timer: ReturnType<typeof setInterval> | undefined;
		const stream = new ReadableStream({
			start(controller) {
				const send = (event: string, data: unknown) => {
					if (closed) return;
					controller.enqueue(encodeAgentJobSse(event, data));
				};
				const close = () => {
					if (closed) return;
					closed = true;
					if (timer) clearInterval(timer);
					controller.close();
				};
				let lastSignature = "";
				const publish = async () => {
					try {
						const job = await getAgentJobForToken(jobId, token);
						if (!job) {
							send("error", { success: false, message: "Agent job 不存在或无权访问", jobId });
							close();
							return;
						}
						const signature = JSON.stringify({ status: job.status, progress: job.progress, error: job.error, finishedAt: job.finishedAt });
						if (signature !== lastSignature) {
							lastSignature = signature;
							send("progress", { success: true, job });
						}
						if (isAgentJobTerminal(job.status)) {
							send("complete", { success: true, job });
							close();
						}
					} catch (error: any) {
						send("error", { success: false, message: String(error?.message || error), jobId });
						close();
					}
				};
				timer = setInterval(publish, 1000);
				send("progress", { success: true, job: firstJob });
				if (isAgentJobTerminal(firstJob.status)) {
					send("complete", { success: true, job: firstJob });
					close();
					return;
				}
				void publish();
			},
			cancel() {
				closed = true;
				if (timer) clearInterval(timer);
			},
		});
		return new Response(stream, {
			headers: {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-cache",
				Connection: "keep-alive",
			},
		});
	});

	app.post("/api/agent/v1/backtest/run", async (c) => {
		const auth = await requireAgentScope(c, "B");
		if (!auth.ok) return auth.response;
		const startedAt = Date.now();
		const token = auth.token as AgentTokenContext;
		const idempotencyKey = c.req.header("Idempotency-Key") || undefined;
		const body = await c.req.json().catch(() => ({}));
		const idem = await readAgentIdempotency(c, token, "B", body);
		if (idem.conflict) {
			await writeAgentAudit({ route: c.req.path, scope: "B", status: 409, message: "idempotency_conflict", token, method: c.req.method, idempotencyKey, durationMs: Date.now() - startedAt, requestSummary: body });
			return c.json({ success: false, message: "Idempotency-Key 已被不同请求体使用" }, 409);
		}
		if (idem.replay) {
			await writeAgentAudit({ route: c.req.path, scope: "B", status: idem.replay.status, message: "idempotent_replay", token, method: c.req.method, idempotencyKey, durationMs: Date.now() - startedAt, requestSummary: body });
			return c.json(idem.replay.body as any, idem.replay.status as any);
		}
		try {
			const result = await runBacktestNow({ ...(body?.config || {}), autoApply: false });
			const responseBody = { success: true, result };
			await saveAgentIdempotency({ c, token, scope: "B", key: idem.key, requestHash: idem.requestHash, responseBody, status: 200 });
			await writeAgentAudit({ route: c.req.path, scope: "B", status: 200, message: result.selected.proposal.name, token, method: c.req.method, idempotencyKey, durationMs: Date.now() - startedAt, requestSummary: body?.config || {}, responseSummary: { selected: result.selected.proposal.name, applied: result.applied } });
			return c.json(responseBody);
		} catch (error: any) {
			const responseBody = { success: false, message: error.message };
			await saveAgentIdempotency({ c, token, scope: "B", key: idem.key, requestHash: idem.requestHash, responseBody, status: 500 });
			await writeAgentAudit({ route: c.req.path, scope: "B", status: 500, message: String(error?.message || error), token, method: c.req.method, idempotencyKey, durationMs: Date.now() - startedAt });
			return c.json(responseBody, 500);
		}
	});

	app.post("/api/agent/v1/paper/orders", async (c) => {
		const auth = await requireAgentScope(c, "T");
		if (!auth.ok) return auth.response;
		const startedAt = Date.now();
		const token = auth.token as AgentTokenContext;
		const idempotencyKey = c.req.header("Idempotency-Key") || undefined;
		const body = await c.req.json().catch(() => ({}));
		const idem = await readAgentIdempotency(c, token, "T", body);
		if (idem.conflict) {
			await writeAgentAudit({ route: c.req.path, scope: "T", status: 409, message: "idempotency_conflict", token, method: c.req.method, idempotencyKey, durationMs: Date.now() - startedAt, requestSummary: body });
			return c.json({ success: false, message: "Idempotency-Key 已被不同请求体使用" }, 409);
		}
		if (idem.replay) {
			await writeAgentAudit({ route: c.req.path, scope: "T", status: idem.replay.status, message: "idempotent_replay", token, method: c.req.method, idempotencyKey, durationMs: Date.now() - startedAt, requestSummary: body });
			return c.json(idem.replay.body as any, idem.replay.status as any);
		}
		try {
			const symbol = String(body?.symbol || "").replace(/_USDT$/i, "").toUpperCase();
			const side = String(body?.side || "").toLowerCase();
			const price = Number(body?.price);
			if (!symbol || (side !== "long" && side !== "short")) return c.json({ success: false, message: "symbol 和 side(long|short) 必填" }, 400);
			if (!Number.isFinite(price) || price <= 0) return c.json({ success: false, message: "price 必须为正数；Agent 交易只支持显式纸面成交价" }, 400);
			if (!tokenAllowsInstrument(token, symbol)) {
				await writeAgentAudit({ route: c.req.path, scope: "T", status: 403, message: `instrument_denied:${symbol}`, token, method: c.req.method, idempotencyKey, durationMs: Date.now() - startedAt, requestSummary: { symbol, side } });
				return c.json({ success: false, message: `Agent token 未授权交易 ${symbol}` }, 403);
			}
			const grade = String(body?.grade || "A").toUpperCase();
			const beforeState = await getPaperTradingState();
			const estimatedNotional = estimateAgentPaperOrderNotional(beforeState, symbol, grade);
			if (token.maxOrderNotionalUsdt > 0 && estimatedNotional > token.maxOrderNotionalUsdt) {
				await writeAgentAudit({ route: c.req.path, scope: "T", status: 403, message: "max_order_notional_exceeded", token, method: c.req.method, idempotencyKey, durationMs: Date.now() - startedAt, requestSummary: { symbol, side, estimatedNotional, limit: token.maxOrderNotionalUsdt } });
				return c.json({ success: false, message: `超过单笔额度：预计 ${estimatedNotional.toFixed(2)}U / 限额 ${token.maxOrderNotionalUsdt.toFixed(2)}U` }, 403);
			}
			const usedToday = await getAgentDailyNotionalUsage(token);
			if (token.dailyNotionalUsdt > 0 && usedToday + estimatedNotional > token.dailyNotionalUsdt) {
				await writeAgentAudit({ route: c.req.path, scope: "T", status: 403, message: "daily_notional_exceeded", token, method: c.req.method, idempotencyKey, durationMs: Date.now() - startedAt, requestSummary: { symbol, side, estimatedNotional, usedToday, limit: token.dailyNotionalUsdt } });
				return c.json({ success: false, message: `超过日额度：已用 ${usedToday.toFixed(2)}U + 预计 ${estimatedNotional.toFixed(2)}U / 限额 ${token.dailyNotionalUsdt.toFixed(2)}U` }, 403);
			}
			await simulatePaperSignal({ symbol, side, price, source: "agent_api", route: "agent_api", grade: String(body?.grade || "A") });
			const state = await getPaperTradingState();
			await recordAgentOrderUsage(token, symbol, estimatedNotional).catch(() => {});
			const responseBody = { success: true, paper: true, state };
			await saveAgentIdempotency({ c, token, scope: "T", key: idem.key, requestHash: idem.requestHash, responseBody, status: 200 });
			await writeAgentAudit({ route: c.req.path, scope: "T", status: 200, message: `${symbol}:${side}`, token, method: c.req.method, idempotencyKey, durationMs: Date.now() - startedAt, requestSummary: { symbol, side, price, grade, estimatedNotional }, responseSummary: { paper: true } });
			return c.json(responseBody);
		} catch (error: any) {
			const responseBody = { success: false, message: error.message };
			await saveAgentIdempotency({ c, token, scope: "T", key: idem.key, requestHash: idem.requestHash, responseBody, status: 500 });
			await writeAgentAudit({ route: c.req.path, scope: "T", status: 500, message: String(error?.message || error), token, method: c.req.method, idempotencyKey, durationMs: Date.now() - startedAt });
			return c.json(responseBody, 500);
		}
	});

	app.get("/api/agent/v1/reflection/summary", async (c) => {
		const auth = await requireAgentScope(c, "R");
		if (!auth.ok) return auth.response;
		const startedAt = Date.now();
		const token = auth.token as AgentTokenContext;
		try {
			const summary = await getSignalReflectionSummary(Number.parseInt(c.req.query("limit") || "500", 10));
			await writeAgentAudit({ route: c.req.path, scope: "R", status: 200, token, method: c.req.method, durationMs: Date.now() - startedAt, responseSummary: { evaluated: summary.evaluated, accuracy: summary.accuracy } });
			return c.json({ success: true, summary });
		} catch (error: any) {
			await writeAgentAudit({ route: c.req.path, scope: "R", status: 500, message: String(error?.message || error), token, method: c.req.method, durationMs: Date.now() - startedAt });
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/agent/v1/reflection/run", async (c) => {
		const auth = await requireAgentScope(c, "B");
		if (!auth.ok) return auth.response;
		const startedAt = Date.now();
		const token = auth.token as AgentTokenContext;
		try {
			const body = await c.req.json().catch(() => ({}));
			const summary = await runSignalReflection({ horizonMinutes: body?.horizonMinutes, limit: body?.limit, overwrite: body?.overwrite !== false });
			await writeAgentAudit({ route: c.req.path, scope: "B", status: 200, message: `evaluated=${summary.evaluated}`, token, method: c.req.method, durationMs: Date.now() - startedAt, requestSummary: body, responseSummary: { evaluated: summary.evaluated, accuracy: summary.accuracy } });
			return c.json({ success: true, summary });
		} catch (error: any) {
			await writeAgentAudit({ route: c.req.path, scope: "B", status: 500, message: String(error?.message || error), token, method: c.req.method, durationMs: Date.now() - startedAt });
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/agent/v1/paper/kill-switch", async (c) => {
		const auth = await requireAgentScope(c, "T");
		if (!auth.ok) return auth.response;
		const startedAt = Date.now();
		const token = auth.token as AgentTokenContext;
		const idempotencyKey = c.req.header("Idempotency-Key") || undefined;
		const body = await c.req.json().catch(() => ({}));
		const idem = await readAgentIdempotency(c, token, "T", body);
		if (idem.conflict) {
			await writeAgentAudit({ route: c.req.path, scope: "T", status: 409, message: "idempotency_conflict", token, method: c.req.method, idempotencyKey, durationMs: Date.now() - startedAt, requestSummary: body });
			return c.json({ success: false, message: "Idempotency-Key 已被不同请求体使用" }, 409);
		}
		if (idem.replay) {
			await writeAgentAudit({ route: c.req.path, scope: "T", status: idem.replay.status, message: "idempotent_replay", token, method: c.req.method, idempotencyKey, durationMs: Date.now() - startedAt, requestSummary: body });
			return c.json(idem.replay.body as any, idem.replay.status as any);
		}
		try {
			const state = await closeAllPaperPositions("agent_paper_kill_switch");
			const responseBody = { success: true, paper: true, state };
			await saveAgentIdempotency({ c, token, scope: "T", key: idem.key, requestHash: idem.requestHash, responseBody, status: 200 });
			await writeAgentAudit({ route: c.req.path, scope: "T", status: 200, message: `closed=${state.trades?.[0]?.timestamp || "none"}`, token, method: c.req.method, idempotencyKey, durationMs: Date.now() - startedAt, responseSummary: { paper: true } });
			return c.json(responseBody);
		} catch (error: any) {
			const responseBody = { success: false, message: error.message };
			await saveAgentIdempotency({ c, token, scope: "T", key: idem.key, requestHash: idem.requestHash, responseBody, status: 500 });
			await writeAgentAudit({ route: c.req.path, scope: "T", status: 500, message: String(error?.message || error), token, method: c.req.method, idempotencyKey, durationMs: Date.now() - startedAt });
			return c.json(responseBody, 500);
		}
	});

	app.get("/api/agent/v1/audit", async (c) => {
		const auth = await requireAgentScope(c, "R");
		if (!auth.ok) return auth.response;
		try {
			await ensureAgentAuditTable();
			const limit = Math.max(1, Math.min(100, Number.parseInt(c.req.query("limit") || "50", 10)));
			const token = auth.token as AgentTokenContext;
			const rows = token.id
				? await dbClient.execute({
					sql: "SELECT created_at, route, scope, status, message, token_id, agent_name, method, idempotency_key, duration_ms FROM agent_api_audit WHERE token_id = ? ORDER BY id DESC LIMIT ?",
					args: [token.id, limit],
				})
				: await dbClient.execute({
					sql: "SELECT created_at, route, scope, status, message, token_id, agent_name, method, idempotency_key, duration_ms FROM agent_api_audit WHERE token_id IS NULL AND agent_name = ? ORDER BY id DESC LIMIT ?",
					args: [token.name, limit],
				});
			await writeAgentAudit({ route: c.req.path, scope: "R", status: 200, token, method: c.req.method });
			return c.json({ success: true, audit: rows.rows });
		} catch (error: any) {
			const token = auth.token as AgentTokenContext;
			await writeAgentAudit({ route: c.req.path, scope: "R", status: 500, message: String(error?.message || error), token, method: c.req.method });
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	/**
	 * 获取账户总览
	 *
	 * Gate.io 账户结构：
	 * - account.total = available + positionMargin
	 * - account.total 不包含未实现盈亏
	 * - 真实总资产 = account.total + unrealisedPnl
	 *
	 * API返回说明：
	 * - totalBalance: 不包含未实现盈亏的总资产（用于计算已实现收益）
	 * - unrealisedPnl: 当前持仓的未实现盈亏
	 *
	 * 前端显示：
	 * - 总资产显示 = totalBalance + unrealisedPnl（实时反映持仓盈亏）
	 */
	app.get("/api/account", async (c) => {
		try {
			let snap = getLatestAccountSnapshot();
			const historySnap = snap ? null : await readLatestAccountHistorySnapshot();
			let account: any = null;
			let accountSource: "snapshot" | "history" | "exchange" | "unavailable" = snap
				? "snapshot"
				: historySnap
					? "history"
					: "unavailable";
			if (c.req.query("refresh") === "1") {
				try {
					account = await withTimeout(
						createExchangeClient().getFuturesAccount(),
						API_FRONTEND_EXCHANGE_TIMEOUT_MS(),
						"读取账户余额",
					);
					accountSource = "exchange";
					snap = null;
				} catch (error: any) {
					logger.warn(`仪表盘账户远程读取超时，返回本地可用数据: ${String(error?.message || error)}`);
				}
			}

			// 从数据库获取初始资金
			const initialResult = await dbClient.execute(
				"SELECT total_value FROM account_history ORDER BY julianday(timestamp) ASC, id ASC LIMIT 1",
			);
			const initialBalance = initialResult.rows[0]
				? Number.parseFloat(initialResult.rows[0].total_value as string)
				: 100;

			// 优先使用协调器快照，兼容API语义（totalBalance不含未实现盈亏）
			const unrealisedPnl = snap
				? Number.parseFloat(String(snap.unrealisedPnl || 0))
				: account
					? Number.parseFloat(account.unrealisedPnl || "0")
					: parseFiniteNumber(historySnap?.unrealized_pnl);
			const totalBalance = snap
				? Math.max(
						0,
						Number.parseFloat(String(snap.totalBalance || 0)) - unrealisedPnl,
					)
				: account
					? Number.parseFloat(account.total || "0")
					: Math.max(0, parseFiniteNumber(historySnap?.total_value) - unrealisedPnl);
			const availableBalance = snap
				? Number.parseFloat(String(snap.availableBalance || 0))
				: account
					? Number.parseFloat(account.available || "0")
					: parseFiniteNumber(historySnap?.available_cash);
			const positionMarginFromAccount = Number.parseFloat(account?.positionMargin || "0");
			const positionMargin =
				Number.isFinite(positionMarginFromAccount) && positionMarginFromAccount > 0
					? positionMarginFromAccount
					: Math.max(0, totalBalance - availableBalance);
			const equity = totalBalance + unrealisedPnl;
			const isBinance = getExchangeType() === "binance";
			const dashboardBalance = isBinance ? snap?.dashboardBalance ?? account?.dashboardBalance ?? null : null;
			const excludedSeed = dashboardBalance?.equityCurrency === "USD"
				? await findConfiguredAccountHistorySeed(dbClient, Number(process.env.INITIAL_BALANCE ?? 1000))
				: null;

			// 收益率 = (总资产 - 初始资金) / 初始资金 * 100
			// 总资产不包含未实现盈亏，收益率反映已实现盈亏
			const returnPercent =
				((totalBalance - initialBalance) / initialBalance) * 100;
			// Anchor both ends to the same account observation, including history fallback.
			const observedAt = snap?.timestamp || (account ? new Date().toISOString() : historySnap?.timestamp) || new Date().toISOString();
			const configuredInterval = Number(process.env.ACCOUNT_RECORD_INTERVAL_MINUTES || "10");
			const maxReferenceAgeMs = 2 * (Number.isFinite(configuredInterval) ? Math.max(1, configuredInterval) : 10) * 60_000;
			const [dayChange, weekChange] = await Promise.all([
				readAccountEquityChange(dbClient, equity, observedAt, 24 * 60 * 60 * 1000, maxReferenceAgeMs, excludedSeed),
				readAccountEquityChange(dbClient, equity, observedAt, 7 * 24 * 60 * 60 * 1000, maxReferenceAgeMs, excludedSeed),
			]);
			const peakResult = await dbClient.execute(
				"SELECT MAX(total_value) as peak_equity FROM account_history",
			);
			const historicalPeakEquity = Number.parseFloat(String(peakResult.rows[0]?.peak_equity || 0));
			const peakEquity = Math.max(
				Number.isFinite(historicalPeakEquity) ? historicalPeakEquity : 0,
				equity,
			);
			const drawdownUsdt = Math.max(0, peakEquity - equity);
			const drawdownPercent = peakEquity > 0 ? (drawdownUsdt / peakEquity) * 100 : 0;
			const accountRisk = binanceUsdtRiskEnabled() ? getLatestLiveAccountRisk() : null;
			const nativeDrawdown = binanceUsdtRiskEnabled() ? {
				percent: accountRisk?.status === "verified" && Date.now() - Date.parse(accountRisk.observedAt) <= 30_000
					? accountRisk.drawdownPercent : null,
			} : null;
			const stopLossRow = await dbClient.execute({ sql: "SELECT value FROM system_config WHERE key = ?", args: ["account_stop_loss_usdt"] });
			const takeProfitRow = await dbClient.execute({ sql: "SELECT value FROM system_config WHERE key = ?", args: ["account_take_profit_usdt"] });
			const accountStopLossUsdt = Number.parseFloat(String(stopLossRow.rows[0]?.value ?? process.env.ACCOUNT_STOP_LOSS_USDT ?? 50));
			const accountTakeProfitUsdt = Number.parseFloat(String(takeProfitRow.rows[0]?.value ?? process.env.ACCOUNT_TAKE_PROFIT_USDT ?? 10000));
			const riskSpan = accountTakeProfitUsdt - accountStopLossUsdt;
			const riskPositionPercent = riskSpan > 0
				? Math.min(100, Math.max(0, ((equity - accountStopLossUsdt) / riskSpan) * 100))
				: 0;

			return c.json({
				totalBalance, // 总资产（不包含未实现盈亏）
				availableBalance,
				positionMargin,
				unrealisedPnl,
				returnPercent, // 收益率（不包含未实现盈亏）
				initialBalance,
				dashboardBalance: isBinance ? (dashboardBalance ?? { walletBalanceUsdt: null, equityCurrency: null }) : null,
				assetSummary: {
					equity,
					positionMargin,
					marginUsagePercent: equity > 0 ? (positionMargin / equity) * 100 : 0,
					dayChange,
					weekChange,
					peakEquity,
					drawdownUsdt,
					drawdownPercent,
					nativeDrawdown,
					accountStopLossUsdt,
					accountTakeProfitUsdt,
					distanceToStopLoss: equity - accountStopLossUsdt,
					distanceToTakeProfit: accountTakeProfitUsdt - equity,
					riskPositionPercent,
				},
				observedAt,
				source: accountSource,
				stale: accountSource === "history" || accountSource === "unavailable",
				timestamp: new Date().toISOString(),
			});
		} catch (error: any) {
			return c.json({ error: error.message }, 500);
		}
	});

	/**
	 * 获取当前持仓 - 从 Gate.io 获取实时数据
	 */
	app.get("/api/positions", async (c) => {
		try {
			let positionSource: "snapshot" | "exchange" | "unavailable" = "snapshot";
			let gatePositions = getLatestPositionsSnapshot();
			if (!gatePositions) {
				positionSource = "unavailable";
				gatePositions = [];
				if (c.req.query("refresh") === "1") {
					positionSource = "exchange";
					try {
						gatePositions = await withTimeout(
							createExchangeClient().getPositions(),
							API_FRONTEND_EXCHANGE_TIMEOUT_MS(),
							"读取持仓",
						);
					} catch (error: any) {
						positionSource = "unavailable";
						gatePositions = [];
						logger.warn(`仪表盘持仓远程读取超时，返回空快照: ${String(error?.message || error)}`);
					}
				}
			}

			// 从数据库获取逻辑仓位档案与风控字段。
			const dbResult = await dbClient.execute(`
				SELECT position_uid, entry_order_id, exchange, exchange_position_key, symbol, side, quantity,
				       entry_price, current_price, liquidation_price, unrealized_pnl,
				       leverage, partial_close_percentage, peak_pnl_percent,
				       stop_loss, profit_target, opened_at, time_horizon, risk_profile,
				       source, opened_strategy, intent_note
				FROM positions
				WHERE ABS(CAST(quantity AS REAL)) > 0
				ORDER BY opened_at ASC, id ASC
			`);

			// 过滤并格式化持仓
			const exchangePositions = gatePositions
				.filter((p: any) => Math.abs(Number.parseFloat(p.size || "0")) !== 0)
				.map((p: any) => {
					const size = Number.parseFloat(p.size || "0");
					const symbol = p.contract.replace("_USDT", "");
					const entryPrice = Number.parseFloat(p.entryPrice || "0");
					const quantity = Math.abs(size);
					const leverage = Number.parseInt(p.leverage || "1");

					const openValue = estimatePositionMargin({
						exchangeMargin: p.margin,
						quantity,
						entryPrice,
						leverage,
					});

					return {
						symbol,
						quantity,
						entryPrice,
						currentPrice: Number.parseFloat(p.markPrice || "0"),
						liquidationPrice: Number.parseFloat(
							p.liqPrice ?? p.liq_price ?? "0",
						),
						unrealizedPnl: Number.parseFloat(p.unrealisedPnl || "0"),
						leverage,
						side: getExchangePositionSide(p),
						openValue,
						openedAt: p.create_time || new Date().toISOString(),
					};
				});

			const exitProgress = await positionExitProgress(dbClient, dbResult.rows);
			const logicalPositions = composeLogicalMonitorPositions(gatePositions, dbResult.rows as any[]);
			const logicalPnlTotals = getLogicalMonitorPositionGroupQuantityTotals(logicalPositions);

			// 关联美股永续独立账本（仅用于统一只读展示与前端安全路由到美股专用平仓接口，不改变后端风控隔离）
			const equityPosByKey = new Map<string, any>();
			try {
				const eqRows = (
					await dbClient.execute(
						`SELECT position_id, symbol, contract, side, leverage, quantity, entry_price, mark_price,
						        margin_usdt, stop_loss, take_profit, native_stop_order_id, max_holding_hours, opened_at, source, metadata_json
						 FROM tokenized_stock_contract_positions
						 WHERE status = 'OPEN'`,
					)
				).rows as any[];
				for (const eq of eqRows) {
					let meta: Record<string, unknown> = {};
					try {
						if (typeof eq.metadata_json === "string" && eq.metadata_json) meta = JSON.parse(eq.metadata_json);
					} catch {}
					if (meta.executionMode === "dry_run") continue;
					const base = String(eq.symbol || eq.contract || "").replace(/[_-]?USDT$/i, "").toUpperCase();
					const side = String(eq.side || "long").toLowerCase();
					if (base) equityPosByKey.set(`${base}:${side}`, { ...eq, _meta: meta });
				}
			} catch {}

			const enrichWithUsEquity = (item: Record<string, any>) => {
				const base = String(item.symbol || "").replace(/[_-]?USDT$/i, "").toUpperCase();
				const side = String(item.side || "").toLowerCase();
				const eq = equityPosByKey.get(`${base}:${side}`);
				if (!eq) return item;
				const eqMeta = (eq._meta || {}) as Record<string, any>;
				const eqOpenedMs = Date.parse(String(eq.opened_at || "")) || 0;
				const eqDefaultHrs = Number(eq.max_holding_hours || 24);
				const eqTo = eqMeta.manualTimeoutOverride && typeof eqMeta.manualTimeoutOverride === "object"
					? eqMeta.manualTimeoutOverride
					: {};
				const eqDisableTo = eqTo.disableAutoTimeout === true;
				const eqExpMs = eqDisableTo
					? null
					: Number.isFinite(Number(eqTo.expiresAtMs)) && Number(eqTo.expiresAtMs) > 0
						? Number(eqTo.expiresAtMs)
						: eqOpenedMs > 0
							? eqOpenedMs + eqDefaultHrs * 3_600_000
							: null;
				return {
					...item,
					assetClass: "us_equity",
					equityPositionId: String(eq.position_id),
					positionUid: String(eq.position_id),
					position_uid: String(eq.position_id),
					stopLoss: Number(eq.stop_loss) > 0 ? Number(eq.stop_loss) : item.stopLoss,
					profitTarget: Number(eq.take_profit) > 0 ? Number(eq.take_profit) : item.profitTarget,
					nativeStopOrderId: eq.native_stop_order_id ? String(eq.native_stop_order_id) : null,
					exchangeStopPrice: Number(eqMeta.exchangeStopPrice ?? eq.stop_loss) > 0 ? Number(eqMeta.exchangeStopPrice ?? eq.stop_loss) : null,
					nativeTpOrderId: eqMeta.nativeTpOrderId ? String(eqMeta.nativeTpOrderId) : null,
					exchangeTpPrice: Number(eqMeta.exchangeTpPrice) > 0 ? Number(eqMeta.exchangeTpPrice) : null,
					openedAt: eq.opened_at || item.openedAt,
					expiresAtMs: eqExpMs,
					disableAutoTimeout: eqDisableTo,
					allowOvernight: eqTo.allowOvernight === true,
					pauseAutoManage: eqTo.pauseAutoManage === true || eqMeta.manualProtection?.pauseAutoManage === true || isExternalObserveOnlyPosition({ source: eq.source, metadata: eqMeta }),
					isExternalObserveOnly: isExternalObserveOnlyPosition({ source: eq.source, metadata: eqMeta }),
					timeHorizon: "us_equity",
					riskProfile: "us_equity",
					source: eq.source === "exchange_manual" ? "exchange_manual" : "us_equity",
					openedStrategy: String(eqMeta.strategy || eq.source || "us_equity_perp"),
					intentNote: String(eqMeta.intentNote || (eq.source === "exchange_manual" ? "交易所外部手动开仓（仅观测）" : "美股永续独立持仓")),
				};
			};

			// 批量读取交易所实测原生止损 & 原生止盈单状态，供抽屉直观展示交易所同步实况
			const nativeStopByKey = new Map<string, { id: string | null; price: number | null }>();
			const nativeTpByKey = new Map<string, { id: string | null; price: number | null }>();
			try {
				const npRows = await dbClient.execute({
					sql: "SELECT key, value FROM system_config WHERE key LIKE ? OR key LIKE ?",
					args: [`${nativeProtectionPrefix}%`, `${nativeTakeProfitPrefix}%`],
				});
				for (const r of npRows.rows as any[]) {
					const k = String(r.key || "");
					try {
						const parsed = JSON.parse(String(r.value || "{}"));
						const rec = {
							id: parsed?.id ? String(parsed.id) : null,
							price: Number(parsed?.price) > 0 ? Number(parsed.price) : null,
						};
						if (k.startsWith(nativeProtectionPrefix)) nativeStopByKey.set(k.slice(nativeProtectionPrefix.length), rec);
						else if (k.startsWith(nativeTakeProfitPrefix)) nativeTpByKey.set(k.slice(nativeTakeProfitPrefix.length), rec);
					} catch {}
				}
			} catch {}

			const positions = (logicalPositions.length > 0
				? logicalPositions.map((pos) => {
					const row = pos.localRow as any;
					const openedAtStr = row?.opened_at || pos.exchangePosition?.create_time || new Date().toISOString();
					const openedAtMs = Date.parse(String(openedAtStr)) || 0;
					const isKeltner = String(row?.opened_strategy || "") === "midterm_4h_keltner_trail";
					const defaultMaxHrs = isKeltner
						? 336
						: getPositionMaxHoldingHours(normalizePositionRiskProfile(pos.riskProfile || "medium_term"), RISK_PARAMS.MAX_HOLDING_HOURS);
					const toInfo = resolveManualTimeoutOverride(row?.intent_note, defaultMaxHrs, openedAtMs);
					const symKey = `${String(pos.symbol || "").toUpperCase().replace(/[_-]?USDT$/i, "")}_USDT:${String(pos.side || "").toLowerCase()}`;
					const ns = nativeStopByKey.get(symKey);
					const nt = nativeTpByKey.get(symKey);
					return {
						positionUid: pos.positionUid,
						position_uid: pos.positionUid,
						exitProgress: exitProgress.get(pos.positionUid || ""),
						symbol: pos.symbol,
						quantity: pos.quantity,
						entryPrice: pos.entryPrice,
						currentPrice: pos.currentPrice,
						liquidationPrice: Number.parseFloat(String(row?.liquidation_price || pos.exchangePosition?.liqPrice || "0")),
						unrealizedPnl: getLogicalMonitorPositionDisplayPnl(pos, logicalPnlTotals),
						leverage: pos.leverage,
						side: pos.side,
						openValue: estimatePositionMargin({
							exchangeMargin: pos.exchangePosition?.margin,
							quantity: pos.quantity,
							entryPrice: pos.entryPrice,
							leverage: pos.leverage,
						}),
						profitTarget: pos.profitTarget,
						stopLoss: pos.stopLoss,
						nativeStopOrderId: ns?.id ?? null,
						exchangeStopPrice: ns?.price ?? null,
						nativeTpOrderId: nt?.id ?? null,
						exchangeTpPrice: nt?.price ?? null,
						openedAt: openedAtStr,
						expiresAtMs: toInfo.effectiveExpiresAtMs,
						disableAutoTimeout: toInfo.disableAutoTimeout,
						pauseAutoManage: toInfo.pauseAutoManage || isExternalObserveOnlyPosition(row),
						isExternalObserveOnly: isExternalObserveOnlyPosition(row),
						partialClosePercentage: pos.partialClosePercentage,
						peakPnlPercent: pos.peakPnlPercent,
						timeHorizon: pos.timeHorizon,
						riskProfile: pos.riskProfile,
						source: row?.source,
						openedStrategy: row?.opened_strategy,
						intentNote: row?.intent_note,
					};
				})
				: exchangePositions).map(enrichWithUsEquity);

			return c.json({
				positions,
				exchangePositions,
				source: positionSource,
				stale: positionSource === "unavailable",
			});
		} catch (error: any) {
			return c.json({ error: error.message }, 500);
		}
	});

	/**
	 * 获取交易所当前活动挂单（含被动 Maker GTX / 限价单），带短缓存防频控
	 */
	let openOrdersCache: { orders: NormalizedOpenOrder[]; updatedAt: string; ts: number } | null = null;
	let openOrdersInFlight: Promise<{ orders: NormalizedOpenOrder[]; updatedAt: string; source: "exchange" | "unavailable" }> | null = null;
	app.get("/api/open-orders", async (c) => {
		try {
			const forceRefresh = c.req.query("refresh") === "1";
			const now = Date.now();
			const CACHE_TTL_MS = 10000;
			if (!forceRefresh && openOrdersCache && (now - openOrdersCache.ts) < CACHE_TTL_MS) {
				return c.json({
					openOrders: openOrdersCache.orders,
					source: "cache",
					stale: false,
					updatedAt: openOrdersCache.updatedAt,
				});
			}
			if (!openOrdersInFlight) {
				openOrdersInFlight = (async () => {
					const client = createExchangeClient();
					if (typeof client.getOpenOrders !== "function") {
						return { orders: [], updatedAt: new Date().toISOString(), source: "exchange" as const };
					}
					const rawOrders = await withTimeout(
						client.getOpenOrders(),
						API_FRONTEND_EXCHANGE_TIMEOUT_MS(),
						"读取当前挂单",
					);
					const intents: OpenOrderIntentMeta[] = [];
					try {
						const intentRows = await dbClient.execute(`
							SELECT client_order_id, order_id, request_json, context_json
							FROM quant_order_intents
							WHERE status IN ('prepared', 'submitted', 'acknowledged', 'uncertain')
							ORDER BY rowid DESC
							LIMIT 50
						`);
						for (const row of intentRows.rows as any[]) {
							let tif = "";
							let strategy = "";
							try {
								const reqObj = JSON.parse(String(row.request_json || "{}"));
								tif = String(reqObj?.tif || "");
							} catch {}
							try {
								const ctxObj = JSON.parse(String(row.context_json || "{}"));
								strategy = String(ctxObj?.signal?.strategy || "");
							} catch {}
							intents.push({
								clientOrderId: row.client_order_id ? String(row.client_order_id) : undefined,
								orderId: row.order_id ? String(row.order_id) : undefined,
								tif,
								strategy,
							});
						}
					} catch {}
					try {
						const restingRows = await dbClient.execute(`
							SELECT id, order_id, risk_profile, stop_loss, expires_at
							FROM llm_resting_orders
							WHERE status IN ('preparing', 'open')
							ORDER BY created_at DESC
							LIMIT 20
						`);
						for (const row of restingRows.rows as any[]) {
							intents.push({
								clientOrderId: row.id ? String(row.id) : undefined,
								orderId: row.order_id ? String(row.order_id) : undefined,
								tif: "GTX",
								source: "llm_resting",
								riskProfile: row.risk_profile ? String(row.risk_profile) : undefined,
								stopLoss: Number(row.stop_loss) > 0 ? Number(row.stop_loss) : undefined,
								expiresAt: row.expires_at ? String(row.expires_at) : undefined,
							});
						}
					} catch {}
					try {
						const eqRestingRows = await dbClient.execute(`
							SELECT id, order_id, strategy, stop_loss, expires_at
							FROM tokenized_stock_resting_orders
							WHERE execution_mode <> 'dry_run' AND status IN ('preparing', 'open')
							ORDER BY created_at DESC
							LIMIT 20
						`);
						for (const row of eqRestingRows.rows as any[]) {
							intents.push({
								clientOrderId: row.id ? String(row.id) : undefined,
								orderId: row.order_id ? String(row.order_id) : undefined,
								tif: "GTX",
								source: "us_equity_resting",
								strategy: row.strategy ? String(row.strategy) : "us_equity_gtx",
								stopLoss: Number(row.stop_loss) > 0 ? Number(row.stop_loss) : undefined,
								expiresAt: row.expires_at ? String(row.expires_at) : undefined,
							});
						}
					} catch {}
					const orders = normalizeExchangeOpenOrders(rawOrders || [], intents);
					const updatedAt = new Date().toISOString();
					openOrdersCache = { orders, updatedAt, ts: Date.now() };
					return { orders, updatedAt, source: "exchange" as const };
				})().catch((error: any) => {
					logger.warn(`仪表盘当前挂单远程读取失败: ${String(error?.message || error)}`);
					return {
						orders: openOrdersCache?.orders ?? [],
						updatedAt: openOrdersCache?.updatedAt ?? new Date().toISOString(),
						source: "unavailable" as const,
					};
				}).finally(() => {
					openOrdersInFlight = null;
				});
			}
			const result = await openOrdersInFlight;
			return c.json({
				openOrders: result.orders,
				source: result.source,
				stale: result.source === "unavailable",
				updatedAt: result.updatedAt,
			});
		} catch (error: any) {
			return c.json({ error: error.message }, 500);
		}
	});

	/**
	 * 管理员手工仓位操作接口（加密全引擎：调止盈止损 / 分批减仓与限价平仓 / 主动加仓与推演 / 调平仓过期时间 / 核验原生止损 / 统一撤改挂单）
	 */
	app.patch("/api/positions/:uid/protection", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
			const result: any = await updateCryptoPositionProtection({
				positionUid: decodeURIComponent(c.req.param("uid")),
				stopLoss: body.stopLoss !== undefined ? Number(body.stopLoss) : undefined,
				takeProfit: body.takeProfit === null ? null : body.takeProfit !== undefined ? Number(body.takeProfit) : undefined,
				moveToBreakeven: body.moveToBreakeven === true,
				pauseAutoManage: body.pauseAutoManage === true,
				confirmHighRisk: body.confirmHighRisk === true,
				idempotencyKey: c.req.header("Idempotency-Key") || (body.idempotencyKey ? String(body.idempotencyKey) : undefined),
			});
			return c.json(result, result.success ? 200 : result.requiresHighRiskConfirm ? 409 : 400);
		} catch (error: any) {
			return c.json({ success: false, message: String(error?.message || error) }, 500);
		}
	});

	app.post("/api/positions/:uid/reduce", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
			const result: any = await reduceCryptoPosition({
				positionUid: decodeURIComponent(c.req.param("uid")),
				percentage:
					body.percentage !== undefined
						? Number(body.percentage)
						: body.percent !== undefined
							? Number(body.percent)
							: undefined,
				quantity: body.quantity !== undefined ? Number(body.quantity) : undefined,
				executionType: body.executionType === "limit" ? "limit" : "market",
				limitPrice: body.limitPrice !== undefined ? Number(body.limitPrice) : undefined,
				idempotencyKey: c.req.header("Idempotency-Key") || (body.idempotencyKey ? String(body.idempotencyKey) : undefined),
			});
			openOrdersCache = null;
			return c.json(result, result.success ? 200 : 400);
		} catch (error: any) {
			return c.json({ success: false, message: String(error?.message || error) }, 500);
		}
	});

	app.post("/api/positions/:uid/add/preview", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
			const result = await previewCryptoPositionAdd({
				positionUid: decodeURIComponent(c.req.param("uid")),
				marginUsdt: body.marginUsdt !== undefined ? Number(body.marginUsdt) : undefined,
				addPercent: body.addPercent !== undefined ? Number(body.addPercent) : undefined,
				executionType: body.executionType === "limit" ? "limit" : "market",
				limitPrice: body.limitPrice !== undefined ? Number(body.limitPrice) : undefined,
			});
			return c.json(result, result.success ? 200 : 400);
		} catch (error: any) {
			return c.json({ success: false, message: String(error?.message || error) }, 500);
		}
	});

	app.post("/api/positions/:uid/add", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
			const result: any = await executeCryptoPositionAdd({
				positionUid: decodeURIComponent(c.req.param("uid")),
				marginUsdt: body.marginUsdt !== undefined ? Number(body.marginUsdt) : undefined,
				addPercent: body.addPercent !== undefined ? Number(body.addPercent) : undefined,
				executionType: body.executionType === "limit" ? "limit" : "market",
				limitPrice: body.limitPrice !== undefined ? Number(body.limitPrice) : undefined,
				ttlMinutes: body.ttlMinutes !== undefined ? Number(body.ttlMinutes) : undefined,
				confirmHighRisk: body.confirmHighRisk === true,
				idempotencyKey: c.req.header("Idempotency-Key") || (body.idempotencyKey ? String(body.idempotencyKey) : undefined),
			});
			openOrdersCache = null;
			return c.json(result, result.success ? 200 : result.requiresHighRiskConfirm ? 409 : 400);
		} catch (error: any) {
			return c.json({ success: false, message: String(error?.message || error) }, 500);
		}
	});

	app.patch("/api/positions/:uid/timeout", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
			const result: any = await updateCryptoPositionTimeout({
				positionUid: decodeURIComponent(c.req.param("uid")),
				deltaHours: body.deltaHours !== undefined ? Number(body.deltaHours) : undefined,
				expiresAtMs: body.expiresAtMs === null ? null : body.expiresAtMs !== undefined ? Number(body.expiresAtMs) : undefined,
				disableAutoTimeout: body.disableAutoTimeout !== undefined ? Boolean(body.disableAutoTimeout) : undefined,
				pauseAutoManage: body.pauseAutoManage !== undefined ? Boolean(body.pauseAutoManage) : undefined,
				confirmHighRisk: body.confirmHighRisk === true,
			});
			return c.json(result, result.success ? 200 : result.requiresHighRiskConfirm ? 409 : 400);
		} catch (error: any) {
			return c.json({ success: false, message: String(error?.message || error) }, 500);
		}
	});

	app.post("/api/positions/:uid/verify-protection", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const result = await verifyCryptoPositionProtection(decodeURIComponent(c.req.param("uid")));
			return c.json(result, result.success ? 200 : 400);
		} catch (error: any) {
			return c.json({ success: false, message: String(error?.message || error) }, 500);
		}
	});

	app.post("/api/resting-orders/cancel-all", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const result = await cancelAllUnifiedManualOrders();
			openOrdersCache = null;
			return c.json(result, result.success ? 200 : 400);
		} catch (error: any) {
			return c.json({ success: false, message: String(error?.message || error) }, 500);
		}
	});

	app.post("/api/resting-orders/:orderId/cancel", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
			const result: any = await cancelUnifiedManualOrder({
				orderId: decodeURIComponent(c.req.param("orderId")),
				symbol: body.symbol ? String(body.symbol) : undefined,
				contract: body.contract ? String(body.contract) : undefined,
				reason: body.reason ? String(body.reason) : "dashboard_manual_cancel",
			});
			openOrdersCache = null;
			return c.json(result, result.success ? 200 : result.forbidden ? 403 : 400);
		} catch (error: any) {
			return c.json({ success: false, message: String(error?.message || error) }, 500);
		}
	});

	app.patch("/api/resting-orders/:orderId", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
			const result = await modifyRestingOrderByAdmin({
				orderId: decodeURIComponent(c.req.param("orderId")),
				limitPrice: body.limitPrice !== undefined ? Number(body.limitPrice) : undefined,
				stopLoss: body.stopLoss !== undefined ? Number(body.stopLoss) : undefined,
				takeProfit: body.takeProfit === null ? null : body.takeProfit !== undefined ? Number(body.takeProfit) : undefined,
				extendMinutes: body.extendMinutes !== undefined ? Number(body.extendMinutes) : undefined,
				ttlMinutes: body.ttlMinutes !== undefined ? Number(body.ttlMinutes) : undefined,
			});
			openOrdersCache = null;
			return c.json(result, result.success ? 200 : 400);
		} catch (error: any) {
			return c.json({ success: false, message: String(error?.message || error) }, 500);
		}
	});

	/**
	 * 获取资金费率监控状态
	 */
	app.get("/api/funding-monitor", async (c) => {
		try {
			const { getFundingRateMonitorStatus } = await import(
				"../scheduler/riskCoordinator"
			);
			const status = getFundingRateMonitorStatus();
			return c.json({ success: true, ...status });
		} catch (error: any) {
			return c.json({ success: false, error: error.message }, 500);
		}
	});

	/**
	 * 获取账户价值历史（用于绘图）
	 */
	app.get("/api/history", async (c) => {
		const rangeParam = c.req.query("range");
		if (rangeParam !== undefined) {
			let range: ReturnType<typeof parseEquityRange>;
			try { range = parseEquityRange(rangeParam); }
			catch (error) { return c.json({ error: (error as Error).message }, 400); }
			try {
				const isBinance = getExchangeType() === "binance";
				const equityCurrency = isBinance ? getLatestAccountSnapshot()?.dashboardBalance?.equityCurrency : "USDT";
				if (!equityCurrency) return c.json({ error: "等待币安账户快照确认权益单位" }, 503);
				const excludedSeed = equityCurrency === "USD"
					? await findConfiguredAccountHistorySeed(dbClient, Number(process.env.INITIAL_BALANCE ?? 1000))
					: null;
				return c.json({ ...await readAccountHistoryRange(dbClient, range, Date.now(), excludedSeed), equityCurrency, walletHistorySupported: isBinance });
			}
			catch (error) { return c.json({ error: (error as Error).message }, 500); }
		}
		let query: AccountHistoryQuery;
		try {
			query = parseAccountHistoryQuery({
				start: c.req.query("start"),
				end: c.req.query("end"),
				bucket: c.req.query("bucket"),
				limit: c.req.query("limit"),
			});
		} catch (error) {
			return c.json(
				{ error: error instanceof Error ? error.message : String(error) },
				400,
			);
		}
		try {
			const filter = buildAccountHistoryWhere(query);
			const rawLimitSql = query.bucket === "raw" ? "LIMIT ?" : "";
			const args =
				query.bucket === "raw"
					? [...filter.args, query.limit]
					: filter.args;
			// 中文注释：默认仍只取最近数据；聚合查询必须显式限定范围，避免无边界扫描。
			const result = await dbClient.execute({
				sql: `SELECT timestamp, total_value, unrealized_pnl, return_percent
				FROM account_history ${filter.where}
				ORDER BY julianday(timestamp) DESC, id DESC ${rawLimitSql}`,
				args,
			});

			const raw = result.rows
				.map((row: any) => ({
					timestamp: row.timestamp,
					totalValue: Number.parseFloat(row.total_value as string) || 0,
					unrealizedPnl: Number.parseFloat(row.unrealized_pnl as string) || 0,
					returnPercent: Number.parseFloat(row.return_percent as string) || 0,
				}))
				.reverse();
			const history = limitAccountHistoryPoints(
				aggregateAccountHistory(raw, query.bucket),
				query.limit,
			);

			return c.json({
				history,
				limit: query.limit,
				bucket: query.bucket,
				timezone: "Asia/Shanghai",
				start: query.start,
				end: query.end,
			});
		} catch (error: any) {
			return c.json({ error: error.message }, 500);
		}
	});

	/**
	 * 获取交易记录 - 从数据库获取历史仓位（已平仓的记录）
	 */
	app.get("/api/trades", async (c) => {
		try {
			// 分页与筛选参数
			const page = Number.parseInt(c.req.query("page") || "1");
			const pageSize = Number.parseInt(
				c.req.query("pageSize") || c.req.query("limit") || "20",
			);
			const offset = Math.max(0, (page - 1) * pageSize);
			const symbol = (c.req.query("symbol") || "").trim();
			const assetClass = String(c.req.query("assetClass") || "all").trim().toLowerCase();
			let start: string | undefined, end: string | undefined;
			try { ({ start, end } = parseAccountHistoryQuery({ start: c.req.query("start"), end: c.req.query("end") })); }
			catch (error) { return c.json({ error: String((error as Error).message) }, 400); }

			const whereClauses: string[] = [];
			const whereArgs: any[] = [];
			if (symbol) {
				whereClauses.push("symbol = ?");
				whereArgs.push(symbol);
			}
			if (start) {
				whereClauses.push("julianday(timestamp) >= julianday(?)");
				whereArgs.push(start);
			}
			if (end) {
				whereClauses.push("julianday(timestamp) <= julianday(?)");
				whereArgs.push(end);
			}
			const whereSql = whereClauses.length
				? `WHERE ${whereClauses.join(" AND ")}`
				: "";

			logger.info(
				`查询交易记录: page=${page}, pageSize=${pageSize}, symbol=${symbol || "all"}, assetClass=${assetClass}, start=${start || "-"}, end=${end || "-"}`,
			);

			const includeCrypto = assetClass !== "us_equity";
			const includeEquity = assetClass !== "crypto";
			const fetchLimit = offset + pageSize;

			let cryptoTrades: any[] = [];
			let cryptoTotal = 0;
			if (includeCrypto) {
				const [result, countRes] = await Promise.all([
					dbClient.execute({
						sql: `SELECT * FROM trades ${whereSql} ORDER BY julianday(timestamp) DESC, id DESC LIMIT ?`,
						args: [...whereArgs, fetchLimit],
					}),
					dbClient.execute({
						sql: `SELECT COUNT(*) AS total FROM trades ${whereSql}`,
						args: whereArgs,
					}),
				]);
				cryptoTotal = Number((countRes.rows[0] as any)?.total || 0);
				cryptoTrades = (result.rows || []).map((row: any) => ({
					id: row.id,
					orderId: row.order_id,
					positionUid: row.position_uid || null,
					position_uid: row.position_uid || null,
					symbol: row.symbol,
					side: row.side,
					type: row.type,
					price: Number.parseFloat(row.price || "0"),
					quantity: Number.parseFloat(row.quantity || "0"),
					leverage: Number.parseInt(row.leverage || "1"),
					pnl: row.pnl != null ? Number.parseFloat(row.pnl) : null,
					fee: Number.parseFloat(row.fee || "0"),
					timestamp: row.timestamp,
					status: row.status,
					timeHorizon: row.time_horizon || null,
					riskProfile: row.risk_profile || null,
					assetClass: "crypto",
				}));
			}

			let equityTrades: any[] = [];
			let equityTotal = 0;
			if (includeEquity) {
				try {
					const eqWhere: string[] = ["COALESCE(t.metadata_json,'') NOT LIKE '%\"dry_run\"%'"];
					const eqArgs: any[] = [];
					if (symbol) {
						const normBase = symbol.replace(/[_-]?USDT$/i, "").toUpperCase();
						eqWhere.push("(UPPER(t.symbol)=? OR UPPER(t.symbol)=? OR UPPER(t.contract)=?)");
						eqArgs.push(symbol.toUpperCase(), `${normBase}USDT`, `${normBase}_USDT`);
					}
					if (start) {
						eqWhere.push("julianday(t.timestamp) >= julianday(?)");
						eqArgs.push(start);
					}
					if (end) {
						eqWhere.push("julianday(t.timestamp) <= julianday(?)");
						eqArgs.push(end);
					}
					const eqWhereSql = `WHERE ${eqWhere.join(" AND ")}`;
					const [eqRes, eqCountRes] = await Promise.all([
						dbClient.execute({
							sql: `SELECT t.*, p.entry_price AS position_entry_price, p.metadata_json AS position_metadata_json
							      FROM tokenized_stock_contract_trades t
							      LEFT JOIN tokenized_stock_contract_positions p ON p.position_id = t.position_id
							      ${eqWhereSql}
							      ORDER BY julianday(t.timestamp) DESC, t.id DESC LIMIT ?`,
							args: [...eqArgs, fetchLimit],
						}),
						dbClient.execute({
							sql: `SELECT COUNT(*) AS total FROM tokenized_stock_contract_trades t ${eqWhereSql}`,
							args: eqArgs,
						}),
					]);
					equityTotal = Number((eqCountRes.rows[0] as any)?.total || 0);
					equityTrades = (eqRes.rows || []).map((row: any) => {
						let meta: Record<string, any> = {};
						let posMeta: Record<string, any> = {};
						try {
							if (typeof row.metadata_json === "string" && row.metadata_json) meta = JSON.parse(row.metadata_json);
						} catch {}
						try {
							if (typeof row.position_metadata_json === "string" && row.position_metadata_json) {
								posMeta = JSON.parse(row.position_metadata_json);
							}
						} catch {}
						const feeFromFills = Array.isArray(meta.fills)
							? meta.fills.reduce((s: number, f: any) => s + Math.abs(Number(f?.fee || 0)), 0)
							: Number(meta.fee || 0);
						const safeFee = Number.isFinite(feeFromFills) ? feeFromFills : 0;
						const closePrice = Number.parseFloat(row.price || "0");
						const qty = Number.parseFloat(row.quantity || "0");
						const isClose = String(row.type || "").toLowerCase() === "close";
						let pnlVal: number | null =
							meta.realizedPnl != null && Number.isFinite(Number(meta.realizedPnl))
								? Number(meta.realizedPnl)
								: null;
						if (pnlVal === null && isClose) {
							const fills = Array.isArray(meta.fills) ? meta.fills : [];
							const fillsWithRealized = fills.filter(
								(f: any) => f?.realizedPnl != null && Number.isFinite(Number(f.realizedPnl)) && Number(f.realizedPnl) !== 0,
							);
							if (fillsWithRealized.length > 0) {
								const gross = fills.reduce((s: number, f: any) => s + Number(f?.realizedPnl || 0), 0);
								pnlVal = Number((gross - safeFee).toFixed(4));
							} else {
								const entryPrice = Number(meta.entryPrice || row.position_entry_price || 0);
								const mult = Math.max(0, Number(posMeta.quantoMultiplier || meta.quantoMultiplier || 1)) || 1;
								const dir = String(row.side || "").toLowerCase() === "short" ? -1 : 1;
								if (entryPrice > 0 && closePrice > 0 && qty > 0) {
									pnlVal = Number((((closePrice - entryPrice) * qty * mult * dir) - safeFee).toFixed(4));
								}
							}
						}
						return {
							id: `eq_${row.id}`,
							orderId: row.order_id || null,
							positionUid: row.position_id || null,
							position_uid: row.position_id || null,
							symbol: String(row.symbol || "").replace(/USDT$/i, ""),
							side: row.side,
							type: row.type,
							price: closePrice,
							quantity: qty,
							leverage: Number.parseFloat(row.leverage || "1"),
							pnl: pnlVal,
							fee: safeFee,
							timestamp: row.timestamp,
							status: "filled",
							timeHorizon: "us_equity",
							riskProfile: "us_equity",
							source: row.source || "us_equity",
							assetClass: "us_equity",
						};
					});
				} catch {}
			}

			const total = cryptoTotal + equityTotal;
			const merged = [...cryptoTrades, ...equityTrades].sort(
				(a, b) => Date.parse(String(b.timestamp || "")) - Date.parse(String(a.timestamp || "")),
			);
			const trades = merged.slice(offset, offset + pageSize);

			return c.json({ trades, page, pageSize, total });
		} catch (error: any) {
			logger.error("获取历史仓位失败:", error);
			return c.json({ error: error.message }, 500);
		}
	});

	/**
	 * 获取交易后对账记录
	 */
	app.get("/api/trade-reconciliations", async (c) => {
		try {
			await ensureTradeReconciliationTable(dbClient);
			const page = Math.max(1, Number.parseInt(c.req.query("page") || "1"));
			const pageSize = Math.min(
				200,
				Math.max(
					1,
					Number.parseInt(
						c.req.query("pageSize") || c.req.query("limit") || "50",
					),
				),
			);
			const offset = (page - 1) * pageSize;
			const symbol = (c.req.query("symbol") || "").trim().toUpperCase();
			const orderId = (c.req.query("orderId") || "").trim();
			const consistentParam = (c.req.query("consistent") || "")
				.trim()
				.toLowerCase();
			const onlyInconsistent = ["false", "0", "no", "inconsistent"].includes(
				consistentParam,
			);
			const onlyConsistent = ["true", "1", "yes", "consistent"].includes(
				consistentParam,
			);

			const whereClauses: string[] = [];
			const whereArgs: any[] = [];
			if (symbol) {
				whereClauses.push("symbol = ?");
				whereArgs.push(symbol);
			}
			if (orderId) {
				whereClauses.push("order_id = ?");
				whereArgs.push(orderId);
			}
			if (onlyInconsistent) {
				whereClauses.push("consistent = 0");
			} else if (onlyConsistent) {
				whereClauses.push("consistent = 1");
			}
			const whereSql = whereClauses.length
				? `WHERE ${whereClauses.join(" AND ")}`
				: "";

			const result = await dbClient.execute({
				sql: `SELECT * FROM trade_reconciliations ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
				args: [...whereArgs, pageSize, offset],
			});
			const countRes = await dbClient.execute({
				sql: `SELECT COUNT(*) AS total FROM trade_reconciliations ${whereSql}`,
				args: whereArgs,
			});
			const summaryRes = await dbClient.execute({
				sql: `SELECT
                COUNT(*) AS total,
                SUM(CASE WHEN consistent = 0 THEN 1 ELSE 0 END) AS inconsistent_total,
                SUM(CASE WHEN consistent = 1 THEN 1 ELSE 0 END) AS consistent_total
              FROM trade_reconciliations`,
				args: [],
			});

			const records = (result.rows || []).map((row: any) => {
				let details: any = {};
				try {
					details = row.details ? JSON.parse(String(row.details)) : {};
				} catch {
					details = {};
				}
				return {
					id: row.id,
					orderId: row.order_id,
					symbol: row.symbol,
					side: row.side,
					type: row.type,
					exchangeOrderStatus: row.exchange_order_status,
					internalOrderStatus: row.internal_order_status,
					dbTradeStatus: row.db_trade_status,
					exchangePositionStatus: row.exchange_position_status,
					exchangePositionSize: Number.parseFloat(
						row.exchange_position_size || "0",
					),
					exchangePositionSide: row.exchange_position_side,
					localPositionStatus: row.local_position_status,
					localPositionSize: Number.parseFloat(row.local_position_size || "0"),
					consistent: Number(row.consistent || 0) === 1,
					details,
					createdAt: row.created_at,
				};
			});

			const summaryRow = summaryRes.rows[0] as any;
			return c.json({
				success: true,
				records,
				page,
				pageSize,
				total: Number((countRes.rows[0] as any)?.total || 0),
				summary: {
					total: Number(summaryRow?.total || 0),
					consistent: Number(summaryRow?.consistent_total || 0),
					inconsistent: Number(summaryRow?.inconsistent_total || 0),
				},
			});
		} catch (error: any) {
			logger.error("获取交易后对账记录失败:", error);
			return c.json({ success: false, error: error.message }, 500);
		}
	});

	app.get("/api/trade-state-check", async (c) => {
		try {
			const refresh = ["true", "1", "yes"].includes(
				String(c.req.query("refresh") || "").toLowerCase(),
			);
			let result = getLatestTradingStartupCheckResult();
			if (refresh || !result) {
				const exchangeClient = createExchangeClient();
				result = await runTradingStartupCheck({
					dbClient,
					exchangeClient,
					inconsistentLimit: Number.parseInt(
						process.env.STARTUP_TRADE_STATE_CHECK_RECONCILIATION_LIMIT || "20",
					),
				});
				setLatestTradingStartupCheckResult(result);
			}
			return c.json({
				success: true,
				checked: !!result,
				result,
			});
		} catch (error: any) {
			logger.error("读取交易启动自检状态失败:", error);
			return c.json(
				{
					success: false,
					message: error.message || "读取交易启动自检状态失败",
				},
				500,
			);
		}
	});

	/**
	 * 获取 Agent 决策日志
	 */
	app.get("/api/logs", async (c) => {
		const pageRaw = Number.parseInt(c.req.query("page") || "1", 10);
		const page = Number.isFinite(pageRaw) ? Math.max(1, pageRaw) : 1;
		const pageSizeRaw = Number.parseInt(
			c.req.query("pageSize") || c.req.query("limit") || "20",
			10,
		);
		const pageSize = Number.isFinite(pageSizeRaw)
			? Math.max(1, Math.min(100, pageSizeRaw))
			: 20;
		const q = (c.req.query("q") || "").trim();
		const start = (c.req.query("start") || "").trim();
		const end = (c.req.query("end") || "").trim();
		// 中文注释：首页最新决策卡片允许游客只读；历史分页、搜索和时间过滤仍需登录。
		const isPublicLatestRead = page === 1 && pageSize === 1 && !q && !start && !end;
		if (!isPublicLatestRead) {
			const auth = requireDashboardAuth(c);
			if (!auth.ok) return auth.response;
		}
		try {
			let range;
			try { range = parseAccountHistoryQuery({ start, end }); }
			catch (error) { return c.json({ error: String((error as Error).message) }, 400); }
			const offset = Math.max(0, (page - 1) * pageSize);

			const whereClauses: string[] = [];
			const args: any[] = [];
			if (start) {
				whereClauses.push("julianday(timestamp) >= julianday(?)");
				args.push(range.start!);
			}
			if (end) {
				whereClauses.push("julianday(timestamp) <= julianday(?)");
				args.push(range.end!);
			}
			if (q) {
				whereClauses.push("(decision LIKE ? OR actions_taken LIKE ? OR market_analysis LIKE ?)");
				args.push(`%${q}%`, `%${q}%`, `%${q}%`);
			}
			const whereSql = whereClauses.length
				? `WHERE ${whereClauses.join(" AND ")}`
				: "";

			const reader = options.decisionReadDb ?? dbClient;
			const source = await decisionSource(reader, !isPublicLatestRead || requireDashboardAuth(c).ok,
				q ? undefined : {size:pageSize, offset, start:start ? range.start : undefined, end:end ? range.end : undefined});
			args.unshift(...source.args);
			const result = await reader.execute({
				sql: `SELECT * FROM ${source.sql} ${whereSql}
              ORDER BY julianday(timestamp) DESC, id DESC
              LIMIT ? OFFSET ?`,
				args: [...args, pageSize, source.count ? 0 : offset],
			});

			const countRes = await reader.execute(source.count ?? {
				sql: `SELECT COUNT(*) AS total FROM ${source.sql} ${whereSql}`,
				args,
			});
			const total = (countRes.rows[0] as any).total || 0;

			const logs = result.rows.map((row: any) => {
				const {decisionCompletion,postProcessing}=readDecisionAuditStatus(row.market_analysis);
				let actionsCount = 0;
				let actionErrors = 0;
				const actionsTaken = redactActionsTakenForResponse(row.actions_taken);
				try {
					const actions = JSON.parse(actionsTaken || "[]");
					if (Array.isArray(actions)) {
						actionsCount = actions.length;
						actionErrors = actions.filter((action: any) => action?.isError).length;
					}
				} catch {}
				return {
					id: row.id,
					timestamp: row.timestamp,
					iteration: row.iteration,
					...(row.portfolio ? { portfolio: JSON.parse(row.portfolio) } : {}),
					decision: row.decision,
					decisionCompletion,
					postProcessing,
					actionsTaken,
					actionsCount,
					actionErrors,
					signalContext: extractDecisionSignalContext(row),
					accountValue: row.account_value,
					positionsCount: row.positions_count,
				};
			});

			return c.json({ logs, page, pageSize, total });
		} catch (error: any) {
			return c.json({ error: error.message }, 500);
		}
	});

	/**
	 * 获取交易统计
	 */
	app.get("/api/stats", async (c) => {
		try {
			// 中文注释：按 position_uid 聚合完整仓位生命周期，分批减仓只算一笔交易。
			const lifecycleExpression = getLifecycleSqlGroupExpression();
			const lifecycleResult = await dbClient.execute({
				sql: `SELECT
				        ${lifecycleExpression} AS lifecycle_id,
				        SUM(CAST(pnl AS REAL)) AS pnl,
				        SUM(CAST(COALESCE(fee, 0) AS REAL)) AS fee,
				        COUNT(*) AS close_legs,
				        strftime('%Y-%m-%dT%H:%M:%fZ', MAX(julianday(timestamp))) AS closed_at
				      FROM trades
				      WHERE type = 'close' AND pnl IS NOT NULL
				      GROUP BY ${lifecycleExpression}`,
				args: [],
			});
			const lifecyclePnls = lifecycleResult.rows.map((row: any) => Number.parseFloat(String(row.pnl || 0)) || 0);
			const totalTrades = lifecyclePnls.length;
			const winTrades = lifecyclePnls.filter((pnl) => pnl > 0).length;
			const winRate = totalTrades > 0 ? (winTrades / totalTrades) * 100 : 0;
			const closedTradePnl = lifecyclePnls.reduce((sum, pnl) => sum + pnl, 0);

			// 首页“总盈亏”展示账户净值变化，不直接累加每笔平仓流水。
			// 分批平仓、历史重置或重复对账记录都会让 SUM(trades.pnl) 偏离真实账户表现。
			let totalPnl = closedTradePnl;
			try {
				const initialResult = await dbClient.execute(
					"SELECT total_value FROM account_history ORDER BY julianday(timestamp) ASC, id ASC LIMIT 1",
				);
				const initialBalance = initialResult.rows[0]
					? Number.parseFloat(String(initialResult.rows[0].total_value || 0))
					: 0;
				if (initialBalance > 0) {
					const snap = getLatestAccountSnapshot();
					if (snap && Number.isFinite(Number(snap.totalBalance))) {
						totalPnl = Number(snap.totalBalance) - initialBalance;
					} else {
						const latestResult = await dbClient.execute(
							"SELECT total_value FROM account_history ORDER BY julianday(timestamp) DESC, id DESC LIMIT 1",
						);
						if (latestResult.rows[0]) {
							const latestBalance = Number.parseFloat(
								String(latestResult.rows[0].total_value || 0),
							);
							if (Number.isFinite(latestBalance)) {
								totalPnl = latestBalance - initialBalance;
							}
						}
					}
				}
			} catch {}

			const winningPnls = lifecyclePnls.filter((pnl) => pnl > 0);
			const losingPnls = lifecyclePnls.filter((pnl) => pnl < 0);
			const maxWin = winningPnls.length > 0 ? Math.max(...winningPnls) : 0;
			const maxLoss = losingPnls.length > 0 ? Math.min(...losingPnls) : 0;
			const grossProfit = winningPnls.reduce((sum, pnl) => sum + pnl, 0);
			const grossLoss = Math.abs(losingPnls.reduce((sum, pnl) => sum + pnl, 0));
			const avgWin = winningPnls.length > 0 ? grossProfit / winningPnls.length : 0;
			const avgLoss = losingPnls.length > 0 ? grossLoss / losingPnls.length : 0;
			const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? 99 : 0;

			// 夏普比率计算（基于账户历史净值序列；无风险利率按0处理）
			let sharpeRatio = 0;
			try {
				sharpeRatio = await readDashboardSharpe();
			} catch {}

			return c.json({
				totalTrades,
				winTrades,
				lossTrades: totalTrades - winTrades,
				winRate,
				totalPnl,
				maxWin,
				maxLoss,
				avgWin,
				avgLoss,
				profitFactor,
				sharpeRatio,
			});
		} catch (error: any) {
			return c.json({ error: error.message }, 500);
		}
	});

	app.get("/api/reports/trading", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok) return c.json({ success: false, message: auth.message }, 403);

			const period = c.req.query("period") === "week" ? "week" : "day";
			const dateText = c.req.query("date") || chinaDateText();
			let range;
			try { range = chinaReportRange(dateText, period); }
			catch { return c.json({ success: false, message: "日期无效" }, 400); }
			const { startIso, endIso } = range;

			const lifecycleExpression = getLifecycleSqlGroupExpression();
			const tradesRes = await dbClient.execute({
				sql: `SELECT
				        ${lifecycleExpression} AS lifecycle_id,
				        MAX(symbol) AS symbol,
				        MAX(side) AS side,
				        SUM(CAST(pnl AS REAL)) AS pnl,
				        SUM(CAST(COALESCE(fee, 0) AS REAL)) AS fee,
				        strftime('%Y-%m-%dT%H:%M:%fZ', MAX(julianday(timestamp))) AS timestamp,
				        COUNT(*) AS close_legs
				      FROM trades
				      WHERE type='close' AND pnl IS NOT NULL AND julianday(timestamp) >= julianday(?) AND julianday(timestamp) < julianday(?)
				      GROUP BY ${lifecycleExpression}
				      ORDER BY MAX(julianday(timestamp)) ASC, MAX(id) ASC`,
				args: [startIso, endIso],
			});
			const trades = tradesRes.rows.map((row: any) => ({
				symbol: String(row.symbol || ""),
				side: String(row.side || ""),
				pnl: Number(row.pnl || 0),
				fee: Number(row.fee || 0),
				timestamp: String(row.timestamp || ""),
				closeLegs: Number(row.close_legs || 1),
			}));
			const totalTrades = trades.length;
			const winTrades = trades.filter((t) => t.pnl > 0).length;
			const lossTrades = trades.filter((t) => t.pnl < 0).length;
			const totalPnl = trades.reduce((sum, t) => sum + t.pnl, 0);
			const totalFee = trades.reduce((sum, t) => sum + t.fee, 0);
			const avgPnl = totalTrades > 0 ? totalPnl / totalTrades : 0;
			const grossProfit = trades.filter((t) => t.pnl > 0).reduce((sum, t) => sum + t.pnl, 0);
			const grossLoss = Math.abs(trades.filter((t) => t.pnl < 0).reduce((sum, t) => sum + t.pnl, 0));

			const bySymbol = new Map<string, { symbol: string; trades: number; wins: number; pnl: number; fee: number }>();
			for (const trade of trades) {
				const item = bySymbol.get(trade.symbol) || { symbol: trade.symbol, trades: 0, wins: 0, pnl: 0, fee: 0 };
				item.trades += 1;
				if (trade.pnl > 0) item.wins += 1;
				item.pnl += trade.pnl;
				item.fee += trade.fee;
				bySymbol.set(trade.symbol, item);
			}
			const symbolStats = Array.from(bySymbol.values())
				.map((item) => ({ ...item, winRate: item.trades > 0 ? (item.wins / item.trades) * 100 : 0 }))
				.sort((a, b) => b.pnl - a.pnl);

			const hist = await dbClient.execute({
				sql: `SELECT timestamp, total_value FROM account_history WHERE julianday(timestamp) >= julianday(?) AND julianday(timestamp) < julianday(?) ORDER BY julianday(timestamp) ASC, id ASC`,
				args: [startIso, endIso],
			});
			let peak = 0;
			let maxDrawdown = 0;
			for (const row of hist.rows as any[]) {
				const equity = Number(row.total_value || 0);
				if (equity > peak) peak = equity;
				if (peak > 0) maxDrawdown = Math.max(maxDrawdown, ((peak - equity) / peak) * 100);
			}

			let filterStats: Array<{ filter: string; count: number }> = [];
			try {
				const signals = await dbClient.execute({
					sql: `SELECT filters FROM market_signals INDEXED BY idx_market_signals_report_instant
					      WHERE julianday(created_at) >= julianday(?) AND julianday(created_at) < julianday(?)
					      ORDER BY rowid`,
					args: [startIso, endIso],
				});
				const counts = new Map<string, number>();
				for (const row of signals.rows as any[]) {
					try {
						const filters = JSON.parse(String(row.filters || "[]"));
						if (Array.isArray(filters)) for (const f of filters) counts.set(String(f), (counts.get(String(f)) || 0) + 1);
					} catch {}
				}
				filterStats = Array.from(counts.entries()).map(([filter, count]) => ({ filter, count })).sort((a, b) => b.count - a.count).slice(0, 20);
			} catch {}

			return c.json({
				success: true,
				period,
				start: startIso,
				end: endIso,
				summary: {
					totalTrades,
					winTrades,
					lossTrades,
					winRate: totalTrades > 0 ? (winTrades / totalTrades) * 100 : 0,
					totalPnl,
					avgPnl,
					totalFee,
					profitFactor: grossLoss > 0 ? grossProfit / grossLoss : 0,
					maxDrawdown,
				},
				symbolStats,
				filterStats,
			});
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	/**
	 * 只读数据统计与交易日历聚合接口（支持按资产类别、时间范围与资金费率口径筛选）
	 */
	app.get("/api/analytics/overview", async (c) => {
		try {
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, process.env.CLOSE_POSITION_PASSWORD || "");
			if (!auth.ok) return c.json({ success: false, message: auth.message }, 403);

			const assetClass = c.req.query("assetClass") || "all";
			const range = c.req.query("range") || "90d";
			const from = c.req.query("from") || undefined;
			const to = c.req.query("to") || undefined;
			const includeFunding = c.req.query("includeFunding") === "1" || c.req.query("includeFunding") === "true";

			const data = await computeTradingAnalytics(dbClient, {
				assetClass,
				range,
				from,
				to,
				includeFunding,
			});
			c.header("Cache-Control", "no-store");
			return c.json(data);
		} catch (error: any) {
			logger.error("获取数据统计失败:", error);
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	// Keep both historical URLs, but the dashboard only needs one request.
	for (const path of ["/api/reports/model-performance","/api/reports/strategy-performance"]) {
		app.get(path, async (c) => {
			try {
				const bearer = c.req.header("Authorization") || "";
				const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
				const auth = verifyToken(token, process.env.CLOSE_POSITION_PASSWORD || "");
				if (!auth.ok) return c.json({ success: false, message: auth.message }, 403);
				const limit = Math.max(20, Math.min(1000, Number.parseInt(c.req.query("limit") || "300") || 300));
				const horizon = Math.max(1, Math.min(96, Number.parseInt(c.req.query("horizonBars") || "12") || 12));
				c.header("Cache-Control","no-store");
				return c.json(await decisionPerformance(options.decisionReadDb ?? dbClient,limit,horizon));
			} catch (error: any) {
				return c.json({ success:false,message:error.message },500);
			}
		});
	}

	/**
	 * 获取当前预警任务列表（价格预警/指标任务/持仓突破）
	 */
	app.get("/api/alerts", async (c) => {
		try {
			// 支持筛选参数：status=active|expired|all（默认all）
			const status = (c.req.query("status") || "all").trim();
			const result = await dbClient.execute({
				sql: `SELECT key, value, updated_at
              FROM system_config
              WHERE key LIKE 'alert:%' OR key LIKE 'indicator_task:%' OR key LIKE 'pos_breakout:%'
              ORDER BY updated_at DESC`,
				args: [],
			});

			const now = Date.now();
			const items = result.rows.map((row: any) => {
				const key = row.key as string;
				const payloadStr = row.value as string;
				let payload: any = null;
				try {
					payload = JSON.parse(payloadStr);
				} catch {
					payload = payloadStr;
				}
				const expiresAt = payload?.expiresAt
					? new Date(payload.expiresAt).getTime()
					: 0;
				const expired = !!expiresAt && now > expiresAt;
				const timeRemainingMs = expired
					? 0
					: expiresAt
						? Math.max(0, expiresAt - now)
						: 0;
				return {
					key,
					type: key.split(":")[0],
					payload,
					expired,
					timeRemainingMs,
					updatedAt: row.updated_at,
				};
			});

			// 根据 status 参数进行筛选
			const filtered =
				status === "active"
					? items.filter((i) => !i.expired)
					: status === "expired"
						? items.filter((i) => i.expired)
						: items;

			return c.json({ items: filtered });
		} catch (error: any) {
			return c.json({ error: error.message }, 500);
		}
	});

	/**
	 * 获取多个币种的实时价格
	 */
	app.get("/api/prices", async (c) => {
		try {
			if (c.req.query("tracked") === "true") {
				const mode = await getSymbolFilterMode();
				const pool = peekCandidatePoolManager();
				const watched = mode === "whitelist" ? await getWhitelist() : (pool?.isEnabled() && pool.getStats().isRunning ? pool.getCandidateSymbols() : []);
				const positions = getLatestPositionsSnapshot() || [];
				const symbols = trackedTickerSymbols(positions, watched);
				const roles = trackedTickerRoles(positions, watched, mode);
				const prices: Record<string, number> = {};
				const changes24h: Record<string, number> = {};
				const observedAt: Record<string, number> = {};
				const readCachedQuote = (symbol: string) =>
					scannerMarketDataCache.peekTicker(`${symbol}_USDT`)
					|| sharedMarketDataCache.peekTicker(`${symbol}_USDT`);
				const missing: string[] = [];
				let staleOrMissing = false;
				const nowMs = Date.now();
				for (const symbol of symbols) {
					const quote = readCachedQuote(symbol);
					if (quote) {
						prices[symbol] = quote.price;
						observedAt[symbol] = quote.observedAt;
						if (quote.priceChange24h !== undefined) changes24h[symbol] = quote.priceChange24h;
						if (nowMs - quote.observedAt > 20_000 || quote.priceChange24h === undefined) {
							staleOrMissing = true;
						}
					} else {
						missing.push(symbol);
						staleOrMissing = true;
					}
				}
				const source = missing.length > 0 ? "tracking_cache_refreshing" : "tracking_cache";
				if (staleOrMissing) {
					// 非阻塞 SWR：立即返回当前缓存不拖慢首屏，后台单次批量接口 150ms 刷新全部跟踪币
					triggerTrackedTickersBackgroundRefresh(symbols);
				}
				return c.json({ symbols, prices, changes24h, roles, observedAt, source, timestamp: new Date().toISOString() });
			}
			const symbolsParam = c.req.query("symbols") || "BTC,ETH,SOL,BNB,DOGE,XRP";
			const symbols = symbolsParam.split(",").map((s) => s.trim());

			return c.json(await getDashboardPrices(symbols));
		} catch (error: any) {
			return c.json({ error: error.message }, 500);
		}
	});

	app.get("/api/market/spreads", async (c) => {
		try {
			const symbols = (c.req.query("symbols") || "BTC,ETH,SOL,BNB,XRP,DOGE")
				.split(",")
				.map((s) => s.trim().toUpperCase().replace(/[_-]?USDT$/i, "").replace(/[^A-Z0-9]/g, ""))
				.filter(Boolean)
				.slice(0, 20);
			const fetchJson = async (url: string) => {
				const controller = new AbortController();
				const timeout = setTimeout(() => controller.abort(), 8000);
				try {
					const res = await fetch(url, { signal: controller.signal });
					if (!res.ok) throw new Error(`HTTP ${res.status}`);
					return await res.json();
				} finally {
					clearTimeout(timeout);
				}
			};
			const notify = c.req.query("notify") === "1";
			const priceThresholdPct = Number.parseFloat(c.req.query("priceThresholdPct") || process.env.SPREAD_ALERT_PRICE_THRESHOLD_PCT || "0.2");
			const fundingThresholdPct = Number.parseFloat(c.req.query("fundingThresholdPct") || process.env.SPREAD_ALERT_FUNDING_THRESHOLD_PCT || "0.05");
			const rows = await Promise.all(symbols.map(async (symbol) => {
				const result: any = { symbol, prices: {}, fundingRates: {}, errors: {} };
				await Promise.all([
					(async () => {
						try {
							const data = await fetchJson(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${symbol}USDT`);
							result.prices.binance = Number(data.markPrice || data.indexPrice || 0);
							result.fundingRates.binance = Number(data.lastFundingRate || 0);
						} catch (e: any) { result.errors.binance = String(e?.message || e); }
					})(),
					(async () => {
						try {
							const ticker = await fetchJson(`https://www.okx.com/api/v5/market/ticker?instId=${symbol}-USDT-SWAP`);
							result.prices.okx = Number(ticker.data?.[0]?.last || 0);
							const funding = await fetchJson(`https://www.okx.com/api/v5/public/funding-rate?instId=${symbol}-USDT-SWAP`);
							result.fundingRates.okx = Number(funding.data?.[0]?.fundingRate || 0);
						} catch (e: any) { result.errors.okx = String(e?.message || e); }
					})(),
					(async () => {
						try {
							const data = await fetchJson(`https://api.gateio.ws/api/v4/futures/usdt/contracts/${symbol}_USDT`);
							result.prices.gate = Number(data.mark_price || data.last_price || 0);
							result.fundingRates.gate = Number(data.funding_rate || 0);
						} catch (e: any) { result.errors.gate = String(e?.message || e); }
					})(),
				]);
				const priceValues = Object.values(result.prices).map(Number).filter((v) => Number.isFinite(v) && v > 0);
				const fundingValues = Object.values(result.fundingRates).map(Number).filter((v) => Number.isFinite(v));
				if (priceValues.length >= 2) {
					const max = Math.max(...priceValues);
					const min = Math.min(...priceValues);
					const avg = priceValues.reduce((s, v) => s + v, 0) / priceValues.length;
					result.priceSpreadPct = avg > 0 ? ((max - min) / avg) * 100 : 0;
				}
				if (fundingValues.length >= 2) result.fundingSpreadPct = (Math.max(...fundingValues) - Math.min(...fundingValues)) * 100;
				return result;
			}));
			const anomalies = rows.filter((row: any) =>
				Number(row.priceSpreadPct || 0) >= priceThresholdPct ||
				Math.abs(Number(row.fundingSpreadPct || 0)) >= fundingThresholdPct,
			);
			if (notify && anomalies.length > 0) {
				await sendNotification({
					type: "market.spread_alert",
					level: "info",
					title: "多交易所价差提醒",
					message: anomalies.map((row: any) => `${row.symbol} 价差=${Number(row.priceSpreadPct || 0).toFixed(4)}% funding差=${Number(row.fundingSpreadPct || 0).toFixed(4)}%`).join("\n"),
					data: { priceThresholdPct, fundingThresholdPct, anomalies },
				});
			}
			return c.json({ success: true, rows, anomalies, thresholds: { priceThresholdPct, fundingThresholdPct }, timestamp: new Date().toISOString() });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	/**
	 * 获取K线数据，用于前端交易记录图表展示
	 */
	const portfolioCandles = new PortfolioCandleHub(async (symbol, timeframe) => {
		// Reuse the shared rate-limited REST cache when the live channel is unavailable.
		const rows = await sharedMarketDataCache.getCandles(symbol + "_USDT", timeframe, 6);
		return normalizeCandles(rows).map(bar => ({...bar, time: Math.floor(bar.timestamp / 1000)}));
	});

	app.get("/api/market/candles/live", c => portfolioCandleStream(c, portfolioCandles, getExchangeType()));

	/**
	 * 币安私有用户数据流秒级同步 SSE 推送：
	 * 当用户在交易所开仓、加减仓、平仓或调整止盈止损时，服务端对账完成后即时推送前端刷新。
	 */
	app.get("/api/exchange-sync/stream", (c) => {
		c.header("X-Accel-Buffering", "no");
		c.header("Cache-Control", "no-store, no-transform");
		return streamSSE(c, async (stream) => {
			let finish!: () => void;
			const done = new Promise<void>((resolve) => {
				finish = resolve;
			});
			stream.onAbort(finish);
			const onSync = (payload: any) => {
				openOrdersCache = null;
				void stream.writeSSE({ data: JSON.stringify(payload) }).catch(finish);
			};
			exchangeSyncBus.on("sync", onSync);
			const hb = setInterval(() => {
				void stream.writeSSE({ event: "ping", data: "{}" }).catch(finish);
			}, 25_000);
			const expiry = setTimeout(finish, 5 * 60_000);
			try {
				await stream.writeSSE({
					data: JSON.stringify({ type: "connected", stream: getBinanceUserDataStreamStatus(), timestamp: new Date().toISOString() }),
					retry: 5000,
				});
				await done;
			} finally {
				clearInterval(hb);
				clearTimeout(expiry);
				exchangeSyncBus.off("sync", onSync);
			}
		});
	});

	app.get("/api/exchange-sync/status", (c) => {
		return c.json({ success: true, stream: getBinanceUserDataStreamStatus() });
	});

	app.get("/api/market/candles", async (c) => {
		try {
			const rawSymbol = (c.req.query("symbol") || "BTC").trim().toUpperCase();
			const symbol = rawSymbol.replace(/[_-]?USDT$/i, "").replace(/[^A-Z0-9]/g, "");
			if (!symbol) return c.json({ success: false, message: "缺少symbol" }, 400);

			const timeframe = (c.req.query("timeframe") || "15m").trim();
			if (!chartPeriods.has(timeframe)) {
				return c.json({ success: false, message: "不支持的K线周期" }, 400);
			}

			const requestedLimit = Number.parseInt(c.req.query("limit") || "500", 10);
			const limit = Math.min(1000, Math.max(50, Number.isFinite(requestedLimit) ? requestedLimit : 500));
			const contract = `${symbol}_USDT`;
			const rawCandles = await sharedMarketDataCache.getCandles(contract, timeframe, limit);
			const candles = normalizeCandles(rawCandles).map((candle) => ({
				time: Math.floor(candle.timestamp / 1000),
				timestamp: candle.timestamp,
				open: candle.open,
				high: candle.high,
				low: candle.low,
				close: candle.close,
				volume: candle.volume,
			}));

			return c.json({
				success: true,
				symbol,
				contract,
				timeframe,
				limit,
				candles,
			});
		} catch (error: any) {
			logger.error("获取K线数据失败:", error);
			return c.json({ success: false, error: error.message }, 500);
		}
	});

	/**
	 * 获取单币种信息（价格、费率、合约属性）
	 */
	app.get("/api/symbol/info", async (c) => {
		try {
			const raw = (c.req.query("symbol") || "").trim().toUpperCase();
			const base = raw.replace(/[_-]?USDT$/i, "").replace(/[^A-Z0-9]/g, "");
			if (!base) return c.json({ success: false, message: "缺少symbol" }, 400);
			const client = createExchangeClient();
			const contract = `${base}_USDT`;
			const ticker = await client.getFuturesTicker(contract);
			const lastPrice = Number.parseFloat(ticker.last || "0");
			const markPrice = Number.parseFloat(ticker.markPrice || "0");
			let bestBid = 0,
				bestAsk = 0,
				spread = 0;
			try {
				const ob = await client.getOrderBook(contract, 1);
				bestBid = Number(ob?.bids?.[0]?.p || 0);
				bestAsk = Number(ob?.asks?.[0]?.p || 0);
				spread =
					bestBid > 0 && bestAsk > 0
						? Math.abs(bestAsk - bestBid) / ((bestAsk + bestBid) / 2)
						: 0;
			} catch {}
			let fundingRate = 0,
				fundingTime = 0;
			try {
				const fr = await client.getFundingRate(contract);
				fundingRate = Number.parseFloat(String(fr?.r || 0));
				fundingTime = Number(fr?.t || 0);
			} catch {}
			const info = await client.getContractInfo(contract);
			const quantoMultiplier = await getQuantoMultiplier(contract);
			const lotSize = Number.parseFloat(
				info.lotSize || info.order_size_round || "1",
			);
			const change24h = Number.parseFloat(
				ticker.changePercentage || ticker.change24h || "0",
			);
			return c.json({
				success: true,
				symbol: base,
				contract,
				now: getChinaTimeISO(),
				lastPrice,
				markPrice,
				change24h,
				spread,
				fundingRate,
				fundingTime,
				quantoMultiplier,
				lotSize,
				leverageMax: RISK_PARAMS.MAX_LEVERAGE,
			});
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	/**
	 * 手工下单前置校验（需要认证）
	 */
	app.post("/api/open-position/validate", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok) return c.json({ ok: false, message: auth.message }, 403);
			const body = await c.req.json();
			const { symbol, side, leverage, amountUsdt } = body || {};
			const { riskProfile, timeHorizon } = resolveManualOrderProfile(body);
			const res = await precheckOpenPosition({
				symbol,
				side,
				leverage,
				amountUsdt,
				riskProfile,
				timeHorizon,
			});
			return c.json(res);
		} catch (error: any) {
			return c.json(
				{
					ok: false,
					message: error.message,
					warnings: [],
					blockers: ["校验异常"],
				},
				500,
			);
		}
	});

	/**
	 * 手工开仓（支持用户确认强制提交，需要认证）
	 */
	app.post("/api/open-position", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);
			const body = await c.req.json();
			const { symbol, side, leverage, amountUsdt, force, stopLoss, takeProfit, pauseAutoManage } = body || {};
			const { riskProfile, timeHorizon } = resolveManualOrderProfile(body);
			const norm = String(symbol || "")
				.trim()
				.toUpperCase()
				.replace(/[_-]?USDT$/i, "")
				.replace(/[^A-Z0-9]/g, "");
			if (
				!norm ||
				!side ||
				!Number.isFinite(leverage) ||
				!Number.isFinite(amountUsdt)
			) {
				return c.json({ success: false, message: "参数不完整" }, 400);
			}
			const parsedSl = Number(stopLoss) > 0 && Number.isFinite(Number(stopLoss)) ? Number(stopLoss) : null;
			const parsedTp = Number(takeProfit) > 0 && Number.isFinite(Number(takeProfit)) ? Number(takeProfit) : null;
			if (parsedSl !== null || parsedTp !== null) {
				const client = createExchangeClient();
				const ticker = await client.getFuturesTicker(`${norm}_USDT`).catch(() => null);
				const markPx = Number.parseFloat(String(ticker?.markPrice || ticker?.last || "0")) || 0;
				if (markPx > 0) {
					if (parsedSl !== null && ((side === "long" && parsedSl >= markPx) || (side === "short" && parsedSl <= markPx))) {
						return c.json({ success: false, message: "止损价方向与开仓方向冲突，请重新调整" }, 400);
					}
					if (parsedTp !== null && ((side === "long" && parsedTp <= markPx) || (side === "short" && parsedTp >= markPx))) {
						return c.json({ success: false, message: "止盈价方向与开仓方向冲突，请重新调整" }, 400);
					}
				}
			}
			let result: any;
			const exec = openPositionTool?.execute;
			if (typeof exec !== "function") {
				return c.json({ success: false, message: "交易执行工具不可用" }, 500);
			}
			result = await exec({
				symbol: norm,
				side,
				leverage,
				amountUsdt,
				riskProfile,
				timeHorizon,
				intentNote: force ? "手工强制提交开仓" : "手工开仓",
				...(parsedSl !== null ? { manualStopLoss: parsedSl } : {}),
				manualTakeProfit: parsedTp,
				pauseAutoManage: pauseAutoManage === true,
			});
			if (!result?.success) {
				return c.json(
					{
						success: false, message: result?.message || "开仓失败",
						reasonCode: result?.reasonCode, action: result?.action,
						phase: result?.phase, candleBasis: result?.candleBasis,
						retryAfterMs: result?.retryAfterMs, eligibleAt: result?.eligibleAt,
					},
					400,
				);
			}
			// 若 openPositionTool 已一步到位写入并同步手动保护单则直接复用，不再重复撤挂；仅在未应用（如合并仓位回退）时兜底同步
			let protectionSync: any = result.manualProtectionApplied
				? {
						success: true,
						stopLoss: result.stopLoss ?? parsedSl,
						takeProfit: result.takeProfit ?? parsedTp,
						nativeTpOrderId: result.nativeTpOrderId ?? null,
						...(result.nativeWarning ? { nativeWarning: result.nativeWarning } : {}),
					}
				: null;
			if (!result.manualProtectionApplied && result.positionUid && (parsedSl !== null || parsedTp !== null || pauseAutoManage === true)) {
				try {
					protectionSync = await updateCryptoPositionProtection({
						positionUid: String(result.positionUid),
						stopLoss: parsedSl ?? undefined,
						takeProfit: parsedTp,
						pauseAutoManage: pauseAutoManage === true,
						confirmHighRisk: true,
					});
				} catch (protErr: any) {
					protectionSync = { success: false, nativeWarning: String(protErr?.message || protErr) };
				}
			}
			// 后台异步记录到 agent_decisions（不阻塞开仓 HTTP 响应）
			void (async () => {
				try {
					const client = createExchangeClient();
					const [account, positions] = await Promise.all([
						client.getFuturesAccount().catch(() => ({ total: "0" })),
						client.getPositions().catch(() => []),
					]);
					const totalBalance = Number.parseFloat(account.total || "0");
					const positionsCount = positions.filter(
						(p: any) => Math.abs(Number.parseFloat(p.size || "0")) !== 0,
					).length;
					const market_analysis = {
						trigger: "manual_open",
						symbol: norm,
						side,
						amountUsdt,
						leverage,
						riskProfile,
						timeHorizon,
						price: result.price,
						stopLoss: parsedSl,
						takeProfit: parsedTp,
						pauseAutoManage: pauseAutoManage === true,
						fundingRate: 0,
						forced: !!force,
					};
					const decisionText = `【手动开仓】${norm} ${side === "long" ? "做多" : "做空"}\n参数: 杠杆${leverage}x, 保证金${amountUsdt} USDT${parsedSl ? `, 止损$${parsedSl}` : ""}${parsedTp ? `, 止盈$${parsedTp}` : ""}\n成交价: ${Number(result.price || 0).toFixed(4)}\n托管: ${pauseAutoManage ? "仅人工管理" : "允许后台自动管理"}`;
					await dbClient.execute({
						sql: `INSERT INTO agent_decisions (timestamp, iteration, market_analysis, decision, actions_taken, account_value, positions_count)
                VALUES (?, ?, ?, ?, ?, ?, ?)`,
						args: [
							getChinaTimeISO(),
							0,
							JSON.stringify(market_analysis),
							decisionText,
							JSON.stringify([
								{
									action: "open_position",
									symbol: norm,
									side,
									amountUsdt,
									leverage,
									stopLoss: parsedSl,
									takeProfit: parsedTp,
									riskProfile,
									timeHorizon,
									forced: !!force,
								},
							]),
							totalBalance,
							positionsCount,
						],
					});
				} catch {}
			})();
			return c.json({
				success: true,
				message: protectionSync?.nativeWarning
					? `${result?.message || "已开仓"}（原生保护同步提示：${protectionSync.nativeWarning}）`
					: (result?.message || "已开仓并同步原生保护单"),
				data: result,
				protection: protectionSync,
			});
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	/**
	 * 加密手动限价开仓 (Post-Only GTX，复用统一限价挂单引擎与成交后原生止损保护)
	 */
	app.post("/api/open-position/limit", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
			const norm = String(body.symbol || "")
				.trim()
				.toUpperCase()
				.replace(/[_-]?USDT$/i, "")
				.replace(/[^A-Z0-9]/g, "");
			const side: "long" | "short" = String(body.side || "long").toLowerCase() === "short" ? "short" : "long";
			const leverage = Math.max(1, Math.floor(Number(body.leverage || 2)));
			const amountUsdt = Number(body.marginUsdt ?? body.amountUsdt ?? 0);
			const limitPrice = Number(body.limitPrice || 0);
			const stopLoss = Number(body.stopLoss || 0);
			const takeProfit = Number(body.takeProfit) > 0 ? Number(body.takeProfit) : undefined;
			const ttlMinutes = Math.max(10, Math.min(1440, Math.floor(Number(body.ttlMinutes || 240))));
			if (!norm || !(amountUsdt > 0) || !(limitPrice > 0) || !(stopLoss > 0)) {
				return c.json({ success: false, message: "标的、保证金、挂单价与止损价必须为正数" }, 400);
			}
			const result = await placeLlmRestingLimitOrder({
				symbol: norm,
				side,
				limitPrice,
				stopLoss,
				takeProfit,
				leverage,
				amountUsdt,
				riskProfile: "medium_term",
				timeHorizon: "medium_term",
				ttlMinutes,
				intentNote: body.pauseAutoManage === true
					? JSON.stringify({ note: "手动限价开仓 (GTX)", manualProtection: { pauseAutoManage: true } })
					: "手动限价开仓 (GTX)",
				bypassFeatureGate: true,
				maxTtlMinutesOverride: 1440,
				maxDistancePctOverride: 15,
			});
			openOrdersCache = null;
			return c.json(result, result.success ? 200 : 400);
		} catch (error: any) {
			return c.json({ success: false, message: String(error?.message || error) }, 500);
		}
	});

	/**
	 * 获取当前交易策略配置
	 */
	app.get("/api/strategy", async (c) => {
		try {
			const strategyDb = await getRuntimeString(
				"TRADING_STRATEGY",
				process.env.TRADING_STRATEGY || "balanced",
			);
			const strategy = (strategyDb || "balanced") as TradingStrategy;
			const params = getStrategyParams(strategy);
			const intervalStr = await getRuntimeString(
				"TRADING_INTERVAL_MINUTES",
				String(DEFAULT_TRADING_INTERVAL_MINUTES),
			);
			const intervalMinutes = Number.parseInt(String(intervalStr || DEFAULT_TRADING_INTERVAL_MINUTES));

			// 策略名称映射
			const strategyNames: Record<string, string> = {
				"ultra-short": "超短线",
				"swing-trend": "波段趋势",
				"medium-long": "中长线",
				conservative: "稳健",
				balanced: "平衡",
				aggressive: "激进",
				"aggressive-team": "激进团",
				"rebate-farming": "返佣套利",
				"ai-autonomous": "AI自主",
				"multi-agent-consensus": "陪审团策略",
				"scanner-driven": "市场扫描",
			};

			return c.json({
				strategy,
				strategyName: strategyNames[strategy] || strategy,
				intervalMinutes,
				maxLeverage: RISK_PARAMS.MAX_LEVERAGE,
				maxPositions: RISK_PARAMS.MAX_POSITIONS,
				leverageRange: `${params.leverageMin}-${params.leverageMax}x`,
				positionSizeRange: `${params.positionSizeMin}-${params.positionSizeMax}%`,
				enableCodeLevelProtection: params.enableCodeLevelProtection,
				allowAiOverrideProtection: params.allowAiOverrideProtection || false,
				description: params.description,
			});
		} catch (error: any) {
			return c.json({ error: error.message }, 500);
		}
	});

	app.post("/api/login", async (c) => {
		c.header("Cache-Control", "no-store");
		try {
			const body = await c.req.json();
			const { password } = body || {};
			const secret = process.env.CLOSE_POSITION_PASSWORD;
			const clientIp = getClientIp(c);
			// 中文注释：基于内存的IP登录失败计数器（进程存活期间有效）
			const failMap =
				(global as any).__ipFailCounters ||
				((global as any).__ipFailCounters = new Map<
					string,
					{ count: number; last: number }
				>());
			if (!secret) {
				return c.json({ success: false, message: "认证未启用" }, 403);
			}
			if (!password || password !== secret) {
				try {
					const rec = failMap.get(clientIp) || { count: 0, last: Date.now() };
					// 中文注释：连续失败计数，成功时清零；此处仅在失败路径递增
					const now = Date.now();
					// 中文注释：超过1小时则重置计数窗口，避免旧失败累积
					const withinWindow = now - rec.last <= 60 * 60 * 1000;
					const nextCount = withinWindow ? rec.count + 1 : 1;
					failMap.set(clientIp, { count: nextCount, last: now });
					if (nextCount >= 5) {
						const ok = addIpToBlacklist(clientIp);
						// 中文注释：加入黑名单后重置计数，防止重复写入
						failMap.delete(clientIp);
						if (ok) {
							return c.json(
								{ success: false, message: "登录失败超过5次，已加入IP黑名单" },
								403,
							);
						} else {
							return c.json(
								{
									success: false,
									message: "登录失败超过5次，但无法识别IP，未加入黑名单",
								},
								403,
							);
						}
					}
				} catch {}
				return c.json({ success: false, message: "密码错误" }, 403);
			}
			const session = await issueDashboardSession(c, secret, "password");
			// 中文注释：登录成功后清零该IP的失败计数
			try {
				(global as any).__ipFailCounters?.delete?.(clientIp);
			} catch {}
			return c.json({
				success: true,
				...session,
			});
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/logout", (c) => {
		c.header("Cache-Control", "no-store");
		setDashboardReadCookie(c, "", 0);
		return c.body(null, 204);
	});

	app.post("/api/session", async (c) => {
		c.header("Cache-Control", "no-store");
		const secret = process.env.CLOSE_POSITION_PASSWORD || "";
		const token = getBearerToken(c);
		const auth = verifyToken(token, secret);
		if (!token || !auth.ok || auth.expiresAt === undefined) {
			return c.json({ success: false, message: auth.message }, 403);
		}
		const wantRenew = c.req.query("renew") === "1" || c.req.header("X-Session-Renew") === "1";
		if (wantRenew && secret) {
			const ttlMs = getAuthTokenTtlMs(await getRuntimeString("AUTH_TOKEN_TTL_HOURS", process.env.AUTH_TOKEN_TTL_HOURS || "24"));
			const remainingMs = auth.expiresAt - Date.now();
			// 滑动续期：剩余不足 70% TTL（或新 TTL 明显更长）时自动续签，确保手机浏览器长期活跃不掉线
			if (remainingMs < ttlMs * 0.7) {
				const renewed = await issueDashboardSession(c, secret, auth.method || "password");
				return c.json({ success: true, refreshed: true, token: renewed.token, expiresAt: renewed.expiresAt });
			}
		}
		setDashboardReadCookie(c, token, Math.max(0, Math.floor((auth.expiresAt - Date.now()) / 1000)));
		return c.body(null, 204);
	});

	/**
	 * 一键初始化数据 - 需要登录令牌和确认短语。
	 * 该接口只执行建表/补齐初始账户记录，检测到本地仍有持仓时会拒绝执行。
	 */
	app.post("/api/database/initialize", async (c) => {
		try {
			const auth = requireDashboardAuth(c);
			if (!auth.ok) return auth.response;

			const body = await c.req.json();
			const confirmationPhrase = String(body?.confirmationPhrase || "").trim();
			if (confirmationPhrase !== "初始化数据") {
				return c.json(
					{ success: false, message: "确认短语不正确，请输入：初始化数据" },
					400,
				);
			}

			const stoppedServices: string[] = [];
			const tradingStatus = getTradingLoopRuntimeStatus();
			if (tradingStatus.decisionRunning || getTokenizedStockContractLoopStatus().running || getTokenizedStockContextSchedulerStatus().running) {
				return c.json(
					{
						success: false,
						message:
							"LLM 决策正在执行中，已拒绝初始化。请等待本轮决策结束后重试。",
						status: tradingStatus,
					},
					409,
				);
			}
			stoppedServices.push(...await stopAutomatedTradingLoops("初始化数据"));
			if (!(await waitForDecisionIdle(30_000))) {
				return c.json({ success: false, message: "决策或分析仍在运行，已停止调度但未修改数据", stoppedServices }, 409);
			}

			try {
				const activePositions = await dbClient.execute({
					sql: "SELECT symbol, side, quantity FROM positions WHERE ABS(CAST(quantity AS REAL)) > 0 LIMIT 20",
					args: [],
				});
				if (activePositions.rows.length > 0) {
					return c.json(
						{
							success: false,
							message:
								"检测到本地仍有持仓记录，已拒绝初始化。请先确认平仓并同步仓位。",
							positions: activePositions.rows,
						},
						409,
					);
				}
			} catch (error: any) {
				const msg = String(error?.message || error);
				if (!msg.toLowerCase().includes("no such table")) throw error;
			}

			await initDatabase({ exitOnError: false });

			const history = await dbClient.execute(
				"SELECT COUNT(*) as count FROM account_history",
			);
			const account = await dbClient.execute(
				"SELECT total_value, available_cash, timestamp FROM account_history ORDER BY id ASC LIMIT 1",
			);
			return c.json({
				success: true,
				message: "数据初始化完成",
				historyCount: Number((history.rows[0] as any)?.count || 0),
				initialAccount: account.rows[0] || null,
				stoppedServices,
			});
		} catch (error: any) {
			logger.error("一键初始化数据失败", error);
			return c.json(
				{ success: false, message: error?.message || "初始化失败" },
				500,
			);
		}
	});

	/**
	 * 清空并重置数据 - 危险操作，需要登录令牌和强确认短语。
	 */
	app.post("/api/database/reset", async (c) => {
		try {
			const auth = requireDashboardAuth(c);
			if (!auth.ok) return auth.response;

			const body = await c.req.json();
			const confirmationPhrase = String(body?.confirmationPhrase || "").trim();
			if (confirmationPhrase !== "清空并重置数据") {
				return c.json(
					{ success: false, message: "确认短语不正确，请输入：清空并重置数据" },
					400,
				);
			}

			const stoppedServices: string[] = [];
			const tradingStatus = getTradingLoopRuntimeStatus();
			if (tradingStatus.decisionRunning || getTokenizedStockContractLoopStatus().running || getTokenizedStockContextSchedulerStatus().running) {
				return c.json(
					{
						success: false,
						message:
							"LLM 决策正在执行中，已拒绝重置。请等待本轮决策结束后重试。",
						status: tradingStatus,
					},
					409,
				);
			}
			stoppedServices.push(...await stopAutomatedTradingLoops("清空业务数据"));
			if (!(await waitForDecisionIdle(30_000))) {
				return c.json({ success: false, message: "决策或分析仍在运行，已停止调度但未修改数据", stoppedServices }, 409);
			}

			try {
				const activePositions = await dbClient.execute({
					sql: "SELECT symbol, side, quantity FROM positions WHERE ABS(CAST(quantity AS REAL)) > 0 LIMIT 20",
					args: [],
				});
				if (activePositions.rows.length > 0) {
					return c.json(
						{
							success: false,
							message:
								"检测到本地仍有持仓记录，已拒绝重置。请先确认平仓并同步仓位。",
							positions: activePositions.rows,
						},
						409,
					);
				}
			} catch (error: any) {
				const msg = String(error?.message || error);
				if (!msg.toLowerCase().includes("no such table")) throw error;
			}

			const tablesToClear = [
				"trades",
				"trade_reconciliations",
				"positions",
				"account_history",
				"trading_signals",
				"agent_decisions",
				"regime_signals",
				"market_signals",
				"scanner_decisions",
				"scanner_executions",
				"scanner_forward_evaluations",
				"scanner_stats",
				"intelligent_backtest_runs",
				"position_breakout_records",
				"trade_logs",
			];
			const clearedTables: string[] = [];
			for (const table of tablesToClear) {
				try {
					await dbClient.execute(`DELETE FROM ${table}`);
					clearedTables.push(table);
				} catch (error: any) {
					const msg = String(error?.message || error);
					if (!msg.toLowerCase().includes("no such table")) throw error;
				}
			}
			for (const table of clearedTables) {
				try {
					await dbClient.execute({
						sql: "DELETE FROM sqlite_sequence WHERE name = ?",
						args: [table],
					});
				} catch {}
			}

			const runtimeStatePatterns = [
				"alert:%",
				"indicator_task:%",
				"pos_breakout:%",
				"pos_breakout_cooldown:%",
				"scanner_alert_limit:%",
				"circuit_breaker:%",
			];
			const runtimeStateExactKeys = ["startup_trade_state_check:last", "paper_trading:state"];
			const runtimeStateWhere = [
				...runtimeStatePatterns.map(() => "key LIKE ?"),
				...runtimeStateExactKeys.map(() => "key = ?"),
			].join(" OR ");
			let clearedRuntimeState = 0;
			if (runtimeStateWhere) {
				const stateRes = await dbClient.execute({
					sql: `DELETE FROM system_config WHERE ${runtimeStateWhere}`,
					args: [...runtimeStatePatterns, ...runtimeStateExactKeys],
				});
				clearedRuntimeState = Number(stateRes.rowsAffected || 0);
			}

			await initDatabase({ exitOnError: false });

			const account = await dbClient.execute(
				"SELECT total_value, available_cash, timestamp FROM account_history ORDER BY id ASC LIMIT 1",
			);
			return c.json({
				success: true,
				message: "数据已清空并重置完成",
				clearedTables,
				clearedRuntimeState,
				initialAccount: account.rows[0] || null,
				stoppedServices,
			});
		} catch (error: any) {
			logger.error("清空并重置数据失败", error);
			return c.json(
				{ success: false, message: error?.message || "重置失败" },
				500,
			);
		}
	});

	/**
	 * 中文注释：把完整配置快照写入 system_config，并尽量刷新运行时实例。
	 */
	async function applySystemConfigSnapshot(params: {
		runtimeConfig: Array<[string, string]>;
		accountConfig: Array<[string, string]>;
        startupConfig?: Array<[string, string]>;
	}, options: { restartRuntimeServices?: boolean } = {}) {
		const restartRuntimeServices = options.restartRuntimeServices ?? true;
		const nowIso = new Date().toISOString();
        const startup = new Map(params.runtimeConfig.filter(([key]) => startupDefinitions.has(key)));
        for (const [key, value] of params.startupConfig || []) startup.set(key, value);
        for (const [key, value] of startup) validateAdvancedValue(startupDefinitions.get(key)!, value);
        const staged = await readAdvancedSettings(dbClient);
        validateAdvancedRelations({ ...Object.fromEntries(staged.settings.map(s => [s.key, s.value])), ...Object.fromEntries(startup) });
        params.runtimeConfig = params.runtimeConfig.filter(([key]) => !startupDefinitions.has(key));
		const runtimeObject = Object.fromEntries(params.runtimeConfig);
		const accountObject = Object.fromEntries(params.accountConfig);
        const currentConfig = await readSystemConfigMap();
        for (const [envKey, dbKey] of CONFIG_BACKUP_ACCOUNT_KEYS) {
            if (accountObject[dbKey] === undefined) accountObject[dbKey] = pickAccountBackupValue(envKey, dbKey, currentConfig);
        }
        await dbClient.batch([
            ...params.runtimeConfig.map(([key, value]) => [`runtime:${key}`, value]),
            ...params.accountConfig,
            ...[...startup].map(([key, value]) => [`startup:${key}`, value]),
        ].map(([key, value]) => ({ sql: "INSERT OR REPLACE INTO system_config(key,value,updated_at) VALUES(?,?,?)", args: [key, value, nowIso] })), "write");
        applyExchangeRuntimeEnv(runtimeObject);
        for (const [key, value] of params.runtimeConfig) process.env[key] = value;

		invalidateRuntimeConfigCache(params.runtimeConfig.map(([key]) => `runtime:${key}`));
		setRuntimeConfigOverrides(runtimeObject);
		const intervalMinutes = Number.parseInt(
			String(runtimeObject.TRADING_INTERVAL_MINUTES || DEFAULT_TRADING_INTERVAL_MINUTES),
			10,
		);
		if (restartRuntimeServices && runtimeObject.TRADING_INTERVAL_MINUTES !== undefined && Number.isFinite(intervalMinutes) && intervalMinutes > 0)
			await updateTradingInterval(intervalMinutes);
		const accountStopLoss = Number.parseFloat(
			String(accountObject.account_stop_loss_usdt || "50"),
		);
		const accountTakeProfit = Number.parseFloat(
			String(accountObject.account_take_profit_usdt || "10000"),
		);
		const accountMaxLoss = Number.parseFloat(
			String(accountObject.account_max_loss_usdt || "0"),
		);
		if (
			params.accountConfig.length > 0 && Number.isFinite(accountStopLoss) &&
			Number.isFinite(accountTakeProfit) &&
			Number.isFinite(accountMaxLoss)
		)
			await updateAccountRiskThresholds(
				accountStopLoss,
				accountTakeProfit,
				accountMaxLoss,
			);
		const assignRiskNumber = (key: string, value: unknown) => {
			const parsed = Number.parseFloat(String(value ?? ""));
			if (Number.isFinite(parsed)) (RISK_PARAMS as any)[key] = parsed;
		};
		assignRiskNumber("MAX_POSITIONS", runtimeObject.MAX_POSITIONS);
		assignRiskNumber("MAX_LEVERAGE", runtimeObject.MAX_LEVERAGE);
		assignRiskNumber("MAX_HOLDING_HOURS", runtimeObject.MAX_HOLDING_HOURS);
		assignRiskNumber(
			"EXTREME_STOP_LOSS_PERCENT",
			runtimeObject.EXTREME_STOP_LOSS_PERCENT,
		);
		assignRiskNumber(
			"ACCOUNT_DRAWDOWN_WARNING_PERCENT",
			runtimeObject.ACCOUNT_DRAWDOWN_WARNING_PERCENT,
		);
		assignRiskNumber(
			"ACCOUNT_DRAWDOWN_NO_NEW_POSITION_PERCENT",
			runtimeObject.ACCOUNT_DRAWDOWN_NO_NEW_POSITION_PERCENT,
		);
		assignRiskNumber(
			"ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT",
			runtimeObject.ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT,
		);
		await bestEffortRefresh("刷新信号运行时配置", async () => {
			if (restartRuntimeServices) {
				applySignalRuntimeOverrides(runtimeObject);
				await refreshRuntimeSignalConfig(true);
			} else {
				await refreshRuntimeSignalConfig(false);
			}
		});
		await bestEffortRefresh("刷新入场门槛配置", () => refreshEntryGateConfigFromDB());
		await bestEffortRefresh("刷新币种过滤配置", () => refreshAllowedSymbols());
		invalidateMacroCalendarCache();
		if (restartRuntimeServices) {
			await bestEffortRefresh("重启新闻洞察调度", () => restartNewsInsightScheduler());
		}
		await bestEffortRefresh("刷新扫描器实例配置", async () => {
			const scanner = getMarketScanner();
			const cfgNow = await loadScannerConfig();
			applyScannerConfigToInstance(scanner, cfgNow);
		});
        stopTokenizedStockContractLoop();
        stopTokenizedStockContextScheduler();
        if (restartRuntimeServices && await isTradingLoopsEnabled()) {
            await startTokenizedStockContractLoop();
            await restartTokenizedStockContextScheduler();
        }
		return {
			runtimeObject,
			accountObject,
			updatedCount: params.runtimeConfig.length + params.accountConfig.length + startup.size,
            startupCount: startup.size,
            restartRequired: startup.size > 0,
		};
	}

	/**
	 * 恢复系统默认参数接口 - 需要登录令牌和确认短语
	 */
	app.post("/api/config/reset-defaults", async (c) => {
		try {
			const auth = requireDashboardAuth(c);
			if (!auth.ok) return auth.response;

			const body = await c.req.json();
			const confirmationPhrase = String(body?.confirmationPhrase || "").trim();
			if (confirmationPhrase !== "恢复默认参数") {
				return c.json(
					{ success: false, message: "确认短语不正确，请输入：恢复默认参数" },
					400,
				);
			}

            const stoppedServices = await stopAutomatedTradingLoops("恢复默认参数");
            if (!(await waitForDecisionIdle(30_000))) return c.json({success: false, message: "决策或分析仍在运行，已停止调度但未恢复默认参数", stoppedServices}, 409);
			const runtimeConfig = await preserveDefaultRuntimeValues(
				[...new Map([...SYSTEM_DEFAULT_RUNTIME_CONFIG, ...Object.entries(DASHBOARD_SETTINGS).map(([key, rule]) => [key, String(rule.default)] as [string,string])])],
			);
			const result = await applySystemConfigSnapshot({
				runtimeConfig,
				accountConfig: SYSTEM_DEFAULT_ACCOUNT_CONFIG,
                startupConfig: ADVANCED_SETTINGS.map(s => [s.key, s.defaultValue]),
            }, { restartRuntimeServices: false });

			return c.json({
				success: true,
				message: "默认参数已保存，自动交易调度保持停止；启动配置需重载或重启，交易数据及密钥未清理",
                restartRequired: result.restartRequired,
				updatedCount: result.updatedCount,
			});
		} catch (error: any) {
			logger.error("恢复系统默认参数失败", error);
			return c.json(
				{ success: false, message: error?.message || "恢复默认参数失败" },
				500,
			);
		}
	});

	/**
	 * 配置模板接口 - 用完整非密钥运行时快照覆盖当前配置
	 */
	app.get("/api/config/templates", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);
			return c.json({
				success: true,
				templates: SYSTEM_CONFIG_TEMPLATES.map((template) => {
					const runtimeConfig = Object.fromEntries(template.runtimeConfig);
					const newsFeedCount = String(runtimeConfig.NEWS_INSIGHT_FEED_URLS || "")
						.split(/\r?\n/)
						.map((feed) => feed.trim())
						.filter(Boolean).length;
					return {
						id: template.id,
						name: template.name,
						description: template.description,
						serviceMode: template.serviceMode,
						filterPreset: template.filterPreset,
						runtimeCount: template.runtimeConfig.length,
						accountCount: template.accountConfig.length,
						preview: {
							serviceMode: template.serviceMode,
							filterPreset: template.filterPreset,
							filterPresetName:
								SCANNER_FILTER_PRESETS[template.filterPreset]?.name ||
								template.filterPreset,
							tradingLoopsEnabled: runtimeConfig.TRADING_LOOPS_ENABLED === "true",
							tradingIntervalMinutes: runtimeConfig.TRADING_INTERVAL_MINUTES,
							maxPositions: runtimeConfig.MAX_POSITIONS,
							maxLeverage: runtimeConfig.MAX_LEVERAGE,
							directOpenEnabled:
								runtimeConfig.SCANNER_DIRECT_OPEN_ENABLED === "true",
							directOpenMaxLeverage:
								runtimeConfig.SCANNER_DIRECT_OPEN_MAX_LEVERAGE,
							directOpenMaxPositionPercent:
								runtimeConfig.SCANNER_DIRECT_OPEN_MAX_POSITION_PERCENT,
							shortCycleMode: runtimeConfig.SCANNER_SHORT_CYCLE_FREQUENCY_MODE,
							newsFeedCount,
						},
					};
				}),
			});
		} catch (error: any) {
			return c.json({ success: false, message: error?.message || "读取配置模板失败" }, 500);
		}
	});

	app.post("/api/config/templates/apply", async (c) => {
		try {
			const auth = requireDashboardAuth(c);
			if (!auth.ok) return auth.response;

			const body = await c.req.json();
			const templateId = String(body?.templateId || "").trim();
			const confirmationPhrase = String(body?.confirmationPhrase || "").trim();
			if (confirmationPhrase !== "应用配置模板") {
				return c.json(
					{ success: false, message: "确认短语不正确，请输入：应用配置模板" },
					400,
				);
			}
			const template = SYSTEM_CONFIG_TEMPLATE_MAP[templateId];
			if (!template) {
				return c.json({ success: false, message: "配置模板不存在" }, 404);
			}
			const stoppedServices = await stopAutomatedTradingLoops(
				`应用配置模板 ${template.name}`,
			);
			const decisionIdle = await waitForDecisionIdle(30_000);
			if (!decisionIdle) {
				return c.json(
					{
						success: false,
						message:
							"当前 AI 决策仍在运行，等待 30 秒后仍未结束，已停止可停止服务但未应用模板",
						stoppedServices,
					},
					409,
				);
			}

			const runtimeConfig = await preserveTemplateRuntimeValues(
				template.runtimeConfig,
			);
			const result = await applySystemConfigSnapshot({
				runtimeConfig,
				accountConfig: template.accountConfig,
			}, { restartRuntimeServices: false });
			const filterPresetResult = await applyTemplateScannerFilterPreset(
				template.filterPreset,
			);
			const serviceResult = await startTemplateServiceMode(template.serviceMode);
			return c.json({
				success: true,
				message: `配置模板已应用：${template.name}；涉及启动配置的项目仍需重载或重启`,
                restartRequired: result.restartRequired,
                startupCount: result.startupCount,
				template: {
					id: template.id,
					name: template.name,
					description: template.description,
					serviceMode: template.serviceMode,
					filterPreset: template.filterPreset,
				},
				updatedCount: result.updatedCount,
				serviceMode: template.serviceMode,
				filterPreset: filterPresetResult.preset,
				filterPresetName: filterPresetResult.presetName,
				filterPresetAppliedCount: filterPresetResult.appliedCount,
				filterPresetFailedFilters: filterPresetResult.failedFilters,
				stoppedServices,
				startedServices: serviceResult.startedServices,
				startingServices: serviceResult.startingServices || [],
				skippedReason: serviceResult.skippedReason,
			});
		} catch (error: any) {
			logger.error("应用配置模板失败", error);
			return c.json(
				{ success: false, message: error?.message || "应用配置模板失败" },
				500,
			);
		}
	});

	/**
	 * 中文注释：导出当前非密钥配置备份，供同环境恢复或迁移时使用。
	 */
	app.get("/api/config/backup/export", async (c) => {
		try {
			const auth = requireDashboardAuth(c);
			if (!auth.ok) return auth.response;
			const backup = buildConfigBackup(await readSystemConfigMap());
			c.header(
				"Content-Disposition",
				`attachment; filename="quant-config-backup-${normalizeBackupTimestampForFile(new Date())}.json"`,
			);
			c.header("Cache-Control", "no-store");
			return c.json({
				success: true,
				backup,
			});
		} catch (error: any) {
			logger.error("导出配置备份失败", error);
			return c.json(
				{ success: false, message: error?.message || "导出配置备份失败" },
				500,
			);
		}
	});

	/**
	 * 中文注释：导入配置备份前先停止自动循环，避免运行中切换交易参数。
	 */
	app.post("/api/config/backup/import", async (c) => {
		try {
			const auth = requireDashboardAuth(c);
			if (!auth.ok) return auth.response;
			const body = await c.req.json();
			const confirmationPhrase = String(body?.confirmationPhrase || "").trim();
			if (confirmationPhrase !== "导入配置备份") {
				return c.json(
					{ success: false, message: "确认短语不正确，请输入：导入配置备份" },
					400,
				);
			}

			const normalized = normalizeConfigBackupImport(body?.backup ?? body);
			if (!normalized.ok) {
				return c.json({ success: false, message: normalized.message }, 400);
			}
			const stoppedServices = await stopAutomatedTradingLoops("导入配置备份");
			const decisionIdle = await waitForDecisionIdle(30_000);
			if (!decisionIdle) {
				return c.json(
					{
						success: false,
						message:
							"当前 AI 决策仍在运行，等待 30 秒后仍未结束，已停止可停止服务但未导入配置备份",
						stoppedServices,
					},
					409,
				);
			}

			const result = await applySystemConfigSnapshot({
				runtimeConfig: normalized.runtimeConfig,
				accountConfig: normalized.accountConfig,
                startupConfig: normalized.startupConfig,
			}, { restartRuntimeServices: false });
			return c.json({
				success: true,
				message: "配置备份已导入，自动交易循环保持停止；启动配置需重载或重启",
                startupCount: result.startupCount,
                restartRequired: result.restartRequired,
				updatedCount: result.updatedCount,
				runtimeCount: normalized.runtimeConfig.length,
				accountCount: normalized.accountConfig.length,
				skippedKeys: normalized.skippedKeys,
				stoppedServices,
			});
		} catch (error: any) {
			logger.error("导入配置备份失败", error);
			return c.json(
				{ success: false, message: error?.message || "导入配置备份失败" },
				500,
			);
		}
	});

	/**
	 * 新闻洞察状态接口 - 配置页读取最近快照与调度状态
	 */
	app.get("/api/news-insight/latest", async (c) => {
		try {
			const auth = requireDashboardAuth(c);
			if (!auth.ok) return auth.response;
			const [status, calendar] = await Promise.all([
				getNewsInsightStatus(),
				getMacroCalendarStatus().catch(() => undefined),
			]);
			return c.json({
				success: true,
				...status,
				calendar,
				scheduler: getNewsInsightSchedulerStatus(),
			});
		} catch (error: any) {
			return c.json({ success: false, message: error?.message || "读取新闻洞察失败" }, 500);
		}
	});

	/**
	 * 新闻洞察手动刷新接口，使用独立功能开关和共享限频
	 */
	app.post("/api/news-insight/run", async (c) => {
		try {
			const auth = requireDashboardAuth(c);
			if (!auth.ok) return auth.response;
			const result = await runNewsInsightNow();
			const [status, calendar] = await Promise.all([
				getNewsInsightStatus(),
				getMacroCalendarStatus().catch(() => undefined),
			]);
			return c.json({
				success: result.status !== "failed",
				result,
				...status,
				calendar,
				scheduler: getNewsInsightSchedulerStatus(),
			});
		} catch (error: any) {
			return c.json({ success: false, message: error?.message || "刷新新闻洞察失败" }, 500);
		}
	});

	/**
	 * 宏观事件日历手动同步接口，保留失败源上次数据并遵守外部限流保护
	 */
	app.post("/api/news-insight/calendar/sync", async (c) => {
		try {
			const auth = requireDashboardAuth(c);
			if (!auth.ok) return auth.response;
			const result = await syncMacroCalendarNow();
			const calendar = await getMacroCalendarStatus();
			return c.json({
				success: result.ok,
				result,
				calendar,
				scheduler: getNewsInsightSchedulerStatus(),
			});
		} catch (error: any) {
			return c.json({ success: false, message: error?.message || "同步宏观事件日历失败" }, 500);
		}
	});

	/**
	 * 手动平仓接口 - 需要登录令牌
	 */
	app.post("/api/close-position", async (c) => {
		try {
			// 获取请求体
			const body = await c.req.json();
			if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({success:false,message:"平仓参数格式无效"},400);
			const symbol = body.symbol;
			const positionUid = body.positionUid || body.position_uid;

			// 验证必填参数
			if (!symbol && !positionUid) {
				return c.json({ success: false, message: "缺少必填参数: symbol 或 positionUid" }, 400);
			}

			const auth = requireDashboardAuth(c);
			if (!auth.ok) return auth.response;

			const normSymbol = symbol
				? String(symbol)
					.trim()
					.toUpperCase()
					.replace(/[_-]?USDT$/i, "")
					.replace(/[-_]?PERP$/i, "")
					.replace(/[^A-Z0-9]/g, "")
				: undefined;
			logger.info(`开始手动平仓: ${positionUid || normSymbol}`);

			let closePercentage: number;
			try { closePercentage = parseClosePercentage(body); }
			catch (error) { return c.json({success:false,message:String((error as Error).message)},400); }
			const side = body.side === undefined ? undefined : String(body.side).toLowerCase();
			if (side !== undefined && side !== "long" && side !== "short") return c.json({success:false,message:"持仓方向无效"},400);
			const result: any = await closePositionTool.execute!({
				symbol: normSymbol,
				positionUid,
				side,
				percentage: closePercentage,
				force: true,
			});
			const targetUid = result?.positionUid || positionUid;
			const local = await dbClient.execute({ sql: targetUid ? "SELECT * FROM positions WHERE position_uid=?" : "SELECT * FROM positions WHERE symbol=? AND ABS(CAST(quantity AS REAL))>0",
				args: [targetUid || normSymbol] });
			const matches = local.rows.filter(row => (!side || row.side === side) && (!normSymbol || row.symbol === normSymbol));
			const progress = matches.length === 1 ? (await positionExitProgress(dbClient, matches)).get(String(matches[0].position_uid)) :
        matches.length === 0 ? await pendingExitProgress(dbClient,result?.quantOrderIntentId,{positionUid:targetUid,symbol:normSymbol,side}) : undefined;
			const response = closeResponse(result, progress);
			if (!result?.success) return c.json(response.body, response.status);

			// 记录一次 Agent 决策（手动平仓）；交易记录、持仓同步和对账由统一平仓工具完成。
			try {
				const exchangeClient = createExchangeClient();
				const account = await exchangeClient.getFuturesAccount();
				const totalBalance = Number.parseFloat(account.total || "0");
				const positions = await exchangeClient.getPositions(2, { forceRefresh: true });
				const positionsCount = positions.filter(
					(p: any) => Math.abs(Number.parseFloat(p.size || "0")) !== 0,
				).length;
				const market_analysis = {
					trigger: "manual_close",
					symbol: result.symbol || normSymbol,
					positionUid: result.positionUid || positionUid,
					side: result.side,
					leverage: result.leverage,
					exitPrice: result.exitPrice,
					pnl: result.pnl,
					percentage: closePercentage,
				};
				const decisionText = `【手动平仓】${result.symbol || normSymbol} ${result.side === "long" ? "做多" : "做空"}\n价格: ${Number(result.exitPrice || 0).toFixed(2)}\n盈亏: ${Number(result.pnl || 0).toFixed(2)} USDT`;
				await dbClient.execute({
					sql: `INSERT INTO agent_decisions (timestamp, iteration, market_analysis, decision, actions_taken, account_value, positions_count)
                VALUES (?, ?, ?, ?, ?, ?, ?)`,
					args: [
						getChinaTimeISO(),
						0,
						JSON.stringify(market_analysis),
						decisionText,
						JSON.stringify([
							{
								action: "close_position",
								symbol: result.symbol || normSymbol,
								positionUid: result.positionUid || positionUid,
								side: result.side,
								exitPrice: result.exitPrice,
								pnl: result.pnl,
								percentage: closePercentage,
							},
						]),
						totalBalance,
						positionsCount,
					],
				});
			} catch (dbError: any) {
				logger.warn(`记录手动平仓到 agent_decisions 失败: ${dbError.message}`);
			}

			logger.info(`手动平仓 ${response.body.state} ${result.symbol || normSymbol}, 盈亏: ${Number(result.pnl || 0).toFixed(2)} USDT`);

			return c.json(response.body, response.status);
		} catch (error: any) {
			logger.error("手动平仓失败:", error);
			return c.json(
				{
					success: false,
					message: `平仓失败: ${error.message}`,
				},
				500,
			);
		}
	});

	/**
	 * 获取当前运行配置（登录后可读）
	 * 中文注释：优先读 system_config，缺失则回退 env，再回退默认
	 */
	// Staged settings: a successful save is explicitly NOT a hot apply.
    app.post("/api/config/advanced/reload", async c => {
        const auth = requireDashboardAuth(c);
        if (!auth.ok) return auth.response;
        try {
            const body = await c.req.json();
            const result = await reloadAdvancedSettings(dbClient, String(body.revision || ""), String(body.group || ""));
            return c.json({success: true, ...result});
        } catch (error) { return c.json({success: false, message: String(error)}, error instanceof AdvancedSettingsConflict ? 409 : 400); }
    });
	app.on(["GET", "POST"], "/api/config/advanced", async (c) => {
		const bearer = c.req.header("Authorization") || "";
		const auth = verifyToken(bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined, process.env.CLOSE_POSITION_PASSWORD || "");
		if (!auth.ok) return c.json({ success: false, message: auth.message }, 403);
		try {
			const result = c.req.method === "GET" ? await readAdvancedSettings(dbClient) : await saveAdvancedSettings(dbClient, await c.req.json());
			return c.json({ success: true, ...result, message: "已保存；请按各项标注线上重载或重启服务后生效" });
		} catch (error) {
			return c.json({ success: false, message: error instanceof Error ? error.message : "配置操作失败" }, error instanceof AdvancedSettingsConflict ? 409 : 400);
		}
	});

	app.get("/api/config/runtime", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			// 读取 DB 中的键
			const res = await dbClient.execute({
				sql: `SELECT key, value FROM system_config WHERE key LIKE 'runtime:%' OR key IN ('account_stop_loss_usdt','account_take_profit_usdt','account_max_loss_usdt')`,
				args: [],
			});
			const kv = new Map<string, string>();
			for (const row of res.rows) kv.set((row as any).key, (row as any).value);

			// Helper：取值（db→env→default）
			const pick = (dbKey: string, envKey: string, def: any) => {
				if (kv.has(dbKey)) return { value: kv.get(dbKey)!, source: "db" };
				const v = process.env[envKey];
				if (v !== undefined) return { value: v, source: "env" };
				return { value: String(def), source: "default" };
			};
			const secretPick = (key: string) => ({
				value: "",
				source: kv.has(`runtime:${key}`)
					? "db"
					: process.env[key]
						? "env"
						: "unset",
				configured: kv.has(`runtime:${key}`) || Boolean(process.env[key]),
				secret: true,
			});

			const notificationConfigured = Boolean(
				process.env.NOTIFICATION_WEBHOOK_URL ||
				process.env.NOTIFICATION_TELEGRAM_BOT_TOKEN ||
				process.env.NOTIFICATION_BARK_URL,
			);

			const cfg = {
				...Object.fromEntries(Object.entries(DASHBOARD_SETTINGS).map(([key, rule]) => [key, pick(`runtime:${key}`, key, rule.default)])),
				AUTO_RECOVER_RECONCILED_HALT: pick("runtime:AUTO_RECOVER_RECONCILED_HALT", "AUTO_RECOVER_RECONCILED_HALT", "true"),
				TRADING_LOOPS_ENABLED: pick(
					"runtime:TRADING_LOOPS_ENABLED",
					"TRADING_LOOPS_ENABLED",
					"false",
				),
				TRADING_INTERVAL_MINUTES: pick(
					"runtime:TRADING_INTERVAL_MINUTES",
					"TRADING_INTERVAL_MINUTES",
					DEFAULT_TRADING_INTERVAL_MINUTES,
				),
				TRADING_STRATEGY: pick(
					"runtime:TRADING_STRATEGY",
					"TRADING_STRATEGY",
					"balanced",
				),
				AI_MODEL_NAME: pick(
					"runtime:AI_MODEL_NAME",
					"AI_MODEL_NAME",
					process.env.AI_MODEL_NAME || "deepseek/deepseek-v3.2-exp",
				),
				OPENAI_BASE_URL: pick(
					"runtime:OPENAI_BASE_URL",
					"OPENAI_BASE_URL",
					process.env.OPENAI_BASE_URL || "https://openrouter.ai/api/v1",
				),
				OPENAI_API_KEY: {
					value: "",
					source: kv.has("runtime:OPENAI_API_KEY")
						? "db"
						: process.env.OPENAI_API_KEY
							? "env"
							: "unset",
					configured: kv.has("runtime:OPENAI_API_KEY") || Boolean(process.env.OPENAI_API_KEY),
					secret: true,
				},
				EXCHANGE: pick("runtime:EXCHANGE", "EXCHANGE", "gate"),
				GATE_USE_TESTNET: pick("runtime:GATE_USE_TESTNET", "GATE_USE_TESTNET", "false"),
				OKX_USE_TESTNET: pick("runtime:OKX_USE_TESTNET", "OKX_USE_TESTNET", "false"),
				BINANCE_USE_TESTNET: pick("runtime:BINANCE_USE_TESTNET", "BINANCE_USE_TESTNET", "false"),
				BINANCE_USE_WEBSOCKET: pick("runtime:BINANCE_USE_WEBSOCKET", "BINANCE_USE_WEBSOCKET", "true"),
				BINANCE_WS_URL: pick("runtime:BINANCE_WS_URL", "BINANCE_WS_URL", ""),
				OKX_WS_URL: pick("runtime:OKX_WS_URL", "OKX_WS_URL", ""),
				GATE_API_KEY: secretPick("GATE_API_KEY"),
				GATE_API_SECRET: secretPick("GATE_API_SECRET"),
				OKX_API_KEY: secretPick("OKX_API_KEY"),
				OKX_API_SECRET: secretPick("OKX_API_SECRET"),
				OKX_API_PASSPHRASE: secretPick("OKX_API_PASSPHRASE"),
				BINANCE_API_KEY: secretPick("BINANCE_API_KEY"),
				BINANCE_API_SECRET: secretPick("BINANCE_API_SECRET"),
				NOTIFICATION_ENABLED: pick(
					"runtime:NOTIFICATION_ENABLED",
					"NOTIFICATION_ENABLED",
					String(notificationConfigured),
				),
				NOTIFICATION_MIN_LEVEL: pick(
					"runtime:NOTIFICATION_MIN_LEVEL",
					"NOTIFICATION_MIN_LEVEL",
					"info",
				),
				NOTIFICATION_WEBHOOK_URL: {
					value: "",
					source: kv.has("runtime:NOTIFICATION_WEBHOOK_URL") ? "db" : process.env.NOTIFICATION_WEBHOOK_URL ? "env" : "unset",
					configured: kv.has("runtime:NOTIFICATION_WEBHOOK_URL") || Boolean(process.env.NOTIFICATION_WEBHOOK_URL),
					secret: true,
				},
				NOTIFICATION_WEBHOOK_SECRET: {
					value: "",
					source: kv.has("runtime:NOTIFICATION_WEBHOOK_SECRET") ? "db" : process.env.NOTIFICATION_WEBHOOK_SECRET ? "env" : "unset",
					configured: kv.has("runtime:NOTIFICATION_WEBHOOK_SECRET") || Boolean(process.env.NOTIFICATION_WEBHOOK_SECRET),
					secret: true,
				},
				NOTIFICATION_TELEGRAM_BOT_TOKEN: {
					value: "",
					source: kv.has("runtime:NOTIFICATION_TELEGRAM_BOT_TOKEN") ? "db" : process.env.NOTIFICATION_TELEGRAM_BOT_TOKEN ? "env" : "unset",
					configured: kv.has("runtime:NOTIFICATION_TELEGRAM_BOT_TOKEN") || Boolean(process.env.NOTIFICATION_TELEGRAM_BOT_TOKEN),
					secret: true,
				},
				NOTIFICATION_TELEGRAM_CHAT_ID: pick(
					"runtime:NOTIFICATION_TELEGRAM_CHAT_ID",
					"NOTIFICATION_TELEGRAM_CHAT_ID",
					"",
				),
				TELEGRAM_COMMANDS_ENABLED: pick(
					"runtime:TELEGRAM_COMMANDS_ENABLED",
					"TELEGRAM_COMMANDS_ENABLED",
					"true",
				),
				TELEGRAM_COMMANDS_POLL_INTERVAL_MS: pick(
					"runtime:TELEGRAM_COMMANDS_POLL_INTERVAL_MS",
					"TELEGRAM_COMMANDS_POLL_INTERVAL_MS",
					3000,
				),
				NOTIFICATION_BARK_URL: {
					value: "",
					source: kv.has("runtime:NOTIFICATION_BARK_URL") ? "db" : process.env.NOTIFICATION_BARK_URL ? "env" : "unset",
					configured: kv.has("runtime:NOTIFICATION_BARK_URL") || Boolean(process.env.NOTIFICATION_BARK_URL),
					secret: true,
				},
				TRADING_SYMBOLS: pick(
					"runtime:TRADING_SYMBOLS",
					"TRADING_SYMBOLS",
					"BTC,ETH,SOL,XRP,DOGE,BCH",
				),
				ACCOUNT_STOP_LOSS_USDT: pick(
					"account_stop_loss_usdt",
					"ACCOUNT_STOP_LOSS_USDT",
					50,
				),
				ACCOUNT_TAKE_PROFIT_USDT: pick(
					"account_take_profit_usdt",
					"ACCOUNT_TAKE_PROFIT_USDT",
					10000,
				),
				ACCOUNT_MAX_LOSS_USDT: pick(
					"account_max_loss_usdt",
					"ACCOUNT_MAX_LOSS_USDT",
					0,
				),
				ACCOUNT_DRAWDOWN_WARNING_PERCENT: pick(
					"runtime:ACCOUNT_DRAWDOWN_WARNING_PERCENT",
					"ACCOUNT_DRAWDOWN_WARNING_PERCENT",
					10,
				),
				ACCOUNT_DRAWDOWN_NO_NEW_POSITION_PERCENT: pick(
					"runtime:ACCOUNT_DRAWDOWN_NO_NEW_POSITION_PERCENT",
					"ACCOUNT_DRAWDOWN_NO_NEW_POSITION_PERCENT",
					15,
				),
				ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT: pick(
					"runtime:ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT",
					"ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT",
					20,
				),
				MAX_POSITIONS: pick("runtime:MAX_POSITIONS", "MAX_POSITIONS", 5),
				MAX_LEVERAGE: pick("runtime:MAX_LEVERAGE", "MAX_LEVERAGE", 15),
				MAX_HOLDING_HOURS: pick(
					"runtime:MAX_HOLDING_HOURS",
					"MAX_HOLDING_HOURS",
					36,
				),
				EXTREME_STOP_LOSS_PERCENT: pick(
					"runtime:EXTREME_STOP_LOSS_PERCENT",
					"EXTREME_STOP_LOSS_PERCENT",
					-30,
				),
				RECENT_CLOSE_COOLDOWN_MINUTES: pick(
					"runtime:RECENT_CLOSE_COOLDOWN_MINUTES",
					"RECENT_CLOSE_COOLDOWN_MINUTES",
					Math.max(
						0,
						Number.parseFloat(process.env.TRADING_INTERVAL_MINUTES || "5") / 2,
					),
				),
				POSITION_CYCLE_SAME_SIDE_MARGIN_CAP_PERCENT: pick(
					"runtime:POSITION_CYCLE_SAME_SIDE_MARGIN_CAP_PERCENT",
					"POSITION_CYCLE_SAME_SIDE_MARGIN_CAP_PERCENT",
					45,
				),
				POSITION_CYCLE_HEDGE_MARGIN_CAP_PERCENT: pick(
					"runtime:POSITION_CYCLE_HEDGE_MARGIN_CAP_PERCENT",
					"POSITION_CYCLE_HEDGE_MARGIN_CAP_PERCENT",
					12,
				),
				POSITION_CYCLE_SHORT_AGAINST_LONG_HEDGE_MARGIN_CAP_PERCENT: pick(
					"runtime:POSITION_CYCLE_SHORT_AGAINST_LONG_HEDGE_MARGIN_CAP_PERCENT",
					"POSITION_CYCLE_SHORT_AGAINST_LONG_HEDGE_MARGIN_CAP_PERCENT",
					6,
				),
				POSITION_CYCLE_MIN_MARGIN_USDT: pick(
					"runtime:POSITION_CYCLE_MIN_MARGIN_USDT",
					"POSITION_CYCLE_MIN_MARGIN_USDT",
					10,
				),
				POSITION_CYCLE_REQUIRE_HEDGE_INTENT: pick(
					"runtime:POSITION_CYCLE_REQUIRE_HEDGE_INTENT",
					"POSITION_CYCLE_REQUIRE_HEDGE_INTENT",
					"true",
				),
				POSITION_CYCLE_TRANSITION_SOURCE_REDUCE_PERCENT: pick(
					"runtime:POSITION_CYCLE_TRANSITION_SOURCE_REDUCE_PERCENT",
					"POSITION_CYCLE_TRANSITION_SOURCE_REDUCE_PERCENT",
					50,
				),
				POSITION_EXIT_LLM_REVIEW_ENABLED: pick(
					"runtime:POSITION_EXIT_LLM_REVIEW_ENABLED",
					"POSITION_EXIT_LLM_REVIEW_ENABLED",
					"true",
				),
				POSITION_EXIT_LLM_REVIEW_PROFILES: pick(
					"runtime:POSITION_EXIT_LLM_REVIEW_PROFILES",
					"POSITION_EXIT_LLM_REVIEW_PROFILES",
					"medium_term,long_term",
				),
				POSITION_EXIT_LLM_REVIEW_SOURCES: pick(
					"runtime:POSITION_EXIT_LLM_REVIEW_SOURCES",
					"POSITION_EXIT_LLM_REVIEW_SOURCES",
					"low_efficiency_exit,dynamic_reduce,loss_reduce_recovery_exit,partial_profit",
				),
				POSITION_EXIT_LLM_REVIEW_TIMEOUT_MS: pick(
					"runtime:POSITION_EXIT_LLM_REVIEW_TIMEOUT_MS",
					"POSITION_EXIT_LLM_REVIEW_TIMEOUT_MS",
					20_000,
				),
				POSITION_EXIT_LLM_REVIEW_COOLDOWN_MINUTES: pick(
					"runtime:POSITION_EXIT_LLM_REVIEW_COOLDOWN_MINUTES",
					"POSITION_EXIT_LLM_REVIEW_COOLDOWN_MINUTES",
					30,
				),
				LOW_EFFICIENCY_EXIT_MEDIUM_MIN_MINUTES: pick(
					"runtime:LOW_EFFICIENCY_EXIT_MEDIUM_MIN_MINUTES",
					"LOW_EFFICIENCY_EXIT_MEDIUM_MIN_MINUTES",
					360,
				),
				LOW_EFFICIENCY_EXIT_LONG_MIN_MINUTES: pick(
					"runtime:LOW_EFFICIENCY_EXIT_LONG_MIN_MINUTES",
					"LOW_EFFICIENCY_EXIT_LONG_MIN_MINUTES",
					720,
				),
				AI_MAX_OUTPUT_TOKENS: pick(
					"runtime:AI_MAX_OUTPUT_TOKENS",
					"AI_MAX_OUTPUT_TOKENS",
					8192,
				),
				AI_MAX_STEPS: pick("runtime:AI_MAX_STEPS", "AI_MAX_STEPS", 20),
				AI_TEMPERATURE: pick(
					"runtime:AI_TEMPERATURE",
					"AI_TEMPERATURE",
					0.4,
				),
				AI_TOOL_AUDIT_MAX_CHARS: pick(
					"runtime:AI_TOOL_AUDIT_MAX_CHARS",
					"AI_TOOL_AUDIT_MAX_CHARS",
					1000,
				),
				AI_DECISION_TIMEOUT_SECONDS: pick(
					"runtime:AI_DECISION_TIMEOUT_SECONDS",
					"AI_DECISION_TIMEOUT_SECONDS",
					300,
				),
				LLM_HISTORY_DECISIONS_LIMIT: pick(
					"runtime:LLM_HISTORY_DECISIONS_LIMIT",
					"LLM_HISTORY_DECISIONS_LIMIT",
					5,
				),
				LLM_HISTORY_DECISION_MAX_CHARS: pick(
					"runtime:LLM_HISTORY_DECISION_MAX_CHARS",
					"LLM_HISTORY_DECISION_MAX_CHARS",
					600,
				),
				LLM_HISTORY_INCLUDE_TOOL_SUMMARY: pick(
					"runtime:LLM_HISTORY_INCLUDE_TOOL_SUMMARY",
					"LLM_HISTORY_INCLUDE_TOOL_SUMMARY",
					"true",
				),
				LLM_SUB_AGENT_CONTEXT_MODE: pick(
					"runtime:LLM_SUB_AGENT_CONTEXT_MODE",
					"LLM_SUB_AGENT_CONTEXT_MODE",
					"compact",
				),
				LLM_SUB_AGENT_CONTEXT_MAX_CHARS: pick(
					"runtime:LLM_SUB_AGENT_CONTEXT_MAX_CHARS",
					"LLM_SUB_AGENT_CONTEXT_MAX_CHARS",
					5000,
				),
				ENABLE_SIGNAL_TRIGGER: pick(
					"runtime:ENABLE_SIGNAL_TRIGGER",
					"ENABLE_SIGNAL_TRIGGER",
					"true",
				),
				SIGNAL_CHECK_INTERVAL_SECONDS: pick(
					"runtime:SIGNAL_CHECK_INTERVAL_SECONDS",
					"SIGNAL_CHECK_INTERVAL_SECONDS",
					10,
				),
				SIGNAL_COOLDOWN_SECONDS: pick(
					"runtime:SIGNAL_COOLDOWN_SECONDS",
					"SIGNAL_COOLDOWN_SECONDS",
					60,
				),
				SIGNAL_MIN_CYCLES_COOLDOWN: pick(
					"runtime:SIGNAL_MIN_CYCLES_COOLDOWN",
					"SIGNAL_MIN_CYCLES_COOLDOWN",
					1,
				),
				PRICE_SPIKE_PERCENT: pick(
					"runtime:PRICE_SPIKE_PERCENT",
					"PRICE_SPIKE_PERCENT",
					1,
				),
				VOLUME_SPIKE_MULTIPLIER: pick(
					"runtime:VOLUME_SPIKE_MULTIPLIER",
					"VOLUME_SPIKE_MULTIPLIER",
					2,
				),
				MACD_CROSS_ENABLED: pick(
					"runtime:MACD_CROSS_ENABLED",
					"MACD_CROSS_ENABLED",
					"true",
				),
				MACD_MIN_ABS: pick("runtime:MACD_MIN_ABS", "MACD_MIN_ABS", 0.3),
				ENABLE_DATA_SIGNAL_RULES: pick(
					"runtime:ENABLE_DATA_SIGNAL_RULES",
					"ENABLE_DATA_SIGNAL_RULES",
					"true",
				),
				ENABLE_PRICE_SPIKE_RULE: pick(
					"runtime:ENABLE_PRICE_SPIKE_RULE",
					"ENABLE_PRICE_SPIKE_RULE",
					"true",
				),
				ENABLE_VOLUME_SPIKE_RULE: pick(
					"runtime:ENABLE_VOLUME_SPIKE_RULE",
					"ENABLE_VOLUME_SPIKE_RULE",
					"true",
				),
				SIGNAL_PRICE_VOLUME_TIMEFRAME: pick(
					"runtime:SIGNAL_PRICE_VOLUME_TIMEFRAME",
					"SIGNAL_PRICE_VOLUME_TIMEFRAME",
					"1m",
				),
				SIGNAL_MACD_TIMEFRAME: pick(
					"runtime:SIGNAL_MACD_TIMEFRAME",
					"SIGNAL_MACD_TIMEFRAME",
					"3m",
				),
				ANTI_CHASE_MODE: pick(
					"runtime:ANTI_CHASE_MODE",
					"ANTI_CHASE_MODE",
					"degrade",
				),
				ANTI_CHASE_EMA_DEVIATION_PCT: pick(
					"runtime:ANTI_CHASE_EMA_DEVIATION_PCT",
					"ANTI_CHASE_EMA_DEVIATION_PCT",
					2,
				),
				ANTI_CHASE_CONSECUTIVE_MOVE_PCT: pick(
					"runtime:ANTI_CHASE_CONSECUTIVE_MOVE_PCT",
					"ANTI_CHASE_CONSECUTIVE_MOVE_PCT",
					3,
				),
				ALLOW_TEXT_ALERT_FALLBACK: pick(
					"runtime:ALLOW_TEXT_ALERT_FALLBACK",
					"ALLOW_TEXT_ALERT_FALLBACK",
					"false",
				),
				ENABLE_AUTO_ALERT_FALLBACK: pick(
					"runtime:ENABLE_AUTO_ALERT_FALLBACK",
					"ENABLE_AUTO_ALERT_FALLBACK",
					"false",
				),
				DECISION_MIN_INTERVAL_SECONDS: pick(
					"runtime:DECISION_MIN_INTERVAL_SECONDS",
					"DECISION_MIN_INTERVAL_SECONDS",
					60,
				),
				ALERT_REWRITE_COOLDOWN_MINUTES: pick(
					"runtime:ALERT_REWRITE_COOLDOWN_MINUTES",
					"ALERT_REWRITE_COOLDOWN_MINUTES",
					10,
				),
				ALERT_REWRITE_DELTA_RATIO: pick(
					"runtime:ALERT_REWRITE_DELTA_RATIO",
					"ALERT_REWRITE_DELTA_RATIO",
					0.002,
				),
				SCANNER_ALERT_LIMIT_ENABLED: pick(
					"runtime:SCANNER_ALERT_LIMIT_ENABLED",
					"SCANNER_ALERT_LIMIT_ENABLED",
					"true",
				),
				SCANNER_ALERT_LIMIT_SCOPE: pick(
					"runtime:SCANNER_ALERT_LIMIT_SCOPE",
					"SCANNER_ALERT_LIMIT_SCOPE",
					"type_direction",
				),
				SCANNER_ALERT_MAX_PER_SCOPE: pick(
					"runtime:SCANNER_ALERT_MAX_PER_SCOPE",
					"SCANNER_ALERT_MAX_PER_SCOPE",
					2,
				),
				SCANNER_ALERT_BATCH_TTL_MINUTES: pick(
					"runtime:SCANNER_ALERT_BATCH_TTL_MINUTES",
					"SCANNER_ALERT_BATCH_TTL_MINUTES",
					120,
				),
				CLEAR_ALL_ALERTS_ON_START: pick(
					"runtime:CLEAR_ALL_ALERTS_ON_START",
					"CLEAR_ALL_ALERTS_ON_START",
					"false",
				),
				CLEAR_EXPIRED_ALERTS_ON_START: pick(
					"runtime:CLEAR_EXPIRED_ALERTS_ON_START",
					"CLEAR_EXPIRED_ALERTS_ON_START",
					"true",
				),
				ALERT_CLEAR_SIBLINGS_ON_TRIGGER: pick(
					"runtime:ALERT_CLEAR_SIBLINGS_ON_TRIGGER",
					"ALERT_CLEAR_SIBLINGS_ON_TRIGGER",
					"true",
				),
				ALERT_CLEAR_CROSS_TYPES_ON_TRIGGER: pick(
					"runtime:ALERT_CLEAR_CROSS_TYPES_ON_TRIGGER",
					"ALERT_CLEAR_CROSS_TYPES_ON_TRIGGER",
					"true",
				),
				POS_BREAKOUT_REWRITE_COOLDOWN_SECONDS: pick(
					"runtime:POS_BREAKOUT_REWRITE_COOLDOWN_SECONDS",
					"POS_BREAKOUT_REWRITE_COOLDOWN_SECONDS",
					600,
				),
				NEWS_INSIGHT_ENABLED: pick(
					"runtime:NEWS_INSIGHT_ENABLED",
					"NEWS_INSIGHT_ENABLED",
					"true",
				),
				NEWS_INSIGHT_FEED_URLS: pick(
					"runtime:NEWS_INSIGHT_FEED_URLS",
					"NEWS_INSIGHT_FEED_URLS",
					"",
				),
				NEWS_INSIGHT_INTERVAL_MINUTES: pick(
					"runtime:NEWS_INSIGHT_INTERVAL_MINUTES",
					"NEWS_INSIGHT_INTERVAL_MINUTES",
					360,
				),
				NEWS_INSIGHT_LOOKBACK_HOURS: pick(
					"runtime:NEWS_INSIGHT_LOOKBACK_HOURS",
					"NEWS_INSIGHT_LOOKBACK_HOURS",
					24,
				),
				NEWS_INSIGHT_MAX_ITEMS: pick(
					"runtime:NEWS_INSIGHT_MAX_ITEMS",
					"NEWS_INSIGHT_MAX_ITEMS",
					30,
				),
				NEWS_INSIGHT_PROMPT_MAX_CHARS: pick(
					"runtime:NEWS_INSIGHT_PROMPT_MAX_CHARS",
					"NEWS_INSIGHT_PROMPT_MAX_CHARS",
					1800,
				),
				NEWS_INSIGHT_MODEL_NAME: pick(
					"runtime:NEWS_INSIGHT_MODEL_NAME",
					"NEWS_INSIGHT_MODEL_NAME",
					"",
				),
				NEWS_INSIGHT_TIMEOUT_SECONDS: pick(
					"runtime:NEWS_INSIGHT_TIMEOUT_SECONDS",
					"NEWS_INSIGHT_TIMEOUT_SECONDS",
					120,
				),
				NEWS_INSIGHT_RETENTION_DAYS: pick(
					"runtime:NEWS_INSIGHT_RETENTION_DAYS",
					"NEWS_INSIGHT_RETENTION_DAYS",
					14,
				),
				...Object.fromEntries(NEWS_CALENDAR_SETTING_KEYS.map((key) => [
					key,
					pick(`runtime:${key}`, key, NEWS_CALENDAR_DEFAULTS[key]),
				])),
				FRED_API_KEY: secretPick(FRED_API_KEY_SETTING),
				// 入场硬门槛（Regime/Microstructure/试错/滑点）
				ENABLE_REGIME_GATE: pick(
					"runtime:ENABLE_REGIME_GATE",
					"ENABLE_REGIME_GATE",
					"true",
				),
				REGIME_SCORE_THRESHOLD: pick(
					"runtime:REGIME_SCORE_THRESHOLD",
					"REGIME_SCORE_THRESHOLD",
					35,
				),
				OPEN_MAX_SPREAD: pick("runtime:OPEN_MAX_SPREAD", "OPEN_MAX_SPREAD", 3),
				EXECUTION_MARKET_GATE_ENABLED: pick(
					"runtime:EXECUTION_MARKET_GATE_ENABLED",
					"EXECUTION_MARKET_GATE_ENABLED",
					"true",
				),
				EXECUTION_CHOP_ADX_BLOCK_BELOW: pick(
					"runtime:EXECUTION_CHOP_ADX_BLOCK_BELOW",
					"EXECUTION_CHOP_ADX_BLOCK_BELOW",
					15,
				),
				EXECUTION_BREAKOUT_MIN_REALTIME_VOLUME_RATIO: pick(
					"runtime:EXECUTION_BREAKOUT_MIN_REALTIME_VOLUME_RATIO",
					"EXECUTION_BREAKOUT_MIN_REALTIME_VOLUME_RATIO",
					1,
				),
				EXECUTION_SHORT_RSI7_FLOOR: pick(
					"runtime:EXECUTION_SHORT_RSI7_FLOOR",
					"EXECUTION_SHORT_RSI7_FLOOR",
					35,
				),
				EXECUTION_LONG_RSI7_CEILING: pick(
					"runtime:EXECUTION_LONG_RSI7_CEILING",
					"EXECUTION_LONG_RSI7_CEILING",
					65,
				),
				EXECUTION_MARKET_GATE_RETRY_MINUTES: pick(
					"runtime:EXECUTION_MARKET_GATE_RETRY_MINUTES",
					"EXECUTION_MARKET_GATE_RETRY_MINUTES",
					30,
				),
				OPEN_LIQUIDITY_DEPTH_MULTIPLIER: pick(
					"runtime:OPEN_LIQUIDITY_DEPTH_MULTIPLIER",
					"OPEN_LIQUIDITY_DEPTH_MULTIPLIER",
					5,
				),
				SCANNER_DIRECT_OPEN_DEPTH_MULTIPLIER: pick(
					"runtime:SCANNER_DIRECT_OPEN_DEPTH_MULTIPLIER",
					"SCANNER_DIRECT_OPEN_DEPTH_MULTIPLIER",
					2,
				),
				SCANNER_DIRECT_OPEN_ENABLED: pick(
					"runtime:SCANNER_DIRECT_OPEN_ENABLED",
					"SCANNER_DIRECT_OPEN_ENABLED",
					"false",
				),
				SCANNER_DIRECT_OPEN_MIN_GRADE: pick(
					"runtime:SCANNER_DIRECT_OPEN_MIN_GRADE",
					"SCANNER_DIRECT_OPEN_MIN_GRADE",
					"S",
				),
				SCANNER_DIRECT_OPEN_REQUIRE_DIRECTION: pick(
					"runtime:SCANNER_DIRECT_OPEN_REQUIRE_DIRECTION",
					"SCANNER_DIRECT_OPEN_REQUIRE_DIRECTION",
					"true",
				),
				SCANNER_DIRECT_OPEN_USE_ENTRY_WINDOW: pick(
					"runtime:SCANNER_DIRECT_OPEN_USE_ENTRY_WINDOW",
					"SCANNER_DIRECT_OPEN_USE_ENTRY_WINDOW",
					"true",
				),
				SCANNER_DIRECT_OPEN_MAX_LEVERAGE: pick(
					"runtime:SCANNER_DIRECT_OPEN_MAX_LEVERAGE",
					"SCANNER_DIRECT_OPEN_MAX_LEVERAGE",
					10,
				),
				SCANNER_DIRECT_OPEN_MAX_POSITION_PERCENT: pick(
					"runtime:SCANNER_DIRECT_OPEN_MAX_POSITION_PERCENT",
					"SCANNER_DIRECT_OPEN_MAX_POSITION_PERCENT",
					0.18,
				),
				SCANNER_DIRECT_OPEN_COOLDOWN_MS: pick(
					"runtime:SCANNER_DIRECT_OPEN_COOLDOWN_MS",
					"SCANNER_DIRECT_OPEN_COOLDOWN_MS",
					600000,
				),
				SCANNER_DIRECT_OPEN_RATE_LIMIT_PER_MINUTE: pick(
					"runtime:SCANNER_DIRECT_OPEN_RATE_LIMIT_PER_MINUTE",
					"SCANNER_DIRECT_OPEN_RATE_LIMIT_PER_MINUTE",
					6,
				),
				SCANNER_DIRECT_OPEN_RANKING_ENABLED: pick(
					"runtime:SCANNER_DIRECT_OPEN_RANKING_ENABLED",
					"SCANNER_DIRECT_OPEN_RANKING_ENABLED",
					"true",
				),
				SCANNER_DIRECT_OPEN_RANKING_WINDOW_MS: pick(
					"runtime:SCANNER_DIRECT_OPEN_RANKING_WINDOW_MS",
					"SCANNER_DIRECT_OPEN_RANKING_WINDOW_MS",
					15000,
				),
				SCANNER_DIRECT_OPEN_TOP_N: pick(
					"runtime:SCANNER_DIRECT_OPEN_TOP_N",
					"SCANNER_DIRECT_OPEN_TOP_N",
					2,
				),
				SCANNER_DIRECT_OPEN_MAX_PER_DIRECTION: pick(
					"runtime:SCANNER_DIRECT_OPEN_MAX_PER_DIRECTION",
					"SCANNER_DIRECT_OPEN_MAX_PER_DIRECTION",
					1,
				),
				SCANNER_DIRECT_OPEN_MAX_PER_CLUSTER: pick(
					"runtime:SCANNER_DIRECT_OPEN_MAX_PER_CLUSTER",
					"SCANNER_DIRECT_OPEN_MAX_PER_CLUSTER",
					1,
				),
				SCANNER_DIRECT_OPEN_S_POSITION_PERCENT: pick(
					"runtime:SCANNER_DIRECT_OPEN_S_POSITION_PERCENT",
					"SCANNER_DIRECT_OPEN_S_POSITION_PERCENT",
					0.08,
				),
				SCANNER_DIRECT_OPEN_A_POSITION_PERCENT: pick(
					"runtime:SCANNER_DIRECT_OPEN_A_POSITION_PERCENT",
					"SCANNER_DIRECT_OPEN_A_POSITION_PERCENT",
					0.05,
				),
				SCANNER_DIRECT_OPEN_WAIT_POSITION_PERCENT: pick(
					"runtime:SCANNER_DIRECT_OPEN_WAIT_POSITION_PERCENT",
					"SCANNER_DIRECT_OPEN_WAIT_POSITION_PERCENT",
					0.04,
				),
				SCANNER_SHORT_CYCLE_FREQUENCY_ENABLED: pick(
					"runtime:SCANNER_SHORT_CYCLE_FREQUENCY_ENABLED",
					"SCANNER_SHORT_CYCLE_FREQUENCY_ENABLED",
					"true",
				),
				SCANNER_SHORT_CYCLE_LLM_FALLBACK_ENABLED: pick(
					"runtime:SCANNER_SHORT_CYCLE_LLM_FALLBACK_ENABLED",
					"SCANNER_SHORT_CYCLE_LLM_FALLBACK_ENABLED",
					"true",
				),
				SCANNER_SHORT_CYCLE_FREQUENCY_MODE: pick(
					"runtime:SCANNER_SHORT_CYCLE_FREQUENCY_MODE",
					"SCANNER_SHORT_CYCLE_FREQUENCY_MODE",
					"balanced",
				),
				SCANNER_LOW_LIQUIDITY_MIN_GRADE: pick(
					"runtime:SCANNER_LOW_LIQUIDITY_MIN_GRADE",
					"SCANNER_LOW_LIQUIDITY_MIN_GRADE",
					"S",
				),
				SCANNER_SHORT_CYCLE_SCALP_COOLDOWN_MS: pick(
					"runtime:SCANNER_SHORT_CYCLE_SCALP_COOLDOWN_MS",
					"SCANNER_SHORT_CYCLE_SCALP_COOLDOWN_MS",
					180000,
				),
				SCANNER_SHORT_CYCLE_SHORT_TERM_COOLDOWN_MS: pick(
					"runtime:SCANNER_SHORT_CYCLE_SHORT_TERM_COOLDOWN_MS",
					"SCANNER_SHORT_CYCLE_SHORT_TERM_COOLDOWN_MS",
					600000,
				),
				SCANNER_SHORT_CYCLE_RATE_LIMIT_PER_MINUTE: pick(
					"runtime:SCANNER_SHORT_CYCLE_RATE_LIMIT_PER_MINUTE",
					"SCANNER_SHORT_CYCLE_RATE_LIMIT_PER_MINUTE",
					4,
				),
				SCANNER_SHORT_CYCLE_LOSS_WINDOW_MINUTES: pick(
					"runtime:SCANNER_SHORT_CYCLE_LOSS_WINDOW_MINUTES",
					"SCANNER_SHORT_CYCLE_LOSS_WINDOW_MINUTES",
					90,
				),
				SCANNER_SHORT_CYCLE_MAX_RECENT_LOSSES: pick(
					"runtime:SCANNER_SHORT_CYCLE_MAX_RECENT_LOSSES",
					"SCANNER_SHORT_CYCLE_MAX_RECENT_LOSSES",
					3,
				),
				SCANNER_SHORT_CYCLE_LOSS_PAUSE_MINUTES: pick(
					"runtime:SCANNER_SHORT_CYCLE_LOSS_PAUSE_MINUTES",
					"SCANNER_SHORT_CYCLE_LOSS_PAUSE_MINUTES",
					30,
				),
				SCANNER_SCALP_QUANT_ENABLED: pick(
					"runtime:SCANNER_SCALP_QUANT_ENABLED",
					"SCANNER_SCALP_QUANT_ENABLED",
					"false",
				),
				SCANNER_SCALP_QUANT_EXECUTION_MODE: pick(
					"runtime:SCANNER_SCALP_QUANT_EXECUTION_MODE",
					"SCANNER_SCALP_QUANT_EXECUTION_MODE",
					"shadow",
				),
				SCANNER_SCALP_QUANT_MIN_SCORE: pick(
					"runtime:SCANNER_SCALP_QUANT_MIN_SCORE",
					"SCANNER_SCALP_QUANT_MIN_SCORE",
					82,
				),
				SCANNER_SCALP_QUANT_COOLDOWN_MS: pick(
					"runtime:SCANNER_SCALP_QUANT_COOLDOWN_MS",
					"SCANNER_SCALP_QUANT_COOLDOWN_MS",
					300000,
				),
				SCANNER_SCALP_QUANT_MAX_PER_MINUTE: pick(
					"runtime:SCANNER_SCALP_QUANT_MAX_PER_MINUTE",
					"SCANNER_SCALP_QUANT_MAX_PER_MINUTE",
					2,
				),
				SCANNER_SCALP_QUANT_TOP_N: pick(
					"runtime:SCANNER_SCALP_QUANT_TOP_N",
					"SCANNER_SCALP_QUANT_TOP_N",
					1,
				),
				SCANNER_SCALP_QUANT_RANKING_WINDOW_MS: pick(
					"runtime:SCANNER_SCALP_QUANT_RANKING_WINDOW_MS",
					"SCANNER_SCALP_QUANT_RANKING_WINDOW_MS",
					5000,
				),
				SCANNER_SCALP_QUANT_LLM_FALLBACK_ENABLED: pick(
					"runtime:SCANNER_SCALP_QUANT_LLM_FALLBACK_ENABLED",
					"SCANNER_SCALP_QUANT_LLM_FALLBACK_ENABLED",
					"false",
				),
				SCANNER_SCALP_QUANT_AGGRESSIVE_DIRECT_ENABLED: pick(
					"runtime:SCANNER_SCALP_QUANT_AGGRESSIVE_DIRECT_ENABLED",
					"SCANNER_SCALP_QUANT_AGGRESSIVE_DIRECT_ENABLED",
					"false",
				),
				SCANNER_SCALP_QUANT_SHORT_BACKOFF_MS: pick(
					"runtime:SCANNER_SCALP_QUANT_SHORT_BACKOFF_MS",
					"SCANNER_SCALP_QUANT_SHORT_BACKOFF_MS",
					20000,
				),
				SCANNER_SCALP_BOOTSTRAP_MAX_OPENED_TRADES: pick(
					"runtime:SCANNER_SCALP_BOOTSTRAP_MAX_OPENED_TRADES",
					"SCANNER_SCALP_BOOTSTRAP_MAX_OPENED_TRADES",
					10,
				),
				SCANNER_SCALP_MIN_EDGE_BPS: pick(
					"runtime:SCANNER_SCALP_MIN_EDGE_BPS",
					"SCANNER_SCALP_MIN_EDGE_BPS",
					25,
				),
				SCANNER_SCALP_MAX_SPREAD_BPS: pick(
					"runtime:SCANNER_SCALP_MAX_SPREAD_BPS",
					"SCANNER_SCALP_MAX_SPREAD_BPS",
					3,
				),
				SCANNER_SCALP_MIN_DEPTH_10BPS_USDT: pick(
					"runtime:SCANNER_SCALP_MIN_DEPTH_10BPS_USDT",
					"SCANNER_SCALP_MIN_DEPTH_10BPS_USDT",
					100000,
				),
				SCANNER_SCALP_FUNDING_BLACKOUT_MINUTES: pick(
					"runtime:SCANNER_SCALP_FUNDING_BLACKOUT_MINUTES",
					"SCANNER_SCALP_FUNDING_BLACKOUT_MINUTES",
					5,
				),
				SCANNER_SCALP_MAX_PAYING_FUNDING_RATE: pick(
					"runtime:SCANNER_SCALP_MAX_PAYING_FUNDING_RATE",
					"SCANNER_SCALP_MAX_PAYING_FUNDING_RATE",
					0.0008,
				),
				SCANNER_SCALP_STRATEGY_FAMILIES: pick(
					"runtime:SCANNER_SCALP_STRATEGY_FAMILIES",
					"SCANNER_SCALP_STRATEGY_FAMILIES",
					"momentum_breakout,lob_momentum",
				),
				SCANNER_SCALP_RISK_MAX_LEVERAGE: pick(
					"runtime:SCANNER_SCALP_RISK_MAX_LEVERAGE",
					"SCANNER_SCALP_RISK_MAX_LEVERAGE",
					3,
				),
				SCANNER_SCALP_RISK_MAX_POSITION_PERCENT: pick(
					"runtime:SCANNER_SCALP_RISK_MAX_POSITION_PERCENT",
					"SCANNER_SCALP_RISK_MAX_POSITION_PERCENT",
					0.04,
				),
				SCANNER_SCALP_RISK_STOP_LOSS_PCT: pick(
					"runtime:SCANNER_SCALP_RISK_STOP_LOSS_PCT",
					"SCANNER_SCALP_RISK_STOP_LOSS_PCT",
					0.006,
				),
				SCANNER_SCALP_RISK_TAKE_PROFIT_PCT: pick(
					"runtime:SCANNER_SCALP_RISK_TAKE_PROFIT_PCT",
					"SCANNER_SCALP_RISK_TAKE_PROFIT_PCT",
					0.009,
				),
				SCANNER_SCALP_RISK_MAX_CONSECUTIVE_LOSSES: pick(
					"runtime:SCANNER_SCALP_RISK_MAX_CONSECUTIVE_LOSSES",
					"SCANNER_SCALP_RISK_MAX_CONSECUTIVE_LOSSES",
					2,
				),
				SCANNER_SCALP_RISK_LOSS_PAUSE_MINUTES: pick(
					"runtime:SCANNER_SCALP_RISK_LOSS_PAUSE_MINUTES",
					"SCANNER_SCALP_RISK_LOSS_PAUSE_MINUTES",
					45,
				),
				SCANNER_SCALP_RISK_MAX_DAILY_LOSS_USDT: pick(
					"runtime:SCANNER_SCALP_RISK_MAX_DAILY_LOSS_USDT",
					"SCANNER_SCALP_RISK_MAX_DAILY_LOSS_USDT",
					20,
				),
				SCANNER_SCALP_OPTIMIZATION_REVIEW_ENABLED: pick(
					"runtime:SCANNER_SCALP_OPTIMIZATION_REVIEW_ENABLED",
					"SCANNER_SCALP_OPTIMIZATION_REVIEW_ENABLED",
					"false",
				),
				SCANNER_SCALP_OPTIMIZATION_INTERVAL_MINUTES: pick(
					"runtime:SCANNER_SCALP_OPTIMIZATION_INTERVAL_MINUTES",
					"SCANNER_SCALP_OPTIMIZATION_INTERVAL_MINUTES",
					240,
				),
				SCANNER_SCALP_OPTIMIZATION_WINDOW_MINUTES: pick(
					"runtime:SCANNER_SCALP_OPTIMIZATION_WINDOW_MINUTES",
					"SCANNER_SCALP_OPTIMIZATION_WINDOW_MINUTES",
					240,
				),
				SCANNER_SCALP_OPTIMIZATION_REVIEW_LIMIT: pick(
					"runtime:SCANNER_SCALP_OPTIMIZATION_REVIEW_LIMIT",
					"SCANNER_SCALP_OPTIMIZATION_REVIEW_LIMIT",
					120,
				),
				SCANNER_SCALP_OPTIMIZATION_USE_LLM: pick(
					"runtime:SCANNER_SCALP_OPTIMIZATION_USE_LLM",
					"SCANNER_SCALP_OPTIMIZATION_USE_LLM",
					"true",
				),
				SCANNER_SCALP_AUTO_DIRECT_ENABLED: pick(
					"runtime:SCANNER_SCALP_AUTO_DIRECT_ENABLED",
					"SCANNER_SCALP_AUTO_DIRECT_ENABLED",
					"false",
				),
				SCANNER_SCALP_AUTO_DIRECT_ALLOW_MAINNET: pick(
					"runtime:SCANNER_SCALP_AUTO_DIRECT_ALLOW_MAINNET",
					"SCANNER_SCALP_AUTO_DIRECT_ALLOW_MAINNET",
					"false",
				),
				SCANNER_SCALP_AUTO_DIRECT_MIN_CLOSED_TRADES: pick(
					"runtime:SCANNER_SCALP_AUTO_DIRECT_MIN_CLOSED_TRADES",
					"SCANNER_SCALP_AUTO_DIRECT_MIN_CLOSED_TRADES",
					50,
				),
				SCANNER_SCALP_AUTO_DIRECT_MIN_WIN_RATE: pick(
					"runtime:SCANNER_SCALP_AUTO_DIRECT_MIN_WIN_RATE",
					"SCANNER_SCALP_AUTO_DIRECT_MIN_WIN_RATE",
					"0.52",
				),
				SCANNER_SCALP_AUTO_DIRECT_MIN_NET_PNL_USDT: pick(
					"runtime:SCANNER_SCALP_AUTO_DIRECT_MIN_NET_PNL_USDT",
					"SCANNER_SCALP_AUTO_DIRECT_MIN_NET_PNL_USDT",
					0,
				),
				SCANNER_SCALP_AUTO_REVIEW_ON_UNFAVORABLE: pick(
					"runtime:SCANNER_SCALP_AUTO_REVIEW_ON_UNFAVORABLE",
					"SCANNER_SCALP_AUTO_REVIEW_ON_UNFAVORABLE",
					"true",
				),
				SCANNER_SCALP_AUTO_APPLY_LLM_GUARD_UPDATES: pick(
					"runtime:SCANNER_SCALP_AUTO_APPLY_LLM_GUARD_UPDATES",
					"SCANNER_SCALP_AUTO_APPLY_LLM_GUARD_UPDATES",
					"true",
				),
				SCANNER_GATE_EVENT_RETENTION_ROWS: pick(
					"runtime:SCANNER_GATE_EVENT_RETENTION_ROWS",
					"SCANNER_GATE_EVENT_RETENTION_ROWS",
					20000,
				),
				SCANNER_SIGNAL_ATTRIBUTION_RETENTION_ROWS: pick(
					"runtime:SCANNER_SIGNAL_ATTRIBUTION_RETENTION_ROWS",
					"SCANNER_SIGNAL_ATTRIBUTION_RETENTION_ROWS",
					10000,
				),
				SCANNER_DECISION_SYMBOL_SCOPE_ENABLED: pick(
					"runtime:SCANNER_DECISION_SYMBOL_SCOPE_ENABLED",
					"SCANNER_DECISION_SYMBOL_SCOPE_ENABLED",
					"true",
				),
				MARKET_GATE_PROFILE_MODE: pick(
					"runtime:MARKET_GATE_PROFILE_MODE",
					"MARKET_GATE_PROFILE_MODE",
					"auto",
				),
				TESTNET_GATE_RELAXED: pick(
					"runtime:TESTNET_GATE_RELAXED",
					"TESTNET_GATE_RELAXED",
					"true",
				),
				TESTNET_DEPTH_MULTIPLIER_CAP: pick(
					"runtime:TESTNET_DEPTH_MULTIPLIER_CAP",
					"TESTNET_DEPTH_MULTIPLIER_CAP",
					1,
				),
				TESTNET_REALTIME_VOLUME_RATIO_CAP: pick(
					"runtime:TESTNET_REALTIME_VOLUME_RATIO_CAP",
					"TESTNET_REALTIME_VOLUME_RATIO_CAP",
					0.2,
				),
				SCANNER_TIERED_MIN_VOLUME_BY_TIER: pick(
					"runtime:SCANNER_TIERED_MIN_VOLUME_BY_TIER",
					"SCANNER_TIERED_MIN_VOLUME_BY_TIER",
					'{"major":10000000,"medium":5000000,"small":1000000}',
				),
				SCANNER_TIERED_MAX_SPREAD_BY_TIER: pick(
					"runtime:SCANNER_TIERED_MAX_SPREAD_BY_TIER",
					"SCANNER_TIERED_MAX_SPREAD_BY_TIER",
					'{"major":0.003,"medium":0.006,"small":0.01}',
				),
				SCANNER_TESTNET_TIERED_MIN_VOLUME: pick(
					"runtime:SCANNER_TESTNET_TIERED_MIN_VOLUME",
					"SCANNER_TESTNET_TIERED_MIN_VOLUME",
					0,
				),
				SCANNER_TESTNET_TIERED_MAX_SPREAD_PCT: pick(
					"runtime:SCANNER_TESTNET_TIERED_MAX_SPREAD_PCT",
					"SCANNER_TESTNET_TIERED_MAX_SPREAD_PCT",
					0.02,
				),
				SMALL_SYMBOL_DIRECT_OPEN_MAX_POSITION_PERCENT: pick(
					"runtime:SMALL_SYMBOL_DIRECT_OPEN_MAX_POSITION_PERCENT",
					"SMALL_SYMBOL_DIRECT_OPEN_MAX_POSITION_PERCENT",
					0.04,
				),
				SMALL_SYMBOL_DIRECT_OPEN_MAX_LEVERAGE: pick(
					"runtime:SMALL_SYMBOL_DIRECT_OPEN_MAX_LEVERAGE",
					"SMALL_SYMBOL_DIRECT_OPEN_MAX_LEVERAGE",
					5,
				),
				MEDIUM_SYMBOL_DIRECT_OPEN_MAX_POSITION_PERCENT: pick(
					"runtime:MEDIUM_SYMBOL_DIRECT_OPEN_MAX_POSITION_PERCENT",
					"MEDIUM_SYMBOL_DIRECT_OPEN_MAX_POSITION_PERCENT",
					0.08,
				),
				MEDIUM_SYMBOL_DIRECT_OPEN_MAX_LEVERAGE: pick(
					"runtime:MEDIUM_SYMBOL_DIRECT_OPEN_MAX_LEVERAGE",
					"MEDIUM_SYMBOL_DIRECT_OPEN_MAX_LEVERAGE",
					8,
				),
				ENABLE_IDLE_TRIAL_OVERRIDE: pick(
					"runtime:ENABLE_IDLE_TRIAL_OVERRIDE",
					"ENABLE_IDLE_TRIAL_OVERRIDE",
					"true",
				),
				IDLE_TRIAL_MAX_SPREAD: pick(
					"runtime:IDLE_TRIAL_MAX_SPREAD",
					"IDLE_TRIAL_MAX_SPREAD",
					1.5,
				),
				IDLE_TRIAL_IMBALANCE_TOLERANCE: pick(
					"runtime:IDLE_TRIAL_IMBALANCE_TOLERANCE",
					"IDLE_TRIAL_IMBALANCE_TOLERANCE",
					0.05,
				),
				IDLE_TRIAL_DIRECTIONAL_BIAS: pick(
					"runtime:IDLE_TRIAL_DIRECTIONAL_BIAS",
					"IDLE_TRIAL_DIRECTIONAL_BIAS",
					0.54,
				),
				PROBE_IN_CHOP_ENABLED: pick(
					"runtime:PROBE_IN_CHOP_ENABLED",
					"PROBE_IN_CHOP_ENABLED",
					"true",
				),
				PROBE_IN_CHOP_SCORE_MIN: pick(
					"runtime:PROBE_IN_CHOP_SCORE_MIN",
					"PROBE_IN_CHOP_SCORE_MIN",
					85,
				),
				PROBE_IN_CHOP_VOL_RATIO_MIN: pick(
					"runtime:PROBE_IN_CHOP_VOL_RATIO_MIN",
					"PROBE_IN_CHOP_VOL_RATIO_MIN",
					1.2,
				),
				PROBE_IN_CHOP_CAP_PERCENT: pick(
					"runtime:PROBE_IN_CHOP_CAP_PERCENT",
					"PROBE_IN_CHOP_CAP_PERCENT",
					0.07,
				),
				PROBE_IN_CHOP_MAX_LEVERAGE: pick(
					"runtime:PROBE_IN_CHOP_MAX_LEVERAGE",
					"PROBE_IN_CHOP_MAX_LEVERAGE",
					2,
				),
				OPEN_SLIPPAGE_WARN_PERCENT: pick(
					"runtime:OPEN_SLIPPAGE_WARN_PERCENT",
					"OPEN_SLIPPAGE_WARN_PERCENT",
					2,
				),
				OPEN_SLIPPAGE_ROLLBACK_PERCENT: pick(
					"runtime:OPEN_SLIPPAGE_ROLLBACK_PERCENT",
					"OPEN_SLIPPAGE_ROLLBACK_PERCENT",
					0,
				),
				// 中文注释：横盘高分条件放行参数（前端可动态配置）
				CHOP_HIGH_SCORE_ENABLED: pick(
					"runtime:CHOP_HIGH_SCORE_ENABLED",
					"CHOP_HIGH_SCORE_ENABLED",
					"true",
				),
				CHOP_HIGH_SCORE_MIN: pick(
					"runtime:CHOP_HIGH_SCORE_MIN",
					"CHOP_HIGH_SCORE_MIN",
					75,
				),
				CHOP_HIGH_SCORE_CAP_PERCENT: pick(
					"runtime:CHOP_HIGH_SCORE_CAP_PERCENT",
					"CHOP_HIGH_SCORE_CAP_PERCENT",
					0.1,
				),
				CHOP_HIGH_SCORE_MAX_LEVERAGE: pick(
					"runtime:CHOP_HIGH_SCORE_MAX_LEVERAGE",
					"CHOP_HIGH_SCORE_MAX_LEVERAGE",
					5,
				),
				// 监控保护（代码级）
				GLOBAL_RISK_OVERRIDE_ENABLED: pick(
					"runtime:GLOBAL_RISK_OVERRIDE_ENABLED",
					"GLOBAL_RISK_OVERRIDE_ENABLED",
					"false",
				),
				GLOBAL_STOP_LOSS_LOW: pick(
					"runtime:GLOBAL_STOP_LOSS_LOW",
					"GLOBAL_STOP_LOSS_LOW",
					0,
				),
				GLOBAL_STOP_LOSS_MID: pick(
					"runtime:GLOBAL_STOP_LOSS_MID",
					"GLOBAL_STOP_LOSS_MID",
					0,
				),
				GLOBAL_STOP_LOSS_HIGH: pick(
					"runtime:GLOBAL_STOP_LOSS_HIGH",
					"GLOBAL_STOP_LOSS_HIGH",
					0,
				),
				GLOBAL_TRAILING_STOP_L1_TRIGGER: pick(
					"runtime:GLOBAL_TRAILING_STOP_L1_TRIGGER",
					"GLOBAL_TRAILING_STOP_L1_TRIGGER",
					0,
				),
				GLOBAL_TRAILING_STOP_L1_STOP_AT: pick(
					"runtime:GLOBAL_TRAILING_STOP_L1_STOP_AT",
					"GLOBAL_TRAILING_STOP_L1_STOP_AT",
					0,
				),
				GLOBAL_TRAILING_STOP_L2_TRIGGER: pick(
					"runtime:GLOBAL_TRAILING_STOP_L2_TRIGGER",
					"GLOBAL_TRAILING_STOP_L2_TRIGGER",
					0,
				),
				GLOBAL_TRAILING_STOP_L2_STOP_AT: pick(
					"runtime:GLOBAL_TRAILING_STOP_L2_STOP_AT",
					"GLOBAL_TRAILING_STOP_L2_STOP_AT",
					0,
				),
				GLOBAL_TRAILING_STOP_L3_TRIGGER: pick(
					"runtime:GLOBAL_TRAILING_STOP_L3_TRIGGER",
					"GLOBAL_TRAILING_STOP_L3_TRIGGER",
					0,
				),
				GLOBAL_TRAILING_STOP_L3_STOP_AT: pick(
					"runtime:GLOBAL_TRAILING_STOP_L3_STOP_AT",
					"GLOBAL_TRAILING_STOP_L3_STOP_AT",
					0,
				),
				GLOBAL_PARTIAL_PROFIT_S1_TRIGGER: pick(
					"runtime:GLOBAL_PARTIAL_PROFIT_S1_TRIGGER",
					"GLOBAL_PARTIAL_PROFIT_S1_TRIGGER",
					0,
				),
				GLOBAL_PARTIAL_PROFIT_S1_CLOSE_PCT: pick(
					"runtime:GLOBAL_PARTIAL_PROFIT_S1_CLOSE_PCT",
					"GLOBAL_PARTIAL_PROFIT_S1_CLOSE_PCT",
					0,
				),
				GLOBAL_PARTIAL_PROFIT_S2_TRIGGER: pick(
					"runtime:GLOBAL_PARTIAL_PROFIT_S2_TRIGGER",
					"GLOBAL_PARTIAL_PROFIT_S2_TRIGGER",
					0,
				),
				GLOBAL_PARTIAL_PROFIT_S2_CLOSE_PCT: pick(
					"runtime:GLOBAL_PARTIAL_PROFIT_S2_CLOSE_PCT",
					"GLOBAL_PARTIAL_PROFIT_S2_CLOSE_PCT",
					0,
				),
				GLOBAL_PARTIAL_PROFIT_S3_TRIGGER: pick(
					"runtime:GLOBAL_PARTIAL_PROFIT_S3_TRIGGER",
					"GLOBAL_PARTIAL_PROFIT_S3_TRIGGER",
					0,
				),
				GLOBAL_PARTIAL_PROFIT_S3_CLOSE_PCT: pick(
					"runtime:GLOBAL_PARTIAL_PROFIT_S3_CLOSE_PCT",
					"GLOBAL_PARTIAL_PROFIT_S3_CLOSE_PCT",
					0,
				),
				AI_RISK_TOOL_GUARD_ENABLED: pick(
					"runtime:AI_RISK_TOOL_GUARD_ENABLED",
					"AI_RISK_TOOL_GUARD_ENABLED",
					"true",
				),
				AI_RISK_TOOL_MAX_STOP_LOSS_WIDEN_PERCENT: pick(
					"runtime:AI_RISK_TOOL_MAX_STOP_LOSS_WIDEN_PERCENT",
					"AI_RISK_TOOL_MAX_STOP_LOSS_WIDEN_PERCENT",
					2,
				),
				AI_RISK_TOOL_MAX_TRAILING_STOP_LOOSEN_PERCENT: pick(
					"runtime:AI_RISK_TOOL_MAX_TRAILING_STOP_LOOSEN_PERCENT",
					"AI_RISK_TOOL_MAX_TRAILING_STOP_LOOSEN_PERCENT",
					1,
				),
				AI_RISK_TOOL_MIN_PARTIAL_CLOSE_PERCENT: pick(
					"runtime:AI_RISK_TOOL_MIN_PARTIAL_CLOSE_PERCENT",
					"AI_RISK_TOOL_MIN_PARTIAL_CLOSE_PERCENT",
					10,
				),
				TRAILING_CONFIRMATION_CHECKS: pick(
					"runtime:TRAILING_CONFIRMATION_CHECKS",
					"TRAILING_CONFIRMATION_CHECKS",
					3,
				),
				STOPLOSS_CONFIRMATION_CHECKS: pick(
					"runtime:STOPLOSS_CONFIRMATION_CHECKS",
					"STOPLOSS_CONFIRMATION_CHECKS",
					2,
				),
				PRICE_STOP_CONFIRMATION_CHECKS: pick(
					"runtime:PRICE_STOP_CONFIRMATION_CHECKS",
					"PRICE_STOP_CONFIRMATION_CHECKS",
					1,
				),
				STOPLOSS_STATUS_LOG_EVERY: pick(
					"runtime:STOPLOSS_STATUS_LOG_EVERY",
					"STOPLOSS_STATUS_LOG_EVERY",
					10,
				),
				PARTIAL_PROFIT_CONFIRMATION_CHECKS: pick(
					"runtime:PARTIAL_PROFIT_CONFIRMATION_CHECKS",
					"PARTIAL_PROFIT_CONFIRMATION_CHECKS",
					3,
				),
				TRAILING_PEAK_HOLD_MS: pick(
					"runtime:TRAILING_PEAK_HOLD_MS",
					"TRAILING_PEAK_HOLD_MS",
					120000,
				),
				MIN_PROFIT_FLOOR_PERCENT: pick(
					"runtime:MIN_PROFIT_FLOOR_PERCENT",
					"MIN_PROFIT_FLOOR_PERCENT",
					3,
				),
				STOPLOSS_PROFIT_AWARE_FLOOR_PERCENT: pick(
					"runtime:STOPLOSS_PROFIT_AWARE_FLOOR_PERCENT",
					"STOPLOSS_PROFIT_AWARE_FLOOR_PERCENT",
					-0.8,
				),
				STOPLOSS_CONFIRMATION_WINDOW_MS: pick("runtime:STOPLOSS_CONFIRMATION_WINDOW_MS", "STOPLOSS_CONFIRMATION_WINDOW_MS", 60000),
				STOPLOSS_MEDIUM_PROFIT_ATR_MULTIPLE: pick("runtime:STOPLOSS_MEDIUM_PROFIT_ATR_MULTIPLE", "STOPLOSS_MEDIUM_PROFIT_ATR_MULTIPLE", 1.5),
				STOPLOSS_LONG_PROFIT_ATR_MULTIPLE: pick("runtime:STOPLOSS_LONG_PROFIT_ATR_MULTIPLE", "STOPLOSS_LONG_PROFIT_ATR_MULTIPLE", 2),
				STOPLOSS_MEDIUM_PROFIT_MIN_BUFFER_PRICE_PERCENT: pick("runtime:STOPLOSS_MEDIUM_PROFIT_MIN_BUFFER_PRICE_PERCENT", "STOPLOSS_MEDIUM_PROFIT_MIN_BUFFER_PRICE_PERCENT", 1.5),
				STOPLOSS_LONG_PROFIT_MIN_BUFFER_PRICE_PERCENT: pick("runtime:STOPLOSS_LONG_PROFIT_MIN_BUFFER_PRICE_PERCENT", "STOPLOSS_LONG_PROFIT_MIN_BUFFER_PRICE_PERCENT", 2),
				STOPLOSS_MEDIUM_PROFIT_MIN_AGE_MS: pick("runtime:STOPLOSS_MEDIUM_PROFIT_MIN_AGE_MS", "STOPLOSS_MEDIUM_PROFIT_MIN_AGE_MS", 3600000),
				STOPLOSS_LONG_PROFIT_MIN_AGE_MS: pick("runtime:STOPLOSS_LONG_PROFIT_MIN_AGE_MS", "STOPLOSS_LONG_PROFIT_MIN_AGE_MS", 14400000),
				// 最小持仓时长保护（毫秒）
				MIN_HOLD_MS_PARTIAL: pick(
					"runtime:MIN_HOLD_MS_PARTIAL",
					"MIN_HOLD_MS_PARTIAL",
					300000,
				),
				MIN_HOLD_MS_TRAILING: pick(
					"runtime:MIN_HOLD_MS_TRAILING",
					"MIN_HOLD_MS_TRAILING",
					180000,
				),
				MIN_HOLD_MS_STOPLOSS: pick(
					"runtime:MIN_HOLD_MS_STOPLOSS",
					"MIN_HOLD_MS_STOPLOSS",
					30000,
				),
				MIN_HOLD_MS_PYRAMID_ADD: pick(
					"runtime:MIN_HOLD_MS_PYRAMID_ADD",
					"MIN_HOLD_MS_PYRAMID_ADD",
					600000,
				),
				MIN_HOLD_MS_DYNAMIC_REDUCE: pick(
					"runtime:MIN_HOLD_MS_DYNAMIC_REDUCE",
					"MIN_HOLD_MS_DYNAMIC_REDUCE",
					300000,
				),
				// 持仓时间衰减配置
				TIME_DECAY_ENABLED: pick(
					"runtime:TIME_DECAY_ENABLED",
					"TIME_DECAY_ENABLED",
					"true",
				),
				TIME_DECAY_PER_HOUR: pick(
					"runtime:TIME_DECAY_PER_HOUR",
					"TIME_DECAY_PER_HOUR",
					0.02,
				),
				TIME_DECAY_MAX: pick("runtime:TIME_DECAY_MAX", "TIME_DECAY_MAX", 0.3),
				TIME_DECAY_DISABLE_ON_PROFIT: pick(
					"runtime:TIME_DECAY_DISABLE_ON_PROFIT",
					"TIME_DECAY_DISABLE_ON_PROFIT",
					"true",
				),
				// 资金费率监控配置
				FUNDING_RATE_MONITOR_ENABLED: pick(
					"runtime:FUNDING_RATE_MONITOR_ENABLED",
					"FUNDING_RATE_MONITOR_ENABLED",
					"true",
				),
				FUNDING_RATE_WARNING_PERCENT: pick(
					"runtime:FUNDING_RATE_WARNING_PERCENT",
					"FUNDING_RATE_WARNING_PERCENT",
					-0.5,
				),
				FUNDING_RATE_CRITICAL_PERCENT: pick(
					"runtime:FUNDING_RATE_CRITICAL_PERCENT",
					"FUNDING_RATE_CRITICAL_PERCENT",
					-1.0,
				),
				FUNDING_RATE_TRIGGER_AI_REVIEW: pick(
					"runtime:FUNDING_RATE_TRIGGER_AI_REVIEW",
					"FUNDING_RATE_TRIGGER_AI_REVIEW",
					"true",
				),
				// 中文注释：回测模拟范围只影响智能回测，不直接触发实盘交易动作
				TOKENIZED_EQUITY_ENABLED: pick(
					"runtime:TOKENIZED_EQUITY_ENABLED",
					"TOKENIZED_EQUITY_ENABLED",
					"false",
				),
				TOKENIZED_EQUITY_PROVIDER: pick(
					"runtime:TOKENIZED_EQUITY_PROVIDER",
					"TOKENIZED_EQUITY_PROVIDER",
					"xstocks",
				),
				TOKENIZED_EQUITY_MODE: pick(
					"runtime:TOKENIZED_EQUITY_MODE",
					"TOKENIZED_EQUITY_MODE",
					"paper",
				),
				TOKENIZED_EQUITY_LIVE_ENABLED: pick(
					"runtime:TOKENIZED_EQUITY_LIVE_ENABLED",
					"TOKENIZED_EQUITY_LIVE_ENABLED",
					"false",
				),
				TOKENIZED_EQUITY_DERIVATIVES_ENABLED: pick(
					"runtime:TOKENIZED_EQUITY_DERIVATIVES_ENABLED",
					"TOKENIZED_EQUITY_DERIVATIVES_ENABLED",
					"false",
				),
				TOKENIZED_EQUITY_MAX_SYMBOL_EXPOSURE_PCT: pick(
					"runtime:TOKENIZED_EQUITY_MAX_SYMBOL_EXPOSURE_PCT",
					"TOKENIZED_EQUITY_MAX_SYMBOL_EXPOSURE_PCT",
					0.1,
				),
				TOKENIZED_EQUITY_MAX_TOTAL_EXPOSURE_PCT: pick(
					"runtime:TOKENIZED_EQUITY_MAX_TOTAL_EXPOSURE_PCT",
					"TOKENIZED_EQUITY_MAX_TOTAL_EXPOSURE_PCT",
					0.4,
				),
				TOKENIZED_EQUITY_PROOF_MAX_AGE_HOURS: pick(
					"runtime:TOKENIZED_EQUITY_PROOF_MAX_AGE_HOURS",
					"TOKENIZED_EQUITY_PROOF_MAX_AGE_HOURS",
					72,
				),
				TOKENIZED_EQUITY_MAX_PRICE_DEVIATION_PCT: pick(
					"runtime:TOKENIZED_EQUITY_MAX_PRICE_DEVIATION_PCT",
					"TOKENIZED_EQUITY_MAX_PRICE_DEVIATION_PCT",
					0.05,
				),
				TOKENIZED_EQUITY_WATCHLIST: pick(
					"runtime:TOKENIZED_EQUITY_WATCHLIST",
					"TOKENIZED_EQUITY_WATCHLIST",
					"AAPLx,NVDAx,SPYx",
				),
				TOKENIZED_EQUITY_SYNC_ENABLED: pick(
					"runtime:TOKENIZED_EQUITY_SYNC_ENABLED",
					"TOKENIZED_EQUITY_SYNC_ENABLED",
					"true",
				),
				TOKENIZED_EQUITY_SYNC_INTERVAL_MS: pick(
					"runtime:TOKENIZED_EQUITY_SYNC_INTERVAL_MS",
					"TOKENIZED_EQUITY_SYNC_INTERVAL_MS",
					60000,
				),
				TOKENIZED_EQUITY_REFERENCE_PROVIDER: pick(
					"runtime:TOKENIZED_EQUITY_REFERENCE_PROVIDER",
					"TOKENIZED_EQUITY_REFERENCE_PROVIDER",
					"stooq",
				),
				TOKENIZED_EQUITY_REFERENCE_MAX_AGE_MINUTES: pick(
					"runtime:TOKENIZED_EQUITY_REFERENCE_MAX_AGE_MINUTES",
					"TOKENIZED_EQUITY_REFERENCE_MAX_AGE_MINUTES",
					30,
				),
				TOKENIZED_EQUITY_AUTO_PAPER_ENABLED: pick(
					"runtime:TOKENIZED_EQUITY_AUTO_PAPER_ENABLED",
					"TOKENIZED_EQUITY_AUTO_PAPER_ENABLED",
					"false",
				),
				TOKENIZED_EQUITY_AUTO_MIN_GRADE: pick(
					"runtime:TOKENIZED_EQUITY_AUTO_MIN_GRADE",
					"TOKENIZED_EQUITY_AUTO_MIN_GRADE",
					"S",
				),
				TOKENIZED_EQUITY_AUTO_POSITION_PCT: pick(
					"runtime:TOKENIZED_EQUITY_AUTO_POSITION_PCT",
					"TOKENIZED_EQUITY_AUTO_POSITION_PCT",
					0.03,
				),
				TOKENIZED_EQUITY_AUTO_MAX_ORDER_USDT: pick(
					"runtime:TOKENIZED_EQUITY_AUTO_MAX_ORDER_USDT",
					"TOKENIZED_EQUITY_AUTO_MAX_ORDER_USDT",
					100,
				),
				TOKENIZED_EQUITY_AUTO_COOLDOWN_MINUTES: pick(
					"runtime:TOKENIZED_EQUITY_AUTO_COOLDOWN_MINUTES",
					"TOKENIZED_EQUITY_AUTO_COOLDOWN_MINUTES",
					240,
				),
				TOKENIZED_EQUITY_REBALANCE_ENABLED: pick(
					"runtime:TOKENIZED_EQUITY_REBALANCE_ENABLED",
					"TOKENIZED_EQUITY_REBALANCE_ENABLED",
					"false",
				),
				TOKENIZED_EQUITY_TARGET_WEIGHTS_JSON: pick(
					"runtime:TOKENIZED_EQUITY_TARGET_WEIGHTS_JSON",
					"TOKENIZED_EQUITY_TARGET_WEIGHTS_JSON",
					'[{"symbol":"AAPLx","targetPct":0.10},{"symbol":"NVDAx","targetPct":0.10},{"symbol":"SPYx","targetPct":0.20}]',
				),
				TOKENIZED_EQUITY_REBALANCE_DRIFT_PCT: pick(
					"runtime:TOKENIZED_EQUITY_REBALANCE_DRIFT_PCT",
					"TOKENIZED_EQUITY_REBALANCE_DRIFT_PCT",
					0.02,
				),
				TOKENIZED_EQUITY_REBALANCE_MIN_TRADE_USDT: pick(
					"runtime:TOKENIZED_EQUITY_REBALANCE_MIN_TRADE_USDT",
					"TOKENIZED_EQUITY_REBALANCE_MIN_TRADE_USDT",
					10,
				),
				TOKENIZED_EQUITY_REBALANCE_MAX_SUGGESTION_USDT: pick(
					"runtime:TOKENIZED_EQUITY_REBALANCE_MAX_SUGGESTION_USDT",
					"TOKENIZED_EQUITY_REBALANCE_MAX_SUGGESTION_USDT",
					100,
				),
				TOKENIZED_EQUITY_REBALANCE_MODE: pick(
					"runtime:TOKENIZED_EQUITY_REBALANCE_MODE",
					"TOKENIZED_EQUITY_REBALANCE_MODE",
					"suggest_only",
				),
				TOKENIZED_EQUITY_EXIT_SUGGESTIONS_ENABLED: pick(
					"runtime:TOKENIZED_EQUITY_EXIT_SUGGESTIONS_ENABLED",
					"TOKENIZED_EQUITY_EXIT_SUGGESTIONS_ENABLED",
					"true",
				),
				TOKENIZED_EQUITY_EXIT_TAKE_PROFIT_PCT: pick(
					"runtime:TOKENIZED_EQUITY_EXIT_TAKE_PROFIT_PCT",
					"TOKENIZED_EQUITY_EXIT_TAKE_PROFIT_PCT",
					0.15,
				),
				TOKENIZED_EQUITY_EXIT_STOP_LOSS_PCT: pick(
					"runtime:TOKENIZED_EQUITY_EXIT_STOP_LOSS_PCT",
					"TOKENIZED_EQUITY_EXIT_STOP_LOSS_PCT",
					0.08,
				),
				TOKENIZED_EQUITY_EXIT_MAX_HOLD_HOURS: pick(
					"runtime:TOKENIZED_EQUITY_EXIT_MAX_HOLD_HOURS",
					"TOKENIZED_EQUITY_EXIT_MAX_HOLD_HOURS",
					720,
				),
				TOKENIZED_EQUITY_EXIT_MAX_PRICE_DEVIATION_PCT: pick(
					"runtime:TOKENIZED_EQUITY_EXIT_MAX_PRICE_DEVIATION_PCT",
					"TOKENIZED_EQUITY_EXIT_MAX_PRICE_DEVIATION_PCT",
					0.08,
				),
				XSTOCKS_API_BASE_URL: pick(
					"runtime:XSTOCKS_API_BASE_URL",
					"XSTOCKS_API_BASE_URL",
					"https://api.xstocks.fi/api/v2",
				),
				BACKTEST_SIMULATE_PARTIAL_PROFIT: pick(
					"runtime:BACKTEST_SIMULATE_PARTIAL_PROFIT",
					"BACKTEST_SIMULATE_PARTIAL_PROFIT",
					"true",
				),
				BACKTEST_SIMULATE_TRAILING_STOP: pick(
					"runtime:BACKTEST_SIMULATE_TRAILING_STOP",
					"BACKTEST_SIMULATE_TRAILING_STOP",
					"true",
				),
				BACKTEST_SIMULATE_STOP_LOSS: pick(
					"runtime:BACKTEST_SIMULATE_STOP_LOSS",
					"BACKTEST_SIMULATE_STOP_LOSS",
					"true",
				),
				BACKTEST_SIMULATE_DYNAMIC_REDUCE: pick(
					"runtime:BACKTEST_SIMULATE_DYNAMIC_REDUCE",
					"BACKTEST_SIMULATE_DYNAMIC_REDUCE",
					"true",
				),
				BACKTEST_SIMULATE_PYRAMID_ADD: pick(
					"runtime:BACKTEST_SIMULATE_PYRAMID_ADD",
					"BACKTEST_SIMULATE_PYRAMID_ADD",
					"false",
				),
			} as const;

			return c.json({ success: true, config: cfg, globalRiskForm:
                globalRiskFormMetadata(getStrategyParams(getTradingStrategy()), getTradingStrategy(), cfg) });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	/**
	 * 保存运行配置（登录后可写）
	 * 中文注释：仅写入 system_config，不直接改动 env；类型做基础校验
	 */
	app.post("/api/config/runtime", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json();
			const updates = body?.updates || body || {};
			const nowIso = new Date().toISOString();

			// 允许的键集合（runtime 前缀）
			const allowed = new Set<string>([
				"TRADING_LOOPS_ENABLED",
				"AUTO_RECOVER_RECONCILED_HALT",
				"TRADING_INTERVAL_MINUTES",
				"TRADING_STRATEGY",
				"AI_MODEL_NAME",
				"OPENAI_BASE_URL",
				"OPENAI_API_KEY",
				"EXCHANGE",
				"GATE_USE_TESTNET",
				"OKX_USE_TESTNET",
				"BINANCE_USE_TESTNET",
				"BINANCE_USE_WEBSOCKET",
				"BINANCE_WS_URL",
				"OKX_WS_URL",
				"GATE_API_KEY",
				"GATE_API_SECRET",
				"OKX_API_KEY",
				"OKX_API_SECRET",
				"OKX_API_PASSPHRASE",
				"BINANCE_API_KEY",
				"BINANCE_API_SECRET",
				"TOKENIZED_EQUITY_ENABLED",
				"TOKENIZED_EQUITY_PROVIDER",
				"TOKENIZED_EQUITY_MODE",
				"TOKENIZED_EQUITY_LIVE_ENABLED",
				"TOKENIZED_EQUITY_DERIVATIVES_ENABLED",
				"TOKENIZED_EQUITY_MAX_SYMBOL_EXPOSURE_PCT",
				"TOKENIZED_EQUITY_MAX_TOTAL_EXPOSURE_PCT",
				"TOKENIZED_EQUITY_PROOF_MAX_AGE_HOURS",
				"TOKENIZED_EQUITY_MAX_PRICE_DEVIATION_PCT",
				"TOKENIZED_EQUITY_WATCHLIST",
				"TOKENIZED_EQUITY_SYNC_ENABLED",
				"TOKENIZED_EQUITY_SYNC_INTERVAL_MS",
				"TOKENIZED_EQUITY_REFERENCE_PROVIDER",
				"TOKENIZED_EQUITY_REFERENCE_MAX_AGE_MINUTES",
				"TOKENIZED_EQUITY_AUTO_PAPER_ENABLED",
				"TOKENIZED_EQUITY_AUTO_MIN_GRADE",
				"TOKENIZED_EQUITY_AUTO_POSITION_PCT",
				"TOKENIZED_EQUITY_AUTO_MAX_ORDER_USDT",
				"TOKENIZED_EQUITY_AUTO_COOLDOWN_MINUTES",
				"TOKENIZED_EQUITY_REBALANCE_ENABLED",
				"TOKENIZED_EQUITY_TARGET_WEIGHTS_JSON",
				"TOKENIZED_EQUITY_REBALANCE_DRIFT_PCT",
				"TOKENIZED_EQUITY_REBALANCE_MIN_TRADE_USDT",
				"TOKENIZED_EQUITY_REBALANCE_MAX_SUGGESTION_USDT",
				"TOKENIZED_EQUITY_REBALANCE_MODE",
				"TOKENIZED_EQUITY_EXIT_SUGGESTIONS_ENABLED",
				"TOKENIZED_EQUITY_EXIT_TAKE_PROFIT_PCT",
				"TOKENIZED_EQUITY_EXIT_STOP_LOSS_PCT",
				"TOKENIZED_EQUITY_EXIT_MAX_HOLD_HOURS",
				"TOKENIZED_EQUITY_EXIT_MAX_PRICE_DEVIATION_PCT",
				"XSTOCKS_API_BASE_URL",
				"NOTIFICATION_ENABLED",
				"NOTIFICATION_MIN_LEVEL",
				"NOTIFICATION_WEBHOOK_URL",
				"NOTIFICATION_WEBHOOK_SECRET",
				"NOTIFICATION_TELEGRAM_BOT_TOKEN",
				"NOTIFICATION_TELEGRAM_CHAT_ID",
				"TELEGRAM_COMMANDS_ENABLED",
				"TELEGRAM_COMMANDS_POLL_INTERVAL_MS",
				"NOTIFICATION_BARK_URL",
				"TRADING_SYMBOLS",
				"MAX_POSITIONS",
				"MAX_LEVERAGE",
				"MAX_HOLDING_HOURS",
				"EXTREME_STOP_LOSS_PERCENT",
				"ACCOUNT_DRAWDOWN_WARNING_PERCENT",
				"ACCOUNT_DRAWDOWN_NO_NEW_POSITION_PERCENT",
				"ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT",
				"RECENT_CLOSE_COOLDOWN_MINUTES",
				"POSITION_CYCLE_SAME_SIDE_MARGIN_CAP_PERCENT",
				"POSITION_CYCLE_HEDGE_MARGIN_CAP_PERCENT",
				"POSITION_CYCLE_SHORT_AGAINST_LONG_HEDGE_MARGIN_CAP_PERCENT",
				"POSITION_CYCLE_MIN_MARGIN_USDT",
				"POSITION_CYCLE_REQUIRE_HEDGE_INTENT",
				"POSITION_CYCLE_TRANSITION_SOURCE_REDUCE_PERCENT",
				"ENABLE_SIGNAL_TRIGGER",
				"SIGNAL_CHECK_INTERVAL_SECONDS",
				"SIGNAL_COOLDOWN_SECONDS",
				"SIGNAL_MIN_CYCLES_COOLDOWN",
				"PRICE_SPIKE_PERCENT",
				"VOLUME_SPIKE_MULTIPLIER",
				"ANTI_CHASE_MODE",
				"ANTI_CHASE_EMA_DEVIATION_PCT",
				"ANTI_CHASE_CONSECUTIVE_MOVE_PCT",
				"MACD_CROSS_ENABLED",
				"MACD_MIN_ABS",
				"ENABLE_DATA_SIGNAL_RULES",
				"ENABLE_PRICE_SPIKE_RULE",
				"ENABLE_VOLUME_SPIKE_RULE",
				"SIGNAL_PRICE_VOLUME_TIMEFRAME",
				"SIGNAL_MACD_TIMEFRAME",
				"ALLOW_TEXT_ALERT_FALLBACK",
				"ENABLE_AUTO_ALERT_FALLBACK",
				"DECISION_MIN_INTERVAL_SECONDS",
				"ALERT_REWRITE_COOLDOWN_MINUTES",
				"ALERT_REWRITE_DELTA_RATIO",
				"SCANNER_ALERT_LIMIT_ENABLED",
				"SCANNER_ALERT_LIMIT_SCOPE",
				"SCANNER_ALERT_MAX_PER_SCOPE",
				"CLEAR_ALL_ALERTS_ON_START",
				"CLEAR_EXPIRED_ALERTS_ON_START",
				"ALERT_CLEAR_SIBLINGS_ON_TRIGGER",
				"ALERT_CLEAR_CROSS_TYPES_ON_TRIGGER",
				"POS_BREAKOUT_REWRITE_COOLDOWN_SECONDS",
				...NEWS_INSIGHT_RUNTIME_KEYS,
				FRED_API_KEY_SETTING,
				"SCANNER_ALERT_BATCH_TTL_MINUTES",
				"AI_MAX_OUTPUT_TOKENS",
				"AI_MAX_STEPS",
				"AI_TEMPERATURE",
				"AI_TOOL_AUDIT_MAX_CHARS",
				"AI_DECISION_TIMEOUT_SECONDS",
				"LLM_HISTORY_DECISIONS_LIMIT",
				"LLM_HISTORY_DECISION_MAX_CHARS",
				"LLM_HISTORY_INCLUDE_TOOL_SUMMARY",
				"LLM_SUB_AGENT_CONTEXT_MODE",
				"LLM_SUB_AGENT_CONTEXT_MAX_CHARS",
				// 入场硬门槛
				"ENABLE_REGIME_GATE",
				"REGIME_SCORE_THRESHOLD",
				"OPEN_MAX_SPREAD",
				"EXECUTION_MARKET_GATE_ENABLED",
				"EXECUTION_CHOP_ADX_BLOCK_BELOW",
				"EXECUTION_BREAKOUT_MIN_REALTIME_VOLUME_RATIO",
				"EXECUTION_SHORT_RSI7_FLOOR",
				"EXECUTION_LONG_RSI7_CEILING",
				"EXECUTION_MARKET_GATE_RETRY_MINUTES",
				"OPEN_LIQUIDITY_DEPTH_MULTIPLIER",
				"SCANNER_DIRECT_OPEN_DEPTH_MULTIPLIER",
				"SCANNER_DIRECT_OPEN_ENABLED",
				"SCANNER_DIRECT_OPEN_MIN_GRADE",
				"SCANNER_DIRECT_OPEN_REQUIRE_DIRECTION",
				"SCANNER_DIRECT_OPEN_USE_ENTRY_WINDOW",
				"SCANNER_DIRECT_OPEN_MAX_LEVERAGE",
				"SCANNER_DIRECT_OPEN_MAX_POSITION_PERCENT",
				"SCANNER_DIRECT_OPEN_COOLDOWN_MS",
				"SCANNER_DIRECT_OPEN_RATE_LIMIT_PER_MINUTE",
				"SCANNER_DIRECT_OPEN_RANKING_ENABLED",
				"SCANNER_DIRECT_OPEN_RANKING_WINDOW_MS",
				"SCANNER_DIRECT_OPEN_TOP_N",
				"SCANNER_DIRECT_OPEN_MAX_PER_DIRECTION",
				"SCANNER_DIRECT_OPEN_MAX_PER_CLUSTER",
				"SCANNER_DIRECT_OPEN_S_POSITION_PERCENT",
				"SCANNER_DIRECT_OPEN_A_POSITION_PERCENT",
				"SCANNER_DIRECT_OPEN_WAIT_POSITION_PERCENT",
				"SCANNER_SHORT_CYCLE_FREQUENCY_ENABLED",
				"SCANNER_SHORT_CYCLE_LLM_FALLBACK_ENABLED",
				"SCANNER_SHORT_CYCLE_FREQUENCY_MODE",
				"SCANNER_LOW_LIQUIDITY_MIN_GRADE",
				"SCANNER_SHORT_CYCLE_SCALP_COOLDOWN_MS",
				"SCANNER_SHORT_CYCLE_SHORT_TERM_COOLDOWN_MS",
				"SCANNER_SHORT_CYCLE_RATE_LIMIT_PER_MINUTE",
				"SCANNER_SHORT_CYCLE_LOSS_WINDOW_MINUTES",
				"SCANNER_SHORT_CYCLE_MAX_RECENT_LOSSES",
				"SCANNER_SHORT_CYCLE_LOSS_PAUSE_MINUTES",
				"SCANNER_SCALP_QUANT_ENABLED",
				"SCANNER_SCALP_QUANT_EXECUTION_MODE",
				"SCANNER_SCALP_QUANT_MIN_SCORE",
				"SCANNER_SCALP_QUANT_COOLDOWN_MS",
				"SCANNER_SCALP_QUANT_MAX_PER_MINUTE",
				"SCANNER_SCALP_QUANT_TOP_N",
				"SCANNER_SCALP_QUANT_RANKING_WINDOW_MS",
				"SCANNER_SCALP_QUANT_LLM_FALLBACK_ENABLED",
				"SCANNER_SCALP_QUANT_AGGRESSIVE_DIRECT_ENABLED",
				"SCANNER_SCALP_QUANT_SHORT_BACKOFF_MS",
				"SCANNER_SCALP_BOOTSTRAP_MAX_OPENED_TRADES",
				"SCANNER_SCALP_MIN_EDGE_BPS",
				"SCANNER_SCALP_MAX_SPREAD_BPS",
				"SCANNER_SCALP_MIN_DEPTH_10BPS_USDT",
				"SCANNER_SCALP_FUNDING_BLACKOUT_MINUTES",
				"SCANNER_SCALP_MAX_PAYING_FUNDING_RATE",
				"SCANNER_SCALP_STRATEGY_FAMILIES",
				"SCANNER_SCALP_RISK_MAX_LEVERAGE",
				"SCANNER_SCALP_RISK_MAX_POSITION_PERCENT",
				"SCANNER_SCALP_RISK_STOP_LOSS_PCT",
				"SCANNER_SCALP_RISK_TAKE_PROFIT_PCT",
				"SCANNER_SCALP_RISK_MAX_CONSECUTIVE_LOSSES",
				"SCANNER_SCALP_RISK_LOSS_PAUSE_MINUTES",
				"SCANNER_SCALP_RISK_MAX_DAILY_LOSS_USDT",
				"SCANNER_POSITION_CYCLE_LLM_MIN_GRADE",
				"SCANNER_POSITION_CYCLE_LLM_MIN_SCORE",
				"SCANNER_POSITION_CYCLE_LLM_MAX_PER_HOUR",
				...SCALP_OPTIMIZATION_RUNTIME_KEYS,
				"SCANNER_GATE_EVENT_RETENTION_ROWS",
				"SCANNER_SIGNAL_ATTRIBUTION_RETENTION_ROWS",
				"SCANNER_DECISION_SYMBOL_SCOPE_ENABLED",
				"MARKET_GATE_PROFILE_MODE",
				"TESTNET_GATE_RELAXED",
				"TESTNET_DEPTH_MULTIPLIER_CAP",
				"TESTNET_REALTIME_VOLUME_RATIO_CAP",
				"SCANNER_TIERED_MIN_VOLUME_BY_TIER",
				"SCANNER_TIERED_MAX_SPREAD_BY_TIER",
				"SCANNER_TESTNET_TIERED_MIN_VOLUME",
				"SCANNER_TESTNET_TIERED_MAX_SPREAD_PCT",
				"SMALL_SYMBOL_DIRECT_OPEN_MAX_POSITION_PERCENT",
				"SMALL_SYMBOL_DIRECT_OPEN_MAX_LEVERAGE",
				"MEDIUM_SYMBOL_DIRECT_OPEN_MAX_POSITION_PERCENT",
				"MEDIUM_SYMBOL_DIRECT_OPEN_MAX_LEVERAGE",
				"ENABLE_IDLE_TRIAL_OVERRIDE",
				"IDLE_TRIAL_MAX_SPREAD",
				"IDLE_TRIAL_IMBALANCE_TOLERANCE",
				"IDLE_TRIAL_DIRECTIONAL_BIAS",
				"PROBE_IN_CHOP_ENABLED",
				"PROBE_IN_CHOP_SCORE_MIN",
				"PROBE_IN_CHOP_VOL_RATIO_MIN",
				"PROBE_IN_CHOP_CAP_PERCENT",
				"PROBE_IN_CHOP_MAX_LEVERAGE",
				"OPEN_SLIPPAGE_WARN_PERCENT",
				"OPEN_SLIPPAGE_ROLLBACK_PERCENT",
				// 中文注释：横盘高分条件放行参数
				"CHOP_HIGH_SCORE_ENABLED",
				"CHOP_HIGH_SCORE_MIN",
				"CHOP_HIGH_SCORE_CAP_PERCENT",
				"CHOP_HIGH_SCORE_MAX_LEVERAGE",
				// 监控保护（代码级）
				"GLOBAL_RISK_OVERRIDE_ENABLED",
				"GLOBAL_STOP_LOSS_LOW",
				"GLOBAL_STOP_LOSS_MID",
				"GLOBAL_STOP_LOSS_HIGH",
				"GLOBAL_TRAILING_STOP_L1_TRIGGER",
				"GLOBAL_TRAILING_STOP_L1_STOP_AT",
				"GLOBAL_TRAILING_STOP_L2_TRIGGER",
				"GLOBAL_TRAILING_STOP_L2_STOP_AT",
				"GLOBAL_TRAILING_STOP_L3_TRIGGER",
				"GLOBAL_TRAILING_STOP_L3_STOP_AT",
				"GLOBAL_PARTIAL_PROFIT_S1_TRIGGER",
				"GLOBAL_PARTIAL_PROFIT_S1_CLOSE_PCT",
				"GLOBAL_PARTIAL_PROFIT_S2_TRIGGER",
				"GLOBAL_PARTIAL_PROFIT_S2_CLOSE_PCT",
				"GLOBAL_PARTIAL_PROFIT_S3_TRIGGER",
				"GLOBAL_PARTIAL_PROFIT_S3_CLOSE_PCT",
				"AI_RISK_TOOL_GUARD_ENABLED",
				"AI_RISK_TOOL_MAX_STOP_LOSS_WIDEN_PERCENT",
				"AI_RISK_TOOL_MAX_TRAILING_STOP_LOOSEN_PERCENT",
				"AI_RISK_TOOL_MIN_PARTIAL_CLOSE_PERCENT",
				"TRAILING_CONFIRMATION_CHECKS",
				"STOPLOSS_CONFIRMATION_CHECKS",
				"PRICE_STOP_CONFIRMATION_CHECKS",
				"STOPLOSS_STATUS_LOG_EVERY",
				"PARTIAL_PROFIT_CONFIRMATION_CHECKS",
				"TRAILING_PEAK_HOLD_MS",
				"MIN_PROFIT_FLOOR_PERCENT",
				"STOPLOSS_PROFIT_AWARE_FLOOR_PERCENT",
				"STOPLOSS_CONFIRMATION_WINDOW_MS",
				"STOPLOSS_MEDIUM_PROFIT_ATR_MULTIPLE",
				"STOPLOSS_LONG_PROFIT_ATR_MULTIPLE",
				"STOPLOSS_MEDIUM_PROFIT_MIN_BUFFER_PRICE_PERCENT",
				"STOPLOSS_LONG_PROFIT_MIN_BUFFER_PRICE_PERCENT",
				"STOPLOSS_MEDIUM_PROFIT_MIN_AGE_MS",
				"STOPLOSS_LONG_PROFIT_MIN_AGE_MS",
				// 最小持仓时长保护
				"MIN_HOLD_MS_PARTIAL",
				"MIN_HOLD_MS_TRAILING",
				"MIN_HOLD_MS_STOPLOSS",
				"MIN_HOLD_MS_PYRAMID_ADD",
				"MIN_HOLD_MS_DYNAMIC_REDUCE",
				// 持仓时间衰减
				"TIME_DECAY_ENABLED",
				"TIME_DECAY_PER_HOUR",
				"TIME_DECAY_MAX",
				"TIME_DECAY_DISABLE_ON_PROFIT",
				// 资金费率监控
				"FUNDING_RATE_MONITOR_ENABLED",
				"FUNDING_RATE_WARNING_PERCENT",
				"FUNDING_RATE_CRITICAL_PERCENT",
				"FUNDING_RATE_TRIGGER_AI_REVIEW",
				// 回测模拟范围
				"BACKTEST_SIMULATE_PARTIAL_PROFIT",
				"BACKTEST_SIMULATE_TRAILING_STOP",
				"BACKTEST_SIMULATE_STOP_LOSS",
				"BACKTEST_SIMULATE_DYNAMIC_REDUCE",
				"BACKTEST_SIMULATE_PYRAMID_ADD",
			]);

			// 单独处理账户风控键（非 runtime 前缀）
			const accountKeys = new Set([
				"ACCOUNT_STOP_LOSS_USDT",
				"ACCOUNT_TAKE_PROFIT_USDT",
				"ACCOUNT_MAX_LOSS_USDT",
			]);

			for (const key of Object.keys(DASHBOARD_SETTINGS)) allowed.add(key);
			const entries = Object.entries(updates).filter(
				([k]) => allowed.has(k) || accountKeys.has(k),
			);
			if (entries.length === 0)
				return c.json({ success: false, message: "无允许更新的键" }, 400);
			const entryUpdates = Object.fromEntries(entries);
      if (entryUpdates.TRADING_INTERVAL_MINUTES !== undefined) {
        try { tradingIntervalMs(entryUpdates.TRADING_INTERVAL_MINUTES); }
        catch (error) { return c.json({ success: false, message: (error as Error).message }, 400); }
      }
			const dashboardError = validateDashboardSettings(entryUpdates);
			if (dashboardError) return c.json({ success: false, message: dashboardError }, 400);
			const newsCalendarError = validateNewsCalendarSettings(entryUpdates);
			if (newsCalendarError) return c.json({ success: false, message: newsCalendarError }, 400);
			if (entryUpdates.AUTO_RECOVER_RECONCILED_HALT !== undefined && !["true", "false"].includes(String(entryUpdates.AUTO_RECOVER_RECONCILED_HALT)))
				return c.json({ success: false, message: "技术性熔断自动恢复必须为 true 或 false" }, 400);
			const riskValidation = await validateGlobalRiskUpdate(entryUpdates);
			if (riskValidation) return c.json({ success: false, message: riskValidation }, 400);
			const unsafeExchangeKey = await findUnsafeExchangeIdentityChange(entryUpdates);
			if (unsafeExchangeKey) {
				const runningMessage = getAutomationRunningMessage();
				if (runningMessage) {
					return c.json({
						success: false,
						message: `${runningMessage}（变更项：${unsafeExchangeKey}）`,
					}, 409);
				}
			}

			const secretRuntimeKeys = new Set([
				"OPENAI_API_KEY",
				FRED_API_KEY_SETTING,
				"NOTIFICATION_WEBHOOK_URL",
				"NOTIFICATION_WEBHOOK_SECRET",
				"NOTIFICATION_TELEGRAM_BOT_TOKEN",
				"NOTIFICATION_BARK_URL",
				...EXCHANGE_SECRET_RUNTIME_KEYS,
			]);

			for (const [k, vRaw] of entries) {
				const v = EXCHANGE_RUNTIME_KEYS.has(k)
					? normalizeExchangeRuntimeValue(k, vRaw)
					: String(vRaw);
				if (secretRuntimeKeys.has(k) && v.trim() === "") continue;
				const key = accountKeys.has(k)
					? CONFIG_BACKUP_ACCOUNT_KEYS.get(k) || ""
					: `runtime:${k}`;
				await dbClient.execute({
					sql: `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)`,
					args: [key, v, nowIso],
				});
			}
			invalidateRuntimeConfigCache(entries.map(([k]) => k));
			const { clearRuntimeConfigOverrides: clearDashboardOverrides } = await import("../utils/runtimeConfig");
			clearDashboardOverrides(entries.map(([key]) => key).filter(key => key in DASHBOARD_SETTINGS || SWING_STOP_CONFIG_KEYS.includes(key)));
			if (entryUpdates.AUTO_RECOVER_RECONCILED_HALT !== undefined) {
				const { clearRuntimeConfigOverrides } = await import("../utils/runtimeConfig");
				clearRuntimeConfigOverrides(["AUTO_RECOVER_RECONCILED_HALT"]);
			}
			const exchangeUpdates: Record<string, string> = {};
			for (const [k, v] of entries) {
				if (!EXCHANGE_RUNTIME_KEYS.has(k)) continue;
				if (EXCHANGE_SECRET_RUNTIME_KEYS.has(k) && String(v).trim() === "") continue;
				exchangeUpdates[k] = normalizeExchangeRuntimeValue(k, v);
			}
			if (Object.keys(exchangeUpdates).length > 0) {
				applyExchangeRuntimeEnv(exchangeUpdates);
				setRuntimeConfigOverrides(exchangeUpdates);
			}
			const newsInsightUpdates: Record<string, string> = {};
			for (const [k, v] of entries) {
				if (!NEWS_INSIGHT_RUNTIME_KEYS.includes(k as any) && k !== FRED_API_KEY_SETTING) continue;
				if (k === FRED_API_KEY_SETTING && String(v).trim() === "") continue;
				const normalized = k === FRED_API_KEY_SETTING ? String(v).trim() : String(v);
				newsInsightUpdates[k] = normalized;
				process.env[k] = normalized;
			}
			if (Object.keys(newsInsightUpdates).length > 0) {
				setRuntimeConfigOverrides(newsInsightUpdates);
				invalidateMacroCalendarCache();
				await restartNewsInsightScheduler();
			}
			const scalpOptimizationUpdates: Record<string, string> = {};
			for (const [k, v] of entries) {
				if (!SCALP_OPTIMIZATION_RUNTIME_KEYS.includes(k as any)) continue;
				scalpOptimizationUpdates[k] = String(v);
				process.env[k] = String(v);
			}
			if (Object.keys(scalpOptimizationUpdates).length > 0) {
				setRuntimeConfigOverrides(scalpOptimizationUpdates);
				await restartScalpQuantOptimizationScheduler();
			}
			const loopsEntry = entries.find(([k]) => k === "TRADING_LOOPS_ENABLED");
			if (loopsEntry) {
				const enabled = isTradingLoopsEnabledValue(loopsEntry[1]);
				process.env.TRADING_LOOPS_ENABLED = String(loopsEntry[1]);
				setRuntimeConfigOverrides({ TRADING_LOOPS_ENABLED: String(loopsEntry[1]) });
				if (!enabled) {
					await stopAutomatedTradingLoops("自动交易循环总开关已保存为关闭");
				}
			}

			return c.json({ success: true });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	/**
	 * 应用运行配置（登录后触发）
	 * 中文注释：尽可能在运行时生效（Phase1：交易间隔/账户风控线/策略）
	 */
	app.post("/api/config/apply", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json();
			const cfg = body?.config || body || {};
      if (cfg.TRADING_INTERVAL_MINUTES !== undefined) {
        try { tradingIntervalMs(cfg.TRADING_INTERVAL_MINUTES); }
        catch (error) { return c.json({ success: false, message: (error as Error).message }, 400); }
      }
			const dashboardError = validateDashboardSettings(cfg);
			if (dashboardError) return c.json({ success: false, message: dashboardError }, 400);
			const newsCalendarError = validateNewsCalendarSettings(cfg);
			if (newsCalendarError) return c.json({ success: false, message: newsCalendarError }, 400);
			const riskValidation = await validateGlobalRiskUpdate(cfg);
			if (cfg.AUTO_RECOVER_RECONCILED_HALT !== undefined && !["true", "false"].includes(String(cfg.AUTO_RECOVER_RECONCILED_HALT)))
				return c.json({ success: false, message: "技术性熔断自动恢复必须为 true 或 false" }, 400);
			if (riskValidation) return c.json({ success: false, message: riskValidation }, 400);
			const unsafeExchangeKey = await findUnsafeExchangeIdentityChange(cfg);
			if (unsafeExchangeKey) {
				const runningMessage = getAutomationRunningMessage();
				if (runningMessage) {
					return c.json({
						success: false,
						message: `${runningMessage}（变更项：${unsafeExchangeKey}）`,
					}, 409);
				}
			}

			if (cfg.TRADING_LOOPS_ENABLED !== undefined) {
				process.env.TRADING_LOOPS_ENABLED = String(cfg.TRADING_LOOPS_ENABLED);
			}

			// 交易间隔
			if (cfg.TRADING_INTERVAL_MINUTES !== undefined) {
				const m = Number.parseInt(String(cfg.TRADING_INTERVAL_MINUTES));
				if (Number.isFinite(m) && m > 0) await updateTradingInterval(m);
			}

			// 账户风控线
			if (
				cfg.ACCOUNT_STOP_LOSS_USDT !== undefined ||
				cfg.ACCOUNT_TAKE_PROFIT_USDT !== undefined ||
				cfg.ACCOUNT_MAX_LOSS_USDT !== undefined
			) {
				const readAccountNumber = async (key: string, fallback: number) => {
					const result = await dbClient.execute({
						sql: "SELECT value FROM system_config WHERE key = ?",
						args: [key],
					});
					const value = Number.parseFloat(String(result.rows[0]?.value ?? fallback));
					return Number.isFinite(value) ? value : fallback;
				};
				const sl =
					cfg.ACCOUNT_STOP_LOSS_USDT !== undefined
						? Number.parseFloat(String(cfg.ACCOUNT_STOP_LOSS_USDT))
						: await readAccountNumber(
								"account_stop_loss_usdt",
								Number.parseFloat(process.env.ACCOUNT_STOP_LOSS_USDT || "50"),
							);
				const tp =
					cfg.ACCOUNT_TAKE_PROFIT_USDT !== undefined
						? Number.parseFloat(String(cfg.ACCOUNT_TAKE_PROFIT_USDT))
						: await readAccountNumber(
								"account_take_profit_usdt",
								Number.parseFloat(process.env.ACCOUNT_TAKE_PROFIT_USDT || "10000"),
							);
				const ml =
					cfg.ACCOUNT_MAX_LOSS_USDT !== undefined
						? Number.parseFloat(String(cfg.ACCOUNT_MAX_LOSS_USDT))
						: await readAccountNumber(
								"account_max_loss_usdt",
								Number.parseFloat(process.env.ACCOUNT_MAX_LOSS_USDT || "0"),
							);
				await updateAccountRiskThresholds(sl, tp, ml);
			}

			// 策略切换（直接更新 env，后续读取将使用新值）
			if (
				cfg.TRADING_STRATEGY !== undefined &&
				typeof cfg.TRADING_STRATEGY === "string"
			) {
				process.env.TRADING_STRATEGY = cfg.TRADING_STRATEGY;
				logger.info(`策略切换为 ${cfg.TRADING_STRATEGY}`);
			}

			// 信号参数运行时应用（优先应用覆盖，随后刷新以确保一致）
			if (cfg.AI_MODEL_NAME !== undefined && typeof cfg.AI_MODEL_NAME === "string") {
				process.env.AI_MODEL_NAME = cfg.AI_MODEL_NAME;
			}
			if (cfg.OPENAI_BASE_URL !== undefined && typeof cfg.OPENAI_BASE_URL === "string") {
				process.env.OPENAI_BASE_URL = cfg.OPENAI_BASE_URL;
			}
			if (
				cfg.OPENAI_API_KEY !== undefined &&
				typeof cfg.OPENAI_API_KEY === "string" &&
				cfg.OPENAI_API_KEY.trim() !== ""
			) {
				process.env.OPENAI_API_KEY = cfg.OPENAI_API_KEY.trim();
			}
			const exchangeRuntimeKeys = Array.from(EXCHANGE_RUNTIME_KEYS);
			const exchangeRuntimeUpdates: Record<string, unknown> = {};
			for (const key of exchangeRuntimeKeys) {
				if (cfg[key] === undefined) continue;
				if (EXCHANGE_SECRET_RUNTIME_KEYS.has(key) && String(cfg[key]).trim() === "") continue;
				exchangeRuntimeUpdates[key] = cfg[key];
			}
			applyExchangeRuntimeEnv(exchangeRuntimeUpdates);

			const notificationKeys = [
				"NOTIFICATION_ENABLED",
				"NOTIFICATION_MIN_LEVEL",
				"NOTIFICATION_WEBHOOK_URL",
				"NOTIFICATION_WEBHOOK_SECRET",
				"NOTIFICATION_TELEGRAM_BOT_TOKEN",
				"NOTIFICATION_TELEGRAM_CHAT_ID",
				"TELEGRAM_COMMANDS_ENABLED",
				"TELEGRAM_COMMANDS_POLL_INTERVAL_MS",
				"NOTIFICATION_BARK_URL",
			];
			for (const k of notificationKeys) {
				if (cfg[k] !== undefined && String(cfg[k]).trim() !== "") process.env[k] = String(cfg[k]);
			}

			const riskRuntimeKeys = [
				"AUTO_RECOVER_RECONCILED_HALT",
				"MAX_POSITIONS",
				"MAX_LEVERAGE",
				"MAX_HOLDING_HOURS",
				"EXTREME_STOP_LOSS_PERCENT",
				"ACCOUNT_DRAWDOWN_WARNING_PERCENT",
				"ACCOUNT_DRAWDOWN_NO_NEW_POSITION_PERCENT",
				"ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT",
				"RECENT_CLOSE_COOLDOWN_MINUTES",
				"POSITION_CYCLE_SAME_SIDE_MARGIN_CAP_PERCENT",
				"POSITION_CYCLE_HEDGE_MARGIN_CAP_PERCENT",
				"POSITION_CYCLE_SHORT_AGAINST_LONG_HEDGE_MARGIN_CAP_PERCENT",
				"POSITION_CYCLE_MIN_MARGIN_USDT",
				"POSITION_CYCLE_REQUIRE_HEDGE_INTENT",
				"POSITION_CYCLE_TRANSITION_SOURCE_REDUCE_PERCENT",
			];
			for (const k of riskRuntimeKeys) {
				if (cfg[k] !== undefined) process.env[k] = String(cfg[k]);
			}
			if (cfg.MAX_POSITIONS !== undefined) {
				const v = Number.parseInt(String(cfg.MAX_POSITIONS), 10);
				if (Number.isFinite(v) && v > 0) (RISK_PARAMS as any).MAX_POSITIONS = v;
			}
			if (cfg.MAX_LEVERAGE !== undefined) {
				const v = Number.parseInt(String(cfg.MAX_LEVERAGE), 10);
				if (Number.isFinite(v) && v > 0) (RISK_PARAMS as any).MAX_LEVERAGE = v;
			}
			if (cfg.MAX_HOLDING_HOURS !== undefined) {
				const v = Number.parseInt(String(cfg.MAX_HOLDING_HOURS), 10);
				if (Number.isFinite(v) && v > 0)
					(RISK_PARAMS as any).MAX_HOLDING_HOURS = v;
			}
			if (cfg.EXTREME_STOP_LOSS_PERCENT !== undefined) {
				const v = Number.parseInt(String(cfg.EXTREME_STOP_LOSS_PERCENT), 10);
				if (Number.isFinite(v))
					(RISK_PARAMS as any).EXTREME_STOP_LOSS_PERCENT = v;
			}
			if (cfg.ACCOUNT_DRAWDOWN_WARNING_PERCENT !== undefined) {
				const v = Number.parseFloat(String(cfg.ACCOUNT_DRAWDOWN_WARNING_PERCENT));
				if (Number.isFinite(v) && v >= 0)
					(RISK_PARAMS as any).ACCOUNT_DRAWDOWN_WARNING_PERCENT = v;
			}
			if (cfg.ACCOUNT_DRAWDOWN_NO_NEW_POSITION_PERCENT !== undefined) {
				const v = Number.parseFloat(String(cfg.ACCOUNT_DRAWDOWN_NO_NEW_POSITION_PERCENT));
				if (Number.isFinite(v) && v >= 0)
					(RISK_PARAMS as any).ACCOUNT_DRAWDOWN_NO_NEW_POSITION_PERCENT = v;
			}
			if (cfg.ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT !== undefined) {
				const v = Number.parseFloat(String(cfg.ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT));
				if (Number.isFinite(v) && v >= 0)
					(RISK_PARAMS as any).ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT = v;
			}

			setRuntimeConfigOverrides(Object.fromEntries(Object.entries(cfg).filter(([key]) => key in DASHBOARD_SETTINGS)));
			try {
				applySignalRuntimeOverrides(cfg);
			} catch {}
			try {
				await refreshRuntimeSignalConfig(true);
			} catch {}

			// 入场硬门槛参数：更新环境变量以便执行开仓工具时读取最新阈值
			const gateKeys = [
				"AI_MAX_OUTPUT_TOKENS",
				"AI_MAX_STEPS",
				"AI_TEMPERATURE",
				"AI_TOOL_AUDIT_MAX_CHARS",
				"AI_DECISION_TIMEOUT_SECONDS",
				"LLM_HISTORY_DECISIONS_LIMIT",
				"LLM_HISTORY_DECISION_MAX_CHARS",
				"LLM_HISTORY_INCLUDE_TOOL_SUMMARY",
				"LLM_SUB_AGENT_CONTEXT_MODE",
				"LLM_SUB_AGENT_CONTEXT_MAX_CHARS",
				...NEWS_INSIGHT_RUNTIME_KEYS,
				"ENABLE_REGIME_GATE",
				"REGIME_SCORE_THRESHOLD",
				"OPEN_MAX_SPREAD",
				"EXECUTION_MARKET_GATE_ENABLED",
				"EXECUTION_CHOP_ADX_BLOCK_BELOW",
				"EXECUTION_BREAKOUT_MIN_REALTIME_VOLUME_RATIO",
				"EXECUTION_SHORT_RSI7_FLOOR",
				"EXECUTION_LONG_RSI7_CEILING",
				"EXECUTION_MARKET_GATE_RETRY_MINUTES",
				"OPEN_LIQUIDITY_DEPTH_MULTIPLIER",
				"SCANNER_DIRECT_OPEN_DEPTH_MULTIPLIER",
				"SCANNER_DIRECT_OPEN_ENABLED",
				"SCANNER_DIRECT_OPEN_MIN_GRADE",
				"SCANNER_DIRECT_OPEN_REQUIRE_DIRECTION",
				"SCANNER_DIRECT_OPEN_USE_ENTRY_WINDOW",
				"SCANNER_DIRECT_OPEN_MAX_LEVERAGE",
				"SCANNER_DIRECT_OPEN_MAX_POSITION_PERCENT",
				"SCANNER_DIRECT_OPEN_COOLDOWN_MS",
				"SCANNER_DIRECT_OPEN_RATE_LIMIT_PER_MINUTE",
				"SCANNER_DIRECT_OPEN_RANKING_ENABLED",
				"SCANNER_DIRECT_OPEN_RANKING_WINDOW_MS",
				"SCANNER_DIRECT_OPEN_TOP_N",
				"SCANNER_DIRECT_OPEN_MAX_PER_DIRECTION",
				"SCANNER_DIRECT_OPEN_MAX_PER_CLUSTER",
				"SCANNER_DIRECT_OPEN_S_POSITION_PERCENT",
				"SCANNER_DIRECT_OPEN_A_POSITION_PERCENT",
				"SCANNER_DIRECT_OPEN_WAIT_POSITION_PERCENT",
				"SCANNER_SHORT_CYCLE_FREQUENCY_ENABLED",
				"SCANNER_SHORT_CYCLE_LLM_FALLBACK_ENABLED",
				"SCANNER_SHORT_CYCLE_FREQUENCY_MODE",
				"SCANNER_LOW_LIQUIDITY_MIN_GRADE",
				"SCANNER_SHORT_CYCLE_SCALP_COOLDOWN_MS",
				"SCANNER_SHORT_CYCLE_SHORT_TERM_COOLDOWN_MS",
				"SCANNER_SHORT_CYCLE_RATE_LIMIT_PER_MINUTE",
				"SCANNER_SHORT_CYCLE_LOSS_WINDOW_MINUTES",
				"SCANNER_SHORT_CYCLE_MAX_RECENT_LOSSES",
				"SCANNER_SHORT_CYCLE_LOSS_PAUSE_MINUTES",
				"SCANNER_SCALP_QUANT_ENABLED",
				"SCANNER_SCALP_QUANT_EXECUTION_MODE",
				"SCANNER_SCALP_QUANT_MIN_SCORE",
				"SCANNER_SCALP_QUANT_COOLDOWN_MS",
				"SCANNER_SCALP_QUANT_MAX_PER_MINUTE",
				"SCANNER_SCALP_QUANT_TOP_N",
				"SCANNER_SCALP_QUANT_RANKING_WINDOW_MS",
				"SCANNER_SCALP_QUANT_LLM_FALLBACK_ENABLED",
				"SCANNER_SCALP_QUANT_AGGRESSIVE_DIRECT_ENABLED",
				"SCANNER_SCALP_QUANT_SHORT_BACKOFF_MS",
				"SCANNER_SCALP_BOOTSTRAP_MAX_OPENED_TRADES",
				"SCANNER_SCALP_MIN_EDGE_BPS",
				"SCANNER_SCALP_MAX_SPREAD_BPS",
				"SCANNER_SCALP_MIN_DEPTH_10BPS_USDT",
				"SCANNER_SCALP_FUNDING_BLACKOUT_MINUTES",
				"SCANNER_SCALP_MAX_PAYING_FUNDING_RATE",
				"SCANNER_SCALP_STRATEGY_FAMILIES",
				"SCANNER_SCALP_RISK_MAX_LEVERAGE",
				"SCANNER_SCALP_RISK_MAX_POSITION_PERCENT",
				"SCANNER_SCALP_RISK_STOP_LOSS_PCT",
				"SCANNER_SCALP_RISK_TAKE_PROFIT_PCT",
				"SCANNER_SCALP_RISK_MAX_CONSECUTIVE_LOSSES",
				"SCANNER_SCALP_RISK_LOSS_PAUSE_MINUTES",
				"SCANNER_SCALP_RISK_MAX_DAILY_LOSS_USDT",
				"SCANNER_POSITION_CYCLE_LLM_MIN_GRADE",
				"SCANNER_POSITION_CYCLE_LLM_MIN_SCORE",
				"SCANNER_POSITION_CYCLE_LLM_MAX_PER_HOUR",
				...SCALP_OPTIMIZATION_RUNTIME_KEYS,
				"SCANNER_GATE_EVENT_RETENTION_ROWS",
				"SCANNER_SIGNAL_ATTRIBUTION_RETENTION_ROWS",
				"SCANNER_DECISION_SYMBOL_SCOPE_ENABLED",
				"MARKET_GATE_PROFILE_MODE",
				"TESTNET_GATE_RELAXED",
				"TESTNET_DEPTH_MULTIPLIER_CAP",
				"TESTNET_REALTIME_VOLUME_RATIO_CAP",
				"SCANNER_TIERED_MIN_VOLUME_BY_TIER",
				"SCANNER_TIERED_MAX_SPREAD_BY_TIER",
				"SCANNER_TESTNET_TIERED_MIN_VOLUME",
				"SCANNER_TESTNET_TIERED_MAX_SPREAD_PCT",
				"SMALL_SYMBOL_DIRECT_OPEN_MAX_POSITION_PERCENT",
				"SMALL_SYMBOL_DIRECT_OPEN_MAX_LEVERAGE",
				"MEDIUM_SYMBOL_DIRECT_OPEN_MAX_POSITION_PERCENT",
				"MEDIUM_SYMBOL_DIRECT_OPEN_MAX_LEVERAGE",
				"ENABLE_IDLE_TRIAL_OVERRIDE",
				"IDLE_TRIAL_MAX_SPREAD",
				"IDLE_TRIAL_IMBALANCE_TOLERANCE",
				"IDLE_TRIAL_DIRECTIONAL_BIAS",
				"PROBE_IN_CHOP_ENABLED",
				"PROBE_IN_CHOP_SCORE_MIN",
				"PROBE_IN_CHOP_VOL_RATIO_MIN",
				"PROBE_IN_CHOP_CAP_PERCENT",
				"PROBE_IN_CHOP_MAX_LEVERAGE",
				"OPEN_SLIPPAGE_WARN_PERCENT",
				"OPEN_SLIPPAGE_ROLLBACK_PERCENT",
				// 中文注释：横盘高分条件放行参数
				"CHOP_HIGH_SCORE_ENABLED",
				"CHOP_HIGH_SCORE_MIN",
				"CHOP_HIGH_SCORE_CAP_PERCENT",
				"CHOP_HIGH_SCORE_MAX_LEVERAGE",
				"GLOBAL_TRAILING_STOP_L1_TRIGGER",
				"GLOBAL_TRAILING_STOP_L1_STOP_AT",
				"GLOBAL_TRAILING_STOP_L2_TRIGGER",
				"GLOBAL_TRAILING_STOP_L2_STOP_AT",
				"GLOBAL_TRAILING_STOP_L3_TRIGGER",
				"GLOBAL_TRAILING_STOP_L3_STOP_AT",
				"GLOBAL_PARTIAL_PROFIT_S1_TRIGGER",
				"GLOBAL_PARTIAL_PROFIT_S1_CLOSE_PCT",
				"GLOBAL_PARTIAL_PROFIT_S2_TRIGGER",
				"GLOBAL_PARTIAL_PROFIT_S2_CLOSE_PCT",
				"GLOBAL_PARTIAL_PROFIT_S3_TRIGGER",
				"GLOBAL_PARTIAL_PROFIT_S3_CLOSE_PCT",
				"AI_RISK_TOOL_GUARD_ENABLED",
				"AI_RISK_TOOL_MAX_STOP_LOSS_WIDEN_PERCENT",
				"AI_RISK_TOOL_MAX_TRAILING_STOP_LOOSEN_PERCENT",
				"AI_RISK_TOOL_MIN_PARTIAL_CLOSE_PERCENT",
				"PRICE_STOP_CONFIRMATION_CHECKS",
				// 中文注释：回测模拟开关进入运行时覆盖，供智能回测读取最新配置
				"BACKTEST_SIMULATE_PARTIAL_PROFIT",
				"BACKTEST_SIMULATE_TRAILING_STOP",
				"BACKTEST_SIMULATE_STOP_LOSS",
				"BACKTEST_SIMULATE_DYNAMIC_REDUCE",
				"BACKTEST_SIMULATE_PYRAMID_ADD",
			];
			const gateRuntimeOverrides: Record<string, unknown> = {};
			for (const k of gateKeys) {
				if (cfg[k] !== undefined) {
					process.env[k] = String(cfg[k]);
					gateRuntimeOverrides[k] = cfg[k];
				}
			}
			if (Object.keys(gateRuntimeOverrides).length > 0) {
				setRuntimeConfigOverrides(gateRuntimeOverrides);
			}
			const tokenizedEquityRuntimeKeys = [
				"TOKENIZED_EQUITY_ENABLED",
				"TOKENIZED_EQUITY_PROVIDER",
				"TOKENIZED_EQUITY_MODE",
				"TOKENIZED_EQUITY_LIVE_ENABLED",
				"TOKENIZED_EQUITY_DERIVATIVES_ENABLED",
				"TOKENIZED_EQUITY_MAX_SYMBOL_EXPOSURE_PCT",
				"TOKENIZED_EQUITY_MAX_TOTAL_EXPOSURE_PCT",
				"TOKENIZED_EQUITY_PROOF_MAX_AGE_HOURS",
				"TOKENIZED_EQUITY_MAX_PRICE_DEVIATION_PCT",
				"TOKENIZED_EQUITY_WATCHLIST",
				"TOKENIZED_EQUITY_SYNC_ENABLED",
				"TOKENIZED_EQUITY_SYNC_INTERVAL_MS",
				"TOKENIZED_EQUITY_REFERENCE_PROVIDER",
				"TOKENIZED_EQUITY_REFERENCE_MAX_AGE_MINUTES",
				"TOKENIZED_EQUITY_AUTO_PAPER_ENABLED",
				"TOKENIZED_EQUITY_AUTO_MIN_GRADE",
				"TOKENIZED_EQUITY_AUTO_POSITION_PCT",
				"TOKENIZED_EQUITY_AUTO_MAX_ORDER_USDT",
				"TOKENIZED_EQUITY_AUTO_COOLDOWN_MINUTES",
				"TOKENIZED_EQUITY_REBALANCE_ENABLED",
				"TOKENIZED_EQUITY_TARGET_WEIGHTS_JSON",
				"TOKENIZED_EQUITY_REBALANCE_DRIFT_PCT",
				"TOKENIZED_EQUITY_REBALANCE_MIN_TRADE_USDT",
				"TOKENIZED_EQUITY_REBALANCE_MAX_SUGGESTION_USDT",
				"TOKENIZED_EQUITY_REBALANCE_MODE",
				"TOKENIZED_EQUITY_EXIT_SUGGESTIONS_ENABLED",
				"TOKENIZED_EQUITY_EXIT_TAKE_PROFIT_PCT",
				"TOKENIZED_EQUITY_EXIT_STOP_LOSS_PCT",
				"TOKENIZED_EQUITY_EXIT_MAX_HOLD_HOURS",
				"TOKENIZED_EQUITY_EXIT_MAX_PRICE_DEVIATION_PCT",
				"XSTOCKS_API_BASE_URL",
			];
			for (const k of tokenizedEquityRuntimeKeys) {
				if (cfg[k] !== undefined) process.env[k] = String(cfg[k]);
			}
			if (tokenizedEquityRuntimeKeys.some((k) => cfg[k] !== undefined)) {
				restartTokenizedEquityDataSync();
			}
			const secretRuntimeKeys = new Set([
				"OPENAI_API_KEY",
				FRED_API_KEY_SETTING,
				"NOTIFICATION_WEBHOOK_URL",
				"NOTIFICATION_WEBHOOK_SECRET",
				"NOTIFICATION_TELEGRAM_BOT_TOKEN",
				"NOTIFICATION_BARK_URL",
				...EXCHANGE_SECRET_RUNTIME_KEYS,
			]);
			const runtimeOverrides: Record<string, unknown> = {};
			for (const k of [
				"TRADING_LOOPS_ENABLED",
				"TRADING_INTERVAL_MINUTES",
				"TRADING_STRATEGY",
				"TRADING_SYMBOLS",
				"AI_MODEL_NAME",
				"OPENAI_BASE_URL",
				...exchangeRuntimeKeys,
				...notificationKeys,
				...riskRuntimeKeys,
				...gateKeys,
				...tokenizedEquityRuntimeKeys,
                ...SWING_STOP_CONFIG_KEYS,
			]) {
				if (cfg[k] === undefined) continue;
				if (secretRuntimeKeys.has(k) && String(cfg[k]).trim() === "") continue;
				runtimeOverrides[k] = EXCHANGE_RUNTIME_KEYS.has(k)
					? normalizeExchangeRuntimeValue(k, cfg[k])
					: cfg[k];
			}
			if (
				cfg.OPENAI_API_KEY !== undefined &&
				typeof cfg.OPENAI_API_KEY === "string" &&
				cfg.OPENAI_API_KEY.trim() !== ""
			) {
				runtimeOverrides.OPENAI_API_KEY = cfg.OPENAI_API_KEY.trim();
			}
			if (
				cfg.FRED_API_KEY !== undefined &&
				typeof cfg.FRED_API_KEY === "string" &&
				cfg.FRED_API_KEY.trim() !== ""
			) {
				process.env.FRED_API_KEY = cfg.FRED_API_KEY.trim();
				runtimeOverrides.FRED_API_KEY = cfg.FRED_API_KEY.trim();
			}
			setRuntimeConfigOverrides(runtimeOverrides);
			const newsInsightConfigChanged = NEWS_INSIGHT_RUNTIME_KEYS.some((k) => cfg[k] !== undefined) ||
				(typeof cfg.FRED_API_KEY === "string" && cfg.FRED_API_KEY.trim() !== "");
			if (newsInsightConfigChanged) invalidateMacroCalendarCache();
			const scalpOptimizationConfigChanged = SCALP_OPTIMIZATION_RUNTIME_KEYS.some((k) => cfg[k] !== undefined);
			if (cfg.TRADING_LOOPS_ENABLED !== undefined) {
				const enabled = isTradingLoopsEnabledValue(cfg.TRADING_LOOPS_ENABLED);
				if (enabled) {
					deferAutomatedServiceStart(true);
				} else {
					await stopAutomatedTradingLoops("自动交易循环总开关已应用为关闭");
				}
			} else {
				if (newsInsightConfigChanged) await restartNewsInsightScheduler();
				if (scalpOptimizationConfigChanged) await restartScalpQuantOptimizationScheduler();
			}
			// 可选：即使未传入配置，也从数据库刷新一遍，确保与 DB 一致
			try {
				await refreshEntryGateConfigFromDB();
			} catch {}
			// 中文注释：如果更新了交易币种，立即刷新符号白名单缓存（免重启生效）
			if (cfg.TRADING_SYMBOLS !== undefined) {
				try {
					await refreshAllowedSymbols();
				} catch {}
			}

			return c.json({ success: true });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	/**
	 * 本金变动一键联动调参（预览 & 应用）
	 * 中文注释：根据当前实时权益 / 目标本金等比缩放 15m 量化固定金额预算与账户级风控线，
	 * 不改动 V0 策略入场阈值与原生 USDT 入金锚点，且内置防误触熔断守卫。
	 */
	async function readCapitalScalingContext(forceLiveEquity = false) {
		const [quantCfg, revision, accountRows] = await Promise.all([
			loadQuantConfig(),
			quantConfigRevision(quantDb),
			dbClient.execute(
				"SELECT key, value FROM system_config WHERE key IN ('account_stop_loss_usdt','account_take_profit_usdt','account_max_loss_usdt')",
			),
		]);
		const accMap = new Map(accountRows.rows.map((r: any) => [String(r.key), String(r.value)]));
		const numOr = (k: string, envVal: string | undefined, fallback: number) => {
			const v = Number.parseFloat(String(accMap.get(k) ?? envVal ?? fallback));
			return Number.isFinite(v) ? v : fallback;
		};
		const currentAccount = {
			stopLossUsdt: numOr("account_stop_loss_usdt", process.env.ACCOUNT_STOP_LOSS_USDT, 50),
			maxLossUsdt: numOr("account_max_loss_usdt", process.env.ACCOUNT_MAX_LOSS_USDT, 0),
			takeProfitUsdt: numOr("account_take_profit_usdt", process.env.ACCOUNT_TAKE_PROFIT_USDT, 20000),
		};

		let liveEquityUsdt = 0;
		let equitySource: "exchange" | "coordinator" | "history" | "unavailable" = "unavailable";
		const snap = getLatestAccountSnapshot();
		const snapTs = snap?.timestamp ? Date.parse(snap.timestamp) : Number.NaN;
		const snapAgeMs = Number.isFinite(snapTs) ? Date.now() - snapTs : Number.POSITIVE_INFINITY;
		if (!forceLiveEquity && snap && Number.isFinite(snap.totalBalance) && snap.totalBalance > 0 && snapAgeMs <= 90_000) {
			liveEquityUsdt = snap.totalBalance;
			equitySource = "coordinator";
		} else {
			try {
				const acc = await createExchangeClient().getFuturesAccount();
				const total = Number.parseFloat(String(acc?.total ?? "0")) + Number.parseFloat(String(acc?.unrealisedPnl ?? "0"));
				if (Number.isFinite(total) && total > 0) {
					liveEquityUsdt = total;
					equitySource = "exchange";
				}
			} catch {
				// Fallback to cached snapshot or latest account_history
			}
			if (liveEquityUsdt <= 0 && snap && Number.isFinite(snap.totalBalance) && snap.totalBalance > 0) {
				liveEquityUsdt = snap.totalBalance;
				equitySource = "coordinator";
			}
		}
		if (liveEquityUsdt <= 0) {
			try {
				const hist = await dbClient.execute(
					"SELECT total_value, wallet_balance_usdt FROM account_history ORDER BY id DESC LIMIT 1",
				);
				const row = hist.rows[0] as any;
				const val = Number.parseFloat(String(row?.total_value ?? row?.wallet_balance_usdt ?? "0"));
				if (Number.isFinite(val) && val > 0) {
					liveEquityUsdt = val;
					equitySource = "history";
				}
			} catch {}
		}

		return { quantCfg, revision, currentAccount, liveEquityUsdt, equitySource };
	}

	app.get("/api/config/capital-scaling/preview", async (c) => {
		try {
			const { buildCapitalScalingPlan } = await import("../services/capitalScaling");
			const { configuration: readPortfolioConfiguration } = await import("../portfolio/store");
			const refresh = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
			const ctx = await readCapitalScalingContext(refresh);
			const portfolioCfg = await readPortfolioConfiguration(dbClient);
			const qTarget = c.req.query("targetCapitalUsdt");
			const qQuant = c.req.query("includeQuantBudget");
			const qAccount = c.req.query("includeAccountRisk");
			const qPortfolio = c.req.query("includePortfolioBudget");
			const qSlRatio = c.req.query("accountStopLossRatio");
			const qMlPct = c.req.query("accountMaxLossPct");
			const plan = buildCapitalScalingPlan({
				liveEquityUsdt: ctx.liveEquityUsdt,
				targetCapitalUsdt: qTarget !== undefined && qTarget !== "" ? Number(qTarget) : undefined,
				currentQuant: ctx.quantCfg,
				currentAccount: ctx.currentAccount,
				currentPortfolio: portfolioCfg.policy,
				includeQuantBudget: qQuant === undefined ? true : qQuant !== "false" && qQuant !== "0",
				includeAccountRisk: qAccount === undefined ? true : qAccount !== "false" && qAccount !== "0",
				includePortfolioBudget:
					qPortfolio === undefined
						? portfolioCfg.policy.mode !== "legacy"
						: qPortfolio !== "false" && qPortfolio !== "0",
				accountStopLossRatio: qSlRatio !== undefined && qSlRatio !== "" ? Number(qSlRatio) : undefined,
				accountMaxLossPct: qMlPct !== undefined && qMlPct !== "" ? Number(qMlPct) : undefined,
			});
			return c.json({
				success: true,
				equitySource: ctx.equitySource,
				quantRevision: ctx.revision,
				portfolioEpoch: portfolioCfg.epoch,
				plan,
			});
		} catch (error: any) {
			return c.json({ success: false, message: error?.message || "生成本金联动方案失败" }, 500);
		}
	});

	app.post("/api/config/capital-scaling/apply", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const { buildCapitalScalingPlan } = await import("../services/capitalScaling");
			const { configuration: readPortfolioConfiguration, saveConfiguration: savePortfolioConfiguration } = await import("../portfolio/store");
			const body = await c.req.json().catch(() => ({}));
			const ctx = await readCapitalScalingContext(true);
			const portfolioCfg = await readPortfolioConfiguration(dbClient);
			const plan = buildCapitalScalingPlan({
				liveEquityUsdt: ctx.liveEquityUsdt,
				targetCapitalUsdt:
					body?.targetCapitalUsdt !== undefined && body?.targetCapitalUsdt !== ""
						? Number(body.targetCapitalUsdt)
						: undefined,
				currentQuant: ctx.quantCfg,
				currentAccount: ctx.currentAccount,
				currentPortfolio: portfolioCfg.policy,
				includeQuantBudget: body?.includeQuantBudget !== false,
				includeAccountRisk: body?.includeAccountRisk !== false,
				includePortfolioBudget: body?.includePortfolioBudget === true,
				accountStopLossRatio:
					body?.accountStopLossRatio !== undefined && body?.accountStopLossRatio !== ""
						? Number(body.accountStopLossRatio)
						: undefined,
				accountMaxLossPct:
					body?.accountMaxLossPct !== undefined && body?.accountMaxLossPct !== ""
						? Number(body.accountMaxLossPct)
						: undefined,
			});
			if (!plan.canApply) {
				return c.json(
					{
						success: false,
						message: plan.blockReason || "当前方案未通过安全校验",
						plan,
					},
					409,
				);
			}

			let nextQuantRevision = ctx.revision;
			if (plan.includeQuantBudget) {
				const saved = await saveQuantConfigWithRevision(plan.proposedQuant, ctx.revision);
				nextQuantRevision = saved.revision;
			}
			if (plan.includeAccountRisk) {
				await updateAccountRiskThresholds(
					plan.proposedAccount.stopLossUsdt,
					plan.proposedAccount.takeProfitUsdt,
					plan.proposedAccount.maxLossUsdt,
				);
			}
			if (plan.includePortfolioBudget && plan.proposedPortfolio) {
				await savePortfolioConfiguration(dbClient, plan.proposedPortfolio, portfolioCfg.epoch);
			}
			await dbClient.execute({
				sql: "INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)",
				args: [
					"audit:capital_scaling:last",
					JSON.stringify({
						appliedAt: new Date().toISOString(),
						liveEquityUsdt: plan.liveEquityUsdt,
						targetCapitalUsdt: plan.targetCapitalUsdt,
						includeQuantBudget: plan.includeQuantBudget,
						includeAccountRisk: plan.includeAccountRisk,
						changes: plan.changes,
					}),
					new Date().toISOString(),
				],
			});
			logger.info(
				{
					targetCapitalUsdt: plan.targetCapitalUsdt,
					liveEquityUsdt: plan.liveEquityUsdt,
					changedCount: plan.changedCount,
				},
				"本金联动一键调参已应用生效",
			);
			return c.json({
				success: true,
				message: `已按 ${plan.targetCapitalUsdt} USDT 基准完成一键联动更新（共更新 ${plan.changedCount} 项参数）`,
				quantRevision: nextQuantRevision,
				plan,
			});
		} catch (error: any) {
			const status = error instanceof QuantConfigRevisionConflict ? 409 : 400;
			return c.json({ success: false, message: error?.message || "应用本金联动方案失败" }, status);
		}
	});

	/** 快捷设置、配置体检、历史快照回滚与 AI 配置副驾驶（沿用当前主模型） */
	const syncQuickRuntimeEffects = async (immediateUpdates: Record<string, string>) => {
		const riskKeys = [
			"MAX_POSITIONS",
			"MAX_LEVERAGE",
			"ACCOUNT_DRAWDOWN_WARNING_PERCENT",
			"ACCOUNT_DRAWDOWN_NO_NEW_POSITION_PERCENT",
			"ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT",
		];
		for (const key of riskKeys) {
			if (!(key in immediateUpdates)) continue;
			const parsed = Number.parseFloat(immediateUpdates[key]);
			if (Number.isFinite(parsed)) (RISK_PARAMS as any)[key] = parsed;
		}
		if (Object.keys(immediateUpdates).some((k) => k.startsWith("SYMBOL_") || k.startsWith("SCANNER_"))) {
			await refreshEntryGateConfigFromDB().catch(() => {});
		}
	};

	const readConfigCopilotRuntimeContext = async () => {
		const halt = await getAccountHalt(dbClient).catch(() => null);
		let activePositions = 0;
		try {
			const row = (await dbClient.execute("SELECT COUNT(*) AS n FROM positions WHERE ABS(CAST(quantity AS REAL)) > 0")).rows[0];
			activePositions = Number(row?.n ?? 0);
		} catch {}
		let capitalDriftPercent: number | null = null;
		let capitalNeedsAttention = false;
		try {
			const { buildCapitalScalingPlan } = await import("../services/capitalScaling");
			const ctx = await readCapitalScalingContext(false);
			const plan = buildCapitalScalingPlan({
				liveEquityUsdt: ctx.liveEquityUsdt,
				currentQuant: ctx.quantCfg,
				currentAccount: ctx.currentAccount,
			});
			capitalDriftPercent = plan.driftPercent;
			capitalNeedsAttention = plan.needsAttention;
		} catch {}
		let recent7dSummary: {
			totalTrades: number;
			winRatePct: number | null;
			netPnlUsdt: number;
			topBlockedReasons: Array<{ reason: string; count: number }>;
		} = { totalTrades: 0, winRatePct: null, netPnlUsdt: 0, topBlockedReasons: [] };
		try {
			const cutoffIso = new Date(Date.now() - 7 * 86400_000).toISOString();
			const tradeRow = (await dbClient.execute({
				sql: `SELECT COUNT(*) AS total,
				      SUM(CASE WHEN CAST(pnl AS REAL) > 0 THEN 1 ELSE 0 END) AS wins,
				      COALESCE(SUM(CAST(pnl AS REAL)), 0) AS net_pnl
				      FROM trades WHERE type = 'close' AND status = 'filled' AND timestamp >= ?`,
				args: [cutoffIso],
			})).rows[0];
			const totalTrades = Number(tradeRow?.total ?? 0);
			const wins = Number(tradeRow?.wins ?? 0);
			const netPnlUsdt = Number(Number(tradeRow?.net_pnl ?? 0).toFixed(4));
			const blockedRows = (await dbClient.execute({
				sql: `SELECT substr(COALESCE(reason, 'unknown'), 1, 60) AS reason, COUNT(*) AS cnt
				      FROM quant_events WHERE status = 'blocked' AND created_at >= ?
				      GROUP BY substr(COALESCE(reason, 'unknown'), 1, 60) ORDER BY cnt DESC LIMIT 5`,
				args: [cutoffIso],
			})).rows;
			recent7dSummary = {
				totalTrades,
				winRatePct: totalTrades > 0 ? Number(((wins / totalTrades) * 100).toFixed(1)) : null,
				netPnlUsdt,
				topBlockedReasons: blockedRows.map((r) => ({ reason: String(r.reason), count: Number(r.cnt) })),
			};
		} catch {}
		return {
			accountHaltReason: halt?.reason ?? null,
			activePositions,
			capitalDriftPercent,
			capitalNeedsAttention,
			recent7dSummary,
		};
	};

	app.get("/api/config/quick/overview", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const {
				CONFIG_QUICK_APPLY_PHRASE,
				QUICK_COPILOT_FIELDS,
				QUICK_PRESETS,
				listQuickConfigSnapshots,
				readCurrentQuickFieldValues,
				runConfigHealthCheck,
			} = await import("../services/configQuickCopilot");
			const { readRuntimeLlmConfig } = await import("../agents/llmConfig");
			const [values, snapshots, runtimeContext, llmCfg, quantCfg] = await Promise.all([
				readCurrentQuickFieldValues(dbClient),
				listQuickConfigSnapshots(dbClient),
				readConfigCopilotRuntimeContext(),
				readRuntimeLlmConfig().catch(() => ({ apiKey: "", baseUrl: "", modelName: "" })),
				loadQuantConfig().catch(() => null),
			]);
			const findings = await runConfigHealthCheck(dbClient, runtimeContext);
			return c.json({
				success: true,
				confirmPhrase: CONFIG_QUICK_APPLY_PHRASE,
				values,
				featuredFields: QUICK_COPILOT_FIELDS.filter((f) => f.featured),
				presets: QUICK_PRESETS,
				findings,
				snapshots: snapshots.slice(0, 8),
				runtimeContext,
				engines: {
					safetyMode: values.OPERATION_SAFETY_MODE || "normal",
					quant15mExecution: quantCfg?.execution || "paper",
					quant15mEnabled: quantCfg?.mode === "multi",
					midterm4hEnabled: values.MIDTERM_4H_TREND_ENGINE_ENABLED === "true",
					aiLoopMaxPositions: Number(values.AI_LOOP_MAX_POSITIONS ?? 0),
					scannerRunning: Boolean(getMarketScanner().getStats()?.isRunning),
				},
				copilot: {
					modelName: llmCfg.modelName || "未配置",
					configured: Boolean(llmCfg.apiKey),
				},
			});
		} catch (error: any) {
			return c.json({ success: false, message: error?.message || "读取快捷配置概览失败" }, 500);
		}
	});

	app.post("/api/config/quick/preview", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const { QUICK_PRESETS, buildQuickConfigPreview } = await import("../services/configQuickCopilot");
			const body = await c.req.json().catch(() => ({}));
			let updates: Record<string, unknown> = {};
			if (typeof body?.presetId === "string" && body.presetId.trim()) {
				const preset = QUICK_PRESETS.find((p) => p.id === body.presetId.trim());
				if (!preset) return c.json({ success: false, message: "未知快捷预设" }, 404);
				updates = { ...preset.updates };
			} else if (body?.updates && typeof body.updates === "object" && !Array.isArray(body.updates)) {
				updates = body.updates;
			} else {
				return c.json({ success: false, message: "请提供 presetId 或 updates" }, 400);
			}
			const reasons = body?.reasons && typeof body.reasons === "object" ? body.reasons : undefined;
			const preview = await buildQuickConfigPreview(dbClient, updates, reasons, true);
			return c.json({ success: true, preview });
		} catch (error: any) {
			return c.json({ success: false, message: error?.message || "生成配置预览失败" }, 400);
		}
	});

	app.post("/api/config/quick/apply", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const { applyQuickConfigPatch } = await import("../services/configQuickCopilot");
			const body = await c.req.json().catch(() => ({}));
			if (!body?.updates || typeof body.updates !== "object" || Array.isArray(body.updates)) {
				return c.json({ success: false, message: "请提供待应用的配置项" }, 400);
			}
			const allowedSources = new Set(["preset", "health_fix", "quick_control", "copilot"]);
			const source = allowedSources.has(body.source) ? body.source : "quick_control";
			const result = await applyQuickConfigPatch(dbClient, body.updates, {
				source,
				summary: typeof body.summary === "string" && body.summary.trim() ? body.summary.trim() : "快捷配置变更",
				confirmPhrase: typeof body.confirmPhrase === "string" ? body.confirmPhrase : undefined,
				reasons: body?.reasons && typeof body.reasons === "object" ? body.reasons : undefined,
			});
			if (Object.keys(result.immediateUpdates).length > 0) {
				await syncQuickRuntimeEffects(result.immediateUpdates);
			}
			logger.info({ source, changedCount: result.preview.changedCount, snapshotId: result.snapshot?.id }, "快捷配置变更已应用");
			return c.json({
				success: true,
				message: result.preview.changedCount > 0
					? `已应用 ${result.preview.changedCount} 项配置变更${result.preview.restartRequiredCount > 0 ? `（其中 ${result.preview.restartRequiredCount} 项需重启生效）` : "并立即生效"}`
					: "所有参数均与当前值一致，未产生变更",
				preview: result.preview,
				snapshot: result.snapshot,
			});
		} catch (error: any) {
			return c.json({ success: false, message: error?.message || "应用快捷配置失败" }, 400);
		}
	});

	app.post("/api/config/quick/rollback", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const { rollbackQuickConfigSnapshot } = await import("../services/configQuickCopilot");
			const body = await c.req.json().catch(() => ({}));
			const snapshotId = String(body?.snapshotId || "").trim();
			if (!snapshotId) return c.json({ success: false, message: "缺少快照编号" }, 400);
			const result = await rollbackQuickConfigSnapshot(
				dbClient,
				snapshotId,
				typeof body?.confirmPhrase === "string" ? body.confirmPhrase : undefined,
			);
			if (Object.keys(result.immediateUpdates).length > 0) {
				await syncQuickRuntimeEffects(result.immediateUpdates);
			}
			logger.info({ snapshotId, changedCount: result.preview.changedCount }, "快捷配置快照回滚已应用");
			return c.json({
				success: true,
				message: result.preview.changedCount > 0
					? `已回滚 ${result.preview.changedCount} 项配置至变更前状态`
					: "当前配置与快照前值一致，无需回滚",
				preview: result.preview,
				snapshot: result.snapshot,
			});
		} catch (error: any) {
			return c.json({ success: false, message: error?.message || "回滚快照失败" }, 400);
		}
	});

	app.post("/api/config/copilot", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const { runConfigCopilot } = await import("../services/configQuickCopilot");
			const body = await c.req.json().catch(() => ({}));
			const mode = body?.mode === "diagnose" || body?.mode === "locate" ? body.mode : "propose";
			const prompt = typeof body?.prompt === "string" ? body.prompt : "";
			const context = await readConfigCopilotRuntimeContext();
			const result = await runConfigCopilot(dbClient, { mode, prompt, context });
			return c.json({ success: true, result });
		} catch (error: any) {
			return c.json({ success: false, message: error?.message || "AI 配置副驾驶请求失败" }, 400);
		}
	});

	/**
	 * 动态仓位调整配置（金字塔加仓 / 主动减仓）
	 * - GET: 读取（优先system_config，其次env，最后默认）
	 * - POST: 保存到system_config（需要认证）
	 * - POST /apply: 刷新运行时缓存；执行与重启均直接读取已保存配置
	 */
	app.get("/api/config/dynamic-position", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);
			const res = await dbClient.execute({
				sql: "SELECT key, value FROM system_config WHERE key LIKE 'runtime:%'",
				args: [],
			});
			const kv = new Map<string, string>();
			for (const row of res.rows) kv.set((row as any).key, (row as any).value);
			const pickNum = (dbKey: string, envKey: string, def: number) => {
				if (kv.has(dbKey)) return Number.parseFloat(String(kv.get(dbKey)));
				const v = process.env[envKey];
				return v !== undefined ? Number.parseFloat(String(v)) : def;
			};
			const pickStr = (dbKey: string, envKey: string, def: string) => {
				if (kv.has(dbKey)) return String(kv.get(dbKey));
				const v = process.env[envKey];
				return v !== undefined ? String(v) : def;
			};
			const pickBool = (dbKey: string, envKey: string, def: boolean) => {
				const v = pickStr(dbKey, envKey, def ? "true" : "false");
				return String(v).toLowerCase() === "true";
			};
			const pyramid = {
				max_layers: pickNum(
					"runtime:PYRAMID_MAX_LAYERS",
					"PYRAMID_MAX_LAYERS",
					3,
				),
				base_add_qty_pct_equity: pickNum(
					"runtime:PYRAMID_BASE_ADD_PCT",
					"PYRAMID_BASE_ADD_PCT",
					0.005,
				),
				decay: pickNum("runtime:PYRAMID_DECAY", "PYRAMID_DECAY", 0.6),
				min_upl_pct: pickNum(
					"runtime:PYRAMID_MIN_UPL_PCT",
					"PYRAMID_MIN_UPL_PCT",
					0.3,
				),
				trend_score_threshold: pickNum(
					"runtime:PYRAMID_TREND_SCORE_THRESHOLD",
					"PYRAMID_TREND_SCORE_THRESHOLD",
					0.6,
				),
				min_atr_units: pickNum(
					"runtime:PYRAMID_MIN_ATR_UNITS",
					"PYRAMID_MIN_ATR_UNITS",
					1.2,
				),
				max_position_usdt_pct: pickNum(
					"runtime:PYRAMID_MAX_POS_USDT_PCT",
					"PYRAMID_MAX_POS_USDT_PCT",
					0.15,
				),
				profit_risk_share: pickNum(
					"runtime:PYRAMID_PROFIT_RISK_SHARE",
					"PYRAMID_PROFIT_RISK_SHARE",
					0.3,
				),
				enableBreakevenAfterAdd: pickBool(
					"runtime:PYRAMID_ENABLE_BREAKEVEN",
					"PYRAMID_ENABLE_BREAKEVEN",
					true,
				),
				breakevenBufferPct: pickNum(
					"runtime:PYRAMID_BREAKEVEN_BUFFER_PCT",
					"PYRAMID_BREAKEVEN_BUFFER_PCT",
					0.1,
				),
			};
			const dynamicReduce = {
				threshold: pickNum(
					"runtime:DYNREDUCE_THRESHOLD",
					"DYNREDUCE_THRESHOLD",
					0.65,
				),
				base_reduce_pct: pickNum(
					"runtime:DYNREDUCE_BASE_PCT",
					"DYNREDUCE_BASE_PCT",
					10,
				),
				min_reduce: pickNum(
					"runtime:DYNREDUCE_MIN_PCT",
					"DYNREDUCE_MIN_PCT",
					5,
				),
				max_reduce: pickNum(
					"runtime:DYNREDUCE_MAX_PCT",
					"DYNREDUCE_MAX_PCT",
					35,
				),
				cooldown_minutes: pickNum(
					"runtime:DYNREDUCE_COOLDOWN_MINUTES",
					"DYNREDUCE_COOLDOWN_MINUTES",
					10,
				),
				min_pnl_pct: pickNum(
					"runtime:DYNREDUCE_MIN_PNL_PCT",
					"DYNREDUCE_MIN_PNL_PCT",
					0.2,
				),
				allow_loss_reduce: pickBool(
					"runtime:DYNREDUCE_ALLOW_LOSS_REDUCE",
					"DYNREDUCE_ALLOW_LOSS_REDUCE",
					false,
				),
				profit_threshold_relief: pickNum(
					"runtime:DYNREDUCE_PROFIT_THRESHOLD_RELIEF",
					"DYNREDUCE_PROFIT_THRESHOLD_RELIEF",
					0.15,
				),
				profit_runner_enabled: pickBool(
					"runtime:DYNREDUCE_PROFIT_RUNNER_ENABLED",
					"DYNREDUCE_PROFIT_RUNNER_ENABLED",
					false,
				),
				confirmation_checks: pickNum(
					"runtime:DYNAMIC_REDUCE_CONFIRMATION_CHECKS",
					"DYNAMIC_REDUCE_CONFIRMATION_CHECKS",
					2,
				),
				max_accumulated_pct: pickNum(
					"runtime:DYNREDUCE_MAX_ACCUMULATED_PCT",
					"DYNREDUCE_MAX_ACCUMULATED_PCT",
					30,
				),
				min_net_pnl_usdt: pickNum(
					"runtime:DYNREDUCE_MIN_NET_PNL_USDT",
					"DYNREDUCE_MIN_NET_PNL_USDT",
					1,
				),
				fee_cover_multiplier: pickNum(
					"runtime:DYNREDUCE_MIN_FEE_COVER_MULTIPLIER",
					"DYNREDUCE_MIN_FEE_COVER_MULTIPLIER",
					3,
				),
				loss_min_pnl_pct: pickNum(
					"runtime:DYNREDUCE_LOSS_MIN_PNL_PCT",
					"DYNREDUCE_LOSS_MIN_PNL_PCT",
					1.2,
				),
				loss_min_price_move_pct: pickNum(
					"runtime:DYNREDUCE_LOSS_MIN_PRICE_MOVE_PCT",
					"DYNREDUCE_LOSS_MIN_PRICE_MOVE_PCT",
					0.12,
				),
				loss_confirm_period: pickStr(
					"runtime:DYNREDUCE_LOSS_CONFIRM_PERIOD",
					"DYNREDUCE_LOSS_CONFIRM_PERIOD",
					"5m",
				),
				loss_confirm_window: pickNum(
					"runtime:DYNREDUCE_LOSS_CONFIRM_WINDOW",
					"DYNREDUCE_LOSS_CONFIRM_WINDOW",
					3,
				),
				loss_min_adverse_closes: pickNum(
					"runtime:DYNREDUCE_LOSS_MIN_ADVERSE_CLOSES",
					"DYNREDUCE_LOSS_MIN_ADVERSE_CLOSES",
					2,
				),
				loss_min_body_ratio: pickNum(
					"runtime:DYNREDUCE_LOSS_MIN_BODY_RATIO",
					"DYNREDUCE_LOSS_MIN_BODY_RATIO",
					0.28,
				),
				loss_confirmation_checks: pickNum(
					"runtime:DYNREDUCE_LOSS_CONFIRMATION_CHECKS",
					"DYNREDUCE_LOSS_CONFIRMATION_CHECKS",
					3,
				),
				loss_cooldown_minutes: pickNum(
					"runtime:DYNREDUCE_LOSS_COOLDOWN_MINUTES",
					"DYNREDUCE_LOSS_COOLDOWN_MINUTES",
					15,
				),
				recovery_exit_enabled: pickBool(
					"runtime:DYNREDUCE_RECOVERY_EXIT_ENABLED",
					"DYNREDUCE_RECOVERY_EXIT_ENABLED",
					true,
				),
				recovery_exit_min_pnl_pct: pickNum(
					"runtime:DYNREDUCE_RECOVERY_EXIT_MIN_PNL_PCT",
					"DYNREDUCE_RECOVERY_EXIT_MIN_PNL_PCT",
					0.3,
				),
				recovery_exit_min_net_pnl_usdt: pickNum(
					"runtime:DYNREDUCE_RECOVERY_EXIT_MIN_NET_PNL_USDT",
					"DYNREDUCE_RECOVERY_EXIT_MIN_NET_PNL_USDT",
					0.2,
				),
				recovery_exit_fee_cover_multiplier: pickNum(
					"runtime:DYNREDUCE_RECOVERY_EXIT_FEE_COVER_MULTIPLIER",
					"DYNREDUCE_RECOVERY_EXIT_FEE_COVER_MULTIPLIER",
					2,
				),
				recovery_strong_trend_exempt_enabled: pickBool(
					"runtime:DYNREDUCE_RECOVERY_STRONG_TREND_EXEMPT_ENABLED",
					"DYNREDUCE_RECOVERY_STRONG_TREND_EXEMPT_ENABLED",
					true,
				),
				recovery_strong_trend_score: pickNum(
					"runtime:DYNREDUCE_RECOVERY_STRONG_TREND_SCORE",
					"DYNREDUCE_RECOVERY_STRONG_TREND_SCORE",
					0.75,
				),
			};
			const lowEfficiencyExit = {
				enabled: pickBool(
					"runtime:LOW_EFFICIENCY_EXIT_ENABLED",
					"LOW_EFFICIENCY_EXIT_ENABLED",
					true,
				),
				min_minutes: pickNum(
					"runtime:LOW_EFFICIENCY_EXIT_MIN_MINUTES",
					"LOW_EFFICIENCY_EXIT_MIN_MINUTES",
					120,
				),
				max_abs_pnl_pct: pickNum(
					"runtime:LOW_EFFICIENCY_EXIT_MAX_ABS_PNL_PCT",
					"LOW_EFFICIENCY_EXIT_MAX_ABS_PNL_PCT",
					1,
				),
				min_net_pnl_usdt: pickNum(
					"runtime:LOW_EFFICIENCY_EXIT_MIN_NET_PNL_USDT",
					"LOW_EFFICIENCY_EXIT_MIN_NET_PNL_USDT",
					0.2,
				),
				fee_cover_multiplier: pickNum(
					"runtime:LOW_EFFICIENCY_EXIT_FEE_COVER_MULTIPLIER",
					"LOW_EFFICIENCY_EXIT_FEE_COVER_MULTIPLIER",
					2,
				),
				profit_exempt_enabled: pickBool(
					"runtime:LOW_EFFICIENCY_EXIT_PROFIT_EXEMPT_ENABLED",
					"LOW_EFFICIENCY_EXIT_PROFIT_EXEMPT_ENABLED",
					false,
				),
				medium_min_minutes: pickNum(
					"runtime:LOW_EFFICIENCY_EXIT_MEDIUM_MIN_MINUTES",
					"LOW_EFFICIENCY_EXIT_MEDIUM_MIN_MINUTES",
					360,
				),
				long_min_minutes: pickNum(
					"runtime:LOW_EFFICIENCY_EXIT_LONG_MIN_MINUTES",
					"LOW_EFFICIENCY_EXIT_LONG_MIN_MINUTES",
					720,
				),
			};
			const positionExitReview = {
				enabled: pickBool(
					"runtime:POSITION_EXIT_LLM_REVIEW_ENABLED",
					"POSITION_EXIT_LLM_REVIEW_ENABLED",
					true,
				),
				profiles: pickStr(
					"runtime:POSITION_EXIT_LLM_REVIEW_PROFILES",
					"POSITION_EXIT_LLM_REVIEW_PROFILES",
					"medium_term,long_term",
				),
				sources: pickStr(
					"runtime:POSITION_EXIT_LLM_REVIEW_SOURCES",
					"POSITION_EXIT_LLM_REVIEW_SOURCES",
					"low_efficiency_exit,dynamic_reduce,loss_reduce_recovery_exit,partial_profit",
				),
				timeout_ms: pickNum(
					"runtime:POSITION_EXIT_LLM_REVIEW_TIMEOUT_MS",
					"POSITION_EXIT_LLM_REVIEW_TIMEOUT_MS",
					20_000,
				),
				cooldown_minutes: pickNum(
					"runtime:POSITION_EXIT_LLM_REVIEW_COOLDOWN_MINUTES",
					"POSITION_EXIT_LLM_REVIEW_COOLDOWN_MINUTES",
					30,
				),
			};
			const tradeActionArbiter = {
				enabled: pickBool(
					"runtime:TRADE_ACTION_ARBITER_ENABLED",
					"TRADE_ACTION_ARBITER_ENABLED",
					true,
				),
				enforce: pickBool(
					"runtime:TRADE_ACTION_ARBITER_ENFORCE",
					"TRADE_ACTION_ARBITER_ENFORCE",
					false,
				),
				recent_limit: pickNum(
					"runtime:TRADE_ACTION_ARBITER_RECENT_LIMIT",
					"TRADE_ACTION_ARBITER_RECENT_LIMIT",
					50,
				),
				retention_rows: pickNum(
					"runtime:TRADE_ACTION_ARBITER_RETENTION_ROWS",
					"TRADE_ACTION_ARBITER_RETENTION_ROWS",
					5000,
				),
			};
			return c.json({ success: true, pyramid, dynamicReduce, lowEfficiencyExit, positionExitReview, tradeActionArbiter });
		} catch (e: any) {
			return c.json({ success: false, message: e?.message || String(e) }, 500);
		}
	});

	app.post("/api/config/dynamic-position", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json();
			const pyramid = body?.pyramid || {};
			const reduce = body?.dynamicReduce || {};
			const lowEfficiencyExit = body?.lowEfficiencyExit || {};
            if (reduce.profit_threshold_relief !== undefined &&
                (String(reduce.profit_threshold_relief).trim() === "" || !Number.isFinite(Number(reduce.profit_threshold_relief)) || Number(reduce.profit_threshold_relief) < 0 || Number(reduce.profit_threshold_relief) > 1))
                return c.json({ success: false, message: "盈利减仓阈值调整须为 0 至 1" }, 400);

			const positionExitReview = body?.positionExitReview || {};
			const tradeActionArbiter = body?.tradeActionArbiter || {};
			const nowIso = new Date().toISOString();
			const entries: Array<[string, string]> = [];
			const invalidFields: string[] = [];
			const putNum = (key: string, v: any) => {
				if (v === undefined) return;
				if ((typeof v !== "number" && typeof v !== "string") || String(v).trim() === "" || !Number.isFinite(Number(v))) {
					invalidFields.push(key);
					return;
				}
				entries.push([key, String(Number(v))]);
			};
			const putBool = (key: string, v: any) => {
				if (v === undefined) return;
				if (typeof v !== "boolean") {
					invalidFields.push(key);
					return;
				}
				entries.push([key, String(v)]);
			};
			// 持久化金字塔配置
			putNum("runtime:PYRAMID_MAX_LAYERS", pyramid.max_layers);
			putNum("runtime:PYRAMID_BASE_ADD_PCT", pyramid.base_add_qty_pct_equity);
			putNum("runtime:PYRAMID_DECAY", pyramid.decay);
			putNum("runtime:PYRAMID_MIN_UPL_PCT", pyramid.min_upl_pct);
			putNum(
				"runtime:PYRAMID_TREND_SCORE_THRESHOLD",
				pyramid.trend_score_threshold,
			);
			putNum("runtime:PYRAMID_MIN_ATR_UNITS", pyramid.min_atr_units);
			putNum("runtime:PYRAMID_MAX_POS_USDT_PCT", pyramid.max_position_usdt_pct);
			putNum("runtime:PYRAMID_PROFIT_RISK_SHARE", pyramid.profit_risk_share);
			putBool(
				"runtime:PYRAMID_ENABLE_BREAKEVEN",
				pyramid.enableBreakevenAfterAdd,
			);
			putNum("runtime:PYRAMID_BREAKEVEN_BUFFER_PCT", pyramid.breakevenBufferPct);
			// 持久化主动减仓配置
			putNum("runtime:DYNREDUCE_THRESHOLD", reduce.threshold);
			putNum("runtime:DYNREDUCE_BASE_PCT", reduce.base_reduce_pct);
			putNum("runtime:DYNREDUCE_MIN_PCT", reduce.min_reduce);
			putNum("runtime:DYNREDUCE_MAX_PCT", reduce.max_reduce);
			putNum("runtime:DYNREDUCE_COOLDOWN_MINUTES", reduce.cooldown_minutes);
			putNum("runtime:DYNREDUCE_MIN_PNL_PCT", reduce.min_pnl_pct);
			putBool("runtime:DYNREDUCE_ALLOW_LOSS_REDUCE", reduce.allow_loss_reduce);
			putNum("runtime:DYNREDUCE_PROFIT_THRESHOLD_RELIEF", reduce.profit_threshold_relief);
			putBool("runtime:DYNREDUCE_PROFIT_RUNNER_ENABLED", reduce.profit_runner_enabled);
			putNum(
				"runtime:DYNAMIC_REDUCE_CONFIRMATION_CHECKS",
				reduce.confirmation_checks,
			);
			putNum("runtime:DYNREDUCE_MAX_ACCUMULATED_PCT", reduce.max_accumulated_pct);
			putNum("runtime:DYNREDUCE_MIN_NET_PNL_USDT", reduce.min_net_pnl_usdt);
			putNum("runtime:DYNREDUCE_MIN_FEE_COVER_MULTIPLIER", reduce.fee_cover_multiplier);
			putNum("runtime:DYNREDUCE_LOSS_MIN_PNL_PCT", reduce.loss_min_pnl_pct);
			putNum("runtime:DYNREDUCE_LOSS_MIN_PRICE_MOVE_PCT", reduce.loss_min_price_move_pct);
			if (reduce.loss_confirm_period !== undefined) {
				entries.push(["runtime:DYNREDUCE_LOSS_CONFIRM_PERIOD", String(reduce.loss_confirm_period)]);
			}
			putNum("runtime:DYNREDUCE_LOSS_CONFIRM_WINDOW", reduce.loss_confirm_window);
			putNum("runtime:DYNREDUCE_LOSS_MIN_ADVERSE_CLOSES", reduce.loss_min_adverse_closes);
			putNum("runtime:DYNREDUCE_LOSS_MIN_BODY_RATIO", reduce.loss_min_body_ratio);
			putNum("runtime:DYNREDUCE_LOSS_CONFIRMATION_CHECKS", reduce.loss_confirmation_checks);
			putNum("runtime:DYNREDUCE_LOSS_COOLDOWN_MINUTES", reduce.loss_cooldown_minutes);
			putBool("runtime:DYNREDUCE_RECOVERY_EXIT_ENABLED", reduce.recovery_exit_enabled);
			putNum("runtime:DYNREDUCE_RECOVERY_EXIT_MIN_PNL_PCT", reduce.recovery_exit_min_pnl_pct);
			putNum("runtime:DYNREDUCE_RECOVERY_EXIT_MIN_NET_PNL_USDT", reduce.recovery_exit_min_net_pnl_usdt);
			putNum("runtime:DYNREDUCE_RECOVERY_EXIT_FEE_COVER_MULTIPLIER", reduce.recovery_exit_fee_cover_multiplier);
			putBool("runtime:DYNREDUCE_RECOVERY_STRONG_TREND_EXEMPT_ENABLED", reduce.recovery_strong_trend_exempt_enabled);
			putNum("runtime:DYNREDUCE_RECOVERY_STRONG_TREND_SCORE", reduce.recovery_strong_trend_score);
			putBool("runtime:LOW_EFFICIENCY_EXIT_ENABLED", lowEfficiencyExit.enabled);
			putNum("runtime:LOW_EFFICIENCY_EXIT_MIN_MINUTES", lowEfficiencyExit.min_minutes);
			putNum("runtime:LOW_EFFICIENCY_EXIT_MAX_ABS_PNL_PCT", lowEfficiencyExit.max_abs_pnl_pct);
			putNum("runtime:LOW_EFFICIENCY_EXIT_MIN_NET_PNL_USDT", lowEfficiencyExit.min_net_pnl_usdt);
			putNum("runtime:LOW_EFFICIENCY_EXIT_FEE_COVER_MULTIPLIER", lowEfficiencyExit.fee_cover_multiplier);
			putBool("runtime:LOW_EFFICIENCY_EXIT_PROFIT_EXEMPT_ENABLED", lowEfficiencyExit.profit_exempt_enabled);
			putNum("runtime:LOW_EFFICIENCY_EXIT_MEDIUM_MIN_MINUTES", lowEfficiencyExit.medium_min_minutes);
			putNum("runtime:LOW_EFFICIENCY_EXIT_LONG_MIN_MINUTES", lowEfficiencyExit.long_min_minutes);
			putBool("runtime:POSITION_EXIT_LLM_REVIEW_ENABLED", positionExitReview.enabled);
			if (positionExitReview.profiles !== undefined) {
				entries.push(["runtime:POSITION_EXIT_LLM_REVIEW_PROFILES", String(positionExitReview.profiles)]);
			}
			if (positionExitReview.sources !== undefined) {
				entries.push(["runtime:POSITION_EXIT_LLM_REVIEW_SOURCES", String(positionExitReview.sources)]);
			}
			putNum("runtime:POSITION_EXIT_LLM_REVIEW_TIMEOUT_MS", positionExitReview.timeout_ms);
			putNum("runtime:POSITION_EXIT_LLM_REVIEW_COOLDOWN_MINUTES", positionExitReview.cooldown_minutes);
			putBool("runtime:TRADE_ACTION_ARBITER_ENABLED", tradeActionArbiter.enabled);
			putBool("runtime:TRADE_ACTION_ARBITER_ENFORCE", tradeActionArbiter.enforce);
			putNum("runtime:TRADE_ACTION_ARBITER_RECENT_LIMIT", tradeActionArbiter.recent_limit);
			putNum("runtime:TRADE_ACTION_ARBITER_RETENTION_ROWS", tradeActionArbiter.retention_rows);
			if (invalidFields.length) return c.json({ success: false, message: `动态仓位参数类型无效: ${invalidFields.join(", ")}` }, 400);
			if (entries.length) await dbClient.batch(entries.map(([key,value]) => ({
				sql: "INSERT OR REPLACE INTO system_config (key,value,updated_at) VALUES (?,?,?)", args: [key,value,nowIso],
			})), "write");
			const { clearRuntimeConfigOverrides } = await import("../utils/runtimeConfig");
			clearRuntimeConfigOverrides(entries.map(([key]) => key));
			return c.json({ success: true });
		} catch (e: any) {
			return c.json({ success: false, message: e?.message || String(e) }, 500);
		}
	});

	app.post("/api/config/dynamic-position/apply", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);
			// Saved runtime values are authoritative for execution as well as the UI and restart.
			const { isDynamicPositionRuntimeKey, applyDynamicPositionRiskConfig } = await import("../services/dynamicPositionRiskConfig");
			const { clearRuntimeConfigOverrides } = await import("../utils/runtimeConfig");
			const saved = await dbClient.execute("SELECT key FROM system_config WHERE key LIKE 'runtime:%'");
			const keys = saved.rows.map(row => String(row.key)).filter(isDynamicPositionRuntimeKey);
			clearRuntimeConfigOverrides(keys);
			await applyDynamicPositionRiskConfig(getStrategyParams(getTradingStrategy()));
			return c.json({ success: true });
		} catch (e: any) {
			return c.json({ success: false, message: e?.message || String(e) }, 500);
		}
	});

	/**
	 * ========================================
	 * Market Scanner API Routes
	 * ========================================
	 */

	/**
	 * 获取扫描器状态
	 */
	app.get("/api/scanner/status", async (c) => {
		try {
			const now = Date.now();
			if (scannerStatusCache && now - scannerStatusCache.ts < API_SCANNER_STATUS_CACHE_TTL_MS()) {
				return c.json(scannerStatusCache.payload);
			}
			if (scannerStatusInflight) {
				return c.json(await withTimeout(scannerStatusInflight, API_FRONTEND_ROUTE_TIMEOUT_MS(), "读取扫描器状态"));
			}
			scannerStatusInflight = (async () => {
			const scanner = getMarketScanner();
			const stats = scanner.getStats();
			(stats as any).quantSignals = await getQuantSignalStats(stats.signals?.startTime || 0);
			const [mode, tradingLoopsEnabled, signalPipelineFlag] = await Promise.all([
				getOperationMode().catch(() => ""),
				isTradingLoopsEnabled().catch(() => false),
				getRuntimeString("SCANNER_SIGNAL_PIPELINE_ENABLED", process.env.SCANNER_SIGNAL_PIPELINE_ENABLED || "false").catch(() => "false"),
			]);
			(stats as any).signalPipelineEnabled = signalPipelineFlag.trim().toLowerCase() === "true";
			// 中文注释：附加过滤器运行统计快照（耗时分位数与缺失率）
			try {
				const { scannerEventBus } = await import("../scanner/utils/eventBus");
				(stats as any).filterStats = scannerEventBus.getFilterStatsSnapshot();
			} catch {}
			try {
				(stats as any).directOpenRanking = await getScannerDirectOpenRankingSnapshot();
			} catch {}
			try {
				(stats as any).scalpQuant = getScalpQuantRuntimeStats();
			} catch {}
			try {
				(stats as any).scalpQuantOptimizationScheduler = getScalpQuantOptimizationSchedulerStatus();
			} catch {}
			try {
				const signalBridge = getScannerSignalBridgeStatus();
				(stats as any).signalBridge = signalBridge;
				(stats as any).executionPipeline = buildScannerBridgeHealth({
					mode,
					tradingLoopsEnabled,
					scannerRunning: !!stats.isRunning,
					signalBridge,
				});
			} catch {}

			const payload = {
				success: true,
				status: stats,
				timestamp: new Date().toISOString(),
			};
			scannerStatusCache = { ts: Date.now(), payload };
				return payload;
			})().finally(() => {
				scannerStatusInflight = null;
			});
			return c.json(await withTimeout(scannerStatusInflight, API_FRONTEND_ROUTE_TIMEOUT_MS(), "读取扫描器状态"));
		} catch (error: any) {
			const now = Date.now();
			if (scannerStatusCache && now - scannerStatusCache.ts < API_SCANNER_STATUS_STALE_TTL_MS()) {
				return c.json({
					...scannerStatusCache.payload,
					stale: true,
					staleReason: String(error?.message || error),
					timestamp: new Date().toISOString(),
				});
			}
			return c.json(
				{
					success: false,
					error: error.message,
				},
				500,
			);
		}
	});

	app.get("/api/scanner/scalp-quant/review", async (c) => {
		try {
			const limit = Number.parseInt(c.req.query("limit") || "120", 10);
			const sinceMinutes = Number.parseInt(c.req.query("sinceMinutes") || "240", 10);
			const review = await buildScalpQuantReviewSnapshot({ limit, sinceMinutes });
			return c.json({ success: true, review });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/scanner/scalp-quant/optimization/proposals", async (c) => {
		try {
			const limit = Math.max(
				1,
				Math.min(50, Number.parseInt(c.req.query("limit") || "10", 10)),
			);
			const rawStatus = String(c.req.query("status") || "").trim();
			const status = ["proposed", "applied", "rejected"].includes(rawStatus)
				? (rawStatus as any)
				: undefined;
			const proposals = await listScalpQuantOptimizationProposals({
				limit,
				status,
			});
			return c.json({ success: true, proposals });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/scanner/scalp-quant/optimization/proposals", async (c) => {
		try {
			const auth = requireDashboardAuth(c);
			if (!auth.ok) return auth.response;
			const body = await c.req.json().catch(() => ({}));
			const proposal = await createScalpQuantOptimizationProposal({
				limit: Number.parseInt(String(body?.limit || "120"), 10),
				sinceMinutes: Number.parseInt(String(body?.sinceMinutes || "240"), 10),
				useLlm: body?.useLlm !== false,
			});
			return c.json({ success: true, proposal });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/scanner/scalp-quant/optimization/run-now", async (c) => {
		try {
			const auth = requireDashboardAuth(c);
			if (!auth.ok) return auth.response;
			const result = await runScalpQuantOptimizationReviewNow();
			return c.json({
				success: result?.status !== "failed",
				result,
				scheduler: getScalpQuantOptimizationSchedulerStatus(),
			});
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post(
		"/api/scanner/scalp-quant/optimization/proposals/:id/apply",
		async (c) => {
			try {
				const auth = requireDashboardAuth(c);
				if (!auth.ok) return auth.response;
				const proposal = await applyScalpQuantOptimizationProposal(
					c.req.param("id"),
				);
				invalidateRuntimeConfigCache(
					Object.keys(proposal.guard?.approvedUpdates || {}),
				);
				const scanner = getMarketScanner();
				const cfgNow = await loadScannerConfig();
				applyScannerConfigToInstance(scanner, cfgNow);
				try {
					scannerEventBus.emit("config:scanner_updated");
				} catch {}
				return c.json({ success: true, proposal, config: cfgNow });
			} catch (error: any) {
				return c.json({ success: false, message: error.message }, 500);
			}
		},
	);

	app.post(
		"/api/scanner/scalp-quant/optimization/proposals/:id/reject",
		async (c) => {
			try {
				const auth = requireDashboardAuth(c);
				if (!auth.ok) return auth.response;
				const proposal = await rejectScalpQuantOptimizationProposal(
					c.req.param("id"),
				);
				return c.json({ success: true, proposal });
			} catch (error: any) {
				return c.json({ success: false, message: error.message }, 500);
			}
		},
	);

	app.post("/api/scanner/review/run", async (c) => {
		try {
			const auth = requireDashboardAuth(c);
			if (!auth.ok) return auth.response;
			const body = await c.req.json().catch(() => ({}));
			const result = await runScannerLlmReviewNow({
				windowHours: Number.parseInt(String(body?.windowHours || "24"), 10),
				limit: Number.parseInt(String(body?.limit || "100"), 10),
				useLlm: body?.useLlm !== false,
				force: body?.force === true,
			});
			return c.json({
				success: result?.status !== "failed",
				result,
				scheduler: getScannerLlmReviewSchedulerStatus(),
			});
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/scanner/review/suggestions", async (c) => {
		try {
			const auth = requireDashboardAuth(c);
			if (!auth.ok) return auth.response;
			const rawStatus = String(c.req.query("status") || "").trim();
			const status = [
				"pending",
				"approved",
				"rejected",
				"applied",
				"expired",
				"failed",
			].includes(rawStatus)
				? rawStatus
				: undefined;
			const limit = Math.max(
				1,
				Math.min(100, Number.parseInt(c.req.query("limit") || "20", 10)),
			);
			const suggestions = await listScannerReviewSuggestions({ status, limit });
			return c.json({
				success: true,
				suggestions,
				scheduler: getScannerLlmReviewSchedulerStatus(),
			});
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/scanner/review/suggestions/:id/approve", async (c) => {
		try {
			const auth = requireDashboardAuth(c);
			if (!auth.ok) return auth.response;
			const suggestion = await approveScannerReviewSuggestion(c.req.param("id"), {
				actor: getClientIp(c) || "dashboard",
			});
			if (!suggestion) {
				return c.json({ success: false, message: "建议不存在" }, 404);
			}
			return c.json({ success: true, suggestion });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/scanner/review/suggestions/:id/reject", async (c) => {
		try {
			const auth = requireDashboardAuth(c);
			if (!auth.ok) return auth.response;
			const body = await c.req.json().catch(() => ({}));
			const suggestion = await rejectScannerReviewSuggestion(c.req.param("id"), {
				actor: getClientIp(c) || "dashboard",
				reason: String(body?.reason || "人工拒绝"),
			});
			if (!suggestion) {
				return c.json({ success: false, message: "建议不存在" }, 404);
			}
			return c.json({ success: true, suggestion });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/scanner/review/suggestions/:id/apply", async (c) => {
		try {
			const auth = requireDashboardAuth(c);
			if (!auth.ok) return auth.response;
			const suggestion = await applyScannerReviewSuggestion(c.req.param("id"), {
				actor: getClientIp(c) || "dashboard",
			});
			if (!suggestion) {
				return c.json({ success: false, message: "建议不存在" }, 404);
			}
			if (suggestion.status === "applied") {
				try {
					scannerEventBus.emit("config:scanner_updated");
				} catch {}
				const cfgNow = await loadScannerConfig();
				return c.json({ success: true, suggestion, config: cfgNow });
			}
			return c.json(
				{
					success: false,
					message: suggestion.applyResult?.reason || `建议状态为 ${suggestion.status}`,
					suggestion,
				},
				suggestion.status === "failed" ? 409 : 400,
			);
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/scanner/position-cycle-candidates", async (c) => {
		try {
			const rawStatus = String(c.req.query("status") || "").trim();
			const status = [
				"created",
				"promoted_to_llm",
				"opened",
				"rejected",
				"expired",
				"closed_feedback",
			].includes(rawStatus)
				? rawStatus
				: undefined;
			const rawTargetProfile = String(c.req.query("targetProfile") || "").trim();
			const targetProfile =
				rawTargetProfile === "medium_term" || rawTargetProfile === "long_term"
					? rawTargetProfile
					: undefined;
			const limit = Math.max(
				1,
				Math.min(200, Number.parseInt(c.req.query("limit") || "50", 10)),
			);
			const {
				getPositionCycleCandidateStats,
				listPositionCycleCandidates,
			} = await import("../scanner/utils/positionCycleCandidates");
			const [candidates, stats] = await Promise.all([
				listPositionCycleCandidates({
					status: status as any,
					targetProfile: targetProfile as any,
					limit,
				}),
				getPositionCycleCandidateStats(),
			]);
			return c.json({ success: true, candidates, stats });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.patch("/api/scanner/position-cycle-candidates/:id", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const id = c.req.param("id");
			const body = await c.req.json();
			const status = String(body?.status || "").trim();
			if (!["promoted_to_llm", "rejected", "expired"].includes(status)) {
				return c.json({ success: false, message: "不允许的候选状态" }, 400);
			}
			const { updatePositionCycleCandidateStatus } = await import(
				"../scanner/utils/positionCycleCandidates"
			);
			const candidate = await updatePositionCycleCandidateStatus(
				id,
				status as any,
			);
			if (!candidate) {
				return c.json({ success: false, message: "候选不存在" }, 404);
			}
			if (candidate.status !== status) {
				return c.json({
					success: false,
					message: "候选已结束或正在执行，不能修改状态",
					candidate,
				}, 409);
			}
			return c.json({ success: true, candidate });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	/**
	 * 获取 Scanner 执行漏斗。只读聚合已有事件表，不触发交易动作。
	 */
	app.get("/api/scanner/execution-funnel", async (c) => {
		try {
			const hoursRaw = Number.parseFloat(c.req.query("hours") || "24");
			const hours = Number.isFinite(hoursRaw)
				? Math.max(1, Math.min(720, hoursRaw))
				: 24;
			const since =
				c.req.query("since") ||
				new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
			const limit = Math.max(
				20,
				Math.min(500, Number.parseInt(c.req.query("limit") || "120", 10)),
			);
			const funnel = await getScannerExecutionFunnel({
				since,
				until: c.req.query("until") || undefined,
				outcomesUntil: c.req.query("outcomesUntil") || undefined,
				symbol: c.req.query("symbol") || undefined,
				route: c.req.query("route") || undefined,
				reasonCode: c.req.query("reasonCode") || undefined,
				limit,
			});
			return c.json({ success: true, funnel });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/scanner/gate-events", async (c) => {
		try {
			const hoursRaw = Number.parseFloat(c.req.query("hours") || "24");
			const hours = Number.isFinite(hoursRaw)
				? Math.max(1, Math.min(720, hoursRaw))
				: 24;
			const since =
				c.req.query("since") ||
				new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
			const limit = Math.max(
				20,
				Math.min(500, Number.parseInt(c.req.query("limit") || "120", 10)),
			);
			const stats = await getScannerGateStats({
				since,
				symbol: c.req.query("symbol") || undefined,
				stage: c.req.query("stage") || undefined,
				action: c.req.query("action") || undefined,
				riskFamily: c.req.query("riskFamily") || undefined,
				reasonCode: c.req.query("reasonCode") || undefined,
				limit,
			});
			return c.json({
				success: true,
				filters: {
					since,
					symbol: c.req.query("symbol") || undefined,
					stage: c.req.query("stage") || undefined,
					action: c.req.query("action") || undefined,
					riskFamily: c.req.query("riskFamily") || undefined,
					reasonCode: c.req.query("reasonCode") || undefined,
					limit,
				},
				gateEvents: stats,
			});
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	/**
	 * 获取候选池状态（分层扫描模式）
	 */
	app.get("/api/scanner/candidate-pool", async (c) => {
		try {
			const scanner = getMarketScanner();
			const poolManager = scanner.getCandidatePoolManager();

			if (!poolManager) {
				return c.json({
					success: true,
					tieredScanEnabled: false,
					message: "分层扫描未启用",
				});
			}

			const stats = poolManager.getStats();
			const candidates = poolManager.getCandidatePool();

			return c.json({
				success: true,
				tieredScanEnabled: true,
				stats,
				candidates: candidates.slice(0, 100), // 限制返回数量
			});
		} catch (error: any) {
			return c.json(
				{
					success: false,
					error: error.message,
				},
				500,
			);
		}
	});

	/**
	 * 更新分层扫描配置
	 */
	app.patch("/api/scanner/tiered-scan", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json();
			const { saveScannerConfig } = await import("../scanner/config");

			const updates: any = {};
			if (body.enabled !== undefined) updates.tieredScanEnabled = body.enabled;
			if (body.coarseInterval !== undefined)
				updates.tieredCoarseInterval = body.coarseInterval;
			if (body.fineInterval !== undefined)
				updates.tieredFineInterval = body.fineInterval;
			if (body.poolSize !== undefined) updates.tieredPoolSize = body.poolSize;
			if (body.minVolume !== undefined)
				updates.tieredMinVolume = body.minVolume;

			await saveScannerConfig(updates);

			return c.json({
				success: true,
				message: "分层扫描配置已保存，需重启扫描器生效",
				updates,
			});
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	/**
	 * 获取过滤器性能统计（耗时分位数与缺失率），用于前端可视化
	 */
	app.get("/api/scanner/perf", async (c) => {
		try {
			// 认证：要求登录令牌（复用统一 verifyToken）
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const { scannerEventBus } = await import("../scanner/utils/eventBus");
			const snapshot = scannerEventBus.getFilterStatsSnapshot();
			const eventCounts = Array.from(
				scannerEventBus.getEventCounts().entries(),
			).map(([event, count]) => ({ event, count }));
			const scannerStats = getMarketScanner().getStats();
			return c.json({ success: true, stats: snapshot, events: eventCounts, scanner: scannerStats });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/trade-action-arbiter/status", async (c) => {
		try {
			const auth = requireDashboardAuth(c);
			if (!auth.ok) return auth.response;
			const rawLimit = Number.parseInt(String(c.req.query("limit") || "50"), 10);
			const summary = await getTradeActionArbitrationSummary(Number.isFinite(rawLimit) ? rawLimit : 50);
			return c.json({ success: true, ...summary });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/position-exit-reviews", async (c) => {
		try {
			const auth = requireDashboardAuth(c);
			if (!auth.ok) return auth.response;
			const rawLimit = Number.parseInt(String(c.req.query("limit") || "50"), 10);
			const reviews = await listPositionExitReviews(Number.isFinite(rawLimit) ? rawLimit : 50);
			return c.json({ success: true, reviews });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	/**
	 * 获取冲突规则列表（数据驱动）
	 */
	app.get("/api/scanner/conflict-rules", async (c) => {
		try {
			const scanner = getMarketScanner();
			const agg = scanner.getSignalAggregator();
			const rules = agg.listConflictRules();
			return c.json({ success: true, rules });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	/**
	 * 获取熔断状态（连续亏损保护）
	 */
	app.get("/api/circuit-breaker/status", async (c) => {
		try {
			const { getCircuitBreakerStats } = await import(
				"../utils/circuitBreaker"
			);
			// 中文注释：getCircuitBreakerStats 为异步方法，需等待以返回历史口径的累计胜率与熔断状态
			const stats = await getCircuitBreakerStats();
			return c.json({ success: true, ...stats });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	/**
	 * 手动重置熔断状态（需要管理员登录）
	 */
	app.post("/api/circuit-breaker/reset", async (c) => {
		try {
			const auth = requireDashboardAuth(c);
			if (!auth.ok) return auth.response;
			const { resetCircuitBreaker } = await import("../utils/circuitBreaker");
			resetCircuitBreaker();
			return c.json({ success: true, message: "熔断状态已重置" });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	/**
	 * 扫描器运行时配置（持久化）
	 */
 app.get("/api/scanner/connection-settings", async (c) => {
  try { return c.json({success:true,...await readScannerConnectionSettings(dbClient)}); }
  catch(error:any) { return c.json({success:false,message:error.message},500); }
 });
 app.patch("/api/scanner/connection-settings", async (c) => {
  const token=(c.req.header("Authorization") || "").replace(/^Bearer /,"");
  const auth=verifyToken(token,process.env.CLOSE_POSITION_PASSWORD || "");
  if (!auth.ok) return c.json({success:false,message:auth.message},403);
  try {
   const input=await c.req.json();
   if (!input || typeof input!=="object" || Array.isArray(input)) return c.json({success:false,message:"配置格式无效"},400);
   return c.json({success:true,...await saveScannerConnectionSettings(dbClient,input)});
  } catch(error:any) { return c.json({success:false,message:error.message},400); }
 });

  app.get("/api/quant/config", async (c) => {
    try {
      const revision = await quantConfigRevision(quantDb);
      const config = await loadQuantConfig();
      const environment = quantEnvironment();
      if (revision !== await quantConfigRevision(quantDb))
        return c.json({success:false,message:"读取期间量化配置已变化，请重试"},409);
      return c.json({success:true,config,revision,environment,limits:{maxLeverage:quantLeverageLimit()}});
    } catch(error:any) { return c.json({success:false,message:error.message},500); }
  });
  app.route('/api/quant/workbench',createStrategyWorkbenchRoutes(c=>{
    const auth=requireDashboardAuth(c);return auth.ok?undefined:auth.response;
  },createStrategyWorkbench(dbClient,{save:saveQuantConfig,candles:async(symbol,timeframe)=>{
    const {loadResearchCandles}=await import('../quant/researchService');
    return loadResearchCandles(symbol,timeframe);
  }})));
  app.patch("/api/quant/config", async (c) => {
    const auth=requireDashboardAuth(c);if(!auth.ok)return auth.response;
    const revision = c.req.header("X-Quant-Config-Revision");
    if (!revision) return c.json({success:false,message:"保存量化配置前请刷新配置版本"},428);
    if (!/^[a-f0-9]{64}$/.test(revision))
      return c.json({success:false,message:"量化配置版本格式无效"},400);
    try {
      return c.json({success:true,...await saveQuantConfigWithRevision(await c.req.json(),revision)});
    } catch(error:any) {
      return c.json({success:false,message:error.message},error instanceof QuantConfigRevisionConflict ? 409 : 400);
    }
  });
  app.get("/api/quant/status", async (c) => {
    try{return c.json({success:true,...await quantStatus(c.req.query('view')==='overview'?{includeFeedback:false,includeRecent:false}:{readFeedback:readDashboardQuantFeedback})});}catch(error:any){return c.json({success:false,message:error.message},500);}
  });
  app.get("/api/midterm-4h/status", async (c) => {
    try {
      const { getMidTerm4hTrendStatus } = await import("../services/midTermTrendEngine");
      return c.json({ success: true, ...(await getMidTerm4hTrendStatus(dbClient, Date.now(), getLatestPositionsSnapshot() || undefined)) });
    } catch (error: any) {
      return c.json({ success: false, message: error.message }, 500);
    }
  });
  app.patch("/api/midterm-4h/config", async (c) => {
    const auth = requireDashboardAuth(c);
    if (!auth.ok) return auth.response;
    try {
      const body = await c.req.json().catch(() => ({}));
      const enabled = body?.enabled === true || String(body?.enabled).trim().toLowerCase() === "true";
      const rawSyms = Array.isArray(body?.symbols) ? body.symbols.join(",") : String(body?.symbols || "");
      const cleanSyms = [...new Set(rawSyms.split(/[,;\s]+/).map((s: string) => s.trim().toUpperCase().replace(/_?USDT$/i, "")).filter((s: string) => /^[A-Z0-9]{2,16}$/.test(s)))];
      if (!cleanSyms.length || cleanSyms.length > 15) {
        return c.json({ success: false, message: "4H 监控币种须为 1~15 个有效币种代码" }, 400);
      }
      const riskPercent = Number(body?.riskPercent);
      if (!Number.isFinite(riskPercent) || riskPercent < 0.2 || riskPercent > 1.5) {
        return c.json({ success: false, message: "单笔风险占比须在 0.2% ~ 1.5% 之间" }, 400);
      }
      const maxConcurrent = Math.floor(Number(body?.maxConcurrent));
      if (!Number.isFinite(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 5) {
        return c.json({ success: false, message: "最大并发持仓/挂单数须在 1 ~ 5 之间" }, 400);
      }
      const patchSettings: Record<string, string> = {
        MIDTERM_4H_TREND_ENGINE_ENABLED: enabled ? "true" : "false",
        MIDTERM_4H_TREND_SYMBOLS: cleanSyms.join(","),
        MIDTERM_4H_TREND_RISK_PERCENT: String(Number(riskPercent.toFixed(2))),
        MIDTERM_4H_TREND_MAX_CONCURRENT: String(maxConcurrent),
      };
      if (body?.reversalExitEnabled !== undefined) {
        const reversalExitEnabled =
          body.reversalExitEnabled === true || String(body.reversalExitEnabled).trim().toLowerCase() === "true";
        patchSettings.MIDTERM_4H_TREND_REVERSAL_EXIT_ENABLED = reversalExitEnabled ? "true" : "false";
      }
      if (body?.keltnerEnabled !== undefined) {
        const keltnerEnabled =
          body.keltnerEnabled === true || String(body.keltnerEnabled).trim().toLowerCase() === "true";
        patchSettings.MIDTERM_4H_KELTNER_ENABLED = keltnerEnabled ? "true" : "false";
      }
      if (body?.ema20Enabled !== undefined) {
        const ema20Enabled =
          body.ema20Enabled === true || String(body.ema20Enabled).trim().toLowerCase() === "true";
        patchSettings.MIDTERM_4H_EMA20_ENABLED = ema20Enabled ? "true" : "false";
      }
      if (body?.maxSameSide !== undefined) {
        const maxSameSide = Math.floor(Number(body.maxSameSide));
        if (!Number.isFinite(maxSameSide) || maxSameSide < 1 || maxSameSide > 5) {
          return c.json({ success: false, message: "单向最大并发数须在 1 ~ 5 之间" }, 400);
        }
        patchSettings.MIDTERM_4H_TREND_MAX_SAME_SIDE = String(maxSameSide);
      }
      if (body?.fundingFilterMode !== undefined) {
        const mode = String(body.fundingFilterMode).trim().toLowerCase();
        if (!["off", "z_block", "abs_block", "z_half"].includes(mode)) {
          return c.json({ success: false, message: "资金费率拥挤度滤网模式无效" }, 400);
        }
        patchSettings.MIDTERM_4H_FUNDING_FILTER_MODE = mode;
      }
      if (body?.postTp1StopMode !== undefined) {
        const stopMode = String(body.postTp1StopMode).trim().toLowerCase();
        if (!["breakeven", "half_risk", "keep_initial"].includes(stopMode)) {
          return c.json({ success: false, message: "4H 平半后余仓止损模式无效" }, 400);
        }
        patchSettings.MIDTERM_4H_POST_TP1_STOP_MODE = stopMode;
      }
      await syncRuntimeBackedAdvancedSettings(dbClient, patchSettings);
      const { getMidTerm4hTrendStatus } = await import("../services/midTermTrendEngine");
      return c.json({ success: true, message: "4H 双引擎配置已保存，下一轮 4H 收盘生效", ...(await getMidTerm4hTrendStatus(dbClient)) });
    } catch (error: any) {
      return c.json({ success: false, message: error.message }, 500);
    }
  });
  let quantLabRunning = false;
  const scannerLab = () => import("../backtesting/scannerLab/service");
  app.get("/api/scanner-lab", async c => {
    const auth = requireDashboardAuth(c);
    if (!auth.ok) return auth.response;
    try { return c.json({success:true,...await (await scannerLab()).scannerLabStatus()}); }
    catch { return c.json({success:false,error:"unavailable"},503); }
  });
  app.get("/api/scanner-lab/runs/:id", async c => {
    const auth = requireDashboardAuth(c);
    if (!auth.ok) return auth.response;
    try { return c.json({success:true,report:await (await scannerLab()).scannerLabReport(c.req.param("id"))}); }
    catch { return c.json({success:false,error:"not_found"},404); }
  });
  for (const preview of [true,false]) {
    app.post(preview ? "/api/scanner-lab/apply/preview" : "/api/scanner-lab/apply", async c => {
      const auth=requireDashboardAuth(c);
      if(!auth.ok)return auth.response;
      try {
        const { previewScannerApply, applyScannerRun }=await import("../backtesting/scannerLab/apply");
        const input=await c.req.json();
        if (preview)return c.json({success:true,preview:await previewScannerApply(dbClient,input)});
        const applied=await applyScannerRun(dbClient,input);
        scannerStatusCache=null;
        return c.json({success:true,...applied});
      }catch(e:any){
        const error=["busy","stale","saved_reload_failed","invalid_filter"].includes(e.message)?e.message:"invalid";
        return c.json({success:false,error},error==="invalid"?400:409);
      }
    });
  }
  app.post("/api/scanner-lab/run", async c => {
    const auth = requireDashboardAuth(c);
    if (!auth.ok) return auth.response;
    try {
      const input=await c.req.json();
      if(quantLabRunning)return c.json({success:false,error:"busy"},409);
      const id=await (await scannerLab()).submit(input);
      return c.json({success:true,id},202);
    } catch(e:any) {
      const error=["busy","stale","invalid_filter","research_disabled"].includes(e.message)?e.message:"invalid";
      return c.json({success:false,error},error==="busy"||error==="stale"?409:400);
    }
  });
  app.get("/api/quant-lab/runs", async (c) => {
    try {
      const { listQuantLabRuns } = await import("../backtesting/quantLabBacktester");
      const limit = Number(c.req.query("limit") || 20);
      return c.json({ success: true, runs: await listQuantLabRuns(dbClient, limit) });
    } catch (error: any) {
      return c.json({ success: false, message: error.message }, 500);
    }
  });
  app.get("/api/quant-lab/runs/:id", async (c) => {
    try {
      const { getQuantLabRun } = await import("../backtesting/quantLabBacktester");
      const record = await getQuantLabRun(c.req.param("id"), dbClient);
      if (!record) return c.json({ success: false, message: "未找到该回测记录" }, 404);
      return c.json({ success: true, ...record });
    } catch (error: any) {
      return c.json({ success: false, message: error.message }, 500);
    }
  });
  app.post("/api/quant-lab/parse-prompt", async (c) => {
    const auth = requireDashboardAuth(c);
    if (!auth.ok) return auth.response;
    try {
      const body = await c.req.json().catch(() => ({}));
      const { parsePromptToQuantLabConfig } = await import("../backtesting/quantLabLlm");
      const parsed = await parsePromptToQuantLabConfig(String(body?.prompt || ""), body?.currentConfig || {});
      return c.json({ success: true, ...parsed });
    } catch (error: any) {
      return c.json({ success: false, message: error.message }, 500);
    }
  });
  app.post("/api/quant-lab/run", async (c) => {
    const auth = requireDashboardAuth(c);
    if (!auth.ok) return auth.response;
    if (quantLabRunning || (await scannerLab()).running()) {
      return c.json({ success: false, message: "已有回测任务正在运行，请等待当前任务完成" }, 409);
    }
    quantLabRunning = true;
    try {
      const body = await c.req.json().catch(() => ({}));
      const { runQuantLabBacktest, saveQuantLabDiagnosis } = await import("../backtesting/quantLabBacktester");
      const result = await runQuantLabBacktest(body?.config || body || {}, { db: dbClient });
      let aiDiagnosis = null;
      if (body?.withAiDiagnosis === true) {
        const { diagnoseQuantLabResult } = await import("../backtesting/quantLabLlm");
        aiDiagnosis = await diagnoseQuantLabResult(result);
        await saveQuantLabDiagnosis(result.id, aiDiagnosis, dbClient);
      }
      return c.json({ success: true, result, aiDiagnosis });
    } catch (error: any) {
      return c.json({ success: false, message: error.message }, 500);
    } finally {
      quantLabRunning = false;
    }
  });
  app.post("/api/quant-lab/diagnose", async (c) => {
    const auth = requireDashboardAuth(c);
    if (!auth.ok) return auth.response;
    try {
      const body = await c.req.json().catch(() => ({}));
      const runId = String(body?.runId || "").trim();
      if (!runId) return c.json({ success: false, message: "缺少 runId" }, 400);
      const { getQuantLabRun, saveQuantLabDiagnosis } = await import("../backtesting/quantLabBacktester");
      const record = await getQuantLabRun(runId, dbClient);
      if (!record) return c.json({ success: false, message: "未找到该回测记录" }, 404);
      const { diagnoseQuantLabResult } = await import("../backtesting/quantLabLlm");
      const aiDiagnosis = await diagnoseQuantLabResult(record.result);
      await saveQuantLabDiagnosis(runId, aiDiagnosis, dbClient);
      return c.json({ success: true, aiDiagnosis });
    } catch (error: any) {
      return c.json({ success: false, message: error.message }, 500);
    }
  });
  app.post("/api/quant-lab/apply/preview", async (c) => {
    const auth = requireDashboardAuth(c);
    if (!auth.ok) return auth.response;
    try {
      const body = await c.req.json().catch(() => ({}));
      const runId = String(body?.runId || "").trim();
      if (!runId) return c.json({ success: false, message: "缺少 runId" }, 400);
      const { previewQuantLabApply } = await import("../backtesting/quantLabApply");
      const preview = await previewQuantLabApply(runId, dbClient);
      return c.json({ success: true, preview });
    } catch (error: any) {
      return c.json({ success: false, message: error.message }, 400);
    }
  });
  app.post("/api/quant-lab/apply", async (c) => {
    const auth = requireDashboardAuth(c);
    if (!auth.ok) return auth.response;
    try {
      const body = await c.req.json().catch(() => ({}));
      const runId = String(body?.runId || "").trim();
      if (!runId) return c.json({ success: false, message: "缺少 runId" }, 400);
      const { applyQuantLabRunToLive } = await import("../backtesting/quantLabApply");
      const applied = await applyQuantLabRunToLive(
        runId,
        { acknowledged: body?.acknowledged === true, forceUnsafe: body?.forceUnsafe === true },
        dbClient,
      );
      return c.json({ success: true, ...applied });
    } catch (error: any) {
      return c.json({ success: false, message: error.message }, 400);
    }
  });
  app.post("/api/quant-lab/runs/prune", async (c) => {
    const auth = requireDashboardAuth(c);
    if (!auth.ok) return auth.response;
    try {
      const body = await c.req.json().catch(() => ({}));
      const { pruneQuantLabRuns } = await import("../backtesting/quantLabBacktester");
      const deletedCount = await pruneQuantLabRuns(
        { keepApplied: body?.keepApplied !== false, keepRunId: typeof body?.keepRunId === "string" ? body.keepRunId : null },
        dbClient,
      );
      return c.json({ success: true, deletedCount, message: deletedCount > 0 ? `已清理 ${deletedCount} 条未应用草稿记录` : "没有可清理的未应用草稿记录" });
    } catch (error: any) {
      return c.json({ success: false, message: error.message }, 500);
    }
  });
  app.delete("/api/quant-lab/runs/:id", async (c) => {
    const auth = requireDashboardAuth(c);
    if (!auth.ok) return auth.response;
    try {
      const { deleteQuantLabRun } = await import("../backtesting/quantLabBacktester");
      const deleted = await deleteQuantLabRun(c.req.param("id"), dbClient);
      if (!deleted) return c.json({ success: false, message: "未找到该回测记录" }, 404);
      return c.json({ success: true, message: "已删除该条回测记录" });
    } catch (error: any) {
      return c.json({ success: false, message: error.message }, 500);
    }
  });
  app.get("/api/quant/ai-feedback", async (c) => {
    try{return c.json({success:true,feedback:await readDashboardQuantFeedback()});}catch(error:any){return c.json({success:false,message:error.message},500);}
  });
  app.route("/api/quant/research", createQuantResearchRoutes(c => {
    const auth = requireDashboardAuth(c); return auth.ok ? undefined : auth.response;
  }));
  app.route("/api/quant/holdings", createQuantHoldingRoutes(c => {
    const auth = requireDashboardAuth(c); return auth.ok ? undefined : auth.response;
  }, dbClient));
  app.route("/api/entry-sizing", createEntrySizingRoutes(c => {
    const auth = requireDashboardAuth(c); return auth.ok ? undefined : auth.response;
  }, dbClient));
  app.route('/api/ops', createOperationalReviewRoutes(c => {
    const auth = requireDashboardAuth(c); return auth.ok ? undefined : auth.response;
  }, createOperationalReviewService(dbClient, readOpsSafetySnapshot)));
  app.route('/api/decision-dispatch',createDecisionDispatchRoutes(c=>{
    const auth=requireDashboardAuth(c);return auth.ok?undefined:auth.response;
  },dbClient,options.portfolioMonitor,options.decisionReadDb));
  app.route("/api/quant/events", createQuantEventRoutes(c => {
    const auth = requireDashboardAuth(c); return auth.ok ? undefined : auth.response;
  }));
  app.route("/api/quant/rules", createQuantRuleRoutes(c => {
    const auth = requireDashboardAuth(c); return auth.ok ? undefined : auth.response;
  }));

	app.get("/api/scanner/config", async (c) => {
		try {
			const cfg = await loadScannerConfig();
			const scanner = getMarketScanner();
			const stats = scanner.getStats();
			const bootstrapQuota = await getScalpQuantBootstrapQuotaStatus(cfg.scalpBootstrapMaxOpenedTrades);
			return c.json({ success: true, config: cfg, runtime: stats, bootstrapQuota });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.patch("/api/scanner/config", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json();
			const updates = body?.updates || body || {};

			// 中文注释：白名单允许的键与基础类型校验
			const allowed = new Set([
				"minSignalGrade",
				"bridgeMinGrade",
				"llmTriggerMinGrade",
				"llmTriggerMaxPerMinute",
				"positionCycleLlmMinGrade",
				"positionCycleLlmMinScore",
				"positionCycleLlmMaxPerHour",
				"llmReviewHighValueOnly",
				"llmReviewMinForwardWinProbability",
				"llmReviewMinRiskReward",
				"llmReviewMaxUncertainty",
				"llmReviewRequireForwardPass",
				"llmOpportunityReviewEnabled",
				"llmOpportunityReviewScoreMin",
				"reflectionGateEnabled",
				"reflectionMinAccuracy",
				"reflectionMinSamples",
				"reflectionAction",
				"restEnabled",
				"wsEnabled",
				"restInterval",
				"processInterval",
				"signalCooldown",
				"maxScanSymbols",
				"blacklistDiscoveryOnly",
				"cacheTtlMs",
				"cacheMaxConcurrency",
				"cacheMinFetchIntervalMs",
				// 缓存TTL覆盖
				"fundingRateCacheTtlMs",
				"openInterestCacheTtlMs",
				// 聚合器运行配置（前端可调）
				"conflictPenalty",
				"warningPenalty",
				"penalizeEachError",
				"depsPenalty",
				"skipIfMissingDeps",
				"enableIntensityPenalty",
				"intensityThresholdScore",
				"intensityThresholdWeight",
				"errorIntensityPenalty",
				"warningIntensityPenalty",
				"enableDynamicSeverity",
				"dynamicSeverityScoreThreshold",
				"dynamicSeverityWeightThreshold",
				"temporalWindowMs",
				"temporalToleranceMode",
				"enableForwardEvaluation",
				"forwardHorizonMinutes",
				"forwardMinWinProbability",
				"forwardMinRiskReward",
				"forwardMaxUncertainty",
				"forwardWaitAsBlock",
				"forwardRegimeThresholds",
				// 扫描端 AI 自主交易配置
				"autoEnabled",
				"autoMinGrade",
				"autoForwardToTrading",
				"autoModelName",
				"autoTemperature",
				"autoMaxSteps",
				"autoMaxTokens",
				"autoMaxPositionsPerSymbol",
				"autoCooldownMs",
				"autoRateLimitPerMinute",
				"autoConfidenceThreshold",
				"autoDryRun",
				// 直接信号开仓（绕过LLM决策）
				"directOpenEnabled",
				"directOpenMinGrade",
				"directOpenRequireDirection",
				"directOpenUseEntryWindow",
				"directOpenMaxLeverage",
				"directOpenMaxPositionPercent",
				"directOpenCooldownMs",
				"directOpenRateLimitPerMinute",
				"directOpenBlockedRegimes",
				"directOpenPerformanceGuardEnabled",
				"directOpenPerformanceMinSamples",
				"directOpenPerformanceWindowSize",
				"directOpenPerformanceMaxConsecutiveLosses",
				"directOpenPerformanceMinProfitFactor",
				// 分层扫描配置（通用接口也允许更新）
				// 中文注释：允许通过 /api/scanner/config 直接更新分层扫描相关字段，避免前端调用专用路由不一致导致保存失败
				"directOpenRankingEnabled",
				"directOpenRankingWindowMs",
				"directOpenTopN",
				"directOpenMaxPerDirection",
				"directOpenMaxPerCluster",
				"shortCycleFrequencyEnabled",
				"shortCycleLlmFallbackEnabled",
				"shortCycleFrequencyMode",
				"scalpDirectOpenCooldownMs",
				"shortTermDirectOpenCooldownMs",
				"shortCycleRateLimitPerMinute",
				"shortCycleLossWindowMinutes",
				"shortCycleMaxRecentLosses",
				"shortCycleLossPauseMinutes",
				"scalpQuantEnabled",
				"scalpQuantExecutionMode",
				"scalpQuantMinScore",
				"scalpQuantCooldownMs",
				"scalpQuantMaxPerMinute",
				"scalpQuantTopN",
				"scalpQuantRankingWindowMs",
				"scalpQuantLlmFallbackEnabled",
				"scalpQuantAggressiveDirectEnabled",
				"scalpPaperValidationEnabled",
				"scalpTestnetValidationEnabled",
				"scalpQuantShortBackoffMs",
				"scalpBootstrapMaxOpenedTrades",
				"scalpRiskMaxLeverage",
				"scalpRiskMaxPositionPercent",
				"scalpRiskStopLossPct",
				"scalpRiskTakeProfitPct",
				"scalpRiskMaxConsecutiveLosses",
				"scalpRiskLossPauseMinutes",
				"scalpRiskMaxDailyLossUsdt",
				"scalpOptimizationReviewEnabled",
				"scalpOptimizationIntervalMinutes",
				"scalpOptimizationWindowMinutes",
				"scalpOptimizationReviewLimit",
				"scalpOptimizationUseLlm",
				"scalpAutoDirectEnabled",
				"scalpAutoDirectAllowMainnet",
				"scalpAutoDirectMinClosedTrades",
				"scalpAutoDirectMinWinRate",
				"scalpAutoDirectMinNetPnlUsdt",
				"scalpAutoReviewOnUnfavorable",
				"scalpAutoApplyLlmGuardUpdates",
				"tieredScanEnabled",
				"tieredCoarseInterval",
				"tieredFineInterval",
				"tieredPoolSize",
				"tieredMinVolume",
				"tieredMaxSpreadPct",
				...Object.keys(DISCOVERY_FIELDS),
			]);
			const entries = Object.entries(updates).filter(([k]) => allowed.has(k));
			if (entries.length === 0)
				return c.json({ success: false, message: "无允许更新的键" }, 400);
			const allowedUpdates = Object.fromEntries(
				entries,
			) as Partial<ScannerRuntimeConfig>;

			// 中文注释：保存到数据库
			try { validateDiscoveryConfig(allowedUpdates); } catch (error: any) {
				return c.json({ success: false, message: error.message }, 400);
			}
			await saveScannerConfig(allowedUpdates);

			// 中文注释：应用到运行实例
			const scanner = getMarketScanner();
			const cfgNow = await loadScannerConfig();
			applyScannerConfigToInstance(scanner, cfgNow);

			// 中文注释：通知配置变更（用于桥接监听动态更新）
			try {
				scannerEventBus.emit("config:scanner_updated");
			} catch {}

			return c.json({ success: true, config: cfgNow });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	/**
	 * 最新信号流（SSE）
	 * 中文注释：通过服务器推送事件实时下发新生成的市场信号
	 */
	app.get("/api/scanner/signals/stream", async (c) => {
		const encoder = new TextEncoder();
		const qMinGrade = (c.req.query("minGrade") || "").trim().toUpperCase() as
			| "S"
			| "A"
			| "B"
			| "C"
			| "";
		const qSymbol = (c.req.query("symbol") || "").trim().toUpperCase();
		const qShowCandidates =
			(c.req.query("showCandidates") || "true").trim().toLowerCase() !==
			"false";

		const gradeOrder: Record<string, number> = { S: 4, A: 3, B: 2, C: 1 };
		const meetsMin = (grade: "S" | "A" | "B" | "C") => {
			if (!qMinGrade) return true;
			return gradeOrder[grade] >= gradeOrder[qMinGrade];
		};
		const symbolPass = (sym: string) => {
			if (!qSymbol) return true;
			return String(sym || "")
				.toUpperCase()
				.includes(qSymbol);
		};
		const estimateCandidateGrade = (candidate: any): "S" | "A" | "B" | "C" => {
			// 中文注释：候选评分估算采用加权平均，并对仅有一个过滤器命中进行降级保护（上限85分）
			const list = Array.isArray(candidate.filterResults)
				? candidate.filterResults
				: [];
			let totalW = 0,
				sum = 0;
			for (const r of list) {
				const w = Number(r.filterWeight || 1);
				const sc = Number(r.score || 0);
				totalW += w;
				sum += sc * w;
			}
			let est = totalW > 0 ? sum / totalW : 0;
			const matchedCount = list.length;
			if (matchedCount < 2) {
				est = Math.min(est, 85);
			}
			if (est >= 90) return "S";
			if (est >= 75) return "A";
			if (est >= 60) return "B";
			return "C";
		};

		// 中文注释：创建可读流并在连接时绑定事件监听
		const stream = new ReadableStream({
			start(controller) {
				// 中文注释：发送SSE数据
				const send = (event: any) => {
					const payload = `data: ${JSON.stringify(event)}\n\n`;
					controller.enqueue(encoder.encode(payload));
				};

				// 中文注释：单个信号事件
				const onSignal = (signal: any) => {
					try {
						if (!symbolPass(signal.symbol)) return;
						if (!meetsMin(signal.grade)) return;
						send({ type: "signal", signal });
					} catch {}
				};

				// 中文注释：批量信号事件
				const onSignals = (signals: any[]) => {
					try {
						const filtered = (signals || []).filter(
							(s) => symbolPass(s.symbol) && meetsMin(s.grade),
						);
						if (filtered.length > 0)
							send({ type: "signals", signals: filtered });
					} catch {}
				};
				const onCandidates = (candidates: any[]) => {
					try {
						if (!qShowCandidates) return;
						const filtered = (candidates || []).filter(
							(c) =>
								symbolPass(c.symbol) && meetsMin(estimateCandidateGrade(c)),
						);
						if (filtered.length > 0)
							send({ type: "candidates", candidates: filtered });
					} catch {}
				};
				const onForwardEvaluation = (event: any) => {
					try {
						if (!qShowCandidates) return;
						const candidate = event?.candidate || {};
						if (!symbolPass(candidate.symbol)) return;
						const grade = event?.grade || estimateCandidateGrade(candidate);
						if (!meetsMin(grade)) return;
						send({
							type: "forward_evaluation",
							candidate: {
								...candidate,
								score: event?.score,
								grade,
								metadata: {
									...(candidate.metadata || {}),
									_forwardEvaluation: event?.evaluation,
								},
							},
						});
					} catch {}
				};

				// 中文注释：绑定事件
				scannerEventBus.on("scanner:signal", onSignal);
				scannerEventBus.on("scanner:signals", onSignals);
				scannerEventBus.on("scanner:candidates", onCandidates);
				scannerEventBus.on("scanner:forward_evaluation", onForwardEvaluation);

				// 中文注释：客户端断开时清理监听并关闭流
				const abort = (c.req as any).raw?.signal;
				if (abort) {
					abort.addEventListener("abort", () => {
						scannerEventBus.off("scanner:signal", onSignal);
						scannerEventBus.off("scanner:signals", onSignals);
						scannerEventBus.off("scanner:candidates", onCandidates);
						scannerEventBus.off(
							"scanner:forward_evaluation",
							onForwardEvaluation,
						);
						try {
							controller.close();
						} catch {}
					});
				}
			},
			cancel() {
				// 中文注释：备用清理逻辑
			},
		});

		return new Response(stream, {
			headers: {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-cache",
				Connection: "keep-alive",
			},
		});
	});

	/**
	 * AI 终端消息流（SSE）
	 * 中文注释：将提示词与触发上下文实时推送到指定终端窗口（默认 0-892）
	 */
	app.get("/api/ai/terminal/stream", async (c) => {
		const encoder = new TextEncoder();
		const qId = (c.req.query("id") || "0-892").trim();

		const stream = new ReadableStream({
			start(controller) {
				const send = (event: any) => {
					try {
						const payload = `data: ${JSON.stringify(event)}\n\n`;
						controller.enqueue(encoder.encode(payload));
					} catch {}
				};

				const onMsg = (evt: any) => {
					try {
						if (!evt || (qId && String(evt.terminalId || "") !== qId)) return;
						send({
							type: evt.type || "message",
							payload: evt.payload || {},
							terminalId: evt.terminalId || qId,
						});
					} catch {}
				};

				scannerEventBus.on("ai:terminal", onMsg as any);

				const abort = (c.req as any).raw?.signal;
				if (abort) {
					abort.addEventListener("abort", () => {
						scannerEventBus.off("ai:terminal", onMsg as any);
						try {
							controller.close();
						} catch {}
					});
				}
			},
		});

		return new Response(stream, {
			headers: {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-cache",
				Connection: "keep-alive",
			},
		});
	});

	/**
	 * 获取信号去重器配置
	 */
	app.get("/api/scanner/deduplicator", async (c) => {
		try {
			const scanner = getMarketScanner();
			const cfg = scanner.getDeduplicatorConfig();
			return c.json({ success: true, config: cfg });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	/**
	 * 更新信号去重器配置（需要认证）
	 */
	app.patch("/api/scanner/deduplicator", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json();
			const updates = body?.updates || body || {};

			const scanner = getMarketScanner();
			scanner.updateDeduplicatorConfig(updates);

			// 中文注释：持久化保存到 system_config，并应用到运行实例以确保一致
			try {
				const cfgPayload: any = {
					dedupCooldownMs: updates.cooldownMs,
					dedupCooldownByGrade: updates.cooldownByGrade,
					dedupCleanupInterval: updates.cleanupInterval,
					dedupMinScoreDelta: updates.minScoreDelta,
					dedupGradeUpgradeBypass: updates.gradeUpgradeBypass,
					dedupFingerprintByFilters: updates.fingerprintByFilters,
				};
				// 过滤 undefined，避免覆盖为字符串 "undefined"
				Object.keys(cfgPayload).forEach((k) => {
					if (cfgPayload[k] === undefined) delete cfgPayload[k];
				});
				if (Object.keys(cfgPayload).length > 0) {
					const {
						saveScannerConfig,
						loadScannerConfig,
						applyScannerConfigToInstance,
					} = await import("../scanner/config");
					await saveScannerConfig(cfgPayload);
					const advSync: Record<string, string> = {};
					if (updates.minScoreDelta !== undefined) advSync.SCANNER_DEDUP_MIN_SCORE_DELTA = String(updates.minScoreDelta);
					if (updates.gradeUpgradeBypass !== undefined) advSync.SCANNER_DEDUP_GRADE_UPGRADE_BYPASS = String(Boolean(updates.gradeUpgradeBypass));
					if (Object.keys(advSync).length > 0) await syncRuntimeBackedAdvancedSettings(dbClient, advSync);
					const cfgNow = await loadScannerConfig();
					applyScannerConfigToInstance(scanner, cfgNow);
				}
				try {
					scannerEventBus.emit("config:scanner_updated");
				} catch {}
			} catch {}

			return c.json({ success: true });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	/**
	 * 启动扫描器（需要认证）
	 */
	app.post("/api/scanner/signal-pipeline", async (c) => {
		try {
			const auth = requireDashboardAuth(c);
			if (!auth.ok) return auth.response;
			const body = await c.req.json().catch(() => ({}));
			const enabled = body?.enabled === true || String(body?.enabled).trim().toLowerCase() === "true";
			const value = enabled ? "true" : "false";
			await syncRuntimeBackedAdvancedSettings(dbClient, {
				SCANNER_SIGNAL_PIPELINE_ENABLED: value,
			});
			scannerStatusCache = null;
			return c.json({
				success: true,
				enabled,
				message: enabled ? "信号扫描过滤管线已开启" : "信号扫描过滤管线已关闭（不影响 15m 量化与 4H 趋势引擎）",
			});
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/scanner/start", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			if (!(await isTradingLoopsEnabled())) {
				const stoppedServices = await stopAutomatedTradingLoops("自动交易循环总开关已关闭，拒绝启动扫描器");
				return c.json(
					{
						success: false,
						message: "自动交易循环总开关已关闭，无法启动市场扫描器",
						stoppedServices,
					},
					409,
				);
			}

			await setOperationMode("market_scanner");
			deferAutomatedServiceStart();

			logger.info("Market Scanner 已通过 API 安排启动");

			return c.json({
				success: true,
				message: "扫描器已安排启动",
				startingServices: ["市场扫描器", "信号监控", "扫描桥接"],
			});
		} catch (error: any) {
			logger.error("启动扫描器失败:", error);
			return c.json(
				{
					success: false,
					message: error.message,
				},
				500,
			);
		}
	});

	/**
	 * 停止扫描器（需要认证）
	 */
	app.post("/api/scanner/stop", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			await setOperationMode("trading_loop");
      const enabled = await isTradingLoopsEnabled();
      if (enabled) deferAutomatedServiceStart();
      else await stopAutomatedTradingLoops("自动交易循环总开关已关闭");
      return c.json({
        success: true,
        message: enabled ? "已安排从扫描器切换到交易循环" : "扫描器已停止",
        startingServices: enabled ? ["LLM循环", "信号监控"] : [],
      });
		} catch (error: any) {
			logger.error("停止扫描器失败:", error);
			return c.json(
				{
					success: false,
					message: error.message,
				},
				500,
			);
		}
	});

	/**
	 * 获取所有过滤器列表
	 */
	app.get("/api/scanner/filters", async (c) => {
		try {
			const scanner = getMarketScanner();
			const registry = scanner.getFilterRegistry();

			const filters = registry.getAll().map((filter) => ({
				id: filter.config.id,
				name: filter.config.name,
				enabled: filter.config.enabled,
				weight: filter.config.weight,
				params: filter.config.params,
				schema: filter.getParamsSchema ? filter.getParamsSchema() : [],
			}));

			return c.json({
				success: true,
				filters,
			});
		} catch (error: any) {
			return c.json(
				{
					success: false,
					error: error.message,
				},
				500,
			);
		}
	});

	/**
	 * 更新过滤器配置（需要认证）
	 */
	app.patch("/api/scanner/filters/:filterId", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const filterId = c.req.param("filterId");
			const body = await c.req.json();
			const updates: Partial<FilterConfig> = body?.updates || body || {};

			if (!filterId) {
				return c.json(
					{
						success: false,
						message: "缺少 filterId 参数",
					},
					400,
				);
			}

			const scanner = getMarketScanner();
			const success = scanner.updateFilterConfig(filterId, updates);

			if (!success) {
				return c.json(
					{
						success: false,
						message: `更新过滤器失败: ${filterId}`,
					},
					404,
				);
			}

			try {
				const persistedConfig = scanner.getPersistableFilterConfig(filterId);
				if (persistedConfig) await upsertScannerFilterConfig(persistedConfig);
			} catch {}
			logger.info(`过滤器 ${filterId} 配置已更新`, updates);

			return c.json({
				success: true,
				message: `过滤器 ${filterId} 已更新`,
			});
		} catch (error: any) {
			logger.error("更新过滤器配置失败:", error);
			return c.json(
				{
					success: false,
					message: error.message,
				},
				500,
			);
		}
	});

	/**
	 * 启用过滤器（需要认证）
	 */
	app.post("/api/scanner/filters/:filterId/enable", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const filterId = c.req.param("filterId");

			const scanner = getMarketScanner();
			const success = scanner.setFilterEnabled(filterId, true);

			if (!success) {
				return c.json(
					{
						success: false,
						message: `启用过滤器失败: ${filterId}`,
					},
					404,
				);
			}

			try {
				const persistedConfig = scanner.getPersistableFilterConfig(filterId);
				if (persistedConfig) await upsertScannerFilterConfig(persistedConfig);
			} catch {}
			logger.info(`过滤器 ${filterId} 已启用`);

			return c.json({
				success: true,
				message: `过滤器 ${filterId} 已启用`,
			});
		} catch (error: any) {
			return c.json(
				{
					success: false,
					message: error.message,
				},
				500,
			);
		}
	});

	/**
	 * 禁用过滤器（需要认证）
	 */
	app.post("/api/scanner/filters/:filterId/disable", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const filterId = c.req.param("filterId");

			const scanner = getMarketScanner();
			const success = scanner.setFilterEnabled(filterId, false);

			if (!success) {
				return c.json(
					{
						success: false,
						message: `禁用过滤器失败: ${filterId}`,
					},
					404,
				);
			}

			try {
				const persistedConfig = scanner.getPersistableFilterConfig(filterId);
				if (persistedConfig) await upsertScannerFilterConfig(persistedConfig);
			} catch {}
			logger.info(`过滤器 ${filterId} 已禁用`);

			return c.json({
				success: true,
				message: `过滤器 ${filterId} 已禁用`,
			});
		} catch (error: any) {
			return c.json(
				{
					success: false,
					message: error.message,
				},
				500,
			);
		}
	});

	/**
	 * 获取信号历史记录（从数据库）
	 */
	app.get("/api/scanner/signals", async (c) => {
		try {
			const page = Number.parseInt(c.req.query("page") || "1");
			const pageSize = Number.parseInt(c.req.query("pageSize") || "20");
			const offset = Math.max(0, (page - 1) * pageSize);
			const grade = (c.req.query("grade") || "").trim();
			const symbol = (c.req.query("symbol") || "").trim();

			const whereClauses: string[] = [];
			const whereArgs: any[] = [];

			if (grade) {
				whereClauses.push("grade = ?");
				whereArgs.push(grade);
			}
			if (symbol) {
				whereClauses.push("symbol = ?");
				whereArgs.push(symbol);
			}

			const whereSql = whereClauses.length
				? `WHERE ${whereClauses.join(" AND ")}`
				: "";

			const result = await dbClient.execute({
				sql: `SELECT * FROM market_signals ${whereSql}
              ORDER BY timestamp DESC
              LIMIT ? OFFSET ?`,
				args: [...whereArgs, pageSize, offset],
			});

			const countRes = await dbClient.execute({
				sql: `SELECT COUNT(*) AS total FROM market_signals ${whereSql}`,
				args: whereArgs,
			});
			const total = (countRes.rows[0] as any).total || 0;

			const cardView = c.req.query("view") === "card";
			const signals = result.rows.map((row: any) => {
				const metadata = JSON.parse(row.metadata || "{}");
				const direction = String(metadata?.direction || "").toLowerCase();
				return {
					id: row.id,
					symbol: row.symbol,
					timestamp: row.timestamp,
					score: Number.parseFloat(row.score || "0"),
					grade: row.grade,
					filters: JSON.parse(row.filters || "[]"),
					metadata: cardView ? scannerCardMetadata(metadata) : metadata,
					processed: Boolean(row.processed),
					createdAt: row.created_at,
					triggerPrice: Number.parseFloat(String(metadata?.trigger_price ?? metadata?.price ?? 0)) || 0,
					direction: direction === "long" || direction === "short" ? direction : null,
				};
			});

			return c.json({
				success: true,
				signals,
				page,
				pageSize,
				total,
			});
		} catch (error: any) {
			logger.error("获取信号历史失败:", error);
			return c.json(
				{
					success: false,
					error: error.message,
				},
				500,
			);
		}
	});

	/**
	 * 获取最近被前瞻评估等待/阻止的候选，供前端复盘阈值使用。
	 */
	app.get("/api/scanner/forward-evaluations", async (c) => {
		try {
			const pageSize = Number.parseInt(c.req.query("pageSize") || "20");
			const evaluations = await getRecentForwardEvaluations(pageSize);
			return c.json({ success: true, evaluations: c.req.query("view") === "card"
				? evaluations.map(scannerCandidateCard) : evaluations });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/scanner/signal-attribution", async (c) => {
		try {
			const limit = Math.max(
				1,
				Math.min(500, Number.parseInt(c.req.query("limit") || "100", 10) || 100),
			);
			const offset = Math.max(0, Number.parseInt(c.req.query("offset") || "0", 10) || 0);
			return c.json({
				success: true,
				attribution: await getScannerSignalAttribution({
					limit,
					offset,
					symbol: c.req.query("symbol") || "",
					route: c.req.query("route") || "",
				}),
			});
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/scanner/reflection", async (c) => {
		try {
			const limit = Math.max(
				1,
				Math.min(5000, Number.parseInt(c.req.query("limit") || "1000", 10)),
			);
			const summary = await getSignalReflectionSummary(limit);
			return c.json({ success: true, summary });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/scanner/reflection/run", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json().catch(() => ({}));
			const summary = await runSignalReflection({
				horizonMinutes: Number.parseInt(String(body?.horizonMinutes || "60"), 10),
				limit: Number.parseInt(String(body?.limit || "500"), 10),
				overwrite: true,
			});
			return c.json({ success: true, summary });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	/**
	 * 获取前瞻评估校准汇总，用于观察预测胜率和真实走势是否匹配。
	 */
	app.get("/api/scanner/forward-calibration", async (c) => {
		try {
			const pageSize = Number.parseInt(c.req.query("pageSize") || "500");
			const summary = await getForwardCalibrationSummary(pageSize);
			return c.json({ success: true, summary });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.route('/api/scanner/forward-outcome-report', createForwardOutcomeReportRoutes());
	app.route('/api/ai/efficiency', createAiEfficiencyRoutes(options.decisionReadDb ?? dbClient, c => {
		const auth = requireDashboardAuth(c);
		return auth.ok ? undefined : auth.response;
	}));

	app.get("/api/scanner/forward-symbol-regime-validation", async (c) => {
		try {
			const pageSize = Number.parseInt(c.req.query("pageSize") || "1000");
			const validation = await getForwardSymbolRegimeValidation(pageSize);
			return c.json({ success: true, validation });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/backtest/intelligent", async (c) => {
		try {
			const [state, history] = await Promise.all([
				getBacktestState(),
				getBacktestHistory(10, { overview: c.req.query("overview") === "true" }),
			]);
			return c.json({ success: true, state, history });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

  registerBacktestArtifactRoutes(app, { authorize: requireDashboardAuth, getRun: getBacktestRunById });
  app.get("/api/backtest/intelligent/compare", async c => {
    const auth = requireDashboardAuth(c);
    if (!auth.ok) return auth.response;
    const ids = [Number(c.req.query('leftRunId')), Number(c.req.query('rightRunId'))];
    if (ids.some(id => !Number.isSafeInteger(id) || id < 1)) return c.json({ success: false, message: '实验 ID 无效' }, 400);
    const [left, right] = await Promise.all(ids.map(id => getBacktestRunById(id)));
    if (!left?.result || !right?.result) return c.json({ success: false, message: '实验不存在' }, 404);
    return c.json({ success: true, comparison: compareBacktests(left.result, right.result) });
  });
  app.get("/api/backtest/intelligent/runs/:runId/manifest", async c => {
    const auth = requireDashboardAuth(c);
    if (!auth.ok) return auth.response;
    const id = Number(c.req.param('runId'));
    if (!Number.isSafeInteger(id) || id < 1) return c.json({ success: false, message: '实验 ID 无效' }, 400);
    const run = await getBacktestRunById(id);
    if (!run) return c.json({ success: false, message: '实验不存在' }, 404);
    return c.json({ success: true, manifest: run.result?.manifest ?? null, evidence: run.result?.evidence ?? { status: 'legacy_unknown' } });
  });

	app.get("/api/backtest/intelligent/jobs", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const token = getDashboardBacktestToken();
			await abandonStaleAgentJobs("backtest");
			const jobs = await listAgentJobsForToken(token, "backtest", Number.parseInt(c.req.query("limit") || "20", 10));
			return c.json({ success: true, jobs });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/backtest/intelligent/jobs", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			if (!canAcceptBackgroundJob()) {
				return c.json({ success: false, message: "后台作业队列已满，请稍后重试", runner: getBackgroundJobRunnerStats() }, 429);
			}
			const body = await c.req.json().catch(() => ({}));
			const token = getDashboardBacktestToken();
			const payload = {
				...body,
				config: {
					...(body?.config || {}),
					autoApply: false,
				},
			};
			const job = await createAgentJob({
				token,
				kind: "backtest",
				requestPayload: payload,
			});
			scheduleAgentJobExecution(job.jobId, payload);
			return c.json({ success: true, job }, 202);
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/backtest/intelligent/jobs/:jobId", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const token = getDashboardBacktestToken();
			await abandonStaleAgentJobs("backtest");
			const job = await getAgentJobForToken(String(c.req.param("jobId") || ""), token);
			if (!job) return c.json({ success: false, message: "回测任务不存在或无权访问" }, 404);
			return c.json({ success: true, job });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/backtest/intelligent/jobs/:jobId/stream", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		const token = getDashboardBacktestToken();
		const jobId = String(c.req.param("jobId") || "");
		const firstJob = await getAgentJobForToken(jobId, token);
		if (!firstJob) return c.json({ success: false, message: "回测任务不存在或无权访问" }, 404);
		let closed = false;
		let timer: ReturnType<typeof setInterval> | undefined;
		const stream = new ReadableStream({
			start(controller) {
				const send = (event: string, data: unknown) => {
					if (closed) return;
					controller.enqueue(encodeAgentJobSse(event, data));
				};
				const close = () => {
					if (closed) return;
					closed = true;
					if (timer) clearInterval(timer);
					controller.close();
				};
				let lastSignature = "";
				const publish = async () => {
					try {
						const job = await getAgentJobForToken(jobId, token);
						if (!job) {
							send("error", { success: false, message: "回测任务不存在或无权访问", jobId });
							close();
							return;
						}
						const signature = JSON.stringify({ status: job.status, progress: job.progress, error: job.error, finishedAt: job.finishedAt });
						if (signature !== lastSignature) {
							lastSignature = signature;
							send("progress", { success: true, job });
						}
						if (isAgentJobTerminal(job.status)) {
							send("complete", { success: true, job });
							close();
						}
					} catch (error: any) {
						send("error", { success: false, message: String(error?.message || error), jobId });
						close();
					}
				};
				timer = setInterval(publish, 1000);
				send("progress", { success: true, job: firstJob });
				if (isAgentJobTerminal(firstJob.status)) {
					send("complete", { success: true, job: firstJob });
					close();
					return;
				}
				void publish();
			},
			cancel() {
				closed = true;
				if (timer) clearInterval(timer);
			},
		});
		return new Response(stream, {
			headers: {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-cache",
				Connection: "keep-alive",
			},
		});
	});

	app.post("/api/backtest/intelligent/jobs/:jobId/cancel", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const token = getDashboardBacktestToken();
			const { job, cancelled } = await cancelQueuedAgentJob(String(c.req.param("jobId") || ""), token);
			if (!job) return c.json({ success: false, message: "回测任务不存在或无权访问" }, 404);
			if (!cancelled) return c.json({ success: false, message: "只有 queued 状态的回测任务可以取消", job }, 409);
			return c.json({ success: true, job });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/backtest/intelligent/jobs/:jobId/retry", async (c) => {
		const auth = requireDashboardAuth(c);
		if (!auth.ok) return auth.response;
		try {
			const token = getDashboardBacktestToken();
			const sourceJobId = String(c.req.param("jobId") || "");
			if (!canAcceptBackgroundJob()) {
				return c.json({ success: false, message: "后台作业队列已满，请稍后重试", runner: getBackgroundJobRunnerStats() }, 429);
			}
			const retry = await createRetryAgentJob(sourceJobId, token);
			if (!retry.sourceJob) return c.json({ success: false, message: "回测任务不存在或无权访问" }, 404);
			if (!retry.retried || !retry.job || !retry.requestPayload) {
				return c.json({ success: false, message: "只有 failed/cancelled/abandoned 状态的回测任务可以重试", reason: retry.reason, job: retry.sourceJob }, 409);
			}
			const newJobId = String(retry.job.job_id || retry.job.jobId || "");
			scheduleAgentJobExecution(newJobId, retry.requestPayload);
			const job = await getAgentJobForToken(newJobId, token);
			return c.json({ success: true, job, retryOf: sourceJobId }, 202);
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/backtest/strategy-specs", async (c) => {
		try {
			const limit = Number.parseInt(c.req.query("limit") || "50", 10);
			const specs = await getStrategySpecVersions(limit);
			return c.json({ success: true, specs });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/backtest/strategy-spec-applications", async (c) => {
		try {
			const limit = Number.parseInt(c.req.query("limit") || "50", 10);
			const applications = await getStrategySpecApplications(limit);
			return c.json({ success: true, applications });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/backtest/strategy-spec-lifecycle", async (c) => {
		try {
			const limit = Number.parseInt(c.req.query("limit") || "20", 10);
			const lifecycle = await getStrategySpecLifecycle(limit);
			return c.json({ success: true, lifecycle });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/backtest/strategy-spec-comparison", async (c) => {
		try {
			const limit = Number.parseInt(c.req.query("limit") || "30", 10);
			const comparison = await getStrategySpecComparison(limit);
			return c.json({ success: true, comparison });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/backtest/strategy-specs/:id", async (c) => {
		try {
			const spec = await getStrategySpecVersion(String(c.req.param("id") || ""));
			if (!spec) return c.json({ success: false, message: "StrategySpec 不存在" }, 404);
			return c.json({ success: true, spec });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/backtest/strategy-specs/:id/apply", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json().catch(() => ({}));
			const application = await applyStrategySpecVersion(
				String(c.req.param("id") || ""),
				Boolean(body?.force),
				body?.expectation,
			);
			return c.json({
				success: true,
				application,
				state: await getBacktestState(),
				history: await getBacktestHistory(10),
			});
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.patch("/api/backtest/intelligent/config", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json();
			const config = await saveBacktestConfig(body?.config || body || {});
			return c.json({ success: true, config });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/backtest/intelligent/run", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json().catch(() => ({}));
			const result = await runBacktestNow(body?.config || {});
			return c.json({ success: true, result, state: await getBacktestState() });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/backtest/intelligent/preview", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json().catch(() => ({}));
			const preview = await previewBacktestApplication(body || {});
			return c.json({ success: true, preview });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/backtest/intelligent/fetch-data", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json().catch(() => ({}));
			const dataset = await fetchBacktestDataset(body?.config || {});
			return c.json({ success: true, dataset, state: await getBacktestState() });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/backtest/intelligent/collect-data", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json().catch(() => ({}));
			const dataset = await collectBacktestDataNow(body?.config || {});
			return c.json({ success: true, dataset, state: await getBacktestState() });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/backtest/intelligent/repair-data", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json().catch(() => ({}));
			const dataset = await repairBacktestDataset(body?.config || {});
			return c.json({ success: true, dataset, state: await getBacktestState() });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/backtest/intelligent/clear-data", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json().catch(() => ({}));
			const dataset = await clearBacktestDataset(body?.config || {});
			return c.json({ success: true, dataset, state: await getBacktestState() });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/backtest/intelligent/smoke", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json().catch(() => ({}));
			const dataset = await buildBacktestSmokeReport(body?.config || {});
			return c.json({ success: true, dataset, state: await getBacktestState() });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/backtest/intelligent/check-data", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json().catch(() => ({}));
			const dataset = await checkBacktestDataset(body?.config || {});
			return c.json({ success: true, dataset, state: await getBacktestState() });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/backtest/intelligent/apply", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json().catch(() => ({}));
			await applyLastBacktestResult(Boolean(body?.force), body?.expectation);
			return c.json({ success: true, state: await getBacktestState() });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/backtest/intelligent/candidates/:index/apply", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const index = Number.parseInt(c.req.param("index"), 10);
			if (!Number.isFinite(index)) return c.json({ success: false, message: "候选方案序号无效" }, 400);
			const body = await c.req.json().catch(() => ({}));
			await applyBacktestCandidate(index, Boolean(body?.force), body?.expectation);
			return c.json({ success: true, state: await getBacktestState(), history: await getBacktestHistory(10) });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/backtest/intelligent/history/:id/apply", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const id = Number.parseInt(c.req.param("id"), 10);
			if (!Number.isFinite(id)) return c.json({ success: false, message: "历史回测ID无效" }, 400);
			const body = await c.req.json().catch(() => ({}));
			await applyBacktestRun(id, Boolean(body?.force), body?.expectation);
			return c.json({ success: true, state: await getBacktestState(), history: await getBacktestHistory(10) });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.delete("/api/backtest/intelligent/history/:id", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const id = Number.parseInt(c.req.param("id"), 10);
			if (!Number.isFinite(id)) return c.json({ success: false, message: "历史回测ID无效" }, 400);
			await deleteBacktestRun(id);
			return c.json({ success: true, history: await getBacktestHistory(10), state: await getBacktestState() });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	/**
	 * 清理市场信号（需要认证）
	 * 支持参数：
	 * - all: boolean            是否清空全部记录（为 true 时可叠加 symbol/grade 过滤）
	 * - days: number            清理早于 N 天的记录（默认30，all=false 时生效）
	 * - symbol: string          仅清理指定交易对（如 "BTC" 或 "BTC-USDT"）
	 * - grade: 'S'|'A'|'B'|'C'  仅清理指定等级
	 * - dry: boolean            默认 true，仅预览数量；真正删除必须显式 dry=false
	 * - includeDerived: boolean 是否同时清理 gate/attribution/forward 派生诊断表
	 * - tables: string[]        可选，限制清理目标表
	 * - retentionDays: object   可选，覆盖各诊断表默认保留期
	 */
	app.post("/api/scanner/signals/cleanup", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json();
			const cleanup = await cleanupScannerData(dbClient, {
				all: Boolean(body?.all),
				days: body?.days,
				symbol: body?.symbol,
				grade: body?.grade,
				dry: body?.dry === false ? false : true,
				includeDerived: Boolean(body?.includeDerived),
				tables: body?.tables,
				retentionDays: body?.retentionDays,
			});

			return c.json({
				success: true,
				matchedCount: cleanup.matchedCount,
				deletedCount: cleanup.deletedCount,
				mode: cleanup.mode,
				dry: cleanup.dry,
				tables: cleanup.tables,
			});
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.get("/api/scanner/symbol-filter/ranking", async (c) => {
		const bearer = c.req.header("Authorization") || "";
		const auth = verifyToken(bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined, process.env.CLOSE_POSITION_PASSWORD || "");
		if (!auth.ok) return c.json({ success: false, message: auth.message }, 403);
		const metric = whitelistMetrics.find(value => value === c.req.query("metric"));
		const limit = Number(c.req.query("limit"));
		if (!metric || !Number.isInteger(limit) || limit < 1 || limit > 200)
			return c.json({ success: false, message: "请选择有效榜单，数量须为 1–200 的整数。" }, 400);
		try {
			const env = quantEnvironment();
			const client = createExchangeClientForExecutionMode(env.network);
			const [symbols, rows] = await Promise.all([
				getTradableBaseSymbols(), client.getWhitelistRankingTickers(metric === "spread"),
			]);
			if (env.id !== quantEnvironment().id) throw new Error("交易环境已切换，请重新拉取。");
			if (!symbols.length || !Array.isArray(rows) || !rows.length) throw new Error("交易所合约或行情数据暂不可用，请重试。");
			const allowed = new Set(symbols.filter(shouldIncludeInScannerUniverse));
			return c.json({ success: true, exchange: env.exchange, network: env.network,
				symbols: rankWhitelistSymbols(env.exchange, rows, allowed, metric, limit) });
		} catch (error) {
			logger.warn("读取白名单榜单失败", error);
			return c.json({ success: false, message: "无法获取当前交易环境的合约行情，请检查连接后重试。" }, 503);
		}
	});

	/**
	 * 获取符号过滤配置
	 */
	app.get("/api/scanner/symbol-filter", async (c) => {
		try {
			const mode = await getSymbolFilterMode();
			const whitelist = await getWhitelist();
			const blacklist = await getBlacklist();
			const discovered = getDiscoveredSymbols();
			const scannerConfig = await loadScannerConfig();

			return c.json({
				success: true,
				config: {
					mode,
					whitelist,
					blacklist,
					discoveredSymbols: discovered,
					discoveredCount: discovered.length,
					scannerConfig,
				},
			});
		} catch (error: any) {
			logger.error("获取符号过滤配置失败:", error);
			return c.json(
				{
					success: false,
					error: error.message,
				},
				500,
			);
		}
	});

	/**
	 * 更新符号过滤配置（需要认证）
	 */
	app.patch("/api/scanner/symbol-filter", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json();
			const { mode, whitelist, blacklist, scannerConfig } = body;
			try { validateDiscoveryConfig(scannerConfig || {}); } catch (error: any) {
				return c.json({ success: false, message: error.message }, 400);
			}

			const now = new Date().toISOString();
			const updates: Array<{ key: string; value: string }> = [];

			if (mode && (mode === "whitelist" || mode === "blacklist")) {
				updates.push({ key: "runtime:SYMBOL_FILTER_MODE", value: mode });
			}

			if (Array.isArray(whitelist)) {
				const wl = whitelist
					.map((s) => String(s).trim().toUpperCase())
					.filter(Boolean)
					.join(",");
				updates.push({ key: "runtime:TRADING_SYMBOLS", value: wl });
			}

			if (Array.isArray(blacklist)) {
				const bl = blacklist
					.map((s) => String(s).trim().toUpperCase())
					.filter(Boolean)
					.join(",");
				updates.push({ key: "runtime:SYMBOL_BLACKLIST", value: bl });
			}

			// 批量更新数据库
			for (const { key, value } of updates) {
				await dbClient.execute({
					sql: `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)`,
					args: [key, value, now],
				});
			}

			// 刷新缓存
			await refreshAllowedSymbols();
			if (scannerConfig && typeof scannerConfig === "object") {
				await saveScannerConfig(scannerConfig);
				const scanner = getMarketScanner();
				const cfgNow = await loadScannerConfig();
				applyScannerConfigToInstance(scanner, cfgNow);
			}
			try {
				scannerEventBus.emit("config:scanner_updated");
			} catch {}

			logger.info(
				`符号过滤配置已更新: mode=${mode || "未变"}, whitelist=${whitelist?.length || "未变"}项, blacklist=${blacklist?.length || "未变"}项`,
			);

			return c.json({
				success: true,
				message: "符号过滤配置已更新",
			});
		} catch (error: any) {
			logger.error("更新符号过滤配置失败:", error);
			return c.json(
				{
					success: false,
					error: error.message,
				},
				500,
			);
		}
	});

	app.post("/api/scanner/whitelist", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json();
			const raw = String(body?.symbol || "")
				.trim()
				.toUpperCase();
			if (!raw) return c.json({ success: false, message: "缺少symbol" }, 400);
			const base = raw.replace("_USDT", "").replace("-USDT", "");

			try {
				const exchangeClient = (
					await import("../services/exchangeClient")
				).createExchangeClient();
				const contract = `${base}_USDT`;
				await exchangeClient.getFuturesTicker(contract);
			} catch {
				return c.json({ success: false, message: "交易所不存在该合约" }, 400);
			}

			const { addToWhitelist } = await import("../system/symbolRegistry");
			await addToWhitelist(base);
			return c.json({ success: true, symbol: base });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/scanner/blacklist", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json();
			const raw = String(body?.symbol || "")
				.trim()
				.toUpperCase();
			if (!raw) return c.json({ success: false, message: "缺少symbol" }, 400);
			const base = raw.replace("_USDT", "").replace("-USDT", "");

			const { addToBlacklist } = await import("../system/symbolRegistry");
			await addToBlacklist(base);
			return c.json({ success: true, symbol: base });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	/**
	 * 系统运行模式查询与切换
	 */
	app.get("/api/system/mode", async (c) => {
		try {
			const { getAiLoopMaxPositions, getAiLoopMaxLeverage } = await import("../quant/quantPositionOwnership");
			const [mode, tradingLoopsEnabled, globalMaxPositions, aiMaxPositions, aiMaxLeverage] = await Promise.all([
				getOperationMode(),
				isTradingLoopsEnabled(),
				getRuntimeNumber("MAX_POSITIONS", RISK_PARAMS.MAX_POSITIONS),
				getAiLoopMaxPositions(),
				getAiLoopMaxLeverage(),
			]);
			return c.json({
				success: true,
				mode,
				activeMode: getActiveOperationMode(),
				tradingLoopsEnabled,
				parallelQuota: {
					globalMaxPositions: Math.max(1, Math.floor(globalMaxPositions)),
					aiMaxPositions,
					aiMaxLeverage,
				},
			});
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	app.post("/api/system/mode", async (c) => {
		try {
			const secret = process.env.CLOSE_POSITION_PASSWORD || "";
			const bearer = c.req.header("Authorization") || "";
			const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : undefined;
			const auth = verifyToken(token, secret);
			if (!auth.ok)
				return c.json({ success: false, message: auth.message }, 403);

			const body = await c.req.json();
			const nextMode = String(body?.mode || "").trim();
			if (nextMode !== "trading_loop" && nextMode !== "market_scanner") {
				return c.json({ success: false, message: "非法模式值" }, 400);
			}

			await setOperationMode(nextMode);
      if (!(await isTradingLoopsEnabled())) {
        const stoppedServices = await stopAutomatedTradingLoops("自动交易循环总开关已关闭，仅保存运行模式");
        return c.json({
          success: true,
          mode: nextMode,
          tradingLoopsEnabled: false,
          message: "自动交易循环总开关已关闭，已保存模式但未启动循环",
          stoppedServices,
        });
      }
      deferAutomatedServiceStart();

			return c.json({ success: true, mode: nextMode, tradingLoopsEnabled: true, starting: true });
		} catch (error: any) {
			return c.json({ success: false, message: error.message }, 500);
		}
	});

	return app;
}
