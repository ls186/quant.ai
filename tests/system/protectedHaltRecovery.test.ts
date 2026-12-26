import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { ensureNativeProtection } from "../../src/services/nativeProtection";
import { recoverTransientReadHalt as recover } from "../../src/services/automaticHaltRecovery";
import {
  clearProtectedAccountHaltAfterManualReconciliation,
  readProtectedHaltRecoveryPreview,
} from "../../src/services/protectedHaltRecovery";
import { AccountReconciliationReadError } from "../../src/services/exchangeReadFailure";
import { clearAccountHaltAfterReconciliation, getAccountHalt, latchAccountHalt } from "../../src/services/accountSafety";
import { NativeProtectionError, recordNativeProtectionFailure } from "../../src/services/nativeProtectionFailure";
import { ExchangeReadUnavailableError } from "../../src/services/exchangeReadFailure";
import { tryAcquireTradeExecution } from "../../src/utils/tradeExecutionLock";
import { quantEnvironment } from "../../src/quant/environment";
import { mockNativeStops } from "./helpers/protectiveStops";

Object.assign(process.env, { EXCHANGE: "okx", OKX_USE_TESTNET: "true", EXTREME_STOP_LOSS_PERCENT: "-30" });
async function fixture(split = false, side: "long" | "short" = "short") {
  const file = join(mkdtempSync(join(tmpdir(), "protected-halt-")), "test.db").replaceAll("\\", "/");
  const db = createClient({ url: `file:${file}` });
  await db.executeMultiple(CREATE_TABLES_SQL);
  const insert = async (id: string, quantity: number) => db.execute({ sql: `INSERT INTO positions
    (position_uid,exchange,symbol,side,quantity,entry_price,current_price,liquidation_price,unrealized_pnl,leverage,entry_order_id,opened_at,risk_profile)
    VALUES(?,'okx','XRP',?,?,1.4278,1.4278,2,0,3,?,?,'medium_term')`, args: [id, side, quantity, id, new Date().toISOString()] });
  await insert("xrp-1", split ? 2 : 4.2);
  if (split) await insert("xrp-2", 2.2);
  const remote = [{ contract: "XRP_USDT", size: side === "short" ? "-4.2" : "4.2", positionSide: side, entryPrice: "1.4278", leverage: "3" }];
  const client: any = {
    ...mockNativeStops("42"),
    getPositions: async () => structuredClone(remote),
    getFuturesAccount: async () => ({ total: 5000, unrealisedPnl: 0 }),
    getContractInfo: async () => ({ priceTick: 0.0001 }),
    getOpenOrders: async () => [],
    getOpenConditionalOrders: async () => [{ algoId: "42" }],
    getPendingOrderRisk: async () => [{ id: "42", contract: "XRP-USDT-SWAP", kind: "conditional", reduceOnly: true }],
  };
  await ensureNativeProtection(db, client);
  await recordNativeProtectionFailure(db, new NativeProtectionError("get_positions", undefined, new ExchangeReadUnavailableError("snapshot invalidated")));
  // Recovery itself is strictly read-only on the exchange.
  client.placeProtectiveStop = client.cancelProtectiveStop = async () => assert.fail("recovery must not write to exchange");
  return { db, client, remote, now: Date.now() + 120_000 };
}

for (const side of ["long", "short"] as const) for (const split of [false, true]) {
  const { db, client, now } = await fixture(split, side);
  try {
    await assert.rejects(clearAccountHaltAfterReconciliation(db, client), /仍有持仓/);
    assert.equal(await recover(db, client, now), true);
    assert.equal(await getAccountHalt(db), null);
    const audit = JSON.parse(String((await db.execute("SELECT value FROM system_config WHERE key='safety:last_account_halt_reset'")).rows[0].value));
    assert.equal(audit.recoveryBasis, "protected_positions");
    assert.equal(audit.positions, 1); assert.equal(audit.logicalPositions, split ? 2 : 1);
    assert.equal(audit.conditionalOrders, 1); assert.equal(audit.protection[0].id, "42");
    assert.equal(Number((await db.execute("SELECT SUM(quantity) AS n FROM positions")).rows[0].n), 4.2);
  } finally { db.close(); }
}

