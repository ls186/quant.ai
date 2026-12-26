import "./helpers/safetyPreload.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createClient } from "@libsql/client";

const [phase, target] = process.argv.slice(2);
const url = target || process.env.DATABASE_URL!;
Object.assign(process.env, {
  EXCHANGE:"okx", TRADING_ACCOUNT_ID:"cold-fixture", INITIAL_BALANCE:"1000",
  DATABASE_URL:url, TRADING_MEMORY_DATABASE_URL:url+"-memory",
});
const db = createClient({url});
const values = async () => (await db.execute("SELECT total_value FROM account_history ORDER BY id")).rows.map(r=>r.total_value);
const config = async (key:string) => (await db.execute({sql:"SELECT value FROM system_config WHERE key=?",args:[key]})).rows[0]?.value;
const run = (step:string, path:string) => new Promise<boolean>((resolve,reject)=>{
  const child = spawn(process.execPath,["--import","tsx",fileURLToPath(import.meta.url),step,path],
    {windowsHide:true, timeout:60000});
  let log = "";
  child.stdout.on("data",data=>{log+=data;});
  child.stderr.on("data",data=>{log+=data;});
  child.once("error",reject);
  child.once("close",code=>{
    if (code===0) resolve(true);
    else if (step==="race" && code===75) resolve(false);
    else reject(new Error(step+" "+log.slice(-1600)));
  });
});

try {
  if (!phase) {
    await run("direct",url);
    await run("restart",url);
    await run("standalone",url+"-standalone");
    await run("interrupted",url+"-interrupted");
    await run("resume",url+"-interrupted");
    await run("ambiguous",url+"-old");
    await run("ambiguous-restart",url+"-old");
    await run("rollback",url+"-rollback");
    await run("standalone",url+"-rollback");
    await run("no-config",url+"-conflict");
    await run("conflict",url+"-conflict");
    const starts = await Promise.all([run("race",url+"-race"),run("race",url+"-race")]);
    assert.ok(starts.some(Boolean),"at least one initializer must succeed");
    await run("resume",url+"-race");
    console.log("PASS direct startup, independent initialization, atomic rollback, restart, concurrency and ambiguous settings-only ledger");
  } else {
    if (phase === "ambiguous")
      await db.execute("CREATE TABLE system_config(key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at TEXT NOT NULL)");
    if (phase === "restart" || phase === "resume") process.env.INITIAL_BALANCE = "5000";
    if (phase === "no-config") {
      delete process.env.INITIAL_BALANCE;
      await import("../../src/database/startupPreflight");
      assert.deepEqual(await values(),[]);
    } else if (phase === "conflict") {
      await assert.rejects(import("../../src/database/startupPreflight"),/INITIAL_BALANCE/);
      assert.deepEqual(await values(),[]);
    } else if (phase === "rollback") {
      delete process.env.TRADING_ACCOUNT_ID;
      delete process.env.OKX_API_KEY;
      await assert.rejects(import("../../src/database/startupPreflight"),/账户或交易网络/);
      assert.equal((await db.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.length,0);
    } else {
      if (phase !== "standalone" && phase !== "race") {
        await import("../../src/database/startupPreflight");
        await import("../../src/config/loadStartupSettings");
      }
      if (phase === "interrupted") {
        assert.deepEqual(await values(),[1000]);
        assert.equal(await config("account_history:origin"),"new");
      } else {
        const {initDatabase} = await import("../../src/database/init");
        try { await initDatabase({exitOnError:false}); }
        catch (error) {
          // The losing process can fail closed on WAL/DDL contention. Do not
          // retry partially executed scripts or enter business code on failure.
          if (phase === "race" && (error as {code?:string}).code === "SQLITE_BUSY") {
            db.close();
            process.exit(75);
          }
          throw error;
        }
        const {bindRuntimeOwner,checkExecutionOwner} = await import("../../src/quant/environment");
        const snapshot = {total:"790",available:"100",unrealisedPnl:"0"};
        if (phase.startsWith("ambiguous")) {
          await assert.rejects(bindRuntimeOwner(db),/未绑定/);
          const {recordAccountAssets} = await import("../../src/scheduler/accountRecorder");
          const {assertAccountRiskIncreaseAllowed} = await import("../../src/services/accountSafety");
          assert.equal(await recordAccountAssets(true,snapshot,db),null);
          await assert.rejects(assertAccountRiskIncreaseAllowed(db,async()=>snapshot),/未绑定/);
          assert.equal(await checkExecutionOwner(db),false);
          assert.deepEqual(await values(),[]);
        } else {
          await bindRuntimeOwner(db);
          assert.equal(await config("account_history:origin"),"new");
          assert.equal(await config("account_history:configured_seed"),"1");
          assert.equal(JSON.parse(String(await config("runtime:AI_PORTFOLIO"))).policy.mode,"shadow");
          assert.deepEqual(await values(),phase === "restart" ? [1000,790] : [1000]);
          if (phase !== "race") {
            const {inspectAndApplyAccountSafety,assertAccountRiskIncreaseAllowed} = await import("../../src/services/accountSafety");
            const inspect = async () => {
              const {risk,halt} = await inspectAndApplyAccountSafety(db,snapshot);
              assert.equal(risk.baselineEquity,1000);
              assert.equal(risk.drawdownPercent,21);
              assert.equal(halt?.reason,"account_drawdown_force_close");
              await assert.rejects(assertAccountRiskIncreaseAllowed(db,async()=>snapshot),/熔断/);
            };
            await inspect();
            if (phase !== "restart") {
              const {recordAccountAssets} = await import("../../src/scheduler/accountRecorder");
              assert.equal((await recordAccountAssets(true,snapshot,db))?.returnPercent,-21);
              await inspect();
            }
          }
        }
      }
    }
  }
} finally {db.close();}
