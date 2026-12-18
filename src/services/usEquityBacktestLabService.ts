import type { Client } from "@libsql/client";
import { type LlmClientConfig, readRuntimeLlmConfig } from "../agents/llmConfig";
import { createClient } from "../database/runtimeClient";
import { getRuntimeString, getRuntimeStringUncached, invalidateRuntimeConfigCache } from "../utils/runtimeConfig";
import { syncRuntimeBackedAdvancedSettings } from "./advancedSettingsService";
import {
	type UsEquityQuantStrategyId,
	getTokenizedStockContractSettings,
	normalizeTokenizedStockContract,
} from "./tokenizedStockContractConfig";
import {
	type UsEquityBacktestInput,
	type UsEquityBacktestParams,
	type UsEquityBacktestResult,
	validateUsEquityBacktestInput,
} from "./usEquityBacktestService";

export interface UsEquityBacktestExperimentSuggestion {
	title: string;
	hypothesis: string;
	patch: Partial<UsEquityBacktestParams>;
	resolvedParams: UsEquityBacktestParams;
}

export interface UsEquityBacktestDiagnosis {
	verdict: "pass" | "caution" | "reject";
	headline: string;
	overfitRisk: "low" | "medium" | "high";
	overfitReason: string;
	strengths: string[];
	weaknesses: string[];
	experiments: UsEquityBacktestExperimentSuggestion[];
	source: "llm" | "fallback";
	model?: string;
	generatedAt: string;
	warning?: string;
}

export interface UsEquityBacktestPromptParseResult {
	params: UsEquityBacktestParams;
	explanation: string;
	source: "llm" | "fallback";
	model?: string;
	warning?: string;
}

export interface UsEquityBacktestSavedRunSummary {
	id: string;
	createdAt: string;
	label: string;
	strategies: UsEquityQuantStrategyId[];
	executionStyle: "market" | "gtx";
	params: UsEquityBacktestParams;
	summary: UsEquityBacktestResult["summary"];
	hasAiDiagnosis: boolean;
	appliedAt: string | null;
}

export interface UsEquityBacktestSavedRecord {
	id: string;
	createdAt: string;
	result: UsEquityBacktestResult;
	diagnosis: UsEquityBacktestDiagnosis | null;
	appliedAt: string | null;
}

export interface UsEquityBacktestApplyDiffItem {
	key: string;
	label: string;
	currentValue: string;
	nextValue: string;
	changed: boolean;
	note?: string;
}

export interface UsEquityBacktestApplyPreview {
	runId: string;
	label: string;
	passedQualityGate: boolean;
	warnings: string[];
	protectedNotes: string[];
	diffs: UsEquityBacktestApplyDiffItem[];
	changedCount: number;
	summary: UsEquityBacktestResult["summary"];
	appliedAt: string | null;
}

const defaultDb = createClient({ url: process.env.DATABASE_URL || "file:./.voltagent/trading.db" });
const initializedDbs = new WeakSet<object>();

async function ensureBacktestRunsTable(db: Client = defaultDb): Promise<void> {
	if (initializedDbs.has(db)) return;
	await db.execute(`
		CREATE TABLE IF NOT EXISTS us_equity_backtest_runs (
			id TEXT PRIMARY KEY,
			created_at TEXT NOT NULL,
			label TEXT NOT NULL DEFAULT '',
			strategies TEXT NOT NULL,
			execution_style TEXT NOT NULL DEFAULT 'market',
			params_json TEXT NOT NULL,
			summary_json TEXT NOT NULL,
			result_json TEXT NOT NULL,
			diagnosis_json TEXT,
			applied_at TEXT
		)
	`);
	await db.execute(
		`CREATE INDEX IF NOT EXISTS idx_us_equity_bt_runs_created ON us_equity_backtest_runs(created_at DESC)`,
	);
	initializedDbs.add(db);
}

export async function saveUsEquityBacktestRun(
	result: UsEquityBacktestResult,
	db: Client = defaultDb,
): Promise<void> {
	await ensureBacktestRunsTable(db);
	await db.execute({
		sql: `
			INSERT OR REPLACE INTO us_equity_backtest_runs
			(id, created_at, label, strategies, execution_style, params_json, summary_json, result_json)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		`,
		args: [
			result.id,
			result.generatedAt,
			result.params.label || "",
			result.params.enabledStrategies.join(","),
			result.params.executionStyle,
			JSON.stringify(result.params),
			JSON.stringify(result.summary),
			JSON.stringify(result),
		],
	});
}

export async function listUsEquityBacktestRuns(
	limit = 40,
	db: Client = defaultDb,
): Promise<UsEquityBacktestSavedRunSummary[]> {
	await ensureBacktestRunsTable(db);
	const safeLimit = Math.max(1, Math.min(100, Math.round(limit)));
	const res = await db.execute({
		sql: `
			SELECT id, created_at, label, strategies, execution_style, params_json, summary_json,
			       diagnosis_json IS NOT NULL AS has_diag, applied_at
			FROM us_equity_backtest_runs
			ORDER BY created_at DESC
			LIMIT ?
		`,
		args: [safeLimit],
	});
	return res.rows.map((r) => {
		const params = JSON.parse(String(r.params_json)) as UsEquityBacktestParams;
		const summary = JSON.parse(String(r.summary_json)) as UsEquityBacktestResult["summary"];
		return {
			id: String(r.id),
			createdAt: String(r.created_at),
			label: String(r.label || ""),
			strategies: params.enabledStrategies || [],
			executionStyle: params.executionStyle === "gtx" ? "gtx" : "market",
			params,
			summary,
			hasAiDiagnosis: Boolean(r.has_diag),
			appliedAt: r.applied_at ? String(r.applied_at) : null,
		};
	});
}

