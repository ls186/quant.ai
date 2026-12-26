import "./helpers/safetyPreload.mjs";
import assert from "node:assert/strict";

delete process.env.BINANCE_USDT_RISK_BASELINE_AT;
const { CREATE_TABLES_SQL } = await import("../../src/database/schema");
const { initQuantStorage, quantDb: db } = await import("../../src/quant/storage");
const { ACCOUNT_HALT_KEY, assertAccountRiskIncreaseAllowed, checkAccountSafety, getAccountHalt,
  inspectAndApplyAccountSafety, latchAccountHalt } = await import("../../src/services/accountSafety");
const { createExchangeClient } = await import("../../src/services/exchangeClient");
const { __riskCoordinatorReplay: replay, getLatestLiveAccountRisk } = await import("../../src/scheduler/riskCoordinator");
await db.executeMultiple(CREATE_TABLES_SQL);
await initQuantStorage(db);
const reset = () => db.execute({ sql: "DELETE FROM system_config WHERE key=?", args: [ACCOUNT_HALT_KEY] });
let total: unknown = 500;
let writes = 0;
const write = async () => { writes++; throw new Error("unexpected order"); };
const client = createExchangeClient();
for (const totalWalletBalance of [null, "", " "]) {
  Object.assign(client, { signedFetch: async () => ({ totalWalletBalance, availableBalance: "0", totalUnrealizedProfit: "0" }) });
  await assert.rejects(client.getFuturesAccount(), /总钱包余额/);
}
Object.assign(client, {
  getFuturesAccount: async () => ({ total, unrealisedPnl: "0" }),
  getPositions: async () => [{ contract: "BTC_USDT", positionSide: "LONG", size: 1 }],
  getOpenOrders: async () => [], getOpenConditionalOrders: async () => [],
  placeOrder: write, cancelOrder: write,
});
const cycle = () => replay.cycle(["account-safety"]);
replay.start();
try {
  await cycle();
  assert.equal(getLatestLiveAccountRisk()?.status, "verified");
  for (const old of [false, true]) {
    const prior = old ? await latchAccountHalt(db, "resting_fill_protection_failed:ETH:101", true) : null;
    for (const bad of [undefined, null, "", " \t", false, true, [], [0], {}, "0x0", "1e-999", NaN, Infinity, -Infinity]) {
      const snapshot = { total: bad, unrealisedPnl: 0 };
      await assert.rejects(inspectAndApplyAccountSafety(db, snapshot), /十进制/);
      await assert.rejects(inspectAndApplyAccountSafety(db, { total: 40, unrealisedPnl: bad }), /十进制/);
      if (!old) await assert.rejects(assertAccountRiskIncreaseAllowed(db, async () => snapshot), /十进制/);
      assert.deepEqual(await getAccountHalt(db), prior);
    }
    for (total of [null, "", "  "]) {
      if (old) await cycle();
      else await assert.rejects(cycle(), /十进制/);
      assert.equal(getLatestLiveAccountRisk(), null);
      assert.deepEqual(await getAccountHalt(db), prior);
      assert.equal(writes, 0);
    }
    total = 0;
    await cycle();
    const floor = await getAccountHalt(db);
    assert.equal(floor?.reason, "account_equity_floor_reached");
    assert.equal(floor?.closeScope, "account");
    if (old) assert.deepEqual(floor?.previousHalt, prior);
    await reset();
  }
  for (const value of ["0", -1, "-0.1"]) {
    assert.equal((await checkAccountSafety(db, { total: value, unrealisedPnl: 0 }))?.closeScope, "account");
    await reset();
  }
  process.env.BINANCE_USDT_RISK_BASELINE_AT = "2025-01-01T00:00:00Z";
  await assert.rejects(assertAccountRiskIncreaseAllowed(db, async () => ({ total: null, unrealisedPnl: 0 })));
  assert.equal(await getAccountHalt(db), null);
  assert.equal((await checkAccountSafety(db, { total: 0, unrealisedPnl: 0 }))?.closeScope, "account");
  await reset();
  delete process.env.BINANCE_USDT_RISK_BASELINE_AT;
  const pause = await latchAccountHalt(db, "native_stop_verification_failed", false);
  await assert.rejects(checkAccountSafety(db, { total: null, unrealisedPnl: 0 }));
  process.env.EXCHANGE = "okx";
  await assert.rejects(checkAccountSafety(db, { total: "", unrealisedPnl: 0 }));
  assert.equal((await getAccountHalt(db))?.ownershipUnverified, true);
  await assert.rejects(checkAccountSafety(db, { okxUsdtEquityUpperBound: 50 }), /绑定不一致/);
  process.env.EXCHANGE = "binance";
  assert.deepEqual(await getAccountHalt(db), pause);
  process.env.EXCHANGE = "okx";
  const other = (await import("@libsql/client")).createClient({url:process.env.DATABASE_URL+"-okx"});
  try {
    await other.executeMultiple(CREATE_TABLES_SQL);
    assert.equal((await checkAccountSafety(other, { okxUsdtEquityUpperBound: 50 }))?.closeScope, "account");
  } finally { other.close(); }
  console.log("PASS account equity evidence and registered account-safety task");
} finally {
  replay.stop();
  db.close();
}
