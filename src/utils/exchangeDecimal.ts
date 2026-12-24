/** Exchange cash/quantity fields must be decimal numbers, not JavaScript coercible values. */
export function exchangeDecimal(value: unknown, field: string): number {
  if (typeof value !== "string" && typeof value !== "number") throw new Error(`${field} 缺少有效十进制数值`);
  const text = typeof value === "string" ? value.trim() : String(value);
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text))
    throw new Error(`${field} 缺少有效十进制数值`);
  const number = Number(text);
  // A nonzero fee that underflows to zero must not become a free execution.
  if (!Number.isFinite(number) || (number === 0 && /[1-9]/.test(text.split(/[eE]/)[0])))
    throw new Error(`${field} 超出可表示的十进制数值范围`);
  return number;
}

/**
 * Optional numeric fields on exchange snapshots may be omitted (`undefined`/`null`)
 * or explicitly blank (`""`), but any populated value must be a strict finite decimal.
 */
export function optionalExchangeDecimal(
  value: unknown,
  field: string,
  options?: { nonNegative?: boolean },
): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = exchangeDecimal(value, field);
  if (options?.nonNegative && parsed < 0) {
    throw new Error(`${field} 不能为负数`);
  }
  return parsed;
}
