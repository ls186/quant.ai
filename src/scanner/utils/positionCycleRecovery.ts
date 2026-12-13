import type { Client } from "@libsql/client";
import { assertQuantEnvironment } from "../../quant/environment";
import { latchAccountHalt } from "../../services/accountSafety";
import { tryAcquireTradeExecution } from "../../utils/tradeExecutionLock";
import { ensurePositionCycleCandidateTable } from "./positionCycleCandidateSchema";
import { recoverPositionCycleOrder, type CandidateRecoveryClient } from "./positionCycleOrderRecovery";
import { validateCycleOpenPlan, type PositionCycleOpenPlan } from "./positionCycleOpenPlan";
import { expirePositionCycleReviews } from "./positionCycleReview";
import { ensurePositionCycleTransitionTable, validatePositionCycleTransitionPlan } from "../../utils/positionCycleRelations";
import { persistCandidateTransition } from "./positionCycleTransition";
import { createLogger } from "../../utils/loggerUtils";

const logger = createLogger({ name: "position-cycle-recovery", level: "info" });

export interface PositionCycleExecutionContext {
	phase: "submitting" | "filled";
	actionIntentId: string;
	request: { contract: string; size: number; price?: number; tif?: string; clientOrderId: string };
	leverage: number;
	openPlan?: PositionCycleOpenPlan;
	bridgeAddition?: {
		position: Record<string, unknown>;
		plan: import("../../quant/positionAddition").PositionAdditionPlan;
	};
	orderId?: string;
	positionUid?: string;
	fillQuantity?: number;
	fillPrice?: number;
	logicalQuantity?: number;
	logicalEntryPrice?: number;
}

/** Persist before any exchange write; a crash must not turn a submitted candidate into a fresh opportunity. */
export async function checkpointPositionCycleExecution(db: Client, id: string, claimToken: string, context: PositionCycleExecutionContext) {
	const candidate = (await db.execute({ sql: "SELECT * FROM position_cycle_candidates WHERE id=?", args: [id] })).rows[0];
	if (!candidate || candidate.claim_token !== claimToken || !["created", "promoted_to_llm"].includes(String(candidate.status)))
		throw new Error("中长期候选执行权已变化，禁止继续发单或改写凭据");
	const environment = JSON.parse(String(candidate.execution_environment));
	assertQuantEnvironment(environment.network, environment.id);
	const previous: PositionCycleExecutionContext | null = candidate.execution_context ? JSON.parse(String(candidate.execution_context)) : null;
	if (context.openPlan) validateCycleOpenPlan(context.openPlan, candidate.side as "long" | "short", String(candidate.target_profile));
	if (context.openPlan?.positionPool && (context.openPlan.positionPool.environment.id !== environment.id || context.openPlan.positionPool.symbol !== candidate.symbol ||
		context.openPlan.positionPool.members.some(member => member.leverage !== context.leverage))) throw new Error("候选共享仓位与执行环境或杠杆不一致");
	if (context.openPlan?.transition) {
		const plan = context.openPlan.transition;
		validatePositionCycleTransitionPlan(plan, String(candidate.symbol), String(candidate.side), String(candidate.target_profile));
		if (plan.sourceExchange !== environment.exchange || plan.metadata.positionCycleCandidateId !== id)
			throw new Error("候选冻结周期关系与账户或候选身份不一致");
		await ensurePositionCycleTransitionTable(db);
	}
	if (!context.actionIntentId || context.request.contract !== `${candidate.symbol}_USDT` || !context.request.clientOrderId ||
		!Number.isFinite(context.request.size) || context.request.size === 0 ||
		Math.sign(context.request.size) !== (candidate.side === "long" ? 1 : -1) ||
		!Number.isFinite(context.leverage) || context.leverage < 1)
		throw new Error("候选执行上下文与身份或委托不一致");
	if (previous && (previous.phase !== "submitting" || context.phase !== "filled" ||
		previous.actionIntentId !== context.actionIntentId || JSON.stringify(previous.request) !== JSON.stringify(context.request) || previous.leverage !== context.leverage ||
		JSON.stringify(previous.openPlan) !== JSON.stringify(context.openPlan)))
		throw new Error("候选执行上下文不能覆盖或重复提交");
	if (!previous && context.phase !== "submitting") throw new Error("候选缺少发单前执行凭据");
	if (context.phase === "filled" && (!context.orderId || !context.positionUid ||
		![context.fillQuantity, context.fillPrice, context.logicalQuantity, context.logicalEntryPrice].every(v => Number.isFinite(v) && Number(v) > 0)))
		throw new Error("候选成交检查点缺少实际数量、价格或仓位凭据");
	const saved = await db.execute({ sql: `UPDATE position_cycle_candidates SET execution_context=?,claimed_at=NULL,updated_at=?
		WHERE id=? AND claim_token=? AND status IN ('created','promoted_to_llm') AND execution_context IS ? AND execution_environment=?`,
		args: [JSON.stringify(context), new Date().toISOString(), id, claimToken, candidate.execution_context ?? null, candidate.execution_environment] });
	if (saved.rowsAffected !== 1) throw new Error("候选执行检查点写入时归属发生变化");
}

const same = (a: unknown, b: unknown) => Number.isFinite(Number(a)) && Number.isFinite(Number(b)) &&
	Math.abs(Number(a) - Number(b)) <= Math.max(1e-10, Math.abs(Number(b)) * 1e-9);

