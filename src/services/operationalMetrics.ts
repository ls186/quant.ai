import type { Client, Row } from "@libsql/client";
import type {
	OperationalFunnel,
	OperationalPerformance,
	TimingSummary,
} from "./operationalDiagnostics";
import {
	loadClosedTradeLedger,
	type ClosedTradeRow,
} from "./closedTradeLedger";
import { loadTradeAttribution, type CryptoChannel } from "./tradeAttribution";

const DAY = 86_400_000;
const round = (value: number) => Number(value.toFixed(8));

/** Empty scans are archived every 15 s. A gap or a policy change breaks the run.
 * Bound the query to the most recent hour and report a lower bound. */
export async function emptyUniverseMinutes(
	db: Pick<Client, "execute">, scope: string, revision: number, now: number,
): Promise<number | null> {
	const { rows } = await db.execute({
		sql: `SELECT generated_at, json_extract(payload,'$.policyRevision') AS revision,
			json_array_length(payload,'$.symbols') AS size, json_type(payload,'$.symbols') AS kind
			FROM universe_snapshots WHERE scope=? AND consumer='15m' AND generated_at BETWEEN ? AND ?
			ORDER BY generated_at DESC LIMIT 300`,
		args: [scope, now - 3600000, now],
	});
	let oldest = now;
	for (const row of rows) {
		if (row.revision !== revision || row.kind !== "array" || row.size !== 0 ||
			oldest - Number(row.generated_at) > 90000) break;
		oldest = Number(row.generated_at);
	}
	return oldest < now ? Math.floor((now - oldest) / 60000) : null;
}

/** Totals must cover every closed position. Never replace unknown commission/funding with zero. */
export function summarizeClosed(
	rows: readonly ClosedTradeRow[],
	unavailable = false,
	nowMs = Date.now(),
): OperationalPerformance {
	const sum = (
		field:
			| "grossPnlUsdt"
			| "feesUsdt"
			| "fundingUsdt"
			| "netPnlUsdt"
			| "netBeforeFundingUsdt",
	) => {
		if (!rows.length || rows.some((r) => !Number.isFinite(r[field])))
			return null;
		return round(rows.reduce((a, r) => a + Number(r[field]), 0));
	};
	const nets = rows.flatMap((r) =>
		r.netPnlUsdt !== null && Number.isFinite(r.netPnlUsdt)
			? [r.netPnlUsdt]
			: [],
	);
	const before = rows.flatMap((r) =>
		Number.isFinite(r.netBeforeFundingUsdt)
			? [Number(r.netBeforeFundingUsdt)]
			: [],
	);
	const wins = nets.filter((v) => v > 0);
	const loss = -nets.reduce((a, b) => a + Math.min(0, b), 0);
	const issues: Record<string, number> = {};
	for (const row of rows)
		for (const issue of new Set(row.issues))
			issues[issue] = (issues[issue] || 0) + 1;
	const known = rows.flatMap((row) =>
		row.recordedFeesUsdt != null ? [row.recordedFeesUsdt] : [],
	);
	return {
		trades: rows.length,
		verifiedTrades: nets.length,
		pendingTrades: rows.length - nets.length,
		oldestUnverifiedFundingMs: rows.reduce<number | null>((age, row) =>
			row.issues.includes("funding_unverified") && Number.isFinite(row.closedAt)
				? Math.max(age ?? 0, nowMs - row.closedAt) : age, null),
		wins: wins.length,
		verifiedNetSubtotalUsdt: nets.length
			? round(nets.reduce((a, b) => a + b, 0))
			: null,
		beforeFundingTrades: before.length,
		beforeFundingSubtotalUsdt: before.length
			? round(before.reduce((a, b) => a + b, 0))
			: null,
		winRatePct: nets.length
			? Number(((wins.length * 100) / nets.length).toFixed(1))
			: null,
		profitFactor:
			loss > 0
				? Number((wins.reduce((a, b) => a + b, 0) / loss).toFixed(2))
				: null,
		netPnlUsdt: sum("netPnlUsdt"),
		grossPnlUsdt: sum("grossPnlUsdt"),
		netBeforeFundingUsdt: sum("netBeforeFundingUsdt"),
		feesUsdt: sum("feesUsdt"),
		fundingUsdt: sum("fundingUsdt"),
		recordedFeesUsdt: known.length
			? round(known.reduce((a, b) => a + b, 0))
			: null,
		issues,
		unavailable,
	};
}

