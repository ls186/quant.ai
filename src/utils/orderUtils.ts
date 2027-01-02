function decimalParts(value: number) {
  const [mantissa, exponent = "0"] = value.toString().toLowerCase().split("e");
  const decimals = mantissa.split(".")[1]?.length || 0;
  return { units: BigInt(mantissa.replace(".", "")), scale: decimals - Number(exponent) };
}

/** Plain decimal wire format without scientific notation or fixed-place rounding. */
export function formatOrderDecimal(value: number): string {
  if (!Number.isFinite(value)) throw new Error("Invalid decimal order value");
  const { units, scale } = decimalParts(Math.abs(value));
  const digits = units.toString();
  const unsigned = scale <= 0 ? digits + "0".repeat(-scale) :
    digits.padStart(scale + 1, "0").slice(0, -scale) + "." + digits.padStart(scale + 1, "0").slice(-scale);
  return (value < 0 ? "-" : "") + unsigned;
}

/** Align without widening an approved limit or stop; zero explicitly disables the tick rule. */
export function alignOrderPrice(price: number, tick: number, direction: "up" | "down", minimum = 0, maximum = 0): number {
  if (![price, tick, minimum, maximum].every(Number.isFinite) || price <= 0 || tick < 0 || minimum < 0 || maximum < 0 ||
      price < minimum || (maximum > 0 && (maximum < minimum || price > maximum))) throw new Error("价格或价格范围/步长无效");
  if (tick === 0) return price;
  const p = decimalParts(price), t = decimalParts(tick), m = decimalParts(minimum);
  const scale = Math.max(p.scale, t.scale, m.scale, 0);
  const units = (part: ReturnType<typeof decimalParts>) => part.units * 10n ** BigInt(scale - part.scale);
  const origin = units(m), step = units(t), offset = units(p) - origin;
  const rounded = origin + (direction === "up" ? (offset + step - 1n) / step : offset / step) * step;
  const result = Number(`${rounded}e-${scale}`);
  if (!Number.isFinite(result) || result <= 0) throw new Error("对齐后的价格无效或无法精确表示");
  const parsed = decimalParts(result);
  const checkScale = Math.max(parsed.scale, scale);
  if (!Number.isFinite(result) || result <= 0 || result < minimum || (maximum > 0 && result > maximum) ||
      (direction === "up" ? result < price : result > price) ||
      parsed.units * 10n ** BigInt(checkScale - parsed.scale) !== rounded * 10n ** BigInt(checkScale - scale))
    throw new Error("对齐后的价格无效或无法精确表示");
  return result;
}

export function alignContractPrice(price: number, info: any, direction: "up" | "down"): number {
  const tick = contractNumber(info.priceTick ?? info.orderPriceRound ?? info.order_price_round);
  if (tick === 0 && info.priceTickZeroAllowed !== true) throw new Error("合约价格步长无效");
  return alignOrderPrice(price, tick, direction,
    info.priceMin === undefined ? 0 : contractNumber(info.priceMin), info.priceMax === undefined ? 0 : contractNumber(info.priceMax));
}

/** Compute the percentage boundary and tick rounding with decimal integers, without an intermediate float. */
export function protectedIocPrice(reference:number,percent:number,tick:number,side:'long'|'short',rounding:'outward'|'inward'='outward'):number {
  if(![reference,percent,tick].every(n=>Number.isFinite(n)&&n>0)||percent>=100||!['long','short'].includes(side))
    throw new Error('IOC 参考价、保护幅度或价格步长无效');
  const rational=(value:number)=>{const p=decimalParts(value);return p.scale<0?
    {units:p.units*10n**BigInt(-p.scale),den:1n}:{units:p.units,den:10n**BigInt(p.scale)};};
  const r=rational(reference),p=rational(percent),t=rational(tick);
  const numerator=r.units*(100n*p.den+(side==='long'?p.units:-p.units))*t.den;
  const denominator=r.den*100n*p.den*t.units;
  const roundUp=rounding==='outward'?side==='long':side==='short';
  const ticks=roundUp?(numerator+denominator-1n)/denominator:numerator/denominator;
  const decimalTick=decimalParts(tick),value=Number(`${ticks*decimalTick.units}e${-decimalTick.scale}`);
  if(!Number.isFinite(value)||value<=0||alignOrderPrice(value,tick,'up')!==value)
    throw new Error('IOC 保护价无法精确表示');
  const represented=rational(value);
  if(represented.units*t.den!==ticks*t.units*represented.den) throw new Error('IOC 保护价无法精确表示');
  return value;
}

