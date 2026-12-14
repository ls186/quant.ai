import type { Client } from "@libsql/client";
import { decisionSource } from "./decisionHistory";

type Reader = Pick<Client, "execute">;
type Entry = { uid:string; order:string; decision:number; at:number };
function parse(value:unknown) {
    if (typeof value !== "string") return value;
    try { return JSON.parse(value); } catch { return null; }
}
function tokens(value:unknown) {
    const n = Number(value);
    return Number.isSafeInteger(n) && n>0 ? n : 0;
}
function metrics() {
    return {decisions:0,samples:0,wins:0,losses:0,netPnl:0,entries:0,chaseRiskCount:0,actionErrors:0,
        inputTokens:0,outputTokens:0,totalTokens:0,forwardSamples:0,forwardSum:0};
}
type Metrics = ReturnType<typeof metrics>;
type Decision = Metrics & {model:string; strategy:string};

// One verified opening belongs to one decision. Partial exits contribute only
// when all the original quantity is accounted for. Close pnl is already net.
async function attribute(db:Reader, entries:Entry[], rows:Decision[], horizon:number) {
    if (!entries.length) return;
    const result = await db.execute({
        sql:`WITH requested AS (
          SELECT json_extract(value,'$.uid') uid,json_extract(value,'$.order') oid,
            json_extract(value,'$.decision') owner,json_extract(value,'$.at') at FROM json_each(?)
        ), filled AS MATERIALIZED (
          SELECT r.*,t.symbol,t.side,t.quantity qty
          FROM requested r JOIN trades t ON t.position_uid=r.uid AND t.order_id=r.oid
          WHERE t.type='open' AND t.status='filled' AND t.quantity>0 AND t.side IN ('long','short')
        )
        SELECT f.owner,f.uid,f.qty,
          SUM(CASE WHEN t.type='close' THEN abs(t.quantity) ELSE 0 END) closed,
          SUM(CASE WHEN t.type='close' THEN t.pnl END) pnl,
          SUM(t.type='open') opens, SUM(t.type='close' AND (t.pnl IS NULL OR t.quantity IS NULL)) missing,
          COUNT(CASE WHEN t.type='close' THEN 1 END) legs,
          COUNT(DISTINCT CASE WHEN t.type='close' THEN t.order_id END) orders,
          EXISTS(SELECT 1 FROM market_signals m WHERE m.symbol IN (f.symbol,f.symbol||'_USDT')
            AND m.timestamp BETWEEN f.at-3600000 AND f.at
            AND CASE WHEN json_valid(m.metadata) THEN json_array_length(m.metadata,'$._antiChase.reasons')>0 END) chase,
          f.side,
          (SELECT json_group_array(price) FROM (
            SELECT price FROM trading_signals WHERE symbol=f.symbol AND julianday(timestamp)>=julianday(f.at/1000.0,'unixepoch')
              ORDER BY julianday(timestamp),id LIMIT ?
          )) prices
        FROM filled f JOIN trades t ON t.position_uid=f.uid AND t.status='filled'
        GROUP BY f.uid HAVING opens=1 AND min(t.symbol)=max(t.symbol) AND min(t.side)=max(t.side)`,
        args:[JSON.stringify(entries),horizon+1],
    });
    for (const item of result.rows) {
        const d=rows[Number(item.owner)];
        d.entries++;
        if (item.chase) d.chaseRiskCount=1;
        const prices=parse(item.prices);
        if (prices?.length===horizon+1 && prices[0]>0 && prices[horizon]>0) {
            d.forwardSamples++;
            d.forwardSum+=(prices[horizon]/prices[0]-1)*100*(item.side==="short"?-1:1);
        }
        if (item.missing || !item.legs || item.legs!==item.orders || !Number.isFinite(item.pnl) ||
            Math.abs(Number(item.qty)-Number(item.closed))>1e-9) continue;
        d.samples++;
        d.netPnl+=Number(item.pnl);
        if (Number(item.pnl)>0) d.wins++;
        if (Number(item.pnl)<0) d.losses++;
    }
}

function group(rows:Decision[], by:"model"|"strategy") {
    const groups=new Map<string,Metrics & {other:Set<string>}>();
    for (const d of rows) {
        const g=groups.get(d[by]) ?? {...metrics(),other:new Set<string>()};
        for (const k of Object.keys(metrics()) as (keyof Metrics)[]) g[k]+=d[k];
        g.other.add(by==="model"?d.strategy:d.model);
        groups.set(d[by],g);
    }
    return Array.from(groups,([key,{other,forwardSum,...m}])=>({
        ...(by==="model"?{model:key,strategies:[...other]}:{strategy:key,models:[...other]}),...m,
        winRate:m.samples?m.wins/m.samples:null, avgNetPnl:m.samples?m.netPnl/m.samples:null,
        // Compatibility aliases for clients predating lifecycle-based attribution.
        accountDelta:m.netPnl, avgDelta:m.samples?m.netPnl/m.samples:null,
        chaseRiskRate:m.chaseRiskCount/m.decisions,
        avgForwardReturnPct:m.forwardSamples?forwardSum/m.forwardSamples:null,
    })).sort((a,b)=>Number(!!b.samples)-Number(!!a.samples)||b.netPnl-a.netPnl);
}

export async function decisionPerformance(db:Reader, limit:number, horizonBars:number) {
    const src=await decisionSource(db,true,{size:limit,offset:0,performance:true});
    const data=await db.execute({sql:`SELECT * FROM ${src.sql}
        ORDER BY julianday(timestamp) DESC,id DESC LIMIT ?`,args:[...src.args,limit]});
    const rows:Decision[]=[], owners=new Map<string,Entry|null>();
    for (const row of data.rows) {
        const d={...metrics(),decisions:1,model:String(row.model).trim(),strategy:String(row.strategy).trim(),
            actionErrors:Number(row.errors)};
        const decision=rows.push(d)-1, at=Date.parse(String(row.timestamp));
        function claim(output:any) {
            const uid=output?.positionUid ?? output?.position_uid ?? output?.uid;
            const order=String(output?.orderId ?? output?.order_id ?? "");
            if (typeof uid!=="string" || !uid || !order || !Number.isFinite(at)) return;
            const prior=owners.get(uid);
            if (prior===undefined) owners.set(uid,{uid,order,decision,at});
            else if (prior && (prior.decision!==decision || prior.order!==order)) owners.set(uid,null);
        }
        function addUsage(u:any) {
            if (!u) return;
            const i=tokens(u.inputTokens??u.promptTokens??u.prompt_tokens);
            const o=tokens(u.outputTokens??u.completionTokens??u.completion_tokens);
            d.inputTokens+=i; d.outputTokens+=o;
            d.totalTokens+=tokens(u.totalTokens??u.total_tokens) || i+o;
        }
        addUsage(parse(row.usage));
        claim(parse(row.receipt));
        const actions=parse(row.actions_taken);
        if (Array.isArray(actions)) for (const a of actions) {
            const output=parse(a?.output);
            addUsage(output?.usage??a?.usage);
            if (a?.isError || output?.success===false) { d.actionErrors++; continue; }
            if (["openPosition","open_position","scannerSignalDirectOpen"].includes(a?.toolName??a?.tool??a?.name??a?.action))
                claim(output);
        }
    }
    const entries=[...owners.values()].filter((e):e is Entry=>e!==null);
    await attribute(db,entries,rows,horizonBars);
    return {success:true,basis:"closed_position_net_pnl",total:rows.length,horizonBars,
        ambiguousPositions:owners.size-entries.length,models:group(rows,"model"),strategies:group(rows,"strategy")};
}