export async function readChannelPerformance(
	db: Client,
	nowMs: number,
	environment: string,
	equityMode?: string,
) {
	const ledger = await loadClosedTradeLedger(db, nowMs, {
		environment,
		equityMode,
	});
	const keys = await loadTradeAttribution(db, ledger.crypto, environment);
	if (keys.length !== ledger.crypto.length)
		throw new Error("trade_attribution_mismatch");
	return (...channels: Array<CryptoChannel | "us_equity">) =>
		summarizeClosed(
			channels.includes("us_equity")
				? ledger.equity
				: ledger.crypto.filter((_, i) => channels.includes(keys[i])),
			false, nowMs,
		);
}

export function timingSummary(values: number[]): TimingSummary | undefined {
	const v = values
		.filter((x) => Number.isFinite(x) && x >= 0)
		.sort((a, b) => a - b);
	if (!v.length) return;
	const percentile = (p: number) => Math.round(v[Math.ceil(v.length * p) - 1]);
	return {
		count: v.length,
		p50Ms: percentile(0.5),
		p95Ms: percentile(0.95),
		maxMs: percentile(1),
	};
}

export function diagnosticCode(code: unknown): string | null {
	return typeof code === "string" &&
		/^[a-z][a-z0-9_:.-]{0,95}$/.test(code) &&
		!/\d{8}/.test(code)
		? code
		: null;
}

export function topReason(reasons: (string | null)[]) {
	const freq = new Map<string, number>();
	for (const code of reasons)
		if (code) freq.set(code, (freq.get(code) || 0) + 1);
	return (
		[...freq].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ??
		null
	);
}

export const unavailableFunnel = (): OperationalFunnel => ({
	evaluated: 0,
	executed: 0,
	blocked: 0,
	topBlockReason: null,
	unavailable: true,
});

