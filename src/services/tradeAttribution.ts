import type { Client, Row } from "@libsql/client";
import type { ClosedTradeRow } from "./closedTradeLedger";

export type CryptoChannel =
	| "midterm_4h_ema20"
	| "midterm_4h_keltner"
	| "legacy_midterm"
	| "portfolio_ai"
	| "crypto_quant"
	| "unattributed";

interface PositionEvidence {
	opened_strategy?: unknown;
	intent_note?: unknown;
	source?: unknown;
	risk_profile?: unknown;
	time_horizon?: unknown;
}

interface RestingEvidence {
	owner?: unknown;
	strategy_version?: unknown;
	intent_note?: unknown;
}

type TradeEvidence = Pick<
	ClosedTradeRow,
	| "positionUid"
	| "symbol"
	| "side"
	| "openOrderIds"
	| "closeOrderIds"
	| "riskProfile"
	| "timeHorizon"
	| "environment"
>;

const normalized = (value: unknown) =>
	String(value ?? "")
		.trim()
		.toLowerCase();

function record(value: unknown): Record<string, unknown> {
	try {
		const data = typeof value === "string" ? JSON.parse(value) : value;
		if (data && typeof data === "object" && !Array.isArray(data))
			return data as Record<string, unknown>;
	} catch {
		// Older notes were often plain text.
	}
	return {};
}

function single(evidence: Set<CryptoChannel>): CryptoChannel {
	return evidence.size === 1 ? [...evidence][0] : "unattributed";
}

function profileChannel(profile: unknown, horizon: unknown): CryptoChannel {
	// A short holding period alone cannot prove that multi-quant owned an entry.
	const values = [normalized(profile), normalized(horizon)].filter(Boolean);
	return values.length &&
		values.every((v) => v === "medium_term" || v === "long_term")
		? "legacy_midterm"
		: "unattributed";
}

function strategyEvidence(row: PositionEvidence | Row): Set<CryptoChannel> {
	const note = record(row.intent_note);
	const source = normalized(row.source);
	const evidence = new Set<CryptoChannel>();
	for (const strategy of [
		normalized(row.opened_strategy),
		normalized(record(note.midTermTrend4h).strategy),
	]) {
		if (strategy === "midterm_4h_ema20_gtx") evidence.add("midterm_4h_ema20");
		if (strategy === "midterm_4h_keltner_trail")
			evidence.add("midterm_4h_keltner");
		if (strategy === "portfolio") evidence.add("portfolio_ai");
		if (strategy.startsWith("multi_quant:")) evidence.add("crypto_quant");
		if (strategy === "llm_resting_limit") evidence.add("legacy_midterm");
	}
	if (
		source === "portfolio" ||
		normalized(row.intent_note).startsWith("portfolio:")
	)
		evidence.add("portfolio_ai");
	if (source === "multi_quant" || record(note.multiQuant).strategy)
		evidence.add("crypto_quant");
	if (
		source === "midterm_4h_trend" &&
		![...evidence].some((c) => c.startsWith("midterm_4h_"))
	)
		evidence.add("unattributed");
	return evidence;
}

/** Attribution is for reporting only. It never grants trading or exit authority. */
export function classifyPosition(row: PositionEvidence | Row): CryptoChannel {
	const evidence = strategyEvidence(row);
	return evidence.size
		? single(evidence)
		: profileChannel(row.risk_profile, row.time_horizon);
}

export function classifyRestingOrder(
	row: RestingEvidence | Row,
): CryptoChannel {
	const evidence = strategyEvidence(row);
	const owner = normalized(row.owner);
	const version = normalized(row.strategy_version);
	// Only the EMA20 engine uses GTX. Keltner submits IOC orders directly.
	if (
		owner === "midterm_4h_trend" ||
		version === "midterm_4h_trend:v1" ||
		version === "midterm_4h_ema20_gtx:v1"
	)
		evidence.add("midterm_4h_ema20");
	if (owner === "portfolio" || version.startsWith("portfolio_gtx:"))
		evidence.add("portfolio_ai");
	if (owner === "llm" || version.startsWith("llm_gtx:"))
		evidence.add("legacy_midterm");
	if (!evidence.size && !owner && !version) return "legacy_midterm";
	return single(evidence);
}

