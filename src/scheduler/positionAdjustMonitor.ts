import {recordPendingExecution} from "../services/receiptSync";
import { confirmDynamicLoss } from "../quant/dynamicLossConfirmation";
import { shouldTriggerDynamicReduce, planDynamicReducePercentage, dynamicReduceProfitGate, recoveryExitEconomics } from "../quant/dynamicReduceMath";
export { shouldTriggerDynamicReduce } from "../quant/dynamicReduceMath";
/**
 * 动态仓位调整监控器。
 *
 * 中文注释：本模块只负责趋势延续加仓、主动减仓、低效退出和亏损减仓回本退出。
 * 多周期仓位启用后，所有状态以 positionUid 优先隔离，避免长期单和短线单串仓。
 */

import { createClient } from "../database/runtimeClient";
import { getTradingStrategy, getStrategyParams } from "../agents/tradingAgent";
import { createExchangeClient } from "../services/exchangeClient";
import { filterOutTokenizedStockExchangePositions } from "../services/tokenizedStockOrderOwnership";
import { quantEnvironment } from "../quant/environment";
import {
	markPositionExitReviewExecuted,
	reviewPositionExitBeforeExecution,
	shouldTriggerLowEfficiencyExit,
} from "../services/positionExitReviewService";
import { getEffectiveRiskParams } from "../services/riskConfigService";
import { addPositionTool, closePositionTool } from "../tools/trading/tradeExecution";
import { getQuantoMultiplier } from "../utils/contractUtils";
import { createLogger } from "../utils/loggerUtils";
import { isExternalObserveOnlyPosition } from "../services/externalPositionPolicy";
import { composeLogicalMonitorPositions, type LogicalMonitorPosition } from "../utils/logicalPositionMonitorUtils";
import {
	computeTrendStrength,
	getCachedCandles,
	getCooldownMs,
	getMinHoldMs,
	inCooldown,
	markCooldown,
	releaseSymbolActionLock,
	tryAcquireSymbolActionLock,
} from "../utils/monitoring";
import { applyPositionProfileToParams, normalizePositionRiskProfile, normalizePositionTimeHorizon } from "../utils/positionProfiles";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";
import { createTradeActionIntent, type TradeActionIntent, type TradeActionMonitorOptions } from "../utils/tradeActionArbiter";
import { getChinaTimeISO } from "../utils/timeUtils";
import { hasPyramidSpacing } from "../utils/pyramidSpacing";
import { isMultiQuantPosition, isPositionAutoManagePaused, shouldBypassDynamicPositionAdjust } from "../quant/executionContext";
export { shouldBypassDynamicPositionAdjust } from "../quant/executionContext";
import { tradeExitContext, capturePositionExitBasis } from "../quant/exitContext";

const logger = createLogger({ name: "position-adjust-monitor", level: "info" });

const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

let monitorInterval: NodeJS.Timeout | null = null;
let isRunning = false;
let positionAuxColumnsReady: Promise<void> | null = null;

// 中文注释：主动减仓的独立冷却与确认计数，按逻辑仓位 key 隔离。
const reduceCooldownTs: Map<string, number> = new Map();
const reduceConfirmCounts: Map<string, number> = new Map();

type TrendSnapshot = { score: number; isUp: boolean; dataReady: boolean };

