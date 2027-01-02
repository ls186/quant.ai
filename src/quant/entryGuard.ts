import type { IExchangeClient } from "../services/exchangeClient";
import { OrderNotSubmittedError, TradingInstrumentUnavailableError } from "../services/orderSubmissionError";
import type { QuantConfig, QuantSignal } from "./strategies";

export class QuantEntryBlockedError extends Error {
  constructor(public readonly reasonCode: string, message: string, public readonly evidence: unknown) {
    super(message);
    this.name = "QuantEntryBlockedError";
  }
}

export type EntryDeviationLimits = { maxDeviationBps: number; maxFavorableDeviationBps?: number };

export function quantEntryDeviationLimits(signal: Pick<QuantSignal, "stopPct" | "validation" | "strategy" | "regime" | "side">,
  execution: QuantConfig["execution"], environment: string): EntryDeviationLimits {
  const stopBps = signal.stopPct * 10000;
  const maxDeviationBps = Math.min(20, signal.stopPct * 5000);
  if (!signal.validation && stopBps >= 50 &&
      signal.strategy !== "volatility_breakout" && signal.strategy !== "minute_scalp") {
    // Retain at least max(25 bps, 50% of stop distance) to the fixed anchor stop so favorable
    // drift does not collapse stop room into noise or inflate quantRiskMargin sizing.
    const favorableLimit = Math.min(35, stopBps - Math.max(25, stopBps * 0.5));
    return favorableLimit > maxDeviationBps ? { maxDeviationBps, maxFavorableDeviationBps: favorableLimit } : { maxDeviationBps };
  }
  if (execution !== "testnet" || !environment.startsWith("okx:testnet:") ||
      signal.validation !== "testnet_cadence" || signal.strategy !== "trend_pullback" ||
      signal.regime !== (signal.side === "long" ? "trend_up" : "trend_down"))
    return { maxDeviationBps };
  const favorableLimit = Math.min(30, stopBps - Math.max(10, stopBps / 4));
  return favorableLimit > maxDeviationBps ? { maxDeviationBps, maxFavorableDeviationBps: favorableLimit } : { maxDeviationBps };
}

export function entryDeviationLimit(reference: number, executable: number, side: "long" | "short", limits: EntryDeviationLimits) {
  const favorable = side === "long" ? executable < reference : executable > reference;
  return favorable ? limits.maxFavorableDeviationBps ?? limits.maxDeviationBps : limits.maxDeviationBps;
}

export function quantSignalTimingBlock(signal: {entry:number;side:"long"|"short";stopPct:number;barClose:number;expiresAt:number},
  book: {bid:number;ask:number}, now: number, limits: EntryDeviationLimits = {maxDeviationBps:Math.min(20, signal.stopPct * 5000)}) {
  const executable = signal.side === "long" ? book.ask : book.bid;
  const deviationBps = Math.abs(executable / signal.entry - 1) * 10000;
  const maxDeviationBps = entryDeviationLimit(signal.entry, executable, signal.side, limits);
  const evidence = {observedAt:now,barClose:signal.barClose,expiresAt:signal.expiresAt,ageMs:now-signal.barClose,
    reference:signal.entry,executable,deviationBps,maxDeviationBps};
  if (now >= signal.expiresAt) return {reasonCode:"quant_signal_expired",message:`量化信号已过期：年龄 ${evidence.ageMs}ms，截止 ${signal.expiresAt}`,evidence};
  if (!Number.isFinite(deviationBps) || deviationBps > maxDeviationBps)
    return {reasonCode:"quant_signal_price_deviation",message:`量化参考价偏离：${deviationBps.toFixed(3)}/${maxDeviationBps} bps`,evidence};
  return undefined;
}

/** Only a measurable execution constraint is a normal refusal. Invalid books remain errors. */
export function isLiquidityRejection(code: string) {
  return code === "scanner_execution_depth" || code === "scanner_execution_spread" || code === "scanner_execution_price_gap";
}

export const QUANT_PAPER_DYNAMIC_DEPTH_MIN_USDT = 30_000;
export const QUANT_PAPER_DYNAMIC_DEPTH_NOTIONAL_MULT = 50;

/**
 * Live and testnet always enforce the exact configured minDepthUsdt.
 * For paper evaluation, when explicitly enabled (QUANT_PAPER_DYNAMIC_DEPTH_FLOOR=true),
 * scale the 10bps depth floor proportionally to simulated trade notional (min 30,000 USDT,
 * never higher than config.minDepthUsdt). Pass zero for pre-allocation screening
 * and the contract-rounded fill notional for the final gate.
 */
