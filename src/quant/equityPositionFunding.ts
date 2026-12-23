import type { Client, Row } from "@libsql/client";
import type { ExecutionFill } from "../services/executionFills";

export const EQUITY_FUNDING_PREFIX = "equity:";
const sameQuantity = (a: number, b: number) =>
	Number.isFinite(a) &&
	Number.isFinite(b) &&
	Math.abs(a - b) <=
		Math.max(1e-12, 32 * Number.EPSILON * (Math.abs(a) + Math.abs(b)));

/** Rebuild the exact same local fill snapshot for capture, dashboard and ledger.
 * No synthetic rows are ever inserted into the crypto execution ledger. */
export function equityFundingFills(
	environment: string,
	uid: string,
	trades: Row[],
	positions: Row[],
) {
	const position = positions[0];
	const id = uid.slice(EQUITY_FUNDING_PREFIX.length);
	if (
		!uid.startsWith(EQUITY_FUNDING_PREFIX) ||
		!id ||
		!/^binance:(testnet|live):[^:]+$/.test(environment) ||
		positions.length !== 1 ||
		position.position_id !== id ||
		position.status !== "CLOSED" ||
		position.quantity !== 0 ||
		!["long", "short"].includes(String(position.side)) ||
		!/^[A-Z0-9]+_USDT$/.test(String(position.contract)) ||
		position.symbol !== String(position.contract).replace("_", "") ||
		trades.length < 2 ||
		trades.filter((t) => t.type === "open").length !== 1
	)
		return [];
	const metadata = (r: Row) => {
		try {
			const m = JSON.parse(String(r.metadata_json));
			return m?.executionEnvironment === environment &&
				m.executionMode === environment.split(":")[1]
				? m
				: null;
		} catch {
			return null;
		}
	};
	if (!metadata(position)) return [];
	const seen = new Set<string>();
	const rows = [];
	let opened = 0;
	let closed = 0;
	let lastOpen = 0;
	let firstClose = Number.POSITIVE_INFINITY;
	let positionSide: ExecutionFill["positionSide"] | undefined;
	for (const t of trades) {
		const meta = metadata(t);
		if (
			!meta ||
			meta.settlementEvidence === "estimated" ||
			!Array.isArray(meta.fills) ||
			!meta.fills.length ||
			t.uid !== id ||
			t.contract !== position.contract ||
			t.symbol !== position.symbol ||
			t.side !== position.side ||
			(t.type !== "open" && t.type !== "close") ||
			!Number.isFinite(Date.parse(String(t.timestamp))) ||
			!(Number(t.price) > 0) ||
			!(Number(t.quantity) > 0)
		)
			return [];
		const open = t.type === "open";
		const buy = (position.side === "long") === open;
		let quantity = 0;
		for (const f of meta.fills as ExecutionFill[]) {
			if (
				!f ||
				typeof f.id !== "string" ||
				!f.id ||
				seen.has(f.id) ||
				typeof f.orderId !== "string" ||
				!f.orderId ||
				(f.orderId !== t.order_id &&
					(t.order_id || open || meta.reconciledFromExchange !== true)) ||
				f.contract !== t.contract ||
				(f.positionSide !== t.side && f.positionSide !== "net") ||
				(positionSide !== undefined && f.positionSide !== positionSide) ||
				f.side !== (buy ? "buy" : "sell") ||
				!Number.isSafeInteger(f.timestamp) ||
				f.timestamp <= 0 ||
				!Number.isFinite(f.quantity) ||
				f.quantity <= 0 ||
				!Number.isFinite(f.price) ||
				f.price <= 0 ||
				!Number.isFinite(f.fee) ||
				f.feeCurrency !== "USDT" ||
				!Number.isFinite(f.realizedPnl) ||
				(open && f.realizedPnl !== 0)
			)
				return [];
			seen.add(f.id);
			positionSide = f.positionSide;
			quantity += f.quantity;
			if (open) lastOpen = Math.max(lastOpen, f.timestamp);
			else firstClose = Math.min(firstClose, f.timestamp);
			rows.push({
				environment,
				contract: f.contract,
				fill_id: f.id,
				position_uid: uid,
				order_id: f.orderId,
				payload: JSON.stringify(f),
				timestamp: f.timestamp,
				type: t.type,
			});
		}
		if (!sameQuantity(quantity, Number(t.quantity))) return [];
		if (open) opened += quantity;
		else closed += quantity;
	}
	if (lastOpen >= firstClose || !sameQuantity(opened, closed)) return [];
	return rows.sort((a, b) =>
		a.fill_id < b.fill_id ? -1 : a.fill_id > b.fill_id ? 1 : 0,
	);
}

/** Reject duplicate ownership even outside the report window or in the crypto ledger.
 * Only selected positions with a proof (or the single capture candidate) need checking. */
export function equityFundingConflicts(ids: string, hasCrypto = true) {
	const valid = (alias: string) =>
		`CASE WHEN json_valid(${alias}.metadata_json) THEN ${alias}.metadata_json END`;
	return `WITH claimed AS MATERIALIZED (
		SELECT t.position_id,t.contract,json_extract(${valid("t")},'$.executionEnvironment') AS environment,
		       CASE WHEN f.type='object' THEN json_extract(f.value,'$.id') END AS fill_id
		FROM tokenized_stock_contract_trades t, json_each(${valid("t")},'$.fills') f
		WHERE t.position_id IN (${ids}) AND f.type='object'
	)
	SELECT DISTINCT c.position_id FROM tokenized_stock_contract_trades other
	CROSS JOIN json_each(${valid("other")},'$.fills') f
	JOIN claimed c ON c.contract=other.contract AND c.position_id<>other.position_id
	  AND CASE WHEN f.type='object' THEN json_extract(f.value,'$.id') END=c.fill_id
	WHERE other.contract IN (SELECT contract FROM claimed)
	  AND COALESCE(json_extract(${valid("other")},'$.executionEnvironment'),c.environment)=c.environment
	${
		hasCrypto
			? `UNION SELECT c.position_id FROM claimed c JOIN quant_exchange_fills q
		ON q.environment=c.environment AND q.contract=c.contract AND q.fill_id=c.fill_id`
			: ""
	}`;
}

export async function readEquityFundingFills(
	db: Pick<Client, "execute">,
	environment: string,
	uid: string,
) {
	const args = [uid.slice(EQUITY_FUNDING_PREFIX.length)];
	const positions = (
		await db.execute({
			sql: `SELECT position_id,symbol,contract,side,status,quantity,metadata_json
			  FROM tokenized_stock_contract_positions WHERE position_id=? AND EXISTS (
			    SELECT 1 FROM system_config WHERE key='quant:execution_environment'
			      AND CASE WHEN json_valid(value) THEN json_extract(value,'$.id') END=?)`,
			args: [...args, environment],
		})
	).rows;
	const trades = (
		await db.execute({
			sql: "SELECT *, position_id AS uid FROM tokenized_stock_contract_trades WHERE position_id=?",
			args,
		})
	).rows;
	const fills = equityFundingFills(environment, uid, trades, positions);
	if (
		!fills.length ||
		(await db.execute({ sql: equityFundingConflicts("SELECT ?"), args })).rows
			.length
	)
		return [];
	return fills;
}
