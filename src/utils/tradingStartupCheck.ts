import { assertConditionalRiskClear, ConditionalRiskError, type ConditionalReader } from "../services/conditionalRisk";
import type { Client } from "@libsql/client";
import { quantEnvironment } from "../quant/environment";
import { readTokenizedStockExecutionOwnership } from "../services/tokenizedStockOrderOwnership";
import { createLogger } from "./loggerUtils";
import { getInconsistentTradeReconciliations } from "./tradeReconciliation";

const logger = createLogger({
	name: "trading-startup-check",
	level: "info",
});

export interface TradingStartupCheckIssue {
	type:
		| "exchange_only"
		| "local_only"
		| "side_mismatch"
		| "size_mismatch"
		| "reconciliation_inconsistent";
	symbol: string;
	message: string;
	details?: Record<string, unknown>;
}

export interface TradingStartupCheckResult {
	/** Position reconciliation remains independent so a halt cannot disable exits. */
	ok: boolean;
	riskIncrease: { allowed: boolean; reasonCode: ConditionalRiskError["reasonCode"] | "risk_increase_unknown" | "account_safety_blocked" | "trade_state_inconsistent" | null };
	checkedAt: string;
	exchangeOpenPositions: number;
	localOpenPositions: number;
	inconsistentReconciliations: number;
	issues: TradingStartupCheckIssue[];
}

interface PositionGroup {
	key: string;
	symbol: string;
	size: number;
	side: "long" | "short";
	rows: PositionRow[];
}

type PositionRow = Record<string, unknown>;

interface ExchangeClientLike extends ConditionalReader {
	getPositions(
		retries?: number,
		options?: { forceRefresh?: boolean },
	): Promise<PositionRow[]>;
}

let latestTradingStartupCheckResult: TradingStartupCheckResult | null = null;

function toNumber(value: unknown): number {
	const parsed = Number.parseFloat(String(value ?? "0"));
	return Number.isFinite(parsed) ? parsed : 0;
}

function toBaseSymbol(value: unknown): string {
	let symbol = String(value || "")
		.toUpperCase()
		.trim();
	if (!symbol) return "";
	symbol = symbol.replace("-USDT-SWAP", "_USDT");
	symbol = symbol.replace("-USDT", "_USDT");
	symbol = symbol.replace(/USDT$/i, "_USDT");
	symbol = symbol.replace(/_USDT$/i, "");
	return symbol.replace(/[^A-Z0-9]/g, "");
}

function normalizeSide(value: unknown): "long" | "short" {
	return String(value || "").toLowerCase() === "short" ? "short" : "long";
}

function getExchangeSide(
	position: PositionRow,
	rawSize: number,
): "long" | "short" {
	const mode = String((position as any)?.mode || "").toLowerCase();
	if (mode === "dual_short") return "short";
	if (mode === "dual_long") return "long";
	const rawSide = String(
		position?.positionSide || position?.posSide || position?.side || "",
	).toLowerCase();
	if (rawSide === "short") return "short";
	if (rawSide === "long") return "long";
	return rawSize < 0 ? "short" : "long";
}

function buildGroupKey(symbol: string, side: "long" | "short"): string {
	return `${symbol}:${side}`;
}

function addPositionGroup(
	groups: Map<string, PositionGroup>,
	input: {
		symbol: string;
		side: "long" | "short";
		size: number;
		row: PositionRow;
	},
): void {
	const key = buildGroupKey(input.symbol, input.side);
	const existing = groups.get(key);
	if (existing) {
		existing.size += input.size;
		existing.rows.push(input.row);
		return;
	}
	groups.set(key, {
		key,
		symbol: input.symbol,
		size: input.size,
		side: input.side,
		rows: [input.row],
	});
}

function findSameSymbolGroup(
	groups: Map<string, PositionGroup>,
	symbol: string,
): PositionGroup | undefined {
	for (const group of groups.values()) {
		if (group.symbol === symbol) return group;
	}
	return undefined;
}

function sameSize(left: number, right: number): boolean {
	return Math.abs(left - right) < 1e-10;
}

