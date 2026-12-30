import "./helpers/safetyPreload.mjs";
import assert from "node:assert/strict";

process.env.EXCHANGE = "okx";
delete process.env.INITIAL_BALANCE;
const { createClient } = await import("@libsql/client");
const { findConfiguredAccountHistorySeed } = await import("../../src/database/accountHistoryRange");
const { quantEnvironment } = await import("../../src/quant/environment");
const { configuredInitialBalance } = await import("../../src/database/accountHistorySeed");
const { previewHistory, applyHistoryEvidence } = await import("../../src/database/reconcileAccountHistory");
const { generateKeyPairSync, sign, createHash } = await import("node:crypto");
const authority = generateKeyPairSync("ed25519");
process.env.ACCOUNT_HISTORY_AUTHORITY_SPKI = authority.publicKey.export({type:"spki", format:"der"}).toString("base64");
async function reconcile(client: typeof db, source: string) {
  const preview = await previewHistory(client);
  const statement = Buffer.from("fixture statement " + source);
  const proof = { ...preview, source, statementId:"fixture-01", auditor:"offline",
    statementSha256:createHash("sha256").update(statement).digest("hex") };
  const apply = (value: unknown, file = statement, signer = authority.privateKey) => {
    const data = Buffer.from(JSON.stringify(value));
    return applyHistoryEvidence(client, data, sign(null, data, signer), file);
  };
  await assert.rejects(apply(proof, statement, generateKeyPairSync("ed25519").privateKey), /signature/);
  await assert.rejects(apply(proof, Buffer.from("other")), /statement/);
  await assert.rejects(apply({ ...proof, ledger: "wrong" }), /ledger/);
  await assert.rejects(apply({ ...proof, owner: "wrong" }), /owner/);
  await assert.rejects(apply({ ...proof, rows: [...preview.rows, preview.rows[0]] }), /duplicate/);
  await assert.rejects(apply({ ...proof, rows: [{ ...preview.rows[0], digest: "wrong" }] }), /Stale/);
  assert.deepEqual(await previewHistory(client), preview);
  await apply(proof);
  await assert.rejects(apply(proof), /Stale/);
  assert.equal((await client.execute("SELECT value FROM system_config WHERE key LIKE 'account_history:audit:%'")).rows.length, 1);
}
const { createExchangeClient } = await import("../../src/services/exchangeClient");
const { initDatabase } = await import("../../src/database/init");
const { recordAccountAssets } = await import("../../src/scheduler/accountRecorder");
const { quantDb: db, initQuantStorage } = await import("../../src/quant/storage");
const { ACCOUNT_HALT_KEY, assertAccountRiskIncreaseAllowed, getAccountHalt, inspectAndApplyAccountSafety } = await import("../../src/services/accountSafety");
const { __riskCoordinatorReplay: replay, getLatestLiveAccountRisk } =
  await import("../../src/scheduler/riskCoordinator");
const startup = () => initDatabase({ exitOnError: false });
await startup();
await startup();
await initQuantStorage(db);
await db.execute("INSERT OR REPLACE INTO system_config(key,value,updated_at) VALUES('account_stop_loss_usdt','50',datetime('now')),('runtime:ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT','20',datetime('now')),('account_max_loss_usdt','0',datetime('now'))");
const client = createExchangeClient();
let qty = 2, orderId = 600, equity = 600;
const orders: any[] = [];

