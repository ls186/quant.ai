import "./helpers/safetyPreload.mjs";
import assert from "node:assert/strict";

process.env.EXCHANGE = "okx";
const { createExchangeClient } = await import("../../src/services/exchangeClient");
const { CREATE_TABLES_SQL } = await import("../../src/database/schema");
const { quantDb: db, initQuantStorage } = await import("../../src/quant/storage");
const { ACCOUNT_HALT_KEY, getAccountHalt, latchAccountHalt } = await import("../../src/services/accountSafety");
const { __riskCoordinatorReplay: replay, getLatestAccountSnapshot, getLatestLiveAccountRisk } =
  await import("../../src/scheduler/riskCoordinator");
await db.executeMultiple(CREATE_TABLES_SQL);
await initQuantStorage(db);
await db.execute("INSERT OR REPLACE INTO system_config(key,value,updated_at) VALUES('account_stop_loss_usdt','50',datetime('now'))");
const client = createExchangeClient();
let qty = 2, reads = 0, orderId = 600;
const orders: any[] = [];
// The position remains reducible even when its valuation metadata conflicts.
const { OkxClient } = await import("../../src/services/okxClient");
const positions = new OkxClient("offline", "offline", "offline", true, false);
(positions as any).request = async (_method: string, path: string) => {
  if (path === "/api/v5/public/instruments") return [{
    instId: "SOL-USDT-SWAP", ctType: "linear", settleCcy: "USDT", ctValCcy: "SOL",
    ctVal: "1", lotSz: "0.01", minSz: "0.01", tickSz: "0.01",
  }];
  assert.equal(path, "/api/v5/account/positions");
  return qty ? [{ instId: "SOL-USDT-SWAP", pos: String(qty), posSide: "long", avgPx: "100",
    markPx: "101", lever: "2", lotSz: "0.001" }] : [];
};
await positions.getContractInfo("SOL_USDT");
const [held] = await positions.getPositions(0, { forceRefresh: true });
assert.equal(held.exposure.invalid, true);
assert.equal(held.size, "2");
let snapshot: any;
const parse = client.getFuturesAccount.bind(client);
Object.assign(client, {
  getFuturesAccount: async () => { reads++; return snapshot; },
  getPositions: () => positions.getPositions(0, { forceRefresh: true }),
  getContractInfo: async () => ({ quantoMultiplier: 1, lotSize: 0.01, orderSizeMin: 0.01, orderSizeMax: 100, marketOrderSizeMax: 100, priceTick: 0.01 }),
  getFundingRate: async () => ({ fundingRate: "0" }),
  getFeeRates: async () => ({ maker: 0.0002, taker: 0.0005 }),
  getOpenOrders: async () => [],
  getOpenConditionalOrders: async () => [],
  findProtectiveStop: async () => null,
  findNativeTakeProfit: async () => null,
  placeOrder: async (order: any) => {
    await order.beforeSend?.();
    orders.push(order);
    qty += Number(order.size);
    return { id: String(++orderId), status: "open" };
  },
  getOrder: async (id: string) => ({ id, contract: "SOL_USDT", status: "filled", size: "-2", left: "0", filled: 2, fill_price: 101 }),
});
const cycle = () => replay.cycle(["account-safety"]);
async function seedManagedLeg() {
  const uid = "managed-sol-" + orderId;
  await db.execute({sql:`INSERT INTO positions(position_uid,exchange,symbol,side,quantity,entry_price,
    current_price,liquidation_price,unrealized_pnl,leverage,entry_order_id,opened_at,source,opened_strategy)
    VALUES(?,'okx','SOL','long',2,100,101,55,2,2,?,datetime('now','-1 hour'),'ai','llm_resting_limit')`,
    args:[uid,uid]});
}
replay.start();
try {
  snapshot = { total: "1000", available: "900", unrealisedPnl: "0", okxUsdtEquityUpperBound: 10 };
  await cycle();
  assert.equal(getLatestLiveAccountRisk()?.status, "verified");
  qty = 0;
  await replay.cycle(["risk-coordinator"]);
  assert.equal(getLatestAccountSnapshot()?.totalBalance, 1000);
  assert.equal(await getAccountHalt(db), null);
  assert.equal(orders.length, 0);
  const history = async () => (await db.execute("SELECT * FROM account_history ORDER BY id")).rows;
  const initial = await history();
  assert.ok(initial.length > 0);
  // Exercise the real OKX decoder through the registered safety task. Stub only the transport.
  const mockAccount = client.getFuturesAccount;
  const full = { totalEq: "1000", details: [{ ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "1000", upl: "0", availBal: "900" }] };
  let batch: unknown[] = [full];
  Object.assign(client, { getFuturesAccount: parse, request: async (method: string, path: string) => {
    assert.equal(method, "GET");
    assert.equal(path, "/api/v5/account/balance");
    reads++;
    return batch;
  } });
  const btc = { ccy: "BTC", eq: "1", eqUsd: "1000" };
  const debt = { ccy: "BTC", eq: "-1", eqUsd: "-1000" };
  // Complete, partial and verified zero-equity snapshots must distinguish absent upl from real zero.
  for (const account of [full, { details: full.details }, { totalEq: "0", details: [
    { ccy: "USDT", eq: "0", eqUsd: "0", cashBal: "0", availBal: "0" },
  ] }]) {
    for (const upl of [undefined, null, "", "0", 0]) {
      batch = [{ ...account, details: [{ ...account.details[0], upl }] }];
      const parsed = await parse();
      assert.equal(parsed.uplMissing, upl == null || upl === "");
      assert.equal(parsed.unrealisedPnl, "0");
    }
  }
  console.log("PASS OKX upl missing vs explicit zero across complete, partial and zero-equity snapshots");
  const duplicateBtc = { ...full, details: [...full.details, btc, debt] };
  for (const missing of ["totalEq", "eqUsd"]) {
    const detail = { ccy: "USDT", eq: "10", cashBal: "10", upl: "0", availBal: "9", ...(missing === "eqUsd" ? {} : { eqUsd: "10" }) };
    const low = { ...(missing === "totalEq" ? {} : { totalEq: "10" }), details: [detail] };
    qty = 2;
    const invalidBatches = [
      [duplicateBtc],
      [{ totalEq: "10", details: [{ ...detail, eqUsd: "10" }, btc, debt] }],
      [{ ...low, details: [detail, btc, debt] }],
      [{ ...low, details: [debt, detail, btc] }],
      [{ ...low, details: [btc, btc, detail] }],
      [{ ...low, details: [detail, btc, { ...debt, ccy: "btc" }] }],
      [{ ...low, details: [detail, btc, { ...debt, ccy: " BTC " }] }],
      [{ ...low, details: [detail, { ccy: "ETH" }, { ccy: "ETH" }] }],
      [low, full], [full, low], [full, full], [], [null], [low, null],
      [{ ...low, details: [detail, full.details[0]] }],
      [{ ...low, details: [full.details[0], detail] }],
      [{ ...low, details: [detail, null] }],
      [{ ...low, details: [detail, { ...detail, ccy: "usdt" }] }],
      [{ ...low, details: [{ ...detail, availEq: "1000" }] }],
      [{ ...low, details: [{ ...detail, availEq: "-1" }] }],
      [{ ...full, availEq: "1001" }],
      [{ totalEq: "2000", availEq: "1500", details: [{ ...full.details[0], availBal: undefined }] }],
    ];
    for (const invalid of invalidBatches) {
      batch = invalid;
      await assert.rejects(parse(), /OKX/);
      const before = reads;
      await assert.rejects(cycle(), /OKX/);
      assert.equal(getLatestLiveAccountRisk(), null);
      assert.equal(getLatestAccountSnapshot(), null);
      qty = 0;
      await replay.cycle(["risk-coordinator"]);
      assert.equal(reads, before + 2, "invalidated account must be fetched again");
      assert.equal(getLatestAccountSnapshot(), null);
      assert.deepEqual(await history(), initial);
      assert.equal(await getAccountHalt(db), null);
      assert.equal(orders.length, 0);
      qty = 2;
    }
    if (missing === "totalEq") {
      // Account-level USD availability cannot be checked against a missing totalEq.
      batch = [{ ...low, availEq: "1000" }];
      assert.equal((await parse()).okxUsdtEquityUpperBound, undefined);
      await cycle();
      assert.equal(getLatestLiveAccountRisk()?.status, "unavailable");
      assert.equal(await getAccountHalt(db), null);
      assert.equal(orders.length, 0);
    }
    // Account USD can include other currencies. USDT availBal and availEq need not be equal.
    batch = [{ totalEq: "2000", availEq: "1500", details: [{ ...full.details[0], availEq: "950" }, { ccy: "BTC" }] }];
    assert.equal((await parse()).available, "900");
    batch = [full];
    await cycle();
    assert.equal(getLatestLiveAccountRisk()?.currentEquity, 1000);
    assert.equal(orders.length, 0);
    batch = [low];
    await seedManagedLeg();
    assert.equal((await parse()).okxUsdtEquityUpperBound, 10);
    await cycle();
    await cycle();
    assert.equal((await getAccountHalt(db))?.reason, "account_equity_floor_reached");
    assert.deepEqual(orders.map(o => [o.contract, o.reduceOnly, Number(o.size)]), [["SOL_USDT", true, -2]]);
    assert.deepEqual(await history(), initial);
    console.log("PASS OKX decoder to coordinator", missing, invalidBatches.length, "rejections, single reduceOnly -2");
    await db.execute({ sql: "DELETE FROM system_config WHERE key=?", args: [ACCOUNT_HALT_KEY] });
    orders.length = 0;
    qty = 2;
  }
  for (const invalid of [[full, full], [duplicateBtc]]) {
    batch = invalid;
    await latchAccountHalt(db, "preexisting", true);
    await cycle();
    assert.equal(orders.length, 0, "an old halt cannot authorize a remote-only position");
    await seedManagedLeg();
    await cycle();
    await cycle();
    assert.equal((await getAccountHalt(db))?.reason, "preexisting");
    assert.deepEqual(orders.map(o => [o.contract, o.reduceOnly, Number(o.size)]), [["SOL_USDT", true, -2]]);
    await db.execute({ sql: "DELETE FROM system_config WHERE key=?", args: [ACCOUNT_HALT_KEY] });
    orders.length = 0;
    qty = 2;
    const { pendingQuantOrders } = await import("../../src/quant/orderJournal");
    assert.deepEqual(await pendingQuantOrders(db, "SOL"), []);
    assert.deepEqual(await history(), initial);
  }
  Object.assign(client, { getFuturesAccount: mockAccount });
  for (const missing of ["eqUsd", "totalEq"]) {
    Object.assign(client, { request: async () => [{
      ...(missing === "totalEq" ? {} : { totalEq: "10" }),
      details: [{ ccy: "USDT", eq: "10", cashBal: "10", upl: "0", ...(missing === "eqUsd" ? {} : { eqUsd: "10" }) }],
    }] });
    const partial = await parse();
    assert.equal(partial.total, undefined);
    assert.equal(partial.available, undefined);
    // Isolate the consumer contract even when the adapter supplies its own verified bound.
    snapshot = { ...partial, okxUsdtEquityUpperBound: undefined };
    qty = 0;
    await replay.cycle(["account-safety", "risk-coordinator"]);
    assert.equal(getLatestAccountSnapshot(), null);
    qty = 2;
    for (const bound of [undefined, null, "", "10", false, NaN, Infinity, -Infinity, -1, 0, 51, 20000]) {
      snapshot = { ...partial, okxUsdtEquityUpperBound: bound };
      const before = reads;
      await cycle();
      assert.ok(reads > before, "must recheck account");
      assert.equal(await getAccountHalt(db), null, String(bound));
      const risk = getLatestLiveAccountRisk();
      assert.equal(risk?.status, "unavailable");
      assert.equal(risk?.blockNew, true);
      assert.equal(risk?.warn, true);
      assert.equal(risk?.liquidationEquity, null);
      assert.equal(risk?.currentEquity, null);
      assert.equal(risk?.peakEquity, null);
      assert.equal(risk?.drawdownPercent, null);
      assert.equal(getLatestAccountSnapshot(), null);
      assert.equal(orders.length, 0);
    }
    await seedManagedLeg();
    snapshot = { ...partial, okxUsdtEquityUpperBound: 10 };
    await cycle();
    const halt = await getAccountHalt(db);
    assert.equal(halt?.reason, "account_equity_floor_reached", missing);
    assert.equal(halt?.closeRequired, true);
    assert.equal(getLatestLiveAccountRisk()?.currentEquity, null);
    assert.equal(getLatestAccountSnapshot(), null);
    await cycle();
    assert.deepEqual(orders.map(o => [o.contract, o.reduceOnly, Number(o.size)]), [["SOL_USDT", true, -2]]);
    assert.equal(qty, 0);
    assert.deepEqual(await history(), initial);
    console.log("PASS", missing, "upper bound 10, floor 50, single reduceOnly -2");
    await db.execute({ sql: "DELETE FROM system_config WHERE key=?", args: [ACCOUNT_HALT_KEY] });
    orders.length = 0;
    qty = 2;
  }
  for (const total of [null, "", " "]) {
    snapshot = { total, available: undefined, okxUsdtEquityUpperBound: 10 };
    await cycle();
    assert.equal(getLatestLiveAccountRisk()?.status, "unavailable");
    assert.equal(await getAccountHalt(db), null);
    assert.equal(orders.length, 0);
  }
  // A transport adapter may have validated equity before rejecting available margin.
  const { UnavailableMarginError } = await import("../../src/services/exchangeReadFailure");
  await seedManagedLeg();
  Object.assign(client, { getFuturesAccount: async () => { throw new UnavailableMarginError("offline", 60, -20); } });
  await cycle();
  assert.equal((await getAccountHalt(db))?.reason, "account_equity_floor_reached");
  assert.equal(orders.length, 1);
  await cycle();
  assert.deepEqual(orders.map(o => [o.contract, o.reduceOnly, Number(o.size)]), [["SOL_USDT", true, -2]]);
  await db.execute({ sql: "DELETE FROM system_config WHERE key=?", args: [ACCOUNT_HALT_KEY] });
  orders.length = 0;
  qty = 2;
  Object.assign(client, { getFuturesAccount: mockAccount });
  snapshot = { total: undefined, available: undefined };
  await latchAccountHalt(db, "existing_halt", true);
  await cycle();
  await cycle();
  assert.equal((await getAccountHalt(db))?.reason, "existing_halt");
  assert.equal(orders.length, 0);
  await seedManagedLeg();
  await cycle();
  await cycle();
  assert.deepEqual(orders.map(o => [o.contract, o.reduceOnly, Number(o.size)]), [["SOL_USDT", true, -2]]);
  console.log("PASS existing halt continues liquidation");
} finally {
  replay.stop();
  db.close();
}
