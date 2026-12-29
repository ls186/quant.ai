import type { Client, InStatement, Row } from "@libsql/client";
import {
	EQUITY_FUNDING_PREFIX,
	equityFundingConflicts,
	equityFundingFills,
} from "../quant/equityPositionFunding";
import { inspectPositionFundingEvidence } from "../quant/positionFundingEvidence";
import type { ExecutionFill } from "./executionFills";

/** One completed logical position. Fees are costs (rebates negative), funding is signed cash. */
export interface ClosedTradeRow {
	positionUid: string;
	symbol: string;
	side: string;
	riskProfile: string;
	timeHorizon: string;
	source: string;
	environment: string | null;
	openOrderIds: string[];
	closeOrderIds: string[];
	openedAt: number | null;
	closedAt: number;
	grossPnlUsdt: number | null;
	openFeesUsdt: number | null;
	closeFeesUsdt: number | null;
	feesUsdt: number | null;
	/** Known component only when one side is missing. Never subtract it from recordedNetUsdt. */
	recordedFeesUsdt: number | null;
	recordedNetUsdt: number | null;
	netBeforeFundingUsdt: number | null;
	fundingUsdt: number | null;
	netPnlUsdt: number | null;
	issues: string[];
}

const DAY = 86_400_000;
const number = (v: unknown) =>
	typeof v === "number" && Number.isFinite(v) ? v : null;
const near = (a: number, b: number) =>
	Math.abs(a - b) <= Math.max(1e-10, Math.abs(b) * 1e-8);
const text = (v: unknown) => String(v ?? "").trim();
const time = (r: Row) => Date.parse(String(r.timestamp));
function json(value: unknown): Record<string, unknown> {
	try {
		const parsed = JSON.parse(String(value));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
			return parsed;
	} catch {
		/* An unreadable receipt is missing evidence. */
	}
	return {};
}
function sum(values: Array<number | null>, partial = false) {
	const known = values.filter((v): v is number => v !== null);
	return !known.length || (!partial && known.length !== values.length)
		? null
		: number(known.reduce((a, b) => a + b, 0));
}
function group(rows: Row[], key: (r: Row) => string) {
	const result = new Map<string, Row[]>();
	for (const r of rows) {
		const id = key(r);
		const items = result.get(id);
		if (items) items.push(r);
		else result.set(id, [r]);
	}
	return result;
}
function evidenceFills(meta: Record<string, unknown>): ExecutionFill[] {
	const fills = meta.fills;
	return Array.isArray(fills) ? fills : [];
}

/** Validate the whole order and preserve signed fees. A partially evidenced order is not a zero-fee order. */
function orderEvidence(
	r: Row,
	fills: ExecutionFill[],
	contract: string,
	seen: Set<string>,
	external: boolean,
) {
	const buy = (r.side === "long") === (r.type === "open");
	if (!fills.length) return null;
	let quantity = 0;
	for (const f of fills) {
		if (
			!f?.id ||
			seen.has(f.id) ||
			!f.orderId ||
			(!external && f.orderId !== r.order_id) ||
			f.contract !== contract ||
			(f.positionSide !== r.side && f.positionSide !== "net") ||
			f.side !== (buy ? "buy" : "sell") ||
			!(Number.isFinite(f.quantity) && f.quantity > 0) ||
			!(Number.isFinite(f.price) && f.price > 0) ||
			!Number.isSafeInteger(f.timestamp)
		)
			return null;
		seen.add(f.id);
		quantity += f.quantity;
	}
	if (!near(quantity, Number(r.quantity))) return null;
	return {
		gross: sum(fills.map((f) => number(f.realizedPnl))),
		fee: sum(
			fills.map((f) => (f.feeCurrency === "USDT" ? number(f.fee) : null)),
		),
	};
}

