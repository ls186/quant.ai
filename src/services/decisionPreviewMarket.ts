import { BinanceClient } from "./binanceClient";
import { OkxClient } from "./okxClient";
import { GateClient } from "./gateClient";

/** Dedicated REST reader: no credentials, shared execution client, WS subscriptions or order capabilities. */
export function createDecisionPreviewMarket(source: string) {
  const match = /^(binance|okx|gate):(testnet|live)$/.exec(source);
  if (!match) throw new Error("预演行情来源无效");
  const testnet = match[2] === "testnet";
  const client = match[1] === "binance" ? new BinanceClient("", "", testnet, false) :
    match[1] === "okx" ? new OkxClient("", "", "", testnet, false) : new GateClient("", "", testnet);
  // Reuse existing public response normalization; keep each observer/cache local to this preview.
  return Object.freeze({
    getFuturesCandles: client.getFuturesCandles.bind(client),
    getContractInfo: client.getContractInfo.bind(client),
    getOrderBook: client.getOrderBook.bind(client),
  });
}
