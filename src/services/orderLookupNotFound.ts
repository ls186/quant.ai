/** A successful exchange lookup explicitly reported absence; never a timeout or rejection receipt. */
export class OrderLookupNotFoundError extends Error {
  constructor(readonly exchange: string, readonly contract: string, readonly clientOrderId: string, cause?: Error) {
    super(cause?.message ?? `${exchange.toUpperCase()} API Error: Order does not exist (code: 51603)`, {cause});
    this.name = "OrderLookupNotFoundError";
  }
}
