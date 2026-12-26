import "./helpers/safetyPreload.mjs";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";

Object.assign(process.env, { EXCHANGE: "okx", CLOSE_POSITION_PASSWORD: "offline-history", INITIAL_BALANCE: "600" });
const { initDatabase } = await import("../../src/database/init");
const { createExchangeClient } = await import("../../src/services/exchangeClient");
const { recordAccountAssets } = await import("../../src/scheduler/accountRecorder");
const { readAccountHistoryRange } = await import("../../src/database/accountHistoryRange");
const { __riskCoordinatorReplay: replay, getLatestAccountSnapshot } = await import("../../src/scheduler/riskCoordinator");
const { createApiRoutes } = await import("../../src/api/routes");
const { runMigration } = await import("../../src/database/migrations");
const { nullableAccountUplMigration } = await import("../../src/database/nullableAccountUpl");
const url = process.env.DATABASE_URL!;
const legacyTable = `CREATE TABLE account_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, total_value REAL NOT NULL,
  available_cash REAL NOT NULL, unrealized_pnl REAL NOT NULL, realized_pnl REAL NOT NULL,
  return_percent REAL NOT NULL, sharpe_ratio REAL
)`;
async function checkNullable(db: ReturnType<typeof createClient>) {
  const info = await db.execute("PRAGMA table_info(account_history)");
  assert.equal(info.rows.find(row => row.name === "unrealized_pnl")?.notnull, 0);
  assert.equal(info.rows.find(row => row.name === "total_value")?.notnull, 1);
  assert.equal(await runMigration(db, nullableAccountUplMigration), "skipped");
}

for (const wallet of [false, true]) {
  process.env.DATABASE_URL = url + "-legacy-" + wallet;
  const old = createClient({ url: process.env.DATABASE_URL });
  try {
    await old.executeMultiple(`${legacyTable};
      CREATE INDEX custom_history_idx ON account_history(unrealized_pnl) WHERE total_value > 0;
      CREATE TABLE audit (value REAL);
      CREATE TRIGGER track_history AFTER INSERT ON account_history BEGIN
        INSERT INTO audit VALUES (NEW.unrealized_pnl);
      END;
      INSERT INTO account_history VALUES (5,'2026-01-01',600,100,0,0,0,NULL),
        (9,'2026-01-02',590,90,-10,-10,-1.67,1.25),(77,'2026-01-03',610,110,10,10,1.67,NULL);
      DELETE FROM account_history WHERE id=77;`);
    if (wallet) {
      await old.execute("ALTER TABLE account_history ADD COLUMN wallet_balance_usdt REAL");
      await old.execute("UPDATE account_history SET wallet_balance_usdt=1000");
    }
    const before = (await old.execute("SELECT * FROM account_history ORDER BY id")).rows;
    await initDatabase({ exitOnError: false });
    await initDatabase({ exitOnError: false });
    await checkNullable(old);
    const after = await old.execute("SELECT * FROM account_history ORDER BY id");
    assert.deepEqual(after.rows.map(row => ({ ...row })), before.map(row => ({ ...row, environment: null, wallet_balance_usdt: wallet ? 1000 : null })));
    const indexes = (await old.execute("PRAGMA index_list(account_history)")).rows.map(row => row.name);
    for (const index of ["custom_history_idx", "idx_history_timestamp", "idx_account_history_total_value",
      "idx_account_history_instant", "idx_account_history_stats_instant"]) assert.ok(indexes.includes(index), index);
    const added = await old.execute(`INSERT INTO account_history
      (timestamp,total_value,available_cash,unrealized_pnl,realized_pnl,return_percent)
      VALUES ('2026-01-04',600,100,NULL,0,0)`);
    assert.equal(Number(added.lastInsertRowid), 78);
    assert.equal((await old.execute("SELECT COUNT(*) AS n FROM audit")).rows[0].n, 4);
    assert.equal((await old.execute("PRAGMA integrity_check")).rows[0].integrity_check, "ok");
  } finally {
    old.close();
    process.env.DATABASE_URL = url;
  }
}
const empty = createClient({ url: url + "-empty" });
try {
  await empty.executeMultiple(`${legacyTable};
    INSERT INTO account_history VALUES (88,'2026-01-01',600,100,0,0,0,NULL);
    DELETE FROM account_history;`);
  // Simulate a failure after DDL but before the migration marker is committed.
  await assert.rejects(runMigration(empty, {
    ...nullableAccountUplMigration,
    async up(tx) {
      await nullableAccountUplMigration.up(tx);
      throw new Error("rollback probe");
    },
  }), /rollback probe/);
  const columns = (await empty.execute("PRAGMA table_info(account_history)")).rows;
  assert.equal(columns.find(row => row.name === "unrealized_pnl")?.notnull, 1);
  assert.equal(await runMigration(empty, nullableAccountUplMigration), "applied");
  await checkNullable(empty);
  const added = await empty.execute("INSERT INTO account_history VALUES (NULL,'2026-01-02',600,100,NULL,0,0,NULL)");
  assert.equal(Number(added.lastInsertRowid), 89);
} finally { empty.close(); }
const db = createClient({ url });
await initDatabase({ exitOnError: false });
await initDatabase({ exitOnError: false });
await checkNullable(db);
console.log("PASS new and legacy history migration, indexes, triggers, high-water marks and repeat startup");
await db.execute("DELETE FROM account_history");
const client = createExchangeClient();
let upl: unknown;
let offline = false;
Object.assign(client, {
  request: async (method: string, path: string) => {
    assert.equal(method, "GET");
    assert.equal(path, "/api/v5/account/balance");
    if (offline) throw new Error("offline refresh failed");
    return [{ totalEq: "600", details: [
      { ccy: "USDT", eq: "1000", eqUsd: "1000", cashBal: "1000", availBal: "100", ...(upl === undefined ? {} : { upl }) },
      { ccy: "BTC", eqUsd: "-400" },
    ] }];
  },
  getPositions: async () => [],
  getFundingRate: async () => ({ fundingRate: "0" }),
});
const app = createApiRoutes();
const login = await app.request("/api/login", { method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ password: "offline-history" }) });
assert.equal(login.status, 200);
const { token } = await login.json() as { token: string };
async function fallback(source: string, expected: number | null) {
  offline = true;
  const response = await app.request("/api/account?refresh=1", { headers: { Authorization: "Bearer " + token } });
  offline = false;
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.source, source);
  assert.equal(body.assetSummary.equity, 600);
  assert.equal(body.availableBalance, 100);
  assert.equal(body.unrealisedPnl, expected);
  assert.equal(body.uplMissing, expected === null);
}

