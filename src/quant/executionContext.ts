import { captureQuantEntryCompatibility } from "./entryAdmission";
import { assertMinuteScalpTiming } from "./minuteScalp";
import { assertRangeMakerQuote, assertRangeMakerSignal, guardedRangeMaker } from "./rangeMakerGuard";
import type {QuantEntryEstimate} from './entryEstimate';
import {assertQuantSignalConfigRevision,type QuantSignalConfig} from './signalConfig';
import {assertQuantEstimateOrder,assertQuantEstimateInputs,assertQuantQuoteFresh,refreshQuantEntryEstimate} from './entryEstimate';
import type { LeverageSelectionEvidence } from "./leverageSelection";
import { assertEntryCompatibility, type EntryCompatibilityEvidence } from "./entryCompatibility";
import { riskConfigRevision } from "./riskConfigRevision";
import { QuantEntryBlockedError, liquidityMessage, quantEntryDeviationLimits } from "./entryGuard";
import { AsyncLocalStorage } from "node:async_hooks";
import type { QuantConfig, QuantSignal } from "./strategies";
import { readEntryLiquidity } from "../services/scannerExecutionGuard";
import { quantEntryPlan, usesBinanceValidationIoc } from "./entryPlan";
import { isQuantRuleProfile } from "./rules";
import { assertQuantEnvironment } from "./environment";
import { assertQuantLeverage } from "./leverage";
import type { QuantAllocation } from "./portfolio";
import { ruleExecutionGeneration } from "./ruleExecutionState";
import { readContractQuantityRules, assertOrderQuantity } from "../utils/orderUtils";
import type { EntryTimingSnapshot } from "./entryTiming";
// Internal capability: never populated from tool arguments, HTTP input or LLM output.
export const quantExecutionContext = new AsyncLocalStorage<{
  /** Preparation can refresh its quote. Once journaled, entryEstimate is immutable and strictly age checked. */
  entryPreparationEstimate?:QuantEntryEstimate;
  entryEstimate?:QuantEntryEstimate;
  entryTiming?: EntryTimingSnapshot;
  signalConfig?:QuantSignalConfig;
	leverageSelection?: LeverageSelectionEvidence;
	entryCompatibility?: EntryCompatibilityEvidence;
	signal: QuantSignal;
	config: QuantConfig;
	/** Strategy limits before allocation. The execution config carries the approved order ceilings. */
	allocationConfig?: Readonly<QuantConfig>;
	/** Captured scanner generation. Cancellation affects entries, never confirmed fills or exits. */
	entryAllowed?: () => boolean;
	environmentId?: string;
	ruleGeneration?: number;
	portfolio?: { ranking: unknown; allocation: QuantAllocation; finalAllocation?: QuantAllocation };
}>();
export function assertQuantEntryAllowed() {
	const context=quantExecutionContext.getStore();
  if(context) assertMinuteScalpTiming(context.signal, Date.now(), context.entryEstimate?.reference.receivedAt);
  if(context) assertRangeMakerSignal(context.signal, context.config);
  if(context?.signalConfig) assertQuantSignalConfigRevision(context.signalConfig);
  if(context?.entryPreparationEstimate) assertQuantEstimateInputs(context.entryPreparationEstimate,context.signal,context.config,riskConfigRevision());
  if(context?.entryEstimate) assertQuantEstimateInputs(context.entryEstimate,context.signal,context.config,riskConfigRevision());
  if(context?.entryEstimate) assertQuantQuoteFresh(context.entryEstimate);
  if(context?.entryCompatibility && (context.entryCompatibility.mode === "reject" || process.env.QUANT_ENTRY_COMPATIBILITY_MODE === "reject") &&
      context.entryCompatibility.revision !== riskConfigRevision()) throw new Error("quant_entry_config_changed: 兼容检查后配置已变化，禁止发送开仓");
	if(context?.ruleGeneration!==undefined&&context.ruleGeneration!==ruleExecutionGeneration())throw new Error("规则执行状态已变化，本批次禁止继续开仓");
	if (context?.entryAllowed?.() === false)
		throw new Error("量化扫描已停止或重启，本批次禁止继续开仓");
}
export async function validateQuantExecution(
	symbol: string,
	side: string,
	client: any,
	order?: { quantity:number; multiplier:number;type:"limit"|"market";price?:number;tif?:string },
) {
	const context = quantExecutionContext.getStore();
	if (!context) return;
	assertQuantEntryAllowed();
	const { signal, config } = context;
	const environment = assertQuantEnvironment(config.execution, context.environmentId);
	if (config.execution === "paper") throw new Error("影子配置禁止通过交易所下单路径执行");
	if (!isQuantRuleProfile(signal.ruleProfile)&&signal.ruleProfile!=="registered") throw new Error("研究规则尚未注册，禁止实际下单");
	context.ruleGeneration ??= ruleExecutionGeneration();
	const {assertRuleExecutionSignal}=await import("./ruleExecution");
	await assertRuleExecutionSignal(signal,config);
	assertQuantEntryAllowed();
	if (
		symbol.replace(/_USDT$/i, "") !== signal.symbol.replace(/_USDT$/i, "") ||
		side !== signal.side ||
		Date.now() >= signal.expiresAt ||
		signal.barClose > Date.now()
	)
		throw new Error("量化信号已过期或交易上下文不匹配");
	const info = await client.getContractInfo(
		`${symbol.replace(/_USDT$/i, "")}_USDT`,
	);
	assertQuantLeverage(config.leverage, info);
	const rules=readContractQuantityRules(info,order?.type),multiplier=rules.multiplier;
	if(order){
		assertOrderQuantity(order.quantity,rules);
		if(order.multiplier!==multiplier)throw new Error("提交前合约乘数发生变化，禁止使用过期数量预算");
		if(context.entryEstimate) assertQuantEstimateOrder(context.entryEstimate,order,Number(info.priceTick??info.tickSize??info.price_tick));
	}
  // Use request start, conservatively including network latency in the refreshed quote's age.
  const quoteRequestedAt=Date.now();
  const deviationLimits = quantEntryDeviationLimits(signal,config.execution,environment.id);
	const result = await readEntryLiquidity(depth=>client.getOrderBook(`${symbol.replace(/_USDT$/i, "")}_USDT`,depth),signal.entry,signal.side, {
		...deviationLimits,
		maxSpreadBps: config.maxSpreadBps,
		minDepthUsdt: config.minDepthUsdt,
	},multiplier);
  const quoteSource = `${environment.exchange}:${environment.network}`;
  assertMinuteScalpTiming(signal, Date.now(), quoteRequestedAt);
	if (!result.allowed) {
		const message = liquidityMessage(result, signal.side, { ...config, ...deviationLimits });
		if (["scanner_execution_depth", "scanner_execution_spread", "scanner_execution_price_gap"].includes(result.reasonCode))
			throw new QuantEntryBlockedError(result.reasonCode, message, { ...result, quoteSource });
		throw new Error(`${result.reasonCode}：${message}`);
	}
	quantEntryPlan(signal, config, result.executable!,'executable_quote');
  const validationIoc = usesBinanceValidationIoc(environment.exchange, signal, config);
  const budgetIoc = environment.exchange === "binance" && signal.strategy !== "minute_scalp" &&
    context.entryPreparationEstimate?.order.executionType === "protected_ioc";
  const passiveMaker = environment.exchange === "binance" && signal.strategy !== "minute_scalp" &&
    context.entryPreparationEstimate?.order.executionType === "passive_maker";
  if (order && (validationIoc || budgetIoc)) {
    const executablePrice = result.executable!;
    if (order.type !== "limit" || order.tif !== "ioc" || !Number.isFinite(order.price) || order.price! <= 0)
      throw new QuantEntryBlockedError("quant_entry_plan_changed", "Binance 量化保护单需要已核验的 IOC 限价", {});
    if (side === "long" ? executablePrice > order.price! : executablePrice < order.price!)
      throw new QuantEntryBlockedError(validationIoc ? "quant_validation_ioc_quote_moved" : "quant_budget_ioc_quote_moved", "保护限价在最新盘口已无法成交",
        {limitPrice: order.price, executablePrice, quoteTiming: result.quoteTiming, quoteSource});
  } else if (order && passiveMaker) {
    if (order.type !== "limit" || order.tif !== "gtx" || !Number.isFinite(order.price) || order.price! <= 0)
      throw new QuantEntryBlockedError("quant_entry_plan_changed", "Binance 被动 Maker 单需要已核验的 GTX 限价", {});
    quantEntryPlan(signal, config, order.price!, "budget_estimate");
    assertRangeMakerQuote(signal, config, {
      reference: result.executable!, requestedAt: quoteRequestedAt,
      exchangeTimestamp: result.quoteTiming.exchangeTimestamp, limit: order.price!,
      priceTick: Number(info.priceTick ?? info.tickSize ?? info.price_tick),
      offsetBps: Number(context.entryPreparationEstimate?.order.makerOffsetBps),
    });
  } else if (order && signal.entryCostMode === "maker") {
    throw new QuantEntryBlockedError(
      "quant_maker_entry_unavailable",
      "信号按被动 Maker(GTX) 成本准入，禁止通过非 GTX 订单提交",
      { orderType: order.type, tif: order.tif ?? null },
    );
  }
  context.entryCompatibility = await captureQuantEntryCompatibility(signal,config,result.executable!);
  try { assertEntryCompatibility(context.entryCompatibility); }
  catch(error) { throw new QuantEntryBlockedError("quant_entry_incompatible", String(error), context.entryCompatibility); }
  assertMinuteScalpTiming(signal, Date.now(), quoteRequestedAt);

	if (Date.now() >= signal.expiresAt) throw new Error("量化信号已过期");
	assertQuantEntryAllowed();
	assertQuantEnvironment(config.execution, context.environmentId);
  if(context.entryPreparationEstimate) {
    const refreshed=refreshQuantEntryEstimate(context.entryPreparationEstimate,signal,config,result.executable!,quoteRequestedAt,
      Number(info.priceTick??info.tickSize??info.price_tick),riskConfigRevision(),
      guardedRangeMaker(signal,config)?result.quoteTiming.exchangeTimestamp:null);
    if(order) assertQuantEstimateOrder(refreshed,order,Number(info.priceTick??info.tickSize??info.price_tick));
    context.entryPreparationEstimate=refreshed;
  }
}
export function quantHoldingHours(
	intentNote: unknown,
	fallback: number,
): number {
	try {
		const note = typeof intentNote === "string" ? JSON.parse(intentNote) : intentNote;
		const mqHours = Number((note as any)?.multiQuant?.maxHoldingHours);
		if (Number.isFinite(mqHours) && mqHours > 0) {
			return Math.min(fallback, mqHours);
		}
		// 4H Keltner breakout explicitly declares a 336h (14d) trend holding horizon;
		// do not truncate it down to medium_term's 168h default.
		const midTermHours = Number((note as any)?.midTermTrend4h?.maxHoldingHours);
		if (Number.isFinite(midTermHours) && midTermHours > 0 && midTermHours <= 720) {
			return midTermHours;
		}
		return fallback;
	} catch {
		return fallback;
	}
}