/** Only dispatched claims require execution recovery; an ordinary review must not initialize an exchange client. */
export async function pendingPositionCycleExecutions(db: Client, symbolFilter?: string) {
	const table = await db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='position_cycle_candidates'");
	if (!table.rows.length) return [];
	await ensurePositionCycleCandidateTable(db);
	await expirePositionCycleReviews(db);
	const records = await db.execute({ sql: "SELECT * FROM position_cycle_candidates WHERE status IN ('created','promoted_to_llm') AND claim_token IS NOT NULL AND claim_token<>'' AND claimed_at IS NULL" + (symbolFilter ? " AND symbol=?" : ""), args: symbolFilter ? [symbolFilter] : [] });
	return records.rows;
}

/** Recover accounting from exchange proof or relink existing records. Never resubmit the entry. */
export async function recoverPositionCycleCandidateLinks(db: Client, symbolFilter?: string, client?: CandidateRecoveryClient): Promise<Array<{ id: string; symbol: string; status: "opened" | "pending" | "unfilled"; reason?: string }>> {
	const records = await pendingPositionCycleExecutions(db, symbolFilter);
	const results: Array<{ id: string; symbol: string; status: "opened" | "pending" | "unfilled"; reason?: string }> = [];
	for (const candidate of records) {
		const id = String(candidate.id), symbol = String(candidate.symbol);
		const release = tryAcquireTradeExecution(symbol, false);
		if (!release) continue;
		try {
			const context: PositionCycleExecutionContext | null = candidate.execution_context ? JSON.parse(String(candidate.execution_context)) : null;
			if (context && client && (context.phase === "submitting" || context.openPlan)) {
				const status = await recoverPositionCycleOrder(db, client, candidate, context);
				results.push({ id, symbol, status });
				continue;
			}
			if (context?.openPlan?.positionPool) throw new Error("合并仓位候选需使用交易所逐笔成交核验后恢复关联");
			if (!context || context.phase !== "filled") throw new Error("发单结果或成交落库尚未齐全，保留候选执行权等待核对");
			if (!context.actionIntentId || !context.positionUid || !context.orderId || context.request?.contract !== `${symbol}_USDT` ||
				![context.fillQuantity, context.fillPrice, context.logicalQuantity, context.logicalEntryPrice, context.leverage].every(v => Number.isFinite(v) && Number(v) > 0))
				throw new Error("候选成交检查点不完整");
			const environment = JSON.parse(String(candidate.execution_environment));
			assertQuantEnvironment(environment.network, environment.id);
			const tx = await db.transaction("write");
			try {
				const positions = await tx.execute({ sql: "SELECT * FROM positions WHERE position_uid=?", args: [context.positionUid!] });
				const trades = await tx.execute({ sql: "SELECT * FROM trades WHERE order_id=? AND symbol=? AND type='open'", args: [context.orderId!, symbol] });
				const position = positions.rows[0], trade = trades.rows[0];
				if (positions.rows.length !== 1 || trades.rows.length !== 1 || trade.status !== "filled" ||
					position.exchange !== environment.exchange || position.symbol !== symbol || position.side !== candidate.side ||
					position.risk_profile !== candidate.target_profile || position.time_horizon !== candidate.target_profile ||
					position.entry_order_id !== context.orderId || trade.position_uid !== context.positionUid || trade.side !== candidate.side ||
					trade.risk_profile !== candidate.target_profile || trade.time_horizon !== candidate.target_profile ||
					!same(position.quantity, context.logicalQuantity) || !same(position.entry_price, context.logicalEntryPrice) ||
					!same(trade.quantity, context.fillQuantity) || !same(trade.price, context.fillPrice) ||
					!same(position.leverage, context.leverage) || !same(trade.leverage, context.leverage))
					throw new Error("候选检查点、实际成交记录和仓位未能唯一对应");
				const now = new Date().toISOString();
				const actions = await tx.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='position_action_intents'");
				if (actions.rows.length) {
					const action = (await tx.execute({ sql: "SELECT * FROM position_action_intents WHERE intent_id=?", args: [context.actionIntentId] })).rows[0];
					if (action && (action.symbol !== symbol || action.side !== candidate.side || action.action !== "open" ||
						action.exchange_position_key !== `${environment.exchange}:${symbol}:${candidate.side}` ||
						(action.order_id !== null && action.order_id !== context.orderId))) throw new Error("开仓意图与候选成交凭据冲突");
				}
				await persistCandidateTransition(tx, candidate, context, context.positionUid!);
				const linked = await tx.execute({ sql: `UPDATE position_cycle_candidates SET status='opened',linked_position_uid=?,claim_token=NULL,claimed_at=NULL,updated_at=?
					WHERE id=? AND status IN ('created','promoted_to_llm') AND claim_token=? AND execution_context=? AND execution_environment=?`,
					args: [context.positionUid!, now, id, candidate.claim_token, candidate.execution_context, candidate.execution_environment] });
				if (linked.rowsAffected !== 1) throw new Error("恢复时候选执行权发生变化");
				if (actions.rows.length) await tx.execute({ sql: `UPDATE position_action_intents SET status='committed',order_id=?,updated_at=?
					WHERE intent_id=? AND symbol=? AND side=? AND action='open' AND (order_id IS NULL OR order_id=?)`,
					args: [context.orderId!, now, context.actionIntentId, symbol, candidate.side, context.orderId!] });
				await tx.commit();
			} finally { tx.close(); }
			results.push({ id, symbol, status: "opened" });
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			logger.warn(`候选恢复待核对：${symbol} ${id} ${reason}`);
			await latchAccountHalt(db, `position_cycle_link_recovery:${symbol}:${reason}`);
			results.push({ id, symbol, status: "pending", reason });
		} finally { release(); }
	}
	return results;
}
