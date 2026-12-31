/**
 * Pure BigInt fixed-point decimal arithmetic for cross-exchange arbitrage sizing.
 * Zero floating-point drift; all exchange order / bill IDs remain opaque strings elsewhere.
 */

export interface Decimal {
	readonly value: bigint;
	readonly scale: number;
}

const TEN = 10n;
const POW10_CACHE: bigint[] = [1n];

export function pow10(exp: number): bigint {
	if (!Number.isInteger(exp) || exp < 0 || exp > 128) {
		throw new RangeError(`Invalid decimal scale exponent: ${exp}`);
	}
	while (POW10_CACHE.length <= exp) {
		POW10_CACHE.push(POW10_CACHE[POW10_CACHE.length - 1] * TEN);
	}
	return POW10_CACHE[exp];
}

export function normalizeDecimal(d: Decimal): Decimal {
	if (d.value === 0n) return { value: 0n, scale: 0 };
	let v = d.value;
	let s = d.scale;
	while (s > 0 && v % TEN === 0n) {
		v /= TEN;
		s--;
	}
	return { value: v, scale: s };
}

export function parseDecimal(input: string | number | Decimal): Decimal {
	if (typeof input === "object" && input !== null && typeof input.value === "bigint" && typeof input.scale === "number") {
		if (!Number.isInteger(input.scale) || input.scale < 0) {
			throw new RangeError("Decimal scale must be a non-negative integer");
		}
		return normalizeDecimal(input);
	}
	let raw: string;
	if (typeof input === "number") {
		if (!Number.isFinite(input)) {
			throw new RangeError(`Non-finite numeric input for decimal: ${input}`);
		}
		raw = Object.is(input, -0) ? "0" : String(input);
	} else if (typeof input === "string") {
		raw = input.trim();
	} else {
		throw new TypeError("Unsupported decimal input type");
	}
	if (!raw) throw new RangeError("Empty decimal string");

	const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(raw)
		|| /^([+-]?)\.(\d+)(?:[eE]([+-]?\d+))?$/.exec(raw);
	if (!match) {
		throw new RangeError(`Invalid decimal syntax: ${raw}`);
	}

	let sign = 1n;
	let intPart = "0";
	let fracPart = "";
	let expPart = 0;

	if (raw.startsWith(".") || raw.startsWith("+.") || raw.startsWith("-.")) {
		sign = match[1] === "-" ? -1n : 1n;
		fracPart = match[2] ?? "";
		expPart = match[3] ? Number.parseInt(match[3], 10) : 0;
	} else {
		sign = match[1] === "-" ? -1n : 1n;
		intPart = match[2] ?? "0";
		fracPart = match[3] ?? "";
		expPart = match[4] ? Number.parseInt(match[4], 10) : 0;
	}

	if (!Number.isSafeInteger(expPart) || Math.abs(expPart) > 30) {
		throw new RangeError(`Decimal exponent out of bounds: ${raw}`);
	}

	const digits = `${intPart}${fracPart}`.replace(/^0+(?=\d)/, "");
	let scale = fracPart.length - expPart;
	let value = BigInt(digits || "0") * sign;

	if (scale < 0) {
		value *= pow10(-scale);
		scale = 0;
	}
	if (scale > 48) {
		throw new RangeError(`Decimal precision exceeds safe bound: ${raw}`);
	}
	return normalizeDecimal({ value, scale });
}

export function scaleTo(d: Decimal, targetScale: number): bigint {
	if (targetScale < d.scale) {
		throw new RangeError(`Cannot scale down from ${d.scale} to ${targetScale} without rounding`);
	}
	return d.value * pow10(targetScale - d.scale);
}

export function alignDecimals(a: Decimal, b: Decimal): { aVal: bigint; bVal: bigint; scale: number } {
	const scale = Math.max(a.scale, b.scale);
	return {
		aVal: scaleTo(a, scale),
		bVal: scaleTo(b, scale),
		scale,
	};
}

export function addDec(a: Decimal, b: Decimal): Decimal {
	const { aVal, bVal, scale } = alignDecimals(a, b);
	return normalizeDecimal({ value: aVal + bVal, scale });
}

export function subDec(a: Decimal, b: Decimal): Decimal {
	const { aVal, bVal, scale } = alignDecimals(a, b);
	return normalizeDecimal({ value: aVal - bVal, scale });
}

export function mulDec(a: Decimal, b: Decimal): Decimal {
	return normalizeDecimal({ value: a.value * b.value, scale: a.scale + b.scale });
}

export function mulDecInt(a: Decimal, n: bigint): Decimal {
	return normalizeDecimal({ value: a.value * n, scale: a.scale });
}

export function absDec(a: Decimal): Decimal {
	return a.value < 0n ? { value: -a.value, scale: a.scale } : a;
}

