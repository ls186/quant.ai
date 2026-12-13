import { volatilityFromMarket, trendFromCandles } from "../quant/monitorMarketMath";
/**
 * 共享监控工具：波动率、冷却与互斥、最小持仓等
 */

import type { StrategyParams } from "../strategies/types";
import { sharedMarketDataCache } from "../services/SharedMarketDataCache";

// 共享互斥集合（跨模块）
export const globalBusySymbols: Set<string> = (globalThis as any).__nof1_busy_symbols || ((globalThis as any).__nof1_busy_symbols = new Set<string>());
const globalBusySymbolLocks: Map<string, { owner: string; acquiredAt: number; expiresAt: number }> =
  (globalThis as any).__nof1_busy_symbol_locks || ((globalThis as any).__nof1_busy_symbol_locks = new Map());
const DEFAULT_ACTION_LOCK_TTL_MS = 30_000;

// 共享冷却时间戳（跨模块）
export const actionCooldownTimestamps: Map<string, number> = (globalThis as any).__nof1_cooldown_ts || ((globalThis as any).__nof1_cooldown_ts = new Map<string, number>());

export interface SymbolActionLock {
  symbol: string;
  owner: string;
  acquiredAt: number;
  expiresAt: number;
}

export function tryAcquireSymbolActionLock(
  symbol: string,
  owner: string,
  ttlMs: number = DEFAULT_ACTION_LOCK_TTL_MS,
): SymbolActionLock | null {
  const now = Date.now();
  const existing = globalBusySymbolLocks.get(symbol);
  if (existing && now < (existing.expiresAt ?? existing.acquiredAt + DEFAULT_ACTION_LOCK_TTL_MS)) {
    globalBusySymbols.add(symbol);
    return null;
  }
  if (existing) {
    globalBusySymbolLocks.delete(symbol);
  }

  globalBusySymbols.add(symbol);
  const lock = { symbol, owner, acquiredAt: now, expiresAt: now + Math.max(0, ttlMs) };
  globalBusySymbolLocks.set(symbol, lock);
  return lock;
}

export function releaseSymbolActionLock(lock: SymbolActionLock): void {
  const existing = globalBusySymbolLocks.get(lock.symbol);
  if (existing && existing.owner === lock.owner && existing.acquiredAt === lock.acquiredAt) {
    globalBusySymbolLocks.delete(lock.symbol);
    globalBusySymbols.delete(lock.symbol);
  }
}

// ── K线与ticker缓存：减少各监控器对交易所 API 的重复调用 ──────────────────
// 问题背景：riskCoordinator 每10秒串行执行5个监控器，每个监控器对每个持仓都会调用
//   getFuturesCandles + getFuturesTicker（用于ATR计算），5个持仓×4个监控器 = 20次重复请求。
// 解决方案：同一(合约+周期+数量)在 TTL 内直接复用，可节省约75%的 API 调用。
// 注意：该缓存仅用于 ATR/趋势强度计算，不用于止损/止盈价格判断
//       （止损判断应使用持仓快照中的 markPrice，由 riskCoordinator 统一采集）
type _CacheEntry<T> = { data: T; ts: number };
const _candleCache: Map<string, _CacheEntry<any[]>> =
  (globalThis as any).__nof1_candle_cache || ((globalThis as any).__nof1_candle_cache = new Map());
const _tickerCache: Map<string, _CacheEntry<any>> =
  (globalThis as any).__nof1_ticker_cache || ((globalThis as any).__nof1_ticker_cache = new Map());
const CANDLE_CACHE_TTL_MS = 30_000; // 30秒：1h K线在一个调度窗口内安全复用
const TICKER_CACHE_TTL_MS =  5_000; // 5秒：ticker仅用于ATR百分比计算，精度足够

/**
 * 带缓存的 K线获取：同一合约+周期+数量在 TTL 内直接复用缓存
 * 显著减少监控器循环内的重复 API 请求
 */
export async function getCachedCandles(
  exchangeClient: any,
  contract: string,
  period: string,
  limit: number,
): Promise<any[]> {
  const key = `${contract}:${period}:${limit}`;
  const now = Date.now();
  const hit = _candleCache.get(key);
  if (hit && now - hit.ts < CANDLE_CACHE_TTL_MS) return hit.data;
  let data: any[];
  try {
    data = await sharedMarketDataCache.getCandles(contract, period, limit, exchangeClient);
  } catch {
    data = await exchangeClient.getFuturesCandles(contract, period, limit);
  }
  _candleCache.set(key, { data, ts: now });
  return data;
}

/**
 * 带缓存的 ticker 获取：仅用于 ATR 百分比计算
 * 止损/止盈的实时价格判断请使用持仓快照中的 markPrice
 */
export async function getCachedTicker(
  exchangeClient: any,
  contract: string,
): Promise<any> {
  const now = Date.now();
  const hit = _tickerCache.get(contract);
  if (hit && now - hit.ts < TICKER_CACHE_TTL_MS) return hit.data;
  let data: any;
  try {
    const ticker = await sharedMarketDataCache.getTicker(contract, exchangeClient);
    data = {
      ...ticker,
      last: String(ticker.price),
      markPrice: String(ticker.price),
    };
  } catch {
    data = await exchangeClient.getFuturesTicker(contract);
  }
  _tickerCache.set(contract, { data, ts: now });
  return data;
}