function equityAmounts(
	out: ClosedTradeRow,
	opens: Row[],
	closes: Row[],
	metaByRow: Map<Row, Record<string, unknown>>,
) {
	// The equity module has a single (possibly cumulatively updated) opening order per position.
	const seen = new Set<string>();
	const open = opens[0];
	const entryMeta = metaByRow.get(open) ?? {};
	const multiplier = number(entryMeta.quantoMultiplier);
	const entry =
		open &&
		orderEvidence(
			open,
			evidenceFills(entryMeta),
			text(open.contract),
			seen,
			false,
		);
	const exits = closes.map((r) => {
		const meta = metaByRow.get(r) ?? {};
		const external =
			meta.reconciledFromExchange === true ||
			["native_stop_triggered", "native_take_profit", "exchange_external_close"].includes(
				text(r.source),
			);
		const evidence = orderEvidence(
			r,
			evidenceFills(meta),
			text(r.contract),
			seen,
			external,
		);
		// External reconciliation can have a stop/mark estimate in price. Do not count it as a fill.
		if (external && (!evidence || meta.settlementEvidence === "estimated")) {
			out.issues.push("external_close_unverified");
			return { gross: null, fee: null };
		}
		const computed =
			open && multiplier && multiplier > 0
				? (Number(r.price) - Number(open.price)) *
					Number(r.quantity) *
					multiplier *
					(r.side === "long" ? 1 : -1)
				: null;
		return {
			gross: evidence?.gross ?? number(computed),
			fee: evidence?.fee ?? null,
		};
	});
	out.grossPnlUsdt = sum(exits.map((e) => e.gross));
	out.openFeesUsdt = entry?.fee ?? null;
	out.closeFeesUsdt = sum(exits.map((e) => e.fee));
	out.recordedFeesUsdt = sum(
		[out.openFeesUsdt, ...exits.map((e) => e.fee)],
		true,
	);
	out.feesUsdt = sum([out.openFeesUsdt, out.closeFeesUsdt]);
	if (opens.length !== 1) out.issues.push("equity_entry_unverified");
	if (out.feesUsdt === null) out.issues.push("fees_unverified");
	if (out.grossPnlUsdt === null) out.issues.push("gross_unverified");
}

function cryptoAmounts(
	out: ClosedTradeRow,
	opens: Row[],
	closes: Row[],
	fills: Row[],
) {
	// trades.close.pnl is already net of BOTH sides. trades.open.fee is also included in close.fee.
	out.recordedNetUsdt = sum(closes.map((r) => number(r.pnl)));
	const bookedFees = sum(closes.map((r) => number(r.fee)));
	const bookedEntry = sum(opens.map((r) => number(r.fee)));
	if (bookedFees !== null && out.recordedNetUsdt !== null) {
		out.grossPnlUsdt = number(out.recordedNetUsdt + bookedFees);
	}
	if (!fills.length) {
		out.openFeesUsdt = bookedEntry;
		// Some legacy partial reductions have a missing fee. Report only the recorded
		// component without also counting the corresponding share of the entry fee.
		out.recordedFeesUsdt =
			sum(
				closes.map((r) => number(r.fee)),
				true,
			) ||
			bookedEntry ||
			null;
		// Legacy round-trip estimates cannot establish a zero cost when the opening side is missing.
		if (
			bookedFees === null ||
			closes.some((r) => r.fee === 0) ||
			bookedEntry === null ||
			!opens.length ||
			(bookedEntry > 0 && bookedFees < bookedEntry)
		) {
			out.issues.push("fees_unverified");
		} else {
			out.feesUsdt = bookedFees;
			out.closeFeesUsdt = bookedFees - bookedEntry;
			out.issues.push("trade_record_only");
		}
	} else {
		const orders = group(fills, (r) => `${r.type}:${r.order_id}`);
		const seen = new Set<string>();
		const inspect = (trade: Row) => {
			const key = `${trade.type}:${trade.order_id}`;
			const rows = orders.get(key) ?? [];
			orders.delete(key);
			const payloads = rows.map(
				(f) => json(f.payload) as unknown as ExecutionFill,
			);
			const contract = `${text(trade.symbol)}_USDT`;
			if (
				rows.some(
					(f, i) =>
						f.contract !== contract ||
						f.fill_id !== payloads[i].id ||
						f.timestamp !== payloads[i].timestamp,
				)
			)
				return null;
			return orderEvidence(trade, payloads, contract, seen, false);
		};
		const opening = opens.map(inspect);
		const closing = closes.map(inspect);
		const fees = [...opening, ...closing].map((e) => e?.fee ?? null);
		out.openFeesUsdt = sum(opening.map((e) => e?.fee ?? null));
		out.closeFeesUsdt = sum(closing.map((e) => e?.fee ?? null));
		out.recordedFeesUsdt = sum(fees, true);
		out.feesUsdt = sum([out.openFeesUsdt, out.closeFeesUsdt]);
		const gross = sum(closing.map((e) => e?.gross ?? null));
		if (gross !== null) out.grossPnlUsdt = gross;
		if (orders.size || out.feesUsdt === null)
			out.issues.push("fills_unverified");
	}
	if (out.grossPnlUsdt === null) out.issues.push("gross_unverified");
}

