import assert from "node:assert/strict";
import { normalizeExchangeOpenOrders } from "../../src/utils/openOrdersFormat";

const orders = normalizeExchangeOpenOrders(
  [
    {
      id: "331027666",
      contract: "TRB_USDT",
      size: "-222",
      filled: "0",
      price: "11.257",
      tif: "GTX",
      order_type: "limit",
      positionSide: "BOTH",
      clientOrderId: "pf0b9944aa9aebcd07b8a5c83bbf68",
      is_reduce_only: false,
      create_time: 1797924011,
    },
    {
      id: "551027999",
      contract: "COIN_USDT",
      size: "0.25",
      filled: "0",
      price: "95.5",
      tif: "GTX",
      order_type: "limit",
      positionSide: "BOTH",
      clientOrderId: "eqr123456",
      is_reduce_only: false,
      create_time: 1797924020,
    },
  ],
  [
    {
      clientOrderId: "pf0b9944aa9aebcd07b8a5c83bbf68",
      orderId: "331027666",
      restingOrderId: "pf0b9944aa9aebcd07b8a5c83bbf68",
      tif: "GTX",
      source: "llm_resting",
      strategy: "portfolio_gtx",
      owner: "portfolio",
      leverage: 2,
      stopLoss: 11.448,
      expiresAt: "2026-12-22T08:50:04.256Z",
    },
    {
      clientOrderId: "eqr123456",
      orderId: "551027999",
      restingOrderId: "eqr123456",
      tif: "GTX",
      source: "us_equity_resting",
      strategy: "us_equity_gtx",
      leverage: 3,
      stopLoss: 92.1,
      expiresAt: "2026-12-22T09:50:00.000Z",
    },
  ],
);

assert.equal(orders.length, 2);
const trb = orders.find((o) => o.symbol === "TRB");
assert(trb, "TRB order should exist");
assert.equal(trb.source, "llm_resting");
assert.equal(trb.strategy, "portfolio_gtx");
assert.equal(trb.owner, "portfolio");
assert.equal(trb.leverage, 2);
assert.equal(trb.restingOrderId, "pf0b9944aa9aebcd07b8a5c83bbf68");
assert.equal(trb.stopLoss, 11.448);
assert.equal(trb.side, "short");

const coin = orders.find((o) => o.symbol === "COIN");
assert(coin, "COIN order should exist");
assert.equal(coin.source, "us_equity_resting");
assert.equal(coin.leverage, 3);
assert.equal(coin.restingOrderId, "eqr123456");

console.log("PASS openOrdersFormat preserves owner/strategy/leverage/restingOrderId metadata");
