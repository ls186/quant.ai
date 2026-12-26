import { stampTradeAttribution } from "../services/tradeSourceAttribution";
import type { Client } from "@libsql/client";
import type { IExchangeClient } from "../services/exchangeClient";
import { writeTightenedSoftStopNote } from "./softStop";
import { findPositionCycleOwner } from "../scanner/utils/positionCycleOwnership";
import { assertQuantEnvironment } from "./environment";
import { isMultiQuantPosition } from "./executionContext";
import type {
	QuantOrderContext,
	QuantOrderIntent,
	QuantOrderRequest,
} from "./orderJournal";
import { proveOpeningFills } from "./openFillProof";
import { provePositionPoolEntry } from "./positionPoolEntry";
import { settleFullPoolExternalClose } from "./fullPoolExternalClose";
import { getAccountHalt, latchAccountHalt } from "../services/accountSafety";
import { ensureNativeProtectionForLeg } from "../services/nativeProtection";
import { latchLegReduction } from "../services/nativeProtectionReduction";
import { nativeProtectionPrefix } from "../services/nativeProtectionJournal";
import { updateQuantOrder } from "./orderJournal";
import { createLogger } from "../utils/loggerUtils";
import {
	assertPoolMembersUnchanged,
	checkedPoolFills,
	newPoolFills,
	poolNear,
	poolPositions,
	poolExchangeState,
	validatePositionPoolSnapshot,
	type PositionPoolSnapshot,
} from "./positionPoolProof";

const logger = createLogger({ name: "position-addition", level: "info" });


export interface PositionAdditionPlan {
	manualRequestKey?: string;
	version: 1;
	pool: PositionPoolSnapshot;
	expiresAt: number;
	maxMargin: number;
	persistLayer: boolean;
	reason: string;
	/** Optional monotonic stop-loss tightening applied atomically when the addition settles. */
	tightenStopLoss?: number;
}

/** An addition retains the original logical identity; it cannot masquerade as a new quant entry. */
export function validatePositionAddition(
	context: QuantOrderContext,
	request: QuantOrderRequest,
	environment: string,
	symbol: string,
) {
	const plan = context.positionAddition,
		position = context.position;
	if (!plan || !position) throw new Error("加仓缺少冻结仓位或成本凭据");
	validatePositionPoolSnapshot(plan.pool);
	const member = plan.pool.members.find(
		(row) => row.positionUid === position.position_uid,
	);
	if (
		plan.version !== 1 ||
		plan.pool.environment.id !== environment ||
		plan.pool.symbol !== symbol ||
		!member ||
		position.symbol !== symbol ||
		position.side !== plan.pool.side ||
		position.exchange !== plan.pool.environment.exchange ||
		position.entry_order_id !== member.entryOrderId ||
		position.risk_profile !== member.riskProfile ||
		position.time_horizon !== member.timeHorizon ||
		!poolNear(Number(position.quantity), member.quantity) ||
		!poolNear(Number(position.entry_price), member.entryPrice) ||
		!poolNear(Number(position.leverage), member.leverage) ||
		isMultiQuantPosition(position.intent_note) ||
		String(position.opened_strategy || "").startsWith("multi_quant:") ||
		!Number.isSafeInteger(plan.expiresAt) ||
		plan.expiresAt <= plan.pool.observedAt ||
		!Number.isFinite(plan.maxMargin) ||
		plan.maxMargin <= 0 ||
		typeof plan.persistLayer !== "boolean" ||
		typeof plan.reason !== "string" ||
		!Number.isSafeInteger(Number(position.pyramid_layer_index ?? 0)) ||
		Number(position.pyramid_layer_index ?? 0) < 0 ||
		request.contract !== `${symbol}_USDT` ||
		!Number.isFinite(request.size) ||
		Math.sign(request.size) !== (plan.pool.side === "long" ? 1 : -1) ||
		request.reduceOnly === true ||
		context.signal ||
		context.positionPool ||
		context.emergencyPool ||
		context.externalObservedOrder
	)
		throw new Error("加仓委托与原始逻辑仓、账户或数量方向不一致");
	if (plan.tightenStopLoss !== undefined) {
		const curStop = Number(position.stop_loss ?? 0);
		if (
			!Number.isFinite(plan.tightenStopLoss) ||
			!(plan.tightenStopLoss > 0) ||
			(Number.isFinite(curStop) &&
				curStop > 0 &&
				(plan.pool.side === "long"
					? plan.tightenStopLoss < curStop - 1e-8
					: plan.tightenStopLoss > curStop + 1e-8))
		) {
			throw new Error("加仓附带止损不能比原止损更宽松");
		}
	}
	return { plan, position, member };
}

