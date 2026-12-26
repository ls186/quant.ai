import { additionEvidence } from "./autonomy";
import { portfolioAdditionLedger, validZeroAdditionReceipt, verifyAdditionFills } from "../services/operationalHaltPolicy";
import {nativeExitReceipt} from "../services/nativeExitReceipt";
import type { Client } from "@libsql/client";
import type { IExchangeClient } from "../services/exchangeClient";
import { checkExecutionOwner, quantEnvironment } from "../quant/environment";
import { parseFilledOrder } from "../utils/orderUtils";
import { acquireAdmission, portfolioExitCheck } from "./admission";
import { validateExchangePositions } from "../utils/positionStateUtils";
import { dispatchContext } from "../services/decisionDispatch";
import {
	buildExchangePositionKey,
	createPositionUid,
} from "../utils/positionProfiles";
import { ensureNativeProtection } from "../services/nativeProtection";
import { stampTradeAttribution } from "../services/tradeSourceAttribution";
import { protectiveStopMatches } from "../services/protectiveStopDetails";
import { latchAccountHalt } from "../services/accountSafety";
import { executionAvailable, finishReservation } from "./reservation";
import { adjudicate } from "./planner";
import { computePortfolioFallbackTakeProfit } from "./policy";
import type { PortfolioSnapshot } from "./snapshot";
import { initPortfolio } from "./store";