Object.assign(client, {
  request: async (_method: string, path: string) => {
    assert.equal(path, "/api/v5/account/balance");
    return [{ totalEq: String(equity), details: [
      { ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "1000", upl: "0", availBal: "100" },
      { ccy: "BTC", eqUsd: String(equity - 1000) },
    ] }];
  },
  getPositions: async () => qty ? [{ contract: "SOL_USDT", size: String(qty), positionSide: "long", entryPrice: "100", markPrice: "101", leverage: "2" }] : [],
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
const history = async () => (await db.execute("SELECT * FROM account_history ORDER BY id")).rows;
replay.start();
try {
  await cycle();

  assert.equal(orders.length, 0);
  assert.deepEqual(await history(), []);
  assert.equal(await getAccountHalt(db), null);
  assert.equal(getLatestLiveAccountRisk()?.peakEquity, 600);
  assert.equal(getLatestLiveAccountRisk()?.drawdownPercent, 0);
  assert.equal((await recordAccountAssets(true))?.returnPercent, 0);
  await startup();
  assert.deepEqual((await history()).map(row => row.total_value), [600]);
  await cycle();
  assert.equal(orders.length, 0);

  const checkClose = async (reason: string) => {
    await seedManagedLeg();
    await cycle();
    await cycle();
    assert.equal((await getAccountHalt(db))?.reason, reason);
    assert.deepEqual(orders.map(o => [o.contract, o.reduceOnly, o.size]), [["SOL_USDT", true, -2]]);
    assert.equal(qty, 0);
  };
  equity = 1000;
  assert.equal((await recordAccountAssets(true))?.totalBalance, 1000);
  await startup();
  equity = 600;
  await checkClose("account_drawdown_force_close");
  assert.equal(getLatestLiveAccountRisk()?.drawdownPercent, 40);
  await db.execute({ sql: "DELETE FROM system_config WHERE key=?", args: [ACCOUNT_HALT_KEY] });
  orders.length = 0;
  qty = 2;
  equity = 49;
  await db.execute("ALTER TABLE account_history RENAME TO history_unavailable");
  try {
    await checkClose("account_equity_floor_reached");
  } finally {
    await db.execute("ALTER TABLE history_unavailable RENAME TO account_history");
  }
  console.log("PASS unconfigured startup and restart at 600, real 1000 peak and hard floor each close once");

  const url = process.env.DATABASE_URL!;
  for (const invalid of ["", " ", "0", "-1", "Infinity", "1e999", "0x3e8", "1000junk"]) {
    assert.equal(configuredInitialBalance(invalid), null);
  }
  for (const scenario of ["legacy", "configured", "invalid"]) {
    process.env.DATABASE_URL = url + "-" + scenario;
    let other = createClient({ url: process.env.DATABASE_URL });
    try {
      if (scenario === "legacy") {
        // The row is indistinguishable from a legacy default, but could be a real 1000 observation.
        await other.executeMultiple(`CREATE TABLE account_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, total_value REAL NOT NULL,
          available_cash REAL NOT NULL, unrealized_pnl REAL NOT NULL, realized_pnl REAL NOT NULL,
          return_percent REAL NOT NULL, sharpe_ratio REAL);
          INSERT INTO account_history VALUES (42,'2026-01-01T00:00:00.000Z',1000,1000,0,0,0,NULL);`);
      } else {
        process.env.INITIAL_BALANCE = scenario === "configured" ? "1000.00" : "1000junk";
      }
      await startup();
      await startup();
      other.close();
      other = createClient({ url: process.env.DATABASE_URL });
      const rows = (await other.execute("SELECT * FROM account_history ORDER BY id")).rows;
      if (scenario === "invalid") {
        assert.equal(rows.length, 0);
        continue;
      }
      assert.equal(rows.length, 1);
      assert.equal(rows[0].total_value, 1000);
      if (scenario === "legacy") assert.deepEqual({ ...rows[0] }, {
        id: 42, timestamp: "2026-01-01T00:00:00.000Z", total_value: 1000, available_cash: 1000,
        unrealized_pnl: 0, realized_pnl: 0, return_percent: 0, sharpe_ratio: null, wallet_balance_usdt: null, environment: null,
      });
      assert.equal(await findConfiguredAccountHistorySeed(other, 1000), scenario === "legacy" ? null : 1);
      process.env.INITIAL_BALANCE = "500";
      await startup();
      assert.deepEqual((await other.execute("SELECT * FROM account_history ORDER BY id")).rows, rows);
      const environment = quantEnvironment().id;
      if (scenario === "legacy") {
        await reconcile(other, environment);
      }
      const snapshot = (total: string) => ({ total, available: "100", unrealisedPnl: "0" });
      const inspect = (total: string) => inspectAndApplyAccountSafety(other, snapshot(total));
      assert.equal((await inspect("850")).risk.drawdownPercent, 15);
      assert.equal((await recordAccountAssets(true, snapshot("850"), other))?.returnPercent, -15);
      other.close();
      other = createClient({ url: process.env.DATABASE_URL });
      const after = await inspect("810");
      assert.equal(after.risk.baselineEquity, 1000);
      assert.equal(after.risk.peakEquity, 1000);
      assert.equal(after.risk.cumulativeLoss, 190);
      assert.equal(after.halt, null);
      assert.equal((await recordAccountAssets(true, snapshot("810"), other))?.returnPercent, -19);
      const breach = await inspect("790");
      assert.equal(breach.risk.drawdownPercent, 21);
      assert.equal(breach.halt?.reason, "account_drawdown_force_close");
      const result = await inspectAndApplyAccountSafety(other, { total: "600", unrealisedPnl: "0" });
      assert.equal(result.risk.drawdownPercent, 40);
      assert.equal(result.halt?.reason, "account_drawdown_force_close");
      assert.equal((await recordAccountAssets(true, { total: "600", available: "100", unrealisedPnl: "0" }, other))?.returnPercent, -40);
      const marked = await recordAccountAssets(true, { total: "600", available: "100", unrealisedPnl: "12" }, other);
      assert.equal(marked?.equityChange, -388, "equity change includes open PnL, measured against the original baseline");
      assert.equal(marked?.unrealisedPnl, 12);
    } finally {
      other.close();
      process.env.DATABASE_URL = url;
      delete process.env.INITIAL_BALANCE;
    }
  }
  process.env.EXCHANGE = "gate";
  process.env.GATE_USE_TESTNET = "false";
  process.env.TRADING_ACCOUNT_ID = "fixture-a";
  const { CREATE_TABLES_SQL } = await import("../../src/database/schema");
  for (const hasColumn of [false, true]) {
    const path = url + "-unknown-" + hasColumn;
    let other = createClient({ url: path });
    try {
      await other.executeMultiple(CREATE_TABLES_SQL);
      if (!hasColumn) await other.execute("ALTER TABLE account_history DROP COLUMN environment");
      await other.execute("INSERT INTO system_config(key,value,updated_at) VALUES('account_history:ledger_id',lower(hex(randomblob(16))),datetime('now'))");
      await other.execute(`INSERT INTO account_history(timestamp,total_value,available_cash,unrealized_pnl,realized_pnl,return_percent)
        VALUES ('2026-01-01',5000,5000,0,0,0)`);
      await other.execute("INSERT INTO system_config(key,value,updated_at) VALUES('account_max_loss_usdt','300',datetime('now'))");
      await other.execute({ sql: "INSERT INTO system_config(key,value,updated_at) VALUES('quant:execution_environment',?,datetime('now'))",
        args: [JSON.stringify(quantEnvironment())] });
      const snapshot = (total: string) => ({ total, available: "100", unrealisedPnl: "0" });
      const inspect = (total: string) => inspectAndApplyAccountSafety(other, snapshot(total));
      const blocked = async () => {
        const { risk, halt } = await inspect("500");
        assert.equal(halt, null);
        assert.equal(risk.status, "unavailable");
        assert.equal(risk.blockNew, true);
        assert.equal(risk.drawdownPercent, null);
        await assert.rejects(assertAccountRiskIncreaseAllowed(other, async () => snapshot("500")), /核对账户历史/);
      };
      await blocked();
      assert.equal((await recordAccountAssets(true, snapshot("500"), other))?.returnPercent, 0);
      await blocked();
      other.close();
      other = createClient({ url: path });
      await blocked();
      process.env.GATE_USE_TESTNET = "true";
      const foreign = quantEnvironment().id;
      await assert.rejects(inspect("500"), /绑定不一致/);
      await assert.rejects(previewHistory(other), /绑定不一致/);
      process.env.GATE_USE_TESTNET = "false";
      await other.execute(`INSERT INTO account_history(timestamp,total_value,available_cash,unrealized_pnl,realized_pnl,return_percent,environment)
        VALUES ('2026-01-02',6000,5000,0,0,0,''),('2026-01-03',7000,5000,0,0,0,'  '),('2026-01-04',8000,5000,0,0,0,'gate:live:unconfigured'),
        ('2026-01-05',9000,5000,0,0,0,'unconfigured'),('2026-01-06',9000,5000,0,0,0,char(9))`);
      assert.equal((await previewHistory(other)).rows.length, 6);
      await reconcile(other, foreign);
      assert.equal((await inspect("490")).risk.peakEquity, 500);
      process.env.TRADING_ACCOUNT_ID = "fixture-b";
      await assert.rejects(inspect("100"), /绑定不一致/);
      assert.equal(await recordAccountAssets(true, snapshot("100"), other), null);
      process.env.TRADING_ACCOUNT_ID = "fixture-a";
      assert.equal((await inspect("490")).risk.baselineEquity, 500);
      await assertAccountRiskIncreaseAllowed(other, async () => snapshot("490"));
      assert.equal(await getAccountHalt(other), null);
      await other.execute("ALTER TABLE account_history RENAME TO history_offline");
      await blocked();
      const legacyHalt = { reason: "old", triggeredAt: new Date().toISOString(), closeRequired: true };
      await other.execute({ sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,datetime('now'))",
        args: [ACCOUNT_HALT_KEY, JSON.stringify(legacyHalt)] });
      assert.equal((await getAccountHalt(other))?.closeRequired, false);
      await assert.rejects(assertAccountRiskIncreaseAllowed(other, async () => snapshot("500")), /熔断/);
      assert.equal((await inspect("49")).halt?.reason, "account_equity_floor_reached");
      assert.deepEqual((await getAccountHalt(other))?.previousHalt, legacyHalt);
    } finally {
      other.close();
    }
  }
  console.log("PASS unresolved history blocks admission across first record and restart, reconciled peaks isolated");
  console.log("PASS legacy 1000 retained, explicit seed identified, invalid configuration omitted");
} finally {
  replay.stop();
  db.close();
}
