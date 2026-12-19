/** Current-rate observations may legitimately be zero. Reject absent or partially numeric inputs. */
export function observedFundingRate(raw:unknown):number {
  if (typeof raw !== "number" && (typeof raw !== "string" || !raw.trim())) return NaN;
  const rate = Number(raw);
  return Number.isFinite(rate) ? rate : NaN;
}

import type { FundingRateHistoryRange } from "./exchangeClient";

export type SettledFundingRate = { r: number; t: number; rateType: "Regular" | "Special"; markPrice?: number };
type Exchange = "binance" | "okx" | "gate";
type Parameters = Record<string, string | number>;

function numeric(value: unknown, field: string): number {
  if ((typeof value !== "number" && typeof value !== "string") || String(value).trim() === "" || !Number.isFinite(Number(value)))
    throw new Error(`历史资金费率缺少有效 ${field}`);
  return Number(value);
}

/** Bounded queries return the whole interval or throw; limit is a page size, not a total cap. */
export async function loadSettledFundingRates(exchange: Exchange, symbol: string, range: FundingRateHistoryRange | undefined,
  request: (params: Parameters) => Promise<unknown>): Promise<SettledFundingRate[]> {
  const now = Date.now(), cap = exchange === "okx" ? 100 : 1000, unit = exchange === "gate" ? 1000 : 1;
  const start = range?.startTime, end = range?.endTime ?? now;
  if ((start !== undefined && (!Number.isSafeInteger(start) || start <= 0 || start > end)) ||
      !Number.isSafeInteger(end) || end <= 0 || end >= Number.MAX_SAFE_INTEGER || (range?.limit !== undefined && (!Number.isInteger(range.limit) || range.limit < 1)))
    throw new Error("历史资金费率查询范围无效");
  if (exchange === "okx" && start !== undefined && start < now - 80 * 86400000)
    throw new Error("OKX 历史资金费率超出自动核验的 80 天范围");
  const pageSize = Math.min(cap, range?.limit ?? cap), records = new Map<string, SettledFundingRate>();
  let requests = 0;
  const read = async (from: number | undefined, through: number): Promise<void> => {
    if (++requests > 256) throw new Error("历史资金费率分页超过核验上限，不能返回截断数据");
    let params: Parameters;
    if (exchange === "binance") params = {symbol, limit:pageSize, endTime:through, ...(from === undefined ? {} : {startTime:from})};
    else if (exchange === "okx") {
      // OKX cursors are exclusive: after means older, before means newer.
      params = {instId:symbol, limit:String(pageSize), after:String(through + 1), ...(from === undefined ? {} : {before:String(from - 1)})};
    } else params = from === undefined ? (range?.endTime === undefined ? {limit:pageSize} : {to:Math.floor(through / 1000)})
      : {from:Math.floor(from / 1000), to:Math.floor(through / 1000)};
    const response = await request(params);
    if (!Array.isArray(response)) throw new Error("历史资金费率响应不是列表");
    const rows = response.map((row): SettledFundingRate => {
      if (!row || typeof row !== "object" || (exchange === "binance" && row.symbol !== symbol) || (exchange === "okx" && row.instId !== symbol))
        throw new Error("历史资金费率合约不匹配");
      const time = numeric(exchange === "gate" ? row.t ?? row.time ?? row.timestamp : row.fundingTime, "结算时间") * unit;
      if (!Number.isSafeInteger(time) || time <= 0 || time > now || time > through || (from !== undefined && time < Math.floor(from / unit) * unit))
        throw new Error("历史资金费率结算时间超出查询范围");
      // A forecast must never stand in for OKX's realized settlement rate.
      const rate = numeric(exchange === "okx" ? row.realizedRate : exchange === "binance" ? row.fundingRate : row.r ?? row.funding_rate ?? row.rate, "已结算费率");
      const rateType = exchange === "binance" ? row.rateType ?? "Regular" : "Regular";
      if (!["Regular", "Special"].includes(rateType)) throw new Error("未知历史资金费率类型");
      const point: SettledFundingRate = {r:rate,t:time,rateType};
      if (row.markPrice !== undefined && row.markPrice !== "") {
        point.markPrice = numeric(row.markPrice, "结算标记价格");
        if (point.markPrice <= 0) throw new Error("结算标记价格必须为正数");
      }
      return point;
    });
    const pageKeys = new Set<string>();
    for (const point of rows) {
      const key = `${point.t}:${point.rateType}`;
      if (pageKeys.has(key)) throw new Error("历史资金费率包含重复结算记录");
      pageKeys.add(key);
    }
    const saturated = response.length >= (exchange === "gate" && from !== undefined ? cap : pageSize);
    if (from !== undefined && saturated) {
      const lower = Math.floor(from / unit), upper = Math.floor(through / unit);
      if (lower === upper) throw new Error("单个结算时间的资金费率超出分页上限");
      const midpoint = Math.floor((lower + upper) / 2) * unit;
      await read(from, midpoint + unit - 1); await read(midpoint + unit, through);
      for (const point of rows) {
        if (start !== undefined && point.t < start) continue;
        const saved = records.get(`${point.t}:${point.rateType}`);
        if (!saved || JSON.stringify(saved) !== JSON.stringify(point)) throw new Error("历史资金费率分页期间记录缺失或变化");
      }
      return;
    }
    for (const point of rows) {
      if (start !== undefined && point.t < start) continue; // Gate uses seconds; retain precise requested boundaries.
      const key = `${point.t}:${point.rateType}`, old = records.get(key);
      if (old && JSON.stringify(old) !== JSON.stringify(point)) throw new Error("历史资金费率重复记录内容冲突");
      records.set(key, point);
    }
  };
  await read(start, end);
  const result = [...records.values()].sort((a,b)=>a.t-b.t || a.rateType.localeCompare(b.rateType));
  return start === undefined ? result.slice(-pageSize) : result;
}
