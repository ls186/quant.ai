import type { Client, Row } from "@libsql/client";
import type { IExchangeClient } from "../../services/exchangeClient";
import { assertQuantEnvironment } from "../../quant/environment";
import { settleOwnedPositionChange } from "../../quant/fillReconciliation";
import { latchAccountHalt } from "../../services/accountSafety";
import { ensureNativeProtection } from "../../services/nativeProtection";
import { createPositionUid } from "../../utils/positionProfiles";
import { validateExchangePositions } from "../../utils/positionStateUtils";
import { cycleFillRisk, validateCycleOpenPlan } from "./positionCycleOpenPlan";
import { recoverEntrySizingAudit } from "../../services/entryRiskSizing";
import type { PositionCycleExecutionContext } from "./positionCycleRecovery";
import type { inspectRecoveryOrder } from "../../quant/orderObservation";
import { persistCandidateTransition } from "./positionCycleTransition";
import { assertPoolMembersUnchanged } from "../../quant/positionPoolProof";
import { provePositionPoolEntry } from "../../quant/positionPoolEntry";
import { proveOpeningFills } from "../../quant/openFillProof";
import { proveBridgeFullExit } from "./bridgeExitRecovery";

const same = (a: unknown, b: number) => Number.isFinite(Number(a)) && Math.abs(Number(a)-b) <= Math.max(1e-10, Math.abs(b)*1e-9);

