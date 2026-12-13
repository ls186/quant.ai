import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { prepareQuantOrder, submitQuantOrder } from "../../src/quant/orderJournal";
import { confirmQuantOrder } from "../../src/quant/orderConfirmation";

Object.assign(process.env, { EXCHANGE: "binance", BINANCE_API_KEY: "offline", BINANCE_USE_TESTNET: "true" });
async function main() {
  for (const scenario of ["partial-zero", "partial-timeout", "partial-final", "write-failed", "wrong-id", "wrong-contract", "wrong-size", "bad-filled", "zero"] as const) {
    const db = createClient({ url: ":memory:" }); await db.executeMultiple(CREATE_TABLES_SQL);
    const id = await prepareQuantOrder(db, { execution: "testnet", symbol: "BTC", action: "close", request: { contract: "BTC_USDT", size: -2, reduceOnly: true }, context: { position: { position_uid: "fixture" } } });
    let submits = 0, reads = 0;
    await submitQuantOrder(db, { placeOrder: async () => { submits++; return { id: "order" }; } }, id);
    if (scenario === "write-failed") await db.execute("CREATE TRIGGER fail_observation BEFORE INSERT ON quant_order_observations BEGIN SELECT RAISE(ABORT,'disk unavailable'); END");
    const client = { getOrder: async (orderId: string, contract?: string) => {
      assert.equal(orderId, "order"); assert.equal(contract, "BTC_USDT"); reads++;
      if (scenario === "partial-timeout" && reads > 1) throw new Error("connection lost");
      return { id: scenario === "wrong-id" ? "other" : orderId, contract: scenario === "wrong-contract" ? "ETH_USDT" : contract,
        size: scenario === "wrong-size" ? 2 : -2, filled: scenario === "bad-filled" ? " " : scenario === "zero" || (scenario === "partial-zero" && reads > 1) ? 0 : 1,
        status: scenario.startsWith("partial-") && reads === 1 ? "open" : "cancelled", fill_price: "100" };
    } };
    if (scenario === "partial-final" || scenario === "zero") {
      const result = await confirmQuantOrder(db, client, id); assert.equal(result.isTerminal, true);
      assert.equal(result.filledSize, scenario === "zero" ? 0 : 1);
    } else {
      await assert.rejects(() => confirmQuantOrder(db, client, id));
      assert.equal((await db.execute("SELECT status FROM quant_order_intents")).rows[0].status, "uncertain");
      assert.equal(reads, 3);
    }
    const records = (await db.execute("SELECT payload FROM quant_order_observations")).rows.map(row => JSON.parse(String(row.payload)));
    assert.equal(records.length, scenario === "partial-final" ? 2 : scenario.startsWith("partial-") || scenario === "zero" ? 1 : 0);
    assert.equal(submits, 1);
    await assert.rejects(() => submitQuantOrder(db, { placeOrder: async () => { throw new Error("must not run"); } }, id), /禁止重发/);
    db.close();
  }
  console.log("PASS ordinary confirmation retains partial fills, rejects invalid/receding receipts, persists before accounting and never resubmits");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
