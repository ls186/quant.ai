import { createHash, randomUUID } from "node:crypto";
import type { Client } from "@libsql/client";
import { ensureReportStorage } from "./boardSchema";
import { generateText } from "ai";
import { z } from "zod";
import { createOpenAIClient, readRuntimeLlmConfig } from "../../agents/llmConfig";
import { computeHigherTimeframeExhaustion } from "../../portfolio/snapshot";
import { inspectProviderRetryAt, providerFailureDelay } from "../../quant/aiProviderCooldown";
import { correlationSeries, QUANT_CORRELATION_POLICY, type CorrelationSeries } from "../../quant/correlation";
import { quantEnvironment } from "../../quant/environment";
import { computeTradeflowFeatures } from "../../quant/tradeflowFeatures";
import { computeDynamicVolumeProfile } from "../../quant/volumeProfile";
import { closedRegimeCandles } from "../../utils/closedRegimeCandles";
import { createLogger } from "../../utils/loggerUtils";
import { normalizeLlmUsage } from "../../utils/llmUsage";
import { getExchangeCapabilities } from "../exchangeCapabilities";
import { getExchangeType } from "../exchangeClient";
import { computeFundingCrowdingStats } from "../fundingCrowdingFilter";
import { getLatestValidNewsInsightSnapshot } from "../newsInsightService";
import { readBoardHoldings } from "./holdings";
import { sharedCrossRows, normalizeBoardScope, resolveBoardSelections } from "./boardEngine";
import { normalizeBoardSymbol } from "./selectionStore";
import {
	fetchAllVenuesBoardSnapshots,
	fetchVenueBoardSnapshot,
	fetchBoardOptionsMacro,
	MAX_FUNDING_AGE_MS,
	fetchPublicFundingHistory,
	fetchPublicHourlyCandles,
	MAX_QUOTE_AGE_MS,
	recent,
} from "./publicFeeds";
import type {
	AiPortfolioSynthesis,
	CorrelationMatrixPayload,
	CrossExchangeArbRow,
	DeterministicPortfolioQuantReport,
	HoldingOverlapItem,
	LlmFallbackReasonCode,
	LlmFallbackStage,
	MarketBoardExchange,
	MarketBoardRow,
	MarketBoardScope,
	PortfolioAiAnalysisMode,
	PortfolioAiAnalysisReport,
	PortfolioAiAnalysisRequest,
	QuantCoverageSummary,
	QuantSymbolFeaturePack,
	SelectedVsAnalyzedDiff,
	SelectionResolveItem,
} from "./types";

const logger = createLogger({ name: "market-boards-ai", level: "info" });

const MAX_SYMBOLS = 8;
const CACHE_TTL_MS = 60_000;
const MAX_SAVED_REPORTS = 30;
const CORR_THRESHOLD = QUANT_CORRELATION_POLICY.threshold; // 0.75
const DISCLAIMER_TEXT = "本报告由量化因子预计算与大语言模型共同生成，仅作研究参考与只读辅助，绝不触发自动下单；实盘决策请以人工核验为准。";

const VALID_MODES = new Set<PortfolioAiAnalysisMode>(["rank", "pair", "parity", "funding", "cross_arb"]);

// Some providers serialize absent annotations as JSON null. Only optional
// fields can be omitted. Symbols, weights and evidence stay strictly typed.
const absentIfNull = (value: unknown) => value === null ? undefined : value;
const requiredText = (max: number) => z.string().trim().min(1).max(max);
const allocationSchema = z.object({
	symbol: z.string().min(1).max(24),
	role: z.enum(["core_long", "core_short", "hedge_long", "hedge_short", "watch", "avoid"]),
	suggestedWeightPct: z.number().min(0).max(100),
	executionStyle: z.enum(["gtx", "ioc_protected", "wait", "avoid"]),
	rationale: requiredText(240),
	keyLevelNote: requiredText(140),
	venueHint: z.preprocess(absentIfNull, z.string().max(60).optional()),
});

const pairIdeaSchema = z.object({
	longSymbol: z.string().min(1).max(24),
	shortSymbol: z.string().min(1).max(24),
	longVenue: z.preprocess(absentIfNull, z.string().max(24).optional()),
	shortVenue: z.preprocess(absentIfNull, z.string().max(24).optional()),
	thesis: requiredText(220),
	riskNote: requiredText(160),
});

const SYNTHESIS_SCHEMA_VERSION = 1;
const aiSynthesisSchema = z.object({
	stance: z.enum(["bullish", "bearish", "neutral", "cautious", "market_neutral"]),
	headline: requiredText(120),
	summary: requiredText(900),
	riskAlerts: z.array(requiredText(180)).max(6),
	allocations: z.array(allocationSchema).min(1).max(MAX_SYMBOLS),
	pairIdeas: z.preprocess(absentIfNull, z.array(pairIdeaSchema).max(4).optional()),
	evidenceIds: z.array(z.string().min(1).max(64)).min(1).max(20),
});

export type PortfolioAiLlmTransport = (params: {
	system: string;
	prompt: string;
	modelName: string;
	signal: AbortSignal;
}) => Promise<{ text: string; model: string; inputTokens?: number | null; outputTokens?: number | null; finishReason?: string }>;

function safeFinishReason(reason: unknown): NonNullable<PortfolioAiAnalysisReport["llmFinishReason"]> {
	switch (reason) {
		case "stop": case "length": case "content-filter": case "tool-calls": case "error": case "other":
			return reason;
		default:
			return "unknown";
	}
}

export interface PortfolioAnalyzerDeps {
	signal?: AbortSignal;
	db?: Pick<Client, "execute">;
	/** Independent board workspace. db only supplies holdings and market context in the main app. */
	boardDb?: Pick<Client, "execute">;
	activeExchange?: MarketBoardExchange;
	principalKey?: string;
	llmTransport?: PortfolioAiLlmTransport;
	modelTimeoutMs?: number;
	candlesReader?: (exchange: MarketBoardExchange, symbol: string) => Promise<any[]>;
	fundingHistoryReader?: (exchange: MarketBoardExchange, symbol: string) => Promise<any[]>;
	now?: () => number;
	onStage?: (event: { stage: "quant"; quant: DeterministicPortfolioQuantReport } | { stage: "complete"; report: PortfolioAiAnalysisReport }) => void;
}

type ReportCache = Map<string, { expiresAt: number; report: PortfolioAiAnalysisReport }>;
const withoutDb = {};
let caches = new WeakMap<object, ReportCache>();
// Respect ongoing transaction-side cooldowns, but never write to them from research.
let boardRetryAt = 0;
let boardProvider = "";
class AnalysisUnavailable extends Error {
	readonly code: LlmFallbackReasonCode;
	readonly stage: LlmFallbackStage;
	constructor(message: string, code: LlmFallbackReasonCode = "insufficient_samples", stage: LlmFallbackStage = "precheck") {
		super(message);
		this.code = code;
		this.stage = stage;
	}
}
export class SelectionValidationError extends Error {
	readonly status: number;
	constructor(message: string, status: 400 | 409 | 422 = 422) {
		super(message);
		this.status = status;
	}
}

// Detach one abandoned analysis without aborting shared market reads used
// by other clients. Swallow late rejection on the detached work promise so
// Node never emits an unhandledRejection after client disconnect.
async function whileConnected<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return work;
	work.catch(() => {});
	let stop!: () => void;
	const aborted = new Promise<never>((_, reject) => {
		stop = () => reject(signal.reason);
		signal.addEventListener("abort", stop, { once: true });
		if (signal.aborted) stop();
	});
	try {
		return await Promise.race([work, aborted]);
	} finally {
		signal.removeEventListener("abort", stop);
	}
}

function buildPortfolioCacheKey(params: {
	principalKey: string;
	network: string;
	modelVersion: string;
	activeExchange: MarketBoardExchange;
	request: PortfolioAiAnalysisRequest;
	holdings: unknown;
}): string {
	return createHash("sha256")
		.update(
			JSON.stringify({
				principalKey: params.principalKey,
				network: params.network,
				modelVersion: params.modelVersion,
				scope: params.request.scope,
				assetClass: params.request.assetClass,
				manifestVersion: params.request.manifestVersion ?? 1,
				holdings: params.holdings,
				activeExchange: params.activeExchange,
				mode: params.request.mode,
				selectionIds: params.request.selectionIds ?? null,
				symbols: params.request.symbols,
				includeHoldings: params.request.includeHoldings,
				includeMacro: params.request.includeMacro,
				customFocus: params.request.customFocus || "",
			}),
		)
		.digest("hex");
}

