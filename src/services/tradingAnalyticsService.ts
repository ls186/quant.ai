import { quantEnvironment } from "../quant/environment";
import type { Client } from "@libsql/client";
import { getLifecycleSqlGroupExpression } from "../utils/tradeLifecycle";

export type AnalyticsAssetClass = "all" | "crypto" | "us_equity";
export type AnalyticsRangePreset = "month" | "30d" | "90d" | "ytd" | "all" | "custom";
export type AnalyticsEquityMode = "live_and_testnet" | "all" | "dry_run" | "testnet" | "live";

export interface TradingAnalyticsQuery {
	assetClass?: string;
	range?: string;
	from?: string;
	to?: string;
	includeFunding?: boolean;
	equityMode?: string;
	nowMs?: number;
}

export interface AnalyticsNormalizedTrade {
	id: string;
	positionUid: string | null;
	symbol: string;
	assetClass: "crypto" | "us_equity";
	side: "long" | "short";
	strategy: string;
	entryTime: string | null;
	exitTime: string;
	exitDate: string; // YYYY-MM-DD (UTC+8)
	entryPrice: number;
	exitPrice: number;
	quantity: number;
	leverage: number;
	pnl: number;
	fee: number;
	closeLegs: number;
	holdingHours: number | null;
}

export interface AnalyticsDailyPoint {
	date: string;
	pnl: number;
	tradePnl: number;
	funding: number;
	fee: number;
	trades: number;
	wins: number;
	losses: number;
	cumPnl: number;
	peakCumPnl: number;
	drawdownUsdt: number;
}

export interface AnalyticsMonthlyRow {
	month: string; // YYYY-MM
	year: number;
	monthNum: number; // 1..12
	pnl: number;
	tradePnl: number;
	funding: number;
	fee: number;
	trades: number;
	wins: number;
	losses: number;
	winRatePct: number;
	tradingDays: number;
	winDays: number;
}

export interface AnalyticsGroupMetric {
	key: string;
	symbol?: string;
	assetClass?: "crypto" | "us_equity";
	trades: number;
	wins: number;
	losses: number;
	winRatePct: number;
	netPnl: number;
	fee: number;
	profitFactor: number;
	avgPnl: number;
}

export interface AnalyticsSideMetric {
	trades: number;
	wins: number;
	losses: number;
	winRatePct: number;
	netPnl: number;
	profitFactor: number;
	avgPnl: number;
}

export interface AnalyticsTimeBucket {
	bucket: number; // weekday: 1(Mon)..7(Sun), hour: 0..23
	trades: number;
	wins: number;
	winRatePct: number;
	netPnl: number;
}

export interface TradingAnalyticsOverview {
	success: true;
	generatedAt: string;
	filters: {
		assetClass: AnalyticsAssetClass;
		range: AnalyticsRangePreset;
		from: string | null;
		to: string | null;
		includeFunding: boolean;
		timeZone: "Asia/Shanghai";
	};
	summary: {
		netPnl: number;
		tradePnl: number;
		totalFee: number;
		totalFunding: number;
		grossProfit: number;
		grossLoss: number;
		totalTrades: number;
		winTrades: number;
		lossTrades: number;
		breakevenTrades: number;
		winRatePct: number;
		profitFactor: number;
		expectancy: number;
		avgWin: number;
		avgLoss: number;
		payoffRatio: number;
		tradingDays: number;
		winDays: number;
		lossDays: number;
		flatDays: number;
		dayWinRatePct: number;
		bestDay: { date: string; pnl: number; trades: number } | null;
		worstDay: { date: string; pnl: number; trades: number } | null;
		maxWinStreak: number;
		maxLossStreak: number;
		currentStreak: number;
		maxDrawdownUsdt: number;
		maxDrawdownPct: number;
		sharpeRatio: number;
		avgHoldingHours: number;
	};
	dailySeries: AnalyticsDailyPoint[];
	monthlyMatrix: AnalyticsMonthlyRow[];
	bySymbol: AnalyticsGroupMetric[];
	byStrategy: AnalyticsGroupMetric[];
	bySide: {
		long: AnalyticsSideMetric;
		short: AnalyticsSideMetric;
	};
	byWeekday: AnalyticsTimeBucket[];
	byHour: AnalyticsTimeBucket[];
	trades: AnalyticsNormalizedTrade[];
}

const CHINA_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function roundNum(value: number, digits = 2): number {
	if (!Number.isFinite(value)) return 0;
	const factor = 10 ** digits;
	return Math.round((value + Number.EPSILON) * factor) / factor;
}

function parseTimestampMs(raw: unknown): number | null {
	if (raw == null) return null;
	if (typeof raw === "number") {
		if (!Number.isFinite(raw) || raw <= 0) return null;
		return raw > 1e12 ? raw : raw * 1000;
	}
	const text = String(raw).trim();
	if (!text) return null;
	if (/^\d+(\.\d+)?$/.test(text)) {
		const num = Number(text);
		if (!Number.isFinite(num) || num <= 0) return null;
		return num > 1e12 ? num : num * 1000;
	}
	const parsed = Date.parse(text);
	return Number.isFinite(parsed) ? parsed : null;
}

export function toChinaDateParts(ms: number): {
	year: number;
	month: number;
	day: number;
	hour: number;
	weekday: number; // 1=Mon .. 7=Sun
	dateStr: string;
	monthStr: string;
} {
	const shifted = new Date(ms + CHINA_OFFSET_MS);
	const year = shifted.getUTCFullYear();
	const month = shifted.getUTCMonth() + 1;
	const day = shifted.getUTCDate();
	const hour = shifted.getUTCHours();
	const rawDow = shifted.getUTCDay(); // 0=Sun..6=Sat
	const weekday = rawDow === 0 ? 7 : rawDow;
	const mm = String(month).padStart(2, "0");
	const dd = String(day).padStart(2, "0");
	return {
		year,
		month,
		day,
		hour,
		weekday,
		dateStr: `${year}-${mm}-${dd}`,
		monthStr: `${year}-${mm}`,
	};
}