type LedgerDb = Pick<Client, "execute"> & Partial<Pick<Client, "batch">>;
type Window = { fromMs?: number; environment?: string; equityMode?: string };

/** Read all ledger inputs from one batch, bounded by recent closes and indexed UID lookups. */
async function readSnapshot(db: LedgerDb, from: number, nowMs: number) {
	const tables = new Set(
		(
			await db.execute(
				"SELECT name FROM sqlite_master WHERE type IN ('table','view')",
			)
		).rows.map((r) => r.name),
	);
	// Indexed ISO range includes both UTC and +08:00. Compare instants (not strings) below.
	const args = [
		new Date(from - DAY).toISOString().slice(0, 10),
		new Date(nowMs + 2 * DAY).toISOString().slice(0, 10),
	];
	const requests: Record<string, InStatement> = {};
	if (tables.has("system_config"))
		requests.binding = {
			sql: "SELECT CASE WHEN json_valid(value) THEN json_extract(value,'$.id') ELSE '' END id FROM system_config WHERE key IN ('quant:execution_environment','safety:execution_environment')",
		};
	for (const equity of [false, true]) {
		const table = equity ? "tokenized_stock_contract_trades" : "trades";
		if (!tables.has(table)) continue;
		const uid = equity ? "position_id" : "position_uid";
		const status = equity ? "" : "AND status='filled'";
		const recent = `type='close' AND timestamp>=? AND timestamp<? ${status}`;
		const ids = `SELECT ${uid} FROM ${table} WHERE ${recent}`;
		const fields = `id,order_id,${uid} AS uid,symbol,side,type,price,quantity,timestamp,${equity ? "source,contract,metadata_json" : "time_horizon,risk_profile,pnl,fee"}`;
		requests[equity ? "equity" : "crypto"] = {
			sql: `SELECT ${fields} FROM ${table} WHERE ${uid} IN (${ids}) AND ${uid}<>'' ${status}
			      UNION ALL SELECT ${fields} FROM ${table} WHERE ${recent} AND COALESCE(${uid},'')=''`,
			args: [...args, ...args],
		};
		if (
			tables.has("quant_position_funding_checks") &&
			tables.has("quant_position_funding_proofs")
		) {
			const proofIds = equity
				? `SELECT '${EQUITY_FUNDING_PREFIX}' || position_id FROM (${ids})`
				: ids;
			requests[equity ? "equityProofs" : "proofs"] = {
				sql: `SELECT c.environment,c.position_uid,c.checked_at,c.proof_id,c.last_error,p.id,p.observed_at,p.payload
			      FROM quant_position_funding_checks c LEFT JOIN quant_position_funding_proofs p
			      ON p.id=c.proof_id AND p.environment=c.environment AND p.position_uid=c.position_uid
			      WHERE c.position_uid IN (${proofIds})`,
				args,
			};
			if (equity)
				requests.equityConflicts = {
					sql: equityFundingConflicts(
						`SELECT substr(position_uid,${EQUITY_FUNDING_PREFIX.length + 1}) FROM quant_position_funding_checks
						WHERE proof_id IS NOT NULL AND position_uid IN (${proofIds})`,
						tables.has("quant_exchange_fills"),
					),
					args,
				};
		}
		if (equity) {
			if (tables.has("tokenized_stock_contract_positions"))
				requests.equityPositions = {
					sql: `SELECT * FROM tokenized_stock_contract_positions WHERE position_id IN (${ids})`,
					args,
				};
			continue;
		}
		const fillTable = tables.has("quant_owned_fills")
			? "quant_owned_fills"
			: "quant_exchange_fills";
		if (tables.has(fillTable))
			requests.fills = {
				// Keep the raw column order used by the immutable funding proof hash.
				sql: `SELECT environment,contract,fill_id,position_uid,order_id,payload,timestamp,risk_profile,type,pnl
			      FROM ${fillTable} WHERE position_uid IN (${ids}) ORDER BY contract,fill_id`,
				args,
			};
		if (tables.has("positions"))
			requests.positions = {
				sql: `SELECT position_uid,quantity FROM positions WHERE position_uid IN (${ids})`,
				args,
			};
	}
	const queries = Object.values(requests);
	const data: Record<string, Row[]> = {};
	if (queries.length) {
		const result = db.batch
			? await db.batch(queries, "read")
			: await Promise.all(queries.map((q) => db.execute(q)));
		Object.keys(requests).forEach((k, i) => {
			data[k] = result[i].rows;
		});
	}
	return data;
}

