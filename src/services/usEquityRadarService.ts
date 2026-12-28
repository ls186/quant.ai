import type { Client } from "@libsql/client";
import { createClient } from "../database/runtimeClient";
import { equitySummary } from "../marketDiscovery/equityAdapter";
import {
	US_EQUITY_SECTOR_MAP,
	getTokenizedStockContractSettings,
	getUsEquitySector,
	normalizeTokenizedStockContract,
} from "./tokenizedStockContractConfig";
import { getUsEquityEasternDayKey } from "./tokenizedStockContractSession";
import { getBinanceUsEquityCatalog } from "./tokenizedStockContractUniverse";
import { listTokenizedStockCycles } from "./tokenizedStockPortfolioPlanner";
import { getUsEquityEarningsBlackoutSymbols } from "./usEquityEarningsCalendar";
import { US_EQUITY_CRYPTO_PROXY_BASES, US_EQUITY_IBS_CORE_BASES } from "./usEquityThreeEngines";

const defaultDb = createClient({ url: process.env.DATABASE_URL || "file:./.voltagent/trading.db" });

export interface UsEquityMarketMatrixRow {
	symbol: string;
	baseSymbol: string;
	sectorId: string;
	sectorLabel: string;
	lastPrice: number | null;
	changePercent24h: number | null;
	quoteVolume24h: number | null;
	listedDays: number | null;
	discoveryTier: "reviewed" | "dynamic_verified" | "cooling" | "unclassified";
	inWatchlist: boolean;
	spreadBps: number | null;
	indexDeviationBps: number | null;
	fundingRate: number | null;
	earningsDate: string | null;
	budgetOk: boolean | null;
	budgetReason: string | null;
	quantStrategy: string | null;
	quantScore: number | null;
	side: "long" | "short" | null;
}

export interface UsEquityRadarReport {
	policyScope?: string;
	pendingEquitySymbols?: string[];
	isolatedEquityCount?: number;
	generatedAt: string;
	latestCycleAt: string | null;
	directoryStatus: string;
	watchlistCount: number;
	catalogCount: number;
	earningsBlackoutSymbols: string[];
	marketMatrix: UsEquityMarketMatrixRow[];
	engines: {
		xsec: {
			status: string;
			eligibleCount: number;
			evaluatedCount: number;
			rows: Array<{
				symbol: string;
				sector: string;
				side: "long" | "short";
				score: number;
				return24h: number | null;
				rsVsQqq: number | null;
				triggered: boolean;
				budgetOk: boolean;
				budgetReason: string | null;
				reason: string;
			}>;
		};
		ibs: {
			coreCount: number;
			watchlistedCount: number;
			rows: Array<{
				symbol: string;
				baseSymbol: string;
				inWatchlist: boolean;
				price: number | null;
				ema20DistPct: number | null;
				triggered: boolean;
				score: number | null;
				budgetOk: boolean | null;
				reason: string;
			}>;
		};
		crossProxy: {
			proxyStatus: string;
			rows: Array<{
				symbol: string;
				baseSymbol: string;
				inWatchlist: boolean;
				price: number | null;
				spreadBps: number | null;
				fundingRate: number | null;
				triggered: boolean;
				side: "long" | "short" | null;
				score: number | null;
				budgetOk: boolean | null;
				reason: string;
			}>;
		};
	};
}

const REVIEWED_STANDARD_BASES = new Set(
	"NVDA AMD MU INTC TSM AVGO ARM COIN MSTR HOOD CRCL RIOT MARA IBIT AAPL MSFT AMZN META GOOGL GOOG TSLA NFLX PLTR SPY QQQ IWM DIA EWJ".split(
		" ",
	),
);

