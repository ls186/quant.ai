// node --import tsx scripts/portfolio-gate-study.ts <read-only SQLite snapshot> [cycles]
// Latest environment/epoch, numeric periodic cycles only. Never loads trading settings.
import { pathToFileURL } from "node:url";
import { readSnapshots } from "../src/database/portfolioArchive";
import type { GateObservation } from "../src/portfolio/gateStudy";
import type { Row } from "@libsql/client";

type Sample = {
	asOf:number;
	gateObservations?:GateObservation[];
	universe:ReadonlyArray<{symbol:string;closedThrough:number;last:number}>;
};
const hour=3_600_000;
type Observation={nextClose?:number;fourthClose?:number};
function describe(items:Observation[]) {
	const stats=(field:keyof Observation)=>{
		const values=items.flatMap(o=>o[field]!==undefined?[o[field]!]:[]);
		return {count:values.length,meanDirectionalPct:values.length
			? Number((values.reduce((a,b)=>a+b,0)/values.length).toFixed(5)) : null};
	};
	return {observations:items.length,nextClose:stats("nextClose"),fourthClose:stats("fourthClose")};
}

export function summarizePreviews(snapshots:Sample[]) {
	const closes=new Map<string,number>();
	const groups=()=>new Map<string,Observation[]>();
	const adx=groups(), macd=groups(), actual=groups();
	function add(group:ReturnType<typeof groups>,key:string,obs:Observation) {
		const bucket=group.get(key) ?? [];
		bucket.push(obs);
		group.set(key,bucket);
	}
	function summary(group:ReturnType<typeof groups>) {
		return Object.fromEntries(Array.from(group,([key,values])=>[key,describe(values)]));
	}
	for (const s of [...snapshots].sort((a,b)=>a.asOf-b.asOf)) {
		for (const m of s.universe) {
			const key=m.symbol+":"+m.closedThrough;
			if (m.closedThrough<=s.asOf && Number.isFinite(m.last) && m.last>0 && !closes.has(key))
				closes.set(key,m.last);
		}
	}
	let observedCycles=0;
	for (const s of snapshots) {
		if (s.gateObservations?.length) observedCycles++;
		for (const o of s.gateObservations ?? []) {
			const {adx:a,macd:m}=o.diagnostics;
			const anchor=Math.max(s.asOf,a?.asOf ?? 0,m?.asOf ?? 0);
			const direction=(n:number)=>{
				const price=closes.get(o.symbol+":"+((Math.floor(anchor/hour)+n)*hour));
				if (!price || !(o.entry>0)) return undefined;
				return (price/o.entry-1)*100*(o.side==="long"?1:-1);
			};
			const observation={nextClose:direction(1),fourthClose:direction(4)};
			add(actual,o.reason ?? "pass",observation);
			if (a) add(adx,a.live.regime+"->"+a.wilder.regime,observation);
			if (m) add(macd,m.live+"->"+m.normalized,observation);
		}
	}
	return {
		scope:"Periodic preview observations, unweighted. ADX regime and MACD window are separate comparisons.",
		returnBasis:"Directional quote to next / fourth UTC hourly close. Overlap possible. No fills, costs or exits assumed.",
		observedCycles,unobservedCycles:snapshots.length-observedCycles,
		actual:summary(actual),adx:summary(adx),macd:summary(macd),
	};
}

async function report(path:string,limit:number) {
	if (!path || !Number.isInteger(limit) || limit<1 || limit>1000) throw Error("Expected SQLite path and 1-1000 cycles");
	const {DatabaseSync}=await import("node:sqlite");
	const db=new DatabaseSync(path,{readOnly:true});
	try {
		const rows=db.prepare(`WITH latest AS (
			SELECT environment,epoch FROM ai_portfolio_cycles WHERE mode='execute' ORDER BY as_of DESC LIMIT 1
		) SELECT c.id,c.environment,c.snapshot FROM ai_portfolio_cycles c JOIN latest USING(environment,epoch)
			WHERE c.mode='execute' AND c.cycle<>'' AND c.cycle NOT GLOB '*[^0-9]*'
			ORDER BY c.as_of DESC LIMIT ?`).all(limit);
		const reader={execute:async(stmt:{sql:string;args:string[]})=>({
			rows:db.prepare(stmt.sql).all(...stmt.args)
		})} as unknown as Parameters<typeof readSnapshots>[0];
		const samples:Sample[]=[];
		for (let i=0;i<rows.length;i+=32)
			for (const {asOf,gateObservations,universe} of await readSnapshots(reader,rows.slice(i,i+32) as Row[]))
				samples.push({asOf,gateObservations,universe});
		console.log(JSON.stringify(summarizePreviews(samples),null,2));
	} finally { db.close(); }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url)
	await report(process.argv[2],Number(process.argv[3] ?? 168));
