import "./helpers/safetyPreload.mjs";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { quantEnvironment } from "../../src/quant/environment";

process.env.EXCHANGE = "gate";
process.env.TRADING_ACCOUNT_ID = "fixture-sync";
process.env.DOTENV_CONFIG_PATH = "offline-no-env";
delete process.env.INITIAL_BALANCE;
const { createExchangeClient } = await import("../../src/services/exchangeClient");
const { syncFromExchange } = await import("../../src/database/sync-from-exchange");
const { seedConfiguredAccountHistory } = await import("../../src/database/accountHistorySeed");
const { recordAccountAssets } = await import("../../src/scheduler/accountRecorder");
const { latchAccountHalt, getAccountHalt, inspectAndApplyAccountSafety } = await import("../../src/services/accountSafety");
const db = createClient({ url: process.env.DATABASE_URL! });
const env = quantEnvironment();
let reads = 0;
const snapshot = { total:"850", available:"100", unrealisedPnl:"0" };
Object.assign(createExchangeClient(), {
  getFuturesAccount: async () => { reads++; return snapshot; },
  getPositions: async () => [],
});
try {
  await syncFromExchange();
  const halt = await latchAccountHalt(db, "sync-test");
  snapshot.total = "810";
  await syncFromExchange(true);
  const history = async () => (await db.execute("SELECT id,total_value,environment FROM account_history ORDER BY id")).rows;
  const before = await history();
  assert.deepEqual(before.map(r => [r.total_value, r.environment]), [[850,env.id],[810,env.id]]);
  assert.deepEqual(await getAccountHalt(db), halt);
  assert.equal((await inspectAndApplyAccountSafety(db, snapshot)).risk.peakEquity, 850);
  process.env.TRADING_ACCOUNT_ID = "other";
  await assert.rejects(syncFromExchange(), /绑定不一致/);
  delete process.env.TRADING_ACCOUNT_ID;
  delete process.env.GATE_API_KEY;
  await assert.rejects(syncFromExchange(true), /账户或交易网络/);
  await assert.rejects(seedConfiguredAccountHistory(db, 1000), /账户或交易网络/);
  await assert.rejects(inspectAndApplyAccountSafety(db, {total:"1",unrealisedPnl:"0"}), /账户或交易网络/);
  assert.equal((await getAccountHalt(db))?.ownershipUnverified, true);
  assert.equal(await recordAccountAssets(true, snapshot, db), null);
  assert.equal(reads, 2);
  assert.deepEqual(await history(), before);
  console.log("PASS both sync paths preserve tagged history and halt, unknown or foreign identity fails before exchange reads");
} finally { db.close(); }