export async function getUsEquityBacktestRun(
	id: string,
	db: Client = defaultDb,
): Promise<UsEquityBacktestSavedRecord | null> {
	await ensureBacktestRunsTable(db);
	const res = await db.execute({
		sql: `SELECT id, created_at, result_json, diagnosis_json, applied_at FROM us_equity_backtest_runs WHERE id = ? LIMIT 1`,
		args: [id],
	});
	const row = res.rows[0];
	if (!row) return null;
	return {
		id: String(row.id),
		createdAt: String(row.created_at),
		result: JSON.parse(String(row.result_json)) as UsEquityBacktestResult,
		diagnosis: row.diagnosis_json ? (JSON.parse(String(row.diagnosis_json)) as UsEquityBacktestDiagnosis) : null,
		appliedAt: row.applied_at ? String(row.applied_at) : null,
	};
}

export async function saveUsEquityBacktestDiagnosis(
	id: string,
	diagnosis: UsEquityBacktestDiagnosis,
	db: Client = defaultDb,
): Promise<void> {
	await ensureBacktestRunsTable(db);
	await db.execute({
		sql: `UPDATE us_equity_backtest_runs SET diagnosis_json = ? WHERE id = ?`,
		args: [JSON.stringify(diagnosis), id],
	});
}

export async function markUsEquityBacktestApplied(
	id: string,
	db: Client = defaultDb,
): Promise<string> {
	await ensureBacktestRunsTable(db);
	const appliedAt = new Date().toISOString();
	await db.execute({
		sql: `UPDATE us_equity_backtest_runs SET applied_at = ? WHERE id = ?`,
		args: [appliedAt, id],
	});
	return appliedAt;
}

export async function deleteUsEquityBacktestRun(
	id: string,
	db: Client = defaultDb,
): Promise<boolean> {
	await ensureBacktestRunsTable(db);
	const r = await db.execute({
		sql: `DELETE FROM us_equity_backtest_runs WHERE id = ?`,
		args: [id],
	});
	return (r.rowsAffected ?? 0) > 0;
}

export async function pruneUsEquityBacktestRuns(
	keepLatest = 20,
	db: Client = defaultDb,
): Promise<number> {
	await ensureBacktestRunsTable(db);
	const keep = Math.max(1, Math.min(100, Math.round(keepLatest)));
	const r = await db.execute({
		sql: `
			DELETE FROM us_equity_backtest_runs
			WHERE applied_at IS NULL
			  AND id NOT IN (
				SELECT id FROM us_equity_backtest_runs ORDER BY created_at DESC LIMIT ?
			  )
		`,
		args: [keep],
	});
	return r.rowsAffected ?? 0;
}

function extractJsonObject(raw: string): Record<string, unknown> {
	const cleaned = String(raw || "").trim();
	const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
	const candidate = fenced ? fenced[1].trim() : cleaned;
	const first = candidate.indexOf("{");
	const last = candidate.lastIndexOf("}");
	if (first < 0 || last <= first) throw new Error("模型未返回有效 JSON 对象");
	return JSON.parse(candidate.slice(first, last + 1));
}

