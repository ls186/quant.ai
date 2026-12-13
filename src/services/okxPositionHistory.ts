import { exchangeDecimal } from "../utils/exchangeDecimal";
import { exchangeIdentifier } from "../utils/exchangeIdentifier";
import type { ExecutionFillRange } from "./executionFills";

/** Exchange-position observations, not local strategy allocations or additive trade records. */
export interface OkxPositionStatement {
  contract: string;
  positionId: string;
  positionSide: "net" | "long" | "short";
  direction: "long" | "short";
  marginMode: "cross" | "isolated";
  currency: "USDT";
  createdAt: number;
  updatedAt: number;
  closeType: "1" | "2" | "3" | "4" | "5" | "6";
  fullyClosed: boolean;
  openMaxQuantity: number;
  closedQuantity: number;
  openAveragePrice: number;
  closeAveragePrice: number;
  grossPnl: number;
  tradingFee: number;
  fundingFee: number;
  liquidationPenalty: number;
  settledPnl: number;
  realizedPnl: number;
}

function decimal(value: unknown, field: string): number {
  return exchangeDecimal(value, `OKX 仓位历史 ${field}`);
}

function timestamp(value: unknown, field: string): number {
  const number = decimal(value, field);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`OKX 仓位历史 ${field} 时间无效`);
  return number;
}

function normalize(row: any): OkxPositionStatement {
  if (!row || row.instType !== "SWAP" || typeof row.instId !== "string" ||
      !/^[A-Z0-9]+-USDT-SWAP$/.test(row.instId) || row.ccy !== "USDT")
    throw new Error("仓位费用核验仅支持 USDT 永续合约");
  if (!["net", "long", "short"].includes(row.posSide) || !["long", "short"].includes(row.direction) ||
      (row.posSide !== "net" && row.posSide !== row.direction) || !["cross", "isolated"].includes(row.mgnMode) ||
      !["1", "2", "3", "4", "5", "6"].includes(row.type))
    throw new Error("OKX 仓位历史方向、保证金模式或平仓类型无效");
  const positionId = exchangeIdentifier(row.posId);
  if (!/^\d+$/.test(positionId)) throw new Error("OKX 仓位编号无效");
  const createdAt = timestamp(row.cTime, "cTime"), updatedAt = timestamp(row.uTime, "uTime");
  if (updatedAt < createdAt) throw new Error("OKX 仓位历史更新时间早于创建时间");
  const openMaxQuantity = decimal(row.openMaxPos, "openMaxPos");
  // closePos is not a positions-history response field. Net-mode shorts use direction.
  const closedQuantity = decimal(row.closeTotalPos, "closeTotalPos");
  const openAveragePrice = decimal(row.openAvgPx, "openAvgPx"), closeAveragePrice = decimal(row.closeAvgPx, "closeAvgPx");
  if ([openMaxQuantity, closedQuantity, openAveragePrice, closeAveragePrice].some(value => value <= 0))
    throw new Error("OKX 仓位历史成交数量或均价无效");
  const grossPnl = decimal(row.pnl, "pnl"), tradingFee = decimal(row.fee, "fee");
  const fundingFee = decimal(row.fundingFee, "fundingFee"), liquidationPenalty = decimal(row.liqPenalty, "liqPenalty");
  // settledPnl only applies to dated futures; blank/absent is inapplicable for SWAP.
  const settledPnl = row.settledPnl === "" || row.settledPnl == null ? 0 : decimal(row.settledPnl, "settledPnl");
  const realizedPnl = decimal(row.realizedPnl, "realizedPnl");
  const expected = grossPnl + tradingFee + fundingFee + liquidationPenalty + settledPnl;
  const tolerance = Math.max(1e-8, 16 * Number.EPSILON *
    (Math.abs(grossPnl) + Math.abs(tradingFee) + Math.abs(fundingFee) + Math.abs(liquidationPenalty) + Math.abs(settledPnl)));
  if (!Number.isFinite(expected) || !Number.isFinite(tolerance) || Math.abs(realizedPnl - expected) > tolerance)
    throw new Error("OKX 仓位净盈亏与手续费、资金费明细不一致");
  return {
    contract: row.instId.slice(0, -10) + "_USDT", positionId, positionSide: row.posSide,
    direction: row.direction, marginMode: row.mgnMode, currency: "USDT", createdAt, updatedAt,
    closeType: row.type, fullyClosed: ["2", "3", "6"].includes(row.type), openMaxQuantity, closedQuantity,
    openAveragePrice, closeAveragePrice, grossPnl, tradingFee, fundingFee, liquidationPenalty, settledPnl, realizedPnl,
  };
}

/** posId can be reused after closing/reopening; never use it alone as a trade-cycle identity. */
function observationKey(row: OkxPositionStatement): string {
  return JSON.stringify([row.contract, row.positionId, row.positionSide, row.direction, row.marginMode, row.createdAt, row.updatedAt]);
}

export async function readOkxPositionHistory(
  contract: string | undefined,
  range: ExecutionFillRange,
  request: (params: Record<string, string>) => Promise<unknown>,
  count?: number,
): Promise<OkxPositionStatement[]> {
  if (contract !== undefined && !/^[A-Z0-9]+_USDT$/.test(contract)) throw new Error("仓位费用查询合约无效");
  if (!Number.isSafeInteger(range.startTime) || !Number.isSafeInteger(range.endTime) || range.startTime <= 0 ||
      range.startTime > range.endTime || range.startTime < Date.now() - 80 * 86400000 || range.endTime > Date.now())
    throw new Error("仓位费用查询必须位于最近 80 天内，且不能查询未来时间");
  let after = range.endTime + 1;
  const records = new Map<string, OkxPositionStatement>();
  if (count !== undefined && (!Number.isSafeInteger(count) || count <= 0)) throw new Error("仓位历史查询数量无效");
  for (let page = 0; page < 256; page++) {
    const rows = await request({ instType: "SWAP", ...(contract ? { instId: contract.replace("_USDT", "-USDT-SWAP") } : {}),
      before: String(range.startTime - 1), after: String(after), limit: "100" });
    if (!Array.isArray(rows)) throw new Error("OKX 仓位历史列表格式无效");
    let oldest = after;
    for (const raw of rows) {
      const row = normalize(raw);
      if ((contract && row.contract !== contract) || row.updatedAt < range.startTime || row.updatedAt >= after)
        throw new Error("OKX 仓位历史合约或分页范围不匹配");
      oldest = Math.min(oldest, row.updatedAt);
      const key = observationKey(row), previous = records.get(key);
      if (previous && JSON.stringify(previous) !== JSON.stringify(row)) throw new Error("OKX 同一仓位历史记录内容冲突");
      records.set(key, row);
    }
    // OKX returns every row sharing the boundary uTime, even when that exceeds limit.
    if (rows.length < 100 || oldest === range.startTime || (count !== undefined && records.size >= count))
      return [...records.values()].sort((a, b) => b.updatedAt - a.updatedAt || observationKey(a).localeCompare(observationKey(b))).slice(0, count);
    if (oldest >= after) throw new Error("OKX 仓位历史分页未前进");
    after = oldest;
  }
  throw new Error("OKX 仓位历史分页超过核验上限，未返回不完整结果");
}
