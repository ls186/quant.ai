import type { ExecutionFill } from "../services/executionFills";
import type { FundingRateHistoryPoint } from "../services/exchangeClient";
import type { FundingPayment } from "../services/fundingPayments";
import type { OkxPositionStatement } from "../services/okxPositionHistory";

const near = (a: number, b: number) => Number.isFinite(a) && Number.isFinite(b) &&
  Math.abs(a - b) <= Math.max(1e-8, 32 * Number.EPSILON * (Math.abs(a) + Math.abs(b)));
const sameQuantity = (a: number, b: number) => Number.isFinite(a) && Number.isFinite(b) &&
  Math.abs(a - b) <= Math.max(1e-12, 32 * Number.EPSILON * (Math.abs(a) + Math.abs(b)));
const fields = (f: ExecutionFill) => [f.id, f.orderId, f.contract, f.positionSide, f.side,
  f.quantity, f.price, f.fee, f.feeCurrency, f.realizedPnl, f.timestamp];

/** A complete exchange position may belong to one logical UID. Never allocate by bill posting time. */
export function matchOkxPositionFunding(environment: string, positionUid: string, statement: OkxPositionStatement,
  accountFills: ExecutionFill[], localRows: Record<string, unknown>[]) {
  if (!environment.startsWith("okx:") || !positionUid || !/^\d+$/.test(statement.positionId) ||
      !/^[A-Z0-9]+_USDT$/.test(statement.contract) || !statement.fullyClosed || statement.closeType !== "2" ||
      !["long", "short"].includes(statement.positionSide) || statement.positionSide !== statement.direction ||
      statement.marginMode !== "cross" || statement.currency !== "USDT" ||
      statement.liquidationPenalty !== 0 || statement.settledPnl !== 0)
    throw new Error("资金费归属需要双向全仓模式下正常全平的完整仓位");
  const { fills, gross, fee, peak, closed } = matchOwnedFills(environment, positionUid, statement.contract,
    statement.direction, statement.createdAt, statement.updatedAt, accountFills, localRows, statement.positionSide);
  if (!sameQuantity(peak, statement.openMaxQuantity) || !sameQuantity(closed, statement.closedQuantity) ||
      !near(gross, statement.grossPnl) || !near(-fee, statement.tradingFee) ||
      !Number.isFinite(statement.fundingFee) || !near(gross - fee + statement.fundingFee, statement.realizedPnl))
    throw new Error("仓位数量、手续费或盈亏与完整成交不一致，资金费归属未通过");
  return { protocol: 1, source: "okx_position_statement" as const, environment, positionUid,
    contract: statement.contract, positionId: statement.positionId, side: statement.direction,
    from: statement.createdAt, through: statement.updatedAt, fillIds: fills.map(f => f.id),
    grossPnl: gross, tradingFee: fee, fundingFee: statement.fundingFee,
    netPnlBeforeFunding: gross - fee, netPnlAfterFunding: statement.realizedPnl };
}

