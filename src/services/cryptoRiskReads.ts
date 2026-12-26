import { exchangeDecimal } from "../utils/exchangeDecimal";
import type { IExchangeClient } from "./exchangeClient";
import { UnavailableMarginError, retryInvalidatedPositionRead } from "./exchangeReadFailure";
import { OrderNotSubmittedError } from "./orderSubmissionError";

export interface CryptoRiskAccount {
  okxConversion?: import("./positionExposure").OkxConversion;
  total?: string | number;
  unrealisedPnl?: string | number;
  available?: string | number;
}

const riskReadMessages = {
  cross_engine_account_read_failed: "账户读取失败或可用保证金无效",
  cross_engine_invalid_equity: "账户权益无效",
  cross_engine_positions_read_failed: "持仓读取失败或数据无效",
  cross_engine_resting_orders_read_failed: "活动挂单读取失败或数据无效",
};

export function isCryptoRiskReadCode(code: unknown): code is keyof typeof riskReadMessages {
  return typeof code === "string" && Object.hasOwn(riskReadMessages, code);
}

export class CryptoRiskReadError extends OrderNotSubmittedError {
  #evidence?: CryptoRiskAccount;
  get evidence() { return this.#evidence; }
  constructor(readonly reasonCode: keyof typeof riskReadMessages, evidence?: CryptoRiskAccount) {
    super(`${reasonCode}：${riskReadMessages[reasonCode]}，禁止新增风险`);
    this.#evidence = evidence;
  }
}

export function riskNumber(value: unknown): number {
  try {
    return exchangeDecimal(value, "risk");
  } catch {
    // Callers classify invalid values by source (equity, available balance or position).
    return NaN;
  }
}

export async function readCryptoRiskAccount<T extends CryptoRiskAccount | null | undefined>(read: () => Promise<T>) {
  let account: T;
  try {
    account = await read();
  } catch (error) {
    throw new CryptoRiskReadError("cross_engine_account_read_failed", error instanceof UnavailableMarginError ? error.evidence : undefined);
  }
  if (!account) throw new CryptoRiskReadError("cross_engine_account_read_failed");
  const equity = riskNumber(account.total) + riskNumber(account.unrealisedPnl);
  if (!Number.isFinite(equity)) throw new CryptoRiskReadError("cross_engine_invalid_equity",
    account.total === undefined && "okxUsdtEquityUpperBound" in account ? account : undefined);
  if (equity <= 0) throw new CryptoRiskReadError("cross_engine_invalid_equity", account);
  const available = riskNumber(account.available);
  if (!Number.isFinite(available)) throw new CryptoRiskReadError("cross_engine_account_read_failed", account);
  return { account, equity, available };
}

export async function readCryptoRiskRows<T>(
  source: "positions" | "resting_orders",
  read: () => Promise<T[] | null | undefined>,
): Promise<T[]> {
  try {
    const rows = source === "positions"
      ? await retryInvalidatedPositionRead(read, { maxAttempts: 3, onlyReadSuperseded: true })
      : await read();
    if (Array.isArray(rows) && rows.every(row =>
      row != null && typeof row === "object" &&
      (source !== "positions" || ("size" in row && Number.isFinite(riskNumber(row.size))))
    )) return rows;
  } catch {
    // Normalize adapter and database errors without exposing their raw payloads.
  }
  throw new CryptoRiskReadError(`cross_engine_${source}_read_failed`);
}

export async function fetchCryptoRiskAccount(client: Pick<IExchangeClient, "getFuturesAccount">) {
  return (await readCryptoRiskAccount(() => client.getFuturesAccount())).account;
}
