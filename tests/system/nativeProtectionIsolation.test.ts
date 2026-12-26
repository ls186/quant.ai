import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { ensureNativeProtection } from "../../src/services/nativeProtection";
import { getAccountHalt, latchAccountHalt } from "../../src/services/accountSafety";
import { pendingNativeProtections } from "../../src/services/nativeProtectionJournal";
import { stopDetails } from "./helpers/protectiveStops";

async function main() {
  Object.assign(process.env, { EXCHANGE: "binance", BINANCE_API_KEY: "fixture", BINANCE_API_SECRET: "fixture", BINANCE_USE_TESTNET: "true" });
  const folder = mkdtempSync(join(tmpdir(), "native-isolation-"));
  const source = join(folder, "original.db"), copy = join(folder, "test.db");
  const url = (path: string) => `file:${path.replaceAll("\\", "/")}`;
  const seed = createClient({ url: url(source) });
  await seed.executeMultiple(CREATE_TABLES_SQL);
  await (await import("../../src/quant/environment")).bindRuntimeOwner(seed);
  for (const symbol of ["BTC", "ETH"]) await seed.execute({
    sql: `INSERT INTO positions(position_uid,symbol,side,quantity,entry_price,current_price,liquidation_price,unrealized_pnl,leverage,entry_order_id,opened_at,risk_profile)
      VALUES(?,?,'long',1,100,100,50,0,20,?,?,'scalp')`, args: [symbol, symbol, symbol, new Date().toISOString()] });
  seed.close(); const originalBytes = readFileSync(source); copyFileSync(source, copy);
  let db = createClient({ url: url(copy) });
  let contractFailure = true, loseResponse = false, pendingVisible = false, flat = false, cancelFailure = false;
  let invalidSnapshot: unknown = undefined, sequence = 0, requireHaltOnEth = true;
  const remote = new Map<string, { clientOrderId: string; details: ReturnType<typeof stopDetails> }>();
  const placed: string[] = [], cancelled: string[] = [];
  const client: any = {
    getPositions: async () => invalidSnapshot !== undefined ? invalidSnapshot : flat ? [] : ["BTC", "ETH"].map(symbol => ({ contract: `${symbol}_USDT`, size: 1, entryPrice: 100, leverage: 20 })),
    getContractInfo: async (contract: string) => {
      if (contract === "BTC_USDT" && contractFailure) throw new Error("BTC contract lookup failed");
      if (contract === "ETH_USDT" && requireHaltOnEth) assert(await getAccountHalt(db), "Halt must be durable before proceeding to other symbols");
      return { priceTick: 0.01 };
    },
    placeProtectiveStop: async (contract: string, side: "long" | "short", price: number, clientOrderId: string) => {
      const id = String(++sequence); placed.push(contract);
      remote.set(id, { clientOrderId, details: stopDetails(contract, id, side, price) });
      if (contract === "BTC_USDT" && loseResponse) throw new Error("BTC accepted; response lost");
      return id;
    },
    getProtectiveStop: async (_contract: string, id: string) => remote.has(id) ? { ...remote.get(id)!.details } : null,
    getProtectiveStopByClientId: async (_contract: string, id: string) => pendingVisible
      ? { ...[...remote.values()].find(item => item.clientOrderId === id)!.details } : null,
    cancelProtectiveStop: async (contract: string, id: string) => {
      cancelled.push(contract);
      if (contract === "BTC_USDT" && cancelFailure) throw new Error("BTC cancel timeout");
      remote.get(id)!.details.active = false;
    },
  };
  await assert.rejects(() => ensureNativeProtection(db, client), /BTC contract lookup failed/);
  assert.deepEqual(placed, ["ETH_USDT"], "First-symbol failure must not starve later protection");
  await assert.rejects(() => ensureNativeProtection(db, client), /BTC contract lookup failed/);
  assert.equal(sequence, 1, "Healthy protection is reused on repeated failed cycles");
  assert.equal((await getAccountHalt(db))?.closeRequired, false);

  contractFailure = false; loseResponse = true;
  await assert.rejects(() => ensureNativeProtection(db, client), /BTC accepted; response lost/);
  assert.equal(sequence, 2);
  assert.equal((await pendingNativeProtections(db)).length, 1);
  const pendingState = String((await db.execute("SELECT value FROM system_config WHERE key='safety:native_stop:BTC_USDT:long'")).rows[0].value);
  // Preserve a complete checkpoint for compiled-service/restart integration tests.
  mkdirSync(join(folder, "service"));
  await db.execute({ sql: "VACUUM INTO ?", args: [join(folder, "service", "test.db").replaceAll("\\", "/")] });
  db.close(); db = createClient({ url: url(copy) });
  await assert.rejects(() => ensureNativeProtection(db, client), /禁止重复提交/);
  assert.equal(sequence, 2, "Unknown submission survives reconnect without a new POST");

  await db.execute("DELETE FROM system_config WHERE key='safety:native_stop:BTC_USDT:long'");
  remote.get("1")!.details.active = false;
  await assert.rejects(() => ensureNativeProtection(db, client), /恢复指针不一致/);
  assert.deepEqual(placed, ["ETH_USDT", "BTC_USDT", "ETH_USDT"], "Orphaned BTC blocks BTC resubmission but allows ETH repair");
  assert.equal((await pendingNativeProtections(db)).length, 1);

  // A foreign-account orphan must stop all writes, even to otherwise unrelated contracts.
  const beforeForeign = sequence;
  await db.execute("INSERT INTO native_protection_intents(client_id,environment,contract,side,price,created_at,status,updated_at) VALUES('foreign','different-account','SOL_USDT','long',90,1,'submitted',1)");
  remote.get("3")!.details.active = false;
  await assert.rejects(() => ensureNativeProtection(db, client), /账户或交易环境不一致/);
  assert.equal(sequence, beforeForeign);
  await db.execute("UPDATE native_protection_intents SET status='closed' WHERE client_id='foreign'");

  // Invalid snapshots cannot be interpreted as flat and cancel known stops.
  const cancelsBefore = cancelled.length;
  for (const snapshot of [null, {}, [{ contract: "BTC_USDT", size: null }], [{ contract: "BTC_USDT", size: "" }], [{ contract: "", size: 1 }]]) {
    invalidSnapshot = snapshot;
    await assert.rejects(() => ensureNativeProtection(db, client), /无效持仓/);
    assert.equal(cancelled.length, cancelsBefore);
    assert.equal(sequence, beforeForeign);
  }
  invalidSnapshot = undefined;
  await db.execute({ sql: "INSERT INTO system_config(key,value,updated_at) VALUES('safety:native_stop:BTC_USDT:long',?,?)", args: [pendingState, new Date().toISOString()] });
  pendingVisible = true; loseResponse = false;
  await ensureNativeProtection(db, client);
  assert.equal(placed.filter(contract => contract === "BTC_USDT").length, 1);
  assert.equal((await pendingNativeProtections(db)).length, 0);
  assert(await getAccountHalt(db), "Repair must not automatically remove the account halt");

  // Stronger liquidation requirements cannot be downgraded by a maintenance failure.
  await latchAccountHalt(db, "account drawdown", true);
  flat = true; cancelFailure = true;
  await assert.rejects(() => ensureNativeProtection(db, client), /BTC cancel timeout/);
  assert.equal(remote.get("4")!.details.active, false, "BTC cleanup failure must not prevent ETH cleanup");
  assert.equal((await db.execute("SELECT value FROM system_config WHERE key='safety:native_stop:ETH_USDT:long'")).rows.length, 0);
  assert.equal((await getAccountHalt(db))?.closeRequired, true);
  cancelFailure = false; await ensureNativeProtection(db, client);
  assert.equal(remote.get("2")!.details.active, false);
  assert.equal((await db.execute("SELECT value FROM system_config WHERE key LIKE 'safety:native_stop:%'")).rows.length, 0);
  db.close();
  assert.deepEqual(readFileSync(source), originalBytes);
  console.log(`PASS native protection isolation, durable halt, orphan recovery and cleanup: ${folder}`);
}
main().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
