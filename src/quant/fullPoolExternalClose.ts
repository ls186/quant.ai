import { createHash } from "node:crypto";
import type { Client, Row } from "@libsql/client";
import type { ExecutionFill } from "../services/executionFills";
import { quantEnvironment, assertQuantEnvironment } from "./environment";
import { pendingQuantOrders } from "./orderJournal";
import { recordQuantOrderObservation } from "./orderObservation";
import { initQuantStorage } from "./storage";
import { poolMemberEntryFee, poolMemberFills } from "./poolMemberLedger";
import {
	checkedPoolFills,
	poolNear,
	poolFillGross,
	poolExchangeState,
	positionPoolHistory,
	validatePositionPoolSnapshot,
	selectPoolLifetimeFills,
	assertPoolMembersUnchanged,
	type PoolClient,
	provePoolSnapshotEvidence,
	provePoolMemberEntries,
	type PositionPoolSnapshot,
} from "./positionPoolProof";
import { inspectExternalPoolClose } from "./externalCloseObservation";
import { findPositionCycleOwner } from "../scanner/utils/positionCycleOwnership";
import { quantCloseStatement } from "./closeAudit";
import { stampCloseTradeAttribution } from "../services/tradeSourceAttribution";
import { settlePositionCycleTransitionFeedback } from "../utils/positionCycleTransitionFeedback";
import { clearClosedPositionAuxState } from "../utils/positionStateUtils";
import { allocatePoolExits } from "./poolExitAllocation";

type FullPoolClient = PoolClient & {
	getOrder?: (id: string, contract: string) => Promise<any>;
};

