import { quantTimeframeMs } from "./timeframe";
import { createHash } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { OhlcvCandle } from "../backtesting/intelligentBacktest";
import { intrabarStopPrice } from "../backtesting/intrabarStop";
import { allocateQuantRisk, type QuantExposure } from "./portfolio";
import type { EntrySizingConfig } from "../services/entryRiskSizing";
import { evaluateResearchStrategies, quantExecutionHistoryBars, type QuantConfig } from "./strategies";
import { QUANT_RULE_PROFILES, type QuantEntryRules } from "./rules";
import type { QuantRuleProposal } from "./researchProposal";
import { createQuantExitPolicy, freezeQuantExitRisk, quantExitInBar, type QuantExitPolicy, type QuantExitRisk } from "./exitPolicy";
import type { ResearchDataUse } from "./researchEvidence";
import { validateResearchFunding, researchFundingCash, RESEARCH_FUNDING_MAX_GAP, type ResearchFunding } from "./researchFunding";

import { sizeQuantSimulation, type SimulationInstrument } from "./simulationExecution";
import { validateResearchInstrument } from "./researchInstrument";
import {advanceEntryExperiment,type EntryExperimentVariant,type EntryExperimentState,type ResearchEntrySignal} from "./researchEntryExperiment";
import { QUANT_DEFAULT_MAKER_FEE_BPS, quantCostConfig, quantRoundTripCost, type QuantEntryExecution } from "./costModel";
import { entryDeviationLimit, quantEntryDeviationLimits } from "./entryGuard";

export const QUANT_RESEARCH_PROTOCOL = 6;
export const QUANT_RESEARCH_POLICY = Object.freeze({ trainFraction: 0.6, minimumValidationTrades: 20, stressCostFactor: 2,
	validationFolds: 3, minimumFoldTrades: 5, minimumWinningFolds: 2, fundingMaximumGapMs:RESEARCH_FUNDING_MAX_GAP });
export type ResearchDataset = ReturnType<typeof prepareResearchDataset>;
export type ResearchTrade = {
	side: "long" | "short"; signalTime: number; entryTime: number; exitTime: number;
	entry: number; exit: number; stop: number; target: number; quantity: number; pnl: number; fee: number; reason: string;
	fundingNet: number; fundingPaid: number; fundingReceived: number; fundingSettlements: number;
	fundingCashFlows: Array<ReturnType<typeof researchFundingCash> & {t:number;rate:number;rateType:"Regular"|"Special"}>;
	execution: ReturnType<typeof sizeQuantSimulation> | null;
	/** Excursions use closed non-exit bars plus the exit fill; the exit bar's unknown path is never credited. */
	strategy?: string; atrPct?: number | null; mfePct?: number; maePct?: number; mfeBars?: number; bars?: number;
};

