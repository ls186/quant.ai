import type { Client } from "@libsql/client";
import { quantEnvironment } from "../quant/environment";
import { configuration } from "./store";

// This read must not bootstrap trading tables, query an exchange or expose raw model responses.
export async function portfolioMonitor(db: Client) {
	const { id, network } = quantEnvironment();
	const { policy } = await configuration(db);
	const schema = new Set((await db.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map(r=>r.name));
	const latest = schema.has("ai_portfolio_cycles") ? (await db.execute({
		sql: `SELECT c.id,c.as_of,c.mode,c.status,c.reason,c.model,
          c.cycle, json_extract(c.snapshot,'$.signalBatch.signals') signals,
          json_extract(c.usage,'$.latencyMs') latency,
          json_extract(c.proposal,'$.preferred') choice,
          json_extract(c.snapshot,'$.candidates') candidates,
          json_extract(c.snapshot,'$.account.held') held,
          json_extract(c.snapshot,'$.account.reserved') reserved,
          json_extract(a.receipt,'$.quantity') quantity,
          json_extract(a.receipt,'$.price') price,
          json_extract(a.receipt,'$.stopPrice') stop,
          json_extract(a.receipt,'$.protectionGapMs') gap,
          json_extract(a.receipt,'$.uid') uid
        FROM ai_portfolio_cycles c LEFT JOIN ai_portfolio_actions a
          ON a.cycle_id=c.id AND a.action='select'
        WHERE c.environment=? ORDER BY c.as_of DESC LIMIT 50`,
		args:[id],
	})).rows : [];
	const rows = latest.map(r=>{
		const candidates = JSON.parse(String(r.candidates??"[]"));
		const quote = candidates.find((c:{id:string})=>c.id===r.choice)?.quote;
		const filled = !!r.uid && Number(r.quantity)>0;
		return {
			id:r.id, at:r.as_of, mode:r.mode, model:r.model, latency:r.latency,
			source:r.signals?"scanner":String(r.cycle).startsWith("recheck-")?"recheck":/^\d+$/.test(String(r.cycle))?"periodic":"review",
			triggers:JSON.parse(String(r.signals??"[]")).map((s:{symbol:string})=>s.symbol),
			symbol:quote?.symbol??null,side:quote?.side??null,
			choice:quote?"select":r.choice==="cash"?"cash":r.choice==="keep"?"keep":null,
			status:r.status, reason:r.reason, count:candidates.length,
			filled, quantity:filled?r.quantity:null, price:filled?r.price:null,
			stop:r.stop, gap:r.gap,
		};
	});
	const uids = [...new Set(latest.map(r=>r.uid).filter((uid):uid is string=>typeof uid==="string"&&uid.length>0))];
	const pnl = uids.length && schema.has("trades") ? (await db.execute({
		sql:`SELECT SUM(pnl) AS net FROM trades WHERE type='close' AND status='filled' AND position_uid IN (${uids.map(()=>"?").join(",")})`,
		args:uids,
	})).rows[0].net : null;
	return {
		network, mode:policy.mode, trigger:policy.trigger??"periodic", rows, net:pnl, held:latest[0]?.held??null, reserved:latest[0]?.reserved??null,
		at:latest[0]?.as_of??null, cycles:rows.length, calls:rows.filter(r=>r.model).length,
		entries:rows.filter(r=>r.filled).length,
	};
}
