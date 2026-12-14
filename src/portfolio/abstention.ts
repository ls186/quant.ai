import type {Client} from "@libsql/client";
import {history} from "./store";
import type {Proposal} from "./planner";
import type {IExchangeClient} from "../services/exchangeClient";

type Cycle = Awaited<ReturnType<typeof history>>[number];
type Bar = {t:number; o:string; h:string; l:string; c:string};
const step=300000, hour=3600000;

// A fixed one-hour directional proxy from the next complete bar, not an execution simulation.
export function outcome(bars:Bar[], start:number, side:string, stop:number, cost:number) {
	const index=new Map(bars.map(b=>[Number(b.t)*1000,b]));
	const direction=side==="long"?1:-1;
	let entry=0,exit=0;
	if (!(stop>0 && Number.isFinite(cost) && cost>=0)) return null;
	for(let t=start;t<start+hour;t+=step){
		const b=index.get(t);
		if(!b) return null;
		const [o,h,l,c]=[b.o,b.h,b.l,b.c].map(Number);
		if(![o,h,l,c].every(v=>v>0 && Number.isFinite(v)) || l>Math.min(o,c) || h<Math.max(o,c))return null;
		if(!entry)entry=o;
		if(direction*(entry-stop)<=0)return null;
		exit=c;
		if(direction===1?l<=stop:h>=stop){
			exit=direction===1?Math.min(o,stop):Math.max(o,stop);
			break;
		}
	}
	return direction*(exit/entry-1)*10000-cost;
}

export async function assess(cycles:Cycle[], client:Pick<IExchangeClient,"getFuturesCandles">,now:number){
	const counts={eligible:0,defensive:0,selected:0,wait:0,reject:0,review:0,blocked:0,invalid:0};
	const observations:{asOf:number;source:string;symbol:string;side:string;action:string;reason:string;
		baseline:boolean;selectedCycle:boolean;start:number;stop:number;cost:number;state:string;bps:number|null}[]=[];
	for(const c of cycles){
		if(c.status==="planning" || c.mode!=="execute" || Number(c.asOf)<now-24*hour || Number(c.asOf)>now)continue;
		if(c.source==="review"){counts.review++;continue;}
		const plan=c.plan as Proposal|null;
		if(c.blocks.length || c.orders.some(o=>o.status==="resting") || !c.candidates.some(x=>x.budget.ok)){
			counts.blocked++;continue;
		}
		if(!plan || !Array.isArray(plan.choices)){counts.invalid++;continue;}
		if(plan.reviews.some(x=>x.action!=="hold")){counts.blocked++;continue;}
		counts.eligible++;
		if(plan.stance==="defensive")counts.defensive++;
		const selectedCycle=plan.choices.some(q=>q.action==="select");
		if(selectedCycle)counts.selected++;
		const pick=c.baseline?.choices?.find((x:{action:string})=>x.action==="select")?.candidateId;
		for(const x of c.candidates){
			if(!x.budget.ok)continue;
			const q=plan.choices.find(q=>q.candidateId===x.id);
			if(!q || (selectedCycle && q.action!=="select" && pick!==x.id))continue;
			if(!selectedCycle && q.action!=="select")counts[q.action]++;
			const {symbol,side,stop,spreadBps}=x.quote;
			const start=(Math.floor(Number(c.updated)/step)+1)*step;
			const state=start+hour>now?"pending":"missing";
			observations.push({selectedCycle,asOf:Number(c.asOf),source:c.source,symbol,side,action:q.action,reason:q.reasonCode,
				baseline:pick===x.id,start,stop,cost:c.policy.costBps+spreadBps,state,bps:null as number|null});
		}
	}
	const symbols=[...new Set(observations.filter(r=>r.state==="missing").map(r=>r.symbol))].slice(0,24);
	for(let i=0;i<symbols.length;i+=3){
		await Promise.all(symbols.slice(i,i+3).map(async symbol=>{
			if(!/^[A-Z0-9]{1,30}$/.test(symbol))return;
			const bars=await client.getFuturesCandles(symbol+"_USDT","5m",300,0,{endTime:now-1}).catch(()=>[]);
			for(const r of observations){
				if(r.symbol!==symbol || r.state==="pending")continue;
				r.bps=outcome(bars,r.start,r.side,r.stop,r.cost);
				if(r.bps!==null)r.state="scored";
			}
		}));
	}
	return {now,counts,rows:observations.filter(r=>!r.selectedCycle),picks:observations.filter(r=>r.selectedCycle)};
}

const cache=new Map<string,{until:number,result:ReturnType<typeof assess>}>();
export function assessment(db:Client,env:string,client:Pick<IExchangeClient,"getFuturesCandles">){
	const now=Date.now();
	const hit=cache.get(env);
	if(hit && hit.until>now)return hit.result;
	const result=history(db,env,48,undefined,{mode:"execute",since:now-24*hour}).then(c=>assess(c,client,now));
	cache.set(env,{until:now+step,result});
	result.catch(()=>{if(cache.get(env)?.result===result)cache.delete(env);});
	return result;
}
