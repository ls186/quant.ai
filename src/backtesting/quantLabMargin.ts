import * as runtime from "../utils/runtimeConfig";

export interface ReplayLimits {
  /** Fraction of equity. Explicit replay limits may only tighten admission. */
  grossMarginLimit?: number;
  marginSnapshot?: { combined: number; crypto: number; side: number };
  maxTotalMarginUsdt?: number;
  maxNetSideNotionalMult?: number;
}

function combinedRatio(value: unknown) {
  if ((typeof value !== "number" && typeof value !== "string") ||
      !/^(?:0?\.\d+|1(?:\.0+)?)$/.test(String(value).trim()) ||
      !(Number(value) >= 0.1 && Number(value) <= 1)) throw Error("联合保证金上限必须为 0.1 到 1 的比例");
  return Number(value);
}

function ratio(value: unknown) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(1, Math.max(0.1, n)) : 0.9;
}

function sideLimit(...values: unknown[]) {
  const limits = values.map(Number).filter(n => Number.isFinite(n) && n > 0);
  return limits.length ? Math.min(...limits) : 0;
}

// Validation may run before asynchronous config resolution. Do not bake in environment
// defaults here, otherwise a stale environment value can override a saved runtime key.
export function requestedLimits(input: ReplayLimits): ReplayLimits {
  const { grossMarginLimit, maxNetSideNotionalMult, maxTotalMarginUsdt, marginSnapshot } = input;
  return { grossMarginLimit, maxNetSideNotionalMult, maxTotalMarginUsdt, marginSnapshot };
}

export function replayLimits(input: ReplayLimits) {
  const source = input.marginSnapshot;
  const marginSnapshot = {
    combined: combinedRatio(source ? source.combined : process.env.ACCOUNT_GLOBAL_MAX_COMBINED_MARGIN_PCT ?? "0.90"),
    crypto: ratio(source?.crypto ?? process.env.CRYPTO_GLOBAL_MAX_GROSS_MARGIN_PCT),
    side: sideLimit(source?.side ?? process.env.CRYPTO_GLOBAL_MAX_NET_SIDE_NOTIONAL_MULT),
  };
  const requested = input.grossMarginLimit ?? 1;
  const absolute = input.maxTotalMarginUsdt;
  return {
    marginSnapshot,
    grossMarginLimit: Math.min(0.9, marginSnapshot.combined, marginSnapshot.crypto,
      Number.isFinite(requested) ? Math.max(0, requested) : 0),
    maxNetSideNotionalMult: sideLimit(input.maxNetSideNotionalMult, marginSnapshot.side),
    ...(absolute === undefined ? {} : { maxTotalMarginUsdt: Number.isFinite(absolute) ? Math.max(0, absolute) : 0 }),
  };
}

type ConfigDb = NonNullable<Parameters<typeof runtime.getRuntimeStringUncached>[2]>;

async function combinedLimit(db: ConfigDb) {
  // 863d28b supplies the strict reader. The standalone efcb0308 branch only has the uncached API.
  if ("readCombinedMarginLimit" in runtime && typeof runtime.readCombinedMarginLimit === "function") {
    return combinedRatio(await runtime.readCombinedMarginLimit(db));
  }
  const key = "ACCOUNT_GLOBAL_MAX_COMBINED_MARGIN_PCT";
  // The legacy getter substitutes its default for an empty override and the environment
  // for SQL NULL. Distinguish those from a genuinely absent row.
  let missing = false;
  const raw = await runtime.getRuntimeStringUncached(key, "", {
    async execute(statement) {
      const result = await db.execute(statement);
      missing = result.rows.length === 0;
      if (!missing) combinedRatio(result.rows[0].value);
      return result;
    },
  });
  return combinedRatio(missing && process.env[key] === undefined ? "0.90" : raw);
}

export async function runtimeReplayLimits(input: ReplayLimits, db: ConfigDb): Promise<ReplayLimits> {
  const [combined, crypto, side] = await Promise.all([
    combinedLimit(db),
    runtime.getRuntimeNumber("CRYPTO_GLOBAL_MAX_GROSS_MARGIN_PCT", 0.9),
    runtime.getRuntimeNumber("CRYPTO_GLOBAL_MAX_NET_SIDE_NOTIONAL_MULT", 0),
  ]);
  return replayLimits({
    ...input,
    marginSnapshot: { combined, crypto: ratio(crypto), side: sideLimit(side) },
  });
}

type Side = "long" | "short";
interface Exposure {
  side: Side;
  notional: number;
  leverage: number;
}
interface Position extends Exposure {
  symbol: string;
  entryPrice: number;
  remFrac?: number;
  realizedPnl?: number;
  accFunding?: number;
}

export function createReplayMargin(
  config: ReplayLimits, balance: () => number,
  positions: ReadonlyMap<string, Position>, orders: ReadonlyMap<string, Exposure> = new Map(),
) {
  const limits = replayLimits(config);
  const cap = limits.grossMarginLimit;
  const marks = new Map<string, number>();
  let peak = 0;
  let admissionPeak = 0;

  function snapshot(side?: Side) {
    let equity = balance(), riskEquity = equity, used = 0, sameSide = 0;
    for (const p of positions.values()) {
      const remaining = p.notional * (p.remFrac ?? 1);
      const marked = remaining * ((marks.get(p.symbol) ?? p.entryPrice) / p.entryPrice);
      // Never finance new orders with unrealized gains or release the entry reserve on a price decline.
      const pnl = (p.side === "long" ? 1 : -1) * (marked - remaining)
        + (p.realizedPnl ?? 0) + (p.accFunding ?? 0);
      equity += pnl;
      riskEquity += Math.min(0, pnl);
      const exposure = Math.max(remaining, marked);
      used += exposure / p.leverage;
      if (side === p.side) sameSide += exposure;
    }
    for (const order of orders.values()) {
      used += order.notional / order.leverage;
      if (side === order.side) sameSide += order.notional;
    }
    // Model all resting orders as frozen once. No exchange available balance exists in a replay.
    return { equity, riskEquity, used, sameSide };
  }

  function budget(side: Side, leverage: number) {
    const { riskEquity: equity, used, sameSide } = snapshot(side);
    const margin = Math.min(equity * cap, limits.maxTotalMarginUsdt ?? Infinity) - used;
    const sideRoom = limits.maxNetSideNotionalMult ? equity * limits.maxNetSideNotionalMult - sameSide : Infinity;
    const notional = Math.min(margin * leverage, sideRoom);
    return Number.isFinite(notional) && equity > 0 && leverage >= 1
      ? { equity, notional: Math.max(0, notional) } : { equity: 0, notional: 0 };
  }

  function record(extraMargin = 0) {
    const { equity, used } = snapshot();
    if (equity <= 0) return;
    const pct = (used + extraMargin) / equity * 100;
    peak = Math.max(peak, pct);
    if (extraMargin > 0) admissionPeak = Math.max(admissionPeak, pct);
  }

  return {
    budget, record, marks, limits,
    summary: () => ({
      grossMarginLimitPct: Number((cap * 100).toFixed(4)),
      maxAdmissionMarginPct: Number(admissionPeak.toFixed(2)),
      maxGrossMarginPct: Number(peak.toFixed(2)),
    }),
  };
}
