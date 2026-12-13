import type {
	TokenizedEquityExitPlan,
	TokenizedEquityExitPolicy,
	TokenizedEquityExitSuggestion,
	TokenizedEquityHealth,
} from "../types/instrument";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";
import {
	type PaperPosition,
	getTokenizedEquityPaperState,
} from "./paperTradingService";
import {
	getTokenizedEquityHealth,
	syncTokenizedEquityData,
} from "./tokenizedEquityDataSyncService";
import { getTokenizedEquityRebalancePolicy } from "./tokenizedEquityRebalanceService";
import { normalizeTokenizedEquitySymbol } from "./xstocksClient";

function safeNumber(value: unknown, fallback = 0): number {
	const num = Number(value);
	return Number.isFinite(num) ? num : fallback;
}

async function getRuntimeBoolean(
	key: string,
	fallback: boolean,
): Promise<boolean> {
	const raw = await getRuntimeString(key, process.env[key] || String(fallback));
	const normalized = String(raw).trim().toLowerCase();
	if (["1", "true", "yes", "on", "enabled"].includes(normalized)) return true;
	if (["0", "false", "no", "off", "disabled"].includes(normalized)) {
		return false;
	}
	return fallback;
}

function getPositionValue(position: PaperPosition): number {
	const quantity = Math.max(0, safeNumber(position.quantity, 0));
	const price = Math.max(
		0,
		safeNumber(position.currentPrice, safeNumber(position.entryPrice, 0)),
	);
	const multiplier = Math.max(1, safeNumber(position.multiplier, 1));
	if (quantity > 0 && price > 0) return quantity * price * multiplier;
	return Math.max(
		0,
		safeNumber(
			position.notionalUsdt,
			safeNumber(position.marginUsed, safeNumber(position.amountUsdt, 0)),
		),
	);
}

function getPositionQuantity(position: PaperPosition): number | undefined {
	const quantity = safeNumber(position.quantity, 0);
	if (quantity > 0) return quantity;
	const entryPrice = safeNumber(position.entryPrice, 0);
	const multiplier = Math.max(1, safeNumber(position.multiplier, 1));
	const amount = safeNumber(position.amountUsdt, 0);
	if (entryPrice > 0 && amount > 0) return amount / (entryPrice * multiplier);
	return undefined;
}

function getHoldHours(position: PaperPosition): number | undefined {
	const ts = Date.parse(position.openedAt || "");
	if (!Number.isFinite(ts)) return undefined;
	return Math.max(0, (Date.now() - ts) / 3_600_000);
}

export async function getTokenizedEquityExitPolicy(): Promise<TokenizedEquityExitPolicy> {
	return {
		enabled: await getRuntimeBoolean(
			"TOKENIZED_EQUITY_EXIT_SUGGESTIONS_ENABLED",
			true,
		),
		takeProfitPct: Math.max(
			0,
			await getRuntimeNumber(
				"TOKENIZED_EQUITY_EXIT_TAKE_PROFIT_PCT",
				Number.parseFloat(
					process.env.TOKENIZED_EQUITY_EXIT_TAKE_PROFIT_PCT || "0.15",
				) || 0.15,
			),
		),
		stopLossPct: Math.max(
			0,
			await getRuntimeNumber(
				"TOKENIZED_EQUITY_EXIT_STOP_LOSS_PCT",
				Number.parseFloat(
					process.env.TOKENIZED_EQUITY_EXIT_STOP_LOSS_PCT || "0.08",
				) || 0.08,
			),
		),
		maxHoldHours: Math.max(
			1,
			await getRuntimeNumber(
				"TOKENIZED_EQUITY_EXIT_MAX_HOLD_HOURS",
				Number.parseFloat(
					process.env.TOKENIZED_EQUITY_EXIT_MAX_HOLD_HOURS || "720",
				) || 720,
			),
		),
		maxPriceDeviationPct: Math.max(
			0,
			await getRuntimeNumber(
				"TOKENIZED_EQUITY_EXIT_MAX_PRICE_DEVIATION_PCT",
				Number.parseFloat(
					process.env.TOKENIZED_EQUITY_EXIT_MAX_PRICE_DEVIATION_PCT || "0.08",
				) || 0.08,
			),
		),
	};
}

