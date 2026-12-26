import {
	buildPositionProfileActionKey,
	normalizePositionRiskProfile,
} from "./positionProfiles";

export interface LogicalPositionRow {
 exchange?: string | null;
 id?: number | string | null;
 entry_order_id?: string | null;
 peak_pnl_at?: number | string | null;
 intent_note?: string | null;
 opened_strategy?: string | null;
	position_uid?: string | null;
	symbol?: string | null;
	side?: string | null;
	quantity?: string | number | null;
	entry_price?: string | number | null;
	current_price?: string | number | null;
	unrealized_pnl?: string | number | null;
	leverage?: string | number | null;
	opened_at?: string | null;
	/** Derived from the latest filled addition, not an independently updated auxiliary flag. */
	last_add_at?: string | null;
	partial_close_percentage?: string | number | null;
	peak_pnl_percent?: string | number | null;
	stop_loss?: string | number | null;
	profit_target?: string | number | null;
	breakeven_reanchor_flag?: string | number | null;
	risk_profile?: string | null;
	time_horizon?: string | null;
}

export interface ExchangeMonitorPosition {
	contract?: string | null;
	size?: string | number | null;
	entryPrice?: string | number | null;
	markPrice?: string | number | null;
	leverage?: string | number | null;
	positionSide?: string | null;
	posSide?: string | null;
	liqPrice?: string | number | null;
	liq_price?: string | number | null;
	margin?: string | number | null;
	create_time?: string | null;
	unrealisedPnl?: string | number | null;
	unrealizedPnl?: string | number | null;
	unrealized_pnl?: string | number | null;
	unRealizedProfit?: string | number | null;
}

export interface LogicalMonitorPosition {
	symbol: string;
	side: "long" | "short";
	key: string;
	historyKey: string;
	positionUid?: string;
	quantity: number;
	entryPrice: number;
	currentPrice: number;
	leverage: number;
	openedAtMs: number;
	partialClosePercentage: number;
	peakPnlPercent: number;
	stopLoss: number | null;
	profitTarget: number | null;
	breakevenReanchorFlag: number;
	riskProfile: string;
	timeHorizon: string;
	exchangePosition: ExchangeMonitorPosition;
	localRow?: LogicalPositionRow;
}

export function normalizeMonitorSymbol(symbol: unknown): string {
	return String(symbol || "")
		.toUpperCase()
		.replace(/[-_]?USDT(?:[-_]?SWAP)?$/i, "")
		.replace(/[-_]?SWAP$/i, "");
}

export function getExchangePositionSide(
	position: ExchangeMonitorPosition,
): "long" | "short" {
	const rawSide = String(
		position?.positionSide || position?.posSide || "",
	).toLowerCase();
	if (rawSide === "short") return "short";
	if (rawSide === "long") return "long";
	const size = Number.parseFloat(String(position?.size || "0"));
	return size < 0 ? "short" : "long";
}

export function estimatePositionMargin(input: {
	exchangeMargin?: unknown;
	quantity?: unknown;
	entryPrice?: unknown;
	leverage?: unknown;
}): number {
	const exchangeMargin = toNumber(input.exchangeMargin);
	if (exchangeMargin > 0) return exchangeMargin;

	const quantity = Math.abs(toNumber(input.quantity));
	const entryPrice = toNumber(input.entryPrice);
	const leverage = Math.max(1, Math.floor(toNumber(input.leverage, 1)));
	const notional = quantity * entryPrice;
	return notional > 0 ? notional / leverage : 0;
}

function toNumber(value: unknown, fallback = 0): number {
	const num = Number.parseFloat(String(value ?? ""));
	return Number.isFinite(num) ? num : fallback;
}

function toFiniteNumberOrNull(value: unknown): number | null {
	const num = Number.parseFloat(String(value ?? ""));
	return Number.isFinite(num) ? num : null;
}

function toNullableNumber(value: unknown): number | null {
	if (value === undefined || value === null || value === "") return null;
	const num = toNumber(value, Number.NaN);
	return Number.isFinite(num) ? num : null;
}

function normalizeLocalSide(row: LogicalPositionRow): "long" | "short" {
	return String(row.side || "").toLowerCase() === "short" ? "short" : "long";
}

/** Compare independent inventories before projecting exchange rows onto logical positions. */
export async function decisionInventoryDifferences(exchange: ExchangeMonitorPosition[], ledger: LogicalPositionRow[],
  readStep: (contract:string) => Promise<number>) {
  const groups = new Map<string, {symbol:string; side:string; contract:string; exchange:number; ledger:number}>();
  function group(contract:string, side:string) {
    const symbol = normalizeMonitorSymbol(contract);
    const key = JSON.stringify([symbol, side]);
    let item = groups.get(key);
    if (!item) { item = {symbol, side, contract, exchange:0, ledger:0}; groups.set(key,item); }
    return item;
  }
  for (const row of exchange) group(String(row.contract), getExchangePositionSide(row)).exchange += Math.abs(Number(row.size));
  for (const row of ledger) group(String(row.symbol), normalizeLocalSide(row)).ledger += Math.abs(Number(row.quantity));
  const differences = [];
  for (const item of groups.values()) {
    const delta = item.exchange - item.ledger;
    if (delta === 0) continue;
    const step = item.ledger && item.exchange ? await readStep(item.contract).catch(() => NaN) : 0;
    const tolerance = Number.isFinite(step) && step > 0 ? Math.min(step / 2, Number.EPSILON * 16 * Math.max(item.exchange,item.ledger,1)) : 0;
    if (!Number.isFinite(delta) || Math.abs(delta) > tolerance) differences.push({...item,unassignedQuantity:delta});
  }
  return differences;
}