async function callOpenAiJson(
	systemPrompt: string,
	userPrompt: string,
	deps: { llmConfig?: LlmClientConfig; fetchImpl?: typeof globalThis.fetch } = {},
): Promise<{ json: Record<string, unknown>; model: string }> {
	const cfg = deps.llmConfig ?? (await readRuntimeLlmConfig());
	if (!cfg.apiKey) {
		throw new Error("未配置 OPENAI_API_KEY，已自动切换为确定性规则解析/诊断");
	}
	const fetchFn = deps.fetchImpl ?? globalThis.fetch;
	const endpoint = `${cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`;
	const sendRequest = async (useJsonMode: boolean) => {
		const payload: Record<string, unknown> = {
			model: cfg.modelName,
			temperature: 0.2,
			max_tokens: 4096,
			messages: [
				{ role: "system", content: systemPrompt },
				{ role: "user", content: userPrompt },
			],
		};
		if (useJsonMode) {
			payload.response_format = { type: "json_object" };
		}
		return fetchFn(endpoint, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${cfg.apiKey}`,
			},
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(60_000),
		});
	};

	let resp = await sendRequest(true);
	if (!resp.ok && resp.status === 400) {
		const firstErr = await resp.text().catch(() => "");
		if (/response_format|json_object/i.test(firstErr)) {
			resp = await sendRequest(false);
		} else {
			throw new Error(`LLM 请求失败 (HTTP ${resp.status}): ${firstErr.slice(0, 160)}`);
		}
	}
	if (!resp.ok) {
		const errText = await resp.text().catch(() => "");
		throw new Error(`LLM 请求失败 (HTTP ${resp.status}): ${errText.slice(0, 160)}`);
	}
	const data = (await resp.json()) as any;
	const choice = data?.choices?.[0];
	const content = String(choice?.message?.content || "");
	try {
		return { json: extractJsonObject(content), model: cfg.modelName };
	} catch (err) {
		const finishReason = String(choice?.finish_reason || "");
		const reasoningTokens = Number(data?.usage?.completion_tokens_details?.reasoning_tokens || 0);
		if (finishReason === "length") {
			const detail = reasoningTokens > 0 ? `（推理消耗 ${reasoningTokens} tokens）` : "";
			throw new Error(`模型输出达到长度上限被截断${detail}，未能输出完整 JSON`);
		}
		throw err;
	}
}

function fallbackParsePrompt(
	prompt: string,
	base: UsEquityBacktestParams,
): UsEquityBacktestPromptParseResult {
	const text = String(prompt || "").trim();
	const patch: UsEquityBacktestInput = { ...base };
	const notes: string[] = [];

	const pickedStrategies: UsEquityQuantStrategyId[] = [];
	if (/orb|开盘突破|开盘区间|日内突破/i.test(text)) pickedStrategies.push("orb_30m_regular");
	if (/回踩|pullback/i.test(text) && /15m|15分钟|短线/i.test(text)) pickedStrategies.push("trend_pullback");
	if (/波动突破|volatility_breakout/i.test(text)) pickedStrategies.push("volatility_breakout");
	if (/4h|4小时|波段/i.test(text)) pickedStrategies.push("midterm_4h_trend");
	if (/三策略|全策略|全部策略/i.test(text)) {
		patch.enabledStrategies = ["orb_30m_regular", "midterm_4h_trend", "trend_pullback", "volatility_breakout"];
		notes.push("启用全部美股策略");
	} else if (pickedStrategies.length) {
		patch.enabledStrategies = pickedStrategies;
		notes.push(`策略设为 ${pickedStrategies.join(",")}`);
	}

	const daysMatch = text.match(/(\d+)\s*天/);
	const monthsMatch = text.match(/(\d+)\s*个月/);
	if (monthsMatch) {
		patch.days = Number(monthsMatch[1]) * 30;
		notes.push(`回测天数=${patch.days}d`);
	} else if (daysMatch) {
		patch.days = Number(daysMatch[1]);
		notes.push(`回测天数=${patch.days}d`);
	} else if (/半年/i.test(text)) {
		patch.days = 180;
		notes.push("回测天数=180d");
	}

	const knownBases = [
		"MSTR", "COIN", "NVDA", "TSLA", "MSFT", "AAPL", "META", "AMZN", "GOOGL", "AMD",
		"PLTR", "HOOD", "SPY", "QQQ", "IWM", "SMH", "CRCL", "NFLX", "AVGO", "INTC",
	];
	const mentioned = knownBases.filter((b) => new RegExp(`\\b${b}(?:USDT)?\\b`, "i").test(text));
	if (mentioned.length) {
		patch.symbols = mentioned.map((b) => normalizeTokenizedStockContract(b).symbol);
		notes.push(`标的池=${patch.symbols.join(",")}`);
	}

	if (/gtx|被动|挂单|maker/i.test(text)) {
		patch.executionStyle = "gtx";
		notes.push("执行方式=Post-Only GTX 被动挂单");
	} else if (/市价|taker/i.test(text)) {
		patch.executionStyle = "market";
		notes.push("执行方式=市价 Taker");
	}

	if (/共振|顺4h|4h过滤/i.test(text)) {
		patch.require4hAlignment = true;
		notes.push("开启 15m 顺 4H 共振滤网");
	}
	if (/严格盘前|死水暂停|严格闸门/i.test(text)) {
		patch.preMarketGateMode = "strict";
		notes.push("盘前环境闸门=严格（5日结构+低波死水暂停）");
	} else if (/盘前闸门|环境闸门|低波降权|路线a|盘前环境/i.test(text)) {
		patch.preMarketGateMode = "balanced";
		notes.push("盘前环境闸门=均衡（5日结构+低波减半）");
	} else if (/关闭盘前|无盘前闸门|关闸门/i.test(text)) {
		patch.preMarketGateMode = "off";
		notes.push("盘前环境闸门=关闭");
	}
	if (/自动平仓|周末平仓/i.test(text)) {
		patch.weekendGuardMode = "close_before_weekend";
		notes.push("周末守卫=周五尾盘自动平仓");
	} else if (/禁开新仓/i.test(text)) {
		patch.weekendGuardMode = "block_new";
		notes.push("周末守卫=周五尾盘禁开新仓");
	} else if (/不限制/i.test(text)) {
		patch.weekendGuardMode = "allow";
		notes.push("周末守卫=不限制");
	}

	const riskMatch = text.match(/风险\s*[=:]?\s*(\d+(?:\.\d+)?)\s*%/i);
	if (riskMatch) {
		patch.riskPercent = Number(riskMatch[1]);
		notes.push(`单笔风险=${riskMatch[1]}%`);
	}
	const tpMatch = text.match(/(?:止盈|tp)\s*[=:]?\s*(\d+(?:\.\d+)?)\s*r/i);
	if (tpMatch) {
		patch.takeProfitRMultiple = Number(tpMatch[1]);
		notes.push(`止盈=${tpMatch[1]}R`);
	}
	const slMatch = text.match(/(?:止损|sl)\s*[=:]?\s*(\d+(?:\.\d+)?)\s*atr/i);
	if (slMatch) {
		patch.stopAtrMult = Number(slMatch[1]);
		notes.push(`止损=${slMatch[1]}×ATR`);
	}
	const cdMatch = text.match(/冷却\s*[=:]?\s*(\d+)\s*(?:分钟|m)/i);
	if (cdMatch) {
		patch.postSlCooldownMinutes = Number(cdMatch[1]);
		notes.push(`止损冷却=${cdMatch[1]}m`);
	}

	const resolved = validateUsEquityBacktestInput({ ...patch, label: text.slice(0, 48) }, base);
	return {
		params: resolved,
		explanation: notes.length
			? `规则解析：${notes.join("；")}。`
			: "未识别到特定参数变更，已保持当前美股回测参数。",
		source: "fallback",
	};
}

export async function parsePromptToUsEquityBacktestParams(
	prompt: string,
	currentParams: UsEquityBacktestInput = {},
	deps: { llmConfig?: LlmClientConfig; fetchImpl?: typeof globalThis.fetch } = {},
): Promise<UsEquityBacktestPromptParseResult> {
	const base = validateUsEquityBacktestInput(currentParams);
	const trimmed = String(prompt || "").trim();
	if (!trimmed) {
		return { params: base, explanation: "请输入想要验证的美股策略或参数想法。", source: "fallback" };
	}

	const systemPrompt = [
		"你是币安美股 USDT 永续量化回测参数解析器。请将用户的中文/英文回测想法解析为严格 JSON 对象，不要输出任何额外文字。",
		"可用策略 enabledStrategies 数组子集：xsec_momentum（横截面波动率调整动量 L3/S3，20D动量每10交易日调仓，市场中性）, ibs_rsi2_daily（蓝筹8股恐慌均值回归 IBS<=0.20 & RSI2<=15 + 外部SMA200）, crypto_proxy_zscore（BTC锚定168h因果残差回归，仅COIN/MSTR）, orb_30m_regular（美股常规盘开盘突破 ORB 30m）, midterm_4h_trend（4H波段趋势）, trend_pullback（15m趋势回踩）, volatility_breakout（15m波动突破）。",
		"可用字段：",
		"- symbols (string[], 如 ['SPYUSDT','QQQUSDT','NVDAUSDT','TSLAUSDT','MSFTUSDT','AAPLUSDT','GOOGLUSDT','METAUSDT','AMZNUSDT','AMDUSDT','PLTRUSDT','MSTRUSDT','COINUSDT','HOODUSDT'])",
		"- days (5..320), budgetUsdt (50..100000), riskPercent (0.1..3.0), maxLeverage (1..5)",
		"- stopAtrMult (1.0..5.0), takeProfitRMultiple (1.0..6.0), breakevenRMultiple (0..5.0)",
		"- maxConcurrentPositions (1..10), maxSectorPositions (1..6), folds (2..6)",
		"- executionStyle ('market' | 'gtx'), gtxTtlMinutes (30..240)",
		"- require4hAlignment (boolean), postSlCooldownMinutes (0..240), allowOvernightEntries (boolean)",
		"- preMarketGateMode ('off' | 'balanced' | 'strict', balanced=5日大周期方向+低波减半, strict=5日方向+死水日暂停)",
		"- weekendGuardMode ('block_new' | 'close_before_weekend' | 'allow'), label (string)",
		"输出格式：{\"patch\": { ...只放需要变更的字段 }, \"explanation\": \"一句简洁中文说明\"}",
	].join("\n");

	try {
		const { json, model } = await callOpenAiJson(
			systemPrompt,
			`当前参数：${JSON.stringify(base)}\n用户想法：${trimmed}`,
			deps,
		);
		const patchObj =
			json.patch && typeof json.patch === "object" && !Array.isArray(json.patch)
				? (json.patch as UsEquityBacktestInput)
				: (json as UsEquityBacktestInput);
		const resolved = validateUsEquityBacktestInput(
			{ ...base, ...patchObj, label: String((patchObj as any).label || trimmed.slice(0, 48)) },
			base,
		);
		return {
			params: resolved,
			explanation: String(json.explanation || "AI 已根据你的想法生成美股回测参数。"),
			source: "llm",
			model,
		};
	} catch (err) {
		const fb = fallbackParsePrompt(trimmed, base);
		return { ...fb, warning: err instanceof Error ? err.message : String(err) };
	}
}

function buildFallbackDiagnosis(result: UsEquityBacktestResult): UsEquityBacktestDiagnosis {
	const s = result.summary;
	const p = result.params;
	const strengths: string[] = [];
	const weaknesses: string[] = [];
	const experiments: UsEquityBacktestExperimentSuggestion[] = [];

	const foldRatio = s.totalFolds > 0 ? s.positiveFolds / s.totalFolds : 0;
	if (s.profitFactor >= 1.4) strengths.push(`盈亏比健康（PF ${s.profitFactor.toFixed(2)}，均值 ${s.expectancyR.toFixed(2)}R）`);
	if (s.netPnlUsdt > 0) strengths.push(`区间净盈利 +${s.netPnlUsdt.toFixed(2)} U（收益率 +${s.returnPct.toFixed(1)}%）`);
	if (foldRatio >= 0.66) strengths.push(`Walk-Forward 跨周期稳健（${s.positiveFolds}/${s.totalFolds} 折为正）`);
	if (s.maxDrawdownPct <= 12) strengths.push(`回撤控制良好（最大回撤 -${s.maxDrawdownPct.toFixed(1)}%）`);
	if (p.executionStyle === "gtx" && s.gtxPlaced > 0) {
		strengths.push(`GTX 被动挂单成交率 ${s.gtxFillRatePct.toFixed(1)}%（${s.gtxFilled}/${s.gtxPlaced}），显著节省入场费滑点`);
	}

	if (s.totalTrades < 20) weaknesses.push(`样本量偏少（仅 ${s.totalTrades} 笔），统计置信度不足，建议拉长天数至 60~90d`);
	if (s.profitFactor < 1.15) weaknesses.push(`利润因子偏低（PF ${s.profitFactor.toFixed(2)}），费滑点（${s.totalFeesUsdt.toFixed(2)} U）侵蚀明显`);
	if (foldRatio < 0.5 && s.totalFolds > 0) weaknesses.push(`多折一致性偏弱（仅 ${s.positiveFolds}/${s.totalFolds} 折为正），收益集中于局部行情`);
	if (s.maxDrawdownPct > 20) weaknesses.push(`最大回撤偏大（-${s.maxDrawdownPct.toFixed(1)}%），最大连续亏损 ${s.maxConsecutiveLosses} 笔`);
	const worstSym = [...result.bySymbol].sort((a, b) => a.netPnlUsdt - b.netPnlUsdt)[0];
	if (worstSym && worstSym.netPnlUsdt < -5) {
		weaknesses.push(`拖累最明显标的：${worstSym.label}（${worstSym.trades} 笔，净亏 ${worstSym.netPnlUsdt.toFixed(2)} U）`);
	}

	if (p.executionStyle === "gtx" && p.enabledStrategies.includes("volatility_breakout")) {
		weaknesses.push("波动突破 (15m) 使用 GTX 被动挂单存在严重逆向选择（真突破不回头成交不了，成交的多为假突破），建议改用 ORB 30m 市价策略。");
	}
	if (p.days < 90 && p.enabledStrategies.includes("midterm_4h_trend")) {
		weaknesses.push(`当前窗口仅 ${p.days}d，建议拉长至 90–120d 跨横盘+趋势全周期验证，避免单边市幸存者偏差。`);
	}

	// Build targeted experiments
	if (!p.enabledStrategies.includes("orb_30m_regular")) {
		const patch: Partial<UsEquityBacktestParams> = {
			enabledStrategies: ["orb_30m_regular"],
			days: Math.max(90, p.days),
			executionStyle: "market",
			folds: 4,
			label: "A/B：美股常规盘 ORB 30m（长周期稳健对照）",
		};
		experiments.push({
			title: "切换为美股常规盘 ORB 30m 开盘突破",
			hypothesis: "仅在 10:00–13:00 ET 机构流动性窗口顺势突破，15:45 ET 自动日内平仓规避隔夜跳空与横盘拉锯",
			patch,
			resolvedParams: validateUsEquityBacktestInput({ ...p, ...patch }, p),
		});
	}
	if (p.executionStyle === "market") {
		const patch: Partial<UsEquityBacktestParams> = { executionStyle: "gtx", label: "A/B：切换 Post-Only GTX 被动挂单" };
		experiments.push({
			title: "切换为 Post-Only GTX 被动挂单",
			hypothesis: "降低入场费率与滑点，验证挂单成交率与 PF 提升幅度",
			patch,
			resolvedParams: validateUsEquityBacktestInput({ ...p, ...patch }, p),
		});
	}
	if (
		(p.enabledStrategies.includes("trend_pullback") || p.enabledStrategies.includes("volatility_breakout")) &&
		!p.require4hAlignment
	) {
		const patch: Partial<UsEquityBacktestParams> = {
			require4hAlignment: true,
			postSlCooldownMinutes: Math.max(60, p.postSlCooldownMinutes),
			label: "A/B：开启 15m 顺 4H 共振 + 60m 冷却",
		};
		experiments.push({
			title: "开启 15m 顺 4H 共振 + 止损冷却",
			hypothesis: "过滤逆 4H 大趋势的 15m 噪音信号，减少手续费磨损与连续止损",
			patch,
			resolvedParams: validateUsEquityBacktestInput({ ...p, ...patch }, p),
		});
	}
	if (p.enabledStrategies.length > 1) {
		const patch: Partial<UsEquityBacktestParams> = {
			enabledStrategies: ["midterm_4h_trend"],
			label: "A/B：仅保留 4H 波段趋势基准",
		};
		experiments.push({
			title: "纯 4H 波段趋势单策略对照",
			hypothesis: "排除 15m 仓位抢占，验证纯 4H 波段的夏普与回撤上限",
			patch,
			resolvedParams: validateUsEquityBacktestInput({ ...p, ...patch }, p),
		});
	} else {
		const patch: Partial<UsEquityBacktestParams> = {
			takeProfitRMultiple: Number(Math.min(4.0, p.takeProfitRMultiple + 0.5).toFixed(1)),
			label: `A/B：止盈放宽至 ${Math.min(4.0, p.takeProfitRMultiple + 0.5).toFixed(1)}R`,
		};
		experiments.push({
			title: "放宽止盈目标至更高盈亏比",
			hypothesis: "趋势延续行情下检验拉高止盈 R 倍数能否进一步提升期望收益",
			patch,
			resolvedParams: validateUsEquityBacktestInput({ ...p, ...patch }, p),
		});
	}

	const highOverfit = s.totalTrades < 15 || (foldRatio < 0.5 && s.netPnlUsdt > 0);
	const overfitRisk: "low" | "medium" | "high" = highOverfit
		? "high"
		: foldRatio >= 0.66 && s.totalTrades >= 30 && s.profitFactor >= 1.3
			? "low"
			: "medium";
	const verdict: "pass" | "caution" | "reject" =
		s.netPnlUsdt > 0 && s.profitFactor >= 1.25 && s.totalTrades >= 20 && s.maxDrawdownPct <= 22 && foldRatio >= 0.5
			? "pass"
			: s.netPnlUsdt <= 0 || s.profitFactor < 1.05 || s.maxDrawdownPct > 35
				? "reject"
				: "caution";

	return {
		verdict,
		headline:
			verdict === "pass"
				? `跨周期整体稳健（PF ${s.profitFactor.toFixed(2)}，${s.positiveFolds}/${s.totalFolds} 折为正），具备进入实盘观察或小额上线条件。`
				: verdict === "reject"
					? `当前参数组合期望偏弱或回撤过高（PF ${s.profitFactor.toFixed(2)}，最大回撤 -${s.maxDrawdownPct.toFixed(1)}%），不建议直接上线。`
					: `收益与风控表现中性（PF ${s.profitFactor.toFixed(2)}，最大回撤 -${s.maxDrawdownPct.toFixed(1)}%），建议先按下方对照实验收敛噪音。`,
		overfitRisk,
		overfitReason:
			overfitRisk === "low"
				? `样本量充足（${s.totalTrades} 笔）且多折 SPY/QQQ 不同市况下保持正收益。`
				: overfitRisk === "high"
					? `样本偏少（${s.totalTrades} 笔）或正折率偏低（${s.positiveFolds}/${s.totalFolds}），存在单一波段过拟合风险。`
					: `部分折次或个别标的波动较大，建议结合 GTX 挂单与标的池筛选再验证一轮。`,
		strengths: strengths.length ? strengths : ["已完成全时段严格因果仿真并计入双边费率滑点。"],
		weaknesses: weaknesses.length ? weaknesses : ["暂未发现显著结构性短板，建议扩展至 90d 复核跨财报稳健性。"],
		experiments: experiments.slice(0, 3),
		source: "fallback",
		generatedAt: new Date().toISOString(),
	};
}

export async function diagnoseUsEquityBacktestResult(
	result: UsEquityBacktestResult,
	deps: { llmConfig?: LlmClientConfig; fetchImpl?: typeof globalThis.fetch } = {},
): Promise<UsEquityBacktestDiagnosis> {
	const fb = buildFallbackDiagnosis(result);
	const systemPrompt = [
		"你是严谨的量化风控与反过拟合评审专家，负责评审币安美股 USDT 永续策略回测报告。请仅输出 JSON 对象。",
		"评审维度：样本量、Walk-Forward 多折与 SPY/QQQ 大盘市况一致性、最大回撤与连亏、费滑点占比、分策略与分标的集中度、GTX 挂单成交率。",
		"输出 JSON 结构：",
		'{"verdict":"pass|caution|reject","headline":"一句话总评","overfitRisk":"low|medium|high","overfitReason":"过拟合判断依据","strengths":["优势1","优势2"],"weaknesses":["风险1","风险2"],"experiments":[{"title":"实验名称","hypothesis":"假设说明","patch":{...合法参数patch}}]}',
	].join("\n");
	const compactReport = {
		params: result.params,
		dataWindow: result.dataWindow,
		summary: result.summary,
		folds: result.folds,
		byStrategy: result.byStrategy,
		bySymbol: result.bySymbol,
	};

	try {
		const { json, model } = await callOpenAiJson(
			systemPrompt,
			`美股回测报告摘要：\n${JSON.stringify(compactReport)}`,
			deps,
		);
		const verdict = ["pass", "caution", "reject"].includes(String(json.verdict))
			? (String(json.verdict) as "pass" | "caution" | "reject")
			: fb.verdict;
		const overfitRisk = ["low", "medium", "high"].includes(String(json.overfitRisk))
			? (String(json.overfitRisk) as "low" | "medium" | "high")
			: fb.overfitRisk;
		const rawExps = Array.isArray(json.experiments) ? json.experiments : [];
		const experiments: UsEquityBacktestExperimentSuggestion[] = rawExps
			.slice(0, 3)
			.map((item: any) => {
				const patch = item?.patch && typeof item.patch === "object" ? item.patch : {};
				return {
					title: String(item?.title || "对照实验"),
					hypothesis: String(item?.hypothesis || "验证参数调整对稳健性的影响"),
					patch,
					resolvedParams: validateUsEquityBacktestInput(
						{ ...result.params, ...patch, label: String(item?.title || "AI 对照实验").slice(0, 48) },
						result.params,
					),
				};
			});
		return {
			verdict,
			headline: String(json.headline || fb.headline),
			overfitRisk,
			overfitReason: String(json.overfitReason || fb.overfitReason),
			strengths: Array.isArray(json.strengths) && json.strengths.length ? json.strengths.map(String).slice(0, 4) : fb.strengths,
			weaknesses: Array.isArray(json.weaknesses) && json.weaknesses.length ? json.weaknesses.map(String).slice(0, 4) : fb.weaknesses,
			experiments: experiments.length ? experiments : fb.experiments,
			source: "llm",
			model,
			generatedAt: new Date().toISOString(),
		};
	} catch (err) {
		return { ...fb, warning: err instanceof Error ? err.message : String(err) };
	}
}

async function readLiveConfigValue(db: Client, key: string, fallback: string): Promise<string> {
	if (db === defaultDb) {
		try {
			return await getRuntimeStringUncached(key, fallback, db);
		} catch {
			// fall back to DB/runtimeConfig
		}
	}
	try {
		const r = await db.execute({
			sql: "SELECT value FROM system_config WHERE key IN (?, ?) ORDER BY CASE WHEN key=? THEN 0 ELSE 1 END LIMIT 1",
			args: [`runtime:${key}`, key, `runtime:${key}`],
		});
		if (r.rows[0]?.value !== undefined && r.rows[0]?.value !== null) {
			return String(r.rows[0].value);
		}
	} catch {
		// fall back to runtimeConfig
	}
	return getRuntimeString(key, process.env[key] || fallback);
}

function normalizeVal(raw: string, kind: "number" | "csv" | "string"): string {
	const t = String(raw ?? "").trim();
	if (kind === "number") {
		const n = Number(t);
		return Number.isFinite(n) ? String(Number(n.toFixed(4))) : t;
	}
	if (kind === "csv") {
		return t
			.split(",")
			.map((s) => s.trim().toUpperCase())
			.filter(Boolean)
			.join(",");
	}
	return t;
}

export async function previewUsEquityBacktestApply(
	runId: string,
	db: Client = defaultDb,
): Promise<UsEquityBacktestApplyPreview> {
	const record = await getUsEquityBacktestRun(runId, db);
	if (!record) throw new Error("未找到对应的美股回测记录");

	const { result, appliedAt } = record;
	const p = result.params;
	const s = result.summary;
	const settings = await getTokenizedStockContractSettings();

	const warnings: string[] = [];
	if (s.totalTrades < 20) warnings.push(`样本量不足（仅 ${s.totalTrades} 笔，建议 ≥ 20 笔）`);
	if (s.netPnlUsdt <= 0) warnings.push(`净收益为负（${s.netPnlUsdt.toFixed(2)} U）`);
	if (s.profitFactor < 1.15) warnings.push(`利润因子偏低（PF ${s.profitFactor.toFixed(2)} < 1.15）`);
	if (s.totalFolds > 0 && s.positiveFolds / s.totalFolds < 0.5) {
		warnings.push(`Walk-Forward 一致性不足（仅 ${s.positiveFolds}/${s.totalFolds} 折为正）`);
	}
	if (s.maxDrawdownPct > 25) warnings.push(`最大回撤偏高（-${s.maxDrawdownPct.toFixed(1)}% > 25%）`);

	const protectedNotes = [
		"仅同步美股永续策略与仓位风控参数，绝不会修改实盘开关（executionMode）或总资金预算（budgetUsdt）。",
		"不会强行平仓或篡改已在持仓的美股仓位及其币安原生止损单。",
	];

	const specs: Array<{
		key: string;
		label: string;
		nextValue: string;
		fallback: string;
		kind: "number" | "csv" | "string";
		note?: string;
	}> = [
		{
			key: "TOKENIZED_STOCK_CONTRACT_WATCHLIST",
			label: "美股监控列表 (Watchlist)",
			nextValue: p.symbols.join(","),
			fallback: settings.watchlist.map((w) => w.symbol).join(","),
			kind: "csv",
		},
		{
			key: "TOKENIZED_STOCK_CONTRACT_ENABLED_STRATEGIES",
			label: "启用量化策略",
			nextValue: p.enabledStrategies.join(","),
			fallback: settings.enabledStrategies.join(","),
			kind: "csv",
		},
		{
			key: "TOKENIZED_STOCK_CONTRACT_RISK_PERCENT",
			label: "单笔风险 (%)",
			nextValue: String(p.riskPercent),
			fallback: String(settings.riskPercent),
			kind: "number",
		},
		{
			key: "TOKENIZED_STOCK_CONTRACT_STOP_ATR_MULT",
			label: "止损倍数 (×ATR)",
			nextValue: String(p.stopAtrMult),
			fallback: String(settings.stopAtrMult),
			kind: "number",
		},
		{
			key: "TOKENIZED_STOCK_CONTRACT_TP_R_MULTIPLE",
			label: "止盈盈亏比 (R)",
			nextValue: String(p.takeProfitRMultiple),
			fallback: String(settings.takeProfitRMultiple),
			kind: "number",
		},
		{
			key: "TOKENIZED_STOCK_CONTRACT_BREAKEVEN_R_MULTIPLE",
			label: "移动保本触发 (R)",
			nextValue: String(p.breakevenRMultiple),
			fallback: String(settings.breakevenRMultiple),
			kind: "number",
		},
		{
			key: "TOKENIZED_STOCK_CONTRACT_MAX_HOLDING_HOURS",
			label: "最大持仓时长 (小时)",
			nextValue: String(p.maxHoldingHours),
			fallback: String(settings.maxHoldingHours),
			kind: "number",
		},
		{
			key: "TOKENIZED_STOCK_CONTRACT_MAX_CONCURRENT_POSITIONS",
			label: "最大并发持仓数",
			nextValue: String(p.maxConcurrentPositions),
			fallback: String(settings.maxConcurrentPositions),
			kind: "number",
		},
		{
			key: "TOKENIZED_STOCK_CONTRACT_MAX_SECTOR_POSITIONS",
			label: "同板块最大持仓数",
			nextValue: String(p.maxSectorPositions),
			fallback: String(settings.maxSectorPositions),
			kind: "number",
		},
		{
			key: "TOKENIZED_STOCK_CONTRACT_WEEKEND_GUARD",
			label: "周末防跳空策略",
			nextValue: p.weekendGuardMode,
			fallback: settings.weekendGuardMode,
			kind: "string",
		},
		{
			key: "TOKENIZED_STOCK_CONTRACT_ALLOW_OVERNIGHT_ENTRIES",
			label: "允许夜盘新开仓",
			nextValue: String(p.allowOvernightEntries),
			fallback: String(settings.allowOvernightEntries),
			kind: "string",
		},
		{
			key: "TOKENIZED_STOCK_CONTRACT_RESTING_LIMIT_ENABLED",
			label: "被动限价挂单 (Post-Only GTX)",
			nextValue: String(p.executionStyle === "gtx"),
			fallback: String(settings.restingLimitEnabled),
			kind: "string",
		},
		{
			key: "TOKENIZED_STOCK_CONTRACT_RESTING_MAX_TTL_MINUTES",
			label: "被动限价挂单最长有效时长 (分钟)",
			nextValue: String(Math.max(10, Math.min(720, Math.round(p.gtxTtlMinutes || 45)))),
			fallback: String(settings.restingMaxTtlMinutes),
			kind: "number",
		},
		{
			key: "TOKENIZED_STOCK_CONTRACT_RESTING_MAX_CONCURRENT",
			label: "最大并发被动挂单数",
			nextValue: String(
				p.executionStyle === "gtx"
					? Math.max(2, Math.min(8, p.maxConcurrentPositions))
					: settings.restingMaxConcurrent,
			),
			fallback: String(settings.restingMaxConcurrent),
			kind: "number",
		},
		{
			key: "TOKENIZED_STOCK_CONTRACT_PREMARKET_GATE_MODE",
			label: "盘前环境闸门模式",
			nextValue: p.preMarketGateMode || "balanced",
			fallback: settings.preMarketGateMode,
			kind: "string",
		},
	];

	const diffs: UsEquityBacktestApplyDiffItem[] = [];
	for (const spec of specs) {
		const cur = await readLiveConfigValue(db, spec.key, spec.fallback);
		const changed = normalizeVal(cur, spec.kind) !== normalizeVal(spec.nextValue, spec.kind);
		diffs.push({
			key: spec.key,
			label: spec.label,
			currentValue: cur,
			nextValue: spec.nextValue,
			changed,
			...(spec.note ? { note: spec.note } : {}),
		});
	}

	return {
		runId,
		label: p.label || `${p.enabledStrategies.join("+")} (${p.days}d)`,
		passedQualityGate: warnings.length === 0,
		warnings,
		protectedNotes,
		diffs,
		changedCount: diffs.filter((d) => d.changed).length,
		summary: s,
		appliedAt,
	};
}

export async function applyUsEquityBacktestToLive(
	runId: string,
	options: { force?: boolean } = {},
	db: Client = defaultDb,
): Promise<{ preview: UsEquityBacktestApplyPreview; appliedAt: string; appliedKeys: string[]; message: string }> {
	const preview = await previewUsEquityBacktestApply(runId, db);
	if (!preview.passedQualityGate && !options.force) {
		throw new Error(`未通过稳健质量门禁（${preview.warnings.join("；")}），如需强制应用请二次确认`);
	}
	const changed = preview.diffs.filter((d) => d.changed);
	const appliedKeys: string[] = [];
	if (changed.length > 0) {
		await db.execute(`
			CREATE TABLE IF NOT EXISTS system_config (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				key TEXT NOT NULL UNIQUE,
				value TEXT NOT NULL,
				updated_at TEXT NOT NULL
			)
		`);
		const updates: Record<string, string> = {};
		for (const d of changed) {
			updates[d.key] = d.nextValue;
			appliedKeys.push(d.key);
		}
		await syncRuntimeBackedAdvancedSettings(db, updates);
	} else {
		invalidateRuntimeConfigCache();
	}
	const appliedAt = await markUsEquityBacktestApplied(runId, db);
	return {
		preview: { ...preview, appliedAt },
		appliedAt,
		appliedKeys,
		message:
			appliedKeys.length > 0
				? `已将美股回测参数应用至运行配置（变更 ${appliedKeys.length} 项），下一轮决策立即生效。`
				: "当前美股运行配置已与该回测方案一致，无需写入变更。",
	};
}
