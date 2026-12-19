import { exchangeIdentifier } from "../utils/exchangeIdentifier";
import type { ExecutionFillRange } from "./executionFills";
import { exchangeDecimal } from "../utils/exchangeDecimal";

export { parseBinanceSignedJson as parseBinanceIncome } from "./binanceSignedJson";

/** Actual account cash flow: receipts positive, payments negative. Never a rate-based estimate. */
export interface FundingPayment {
  id: string;
  contract: string;
  amount: number;
  currency: "USDT";
  timestamp: number;
}
function numeric(value: unknown, field: string) {
  return exchangeDecimal(value, `资金费账单 ${field}`);
}
function checkRange(range: ExecutionFillRange) {
  if (!Number.isSafeInteger(range.startTime) || !Number.isSafeInteger(range.endTime) || range.startTime <= 0 ||
      range.endTime < range.startTime || range.startTime < Date.now() - 80 * 86400000)
    throw new Error("资金费查询超出自动核验的 80 天范围或时间无效");
}
function payment(id: unknown, contract: string, amount: unknown, currency: unknown, timestamp: number): FundingPayment {
  if (!/^[A-Z0-9]+_USDT$/.test(contract) || currency !== "USDT" || !Number.isSafeInteger(timestamp) || timestamp <= 0)
    throw new Error("资金费合约、币种或时间无效，仅支持 USDT 线性合约账单");
  return { id: exchangeIdentifier(id), contract, amount: numeric(amount, "amount"), currency, timestamp };
}
function collector(range: ExecutionFillRange) {
  const records = new Map<string, FundingPayment>();
  return {
    add(row: FundingPayment) {
      const old = records.get(row.id);
      if (old && JSON.stringify(old) !== JSON.stringify(row)) throw new Error("同一资金费账单编号内容冲突");
      records.set(row.id, row);
    },
    result: () => [...records.values()].filter(r => r.timestamp >= range.startTime && r.timestamp <= range.endTime)
      .sort((a,b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id)),
  };
}

export async function binanceFundingPayments(range: ExecutionFillRange, request: (p: Record<string, string | number>) => Promise<any[]>) {
  checkRange(range);
  const records = collector(range);
  let requests = 0;
  // Saturated windows are split instead of relying on mutable offset pagination.
  const read = async (start: number, end: number): Promise<void> => {
    if (++requests > 256) throw new Error("资金费分页超出核验上限");
    const rows = await request({ incomeType: "FUNDING_FEE", startTime: start, endTime: end, limit: 1000 });
    if (!Array.isArray(rows)) throw new Error("资金费列表格式无效");
    if (rows.length >= 1000) {
      if (start === end) throw new Error("同一毫秒资金费账单超过查询上限");
      const mid = Math.floor((start + end) / 2);
      await read(start, mid); await read(mid + 1, end); return;
    }
    for (const r of rows) {
      if (r.incomeType !== "FUNDING_FEE" || typeof r.symbol !== "string" || !r.symbol.endsWith("USDT")) throw new Error("资金费账单类型或合约不匹配");
      records.add(payment(r.tranId, r.symbol.slice(0, -4) + "_USDT", r.income, r.asset, numeric(r.time, "time")));
    }
  };
  for (let start = range.startTime; start <= range.endTime; start += 7 * 86400000)
    await read(start, Math.min(start + 7 * 86400000 - 1, range.endTime));
  return records.result();
}

export async function okxFundingPayments(range: ExecutionFillRange, request: (p: Record<string, string>) => Promise<any[]>) {
  checkRange(range);
  const records = collector(range), cursors = new Set<string>();
  let after = "";
  for (let page = 0; page < 256; page++) {
    const rows = await request({ instType: "SWAP", ccy: "USDT", type: "8", begin: String(range.startTime - 1), end: String(range.endTime + 1),
      limit: "100", ...(after ? { after } : {}) });
    if (!Array.isArray(rows)) throw new Error("资金费列表格式无效");
    for (const r of rows) {
      if (typeof r.instId === "string" && r.instId && !r.instId.endsWith("-USDT-SWAP")) continue;
      if (String(r.type) !== "8" || !["173", "174"].includes(String(r.subType)) || r.instType !== "SWAP" ||
          typeof r.instId !== "string" || !r.instId.endsWith("-USDT-SWAP")) throw new Error("资金费账单类型或合约不匹配");
      // Funding is pnl, not trading fee or isolated-margin transfers (balChg/posBalChg).
      const amount = numeric(r.pnl, "pnl");
      if ((String(r.subType) === "173" && amount > 0) || (String(r.subType) === "174" && amount < 0)) throw new Error("资金费收支方向与子类型冲突");
      records.add(payment(r.billId, r.instId.slice(0, -10) + "_USDT", amount, r.ccy, numeric(r.ts, "ts")));
    }
    if (rows.length < 100) return records.result();
    after = exchangeIdentifier(rows.at(-1).billId);
    if (cursors.has(after)) throw new Error("资金费分页游标未前进");
    cursors.add(after);
  }
  throw new Error("资金费分页超出核验上限");
}

export async function gateFundingPayments(range: ExecutionFillRange,
  request: (p: { from: number; to: number; type: "fund"; limit: number; offset: number }) => Promise<any[]>) {
  checkRange(range);
  const read = async () => {
    const records = collector(range), seen = new Set<string>();
    for (let offset = 0; offset < 25600; offset += 100) {
      const rows = await request({ from: Math.floor(range.startTime / 1000), to: Math.ceil(range.endTime / 1000), type: "fund", limit: 100, offset });
      if (!Array.isArray(rows)) throw new Error("资金费列表格式无效");
      for (const r of rows) {
        if (r.type !== "fund") throw new Error("资金费账单类型不匹配");
        const bill = payment(r.id, r.contract, r.change, "USDT", Math.round(numeric(r.time, "time") * 1000));
        if (seen.has(bill.id)) throw new Error("资金费分页重复编号，未前进或发生变化");
        seen.add(bill.id); records.add(bill);
      }
      if (rows.length < 100) return records.result();
    }
    throw new Error("资金费分页超出核验上限");
  };
  // Offset pagination has no snapshot token. Reject a changing result instead of accepting missing cash flow.
  const first = await read(), second = await read();
  if (JSON.stringify(first) !== JSON.stringify(second)) throw new Error("资金费分页期间账单发生变化，需重新核验");
  return second;
}