function toNumber(value: unknown, fallback = 0): number {
	const parsed = Number.parseFloat(String(value ?? ""));
	return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizeBoolText(value: unknown, fallback = false): boolean {
	const text = String(value ?? String(fallback)).trim().toLowerCase();
	return ["1", "true", "yes", "on"].includes(text);
}

function calcPnlPercent(entryPrice: number, currentPrice: number, side: "long" | "short", leverage: number): number {
	const basePct = entryPrice > 0 ? ((currentPrice - entryPrice) / entryPrice) * 100 : 0;
	const signedPct = side === "long" ? basePct : -basePct;
	return signedPct * (Number.isFinite(leverage) ? leverage : 1);
}

function calcPriceChangePct(entryPrice: number, currentPrice: number, side: "long" | "short"): number {
	if (!Number.isFinite(entryPrice) || entryPrice <= 0) return 0;
	const basePct = ((currentPrice - entryPrice) / entryPrice) * 100;
	return side === "long" ? basePct : -basePct;
}

function getAuxNumber(position: LogicalMonitorPosition, key: string, fallback = 0): number {
	return toNumber((position.localRow as Record<string, unknown> | undefined)?.[key], fallback);
}

function getPositionWhere(position: LogicalMonitorPosition): { sql: string; args: unknown[] } {
	if (position.positionUid) {
		return { sql: "position_uid = ?", args: [position.positionUid] };
	}
	return { sql: "symbol = ? AND side = ?", args: [position.symbol, position.side] };
}

async function updatePositionAux(
	position: LogicalMonitorPosition,
	assignments: string,
	args: unknown[],
): Promise<void> {
	const where = getPositionWhere(position);
	await dbClient.execute({
		sql: `UPDATE positions SET ${assignments} WHERE ${where.sql}`,
		args: [...args, ...where.args] as any[],
	});
}

async function confirmLossReduceSignal(exchangeClient:any,contract:string,side:"long"|"short",pnlPct:number,priceChangePct:number) {
 return confirmDynamicLoss((symbol,period,limit)=>getCachedCandles(exchangeClient,symbol,period,limit),contract,side,pnlPct,priceChangePct);
}

async function meetsAtrSpacing(
	exchangeClient: any,
	contract: string,
	referencePrice: number,
	currentPrice: number,
	minAtrUnits: number,
	side: "long" | "short",
): Promise<boolean> {
	try {
		const candles = await getCachedCandles(exchangeClient, contract, "1h", 40);
		return hasPyramidSpacing({ candles, referencePrice, currentPrice, minAtrUnits, side });
	} catch {
		return false;
	}
}

async function calcAddQuantity(
	exchangeClient: any,
	symbol: string,
	currentPrice: number,
	leverage: number,
	params: any,
	layerIndex: number,
	totalQuantity: number,
	quantoMultiplier: number,
): Promise<number> {
	try {
		const account = await exchangeClient.getFuturesAccount();
		const equity = Number.parseFloat(account.total || "0") + Number.parseFloat(account.unrealisedPnl || "0");
		const maxPosUsdt = Math.max(0, (params?.pyramidConfig?.max_position_usdt_pct ?? 0.15) * equity);
		const positionValue = totalQuantity * quantoMultiplier * currentPrice / Math.max(1, leverage);
		const remainingUsdtCap = Math.max(0, maxPosUsdt - positionValue);
		const basePct = params?.pyramidConfig?.base_add_qty_pct_equity ?? 0.005;
		const decay = params?.pyramidConfig?.decay ?? 0.6;
		const profitShare = Math.max(0, params?.pyramidConfig?.profit_risk_share ?? 0.3);
		const profitBudget = Math.max(0, Number.parseFloat(account.unrealisedPnl || "0")) * profitShare;
		const usdtBudget = Math.max(10, equity * basePct * Math.pow(decay, Math.max(0, layerIndex)) + profitBudget);
		const usdtAllowed = Math.min(usdtBudget, remainingUsdtCap);
		if (usdtAllowed <= 0) return 0;
		const qty = (usdtAllowed * Math.max(1, leverage)) / (quantoMultiplier * currentPrice);
		return Math.max(0, qty);
	} catch {
		return 0;
	}
}

async function getTrendSnapshot(
	exchangeClient: any,
	contract: string,
	cache: Map<string, Promise<TrendSnapshot>>,
): Promise<TrendSnapshot> {
	let hit = cache.get(contract);
	if (!hit) {
		hit = computeTrendStrength(exchangeClient, contract, "1h");
		cache.set(contract, hit);
	}
	return hit;
}

async function getQuantoCached(contract: string, cache: Map<string, Promise<number>>): Promise<number> {
	let hit = cache.get(contract);
	if (!hit) {
		hit = getQuantoMultiplier(contract);
		cache.set(contract, hit);
	}
	return hit;
}


async function insertDecisionAudit(input: {
	trigger: string;
	text: string;
	payload: Record<string, unknown>;
	actions: unknown[];
}): Promise<void> {
	await dbClient.execute({
		sql: `INSERT INTO agent_decisions (timestamp, iteration, market_analysis, decision, actions_taken, account_value, positions_count)
		      VALUES (?, ?, ?, ?, ?, ?, ?)`,
		args: [
			getChinaTimeISO(),
			0,
			JSON.stringify(input.payload),
			input.text,
			JSON.stringify(input.actions),
			0,
			0,
		],
	});
}

async function runRecoveryExitIfNeeded(input: {
	position: LogicalMonitorPosition;
	pnlPct: number;
	score: number;
	directionOk: boolean;
	trendThreshold: number;
	currentPrice: number;
	quantity: number;
	entryPrice: number;
	quantoMultiplier: number;
	actionKey: string;
	cycleId?: string;
	intents?: TradeActionIntent[];
}): Promise<boolean> {
	const { position } = input;
	const recoveryExitEnabled = normalizeBoolText(
		await getRuntimeString("DYNREDUCE_RECOVERY_EXIT_ENABLED", process.env.DYNREDUCE_RECOVERY_EXIT_ENABLED || "true"),
		true,
	);
	if (!recoveryExitEnabled || getAuxNumber(position, "loss_reduce_recovery_pending") !== 1) return false;

	const recoveryMinPnlPct = await getRuntimeNumber("DYNREDUCE_RECOVERY_EXIT_MIN_PNL_PCT", 0.3);
	if (input.pnlPct < recoveryMinPnlPct) return false;

	const strongTrendExemptEnabled = normalizeBoolText(
		await getRuntimeString(
			"DYNREDUCE_RECOVERY_STRONG_TREND_EXEMPT_ENABLED",
			process.env.DYNREDUCE_RECOVERY_STRONG_TREND_EXEMPT_ENABLED || "true",
		),
		true,
	);
	const strongTrendScore = await getRuntimeNumber("DYNREDUCE_RECOVERY_STRONG_TREND_SCORE", Math.max(0.75, input.trendThreshold + 0.15));
	if (strongTrendExemptEnabled && input.directionOk && input.score >= strongTrendScore) {
		logger.info(`${position.symbol} ${position.riskProfile} 回本但趋势仍强，跳过亏损减仓回本退出：pnl=${input.pnlPct.toFixed(2)}%，trend=${input.score.toFixed(2)}`);
		return false;
	}

	const minNetPnlUsdt = await getRuntimeNumber("DYNREDUCE_RECOVERY_EXIT_MIN_NET_PNL_USDT", 0.2);
	const feeCoverMultiplier = await getRuntimeNumber("DYNREDUCE_RECOVERY_EXIT_FEE_COVER_MULTIPLIER", 2);
	const {grossPnlUsdt,closeFeeEstimate,totalNetEstimate,allowed}=recoveryExitEconomics({
		side:position.side,entryPrice:input.entryPrice,currentPrice:input.currentPrice,quantity:input.quantity,
		quantoMultiplier:input.quantoMultiplier,lossRealizedPnl:getAuxNumber(position,"loss_reduce_realized_pnl"),minNetPnlUsdt,feeCoverMultiplier});
	if(!allowed)return false;

	const holdingMinutes = position.openedAtMs > 0 ? (Date.now() - position.openedAtMs) / 60000 : undefined;
	const exitReview = await reviewPositionExitBeforeExecution({
		symbol: position.symbol,
		side: position.side,
		positionUid: position.positionUid,
		riskProfile: position.riskProfile,
		timeHorizon: position.timeHorizon,
		actionKind: "close",
		source: "loss_reduce_recovery_exit",
		reasonCode: "loss_reduce_recovery_exit",
		proposedPercentage: 100,
		pnlPct: input.pnlPct,
		holdingMinutes,
		trendScore: input.score,
		directionOk: input.directionOk,
		currentPrice: input.currentPrice,
		entryPrice: input.entryPrice,
		grossPnlUsdt,
		closeFeeEstimate,
		metadata: { totalNetEstimate },
	});
	if (!exitReview.executable) return false;
	const closePercentage = Math.max(0, Math.min(100, exitReview.finalPercentage || 100));

	const lock = tryAcquireSymbolActionLock(input.actionKey, "loss-reduce-recovery-exit");
	if (!lock) return false;
	try {
		input.intents?.push(createTradeActionIntent({
			cycleId: input.cycleId,
			symbol: position.symbol,
			side: position.side,
			positionUid: position.positionUid,
			riskProfile: position.riskProfile,
			timeHorizon: position.timeHorizon,
			actionKind: exitReview.finalActionKind,
			source: "loss_reduce_recovery_exit",
			percentage: closePercentage,
			force: false,
			reasonCode: "loss_reduce_recovery_exit",
			message: `亏损减仓后回本退出，预计净收益 ${totalNetEstimate.toFixed(2)} USDT`,
			metadata: {
				pnlPct: input.pnlPct,
				grossPnlUsdt,
				closeFeeEstimate,
				totalNetEstimate,
				trendScore: input.score,
				exitReviewStatus: exitReview.decision.status,
				exitReviewReason: exitReview.decision.reason,
			},
		}));
		const res: any = await tradeExitContext.run({ source: "position_adjust_monitor", reason: "loss_reduce_recovery_exit", positionBasis: capturePositionExitBasis(position) }, () => closePositionTool.execute!({
			symbol: position.symbol,
			side: position.side,
			positionUid: position.positionUid,
			percentage: closePercentage,
			force: false,
		}));
		if (!res?.success) { if(res?.state==="reconciling") await recordPendingExecution(dbClient,"adjust_exit",position.symbol,position.positionUid,res); return false; }
		await markPositionExitReviewExecuted(exitReview.decision.reviewId);

		// Journal-owned fills settle the recovery phase atomically, including response-loss replay.
		// Legacy non-journal positions retain their phase until the remaining exposure is fully closed.
		if (!res.dynamicReduceStateSettled) {
			const remaining = Number(res.remainingSize), realizedPnl = Number(res.pnl);
			if (!Number.isFinite(remaining) || remaining < 0 || !Number.isFinite(realizedPnl))
				throw new Error("回本退出回报缺少剩余仓位或实际净盈亏");
			if (remaining > 0) await updatePositionAux(position,
				"loss_reduce_recovery_pending = 1, loss_reduce_realized_pnl = COALESCE(loss_reduce_realized_pnl,0) + ?", [realizedPnl]);
		}
		await insertDecisionAudit({
			trigger: "loss_reduce_recovery_exit",
			payload: {
				trigger: "loss_reduce_recovery_exit",
				positionUid: position.positionUid,
				symbol: position.symbol,
				side: position.side,
				riskProfile: position.riskProfile,
				pnlPct: input.pnlPct,
				grossPnlUsdt,
				closeFeeEstimate,
				totalNetEstimate,
				currentPrice: input.currentPrice,
			},
			text: `亏损减仓后回本退出 ${position.symbol} ${position.side} ${position.riskProfile}: 当前盈亏${input.pnlPct.toFixed(2)}%，预估净盈亏${totalNetEstimate.toFixed(2)} USDT`,
			actions: [{
				action: "close",
				positionUid: position.positionUid,
				symbol: position.symbol,
				side: position.side,
				percentage: closePercentage,
				reason: "loss_reduce_recovery_exit",
				price: input.currentPrice,
			}],
		});
		markCooldown(input.actionKey);
		return true;
	} finally {
		releaseSymbolActionLock(lock);
	}
}

async function runLowEfficiencyExitIfNeeded(input: {
	position: LogicalMonitorPosition;
	pnlPct: number;
	score: number;
	directionOk: boolean;
	trendThreshold: number;
	now: number;
	currentPrice: number;
	quantity: number;
	entryPrice: number;
	quantoMultiplier: number;
	actionKey: string;
	cycleId?: string;
	intents?: TradeActionIntent[];
}): Promise<boolean> {
	const enabled = normalizeBoolText(
		await getRuntimeString("LOW_EFFICIENCY_EXIT_ENABLED", process.env.LOW_EFFICIENCY_EXIT_ENABLED || "true"),
		true,
	);
	if (!enabled || input.position.openedAtMs <= 0) return false;

	const profitExempt = normalizeBoolText(
		await getRuntimeString("LOW_EFFICIENCY_EXIT_PROFIT_EXEMPT_ENABLED", process.env.LOW_EFFICIENCY_EXIT_PROFIT_EXEMPT_ENABLED || "false"),
		false,
	);
	if (profitExempt && input.pnlPct > 0) return false;

	const holdingMinutes = (input.now - input.position.openedAtMs) / 60000;
	const maxAbsPnlPct = await getRuntimeNumber("LOW_EFFICIENCY_EXIT_MAX_ABS_PNL_PCT", 1.0);
	if (!await shouldTriggerLowEfficiencyExit({
		riskProfile: input.position.riskProfile,
		holdingMinutes,
		pnlPct: input.pnlPct,
		score: input.score,
		directionOk: input.directionOk,
		trendThreshold: input.trendThreshold,
		maxAbsPnlPct,
	})) return false;

	const minNetPnlUsdt = await getRuntimeNumber("LOW_EFFICIENCY_EXIT_MIN_NET_PNL_USDT", 0.2);
	const feeCoverMultiplier = await getRuntimeNumber("LOW_EFFICIENCY_EXIT_FEE_COVER_MULTIPLIER", 2);
	const {grossPnlOnClose:grossPnlUsdt,closeFeeEstimate,allowed:netCheckOk}=dynamicReduceProfitGate({
		side:input.position.side,entryPrice:input.entryPrice,currentPrice:input.currentPrice,quantity:input.quantity,
		quantoMultiplier:input.quantoMultiplier,percentage:100,pnlPct:input.pnlPct,minNetPnlUsdt,minFeeCoverMultiplier:feeCoverMultiplier});
	if(!netCheckOk)return false;

	const exitReview = await reviewPositionExitBeforeExecution({
		symbol: input.position.symbol,
		side: input.position.side,
		positionUid: input.position.positionUid,
		riskProfile: input.position.riskProfile,
		timeHorizon: input.position.timeHorizon,
		actionKind: "close",
		source: "low_efficiency_exit",
		reasonCode: "low_efficiency_exit",
		proposedPercentage: 100,
		pnlPct: input.pnlPct,
		holdingMinutes,
		trendScore: input.score,
		directionOk: input.directionOk,
		currentPrice: input.currentPrice,
		entryPrice: input.entryPrice,
		grossPnlUsdt,
		closeFeeEstimate,
	});
	if (!exitReview.executable) return false;
	const closePercentage = Math.max(0, Math.min(100, exitReview.finalPercentage || 100));

	const lock = tryAcquireSymbolActionLock(input.actionKey, "low-efficiency-exit");
	if (!lock) return false;
	try {
		input.intents?.push(createTradeActionIntent({
			cycleId: input.cycleId,
			symbol: input.position.symbol,
			side: input.position.side,
			positionUid: input.position.positionUid,
			riskProfile: input.position.riskProfile,
			timeHorizon: input.position.timeHorizon,
			actionKind: exitReview.finalActionKind,
			source: "low_efficiency_exit",
			percentage: closePercentage,
			force: false,
			reasonCode: "low_efficiency_exit",
			message: `低效持仓退出，持仓 ${holdingMinutes.toFixed(0)} 分钟`,
			metadata: {
				pnlPct: input.pnlPct,
				holdingMinutes,
				trendScore: input.score,
				directionOk: input.directionOk,
				grossPnlUsdt,
				closeFeeEstimate,
				exitReviewStatus: exitReview.decision.status,
				exitReviewReason: exitReview.decision.reason,
			},
		}));
		const res: any = await tradeExitContext.run({ source: "position_adjust_monitor", reason: "low_efficiency_exit", positionBasis: capturePositionExitBasis(input.position) }, () => closePositionTool.execute!({
			symbol: input.position.symbol,
			side: input.position.side,
			positionUid: input.position.positionUid,
			percentage: closePercentage,
			force: false,
		}));
		if (!res?.success) { if(res?.state==="reconciling") await recordPendingExecution(dbClient,"adjust_exit",input.position.symbol,input.position.positionUid,res); return false; }
		await markPositionExitReviewExecuted(exitReview.decision.reviewId);

		await insertDecisionAudit({
			trigger: "low_efficiency_exit",
			payload: {
				trigger: "low_efficiency_exit",
				positionUid: input.position.positionUid,
				symbol: input.position.symbol,
				side: input.position.side,
				riskProfile: input.position.riskProfile,
				pnlPct: input.pnlPct,
				holdingMinutes,
				trendScore: input.score,
				directionOk: input.directionOk,
				currentPrice: input.currentPrice,
			},
			text: `低效持仓退出 ${input.position.symbol} ${input.position.side} ${input.position.riskProfile}: 持仓${holdingMinutes.toFixed(0)}分钟，盈亏${input.pnlPct.toFixed(2)}%，趋势未延续`,
			actions: [{
				action: "close",
				positionUid: input.position.positionUid,
				symbol: input.position.symbol,
				side: input.position.side,
				percentage: closePercentage,
				reason: "low_efficiency_exit",
				price: input.currentPrice,
			}],
		});
		markCooldown(input.actionKey);
		return true;
	} finally {
		releaseSymbolActionLock(lock);
	}
}

export async function runPositionAdjustCheck(positionsSnapshot?: any[], options: TradeActionMonitorOptions = {}): Promise<TradeActionIntent[]> {
	const tradeActionIntents: TradeActionIntent[] = [];
	if (!isRunning) return tradeActionIntents;
	try {
		const exchangeClient = createExchangeClient();
		const exchangePositions = positionsSnapshot ?? await exchangeClient.getPositions();
		const rawActive = exchangePositions.filter((p: any) => Math.abs(Number.parseFloat(p.size || "0")) > 0);
		const active = await filterOutTokenizedStockExchangePositions(dbClient, quantEnvironment().id, rawActive);
		if (active.length === 0) {
			reduceCooldownTs.clear(); reduceConfirmCounts.clear();
			return tradeActionIntents;
		}

		await ensurePositionAuxColumns();
		const dbRes = await dbClient.execute(`
			SELECT position_uid, symbol, side, quantity, entry_price, current_price, leverage,
			       last_add_price, opened_at, dynamic_reduce_accumulated, dynamic_reduce_at,
			       loss_reduce_recovery_pending, loss_reduce_realized_pnl,
			       partial_close_percentage, peak_pnl_percent, stop_loss, profit_target,
			       breakeven_reanchor_flag, pyramid_layer_index, risk_profile, time_horizon, intent_note, opened_strategy, source,
			       (SELECT timestamp FROM trades WHERE trades.position_uid=positions.position_uid AND type='open' AND status='filled' AND order_id<>positions.entry_order_id ORDER BY julianday(timestamp) DESC,id DESC LIMIT 1) AS last_add_at
			FROM positions
			WHERE ABS(CAST(quantity AS REAL)) > 0
		`);
		const logicalPositions = composeLogicalMonitorPositions(active, dbRes.rows as any[]);
		const pureRangeExitEnabled =
			(await getRuntimeString("QUANT_RANGE_PURE_EXIT_ENABLED", process.env.QUANT_RANGE_PURE_EXIT_ENABLED || "true")).trim().toLowerCase() === "true";
		const trendCache = new Map<string, Promise<TrendSnapshot>>();
		const quantoCache = new Map<string, Promise<number>>();
		const actedSymbols = new Set<string>();

		for (const position of logicalPositions) {
			if (!position.localRow || isExternalObserveOnlyPosition(position.localRow) || isPositionAutoManagePaused(position.localRow?.intent_note)) continue;
			const { symbol, side, quantity, entryPrice, currentPrice, leverage } = position;
			const now = Date.now();
			const actionKey = position.key;
			const contract = `${symbol}_USDT`;
			if (actedSymbols.has(symbol)) continue;
			if (!Number.isFinite(entryPrice) || !Number.isFinite(currentPrice) || entryPrice <= 0 || currentPrice <= 0) continue;

			const bypass = shouldBypassDynamicPositionAdjust({
				pureRangeExitEnabled,
				intentNote: position.localRow?.intent_note,
				openedStrategy: position.localRow?.opened_strategy,
			});
			if (bypass.bypass) {
				reduceConfirmCounts.delete(`${actionKey}:reduce`);
				logger.debug(`${symbol} ${position.riskProfile} 命中动态仓位豁免 (${bypass.reason})，跳过加仓/减仓/低效退出`);
				continue;
			}

			const riskProfile = normalizePositionRiskProfile(position.riskProfile);
			const timeHorizon = normalizePositionTimeHorizon(position.timeHorizon, riskProfile);
			const effParams = await getEffectiveRiskParams(applyPositionProfileToParams(getStrategyParams(getTradingStrategy()), riskProfile), symbol);
			if (effParams.enableCodeLevelProtection === false) continue;
			const cooldownMs = getCooldownMs(effParams);
			const lastAddAt=Date.parse(String(position.localRow?.last_add_at||""));
			if (inCooldown(actionKey, cooldownMs, now) || (Number.isFinite(lastAddAt) && now-lastAddAt<cooldownMs)) continue;

			const trend = await getTrendSnapshot(exchangeClient, contract, trendCache);
			if (!trend.dataReady) {
				logger.info(`${symbol} ${riskProfile} 趋势数据不足，跳过动态加减仓评估`);
				continue;
			}
			const { score, isUp } = trend;
			const trendThreshold = (effParams as any)?.pyramidConfig?.trend_score_threshold ?? 0.6;
			const trendOk = score >= trendThreshold;
			const directionOk = side === "long" ? isUp : !isUp;
			const pnlPct = calcPnlPercent(entryPrice, currentPrice, side, leverage);
			const priceChangePct = calcPriceChangePct(entryPrice, currentPrice, side);
			const quantoMultiplier = await getQuantoCached(contract, quantoCache);

			if (await runRecoveryExitIfNeeded({
				position,
				pnlPct,
				score,
				directionOk,
				trendThreshold,
				currentPrice,
				quantity,
				entryPrice,
				quantoMultiplier,
				actionKey,
				cycleId: options.cycleId,
				intents: tradeActionIntents,
			})) {
				actedSymbols.add(symbol);
				continue;
			}

			if (await runLowEfficiencyExitIfNeeded({
				position,
				pnlPct,
				score,
				directionOk,
				trendThreshold,
				now,
				currentPrice,
				quantity,
				entryPrice,
				quantoMultiplier,
				actionKey,
				cycleId: options.cycleId,
				intents: tradeActionIntents,
			})) {
				actedSymbols.add(symbol);
				continue;
			}

			const minUplPct = (effParams as any)?.pyramidConfig?.min_upl_pct ?? 1.0;
			const uplOk = priceChangePct >= minUplPct;
			const lastAddPrice = getAuxNumber(position, "last_add_price");
			const quantPosition = isMultiQuantPosition(position.localRow?.intent_note) || String(position.localRow?.opened_strategy || "").startsWith("multi_quant:");
			const spacingOk = !quantPosition && await meetsAtrSpacing(
				exchangeClient,
				contract,
				lastAddPrice || entryPrice,
				currentPrice,
				(effParams as any)?.pyramidConfig?.min_atr_units ?? 1.2,
				side,
			);
			const maxLayers = (effParams as any)?.pyramidConfig?.max_layers ?? 3;
			const layerIndex = Math.max(0, Math.floor(getAuxNumber(position, "pyramid_layer_index")));

			if (trendOk && directionOk && uplOk && spacingOk && layerIndex < maxLayers) {
				const minHoldAddMs = getMinHoldMs(effParams, "pyramidAdd");
				if (position.openedAtMs > 0 && now - position.openedAtMs < minHoldAddMs) {
					logger.info(`${symbol} ${riskProfile} 加仓最小持仓保护：已持仓${Math.floor((now - position.openedAtMs) / 1000)}秒`);
				} else {
					const addQty = await calcAddQuantity(exchangeClient, symbol, currentPrice, leverage, effParams, layerIndex, quantity, quantoMultiplier);
					if (addQty > 0) {
						const lock = tryAcquireSymbolActionLock(actionKey, "pyramid-add");
						if (!lock) continue;
						try {
							tradeActionIntents.push(createTradeActionIntent({
								cycleId: options.cycleId,
								symbol,
								side,
								positionUid: position.positionUid,
								riskProfile,
								timeHorizon,
								actionKind: "add",
								source: "pyramid_add",
								reasonCode: "pyramid_add",
								message: `趋势延续加仓，计划数量 ${addQty}`,
								metadata: {
									addQty,
									layerIndex: layerIndex + 1,
									pnlPct,
									priceChangePct,
									trendScore: score,
									directionOk,
									currentPrice,
								},
							}));
							const res: any = await addPositionTool({
								symbol,
								side,
								qty: addQty,
								reason: "trend_pyramid_add",
								positionUid: position.positionUid,
								riskProfile,
								timeHorizon,
							});
							if (res?.success) {
								// Actual fills, layer, reanchor and audit are committed together by the execution service.
								markCooldown(actionKey);
								actedSymbols.add(symbol);
							} else {
								if(res?.state==="reconciling") await recordPendingExecution(dbClient,"add",symbol,position.positionUid,res);
 else logger.info(`${symbol} ${riskProfile} 加仓触发但未执行：${res?.message || "未知原因"}`);
							}
						} finally {
							releaseSymbolActionLock(lock);
						}
						continue;
					}
				}
			}

			const dynCfg = (effParams as any)?.dynamicReduceConfig || {};
			const threshold = dynCfg.threshold ?? 0.65;
			const configuredRelief = dynCfg.profit_threshold_relief ?? 0.15;
			const profitThresholdRelief = await getRuntimeNumber("DYNREDUCE_PROFIT_THRESHOLD_RELIEF", configuredRelief);
			const profitRunnerEnabled = normalizeBoolText(
				await getRuntimeString("DYNREDUCE_PROFIT_RUNNER_ENABLED", String(dynCfg.profit_runner_enabled ?? false)),
				Boolean(dynCfg.profit_runner_enabled),
			);
			const shouldReduce = shouldTriggerDynamicReduce({
				pnlPct,
				score,
				directionOk,
				threshold,
				profitThresholdRelief,
				profitRunnerEnabled,
			});
			const minPnlForReduce = await getRuntimeNumber("DYNREDUCE_MIN_PNL_PCT", 0.2);
			const allowLossReduce = normalizeBoolText(
				await getRuntimeString("DYNREDUCE_ALLOW_LOSS_REDUCE", process.env.DYNREDUCE_ALLOW_LOSS_REDUCE || "false"),
				false,
			);
			const isLossReduce = pnlPct < 0;
			let lossReduceConfirm: { ok: boolean; reason: string } = { ok: true, reason: "" };
			if (shouldReduce && isLossReduce && allowLossReduce) {
				try {
					lossReduceConfirm = await confirmLossReduceSignal(exchangeClient, contract, side, pnlPct, priceChangePct);
				} catch (error: any) {
					lossReduceConfirm = { ok: false, reason: `亏损减仓确认失败：${error?.message || error}` };
				}
			}

			const pnlReduceAllowed = pnlPct >= minPnlForReduce || (allowLossReduce && (!isLossReduce || lossReduceConfirm.ok));
			const partial = (effParams as any)?.partialTakeProfit;
			const alreadyClosedPercent = position.partialClosePercentage;
			const partialEligible = partial ? (
				(pnlPct >= partial.stage1.trigger && alreadyClosedPercent < partial.stage1.closePercent) ||
				(pnlPct >= partial.stage2.trigger && alreadyClosedPercent < partial.stage2.closePercent) ||
				(pnlPct >= partial.stage3.trigger && alreadyClosedPercent < partial.stage3.closePercent)
			) : false;
			const reduceKey = `${actionKey}:reduce`;
			const reduceCdMin = dynCfg.cooldown_minutes ?? 10;
			const lossReduceCdMin = await getRuntimeNumber("DYNREDUCE_LOSS_COOLDOWN_MINUTES", Math.max(15, reduceCdMin));
			const reduceCdMs = Math.max(60_000, (isLossReduce ? Math.max(reduceCdMin, lossReduceCdMin) : reduceCdMin) * 60_000);
			const lastReductionAt = Math.max(reduceCooldownTs.get(reduceKey) || 0, getAuxNumber(position, "dynamic_reduce_at"));
			const inReduceCooldown = now - lastReductionAt < reduceCdMs;
			const minHoldReduceMs = getMinHoldMs(effParams, "dynamicReduce");

			if (position.openedAtMs <= 0) {
				reduceConfirmCounts.set(reduceKey, 0);
				if (shouldReduce) logger.info(`${symbol} ${riskProfile} opened_at 未记录，跳过主动减仓`);
				continue;
			}
			if (now - position.openedAtMs < minHoldReduceMs) {
				reduceConfirmCounts.set(reduceKey, 0);
				if (shouldReduce) logger.info(`${symbol} ${riskProfile} 主动减仓最小持仓保护`);
				continue;
			}
			if (shouldReduce && !pnlReduceAllowed) {
				reduceConfirmCounts.set(reduceKey, 0);
				if (isLossReduce && allowLossReduce) logger.info(`${symbol} ${riskProfile} 主动减仓跳过：${lossReduceConfirm.reason}`);
				continue;
			}
			if (shouldReduce && !partialEligible) {
				reduceConfirmCounts.set(reduceKey, (reduceConfirmCounts.get(reduceKey) || 0) + 1);
			} else {
				reduceConfirmCounts.set(reduceKey, 0);
			}

			const maxAccumulatedReducePct = await getRuntimeNumber("DYNREDUCE_MAX_ACCUMULATED_PCT", 30);
			const accumulatedReducePct = getAuxNumber(position, "dynamic_reduce_accumulated");
			const requiredChecks = await getRuntimeNumber("DYNAMIC_REDUCE_CONFIRMATION_CHECKS", 2);
			const requiredReduceChecks = isLossReduce
				? Math.max(requiredChecks, Math.floor(await getRuntimeNumber("DYNREDUCE_LOSS_CONFIRMATION_CHECKS", 3)))
				: requiredChecks;
			if (
				!shouldReduce ||
				partialEligible ||
				inReduceCooldown ||
				accumulatedReducePct >= maxAccumulatedReducePct ||
				(reduceConfirmCounts.get(reduceKey) || 0) < requiredReduceChecks
			) {
				continue;
			}

			const minReduce = dynCfg.min_reduce ?? 5;
			const maxReduce = dynCfg.max_reduce ?? 35;
			const baseReducePct = dynCfg.base_reduce_pct ?? 10;
			const reduction = planDynamicReducePercentage({
				threshold, score, minReduce, maxReduce, baseReducePct, maxAccumulatedReducePct, accumulatedReducePct,
			});
			if (reduction.belowMinimum) {
				reduceConfirmCounts.set(reduceKey, 0);
				continue;
			}
			const reducePct = reduction.percentage;
			if (reducePct <= 0) continue;
			const minNetPnlUsdt = await getRuntimeNumber("DYNREDUCE_MIN_NET_PNL_USDT", 1);
			const minFeeCoverMultiplier = await getRuntimeNumber("DYNREDUCE_MIN_FEE_COVER_MULTIPLIER", 3);
			const { grossPnlOnClose, closeFeeEstimate, allowed: reduceNetOk } = dynamicReduceProfitGate({
				side, entryPrice, currentPrice, quantity, quantoMultiplier, percentage: reducePct,
				pnlPct, minNetPnlUsdt, minFeeCoverMultiplier,
			});
			if (!reduceNetOk) {
				reduceConfirmCounts.set(reduceKey, 0);
				continue;
			}

			const exemptDelta = dynCfg.strong_signal_exempt_delta ?? 0.1;
			const strongSignal = pnlPct <= 0 && (!directionOk || score < threshold - Math.max(0, exemptDelta));
			const disableExempt = (process.env.DISABLE_STRONG_REDUCE_EXEMPTION || "false") === "true";
			const holdingMinutes = position.openedAtMs > 0 ? (now - position.openedAtMs) / 60000 : undefined;
			const exitReview = await reviewPositionExitBeforeExecution({
				symbol,
				side,
				positionUid: position.positionUid,
				riskProfile,
				timeHorizon,
				actionKind: "reduce",
				source: "dynamic_reduce",
				reasonCode: isLossReduce ? "loss_dynamic_reduce" : "dynamic_reduce",
				proposedPercentage: reducePct,
				force: strongSignal && !disableExempt,
				pnlPct,
				holdingMinutes,
				trendScore: score,
				directionOk,
				currentPrice,
				entryPrice,
				grossPnlUsdt: grossPnlOnClose,
				closeFeeEstimate,
				metadata: {
					accumulatedReducePct,
					nextAccumulatedReducePct: Math.min(100, accumulatedReducePct + reducePct),
					isLossReduce,
					lossReduceReason: lossReduceConfirm.reason,
				},
			});
			if (!exitReview.executable) {
				reduceConfirmCounts.set(reduceKey, 0);
				continue;
			}
			const finalReducePct = Math.min(reducePct, exitReview.finalPercentage);
			if (!Number.isFinite(finalReducePct) || finalReducePct < 1) {
				reduceConfirmCounts.set(reduceKey, 0);
				continue;
			}

			const lock = tryAcquireSymbolActionLock(actionKey, "dynamic-reduce");
			if (!lock) continue;
			try {
				tradeActionIntents.push(createTradeActionIntent({
					cycleId: options.cycleId,
					symbol,
					side,
					positionUid: position.positionUid,
					riskProfile,
					timeHorizon,
					actionKind: "reduce",
					source: "dynamic_reduce",
					percentage: finalReducePct,
					force: strongSignal && !disableExempt,
					reasonCode: isLossReduce ? "loss_dynamic_reduce" : "dynamic_reduce",
					message: `主动减仓 ${finalReducePct}%`,
					metadata: {
						pnlPct,
						reducePct: finalReducePct,
						originalReducePct: reducePct,
						accumulatedReducePct,
						nextAccumulatedReducePct: Math.min(100, accumulatedReducePct + finalReducePct),
						trendScore: score,
						directionOk,
						isLossReduce,
						lossReduceReason: lossReduceConfirm.reason,
						grossPnlOnClose: grossPnlOnClose * finalReducePct / reducePct,
						closeFeeEstimate: closeFeeEstimate * finalReducePct / reducePct,
						strongSignal,
						exitReviewStatus: exitReview.decision.status,
						exitReviewReason: exitReview.decision.reason,
					},
				}));
				const res: any = await tradeExitContext.run({ source: "position_adjust_monitor", reason: "dynamic_reduce", positionBasis: capturePositionExitBasis(position),
					metadata: { isLossReduce, strongSignal, finalReducePct } }, () => closePositionTool.execute!({
					symbol,
					side: position.side,
					positionUid: position.positionUid,
					percentage: finalReducePct,
					force: strongSignal && !disableExempt,
				}));
				if (res?.success) {
					await markPositionExitReviewExecuted(exitReview.decision.reviewId);
					const realizedPnl = Number(res?.pnl);
					const actualReducePct = Number(res.closedSize) / quantity * 100;
					if (!Number.isFinite(actualReducePct) || actualReducePct <= 0 || actualReducePct > 100 + 1e-8)
						throw new Error("动态减仓回报缺少有效的实际成交数量");
					// Journal-owned fills already persist these fields atomically, including lost-response recovery.
					if (!res.dynamicReduceStateSettled) await updatePositionAux(
						position,
						"dynamic_reduce_accumulated = ?, dynamic_reduce_at = ?, loss_reduce_recovery_pending = CASE WHEN ? THEN 1 ELSE loss_reduce_recovery_pending END, loss_reduce_realized_pnl = COALESCE(loss_reduce_realized_pnl, 0) + ?",
						[
							Math.min(100, accumulatedReducePct + actualReducePct),
							Date.now(),
							isLossReduce ? 1 : 0,
							isLossReduce && Number.isFinite(realizedPnl) ? realizedPnl : 0,
						],
					);
					await insertDecisionAudit({
						trigger: "position_reduce",
						payload: {
							trigger: "position_reduce",
							positionUid: position.positionUid,
							symbol,
							side,
							riskProfile,
							trendScore: score,
							directionOk,
							currentPrice,
							reducePct: actualReducePct,
							requestedReducePct: finalReducePct,
							originalReducePct: reducePct,
							profitRunnerEnabled,
						},
						text: `【主动减仓】${symbol} ${side} ${riskProfile}\n仓位ID: ${position.positionUid || "-"}\n实际减仓比例: ${actualReducePct}%\n趋势分数: ${score.toFixed(2)}\n方向一致: ${directionOk}\n利润奔跑: ${profitRunnerEnabled}\n价格: ${Number(res.exitPrice).toFixed(4)}`,
						actions: [{ action: "reduce", positionUid: position.positionUid, symbol, side, percentage: actualReducePct, price: Number(res.exitPrice) }],
					});
					reduceCooldownTs.set(reduceKey, Date.now());
					reduceConfirmCounts.set(reduceKey, 0);
					markCooldown(actionKey);
					actedSymbols.add(symbol);
				} else {
					if(res?.state==="reconciling") await recordPendingExecution(dbClient,"reduce",symbol,position.positionUid,res);
 else logger.info(`${symbol} ${riskProfile} 主动减仓触发但未执行：${res?.message || "未知原因"}`);
				}
			} finally {
				releaseSymbolActionLock(lock);
			}
		}
	} catch (error: any) {
		logger.error(`动态仓位调整检查失败: ${error?.message || error}`);
	}
	return tradeActionIntents;
}

export function startPositionAdjustMonitor() {
	if (isRunning) {
		logger.warn("动态仓位调整监控已在运行中");
		return;
	}
	isRunning = true;
	logger.info("=".repeat(60));
	logger.info("启动动态仓位调整监控器");
	logger.info("=".repeat(60));
	if (process.env.RISK_COORDINATOR_MODE === "true") return;
	runPositionAdjustCheck();
	monitorInterval = setInterval(() => runPositionAdjustCheck(), 10 * 1000);
}

export function stopPositionAdjustMonitor() {
	if (!isRunning) {
		logger.warn("动态仓位调整监控未在运行");
		return;
	}
	isRunning = false;
	reduceConfirmCounts.clear(); reduceCooldownTs.clear();
	if (monitorInterval) {
		clearInterval(monitorInterval);
		monitorInterval = null;
	}
	logger.info("动态仓位调整监控已停止");
}

async function ensurePositionAuxColumns(): Promise<void> {
	if (positionAuxColumnsReady) return positionAuxColumnsReady;
	positionAuxColumnsReady = (async () => {
		const info = await dbClient.execute({ sql: "PRAGMA table_info(positions)", args: [] });
		const names = new Set<string>(info.rows.map((r: any) => String(r.name)));
		const alters: string[] = [];
		if (!names.has("last_add_price")) alters.push("ALTER TABLE positions ADD COLUMN last_add_price REAL");
		if (!names.has("dynamic_reduce_accumulated")) alters.push("ALTER TABLE positions ADD COLUMN dynamic_reduce_accumulated REAL DEFAULT 0");
		if (!names.has("dynamic_reduce_at")) alters.push("ALTER TABLE positions ADD COLUMN dynamic_reduce_at INTEGER");
		if (!names.has("loss_reduce_recovery_pending")) alters.push("ALTER TABLE positions ADD COLUMN loss_reduce_recovery_pending INTEGER DEFAULT 0");
		if (!names.has("loss_reduce_realized_pnl")) alters.push("ALTER TABLE positions ADD COLUMN loss_reduce_realized_pnl REAL DEFAULT 0");
		if (!names.has("breakeven_reanchor_flag")) alters.push("ALTER TABLE positions ADD COLUMN breakeven_reanchor_flag INTEGER DEFAULT 0");
		if (!names.has("pyramid_layer_index")) alters.push("ALTER TABLE positions ADD COLUMN pyramid_layer_index INTEGER DEFAULT 0");
		for (const sql of alters) {
			try {
				await dbClient.execute({ sql, args: [] });
			} catch {}
		}
	})().catch((error) => {
		positionAuxColumnsReady = null;
		logger.warn(`动态仓位辅助字段检查失败: ${String(error)}`);
	});
	return positionAuxColumnsReady;
}