function chinaDayStartMs(year: number, month: number, day: number): number {
	return Date.UTC(year, month - 1, day, 0, 0, 0, 0) - CHINA_OFFSET_MS;
}

function parseBoundDate(raw: string | undefined, endOfDay: boolean): number | null {
	if (!raw) return null;
	const text = String(raw).trim();
	if (!text) return null;
	const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
	if (ymd) {
		const start = chinaDayStartMs(Number(ymd[1]), Number(ymd[2]), Number(ymd[3]));
		return endOfDay ? start + DAY_MS - 1 : start;
	}
	return parseTimestampMs(text);
}

function resolveRangeBounds(
	rangeRaw: string | undefined,
	fromRaw: string | undefined,
	toRaw: string | undefined,
	nowMs: number,
): { preset: AnalyticsRangePreset; startMs: number | null; endMs: number | null } {
	const customStart = parseBoundDate(fromRaw, false);
	const customEnd = parseBoundDate(toRaw, true);
	if (customStart !== null || customEnd !== null) {
		return { preset: "custom", startMs: customStart, endMs: customEnd };
	}

	const normalized = String(rangeRaw || "90d").trim().toLowerCase();
	const nowParts = toChinaDateParts(nowMs);
	const todayStart = chinaDayStartMs(nowParts.year, nowParts.month, nowParts.day);
	const todayEnd = todayStart + DAY_MS - 1;

	if (normalized === "month") {
		return {
			preset: "month",
			startMs: chinaDayStartMs(nowParts.year, nowParts.month, 1),
			endMs: todayEnd,
		};
	}
	if (normalized === "30d") {
		return {
			preset: "30d",
			startMs: todayStart - 29 * DAY_MS,
			endMs: todayEnd,
		};
	}
	if (normalized === "ytd") {
		return {
			preset: "ytd",
			startMs: chinaDayStartMs(nowParts.year, 1, 1),
			endMs: todayEnd,
		};
	}
	if (normalized === "all") {
		return { preset: "all", startMs: null, endMs: null };
	}
	return {
		preset: "90d",
		startMs: todayStart - 89 * DAY_MS,
		endMs: todayEnd,
	};
}

function normalizeAssetClass(raw: string | undefined): AnalyticsAssetClass {
	const v = String(raw || "all").trim().toLowerCase();
	if (v === "crypto") return "crypto";
	if (v === "us_equity" || v === "equity") return "us_equity";
	return "all";
}

function normalizeSymbol(raw: unknown): string {
	return String(raw || "")
		.trim()
		.toUpperCase()
		.replace(/[_-]?USDT$/i, "") || "UNKNOWN";
}

function normalizeSide(raw: unknown): "long" | "short" {
	const v = String(raw || "").trim().toLowerCase();
	return v === "short" || v === "sell" ? "short" : "long";
}

function normalizeCryptoStrategy(input: {
	openedStrategy?: string | null;
	source?: string | null;
	intentNote?: string | null;
	positionUid?: string | null;
	timeHorizon?: string | null;
	riskProfile?: string | null;
	isPortfolioThesis?: boolean;
}): string {
	const rawStrategy = String(input.openedStrategy || "").trim().toLowerCase();
	const rawSource = String(input.source || "").trim().toLowerCase();
	const rawUid = String(input.positionUid || "").trim().toLowerCase();
	const rawNote = String(input.intentNote || "");

	let nestedStrategy = "";
	if (rawNote.startsWith("{")) {
		try {
			const parsed = JSON.parse(rawNote);
			nestedStrategy = String(
				parsed?.midTermTrend4h?.strategy ||
				parsed?.strategy ||
				parsed?.source ||
				"",
			).trim().toLowerCase();
		} catch {}
	}

	const combined = `${rawStrategy} ${nestedStrategy} ${rawSource}`;
	if (combined.includes("keltner")) return "midterm_4h_keltner_trail";
	if (combined.includes("midterm_4h_ema20") || combined.includes("ema20_gtx")) return "midterm_4h_ema20_gtx";
	if (combined.includes("range_reversion") || combined.includes("15m_gtx") || combined.includes("range_15m")) {
		return "range_reversion_15m_gtx";
	}
	if (input.isPortfolioThesis || combined.includes("portfolio")) return "portfolio_ai";
	if (rawSource === "manual" || rawUid.startsWith("manual-") || rawUid.startsWith("manual_")) return "manual";
	if (rawSource === "external" || rawUid.startsWith("ext-") || rawUid.startsWith("external-")) return "external";

	const profile = String(input.riskProfile || input.timeHorizon || "").trim().toLowerCase();
	if (profile === "medium_term") return "medium_term";
	if (profile === "short_term") return "short_term";
	if (profile === "scalp") return "scalp";
	if (profile === "long_term") return "long_term";
	return "other";
}

function normalizeEquityStrategy(input: {
	source?: string | null;
	meta?: Record<string, any>;
	posMeta?: Record<string, any>;
	positionUid?: string | null;
}): string {
	const rawStrategy = String(
		input.meta?.strategy ||
		input.posMeta?.strategy ||
		input.meta?.strategyId ||
		input.posMeta?.strategyId ||
		"",
	).trim().toLowerCase();
	const rawSource = String(input.source || "").trim().toLowerCase();
	const rawUid = String(input.positionUid || "").trim().toLowerCase();

	const combined = `${rawStrategy} ${rawSource}`;
	if (combined.includes("xsec_momentum")) return "xsec_momentum";
	if (combined.includes("ibs_rsi2")) return "ibs_rsi2_daily";
	if (combined.includes("crypto_proxy_zscore")) return "crypto_proxy_zscore";
	if (combined.includes("orb")) return "us_equity_orb";
	if (combined.includes("vwap")) return "us_equity_vwap";
	if (combined.includes("gap")) return "us_equity_gap";
	if (rawSource.includes("manual") || rawUid.includes("manual")) return "manual";
	if (rawSource.includes("external") || rawUid.startsWith("eq-ext") || rawUid.startsWith("ext-")) return "external";
	return "us_equity_other";
}