function matchOwnedFills(environment: string, positionUid: string, contract: string, direction: "long" | "short",
  from: number, through: number, accountFills: ExecutionFill[], localRows: Record<string, unknown>[], positionSide?: "long" | "short") {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(through) || from <= 0 || through < from || !Array.isArray(accountFills))
    throw new Error("资金费归属的仓位时间或成交列表无效");
  const seen = new Set<string>();
  for (const f of accountFills) {
    if (!f || !f.id || !f.orderId || f.contract !== contract || !["long", "short", "net"].includes(f.positionSide) ||
        !["buy", "sell"].includes(f.side) || !Number.isFinite(f.quantity) || f.quantity <= 0 ||
        !Number.isFinite(f.price) || f.price <= 0 || !Number.isFinite(f.fee) || !Number.isFinite(f.realizedPnl) ||
        f.feeCurrency !== "USDT" || !Number.isSafeInteger(f.timestamp) || f.timestamp < from ||
        f.timestamp > through || seen.has(f.id)) throw new Error("资金费归属的交易所成交不完整或重复");
    seen.add(f.id);
  }
  const fills = accountFills.filter(f => positionSide === undefined || f.positionSide === positionSide)
    .sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id));
  if (!fills.length || fills[0].timestamp !== from || fills.at(-1)!.timestamp !== through)
    throw new Error("交易所成交未覆盖历史仓位的完整起止边界");
  const localById = new Map<string, Record<string, unknown>>();
  for (const row of localRows) {
    if (row.environment !== environment || row.contract !== contract || localById.has(String(row.fill_id)))
      throw new Error("资金费归属的本地成交环境或唯一编号不一致");
    localById.set(String(row.fill_id), row);
  }
  let opened = 0, closed = 0, remaining = 0, peak = 0, fee = 0, gross = 0;
  const openSide = direction === "long" ? "buy" : "sell";
  for (let i = 0; i < fills.length; i++) {
    const fill = fills[i], opening = fill.side === openSide, row = localById.get(fill.id);
    if (!row || row.position_uid !== positionUid || row.order_id !== fill.orderId || row.timestamp !== fill.timestamp ||
        row.type !== (opening ? "open" : "close") ||
        JSON.stringify(fields(JSON.parse(String(row.payload)))) !== JSON.stringify(fields(fill)))
      throw new Error("交易所仓位包含未记账成交、其他逻辑仓或不一致成交，不能分配资金费");
    if (i && fills[i - 1].timestamp === fill.timestamp && fills[i - 1].side !== fill.side)
      throw new Error("同毫秒开平仓顺序不明确，不能证明唯一持仓周期");
    if (opening) {
      if (fill.realizedPnl !== 0) throw new Error("开仓成交出现已实现盈亏，需核验仓位归属");
      opened += fill.quantity; remaining += fill.quantity;
    } else { closed += fill.quantity; remaining -= fill.quantity; }
    peak = Math.max(peak, remaining); fee += fill.fee; gross += fill.realizedPnl!;
    if (remaining < -1e-12 || (i < fills.length - 1 && sameQuantity(remaining, 0)))
      throw new Error("成交包含超额平仓或多个持仓周期，不能合并资金费");
  }
  const ownedRows = localRows.filter(row => row.position_uid === positionUid);
  if (ownedRows.length !== fills.length || !sameQuantity(opened, closed) || !sameQuantity(remaining, 0))
    throw new Error("仓位数量、手续费或盈亏与完整成交不一致，资金费归属未通过");
  return { fills, gross, fee, peak, closed };
}

const SETTLEMENT_BUFFER_MS = 60_000;
const DAY_MS = 86_400_000;
export const BINANCE_POSITION_FUNDING_DELAY_MS = 2 * SETTLEMENT_BUFFER_MS;

export function binancePositionFundingRanges(from: number, through: number) {
  return {
    journal: { startTime: from - SETTLEMENT_BUFFER_MS, endTime: through + SETTLEMENT_BUFFER_MS },
    calendar: { startTime: from - DAY_MS - SETTLEMENT_BUFFER_MS, endTime: through + SETTLEMENT_BUFFER_MS },
    readyAt: through + BINANCE_POSITION_FUNDING_DELAY_MS,
  };
}

export type BinancePositionFundingWindow = {
  contract: string; from: number; through: number; observedAt: number;
  rates: FundingRateHistoryPoint[]; payments: FundingPayment[];
  // Fresh, flat contract snapshot followed by a complete post-close fill query.
  flat?: { contract: string; checkedAt: number; through: number; positions: string[]; subsequent: ExecutionFill[] };
};

export const UNPROVEN_SETTLEMENT = "Binance 资金费结算缺少唯一仓位与账单匹配证据，归属待核验";

/** A flat endpoint and no later executions exclude a pre-existing hedge.
 * Require one actual receipt per regular settlement, not just matching times. */