export function cmpDec(a: Decimal, b: Decimal): -1 | 0 | 1 {
	const { aVal, bVal } = alignDecimals(a, b);
	if (aVal < bVal) return -1;
	if (aVal > bVal) return 1;
	return 0;
}

export function minDec(a: Decimal, b: Decimal): Decimal {
	return cmpDec(a, b) <= 0 ? a : b;
}

export function maxDec(a: Decimal, b: Decimal): Decimal {
	return cmpDec(a, b) >= 0 ? a : b;
}

/** Floor division for BigInt (mathematical floor towards -Infinity). */
export function divFloorBigInt(num: bigint, den: bigint): bigint {
	if (den === 0n) throw new RangeError("Division by zero");
	if (den < 0n) {
		num = -num;
		den = -den;
	}
	const q = num / den;
	const r = num % den;
	return r < 0n ? q - 1n : q;
}

/** Ceil division for BigInt (mathematical ceil towards +Infinity). */
export function divCeilBigInt(num: bigint, den: bigint): bigint {
	if (den === 0n) throw new RangeError("Division by zero");
	if (den < 0n) {
		num = -num;
		den = -den;
	}
	const q = num / den;
	const r = num % den;
	return r > 0n ? q + 1n : q;
}

/** Floor(a / b) as integer BigInt. */
export function divDecFloorInt(a: Decimal, b: Decimal): bigint {
	if (b.value === 0n) throw new RangeError("Decimal division by zero");
	const { aVal, bVal } = alignDecimals(a, b);
	return divFloorBigInt(aVal, bVal);
}

/** Ceil(a / b) as integer BigInt. */
export function divDecCeilInt(a: Decimal, b: Decimal): bigint {
	if (b.value === 0n) throw new RangeError("Decimal division by zero");
	const { aVal, bVal } = alignDecimals(a, b);
	return divCeilBigInt(aVal, bVal);
}

/** Floor a decimal value to an integer multiple of positive step. */
export function floorToStep(value: Decimal, step: Decimal): Decimal {
	if (step.value <= 0n) throw new RangeError("Step must be positive");
	const n = divDecFloorInt(value, step);
	return mulDecInt(step, n);
}

/** Ceil a decimal value to an integer multiple of positive step. */
export function ceilToStep(value: Decimal, step: Decimal): Decimal {
	if (step.value <= 0n) throw new RangeError("Step must be positive");
	const n = divDecCeilInt(value, step);
	return mulDecInt(step, n);
}

export function gcdBigInt(a: bigint, b: bigint): bigint {
	let x = a < 0n ? -a : a;
	let y = b < 0n ? -b : b;
	while (y !== 0n) {
		const t = x % y;
		x = y;
		y = t;
	}
	return x;
}

export function lcmBigInt(a: bigint, b: bigint): bigint {
	if (a === 0n || b === 0n) return 0n;
	const x = a < 0n ? -a : a;
	const y = b < 0n ? -b : b;
	return (x / gcdBigInt(x, y)) * y;
}

export function formatDecimal(d: Decimal, maxFrac?: number): string {
	const norm = normalizeDecimal(d);
	const neg = norm.value < 0n;
	const absVal = neg ? -norm.value : norm.value;
	if (norm.scale === 0) {
		return `${neg ? "-" : ""}${absVal.toString()}`;
	}
	const str = absVal.toString().padStart(norm.scale + 1, "0");
	const intPart = str.slice(0, str.length - norm.scale);
	let fracPart = str.slice(str.length - norm.scale);
	if (typeof maxFrac === "number" && maxFrac >= 0 && fracPart.length > maxFrac) {
		fracPart = fracPart.slice(0, maxFrac).replace(/0+$/, "");
	} else {
		fracPart = fracPart.replace(/0+$/, "");
	}
	return fracPart ? `${neg ? "-" : ""}${intPart}.${fracPart}` : `${neg ? "-" : ""}${intPart}`;
}

export function decimalToNumber(d: Decimal): number {
	return Number(formatDecimal(d));
}

/** Positive weighted average for display. Never multiply this rounded ratio
 * back into quantity to recover cash flow. Keep the exact per-level sum. */
export function averagePrice(notional: Decimal, quantity: Decimal): string | null {
	if (quantity.value <= 0n) return null;
	const { aVal, bVal } = alignDecimals(notional, quantity);
	const scale = 48;
	return formatDecimal({ value: (aVal * pow10(scale) + bVal / 2n) / bVal, scale });
}

export function takerFeeUsdt(notional: Decimal, feeBps: number): number {
	const product = mulDec(notional, parseDecimal(Math.max(0, feeBps)));
	return Number(decimalToNumber({ value: product.value, scale: product.scale + 4 }).toFixed(6));
}