/** 数量只向下取整，不为满足最小量或精度要求扩大风险预算。 */
export function floorOrderQuantity(quantity: number, lotSize: number, maxSize: number): number {
  if (![quantity, lotSize, maxSize].every(value => Number.isFinite(value) && value > 0)) return 0;
  // Integer decimal arithmetic avoids both 0.3 / 0.1 underflow and epsilon-based rounding above the budget.
  const q = decimalParts(Math.min(quantity, maxSize)), step = decimalParts(lotSize), scale = Math.max(q.scale, step.scale, 0);
  const units = q.units * 10n ** BigInt(scale - q.scale), stepUnits = step.units * 10n ** BigInt(scale - step.scale);
  return Number(`${units / stepUnits * stepUnits}e-${scale}`);
}

/** Divide a decimal margin by the cost of a whole lot before rounding down.
 * Reapplying an already filled budget must neither lose a lot nor borrow one. */
export function floorContractsForMargin(margin: number, leverage: number, price: number,
  rules: ReturnType<typeof readContractQuantityRules>): number {
  if (![margin, price, rules.multiplier, rules.step, rules.max].every(n => Number.isFinite(n) && n > 0)
    || !Number.isSafeInteger(leverage) || leverage < 1) return 0;
  const budget = decimalParts(margin), entry = decimalParts(price);
  const mult = decimalParts(rules.multiplier), step = decimalParts(rules.step);
  const lotScale = entry.scale + mult.scale + step.scale;
  const scale = Math.max(budget.scale, lotScale);
  const notional = budget.units * BigInt(leverage) * 10n ** BigInt(scale - budget.scale);
  const lotCost = entry.units * mult.units * step.units * 10n ** BigInt(scale - lotScale);
  const lots = notional / lotCost;
  return floorOrderQuantity(Number(`${lots * step.units}e${-step.scale}`), rules.step, rules.max);
}

/** Only for reduction plans that explicitly permit rounding a partial close up to one lot. */
export function ceilCloseQuantity(quantity: number, lotSize: number, percentage = 100): number {
  if (![quantity, lotSize, percentage].every(value => Number.isFinite(value) && value > 0) || percentage > 100) return 0;
  const q = decimalParts(quantity), p = decimalParts(percentage), step = decimalParts(lotSize);
  const scale = Math.max(q.scale + p.scale + 2, step.scale, 0);
  const units = q.units * p.units * 10n ** BigInt(scale - q.scale - p.scale - 2);
  const stepUnits = step.units * 10n ** BigInt(scale - step.scale);
  return Number(`${(units + stepUnits - 1n) / stepUnits * stepUnits}e-${scale}`);
}

/** A reduction budget rounds down; it never borrows an extra lot from the remaining position. */
export function floorCloseQuantity(quantity:number,lotSize:number,percentage:number):number {
  if(![quantity,lotSize,percentage].every(n=>Number.isFinite(n)&&n>0)||percentage>100) return 0;
  const q=decimalParts(quantity),p=decimalParts(percentage),step=decimalParts(lotSize);
  const scale=Math.max(q.scale+p.scale+2,step.scale,0);
  const units=q.units*p.units*10n**BigInt(scale-q.scale-p.scale-2),stepUnits=step.units*10n**BigInt(scale-step.scale);
  return Number(`${units/stepUnits*stepUnits}e-${scale}`);
}

export function subtractOrderQuantity(quantity: number, closed: number): number {
  if (![quantity, closed].every(n => Number.isFinite(n) && n >= 0)) throw new Error("Invalid quantity subtraction");
  const q = decimalParts(quantity), c = decimalParts(closed), scale = Math.max(q.scale, c.scale, 0);
  return Number(`${q.units * 10n ** BigInt(scale - q.scale) - c.units * 10n ** BigInt(scale - c.scale)}e-${scale}`);
}

