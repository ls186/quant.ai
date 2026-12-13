import type { Client, InStatement } from "@libsql/client";
import { initQuantStorage } from "./storage";
import type { TradeExitContext } from "./exitContext";
import type { PoolCostBasis } from "./positionPoolSettlement";

export interface QuantCloseInput {
	position: Record<string, unknown>;
	orderId: string;
	price: number;
	quantity: number;
	remaining: number;
	pnl: number;
	fee: number;
	fillIds?: string[];
	occurredAt?: string;
	exitContext?: TradeExitContext;
	costBasis?: PoolCostBasis;
}

export function quantCloseStatement(input: QuantCloseInput): InStatement | undefined {
	let note: any;
	try { note = JSON.parse(String(input.position.intent_note)).multiQuant; } catch { return; }
	if (!note?.strategy || !String(input.position.opened_strategy || "").startsWith("multi_quant:")) return;
	return {
		sql: "INSERT INTO quant_events(id,symbol,strategy,bar_close,execution,status,reason,payload,created_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,reason=excluded.reason,payload=excluded.payload,created_at=excluded.created_at",
		args: [`exit:live:${input.position.position_uid}:${input.orderId}`, String(input.position.symbol), String(note.strategy), Number(note.barClose) || 0,
			note.execution === "live" ? "live" : "testnet", input.remaining > 0 ? "reduced" : "closed", input.exitContext?.reason || (input.remaining > 0 ? "确认部分平仓成交" : "确认仓位全部退出"),
			JSON.stringify({ signalId: note.signalId, positionUid: input.position.position_uid, version: note.version, ruleProfile: note.ruleProfile, environment: note.environment,
				orderId: input.orderId, price: input.price, quantity: input.quantity, remaining: input.remaining, pnl: input.pnl, fee: input.fee,
				exitPolicy: note.exitPolicy, exitContext: input.exitContext,ruleVersion:note.ruleVersion,
				...(input.costBasis ? { costBasis: input.costBasis } : {}),
				...(input.fillIds ? { fillIds: input.fillIds, source: "exchange_reconciliation" } : {}) }), input.occurredAt || new Date().toISOString()],
	};
}

export async function recordQuantClose(db: Client, input: QuantCloseInput) {
	const statement = quantCloseStatement(input);
	if (!statement) return;
	await initQuantStorage(db);
	await db.execute(statement);
}
