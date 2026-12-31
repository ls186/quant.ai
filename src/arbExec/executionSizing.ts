import { createHash } from "node:crypto";
import { getExchangeCapabilities } from "../services/exchangeCapabilities";
import { cmpDec, formatDecimal, parseDecimal } from "../services/arbPaper/decimalMath";
import {
	alignCrossExchangeSizing, type ArbVenue, type SizingAlignInput, type SizingAlignResult,
	type VenueContractSpec,
} from "../services/arbPaper/sizingAligner";
import { ArbExecError } from "./executionError";
import type { ArbAccountBindingRecord, ArbRiskLimitsConfig } from "./types";
import type { ArbEgressBudgetSlicer } from "./venueAdapters";

export interface ExecutionPlanRequest {
	economicSymbol: string;
	longExchange: ArbVenue;
	shortExchange: ArbVenue;
	targetNotionalUsdt: string | number;
}

type SourceBinding = Pick<ArbAccountBindingRecord, "exchange" | "network" | "identityKey" | "credentialGeneration">;
type SourceStamp = SourceBinding & { rulesAt: number; bookAt: number; balanceAt: number };

export type ServerSizingReader = (context: {
	request: Readonly<ExecutionPlanRequest>;
	long: SourceBinding;
	short: SourceBinding;
	stage: "preview" | "submit" | "hedge";
	signal: AbortSignal;
}) => Promise<{ input: SizingAlignInput; long: SourceStamp; short: SourceStamp }>;

const venue = (x: unknown): x is ArbVenue => x === "binance" || x === "okx" || x === "gate";
const invalidRequest = () => new ArbExecError("执行计划只接受标的、双腿交易所和单腿预算", 400, "invalid_plan_request");
const stale = () => new ArbExecError("服务端合约规则、账户或盘口已变化，请重新试算", 409, "repreview_required");
const unavailable = () => new ArbExecError("缺少有效的服务端合约、账户或深度数据，禁止新增风险", 503, "server_sizing_unavailable");

export function parseExecutionRequest(raw: unknown): ExecutionPlanRequest {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalidRequest();
	const { economicSymbol, longExchange, shortExchange, targetNotionalUsdt } = raw as ExecutionPlanRequest;
	if (Object.keys(raw).some(k => !["economicSymbol", "longExchange", "shortExchange", "targetNotionalUsdt"].includes(k)) ||
		typeof economicSymbol !== "string" || !/^[A-Z0-9]{1,32}$/.test(economicSymbol) ||
		!venue(longExchange) || !venue(shortExchange) || longExchange === shortExchange ||
		!["string", "number"].includes(typeof targetNotionalUsdt) || String(targetNotionalUsdt).length > 48) throw invalidRequest();
	try {
		const budget = parseDecimal(targetNotionalUsdt);
		if (budget.value <= 0n) throw invalidRequest();
		return { economicSymbol, longExchange, shortExchange, targetNotionalUsdt: formatDecimal(budget) };
	} catch {
		throw invalidRequest();
	}
}

export function assertRiskLimits(risk: ArbRiskLimitsConfig) {
	if (![risk.maxActivePositions, risk.maxNotionalPerLegUsdt, risk.maxDailyLossUsdt, risk.maxQuoteAgeMs,
		risk.planTtlMs, risk.residualLimits.maxAbsoluteResidualUsdt, risk.residualLimits.maxRelativeResidualPct]
		.every(n => Number.isFinite(n) && n >= 0) || !Number.isSafeInteger(risk.maxActivePositions) ||
		risk.planTtlMs <= 0 || risk.maxQuoteAgeMs <= 0) {
		throw new ArbExecError("隔离风险限额无效，禁止新增风险", 403, "invalid_risk_cap");
	}
}

function sourceBinding(b: ArbAccountBindingRecord): SourceBinding {
	return { exchange: b.exchange, network: b.network, identityKey: b.identityKey, credentialGeneration: b.credentialGeneration };
}

function checkedRule(spec: VenueContractSpec, binding: SourceBinding, symbol: string) {
	const baseUnit = getExchangeCapabilities(binding.exchange).quantityUnit === "base";
	if (spec.exchange !== binding.exchange || spec.baseAsset !== symbol || spec.quoteAsset !== "USDT" ||
		spec.linear !== true || spec.status !== "TRADING" || !spec.ruleVersion?.trim() || !spec.contractId?.trim() ||
		spec.nativeUnit !== (baseUnit ? "base" : "contract") ||
		(baseUnit && cmpDec(parseDecimal(spec.contractSize), parseDecimal(1)) !== 0) ||
		![spec.contractSize, spec.underlyingScale ?? 1, spec.qtyStep, spec.priceTick, spec.minQty, spec.maxQty]
			.every(v => parseDecimal(v).value > 0n) || parseDecimal(spec.minNotionalUsdt).value < 0n ||
		![spec.leverage, spec.maxLeverage, spec.riskTierLimitUsdt, spec.maintenanceMarginRate].every(n => Number.isFinite(n) && n > 0) ||
		spec.leverage > spec.maxLeverage || !Number.isFinite(spec.takerFeeBps) || spec.takerFeeBps < 0 ||
		!Number.isFinite(spec.availableBalanceUsdt) || spec.availableBalanceUsdt < 0 ||
		!Number.isFinite(spec.unsettledFundingUsdt ?? 0)) throw unavailable();
	// Exclude balances and prices. These are re-evaluated against the approved quantity on every read.
	return [spec.exchange, spec.baseAsset, spec.contractId, spec.nativeUnit, spec.ruleVersion, spec.contractSize,
		spec.underlyingScale ?? 1, spec.qtyStep, spec.priceTick, spec.minQty, spec.maxQty, spec.minNotionalUsdt,
		spec.takerFeeBps, spec.leverage, spec.maxLeverage, spec.maintenanceMarginRate, spec.riskTierLimitUsdt];
}