function settledCash(window: BinancePositionFundingWindow, fills: ExecutionFill[], side: "long" | "short") {
  const {flat, payments, rates, contract, from, through, observedAt} = window;
  const settlements = rates.filter(r => Number(r.t) >= from - SETTLEMENT_BUFFER_MS);
  if (!flat || flat.contract !== contract || !Number.isSafeInteger(flat.checkedAt) ||
      !Number.isSafeInteger(flat.through) || flat.checkedAt < through + BINANCE_POSITION_FUNDING_DELAY_MS ||
      flat.through < flat.checkedAt || flat.through > observedAt ||
      !Array.isArray(flat.positions) || flat.positions.length || !Array.isArray(flat.subsequent) || flat.subsequent.length ||
      !Array.isArray(payments) || payments.length !== settlements.length ||
      new Set(payments.map(p=>p.id)).size !== payments.length ||
      new Set(settlements.map(r=>r.t)).size !== settlements.length ||
      fills.some(f => f.positionSide !== side)) throw new Error(UNPROVEN_SETTLEMENT);
  const used = new Set<string>();
  let cash = 0;
  for (const rate of settlements) {
    const time = Number(rate.t);
    if (rate.rateType !== "Regular" || !Number.isFinite(rate.markPrice) || !(rate.markPrice! > 0) ||
        time <= from || time >= through || fills.some(f => Math.abs(f.timestamp-time) <= SETTLEMENT_BUFFER_MS))
      throw new Error(UNPROVEN_SETTLEMENT);
    const matches = payments.filter(p => Math.abs(p.timestamp-time) <= SETTLEMENT_BUFFER_MS);
    const bill = matches[0];
    if (matches.length !== 1 || !bill.id || used.has(bill.id) || bill.contract !== contract ||
        bill.currency !== "USDT" || !Number.isSafeInteger(bill.timestamp) || !Number.isFinite(bill.amount))
      throw new Error(UNPROVEN_SETTLEMENT);
    const signedSize = fills.reduce((size,f) => f.timestamp < time ? size + (f.side==="buy"?1:-1)*f.quantity : size, 0);
    const expected = -signedSize * rate.markPrice! * Number(rate.r);
    if (expected * bill.amount <= 0 || !near(expected,bill.amount)) throw new Error(UNPROVEN_SETTLEMENT);
    cash += bill.amount;
    used.add(bill.id);
  }
  return cash;
}

/** Without a covered settlement only a proven zero is admissible. */
export function matchBinancePositionFunding(environment: string, positionUid: string, window: BinancePositionFundingWindow,
  accountFills: ExecutionFill[], localRows: Record<string, unknown>[]) {
  const { contract, from, through, observedAt, rates, payments } = window;
  const { journal, calendar, readyAt } = binancePositionFundingRanges(from, through);
  if (!environment.startsWith("binance:") || !positionUid || !/^[A-Z0-9]+_USDT$/.test(contract) ||
      ![from, through, observedAt].every(Number.isSafeInteger) || calendar.startTime <= 0 || from > through ||
      observedAt < readyAt)
    throw new Error("Binance 仓位资金费查询窗口未覆盖完整生命周期或结算缓冲期");
  if (!Array.isArray(rates) || rates.some(rate => !Number.isSafeInteger(rate.t) || Number(rate.t) < calendar.startTime ||
      Number(rate.t) > calendar.endTime || !Number.isFinite(rate.r) || !["Regular", "Special"].includes(String(rate.rateType))) ||
      !rates.some(rate => rate.rateType === "Regular" && Number(rate.t) < journal.startTime))
    throw new Error("Binance 缺少覆盖持仓窗口的有效资金费结算历史");
  const crossed = rates.some(rate => Number(rate.t) >= journal.startTime);
  if (crossed && !window.flat) throw new Error("Binance 仓位接近或跨越资金费结算，账单未提供方向，资金费归属待核验");
  if (!Array.isArray(payments) || (!crossed && payments.length > 0))
    throw new Error("Binance 账户资金费账单与零资金费结算证据不一致");
  const opening = localRows.find(row => row.timestamp === from && row.type === "open");
  const entry = JSON.parse(String(opening?.payload ?? "null")) as ExecutionFill | null;
  if (entry?.side !== "buy" && entry?.side !== "sell") throw new Error("Binance 缺少确定仓位方向的开仓成交");
  const side = entry.side === "buy" ? "long" : "short";
  const { fills, gross, fee } = matchOwnedFills(environment, positionUid, contract, side, from, through, accountFills, localRows);
  if (fills.some(fill => fill.positionSide !== entry.positionSide) || (entry.positionSide !== "net" && entry.positionSide !== side))
    throw new Error("Binance 账户成交包含其他仓位方向");
  const fundingFee = crossed ? settledCash(window, fills, side) : 0;
  return { protocol: 2, source: crossed ? "binance_verified_income" as const : "binance_no_funding_settlement" as const, environment, positionUid, contract, side, from, through,
    fillIds: fills.map(fill => fill.id), grossPnl: gross, tradingFee: fee, fundingFee,
    netPnlBeforeFunding: gross - fee, netPnlAfterFunding: gross - fee + fundingFee };
}
