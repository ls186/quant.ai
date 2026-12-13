import { createHash } from "node:crypto";
import type { Client, Row } from "@libsql/client";
import type { QuantOrderIntent } from "./orderJournal";
import { initQuantStorage } from "./storage";
import { assertQuantEnvironment, quantEnvironment } from "./environment";
import {
	checkedPoolFills,
	poolExchangeState,
	poolNear,
	poolPositions,
	positionPoolHistory,
	provePoolSnapshotEvidence,
	validatePositionPoolPlan,
	type PoolClient,
	type PoolSnapshotEvidence,
	type PositionPoolClosePlan,
} from "./positionPoolProof";

export interface EmergencyPoolCapture extends PoolSnapshotEvidence {
	version: 1;
	targetPositionUid: string;
	capturedAt: number;
	queryStart: number;
}

/** No exchange history calls before emergency submission. Missing evidence must not block risk reduction. */
export async function captureEmergencyPool(
	db: Client,
	target: Row,
	exchangePosition: unknown,
	multiplier: number,
): Promise<EmergencyPoolCapture | undefined> {
	const environment = quantEnvironment();
	if (!["okx", "binance"].includes(environment.exchange)) return;
	await initQuantStorage(db);
	const symbol = String(target.symbol),
		side = String(target.side);
	const rows = await poolPositions(db, symbol, side);
	const previous = await positionPoolHistory(
		db,
		symbol,
		rows.map((row) => String(row.position_uid)),
	);
	if (rows.length < 2 && !previous.length) return;
	const state = poolExchangeState([exchangePosition], symbol, side);
	if (
		!rows.some((row) => row.position_uid === target.position_uid) ||
		!poolNear(
			state.quantity,
			rows.reduce((sum, row) => sum + Number(row.quantity), 0),
		) ||
		rows.some(
			(row) =>
				row.exchange !== environment.exchange ||
				!poolNear(Number(row.leverage), state.leverage),
		) ||
		!Number.isFinite(multiplier) ||
		multiplier <= 0
	)
		throw new Error(
			"应急清仓前同侧成员或交易所快照不一致，仅执行降险，成交保留待核对",
		);
	const owners = [
		...new Set([
			...rows.map((row) => String(row.position_uid)),
			...previous.flatMap((plan) =>
				plan.members.map((member) => member.positionUid),
			),
		]),
	];
	const trades = (
		await db.execute({
			sql: `SELECT * FROM trades WHERE symbol=? AND side=? AND status='filled' AND position_uid IN (${owners.map(() => "?").join(",")})`,
			args: [symbol, side, ...owners],
		})
	).rows;
	const queryStart = Math.min(
		...rows.map((row) => Date.parse(String(row.opened_at)) - 60000),
		...previous.map((plan) => plan.startTime),
	);
	if (!Number.isSafeInteger(queryStart))
		throw new Error("应急共享仓缺少入场时间");
	return {
		version: 1,
		environment,
		rows,
		previous,
		trades,
		state,
		multiplier,
		targetPositionUid: String(target.position_uid),
		queryStart,
		capturedAt: Date.now(),
	};
}

const digest = (value: unknown) =>
	createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Once actual executions are available, retain an immutable plan and reuse normal pooled settlement. */
export async function resolveEmergencyPoolPlan(
	db: Client,
	client: PoolClient,
	intent: QuantOrderIntent,
	orderId: string,
): Promise<PositionPoolClosePlan> {
	const context = JSON.parse(intent.context_json),
		capture = context.emergencyPool as EmergencyPoolCapture;
	if (
		!capture ||
		capture.version !== 1 ||
		context.emergency !== true ||
		intent.action !== "close" ||
		!capture.rows.length ||
		capture.environment.id !== intent.environment ||
		capture.environment.network !== intent.execution ||
		context.position?.position_uid !== capture.targetPositionUid ||
		capture.rows.some(
			(row) =>
				row.symbol !== intent.symbol || row.side !== context.position.side,
		) ||
		!Number.isSafeInteger(capture.queryStart) ||
		!Number.isSafeInteger(capture.capturedAt) ||
		capture.queryStart > capture.capturedAt
	)
		throw new Error("应急共享仓缺少原始清仓快照");
	assertQuantEnvironment(intent.execution, intent.environment);
	const captureHash = digest(capture);
	const existing = (
		await db.execute({
			sql: "SELECT payload FROM quant_emergency_pool_plans WHERE client_order_id=?",
			args: [intent.client_order_id],
		})
	).rows[0];
	if (existing) {
		const saved = JSON.parse(String(existing.payload));
		if (saved.captureHash !== captureHash || saved.orderId !== orderId)
			throw new Error("应急共享仓核对凭据与原委托冲突");
		validatePositionPoolPlan(saved.plan);
		return saved.plan;
	}
	if (!client.getExecutionFills) throw new Error("应急共享仓缺少成交查询能力");
	const now = Date.now(),
		side = String(context.position.side) as "long" | "short";
	const fills = checkedPoolFills(
		await client.getExecutionFills(`${intent.symbol}_USDT`, {
			startTime: capture.queryStart,
			endTime: now,
		}),
		intent.symbol,
		side,
		capture.queryStart,
		now,
	);
	const closing = fills.filter((fill) => fill.orderId === orderId);
	if (
		!closing.length ||
		closing.some((fill) => fill.side !== (side === "long" ? "sell" : "buy"))
	)
		throw new Error("应急平仓成交尚未取得或方向不一致");
	const boundary = Math.min(...closing.map((fill) => fill.timestamp));
	// Same-time or later operations cannot become pre-submission evidence.
	const baseline = fills.filter(
		(fill) => fill.orderId !== orderId && fill.timestamp < boundary,
	);
	const snapshot = await provePoolSnapshotEvidence(db, capture, baseline, now);
	const plan: PositionPoolClosePlan = {
		...snapshot,
		targetPositionUid: capture.targetPositionUid,
	};
	validatePositionPoolPlan(plan);
	assertQuantEnvironment(intent.execution, intent.environment);
	await db.execute({
		sql: "INSERT INTO quant_emergency_pool_plans(client_order_id,payload) VALUES(?,?)",
		args: [
			intent.client_order_id,
			JSON.stringify({ captureHash, orderId, plan }),
		],
	});
	return plan;
}