/** Prove terminal full exits from complete executions, never from a zero balance alone. */
async function proveFullPoolExit(
	db: Client,
	client: FullPoolClient,
	locals: Row[],
	missingId?: string,
) {
	const environment = quantEnvironment();
	assertQuantEnvironment(environment.network, environment.id);
	if (!["binance", "okx"].includes(environment.exchange))
		throw new Error("当前交易所尚未支持多成员全平成交分配");
	if (!locals.length || !client.getExecutionFills || !client.getOrder)
		throw new Error("全平合并仓缺少成员或成交查询能力");
	const symbol = String(locals[0].symbol),
		side = String(locals[0].side) as "long" | "short",
		contract = `${symbol}_USDT`;
	if (
		!["long", "short"].includes(side) ||
		locals.some(
			(row) =>
				row.symbol !== symbol ||
				row.side !== side ||
				row.exchange !== environment.exchange,
		)
	)
		throw new Error("全平合并仓成员账户或方向不一致");
	if ((await pendingQuantOrders(db, symbol)).some(p=>p.client_order_id!==missingId))
		throw new Error("同币种仍有待核对委托");
	const history = await positionPoolHistory(
		db,
		symbol,
		locals.map((row) => String(row.position_uid)),
	);
	const queryStart = Math.min(
			...locals.map((row) => Date.parse(String(row.opened_at)) - 60000),
			...history.map((plan) => plan.startTime),
		),
		observedAt = Date.now();
	if (!Number.isSafeInteger(queryStart)) throw new Error("合并仓开仓时间无效");
	const queried = checkedPoolFills(
		await client.getExecutionFills(contract, {
			startTime: queryStart,
			endTime: observedAt,
		}),
		symbol,
		side,
		queryStart,
		observedAt,
	);
	const { fills } = selectPoolLifetimeFills(locals, history, queried);
	const trades = (
		await db.execute({
			sql: "SELECT * FROM trades WHERE symbol=? AND side=? AND status='filled' ORDER BY id",
			args: [symbol, side],
		})
	).rows;
	const openingSide = side === "long" ? "buy" : "sell";
	const known: ExecutionFill[] = [],
		exits: ExecutionFill[] = [];
	for (const fill of fills) {
		const matches = trades.filter(
			(t) =>
				t.order_id === fill.orderId &&
				t.type === (fill.side === openingSide ? "open" : "close"),
		);
		// Historical split exits must pass the allocation checkpoint in provePoolSnapshotEvidence below.
    if (matches.length > 1 && (!missingId || fill.side === openingSide))
			throw new Error("历史订单已有多个分配归属，须使用其独立分配凭据核对");
		if (matches.length) known.push(fill);
		else exits.push(fill);
	}
	if (
		!known.length ||
		!exits.length ||
		exits.some((f) => f.side === openingSide) ||
		Math.max(...known.map((f) => f.timestamp)) >=
			Math.min(...exits.map((f) => f.timestamp))
	)
		throw new Error("外部全平成交缺失、涉及未知增仓或时间边界不明确");
	const info = await client.getContractInfo(contract),
		multiplier = Number(info.quantoMultiplier ?? info.quanto_multiplier);
	if (!Number.isFinite(multiplier) || multiplier <= 0)
		throw new Error("合约乘数无效");
	// Reconstruct the exchange average cost. Reductions retain average cost; additions reweight it.
	let quantity = 0,
		cost = 0;
	const ordered = [...known].sort(
		(a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id),
	);
	for (let i = 0; i < ordered.length; i++) {
		const fill = ordered[i];
		if (
			i &&
			ordered[i - 1].timestamp === fill.timestamp &&
			ordered[i - 1].side !== fill.side
		)
			throw new Error("历史增减仓先后无法确定");
		if (fill.side === openingSide) {
			cost =
				(cost * quantity + fill.price * fill.quantity) /
				(quantity + fill.quantity);
			quantity += fill.quantity;
		} else {
			if (fill.quantity > quantity + 1e-10)
				throw new Error("合并仓历史入场成交不完整");
			poolFillGross(fill, {
				environment,
				side,
				exchangeEntryPrice: cost,
				multiplier,
			} as PositionPoolSnapshot);
			quantity = Math.max(0, quantity - fill.quantity);
			if (!quantity) cost = 0;
		}
	}
	const plan = await provePoolSnapshotEvidence(
		db,
		{
			rows: locals,
			previous: history,
			trades,
			environment,
			state: { quantity, price: cost, leverage: Number(locals[0].leverage) },
			multiplier,
		},
		known,
		observedAt,
	);
	const members = plan.members;
	const total = members.reduce((s, m) => s + m.quantity, 0),
		exitQuantity = exits.reduce((s, f) => s + f.quantity, 0);
	if (
		!poolNear(quantity, total) ||
		!poolNear(exitQuantity, total) ||
		!members.every(
			(m) =>
				Number.isFinite(m.leverage) &&
				m.leverage > 0 &&
				poolNear(m.leverage, members[0].leverage),
		)
	)
		throw new Error("全平成交、逻辑仓或共享杠杆不一致");
	validatePositionPoolSnapshot(plan);
	const orderIds = [...new Set(exits.map(f=>f.orderId))].sort((a,b)=>
		Math.max(...exits.filter(f=>f.orderId===a).map(f=>f.timestamp))-Math.max(...exits.filter(f=>f.orderId===b).map(f=>f.timestamp))||a.localeCompare(b));
	const receipts = [];
	for (const orderId of orderIds) receipts.push({orderId,
		...inspectExternalPoolClose(await client.getOrder(orderId, contract),
			{...plan,targetPositionUid:members[0].positionUid},orderId,
			exits.filter(f=>f.orderId===orderId).reduce((n,f)=>n+f.quantity,0))
	});

	exits.forEach((fill) => poolFillGross(fill, plan));
	if (
		poolExchangeState(
			await client.getPositions(2, { forceRefresh: true }),
			symbol,
			side,
		).quantity !== 0
	)
		throw new Error("交易所该方向尚未确认空仓");
	return { plan, exits, known, receipts, orderIds, trades };
}