/** Exact decimal addition for multi-fill order quantities without IEEE-754 drift (e.g. 0.04 + 0.30 === 0.34). */
export function addOrderQuantities(values: readonly number[]): number {
  if (!Array.isArray(values) || values.length === 0) return 0;
  let scale = 0;
  const parts: Array<ReturnType<typeof decimalParts>> = [];
  for (const raw of values) {
    if (!Number.isFinite(raw) || raw < 0) throw new Error(`Invalid order quantity sum item: ${raw}`);
    if (raw === 0) continue;
    const p = decimalParts(raw);
    if (p.scale > scale) scale = p.scale;
    parts.push(p);
  }
  if (parts.length === 0) return 0;
  let sum = 0n;
  for (const p of parts) {
    sum += p.units * 10n ** BigInt(scale - p.scale);
  }
  return Number(`${sum}e-${scale}`);
}

/**
 * Corrects IEEE-754 representation drift (e.g. 0.33999999999999997 -> 0.34, 0.00999999999999997 -> 0.01)
 * ONLY when quantity sits within floating-point noise of an exact lot multiple; never rounds up genuine sub-lot amounts.
 */
export function snapOrderQuantityToLot(quantity: number, lotSize: number): number {
  if (!Number.isFinite(quantity) || !Number.isFinite(lotSize) || quantity <= 0 || lotSize <= 0) return quantity;
  const steps = Math.round(quantity / lotSize);
  if (steps <= 0) return quantity;
  const s = decimalParts(lotSize);
  const scale = Math.max(s.scale, 0);
  const stepUnits = s.units * 10n ** BigInt(scale - s.scale);
  const snapped = Number(`${BigInt(steps) * stepUnits}e-${scale}`);
  if (!Number.isFinite(snapped) || snapped <= 0) return quantity;
  const diff = Math.abs(quantity - snapped);
  const tolerance = Math.min(lotSize * 1e-6, Math.max(Number.EPSILON * Math.max(quantity, snapped) * 32, 1e-12 * Math.max(quantity, lotSize)));
  return diff > 0 && diff <= tolerance ? snapped : quantity;
}

export function meetsMinimumNotional(quantity:number,price:number,minimum:number):boolean {
  if(![quantity,price].every(n=>Number.isFinite(n)&&n>0)||!Number.isFinite(minimum)||minimum<0)return false;
  const q=decimalParts(quantity),p=decimalParts(price),m=decimalParts(minimum),scale=Math.max(q.scale+p.scale,m.scale,0);
  return q.units*p.units*10n**BigInt(scale-q.scale-p.scale)>=m.units*10n**BigInt(scale-m.scale);
}

/** Missing or malformed exchange constraints must not become guessed contract sizes. */
export const contractNumber = (value: unknown):number => (typeof value === "number" || (typeof value === "string" && value.trim() !== "")) ? Number(value) : NaN;
export function readContractQuantityRules(info: any, type:"limit"|"market"="limit") {
  const market=type==="market";
  const rules = { min: contractNumber((market?info?.marketOrderSizeMin:undefined) ?? info?.orderSizeMin ?? info?.order_size_min),
    max: contractNumber(market?info?.marketOrderSizeMax:(info?.orderSizeMax ?? info?.order_size_max)),
    step: contractNumber((market?info?.marketLotSize:undefined) ?? info?.lotSize ?? info?.order_size_round), multiplier: contractNumber(info?.quantoMultiplier ?? info?.quanto_multiplier) };
  if (!Object.values(rules).every(n => Number.isFinite(n) && n > 0) || rules.min > rules.max)
    throw new Error("合约数量、步长或乘数缺失或无效，禁止按猜测值下单");
  return rules;
}

export function assertOrderQuantity(quantity: number, rules: ReturnType<typeof readContractQuantityRules>) {
  if (!Number.isFinite(quantity) || quantity < rules.min || quantity > rules.max || floorOrderQuantity(quantity, rules.step, rules.max) !== quantity)
    throw new Error("最终下单数量不满足当前合约步长或数量范围");
}

export interface ParsedFilledOrder {
  status: string;
  internalStatus: InternalOrderStatus;
  filledSize: number;
  fillPrice: number;
  isFilled: boolean;
  isTerminal: boolean;
}

export type InternalOrderStatus =
  | "submitted"
  | "pending"
  | "partial"
  | "filled"
  | "cancelled"
  | "failed";

function toFiniteNumber(value: unknown): number {
  const parsed = Number.parseFloat(String(value ?? "0"));
  return Number.isFinite(parsed) ? parsed : 0;
}

