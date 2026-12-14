// node --import tsx scripts/benchmark-decision-history.mjs
// In-memory fixture. Never reads account data, trading config or a production database.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { decisionSource } from "../src/portfolio/decisionHistory.ts";
import { quantEnvironment } from "../src/quant/environment.ts";

const db = new DatabaseSync(":memory:");
const reader = {execute: async sql => ({rows:db.prepare(sql).all()})};
db.exec(`
    CREATE TABLE agent_decisions(id INTEGER PRIMARY KEY,timestamp,iteration,decision,actions_taken,market_analysis,account_value,positions_count);
    CREATE INDEX instant ON agent_decisions(julianday(timestamp) DESC,id DESC);
    CREATE TABLE ai_portfolio_cycles(id TEXT PRIMARY KEY,environment,cycle,as_of INTEGER,model,mode,status,usage,snapshot,proposal,reason);
    CREATE INDEX portfolio_history ON ai_portfolio_cycles(environment,as_of DESC);
    CREATE TABLE ai_portfolio_actions(cycle_id,target,action,status,receipt,PRIMARY KEY(cycle_id,target));
    CREATE TABLE trades(position_uid,pnl,type,status);
    CREATE INDEX uid ON trades(position_uid);
`);
const old = db.prepare("INSERT INTO agent_decisions VALUES (?,?,1,'legacy','[]','{}',100,0)");
const current = db.prepare("INSERT INTO ai_portfolio_cycles VALUES (?,?,?,?,'fixture','execute','reviewed','{}',?,'{}',NULL)");
const snapshot = JSON.stringify({account:{equity:100},candidates:[{id:"a",quote:{symbol:"ABC"}}],padding:"x".repeat(12160)});
const env = quantEnvironment().id;
function measure(src, size, offset) {
    const page=db.prepare(`SELECT * FROM ${src.sql} ORDER BY julianday(timestamp) DESC,id DESC LIMIT ? OFFSET ?`);
    const count=db.prepare(src.count?.sql ?? `SELECT COUNT(*) total FROM ${src.sql}`);
    function run() {
        const ids = page.all(...src.args,size,src.count ? 0 : offset).map(r=>r.id);
        return {ids,total:count.get(...(src.count?.args ?? src.args)).total};
    }
    const result=run();
    const ms=Array.from({length:5},()=>{
        const start=performance.now();
        run();
        return performance.now()-start;
    }).sort((a,b)=>a-b)[2];
    return {result,ms:Number(ms.toFixed(3))};
}
let written=0;
for(const n of [100,1000,5000]) {
    db.exec("BEGIN");
    for (;written<n;written++) {
        const at=Date.UTC(2026,0,1)+written*300000;
        old.run(written,new Date(at-1000).toISOString());
        current.run("cycle-"+written,env,String(written),at,snapshot);
    }
    db.exec("COMMIT");
    for(const [size,offset] of [[1,0],[20,40]]) {
        const before=measure(await decisionSource(reader,true),size,offset);
        const after=measure(await decisionSource(reader,true,{size,offset}),size,offset);
        assert.deepEqual(after.result,before.result);
        console.log(JSON.stringify({rows:2*n,size,offset,beforeMs:before.ms,afterMs:after.ms}));
    }
}
db.close();