const pending = ["sending", "uncertain"];
export async function resolvePortfolioOrder(
	db: Client,
	client: IExchangeClient,
	id: string,
) {
	const writer = await acquireAdmission(db, "portfolio_recovery", id);
	try {
		return await reconcile(db, client, id, writer.check);
	} finally {
		await writer.release();
	}
}
async function settleFlat(
	db: Client,
	client: IExchangeClient,
	id: string,
	uid: string,
	orderId: string,
	contract: string,
	side: "long" | "short",
	qty: number,
	startTime: number,
	check: () => Promise<void>,
) {
	const symbol = contract.replace(/_USDT$/, "");
	const trades = (
		await db.execute({
			sql: "SELECT id,type,order_id,quantity FROM trades WHERE position_uid=? AND symbol=? AND side=? AND status='filled'",
			args: [uid, symbol, side],
		})
	).rows;
	const opens = trades.filter((t) => t.type === "open");
	const exits = trades.filter((t) => t.type === "close");
	if (
		opens.length !== 1 ||
		opens[0].order_id !== orderId ||
		!exits.length ||
		trades.length !== exits.length + 1 ||
		new Set(trades.map((t) => t.order_id)).size !== trades.length ||
		trades.some((t) => !t.order_id || !(Number(t.quantity) > 0)) ||
		Math.abs(Number(opens[0].quantity) - qty) > 1e-9 ||
		Math.abs(exits.reduce((n, t) => n + Number(t.quantity), 0) - qty) > 1e-9
	)
		throw Error("flat_trade_conflict");

	const fillIds = new Set<string>();
	const fees = new Map<string, number>();
	for (const trade of trades) {
		const expected = {
			id: String(trade.order_id),
			quantity: Number(trade.quantity),
		};
		const buy = (trade.type === "open") === (side === "long");
		const fills = (
			await client.getExecutionFills(contract, {
				startTime,
				endTime: Date.now() + 5000,
				expectedOrder: expected,
			})
		).filter((f) => f.orderId === expected.id);
		if (
			!fills.length ||
			Math.abs(fills.reduce((n, f) => n + f.quantity, 0) - expected.quantity) >
				1e-9
		)
			throw Error("flat_fill_quantity");
		for (const f of fills) {
			if (
				!f.id ||
				fillIds.has(f.id) ||
				f.contract !== contract ||
				f.positionSide !== side ||
				f.side !== (buy ? "buy" : "sell") ||
				!Number.isFinite(f.quantity) ||
				f.quantity <= 0 ||
				!Number.isFinite(f.price) ||
				f.price <= 0 ||
				!Number.isFinite(f.fee) ||
				f.feeCurrency !== "USDT"
			)
				throw Error("flat_fill_conflict");
			fillIds.add(f.id);
			fees.set(expected.id,(fees.get(expected.id) ?? 0) + f.fee);
		}
	}
	const orders = await client.getPendingOrderRisk();
	const fresh = await client.getPositions(2, { forceRefresh: true });
	validateExchangePositions(fresh);
	if (
		orders.some(
			(o) => o.contract === contract || o.contract === symbol + "USDT",
		) ||
		fresh.some(
			(p) => Number(p.size) !== 0 && (!p.contract || p.contract === contract),
		) ||
		(
			await db.execute({
				sql: "SELECT 1 FROM positions WHERE symbol=? AND ABS(quantity)>0",
				args: [symbol],
			})
		).rows.length
	)
		throw Error("flat_inventory_conflict");
	await check();
	// Protection failure may have closed the position before normal settlement.
	// Replace provisional costs only after all fills and the flat book agree.
	const entryFee = fees.get(orderId)!;
	const tx = await db.transaction("write");
	try {
		for (const trade of trades) {
			const fee = trade.type === "open" ? entryFee :
				fees.get(String(trade.order_id))! + entryFee * Number(trade.quantity) / qty;
			const updated = await tx.execute({
				sql: `UPDATE trades SET pnl=CASE WHEN type='close' THEN pnl+(fee-?) ELSE pnl END,fee=?
					WHERE id=? AND position_uid=? AND order_id=? AND type=? AND quantity=? AND status='filled'`,
				args: [fee,fee,trade.id,uid,trade.order_id,trade.type,trade.quantity],
			});
			if (updated.rowsAffected !== 1) throw Error("flat_trade_changed");
		}
		await tx.commit();
	} finally { tx.close(); }
	// Retain the account halt and stop journal. Only the entry risk is reconciled here.
	return finishReservation(db, id, pending, "released", "closed_after_fill", {
		uid,
		orderId,
		quantity: qty,
		fee: entryFee,
		closeOrders: exits.map((t) => t.order_id),
		fillIds: [...fillIds],
	});
}
async function reconcile(
	db: Client,
	client: IExchangeClient,
	id: string,
	check: () => Promise<void>,
) {
	const env = quantEnvironment();
	if (!executionAvailable()) throw Error("testnet_only");
	const row = (
		await db.execute({
			sql: `SELECT r.*,c.snapshot,c.proposal,a.receipt FROM account_risk_reservations r
 JOIN ai_portfolio_cycles c ON c.id=r.cycle_id AND c.environment=r.environment
 JOIN ai_portfolio_actions a ON a.intent_id=r.id AND a.cycle_id=c.id AND a.action='select'
 WHERE r.id=? AND r.environment=? AND r.owner='ai' AND a.status=r.status AND c.status=r.status`,
			args: [id, env.id],
		})
	).rows[0];
	if (!row || !pending.includes(String(row.status))) return false;
	const s = JSON.parse(String(row.snapshot)) as PortfolioSnapshot;
	const v = adjudicate(s, JSON.parse(String(row.proposal)), s.asOf);
	if (!v.entry || s.environment !== env.id || s.snapshotId !== row.cycle_id)
		throw Error("recovery_binding");
	const q = v.entry.candidate.quote;
	const request = JSON.parse(String(row.receipt));
	const contract = q.symbol + "_USDT";
	const raw = await client.getOrderByClientId(id, contract);
	if (
		!raw ||
		!raw.id ||
		raw.clientOrderId !== id ||
		raw.contract !== contract ||
		raw.positionSide !== q.side ||
		raw.reduceOnly ||
		raw.closePosition ||
		raw.orderType !== "limit" ||
		Number(raw.size) !== request.size ||
		Number(raw.price) !== request.price ||
		Math.abs(request.size) > v.entry.sizing.quantity ||
		(q.side === "long" ? request.size <= 0 : request.size >= 0) ||
		raw.filled == null
	)
		throw Error("unverified_receipt");
	const parsed = parseFilledOrder(raw);
	const orderId = String(raw.id);
	if (
		!parsed.isTerminal ||
		!Number.isFinite(Number(raw.filled)) ||
		String(raw.filled).trim() === "" ||
		Number(raw.filled) < 0 ||
		Number(raw.filled) !== parsed.filledSize ||
		parsed.filledSize > Math.abs(request.size)
	)
		return false;
	if (parsed.filledSize === 0) {
		if (!["cancelled", "expired", "rejected"].includes(parsed.status))
			return false;
		await db.execute({
			sql: "UPDATE position_action_intents SET status='failed' WHERE intent_id=? AND status IN ('uncertain','pending')",
			args: [request.intent],
		});
		return finishReservation(db, id, pending, "released", "unfilled", {
			orderId,
			quantity: 0,
		});
	}
	const qty = parsed.filledSize;
	const positions = await client.getPositions(2, { forceRefresh: true });
	validateExchangePositions(positions);
	const uid = createPositionUid({ ...q, riskProfile: "medium_term", orderId });
	const flat = () =>
		settleFlat(
			db,
			client,
			id,
			uid,
			orderId,
			contract,
			q.side,
			qty,
			s.asOf - 60000,
			check,
		);
	const matching = positions.filter(
		(p) => p.contract === contract && Number(p.size) !== 0,
	);
	if (!matching.length) return flat();
	if (
		matching.length !== 1 ||
		!Number.isFinite(Number(matching[0].size)) ||
		Math.abs(Math.abs(Number(matching[0].size)) - qty) > 1e-9 ||
		(String(matching[0].positionSide || "").toLowerCase() ||
			(Number(matching[0].size) < 0 ? "short" : "long")) !== q.side
	)
		throw Error("recovery_inventory");
	const fills = (
		await client.getExecutionFills(contract, {
			startTime: s.asOf - 60000,
			endTime: Date.now() + 5000,
			expectedOrder: { id: orderId, quantity: qty },
		})
	).filter((f) => f.orderId === orderId);
	if (
		!fills.length ||
		new Set(fills.map((f) => f.id)).size !== fills.length ||
		fills.some(
			(f) =>
				f.contract !== contract ||
				f.positionSide !== q.side ||
				f.side !== (q.side === "long" ? "buy" : "sell") ||
				f.feeCurrency !== "USDT" ||
				!Number.isFinite(f.fee) ||
				!f.id ||
				!Number.isFinite(f.price) ||
				!Number.isFinite(f.quantity) ||
				!(f.price > 0) ||
				!(f.quantity > 0),
		) ||
		Math.abs(fills.reduce((n, f) => n + f.quantity, 0) - qty) > 1e-9
	)
		throw Error("recovery_fills");
	const price = fills.reduce((n, f) => n + f.price * f.quantity, 0) / qty;
	const fee = fills.reduce((n, f) => n + f.fee, 0);
	if (
		!Number.isFinite(price) ||
		price <= 0 ||
		(q.side === "long"
			? price > request.price + 1e-8 || price <= q.stop
			: price < request.price - 1e-8 || price >= q.stop)
	)
		throw Error("fill_outside_plan");
	const timestamp = new Date(
		Math.min(...fills.map((f) => f.timestamp)),
	).toISOString();
	await check();
	const tx = await db.transaction("write");
	try {
		const p = (
			await tx.execute({
				sql: "SELECT * FROM positions WHERE position_uid=? OR (symbol=? AND ABS(quantity)>0)",
				args: [uid, q.symbol],
			})
		).rows;
		if (
			p.length > 1 ||
			(p.length &&
				!(
					p[0].position_uid === uid &&
					String(p[0].entry_order_id) === orderId &&
					p[0].side === q.side &&
					p[0].source === "llm" &&
					Math.abs(Number(p[0].quantity) - qty) < 1e-9
				))
		)
			throw Error("recovery_conflict");
		if (!p.length) {
			const fallbackTakeProfit =
				computePortfolioFallbackTakeProfit(q.side, price, q.stop) ?? null;
			await tx.execute({
				sql: `INSERT INTO positions(position_uid,exchange,exchange_position_key,symbol,side,quantity,entry_price,current_price,
   liquidation_price,unrealized_pnl,leverage,profit_target,stop_loss,entry_order_id,opened_at,risk_profile,time_horizon,source,opened_strategy,intent_note)
   VALUES(?,?,?,?,?,?,?,?,0,0,?,?,?,?,?,'medium_term','medium_term','llm','portfolio',?)`,
				args: [
					uid,
					env.exchange,
					buildExchangePositionKey({
						exchange: env.exchange,
						symbol: q.symbol,
						side: q.side,
					}),
					q.symbol,
					q.side,
					qty,
					price,
					price,
					request.leverage,
					fallbackTakeProfit,
					q.stop,
					orderId,
					timestamp,
					"portfolio:" + id,
				],
			});
		}
		const existing = (
			await tx.execute({
				sql: "SELECT id,position_uid,side,quantity,status FROM trades WHERE symbol=? AND order_id=? AND type='open'",
				args: [q.symbol, orderId],
			})
		).rows;
		if (
			existing.length > 1 ||
			(existing.length &&
				(existing[0].position_uid !== uid || existing[0].side !== q.side ||
					existing[0].status !== "filled" ||
					Math.abs(Number(existing[0].quantity) - qty) > 1e-9))
		)
			throw Error("recovery_trade_conflict");
		if (!existing.length)
			await tx.execute({
				sql: `INSERT INTO trades(order_id,symbol,position_uid,side,type,price,quantity,leverage,fee,timestamp,status)
    VALUES(?,?,?,?,'open',?,?,?,?,?,'filled')`,
				args: [
					orderId,
					q.symbol,
					uid,
					q.side,
					price,
					qty,
					request.leverage,
					fee,
					timestamp,
				],
			});
		else {
			// The trade tool writes a provisional taker estimate. The verified
			// fills above are authoritative, including zero fees and rebates.
			await tx.execute({
				sql: "UPDATE trades SET fee=? WHERE id=? AND position_uid=? AND order_id=?",
				args: [fee, existing[0].id, uid, orderId],
			});
		}
		await stampTradeAttribution(tx, {
			orderId,
			positionUid: uid,
			type: "open",
			orderSource: "llm",
			openedStrategy: "portfolio",
		});
		const thesis = {
			id: v.entry.candidate.id,
			exitPermission: s.exitPermission,
			evidence: v.plan.evidenceIds,
			nextReview: v.plan.nextReviewRuleId,
			invalidation: "hourly_close_crosses_stop",
			invalidAt: q.stop,
			expires: s.asOf + 86400000,
			reason: v.plan.choices.find((c) => c.action === "select")?.reasonCode,
		};
		await tx.execute({
			sql: "INSERT INTO ai_position_theses VALUES(?,?,1,?,?,?) ON CONFLICT DO NOTHING",
			args: [env.id, uid, s.snapshotId, JSON.stringify(thesis), Date.now()],
		});
		await tx.execute({
			sql: "UPDATE position_action_intents SET status='committed',order_id=? WHERE intent_id=?",
			args: [orderId, request.intent],
		});
		await tx.commit();
	} catch (e) {
		await tx.rollback();
		throw e;
	} finally {
		tx.close();
	}
	const verifiedStop = async () => {
		// Maintenance covers the entire account. A failure on another contract
		// must not cause liquidation of a position whose own stop is verified.
		await ensureNativeProtection(db, client).catch(() => undefined);
		const native = (
			await db.execute({
				sql: "SELECT order_id FROM native_protection_intents WHERE environment=? AND contract=? AND side=? AND status='verified' ORDER BY updated_at DESC LIMIT 1",
				args: [env.id, contract, q.side],
			})
		).rows[0];
		const stop =
			native?.order_id && client.getProtectiveStop
				? await client.getProtectiveStop(contract, String(native.order_id))
				: null;
		if (
			!stop ||
			stop.id !== native?.order_id ||
			!protectiveStopMatches(stop, { contract, side: q.side, price: q.stop })
		)
			throw Error("recovery_protection");
		return stop;
	};
	let stop;
	try {
		stop = await verifiedStop();
	} catch {
		await latchAccountHalt(db, "native_stop_failed:" + q.symbol, true);
		const guard = async () => {
			await check();
			if (!executionAvailable() || quantEnvironment().id !== env.id)
				throw Error("scope_changed");
			const fresh = await client.getPositions(2, { forceRefresh: true });
			validateExchangePositions(fresh);
			const legs = fresh.filter(
				(p) => p.contract === contract && Number(p.size) !== 0,
			);
			if (
				legs.length !== 1 ||
				String(legs[0].positionSide).toLowerCase() !== q.side ||
				Math.abs(Math.abs(Number(legs[0].size)) - qty) > 1e-9
			)
				throw Error("emergency_inventory");
		};
		await guard();
		const { closeUnprotectedPortfolio } = await import(
			"../tools/trading/tradeExecution"
		);
		// Emergency risk reduction has its own ownership guard, independent of the expired AI lease.
		await dispatchContext.exit(() =>
			portfolioExitCheck.run(guard, () =>
				closeUnprotectedPortfolio(id, uid, orderId, qty),
			),
		);
		return flat();
	}
	return finishReservation(db, id, pending, "settled", "protected", {
		uid,
		orderId,
		quantity: qty,
		fee,
		price,
		stopId: stop.id,
		stopPrice: stop.triggerPrice,
		protectionGapMs: stop.createdAt && stop.createdAt >= Date.parse(timestamp)
			? stop.createdAt - Date.parse(timestamp) : null,
		fillIds: fills.map((f) => f.id),
	});
}