export async function readServerSizing(
	reader: ServerSizingReader | undefined, request: ExecutionPlanRequest,
	long: ArbAccountBindingRecord, short: ArbAccountBindingRecord, stage: Parameters<ServerSizingReader>[0]["stage"],
	risk: ArbRiskLimitsConfig, egress: ArbEgressBudgetSlicer, now: () => number,
) {
	if (!reader) throw unavailable();
	assertRiskLimits(risk);
	if (cmpDec(parseDecimal(request.targetNotionalUsdt), parseDecimal(risk.maxNotionalPerLegUsdt)) > 0)
		throw new ArbExecError("单腿目标名义超出当前环境硬上限", 422, "exceeds_max_notional_per_leg");
	if (long.exchange !== request.longExchange || short.exchange !== request.shortExchange ||
		long.network !== short.network || long.admissionStatus !== "ADMITTED" || short.admissionStatus !== "ADMITTED") throw stale();
	for (const exchange of [long.exchange, short.exchange]) {
		const gate = egress.tryAcquire(exchange, 1, "new_risk");
		if (!gate.allowed) throw new ArbExecError("出口预算或共享熔断受限", 429, gate.reason || "egress_budget_blocked");
	}
	const abort = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => { abort.abort(); reject(unavailable()); }, Math.min(5_000, risk.maxQuoteAgeMs));
		});
		const data = await Promise.race([reader({
			request: { ...request }, long: sourceBinding(long), short: sourceBinding(short), stage, signal: abort.signal,
		}), timeout]);
		const { input } = data;
		const received = now();
		const times = [input.observedAt];
		for (const [stamp, b] of [[data.long, long], [data.short, short]] as const) {
			if (stamp.identityKey !== b.identityKey || stamp.credentialGeneration !== b.credentialGeneration ||
				stamp.network !== b.network || stamp.exchange !== b.exchange) throw stale();
			times.push(stamp.bookAt, stamp.rulesAt, stamp.balanceAt);
		}
		if (!times.every(t => t != null && Number.isSafeInteger(t) && t > 0 && t <= received && received - t <= risk.maxQuoteAgeMs)) throw stale();
		const observedAt = Math.min(...times as number[]);
		const rules = [
			checkedRule(input.longSpec, long, request.economicSymbol),
			checkedRule(input.shortSpec, short, request.economicSymbol),
			input.slippageBps, input.shortUpperBufferBps, input.shortConservativeUpperPrice,
		];
		if (input.economicSymbol !== request.economicSymbol || !Number.isFinite(input.slippageBps) ||
			input.slippageBps < 0 || input.slippageBps >= 10_000 ||
			![input.longMarkPrice, input.shortMarkPrice].every(v => v != null && parseDecimal(v).value > 0n)) throw unavailable();
		for (const book of [input.longAsks, input.shortBids]) {
			if (!Array.isArray(book) || !book.length || book.length > 5000 || book.some(level =>
				parseDecimal(level.price).value <= 0n || parseDecimal(level.qty).value <= 0n ||
				(level.qtyUnit != null && !["native", "base"].includes(level.qtyUnit)))) throw unavailable();
		}
		const sizing: SizingAlignInput = { ...input, targetNotionalUsdt: request.targetNotionalUsdt, observedAt,
			residualLimits: risk.residualLimits, previewTtlMs: risk.planTtlMs };
		return { sizing, observedAt, ruleHash: createHash("sha256").update(JSON.stringify(rules)).digest("hex") };
	} catch (err) {
		if (err instanceof ArbExecError) throw err;
		throw unavailable();
	} finally {
		clearTimeout(timer);
	}
}

export function verifyPlanAlignment(
	snapshot: Awaited<ReturnType<typeof readServerSizing>>, stored: { ruleHash: string; alignment: SizingAlignResult },
) {
	if (stored.ruleHash !== snapshot.ruleHash) throw stale();
	const current = alignCrossExchangeSizing(snapshot.sizing);
	if (!current.feasible || !current.residual?.passed || !current.worstCase) throw stale();
	for (const side of ["longLeg", "shortLeg"] as const) {
		const a = current[side];
		const b = stored.alignment[side];
		if (!a || !b || !a.depth.fullyCovered || a.nativeQty !== b.nativeQty || a.baseQty !== b.baseQty ||
			a.protectiveLimitPrice !== b.protectiveLimitPrice || a.budgetNotionalUsdt > b.budgetNotionalUsdt) throw stale();
	}
}
