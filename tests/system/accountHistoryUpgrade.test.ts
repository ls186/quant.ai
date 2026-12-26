import "./helpers/safetyPreload.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createClient } from "@libsql/client";

const step = process.argv[2];
process.env.EXCHANGE = "okx";
process.env.TRADING_ACCOUNT_ID = step === "B" ? "fixture-b" : "fixture-a";
process.env.INITIAL_BALANCE = "5000";
if (!step) {
  const url = process.env.DATABASE_URL!;
  const db = createClient({ url });
  await db.executeMultiple(`CREATE TABLE account_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, total_value REAL NOT NULL,
    available_cash REAL NOT NULL, unrealized_pnl REAL NOT NULL, realized_pnl REAL NOT NULL,
    return_percent REAL NOT NULL, sharpe_ratio REAL);
    INSERT INTO account_history VALUES (42,'2020-01-01',1000,1000,0,0,0,NULL)`);
  db.close();
  const key = generateKeyPairSync("ed25519");
  const run = (file: string, ...args: string[]) => {
    const child = spawnSync(process.execPath, ["--import", "tsx", file, ...args], {
      encoding: "utf8", windowsHide: true, timeout: 60000,
      env: { ...process.env, DATABASE_URL: url, ACCOUNT_HISTORY_AUTHORITY_SPKI:
        key.publicKey.export({type:"spki", format:"der"}).toString("base64") },
    });
    assert.equal(child.status, 0, child.stderr + child.stdout.slice(-1800));
    return child.stdout;
  };
  const phase = (name: string) => run(fileURLToPath(import.meta.url), name, url);
  phase("upgrade");
  const cli = "src/database/reconcileAccountHistory.ts";
  const preview = JSON.parse(run(cli, "preview"));
  assert.deepEqual(preview.rows.map((row: any) => row.id), [42]);
  const statement = Buffer.from("fixture 2020-01-01 equity 1000");
  const data = Buffer.from(JSON.stringify({ ...preview, source: preview.owner, auditor: "fixture",
    statementId: "fixture-42", statementSha256: createHash("sha256").update(statement).digest("hex") }));
  const prefix = url.slice(5);
  writeFileSync(prefix + ".json", data);
  writeFileSync(prefix + ".sig", sign(null, data, key.privateKey));
  writeFileSync(prefix + ".txt", statement);
  const receipt = JSON.parse(run(cli, "apply", prefix + ".json", prefix + ".sig", prefix + ".txt"));
  assert.equal(receipt.remaining, 0);
  phase("breach");
  phase("B");
  console.log("PASS legacy upgrade, signed CLI, real scheduled reduction, cross-process account isolation");
} else {
  process.env.DATABASE_URL = process.argv[3];
  const { initDatabase } = await import("../../src/database/init");
  const { quantDb: db, initQuantStorage } = await import("../../src/quant/storage");
  const { bindRuntimeOwner } = await import("../../src/quant/environment");
  const { getAccountHalt, assertAccountRiskIncreaseAllowed } = await import("../../src/services/accountSafety");
  const { createExchangeClient } = await import("../../src/services/exchangeClient");
  const { __riskCoordinatorReplay: replay, getLatestLiveAccountRisk } = await import("../../src/scheduler/riskCoordinator");
  await initDatabase({exitOnError:false});
  await initQuantStorage(db);
  const account = { total: step === "upgrade" ? "850" : "790", available: "100", unrealisedPnl: "0" };
  const migrated = step.startsWith("migrated");
  if (migrated) account.total = step === "migrated-flat" ? "49" : "500";
  let qty = step === "migrated-flat" ? 0 : 2;
  const orders: any[] = [];
  Object.assign(createExchangeClient(), {
    getFuturesAccount: async () => account,
    getPositions: async () => qty ? [{ contract:"SOL_USDT", size:String(qty), positionSide:"long",
      entryPrice:"100", markPrice:"101", leverage:"2" }] : [],
    getContractInfo: async () => ({ quantoMultiplier:1, lotSize:0.01, orderSizeMin:0.01,
      orderSizeMax:100, marketOrderSizeMax:100, priceTick:0.01 }),
    getFundingRate: async () => ({ fundingRate:"0" }),
    getFeeRates: async () => ({ maker:0.0002, taker:0.0005 }),
    getOpenOrders: async () => [], getOpenConditionalOrders: async () => [],
    findProtectiveStop: async () => null, findNativeTakeProfit: async () => null,
    placeOrder: async (order: any) => {
      await order.beforeSend?.();
      orders.push([order.reduceOnly, order.size]);
      qty += Number(order.size);
      return { id:"601", status:"open" };
    },
    getOrder: async (id: string) => ({id, contract:"SOL_USDT", status:"filled", size:"-2", left:"0", filled:2, fill_price:101}),
  });
  replay.start();
  const cycle = () => replay.cycle(["account-safety"]);
  try {
    if (step === "B") await assert.rejects(bindRuntimeOwner(db), /绑定不一致/);
    else await bindRuntimeOwner(db);
    if (step === "upgrade" || step === "B") await db.execute({sql:`INSERT INTO positions(position_uid,exchange,symbol,side,quantity,entry_price,
      current_price,liquidation_price,unrealized_pnl,leverage,entry_order_id,opened_at,source,opened_strategy)
      VALUES(?,'okx','SOL','long',2,100,101,55,2,2,?,datetime('now','-1 hour'),'ai','llm_resting_limit')`,args:[step,step]});
    if (step === "upgrade") {
      await cycle();
      assert.equal(getLatestLiveAccountRisk()?.status, "unavailable");
      const { recordAccountAssets } = await import("../../src/scheduler/accountRecorder");
      assert.equal((await recordAccountAssets(true))?.totalBalance, 850);
      await cycle();
      await assert.rejects(assertAccountRiskIncreaseAllowed(db, async () => account), /核对账户历史/);
      assert.deepEqual(orders, []);
    } else if (step === "migrated-flat") {
      await cycle();
      assert.deepEqual(orders, []);
      assert.equal((await getAccountHalt(db))?.reason, "account_equity_floor_reached");
    } else if (migrated) {
      await cycle();
      assert.equal(getLatestLiveAccountRisk()?.status, "unavailable");
      await cycle();
      assert.deepEqual(orders, []);
      assert.equal((await getAccountHalt(db))?.reason, "legacy_halt_manual_review");
      if (step === "migrated") {
        account.total = "49";
        await cycle();
        await cycle();
        assert.deepEqual(orders, [[true,-2]]);
        assert.equal((await getAccountHalt(db))?.reason, "account_equity_floor_reached");
      }
    } else if (step === "breach") {
      await cycle();
      await cycle();
      assert.equal(getLatestLiveAccountRisk()?.drawdownPercent, 21);
      assert.deepEqual(orders, [[true,-2]]);
    } else {
      const raw = async () => (await db.execute("SELECT value FROM system_config WHERE key='safety:account_halt'")).rows[0].value;
      const before = await raw();
      await cycle().catch(error => assert.match(String(error), /绑定不一致/));
      assert.equal((await getAccountHalt(db))?.closeRequired, false);
      assert.equal(await raw(), before);
      assert.deepEqual(orders, []);
    }
    assert.equal((await db.execute("SELECT COUNT(*) AS n FROM account_history")).rows[0].n, migrated ? 0 : 2);
  } finally { replay.stop(); db.close(); }
}
