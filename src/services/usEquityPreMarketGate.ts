import { z } from "zod";
import { createClient } from "../database/runtimeClient";
import { completePortfolio } from "../portfolio/completion";
import { quantEnvironment } from "../quant/environment";
import { createLogger } from "../utils/loggerUtils";
import type { TokenizedStockContextSnapshot } from "./tokenizedStockContextService";
import {
	type UsEquityPreMarketGateMode,
	normalizeTokenizedStockContract,
} from "./tokenizedStockContractConfig";
import { getUsEquityEarningsBlackoutSymbols } from "./usEquityEarningsCalendar";
import type { NormalizedEquityCandle } from "./usEquityQuantEngine";

const logger = createLogger({
	name: "us-equity-premarket-gate",
	level: "info",
});

const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

export type UsEquityPreMarketBias = "both" | "long_only" | "short_only" | "paused";
export type UsEquityPreMarketVolRegime = "dead_chop" | "low_vol" | "normal" | "unknown";

export interface UsEquityPreMarketFeaturePoint {
	close: number;
	ema120: number;
	ret5d: number;
	atrPct20h: number;
}

export interface UsEquityPreMarketQuantSnapshot {
	dayKey: string;
	mode: UsEquityPreMarketGateMode;
	macroBias: UsEquityPreMarketBias;
	volRegime: UsEquityPreMarketVolRegime;
	spyAtrPct: number | null;
	spyRet5dPct: number | null;
	qqqRet5dPct: number | null;
	spyBelowEma120: boolean | null;
	qqqBelowEma120: boolean | null;
	riskScale: number;
	summary: string;
}

export interface UsEquityPreMarketAiOverlay {
	dayKey: string;
	generatedAt: string;
	source: "ai_llm" | "quant_fallback";
	model: string | null;
	biasOverride: "keep" | "both" | "long_only" | "short_only" | "paused";
	riskScale: number;
	blockedSymbols: string[];
	eventRiskLevel: "low" | "elevated" | "high";
	eventSummary: string;
	rationale: string;
}

export interface UsEquityPreMarketGateDecision {
	dayKey: string;
	mode: UsEquityPreMarketGateMode;
	aiEnabled: boolean;
	quant: UsEquityPreMarketQuantSnapshot;
	ai: UsEquityPreMarketAiOverlay | null;
	effectiveBias: UsEquityPreMarketBias;
	effectiveRiskScale: number;
	blockedSymbols: string[];
	summary: string;
}

export interface UsEquityPreMarketEntryCheck {
	allowed: boolean;
	riskScale: number;
	reasonCode?:
		| "premarket_gate_paused"
		| "premarket_event_symbol_blocked"
		| "premarket_macro_bias_blocked"
		| "premarket_stock_htf_blocked";
	reason?: string;
}

function computeLastEma(values: number[], period: number): number | null {
	if (values.length < Math.min(period, 20)) return null;
	const p = Math.min(period, values.length);
	const k = 2 / (p + 1);
	let ema = 0;
	for (let i = 0; i < p; i++) ema += values[i];
	ema /= p;
	for (let i = p; i < values.length; i++) {
		ema = values[i] * k + ema * (1 - k);
	}
	return Number.isFinite(ema) ? ema : null;
}

/**
 * 计算单个美股标的或基准（SPY/QQQ）基于 1H K 线的 5 日大周期结构与 20H 波动率特征。
 * 严格因果：仅使用已闭合历史 K 线，供回测实验室与实盘 100% 共享。
 */
export function computeUsEquityPreMarketFeatures(
	bars1h: NormalizedEquityCandle[],
): UsEquityPreMarketFeaturePoint | null {
	if (!bars1h || bars1h.length < 50) return null;
	const last = bars1h[bars1h.length - 1];
	const close = last?.c ?? 0;
	if (!(close > 0)) return null;

	const closes = bars1h.map((b) => b.c);
	const ema120 = computeLastEma(closes, 120) ?? computeLastEma(closes, 50);
	if (!ema120 || !(ema120 > 0)) return null;

	const refIdx = bars1h.length >= 121 ? bars1h.length - 121 : 0;
	const refClose = bars1h[refIdx]?.c ?? close;
	const ret5d = refClose > 0 ? (close - refClose) / refClose : 0;

	const win = Math.min(20, bars1h.length - 1);
	let trSum = 0;
	for (let i = bars1h.length - win; i < bars1h.length; i++) {
		const cur = bars1h[i];
		const prev = bars1h[i - 1];
		const tr = Math.max(
			cur.h - cur.l,
			Math.abs(cur.h - prev.c),
			Math.abs(cur.l - prev.c),
		);
		trSum += tr;
	}
	const atrPct20h = win > 0 ? trSum / win / close : 0;

	return {
		close,
		ema120,
		ret5d,
		atrPct20h,
	};
}