export function clearPortfolioAnalysisCache(): void {
	caches = new WeakMap();
}

const ALLOWED_ANALYZE_KEYS = new Set([
	"assetClass",
	"symbols",
	"selectionIds",
	"manifestVersion",
	"scope",
	"mode",
	"includeHoldings",
	"includeMacro",
	"customFocus",
	"forceRefresh",
]);

export function parsePortfolioAiRequest(raw: unknown): PortfolioAiAnalysisRequest {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("分析请求必须为 JSON 对象");
	}
	const body = raw as Record<string, unknown>;
	for (const key of Object.keys(body)) {
		if (!ALLOWED_ANALYZE_KEYS.has(key)) {
			throw new Error(`不允许的请求字段: ${key}`);
		}
	}

	const selectionIds: string[] = [];
	const seenIds = new Set<string>();
	if (body.selectionIds !== undefined) {
		if (!Array.isArray(body.selectionIds)) {
			throw new Error("selectionIds 必须为数组");
		}
		if (body.selectionIds.length > MAX_SYMBOLS) {
			throw new Error(`单次组合分析最多支持 ${MAX_SYMBOLS} 个标的`);
		}
		for (const rawId of body.selectionIds) {
			const id = String(rawId || "").trim();
			if (!/^sel_[a-f0-9]{10,32}$/.test(id)) {
				throw new Error("包含无效的候选标识格式");
			}
			if (seenIds.has(id)) continue;
			seenIds.add(id);
			selectionIds.push(id);
		}
	}

	const symbols: string[] = [];
	const seen = new Set<string>();
	if (body.symbols !== undefined) {
		if (!Array.isArray(body.symbols)) {
			throw new Error("symbols 必须为数组");
		}
		if (body.symbols.length > MAX_SYMBOLS) {
			throw new Error(`单次组合分析最多支持 ${MAX_SYMBOLS} 个标的`);
		}
		for (const item of body.symbols) {
			const sym = normalizeBoardSymbol(item);
			if (!sym) throw new Error("包含无效的合约名称格式");
			if (seen.has(sym)) continue;
			seen.add(sym);
			symbols.push(sym);
		}
	}
	if (symbols.length === 0 && selectionIds.length === 0) {
		throw new Error("请至少选择 1 个有效合约标的进行组合分析");
	}

	const rawMode = String(body.mode || "rank").trim().toLowerCase() as PortfolioAiAnalysisMode;
	const mode: PortfolioAiAnalysisMode = VALID_MODES.has(rawMode) ? rawMode : "rank";
	const scope = normalizeBoardScope(body.scope);
	const assetClass = body.assetClass === "us_equity" ? "us_equity" : "crypto_perp";
	if (assetClass === "us_equity" && (scope === "cross" || mode === "cross_arb" || !getExchangeCapabilities(scope).supportsTradFiEquityPerp)) {
		throw new Error("美股永续必须选择支持的单一交易所");
	}
	const customFocus = typeof body.customFocus === "string" ? body.customFocus.trim().slice(0, 200) : undefined;
	const manifestVersion = Number.isInteger(Number(body.manifestVersion)) && Number(body.manifestVersion) >= 1
		? Number(body.manifestVersion)
		: (selectionIds.length ? 2 : 1);

	return {
		symbols,
		...(selectionIds.length ? { selectionIds } : {}),
		manifestVersion,
		scope,
		mode,
		assetClass,
		includeHoldings: body.includeHoldings !== false,
		includeMacro: body.includeMacro !== false,
		...(customFocus ? { customFocus } : {}),
		forceRefresh: body.forceRefresh === true,
	};
}

function pearsonSeries(a?: CorrelationSeries, b?: CorrelationSeries): number | null {
	if (!a || !b || a.end !== b.end || a.returns.length < 24 || a.returns.length !== b.returns.length) return null;
	const n = a.returns.length;
	const ma = a.returns.reduce((s, v) => s + v, 0) / n;
	const mb = b.returns.reduce((s, v) => s + v, 0) / n;
	let cov = 0;
	let va = 0;
	let vb = 0;
	for (let i = 0; i < n; i++) {
		const x = a.returns[i] - ma;
		const y = b.returns[i] - mb;
		cov += x * y;
		va += x * x;
		vb += y * y;
	}
	if (va <= 1e-16 || vb <= 1e-16) return null;
	const r = cov / Math.sqrt(va * vb);
	return Number.isFinite(r) ? Math.max(-1, Math.min(1, r)) : null;
}

function computeCorrelationMatrix(
	symbols: string[],
	seriesMap: Map<string, CorrelationSeries>,
): CorrelationMatrixPayload {
	const matrix: Array<Array<number | null>> = [];
	const highCorrelationPairs: Array<{ a: string; b: string; correlation: number }> = [];
	const adj = new Map<string, Set<string>>(symbols.map((s) => [s, new Set()]));

	for (let i = 0; i < symbols.length; i++) {
		const row: Array<number | null> = [];
		for (let j = 0; j < symbols.length; j++) {
			if (i === j) {
				row.push(1);
			} else {
				const r = pearsonSeries(seriesMap.get(symbols[i]), seriesMap.get(symbols[j]));
				row.push(r);
				if (j > i && r !== null && Math.abs(r) >= CORR_THRESHOLD) {
					highCorrelationPairs.push({ a: symbols[i], b: symbols[j], correlation: r });
					adj.get(symbols[i])!.add(symbols[j]);
					adj.get(symbols[j])!.add(symbols[i]);
				}
			}
		}
		matrix.push(row);
	}

	// Connected components = correlated risk clusters
	const visited = new Set<string>();
	const clusters: string[][] = [];
	for (const sym of symbols) {
		if (visited.has(sym)) continue;
		const comp: string[] = [];
		const q = [sym];
		visited.add(sym);
		while (q.length) {
			const cur = q.shift()!;
			comp.push(cur);
			for (const nxt of adj.get(cur) || []) {
				if (!visited.has(nxt)) {
					visited.add(nxt);
					q.push(nxt);
				}
			}
		}
		clusters.push(comp);
	}

	return {
		hours: QUANT_CORRELATION_POLICY.hours,
		threshold: CORR_THRESHOLD,
		symbols,
		matrix,
		highCorrelationPairs,
		clusters,
	};
}

function computeAtr14Pct(closedHourly: any[]): number | null {
	if (!Array.isArray(closedHourly) || closedHourly.length < 16) return null;
	const slice = closedHourly.slice(-16);
	const trs: number[] = [];
	for (let i = 1; i < slice.length; i++) {
		const h = Number(slice[i].h);
		const l = Number(slice[i].l);
		const prevC = Number(slice[i - 1].c);
		if (![h, l, prevC].every(Number.isFinite) || prevC <= 0) continue;
		trs.push(Math.max(h - l, Math.abs(h - prevC), Math.abs(l - prevC)));
	}
	if (trs.length < 10) return null;
	const atr = trs.slice(-14).reduce((s, v) => s + v, 0) / Math.min(14, trs.length);
	const lastC = Number(slice[slice.length - 1].c);
	if (!Number.isFinite(lastC) || lastC <= 0) return null;
	return Number(((atr / lastC) * 100).toFixed(3));
}

