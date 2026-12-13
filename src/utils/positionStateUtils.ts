import {
	buildExchangePositionKey,
	normalizeExchangeName,
	normalizePositionRiskProfile,
	normalizePositionSide,
	normalizePositionTimeHorizon,
} from "./positionProfiles";

export interface SyncPositionStateResult {
	status: "open" | "closed";
	quantity: number;
	side?: "long" | "short";
}

type DbQuery = string | { sql: string; args?: unknown[] };
type DbExecuteResult = { rows?: Array<Record<string, unknown>> };
type DbClientLike = {
	execute(query: DbQuery): Promise<DbExecuteResult | undefined>;
};
type ExchangeClientLike = {
	getPositions(
		retries?: number,
		options?: { forceRefresh?: boolean },
	): Promise<Array<Record<string, unknown>>>;
};

function toFiniteNumber(value: unknown, fallback = 0): number {
	const parsed = Number.parseFloat(String(value ?? ""));
	return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizeSymbol(value: unknown): string {
	return String(value || "")
		.trim()
		.toUpperCase()
		.replace(/-USDT-SWAP$/i, "")
		.replace(/[-_]USDT$/i, "")
		.replace(/USDT$/i, "")
		.replace(/[^A-Z0-9]/g, "");
}

function getExchangePositionSide(position: Record<string, unknown>): "long" | "short" {
	const rawSize = toFiniteNumber(position.size);
	const positionSide = String(position.positionSide || position.posSide || "").toLowerCase();
	return positionSide === "short" || rawSize < 0 ? "short" : "long";
}

export function validateExchangePositions(positions: unknown): asserts positions is Array<Record<string, unknown>> {
	if (!Array.isArray(positions)) throw new Error("交易所持仓快照格式无效，禁止自动对账");
	for (const position of positions) {
		const size = position?.size;
		if (!["string", "number"].includes(typeof size) || String(size).trim() === "" || !Number.isFinite(Number(size)) ||
			(Number(size) !== 0 && !normalizeSymbol(position.contract || position.symbol || position.instId))) {
			throw new Error("交易所持仓快照数量或合约无效，禁止自动对账");
		}
	}
}

/**
 * 中文注释：按交易所实际持仓回写 positions 表，避免平仓后数据库与交易所状态分叉。
 */
export async function syncPositionRecordFromExchange(params: {
	dbClient: DbClientLike;
	exchangeClient: ExchangeClientLike;
	symbol: string;
	fallbackPrice: number;
	fallbackLeverage: number;
	fallbackSide: "long" | "short";
	exchangePositions?: Array<Record<string, unknown>>;
	positionUid?: string;
	logicalQuantity?: number;
	logicalEntryPrice?: number;
	quantoMultiplier?: number;
	exchange?: string;
	riskProfile?: string;
	timeHorizon?: string;
	source?: string;
	openedStrategy?: string;
	intentNote?: string;
	entryOrderId?: string;
}): Promise<SyncPositionStateResult> {
	const symbol = normalizeSymbol(params.symbol);
	const fallbackSide = normalizePositionSide(params.fallbackSide);
	const exchange = normalizeExchangeName(params.exchange);
	const positions =
		params.exchangePositions ??
		(await params.exchangeClient.getPositions(2, {
			forceRefresh: true,
		}));
	validateExchangePositions(positions);
	const exchangePositionCandidates = positions.filter(
		(p: Record<string, unknown>) => {
			const rawContract = p?.contract || p?.symbol || p?.instId || "";
			const rawSize = toFiniteNumber(p?.size);
			return (
				normalizeSymbol(rawContract) === symbol &&
				Math.abs(rawSize) > 0
			);
		},
	);
	const exchangePosition = exchangePositionCandidates.find((p) => getExchangePositionSide(p) === fallbackSide);

	if (!exchangePosition) {
		if (params.positionUid && Number(params.logicalQuantity) > 0) {
			throw new Error("已确认成交的逻辑仓尚未出现在持仓快照，保留成交记录等待对账");
		}
		const sql = params.positionUid
			? "DELETE FROM positions WHERE position_uid = ?"
			: "DELETE FROM positions WHERE symbol = ? AND side = ? AND ABS(CAST(quantity AS REAL)) > 0";
		await params.dbClient.execute({
			sql,
			args: params.positionUid ? [params.positionUid] : [symbol, fallbackSide],
		});
		return { status: "closed", quantity: 0 };
	}

	const rawSize = toFiniteNumber(exchangePosition.size);
	const side = getExchangePositionSide(exchangePosition);
	const quantity = Number.isFinite(Number(params.logicalQuantity)) && Number(params.logicalQuantity) > 0
		? Number(params.logicalQuantity)
		: Math.abs(rawSize);
	const exchangePositionKey = buildExchangePositionKey({ exchange, symbol, side });
	const exchangeEntryPrice = toFiniteNumber(
		exchangePosition.entryPrice ??
			exchangePosition.entry_price ??
			exchangePosition.avgEntryPrice,
		params.fallbackPrice,
	);
	const entryPrice = params.logicalEntryPrice ?? exchangeEntryPrice;
	if (!Number.isFinite(entryPrice) || entryPrice <= 0) throw new Error("同步持仓缺少有效成本价");
	const currentPrice = toFiniteNumber(
		exchangePosition.markPrice ??
			exchangePosition.mark_price ??
			exchangePosition.currentPrice,
		params.fallbackPrice,
	);
	const liquidationPrice = toFiniteNumber(
		exchangePosition.liqPrice ??
			exchangePosition.liquidationPrice ??
			exchangePosition.liquidation_price,
		0,
	);
	let unrealizedPnl = toFiniteNumber(
		exchangePosition.unrealisedPnl ??
			exchangePosition.unrealizedPnl ??
			exchangePosition.pnl,
		0,
	);
	if (params.logicalEntryPrice !== undefined) {
		if (!(Number.isFinite(params.quantoMultiplier) && params.quantoMultiplier! > 0)) throw new Error("逻辑仓同步缺少有效合约乘数");
		unrealizedPnl = (side === "long" ? currentPrice - entryPrice : entryPrice - currentPrice) * quantity * params.quantoMultiplier!;
	}
	const leverage = Math.max(
		1,
		Math.floor(
			toFiniteNumber(exchangePosition.leverage, params.fallbackLeverage),
		),
	);
	const riskProfile = normalizePositionRiskProfile(params.riskProfile);
	const timeHorizon = normalizePositionTimeHorizon(params.timeHorizon, riskProfile);

	const existing = await params.dbClient.execute({
		sql: params.positionUid
			? "SELECT position_uid FROM positions WHERE position_uid = ? LIMIT 1"
			: `SELECT position_uid, side FROM positions
			   WHERE symbol = ? AND side = ? AND ABS(CAST(quantity AS REAL)) > 0
			   ORDER BY id ASC
			   LIMIT 1`,
		args: params.positionUid ? [params.positionUid] : [symbol, side],
	});
	const hasLocalPosition =
		Array.isArray(existing?.rows) && existing.rows.length > 0;
	const existingSide = normalizePositionSide(existing?.rows?.[0]?.side || side);

	if (hasLocalPosition) {
		await params.dbClient.execute({
			sql: `UPDATE positions
            SET quantity = ?, entry_price = ?, current_price = ?, liquidation_price = ?,
                unrealized_pnl = ?, leverage = ?, side = ?, exchange = ?, exchange_position_key = ?,
                risk_profile = COALESCE(risk_profile, ?), time_horizon = COALESCE(time_horizon, ?)
            WHERE ${params.positionUid ? "position_uid = ?" : "symbol = ? AND side = ? AND ABS(CAST(quantity AS REAL)) > 0"}`,
			args: [
				quantity,
				entryPrice,
				currentPrice,
				liquidationPrice,
				unrealizedPnl,
				leverage,
				side || fallbackSide,
				exchange,
				exchangePositionKey,
				riskProfile,
				timeHorizon,
				...(params.positionUid ? [params.positionUid] : [symbol, existingSide]),
			],
		});
	} else {
		await params.dbClient.execute({
			sql: `INSERT INTO positions
            (position_uid, exchange, exchange_position_key, symbol, quantity, entry_price, current_price,
             liquidation_price, unrealized_pnl, leverage, side, entry_order_id, opened_at,
             risk_profile, time_horizon, source, opened_strategy, intent_note)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			args: [
				params.positionUid || `synced-${symbol}-${side}-${Date.now()}`,
				exchange,
				exchangePositionKey,
				symbol,
				quantity,
				entryPrice,
				currentPrice,
				liquidationPrice,
				unrealizedPnl,
				leverage,
				side || fallbackSide,
				params.entryOrderId || `synced-${symbol}-${side}-${Date.now()}`,
				new Date().toISOString(),
				riskProfile,
				timeHorizon,
				params.source || "sync",
				params.openedStrategy || null,
				params.intentNote || null,
			],
		});
	}

	return { status: "open", quantity, side };
}

export async function clearClosedPositionAuxState(params: {
	dbClient: DbClientLike;
	symbol: string;
	resetFunding?: boolean;
}): Promise<void> {
	for (const key of [
		`pos_breakout:${params.symbol}`,
		`pos_breakout_cooldown:${params.symbol}`,
	]) {
		try {
			await params.dbClient.execute({
				sql: "DELETE FROM system_config WHERE key = ?",
				args: [key],
			});
		} catch {}
	}

	if (params.resetFunding) {
		try {
			const { resetAccumulatedFunding } = await import(
				"../scheduler/fundingRateMonitor"
			);
			resetAccumulatedFunding(params.symbol);
		} catch {}
	}
}

export async function resetPyramidLayerIfNeeded(params: {
	dbClient: DbClientLike;
	symbol: string;
	previousSide: "long" | "short";
	syncedPosition: SyncPositionStateResult;
	fullCloseRequested: boolean;
}): Promise<void> {
	if (params.syncedPosition.status !== "open") {
		return;
	}
	const disableLayer =
		(process.env.DISABLE_LAYER_PERSISTENCE || "false") === "true";
	if (disableLayer) {
		return;
	}
	const flipped = params.syncedPosition.side !== params.previousSide;
	if (params.fullCloseRequested || flipped) {
		await params.dbClient.execute({
			sql: "UPDATE positions SET pyramid_layer_index = 0 WHERE symbol = ? AND ABS(CAST(quantity AS REAL)) > 0",
			args: [params.symbol],
		});
	}
}