// Reconcile without resubmission, including after switching back to the legacy runtime.
export async function recoverPortfolio(db: Client, client: IExchangeClient) {
	if (!executionAvailable()) return;
	const exists = (
		await db.execute(
			"SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_risk_reservations'",
		)
	).rows.length;
	if (!exists) return;
	await initPortfolio(db);
	const env = quantEnvironment().id;
	const now = Date.now();
	await db.batch([{
		sql: "UPDATE ai_portfolio_cycles SET status=CASE WHEN status='reviewing' THEN 'check_required' ELSE 'expired' END,reason='interrupted',updated=? WHERE environment=? AND status IN ('planning','validated','reviewing') AND expires<?",
		args: [now, env, now - 120000],
	},{
		// A select without a reservation never acquired permission to send.
		// Preserve its original cycle failure time and reason on legacy ledgers.
		sql: `UPDATE ai_portfolio_actions AS a SET
			status=CASE WHEN a.status='submitting' THEN 'check_required'
				WHEN c.status='expired' THEN 'expired' ELSE 'rejected' END, updated=c.updated
			FROM ai_portfolio_cycles c
			WHERE c.id=a.cycle_id AND c.environment=? AND c.mode='execute'
				AND c.status IN ('rejected','expired','check_required') AND a.intent_id IS NULL
				AND a.receipt IS NULL AND a.action IN ('select','cancel','reprice','reduce','close')
				AND ((a.status='validated' AND (a.action='select' OR c.status='expired'))
					OR (a.status='submitting' AND c.status='check_required'))
				AND NOT EXISTS (SELECT 1 FROM account_risk_reservations r WHERE r.cycle_id=c.id)`,
		args: [env],
	}], "write");
	const hasResting = (await db.execute("PRAGMA table_info(llm_resting_orders)")).rows
		.some(row => row.name === "decision_id");
	const rows = (
		await db.execute({
			sql: `SELECT r.id,r.status,c.expires FROM account_risk_reservations r JOIN ai_portfolio_cycles c ON c.id=r.cycle_id
 WHERE r.environment=? AND r.owner='ai' AND r.status IN ('reserved','sending','uncertain')
 AND NOT EXISTS(SELECT 1 FROM system_config WHERE key=? AND json_extract(value,'$.until')>?)`,
			args: [env, "entry-writer:" + env, Date.now()],
		})
	).rows;
	for (const row of rows) {
		const id = String(row.id);
		if (row.status === "reserved") {
			// GTX can crash between the adapter call and its first acknowledgement.
			// Its journal (and syncLlmRestingOrders) owns recovery, even after expiry.
			if (hasResting && (await db.execute({
				sql: "SELECT 1 FROM llm_resting_orders WHERE id=? AND environment=? AND owner='portfolio'",
				args: [id,env],
			})).rows.length) continue;
			if (Number(row.expires) <= Date.now())
				await finishReservation(
					db,
					id,
					["reserved"],
					"released",
					"expired_before_send",
				);
			continue;
		}
		try {
			if (await resolvePortfolioOrder(db, client, id)) continue;
		} catch (e) {
			if (String(e).includes("risk_writer_busy")) continue;
		}
		if (
			!(await finishReservation(
				db,
				id,
				pending,
				"uncertain",
				"pending_reconciliation",
			))
		)
			continue;
		await latchAccountHalt(db, "portfolio_uncertain:" + id);
	}
	if (hasResting) await db.batch([{
		sql: `UPDATE ai_portfolio_actions AS a SET status=r.status, updated=?
			FROM llm_resting_orders r JOIN ai_portfolio_cycles c ON c.environment=r.environment
			WHERE c.id=a.cycle_id AND c.environment=? AND c.status='check_required'
				AND a.status='check_required' AND a.action IN ('cancel','reprice')
				AND a.target='order:'||r.id AND r.owner='portfolio'
				AND r.status IN ('filled','partially_filled','cancelled','expired','failed')`,
		args:[Date.now(),env],
	},{
		sql: `UPDATE ai_portfolio_cycles AS c SET status='reviewed',updated=?
			WHERE environment=? AND status='check_required'
			AND EXISTS(SELECT 1 FROM ai_portfolio_actions a WHERE a.cycle_id=c.id
				AND a.action IN ('cancel','reprice') AND a.status IN ('filled','partially_filled','cancelled','expired','failed'))
			AND NOT EXISTS(SELECT 1 FROM ai_portfolio_actions a WHERE a.cycle_id=c.id
				AND a.status IN ('check_required','submitting','uncertain','sending','reserved'))`,
		args:[Date.now(),env],
	}], "write");
	await reconcilePendingPortfolioExits(db, client, env);
}