export function isMultiQuantPosition(note: unknown): boolean {
	try {
		return Boolean(JSON.parse(String(note)).multiQuant?.strategy);
	} catch {
		return false;
	}
}

/**
 * True when a position is a multi-quant range_reversion position carrying a valid frozen
 * QuantExitPolicy (stopPrice / targetPrice / maxHoldingHours already enforced by stopLossMonitor
 * and exchange native STOP_MARKET).
 */
export function isPureQuantRangeExitPosition(note: unknown, openedStrategy?: unknown): boolean {
	try {
		const parsed = typeof note === "string" ? JSON.parse(note) : note;
		const mq = (parsed as any)?.multiQuant;
		const policy = mq?.exitPolicy;
		const isRangeStrategy =
			mq?.strategy === "range_reversion" ||
			String(openedStrategy || "").includes("range_reversion");
		return Boolean(
			isRangeStrategy &&
			policy &&
			Number.isFinite(Number(policy.stopPrice)) &&
			Number(policy.stopPrice) > 0 &&
			Number.isFinite(Number(policy.targetPrice)) &&
			Number(policy.targetPrice) > 0 &&
			Number.isFinite(Number(policy.maxHoldingHours)) &&
			Number(policy.maxHoldingHours) > 0,
		);
	} catch {
		return false;
	}
}