/** Keep the hit count separate from signal terminal outcomes. No JSON scan over evaluation payloads. */
export async function readQuantWindow(
	db: Client,
	nowMs: number,
	execution: string,
) {
	const range = [
		execution,
		new Date(nowMs - DAY).toISOString(),
		new Date(nowMs).toISOString(),
	];
	const where =
		"execution=? AND julianday(created_at)>=julianday(?) AND julianday(created_at)<julianday(?)";
	const evaluations = (
		await db.execute({
			sql: `SELECT count(*) n,strftime('%Y-%m-%dT%H:%M:%fZ',max(julianday(created_at))) last FROM quant_events WHERE id LIKE 'evaluation:%' AND status='evaluated' AND ${where}`,
			args: range,
		})
	).rows[0];
	const signals = (
		await db.execute({
			sql: `SELECT bar_close,created_at,status,
			CASE WHEN json_valid(payload) THEN coalesce(json_extract(payload,'$.result.reasonCode'),json_extract(payload,'$.reasonCode')) END code,
			CASE WHEN json_valid(payload) THEN json_extract(payload,'$.entryTiming.stages') END stages,
			CASE WHEN json_valid(payload) THEN json_extract(payload,'$.executionReturnedAt') END returned
			FROM quant_events WHERE id LIKE 'signal:%' AND id NOT LIKE '%:validation' AND ${where}
			ORDER BY julianday(created_at) DESC`,
			args: range,
		})
	).rows;
	const blocked = signals.filter((r) => r.status === "blocked");
	const submit: number[] = [];
	const confirmation: number[] = [];
	const result: number[] = [];
	for (const r of signals) {
		let stages: unknown;
		try {
			stages = JSON.parse(String(r.stages || "[]"));
		} catch {
			stages = [];
		}
		if (Array.isArray(stages)) {
			const s = stages.find((x) => x?.stage === "submission");
			const c = stages.find((x) => x?.stage === "fill_confirmation");
			if (Number(r.bar_close) > 0 && Number.isFinite(s?.startedAt))
				submit.push(s.startedAt - Number(r.bar_close));
			if (Number.isFinite(c?.endedAt) && Number.isFinite(s?.startedAt))
				confirmation.push(c.endedAt - s.startedAt);
		}
		if (r.returned != null && Number(r.bar_close) > 0)
			result.push(Number(r.returned) - Number(r.bar_close));
	}
	const funnel: OperationalFunnel = {
		evaluated: Number(evaluations.n),
		signals: signals.length,
		executed: signals.filter((r) => r.status === "opened").length,
		blocked: blocked.length,
		errors: signals.filter((r) => r.status === "error").length,
		pending: signals.filter((r) => r.status === "pending").length,
		topBlockReason: topReason(blocked.map((r) => diagnosticCode(r.code))),
		timings: {
			submission: timingSummary(submit),
			confirmation: timingSummary(confirmation),
			result: timingSummary(result),
		},
	};
	const last = [evaluations.last, signals[0]?.created_at]
		.filter(Boolean)
		.map(String)
		.sort((a, b) => Date.parse(b) - Date.parse(a))[0];
	return { funnel, last: last ?? null };
}

export async function readEquityWindow(
	db: Client,
	nowMs: number,
	env: string,
	mode: string,
): Promise<OperationalFunnel> {
	const args = [
		env,
		mode,
		new Date(nowMs - DAY).toISOString(),
		new Date(nowMs).toISOString(),
	];
	const rows = (
		await db.execute({
			sql: `SELECT status,reason,as_of,updated_at,
			CASE WHEN json_valid(actions_json) THEN (SELECT max(json_extract(value,'$.entryCheckMs'))
				FROM json_each(actions_json) WHERE type='object') END entry_ms,
			CASE WHEN json_valid(usage_json) THEN json_extract(usage_json,'$.latencyMs') END latency,
			CASE WHEN json_valid(proposal_json) THEN json_extract(proposal_json,'$.plan.select.symbol') END selected
			FROM tokenized_stock_contract_cycles WHERE environment=? AND execution_mode=?
			AND julianday(as_of)>=julianday(?) AND julianday(as_of)<julianday(?)`,
			args,
		})
	).rows;
	const blocked = rows.filter(
		(r) => r.status === "failed" || r.status === "blocked" || r.status === "rejected",
	);
	// A cycle can execute a cancellation or exit. Count entries only from their own settlement records.
	const tables = new Set(
		(
			await db.execute(
				"SELECT name FROM sqlite_master WHERE name IN ('tokenized_stock_contract_trades','tokenized_stock_resting_orders')",
			)
		).rows.map((r) => r.name),
	);
	const filled =
		mode !== "dry_run" && tables.has("tokenized_stock_contract_trades")
			? Number(
					(
						await db.execute({
							sql: `SELECT count(DISTINCT position_id) n FROM tokenized_stock_contract_trades
			WHERE type='open' AND CASE WHEN json_valid(metadata_json) THEN
				json_extract(metadata_json,'$.executionEnvironment')=? AND json_extract(metadata_json,'$.executionMode')=?
				AND json_array_length(metadata_json,'$.fills')>0 END
			AND julianday(timestamp)>=julianday(?) AND julianday(timestamp)<julianday(?)`,
							args,
						})
					).rows[0].n,
				)
			: undefined;
	const placed = tables.has("tokenized_stock_resting_orders")
		? Number(
				(
					await db.execute({
						sql: `SELECT count(*) n FROM tokenized_stock_resting_orders
			WHERE environment=? AND execution_mode=? AND order_id IS NOT NULL AND status NOT IN ('failed','preparing','uncertain')
			AND julianday(created_at)>=julianday(?) AND julianday(created_at)<julianday(?)`,
						args,
					})
				).rows[0].n,
			)
		: undefined;
	return {
		evaluated: rows.length,
		executed: rows.filter((r) => r.status === "executed").length,
		blocked: blocked.length,
		signals: rows.filter((r) => r.selected).length,
		filled,
		placed,
		expired: rows.filter((r) =>
			/^equity_(signal_expired|clock_invalid|bar_changed|quote_stale|session_changed|source_bar_stale|orb_window_closed)$/.test(
				String(r.reason),
			),
		).length,
		topBlockReason: topReason(
			blocked.map((r) => diagnosticCode(r.reason) ?? String(r.status)),
		),
		timings: {
			cycle: timingSummary(
				rows.map(
					(r) => Date.parse(String(r.updated_at)) - Date.parse(String(r.as_of)),
				),
			),
			entry: timingSummary(
				rows.flatMap((r) => (r.entry_ms == null ? [] : [Number(r.entry_ms)])),
			),
			model: timingSummary(
				rows.flatMap((r) => (r.latency == null ? [] : [Number(r.latency)])),
			),
		},
	};
}

