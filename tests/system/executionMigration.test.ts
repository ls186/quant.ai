import "./helpers/safetyPreload.mjs";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createClient } from "@libsql/client";

Object.assign(process.env, { EXCHANGE:"okx", TRADING_ACCOUNT_ID:"fixture-a", CLOSE_POSITION_PASSWORD:"offline-migration" });
delete process.env.INITIAL_BALANCE;
const { bindRuntimeOwner, checkExecutionOwner, executionIdentity } = await import("../../src/quant/environment");
const { initDatabase } = await import("../../src/database/init");
const { getAccountHalt, assertAccountRiskIncreaseAllowed, latchAccountHalt } = await import("../../src/services/accountSafety");
const { recordAccountAssets } = await import("../../src/scheduler/accountRecorder");
const url = process.env.DATABASE_URL!;
const key = generateKeyPairSync("ed25519");
const owner = executionIdentity().id;
const cli = "src/database/reconcileAccountHistory.ts";
const legacy = JSON.stringify({reason:"account_drawdown_force_close", triggeredAt:"2020-01-01T00:00:00Z", closeRequired:true});
const db = createClient({url});
const command = (file: string, args: string[], reject = false) => {
  const child = spawnSync(process.execPath, ["--import","tsx",file,...args], {
    encoding:"utf8", windowsHide:true, timeout:60000,
    env:{...process.env,ACCOUNT_HISTORY_AUTHORITY_SPKI:key.publicKey.export({type:"spki", format:"der"}).toString("base64")},
  });
  if (reject) {
    assert.equal(child.status, 1, child.stderr);
    return child.stderr;
  }
  assert.equal(child.status, 0, child.stderr + child.stdout.slice(-1200));
  return child.stdout;
};
const preview = (mode:string) => JSON.parse(command(cli,[mode]));
const apply = (view:any, reject = false) => {
  const prefix = process.env.DATABASE_URL!.slice(5);
  const statement = Buffer.from("independent fixture positions and orders " + owner);
  const data = Buffer.from(JSON.stringify({ source:owner, ...view, auditor:"fixture", statementId:"fixture-3",
    statementSha256:createHash("sha256").update(statement).digest("hex") }));
  writeFileSync(prefix+".json",data);
  writeFileSync(prefix+".sig",sign(null,data,key.privateKey));
  writeFileSync(prefix+".txt",statement);
  return command(cli,["apply",prefix+".json",prefix+".sig",prefix+".txt"],reject);
};
const addHalt = (client:typeof db) => client.execute({sql:"INSERT INTO system_config(key,value,updated_at) VALUES('safety:account_halt',?,datetime('now'))",args:[legacy]});
const snapshot = {total:"790",available:"500",unrealisedPnl:"0"};
try {
  await db.execute("CREATE TABLE old_marker(id INTEGER)");
  assert.equal(preview("preflight").ledger,null);
  assert.equal((await db.execute("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'")).rows[0].n,1);
  await initDatabase({exitOnError:false});
  await db.execute(`INSERT INTO positions(position_uid,exchange,symbol,side,quantity,entry_price,current_price,liquidation_price,
    unrealized_pnl,leverage,entry_order_id,opened_at,source,opened_strategy) VALUES('old','okx','SOL','long',2,100,101,55,2,2,'old',datetime('now','-1 hour'),'ai','llm_resting_limit')`);
  await assert.rejects(bindRuntimeOwner(db), /未绑定/);
  await assert.rejects(assertAccountRiskIncreaseAllowed(db,async()=>snapshot), /未绑定/);
  await assert.rejects(latchAccountHalt(db,"other"), /未绑定/);
  assert.equal(await recordAccountAssets(true,snapshot,db), null);
  assert.equal(await checkExecutionOwner(db),false);
  await addHalt(db);
  assert.deepEqual(preview("preview").rows,[]);
  const first = preview("preview-owner");
  assert.match(apply({...first,source:"okx:testnet:000000000000000000000000"},true),/Wrong owner/);
  assert.match(apply({...first,observedAt:Date.now()-1000000},true),/stale/);
  await db.execute("UPDATE positions SET current_price=102");
  assert.match(apply(first,true),/stale/);
  const proof = preview("preview-owner");
  await db.execute("CREATE TRIGGER fail_audit BEFORE INSERT ON system_config WHEN NEW.key LIKE 'account_history:audit:%' BEGIN SELECT RAISE(ABORT,'audit failure'); END");
  assert.match(apply(proof,true),/audit failure/);
  assert.equal(await checkExecutionOwner(db),false);
  await db.execute("DROP TRIGGER fail_audit");
  apply(proof);
  assert.match(apply(proof,true),/already bound/);
  assert.equal((await getAccountHalt(db))?.ownershipUnverified,true);
  const obsolete = preview("preview-halt");
  await db.execute("UPDATE system_config SET updated_at='changed' WHERE key='safety:account_halt'");
  assert.match(apply(obsolete,true),/stale/);
  const approved = preview("preview-halt");
  await db.execute("CREATE TRIGGER fail_halt_audit BEFORE INSERT ON system_config WHEN NEW.key LIKE 'account_history:audit:%' BEGIN SELECT RAISE(ABORT,'halt audit failure'); END");
  assert.match(apply(approved,true),/halt audit failure/);
  assert.equal((await db.execute("SELECT value FROM system_config WHERE key='safety:account_halt'")).rows[0].value,legacy);
  await db.execute("DROP TRIGGER fail_halt_audit");
  apply(approved);
  apply(approved,true);
  const audits = await db.execute("SELECT value FROM system_config WHERE key LIKE 'account_history:audit:%'");
  assert.equal(audits.rows.length,2);
  assert.ok(audits.rows.some(row=>JSON.parse(String(row.value)).priorHalt?.value===legacy));
  await assert.rejects(assertAccountRiskIncreaseAllowed(db,async()=>snapshot), /熔断/);
  command("tests/system/accountHistoryUpgrade.test.ts",["migrated",url]);

  // Different, fully tagged ledger. Each pending asset alone must prevent automatic adoption.
  process.env.DATABASE_URL = url+"-tagged";
  const other = createClient({url:process.env.DATABASE_URL});
  try {
    await initDatabase({exitOnError:false});
    await other.execute({sql:"INSERT INTO account_history(timestamp,total_value,available_cash,unrealized_pnl,realized_pnl,return_percent,environment) VALUES('2020',790,500,0,0,0,?)",args:[owner]});
    await other.executeMultiple("CREATE TABLE tokenized_stock_contract_positions(status TEXT,quantity REAL,metadata_json TEXT); INSERT INTO tokenized_stock_contract_positions VALUES('OPEN',2,'{}')");
    await assert.rejects(bindRuntimeOwner(other),/未绑定/);
    await other.execute("UPDATE tokenized_stock_contract_positions SET status='CLOSED',quantity=0");
    await other.executeMultiple("CREATE TABLE llm_resting_orders(status TEXT,environment TEXT); INSERT INTO llm_resting_orders VALUES('open','foreign')");
    await assert.rejects(bindRuntimeOwner(other),/未绑定/);
    assert.match(command(cli,["preview-owner"],true),/Foreign/);
    await other.execute({sql:"UPDATE llm_resting_orders SET environment=?",args:[owner]});
    const pending = preview("preview-owner");
    assert.equal(pending.inventory.llm_resting_orders.length,1);
    await other.execute("UPDATE llm_resting_orders SET status='uncertain'");
    assert.match(apply(pending,true),/stale/);
    await addHalt(other);
    apply(preview("preview-owner"));
    apply(preview("preview-halt"));
    const expectedHalt = await getAccountHalt(other);
    assert.equal(expectedHalt?.autoRecoveryBlocked,true);
    assert.equal(expectedHalt?.closeRequired,false);
    assert.deepEqual(expectedHalt?.previousHalt,JSON.parse(legacy));
    const { createExchangeClient } = await import("../../src/services/exchangeClient");
    Object.assign(createExchangeClient(),{getPositions:async()=>[],getOpenOrders:async()=>[],getOpenConditionalOrders:async()=>[]});
    const { createApiRoutes } = await import("../../src/api/routes");
    const app = createApiRoutes();
    const login = await app.request("/api/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({password:"offline-migration"})});
    const {token} = await login.json() as any;
    const recover = () => app.request("/api/ops/account-halt/recover",{method:"POST",
      headers:{"Content-Type":"application/json",Authorization:"Bearer "+token}, body:JSON.stringify({acknowledged:true,expectedHalt})});
    assert.equal((await recover()).status,409);
    await other.execute("UPDATE llm_resting_orders SET status='cancelled'");
    const result = await recover();
    assert.equal(result.status,200,await result.text());
    assert.equal(await getAccountHalt(other),null);
    assert.equal((await other.execute("SELECT COUNT(*) n FROM account_history")).rows[0].n,1);
  } finally {other.close();}
  console.log("PASS signed execution and halt migration, real restart, reduction and manual recovery");
} finally {db.close();}