/** Read-only exchange operation. All local members and their allocation evidence commit atomically. */
export async function settleFullPoolExternalClose(
	db: Client,
	client: FullPoolClient,
	locals: Row[],
	afterSettlement?: (tx: Pick<Client,"execute">) => Promise<void>,
  race?: {missingId:string; verify:(plan:PositionPoolSnapshot, exits:ExecutionFill[])=>Promise<{source:string;finalize:(tx:Pick<Client,"execute">)=>Promise<void>}>},
) {
	locals = [...locals].sort((a, b) =>
		String(a.position_uid).localeCompare(String(b.position_uid)),
	);
	await initQuantStorage(db);
	const { plan, exits, known, receipts, orderIds, trades } =
		await proveFullPoolExit(db, client, locals, race?.missingId);
  const finishRace=await race?.verify(plan,exits);
	const contract = `${plan.symbol}_USDT`;
	const id = `q${createHash("sha256")
			.update(
				JSON.stringify([plan.environment.id, contract, orderIds, "full_pool"]),
			)
			.digest("hex")
			.slice(0, 24)}`;
	const owners = await Promise.all(
		locals.map(async (row) => ({
			row,
			owner: await findPositionCycleOwner(db, row),
		})),
	);
	for (const { row, owner } of owners) {
		if (owner && owner.environment.id !== plan.environment.id)
			throw new Error("候选账户归属不一致");
		if (String(row.opened_strategy || "").startsWith("multi_quant:")) {
			const note = JSON.parse(String(row.intent_note)).multiQuant;
			const binding = (
				await db.execute(
					"SELECT value FROM system_config WHERE key='quant:execution_environment'",
				)
			).rows[0];
			if (
				note?.environment?.id !== plan.environment.id ||
				!binding ||
				JSON.parse(String(binding.value)).id !== plan.environment.id
			)
				throw new Error("量化仓账户绑定不一致");
		}
	}
	const allocations = allocatePoolExits(
		plan.members.map(m=>({positionUid:m.positionUid,quantity:m.quantity,
			remainingOpenFee:poolMemberEntryFee(m,m.quantity)})),
		exits,
		orderIds.map(orderId=>({orderId,members:plan.members.map(m=>({positionUid:m.positionUid,
			quantity:m.quantity*exits.filter(f=>f.orderId===orderId).reduce((n,f)=>n+f.quantity,0)/plan.exchangeQuantity}))})),
	).rows.map(a=>({...a,member:plan.members.find(m=>m.positionUid===a.positionUid)!}));
	const stamp = new Date(
		Math.max(...exits.map((f) => f.timestamp)),
	).toISOString();
	assertQuantEnvironment(plan.environment.network, plan.environment.id);
	const tx = await db.transaction("write");
	let transitionFeedbackCount = 0;
	try {
		if (
			(
				await tx.execute({
					sql: `SELECT 1 FROM quant_order_intents WHERE symbol=? AND (order_id IN (${orderIds.map(()=>"?").join(",")}) OR (client_order_id<>? AND status NOT IN ('completed','unfilled','aborted')))`,
					args: [plan.symbol, ...orderIds, race?.missingId ?? ""],
				})
			).rows.length
		)
			throw new Error("全平订单已有归属或核对期间新增委托");
		const current = (
			await tx.execute({
				sql: "SELECT * FROM positions WHERE symbol=? AND side=? AND ABS(CAST(quantity AS REAL))>0 ORDER BY position_uid",
				args: [plan.symbol, plan.side],
			})
		).rows;
		assertPoolMembersUnchanged(plan, current);
		const currentTrades = (
			await tx.execute({
				sql: "SELECT * FROM trades WHERE symbol=? AND side=? AND status='filled' ORDER BY id",
				args: [plan.symbol, plan.side],
			})
		).rows;
		if (JSON.stringify(currentTrades) !== JSON.stringify(trades))
			throw new Error("核对期间交易账本发生变化");
		for (const { row } of owners)
			if (
				JSON.stringify(
					current.find((r) => r.position_uid === row.position_uid),
				) !== JSON.stringify(row)
			)
				throw new Error("结算期间逻辑仓上下文变化");
		// Keep one unmodified exchange execution; per-strategy numbers live only in allocations.
		for (const fill of exits)
			await tx.execute({
				sql: "INSERT INTO quant_exchange_fills(environment,contract,fill_id,position_uid,order_id,payload,timestamp,risk_profile,type,pnl) VALUES(?,?,?,?,?,?,?,'pool','close',?)",
				args: [
					plan.environment.id,
					contract,
					fill.id,
					`pool:${id}`,
					fill.orderId,
					JSON.stringify(fill),
					fill.timestamp,
					allocations
						.filter((a) => a.fill.id === fill.id)
						.reduce((s, a) => s + a.pnl, 0),
				],
			});
		for (const a of allocations)
			await tx.execute({
				sql: "INSERT INTO quant_pool_fill_allocations(environment,contract,fill_id,position_uid,risk_profile,quantity,fee,gross_pnl,pnl) VALUES(?,?,?,?,?,?,?,?,?)",
				args: [
					plan.environment.id,
					contract,
					a.fill.id,
					a.member.positionUid,
					a.member.riskProfile,
					a.quantity,
					a.fee,
					a.gross,
					a.pnl,
				],
			});
		for (const { row, owner } of owners) {
			const m = plan.members.find((m) => m.positionUid === row.position_uid)!,
				own = allocations.filter((a) => a.member.positionUid === m.positionUid);
			const quantity = own.reduce((s, a) => s + a.quantity, 0),
				price =
					own.reduce((s, a) => s + a.quantity * a.fill.price, 0) / quantity;
			const fee =
					own.reduce((s, a) => s + a.fee, 0) + poolMemberEntryFee(m, quantity),
				pnl = own.reduce((s, a) => s + a.pnl, 0);
			if (!poolNear(quantity, m.quantity)) throw new Error("分配数量不守恒");
			const entries = provePoolMemberEntries(
				plan,
				m,
				poolMemberFills(m, known),
			);
			for (const fill of entries.flatMap((entry) => entry.fills)) {
				const prior = (
					await tx.execute({
						sql: "SELECT * FROM quant_exchange_fills WHERE environment=? AND contract=? AND fill_id=?",
						args: [plan.environment.id, contract, fill.id],
					})
				).rows[0];
				if (
					prior &&
					(prior.position_uid !== m.positionUid ||
						prior.payload !== JSON.stringify(fill) ||
						prior.type !== "open" ||
						prior.pnl !== null ||
						prior.order_id !== fill.orderId ||
						prior.timestamp !== fill.timestamp ||
						prior.risk_profile !== m.riskProfile)
				)
					throw new Error("原始入场逐笔归属冲突");
				if (!prior)
					await tx.execute({
						sql: "INSERT INTO quant_exchange_fills(environment,contract,fill_id,position_uid,order_id,payload,timestamp,risk_profile,type,pnl) VALUES(?,?,?,?,?,?,?,?,'open',NULL)",
						args: [
							plan.environment.id,
							contract,
							fill.id,
							m.positionUid,
							fill.orderId,
							JSON.stringify(fill),
							fill.timestamp,
							m.riskProfile,
						],
					});
			}
			for (const entry of entries)
				await tx.execute({
					sql: "UPDATE trades SET fee=? WHERE position_uid=? AND type='open' AND order_id=?",
					args: [entry.fee, m.positionUid, entry.orderId],
				});
			let closedQuantity=0;
			for(const orderId of orderIds) {
				const orderOwn=own.filter(a=>a.fill.orderId===orderId);
				const quantity=orderOwn.reduce((n,a)=>n+a.quantity,0);
				const price=orderOwn.reduce((n,a)=>n+a.quantity*a.fill.price,0)/quantity;
				const fee=orderOwn.reduce((n,a)=>n+a.fee+a.openFee,0);
				const pnl=orderOwn.reduce((n,a)=>n+a.pnl,0);
				const stamp=new Date(Math.max(...orderOwn.map(a=>a.fill.timestamp))).toISOString();
				closedQuantity+=quantity;

			await tx.execute({
				sql: "INSERT INTO trades(order_id,symbol,position_uid,time_horizon,risk_profile,side,type,price,quantity,leverage,pnl,fee,timestamp,status) VALUES(?,?,?,?,?,?,'close',?,?,?,?,?,?,'filled')",
				args: [
					orderId,
					plan.symbol,
					m.positionUid,
					m.timeHorizon,
					m.riskProfile,
					plan.side,
					price,
					quantity,
					m.leverage,
					pnl,
					fee,
					stamp,
				],
			});
			await stampCloseTradeAttribution(tx, {
				orderId,
				positionUid: m.positionUid,
			});
			const costBasis = {
				mode: "exchange_pool" as const,
				exchangeEntryPrice: plan.exchangeEntryPrice,
				logicalEntryPrice: m.entryPrice,
				logicalPnl:
					(plan.side === "long" ? price - m.entryPrice : m.entryPrice - price) *
						quantity *
						plan.multiplier -
					fee,
				quantityBefore: plan.exchangeQuantity,
				allocationMethod: "full_pool_quantity",
			};
			const audit = quantCloseStatement({
				position: row,
				orderId,
				price,
				quantity,
				remaining: Math.max(0,m.quantity-closedQuantity),
				pnl,
				fee,
				fillIds: orderOwn.map(a=>a.fill.id),
				occurredAt: stamp,
				costBasis,
				exitContext: {
					source: "external_reconciliation",
					reason: finishRace?.source ?? "full_pool_external_close",
				},
			});
			if (
				String(row.opened_strategy || "").startsWith("multi_quant:") &&
				!audit
			)
				throw new Error("量化退出审计缺失");
			if (audit) await tx.execute(audit);
			}
			const costBasis={logicalPnl:(plan.side==="long"?price-m.entryPrice:m.entryPrice-price)*quantity*plan.multiplier-fee};

			if (owner) {
				const closes = (
					await tx.execute({
						sql: "SELECT * FROM trades WHERE position_uid=? AND type='close' AND status='filled'",
						args: [m.positionUid],
					})
				).rows;
				const totalPnl = closes.reduce((s, t) => s + Number(t.pnl), 0),
					totalFee = closes.reduce((s, t) => s + Number(t.fee), 0);
				const logicalPnl = m.entryLedger
					? m.entryLedger.logicalRealizedPnl + costBasis.logicalPnl
					: closes.reduce(
							(s, t) =>
								s +
								(plan.side === "long"
									? Number(t.price) - m.entryPrice
									: m.entryPrice - Number(t.price)) *
									Number(t.quantity) *
									plan.multiplier -
								Number(t.fee),
							0,
						);
				const feedback = {
					source: "full_pool_reconciliation",
					positionStatus: "closed",
					symbol: plan.symbol,
					side: plan.side,
					reason: `按全平前数量分配累计净盈亏 ${totalPnl.toFixed(4)} USDT；按本策略入场价计算 ${logicalPnl.toFixed(4)} USDT（不含资金费）`,
					orderIds: closes.map((t) => String(t.order_id)),
					cumulativeRealizedPnl: totalPnl,
					logicalRealizedPnl: logicalPnl,
					fee: totalFee,
					fundingIncluded: false,
					environment: plan.environment.id,
					costBasis: "exchange_pool",
					allocationMethod: "full_pool_quantity",
				};
				const result = await tx.execute({
					sql: "UPDATE position_cycle_candidates SET status='closed_feedback',closed_at=?,realized_pnl=?,feedback_json=?,updated_at=? WHERE id=? AND status='opened' AND linked_position_uid=? AND execution_environment=?",
					args: [
						stamp,
						totalPnl,
						JSON.stringify(feedback),
						stamp,
						owner.candidate.id,
						m.positionUid,
						owner.candidate.execution_environment,
					],
				});
				if (result.rowsAffected !== 1) throw new Error("结算期间候选归属变化");
			}
			await tx.execute({
				sql: "DELETE FROM positions WHERE position_uid=?",
				args: [m.positionUid],
			});
			transitionFeedbackCount += await settlePositionCycleTransitionFeedback(
				tx,
				m.positionUid,
			);
		}
		const now = new Date().toISOString();
		for(const receipt of receipts) {
		const orderId=receipt.orderId;
		const receiptId=`q${createHash("sha256").update(JSON.stringify([id,orderId])).digest("hex").slice(0,24)}`;
		await tx.execute({
			sql: "INSERT INTO quant_order_intents(client_order_id,environment,execution,symbol,action,order_id,status,request_json,context_json,created_at,updated_at) VALUES(?,?,?,?,'close',?,'completed',?,?,?,?)",
			args: [
				receiptId,
				plan.environment.id,
				plan.environment.network,
				plan.symbol,
				orderId,
				JSON.stringify(receipt.request),
				JSON.stringify({
					fullPoolClose: {
						plan,
						positions: locals,
						allocationMethod: "full_pool_quantity",
					},
					externalObservedOrder: { orderId },
				}),
				now,
				now,
			],
		});
		await recordQuantOrderObservation(
			tx,
			{
				client_order_id: receiptId,
				environment: plan.environment.id,
				symbol: plan.symbol,
			},
			receipt.observed,
		);
		}
		assertQuantEnvironment(plan.environment.network, plan.environment.id);
		if(finishRace) await finishRace.finalize(tx);
		if (afterSettlement) await afterSettlement(tx);
		await tx.commit();
	} finally {
		tx.close();
	}
	if (
		!(
			await db.execute({
				sql: "SELECT 1 FROM positions WHERE symbol=? AND ABS(CAST(quantity AS REAL))>0",
				args: [plan.symbol],
			})
		).rows.length
	)
		await clearClosedPositionAuxState({
			dbClient: db,
			symbol: plan.symbol,
			resetFunding: true,
		});
	return { transitionFeedbackCount };
}
