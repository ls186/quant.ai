import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

assert.equal(process.env.BINANCE_API_KEY, "offline-fixture");
const password = "offline-portfolio-audit";
const url = "file:" + join(mkdtempSync(join(tmpdir(), "audit-replay-")), "audit.db").replaceAll("\\","/");
Object.assign(process.env, { DATABASE_URL:url, CLOSE_POSITION_PASSWORD:password, TRADING_ACCOUNT_ID:"audit-offline" });
const { CREATE_TABLES_SQL } = await import("../../src/database/schema");
const { initPortfolio, saveConfiguration } = await import("../../src/portfolio/store");
const { defaults } = await import("../../src/portfolio/policy");
const { portfolioQuoteBlock } = await import("../../src/portfolio/executionDiagnostics");
const { quantEnvironment } = await import("../../src/quant/environment");
const { auditCycle } = await import("../../src/portfolio/audit");
const { withRecheckStatus } = await import("../../src/portfolio/recheckStatus");
const environment = quantEnvironment().id;
const now = Date.now();
const id = (i:number) => i.toString(16).padStart(64,"0");
const evidence = {symbol:"AAVE",stage:"before_submission",side:"long",bookSide:"ask",price:96.86,
	snapshotPrice:96.82,low:96.80,high:96.85,receivedAt:now-35,blockedAt:now};
for (const side of ["long","short"]) {
	for (const price of [96.799,96.80,96.82,96.85,96.851]) {
		const block = portfolioQuoteBlock({price:96.82,leverage:1,range:[96.80,96.85]},
			{exchange:"binance",source:"orderbook",executionType:"protected_ioc",price,leverage:1,side});
		assert.equal(block?.reasonCode,price<96.8 || price>96.85 ? "portfolio_quote" : undefined);
		const quoteRejection = {...evidence,price,side,bookSide:side==="long"?"ask":"bid"};
		const c = {mode:"execute",status:"released",reason:"portfolio_quote",
			plan:{preferred:"a",choices:[{action:"select",candidateId:"a"}]},
			candidates:[{id:"a",quote:{symbol:"AAVE",side,entry:96.82},range:[96.80,96.85]}],
			actions:[{action:"select",target:"candidate:a",status:"released",intent_id:"reserved",receipt:{quoteRejection}}]};
		assert.equal(!!auditCycle(c).audit.quoteRejection,!!block);
		assert.equal(auditCycle({...c,actions:[{...c.actions[0],receipt:{quoteRejection,orderId:"sent"}}]}).audit.issue,true);
	}
}
for (const receipt of [{uid:"p",quantity:1,state:"uncertain"}, {uid:"p",quantity:1,reasonCode:"receipt_pending"}, {uid:"",quantity:2}]) {
	const {audit}=auditCycle({status:"settled",mode:"execute",reason:null,actions:[{action:"select",status:"settled",receipt}]});
	assert(audit.issue && !audit.filled);
}
const unresolved = auditCycle({status:"settled",mode:"execute",reason:"receipt_pending",
	actions:[{action:"select",status:"settled",receipt:{uid:"p",quantity:1}}]});