/** A frozen, closed, contiguous window. Invalid rows are rejected rather than dropped. */
export function prepareResearchDataset(input: OhlcvCandle[], timeframe: "1m" | "5m" | "15m", now = Date.now(), funding?: ResearchFunding | null, instrument?: SimulationInstrument | null) {
	const duration = quantTimeframeMs(timeframe);
	if (!Array.isArray(input) || input.length < 800 || input.length > 10000) throw new Error("研究需要 800–10000 根连续已收盘 K 线");
	const candles = input.map((r, i) => {
		let reason = "";
		if (!r || ![r.timestamp, r.open, r.high, r.low, r.close, r.volume].every(n => typeof n === "number" && Number.isFinite(n))) reason = "包含无效数值";
		else if (r.timestamp <= 0 || r.timestamp % duration !== 0) reason = `时间戳未对齐 ${timeframe} 周期`;
		else if (r.timestamp + duration > now) reason = "K 线尚未收盘";
		else if (Math.min(r.open, r.high, r.low, r.close) <= 0 || r.volume < 0 || r.high < Math.max(r.open, r.close) || r.low > Math.min(r.open, r.close)) reason = "OHLC 价格或成交量无效";
		else if (i > 0 && r.timestamp - input[i - 1].timestamp !== duration) {
			const gap = r.timestamp - input[i - 1].timestamp;
			reason = `${gap === 0 ? "时间戳重复" : gap < 0 ? "时间戳倒序" : "K 线缺失或周期不符"}；前一根时间戳 ${input[i - 1].timestamp}，间隔 ${gap / 60000} 分钟，预期 ${duration / 60000} 分钟`;
		}
		if (reason) throw new Error(`研究数据存在异常：窗口内第 ${i + 1} 根（时间戳 ${r?.timestamp ?? "缺失"}）：${reason}`);
		return { timestamp: r.timestamp, open: r.open, high: r.high, low: r.low, close: r.close, volume: r.volume };
	});
	const hourly: OhlcvCandle[] = [];
	const perHour = 3600000 / duration;
	for (let i = 0; i + perHour <= candles.length; i++) {
		if (candles[i].timestamp % 3600000 !== 0) continue;
		const batch = candles.slice(i, i + perHour);
		hourly.push({ timestamp: batch[0].timestamp, open: batch[0].open, high: Math.max(...batch.map(r => r.high)),
			low: Math.min(...batch.map(r => r.low)), close: batch.at(-1)!.close, volume: batch.reduce((sum, r) => sum + r.volume, 0) });
	}
	const warmupEnd = timeframe === "1m" ? candles[79]?.timestamp + duration : hourly[49]?.timestamp + 3600000;
	const startIndex = candles.findIndex(r => r.timestamp >= warmupEnd);
	if (startIndex < 0 || candles.length - startIndex < 200) throw new Error("缺少策略预热后可用的训练与验证数据（1m 为 80 根，其他周期为 50 小时）");
	const splitIndex = startIndex + Math.floor((candles.length - startIndex) * QUANT_RESEARCH_POLICY.trainFraction);
	const frozenFunding = funding ? validateResearchFunding(funding,candles[0].timestamp,candles.at(-1)!.timestamp+duration) : null;
	const frozenInstrument = instrument ? validateResearchInstrument(instrument) : null;
	if (frozenInstrument && frozenFunding && (frozenInstrument.source !== frozenFunding.source || frozenInstrument.contract !== frozenFunding.contract))
		throw new Error("研究合约数量约束与资金费来源或币种不一致");
	const hash = createHash("sha256").update(JSON.stringify({ protocol: QUANT_RESEARCH_PROTOCOL, timeframe, candles, funding:frozenFunding, instrument:frozenInstrument })).digest("hex");
	return { timeframe, duration, candles, hourly, startIndex, splitIndex, hash, funding:frozenFunding, instrument:frozenInstrument };
}

export function researchTrainingContext(data: ResearchDataset) {
	const rows = data.candles.slice(0, data.splitIndex);
	return { timeframe: data.timeframe, trainingFrom: rows[0].timestamp, trainingThrough: rows.at(-1)!.timestamp + data.duration,
		quantityConstraints: data.instrument ? { basis: "current_constraints", instrument: data.instrument } : null,
		bars: rows.length, priceReturnPct: (rows.at(-1)!.close / rows[0].open - 1) * 100,
		averageRangePct: rows.reduce((sum, r) => sum + (r.high - r.low) / r.close * 100, 0) / rows.length,
		averageVolume: rows.reduce((sum, r) => sum + r.volume, 0) / rows.length, recentClosedCandles: rows.slice(-160),
		funding: data.funding ? {source:data.funding.source, events:data.funding.events.filter(e=>e.t>=rows[0].timestamp && e.t<rows.at(-1)!.timestamp+data.duration)} : null };
}

/** Stop wins when OHLC touches both exits; stop gaps execute at the adverse opening price. */
export function researchExit(candle: OhlcvCandle, position: { side: "long" | "short"; stop: number; target: number; expiresAt: number; exitPolicy?: QuantExitPolicy }) {
	if (position.exitPolicy) return quantExitInBar(position.exitPolicy, candle, position.expiresAt);
	const { side, stop, target, expiresAt } = position;
	// Expiry is known at the opening boundary; later intrabar extremes cannot change that fill.
	if (candle.timestamp >= expiresAt) return { price: candle.open, reason: "max_holding" };
	const stopPrice = intrabarStopPrice(candle, stop, side);
	if (stopPrice !== null) return { price: stopPrice, reason: "stop_loss" };
	if (side === "long" ? candle.high >= target : candle.low <= target) return { price: target, reason: "take_profit" };
	return undefined;
}

/**
 * Offline-only execution/exit variants. Maker entries rest at the signal close and fill only when a later bar
 * trades strictly through the limit; the fill bar may stop out but never credits target or excursion.
 */