/**
 * 路线 A 量化核心（经 115 天真实币安美股 K 线消融验证）：
 * - A1 大盘 5 日方向：SPY/QQQ 均在 1H EMA120 下方且 SPY 5 日跌 >0.5% → short_only；反之 → long_only
 * - A5/A5b 大盘波动率分级：
 *   - balanced：SPY 20H ATR% < 0.22% → 风险减半 0.5x（Calmar 7.60，回撤 5.56%）
 *   - strict：SPY 20H ATR% < 0.18% → 死水日暂停 0x；< 0.24% → 减半 0.5x（胜率 58.6%，PF 1.98，回撤 5.15%）
 */
export function evaluateUsEquityPreMarketQuantGate(input: {
	dayKey: string;
	mode: UsEquityPreMarketGateMode;
	spyBars1h?: NormalizedEquityCandle[];
	qqqBars1h?: NormalizedEquityCandle[];
	spyFeature?: UsEquityPreMarketFeaturePoint | null;
	qqqFeature?: UsEquityPreMarketFeaturePoint | null;
}): UsEquityPreMarketQuantSnapshot {
	const spyF =
		input.spyFeature !== undefined
			? input.spyFeature
			: computeUsEquityPreMarketFeatures(input.spyBars1h || []);
	const qqqF =
		input.qqqFeature !== undefined
			? input.qqqFeature
			: computeUsEquityPreMarketFeatures(input.qqqBars1h || []);

	const spyAtrPct = spyF ? Number((spyF.atrPct20h * 100).toFixed(3)) : null;
	const spyRet5dPct = spyF ? Number((spyF.ret5d * 100).toFixed(2)) : null;
	const qqqRet5dPct = qqqF ? Number((qqqF.ret5d * 100).toFixed(2)) : null;
	const spyBelowEma120 = spyF ? spyF.close < spyF.ema120 : null;
	const qqqBelowEma120 = qqqF ? qqqF.close < qqqF.ema120 : null;

	if (input.mode === "off") {
		return {
			dayKey: input.dayKey,
			mode: "off",
			macroBias: "both",
			volRegime: spyF ? "normal" : "unknown",
			spyAtrPct,
			spyRet5dPct,
			qqqRet5dPct,
			spyBelowEma120,
			qqqBelowEma120,
			riskScale: 1,
			summary: "盘前环境闸门已关闭（按原始策略执行）",
		};
	}

	let macroBias: UsEquityPreMarketBias = "both";
	if (spyF && qqqF) {
		const isBear = spyF.close < spyF.ema120 && qqqF.close < qqqF.ema120 && spyF.ret5d < -0.005;
		const isBull = spyF.close > spyF.ema120 && qqqF.close > qqqF.ema120 && spyF.ret5d > 0.005;
		if (isBear) macroBias = "short_only";
		else if (isBull) macroBias = "long_only";
	}

	let volRegime: UsEquityPreMarketVolRegime = "unknown";
	let riskScale = 1;
	if (spyF) {
		if (input.mode === "strict") {
			if (spyF.atrPct20h < 0.0018) {
				volRegime = "dead_chop";
				riskScale = 0;
				macroBias = "paused";
			} else if (spyF.atrPct20h < 0.0024) {
				volRegime = "low_vol";
				riskScale = 0.5;
			} else {
				volRegime = "normal";
				riskScale = 1;
			}
		} else {
			if (spyF.atrPct20h < 0.0022) {
				volRegime = "low_vol";
				riskScale = 0.5;
			} else {
				volRegime = "normal";
				riskScale = 1;
			}
		}
	}

	const biasText =
		macroBias === "paused"
			? "低波死水暂停"
			: macroBias === "short_only"
				? "5日空头（仅做空）"
				: macroBias === "long_only"
					? "5日多头（仅做多）"
					: "中性双向";
	const volText =
		volRegime === "dead_chop"
			? `SPY 20H波动 ${spyAtrPct ?? "--"}% < 0.18%（暂停）`
			: volRegime === "low_vol"
				? `SPY 20H波动 ${spyAtrPct ?? "--"}% 偏低（0.5x风险）`
				: volRegime === "normal"
					? `SPY 20H波动 ${spyAtrPct ?? "--"}% 正常（1.0x）`
					: "基准数据不足（默认1.0x）";

	return {
		dayKey: input.dayKey,
		mode: input.mode,
		macroBias,
		volRegime,
		spyAtrPct,
		spyRet5dPct,
		qqqRet5dPct,
		spyBelowEma120,
		qqqBelowEma120,
		riskScale,
		summary: `${biasText} · ${volText}`,
	};
}

