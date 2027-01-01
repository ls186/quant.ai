import { assertDispatchOpen, finalAuthorization } from "../../services/dispatchSafety";
import { assertConditionalRiskClear, ConditionalRiskError } from "../../services/conditionalRisk";
import { recheckOwnedClose } from "../../services/automaticCloseGuard";
import { readReductionPositions } from "../../services/reductionPositions";
import { fetchCryptoRiskAccount, readCryptoRiskAccount, readCryptoRiskRows, CryptoRiskReadError, isCryptoRiskReadCode } from "../../services/cryptoRiskReads";
import {dashboardDispatch,linkManualReceipt} from "../../api/manualReceipts";
import { assertEntryAuthorized } from "../../services/instrumentEntryGuard";
import { bridgeOrderContext, checkpointBridgeOrder } from "../../scanner/utils/bridgeOrderRecovery";
import { getDecisionExecutionState, requireDecisionExecutionState, recordDecisionOpenedPosition } from '../../utils/decisionExecutionContext';
import { acquireAdmission, portfolioApproval, portfolioExitCheck, staleDecision, type Admission } from "../../portfolio/admission";
import { executionAvailable } from "../../portfolio/reservation";
import { portfolioQuoteBlock } from "../../portfolio/executionDiagnostics";
import {assessScannerEntryAlert, readScannerAlertExecutionPrice, scannerEntryOrderBlock, scannerAlertIocLimit} from '../../scanner/utils/scannerEntryAlert';
import {createEntryTiming} from "../../quant/entryTiming";
import {buildOpenOrderExecutionParams} from "../../services/openOrderExecution";
import {withExecutionCostContext, prepareExecutionCostQuote} from '../../services/executionCostEvidence';
import { verifyFilledCompatibility } from "../../quant/entryCompatibility";
import {dispatchContext,dispatchPositionGuard,dispatchCallGuard,dispatchExecutionGuard} from '../../services/decisionDispatch';
import { loadEntrySizingConfig, calculateEntrySizing, updateEntrySizing, sizingFillRisk, writeEntrySizingAudit,
  type EntrySizing, type EntrySizingAudit, type EntrySizingConfig } from "../../services/entryRiskSizing";
import { planScannerRiskSizing } from "../../services/scannerRiskSizing";
import {pendingPositionReductions,authorizedReductionQuantity} from '../../quant/reductionRequests';
import { structureExitPlanSchema, type StructureExitPlan } from "../../quant/structureExitPlan";
import {resolveOpenStructureExit} from '../../quant/openStructureExit';
import {captureQuantOrderBudget,observeQuantFilledBudget,type QuantOrderBudget} from '../../quant/orderBudget';
import { QuantEntryBlockedError, quantLiquidityBlockResult } from "../../quant/entryGuard";
import { recordPositionCycleTransitionFeedback } from "../../utils/positionCycleTransitionFeedback";
import { alignedPreviewOpen, type GateDiagnostics } from "../../portfolio/gateStudy";
import { entryWindowCandles, entryWindowWait } from "../../utils/entryWindowCandles";
import { evaluateBreakoutRetest } from "../../utils/breakoutRetest";
import { calculateCloseSizePlan } from "../../utils/closeSizePlan";
export { calculateCloseSizePlan, type CloseSizePlan } from "../../utils/closeSizePlan";
import { OrderNotSubmittedError } from "../../services/orderSubmissionError";
import { requestPositionExit, pendingPositionExits, reconciledCloseHalt, type PositionExitRequest } from "../../quant/exitRequests";
import { readRecentCloseTrades } from "../../database/tradeHistory";
import { calculateRoundTripFee, getTakerFeeRate } from "../../utils/feeUtils";
import { loadQuantConfig } from "../../quant/storage";
import { quantExecutionContext, validateQuantExecution, quantMarginBudgetAllows, quantUnrealizedLoss, isMultiQuantPosition, isPortfolioPosition, assertQuantEntryAllowed } from "../../quant/executionContext";
import { isQuantManagedPosition, getQuantPositionOwnerTag, getAiLoopMaxPositions, getAiLoopMaxLeverage } from "../../quant/quantPositionOwnership";
import { assertQuantEnvironment, quantEnvironment, type QuantEnvironment } from "../../quant/environment";
import { checkpointPositionCycleExecution, type PositionCycleExecutionContext } from "../../scanner/utils/positionCycleRecovery";
import { cycleInitialExit, cycleFillRisk } from "../../scanner/utils/positionCycleOpenPlan";
import { freezeCycleExitRisk } from "../../scanner/utils/positionCycleExitRisk";
import { quantEntryPlan, quantRiskMargin, quantExecutionSizingPrices, quantFilledStopRisk, usesBinanceValidationIoc } from "../../quant/entryPlan";
import {captureQuantEntryEstimate} from '../../quant/entryEstimate';
import {riskConfigRevision} from '../../quant/riskConfigRevision';
import { assertQuantLeverage, assertQuantLeverageConfirmation, quantLeverageLimit } from "../../quant/leverage";
import { validateExecutionMicrostructure } from "../../utils/executionMicrostructure";
import { checkScannerExecutionMarket } from "../../services/scannerExecutionGuard";
import { ensureNativeProtection, ensureOpeningNativeProtection } from "../../services/nativeProtection";
import { NativeProtectionError } from "../../services/nativeProtectionFailure";
import { ExchangeReadUnavailableError } from "../../services/exchangeReadFailure";
import {
  assertCryptoCrossEngineRiskBudget,
  ensureCryptoNativeProtectionOrEmergencyClose,
} from "../../services/cryptoOrderGateway";
import { stampTradeAttribution } from "../../services/tradeSourceAttribution";
import { syncNativeTakeProfitForContract } from "../../services/nativeTakeProfit";
import { ProtectiveStopTriggerCrossedError } from "../../services/protectiveStopConflict";
import { settleOwnedConfirmedOrder } from "../../quant/fillReconciliation";
import { settlePositionAddition, finalizePositionAddition, verifyAdditionProtection } from "../../quant/positionAddition";
import { existingContractLeverage } from "../../quant/positionPoolEntry";
import { recoverPositionCycleOrder } from "../../scanner/utils/positionCycleOrderRecovery";
import { freezePositionPoolSnapshot, poolPositions, freezePositionPoolClose, reconciledPositionPoolCloseHalt } from "../../quant/positionPoolProof";
import { captureEmergencyPool } from '../../quant/emergencyPool';
import { findPositionCycleOwner, reconciledPositionCycleCloseHalt } from "../../scanner/utils/positionCycleOwnership";
import { quantPositionSnapshot, restoreQuantPositionSnapshot } from "../../quant/positionSnapshot";
import { assertValidationStopLeverage, createQuantExitPolicy, freezeQuantExitRisk } from "../../quant/exitPolicy";
import { assertValidationStopCanTrigger, validationConfig } from "../../quant/testnetCadence";
import { tradeExitContext, matchesPositionExitBasis, matchesExitQuantity, VALIDATION_PROFIT_EXIT_REASON } from "../../quant/exitContext";
import { syncQuantFunding } from "../../quant/fundingLedger";
import { allocateQuantLiveRisk } from "../../quant/portfolio";
import { assertPendingOrdersReduceOnly, ManagedRestingOrders } from "../../services/pendingOrderRisk";
import { evaluateCurrentEventRisk } from "../../services/eventRiskOverlay";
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
 * 交易执行工具
 */
import { createTool } from "@voltagent/core";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createExchangeClient, getExchangeType } from "../../services/exchangeClient";
import { createClient } from "../../database/runtimeClient";
import { createLogger } from "../../utils/loggerUtils";
import {submissionAccountRead} from '../../services/submissionAccountRead';
import {ConfirmedOrderRejectedError,saveConfirmedOrderRejection} from '../../services/confirmedOrderRejection';
import { getChinaTimeISO } from "../../utils/timeUtils";
import { getRuntimeNumber, getRuntimeString,withRuntimeConfigSnapshot } from "../../utils/runtimeConfig";
import { settleLegacyClose, type LegacyClosePlan } from "../../quant/legacyCloseSettlement";
import { readTokenizedStockExecutionOwnership } from "../../services/tokenizedStockOrderOwnership";
import { readEntryEvidence, assertAccountRiskIncreaseAllowed, inspectAndApplyAccountSafety, getAccountHalt, latchAccountHalt } from "../../services/accountSafety";
import { pendingQuantOrders, prepareQuantOrder, submitQuantOrder, updateQuantOrder, type QuantOrderIntent } from "../../quant/orderJournal";
import { confirmQuantOrder } from "../../quant/orderConfirmation";
import { pendingNativeProtections } from "../../services/nativeProtectionJournal";
import { tryAcquireTradeExecution } from "../../utils/tradeExecutionLock";
import { RISK_PARAMS } from "../../config/riskParams";
import {
	resolveDepthMultiplier,
	resolveRealtimeVolumeRatioThreshold,
} from "../../config/marketGateProfile";
import { getQuantoMultiplier } from "../../utils/contractUtils";
import { writeRejectionAudit } from "../../utils/auditUtils";
import { alignOrderPrice, confirmTerminalOrder, contractNumber, floorOrderQuantity, mapExchangeOrderStatus, meetsMinimumNotional, toTradeDbStatus, readContractQuantityRules, parseFilledOrder, subtractOrderQuantity } from "../../utils/orderUtils";
import { getReentryCooldownMinutes } from "../../utils/reentryCooldown";
import { getExchangePositionSide } from "../../utils/logicalPositionMonitorUtils";
import { validateExchangePositions, clearClosedPositionAuxState, resetPyramidLayerIfNeeded, syncPositionRecordFromExchange } from "../../utils/positionStateUtils";
import { beginPositionActionIntent, reconcileLocalPositionsWithExchange, recordTradeReconciliation, updatePositionActionIntent } from "../../utils/tradeReconciliation";
import { getMinHoldMs, releaseSymbolActionLock, tryAcquireSymbolActionLock } from "../../utils/monitoring";
import { getEffectiveProtectionParams } from "../../services/riskConfigService";
import { getRiskResolutionEvidence } from "../../quant/riskObservation";
import { logTradingStartupCheckResult, runTradingStartupCheck, setLatestTradingStartupCheckResult } from "../../utils/tradingStartupCheck";
import { notifySystemError, notifyTradeClosed, notifyTradeOpened } from "../../services/notificationService";
import { recordScannerGateEvent } from "../../scanner/utils/gateEvents";
import {
	buildMergedLogicalOpenPosition,
	type MergeableLogicalOpenPosition,
} from "../../utils/logicalPositionMerge";
import {
  claimOpenablePositionCycleCandidateById,
  getPositionCycleCandidateByPositionUid,
  linkPositionCycleCandidateToPosition,
  recordPositionCycleCandidateFeedback,
  releasePositionCycleCandidateClaim,
  retainPositionCycleCandidateClaim,
  type PositionCycleTargetProfile,
} from "../../scanner/utils/positionCycleCandidates";
import {
  applyPositionProfileToParams,
  normalizePositionRiskProfile,
  assertExchangeSupportsLogicalProfiles,
  buildExchangePositionKey,
  buildPositionProfileActionKey,
  clampLeverageForPositionProfile,
  clampMarginForPositionProfile,
  effectiveProfileMaxMarginPercent,
  createPositionUid,
  isLogicalPositionProfileEnabled,
  POSITION_PROFILES,
  resolvePositionProfile,
  type PositionRiskProfile,
  type PositionTimeHorizon,
} from "../../utils/positionProfiles";
import {
  evaluatePositionCycleTransitionDecision,
  recordPositionCycleTransitionOpen,
  freezePositionCycleTransitionPlan,
  positionCycleTransitionId,
  resolvePositionCycleRelationPolicyFromEnv,
  type LogicalPositionForCycleRelation,
  type PositionCycleRelationType,
  type PositionCycleTransitionType,
} from "../../utils/positionCycleRelations";
import { recordTradeActionArbitrationCycle } from "../../utils/tradeActionArbiter";

const logger = createLogger({
  name: "trade-execution",
  level: "info",
});

const dbClient = createClient({
  url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

function resolveOpenActionArbiterSource(source: "llm" | "scanner" | "manual" | undefined, intentNote?: string): string {
  if (source === "manual") return "manual_open";
  if (source === "scanner" && String(intentNote || "").includes("扫描端AI")) return "scanner_ai_open";
  if (source === "scanner") return "scanner_direct_open";
  return "llm_open";
}

async function recordOpenActionArbitration(params: {
  symbol: string;
  side: "long" | "short";
  source?: "llm" | "scanner" | "manual";
  positionUid: string;
  riskProfile: PositionRiskProfile;
  timeHorizon: PositionTimeHorizon;
  amountUsdt: number;
  leverage: number;
  price: number;
  size: number;
  orderId?: string;
  intentNote?: string;
  openedStrategy?: string | null;
  positionCycleCandidateId?: string | null;
}): Promise<void> {
  try {
    const cycleId = `open-${Date.now()}-${params.symbol}-${params.side}`;
    const actionSource = resolveOpenActionArbiterSource(params.source, params.intentNote);
    await recordTradeActionArbitrationCycle(
      [
        {
          cycleId,
          symbol: params.symbol,
          side: params.side,
          positionUid: params.positionUid,
          riskProfile: params.riskProfile,
          timeHorizon: params.timeHorizon,
          actionKind: "open",
          source: actionSource,
          amountUsdt: params.amountUsdt,
          force: false,
          reasonCode: "open_position_success",
          message: params.intentNote || "开仓成功",
          metadata: {
            leverage: params.leverage,
            price: params.price,
            size: params.size,
            orderId: params.orderId,
            openedStrategy: params.openedStrategy,
            positionCycleCandidateId: params.positionCycleCandidateId,
          },
        },
      ],
      { cycleId, shadowOnly: true },
    );
  } catch (error: unknown) {
    logger.warn(`记录开仓动作仲裁失败: ${getErrorMessage(error)}`);
  }
}

// 中文注释：统一规范化符号（移除USDT/PERP等后缀，保留基础币种）
function normalizeSymbol(input: string): string {
  let s = String(input || "").trim().toUpperCase();
  s = s.replace(/[_-]?USDT$/i, "");
  s = s.replace(/USDT$/i, "");
  s = s.replace(/[-_]?PERP$/i, "");
  s = s.replace(/[^A-Z0-9]/g, "");
  return s;
}

function buildProfileMatchSql(column: string, value: string): string {
	if (value === "medium_term") {
		return `(${column} = ? OR ${column} IS NULL OR ${column} = '')`;
	}
	return `${column} = ?`;
}

async function findMergeableLogicalOpenPosition(params: {
	symbol: string;
	side: "long" | "short";
	riskProfile: PositionRiskProfile;
	timeHorizon: PositionTimeHorizon;
	allowManualExistingPositionAdd?: boolean;
}): Promise<MergeableLogicalOpenPosition | null> {
	const result = await dbClient.execute({
		sql: `SELECT position_uid, quantity, entry_price, intent_note, opened_strategy
		      FROM positions
		      WHERE symbol = ? AND side = ? AND ABS(CAST(quantity AS REAL)) > 0
		        AND ${buildProfileMatchSql("risk_profile", params.riskProfile)}
		        AND ${buildProfileMatchSql("time_horizon", params.timeHorizon)}
		      ORDER BY opened_at ASC, id ASC
		      LIMIT 1`,
		args: [
			params.symbol,
			params.side,
			params.riskProfile,
			params.timeHorizon,
		],
	});
	const row = result.rows[0] as Record<string, unknown> | undefined;
	if (!row?.position_uid) return null;
	if (!params.allowManualExistingPositionAdd && (isMultiQuantPosition(row.intent_note) || isQuantManagedPosition(row))) {
		throw new Error("已有量化引擎托管仓位禁止合并增仓，请等待该策略独立退出");
	}
	return {
		positionUid: String(row.position_uid),
		quantity: Math.abs(Number.parseFloat(String(row.quantity || "0"))),
		entryPrice: Number.parseFloat(String(row.entry_price || "0")),
	};
}

function toPositionCycleTargetProfile(
  profile: unknown,
): PositionCycleTargetProfile | null {
  return profile === "medium_term" || profile === "long_term"
    ? profile
    : null;
}

async function linkPositionCycleCandidateAfterOpen(params: {
  candidateId?: string | null;
  candidateClaimToken?: string | null;
  symbol: string;
  side: "long" | "short";
  riskProfile: PositionRiskProfile;
  positionUid: string;
}): Promise<string | null> {
  try {
    const candidateId = String(params.candidateId || "").trim();
    if (!candidateId) return null;
    const linked = await linkPositionCycleCandidateToPosition(
      candidateId,
      params.positionUid,
      params.candidateClaimToken || undefined,
    );
    if (linked?.status === "opened" && linked.linkedPositionUid === params.positionUid) {
      return linked.id;
    }
    logger.warn(
      `中长周期候选未能链接到仓位：candidate=${candidateId}, positionUid=${params.positionUid}, status=${linked?.status || "missing"}`,
    );
  } catch (error: any) {
    logger.warn(
      `中长周期候选链接仓位失败：${params.symbol} ${params.side} ${params.positionUid} ${error?.message || error}`,
    );
  }
  return null;
}

async function recordPositionCycleCloseFeedback(params: {
  positionUid?: string | null;
  symbol: string;
  side: "long" | "short";
  orderId?: string | null;
  entryPrice: number;
  exitPrice: number;
  closeSize: number;
  pnl: number;
  fee: number;
  closePercentage: number;
  partialClosePercentage: number;
  leverage: number;
  riskProfile?: string | null;
  timeHorizon?: string | null;
  positionStatus: string;
}): Promise<string | null> {
  if (!params.positionUid) return null;
  try {
    const candidate = await getPositionCycleCandidateByPositionUid(
      params.positionUid,
    );
    if (!candidate) return null;
    const pnlRows = await dbClient.execute({
      sql: "SELECT SUM(pnl) AS total_pnl FROM trades WHERE position_uid = ? AND type = 'close' AND pnl IS NOT NULL",
      args: [params.positionUid],
    });
    const totalPnl = pnlRows.rows[0]?.total_pnl;
    const cumulativeRealizedPnl = totalPnl === null || totalPnl === undefined ? NaN : Number(totalPnl);
    const realizedPnl = Number.isFinite(cumulativeRealizedPnl)
      ? cumulativeRealizedPnl
      : params.pnl;
    const saved = await recordPositionCycleCandidateFeedback({
      id: candidate.id,
      realizedPnl,
      closedAt: getChinaTimeISO(),
      feedback: {
        symbol: params.symbol,
        side: params.side,
        orderId: params.orderId || null,
        entryPrice: params.entryPrice,
        exitPrice: params.exitPrice,
        closeSize: params.closeSize,
        realizedPnl: params.pnl,
        cumulativeRealizedPnl: realizedPnl,
        fee: params.fee,
        closePercentage: params.closePercentage,
        partialClosePercentage: params.partialClosePercentage,
        leverage: params.leverage,
        riskProfile: params.riskProfile || null,
        timeHorizon: params.timeHorizon || null,
        positionStatus: params.positionStatus,
      },
    });
    return saved?.id || candidate.id;
  } catch (error: any) {
    logger.warn(
      `记录中长周期候选平仓反馈失败：${params.positionUid} ${error?.message || error}`,
    );
  }
  return null;
}

export const __tradeExecutionTesting = {
  recordPositionCycleCloseFeedback,
};

async function loadLogicalPositionsForCycleRelation(symbol: string): Promise<LogicalPositionForCycleRelation[]> {
  const normalizedSymbol = normalizeSymbol(symbol);
  const result = await dbClient.execute({
    sql: `SELECT position_uid, symbol, side, quantity, entry_price, leverage, risk_profile, time_horizon, opened_at
          FROM positions
          WHERE symbol = ? AND ABS(CAST(quantity AS REAL)) > 0`,
    args: [normalizedSymbol],
  });
  const contract = `${normalizedSymbol}_USDT`;
  const quantoMultiplier = await getQuantoMultiplier(contract).catch(() => 1);
  return (result.rows as Array<Record<string, unknown>>).map((row) => {
    const quantity = Math.abs(Number.parseFloat(String(row.quantity || "0")));
    const entryPrice = Number.parseFloat(String(row.entry_price || "0"));
    const leverage = Math.max(1, Number.parseFloat(String(row.leverage || "1")));
    const marginUsdt = quantity > 0 && entryPrice > 0
      ? (quantity * entryPrice * quantoMultiplier) / leverage
      : 0;
    return {
      positionUid: row.position_uid ? String(row.position_uid) : null,
      symbol: String(row.symbol || normalizedSymbol),
      side: String(row.side || "").toLowerCase() === "short" ? "short" : "long",
      quantity,
      entryPrice,
      leverage,
      marginUsdt,
      riskProfile: row.risk_profile ? String(row.risk_profile) : "medium_term",
      timeHorizon: row.time_horizon ? String(row.time_horizon) : "medium_term",
      openedAt: row.opened_at ? String(row.opened_at) : null,
    };
  });
}

type OpenPositionStateGuardResult = {
  allowed: boolean;
  warnings: string[];
  message?: string;
  reasonCode?: ConditionalRiskError["reasonCode"] | "account_safety_blocked" | "risk_increase_unknown" | "trade_state_inconsistent" | "trade_state_check_failed" | CryptoRiskReadError["reasonCode"];
};

async function getRuntimeBoolean(key: string, defaultValue: boolean): Promise<boolean> {
  const value = await getRuntimeString(key, process.env[key] || String(defaultValue));
  return !["0", "false", "off", "no"].includes(String(value || "").trim().toLowerCase());
}

function summarizeStartupCheckIssues(result: Awaited<ReturnType<typeof runTradingStartupCheck>>): string {
  const sample = result.issues
    .slice(0, 3)
    .map((issue) => `${issue.symbol}:${issue.type}`)
    .join(", ");
  return sample ? `，示例：${sample}` : "";
}

async function runOpenPositionStateGuard(exchangeClient: any, executionContext?: OpenExecutionContext): Promise<OpenPositionStateGuardResult> {
  const enabled = await getRuntimeBoolean("OPEN_POSITION_STATE_CHECK", true);
  if (!enabled) {
    try { await assertConditionalRiskClear(dbClient, exchangeClient); }
    catch (error) {
      const reasonCode = error instanceof ConditionalRiskError ? error.reasonCode : "conditional_orders_unknown";
      return { allowed: false, warnings: [], reasonCode, message: reasonCode };
    }
    return { allowed: true, warnings: [] };
  }

  const warnings: string[] = [];
  const autoSync = await getRuntimeBoolean("OPEN_POSITION_STATE_SYNC", false);
  const blockOnIssue = await getRuntimeBoolean("OPEN_POSITION_STATE_CHECK_BLOCK", true);
  const blockOnError = await getRuntimeBoolean("OPEN_POSITION_STATE_CHECK_BLOCK_ON_ERROR", true);
  const reconciliationLimit = Math.max(
    1,
    Math.min(
      100,
      Number.parseInt(
        await getRuntimeString(
          "OPEN_POSITION_STATE_CHECK_RECONCILIATION_LIMIT",
          process.env.OPEN_POSITION_STATE_CHECK_RECONCILIATION_LIMIT || process.env.STARTUP_TRADE_STATE_CHECK_RECONCILIATION_LIMIT || "20",
        ),
        10,
      ) || 20,
    ),
  );

  try {
    let exchangePositions = executionContext?.positionsSnapshot;
    if (!exchangePositions) {
      recordOpenContextRequest(executionContext, "positions");
      exchangePositions = await readCryptoRiskRows("positions", () => exchangeClient.getPositions(2, { forceRefresh: true }));
      if (executionContext) executionContext.positionsSnapshot = exchangePositions;
    }
    if (autoSync) {
      const repaired = (await reconcileLocalPositionsWithExchange({ dbClient, exchangeClient }))
        .filter((item) => item.repaired);
      if (repaired.length > 0) {
        warnings.push(`开仓前已同步 ${repaired.length} 条本地持仓记录`);
      }
    }

    const result = await runTradingStartupCheck({
      dbClient,
      exchangeClient,
      exchangePositions,
      inconsistentLimit: reconciliationLimit,
    });
    setLatestTradingStartupCheckResult(result);
    logTradingStartupCheckResult(result);

    const reasonCode = result.riskIncrease.reasonCode;
    if (reasonCode && reasonCode !== "trade_state_inconsistent")
      return { allowed: false, warnings, reasonCode, message: reasonCode };
    if (!result.ok) {
      const message = `开仓前持仓状态自检未通过：${result.issues.length} 个问题${summarizeStartupCheckIssues(result)}`;
      if (blockOnIssue) {
        return {
          allowed: false,
          warnings,
          message,
          reasonCode: "trade_state_inconsistent",
        };
      }
      warnings.push(message);
    }

    return { allowed: true, warnings };
  } catch (error: any) {
    const message = `开仓前持仓状态自检失败：${error?.message || String(error)}`;
    if (blockOnError || error instanceof CryptoRiskReadError) {
      return {
        allowed: false,
        warnings,
        message,
        reasonCode: error instanceof CryptoRiskReadError ? error.reasonCode : "trade_state_check_failed",
      };
    }
    warnings.push(message);
    return { allowed: true, warnings };
  }
}

/**
 * 中文注释：设置本次 AI 决策允许开仓的币种范围。
 * 扫描器触发的单币决策会使用它，避免模型被历史上下文带偏后开到其他白名单币种。
 */
export function setDecisionOpenSymbolScope(symbols?: string[] | null) {
  const state = requireDecisionExecutionState();
  if (!symbols || symbols.length === 0) {
    state.allowedSymbols = null;
    return;
  }
  state.allowedSymbols = new Set(symbols.map((symbol) => normalizeSymbol(symbol)).filter(Boolean));
}

export function resetDecisionOpenActionState() {
  requireDecisionExecutionState().openedPosition = false;
}

export function didDecisionOpenPosition(): boolean {
  return getDecisionExecutionState()?.openedPosition ?? false;
}

export function setDecisionPositionCycleCandidateContext(context?: {
  candidateId: string;
  symbol: string;
  targetProfile: PositionCycleTargetProfile;
} | null) {
  requireDecisionExecutionState().candidate = context
    ? {
        candidateId: String(context.candidateId),
        symbol: normalizeSymbol(context.symbol),
        targetProfile: context.targetProfile,
      }
    : null;
}

type OppositeCandleGuardInput = {
  side: "long" | "short";
  scannerTrustedSignal: boolean;
  open: number;
  close: number;
  previousClose: number;
  atrRel: number;
  lastVolume: number;
  avgVolume: number;
  entryWindowOk: boolean;
  rsiOk: boolean;
  bandOk: boolean;
};

export type OppositeCandleGuardResult = {
  isOppositeBody: boolean;
  shouldReject: boolean;
  shouldDegrade: boolean;
  bodyChangePercent: number;
  closeChangePercent: number;
  thresholdPercent: number;
  volumeSpike: boolean;
  structureAgainst: boolean;
  reason: string;
};

export function evaluateOppositeCandleGuard(input: OppositeCandleGuardInput): OppositeCandleGuardResult {
  const bodyChangePercent = input.open > 0 ? ((input.close - input.open) / input.open) * 100 : 0;
  const closeChangePercent = input.previousClose > 0 ? ((input.close - input.previousClose) / input.previousClose) * 100 : 0;
  const atrPercent = Number.isFinite(input.atrRel) ? Math.max(0, input.atrRel * 100) : 0;
  // 中文注释：反向实体阈值随15m ATR放宽，避免高波动币种把正常回踩误判成硬反杀。
  const thresholdPercent = Math.max(0.8, atrPercent * 0.4);
  const isOppositeBody = input.side === "long"
    ? bodyChangePercent <= -thresholdPercent
    : bodyChangePercent >= thresholdPercent;
  const volumeSpike = input.avgVolume > 0 && input.lastVolume >= input.avgVolume * 1.5;
  const structureAgainst = !input.entryWindowOk || !input.bandOk;

  if (!isOppositeBody) {
    return {
      isOppositeBody,
      shouldReject: false,
      shouldDegrade: false,
      bodyChangePercent,
      closeChangePercent,
      thresholdPercent,
      volumeSpike,
      structureAgainst,
      reason: "未出现反向实体",
    };
  }

  // 中文注释：普通LLM开仓仍保守硬拒绝；scanner信号已过前置过滤，仅在放量且结构/RSI同时转坏时硬拒绝。
  const scannerToxicReversal = volumeSpike && structureAgainst && !input.rsiOk;
  const shouldReject = !input.scannerTrustedSignal || scannerToxicReversal;

  return {
    isOppositeBody,
    shouldReject,
    shouldDegrade: !shouldReject,
    bodyChangePercent,
    closeChangePercent,
    thresholdPercent,
    volumeSpike,
    structureAgainst,
    reason: shouldReject ? "反向实体伴随确认条件恶化" : "反向实体触发软降级",
  };
}

function clampCloseProgress(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

export function calculatePartialCloseProgress(params: {
  currentQuantityBeforeClose: number;
  actualCloseSize: number;
  alreadyClosedPercent: number;
}): number {
  const alreadyClosedPercent = clampCloseProgress(params.alreadyClosedPercent);
  if (!Number.isFinite(params.currentQuantityBeforeClose) || params.currentQuantityBeforeClose <= 0) {
    return alreadyClosedPercent;
  }
  if (!Number.isFinite(params.actualCloseSize) || params.actualCloseSize <= 0) {
    return alreadyClosedPercent;
  }

  const remainingPercentBeforeClose = Math.max(1e-9, (100 - alreadyClosedPercent) / 100);
  const originalQuantityEstimate = params.currentQuantityBeforeClose / remainingPercentBeforeClose;
  const actualDeltaPercent = originalQuantityEstimate > 0 ? (params.actualCloseSize / originalQuantityEstimate) * 100 : 0;
  return clampCloseProgress(Math.max(alreadyClosedPercent, alreadyClosedPercent + actualDeltaPercent));
}

export type OpenRiskReasonCode =
  | CryptoRiskReadError["reasonCode"]
  | "quant_entry_quote_stale"
  | "quant_entry_plan_changed"
  | "quant_entry_estimate_rejected"
  | "scanner_execution_depth"
  | "scanner_execution_spread"
  | "scanner_execution_price_gap"
  | "position_exit_pending"
  | "quant_mode_changed"
  | "quant_budget_exceeded"
  | "invalid_amount"
  | "invalid_leverage"
  | "symbol_not_allowed"
  | "tokenized_execution_owner"
  | "trading_instrument_unavailable"
  | "safety_mode_blocked"
  | "current_decision_symbol_scope"
  | "max_positions"
  | "ai_max_positions"
  | "ai_max_leverage"
  | "recent_close_cooldown"
  | "loss_cooldown"
  | "signal_whipsaw_cooldown"
  | "execution_market_gate"
  | "execution_market_timing"
  | "entry_window_wait"
  | "invalid_available_balance"
  | "account_halted"
  | "account_drawdown_limit"
  | "event_risk_window"
  | "position_cycle_relation_limit"
  | "exposure_limit"
  | "check_failed";

export interface OpenRiskCheckResult {
  allowed: boolean;
  reasonCode?: OpenRiskReasonCode;
  message?: string;
  action?: "pass" | "wait" | "block" | "degrade";
  retryAfterMs?: number;
  eligibleAt?: string;
  meta?: Record<string, unknown>;
  warnings: string[];
  adjusted: {
    leverage: number;
    amountUsdt: number;
  };
  context: {
    symbol: string;
    side: "long" | "short";
    activePositionsCount: number;
    totalBalance: number;
    availableBalance: number;
    currentTotalExposure: number;
    newExposure: number;
    maxAllowedExposure: number;
    idleTrialOverrideActive: boolean;
  };
}

type ExchangeClientLike = ReturnType<typeof createExchangeClient>;

export interface OpenExecutionContext {
  positionsSnapshot?: any[];
  accountSnapshot?: any;
  regimeResult?: Record<string, unknown>;
  microstructureResult?: Record<string, unknown>;
  bookDepthByKey: Map<string, any>;
  quantoMultipliers: Map<string, number>;
  requestCounts: Record<string, number>;
}

function createOpenExecutionContext(): OpenExecutionContext {
  return {
    bookDepthByKey: new Map(),
    quantoMultipliers: new Map(),
    requestCounts: {},
  };
}

function recordOpenContextRequest(context: OpenExecutionContext | undefined, key: string): void {
  if (!context) return;
  context.requestCounts[key] = (context.requestCounts[key] || 0) + 1;
}

async function getOpenContextQuantoMultiplier(context: OpenExecutionContext | undefined, contract: string): Promise<number> {
  if (context?.quantoMultipliers.has(contract)) {
    return context.quantoMultipliers.get(contract) || 1;
  }
  recordOpenContextRequest(context, "quantoMultiplier");
  const value = await getQuantoMultiplier(contract).catch(() => 1);
  if (context) context.quantoMultipliers.set(contract, value);
  return value;
}

async function calculateExecutableBookDepth(params: {
  client: ExchangeClientLike;
  contract: string;
  side: "long" | "short";
  depth?: number;
  executionContext?: OpenExecutionContext;
}) {
  const cacheKey = `${params.contract}:${params.side}:${params.depth ?? 5}`;
  const cached = params.executionContext?.bookDepthByKey.get(cacheKey);
  if (cached) return cached;

  const depth = params.depth ?? 5;
  recordOpenContextRequest(params.executionContext, "orderBook");
  const orderBook = await params.client.getOrderBook(params.contract, depth);
  const receivedAt=Date.now();
  const levels = params.side === "long" ? orderBook?.asks : orderBook?.bids;
  const bestBid = orderBook?.bids?.[0]?.p ? Number.parseFloat(orderBook.bids[0].p) : undefined;
  const bestAsk = orderBook?.asks?.[0]?.p ? Number.parseFloat(orderBook.asks[0].p) : undefined;
  let quantoMultiplier = 1;
  try {
    quantoMultiplier = await getOpenContextQuantoMultiplier(params.executionContext, params.contract);
  } catch {}
  const executableDepth = Array.isArray(levels)
    ? levels.slice(0, depth).reduce((sum: number, level: any) => {
        const price = Number.parseFloat(level.p);
        const size = Number.parseFloat(level.s);
        if (!Number.isFinite(price) || !Number.isFinite(size)) return sum;
        return sum + price * size * quantoMultiplier;
      }, 0)
    : 0;

  const result = {
    executableDepth,
    receivedAt,
    orderBook,
    bestBid,
    bestAsk,
    sideBook: params.side === "long" ? "asks" : "bids",
    quantoMultiplier,
  };
  params.executionContext?.bookDepthByKey.set(cacheKey, result);
  return result;
}


async function insertTradeAudit(params: {
  orderId: string;
  symbol: string;
  side: "long" | "short";
  type: "open" | "close";
  price: number;
  quantity: number;
  leverage: number;
  pnl?: number | null;
  fee?: number | null;
  status: "pending" | "filled" | "cancelled";
  positionUid?: string;
  riskProfile?: PositionRiskProfile;
}) {
  await dbClient.execute({
    sql: `INSERT INTO trades (order_id, symbol, side, type, price, quantity, leverage, pnl, fee, timestamp, status, position_uid, risk_profile, time_horizon)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      params.orderId,
      params.symbol,
      params.side,
      params.type,
      params.price,
      params.quantity,
      params.leverage,
      params.pnl ?? null,
      params.fee ?? null,
      getChinaTimeISO(),
      params.status,
      params.positionUid ?? null,
      params.riskProfile ?? null,
      params.riskProfile ?? null,
    ],
  });
}

async function recordPostFillSlippageRollback(params: {
  client: ExchangeClientLike;
  contract: string;
  symbol: string;
  side: "long" | "short";
  openOrderId: string;
  openOrderStatus: string;
  openInternalOrderStatus: ReturnType<typeof mapExchangeOrderStatus>;
  openSize: number;
  openFillSize: number;
  openFillPrice: number;
  leverage: number;
  quantoMultiplier: number;
  quantOrderIntentId?: string;
  exitReason?: string;
}) {
  const rollbackQuantity = params.openFillSize;
  const exitReason = params.exitReason ?? "post_fill_slippage_rollback";
  if (!(rollbackQuantity > 0)) throw new Error("未确认开仓成交，不得按请求量回滚");
  const rollbackSize = params.openSize > 0 ? -rollbackQuantity : rollbackQuantity;
  const quantContext = quantExecutionContext.getStore();
  const positionUid = quantContext ? createPositionUid({ symbol: params.symbol, side: params.side, riskProfile: "scalp", orderId: params.openOrderId }) : undefined;
  const feeRates = await params.client.getFeeRates(params.contract).catch(() => ({ maker: 0.0002, taker: 0.0005 }));
  const takerFee = feeRates?.taker ?? 0.0005;
  const openFee = params.openFillPrice * rollbackQuantity * params.quantoMultiplier * takerFee;

  await insertTradeAudit({
    orderId: params.openOrderId,
    positionUid,
    riskProfile: quantContext ? "scalp" : undefined,
    symbol: params.symbol,
    side: params.side,
    type: "open",
    price: params.openFillPrice,
    quantity: rollbackQuantity,
    leverage: params.leverage,
    fee: openFee,
    status: toTradeDbStatus(params.openInternalOrderStatus, true),
  });

  const rollbackRequest = {
    contract: params.contract,
    size: rollbackSize,
    price: 0,
    reduceOnly: true,
  };
  let rollbackIntentId: string | undefined;
  let quantPosition: Record<string, unknown> | undefined;
  if (quantContext) {
    const intent = (await dbClient.execute({ sql: "SELECT * FROM quant_order_intents WHERE client_order_id=?", args: [params.quantOrderIntentId || ""] })).rows[0] as unknown as QuantOrderIntent;
    if (!intent || intent.action !== "open" || intent.order_id !== params.openOrderId) throw new Error("回滚缺少原始开仓委托凭据");
    quantPosition = await restoreQuantPositionSnapshot(dbClient, quantPositionSnapshot(intent, JSON.parse(intent.context_json),
      params.openOrderId, rollbackQuantity, params.openFillPrice, intent.created_at));
    rollbackIntentId = await prepareQuantOrder(dbClient, { execution: intent.execution, environmentId: intent.environment,
      symbol: params.symbol, action: "close", request: rollbackRequest, context: { position: quantPosition, parentOrderIntentId: params.quantOrderIntentId,
        exitContext: { source: "execution", reason: exitReason } } });
  }
  const rollbackOrder = rollbackIntentId ? await submitQuantOrder(dbClient, params.client, rollbackIntentId) : await withExecutionCostContext({lifecycle:'rollback'}, () => params.client.placeOrder(rollbackRequest));
  await new Promise((resolve) => setTimeout(resolve, 1000));

  if (!rollbackOrder.id) throw new Error("回滚订单缺少 ID");
  const rollbackFill = rollbackIntentId
    ? await confirmQuantOrder(dbClient, params.client, rollbackIntentId, params.openFillPrice)
    : await confirmTerminalOrder(params.client, String(rollbackOrder.id), params.contract, params.openFillPrice);
  if (rollbackFill.filledSize <= 0) {
    if (rollbackIntentId) await updateQuantOrder(dbClient, rollbackIntentId, "unfilled", String(rollbackOrder.id));
    throw new Error("回滚订单零成交");
  }
  if (rollbackIntentId) await updateQuantOrder(dbClient, rollbackIntentId, "accounting", String(rollbackOrder.id));
  const rollbackOrderStatus = rollbackFill.status;
  const rollbackInternalOrderStatus = rollbackFill.internalStatus;
  const rollbackFillSize = rollbackFill.filledSize;
  const settlement = quantPosition ? await settleOwnedConfirmedOrder({ dbClient, exchangeClient: params.client, position: quantPosition,
    order: { id: String(rollbackOrder.id), type: "close", quantity: rollbackFillSize } }) : undefined;
  const rollbackFillPrice = settlement?.price ?? rollbackFill.fillPrice;

  const closeFee = rollbackFillPrice * rollbackFillSize * params.quantoMultiplier * takerFee;
  const grossPnl = params.side === "long"
    ? (rollbackFillPrice - params.openFillPrice) * rollbackFillSize * params.quantoMultiplier
    : (params.openFillPrice - rollbackFillPrice) * rollbackFillSize * params.quantoMultiplier;
  const allocatedOpenFee = openFee * Math.min(1, rollbackFillSize / rollbackQuantity);
  const pnl = settlement?.pnl ?? (grossPnl - allocatedOpenFee - closeFee);

  if (!settlement) await insertTradeAudit({
    orderId: rollbackOrder.id?.toString() || `rollback-${params.openOrderId}`,
    positionUid,
    riskProfile: quantContext ? "scalp" : undefined,
    symbol: params.symbol,
    side: params.side,
    type: "close",
    price: rollbackFillPrice,
    quantity: rollbackFillSize,
    leverage: params.leverage,
    pnl,
    fee: allocatedOpenFee + closeFee,
    status: toTradeDbStatus(rollbackInternalOrderStatus, true),
  });

  if (rollbackIntentId) {
    try { await ensureNativeProtection(dbClient, params.client); }
    catch (error) { await latchAccountHalt(dbClient, `quant_rollback_protection:${params.symbol}:${String(error)}`, true); }
    await updateQuantOrder(dbClient, rollbackIntentId, "completed", String(rollbackOrder.id));
  }
  if (rollbackFillSize + 1e-10 < rollbackQuantity || (settlement && settlement.remaining > 0)) throw new Error("回滚仅部分成交，交由账户清仓继续处理");
  const exchangePositions = await params.client.getPositions(2, { forceRefresh: true }).catch(() => undefined);
  const syncedPosition = settlement ? { status: "closed" as const, quantity: 0 } : await syncPositionRecordFromExchange({
    dbClient,
    exchangeClient: params.client,
    symbol: params.symbol,
    fallbackPrice: rollbackFillPrice,
    fallbackLeverage: params.leverage,
    fallbackSide: params.side,
    exchangePositions,
  }).catch((syncError: unknown) => {
    logger.warn(`滑点回滚后同步交易所持仓失败: ${getErrorMessage(syncError)}`);
    return { status: "closed" as const, quantity: 0 };
  });

  await recordTradeReconciliation({
    dbClient,
    exchangeClient: params.client,
    orderId: rollbackOrder.id?.toString() || `rollback-${params.openOrderId}`,
    symbol: params.symbol,
    side: params.side,
    type: "close",
    exchangeOrderStatus: rollbackOrderStatus,
    internalOrderStatus: rollbackInternalOrderStatus,
    dbTradeStatus: toTradeDbStatus(rollbackInternalOrderStatus, true),
    localPositionStatus: syncedPosition.status,
    localPositionSize: syncedPosition.quantity,
    exchangePositions,
    details: {
      reason: exitReason,
      openOrderId: params.openOrderId,
      openOrderStatus: params.openOrderStatus,
      openFillPrice: params.openFillPrice,
      rollbackFillPrice,
      rollbackFillSize,
      pnl,
    },
  }).catch((reconcileError: unknown) => {
    logger.warn(`滑点回滚后记录对账失败: ${getErrorMessage(reconcileError)}`);
  });

  return {
    rollbackOrderId: rollbackOrder.id?.toString() || "",
    positionUid,
    rollbackFillPrice,
    rollbackFillSize,
    pnl,
  };
}

function rejectOpenRisk(
  params: {
    symbol: string;
    side: "long" | "short";
    leverage: number;
    amountUsdt: number;
    warnings: string[];
    activePositionsCount?: number;
    totalBalance?: number;
    availableBalance?: number;
    currentTotalExposure?: number;
    newExposure?: number;
    maxAllowedExposure?: number;
    idleTrialOverrideActive?: boolean;
    retryAfterMs?: number;
    eligibleAt?: string;
    meta?: Record<string, unknown>;
    action?: "wait" | "block" | "degrade";
  },
  reasonCode: OpenRiskReasonCode,
  message: string,
): OpenRiskCheckResult {
  const result: OpenRiskCheckResult = {
    allowed: false,
    reasonCode,
    message,
    action: params.action || "block",
    retryAfterMs: params.retryAfterMs,
    eligibleAt: params.eligibleAt,
    meta: params.meta,
    warnings: params.warnings,
    adjusted: {
      leverage: params.leverage,
      amountUsdt: params.amountUsdt,
    },
    context: {
      symbol: params.symbol,
      side: params.side,
      activePositionsCount: params.activePositionsCount ?? 0,
      totalBalance: params.totalBalance ?? 0,
      availableBalance: params.availableBalance ?? 0,
      currentTotalExposure: params.currentTotalExposure ?? 0,
      newExposure: params.newExposure ?? 0,
      maxAllowedExposure: params.maxAllowedExposure ?? 0,
      idleTrialOverrideActive: params.idleTrialOverrideActive ?? false,
    },
  };
  void recordScannerGateEvent({
    stage: "pre_trade_risk",
    gateId: reasonCode,
    action: result.action === "wait" ? "wait" : result.action === "degrade" ? "degrade" : "block",
    reasonCode,
    riskFamilies: reasonCode.includes("market")
      ? ["market_timing"]
      : reasonCode.includes("liquidity")
        ? ["liquidity"]
        : reasonCode.includes("whipsaw") || reasonCode.includes("opposite")
          ? ["direction_conflict"]
          : ["risk_limit"],
    symbol: params.symbol,
    side: params.side,
    score: undefined,
    metadata: {
      message,
      retryAfterMs: params.retryAfterMs,
      eligibleAt: params.eligibleAt,
      meta: params.meta,
    },
  });
  return result;
}

const terminalOpenRiskCache = new Map<string, { expiresAtMs: number; result: OpenRiskCheckResult }>();

function openEligibilityCacheKey(params: {
  symbol: string;
  side: "long" | "short";
  leverage: number;
  amountUsdt: number;
  riskProfile?: PositionRiskProfile;
  timeHorizon?: PositionTimeHorizon;
  intentNote?: string | null;
}) {
  return `${normalizeSymbol(params.symbol)}|${params.side}|${params.leverage}|${params.amountUsdt}|${params.riskProfile || "medium_term"}|${params.timeHorizon || "medium_term"}|${String(params.intentNote || "").trim()}`;
}

function readCachedTerminalOpenRisk(key: string): OpenRiskCheckResult | undefined {
  const cached = terminalOpenRiskCache.get(key);
  if (!cached) return undefined;
  if (Date.now() >= cached.expiresAtMs) {
    terminalOpenRiskCache.delete(key);
    return undefined;
  }
  const retryAfterMs = Math.max(0, cached.expiresAtMs - Date.now());
  return {
    ...cached.result,
    retryAfterMs,
    eligibleAt: new Date(cached.expiresAtMs).toISOString(),
    warnings: [
      ...cached.result.warnings,
      "本轮同参数开仓资格检查已被本地缓存拦截；请等待 eligibleAt 后再重试，或改为创建预警任务。",
    ],
    meta: {
      ...(cached.result.meta || {}),
      cachedTerminalRejection: true,
    },
  };
}

function rememberTerminalOpenRisk(key: string, result: OpenRiskCheckResult) {
  if (
    result.allowed ||
    (result.reasonCode !== "recent_close_cooldown" &&
      result.reasonCode !== "loss_cooldown" &&
      result.reasonCode !== "signal_whipsaw_cooldown" &&
      result.reasonCode !== "execution_market_gate" &&
      result.reasonCode !== "execution_market_timing") ||
    !result.retryAfterMs
  ) return;
  terminalOpenRiskCache.set(key, {
    expiresAtMs: Date.now() + result.retryAfterMs,
    result,
  });
}

function parseDbTimeMs(value: unknown): number {
  const ms = new Date(String(value || "")).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function positiveRuntimeNumber(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function resolveIndicatorVolumeRatio(
  indicators: Record<string, unknown> | undefined,
): number {
  if (!indicators) return 0;
  const avgVolume = Number(indicators.avgVolume || 0);
  if (!(avgVolume > 0)) return 0;
  const effectiveVolume = Number(indicators.effectiveVolume);
  const volume =
    Number.isFinite(effectiveVolume) && effectiveVolume >= 0
      ? effectiveVolume
      : Number(indicators.volume || 0);
  return Number.isFinite(volume) && volume >= 0 ? volume / avgVolume : 0;
}

export function classifyExecutionMarketGate(params: {
  regime: string;
  adx14: number;
  volumeRatio: number;
  rsi7: number;
  side: "long" | "short";
  hardChopAdx: number;
  minVolumeRatio: number;
  shortRsiFloor: number;
  longRsiCeiling: number;
}): { action: "block" | "wait" | "pass"; reasonCode?: OpenRiskReasonCode; reasons: string[] } {
  const fatalReasons: string[] = [];
  const timingReasons: string[] = [];
  const isChop = params.regime === "chop" || params.adx14 < params.hardChopAdx;
  const lowVolume = params.volumeRatio < params.minVolumeRatio;
  if (isChop && lowVolume) {
    fatalReasons.push(`regime=${params.regime} 且 ADX=${params.adx14.toFixed(2)}，实时量比=${params.volumeRatio.toFixed(3)} < ${params.minVolumeRatio}`);
  } else if (params.regime === "chop" && params.adx14 < params.hardChopAdx) {
    timingReasons.push(`regime=chop 且 ADX=${params.adx14.toFixed(2)} < ${params.hardChopAdx}`);
  } else if (lowVolume) {
    timingReasons.push(`实时量比=${params.volumeRatio.toFixed(3)} < ${params.minVolumeRatio}`);
  }
  if (params.side === "short" && params.rsi7 < params.shortRsiFloor) {
    timingReasons.push(`做空时 RSI7=${params.rsi7.toFixed(1)} 接近超卖`);
  }
  if (params.side === "long" && params.rsi7 > params.longRsiCeiling) {
    timingReasons.push(`做多时 RSI7=${params.rsi7.toFixed(1)} 接近超买`);
  }
  if (fatalReasons.length > 0) {
    return { action: "block", reasonCode: "execution_market_gate", reasons: fatalReasons };
  }
  if (timingReasons.length > 0) {
    return { action: "wait", reasonCode: "execution_market_timing", reasons: timingReasons };
  }
  return { action: "pass", reasons: [] };
}

async function getRecentCloseTrades(
  symbol: string,
  limit = 20,
  filters?: { side?: "long" | "short"; riskProfile?: PositionRiskProfile },
): Promise<Array<{
  timestamp: string;
  side: "long" | "short";
  pnl: number;
}>> {
  const rows = await readRecentCloseTrades(dbClient, { symbol, ...filters }, limit);
  return rows
    .map((row: Record<string, unknown>) => {
      const side: "long" | "short" = String(row.side || "").toLowerCase() === "short" ? "short" : "long";
      return {
        timestamp: String(row.timestamp || ""),
        side,
        pnl: Number(row.pnl),
      };
    })
    .filter((row) => row.timestamp && Number.isFinite(row.pnl));
}

function countLeadingLosses(rows: Array<{ side: "long" | "short"; pnl: number }>, side?: "long" | "short"): number {
  let count = 0;
  for (const row of rows) {
    if (side && row.side !== side) continue;
    if (row.pnl < 0) count++;
    else if (row.pnl > 0) break;
  }
  return count;
}

async function checkSymbolLossCooldown(params: {
  symbol: string;
  side: "long" | "short";
  riskProfile: PositionRiskProfile;
  base: {
    symbol: string;
    side: "long" | "short";
    leverage: number;
    amountUsdt: number;
    warnings: string[];
  };
  activePositionsCount: number;
}): Promise<OpenRiskCheckResult | undefined> {
  const enabled = ((await getRuntimeString(
    "SYMBOL_LOSS_COOLDOWN_ENABLED",
    String(process.env.SYMBOL_LOSS_COOLDOWN_ENABLED ?? "true"),
  )) || "true") !== "false";
  if (!enabled) return undefined;

  const recent = await getRecentCloseTrades(params.symbol, 20, {
    side: params.side,
    riskProfile: params.riskProfile,
  });
  if (recent.length === 0) return undefined;

  const lastLossMs = recent[0]?.pnl < 0 ? parseDbTimeMs(recent[0].timestamp) : 0;
  if (lastLossMs <= 0) return undefined;

  const sameSideLosses = countLeadingLosses(recent, params.side);
  const symbolLosses = countLeadingLosses(recent);
  const now = Date.now();
  const level2Minutes = positiveRuntimeNumber(
    await getRuntimeNumber(
      "SYMBOL_SAME_SIDE_LOSS_COOLDOWN_MINUTES",
      Number.parseFloat(String(process.env.SYMBOL_SAME_SIDE_LOSS_COOLDOWN_MINUTES ?? "120")) || 120,
    ),
    120,
  );
  const level3Minutes = positiveRuntimeNumber(
    await getRuntimeNumber(
      "SYMBOL_SAME_SIDE_LOSS_COOLDOWN_LEVEL3_MINUTES",
      Number.parseFloat(String(process.env.SYMBOL_SAME_SIDE_LOSS_COOLDOWN_LEVEL3_MINUTES ?? "360")) || 360,
    ),
    360,
  );
  const symbolMinutes = positiveRuntimeNumber(
    await getRuntimeNumber(
      "SYMBOL_RECENT_LOSS_COOLDOWN_MINUTES",
      Number.parseFloat(String(process.env.SYMBOL_RECENT_LOSS_COOLDOWN_MINUTES ?? "120")) || 120,
    ),
    120,
  );
  const requiredMinutes =
    sameSideLosses >= 3 ? level3Minutes :
    sameSideLosses >= 2 ? level2Minutes :
    symbolLosses >= 3 ? symbolMinutes :
    0;

  if (requiredMinutes <= 0) return undefined;

  const elapsedMs = now - lastLossMs;
  const requiredMs = requiredMinutes * 60_000;
  if (elapsedMs >= requiredMs) return undefined;

  const retryAfterMs = Math.ceil(requiredMs - elapsedMs);
  const eligibleAt = new Date(now + retryAfterMs).toISOString();
  return rejectOpenRisk(
    {
      ...params.base,
      activePositionsCount: params.activePositionsCount,
      retryAfterMs,
      eligibleAt,
      meta: {
        riskProfile: params.riskProfile,
        sameSideLosses,
        symbolLosses: sameSideLosses,
        cooldownMinutes: requiredMinutes,
        minutesSinceLastLoss: elapsedMs / 60_000,
      },
    },
    "loss_cooldown",
    `拒绝开仓 ${params.symbol}：近期连续亏损触发冷却。${params.side === "long" ? "做多" : "做空"}方向连续亏损 ${sameSideLosses} 次，币种连续亏损 ${symbolLosses} 次，需等待 ${requiredMinutes.toFixed(0)} 分钟后再评估。`,
  );
}

async function checkScannerSignalWhipsaw(params: {
  symbol: string;
  side: "long" | "short";
  riskProfile: PositionRiskProfile;
  base: {
    symbol: string;
    side: "long" | "short";
    leverage: number;
    amountUsdt: number;
    warnings: string[];
  };
  activePositionsCount: number;
}): Promise<OpenRiskCheckResult | undefined> {
  const enabled = ((await getRuntimeString(
    "SCANNER_SIGNAL_WHIPSAW_GUARD_ENABLED",
    String(process.env.SCANNER_SIGNAL_WHIPSAW_GUARD_ENABLED ?? "true"),
  )) || "true") !== "false";
  if (!enabled) return undefined;
  if (params.riskProfile === "long_term") return undefined;

  const windowMinutes = positiveRuntimeNumber(
    await getRuntimeNumber(
      "SCANNER_SIGNAL_WHIPSAW_WINDOW_MINUTES",
      Number.parseFloat(String(process.env.SCANNER_SIGNAL_WHIPSAW_WINDOW_MINUTES ?? "90")) || 90,
    ),
    90,
  );
  const cooldownMinutes = positiveRuntimeNumber(
    await getRuntimeNumber(
      "SCANNER_SIGNAL_WHIPSAW_COOLDOWN_MINUTES",
      Number.parseFloat(String(process.env.SCANNER_SIGNAL_WHIPSAW_COOLDOWN_MINUTES ?? "120")) || 120,
    ),
    120,
  );
  const minSignals = Math.max(3, Math.floor(positiveRuntimeNumber(
    await getRuntimeNumber(
      "SCANNER_SIGNAL_WHIPSAW_MIN_SIGNALS",
      Number.parseFloat(String(process.env.SCANNER_SIGNAL_WHIPSAW_MIN_SIGNALS ?? "4")) || 4,
    ),
    4,
  )));
  const minFlips = Math.max(2, Math.floor(positiveRuntimeNumber(
    await getRuntimeNumber(
      "SCANNER_SIGNAL_WHIPSAW_MIN_FLIPS",
      Number.parseFloat(String(process.env.SCANNER_SIGNAL_WHIPSAW_MIN_FLIPS ?? "3")) || 3,
    ),
    3,
  )));

  const res = await dbClient.execute({
    sql: `SELECT strftime('%Y-%m-%dT%H:%M:%fZ', timestamp) AS timestamp, decision FROM agent_decisions
          WHERE decision LIKE ?
          ORDER BY julianday(agent_decisions.timestamp) DESC, id DESC LIMIT 30`,
    args: [`%扫描端AI决策 ${params.symbol}:%`],
  });
  const cutoffMs = Date.now() - windowMinutes * 60_000;
  const signals = res.rows
    .map((row: Record<string, unknown>) => {
      const text = String(row.decision || "");
      const matched = text.match(/enter_(long|short)/);
      return {
        timestamp: String(row.timestamp || ""),
        side: matched?.[1] as "long" | "short" | undefined,
      };
    })
    .filter((row) => row.side && parseDbTimeMs(row.timestamp) >= cutoffMs)
    .sort((a, b) => parseDbTimeMs(a.timestamp) - parseDbTimeMs(b.timestamp));

  if (signals.length < minSignals) return undefined;

  let flips = 0;
  for (let i = 1; i < signals.length; i++) {
    if (signals[i].side !== signals[i - 1].side) flips++;
  }
  if (flips < minFlips) return undefined;

  const lastSignalMs = parseDbTimeMs(signals[signals.length - 1].timestamp);
  const retryAfterMs = Math.max(0, lastSignalMs + cooldownMinutes * 60_000 - Date.now());
  if (retryAfterMs <= 0) return undefined;

  return rejectOpenRisk(
    {
      ...params.base,
      activePositionsCount: params.activePositionsCount,
      retryAfterMs,
      eligibleAt: new Date(Date.now() + retryAfterMs).toISOString(),
      meta: {
        cooldownKey: buildPositionProfileActionKey({
          symbol: params.symbol,
          side: params.side,
          riskProfile: params.riskProfile,
        }),
        riskProfile: params.riskProfile,
        windowMinutes,
        cooldownMinutes,
        signalCount: signals.length,
        flips,
        directions: signals.map((signal) => signal.side),
      },
    },
    "signal_whipsaw_cooldown",
    `拒绝开仓 ${params.symbol}：扫描端 ${windowMinutes.toFixed(0)} 分钟内出现 ${signals.length} 次高分方向信号且反转 ${flips} 次，判定为震荡抖动，冷却 ${cooldownMinutes.toFixed(0)} 分钟。`,
  );
}

function entryBand(bars15m: any[], bars1h: any[]) {
  const candles15m = bars15m;
  const closes15m = candles15m
    .map((c: any) => (c && typeof c === "object" && "c" in c) ? Number.parseFloat(c.c) : Array.isArray(c) ? Number.parseFloat(c[2]) : NaN)
    .filter((n: number) => Number.isFinite(n));
  const midMA = (arr: number[], period: number) => {
    if (arr.length < period) return 0;
    const recent = arr.slice(-period);
    const sum = recent.reduce((a, b) => a + b, 0);
    return sum / period;
  };
  const stdDev = (arr: number[], period: number) => {
    if (arr.length < period) return 0;
    const recent = arr.slice(-period);
    const mean = recent.reduce((a, b) => a + b, 0) / period;
    const variance = recent.reduce((s, v) => s + Math.pow(v - mean, 2), 0) / period;
    return Math.sqrt(variance);
  };
  const bbPeriod = 20;
  const k = 2;
  const mid = midMA(closes15m, bbPeriod);
  const sd = stdDev(closes15m, bbPeriod);
  const upper = mid + k * sd;
  const lower = mid - k * sd;
  const bbWidthPercent = mid > 0 ? ((upper - lower) / mid) * 100 : 0;
  const midPrev = midMA(closes15m.slice(0, -1), bbPeriod);
  const bandSlopePercent = (midPrev > 0 && mid > 0) ? ((mid - midPrev) / midPrev) * 100 : 0;
  // 计算15m MACD 绝对值（用于过滤零轴附近震荡）
  const calcEMA = (prices: number[], period: number) => {
    if (prices.length === 0) return 0;
    const kf = 2 / (period + 1);
    let ema = prices[0];
    for (let i = 1; i < prices.length; i++) {
      ema = prices[i] * kf + ema * (1 - kf);
    }
    return ema;
  };
  const calcMACD = (prices: number[]) => {
    if (prices.length < 26) return 0;
    const ema12 = calcEMA(prices, 12);
    const ema26 = calcEMA(prices, 26);
    return ema12 - ema26;
  };
  const macd15mAbs = Math.abs(calcMACD(closes15m));
  // 计算1h EMA20/50 用于方向一致性检查
  const candles1hDir = bars1h;
  const closes1h = candles1hDir
    .map((c: any) => (c && typeof c === "object" && "c" in c) ? Number.parseFloat(c.c) : Array.isArray(c) ? Number.parseFloat(c[2]) : NaN)
    .filter((n: number) => Number.isFinite(n));
  const ema20_1h = calcEMA(closes1h, 20);
  const ema50_1h = calcEMA(closes1h, 50);
  const upTrend1h = ema20_1h >= ema50_1h;
  const downTrend1h = ema20_1h <= ema50_1h && Math.abs(ema20_1h - ema50_1h) > 0;
  // 中文注释：窄带分级（更宽容）
  // 中文注释：适度放宽“普通窄带”识别阈值：0.9% → 0.8%，增强强通过比例
  const narrowWidth = bbWidthPercent < 0.8;
  const flatBand = Math.abs(bandSlopePercent) < 0.25;
  const macdNearZero = macd15mAbs < 0.25;
  const superNarrow = (bbWidthPercent < 0.6) && (Math.abs(bandSlopePercent) < 0.15) && (macd15mAbs < 0.1);
  return { bbWidthPercent, bandSlopePercent, upTrend1h, downTrend1h, narrowWidth, flatBand, macdNearZero, superNarrow,
    macd15mAbs, reference: closes15m.at(-1) ?? 0, samples: closes15m.length };
}

function entryConfirmation(bars15m: any[], bars1h: any[], windowTime: number,
  side: "long" | "short", scannerTrustedSignal: boolean, directionBandNeeded: boolean, minChecks: number) {
  const candles15m2 = entryWindowCandles(bars15m, 900000, windowTime);
  const highs15m = candles15m2
    .map((c: any) => (c && typeof c === "object" && "h" in c) ? Number.parseFloat(c.h) : Array.isArray(c) ? Number.parseFloat(c[3]) : NaN)
    .filter((n: number) => Number.isFinite(n));
  const lows15m = candles15m2
    .map((c: any) => (c && typeof c === "object" && "l" in c) ? Number.parseFloat(c.l) : Array.isArray(c) ? Number.parseFloat(c[4]) : NaN)
    .filter((n: number) => Number.isFinite(n));
  const closes15m2 = candles15m2
    .map((c: any) => (c && typeof c === "object" && "c" in c) ? Number.parseFloat(c.c) : Array.isArray(c) ? Number.parseFloat(c[2]) : NaN)
    .filter((n: number) => Number.isFinite(n));
  const vols15m = candles15m2
    .map((c: any) => (c && typeof c === "object" && "v" in c) ? Number.parseFloat(c.v) : Array.isArray(c) ? Number.parseFloat(c[1]) : 0)
    .filter((n: number) => Number.isFinite(n) && n >= 0);

  const ema = (prices: number[], period: number) => {
    if (prices.length === 0) return 0;
    const k = 2 / (period + 1);
    let e = prices[0];
    for (let i = 1; i < prices.length; i++) e = prices[i] * k + e * (1 - k);
    return e;
  };

  const lastClose = closes15m2.at(-1) || 0;
  const lastCandle = candles15m2.at(-1);
  const lastOpen = lastCandle ? (lastCandle.o ? Number.parseFloat(lastCandle.o) : Array.isArray(lastCandle) ? Number.parseFloat(lastCandle[5]) : NaN) : NaN;
  const ema20_15m = ema(closes15m2, 20);
  const avgVol15m = vols15m.length ? (vols15m.reduce((a, b) => a + b, 0) / vols15m.length) : 0;
  const lastVol = vols15m.at(-1) || 0;

  // 中文注释：计算15m ATR（近20根），用于将突破与回测容差自适应到波动率
  // 这样不同交易对与不同波动阶段的门槛不至于过严/过松
  const calcATR = (highs: number[], lows: number[], closes: number[], period: number) => {
    const len = Math.min(highs.length, lows.length, closes.length);
    if (len < period + 1) return 0;
    const start = len - period;
    let sumTR = 0;
    for (let i = start; i < len; i++) {
      const h = highs[i];
      const l = lows[i];
      const prevC = closes[i - 1];
      const tr = Math.max(
        h - l,
        Math.abs(h - prevC),
        Math.abs(l - prevC),
      );
      sumTR += tr;
    }
    return sumTR / period;
  };
  const atr15 = calcATR(highs15m, lows15m, closes15m2, 20);
  const atrRel = lastClose > 0 ? (atr15 / lastClose) : 0; // ATR相对比例
  // 中文注释：入场窗口容差适度放宽以提高趋势突破的识别与通过率
  const tolBreak = Math.max(0.0005, 0.15 * atrRel); // 突破容差：至少0.05%，随ATR放宽（从0.2降至0.15）
  const tolRetest = Math.max(0.0015, 0.6 * atrRel); // 回测容差：至少0.15%，随ATR放宽（从0.5升至0.6）

  // Keep raw bars aligned; neither retest nor confirmation defines its own historical level.
  const breakout = evaluateBreakoutRetest(candles15m2.map((c: any) => ({
    high: Number.parseFloat(Array.isArray(c) ? c[3] : c?.h),
    low: Number.parseFloat(Array.isArray(c) ? c[4] : c?.l),
    close: Number.parseFloat(Array.isArray(c) ? c[2] : c?.c),
    volume: Number.parseFloat(Array.isArray(c) ? c[1] : c?.v),
  })), tolBreak, tolRetest);

  // 中文注释：EMA20贴近容差略放宽 0.5% → 0.7%
  const nearEma20 = ema20_15m > 0 ? (Math.abs(lastClose - ema20_15m) / ema20_15m) <= 0.007 : false; // 距离≤0.7%
  const candles1hDir2 = entryWindowCandles(bars1h, 3600000, windowTime);
  const closes1h2 = candles1hDir2
    .map((c: any) => (c && typeof c === "object" && "c" in c) ? Number.parseFloat(c.c) : Array.isArray(c) ? Number.parseFloat(c[2]) : NaN)
    .filter((n: number) => Number.isFinite(n));
  const ema20_1h_2 = ema(closes1h2, 20);
  const ema50_1h_2 = ema(closes1h2, 50);
  const upTrend1h2 = ema20_1h_2 >= ema50_1h_2;
  const downTrend1h2 = ema20_1h_2 <= ema50_1h_2 && Math.abs(ema20_1h_2 - ema50_1h_2) > 0;

  const entryWindowOk = side === "long"
    ? (breakout.long || nearEma20) && upTrend1h2
    : (breakout.short || nearEma20) && downTrend1h2;

  // ====== 进一步时机优化：RSI上穿与布林中轨条件 + 大阴阳线过滤 ======
  const calcRSI = (prices: number[], period: number) => {
    if (prices.length < period + 1) return 50;
    let gains = 0, losses = 0;
    for (let i = prices.length - period; i < prices.length; i++) {
      const change = prices[i] - prices[i - 1];
      if (change > 0) gains += change; else losses -= change;
    }
    const avgGain = gains / period;
    const avgLoss = losses / period;
    if (avgLoss === 0) return avgGain > 0 ? 100 : 50;
    const rs = avgGain / avgLoss;
    const rsi = 100 - 100 / (1 + rs);
    return Math.max(0, Math.min(100, rsi));
  };
  const rsi14Cur = calcRSI(closes15m2, 14);
  const rsi14Prev = calcRSI(closes15m2.slice(0, -1), 14);
  const longRsiCross = ((rsi14Prev <= 35) && (rsi14Cur > rsi14Prev)) || ((rsi14Cur - rsi14Prev) >= 2);
  const shortRsiCross = ((rsi14Prev >= 65) && (rsi14Cur < rsi14Prev)) || ((rsi14Prev - rsi14Cur) >= 2);

  // 布林中轨（MB）作为方向过滤：多单收盘需在MB之上，空单在MB之下
  const mean20 = (arr: number[]) => {
    if (arr.length < 20) return 0;
    const recent = arr.slice(-20);
    return recent.reduce((a, b) => a + b, 0) / recent.length;
  };
  const mb20 = mean20(closes15m2);
  const bandOk = side === "long" ? (lastClose >= mb20) : (lastClose <= mb20);

  // 大阴阳线过滤：使用真实K线实体，并随ATR自适应，避免把高波动下的正常回踩误判为硬反杀
  const prevClose2 = closes15m2.length >= 2 ? closes15m2[closes15m2.length - 2] : lastClose;

  const rsiOk = side === "long" ? longRsiCross : shortRsiCross;
  const bandCheckOk = directionBandNeeded ? bandOk : true;
  const oppositeCandleGuard = evaluateOppositeCandleGuard({
    side,
    scannerTrustedSignal,
    open: Number.isFinite(lastOpen) ? lastOpen : prevClose2,
    close: lastClose,
    previousClose: prevClose2,
    atrRel,
    lastVolume: lastVol,
    avgVolume: avgVol15m,
    entryWindowOk,
    rsiOk,
    bandOk,
  });
  const checksMet = (entryWindowOk ? 1 : 0) + (rsiOk ? 1 : 0) + (bandCheckOk ? 1 : 0);
  const requiredEntryChecks = Math.max(1, Math.min(3, minChecks));
  const allEntryChecksOk = (checksMet >= requiredEntryChecks) && !oppositeCandleGuard.shouldReject;
  const allowDegraded = !oppositeCandleGuard.shouldReject && checksMet === 1 && requiredEntryChecks <= 2;
  return { windowTime, candles15m2, lastCandle, lastClose, ema20_15m, entryWindowOk, rsiOk, bandCheckOk, oppositeCandleGuard, checksMet, requiredEntryChecks, allEntryChecksOk, rsi14Cur, rsi14Prev, allowDegraded };
}

function chopProbeScoreMin() {
  return getRuntimeNumber("PROBE_IN_CHOP_SCORE_MIN", Number.parseFloat(process.env.PROBE_IN_CHOP_SCORE_MIN ?? "85") || 85);
}

async function chopHighScoreMin() {
  const value = await getRuntimeNumber("CHOP_HIGH_SCORE_MIN", Number.parseFloat(process.env.CHOP_HIGH_SCORE_MIN ?? "75") || 75);
  return Number.isFinite(value) ? value : 75;
}

// Advisory only. Submission repeats the full risk check against a fresh quote.
export async function portfolioMarketGate(symbol: string, side: "long" | "short", amountUsdt: number, leverage: number,
  study?: GateDiagnostics) {
  const warnings: string[] = [];
  const result = await checkExecutionMarketGate({
    source: "llm", symbol, side, riskProfile: "medium_term", portfolioPreview: true, study,
    base: { symbol, side, amountUsdt, leverage, warnings }, activePositionsCount: 0,
  });
  if (warnings.length) return "check_failed";
  if (result) return result.reasonCode || "check_failed";
  const client = createExchangeClient();
  const contract = symbol + "_USDT";
  const now = Date.now();
  const [m, h] = await Promise.all([
    client.getFuturesCandles(contract, "15m", 60), client.getFuturesCandles(contract, "1h", 120),
  ]);
  return previewEntryWindow(m, h, now, side, study);
}

export function previewEntryWindow(m: any[], h: any[], now: number, side: "long" | "short", study?: GateDiagnostics) {
  const band = entryBand(m, h);
  const evaluate = (nearZero: boolean, superNarrow: boolean) => {
    if (superNarrow && !(side === "long" ? band.upTrend1h : band.downTrend1h)) return "wait";
    const window = entryConfirmation(m, h, now, side, false, band.narrowWidth || nearZero,
      POSITION_PROFILES.medium_term.entryGate.minConfirmationChecks);
    return window.allEntryChecksOk ? "strong" : window.allowDegraded ? "degraded" : "wait";
  };
  const live = evaluate(band.macdNearZero, band.superNarrow);
  if (study) {
    // Replay the SAME window with |EMA12-EMA26|/price expressed in percentage points.
    // The 0.25% / 0.10% cutoffs are experimental. They cannot change the actual result.
    study.macd = null;
    try {
      const { reference, macd15mAbs: absolute, bbWidthPercent, bandSlopePercent } = band;
      const relativePct = absolute / reference * 100;
      const bandOpen = alignedPreviewOpen(m, now, 900_000);
      if (bandOpen && alignedPreviewOpen(h, now, 3_600_000) && reference > 0 && Number.isFinite(relativePct) &&
          band.samples >= 26 && band.samples === m.length) {
        const normalized = evaluate(relativePct < 0.25,
          bbWidthPercent < 0.6 && Math.abs(bandSlopePercent) < 0.15 && relativePct < 0.1);
        study.macd = {asOf:now, bandOpen, confirmedThrough:Math.floor(now/900_000)*900_000,
          absolute, reference, relativePct, live, normalized};
      }
    } catch {
      // A skipped live confirmation (super-narrow) may lack valid history for replay.
    }
  }
  return live === "wait" ? "entry_window_wait" : null;
}

async function checkExecutionMarketGate(params: {
  portfolioPreview?: boolean;
  study?: GateDiagnostics;
  source?: "llm" | "scanner" | "manual";
  symbol: string;
  side: "long" | "short";
  riskProfile: PositionRiskProfile;
  base: {
    symbol: string;
    side: "long" | "short";
    leverage: number;
    amountUsdt: number;
    warnings: string[];
  };
  activePositionsCount: number;
  executionContext?: OpenExecutionContext;
}): Promise<OpenRiskCheckResult | undefined> {
  const quant = quantExecutionContext.getStore();
  if (quant) {
    try { await validateQuantExecution(params.symbol, params.side, createExchangeClient()); return undefined; }
    catch(error) {
      const block=quantLiquidityBlockResult(error,false);
      if(block && (block.reasonCode==='quant_entry_plan_changed'||block.reasonCode==='quant_entry_estimate_rejected'||block.reasonCode==='quant_entry_quote_stale'||
        (usesBinanceValidationIoc(getExchangeType(), quant.signal, quant.config) &&
          (block.reasonCode==='scanner_execution_depth'||block.reasonCode==='scanner_execution_spread'||block.reasonCode==='scanner_execution_price_gap'))))
        return rejectOpenRisk({...params.base,activePositionsCount:params.activePositionsCount,meta:{quantEntryEvidence:block.evidence}},block.reasonCode,block.message);
      const entryCompatibility=quant.entryCompatibility;
      if(entryCompatibility)writeRejectionAudit("quant_entry_compatibility",{symbol:params.symbol,side:params.side,reason:"quant_entry_incompatible",entryCompatibility});
      return rejectOpenRisk({...params.base,activePositionsCount:params.activePositionsCount,meta:{entryCompatibility}}, "check_failed", `量化执行复核失败：${getErrorMessage(error)}`);
    }
  }
  const enabled = ((await getRuntimeString(
    "EXECUTION_MARKET_GATE_ENABLED",
    String(process.env.EXECUTION_MARKET_GATE_ENABLED ?? "true"),
  )) || "true") !== "false";
  if (!enabled) return undefined;

  try {
    const profileDefinition = POSITION_PROFILES[params.riskProfile];
    const profileEnvPrefix = `PROFILE_${params.riskProfile.toUpperCase()}`;
    const mdMod: typeof import("./marketData.js") = await import("./marketData.js");
    let regimeRes = params.source === "scanner" ? undefined : params.executionContext?.regimeResult;
    if (!regimeRes) {
      recordOpenContextRequest(params.executionContext, "regime");
      regimeRes = await mdMod.getMarketRegime(params.symbol, params.source === "scanner" ? "scanner" : "execution", params.study);
      if (params.executionContext) params.executionContext.regimeResult = regimeRes;
    }
    const regime = String(regimeRes?.regime || "chop");
    const score = Number(regimeRes?.score || 0);
    if (params.portfolioPreview && regime === "chop" &&
        !(score >= Math.min(await chopProbeScoreMin(), await chopHighScoreMin()))) {
      return rejectOpenRisk({ ...params.base, activePositionsCount: params.activePositionsCount },
        "execution_market_gate", "regime=chop");
    }
    const indicators15m = (regimeRes?.indicators15m || {}) as Record<string, unknown>;
    const adx14 = Number(regimeRes?.adx14 ?? indicators15m.adx14 ?? 0);
    const volumeRatio = resolveIndicatorVolumeRatio(indicators15m);
    const volumeBarUnclosed = indicators15m.volumeBarUnclosed === true;
    const volumeBarProgress = Number.isFinite(Number(indicators15m.volumeBarProgress))
      ? Number(indicators15m.volumeBarProgress)
      : undefined;
    const rsi7 = Number(indicators15m.rsi7 ?? 50);
    const hardChopAdx = positiveRuntimeNumber(
      await getRuntimeNumber(
        `${profileEnvPrefix}_EXECUTION_CHOP_ADX_BLOCK_BELOW`,
        Number.parseFloat(String(process.env[`${profileEnvPrefix}_EXECUTION_CHOP_ADX_BLOCK_BELOW`] ?? profileDefinition.entryGate.hardChopAdx)) || profileDefinition.entryGate.hardChopAdx,
      ),
      profileDefinition.entryGate.hardChopAdx,
    );
    const configuredMinVolumeRatio = positiveRuntimeNumber(
      await getRuntimeNumber(
        "EXECUTION_BREAKOUT_MIN_REALTIME_VOLUME_RATIO",
        Number.parseFloat(String(process.env.EXECUTION_BREAKOUT_MIN_REALTIME_VOLUME_RATIO ?? "1.3")) || 1.3,
      ),
      1.3,
    );
    const minVolumeRatio = await resolveRealtimeVolumeRatioThreshold(configuredMinVolumeRatio, params.source === "scanner" ? "scanner" : "execution");
    const profileMinVolumeRatio = await resolveRealtimeVolumeRatioThreshold(profileDefinition.entryGate.minVolumeRatio, params.source === "scanner" ? "scanner" : "execution");
    const shortRsiFloor = positiveRuntimeNumber(
      await getRuntimeNumber(
        "EXECUTION_SHORT_RSI7_FLOOR",
        Number.parseFloat(String(process.env.EXECUTION_SHORT_RSI7_FLOOR ?? "35")) || 35,
      ),
      35,
    );
    const longRsiCeiling = positiveRuntimeNumber(
      await getRuntimeNumber(
        "EXECUTION_LONG_RSI7_CEILING",
        Number.parseFloat(String(process.env.EXECUTION_LONG_RSI7_CEILING ?? "65")) || 65,
      ),
      65,
    );
    const classification = classifyExecutionMarketGate({
      regime,
      adx14,
      volumeRatio,
      rsi7,
      side: params.side,
      hardChopAdx,
      minVolumeRatio: Math.max(minVolumeRatio, profileMinVolumeRatio),
      shortRsiFloor,
      longRsiCeiling,
    });
    if (classification.action === "pass") {
      const regimeScoreMin = positiveRuntimeNumber(
        await getRuntimeNumber(
          `${profileEnvPrefix}_REGIME_SCORE_MIN`,
          Number.parseFloat(String(process.env[`${profileEnvPrefix}_REGIME_SCORE_MIN`] ?? profileDefinition.entryGate.regimeScoreMin)) || profileDefinition.entryGate.regimeScoreMin,
        ),
        profileDefinition.entryGate.regimeScoreMin,
      );
      const profileMaxSpread = positiveRuntimeNumber(
        await getRuntimeNumber(
          `${profileEnvPrefix}_OPEN_MAX_SPREAD`,
          Number.parseFloat(String(process.env[`${profileEnvPrefix}_OPEN_MAX_SPREAD`] ?? profileDefinition.entryGate.maxSpread)) || profileDefinition.entryGate.maxSpread,
        ),
        profileDefinition.entryGate.maxSpread,
      );
      let spread = 0;
      let imbalance = 0.5;
      try {
        let microRes = params.executionContext?.microstructureResult;
        if (!microRes) {
          recordOpenContextRequest(params.executionContext, "microstructure");
          microRes = (await mdMod.getMicrostructureTool.execute?.({ symbol: params.symbol, depth: 20 })) as Record<string, unknown>;
          if (params.executionContext) params.executionContext.microstructureResult = microRes;
        }
        ({ spread, imbalance } = validateExecutionMicrostructure(microRes));
      } catch (error) {
        return rejectOpenRisk({ ...params.base, activePositionsCount: params.activePositionsCount },
          "check_failed", `执行盘口复核数据不可用：${getErrorMessage(error)}`);
      }
      const spreadOk = spread >= 0 && spread <= profileMaxSpread;
      const directionalOk = params.side === "long" ? imbalance >= 0.51 : imbalance <= 0.49;
      const regimeOk = regime !== "chop" && score >= regimeScoreMin;
      const confirmationCount =
        (regimeOk ? 1 : 0) +
        (volumeRatio >= profileDefinition.entryGate.minVolumeRatio ? 1 : 0) +
        (spreadOk ? 1 : 0) +
        (directionalOk ? 1 : 0);
      const profileReasons: string[] = [];
      if (!profileDefinition.entryGate.allowChopProbe && regime === "chop") {
        profileReasons.push(`${profileDefinition.label} 不允许横盘试探`);
      }
      if (score < regimeScoreMin) profileReasons.push(`regime score=${score.toFixed(1)} < ${regimeScoreMin}`);
      if (!spreadOk) profileReasons.push(`spread=${spread.toFixed(2)} > ${profileMaxSpread}`);
      if (confirmationCount < profileDefinition.entryGate.minConfirmationChecks) {
        profileReasons.push(`档案确认项 ${confirmationCount}/${profileDefinition.entryGate.minConfirmationChecks}`);
      }
      if (profileReasons.length === 0) return undefined;

      const isFatal = profileDefinition.entryEngine === "long_trend" || !profileDefinition.entryGate.allowChopProbe;
      const retryMinutes = positiveRuntimeNumber(
        await getRuntimeNumber(
          "EXECUTION_MARKET_GATE_RETRY_MINUTES",
          Number.parseFloat(String(process.env.EXECUTION_MARKET_GATE_RETRY_MINUTES ?? "30")) || 30,
        ),
        30,
      );
      const retryAfterMs = retryMinutes * 60_000;
      writeRejectionAudit(isFatal ? "profile_entry_gate" : "profile_entry_timing", {
        symbol: params.symbol,
        side: params.side,
        riskProfile: params.riskProfile,
        entryEngine: profileDefinition.entryEngine,
        reason: profileReasons.join("; "),
        regime,
        score,
        marketDataSource: regimeRes?.marketDataSource,
      candleBasis: regimeRes?.candleBasis,
      indicators: { adx14, volumeRatio, rsi7, volumeBarUnclosed, volumeBarProgress },
        microstructure: { spread, imbalance },
        thresholds: {
          regimeScoreMin,
          maxSpread: profileMaxSpread,
          minConfirmationChecks: profileDefinition.entryGate.minConfirmationChecks,
        },
      });
      return rejectOpenRisk(
        {
          ...params.base,
          activePositionsCount: params.activePositionsCount,
          retryAfterMs,
          eligibleAt: new Date(Date.now() + retryAfterMs).toISOString(),
          meta: {
            riskProfile: params.riskProfile,
            entryEngine: profileDefinition.entryEngine,
            regime,
            score,
            spread,
            imbalance,
            confirmationCount,
            retryMinutes,
          },
          action: isFatal ? "block" : "wait",
        },
        isFatal ? "execution_market_gate" : "execution_market_timing",
        `${isFatal ? "拒绝" : "等待"}开仓 ${params.symbol}：${profileDefinition.label} 档案入场引擎 ${profileDefinition.entryEngine} 未通过（${profileReasons.join("；")}）`,
      );
    }

    const retryMinutes = positiveRuntimeNumber(
      await getRuntimeNumber(
        "EXECUTION_MARKET_GATE_RETRY_MINUTES",
        Number.parseFloat(String(process.env.EXECUTION_MARKET_GATE_RETRY_MINUTES ?? "30")) || 30,
      ),
      30,
    );
    const retryAfterMs = retryMinutes * 60_000;
    const isFatal = classification.action === "block";
    const reasons = classification.reasons;
    writeRejectionAudit(isFatal ? "execution_market_gate" : "execution_market_timing", {
      symbol: params.symbol,
      side: params.side,
      reason: reasons.join("; "),
      regime,
      score: Number(regimeRes?.score || 0),
      indicators: { adx14, volumeRatio, rsi7, volumeBarUnclosed, volumeBarProgress },
      thresholds: { hardChopAdx, minVolumeRatio: Math.max(minVolumeRatio, profileMinVolumeRatio), shortRsiFloor, longRsiCeiling },
    });
    return rejectOpenRisk(
      {
        ...params.base,
        activePositionsCount: params.activePositionsCount,
        retryAfterMs,
        eligibleAt: new Date(Date.now() + retryAfterMs).toISOString(),
        meta: {
          regime,
          marketDataSource: regimeRes?.marketDataSource,
          candleBasis: regimeRes?.candleBasis,
          adx14,
          volumeRatio,
          volumeBarUnclosed,
          volumeBarProgress,
          rsi7,
          thresholds: { hardChopAdx, minVolumeRatio: Math.max(minVolumeRatio, profileMinVolumeRatio), shortRsiFloor, longRsiCeiling },
          retryMinutes,
          timingOnly: !isFatal,
        },
        action: isFatal ? "block" : "wait",
      },
      classification.reasonCode || (isFatal ? "execution_market_gate" : "execution_market_timing"),
      `${isFatal ? "拒绝" : "等待"}开仓 ${params.symbol}：执行前实时市场复核未通过（${reasons.join("；")}）。`,
    );
  } catch (error) {
    if (params.source === "scanner") {
      return rejectOpenRisk({ ...params.base, activePositionsCount: params.activePositionsCount },
        "check_failed", `扫描开仓市场复核数据不可用：${getErrorMessage(error)}`);
    }
    params.base.warnings.push(`执行前实时市场复核失败，仅继续执行基础风控：${getErrorMessage(error)}`);
    return undefined;
  }
}

/**
 * 中文注释：读取本系统受控且已绑定明确止损的其他币种被动挂单 ID（4H 中长线直通引擎 GTX 与美股永续 GTX），
 * 避免量化引擎在开仓前与提交前二次校验中将跨引擎受控挂单误判为“未知外部挂单”。
 * 同币种、无止损、非 open 状态、dry_run、异环境及普通 LLM 挂单绝不放行。
 */
export async function loadAllowedIsolatedRestingOrderIds(
  targetSymbol: string,
  db: typeof dbClient = dbClient,
): Promise<ManagedRestingOrders> {
  const allowedOrderIds = new ManagedRestingOrders();
  const envId = quantEnvironment().id;
  const normalizedTarget = normalizeSymbol(targetSymbol);
  const hasResting = (await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='llm_resting_orders'")).rows.length > 0;
  if (hasResting) {
    const restingCols = new Set((await db.execute("PRAGMA table_info(llm_resting_orders)")).rows.map((r) => String(r.name)));
    const ownerExpr = restingCols.has("owner")
      ? restingCols.has("intent_note")
        ? "COALESCE(NULLIF(owner,''), CASE WHEN COALESCE(intent_note,'') LIKE '%midterm_4h%' THEN 'midterm_4h_trend' ELSE '' END)"
        : "COALESCE(owner,'')"
      : restingCols.has("intent_note")
        ? "CASE WHEN COALESCE(intent_note,'') LIKE '%midterm_4h%' THEN 'midterm_4h_trend' ELSE '' END"
        : "''";
    const resting4h = await db.execute({
      sql: `SELECT order_id, symbol, contract FROM llm_resting_orders WHERE environment=? AND status='open' AND ${ownerExpr}='midterm_4h_trend' AND stop_loss>0 AND order_id IS NOT NULL`,
      args: [envId],
    });
    for (const r of resting4h.rows) {
      const orderId = String(r.order_id ?? "").trim();
      if (orderId && normalizeSymbol(String(r.symbol)) !== normalizedTarget) {
        allowedOrderIds.add(orderId, String(r.contract));
      }
    }
  }
  const hasStockResting = (await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tokenized_stock_resting_orders'")).rows.length > 0;
  if (hasStockResting) {
    const stockResting = await db.execute({
      sql: "SELECT order_id, symbol, contract FROM tokenized_stock_resting_orders WHERE environment=? AND execution_mode<>'dry_run' AND status='open' AND stop_loss>0 AND order_id IS NOT NULL AND order_id<>''",
      args: [envId],
    });
    for (const r of stockResting.rows) {
      const orderId = String(r.order_id ?? "").trim();
      if (orderId && normalizeSymbol(String(r.symbol)) !== normalizedTarget) {
        allowedOrderIds.add(orderId, String(r.contract));
      }
    }
  }
  return allowedOrderIds;
}

/**
 * 中文注释：基础开仓硬风控检查。
 * 这里只处理“任何开仓入口都必须一致”的硬性保护，不包含后续策略门槛、
 * Regime、入场窗口、滑点等更重的执行期检查。
 */
export async function preTradeRiskCheck(params: {
  source?: "llm" | "scanner" | "manual";
  symbol: string;
  side: "long" | "short";
  leverage: number;
  amountUsdt: number;
  client?: ExchangeClientLike;
  checkAllowedSymbol?: boolean;
  riskProfile?: PositionRiskProfile;
  timeHorizon?: PositionTimeHorizon;
  intentNote?: string | null;
  executionContext?: OpenExecutionContext;
  /** 仅限仪表盘人工对在持仓位主动加仓（在无 AI/量化决策上下文时才生效），跳过跨引擎合并禁令与新仓重入冷却 */
  allowManualExistingPositionAdd?: boolean;
}): Promise<OpenRiskCheckResult> {
  if ((await pendingPositionExits(dbClient)).some(request => request.symbol === normalizeSymbol(params.symbol)))
    return rejectOpenRisk({ ...params, warnings: [] }, "position_exit_pending", "该币种全平尚未完成，暂停新增或追加仓位");
  if (getDecisionExecutionState()?.inventoryMismatch)
    return rejectOpenRisk({...params,warnings:[]}, "account_halted", "账本与交易所仓位数量待核对，暂停本轮新增风险");
  if ((await pendingPositionReductions(dbClient)).some(request => request.symbol === normalizeSymbol(params.symbol)))
    return rejectOpenRisk({ ...params, warnings: [] }, "position_exit_pending", "该币种授权减仓尚未完成，暂停新增或追加仓位");
  if ((await pendingQuantOrders(dbClient)).length) return rejectOpenRisk({ ...params, warnings: [] }, "account_halted", "量化订单尚未完成核对，暂停新增风险");
  if ((await pendingNativeProtections(dbClient, { entryContract: `${normalizeSymbol(params.symbol)}_USDT` })).length)
    return rejectOpenRisk({ ...params, warnings: [] }, "account_halted", "原生保护单尚未完成核对，暂停新增风险");
  const quantContext = quantExecutionContext.getStore();
  if (params.source === "scanner" && !quantContext &&
    ["scalp", "short_term"].includes(resolvePositionProfile({riskProfile: params.riskProfile, timeHorizon: params.timeHorizon}).riskProfile) &&
    (await loadQuantConfig()).mode === "multi") {
    return rejectOpenRisk({...params,warnings:[]},"quant_mode_changed","多策略模式运行中，旧短线扫描直开已停用");
  }
  if (quantContext && (params.amountUsdt > quantContext.config.marginUsdt + 1e-8 || params.leverage > quantContext.config.leverage)) {
    return rejectOpenRisk({...params,warnings:[]},"quant_budget_exceeded","下单超出多策略单笔预算");
  }
  const client = params.client || createExchangeClient();
  if (quantContext) {
    try {
      assertQuantEntryAllowed();
      assertQuantLeverage(params.leverage);
      await syncQuantFunding(dbClient, client);
      const allowedRestingOrderIds = await loadAllowedIsolatedRestingOrderIds(params.symbol);
      await assertPendingOrdersReduceOnly(client, allowedRestingOrderIds);
      if (params.amountUsdt > quantRiskMargin(quantContext.signal, quantContext.config, quantContext.signal.entry, params.leverage) + 1e-8)
        return rejectOpenRisk({...params,warnings:[]},"quant_budget_exceeded","下单超出量化单笔止损预算");
    } catch (error) {
      return rejectOpenRisk({...params,warnings:[]},"quant_budget_exceeded",getErrorMessage(error));
    }
    const active = await dbClient.execute("SELECT symbol, unrealized_pnl FROM positions WHERE ABS(CAST(quantity AS REAL))>0");
    if (active.rows.length >= quantContext.config.maxPositions || active.rows.some(row=>normalizeSymbol(String(row.symbol))===normalizeSymbol(params.symbol))) return rejectOpenRisk({...params,warnings:[]},"quant_budget_exceeded","实际持仓已变化，禁止超出预算或合并已有策略仓位");
    const { loadScalpLiveDailyLossUsdt } = await import("../../quant/scalpLiveRisk");
    if (await loadScalpLiveDailyLossUsdt() + quantUnrealizedLoss(active.rows) >= quantContext.config.maxDailyLossUsdt) return rejectOpenRisk({...params,warnings:[]},"quant_budget_exceeded","日内已实现亏损与浮亏达到量化限额或统计不可用");
  }
  const symbol = normalizeSymbol(params.symbol);
  const side = params.side;
  let leverage = params.leverage;
  let amountUsdt = params.amountUsdt;
  const executionContext = params.executionContext;
  const exchange = getExchangeType();
  const profile = resolvePositionProfile({
    riskProfile: params.riskProfile,
    timeHorizon: params.timeHorizon,
  });
  const warnings: string[] = [];

  const base = {
    symbol,
    side,
    leverage,
    amountUsdt,
    warnings,
  };

  try {
    if (!Number.isFinite(amountUsdt) || amountUsdt <= 0) {
      return rejectOpenRisk(base, "invalid_amount", `无效的开仓金额: ${amountUsdt}`);
    }
    try { await client.assertTradingInstrumentAvailable?.(`${symbol}_USDT`); }
    catch (error: any) {
      return rejectOpenRisk(base, "trading_instrument_unavailable", `当前交易环境合约不可用或核验失败: ${error?.message || error}`);
    }

    if (!Number.isFinite(leverage) || leverage < 1 || leverage > RISK_PARAMS.MAX_LEVERAGE) {
      return rejectOpenRisk(
        base,
        "invalid_leverage",
        `无效的杠杆倍数: ${leverage}（必须在1-${RISK_PARAMS.MAX_LEVERAGE}之间，最大值由环境变量MAX_LEVERAGE控制）`,
      );
    }

    try {
      assertExchangeSupportsLogicalProfiles(exchange);
    } catch (error: any) {
      return rejectOpenRisk(base, "invalid_amount", error?.message || "当前交易所不支持多周期逻辑仓位");
    }

    if (!quantContext && leverage > profile.definition.maxLeverage) {
      return rejectOpenRisk(
        base,
        "invalid_leverage",
        `${profile.definition.label} 最大允许 ${profile.definition.maxLeverage}x 杠杆，当前请求 ${leverage}x`,
      );
    }

    const tokenized = await readTokenizedStockExecutionOwnership(dbClient, quantEnvironment().id);
    if (tokenized.pending.some(order => order.action === "open") || tokenized.legacySymbols.includes(symbol) ||
        tokenized.positions.some(position => position.symbol === symbol))
      return rejectOpenRisk(base, "tokenized_execution_owner", "美股代币合约仓位或订单已占用该交易账户或标的，等待专用流程处理");
    const safetyMode = await getRuntimeString(
      "OPERATION_SAFETY_MODE",
      process.env.OPERATION_SAFETY_MODE || "normal",
    );
    if (safetyMode === "pause_new_positions" || safetyMode === "close_only") {
      const label = safetyMode === "close_only" ? "只允许平仓" : "暂停开新仓";
      return rejectOpenRisk(base, "safety_mode_blocked", `当前处于${label}模式，禁止新开仓`);
    }

    if (params.checkAllowedSymbol) {
      const { getAllowedSymbols } = await import("../../system/symbolRegistry");
      const allowed = await getAllowedSymbols();
      if (!allowed.includes(symbol)) {
        return rejectOpenRisk(base, "symbol_not_allowed", "符号不在当前可交易 universe，或已被黑名单排除");
      }
    }

    const symbolScopeEnabled = ((await getRuntimeString(
      "SCANNER_DECISION_SYMBOL_SCOPE_ENABLED",
      String(process.env.SCANNER_DECISION_SYMBOL_SCOPE_ENABLED ?? "true"),
    )) || "true") !== "false";
    const decisionOpenSymbolScope = getDecisionExecutionState()?.allowedSymbols;
    if (symbolScopeEnabled && decisionOpenSymbolScope && !decisionOpenSymbolScope.has(symbol)) {
      return rejectOpenRisk(
        base,
        "current_decision_symbol_scope",
        `拒绝开仓 ${symbol}：当前决策仅允许开仓 ${Array.from(decisionOpenSymbolScope).join(", ")}`,
      );
    }

    let allPositions = executionContext?.positionsSnapshot;
    if (!allPositions) {
      recordOpenContextRequest(executionContext, "positions");
      allPositions = await readCryptoRiskRows("positions", () => client.getPositions());
      if (executionContext) executionContext.positionsSnapshot = allPositions;
    }
    const activePositions = allPositions.filter((p: any) => Math.abs(Number.parseFloat(p.size || "0")) !== 0);
    const logicalCountResult = await dbClient.execute("SELECT COUNT(*) AS count FROM positions WHERE ABS(CAST(quantity AS REAL)) > 0");
    const {getActiveLlmRestingOrders}=await import("../../services/restingLimitOrderService");
    const resting = await readCryptoRiskRows("resting_orders", () => getActiveLlmRestingOrders(dbClient));
    const activePositionsCount = Number((logicalCountResult.rows[0] as any)?.count || activePositions.length)+resting.length;
    const isManualExistingAdd = Boolean(params.allowManualExistingPositionAdd) && !getDecisionExecutionState() && !quantContext;
    const mergeableLogicalPosition = await findMergeableLogicalOpenPosition({
      symbol,
      side,
      riskProfile: profile.riskProfile,
      timeHorizon: profile.timeHorizon,
      allowManualExistingPositionAdd: isManualExistingAdd,
    });

    const effectiveMaxPositions = Math.max(
      1,
      Math.floor(await getRuntimeNumber("MAX_POSITIONS", RISK_PARAMS.MAX_POSITIONS)),
    );
    if (activePositionsCount >= effectiveMaxPositions && !mergeableLogicalPosition) {
      return rejectOpenRisk(
        { ...base, activePositionsCount, meta: { maxPositions: effectiveMaxPositions } },
        "max_positions",
        `已达到最大持仓数量限制（${effectiveMaxPositions}个），当前持仓 ${activePositionsCount} 个，无法开新仓`,
      );
    }

    // 中文注释：AI 交易循环与双量化引擎并行时，除受全局 MAX_POSITIONS 约束外，
    // 还受独立的 AI 持仓名额与杠杆上限约束，避免抢占全部槽位与保证金。
    const isAiAutonomousOpen = Boolean(getDecisionExecutionState()) && !quantContext;
    if (isAiAutonomousOpen) {
      const [aiMaxPositions, aiMaxLeverage, openRowsRes] = await Promise.all([
        getAiLoopMaxPositions(),
        getAiLoopMaxLeverage(),
        dbClient.execute("SELECT opened_strategy, intent_note, source FROM positions WHERE ABS(CAST(quantity AS REAL)) > 0"),
      ]);
      const aiOwnedCount = (openRowsRes.rows as any[]).filter((row) => !isQuantManagedPosition(row)).length+
        resting.filter(r=>r.owner!=="midterm_4h_trend").length;
      if (!mergeableLogicalPosition && aiOwnedCount >= aiMaxPositions) {
        return rejectOpenRisk(
          { ...base, activePositionsCount, meta: { aiOwnedCount, aiMaxPositions, maxPositions: effectiveMaxPositions } },
          "ai_max_positions",
          `已达到 AI 循环独立最大持仓配额（${aiMaxPositions}个，当前 AI 自管 ${aiOwnedCount} 个；全账户合计 ${activePositionsCount}/${effectiveMaxPositions}），剩余名额留给量化引擎`,
        );
      }
      if (leverage > aiMaxLeverage) {
        return rejectOpenRisk(
          { ...base, activePositionsCount, meta: { leverage, aiMaxLeverage } },
          "ai_max_leverage",
          `AI 循环开仓杠杆 ${leverage}x 超过并行安全上限 ${aiMaxLeverage}x（可在配置 AI_LOOP_MAX_LEVERAGE 调整）`,
        );
      }
    }

    const existingPosition = activePositions.find((p: any) => {
      const posSymbol = p.contract.replace("_USDT", "");
      const rawSize = Number.parseFloat(p.size || "0");
      const positionSide = String(p.positionSide || p.posSide || "").toLowerCase();
      const existingSide = positionSide === "short" || rawSize < 0 ? "short" : "long";
      return posSymbol === symbol && existingSide === side;
    });

    if (mergeableLogicalPosition) {
      warnings.push(`${symbol} 已有同向 ${profile.definition.label} 逻辑仓 ${mergeableLogicalPosition.positionUid}，本次按加仓合并，不新增逻辑仓`);
    } else if (existingPosition) {
      warnings.push(`${symbol} 已有${side === "long" ? "多" : "空"}单持仓，允许加仓`);
    }

    if (!isManualExistingAdd) {
      const recentCloses = await readRecentCloseTrades(dbClient, { symbol, side, riskProfile: profile.riskProfile });

      if (recentCloses.length > 0) {
        const closeTime = Date.parse(String(recentCloses[0].timestamp));
        const minutesSinceClose = (Date.now() - closeTime) / (1000 * 60);
        const cooldownMinutes = await getReentryCooldownMinutes(profile.riskProfile);

        if (minutesSinceClose < cooldownMinutes) {
          const cooldownRemainingMs = Math.max(0, Math.ceil((cooldownMinutes - minutesSinceClose) * 60_000));
          const eligibleAt = new Date(Date.now() + cooldownRemainingMs).toISOString();
          return rejectOpenRisk(
            {
              ...base,
              activePositionsCount,
              retryAfterMs: cooldownRemainingMs,
              eligibleAt,
              meta: {
                cooldownKey: buildPositionProfileActionKey({ symbol, side, riskProfile: profile.riskProfile }),
                riskProfile: profile.riskProfile,
                timeHorizon: profile.timeHorizon,
                minutesSinceClose,
                cooldownMinutes,
                cooldownRemainingMs,
              },
            },
            "recent_close_cooldown",
            `拒绝开仓 ${symbol}：该币种在 ${minutesSinceClose.toFixed(1)} 分钟前刚平仓，${profile.riskProfile} 重入冷却为 ${cooldownMinutes.toFixed(1)} 分钟。`,
          );
        }

        warnings.push(`${symbol} 距离上次平仓已 ${minutesSinceClose.toFixed(1)} 分钟，通过冷静期检查（冷静期：${cooldownMinutes.toFixed(1)}分钟）`);
      }

      const lossCooldownBlock = await checkSymbolLossCooldown({
        symbol,
        side,
        riskProfile: profile.riskProfile,
        base,
        activePositionsCount,
      });
      if (lossCooldownBlock) return lossCooldownBlock;

      const whipsawBlock = await checkScannerSignalWhipsaw({
        symbol,
        side,
        riskProfile: profile.riskProfile,
        base,
        activePositionsCount,
      });
      if (whipsawBlock) return whipsawBlock;
    }

    const marketGateBlock = await checkExecutionMarketGate({
      source: params.source,
      symbol,
      side,
      riskProfile: profile.riskProfile,
      base,
      activePositionsCount,
      executionContext,
    });
    if (marketGateBlock) return marketGateBlock;

    const readRiskAccount = submissionAccountRead(async () => {
      recordOpenContextRequest(executionContext, "account");
      const { account: snapshot } = await readEntryEvidence(dbClient, () => readCryptoRiskAccount(() => client.getFuturesAccount()));
      if (executionContext) executionContext.accountSnapshot = snapshot;
      return snapshot;
    });
    // Quant starts a new read at each check. Portfolio sizing and the account gates share it within that check.
    const account = quantContext ? await readRiskAccount() : executionContext?.accountSnapshot ?? await readRiskAccount();
    const unrealisedPnl = Number.parseFloat(account.unrealisedPnl || "0");
    // 中文注释：account.total 是钱包余额，账户回撤判断必须使用包含未实现盈亏的真实净值。
    const totalBalance = Number.parseFloat(account.total || "0") + unrealisedPnl;
    const availableBalance = Number.parseFloat(account.available || "0");
    const { halt: accountHalt, risk: accountRisk } = await inspectAndApplyAccountSafety(dbClient, account);
    if (accountHalt) return rejectOpenRisk(base, "account_halted", `账户已熔断: ${accountHalt.reason}`);

    if (quantContext) {
      try {
        const allocation = await allocateQuantLiveRisk(dbClient, client, quantContext.signal,
          quantContext.allocationConfig ?? quantContext.config, quantContext.signal.entry, leverage, readRiskAccount);
        if (amountUsdt > allocation.margin + 1e-8)
          return rejectOpenRisk({...base, activePositionsCount},
            "quant_budget_exceeded", `组合预算复核未通过：${allocation.reason}`);
      } catch (error) {
        return rejectOpenRisk({...base, activePositionsCount},
          "quant_budget_exceeded", getErrorMessage(error));
      }
    }
    if (quantContext && !quantMarginBudgetAllows(account, amountUsdt, quantContext.config.maxTotalMarginUsdt))
      return rejectOpenRisk(base, "quant_budget_exceeded", "账户保证金占用已变化或数据不可用，拒绝突破多策略总预算");
    if (!Number.isFinite(availableBalance) || availableBalance <= 0) {
      return rejectOpenRisk(
        { ...base, activePositionsCount, totalBalance, availableBalance },
        "invalid_available_balance",
        `账户可用资金异常: ${availableBalance} USDT`,
      );
    }

    if (accountRisk.blockNew) {
      const message = accountRisk.status === "unavailable" ? "USDT 风控证据未通过核验，禁止新开仓"
        : `账户回撤已达 ${accountRisk.drawdownPercent.toFixed(2)}% ≥ ${accountRisk.noNewThreshold}%，触发账户级风控，禁止新开仓`;
      writeRejectionAudit("account_drawdown", { symbol, side, reason: accountRisk.status === "unavailable" ? "risk_basis_unavailable" : "no_new_position", accountRisk });
      return rejectOpenRisk({ ...base, activePositionsCount, totalBalance, availableBalance }, "account_drawdown_limit", message);
    }

    // 宏观事件窗口风控：仅在 EVENT_RISK_MODE=enforce 时拦截新增风险；日历不可用时退回基础策略。
    try {
      const eventRisk = await evaluateCurrentEventRisk("open");
      if (eventRisk?.action === "block") {
        const retryAfterMs = eventRisk.retryAt ? Math.max(0, Date.parse(eventRisk.retryAt) - Date.now()) : undefined;
        const message = `当前处于宏观事件风控窗口，暂停新增风险：${eventRisk.reasons.join("；")}`;
        writeRejectionAudit("event_risk_window", { symbol, side, eventIds: eventRisk.eventIds, reasons: eventRisk.reasons, retryAt: eventRisk.retryAt, policyVersion: eventRisk.policyVersion });
        return rejectOpenRisk(
          { ...base, activePositionsCount, totalBalance, availableBalance, eligibleAt: eventRisk.retryAt, retryAfterMs, meta: { eventIds: eventRisk.eventIds, policyVersion: eventRisk.policyVersion } },
          "event_risk_window",
          message,
        );
      }
    } catch (error) {
      logger.warn({ error }, "检查宏观事件风控窗口失败，退回基础策略");
    }

    const approval = portfolioApproval.getStore();
    if (!approval) {
      leverage = quantContext ? Math.min(leverage, quantLeverageLimit()) : clampLeverageForPositionProfile(leverage, profile.riskProfile, RISK_PARAMS.MAX_LEVERAGE);
      const effectiveMaxMarginPct = effectiveProfileMaxMarginPercent(profile.riskProfile, leverage, Boolean(quantContext), totalBalance);
      const profileCappedAmount = clampMarginForPositionProfile(amountUsdt, profile.riskProfile, totalBalance, leverage, Boolean(quantContext));
      if (profileCappedAmount < amountUsdt) {
        warnings.push(
          `${profile.definition.label} 单笔保证金上限为账户 ${(effectiveMaxMarginPct * 100).toFixed(0)}%，开仓金额 ${amountUsdt.toFixed(2)} USDT 已收缩为 ${profileCappedAmount.toFixed(2)} USDT`,
        );
        amountUsdt = profileCappedAmount;
      }
    }

    const cycleRelationDecision = evaluatePositionCycleTransitionDecision({
      symbol,
      side,
      riskProfile: profile.riskProfile,
      timeHorizon: profile.timeHorizon,
      amountUsdt,
      leverage,
      totalBalance,
      intentNote: params.intentNote,
      existingPositions: await loadLogicalPositionsForCycleRelation(symbol),
      policy: resolvePositionCycleRelationPolicyFromEnv(),
    });
    if (!cycleRelationDecision.allowed) {
      return rejectOpenRisk(
        {
          ...base,
          leverage,
          amountUsdt,
          activePositionsCount,
          totalBalance,
          availableBalance,
          meta: {
            ...(cycleRelationDecision.meta || {}),
            relationReasonCode: cycleRelationDecision.reasonCode,
          },
        },
        "position_cycle_relation_limit",
        cycleRelationDecision.message || "多周期仓位关系检查未通过",
      );
    }
    if (cycleRelationDecision.adjustedAmountUsdt < amountUsdt) {
      amountUsdt = cycleRelationDecision.adjustedAmountUsdt;
    }
    for (const warning of cycleRelationDecision.warnings) {
      warnings.push(warning);
    }

    let idleTrialOverrideActive = false;
    try {
      const enableIdleTrialOverride = ((await getRuntimeString("ENABLE_IDLE_TRIAL_OVERRIDE", String(process.env.ENABLE_IDLE_TRIAL_OVERRIDE ?? "true"))) || "true") !== "false";
      if (enableIdleTrialOverride && !approval) {
        const { getStrategyParams, getTradingStrategy } = await import("../../agents/tradingAgent.js");
        const strategy = getTradingStrategy();
        const strategyParams = getStrategyParams(strategy);
        const fallbackIdleHours = await getRuntimeNumber(
          "MAX_IDLE_HOURS_FOR_TRIAL",
          Number.parseFloat(String(process.env.MAX_IDLE_HOURS_FOR_TRIAL ?? "2")),
        );
        const maxIdleHoursCfg = Number.isFinite(Number(strategyParams?.maxIdleHours))
          ? Number(strategyParams.maxIdleHours)
          : fallbackIdleHours;
        if (activePositions.length === 0 && Number.isFinite(maxIdleHoursCfg) && maxIdleHoursCfg > 0) {
          const recentCloses = await readRecentCloseTrades(dbClient);
          const lastCloseTs = recentCloses.length > 0 ? Date.parse(String(recentCloses[0].timestamp)) : undefined;
          const idleMinutes = lastCloseTs ? Math.floor((Date.now() - lastCloseTs) / (1000 * 60)) : 0;
          const idleHours = idleMinutes / 60;
          if (idleHours >= maxIdleHoursCfg) {
            idleTrialOverrideActive = true;
            leverage = Math.min(leverage, 2);
            const capPercent = 0.1;
            const trialCap = totalBalance * capPercent;
            const cappedAmount = Math.min(amountUsdt, trialCap);
            amountUsdt = quantContext ? cappedAmount : Math.max(10, cappedAmount);
            warnings.push(`空仓超时试错模式启用：杠杆≤2x，仓位≤账户${Math.round(capPercent * 100)}% (${amountUsdt.toFixed(2)} USDT)，maxIdleHours=${maxIdleHoursCfg}`);
          }
        }
      }
    } catch {}

    let currentTotalExposure = 0;
    for (const pos of activePositions) {
      const posSize = Math.abs(Number.parseFloat(pos.size || "0"));
      const entryPrice = Number.parseFloat(pos.entryPrice || "0");
      const posQuantoMultiplier = await getOpenContextQuantoMultiplier(executionContext, pos.contract);
      currentTotalExposure += posSize * entryPrice * posQuantoMultiplier;
    }

    const newExposure = amountUsdt * leverage;
    const maxAllowedExposure = totalBalance * RISK_PARAMS.MAX_LEVERAGE;

    if (currentTotalExposure + newExposure > maxAllowedExposure) {
      return rejectOpenRisk(
        {
          ...base,
          leverage,
          amountUsdt,
          activePositionsCount,
          totalBalance,
          availableBalance,
          currentTotalExposure,
          newExposure,
          maxAllowedExposure,
          idleTrialOverrideActive,
        },
        "exposure_limit",
        `新开仓将导致总敞口 ${(currentTotalExposure + newExposure).toFixed(2)} USDT 超过限制 ${maxAllowedExposure.toFixed(2)} USDT（账户净值的${RISK_PARAMS.MAX_LEVERAGE}倍），拒绝开仓`,
      );
    }

    void recordScannerGateEvent({
      stage: "pre_trade_risk",
      gateId: "pre_trade_risk_check",
      action: "pass",
      reasonCode: "pre_trade_risk_pass",
      riskFamilies: [],
      symbol,
      side,
      metadata: {
        activePositionsCount,
        currentTotalExposure,
        newExposure,
        maxAllowedExposure,
        positionCycleRelation: cycleRelationDecision.meta,
      },
    });

    return {
      allowed: true,
      action: "pass",
      warnings,
      meta: {
        positionCycleRelation: cycleRelationDecision.meta,
        positionCycleTransitionType: cycleRelationDecision.transitionType,
        positionCycleSourceUid: cycleRelationDecision.sourcePositionUid || null,
        positionCycleSuggestedSourceReducePercent: cycleRelationDecision.suggestedSourceReducePercent ?? null,
      },
      adjusted: { leverage, amountUsdt },
      context: {
        symbol,
        side,
        activePositionsCount,
        totalBalance,
        availableBalance,
        currentTotalExposure,
        newExposure,
        maxAllowedExposure,
        idleTrialOverrideActive,
      },
    };
  } catch (error: any) {
    return rejectOpenRisk(base, error instanceof CryptoRiskReadError ? error.reasonCode : "check_failed", String(error?.message || error || "开仓前风控校验失败"));
  }
}

/**
 * 开仓资格检查工具
 * 中文注释：只读执行硬风控校验，让 LLM 在真正下单前先知道冷却期、持仓数、资金和敞口限制。
 */
export const checkOpenEligibilityTool = createTool({
  name: "checkOpenEligibility",
  description: "只读检查开仓资格，不会下单。用于 openPosition 前确认档案化冷却、最大逻辑仓位数、资金、账户敞口、符号敞口和对应 riskProfile 的入场引擎；同一 symbol 可存在不同周期/方向的逻辑仓位。若拟使用候选ID或结构退出计划，预检须传入与 openPosition 一致的 positionCycleCandidateId 和 structureExit。allowed 仅表示当前预检通过，提交时仍认领候选并复核报价、数量和预算。若返回 retryAfterMs 或 eligibleAt，本轮不要用相同 symbol+side+riskProfile 反复调用。",
  parameters: z.object({
    symbol: z.string().transform((s) => normalizeSymbol(s)).describe("币种代码"),
    side: z.enum(["long", "short"]).describe("方向：long=做多，short=做空"),
    leverage: z.number().min(1).max(RISK_PARAMS.MAX_LEVERAGE).describe(`杠杆倍数：1-${RISK_PARAMS.MAX_LEVERAGE}`),
    amountUsdt: z.number().positive().describe("拟开仓金额（USDT）"),
    timeHorizon: z.enum(["long_term", "medium_term", "short_term", "scalp"]).describe("持仓周期档案，必须显式传入"),
    riskProfile: z.enum(["long_term", "medium_term", "short_term", "scalp"]).describe("风险档案，必须显式传入"),
    intentNote: z.string().max(500).optional().describe("本次开仓意图说明；反向 hedge 场景需要写明对冲目的和退出条件"),
    positionCycleCandidateId: z.string().min(1).optional().describe("计划使用的中长周期候选ID；预检不认领，提交时仍复核状态和有效期"),
    structureExit: structureExitPlanSchema.optional().describe("拟提交给 openPosition 的同一结构退出计划，预检校验其候选/档案/方向和执行权限前提，不授权下单"),
  }),
  execute: async ({ symbol, side, leverage, amountUsdt, timeHorizon, riskProfile, intentNote,positionCycleCandidateId,structureExit }) => {
    const state = getDecisionExecutionState();
    const scannerAlert = state?.scannerEntryRecheck;
    const generation = (state?.scannerPreflightGeneration ?? 0) + 1;
    const requested = {symbol,side,leverage,amountUsdt,timeHorizon,riskProfile,positionCycleCandidateId,intentNote,structureExit};
    const eligibilityKey = JSON.stringify([symbol,side,leverage,amountUsdt,timeHorizon,riskProfile,positionCycleCandidateId,intentNote,structureExit]);
    if (state?.scannerAlertReadOnly) return {allowed:false,action:"block",reasonCode:"scanner_alert_observe_only"};
    if (state && scannerAlert) {
      state.scannerEligibilityKey = undefined;
      state.scannerPreflight = undefined;
      state.scannerPreflightGeneration = generation;
      const environment = quantEnvironment().id;
      const block = scannerEntryOrderBlock(scannerAlert,{symbol,side,positionCycleCandidateId,riskProfile,timeHorizon},environment);
      if (block) return {allowed:false,action:"block",reasonCode:block};
      const price = await readScannerAlertExecutionPrice(createExchangeClient(), scannerAlert).catch(() => NaN);
      // Reminder trigger already fired before dispatch; preflight checks the authorized [minPrice, maxPrice] entry band & invalidation.
      const status = assessScannerEntryAlert(scannerAlert,quantEnvironment().id,price,Date.now(),{requireTrigger:false});
      if (status !== "ready") return {allowed:false,action:"block",reasonCode:`scanner_alert_${status}`};
    }
    try {await resolveOpenStructureExit({side,riskProfile,timeHorizon,positionCycleCandidateId,structureExit});}
    catch(error){return {allowed:false,action:'block',reasonCode:'invalid_structure_exit_plan',message:getErrorMessage(error)};}
    const resolvedProfile = resolvePositionProfile({ riskProfile, timeHorizon });
    const cacheKey = openEligibilityCacheKey({
      symbol,
      side,
      leverage,
      amountUsdt,
      riskProfile: resolvedProfile.riskProfile,
      timeHorizon: resolvedProfile.timeHorizon,
      intentNote,
    });
    const cached = readCachedTerminalOpenRisk(cacheKey);
    if (cached) return cached;

    let sizing: EntrySizing | undefined;
    let sizingContext: OpenExecutionContext | undefined;
    try {
      const config = await loadEntrySizingConfig();
      if (config.enabled && !quantExecutionContext.getStore()) {
        const plan = await planScannerRiskSizing(dbClient, createExchangeClient(), {symbol,side,leverage,
          riskProfile:resolvedProfile.riskProfile,advisoryMargin:amountUsdt,config});
        sizing = plan.sizing;
        sizingContext = createOpenExecutionContext();
        sizingContext.accountSnapshot = plan.account;
        amountUsdt = sizing.margin;
      }
    } catch (error) {
      return {allowed:false,action:"block",reasonCode:"risk_sizing_invalid",message:getErrorMessage(error)};
    }
    const result = await preTradeRiskCheck({
      symbol,
      side,
      leverage,
      amountUsdt,
      checkAllowedSymbol: true,
      timeHorizon: resolvedProfile.timeHorizon,
      riskProfile: resolvedProfile.riskProfile,
      intentNote,
      executionContext: sizingContext,
    });
    if (sizing && result.allowed) {
      updateEntrySizing(sizing,result.adjusted.amountUsdt,result.adjusted.leverage,
        result.warnings.join("；") || "开仓资格风控限制");
      result.meta = {...result.meta, entrySizing:sizing};
    }
    if(result.allowed)result.meta={...result.meta,executionPreconditions:{scope:'advisory_only',
      structureExit:structureExit?'input_validated_candidate_unclaimed':'not_requested',positionCycleCandidateId:positionCycleCandidateId??null,
      revalidationRequired:true,remainingChecks:['candidate_claim_if_requested','fresh_executable_quote','final_quantity_and_margin','submission_guards']}};
    rememberTerminalOpenRisk(cacheKey, result);
    if (state && scannerAlert && result.allowed) {
      if (generation !== state.scannerPreflightGeneration) return {allowed:false,reasonCode:"scanner_preflight_superseded",action:"block"};
      const id = randomUUID();
      state.scannerEligibilityKey = eligibilityKey;
      state.scannerPreflight = {id, submit: async () => {
        const validated = await openPositionTool.parameters.parseAsync(requested);
        const result = await openPositionTool.execute!(validated);
        return result && typeof result === "object" ? {...result,symbol,side} : result;
      }};
      return {...result, preflightId:id};
    }
    return result;
  },
});

/**
 * 开仓工具
 */
export const scannerPrecheckedOpenTool = createTool({
  name:"openPosition",
  description:"提醒复评专用。只传本轮 checkOpenEligibility 返回的 preflightId。服务器使用预检原始参数，再次检查报价、风险及执行资格。拒绝后结束本轮。",
  parameters:z.object({preflightId:z.string().uuid()}).strict(),
  execute:async ({preflightId}) => {
    const state = getDecisionExecutionState();
    const receipt = state?.scannerPreflight;
    if (!state?.scannerEntryRecheck || !receipt || receipt.id !== preflightId)
      return {success:false,reasonCode:"scanner_alert_preflight_required",message:"需要本轮最新一次已通过的预检凭据"};
    state.scannerPreflight = undefined;
    return receipt.submit();
  },
});

export const openPositionTool = createTool({
  name: "openPosition",
  description: "开仓 - 做多或做空指定币种（使用市价单，立即以当前市场价格成交）。IMPORTANT: 开仓前必须先用getAccountBalance和getPositions工具查询可用资金和现有持仓，避免资金不足。交易手续费约0.05%，避免频繁交易。系统按风险档案设置本地退出条件并维护交易所原生灾难止损；你仍需在每个周期评估是否主动平仓。",
  parameters: z.object({
    // 中文注释：运行时符号校验（免重启接纳新币种）
    symbol: z.string().transform((s) => normalizeSymbol(s)).refine(async (sym) => {
      const { getAllowedSymbols } = await import('../../system/symbolRegistry');
      const allowed = await getAllowedSymbols();
      return allowed.includes(sym);
    }, { message: '符号不在当前可交易 universe，或已被黑名单排除' }).describe("币种代码"),
    side: z.enum(["long", "short"]).describe("方向：long=做多，short=做空"),
    leverage: z.number().min(1).max(RISK_PARAMS.MAX_LEVERAGE).describe(`杠杆倍数（1-${RISK_PARAMS.MAX_LEVERAGE}倍，根据环境变量MAX_LEVERAGE配置）`),
    amountUsdt: z.number().describe("开仓金额（USDT）"),
    // 中文注释：[2025-12-11新增] 信号触发价格，用于检测入场滑点保护
    signalTriggerPrice: z.number().optional().describe("信号触发时的价格（可选，用于入场滑点保护检测）"),
    source: z.enum(["llm", "scanner", "manual"]).optional().describe("决策来源：scanner 表示扫描链路已完成信号/前瞻门槛，manual 表示人工开仓"),
    timeHorizon: z.enum(["long_term", "medium_term", "short_term", "scalp"]).describe("持仓周期档案：long_term/medium_term/short_term/scalp，必须显式传入"),
    riskProfile: z.enum(["long_term", "medium_term", "short_term", "scalp"]).describe("风险档案：long_term/medium_term/short_term/scalp，必须显式传入"),
    positionCycleCandidateId: z.string().min(1).optional().describe("中长周期候选ID；scanner 触发的 medium_term/long_term 候选开仓时必须传入，用于开仓和平仓反馈闭环"),
    structureExit: structureExitPlanSchema.optional().describe("中长周期候选显式结构计划：v1 observe 仅观察；v2 execute 为测试网显式启用后的确定性全平、固定目标减仓或限额 AI 复核。review 必须给出 maxPercentage，并启用对应档案退出复核；批准后绑定原仓位和截止时间，同一规则的减仓目标不重复计算。全部模式保留硬保护。EMA 使用固定 3×period+confirmations-1 根已收盘线，以首 period 根 SMA 初始化。不得从含糊文字推断。"),
    intentNote: z.string().max(500).optional().describe("本次开仓意图说明，用于后续按单风控审计"),
    manualStopLoss: z.number().positive().optional().describe("手动开仓指定的目标原生止损价（可选，直接一步到位挂单避免重复撤挂）"),
    manualTakeProfit: z.number().positive().nullable().optional().describe("手动开仓指定的目标原生止盈价（可选，null 表示不设硬止盈）"),
    pauseAutoManage: z.boolean().optional().describe("手动开仓是否暂停后台自动托管"),
  }),
  execute: async ({ symbol, side, leverage, amountUsdt, signalTriggerPrice, source, timeHorizon, riskProfile, positionCycleCandidateId, intentNote, structureExit, manualStopLoss, manualTakeProfit, pauseAutoManage }) => {
    const state = getDecisionExecutionState();
    const scannerAlert = state?.scannerEntryRecheck;
    if (state?.scannerAlertReadOnly) return {success:false,reasonCode:"scanner_alert_observe_only",message:"行情观察提醒不允许开仓"};
    if (state?.deferredScannerAlertId) return {success:false,reasonCode:"scanner_alert_waiting",message:"本轮已经选择等待原信号的入场条件"};
    if (state && scannerAlert) {
      const block = scannerEntryOrderBlock(scannerAlert,{symbol:normalizeSymbol(symbol),side,positionCycleCandidateId,riskProfile,timeHorizon},quantEnvironment().id);
      if (block) return {success:false,reasonCode:block,message:"开仓请求与原提醒的执行范围不一致"};
      const key = JSON.stringify([normalizeSymbol(symbol),side,leverage,amountUsdt,timeHorizon,riskProfile,positionCycleCandidateId,intentNote,structureExit]);
      if (state.scannerEligibilityKey !== key)
        return {success:false,reasonCode:"scanner_alert_preflight_required",message:"提醒复评需先通过参数一致的开仓资格预检"};
      state.scannerEligibilityKey = undefined;
      source = "llm";
      signalTriggerPrice = undefined;
    }
    const currentQuantContext=quantExecutionContext.getStore();
    const dispatchCallBlock=dispatchCallGuard();
    if(dispatchCallBlock)return {success:false,reasonCode:'dispatch_expired',message:dispatchCallBlock};
    if(currentQuantContext) {
      delete currentQuantContext.entryEstimate;
      delete currentQuantContext.entryPreparationEstimate;
    }
    symbol = normalizeSymbol(symbol);
    let requestedMarginBudget = amountUsdt;
    let quantOrderBudget:QuantOrderBudget|undefined;
    let fillBudget:ReturnType<typeof observeQuantFilledBudget>|undefined;
    let sizingConfig: EntrySizingConfig | undefined;
    let riskSizing: EntrySizing | undefined;
    let scannerSizingPlan: Awaited<ReturnType<typeof planScannerRiskSizing>> | undefined;
    let sizingAudit: EntrySizingAudit | undefined;
    const traceSizing = (reason: string, margin: number, lev: number) => {
      if (riskSizing) updateEntrySizing(riskSizing,margin,lev,reason);
    };
    let frozenStructureExit: StructureExitPlan | undefined;
    if (structureExit !== undefined) {
      try {
        frozenStructureExit = await resolveOpenStructureExit({side,riskProfile,timeHorizon,positionCycleCandidateId,structureExit});
      } catch (error) {
        return {success:false,reasonCode:"invalid_structure_exit_plan",message:error instanceof Error?error.message:String(error)};
      }
    }
    if (!riskProfile || !timeHorizon) {
      void recordScannerGateEvent({
        stage: "open_position",
        gateId: "open_position_input",
        action: "block",
        reasonCode: "missing_position_profile",
        riskFamilies: ["system_guard"],
        symbol,
        side,
        metadata: { riskProfile, timeHorizon, source },
      });
      return {
        success: false,
        message: "开仓必须显式传入 riskProfile 和 timeHorizon，禁止使用默认周期档案。",
        reasonCode: "missing_position_profile",
      };
    }
    // 初始退出价格在成交后依据风险档案计算，原生灾难止损由统一保护服务维护。
    const stopLoss = undefined;
    const takeProfit = undefined;
    const client = createExchangeClient();
    const executionContext = createOpenExecutionContext();
    const contract = `${symbol}_USDT`;
    const requestedLeverage = leverage;
    const requestedAmountUsdt = amountUsdt;
    const scannerTrustedSignal = source === "scanner";
    let strategyForProfile: string | undefined;
    try {
      const { getTradingStrategy } = await import("../../agents/tradingAgent.js");
      strategyForProfile = getTradingStrategy();
    } catch {}
    const positionProfile = resolvePositionProfile({
      riskProfile,
      timeHorizon,
      strategy: strategyForProfile,
    });
    const exchange = getExchangeType();
    const exchangePositionKey = buildExchangePositionKey({ exchange, symbol, side });
    const profileEnvPrefix = `PROFILE_${positionProfile.riskProfile.toUpperCase()}`;
    let validatedPositionCycleCandidateId: string | null = null;
    let positionCycleCandidateClaimToken: string | null = null;
    let positionCycleEnvironment: QuantEnvironment | undefined;
    let positionCycleExecution: PositionCycleExecutionContext | undefined;
    let positionCycleCandidateOrderFilled = false;
    let positionCycleCandidateLinked = false;
    const approval=portfolioApproval.getStore();
    if(approval && (symbol!==approval.symbol||side!==approval.side||currentQuantContext||riskProfile!=="medium_term"||source!=="llm"))
      return {success:false,reasonCode:"portfolio_scope",message:"组合授权与订单不匹配"};
    if (approval) strategyForProfile="portfolio";
    let admission:Admission|undefined;
    const openPositionActionIntentId = `open:${symbol}:${side}:${randomUUID()}`;
    let openPositionActionIntentStarted = false;
    let openPositionActionIntentFilled = false;
    let openPositionActionIntentCommitted = false;
    let openOrderUncertain = false;
    let dispatchedClientOrderId:string|undefined;
    let quantOrderIntentId: string | undefined;
    let manualOpenIntentId: string | undefined;
    const releaseExecution = tryAcquireTradeExecution(symbol, true);
    if (!releaseExecution) return { success: false, reasonCode: "execution_busy", message: "账户增仓或该币种交易正在执行" };
    const openActionLock = tryAcquireSymbolActionLock(symbol, `open-position:${side}:${randomUUID()}`, 5 * 60 * 1000);
    if (!openActionLock) {
      releaseExecution();
      void recordScannerGateEvent({
        stage: "open_position",
        gateId: "symbol_action_lock",
        action: "block",
        reasonCode: "symbol_action_busy",
        riskFamilies: ["system_guard"],
        symbol,
        side,
        metadata: { source, riskProfile, timeHorizon },
      });
      return {
        success: false,
        reasonCode: "symbol_action_busy",
        message: `${symbol} 正在执行其他开平仓或对账动作，请稍后重试`,
      };
    }
    let openLocksReleased = false;
    const releaseOpenLocks = () => {
      if (!openLocksReleased) {
        openLocksReleased = true;
        releaseSymbolActionLock(openActionLock);
        releaseExecution();
      }
    };
    // 中文注释：空仓超时试错模式标记（当超过最大空仓时间时，允许在保守档位下尝试）
    // 中文注释：两类试探模式标记
    // 1) 空仓超时试错模式（超过最大空仓时间时触发）
    // 2) 横盘高分试探模式（Regime=chop但评分/量能/微结构满足更高要求时触发）
    let idleTrialOverrideActive = false;
    let chopProbeOverrideActive = false;
    const entryTiming=currentQuantContext?createEntryTiming(
      record=>logger.info({event:'quant_entry_stage_timing',symbol,side,actionIntentId:openPositionActionIntentId,...record},'量化入场阶段耗时'),
      ()=> (currentQuantContext.entryEstimate??currentQuantContext.entryPreparationEstimate)?.reference):undefined;
    
    try {
      admission=await acquireAdmission(dbClient,currentQuantContext?"quant":source==="manual"?"manual":"ai",approval?.id);
      const requiredCandidate = getDecisionExecutionState()?.candidate;
      if (
        requiredCandidate &&
        requiredCandidate.symbol === symbol &&
        (
          positionCycleCandidateId !== requiredCandidate.candidateId ||
          positionProfile.riskProfile !== requiredCandidate.targetProfile ||
          positionProfile.timeHorizon !== requiredCandidate.targetProfile
        )
      ) {
        void recordScannerGateEvent({
          stage: "open_position",
          gateId: "position_cycle_candidate_link",
          action: "block",
          reasonCode: "position_cycle_candidate_required",
          riskFamilies: ["system_guard"],
          symbol,
          side,
          metadata: {
            expectedCandidateId: requiredCandidate.candidateId,
            receivedCandidateId: positionCycleCandidateId || null,
            expectedTargetProfile: requiredCandidate.targetProfile,
            riskProfile: positionProfile.riskProfile,
            timeHorizon: positionProfile.timeHorizon,
            source,
          },
        });
        return {
          success: false,
          message: "Scanner 中长周期候选开仓必须传入匹配的候选ID和周期档案。",
          reasonCode: "position_cycle_candidate_required",
        };
      }
      if (positionCycleCandidateId) {
        const targetProfile = toPositionCycleTargetProfile(
          positionProfile.riskProfile,
        );
        positionCycleCandidateClaimToken = randomUUID();
        const claimedCandidate = targetProfile
          ? await claimOpenablePositionCycleCandidateById(
              positionCycleCandidateId,
              positionCycleCandidateClaimToken,
              { symbol, side, targetProfile },
            )
          : null;
        validatedPositionCycleCandidateId = claimedCandidate?.id || null;
        positionCycleEnvironment = claimedCandidate?.executionEnvironment;
        if (!validatedPositionCycleCandidateId) {
          positionCycleCandidateClaimToken = null;
          void recordScannerGateEvent({
            stage: "open_position",
            gateId: "position_cycle_candidate_link",
            action: "block",
            reasonCode: "position_cycle_candidate_mismatch",
            riskFamilies: ["system_guard"],
            symbol,
            side,
            metadata: {
              positionCycleCandidateId,
              riskProfile: positionProfile.riskProfile,
              timeHorizon: positionProfile.timeHorizon,
              source,
            },
          });
          return {
            success: false,
            message: "中长周期候选与当前 symbol、side、riskProfile、状态或有效期不匹配。",
            reasonCode: "position_cycle_candidate_mismatch",
          };
        }
      }
      //  参数验证
      if (!Number.isFinite(amountUsdt) || amountUsdt <= 0) {
        void recordScannerGateEvent({
          stage: "open_position",
          gateId: "open_position_input",
          action: "block",
          reasonCode: "invalid_amount",
          riskFamilies: ["risk_limit"],
          symbol,
          side,
          metadata: { amountUsdt },
        });
        return {
          success: false,
          message: `无效的开仓金额: ${amountUsdt}`,
          reasonCode: "invalid_amount",
        };
      }
      
      if (!Number.isFinite(leverage) || leverage < 1 || leverage > RISK_PARAMS.MAX_LEVERAGE) {
        void recordScannerGateEvent({
          stage: "open_position",
          gateId: "open_position_input",
          action: "block",
          reasonCode: "invalid_leverage",
          riskFamilies: ["risk_limit"],
          symbol,
          side,
          metadata: { leverage, maxLeverage: RISK_PARAMS.MAX_LEVERAGE },
        });
        return {
          success: false,
          message: `无效的杠杆倍数: ${leverage}（必须在1-${RISK_PARAMS.MAX_LEVERAGE}之间，最大值由环境变量MAX_LEVERAGE控制）`,
          reasonCode: "invalid_leverage",
        };
      }
      
      // ====== 开仓前强制风控检查 ======
      const stateGuard = await runOpenPositionStateGuard(client, executionContext);
      if (!stateGuard.allowed) {
        void recordScannerGateEvent({
          stage: "open_position",
          gateId: "open_position_state_guard",
          action: "block",
          reasonCode: stateGuard.reasonCode || "trade_state_check_failed",
          riskFamilies: ["risk_limit"],
          symbol,
          side,
          metadata: { message: stateGuard.message, warnings: stateGuard.warnings },
        });
        return {
          success: false,
          message: stateGuard.message || "开仓前持仓状态自检未通过",
          reasonCode: stateGuard.reasonCode,
        };
      }
      for (const warning of stateGuard.warnings) {
        logger.warn(warning);
      }

      sizingConfig = await loadEntrySizingConfig();
      if (sizingConfig.enabled && !approval) {
        if (currentQuantContext) {
          riskSizing = structuredClone(currentQuantContext.portfolio?.allocation.sizing);
          if (!riskSizing) {
            const allocation = await allocateQuantLiveRisk(dbClient,client,currentQuantContext.signal,
              currentQuantContext.allocationConfig ?? currentQuantContext.config);
            riskSizing = allocation.sizing;
          }
          if (!riskSizing) throw new Error("量化百分比预算缺少可核验的定仓计划");
          amountUsdt = Math.min(amountUsdt,riskSizing.margin);
          requestedMarginBudget = amountUsdt;
          currentQuantContext.config.maxTradeLossUsdt = Math.min(currentQuantContext.config.maxTradeLossUsdt,riskSizing.approvedRiskUsdt);
        } else {
          scannerSizingPlan = await planScannerRiskSizing(dbClient,client,{symbol,side,leverage,
            riskProfile:positionProfile.riskProfile,advisoryMargin:amountUsdt,config:sizingConfig});
          riskSizing = scannerSizingPlan.sizing;
          amountUsdt = requestedMarginBudget = approval?Math.min(requestedMarginBudget,riskSizing.margin):riskSizing.margin;
          executionContext.accountSnapshot = scannerSizingPlan.account;
        }
        traceSizing("执行入口额度",amountUsdt,leverage);
        sizingAudit = {id:randomUUID(),symbol,route:currentQuantContext?"quant":"scanner",
          execution:currentQuantContext?.config.execution || (getExchangeType()+":"+(process.env[`${getExchangeType().toUpperCase()}_USE_TESTNET`]==="true"?"testnet":"live")),
          status:"planned",sizing:riskSizing,advisoryMargin:requestedAmountUsdt};
        await writeEntrySizingAudit(dbClient,sizingAudit);
      }
      entryTiming?.begin('initial_risk_check');
      const baseRisk = await preTradeRiskCheck({
        source,
        symbol,
        side,
        leverage,
        amountUsdt,
        client,
        riskProfile: positionProfile.riskProfile,
        timeHorizon: positionProfile.timeHorizon,
        intentNote,
        executionContext,
      });
      if (!baseRisk.allowed) {
        void recordScannerGateEvent({
          stage: "open_position",
          gateId: "open_position_pre_trade_risk",
          action: baseRisk.action === "wait" ? "wait" : "block",
          reasonCode: baseRisk.reasonCode || "check_failed",
          riskFamilies: baseRisk.reasonCode?.includes("market") ? ["market_timing"] : ["risk_limit"],
          symbol,
          side,
          metadata: {
            marketDataSource: baseRisk.meta?.marketDataSource,
            candleBasis: baseRisk.meta?.candleBasis,
            message: baseRisk.message,
            retryAfterMs: baseRisk.retryAfterMs,
            eligibleAt: baseRisk.eligibleAt,
          },
        });
        return {
          success: false,
          message: baseRisk.message || "开仓前风控校验未通过",
          reasonCode: baseRisk.reasonCode,
          action: baseRisk.action,
          retryAfterMs: baseRisk.retryAfterMs,
          eligibleAt: baseRisk.eligibleAt,
          ...(baseRisk.meta?.quantEntryEvidence ? {evidence:baseRisk.meta.quantEntryEvidence} : {}),
        };
      }

      entryTiming?.begin('strategy_preparation');
      for (const warning of baseRisk.warnings) {
        logger.info(warning);
      }

      leverage = baseRisk.adjusted.leverage;
      amountUsdt = baseRisk.adjusted.amountUsdt;
      traceSizing(baseRisk.warnings.join("；") || "账户及周期风控",amountUsdt,leverage);
      idleTrialOverrideActive = baseRisk.context.idleTrialOverrideActive;
      const totalBalance = baseRisk.context.totalBalance;
      const availableBalance = baseRisk.context.availableBalance;
      
      // 7. 检查单笔仓位（按档案限制，账户级总保证金仍由硬风控兜底）
      const maxSinglePosition = totalBalance * effectiveProfileMaxMarginPercent(positionProfile.riskProfile, leverage, Boolean(quantExecutionContext.getStore()), totalBalance);
      if (amountUsdt > maxSinglePosition) {
        logger.warn(`开仓金额 ${amountUsdt.toFixed(2)} USDT 超过 ${positionProfile.definition.label} 单笔上限 ${maxSinglePosition.toFixed(2)} USDT`);
      }
      
      // ====== 流动性保护检查 ======
      
      // 1. 检查交易时段（UTC时间）
      const now = new Date();
      const hourUTC = now.getUTCHours();
      const dayOfWeek = now.getUTCDay(); // 0=周日，6=周六
      
      // 低流动性时段警告（UTC 2:00-6:00，亚洲时段凌晨）
      if (!approval && hourUTC >= 2 && hourUTC <= 6) {
        logger.warn(`⚠️  当前处于低流动性时段 (UTC ${hourUTC}:00)，建议谨慎交易`);
        // 在低流动性时段降低仓位
        amountUsdt = Math.max(10, amountUsdt * 0.7);
        traceSizing("UTC低流动性时段折扣",amountUsdt,leverage);
      }
      
      // 周末流动性检查
      if (!approval && ((dayOfWeek === 5 && hourUTC >= 22) || dayOfWeek === 6 || (dayOfWeek === 0 && hourUTC < 20))) {
        logger.warn(`⚠️  当前处于周末时段，流动性可能较低`);
        amountUsdt = Math.max(10, amountUsdt * 0.8);
        traceSizing("周末流动性折扣",amountUsdt,leverage);
      }
      
      // 2. 检查订单簿深度（确保有足够流动性）
      try {
        const bookDepth = await calculateExecutableBookDepth({ client, contract, side, depth: 5, executionContext });
        
        if (bookDepth.orderBook && bookDepth.executableDepth > 0) {
          // 中文注释：按市价单真实吃单方向检查深度：做多吃 asks，做空吃 bids；深度按合约乘数折算为 USDT 名义值。
          const configuredDepthMultiplier = await getRuntimeNumber(
            scannerTrustedSignal ? "SCANNER_DIRECT_OPEN_DEPTH_MULTIPLIER" : "OPEN_LIQUIDITY_DEPTH_MULTIPLIER",
            scannerTrustedSignal ? 2 : 5,
          );
          const depthMultiplier = Math.max(
            await resolveDepthMultiplier(configuredDepthMultiplier),
            positionProfile.definition.entryGate.depthMultiplier,
          );
          const requiredDepth = amountUsdt * leverage * Math.max(1, depthMultiplier);
          
          if (bookDepth.executableDepth < requiredDepth) {
            // 中文注释：写入审计日志，记录流动性不足的对比数据
            // 中文注释：补充买卖一价与中间价，便于复盘
            const mid = (typeof bookDepth.bestBid === "number" && typeof bookDepth.bestAsk === "number" && bookDepth.bestBid > 0 && bookDepth.bestAsk > 0) ? (bookDepth.bestBid + bookDepth.bestAsk) / 2 : undefined;
            writeRejectionAudit("liquidity", {
              symbol,
              side,
              reason: "depth_insufficient",
              context: { executableDepth: bookDepth.executableDepth, requiredDepth, sideBook: bookDepth.sideBook, depthMultiplier },
              price: { bid: bookDepth.bestBid, ask: bookDepth.bestAsk, mid },
            });
            return {
              success: false,
              message: `流动性不足：${side === "long" ? "卖盘" : "买盘"}可成交深度 ${bookDepth.executableDepth.toFixed(2)} USDT < 所需 ${requiredDepth.toFixed(2)} USDT`,
            };
          }
          
          logger.info(`✅ 流动性检查通过：${bookDepth.sideBook} 可成交深度 ${bookDepth.executableDepth.toFixed(2)} USDT >= 所需 ${requiredDepth.toFixed(2)} USDT`);
        }
      } catch (error) {
        logger.warn(`获取订单簿失败: ${error}`);
        // 如果无法获取订单簿，发出警告但继续
      }

      // ====== Regime Gate 与微结构确认（硬性执行，确保不在横盘期追趋势） ======
      // 中文注释：通过环境变量控制是否启用硬门槛（灰度开关），默认启用
      const ENABLE_REGIME_GATE = ((await getRuntimeString('ENABLE_REGIME_GATE', String(process.env.ENABLE_REGIME_GATE ?? 'true'))) || 'true') !== 'false';
      const ENABLE_IDLE_TRIAL_OVERRIDE = ((await getRuntimeString('ENABLE_IDLE_TRIAL_OVERRIDE', String(process.env.ENABLE_IDLE_TRIAL_OVERRIDE ?? 'true'))) || 'true') !== 'false';
      if (ENABLE_REGIME_GATE && !scannerTrustedSignal && !approval) {
        try {
          // 中文注释：从同目录的市场工具模块动态导入，避免循环依赖
          const mdMod: any = await import("./marketData.js");
          const regimeRes: any = await mdMod.getRegimeTool.execute({ symbol });
          // 中文注释：获取实时行情用于审计日志补充价格
          const tickNow = await client.getFuturesTicker(contract);
          const lastNow = Number.parseFloat(tickNow.last || "0");
          const markNow = Number.parseFloat(tickNow.markPrice || "0");
          const indexNow = Number.parseFloat(tickNow.indexPrice || "0");
          const microRes: any = await mdMod.getMicrostructureTool.execute({ symbol, depth: 20 });
          const regime: string = String(regimeRes?.regime || "chop");
          const score: number = Number(regimeRes?.score || 0);
          const regimeThreshold: number = await getRuntimeNumber(
            `${profileEnvPrefix}_REGIME_SCORE_MIN`,
            Number.parseFloat(String(process.env[`${profileEnvPrefix}_REGIME_SCORE_MIN`] ?? positionProfile.definition.entryGate.regimeScoreMin)) || positionProfile.definition.entryGate.regimeScoreMin,
          );
          const imbalance: number = Number(microRes?.imbalance || 0.5);
          const spread: number = Number(microRes?.spread || 0);
          // 中文日志：打印 Regime 与微结构的关键值，便于调试
          logger.info(`开仓前检查(${symbol} ${side}): Regime=${regime}, score=${score.toFixed(1)}, imbalance=${imbalance.toFixed(3)}, spread=${spread.toFixed(2)}`);
          // 中文注释：横盘或评分低于阈值，直接拒绝趋势入场
          const isChop = regime === "chop" || score < regimeThreshold;
          // 中文注释：根据试错模式调整微结构与价差阈值（试错更保守：要求更小价差、更接近中性的不平衡）
          const trialModeActive = idleTrialOverrideActive && ENABLE_IDLE_TRIAL_OVERRIDE;
          const baseMaxSpread = trialModeActive
            ? await getRuntimeNumber('IDLE_TRIAL_MAX_SPREAD', Number.parseFloat(String(process.env.IDLE_TRIAL_MAX_SPREAD ?? '1.5')) || 1.5)
            : await getRuntimeNumber('OPEN_MAX_SPREAD', Number.parseFloat(String(process.env.OPEN_MAX_SPREAD ?? '3')) || 3);
          const profileMaxSpread = await getRuntimeNumber(
            `${profileEnvPrefix}_OPEN_MAX_SPREAD`,
            Number.parseFloat(String(process.env[`${profileEnvPrefix}_OPEN_MAX_SPREAD`] ?? positionProfile.definition.entryGate.maxSpread)) || positionProfile.definition.entryGate.maxSpread,
          );
          const maxSpread = Math.min(baseMaxSpread, profileMaxSpread);
          // 中文注释：微结构门槛
          // 正常期：允许轻微偏向交易方向或显著远离中性（避免零轴抖动误判）
          let microOk = (side === "long" ? (imbalance >= 0.515) : (imbalance <= 0.485)) || (Math.abs(imbalance - 0.5) >= 0.015);
          if (trialModeActive) {
            // 中文注释：试错期更保守，但兼容“显著方向性”与“近中性”两类场景
            // 可通过环境变量调整容差：IDLE_TRIAL_IMBALANCE_TOLERANCE（默认0.05）与方向性偏差：IDLE_TRIAL_DIRECTIONAL_BIAS（默认0.54）
            const tol = await getRuntimeNumber(
              "IDLE_TRIAL_IMBALANCE_TOLERANCE",
              Number.parseFloat(process.env.IDLE_TRIAL_IMBALANCE_TOLERANCE || "0.05") || 0.05,
            );
            const dirBias = await getRuntimeNumber(
              "IDLE_TRIAL_DIRECTIONAL_BIAS",
              Number.parseFloat(process.env.IDLE_TRIAL_DIRECTIONAL_BIAS || "0.54") || 0.54,
            );
            const nearNeutral = Math.abs(imbalance - 0.5) <= tol;           // 接近中性（±tol）
            const strongDirectional = side === "long"
              ? (imbalance >= dirBias)                                     // 多头显著占优
              : (imbalance <= (1 - dirBias));                               // 空头显著占优（买盘占比低）
            microOk = nearNeutral || strongDirectional;
          }
          const spreadOk = spread >= 0 ? (spread <= maxSpread) : false;
          if (isChop && !trialModeActive) {
            // 中文注释：横盘高分试探模式（可开关）。当 Regime=chop 但评分/量能/微结构满足更严格要求时，允许以更保守参数小仓试探。
            const PROBE_ENABLED = positionProfile.definition.entryGate.allowChopProbe
              && ((await getRuntimeString('PROBE_IN_CHOP_ENABLED', String(process.env.PROBE_IN_CHOP_ENABLED ?? 'true'))) || 'true') !== 'false';
            if (PROBE_ENABLED) {
              const scoreMin = await chopProbeScoreMin();
              const volRMin = await getRuntimeNumber('PROBE_IN_CHOP_VOL_RATIO_MIN', Number.parseFloat(String(process.env.PROBE_IN_CHOP_VOL_RATIO_MIN ?? '1.2')) || 1.2);
              const capPercent = await getRuntimeNumber('PROBE_IN_CHOP_CAP_PERCENT', Number.parseFloat(String(process.env.PROBE_IN_CHOP_CAP_PERCENT ?? '0.07')) || 0.07);
              const maxProbeLeverage = await getRuntimeNumber('PROBE_IN_CHOP_MAX_LEVERAGE', Number.parseFloat(String(process.env.PROBE_IN_CHOP_MAX_LEVERAGE ?? '2')) || 2);
              const volRatio = resolveIndicatorVolumeRatio(
                regimeRes?.indicators15m as Record<string, unknown> | undefined,
              );
              const directionalOk = side === "long" ? (imbalance >= 0.52) : (imbalance <= 0.48);
              if (score >= scoreMin && volRatio >= volRMin && spreadOk && directionalOk) {
                chopProbeOverrideActive = true;
                const probeCap = Math.max(10, totalBalance * capPercent);
                leverage = Math.min(leverage, maxProbeLeverage);
                amountUsdt = Math.min(amountUsdt, probeCap);
                traceSizing("横盘试探仓位及杠杆上限",amountUsdt,leverage);
                logger.warn(`横盘高分试探启用(${symbol} ${side}): score=${score.toFixed(1)} volRatio=${volRatio.toFixed(2)} imbalance=${imbalance.toFixed(3)} spread=${spread.toFixed(2)} -> 杠杆≤${maxProbeLeverage}x, 仓位≤账户${Math.round(capPercent*100)}%`);
              }
            }
            // 条件放行：在横盘但评分较高的情况下，满足价差与微结构即可以保守参数放行
            if (!chopProbeOverrideActive) {
            const HS_ENABLED = positionProfile.definition.entryGate.allowChopProbe
              && ((await getRuntimeString('CHOP_HIGH_SCORE_ENABLED', String(process.env.CHOP_HIGH_SCORE_ENABLED ?? 'true'))) || 'true') !== 'false';
              const hsScoreMin = await chopHighScoreMin();
              const hsCapPercentRaw = await getRuntimeNumber('CHOP_HIGH_SCORE_CAP_PERCENT', Number.parseFloat(String(process.env.CHOP_HIGH_SCORE_CAP_PERCENT ?? '0.10')) || 0.10);
              const hsCapPercent = Number.isFinite(hsCapPercentRaw) ? hsCapPercentRaw : 0.10;
              const hsMaxLevRaw = await getRuntimeNumber('CHOP_HIGH_SCORE_MAX_LEVERAGE', Number.parseFloat(String(process.env.CHOP_HIGH_SCORE_MAX_LEVERAGE ?? '5')) || 5);
              const hsMaxLeverage = Number.isFinite(hsMaxLevRaw) ? hsMaxLevRaw : 5;
              const directionalOk2 = side === "long" ? (imbalance >= 0.515) : (imbalance <= 0.485);
              if (HS_ENABLED && score >= hsScoreMin && spreadOk && (microOk || directionalOk2)) {
                chopProbeOverrideActive = true;
                leverage = Math.min(leverage, hsMaxLeverage);
                const capAmt = Math.max(10, totalBalance * hsCapPercent);
                amountUsdt = Math.min(amountUsdt, capAmt);
                traceSizing("横盘高分仓位及杠杆上限",amountUsdt,leverage);
                logger.warn(`横盘高分条件放行(${symbol} ${side}): score=${score.toFixed(1)} imbalance=${imbalance.toFixed(3)} spread=${spread.toFixed(2)} -> 杠杆≤${hsMaxLeverage}x, 仓位≤账户${Math.round(hsCapPercent*100)}%`);
              }
            }
            if (!chopProbeOverrideActive) {
              const reasonParts: string[] = [];
              if (regime === "chop") reasonParts.push(`regime=chop`);
              if (score < regimeThreshold) reasonParts.push(`score=${score.toFixed(1)} < ${regimeThreshold}`);
              const reason = reasonParts.join(", ");
              logger.warn(`Regime拒绝(${symbol} ${side}): ${reason || `regime=${regime}, score=${score.toFixed(1)}`}`);
              writeRejectionAudit("regime_gate", {
                symbol,
                side,
                reason,
                regime,
                score,
                thresholds: { regimeThreshold },
                microstructure: null,
                spread: null,
                price: {
                  last: lastNow,
                  mark: markNow,
                  index: indexNow,
                  close15m: Number(regimeRes?.indicators15m?.currentPrice || 0),
                },
                exchangeTs: regimeRes?.timestamp,
              });
              return {
                success: false,
                message: `Regime拒绝：${reason || `当前市场状态=${regime}，score=${score.toFixed(1)}`}，属于横盘/压缩期，不执行趋势开仓`,
              };
            }
          } else if (isChop && trialModeActive) {
            // 中文注释：空仓超时试错覆盖，仅在更严格的价差与中性不平衡条件下允许继续（同时已有低杠杆与小仓位限制）
            if (!spreadOk || !microOk) {
              const reason = `idle_trial_guard: spread=${spread.toFixed(2)} (≤${maxSpread}) microOk=${microOk}`;
              logger.warn(`试错覆盖拒绝(${symbol} ${side}): ${reason}`);
              writeRejectionAudit("idle_trial_override_blocked", {
                symbol,
                side,
                reason,
                regime,
                score,
                thresholds: { maxSpread },
                microstructure: { imbalance },
                spread,
                price: { last: lastNow, mark: markNow, index: indexNow },
              });
              return {
                success: false,
                reasonCode: "idle_trial_liquidity_guard",
                message: `空仓试错模式未通过最低护栏：价差 ${spread}（上限 ${maxSpread}，${spreadOk ? "通过" : "拒绝"}），盘口不平衡 ${imbalance.toFixed(4)}（${microOk ? "通过" : "拒绝"}），本轮结束`,
              };
            }
            logger.warn(`Regime试错覆盖通过(${symbol} ${side}): chop/低分期，在更严格的价差与中性不平衡条件下继续流程`);
          }
          if (!microOk || !spreadOk) {
            logger.warn(`微结构拒绝(${symbol} ${side}): imbalance=${imbalance.toFixed(3)} spread=${spread.toFixed(2)} (maxSpread=${maxSpread})`);
            // 中文注释：写入审计日志，记录订单簿不平衡度与价差对比
            writeRejectionAudit("microstructure", {
              symbol,
              side,
              reason: (!microOk ? "imbalance" : "") + (!spreadOk ? (microOk ? "spread" : "+spread") : ""),
              regime,
              score,
              microstructure: { imbalance, bids: microRes?.bids, asks: microRes?.asks },
              thresholds: { maxSpread },
              spread,
              price: {
                bid: (Array.isArray(microRes?.bids) && microRes?.bids[0]?.price) ? Number(microRes.bids[0].price) : undefined,
                ask: (Array.isArray(microRes?.asks) && microRes?.asks[0]?.price) ? Number(microRes.asks[0].price) : undefined,
              },
            });
            return {
              success: false,
              message: `微结构不足：imbalance=${imbalance.toFixed(3)}，spread=${spread.toFixed(2)}，不满足主动性/价差要求`,
            };
          }
          logger.info(`Regime/Microstructure 通过(${symbol} ${side})：继续窄带与入场窗口检查`);
        } catch (e) {
          // 中文注释：当工具执行异常时，仅记录警告，不阻断开仓流程（灰度期间避免误杀）
          logger.warn(`Regime/Microstructure 检查失败: ${String(e)}`);
        }
      }

      // ====== 15m 窄带过滤与趋势检查 ======
      // 在窄幅震荡环境下，限制或拒绝开仓，避免假突破
      if (scannerTrustedSignal) {
        logger.info(`扫描信号已完成 Regime/前瞻筛选，执行层跳过重复 Regime/Microstructure/窄带筛选，入场窗口按配置复核：${symbol} ${side}`);
      }

      let directionBandNeeded = false;
      if (!scannerTrustedSignal) {
      try {
        const { bbWidthPercent, bandSlopePercent, upTrend1h, downTrend1h, narrowWidth, flatBand, macdNearZero, superNarrow } =
          entryBand(await client.getFuturesCandles(contract, "15m", 60), await client.getFuturesCandles(contract, "1h", 120));
        directionBandNeeded = narrowWidth || macdNearZero;
        // 规则：仅在“超窄带”且方向不一致时拒绝；普通窄带不拒绝但保守化参数
        if (superNarrow) {
          const dirOk = (side === "long" && upTrend1h) || (side === "short" && downTrend1h);
          if (!dirOk) {
            logger.warn(`拒绝开仓(${symbol} ${side}): 15m超窄带且1h方向不一致，宽度=${bbWidthPercent.toFixed(2)}%，斜率=${bandSlopePercent.toFixed(2)}%，MACD≈0`);
            return {
              success: false,
              message: `拒绝开仓：15m 窄带震荡且方向不一致 (布林宽度 ${bbWidthPercent.toFixed(2)}% , MACD≈0)。仅在1h方向一致时才允许尝试。`,
            };
          }
          if (!approval) {
            // 中文注释：方向一致时，保守化参数适度放宽，提升入场频率
            leverage = Math.min(leverage, 7);
            amountUsdt = Math.max(10, amountUsdt * 0.8);
            traceSizing("超窄布林带折扣",amountUsdt,leverage);
            logger.warn(`超窄带保守化：杠杆≤7x，仓位下调为 ${amountUsdt.toFixed(0)} USDT (宽度 ${bbWidthPercent.toFixed(2)}%)`);
          }
        } else if (!approval && narrowWidth && flatBand) {
          // 中文注释：普通窄带保守化参数略放宽，提升强通过概率
          leverage = Math.min(leverage, 9);
          amountUsdt = Math.max(10, amountUsdt * 0.9);
          traceSizing("窄布林带折扣",amountUsdt,leverage);
          logger.warn(`窄带保守化：杠杆≤9x，仓位下调为 ${amountUsdt.toFixed(0)} USDT (宽度 ${bbWidthPercent.toFixed(2)}%)`);
        }
      } catch (e) {
        logger.warn(`窄带过滤计算失败: ${String(e)}`);
      }
      }

      // ====== 入场时机确认门槛（突破-回测 或 回踩EMA20） ======
      // 中文注释：为减少假突破，提高开仓的“入场窗口”质量；可由运行时配置关闭
      const scannerUseEntryWindow = (((await getRuntimeString(
        "SCANNER_DIRECT_OPEN_USE_ENTRY_WINDOW",
        String(process.env.SCANNER_DIRECT_OPEN_USE_ENTRY_WINDOW ?? "true"),
      )) || "true") !== "false");
      const USE_ENTRY_WINDOW = quantExecutionContext.getStore() ? false : scannerTrustedSignal ? scannerUseEntryWindow : true;
      if (!USE_ENTRY_WINDOW) {
        logger.info(quantExecutionContext.getStore() ? "多策略信号已完成专属入场判断，执行层复核盘口与风险" : "入场窗口确认已关闭（运行时配置），跳过窗口检查");
      } else try {
        const windowTime = Date.now();
        const { candles15m2, lastCandle, lastClose, ema20_15m, entryWindowOk, rsiOk, bandCheckOk, oppositeCandleGuard, checksMet, requiredEntryChecks, allEntryChecksOk, rsi14Cur, rsi14Prev, allowDegraded } =
          entryConfirmation(await client.getFuturesCandles(contract, "15m", 60),
            await client.getFuturesCandles(contract, "1h", 120), windowTime, side, scannerTrustedSignal,
            directionBandNeeded, positionProfile.definition.entryGate.minConfirmationChecks);

        // 中文注释：软护栏策略
        // - 普通LLM开仓遇到反向实体仍硬拒绝；scanner信号先降级，只有放量且确认条件恶化才硬拒绝
        // - 若满足≥2项确认，正常通过
        // - 若仅满足1项确认，不硬拒绝，降杠杆与降仓位后允许尝试
        // - 若0项确认，拒绝开仓
        if (oppositeCandleGuard.shouldReject) {
          const msg = `建议等待更优入场：出现反向实体，实体幅度${oppositeCandleGuard.bodyChangePercent.toFixed(2)}%（阈值${oppositeCandleGuard.thresholdPercent.toFixed(2)}%）`;
          const wait = entryWindowWait(msg, windowTime);
          logger.warn(`拒绝开仓(${symbol} ${side}): ${msg}`);
          // 中文注释：写入审计日志，记录入场窗口被大实体过滤的原因与关键数值
          // 中文注释：补充15m价格上下文与K线时间戳
          const klineTs = lastCandle ? (lastCandle.t ? Number(lastCandle.t) : Array.isArray(lastCandle) ? Number(lastCandle[0]) : undefined) : undefined;
          writeRejectionAudit("entry_window", {
            symbol,
            side,
            reason: "large_opposite_bar",
            action: wait.action, reasonCode: wait.reasonCode, retryAfterMs: wait.retryAfterMs, eligibleAt: wait.eligibleAt, candleBasis: "closed",
            context: {
              bodyChangePercent: oppositeCandleGuard.bodyChangePercent,
              closeChangePercent: oppositeCandleGuard.closeChangePercent,
              thresholdPercent: oppositeCandleGuard.thresholdPercent,
              volumeSpike: oppositeCandleGuard.volumeSpike,
              structureAgainst: oppositeCandleGuard.structureAgainst,
              scannerTrustedSignal,
            },
            price: { close15m: lastClose, ema20_15m: ema20_15m },
            klineTs,
          });
          return wait;
        }
        if (!approval && oppositeCandleGuard.shouldDegrade) {
          leverage = Math.max(1, Math.floor(leverage * 0.75));
          amountUsdt = Math.max(10, amountUsdt * 0.65);
          traceSizing("反向实体软降级",amountUsdt,leverage);
          logger.warn(
            `反向实体软降级(${symbol} ${side}): 实体${oppositeCandleGuard.bodyChangePercent.toFixed(2)}%，阈值${oppositeCandleGuard.thresholdPercent.toFixed(2)}%，杠杆降至${leverage}x，仓位降至${amountUsdt.toFixed(0)} USDT`,
          );
        }
        if (!allEntryChecksOk) {
          if (allowDegraded) {
            if (!approval) {
              // 中文注释：仅满足1项确认时，保守化参数略放宽以提升成交频率
              leverage = Math.min(leverage, 8);
              amountUsdt = Math.max(10, amountUsdt * 0.85);
              traceSizing("确认不足软护栏",amountUsdt,leverage);
              logger.warn(`软护栏触发：仅满足1项确认，杠杆≤8x，仓位降至 ${amountUsdt.toFixed(0)} USDT`);
            }
          } else {
            const reasons: string[] = [];
            if (!entryWindowOk) reasons.push("入场窗口未满足");
            if (!rsiOk) reasons.push("RSI方向确认不足");
            if (!bandCheckOk) reasons.push("布林中轨方向不一致");
            const msg = `建议等待更优入场：${reasons.join("；")}`;
            const wait = entryWindowWait(msg, windowTime);
            logger.warn(`拒绝开仓(${symbol} ${side}): ${msg}`);
            // 中文注释：写入审计日志，记录失败的检查项
            const lastCandle2 = candles15m2.at(-1);
            const klineTs2 = lastCandle2 ? (lastCandle2.t ? Number(lastCandle2.t) : Array.isArray(lastCandle2) ? Number(lastCandle2[0]) : undefined) : undefined;
            writeRejectionAudit("entry_window", {
              symbol,
              side,
              reason: "checks_failed",
              action: wait.action, reasonCode: wait.reasonCode, retryAfterMs: wait.retryAfterMs, eligibleAt: wait.eligibleAt, candleBasis: "closed",
              context: { entryWindowOk, rsiOk, bandCheckOk, checksMet, requiredEntryChecks, rsi14Cur, rsi14Prev },
              price: { close15m: lastClose, ema20_15m: ema20_15m },
              klineTs: klineTs2,
            });
            return wait;
          }
        }
      } catch (e) {
        const reason = getErrorMessage(e);
        logger.warn({ err: e, symbol, side }, "入场窗口数据核验失败，本次不开仓");
        writeRejectionAudit("entry_window", { symbol, side, reason: "data_unavailable", candleBasis: "closed", context: { error: reason } });
        return { success: false, reasonCode: "check_failed", action: "block", phase: "entry_window", message: "入场窗口数据不可核验：" + reason };
      }

      // ====== 波动率自适应调整 ======
      
      // 获取当前策略和市场数据
      const { getStrategyParams, getTradingStrategy } = await import("../../agents/tradingAgent.js");
      const strategy = getTradingStrategy();
      const strategyParams = getStrategyParams(strategy);
      
      let adjustedLeverage = leverage;
      let adjustedAmountUsdt = amountUsdt;
      
      // 从market data中获取ATR（需要从上下文传入）
      // 这里先计算ATR百分比
      let atrPercent = 0;
      let volatilityLevel = "normal";
      
      try {
        // 获取市场数据（包含ATR）
        const ticker = await client.getFuturesTicker(contract);
        const currentPrice = Number.parseFloat(ticker.last || "0");
        
        // 获取1小时K线计算ATR
        const candles1h = await client.getFuturesCandles(contract, "1h", 24);
        if (candles1h && candles1h.length > 14) {
          // 计算ATR14
          const trs = [];
          for (let i = 1; i < candles1h.length; i++) {
            const high = Number.parseFloat(candles1h[i].h);
            const low = Number.parseFloat(candles1h[i].l);
            const prevClose = Number.parseFloat(candles1h[i - 1].c);
            const tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
            trs.push(tr);
          }
          const atr14 = trs.slice(-14).reduce((a, b) => a + b, 0) / 14;
          atrPercent = (atr14 / currentPrice) * 100;
          
          // 确定波动率级别
          if (atrPercent > 5) {
            volatilityLevel = "high";
          } else if (atrPercent < 2) {
            volatilityLevel = "low";
          }
        }
      } catch (error) {
        logger.warn(`计算波动率失败: ${error}`);
      }
      
      // 根据波动率调整参数（组合授权订单已由组合预算与结构止损定仓，禁止旧策略波动率因子改写杠杆与仓位）
      if (approval) {
        logger.info(`🌊 组合授权订单保持核准参数：杠杆 ${adjustedLeverage}x，保证金 ${adjustedAmountUsdt.toFixed(2)} USDT`);
      } else if (volatilityLevel === "high") {
        const adjustment = strategyParams.volatilityAdjustment.highVolatility;
        adjustedLeverage = Math.max(1, Math.round(leverage * adjustment.leverageFactor));
        adjustedAmountUsdt = Math.max(10, amountUsdt * adjustment.positionFactor);
        logger.info(`🌊 高波动市场 (ATR ${atrPercent.toFixed(2)}%)：杠杆 ${leverage}x → ${adjustedLeverage}x，仓位 ${amountUsdt.toFixed(0)} → ${adjustedAmountUsdt.toFixed(0)} USDT`);
      } else if (volatilityLevel === "low") {
        const adjustment = strategyParams.volatilityAdjustment.lowVolatility;
        adjustedLeverage = Math.min(RISK_PARAMS.MAX_LEVERAGE, Math.round(leverage * adjustment.leverageFactor));
        adjustedAmountUsdt = Math.min(totalBalance * 0.32, amountUsdt * adjustment.positionFactor);
        logger.info(`🌊 低波动市场 (ATR ${atrPercent.toFixed(2)}%)：杠杆 ${leverage}x → ${adjustedLeverage}x，仓位 ${amountUsdt.toFixed(0)} → ${adjustedAmountUsdt.toFixed(0)} USDT`);
      } else {
        logger.info(`🌊 正常波动市场 (ATR ${atrPercent.toFixed(2)}%)：保持原始参数`);
      }
      
      // ====== 风控检查通过，继续开仓 ======
      traceSizing("波动率调整",adjustedAmountUsdt,adjustedLeverage);
      const leverageBeforeProfileClamp = adjustedLeverage;
      const amountBeforeProfileClamp = adjustedAmountUsdt;
      const quantBudget = quantExecutionContext.getStore()?.config;
      if (!approval) {
        adjustedLeverage = quantExecutionContext.getStore() ? Math.min(adjustedLeverage, quantLeverageLimit()) : clampLeverageForPositionProfile(
          adjustedLeverage,
          positionProfile.riskProfile,
          RISK_PARAMS.MAX_LEVERAGE,
        );
        const profileCeiling = Number.isFinite(totalBalance) && totalBalance > 0
          ? totalBalance * effectiveProfileMaxMarginPercent(positionProfile.riskProfile, adjustedLeverage, Boolean(quantBudget), totalBalance)
          : 0;
        const balanceCeiling = idleTrialOverrideActive && Number.isFinite(totalBalance) && totalBalance > 0
          ? Math.min(profileCeiling, totalBalance * 0.1)
          : profileCeiling;
        // Leave a 0.5% balance-jitter buffer when near a balance-proportional cap
        // (profile cap or idle-trial cap) so a tiny equity dip before final_risk_check
        // does not spuriously reject an otherwise valid order.
        const jitterSafeBalanceCap = balanceCeiling * 0.995;
        adjustedAmountUsdt = Math.max(0, Math.min(adjustedAmountUsdt, jitterSafeBalanceCap));
      }
      if (quantBudget) {
        // 通用波动率建议只能缩减量化风险，不能先提高杠杆再被最终预算拒绝。
        adjustedLeverage = Math.min(adjustedLeverage, leverage, requestedLeverage, quantBudget.leverage);
        adjustedAmountUsdt = Math.min(adjustedAmountUsdt, amountUsdt, requestedMarginBudget, quantBudget.marginUsdt);
      }
      if (adjustedLeverage !== leverageBeforeProfileClamp || adjustedAmountUsdt !== amountBeforeProfileClamp) {
        logger.warn(
          `档案上限收缩(${positionProfile.definition.label}): 杠杆 ${leverageBeforeProfileClamp}x -> ${adjustedLeverage}x，保证金 ${amountBeforeProfileClamp.toFixed(2)} -> ${adjustedAmountUsdt.toFixed(2)} USDT`,
        );
      }

      // Preserve existing contract leverage before sizing; changing it can affect every logical owner.
      const sharedLeverage = await existingContractLeverage(dbClient, client, symbol);
      if (sharedLeverage !== undefined) {
        if (sharedLeverage > adjustedLeverage) return { success: false, reasonCode: "shared_leverage_limit", message: "已有仓位共享杠杆超过本次允许值，需先独立处理原仓风险" };
        adjustedLeverage = sharedLeverage;
      }
      traceSizing("周期、原始预算及共享杠杆上限",adjustedAmountUsdt,adjustedLeverage);

      // 获取当前价格和合约信息
      await approval?.beforeQuote?.();
      entryTiming?.begin('initial_quote');
      const ticker = await client.getFuturesTicker(contract);
      let referenceReceivedAt=Date.now();
      const currentPrice = Number.parseFloat(ticker.last || "0");
      const contractInfo = await client.getContractInfo(contract);
      if (quantBudget) assertQuantLeverage(adjustedLeverage, contractInfo);
      let executionReferencePrice = currentPrice;
      let executionReferenceSource: "ticker" | "orderbook" = "ticker";
      try {
        const executionBookDepth = await calculateExecutableBookDepth({ client, contract, side, depth: 5, executionContext });
        const executableBestPrice = side === "long" ? executionBookDepth.bestAsk : executionBookDepth.bestBid;
        if (typeof executableBestPrice === "number" && Number.isFinite(executableBestPrice) && executableBestPrice > 0) {
          executionReferencePrice = executableBestPrice;
          referenceReceivedAt=executionBookDepth.receivedAt;
          executionReferenceSource = "orderbook";
          if (currentPrice > 0) {
            const tickerBookDeviationPct = Math.abs(executableBestPrice - currentPrice) / currentPrice * 100;
            const maxTickerBookDeviationPct = await getRuntimeNumber(
              "OPEN_TICKER_ORDERBOOK_MAX_DEVIATION_PERCENT",
              Number.parseFloat(String(process.env.OPEN_TICKER_ORDERBOOK_MAX_DEVIATION_PERCENT ?? "2")) || 2,
            );
            if (tickerBookDeviationPct > maxTickerBookDeviationPct) {
              logger.warn(
                `开仓行情源不一致：ticker=${currentPrice.toFixed(2)}, ${side === "long" ? "ask" : "bid"}=${executableBestPrice.toFixed(2)}, 偏离=${tickerBookDeviationPct.toFixed(2)}%，执行滑点以盘口价为准`,
              );
            }
          }
        }
      } catch (error: unknown) {
        logger.warn(`获取执行盘口价失败，使用 ticker 作为滑点基准: ${getErrorMessage(error)}`);
      }
      const quantSignalForSizing = quantExecutionContext.getStore()?.signal;
      const referenceForSizing = executionReferencePrice > 0 ? executionReferencePrice : currentPrice;
      const estimateContext=quantExecutionContext.getStore();
      const estimateRevision=riskConfigRevision();
      const executionInput = {contractInfo, executionReferencePrice, side, scannerEntryRecheck: Boolean(scannerAlert||approval)};
      const executionSnapshot=estimateContext&&quantBudget?
        await withRuntimeConfigSnapshot(async()=>({execution:await buildOpenOrderExecutionParams({...executionInput,
          quantBook:executionReferenceSource==="orderbook"?{signal:estimateContext.signal,config:quantBudget}:undefined}),
          quoteMaxAgeMs:Number(await getRuntimeString('QUANT_ENTRY_QUOTE_MAX_AGE_MS','30000'))})):
        {value:{execution:await buildOpenOrderExecutionParams(executionInput),quoteMaxAgeMs:30000},digest:undefined};
      const openOrderExecution=executionSnapshot.value.execution;
      if(approval){
        const minApprovedPrice = approval.range ? approval.range[0] : (side==="short" ? approval.price : 0);
        const maxApprovedPrice = approval.range ? approval.range[1] : (side==="long" ? approval.price : Infinity);
        const block = portfolioQuoteBlock(approval, {exchange,side,executionType:openOrderExecution.executionType,
          source:executionReferenceSource,price:executionReferencePrice,leverage:adjustedLeverage});
        if (block) {
          if (block.reasonCode === "portfolio_quote" && approval.range) {
            approval.onQuoteRejection?.({
              stage: "before_submission", side, bookSide: side === "long" ? "ask" : "bid",
              price: executionReferencePrice, receivedAt: referenceReceivedAt, blockedAt: Date.now(),
              snapshotPrice: approval.price, low: approval.range[0], high: approval.range[1],
            });
          }
          return { success:false, ...block };
        }
        const tick = Number(contractInfo.priceTick ?? contractInfo.tickSize ?? contractInfo.price_tick);
        const driftedAdversely = side==="long"
          ? executionReferencePrice > approval.price
          : executionReferencePrice < approval.price;
        const limitBound = driftedAdversely
          ? (tick > 0
              ? alignOrderPrice(side==="long" ? maxApprovedPrice : minApprovedPrice, tick, side==="long" ? "down" : "up")
              : (side==="long" ? maxApprovedPrice : minApprovedPrice))
          : approval.price;
        openOrderExecution.price=side==="long"?Math.min(openOrderExecution.price,limitBound):Math.max(openOrderExecution.price,limitBound);
      }
      const binanceQuantIoc = exchange === "binance" && quantSignalForSizing &&
        (openOrderExecution.executionType === "protected_ioc" || openOrderExecution.executionType === "passive_maker");
      if (binanceQuantIoc && !quantSignalForSizing.validation && quantSignalForSizing.strategy !== "minute_scalp" &&
        !client.withOrderPreparation)
        throw new QuantEntryBlockedError("quant_entry_plan_changed", "Binance 量化保护单缺少单次提交能力", {});
      if (scannerAlert) {
        const status = assessScannerEntryAlert(scannerAlert,quantEnvironment().id,executionReferencePrice,Date.now(),{requireTrigger:false});
        if (executionReferenceSource !== "orderbook" || status !== "ready" || openOrderExecution.executionType !== "protected_ioc")
          return {success:false,reasonCode:"scanner_alert_entry_band",message:"提醒复评的实际盘口或保护限价超出原入场条件"};
        const tick = Number(contractInfo.priceTick ?? contractInfo.tickSize ?? contractInfo.price_tick);
        const bounded = scannerAlertIocLimit(scannerAlert,openOrderExecution.price,executionReferencePrice,tick);
        if (bounded === null) return {success:false,reasonCode:"scanner_alert_entry_band",message:"原入场区间内没有可成交的价格步长"};
        openOrderExecution.price = bounded;
      }
      if(estimateContext && quantBudget) estimateContext.entryPreparationEstimate=captureQuantEntryEstimate({signal:estimateContext.signal,config:quantBudget,
        reference:referenceForSizing,referenceSource:executionReferenceSource,receivedAt:referenceReceivedAt,execution:openOrderExecution,
        priceTick:Number(contractInfo.priceTick??contractInfo.tickSize??contractInfo.price_tick),configurationRevision:estimateRevision,
        runtimeConfigDigest:executionSnapshot.digest,quoteMaxAgeMs:executionSnapshot.value.quoteMaxAgeMs});
      entryTiming?.begin('sizing');
      const sizingPrices = quantSignalForSizing && quantBudget ? quantExecutionSizingPrices(quantSignalForSizing, quantBudget, referenceForSizing, openOrderExecution) : undefined;
      const sizingPrice = sizingPrices?.marginPrice ?? (riskSizing ? Math.max(referenceForSizing,openOrderExecution.price || referenceForSizing) : referenceForSizing);
      const riskSizingPrice = sizingPrices?.riskPrice ?? (riskSizing && side === "short" ? Math.min(referenceForSizing,openOrderExecution.price || referenceForSizing) : sizingPrice);
      if (quantSignalForSizing && quantBudget) adjustedAmountUsdt = Math.min(adjustedAmountUsdt, quantRiskMargin(quantSignalForSizing, quantBudget, riskSizingPrice, adjustedLeverage));
      if (riskSizing) {
        const recheck=calculateEntrySizing({equity:riskSizing.equity,riskPercent:riskSizing.riskPercent,entryPrice:riskSizingPrice,
          stopPrice:riskSizing.stopPrice,side,leverage:adjustedLeverage,costBps:riskSizing.costBps,
          riskCaps:[{reason:"冻结损失预算",value:riskSizing.approvedRiskUsdt}]});
        // Quantity uses the upper margin price; a short's risk price may be lower.
        adjustedAmountUsdt=Math.min(adjustedAmountUsdt,recheck.margin,requestedMarginBudget);
        traceSizing("执行价格与冻结止损预算复核",adjustedAmountUsdt,adjustedLeverage);
      }

      // ====== [2025-12-11新增] 入场滑点保护检查 ======
      // 中文注释：检测信号发出价格与实际入场价格的偏离，防止追高杀低
      if (signalTriggerPrice && signalTriggerPrice > 0 && currentPrice > 0) {
        // 计算价格偏离百分比
        const priceDeviation = ((currentPrice - signalTriggerPrice) / signalTriggerPrice) * 100;
        const deviationAbs = Math.abs(priceDeviation);

        // 从运行时配置获取滑点阈值
        const slippageWarnPct = await getRuntimeNumber("OPEN_SLIPPAGE_WARN_PERCENT", 2); // 默认2%警告
        const slippageRollbackPct = await getRuntimeNumber("OPEN_SLIPPAGE_ROLLBACK_PERCENT", 0); // 默认0%（不回滚，仅警告）

        // 方向判断：做多时价格上涨=不利滑点，做空时价格下跌=不利滑点
        const isAdverseSlippage = (side === "long" && priceDeviation > 0) || (side === "short" && priceDeviation < 0);

        if (isAdverseSlippage && deviationAbs >= slippageWarnPct) {
          const msg = `入场滑点警告：当前价格 ${currentPrice.toFixed(2)} 相对信号价格 ${signalTriggerPrice.toFixed(2)} 偏离 ${priceDeviation > 0 ? '+' : ''}${priceDeviation.toFixed(2)}%`;
          logger.warn(msg);

          // 如果偏离超过回滚阈值且阈值>0，则拒绝开仓
          if (slippageRollbackPct > 0 && deviationAbs >= slippageRollbackPct) {
            writeRejectionAudit("slippage", {
              symbol,
              side,
              reason: "price_deviation_exceeded",
              context: {
                signalPrice: signalTriggerPrice,
                currentPrice,
                deviationPct: priceDeviation,
                threshold: slippageRollbackPct,
              },
            });
            return {
              success: false,
              message: `拒绝开仓：价格偏离 ${priceDeviation.toFixed(2)}% 超过阈值 ${slippageRollbackPct}%（信号价 ${signalTriggerPrice.toFixed(2)} → 当前 ${currentPrice.toFixed(2)}）`,
            };
          }

          // 偏离较大时降级处理：降低杠杆和仓位（组合授权订单由 beforeSend 严校验价格区间，禁止此处私自改杠杆）
          if (!approval && deviationAbs >= slippageWarnPct * 1.5) {
            adjustedLeverage = Math.max(1, Math.floor(adjustedLeverage * 0.7));
            adjustedAmountUsdt = Math.max(10, adjustedAmountUsdt * 0.7);
            traceSizing("不利滑点降级",adjustedAmountUsdt,adjustedLeverage);
            logger.warn(`滑点降级：杠杆降至 ${adjustedLeverage}x，仓位降至 ${adjustedAmountUsdt.toFixed(0)} USDT`);
          } else if (!approval && deviationAbs >= slippageWarnPct) {
            adjustedLeverage = Math.max(1, Math.floor(adjustedLeverage * 0.85));
            adjustedAmountUsdt = Math.max(10, adjustedAmountUsdt * 0.85);
            traceSizing("不利滑点警告折扣",adjustedAmountUsdt,adjustedLeverage);
            logger.warn(`滑点警告降级：杠杆降至 ${adjustedLeverage}x，仓位降至 ${adjustedAmountUsdt.toFixed(0)} USDT`);
          }
        }

        // 有利滑点（做多时价格下跌，做空时价格上涨）记录但不限制
        if (!isAdverseSlippage && deviationAbs >= 0.5) {
          logger.info(`入场有利：当前价格 ${currentPrice.toFixed(2)} 相对信号价格 ${signalTriggerPrice.toFixed(2)} 有利偏离 ${priceDeviation > 0 ? '+' : ''}${priceDeviation.toFixed(2)}%`);
        }
      }
      
      // Gate.io 永续合约的保证金计算
      // 注意：Gate.io 使用"张数"作为单位，每张合约代表一定数量的币
      // 对于 BTC_USDT: 1张 = 0.0001 BTC
      // 保证金计算：保证金 = (张数 * quantoMultiplier * 价格) / 杠杆
      
      // 获取合约乘数
      const orderType=openOrderExecution.price>0?"limit" as const:"market" as const;
      const quantityRules=quantBudget?readContractQuantityRules(contractInfo,orderType):undefined;
      const quantoMultiplier = quantityRules?.multiplier ?? await getQuantoMultiplier(contract);
      // 兼容 Gate（下划线命名）和 OKX（驼峰命名）
      const minSize = quantityRules?.min ?? Number.parseFloat(contractInfo.orderSizeMin || contractInfo.order_size_min || "1");
      const maxSize = quantityRules?.max ?? Number.parseFloat(contractInfo.orderSizeMax || contractInfo.order_size_max || "1000000");
      // OKX 使用 lotSize，Gate 使用 order_size_round
      const lotSize = quantityRules?.step ?? Number.parseFloat(contractInfo.lotSize || contractInfo.order_size_round || "1");
      
      // 计算可以开多少张合约
      adjustedAmountUsdt = Math.min(adjustedAmountUsdt, requestedMarginBudget);
      // adjustedAmountUsdt = (quantity * quantoMultiplier * currentPrice) / leverage
      // => quantity = (adjustedAmountUsdt * leverage) / (quantoMultiplier * currentPrice)
      const quantity = floorOrderQuantity(
        (adjustedAmountUsdt * adjustedLeverage) / (quantoMultiplier * sizingPrice),
        lotSize,
        maxSize,
      );

      const approvalRiskCapQuantity = approval ? (() => {
        const baseDist = Math.abs(approval.price - approval.stop);
        const effDist = Math.abs(openOrderExecution.price - approval.stop);
        if (effDist > baseDist && baseDist > 0) {
          return floorOrderQuantity(approval.quantity * (baseDist / effDist), lotSize, maxSize);
        }
        return approval.quantity;
      })() : quantity;
      const boundedQuantity=approval?Math.min(quantity,approval.quantity,approvalRiskCapQuantity):quantity;
      let size = side === "long" ? boundedQuantity : -boundedQuantity;

      // 保护：任何情况下不允许 size 为 0
      if (size === 0) {
        const minMargin = (minSize * quantoMultiplier * sizingPrice) / adjustedLeverage;
        return {
          success: false,
          message: `计算的张数为0，最低下单需 ${minSize} 张，约需保证金 ${minMargin.toFixed(2)} USDT（当前资金 ${adjustedAmountUsdt.toFixed(2)} USDT，杠杆 ${adjustedLeverage}x）`,
        };
      }
      
      // 最后验证：如果 size 为 0 或者太小，放弃开仓
      if (Math.abs(size) < minSize) {
        const minMargin = (minSize * quantoMultiplier * sizingPrice) / adjustedLeverage;
        return {
          success: false,
          message: `计算的数量 ${Math.abs(size)} 张小于最小限制 ${minSize} 张，需要至少 ${minMargin.toFixed(2)} USDT 保证金（当前${adjustedAmountUsdt.toFixed(2)} USDT，杠杆${adjustedLeverage}x）`,
        };
      }
      
      // 计算实际使用的保证金
      let actualMargin = (Math.abs(size) * quantoMultiplier * sizingPrice) / adjustedLeverage;
      traceSizing("合约数量向下取整及交易所数量上限",actualMargin,adjustedLeverage);
      


      logger.info(`开仓 ${symbol} ${side === "long" ? "做多" : "做空"} ${Math.abs(size)}张 (杠杆${adjustedLeverage}x)`);
      if (openOrderExecution.executionType === "protected_ioc") {
        logger.info(
          `保护IOC开仓：基准价 ${executionReferencePrice.toFixed(8)}，保护价 ${openOrderExecution.price.toFixed(8)}，保护幅度 ${openOrderExecution.protectionPercent?.toFixed(3)}%`,
        );
      } else if (openOrderExecution.executionType === "passive_maker") {
        logger.info(
          `被动Maker(GTX)开仓：基准价 ${executionReferencePrice.toFixed(8)}，挂单价 ${openOrderExecution.price.toFixed(8)}，偏离 -${openOrderExecution.makerOffsetBps}bps，等待上限 ${Math.round((openOrderExecution.ttlMs ?? 180_000) / 1000)}s`,
        );
      }

      if (actualMargin > availableBalance) {
        const affordableQuantity = floorOrderQuantity((availableBalance * adjustedLeverage) / (quantoMultiplier * sizingPrice),lotSize,maxSize);
        if (affordableQuantity < minSize) {
          const minRequired = (minSize * quantoMultiplier * sizingPrice) / adjustedLeverage;
          return {
            success: false,
            message: `账户可用资金不足，最低下单需保证金 ${minRequired.toFixed(2)} USDT（当前可用 ${availableBalance.toFixed(2)} USDT）`,
          };
        }
        const boundedQuantity = Math.min(Math.max(affordableQuantity, minSize), maxSize);
        size = side === "long" ? boundedQuantity : -boundedQuantity;
        actualMargin = (Math.abs(size) * quantoMultiplier * sizingPrice) / adjustedLeverage;
        traceSizing("可用保证金限制",actualMargin,adjustedLeverage);
      }
      
      if (binanceQuantIoc && quantSignalForSizing.strategy !== "minute_scalp") {
        const minimum = contractNumber(contractInfo.minNotional);
        if (!Number.isFinite(minimum) || minimum < 0) throw new Error("Binance 量化保护单最小名义金额不可核验");
        const quantity = Math.abs(size) * quantoMultiplier;
        const limitPrice = openOrderExecution.price;
        if (!meetsMinimumNotional(quantity, limitPrice, minimum))
          throw new QuantEntryBlockedError(quantSignalForSizing.validation === "testnet_cadence"
            ? "quant_validation_notional_minimum" : "quant_candidate_notional_minimum",
            `最终名义金额 ${(quantity * limitPrice).toFixed(4)} USDT 低于交易所下限 ${minimum} USDT（保证金预算 ${adjustedAmountUsdt.toFixed(2)} USDT，杠杆 ${adjustedLeverage}x）`,
            {quantity, limitPrice, minimumNotional:minimum, marginBudget:adjustedAmountUsdt, leverage:adjustedLeverage});
      }

      // 使用最终数量和杠杆重新检查预算，不能让波动率调整/最小手数突破已通过的限额。
      entryTiming?.begin('final_risk_check');
      const finalRisk = await preTradeRiskCheck({ source, symbol, side, leverage: adjustedLeverage, amountUsdt: actualMargin,
        client, riskProfile: positionProfile.riskProfile, timeHorizon: positionProfile.timeHorizon, intentNote });
      if (!finalRisk.allowed || finalRisk.adjusted.amountUsdt + 1e-8 < actualMargin || finalRisk.adjusted.leverage < adjustedLeverage) {
        return { success: false, reasonCode: finalRisk.reasonCode || "final_exposure_limit", message: finalRisk.message || "最终下单量超出风险预算",
          ...(finalRisk.meta?.quantEntryEvidence?{evidence:finalRisk.meta.quantEntryEvidence,entryEstimate:quantExecutionContext.getStore()?.entryEstimate ?? quantExecutionContext.getStore()?.entryPreparationEstimate}:{}) };
      }
      const assertSizingBudget = async (readAccount = submissionAccountRead(() => client.getFuturesAccount())) => {
        const dispatchBlock=await dispatchExecutionGuard(dbClient);
        if(dispatchBlock)throw new OrderNotSubmittedError(dispatchBlock);
        if (scannerAlert) {
          const price = await readScannerAlertExecutionPrice(client,scannerAlert);
          if (assessScannerEntryAlert(scannerAlert,quantEnvironment().id,price,Date.now(),{requireTrigger:false}) !== "ready" ||
            (side === "long" ? price > openOrderExecution.price : price < openOrderExecution.price))
            throw new OrderNotSubmittedError("提交前原扫描信号的入场条件已失效");
        }
        // Account-wide orders/positions can consume margin after the initial check,
        // even when equity-based entry sizing is disabled. Recheck at beforeSend too.
        const quantBudget=quantExecutionContext.getStore();
        const { account: freshForCross } = await readEntryEvidence(dbClient, () => readCryptoRiskAccount(readAccount));
        // Latch before any budget rejection. The final admission check after
        // position I/O still verifies ownership and halt state on this same read.
        const { halt } = await inspectAndApplyAccountSafety(dbClient, freshForCross);
        if (halt) throw new OrderNotSubmittedError(`账户已熔断: ${halt.reason}`);
        if(quantBudget){
          const fresh = freshForCross;
          const available=fresh?.available;
          if(!quantMarginBudgetAllows(fresh,actualMargin,quantBudget.config.maxTotalMarginUsdt)||
            available===null||available===undefined||available===""||!Number.isFinite(Number(available))||
            Number(available)<actualMargin)
            throw new OrderNotSubmittedError("提交前量化账户可用资金或持仓/挂单保证金预算不足或不可核验");
        }
        // Cross-engine global crypto margin & directional notional arbitration across all entry channels.
        const crossChannel = quantBudget
          ? "multi_quant"
          : approval
            ? "portfolio"
            : source === "manual" || dashboardDispatch()
              ? "manual_open"
              : "legacy_agent";
        const crossBudget = await assertCryptoCrossEngineRiskBudget({
          db: dbClient,
          client,
          symbol,
          side,
          requiredMarginUsdt: actualMargin,
          notionalUsdt: Math.abs(size) * quantoMultiplier * sizingPrice,
          channel: crossChannel,
          accountSnapshot: freshForCross,
        });
        if (!crossBudget.allowed) {
          if (isCryptoRiskReadCode(crossBudget.reasonCode)) throw new CryptoRiskReadError(crossBudget.reasonCode);
          throw new OrderNotSubmittedError(crossBudget.message || "跨引擎账户总风险预算超限");
        }
        if (!riskSizing || !sizingConfig) return;
        if (JSON.stringify(await loadEntrySizingConfig()) !== JSON.stringify(sizingConfig))
          throw new OrderNotSubmittedError("风险定仓配置已变化，请重新生成开仓计划");
        const fresh = await readAccount();
        if (JSON.stringify(await loadEntrySizingConfig()) !== JSON.stringify(sizingConfig))
          throw new OrderNotSubmittedError("账户读取期间风险定仓配置已变化，请重新生成开仓计划");
        const equity = Number(fresh.total) + Number(fresh.unrealisedPnl ?? 0);
        if (!Number.isFinite(equity) || equity <= 0 || !Number.isFinite(Number(fresh.available)) || Number(fresh.available) < actualMargin)
          throw new OrderNotSubmittedError("提交前账户净值或可用保证金不可用");
        const bound = {...riskSizing, approvedRiskUsdt:Math.min(riskSizing.approvedRiskUsdt,equity*sizingConfig.riskPercent/100)};
        const blocked = sizingFillRisk(bound,Math.abs(size)*quantoMultiplier,riskSizingPrice);
        if (blocked) throw new OrderNotSubmittedError(blocked);
      };
      entryTiming?.begin('account_budget_check');
      await assertSizingBudget();
      entryTiming?.begin('leverage_setup');
      // 滑点等调整已经完成，交易所杠杆必须与最终数量和记账使用的杠杆相同。
      assertQuantEntryAllowed();
      if (await existingContractLeverage(dbClient, client, symbol) !== sharedLeverage) throw new Error("提交前共享仓位杠杆发生变化");
      if (sharedLeverage === undefined) {
        await admission!.check();
        if(await staleDecision(dbClient))throw new OrderNotSubmittedError("decision_changed");
        await approval?.beforeLeverage();
        const leverageConfirmation = await client.setLeverage(contract, adjustedLeverage);
        if (quantExecutionContext.getStore()) assertQuantLeverageConfirmation(leverageConfirmation, adjustedLeverage, Math.abs(size) * quantoMultiplier * sizingPrice);
      }
      entryTiming?.begin('pre_submission_validation');
      // 委托类型、限价与数量均已按本次交易所和策略确定。
      await beginPositionActionIntent({
        dbClient,
        intentId: openPositionActionIntentId,
        exchange,
        symbol,
        side,
        action: "open",
        source: source || "llm",
        ttlMs: openOrderExecution.executionType === "passive_maker"
          ? (openOrderExecution.ttlMs ?? 180_000) + 60_000
          : 2 * 60 * 1000,
      });
      openPositionActionIntentStarted = true;
      if (quantExecutionContext.getStore()) {
        await validateQuantExecution(symbol, side, client, {quantity:Math.abs(size),multiplier:quantoMultiplier,type:orderType,price:openOrderExecution.price,tif:openOrderExecution.tif});
      } else if (source === "scanner") {
        const marketGuard = await checkScannerExecutionMarket(client, contract, side);
        if (!marketGuard.allowed) {
          await recordScannerGateEvent({stage:"open_position", gateId:"scanner_execution_market", action:"block",
            reasonCode:marketGuard.reasonCode, symbol, side, metadata:{...marketGuard}});
          return {success:false,reasonCode:marketGuard.reasonCode,message:"执行市场价格偏差、价差或深度未通过检查"};
        }
      }
      assertQuantEntryAllowed();
      const bridgeExecutionEnvironment = bridgeOrderContext.getStore()?.signalId ? quantEnvironment() : undefined;
      const dispatchEnv = quantEnvironment().id;
      const recheckOpenBeforeSend = async () => {
        if (positionCycleEnvironment) assertQuantEnvironment(positionCycleEnvironment.network, positionCycleEnvironment.id);
        if (bridgeExecutionEnvironment) assertQuantEnvironment(bridgeExecutionEnvironment.network, bridgeExecutionEnvironment.id);
        const verifyTerminals = !quantOrderIntentId && !manualOpenIntentId
          ? await assertConditionalRiskClear(dbClient, client) : undefined;
        if (verifyTerminals) {
          await assertDispatchOpen(dbClient, dispatchEnv, admission!);
          await assertEntryAuthorized(symbol, undefined, dbClient);
        }
        const finalCheck = async () => {
          await assertDispatchOpen(dbClient, dispatchEnv, admission!);
          const readAccount = submissionAccountRead(() => client.getFuturesAccount());
          await assertSizingBudget(readAccount);
          await assertDispatchOpen(dbClient, dispatchEnv, admission!);
          await assertAccountRiskIncreaseAllowed(dbClient, readAccount, actualMargin);
          if (await staleDecision(dbClient)) throw new OrderNotSubmittedError("decision_changed");
          return finalAuthorization(dbClient, dispatchEnv, symbol, verifyTerminals, admission!);
        };
        if (approval) await approval.beforeSend(openPositionActionIntentId, size, openOrderExecution.price, adjustedLeverage, finalCheck);
        else if (verifyTerminals) {
          const authorize = await finalCheck();
          await authorize();
        } else {
          // The journal owns the last transaction, including this writer and its own stop batch.
          await finalCheck();
        }
        if (bridgeExecutionEnvironment) assertQuantEnvironment(bridgeExecutionEnvironment.network, bridgeExecutionEnvironment.id);
        if (positionCycleEnvironment) assertQuantEnvironment(positionCycleEnvironment.network, positionCycleEnvironment.id);
      };
      const orderRequest = {
        contract,
        size,
        price: openOrderExecution.price,
        tif: openOrderExecution.tif,
        ...(dashboardDispatch() || validatedPositionCycleCandidateId || bridgeOrderContext.getStore()?.signalId ? { clientOrderId: `c${randomUUID().replaceAll("-", "").slice(0, 24)}` } : {}),
        ...(quantExecutionContext.getStore() || validatedPositionCycleCandidateId ? { expectedLeverage: adjustedLeverage } : {}),
        ...(approval?{clientOrderId:approval.id,expectedLeverage:approval.leverage}:{}),
        beforeSend: recheckOpenBeforeSend,
      };
      const quantSubmission = quantExecutionContext.getStore();
      if(quantSubmission){
        entryTiming?.begin('portfolio_recheck');
        const allowedRestingOrderIds = await loadAllowedIsolatedRestingOrderIds(symbol);
        const pendingOrders=await assertPendingOrdersReduceOnly(client, allowedRestingOrderIds);
        const freshPositions = await readCryptoRiskRows("positions", () => client.getPositions(2,{forceRefresh:true}));
        if(!Array.isArray(freshPositions)||freshPositions.some((p:any)=>!p||p.size===null||p.size===undefined||p.size===""||!Number.isFinite(Number(p.size))||
          (Number(p.size)!==0&&typeof (p.contract||p.symbol||p.instId)!=="string")))
          throw new Error("提交前交易所持仓不可核验");
        const positionCheck=await runTradingStartupCheck({dbClient,exchangeClient:client,exchangePositions:freshPositions});
        if(positionCheck.riskIncrease.reasonCode && positionCheck.ok) throw new OrderNotSubmittedError(positionCheck.riskIncrease.reasonCode);
        if(!positionCheck.ok)throw new Error(`提交前持仓发生变化，等待核对${summarizeStartupCheckIssues(positionCheck)}`);
        const allocation=await allocateQuantLiveRisk(dbClient,client,quantSubmission.signal,
          quantSubmission.allocationConfig ?? quantSubmission.config,riskSizingPrice,adjustedLeverage);
        allocation.pendingOrders=pendingOrders;
        const orderMargin=Math.abs(size)*quantoMultiplier*sizingPrice/adjustedLeverage;
        if(orderMargin>allocation.margin+1e-8||allocation.margin<=1e-8)throw new Error(`提交前组合风险或方向敞口超限：${allocation.reason}`);
        quantSubmission.config={...quantSubmission.config,marginUsdt:Math.min(quantSubmission.config.marginUsdt,allocation.margin),
          maxTradeLossUsdt:Math.min(quantSubmission.config.maxTradeLossUsdt,allocation.riskBudget)};
        quantSubmission.portfolio={...(quantSubmission.portfolio||{ranking:null,allocation}),finalAllocation:allocation};
        quantOrderBudget=captureQuantOrderBudget({side,quantity:Math.abs(size),multiplier:quantoMultiplier,leverage:adjustedLeverage,
          configuredLeverage:quantSubmission.config.leverage,referencePrice:referenceForSizing,marginPrice:sizingPrice,riskPrice:riskSizingPrice,
          requestedMarginUsdt:requestedMarginBudget,approvedMarginUsdt:adjustedAmountUsdt,
          configuredMarginUsdt:quantSubmission.config.marginUsdt,observedAt:Date.now()});
        await validateQuantExecution(symbol, side, client, {quantity:Math.abs(size),multiplier:quantoMultiplier,type:orderType,price:openOrderExecution.price,tif:openOrderExecution.tif});
      }
      entryTiming?.begin('protection_snapshot');
      const frozenQuantExitRisk = quantSubmission ? freezeQuantExitRisk(quantSubmission.signal, quantSubmission.config) : undefined;
      let initialProtection:ReturnType<typeof getRiskResolutionEvidence>|undefined;
      if (quantSubmission) {
        try {
          initialProtection = getRiskResolutionEvidence(await getEffectiveProtectionParams(
            applyPositionProfileToParams(strategyParams, positionProfile.riskProfile), symbol));
        } catch {
          logger.warn("量化入场软保护快照不可用，保留原准入与硬保护行为并标记证据缺失");
        }
      }
      const cycleRelationMeta = (baseRisk.meta?.positionCycleRelation || {}) as Record<string, unknown>;
      const cycleRelations = Array.isArray(cycleRelationMeta.relations)
        ? cycleRelationMeta.relations as Array<Record<string, unknown>> : [];
      const positionCycleTransitionType = String(baseRisk.meta?.positionCycleTransitionType || "none") as PositionCycleTransitionType;
      const primaryCycleRelation = cycleRelations.find(relation => relation?.relationType ===
        (positionCycleTransitionType === "opposite_hedge" ? "opposite_hedge" : "upgrade_transition"));
      const cycleTransitionInput = primaryCycleRelation ? {
        sourcePositionUid: primaryCycleRelation.sourcePositionUid ? String(primaryCycleRelation.sourcePositionUid) : null,
        symbol, side, fromRiskProfile: primaryCycleRelation.sourceRiskProfile ? String(primaryCycleRelation.sourceRiskProfile) : null,
        toRiskProfile: positionProfile.riskProfile, transitionType: positionCycleTransitionType,
        relationType: String(primaryCycleRelation.relationType) as PositionCycleRelationType,
        reason: intentNote || (primaryCycleRelation.reason ? String(primaryCycleRelation.reason) : null),
        suggestedSourceReducePercent: primaryCycleRelation.suggestedSourceReducePercent != null && Number.isFinite(Number(primaryCycleRelation.suggestedSourceReducePercent))
          ? Number(primaryCycleRelation.suggestedSourceReducePercent) : null,
        metadata: { positionCycleCandidateId: validatedPositionCycleCandidateId || null, requestedAmountUsdt, adjustedAmountUsdt,
          riskWarnings: baseRisk.warnings, relation: primaryCycleRelation },
      } : null;
      const needsOrderPreparation = quantSubmission?.signal.strategy === "minute_scalp" ||
        binanceQuantIoc;
      const finalizeAndSubmit = async () => {
        if (quantSubmission) {
          if (quantSubmission.config.execution === "paper") throw new Error("影子模式不能提交实际订单");
          entryTiming?.begin('final_quote_refresh');
          // All account/portfolio/protection preparation is complete. Read and validate a new book,
          // preserving the original limit, quantity and budget; freeze it before the durable intent.
          const parallelValidationMark = needsOrderPreparation && !!client.withOrderPreparation &&
            quantSubmission.signal.validation === "testnet_cadence";
          const [, validationMark] = await Promise.all([
            validateQuantExecution(symbol, side, client, {quantity:Math.abs(size),multiplier:quantoMultiplier,type:orderType,price:openOrderExecution.price,tif:openOrderExecution.tif}),
            parallelValidationMark ? client.getFuturesMarkPrice(contract) : undefined,
          ]);
          if (quantSubmission.signal.validation === "testnet_cadence") {
            let adverseEntry = riskSizingPrice;
            if (quantSubmission.config.execution === "testnet") {
              const refreshedReference = quantSubmission.entryPreparationEstimate?.reference.price ?? referenceForSizing;
              if (openOrderExecution.protectionPercent === 0 &&
                  (side === "long" ? refreshedReference > openOrderExecution.price : refreshedReference < openOrderExecution.price))
                throw new QuantEntryBlockedError("quant_validation_ioc_quote_moved", "收紧后的验证单限价已无法在最新盘口成交",
                  { limitPrice: openOrderExecution.price, executablePrice: refreshedReference });
              const refreshedRiskPrice = quantExecutionSizingPrices(quantSubmission.signal, quantSubmission.config,
                refreshedReference, openOrderExecution).riskPrice;
              adverseEntry = side === "long" ? Math.max(riskSizingPrice, refreshedRiskPrice) : Math.min(riskSizingPrice, refreshedRiskPrice);
              assertValidationStopLeverage(quantSubmission.signal, quantSubmission.config, adverseEntry, adjustedLeverage, frozenQuantExitRisk);
            }
            const exit = createQuantExitPolicy(quantSubmission.signal, quantSubmission.config, adverseEntry,
              adjustedLeverage, frozenQuantExitRisk);
            const {exchange, network} = assertQuantEnvironment(quantSubmission.config.execution, quantSubmission.environmentId);
            const caps = validationConfig(quantSubmission.config, exchange, network);
            if (!caps || adjustedLeverage > caps.leverage || requestedMarginBudget > caps.marginUsdt + 1e-8)
              throw new Error("小仓验证单未启用或超过所配置的保证金或杠杆上限");
            const mark = parallelValidationMark ? validationMark : await client.getFuturesMarkPrice(contract);
            if (!mark) throw new Error("量化验证单缺少最新标记价证据");
            assertValidationStopCanTrigger(mark, contract, side, exit.stopPrice, contractInfo, `${exchange}:${network}`);
          }
          quantSubmission.entryEstimate=quantSubmission.entryPreparationEstimate;
          delete quantSubmission.entryPreparationEstimate;
          assertQuantEntryAllowed();
          await assertEntryAuthorized(symbol);
          entryTiming?.begin('journal_prepare');
          quantOrderIntentId = await prepareQuantOrder(dbClient, { symbol, action: "open", execution: quantSubmission.config.execution,
            environmentId: quantSubmission.environmentId, request: orderRequest,
            context: { signal: quantSubmission.signal, config: quantSubmission.config, intentNote: intentNote || undefined, leverage: adjustedLeverage,
              ...(quantSubmission.config.execution === "testnet" && quantSubmission.signal.validation === "testnet_cadence" &&
                { validationStopLeverageVersion: 1 }),
              ...(riskSizing?{riskSizing:structuredClone(riskSizing),sizingAuditId:sizingAudit?.id}:{}),
              exitRisk: frozenQuantExitRisk, initialProtection, entryBudget:quantOrderBudget,signalConfig:quantSubmission.signalConfig, entryTiming:entryTiming?.snapshot(), entryEstimate:quantSubmission.entryEstimate, entryCompatibility: quantSubmission.entryCompatibility, leverageSelection: quantSubmission.leverageSelection, actionIntentId: openPositionActionIntentId,portfolio:quantSubmission.portfolio } });
        }
        const bridgeOrigin = bridgeOrderContext.getStore();
        let bridgeExecution: PositionCycleExecutionContext | undefined;
        if ((validatedPositionCycleCandidateId && positionCycleCandidateClaimToken) ||
          (!quantSubmission && bridgeOrigin?.signalId && ["medium_term","long_term"].includes(positionProfile.riskProfile))) {
          const [raw15m, raw1h] = await Promise.all([client.getFuturesCandles(contract, "15m", 80), client.getFuturesCandles(contract, "1h", 80)]);
          const referencePrice = executionReferencePrice > 0 ? executionReferencePrice : currentPrice;
          const exits = scannerSizingPlan?.exits ?? cycleInitialExit({ side, price: referencePrice, raw15m, raw1h, now: Date.now(), stopLoss, takeProfit });
          const baseline = await findMergeableLogicalOpenPosition({ symbol, side, riskProfile: positionProfile.riskProfile, timeHorizon: positionProfile.timeHorizon });
          if (baseline && validatedPositionCycleCandidateId) throw new OrderNotSubmittedError("候选已有同档案仓位，不能复用原仓身份执行新的独立候选");
          const sameSideRows = await poolPositions(dbClient, symbol, side);
          const positionPool = sameSideRows.length ? await freezePositionPoolSnapshot(dbClient, client, sameSideRows) : null;
          if (frozenStructureExit?.mode === "execute") {
            if (process.env.STRUCTURE_EXIT_EXECUTION_ENABLED !== "true") throw new OrderNotSubmittedError("结构退出执行新仓准入已关闭");
            assertQuantEnvironment("testnet", positionCycleEnvironment?.id);
            if (frozenStructureExit.rules.some(rule => rule.action.kind === "review")) {
              const {getPositionExitReviewConfig} = await import("../../services/positionExitReviewService");
              const reviewConfig = await getPositionExitReviewConfig();
              if (!reviewConfig.enabled || !reviewConfig.profiles.includes(positionProfile.riskProfile))
                throw new OrderNotSubmittedError("结构裁量执行所需退出复核已关闭或档案不匹配");
            }
          }
          const frozenExecution: PositionCycleExecutionContext = { phase: "submitting", actionIntentId: openPositionActionIntentId,
            openPlan: { version: 2, exitRisk: freezeCycleExitRisk(positionProfile.riskProfile), riskProfile: positionProfile.riskProfile, source: source || "llm", openedStrategy: strategyForProfile || null,
              intentNote: intentNote || null, ...(frozenStructureExit ? {structureExit: frozenStructureExit} : {}),
              ...(riskSizing?{riskSizing:structuredClone(riskSizing),sizingAuditId:sizingAudit?.id}:{}), referencePrice, ...exits, multiplier: quantoMultiplier, maxMargin: Math.min(adjustedAmountUsdt, requestedMarginBudget),
              rollbackPercent: await getRuntimeNumber("OPEN_SLIPPAGE_ROLLBACK_PERCENT", 0), baselinePositionUid: baseline ? String(baseline.positionUid) : null, positionPool,
              transition: cycleTransitionInput ? await freezePositionCycleTransitionPlan(dbClient, cycleTransitionInput) : null },
            leverage: adjustedLeverage, request: { contract, size, price: openOrderExecution.price, tif: openOrderExecution.tif,
              clientOrderId: orderRequest.clientOrderId! } };
          if (validatedPositionCycleCandidateId && positionCycleCandidateClaimToken) {
            positionCycleExecution = frozenExecution;
            await checkpointPositionCycleExecution(dbClient, validatedPositionCycleCandidateId, positionCycleCandidateClaimToken, positionCycleExecution);
          } else {
            bridgeExecution = frozenExecution;
            if (baseline && positionPool) {
              const original = sameSideRows.find(row => row.position_uid === baseline.positionUid);
              if (!original) throw new OrderNotSubmittedError("原仓增量检查点缺少原始逻辑仓");
              bridgeExecution.bridgeAddition = {position:{...original},plan:{
                version:1,pool:positionPool,expiresAt:Date.now()+60000,
                maxMargin:Math.min(adjustedAmountUsdt,requestedMarginBudget),persistLayer:false,
                reason:"scanner_bridge_same_profile_entry",
              }};
            }
          }
        }
        if (!quantOrderIntentId) await assertEntryAuthorized(symbol);
        if (!validatedPositionCycleCandidateId && bridgeOrigin?.signalId) {
          if (bridgeOrigin.symbol !== symbol) throw new OrderNotSubmittedError("桥接信号与实际发单币种不一致");
          await checkpointBridgeOrder(dbClient, {signalId:bridgeOrigin.signalId,symbol,side,
            actionIntentId:openPositionActionIntentId,request:orderRequest,execution:bridgeExecution});
        }
        // Durable quant_order_intents journal for manual market opens so crash recovery can
        // deterministically reconcile fills by clientOrderId instead of leaving manual opens stranded.
        if (
          !quantOrderIntentId &&
          !approval &&
          !validatedPositionCycleCandidateId &&
          !bridgeOrigin?.signalId &&
          (source === "manual" || dashboardDispatch())
        ) {
          const manualEnv = quantEnvironment();
          const manualTick = Number(contractInfo?.priceTick ?? contractInfo?.tickSize ?? contractInfo?.order_price_round ?? 0);
          const plannedManualSl = Number.isFinite(manualStopLoss) && Number(manualStopLoss) > 0
            ? (manualTick > 0 ? alignOrderPrice(Number(manualStopLoss), manualTick, side === "long" ? "down" : "up") : Number(manualStopLoss))
            : null;
          const plannedManualTp = Number.isFinite(manualTakeProfit) && Number(manualTakeProfit) > 0
            ? (manualTick > 0 ? alignOrderPrice(Number(manualTakeProfit), manualTick, side === "long" ? "up" : "down") : Number(manualTakeProfit))
            : null;
          manualOpenIntentId = await prepareQuantOrder(dbClient, {
            symbol,
            action: "open",
            execution: manualEnv.network,
            environmentId: manualEnv.id,
            request: { ...orderRequest, expectedLeverage: adjustedLeverage },
            context: {
              actionIntentId: openPositionActionIntentId,
              leverage: adjustedLeverage,
              intentNote: typeof intentNote === "string" ? intentNote : "手工开仓",
              manualOpen: {
                version: 1,
                symbol,
                side,
                leverage: adjustedLeverage,
                riskProfile: positionProfile.riskProfile,
                timeHorizon: positionProfile.timeHorizon,
                requestedMargin: requestedMarginBudget,
                maxMargin: Math.min(adjustedAmountUsdt, requestedMarginBudget),
                multiplier: quantoMultiplier,
                stopLoss: plannedManualSl,
                takeProfit: plannedManualTp,
                pauseAutoManage: pauseAutoManage === true,
                intentNote: typeof intentNote === "string" ? intentNote : "手工开仓",
                expiresAt: Date.now() + 120_000,
              },
            },
          });
        }
        const durableOrderIntentId = quantOrderIntentId || manualOpenIntentId;
        if (sizingAudit) {sizingAudit.status="submitting";await writeEntrySizingAudit(dbClient,sizingAudit);}
        entryTiming?.begin('submission');
        if(!durableOrderIntentId && dashboardDispatch())await linkManualReceipt(openPositionActionIntentId,{contract,clientOrderId:orderRequest.clientOrderId!});
        openOrderUncertain = true;
        dispatchedClientOrderId=durableOrderIntentId??orderRequest.clientOrderId;
        return durableOrderIntentId ? await submitQuantOrder(dbClient, client, durableOrderIntentId, assertQuantEntryAllowed, async () => {
          await recheckOpenBeforeSend();
          assertQuantEntryAllowed();
        }, admission) : await withExecutionCostContext({lifecycle:'open'}, () => client.placeOrder(orderRequest));
      };
      // Adapter checks and limiter waits precede the final book. The capability is exact-order,
      // single-use and expires in 2s; all journal/send/config guards still execute.
      if(needsOrderPreparation&&client.withOrderPreparation)entryTiming?.begin('adapter_preparation');
      const order=needsOrderPreparation&&client.withOrderPreparation
        ? await client.withOrderPreparation(orderRequest,finalizeAndSubmit,
          quantSubmission?.signal.validation === "testnet_cadence" ? "cadence" : "quant") : await finalizeAndSubmit();
      
      entryTiming?.begin('fill_confirmation');
      if (!order.id) throw new Error("订单未返回 ID，成交状态待核对");
      if(sizingAudit) sizingAudit.orderId=String(order.id);
      await updatePositionActionIntent({ dbClient, intentId: openPositionActionIntentId, status: "pending", orderId: String(order.id) });
      // Binance portfolio IOC requests RESULT. Use a bound terminal fill immediately;
      // a bare ACK or incomplete receipt goes straight to the read-only confirmation loop.
      const activeDurableIntentId = quantOrderIntentId || manualOpenIntentId;
      const portfolioIoc = approval && exchange === "binance" && executionAvailable() &&
        orderRequest.tif === "ioc" && !activeDurableIntentId ? approval : undefined;
      const receipt = portfolioIoc ? (order as { submissionReceipt?: any }).submissionReceipt : undefined;
      const immediate = receipt && receipt.id === order.id && receipt.clientOrderId === portfolioIoc?.id &&
        receipt.contract === contract && receipt.positionSide === side && receipt.orderType === "limit" &&
        !receipt.reduceOnly && !receipt.closePosition && Number(receipt.size) === size &&
        Number(receipt.price) === orderRequest.price && Number(receipt.filled) > 0 &&
        Number(receipt.filled) <= Math.abs(size) && Number.isFinite(Number(receipt.fill_price)) &&
        Number(receipt.fill_price) > 0 ? parseFilledOrder(receipt) : undefined;
      if (!portfolioIoc)
        await new Promise(resolve => setTimeout(resolve, openOrderExecution.executionType === "passive_maker" ? 500 : 2000));
      
      const confirmedOpen = activeDurableIntentId
        ? await confirmQuantOrder(dbClient, client, activeDurableIntentId, currentPrice,
            openOrderExecution.executionType === "passive_maker"
              ? { waitTtlMs: openOrderExecution.ttlMs }
              : { maxAttempts: 8, retryDelayMs: 500 })
        : immediate?.isTerminal
          ? immediate
          : await confirmTerminalOrder(
              client,
              String(order.id),
              contract,
              currentPrice,
              portfolioIoc ? { maxAttempts: 8, retryDelayMs: 500 } : undefined,
            );
      openOrderUncertain = false;
      entryTiming?.begin('fill_accounting');
      const finalOrderStatus = confirmedOpen.status;
      const finalInternalOrderStatus = confirmedOpen.internalStatus;
      const actualFillSize = confirmedOpen.filledSize;
      const actualFillPrice = confirmedOpen.fillPrice;
      if (actualFillSize <= 0) {
        if (activeDurableIntentId) await updateQuantOrder(dbClient, activeDurableIntentId, "unfilled", String(order.id));
        return { success: false, state:"unfilled", message: `开仓失败：订单未成交（订单ID: ${order.id}）` };
      }
      // Cover the actual fill before fees, indicators, local accounting and notifications.
      // The normal post-accounting maintenance and portfolio reconciliation still verify it.
      if (portfolioIoc) {
        try {
          await ensureOpeningNativeProtection(dbClient, client, {
            contract, side, quantity: actualFillSize, stopPrice: portfolioIoc.stop, portfolioId: portfolioIoc.id,
          });
        } catch (error) {
          await latchAccountHalt(dbClient, `native_stop_failed:${symbol}`, true);
          logger.error("组合成交提前保护未确认，继续记账并核对持仓", error);
        }
      }
      if (activeDurableIntentId) await updateQuantOrder(dbClient, activeDurableIntentId, "accounting", String(order.id));
      if (actualFillSize > 0 && !openPositionActionIntentFilled) {
        await updatePositionActionIntent({
          dbClient,
          intentId: openPositionActionIntentId,
          status: "filled",
          orderId: order.id?.toString() || null,
          ttlMs: openOrderExecution.executionType === "passive_maker"
          ? (openOrderExecution.ttlMs ?? 180_000) + 60_000
          : 2 * 60 * 1000,
        }).catch((intentError: any) => {
          // 中文注释：真实订单已成交，意图审计更新失败不能把成交结果伪装成开仓失败，避免上游重试重复开仓。
          logger.warn(`记录开仓已成交意图失败: ${openPositionActionIntentId} ${intentError?.message || intentError}`);
        });
        openPositionActionIntentFilled = true;
      }
      
      logger.info(`成交: ${actualFillSize}张 @ ${actualFillPrice.toFixed(2)} USDT`);

      const slippageBasePrice = executionReferencePrice > 0 ? executionReferencePrice : currentPrice;
      const priceDeviation = slippageBasePrice > 0 ? Math.abs(actualFillPrice - slippageBasePrice) / slippageBasePrice : 0;
      const warnPercent = await getRuntimeNumber('OPEN_SLIPPAGE_WARN_PERCENT', Number.parseFloat(String(process.env.OPEN_SLIPPAGE_WARN_PERCENT ?? '2')) || 2);
      const rollbackPercent = await getRuntimeNumber('OPEN_SLIPPAGE_ROLLBACK_PERCENT', Number.parseFloat(String(process.env.OPEN_SLIPPAGE_ROLLBACK_PERCENT ?? '0')) || 0);
      const warnThreshold = (Number.isFinite(warnPercent) ? warnPercent : 2) / 100;
      const rollbackThreshold = (Number.isFinite(rollbackPercent) ? rollbackPercent : 0) / 100;
      const quantContext = quantExecutionContext.getStore();
      let quantPlan: ReturnType<typeof quantEntryPlan> | undefined;
      let quantPlanError = "";
      let crossedNativeStop = false;
      if (quantContext) {
        fillBudget=observeQuantFilledBudget(quantOrderBudget,{quantity:actualFillSize,price:actualFillPrice,observedAt:Date.now()});
        if(fillBudget.status==='unavailable')logger.warn({reasonCode:fillBudget.reasonCode,symbol},'成交预算观测不可用，继续执行原有成交风控');
        try {
          quantPlan = quantEntryPlan(quantContext.signal, quantContext.config, actualFillPrice,'confirmed_fill');
          verifyFilledCompatibility(quantContext.entryCompatibility, quantContext.signal, quantContext.config, actualFillPrice, adjustedLeverage);
          if (quantContext.signal.validation === "testnet_cadence") {
            assertValidationStopLeverage(quantContext.signal, quantContext.config, actualFillPrice, adjustedLeverage, frozenQuantExitRisk);
            const exit = createQuantExitPolicy(quantContext.signal, quantContext.config, actualFillPrice,
              adjustedLeverage, frozenQuantExitRisk);
            const {exchange, network} = assertQuantEnvironment(quantContext.config.execution, quantContext.environmentId);
            assertValidationStopCanTrigger(await client.getFuturesMarkPrice(contract), contract, side, exit.stopPrice, contractInfo, `${exchange}:${network}`);
          }
          if (quantFilledStopRisk(quantContext.signal, quantContext.config, actualFillPrice, actualFillSize * quantoMultiplier) > quantContext.config.maxTradeLossUsdt + 1e-8)
            throw new Error("量化实际成交超过单笔止损预算");
          if (actualFillSize * quantoMultiplier * actualFillPrice / adjustedLeverage > Math.min(actualMargin, requestedMarginBudget, quantContext.config.marginUsdt) + 1e-8) {
            throw new Error("量化实际成交保证金超过最终批准预算");
          }
        } catch (error) { quantPlanError = getErrorMessage(error); }
      }

      if (riskSizing) quantPlanError ||= sizingFillRisk(riskSizing,actualFillSize*quantoMultiplier,actualFillPrice);
      if (positionCycleExecution?.openPlan) {
        const risk = cycleFillRisk(positionCycleExecution.openPlan, side, actualFillSize, actualFillPrice, adjustedLeverage);
        if (risk) { await latchAccountHalt(dbClient, `position_cycle_fill_risk:${symbol}:${risk}`, true); logger.error(risk); }
      }
      if (!quantPlanError && quantContext?.signal.validation === "testnet_cadence" &&
          quantContext.config.execution === "testnet" && exchange === "okx" &&
          !(rollbackThreshold > 0 && priceDeviation > rollbackThreshold)) {
        try {
          const exit = createQuantExitPolicy(quantContext.signal, quantContext.config, actualFillPrice,
            adjustedLeverage, frozenQuantExitRisk);
          entryTiming?.begin("opening_native_protection");
          await ensureOpeningNativeProtection(dbClient, client,
            { contract, side, quantity: actualFillSize, stopPrice: exit.stopPrice });
        } catch (error) {
          crossedNativeStop = error instanceof ProtectiveStopTriggerCrossedError;
          quantPlanError = getErrorMessage(error);
        } finally {
          entryTiming?.begin("fill_accounting");
        }
      }
      if (quantPlanError || (!positionCycleExecution && !approval && rollbackThreshold > 0 && priceDeviation > rollbackThreshold)) {
        if(sizingAudit)sizingAudit.message=quantPlanError || "成交滑点超限，执行保护退出";
        const rollbackReason = quantPlanError || `成交价偏离${executionReferenceSource}基准超过${(rollbackThreshold * 100).toFixed(2)}% (${slippageBasePrice.toFixed(2)} -> ${actualFillPrice.toFixed(2)})`;
        logger.error(`${rollbackReason}，执行审计回滚`);
        try {
          const rollbackResult = await recordPostFillSlippageRollback({
            client,
            contract,
            symbol,
            side,
            openOrderId: order.id?.toString() || "",
            openOrderStatus: finalOrderStatus,
            openInternalOrderStatus: finalInternalOrderStatus,
            openSize: size,
            openFillSize: actualFillSize,
            openFillPrice: actualFillPrice,
            leverage: adjustedLeverage,
            quantoMultiplier,
            quantOrderIntentId,
            ...(crossedNativeStop && {exitReason:"native_stop_crossed_on_open"}),
          });
          logger.info(`已回滚交易并记录审计：rollbackOrderId=${rollbackResult.rollbackOrderId || "unknown"}, rollbackPrice=${rollbackResult.rollbackFillPrice}`);
          await updatePositionActionIntent({ dbClient, intentId: openPositionActionIntentId, status: "committed", orderId: String(order.id) });
          openPositionActionIntentCommitted = true;
          if (quantOrderIntentId) await updateQuantOrder(dbClient, quantOrderIntentId, "completed", String(order.id));
          return {
            success: false,
            reasonCode: crossedNativeStop ? "native_stop_crossed_on_open" : "post_fill_slippage_rollback",
            ...(fillBudget?{fillBudget}:{}),
            orderId: order.id?.toString(),
            rollbackOrderId: rollbackResult.rollbackOrderId,
            positionUid: rollbackResult.positionUid,
            price: actualFillPrice,
            rollbackPrice: rollbackResult.rollbackFillPrice,
            message: `开仓失败：${rollbackReason}，已回滚并记录审计`,
          };
        } catch (rollbackError: unknown) {
          await latchAccountHalt(dbClient, `slippage_rollback_failed:${symbol}`, true);
          logger.error(`滑点回滚失败: ${getErrorMessage(rollbackError)}，请手动处理`);
          recordDecisionOpenedPosition(actualFillSize > 0);
          positionCycleCandidateOrderFilled = Boolean(
            actualFillSize > 0 &&
            validatedPositionCycleCandidateId &&
            positionCycleCandidateClaimToken,
          );
          return {
            success: false,
            reasonCode: "post_fill_slippage_rollback_failed",
            ...(fillBudget?{fillBudget}:{}),
            orderId: order.id?.toString(),
            price: actualFillPrice,
            message: `开仓失败：${rollbackReason}，但自动回滚失败，请手动处理：${getErrorMessage(rollbackError)}`,
          };
        }
      } else if (priceDeviation > warnThreshold) {
        logger.warn(`成交价偏离${executionReferenceSource}基准超过${(warnThreshold * 100).toFixed(2)}%: ${slippageBasePrice.toFixed(2)} -> ${actualFillPrice.toFixed(2)} (偏离 ${(priceDeviation * 100).toFixed(2)}%)`);
      }

  //  使用实际成交数量和价格记录到数据库
  const finalQuantity = actualFillSize;
      if (finalQuantity > 0) {
        recordDecisionOpenedPosition(true);
        if (!openPositionActionIntentFilled) {
          await updatePositionActionIntent({
            dbClient,
            intentId: openPositionActionIntentId,
            status: "filled",
            orderId: order.id?.toString() || null,
            ttlMs: openOrderExecution.executionType === "passive_maker"
          ? (openOrderExecution.ttlMs ?? 180_000) + 60_000
          : 2 * 60 * 1000,
          }).catch((intentError: any) => {
            // 中文注释：后备成交确认同样以交易所真实状态为准，意图表失败只告警。
            logger.warn(`记录开仓后备成交意图失败: ${openPositionActionIntentId} ${intentError?.message || intentError}`);
          });
          openPositionActionIntentFilled = true;
        }
        positionCycleCandidateOrderFilled = Boolean(
          validatedPositionCycleCandidateId && positionCycleCandidateClaimToken,
        );
      }
      
      const positionValue = finalQuantity * quantoMultiplier * actualFillPrice;
      let feeRates: { maker: number; taker: number } = { maker: 0.0002, taker: 0.0005 };
      try {
        feeRates = await client.getFeeRates(contract);
      } catch {}
      let fee = positionValue * (feeRates.taker ?? 0.0005);
      
  // 中文注释：计算初始止损/止盈（支持手动开仓直接透传用户目标止损/止盈，避免先挂默认再全撤重挂）
  const priceTickForManual = Number(contractInfo?.priceTick ?? contractInfo?.tickSize ?? contractInfo?.order_price_round ?? 0) || 0;
  let alignedManualSl: number | null = null;
  if (manualStopLoss !== undefined && Number.isFinite(manualStopLoss) && manualStopLoss > 0) {
    const candSl = priceTickForManual > 0
      ? alignOrderPrice(manualStopLoss, priceTickForManual, side === "long" ? "down" : "up")
      : Number(manualStopLoss.toFixed(6));
    if (
      Number.isFinite(candSl) &&
      candSl > 0 &&
      (side === "long" ? candSl < actualFillPrice * 0.9995 : candSl > actualFillPrice * 1.0005)
    ) {
      alignedManualSl = candSl;
    }
  }
  let alignedManualTp: number | null | undefined = undefined;
  if (manualTakeProfit === null) {
    alignedManualTp = null;
  } else if (manualTakeProfit !== undefined && Number.isFinite(manualTakeProfit) && manualTakeProfit > 0) {
    const candTp = priceTickForManual > 0
      ? alignOrderPrice(manualTakeProfit, priceTickForManual, side === "long" ? "up" : "down")
      : Number(manualTakeProfit.toFixed(6));
    if (
      Number.isFinite(candTp) &&
      candTp > 0 &&
      (side === "long" ? candTp > actualFillPrice * 1.0005 : candTp < actualFillPrice * 0.9995)
    ) {
      alignedManualTp = candTp;
    }
  }
  const hasManualProtectionOverride =
    alignedManualSl !== null || alignedManualTp !== undefined || pauseAutoManage === true;
  if (hasManualProtectionOverride) {
    const baseNoteText = typeof intentNote === "string" ? intentNote : "手工开仓";
    intentNote = JSON.stringify({
      note: baseNoteText,
      manualProtection: {
        stopLoss: alignedManualSl,
        takeProfit: alignedManualTp ?? null,
        pauseAutoManage: pauseAutoManage === true,
        source: "dashboard_manual_open",
        updatedAt: new Date().toISOString(),
      },
    });
  }

  let initialStopLoss: number | null = alignedManualSl ?? approval?.stop ?? positionCycleExecution?.openPlan?.stopPrice ?? scannerSizingPlan?.exits.stopPrice ?? null;
  let approvalTakeProfit: number | null = null;
  if (approval?.takeProfit && Number.isFinite(approval.takeProfit) && approval.takeProfit > 0) {
    const tpTick = priceTickForManual;
    const alignedApprovalTp = tpTick > 0
      ? alignOrderPrice(approval.takeProfit, tpTick, side === "long" ? "down" : "up")
      : approval.takeProfit;
    if (
      Number.isFinite(alignedApprovalTp) &&
      alignedApprovalTp > 0 &&
      (side === "long" ? alignedApprovalTp > actualFillPrice : alignedApprovalTp < actualFillPrice)
    ) {
      approvalTakeProfit = alignedApprovalTp;
    }
  }
  let initialTakeProfit: number | null =
    alignedManualTp !== undefined
      ? alignedManualTp
      : (approvalTakeProfit ?? positionCycleExecution?.openPlan?.targetPrice ?? scannerSizingPlan?.exits.targetPrice ?? null);
  if (!hasManualProtectionOverride && !approval && !quantExecutionContext.getStore() && !positionCycleExecution?.openPlan && !scannerSizingPlan) {
  try {
    // 中文注释：获取15m与1h K线用于 ATR 与通道估算
    const candles15m = await client.getFuturesCandles(contract, "15m", 80);
    const candles1h = await client.getFuturesCandles(contract, "1h", 80);
    const toNum = (c: any, keyIdx: number, keyObj: string) => {
      if (c && typeof c === "object" && keyObj in c) return Number.parseFloat(String(c[keyObj]));
      if (Array.isArray(c)) return Number.parseFloat(String(c[keyIdx]));
      return NaN;
    };
    const highs15 = candles15m.map((c: any) => toNum(c, 3, "h")).filter((n: number) => Number.isFinite(n));
    const lows15 = candles15m.map((c: any) => toNum(c, 4, "l")).filter((n: number) => Number.isFinite(n));
    const closes15 = candles15m.map((c: any) => toNum(c, 2, "c")).filter((n: number) => Number.isFinite(n));
    const highs1h = candles1h.map((c: any) => toNum(c, 3, "h")).filter((n: number) => Number.isFinite(n));
    const lows1h = candles1h.map((c: any) => toNum(c, 4, "l")).filter((n: number) => Number.isFinite(n));
    const closes1h = candles1h.map((c: any) => toNum(c, 2, "c")).filter((n: number) => Number.isFinite(n));
    // 中文注释：ATR14（15m）
    const calcATR = (hs: number[], ls: number[], cs: number[], period: number) => {
      const len = Math.min(hs.length, ls.length, cs.length);
      if (len < period + 1) return 0;
      let sumTR = 0;
      for (let i = len - period + 1; i < len; i++) {
        const h = hs[i];
        const l = ls[i];
        const pc = cs[i - 1];
        const tr = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
        sumTR += tr;
      }
      return sumTR / period;
    };
    const atr15 = calcATR(highs15, lows15, closes15, 14);
    // 中文注释：简单线性拟合估计1h通道中心与上下沿（并行偏移法）
    const linearFit = (vals: number[]) => {
      const n = vals.length;
      const xs = Array.from({ length: n }, (_, i) => i);
      const sumX = xs.reduce((a, b) => a + b, 0);
      const sumY = vals.reduce((a, b) => a + b, 0);
      const sumXY = xs.reduce((acc, x, i) => acc + x * vals[i], 0);
      const sumXX = xs.reduce((acc, x) => acc + x * x, 0);
      const denom = n * sumXX - sumX * sumX;
      const slope = denom !== 0 ? (n * sumXY - sumX * sumY) / denom : 0;
      const intercept = n !== 0 ? (sumY - slope * sumX) / n : 0;
      return { slope, intercept };
    };
    const center = linearFit(closes1h);
    const supportOffset = Math.min(...lows1h.map((l, i) => l - (center.slope * i + center.intercept)));
    const resistOffset = Math.max(...highs1h.map((h, i) => h - (center.slope * i + center.intercept)));
    const lastIdx = closes1h.length - 1;
    const mid = center.slope * lastIdx + center.intercept;
    const support = mid + supportOffset;
    const resist = mid + resistOffset;
    const channelWidth = Math.max(0, resist - support);
    const rrTarget = 1.5; // 中文注释：目标风险回报比（可配置）
    // 中文注释：距离计算（优先取更紧的保护：通道边与摆动点）
    const recentLow = Math.min(...lows1h.slice(-10));
    const recentHigh = Math.max(...highs1h.slice(-10));
    const slDistance = side === "long"
      ? Math.max(0.6 * atr15, Math.min(Math.abs(actualFillPrice - support), Math.abs(actualFillPrice - recentLow)))
      : Math.max(0.6 * atr15, Math.min(Math.abs(resist - actualFillPrice), Math.abs(recentHigh - actualFillPrice)));
    const tpDistance = slDistance * rrTarget;
    initialStopLoss = side === "long" ? (actualFillPrice - slDistance) : (actualFillPrice + slDistance);
    initialTakeProfit = side === "long" ? (actualFillPrice + tpDistance) : (actualFillPrice - tpDistance);
    // 中文注释：数值保护
    if (!Number.isFinite(initialStopLoss)) initialStopLoss = null;
    if (!Number.isFinite(initialTakeProfit)) initialTakeProfit = null;
  } catch {}

  }
  const quantSignal = quantExecutionContext.getStore()?.signal;
  if (quantSignal) {
    const exitPolicy = createQuantExitPolicy(quantSignal, quantContext!.config, actualFillPrice, adjustedLeverage, frozenQuantExitRisk);
    const note = JSON.parse(intentNote || "{}");
    note.multiQuant = { ...note.multiQuant, exitPolicy,ruleProfile:quantSignal.ruleProfile,ruleVersion:quantSignal.ruleVersion };
    if(quantContext!.portfolio)note.multiQuant.portfolio=quantContext!.portfolio;
    if(quantContext!.signal.selection)note.multiQuant.selection=quantContext!.signal.selection;
    intentNote = JSON.stringify(note);
    initialStopLoss = exitPolicy.stopPrice;
    initialTakeProfit = quantPlan!.targetPrice;
    strategyForProfile = `multi_quant:${quantSignal.strategy}:v${quantSignal.version}`;
  }

  // 记录开仓交易。
  // side 是持仓方向；实际执行方向为 long 买入(+size)，short 卖出(-size)。
  // 中文注释：统一映射交易所订单状态，兼容 Gate/OKX/Binance 字段差异。
      const dbStatus = toTradeDbStatus(finalInternalOrderStatus, true);
      const mergeableLogicalPosition = await findMergeableLogicalOpenPosition({
        symbol,
        side,
        riskProfile: positionProfile.riskProfile,
        timeHorizon: positionProfile.timeHorizon,
      });
      const mergedLogicalPosition = buildMergedLogicalOpenPosition({
        existing: mergeableLogicalPosition,
        fallbackPositionUid: createPositionUid({
          symbol,
          side,
          riskProfile: positionProfile.riskProfile,
          orderId: order.id?.toString() || undefined,
        }),
        fillQuantity: finalQuantity,
        fillPrice: actualFillPrice,
      });
      const positionUid = mergedLogicalPosition.positionUid;
      const logicalQuantityAfterOpen = mergedLogicalPosition.quantity;
      const logicalEntryPriceAfterOpen = mergedLogicalPosition.entryPrice || actualFillPrice;
      if (positionCycleExecution && validatedPositionCycleCandidateId && positionCycleCandidateClaimToken) {
        positionCycleExecution = { ...positionCycleExecution, phase: "filled", orderId: String(order.id), positionUid,
          fillQuantity: finalQuantity, fillPrice: actualFillPrice, logicalQuantity: logicalQuantityAfterOpen, logicalEntryPrice: logicalEntryPriceAfterOpen };
        await checkpointPositionCycleExecution(dbClient, validatedPositionCycleCandidateId, positionCycleCandidateClaimToken, positionCycleExecution);
      }
      const pooledEntrySettled = !!positionCycleExecution?.openPlan?.positionPool;
      if (pooledEntrySettled) {
        const candidate = (await dbClient.execute({ sql: "SELECT * FROM position_cycle_candidates WHERE id=?", args: [validatedPositionCycleCandidateId!] })).rows[0];
        await recoverPositionCycleOrder(dbClient, client, candidate, positionCycleExecution!);
        positionCycleCandidateLinked = true;
        fee = Number((await dbClient.execute({ sql: "SELECT fee FROM trades WHERE position_uid=? AND order_id=? AND type='open'", args: [positionUid, String(order.id)] })).rows[0].fee);
      }
      if (mergedLogicalPosition.merged) {
        logger.info(
          `同档案逻辑仓合并: ${symbol} ${side} ${positionProfile.riskProfile} ${positionUid} 数量 ${mergedLogicalPosition.previousQuantity} + ${mergedLogicalPosition.fillQuantity} => ${logicalQuantityAfterOpen}`,
        );
      }
      
      if (!pooledEntrySettled) {
      await dbClient.execute({
        sql: `INSERT INTO trades (order_id, symbol, position_uid, time_horizon, risk_profile, side, type, price, quantity, leverage, fee, timestamp, status)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          order.id?.toString() || "",
          symbol,
          positionUid,
          positionProfile.timeHorizon,
          positionProfile.riskProfile,
          side,            // 持仓方向（long/short）
          "open",
          actualFillPrice, // 使用实际成交价格
          finalQuantity,   // 使用实际成交数量
          adjustedLeverage, // 使用实际调整后的杠杆
          fee,            // 手续费
          getChinaTimeISO(),
          dbStatus,
        ],
      });
      await stampTradeAttribution(dbClient, {
        orderId: order.id?.toString() || "",
        positionUid,
        type: "open",
        orderSource: source || "llm",
        openedStrategy: source === "manual" ? "manual" : (strategyForProfile || (source === "scanner" ? "scanner" : "llm")),
      });

      // 中文注释：写入初始止损/止盈到持仓记录（订单不挂出，监控器依据价位触发）
      let slOrderId: string | undefined;
      let tpOrderId: string | undefined;
      
      //  获取持仓信息以获取 Gate.io 返回的强平价
      // Gate.io API 有延迟，需要等待并重试
      let liquidationPrice = 0;
      let gatePositionSize = 0;
      let maxRetries = 5;
      let retryCount = 0;
      
      while (retryCount < maxRetries) {
        try {
          await new Promise(resolve => setTimeout(resolve, 1000 * (retryCount + 1))); // 递增等待时间
          
          const positions = await client.getPositions(2, { forceRefresh: true });

          // 在双向持仓模式下，需要过滤掉 size=0 的记录，找到实际持仓
          const gatePosition = positions.find((p: any) => {
            const rawSize = Number.parseFloat(p.size || "0");
            const positionSide = String(p.positionSide || p.posSide || "").toLowerCase();
            const exchangeSide = positionSide === "short" || rawSize < 0 ? "short" : "long";
            return p.contract === contract && rawSize !== 0 && exchangeSide === side;
          });
          if (gatePosition) {
            gatePositionSize = Number.parseFloat(gatePosition.size || "0");
            
            if (gatePositionSize !== 0) {
              if (gatePosition.liq_price) {
                liquidationPrice = Number.parseFloat(gatePosition.liq_price);
              }
              break; // 持仓已存在，跳出循环
            }
          }
          
          retryCount++;
          
          if (retryCount >= maxRetries) {
            logger.error(`❌ 警告：Gate.io 查询显示持仓为0，但订单状态为 ${finalOrderStatus}`);
            logger.error(`订单ID: ${order.id}, 成交数量: ${actualFillSize}, 计算数量: ${finalQuantity}`);
            logger.error(`可能原因：Gate.io API 延迟或持仓需要更长时间更新`);
          }
        } catch (error) {
          logger.warn(`获取持仓失败（重试${retryCount + 1}/${maxRetries}）: ${error}`);
          retryCount++;
        }
      }
      
      // 如果未能从 Gate.io 获取强平价，使用估算公式（仅作为后备）
      if (liquidationPrice === 0) {
        liquidationPrice = side === "long" 
          ? actualFillPrice * (1 - 0.9 / adjustedLeverage)
          : actualFillPrice * (1 + 0.9 / adjustedLeverage);
        logger.warn(`使用估算强平价: ${liquidationPrice}`);
      }
        
      // 先检查是否已存在持仓
      const existingResult = await dbClient.execute({
        sql: "SELECT position_uid FROM positions WHERE position_uid = ?",
        args: [positionUid],
      });
      
      if (existingResult.rows.length > 0) {
        // 更新现有持仓
        // 中文注释：同币种加仓后原始仓位基准已变化，重置分批平仓进度，避免旧进度压制新仓位止盈。
        await dbClient.execute({
          sql: `UPDATE positions SET 
                quantity = ?, entry_price = ?, current_price = ?, liquidation_price = ?, 
                unrealized_pnl = ?, leverage = ?, side = ?, profit_target = ?, stop_loss = ?, 
                tp_order_id = ?, sl_order_id = ?, entry_order_id = ?, partial_close_percentage = 0
                WHERE position_uid = ?`,
          args: [
            logicalQuantityAfterOpen,
            logicalEntryPriceAfterOpen,
            actualFillPrice,
            liquidationPrice,
            0,
            adjustedLeverage, // 使用实际调整后的杠杆
            side,
            (initialTakeProfit ?? takeProfit) || null,
            (initialStopLoss ?? stopLoss) || null,
            tpOrderId || null,
            slOrderId || null,
            order.id?.toString() || "",
            positionUid,
          ],
        });
      } else {
        // 插入新持仓
        await dbClient.execute({
          sql: `INSERT INTO positions 
                (position_uid, exchange, exchange_position_key, symbol, quantity, entry_price, current_price, liquidation_price, unrealized_pnl,
                 leverage, side, profit_target, stop_loss, tp_order_id, sl_order_id, entry_order_id, opened_at,
                 time_horizon, risk_profile, source, opened_strategy, intent_note)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            positionUid,
            exchange,
            exchangePositionKey,
            symbol,
            logicalQuantityAfterOpen,
            logicalEntryPriceAfterOpen,
            actualFillPrice,
            liquidationPrice,
            0,
            adjustedLeverage, // 使用实际调整后的杠杆
            side,
            (initialTakeProfit ?? takeProfit) || null,
            (initialStopLoss ?? stopLoss) || null,
            tpOrderId || null,
            slOrderId || null,
            order.id?.toString() || "",
            getChinaTimeISO(),
            positionProfile.timeHorizon,
            positionProfile.riskProfile,
            source || "llm",
            strategyForProfile || null,
            intentNote || null,
          ],
        });
      }

      }

      const syncedPosition = await syncPositionRecordFromExchange({
        dbClient,
        exchangeClient: client,
        symbol,
        fallbackPrice: logicalEntryPriceAfterOpen,
        fallbackLeverage: adjustedLeverage,
        fallbackSide: side,
        positionUid,
        logicalQuantity: logicalQuantityAfterOpen,
        logicalEntryPrice: logicalEntryPriceAfterOpen,
        quantoMultiplier,
        exchange,
        riskProfile: positionProfile.riskProfile,
        timeHorizon: positionProfile.timeHorizon,
        source: source || "llm",
        openedStrategy: strategyForProfile,
        intentNote,
        entryOrderId: order.id?.toString() || "",
      }).catch((syncError: any) => {
        logger.warn(`开仓后同步交易所持仓失败: ${syncError?.message || syncError}`);
        return { status: "open" as const, quantity: finalQuantity, side };
      });
      await updatePositionActionIntent({
        dbClient,
        intentId: openPositionActionIntentId,
        status: "committed",
        orderId: order.id?.toString() || null,
      }).catch((intentError: any) => {
        // 中文注释：本地仓位已经落库，提交意图失败只影响审计状态，不能改变开仓成功语义。
        logger.warn(`记录开仓已落库意图失败: ${openPositionActionIntentId} ${intentError?.message || intentError}`);
      });
      openPositionActionIntentCommitted = true;

      const linkedPositionCycleCandidateId = pooledEntrySettled ? validatedPositionCycleCandidateId :
        await linkPositionCycleCandidateAfterOpen({
          candidateId: validatedPositionCycleCandidateId || positionCycleCandidateId,
          candidateClaimToken: positionCycleCandidateClaimToken,
          symbol,
          side,
          riskProfile: positionProfile.riskProfile,
          positionUid,
        });
      positionCycleCandidateLinked = Boolean(linkedPositionCycleCandidateId);
      // Candidate linking owns this write atomically. Do not fall back to a fresh plan if linking failed.
      const frozenTransition = positionCycleExecution?.openPlan?.transition;
      const positionCycleTransitionAuditId = positionCycleExecution
        ? linkedPositionCycleCandidateId && frozenTransition ? positionCycleTransitionId(frozenTransition, positionUid) : null
        : cycleTransitionInput ? await recordPositionCycleTransitionOpen({ ...cycleTransitionInput, targetPositionUid: positionUid }).catch((transitionError: unknown) => {
            logger.warn(`记录多周期转档审计失败: ${getErrorMessage(transitionError)}`);
            return null;
          })
        : null;

      await recordTradeReconciliation({
        dbClient,
        exchangeClient: client,
        orderId: order.id?.toString() || "",
        symbol,
        side,
        type: "open",
        exchangeOrderStatus: finalOrderStatus,
        internalOrderStatus: finalInternalOrderStatus,
        dbTradeStatus: dbStatus,
        localPositionStatus: syncedPosition.status,
        localPositionSize: syncedPosition.quantity,
        details: {
          positionUid,
          timeHorizon: positionProfile.timeHorizon,
          riskProfile: positionProfile.riskProfile,
          exchangePositionKey,
          positionCycleCandidateId: linkedPositionCycleCandidateId,
          positionCycleTransitionAuditId,
          mergedLogicalPosition: mergedLogicalPosition.merged,
          previousLogicalQuantity: mergedLogicalPosition.previousQuantity,
          logicalQuantityAfterOpen,
          fillPrice: actualFillPrice,
          fillSize: finalQuantity,
          leverage: adjustedLeverage,
          fee,
        },
      }).catch((reconcileError: any) => {
        logger.warn(`开仓后记录对账结果失败: ${reconcileError?.message || reconcileError}`);
      });
      
      const contractAmount = finalQuantity * quantoMultiplier;
      const totalValue = contractAmount * actualFillPrice;
      const finalActualMargin = totalValue / adjustedLeverage;
      if (riskSizing) updateEntrySizing(riskSizing,finalActualMargin,adjustedLeverage,"实际成交价格、数量及费用预留",actualFillPrice);
      const result = {
        success: true,
        ...(fillBudget?{fillBudget}:{}),
        orderId: order.id?.toString(),
        positionUid,
        positionCycleCandidateId: linkedPositionCycleCandidateId,
        positionCycleLinkPending: Boolean(validatedPositionCycleCandidateId && !linkedPositionCycleCandidateId),
        positionCycleTransitionAuditId,
        mergedLogicalPosition: mergedLogicalPosition.merged,
        positionCycleTransition: primaryCycleRelation && (!positionCycleExecution || linkedPositionCycleCandidateId) ? {
          relationType: primaryCycleRelation.relationType ? String(primaryCycleRelation.relationType) : null,
          sourcePositionUid: primaryCycleRelation.sourcePositionUid ? String(primaryCycleRelation.sourcePositionUid) : null,
          sourceRiskProfile: primaryCycleRelation.sourceRiskProfile ? String(primaryCycleRelation.sourceRiskProfile) : null,
          suggestedSourceReducePercent: Number.isFinite(Number(primaryCycleRelation.suggestedSourceReducePercent))
            ? Number(primaryCycleRelation.suggestedSourceReducePercent)
            : null,
        } : null,
        timeHorizon: positionProfile.timeHorizon,
        riskProfile: positionProfile.riskProfile,
        exchangePositionKey,
        symbol,
        side,
        size: finalQuantity, // 实际成交合约张数
        logicalSize: logicalQuantityAfterOpen,
        contractAmount, // 实际币的数量
        price: actualFillPrice,
        leverage: adjustedLeverage,
        requestedLeverage,
        requestedAmountUsdt,
        adjustedAmountUsdt,
        actualMargin: finalActualMargin,
        ...(riskSizing?{riskSizing}:{}),
        executionContextRequestCounts: executionContext.requestCounts,
        message: `✅ 成功开仓 ${symbol} ${side === "long" ? "做多" : "做空"} ${finalQuantity} 张 (${contractAmount.toFixed(4)} ${symbol})，成交价 ${actualFillPrice.toFixed(2)}，保证金 ${finalActualMargin.toFixed(2)} USDT，杠杆 ${adjustedLeverage}x。已写入风险档案退出条件；每个周期仍需评估主动退出。`,
      };
      void recordScannerGateEvent({
        stage: "open_position",
        gateId: "open_position_terminal",
        action: "pass",
        reasonCode: "open_position_success",
        riskFamilies: [],
        symbol,
        side,
        metadata: {
          orderId: result.orderId,
          leverage: adjustedLeverage,
          amountUsdt: adjustedAmountUsdt,
          price: actualFillPrice,
          size: finalQuantity,
          positionCycleCandidateId: linkedPositionCycleCandidateId,
          source,
          executionContextRequestCounts: executionContext.requestCounts,
        },
      });
      void recordOpenActionArbitration({
        symbol,
        side,
        source,
        positionUid,
        riskProfile: positionProfile.riskProfile,
        timeHorizon: positionProfile.timeHorizon,
        amountUsdt: adjustedAmountUsdt,
        leverage: adjustedLeverage,
        price: actualFillPrice,
        size: finalQuantity,
        orderId: result.orderId,
        intentNote,
        openedStrategy: strategyForProfile || null,
        positionCycleCandidateId: linkedPositionCycleCandidateId,
      });
      if (quantOrderIntentId) {
        const position = (await dbClient.execute({ sql: "SELECT * FROM positions WHERE position_uid=?", args: [positionUid] })).rows[0];
        if (!position) throw new Error("开仓记账缺少量化仓位凭据");
        await settleOwnedConfirmedOrder({ dbClient, exchangeClient: client, position,
          order: { id: String(order.id), type: "open", quantity: actualFillSize } });
        await updateQuantOrder(dbClient, quantOrderIntentId, "completed", String(order.id));
      } else if (manualOpenIntentId) {
        await updateQuantOrder(dbClient, manualOpenIntentId, "completed", String(order.id));
      }
      let manualNativeWarning: string | undefined;
      let manualTpOrderId: string | null = null;
      const protRes = await ensureCryptoNativeProtectionOrEmergencyClose({
        db: dbClient,
        client,
        symbol,
        side,
        positionUid,
        quantity: finalQuantity,
        haltReason: `native_stop_failed:${symbol}`,
        allowEmergencyClose: !approval && !mergedLogicalPosition.merged,
        onBeforeEmergencyClose: releaseOpenLocks,
      });
      if (!protRes.protected) {
        manualNativeWarning = protRes.error;
        if (protRes.emergencyClosed) {
          return {
            success: false,
            reasonCode: "native_stop_failed_emergency_closed",
            orderId: result.orderId,
            positionUid,
            message: `开仓后原生止损安装失败，已自动紧急平仓消除裸仓风险：${protRes.error}`,
          };
        }
      }
      if (hasManualProtectionOverride && alignedManualTp !== undefined) {
        try {
          const tpSync = await syncNativeTakeProfitForContract(dbClient, client, {
            contract: `${symbol}_USDT`,
            side,
            takeProfitPrice: alignedManualTp,
          });
          if (tpSync?.orderId) manualTpOrderId = String(tpSync.orderId);
          if (tpSync?.warning) {
            manualNativeWarning = manualNativeWarning
              ? `${manualNativeWarning}；${tpSync.warning}`
              : tpSync.warning;
          }
        } catch (tpErr: any) {
          const tpMsg = String(tpErr?.message || tpErr);
          manualNativeWarning = manualNativeWarning ? `${manualNativeWarning}；${tpMsg}` : tpMsg;
        }
      }
      if (hasManualProtectionOverride && !mergedLogicalPosition.merged) {
        Object.assign(result, {
          manualProtectionApplied: true,
          stopLoss: initialStopLoss,
          takeProfit: initialTakeProfit,
          nativeTpOrderId: manualTpOrderId,
          ...(manualNativeWarning ? { nativeWarning: manualNativeWarning } : {}),
        });
      }
      void notifyTradeOpened(result);
      if(sizingAudit) {sizingAudit.status="filled";sizingAudit.positionUid=positionUid;}
      return result;
    } catch (error: any) {
      if(sizingAudit) sizingAudit.message=getErrorMessage(error);
      if (error instanceof OrderNotSubmittedError) openOrderUncertain = false;
      if(error instanceof ConfirmedOrderRejectedError&&!openPositionActionIntentFilled) {
        try {
          await saveConfirmedOrderRejection(dbClient,error,dispatchedClientOrderId,`${symbol}_USDT`);
          openOrderUncertain=false;
        }catch(auditError){logger.error('明确拒单审计失败，继续按未知委托保护',auditError);}
      }
      const catchDurableIntentId = quantOrderIntentId || manualOpenIntentId;
      if (catchDurableIntentId) {
        const state = await dbClient.execute({ sql: "SELECT status FROM quant_order_intents WHERE client_order_id=?", args: [catchDurableIntentId] }).catch(() => null);
        if (state?.rows[0]?.status === "aborted") openOrderUncertain = false;
        else if (state && !["completed", "unfilled"].includes(String(state.rows[0]?.status))) openOrderUncertain = true;
      }
      if (openOrderUncertain || (openPositionActionIntentFilled && !openPositionActionIntentCommitted)) {
        await updatePositionActionIntent({ dbClient, intentId: openPositionActionIntentId, status: "uncertain" }).catch(e => logger.error("记录未知开仓意图失败", e));
        const activePortfolio = portfolioApproval.getStore();
        if (activePortfolio && !catchDurableIntentId) {
          // Portfolio orders are durably tracked in account_risk_reservations and reconciled
          // immediately by executePortfolio -> resolvePortfolioOrder (which latches recoverable
          // portfolio_uncertain:<id> if unresolved). Never latch legacy non-recoverable unknown_open_order:<SYM>.
          logger.warn({ symbol, reservationId: activePortfolio.id }, "组合开仓回执暂未确认，交由组合预留对账立即核验收敛");
        } else {
          const haltReason = catchDurableIntentId ? `unknown_open_order:${symbol}:${catchDurableIntentId}` : `unknown_open_order:${symbol}`;
          await latchAccountHalt(dbClient, haltReason).catch(e => logger.error("持久化未知订单熔断失败", e));
        }
      }
      const liquidityBlock = quantLiquidityBlockResult(error, openOrderUncertain || openPositionActionIntentFilled);
      if (liquidityBlock) {
        logger.info({ symbol, side, reasonCode: liquidityBlock.reasonCode }, liquidityBlock.message);
        void recordScannerGateEvent({ stage: "open_position", gateId: "open_position_terminal", action: "block",
          reasonCode: liquidityBlock.reasonCode, riskFamilies: [liquidityBlock.reasonCode==='quant_entry_estimate_rejected'?"risk_budget":
            ['quant_entry_plan_changed','quant_entry_quote_stale'].includes(liquidityBlock.reasonCode)?"system_guard":"liquidity"], symbol, side,
          metadata: { message: liquidityBlock.message, source, evidence: liquidityBlock.evidence } });
        return { ...liquidityBlock, quantOrderIntentId,entryEstimate:quantExecutionContext.getStore()?.entryEstimate ?? quantExecutionContext.getStore()?.entryPreparationEstimate };
      }
      const pendingReceipt=openOrderUncertain || (openPositionActionIntentFilled && !openPositionActionIntentCommitted);
      void notifySystemError(pendingReceipt?"开仓成交待核验":"开仓失败", error.message, { symbol, side, leverage, amountUsdt });
      void recordScannerGateEvent({
        stage: "open_position",
        gateId: "open_position_terminal",
        action: "block",
        reasonCode:pendingReceipt?"receipt_pending":error instanceof ConditionalRiskError ? error.reasonCode : "open_position_failed",
        riskFamilies: ["execution_error"],
        symbol,
        side,
        metadata: { message: error.message, source },
      });
      return {
        success: false,
        reasonCode: pendingReceipt ? "open_execution_uncertain" : error instanceof CryptoRiskReadError || error instanceof ConditionalRiskError ? error.reasonCode : "open_execution_error",
        error: error.message,
        quantOrderIntentId,
        intentId: catchDurableIntentId || openPositionActionIntentId,
        ...(openOrderUncertain || (openPositionActionIntentFilled && !openPositionActionIntentCommitted)
          ? {state:"reconciling",message:"开仓成交待核验，请勿重复提交"} : {message:`开仓失败: ${error.message}`}),
      };
    } finally {
      if (entryTiming && currentQuantContext) {
        entryTiming.finish();
        currentQuantContext.entryTiming = entryTiming.snapshot();
      }
      if(sizingAudit) {
        if(sizingAudit.status!=="filled") sizingAudit.status=openOrderUncertain || (openPositionActionIntentFilled&&!openPositionActionIntentCommitted)?"uncertain":"blocked";
        await writeEntrySizingAudit(dbClient,sizingAudit).catch(error=>logger.error("保存风险定仓审计失败",error));
      }
      if (openPositionActionIntentStarted && !openOrderUncertain && !openPositionActionIntentFilled && !openPositionActionIntentCommitted) {
        await updatePositionActionIntent({
          dbClient,
          intentId: openPositionActionIntentId,
          status: "failed",
        }).catch((intentError: any) => {
          logger.warn(`更新开仓动作意图失败: ${openPositionActionIntentId} ${intentError?.message || intentError}`);
        });
      }
      await admission?.release().catch(e=>logger.error("释放开仓预留失败",e));
      releaseOpenLocks();
      if (
        validatedPositionCycleCandidateId &&
        positionCycleCandidateClaimToken &&
        !positionCycleCandidateOrderFilled && !openOrderUncertain
      ) {
        await releasePositionCycleCandidateClaim(
          validatedPositionCycleCandidateId,
          positionCycleCandidateClaimToken,
          true,
        ).catch((releaseError: any) => {
          logger.warn(
            `释放中长周期候选开仓占用失败：${validatedPositionCycleCandidateId} ${releaseError?.message || releaseError}`,
          );
        });
      } else if (
        validatedPositionCycleCandidateId &&
        positionCycleCandidateClaimToken &&
        (positionCycleCandidateOrderFilled || openOrderUncertain) &&
        !positionCycleCandidateLinked
      ) {
        await retainPositionCycleCandidateClaim(
          validatedPositionCycleCandidateId,
          positionCycleCandidateClaimToken,
        ).catch((retainError: any) => {
          logger.warn(
            `保留中长周期候选开仓占用失败：${validatedPositionCycleCandidateId} ${retainError?.message || retainError}`,
          );
        });
        void recordScannerGateEvent({
          stage: "open_position",
          gateId: "position_cycle_candidate_link",
          action: "block",
          reasonCode: "position_cycle_candidate_link_pending",
          riskFamilies: ["system_guard"],
          symbol,
          side,
          metadata: {
            positionCycleCandidateId: validatedPositionCycleCandidateId,
            source,
          },
        });
      }
    }
  },
});

/**
 * 中文注释：仅进行开仓前的基础校验与建议，供前端“校验下单”使用
 */
export async function precheckOpenPosition(params: {
  symbol: string;
  side: "long"|"short";
  leverage: number;
  amountUsdt: number;
  riskProfile?: PositionRiskProfile;
  timeHorizon?: PositionTimeHorizon;
}) {
  const symbol = normalizeSymbol(params.symbol);
  const side = params.side;
  let leverage = params.leverage;
  let amountUsdt = params.amountUsdt;
  const client = createExchangeClient();
  const executionContext = createOpenExecutionContext();
  const contract = `${symbol}_USDT`;
  const warnings: string[] = [];
  const blockers: string[] = [];
  let suggested: { leverage?: number; amountUsdt?: number; contractAmount?: number } = {};
  try {
    const stateGuard = await runOpenPositionStateGuard(client, executionContext);
    warnings.push(...stateGuard.warnings);
    if (!stateGuard.allowed) {
      blockers.push(stateGuard.message || "开仓前持仓状态自检未通过");
      return { ok: false, warnings, blockers, suggested };
    }

    const profile = resolvePositionProfile({ riskProfile: params.riskProfile, timeHorizon: params.timeHorizon });
    const baseRisk = await preTradeRiskCheck({
      symbol,
      side,
      leverage,
      amountUsdt,
      client,
      checkAllowedSymbol: true,
      riskProfile: profile.riskProfile,
      timeHorizon: profile.timeHorizon,
      executionContext,
    });
    warnings.push(...baseRisk.warnings);
    if (!baseRisk.allowed) {
      blockers.push(baseRisk.message || "开仓前风控校验未通过");
    }
    leverage = baseRisk.adjusted.leverage;
    amountUsdt = baseRisk.adjusted.amountUsdt;
    const totalBalance = baseRisk.context.totalBalance;
    // 流动性与点差
    try {
      const bookDepth = await calculateExecutableBookDepth({ client, contract, side, depth: 5, executionContext });
      if (bookDepth.orderBook) {
        const configuredMultiplier = await getRuntimeNumber("OPEN_LIQUIDITY_DEPTH_MULTIPLIER", 5);
        const multiplier = await resolveDepthMultiplier(configuredMultiplier);
        const need = amountUsdt * leverage * Math.max(1, multiplier);
        if (bookDepth.executableDepth < need) blockers.push(`${side === "long" ? "卖盘" : "买盘"}可成交深度不足`);
        const bestBid = Number(bookDepth.bestBid || 0), bestAsk = Number(bookDepth.bestAsk || 0);
        const spread = bestBid>0 && bestAsk>0 ? Math.abs(bestAsk-bestBid)/((bestAsk+bestBid)/2)*100 : 0;
        const maxSpread = await getRuntimeNumber(
          "OPEN_MAX_SPREAD",
          Number.parseFloat(process.env.OPEN_MAX_SPREAD || "3") || 3,
        );
        if (spread > maxSpread) warnings.push(`点差较大 ${spread.toFixed(2)}%`);
      }
    } catch {}
    // 简化 Regime 判断（仅给提示，不阻断）
    try {
      const mdMod: any = await import('./marketData.js');
      let regimeRes: any = executionContext.regimeResult;
      if (!regimeRes) {
        recordOpenContextRequest(executionContext, "regime");
        regimeRes = await mdMod.getRegimeTool.execute({ symbol });
        executionContext.regimeResult = regimeRes;
      }
      const regime: string = String(regimeRes?.regime || 'chop');
      const score: number = Number(regimeRes?.score || 0);
      const threshold = await getRuntimeNumber(
        "REGIME_SCORE_THRESHOLD",
        Number.parseFloat(process.env.REGIME_SCORE_THRESHOLD || "35") || 35,
      );
      if (regime === 'chop' || score < threshold) warnings.push(`Regime=${regime} 分数${score.toFixed(1)}<${threshold}`);
    } catch {}
    // 建议：根据波动率调整杠杆与金额
    try {
      const ticker = await client.getFuturesTicker(contract);
      const price = Number.parseFloat(ticker.last || '0');
      const candles1h = await client.getFuturesCandles(contract, '1h', 24);
      let atrPct = 0;
      if (candles1h && candles1h.length > 14) {
        const trs: number[] = [];
        for (let i=1;i<candles1h.length;i++) {
          const h = Number(candles1h[i].h), l = Number(candles1h[i].l), pc = Number(candles1h[i-1].c);
          trs.push(Math.max(h-l, Math.abs(h-pc), Math.abs(l-pc)));
        }
        const atr14 = trs.slice(-14).reduce((a,b)=>a+b,0)/14;
        atrPct = price>0 ? (atr14/price)*100 : 0;
      }
      if (atrPct > 5) { suggested.leverage = Math.max(1, Math.round(leverage * 0.7)); suggested.amountUsdt = Math.max(10, amountUsdt * 0.8); }
      else if (atrPct < 2) { suggested.leverage = Math.min(RISK_PARAMS.MAX_LEVERAGE, Math.round(leverage * 1.2)); suggested.amountUsdt = Math.min(totalBalance * 0.32, amountUsdt * 1.1); }
      suggested.contractAmount = await computeContractAmount(symbol, price, suggested.leverage || leverage, suggested.amountUsdt || amountUsdt);
    } catch {}
    return { ok: blockers.length === 0, warnings, blockers, suggested, risk: baseRisk };
  } catch (e: any) {
    return { ok: false, warnings: [], blockers: [String(e?.message || e || '校验失败')], suggested: {} };
  }
}

/**
 * 中文注释：根据价格/杠杆/金额估算张数（用于前端展示与后端建议）
 */
export async function computeContractAmount(symbol: string, price: number, leverage: number, amountUsdt: number) {
  const contract = `${normalizeSymbol(symbol)}_USDT`;
  const mul = await getQuantoMultiplier(contract);
  if (mul <= 0 || price <= 0 || leverage <= 0 || amountUsdt <= 0) return 0;
  return (amountUsdt * leverage) / (mul * price);
}

/**
 * 中文注释：强行开仓（跳过策略门槛/窄带/入场窗口等，仅保留基本合法性与交易执行流程）
 */
export async function unsafeOpenPosition(params: { symbol: string; side: "long"|"short"; leverage: number; amountUsdt: number }) {
  return { success: false, reasonCode: "logical_profile_requires_open_position", message: "旧版强制开仓入口已停用，请使用 openPosition 并指定风险档案；所有增仓必须经过完整风控" };
}

/**
 * 平仓工具
 */
export async function closeUnprotectedPortfolio(id: string, uid: string, orderId: string, qty: number) {
  // Re-bind the recovery client to the database used by the normal close tool.
  const env = quantEnvironment();
  const guard = portfolioExitCheck.getStore();
  if (!guard || !executionAvailable() ||
      !(await getAccountHalt(dbClient))?.closeRequired) throw Error("emergency_scope");
  const owned = await dbClient.execute({
    sql: `SELECT 1 FROM positions p JOIN account_risk_reservations r ON p.symbol=r.symbol AND p.side=r.side
          WHERE r.id=? AND r.environment=? AND r.owner='ai' AND r.status IN ('sending','uncertain')
          AND p.position_uid=? AND p.entry_order_id=? AND p.source='llm' AND p.opened_strategy='portfolio'
          AND ABS(ABS(p.quantity)-?)<1e-9`,
    args: [id, env.id, uid, orderId, qty],
  });
  if (owned.rows.length !== 1) throw Error("emergency_ownership");
  const result = await closePositionTool.execute!({positionUid:uid, percentage:100, force:true} as any, {} as any);
  if (!result || typeof result !== "object" || !("success" in result) || result.success !== true)
    throw Error("emergency_close_pending");
}

export const closePositionTool = createTool({
  name: "closePosition",
  description: "平仓 - 关闭指定币种的持仓",
  parameters: z.object({
    // 中文注释：运行时符号校验（支持动态新币种平仓）
    symbol: z.string().transform((s) => s ? normalizeSymbol(s) : undefined).optional().describe("币种代码"),
    side: z.enum(["long", "short"]).optional().describe("无本地仓位时指定交易所持仓方向"),
    percentage: z.number().min(1).max(100).optional().describe("平仓百分比（1-100）"),
    closePercent: z.number().min(1).max(100).optional().describe("兼容旧提示词的平仓百分比，请优先使用 percentage"),
    positionUid: z.string().min(1).optional().describe("逻辑仓位ID；传入后只平这一条逻辑仓位"),
    force: z.boolean().optional().describe("是否强制执行，绕过最小持仓时间等保护（紧急止损场景）"),
  }),
  execute: async ({ symbol: inputSymbol, percentage, closePercent, positionUid, force, side: requestedSide }) => {
    // 中文注释：直接调用 execute 时不一定经过 zod transform，这里再规范化一次，避免 BTCUSDT/OKX instId 拼出错误合约名。
    const requestedSymbol = inputSymbol ? normalizeSymbol(inputSymbol) : undefined;
    const closePercentage = percentage ?? closePercent ?? 100;
    let releaseExecution: (() => void) | null = null;
    let closeOrderUncertain = false;
    let closeExecutionSymbol = requestedSymbol;
    let closeAccountingPending = false;
    let quantCloseIntentId: string | undefined;
    let fullExitRequest: PositionExitRequest | undefined;
    let closeDbClient: ReturnType<typeof createClient> | undefined;
    
    try {
      //  参数验证
      if (!Number.isFinite(closePercentage) || closePercentage <= 0 || closePercentage > 100) {
        return {
          success: false,
          message: `无效的平仓百分比: ${closePercentage}（必须在1-100之间）`,
        };
      }
      if (!requestedSymbol && !positionUid) {
        return {
          success: false,
          message: "平仓必须提供 symbol 或 positionUid；多逻辑仓位场景建议优先提供 positionUid",
        };
      }

      closeDbClient = createClient({
        url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
      });
      if(await staleDecision(closeDbClient))return {success:false,reasonCode:"decision_changed",message:"决策权限已失效"};
      const dispatchExecutionBlock=await dispatchExecutionGuard(closeDbClient);
      if(dispatchExecutionBlock)return {success:false,reasonCode:'dispatch_expired',message:dispatchExecutionBlock};
      const symbolLookup = positionUid ? await closeDbClient.execute({ sql: "SELECT * FROM positions WHERE position_uid = ?", args: [positionUid] }) : null;
      const executionSymbol = String(symbolLookup?.rows[0]?.symbol || requestedSymbol || "");
      if (!executionSymbol) return { success: false, message: "找不到目标仓位" };
      closeExecutionSymbol = executionSymbol;
      const previousHalt = await getAccountHalt(closeDbClient);
      const tokenized = await readTokenizedStockExecutionOwnership(closeDbClient, quantEnvironment().id);
      const tokenizedPositions = tokenized.positions.filter(position => position.symbol === executionSymbol && (!requestedSide || position.side === requestedSide));
      if (tokenizedPositions.length || tokenized.pending.some(order => order.symbol === executionSymbol)) {
        if (positionUid || !requestedSide || tokenizedPositions.length !== 1 || tokenized.pending.some(order => order.symbol === executionSymbol))
          return { success: false, reasonCode: "tokenized_execution_owner", message: "目标由美股代币合约流程管理，请核对方向和未完委托" };
        const { executeTokenizedStockContractClose } = await import("../../services/tokenizedStockContractTradingService");
        return executeTokenizedStockContractClose({ positionId: tokenizedPositions[0].positionId, percent: closePercentage,
          source: tradeExitContext.getStore()?.source || "tool" });
      }
      const validationContext = tradeExitContext.getStore();
      const validationProfit = validationContext?.reason === VALIDATION_PROFIT_EXIT_REASON;
      releaseExecution = tryAcquireTradeExecution(executionSymbol, false);
      if (!releaseExecution) {
        if (!getDecisionExecutionState() && tradeExitContext.getStore()?.source!=="unified_position_review" &&
            !validationProfit && !previousHalt?.closeRequired && force && closePercentage===100) {
          const busyRows = symbolLookup?.rows ?? (await closeDbClient.execute({sql:"SELECT * FROM positions WHERE symbol=? AND ABS(CAST(quantity AS REAL))>0",args:[executionSymbol]})).rows;
          const matches = busyRows.filter(row => (!requestedSide || row.side===requestedSide) && (!requestedSymbol || normalizeSymbol(String(row.symbol))===requestedSymbol));
          const busyPosition = matches.length===1 ? matches[0] : undefined;
          const busyDispatchBlock=dispatchPositionGuard(busyPosition);
          if(busyDispatchBlock)return {success:false,reasonCode:'review_position_changed',message:busyDispatchBlock};
          const reviewedBasis = tradeExitContext.getStore()?.positionBasis;
          if (reviewedBasis && !matchesPositionExitBasis(reviewedBasis,busyPosition))
            return {success:false,reasonCode:"exit_position_changed",message:"退出判断后的仓位已变化，等待基于当前仓位重新复核"};
          if (busyPosition && (String(busyPosition.opened_strategy||"").startsWith("multi_quant:") || await findPositionCycleOwner(closeDbClient,busyPosition)))
            fullExitRequest = await requestPositionExit(closeDbClient,busyPosition,tradeExitContext.getStore()||{source:"tool",reason:"requested_close"});
        }
        return { success: false, reasonCode: "execution_busy", fullExitPending: !!fullExitRequest,
          message: fullExitRequest ? "该币种交易正在执行；全平请求已保存，当前订单核对后继续" : "该币种交易正在执行" };
      }
      const logicalPositionResult = await closeDbClient.execute({
        sql: positionUid
          ? "SELECT * FROM positions WHERE position_uid = ? LIMIT 1"
          : "SELECT * FROM positions WHERE symbol = ? AND ABS(CAST(quantity AS REAL)) > 0 ORDER BY opened_at ASC, id ASC",
        args: positionUid ? [positionUid] : [requestedSymbol || ""],
      });
      const logicalPositions = ((logicalPositionResult.rows || []) as any[]).filter(row => !requestedSide || row.side === requestedSide);
      if (!positionUid && logicalPositions.length > 1) {
        return {
          success: false,
          reasonCode: "ambiguous_position",
          message: `${requestedSymbol} 当前存在 ${logicalPositions.length} 条逻辑仓位，请传 positionUid 精确平仓，避免误平长期/短期单`,
          candidates: logicalPositions.map((row) => ({
            positionUid: row.position_uid,
            symbol: row.symbol,
            side: row.side,
            quantity: Number.parseFloat(String(row.quantity || "0")),
            riskProfile: row.risk_profile || "medium_term",
            timeHorizon: row.time_horizon || "medium_term",
            openedAt: row.opened_at,
          })),
        };
      }
      const targetPosition = logicalPositions[0] as any | undefined;
      const dispatchBlock=dispatchPositionGuard(targetPosition);
      if(dispatchBlock)return {success:false,reasonCode:'review_position_changed',message:dispatchBlock};
      // 中文注释：AI 决策上下文或统一 AI 复核严禁主动平掉 15m/4H 量化引擎托管仓位；
      // 仅允许只读感知总敞口与仓位方向。系统级止损监控、账户熔断强平与人工平仓不受此限。
      const exitSource = tradeExitContext.getStore()?.source;
      const isAiManagedCloseAttempt = (Boolean(getDecisionExecutionState()) && !exitSource) || exitSource === "unified_position_review";
      if (isAiManagedCloseAttempt && targetPosition && isQuantManagedPosition(targetPosition)) {
        const ownerTag = getQuantPositionOwnerTag(targetPosition);
        return {
          success: false,
          reasonCode: "quant_position_protected",
          message: `${targetPosition.symbol} 仓位（${targetPosition.position_uid}）属于【${ownerTag}】，由量化引擎独立风控与退出，AI 循环仅可只读参考，禁止平仓`,
        };
      }
      if(isAiManagedCloseAttempt){
        const scope=getDecisionExecutionState();
        if(!targetPosition||!positionUid||scope?.scannerAlertReadOnly||scope?.inventoryMismatch||
           !["llm","scanner"].includes(String(targetPosition.source))||
           !(await closeDbClient.execute({sql:"SELECT 1 FROM trades WHERE position_uid=? AND order_id=? AND symbol=? AND side=? AND type='open' AND status='filled' LIMIT 1",args:[positionUid,targetPosition.entry_order_id,targetPosition.symbol,targetPosition.side]})).rows.length)
          return {success:false,reasonCode:"ai_position_unverified",message:"AI 平仓需指定已核验归属的持仓 UID"};
      }
      // The trade execution lock is held: a reduction while AI was reviewing invalidates its old basis.
      // Check before persisting any full-exit authorization or preparing an exchange order.
      const reviewedBasis = tradeExitContext.getStore()?.positionBasis;
      if (reviewedBasis && !matchesPositionExitBasis(reviewedBasis, targetPosition)) {
        return {success:false,reasonCode:"exit_position_changed",message:"退出判断后的仓位已变化，等待基于当前仓位重新复核"};
      }
      if (positionUid && !targetPosition) return { success: false, message: "指定逻辑仓不存在，禁止回退到交易所全仓" };
      if (targetPosition && requestedSymbol && normalizeSymbol(String(targetPosition.symbol)) !== requestedSymbol) return { success: false, message: "symbol 与 positionUid 不匹配" };
      const cycleCloseOwner = targetPosition && !String(targetPosition.opened_strategy || "").startsWith("multi_quant:")
        ? await findPositionCycleOwner(closeDbClient, targetPosition) : undefined;
      const ownedExit = cycleCloseOwner || String(targetPosition?.opened_strategy || "").startsWith("multi_quant:");
      const priorExit = ownedExit ? (await pendingPositionExits(closeDbClient)).find(request => request.position_uid === targetPosition.position_uid) : undefined;
      const priorExitContext = priorExit && JSON.parse(priorExit.context_json);
      if (validationProfit && !(typeof validationContext.submitBefore === "number" && Number.isFinite(validationContext.submitBefore) && Date.now() < validationContext.submitBefore))
        return { success: false, reasonCode: "validation_exit_quote_expired", message: "验证单净利盘口已过期，等待重新核验" };
      if (validationProfit && (!reviewedBasis || !ownedExit || closePercentage !== 100 ||
          previousHalt?.closeRequired || (priorExit && priorExitContext.reason !== VALIDATION_PROFIT_EXIT_REASON)))
        return { success: false, reasonCode: "validation_exit_superseded", message: "验证单净利退出缺少全量仓位凭据或已有优先退出" };
      const reductionRequestId=tradeExitContext.getStore()?.reductionRequestId;
      if(reductionRequestId && (priorExit || closePercentage===100))
        return {success:false,reasonCode:"reduction_superseded",message:"已有全平授权或减仓参数越界，禁止扩大减仓授权"};
      const authorizedReduction=reductionRequestId ? await authorizedReductionQuantity(closeDbClient,reductionRequestId,targetPosition) : undefined;
      if (!validationProfit && !previousHalt?.closeRequired && ownedExit && (priorExit || (force && closePercentage === 100))) {
        fullExitRequest = await requestPositionExit(closeDbClient, targetPosition, tradeExitContext.getStore() || {source:"tool",reason:"requested_close"});
      }
      const closeHaltScope = previousHalt?.reason.match(/^(?:unknown_close_order|close_accounting_failed):([^:]+)(?::(q[0-9a-f]{24}))?$/);
      let blockedSymbol: string | undefined;
      let closedOrderResolved = false;
      if (closeHaltScope?.[2]) {
        const rows = await closeDbClient.execute({ sql: "SELECT symbol,status FROM quant_order_intents WHERE client_order_id=?", args: [closeHaltScope[2]] });
        if (rows.rows[0]?.symbol) blockedSymbol = String(rows.rows[0].symbol);
        closedOrderResolved = ["completed", "unfilled", "aborted"].includes(String(rows.rows[0]?.status));
      } else if (closeHaltScope) {
        const rows = await closeDbClient.execute({ sql: "SELECT DISTINCT symbol FROM positions WHERE symbol=? OR position_uid=?", args: [closeHaltScope[1], closeHaltScope[1]] });
        if (rows.rows.length === 1) blockedSymbol = String(rows.rows[0].symbol);
      }
      if (closeHaltScope && previousHalt && !previousHalt.closeRequired && !closedOrderResolved && (!blockedSymbol || blockedSymbol === executionSymbol) &&
          !(fullExitRequest && await reconciledCloseHalt(closeDbClient, previousHalt.reason, fullExitRequest)) &&
          !(cycleCloseOwner && await reconciledPositionCycleCloseHalt(closeDbClient, previousHalt.reason, targetPosition, String(cycleCloseOwner.candidate.id))) &&
          !(targetPosition && await reconciledPositionPoolCloseHalt(closeDbClient, previousHalt.reason, targetPosition))) {
        return { success: false, reasonCode: "close_reconciliation_required", message: "存在未确认平仓订单，核对成交后再操作；原生灾难止损仍保留" };
      }

      const targetSide = targetPosition
        ? (String(targetPosition.side || "").toLowerCase() === "short" ? "short" : "long")
        : requestedSide;
      const symbol = requestedSymbol || (targetPosition?.symbol ? normalizeSymbol(String(targetPosition.symbol)) : "");
      if (!symbol) {
        return {
          success: false,
          message: positionUid
            ? `未找到 positionUid=${positionUid} 对应的逻辑仓位，无法平仓`
            : "未找到可平仓的逻辑仓位",
        };
      }
      const client = createExchangeClient();
      const contract = `${symbol}_USDT`;
      prepareExecutionCostQuote(client,contract,{lifecycle:'close',emergency:force === true});
      
      const { positions: allPositions } = await readReductionPositions(client);
      const activeLegs = allPositions.filter((position: any) => {
        const size = Number.parseFloat(String(position.size ?? ""));
        return position.contract === contract && Number.isFinite(size) && size !== 0;
      });
      if (!positionUid && !requestedSide && new Set(activeLegs.map(getExchangePositionSide)).size > 1) {
        return { success: false, reasonCode: "ambiguous_position", message: `${symbol} 存在双向仓位，请指定 side 或 positionUid` };
      }
      const gatePosition = activeLegs.find((position: any) => !targetSide || getExchangePositionSide(position) === targetSide);
      
      if (!gatePosition) {
        return {
          success: false,
          message: `没有找到 ${symbol} 的持仓`,
        };
      }
      
      // 🔒 防止同周期内平仓保护：检查持仓开仓时间，防止刚开仓就立即平仓
      // 从数据库获取持仓信息以检查开仓时间
      const dbClient = closeDbClient;
      const emergencyQuantClose = Boolean(force && closePercentage === 100 && (await getAccountHalt(dbClient))?.closeRequired);
      if (validationProfit && emergencyQuantClose)
        return { success: false, reasonCode: "validation_exit_superseded", message: "账户清仓保护优先执行" };
      if ((await pendingQuantOrders(dbClient, symbol)).length && !emergencyQuantClose)
        return { success: false, reasonCode: "quant_order_pending", message: "该币种有待核对量化订单，先恢复成交状态再平仓" };
      
      const dbPositionResult = await dbClient.execute({
        sql: positionUid
          ? `SELECT opened_at, partial_close_percentage FROM positions WHERE position_uid = ? LIMIT 1`
          : `SELECT opened_at, partial_close_percentage
             FROM positions
             WHERE symbol = ? AND ABS(CAST(quantity AS REAL)) > 0
             ORDER BY opened_at ASC, id ASC
             LIMIT 1`,
        args: positionUid ? [positionUid] : [symbol],
      });
      const dbPositionRow = targetPosition || dbPositionResult.rows[0] as any | undefined;
      const partialClosePercentBefore = clampCloseProgress(
        Number.parseFloat(String(dbPositionRow?.partial_close_percentage ?? "0")),
      );
      
      if (!force && dbPositionResult.rows.length > 0) {
        const openedAt = dbPositionRow.opened_at as string;
        const openedTime = new Date(openedAt).getTime();
        const now = Date.now();
        const holdingMinutes = (now - openedTime) / (1000 * 60);
        
        // 内部监控来源使用与监控器相同的档案、运行时及币种覆盖，不能从工具参数豁免等待。
        const exitContext = tradeExitContext.getStore();
        const isPartialProfit = exitContext?.source === "partial_profit_monitor" && exitContext.reason === "partial_profit";
        let minHoldingMinutes: number;
        if (isPartialProfit) {
          const { getStrategyParams, getTradingStrategy } = await import("../../agents/tradingAgent.js");
          const params = await getEffectiveProtectionParams(
            applyPositionProfileToParams(getStrategyParams(getTradingStrategy()), normalizePositionRiskProfile(targetPosition?.risk_profile)), symbol);
          minHoldingMinutes = getMinHoldMs(params, "partialProfit") / 60000;
        } else {
          const intervalMinutes = await getRuntimeNumber("TRADING_INTERVAL_MINUTES", Number.parseFloat(process.env.TRADING_INTERVAL_MINUTES || "20"));
          minHoldingMinutes = intervalMinutes / 2;
        }
        if (!Number.isFinite(holdingMinutes) || !Number.isFinite(minHoldingMinutes) || minHoldingMinutes < 0) {
          return { success: false, reasonCode: "invalid_holding_time", message: `拒绝平仓 ${symbol}：持仓时间或最小持仓配置无效` };
        }
        
        // 如果持仓时间少于最小持仓时间，拒绝平仓
        if (holdingMinutes < minHoldingMinutes) {
          return {
            success: false,
            reasonCode: "minimum_holding_time",
            holdingMinutes,
            minHoldingMinutes,
            message: `拒绝平仓 ${symbol}：持仓时间仅 ${holdingMinutes.toFixed(1)} 分钟，少于最小持仓时间 ${minHoldingMinutes.toFixed(1)} 分钟。${isPartialProfit ? "请等待分批止盈最小持仓时间后重新评估。" : "请等待至少半个交易周期后再评估平仓。"}`,
          };
        }
        
        logger.info(`${symbol} 持仓时间: ${holdingMinutes.toFixed(1)} 分钟，通过最小持仓时间检查`);
      }
      
      if (!validationProfit && !previousHalt?.closeRequired && !fullExitRequest && closePercentage === 100 && (cycleCloseOwner || String(targetPosition?.opened_strategy || "").startsWith("multi_quant:"))) {
        fullExitRequest = await requestPositionExit(dbClient, targetPosition, tradeExitContext.getStore() || {source:"tool",reason:"requested_close"});
      }
      // 从 Gate.io 获取实时数据
      const gateSize = Number.parseFloat(gatePosition.size || "0");
      const side = targetSide || getExchangePositionSide(gatePosition);
      const exchangeQuantity = Math.abs(gateSize);
      const logicalQuantity = targetPosition ? Math.abs(Number.parseFloat(String(targetPosition.quantity || "0"))) : exchangeQuantity;
      const quantity = Math.min(exchangeQuantity, logicalQuantity);
      if(authorizedReduction!==undefined && quantity!==logicalQuantity)
        throw new OrderNotSubmittedError("结构减仓前交易所数量与逻辑仓不一致，必须先核对实际成交");
      let entryPrice = targetPosition?.entry_price ? Number.parseFloat(String(targetPosition.entry_price)) : Number.parseFloat(gatePosition.entryPrice || "0");
      let currentPrice = Number.parseFloat(gatePosition.markPrice || "0");
      const leverage = Number.parseInt(gatePosition.leverage || "1");
      
      //  如果价格为0，获取实时行情作为后备
      if (currentPrice === 0 || entryPrice === 0) {
        const ticker = await client.getFuturesTicker(contract);
        if (currentPrice === 0) {
          currentPrice = Number.parseFloat(ticker.markPrice || ticker.last || "0");
          logger.warn(`持仓标记价格为0，使用行情价格: ${currentPrice}`);
        }
        if (entryPrice === 0) {
          entryPrice = currentPrice; // 如果开仓价为0，使用当前价格
          logger.warn(`持仓开仓价为0，使用当前价格: ${entryPrice}`);
        }
      }
      
      // 获取合约信息以确定数量精度
      const contractInfo = await client.getContractInfo(contract);
      const closeRules = readContractQuantityRules(contractInfo, validationProfit ? "limit" : "market");
      const { min: minSize, step: lotSize, max: maxSize } = closeRules;
      const closeSizePlan = calculateCloseSizePlan({ quantity, percentage: closePercentage, lotSize, minSize, maxSize,
        ...(authorizedReduction!==undefined?{maxAuthorizedClose:authorizedReduction}:{}) });
      const closeSize = closeSizePlan.closeSize;
      if (validationProfit && (!closeSizePlan.isFullClose || !matchesExitQuantity(closeSize, logicalQuantity) || closeSize < minSize || closeSize < lotSize))
        return { success: false, reasonCode: "validation_exit_quantity_changed", message: "验证单无法按原全量数量限价平仓，等待重新核验" };
      if (closeSize < lotSize && logicalQuantity < exchangeQuantity) {
        throw new OrderNotSubmittedError("逻辑仓尾量低于步长，禁止回退到整个交易所持仓的全平接口");
      }
      if (closeSizePlan.reason === "avoid_dust_position" && closePercentage < 100) {
        logger.warn(`${symbol} 部分平仓会留下不可交易尾仓，自动切换为全平（quantity=${quantity}, percentage=${closePercentage}, minSize=${minSize}, lotSize=${lotSize}）`);
      }
      
      // 验证平仓数量有效性
      if (closeSize === 0 || !Number.isFinite(closeSize)) {
        return {
          success: false,
          message: `平仓数量无效: closeSize=${closeSize}, quantity=${quantity}, percentage=${closePercentage}`,
        };
      }
      
      const size = side === "long" ? -closeSize : closeSize;
      
      //  获取合约乘数用于计算盈亏和手续费
      const quantoMultiplier = closeRules.multiplier;
      
      // 🔥 不再依赖Gate.io返回的unrealisedPnl，始终手动计算毛盈亏
      // 手动计算盈亏公式：
      // 对于做多：(currentPrice - entryPrice) * quantity * quantoMultiplier
      // 对于做空：(entryPrice - currentPrice) * quantity * quantoMultiplier
      const priceChange = side === "long" 
        ? (currentPrice - entryPrice) 
        : (entryPrice - currentPrice);
      
      const grossPnl = priceChange * closeSize * quantoMultiplier;
      
      logger.info(`预估盈亏: ${grossPnl >= 0 ? '+' : ''}${grossPnl.toFixed(2)} USDT (价格变动: ${priceChange.toFixed(4)})`);
      
      logger.info(`平仓 ${symbol} ${side === "long" ? "做多" : "做空"} ${closeSize}张 (入场: ${entryPrice.toFixed(2)}, 当前: ${currentPrice.toFixed(2)})`);
      
      const closeRequest = {
        contract,
        size,
        // A net-profit quote authorizes only an immediate fill at its profit limit.
        ...(validationProfit ? { price: validationContext.validationLimitPrice, tif: "fok" } : { price: 0 }),
        reduceOnly: true,
      };
      // Bind before transport so recovery can follow the durable order even after a process crash.
      let exitLinked = false;
      const recheckDispatchClose=async()=>{
        const cycle = tradeExitContext.getStore()?.metadata?.cycle;
        if (!exitLinked && portfolioExitCheck.getStore() && typeof cycle === "string") {
          const linked = await closeDbClient!.execute({
            sql: `UPDATE ai_portfolio_actions SET intent_id=? WHERE cycle_id=? AND target=?
              AND action IN ('reduce','close') AND status='submitting' AND intent_id IS NULL`,
            args: [quantCloseIntentId!,cycle,"position:"+targetPosition?.position_uid],
          });
          if (linked.rowsAffected !== 1) throw new OrderNotSubmittedError("portfolio_exit_link_failed");
          exitLinked = true;
        }
        if(await staleDecision(closeDbClient!))throw new OrderNotSubmittedError("decision_changed");
        await portfolioExitCheck.getStore()?.();
        await recheckOwnedClose(positionUid,size);
        if(!dispatchContext.getStore())return;
        const block=await dispatchExecutionGuard(closeDbClient!);
        if(block)throw new OrderNotSubmittedError(block);
        const current=(await closeDbClient!.execute({sql:'SELECT * FROM positions WHERE position_uid=?',args:[String(targetPosition?.position_uid||'')]})).rows[0];
        const stale=dispatchPositionGuard(current);if(stale)throw new OrderNotSubmittedError(stale);
      };
      // Emergency account reductions retain their existing path even when historical pool proof is unavailable.
      const positionPool = targetPosition && !emergencyQuantClose ? await freezePositionPoolClose(dbClient, client, targetPosition) : undefined;
      let emergencyPool;
      if (targetPosition && emergencyQuantClose) {
        try { emergencyPool = await captureEmergencyPool(dbClient,targetPosition,gatePosition,quantoMultiplier); }
        catch (error) { logger.warn(`应急共享仓快照未能保留，继续降险并等待成交核对: ${String(error)}`); }
      }
      let legacyClose: LegacyClosePlan | undefined;
      if (cycleCloseOwner || positionPool || emergencyPool || String(targetPosition?.opened_strategy || "").startsWith("multi_quant:")) {
        const note = cycleCloseOwner ? { execution: cycleCloseOwner.environment.network, environment: cycleCloseOwner.environment }
          : positionPool ? { execution: positionPool.environment.network, environment: positionPool.environment }
          : emergencyPool ? { execution: emergencyPool.environment.network, environment: emergencyPool.environment }
          : JSON.parse(String(targetPosition.intent_note)).multiQuant;
        quantCloseIntentId = await prepareQuantOrder(dbClient, { symbol, action: "close", execution: note.execution || "testnet",
          environmentId: note.environment?.id, request: closeRequest, context: { position: { ...targetPosition }, emergency: emergencyQuantClose,
            closeSizePlan, positionPool, emergencyPool, fullExitPositionUid: fullExitRequest?.position_uid, positionCycleCandidateId: cycleCloseOwner ? String(cycleCloseOwner.candidate.id) : undefined,
            exitContext: emergencyQuantClose ? { source: "account_protection", reason: previousHalt?.reason || "account_hard_close" }
              : fullExitRequest ? JSON.parse(fullExitRequest.context_json) : tradeExitContext.getStore() || { source: "tool", reason: "requested_close" } } });
      } else {
        const env = quantEnvironment();
        legacyClose = { side, quantity, entryPrice, leverage, multiplier: quantoMultiplier,
          partialClosedPercent: partialClosePercentBefore };
        quantCloseIntentId = await prepareQuantOrder(dbClient, { symbol, action: "close", execution: env.network,
          environmentId: env.id, request: closeRequest,
          context: { position: targetPosition && { ...targetPosition }, legacyClose, emergency: emergencyQuantClose,
            exitContext: tradeExitContext.getStore()?.metadata?.stage === "midterm_4h_tp1_2r" ? tradeExitContext.getStore() : undefined } });
      }
      closeOrderUncertain = true;
      // A protective order may win during journal preparation. Only a fresh, valid
      // flat snapshot can suppress an exit. A read failure must not disable reduce-only.
      if(targetPosition && !emergencyQuantClose){
        const fresh=await readReductionPositions(client).then(({ positions: rows })=>{
          validateExchangePositions(rows);
          return rows;
        }).catch(()=>null);
        const normalizedContract = contract.toUpperCase().replace(/[_-]/g, "");
        if(fresh && fresh.every(p=>Number(p.size)===0 || (p.contract && String(p.contract).toUpperCase().replace(/[_-]/g, "")!==normalizedContract))){
          await updateQuantOrder(dbClient,quantCloseIntentId,"uncertain",undefined,"flat_before_local_stop");
          throw Error("交易所已空仓，未重复发送平仓委托，等待原生回执核验");
        }
      }
      let order;
      try {
        order = await withExecutionCostContext({ lifecycle: "close", emergency: force === true || emergencyQuantClose },
          () => submitQuantOrder(dbClient, client, quantCloseIntentId!, recheckDispatchClose));
      } catch (error) {
        if (error instanceof OrderNotSubmittedError) closeOrderUncertain = false;
        throw error;
      }
      
      //  等待并验证订单状态（带重试）
      await new Promise(resolve => setTimeout(resolve, 500));
      
      if (!order.id) throw new Error("平仓订单未返回 ID，成交状态待核对");
      const confirmedClose = await confirmQuantOrder(
        dbClient,
        client,
        quantCloseIntentId,
        legacyClose ? 0 : currentPrice,
        { maxAttempts: 10, retryDelayMs: 600 },
      );
      closeOrderUncertain = false;
      if (confirmedClose.filledSize <= 0) {
        if (quantCloseIntentId) await updateQuantOrder(dbClient, quantCloseIntentId, "unfilled", String(order.id));
        return { success: false, reasonCode: "close_unfilled", message: "平仓订单零成交，保留原持仓等待重试" };
      }
      closeAccountingPending = true;
      if (quantCloseIntentId) await updateQuantOrder(dbClient, quantCloseIntentId, "accounting", String(order.id));
      const finalOrderStatus = confirmedClose.status;
      const finalInternalOrderStatus = confirmedClose.internalStatus;
      const actualCloseSize = confirmedClose.filledSize;
      const ownedSettlement = !legacyClose ? await settleOwnedConfirmedOrder({ dbClient, exchangeClient: client, position: targetPosition,
        order: { id: String(order.id), type: "close", quantity: actualCloseSize } }) : undefined;
      const actualExitPrice = ownedSettlement?.price ?? confirmedClose.fillPrice;
      // An existing OKX liquidation must settle even if the account snapshot is ambiguous.
      // The balance here is only used in the receipt. Leave ordinary reconciliation guards intact,
      // while allowing pure transient read outages (ExchangeReadUnavailableError) not to derail settlement.
      const account = emergencyQuantClose && getExchangeType() === "okx"
        ? null
        : await client.getFuturesAccount().catch((err) => {
            if (err instanceof ExchangeReadUnavailableError) return null;
            throw err;
          });
      const totalBalance = account?.total == null ? null
        : Number.parseFloat(account.total) + Number.parseFloat(account.unrealisedPnl || "0");
      const legacyIntent = legacyClose ? (await pendingQuantOrders(dbClient, symbol)).find(intent => intent.client_order_id === quantCloseIntentId) : undefined;
      if (legacyClose && !legacyIntent) throw new Error("旧路径减仓记账日志缺失");
      const legacySettlement = legacyIntent ? await settleLegacyClose(dbClient, client, legacyIntent, {
        id: String(order.id), quantity: actualCloseSize, price: actualExitPrice, status: finalInternalOrderStatus,
      }) : undefined;
      if (legacySettlement) closeAccountingPending = false;
      const takerRate = ownedSettlement || legacySettlement ? 0 : await getTakerFeeRate(client, contract);
      const totalFee = ownedSettlement?.fee ?? legacySettlement?.fee ??
        calculateRoundTripFee({ entryPrice, exitPrice: actualExitPrice, quantity: actualCloseSize, quantoMultiplier, takerRate });
      const actualPriceChange = side === "long" ? actualExitPrice - entryPrice : entryPrice - actualExitPrice;
      const pnl = ownedSettlement?.pnl ?? legacySettlement?.pnl ?? (actualPriceChange * actualCloseSize * quantoMultiplier - totalFee);
      logger.info(`平仓成交: ${actualCloseSize}张 @ ${actualExitPrice}，净盈亏 ${pnl.toFixed(4)} USDT，${ownedSettlement || legacySettlement?.actualFees ? "实际" : "估算"}双边手续费 ${totalFee.toFixed(4)} USDT`);
      if (currentPrice > 0 && Math.abs(actualExitPrice - currentPrice) / currentPrice > 0.03) {
        logger.warn(`平仓成交价偏离超过3%: ${currentPrice} → ${actualExitPrice}`);
      }

      // 记录平仓交易
      // side: 原持仓方向（long/short）
      // 实际执行方向: long平仓=卖出, short平仓=买入
      // pnl: 净盈亏（已扣除手续费）
      // fee: 总手续费（开仓+平仓）
      // 中文注释：统一映射交易所订单状态，兼容 Gate/OKX/Binance 字段差异。
      const dbStatus = toTradeDbStatus(finalInternalOrderStatus, true);
      
      if (!ownedSettlement && !legacySettlement) {
        await dbClient.execute({
          sql: `INSERT INTO trades (order_id, symbol, position_uid, time_horizon, risk_profile, side, type, price, quantity, leverage, pnl, fee, timestamp, status)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            order.id?.toString() || "",
            symbol,
            targetPosition?.position_uid || positionUid || null,
            targetPosition?.time_horizon || "medium_term",
            targetPosition?.risk_profile || "medium_term",
            side,             // 原持仓方向（便于统计某个币种的多空盈亏）
            "close",
            actualExitPrice,   // 使用实际成交价格
            actualCloseSize,   // 使用实际成交数量
            leverage,
            pnl,              // 净盈亏（已扣除手续费）
            totalFee,         // 总手续费（开仓+平仓）
            getChinaTimeISO(),
            dbStatus,
          ],
        });
        const activeExitCtx = tradeExitContext.getStore();
        await stampTradeAttribution(dbClient, {
          orderId: order.id?.toString() || "",
          positionUid: targetPosition?.position_uid || positionUid || null,
          type: "close",
          orderSource: activeExitCtx?.source || targetPosition?.source || null,
          openedStrategy: targetPosition?.opened_strategy ? String(targetPosition.opened_strategy) : null,
        });
      }

      // 原生止损/止盈单清理由下方 ensureNativeProtection / syncNativeTakeProfitForContract 统一负责。
      // 残仓由下一轮风控通过完整下单、成交确认和记账流程重试。
      const remainingLogicalQuantity = Math.max(0, subtractOrderQuantity(quantity, actualCloseSize));
      const completedSettlement = ownedSettlement ?? legacySettlement;
      const syncedPosition = completedSettlement ? { status: completedSettlement.remaining > 0 ? "open" as const : "closed" as const,
        quantity: completedSettlement.remaining, side } : targetPosition
        ? await (async () => {
            if (remainingLogicalQuantity <= 0) {
              await dbClient.execute({
                sql: "DELETE FROM positions WHERE position_uid = ?",
                args: [String(targetPosition.position_uid)],
              });
              return { status: "closed" as const, quantity: 0 };
            }
            await dbClient.execute({
              sql: `UPDATE positions
                    SET quantity = ?, current_price = ?, unrealized_pnl = ?
                    WHERE position_uid = ?`,
              args: [
                remainingLogicalQuantity,
                actualExitPrice || currentPrice,
                targetPosition.unrealized_pnl ? Number(targetPosition.unrealized_pnl) * (remainingLogicalQuantity / quantity) : 0,
                String(targetPosition.position_uid),
              ],
            });
            return { status: "open" as const, quantity: remainingLogicalQuantity, side: side as "long" | "short" };
          })()
        : await syncPositionRecordFromExchange({
            dbClient,
            exchangeClient: client,
            symbol,
            fallbackPrice: actualExitPrice || currentPrice,
            fallbackLeverage: leverage,
            fallbackSide: side as "long" | "short",
          });
      let partialClosePercentage = syncedPosition.status === "open"
        ? partialClosePercentBefore
        : 100;
      if (syncedPosition.status === "open") {
        partialClosePercentage = completedSettlement?.partialClosePercentage ?? calculatePartialCloseProgress({
          currentQuantityBeforeClose: quantity,
          actualCloseSize: actualCloseSize,
          alreadyClosedPercent: partialClosePercentBefore,
        });
        if (!completedSettlement) await dbClient.execute({
          sql: targetPosition
            ? "UPDATE positions SET partial_close_percentage = ? WHERE position_uid = ?"
            : "UPDATE positions SET partial_close_percentage = ? WHERE symbol = ? AND ABS(CAST(quantity AS REAL)) > 0",
          args: [partialClosePercentage, targetPosition ? String(targetPosition.position_uid) : symbol],
        });
        await resetPyramidLayerIfNeeded({
          dbClient,
          symbol,
          previousSide: side as "long" | "short",
          syncedPosition,
          fullCloseRequested: closePercentage === 100,
        }).catch(() => {});
      } else {
        const remainingLogicalRows = await dbClient.execute({
          sql: "SELECT COUNT(*) AS count FROM positions WHERE symbol = ? AND ABS(CAST(quantity AS REAL)) > 0",
          args: [symbol],
        });
        const remainingLogicalCount = Number((remainingLogicalRows.rows[0] as any)?.count || 0);
        if (remainingLogicalCount === 0) {
          await clearClosedPositionAuxState({ dbClient, symbol, resetFunding: true });
        }
      }

      // 中文注释：熔断只统计真正结束的仓位；部分减仓不单独计入连续亏损，避免碎片化减仓误触发熔断。
      if (!ownedSettlement && targetPosition && isMultiQuantPosition(targetPosition.intent_note)) {
        const { recordQuantClose } = await import("../../quant/closeAudit");
        await recordQuantClose(dbClient, { position: targetPosition, orderId: String(order.id), price: actualExitPrice,
          quantity: actualCloseSize, remaining: syncedPosition.quantity, pnl, fee: totalFee });
      }
      if (syncedPosition.status !== "open") {
        try {
          const { recordTradeResult } = await import("../../utils/circuitBreaker");
          const completedPositionUid = targetPosition?.position_uid || positionUid || null;
          let lifecyclePnl = pnl;
          if (completedPositionUid) {
            const lifecycleResult = await dbClient.execute({
              sql: "SELECT SUM(CAST(pnl AS REAL)) AS pnl FROM trades WHERE position_uid = ? AND type = 'close' AND pnl IS NOT NULL",
              args: [String(completedPositionUid)],
            });
            const cumulativePnl = Number(lifecycleResult.rows[0]?.pnl);
            if (Number.isFinite(cumulativePnl)) lifecyclePnl = cumulativePnl;
          }
          await recordTradeResult(lifecyclePnl, symbol);
        } catch (e) {
          logger.warn(`平仓后更新熔断统计失败: ${String((e as any)?.message || e)}`);
        }
      }

      await recordTradeReconciliation({
        dbClient,
        exchangeClient: client,
        orderId: order.id?.toString() || "",
        symbol,
        side: side as "long" | "short",
        type: "close",
        exchangeOrderStatus: finalOrderStatus,
        internalOrderStatus: finalInternalOrderStatus,
        dbTradeStatus: dbStatus,
        localPositionStatus: syncedPosition.status,
        localPositionSize: syncedPosition.quantity,
        details: {
          positionUid: targetPosition?.position_uid || positionUid || null,
          timeHorizon: targetPosition?.time_horizon || "medium_term",
          riskProfile: targetPosition?.risk_profile || "medium_term",
          exitPrice: actualExitPrice,
          closeSize: actualCloseSize,
          pnl,
          fee: totalFee,
          costBasis: ownedSettlement?.costBasis,
          percentage: closePercentage,
          partialClosePercentage,
        },
      }).catch((reconcileError: any) => {
        logger.warn(`平仓后记录对账结果失败: ${reconcileError?.message || reconcileError}`);
      });

      const closedPositionUid = targetPosition?.position_uid || positionUid || null;
      const linkedPositionCycleCandidateId =
        cycleCloseOwner ? String(cycleCloseOwner.candidate.id) : syncedPosition.status !== "open"
          ? await recordPositionCycleCloseFeedback({
              positionUid: closedPositionUid,
              symbol,
              side: side as "long" | "short",
              orderId: order.id?.toString() || null,
              entryPrice,
              exitPrice: actualExitPrice,
              closeSize: actualCloseSize,
              pnl,
              fee: totalFee,
              closePercentage,
              partialClosePercentage,
              leverage,
              riskProfile: targetPosition?.risk_profile || "medium_term",
              timeHorizon: targetPosition?.time_horizon || "medium_term",
              positionStatus: syncedPosition.status,
            })
          : null;
      // Owned fill settlement already updates relation feedback in its position/trade transaction.
      const positionCycleTransitionFeedbackCount = ownedSettlement?.transitionFeedbackCount ??
        await recordPositionCycleTransitionFeedback({ positionUid: closedPositionUid, client: dbClient });

      const result = {
        success: true,
        orderId: order.id?.toString(),
        symbol,
        side,
        closedSize: actualCloseSize,  // 使用实际成交数量
        entryPrice,
        exitPrice: actualExitPrice,   // 使用实际成交价格
        leverage,
        pnl,                          // 净盈亏（已扣除手续费）
        fee: totalFee,                // 总手续费
        costBasis: ownedSettlement?.costBasis,
        dynamicReduceStateSettled: !!ownedSettlement,
        totalBalance,
        positionStatus: syncedPosition.status,
        positionUid: targetPosition?.position_uid || positionUid || null,
        positionCycleCandidateId: linkedPositionCycleCandidateId,
        positionCycleTransitionFeedbackCount,
        timeHorizon: targetPosition?.time_horizon || "medium_term",
        riskProfile: targetPosition?.risk_profile || "medium_term",
        remainingSize: syncedPosition.quantity,
        fullExitPending: !!fullExitRequest && syncedPosition.status === "open",
        partialClosePercentage,
        closeSizePlan,
        message: `成功平仓 ${symbol} ${actualCloseSize} 张，入场价 ${entryPrice.toFixed(4)}，平仓价 ${actualExitPrice.toFixed(4)}，净盈亏 ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} USDT (已扣手续费 ${totalFee.toFixed(2)} USDT)，当前总资产 ${totalBalance === null ? "未核实" : totalBalance.toFixed(2) + " USDT"}`,
      };
      if (quantCloseIntentId && !legacySettlement) {
        try { await ensureNativeProtection(dbClient, client); }
        catch (error) {
          const isTransientRead = error instanceof ExchangeReadUnavailableError ||
            (error instanceof NativeProtectionError && error.kind === "exchange_read_unavailable");
          if (!isTransientRead) {
            await latchAccountHalt(dbClient, `quant_close_protection:${symbol}:${String(error)}`, true);
          } else {
            logger.warn({ symbol, err: String(error) }, "量化平仓后原生保护同步遇瞬时只读抖动，交由后台巡检补同步");
          }
        }
        await updateQuantOrder(dbClient, quantCloseIntentId, "completed", String(order.id));
      } else if (legacySettlement) {
        // 组合 AI / 4H / 手动 / 扫描器仓位平仓或减仓后立即同步交易所原生止损与止盈（非致命兜底）
        try { await ensureNativeProtection(dbClient, client); }
        catch (syncErr: any) { logger.warn(`${symbol} 平仓后原生止损即时同步延迟（下轮风控补同步）: ${syncErr?.message || syncErr}`); }
        try {
          const { syncNativeTakeProfitForContract } = await import("../../services/nativeTakeProfit");
          const nextTp = syncedPosition.status === "open" ? (Number(targetPosition?.profit_target) > 0 ? Number(targetPosition?.profit_target) : null) : null;
          await syncNativeTakeProfitForContract(dbClient, client, {
            contract: `${symbol}_USDT`,
            side: targetSide as "long" | "short",
            takeProfitPrice: nextTp,
          });
        } catch (tpErr: any) {
          logger.warn(`${symbol} 平仓后原生止盈即时同步延迟: ${tpErr?.message || tpErr}`);
        }
      }
      closeAccountingPending = false;
      void notifyTradeClosed(result);
      return result;
    } catch (error: any) {
      if (closeOrderUncertain || closeAccountingPending) await latchAccountHalt(dbClient, `${closeAccountingPending ? "close_accounting_failed" : "unknown_close_order"}:${closeExecutionSymbol || positionUid}${quantCloseIntentId ? `:${quantCloseIntentId}` : ""}`).catch(e => logger.error("持久化未知订单熔断失败", e));
      if(closeOrderUncertain || closeAccountingPending) {
        logger.warn({intentId:quantCloseIntentId},"平仓成交待核验");
        return {success:false,state:"reconciling",reasonCode:"receipt_pending",message:"平仓成交待核验，请勿重复提交",quantOrderIntentId:quantCloseIntentId};
      }
      logger.error(`平仓失败: ${error.message}`, error);
      void notifySystemError("平仓失败", error.message, { symbol: requestedSymbol, positionUid, closePercentage, force });
      return {
        success: false,
        error: error.message,
        message: `平仓失败: ${error.message}`,
        quantOrderIntentId: quantCloseIntentId,
      };
    } finally {
      releaseExecution?.();
      closeDbClient?.close();
    }
  },
});

/**
 * 取消订单工具
 */
export const cancelOrderTool = createTool({
  name: "cancelOrder",
  description: "取消指定的挂单",
  parameters: z.object({
    orderId: z.string().describe("订单ID"),
  }),
  execute: async ({ orderId }) => {
    const client = createExchangeClient();
    
    try {
      await client.cancelOrder(orderId);
      
      return {
        success: true,
        orderId,
        message: `订单 ${orderId} 已取消`,
      };
    } catch (error: any) {
      return {
        success: false,
        error: error.message,
        message: `取消订单失败: ${error.message}`,
      };
    }
  },
});

/**
 * 中文注释：加仓封装（用于动态仓位调整监控器）
 * - 以市价单追加同方向持仓
 * - 按确认成交量原子写入 trades 和逻辑仓位，随后维护原生保护
 */
export async function addPositionTool(params: {
  symbol: string;
  side: "long" | "short";
  qty: number;
  reason?: string;
  positionUid?: string | null;
  riskProfile?: PositionRiskProfile | null;
  timeHorizon?: PositionTimeHorizon | null;
}) {
  const symbol = normalizeSymbol(params.symbol);
  const side = params.side;
  const release = tryAcquireTradeExecution(symbol, true);
  if (!release) return { success: false, message: "账户增仓或该币种交易正在执行" };
  let accountingPending = false;
  let additionIntentId: string | undefined;
  let admission:Admission|undefined;
  try {
    admission=await acquireAdmission(dbClient,"addition");
    if (!params.positionUid || !Number.isFinite(params.qty) || params.qty <= 0) throw new Error("加仓必须指定逻辑仓与有效数量");
    const rowResult = await dbClient.execute({ sql: "SELECT * FROM positions WHERE position_uid=? AND ABS(CAST(quantity AS REAL))>0", args: [params.positionUid] });
    const row = rowResult.rows[0];
    if (!row || row.symbol !== symbol || row.side !== side) throw new Error("加仓目标仓位不存在或方向不符");
    if (
      isMultiQuantPosition(row.intent_note) ||
      isQuantManagedPosition({
        opened_strategy: row.opened_strategy,
        intent_note: row.intent_note,
        source: row.source,
      })
    ) {
      return { success: false, reasonCode: "quant_pyramiding_disabled", message: "量化引擎托管仓位使用独立预算与止损止盈，禁止通用加仓" };
    }
    if (isPortfolioPosition(row.intent_note, row.opened_strategy)) {
      return { success: false, reasonCode: "portfolio_pyramiding_disabled", message: "AI 投资组合仓位使用独立预留与论点风控，禁止通用加仓" };
    }
    const profile = resolvePositionProfile({ riskProfile: row.risk_profile, timeHorizon: row.time_horizon });
    const leverage = Number(row.leverage);
    const client = createExchangeClient();
    const contract = `${symbol}_USDT`;
    prepareExecutionCostQuote(client,contract,{lifecycle:'add'});
    const ticker = await client.getFuturesTicker(contract);
    const price = Number(ticker.last || ticker.markPrice);
    const quanto = await getQuantoMultiplier(contract);
    if (!(price > 0 && quanto > 0 && leverage > 0)) throw new Error("加仓价格/合约乘数/杠杆无效");
    const amountUsdt = params.qty * quanto * price / leverage;
    const risk = await preTradeRiskCheck({ symbol, side, leverage, amountUsdt, client, checkAllowedSymbol: true,
      riskProfile: profile.riskProfile, timeHorizon: profile.timeHorizon, intentNote: params.reason });
    if (!risk.allowed) return { success: false, reasonCode: risk.reasonCode, message: risk.message };
    if (risk.adjusted.leverage < leverage) return {success:false,reasonCode:"addition_leverage_limit",message:"原仓杠杆超过当前加仓风控上限，不能沿用较高杠杆追加仓位"};
    const info = await client.getContractInfo(contract);
    const rules=readContractQuantityRules(info,"market");
    const {step:lot,min,max}=rules;
    if(rules.multiplier!==quanto) throw new Error("加仓合约乘数发生变化");
    const cap = Math.min(params.qty, risk.adjusted.amountUsdt * leverage / (quanto * price), risk.context.availableBalance * leverage / (quanto * price), max);
    const quantity = floorOrderQuantity(cap,lot,max);
    if (!Number.isFinite(quantity) || quantity < min || quantity <= 0) throw new Error("加仓预算不足最小下单量");
    const crossBudget = await assertCryptoCrossEngineRiskBudget({
      db: dbClient, client, symbol, side, channel: "legacy_agent",
      accountSnapshot: await assertAccountRiskIncreaseAllowed(dbClient, () => fetchCryptoRiskAccount(client)),
      requiredMarginUsdt: quantity * quanto * price / leverage,
      notionalUsdt: quantity * quanto * price,
    });
    if (!crossBudget.allowed) return { success: false, reasonCode: crossBudget.reasonCode, message: crossBudget.message };
    const owner=await findPositionCycleOwner(dbClient,row);
    const pool=await freezePositionPoolSnapshot(dbClient,client,await poolPositions(dbClient,symbol,side));
    const maxMargin=Math.min(amountUsdt,risk.adjusted.amountUsdt,risk.context.availableBalance);
    await assertEntryAuthorized(symbol);
    await assertConditionalRiskClear(dbClient, client);
    additionIntentId=await prepareQuantOrder(dbClient,{symbol,action:"open",execution:pool.environment.network,environmentId:pool.environment.id,
      request:{contract,size:side==="long"?quantity:-quantity,price:0},
      context:{position:row,positionCycleCandidateId:owner?String(owner.candidate.id):undefined,
        positionAddition:{version:1,pool,expiresAt:Date.now()+60000,maxMargin,
          persistLayer:process.env.DISABLE_LAYER_PERSISTENCE!=="true",reason:params.reason||"position_add"}}});
    const order = await submitQuantOrder(dbClient, client, additionIntentId, assertQuantEntryAllowed, async () => {
      await assertAccountRiskIncreaseAllowed(dbClient, () => fetchCryptoRiskAccount(client), quantity * quanto * price / leverage);
      await admission!.check();
      if(await staleDecision(dbClient))throw new OrderNotSubmittedError("decision_changed");
      assertQuantEntryAllowed();
    }, admission);
    await new Promise(resolve => setTimeout(resolve, 500));
    const parsed = await confirmQuantOrder(dbClient, client, additionIntentId, price, { maxAttempts: 8, retryDelayMs: 500 });
    if (parsed.filledSize <= 0) {
      await updateQuantOrder(dbClient,additionIntentId,"unfilled",String(order.id));
      return { success: false, message: "加仓零成交",orderId:String(order.id),orderIntentId:additionIntentId };
    }
    accountingPending = true;
    await updateQuantOrder(dbClient,additionIntentId,"accounting",String(order.id));
    const intent=(await pendingQuantOrders(dbClient,symbol)).find(item=>item.client_order_id===additionIntentId)!;
    const settled=await settlePositionAddition(dbClient,client,intent,String(order.id),parsed.filledSize);
    await finalizePositionAddition(dbClient,client,intent,settled);
    accountingPending = false;
    return { success: true, orderId: String(order.id),orderIntentId:additionIntentId,symbol,side,qty:settled.quantity,price:settled.price,fee:settled.fee,layer:settled.nextLayer };
  } catch (error: any) {
    const pending=additionIntentId?(await pendingQuantOrders(dbClient,symbol)).find(item=>item.client_order_id===additionIntentId):undefined;
    if (pending && pending.status!=="prepared") {
      await updateQuantOrder(dbClient,pending.client_order_id,"uncertain",undefined,String(error));
      await latchAccountHalt(dbClient, `${accountingPending ? "add_accounting_failed" : "unknown_add_order"}:${symbol}:${additionIntentId}`).catch(e => logger.error("加仓熔断持久化失败", e));
      await verifyAdditionProtection(dbClient,createExchangeClient(),pending);
    }
    return pending && pending.status!=="prepared"
      ? {success:false,state:"reconciling",reasonCode:"receipt_pending",message:"加仓成交待核验",orderIntentId:additionIntentId}
      : { success: false, ...(error instanceof ConditionalRiskError ? { reasonCode: error.reasonCode } : {}), message: `加仓失败: ${error.message}`,orderIntentId:additionIntentId };
  } finally { release(); await admission?.release(); }
}

/**
 * 中文注释：主动减仓封装（百分比），内部调用平仓工具的reduceOnly市价
 */
export async function reducePositionTool(params: { symbol: string; percentage: number; reason?: string }) {
  const symbol = normalizeSymbol(params.symbol);
  const pct = Math.max(1, Math.min(100, Math.round(params.percentage)));
  try {
    const res: any = await closePositionTool.execute!({ symbol, percentage: pct, force: false });
    return res;
  } catch (e: any) {
    return { success: false, message: `减仓失败: ${e?.message || e}` } as any;
  }
}
