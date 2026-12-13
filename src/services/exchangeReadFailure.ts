import { tradingErrorMessage } from "../utils/tradingErrorMessage";

/** Only describes a failed read; never authorizes replaying an exchange write. */
export class ExchangeReadUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExchangeReadUnavailableError";
  }
}

/** A concurrent position write invalidated this read; discard it and fetch a new snapshot. */
export class PositionSnapshotInvalidatedError extends ExchangeReadUnavailableError {
  constructor(message: string) {
    super(message);
    this.name = "PositionSnapshotInvalidatedError";
  }
}

export type ReconciliationPhase = "regular_orders" | "conditional_orders" | "positions";
const phaseLabels: Record<ReconciliationPhase, string> = {
  regular_orders: "普通挂单", conditional_orders: "条件挂单", positions: "持仓",
};

export class AccountReconciliationReadError extends Error {
  readonly retryable: boolean;
  constructor(readonly phase: ReconciliationPhase, error: unknown) {
    const message = tradingErrorMessage(error);
    const retryable = error instanceof ExchangeReadUnavailableError;
    super(`${phaseLabels[phase]}核验${retryable ? "暂时不可用" : "失败"}，账户熔断仍保留。${retryable ? "请在交易所服务恢复后重试。" : ""}${message}`);
    this.name = "AccountReconciliationReadError";
    this.retryable = retryable;
  }
}

export async function reconciliationRead<T>(phase: ReconciliationPhase, read: () => Promise<T>): Promise<T> {
  try { return await read(); }
  catch (error) { throw new AccountReconciliationReadError(phase, error); }
}