export async function readPortfolioWindow(
	db: Client,
	nowMs: number,
	env: string,
	hasActions: boolean,
) {
	// updated is the dashboard activity clock. Action counts use the same set of cycles.
	const args = [env, nowMs - DAY, nowMs];
	const where = "c.environment=? AND c.updated>=? AND c.updated<?";
	const columns = new Set(
		(
			await db.execute(
				"SELECT name FROM pragma_table_info('ai_portfolio_cycles')",
			)
		).rows.map((r) => r.name),
	);
	const latency = columns.has("usage")
		? "CASE WHEN json_valid(c.usage) THEN json_extract(c.usage,'$.latencyMs') END"
		: "NULL";
	const signalAt = columns.has("snapshot")
		? "CASE WHEN json_valid(c.snapshot) THEN json_extract(c.snapshot,'$.signalBatch.closedAt') END"
		: "NULL";
	const rows = (
		await db.execute({
			sql: `SELECT c.status,c.reason,c.updated,c.as_of,${latency} latency,${signalAt} signal_at FROM ai_portfolio_cycles c WHERE ${where}`,
			args,
		})
	).rows;
	const selected = hasActions
		? (
				await db.execute({
					sql: `SELECT a.cycle_id,a.target,a.status,c.as_of,c.updated,c.reason,c.status AS cycle_status
			FROM ai_portfolio_actions a JOIN ai_portfolio_cycles c ON c.id=a.cycle_id
			WHERE a.action='select' AND c.mode='execute' AND ${where} ORDER BY c.updated DESC`,
					args,
				})
			).rows
		: [];
	const blocked = rows.filter(
		(r) =>
			[
				"rejected",
				"failed",
				"check_required",
				"expired",
				"released",
				"uncertain",
			].includes(String(r.status)) && r.reason !== "closed_after_fill",
	);
	const outcomes = selected.map(selectionStatus);
	const filled = outcomes.filter(
		(v) => v === "settled" || v === "closed_after_fill",
	).length;
	const rejected = outcomes.filter((v) =>
		[
			"rejected",
			"expired",
			"released",
			"failed",
			"aborted",
			"cancelled",
			"unfilled",
		].includes(v),
	).length;
	const funnel: OperationalFunnel = {
		evaluated: rows.length,
		executed: rows.filter(
			(r) => r.status === "settled" || r.status === "executed",
		).length,
		blocked: blocked.length,
		topBlockReason: topReason(
			blocked.map((r) => diagnosticCode(r.reason) ?? String(r.status)),
		),
		signals: selected.length,
		filled,
		rejected,
		pending: selected.length - filled - rejected,
		expired: rows.filter((r) =>
			/^(portfolio_(signal_expired|plan_expired|entry_deadline|quote_stale|model_timeout))$/.test(
				String(r.reason),
			),
		).length,
		timings: {
			intake: timingSummary(
				rows.flatMap((r) =>
					Number(r.signal_at) > 0
						? [Number(r.as_of) - Number(r.signal_at)]
						: [],
				),
			),
			signal: timingSummary(
				rows.flatMap((r) =>
					Number(r.signal_at) > 0
						? [Number(r.updated) - Number(r.signal_at)]
						: [],
				),
			),
			cycle: timingSummary(
				rows.map((r) => Number(r.updated) - Number(r.as_of)),
			),
			model: timingSummary(
				rows.flatMap((r) => (r.latency == null ? [] : [Number(r.latency)])),
			),
		},
	};
	return { funnel, selected };
}