export type ResearchReplayVariant = { frozenRegime?: "legacy"; entryExecution?: QuantEntryExecution; makerFeeBps?: number; makerTimeoutBars?: number;
	breakevenAtrMultiple?: number; maxHoldingMinutes?: number; singleEntry?: {
		initialDayLossUsdt: number;
		portfolio?: { exposures: QuantExposure[]; availableMargin: number; riskSizing?: { equity: number; config: EntrySizingConfig } };
	} };

/** OHLC proxy for post-only admission; an existing resting limit may receive opening price improvement. */
export function researchMakerFill(bar: OhlcvCandle, side: "long" | "short", limit: number, submittedNow: boolean, spreadBps: number) {
	const long = side === "long", executable = bar.open * (1 + (long ? 1 : -1) * spreadBps / 20000);
	if (submittedNow && (long ? limit >= executable : limit <= executable))
		return { status: "post_only_rejected" as const };
	if (!(long ? bar.low < limit : bar.high > limit)) return { status: "pending" as const };
	if (submittedNow && (limit > bar.high || limit < bar.low)) return { status: "pending" as const };
	return { status: "filled" as const, price: submittedNow ? limit : long ? Math.min(limit, bar.open) : Math.max(limit, bar.open) };
}

export async function replayQuantRules(data: ResearchDataset, config: QuantConfig, rules: QuantEntryRules,
	segment: "training" | "validation" | { begin: number; end: number }, costFactor = 1, exitRisk = freezeQuantExitRisk({ maxHoldingHours: 4 }), entryExperiment?:EntryExperimentVariant,
	variant: ResearchReplayVariant = {}) {
	if (!Number.isFinite(costFactor) || costFactor < 1 || costFactor > 4 || config.strategies.length !== 1) throw new Error("研究回放需要单个策略和有效的成本压力倍数");
	const maker = variant.entryExecution === "maker", makerTimeoutBars = variant.makerTimeoutBars ?? 2;
	const singleEntry = variant.singleEntry;
	if (singleEntry && (maker || entryExperiment || !Number.isFinite(singleEntry.initialDayLossUsdt) || singleEntry.initialDayLossUsdt < 0))
		throw new Error("单次入场回放需要主动入场及有效的共同日亏损额度");
	const portfolio = singleEntry?.portfolio;
	if (portfolio && !(Number.isFinite(portfolio.availableMargin) && portfolio.availableMargin >= 0))
		throw new Error("组合剩余保证金不可核验");
	if (maker && entryExperiment) throw new Error("maker 入场变体不能与开仓确认实验混用");
	if (!Number.isInteger(makerTimeoutBars) || makerTimeoutBars < 1 || makerTimeoutBars > 10) throw new Error("maker 挂单等待须为 1–10 根 K 线");
	if (variant.breakevenAtrMultiple !== undefined && !(variant.breakevenAtrMultiple > 0 && variant.breakevenAtrMultiple <= 5)) throw new Error("保本触发须为 0–5 ATR");
	if (variant.maxHoldingMinutes !== undefined && !(variant.maxHoldingMinutes >= 1 && variant.maxHoldingMinutes <= exitRisk.maxHoldingHours * 60))
		throw new Error("研究持仓时长须在 1 分钟与冻结上限之间");
	if(entryExperiment!==undefined&&(!["baseline","trend_reclaim_confirmation","trend_reclaim_volume_confirmation","breakout_retest_confirmation"].includes(entryExperiment)||
		!["trend_pullback","volatility_breakout"].includes(config.strategies[0])||
		(entryExperiment==="trend_reclaim_confirmation"||entryExperiment==="trend_reclaim_volume_confirmation")&&config.strategies[0]!=="trend_pullback"||
		entryExperiment==="breakout_retest_confirmation"&&config.strategies[0]!=="volatility_breakout"))
		throw new Error("当前开仓实验仅允许匹配的趋势回踩或波动突破离线变体");
	let experimentState:EntryExperimentState={lastObservedAt:0};
	const attempts:Array<{observedAt:number;setupAt:number|null;confirmedAt:number|null;reason:string;candidates:ResearchEntrySignal[];selectedSignal?:ResearchEntrySignal;
		diagnostics:unknown;outcome:string;rejection?:string;blockedBy?:string;breakoutLevel?:number}>=[];
	const c = { ...config, selection: "rules" as const, feeBpsPerSide: config.feeBpsPerSide * costFactor,
		slippageBpsPerSide: config.slippageBpsPerSide * costFactor, maxSpreadBps: config.maxSpreadBps * costFactor };
	const makerFeeBps = (variant.makerFeeBps ?? QUANT_DEFAULT_MAKER_FEE_BPS) * costFactor;
	// Signals and plans see the cost of the simulated entry type; taker remains the unchanged default.
	const planConfig = quantCostConfig(c, maker ? "maker" : "taker", makerFeeBps);
	const roundTripCost = quantRoundTripCost(c, maker ? "maker" : "taker", makerFeeBps);
	const begin = typeof segment === "object" ? segment.begin : segment === "training" ? data.startIndex : data.splitIndex;
	const end = typeof segment === "object" ? segment.end : segment === "training" ? data.splitIndex : data.candles.length;
	if (!Number.isInteger(begin) || !Number.isInteger(end) || begin < data.startIndex || end > data.candles.length || begin >= end || config.timeframe !== data.timeframe)
		throw new Error("研究回放窗口或周期不匹配");
	const executionBars = data.candles.map(r => ({ t: r.timestamp / 1000, o: r.open, h: r.high, l: r.low, c: r.close, v: r.volume }));
	const hourlyBars = data.hourly.map(r => ({ t: r.timestamp / 1000, o: r.open, h: r.high, l: r.low, c: r.close, v: r.volume }));
	const trades: ResearchTrade[] = [];
	const instrument = data.instrument ? validateResearchInstrument(data.instrument) : null;
	let position: { side: "long" | "short"; entry: number; quantity: number; stop: number; target: number; signalTime: number; entryTime: number; expiresAt: number; exitPolicy: QuantExitPolicy;
		execution: ResearchTrade["execution"]; strategy: string; atrPct: number | null; entryIndex: number; best: number; worst: number; bestIndex: number;
		entryFeeBps: number; breakeven: boolean;
		fundingNet:number; fundingPaid:number; fundingReceived:number; fundingSettlements:number;fundingCashFlows:ResearchTrade["fundingCashFlows"] } | undefined;
	let pending: { signal: ResearchEntrySignal; limit: number; submittedIndex: number; until: number } | undefined;
	let pnl = 0, peak = 0, maxCloseDrawdownUsdt = 0, blockedEntries = 0, precisionRejectedEntries = 0, hourlyEnd = 0, dayLoss = 0, day = -1;
	let makerOrders = 0, makerMissed = 0, breakevenArmed = 0;
	const fundingEvents = data.funding?.events.filter(e=>e.t>=data.candles[begin].timestamp && e.t<=data.candles[end-1].timestamp+data.duration) ?? [];
	let fundingIndex=0, estimatedFundingSettlements=0, ambiguousFundingSettlements=0;
	const executionCost = (c.slippageBpsPerSide + c.maxSpreadBps / 2) / 10000;
	const valued = (raw: number) => {
		const p = position!;
		const exit = raw * (1 + (p.side === "long" ? -1 : 1) * executionCost);
		const fee = (p.entry * p.entryFeeBps + exit * c.feeBpsPerSide) * p.quantity / 10000;
		return { exit, fee, pnl: (p.side === "long" ? exit - p.entry : p.entry - exit) * p.quantity - fee + p.fundingNet };
	};
	const track = (high: number, low: number, index: number) => {
		const p = position!, long = p.side === "long", favorable = long ? high : low, adverse = long ? low : high;
		if (long ? favorable > p.best : favorable < p.best) { p.best = favorable; p.bestIndex = index; }
		if (long ? adverse < p.worst : adverse > p.worst) p.worst = adverse;
	};
	const close = (raw: number, time: number, reason: string, index: number) => {
		const p = position!, result = valued(raw);
		track(raw, raw, index);
		const sign = p.side === "long" ? 1 : -1;
		trades.push({ strategy: p.strategy, atrPct: p.atrPct, mfePct: Math.max(0, sign * (p.best / p.entry - 1)), maePct: Math.max(0, -sign * (p.worst / p.entry - 1)),
			mfeBars: p.bestIndex - p.entryIndex, bars: index - p.entryIndex + 1,
			side: p.side, signalTime: p.signalTime, entryTime: p.entryTime, exitTime: time,
			entry: p.entry, exit: result.exit, stop: p.stop, target: p.target, quantity: p.quantity, pnl: result.pnl, fee: result.fee, reason, execution: p.execution,
			fundingNet:p.fundingNet,fundingPaid:p.fundingPaid,fundingReceived:p.fundingReceived,fundingSettlements:p.fundingSettlements,fundingCashFlows:p.fundingCashFlows });
		const exitDay = Math.floor((time + 28800000) / 86400000);
		if (exitDay !== day) { day = exitDay; dayLoss = 0; }
		const entryFee = p.entry * p.quantity * p.entryFeeBps / 10000;
		pnl += result.pnl; dayLoss += Math.max(0, -(result.pnl - p.fundingNet + entryFee)); position = undefined;
	};
	const open = (signal: ResearchEntrySignal, entry: number, index: number, entryFeeBps: number) => {
		const bar = data.candles[index];
		const exitPolicy = createQuantExitPolicy({ ...signal, ruleProfile: "standard" }, planConfig, entry, c.leverage,
			{ ...exitRisk, maxHoldingHours: Math.min(signal.maxHoldingHours, exitRisk.maxHoldingHours) });
		const allocation=allocateQuantRisk({...signal,ruleProfile:"standard"},planConfig,portfolio?.exposures ?? [],entry,c.leverage,dayLoss,
			undefined,portfolio?.riskSizing);
		const margin = Math.min(allocation.margin, portfolio?.availableMargin ?? Infinity);
		if(margin<=1e-8)throw new Error(allocation.reason);
		let execution: ResearchTrade["execution"] = null;
		if (instrument) {
			try {
				if (instrument.info.maxLeverage !== null && c.leverage > instrument.info.maxLeverage) throw new Error("研究杠杆超出冻结合约上限");
				execution = sizeQuantSimulation(instrument.info, entry, margin, c.leverage);
			} catch (error) { precisionRejectedEntries++; throw error; }
		}
		const holdingMs = variant.maxHoldingMinutes !== undefined ? variant.maxHoldingMinutes * 60000 : exitPolicy.maxHoldingHours * 3600000;
		position = { side: signal.side, entry, quantity: execution?.quantity ?? margin * c.leverage / entry, execution, stop: exitPolicy.stopPrice, target: exitPolicy.targetPrice,
			strategy: signal.strategy, atrPct: signal.volatility?.atrPriceFraction ?? null, entryIndex: index, best: entry, worst: entry, bestIndex: index,
			entryFeeBps, breakeven: false,
			signalTime: signal.barClose, entryTime: bar.timestamp, expiresAt: bar.timestamp + holdingMs, exitPolicy,
			fundingNet:0,fundingPaid:0,fundingReceived:0,fundingSettlements:0,fundingCashFlows:[] };
		dayLoss += position.entry * position.quantity * entryFeeBps / 10000;
	};
	/** Armed from the next bar only; the new stop covers modeled round-trip cost and can only tighten. */
	const armBreakeven = () => {
		const p = position!;
		if (!variant.breakevenAtrMultiple || p.breakeven || !p.atrPct) return;
		const sign = p.side === "long" ? 1 : -1;
		if (sign * (p.best / p.entry - 1) < variant.breakevenAtrMultiple * p.atrPct) return;
		const stop = p.entry * (1 + sign * roundTripCost);
		if (sign * (stop - p.stop) <= 0 || sign * (p.target - stop) <= 0) return;
		p.stop = stop; p.exitPolicy = { ...p.exitPolicy, stopPrice: stop, strategyStopPrice: stop }; p.breakeven = true; breakevenArmed++;
	};
	for (let i = begin; i < end; i++) {
		if (i % 128 === 0) await yieldToEventLoop();
		const bar = data.candles[i];
		const currentDay = Math.floor((bar.timestamp + 28800000) / 86400000);
		if (currentDay !== day) { day = currentDay; dayLoss = i === begin ? singleEntry?.initialDayLossUsdt ?? 0 : 0; }
		while (hourlyEnd < data.hourly.length && data.hourly[hourlyEnd].timestamp + 3600000 <= bar.timestamp) hourlyEnd++;
		const occupiedAtOpen = !!position;
		if (entryExperiment || (!singleEntry || i === begin) && !occupiedAtOpen && dayLoss < c.maxDailyLossUsdt) {
			const evaluation = evaluateResearchStrategies("RESEARCH", executionBars.slice(Math.max(0, i - quantExecutionHistoryBars(c.timeframe)), i),
				hourlyBars.slice(Math.max(0, hourlyEnd - 80), hourlyEnd), planConfig, bar.timestamp, rules, variant.frozenRegime);
			let signal:ResearchEntrySignal|undefined = evaluation.signals[0]; // Research isolates one strategy, with no candidate ranking hindsight.
			let attempt:typeof attempts[number]|undefined;
			if(entryExperiment){
				const decision=advanceEntryExperiment(experimentState,{variant:entryExperiment,now:bar.timestamp,duration:data.duration,
					closedBar:data.candles[i-1],candidate:signal,eligible:!occupiedAtOpen&&dayLoss<c.maxDailyLossUsdt,regime:evaluation.regime,
					breakoutLevel:signal?.side==="long"?evaluation.features.previousHigh20:evaluation.features.previousLow20,
          volumeRatio:evaluation.features.volumeRatio});
				experimentState=decision.state;signal=decision.signal;
				attempt={observedAt:bar.timestamp,setupAt:decision.setupAt,confirmedAt:decision.confirmedAt,reason:decision.reason,
					...(entryExperiment==="breakout_retest_confirmation"?{breakoutLevel:decision.breakoutLevel}:{}),
					candidates:evaluation.signals,selectedSignal:signal,diagnostics:evaluation.diagnostics.filter(d=>d.enabled),outcome:signal?"candidate":"no_entry",
					blockedBy:occupiedAtOpen?"existing_position":dayLoss>=c.maxDailyLossUsdt?"daily_loss_limit":undefined};
				attempts.push(attempt);
			}
			if (signal && maker) { if (!pending) { pending = { signal, limit: signal.entry, submittedIndex: i, until: i + makerTimeoutBars - 1 }; makerOrders++; } }
			else if (signal) {
				const quote = bar.open * (1 + (signal.side === "long" ? 1 : -1) * c.maxSpreadBps / 20000);
				const entry = quote * (1 + (signal.side === "long" ? 1 : -1) * c.slippageBpsPerSide / 10000);
				try {
					const maxDeviationBps = entryDeviationLimit(signal.entry, quote, signal.side, quantEntryDeviationLimits(signal, c.execution, "research:replay"));
					if (Math.abs(quote / signal.entry - 1) * 10000 > maxDeviationBps) throw new Error("entry_deviation");
					open(signal, entry, i, c.feeBpsPerSide);
					if(attempt)attempt.outcome="filled";
				} catch(error) { blockedEntries++;if(attempt){attempt.outcome="rejected";attempt.rejection=error instanceof Error?error.message:String(error);} }
			}
		}
		let makerFillBar = false;
		if (pending && !position) {
			const { signal, limit } = pending;
			const fill = researchMakerFill(bar, signal.side, limit, pending.submittedIndex === i, c.maxSpreadBps);
			if (fill.status === "post_only_rejected") { pending = undefined; makerMissed++; }
			else if (fill.status === "filled") {
				pending = undefined;
				try { open(signal, fill.price, i, makerFeeBps); makerFillBar = true; } catch { blockedEntries++; }
			} else if (i >= pending.until) { pending = undefined; makerMissed++; }
		}
		// After a resting fill the bar's remaining path is unknown: only the adverse stop can trigger.
		const exit = !position ? undefined : makerFillBar
			? ((position.side === "long" ? bar.low <= position.stop : bar.high >= position.stop)
				? { price: intrabarStopPrice(bar, position.stop, position.side)!, reason: position.stop === position.exitPolicy.strategyStopPrice ? "stop_loss" : "risk_stop" } : undefined)
			: researchExit(bar, position);
		const exitAtOpen = !makerFillBar && !!(exit && position && (exit.reason === "max_holding" ||
			((exit.reason === "stop_loss" || exit.reason === "risk_stop") && (position.side === "long" ? bar.open <= position.stop : bar.open >= position.stop)) ||
			(exit.reason === "take_profit" && (position.side === "long" ? bar.open >= position.target : bar.open <= position.target))));
		const barEnd = bar.timestamp + data.duration;
		while (fundingIndex<fundingEvents.length && (fundingEvents[fundingIndex].t<barEnd || (i===end-1 && fundingEvents[fundingIndex].t===barEnd))) {
			const event=fundingEvents[fundingIndex++];
			if (!position || (exitAtOpen && event.t>bar.timestamp)) continue;
			const ambiguous=event.t===position.entryTime || !!exit || event.t===barEnd;
			const settled=researchFundingCash(event,position.side,position.quantity,bar,ambiguous,costFactor);
			position.fundingCashFlows.push({...settled,t:event.t,rate:event.r,rateType:event.rateType});
			position.fundingNet+=settled.cash;position.fundingPaid+=Math.max(0,-settled.cash);position.fundingReceived+=Math.max(0,settled.cash);position.fundingSettlements++;
			estimatedFundingSettlements+=Number(settled.estimated);ambiguousFundingSettlements+=Number(ambiguous);
			const fundingDay=Math.floor((event.t+28800000)/86400000);
			if (fundingDay!==day) {day=fundingDay;dayLoss=0;}
			dayLoss+=Math.max(0,-settled.cash);
		}
		if (position && !exit && !makerFillBar) { track(bar.high, bar.low, i); armBreakeven(); }
		if (position && exit) close(exit.price, exitAtOpen ? bar.timestamp : bar.timestamp + data.duration, exit.reason, i);
		if (i === end - 1 && position) close(bar.close, bar.timestamp + data.duration, "segment_end", i);
		const equity = pnl + (position ? valued(bar.close).pnl : 0);
		peak = Math.max(peak, equity);
		maxCloseDrawdownUsdt = Math.max(maxCloseDrawdownUsdt, peak - equity);
		if (singleEntry && !position) break;
	}
	const wins = trades.filter(t => t.pnl > 0);
	return { ...(entryExperiment?{entryExperiment:{protocol:1,variant:entryExperiment,eligibleForPromotion:false,attempts,
		pendingAtSegmentEnd:experimentState.pending?{setupAt:experimentState.pending.armedAt,reason:"segment_end_unconfirmed"}:null,
		limitations:["offline_unregistered_variant","single_symbol_no_portfolio_competition","existing_replay_has_no_live_cooldown","fixed_ohlc_exit_not_dynamic_monitor_parity"]}}:{}),
		trades, metrics: { trades: trades.length, netPnlUsdt: pnl, feesUsdt: trades.reduce((sum, t) => sum + t.fee, 0),
			fundingNetUsdt:trades.reduce((n,t)=>n+t.fundingNet,0),fundingPaidUsdt:trades.reduce((n,t)=>n+t.fundingPaid,0),fundingReceivedUsdt:trades.reduce((n,t)=>n+t.fundingReceived,0),
			fundingSettlements:trades.reduce((n,t)=>n+t.fundingSettlements,0),
			winRate: trades.length ? wins.length / trades.length : 0, maxCloseDrawdownUsdt, blockedEntries, precisionRejectedEntries, makerOrders, makerMissed, breakevenArmed },
			assumptions: { costFactor, singleStrategy: true, fundingIncluded:!!data.funding, variant: { ...variant, entryExecution: maker ? "maker" : "taker", ...(maker ? { makerFeeBps, makerTimeoutBars } : {}) },
			quantityConstraints: instrument ? { basis: "current_constraints", instrument } : null,
			fundingModel:"settlement_events",fundingSource:data.funding?.source ?? null,estimatedFundingSettlements,ambiguousFundingSettlements,
			fundingBoundaryPolicy:"ambiguous_payments_only",fundingStress:"payments_multiplied_receipts_divided",
			frozenExitProtocol: 1, exitRisk, hardRoiProtectionIncluded: true, adaptiveMonitorsIncluded: false, priceBasis: "trade_ohlc_proxy",
			dailyLossBasis: "cash_flow_day", portfolioAllocationProtocol:1, window: { begin, end }, boundaryPositions: "flat" } };
}

