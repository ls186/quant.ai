import type { TokenizedEquityPerformanceItem } from "../types/instrument";
import { getRuntimeString } from "../utils/runtimeConfig";
import {
	buyTokenizedEquityPaper,
	getTokenizedEquityPaperState,
	getTokenizedEquityRisk,
	sellTokenizedEquityPaper,
} from "./paperTradingService";
import { getTokenizedEquityHealth } from "./tokenizedEquityDataSyncService";
import { normalizeTokenizedEquitySymbol } from "./xstocksClient";

function safeNumber(value: unknown, fallback = 0): number {
	const num = Number(value);
	return Number.isFinite(num) ? num : fallback;
}

async function assertPaperOnlyMode(): Promise<void> {
	const mode = await getRuntimeString(
		"TOKENIZED_EQUITY_MODE",
		process.env.TOKENIZED_EQUITY_MODE || "paper",
	);
	const liveEnabled = await getRuntimeString(
		"TOKENIZED_EQUITY_LIVE_ENABLED",
		process.env.TOKENIZED_EQUITY_LIVE_ENABLED || "false",
	);
	if (String(mode).toLowerCase() !== "paper") {
		throw new Error("人工确认建议只允许 TOKENIZED_EQUITY_MODE=paper");
	}
	if (String(liveEnabled).toLowerCase() === "true") {
		throw new Error("人工确认建议不允许 TOKENIZED_EQUITY_LIVE_ENABLED=true");
	}
}

export async function applyTokenizedEquityPaperSuggestion(input: {
	source: "rebalance" | "exit";
	symbol: string;
	action: "buy" | "sell";
	amountUsdt?: number;
	quantity?: number;
	percent?: number;
	strategy?: string;
	confirmText?: string;
}) {
	if (input.confirmText !== "PAPER_ONLY") {
		throw new Error("请使用 PAPER_ONLY 确认影子执行");
	}
	const source = input.source;
	if (source !== "rebalance" && source !== "exit") {
		throw new Error("建议来源只支持 rebalance 或 exit");
	}
	if (source === "exit" && input.action !== "sell") {
		throw new Error("退出建议只允许影子卖出");
	}
	const symbol = normalizeTokenizedEquitySymbol(input.symbol);
	if (!symbol) throw new Error("人工确认建议需要有效 symbol");
	await assertPaperOnlyMode();
	const health = (await getTokenizedEquityHealth(symbol))[0];
	if (!health?.quote || health.quote.price <= 0) {
		throw new Error("xStocks 报价无效，拒绝执行影子建议");
	}
	const stateBefore = await getTokenizedEquityPaperState({ tradesLimit: 0 });
	const strategy = input.strategy || "balanced";
	const sourceKey =
		source === "rebalance"
			? "tokenized_rebalance_manual"
			: "tokenized_exit_manual";

	if (input.action === "buy") {
		const amountUsdt = safeNumber(input.amountUsdt, 0);
		if (!(amountUsdt > 0)) throw new Error("影子买入建议需要 amountUsdt");
		const risk = await getTokenizedEquityRisk({
			symbol,
			amountUsdt,
			executionMode: "manual",
		});
		if (!risk.allowed) {
			throw new Error(`影子买入建议被风控拒绝: ${risk.reasons.join("; ")}`);
		}
		const state = await buyTokenizedEquityPaper({
			symbol,
			amountUsdt,
			strategy,
			source: sourceKey,
			reason: "人工确认代币化股票调仓建议",
			metadata: {
				suggestionSource: source,
				confirmText: "PAPER_ONLY",
				health,
			},
		});
		return { state, applied: { symbol, action: "buy", source: sourceKey } };
	}

	if (input.action !== "sell") throw new Error("建议动作只支持 buy 或 sell");
	const positions = stateBefore.positions.filter(
		(position) =>
			position.symbol === symbol &&
			(!input.strategy || position.strategy === input.strategy),
	);
	if (positions.length === 0)
		throw new Error("未找到可卖出的代币化股票影子持仓");
	const quantity = safeNumber(input.quantity, 0);
	const amountUsdt = safeNumber(input.amountUsdt, 0);
	const percent = safeNumber(input.percent, Number.NaN);
	if (!(quantity > 0) && !(amountUsdt > 0) && !Number.isFinite(percent)) {
		throw new Error("影子卖出建议需要 quantity、amountUsdt 或 percent");
	}
	const state = await sellTokenizedEquityPaper({
		symbol,
		strategy: input.strategy,
		quantity: quantity > 0 ? quantity : undefined,
		amountUsdt: amountUsdt > 0 ? amountUsdt : undefined,
		percent: Number.isFinite(percent) ? percent : undefined,
		source: sourceKey,
		reason: "人工确认代币化股票退出/调仓建议",
		metadata: {
			suggestionSource: source,
			confirmText: "PAPER_ONLY",
			health,
		},
	});
	return { state, applied: { symbol, action: "sell", source: sourceKey } };
}