/** Recover a single entry from terminal order + full execution history; caller holds the symbol lock. */
export async function restorePositionCycleFill(db: Client, client: IExchangeClient, candidate: Row,
	context: PositionCycleExecutionContext, order: ReturnType<typeof inspectRecoveryOrder>, bridgeSignalId?: string) {
	const plan = context.openPlan;
	if (!plan) throw new Error("候选缺少冻结入场及退出计划，不能重建仓位");
	const symbol = String(candidate.symbol), side = candidate.side as "long" | "short", profile = String(candidate.target_profile);
	validateCycleOpenPlan(plan, side, profile);
	if (plan.baselinePositionUid) throw new Error("候选涉及已有仓位增仓，需核验原仓与增量归属");
	const environment = JSON.parse(String(candidate.execution_environment));
	assertQuantEnvironment(environment.network, environment.id);
	const pool = plan.positionPool;
	if (pool && (pool.environment.id !== environment.id || pool.symbol !== symbol || pool.side !== side)) throw new Error("候选合并仓账户或方向不一致");
	const startTime = Date.parse(String(candidate.created_at))-60000, endTime = Date.now(), contract = context.request.contract;
	if (!Number.isFinite(startTime) || !Number.isFinite(context.leverage) || context.leverage < 1) throw new Error("候选执行时间或杠杆无效");
	const { fills, quantity, price, fee, openedAt } = pool ? await provePositionPoolEntry(client, pool, order.id, order.filledSize, context.leverage) : proveOpeningFills(await client.getExecutionFills(contract, { startTime, endTime }),
		{ orderId: order.id, contract, side, startTime, endTime, filledSize: order.filledSize });
	const positionUid = createPositionUid({ symbol, side, riskProfile: plan.riskProfile, orderId: order.id });
	if (context.phase === "filled" && (context.positionUid !== positionUid || context.orderId !== order.id ||
		!same(context.fillQuantity, quantity) || !same(context.fillPrice, price) || !same(context.logicalQuantity, quantity) || !same(context.logicalEntryPrice, price)))
		throw new Error("候选成交检查点与实际成交不一致");
	const info = await client.getContractInfo(contract);
	if (!same(info.quantoMultiplier ?? info.quanto_multiplier, plan.multiplier)) throw new Error("候选冻结合约乘数已变化");
	const fresh = await client.getPositions(2, { forceRefresh: true }); validateExchangePositions(fresh);
	const matching = fresh.filter(p => p.contract === contract && Number(p.size) !== 0 &&
		(String(p.positionSide || p.posSide || "").toLowerCase() === "short" || Number(p.size)<0 ? "short" : "long") === side);
	if (matching.length > 1 || matching.some(p => !same(p.leverage, context.leverage))) throw new Error("候选交易所仓位杠杆或方向归属不一致");
	if (!pool && matching.some(p => !Number.isFinite(Number(p.entryPrice ?? p.entry_price)) ||
		Math.abs(Number(p.entryPrice ?? p.entry_price)-price) > Math.max(1e-8, price*1e-6))) throw new Error("候选成交均价与交易所当前成本不一致");
	const exchangeSize = matching.reduce((n, p) => n+Math.abs(Number(p.size)), 0);
	let bridgeFollowingExit=false;
	if (bridgeSignalId && !pool && !same(exchangeSize, quantity)) {
		await proveBridgeFullExit(client,{symbol,side,entryOrderId:order.id,quantity,remaining:exchangeSize,startTime,
			entryBoundary:Math.max(...fills.map(fill=>fill.timestamp))});
		bridgeFollowingExit=true;
	}
	if (pool && (!same(exchangeSize, pool.exchangeQuantity+quantity) || matching.some(p =>
		!same(p.entryPrice ?? p.entry_price, (pool.exchangeQuantity*pool.exchangeEntryPrice+quantity*price)/(pool.exchangeQuantity+quantity)))))
		throw new Error("合并入场核验后交易所数量或成本再次发生变化");
	if (!pool && exchangeSize > quantity+1e-10) throw new Error("交易所同侧仓位包含未知增量，禁止猜测合并");
	const risk = cycleFillRisk(plan, side, quantity, price, context.leverage);
	// Persist the required exit before publishing the recovered position as opened.
	if (exchangeSize > 0 && risk) await latchAccountHalt(db, `position_cycle_recovered_risk:${symbol}:${risk}`, true);
	const nextContext: PositionCycleExecutionContext = { ...context, phase: "filled", orderId: order.id, positionUid,
		fillQuantity: quantity, fillPrice: price, logicalQuantity: quantity, logicalEntryPrice: price };
	const snapshot = { position_uid: positionUid, exchange: environment.exchange, exchange_position_key: `${environment.exchange}:${symbol}:${side}`,
		symbol, side, quantity, entry_price: price, current_price: price, liquidation_price: 0, unrealized_pnl: 0,
		leverage: context.leverage, entry_order_id: order.id, opened_at: openedAt, time_horizon: profile, risk_profile: profile,
		source: plan.source, opened_strategy: plan.openedStrategy, stop_loss: plan.stopPrice, profit_target: plan.targetPrice, intent_note: plan.intentNote };
	assertQuantEnvironment(environment.network, environment.id);
	const tx = await db.transaction("write");
	try {
		const allPositions = (await tx.execute({ sql: "SELECT * FROM positions WHERE position_uid=? OR (symbol=? AND side=? AND ABS(CAST(quantity AS REAL))>0)", args: [positionUid, symbol, side] })).rows;
		if (pool) assertPoolMembersUnchanged(pool, allPositions.filter(p => p.position_uid !== positionUid));
		const positions = pool ? allPositions.filter(p => p.position_uid === positionUid) : allPositions;
		if (positions.length > 1 || positions.some(p => p.position_uid !== positionUid || p.entry_order_id !== order.id || p.symbol !== symbol || p.side !== side ||
			p.exchange !== environment.exchange || p.risk_profile !== profile || p.time_horizon !== profile || !same(p.quantity, quantity) || !same(p.entry_price, price) || !same(p.leverage, context.leverage)))
			throw new Error("候选恢复与已有逻辑仓位冲突");
		const other = await tx.execute({ sql: "SELECT id FROM position_cycle_candidates WHERE linked_position_uid=? AND id<>?", args: [positionUid, candidate.id] });
		if (other.rows.length) throw new Error("候选仓位已关联其他候选");
		const trades = (await tx.execute({ sql: "SELECT * FROM trades WHERE (symbol=? AND order_id=?) OR position_uid=?", args: [symbol, order.id, positionUid] })).rows;
		if (trades.length > 1 || trades.some(t => t.type !== "open" || t.status !== "filled" || t.symbol !== symbol || t.order_id !== order.id || t.position_uid !== positionUid ||
			t.side !== side || t.risk_profile !== profile || t.time_horizon !== profile || !same(t.quantity, quantity) || !same(t.price, price) || !same(t.leverage, context.leverage)))
			throw new Error("候选恢复与已有成交账本冲突");
		if (!positions.length) {
			const columns = Object.keys(snapshot);
			await tx.execute({ sql: `INSERT INTO positions(${columns.join(",")}) VALUES(${columns.map(()=>"?").join(",")})`, args: Object.values(snapshot) });
		}
		if (trades.length) await tx.execute({ sql: "UPDATE trades SET fee=?,timestamp=? WHERE id=?", args: [fee, openedAt, trades[0].id] });
		else await tx.execute({ sql: `INSERT INTO trades(order_id,symbol,position_uid,time_horizon,risk_profile,side,type,price,quantity,leverage,fee,timestamp,status)
			VALUES(?,?,?,?,?,?,'open',?,?,?,?,?,'filled')`, args: [order.id, symbol, positionUid, profile, profile, side, price, quantity, context.leverage, fee, openedAt] });
		for (const fill of fills) {
			const prior = (await tx.execute({ sql: "SELECT * FROM quant_exchange_fills WHERE environment=? AND contract=? AND fill_id=?", args: [environment.id, contract, fill.id] })).rows[0];
			if (prior && (prior.position_uid !== positionUid || prior.order_id !== order.id || prior.payload !== JSON.stringify(fill) || prior.timestamp !== fill.timestamp || prior.risk_profile !== profile || prior.type !== "open" || prior.pnl !== null))
				throw new Error("候选逐笔成交已存在冲突归属");
			if (!prior) await tx.execute({ sql: "INSERT INTO quant_exchange_fills(environment,contract,fill_id,position_uid,order_id,payload,timestamp,risk_profile,type,pnl) VALUES(?,?,?,?,?,?,?,?,'open',NULL)",
				args: [environment.id, contract, fill.id, positionUid, order.id, JSON.stringify(fill), fill.timestamp, profile] });
		}
		const now = new Date().toISOString();
		const action = await tx.execute({ sql: `UPDATE position_action_intents SET status=?,order_id=?,updated_at=?
			WHERE intent_id=? AND symbol=? AND side=? AND action='open' AND exchange_position_key=? AND (order_id IS NULL OR order_id=?)`,
			args: [bridgeFollowingExit?"uncertain":"committed",order.id, now, context.actionIntentId, symbol, side, snapshot.exchange_position_key, order.id] });
		if (action.rowsAffected !== 1) throw new Error("候选恢复缺少一致的执行意图");
        if (bridgeSignalId) {
          if (plan.transition || plan.baselinePositionUid) throw new Error("非候选恢复暂不支持周期迁移或原仓增量");
          const checkpoint = (await tx.execute({sql:"SELECT * FROM scanner_bridge_orders WHERE signal_id=? AND environment_id=?",
            args:[bridgeSignalId,environment.id]})).rows[0];
          if (!checkpoint || checkpoint.execution_json !== JSON.stringify(context) || checkpoint.action_intent_id !== context.actionIntentId)
            throw new Error("桥接发单前检查点已变化");
        } else {
		await persistCandidateTransition(tx, candidate, nextContext, positionUid);
		const linked = await tx.execute({ sql: `UPDATE position_cycle_candidates SET status='opened',linked_position_uid=?,execution_context=?,claim_token=NULL,claimed_at=NULL,updated_at=?
			WHERE id=? AND claim_token=? AND status IN ('created','promoted_to_llm') AND execution_context=? AND execution_environment=?`,
			args: [positionUid, JSON.stringify(nextContext), now, candidate.id, candidate.claim_token, candidate.execution_context, candidate.execution_environment] });
		if (linked.rowsAffected !== 1) throw new Error("候选恢复时执行归属已变化");
        }
    await recoverEntrySizingAudit(tx,plan.sizingAuditId,plan.riskSizing,{quantity:quantity*plan.multiplier,price,leverage:context.leverage,orderId:order.id,positionUid,
      message:risk?`成交已确认，风险超限触发保护：${risk}`:undefined});
		await tx.commit();
	} finally { tx.close(); }
	if(bridgeFollowingExit){
		const locals=(await db.execute({sql:"SELECT * FROM positions WHERE position_uid=?",args:[positionUid]})).rows;
		const settled=await settleOwnedPositionChange({dbClient:db,exchangeClient:client,locals,exchangeSize,
			bridgeRecovery:{signalId:bridgeSignalId!,actionIntentId:context.actionIntentId,orderId:order.id,executionJson:JSON.stringify(context)}});
		if(!settled.settled)throw new Error(settled.reason);
	}
	if (!pool && !bridgeSignalId) {
		const settlement = await settleOwnedPositionChange({ dbClient: db, exchangeClient: client, locals: [(await db.execute({ sql: "SELECT * FROM positions WHERE position_uid=?", args: [positionUid] })).rows[0]],
			exchangeSize, expectedOrder: { id: order.id, type: "open", quantity } });
		if (!settlement.settled) throw new Error(settlement.reason);
	}
	try { await ensureNativeProtection(db, client); }
	catch (error) { await latchAccountHalt(db, `position_cycle_recovery_protection:${symbol}:${String(error)}`, true); }
}