/**
 * 清除指定合约的 K线与 ticker 缓存（如平仓后强制刷新），不传参数则清全部
 */
export function clearMonitoringCache(contract?: string): void {
  if (contract) {
    for (const key of _candleCache.keys()) {
      if (key.startsWith(`${contract}:`)) _candleCache.delete(key);
    }
    _tickerCache.delete(contract);
    sharedMarketDataCache.clear(contract);
  } else {
    _candleCache.clear();
    _tickerCache.clear();
    sharedMarketDataCache.clear();
  }
}

export type MonitorKind = "partialProfit" | "trailingStop" | "stopLoss" | "pyramidAdd" | "dynamicReduce";

/**
 * 读取策略配置中的最小持仓时长（毫秒）
 * [2025-12-12 优化] 提高默认值，避免刚开仓就立即触发减仓
 * - partialProfit: 默认5分钟（300秒）
 * - trailingStop: 默认3分钟（180秒）
 * - stopLoss: 默认30秒（紧急止损需要快速响应）
 * - pyramidAdd: 默认10分钟（600秒）- 加仓需要观察趋势确立
 * - dynamicReduce: 默认5分钟（300秒）- 主动减仓需要确认趋势反转
 */
export function getMinHoldMs(params: StrategyParams, kind: MonitorKind): number {
  // 中文注释：优化默认值，各监控类型需要不同的观察窗口
  const defaults: Record<MonitorKind, number> = {
    partialProfit: 300_000,  // 5分钟：分批止盈需要足够的价格运动空间
    trailingStop: 180_000,   // 3分钟：移动止盈需要观察趋势稳定性
    stopLoss: 30_000,        // 30秒：紧急止损需要快速响应
    pyramidAdd: 600_000,     // 10分钟：金字塔加仓需要趋势确立
    dynamicReduce: 300_000,  // 5分钟：主动减仓需要确认趋势反转
  };
  const def = defaults[kind];
  const m = params.monitoringConfig?.minHoldMs;
  if (!m) return def;
  if (kind === "partialProfit") return m.partialProfit ?? def;
  if (kind === "trailingStop") return m.trailingStop ?? def;
  if (kind === "stopLoss") return m.stopLoss ?? def;
  // 中文注释：动态仓位调整的最小持仓时长（pyramidAdd 和 dynamicReduce）
  // 如果没有专门配置，使用相应的后备值
  if (kind === "pyramidAdd") return m.pyramidAdd ?? def;
  if (kind === "dynamicReduce") return m.dynamicReduce ?? def;
  return def;
}

/** 读取策略配置中的冷却时间（毫秒） */
export function getCooldownMs(params: StrategyParams): number {
  return params.monitoringConfig?.cooldownMs ?? 3000;
}

/** 读取移动止盈前的止损优先缓冲（百分点） */
export function getStopLossPriorityBuffer(params: StrategyParams): number {
  return params.monitoringConfig?.stopLossPriorityBuffer ?? 0.2;
}

/** 是否处于冷却期 */
export function inCooldown(symbol: string, cooldownMs: number, now: number = Date.now()): boolean {
  if (!Number.isFinite(cooldownMs) || cooldownMs <= 0) return false;
  const last = actionCooldownTimestamps.get(symbol) || 0;
  if (!Number.isFinite(last) || last <= 0) return false;
  const elapsed = now - last;
  if (elapsed < 0) {
    // 中文注释：系统时间回拨或热重载残留未来时间戳时，不能让异常冷却拦截止损。
    actionCooldownTimestamps.delete(symbol);
    return false;
  }
  return elapsed < cooldownMs;
}

/** 标记进入冷却期 */
export function markCooldown(symbol: string): void {
  actionCooldownTimestamps.set(symbol, Date.now());
}

/**
 * 计算ATR百分比与波动率因子
 * - 依据策略配置的ATR高/低阈值与对应因子
 */
export async function computeVolatility(
  exchangeClient: any,
  contract: string,
  params: StrategyParams,
  kind: MonitorKind,
): Promise<{ atrPercent: number; factor: number }> {
  const period = params.monitoringConfig?.atr?.period ?? "1h";
  const window = params.monitoringConfig?.atr?.window ?? 14;
  const limit = Math.max(window + 16, 30);
  const candles1h = await getCachedCandles(exchangeClient, contract, period, limit);
  const ticker = await getCachedTicker(exchangeClient, contract);
  const current = Number.parseFloat(ticker.last || ticker.markPrice || "0");
  return volatilityFromMarket(candles1h,current,params,kind);
}

// 中文注释：计算趋势强度分数（0-1）与方向，并返回数据是否充足的标记（dataReady）
export async function computeTrendStrength(
  exchangeClient: any,
  contract: string,
  period: string = "1h",
): Promise<{ score: number; isUp: boolean; dataReady: boolean }> {
  const candles = await getCachedCandles(exchangeClient, contract, period, 120);
  return trendFromCandles(candles);
}