const scenarios = ["missing_stop", "inactive_stop", "loose_stop", "wrong_id", "partial_stop", "last_price", "expiring_stop",
  "extra_regular", "extra_conditional", "wrong_contract", "non_reduce", "duplicate_order", "missing_order", "invalid_orders",
  "local_quantity", "local_entry", "local_leverage", "foreign_local", "foreign_pointer", "missing_pointer", "untracked_position",
  "pending_quant", "pending_scanner", "pending_protection", "pending_exit", "positions_change", "local_change", "config_change",
  "new_failure", "new_reason", "bad_equity", "busy_execution", "execution_during_read", "environment_change", "audit_failure",
  "unavailable_positions", "unavailable_orders", "unavailable_details", "unavailable_account", "missing_capability", "disabled", "fresh_halt", "protection_fault",
  "duplicate_remote", "shared_stop_id", "late_pending", "late_protection_fault", "pointer_change", "history_change", "late_bad_equity"];
for (const scenario of scenarios) {
  const { db, client, remote, now } = await fixture();
  let release: (() => void) | undefined;
  const oldStop = client.getProtectiveStop, oldOrders = client.getPendingOrderRisk;
  try {
    if (["missing_stop", "inactive_stop", "loose_stop", "wrong_id", "partial_stop", "last_price", "expiring_stop"].includes(scenario)) {
      client.getProtectiveStop = async (...args: any[]) => {
        const stop = await oldStop(...args);
        if (scenario === "missing_stop") return null;
        if (scenario === "inactive_stop") stop.active = false;
        if (scenario === "loose_stop") stop.triggerPrice = 10;
        if (scenario === "wrong_id") stop.id = "other";
        if (scenario === "partial_stop") stop.closeAll = false;
        if (scenario === "last_price") stop.markPrice = false;
        if (scenario === "expiring_stop") stop.expiresAt = Date.now() + 1000;
        return stop;
      };
    }
    if (["extra_regular", "extra_conditional", "wrong_contract", "non_reduce", "duplicate_order", "missing_order", "invalid_orders"].includes(scenario)) {
      client.getPendingOrderRisk = async () => {
        const orders = await oldOrders();
        if (scenario === "extra_regular") orders.push({ ...orders[0], id: "43", kind: "regular" });
        if (scenario === "extra_conditional") orders.push({ ...orders[0], id: "43" });
        if (scenario === "wrong_contract") orders[0].contract = "BTC-USDT-SWAP";
        if (scenario === "non_reduce") orders[0].reduceOnly = false;
        if (scenario === "duplicate_order") orders.push(orders[0]);
        if (scenario === "missing_order") return [];
        if (scenario === "invalid_orders") return null;
        return orders;
      };
    }
    if (scenario === "local_quantity") await db.execute("UPDATE positions SET quantity=4.1");
    if (scenario === "local_entry") await db.execute("UPDATE positions SET entry_price=1.5");
    if (scenario === "local_leverage") await db.execute("UPDATE positions SET leverage=5");
    if (scenario === "foreign_local") await db.execute("UPDATE positions SET exchange='binance'");
    if (scenario === "missing_pointer") await db.execute("DELETE FROM system_config WHERE key LIKE 'safety:native_stop:%'");
    if (scenario === "foreign_pointer") await db.execute("UPDATE system_config SET value=json_set(value,'$.environment','foreign') WHERE key LIKE 'safety:native_stop:%'");
    if (scenario === "untracked_position") remote.push({ ...remote[0], contract: "BTC_USDT" });
    if (scenario === "duplicate_remote") remote.push({ ...remote[0] });
    if (scenario === "shared_stop_id") {
      await db.execute("INSERT INTO positions(position_uid,exchange,symbol,side,quantity,entry_price,current_price,liquidation_price,unrealized_pnl,leverage,entry_order_id,opened_at,risk_profile) VALUES('xrp-long','okx','XRP','long',4.2,1.4278,1.4278,1,0,3,'long-order','now','medium_term')");
      await db.execute("INSERT INTO system_config(key,value,updated_at) SELECT 'safety:native_stop:XRP_USDT:long',json_set(value,'$.side','long'),updated_at FROM system_config WHERE key='safety:native_stop:XRP_USDT:short'");
      remote.push({ ...remote[0], size: "4.2", positionSide: "long" });
    }
    if (scenario === "pending_quant") {
      await db.execute("CREATE TABLE quant_order_intents(status TEXT,created_at TEXT)");
      await db.execute("INSERT INTO quant_order_intents VALUES('submitted','now')");
    }
    if (scenario === "pending_scanner") {
      await db.execute("INSERT INTO position_cycle_candidates(id,symbol,side,target_profile,grade,score,status,claim_token,created_at,updated_at,expires_at) VALUES('candidate','XRP','short','medium_term','S',90,'promoted_to_llm','claim','now','now','future')");
    }
    if (scenario === "pending_protection") await db.execute("UPDATE system_config SET value=json_set(value,'$.pending',json('{\"clientOrderId\":\"unknown\"}')) WHERE key LIKE 'safety:native_stop:%'");
    if (scenario === "pending_exit") {
      await db.execute("CREATE TABLE quant_exit_requests(position_uid TEXT)");
      await db.execute("INSERT INTO quant_exit_requests VALUES('xrp-1')");
    }
    let positionReads = 0;
    const readPositions = client.getPositions;
    client.getPositions = async () => {
      positionReads++;
      if (positionReads === 3) {
        if (scenario === "positions_change") remote[0].size = "-2";
        if (scenario === "local_change") await db.execute("UPDATE positions SET quantity=2");
        if (scenario === "config_change") await db.execute("INSERT INTO system_config(key,value,updated_at) VALUES('account_stop_loss_usdt','6000','now')");
        if (scenario === "new_failure") await recordNativeProtectionFailure(db, new NativeProtectionError("get_positions", undefined, new ExchangeReadUnavailableError("again")));
        if (scenario === "new_reason") await latchAccountHalt(db, "unknown_close_order:XRP");
        if (scenario === "environment_change") process.env.OKX_API_KEY = "other-account";
        if (scenario === "execution_during_read") { const done = tryAcquireTradeExecution("XRP", false); done?.(); }
        if (scenario === "late_pending") {
          await db.execute("CREATE TABLE quant_order_intents(status TEXT,created_at TEXT)");
          await db.execute("INSERT INTO quant_order_intents VALUES('submitted','now')");
        }
        if (scenario === "late_protection_fault") await recordNativeProtectionFailure(db, new NativeProtectionError("sync_position", "XRP_USDT", new Error("missing")));
        if (scenario === "pointer_change") await db.execute("UPDATE system_config SET value=json_set(value,'$.id','other') WHERE key LIKE 'safety:native_stop:%'");
        if (scenario === "history_change") await db.execute({
          sql: "INSERT INTO account_history(total_value,available_cash,unrealized_pnl,realized_pnl,return_percent,timestamp) VALUES(9000,9000,0,0,0,?)",
          args: [new Date(now).toISOString()],
        });
      }
      return readPositions();
    };
    if (scenario === "bad_equity") client.getFuturesAccount = async () => ({ total: 1, unrealisedPnl: 0 });
    if (scenario === "late_bad_equity") {
      let accounts = 0;
      client.getFuturesAccount = async () => ({ total: ++accounts === 1 ? 5000 : 1, unrealisedPnl: 0 });
    }
    if (scenario === "busy_execution") release = tryAcquireTradeExecution("XRP", false) || undefined;
    if (scenario === "audit_failure") await db.execute("CREATE TRIGGER fail_recovery_audit BEFORE INSERT ON system_config WHEN NEW.key='safety:last_account_halt_reset' BEGIN SELECT RAISE(ABORT,'audit failed'); END");
    const failureMethods: Record<string, string> = { unavailable_positions: "getPositions", unavailable_orders: "getPendingOrderRisk", unavailable_details: "getProtectiveStop", unavailable_account: "getFuturesAccount" };
    if (failureMethods[scenario]) client[failureMethods[scenario]] = async () => { throw new ExchangeReadUnavailableError("503 fixture"); };
    if (scenario === "missing_capability") delete client.getPendingOrderRisk;
    if (scenario === "disabled") process.env.AUTO_RECOVER_TRANSIENT_READ_HALT = "false";
    if (scenario === "protection_fault") await recordNativeProtectionFailure(db, new NativeProtectionError("sync_position", "XRP_USDT", new Error("unverified stop")));
    let outcome: unknown;
    try { outcome = await recover(db, client, scenario === "fresh_halt" ? Date.now() : now); }
    catch (error) { outcome = error; }
    if (outcome instanceof Error && scenario !== "audit_failure") assert(!outcome.message.startsWith("SQLITE_"), `${scenario}: fixture SQL must succeed: ${outcome.message}`);
    if (["positions_change", "local_change", "config_change", "new_failure", "new_reason", "environment_change", "execution_during_read",
      "late_pending", "late_protection_fault", "pointer_change", "history_change"].includes(scenario)) assert.equal(positionReads, 3, `${scenario}: final recheck must be reached`);
    assert.notEqual(outcome, true, scenario);
    assert(await getAccountHalt(db), `${scenario}: must retain halt`);
    assert.equal((await db.execute("SELECT value FROM system_config WHERE key='safety:last_account_halt_reset'")).rows.length, 0, scenario);
    if (scenario === "missing_stop") {
      client.getProtectiveStop = oldStop;
      assert.equal(await recover(db, client, now), false, "observed protection failure blocks later automatic recovery even if repaired");
    }
  } finally {
    release?.(); delete process.env.AUTO_RECOVER_TRANSIENT_READ_HALT;
    process.env.OKX_API_KEY = "offline-fixture";
    db.close();
  }
}
console.log(`PASS protected halt recovery: long/short and split positions, preserved manual gate, audit and ${scenarios.length} failure/concurrency guards`);

