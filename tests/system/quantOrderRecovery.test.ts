import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { DEFAULT_QUANT_CONFIG, type QuantSignal } from "../../src/quant/strategies";
import type { ExecutionFill } from "../../src/services/executionFills";
import { prepareQuantOrder, submitQuantOrder, pendingQuantOrders } from "../../src/quant/orderJournal";
import { recoverQuantOrders } from "../../src/quant/orderRecovery";
import { quantEnvironment } from "../../src/quant/environment";
import { beginPositionActionIntent, reconcileLocalPositionsWithExchange } from "../../src/utils/tradeReconciliation";
import { latchAccountHalt, getAccountHalt, clearAccountHaltAfterReconciliation } from "../../src/services/accountSafety";
import { tryAcquireTradeExecution } from "../../src/utils/tradeExecutionLock";
import { mockNativeStops } from "./helpers/protectiveStops";
import { settleOwnedPositionChange } from "../../src/quant/fillReconciliation";
import { createPositionUid } from "../../src/utils/positionProfiles";

Object.assign(process.env, { EXCHANGE: "binance", BINANCE_API_KEY: "offline", BINANCE_USE_TESTNET: "true" });
async function fixture(overrides: Record<string, number> = {}) {
  const folder = mkdtempSync(join(tmpdir(), "quant-order-recovery-")), url = `file:${join(folder, "test.db").replaceAll("\\", "/")}`;
  const db = createClient({ url }); await db.executeMultiple(CREATE_TABLES_SQL);
  const env = quantEnvironment(), stamp = Date.now();
  await db.execute({ sql: "INSERT INTO system_config(key,value,updated_at) VALUES('quant:execution_environment',?,?)", args: [JSON.stringify(env), new Date().toISOString()] });
  await beginPositionActionIntent({ dbClient: db, intentId: "action", exchange: "binance", symbol: "BTC", side: "long", action: "open" });
  const signal: QuantSignal = { strategy: "trend_pullback", version: 2, ruleProfile: "standard", symbol: "BTC", side: "long", barClose: stamp,
    expiresAt: stamp + 600000, entry: 100, stopPct: 0.008, targetPct: 0.025, maxHoldingHours: 4, regime: "trend_up", edgeBps: 230, reason: "offline recovery" };
  const config = { ...DEFAULT_QUANT_CONFIG, mode: "multi" as const, execution: "testnet" as const, leverage: 20, marginUsdt: 20, maxTradeLossUsdt: 5, maxDailyLossUsdt: 10, ...overrides };
  const context = { signal, config, leverage: 20, actionIntentId: "action", intentNote: JSON.stringify({ multiQuant: { signalId: "signal:recovery", strategy: signal.strategy, version: 2, execution: "testnet", environment: env } }) };
  let remaining = 2, missing = false, nonterminal = false, queryCount = 0, submits = 0, cancelled = 0, protection = 0;
  let order: any = { id: "entry-1", contract: "BTC_USDT", size: "2", left: "0", fill_price: "100", status: "finished" };
  const entry: ExecutionFill = { id: "fill-1", orderId: "entry-1", contract: "BTC_USDT", positionSide: "long", side: "buy", quantity: 2, price: 100, fee: 0.1, feeCurrency: "USDT", realizedPnl: 0, timestamp: stamp };
  let fills = [entry];
  const stops = mockNativeStops("stop-1");
  const client: any = {
    placeOrder: async (request: any) => { submits++; assert.match(request.clientOrderId, /^q[a-f0-9]{24}$/); throw new Error("response lost after exchange accepted"); },
    getOrderByClientId: async () => { queryCount++; if (missing) throw new Error("order not found"); return { ...order, status: nonterminal ? "open" : order.status }; },
    getOrder: async (id: string, contract: string) => { queryCount++; assert.equal(id, order.id); assert.equal(contract, "BTC_USDT"); if (missing) throw new Error("order not found"); return { ...order, status: nonterminal ? "open" : order.status }; },
    cancelOrder: async (id: string, contract: string) => { assert.equal(id, order.id); assert.equal(contract, "BTC_USDT"); cancelled++; nonterminal = false; },
    getExecutionFills: async () => fills,
    getPositions: async () => remaining ? [{ contract: "BTC_USDT", size: String(remaining), positionSide: "LONG", entryPrice: "100", markPrice: "100", leverage: "20" }] : [],
    getContractInfo: async () => ({ quantoMultiplier: 1, priceTick: 0.01 }),
    ...stops, placeProtectiveStop: async (...args: Parameters<typeof stops.placeProtectiveStop>) => { protection++; return stops.placeProtectiveStop(...args); },
    getOpenOrders: async () => [], getOpenConditionalOrders: async () => [],
  };
  const id = await prepareQuantOrder(db, { execution: "testnet", environmentId: env.id, symbol: "BTC", action: "open", request: { contract: "BTC_USDT", size: 2, price: 0 }, context });
  return { db, url, client, id, context, entry, counters: () => ({ queryCount, submits, cancelled, protection }),
    set: (v: { remaining?: number; missing?: boolean; nonterminal?: boolean; order?: any; fills?: ExecutionFill[] }) => {
      remaining = v.remaining ?? remaining; missing = v.missing ?? missing; nonterminal = v.nonterminal ?? nonterminal;
      order = v.order ?? order; fills = v.fills ?? fills;
    } };
}
if (!process.argv.includes("--entry-state")) {
{
  const f = await fixture();
  await assert.rejects(submitQuantOrder(f.db, f.client, f.id), /response lost/);
  assert.equal((await pendingQuantOrders(f.db))[0].status, "uncertain");
  await assert.rejects(submitQuantOrder(f.db, f.client, f.id), /禁止重发/);
  await latchAccountHalt(f.db, "unknown_open_order:BTC");
  assert.equal((await f.db.execute("SELECT 1 FROM positions")).rows.length,0);
  const { ensureNativeProtection } = await import("../../src/services/nativeProtection");
  await ensureNativeProtection(f.db, f.client);
  assert.equal(f.counters().protection,1,"unbooked fill still receives its frozen protection");
  assert.equal(f.counters().submits,1,"do not place another order against an unresolved fill");
  f.db.close(); f.db = createClient({ url: f.url });
  const result = await recoverQuantOrders(f.db, f.client);
  assert.equal(result[0].status, "completed", JSON.stringify(result));
  const p = (await f.db.execute("SELECT * FROM positions")).rows[0];
  assert.equal(Number(p.quantity), 2); assert.equal(Number(p.leverage), 20);
  assert(Math.abs(Number(p.stop_loss)-99.85)<1e-10, "20x must retain the existing 3% margin-loss hard stop");
  assert.equal(Number((await f.db.execute("SELECT fee FROM trades WHERE type='open'")).rows[0].fee), 0.1);
  assert.equal(f.counters().submits, 1); assert(f.counters().protection > 0);
  assert(await getAccountHalt(f.db), "Recovery never silently resumes an account that was halted");
  assert.equal((await pendingQuantOrders(f.db)).length, 0);
  assert.equal((await f.db.execute("SELECT status FROM position_action_intents")).rows[0].status, "committed");
  assert.equal((await f.db.execute("SELECT status FROM quant_events WHERE id='signal:recovery'")).rows[0].status, "opened");
  assert.deepEqual(await recoverQuantOrders(f.db, f.client), []);

  const closeId = await prepareQuantOrder(f.db, { execution: "testnet", symbol: "BTC", action: "close", request: { contract: "BTC_USDT", size: -2, price: 0, reduceOnly: true }, context: { position: { ...p } } });
  f.set({ nonterminal: true, order: { id: "exit-1", contract: "BTC_USDT", size: "-2", left: "-2", fill_price: "0", status: "open" } });
  await assert.rejects(submitQuantOrder(f.db, f.client, closeId), /response lost/);
  assert.equal((await recoverQuantOrders(f.db, f.client))[0].status, "acknowledged");
  assert.equal(f.counters().cancelled, 0, "Recovery must allow a newly submitted market reduction to execute");
  f.set({ nonterminal: false });
  f.set({ remaining: 0, order: { id: "exit-1", contract: "BTC_USDT", size: "-2", left: "0", fill_price: "99", status: "finished" },
    fills: [f.entry, { ...f.entry, id: "fill-2", orderId: "exit-1", side: "sell", price: 99, fee: 0.05, realizedPnl: -2, timestamp: f.entry.timestamp + 1 }] });
  // Simulate a crash after the local position was removed, with an estimated order trade already written.
  await f.db.execute({ sql: "INSERT INTO trades(order_id,symbol,position_uid,time_horizon,risk_profile,side,type,price,quantity,leverage,pnl,fee,timestamp,status) VALUES('exit-1','BTC',?,'scalp','scalp','long','close',99,2,20,-99,99,?,'filled')", args: [p.position_uid,new Date().toISOString()] });
  await f.db.execute("DELETE FROM positions");
  const recovered = await recoverQuantOrders(f.db, f.client);
  assert.equal(recovered[0].status, "completed", JSON.stringify(recovered));
  const close = (await f.db.execute("SELECT * FROM trades WHERE type='close'")).rows;
  assert.equal(close.length, 1); assert(Math.abs(Number(close[0].pnl) + 2.15) < 1e-9);
  assert.equal((await f.db.execute("SELECT * FROM positions")).rows.length, 0);
  assert.equal((await f.db.execute("SELECT * FROM quant_events WHERE status='closed'")).rows.length, 1);
  assert.equal(f.counters().submits, 2, "Recovery can query/cancel/protect, never place the original order again");
  f.db.close();
}
for (const scenario of ["prepared", "zero", "conflicting_zero", "unknown", "partial", "busy", "foreign",
  "stored-pnl", "stored-order", "stored-time", "stored-profile", "stored-type"] as const) {
  const f = await fixture();
  if (scenario !== "prepared") await assert.rejects(submitQuantOrder(f.db, f.client, f.id), /response lost/);
  if (scenario === "zero") f.set({ remaining: 0, order: { id: "entry-1", contract: "BTC_USDT", size: "2", left: "2", status: "cancelled" }, fills: [] });
  if (scenario === "conflicting_zero") {
    await f.db.execute("INSERT INTO trades(order_id,symbol,side,type,price,quantity,leverage,timestamp,status) VALUES('entry-1','BTC','long','open',100,2,20,'2026-09-19T00:00:00Z','filled')");
    f.set({ order: { id: "entry-1", contract: "BTC_USDT", size: "2", left: "2", status: "cancelled" } });
  }
  if (scenario === "unknown") f.set({ missing: true });
  if (scenario === "partial") f.set({ remaining: 1, nonterminal: true, order: { id: "entry-1", contract: "BTC_USDT", size: "2", left: "1", status: "cancelled" }, fills: [{ ...f.entry, quantity: 1 }] });
  if (scenario.startsWith("stored-")) {
    const uid = createPositionUid({symbol:"BTC",side:"long",riskProfile:"scalp",orderId:f.entry.orderId});
    await f.db.execute({sql:"INSERT INTO quant_exchange_fills VALUES(?,?,?,?,?,?,?,?,?,?)",args:[quantEnvironment().id,"BTC_USDT",f.entry.id,uid,
      scenario==="stored-order"?"wrong":f.entry.orderId,JSON.stringify(f.entry),scenario==="stored-time"?f.entry.timestamp-1:f.entry.timestamp,
      scenario==="stored-profile"?"other":"scalp",scenario==="stored-type"?"close":"open",scenario==="stored-pnl"?99:null]});
  }
  if (scenario === "foreign") {
    const before = await pendingQuantOrders(f.db);
    process.env.BINANCE_API_KEY = "different-account";
    try {
      await assert.rejects(recoverQuantOrders(f.db, f.client), /绑定不一致/);
      assert.equal(f.counters().queryCount, 0);
      assert.deepEqual(await pendingQuantOrders(f.db), before);
      assert.equal(await getAccountHalt(f.db), null);
    } finally { process.env.BINANCE_API_KEY = "offline"; f.db.close(); }
    continue;
  }
  const release = scenario === "busy" ? tryAcquireTradeExecution("BTC", false) : null;
  const result = await recoverQuantOrders(f.db, f.client); release?.();
  if (scenario === "prepared" || scenario === "zero") {
    assert.equal(result[0].status, scenario === "prepared" ? "aborted" : "unfilled");
    assert.equal((await f.db.execute("SELECT * FROM positions")).rows.length, 0);
  } else if (scenario === "partial") {
    assert.equal(result[0].status, "completed", JSON.stringify(result)); assert.equal(f.counters().cancelled, 1);
    assert.equal(Number((await f.db.execute("SELECT quantity FROM positions")).rows[0].quantity), 1);
  } else if (scenario === "busy") {
    assert.deepEqual(result, []); assert.equal(f.counters().queryCount, 0);
  } else {
    assert.equal(result[0].status, "uncertain"); assert.equal((await pendingQuantOrders(f.db)).length, 1);
    if (scenario === "conflicting_zero") assert.match(result[0].reason!, /已有成交凭据冲突/);
    if (scenario.startsWith("stored-")) {
      assert.match(result[0].reason!, /成交字段与原始凭据不一致/);
      assert.equal((await f.db.execute("SELECT * FROM positions")).rows.length, 0, "Conflicting evidence rolls back recovered position");
      assert.equal((await f.db.execute("SELECT * FROM trades")).rows.length, 0, "Conflicting evidence rolls back recovered trade");
      assert.equal((await f.db.execute("SELECT * FROM quant_exchange_fills")).rows.length, 1, "Original evidence is retained");
    }
    await assert.rejects(clearAccountHaltAfterReconciliation(f.db, f.client), /待恢复/);
    if (scenario === "unknown") {
      await f.db.execute("UPDATE position_action_intents SET expires_at='2000-01-01T00:00:00Z'");
      await reconcileLocalPositionsWithExchange({ dbClient: f.db, exchangeClient: f.client });
      assert.equal((await f.db.execute("SELECT * FROM positions")).rows.length, 0, "Unknown orders cannot expire into generic reconciled positions");
      assert.equal((await f.db.execute("SELECT * FROM position_action_intents")).rows.length, 1);
    }
  }
  f.db.close();
}
for (const scenario of ["backward", "cancel-lost", "write-failed", "malformed", "contradictory"] as const) {
  const f = await fixture();
  await assert.rejects(submitQuantOrder(f.db, f.client, f.id), /response lost/);
  const partial = { id: "entry-1", contract: "BTC_USDT", size: "2", left: "1", filled: "1", status: "open" };
  const empty = { ...partial, left: "2", filled: "0", status: "cancelled" };
  f.set({ remaining: 1, order: partial, fills: [{ ...f.entry, quantity: 1 }] });
  let cancels = 0;
  f.client.cancelOrder = async () => {
    cancels++; f.set({ order: empty });
    if (scenario === "cancel-lost") throw new Error("cancel response lost");
  };
  if (scenario === "write-failed") await f.db.execute("CREATE TRIGGER fail_observation BEFORE INSERT ON quant_order_observations BEGIN SELECT RAISE(ABORT,'observation unavailable'); END");
  if (scenario === "malformed") f.set({ order: { ...empty, filled: false } });
  if (scenario === "contradictory") f.set({ order: { ...partial, filled: "0" } });
  const result = await recoverQuantOrders(f.db, f.client);
  assert.equal(result[0].status, "uncertain", scenario);
  assert.equal(cancels, ["backward", "cancel-lost"].includes(scenario) ? 1 : 0, "Validate and persist before cancellation");
  assert.equal((await f.db.execute("SELECT COUNT(*) AS n FROM trades")).rows[0].n, 0);
  if (scenario === "backward" || scenario === "cancel-lost") {
    const observations = (await f.db.execute("SELECT * FROM quant_order_observations")).rows;
    assert.equal(observations.length, 1); assert.equal(JSON.parse(String(observations[0].payload)).filledSize, 1);
    f.db.close(); f.db = createClient({ url: f.url });
    assert.equal((await recoverQuantOrders(f.db, f.client))[0].status, "uncertain", "Restart cannot forget the earlier partial fill");
    assert.equal(cancels, 1, "Terminal regressed receipt cannot trigger another cancel");
    f.set({ order: { ...partial, status: "cancelled" } });
    assert.equal((await recoverQuantOrders(f.db, f.client))[0].status, "completed");
    assert.equal(Number((await f.db.execute("SELECT quantity FROM positions")).rows[0].quantity), 1);
    assert.equal(f.counters().submits, 1, "Recovery never resubmits");
    assert(await getAccountHalt(f.db), "Consistent recovery does not auto-unlock the account");
  }
  f.db.close();
}
{
  const f = await fixture(); let checks = 0;
  await assert.rejects(submitQuantOrder(f.db, f.client, f.id, () => { if (++checks === 2) throw new Error("scanner stopped after claim"); }), /scanner stopped/);
  assert.equal(checks, 2); assert.equal(f.counters().submits, 0);
  assert.equal((await pendingQuantOrders(f.db)).length, 0);
  assert.equal((await f.db.execute("SELECT status FROM quant_order_intents")).rows[0].status, "aborted");
  f.db.close();
}
{
  const f = await fixture();
  await assert.rejects(submitQuantOrder(f.db, f.client, f.id), /response lost/);
  const close = { execution: "testnet" as const, symbol: "BTC", action: "close" as const,
    request: { contract: "BTC_USDT", size: -2, reduceOnly: true }, context: { position: { position_uid: "known-position" }, emergency: true } };
  await assert.rejects(prepareQuantOrder(f.db, close), /禁止再次委托/);
  await latchAccountHalt(f.db, "account_hard_stop", true);
  const closeId = await prepareQuantOrder(f.db, close);
  await assert.rejects(submitQuantOrder(f.db, f.client, closeId), /response lost/);
  assert.equal(f.counters().submits, 2, "Account hard close still reaches the exchange with a pending order");
  f.db.close();
}
}
if (process.argv.includes("--entry-state")) {
  for (const scenario of ["future-fill", "old-fill", "empty-id", "opening-pnl", "foreign-cost", "foreign-leverage", "duplicate-position", "extra-exposure", "balanced-external-add", "over-budget",
    "preserve-policy", "partial-settled", "closed-settled", "closed-conflict", "closed-close-journal", "position-account-conflict", "trade-side-conflict"]) {
    const f = await fixture(scenario === "over-budget" ? { marginUsdt: 1 } : {});
    await assert.rejects(submitQuantOrder(f.db, f.client, f.id), /response lost/);
    if (["future-fill", "old-fill", "empty-id", "opening-pnl"].includes(scenario)) f.set({ fills: [{ ...f.entry,
      ...(scenario === "future-fill" ? { timestamp: Date.now()+86400000 } : scenario === "old-fill" ? { timestamp: f.entry.timestamp-86400000 } :
        scenario === "empty-id" ? { id: "" } : { realizedPnl: 1 }) }] });
    if (["foreign-cost", "foreign-leverage", "duplicate-position", "extra-exposure"].includes(scenario)) {
      const row = { contract: "BTC_USDT", size: scenario === "extra-exposure" ? "3" : "2", positionSide: "long",
        entryPrice: scenario === "foreign-cost" ? "101" : "100", leverage: scenario === "foreign-leverage" ? "10" : "20" };
      f.client.getPositions = async () => scenario === "duplicate-position" ? [row, { ...row }] : [row];
    }
    if (scenario === "balanced-external-add") f.set({ fills: [f.entry, { ...f.entry, id: "external-add", orderId: "external-add", quantity: 1 },
      { ...f.entry, id: "external-close", orderId: "external-close", side: "sell", quantity: 1 }] });
    if (scenario === "over-budget") await f.db.execute(`CREATE TRIGGER require_exit BEFORE INSERT ON positions
      WHEN NOT EXISTS(SELECT 1 FROM system_config WHERE key='safety:account_halt' AND json_extract(value,'$.closeRequired')=1)
      BEGIN SELECT RAISE(ABORT,'risk exit must precede position'); END`);
    let result = await recoverQuantOrders(f.db, f.client);
    if (["position-account-conflict", "trade-side-conflict"].includes(scenario)) {
      assert.equal(result[0].status, "completed", JSON.stringify(result));
      if (scenario === "position-account-conflict") await f.db.execute("UPDATE positions SET intent_note=json_set(intent_note,'$.multiQuant.environment.id','another-account')");
      else await f.db.execute("UPDATE trades SET side='short' WHERE type='open'");
      const before = (await f.db.execute("SELECT * FROM trades")).rows;
      const positionBefore = (await f.db.execute("SELECT * FROM positions")).rows;
      await f.db.execute({ sql: "UPDATE quant_order_intents SET status='accounting' WHERE client_order_id=?", args: [f.id] });
      result = await recoverQuantOrders(f.db, f.client);
      assert.equal(result[0].status, "uncertain"); assert.match(result[0].reason!, /冲突/);
      assert.deepEqual((await f.db.execute("SELECT * FROM trades")).rows, before);
      assert.deepEqual((await f.db.execute("SELECT * FROM positions")).rows, positionBefore);
      assert.equal(f.counters().submits, 1); f.db.close(); continue;
    }
    const persisted = ["preserve-policy", "partial-settled", "closed-settled", "closed-conflict", "closed-close-journal"].includes(scenario);
    if (persisted) {
      assert.equal(result[0].status, "completed", JSON.stringify(result));
      let position = (await f.db.execute("SELECT * FROM positions")).rows[0];
      const note = JSON.parse(String(position.intent_note)); note.multiQuant.exitPolicy.stopPrice = 99.95; note.lifecycleReview = "retained";
      await f.db.execute({ sql: "UPDATE positions SET stop_loss=99.95,intent_note=? WHERE position_uid=?", args: [JSON.stringify(note), position.position_uid] });
      position = (await f.db.execute("SELECT * FROM positions")).rows[0];
      let closeIntent: string | undefined;
      if (scenario === "closed-close-journal") {
        closeIntent = await prepareQuantOrder(f.db, { execution: "testnet", symbol: "BTC", action: "close", request: { contract: "BTC_USDT", size: -2, reduceOnly: true }, context: { position } });
        await assert.rejects(submitQuantOrder(f.db, f.client, closeIntent), /response lost/);
        f.set({ order: { id: "exit", contract: "BTC_USDT", size: "-2", left: "0", status: "finished" } });
      }
      if (scenario !== "preserve-policy") {
        const remaining = scenario === "partial-settled" ? 1 : 0;
        f.set({ remaining, fills: [f.entry, { ...f.entry, id: "exit", orderId: "exit", side: "sell", quantity: 2-remaining,
          price: 101, fee: 0.05, realizedPnl: 2-remaining, timestamp: f.entry.timestamp+1 }] });
        const settled = await settleOwnedPositionChange({ dbClient: f.db, exchangeClient: f.client, locals: [position], exchangeSize: remaining });
        assert.equal(settled.settled, true, settled.reason);
      }
      if (scenario === "closed-settled") await f.db.execute({ sql: "UPDATE trades SET timestamp=? WHERE type='open'", args: [new Date(f.entry.timestamp+50).toISOString()] });
      const eventBefore = (await f.db.execute("SELECT * FROM quant_events WHERE status IN ('closed','reduced')")).rows;
      const tradesBefore = (await f.db.execute("SELECT * FROM trades ORDER BY id")).rows;
      await f.db.execute("CREATE TRIGGER no_quantity_reset BEFORE UPDATE ON positions WHEN NEW.quantity>OLD.quantity BEGIN SELECT RAISE(ABORT,'quantity reset'); END");
      if (scenario.startsWith("closed-")) await f.db.execute("CREATE TRIGGER no_resurrection BEFORE INSERT ON positions BEGIN SELECT RAISE(ABORT,'closed position resurrected'); END");
      if (scenario === "closed-conflict") await f.db.execute("UPDATE trades SET pnl=42 WHERE type='close'");
      await f.db.execute({ sql: "UPDATE quant_order_intents SET status='accounting' WHERE client_order_id=?", args: [closeIntent || f.id] });
      f.db.close(); f.db = createClient({ url: f.url });
      result = await recoverQuantOrders(f.db, f.client);
      if (scenario === "closed-conflict") {
        assert.equal(result[0].status, "uncertain"); assert.match(result[0].reason!, /原始成交凭据冲突/);
        assert.equal((await f.db.execute("SELECT pnl FROM trades WHERE type='close'")).rows[0].pnl, 42);
      } else {
        assert.equal(result[0].status, "completed", JSON.stringify(result));
        assert.deepEqual((await f.db.execute("SELECT * FROM trades ORDER BY id")).rows, tradesBefore);
      }
      assert.deepEqual((await f.db.execute("SELECT * FROM quant_events WHERE status IN ('closed','reduced')")).rows, eventBefore);
      const rows = (await f.db.execute("SELECT * FROM positions")).rows;
      if (scenario.startsWith("closed-")) assert.equal(rows.length, 0);
      else { assert.equal(rows[0].stop_loss, 99.95); assert.equal(rows[0].intent_note, JSON.stringify(note)); assert.equal(rows[0].quantity, scenario === "partial-settled" ? 1 : 2); }
    } else if (scenario === "over-budget") {
      assert.equal(result[0].status, "completed", JSON.stringify(result)); assert.equal((await getAccountHalt(f.db))?.closeRequired, true);
    } else {
      assert.equal(result[0].status, "uncertain", JSON.stringify(result));
      if (scenario === "balanced-external-add") assert.match(result[0].reason!, /外部增仓/);
      else {
        assert.equal((await f.db.execute("SELECT * FROM positions")).rows.length, 0);
        assert.equal((await f.db.execute("SELECT * FROM trades")).rows.length, 0);
        assert.equal((await f.db.execute("SELECT * FROM quant_exchange_fills")).rows.length, 0);
      }
    }
    assert.equal(f.counters().submits, scenario === "closed-close-journal" ? 2 : 1); f.db.close();
  }
}
console.log("PASS durable request journal, entry proof, risk publication, preserved lifecycle and idempotent recovery");
process.exit(0);