/**
 * Reconcile portfolio exit actions stuck in `check_required` (e.g. transient protection
 * sync or readBook failure right after a filled close/reduce) so verified exits settle
 * and `portfolio_exit:<uid>` halts can clear via reconciled halt recovery.
 */
export async function reconcilePendingPortfolioExits(
	db: Client,
	client: IExchangeClient,
	env = quantEnvironment().id,
) {
	const tables = new Set(
		(await db.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map((r) => String(r.name)),
	);
	if (!tables.has("ai_portfolio_actions") || !tables.has("ai_portfolio_cycles")) return;
	const pendingExits = (await db.execute({
		sql: `SELECT a.cycle_id,a.target,a.receipt,a.intent_id,a.status,a.action
		      FROM ai_portfolio_actions a JOIN ai_portfolio_cycles c ON c.id=a.cycle_id
		      WHERE c.environment=? AND a.target LIKE 'position:%' AND a.action IN ('close','reduce','add','tighten_stop')
		      AND c.status='check_required' AND a.status IN ('submitting','check_required')`,
		args:[env],
	})).rows;
	if (!pendingExits.length) return;
	const { readBook } = await import("./capture");
	const { defaults } = await import("./policy");
	for (const row of pendingExits) {
		if (row.action === "tighten_stop") {
			await reconcileTightenStopReceipt(db, env, row, async uid => {
				await ensureNativeProtection(db, client);
				const book = await readBook(db, client, env, defaults, Date.now());
				if (book.blocks.includes("inventory_mismatch")) return;
				return book.holdings.find(h => h.uid === uid && h.protected);
			}).catch(() => { /* Retain pending until native stop matches. */ });
			continue;
		}
		if (row.action === "add") {
			await reconcileAdditionReceipt(db, client, env, row, async uid => {
				const book = await readBook(db, client, env, defaults, Date.now());
				if (book.blocks.includes("inventory_mismatch")) return;
				return book.holdings.find(h => h.uid === uid && h.protected);
			}).catch(() => { /* Leave the action pending until the journal and protection agree. */ });
			continue;
		}
		await reconcileExitReceipt(db, env, row, async uid => {
			await ensureNativeProtection(db, client);
			const book = await readBook(db, client, env, defaults, Date.now());
			const remaining = book.holdings.find(h => h.uid === uid);
			return !book.blocks.includes("inventory_mismatch") && (!remaining || remaining.protected);
		}).catch(() => { /* Retain the unresolved action on a transient exchange read failure. */ });
	}
}

// Recovery only reads a specific journal intent and its own trade. Never infer ownership
// from a change in position size or a nearby trade, and never submit another order.
export async function reconcileExitReceipt(
	db: Client, env: string, row: Record<string,unknown>, protectedBook: (uid:string)=>Promise<boolean>,
) {
	const target = String(row.target);
	const uid = target.slice("position:".length);
	const cycle = String(row.cycle_id);
	if (!uid || !target.startsWith("position:")) return;
	const receipt = JSON.parse(String(row.receipt || "{}"));
	const intentId = row.intent_id ? String(row.intent_id) : (typeof receipt.intentId === "string" && receipt.intentId ? receipt.intentId : "");
	let orderId = String(receipt.orderId || "");
	let symbol = "";
  let native: Awaited<ReturnType<typeof nativeExitReceipt>>;
	if (intentId) {
		const intent = (await db.execute({
			sql: `SELECT status,order_id,symbol FROM quant_order_intents
			      WHERE client_order_id=? AND environment=? AND action='close'
			      AND json_extract(context_json,'$.position.position_uid')=?`,
			args:[intentId,env,uid],
		})).rows[0];
		if (!intent || (orderId && orderId !== String(intent.order_id))) return;
		if(intent.status==="unfilled" && !intent.order_id){
      native=await nativeExitReceipt(db,env,intentId,String(intent.symbol),uid);
    }
    if (!native && (intent.status === "unfilled" || intent.status === "aborted")) {
			if (Number(receipt.quantity)>0) return;
			const now = Date.now();
			await db.batch([{
				sql: "UPDATE ai_portfolio_actions SET status='rejected',updated=? WHERE cycle_id=? AND target=? AND status=? AND intent_id IS ?",
				args:[now,cycle,target,String(row.status),row.intent_id == null ? null : String(row.intent_id)],
			},{
				sql: `UPDATE ai_portfolio_cycles SET status='failed',updated=?
				      WHERE id=? AND environment=? AND status='check_required' AND changes()=1
				      AND NOT EXISTS (SELECT 1 FROM ai_portfolio_actions WHERE cycle_id=?
				          AND status IN ('submitting','check_required','uncertain'))`,
				args:[now,cycle,env,cycle],
			}], "write");
			return;
		}
		if (!native && intent.status !== "completed") return;
    orderId = String(native?.orderId || intent.order_id || "");
		symbol = String(intent.symbol);
	} else if (!(Number(receipt.quantity)>0)) return;
	if (!orderId) return;
	const trades = (await db.execute({
		sql: "SELECT symbol,quantity,price,fee,pnl FROM trades WHERE position_uid=? AND order_id=? AND type='close' AND status='filled'",
		args:[uid,orderId],
	})).rows;
	const trade = trades[0];
	if (trades.length !== 1 || (symbol && symbol !== trade.symbol)) return;
	const quantity = Number(trade.quantity);
	if (!Number.isFinite(quantity) || quantity <= 0 || (receipt.quantity != null && !(native && receipt.quantity===0) &&
		(!Number.isFinite(Number(receipt.quantity)) || Math.abs(Number(receipt.quantity)-quantity)>quantity*1e-8))) return;
	if (!await protectedBook(uid)) return;
	const evidence = JSON.stringify({
		...receipt,
		...native,
		reasonCode: native || receipt.reasonCode === "receipt_pending" ? undefined : receipt.reasonCode,
		orderId,
		quantity,
		price: trade.price,
		fee: trade.fee,
		pnl: trade.pnl,
	});
	await settleVerifiedAction(db,env,row,evidence);
}

async function reconcileTightenStopReceipt(
	db:Client, env:string, row:Record<string,unknown>,
	protectedHolding:(uid:string)=>Promise<Pick<import("./snapshot").Holding,"symbol"|"side"|"stop">|undefined>,
) {
	const uid=String(row.target).slice("position:".length);
	const receipt=JSON.parse(String(row.receipt || "{}"));
	const targetStop=Number(receipt.newStop ?? receipt.targetStop);
	if (!uid || !(targetStop>0)) return;
	const holding=await protectedHolding(uid);
	if (!holding || !(holding.stop && holding.stop>0)) return;
	const satisfied=holding.side==="long"
		? holding.stop >= targetStop - 1e-8
		: holding.stop <= targetStop + 1e-8;
	if (!satisfied) return;
	await settleVerifiedAction(db,env,row,JSON.stringify({
		...receipt,
		stopPrice:holding.stop,
		reasonCode:undefined,
	}));
}

async function reconcileAdditionReceipt(
	db:Client, client:IExchangeClient, env:string, row:Record<string,unknown>,
	protectedHolding:(uid:string)=>Promise<Pick<import("./snapshot").Holding,"symbol"|"side"|"stop">|undefined>,
) {
	const uid=String(row.target).slice("position:".length);
	const receipt=JSON.parse(String(row.receipt || "{}"));
	const intentId=String(row.intent_id || receipt.intentId || "");
	if (!uid || !intentId || (receipt.intentId && receipt.intentId!==intentId)) return;
	const result=await additionEvidence(db,env,uid,intentId);
	const environment=quantEnvironment();
	if (environment.id!==env || row.intent_id!==intentId || !result || !result.orderId ||
		(result.status!=="unfilled" && result.status!=="completed")) return;
	const zero=result.status==="unfilled";
	const target={symbol:String(result.symbol),clientOrderId:intentId};
	const readProof=async (reader: Pick<Client,"execute">) => {
		const proof=await portfolioAdditionLedger(reader,target,environment,uid,zero?"unfilled":"completed");
		const {rows}=await reader.execute({
			sql:`SELECT a.*,c.status AS cycle_status,c.updated AS cycle_updated,c.environment
				FROM ai_portfolio_actions a JOIN ai_portfolio_cycles c ON c.id=a.cycle_id WHERE a.intent_id=?`,
			args:[intentId],
		});
		const action=rows[0];
		if (rows.length!==1 || action.environment!==env || action.cycle_status!=="check_required" ||
			action.action!=="add" || action.cycle_id!==row.cycle_id || action.target!==row.target ||
			action.status!==row.status || action.receipt!==row.receipt || proof.ledger.order.order_id!==result.orderId)
			throw Error("组合加仓待核动作归属或状态变化");
		const config=(await reader.execute({sql:`SELECT key,value FROM system_config WHERE key IN
			('safety:account_halt','safety:execution_environment','quant:execution_environment',?) ORDER BY key`,
			args:[`safety:native_stop:${proof.ledger.final.contract}:${proof.plan.pool.side}`]})).rows;
		const stops=(await reader.execute({
			sql:`SELECT client_id,order_id,price,status,updated_at FROM native_protection_intents
				WHERE environment=? AND contract=? AND side=? AND status<>'closed' ORDER BY client_id`,
			args:[env,proof.ledger.final.contract,proof.plan.pool.side],
		})).rows;
		if (!stops.length || stops.some(stop=>stop.status!=="verified")) throw Error("组合加仓保护单尚未核实");
		// Equal snapshots can both be unbound. Require an existing owner before
		// exchange reads and again in the settlement transaction, without binding.
		if (!await checkExecutionOwner(reader,env)) throw Error("组合加仓执行库绑定丢失，保留待核");
		return {proof,action,config,stops};
	};
	const before=await readProof(db);
	const {proof}=before;
	const orderId=proof.ledger.final.orderId;
	if (zero) {
		if (!validZeroAdditionReceipt(receipt,intentId,orderId)) return;
	} else {
		const fill=result.fill;
		if (!fill || (receipt.orderId!=null && receipt.orderId!==orderId) ||
			(receipt.state!=null && receipt.state!=="filled") || receipt.reasonCode==="unfilled" ||
			(["price","fee","quantity"] as const).some(key =>
				fill[key]!==proof.trade[key] || (receipt[key]!=null && receipt[key]!==proof.trade[key]))) return;
	}
	const protectionCheckedAt=Date.now();
	const holding=await protectedHolding(uid);
	if (!holding || holding.symbol!==target.symbol || holding.side!==proof.plan.pool.side ||
		!holding.stop || !Number.isFinite(holding.stop) || holding.stop<=0 ||
		(!zero && (holding.side==="long" ? holding.stop<proof.stop : holding.stop>proof.stop))) return;
	await verifyAdditionFills(client,proof);
	const evidence=zero
		? {intentId,orderId,state:"unfilled",quantity:0,reasonCode:"unfilled",protectionCheckedAt,stopPrice:holding.stop}
		: {...receipt,...result.fill,intentId,stopPrice:holding.stop,protectionCheckedAt,reasonCode:undefined};
	if (zero && !validZeroAdditionReceipt(evidence,intentId,orderId,{
		since:Date.parse(String(proof.ledger.order.updated_at)),updated:Date.now(),
	})) return;
	// Exchange reads run outside the write lock. Revalidate the exact local
	// evidence under that lock before either the action or its cycle can finish.
	const tx=await db.transaction("write");
	try {
		const after=await readProof(tx);
		if (env!==quantEnvironment().id || JSON.stringify(before)!==JSON.stringify(after))
			throw Error("组合加仓复核期间账本或保护凭据变化");
		await tx.batch(verifiedActionStatements(env,row,JSON.stringify(evidence),zero));
		await tx.commit();
	} finally {
		tx.close();
	}
}

async function settleVerifiedAction(db:Client,env:string,row:Record<string,unknown>,evidence:string) {
	await db.batch(verifiedActionStatements(env,row,evidence,false),"write");
}

function verifiedActionStatements(env:string,row:Record<string,unknown>,evidence:string,unfilled:boolean) {
	const cycle=String(row.cycle_id),target=String(row.target);
	const now=Date.now();
	return [{
		sql: `UPDATE ai_portfolio_actions SET status=?,receipt=?,updated=?
		      WHERE cycle_id=? AND target=? AND status=? AND intent_id IS ? AND receipt IS ?`,
		args:[unfilled?"rejected":"settled",evidence,now,cycle,target,String(row.status),row.intent_id == null ? null : String(row.intent_id),
			row.receipt == null ? null : String(row.receipt)],
	},{
		sql: `UPDATE ai_portfolio_cycles SET status=?,updated=?
		      WHERE id=? AND environment=? AND status='check_required' AND changes()=1
		      AND NOT EXISTS (SELECT 1 FROM ai_portfolio_actions WHERE cycle_id=?
		          AND (status IN ('submitting','check_required','uncertain') OR (?=0 AND status IN ('rejected','failed'))))`,
		args:[unfilled?"failed":"reviewed",now,cycle,env,cycle,Number(unfilled)],
	}];
}
