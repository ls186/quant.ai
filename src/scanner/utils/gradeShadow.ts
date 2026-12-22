import type { MarketData } from "../types";
import type { OrderBookLevel, OrderBookStats } from "../filters/orderBookStats";
import type { ScannerEntry } from "./scannerEntry";
import { getMarketCapFactor, getSymbolTier } from "./symbolTier";

export const gradeGate = "g3_grade_shadow_v1";
type Book = { bids: OrderBookLevel[]; asks: OrderBookLevel[]; multiplier: number; at: number };
// Keep raw levels local to the filter invocation. Never serialize them into signals or replay inputs.
const books = new WeakMap<OrderBookStats, Book>();
const observed = new WeakMap<MarketData, Book>();
export function rememberLevels(stats: OrderBookStats, bids: OrderBookLevel[], asks: OrderBookLevel[], multiplier: number) {
  if (stats.observedAt && multiplier > 0) books.set(stats,{bids,asks,multiplier,at:stats.observedAt});
}
export function associateBook(data: MarketData, stats: OrderBookStats) {
  const book = books.get(stats);
  if (book && book.at >= (observed.get(data)?.at ?? 0)) observed.set(data,book);
}

function sweep(levels: OrderBookLevel[], sign: number, mid: number, multiplier: number, notional: number) {
  let depth = 0, units = 0, left = notional, previous = levels[0].price;
  for (const {price,size} of levels) {
    if (!(price>0 && size>0 && Number.isFinite(price*size*multiplier)) || sign*(price-previous)<0) return;
    previous = price;
    const quote = price * size * multiplier;
    if (Math.abs(price-mid) <= mid*0.001) depth += quote;
    const fill = Math.min(left,quote);
    units += fill/price;
    left -= fill;
  }
  return {depth, slip:left>1e-8 ? null : Math.max(0,sign*(notional/units/levels[0].price-1)*10000)};
}

export function tradingQuality(data: MarketData, at: number, notional: number, book = observed.get(data)) {
  const fresh = (stamp?:number) => stamp != null && stamp <= at && at-stamp <= 60000;
  const source = data.quoteVolume24hSource;
  const turnover = fresh(data.quoteVolume24hAt) && source && !source.includes("estimate") &&
    Number.isFinite(data.quoteVolume24h) && data.quoteVolume24h! >= 0 ? data.quoteVolume24h! : null;
  const base = { turnover, turnoverSource:source, turnoverAt:data.quoteVolume24hAt, notional, bookAt:book?.at };
  const missing = { ...base, status:"unknown" as const };
  if (!book || !fresh(book.at) || !(book.multiplier>0 && notional>0 && Number.isFinite(notional))) return missing;
  const bid = book.bids[0]?.price, ask = book.asks[0]?.price;
  if (!(bid>0 && ask>=bid)) return missing;
  const mid = (ask+bid)/2;
  const buy = sweep(book.asks,1,mid,book.multiplier,notional);
  const sell = sweep(book.bids,-1,mid,book.multiplier,notional);
  if (!buy || !sell) return missing;
  const spreadBps = (ask-bid)/mid*10000;
  const depth = Math.min(buy.depth,sell.depth);
  const slipBps = buy.slip===null || sell.slip===null ? null : Math.max(buy.slip,sell.slip);
  const status = turnover===null ? "unknown" : turnover < 10000000 || depth < 25000 ||
    spreadBps > 2 || slipBps===null || slipBps > 2 ? "thin" : "liquid";
  return {...base,status,spreadBps,depth,slipBps};
}

export function gradeShadow(data:MarketData, at:number, entry:ScannerEntry, notional=100) {
  const score = entry.evidenceScore;
  if (!entry.direction || score===null || !Number.isFinite(score) || !entry.independentFamilies) return;
  const grade = score>=90 && !entry.capS ? "S" : score>=80 ? "A" : score>=70 ? "B" : "C";
  return {version:gradeGate, score, grade, direction:entry.direction, families:entry.independentFamilies,
    atrBlocked:entry.blocked, extensionAtr:entry.extensionAtr, tier:getSymbolTier(data.symbol),
    factor:getMarketCapFactor(data.symbol), quality:tradingQuality(data,at,notional)};
}