function computeVolatilityParityWeights(
	features: Array<{ symbol: string; atr14hPct: number | null; pairVolatility72hPct?: number | null }>,
	clusters: string[][],
): Map<string, number> {
	const clusterSizeBySym = new Map<string, number>();
	for (const c of clusters) {
		for (const sym of c) clusterSizeBySym.set(sym, Math.max(1, c.length));
	}
	const raw = new Map<string, number>();
	let sum = 0;
	for (const f of features) {
		const risk = f.pairVolatility72hPct === undefined ? f.atr14hPct : f.pairVolatility72hPct;
		if (risk === null || !Number.isFinite(risk) || risk <= 0) continue;
		const vol = Math.max(0.05, risk);
		const clusterPenalty = Math.sqrt(clusterSizeBySym.get(f.symbol) ?? 1);
		const score = 1 / (vol * clusterPenalty);
		raw.set(f.symbol, score);
		sum += score;
	}
	// Allocate integer tenths by largest remainder. Missing data always gets zero.
	const out = new Map(features.map(f => [f.symbol, 0]));
	if (sum <= 0) return out;
	const parts = [...raw].map(([symbol, score]) => {
		const scaled = score / sum * 1_000;
		return { symbol, units: Math.floor(scaled), remainder: scaled % 1 };
	}).sort((a, b) => b.remainder - a.remainder || a.symbol.localeCompare(b.symbol));
	const left = 1_000 - parts.reduce((total, item) => total + item.units, 0);
	parts.forEach((part, i) => out.set(part.symbol, (part.units + (i < left ? 1 : 0)) / 10));
	return out;
}

function summarizeVp(vp: ReturnType<typeof computeDynamicVolumeProfile>): string | null {
	if (!vp || !vp.available) return null;
	const posMap: Record<string, string> = {
		above_vah: "价格高于价值区上沿(VAH上方)",
		below_val: "价格低于价值区下沿(VAL下方)",
		inside_va: "价格位于价值区(VA)内部",
	};
	const migMap: Record<string, string> = {
		up: "价值区上移",
		down: "价值区下移",
		flat: "价值区走平",
	};
	const pos = posMap[vp.location] || vp.location;
	const mig = migMap[vp.pocMigration] || vp.pocMigration;
	return `${pos} · ${mig} · POC ${vp.poc}`;
}

function summarizeFlow(flow: ReturnType<typeof computeTradeflowFeatures>): string | null {
	if (!flow || !flow.available || flow.imbalance === null) return null;
	const imb = Number((flow.imbalance * 100).toFixed(1));
	const dir = imb >= 12 ? "主动买盘偏强" : imb <= -12 ? "主动卖盘偏强" : "主动买卖均衡";
	const div = flow.divergence ? ` · CVD背离(${flow.divergence})` : "";
	return `${dir}(失衡 ${imb >= 0 ? "+" : ""}${imb}%)${div}`;
}

function extractJsonObject(text: string): unknown {
	const trimmed = String(text || "").trim();
	try {
		return JSON.parse(trimmed);
	} catch {}
	const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
	if (fenced?.[1]) {
		try {
			return JSON.parse(fenced[1].trim());
		} catch {}
	}
	const start = trimmed.indexOf("{");
	const end = trimmed.lastIndexOf("}");
	if (start >= 0 && end > start) {
		return JSON.parse(trimmed.slice(start, end + 1));
	}
	throw new Error("模型未返回有效 JSON 结构");
}

function buildAnalysisPrompts(quant: DeterministicPortfolioQuantReport, customFocus?: string): {
	system: string;
	prompt: string;
} {
	const modeGuide: Record<PortfolioAiAnalysisMode, string> = {
		rank: "【模式：横向强弱优选】从候选篮中排出操作优先级，区分真突破/高流动性龙头与高位衰竭(RSI4H>72或10日分位>0.9)/追高陷阱；对高波动暴涨标的优先建议 gtx 回调挂单而非市价追单。",
		pair: "【模式：多空强弱配对对冲】寻找具备较高 72h 相关性但相对强弱明显分化的配对（Long 强势龙头 + Short 弱势跟跌），在 pairIdeas 中给出配对逻辑与风控失效条件，测算方向中性对冲思路。",
		parity: "【模式：风险平价与资金配比】参考 volatilityParityWeightPct（单所使用 ATR，跨所使用等名义双腿 72h 收益差波动率，均计入相关簇惩罚）。跨所单腿指标不能代表组合敞口，缺失样本不得推断分散效果。",
		funding: "【模式：资金费率拥挤度与避坑】重点评估 fundingAnnualizedPct 与 最近最多 90 次历史结算的费率 Z-Score（fundingCrowdingZ）：警示同向极度拥挤(|Z|>2)防踩踏，识别深度负费率潜在空头挤压机会。",
		cross_arb: "【模式：跨三所资金费率套利排雷】结合 crossArbSummary（最优做多所/做空所、归一化年化差、回本天数 breakEvenDays、入场价差 entryPriceSpreadBps、结算周期错配 settlementMismatch）筛选需人工复核的研究候选（假设双腿中间价收敛、总费用 12bps，未计滑点，严禁承诺收益），并在 venueHint 标明「多X所/空Y所」，重点排雷流动性差、回本周期过长或费率易反转的伪套利币。",
	};

	const system = [
		"你是 Quant.AI 的只读组合量化研究分析师。你没有任何下单工具，也绝不输出具体合约手数或杠杆指令。",
		"你必须严格基于输入 JSON 中的确定性快照与量化事实进行分析，禁止编造价格、成交额、费率或相关系数；字段为 null 表示数据缺失，不能当成 0。",
		"只输出一个合法 JSON 对象。不要 Markdown、额外解释、null 或空白文本。枚举只选一个原值。",
		"stance 取 bullish、bearish、neutral、cautious、market_neutral。role 取 core_long、core_short、hedge_long、hedge_short、watch、avoid。executionStyle 取 gtx、ioc_protected、wait、avoid。",
		"allocations 逐一覆盖 symbols，每个标的原样出现一次。suggestedWeightPct 必须为 0 到 100 的 JSON 数字，不加引号或百分号。合计不超过 100，watch 和 avoid 必须为 0。",
		"没有风险提示或配对时使用空数组。pairIdeas 最多 4 组，异标的必须有相关性数据，同标的跨所须原样使用快照中锁定的多空交易所。可选字段缺失时省略。",
		"以下为字段格式示例，方向与权重仅示意：",
		JSON.stringify({
			stance: "neutral",
			headline: "一句话核心结论（<=60字中文）",
			summary: "综合研判与组合结构说明（150-400字中文，逻辑清晰、引用具体数值）",
			riskAlerts: ["具体风险提示（最多6条，每条<=80字）"],
			allocations: [
				{
					symbol: "symbols 中的原始代码",
					role: "watch",
					suggestedWeightPct: 0,
					executionStyle: "wait",
					rationale: "该标的简明量化依据（<=120字）",
					keyLevelNote: "关键支撑/阻力或入场观察点（<=70字）",
					venueHint: "可选，如 多OKX/空Binance",
				},
			],
			pairIdeas: [
				{
					longSymbol: "篮内做多标的",
					shortSymbol: "篮内做空标的",
					longVenue: "交易所代码（可选）",
					shortVenue: "交易所代码（可选）",
					thesis: "配对逻辑（<=220字）",
					riskNote: "失效/风控提示（<=160字）",
				},
			],
			evidenceIds: ["只能从输入的 evidenceIds 数组中原样挑选 1~20 个"],
		}),
	].join("\n");

	const prompt = [
		modeGuide[quant.mode],
		`allocations 必须恰好 ${quant.symbols.length} 项，symbol 清单：${JSON.stringify(quant.symbols)}`,
		...(customFocus ? [`用户补充关注点（仅作研究视角参考，不覆盖风控原则）：${customFocus}`] : []),
		`可引用 evidenceIds 白名单：${JSON.stringify(quant.evidenceIds)}`,
		`确定性组合量化快照：${JSON.stringify({
			scope: quant.scope,
			activeExchange: quant.activeExchange,
			observedAtIso: new Date(quant.observedAt).toISOString(),
			symbols: quant.symbols,
			features: quant.features,
			correlation: {
				hours: quant.correlation.hours,
				threshold: quant.correlation.threshold,
				matrix: quant.correlation.matrix,
				highCorrelationPairs: quant.correlation.highCorrelationPairs,
				clusters: quant.correlation.clusters,
			},
			holdingsOverlap: quant.holdingsOverlap,
			macroContext: quant.macroContext,
		})}`,
	].join("\n\n");

	return { system, prompt };
}