export async function runTradingStartupCheck(params: {
	dbClient: Client;
	exchangeClient: ExchangeClientLike;
	exchangePositions?: PositionRow[];
	inconsistentLimit?: number;
}): Promise<TradingStartupCheckResult> {
	const issues: TradingStartupCheckIssue[] = [];
	const exchangePositions =
		params.exchangePositions ??
		(await params.exchangeClient.getPositions(2, { forceRefresh: true }));
	const exchangeOpen = new Map<string, PositionGroup>();

	for (const position of exchangePositions || []) {
		const rawSize = toNumber(position?.size);
		const size = Math.abs(rawSize);
		if (size <= 0) continue;
		const symbol = toBaseSymbol(
			position?.contract || position?.symbol || position?.instId,
		);
		if (!symbol) continue;
		addPositionGroup(exchangeOpen, {
			symbol,
			size,
			side: getExchangeSide(position, rawSize),
			row: position,
		});
	}

	const localResult = await params.dbClient.execute(`
    SELECT symbol, quantity, side, entry_order_id, opened_at
    FROM positions
    WHERE ABS(COALESCE(quantity, 0)) > 0
  `);
	const localOpen = new Map<string, PositionGroup>();
	for (const row of localResult.rows || []) {
		const localRow = row as PositionRow;
		const symbol = toBaseSymbol(localRow.symbol);
		const size = Math.abs(toNumber(localRow.quantity));
		if (!symbol || size <= 0) continue;
		addPositionGroup(localOpen, {
			symbol,
			size,
			side: normalizeSide(localRow.side),
			row: localRow,
		});
	}

	const tokenized = await readTokenizedStockExecutionOwnership(params.dbClient, quantEnvironment().id);
	for (const position of tokenized.positions) {
		addPositionGroup(localOpen, {
			symbol: toBaseSymbol(position.symbol),
			size: position.quantity,
			side: position.side,
			row: { symbol: position.symbol, side: position.side, quantity: position.quantity, position_uid: position.positionId },
		});
	}

	const sideMismatchLocalKeys = new Set<string>();
	for (const [key, exchangePosition] of exchangeOpen) {
		const localPosition = localOpen.get(key);
		if (!localPosition) {
			const sameSymbolLocal = findSameSymbolGroup(
				localOpen,
				exchangePosition.symbol,
			);
			if (sameSymbolLocal) {
				sideMismatchLocalKeys.add(sameSymbolLocal.key);
				issues.push({
					type: "side_mismatch",
					symbol: exchangePosition.symbol,
					message: `${exchangePosition.symbol} 本地方向与交易所方向不一致`,
					details: {
						exchangeSize: exchangePosition.size,
						exchangeSide: exchangePosition.side,
						localSize: sameSymbolLocal.size,
						localSide: sameSymbolLocal.side,
						localLogicalPositions: sameSymbolLocal.rows.length,
					},
				});
				continue;
			}
			issues.push({
				type: "exchange_only",
				symbol: exchangePosition.symbol,
				message: `${exchangePosition.symbol} 交易所有持仓，但本地 positions 表没有 OPEN 记录`,
				details: {
					exchangeSize: exchangePosition.size,
					exchangeSide: exchangePosition.side,
				},
			});
			continue;
		}

		if (!sameSize(localPosition.size, exchangePosition.size)) {
			issues.push({
				type: "size_mismatch",
				symbol: exchangePosition.symbol,
				message: `${exchangePosition.symbol} 本地数量与交易所数量不一致`,
				details: {
					exchangeSize: exchangePosition.size,
					localSize: localPosition.size,
					exchangeSide: exchangePosition.side,
					localLogicalPositions: localPosition.rows.length,
				},
			});
		}
	}

	for (const [key, localPosition] of localOpen) {
		if (exchangeOpen.has(key) || sideMismatchLocalKeys.has(key)) continue;
		issues.push({
			type: "local_only",
			symbol: localPosition.symbol,
			message: `${localPosition.symbol} 本地 positions 表有 OPEN 记录，但交易所无持仓`,
			details: {
				localSize: localPosition.size,
				localSide: localPosition.side,
				localLogicalPositions: localPosition.rows.length,
			},
		});
	}

	const inconsistent = await getInconsistentTradeReconciliations(
		params.dbClient,
		{
			afterId: 0,
			limit: params.inconsistentLimit || 20,
		},
	);
	for (const row of inconsistent) {
		issues.push({
			type: "reconciliation_inconsistent",
			symbol: row.symbol,
			message: `${row.symbol} 存在未处理的交易后对账异常`,
			details: {
				reconciliationId: row.id,
				orderId: row.orderId,
				type: row.type,
				exchangePositionSize: row.exchangePositionSize,
				localPositionSize: row.localPositionSize,
			},
		});
	}

	let reasonCode: TradingStartupCheckResult["riskIncrease"]["reasonCode"] = null;
	try {
		await assertConditionalRiskClear(params.dbClient, params.exchangeClient);
		if ((await params.dbClient.execute("SELECT 1 FROM system_config WHERE key='safety:account_halt'")).rows.length)
			reasonCode = "account_safety_blocked";
		else if (issues.length) reasonCode = "trade_state_inconsistent";
	} catch (error) {
		reasonCode = error instanceof ConditionalRiskError ? error.reasonCode : "risk_increase_unknown";
	}
	return {
		riskIncrease: { allowed: !reasonCode, reasonCode },
		ok: issues.length === 0,
		checkedAt: new Date().toISOString(),
		exchangeOpenPositions: exchangeOpen.size,
		localOpenPositions: localOpen.size,
		inconsistentReconciliations: inconsistent.length,
		issues,
	};
}

export function setLatestTradingStartupCheckResult(
	result: TradingStartupCheckResult,
): void {
	latestTradingStartupCheckResult = result;
}

export function getLatestTradingStartupCheckResult(): TradingStartupCheckResult | null {
	return latestTradingStartupCheckResult;
}

export function logTradingStartupCheckResult(
	result: TradingStartupCheckResult,
): void {
	if (!result.riskIncrease.allowed) logger.warn(`启动自检禁止增险: ${result.riskIncrease.reasonCode}`);
	if (result.ok) {
		logger.info(
			`持仓对账通过: 交易所持仓=${result.exchangeOpenPositions}, 本地持仓=${result.localOpenPositions}`,
		);
		return;
	}

	logger.error(
		`交易启动自检发现 ${result.issues.length} 个问题: 交易所持仓=${result.exchangeOpenPositions}, 本地持仓=${result.localOpenPositions}, 对账异常=${result.inconsistentReconciliations}`,
	);
	for (const issue of result.issues) {
		logger.error(
			`${issue.type} ${issue.symbol}: ${issue.message} ${JSON.stringify(issue.details || {})}`,
		);
	}
}