assert(unresolved.audit.issue && !unresolved.audit.filled);
const authorization = {
	plan:{preferred:"a",choices:[{action:"select",candidateId:"a",execution:"ioc"}]},
	candidates:[{id:"a",quote:{symbol:"AAVE",side:"long",entry:96.82},range:[96.80,96.85]}],
};
const selected = {action:"select",target:"candidate:a",status:"released",intent_id:"reserved",receipt:{quoteRejection:evidence}};
const original = {...authorization,mode:"execute",status:"released",reason:"portfolio_quote",actions:[selected]};
for (const invalid of [
	{plan:null}, {candidates:[]}, {candidates:authorization.candidates.concat(authorization.candidates)},
	{plan:{...authorization.plan,preferred:"other"}},
	{plan:{...authorization.plan,choices:[{action:"select",candidateId:"a",execution:"gtx"}]}},
	{actions:[{...selected,target:"candidate:other"}]},
	{actions:[{...selected,decision:{proposal:{action:"select",candidateId:"other"}}}]},
	...[{side:"short",bookSide:"bid"},{bookSide:"bid"},{symbol:"BTC"},{symbol:undefined},
		{snapshotPrice:96.81},{low:96.79},{high:96.84}].map(change=>({
		actions:[{...selected,receipt:{quoteRejection:{...evidence,...change}}}],
	})),
]) {
	const {audit} = auditCycle({...original,...invalid});
	assert(audit.issue && !audit.blocked && !audit.filled && !audit.quoteRejection,JSON.stringify(invalid));
}
const standalone = {action:"select",status:"settled",target:"candidate:a",receipt:{uid:"unique",quantity:1}};
const opened = {...authorization,status:"settled",mode:"execute",reason:null,actions:[standalone]};
const seen = new Set<string>();
for (const change of [
	...["unfilled","rejected","interrupted","pending_reconciliation","receipt_pending","cancelled","expired"]
		.flatMap(state=>[{state},{status:state},{reasonCode:state}]),
	{symbol:"BTC"}, {side:"short"}, {bookSide:"bid"}, {intentState:"unfilled"}, {execution:"gtx"}, {candidateId:"b"},
	{uid:"AAVE-short-medium_term-99"}, {quoteRejection:evidence},
]) {
	const {audit}=auditCycle({...opened,actions:[{...standalone,receipt:{...standalone.receipt,...change}}]},seen);
	assert(audit.issue && !audit.filled && !audit.quoteRejection,JSON.stringify(change));
}
assert.equal(seen.size,0);
const partial = auditCycle({mode:"execute",status:"resting",reason:null,actions:[{
	action:"select",status:"resting",receipt:{uid:"partial",orderId:"p",quantity:1,execution:"gtx"},
}]});
assert(partial.audit.pending && partial.audit.filled && !partial.audit.issue);
const independent = auditCycle({...opened,actions:[standalone,{action:"close",status:"check_required"}]},seen);
assert(independent.audit.issue && independent.audit.filled);
assert.equal(seen.size,1);
let db = createClient({url});
await db.executeMultiple(CREATE_TABLES_SQL);
await initPortfolio(db);
const {epoch,policy} = await saveConfiguration(db,{...defaults,mode:"execute",trigger:"hybrid"});
const fill = {uid:"position-1",quantity:1,orderId:"o1",price:96.82};
for (let i=1; i<=52; i++) {
	let status = "reviewed", reason:string|null = null, action = "wait", actionStatus = "";
	let receipt:unknown = null;
	switch(i) {
		case 1: case 2: case 3:
			status="released"; reason="portfolio_quote"; action="select";
			if(i===1) receipt={quoteRejection:evidence};
			if(i===3) receipt={intent:"ambiguous",size:2};
			break;
		case 4: status="uncertain"; reason="receipt_pending"; action="select"; receipt=fill; break;
		case 5: status="released"; reason="unfilled"; action="select"; receipt={orderId:"sent",quantity:0}; break;
		case 6: action="close"; actionStatus="settled"; receipt=fill; break;
		case 7: status="resting"; action="select"; receipt={orderId:"rest",quantity:0,execution:"gtx"}; break;
		case 8: status="failed"; reason="portfolio_execution_failed"; action="select"; break;
		case 9: status="released"; reason="closed_after_fill"; action="select"; receipt={...fill,uid:"closed",orderId:"c"}; break;
		case 10: status="resting"; action="select"; receipt={...fill,uid:"partial",orderId:"p",state:"partially_filled",execution:"gtx"}; break;
		case 11: status="settled"; action="select"; receipt="broken-json"; break;
		case 12: status="released"; action="select"; break;
		case 13: status="reviewed"; action="reduce"; actionStatus="check_required"; break;
		case 15: status="planning"; break;
		case 16: status="released"; action="select"; reason="portfolio_quote";
			receipt={quoteRejection:{...evidence,side:"short",bookSide:"bid"}}; break;
		case 17: status="settled"; action="select"; receipt={...fill,state:"unfilled"}; break;
		case 25: case 45: case 51:
			status="settled"; action="select"; receipt=i===51 ? {...fill,uid:"outside"} : fill; break;
	}
	const cycle = i===1 ? "recheck-"+id(14) : String(i);
	const asOf = now-i*10000;
	const snapshot = {snapshotId:id(i),cycle,policy,environment,epoch,asOf,blocks:[],holdings:[],orders:[],
		account:{equity:499.43,available:435.79,aiHeld:0,aiReserved:0,aiSlots:3},totals:{gross:63.7,net:63.7},
		candidates:[{id:"aave",quote:{symbol:"AAVE",side:"long",entry:96.82},range:[96.8,96.85],budget:{ok:true}}]};
	const proposal = {preferred:action==="select"?"aave":"cash",stance:"normal",reviews:[],
		nextReviewRuleId:i===14?"target":"periodic",choices:[{action,ruleId:"target",candidateId:"aave",execution:status==="resting"?"gtx":"ioc",reasonCode:"relative_strength"}]};
	await db.execute({sql:"INSERT INTO ai_portfolio_cycles VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
		args:[id(i),environment,epoch,cycle,"execute",asOf,asOf+30000,JSON.stringify(snapshot),status,
			"deepseek-flash",JSON.stringify({latencyMs:2288}),status==="planning"?null:JSON.stringify(proposal),null,reason,now]});
	if(status==="planning") continue;
	await db.execute({sql:"INSERT INTO ai_portfolio_actions VALUES(?,?,?,?,?,?,?,?)",
		args:[id(i),"candidate:aave",action,"{}",actionStatus||status,"r"+i,
			receipt===null?null:typeof receipt==="string"?receipt:JSON.stringify(receipt),now]});
}
const put = (key:string,value:unknown) => db.execute({sql:"INSERT OR REPLACE INTO system_config(key,value,updated_at) VALUES(?,?,?)",
	args:[key,JSON.stringify(value),new Date().toISOString()]});