export function isFrozenNonRangeMultiQuantExitPosition(note: unknown, openedStrategy?: unknown): boolean {
	try {
		const parsed = typeof note === "string" ? JSON.parse(note) : note;
		const mq = (parsed as any)?.multiQuant;
		const policy = mq?.exitPolicy;
		const strategyName = String(mq?.strategy || openedStrategy || "");
		if (!strategyName || strategyName.includes("range_reversion")) return false;
		const isKnownMultiQuant =
			Boolean(mq?.strategy) || strategyName.startsWith("multi_quant:");
		return Boolean(
			isKnownMultiQuant &&
			policy &&
			Number.isFinite(Number(policy.stopPrice)) &&
			Number(policy.stopPrice) > 0 &&
			Number.isFinite(Number(policy.targetPrice)) &&
			Number(policy.targetPrice) > 0 &&
			Number.isFinite(Number(policy.maxHoldingHours)) &&
			Number(policy.maxHoldingHours) > 0,
		);
	} catch {
		return false;
	}
}
/**
 * True when a position was opened by the deterministic 4H Keltner Breakout + Chandelier Trail engine,
 * whose exits are strictly managed by initial hard SL, 1.5R breakeven, Chandelier 2.8×ATR trail synced to
 * exchange native STOP_MARKET, and 336h (14d) max holding time.
 */
