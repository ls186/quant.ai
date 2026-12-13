import { createClient } from "../database/runtimeClient";
import { type Client } from "@libsql/client";
import type {
	TokenizedEquityHealth,
	TokenizedEquityRebalancePlan,
	TokenizedEquityRebalancePolicy,
	TokenizedEquityRebalanceSuggestion,
	TokenizedEquityRebalanceTarget,
} from "../types/instrument";
import { getRuntimeNumber, getRuntimeString } from "../utils/runtimeConfig";
import {
	type PaperPosition,
	getTokenizedEquityPaperState,
	getTokenizedEquityRisk,
} from "./paperTradingService";
import {
	getTokenizedEquityHealth,
	getTokenizedEquityWatchlist,
	syncTokenizedEquityData,
} from "./tokenizedEquityDataSyncService";
import { normalizeTokenizedEquitySymbol } from "./xstocksClient";

const DEFAULT_TARGET_WEIGHTS_JSON =
	'[{"symbol":"AAPLx","targetPct":0.10},{"symbol":"NVDAx","targetPct":0.10},{"symbol":"SPYx","targetPct":0.20}]';

const dbClient = createClient({
	url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

let storageReady: Promise<void> | null = null;

type ParsedTargets = {
	targets: TokenizedEquityRebalanceTarget[];
	warnings: string[];
	reasons: string[];
};

function safeNumber(value: unknown, fallback = 0): number {
	const num = Number(value);
	return Number.isFinite(num) ? num : fallback;
}

function encodeJson(value: unknown): string {
	try {
		return JSON.stringify(value);
	} catch {
		return "null";
	}
}

function getPositionValue(position: PaperPosition): number {
	const multiplier = Math.max(0, safeNumber(position.multiplier, 1));
	const price = Math.max(
		0,
		safeNumber(position.currentPrice, safeNumber(position.entryPrice, 0)),
	);
	const quantity = Math.max(0, safeNumber(position.quantity, 0));
	if (quantity > 0 && price > 0 && multiplier > 0) {
		return quantity * price * multiplier;
	}
	return Math.max(
		0,
		safeNumber(
			position.notionalUsdt,
			safeNumber(position.marginUsed, safeNumber(position.amountUsdt, 0)),
		),
	);
}

function getPositionQuantity(position: PaperPosition): number {
	const quantity = safeNumber(position.quantity, 0);
	if (quantity > 0) return quantity;
	const multiplier = Math.max(1, safeNumber(position.multiplier, 1));
	const entryPrice = Math.max(0, safeNumber(position.entryPrice, 0));
	if (entryPrice <= 0) return 0;
	return Math.max(
		0,
		safeNumber(position.amountUsdt, 0) / (entryPrice * multiplier),
	);
}

function parseTargetWeights(raw: string): ParsedTargets {
	const warnings: string[] = [];
	const reasons: string[] = [];
	const text = String(raw || "").trim();
	if (!text) {
		warnings.push("未配置目标权重");
		return { targets: [], warnings, reasons };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		reasons.push(
			`目标权重 JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`,
		);
		return { targets: [], warnings, reasons };
	}
	if (!Array.isArray(parsed)) {
		reasons.push("目标权重必须是数组");
		return { targets: [], warnings, reasons };
	}
	const seen = new Set<string>();
	const targets: TokenizedEquityRebalanceTarget[] = [];
	for (const item of parsed) {
		if (!item || typeof item !== "object") {
			reasons.push("目标权重条目必须是对象");
			continue;
		}
		const record = item as Record<string, unknown>;
		const symbol = normalizeTokenizedEquitySymbol(String(record.symbol || ""));
		if (!symbol) {
			reasons.push("目标权重缺少 symbol");
			continue;
		}
		if (seen.has(symbol)) {
			reasons.push(`目标权重重复: ${symbol}`);
			continue;
		}
		seen.add(symbol);
		const targetPct = safeNumber(record.targetPct, Number.NaN);
		if (!Number.isFinite(targetPct) || targetPct < 0 || targetPct > 1) {
			reasons.push(`目标权重无效: ${symbol}`);
			continue;
		}
		targets.push({ symbol, targetPct });
	}
	return { targets, warnings, reasons };
}

async function ensureRebalanceStorage(
	client: Client = dbClient,
): Promise<void> {
	if (client !== dbClient) {
		await createRebalanceTables(client);
		return;
	}
	if (!storageReady) {
		storageReady = createRebalanceTables(client).catch((error) => {
			storageReady = null;
			throw error;
		});
	}
	await storageReady;
}

async function createRebalanceTables(client: Client): Promise<void> {
	await client.executeMultiple(`
CREATE TABLE IF NOT EXISTS tokenized_equity_rebalance_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  equity_usdt REAL NOT NULL DEFAULT 0,
  target_json TEXT NOT NULL,
  suggestions_json TEXT NOT NULL,
  reasons_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tokenized_rebalance_snapshots_created ON tokenized_equity_rebalance_snapshots(created_at DESC);
`);
}

export async function getTokenizedEquityRebalancePolicy(): Promise<TokenizedEquityRebalancePolicy> {
	const rawTargets = String(
		await getRuntimeString(
			"TOKENIZED_EQUITY_TARGET_WEIGHTS_JSON",
			process.env.TOKENIZED_EQUITY_TARGET_WEIGHTS_JSON ||
				DEFAULT_TARGET_WEIGHTS_JSON,
		),
	);
	const parsedTargets = parseTargetWeights(rawTargets);
	const rawMode = String(
		await getRuntimeString(
			"TOKENIZED_EQUITY_REBALANCE_MODE",
			process.env.TOKENIZED_EQUITY_REBALANCE_MODE || "suggest_only",
		),
	).toLowerCase();
	const reasons = [...parsedTargets.reasons];
	if (rawMode && rawMode !== "suggest_only") {
		reasons.push("代币化股票调仓第一版只支持 suggest_only");
	}
	const maxTotalExposurePct = await getRuntimeNumber(
		"TOKENIZED_EQUITY_MAX_TOTAL_EXPOSURE_PCT",
		Number.parseFloat(
			process.env.TOKENIZED_EQUITY_MAX_TOTAL_EXPOSURE_PCT || "0.4",
		) || 0.4,
	);
	const targetTotalPct = parsedTargets.targets.reduce(
		(sum, target) => sum + target.targetPct,
		0,
	);
	if (targetTotalPct > maxTotalExposurePct + 1e-9) {
		reasons.push("目标权重总和超过代币化股票总敞口上限");
	}
	return {
		enabled:
			String(
				await getRuntimeString(
					"TOKENIZED_EQUITY_REBALANCE_ENABLED",
					process.env.TOKENIZED_EQUITY_REBALANCE_ENABLED || "false",
				),
			)
				.trim()
				.toLowerCase() === "true",
		mode: "suggest_only",
		targets: parsedTargets.targets,
		driftPct: Math.max(
			0,
			await getRuntimeNumber(
				"TOKENIZED_EQUITY_REBALANCE_DRIFT_PCT",
				Number.parseFloat(
					process.env.TOKENIZED_EQUITY_REBALANCE_DRIFT_PCT || "0.02",
				) || 0.02,
			),
		),
		minTradeUsdt: Math.max(
			0,
			await getRuntimeNumber(
				"TOKENIZED_EQUITY_REBALANCE_MIN_TRADE_USDT",
				Number.parseFloat(
					process.env.TOKENIZED_EQUITY_REBALANCE_MIN_TRADE_USDT || "10",
				) || 10,
			),
		),
		maxSuggestionUsdt: Math.max(
			0,
			await getRuntimeNumber(
				"TOKENIZED_EQUITY_REBALANCE_MAX_SUGGESTION_USDT",
				Number.parseFloat(
					process.env.TOKENIZED_EQUITY_REBALANCE_MAX_SUGGESTION_USDT || "100",
				) || 100,
			),
		),
		maxTotalExposurePct,
		watchlist: await getTokenizedEquityWatchlist(),
		warnings: parsedTargets.warnings,
		reasons,
	};
}

function estimateQuantity(
	notionalUsdt: number,
	health: TokenizedEquityHealth | undefined,
	currentValue = 0,
	currentQuantity = 0,
): number | undefined {
	const quotePrice = Math.max(0, safeNumber(health?.quote?.price, 0));
	const multiplier = Math.max(1, safeNumber(health?.quote?.multiplier, 1));
	if (quotePrice > 0) return notionalUsdt / (quotePrice * multiplier);
	if (currentValue > 0 && currentQuantity > 0) {
		return (notionalUsdt / currentValue) * currentQuantity;
	}
	return undefined;
}

async function buildSuggestion(params: {
	target: TokenizedEquityRebalanceTarget;
	policy: TokenizedEquityRebalancePolicy;
	equityUsdt: number;
	currentValue: number;
	currentQuantity: number;
	health?: TokenizedEquityHealth;
	planBlocked: boolean;
}): Promise<TokenizedEquityRebalanceSuggestion> {
	const { target, policy, equityUsdt, currentValue, currentQuantity, health } =
		params;
	const currentPct = equityUsdt > 0 ? currentValue / equityUsdt : 0;
	const driftPct = target.targetPct - currentPct;
	const rawNotionalUsdt = Math.abs(driftPct) * equityUsdt;
	const action =
		Math.abs(driftPct) < policy.driftPct
			? "hold"
			: driftPct > 0
				? "buy"
				: "sell";
	const cappedNotionalUsdt = Math.min(
		rawNotionalUsdt,
		Math.max(0, policy.maxSuggestionUsdt),
	);
	const reasons: string[] = [];
	if (!policy.watchlist.includes(target.symbol)) {
		reasons.push("目标标的不在 TOKENIZED_EQUITY_WATCHLIST");
	}
	if (params.planBlocked) {
		reasons.push("调仓计划被全局配置阻断");
	}
	if (equityUsdt <= 0) {
		reasons.push("影子账户权益无效");
	}
	if (action === "hold") {
		return {
			symbol: target.symbol,
			action: "hold",
			currentPct,
			targetPct: target.targetPct,
			driftPct,
			notionalUsdt: 0,
			status: reasons.length > 0 ? "blocked" : "hold",
			reasons: reasons.length > 0 ? reasons : ["偏离未超过调仓阈值"],
		};
	}
	if (rawNotionalUsdt < policy.minTradeUsdt) {
		return {
			symbol: target.symbol,
			action: "hold",
			currentPct,
			targetPct: target.targetPct,
			driftPct,
			notionalUsdt: 0,
			status: reasons.length > 0 ? "blocked" : "hold",
			reasons: reasons.length > 0 ? reasons : ["建议金额低于最小调仓金额"],
		};
	}
	if (cappedNotionalUsdt <= 0) {
		return {
			symbol: target.symbol,
			action: "hold",
			currentPct,
			targetPct: target.targetPct,
			driftPct,
			notionalUsdt: 0,
			status: reasons.length > 0 ? "blocked" : "hold",
			reasons: reasons.length > 0 ? reasons : ["单条调仓建议金额上限为 0"],
		};
	}
	const suggestion: TokenizedEquityRebalanceSuggestion = {
		symbol: target.symbol,
		action,
		currentPct,
		targetPct: target.targetPct,
		driftPct,
		notionalUsdt: cappedNotionalUsdt,
		quantityEstimate: estimateQuantity(
			cappedNotionalUsdt,
			health,
			currentValue,
			currentQuantity,
		),
		status: reasons.length > 0 ? "blocked" : "ok",
		reasons,
	};
	if (action === "buy" && reasons.length === 0) {
		const risk = await getTokenizedEquityRisk({
			symbol: target.symbol,
			amountUsdt: cappedNotionalUsdt,
			quote: health?.quote,
			proof: health?.proof,
			reference: health?.reference,
			executionMode: "auto",
			requireFreshReference: true,
		});
		if (!risk.allowed) {
			suggestion.status = "blocked";
			suggestion.reasons = risk.reasons.length
				? risk.reasons
				: ["买入建议未通过代币化股票风控"];
		}
		if (!suggestion.quantityEstimate && risk.quote) {
			suggestion.quantityEstimate = estimateQuantity(cappedNotionalUsdt, {
				symbol: target.symbol,
				underlyingSymbol: target.symbol.replace(/x$/i, ""),
				quote: risk.quote,
				proof: risk.proof,
				reference: risk.reference,
				allowedForAutoPaper: risk.allowed,
				reasons: risk.reasons,
				warnings: risk.warnings,
				updatedAt: new Date().toISOString(),
			});
		}
	}
	return suggestion;
}

async function persistRebalancePlan(plan: TokenizedEquityRebalancePlan) {
	await ensureRebalanceStorage();
	await dbClient.execute({
		sql: `INSERT INTO tokenized_equity_rebalance_snapshots
		      (mode, enabled, equity_usdt, target_json, suggestions_json, reasons_json, created_at)
		      VALUES (?, ?, ?, ?, ?, ?, ?)`,
		args: [
			plan.mode,
			plan.enabled ? 1 : 0,
			plan.equityUsdt,
			encodeJson(plan.targets),
			encodeJson(plan.suggestions),
			encodeJson({ reasons: plan.reasons, warnings: plan.warnings }),
			plan.generatedAt,
		],
	});
}

export async function getTokenizedEquityRebalancePreview(
	options: { refresh?: boolean; persist?: boolean } = {},
): Promise<TokenizedEquityRebalancePlan> {
	const policy = await getTokenizedEquityRebalancePolicy();
	const generatedAt = new Date().toISOString();
	if (options.refresh && policy.watchlist.length > 0) {
		await syncTokenizedEquityData({
			symbols: policy.watchlist,
			force: true,
			emitSnapshots: false,
		}).catch(() => []);
	}
	const [state, healthList] = await Promise.all([
		getTokenizedEquityPaperState({ tradesLimit: 0 }),
		getTokenizedEquityHealth(),
	]);
	const equityUsdt = Math.max(
		0,
		safeNumber(state.equity, state.initialBalance),
	);
	const valueBySymbol = new Map<string, number>();
	const quantityBySymbol = new Map<string, number>();
	for (const position of state.positions) {
		const symbol = normalizeTokenizedEquitySymbol(position.symbol);
		valueBySymbol.set(
			symbol,
			(valueBySymbol.get(symbol) || 0) + getPositionValue(position),
		);
		quantityBySymbol.set(
			symbol,
			(quantityBySymbol.get(symbol) || 0) + getPositionQuantity(position),
		);
	}
	const healthBySymbol = new Map(healthList.map((item) => [item.symbol, item]));
	const planBlocked = policy.reasons.length > 0;
	const suggestions: TokenizedEquityRebalanceSuggestion[] = [];
	for (const target of policy.targets) {
		suggestions.push(
			await buildSuggestion({
				target,
				policy,
				equityUsdt,
				currentValue: valueBySymbol.get(target.symbol) || 0,
				currentQuantity: quantityBySymbol.get(target.symbol) || 0,
				health: healthBySymbol.get(target.symbol),
				planBlocked,
			}),
		);
	}
	const plan: TokenizedEquityRebalancePlan = {
		enabled: policy.enabled,
		mode: policy.mode,
		equityUsdt,
		targets: policy.targets,
		suggestions,
		warnings: [...policy.warnings],
		reasons: policy.enabled
			? [...policy.reasons]
			: ["TOKENIZED_EQUITY_REBALANCE_ENABLED=false", ...policy.reasons],
		generatedAt,
	};
	if (options.persist !== false) {
		await persistRebalancePlan(plan);
	}
	return plan;
}

export const __tokenizedEquityRebalanceTesting = {
	parseTargetWeights,
};