const job = {id:"fixture",environment,symbol:"ALL",sources:["periodic"],status:"pending",expiresAt:now+120000,
	options:{dispatchKind:"portfolio",epoch,recheckOf:id(14),cycle:"recheck-"+id(14)},privateField:"never-export"};
const jobKey = "audit:decision-dispatch:fixture", claim = "portfolio-recheck:"+id(14);
const probe = async () => {
	let reads=0;
	const rows:any[] = await withRecheckStatus({execute:async query=>{reads++;return db.execute(query);}},
		[{id:id(1)},{id:id(14)}],now);
	assert.equal(reads,1);
	assert.equal(rows[0].recheckStatus,rows[1].recheckStatus);
	return rows[0].recheckStatus;
};
assert.equal(await probe(),"unknown");
await put(claim,["AAVE"]);
assert.equal(await probe(),"unknown");
await put(claim,{jobId:job.id});
assert.equal(await probe(),"unknown");
for (const wrong of [{environment:"other"},{id:"other"},...["epoch","recheckOf","cycle"].map(k=>({options:{...job.options,[k]:"other"}}))]) {
	await put(jobKey,{...job,...wrong});
	assert.equal(await probe(),"unknown");
}
await put(jobKey,job);
assert.equal(await probe(),"pending");
await put(jobKey,{...job,expiresAt:now});
assert.equal(await probe(),"expired");
await put(jobKey,{...job,status:"completed",result:{completed:false}});
assert.equal(await probe(),"unknown");
await put(jobKey,{...job,status:"completed",result:{started:true,completed:true}});
assert.equal(await probe(),"completed");
for (const result of [
	{started:true,completed:false,reasonCode:"dispatch_failed",message:"Error: stale_wait"},
	{started:false,completed:false,reasonCode:"wait_invalidated",message:"等待条件失效，已跳过复评"},
]) {
	await put(jobKey,{...job,status:"failed",result});
	assert.equal(await probe(),"wait_invalidated");
}
await put(jobKey,{...job,status:"failed",result:{started:true,completed:false}});
assert.equal(await probe(),"unknown");
await put(jobKey,{...job,status:"failed",result:{started:true,completed:false,reasonCode:"dispatch_failed",message:"Error: stale_wait_other"}});
assert.equal(await probe(),"failed");
await put(jobKey,{...job,status:"failed",result:{completed:false,started:true,reasonCode:"portfolio_quote"}});
db.close();
db=createClient({url});
await initPortfolio(db);
const {createApiRoutes}=await import("../../src/api/routes");
const app=createApiRoutes({decisionReadDb:db});
const base="/api/decision-dispatch/portfolio";
assert.equal((await app.request(base)).status,403);
const login=await app.request("/api/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({password})});
const {token}=await login.json() as {token:string};
const read=async(path:string)=>{
	const response=await app.request(path,{headers:{Authorization:"Bearer "+token}});
	const body=await response.text();
	assert.equal(response.status,200,body.slice(0,300));
	assert(!body.includes("never-export")&&!body.includes("auditActions"));
	return JSON.parse(body);
};
const portfolio=await read(base), monitor=await read(base+"/monitor");
const pages=await Promise.all([1,2,3].map(page=>read("/api/logs?pageSize=20&page="+page)));
assert.equal(portfolio.cycles.length,50);
assert.equal(monitor.cycles,50);
assert.equal(monitor.entries,3);
assert.deepEqual(monitor.rows.filter((r:any)=>r.filled).map((r:any)=>r.id),[id(9),id(10),id(25)]);
assert.deepEqual(monitor.rows.map((r:any)=>r.audit),portfolio.cycles.map((r:any)=>r.audit));
assert.equal(new Set(pages.flatMap(page=>page.logs.map((l:any)=>l.id))).size,52);
assert.equal(pages[2].logs[4].portfolio.audit.duplicate,true);
assert.equal((await read(base+"?cycleId="+id(45))).cycles[0].audit.duplicate,true);
assert.equal(pages[0].logs[0].portfolio.recheckStatus,"quote_blocked");
assert.equal(monitor.rows[0].recheckStatus,"quote_blocked");
assert.deepEqual(portfolio.cycles[0].audit.quoteRejection,evidence);
assert.equal(portfolio.cycles[1].audit.quoteRejection,null);
assert.equal(portfolio.cycles[4].audit.unfilled,true);
assert.equal(portfolio.cycles[14].plan,null);
assert.equal(portfolio.cycles[14].status,"planning");
for (const i of [16,17]) {
	const c = portfolio.cycles[i-1];
	assert(c.audit.issue && !c.audit.filled && !c.audit.quoteRejection && !c.audit.blocked);
	assert.deepEqual(pages[0].logs[i-1].portfolio.audit,c.audit);
	assert.deepEqual((await read(base+"?cycleId="+id(i))).cycles[0].audit,c.audit);
}
assert.equal(portfolio.cycles[44].audit.duplicate,true);
assert.deepEqual(monitor.rows.filter((r:any)=>r.audit.issue).map((r:any)=>r.id),[3,4,8,9,11,12,13,16,17,45].map(id));
assert.deepEqual(monitor.rows.filter((r:any)=>r.audit.pending).map((r:any)=>r.id),[7,10].map(id));
assert.equal((await read(base+"?cycleId="+id(52))).cycles.length,1);
if(process.argv.includes("--browser")) console.log("AUDIT_FIXTURE="+JSON.stringify({portfolio,monitor,pages}));
console.log("PASS portfolio audit, quote boundaries, recheck identity, restart, logs and 50-cycle filters");
db.close();
