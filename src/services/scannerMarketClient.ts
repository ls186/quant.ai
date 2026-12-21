import { parseMarkPrice } from "./markPriceObservation";
import { createExchangeClient } from "./exchangeClient";
import { scannerUsesMainnet } from "./scannerMarketSource";
import { binancePublicGroup,publicWeight,noteExchangeRateLimit,scheduleExchangeRequest } from "./exchangeRateLimiter";
import { loadSettledFundingRates } from "./fundingRateHistory";
import type { FundingRateHistoryRange } from "./exchangeClient";
import { binanceContractInfo } from "./binanceContractInfo";

// Only public GET methods are exposed. No credentials or order methods on this object.
export async function readBinanceMainnet(path: string, params: Record<string, string | number>): Promise<any> {
  const query = new URLSearchParams(Object.entries(params).map(([k,v]) => [k, String(v)]));
  const group=binancePublicGroup(path);
  return scheduleExchangeRequest(group, async () => {
    const response = await fetch(`https://fapi.binance.com${path}?${query}`, { signal: AbortSignal.timeout(10000) });
    if([429,418].includes(response.status))noteExchangeRateLimit(group,"HTTP "+response.status,"binance",response.headers);
    if (!response.ok) throw new Error(`Binance mainnet public HTTP ${response.status}`);
    const data = await response.json();
    if (data && typeof data.code === "number" && data.code < 0) throw new Error(`Binance public error ${data.code}`);
    return data;
  }, "binance",publicWeight(path,params));
}
const symbol = (contract: string) => contract.replace(/_USDT$/, "USDT");
export const binanceMainnetMarketClient = Object.freeze({
  /** One public snapshot for a candidate batch; execution still performs its own fresh metadata read. */
  async getContractInfoReader() {
    const info=await readBinanceMainnet('/fapi/v1/exchangeInfo',{});
    return (contract:string)=>binanceContractInfo(info,contract);
  },
  async getContractInfo(contract: string) {
    return binanceContractInfo(await readBinanceMainnet("/fapi/v1/exchangeInfo", {}), contract);
  },
  async getFundingRateHistory(contract: string, range?: FundingRateHistoryRange) {
    return loadSettledFundingRates("binance", symbol(contract), range, params => readBinanceMainnet("/fapi/v1/fundingRate", params));
  },
  async getFuturesCandles(contract: string, interval: string, limit = 100, _retries?: number, range?: { endTime?: number }) {
    const rows = await readBinanceMainnet("/fapi/v1/klines", { symbol: symbol(contract), interval, limit,
      ...(range?.endTime === undefined ? {} : { endTime: range.endTime }) });
    if (!Array.isArray(rows)) throw new Error("Invalid Binance candle response");
    return rows.map((c: any[]) => ({ t: Number(c[0])/1000, o: c[1], h: c[2], l: c[3], c: c[4], v: c[5], sum: c[7] }));
  },
  async getFuturesMarkPrice(contract: string) {
    const began=Date.now();
    const row=await readBinanceMainnet("/fapi/v1/premiumIndex",{symbol:symbol(contract)});
    return parseMarkPrice("binance","live",contract,row,began);
  },
  async getFuturesTicker(contract: string) {
    const row = await readBinanceMainnet("/fapi/v1/ticker/24hr", { symbol: symbol(contract) });
    return { last: String(row.lastPrice), volume: String(row.quoteVolume), changePercentage: String(row.priceChangePercent) };
  },
  async getOrderBook(contract: string, depth = 20) {
    const limit = [5,10,20,50,100,500,1000].find(n => n >= depth) || 1000;
    const row = await readBinanceMainnet("/fapi/v1/depth", { symbol: symbol(contract), limit });
    if (!Array.isArray(row.bids) || !Array.isArray(row.asks)) throw new Error("Invalid Binance book response");
    return { exchangeTimestamp: Number(row.T) || null,
      bids: row.bids.map((b: any[]) => ({p:b[0],s:b[1]})), asks: row.asks.map((a: any[]) => ({p:a[0],s:a[1]})) };
  },
  async getFundingRate(contract: string) {
    const row = await readBinanceMainnet("/fapi/v1/premiumIndex", {symbol:symbol(contract)});
    return { r: String(row.lastFundingRate), t: Number(row.nextFundingTime)/1000 };
  },
  async getOpenInterest(contract: string) {
    const row = await readBinanceMainnet("/fapi/v1/openInterest", {symbol:symbol(contract)});
    return {openInterest:Number(row.openInterest), timestamp:Number(row.time)};
  },
});
export function createScannerMarketClient() {
  return scannerUsesMainnet() ? binanceMainnetMarketClient : createExchangeClient();
}