export function effectiveQuantMinDepthUsdt(
  config: Pick<QuantConfig, "execution" | "minDepthUsdt" | "marginUsdt" | "leverage"> & Partial<Pick<QuantConfig, "timeframe">>,
  dynamicPaperFloor = false,
  notional = config.marginUsdt * config.leverage,
): number {
  if (config.execution !== "paper" || !dynamicPaperFloor || (config.timeframe && config.timeframe !== "15m") ||
      !Number.isFinite(notional) || notional < 0) return config.minDepthUsdt;
  const dynamicFloor = Math.max(
    QUANT_PAPER_DYNAMIC_DEPTH_MIN_USDT,
    Math.ceil(notional * QUANT_PAPER_DYNAMIC_DEPTH_NOTIONAL_MULT),
  );
  return Math.min(config.minDepthUsdt, dynamicFloor);
}

export function liquidityMessage(
  book: { spreadBps?: number; depthUsdt?: number; deviationBps?: number; maxDeviationBps?: number;
    sampling: { levels: number; windowEdgeReached: boolean } },
  side: "long" | "short",
  limits: { maxSpreadBps: number; minDepthUsdt: number; maxDeviationBps?: number },
) {
  const value = (n: number | undefined, digits: number) => Number.isFinite(n) ? n!.toFixed(digits) : "不可用";
  const state = (n: number | undefined, pass: boolean) => !Number.isFinite(n) ? "不可核验" : pass ? "通过" : "未通过";
  const parts = [
    `价差${state(book.spreadBps, book.spreadBps! <= limits.maxSpreadBps)}：${value(book.spreadBps, 3)}/${limits.maxSpreadBps} bps`,
    `${side === "long" ? "卖侧" : "买侧"} 10bps 深度${state(book.depthUsdt, book.depthUsdt! >= limits.minDepthUsdt)}：${value(book.depthUsdt, 2)}/${limits.minDepthUsdt} USDT`,
  ];
  if (limits.maxDeviationBps !== undefined) {
    const maxDeviationBps = book.maxDeviationBps ?? limits.maxDeviationBps;
    parts.push(`参考价偏离${state(book.deviationBps, book.deviationBps! <= maxDeviationBps)}：${value(book.deviationBps, 3)}/${maxDeviationBps.toFixed(3)} bps`);
  }
  return `${parts.join("；")}（读取 ${book.sampling.levels} 档，${book.sampling.windowEdgeReached ? "覆盖窗口边界" : "未到窗口边界"}）`;
}

/** Read-only eligibility check before strategy selection; never used for exits. */
type InstrumentBlock = {reasonCode:string;availability:'unavailable'|'unknown';message:string;checkedAt:number;retryAt?:number};
const excludedInstruments = new WeakMap<object, Map<string, InstrumentBlock>>();
export async function quantInstrumentBlock(client: Pick<IExchangeClient, "assertTradingInstrumentAvailable">, contract: string, execution: string, scope = execution) {
  if (execution === "paper" || !client.assertTradingInstrumentAvailable) return undefined;
  const cache = excludedInstruments.get(client) || new Map<string, InstrumentBlock>();
  excludedInstruments.set(client,cache);
  const key = `${scope}:${contract}`, cached = cache.get(key), now = Date.now();
  if (cached?.retryAt && now < cached.retryAt) return cached;
  cache.delete(key);
  try {
    await client.assertTradingInstrumentAvailable(contract);
    return undefined;
  } catch (error) {
    const cause = error instanceof OrderNotSubmittedError ? error.cause : error;
    const definite = cause instanceof TradingInstrumentUnavailableError;
    const minutes = Number(process.env.QUANT_UNAVAILABLE_INSTRUMENT_RETRY_MINUTES || 60);
    const ttl = (Number.isFinite(minutes) && minutes > 0 ? Math.min(240,minutes) : 60)*60000;
    const block: InstrumentBlock = {reasonCode:definite?"trading_instrument_unavailable":"trading_instrument_check_failed",
      availability:definite?'unavailable':'unknown',
      message:`${definite?'当前交易环境合约明确不可用':'当前交易环境合约核验失败，可用性未知'}：${error instanceof Error ? error.message : String(error)}`,
      checkedAt:now,...(definite ? {retryAt:now+ttl} : {})};
    if (definite) {
      if (cache.size >= 512) cache.delete(cache.keys().next().value!);
      cache.set(key,block);
    }
    return block;
  }
}

/** Unknown submissions and post-fill failures must retain their original recovery semantics. */
export function quantLiquidityBlockResult(error: unknown, uncertain: boolean) {
  if(error instanceof OrderNotSubmittedError) error=error.cause;
  if (!(error instanceof QuantEntryBlockedError) || uncertain) return undefined;
  if(error.reasonCode==='quant_entry_estimate_rejected' &&
    (error.evidence as {stage?:string}|undefined)?.stage==='confirmed_fill') return undefined;
  return { success: false, reasonCode: error.reasonCode, message: `开仓已拦截：${error.message}`, evidence: error.evidence };
}
