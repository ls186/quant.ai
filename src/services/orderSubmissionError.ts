/** A successful account-instruments read proved absence/suspension, not an API outage. */
export class TradingInstrumentUnavailableError extends Error {
  constructor(message: string) { super(message); this.name = "TradingInstrumentUnavailableError"; }
}

/** Only an adapter's pre-submit validation may produce this error. Never infer it from an exchange error code. */
export class OrderNotSubmittedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "OrderNotSubmittedError";
  }
}

/** Run only at a known pre-dispatch boundary, never after a write was sent. */
export async function checkOrderBeforeSend(check?: () => void | Promise<void>): Promise<void> {
  try { await check?.(); }
  catch (error) { throw error instanceof OrderNotSubmittedError ? error : new OrderNotSubmittedError(error); }
}