// Manual audited recovery with verified protected open positions (e.g., autoRecoveryBlocked sync_position fault)
{
  const { db, client, now } = await fixture(true, "short");
  try {
    await recordNativeProtectionFailure(db, new NativeProtectionError("sync_position", "XRP_USDT", new Error("SQLITE_BUSY: database is locked")));
    const halt = await getAccountHalt(db);
    assert(halt && !halt.closeRequired);
    assert.equal(await recover(db, client, now), false, "blocked protection fault must stay blocked for automatic recovery");
    await assert.rejects(clearAccountHaltAfterReconciliation(db, client, halt), /仍有持仓/);

    const preview = await readProtectedHaltRecoveryPreview(db);
    assert.equal(preview.positions.length, 1);
    assert.equal(preview.logicalPositions, 2);
    assert.equal(preview.allLocallyProtected, true);
    assert.equal(preview.positions[0].nativeStop?.id, "42");

    const recovered = await clearProtectedAccountHaltAfterManualReconciliation(db, client, halt);
    assert.equal(recovered.positions, 1);
    assert.equal(recovered.logicalPositions, 2);
    assert.equal(recovered.conditionalOrders, 1);
    assert.equal(await getAccountHalt(db), null);
    const audit = JSON.parse(String((await db.execute("SELECT value FROM system_config WHERE key='safety:last_account_halt_reset'")).rows[0].value));
    assert.equal(audit.mode, "manual_protected_position_reconciled");
    assert.equal(audit.recoveryBasis, "protected_positions");
    assert.equal(audit.positions, 1);
    assert.equal(audit.logicalPositions, 2);
    assert.equal(audit.conditionalOrders, 1);
    assert.equal(audit.protection[0].id, "42");
    assert.equal(Number((await db.execute("SELECT SUM(quantity) AS n FROM positions")).rows[0].n), 4.2);
  } finally { db.close(); }
}

