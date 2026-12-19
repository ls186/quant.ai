import assert from "node:assert/strict";
import { GateClient } from "../../src/services/gateClient";
import { gatePrivateRestBaseUrl, gatePublicWsUrl } from "../../src/services/gateEndpointConfig";
import { parseGateSignedJson, encodeGateClientOrderId, decodeGateClientOrderId } from "../../src/services/gateSignedJson";
import { parseGateUserDataPayload } from "../../src/services/gateUserDataStream";
import { OrderNotSubmittedError } from "../../src/services/orderSubmissionError";
import { publicPriceSource } from "../../src/services/marketPriceSource";
import { isLogicalPositionProfileEnabled, assertExchangeSupportsLogicalProfiles } from "../../src/utils/positionProfiles";

async function main() {
  const gate = new GateClient("k", "s", true);
  assert.equal(gate.capabilities.exchange, "gate");
  assert.equal(gate.capabilities.quantityUnit, "contracts");
  assert.equal(gate.capabilities.supportsHedgeCrossMode, true);
  assert.equal(gate.capabilities.supportsPostOnly, true);
  assert.equal(gate.capabilities.supportsNativeStop, true);
  assert.equal(gate.capabilities.supportsNativeTakeProfit, true);
  assert.equal(gate.capabilities.supportsUserDataStream, true);

  // 1. Multi-cycle logical position profiles unlocked for Gate
  assert.equal(isLogicalPositionProfileEnabled("gate"), true);
  assert.doesNotThrow(() => assertExchangeSupportsLogicalProfiles("gate"));

  // 2. Endpoint whitelist & price source verification
  assert.equal(gatePrivateRestBaseUrl(false, {}), "https://api.gateio.ws");
  assert.equal(gatePrivateRestBaseUrl(true, {}), "https://api-testnet.gateapi.io");
  assert.throws(() => gatePrivateRestBaseUrl(false, { GATE_BASE_URL: "https://api-testnet.gateapi.io" }), /Untrusted/);
  assert.throws(() => gatePrivateRestBaseUrl(true, { GATE_BASE_URL: "https://evil.example.com" }), /Untrusted/);
  assert.equal(gatePublicWsUrl(false, {}), "wss://fx-ws.gateio.ws/v4/ws/usdt");
  assert.equal(gatePublicWsUrl(true, {}), "wss://ws-testnet.gate.com/v4/ws/futures/usdt");
  assert.deepEqual(publicPriceSource("https://api.gateio.ws/api/v4/futures/usdt/tickers"), {
    exchange: "gate",
    environment: "live",
    market: "linear_perpetual",
  });
  assert.deepEqual(publicPriceSource("wss://ws-testnet.gate.com/v4/ws/futures/usdt"), {
    exchange: "gate",
    environment: "testnet",
    market: "linear_perpetual",
  });

  // 3. int64 JSON ID preservation (no BigInt crash, no precision loss) & t- prefix codec
  const hugeIdJson = `{"id":9223372036854775807,"order_id":9223372036854775806,"price":"2000.5"}`;
  const parsed = parseGateSignedJson(hugeIdJson);
  assert.equal(parsed.id, "9223372036854775807");
  assert.equal(parsed.order_id, "9223372036854775806");
  assert.doesNotThrow(() => JSON.stringify(parsed));

  assert.equal(encodeGateClientOrderId("q1234567890abcdef12345678"), "t-q1234567890abcdef12345678");
  assert.equal(encodeGateClientOrderId("t-abc123"), "t-abc123", "Must not double-prefix t-t-");
  assert.equal(decodeGateClientOrderId("t-q123456"), "q123456");
  assert.equal(decodeGateClientOrderId("web"), "");
  assert.throws(() => encodeGateClientOrderId("a".repeat(27)), /28/);

  // 4. Mocked GateClient P0/P1 invariants
  let lastOrderBody: any = null;
  let lastLeverageQuery: any = null;
  let currentCrossLev = "10";
  let lastPriceOrderBody: any = null;
  (gate as any).request = async (method: string, path: string, query?: any, body?: any) => {
    if (path === "/futures/usdt/accounts") {
      return { currency: "USDT", total: "1000", available: "850", position_margin: "100", order_margin: "50", unrealised_pnl: "12.5", in_dual_mode: true };
    }
    if (path.startsWith("/futures/usdt/dual_comp/positions/ETH_USDT/leverage") && method === "POST") {
      lastLeverageQuery = query;
      currentCrossLev = String(query.cross_leverage_limit);
      return [{ contract: "ETH_USDT", leverage: "0", cross_leverage_limit: currentCrossLev }];
    }
    if (path === "/futures/usdt/dual_comp/positions/ETH_USDT" && method === "GET") {
      return [{ contract: "ETH_USDT", mode: "dual_long", leverage: "0", cross_leverage_limit: currentCrossLev, risk_limit: "50000" }];
    }
    if (path === "/futures/usdt/contracts/ETH_USDT") {
      return { name: "ETH_USDT", enable_decimal: true, order_size_min: 1, order_size_max: 100000, quanto_multiplier: "0.01", order_price_round: "0.05", leverage_max: "100", in_delisting: false };
    }
    if (path === "/futures/usdt/contracts") {
      return [{ name: "ETH_USDT", enable_decimal: true, order_size_min: 1, order_size_max: 100000, quanto_multiplier: "0.01", order_price_round: "0.05", in_delisting: false }];
    }
    if (path === "/futures/usdt/positions" && method === "GET") {
      return [
        { contract: "ETH_USDT", size: "-5", mode: "dual_short", leverage: "0", cross_leverage_limit: "8", entry_price: "2100", mark_price: "2080", liq_price: "2400", unrealised_pnl: "1", margin: "13.1" },
      ];
    }
    if (path === "/futures/usdt/orders" && method === "POST") {
      lastOrderBody = body;
      return { id: "90071992547409931", contract: "ETH_USDT", size: body.size, left: body.size, price: body.price, tif: body.tif, status: "open", text: body.text || "" };
    }
    if (path === "/futures/usdt/price_orders" && method === "POST") {
      lastPriceOrderBody = body;
      return { id_string: "po-101" };
    }
    if (path === "/futures/usdt/price_orders" && method === "GET") {
      if (query?.status === "open") {
        return [
          {
            id_string: "po-sl-1",
            status: "open",
            order_type: "close-long-position",
            create_time: Math.floor(Date.now() / 1000),
            initial: { contract: "ETH_USDT", size: 0, price: "0", tif: "ioc", reduce_only: true, auto_size: "close_long", text: "t-p123456" },
            trigger: { strategy_type: 0, price_type: 1, price: "1900", rule: 2, expiration: 2592000 },
          },
          {
            id_string: "po-tp-1",
            status: "open",
            order_type: "close-long-position",
            create_time: Math.floor(Date.now() / 1000),
            initial: { contract: "ETH_USDT", size: 0, price: "0", tif: "ioc", reduce_only: true, auto_size: "close_long", text: "t-tpETH12345" },
            trigger: { strategy_type: 0, price_type: 1, price: "2300", rule: 1, expiration: 2592000 },
          },
        ];
      }
      return [];
    }
    if (path === "/futures/usdt/position_close") {
      return [{ contract: "ETH_USDT", side: "long", max_size: 10, long_price: "2000", short_price: "2050", pnl: "5", pnl_fee: "-0.2", pnl_fund: "0.1", time: 1700000000 }];
    }
    if (path === "/futures/usdt/fee") {
      return { ETH_USDT: { maker_fee: "0.00015", taker_fee: "0.00045" } };
    }
    if (path === "/futures/usdt/contract_stats") {
      return [{ time: 1700000000, open_interest: 2000, lsr_account: 1.25, top_lsr_size: 1.5, lsr_taker: 1.1 }];
    }
    if (path === "/futures/usdt/risk_limit_tiers") {
      return [{ leverage_max: "100", risk_limit: "50000" }, { leverage_max: "50", risk_limit: "200000" }];
    }
    if (path === "/futures/usdt/tickers") {
      return [{ contract: "ETH_USDT", last: "2050", change_percentage: "2.5", volume_24h_quote: "1000000", highest_bid: "2049.9", lowest_ask: "2050.1" }];
    }
    return [];
  };

  // 4a. getPositions maps cross leverage="0" -> cross_leverage_limit and dual_short -> SHORT
  const positions = await gate.getPositions(1, { forceRefresh: true });
  assert.equal(positions.length, 1);
  assert.equal(positions[0].leverage, "8", "Cross leverage=0 must map to cross_leverage_limit");
  assert.equal(positions[0].positionSide, "SHORT");
  assert.equal(positions[0].liqPrice, "2400");

  // 4b. setLeverage uses leverage=0 + cross_leverage_limit=N (never switches to isolated!)
  const levRes = await gate.setLeverage("ETH_USDT", 5);
  assert.equal(lastLeverageQuery.leverage, "0");
  assert.equal(lastLeverageQuery.cross_leverage_limit, "5");
  assert.equal(levRes.leverage, "5");

  // 4c. placeOrder maps tif=gtx -> poc, encodes t- text, verifies expectedLeverage
  const ord = await gate.placeOrder({ contract: "ETH_USDT", size: 3, price: 2000.03, tif: "gtx", expectedLeverage: 5, clientOrderId: "q1234567890abcdef12345678" });
  assert.equal(lastOrderBody.tif, "poc", "Gate must map tif=gtx to poc");
  assert.equal(lastOrderBody.price, "2000", "Buy price must align down to 0.05 tick");
  assert.equal(lastOrderBody.text, "t-q1234567890abcdef12345678");
  assert.equal(ord.clientOrderId, "q1234567890abcdef12345678");
  assert.equal(ord.tif, "GTX");

  // Mismatched leverage throws OrderNotSubmittedError
  await assert.rejects(
    () => gate.placeOrder({ contract: "ETH_USDT", size: 3, price: 2000, tif: "gtx", expectedLeverage: 20 }),
    (err: any) => err instanceof OrderNotSubmittedError,
  );

  // 4d. withOrderPreparation
  const prepOrd = await gate.withOrderPreparation(
    { contract: "ETH_USDT", size: 3, price: 2000, tif: "gtx", expectedLeverage: 5 },
    () => gate.placeOrder({ contract: "ETH_USDT", size: 3, price: 2000, tif: "gtx", expectedLeverage: 5 }),
  );
  assert.equal(prepOrd.id, "90071992547409931");

  // 4e. Native stop & native TP full lifecycle + getOpenConditionalOrders (unblocks halt clearing)
  const slId = await gate.placeProtectiveStop("ETH_USDT", "long", 1900.03, "p123456");
  assert.equal(slId, "po-101");
  assert.equal(lastPriceOrderBody.initial.text, "t-p123456");
  assert.equal(lastPriceOrderBody.trigger.rule, 2);
  assert.equal(lastPriceOrderBody.trigger.price, "1900");

  const foundSl = await gate.findProtectiveStop("ETH_USDT", "long");
  assert.equal(foundSl?.id, "po-sl-1");
  const foundSlByClient = await gate.getProtectiveStopByClientId("ETH_USDT", "p123456");
  assert.equal(foundSlByClient?.id, "po-sl-1");

  const foundTp = await gate.findNativeTakeProfit("ETH_USDT", "long");
  assert.equal(foundTp?.id, "po-tp-1");
  assert.equal(foundTp?.triggerPrice, 2300);
  const openConds = await gate.getOpenConditionalOrders("ETH_USDT");
  assert.equal(openConds.length, 2);

  // 4f. getPositionHistory uses position_close, getFeeRates/OI/Rubik/WhitelistTickers work
  const posHist = await gate.getPositionHistory("ETH_USDT");
  assert.equal(posHist.length, 1);
  assert.equal(posHist[0].pnl, "5");
  const fee = await gate.getFeeRates("ETH_USDT");
  assert.equal(fee.maker, 0.00015);
  assert.equal(fee.taker, 0.00045);
  const oi = await gate.getOpenInterest("ETH_USDT");
  assert.equal(oi.openInterest, 20); // 2000 * 0.01
  const lsr = await gate.getLongShortAccountRatio("ETH");
  assert.equal(lsr[0].ratio, 1.25);
  const tickers = await gate.getWhitelistRankingTickers(false);
  assert.equal(tickers[0].symbol, "ETHUSDT");
  assert.equal(tickers[0].lastPrice, "2050");

  // 5. Gate private user stream parser
  const gateSig = parseGateUserDataPayload({
    channel: "futures.autoorders",
    event: "update",
    result: [{ initial: { contract: "ETH_USDT" } }],
  });
  assert.equal(gateSig.relevant, true);
  assert.deepEqual(gateSig.symbols, ["ETHUSDT"]);

  console.log("PASS gateAdapterParity.test.ts: all Gate P0/P1/P2 parity invariants verified");
}

main().then(() => process.exit(0)).catch((err) => {
  console.error(err);
  process.exit(1);
});