/** Caller owns the symbol lock. Persist actual fills, position, layer and audit in one transaction. */
export async function settlePositionAddition(
	db: Client,
	client: IExchangeClient,
	intent: QuantOrderIntent,
	orderId: string,
	filledSize: number,
	soleBridgeExits = false,
) {
	const context: QuantOrderContext = JSON.parse(intent.context_json),
		request: QuantOrderRequest = JSON.parse(intent.request_json);
	assertQuantEnvironment(intent.execution, intent.environment);
	const { plan, position, member } = validatePositionAddition(
		context,
		request,
		intent.environment,
		intent.symbol,
	);
	if (
		intent.action !== "open" ||
		(intent.order_id && intent.order_id !== orderId) ||
		filledSize <= 0 ||
		filledSize > Math.abs(request.size) + 1e-10
	)
		throw new Error("加仓终态与持久委托不一致");
	const owner = await findPositionCycleOwner(
		db,
		position,
		context.positionCycleCandidateId,
		true,
	);
	if (owner?.environment.id && owner.environment.id !== intent.environment)
		throw new Error("加仓候选与原账户不一致");
	const existing = (
		await db.execute({
			sql: "SELECT * FROM trades WHERE symbol=? AND order_id=? AND type='open'",
			args: [intent.symbol, orderId],
		})
	).rows;
	const replay = existing.length > 0;
	if (!replay && owner && owner.candidate.status !== "opened")
		throw new Error("已结束候选不能追加仓位");
	let entry;
	let followingFullExit = false;
	if (replay) {
		const endTime = Date.now();
		const fills = checkedPoolFills(
			await client.getExecutionFills(request.contract, {
				startTime: plan.pool.startTime,
				endTime,
				...(plan.pool.environment.exchange === "binance" ? { expectedOrder: { id: orderId, quantity: filledSize } } : {}),
			}),
			intent.symbol,
			plan.pool.side,
			plan.pool.startTime,
			endTime,
		);
		const added = newPoolFills(plan.pool, fills);
		entry = proveOpeningFills(added, {
			orderId,
			contract: request.contract,
			side: plan.pool.side,
			startTime: plan.pool.startTime,
			endTime,
			filledSize,
		});
		const boundary = Math.max(...entry.fills.map((fill) => fill.timestamp));
		if (
			added.some(
				(fill) => fill.orderId !== orderId && fill.timestamp <= boundary,
			)
		)
			throw new Error("加仓期间存在其他未归属成交");
		followingFullExit = added.some((fill) => fill.orderId !== orderId);
	} else {
		entry = await provePositionPoolEntry(
			client,
			plan.pool,
			orderId,
			filledSize,
			member.leverage,
			soleBridgeExits ? "sole_bridge_exits" : true,
		);
		followingFullExit = entry.followingFullExit;
	}
	const nextQuantity = member.quantity + entry.quantity;
	const nextEntry =
		(member.quantity * member.entryPrice + entry.quantity * entry.price) /
		nextQuantity;
	const nextLayer =
		Number(position.pyramid_layer_index ?? 0) + (plan.persistLayer ? 1 : 0);
	const closedPercent =
		(100 * (member.entryQuantity - member.quantity)) /
		(member.entryQuantity + entry.quantity);
	const forceClose =
		(entry.quantity * entry.price * plan.pool.multiplier) / member.leverage >
		plan.maxMargin + 1e-8;
	const tx = await db.transaction("write");
	try {
		const currentOwner = await findPositionCycleOwner(
			tx as unknown as Client,
			position,
			context.positionCycleCandidateId,
			replay,
		);
		if (
			currentOwner?.candidate.id !== owner?.candidate.id ||
			currentOwner?.environment.id !== owner?.environment.id
		)
			throw new Error("加仓结算期间候选归属发生变化");
		const trades = (
			await tx.execute({
				sql: "SELECT * FROM trades WHERE symbol=? AND order_id=? AND type='open'",
				args: [intent.symbol, orderId],
			})
		).rows;
		if (JSON.stringify(trades) !== JSON.stringify(existing))
			throw new Error("加仓结算期间交易账本发生变化");
		if (replay) {
			const trade = trades[0];
			if (
				trades.length !== 1 ||
				trade.position_uid !== position.position_uid ||
				trade.side !== plan.pool.side ||
				trade.risk_profile !== member.riskProfile ||
				trade.time_horizon !== member.timeHorizon ||
				trade.status !== "filled" ||
				trade.timestamp !== entry.openedAt ||
				!poolNear(Number(trade.quantity), entry.quantity) ||
				!poolNear(Number(trade.price), entry.price) ||
				!poolNear(Number(trade.fee), entry.fee) ||
				!poolNear(Number(trade.leverage), member.leverage)
			)
				throw new Error("已结算加仓与原成交凭据冲突");
		} else {
			const current = await poolPositions(tx, intent.symbol, plan.pool.side);
			assertPoolMembersUnchanged(plan.pool, current);
			const target = current.find(
				(row) => row.position_uid === position.position_uid,
			)!;
			for (const field of [
				"pyramid_layer_index",
				"last_add_price",
				"breakeven_reanchor_flag",
				"intent_note",
				"opened_strategy",
				"stop_loss",
				"profit_target",
			])
				if (target[field] !== position[field])
					throw new Error("加仓结算期间层级或原仓风险上下文变化");
			await tx.execute({
				sql: "INSERT INTO trades(order_id,symbol,position_uid,time_horizon,risk_profile,side,type,price,quantity,leverage,fee,timestamp,status) VALUES(?,?,?,?,?,?,'open',?,?,?,?,?,'filled')",
				args: [
					orderId,
					intent.symbol,
					String(position.position_uid),
					member.timeHorizon,
					member.riskProfile,
					plan.pool.side,
					entry.price,
					entry.quantity,
					member.leverage,
					entry.fee,
					entry.openedAt,
				],
			});
			const curStopNum = Number(position.stop_loss ?? 0);
			const supportsAtomicAmend = typeof client.amendProtectiveStop === "function";
			const wantsTightenStop =
				plan.tightenStopLoss !== undefined &&
				Number.isFinite(plan.tightenStopLoss) &&
				plan.tightenStopLoss > 0 &&
				(!(curStopNum > 0) ||
					(plan.pool.side === "long"
						? plan.tightenStopLoss >= curStopNum - 1e-8
						: plan.tightenStopLoss <= curStopNum + 1e-8));
			const deferTightenToSoft =
				!supportsAtomicAmend && wantsTightenStop && curStopNum > 0;
			const nextStopLoss: number | null =
				wantsTightenStop && !deferTightenToSoft
					? plan.tightenStopLoss!
					: Number.isFinite(curStopNum) && curStopNum > 0
						? curStopNum
						: null;

			// 在不支持原子改价的交易所（Binance / Gate.io）上，盈利加仓会抬高多单均价（或拉低空单均价），
			// 保留初始入场灾备锚点供 nativeProtection 避免仅因均价顺向漂移强迫非原子改价触发熔断。
			let nextIntentNote: string | null | undefined =
				position.intent_note === undefined ? null : (position.intent_note as string | null);
			const favorableEntryShift =
				plan.pool.side === "long"
					? nextEntry > member.entryPrice + 1e-12
					: nextEntry < member.entryPrice - 1e-12;
			if (!supportsAtomicAmend && favorableEntryShift && member.entryPrice > 0) {
				let noteObj: Record<string, unknown> = {};
				try {
					if (nextIntentNote && typeof nextIntentNote === "string") {
						const parsed = JSON.parse(nextIntentNote);
						if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
							noteObj = { ...(parsed as Record<string, unknown>) };
						} else {
							noteObj = { legacyIntentNote: nextIntentNote };
						}
					}
				} catch {
					noteObj = { legacyIntentNote: String(nextIntentNote) };
				}
				const prevAnchor = Number(noteObj.nativeStopAnchorEntryPrice);
				const anchor =
					Number.isFinite(prevAnchor) && prevAnchor > 0
						? plan.pool.side === "long"
							? Math.min(prevAnchor, member.entryPrice)
							: Math.max(prevAnchor, member.entryPrice)
						: member.entryPrice;
				noteObj.nativeStopAnchorEntryPrice = anchor;
				nextIntentNote = JSON.stringify(noteObj);
			}
			if (deferTightenToSoft && plan.tightenStopLoss !== undefined) {
				nextIntentNote = writeTightenedSoftStopNote(
					nextIntentNote,
					plan.pool.side,
					plan.tightenStopLoss,
					plan.reason || "position_add_tighten",
				);
			}
			await tx.execute({
				sql: "UPDATE positions SET quantity=?,entry_price=?,current_price=?,last_add_price=?,breakeven_reanchor_flag=1,pyramid_layer_index=?,partial_close_percentage=?,stop_loss=?,intent_note=? WHERE position_uid=?",
				args: [
					nextQuantity,
					nextEntry,
					entry.price,
					entry.price,
					nextLayer,
					closedPercent,
					nextStopLoss,
					nextIntentNote ?? null,
					String(position.position_uid),
				],
			});
			if (plan.reason === "dashboard_manual_add") {
				await stampTradeAttribution(tx, {orderId,positionUid:String(position.position_uid),type:"open",
					orderSource:"manual_add",openedStrategy:String(position.opened_strategy || "manual"),overwrite:true});
			} else if (plan.reason === "portfolio_add") {
				await stampTradeAttribution(tx, {orderId,positionUid:String(position.position_uid),type:"open",
					orderSource:"portfolio_ai",openedStrategy:"portfolio",overwrite:true});
			}
			const action = {
				action: "add",
				positionUid: position.position_uid,
				symbol: intent.symbol,
				side: plan.pool.side,
				qty: entry.quantity,
				price: entry.price,
				fee: entry.fee,
				layer: nextLayer,
				orderId,
				clientOrderId: intent.client_order_id,
			};
			await tx.execute({
				sql: "INSERT INTO agent_decisions(timestamp,iteration,market_analysis,decision,actions_taken,account_value,positions_count) VALUES(?,0,?,?,?,0,0)",
				args: [
					entry.openedAt,
					JSON.stringify({
						trigger: "position_add",
						reason: plan.reason,
						...action,
					}),
					`加仓实际成交结算：${intent.symbol} ${entry.quantity}，层级 ${nextLayer}`,
					JSON.stringify([action]),
				],
			});
		}
		const saved = (
			await tx.execute({
				sql: "SELECT * FROM quant_exchange_fills WHERE environment=? AND contract=? AND order_id=?",
				args: [intent.environment, request.contract, orderId],
			})
		).rows;
		if (
			(replay && saved.length !== entry.fills.length) ||
			(!replay && saved.length)
		)
			throw new Error("加仓逐笔凭据仅部分落库");
		for (const fill of entry.fills) {
			const prior = (
				await tx.execute({
					sql: "SELECT * FROM quant_exchange_fills WHERE environment=? AND contract=? AND fill_id=?",
					args: [intent.environment, request.contract, fill.id],
				})
			).rows[0];
			if (
				prior &&
				(prior.position_uid !== position.position_uid ||
					prior.order_id !== orderId ||
					prior.payload !== JSON.stringify(fill) ||
					prior.timestamp !== fill.timestamp ||
					prior.risk_profile !== member.riskProfile ||
					prior.type !== "open" ||
					prior.pnl !== null)
			)
				throw new Error("加仓逐笔成交已有冲突归属");
			if (replay && !prior) throw new Error("已结算加仓缺少完整逐笔凭据");
			if (!prior)
				await tx.execute({
					sql: "INSERT INTO quant_exchange_fills(environment,contract,fill_id,position_uid,order_id,payload,timestamp,risk_profile,type,pnl) VALUES(?,?,?,?,?,?,?,?,'open',NULL)",
					args: [
						intent.environment,
						request.contract,
						fill.id,
						String(position.position_uid),
						orderId,
						JSON.stringify(fill),
						fill.timestamp,
						member.riskProfile,
					],
				});
		}
		await tx.commit();
	} finally {
		tx.close();
	}
	return {
		orderId,
		quantity: entry.quantity,
		price: entry.price,
		fee: entry.fee,
		forceClose,
		nextLayer, nextEntry, nextQuantity,
		followingFullExit,
	};
}