function buildPositionExitSuggestion(params: {
	position: PaperPosition;
	health?: TokenizedEquityHealth;
	equityUsdt: number;
	policy: TokenizedEquityExitPolicy;
	targetPct?: number;
	driftPct: number;
	disabled: boolean;
}): TokenizedEquityExitSuggestion {
	const {
		position,
		health,
		equityUsdt,
		policy,
		targetPct,
		driftPct,
		disabled,
	} = params;
	const symbol = normalizeTokenizedEquitySymbol(position.symbol);
	const currentValue = getPositionValue(position);
	const currentPct = equityUsdt > 0 ? currentValue / equityUsdt : 0;
	const quantity = getPositionQuantity(position);
	const holdHours = getHoldHours(position);
	const pnlPct = safeNumber(position.unrealizedPnlPct, 0);
	const reasons: string[] = [];
	let suggestedNotional = 0;

	if (disabled) reasons.push("TOKENIZED_EQUITY_EXIT_SUGGESTIONS_ENABLED=false");
	if (!health?.quote || health.quote.price <= 0)
		reasons.push("xStocks 报价缺失或无效");
	if (
		health?.quote &&
		(health.quote.multiplier <= 0 || health.quote.multiplier > 1000)
	) {
		reasons.push("xStocks multiplier 异常");
	}
	if (!health?.proof || health.proof.status === "missing") {
		reasons.push("储备证明缺失");
	} else if (
		health.proof.status === "under_reserved" ||
		(health.proof.reserveRatio || 0) < 1
	) {
		reasons.push("储备比例低于 1:1");
	} else if (health.proof.status === "stale") {
		reasons.push("储备证明已过期");
	}
	if (health?.reference?.stale) reasons.push("底层参考价已过期");
	if (
		Number.isFinite(Number(health?.priceDeviationPct)) &&
		Number(health?.priceDeviationPct) > policy.maxPriceDeviationPct
	) {
		reasons.push("xStocks 报价与底层参考价偏离超过退出阈值");
	}
	if (policy.takeProfitPct > 0 && pnlPct >= policy.takeProfitPct) {
		reasons.push("浮盈达到止盈建议阈值");
	}
	if (policy.stopLossPct > 0 && pnlPct <= -policy.stopLossPct) {
		reasons.push("浮亏达到止损建议阈值");
	}
	if (holdHours !== undefined && holdHours >= policy.maxHoldHours) {
		reasons.push("持仓时间超过退出建议阈值");
	}
	if (targetPct !== undefined && currentPct > targetPct + driftPct) {
		const excess = (currentPct - targetPct) * equityUsdt;
		if (excess > 0) {
			reasons.push("持仓占比超过目标权重");
			suggestedNotional = Math.max(suggestedNotional, excess);
		}
	}

	const criticalReasons = reasons.filter(
		(reason) =>
			!reason.includes("目标权重") &&
			!reason.includes("TOKENIZED_EQUITY_EXIT_SUGGESTIONS_ENABLED"),
	);
	if (criticalReasons.length > 0) suggestedNotional = currentValue;
	suggestedNotional = Math.min(currentValue, Math.max(0, suggestedNotional));
	const action =
		reasons.length > 0 && suggestedNotional > 0 && !disabled ? "sell" : "hold";
	const quantityEstimate =
		quantity && currentValue > 0 && suggestedNotional > 0
			? (suggestedNotional / currentValue) * quantity
			: undefined;
	return {
		symbol,
		action,
		currentPct,
		notionalUsdt: action === "sell" ? suggestedNotional : 0,
		quantityEstimate,
		status: disabled ? "blocked" : action === "sell" ? "ok" : "hold",
		reasons: reasons.length > 0 ? reasons : ["持仓健康，暂无退出建议"],
		holdHours,
		unrealizedPnlPct: pnlPct,
	};
}

export async function getTokenizedEquityExitPreview(
	options: { refresh?: boolean } = {},
): Promise<TokenizedEquityExitPlan> {
	const generatedAt = new Date().toISOString();
	const [policy, state, rebalancePolicy] = await Promise.all([
		getTokenizedEquityExitPolicy(),
		getTokenizedEquityPaperState({ tradesLimit: 0 }),
		getTokenizedEquityRebalancePolicy().catch(() => undefined),
	]);
	const symbols = Array.from(
		new Set(
			state.positions
				.map((position) => position.symbol)
				.map((symbol) => normalizeTokenizedEquitySymbol(symbol))
				.filter(Boolean),
		),
	);
	if (options.refresh && symbols.length > 0) {
		await syncTokenizedEquityData({
			symbols,
			force: true,
			emitSnapshots: false,
		}).catch(() => []);
	}
	const healthList =
		symbols.length > 0
			? (
					await Promise.all(
						symbols.map((symbol) =>
							getTokenizedEquityHealth(symbol).catch(() => []),
						),
					)
				).flat()
			: [];
	const healthBySymbol = new Map(healthList.map((item) => [item.symbol, item]));
	const targetBySymbol = new Map(
		(rebalancePolicy?.targets || []).map((target) => [
			target.symbol,
			target.targetPct,
		]),
	);
	const driftPct = Math.max(0, rebalancePolicy?.driftPct || 0);
	const equityUsdt = Math.max(
		0,
		safeNumber(state.equity, state.initialBalance),
	);
	const suggestions = state.positions.map((position) =>
		buildPositionExitSuggestion({
			position,
			health: healthBySymbol.get(
				normalizeTokenizedEquitySymbol(position.symbol),
			),
			equityUsdt,
			policy,
			targetPct: targetBySymbol.get(
				normalizeTokenizedEquitySymbol(position.symbol),
			),
			driftPct,
			disabled: !policy.enabled,
		}),
	);
	return {
		enabled: policy.enabled,
		equityUsdt,
		policy,
		suggestions,
		warnings: [],
		reasons: policy.enabled
			? []
			: ["TOKENIZED_EQUITY_EXIT_SUGGESTIONS_ENABLED=false"],
		generatedAt,
	};
}