/**
 * A close can have many partial fills and its position may already be deleted.
 * Look up opening orders, closing snapshots and portfolio theses in batches. Never
 * join by symbol or time alone, and never multiply rows (or their fees) on joins.
 */
export async function loadTradeAttribution(
	db: Pick<Client, "execute">,
	trades: readonly TradeEvidence[],
	environment?: string,
): Promise<CryptoChannel[]> {
	if (!trades.length) return [];
	const matches = trades.map(() => new Set<CryptoChannel>());
	const scopes = trades.map(() => new Set<string>());
	const ids = new Map<string, number[]>();
	const opens = new Set<string>();
	const closes = new Set<string>();
	const uids = new Set<string>();
	const quantExits = new Set<string>();
	const index = (kind: string, id: string, i: number) => {
		if (!id) return;
		const key = `${kind}:${id}`;
		const indexes = ids.get(key) ?? [];
		indexes.push(i);
		ids.set(key, indexes);
	};
	trades.forEach((trade, i) => {
		if (environment && trade.environment && environment !== trade.environment) {
			matches[i].add("unattributed");
			return;
		}
		if (trade.positionUid) {
			uids.add(trade.positionUid);
			index("uid", trade.positionUid, i);
		}
		for (const id of trade.openOrderIds) {
			opens.add(id);
			index("open", id, i);
		}
		for (const id of trade.closeOrderIds) {
			closes.add(id);
			index("close", id, i);
			if (trade.positionUid && id)
				quantExits.add(`exit:live:${trade.positionUid}:${id}`);
		}
	});

	const attach = (
		kind: "uid" | "open" | "close",
		id: string,
		env: unknown,
		channel: CryptoChannel,
		proof: {
			symbol?: unknown;
			side?: unknown;
			uid?: unknown;
			entryId?: unknown;
			completedOpen?: boolean;
		} = {},
	) => {
		const scope = String(env ?? "");
		const { symbol, side, uid, entryId } = proof;
		const candidates = ids.get(`${kind}:${id}`) ?? [];
		for (const i of candidates) {
			const trade = trades[i];
			const expected = trade.environment || environment;
			if (expected && scope !== expected) continue;
			if (
				kind !== "uid" &&
				(!symbol || normalized(symbol) !== normalized(trade.symbol))
			)
				continue;
			if (side && normalized(side) !== normalized(trade.side)) continue;
			// Compact journals may omit the side. Require an exact UID for closes,
			// or an unambiguous completed open on this symbol and account.
			if (!side && kind === "close" && (!uid || trade.positionUid !== uid))
				continue;
			if (
				!side &&
				kind === "open" &&
				(!proof.completedOpen ||
					!expected ||
					candidates.some(
						(j) =>
							normalized(trades[j].symbol) === normalized(symbol) &&
							(trades[j].environment || environment) === expected &&
							(trades[j].positionUid !== trade.positionUid ||
								trades[j].side !== trade.side),
					))
			)
				continue;
			if (uid && trade.positionUid && String(uid) !== trade.positionUid)
				continue;
			if (
				entryId &&
				trade.openOrderIds.length &&
				!trade.openOrderIds.includes(String(entryId))
			)
				continue;
			matches[i].add(channel);
			scopes[i].add(scope);
		}
	};

	// Older snapshots may not yet have every table or every optional column.
	const columns = async (table: string) =>
		new Set(
			(
				await db.execute({
					sql: "SELECT name FROM pragma_table_info(?)",
					args: [table],
				})
			).rows.map((row) => String(row.name)),
		);

	if (opens.size) {
		const resting = await columns("llm_resting_orders");
		if (
			["order_id", "symbol", "side", "environment"].every((c) => resting.has(c))
		) {
			const fields = ["owner", "strategy_version", "intent_note"].filter((c) =>
				resting.has(c),
			);
			const result = await db.execute({
				sql: `SELECT order_id, symbol, side, environment${fields.map((c) => `, ${c}`).join("")} FROM llm_resting_orders WHERE order_id IN (SELECT value FROM json_each(?))`,
				args: [JSON.stringify([...opens])],
			});
			for (const r of result.rows) {
				const channel = classifyRestingOrder(r);
				// An unmarked legacy row is only a fallback, never a reason to
				// discard an exact placement event or a frozen position snapshot.
				if (channel === "legacy_midterm" && !r.owner && !r.strategy_version)
					continue;
				attach("open", String(r.order_id), r.environment, channel, {
					symbol: r.symbol,
					side: r.side,
				});
			}
		}
		const events = await columns("midterm_trend_events");
		if (
			["status", "symbol", "side", "environment", "details_json"].every((c) =>
				events.has(c),
			)
		) {
			const result = await db.execute({
				sql: `SELECT symbol, side, environment, status,
                CASE WHEN json_valid(details_json) THEN CAST(json_extract(details_json, '$.orderResult.orderId') AS TEXT) END AS order_id
              FROM midterm_trend_events WHERE status IN ('placed','keltner_filled')
                AND order_id IN (SELECT value FROM json_each(?))`,
				args: [JSON.stringify([...opens])],
			});
			for (const r of result.rows)
				attach(
					"open",
					String(r.order_id),
					r.environment,
					r.status === "placed" ? "midterm_4h_ema20" : "midterm_4h_keltner",
					{ symbol: r.symbol, side: r.side },
				);
		}
	}

	if (uids.size) {
		const theses = await columns("ai_position_theses");
		if (theses.has("environment") && theses.has("uid")) {
			const result = await db.execute({
				sql: "SELECT DISTINCT uid, environment FROM ai_position_theses WHERE uid IN (SELECT value FROM json_each(?))",
				args: [JSON.stringify([...uids])],
			});
			for (const r of result.rows)
				attach("uid", String(r.uid), r.environment, "portfolio_ai");
		}
	}

	if (quantExits.size) {
		const events = await columns("quant_events");
		if (["id", "symbol", "status", "payload"].every((c) => events.has(c))) {
			// quantCloseStatement freezes the UID and closing order on every partial
			// or final exit. The event key is indexed and this never scans raw logs.
			const result = await db.execute({
				sql: `SELECT id, symbol, payload FROM quant_events
              WHERE id IN (SELECT value FROM json_each(?)) AND status IN ('reduced','closed')`,
				args: [JSON.stringify([...quantExits])],
			});
			for (const r of result.rows) {
				const payload = record(r.payload);
				const uid = String(payload.positionUid ?? "");
				const order = String(payload.orderId ?? "");
				if (uid && order && r.id === `exit:live:${uid}:${order}`)
					attach(
						"close",
						order,
						record(payload.environment).id,
						"crypto_quant",
						{ symbol: r.symbol, uid },
					);
			}
		}
	}

	if (opens.size || closes.size) {
		const intents = await columns("quant_order_intents");
		if (
			["order_id", "action", "symbol", "environment", "context_json"].every(
				(c) => intents.has(c),
			)
		) {
			const result = await db.execute({
				sql: `SELECT order_id, action, symbol, environment, context_json, ${intents.has("status") ? "status" : "NULL AS status"}
              FROM quant_order_intents
              WHERE order_id IN (SELECT value FROM json_each(?))`,
				args: [JSON.stringify([...new Set([...opens, ...closes])])],
			});
			for (const r of result.rows) {
				if (r.status === "aborted" || r.status === "unfilled") continue;
				const context = record(r.context_json);
				if (r.action === "close") {
					const position = record(context.position);
					if (
						position.symbol &&
						normalized(position.symbol) !== normalized(r.symbol)
					)
						continue;
					for (const channel of strategyEvidence(position))
						attach("close", String(r.order_id), r.environment, channel, {
							symbol: r.symbol,
							side: position.side,
							uid: position.position_uid,
							entryId: position.entry_order_id,
						});
				} else if (r.action === "open") {
					const signal = record(context.signal);
					const plan = record(context.openPlan);
					if (
						signal.symbol &&
						normalized(signal.symbol) !== normalized(r.symbol)
					)
						continue;
					const evidence = strategyEvidence({
						opened_strategy: plan.openedStrategy,
						source: plan.source,
						intent_note: context.intentNote,
					});
					if (signal.strategy) evidence.add("crypto_quant");
					for (const channel of evidence)
						attach("open", String(r.order_id), r.environment, channel, {
							symbol: r.symbol,
							side: signal.side ?? plan.side,
							completedOpen: r.status === "completed",
						});
				}
			}
		}
	}

	return trades.map((trade, i) => {
		if (scopes[i].size > 1) return "unattributed";
		return matches[i].size
			? single(matches[i])
			: profileChannel(trade.riskProfile, trade.timeHorizon);
	});
}