export function isMidTerm4hKeltnerPosition(note: unknown, openedStrategy?: unknown): boolean {
	if (String(openedStrategy || "") === "midterm_4h_keltner_trail") return true;
	try {
		const parsed = typeof note === "string" ? JSON.parse(note) : note;
		return Boolean((parsed as any)?.midTermTrend4h?.strategy === "midterm_4h_keltner_trail");
	} catch {
		return false;
	}
}

/**
 * True when a position was opened by either deterministic 4H trend engine:
 * - midterm_4h_ema20_gtx (EMA20 pullback GTX limit: hard SL + 2.0R 50% TP1/BE + 4.0R TP + resonance reversal + 168h)
 * - midterm_4h_keltner_trail (Keltner breakout IOC: hard SL + 1.5R BE + Chandelier 2.8×ATR trail + 336h)
 */
export function isMidTerm4hTrendPosition(note: unknown, openedStrategy?: unknown): boolean {
	const strategy = String(openedStrategy || "");
	if (strategy === "midterm_4h_ema20_gtx" || strategy === "midterm_4h_keltner_trail") return true;
	try {
		const parsed = typeof note === "string" ? JSON.parse(note) : note;
		const nested = String((parsed as any)?.midTermTrend4h?.strategy || "");
		return nested === "midterm_4h_ema20_gtx" || nested === "midterm_4h_keltner_trail";
	} catch {
		return false;
	}
}

export function isPortfolioPosition(note: unknown, openedStrategy?: unknown): boolean {
	if (String(openedStrategy || "").trim().toLowerCase() === "portfolio") return true;
	return typeof note === "string" && note.trim().toLowerCase().startsWith("portfolio:");
}

export type PositionMonitorOwner = "midterm_4h" | "quant_15m_pure" | "portfolio" | "general";

export interface PositionMonitorOwnership {
	owner: PositionMonitorOwner;
	/** 允许通用 ROI% 分批止盈（非量化 / 扫描器 / AI 自管） */
	allowGeneralPartialProfit: boolean;
	/** 允许 4H 专属 +2.0R 平半落袋与原生保本止损（仅 EMA20 GTX 回踩单；Keltner 突破追踪全仓吃大趋势） */
	allowMidTerm4hTp1: boolean;
	/** 允许通用移动止盈 */
	allowTrailingStop: boolean;
	/** 允许通用 1h 动态仓位（金字塔加仓 / 主动减仓 / 低效退出 / 回本退出） */
	allowDynamicAdjust: boolean;
	/** 允许通用软 ROI% 止损（含时间衰减与盈利感知止损线；硬价位止损与极端亏损底线始终生效） */
	allowGeneralSoftStopLoss: boolean;
	reason?: "midterm_4h_trend_engine" | "pure_quant_range_exit" | "portfolio_strategy";
}

export function isPositionAutoManagePaused(rawNote: unknown): boolean {
	if (!rawNote) return false;
	try {
		const note = typeof rawNote === "string" ? JSON.parse(rawNote) : rawNote;
		if (!note || typeof note !== "object") return false;
		const obj = note as Record<string, any>;
		return Boolean(
			obj.manualProtection?.pauseAutoManage === true ||
			obj.manualTimeoutOverride?.pauseAutoManage === true,
		);
	} catch {
		return false;
	}
}

