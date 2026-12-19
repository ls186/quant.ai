import { exchangeIdentifier as id } from "../utils/exchangeIdentifier";
import { exchangeDecimal } from "../utils/exchangeDecimal";
/** Quantities use the same contract units as positions/placeOrder. Fees are costs (rebates negative). */
export interface ExecutionFill {
  id: string;
  orderId: string;
  contract: string;
  positionSide: "long" | "short" | "net";
  side: "buy" | "sell";
  quantity: number;
  price: number;
  fee: number;
  feeCurrency: string;
  realizedPnl?: number;
  timestamp: number;
}
// Sidecar metadata deliberately does not change ledger JSON or historical fill hashes.
export const fillLiquidityEvidence = new WeakMap<ExecutionFill, {role: 'maker'|'taker'|'unknown'; source: string; raw: string|null}>();
function liquidity(fill: ExecutionFill, raw: unknown, source: string): ExecutionFill {
  const role = source === 'binance.maker' ? (raw === true ? 'maker' : raw === false ? 'taker' : 'unknown')
    : source === 'okx.execType' ? (raw === 'M' ? 'maker' : raw === 'T' ? 'taker' : 'unknown')
    : raw === 'maker' || raw === 'taker' ? raw : 'unknown';
  fillLiquidityEvidence.set(fill, {role, source, raw: typeof raw === 'string' || typeof raw === 'boolean' ? String(raw) : null});
  return fill;
}
export interface ExecutionFillRange {
  startTime: number;
  endTime: number;
  expectedOrder?: { id: string; quantity: number };
}

function number(value: unknown, field: string): number {
  return exchangeDecimal(value, `成交 ${field}`);
}
function validate(fill: ExecutionFill): ExecutionFill {
  if (!(fill.quantity > 0 && fill.price > 0 && fill.timestamp > 0) || !Number.isSafeInteger(fill.timestamp) || !fill.contract || !fill.feeCurrency ||
      !["long", "short", "net"].includes(fill.positionSide) || !["buy", "sell"].includes(fill.side))
    throw new Error("成交数量、价格、时间或方向无效");
  return fill;
}
function rangeCheck(range: ExecutionFillRange) {
  // Use a conservative bound within the exchanges' three-calendar-month retention.
  if (!Number.isSafeInteger(range.startTime) || !Number.isSafeInteger(range.endTime) ||
      range.startTime <= 0 || range.endTime < range.startTime || range.startTime < Date.now() - 80 * 86400000)
    throw new Error("成交查询时间无效或超出自动核对的 80 天范围，需历史账单核验");
}
function unique(fills: ExecutionFill[], range: ExecutionFillRange) {
  const result = new Map<string, ExecutionFill>();
  for (const fill of fills) {
    const key = `${fill.contract}:${fill.id}`;
    const previous = result.get(key);
    if (previous && JSON.stringify(previous) !== JSON.stringify(fill)) throw new Error("同一成交标识返回冲突内容");
    result.set(key, fill);
  }
  return [...result.values()].filter(f => f.timestamp >= range.startTime && f.timestamp <= range.endTime)
    .sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id));
}

export async function binanceExecutionFills(contract: string, symbol: string, range: ExecutionFillRange,
  request: (params: Record<string, string | number>) => Promise<any[]>): Promise<ExecutionFill[]> {
  rangeCheck(range);
  const fills: ExecutionFill[] = [];
  const parse = (row: any) => {
    if (row.symbol !== symbol) throw new Error("成交合约与查询不一致");
    return liquidity(validate({ id: id(row.id), orderId: id(row.orderId), contract,
      positionSide: row.positionSide === "BOTH" ? "net" : String(row.positionSide).toLowerCase() as ExecutionFill["positionSide"],
      side: String(row.side).toLowerCase() as ExecutionFill["side"], quantity: number(row.qty, "qty"), price: number(row.price, "price"),
      fee: number(row.commission, "commission"), feeCurrency: String(row.commissionAsset || ""),
      realizedPnl: number(row.realizedPnl, "realizedPnl"), timestamp: number(row.time, "time") }), row.maker, "binance.maker");
  };
  let requests = 0;
  const read = async (start: number, end: number): Promise<void> => {
    if (++requests > 256) throw new Error("成交分页超过自动核对上限");
    const rows = await request({ symbol, startTime: start, endTime: end, limit: 1000 });
    if (!Array.isArray(rows)) throw new Error("成交列表格式无效");
    // Split saturated windows, avoiding undocumented first/last-page ordering and fromId/time mixing.
    if (rows.length >= 1000) {
      if (start === end) throw new Error("同一毫秒成交超出查询上限，不能证明记录完整");
      const mid = Math.floor((start + end) / 2);
      await read(start, mid); await read(mid + 1, end); return;
    }
    for (const row of rows) fills.push(parse(row));
  };
  for (let start = range.startTime; start <= range.endTime; start += 7 * 86400000)
    await read(start, Math.min(start + 7 * 86400000 - 1, range.endTime));
  const window = unique(fills, range), expected = range.expectedOrder;
  if (!expected) return window;
  if (!/^\d+$/.test(expected.id) || !(Number.isFinite(expected.quantity) && expected.quantity > 0))
    throw new Error("币安已确认订单标识或成交数量无效");
  const quantity = (rows: ExecutionFill[]) => rows.reduce((sum, fill) => sum + (fill.orderId === expected.id ? fill.quantity : 0), 0);
  const matches = (actual: number) => Math.abs(actual - expected.quantity) <= expected.quantity * 1e-8;
  if (matches(quantity(window))) return window;
  const rows = await request({symbol, orderId:expected.id, limit:1000});
  if (!Array.isArray(rows) || rows.length >= 1000) throw new Error("无法确认币安指定订单的成交列表完整");
  const exact = rows.map(parse);
  if (exact.some(fill => fill.orderId !== expected.id || fill.timestamp < range.startTime || fill.timestamp > range.endTime))
    throw new Error("币安指定订单的成交归属或时间与冻结请求不一致");
  const merged = unique([...window, ...exact], range);
  if (!matches(quantity(unique(exact, range))) || !matches(quantity(merged)))
    throw new Error("币安指定订单的逐笔成交数量未达到已确认数量");
  return merged;
}

