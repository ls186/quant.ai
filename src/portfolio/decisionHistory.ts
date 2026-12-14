import type { Client } from "@libsql/client";
import { quantEnvironment } from "../quant/environment";

// Project one decision per cycle. The cycle stays authoritative as receipts change.
// Guests can only access the existing public Agent summary.
export async function decisionSource(db: Pick<Client, "execute">, includePortfolio: boolean) {
	const legacy = "SELECT id,timestamp,iteration,decision,actions_taken,market_analysis,account_value,positions_count,NULL AS portfolio FROM agent_decisions";
	if (!includePortfolio || !(await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ai_portfolio_cycles'")).rows.length)
		return { sql: "(" + legacy + ")", args: [] as string[] };
	return {
		sql: `(${legacy} UNION ALL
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
						WHEN c.cycle NOT GLOB '*[^0-9]*' THEN 'periodic' ELSE 'review' END,
					'fee',json_extract(a.receipt,'$.fee'),
					'triggerSymbols',(SELECT group_concat(json_extract(value,'$.symbol'), ' / ') FROM json_each(c.snapshot,'$.signalBatch.signals')),
					'choice',json_extract(c.proposal,'$.preferred'),'symbol',json_extract(q.value,'$.quote.symbol'),
					'side',json_extract(q.value,'$.quote.side'),'latency',json_extract(c.usage,'$.latencyMs'),
					'quantity',json_extract(a.receipt,'$.quantity'),'price',json_extract(a.receipt,'$.price'),
					'stop',json_extract(a.receipt,'$.stopPrice'),'gap',json_extract(a.receipt,'$.protectionGapMs'),
					'localNet',(SELECT SUM(t.pnl) FROM trades t WHERE t.position_uid=json_extract(a.receipt,'$.uid')
						AND t.type='close' AND t.status='filled'))
			FROM ai_portfolio_cycles c
			LEFT JOIN json_each(c.snapshot,'$.candidates') q ON json_extract(q.value,'$.id')=json_extract(c.proposal,'$.preferred')
			LEFT JOIN ai_portfolio_actions a ON a.cycle_id=c.id AND a.action='select'
			WHERE c.environment=?)`,
		args: [quantEnvironment().id],
	};
}