/**
 * 合并量化盘前闸门与每日 AI 盘前事件审查（严格有界：AI 只能收紧或保持，不能突破量化硬上限）。
 */
export function mergeUsEquityPreMarketGate(input: {
	mode: UsEquityPreMarketGateMode;
	aiEnabled: boolean;
	quant: UsEquityPreMarketQuantSnapshot;
	ai: UsEquityPreMarketAiOverlay | null;
}): UsEquityPreMarketGateDecision {
	const { mode, aiEnabled, quant, ai } = input;
	if (mode === "off") {
		return {
			dayKey: quant.dayKey,
			mode,
			aiEnabled,
			quant,
			ai: null,
			effectiveBias: "both",
			effectiveRiskScale: 1,
			blockedSymbols: [],
			summary: quant.summary,
		};
	}

	let effectiveRiskScale = quant.riskScale;
	let effectiveBias: UsEquityPreMarketBias = quant.macroBias;
	const blockedSymbols = ai?.blockedSymbols ? [...ai.blockedSymbols] : [];

	if (ai && aiEnabled) {
		const boundedAiScale = ai.riskScale <= 0 ? 0 : ai.riskScale <= 0.5 ? 0.5 : 1;
		effectiveRiskScale = Math.min(quant.riskScale, boundedAiScale);
		if (effectiveRiskScale <= 0 || ai.biasOverride === "paused") {
			effectiveRiskScale = 0;
			effectiveBias = "paused";
		} else if (quant.macroBias === "both" && (ai.biasOverride === "long_only" || ai.biasOverride === "short_only")) {
			effectiveBias = ai.biasOverride;
		}
	}

	const summaryParts = [quant.summary];
	if (ai && aiEnabled) {
		if (ai.source === "ai_llm") {
			summaryParts.push(
				`AI事件风险:${ai.eventRiskLevel}${blockedSymbols.length ? ` 屏蔽:${blockedSymbols.join(",")}` : ""}`,
			);
		} else {
			summaryParts.push("AI未启用/兜底为量化规则");
		}
	}

	return {
		dayKey: quant.dayKey,
		mode,
		aiEnabled,
		quant,
		ai,
		effectiveBias,
		effectiveRiskScale,
		blockedSymbols,
		summary: summaryParts.join(" | "),
	};
}

/**
 * 标的级开仓前盘前环境闸门核验（A1 大盘 5 日 + A6 个股 5 日 + A5 波动率分级 + AI 事件黑名单）。
 * 回测实验室与实盘 100% 共享本函数。
 */