export function selectionStatus(r: Row) {
	if (r.status === "released" && r.reason === "closed_after_fill")
		return "closed_after_fill";
	// Legacy rejected plans may have a validated decision without a submission.
	return r.status === "validated" &&
		["rejected", "expired", "failed", "released", "check_required"].includes(
			String(r.cycle_status),
		)
		? String(r.cycle_status)
		: String(r.status);
}

export async function readTrendWindow(
	db: Client,
	nowMs: number,
	env: string,
	hasOrders: boolean,
) {
	const args = [
		env,
		new Date(nowMs - DAY).toISOString(),
		new Date(nowMs).toISOString(),
	];
	const rows = (
		await db.execute({
			sql: `SELECT status,created_at,
			CASE WHEN json_valid(details_json) THEN json_extract(details_json,'$.metrics.signalAt') END signal_at,
			CASE WHEN json_valid(details_json) THEN json_extract(details_json,'$.orderResult.entryTiming.checkedAt') END checked_at
			FROM midterm_trend_events WHERE environment=? AND id LIKE 'mt4h:%'
			AND julianday(created_at)>=julianday(?) AND julianday(created_at)<julianday(?) ORDER BY created_at DESC`,
			args,
		})
	).rows;
	const blocked = rows.filter((r) =>
		/^(blocked|error|failed|skipped)/.test(String(r.status)),
	);
	const placed = rows.filter((r) => r.status === "placed").length;
	const keltner = rows.filter((r) => r.status === "keltner_filled").length;
	// Count distinct orders with nonzero quantity, not the placement events or all of their partial fills.
	const ema = hasOrders
		? Number(
				(
					await db.execute({
						sql: `SELECT count(*) n FROM llm_resting_orders WHERE environment=? AND owner='midterm_4h_trend'
			AND filled_quantity>0 AND julianday(created_at)>=julianday(?) AND julianday(created_at)<julianday(?)`,
						args,
					})
				).rows[0].n,
			)
		: 0;
	const funnel: OperationalFunnel = {
		evaluated: rows.length,
		executed: placed + keltner,
		placed,
		filled: ema + keltner,
		blocked: blocked.length,
		topBlockReason: topReason(blocked.map((r) => diagnosticCode(r.status))),
		expired: blocked.filter((r) =>
			/^blocked:midterm_4h_(signal_expired|quote_stale)$/.test(
				String(r.status),
			),
		).length,
		timings: {
			recheck: timingSummary(
				rows.flatMap((r) =>
					r.signal_at == null || r.checked_at == null
						? []
						: [Number(r.checked_at) - Number(r.signal_at)],
				),
			),
		},
	};
	return {
		funnel,
		ema,
		keltner,
		placed,
		last: rows[0]?.created_at ? String(rows[0].created_at) : null,
	};
}