// Manual protected recovery refusal guards
const manualRefusals = [
  "close_required", "expected_mismatch", "flat_exchange", "missing_stop", "extra_order",
  "unmatched_local", "bad_equity", "unknown_equity", "retryable_read", "pending_exit",
];
for (const scenario of manualRefusals) {
  const { db, client, remote } = await fixture();
  try {
    if (scenario === "close_required") await latchAccountHalt(db, "account_equity_floor_reached", true);
    const halt = (await getAccountHalt(db))!;
    let expected = halt;
    if (scenario === "expected_mismatch") expected = { ...halt, reason: "other_reason" };
    if (scenario === "flat_exchange") remote.length = 0;
    if (scenario === "missing_stop") client.getProtectiveStop = async () => null;
    if (scenario === "extra_order") {
      const oldOrders = client.getPendingOrderRisk;
      client.getPendingOrderRisk = async () => [...(await oldOrders()), { id: "99", contract: "XRP-USDT-SWAP", kind: "regular", reduceOnly: false }];
    }
    if (scenario === "unmatched_local") await db.execute("UPDATE positions SET quantity=4.1");
    if (scenario === "unknown_equity") client.getFuturesAccount = async () => ({ total: null, unrealisedPnl: 0 });
    if (scenario === "bad_equity") client.getFuturesAccount = async () => ({ total: 1, unrealisedPnl: 0 });
    if (scenario === "retryable_read") client.getProtectiveStop = async () => { throw new ExchangeReadUnavailableError("503 fixture"); };
    if (scenario === "pending_exit") {
      await db.execute("CREATE TABLE quant_exit_requests(position_uid TEXT)");
      await db.execute("INSERT INTO quant_exit_requests VALUES('xrp-1')");
    }
    let caught: unknown;
    try {
      await clearProtectedAccountHaltAfterManualReconciliation(db, client, expected);
    } catch (error) {
      caught = error;
    }
    assert(caught instanceof Error, `${scenario}: must reject`);
    if (scenario === "retryable_read") {
      assert(caught instanceof AccountReconciliationReadError && caught.retryable === true, "retryable read must surface as retryable reconciliation error");
    }
    assert(await getAccountHalt(db), `${scenario}: must retain halt`);
    assert.equal((await db.execute("SELECT value FROM system_config WHERE key='safety:last_account_halt_reset'")).rows.length, 0, scenario);
  } finally { db.close(); }
}
console.log(`PASS manual protected halt recovery: audited clear + preview + ${manualRefusals.length} safety guards`);

