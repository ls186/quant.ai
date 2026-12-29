import { withRecheckStatus } from "./recheckStatus";
import type { Client } from "@libsql/client";
import { quantEnvironment } from "../quant/environment";
import { auditActionsSql, auditCycle, portfolioWindow } from "./audit";
import { configuration } from "./store";

// This read must not bootstrap trading tables, query an exchange or expose raw model responses.
export async function portfolioMonitor(db: Client) {
	const { id, network } = quantEnvironment();
	const { policy } = await configuration(db);
	const schema = new Set((await db.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map(r=>r.name));
	const latest = schema.has("ai_portfolio_cycles") ? (await db.execute({
		sql: `SELECT c.id,c.as_of,c.mode,c.status,c.reason,c.model,
          c.cycle, c.proposal, json_extract(c.snapshot,'$.signalBatch.signals') signals,
          json_extract(c.usage,'$.latencyMs') latency,
          json_extract(c.proposal,'$.preferred') choice,
          json_extract(c.snapshot,'$.candidates') candidates,
          json_extract(c.snapshot,'$.account.held') held,
          json_extract(c.snapshot,'$.account.reserved') reserved,
          json_extract(c.snapshot,'$.blocks') blocks, ${auditActionsSql} actions
        FROM ai_portfolio_cycles c
        WHERE c.environment=? ORDER BY c.as_of DESC,c.id DESC LIMIT ?`,
		args:[id, portfolioWindow],
	})).rows : [];
	const seen = new Set<string>();
	const rows = latest.map(r=>{
		const candidates = JSON.parse(String(r.candidates??"[]"));
		const quote = candidates.find((c:{id:string})=>c.id===r.choice)?.quote;
		const {audit, receipt} = auditCycle({
			id:r.id, status:r.status, reason:r.reason, mode:r.mode, plan:r.proposal, candidates,
			blocks:JSON.parse(String(r.blocks ?? "[]")), actions:JSON.parse(String(r.actions)),
		}, seen);
		const { filled } = audit;
		return {
			id:r.id, at:r.as_of, mode:r.mode, model:r.model, latency:r.latency,
			source:r.signals?"scanner":String(r.cycle).startsWith("recheck-")?"recheck":/^\d+$/.test(String(r.cycle))?"periodic":"review",
			triggers:JSON.parse(String(r.signals??"[]")).map((s:{symbol:string})=>s.symbol),
			symbol:quote?.symbol??null,side:quote?.side??null,
			choice:quote?"select":r.choice==="cash"?"cash":r.choice==="keep"?"keep":null,
			status:r.status, reason:r.reason, count:candidates.length,
			audit, filled, quantity:filled?receipt?.quantity:null, price:filled?receipt?.price:null,
			stop:receipt?.stopPrice ?? null, gap:receipt?.protectionGapMs ?? null,
		};
	});
	const uids = [...seen];
	const pnl = uids.length && schema.has("trades") ? (await db.execute({
		sql:`SELECT SUM(pnl) AS net FROM trades WHERE type='close' AND status='filled' AND position_uid IN (${uids.map(()=>"?").join(",")})`,
		args:uids,
	})).rows[0].net : null;
	return {
		network, mode:policy.mode, trigger:policy.trigger??"periodic", rows:await withRecheckStatus(db,rows), net:pnl, held:latest[0]?.held??null, reserved:latest[0]?.reserved??null,
		at:latest[0]?.as_of??null, cycles:rows.length, calls:rows.filter(r=>r.model).length,
		entries:rows.filter(r=>r.filled).length,
	};
}