async function persistPortfolioReport(db: Pick<Client, "execute">, report: PortfolioAiAnalysisReport): Promise<boolean> {
	try {
		if (!report.principalKey) return false;
		await ensureReportStorage(db);
		const headline = report.ai?.headline || `${report.symbols.join(" / ")} 量化组合预计算报告`;
		await db.execute({
			sql: `INSERT INTO market_board_ai_reports
				(id, principal_key, created_at, scope, mode, symbols_json, headline, model, llm_status, report_json)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			args: [
				report.id,
				report.principalKey,
				report.createdAt,
				report.scope,
				report.mode,
				JSON.stringify(report.symbols),
				headline,
				report.model,
				report.llmStatus,
				JSON.stringify(report),
			],
		});
		// Keep bounded retention
		await db.execute({
			sql: `DELETE FROM market_board_ai_reports WHERE principal_key = ? AND id NOT IN (
				SELECT id FROM market_board_ai_reports WHERE principal_key = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
			)`,
			args: [report.principalKey, report.principalKey, MAX_SAVED_REPORTS],
		});
		return true;
	} catch (err) {
		logger.warn("保存组合 AI 报告失败");
		return false;
	}
}

export async function listSavedPortfolioReports(
	db: Pick<Client, "execute">,
	limit = 15,
	principalKey = "default",
): Promise<Array<{ id: string; createdAt: string; scope: string; mode: string; symbols: string[]; headline: string; model: string | null; llmStatus: string }>> {
	try {
		const safeLimit = Math.max(1, Math.min(30, Math.floor(limit)));
		const res = await db.execute({
			sql: `SELECT id, created_at, scope, mode, symbols_json, headline, model, llm_status
				FROM market_board_ai_reports WHERE principal_key = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
			args: [principalKey, safeLimit],
		});
		return res.rows.map((r) => ({
			id: String(r.id),
			createdAt: String(r.created_at),
			scope: String(r.scope),
			mode: String(r.mode),
			symbols: JSON.parse(String(r.symbols_json || "[]")),
			headline: String(r.headline || ""),
			model: r.model ? String(r.model) : null,
			llmStatus: String(r.llm_status || "ok"),
		}));
	} catch {
		return [];
	}
}

export async function getSavedPortfolioReport(
	db: Pick<Client, "execute">,
	id: string,
	principalKey = "default",
): Promise<PortfolioAiAnalysisReport | null> {
	try {
		const res = await db.execute({
			sql: "SELECT report_json FROM market_board_ai_reports WHERE id = ? AND principal_key = ?",
			args: [id, principalKey],
		});
		if (!res.rows.length) return null;
		const report = JSON.parse(String(res.rows[0].report_json)) as PortfolioAiAnalysisReport;
		return report.principalKey === principalKey ? report : null;
	} catch {
		return null;
	}
}

export async function deleteSavedPortfolioReport(
	db: Pick<Client, "execute">,
	id: string,
	principalKey = "default",
): Promise<boolean> {
	try {
		const res = await db.execute({
			sql: "DELETE FROM market_board_ai_reports WHERE id = ? AND principal_key = ?",
			args: [id, principalKey],
		});
		if (!res.rowsAffected) return false;
		const reports = caches.get(db);
		if (reports) {
			for (const [key, value] of reports) if (value.report.id === id) reports.delete(key);
		}
		return (res.rowsAffected ?? 0) > 0;
	} catch {
		return false;
	}
}

function validateSynthesis(value: unknown, quant: DeterministicPortfolioQuantReport): AiPortfolioSynthesis {
	const ai = aiSynthesisSchema.parse(value);
	const expected = new Set(quant.symbols);
	const seen = new Set<string>();
	let total = 0;
	for (const item of ai.allocations) {
		if (!expected.has(item.symbol) || seen.has(item.symbol)) throw new Error("allocation_symbol");
		if (["watch", "avoid"].includes(item.role) && item.suggestedWeightPct !== 0) throw new Error("inactive_weight");
		seen.add(item.symbol);
		total += item.suggestedWeightPct;
	}
	if (seen.size !== expected.size) throw new Error("allocation_coverage");
	if (total > 100 + 1e-8) throw new Error("allocation_total");
	const venue = (name?: string) => name?.trim().toLowerCase().replace(/^gate\.io$/, "gate");
	for (const pair of ai.pairIdeas ?? []) {
		if (!expected.has(pair.longSymbol) || !expected.has(pair.shortSymbol)) throw new Error("pair_symbol");
		const li = quant.symbols.indexOf(pair.longSymbol);
		const ri = quant.symbols.indexOf(pair.shortSymbol);
		const l = quant.features[li];
		const r = quant.features[ri];
		if (li !== ri && quant.correlation.matrix[li]?.[ri] == null) throw new Error("missing_pair_correlation");
		if (l === r) {
			const arb = l.crossArbSummary;
			if (!arb || venue(pair.longVenue) !== arb.longExchange || venue(pair.shortVenue) !== arb.shortExchange) {
				throw new Error("pair_venue");
			}
		} else if ((pair.longVenue && venue(pair.longVenue) !== l.exchange) ||
			(pair.shortVenue && venue(pair.shortVenue) !== r.exchange)) throw new Error("pair_venue");
	}
	const evidenceIds = [...new Set(ai.evidenceIds.filter(id => quant.evidenceIds.includes(id)))];
	if (!evidenceIds.length) throw new Error("missing_evidence");
	return { ...ai, evidenceIds, pairIdeas: ai.pairIdeas ?? [] };
}

function classifyValidationFailure(err: unknown): {
	code: LlmFallbackReasonCode;
	stage: LlmFallbackStage;
	message: string;
	issue?: PortfolioAiAnalysisReport["llmValidationIssue"];
} {
	if (err instanceof z.ZodError) {
		// The schema contains only fixed object keys and array offsets. Do not
		// persist messages, offending values, request contents or provider errors.
		const first = err.issues[0];
		return {
			code: "schema_mismatch", stage: "validate", message: "模型输出结构不符合校验规范，已返回量化报告。",
			issue: first ? { path: first.path.join(".") || "$", code: first.code } : undefined,
		};
	}
	const msg = err instanceof Error ? err.message : "";
	if (msg === "模型未返回有效 JSON 结构" || err instanceof SyntaxError) {
		return { code: "json_parse_error", stage: "parse", message: "模型未返回合法 JSON 结构，已返回量化报告。" };
	}
	if (msg === "missing_evidence") {
		return { code: "evidence_mismatch", stage: "validate", message: "模型引用证据不在本次快照白名单中，已返回量化报告。",
			issue: { path: "evidenceIds", code: msg } };
	}
	if (msg === "pair_venue" || msg === "pair_symbol" || msg === "missing_pair_correlation") {
		return { code: "legs_mismatch", stage: "validate", message: "模型输出的配对/双腿方向与锁定快照不一致，已返回量化报告。",
			issue: { path: "pairIdeas", code: msg } };
	}
	if (msg === "allocation_symbol" || msg === "allocation_coverage" || msg === "allocation_total" || msg === "inactive_weight") {
		return { code: "schema_mismatch", stage: "validate", message: "模型权重或标的覆盖未通过校验，已返回量化报告。",
			issue: { path: "allocations", code: msg } };
	}
	return { code: "llm_unavailable", stage: "provider", message: "模型不可用或报告未通过校验，已返回量化报告。" };
}

function buildQuantCoverage(
	features: QuantSymbolFeaturePack[],
	correlation: CorrelationMatrixPayload,
	mode: PortfolioAiAnalysisMode,
): QuantCoverageSummary {
	const missingSymbols: Array<{ symbol: string; missingFields: string[] }> = [];
	const affected = new Set<string>();
	const blocking: string[] = [];

	for (const f of features) {
		const missing: string[] = [];
		if (f.price === null) {
			missing.push("price");
			affected.add("price");
		}
		if (!f.atr14hPct) {
			missing.push("atr14hPct");
			affected.add("volatilityParityWeightPct");
		}
		if (f.pairVolatility72hPct === null) {
			missing.push("pairVolatility72hPct");
			affected.add("volatilityParityWeightPct");
			affected.add("correlation");
		}
		if (mode === "cross_arb" && !f.crossArbSummary) {
			missing.push("crossArbSummary");
			affected.add("crossArbSummary");
		}
		if (mode === "funding" && (f.fundingRate === null || f.fundingCrowdingZ === null)) {
			if (f.fundingRate === null) missing.push("fundingRate");
			if (f.fundingCrowdingZ === null) missing.push("fundingCrowdingZ");
			affected.add("fundingCrowding");
		}
		if (missing.length) missingSymbols.push({ symbol: f.symbol, missingFields: missing });
	}
	if (mode === "pair" && !correlation.matrix.some((row, i) => row.some((r, j) => i !== j && r !== null))) {
		affected.add("correlation");
		blocking.push("相关性样本不足");
	}
	if (missingSymbols.length) {
		blocking.push(`部分标的缺少必要量化数据（${missingSymbols.map((m) => m.symbol).join(", ")}）`);
	}
	return {
		total: features.length,
		complete: features.length - missingSymbols.length,
		missingSymbols,
		affectedMetrics: [...affected],
		canRunLlm: blocking.length === 0,
		blockingReasons: blocking,
	};
}