function resolveDiscoveryTier(item: {
	baseSymbol: string;
	listedDays?: number | null;
	contractType?: string;
	underlyingType?: string;
}): UsEquityMarketMatrixRow["discoveryTier"] {
	if (REVIEWED_STANDARD_BASES.has(item.baseSymbol)) return "reviewed";
	const isTradFi =
		String(item.contractType || "").toUpperCase() === "TRADIFI_PERPETUAL" &&
		String(item.underlyingType || "").toUpperCase() === "EQUITY";
	if (isTradFi && item.listedDays !== null && item.listedDays !== undefined) {
		return item.listedDays >= 30 ? "dynamic_verified" : "cooling";
	}
	return "unclassified";
}

export async function buildUsEquityMarketRadar(options?: {
	db?: Pick<Client, "execute">;
	nowMs?: number;
	disableNetwork?: boolean;
}): Promise<UsEquityRadarReport> {
	const db = (options?.db ?? defaultDb) as ReturnType<typeof createClient>;
	const nowMs = options?.nowMs ?? Date.now();
	const dayKey = getUsEquityEasternDayKey(new Date(nowMs));

	const [settings, catalog, cycles, obsSummary] = await Promise.all([
		getTokenizedStockContractSettings(),
		getBinanceUsEquityCatalog().catch(() => ({
			directoryStatus: "unavailable",
			exchange: "binance" as const,
			executionMode: "dry_run" as const,
			items: [],
			presets: [],
			generatedAt: new Date(nowMs).toISOString(),
		})),
		listTokenizedStockCycles(1).catch(() => []),
		equitySummary().catch(() => null),
	]);

	const latestCycle = cycles[0] ?? null;
	const latestCandidates = Array.isArray(latestCycle?.snapshot?.candidates)
		? latestCycle.snapshot.candidates
		: [];
	const candBySymbol = new Map(latestCandidates.map((c) => [c.symbol, c]));

	const obsRows = Array.isArray(obsSummary?.result?.rows) ? obsSummary.result.rows : [];
	const obsBySymbol = new Map<string, any>(obsRows.map((r: any) => [String(r.symbol || ""), r]));

	const allSymbols = Array.from(
		new Set([
			...catalog.items.map((i) => i.symbol),
			...settings.watchlist.map((w) => w.symbol),
		]),
	);
	const earnings = await getUsEquityEarningsBlackoutSymbols({
		dayKey,
		watchlistSymbols: allSymbols,
		nowMs,
		disableNetwork: options?.disableNetwork ?? true,
		db,
	}).catch(() => ({ blockedSymbols: [] as string[], events: [] }));
	const earningsBySymbol = new Map(earnings.events.map((e) => [e.symbol, e.reportDate]));

	const watchlistSet = new Set(settings.watchlist.map((w) => w.symbol));

	const marketMatrix: UsEquityMarketMatrixRow[] = catalog.items.map((item) => {
		const cand = candBySymbol.get(item.symbol);
		const obs = obsBySymbol.get(item.symbol);
		const sec = US_EQUITY_SECTOR_MAP[item.baseSymbol] ?? getUsEquitySector(item.symbol);
		return {
			symbol: item.symbol,
			baseSymbol: item.baseSymbol,
			sectorId: sec.id,
			sectorLabel: sec.label,
			lastPrice: cand?.price ?? item.lastPrice ?? null,
			changePercent24h: cand?.changePercent24h ?? item.changePercent24h ?? null,
			quoteVolume24h: cand?.quoteVolume24h ?? item.quoteVolume24h ?? null,
			listedDays: item.listedDays ?? null,
			discoveryTier: resolveDiscoveryTier(item),
			inWatchlist: watchlistSet.has(item.symbol),
			spreadBps: cand?.spreadBps ?? obs?.spreadBps ?? null,
			indexDeviationBps: cand?.indexDeviationBps ?? null,
			fundingRate: cand?.fundingRate ?? null,
			earningsDate: earningsBySymbol.get(item.symbol) ?? null,
			budgetOk: cand ? Boolean(cand.budget?.ok) : null,
			budgetReason: cand?.budget?.reason ?? null,
			quantStrategy: cand?.quantSignal?.strategy ?? null,
			quantScore: cand?.quantSignal?.score ?? (cand ? cand.score : null),
			side: cand?.side ?? null,
		};
	});

	// 1. XSec 动量雷达
	const xsecRows = latestCandidates
		.map((c) => {
			const diag = (c.quantDiagnostics || []).find((d) => d.strategy === "xsec_momentum");
			const triggered = Boolean(diag?.triggered || c.quantSignal?.strategy === "xsec_momentum");
			return {
				symbol: c.symbol,
				sector: c.sector?.label || getUsEquitySector(c.symbol).label,
				side: (diag?.side || c.side) as "long" | "short",
				score: Number((diag?.score ?? c.score ?? 0).toFixed(2)),
				return24h: c.return24h ?? null,
				rsVsQqq: c.relativeStrengthVsQqq ?? null,
				triggered,
				budgetOk: Boolean(c.budget?.ok),
				budgetReason: c.budget?.reason ?? null,
				reason: diag?.reason || (triggered ? "命中横截面目标池" : "等待 10 日再平衡 / 排名中"),
			};
		})
		.sort((a, b) => Number(b.triggered) - Number(a.triggered) || b.score - a.score);

	// 2. IBS + RSI2 蓝筹恐慌回归雷达
	const ibsRows = Array.from(US_EQUITY_IBS_CORE_BASES).map((base) => {
		const sym = normalizeTokenizedStockContract(base).symbol;
		const cand = candBySymbol.get(sym);
		const cat = catalog.items.find((i) => i.baseSymbol === base);
		const diag = (cand?.quantDiagnostics || []).find((d) => d.strategy === "ibs_rsi2_daily");
		const triggered = Boolean(diag?.triggered || cand?.quantSignal?.strategy === "ibs_rsi2_daily");
		return {
			symbol: sym,
			baseSymbol: base,
			inWatchlist: watchlistSet.has(sym),
			price: cand?.price ?? cat?.lastPrice ?? null,
			ema20DistPct: cand?.ema20DistPct ?? null,
			triggered,
			score: diag?.score ?? (triggered ? (cand?.quantSignal?.score ?? null) : null),
			budgetOk: cand ? Boolean(cand.budget?.ok) : null,
			reason:
				diag?.reason ||
				(!watchlistSet.has(sym) ? "未加入白名单" : "待美东尾盘 15:15–16:00 ET 评估 IBS/RSI(2)"),
		};
	});

	// 3. COIN-BTC 跨市场残差雷达
	const proxyRows = Array.from(US_EQUITY_CRYPTO_PROXY_BASES).map((base) => {
		const sym = normalizeTokenizedStockContract(base).symbol;
		const cand = candBySymbol.get(sym);
		const cat = catalog.items.find((i) => i.baseSymbol === base);
		const diag = (cand?.quantDiagnostics || []).find((d) => d.strategy === "crypto_proxy_zscore");
		const triggered = Boolean(diag?.triggered || cand?.quantSignal?.strategy === "crypto_proxy_zscore");
		return {
			symbol: sym,
			baseSymbol: base,
			inWatchlist: watchlistSet.has(sym),
			price: cand?.price ?? cat?.lastPrice ?? null,
			spreadBps: cand?.spreadBps ?? null,
			fundingRate: cand?.fundingRate ?? null,
			triggered,
			side: (diag?.side || (triggered ? cand?.side : null)) as "long" | "short" | null,
			score: diag?.score ?? (triggered ? (cand?.quantSignal?.score ?? null) : null),
			budgetOk: cand ? Boolean(cand.budget?.ok) : null,
			reason:
				diag?.reason ||
				(!watchlistSet.has(sym) ? "未加入白名单" : "等待下一根 1H 闭合棒计算 168h 因果残差 Z-Score"),
		};
	});

	const discovery = latestCycle?.snapshot?.discovery;
	return {
		generatedAt: new Date(nowMs).toISOString(),
		pendingEquitySymbols: settings.pendingEquitySymbols,
		isolatedEquityCount: settings.isolatedEquityCount,
		policyScope: obsSummary?.scope.endsWith(":" + settings.executionMode) && catalog.executionMode === settings.executionMode
			? obsSummary.scope : undefined,
		latestCycleAt: latestCycle?.asOf ?? null,
		directoryStatus: catalog.directoryStatus,
		watchlistCount: watchlistSet.size,
		catalogCount: catalog.items.length,
		earningsBlackoutSymbols: earnings.blockedSymbols,
		marketMatrix,
		engines: {
			xsec: {
				status: discovery?.xsec || (settings.enabledStrategies.includes("xsec_momentum") ? "waiting" : "disabled"),
				eligibleCount: discovery?.eligible?.length ?? watchlistSet.size,
				evaluatedCount: discovery?.evaluated?.length ?? latestCandidates.length,
				rows: xsecRows,
			},
			ibs: {
				coreCount: ibsRows.length,
				watchlistedCount: ibsRows.filter((r) => r.inWatchlist).length,
				rows: ibsRows,
			},
			crossProxy: {
				proxyStatus: discovery?.proxy || (settings.enabledStrategies.includes("crypto_proxy_zscore") ? "pending" : "unused"),
				rows: proxyRows,
			},
		},
	};
}