export function mapExchangeOrderStatus(status: unknown, filledSize: number = 0): InternalOrderStatus {
  const normalized = String(status || "").trim().toLowerCase();
  if (["finished", "filled", "closed", "done", "success"].includes(normalized)) return "filled";
  if (["partially_filled", "partial-filled", "partial_filled", "partial", "part_filled"].includes(normalized)) return "partial";
  if (["open", "live", "new", "created", "accepted", "pending", "wait"].includes(normalized)) {
    return filledSize > 0 ? "partial" : "pending";
  }
  if (["cancelled", "canceled", "cancelled_no_fill", "canceled_no_fill"].includes(normalized)) {
    return filledSize > 0 ? "partial" : "cancelled";
  }
  if (["rejected", "failed", "expired", "error"].includes(normalized)) return filledSize > 0 ? "partial" : "failed";
  if (!normalized && filledSize > 0) return "filled";
  return filledSize > 0 ? "partial" : "pending";
}

export function toTradeDbStatus(status: InternalOrderStatus, isTerminal = false): "pending" | "filled" | "cancelled" {
  // trades 记录实际成交腿；IOC 撤销余量不应让已确认的部分成交永久处于 pending。
  if (status === "filled" || (status === "partial" && isTerminal)) return "filled";
  if (status === "cancelled" || status === "failed") return "cancelled";
  return "pending";
}

/** 只重试只读查询，绝不因查询超时重新下单。副作用和记账必须在确认循环之外执行。 */
export async function confirmTerminalOrder(
  client: { getOrder(orderId: string, contract?: string): Promise<unknown> },
  orderId: string,
  contract: string,
  fallbackPrice = 0,
  options?: { maxAttempts?: number; retryDelayMs?: number },
): Promise<ParsedFilledOrder> {
  const maxAttempts = Math.max(1, Math.floor(options?.maxAttempts ?? 3));
  const retryDelayMs = Math.max(0, Math.floor(options?.retryDelayMs ?? 300));
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const parsed = parseFilledOrder(await client.getOrder(orderId, contract), fallbackPrice);
      if (parsed.isTerminal) return parsed;
      lastError = new Error("订单尚未终结");
    } catch (error) {
      lastError = error;
    }
    if (attempt + 1 < maxAttempts && retryDelayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, retryDelayMs));
    }
  }
  throw new Error(`无法确认订单 ${orderId} 成交状态: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

/**
 * 中文注释：统一解析交易所订单成交回报，兼容 Gate/OKX/Binance 常见字段。
 */
export function parseFilledOrder(order: any, fallbackPrice: number = 0): ParsedFilledOrder {
  const status = String(order?.status || "");
  const size = toFiniteNumber(order?.size ?? order?.amount ?? order?.origQty);
  const left = toFiniteNumber(order?.left ?? order?.remaining ?? order?.remainingAmount);
  const explicitFilledValue = order?.filled ?? order?.filledSize ?? order?.executedQty ?? order?.accFillSz;
  const remainingValue = order?.left ?? order?.remaining ?? order?.remainingAmount;
  // 零成交也是明确回报；ACK 中只有请求量，不能据此推断成交。
  const filledSize = explicitFilledValue !== undefined && explicitFilledValue !== null
    ? Math.abs(toFiniteNumber(explicitFilledValue))
    : remainingValue !== undefined && remainingValue !== null
      ? Math.max(0, Math.abs(size) - Math.abs(left))
      : 0;
  const rawPrice =
    order?.fill_price ??
    order?.fillPrice ??
    order?.avgPx ??
    order?.avgPrice ??
    order?.average ??
    order?.priceAvg ??
    order?.price;
  const parsedPrice = toFiniteNumber(rawPrice);
  const fillPrice = parsedPrice > 0 ? parsedPrice : fallbackPrice;
  const internalStatus = mapExchangeOrderStatus(status, filledSize);

  return {
    status,
    internalStatus,
    filledSize,
    fillPrice,
    isFilled: internalStatus === "filled" && filledSize > 0,
    isTerminal: ["finished", "filled", "closed", "done", "success", "cancelled", "canceled", "cancelled_no_fill", "canceled_no_fill", "rejected", "failed", "expired", "error"].includes(status.trim().toLowerCase()),
  };
}
