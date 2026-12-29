import type { FinalAuthorization } from "../services/dispatchSafety";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { Client } from "@libsql/client";
import { quantEnvironment } from "../quant/environment";
import { OrderNotSubmittedError } from "../services/orderSubmissionError";
import { configuration, initPortfolio } from "./store";
import { getDecisionExecutionState } from "../utils/decisionExecutionContext";
export async function staleDecision(db: Client) {
	const state = getDecisionExecutionState();
	if (!state || portfolioApproval.getStore()) return false;
	const cfg = await configuration(db);
	const current =
		(
			await db.execute(
				"SELECT value FROM system_config WHERE key='operation_mode'",
			)
		).rows[0]?.value === "trading_loop"
			? "trading_loop"
			: "market_scanner";
	return (
		!!state.revoked ||
		(state.operationMode !== undefined && current !== state.operationMode) ||
		(state.decisionEpoch !== undefined && cfg.epoch !== state.decisionEpoch) ||
		(current === "trading_loop" && cfg.policy.mode !== "legacy")
	);
}

export type Approval = {
	resting?: { cycle: string; epoch: string };
	id: string;
	symbol: string;
	side: string;
	stop: number;
	takeProfit?: number;
	price: number;
	range?: [number, number];
	quantity: number;
	leverage: number;
	beforeQuote?: () => Promise<void>;
	onQuoteRejection?: (evidence: import("./executionDiagnostics").QuoteRejection) => void;
	beforeLeverage: () => Promise<void>;
	beforeSend: (
		intent: string,
		size: number,
		price: number,
		leverage: number,
		finalCheck: () => Promise<FinalAuthorization>,
	) => Promise<void>;
};
export const portfolioApproval = new AsyncLocalStorage<Approval>();
export const portfolioExitCheck = new AsyncLocalStorage<() => Promise<void>>();
const duration = 120_000;
export type Admission = {
	check: (reader?: Pick<Client, "execute">) => Promise<void>;
	release: () => Promise<void>;
};

export async function assertNoPending(
	db: Pick<Client, "execute">,
	env: string,
	exclusive = false,
) {
	const tables = new Set(
		(
			await db.execute("SELECT name FROM sqlite_master WHERE type='table'")
		).rows.map((r) => r.name),
	);
	if (
		tables.has("position_action_intents") &&
		(
			await db.execute(
				"SELECT 1 FROM position_action_intents WHERE status NOT IN ('committed','failed') LIMIT 1",
			)
		).rows.length
	)
		throw new OrderNotSubmittedError("action_pending");
	if (
		tables.has("quant_order_intents") &&
		(
			await db.execute(
				"SELECT 1 FROM quant_order_intents WHERE status NOT IN ('completed','unfilled','aborted') LIMIT 1",
			)
		).rows.length
	)
		throw new OrderNotSubmittedError("quant_pending");
	if (tables.has("llm_resting_orders")) {
		const restingCols = new Set(
			(await db.execute("PRAGMA table_info(llm_resting_orders)")).rows.map((r) => String(r.name)),
		);
		const ownerExpr = restingCols.has("owner")
			? restingCols.has("intent_note")
				? "COALESCE(NULLIF(owner,''), CASE WHEN COALESCE(intent_note,'') LIKE '%midterm_4h%' THEN 'midterm_4h_trend' ELSE '' END)"
				: "COALESCE(owner,'')"
			: restingCols.has("intent_note")
				? "CASE WHEN COALESCE(intent_note,'') LIKE '%midterm_4h%' THEN 'midterm_4h_trend' ELSE '' END"
				: "''";
		if (
			(
				await db.execute({
					sql: `SELECT 1 FROM llm_resting_orders WHERE environment=? AND (status IN ('uncertain','preparing') OR (status='open' AND ${ownerExpr}<>'midterm_4h_trend' AND ?=1)) LIMIT 1`,
					args: [env, exclusive ? 1 : 0],
				})
			).rows.length
		)
			throw new OrderNotSubmittedError("resting_pending");
	}
	if (
		tables.has("tokenized_stock_resting_orders") &&
		(
			await db.execute({
				sql: "SELECT 1 FROM tokenized_stock_resting_orders WHERE environment=? AND status IN ('uncertain','preparing') LIMIT 1",
				args: [env],
			})
		).rows.length
	)
		throw new OrderNotSubmittedError("tokenized_resting_pending");
}
// Account-wide writer, not a symbol lock. Every increase rechecks ownership
// at the adapter boundary. Expiring a writer never frees a submitted reservation.
export async function acquireAdmission(
	db: Client,
	owner: string,
	requestId?: string,
): Promise<Admission> {
	const environment = quantEnvironment().id;
	const key = "entry-writer:" + environment;
	const token = randomUUID();
	const now = Date.now();
	await initPortfolio(db);
	const tx = await db.transaction("write");
	try {
		const active = await tx.execute({
			sql: "SELECT id FROM account_risk_reservations WHERE environment=? AND status NOT IN ('released','settled') AND id<>? LIMIT 1",
			args: [environment, requestId ?? ""],
		});
		if (active.rows.length)
			throw new OrderNotSubmittedError("risk_reservation_pending");
		if (owner !== "portfolio_recovery")
			await assertNoPending(tx, environment, !!requestId);
		const insert = await tx.execute({
			sql: `INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at
     WHERE json_extract(system_config.value,'$.until')<=?`,
			args: [
				key,
				JSON.stringify({ token, owner, until: now + duration }),
				new Date(now).toISOString(),
				now,
			],
		});
		if (insert.rowsAffected !== 1)
			throw new OrderNotSubmittedError("risk_writer_busy");
		await tx.commit();
	} catch (e) {
		await tx.rollback();
		throw e;
	} finally {
		tx.close();
	}
	let lost = false;
	const check = async (reader: Pick<Client, "execute"> = db) => {
		const current = await reader.execute({
			sql: "SELECT json_extract(value,'$.until') AS expiry FROM system_config WHERE key=? AND json_extract(value,'$.token')=?",
			args: [key, token],
		});
		if (
			lost ||
			quantEnvironment().id !== environment ||
			!(Number(current.rows[0]?.expiry) > Date.now() + 1000)
		)
			throw new OrderNotSubmittedError("risk_writer_expired");
	};
	const timer = setInterval(() => {
		const t = Date.now();
		void db
			.execute({
				sql: "UPDATE system_config SET value=json_set(value,'$.until',?) WHERE key=? AND json_extract(value,'$.token')=? AND json_extract(value,'$.until')>?",
				args: [t + duration, key, token, t],
			})
			.then((r) => {
				if (!r.rowsAffected) lost = true;
			})
			.catch(() => {
				lost = true;
			});
	}, 30000);
	timer.unref();
	return {
		check,
		release: async () => {
			lost = true;
			clearInterval(timer);
			await db.execute({
				sql: "DELETE FROM system_config WHERE key=? AND json_extract(value,'$.token')=?",
				args: [key, token],
			});
		},
	};
}
