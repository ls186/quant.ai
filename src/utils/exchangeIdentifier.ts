/** Never turn an already-rounded numeric order/fill ID into an apparently precise string. */
export function exchangeIdentifier(value: unknown): string {
  if (value === null || value === undefined || value === "" ||
      (typeof value === "number" && !Number.isSafeInteger(value))) throw new Error("交易所标识缺失或超出安全整数范围");
  const result = String(value);
  if (!result || result === "[object Object]") throw new Error("交易所标识格式无效");
  return result;
}

/** The same USDT perpetual may be identified by its base or by the venue's contract notation. */
export function exchangeOrderSymbol(contract: string): string {
  return contract.trim().replace(/[_-]?USDT(-SWAP)?$/i, "").toUpperCase();
}
