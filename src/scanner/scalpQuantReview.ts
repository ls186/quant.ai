import { createClient } from "../database/runtimeClient";
import type { InValue } from "@libsql/core/api";
import {
	buildScalpPaperSignalSamples,
	type ScalpPaperSignalSample,
} from "../services/paperTradingPerformance";
import { getScalpQuantRuntimeStats } from "./scalpQuantLane";
import type { ScannerGateEvent } from "./types/decision";
import { getRecentScannerGateEvents } from "./utils/gateEvents";

const SCALP_QUANT_ROUTE = "scanner:scalp_quant_candidate";
const DEFAULT_LIMIT = 120;

const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

type DbRow = Record<string, unknown>;

export interface ScalpQuantReviewOptions {
	limit?: number;
	sinceMinutes?: number;
}

export interface ScalpQuantShadowTrade {
	id?: number;
	timestamp: string;
	symbol: string;
	side: "long" | "short";
	type: "open" | "close";
	price: number;
	amountUsdt: number;
	pnl?: number;
	fee?: number;
	source: string;
	route: string;
	strategy?: string;
	grade?: string;
	metadata?: Record<string, unknown>;
}

export interface ScalpQuantShadowBreakdownBucket {
	key: string;
	count: number;
	wins: number;
	losses: number;
	winRate: number;
	grossPnlBeforeFees: number;
	realizedPnl: number;
	fees: number;
	netPnlAfterFees: number;
	profitFactor: number;
}

export interface ScalpQuantReviewSnapshot {
	generatedAt: string;
	window: {
		since?: string;
		limit: number;
	};
	runtime: ReturnType<typeof getScalpQuantRuntimeStats>;
	gate: {
		total: number;
		passed: number;
		blocked: number;
		byReason: Array<{ reasonCode: string; label: string; count: number }>;
		recent: ScannerGateEvent[];
	};
	shadow: {
		totalTrades: number;
		openTrades: number;
		rawCloseTrades: number;
		closeTrades: number;
		grossPnlBeforeFees: number;
		realizedPnl: number;
		openFees: number;
		closeFees: number;
		fees: number;
		netPnlAfterFees: number;
		winRate: number;
		profitFactor: number;
		feeCompletenessRate: number;
		marketDataCompletenessRate: number;
		bySymbol: ScalpQuantShadowBreakdownBucket[];
		byRegime: ScalpQuantShadowBreakdownBucket[];
		byGrade: ScalpQuantShadowBreakdownBucket[];
		samples: ScalpPaperSignalSample[];
		recent: ScalpQuantShadowTrade[];
	};
	suggestions: string[];
	llmReviewInput: {
		hotPathUsesLlm: false;
		goal: string;
		allowedActions: string[];
		metrics: {
			emitted: number;
			orders: number;
			openTrades: number;
			closeTrades: number;
			netPnlAfterFees: number;
			winRate: number;
			topBlockedReason?: string;
		};
	};
}

function normalizeLimit(value: unknown): number {
	const parsed = Math.floor(Number(value));
	if (!Number.isFinite(parsed)) return DEFAULT_LIMIT;
	return Math.max(20, Math.min(500, parsed));
}

function normalizeSinceMinutes(value: unknown): number | undefined {
	const parsed = Math.floor(Number(value));
	if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
	return Math.min(24 * 60, parsed);
}

function numberOrZero(value: unknown): number {
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : 0;
}

