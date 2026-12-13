import type { Client } from "@libsql/client";
import type { PortfolioSnapshot } from "./snapshot";
import type { Verdict } from "./planner";
import { adjudicate } from "./planner";
import { configuration } from "./store";
import { assertNoPending } from "./admission";
import { digest } from "./policy";
import { positionFingerprint } from "../services/decisionDispatch";
import { quantEnvironment } from "../quant/environment";

export function executionAvailable() {
	const env = quantEnvironment();
	return (
		env.exchange === "binance" &&
		env.network === "testnet" &&
		env.account !== "unconfigured" &&
		process.env.BINANCE_USE_TESTNET === "true"
	);
}
export async function assertBookUnchanged(
	db: Pick<Client, "execute">,
	s: PortfolioSnapshot,
) {
	const rows = (
		await db.execute(
			"SELECT * FROM positions WHERE ABS(CAST(quantity AS REAL))>0",
		)
	).rows;
	if (
		rows.length !== s.holdings.length ||
		rows.some(
			(r) =>
				!s.holdings.some(
					(p) =>
						p.uid === r.position_uid &&
						p.fingerprint === positionFingerprint(r),
				),
		)
	)
		throw Error("portfolio_inventory_changed");
}
export async function assertRevision(
	db: Pick<Client, "execute">,
	s: PortfolioSnapshot,
	now: number,
) {
	const cfg = await configuration(db);
	if (
		!executionAvailable() ||
		s.environment !== quantEnvironment().id ||
		cfg.epoch !== s.epoch ||
		s.policy.mode !== "execute" ||
		digest(cfg.policy) !== s.policyHash ||
		now >= s.expiresAt ||
		now < s.asOf
	)
		throw Error("execution_scope_changed");
}
export async function reserveEntry(
	db: Client,
	s: PortfolioSnapshot,
	v: Verdict,
	now = Date.now(),
) {
	const verified = adjudicate(s, v.plan, now);
	if (!verified.entry || digest(verified) !== digest(v))
		throw Error("unbound_entry");
	const { candidate, sizing } = verified.entry;
	const q = candidate.quote;
	const id =
		"pf" + digest([s.environment, s.snapshotId, candidate.id]).slice(0, 28);
	const tx = await db.transaction("write");
	try {
		await assertRevision(tx, s, now);
		await assertBookUnchanged(tx, s);
		const writer = await tx.execute({
			sql: "SELECT 1 FROM system_config WHERE key=? AND json_extract(value,'$.until')>?",
			args: ["entry-writer:" + s.environment, now],
		});
		if (writer.rows.length) throw Error("risk_writer_busy");
		const active = await tx.execute({
			sql: "SELECT id FROM account_risk_reservations WHERE environment=? AND status NOT IN ('released','settled')",
			args: [s.environment],
		});
		if (active.rows.length || s.orders.length)
			throw Error("risk_reservation_pending");
		await assertNoPending(tx, s.environment, true);
		const claim = await tx.execute({
			sql: "UPDATE ai_portfolio_cycles SET status='reserved',updated=? WHERE id=? AND status='validated' AND proposal=? AND snapshot=?",
			args: [now, s.snapshotId, JSON.stringify(v.plan), JSON.stringify(s)],
		});
		if (!claim.rowsAffected) throw Error("cycle_consumed");
		await tx.execute({
			sql: `INSERT INTO account_risk_reservations
    (id,environment,owner,cycle_id,symbol,side,notional,risk,margin,quantity,remaining,status,created,updated)
    VALUES(?,?,'ai',?,?,?,?,?,?,?,?,'reserved',?,?)`,
			args: [
				id,
				s.environment,
				s.snapshotId,
				q.symbol,
				q.side,
				sizing.notional,
				sizing.risk,
				sizing.margin,
				sizing.quantity,
				sizing.quantity,
				now,
				now,
			],
		});
		const action = await tx.execute({
			sql: "UPDATE ai_portfolio_actions SET intent_id=?,status='reserved',updated=? WHERE cycle_id=? AND target=? AND action='select' AND status='validated'",
			args: [id, now, s.snapshotId, "candidate:" + candidate.id],
		});
		if (!action.rowsAffected) throw Error("action_missing");
		await tx.commit();
		return id;
	} catch (e) {
		await tx.rollback();
		throw e;
	} finally {
		tx.close();
	}
}
export async function markSending(
	db: Client,
	s: PortfolioSnapshot,
	id: string,
	request: { intent: string; size: number; price: number; leverage: number },
) {
	const tx = await db.transaction("write");
	try {
		const now = Date.now();
		await assertRevision(tx, s, now);
		await assertBookUnchanged(tx, s);
		const row = await tx.execute({
			sql: "UPDATE account_risk_reservations SET status='sending',revision=revision+1,updated=? WHERE id=? AND cycle_id=? AND status='reserved' AND quantity>=?",
			args: [now, id, s.snapshotId, Math.abs(request.size)],
		});
		if (!row.rowsAffected) throw Error("reservation_unavailable");
		await tx.execute({
			sql: "UPDATE ai_portfolio_actions SET status='sending',receipt=?,updated=? WHERE intent_id=?",
			args: [JSON.stringify(request), now, id],
		});
		await tx.execute({
			sql: "UPDATE ai_portfolio_cycles SET status='sending',updated=? WHERE id=?",
			args: [now, s.snapshotId],
		});
		await tx.commit();
	} catch (e) {
		await tx.rollback();
		throw e;
	} finally {
		tx.close();
	}
}
export async function finishReservation(
	db: Client,
	id: string,
	from: string[],
	status: "released" | "settled" | "uncertain",
	reason: string,
	receipt?: unknown,
) {
	const now = Date.now();
	const tx = await db.transaction("write");
	try {
		const row = (
			await tx.execute({
				sql: "SELECT cycle_id,status FROM account_risk_reservations WHERE id=?",
				args: [id],
			})
		).rows[0];
		if (!row || !from.includes(String(row.status))) {
			await tx.commit();
			return false;
		}
		await tx.execute({
			sql: "UPDATE account_risk_reservations SET status=?,remaining=CASE WHEN ?='uncertain' THEN remaining ELSE 0 END,revision=revision+1,updated=? WHERE id=?",
			args: [status, status, now, id],
		});
		await tx.execute({
			sql: "UPDATE ai_portfolio_cycles SET status=?,reason=?,updated=? WHERE id=?",
			args: [status, reason, now, row.cycle_id],
		});
		await tx.execute({
			sql: "UPDATE ai_portfolio_actions SET status=?,receipt=COALESCE(?,receipt),updated=? WHERE intent_id=?",
			args: [status, receipt ? JSON.stringify(receipt) : null, now, id],
		});
		await tx.commit();
		return true;
	} catch (e) {
		await tx.rollback();
		throw e;
	} finally {
		tx.close();
	}
}
