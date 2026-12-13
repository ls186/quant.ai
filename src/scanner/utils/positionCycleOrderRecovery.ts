import type { Client, Row } from "@libsql/client";
import type { IExchangeClient } from "../../services/exchangeClient";
import { assertQuantEnvironment } from "../../quant/environment";
import { inspectRecoveryOrder, recordQuantOrderObservation } from "../../quant/orderObservation";
import { initQuantStorage } from "../../quant/storage";
import type { PositionCycleExecutionContext } from "./positionCycleRecovery";
import { restorePositionCycleFill } from "./positionCycleFillRecovery";
import { ensureNativeProtection } from "../../services/nativeProtection";
import { latchAccountHalt } from "../../services/accountSafety";

export type CandidateRecoveryClient = Pick<IExchangeClient, "getOrderByClientId" | "getOrder" | "cancelOrder" | "getExecutionFills"> & Partial<IExchangeClient>;

/** Called under the shared symbol lock. Never submit a replacement order or infer absence from a lookup failure. */
export async function recoverPositionCycleOrder(db: Client, client: CandidateRecoveryClient, candidate: Row, context: PositionCycleExecutionContext): Promise<"unfilled" | "opened"> {
	const environment = JSON.parse(String(candidate.execution_environment));
	const assertEnvironment = () => assertQuantEnvironment(environment.network, environment.id);
	assertEnvironment();
	const { request } = context;
	if (!["submitting", "filled"].includes(context.phase) || !context.actionIntentId || !request?.clientOrderId ||
		request.contract !== `${candidate.symbol}_USDT` || !Number.isFinite(request.size) || request.size === 0 ||
		Math.sign(request.size) !== (candidate.side === "long" ? 1 : -1)) throw new Error("候选发单检查点身份不完整");
	await initQuantStorage(db);
	const intent = { client_order_id: request.clientOrderId, environment: environment.id, symbol: String(candidate.symbol) };
	let order = inspectRecoveryOrder(await client.getOrderByClientId(request.clientOrderId, request.contract), request, context.orderId);
	await recordQuantOrderObservation(db, intent, order);
	if (!order.isTerminal) {
		assertEnvironment();
		await client.cancelOrder(order.id, request.contract);
		order = inspectRecoveryOrder(await client.getOrder(order.id, request.contract), request, order.id);
		await recordQuantOrderObservation(db, intent, order);
	}
	if (!order.isTerminal) throw new Error("候选订单尚未终结，保留执行权等待核对");
	if (order.filledSize > 0) {
		try {
			if (!context.openPlan || !client.getPositions || !client.getContractInfo) throw new Error("候选订单已确认成交，仍需补齐成交账本、仓位及退出保护");
			await restorePositionCycleFill(db, client as IExchangeClient, candidate, context, order);
			return "opened";
		} catch (error) {
			assertEnvironment();
			if (client.getPositions && client.getContractInfo) {
				try { await ensureNativeProtection(db, client as IExchangeClient); }
				catch (protectionError) { await latchAccountHalt(db, `position_cycle_recovery_protection:${candidate.symbol}:${String(protectionError)}`, true); }
			}
			throw error;
		}
	}
	if (context.phase === "filled") throw new Error("零成交回报与候选成交检查点冲突");
	const startTime = Date.parse(String(candidate.created_at));
	if (!Number.isFinite(startTime)) throw new Error("候选缺少可核验的订单时间范围");
	const fills = await client.getExecutionFills(request.contract, { startTime: startTime - 60000, endTime: Date.now() });
	if (!Array.isArray(fills) || fills.some(fill => fill.orderId === order.id)) throw new Error("零成交回报与交易所逐笔成交冲突");
	assertEnvironment();
	const tx = await db.transaction("write");
	try {
		const evidence = await tx.execute({ sql: `SELECT 1 FROM trades WHERE symbol=? AND order_id=? AND ABS(CAST(quantity AS REAL))>0
			UNION ALL SELECT 1 FROM positions WHERE symbol=? AND entry_order_id=? AND ABS(CAST(quantity AS REAL))>0
			UNION ALL SELECT 1 FROM quant_exchange_fills WHERE environment=? AND contract=? AND order_id=? LIMIT 1`,
			args: [candidate.symbol, order.id, candidate.symbol, order.id, environment.id, request.contract, order.id] });
		if (evidence.rows.length) throw new Error("零成交回报与本地成交或仓位凭据冲突");
		const now = new Date().toISOString();
		const action = await tx.execute({ sql: `UPDATE position_action_intents SET status='failed',order_id=?,updated_at=?
			WHERE intent_id=? AND symbol=? AND side=? AND action='open' AND exchange_position_key=?
			AND status IN ('pending','uncertain','failed') AND (order_id IS NULL OR order_id=?)`,
			args: [order.id, now, context.actionIntentId, candidate.symbol, candidate.side,
				`${environment.exchange}:${candidate.symbol}:${candidate.side}`, order.id] });
		if (action.rowsAffected !== 1) throw new Error("候选未成交回报与执行意图冲突或意图缺失");
		const feedback = { ...JSON.parse(String(candidate.feedback_json || "{}")),
			reason: "交易所订单已终结且确认未成交，本次候选已结束",
			executionRecovery: { outcome: "confirmed_unfilled", orderId: order.id, clientOrderId: request.clientOrderId, observedAt: now } };
		const changed = await tx.execute({ sql: `UPDATE position_cycle_candidates SET status='rejected',claim_token=NULL,claimed_at=NULL,feedback_json=?,updated_at=?
			WHERE id=? AND status IN ('created','promoted_to_llm') AND claim_token=? AND execution_context=? AND execution_environment=?`,
			args: [JSON.stringify(feedback), now, candidate.id, candidate.claim_token, candidate.execution_context, candidate.execution_environment] });
		if (changed.rowsAffected !== 1) throw new Error("未成交候选收尾时执行归属发生变化");
		await tx.commit();
	} finally { tx.close(); }
	return "unfilled";
}
