import { createClient } from "../database/runtimeClient";
import { ensureStrategySpecAttribution } from "../utils/strategySpecAttribution";
import { getLifecycleSqlGroupExpression } from "../utils/tradeLifecycle";

export interface TradePerformanceBucket {
	key: string;
	trades: number;
	wins: number;
	losses: number;
	winRate: number;
	netPnl: number;
	avgPnl: number;
	profitFactor: number;
}

export interface TradePerformanceSummary {
	lookbackTrades: number;
	trades: number;
	wins: number;
	losses: number;
	winRate: number;
	netPnl: number;
	avgPnl: number;
	totalFees: number;
	profitFactor: number;
	long: TradePerformanceBucket;
	short: TradePerformanceBucket;
	bySymbol: TradePerformanceBucket[];
	warnings: string[];
	attributionMode?: "strategy_spec" | "time_window" | "latest";
}

export interface TradePerformanceQuery {
	lookbackTrades?: number;
	startAt?: string;
	endAt?: string;
	strategySpecId?: number | null;
	strategySpecApplicationId?: number | null;
	attributionOnly?: boolean;
}

const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

export async function getRecentTradePerformance(lookbackTrades = 80): Promise<TradePerformanceSummary> {
	return getTradePerformance({ lookbackTrades });
}

export async function getTradePerformance(query: TradePerformanceQuery = {}): Promise<TradePerformanceSummary> {
	const limit = Math.max(1, Math.min(500, Math.floor(query.lookbackTrades || 80)));
	const hasStrategySpecScope = Number(query.strategySpecApplicationId || 0) > 0 || Number(query.strategySpecId || 0) > 0;
	if (!(await tableExists("trades"))) {
		const mode = query.attributionOnly && hasStrategySpecScope ? "strategy_spec" : query.startAt || query.endAt ? "time_window" : "latest";
		return summarizeTradePerformance(limit, [], mode);
	}
	await ensureStrategySpecAttribution(dbClient, ["trades"]);
	const explicitRows = await getExplicitStrategySpecTradeRows(query, limit);
	if (explicitRows.length > 0) {
		return summarizeTradePerformance(limit, explicitRows, "strategy_spec");
	}
	if (query.attributionOnly && hasStrategySpecScope) {
		return summarizeTradePerformance(limit, [], "strategy_spec");
	}

	const where: string[] = ["type = 'close'", "pnl IS NOT NULL"];
	const args: any[] = [];
	if (query.startAt) {
		where.push("julianday(timestamp) >= julianday(?)");
		args.push(query.startAt);
	}
	if (query.endAt) {
		where.push("julianday(timestamp) < julianday(?)");
		args.push(query.endAt);
	}
	const rows = await queryTradeRows(where, args, limit);
	const mode = query.startAt || query.endAt ? "time_window" : "latest";
	return summarizeTradePerformance(limit, rows, mode);
}

async function tableExists(table: string): Promise<boolean> {
	const result = await dbClient.execute({
		sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
		args: [table],
	});
	return result.rows.length > 0;
}

async function tradesHaveColumn(column: string): Promise<boolean> {
	const result = await dbClient.execute("PRAGMA table_info(trades)");
	return result.rows.some((row) => String(row.name || "") === column);
}

async function getExplicitStrategySpecTradeRows(
	query: TradePerformanceQuery,
	limit: number,
): Promise<Array<{ symbol: string; side: string; pnl: number; fee: number }>> {
	const where: string[] = ["type = 'close'", "pnl IS NOT NULL"];
	const args: any[] = [];
	const appId = Number(query.strategySpecApplicationId || 0);
	const specId = Number(query.strategySpecId || 0);
	if (appId > 0) {
		where.push("strategy_spec_application_id = ?");
		args.push(appId);
	} else if (specId > 0) {
		where.push("strategy_spec_id = ?");
		args.push(specId);
	} else {
		return [];
	}
	return queryTradeRows(where, args, limit);
}