export type UsEquityPerformanceMode = "all" | "dry_run" | "testnet" | "live";

export interface UsEquityPerformanceStrategyRow {
	strategy: string;
	trades: number;
	wins: number;
	losses: number;
	winRatePct: number;
	netPnlUsdt: number;
	profitFactor: number;
}

export interface UsEquityCalendarTradeItem {
	symbol: string;
	assetClass: "us_equity";
	side: "long" | "short";
	strategy: string;
	exitReason: string;
	entryPrice: number;
	exitPrice: number;
	pnl: number;
	fee: number;
	exitTime: string;
	holdingHours: number | null;
	executionMode: string;
}

export interface UsEquityPerformanceReport {
	mode: UsEquityPerformanceMode;
	generatedAt: string;
	byModeCounts: Record<UsEquityPerformanceMode, number>;
	summary: {
		totalClosedTrades: number;
		wins: number;
		losses: number;
		winRatePct: number;
		netPnlUsdt: number;
		profitFactor: number;
		avgWinUsdt: number;
		avgLossUsdt: number;
		totalFeesUsdt: number;
		openPositionsCount: number;
		openUnrealizedPnlUsdt: number;
	};
	byStrategy: UsEquityPerformanceStrategyRow[];
	equityCurve: Array<{ time: string; cumPnl: number }>;
	calendarTrades: UsEquityCalendarTradeItem[];
}

