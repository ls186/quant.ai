import type { IExchangeClient, FundingRateHistoryPoint } from "./exchangeClient";
import { binancePrivateRestBaseUrl } from "./binanceEndpointConfig";
import { createLogger } from "../utils/loggerUtils";

const logger = createLogger({ name: "funding-crowding-filter", level: "info" });

export type FundingCrowdingMode = "off" | "z_block" | "abs_block" | "z_half";

export interface FundingRatePoint {
  t: number;
  r: number;
}

export interface FundingCrowdingStats {
  symbol: string;
  latestRate: number;
  latestTime: number;
  mean30d: number;
  std30d: number;
  zScore: number;
  sampleCount: number;
}

export interface FundingCrowdingConfig {
  mode?: FundingCrowdingMode;
  zThreshold?: number;
  minDirectionalRate?: number;
  maxAbsRate?: number;
  halfSizeZThreshold?: number;
}

export interface FundingCrowdingDecision {
  allowed: boolean;
  riskScale: number;
  mode: FundingCrowdingMode;
  directionalRate: number | null;
  directionalZScore: number | null;
  reason: string;
  stats: FundingCrowdingStats | null;
}

const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000;
const fundingCache = new Map<string, { stats: FundingCrowdingStats; fetchedAt: number }>();

export function normalizeFundingCrowdingMode(raw: unknown, fallback: FundingCrowdingMode = "z_block"): FundingCrowdingMode {
  const v = String(raw ?? "").trim().toLowerCase();
  if (v === "off" || v === "false" || v === "none" || v === "0") return "off";
  if (v === "z_block" || v === "zblock" || v === "z_2.0_block") return "z_block";
  if (v === "abs_block" || v === "abs" || v === "abs_0.04") return "abs_block";
  if (v === "z_half" || v === "zhalf" || v === "z_1.8_half") return "z_half";
  return fallback;
}

export function normalizeFundingHistoryPoints(rows: Array<FundingRateHistoryPoint | FundingRatePoint>): FundingRatePoint[] {
  const byTime = new Map<number, number>();
  for (const row of rows || []) {
    if (!row || typeof row !== "object") continue;
    const rawT = Number((row as any).t ?? (row as any).fundingTime ?? (row as any).time ?? (row as any).timestamp);
    const rawR = Number((row as any).r ?? (row as any).fundingRate ?? (row as any).realizedRate ?? (row as any).rate ?? (row as any).funding_rate);
    if (!Number.isFinite(rawT) || rawT <= 0 || !Number.isFinite(rawR)) continue;
    const tMs = rawT < 1e12 ? rawT * 1000 : rawT;
    byTime.set(tMs, rawR);
  }
  return [...byTime.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([t, r]) => ({ t, r }));
}

/**
 * Compute causal rolling 90-settlement (~30 day) funding rate statistics.
 * Uses the prior up to 90 settlements strictly before the latest observation
 * so the latest point's Z-score is never contaminated by itself.
 */
export function computeFundingCrowdingStats(
  symbol: string,
  rows: Array<FundingRateHistoryPoint | FundingRatePoint>,
  windowSize = 90,
): FundingCrowdingStats | null {
  const points = normalizeFundingHistoryPoints(rows);
  if (!points.length) return null;

  const latest = points[points.length - 1];
  const history = points.slice(Math.max(0, points.length - 1 - windowSize), points.length - 1);
  const sampleCount = history.length;

  let mean30d = 0;
  let std30d = 0;
  let zScore = 0;

  if (sampleCount >= 20) {
    mean30d = history.reduce((sum, p) => sum + p.r, 0) / sampleCount;
    const variance = history.reduce((sum, p) => sum + (p.r - mean30d) ** 2, 0) / sampleCount;
    std30d = Math.sqrt(variance);
    zScore = std30d > 1e-7 ? (latest.r - mean30d) / std30d : 0;
  } else if (sampleCount > 0) {
    mean30d = history.reduce((sum, p) => sum + p.r, 0) / sampleCount;
  }

  return {
    symbol: symbol.trim().toUpperCase().replace(/_?USDT$/i, ""),
    latestRate: latest.r,
    latestTime: latest.t,
    mean30d,
    std30d,
    zScore,
    sampleCount,
  };
}

/**
 * Evaluate directional funding crowding risk for a trend entry.
 * 3-year 16-coin empirical proof:
 *  - On core 7 majors dual-4H: z_block (Z>2.0) lifts Calmar 2.80 -> 3.65, cuts MaxDD 11.4% -> 9.4%.
 *  - On out-of-sample 8 coins dual-4H: abs_block (|FR|>0.04%) doubles net PnL (+36.8U -> +71.8U) & cuts MaxDD 20.8% -> 17.3%.
 */