replay.start();
try {
  for (upl of [undefined, "", null, "0", 0]) {
    const expected = upl == null || upl === "" ? null : 0;
    const account = await client.getFuturesAccount();
    const recorded = await recordAccountAssets(true, account, db);
    const row = (await db.execute("SELECT * FROM account_history ORDER BY id DESC LIMIT 1")).rows[0];
    await replay.cycle(["account-safety", "risk-coordinator"]);
    const snap = getLatestAccountSnapshot();
    assert.equal(account.uplMissing, expected === null);
    assert.equal(recorded?.uplMissing, expected === null);
    assert.equal(row.unrealized_pnl, expected);
    assert.equal(row.total_value, 600);
    assert.equal(row.available_cash, 100);
    assert.equal(row.wallet_balance_usdt, 1000);
    assert.equal(recorded?.unrealisedPnl, expected);
    assert.equal(snap?.totalBalance, 600);
    assert.equal(snap?.unrealisedPnl, expected);
    assert.equal(snap?.uplMissing, expected === null);
    await fallback("snapshot", expected);
    offline = true;
    await assert.rejects(replay.cycle(["account-safety"]), /offline refresh failed/);
    assert.equal(getLatestAccountSnapshot(), null);
    await fallback("history", expected);
    const start = new Date(Date.now() - 60_000).toISOString();
    const end = new Date(Date.now() + 60_000).toISOString();
    for (const query of ["limit=1", `bucket=minute&start=${start}&end=${end}`]) {
      const response = await app.request("/api/history?" + query, { headers: { Authorization: "Bearer " + token } });
      assert.equal(response.status, 200);
      const data = await response.json() as { history: { unrealizedPnl: number | null }[] };
      assert.equal(data.history.at(-1)?.unrealizedPnl, expected, query);
    }
    const range = await readAccountHistoryRange(db, "all", Date.now() + 1000);
    assert.equal(range.history.at(-1)?.unrealizedPnl, expected);
  }
  console.log("PASS OKX equity 600, missing vs zero UPL, snapshot and history refresh fallback");
} finally {
  replay.stop();
  db.close();
}