// Pure read unavailability in sync_position (e.g. AbortError/timeout on exchangeInfo or getProtectiveStop before any write):
// 1. Periodic ensureNativeProtection retries once and avoids latching a false halt on single-blip read errors.
// 2. Persistent read unavailability still halts safely, and automatically recovers once full read-only verification succeeds.
{
  const { db, client, now } = await fixture(false, "short");
  try {
    // Clear the fixture's pre-seeded get_positions halt first
    await recover(db, client, now);
    assert.equal(await getAccountHalt(db), null);

    // Single transient read timeout on getProtectiveStop during periodic sync -> retried once, NO halt!
    let stopReads = 0;
    const origGetStop = client.getProtectiveStop;
    client.getProtectiveStop = async (...args: any[]) => {
      stopReads++;
      if (stopReads === 1) throw new ExchangeReadUnavailableError("Binance GET /fapi/v1/algoOrder 请求失败: AbortError: This operation was aborted");
      return origGetStop(...args);
    };
    await ensureNativeProtection(db, client);
    assert.equal(stopReads, 2, "periodic sync_position must retry once on transient ExchangeReadUnavailableError");
    assert.equal(await getAccountHalt(db), null, "single transient read blip must not trigger false account_halt");

    // Persistent read unavailability (both attempts fail) -> halts safely AND allows automatic recovery once exchange recovers
    client.getProtectiveStop = async () => {
      throw new ExchangeReadUnavailableError("Binance GET /fapi/v1/algoOrder 请求失败: AbortError: This operation was aborted");
    };
    await assert.rejects(() => ensureNativeProtection(db, client), /原生止损 sync_position/);
    const halt = await getAccountHalt(db);
    assert(halt && halt.reason === "native_stop_verification_failed" && !halt.closeRequired);
    const diagRow = (await db.execute("SELECT value FROM system_config WHERE key='safety:native_protection_failure'")).rows[0];
    const diag = JSON.parse(String(diagRow.value));
    assert.equal(diag.stage, "sync_position");
    assert.equal(diag.kind, "exchange_read_unavailable");
    assert.equal(diag.autoRecoveryBlocked, 0);

    // Once read recovers, automatic recovery clears the technical halt after full verification
    client.getProtectiveStop = origGetStop;
    assert.equal(await recover(db, client, Date.now() + 120_000), true, "sync_position pure read timeout must auto-recover");
    assert.equal(await getAccountHalt(db), null);

    // Non-read protection failure (e.g. stop unexpectedly missing and placement fails with read timeout after write)
    // MUST remain autoRecoveryBlocked = 1 and refuse automatic recovery.
    let stopLookup = 0;
    client.getProtectiveStop = async () => {
      stopLookup++;
      if (stopLookup === 1) return null; // triggers placeProtectiveStop (wroteExchange = true)
      throw new ExchangeReadUnavailableError("post-write verify timeout");
    };
    client.placeProtectiveStop = async () => "43";
    await assert.rejects(() => ensureNativeProtection(db, client));
    const postWriteDiag = JSON.parse(
      String((await db.execute("SELECT value FROM system_config WHERE key='safety:native_protection_failure'")).rows[0].value),
    );
    assert.equal(postWriteDiag.kind, "protection_verification_failed");
    assert.equal(postWriteDiag.autoRecoveryBlocked, 1);
    client.getProtectiveStop = origGetStop;
    assert.equal(await recover(db, client, Date.now() + 240_000), false, "post-write read failure must NOT auto-recover");
  } finally { db.close(); }
}
console.log("PASS sync_position transient read retry & automatic recovery regression");