export function evaluateFundingCrowding(
  side: "long" | "short",
  stats: FundingCrowdingStats | null,
  cfg: FundingCrowdingConfig = {},
): FundingCrowdingDecision {
  const mode = normalizeFundingCrowdingMode(cfg.mode, "z_block");
  const zThreshold = Number.isFinite(Number(cfg.zThreshold)) ? Math.max(0.5, Number(cfg.zThreshold)) : 2.0;
  const halfSizeZThreshold = Number.isFinite(Number(cfg.halfSizeZThreshold)) ? Math.max(0.5, Number(cfg.halfSizeZThreshold)) : 1.8;
  const minDirectionalRate = Number.isFinite(Number(cfg.minDirectionalRate)) ? Math.max(0, Number(cfg.minDirectionalRate)) : 0.0001;
  const maxAbsRate = Number.isFinite(Number(cfg.maxAbsRate)) ? Math.max(0.0001, Number(cfg.maxAbsRate)) : 0.0004;

  if (!stats || mode === "off") {
    return {
      allowed: true,
      riskScale: 1,
      mode,
      directionalRate: stats ? (side === "long" ? stats.latestRate : -stats.latestRate) : null,
      directionalZScore: stats ? (side === "long" ? stats.zScore : -stats.zScore) : null,
      reason: mode === "off" ? "资金费率拥挤度滤网已关闭" : "暂无资金费率历史，默认放行",
      stats,
    };
  }

  const dirRate = side === "long" ? stats.latestRate : -stats.latestRate;
  const dirZ = side === "long" ? stats.zScore : -stats.zScore;
  const frPct = `${(stats.latestRate * 100).toFixed(4)}%`;
  const sideLabel = side === "long" ? "做多" : "做空";

  if (mode === "abs_block") {
    if (dirRate > maxAbsRate) {
      return {
        allowed: false,
        riskScale: 0,
        mode,
        directionalRate: dirRate,
        directionalZScore: dirZ,
        reason: `资金费率极度拥挤拦截（${sideLabel}同向费率 ${frPct} > ${(maxAbsRate * 100).toFixed(3)}%）`,
        stats,
      };
    }
  } else if (mode === "z_block") {
    if (dirRate > maxAbsRate) {
      return {
        allowed: false,
        riskScale: 0,
        mode,
        directionalRate: dirRate,
        directionalZScore: dirZ,
        reason: `资金费率绝对值拥挤拦截（${sideLabel}同向费率 ${frPct} > ${(maxAbsRate * 100).toFixed(3)}%，Z=${dirZ.toFixed(2)}）`,
        stats,
      };
    }
    if (dirZ > zThreshold && dirRate > minDirectionalRate) {
      return {
        allowed: false,
        riskScale: 0,
        mode,
        directionalRate: dirRate,
        directionalZScore: dirZ,
        reason: `资金费率 30D Z-Score 拥挤拦截（${sideLabel} Z=${dirZ.toFixed(2)} > ${zThreshold.toFixed(1)}，费率 ${frPct}）`,
        stats,
      };
    }
  } else if (mode === "z_half") {
    if ((dirZ > halfSizeZThreshold && dirRate > minDirectionalRate) || dirRate > maxAbsRate) {
      return {
        allowed: true,
        riskScale: 0.5,
        mode,
        directionalRate: dirRate,
        directionalZScore: dirZ,
        reason: `资金费率偏拥挤自动减半仓位（${sideLabel} Z=${dirZ.toFixed(2)}，费率 ${frPct}）`,
        stats,
      };
    }
  }

  return {
    allowed: true,
    riskScale: 1,
    mode,
    directionalRate: dirRate,
    directionalZScore: dirZ,
    reason: `资金费率正常（${frPct}，Z=${dirZ.toFixed(2)}）`,
    stats,
  };
}

export async function getSymbolFundingCrowding(
  rawSymbol: string,
  client?: IExchangeClient,
  options: { nowMs?: number; cacheTtlMs?: number; bypassCache?: boolean } = {},
): Promise<FundingCrowdingStats | null> {
  const symbol = String(rawSymbol || "").trim().toUpperCase().replace(/_?USDT$/i, "");
  if (!symbol) return null;

  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  if (!options.bypassCache) {
    const cached = fundingCache.get(symbol);
    if (cached && nowMs - cached.fetchedAt < ttlMs) {
      return cached.stats;
    }
  }

  try {
    let rows: Array<FundingRateHistoryPoint | FundingRatePoint> = [];
    if (client && typeof client.getFundingRateHistory === "function") {
      rows = await client.getFundingRateHistory(`${symbol}_USDT`, { limit: 92 });
    } else {
      const fapiBase = binancePrivateRestBaseUrl(process.env.BINANCE_USE_TESTNET === "true");
      const url = `${fapiBase}/fapi/v1/fundingRate?symbol=${encodeURIComponent(symbol)}USDT&limit=92`;
      const resp = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (resp.ok) {
        const parsed = await resp.json();
        if (Array.isArray(parsed)) rows = parsed;
      }
    }
    const stats = computeFundingCrowdingStats(symbol, rows);
    if (stats) {
      fundingCache.set(symbol, { stats, fetchedAt: nowMs });
    }
    return stats;
  } catch (err) {
    logger.warn({ symbol, err: String(err) }, "读取 30D 资金费率历史失败，降级跳过拥挤度过滤");
    return null;
  }
}

export function clearFundingCrowdingCache(): void {
  fundingCache.clear();
}
