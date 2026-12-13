/**
 * 统一缓存工具
 * - 资金费率/未平仓量等数据统一维护缓存，提供TTL失效与读取接口
 * - 便于各模块（风险协调器、市场工具、调度器）统一复用，减少重复请求
 */
import { createLogger } from "../utils/loggerUtils";

const logger = createLogger({ name: "cache-tools", level: "info" });

let fundingRateTtlOverride: number | undefined;
let openInterestTtlOverride: number | undefined;

// 环境变量配置TTL（毫秒），实时读取以支持高级配置线上重载
function fundingRateTtlMs(): number {
  if (fundingRateTtlOverride !== undefined) return fundingRateTtlOverride;
  const parsed = Number.parseInt(process.env.FUNDING_RATE_CACHE_TTL_MS || "300000", 10);
  return Math.max(30_000, Number.isFinite(parsed) ? parsed : 300_000);
}
function openInterestTtlMs(): number {
  if (openInterestTtlOverride !== undefined) return openInterestTtlOverride;
  const parsed = Number.parseInt(process.env.OPEN_INTEREST_CACHE_TTL_MS || "300000", 10);
  return Math.max(30_000, Number.isFinite(parsed) ? parsed : 300_000);
}

type CacheEntry = { value: number; ts: number };

// 独立缓存Map（按数据类型分开）
const fundingRateCache = new Map<string, CacheEntry>();
const openInterestCache = new Map<string, CacheEntry>();

// 通用读取函数（中文注释）
function getFresh(map: Map<string, CacheEntry>, key: string, ttlMs: number): number | null {
  const e = map.get(key);
  if (!e) return null;
  const fresh = Date.now() - e.ts < ttlMs;
  return fresh && Number.isFinite(e.value) ? e.value : null;
}

// 通用写入函数
function setEntry(map: Map<string, CacheEntry>, key: string, value: number): void {
  map.set(key, { value, ts: Date.now() });
}

// ===== 资金费率缓存API =====
export function getFundingRateFromCache(symbol: string): number | null {
  return getFresh(fundingRateCache, symbol, fundingRateTtlMs());
}

export function setFundingRateCache(symbol: string, value: number): void {
  if (Number.isFinite(value)) setEntry(fundingRateCache, symbol, value);
}

// ===== 未平仓量缓存API =====
export function getOpenInterestFromCache(symbol: string): number | null {
  return getFresh(openInterestCache, symbol, openInterestTtlMs());
}

export function setOpenInterestCache(symbol: string, value: number): void {
  setEntry(openInterestCache, symbol, value);
}

function statsFor(map: Map<string, CacheEntry>, ttlMs: number) {
  const now = Date.now();
  const entries = Array.from(map.values());
  return {
    total: entries.length,
    fresh: entries.filter((entry) => now - entry.ts < ttlMs).length,
    stale: entries.filter((entry) => now - entry.ts >= ttlMs).length,
    oldestAgeMs: entries.length ? Math.max(...entries.map((entry) => now - entry.ts)) : null,
    ttlMs,
  };
}

export function getDerivativeCacheStats() {
  return {
    fundingRate: statsFor(fundingRateCache, fundingRateTtlMs()),
    openInterest: statsFor(openInterestCache, openInterestTtlMs()),
  };
}

// 可选：导出TTL，便于外部日志打印或策略调整
export const CACHE_TTLS = {
  get fundingRate() { return fundingRateTtlMs(); },
  get openInterest() { return openInterestTtlMs(); },
};

// 运行时更新TTL（用于前端配置覆盖）
export function setFundingRateTTL(ms: number): void {
  const v = Math.max(30_000, Number(ms) || 0);
  fundingRateTtlOverride = v;
}

export function setOpenInterestTTL(ms: number): void {
  const v = Math.max(30_000, Number(ms) || 0);
  openInterestTtlOverride = v;
}

// 调试日志：可选的状态输出（按需调用）
export function logCacheStatus(): void {
  logger.info(`Cache状态：FR=${fundingRateCache.size} 条，OI=${openInterestCache.size} 条`);
}

