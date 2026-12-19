import { createLogger } from "../utils/loggerUtils";

const logger = createLogger({ name: "scalp-quant-live-risk", level: "info" });

export type ScalpExitProfile = {
	takeProfitPct: number;
	stopLossPct: number;
	maxHoldingMs: number;
	staleMomentumMs?: number;
};

/** Percentages are margin ROI (price move × leverage), shared across exit checks. */
export const SCALP_EXIT_PROFILES: Record<string, ScalpExitProfile> = {
	scalp_lob_fast: {
		takeProfitPct: 0.004,
		stopLossPct: 0.003,
		maxHoldingMs: 15 * 60_000,
	},
	scalp_range_narrow: {
		takeProfitPct: 0.005,
		stopLossPct: 0.004,
		maxHoldingMs: 30 * 60_000,
	},
	scalp_funding_guarded: {
		takeProfitPct: 0.006,
		stopLossPct: 0.005,
		maxHoldingMs: 30 * 60_000,
	},
	scalp_momentum_atr: {
		takeProfitPct: 0.008,
		stopLossPct: 0.006,
		maxHoldingMs: 45 * 60_000,
		staleMomentumMs: 15 * 60_000,
	},
};

export const SCALP_STRATEGY_FAMILY_EXIT_PROFILE: Record<string, string> = {
	lob_momentum: "scalp_lob_fast",
	range_reversion: "scalp_range_narrow",
	funding_aware_filter: "scalp_funding_guarded",
	momentum_breakout: "scalp_momentum_atr",
};

export function resolveScalpExitProfileId(input: { exitProfileId?: string; strategyFamily?: string }): string | undefined {
	const explicit = String(input.exitProfileId || "").trim().toLowerCase();
	if (SCALP_EXIT_PROFILES[explicit]) return explicit;
	return SCALP_STRATEGY_FAMILY_EXIT_PROFILE[String(input.strategyFamily || "").trim().toLowerCase()];
}

export interface ScalpLiveExitPolicy {
	positionUid: string;
	stopLossPrice: number;
	takeProfitPrice: number;
	maxHoldingHours: number;
}

export interface ScalpLiveRiskStatement {
	sql: string;
	args: unknown[];
}

export interface ScalpFifteenMinuteExitContext {
	priceChangePct: number;
	closedAtMs: number;
}

export type ScalpLiveRiskExecutor = (
	statement: ScalpLiveRiskStatement,
) => Promise<{ rowsAffected: number }>;

export type ScalpLiveDailyLossExecutor = (
	statement: ScalpLiveRiskStatement,
) => Promise<{ rows: ReadonlyArray<Record<string, unknown>> }>;