// Tracked native TAKE_PROFIT_MARKET coexisting with required native STOP_MARKET must be recognized
// during manual protected halt recovery, while untracked conditional orders remain strictly rejected.
{
  const { db, client } = await fixture(true, "short");
  try {
    const envId = quantEnvironment().id;
    await db.execute({
      sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)",
      args: [
        "safety:native_tp:XRP_USDT:short",
        JSON.stringify({ id: "tp-9001", price: 0.65, contract: "XRP_USDT", side: "short", environment: envId }),
        new Date().toISOString(),
      ],
    });
    const halt = (await getAccountHalt(db))!;
    const baseOrders = client.getPendingOrderRisk;
    // 1) Unknown extra conditional order alongside SL + TP must still be rejected
    client.getPendingOrderRisk = async () => [
      ...(await baseOrders()),
      { id: "tp-9001", contract: "XRP-USDT-SWAP", kind: "conditional", reduceOnly: true },
      { id: "unknown-999", contract: "XRP-USDT-SWAP", kind: "conditional", reduceOnly: true },
    ];
    await assert.rejects(() => clearProtectedAccountHaltAfterManualReconciliation(db, client, halt), /存在额外挂单/);
    assert(await getAccountHalt(db));

    // 2) Only verified SL + tracked native TP -> recovery succeeds cleanly
    client.getPendingOrderRisk = async () => [
      ...(await baseOrders()),
      { id: "tp-9001", contract: "XRP-USDT-SWAP", kind: "conditional", reduceOnly: true },
    ];
    const res = await clearProtectedAccountHaltAfterManualReconciliation(db, client, halt);
    assert.equal(res.positions, 1);
    assert.equal(await getAccountHalt(db), null);
  } finally {
    db.close();
  }
}
console.log("PASS protected halt recovery with verified native SL + tracked native TP");

