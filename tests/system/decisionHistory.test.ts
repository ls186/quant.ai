import assert from "node:assert/strict";
import {createClient} from "@libsql/client";
import {CREATE_TABLES_SQL} from "../../src/database/schema";
import {decisionSource} from "../../src/portfolio/decisionHistory";
import {decisionPerformance} from "../../src/portfolio/performance";
import {quantEnvironment} from "../../src/quant/environment";

const db=createClient({url:"file::memory:"});
const at=Date.parse("2026-12-14T10:00:00+08:00");
const env=quantEnvironment().id;
try {
    await db.executeMultiple(CREATE_TABLES_SQL);
    const action={toolName:"openPosition",output:{positionUid:"old",orderId:"a",success:true}};
    await db.execute({sql:`INSERT INTO agent_decisions VALUES
        (1,'2026-12-14T09:59:59+08:00',1,?,'open',?,1000,0),
        (2,'2026-12-14T10:01:00+08:00',0,'{}','audit','[]',10000,0),
        (3,'2026-12-14T10:02:00+08:00',2,?,'wait','[]',5000,0)`,
        args:[JSON.stringify({__meta:{model:"m",strategy:"old"}}),JSON.stringify([action,action]),
            JSON.stringify({__meta:{model:"m",strategy:"old"}})]});
    const legacy=await decisionPerformance(db,100,12);
    assert.equal(legacy.total,2);
    assert.equal(legacy.models[0].samples,0);
    assert.equal(legacy.models[0].winRate,null);
    await db.executeMultiple(`
        CREATE TABLE ai_portfolio_cycles(id TEXT PRIMARY KEY,environment TEXT,cycle TEXT,as_of INTEGER,model TEXT,
            mode TEXT,status TEXT,usage TEXT,snapshot TEXT,proposal TEXT,reason TEXT);
        CREATE TABLE ai_portfolio_actions(cycle_id TEXT,action TEXT,status TEXT,receipt TEXT);
        INSERT INTO trades(order_id,position_uid,symbol,side,type,price,quantity,leverage,pnl,fee,timestamp,status) VALUES
          ('a','old','ABC','long','open',5,1,1,NULL,0.1,'t','filled'),
          ('b','old','ABC','long','close',4,1,1,-1.2,0.2,'t','filled'),
          ('c','new','XYZ','short','open',6,2,1,NULL,0.2,'t','filled'),
          ('d','new','XYZ','short','close',4,1,1,1.8,0.2,'t','filled'),
          ('e','quant','XYZ','short','close',4,1,1,800,0,'t','filled');
        INSERT INTO ai_portfolio_actions VALUES ('s','select','settled','{"uid":"new","orderId":"c"}');
    `);
    for (const [id,scope,mode,ts] of [["s",env,"execute",at],["t",env,"shadow",at+1000],["u","foreign","execute",at+2000]] as const)
        await db.execute({sql:`INSERT INTO ai_portfolio_cycles VALUES (?,?,?,?,'m',?,'settled','{"inputTokens":4,"outputTokens":5}','{}','{}',NULL)`,
            args:[id,scope,"event-1",ts,mode]});
    const page=await decisionSource(db,true,{size:2,offset:1,start:new Date(at).toISOString()});
    assert.equal((await db.execute(page.count!)).rows[0].total,4);
    const ids=await db.execute({sql:`SELECT id FROM ${page.sql} ORDER BY julianday(timestamp) DESC,id DESC`,args:page.args});
    assert.deepEqual(ids.rows.map(r=>r.id),[2,"portfolio:t"]);
    const partial=await decisionPerformance(db,100,12);
    assert.equal(partial.total,3);
    assert.equal(partial.models[0].totalTokens,9);
    assert.equal(partial.models[0].samples,1);
    assert.equal(partial.models[0].netPnl,-1.2);
    await db.execute(`INSERT INTO trades(order_id,position_uid,symbol,side,type,price,quantity,leverage,pnl,fee,timestamp,status)
        VALUES('f','new','XYZ','short','close',3,1,1,2.8,0.2,'t','filled')`);
    const closed=await decisionPerformance(db,100,12);
    assert.equal(closed.models[0].samples,2);
    assert.equal(closed.models[0].winRate,0.5);
    assert.equal(closed.strategies[0].netPnl,4.6);
    assert(Math.abs(closed.models[0].netPnl-3.4)<1e-9);
    await db.execute("UPDATE agent_decisions SET actions_taken=(SELECT actions_taken FROM agent_decisions WHERE id=1) WHERE id=3");
    const ambiguous=await decisionPerformance(db,100,12);
    assert.equal(ambiguous.ambiguousPositions,1);
    assert.equal(ambiguous.models[0].samples,1);
    console.log("PASS merged history, mixed offsets, fee-inclusive lifecycle attribution and conflict exclusion");
} finally { db.close(); }
