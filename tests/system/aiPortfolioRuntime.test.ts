import assert from "node:assert/strict";
import { createSerialTaskScheduler } from "../../src/utils/serialScheduler";
import { createDecisionDispatchRoutes } from "../../src/api/decisionDispatchRoutes";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { bootstrapSchema } from "../../src/database/bootstrapSchema";
import { defaults } from "../../src/portfolio/policy";
import { decisionSource } from "../../src/portfolio/decisionHistory";
import { readAiEfficiency } from "../../src/quant/aiEfficiency";
import {
	configuration,
	saveConfiguration,
	history,
} from "../../src/portfolio/store";
import { capturePortfolio } from "../../src/portfolio/capture";
import { baseline } from "../../src/portfolio/planner";
import { evaluatePortfolio } from "../../src/portfolio/runtime";
import { completePortfolio } from "../../src/portfolio/completion";
import {
	createOpenAIClient,
	readRuntimeLlmConfig,
} from "../../src/agents/llmConfig";
import { generateText } from "ai";
import { dispatchEventKey, enqueueDispatch, DISPATCH_DEFAULTS, saveDispatchConfig, PortfolioEventSuppressed, portfolioScanReady } from "../../src/services/decisionDispatch";
import { scannerEvidence, signalBatch, createPortfolioBatcher, freshSignals, skipped } from "../../src/scanner/portfolioSignals";
import { quantEnvironment } from "../../src/quant/environment";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const db = createClient({
	url:
		"file:" +
		join(mkdtempSync(join(tmpdir(), "portfolio-")), "test.db").replaceAll(
			"\\",
			"/",
		),
});
const now = Date.UTC(2026, 3, 20, 12);
try {
	const fresh = createClient({url: "file:" + join(mkdtempSync(join(tmpdir(),"first-run-")), "fresh.db").replaceAll("\\","/")});
	try {
		await bootstrapSchema(fresh);
		assert.equal((await configuration(fresh)).policy.mode, "shadow");
		await saveConfiguration(fresh, {...defaults,mode:"legacy"});
		await bootstrapSchema(fresh);
		assert.equal((await configuration(fresh)).policy.mode, "legacy");
	} finally { fresh.close(); }
	await db.executeMultiple(CREATE_TABLES_SQL);
	await bootstrapSchema(db);
	assert.equal((await configuration(db)).policy.mode, "legacy");
	const config = await saveConfiguration(db, { ...defaults, mode: "shadow" });
	const client = {
		getPositions: async () => [],
		getPendingOrderRisk: async () => [],
		getFuturesAccount: async () => ({ total: 500, available: 450 }),
		getFuturesCandles: async (symbol: string) =>
			Array.from({ length: 80 }, (_, i) => {
				const c = 100 + (i - 79) * (symbol.startsWith("SOL") ? 0.06 : 0.01);
				return {
					t: now - (80 - i) * 3600000,
					o: c,
					h: c + 1,
					l: c - 1,
					c,
					v: 1,
				};
			}),
		getOrderBook: async () => ({
			bids: [{ p: 99.99, s: 10 }],
			asks: [{ p: 100, s: 10 }],
		}),
		getContractInfo: async () => ({
			priceTick: 0.01,
			lotSize: 0.001,
			orderSizeMin: 0.001,
			orderSizeMax: 100,
			quantoMultiplier: 1,
			minNotional: 5,
		}),
		getOpenInterest: async () => ({ openInterest: 50 }),
		getFundingRate: async () => ({ r: 0 }),
	};
	const capture = (cycle: string, signalBatch?: import("../../src/scanner/portfolioSignals").SignalBatch) =>
		capturePortfolio({
			db,
			client: client as any,
			...config,
			cycle,
			signalBatch,
			allowed: ["ETH", "SOL", "BTC"],
			now: () => now,
			eventRisk: async () => ({ blocked: false, reasons: [] }),
			risk: () =>
				({
					status: "verified",
					basis: "exchange_equity",
					currentEquity: 500,
					remainingLossCapacity: null,
					blockNew: false,
					warn: false,
					observedAt: new Date(now).toISOString(),
				}) as any,
		});
	const snapshot = await capture("1");
	assert.deepEqual(snapshot.blocks, []);
	assert.equal(snapshot.coverage, 1);
	assert.equal(snapshot.candidates.length, 3);
	const plan = baseline(snapshot);
	assert.notEqual(plan.preferred, "cash");
	let calls = 0;
	const deps = {
		now: () => now,
		assertCurrent: async () => {},
		complete: async (prompt: string) => {
			calls++;
			assert(prompt.includes(snapshot.snapshotId));
			return {
				text: JSON.stringify(plan),
				model: "fixture",
				usage: { tokens: 50 },
			};
		},
		execute: async () => {
			throw Error("shadow attempted execution");
		},
	};
	const result = await evaluatePortfolio(db, snapshot, deps);
	assert.equal(result.reasonCode, "portfolio_shadow");
	assert.equal(
		(await evaluatePortfolio(db, snapshot, deps)).reasonCode,
		"duplicate_cycle",
	);
	assert.equal(calls, 1);
	const rows = await history(db, quantEnvironment().id);
	assert.equal(rows.length, 1);
	assert.deepEqual(rows[0].plan, plan);
	assert.equal(rows[0].actions.length, 3);
	assert.equal((await history(db, "other")).length, 0);
	const changed = await capture("2");
	const invalid = await evaluatePortfolio(db, changed, {
		...deps,
		complete: async () => ({
			text: "truncated",
			model: "fixture",
			usage: null,
		}),
	});
	assert.equal(invalid.reasonCode, "portfolio_invalid_plan");
	const third = await capture("3");
	const failed = await evaluatePortfolio(db, third, {
		...deps,
		complete: async () => {
			throw Error("secret headers");
		},
	});
	assert.equal(failed.reasonCode, "portfolio_provider_failed");
	assert(
		!JSON.stringify(await history(db, quantEnvironment().id)).includes(
			"secret headers",
		),
	);
	for (const table of [
		"positions",
		"trades",
		"account_risk_reservations",
		"ai_position_theses",
	])
		assert.equal(
			(await db.execute("SELECT COUNT(*) n FROM " + table)).rows[0].n,
			0,
		);
	const event = (cycle: string) =>
		dispatchEventKey(
			"periodic",
			"ALL",
			{ dispatchKind: "portfolio", epoch: config.epoch, cycle },
			now,
		);
	assert.notEqual(event("1"), event("2"));
	assert.equal(event("1"), event("1"));
	// Simulate an overrun across the next close. Resume on the following aligned tick.
	const wallTime = Date.now;
	let simulated = now + 59000;
	const timer = createSerialTaskScheduler({
		name:"test-aligned-scan", intervalMs:60000, alignOffsetMs:3000,
		task:()=>{ simulated += 70000; },
	});
	try {
		Date.now = () => simulated;
		timer.start();
		assert.equal(Date.parse(timer.getStatus().nextRunAt!), now + 63000);
		await timer.trigger();
		assert.equal(Date.parse(timer.getStatus().nextRunAt!), now + 183000);
		simulated = now + 183000;
		timer.start();
		assert.equal(Date.parse(timer.getStatus().nextRunAt!), now + 243000);
	} finally {
		timer.stop();
		Date.now = wallTime;
	}
	assert.equal(timer.getStatus().nextRunAt, null);
	const signal = (symbol:string): import("../../src/scanner/types").Signal => ({
		id:"signal-"+symbol,symbol,timestamp:now,grade:"A",score:91,filters:["trend"],
		marketData:{symbol,timestamp:now,price:100,priceChange5m:1,volumeAvg5m:10,volume5m:20},metadata:{},
	});
	const evidence = (sym:string,side:string)=>scannerEvidence(signal(sym),sym,side,"A",{decision:"pass",riskReward:2},false);
	assert(!evidence("SOL","").success);
	const scan = signalBatch.parse({closedAt:now,signals:[evidence("SOL","short").data,evidence("ETH","long").data]});
	assert(!freshSignals(scan,now+90000));
	assert(!freshSignals(scan,now-1));
	assert(!signalBatch.safeParse({...scan,signals:[scan.signals[0],scan.signals[0]]}).success);
	let sends=0;
	const batcher=createPortfolioBatcher(async batch=>{
		sends++;
		assert.equal(batch.signals.length,2);
		return {started:true,completed:true,reasonCode:"test",message:"test"};
	},5);
	const live=scan.signals.map(s=>({...s,timestamp:Date.now()}));
	const batched=await Promise.all([live[0],live[1],live[0]].map(batcher.submit));
	assert.equal(sends,1);
	assert.equal(batched.filter(r=>r.started).length,2);
	const cancelled=batcher.submit(live[0]);
	batcher.stop();
	assert.deepEqual(await cancelled,skipped("portfolio_bridge_inactive"));
	const eventInput = {source:"scanner" as const,symbol:"ALL",environment:quantEnvironment().id,
		options:{epoch:config.epoch,cycle:"event-"+now,dispatchKind:"portfolio",signalBatch:scan}};
	const suppressed = (reasonCode: string) => (error: unknown) =>
		error instanceof PortfolioEventSuppressed && error.reasonCode === reasonCode;
	await assert.rejects(enqueueDispatch(db,eventInput,now),suppressed("portfolio_dispatch_disabled"));
	await saveDispatchConfig(db,{...DISPATCH_DEFAULTS,enabled:true});
	await assert.rejects(enqueueDispatch(db,eventInput,now+90000),suppressed("portfolio_signal_expired"));
	const firstEvent=await enqueueDispatch(db,eventInput,now);
	assert.equal(firstEvent.duplicate,false);
	assert.equal(firstEvent.job.expiresAt,now+90000);
	assert.equal(firstEvent.job.options.dispatchTriggers[0].details,"portfolio_scan");
	const timing = {...DISPATCH_DEFAULTS, enabled:true};
	const {portfolioScanBlock} = await import("../../src/services/decisionDispatch");
	assert.deepEqual(await portfolioScanBlock(db,eventInput.environment,timing,now+299999),
		{reasonCode:"portfolio_event_cooldown", remainingMs:1});
	assert.equal(await portfolioScanReady(db,eventInput.environment,timing,now+299999),false);
	assert.equal(await portfolioScanReady(db,eventInput.environment,timing,now+300000),true);
	await db.execute({sql:"INSERT INTO system_config(key,value,updated_at) VALUES(?,?,datetime('now'))",
		args:["decision-last:"+eventInput.environment+":ALL",JSON.stringify({at:now})]});
	assert.equal(await portfolioScanReady(db,eventInput.environment,timing,now+599999),false);
	assert.deepEqual(await portfolioScanBlock(db,eventInput.environment,timing,now+599999),
		{reasonCode:"portfolio_review_cooldown", remainingMs:1});
	assert.equal(await portfolioScanReady(db,eventInput.environment,timing,now+600000),true);
	await assert.rejects(enqueueDispatch(db,{...eventInput,source:"periodic",environment:"different"},now),PortfolioEventSuppressed);
	assert.equal((await enqueueDispatch(db,eventInput,now+1)).duplicate,true);
	const second={...eventInput,options:{...eventInput.options,cycle:"event-"+(now+60000),signalBatch:{...scan,closedAt:now+60000,signals:scan.signals.map(e=>({...e,timestamp:now+60000}))}}};
	await assert.rejects(enqueueDispatch(db,second,now+60000),suppressed("portfolio_dispatch_busy"));
	await saveDispatchConfig(db,DISPATCH_DEFAULTS);
	const app = createDecisionDispatchRoutes(
		(c) =>
			c.req.header("authorization") === "fixture"
				? undefined
				: c.text("denied", 401),
		db,
	);
	assert.equal((await app.request("/portfolio")).status, 401);
	const headers = {
		authorization: "fixture",
		"content-type": "application/json",
	};
	assert.equal((await app.request("/portfolio/monitor")).status, 401);
	const monitor = await app.request("/portfolio/monitor", { headers });
	assert.equal(monitor.status, 200);
	assert.equal(monitor.headers.get("cache-control"), "no-store");
	const stats = (await monitor.json()) as any;
	assert.equal(stats.cycles, 3);
	const guest = await decisionSource(db, false);
	assert.equal((await db.execute("SELECT * FROM " + guest.sql)).rows.length, 0);
	const source = await decisionSource(db, true);
	const filtered = await db.execute({
		sql: "SELECT * FROM " + source.sql + " WHERE decision LIKE ?",
		args: [...source.args, "%fixture%"],
	});
	assert.equal(filtered.rows.length, 2);
	assert(filtered.rows.every(row => JSON.parse(String(row.portfolio)).model === "fixture"));
	assert.equal((await db.execute({sql:"SELECT * FROM " + source.sql,args:["different"]})).rows.length, 0);
	const single = await app.request("/portfolio?cycleId=" + snapshot.snapshotId, {headers});
	const historyPage = await single.json() as any;
	assert.deepEqual(historyPage.cycles.map((c:any)=>c.id), [snapshot.snapshotId]);
	assert.equal((await app.request("/portfolio?cycleId=bad", {headers})).status, 400);
	const report = await readAiEfficiency(db, {
		from: new Date(now - 10000).toISOString(), to: new Date(now + 10000).toISOString(),
	});
	assert.equal(report.counts.portfolioCalls, 2);
	assert.equal(report.counts.mainRecordedCalls, 0);
	assert.equal(report.groups.find(g=>g.chain==="portfolio")?.calls, 2);
	assert.equal(stats.mode, "shadow");
	assert.equal(stats.entries, 0);
	assert(!("proposal" in stats.rows[0]) && !("snapshot" in stats.rows[0]));
	const response = await app.request("/portfolio", { headers });
	const data = (await response.json()) as any;
	assert.equal(data.cycles.length, 3);
	let historyQueries = 0;
	const counted = new Proxy(db, {get(target, key) {
		if (key === "execute") return (...args:Parameters<typeof db.execute>) => {
			historyQueries++;
			return target.execute(...args);
		};
		return Reflect.get(target, key);
	}});
	const pageRows = await history(counted, snapshot.environment, 20);
	assert.equal(pageRows.length,3);
	assert.equal(historyQueries,3);
	assert(pageRows.every(row=>row.actions.every(a=>a.cycle_id===row.id)));
	assert.equal(data.policy.mode, "shadow");
	const triggered = await capture(eventInput.options.cycle, scan);
	assert.deepEqual(triggered.signalBatch, scan);
	const older = await capture("event-"+(now-60000),{...scan,closedAt:now-60000,signals:scan.signals.map(e=>({...e,timestamp:now-60000}))});
	assert.equal(older.expiresAt, now+30000);
	assert.equal(triggered.candidates.length, 2);
	assert.equal(triggered.candidates.find(c=>c.quote.symbol==="SOL")?.quote.side,"short");
	assert(triggered.candidates.every(c=>c.signalId==="signal-"+c.quote.symbol));
	const evaluation = await evaluatePortfolio(db, triggered, {
		...deps,
		complete: async prompt => {
			assert(prompt.includes('"signalBatch"') && prompt.includes('"volumeRatio"'));
			return { text: JSON.stringify(baseline(triggered)), model: "scanner-model", usage: {} };
		},
	});
	assert.equal(evaluation.reasonCode, "portfolio_shadow");
	const scanStats = await (await app.request("/portfolio/monitor", { headers })).json() as any;
	const row = scanStats.rows.find((r:any) => r.source === "scanner");
	assert.deepEqual(row.triggers, scan.signals.map(s => s.symbol));
	const searchable = await db.execute({
		sql: "SELECT * FROM " + source.sql + " WHERE market_analysis LIKE ?",
		args: [...source.args, "%扫描触发 scanner%"],
	});
	assert.equal(searchable.rows.length, 1);
	assert.equal(JSON.parse(String(searchable.rows[0].portfolio)).triggerSymbols, row.triggers.join(" / "));
	const originalModel = process.env.AI_MODEL_NAME;
	try {
		const requests: any[] = [];
		let content = "",
			finish = "stop";
		const transport: typeof fetch = async (_url, init) => {
			const request = JSON.parse(String(init?.body));
			requests.push(request);
			return Response.json({
				id: "chatcmpl-1",
				object: "chat.completion",
				created: 1,
				model: request.model,
				choices: [
					{
						index: 0,
						message: { role: "assistant", content },
						finish_reason: finish,
					},
				],
				usage: {
					prompt_tokens: 400,
					completion_tokens: 200,
					total_tokens: 600,
				},
			});
		};
		process.env.AI_MODEL_NAME = "deepseek-flash";
		await assert.rejects(
			completePortfolio("JSON", Date.now() - 1, transport),
			/expired/,
		);
		assert.equal(requests.length, 0);
		for (const [termination, expected] of [
			["length", "portfolio_output_truncated"],
			["stop", "portfolio_empty_response"],
			["content_filter", "portfolio_incomplete"],
			["stop", "portfolio_shadow"],
		]) {
			const sample = await capture(expected);
			finish = termination;
			// Even syntactically valid truncated output must never be accepted.
			content =
				expected === "portfolio_empty_response"
					? "  "
					: JSON.stringify(baseline(sample));
			const evaluated = await evaluatePortfolio(db, sample, {
				...deps,
				complete: (prompt) =>
					completePortfolio(prompt, Date.now() + 5000, transport),
			});
			assert.equal(evaluated.reasonCode, expected);
			const request = requests.at(-1);
			assert.equal(request.thinking.type, "disabled");
			assert.equal(request.response_format.type, "json_object");
			assert.equal(request.tools, undefined);
			const row = (await history(db, sample.environment)).find(
				(r) => r.id === sample.snapshotId,
			)!;
			assert.equal(row.usage.totalTokens, 600);
			assert.equal(row.usage.thinkingDisabled, true);
			assert.equal(row.usage.responseFormat, "json_object");
			assert.equal(row.model, "deepseek-flash");
			if (!evaluated.completed) assert.equal(row.actions.length, 0);
		}
		assert.equal(requests.length, 4);
		const ordinary = createOpenAIClient(
			await readRuntimeLlmConfig(),
			transport,
		);
		await generateText({
			model: ordinary.chat("deepseek-flash"),
			prompt: "fixture",
			maxRetries: 0,
		});
		assert.equal(requests.at(-1).thinking, undefined);
		assert.equal(requests.at(-1).response_format, undefined);
		for (const name of [
			"deepseek/deepseek-v4-flash",
			"deepseek-v4-pro",
			"gpt-4o-mini",
		]) {
			process.env.AI_MODEL_NAME = name;
			await completePortfolio("JSON", Date.now() + 5000, transport);
			const request = requests.at(-1);
			assert.equal(request.model, name);
			assert.equal(request.response_format.type, "json_object");
			assert.equal(
				request.thinking?.type,
				name === "gpt-4o-mini" ? undefined : "disabled",
			);
		}
	} finally {
		if (originalModel === undefined) delete process.env.AI_MODEL_NAME;
		else process.env.AI_MODEL_NAME = originalModel;
	}
	const { dueReview, resolveRecheck, waitWindow } = await import("../../src/portfolio/review");
	const {controlledAReview,g1ReviewAllowed} = await import("../../src/scanner/reviewGate");
	const cfg = {llmTriggerMinGrade:"S", bridgeMinGrade:"A", positionCycleLlmMinScore:101,
		llmReviewMinForwardWinProbability:0.58, llmReviewMinRiskReward:1.15, llmReviewMaxUncertainty:0.62} as any;
	const forward = {decision:"pass",winProbability:0.61,riskReward:1.3,uncertainty:0.5};
	const admit=(score:number,patch:object={})=>controlledAReview("A","A",cfg,{score,forwardEvaluation:{...forward,...patch}} as any);
	assert(admit(86));
	assert(admit(89.99));
	assert(!admit(88,{scannerEntry:{baseline:93}}));
	const g1 = (baseline:number,controlled:boolean) => g1ReviewAllowed("A","A",cfg,{
		score:88,forwardEvaluation:forward,metadata:{scannerEntry:{version:"family-atr-v1",baseline}}
	} as any,controlled);
	assert(!g1(93,true));
	assert(!g1(88,false));
	assert(g1(88,true));
	assert(!admit(90));
	assert(!admit(NaN));
	assert(!admit(85.99));
	for(const patch of [{decision:"wait"},{executionPolicy:"block"},{uncertainty:undefined},{uncertainty:0.7},
		{winProbability:0.5},{riskReward:1.1},{winProbability:NaN}]) assert(!admit(88,patch));
	assert(!controlledAReview("S","A",cfg,{score:94,forwardEvaluation:forward} as any));
	assert(!controlledAReview("A","B",cfg,{score:94,forwardEvaluation:forward} as any));
	const { dayLoss } = await import("../../src/portfolio/loss");
	const {environment} = snapshot;
	for (const next of [await capture("wait"), await capture("wait-event", scan)]) {
		const waiting = baseline(next);
		waiting.preferred = "cash";
		const w = waiting.choices.find((c) => c.action === "select")!;
		w.action = "wait";
		const candidate = next.candidates.find((c) => c.id === w.candidateId)!;
		w.ruleId = candidate.ruleId;
		waiting.nextReviewRuleId = w.ruleId;
		const outcome = await evaluatePortfolio(db, next, {
			...deps,
			complete: async () => ({
				text: JSON.stringify(waiting),
				usage: null,
				model: "test",
			}),
		});
		assert(outcome.completed);
		await db.execute({
			sql: "UPDATE ai_portfolio_cycles SET as_of=as_of+? WHERE id=?",
			args: [next.signalBatch ? 2 : 1, next.snapshotId],
		});
		const due = () =>
			dueReview(db, client as any, next.environment, next.epoch, now + 70000, 0);
		const focusSymbols = [candidate.quote.symbol];
		const origin = next.signalBatch?.signals.find(e => e.signalId === candidate.signalId);
		if (next.signalBatch) assert(origin);
		assert.deepEqual(await due(), origin
			? {focusSymbols, reviewSignals:[{...JSON.parse(JSON.stringify(origin)),readOnly:true}]}
			: {focusSymbols});
		assert.equal(await due(), null);
	}
	{
		const parent = await capture("910");
		const p = baseline(parent);
		const choice = p.choices.find(x=>x.action==="select")!;
		const c = parent.candidates.find(x=>x.id===choice.candidateId)!;
		choice.action="wait";
		choice.ruleId=c.ruleId;
		p.preferred="cash";
		p.nextReviewRuleId=c.ruleId;
		const enabled={...parent,policy:{...parent.policy,waitRecheck:true}};
		const at=now+11*60000;
		assert(!waitWindow(parent,p,at,10));
		assert(!waitWindow(enabled,p,now+60000,10));
		assert(!waitWindow(enabled,p,now+3600000,10));
		assert(!waitWindow({...enabled,signalBatch:scan},p,at,10));
		assert(!waitWindow(enabled,{...p,nextReviewRuleId:"periodic"},at,10));
		const w=waitWindow(enabled,p,at,10)!;
		assert(w && w.high<c.quote.entry);
		const quote=(w.low+w.high)/2;
		await db.execute({sql:"INSERT INTO ai_portfolio_cycles(id,environment,epoch,cycle,mode,as_of,expires,snapshot,status,proposal,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
			args:[parent.snapshotId,parent.environment,parent.epoch,parent.cycle,"execute",now+9,at,JSON.stringify(enabled),"reviewed",JSON.stringify(p),now]});
		const due=(price:number)=>dueReview(db,{getOrderBook:async()=>({bids:[{p:price-0.01}],asks:[{p:price}],exchangeTimestamp:at})} as any,parent.environment,parent.epoch,at,60,10);
		assert.equal(await due(c.quote.entry),null);
		assert.deepEqual(await due(quote),{recheckOf:parent.snapshotId});
		await saveDispatchConfig(db,{...DISPATCH_DEFAULTS,enabled:true});
		await enqueueDispatch(db,{source:"periodic",symbol:"ALL",environment:parent.environment,
			options:{dispatchKind:"portfolio",epoch:parent.epoch,cycle:"recheck-"+parent.snapshotId,recheckOf:parent.snapshotId}},at);
		await saveDispatchConfig(db,DISPATCH_DEFAULTS);
		assert.equal(await due(quote),null);
		assert.deepEqual(await resolveRecheck(db,parent.environment,parent.epoch,parent.snapshotId,at,10),w);
		await db.execute({sql:"INSERT INTO ai_portfolio_cycles(id,environment,epoch,cycle,mode,as_of,expires,snapshot,status,proposal,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
			args:["alert-after-parent",parent.environment,parent.epoch,"alert-1-SOL","execute",now+20,at,JSON.stringify(enabled),"reviewed",JSON.stringify(p),now+21]});
		assert.deepEqual(await resolveRecheck(db,parent.environment,parent.epoch,parent.snapshotId,at,10),w);
		await db.execute({sql:"DELETE FROM ai_portfolio_cycles WHERE id=?",args:["alert-after-parent"]});
		await assert.rejects(resolveRecheck(db,parent.environment,parent.epoch,"wrong",at,10));
		const {admissionStats}=await import("../../src/portfolio/admissionStats");
		const stats=await admissionStats(db,"unrelated",at);
		assert.deepEqual(stats.rows,[]);
		const counted=await admissionStats(db,parent.environment,at);
		assert(counted.rows.some(r=>r.source==="periodic" && Number(r.cycles)>=1 && Number(r.fills)===0));
		await db.execute({sql:"DELETE FROM ai_portfolio_cycles WHERE id=?",args:[parent.snapshotId]});
	}
	await db.executeMultiple(
		"CREATE TABLE quant_funding_payments(environment TEXT,timestamp INTEGER,amount REAL); CREATE TABLE quant_owned_fills(environment TEXT,position_uid TEXT,order_id TEXT,type TEXT,timestamp INTEGER,pnl REAL,payload TEXT)",
	);
	await db.execute({
		sql: "INSERT INTO quant_funding_payments VALUES(?,?,-1),('other',?,-50)",
		args: [environment, now, now],
	});
	for (const type of ["open", "close"])
		await db.execute({
			sql: "INSERT INTO quant_owned_fills VALUES(?,'p',?,?,?,-3,?)",
			args: [
				environment,
				type,
				type,
				now,
				JSON.stringify({ quantity: 1, fee: 0.2 }),
			],
		});
	assert.equal(await dayLoss(db, environment, now), 4);
	const save = (policy: unknown, confirmation?: string, epoch = data.epoch) =>
		app.request("/portfolio", {
			headers,
			method: "PUT",
			body: JSON.stringify({ epoch, policy, confirmation }),
		});
	assert.equal((await save({ ...data.policy, trigger: "hybrid" })).status, 400);
	assert.equal((await save({ ...data.policy, leverage: 4 })).status, 400);
	assert.equal((await save({ ...data.policy, mode: "legacy" })).status, 200);
	assert.equal((await save(data.policy)).status, 409);
	assert.equal((await configuration(db)).policy.mode, "legacy");
	const execute = { ...data.policy, mode: "execute" };
	const current = (await configuration(db)).epoch;
	const phrase = "确认启用组合测试网执行";
	assert.equal((await save(execute, phrase, current)).status, 400);
	await saveDispatchConfig(db, { ...DISPATCH_DEFAULTS, enabled: true });
	assert.equal((await save(execute, "", current)).status, 400);
	assert.equal((await save(execute, phrase, current)).status, 200);
	assert.equal((await save(execute, phrase, current)).status, 409);
	const {assess,outcome}=await import("../../src/portfolio/abstention");
	const bars=Array.from({length:12},(_,i)=>({t:300*(i+1),o:"100",l:"99",h:"101",c:"101"}));
	assert.equal(outcome(bars.slice(1),300000,"long",95,25),null);
	assert(Math.abs(outcome(bars,300000,"long",95,25)!-75)<1e-6);
	assert(Math.abs(outcome(bars,300000,"short",105,25)!+125)<1e-6);
	assert(Math.abs(outcome([{...bars[0],l:"94"}],300000,"long",95,25)!+525)<1e-6);
	assert.equal(outcome(bars,300000,"long",101,25),null);
	const sampleCycle={mode:"execute",source:"periodic",asOf:1000,updated:2000,policy:{costBps:24},orders:[],blocks:[],
		candidates:[{id:"x",budget:{ok:true},quote:{symbol:"SOL",stop:95,side:"long",spreadBps:1}}],
		plan:{stance:"defensive",reviews:[],choices:[{candidateId:"x",action:"wait",reasonCode:"risk"}]},
		baseline:{choices:[{candidateId:"x",action:"select"}]}};
	let reads=0;
	const study=await assess([sampleCycle,{...sampleCycle,mode:"shadow"},{...sampleCycle,source:"review"},{...sampleCycle,blocks:["event_risk"]},
		{...sampleCycle,plan:null},{...sampleCycle,asOf:4000000,updated:4000000}] as any,{getFuturesCandles:async()=>{reads++;return bars;}},4100000);
	assert.deepEqual(study.counts,{eligible:2,defensive:2,selected:0,wait:2,reject:0,review:1,blocked:1,invalid:1});
	assert.equal(reads,1);
	assert(study.rows[0].baseline && study.rows[0].state==="scored");
	assert.equal(study.rows[1].state,"pending");
	const picked=await assess([{...sampleCycle,plan:{...sampleCycle.plan,choices:[{candidateId:"x",action:"select",reasonCode:"structure"}]}}] as any,
		{getFuturesCandles:async()=>bars},4100000);
	assert.equal(picked.counts.selected,1);
	assert.equal(picked.rows.length,0);
	assert.equal(picked.picks.length,1);
	assert.equal(picked.picks[0].baseline,true);
	assert.equal(picked.picks[0].bps,study.rows[0].bps);
	const {recentWaits}=await import("../../src/portfolio/runtime");
	const {comparison,adjudicate,portfolioPrompt}=await import("../../src/portfolio/planner");
	const earlier=await capture("8001");
	const waiting={...baseline(earlier),preferred:"cash",choices:earlier.candidates.map(c=>({
		candidateId:c.id,action:"wait",reasonCode:"spread",ruleId:c.ruleId,
		rationale:"fixture-private-prose",waitFor:"spread below entry threshold"
	}))};
	assert.equal(adjudicate(earlier,waiting,now).entry,null);
	const clipped=adjudicate(earlier,{...waiting,orderReviews:null,choices:waiting.choices.map(c=>({...c,execution:null,change:"x".repeat(121)}))},now);
	assert.equal(clipped.plan.choices[0].change,"x".repeat(120));
	assert.throws(()=>adjudicate(earlier,{...waiting,choices:waiting.choices.map(c=>({...c,change:123}))},now),/invalid_plan/);
	await db.execute({sql:"INSERT INTO ai_portfolio_cycles(id,environment,epoch,cycle,mode,as_of,expires,snapshot,status,proposal,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
		args:[earlier.snapshotId,earlier.environment,earlier.epoch,earlier.cycle,"shadow",now+100,earlier.expiresAt,JSON.stringify(earlier),"shadow",JSON.stringify(waiting),now+101]});
	const later={...earlier,asOf:now+600000};
	const observations=await recentWaits(db,later);
	assert.equal(observations.length,3);
	assert.deepEqual(await recentWaits(db,{...later,epoch:"other"}),[]);
	assert.deepEqual(await recentWaits(db,{...later,blocks:["review_only"]}),[]);
	const ranking=comparison(later,observations);
	assert.equal(ranking.filter(x=>x.rulePick).length,1);
	assert(ranking.some(x=>x.defensiveIoc.ok && x.previousWait?.ageMinutes===10));
	assert(!portfolioPrompt(later,observations).includes("fixture-private-prose"));
	assert(!comparison(later,observations.map(x=>({...x,at:now-7*3600000}))).some(x=>x.previousWait));
	assert(!comparison(later,observations.map(x=>({...x,side:"other"}))).some(x=>x.previousWait));
	// Execute-mode short-circuit: skip paid LLM when no manageable AI holdings and no AI resting orders,
	// and either no eligible candidates exist or blocks prevent opening.
	{
		const { buildPortfolioSnapshot } = await import("../../src/portfolio/snapshot");
		const execPolicy = { ...defaults, mode: "execute" as const, leverage: 2 };
		const execMarkets = ["BTC", "ETH", "SOL"].map((symbol, idx) => ({
			symbol,
			hourly: Array.from({ length: 73 }, (_, i) => {
				const c = 100 + (i - 72) * (idx === 2 ? 0.05 : 0.01);
				return { t: now - (73 - i) * 3600000, o: c, h: c + 1, l: c - 1, c, v: 100 };
			}),
			observedAt: now,
			bid: 99.99,
			ask: 100,
			buyCapacity: 400,
			sellCapacity: 400,
			tick: 0.01,
			step: 0.001,
			min: 0.001,
			max: 100,
			multiplier: 1,
			minNotional: 5,
			funding: null,
			openInterest: null,
		}));
		const baseExecInput = {
			environment: snapshot.environment,
			epoch: snapshot.epoch,
			asOf: now,
			policy: execPolicy,
			markets: execMarkets,
			allowed: ["BTC", "ETH", "SOL"],
			holdings: [
				{
					uid: "quant-h1",
					symbol: "BTC",
					owner: "quant",
					strategy: "4h",
					side: "long" as const,
					notional: 50,
					risk: 0.5,
					quantity: 0.5,
					entry: 100,
					mark: 100,
					protected: true,
					fingerprint: "fp-q",
					stop: 99,
					profile: "medium_term",
					canExit: false,
				},
			],
			orders: [
				{
					id: "quant-o1",
					symbol: "ETH",
					side: "long" as const,
					owner: "quant",
					strategy: "4h",
					notional: 40,
					risk: 0.4,
					remaining: 40,
					status: "resting",
				},
			],
			account: {
				basis: "exchange_equity",
				asOf: now,
				equity: 500,
				wallet: 500,
				available: 400,
				dailyLoss: 0,
				remainingLoss: null,
				blocked: false,
				warn: false,
				maxPositions: 4,
				aiSlots: 1,
				aiLeverage: 2,
				held: 1,
				reserved: 1,
				aiHeld: 0,
				aiReserved: 0,
			},
			blocks: [] as string[],
			events: [] as string[],
		};
		let skipCalls = 0;
		const skipDeps = {
			now: () => now,
			assertCurrent: async () => {},
			complete: async () => {
				skipCalls++;
				throw Error("must not call LLM when short-circuited");
			},
			execute: async () => {
				throw Error("must not execute when short-circuited");
			},
		};
		const noCandSnap = await buildPortfolioSnapshot(
			{ ...baseExecInput, cycle: "skip-no-cand" },
			async () => "entry_window_wait",
		);
		assert.equal(noCandSnap.candidates.length, 0);
		const noCandRes = await evaluatePortfolio(db, noCandSnap, skipDeps);
		assert.equal(noCandRes.reasonCode, "no_eligible_entry");
		assert.equal(noCandRes.started, false);
		assert.equal(noCandRes.completed, true);
		assert.equal(skipCalls, 0);

		const blockedSnap = await buildPortfolioSnapshot({
			...baseExecInput,
			cycle: "skip-blocked",
			blocks: ["review_only"],
		});
		const blockedRes = await evaluatePortfolio(db, blockedSnap, skipDeps);
		assert.equal(blockedRes.reasonCode, "portfolio_entry_blocked");
		assert.equal(blockedRes.started, false);
		assert.equal(blockedRes.completed, true);
		assert.equal(skipCalls, 0);

		// When a manageable AI holding exists under review_only, LLM MUST still be invoked to review it.
		const aiReviewSnap = await buildPortfolioSnapshot({
			...baseExecInput,
			cycle: "keep-ai-review",
			blocks: ["review_only"],
			holdings: [{ ...baseExecInput.holdings[0], uid: "ai-h1", owner: "ai", canExit: true }],
			account: { ...baseExecInput.account, aiHeld: 1 },
		});
		let reviewCalls = 0;
		const reviewPlan = baseline(aiReviewSnap);
		const reviewRes = await evaluatePortfolio(db, aiReviewSnap, {
			...skipDeps,
			complete: async () => {
				reviewCalls++;
				return { text: JSON.stringify(reviewPlan), model: "fixture", usage: {} };
			},
			execute: async () => ({
				started: true,
				completed: true,
				reasonCode: "portfolio_review",
				message: "ok",
			}),
		});
		assert.equal(reviewCalls, 1);
		assert.equal(reviewRes.reasonCode, "portfolio_review");

		// Multi-select proposal must remain strictly rejected as portfolio_selection_conflict with 0 executions.
		const multiConflictSnap = await capture("multi-select-conflict");
		assert(multiConflictSnap.candidates.length >= 2);
		const conflictPlan = {
			...baseline(multiConflictSnap),
			choices: multiConflictSnap.candidates.map((c, idx) =>
				idx < 2
					? { candidateId: c.id, action: "select" as const, reasonCode: "relative_strength" as const, rationale: "both strong" }
					: { candidateId: c.id, action: "reject" as const, reasonCode: "risk" as const, rationale: "skip" },
			),
			preferred: multiConflictSnap.candidates[0].id,
		};
		let conflictExecCalled = false;
		const conflictRes = await evaluatePortfolio(db, multiConflictSnap, {
			...deps,
			complete: async () => ({
				text: JSON.stringify(conflictPlan),
				model: "fixture",
				usage: { tokens: 40 },
			}),
			execute: async () => {
				conflictExecCalled = true;
				throw Error("should not execute on selection_conflict");
			},
		});
		assert.equal(conflictRes.completed, false);
		assert.equal(conflictRes.reasonCode, "portfolio_selection_conflict");
		assert.equal(conflictExecCalled, false);
	}
	console.log(
		"PASS AI portfolio read-only capture, shadow audit, dedup, malformed model response, provider failure and isolation",
	);
} finally {
	db.close();
}