/** Completed lifecycles by last exit time. Earlier reductions stay with the same logical position. */
export async function loadClosedTradeLedger(
	db: LedgerDb,
	nowMs: number,
	options: Window = {},
) {
	const from = options.fromMs ?? nowMs - 7 * DAY;
	if (
		!Number.isSafeInteger(from) ||
		!Number.isSafeInteger(nowMs) ||
		from > nowMs
	)
		throw new Error("invalid_ledger_window");
	const data = await readSnapshot(db, from, nowMs);
	const fillsByUid = group(data.fills ?? [], (r) => text(r.position_uid));
	const positions = group(data.positions ?? [], (r) => text(r.position_uid));
	const equityPositions = group(data.equityPositions ?? [], (r) =>
		text(r.position_id),
	);
	const proofs = group(
		[...(data.proofs ?? []), ...(data.equityProofs ?? [])],
		(r) => text(r.position_uid),
	);
	const equityConflicts = new Set(
		data.equityConflicts?.map((r) => r.position_id),
	);
	const rawBindings = data.binding ?? [];
	const bindingIds = new Set(rawBindings.map((r) => text(r.id)));
	const binding =
		rawBindings.length > 0 && bindingIds.size === 1 && !bindingIds.has("")
			? [...bindingIds][0]
			: "";
	const result: { crypto: ClosedTradeRow[]; equity: ClosedTradeRow[] } = {
		crypto: [],
		equity: [],
	};
	for (const market of ["crypto", "equity"] as const) {
		const isEquity = market === "equity";
		const groups = group(data[market] ?? [], (r) =>
			text(r.uid) ? `uid:${text(r.uid)}` : `orphan:${r.id}`,
		);
		for (const rows of groups.values()) {
			rows.sort((a, b) => time(a) - time(b) || Number(a.id) - Number(b.id));
			const trades = rows.filter((r) => time(r) < nowMs);
			const opens = trades.filter((r) => r.type === "open");
			const closes = trades.filter((r) => r.type === "close");
			const last = closes.at(-1);
			if (!last || time(last) < from) continue;
			const first = opens[0] ?? last;
			const uid = text(first.uid);
			const fills = isEquity ? [] : (fillsByUid.get(uid) ?? []);
			const metaByRow = new Map<Row, Record<string, unknown>>();
			if (isEquity)
				for (const r of trades) metaByRow.set(r, json(r.metadata_json));
			const meta = [...metaByRow.values()];
			const modes = new Set(
				meta
					.map((m) => text(m.executionMode))
					.filter((m) => ["testnet", "live", "dry_run"].includes(m)),
			);
			const mode = modes.size === 1 ? [...modes][0] : null;
			if (
				mode &&
				(options.equityMode ? mode !== options.equityMode : mode === "dry_run")
			)
				continue;
			const envs = new Set(
				(isEquity
					? meta.map((m) => text(m.executionEnvironment))
					: fills.map((r) => text(r.environment))
				).filter(Boolean),
			);
			const environment =
				envs.size === 1
					? [...envs][0]
					: !isEquity && envs.size === 0 && binding
						? binding
						: null;
			if (
				environment &&
				options.environment &&
				environment !== options.environment
			)
				continue;
			const opened = sum(opens.map((r) => number(r.quantity)));
			const closed = sum(closes.map((r) => number(r.quantity)));
			const active = (isEquity ? equityPositions : positions).get(uid) ?? [];
			if (active.some((r) => Number(r.quantity) !== 0 || r.status === "OPEN"))
				continue;
			if (
				opened &&
				closed &&
				opened > closed &&
				!near(opened, closed) &&
				!active.some((r) => r.status === "CLOSED")
			)
				continue;
			const out: ClosedTradeRow = {
				positionUid: uid,
				symbol: text(first.symbol),
				side: text(first.side),
				riskProfile: text(first.risk_profile),
				timeHorizon: text(first.time_horizon),
				source: text(first.source),
				environment,
				openOrderIds: opens.map((r) => text(r.order_id)).filter(Boolean),
				closeOrderIds: closes.map((r) => text(r.order_id)).filter(Boolean),
				openedAt: opens.length ? time(first) : null,
				closedAt: time(last),
				issues: [],
				grossPnlUsdt: null,
				openFeesUsdt: null,
				closeFeesUsdt: null,
				feesUsdt: null,
				recordedFeesUsdt: null,
				recordedNetUsdt: null,
				netBeforeFundingUsdt: null,
				fundingUsdt: null,
				netPnlUsdt: null,
			};
			if (
				!uid ||
				!opens.length ||
				!["long", "short"].includes(out.side) ||
				!out.symbol ||
				!opened ||
				!closed ||
				!near(opened, closed) ||
				time(first) > time(closes[0]) ||
				trades.some(
					(r) =>
						r.symbol !== first.symbol ||
						r.side !== first.side ||
						r.contract !== first.contract ||
						!(Number(r.quantity) > 0) ||
						!(Number(r.price) > 0),
				)
			)
				out.issues.push("position_unverified");
			if (
				envs.size > 1 ||
				(isEquity &&
					(!mode ||
						mode === "dry_run" ||
						(environment && mode !== environment.split(":")[1]))) ||
				(!environment && options.environment)
			)
				out.issues.push("environment_unverified");
			if (envs.size <= 1) {
				if (isEquity) equityAmounts(out, opens, closes, metaByRow);
				else cryptoAmounts(out, opens, closes, fills);
			}
			if (
				!out.issues.some((i) => i !== "trade_record_only") &&
				out.grossPnlUsdt !== null &&
				out.feesUsdt !== null
			)
				out.netBeforeFundingUsdt = number(out.grossPnlUsdt - out.feesUsdt);
			// An account bill can apply to simultaneous positions. Never allocate it using timestamps alone.
			const proofUid = isEquity ? EQUITY_FUNDING_PREFIX + uid : uid;
			const proof = proofs
				.get(proofUid)
				?.find((r) => r.environment === environment);
			const eligible = isEquity
				? environment === binding &&
					trades.length === rows.length &&
					!equityConflicts.has(uid)
				: !uid.startsWith(EQUITY_FUNDING_PREFIX);
			if (
				eligible &&
				environment &&
				proof &&
				out.netBeforeFundingUsdt !== null
			) {
				const checked = inspectPositionFundingEvidence({
					environment,
					positionUid: proofUid,
					observedAt: nowMs,
					checkpoint: proof,
					proof,
					fills: isEquity
						? equityFundingFills(environment, proofUid, rows, active)
						: fills,
					positions: active,
				});
				if (
					checked.verified &&
					checked.result &&
					near(checked.result.netPnlBeforeFunding, out.netBeforeFundingUsdt)
				)
					out.fundingUsdt = checked.result.fundingFee;
			}
			if (out.fundingUsdt === null) out.issues.push("funding_unverified");
			else out.netPnlUsdt = sum([out.netBeforeFundingUsdt, out.fundingUsdt]);
			result[market].push(out);
		}
		result[market].sort((a, b) => b.closedAt - a.closedAt);
	}
	return result;
}