export function checkUsEquityPreMarketSymbolEntry(input: {
	gate: UsEquityPreMarketGateDecision;
	symbol: string;
	side: "long" | "short";
	stockBars1h?: NormalizedEquityCandle[];
	stockFeature?: UsEquityPreMarketFeaturePoint | null;
}): UsEquityPreMarketEntryCheck {
	const { gate, side } = input;
	const sym = normalizeTokenizedStockContract(input.symbol).symbol || input.symbol.toUpperCase();

	if (gate.mode === "off") {
		return { allowed: true, riskScale: 1 };
	}

	if (gate.effectiveRiskScale <= 0 || gate.effectiveBias === "paused") {
		return {
			allowed: false,
			riskScale: 0,
			reasonCode: "premarket_gate_paused",
			reason: "盘前环境闸门今日暂停新开仓（低波死水或高危事件日）",
		};
	}

	if (gate.blockedSymbols.includes(sym)) {
		return {
			allowed: false,
			riskScale: 0,
			reasonCode: "premarket_event_symbol_blocked",
			reason: `AI 盘前事件闸门已屏蔽 ${sym}（财报/重大事件窗口）`,
		};
	}

	if (gate.effectiveBias === "short_only" && side === "long") {
		return {
			allowed: false,
			riskScale: 0,
			reasonCode: "premarket_macro_bias_blocked",
			reason: "盘前大盘 5 日结构偏空，仅允许顺势做空",
		};
	}
	if (gate.effectiveBias === "long_only" && side === "short") {
		return {
			allowed: false,
			riskScale: 0,
			reasonCode: "premarket_macro_bias_blocked",
			reason: "盘前大盘 5 日结构偏多，仅允许顺势做多",
		};
	}

	// A6 个股 5 日大趋势对齐：禁止强逆个股 5 日主趋势
	const stockF =
		input.stockFeature !== undefined
			? input.stockFeature
			: computeUsEquityPreMarketFeatures(input.stockBars1h || []);
	if (stockF) {
		if (side === "long" && stockF.close < stockF.ema120 && stockF.ret5d < -0.02) {
			return {
				allowed: false,
				riskScale: 0,
				reasonCode: "premarket_stock_htf_blocked",
				reason: `${sym} 处于 5 日弱势下行结构（5日 ${(stockF.ret5d * 100).toFixed(1)}%），禁止逆势做多`,
			};
		}
		if (side === "short" && stockF.close > stockF.ema120 && stockF.ret5d > 0.02) {
			return {
				allowed: false,
				riskScale: 0,
				reasonCode: "premarket_stock_htf_blocked",
				reason: `${sym} 处于 5 日强势上行结构（5日 +${(stockF.ret5d * 100).toFixed(1)}%），禁止逆势做空`,
			};
		}
	}

	return {
		allowed: true,
		riskScale: gate.effectiveRiskScale,
	};
}

const aiPreMarketSchema = z.object({
	biasOverride: z.enum(["keep", "both", "long_only", "short_only", "paused"]).default("keep"),
	riskScale: z.union([z.literal(0), z.literal(0.5), z.literal(1)]).default(1),
	blockedSymbols: z.array(z.string()).max(10).default([]),
	eventRiskLevel: z.enum(["low", "elevated", "high"]).default("low"),
	eventSummary: z.string().max(180).default(""),
	rationale: z.string().max(260).default(""),
});

function buildCacheKey(dayKey: string): string {
	return `us_equity:premarket_brief:${quantEnvironment().id}:${dayKey}`;
}

export async function getCachedUsEquityPreMarketAiOverlay(
	dayKey: string,
): Promise<UsEquityPreMarketAiOverlay | null> {
	try {
		const key = buildCacheKey(dayKey);
		const row = (
			await dbClient.execute({
				sql: "SELECT value FROM system_config WHERE key = ? LIMIT 1",
				args: [key],
			})
		).rows[0];
		if (!row?.value) return null;
		const parsed = JSON.parse(String(row.value));
		if (!parsed || parsed.dayKey !== dayKey) return null;
		return parsed as UsEquityPreMarketAiOverlay;
	} catch {
		return null;
	}
}