/** A maintenance error elsewhere in the account cannot authorize reducing this addition. */
export async function verifyAdditionProtection(
	db: Client, client: IExchangeClient, intent: QuantOrderIntent, nextQuantity?: number,
) {
	const {position} = JSON.parse(intent.context_json);
	const leg = {
		environment: intent.environment, symbol: intent.symbol, side: position.side,
		positionUid: position.position_uid, entryId: position.entry_order_id,
		quantity: nextQuantity ?? Number(position.quantity),
	};
	const result = await ensureNativeProtectionForLeg(db, client, leg);
	if (result.status === "verified") return true;
	if (result.status === "failed") {
		// An unresolved placement/amendment can still be active at the exchange.
		// Leave it to the protection journal before authorizing a reduction.
		const key = nativeProtectionPrefix + leg.symbol + "_USDT:" + leg.side;
		const state = (await db.execute({sql:"SELECT value FROM system_config WHERE key=?",args:[key]})).rows[0];
		if (!state || !JSON.parse(String(state.value)).pending) {
			await latchLegReduction(db,leg.environment,{...leg,haltReason:`add_recovery_protection:${leg.symbol}:${intent.client_order_id}`});
			return false;
		}
	}
	// Keep the typed maintenance diagnostic eligible for read-only recovery.
	// A missing or ambiguous owner may have produced no maintenance exception.
	if (!await getAccountHalt(db))
		await latchAccountHalt(db,`unknown_add_order:${leg.symbol}:${intent.client_order_id}`);
	return false;
}

