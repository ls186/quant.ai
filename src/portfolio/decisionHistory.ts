import type { Client } from "@libsql/client";
import { quantEnvironment } from "../quant/environment";

// Project one decision per cycle. The cycle stays authoritative as receipts change.
// Guests can only access the existing public Agent summary.
export async function decisionSource(db: Pick<Client, "execute">, includePortfolio: boolean, page?: { size:number; offset:number; start?:string; end?:string; performance?:boolean }) {
	const performance = page?.performance;
	const eligible = performance ? ` AND iteration>0 AND json_valid(market_analysis)
		AND CASE WHEN json_valid(market_analysis) THEN
			trim(json_extract(market_analysis,'$.__meta.model'))<>'' AND trim(json_extract(market_analysis,'$.__meta.strategy'))<>''
			AND coalesce(json_extract(market_analysis,'$.__meta.scannerRrReviewOnly'),0)=0 END` : "";
	const legacy = performance ? `SELECT id,timestamp,actions_taken,json_extract(market_analysis,'$.__meta.model') model,
		json_extract(market_analysis,'$.__meta.strategy') strategy,NULL usage,NULL receipt,0 errors FROM agent_decisions`
		: "SELECT id,timestamp,iteration,decision,actions_taken,market_analysis,account_value,positions_count,NULL AS portfolio FROM agent_decisions";
	if (!includePortfolio || !(await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ai_portfolio_cycles'")).rows.length)
		return { sql: "(" + legacy + " WHERE 1" + eligible + ")", args: [] as string[] };
	const env = quantEnvironment().id;
	if (!page) return {sql: project(legacy, ""), args: [env]};
	// Take the newest keys from each index before decoding snapshot JSON.
	// Restrict both arms first so deep pages don't materialize earlier payloads.
	const filters = (column:string, ms:boolean) => {
		const clauses = [], args: (number|string)[] = [];
		for (const [value,op] of [[page.start,">="],[page.end,"<="]] as const) {
			if (!value) continue;
			clauses.push(`${column} ${op} ${ms ? "?" : "julianday(?)"}`);
			args.push(ms ? Date.parse(value) : value);
		}
		return {sql: clauses.length ? " AND "+clauses.join(" AND ") : "", args};
	};
	const old = filters("julianday(timestamp)",false), current = filters("as_of",true);
	old.sql += eligible;
	if (performance) current.sql += " AND mode='execute' AND trim(model)<>''";
	const take = page.size + page.offset;
	const keys = `WITH picked AS MATERIALIZED (
		SELECT * FROM (SELECT id, julianday(timestamp) instant, 0 kind FROM agent_decisions
			WHERE 1${old.sql} ORDER BY julianday(timestamp) DESC,id DESC LIMIT ?)
		UNION ALL
		SELECT * FROM (SELECT id, julianday(as_of/1000.0,'unixepoch') instant, 1 kind FROM ai_portfolio_cycles
			WHERE environment=?${current.sql} ORDER BY as_of DESC,id DESC LIMIT ?)
		ORDER BY instant DESC,kind DESC,id DESC LIMIT ? OFFSET ?)`;
	const oldPage = legacy+" WHERE id IN (SELECT id FROM picked WHERE kind=0)";
	const selected = performance ? `(${oldPage} UNION ALL
		SELECT 'portfolio:'||c.id,strftime('%Y-%m-%dT%H:%M:%fZ',c.as_of/1000.0,'unixepoch'),'[]',c.model,'portfolio',c.usage,
			(SELECT a.receipt FROM ai_portfolio_actions a WHERE a.cycle_id=c.id AND a.action='select'
				AND a.status IN ('settled','partially_filled') AND c.status=a.status LIMIT 1),
			(SELECT count(*) FROM ai_portfolio_actions a WHERE a.cycle_id=c.id AND a.status IN ('failed','error'))
		FROM ai_portfolio_cycles c WHERE c.environment=? AND c.id IN (SELECT id FROM picked WHERE kind=1))`
		: project(oldPage," AND c.id IN (SELECT id FROM picked WHERE kind=1)");
	return {
		sql: `(${keys} SELECT * FROM ${selected})`,
		args: [...old.args,take,env,...current.args,take,page.size,page.offset,env],
		count: { sql: `SELECT (SELECT count(*) FROM agent_decisions WHERE 1${old.sql}) +
			(SELECT count(*) FROM ai_portfolio_cycles WHERE environment=?${current.sql}) total`,
			args: [...old.args,env,...current.args] },
	};
}

function project(legacy:string, restrict:string) {
	return `(${legacy} UNION ALL
			SELECT 'portfolio:' || c.id, strftime('%Y-%m-%dT%H:%M:%fZ', c.as_of / 1000.0, 'unixepoch'),
				CAST(c.cycle AS INTEGER),
				'组合决策 portfolio · ' || c.mode || ' · ' ||
				COALESCE(json_extract(q.value,'$.quote.symbol') || ' ' || json_extract(q.value,'$.quote.side'),
					json_extract(c.proposal,'$.preferred'), '—') || ' · ' || c.status ||
				' · ' || COALESCE(c.reason,'') || ' · ' || COALESCE(c.model,''),
				'[]', json_object('cycle',c.id,
					'trigger',CASE WHEN json_type(c.snapshot,'$.signalBatch')='object' THEN '扫描触发 scanner' END,
					'signals',(SELECT group_concat(json_extract(value,'$.symbol')) FROM json_each(c.snapshot,'$.signalBatch.signals')),
					'symbols',(SELECT group_concat(json_extract(value,'$.quote.symbol')) FROM json_each(c.snapshot,'$.candidates'))),
				json_extract(c.snapshot,'$.account.equity'),json_extract(c.snapshot,'$.account.held'),
				json_object('id',c.id,'mode',c.mode,'model',c.model,'status',c.status,'reason',c.reason,
					'source',CASE WHEN json_type(c.snapshot,'$.signalBatch')='object' THEN 'scanner'
						WHEN c.cycle LIKE 'recheck-%' THEN 'recheck' WHEN c.cycle NOT GLOB '*[^0-9]*' THEN 'periodic' ELSE 'review' END,
					'fee',json_extract(CASE WHEN json_valid(a.receipt) THEN a.receipt END,'$.fee'),
					'triggerSymbols',(SELECT group_concat(json_extract(value,'$.symbol'), ' / ') FROM json_each(c.snapshot,'$.signalBatch.signals')),
					'choice',json_extract(c.proposal,'$.preferred'),'symbol',json_extract(q.value,'$.quote.symbol'),
					'side',json_extract(q.value,'$.quote.side'),'latency',json_extract(c.usage,'$.latencyMs'),
					'quantity',json_extract(CASE WHEN json_valid(a.receipt) THEN a.receipt END,'$.quantity'),'price',json_extract(CASE WHEN json_valid(a.receipt) THEN a.receipt END,'$.price'),
					'stop',json_extract(CASE WHEN json_valid(a.receipt) THEN a.receipt END,'$.stopPrice'),'gap',json_extract(CASE WHEN json_valid(a.receipt) THEN a.receipt END,'$.protectionGapMs'),
					'localNet',(SELECT SUM(t.pnl) FROM trades t WHERE t.position_uid=json_extract(CASE WHEN json_valid(a.receipt) THEN a.receipt END,'$.uid')
						AND t.type='close' AND t.status='filled'))
			FROM ai_portfolio_cycles c
			LEFT JOIN json_each(c.snapshot,'$.candidates') q ON json_extract(q.value,'$.id')=json_extract(c.proposal,'$.preferred')
			LEFT JOIN ai_portfolio_actions a ON a.cycle_id=c.id AND a.rowid=(
				SELECT min(e.rowid) FROM ai_portfolio_actions e WHERE e.cycle_id=c.id AND e.action='select')
			WHERE c.environment=?${restrict})`;
}