async function queryTradeRows(
	where: string[],
	args: any[],
	limit: number,
): Promise<Array<{ symbol: string; side: string; pnl: number; fee: number }>> {
	// 中文注释：兼容尚未完成 position_uid 迁移的旧测试库，旧记录继续逐笔统计。
	const lifecycleExpression = getLifecycleSqlGroupExpression(
		"",
		await tradesHaveColumn("position_uid"),
	);
	const res = await dbClient.execute({
		sql: `SELECT
		          ${lifecycleExpression} AS lifecycle_id,
		          MAX(symbol) AS symbol,
		          MAX(side) AS side,
		          SUM(CAST(pnl AS REAL)) AS pnl,
		          SUM(CAST(COALESCE(fee, 0) AS REAL)) AS fee,
		          strftime('%Y-%m-%dT%H:%M:%fZ', MAX(julianday(timestamp))) AS timestamp,
		          COUNT(*) AS close_legs
          FROM trades
          WHERE ${where.join(" AND ")}
		  GROUP BY ${lifecycleExpression}
		  ORDER BY MAX(julianday(timestamp)) DESC, MAX(id) DESC
          LIMIT ?`,
		args: [...args, limit],
	});
	return (res.rows || []).map((row: any) => ({
		symbol: String(row.symbol || "UNKNOWN"),
		side: String(row.side || "").toLowerCase() === "short" ? "short" : "long",
		pnl: Number.parseFloat(String(row.pnl || "0")) || 0,
		fee: Number.parseFloat(String(row.fee || "0")) || 0,
	}));
}

function summarizeTradePerformance(
	limit: number,
	rows: Array<{ symbol: string; side: string; pnl: number; fee: number }>,
	attributionMode: TradePerformanceSummary["attributionMode"],
): TradePerformanceSummary {
	const total = summarizeBucket("ALL", rows);
	const long = summarizeBucket("long", rows.filter((r) => r.side === "long"));
	const short = summarizeBucket("short", rows.filter((r) => r.side === "short"));
	const symbols = new Map<string, typeof rows>();
	for (const row of rows) {
		const list = symbols.get(row.symbol) || [];
		list.push(row);
		symbols.set(row.symbol, list);
	}

	const bySymbol = Array.from(symbols.entries())
		.map(([symbol, list]) => summarizeBucket(symbol, list))
		.sort((a, b) => a.netPnl - b.netPnl)
		.slice(0, 10);

	const warnings: string[] = [];
	if (total.trades >= 10 && total.winRate < 0.45) warnings.push("最近实盘胜率低于45%，建议提高信号准入等级。");
	if (total.trades >= 10 && total.profitFactor < 1) warnings.push("最近实盘盈亏因子低于1，过滤器链可能过宽或行情状态不匹配。");
	if (long.trades >= 8 && short.trades >= 8 && Math.abs(long.winRate - short.winRate) > 0.2) {
		warnings.push(`${long.winRate > short.winRate ? "做空" : "做多"}方向近期明显弱于另一侧，建议弱势方向提高门槛。`);
	}
	const losingSymbols = bySymbol.filter((s) => s.trades >= 3 && s.netPnl < 0).slice(0, 5);
	if (losingSymbols.length > 0) {
		warnings.push(`近期亏损币种：${losingSymbols.map((s) => `${s.key}(${s.netPnl.toFixed(2)}U)`).join("、")}。`);
	}

	return {
		lookbackTrades: limit,
		trades: total.trades,
		wins: total.wins,
		losses: total.losses,
		winRate: total.winRate,
		netPnl: total.netPnl,
		avgPnl: total.avgPnl,
		totalFees: rows.reduce((sum, row) => sum + Math.abs(row.fee), 0),
		profitFactor: total.profitFactor,
		long,
		short,
		bySymbol,
		warnings,
		attributionMode,
	};
}

function summarizeBucket(
	key: string,
	rows: Array<{ pnl: number; fee: number }>,
): TradePerformanceBucket {
	let wins = 0;
	let losses = 0;
	let grossWin = 0;
	let grossLoss = 0;
	let netPnl = 0;

	for (const row of rows) {
		netPnl += row.pnl;
		if (row.pnl > 0.01) {
			wins++;
			grossWin += row.pnl;
		} else if (row.pnl < -0.01) {
			losses++;
			grossLoss += Math.abs(row.pnl);
		}
	}

	const trades = rows.length;
	return {
		key,
		trades,
		wins,
		losses,
		winRate: trades > 0 ? wins / trades : 0,
		netPnl,
		avgPnl: trades > 0 ? netPnl / trades : 0,
		profitFactor: grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 99 : 0,
	};
}