/**
 * 统一持仓退出监控所有权矩阵（单一真源）：
 * partialProfitMonitor / trailingStopMonitor / positionAdjustMonitor / stopLossMonitor 统一查询此矩阵，
 * 避免新增策略引擎时某一监控器漏加豁免导致跨策略误平。
 */
export function resolvePositionMonitorOwnership(input: {
	pureRangeExitEnabled: boolean;
	intentNote?: unknown;
	openedStrategy?: unknown;
}): PositionMonitorOwnership {
	if (isMidTerm4hKeltnerPosition(input.intentNote, input.openedStrategy)) {
		return {
			owner: "midterm_4h",
			allowGeneralPartialProfit: false,
			allowMidTerm4hTp1: false,
			allowTrailingStop: false,
			allowDynamicAdjust: false,
			allowGeneralSoftStopLoss: false,
			reason: "midterm_4h_trend_engine",
		};
	}
	if (isMidTerm4hTrendPosition(input.intentNote, input.openedStrategy)) {
		return {
			owner: "midterm_4h",
			allowGeneralPartialProfit: false,
			allowMidTerm4hTp1: true,
			allowTrailingStop: false,
			allowDynamicAdjust: false,
			allowGeneralSoftStopLoss: false,
			reason: "midterm_4h_trend_engine",
		};
	}
	if (
		(input.pureRangeExitEnabled && isPureQuantRangeExitPosition(input.intentNote, input.openedStrategy)) ||
		isFrozenNonRangeMultiQuantExitPosition(input.intentNote, input.openedStrategy)
	) {
		return {
			owner: "quant_15m_pure",
			allowGeneralPartialProfit: false,
			allowMidTerm4hTp1: false,
			allowTrailingStop: false,
			allowDynamicAdjust: false,
			allowGeneralSoftStopLoss: false,
			reason: "pure_quant_range_exit",
		};
	}
	if (isPortfolioPosition(input.intentNote, input.openedStrategy)) {
		return {
			owner: "portfolio",
			allowGeneralPartialProfit: false,
			allowMidTerm4hTp1: false,
			allowTrailingStop: false,
			allowDynamicAdjust: false,
			allowGeneralSoftStopLoss: false,
			reason: "portfolio_strategy",
		};
	}
	return {
		owner: "general",
		allowGeneralPartialProfit: true,
		allowMidTerm4hTp1: false,
		allowTrailingStop: true,
		allowDynamicAdjust: true,
		allowGeneralSoftStopLoss: true,
	};
}

/**
 * 15m Pure Exit 量化单、4H 中长线趋势引擎单与组合 AI 仓位由各自引擎闭环管理，
 * 必须全量豁免通用 1h 动态仓位监控器（金字塔加仓、主动减仓、低效持仓退出、回本退出）。
 */
export function shouldBypassDynamicPositionAdjust(input: {
	pureRangeExitEnabled: boolean;
	intentNote?: unknown;
	openedStrategy?: unknown;
}): { bypass: boolean; reason?: "midterm_4h_trend_engine" | "pure_quant_range_exit" | "portfolio_strategy" } {
	const ownership = resolvePositionMonitorOwnership(input);
	return ownership.allowDynamicAdjust ? { bypass: false } : { bypass: true, reason: ownership.reason };
}

/** Reject unavailable margin data instead of treating it as an empty account. */
export function quantMarginBudgetAllows(account: any, amount: number, maximum: number): boolean {
 const fields = [account?.positionMargin, account?.orderMargin];
 if (fields.some(value => value === undefined || value === null || value === "" || !Number.isFinite(Number(value)) || Number(value) < 0)) return false;
 const used = Number(fields[0]) + Number(fields[1]);
 return Number.isFinite(amount) && amount > 0 && Number.isFinite(maximum) && used + amount <= maximum + 1e-8;
}

export function quantUnrealizedLoss(positions: ReadonlyArray<Record<string, unknown>>): number {
	let loss = 0;
	for (const row of positions) {
		const raw = row.unrealized_pnl;
		if (raw === null || raw === undefined || raw === "" || !Number.isFinite(Number(raw))) return Number.POSITIVE_INFINITY;
		loss += Math.max(0, -Number(raw));
	}
	return loss;
}