export function researchValidationFolds(data: ResearchDataset) {
	const length = data.candles.length - data.splitIndex;
	return Array.from({ length: QUANT_RESEARCH_POLICY.validationFolds }, (_, i) => ({
		begin: data.splitIndex + Math.floor(length * i / QUANT_RESEARCH_POLICY.validationFolds),
		end: data.splitIndex + Math.floor(length * (i + 1) / QUANT_RESEARCH_POLICY.validationFolds),
	}));
}

export async function validateQuantResearch(data: ResearchDataset, config: QuantConfig, proposal: QuantRuleProposal,
	evidence?: ResearchDataUse, exitRisk: QuantExitRisk = freezeQuantExitRisk({ maxHoldingHours: 4 })) {
	const c = { ...config, strategies: [proposal.strategy] };
	const replay = (rules: QuantEntryRules, segment: Parameters<typeof replayQuantRules>[3], cost = 1) => replayQuantRules(data, c, rules, segment, cost, exitRisk);
	const training = await replay(proposal.rules, "training");
	const validation = await replay(proposal.rules, "validation");
	const baseline = await replay(QUANT_RULE_PROFILES.standard, "validation");
	const stress = await replay(proposal.rules, "validation", QUANT_RESEARCH_POLICY.stressCostFactor);
	const folds = [];
	for (const range of researchValidationFolds(data)) {
		const candidate = await replay(proposal.rules, range);
		const control = await replay(QUANT_RULE_PROFILES.standard, range);
		const stressed = await replay(proposal.rules, range, QUANT_RESEARCH_POLICY.stressCostFactor);
		folds.push({ from: data.candles[range.begin].timestamp, through: data.candles[range.end - 1].timestamp + data.duration,
			candidate, baseline: control, stress: stressed });
	}
	const checks = {
		quantityConstraints: !!data.instrument,
		fundingCovered:!!data.funding,
		independentHoldout: evidence?.independent === true && evidence.overlappingTrials === 0,
		sufficientTrades: validation.metrics.trades >= QUANT_RESEARCH_POLICY.minimumValidationTrades && stress.metrics.trades >= QUANT_RESEARCH_POLICY.minimumValidationTrades,
		positiveValidation: validation.metrics.netPnlUsdt > 0,
		positiveStress: stress.metrics.netPnlUsdt > 0,
		beatsBaseline: validation.metrics.netPnlUsdt > baseline.metrics.netPnlUsdt,
		drawdownNotWorse: validation.metrics.maxCloseDrawdownUsdt <= baseline.metrics.maxCloseDrawdownUsdt,
		sufficientFoldTrades: folds.every(f => f.candidate.metrics.trades >= QUANT_RESEARCH_POLICY.minimumFoldTrades && f.stress.metrics.trades >= QUANT_RESEARCH_POLICY.minimumFoldTrades),
		positiveFolds: folds.every(f => f.candidate.metrics.netPnlUsdt > 0 && f.stress.metrics.netPnlUsdt > 0),
		beatsBaselineAcrossFolds: folds.filter(f => f.candidate.metrics.netPnlUsdt > f.baseline.metrics.netPnlUsdt).length >= QUANT_RESEARCH_POLICY.minimumWinningFolds,
		foldDrawdownsNotWorse: folds.every(f => f.candidate.metrics.maxCloseDrawdownUsdt <= f.baseline.metrics.maxCloseDrawdownUsdt),
	};
	return { protocol: QUANT_RESEARCH_PROTOCOL, policy: QUANT_RESEARCH_POLICY, datasetHash: data.hash,
		window: { from: data.candles[data.startIndex].timestamp, validationFrom: data.candles[data.splitIndex].timestamp, through: data.candles.at(-1)!.timestamp + data.duration },
		training, validation, baseline, stress, checks, dataUse: evidence || null, rolling: { folds, proposalFrozen: true, refitting: false },
		conclusion: !checks.independentHoldout ? "research_exploratory" : Object.values(checks).every(Boolean) ? "needs_shadow_validation" : "research_rejected",
		funding: data.funding ? {source:data.funding.source,contract:data.funding.contract,events:data.funding.events.length,from:data.funding.from,through:data.funding.through} : null,
		quantityConstraints: data.instrument ? { basis: "current_constraints", instrument: data.instrument } : null,
		limitations: [!data.instrument ? "缺少合约数量约束，当前结果不能晋升规则" : "数量按研究时查询并冻结的当前市价合约约束回放，不代表历史各时点的交易所规则；最低名义金额以模拟成交价核验，未模拟标记价偏离、价格步长、账户杠杆档位、真实撮合或部分成交", "仅验证单币单策略，未模拟组合竞争、历史盘口深度、冷却与动态保护监控", "资金费按冻结历史结算事件估算，不是实际账户账单；缺少结算标记价时使用付款高价/收款低价 OHLC 代理；开平边界或同根退出时只计可能付款、不计不确定收款", "已包含冻结的杠杆硬止损；成交价 OHLC 仅作标记价格代理，不能复现标记价偏离", "OHLC 同根路径未知，止损优先；回撤使用 K 线收盘净值", "分段样本外验证使用同一个冻结提案，不重新拟合；每段从空仓开始并在段末结算", "已使用行情的重叠留出集仅作探索，不能晋升规则；结果不能直接授权交易或启用规则"] };
}