function sourceKey(source?: string, route?: string): string {
	return String(source || route || "unknown");
}

export async function getTokenizedEquityPerformance(): Promise<{
	items: TokenizedEquityPerformanceItem[];
	generatedAt: string;
}> {
	const state = await getTokenizedEquityPaperState({ tradesLimit: 1000 });
	const items = new Map<string, TokenizedEquityPerformanceItem>();
	const openQueues = new Map<
		string,
		Array<{ timestamp: string; quantity: number; source: string }>
	>();
	const getItem = (symbol: string, source: string, strategy: string) => {
		const key = `${symbol}|${source}|${strategy}`;
		let item = items.get(key);
		if (!item) {
			item = {
				symbol,
				source,
				strategy,
				openCount: 0,
				closeCount: 0,
				winCount: 0,
				winRate: 0,
				realizedPnl: 0,
				unrealizedPnl: 0,
				fees: 0,
			};
			items.set(key, item);
		}
		return item;
	};
	const holdingHours: Record<string, { total: number; count: number }> = {};
	const trades = [...state.trades].sort(
		(a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp),
	);
	for (const trade of trades) {
		const symbol = normalizeTokenizedEquitySymbol(trade.symbol);
		const strategy = trade.strategy || "balanced";
		const source = sourceKey(trade.source, trade.route);
		const item = getItem(symbol, source, strategy);
		item.fees += safeNumber(trade.fee, 0);
		if (trade.type === "open") {
			item.openCount += 1;
			const queueKey = `${symbol}|${strategy}`;
			const queue = openQueues.get(queueKey) || [];
			queue.push({
				timestamp: trade.timestamp,
				quantity: safeNumber(trade.quantity, 0),
				source,
			});
			openQueues.set(queueKey, queue);
		}
		if (trade.type === "close") {
			item.closeCount += 1;
			const pnl = safeNumber(trade.pnl, 0);
			item.realizedPnl += pnl;
			if (pnl > 0) item.winCount += 1;
			const queueKey = `${symbol}|${strategy}`;
			const queue = openQueues.get(queueKey) || [];
			const opened = queue.shift();
			if (opened) {
				const hours = Math.max(
					0,
					(Date.parse(trade.timestamp) - Date.parse(opened.timestamp)) /
						3_600_000,
				);
				const agg = holdingHours[`${symbol}|${source}|${strategy}`] || {
					total: 0,
					count: 0,
				};
				agg.total += hours;
				agg.count += 1;
				holdingHours[`${symbol}|${source}|${strategy}`] = agg;
			}
		}
	}
	for (const position of state.positions) {
		const symbol = normalizeTokenizedEquitySymbol(position.symbol);
		const strategy = position.strategy || "balanced";
		const source = sourceKey(position.source, position.route);
		const item = getItem(symbol, source, strategy);
		item.unrealizedPnl += safeNumber(position.unrealizedPnl, 0);
	}
	for (const [key, item] of items) {
		item.winRate = item.closeCount > 0 ? item.winCount / item.closeCount : 0;
		const holding = holdingHours[key];
		if (holding?.count)
			item.averageHoldingHours = holding.total / holding.count;
	}
	return {
		items: Array.from(items.values()).sort(
			(a, b) =>
				Math.abs(b.realizedPnl + b.unrealizedPnl) -
				Math.abs(a.realizedPnl + a.unrealizedPnl),
		),
		generatedAt: new Date().toISOString(),
	};
}
