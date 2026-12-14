import assert from "node:assert/strict";
import {createClient} from "@libsql/client";
import {digest} from "../../src/portfolio/policy";
import {initPortfolio,history} from "../../src/portfolio/store";
import {decisionSource} from "../../src/portfolio/decisionHistory";
import {quantEnvironment} from "../../src/quant/environment";
import {bootstrapSchema} from "../../src/database/bootstrapSchema";
import {cleanupRetainedData,readRetentionConfig,prepareRetentionIndexes,trimGateDiagnostics} from "../../src/database/dataRetention";
import {readSnapshots,archiveSnapshots} from "../../src/database/portfolioArchive";
import {createDataRetentionScheduler} from "../../src/scheduler/dataRetentionScheduler";

const now=Date.now(),day=86400000,old=now-61*day,env=quantEnvironment().id;
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const dir=mkdtempSync(join(tmpdir(),'quant-tier-'));
const db=createClient({url:'file:'+join(dir,'tier.db').replaceAll('\\','/')});
const config=readRetentionConfig({});
assert.equal(config.snapshotDays,60);
assert.equal(config.gateDays,14);
for(const value of ["-1","1.5","3651","NaN",""]) {
    assert.throws(()=>readRetentionConfig({DATA_RETENTION_GATE_DAYS:value}));
    assert.throws(()=>readRetentionConfig({DATA_RETENTION_SNAPSHOT_DAYS:value}));
}
async function add(cycle:string,status="reviewed",at=old) {
    const base={version:1,environment:env,cycle,asOf:at,epoch:"e",account:{equity:15,held:0,reserved:0},
        signalBatch:{signals:[{symbol:"BTC",signalId:"ref",filters:["breakout"]}]},allowed:["BTC"],
        candidates:[{id:"a",quote:{symbol:"BTC",side:"long"},features:"x".repeat(16000)}],
        blocks:[],holdings:[],events:["保留原始证据"],universe:[1,2]};
    const id=digest(base);
    await db.execute({sql:`INSERT INTO ai_portfolio_cycles VALUES(?,?, 'e',?, 'execute',?,?,?,?,'model','{}','{"preferred":"a"}','{}',NULL,?)`,
        args:[id,env,cycle,at,at+10000,JSON.stringify({...base,snapshotId:id}),status,at]});
    return id;
}
const bytes=async (table:string)=>JSON.stringify((await db.execute("SELECT * FROM "+table+" ORDER BY rowid")).rows);
try {
    await bootstrapSchema(db);
    await initPortfolio(db);
    await prepareRetentionIndexes(db);
    const id=await add("event-1");
    await add("boundary","shadow",now-60*day);
    for (const status of ["sending","validated","reserved","planning","reviewing","check_required","settled"])
        await add(status,status);
    const linked=await add("linked");
    await db.execute({sql:"INSERT INTO ai_portfolio_actions VALUES(?,'candidate:a','select','{}','settled','intent','{}',1)",args:[linked]});
    const reserved=await add("reserved-history");
    await db.execute({sql:"INSERT INTO account_risk_reservations VALUES('r',?,'portfolio',?,'BTC','long',1,1,1,1,1,'released',1,1,1)",args:[env,reserved]});
    const thesis=await add("thesis");
    await db.execute({sql:"INSERT INTO ai_position_theses VALUES(?,'p',1,?,'{}',1)",args:[env,thesis]});
    await db.execute(`INSERT INTO trades(order_id,symbol,position_uid,side,type,price,quantity,leverage,pnl,fee,timestamp,status)
        VALUES ('open','BTC','p','long','open',1,2,1,NULL,.01,'2000-01-01','filled'),
               ('close','BTC','p','long','close',2,2,1,1.97,.03,'2000-01-02','filled')`);
    const protectedTables=["trades","ai_position_theses","account_risk_reservations","ai_portfolio_actions"];
    const before=await Promise.all(protectedTables.map(bytes));
    const historyBefore=await history(db,env,1,id);
    const original=(await db.execute({sql:"SELECT * FROM ai_portfolio_cycles WHERE id=?",args:[id]})).rows[0];
    const page=await decisionSource(db,true);
    const log=async()=>JSON.stringify((await db.execute({sql:"SELECT * FROM "+page.sql+" ORDER BY id",args:page.args})).rows);
    const logsBefore=await log();
    await db.executeMultiple(`
      INSERT INTO scanner_gate_events(stage,gate_id,action,reason_code,symbol,created_at) VALUES
        ('pipeline','test','block','low','BTC','2000-01-01'),('open_position','test','pass','opened','BTC','2000-01-01'),
        ('pre_trade_risk','test','block','halt','BTC','2000-01-01');
      INSERT INTO scanner_gate_events(stage,gate_id,action,reason_code,symbol,created_at,signal_id) VALUES
        ('aggregator','test','pass','ok','BTC','2000-01-01','trade-proof');
      CREATE TABLE scanner_bridge_orders(signal_id TEXT PRIMARY KEY);
      INSERT INTO scanner_bridge_orders VALUES ('trade-proof');
    `);
    const preview=await cleanupRetainedData(db,config,{now});
    assert.equal(preview.archive?.matched,1);
    assert.equal(preview.tables.find(t=>t.table==="scanner_gate_events")?.matchedCount,1);
    assert.equal(await bytes("ai_portfolio_snapshot_archive"),"[]");
    assert.equal((await cleanupRetainedData(db,{...config,snapshotDays:0,gateDays:0},{now,dry:false})).archive,undefined);
    await db.executeMultiple(`CREATE TRIGGER sabotage AFTER INSERT ON ai_portfolio_snapshot_archive
        BEGIN UPDATE ai_portfolio_snapshot_archive SET payload=x'00'; END;`);
    const failed=await archiveSnapshots(db,{now,days:60,limit:10,dry:false});
    assert.equal(failed.failed,1);
    assert.equal(await bytes("ai_portfolio_snapshot_archive"),"[]");
    assert.deepEqual(await history(db,env,1,id),historyBefore);
    await db.execute("DROP TRIGGER sabotage");
    const result=await cleanupRetainedData(db,config,{now,dry:false});
    assert.deepEqual(result.errors,[]);
    assert.equal(result.archive?.archived,1);
    assert(result.archive!.savedBytes>10000);
    assert.equal(result.deletedCount,1);
    await trimGateDiagnostics(db,1);
    assert.equal((await db.execute("SELECT count(*) n FROM scanner_gate_events")).rows[0].n,3);
    assert.deepEqual(await Promise.all(protectedTables.map(bytes)),before);
    assert.equal(await log(),logsBefore);
    assert.deepEqual(await history(db,env,1,id),historyBefore);
    const restored=await readSnapshots(db,(await db.execute({sql:"SELECT * FROM ai_portfolio_cycles WHERE id=?",args:[id]})).rows);
    assert.equal(JSON.stringify(restored[0]),original.snapshot);
    assert.equal((await cleanupRetainedData(db,config,{now,dry:false})).archive?.archived,0);
    await add("automatic","shadow",now-90*day);
    const worker=createDataRetentionScheduler(db,{env:{DATA_RETENTION_SNAPSHOT_DAYS:"80"},logger:{info(){},warn(m){throw Error(m);}}});
    await worker.runOnce();
    assert.equal((await db.execute("SELECT count(*) n FROM ai_portfolio_snapshot_archive")).rows[0].n,2);
    await db.execute("UPDATE ai_portfolio_snapshot_archive SET sha256='changed'");
    await assert.rejects(history(db,env,1,id),/portfolio_archive_identity/);
    console.log("PASS tiered storage, preview, restore, integrity rollback, schedule, audit and fill protection");
} finally {db.close();try {rmSync(dir,{recursive:true,force:true,maxRetries:2});}catch {}}