/** An addition and its later external exit are separately durable facts. Never reopen a completed addition when exit accounting is delayed. */
export async function finalizePositionAddition(
	db: Client,
	client: IExchangeClient,
	intent: QuantOrderIntent,
	result: Awaited<ReturnType<typeof settlePositionAddition>>,
) {
	if (result.forceClose)
		await latchAccountHalt(
			db,
			`add_fill_over_budget:${intent.symbol}:${intent.client_order_id}`,
			true,
		);
	if (result.followingFullExit) {
		await latchAccountHalt(
			db,
			`addition_external_exit_reconciliation:${intent.symbol}:${intent.client_order_id}`,
		);
		await updateQuantOrder(
			db,
			intent.client_order_id,
			"completed",
			result.orderId,
		);
		try {
			const side = JSON.parse(intent.context_json).position.side;
			const locals = await poolPositions(db, intent.symbol, side);
			if (
				locals.length &&
				poolExchangeState(
					await client.getPositions(2, { forceRefresh: true }),
					intent.symbol,
					side,
				).quantity === 0
			)
				await settleFullPoolExternalClose(db, client, locals);
		} catch (error) {
			await latchAccountHalt(
				db,
				`addition_external_exit_reconciliation:${intent.symbol}:${intent.client_order_id}`,
			);
			logger.warn(`加仓已结算，后续外部退出继续核对: ${String(error)}`);
		}
	}
	const nativeSynced = await verifyAdditionProtection(db,client,intent,result.nextQuantity);
	if (!result.followingFullExit)
		await updateQuantOrder(
			db,
			intent.client_order_id,
			"completed",
			result.orderId,
		);
	return nativeSynced;
}
