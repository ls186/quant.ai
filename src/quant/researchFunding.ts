import type { SettledFundingRate } from "../services/fundingRateHistory";

export const RESEARCH_FUNDING_MAX_GAP = 8 * 3600000 + 120000;
export interface ResearchFunding {
  protocol: 1; source: string; contract: string; from: number; through: number; events: SettledFundingRate[];
}

/** A deliberately bounded research policy: long gaps require better history, never zero-cost imputation. */
export function validateResearchFunding(value: ResearchFunding, from: number, through: number): ResearchFunding {
  if (!value || value.protocol !== 1 || !/^(binance|okx|gate):(live|testnet)$/.test(value.source) || !/^[A-Z0-9]+_USDT$/.test(value.contract) ||
      value.from !== from || value.through !== through || !Array.isArray(value.events) || !value.events.length || value.events.length > 20000)
    throw new Error("研究缺少覆盖完整窗口的历史资金费结算数据");
  const events = value.events.map(e => {
    if (!e || !Number.isSafeInteger(e.t) || e.t < from - RESEARCH_FUNDING_MAX_GAP || e.t > through || !Number.isFinite(e.r) ||
        !["Regular", "Special"].includes(e.rateType) || (e.markPrice !== undefined && (!Number.isFinite(e.markPrice) || e.markPrice <= 0)))
      throw new Error("研究资金费结算字段、时间或标记价格无效");
    return {t:e.t,r:e.r,rateType:e.rateType,...(e.markPrice === undefined ? {} : {markPrice:e.markPrice})};
  }).sort((a,b)=>a.t-b.t || a.rateType.localeCompare(b.rateType));
  if (new Set(events.map(e=>`${e.t}:${e.rateType}`)).size !== events.length) throw new Error("研究资金费结算记录重复");
  const regular = events.filter(e=>e.rateType === "Regular");
  if (!regular.length || regular[0].t > from || through - regular.at(-1)!.t > RESEARCH_FUNDING_MAX_GAP ||
      regular.some((e,i)=>i>0 && e.t-regular[i-1].t > RESEARCH_FUNDING_MAX_GAP))
    throw new Error("研究资金费历史存在未覆盖时段或超过八小时的结算缺口");
  return {protocol:1,source:value.source,contract:value.contract,from,through,events};
}

/** Positive cash flow is income. OHLC ambiguity may increase cost, but never invent income. */
export function researchFundingCash(event: SettledFundingRate, side: "long" | "short", quantity: number,
  bar: {high:number;low:number}, ambiguous: boolean, costFactor: number) {
  const rate = (side === "long" ? -1 : 1) * event.r;
  const price = event.markPrice ?? (rate < 0 ? bar.high : bar.low);
  const raw = rate * quantity * price;
  const cash = raw < 0 ? raw * costFactor : ambiguous ? 0 : raw / costFactor;
  if (!Number.isFinite(cash)) throw new Error("研究资金费计算溢出");
  return {cash,price,estimated:event.markPrice === undefined,ambiguous};
}

export async function loadResearchFunding(symbol: string, from: number, through: number): Promise<ResearchFunding> {
  const {createScannerMarketClient} = await import("../services/scannerMarketClient");
  const {scannerUsesMainnet} = await import("../services/scannerMarketSource");
  const {quantEnvironment} = await import("./environment");
  const environment = quantEnvironment(), source = `${environment.exchange}:${scannerUsesMainnet() ? "live" : environment.network}`;
  const rows = await createScannerMarketClient().getFundingRateHistory(`${symbol}_USDT`, {startTime:from-RESEARCH_FUNDING_MAX_GAP,endTime:through,limit:1000});
  return validateResearchFunding({protocol:1,source,contract:`${symbol}_USDT`,from,through,events:rows as SettledFundingRate[]},from,through);
}