export interface PortfolioQuantComputation {
	request: PortfolioAiAnalysisRequest;
	quant: DeterministicPortfolioQuantReport;
	holdings: Awaited<ReturnType<typeof readBoardHoldings>>;
	marketDeadline: number;
	startedAt: number;
	activeExchange: MarketBoardExchange;
	principalKey: string;
	cacheKey: string;
}

interface InternalQuantOptions {
	preloadedHoldings?: Awaited<ReturnType<typeof readBoardHoldings>>;
	precomputedModelVersion?: string;
}

export async function computeBoardPortfolioQuant(
	rawRequest: unknown,
	deps: PortfolioAnalyzerDeps = {},
	internal: InternalQuantOptions = {},
): Promise<PortfolioQuantComputation> {
	const request = parsePortfolioAiRequest(rawRequest);
	const nowFn = deps.now ?? Date.now;
	const startedAt = nowFn();
	const activeExchange = deps.activeExchange ?? getExchangeType();
	const primaryVenue: MarketBoardExchange = request.scope === "cross" ? activeExchange : request.scope;

	deps.signal?.throwIfAborted();
	const holdings = internal.preloadedHoldings !== undefined
		? internal.preloadedHoldings
		: (request.includeHoldings
			? await whileConnected(readBoardHoldings(deps.db, activeExchange, request.assetClass ?? "crypto_perp"), deps.signal)
			: []);
	deps.signal?.throwIfAborted();
	const activeHoldings = holdings?.slice(0, 12) ?? [];
	const principalKey = deps.principalKey || "default";
	const envNetwork = quantEnvironment().network;
	const modelVersionHint = internal.precomputedModelVersion !== undefined
		? internal.precomputedModelVersion
		: ((await whileConnected(readRuntimeLlmConfig().catch(() => ({ modelName: process.env.AI_MODEL_NAME || "" })), deps.signal)).modelName || "");
	// Preserve exact candidate order, selectionIds/versions, principal, network, model & holdings version.
	const cacheKey = buildPortfolioCacheKey({
		principalKey,
		network: envNetwork,
		modelVersion: modelVersionHint,
		activeExchange,
		request,
		holdings,
	});

	// Stage 1: Deterministic multi-venue + quant pre-computation
	const equity = request.assetClass === "us_equity";
	const allVenues = equity ? null : await whileConnected(fetchAllVenuesBoardSnapshots(), deps.signal);
	const equitySnapshot = equity ? await whileConnected(fetchVenueBoardSnapshot(primaryVenue), deps.signal) : null;
	deps.signal?.throwIfAborted();

	const venueRow = (venue: MarketBoardExchange, symbol: string) => {
		const rows = allVenues ? allVenues[venue].rows : venue === primaryVenue ? equitySnapshot?.equities ?? [] : [];
		return rows.find(row => row.symbol === symbol && row.assetClass === request.assetClass &&
			recent(row.observedAt, MAX_QUOTE_AGE_MS));
	};

	// Resolve locked selectionIds (v2) with ZERO silent leg swaps, reversals, or drops.
	let resolvedSymbols = [...request.symbols];
	const lockedCrossBySym = new Map<string, CrossExchangeArbRow>();
	const lockedRowBySym = new Map<string, MarketBoardRow>();
	const resolveItemBySym = new Map<string, SelectionResolveItem>();
	let selectionAudit: DeterministicPortfolioQuantReport["selectionAudit"] | undefined;

	if (request.selectionIds?.length) {
		const resolved = await resolveBoardSelections(
			{
				selectionIds: request.selectionIds,
				scope: request.scope,
				assetClass: request.assetClass,
			},
			{
				principalKey,
				now: Date.now(),
				allVenues,
				singleVenueSnapshots: equitySnapshot ? { [primaryVenue]: equitySnapshot } : undefined,
			},
		);
		const orderedSyms: string[] = [];
		const seenOrdered = new Set<string>();
		for (let i = 0; i < resolved.response.items.length; i++) {
			const item = resolved.response.items[i];
			if (item.status === "selection_expired") {
				throw new SelectionValidationError("候选快照已过期，请刷新榜单后重新选择。", 409);
			}
			if (item.reasonCode === "scope_mismatch" || item.reasonCode === "asset_class_mismatch") {
				throw new SelectionValidationError(item.reason, 422);
			}
			const symKey = item.symbol || request.symbols[i] || item.inputId;
			if (seenOrdered.has(symKey)) {
				throw new SelectionValidationError(`单次分析同标的仅允许保留 1 个候选方向: ${symKey}`, 422);
			}
			seenOrdered.add(symKey);
			orderedSyms.push(symKey);
			resolveItemBySym.set(symKey, item);
			const directed = item.selectionId ? resolved.directedPairs.get(item.selectionId) : undefined;
			if (directed) {
				lockedCrossBySym.set(symKey, directed);
				const longRow = venueRow(directed.longExchange, directed.symbol);
				if (longRow) lockedRowBySym.set(symKey, longRow);
			}
			const single = item.selectionId ? resolved.singleRows.get(item.selectionId) : undefined;
			if (single) lockedRowBySym.set(symKey, single);
		}
		if (orderedSyms.length) resolvedSymbols = orderedSyms;
		selectionAudit = {
			manifestVersion: request.manifestVersion ?? 2,
			legacyReselected: false,
			items: resolved.response.items,
		};
	} else {
		const crossArbList = allVenues ? sharedCrossRows(allVenues, { excludeStablecoins: false }) : [];
		for (const r of crossArbList) lockedCrossBySym.set(r.symbol, r);
		if (request.scope === "cross") {
			selectionAudit = {
				manifestVersion: 1,
				legacyReselected: true,
				items: resolvedSymbols.map((sym) => ({
					inputId: sym,
					selectionId: null,
					candidateKey: null,
					symbol: sym,
					status: lockedCrossBySym.has(sym) ? "legacy_reselect_required" : "unavailable",
					reasonCode: lockedCrossBySym.has(sym) ? "legacy_reselect_required" : "unsupported_instrument",
					reason: lockedCrossBySym.has(sym)
						? "旧版跨所请求未锁定来源快照，已按当前默认费率规则重筛（不可直接用于执行试算）。"
						: "当前交易所公开行情中未找到该标的。",
					original: null,
					current: null,
					alternateCandidate: null,
				})),
			};
		}
	}

	const pickVenueRow = (symbol: string) => {
		if (request.selectionIds?.length) {
			return lockedRowBySym.get(symbol);
		}
		if (request.scope !== "cross") return venueRow(primaryVenue, symbol);
		const arb = lockedCrossBySym.get(symbol);
		if (arb) return venueRow(arb.longExchange, symbol);
		if (request.mode === "cross_arb") return undefined;
		const hits = (["binance", "okx", "gate"] as const).map(ex => venueRow(ex, symbol)).filter(Boolean);
		return hits.length >= 2 ? venueRow(primaryVenue, symbol) ?? hits[0] : undefined;
	};

	const readCandles = deps.candlesReader ?? fetchPublicHourlyCandles;
	const readFundingHist = deps.fundingHistoryReader ?? fetchPublicFundingHistory;
	const candlesBySym = new Map<string, any[]>();
	const fundingStatsBySym = new Map<string, ReturnType<typeof computeFundingCrowdingStats>>();
	const candidates = new Map(resolvedSymbols.map(sym => [sym, pickVenueRow(sym)]));
	const quoteDeadline = (row: MarketBoardRow) => Math.min(
		row.observedAt + MAX_QUOTE_AGE_MS,
		row.bookAt === undefined ? Infinity : row.bookAt + MAX_QUOTE_AGE_MS,
		row.fundingAt === undefined ? Infinity : row.fundingAt + MAX_FUNDING_AGE_MS,
		row.fundingRate === null ? Infinity : row.nextFundingTimeMs ?? Infinity,
	);
	const validUntil = new Map<string, number>();
	for (const [symbol, row] of candidates) {
		if (!row) continue;
		const arb = lockedCrossBySym.get(symbol);
		const legs = arb ? [venueRow(arb.longExchange, symbol), venueRow(arb.shortExchange, symbol)] : [];
		validUntil.set(symbol, Math.min(quoteDeadline(row), ...legs.map(leg => leg ? quoteDeadline(leg) : 0)));
	}
	const jobs = new Map<string, MarketBoardRow>();
	const seriesKey = (row: MarketBoardRow) => [row.exchange, row.assetClass, row.contract || row.symbol].join(":");
	const fundingKeys = new Set<string>();
	for (const [sym, row] of candidates) {
		if (!row) continue;
		jobs.set(seriesKey(row), row);
		fundingKeys.add(seriesKey(row));
		const pair = request.scope === "cross" && lockedCrossBySym.get(sym);
		const short = pair && venueRow(pair.shortExchange, sym);
		if (short) jobs.set(seriesKey(short), short);
	}
	for (const held of activeHoldings) {
		const row = venueRow(activeExchange, held.symbol);
		if (row) jobs.set(seriesKey(row), row);
	}
	const queue = [...jobs.values()];
	async function loadSeries() {
		while (queue.length) {
			if (deps.signal?.aborted) return;
			const row = queue.shift()!;
			const sym = row.symbol;
			const [candles, hist] = await Promise.all([
				readCandles(row.exchange, sym).catch(() => []),
				fundingKeys.has(seriesKey(row)) ? readFundingHist(row.exchange, sym).catch(() => []) : Promise.resolve([]),
			]);
			if (deps.signal?.aborted) return;
			if (candles.length) candlesBySym.set(seriesKey(row), candles);
			if (hist.length) fundingStatsBySym.set(sym, computeFundingCrowdingStats(sym, hist));
		}
	}
	const [macroOptions, latestNews] = await whileConnected(Promise.all([
		request.includeMacro ? fetchBoardOptionsMacro().catch(() => null) : Promise.resolve(null),
		request.includeMacro && deps.db ? getLatestValidNewsInsightSnapshot(deps.db as any).catch(() => null) : Promise.resolve(null),
		loadSeries(), loadSeries(),
	]), deps.signal);
	deps.signal?.throwIfAborted();
	const observedAt = nowFn();
	const marketDeadline = Math.min(...validUntil.values());
	for (const [sym, until] of validUntil) {
		if (Date.now() >= until) candidates.set(sym, undefined);
	}
	const byContract = new Map<string, CorrelationSeries>();
	for (const [sym, rawCandles] of candlesBySym.entries()) {
		try {
			byContract.set(sym, correlationSeries(rawCandles, observedAt));
		} catch {}
	}

	const corrSeriesMap = new Map<string, CorrelationSeries>();
	const pairedVolatility = new Map<string, number>();
	for (const [sym, row] of candidates) {
		const series = row && byContract.get(seriesKey(row));
		if (!series) continue;
		if (request.scope !== "cross") {
			corrSeriesMap.set(sym, series);
			continue;
		}
		// Equal notional per leg, normalized by gross exposure. correlationSeries
		// already enforces the same 73 consecutive closed hourly prices per leg.
		const pair = lockedCrossBySym.get(sym);
		const shortRow = pair && venueRow(pair.shortExchange, sym);
		const short = shortRow && byContract.get(seriesKey(shortRow));
		if (!short || series.end !== short.end || series.returns.length !== short.returns.length) continue;
		const returns = series.returns.map((v, i) => (v - short.returns[i]) / 2);
		const mean = returns.reduce((s, r) => s + r, 0) / returns.length;
		const variance = returns.reduce((s, r) => s + (r - mean) ** 2, 0) / (returns.length - 1);
		pairedVolatility.set(sym, Number((100 * Math.sqrt(variance)).toFixed(6)));
		corrSeriesMap.set(sym, { end: series.end, hash: `${series.hash}:${short.hash}`, returns });
	}
	const correlation = computeCorrelationMatrix(resolvedSymbols, corrSeriesMap);

	const rawFeatures: Array<Omit<QuantSymbolFeaturePack, "volatilityParityWeightPct">> = resolvedSymbols.map((sym) => {
		const row = candidates.get(sym);
		const rawCandles = row ? candlesBySym.get(seriesKey(row)) ?? [] : [];
		let closedHourly: any[] = [];
		try {
			closedHourly = closedRegimeCandles(rawCandles, 3_600_000, observedAt, 24);
		} catch {
			closedHourly = [];
		}
		const htf = closedHourly.length >= 120 ? computeHigherTimeframeExhaustion(closedHourly) : undefined;
		const atr14hPct = computeAtr14Pct(closedHourly);
		const lastPrice = row?.price ?? 0;
		const atrAbs = atr14hPct !== null && lastPrice > 0 ? (lastPrice * atr14hPct) / 100 : undefined;
		const vp =
			closedHourly.length >= 24 && lastPrice > 0
				? computeDynamicVolumeProfile(closedHourly.slice(-72), { intervalSec: 3600, atr: atrAbs, price: lastPrice })
				: null;
		const flow =
			closedHourly.length >= 24
				? computeTradeflowFeatures(closedHourly.slice(-72), 3600, { atr: atrAbs })
				: { available: false, imbalance: 0, divergence: "none" as const };
		const crowd = row ? fundingStatsBySym.get(sym) ?? null : null;
		const arb = row ? lockedCrossBySym.get(sym) : undefined;
		const resolvedItem = resolveItemBySym.get(sym);
		const selectedVsAnalyzed: SelectedVsAnalyzedDiff | null = resolvedItem && resolvedItem.selectionId
			? {
				selectionId: resolvedItem.selectionId,
				candidateKey: resolvedItem.candidateKey || "",
				status: resolvedItem.status,
				reasonCode: resolvedItem.reasonCode,
				selectedAt: resolvedItem.original?.observedAt ?? observedAt,
				analyzedAt: observedAt,
				longExchange: resolvedItem.original?.longExchange ?? arb?.longExchange,
				shortExchange: resolvedItem.original?.shortExchange ?? arb?.shortExchange,
				selectedPrice: resolvedItem.original?.price ?? null,
				analyzedPrice: row?.price ?? null,
				selectedEntrySpreadBps: resolvedItem.original?.entryPriceSpreadBps ?? null,
				analyzedEntrySpreadBps: arb?.entryPriceSpreadBps ?? null,
				selectedAnnualizedSpreadPct: resolvedItem.original?.annualizedSpreadPct ?? null,
				analyzedAnnualizedSpreadPct: arb?.annualizedSpreadPct ?? null,
				fundingDirectionFlipped: resolvedItem.reasonCode === "funding_direction_reversed",
				priceDirectionFlipped: resolvedItem.reasonCode === "price_edge_reversed",
			}
			: null;

		const candleSourceScope: QuantSymbolFeaturePack["candleSourceScope"] =
			!row || !closedHourly.length
				? "unavailable"
				: request.scope === "cross"
					? (arb ? "long_leg_reference_only" : "single_venue_reference")
					: "exact_single";

		return {
			symbol: sym,
			observedAt: row?.observedAt ?? null,
			exchange: row?.exchange ?? primaryVenue,
			assetClass: request.assetClass ?? "crypto_perp",
			candidateKey: resolvedItem?.candidateKey ?? row?.candidateKey ?? arb?.candidateKey,
			selectionId: resolvedItem?.selectionId ?? row?.selectionId ?? arb?.selectionId,
			selectionStatus: resolvedItem?.status ?? (row ? "unchanged" : "unavailable"),
			selectionReasonCode: resolvedItem?.reasonCode ?? (row ? "ok" : "unsupported_instrument"),
			selectedVsAnalyzed,
			instrumentRef: row?.instrumentRef,
			longInstrumentRef: arb?.longInstrumentRef,
			shortInstrumentRef: arb?.shortInstrumentRef,
			candleSourceVenue: row && closedHourly.length ? row.exchange : null,
			candleSourceScope,
			price: row?.price ?? null,
			priceChange24h: row?.priceChange24h ?? null,
			priceChange1h: row?.priceChange1h ?? null,
			priceChange5m: row?.priceChange5m ?? null,
			quoteVolume24h: row?.quoteVolume24h ?? null,
			spreadBps: row?.spreadBps ?? null,
			fundingRate: row?.fundingRate ?? null,
			fundingIntervalHours: row?.fundingIntervalHours ?? 8,
			fundingAnnualizedPct: row?.fundingAnnualizedPct ?? null,
			fundingSamples: crowd?.sampleCount ?? 0,
			fundingCrowdingZ: crowd && crowd.sampleCount >= 20 ? Number(crowd.zScore.toFixed(2)) : null,
			fundingMeanPerSettlement: crowd && crowd.sampleCount > 0 ? Number((crowd.mean30d * 100).toFixed(4)) : null,
			openInterestUsd: row?.openInterestUsd ?? null,
			rsi4h: htf?.rsi4h ?? null,
			rangePos10d: closedHourly.length >= 240 ? htf?.rangePos10d ?? null : null,
			atr14hPct,
			...(request.scope === "cross" ? { pairVolatility72hPct: pairedVolatility.get(sym) ?? null } : {}),
			vpPosition: summarizeVp(vp),
			flowBias: summarizeFlow(flow as any),
			crossArbSummary: arb && (arb.annualizedSpreadPct !== null || arb.entryPriceSpreadBps !== null)
				? {
						longExchange: arb.longExchange,
						shortExchange: arb.shortExchange,
						annualizedSpreadPct: arb.annualizedSpreadPct,
						breakEvenDays: arb.breakEvenDays,
						entryPriceSpreadBps: arb.entryPriceSpreadBps,
						settlementMismatch: arb.settlementMismatch,
					}
				: null,
			evidenceId: `sym-${sym}`,
		};
	});

	const parityWeights = computeVolatilityParityWeights(rawFeatures, correlation.clusters);
	const features: QuantSymbolFeaturePack[] = rawFeatures.map((f) => ({
		...f,
		volatilityParityWeightPct: parityWeights.get(f.symbol) ?? 0,
	}));

	const overlaps: HoldingOverlapItem[] = [];
	if (request.includeHoldings && activeHoldings.length > 0) {
		for (const sym of resolvedSymbols) {
			const paired = request.scope === "cross";
			for (const held of activeHoldings) {
				const heldRow = venueRow(activeExchange, held.symbol);
				const same = sym === held.symbol && !!heldRow && !!candidates.get(sym);
				const r = !paired && same && candidates.get(sym)?.exchange === activeExchange
					? 1 : pearsonSeries(corrSeriesMap.get(sym), heldRow && byContract.get(seriesKey(heldRow)));
				const highOverlap = same || (r !== null && Math.abs(r) >= CORR_THRESHOLD);
				const signedOverlap =
					r !== null && paired
						? Number(((held.side === "long" ? 1 : -1) * r).toFixed(3))
						: null;
				overlaps.push({
					candidateSymbol: sym,
					heldSymbol: held.symbol,
					heldSide: held.side,
					correlation72h: r,
					highOverlap,
					candidateDirection: "neutral",
					signedOverlap,
				});
			}
		}
	}

	const optionsSummary = macroOptions
		? [
				macroOptions.btc?.nearestExpiry
					? `BTC期权(到期${macroOptions.btc.nearestExpiry.expiry}): IV=${macroOptions.btc.nearestExpiry.atmIv ?? "--"} RR25=${macroOptions.btc.nearestExpiry.rr25 ?? "--"} MaxPain=${macroOptions.btc.nearestExpiry.maxPain ?? "--"}`
					: null,
				macroOptions.eth?.nearestExpiry
					? `ETH期权(到期${macroOptions.eth.nearestExpiry.expiry}): IV=${macroOptions.eth.nearestExpiry.atmIv ?? "--"} RR25=${macroOptions.eth.nearestExpiry.rr25 ?? "--"} MaxPain=${macroOptions.eth.nearestExpiry.maxPain ?? "--"}`
					: null,
			]
				.filter(Boolean)
				.join(" | ") || null
		: null;

	const evidenceIds = [
		"correlation-matrix",
		...(request.includeHoldings && holdings ? ["holdings-overlap"] : []),
		...(optionsSummary ? ["macro-options"] : []),
		...(latestNews ? ["macro-news"] : []),
		...features.map((f) => f.evidenceId),
	];

	const snapshotId = createHash("sha256")
		.update(JSON.stringify({ observedAt, scope: request.scope, symbols: resolvedSymbols, selectionIds: request.selectionIds ?? null, mode: request.mode }))
		.digest("hex")
		.slice(0, 16);

	const quantCoverage = buildQuantCoverage(features, correlation, request.mode);

	const quant: DeterministicPortfolioQuantReport = {
		snapshotId,
		observedAt,
		scope: request.scope,
		activeExchange,
		mode: request.mode,
		symbols: resolvedSymbols,
		features,
		correlation,
		holdingsOverlap: {
			checked: request.includeHoldings === true && holdings !== null,
			coverage: !request.includeHoldings ? "off" : !holdings ? "unavailable" :
				holdings.length > activeHoldings.length || overlaps.some(item => item.correlation72h === null) ? "partial" : "complete",
			activeHoldingsCount: holdings?.length ?? 0,
			overlaps: overlaps.filter((o) => o.highOverlap).slice(0, 16),
			warningCount: overlaps.filter((o) => o.highOverlap).length,
		},
		macroContext: {
			optionsSummary,
			newsSummary: latestNews?.summary ? String(latestNews.summary).slice(0, 260) : null,
			newsDirection: latestNews?.direction ?? null,
		},
		evidenceIds,
		quantCoverage,
		...(selectionAudit ? { selectionAudit } : {}),
	};

	return { request, quant, holdings, marketDeadline, startedAt, activeExchange, principalKey, cacheKey };
}