async function listExistingTables(db: Client): Promise<Set<string>> {
	const out = new Set<string>();
	try {
		const res = await db.execute("SELECT name FROM sqlite_master WHERE type='table'");
		for (const row of res.rows as any[]) {
			if (row?.name) out.add(String(row.name));
		}
	} catch {}
	return out;
}

function computeProfitFactor(grossProfit: number, grossLoss: number): number {
	if (grossLoss > 0) return roundNum(grossProfit / grossLoss, 2);
	if (grossProfit > 0) return 9.99;
	return 0;
}

function finalizeSideMetric(trades: AnalyticsNormalizedTrade[]): AnalyticsSideMetric {
	let wins = 0;
	let losses = 0;
	let grossProfit = 0;
	let grossLoss = 0;
	let netPnl = 0;
	for (const t of trades) {
		netPnl += t.pnl;
		if (t.pnl > 0) {
			wins += 1;
			grossProfit += t.pnl;
		} else if (t.pnl < 0) {
			losses += 1;
			grossLoss += Math.abs(t.pnl);
		}
	}
	const count = trades.length;
	return {
		trades: count,
		wins,
		losses,
		winRatePct: count > 0 ? roundNum((wins / count) * 100, 1) : 0,
		netPnl: roundNum(netPnl, 2),
		profitFactor: computeProfitFactor(grossProfit, grossLoss),
		avgPnl: count > 0 ? roundNum(netPnl / count, 2) : 0,
	};
}

function computeDailySharpeFromValues(returns: number[]): number {
	if (returns.length < 3) return 0;
	const mean = returns.reduce((s, v) => s + v, 0) / returns.length;
	const variance = returns.reduce((s, v) => s + (v - mean) ** 2, 0) / (returns.length - 1);
	const std = Math.sqrt(variance);
	if (!Number.isFinite(std) || std <= 1e-9) return 0;
	return roundNum((mean / std) * Math.sqrt(365), 2);
}