function parseMetaJson(raw: unknown): Record<string, any> {
	if (!raw) return {};
	try {
		const parsed = JSON.parse(String(raw));
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch {
		return {};
	}
}

function inferStrategyKey(source: string, meta: Record<string, any>): string {
	const raw = `${String(meta.strategy || "")} ${source}`.toLowerCase();
	if (raw.includes("xsec_momentum")) return "xsec_momentum";
	if (raw.includes("ibs_rsi2_daily")) return "ibs_rsi2_daily";
	if (raw.includes("crypto_proxy_zscore")) return "crypto_proxy_zscore";
	if (raw.includes("manual")) return "manual";
	return String(meta.strategy || "").trim() || "other";
}

function normalizeExecMode(raw: unknown): "dry_run" | "testnet" | "live" {
	const s = String(raw || "").trim().toLowerCase();
	if (s === "live") return "live";
	if (s === "testnet") return "testnet";
	return "dry_run";
}

export async function buildUsEquityPerformanceReport(options?: {
	mode?: UsEquityPerformanceMode;
	db?: Pick<Client, "execute">;
	limit?: number;
}): Promise<UsEquityPerformanceReport> {
	const db = options?.db ?? defaultDb;
	const mode: UsEquityPerformanceMode =
		options?.mode === "dry_run" || options?.mode === "testnet" || options?.mode === "live"
			? options.mode
			: "all";
	const limit = Math.max(50, Math.min(2000, Math.floor(options?.limit ?? 500)));

	const byModeCounts: Record<UsEquityPerformanceMode, number> = {
		all: 0,
		dry_run: 0,
		testnet: 0,
		live: 0,
	};

	let tradeRows: Array<Record<string, unknown>> = [];
	let openRows: Array<Record<string, unknown>> = [];
	try {
		const [tRes, pRes] = await Promise.all([
			db.execute({
				sql: `SELECT position_id, timestamp, symbol, side, type, quantity, price, margin_usdt, notional_usdt, source, metadata_json
				      FROM tokenized_stock_contract_trades
				      ORDER BY timestamp ASC, id ASC LIMIT ?`,
				args: [limit * 2],
			}),
			db.execute({
				sql: `SELECT position_id, symbol, unrealized_pnl, metadata_json
				      FROM tokenized_stock_contract_positions
				      WHERE status = 'OPEN'`,
			}),
		]);
		tradeRows = tRes.rows as Array<Record<string, unknown>>;
		openRows = pRes.rows as Array<Record<string, unknown>>;
	} catch {
		// Table may not exist on fresh DB
	}

	// Build open trade lookup by position_id for fallback entryPrice / openedAt / strategy / executionMode
	const openByPos = new Map<
		string,
		{ price: number; timestamp: string; strategy: string; executionMode: "dry_run" | "testnet" | "live"; mult: number }
	>();
	for (const r of tradeRows) {
		if (String(r.type || "").toLowerCase() !== "open") continue;
		const posId = String(r.position_id || "");
		if (!posId || openByPos.has(posId)) continue;
		const meta = parseMetaJson(r.metadata_json);
		openByPos.set(posId, {
			price: Number(r.price || 0),
			timestamp: String(r.timestamp || ""),
			strategy: inferStrategyKey(String(r.source || ""), meta),
			executionMode: normalizeExecMode(meta.executionMode),
			mult: Number(meta.quantoMultiplier) > 0 ? Number(meta.quantoMultiplier) : 1,
		});
	}

	const calendarTrades: UsEquityCalendarTradeItem[] = [];
	for (const r of tradeRows) {
		if (String(r.type || "").toLowerCase() !== "close") continue;
		const posId = String(r.position_id || "");
		const meta = parseMetaJson(r.metadata_json);
		const opened = openByPos.get(posId);
		const execMode = normalizeExecMode(meta.executionMode ?? opened?.executionMode);

		byModeCounts.all += 1;
		byModeCounts[execMode] += 1;
		if (mode !== "all" && execMode !== mode) continue;

		const side: "long" | "short" = String(r.side || "long").toLowerCase() === "short" ? "short" : "long";
		const exitPrice = Number(r.price || 0);
		const entryPrice = Number(meta.entryPrice || opened?.price || 0);
		const qty = Number(r.quantity || 0);
		const mult = Number(meta.quantoMultiplier || opened?.mult || 1) || 1;
		const fee = Math.abs(Number(meta.fee ?? 0));
		let pnl: number;
		if (meta.realizedPnl != null && Number.isFinite(Number(meta.realizedPnl))) {
			pnl = Number(meta.realizedPnl);
		} else if (meta.pnl != null && Number.isFinite(Number(meta.pnl))) {
			pnl = Number(meta.pnl);
		} else if (entryPrice > 0 && exitPrice > 0 && qty > 0) {
			const dir = side === "long" ? 1 : -1;
			pnl = (exitPrice - entryPrice) * qty * mult * dir - fee;
		} else {
			pnl = 0;
		}

		const exitTime = String(r.timestamp || "");
		const openMs = opened?.timestamp ? Date.parse(opened.timestamp) : Number.NaN;
		const exitMs = Date.parse(exitTime);
		const holdingHours =
			Number.isFinite(openMs) && Number.isFinite(exitMs) && exitMs >= openMs
				? Number(((exitMs - openMs) / 3_600_000).toFixed(2))
				: null;
		const strategy = opened?.strategy || inferStrategyKey(String(r.source || ""), meta);

		calendarTrades.push({
			symbol: String(r.symbol || ""),
			assetClass: "us_equity",
			side,
			strategy,
			exitReason: String(meta.reason || r.source || "close"),
			entryPrice: Number(entryPrice.toFixed(4)),
			exitPrice: Number(exitPrice.toFixed(4)),
			pnl: Number(pnl.toFixed(4)),
			fee: Number(fee.toFixed(4)),
			exitTime,
			holdingHours,
			executionMode: execMode,
		});
	}

	let wins = 0;
	let losses = 0;
	let grossWin = 0;
	let grossLoss = 0;
	let totalFeesUsdt = 0;
	let cumPnl = 0;
	const equityCurve: Array<{ time: string; cumPnl: number }> = [];
	const stratAcc = new Map<string, { trades: number; wins: number; losses: number; grossWin: number; grossLoss: number; net: number }>();

	for (const tr of calendarTrades) {
		totalFeesUsdt += tr.fee;
		cumPnl += tr.pnl;
		equityCurve.push({ time: tr.exitTime, cumPnl: Number(cumPnl.toFixed(2)) });
		if (tr.pnl > 0) {
			wins += 1;
			grossWin += tr.pnl;
		} else if (tr.pnl < 0) {
			losses += 1;
			grossLoss += Math.abs(tr.pnl);
		}
		const bucket = stratAcc.get(tr.strategy) ?? {
			trades: 0,
			wins: 0,
			losses: 0,
			grossWin: 0,
			grossLoss: 0,
			net: 0,
		};
		bucket.trades += 1;
		bucket.net += tr.pnl;
		if (tr.pnl > 0) {
			bucket.wins += 1;
			bucket.grossWin += tr.pnl;
		} else if (tr.pnl < 0) {
			bucket.losses += 1;
			bucket.grossLoss += Math.abs(tr.pnl);
		}
		stratAcc.set(tr.strategy, bucket);
	}

	let openPositionsCount = 0;
	let openUnrealizedPnlUsdt = 0;
	for (const p of openRows) {
		const meta = parseMetaJson(p.metadata_json);
		const pMode = normalizeExecMode(meta.executionMode);
		if (mode !== "all" && pMode !== mode) continue;
		openPositionsCount += 1;
		openUnrealizedPnlUsdt += Number(p.unrealized_pnl || 0);
	}

	const totalClosedTrades = calendarTrades.length;
	const byStrategy: UsEquityPerformanceStrategyRow[] = Array.from(stratAcc.entries())
		.map(([strategy, b]) => ({
			strategy,
			trades: b.trades,
			wins: b.wins,
			losses: b.losses,
			winRatePct: b.trades > 0 ? Number(((b.wins / b.trades) * 100).toFixed(1)) : 0,
			netPnlUsdt: Number(b.net.toFixed(2)),
			profitFactor:
				b.grossLoss > 0 ? Number((b.grossWin / b.grossLoss).toFixed(2)) : b.grossWin > 0 ? 99 : 0,
		}))
		.sort((a, b) => b.trades - a.trades || b.netPnlUsdt - a.netPnlUsdt);

	return {
		mode,
		generatedAt: new Date().toISOString(),
		byModeCounts,
		summary: {
			totalClosedTrades,
			wins,
			losses,
			winRatePct: totalClosedTrades > 0 ? Number(((wins / totalClosedTrades) * 100).toFixed(1)) : 0,
			netPnlUsdt: Number(cumPnl.toFixed(2)),
			profitFactor: grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 0 ? 99 : 0,
			avgWinUsdt: wins > 0 ? Number((grossWin / wins).toFixed(2)) : 0,
			avgLossUsdt: losses > 0 ? Number((-grossLoss / losses).toFixed(2)) : 0,
			totalFeesUsdt: Number(totalFeesUsdt.toFixed(2)),
			openPositionsCount,
			openUnrealizedPnlUsdt: Number(openUnrealizedPnlUsdt.toFixed(2)),
		},
		byStrategy,
		equityCurve,
		calendarTrades: calendarTrades.slice(-limit),
	};
}