export async function okxExecutionFills(contract: string, instId: string, range: ExecutionFillRange,
  request: (params: Record<string, string>) => Promise<any[]>): Promise<ExecutionFill[]> {
  rangeCheck(range);
  const fills: ExecutionFill[] = [], cursors = new Set<string>();
  let after = "";
  for (let page = 0; page < 256; page++) {
    const rows = await request({ instType: "SWAP", instId, begin: String(range.startTime - 1),
      end: String(range.endTime + 1), limit: "100", ...(after ? { after } : {}) });
    if (!Array.isArray(rows)) throw new Error("成交列表格式无效");
    for (const r of rows) {
      if (r.instId !== instId) throw new Error("成交合约与查询不一致");
      fills.push(liquidity(validate({ id: id(r.billId), orderId: id(r.ordId), contract, positionSide: r.posSide, side: r.side,
        quantity: number(r.fillSz, "fillSz"), price: number(r.fillPx, "fillPx"), fee: -number(r.fee, "fee"),
        feeCurrency: String(r.feeCcy || ""), realizedPnl: number(r.fillPnl, "fillPnl"), timestamp: number(r.fillTime, "fillTime") }), r.execType, "okx.execType"));
    }
    if (rows.length < 100) {
      const result = unique(fills, range);
      const expected = range.expectedOrder;
      if (!expected) return result;
      const seenQty = result.filter(f => f.orderId === expected.id).reduce((sum, f) => sum + f.quantity, 0);
      if (seenQty + 1e-8 >= expected.quantity) return result;
      const orderRows = await request({ instType: "SWAP", instId, ordId: expected.id, limit: "100" });
      if (!Array.isArray(orderRows)) throw new Error("OKX 指定订单逐笔成交格式无效");
      const extra: ExecutionFill[] = [];
      for (const r of orderRows) {
        if (r.instId !== instId || id(r.ordId) !== expected.id) throw new Error("OKX 指定订单逐笔成交标识不匹配");
        extra.push(liquidity(validate({ id: id(r.billId), orderId: id(r.ordId), contract, positionSide: r.posSide, side: r.side,
          quantity: number(r.fillSz, "fillSz"), price: number(r.fillPx, "fillPx"), fee: -number(r.fee, "fee"),
          feeCurrency: String(r.feeCcy || ""), realizedPnl: number(r.fillPnl, "fillPnl"), timestamp: number(r.fillTime, "fillTime") }), r.execType, "okx.execType"));
      }
      const orderFills = unique(extra, { startTime: range.startTime, endTime: range.endTime });
      if (orderFills.length !== extra.length) throw new Error("OKX 指定订单逐笔成交落在查询时间窗之外");
      const merged = unique([...result, ...orderFills], range);
      const mergedQty = merged.filter(f => f.orderId === expected.id).reduce((sum, f) => sum + f.quantity, 0);
      if (mergedQty + 1e-8 < expected.quantity) throw new Error("OKX 指定订单的逐笔成交数量未达到已确认数量");
      return merged;
    }
    after = id(rows.at(-1).billId);
    if (cursors.has(after)) throw new Error("成交分页游标未前进");
    cursors.add(after);
  }
  throw new Error("成交分页超过自动核对上限");
}

export async function gateExecutionFills(contract: string, range: ExecutionFillRange,
  request: (params: { contract: string; from: number; to: number; limit: number; offset: number }) => Promise<any[]>): Promise<ExecutionFill[]> {
  rangeCheck(range);
  const fills: ExecutionFill[] = [], pages = new Set<string>();
  for (let offset = 0; offset < 25600; offset += 100) {
    const rows = await request({ contract, from: Math.floor(range.startTime / 1000), to: Math.ceil(range.endTime / 1000), limit: 100, offset });
    if (!Array.isArray(rows)) throw new Error("成交列表格式无效");
    for (const r of rows) {
      if (r.contract !== contract) throw new Error("成交合约与查询不一致");
      const size = number(r.size, "size"), close = number(r.closeSize ?? r.close_size, "close_size");
      if (number(r.pointFee ?? r.point_fee, "point_fee") !== 0) throw new Error("点卡手续费尚需账单折算，不能按零费用结算");
      if (close !== 0 && close !== size) throw new Error("混合开平仓成交不能自动归属逻辑仓位");
      fills.push(liquidity(validate({ id: id(r.tradeId ?? r.trade_id ?? r.id), orderId: id(r.orderId ?? r.order_id), contract,
        positionSide: close === 0 ? (size > 0 ? "long" : "short") : (size > 0 ? "short" : "long"), side: size > 0 ? "buy" : "sell",
        quantity: Math.abs(size), price: number(r.price, "price"), fee: number(r.fee, "fee"), feeCurrency: "USDT",
        timestamp: Math.round(number(r.createTime ?? r.create_time, "create_time") * 1000) }), r.role, "gate.role"));
    }
    if (rows.length < 100) return unique(fills, range);
    const fingerprint = rows.map(r => id(r.tradeId ?? r.trade_id ?? r.id)).join(",");
    if (pages.has(fingerprint)) throw new Error("成交分页未前进");
    pages.add(fingerprint);
  }
  throw new Error("成交分页超过自动核对上限");
}