// Operational & manual protected halt recovery with verified US equity perp positions
// (tokenized_stock_contract_positions) protected by native SL + optional native TP.
{
  const prevEnv = {
    EXCHANGE: process.env.EXCHANGE,
    BINANCE_API_KEY: process.env.BINANCE_API_KEY,
    BINANCE_USE_TESTNET: process.env.BINANCE_USE_TESTNET,
  };
  Object.assign(process.env, { EXCHANGE: "binance", BINANCE_API_KEY: "offline-equity-test", BINANCE_USE_TESTNET: "true" });
  const envId = quantEnvironment().id;
  const { createHash } = await import("node:crypto");
  const { initQuantStorage } = await import("../../src/quant/storage");

  async function equityFixture() {
    const file = join(mkdtempSync(join(tmpdir(), "protected-halt-equity-")), "test.db").replaceAll("\\", "/");
    const db = createClient({ url: `file:${file}` });
    await db.executeMultiple(CREATE_TABLES_SQL);
    await initQuantStorage(db);
    await db.execute(`CREATE TABLE IF NOT EXISTS tokenized_stock_contract_positions (
      position_id TEXT PRIMARY KEY,
      symbol TEXT NOT NULL,
      contract TEXT NOT NULL,
      side TEXT NOT NULL,
      quantity REAL NOT NULL,
      entry_price REAL NOT NULL,
      leverage REAL NOT NULL,
      stop_loss REAL,
      take_profit REAL,
      status TEXT NOT NULL,
      source TEXT,
      native_stop_order_id TEXT,
      metadata_json TEXT
    )`);
    await db.execute({
      sql: `INSERT INTO tokenized_stock_contract_positions
        (position_id, symbol, contract, side, quantity, entry_price, leverage, stop_loss, take_profit, status, source, native_stop_order_id, metadata_json)
        VALUES ('tsc_coin_1', 'COIN', 'COIN_USDT', 'short', 0.13, 97.29, 2, 100.88, 93.26, 'OPEN', 'resting_limit', '1000000338599774', ?)`,
      args: [JSON.stringify({
        executionMode: "live",
        executionEnvironment: envId,
        nativeStopOrderId: "1000000338599774",
        nativeTpOrderId: "1000000338599786",
        stopLoss: 100.88,
        takeProfit: 93.26,
      })],
    });
    const triggeredAt = new Date(Date.now() - 120_000).toISOString();
    const reconciledAt = new Date(Date.now() - 115_000).toISOString();
    const clientOrderId = "q349fe2fa7c68f838bb3d67c2";
    await db.execute({
      sql: `INSERT INTO quant_order_intents
        (client_order_id, environment, execution, symbol, action, order_id, status, request_json, context_json, created_at, updated_at)
        VALUES (?, ?, 'testnet', 'GPS', 'open', '247020463', 'unfilled', ?, '{}', ?, ?)`,
      args: [
        clientOrderId,
        envId,
        JSON.stringify({ contract: "GPS_USDT", size: 100, tif: "gtx", clientOrderId }),
        triggeredAt,
        reconciledAt,
      ],
    });
    const obsPayload = {
      protocol: 1,
      clientOrderId,
      orderId: "247020463",
      environment: envId,
      contract: "GPS_USDT",
      size: 100,
      filledSize: 0,
      isTerminal: true,
    };
    const obsHash = createHash("sha256").update(JSON.stringify(obsPayload)).digest("hex");
    await db.execute({
      sql: "INSERT INTO quant_order_observations (id, client_order_id, payload, observed_at) VALUES (?, ?, ?, ?)",
      args: [obsHash, clientOrderId, JSON.stringify(obsPayload), Date.parse(reconciledAt)],
    });
    await (await import("../../src/quant/environment")).bindExecutionOwner(db);
    const halt = {
      environment: envId,
      reason: `unknown_open_order:GPS:${clientOrderId}`,
      closeRequired: false,
      triggeredAt,
      recoveryVersion: 1,
    };
    await db.execute({
      sql: "INSERT INTO system_config(key, value, updated_at) VALUES(?, ?, ?)",
      args: ["safety:account_halt", JSON.stringify(halt), triggeredAt],
    });
    await db.execute({
      sql: "INSERT INTO system_config(key, value, updated_at) VALUES('runtime:AUTO_RECOVER_RECONCILED_HALT', 'true', ?)",
      args: [triggeredAt],
    });
    const remote = [{ contract: "COIN_USDT", size: "-0.13", positionSide: "BOTH", entryPrice: "97.29", leverage: "2" }];
    const client: any = {
      getPositions: async () => structuredClone(remote),
      getFuturesAccount: async () => ({ total: 4973.28, unrealisedPnl: 0 }),
      getContractInfo: async () => ({ priceTick: 0.01 }),
      getPendingOrderRisk: async () => [
        { id: "1000000338599774", contract: "COINUSDT", kind: "conditional", reduceOnly: true },
        { id: "1000000338599786", contract: "COINUSDT", kind: "conditional", reduceOnly: true },
      ],
      getProtectiveStop: async (contract: string, id: string) => {
        if (contract === "COIN_USDT" && id === "1000000338599774") {
          return {
            id: "1000000338599774",
            contract: "COIN_USDT",
            side: "short",
            triggerPrice: 100.88,
            active: true,
            stopMarket: true,
            markPrice: true,
            closeAll: true,
            reduceOnly: true,
            expiresAt: null,
          };
        }
        return null;
      },
    };
    return { db, client, halt, now: Date.now() };
  }

  try {
    // 1. Automatic reconciled halt recovery succeeds with verified US equity position + SL + TP
    {
      const { db, client, now } = await equityFixture();
      try {
        const preview = await readProtectedHaltRecoveryPreview(db);
        assert.equal(preview.positions.length, 1);
        assert.equal(preview.positions[0].contract, "COIN_USDT");
        assert.equal(preview.positions[0].nativeStop?.id, "1000000338599774");
        assert.equal(preview.allLocallyProtected, true);

        assert.equal(await recover(db, client, now), true);
        assert.equal(await getAccountHalt(db), null);
        const audit = JSON.parse(String((await db.execute("SELECT value FROM system_config WHERE key='safety:last_account_halt_reset'")).rows[0].value));
        assert.equal(audit.mode, "automatic_reconciled");
        assert.equal(audit.recoveryBasis, "protected_positions");
        assert.equal(audit.positions, 1);
        assert.equal(audit.logicalPositions, 1);
        assert.equal(audit.protection[0].contract, "COIN_USDT");
        assert.equal(audit.protection[0].id, "1000000338599774");
      } finally { db.close(); }
    }

    // 2. Manual protected recovery also succeeds with verified US equity position
    {
      const { db, client, halt } = await equityFixture();
      try {
        const res = await clearProtectedAccountHaltAfterManualReconciliation(db, client, halt);
        assert.equal(res.positions, 1);
        assert.equal(res.logicalPositions, 1);
        assert.equal(res.protection[0].contract, "COIN_USDT");
        assert.equal(await getAccountHalt(db), null);
      } finally { db.close(); }
    }

    // 3. Refusal when US equity position is missing native stop or has an untracked conditional order
    {
      const { db, client, now } = await equityFixture();
      try {
        client.getPendingOrderRisk = async () => [
          { id: "1000000338599774", contract: "COINUSDT", kind: "conditional", reduceOnly: true },
          { id: "1000000338599786", contract: "COINUSDT", kind: "conditional", reduceOnly: true },
          { id: "9999999999999999", contract: "COINUSDT", kind: "conditional", reduceOnly: true },
        ];
        await assert.rejects(() => recover(db, client, now), /存在额外挂单/);
        assert(await getAccountHalt(db));
      } finally { db.close(); }
    }
    {
      const { db, client, now } = await equityFixture();
      try {
        await db.execute("UPDATE tokenized_stock_contract_positions SET native_stop_order_id=NULL, metadata_json=json_remove(metadata_json,'$.nativeStopOrderId')");
        await assert.rejects(() => recover(db, client, now), /缺少已确认的原生止损保护/);
        assert(await getAccountHalt(db));
      } finally { db.close(); }
    }
    console.log("PASS protected halt recovery with verified US equity perp position (auto + manual + safety guards)");
  } finally {
    if (prevEnv.EXCHANGE === undefined) delete process.env.EXCHANGE; else process.env.EXCHANGE = prevEnv.EXCHANGE;
    if (prevEnv.BINANCE_API_KEY === undefined) delete process.env.BINANCE_API_KEY; else process.env.BINANCE_API_KEY = prevEnv.BINANCE_API_KEY;
    if (prevEnv.BINANCE_USE_TESTNET === undefined) delete process.env.BINANCE_USE_TESTNET; else process.env.BINANCE_USE_TESTNET = prevEnv.BINANCE_USE_TESTNET;
  }
}
