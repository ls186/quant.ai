/** Bound the caller's wait for read-only data. Shared providers keep ownership of their in-flight request. */
export async function readBeforeScanDeadline<T>(signal: AbortSignal | undefined, read: () => Promise<T>): Promise<T> {
  if (!signal) return read();
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  try {
    const expired = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const result = await Promise.race([Promise.resolve().then(() => {
      signal.throwIfAborted();
      return read();
    }), expired]);
    signal.throwIfAborted();
    return result;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}
