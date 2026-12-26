import "./helpers/offlineTrading.mjs";
import "./helpers/verifiedBinance";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkOrderBeforeSend } from "../../src/services/orderSubmissionError";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { quantDb as db } from "../../src/quant/storage";
import { prepareQuantOrder, submitQuantOrder } from "../../src/quant/orderJournal";
import { bindExecutionOwner, quantEnvironment } from "../../src/quant/environment";
import { assertEntryAuthorized, revocationReason } from "../../src/services/instrumentEntryGuard";
import { initRestingLimitOrdersStorage, modifyRestingOrderByAdmin, syncLlmRestingOrders } from "../../src/services/restingLimitOrderService";

Object.assign(process.env, {
  EXCHANGE: "binance", BINANCE_USE_TESTNET: "true", TRADING_SYMBOLS: "BTC,ETH",
  SYMBOL_BLACKLIST: "", TOKENIZED_STOCK_CONTRACT_WATCHLIST: "NVDAUSDT",
  TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE: "dry_run",
});
await db.executeMultiple(CREATE_TABLES_SQL);
await bindExecutionOwner(db);
await initRestingLimitOrdersStorage(db);
await assertEntryAuthorized("BTC");
await assertEntryAuthorized("NVDAUSDT", "dry_run");
await assert.rejects(assertEntryAuthorized("BTC", "dry_run"), /outside_allowlist/);
assert.equal(revocationReason("catalog_unavailable"), null);
assert.equal(revocationReason("instrument_unverified"), null);
assert.equal(revocationReason("manage_only"), "manage_only");

// Exercise the journal directly, without relying on an entry caller's risk callback.
for (const action of ["open", "close"] as const) {
  for (const scenario of ["bound", "missing", "conflict", "late"] as const) {
    const journal = createClient({ url: ":memory:" });
    try {
      await journal.executeMultiple(CREATE_TABLES_SQL);
      const owner = await bindExecutionOwner(journal);
      const close = action === "close";
      const id = await prepareQuantOrder(journal, {
        execution: "testnet", symbol: "BTC", action, environmentId: owner.id,
        request: { contract: "BTC_USDT", size: close ? -1 : 1, reduceOnly: close },
        context: close ? { position: { position_uid: "owned" } } :
          { signal: { expiresAt: Date.now() + 60000 }, config: {}, intentNote: "fixture" } as any,
      });
      const remove = async () => { await journal.execute("DELETE FROM system_config WHERE key='safety:execution_environment'"); };
      if (scenario === "missing") await remove();
      if (scenario === "conflict") await journal.execute("UPDATE system_config SET value=json_set(value,'$.account','other') WHERE key='safety:execution_environment'");
      let sends = 0;
      const submit = submitQuantOrder(journal, { getOpenConditionalOrders: async () => [], placeOrder: async request => {
        await request.beforeSend!();
        sends++;
        return { id: "123" };
      } }, id, undefined, scenario === "late" ? remove : undefined);
      const allowed = scenario === "bound" || (close && (scenario === "missing" || scenario === "late"));
      if (allowed) await submit;
      else await assert.rejects(submit, /绑定/);
      assert.equal(sends, Number(allowed));
      assert.equal((await journal.execute("SELECT status FROM quant_order_intents")).rows[0].status, allowed ? "acknowledged" : "aborted");
      if (scenario === "missing" || scenario === "late")
        assert.equal((await journal.execute("SELECT 1 FROM system_config WHERE key IN ('safety:execution_environment','quant:execution_environment')")).rows.length, 0);
    } finally { journal.close(); }
  }
}

// Simulate a second writer during the last admission or transport callback.
// Only a definite clock rejection permits the adapter's second attempt.
const folder = mkdtempSync(join(tmpdir(), "close-owner-"));
for (const retry of [false, true]) {
  for (const scenario of ["admission", "transport", "missing", "bound", "lost"] as const) {
    const url = "file:" + join(folder, scenario + retry + ".db").replaceAll("\\", "/");
    const journal = createClient({ url }), writer = createClient({ url });
    let sends = 0, attempt = 0;
    const last = retry ? 2 : 1;
    const conflict = scenario === "admission" || scenario === "transport";
    try {
      await journal.executeMultiple(CREATE_TABLES_SQL);
      const owner = await bindExecutionOwner(journal);
      const id = await prepareQuantOrder(journal, {
        execution: "testnet", environmentId: owner.id, symbol: "BTC", action: "close",
        request: { contract: "BTC_USDT", size: -1, reduceOnly: true },
        context: { position: { position_uid: "owned" }, emergency: true },
      });
      const changeOwner = async () => {
        const result = await writer.execute(scenario === "missing"
          ? "DELETE FROM system_config WHERE key='safety:execution_environment'"
          : "UPDATE system_config SET value=json_set(value,'$.account','other') WHERE key='safety:execution_environment'");
        assert.equal(result.rowsAffected, 1);
      };
      const submit = submitQuantOrder(journal, { placeOrder: async request => {
        for (attempt = 1; attempt <= last; attempt++) {
          await checkOrderBeforeSend(request.beforeSend);
          sends++;
          if (attempt < last) continue; // first POST explicitly rejected
          if (scenario === "lost") throw Error("ack lost");
        }
        return { id: "123" };
      } }, id, async () => {
        if (attempt === last && scenario === "admission") await changeOwner();
      }, async () => {
        if (attempt === last && (scenario === "transport" || scenario === "missing")) await changeOwner();
      });
      if (conflict) await assert.rejects(submit, /绑定不一致/);
      else if (scenario === "lost") await assert.rejects(submit, /ack lost/);
      else await submit;
      assert.equal(sends, conflict ? last - 1 : last);
    } finally { journal.close(); writer.close(); }
    const read = createClient({ url });
    try {
      assert.equal((await read.execute("SELECT status FROM quant_order_intents")).rows[0].status,
        conflict ? "aborted" : scenario === "lost" ? "uncertain" : "acknowledged");
    } finally { read.close(); }
  }
}