function parseJsonObject(value: unknown): Record<string, unknown> | undefined {
	if (!value) return undefined;
	if (typeof value === "object" && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	try {
		const parsed = JSON.parse(String(value));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

function reasonLabel(reasonCode: string): string {
	const labels: Record<string, string> = {
		scalp_quant_pass: "短线量化通过",
		scalp_quant_signal_emitted: "短线量化入选直开",
		scalp_quant_score_below_min: "短线量化评分不足",
		scalp_quant_insufficient_direction_evidence: "方向证据不足",
		scalp_quant_direction_conflict: "方向证据冲突",
		scalp_quant_15m_structure_required: "15m结构不足",
		scalp_quant_spread_too_wide: "价差过大",
		scalp_quant_depth_too_thin: "深度不足",
		scalp_quant_rsi_oversold_short: "RSI 极端超卖反向保护",
		scalp_quant_rsi_overbought_long: "RSI 极端超买反向保护",
		scalp_quant_momentum_not_confirmed: "动量或突破未确认",
		scalp_quant_momentum_counter_trend_blocked: "逆趋势动量被阻止",
		scalp_quant_ranking_not_selected: "短线量化排名未入选",
		scalp_quant_rate_limited: "短线量化每分钟限流",
		scalp_quant_cooldown: "短线直开冷却",
	};
	return labels[reasonCode] || reasonCode || "未知原因";
}

function rowToShadowTrade(row: DbRow): ScalpQuantShadowTrade {
	const side = String(row.side || "");
	const type = String(row.type || "");
	const pnl =
		row.pnl === null || row.pnl === undefined
			? undefined
			: numberOrZero(row.pnl);
	const fee =
		row.fee === null || row.fee === undefined
			? undefined
			: numberOrZero(row.fee);
	return {
		id: row.id === undefined ? undefined : numberOrZero(row.id),
		timestamp: String(row.timestamp || ""),
		symbol: String(row.symbol || ""),
		side: side === "short" ? "short" : "long",
		type: type === "close" ? "close" : "open",
		price: numberOrZero(row.price),
		amountUsdt: numberOrZero(row.amount_usdt),
		pnl,
		fee,
		source: String(row.source || ""),
		route: String(row.route || row.source || ""),
		strategy: row.strategy ? String(row.strategy) : undefined,
		grade: row.grade ? String(row.grade) : undefined,
		metadata: parseJsonObject(row.metadata_json),
	};
}

function readStrategyFamilyFromMetadata(
	metadata?: Record<string, unknown>,
): string {
	if (!metadata) return "";
	const details = parseJsonObject(metadata.details);
	const scalpQuant = parseJsonObject(metadata._scalpQuant);
	return String(
		metadata.strategyFamily ||
			details?.strategyFamily ||
			scalpQuant?.strategyFamily ||
			"",
	)
		.trim()
		.toLowerCase();
}

function buildSampleBreakdown(
	samples: ScalpPaperSignalSample[],
	keyForSample: (sample: ScalpPaperSignalSample) => string,
): ScalpQuantShadowBreakdownBucket[] {
	const buckets = new Map<
		string,
		{
			count: number;
			wins: number;
			losses: number;
			grossPnlBeforeFees: number;
			realizedPnl: number;
			fees: number;
			netPnlAfterFees: number;
			grossProfit: number;
			grossLoss: number;
		}
	>();
	for (const sample of samples) {
		const key = keyForSample(sample) || "unknown";
		const bucket = buckets.get(key) || {
			count: 0,
			wins: 0,
			losses: 0,
			grossPnlBeforeFees: 0,
			realizedPnl: 0,
			fees: 0,
			netPnlAfterFees: 0,
			grossProfit: 0,
			grossLoss: 0,
		};
		bucket.count += 1;
		bucket.grossPnlBeforeFees += sample.grossPnl;
		bucket.realizedPnl += sample.realizedPnl;
		bucket.fees += sample.totalFees;
		bucket.netPnlAfterFees += sample.netPnl;
		if (sample.netPnl > 0) {
			bucket.wins += 1;
			bucket.grossProfit += sample.netPnl;
		} else if (sample.netPnl < 0) {
			bucket.losses += 1;
			bucket.grossLoss += Math.abs(sample.netPnl);
		}
		buckets.set(key, bucket);
	}
	return Array.from(buckets.entries())
		.map(([key, bucket]) => ({
			key,
			count: bucket.count,
			wins: bucket.wins,
			losses: bucket.losses,
			winRate: bucket.count > 0 ? bucket.wins / bucket.count : 0,
			grossPnlBeforeFees: bucket.grossPnlBeforeFees,
			realizedPnl: bucket.realizedPnl,
			fees: bucket.fees,
			netPnlAfterFees: bucket.netPnlAfterFees,
			profitFactor:
				bucket.grossLoss > 0
					? bucket.grossProfit / bucket.grossLoss
					: bucket.grossProfit > 0
						? Number.POSITIVE_INFINITY
						: 0,
		}))
		.sort(
			(a, b) =>
				b.count - a.count ||
				a.netPnlAfterFees - b.netPnlAfterFees ||
				a.key.localeCompare(b.key),
		);
}

function tradePairKey(trade: ScalpQuantShadowTrade): string {
	return [
		trade.symbol,
		trade.side,
		trade.strategy || "",
		trade.route || "",
	].join("|");
}

function findBestOpenTrade(
	closeTrade: ScalpQuantShadowTrade,
	openTrades: ScalpQuantShadowTrade[],
): ScalpQuantShadowTrade | undefined {
	const closeTs = Date.parse(closeTrade.timestamp);
	let best: ScalpQuantShadowTrade | undefined;
	let bestTs = Number.NEGATIVE_INFINITY;
	for (const openTrade of openTrades) {
		const openTs = Date.parse(openTrade.timestamp);
		if (Number.isFinite(closeTs) && Number.isFinite(openTs) && openTs > closeTs)
			continue;
		if (!Number.isFinite(openTs)) return openTrade;
		if (openTs > bestTs) {
			best = openTrade;
			bestTs = openTs;
		}
	}
	return best || openTrades[0];
}

function enrichCloseTradeMetadataFromOpenTrades(
	trades: ScalpQuantShadowTrade[],
): ScalpQuantShadowTrade[] {
	const opensByKey = new Map<string, ScalpQuantShadowTrade[]>();
	for (const trade of trades) {
		if (
			trade.type !== "open" ||
			!readStrategyFamilyFromMetadata(trade.metadata)
		)
			continue;
		const key = tradePairKey(trade);
		const existing = opensByKey.get(key) || [];
		existing.push(trade);
		opensByKey.set(key, existing);
	}
	if (opensByKey.size === 0) return trades;
	return trades.map((trade) => {
		if (
			trade.type !== "close" ||
			readStrategyFamilyFromMetadata(trade.metadata)
		)
			return trade;
		const openTrade = findBestOpenTrade(
			trade,
			opensByKey.get(tradePairKey(trade)) || [],
		);
		if (!openTrade?.metadata) return trade;
		return {
			...trade,
			metadata: {
				...openTrade.metadata,
				openFee: numberOrZero(openTrade.fee),
				...(trade.metadata || {}),
			},
		};
	});
}

async function readScalpQuantShadowTrades(
	limit: number,
	since?: string,
): Promise<ScalpQuantShadowTrade[]> {
	const clauses = ["route = ?"];
	const args: InValue[] = [SCALP_QUANT_ROUTE];
	if (since) {
		clauses.push("timestamp >= ?");
		args.push(since);
	}
	args.push(limit);
	try {
		const result = await dbClient.execute({
			sql: `SELECT * FROM paper_trades
			      WHERE ${clauses.join(" AND ")}
			      ORDER BY timestamp DESC, id DESC LIMIT ?`,
			args,
		});
		return enrichCloseTradeMetadataFromOpenTrades(
			(result.rows as DbRow[]).map(rowToShadowTrade),
		);
	} catch {
		return [];
	}
}

function summarizeReasons(events: ScannerGateEvent[]) {
	const counts = new Map<string, number>();
	for (const event of events) {
		const key = event.reasonCode || "unknown";
		counts.set(key, (counts.get(key) || 0) + 1);
	}
	return Array.from(counts.entries())
		.sort((a, b) => b[1] - a[1])
		.map(([reasonCode, count]) => ({
			reasonCode,
			label: reasonLabel(reasonCode),
			count,
		}));
}

function buildSuggestions(params: {
	reasons: Array<{ reasonCode: string; count: number }>;
	shadow: ScalpQuantReviewSnapshot["shadow"];
	runtime: ReturnType<typeof getScalpQuantRuntimeStats>;
}): string[] {
	const suggestions: string[] = [];
	const topReason = params.reasons[0]?.reasonCode;
	if (!topReason && params.shadow.openTrades === 0) {
		suggestions.push("短线量化样本不足，先运行 30-60 分钟再让 LLM 复盘参数。");
	}
	if (topReason === "scalp_quant_score_below_min") {
		suggestions.push(
			"主要拦截来自评分不足，优先检查短线模板是否过严；影子净收益转正后再小幅下调最小评分。",
		);
	}
	if (topReason === "scalp_quant_insufficient_direction_evidence") {
		suggestions.push(
			"方向证据不足占比最高，保持至少 2 个方向证据，优先补 1m/3m 动量和盘口证据。",
		);
	}
	if (
		topReason === "scalp_quant_spread_too_wide" ||
		topReason === "scalp_quant_depth_too_thin"
	) {
		suggestions.push(
			"主要问题是流动性不足，不建议为了提高频率放宽价差或深度阈值。",
		);
	}
	if (
		topReason === "scalp_quant_cooldown" ||
		topReason === "scalp_quant_rate_limited"
	) {
		suggestions.push(
			"冷却或限流拦截较多，若影子胜率和净收益稳定为正，可让 LLM 评估缩短冷却或提高每分钟上限。",
		);
	}
	if (params.shadow.closeTrades > 0 && params.shadow.netPnlAfterFees < 0) {
		suggestions.push(
			"影子交易扣除手续费后为负，暂时提高评分阈值或降低 TOP_N，避免高频低质量进场。",
		);
	}
	if (
		params.shadow.closeTrades > 0 &&
		params.shadow.netPnlAfterFees > 0 &&
		params.shadow.winRate >= 0.5
	) {
		suggestions.push(
			"影子交易扣费后为正且胜率可接受，可用 LLM 复盘是否小幅放宽冷却或排名窗口。",
		);
	}
	if (params.runtime.emitted > 0 && params.shadow.openTrades === 0) {
		suggestions.push(
			"短线量化已发出可执行候选但影子流水为空，请确认影子账户是否启用。",
		);
	}
	return suggestions.slice(0, 5);
}

export async function buildScalpQuantReviewSnapshot(
	options: ScalpQuantReviewOptions = {},
): Promise<ScalpQuantReviewSnapshot> {
	const limit = normalizeLimit(options.limit);
	const sinceMinutes = normalizeSinceMinutes(options.sinceMinutes);
	const since = sinceMinutes
		? new Date(Date.now() - sinceMinutes * 60_000).toISOString()
		: undefined;
	const [gateEvents, shadowTrades] = await Promise.all([
		getRecentScannerGateEvents({ stage: "scalp_quant", since, limit }),
		readScalpQuantShadowTrades(limit, since),
	]);
	const reasons = summarizeReasons(gateEvents);
	const openTrades = shadowTrades.filter((trade) => trade.type === "open");
	const rawCloseTrades = shadowTrades.filter((trade) => trade.type === "close");
	const samples = buildScalpPaperSignalSamples(rawCloseTrades);
	const realizedPnl = samples.reduce(
		(sum, sample) => sum + sample.realizedPnl,
		0,
	);
	const openFees = samples.reduce(
		(sum, sample) => sum + sample.openFee,
		0,
	);
	const closeFees = samples.reduce(
		(sum, sample) => sum + sample.closeFee,
		0,
	);
	const fees = openFees + closeFees;
	const grossPnlBeforeFees = samples.reduce(
		(sum, sample) => sum + sample.grossPnl,
		0,
	);
	const netPnlAfterFees = samples.reduce(
		(sum, sample) => sum + sample.netPnl,
		0,
	);
	const winningCloses = samples.filter((sample) => sample.won).length;
	const grossProfit = samples.reduce(
		(sum, sample) => sum + Math.max(0, sample.netPnl),
		0,
	);
	const grossLoss = samples.reduce(
		(sum, sample) => sum + Math.max(0, -sample.netPnl),
		0,
	);
	const runtime = getScalpQuantRuntimeStats();
	const shadow: ScalpQuantReviewSnapshot["shadow"] = {
		totalTrades: shadowTrades.length,
		openTrades: openTrades.length,
		rawCloseTrades: rawCloseTrades.length,
		closeTrades: samples.length,
		grossPnlBeforeFees,
		realizedPnl,
		openFees,
		closeFees,
		fees,
		netPnlAfterFees,
		winRate: samples.length > 0 ? winningCloses / samples.length : 0,
		profitFactor:
			grossLoss > 0
				? grossProfit / grossLoss
				: grossProfit > 0
					? Number.POSITIVE_INFINITY
					: 0,
		feeCompletenessRate:
			samples.length > 0
				? samples.filter((sample) => sample.feeCompleteness).length /
					samples.length
				: 1,
		marketDataCompletenessRate:
			samples.length > 0
				? samples.filter((sample) => sample.marketDataComplete).length /
					samples.length
				: 1,
		bySymbol: buildSampleBreakdown(samples, (sample) => sample.symbol),
		byRegime: buildSampleBreakdown(samples, (sample) => sample.regime),
		byGrade: buildSampleBreakdown(samples, (sample) => sample.grade),
		samples,
		recent: shadowTrades,
	};
	const gate: ScalpQuantReviewSnapshot["gate"] = {
		total: gateEvents.length,
		passed: gateEvents.filter((event) => event.action === "pass").length,
		blocked: gateEvents.filter((event) => event.action !== "pass").length,
		byReason: reasons,
		recent: gateEvents,
	};
	const suggestions = buildSuggestions({ reasons, shadow, runtime });
	return {
		generatedAt: new Date().toISOString(),
		window: { since, limit },
		runtime,
		gate,
		shadow,
		suggestions,
		llmReviewInput: {
			hotPathUsesLlm: false,
			goal: "复盘短线量化 lane 的扣费后期望，并给出阈值、冷却、TOP_N、排名窗口的参数调整建议。",
			allowedActions: [
				"建议调整 SCANNER_SCALP_QUANT_MIN_SCORE",
				"建议调整 SCANNER_SCALP_QUANT_COOLDOWN_MS",
				"建议调整 SCANNER_SCALP_QUANT_MAX_PER_MINUTE",
				"建议调整 SCANNER_SCALP_QUANT_TOP_N",
				"建议保持当前参数继续观察",
			],
			metrics: {
				emitted: runtime.emitted,
				orders: runtime.orders,
				openTrades: shadow.openTrades,
				closeTrades: shadow.closeTrades,
				netPnlAfterFees: shadow.netPnlAfterFees,
				winRate: shadow.winRate,
				topBlockedReason: reasons[0]?.reasonCode,
			},
		},
	};
}
