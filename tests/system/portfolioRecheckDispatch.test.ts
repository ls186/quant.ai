import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createClient } from "@libsql/client";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const url = "file:" + join(mkdtempSync(join(tmpdir(), "wait-")), "queue.db").replaceAll("\\", "/");
Object.assign(process.env, { DATABASE_URL: url, EXCHANGE: "gate", GATE_USE_TESTNET: "true",
	TRADING_ACCOUNT_ID: "offline", TRADING_LOOPS_ENABLED: "true" });
globalThis.fetch = async () => { throw Error("offline"); };
const { bootstrapSchema } = await import("../../src/database/bootstrapSchema");
const { initPortfolio, saveConfiguration } = await import("../../src/portfolio/store");
const { defaults } = await import("../../src/portfolio/policy");
const { dueReview } = await import("../../src/portfolio/review");
const { saveDispatchConfig, DISPATCH_DEFAULTS, dispatchJobs, enqueueDispatch, DecisionDispatcher } =
	await import("../../src/services/decisionDispatch");
const { runDecisionOnce } = await import("../../src/scheduler/tradingLoop");
const { stopUnifiedDecisionScheduler } = await import("../../src/scheduler/unifiedDecisionScheduler");
let db = createClient({url});
try {
	await bootstrapSchema(db); await initPortfolio(db);
	await db.execute("INSERT OR REPLACE INTO system_config(key,value,updated_at) VALUES('operation_mode','trading_loop','now'),('runtime:TRADING_LOOPS_ENABLED','true','now')");
	await saveDispatchConfig(db, {...DISPATCH_DEFAULTS, enabled:true});
	const { environment, epoch, policy } = await saveConfiguration(db, {...defaults, mode:"shadow", waitRecheck:true});
	const now = Date.now(), asOf = now - 660000, parent = "test-parent";
	const snapshot = { snapshotId:parent, environment, epoch, cycle:"910", asOf, policy, blocks:[], holdings:[],
		candidates:[{id:"c", ruleId:"r", budget:{ok:true}, range:[90,110], quote:{symbol:"BTC", side:"long", entry:100}}] };
	const proposal = { stance:"cash", nextReviewRuleId:"r", choices:[{action:"wait", candidateId:"c", ruleId:"r"}] };
	await db.execute({sql:"INSERT INTO ai_portfolio_cycles(id,environment,epoch,cycle,mode,as_of,expires,snapshot,status,proposal,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
		args:[parent,environment,epoch,snapshot.cycle,"shadow",asOf,asOf+60000,JSON.stringify(snapshot),"shadow",JSON.stringify(proposal),asOf]});
	const due = (price=93, at=now) => dueReview(db, {getOrderBook:async()=>({
		bids:[{p:price-0.001}],asks:[{p:price}],exchangeTimestamp:at})} as any, environment, epoch, at, 60, 10);
	const wake = await due();
	assert.deepEqual(wake,{recheckOf:parent});
	await db.execute(`CREATE TRIGGER reject_event BEFORE INSERT ON system_config WHEN NEW.key LIKE 'decision-event:%'
		BEGIN SELECT RAISE(ABORT,'offline enqueue failure'); END`);
	const result = await runDecisionOnce({...wake,dispatchSource:"alert"});
	assert.equal(result.reasonCode,"dispatch_unavailable");
	assert.match(result.message,/offline enqueue failure/);
	assert.deepEqual(await dispatchJobs(db),[]);
	await db.execute("DROP TRIGGER reject_event");
	db.close();
	db = createClient({url});
	assert.equal(await due(100),null);
	assert.deepEqual(await due(),wake,"a failed enqueue must not consume the parent");
	await db.execute(`CREATE TRIGGER ignore_job BEFORE INSERT ON system_config WHEN NEW.key LIKE 'audit:decision-dispatch:%'
		BEGIN SELECT RAISE(IGNORE); END`);
	assert.match((await runDecisionOnce({...wake,dispatchSource:"alert"})).message,/dispatch_write_failed/);
	await db.execute("DROP TRIGGER ignore_job");
	assert.deepEqual(await due(),wake);
	await saveDispatchConfig(db,DISPATCH_DEFAULTS);
	assert.equal((await runDecisionOnce({...wake,dispatchSource:"alert"})).reasonCode,"dispatch_required");
	await saveDispatchConfig(db,{...DISPATCH_DEFAULTS,enabled:true});
	const input = {source:"periodic" as const, symbol:"ALL", environment,
		options:{dispatchKind:"portfolio", epoch, cycle:"recheck-"+parent, recheckOf:parent}};
	const until = asOf + 3600000;
	assert.equal(await due(93,until),null);
	await assert.rejects(enqueueDispatch(db,input,until),/stale_wait/);
	const key = "portfolio-recheck:"+parent;
	await db.execute({sql:"INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)",args:[key,'["BTC"]',"now"]});
	assert.equal(await due(),null);
	await assert.rejects(enqueueDispatch(db,input,now),/wait_already_claimed/);
	await db.execute({sql:"DELETE FROM system_config WHERE key=?",args:[key]});

	// Independent writers race after restart. Neither returns a job receipt to this process.
	const writer = () => promisify(execFile)(process.execPath, [
		"--import","./tests/system/helpers/safetyPreload.mjs","--import","tsx",
		"tests/system/helpers/recheckWriter.ts",url,JSON.stringify(input),String(until-60000)
	],{windowsHide:true});
	await Promise.all([writer(),writer()]);
	const jobs = await dispatchJobs(db);
	assert.equal(jobs.length,1);
	const [job] = jobs;
	assert.equal(job.status,"pending");
	assert.equal(job.expiresAt,until);
	assert.equal(job.options.recheckOf,parent);
	assert.deepEqual(job.sources,["periodic"]);
	const claim = (await db.execute({sql:"SELECT value FROM system_config WHERE key=?",args:[key]})).rows[0];
	assert.deepEqual(JSON.parse(String(claim.value)),{jobId:job.id});
	assert.equal(await due(),null);
	assert.equal((await runDecisionOnce({...wake,dispatchSource:"alert"})).reasonCode,"dispatch_duplicate");
	stopUnifiedDecisionScheduler();

	let calls = 0;
	const drain = () => new DecisionDispatcher(db,{environment:()=>environment, enabled:async()=>true,
		now:()=>until-59000, run:async current=>{
			assert.equal(current.id,job.id);
			calls++;
			return {started:true,completed:true,reasonCode:"offline",message:"offline"};
		}}).drain();
	await drain();
	assert.equal((await enqueueDispatch(db,input,until-58000)).duplicate,true);
	await drain();
	assert.equal(calls,1);
	assert.deepEqual((await dispatchJobs(db)).map(j=>j.status),["completed"]);
} finally {
	stopUnifiedDecisionScheduler();
	db.close();
}
