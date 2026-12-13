import { scannerUsesMainnet } from "./scannerMarketSource";
import { binanceMainnetMarketClient } from "./scannerMarketClient";
import type { IExchangeClient } from "./exchangeClient";
import { bookImbalance } from "../quant/microstructure";
import { entryDeviationLimit } from "../quant/entryGuard";

type ExecutionBook = {
  bids: { p: number | string; s: number | string }[];
  asks: { p: number | string; s: number | string }[];
  exchangeTimestamp?: number | null;
};
type ExecutionLimits = { maxDeviationBps: number; maxFavorableDeviationBps?: number; maxSpreadBps: number; minDepthUsdt: number };
type ExecutionBookAssessment = {
  allowed: boolean; reasonCode: string; reference?: number; executable?: number; deviationBps?: number;
  spreadBps?: number; depthUsdt?: number; maxDeviationBps?: number;
};

/** Replace each snapshot; never add depth from different observations together. */
export async function readEntryLiquidity(
  readBook: (depth: number) => Promise<ExecutionBook>, reference: number,
  side: "long" | "short", limits: ExecutionLimits, multiplier = 1,
) {
  if (!Number.isFinite(multiplier) || multiplier <= 0) throw new Error("执行盘口合约乘数无效");
  for (const requestedDepth of [20, 100, 500]) {
    const requestedAt = Date.now();
    const raw = await readBook(requestedDepth);
    const receivedAt = Date.now();
    if (!Array.isArray(raw?.bids) || !Array.isArray(raw?.asks)) throw new Error("执行盘口格式无效");
    const normalize = (rows: ExecutionBook["bids"]) => rows.map(r => ({ p: Number(r?.p), s: Number(r?.s) * multiplier }));
    const book = { bids: normalize(raw.bids), asks: normalize(raw.asks) };
    const result = evaluateScannerExecutionBook(reference, book, side, limits);
    const bid = book.bids[0]?.p, ask = book.asks[0]?.p, mid = (bid + ask) / 2;
    const levels = side === "long" ? book.asks : book.bids;
    const last = levels.at(-1)?.p;
    const windowEdgeReached = Number.isFinite(last) && Math.abs(last! / mid - 1) >= 0.001;
    const sampling = { requestedDepth, levels: levels.length, windowEdgeReached };
    // Extra reads can only resolve insufficient depth; price/data failures stay blocked.
    if (result.reasonCode !== "scanner_execution_depth" || windowEdgeReached || levels.length < requestedDepth || requestedDepth === 500) {
      const exchangeTimestamp = typeof raw.exchangeTimestamp === "number" &&
        Number.isSafeInteger(raw.exchangeTimestamp) && raw.exchangeTimestamp > 0 ? raw.exchangeTimestamp : null;
      return { ...result, bid, ask, sampling, imbalance: bookImbalance(book), quoteTiming: { requestedAt, receivedAt, exchangeTimestamp } };
    }
  }
  throw new Error("执行盘口读取未完成");
}

export function evaluateScannerExecutionBook(reference: number, book: { bids: any[]; asks: any[] }, side: "long" | "short", limits: ExecutionLimits): ExecutionBookAssessment {
  const bid = Number(book.bids?.[0]?.p), ask = Number(book.asks?.[0]?.p);
  if (![reference,bid,ask,...Object.values(limits)].every(v => Number.isFinite(v) && v > 0) || ask <= bid) return {allowed:false, reasonCode:"scanner_execution_data_invalid"};
  const mid=(bid+ask)/2;
  const executable=side === "long" ? ask : bid;
  const deviationBps=Math.abs(executable/reference-1)*10000;
  const spreadBps=(ask-bid)/mid*10000;
  // Require depth on the side actually consumed by the order.
  const levels=side === "long" ? book.asks : book.bids;
  if (levels.some(l => !Number.isFinite(Number(l.p)) || !Number.isFinite(Number(l.s)) || Number(l.p)<=0 || Number(l.s)<0)) return {allowed:false,reasonCode:"scanner_execution_data_invalid"};
  const depthUsdt=levels.filter(l => Math.abs(Number(l.p)/mid-1)<=0.001).reduce((s,l)=>s+Number(l.p)*Number(l.s),0);
  const maxDeviationBps = entryDeviationLimit(reference, executable, side, limits);
  const reasonCode=deviationBps>maxDeviationBps ? "scanner_execution_price_gap" : spreadBps>limits.maxSpreadBps ? "scanner_execution_spread" : depthUsdt<limits.minDepthUsdt ? "scanner_execution_depth" : "scanner_execution_ready";
  return {allowed:reasonCode === "scanner_execution_ready", reasonCode, reference, executable, deviationBps, spreadBps, depthUsdt,
    ...(limits.maxFavorableDeviationBps !== undefined && {maxDeviationBps})};
}
export async function checkScannerExecutionMarket(client: IExchangeClient, contract:string, side:"long"|"short") {
  if (!scannerUsesMainnet()) return {allowed:true,reasonCode:"scanner_execution_same_source"};
  const ticker=await binanceMainnetMarketClient.getFuturesTicker(contract);
  return readEntryLiquidity(depth=>client.getOrderBook(contract,depth),Number(ticker.last),side,{
    maxDeviationBps:Number(process.env.SCANNER_EXECUTION_MAX_PRICE_DEVIATION_BPS ?? 20),
    maxSpreadBps:Number(process.env.SCANNER_EXECUTION_MAX_SPREAD_BPS ?? 3),
    minDepthUsdt:Number(process.env.SCANNER_EXECUTION_MIN_DEPTH_USDT ?? 100000),
  });
}
