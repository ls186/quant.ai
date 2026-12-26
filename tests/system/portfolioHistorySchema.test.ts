import assert from "node:assert/strict";
import { createClient, type Client } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { decisionSource } from "../../src/portfolio/decisionHistory";
import { history, initPortfolio } from "../../src/portfolio/store";
import { quantEnvironment } from "../../src/quant/environment";

const env = quantEnvironment().id;
const reason = "cross_engine_positions_read_failed";
const read = "position_read_failed";
const valuation = "position_valuation_failed";
const modern = createClient({ url: "file::memory:" });
const legacy = createClient({ url: "file::memory:" });
const count = 24;

async function seed(db: Client, prefix: string) {
    for (let i = 0; i < count; i++) {
        await db.execute({
            sql: `INSERT INTO ai_portfolio_cycles
                (id,environment,epoch,cycle,mode,as_of,expires,snapshot,status,reason,updated)
                VALUES (?,?,'e',?,'execute',?,1000,?,'released',?,1000)`,
            args: [prefix + i, env, String(i), i, JSON.stringify({cycle: String(i)}), reason],
        });
        await db.execute({
            sql: `INSERT INTO ai_portfolio_actions (cycle_id,target,action,decision,status,updated)
                VALUES (?,'candidate','select','{}','released',1000)`,
            args: [prefix + i],
        });
    }
}

async function addStep(db: Client, id: string, detail: string) {
    await db.execute({
        sql: `INSERT INTO ai_portfolio_execution_steps VALUES
            (?,'candidate','quote','released',?,1000,10,NULL)`,
        args: [id, detail],
    });
}

async function check(db: Client, prefix: string) {
    const ids = Array.from({ length: count }, (_, i) => prefix + (count - 1 - i));
    let queries = 0;
    const counted = new Proxy(db, {
        get(target, key) {
            if (key === "execute") return (...args: Parameters<Client["execute"]>) => {
                queries++;
                return target.execute(...args);
            };
            return Reflect.get(target, key);
        },
    });
    // Start counting before the first history read. No schema warm-up.
    const rows = await history(counted, env, count);
    assert.equal(queries, 3);
    assert.deepEqual(rows.map(row => row.id), ids);
    for (const row of rows) {
        assert.equal(row.reason, reason);
        assert.equal(row.status, "released");
        assert.deepEqual(row.actions.map(a => a.cycle_id), [row.id]);
    }
    for (const page of [undefined, { size: count, offset: 0 }, { size: 7, offset: 5 }]) {
        queries = 0;
        const source = await decisionSource(counted, true, page);
        const logs = await counted.execute({ sql: "SELECT portfolio FROM " + source.sql, args: source.args });
        assert.equal(queries, 2);
        const selected = page ? ids.slice(page.offset, page.offset + page.size) : ids;
        assert.deepEqual(logs.rows.map(row => JSON.parse(String(row.portfolio)).id).sort(), [...selected].sort());
        for (const log of logs.rows) {
            const value = JSON.parse(String(log.portfolio));
            assert.equal(value.reason, reason);
            assert.equal(value.status, "released");
        }
    }
}

try {
    await modern.executeMultiple(CREATE_TABLES_SQL);
    await legacy.executeMultiple(CREATE_TABLES_SQL);
    await initPortfolio(modern);
    // Build a pre-diagnostics schema without initializing or warming the old client.
    const ddl = await modern.execute(`SELECT sql FROM sqlite_master WHERE type='table'
        AND name IN ('ai_portfolio_cycles','ai_portfolio_actions')`);
    for (const row of ddl.rows) await legacy.execute(String(row.sql));
    await seed(modern, "modern-");
    await seed(legacy, "legacy-");
    // Optional step data must neither duplicate cycles nor override their public reason.
    await addStep(modern, "modern-0", read);
    await addStep(modern, "modern-1", valuation);
    await addStep(modern, "modern-2", "unrecognized");
    await check(modern, "modern-");
    await check(legacy, "legacy-");
    await check(modern, "modern-");
    await initPortfolio(legacy);
    await check(legacy, "legacy-");
    await addStep(legacy, "legacy-0", valuation);
    await check(legacy, "legacy-");
    await check(modern, "modern-");
    console.log("PASS 24-cycle history (3 queries), compact and paginated logs (2), migration and database isolation");
} finally {
    modern.close();
    legacy.close();
}
