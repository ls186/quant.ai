import { tradingErrorMessage } from "../utils/tradingErrorMessage";

// The adapter rejected a balance for trading, but independently decoded wallet and PnL.
export class UnavailableMarginError extends Error {
  #evidence: { total: number; unrealisedPnl: number };
  get evidence() { return this.#evidence; }
  constructor(message: string, total: number, unrealisedPnl: number) {
    super(message);
    this.#evidence = { total, unrealisedPnl };
  }
}

/** Only describes a failed read; never authorizes replaying an exchange write. */
export class ExchangeReadUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExchangeReadUnavailableError";
  }
}

export type PositionSnapshotInvalidationCause = "write_or_stale" | "read_superseded";

/** A concurrent position write or refresh invalidated this read; discard it and fetch a new snapshot. */
export class PositionSnapshotInvalidatedError extends ExchangeReadUnavailableError {
  readonly causeKind: PositionSnapshotInvalidationCause;
  constructor(message: string, causeKind: PositionSnapshotInvalidationCause = "write_or_stale") {
    super(message);
    this.name = "PositionSnapshotInvalidatedError";
    this.causeKind = causeKind;
  }
}

/**
 * Retries a position read ONLY when invalidated by a concurrent refresh or order write
 * (`PositionSnapshotInvalidatedError`). Never retries network/validation/other errors
 * and never replays exchange writes.
 *
 * Pass `onlyReadSuperseded: true` on entry admission paths so write/cache invalidations
 * (`invalidatePositionsCache`) still fail closed immediately without hidden retries.
 */
export async function retryInvalidatedPositionRead<T>(
  read: () => Promise<T>,
  options?: {
    maxAttempts?: number;
    baseDelayMs?: number;
    onlyReadSuperseded?: boolean;
    onRetry?: (attempt: number, waitMs: number, error: PositionSnapshotInvalidatedError) => void;
  },
): Promise<T> {
  const maxAttempts = Math.max(1, options?.maxAttempts ?? 3);
  const baseDelayMs = options?.baseDelayMs ?? (process.env.NODE_ENV === "test" ? 20 : 120);
  const onlyReadSuperseded = options?.onlyReadSuperseded === true;
  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (
        !(error instanceof PositionSnapshotInvalidatedError) ||
        (onlyReadSuperseded && error.causeKind !== "read_superseded") ||
        attempt + 1 >= maxAttempts
      ) {
        throw error;
      }
      const waitMs = baseDelayMs * (attempt + 1);
      options?.onRetry?.(attempt + 1, waitMs, error);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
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
