import { clearTimeout, setTimeout } from "node:timers";
import type { Client } from "@libsql/client";
import type { IExchangeClient } from "../services/exchangeClient";
import { probeExecutionQuote } from "../services/executionQuoteProbe";
import type { ExecutionFill } from "../services/executionFills";
import type { LogicalMonitorPosition } from "../utils/logicalPositionMonitorUtils";
import { assertQuantEnvironment } from "./environment";
import { proveOpeningFills } from "./openFillProof";
import { provePositionFillLedger } from "./positionFillLedger";
import { alignContractPrice } from "../utils/orderUtils";
import { VALIDATION_PROFIT_BUFFER_BPS, VALIDATION_PROFIT_MIN_NET_BPS, VALIDATION_QUOTE_MAX_AGE_MS, validationProfitQuote,
  type ReportValidationProfitCheck } from "./testnetCadence";

const checkBudgetMs = 3_500;

export async function readValidationProfitExit(db: Client,
  client: Pick<IExchangeClient, "getContractInfo" | "getFeeRates" | "getFundingPayments" | "getOrderBook">,
  position: LogicalMonitorPosition, expiresAt: number, report?: ReportValidationProfitCheck) {
  const { symbol, side, positionUid, localRow, quantity, entryPrice, openedAtMs } = position;
  if (!positionUid || !localRow?.intent_note) return;
  const note = JSON.parse(localRow.intent_note).multiQuant;
  if ((note?.execution !== "testnet" && note?.execution !== "live") || note.validation !== "testnet_cadence") return;
  let reported = false;
  const observe = (reason: string, metrics?: Record<string, number>): undefined => {
    if (reported) return;
    reported = true;
    report?.(reason, metrics);
    return undefined;
  };
  if (Date.now() >= expiresAt) return observe("expired");
  if (!localRow.entry_order_id) return observe("missing_entry_order");
  const expected = typeof note.environment === "string" ? note.environment : note.environment?.id;
  if (typeof expected !== "string" || !expected) return observe("missing_environment");
  const environment = assertQuantEnvironment(note.execution, expected);
  const contract = `${symbol}_USDT`;
  const checkDeadline = Math.min(expiresAt, Date.now() + checkBudgetMs);
  let stage = "opening_fills";

  const check = async () => {
    const entryOrderId = localRow.entry_order_id!;
    const [fillsResult, tradesResult] = await Promise.all([
      db.execute({ sql: `SELECT order_id,type,payload FROM quant_exchange_fills
        WHERE position_uid=? AND environment=? AND contract=?`, args: [positionUid, environment.id, contract] }),
      db.execute({ sql: "SELECT order_id,quantity FROM trades WHERE position_uid=? AND type='open' AND status='filled'",
        args: [positionUid] }),
    ]);
    const rows = fillsResult.rows;
    const [trade] = tradesResult.rows;
    if (tradesResult.rows.length !== 1 || trade.order_id !== entryOrderId || !rows.some(row => row.type === "open") ||
        rows.some(row => row.type !== (row.order_id === entryOrderId ? "open" : "close")))
      return observe("opening_fills_missing_or_changed");
    const fills = rows.map(row => {
      const fill = JSON.parse(String(row.payload)) as ExecutionFill;
      if (fill.orderId !== row.order_id || (fill.side === (side === "long" ? "buy" : "sell")) !== (row.type === "open"))
        throw new Error("验证单成交与已记账订单或方向不一致");
      return fill;
    });
    // Normal entry books the local row after exchange execution. Use the same
    // bounded lookback as settlement, with the original order and filled size.
    const startTime = openedAtMs - 60_000;
    const now = Date.now();
    const filledSize = Number(trade.quantity);
    const opening = proveOpeningFills(fills, { orderId: entryOrderId, contract, side, startTime, endTime: now, filledSize });
    if (Math.abs(opening.price - entryPrice) > entryPrice * 1e-9) return observe("entry_price_mismatch");

    // Binance and live OKX use their official market book through the shared rate limiter.
    const readBook = async () => {
      if (environment.exchange === "binance" || (environment.exchange === "okx" && environment.network === "live")) {
        const book = await client.getOrderBook(contract, 5);
        const rows = side === "long" ? book?.bids : book?.asks;
        return { observedAt: Number(book?.exchangeTimestamp), levels: Array.isArray(rows)
          ? rows.map((level: { p: unknown; s: unknown }) => ({ p: Number(level.p), s: Number(level.s) })) : [] };
      }
      const book = await probeExecutionQuote({ exchange: environment.exchange, testnet: environment.network === "testnet" }, contract, true, 1_200);
      if (book?.marketNetwork === environment.network) return { observedAt: book.exchangeTimestamp,
        levels: side === "long" ? book.depth.bids : book.depth.asks };
    };
    stage = "order_book";
    const book = await readBook();
    if (Date.now() >= checkDeadline) return observe("check_deadline");
    if (!book) return observe("book_unavailable");
    const quoteAge = Date.now() - book.observedAt;
    if (!(book.observedAt > 0 && quoteAge >= 0 && quoteAge < VALIDATION_QUOTE_MAX_AGE_MS))
      return observe("invalid_or_stale_book", Number.isFinite(quoteAge) ? { quoteAgeMs: quoteAge } : undefined);
    const grossAtBestBps = (side === "long" ? 1 : -1) * (book.levels[0]?.p / entryPrice - 1) * 10_000;
    // A best price below the hurdle cannot qualify after walking worse prices and adding costs.
    if (!Number.isFinite(grossAtBestBps)) return observe("invalid_depth", { quoteAgeMs: quoteAge });
    if (!(grossAtBestBps > VALIDATION_PROFIT_BUFFER_BPS + VALIDATION_PROFIT_MIN_NET_BPS))
      return observe("best_price_below_threshold", { grossAtBestBps, quoteAgeMs: quoteAge });

    stage = "cost_evidence";
    const [info, fee, funding] = await Promise.all([
      client.getContractInfo(contract), client.getFeeRates(contract),
      client.getFundingPayments({ startTime: Date.parse(opening.openedAt), endTime: Date.now() }),
    ]);
    // Use debits conservatively when a bill does not identify its logical position.
    const fundingDebit = funding.filter(bill => bill.contract === contract)
      .reduce((total, bill) => total + Math.max(0, -bill.amount), 0);
    const multiplier = Number(info?.quantoMultiplier ?? info?.quanto_multiplier);
    if (Date.now() >= checkDeadline) return observe("check_deadline");
    const ledger = provePositionFillLedger({ fills, contract, side, entryOrderId,
      openings: [{ orderId: entryOrderId, quantity: filledSize }], startTime, endTime: now, multiplier });
    if (Math.abs(ledger.quantity - quantity) > Math.max(1e-10, quantity * 1e-9))
      throw new Error("验证单成交账本与当前剩余数量不一致");
    const result = validationProfitQuote({ side, entryPrice, quantity, multiplier, entryFee: Math.max(0, ledger.remainingOpenFee),
      takerRate: Math.max(fee.taker, Math.max(0, opening.fee) / (entryPrice * filledSize * multiplier)), fundingDebit,
      now: Date.now(), observedAt: book.observedAt, levels: book.levels },
      (reason, metrics) => { if (reason !== "qualified") observe(reason, { quoteAgeMs: Date.now() - book.observedAt, ...metrics }); });
    if (!result) return;
    const limitPrice = alignContractPrice(result.limitPrice, info, side === "long" ? "up" : "down");
    if (side === "long" ? result.worstPrice < limitPrice : result.worstPrice > limitPrice)
      return observe("insufficient_depth_at_profit_limit", { netBps: result.netBps, limitPrice });
    observe("qualified", { netProfit: result.netProfit, netBps: result.netBps, limitPrice, quoteAgeMs: Date.now() - book.observedAt });
    return { ...result, limitPrice, quoteSource: `${environment.network}_execution_orderbook` };
  };

  let timeout: number | NodeJS.Timeout | undefined;
  try {
    return await Promise.race([check(), new Promise<undefined>(resolve => {
      timeout = setTimeout(() => { observe("check_timeout"); resolve(undefined); }, checkBudgetMs);
    })]);
  } catch (error) {
    observe(`${stage}_read_failed`);
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
