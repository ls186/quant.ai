import {archiveSchema,readSnapshots} from "../database/portfolioArchive";
import { COUNTERFACTUAL_CASES_SCHEMA } from "./counterfactualCases";
import { ADAPTATION_SCHEMA } from "./adaptation";
import type { Client } from "@libsql/client";
import { randomUUID } from "node:crypto";
import { quantEnvironment } from "../quant/environment";
import { defaults, portfolioPolicy, type Policy } from "./policy";
import type { PortfolioSnapshot } from "./snapshot";
import type { Verdict } from "./planner";
import { entryStep, executionDiagnosticsSchema } from "./executionDiagnostics";

export const portfolioKey = "runtime:AI_PORTFOLIO";
export async function configuration(db: Pick<Client, "execute">) {
	const row = (
		await db.execute({
			sql: "SELECT value FROM system_config WHERE key=?",
			args: [portfolioKey],
		})
	).rows[0];
	if (!row) return { epoch: "initial", policy: { ...defaults } };
	const raw = JSON.parse(String(row.value));
	if (typeof raw.epoch !== "string" || !raw.epoch)
		throw Error("invalid_portfolio_epoch");
	const policy = portfolioPolicy.parse(raw.policy);
	const env = quantEnvironment();
	if (
		policy.mode === "execute" &&
		(raw.environment !== env.id ||
			(env.network === "live" && process.env.PORTFOLIO_ALLOW_LIVE_EXECUTION !== "true"))
	)
		policy.mode = "shadow";
	return { epoch: raw.epoch as string, policy };
}
export async function saveConfiguration(
	db: Client,
	policy: Policy,
	expectedEpoch?: string,
) {
	const value = {
		epoch: randomUUID(),
		policy: portfolioPolicy.parse(policy),
		environment: quantEnvironment().id,
	};
	const now = new Date().toISOString();
	const tx = await db.transaction("write");
	try {
		const current = await configuration(tx);
		if (expectedEpoch !== undefined && current.epoch !== expectedEpoch)
			throw Error("portfolio_version_conflict");
		// Older clients may omit new settings. Never reset an explicit trigger on an unrelated save.
		value.policy.trigger ??= current.policy.trigger ?? "periodic";
		value.policy.resting ??= current.policy.resting ?? false;
		if (value.policy.counterfactualRecall === undefined && current.policy.counterfactualRecall !== undefined) {
			value.policy.counterfactualRecall = current.policy.counterfactualRecall;
		}
		for (const key of [portfolioKey, "audit:portfolio:" + value.epoch])
			await tx.execute({
				sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
				args: [key, JSON.stringify(value), now],
			});
		await tx.commit();
	} catch (e) {
		await tx.rollback();
		throw e;
	} finally {
		tx.close();
	}
	return value;
}
const initialized = new WeakMap<Client, Promise<void>>();
export function initPortfolio(db: Client) {
	let task = initialized.get(db);
	if (!task) {
		task = db
			.executeMultiple(`
   CREATE TABLE IF NOT EXISTS ai_portfolio_cycles (
    id TEXT PRIMARY KEY,environment TEXT NOT NULL,epoch TEXT NOT NULL,cycle TEXT NOT NULL,
    mode TEXT NOT NULL,as_of INTEGER NOT NULL,expires INTEGER NOT NULL,snapshot TEXT NOT NULL,
    status TEXT NOT NULL,model TEXT,usage TEXT,proposal TEXT,baseline TEXT,reason TEXT,updated INTEGER NOT NULL,
    UNIQUE(environment,epoch,cycle));
   CREATE INDEX IF NOT EXISTS portfolio_history ON ai_portfolio_cycles(environment,as_of DESC);
   CREATE TABLE IF NOT EXISTS ai_portfolio_actions(
    cycle_id TEXT NOT NULL,target TEXT NOT NULL,action TEXT NOT NULL,decision TEXT NOT NULL,
    status TEXT NOT NULL,intent_id TEXT,receipt TEXT,updated INTEGER NOT NULL,PRIMARY KEY(cycle_id,target));
   CREATE TABLE IF NOT EXISTS ai_position_theses(
    environment TEXT NOT NULL,uid TEXT NOT NULL,revision INTEGER NOT NULL,cycle_id TEXT NOT NULL,
    thesis TEXT NOT NULL,created INTEGER NOT NULL,PRIMARY KEY(environment,uid,revision));
   CREATE TABLE IF NOT EXISTS account_risk_reservations(
    id TEXT PRIMARY KEY,environment TEXT NOT NULL,owner TEXT NOT NULL,cycle_id TEXT NOT NULL,
    symbol TEXT NOT NULL,side TEXT NOT NULL,notional REAL NOT NULL,risk REAL NOT NULL,margin REAL NOT NULL,
    quantity REAL NOT NULL,remaining REAL NOT NULL,status TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 0,
    created INTEGER NOT NULL,updated INTEGER NOT NULL);
   CREATE INDEX IF NOT EXISTS active_reservations ON account_risk_reservations(environment,status);
   ${COUNTERFACTUAL_CASES_SCHEMA}
   ${ADAPTATION_SCHEMA}
   ${executionDiagnosticsSchema}
   ${archiveSchema}
  `)
			.catch((e) => {
				initialized.delete(db);
				throw e;
			});
		initialized.set(db, task);
	}
	return task;
}
export async function claimCycle(
	db: Client,
	s: PortfolioSnapshot,
	baseline: unknown,
) {
	await initPortfolio(db);
	const result = await db.execute({
		sql: `INSERT INTO ai_portfolio_cycles
 (id,environment,epoch,cycle,mode,as_of,expires,snapshot,status,baseline,updated)
 VALUES(?,?,?,?,?,?,?,?,'planning',?,?) ON CONFLICT(environment,epoch,cycle) DO NOTHING`,
		args: [
			s.snapshotId,
			s.environment,
			s.epoch,
			s.cycle,
			s.policy.mode,
			s.asOf,
			s.expiresAt,
			JSON.stringify(s),
			JSON.stringify(baseline),
			s.asOf,
		],
	});
	return result.rowsAffected === 1;
}
export async function recordPlan(
	db: Client,
	s: PortfolioSnapshot,
	v: Verdict,
	model: string,
	usage: unknown,
	now: number,
) {
	const status = s.policy.mode === "shadow" ? "shadow" : "validated";
	const tx = await db.transaction("write");
	try {
		const result = await tx.execute({
			sql: "UPDATE ai_portfolio_cycles SET status=?,proposal=?,model=?,usage=?,updated=? WHERE id=? AND status='planning' AND expires>?",
			args: [
				status,
				JSON.stringify(v.plan),
				model,
				JSON.stringify(usage ?? null),
				now,
				s.snapshotId,
				now,
			],
		});
		if (!result.rowsAffected) throw Error("plan_not_pending");
		for (const a of [...v.plan.reviews, ...v.plan.choices, ...(v.plan.orderReviews ?? [])]) {
			const target =
				"positionUid" in a
					? "position:" + a.positionUid
					: "orderId" in a ? "order:" + a.orderId : "candidate:" + a.candidateId;
			const bound =
				"positionUid" in a
					? (v.exits.find((x) => x.uid === a.positionUid) ??
						v.stopTightens.find((x) => x.uid === a.positionUid) ??
						v.adds.find((x) => x.uid === a.positionUid) ??
						null)
					: a.action === "select"
						? v.entry?.sizing
						: null;
			await tx.execute({
				sql: "INSERT INTO ai_portfolio_actions(cycle_id,target,action,decision,status,updated) VALUES(?,?,?,?,?,?)",
				args: [
					s.snapshotId,
					target,
					a.action,
					JSON.stringify({ proposal: a, bound }),
					status === "validated" && ["hold","keep","wait","reject"].includes(a.action)
						? "reviewed" : status,
					now,
				],
			});
		}
		if (v.entry && status === "validated") await entryStep(tx, s, "validation", now);
		await tx.commit();
	} catch (e) {
		await tx.rollback();
		throw e;
	} finally {
		tx.close();
	}
}
export async function history(
	db: Client,
	environment: string,
	limit = 20,
	cycleId?: string,
	filter?: { mode?: string; since?: number },
) {
	if (!(await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ai_portfolio_cycles'")).rows.length)
		return [];
	const clauses = ["environment=?"];
	const args: (string | number)[] = [environment];
	if (cycleId) {
		clauses.push("id=?");
		args.push(cycleId);
	}
	if (filter?.mode) {
		clauses.push("mode=?");
		args.push(filter.mode);
	}
	if (Number.isFinite(filter?.since)) {
		clauses.push("as_of>=?");
		args.push(Number(filter!.since));
	}
	args.push(cycleId ? 1 : limit);
	const rows = (
		await db.execute({
			sql: `SELECT * FROM ai_portfolio_cycles WHERE ${clauses.join(" AND ")} ORDER BY as_of DESC,id DESC LIMIT ?`,
			args,
		})
	).rows;
	if (!rows.length) return [];
	const allActions = (await db.execute({
		sql: `SELECT * FROM ai_portfolio_actions WHERE cycle_id IN (SELECT value FROM json_each(?))
			ORDER BY cycle_id,target`,
		args: [JSON.stringify(rows.map(row=>row.id))],
	})).rows;
	const grouped = new Map<string, typeof allActions>();
	for (const action of allActions) {
		const id = String(action.cycle_id);
		const list = grouped.get(id) ?? [];
		list.push(action);
		grouped.set(id,list);
	}
	const snapshots=await readSnapshots(db,rows);
	const safeJson = (value: unknown) => {
		if (value == null || value === "") return null;
		try {
			return JSON.parse(String(value));
		} catch {
			return null;
		}
	};
	return rows.map((row,index) => {
		const s = snapshots[index];
		const actions = grouped.get(String(row.id)) ?? [];
		return {
			id: row.id,
			asOf: row.as_of,
			updated: row.updated,
			policy: s.policy,
			signalBatch: s.signalBatch,
			source: s.signalBatch ? "scanner" : s.cycle.startsWith("recheck-") ? "recheck" : /^\d+$/.test(s.cycle) ? "periodic" : "review",
			status: row.status,
			mode: row.mode,
			model: row.model,
			reason: row.reason,
			usage: safeJson(row.usage),
			plan: safeJson(row.proposal),
			baseline: safeJson(row.baseline),
			account: s.account,
			totals: s.totals,
			blocks: s.events?.includes("review_only") && s.events.length===2 && s.blocks.includes("event_risk")
				? s.blocks.map(b=>b==="event_risk"?"review_only":b) : s.blocks,
			events:s.events,
			recheck:s.recheck,
			trigger: s.policy?.trigger ?? "periodic",
			orders: s.orders ?? [],
			excluded: s.excluded ?? [],
			holdings: s.holdings,
			candidates: s.candidates,
			actions,
		};
	});
}