export async function computeTradingAnalytics(
	db: Client,
	query: TradingAnalyticsQuery = {},
): Promise<TradingAnalyticsOverview> {
	const nowMs = typeof query.nowMs === "number" && Number.isFinite(query.nowMs) ? query.nowMs : Date.now();
	const assetClass = normalizeAssetClass(query.assetClass);
	const includeFunding = Boolean(query.includeFunding) && assetClass !== "us_equity";
	const { preset, startMs, endMs } = resolveRangeBounds(query.range, query.from, query.to, nowMs);
	const tables = await listExistingTables(db);

	const trades: AnalyticsNormalizedTrade[] = [];

	// 1. 加密合约已平仓生命周期
	if ((assetClass === "all" || assetClass === "crypto") && tables.has("trades")) {
		const lifecycleExpr = getLifecycleSqlGroupExpression();
		const cryptoRes = await db.execute({
			sql: `SELECT
					${lifecycleExpr} AS lifecycle_id,
					MAX(position_uid) AS position_uid,
					MAX(symbol) AS symbol,
					MAX(side) AS side,
					SUM(CAST(pnl AS REAL)) AS pnl,
					SUM(CAST(COALESCE(fee, 0) AS REAL)) AS fee,
					SUM(CAST(COALESCE(quantity, 0) AS REAL)) AS total_qty,
					CASE
						WHEN SUM(CAST(COALESCE(quantity, 0) AS REAL)) > 0
						THEN SUM(CAST(COALESCE(price, 0) AS REAL) * CAST(COALESCE(quantity, 0) AS REAL)) / SUM(CAST(COALESCE(quantity, 0) AS REAL))
						ELSE MAX(CAST(COALESCE(price, 0) AS REAL))
					END AS avg_exit_price,
					MAX(CAST(COALESCE(leverage, 1) AS REAL)) AS leverage,
					MAX(time_horizon) AS time_horizon,
					MAX(risk_profile) AS risk_profile,
					strftime('%Y-%m-%dT%H:%M:%fZ', MAX(julianday(timestamp))) AS closed_at,
					COUNT(*) AS close_legs
				  FROM trades
				  WHERE type = 'close' AND pnl IS NOT NULL
				  GROUP BY ${lifecycleExpr}`,
			args: [],
		});

		const inRangeRows = (cryptoRes.rows as any[]).filter((row) => {
			const ms = parseTimestampMs(row.closed_at);
			if (ms === null) return false;
			if (startMs !== null && ms < startMs) return false;
			if (endMs !== null && ms > endMs) return false;
			return true;
		});

		// 补充开仓均价、开仓时间和策略来源（全部只读，缺表自动跳过）
		const openInfoByUid = new Map<string, { entryPrice: number; openedAt: string | null }>();
		const posMetaByUid = new Map<string, { openedStrategy?: string | null; source?: string | null; intentNote?: string | null }>();
		const portfolioUids = new Set<string>();
		const intentStrategyByUid = new Map<string, string>();

		const uids = Array.from(
			new Set(
				inRangeRows
					.map((r) => String(r.position_uid || "").trim())
					.filter(Boolean),
			),
		);

		if (uids.length > 0) {
			try {
				const openRes = await db.execute({
					sql: `SELECT
							position_uid,
							CASE
								WHEN SUM(CAST(COALESCE(quantity, 0) AS REAL)) > 0
								THEN SUM(CAST(COALESCE(price, 0) AS REAL) * CAST(COALESCE(quantity, 0) AS REAL)) / SUM(CAST(COALESCE(quantity, 0) AS REAL))
								ELSE MAX(CAST(COALESCE(price, 0) AS REAL))
							END AS avg_entry_price,
							strftime('%Y-%m-%dT%H:%M:%fZ', MIN(julianday(timestamp))) AS opened_at
						  FROM trades
						  WHERE type = 'open' AND position_uid IS NOT NULL AND TRIM(position_uid) <> ''
						  GROUP BY position_uid`,
					args: [],
				});
				for (const r of openRes.rows as any[]) {
					const uid = String(r.position_uid || "").trim();
					if (uid) {
						openInfoByUid.set(uid, {
							entryPrice: Number(r.avg_entry_price || 0) || 0,
							openedAt: r.opened_at ? String(r.opened_at) : null,
						});
					}
				}
			} catch {}

			if (tables.has("positions")) {
				try {
					const posRes = await db.execute(
						"SELECT position_uid, opened_strategy, source, intent_note FROM positions WHERE position_uid IS NOT NULL",
					);
					for (const r of posRes.rows as any[]) {
						const uid = String(r.position_uid || "").trim();
						if (uid) {
							posMetaByUid.set(uid, {
								openedStrategy: r.opened_strategy ? String(r.opened_strategy) : null,
								source: r.source ? String(r.source) : null,
								intentNote: r.intent_note ? String(r.intent_note) : null,
							});
						}
					}
				} catch {}
			}

			if (tables.has("ai_position_theses")) {
				try {
					const thesisRes = await db.execute("SELECT DISTINCT uid FROM ai_position_theses WHERE uid IS NOT NULL");
					for (const r of thesisRes.rows as any[]) {
						const uid = String(r.uid || "").trim();
						if (uid) portfolioUids.add(uid);
					}
				} catch {}
			}

			if (tables.has("quant_order_intents")) {
				try {
					const intentRes = await db.execute(
						"SELECT context_json FROM quant_order_intents WHERE context_json IS NOT NULL",
					);
					for (const r of intentRes.rows as any[]) {
						try {
							const ctx = JSON.parse(String(r.context_json || "{}"));
							const uid = String(ctx?.positionUid || ctx?.position_uid || "").trim();
							const strat = String(ctx?.strategy || ctx?.openedStrategy || ctx?.engine || "").trim();
							if (uid && strat && !intentStrategyByUid.has(uid)) {
								intentStrategyByUid.set(uid, strat);
							}
						} catch {}
					}
				} catch {}
			}
		}

		for (const row of inRangeRows) {
			const exitMs = parseTimestampMs(row.closed_at);
			if (exitMs === null) continue;
			const uid = String(row.position_uid || "").trim() || null;
			const openInfo = uid ? openInfoByUid.get(uid) : undefined;
			const posMeta = uid ? posMetaByUid.get(uid) : undefined;
			const entryMs = openInfo?.openedAt ? parseTimestampMs(openInfo.openedAt) : null;
			const holdingHours =
				entryMs !== null && exitMs >= entryMs
					? roundNum((exitMs - entryMs) / 3600_000, 2)
					: null;
			const strategy = normalizeCryptoStrategy({
				openedStrategy: posMeta?.openedStrategy || (uid ? intentStrategyByUid.get(uid) : null),
				source: posMeta?.source,
				intentNote: posMeta?.intentNote,
				positionUid: uid,
				timeHorizon: row.time_horizon,
				riskProfile: row.risk_profile,
				isPortfolioThesis: uid ? portfolioUids.has(uid) : false,
			});
			const parts = toChinaDateParts(exitMs);
			trades.push({
				id: `crypto:${String(row.lifecycle_id || exitMs)}`,
				positionUid: uid,
				symbol: normalizeSymbol(row.symbol),
				assetClass: "crypto",
				side: normalizeSide(row.side),
				strategy,
				entryTime: openInfo?.openedAt || null,
				exitTime: new Date(exitMs).toISOString(),
				exitDate: parts.dateStr,
				entryPrice: roundNum(openInfo?.entryPrice || 0, 6),
				exitPrice: roundNum(Number(row.avg_exit_price || 0) || 0, 6),
				quantity: roundNum(Number(row.total_qty || 0) || 0, 6),
				leverage: Math.max(1, Number(row.leverage || 1) || 1),
				pnl: roundNum(Number(row.pnl || 0) || 0, 4),
				fee: roundNum(Number(row.fee || 0) || 0, 4),
				closeLegs: Math.max(1, Number(row.close_legs || 1) || 1),
				holdingHours,
			});
		}
	}

	// 2. 美股永续已平仓生命周期（支持按 equityMode 切换 live_and_testnet / all / dry_run / testnet / live）
	if ((assetClass === "all" || assetClass === "us_equity") && tables.has("tokenized_stock_contract_trades")) {
		const rawEqMode = String(query.equityMode || "").trim().toLowerCase();
		const equityMode: AnalyticsEquityMode =
			rawEqMode === "all" || rawEqMode === "dry_run" || rawEqMode === "testnet" || rawEqMode === "live"
				? rawEqMode
				: "live_and_testnet";
		try {
			const eqRes = await db.execute({
				sql: `SELECT
						t.*,
						p.entry_price AS position_entry_price,
						p.opened_at AS position_opened_at,
						p.metadata_json AS position_metadata_json
					  FROM tokenized_stock_contract_trades t
					  LEFT JOIN tokenized_stock_contract_positions p ON p.position_id = t.position_id
					  WHERE LOWER(COALESCE(t.type, '')) = 'close'
					  ORDER BY julianday(t.timestamp) ASC, t.id ASC`,
				args: [],
			});

			// 按 position_id 合并分批平仓腿（并按 equityMode 精确过滤）
			const eqGroups = new Map<string, any[]>();
			for (const row of eqRes.rows as any[]) {
				let rowMeta: Record<string, any> = {};
				let rowPosMeta: Record<string, any> = {};
				try {
					if (typeof row.metadata_json === "string" && row.metadata_json) rowMeta = JSON.parse(row.metadata_json);
				} catch {}
				try {
					if (typeof row.position_metadata_json === "string" && row.position_metadata_json) {
						rowPosMeta = JSON.parse(row.position_metadata_json);
					}
				} catch {}
				const rawMode = String(rowMeta.executionMode || rowPosMeta.executionMode || "dry_run").trim().toLowerCase();
				const rowMode = rawMode === "live" ? "live" : rawMode === "testnet" ? "testnet" : "dry_run";
				if (equityMode === "live_and_testnet" && rowMode === "dry_run") continue;
				if (equityMode === "dry_run" && rowMode !== "dry_run") continue;
				if (equityMode === "testnet" && rowMode !== "testnet") continue;
				if (equityMode === "live" && rowMode !== "live") continue;
				const pid = String(row.position_id || "").trim();
				const key = pid ? `pos:${pid}` : `row:${row.id}`;
				const list = eqGroups.get(key) || [];
				list.push(row);
				eqGroups.set(key, list);
			}

			for (const [groupKey, groupRows] of eqGroups.entries()) {
				let totalPnl = 0;
				let totalFee = 0;
				let totalQty = 0;
				let weightedExit = 0;
				let entryPrice = 0;
				let openedAt: string | null = null;
				let latestExitMs = 0;
				let maxLeverage = 1;
				let lastMeta: Record<string, any> = {};
				let lastPosMeta: Record<string, any> = {};
				let hasValidPnl = false;

				for (const row of groupRows) {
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
					lastMeta = meta;
					lastPosMeta = posMeta;

					const feeFromFills = Array.isArray(meta.fills) && meta.fills.length > 0
						? meta.fills.reduce((s: number, f: any) => s + Number(f?.fee || 0), 0)
						: Number(meta.fee || 0);
					const safeFee = Number.isFinite(feeFromFills) ? feeFromFills : 0;
					const closePrice = Number.parseFloat(String(row.price || "0")) || 0;
					const qty = Number.parseFloat(String(row.quantity || "0")) || 0;
					const rowEntry = Number(meta.entryPrice || row.position_entry_price || 0) || 0;
					if (rowEntry > 0 && entryPrice <= 0) entryPrice = rowEntry;
					if (row.position_opened_at && !openedAt) openedAt = String(row.position_opened_at);

					let pnlVal: number | null =
						meta.realizedPnl != null && Number.isFinite(Number(meta.realizedPnl))
							? Number(meta.realizedPnl)
							: null;
					if (pnlVal === null) {
						const fills = Array.isArray(meta.fills) ? meta.fills : [];
						const fillsWithRealized = fills.filter(
							(f: any) => f?.realizedPnl != null && Number.isFinite(Number(f.realizedPnl)) && Number(f.realizedPnl) !== 0,
						);
						if (fillsWithRealized.length > 0) {
							const gross = fills.reduce((s: number, f: any) => s + Number(f?.realizedPnl || 0), 0);
							pnlVal = gross - safeFee;
						} else if (rowEntry > 0 && closePrice > 0 && qty > 0) {
							const mult = Math.max(0, Number(posMeta.quantoMultiplier || meta.quantoMultiplier || 1)) || 1;
							const dir = normalizeSide(row.side) === "short" ? -1 : 1;
							pnlVal = (closePrice - rowEntry) * qty * mult * dir - safeFee;
						}
					}

					if (pnlVal !== null && Number.isFinite(pnlVal)) {
						totalPnl += pnlVal;
						hasValidPnl = true;
					}
					totalFee += safeFee;
					totalQty += qty;
					weightedExit += closePrice * qty;
					maxLeverage = Math.max(maxLeverage, Number.parseFloat(String(row.leverage || "1")) || 1);
					const tsMs = parseTimestampMs(row.timestamp);
					if (tsMs !== null && tsMs > latestExitMs) latestExitMs = tsMs;
				}

				if (!hasValidPnl || latestExitMs <= 0) continue;
				if (startMs !== null && latestExitMs < startMs) continue;
				if (endMs !== null && latestExitMs > endMs) continue;

				const sample = groupRows[groupRows.length - 1];
				const pid = String(sample.position_id || "").trim() || null;
				const entryMs = openedAt ? parseTimestampMs(openedAt) : null;
				const holdingHours =
					entryMs !== null && latestExitMs >= entryMs
						? roundNum((latestExitMs - entryMs) / 3600_000, 2)
						: null;
				const parts = toChinaDateParts(latestExitMs);

				trades.push({
					id: `us_equity:${groupKey}`,
					positionUid: pid,
					symbol: normalizeSymbol(sample.symbol || sample.contract),
					assetClass: "us_equity",
					side: normalizeSide(sample.side),
					strategy: normalizeEquityStrategy({
						source: sample.source,
						meta: lastMeta,
						posMeta: lastPosMeta,
						positionUid: pid,
					}),
					entryTime: openedAt,
					exitTime: new Date(latestExitMs).toISOString(),
					exitDate: parts.dateStr,
					entryPrice: roundNum(entryPrice, 6),
					exitPrice: roundNum(totalQty > 0 ? weightedExit / totalQty : Number(sample.price || 0) || 0, 6),
					quantity: roundNum(totalQty, 6),
					leverage: maxLeverage,
					pnl: roundNum(totalPnl, 4),
					fee: roundNum(totalFee, 4),
					closeLegs: groupRows.length,
					holdingHours,
				});
			}
		} catch {}
	}

	// 按平仓时间升序排列
	trades.sort((a, b) => Date.parse(a.exitTime) - Date.parse(b.exitTime));

	// 3. 资金费率聚合（仅在非纯美股模式下统计）
	const fundingByDate = new Map<string, number>();
	let totalFundingRaw = 0;
	if (assetClass !== "us_equity" && tables.has("quant_funding_payments")) {
		try {
			const fundRes = await db.execute("SELECT timestamp, amount FROM quant_funding_payments");
			for (const row of fundRes.rows as any[]) {
				const tsMs = parseTimestampMs(row.timestamp);
				const amount = Number(row.amount || 0);
				if (tsMs === null || !Number.isFinite(amount)) continue;
				if (startMs !== null && tsMs < startMs) continue;
				if (endMs !== null && tsMs > endMs) continue;
				const parts = toChinaDateParts(tsMs);
				totalFundingRaw += amount;
				fundingByDate.set(parts.dateStr, (fundingByDate.get(parts.dateStr) || 0) + amount);
			}
		} catch {}
	}

	// 4. 按日 / 按月 / 按币种 / 按策略 / 按多空 / 按星期 / 按小时聚合
	const dailyMap = new Map<
		string,
		{ date: string; tradePnl: number; funding: number; fee: number; trades: number; wins: number; losses: number }
	>();
	const ensureDay = (date: string) => {
		let cur = dailyMap.get(date);
		if (!cur) {
			cur = { date, tradePnl: 0, funding: 0, fee: 0, trades: 0, wins: 0, losses: 0 };
			dailyMap.set(date, cur);
		}
		return cur;
	};

	const symbolMap = new Map<
		string,
		{ symbol: string; assetClass: "crypto" | "us_equity"; trades: number; wins: number; losses: number; gp: number; gl: number; net: number; fee: number }
	>();
	const strategyMap = new Map<
		string,
		{ key: string; trades: number; wins: number; losses: number; gp: number; gl: number; net: number; fee: number }
	>();
	const weekdayMap = new Map<number, { trades: number; wins: number; netPnl: number }>();
	for (let w = 1; w <= 7; w++) weekdayMap.set(w, { trades: 0, wins: 0, netPnl: 0 });
	const hourMap = new Map<number, { trades: number; wins: number; netPnl: number }>();
	for (let h = 0; h < 24; h++) hourMap.set(h, { trades: 0, wins: 0, netPnl: 0 });

	let tradePnlTotal = 0;
	let totalFee = 0;
	let grossProfit = 0;
	let grossLoss = 0;
	let winTrades = 0;
	let lossTrades = 0;
	let breakevenTrades = 0;
	let maxWinStreak = 0;
	let maxLossStreak = 0;
	let curWinStreak = 0;
	let curLossStreak = 0;
	let currentStreak = 0;
	let holdingSum = 0;
	let holdingCount = 0;

	const longTrades: AnalyticsNormalizedTrade[] = [];
	const shortTrades: AnalyticsNormalizedTrade[] = [];

	for (const t of trades) {
		tradePnlTotal += t.pnl;
		totalFee += t.fee;
		if (t.pnl > 0) {
			winTrades += 1;
			grossProfit += t.pnl;
			curWinStreak += 1;
			curLossStreak = 0;
			currentStreak = curWinStreak;
			if (curWinStreak > maxWinStreak) maxWinStreak = curWinStreak;
		} else if (t.pnl < 0) {
			lossTrades += 1;
			grossLoss += Math.abs(t.pnl);
			curLossStreak += 1;
			curWinStreak = 0;
			currentStreak = -curLossStreak;
			if (curLossStreak > maxLossStreak) maxLossStreak = curLossStreak;
		} else {
			breakevenTrades += 1;
			curWinStreak = 0;
			curLossStreak = 0;
			currentStreak = 0;
		}

		if (t.holdingHours !== null && Number.isFinite(t.holdingHours)) {
			holdingSum += t.holdingHours;
			holdingCount += 1;
		}

		if (t.side === "short") shortTrades.push(t);
		else longTrades.push(t);

		const dayBucket = ensureDay(t.exitDate);
		dayBucket.tradePnl += t.pnl;
		dayBucket.fee += t.fee;
		dayBucket.trades += 1;
		if (t.pnl > 0) dayBucket.wins += 1;
		else if (t.pnl < 0) dayBucket.losses += 1;

		const symKey = `${t.assetClass}:${t.symbol}`;
		const symCur = symbolMap.get(symKey) || {
			symbol: t.symbol,
			assetClass: t.assetClass,
			trades: 0,
			wins: 0,
			losses: 0,
			gp: 0,
			gl: 0,
			net: 0,
			fee: 0,
		};
		symCur.trades += 1;
		symCur.net += t.pnl;
		symCur.fee += t.fee;
		if (t.pnl > 0) {
			symCur.wins += 1;
			symCur.gp += t.pnl;
		} else if (t.pnl < 0) {
			symCur.losses += 1;
			symCur.gl += Math.abs(t.pnl);
		}
		symbolMap.set(symKey, symCur);

		const stratCur = strategyMap.get(t.strategy) || {
			key: t.strategy,
			trades: 0,
			wins: 0,
			losses: 0,
			gp: 0,
			gl: 0,
			net: 0,
			fee: 0,
		};
		stratCur.trades += 1;
		stratCur.net += t.pnl;
		stratCur.fee += t.fee;
		if (t.pnl > 0) {
			stratCur.wins += 1;
			stratCur.gp += t.pnl;
		} else if (t.pnl < 0) {
			stratCur.losses += 1;
			stratCur.gl += Math.abs(t.pnl);
		}
		strategyMap.set(t.strategy, stratCur);

		const parts = toChinaDateParts(Date.parse(t.exitTime));
		const wd = weekdayMap.get(parts.weekday)!;
		wd.trades += 1;
		if (t.pnl > 0) wd.wins += 1;
		wd.netPnl += t.pnl;

		const hr = hourMap.get(parts.hour)!;
		hr.trades += 1;
		if (t.pnl > 0) hr.wins += 1;
		hr.netPnl += t.pnl;
	}

	if (includeFunding) {
		for (const [dateStr, amt] of fundingByDate.entries()) {
			const dayBucket = ensureDay(dateStr);
			dayBucket.funding += amt;
		}
	}

	const sortedDays = Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date));
	const dailySeries: AnalyticsDailyPoint[] = [];
	let cumPnl = 0;
	let peakCumPnl = 0;
	let maxTradeDdUsdt = 0;
	let winDays = 0;
	let lossDays = 0;
	let flatDays = 0;
	let bestDay: { date: string; pnl: number; trades: number } | null = null;
	let worstDay: { date: string; pnl: number; trades: number } | null = null;

	const monthlyMap = new Map<
		string,
		{ month: string; year: number; monthNum: number; pnl: number; tradePnl: number; funding: number; fee: number; trades: number; wins: number; losses: number; tradingDays: number; winDays: number }
	>();

	for (const d of sortedDays) {
		const dayNet = d.tradePnl + (includeFunding ? d.funding : 0);
		cumPnl += dayNet;
		if (cumPnl > peakCumPnl) peakCumPnl = cumPnl;
		const dd = Math.max(0, peakCumPnl - cumPnl);
		if (dd > maxTradeDdUsdt) maxTradeDdUsdt = dd;

		if (dayNet > 0) winDays += 1;
		else if (dayNet < 0) lossDays += 1;
		else flatDays += 1;

		if (!bestDay || dayNet > bestDay.pnl) {
			bestDay = { date: d.date, pnl: roundNum(dayNet, 2), trades: d.trades };
		}
		if (!worstDay || dayNet < worstDay.pnl) {
			worstDay = { date: d.date, pnl: roundNum(dayNet, 2), trades: d.trades };
		}

		dailySeries.push({
			date: d.date,
			pnl: roundNum(dayNet, 2),
			tradePnl: roundNum(d.tradePnl, 2),
			funding: roundNum(d.funding, 2),
			fee: roundNum(d.fee, 2),
			trades: d.trades,
			wins: d.wins,
			losses: d.losses,
			cumPnl: roundNum(cumPnl, 2),
			peakCumPnl: roundNum(peakCumPnl, 2),
			drawdownUsdt: roundNum(-dd, 2),
		});

		const monthKey = d.date.slice(0, 7);
		const [yrStr, moStr] = monthKey.split("-");
		const mCur = monthlyMap.get(monthKey) || {
			month: monthKey,
			year: Number(yrStr),
			monthNum: Number(moStr),
			pnl: 0,
			tradePnl: 0,
			funding: 0,
			fee: 0,
			trades: 0,
			wins: 0,
			losses: 0,
			tradingDays: 0,
			winDays: 0,
		};
		mCur.pnl += dayNet;
		mCur.tradePnl += d.tradePnl;
		mCur.funding += d.funding;
		mCur.fee += d.fee;
		mCur.trades += d.trades;
		mCur.wins += d.wins;
		mCur.losses += d.losses;
		mCur.tradingDays += 1;
		if (dayNet > 0) mCur.winDays += 1;
		monthlyMap.set(monthKey, mCur);
	}

	const monthlyMatrix: AnalyticsMonthlyRow[] = Array.from(monthlyMap.values())
		.sort((a, b) => a.month.localeCompare(b.month))
		.map((m) => ({
			...m,
			pnl: roundNum(m.pnl, 2),
			tradePnl: roundNum(m.tradePnl, 2),
			funding: roundNum(m.funding, 2),
			fee: roundNum(m.fee, 2),
			winRatePct: m.trades > 0 ? roundNum((m.wins / m.trades) * 100, 1) : 0,
		}));

	// 5. 账户净值历史（用于全账户模式下的百分比最大回撤与日收益夏普）
	let maxDrawdownUsdt = roundNum(maxTradeDdUsdt, 2);
	let maxDrawdownPct = 0;
	let sharpeRatio = computeDailySharpeFromValues(dailySeries.map((d) => d.pnl));

	if (tables.has("account_history")) {
		try {
			const histRes = await db.execute(
				{ sql: "SELECT timestamp, total_value FROM account_history WHERE environment=? ORDER BY unixepoch(timestamp), id", args: [quantEnvironment().id] },
			);
			const inRangeHist: Array<{ ms: number; equity: number }> = [];
			for (const r of histRes.rows as any[]) {
				const ms = parseTimestampMs(r.timestamp);
				const eq = Number(r.total_value || 0);
				if (ms === null || !Number.isFinite(eq) || eq <= 0) continue;
				if (startMs !== null && ms < startMs) continue;
				if (endMs !== null && ms > endMs) continue;
				inRangeHist.push({ ms, equity: eq });
			}

			if (inRangeHist.length >= 2) {
				const baseEquity = inRangeHist[0].equity;
				if (assetClass === "all") {
					let eqPeak = 0;
					let eqDdUsdt = 0;
					let eqDdPct = 0;
					const dayCloseEquity = new Map<string, number>();
					for (const pt of inRangeHist) {
						if (pt.equity > eqPeak) eqPeak = pt.equity;
						if (eqPeak > 0) {
							const ddUsdt = eqPeak - pt.equity;
							const ddPct = (ddUsdt / eqPeak) * 100;
							if (ddUsdt > eqDdUsdt) eqDdUsdt = ddUsdt;
							if (ddPct > eqDdPct) eqDdPct = ddPct;
						}
						dayCloseEquity.set(toChinaDateParts(pt.ms).dateStr, pt.equity);
					}
					maxDrawdownUsdt = roundNum(Math.max(eqDdUsdt, maxTradeDdUsdt), 2);
					maxDrawdownPct = roundNum(eqDdPct, 2);

					const dayCloses = Array.from(dayCloseEquity.entries())
						.sort((a, b) => a[0].localeCompare(b[0]))
						.map((x) => x[1]);
					if (dayCloses.length >= 4) {
						const dailyRets: number[] = [];
						for (let i = 1; i < dayCloses.length; i++) {
							if (dayCloses[i - 1] > 0) {
								dailyRets.push((dayCloses[i] - dayCloses[i - 1]) / dayCloses[i - 1]);
							}
						}
						const eqSharpe = computeDailySharpeFromValues(dailyRets);
						if (eqSharpe !== 0) sharpeRatio = eqSharpe;
					}
				} else if (baseEquity > 0) {
					maxDrawdownPct = roundNum((maxTradeDdUsdt / baseEquity) * 100, 2);
				}
			}
		} catch {}
	}

	const totalTrades = trades.length;
	const netPnl = tradePnlTotal + (includeFunding ? totalFundingRaw : 0);
	const avgWin = winTrades > 0 ? grossProfit / winTrades : 0;
	const avgLoss = lossTrades > 0 ? grossLoss / lossTrades : 0;
	const tradingDays = dailySeries.length;

	const bySymbol: AnalyticsGroupMetric[] = Array.from(symbolMap.values())
		.map((s) => ({
			key: s.symbol,
			symbol: s.symbol,
			assetClass: s.assetClass,
			trades: s.trades,
			wins: s.wins,
			losses: s.losses,
			winRatePct: s.trades > 0 ? roundNum((s.wins / s.trades) * 100, 1) : 0,
			netPnl: roundNum(s.net, 2),
			fee: roundNum(s.fee, 2),
			profitFactor: computeProfitFactor(s.gp, s.gl),
			avgPnl: s.trades > 0 ? roundNum(s.net / s.trades, 2) : 0,
		}))
		.sort((a, b) => b.netPnl - a.netPnl);

	const byStrategy: AnalyticsGroupMetric[] = Array.from(strategyMap.values())
		.map((s) => ({
			key: s.key,
			trades: s.trades,
			wins: s.wins,
			losses: s.losses,
			winRatePct: s.trades > 0 ? roundNum((s.wins / s.trades) * 100, 1) : 0,
			netPnl: roundNum(s.net, 2),
			fee: roundNum(s.fee, 2),
			profitFactor: computeProfitFactor(s.gp, s.gl),
			avgPnl: s.trades > 0 ? roundNum(s.net / s.trades, 2) : 0,
		}))
		.sort((a, b) => b.netPnl - a.netPnl);

	const byWeekday: AnalyticsTimeBucket[] = [];
	for (let w = 1; w <= 7; w++) {
		const row = weekdayMap.get(w)!;
		byWeekday.push({
			bucket: w,
			trades: row.trades,
			wins: row.wins,
			winRatePct: row.trades > 0 ? roundNum((row.wins / row.trades) * 100, 1) : 0,
			netPnl: roundNum(row.netPnl, 2),
		});
	}

	const byHour: AnalyticsTimeBucket[] = [];
	for (let h = 0; h < 24; h++) {
		const row = hourMap.get(h)!;
		byHour.push({
			bucket: h,
			trades: row.trades,
			wins: row.wins,
			winRatePct: row.trades > 0 ? roundNum((row.wins / row.trades) * 100, 1) : 0,
			netPnl: roundNum(row.netPnl, 2),
		});
	}

	return {
		success: true,
		generatedAt: new Date(nowMs).toISOString(),
		filters: {
			assetClass,
			range: preset,
			from: startMs !== null ? new Date(startMs).toISOString() : null,
			to: endMs !== null ? new Date(endMs).toISOString() : null,
			includeFunding,
			timeZone: "Asia/Shanghai",
		},
		summary: {
			netPnl: roundNum(netPnl, 2),
			tradePnl: roundNum(tradePnlTotal, 2),
			totalFee: roundNum(totalFee, 2),
			totalFunding: roundNum(totalFundingRaw, 2),
			grossProfit: roundNum(grossProfit, 2),
			grossLoss: roundNum(grossLoss, 2),
			totalTrades,
			winTrades,
			lossTrades,
			breakevenTrades,
			winRatePct: totalTrades > 0 ? roundNum((winTrades / totalTrades) * 100, 1) : 0,
			profitFactor: computeProfitFactor(grossProfit, grossLoss),
			expectancy: totalTrades > 0 ? roundNum(tradePnlTotal / totalTrades, 2) : 0,
			avgWin: roundNum(avgWin, 2),
			avgLoss: roundNum(avgLoss, 2),
			payoffRatio: avgLoss > 0 ? roundNum(avgWin / avgLoss, 2) : avgWin > 0 ? 9.99 : 0,
			tradingDays,
			winDays,
			lossDays,
			flatDays,
			dayWinRatePct: tradingDays > 0 ? roundNum((winDays / tradingDays) * 100, 1) : 0,
			bestDay,
			worstDay,
			maxWinStreak,
			maxLossStreak,
			currentStreak,
			maxDrawdownUsdt,
			maxDrawdownPct,
			sharpeRatio,
			avgHoldingHours: holdingCount > 0 ? roundNum(holdingSum / holdingCount, 1) : 0,
		},
		dailySeries,
		monthlyMatrix,
		bySymbol,
		byStrategy,
		bySide: {
			long: finalizeSideMetric(longTrades),
			short: finalizeSideMetric(shortTrades),
		},
		byWeekday,
		byHour,
		trades: trades.slice().reverse(),
	};
}
