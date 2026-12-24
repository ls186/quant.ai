import { readExitContractPositions } from "../services/reductionPositions";
import type { Client } from "@libsql/client";
import { poolMemberFills, advancePoolMember } from "./poolMemberLedger";
import type { IExchangeClient } from "../services/exchangeClient";
import { assertQuantEnvironment } from "./environment";
import {
	pendingQuantOrders,
	type QuantOrderIntent,
	type QuantOrderContext,
} from "./orderJournal";
import { resolveEmergencyPoolPlan } from "./emergencyPool";
import {
	inspectRecoveryOrder,
	recordQuantOrderObservation,
} from "./orderObservation";
import {
	assertPoolMembersUnchanged,
	checkedPoolFills,
	newPoolFills,
	poolCloseAccounting,
	poolExchangeState,
	poolFillDigest,
	poolNear,
	poolPositions,
	validatePositionPoolPlan,
	type PositionPoolClosePlan,
} from "./positionPoolProof";
import { settlePositionPoolClose } from "./positionPoolSettlement";
import { clearClosedPositionAuxState } from "../utils/positionStateUtils";

/** Verify every known reduction against one original pool, then commit the entire batch atomically. */
export async function recoverEmergencyPoolBatch(
	db: Client,
	client: IExchangeClient,
	current: QuantOrderIntent,
	finish: (
		tx: Client,
		context: QuantOrderContext,
		orderId: string,
	) => Promise<void>,
): Promise<string[] | undefined> {
	const side = JSON.parse(current.context_json).position?.side;
	const pending = (await pendingQuantOrders(db, current.symbol)).filter(
		(intent) =>
			intent.environment === current.environment &&
			intent.action === "close" &&
			JSON.parse(intent.context_json).position?.side === side,
	);
	if (
		pending.length < 2 ||
		pending.some((intent) => intent.status === "prepared") ||
		!pending.some((intent) => JSON.parse(intent.context_json).emergency)
	)
		return;
	const contexts = pending.map(
		(intent) => JSON.parse(intent.context_json) as QuantOrderContext,
	);
	if (
		new Set(contexts.map((context) => context.position?.position_uid)).size !==
		pending.length
	)
		throw new Error("同一逻辑仓存在多笔未核对减仓，不能重复分配");
	assertQuantEnvironment(current.execution, current.environment);
	const observed = [];
	for (const intent of pending) {
		const request = JSON.parse(intent.request_json),
			context = JSON.parse(intent.context_json) as QuantOrderContext;
		if (
			intent.execution !== current.execution ||
			request.contract !== `${current.symbol}_USDT` ||
			request.reduceOnly !== true ||
			Math.sign(request.size) !== (side === "long" ? -1 : 1)
		)
			throw new Error("应急批次账户、合约或减仓方向不一致");
		const order = intent.order_id
			? await client.getOrder(intent.order_id, request.contract)
			: await client.getOrderByClientId(
					intent.client_order_id,
					request.contract,
				);
		const receipt = inspectRecoveryOrder(order, request, intent.order_id);
		if (!receipt.isTerminal)
			throw new Error("应急批次仍有未终结订单，等待原单核对");
		if (receipt.filledSize === 0) return; // Normal recovery can finalize zero-fill orders independently.
		observed.push({ intent, context, receipt });
	}
	const anchor = observed[0],
		context = anchor.context;
	if (!context.positionPool && !context.emergencyPool) return;
	const original =
		context.positionPool ??
		(await resolveEmergencyPoolPlan(
			db,
			client,
			anchor.intent,
			anchor.receipt.id,
		));
	validatePositionPoolPlan(original);
	if (
		original.environment.id !== current.environment ||
		original.side !== side ||
		original.symbol !== current.symbol
	)
		throw new Error("应急批次原始仓位范围不一致");
	const now = Date.now(),
		fills = checkedPoolFills(
			await client.getExecutionFills(`${current.symbol}_USDT`, {
				startTime: original.startTime,
				endTime: now,
			}),
			current.symbol,
			original.side,
			original.startTime,
			now,
		);
	const exits = newPoolFills(original, fills),
		ids = new Set(observed.map((item) => item.receipt.id));
	if (
		ids.size !== observed.length ||
		!exits.length ||
		exits.some(
			(fill) =>
				!ids.has(fill.orderId) ||
				fill.side !== (side === "long" ? "sell" : "buy"),
		)
	)
		throw new Error("应急批次存在未知成交或重复订单");
	const groups = observed.map((item) => ({
		...item,
		fills: exits.filter((fill) => fill.orderId === item.receipt.id),
	}));
	if (
		groups.some(
			(item) =>
				!item.fills.length ||
				!poolNear(
					item.fills.reduce((sum, fill) => sum + fill.quantity, 0),
					item.receipt.filledSize,
				),
		)
	)
		throw new Error("应急批次逐笔成交尚未齐全");
	groups.sort(
		(a, b) =>
			Math.min(...a.fills.map((fill) => fill.timestamp)) -
			Math.min(...b.fills.map((fill) => fill.timestamp)),
	);
	if (groups[0].intent.client_order_id !== anchor.intent.client_order_id)
		throw new Error("应急批次原始快照与成交顺序不一致");
	let boundary = Math.max(
		...fills
			.filter((fill) =>
				original.baselineFills.some((base) => base.id === fill.id),
			)
			.map((fill) => fill.timestamp),
	);
	let members = original.members.map((member) => ({ ...member })),
		quantity = original.exchangeQuantity,
		baseline = [...original.baselineFills];
	const prepared = groups.map((item) => {
		const first = Math.min(...item.fills.map((fill) => fill.timestamp));
		if (first <= boundary)
			throw new Error("应急订单成交时间重叠，不能确定先后");
		boundary = Math.max(...item.fills.map((fill) => fill.timestamp));
		const plan: PositionPoolClosePlan = {
			...original,
			members: members.map((member) => ({ ...member })),
			exchangeQuantity: quantity,
			baselineFills: [...baseline],
			targetPositionUid: String(item.context.position?.position_uid),
		};
		validatePositionPoolPlan(plan);
		const target = plan.members.find(
			(member) => member.positionUid === plan.targetPositionUid,
		)!;
		const proof = poolCloseAccounting(
			plan,
			poolMemberFills(target, fills),
			item.fills,
			item.receipt.filledSize,
		);
		quantity -= proof.quantity;
		members = members
			.map((member) =>
				member.positionUid === target.positionUid
					? advancePoolMember(
							member,
							proof.quantity,
							item.receipt.id,
							proof.logicalPnl,
						)
					: member,
			)
			.filter((member) => member.quantity > 0);
		baseline.push(
			...item.fills.map((fill) => ({
				id: fill.id,
				hash: poolFillDigest(fill),
			})),
		);
		return { ...item, plan, proof };
	});
	const state = poolExchangeState(
		await readExitContractPositions(client, `${current.symbol}_USDT`),
		current.symbol,
		side,
	);
	if (
		!poolNear(state.quantity, quantity) ||
		(quantity > 0 &&
			(!poolNear(state.price, original.exchangeEntryPrice) ||
				!poolNear(state.leverage, original.members[0].leverage)))
	)
		throw new Error("应急批次成交净量、成本或共享杠杆与交易所不一致");
	const info = await client.getContractInfo(`${current.symbol}_USDT`);
	if (
		!poolNear(
			Number(info.quantoMultiplier ?? info.quanto_multiplier),
			original.multiplier,
		)
	)
		throw new Error("应急批次合约乘数已变化");
	const tx = await db.transaction("write");
	let flat = false;
	try {
		for (const item of prepared) {
			const fresh = (
				await tx.execute({
					sql: "SELECT * FROM quant_order_intents WHERE client_order_id=?",
					args: [item.intent.client_order_id],
				})
			).rows[0];
			if (JSON.stringify(fresh) !== JSON.stringify(item.intent))
				throw new Error("应急批次委托在核对期间变化");
		}
		const initialMembers = [];
		for (const member of original.members) {
			const item = prepared.find(
				(item) => item.plan.targetPositionUid === member.positionUid,
			);
			const recorded = item
				? (
						await tx.execute({
							sql: "SELECT 1 FROM quant_exchange_fills WHERE environment=? AND contract=? AND order_id=? AND type='close' LIMIT 1",
							args: [
								current.environment,
								`${current.symbol}_USDT`,
								item.receipt.id,
							],
						})
					).rows.length
				: 0;
			const remaining = member.quantity - (recorded ? item!.proof.quantity : 0);
			if (remaining > 0)
				initialMembers.push({ ...member, quantity: remaining });
		}
		assertPoolMembersUnchanged(
			{ ...original, members: initialMembers },
			await poolPositions(tx, current.symbol, side),
		);
		for (const item of prepared) {
			await recordQuantOrderObservation(tx, item.intent, item.receipt);
			await settlePositionPoolClose(
				db,
				client,
				item.intent,
				item.receipt.id,
				item.proof.quantity,
				{ transaction: tx, plan: item.plan, proof: item.proof },
			);
			const saved = (
				await tx.execute({
					sql: "SELECT payload FROM quant_emergency_pool_plans WHERE client_order_id=?",
					args: [item.intent.client_order_id],
				})
			).rows[0];
			if (saved) {
				const retained = JSON.parse(String(saved.payload));
				const canonical = (plan: PositionPoolClosePlan) =>
					JSON.stringify({
						...plan,
						observedAt: 0,
						members: [...plan.members].sort((a, b) =>
							a.positionUid.localeCompare(b.positionUid),
						),
						baselineFills: [...plan.baselineFills].sort((a, b) =>
							a.id.localeCompare(b.id),
						),
					});
				validatePositionPoolPlan(retained.plan);
				if (
					retained.orderId !== item.receipt.id ||
					canonical(retained.plan) !== canonical(item.plan)
				)
					throw new Error("应急批次与已保存的原始核验计划不一致");
			}
			if (!saved && !item.context.positionPool)
				await tx.execute({
					sql: "INSERT INTO quant_emergency_pool_plans(client_order_id,payload) VALUES(?,?)",
					args: [
						item.intent.client_order_id,
						JSON.stringify({
							batchRoot: anchor.intent.client_order_id,
							orderId: item.receipt.id,
							plan: item.plan,
						}),
					],
				});
			await finish(tx as unknown as Client, item.context, item.receipt.id);
			await tx.execute({
				sql: "UPDATE quant_order_intents SET status='completed',order_id=?,last_error=NULL,updated_at=? WHERE client_order_id=?",
				args: [
					item.receipt.id,
					new Date().toISOString(),
					item.intent.client_order_id,
				],
			});
		}
		assertQuantEnvironment(current.execution, current.environment);
		flat = !(
			await tx.execute({
				sql: "SELECT 1 FROM positions WHERE symbol=? AND ABS(CAST(quantity AS REAL))>0 LIMIT 1",
				args: [current.symbol],
			})
		).rows.length;
		await tx.commit();
	} finally {
		tx.close();
	}
	if (flat)
		await clearClosedPositionAuxState({
			dbClient: db,
			symbol: current.symbol,
			resetFunding: true,
		});
	return prepared.map((item) => item.intent.client_order_id);
}