async function saveCachedUsEquityPreMarketAiOverlay(
	overlay: UsEquityPreMarketAiOverlay,
): Promise<void> {
	try {
		const key = buildCacheKey(overlay.dayKey);
		await dbClient.execute({
			sql: `INSERT INTO system_config (key, value, updated_at)
			      VALUES (?, ?, CURRENT_TIMESTAMP)
			      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
			args: [key, JSON.stringify(overlay)],
		});
	} catch (err) {
		logger.warn("保存美股盘前 AI 闸门缓存失败", {
			dayKey: overlay.dayKey,
			error: err instanceof Error ? err.message : String(err),
		});
	}
}

async function loadUpcomingMacroCalendarSummaries(): Promise<string[]> {
	try {
		const nowIso = new Date(Date.now() - 4 * 3_600_000).toISOString();
		const nextIso = new Date(Date.now() + 28 * 3_600_000).toISOString();
		const res = await dbClient.execute({
			sql: `SELECT title, importance, scheduled_at
			      FROM macro_calendar_source_events
			      WHERE scheduled_at >= ? AND scheduled_at <= ?
			      ORDER BY scheduled_at ASC LIMIT 8`,
			args: [nowIso, nextIso],
		});
		return res.rows.map((r) => {
			const title = String(r.title || "").trim();
			const imp = String(r.importance || "").trim();
			const at = String(r.scheduled_at || "").trim();
			return `[${imp || "macro"}] ${at} ${title}`.trim();
		});
	} catch {
		return [];
	}
}

function buildQuantFallbackOverlay(
	quant: UsEquityPreMarketQuantSnapshot,
	reason: string,
): UsEquityPreMarketAiOverlay {
	return {
		dayKey: quant.dayKey,
		generatedAt: new Date().toISOString(),
		source: "quant_fallback",
		model: null,
		biasOverride: "keep",
		riskScale: quant.riskScale,
		blockedSymbols: [],
		eventRiskLevel: quant.volRegime === "dead_chop" ? "elevated" : "low",
		eventSummary: reason,
		rationale: quant.summary,
	};
}

/**
 * 实盘/模拟盘获取当日完整盘前环境闸门（量化 5 日结构 + 低波分级 + 每日 1 次 AI 盘前宏观/财报事件审查）。
 * 按美东交易日缓存，同一交易日不重复消耗 LLM Token；模型不可用时自动无缝回退量化规则。
 */
export async function resolveUsEquityPreMarketGate(input: {
	dayKey: string;
	mode: UsEquityPreMarketGateMode;
	aiEnabled: boolean;
	spyBars1h: NormalizedEquityCandle[];
	qqqBars1h: NormalizedEquityCandle[];
	watchlistSymbols: string[];
	contexts: Record<string, TokenizedStockContextSnapshot>;
	forceRefresh?: boolean;
}): Promise<UsEquityPreMarketGateDecision> {
	const quant = evaluateUsEquityPreMarketQuantGate({
		dayKey: input.dayKey,
		mode: input.mode,
		spyBars1h: input.spyBars1h,
		qqqBars1h: input.qqqBars1h,
	});

	if (input.mode === "off") {
		return mergeUsEquityPreMarketGate({
			mode: "off",
			aiEnabled: input.aiEnabled,
			quant,
			ai: null,
		});
	}

	const earningsBlackout = await getUsEquityEarningsBlackoutSymbols({
		dayKey: input.dayKey,
		watchlistSymbols: input.watchlistSymbols,
		db: dbClient,
	}).catch(() => ({ blockedSymbols: [] as string[], events: [] }));

	const withEarningsBlackout = (decision: UsEquityPreMarketGateDecision): UsEquityPreMarketGateDecision => {
		if (!earningsBlackout.blockedSymbols.length) return decision;
		const mergedBlocked = Array.from(
			new Set([...decision.blockedSymbols, ...earningsBlackout.blockedSymbols]),
		);
		const tag = `财报黑名单(${earningsBlackout.blockedSymbols.join("/")})`;
		return {
			...decision,
			blockedSymbols: mergedBlocked,
			summary: decision.summary.includes(tag) ? decision.summary : `${decision.summary} · ${tag}`,
		};
	};

	if (!input.aiEnabled) {
		return withEarningsBlackout(
			mergeUsEquityPreMarketGate({
				mode: input.mode,
				aiEnabled: false,
				quant,
				ai: null,
			}),
		);
	}

	if (!input.forceRefresh) {
		const cached = await getCachedUsEquityPreMarketAiOverlay(input.dayKey);
		if (cached) {
			return withEarningsBlackout(
				mergeUsEquityPreMarketGate({
					mode: input.mode,
					aiEnabled: true,
					quant,
					ai: cached,
				}),
			);
		}
	}

	const macroEvents = await loadUpcomingMacroCalendarSummaries();
	const normalizedWatchlist = Array.from(
		new Set(
			input.watchlistSymbols
				.map((s) => normalizeTokenizedStockContract(s).symbol)
				.filter(Boolean),
		),
	);

	const contextLines = normalizedWatchlist.map((sym) => {
		const c = input.contexts[sym];
		if (!c) return `- ${sym}: 无近期事件上下文`;
		const events = (c.keyEvents || []).slice(0, 3).join("; ") || "无";
		return `- ${sym}: bias=${c.overallBias}, eventRisk=${c.eventRiskLevel}, trend=${c.trendDirection}, news=${c.newsDirection}, events=${events}`;
	});

	const prompt = [
		"你是币安美股 USDT 永续合约的每日盘前风控闸门顾问（每天仅在美东交易日评估一次，服务于美股三引擎：横截面动量 L3/S3、蓝筹恐慌回归 IBS+RSI2、COIN-BTC 跨市场残差）。",
		"请基于以下客观数据输出严格 JSON（禁止输出多余说明文字）：",
		`交易日(ET): ${input.dayKey}`,
		`量化盘前基线(${input.mode}): bias=${quant.macroBias}, volRegime=${quant.volRegime}, riskScale=${quant.riskScale}, SPY_20H_ATR%=${quant.spyAtrPct ?? "N/A"}, SPY_5D=${quant.spyRet5dPct ?? "N/A"}%, QQQ_5D=${quant.qqqRet5dPct ?? "N/A"}%`,
		`未来28小时宏观日历: ${macroEvents.length ? macroEvents.join(" | ") : "无高危宏观日程记录"}`,
		`结构化财报日历命中(当日/次日): ${earningsBlackout.blockedSymbols.length ? earningsBlackout.blockedSymbols.join(", ") : "无"}`,
		"监控标的上下文:",
		...contextLines,
		"",
		"硬规则（必须遵守）：",
		"1. 不要因为正常技术波动或单日跳空就盲目屏蔽标的，保留三引擎在正常趋势/恐慌回归中的收益来源。",
		"2. 仅当个股面临【尚未公布财报前的二元赌博风险】或【重大监管/停牌/退市异动】时，才将该标的加入 blockedSymbols。",
		"3. 仅当当日面临重大宏观二元事件（FOMC 利率决议、CPI、非农 NFP 公布前）或全市场极端事件风险时，才将 riskScale 降为 0.5 或 0。",
		"4. 仅当量化基线为 both 且上下文呈现明显单边一致风险时，才可用 biasOverride 输出 long_only 或 short_only；其余情况输出 keep。",
		"5. 严格返回 JSON 对象，字段：",
		'{"biasOverride":"keep|both|long_only|short_only|paused","riskScale":0|0.5|1,"blockedSymbols":["SYMUSDT"],"eventRiskLevel":"low|elevated|high","eventSummary":"<=40字中文摘要","rationale":"<=80字中文理由"}',
	].join("\n");

	try {
		const completion = await completePortfolio(prompt, Date.now() + 25_000);
		const rawText = String(completion.text || "").trim();
		const jsonMatch = rawText.match(/\{[\s\S]*\}/);
		if (!jsonMatch) {
			throw new Error("premarket_ai_non_json");
		}
		const parsed = aiPreMarketSchema.parse(JSON.parse(jsonMatch[0]));
		const validBlocked = Array.from(
			new Set(
				parsed.blockedSymbols
					.map((s) => normalizeTokenizedStockContract(s).symbol)
					.filter((s) => normalizedWatchlist.includes(s)),
			),
		);
		const overlay: UsEquityPreMarketAiOverlay = {
			dayKey: input.dayKey,
			generatedAt: new Date().toISOString(),
			source: "ai_llm",
			model: completion.model || null,
			biasOverride: parsed.biasOverride,
			riskScale: parsed.riskScale,
			blockedSymbols: validBlocked,
			eventRiskLevel: parsed.eventRiskLevel,
			eventSummary: parsed.eventSummary || "无重大二元事件阻断",
			rationale: parsed.rationale || quant.summary,
		};
		await saveCachedUsEquityPreMarketAiOverlay(overlay);
		return withEarningsBlackout(
			mergeUsEquityPreMarketGate({
				mode: input.mode,
				aiEnabled: true,
				quant,
				ai: overlay,
			}),
		);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		logger.warn("美股盘前 AI 闸门调用失败，自动回退量化盘前规则", {
			dayKey: input.dayKey,
			error: msg,
		});
		const fallback = buildQuantFallbackOverlay(quant, `AI暂不可用已自动回退量化基线`);
		return withEarningsBlackout(
			mergeUsEquityPreMarketGate({
				mode: input.mode,
				aiEnabled: true,
				quant,
				ai: fallback,
			}),
		);
	}
}
