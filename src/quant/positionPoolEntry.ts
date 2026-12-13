import type { Client } from "@libsql/client";
import { validateExchangePositions } from "../utils/positionStateUtils";
import {
	poolNear,
	poolFillGross,
	poolExchangeState,
	checkedPoolFills,
	newPoolFills,
	validatePositionPoolSnapshot,
	type PoolClient,
	type PositionPoolSnapshot,
} from "./positionPoolProof";
import { proveOpeningFills } from "./openFillProof";
import { inspectRecoveryOrder } from "./orderObservation";
import {proveTerminalExitOrders} from "./terminalExitOrders";

/** Some exchange adapters set leverage for the whole contract. Never change existing exposure incidentally. */
export async function existingContractLeverage(
	db: Client,
	client: PoolClient,
	symbol: string,
): Promise<number | undefined> {
	const all = await client.getPositions(2, { forceRefresh: true });
	validateExchangePositions(all);
	const positions = all.filter(
		(row) => row.contract === `${symbol}_USDT` && Number(row.size) !== 0,
	);
	const rows = (
		await db.execute({
			sql: "SELECT * FROM positions WHERE symbol=? AND ABS(CAST(quantity AS REAL))>0",
			args: [symbol],
		})
	).rows;
	if (!positions.length && !rows.length) return;
	const leverage = Number(positions[0]?.leverage);
	if (
		!positions.length ||
		!rows.length ||
		!Number.isFinite(leverage) ||
		leverage < 1 ||
		positions.some((row) => !poolNear(Number(row.leverage), leverage)) ||
		rows.some((row) => !poolNear(Number(row.leverage), leverage))
	)
		throw new Error("已有仓位共享杠杆不可核验，禁止新订单改动原仓杠杆");
	for (const side of ["long", "short"] as const) {
		const state = poolExchangeState(all, symbol, side);
		if (
			!poolNear(
				state.quantity,
				rows
					.filter((row) => row.side === side)
					.reduce((sum, row) => sum + Number(row.quantity), 0),
			)
		)
			throw new Error("已有仓位数量未完成对账，禁止调整杠杆或叠加新仓");
	}
	return leverage;
}

export async function provePositionPoolEntry(
	client: PoolClient & {
		getOrder?: (id: string, contract: string) => Promise<any>;
	},
	plan: PositionPoolSnapshot,
	orderId: string,
	quantity: number,
	leverage: number,
	allowFollowingFullExit: boolean | "sole_bridge_exits" = false,
) {
	validatePositionPoolSnapshot(plan);
	if (!client.getExecutionFills)
		throw new Error("合并仓位入场缺少逐笔成交接口");
	const endTime = Date.now();
	const all = checkedPoolFills(
		await client.getExecutionFills(`${plan.symbol}_USDT`, {
			startTime: plan.startTime,
			endTime,
		}),
		plan.symbol,
		plan.side,
		plan.startTime,
		endTime,
	);
	const added = newPoolFills(plan, all);
	const exits = added.filter((fill) => fill.orderId !== orderId);
	if (exits.length && !allowFollowingFullExit)
		throw new Error("合并仓位入场期间出现其他未归属成交");
	const entry = proveOpeningFills(added, {
		orderId,
		contract: `${plan.symbol}_USDT`,
		side: plan.side,
		startTime: plan.startTime,
		endTime,
		filledSize: quantity,
	});
	const state = poolExchangeState(
		await client.getPositions(2, { forceRefresh: true }),
		plan.symbol,
		plan.side,
	);
	const cost =
		(plan.exchangeQuantity * plan.exchangeEntryPrice +
			entry.quantity * entry.price) /
		(plan.exchangeQuantity + entry.quantity);
	if (exits.length) {
		const total = plan.exchangeQuantity + entry.quantity,
			contract = `${plan.symbol}_USDT`;
		const boundary = Math.max(...entry.fills.map((fill) => fill.timestamp));
		const soleBridge=allowFollowingFullExit==="sole_bridge_exits"&&plan.members.length===1;
		const baselineIds = new Set(plan.baselineFills.map((fill) => fill.id));
		const priorBoundary = Math.max(
			...all
				.filter((fill) => baselineIds.has(fill.id))
				.map((fill) => fill.timestamp),
		);
		if (
			!["okx", "binance"].includes(plan.environment.exchange) ||
			!client.getOrder ||
			(!soleBridge && state.quantity !== 0) ||
			entry.fills.some((fill) => fill.timestamp <= priorBoundary) ||
			plan.members.some((member) => !poolNear(member.leverage, leverage)) ||
			(!soleBridge && new Set(exits.map((fill) => fill.orderId)).size !== 1) ||
			exits.some(
				(fill) =>
					fill.side !== (plan.side === "long" ? "sell" : "buy") ||
					fill.timestamp <= boundary,
			) ||
			!poolNear(
				exits.reduce((sum, fill) => sum + fill.quantity, 0),
				total-(soleBridge?state.quantity:0),
			)
		)
			throw new Error("加仓后的外部全平成交、时间顺序或空仓状态不可核验");
		for (const fill of exits)
			poolFillGross(fill, { ...plan, exchangeEntryPrice: cost });
		if(soleBridge){
			if(state.quantity<0||state.quantity>=total||
				(state.quantity>0&&(!poolNear(state.price,cost)||!poolNear(state.leverage,leverage))))
				throw new Error("bridge_exit_remaining_cost_conflict");
			await proveTerminalExitOrders(client,contract,plan.side,exits,boundary);
		}else{
		const order = await client.getOrder(exits[0].orderId, contract);
		const observed = inspectRecoveryOrder(
			order,
			{
				contract,
				size: total * (plan.side === "long" ? -1 : 1),
				price: 0,
				reduceOnly: true,
			},
			exits[0].orderId,
		);
		if (!observed.isTerminal || !poolNear(observed.filledSize, total))
			throw new Error("加仓后的外部全平订单尚未确认终态");
		}
	} else if (
		!poolNear(state.quantity, plan.exchangeQuantity + entry.quantity) ||
		!poolNear(state.price, cost) ||
		!poolNear(state.leverage, leverage) ||
		plan.members.some((member) => !poolNear(member.leverage, leverage))
	)
		throw new Error("新增成交与合并仓数量、成本或共享杠杆不一致");
	const info = await client.getContractInfo(`${plan.symbol}_USDT`);
	if (
		!poolNear(
			Number(info.quantoMultiplier ?? info.quanto_multiplier),
			plan.multiplier,
		)
	)
		throw new Error("入场合约乘数与原仓不一致");
	return { ...entry, followingFullExit: exits.length > 0 };
}