export function composeLogicalMonitorPositions(
	exchangePositions: ExchangeMonitorPosition[],
	localRows: LogicalPositionRow[],
): LogicalMonitorPosition[] {
	const rowsByKey = new Map<string, LogicalPositionRow[]>();
	for (const row of localRows) {
		const symbol = normalizeMonitorSymbol(row.symbol);
		if (!symbol) continue;
		const side = normalizeLocalSide(row);
		const quantity = Math.abs(toNumber(row.quantity));
		if (quantity <= 0) continue;
		const exchangeKey = `${symbol}:${side}`;
		const rows = rowsByKey.get(exchangeKey) || [];
		rows.push(row);
		rowsByKey.set(exchangeKey, rows);
	}

	const views: LogicalMonitorPosition[] = [];
	for (const exchangePosition of exchangePositions) {
		const exchangeQuantity = Math.abs(toNumber(exchangePosition?.size));
		if (exchangeQuantity <= 0) continue;
		const symbol = normalizeMonitorSymbol(exchangePosition?.contract);
		if (!symbol) continue;
		const side = getExchangePositionSide(exchangePosition);
		const key = `${symbol}:${side}`;
		const rows = rowsByKey.get(key) || [];
		const exchangeEntryPrice = toNumber(exchangePosition?.entryPrice);
		const exchangeCurrentPrice = toNumber(exchangePosition?.markPrice);
		const exchangeLeverage = Math.max(
			1,
			Math.floor(toNumber(exchangePosition?.leverage, 1)),
		);

		if (rows.length === 0) {
			views.push({
				symbol,
				side,
				key: buildPositionProfileActionKey({
					symbol,
					side,
					riskProfile: "medium_term",
				}),
				historyKey: buildPositionProfileActionKey({
					symbol,
					side,
					riskProfile: "medium_term",
				}),
				quantity: exchangeQuantity,
				entryPrice: exchangeEntryPrice,
				currentPrice: exchangeCurrentPrice,
				leverage: exchangeLeverage,
				openedAtMs: 0,
				partialClosePercentage: 0,
				peakPnlPercent: 0,
				stopLoss: null,
				profitTarget: null,
				breakevenReanchorFlag: 0,
				riskProfile: "medium_term",
				timeHorizon: "medium_term",
				exchangePosition,
			});
			continue;
		}

		for (const row of rows) {
			const positionUid = row.position_uid
				? String(row.position_uid)
				: undefined;
			const riskProfile = normalizePositionRiskProfile(
				row.risk_profile || "medium_term",
			);
			const actionKey = buildPositionProfileActionKey({
				symbol,
				side,
				riskProfile,
				positionUid,
			});
			const logicalQuantity = Math.abs(
				toNumber(row.quantity, exchangeQuantity),
			);
			const openedAtMs = row.opened_at
				? new Date(String(row.opened_at)).getTime()
				: 0;
			views.push({
				symbol,
				side,
				key: actionKey,
				historyKey: actionKey,
				positionUid,
				quantity: Math.min(exchangeQuantity, logicalQuantity),
				entryPrice: toNumber(row.entry_price, exchangeEntryPrice),
				currentPrice: exchangeCurrentPrice || toNumber(row.current_price),
				leverage: Math.max(
					1,
					Math.floor(toNumber(row.leverage, exchangeLeverage)),
				),
				openedAtMs: Number.isFinite(openedAtMs) ? openedAtMs : 0,
				partialClosePercentage: toNumber(row.partial_close_percentage),
				peakPnlPercent: toNumber(row.peak_pnl_percent),
				stopLoss: toNullableNumber(row.stop_loss),
				profitTarget: toNullableNumber(row.profit_target),
				breakevenReanchorFlag: Math.max(
					0,
					Math.floor(toNumber(row.breakeven_reanchor_flag)),
				),
				riskProfile,
				timeHorizon: String(row.time_horizon || "medium_term"),
				exchangePosition,
				localRow: row,
			});
		}
	}

	return views;
}

function logicalGroupKey(
	position: Pick<LogicalMonitorPosition, "symbol" | "side">,
): string {
	return `${normalizeMonitorSymbol(position.symbol)}:${position.side}`;
}

export function getLogicalMonitorPositionGroupQuantityTotals(
	positions: LogicalMonitorPosition[],
): Map<string, number> {
	const totals = new Map<string, number>();
	for (const position of positions) {
		const key = logicalGroupKey(position);
		totals.set(
			key,
			(totals.get(key) || 0) + Math.abs(toNumber(position.quantity)),
		);
	}
	return totals;
}

function getExchangePositionUnrealizedPnl(
	position: ExchangeMonitorPosition,
): number | null {
	return toFiniteNumberOrNull(
		position?.unrealisedPnl ??
			position?.unrealizedPnl ??
			position?.unrealized_pnl ??
			position?.unRealizedProfit,
	);
}

export function getLogicalMonitorPositionDisplayPnl(
	position: LogicalMonitorPosition,
	groupQuantityTotals?: Map<string, number>,
): number {
	const exchangePnl = getExchangePositionUnrealizedPnl(
		position.exchangePosition,
	);
	const groupQuantity = groupQuantityTotals?.get(logicalGroupKey(position));
	const exchangeQuantity = Math.abs(toNumber(position.exchangePosition?.size));
	const denominator =
		groupQuantity && groupQuantity > 0 ? groupQuantity : exchangeQuantity;
	if (exchangePnl !== null && denominator > 0) {
		return exchangePnl * (Math.abs(position.quantity) / denominator);
	}
	const localPnl = toFiniteNumberOrNull(position.localRow?.unrealized_pnl);
	if (localPnl !== null) return localPnl;
	return exchangePnl ?? 0;
}