function positiveFinite(value: unknown): number {
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function candleTimestampMs(candle: unknown): number {
	const raw = Array.isArray(candle)
		? Number(candle[0])
		: Number((candle as Record<string, unknown> | null)?.t);
	if (!Number.isFinite(raw) || raw <= 0) return 0;
	return raw < 10_000_000_000 ? raw * 1000 : raw;
}

function candleClose(candle: unknown): number {
	const raw = Array.isArray(candle)
		? Number(candle[2])
		: Number((candle as Record<string, unknown> | null)?.c);
	return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

export function buildScalpFifteenMinuteExitContext(
	candles: unknown[],
	nowMs = Date.now(),
): ScalpFifteenMinuteExitContext | undefined {
	const durationMs = 15 * 60_000;
	const completed = (candles || [])
		.filter(candle => {
			const row = candle as { confirm?: unknown; x?: unknown };
			return row?.confirm !== "0" && row?.confirm !== 0 && row?.confirm !== false && row?.x !== false;
		})
		.map((candle) => ({
			openAtMs: candleTimestampMs(candle),
			close: candleClose(candle),
		}))
		.filter(
			(candle) =>
				candle.openAtMs > 0 &&
				candle.close > 0 &&
				candle.openAtMs + durationMs <= nowMs,
		)
		.sort((a, b) => a.openAtMs - b.openAtMs);
	if (completed.length < 2) return undefined;
	const previous = completed.at(-2);
	const latest = completed.at(-1);
	if (!previous || !latest || previous.close <= 0) return undefined;
	if (latest.openAtMs - previous.openAtMs !== durationMs ||
		nowMs - (latest.openAtMs + durationMs) >= durationMs) return undefined;
	return {
		priceChangePct: ((latest.close - previous.close) / previous.close) * 100,
		closedAtMs: latest.openAtMs + durationMs,
	};
}

export function evaluateScalpFifteenMinuteExitTrigger(input: {
	side: "long" | "short";
	openedAtMs: number;
	nowMs: number;
	context?: ScalpFifteenMinuteExitContext;
	reversalThresholdPct?: number;
}): { triggered: boolean; reasonCode: string } {
	const context = input.context;
	if (context && (!Number.isFinite(context.priceChangePct) ||
		!Number.isFinite(context.closedAtMs) || context.closedAtMs > input.nowMs ||
		input.nowMs - context.closedAtMs >= 15 * 60_000)) {
		return { triggered: false, reasonCode: "scalp_15m_context_stale_or_invalid" };
	}
	if (
		!context ||
		!Number.isFinite(input.openedAtMs) ||
		input.openedAtMs <= 0 ||
		!Number.isFinite(input.nowMs) ||
		input.nowMs - input.openedAtMs < 15 * 60_000 ||
		context.closedAtMs - input.openedAtMs < 15 * 60_000
	) {
		return { triggered: false, reasonCode: "scalp_15m_observation_pending" };
	}
	const configuredThreshold = Number(
		process.env.SCANNER_SCALP_15M_REVERSAL_THRESHOLD_PCT || "0.08",
	);
	const defaultThreshold =
		Number.isFinite(configuredThreshold) && configuredThreshold > 0
			? configuredThreshold
			: 0.08;
	const threshold = Math.max(
		0.01,
		Number(input.reversalThresholdPct || defaultThreshold),
	);
	const reversed =
		input.side === "long"
			? context.priceChangePct <= -threshold
			: context.priceChangePct >= threshold;
	return reversed
		? { triggered: true, reasonCode: "scalp_15m_reversal" }
		: { triggered: false, reasonCode: "scalp_15m_trend_intact" };
}

export function buildScalpLiveExitPolicy(input: {
	positionUid: string;
	side: "long" | "short";
	entryPrice: number;
	leverage: number;
	stopLossPct: number;
	takeProfitPct: number;
	maxHoldingHours: number;
	familyProfile?: ScalpExitProfile;
}): ScalpLiveExitPolicy {
	const positionUid = String(input.positionUid || "").trim();
	if (!positionUid) throw new Error("scalp_live_risk_position_uid_missing");
	const entryPrice = positiveFinite(input.entryPrice);
	const leverage = positiveFinite(input.leverage);
	const profile = input.familyProfile;
	const globalStopPct = positiveFinite(input.stopLossPct);
	const profileStopPct = positiveFinite(profile?.stopLossPct);
	const stopLossPct = profileStopPct ? Math.min(globalStopPct, profileStopPct) : globalStopPct;
	const takeProfitPct = positiveFinite(profile?.takeProfitPct) || positiveFinite(input.takeProfitPct);
	const profileHoldingHours = positiveFinite(profile?.maxHoldingMs) / 3_600_000;
	const maxHoldingHours = profileHoldingHours
		? Math.min(positiveFinite(input.maxHoldingHours), profileHoldingHours)
		: positiveFinite(input.maxHoldingHours);
	if (
		!entryPrice ||
		!leverage ||
		!stopLossPct ||
		!takeProfitPct ||
		!maxHoldingHours ||
		(input.side !== "long" && input.side !== "short")
	) {
		throw new Error("scalp_live_risk_input_invalid");
	}
	const stopMove = stopLossPct / leverage;
	const takeMove = takeProfitPct / leverage;
	return {
		positionUid,
		stopLossPrice: Number(
			(
				entryPrice * (input.side === "long" ? 1 - stopMove : 1 + stopMove)
			).toFixed(12),
		),
		takeProfitPrice: Number(
			(
				entryPrice * (input.side === "long" ? 1 + takeMove : 1 - takeMove)
			).toFixed(12),
		),
		maxHoldingHours,
	};
}

export async function persistScalpLiveExitPolicy(
	execute: ScalpLiveRiskExecutor,
	policy: ScalpLiveExitPolicy,
): Promise<{
	applied: boolean;
	reasonCode: "scalp_live_risk_applied" | "scalp_live_risk_position_not_found";
}> {
	const result = await execute({
		sql: `UPDATE positions SET stop_loss = ?, profit_target = ?, intent_note = json_set(
		  CASE WHEN json_valid(intent_note) THEN
		    CASE WHEN json_type(intent_note)='object' THEN intent_note ELSE json_object('legacyIntentNote',intent_note) END
		    ELSE json_object('legacyIntentNote',intent_note) END,
		  '$.scalpExit',json(?)) WHERE position_uid = ? AND ABS(CAST(quantity AS REAL)) > 0`,
		args: [policy.stopLossPrice, policy.takeProfitPrice,
			JSON.stringify({ protocol: 1, maxHoldingHours: policy.maxHoldingHours }), policy.positionUid],
	});
	return Number(result.rowsAffected) === 1
		? { applied: true, reasonCode: "scalp_live_risk_applied" }
		: { applied: false, reasonCode: "scalp_live_risk_position_not_found" };
}

/** Frozen family deadlines can only tighten the monitor's current global deadline. */
export function scalpHoldingHours(intentNote: unknown, fallback: number): number {
	let note: any;
	try { note = JSON.parse(String(intentNote)); } catch { return fallback; }
	if (!note?.scalpExit) return fallback;
	const policy = note.scalpExit;
	if (policy.protocol !== 1 || typeof policy.maxHoldingHours !== "number" || !positiveFinite(policy.maxHoldingHours))
		throw new Error("scalp_live_holding_policy_invalid");
	return Math.min(fallback, policy.maxHoldingHours);
}

export function evaluateScalpLiveExitTrigger(input: {
	positionUid?: string;
	riskProfile: string;
	side: "long" | "short";
	currentPrice: number;
	takeProfitPrice?: number | null;
	openedAtMs: number;
	nowMs: number;
	maxHoldingHours: number;
}): { triggered: boolean; reasonCode: string; positionUid?: string } {
	const positionUid = String(input.positionUid || "").trim();
	if (input.riskProfile !== "scalp" || !positionUid) {
		return { triggered: false, reasonCode: "not_scalp_logical_position" };
	}
	const currentPrice = positiveFinite(input.currentPrice);
	const takeProfitPrice = positiveFinite(input.takeProfitPrice);
	const takeProfitHit =
		currentPrice > 0 &&
		takeProfitPrice > 0 &&
		(input.side === "long"
			? currentPrice >= takeProfitPrice
			: currentPrice <= takeProfitPrice);
	if (takeProfitHit) {
		return {
			triggered: true,
			reasonCode: "scalp_take_profit_price",
			positionUid,
		};
	}
	if (!Number.isFinite(input.openedAtMs) || input.openedAtMs <= 0) {
		return {
			triggered: false,
			reasonCode: "scalp_opened_at_missing",
			positionUid,
		};
	}
	const maxHoldingMs = positiveFinite(input.maxHoldingHours) * 3_600_000;
	if (
		maxHoldingMs > 0 &&
		Number.isFinite(input.nowMs) &&
		input.nowMs - input.openedAtMs >= maxHoldingMs
	) {
		return {
			triggered: true,
			reasonCode: "scalp_max_holding",
			positionUid,
		};
	}
	return {
		triggered: false,
		reasonCode: "scalp_exit_not_triggered",
		positionUid,
	};
}

const SHANGHAI_DAY_FMT = new Intl.DateTimeFormat("en-US", {
	timeZone: "Asia/Shanghai",
	year: "numeric",
	month: "2-digit",
	day: "2-digit",
});

export function getShanghaiDayStartIso(now: Date): string {
	if (!Number.isFinite(now.getTime())) throw new Error("无效的当前时间");
	const parts = SHANGHAI_DAY_FMT.formatToParts(now);
	const readPart = (type: "year" | "month" | "day") =>
		parts.find((part) => part.type === type)?.value || "";
	const year = readPart("year");
	const month = readPart("month");
	const day = readPart("day");
	if (!year || !month || !day) throw new Error("无法解析上海日期");
	return new Date(`${year}-${month}-${day}T00:00:00+08:00`).toISOString();
}

const executeDailyLossQuery: ScalpLiveDailyLossExecutor = async (statement) => {
	const { initQuantStorage, quantDb } = await import("./storage");
	await initQuantStorage(quantDb);
	const result = await quantDb.execute({
		sql: statement.sql,
		args: statement.args as Array<string | number>,
	});
	return { rows: result.rows as Array<Record<string, unknown>> };
};

export type ScalpLiveDailyLossBreakdown = { total: number; multiQuant: number; lane: number };

/** Attribution only: both sources share one daily budget, so the guard always enforces `total`. */
export async function loadScalpLiveDailyLossBreakdown(
	execute: ScalpLiveDailyLossExecutor = executeDailyLossQuery,
	now = new Date(),
): Promise<ScalpLiveDailyLossBreakdown> {
	try {
		const dayStartIso = getShanghaiDayStartIso(now);
		const result = await execute({
			sql: `WITH bounds AS (SELECT datetime(?) AS day_start), entry_cost AS (
			      SELECT environment,contract,position_uid,SUM(json_extract(payload,'$.fee')) AS fee,
			        SUM(json_extract(payload,'$.quantity')) AS quantity
			      FROM quant_owned_fills WHERE type='open' GROUP BY environment,contract,position_uid
			    ), losses AS (
			      SELECT t.pnl, 'lane' AS source FROM trades t, bounds
			      WHERE t.type = 'close' AND t.risk_profile = 'scalp' AND t.status = 'filled'
			        AND datetime(t.timestamp) >= bounds.day_start
			        AND NOT EXISTS (SELECT 1 FROM quant_owned_fills f WHERE f.position_uid=t.position_uid AND f.order_id=t.order_id AND f.type='close')
			      UNION ALL
			      SELECT CASE WHEN f.type='open' THEN -json_extract(f.payload,'$.fee')
			        ELSE f.pnl + e.fee*json_extract(f.payload,'$.quantity')/NULLIF(e.quantity,0) END AS pnl, 'multi_quant' AS source
			      FROM quant_owned_fills f LEFT JOIN entry_cost e
			        ON e.environment=f.environment AND e.contract=f.contract AND e.position_uid=f.position_uid, bounds
			      WHERE f.type IN ('open','close') AND f.risk_profile = 'scalp'
			        AND datetime(f.timestamp/1000.0,'unixepoch') >= bounds.day_start
			      UNION ALL
			      SELECT amount AS pnl, 'multi_quant' AS source FROM quant_funding_payments, bounds
			      WHERE datetime(timestamp/1000.0,'unixepoch') >= bounds.day_start
			      ) SELECT COALESCE(SUM(CASE WHEN pnl < 0 THEN -pnl ELSE 0 END), 0) AS loss,
			        COALESCE(SUM(CASE WHEN pnl < 0 AND source='multi_quant' THEN -pnl ELSE 0 END), 0) AS multi_quant_loss,
			        COALESCE(SUM(CASE WHEN pnl IS NULL THEN 1 ELSE 0 END),0) AS invalid FROM losses`,
			args: [dayStartIso],
		});
		const loss = Number(result.rows[0]?.loss ?? 0);
		const multiQuant = Number(result.rows[0]?.multi_quant_loss ?? 0);
		if (!Number.isFinite(loss) || loss < 0 || !Number.isFinite(multiQuant) || multiQuant < 0 || multiQuant > loss + 1e-9 ||
			Number(result.rows[0]?.invalid || 0) > 0) {
			throw new Error("实盘日亏损统计返回无效数值");
		}
		return { total: loss, multiQuant, lane: Math.max(0, loss - multiQuant) };
	} catch (error) {
		logger.warn(
			`读取短线量化实盘当日亏损失败: ${error instanceof Error ? error.message : String(error)}`,
		);
		return { total: Number.POSITIVE_INFINITY, multiQuant: Number.NaN, lane: Number.NaN };
	}
}

export async function loadScalpLiveDailyLossUsdt(
	execute: ScalpLiveDailyLossExecutor = executeDailyLossQuery,
	now = new Date(),
): Promise<number> {
	return (await loadScalpLiveDailyLossBreakdown(execute, now)).total;
}