// A definitive first rejection never authorizes a second attempt with changed conditionals.
const retryId = await prepareQuantOrder(db, {
  execution: "testnet", symbol: "BTC", action: "open", request: { contract: "BTC_USDT", size: 1 },
  context: { signal: { expiresAt: Date.now() + 60000 }, config: {}, intentNote: "fixture" } as any,
});
let attempts = 0;
await assert.rejects(submitQuantOrder(db, {
  getOpenConditionalOrders: async () => attempts ? [{ algoId: "801" }] : [],
  getPositions: async () => [],
  placeOrder: async request => {
    await request.beforeSend!();
    attempts++;
    await request.beforeSend!();
    attempts++;
    return { id: "never" };
  },
}, retryId), /conditional_without_position/);
assert.equal(attempts, 1);
assert.equal((await db.execute({sql:"SELECT status FROM quant_order_intents WHERE client_order_id=?",args:[retryId]})).rows[0].status, "aborted");

const open = await prepareQuantOrder(db, {
  execution: "testnet", symbol: "BTC", action: "open", request: { contract: "BTC_USDT", size: 1 },
  context: { signal: { expiresAt: Date.now() + 60000 }, config: {}, intentNote: "fixture" } as any,
});
await assert.rejects(submitQuantOrder(db, { getOpenConditionalOrders: async () => [], placeOrder: async request => {
  await db.execute("INSERT INTO system_config(key,value,updated_at) VALUES('runtime:SYMBOL_BLACKLIST','BTC',datetime('now'))");
  await request.beforeSend!();
  throw Error("revoked order reached transport");
} }, open), /explicit_deny/);
assert.equal((await db.execute({sql:"SELECT status FROM quant_order_intents WHERE client_order_id=?",args:[open]})).rows[0].status, "aborted");
const close = await prepareQuantOrder(db, {
  execution: "testnet", symbol: "BTC", action: "close", request: { contract: "BTC_USDT", size: -1, reduceOnly: true },
  context: { position: { position_uid: "fixture" } },
});
await submitQuantOrder(db, { placeOrder: async request => {
  await request.beforeSend!();
  return { id: "close" };
} }, close);

await db.execute({
  sql: `INSERT INTO llm_resting_orders (id,environment,symbol,contract,side,order_id,limit_price,quantity,
    leverage,margin_usdt,stop_loss,invalidation_price,runaway_price,risk_profile,time_horizon,
    owner,status,expires_at,created_at,updated_at)
    VALUES ('entry',?,'BTC','BTC_USDT','long','123',100,1,2,50,90,95,110,'medium_term','medium_term',
    'llm','open','2099-01-01',datetime('now'),datetime('now'))`,
  args: [quantEnvironment().id],
});
const receipt = { id: "123", clientOrderId: "external", contract: "BTC_USDT", size: 1, filled: 0, status: "open", reduceOnly: false };
let cancels = 0;
const client = {
  getOrder: async () => receipt,
  cancelOrder: async () => { cancels++; if (cancels === 2) receipt.status = "cancelled"; },
} as any;
assert.equal((await modifyRestingOrderByAdmin({ orderId: "entry", extendMinutes: 10 }, { db, client })).message, "explicit_deny");
await syncLlmRestingOrders({ db, client });
receipt.clientOrderId = "entry";
receipt.reduceOnly = true;
await syncLlmRestingOrders({ db, client });
assert.equal(cancels, 0);
receipt.reduceOnly = false;
await syncLlmRestingOrders({ db, client });
assert.equal((await db.execute("SELECT status FROM llm_resting_orders")).rows[0].status, "open");
await syncLlmRestingOrders({ db, client });
assert.equal(cancels, 2);
const row = (await db.execute("SELECT status,cancel_reason FROM llm_resting_orders")).rows[0];
assert.equal(row.status, "cancelled");
assert.equal(row.cancel_reason, "explicit_deny");

// A simulated order crosses its limit on the same tick as revocation.
const { listTokenizedStockRestingOrders, syncTokenizedStockRestingOrders } =
  await import("../../src/services/tokenizedStockContractTradingService");
await listTokenizedStockRestingOrders();
await db.execute({
  sql: `INSERT INTO tokenized_stock_resting_orders (id,environment,execution_mode,symbol,contract,side,
    order_id,limit_price,quantity,leverage,margin_usdt,notional_usdt,stop_loss,invalidation_price,
    runaway_price,ttl_minutes,source,status,expires_at,created_at,updated_at)
    VALUES ('equity',?,'dry_run','NVDAUSDT','NVDA_USDT','long','dry-equity',100,1,2,50,100,90,95,
    110,30,'manual','open','2099-01-01',datetime('now'),datetime('now'))`,
  args: [quantEnvironment().id],
});
await db.execute("INSERT INTO system_config(key,value,updated_at) VALUES('runtime:TOKENIZED_STOCK_CONTRACT_WATCHLIST','SPYUSDT',datetime('now'))");
const stockSync = await syncTokenizedStockRestingOrders({
  client: { getFuturesTicker: async () => ({ last: 99 }) } as any,
  nowMs: Date.parse("2026-12-15T16:00:00Z"),
});
assert.equal(stockSync.cancelled, 1, JSON.stringify(stockSync));
assert.equal(stockSync.settled, 0);
assert.equal((await db.execute("SELECT cancel_reason FROM tokenized_stock_resting_orders")).rows[0].cancel_reason, "outside_allowlist");
console.log("PASS policy revocation at dispatch and resting order recovery");