export async function analyzeBoardPortfolio(
	rawRequest: unknown,
	deps: PortfolioAnalyzerDeps = {},
): Promise<PortfolioAiAnalysisReport> {
	const parsed = parsePortfolioAiRequest(rawRequest);
	const nowFn = deps.now ?? Date.now;
	const activeExchange = deps.activeExchange ?? getExchangeType();
	const principalKey = deps.principalKey || "default";
	const envNetwork = quantEnvironment().network;
	const modelVersionHint = (await whileConnected(readRuntimeLlmConfig().catch(() => ({ modelName: process.env.AI_MODEL_NAME || "" })), deps.signal)).modelName || "";
	const holdings = parsed.includeHoldings ? await whileConnected(
		readBoardHoldings(deps.db, activeExchange, parsed.assetClass ?? "crypto_perp"), deps.signal,
	) : [];
	const boardDb = deps.boardDb ?? deps.db;
	const owner = boardDb ?? withoutDb;
	const reportCache: ReportCache = caches.get(owner) ?? new Map();
	caches.set(owner, reportCache);
	const preCacheKey = buildPortfolioCacheKey({
		principalKey,
		network: envNetwork,
		modelVersion: modelVersionHint,
		activeExchange,
		request: parsed,
		holdings,
	});

	if (!parsed.forceRefresh) {
		const cached = reportCache.get(preCacheKey);
		if (cached && nowFn() >= cached.report.quant.observedAt && nowFn() < cached.expiresAt) {
			const hit = { ...cached.report, cached: true, llmAttempted: false };
			deps.onStage?.({ stage: "quant", quant: hit.quant });
			deps.onStage?.({ stage: "complete", report: hit });
			return hit;
		}
	}

	const computed = await computeBoardPortfolioQuant(rawRequest, deps, {
		preloadedHoldings: holdings,
		precomputedModelVersion: modelVersionHint,
	});
	const { request, quant, marketDeadline, startedAt, cacheKey } = computed;
	const resolvedSymbols = quant.symbols;
	const features = quant.features;
	const correlation = quant.correlation;

	// Immediately notify Stage 1 completion so UI can render quant cards + correlation heatmap!
	deps.onStage?.({ stage: "quant", quant });

	// Stage 2: Read-only LLM synthesis (default runtime AI_MODEL_NAME)
	let ai: AiPortfolioSynthesis | null = null;
	let llmStatus: "ok" | "fallback_quant_only" = "fallback_quant_only";
	let llmFallbackReason: string | undefined;
	let llmFallbackCode: LlmFallbackReasonCode | undefined;
	let llmFallbackStage: LlmFallbackStage | undefined;
	let llmValidationIssue: PortfolioAiAnalysisReport["llmValidationIssue"];
	let llmAttempted = false;
	let llmFinishReason: PortfolioAiAnalysisReport["llmFinishReason"];
	let llmBilledInvalid = false;
	let modelUsed: string | null = null;
	let usage: { inputTokens: number | null; outputTokens: number | null } | null = null;

	const { system, prompt } = buildAnalysisPrompts(quant, request.customFocus);

	let timedOut = false;
	try {
		const coverage = quant.quantCoverage;
		if (coverage && !coverage.canRunLlm) {
			const msg = coverage.blockingReasons.includes("相关性样本不足") && coverage.missingSymbols.length === 0
				? "相关性样本不足"
				: "行情或历史样本不足，已跳过模型分析。";
			throw new AnalysisUnavailable(msg, "insufficient_samples", "precheck");
		}
		const llmConfig = await whileConnected(readRuntimeLlmConfig(), deps.signal);
		deps.signal?.throwIfAborted();
		modelUsed = llmConfig.modelName;
		let provider = "";
		if (!deps.llmTransport) {
			if (!llmConfig.apiKey) throw new AnalysisUnavailable("未配置模型，已返回量化报告。", "model_not_configured", "precheck");
			provider = createHash("sha256").update(JSON.stringify([llmConfig.baseUrl, llmConfig.apiKey])).digest("hex");
			if (provider !== boardProvider) {
				boardProvider = provider;
				boardRetryAt = 0;
			}
			const retryAt = Math.max(boardRetryAt, await whileConnected(inspectProviderRetryAt(llmConfig), deps.signal));
			if (retryAt > nowFn()) throw new AnalysisUnavailable("模型服务冷却中，已返回量化报告。", "provider_cooldown", "precheck");
		}

		// Quote freshness is evaluated against wall-clock `Date.now()` because `nowFn()` may be candle-aligned in tests.
		if (Date.now() >= marketDeadline) throw new AnalysisUnavailable("行情已过期，请刷新后重试。", "quote_expired", "precheck");
		const controller = new AbortController();
		deps.signal?.throwIfAborted();
		const cancel = () => controller.abort();
		deps.signal?.addEventListener("abort", cancel, { once: true });
		const timeout = setTimeout(() => {
			timedOut = true;
			controller.abort();
		}, deps.modelTimeoutMs ?? 55_000);
		let rawText = "";
		try {
			if (deps.llmTransport) {
				llmAttempted = true;
				const out = await whileConnected(deps.llmTransport({
					system,
					prompt,
					modelName: llmConfig.modelName,
					signal: controller.signal,
				}), controller.signal);
				rawText = out.text;
				llmFinishReason = safeFinishReason(out.finishReason);
				modelUsed = out.model || llmConfig.modelName;
				usage = { inputTokens: out.inputTokens ?? null, outputTokens: out.outputTokens ?? null };
			} else {
				const openai = createOpenAIClient(llmConfig);
				const model = openai.chat(llmConfig.modelName);
				llmAttempted = true;
				const result = await whileConnected(generateText({
					model,
					system,
					prompt,
					temperature: 0.2,
					maxRetries: 0,
					maxOutputTokens: 4096,
					abortSignal: controller.signal,
				}), controller.signal);
				rawText = result.text || "";
				llmFinishReason = safeFinishReason(result.finishReason);
				const norm = normalizeLlmUsage((result as any).usage);
				usage = {
					inputTokens: norm.inputTokens ?? null,
					outputTokens: norm.outputTokens ?? null,
				};
			}
		} catch (providerErr) {
			if (!deps.llmTransport && provider === boardProvider && !controller.signal.aborted) {
				boardRetryAt = Math.max(boardRetryAt, nowFn() + providerFailureDelay(providerErr));
			}
			deps.signal?.throwIfAborted();
			if (timedOut) {
				throw new AnalysisUnavailable("模型响应超时，已返回量化报告。", "llm_timeout", "provider");
			}
			const status = Number((providerErr as any)?.statusCode ?? (providerErr as any)?.status ?? 0);
			const errTxt = String((providerErr as any)?.message || "").toLowerCase();
			if (status === 429 || status === 402 || /quota|insufficient.*balance|rate.?limit|budget/.test(errTxt)) {
				throw new AnalysisUnavailable("模型额度或限流受限，已返回量化报告。", "budget_exceeded", "provider");
			}
			throw new AnalysisUnavailable("模型不可用或报告未通过校验，已返回量化报告。", "llm_unavailable", "provider");
		} finally {
			deps.signal?.removeEventListener("abort", cancel);
			clearTimeout(timeout);
		}

		try {
			ai = validateSynthesis(extractJsonObject(rawText), quant);
			llmStatus = "ok";
		} catch (valErr) {
			const hasUsage = Boolean(usage && ((usage.inputTokens ?? 0) > 0 || (usage.outputTokens ?? 0) > 0)) || rawText.length > 0;
			if (hasUsage) llmBilledInvalid = true;
			const classified = classifyValidationFailure(valErr);
			llmValidationIssue = classified.issue;
			throw new AnalysisUnavailable(classified.message, classified.code, classified.stage);
		}
	} catch (error) {
		deps.signal?.throwIfAborted();
		if (error instanceof AnalysisUnavailable) {
			llmFallbackReason = error.message;
			llmFallbackCode = error.code;
			llmFallbackStage = error.stage;
		} else if (timedOut) {
			llmFallbackReason = "模型响应超时，已返回量化报告。";
			llmFallbackCode = "llm_timeout";
			llmFallbackStage = "provider";
		} else {
			llmFallbackReason = "模型不可用或报告未通过校验，已返回量化报告。";
			llmFallbackCode = "llm_unavailable";
			llmFallbackStage = "provider";
		}
		ai = null;
		llmStatus = "fallback_quant_only";
	}

	deps.signal?.throwIfAborted();
	let storageFailed = false;
	const report: PortfolioAiAnalysisReport = {
		id: `mbar_${randomUUID().slice(0, 12)}`,
		createdAt: new Date(nowFn()).toISOString(),
		scope: request.scope,
		activeExchange,
		mode: request.mode,
		symbols: resolvedSymbols,
		quant,
		ai,
		llmStatus,
		llmSchemaVersion: SYNTHESIS_SCHEMA_VERSION,
		llmAttempted,
		...(llmFinishReason && { llmFinishReason }),
		...(ai && { llmWeightedSymbolCount: ai.allocations.filter(a => a.suggestedWeightPct > 0).length }),
		...(llmFallbackReason ? { llmFallbackReason } : {}),
		...(llmFallbackCode ? { llmFallbackCode } : {}),
		...(llmFallbackStage ? { llmFallbackStage } : {}),
		...(llmValidationIssue ? { llmValidationIssue } : {}),
		...(llmBilledInvalid ? { llmBilledInvalid: true } : {}),
		model: modelUsed,
		durationMs: Math.max(1, nowFn() - startedAt),
		usage,
		cached: false,
		disclaimer: DISCLAIMER_TEXT,
		principalKey,
	};

	if (boardDb) {
		const saved = await whileConnected(persistPortfolioReport(boardDb, report), deps.signal);
		if (!saved) {
			storageFailed = true;
			report.storageFailed = true;
		}
	}
	const now = nowFn();
	for (const [key, value] of reportCache) if (value.expiresAt <= now) reportCache.delete(key);
	const expiresAt = Math.min(startedAt + CACHE_TTL_MS, now + marketDeadline - Date.now());
	if (llmStatus === "ok" && !storageFailed && computed.holdings !== null && expiresAt > now) {
		reportCache.delete(cacheKey);
		if (reportCache.size >= MAX_SAVED_REPORTS) reportCache.delete(reportCache.keys().next().value!);
		reportCache.set(cacheKey, { expiresAt, report });
	}
	deps.onStage?.({ stage: "complete", report });
	return report;
}
