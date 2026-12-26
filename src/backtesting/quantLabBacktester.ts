import { createReplayMargin, requestedLimits, runtimeReplayLimits, type ReplayLimits } from "./quantLabMargin";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Client } from "@libsql/client";
import { createClient } from "../database/runtimeClient";
import { binancePrivateRestBaseUrl } from "../services/binanceEndpointConfig";
import {
  evaluate4hEma20PullbackSetup,
  evaluate4hKeltnerBreakoutSetup,
  evaluate4hKeltnerTrailPlan,
  precompute4hSliceIndicators,
  precomputeBtcMacro,
  type MidTerm4hKeltnerSetupResult,
  type MidTerm4hSetupResult,
  type PrecomputedBtcMacro,
} from "../services/midTermTrendEngine";
import {
  evaluateFundingCrowding,
  normalizeFundingCrowdingMode,
  type FundingCrowdingMode,
  type FundingRatePoint,
} from "../services/fundingCrowdingFilter";
import { computeWilderAdx14 } from "../quant/regimeQuality";
import {
  computeTripleBarrierSample,
  summarizeTripleBarrier,
  type TripleBarrierSample,
  type TripleBarrierSummary,
} from "./tripleBarrierDiagnostics";

export type QuantLabStrategyId = "midterm_4h_dual_trend" | "midterm_4h_ema20_gtx" | "range_reversion_15m_gtx";
export type PostTp1StopMode = "breakeven" | "keep_initial" | "half_risk";

export interface QuantLabBacktestConfig extends ReplayLimits {
  strategy: QuantLabStrategyId;
  symbols: string[];
  days: number;
  initialEquity: number;
  riskPercent: number;
  maxConcurrent: number;
  maxSameSide?: number;
  folds: number;
  // 4H midterm parameters
  minAdx?: number;
  minEr?: number;
  slAtrMult?: number;
  tpRMultiple?: number;
  ttlHours?: number;
  requireBtcMacro?: boolean;
  /** Post-TP1 (+2.0R 50% partial exit) stop policy for 4H EMA20 GTX. Default: "breakeven". */
  postTp1StopMode?: PostTp1StopMode;
  // 4H Dual / Keltner + Funding parameters
  keltnerMinEr?: number;
  keltnerMult?: number;
  keltnerTrailAtr?: number;
  keltnerMaxExtAtr?: number;
  keltnerMax48hMovePct?: number;
  keltnerRsiExhaustion?: number;
  fundingFilterMode?: FundingCrowdingMode;
  applyRealFunding?: boolean;
  // 15m range reversion parameters
  leverage?: number;
  maxHourAdx?: number;
  rsi14Oversold?: number;
  rsi7Oversold?: number;
  min2hReturnPct?: number;
  rangeTargetAtr?: number;
  rangeSlAtr?: number;
  maxHoldingHours?: number;
  btcCascade1hPct?: number;
  postSlCooldownMinutes?: number;
  allowCounterTrend?: boolean;
  /** 成本敏感度压力测试乘数（默认 1.0；如 1.5/2.0 用于验证高滑点/高费率下的策略鲁棒性） */
  costMultiplier?: number;
  label?: string;
}

export interface OhlcvBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface QuantLabTradeRecord {
  symbol: string;
  side: "long" | "short";
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  stopLoss: number;
  takeProfit: number;
  leverage: number;
  notional: number;
  pnlUsdt: number;
  pnlPct: number;
  exitReason: "take_profit" | "stop_loss" | "max_holding" | "end_of_test";
  foldIndex: number;
  initialStopLoss?: number;
  partialTaken?: boolean;
}

export interface QuantLabFoldStat {
  fold: number;
  startAt: string;
  endAt: string;
  btcReturnPct: number;
  btcRegime: "bull" | "range" | "bear";
  trades: number;
  wins: number;
  winRatePct: number;
  netPnlUsdt: number;
  profitFactor: number;
}

export interface QuantLabSymbolStat {
  symbol: string;
  trades: number;
  wins: number;
  winRatePct: number;
  netPnlUsdt: number;
  profitFactor: number;
}

export interface QuantLabCalendarTrade {
  symbol: string;
  side: "long" | "short";
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  pnlUsdt: number;
  pnlPct: number;
  exitReason: "take_profit" | "stop_loss" | "max_holding" | "end_of_test";
  foldIndex: number;
  initialStopLoss?: number;
  partialTaken?: boolean;
}

export interface QuantLabBacktestResult {
  id: string;
  createdAt: string;
  durationMs: number;
  config: QuantLabBacktestConfig;
  dataWindow: {
    startAt: string;
    endAt: string;
    interval: "1h" | "15m";
    btcReturnPct: number;
    cachedSymbols: number;
    fetchedSymbols: number;
    dataSource?: "demo_fapi" | "fapi";
    isTestnetData?: boolean;
    abnormalWickBars?: number;
    maxSingleBarRangePct?: number;
    warnings?: string[];
  };
  summary: {
    initialEquity: number;
    finalEquity: number;
    netPnlUsdt: number;
    returnPct: number;
    trades: number;
    wins: number;
    losses: number;
    winRatePct: number;
    profitFactor: number;
    expectancyUsdt: number;
    maxDrawdownUsdt: number;
    maxDrawdownPct: number;
    maxConsecutiveLosses: number;
    calmarRatio: number;
    positiveFolds: number;
    totalFolds: number;
    avgWinUsdt: number;
    avgLossUsdt: number;
    longTrades: number;
    longPnlUsdt: number;
    shortTrades: number;
    shortPnlUsdt: number;
    grossMarginLimitPct?: number;
    maxAdmissionMarginPct?: number;
    maxGrossMarginPct?: number;
    marginCapSkippedCount?: number;
    tripleBarrier?: TripleBarrierSummary;
  };
  folds: QuantLabFoldStat[];
  bySymbol: QuantLabSymbolStat[];
  equityCurve: Array<{ t: number; equity: number; drawdownPct: number }>;
  recentTrades: QuantLabTradeRecord[];
  calendarTrades?: QuantLabCalendarTrade[];
}

export interface QuantLabSavedRunSummary {
  id: string;
  createdAt: string;
  strategy: QuantLabStrategyId;
  label: string;
  config: QuantLabBacktestConfig;
  summary: QuantLabBacktestResult["summary"];
  hasAiDiagnosis: boolean;
  appliedAt: string | null;
}

const defaultDb = createClient({ url: process.env.DATABASE_URL || "file:./.voltagent/trading.db" });
const initializedDbs = new WeakSet<object>();
const CACHE_DIR = path.resolve(process.cwd(), ".voltagent", "quant-lab-cache");
const BINANCE_VISION_SPOT_KLINES_FALLBACK = "https://data-api.binance.vision/api/v3/klines";

export interface QuantLabDataQualityReport {
  dataSource: "demo_fapi" | "fapi";
  isTestnetData: boolean;
  totalBars: number;
  abnormalWickBars: number;
  maxSingleBarRangePct: number;
  abnormalWickSymbols: string[];
  warnings: string[];
}

export function analyzeQuantLabDataQuality(
  barsBySymbol: Map<string, OhlcvBar[]>,
  windowStartMs: number,
  windowEndMs: number,
  useTestnet = process.env.BINANCE_USE_TESTNET === "true",
): QuantLabDataQualityReport {
  let totalBars = 0;
  let abnormalWickBars = 0;
  let maxRangePct = 0;
  const affectedSymbols = new Set<string>();
  for (const [sym, bars] of barsBySymbol.entries()) {
    for (const b of bars) {
      if (b.t < windowStartMs || b.t > windowEndMs) continue;
      totalBars++;
      if (!(b.c > 0)) continue;
      const rangePct = ((b.h - b.l) / b.c) * 100;
      if (rangePct > maxRangePct) maxRangePct = rangePct;
      if (rangePct > 15) {
        abnormalWickBars++;
        if (affectedSymbols.size < 6) affectedSymbols.add(sym);
      }
    }
  }
  const dataSource: "demo_fapi" | "fapi" = useTestnet ? "demo_fapi" : "fapi";
  const maxSingleBarRangePct = Number(maxRangePct.toFixed(1));
  const abnormalWickSymbols = [...affectedSymbols];
  const warnings: string[] = [];
  if (useTestnet) {
    if (abnormalWickBars > 0) {
      warnings.push(
        `当前使用 Binance 测试网（demo-fapi）模拟盘 K 线，区间内检测到 ${abnormalWickBars} 根单根振幅 >15% 的异常假针（最大振幅 ${maxSingleBarRangePct}%，涉及 ${abnormalWickSymbols.join("/")}），会大量误打止损并严重失真收益；真实策略表现请以主网历史数据为准。`,
      );
    } else {
      warnings.push(
        "当前使用 Binance 测试网（demo-fapi）模拟盘 K 线，流动性与撮合深度显著异于主网，回测结果仅供功能验证参考。",
      );
    }
  } else if (abnormalWickBars >= 10) {
    warnings.push(
      `历史 K 线中检测到 ${abnormalWickBars} 根单根振幅 >15% 的极端插针（最大 ${maxSingleBarRangePct}%），请注意极端行情滑点与止损冲击。`,
    );
  }
  return {
    dataSource,
    isTestnetData: useTestnet,
    totalBars,
    abnormalWickBars,
    maxSingleBarRangePct,
    abnormalWickSymbols,
    warnings,
  };
}

export type QuantLab4hEvalCache = Map<
  string,
  { kSetup?: MidTerm4hKeltnerSetupResult; eSetup?: MidTerm4hSetupResult }
>;

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function findFirstBarAfter(bars: OhlcvBar[], ts: number): number {
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].t <= ts) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function resolveQuantLabBinanceEndpoints(
  useTestnet = process.env.BINANCE_USE_TESTNET === "true",
): {
  useTestnet: boolean;
  klinesUrl: string;
  fundingUrl: string;
  allowVisionFallback: boolean;
  cacheSuffix: string;
} {
  const base = binancePrivateRestBaseUrl(useTestnet);
  return {
    useTestnet,
    klinesUrl: `${base}/fapi/v1/klines`,
    fundingUrl: `${base}/fapi/v1/fundingRate`,
    allowVisionFallback: !useTestnet,
    cacheSuffix: useTestnet ? "demo_fapi" : "fapi",
  };
}
const DEFAULT_4H_SYMBOLS = ["ETH", "SOL", "BNB", "XRP", "DOGE", "ADA", "ZEC"];
const DEFAULT_15M_SYMBOLS = ["BTC", "ETH", "SOL", "BNB", "XRP", "DOGE", "ADA", "ZEC"];
const HOUR_MS = 3600_000;
const FOUR_H_MS = 4 * HOUR_MS;
const DAY_MS = 24 * HOUR_MS;
const MIN15_MS = 15 * 60_000;

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizeSymbols(raw: unknown, fallback: string[]): string[] {
  const parts = Array.isArray(raw)
    ? raw.map((x) => String(x || ""))
    : typeof raw === "string"
      ? raw.split(/[,;\s]+/)
      : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const sym = part.trim().toUpperCase().replace(/_USDT$/i, "").replace(/USDT$/i, "");
    if (/^[A-Z0-9]{2,16}$/.test(sym) && !seen.has(sym)) {
      seen.add(sym);
      out.push(sym);
      if (out.length >= 12) break;
    }
  }
  return out.length ? out : [...fallback];
}

export function validateQuantLabConfig(input: Partial<QuantLabBacktestConfig> = {}): QuantLabBacktestConfig {
  const strategy: QuantLabStrategyId =
    input.strategy === "range_reversion_15m_gtx"
      ? "range_reversion_15m_gtx"
      : input.strategy === "midterm_4h_dual_trend"
        ? "midterm_4h_dual_trend"
        : "midterm_4h_ema20_gtx";

  if (strategy === "midterm_4h_ema20_gtx" || strategy === "midterm_4h_dual_trend") {
    const days = Math.round(clamp(input.days, 60, 1095, 365));
    const defaultFolds = days >= 600 ? 6 : days >= 300 ? 4 : 3;
    const isDual = strategy === "midterm_4h_dual_trend";
    return {
      ...requestedLimits(input),
      strategy,
      symbols: normalizeSymbols(input.symbols, DEFAULT_4H_SYMBOLS),
      days,
      initialEquity: Number(clamp(input.initialEquity, 50, 100000, 300).toFixed(2)),
      riskPercent: Number(clamp(input.riskPercent, 0.2, 2.0, 1.0).toFixed(2)),
      maxConcurrent: Math.round(clamp(input.maxConcurrent, 1, 6, isDual ? 4 : 3)),
      maxSameSide: Math.round(clamp(input.maxSameSide, 1, 6, 2)),
      folds: Math.round(clamp(input.folds, 2, 6, defaultFolds)),
      minAdx: Number(clamp(input.minAdx, 12, 40, 22).toFixed(1)),
      minEr: Number(clamp(input.minEr, 0.05, 0.6, 0.25).toFixed(2)),
      slAtrMult: Number(clamp(input.slAtrMult, 1.2, 5.0, 2.5).toFixed(2)),
      tpRMultiple: Number(clamp(input.tpRMultiple, 1.5, 6.0, 4.0).toFixed(2)),
      ttlHours: Math.round(clamp(input.ttlHours, 4, 24, 12)),
      requireBtcMacro: input.requireBtcMacro !== false,
      ...(input.postTp1StopMode === "keep_initial" || input.postTp1StopMode === "half_risk"
        ? { postTp1StopMode: input.postTp1StopMode }
        : input.postTp1StopMode === "breakeven"
          ? { postTp1StopMode: "breakeven" as const }
          : {}),
      keltnerMinEr: Number(clamp(input.keltnerMinEr, 0.05, 0.6, 0.20).toFixed(2)),
      keltnerMult: Number(clamp(input.keltnerMult, 1.5, 3.5, 2.2).toFixed(2)),
      keltnerTrailAtr: Number(clamp(input.keltnerTrailAtr, 1.8, 4.5, 2.8).toFixed(2)),
      keltnerMaxExtAtr: Number(clamp(input.keltnerMaxExtAtr, 0.3, 3.0, 0.6).toFixed(2)),
      keltnerMax48hMovePct: Number(clamp(input.keltnerMax48hMovePct, 0, 50, 10).toFixed(1)),
      keltnerRsiExhaustion: Number(clamp(input.keltnerRsiExhaustion, 0, 40, 25).toFixed(1)),
      fundingFilterMode: normalizeFundingCrowdingMode(input.fundingFilterMode, isDual ? "z_block" : "off"),
      applyRealFunding: input.applyRealFunding !== undefined ? Boolean(input.applyRealFunding) : true,
      ...(input.costMultiplier !== undefined
        ? { costMultiplier: Number(clamp(input.costMultiplier, 0.5, 5.0, 1.0).toFixed(2)) }
        : {}),
      label: typeof input.label === "string" ? input.label.trim().slice(0, 80) : "",
    };
  }

  const days = Math.round(clamp(input.days, 15, 90, 60));
  return {
    ...requestedLimits(input),
    strategy,
    symbols: normalizeSymbols(input.symbols, DEFAULT_15M_SYMBOLS),
    days,
    initialEquity: Number(clamp(input.initialEquity, 50, 100000, 200).toFixed(2)),
    riskPercent: Number(clamp(input.riskPercent, 0.2, 2.0, 1.0).toFixed(2)),
    maxConcurrent: Math.round(clamp(input.maxConcurrent, 1, 5, 3)),
    folds: Math.round(clamp(input.folds, 2, 5, 3)),
    leverage: Math.floor(clamp(input.leverage, 1, 2, 2)),
    maxHourAdx: Number(clamp(input.maxHourAdx, 12, 35, 22).toFixed(1)),
    rsi14Oversold: Number(clamp(input.rsi14Oversold, 15, 40, 26).toFixed(1)),
    rsi7Oversold: Number(clamp(input.rsi7Oversold, 0, 35, 14).toFixed(1)),
    min2hReturnPct: Number(clamp(input.min2hReturnPct, 0, 5.0, 1.5).toFixed(2)),
    rangeTargetAtr: Number(clamp(input.rangeTargetAtr, 1.5, 4.5, 2.6).toFixed(2)),
    rangeSlAtr: Number(clamp(input.rangeSlAtr, 1.0, 3.0, 1.5).toFixed(2)),
    maxHoldingHours: Number(clamp(input.maxHoldingHours, 1, 6, 2).toFixed(1)),
    btcCascade1hPct: Number(clamp(input.btcCascade1hPct, 0.4, 3.0, 1.0).toFixed(2)),
    postSlCooldownMinutes: Math.round(clamp(input.postSlCooldownMinutes, 0, 240, 60)),
    allowCounterTrend: input.allowCounterTrend !== false,
    ...(input.costMultiplier !== undefined
      ? { costMultiplier: Number(clamp(input.costMultiplier, 0.5, 5.0, 1.0).toFixed(2)) }
      : {}),
    label: typeof input.label === "string" ? input.label.trim().slice(0, 80) : "",
  };
}

export async function initQuantLabStorage(db: Client = defaultDb): Promise<void> {
  if (initializedDbs.has(db as unknown as object)) return;
  await db.execute(`
    CREATE TABLE IF NOT EXISTS quant_lab_backtest_runs (
      id TEXT PRIMARY KEY,
      strategy TEXT NOT NULL,
      label TEXT,
      config_json TEXT NOT NULL,
      summary_json TEXT NOT NULL,
      result_json TEXT NOT NULL,
      ai_diagnosis_json TEXT,
      applied_at TEXT,
      applied_keys_json TEXT,
      created_at TEXT NOT NULL
    )
  `);
  // Non-destructive column upgrade for existing DBs
  for (const col of ["applied_at TEXT", "applied_keys_json TEXT"]) {
    try {
      await db.execute(`ALTER TABLE quant_lab_backtest_runs ADD COLUMN ${col}`);
    } catch {
      // Column already exists
    }
  }
  await db.execute(
    "CREATE INDEX IF NOT EXISTS idx_quant_lab_runs_created ON quant_lab_backtest_runs(created_at DESC)",
  );
  initializedDbs.add(db as unknown as object);
}

async function fetchBinanceKlinesRange(
  symbol: string,
  interval: "1h" | "15m",
  startMs: number,
  endMs: number,
): Promise<OhlcvBar[]> {
  const stepMs = interval === "1h" ? HOUR_MS : MIN15_MS;
  const out: OhlcvBar[] = [];
  let cursor = startMs;
  let guard = 0;
  const endpoints = resolveQuantLabBinanceEndpoints();
  let baseUrl = endpoints.klinesUrl;
  while (cursor < endMs && guard < 30) {
    guard++;
    const query = `symbol=${encodeURIComponent(symbol)}USDT&interval=${interval}&startTime=${cursor}&endTime=${endMs}&limit=1000`;
    let resp = await fetch(`${baseUrl}?${query}`, { signal: AbortSignal.timeout(15000) });
    if (!resp.ok && endpoints.allowVisionFallback && baseUrl === endpoints.klinesUrl) {
      // 仅当正式网永续合约接口不可达或异常时降级至现货镜像兜底，避免测试网/受限演示环境访问非授权域名
      const fallbackResp = await fetch(`${BINANCE_VISION_SPOT_KLINES_FALLBACK}?${query}`, {
        signal: AbortSignal.timeout(15000),
      });
      if (fallbackResp.ok) {
        baseUrl = BINANCE_VISION_SPOT_KLINES_FALLBACK;
        resp = fallbackResp;
      }
    }
    if (!resp.ok) {
      throw new Error(`Binance 永续历史行情读取失败 (${symbol} ${interval} HTTP ${resp.status})`);
    }
    const raw = (await resp.json()) as any[];
    if (!Array.isArray(raw) || raw.length === 0) break;
    for (const k of raw) {
      const t = Number(k[0]);
      if (t >= startMs && t + stepMs <= endMs) {
        out.push({
          t,
          o: Number(k[1]),
          h: Number(k[2]),
          l: Number(k[3]),
          c: Number(k[4]),
          v: Number(k[5]),
        });
      }
    }
    const lastOpen = Number(raw[raw.length - 1][0]);
    if (lastOpen + stepMs <= cursor) break;
    cursor = lastOpen + stepMs;
    if (raw.length < 1000) break;
  }
  // Deduplicate & sort ascending
  const map = new Map<number, OhlcvBar>();
  for (const b of out) map.set(b.t, b);
  return [...map.values()].sort((a, b) => a.t - b.t);
}

async function loadCachedBars(
  symbol: string,
  interval: "1h" | "15m",
  startMs: number,
  endMs: number,
  customLoader?: (symbol: string, interval: "1h" | "15m", startMs: number, endMs: number) => Promise<OhlcvBar[]>,
): Promise<{ bars: OhlcvBar[]; fromCache: boolean }> {
  const step = interval === "1h" ? HOUR_MS : MIN15_MS;
  const inRange = (b: OhlcvBar) => b.t >= startMs && b.t + step <= endMs;
  if (customLoader) {
    return { bars: (await customLoader(symbol, interval, startMs, endMs)).filter(inRange), fromCache: false };
  }
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const endpoints = resolveQuantLabBinanceEndpoints();
  const cacheFile = path.join(CACHE_DIR, `${symbol}_${interval}_${endpoints.cacheSuffix}_closed.json`);
  let cached: OhlcvBar[] = [];
  try {
    if (fs.existsSync(cacheFile)) {
      const parsed = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      if (Array.isArray(parsed)) cached = parsed;
    }
  } catch {
    cached = [];
  }

  const freshToleranceMs = 6 * HOUR_MS;
  const hasStart = cached.length > 0 && cached[0].t <= startMs + 24 * HOUR_MS;
  const hasEnd = cached.length > 0 && cached[cached.length - 1].t >= endMs - freshToleranceMs;

  if (hasStart && hasEnd) {
    return { bars: cached.filter(inRange), fromCache: true };
  }

  const fetched = await fetchBinanceKlinesRange(symbol, interval, startMs, endMs);
  const merged = new Map<number, OhlcvBar>();
  for (const b of cached) merged.set(b.t, b);
  for (const b of fetched) merged.set(b.t, b);
  const all = [...merged.values()].sort((a, b) => a.t - b.t);
  try {
    fs.writeFileSync(cacheFile, JSON.stringify(all), "utf8");
  } catch {
    // Non-fatal cache write failure
  }
  return { bars: all.filter(inRange), fromCache: false };
}

async function fetchBinanceFundingRange(symbol: string, startMs: number, endMs: number): Promise<FundingRatePoint[]> {
  const out: FundingRatePoint[] = [];
  const endpoints = resolveQuantLabBinanceEndpoints();
  let cursor = startMs;
  let guard = 0;
  while (cursor < endMs && guard < 15) {
    guard++;
    const url = `${endpoints.fundingUrl}?symbol=${encodeURIComponent(symbol)}USDT&startTime=${cursor}&endTime=${endMs}&limit=1000`;
    const resp = await fetch(url, { signal: AbortSignal.timeout(12000) });
    if (!resp.ok) break;
    const raw = (await resp.json()) as any[];
    if (!Array.isArray(raw) || raw.length === 0) break;
    for (const r of raw) {
      const t = Number(r.fundingTime);
      const rate = Number(r.fundingRate);
      if (t >= startMs && t <= endMs && Number.isFinite(rate)) out.push({ t, r: rate });
    }
    const lastT = Number(raw[raw.length - 1].fundingTime);
    if (lastT <= cursor || raw.length < 1000) break;
    cursor = lastT + 1;
  }
  const map = new Map<number, number>();
  for (const x of out) map.set(x.t, x.r);
  return [...map.entries()].sort((a, b) => a[0] - b[0]).map(([t, r]) => ({ t, r }));
}

async function loadCachedFundingRates(
  symbol: string,
  startMs: number,
  endMs: number,
  customLoader?: (symbol: string, startMs: number, endMs: number) => Promise<FundingRatePoint[]>,
): Promise<FundingRatePoint[]> {
  if (customLoader) return customLoader(symbol, startMs, endMs);
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    const endpoints = resolveQuantLabBinanceEndpoints();
    const cacheFile = path.join(CACHE_DIR, `${symbol}_${endpoints.cacheSuffix}_funding.json`);
    let cached: FundingRatePoint[] = [];
    if (fs.existsSync(cacheFile)) {
      const parsed = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      if (Array.isArray(parsed)) cached = parsed;
    }
    const hasStart = cached.length > 0 && cached[0].t <= startMs + 32 * HOUR_MS;
    const hasEnd = cached.length > 0 && cached[cached.length - 1].t >= endMs - 16 * HOUR_MS;
    if (hasStart && hasEnd) {
      return cached.filter((p) => p.t >= startMs && p.t <= endMs);
    }
    const fetched = await fetchBinanceFundingRange(symbol, startMs, endMs);
    const merged = new Map<number, number>();
    for (const p of cached) merged.set(p.t, p.r);
    for (const p of fetched) merged.set(p.t, p.r);
    const all = [...merged.entries()].sort((a, b) => a[0] - b[0]).map(([t, r]) => ({ t, r }));
    try { fs.writeFileSync(cacheFile, JSON.stringify(all), "utf8"); } catch {}
    return all.filter((p) => p.t >= startMs && p.t <= endMs);
  } catch {
    return [];
  }
}

// Pre-window history seeds indicators only. Never expose an unfinished candle to a runner.
function closedSeries(source: Map<string, OhlcvBar[]>, step: number, end: number) {
  const result = new Map<string, OhlcvBar[]>();
  for (const [sym, bars] of source) {
    result.set(sym, bars.filter(b => b.t + step <= end).sort((a, b) => a.t - b.t));
  }
  return result;
}

function aggregateBars(bars: OhlcvBar[], bucketMs: number, step: number): OhlcvBar[] {
  const out: OhlcvBar[] = [];
  let cur: OhlcvBar | null = null;
  let curBucket = -1;
  let count = 0;
  for (const b of bars) {
    const bucket = Math.floor(b.t / bucketMs) * bucketMs;
    if (bucket !== curBucket) {
      if (cur && count * step === bucketMs) out.push(cur);
      curBucket = bucket;
      count = b.t === bucket ? 1 : 0;
      cur = { t: bucket, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v };
    } else if (cur) {
      count = b.t === bucket + count * step ? count + 1 : 0;
      if (b.h > cur.h) cur.h = b.h;
      if (b.l < cur.l) cur.l = b.l;
      cur.c = b.c;
      cur.v += b.v;
    }
  }
  if (cur && count * step === bucketMs) out.push(cur);
  return out;
}

function computeRsiSeries(closes: number[], period: number): number[] {
  const out = new Array<number>(closes.length).fill(50);
  if (closes.length <= period) return out;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) avgGain += diff;
    else avgLoss -= diff;
  }
  avgGain /= period;
  avgLoss /= period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

function computeAtrSeries(bars: OhlcvBar[], period = 14): number[] {
  const out = new Array<number>(bars.length).fill(0);
  if (bars.length <= period) return out;
  let sum = 0;
  let atr = 0;
  for (let i = 1; i < bars.length; i++) {
    const tr = Math.max(
      bars[i].h - bars[i].l,
      Math.abs(bars[i].h - bars[i - 1].c),
      Math.abs(bars[i].l - bars[i - 1].c),
    );
    if (i <= period) {
      sum += tr;
      if (i === period) {
        atr = sum / period;
        out[i] = atr;
      }
    } else {
      atr = (atr * (period - 1) + tr) / period;
      out[i] = atr;
    }
  }
  return out;
}

function computeEmaSeries(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(0);
  if (!values.length) return out;
  const k = 2 / (period + 1);
  let prev = values[0];
  out[0] = prev;
  for (let i = 1; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

function finalizeMetrics(
  config: QuantLabBacktestConfig,
  trades: QuantLabTradeRecord[],
  equityPoints: Array<{ t: number; equity: number }>,
  windowStartMs: number,
  windowEndMs: number,
  btcBars: OhlcvBar[],
  meta: { interval: "1h" | "15m"; cachedSymbols: number; fetchedSymbols: number; startedAt: number },
): QuantLabBacktestResult {
  const initialEquity = config.initialEquity;
  const totalTrades = trades.length;
  let wins = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  let longTrades = 0;
  let longPnl = 0;
  let shortTrades = 0;
  let shortPnl = 0;
  let maxConsecLoss = 0;
  let curConsecLoss = 0;

  for (const tr of trades) {
    if (tr.pnlUsdt > 0) {
      wins++;
      grossProfit += tr.pnlUsdt;
      curConsecLoss = 0;
    } else {
      grossLoss += Math.abs(tr.pnlUsdt);
      curConsecLoss++;
      if (curConsecLoss > maxConsecLoss) maxConsecLoss = curConsecLoss;
    }
    if (tr.side === "long") {
      longTrades++;
      longPnl += tr.pnlUsdt;
    } else {
      shortTrades++;
      shortPnl += tr.pnlUsdt;
    }
  }

  let peak = initialEquity;
  let maxDdUsdt = 0;
  let maxDdPct = 0;
  const rawCurve: Array<{ t: number; equity: number; drawdownPct: number }> = [];
  for (const pt of equityPoints) {
    if (pt.equity > peak) peak = pt.equity;
    const ddUsdt = peak - pt.equity;
    const ddPct = peak > 0 ? (ddUsdt / peak) * 100 : 0;
    if (ddUsdt > maxDdUsdt) maxDdUsdt = ddUsdt;
    if (ddPct > maxDdPct) maxDdPct = ddPct;
    rawCurve.push({
      t: pt.t,
      equity: Number(pt.equity.toFixed(2)),
      drawdownPct: Number(ddPct.toFixed(2)),
    });
  }

  // Downsample equity curve cleanly to <= 220 points
  const step = Math.max(1, Math.ceil(rawCurve.length / 220));
  const equityCurve = rawCurve.filter((_, i) => i === 0 || i === rawCurve.length - 1 || i % step === 0);

  const finalEquity = rawCurve.length ? rawCurve[rawCurve.length - 1].equity : initialEquity;
  const netPnlUsdt = finalEquity - initialEquity;
  const returnPct = initialEquity > 0 ? (netPnlUsdt / initialEquity) * 100 : 0;
  const losses = totalTrades - wins;
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? 9.99 : 0;
  const expectancyUsdt = totalTrades > 0 ? netPnlUsdt / totalTrades : 0;
  const calmarRatio = maxDdPct > 0 ? returnPct / maxDdPct : returnPct > 0 ? 9.99 : 0;

  // Walk-forward folds
  const foldSpan = (windowEndMs - windowStartMs) / config.folds;
  const folds: QuantLabFoldStat[] = [];
  let positiveFolds = 0;
  for (let f = 0; f < config.folds; f++) {
    const fStart = windowStartMs + f * foldSpan;
    const fEnd = f === config.folds - 1 ? windowEndMs : windowStartMs + (f + 1) * foldSpan;
    const fTrades = trades.filter((t) => t.entryTime >= fStart && t.entryTime < (f === config.folds - 1 ? fEnd + 1 : fEnd));
    let fWins = 0;
    let fGp = 0;
    let fGl = 0;
    for (const tr of fTrades) {
      if (tr.pnlUsdt > 0) {
        fWins++;
        fGp += tr.pnlUsdt;
      } else {
        fGl += Math.abs(tr.pnlUsdt);
      }
    }
    const fNet = fGp - fGl;
    if (fNet > 0) positiveFolds++;
    const fBtcBars = btcBars.filter((b) => b.t >= fStart && b.t + (meta.interval === "1h" ? HOUR_MS : MIN15_MS) <= fEnd);
    const btcRet =
      fBtcBars.length >= 2 && fBtcBars[0].o > 0
        ? ((fBtcBars[fBtcBars.length - 1].c - fBtcBars[0].o) / fBtcBars[0].o) * 100
        : 0;
    const btcRegime: "bull" | "range" | "bear" = btcRet >= 10 ? "bull" : btcRet <= -10 ? "bear" : "range";
    folds.push({
      fold: f + 1,
      startAt: new Date(fStart).toISOString(),
      endAt: new Date(fEnd).toISOString(),
      btcReturnPct: Number(btcRet.toFixed(2)),
      btcRegime,
      trades: fTrades.length,
      wins: fWins,
      winRatePct: fTrades.length ? Number(((fWins / fTrades.length) * 100).toFixed(1)) : 0,
      netPnlUsdt: Number(fNet.toFixed(2)),
      profitFactor: Number((fGl > 0 ? fGp / fGl : fGp > 0 ? 9.99 : 0).toFixed(2)),
    });
  }

  // Per-symbol attribution
  const symMap = new Map<string, { trades: number; wins: number; gp: number; gl: number }>();
  for (const s of config.symbols) symMap.set(s, { trades: 0, wins: 0, gp: 0, gl: 0 });
  for (const tr of trades) {
    const cur = symMap.get(tr.symbol) || { trades: 0, wins: 0, gp: 0, gl: 0 };
    cur.trades++;
    if (tr.pnlUsdt > 0) {
      cur.wins++;
      cur.gp += tr.pnlUsdt;
    } else {
      cur.gl += Math.abs(tr.pnlUsdt);
    }
    symMap.set(tr.symbol, cur);
  }
  const bySymbol: QuantLabSymbolStat[] = [...symMap.entries()]
    .map(([symbol, st]) => ({
      symbol,
      trades: st.trades,
      wins: st.wins,
      winRatePct: st.trades ? Number(((st.wins / st.trades) * 100).toFixed(1)) : 0,
      netPnlUsdt: Number((st.gp - st.gl).toFixed(2)),
      profitFactor: Number((st.gl > 0 ? st.gp / st.gl : st.gp > 0 ? 9.99 : 0).toFixed(2)),
    }))
    .sort((a, b) => b.netPnlUsdt - a.netPnlUsdt);

  const windowBtcBars = btcBars.filter((b) => b.t >= windowStartMs && b.t < windowEndMs);
  const btcReturnPct =
    windowBtcBars.length >= 2 && windowBtcBars[0].o > 0
      ? ((windowBtcBars[windowBtcBars.length - 1].c - windowBtcBars[0].o) / windowBtcBars[0].o) * 100
      : 0;

  return {
    id: `qlb_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`,
    createdAt: new Date().toISOString(),
    durationMs: Date.now() - meta.startedAt,
    config,
    dataWindow: {
      startAt: new Date(windowStartMs).toISOString(),
      endAt: new Date(windowEndMs).toISOString(),
      interval: meta.interval,
      btcReturnPct: Number(btcReturnPct.toFixed(2)),
      cachedSymbols: meta.cachedSymbols,
      fetchedSymbols: meta.fetchedSymbols,
    },
    summary: {
      initialEquity,
      finalEquity: Number(finalEquity.toFixed(2)),
      netPnlUsdt: Number(netPnlUsdt.toFixed(2)),
      returnPct: Number(returnPct.toFixed(2)),
      trades: totalTrades,
      wins,
      losses,
      winRatePct: totalTrades ? Number(((wins / totalTrades) * 100).toFixed(1)) : 0,
      profitFactor: Number(profitFactor.toFixed(2)),
      expectancyUsdt: Number(expectancyUsdt.toFixed(3)),
      maxDrawdownUsdt: Number(maxDdUsdt.toFixed(2)),
      maxDrawdownPct: Number(maxDdPct.toFixed(2)),
      maxConsecutiveLosses: maxConsecLoss,
      calmarRatio: Number(calmarRatio.toFixed(2)),
      positiveFolds,
      totalFolds: config.folds,
      avgWinUsdt: wins ? Number((grossProfit / wins).toFixed(2)) : 0,
      avgLossUsdt: losses ? Number((grossLoss / losses).toFixed(2)) : 0,
      longTrades,
      longPnlUsdt: Number(longPnl.toFixed(2)),
      shortTrades,
      shortPnlUsdt: Number(shortPnl.toFixed(2)),
    },
    folds,
    bySymbol,
    equityCurve,
    recentTrades: trades.slice(-60).reverse(),
    calendarTrades: trades.slice(-2000).map((t) => ({
      symbol: t.symbol,
      side: t.side,
      entryTime: t.entryTime,
      exitTime: t.exitTime,
      entryPrice: t.entryPrice,
      exitPrice: t.exitPrice,
      pnlUsdt: t.pnlUsdt,
      pnlPct: t.pnlPct,
      exitReason: t.exitReason,
      foldIndex: t.foldIndex,
    })),
  };
}

function buildCausalFundingMaps(rows: FundingRatePoint[]) {
  const hourMap = new Map<number, { r: number; z: number }>();
  const ordered: Array<{ t: number; r: number; z: number }> = [];
  const win: number[] = [];
  for (const row of rows) {
    let z = 0;
    if (win.length >= 20) {
      const m = win.reduce((a, b) => a + b, 0) / win.length;
      const sd = Math.sqrt(win.reduce((a, b) => a + (b - m) ** 2, 0) / win.length);
      z = sd > 1e-7 ? (row.r - m) / sd : 0;
    }
    const hKey = Math.floor(row.t / HOUR_MS) * HOUR_MS;
    hourMap.set(hKey, { r: row.r, z });
    ordered.push({ t: row.t, r: row.r, z });
    win.push(row.r);
    if (win.length > 90) win.shift();
  }
  const latestBefore = (ts: number) => {
    let lo = 0;
    let hi = ordered.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (ordered[mid].t <= ts) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans >= 0 ? ordered[ans] : null;
  };
  return { hourMap, latestBefore };
}

function createMidTerm4hRunner(
  config: QuantLabBacktestConfig,
  bars1hBySymbol: Map<string, OhlcvBar[]>,
  windowStartMs: number,
  windowEndMs: number,
  meta: { cachedSymbols: number; fetchedSymbols: number; startedAt: number },
  fundingBySymbol: Map<string, FundingRatePoint[]> = new Map(),
  entryUniverse?: (barClose: number) => ReadonlySet<string>,
  evalCache?: QuantLab4hEvalCache,
) {
  bars1hBySymbol = closedSeries(bars1hBySymbol, HOUR_MS, windowEndMs);
  const isDual = config.strategy === "midterm_4h_dual_trend";
  const applyFunding = Boolean(config.applyRealFunding);
  const fundingFilterMode = normalizeFundingCrowdingMode(config.fundingFilterMode, isDual ? "z_block" : "off");
  const maxSameSide = config.maxSameSide ?? config.maxConcurrent;

  const btc1h = bars1hBySymbol.get("BTC") || [];
  const btc4h = aggregateBars(btc1h, FOUR_H_MS, HOUR_MS);
  const btc1d = aggregateBars(btc1h, DAY_MS, HOUR_MS);
  const bars4hBySymbol = new Map<string, OhlcvBar[]>();
  const atr4hBySymbol = new Map<string, number[]>();
  const bars1hMapBySymbol = new Map<string, Map<number, OhlcvBar>>();
  const fundingMaps = new Map<string, ReturnType<typeof buildCausalFundingMaps>>();
  const btc4hIdxByTime = new Map<number, number>();
  btc4h.forEach((b, idx) => btc4hIdxByTime.set(b.t, idx));
  const btc1dIdxByTime = new Map<number, number>();
  btc1d.forEach((b, idx) => btc1dIdxByTime.set(b.t, idx));

  const allHours = new Set<number>();
  for (const sym of config.symbols) {
    const h1 = bars1hBySymbol.get(sym) || [];
    const b4 = aggregateBars(h1, FOUR_H_MS, HOUR_MS);
    bars4hBySymbol.set(sym, b4);
    atr4hBySymbol.set(sym, computeAtrSeries(b4, 14));
    fundingMaps.set(sym, buildCausalFundingMaps((fundingBySymbol.get(sym) || []).filter(row => row.t < windowEndMs)));
    const m = new Map<number, OhlcvBar>();
    for (const b of h1) {
      m.set(b.t, b);
      if (b.t >= windowStartMs && b.t < windowEndMs) allHours.add(b.t);
    }
    bars1hMapBySymbol.set(sym, m);
  }
  const timeline = [...allHours].sort((a, b) => a - b);

  const bars4hIdxBySymbol = new Map<string, Map<number, number>>();
  for (const [sym, arr] of bars4hBySymbol.entries()) {
    const idxMap = new Map<number, number>();
    arr.forEach((b, idx) => idxMap.set(b.t, idx));
    bars4hIdxBySymbol.set(sym, idxMap);
  }

  interface OpenPos {
    symbol: string;
    engine: "ema20_gtx" | "keltner";
    side: "long" | "short";
    entryTime: number;
    entryPrice: number;
    initialStopLoss: number;
    stopLoss: number;
    takeProfit: number;
    stopDist: number;
    leverage: number;
    notional: number;
    remFrac: number;
    realizedPnl: number;
    accFunding: number;
    partialTaken: boolean;
    peakPrice: number;
    breakevenMoved: boolean;
    trailAtrMult: number;
    maxHoldMs: number;
  }
  interface PendingOrder {
    symbol: string;
    side: "long" | "short";
    limitPrice: number;
    stopLoss: number;
    takeProfit: number;
    stopDist: number;
    leverage: number;
    notional: number;
    expiresAt: number;
  }

  let equity = config.initialEquity;
  const openPositions = new Map<string, OpenPos>();
  const pendingOrders = new Map<string, PendingOrder>();
  const trades: QuantLabTradeRecord[] = [];
  const equityPoints: Array<{ t: number; equity: number }> = [{ t: windowStartMs, equity }];

  const foldSpan = (windowEndMs - windowStartMs) / config.folds;
  const foldOf = (t: number) => Math.min(config.folds - 1, Math.max(0, Math.floor((t - windowStartMs) / foldSpan))) + 1;
  const costMult = clamp(config.costMultiplier, 0.5, 5.0, 1.0);
  const feeMakerSlRoundTrip = (0.0002 + 0.0005 + 0.0005) * costMult;
  // 实盘 4H 原生止盈采用 TAKE_PROFIT_MARKET（Taker 5 bps + 约 3 bps 滑点），加上 GTX Maker 入场 2 bps = 10 bps
  const feeTpMarketRoundTrip = (0.0002 + 0.0005 + 0.0003) * costMult;
  const feeTimeExitRoundTrip = (0.0002 + 0.0005 + 0.0002) * costMult;
  const feeTakerRoundTrip = (0.0005 + 0.0002) * 2 * costMult;
  const maxHoldMsEma20 = 168 * HOUR_MS;
  const maxHoldMsKeltner = 336 * HOUR_MS;

  const sideCount = (s: "long" | "short") => {
    let c = 0;
    for (const p of openPositions.values()) if (p.side === s) c++;
    for (const p of pendingOrders.values()) if (p.side === s) c++;
    return c;
  };
  const margin = createReplayMargin(config, () => equity, openPositions, pendingOrders);
  let marginCapSkippedCount = 0;

  const stepAt = (t: number) => {
    // 1. Apply 8h real funding cashflow + manage open positions at 1H resolution
    for (const [sym, pos] of [...openPositions.entries()]) {
      const bar = bars1hMapBySymbol.get(sym)?.get(t);
      if (!bar) continue;
      const isLong = pos.side === "long";

      if (applyFunding) {
        const fr = fundingMaps.get(sym)?.hourMap.get(t);
        if (fr) {
          const curNotional = pos.notional * pos.remFrac * (bar.c / pos.entryPrice);
          pos.accFunding += (isLong ? -1 : 1) * curNotional * fr.r;
        }
      }

      const hitSl = isLong ? bar.l <= pos.stopLoss : bar.h >= pos.stopLoss;
      const hitTp = pos.takeProfit > 0 && (isLong ? bar.h >= pos.takeProfit : bar.l <= pos.takeProfit);
      const slFee = pos.engine === "keltner" ? feeTakerRoundTrip : feeMakerSlRoundTrip;
      const timeFee = pos.engine === "keltner" ? feeTakerRoundTrip : feeTimeExitRoundTrip;

      if (hitSl) {
        const exitPrice = pos.stopLoss;
        const grossRet = isLong ? (exitPrice - pos.entryPrice) / pos.entryPrice : (pos.entryPrice - exitPrice) / pos.entryPrice;
        const pnl = pos.realizedPnl + pos.accFunding + pos.notional * pos.remFrac * (grossRet - slFee);
        const netRet = pos.notional > 0 ? pnl / pos.notional : 0;
        equity += pnl;
        trades.push({
          symbol: sym,
          side: pos.side,
          entryTime: pos.entryTime,
          exitTime: t + HOUR_MS,
          entryPrice: Number(pos.entryPrice.toFixed(6)),
          exitPrice: Number(exitPrice.toFixed(6)),
          stopLoss: Number(pos.stopLoss.toFixed(6)),
          takeProfit: Number(pos.takeProfit.toFixed(6)),
          leverage: pos.leverage,
          notional: Number(pos.notional.toFixed(2)),
          pnlUsdt: Number(pnl.toFixed(3)),
          pnlPct: Number((netRet * 100).toFixed(2)),
          exitReason: "stop_loss",
          foldIndex: foldOf(pos.entryTime),
          initialStopLoss: Number(pos.initialStopLoss.toFixed(6)),
          partialTaken: pos.partialTaken,
        });
        openPositions.delete(sym);
        margin.record();
        continue;
      }

      if (isLong && bar.h > pos.peakPrice) pos.peakPrice = bar.h;
      if (!isLong && bar.l < pos.peakPrice) pos.peakPrice = bar.l;

      const configuredTpR = config.tpRMultiple ?? 4.0;
      const postTp1StopMode: PostTp1StopMode = config.postTp1StopMode ?? "breakeven";
      let tp1TriggeredThisBar = false;
      if (pos.engine === "ema20_gtx" && !pos.partialTaken && pos.stopDist > 0 && configuredTpR > 2.05) {
        const tp1Price = isLong ? pos.entryPrice + 2.0 * pos.stopDist : pos.entryPrice - 2.0 * pos.stopDist;
        const hitTp1 = isLong ? bar.h >= tp1Price : bar.l <= tp1Price;
        if (hitTp1) {
          tp1TriggeredThisBar = true;
          const grossRet1 = isLong ? (tp1Price - pos.entryPrice) / pos.entryPrice : (pos.entryPrice - tp1Price) / pos.entryPrice;
          pos.realizedPnl += pos.notional * 0.5 * (grossRet1 - feeTpMarketRoundTrip);
          pos.remFrac = 0.5;
          pos.partialTaken = true;
          if (postTp1StopMode === "breakeven") {
            const beStop = isLong ? pos.entryPrice * 1.0015 : pos.entryPrice * 0.9985;
            pos.stopLoss = isLong ? Math.max(pos.stopLoss, beStop) : Math.min(pos.stopLoss, beStop);
          } else if (postTp1StopMode === "half_risk") {
            const halfRiskStop = isLong ? pos.entryPrice - 0.5 * pos.stopDist : pos.entryPrice + 0.5 * pos.stopDist;
            pos.stopLoss = isLong ? Math.max(pos.stopLoss, halfRiskStop) : Math.min(pos.stopLoss, halfRiskStop);
          }
          // "keep_initial": retain original structural stop loss to let the remaining 50% breathe toward TP2.
        }
      }

      if (hitTp && !tp1TriggeredThisBar) {
        const exitPrice = pos.takeProfit;
        const grossRet = isLong ? (exitPrice - pos.entryPrice) / pos.entryPrice : (pos.entryPrice - exitPrice) / pos.entryPrice;
        const pnl = pos.realizedPnl + pos.accFunding + pos.notional * pos.remFrac * (grossRet - feeTpMarketRoundTrip);
        const netRet = pos.notional > 0 ? pnl / pos.notional : 0;
        equity += pnl;
        trades.push({
          symbol: sym,
          side: pos.side,
          entryTime: pos.entryTime,
          exitTime: t + HOUR_MS,
          entryPrice: Number(pos.entryPrice.toFixed(6)),
          exitPrice: Number(exitPrice.toFixed(6)),
          stopLoss: Number(pos.stopLoss.toFixed(6)),
          takeProfit: Number(pos.takeProfit.toFixed(6)),
          leverage: pos.leverage,
          notional: Number(pos.notional.toFixed(2)),
          pnlUsdt: Number(pnl.toFixed(3)),
          pnlPct: Number((netRet * 100).toFixed(2)),
          exitReason: "take_profit",
          foldIndex: foldOf(pos.entryTime),
          initialStopLoss: Number(pos.initialStopLoss.toFixed(6)),
          partialTaken: pos.partialTaken,
        });
        openPositions.delete(sym);
        margin.record();
        continue;
      }

      if (t - pos.entryTime >= pos.maxHoldMs) {
        const exitPrice = bar.c;
        const grossRet = isLong ? (exitPrice - pos.entryPrice) / pos.entryPrice : (pos.entryPrice - exitPrice) / pos.entryPrice;
        const pnl = pos.realizedPnl + pos.accFunding + pos.notional * pos.remFrac * (grossRet - timeFee);
        const netRet = pos.notional > 0 ? pnl / pos.notional : 0;
        equity += pnl;
        trades.push({
          symbol: sym,
          side: pos.side,
          entryTime: pos.entryTime,
          exitTime: t + HOUR_MS,
          entryPrice: Number(pos.entryPrice.toFixed(6)),
          exitPrice: Number(exitPrice.toFixed(6)),
          stopLoss: Number(pos.stopLoss.toFixed(6)),
          takeProfit: Number(pos.takeProfit.toFixed(6)),
          leverage: pos.leverage,
          notional: Number(pos.notional.toFixed(2)),
          pnlUsdt: Number(pnl.toFixed(3)),
          pnlPct: Number((netRet * 100).toFixed(2)),
          exitReason: "max_holding",
          foldIndex: foldOf(pos.entryTime),
          initialStopLoss: Number(pos.initialStopLoss.toFixed(6)),
          partialTaken: pos.partialTaken,
        });
        openPositions.delete(sym);
        margin.record();
        continue;
      }

      // Chandelier ATR trail update on 4H bar close for Keltner positions
      if (pos.engine === "keltner" && t % FOUR_H_MS === 0) {
        const closedBarOpen = t - FOUR_H_MS;
        const idx4h = bars4hIdxBySymbol.get(sym)?.get(closedBarOpen);
        const atr4 = idx4h !== undefined ? (atr4hBySymbol.get(sym)?.[idx4h] ?? 0) : 0;
        if (atr4 > 0) {
          const plan = evaluate4hKeltnerTrailPlan({
            side: pos.side,
            entryPrice: pos.entryPrice,
            currentPrice: bar.c,
            currentStopLoss: pos.stopLoss,
            initialStopLoss: pos.initialStopLoss,
            peakPrice: pos.peakPrice,
            atr14: atr4,
            trailAtrMult: pos.trailAtrMult,
            breakevenMoved: pos.breakevenMoved,
            minChangePct: 0.0001,
          });
          pos.peakPrice = plan.nextPeakPrice;
          pos.breakevenMoved = plan.breakevenMoved;
          if (plan.shouldTighten && plan.nextStopLoss !== null) {
            pos.stopLoss = plan.nextStopLoss;
          }
        }
      }
    }

    for (const [sym, order] of pendingOrders) {
      if (t >= order.expiresAt) pendingOrders.delete(sym);
    }
    // 2. Check pending GTX limit fills / expirations at 1H resolution
    for (const [sym, ord] of [...pendingOrders.entries()]) {
      const bar = bars1hMapBySymbol.get(sym)?.get(t);
      if (!bar) continue;
      const isLong = ord.side === "long";
      const filled = isLong ? bar.l <= ord.limitPrice : bar.h >= ord.limitPrice;
      if (filled) {
        pendingOrders.delete(sym); // Replace only this reservation with the fill.
        if (equity > 0 && openPositions.size < config.maxConcurrent && !openPositions.has(sym)) {
          if (!isDual || sideCount(ord.side) < maxSameSide) {
            const maxFillNotional = margin.budget(ord.side, ord.leverage).notional;
            const fillNotional = Math.min(ord.notional, maxFillNotional);
            if (fillNotional < 5) {
              marginCapSkippedCount++;
            } else {
              margin.record(fillNotional / ord.leverage);
              const instantSl = isLong ? bar.l <= ord.stopLoss : bar.h >= ord.stopLoss;
              if (instantSl) {
                // 保守盘中路径：挂单成交后同根 1H K 线击穿止损，按止损出场记入亏损（禁止静默删单抹除最坏插针）
                const exitPrice = ord.stopLoss;
                const grossRet = isLong
                  ? (exitPrice - ord.limitPrice) / ord.limitPrice
                  : (ord.limitPrice - exitPrice) / ord.limitPrice;
                const pnl = fillNotional * (grossRet - feeMakerSlRoundTrip);
                const netRet = fillNotional > 0 ? pnl / fillNotional : 0;
                equity += pnl;
                margin.record();
                trades.push({
                  symbol: sym,
                  side: ord.side,
                  entryTime: t,
                  exitTime: t + HOUR_MS,
                  entryPrice: Number(ord.limitPrice.toFixed(6)),
                  exitPrice: Number(exitPrice.toFixed(6)),
                  stopLoss: Number(ord.stopLoss.toFixed(6)),
                  takeProfit: Number(ord.takeProfit.toFixed(6)),
                  leverage: ord.leverage,
                  notional: Number(fillNotional.toFixed(2)),
                  pnlUsdt: Number(pnl.toFixed(3)),
                  pnlPct: Number((netRet * 100).toFixed(2)),
                  exitReason: "stop_loss",
                  foldIndex: foldOf(t),
                  initialStopLoss: Number(ord.stopLoss.toFixed(6)),
                  partialTaken: false,
                });
              } else {
                openPositions.set(sym, {
                  symbol: sym,
                  engine: "ema20_gtx",
                  side: ord.side,
                  entryTime: t,
                  entryPrice: ord.limitPrice,
                  initialStopLoss: ord.stopLoss,
                  stopLoss: ord.stopLoss,
                  takeProfit: ord.takeProfit,
                  stopDist: ord.stopDist,
                  leverage: ord.leverage,
                  notional: fillNotional,
                  remFrac: 1,
                  realizedPnl: 0,
                  accFunding: 0,
                  partialTaken: false,
                  peakPrice: ord.limitPrice,
                  breakevenMoved: false,
                  trailAtrMult: 0,
                  maxHoldMs: maxHoldMsEma20,
                });
                margin.marks.set(sym, ord.limitPrice);
              }
            }
          }
        }
      }
    }

    // 3. On 4H boundary, evaluate closed 4H candles using production evaluators (with shared BTC macro & 4H slice indicators)
    if (t % FOUR_H_MS === 0) {
      const closedBarOpen = t - FOUR_H_MS;
      const btcIdx = btc4hIdxByTime.get(closedBarOpen);
      const btcSlice = config.requireBtcMacro && btcIdx !== undefined && btcIdx >= 60 ? btc4h.slice(Math.max(0, btcIdx - 239), btcIdx + 1) : undefined;
      const closedDayOpen = Math.floor((t - DAY_MS) / DAY_MS) * DAY_MS;
      const btcDayIdx = btc1dIdxByTime.get(closedDayOpen);
      const btcDailySlice = isDual && config.requireBtcMacro && btcDayIdx !== undefined && btcDayIdx >= 55
        ? btc1d.slice(Math.max(0, btcDayIdx - 89), btcDayIdx + 1)
        : undefined;
      let btcMacro: PrecomputedBtcMacro | undefined;
      const getBtcMacro = () => {
        if (!btcMacro) {
          btcMacro = precomputeBtcMacro(btcSlice, btcDailySlice, t, isDual && config.requireBtcMacro !== false);
        }
        return btcMacro;
      };

      interface Cand { score: number; exec: () => void; }
      const cands: Cand[] = [];

      const eligible = entryUniverse?.(t);
      for (const sym of config.symbols) {
        if (eligible && !eligible.has(sym)) continue;
        if (!bars1hMapBySymbol.get(sym)?.has(t)) continue;
        if (openPositions.has(sym) || pendingOrders.has(sym)) continue;
        if (!isDual && openPositions.size + pendingOrders.size >= config.maxConcurrent) break;

        const arr4h = bars4hBySymbol.get(sym);
        const idx4h = bars4hIdxBySymbol.get(sym)?.get(closedBarOpen);
        if (!arr4h || idx4h === undefined || idx4h < 205) continue;

        const latestFr = fundingMaps.get(sym)?.latestBefore(t);
        const frStats = latestFr
          ? { symbol: sym, latestRate: latestFr.r, latestTime: latestFr.t, mean30d: 0, std30d: 0, zScore: latestFr.z, sampleCount: 90 }
          : null;

        const cacheKey = evalCache ? `${t}:${sym}` : "";
        let cachedEntry = evalCache ? evalCache.get(cacheKey) : undefined;
        let sliceBars: OhlcvBar[] | undefined;
        let precomputedSlice: ReturnType<typeof precompute4hSliceIndicators> | undefined;
        const ensureSlicePrecomputed = () => {
          if (!sliceBars) sliceBars = arr4h.slice(Math.max(0, idx4h - 239), idx4h + 1);
          if (!precomputedSlice) precomputedSlice = precompute4hSliceIndicators(sliceBars, t);
          return { sliceBars, precomputedSlice };
        };

        let queued = false;
        if (isDual) {
          let kSetup = cachedEntry?.kSetup;
          if (!kSetup) {
            const { sliceBars: sb, precomputedSlice: ps } = ensureSlicePrecomputed();
            kSetup = evaluate4hKeltnerBreakoutSetup(
              sym,
              sb,
              btcSlice,
              btcDailySlice,
              {
                minEr: config.keltnerMinEr ?? 0.20,
                keltnerMult: config.keltnerMult ?? 2.2,
                maxExtAtr: config.keltnerMaxExtAtr ?? 0.6,
                max48hMovePct: config.keltnerMax48hMovePct ?? 10,
                rsiExhaustionThreshold: config.keltnerRsiExhaustion ?? 25,
                slAtrMult: config.slAtrMult ?? 2.5,
                trailAtrMult: config.keltnerTrailAtr ?? 2.8,
                requireDailyMacro: config.requireBtcMacro !== false,
              },
              t,
              "error" in ps ? undefined : { slice: ps, btc: getBtcMacro() },
            );
            if (evalCache) {
              cachedEntry = cachedEntry || {};
              cachedEntry.kSetup = kSetup;
              evalCache.set(cacheKey, cachedEntry);
            }
          }
          if (kSetup.qualified && kSetup.side && kSetup.closePrice && kSetup.stopLoss && kSetup.stopPct) {
            const frDec = evaluateFundingCrowding(kSetup.side, frStats, { mode: fundingFilterMode });
            if (frDec.allowed) {
              queued = true;
              const score = 100 + kSetup.metrics.er20 * 100 + kSetup.metrics.adx14;
              const setupSnap = kSetup;
              cands.push({
                score,
                exec: () => {
                  if (equity <= 0 || sideCount(setupSnap.side!) >= maxSameSide) return;
                  const lev = setupSnap.recommendedLeverage ?? 2;
                  const room = margin.budget(setupSnap.side!, lev);
                  const riskBudget = room.equity * ((config.riskPercent * frDec.riskScale) / 100);
                  const maxNotional = Math.min(room.equity * 0.30, room.notional);
                  const notional = Math.min(maxNotional, riskBudget / (setupSnap.stopPct! + 0.0014));
                  if (notional < 5) {
                    if (room.notional < 5) marginCapSkippedCount++;
                    return;
                  }
                  margin.record(notional / lev);
                  margin.marks.set(sym, setupSnap.closePrice!);
                  openPositions.set(sym, {
                    symbol: sym,
                    engine: "keltner",
                    side: setupSnap.side!,
                    entryTime: t,
                    entryPrice: setupSnap.closePrice!,
                    initialStopLoss: setupSnap.stopLoss!,
                    stopLoss: setupSnap.stopLoss!,
                    takeProfit: 0,
                    stopDist: Math.abs(setupSnap.closePrice! - setupSnap.stopLoss!),
                    leverage: lev,
                    notional,
                    remFrac: 1,
                    realizedPnl: 0,
                    accFunding: 0,
                    partialTaken: false,
                    peakPrice: setupSnap.closePrice!,
                    breakevenMoved: false,
                    trailAtrMult: setupSnap.trailAtrMult ?? 2.8,
                    maxHoldMs: maxHoldMsKeltner,
                  });
                },
              });
            }
          }
        }

        if (!queued) {
          let setup = cachedEntry?.eSetup;
          if (!setup) {
            const { sliceBars: sb, precomputedSlice: ps } = ensureSlicePrecomputed();
            setup = evaluate4hEma20PullbackSetup(
              sym,
              sb,
              btcSlice,
              {
                minAdx: config.minAdx,
                minEr: config.minEr,
                slAtrMult: config.slAtrMult,
                tpRMultiple: config.tpRMultiple,
                ttlMinutes: (config.ttlHours ?? 12) * 60,
              },
              t,
              "error" in ps ? undefined : { slice: ps, btc: getBtcMacro() },
            );
            if (evalCache) {
              cachedEntry = cachedEntry || {};
              cachedEntry.eSetup = setup;
              evalCache.set(cacheKey, cachedEntry);
            }
          }
          if (setup.qualified && setup.side && setup.limitPrice && setup.stopLoss && setup.takeProfit && setup.stopPct) {
            const frDec = evaluateFundingCrowding(setup.side, frStats, { mode: fundingFilterMode });
            if (frDec.allowed) {
              const score = setup.metrics.er20 * 100 + setup.metrics.adx14;
              const setupSnap = setup;
              const placeEma = () => {
                if (equity <= 0 || (isDual && sideCount(setupSnap.side!) >= maxSameSide)) return;
                const lev = setupSnap.recommendedLeverage ?? 2;
                const room = margin.budget(setupSnap.side!, lev);
                const riskBudget = room.equity * ((config.riskPercent * frDec.riskScale) / 100);
                const maxNotional = Math.min(room.equity * 0.30, room.notional);
                const notional = Math.min(maxNotional, riskBudget / (setupSnap.stopPct! + 0.0012));
                if (notional >= 5) {
                  margin.record(notional / lev);
                  pendingOrders.set(sym, {
                    symbol: sym,
                    side: setupSnap.side!,
                    limitPrice: setupSnap.limitPrice!,
                    stopLoss: setupSnap.stopLoss!,
                    takeProfit: setupSnap.takeProfit!,
                    stopDist: Math.abs(setupSnap.limitPrice! - setupSnap.stopLoss!),
                    leverage: lev,
                    notional,
                    expiresAt: t + (config.ttlHours ?? 12) * HOUR_MS,
                  });
                } else if (room.notional < 5) {
                  marginCapSkippedCount++;
                }
              };
              if (isDual) cands.push({ score, exec: placeEma });
              else placeEma();
            }
          }
        }
      }

      if (isDual) {
        cands.sort((a, b) => b.score - a.score);
        for (const c of cands) {
          if (openPositions.size + pendingOrders.size >= config.maxConcurrent) break;
          c.exec();
        }
      }

      equityPoints.push({ t, equity });
    }
    for (const sym of openPositions.keys()) {
      const bar = bars1hMapBySymbol.get(sym)?.get(t);
      if (bar) margin.marks.set(sym, bar.c);
    }
    margin.record();
  };

  const finish = (): QuantLabBacktestResult => {
    // Mark-to-market close remaining positions at end of test
    for (const [sym, pos] of openPositions.entries()) {
      const h1 = bars1hBySymbol.get(sym);
      const lastBar = h1?.[h1.length - 1];
      if (!lastBar) continue;
      const isLong = pos.side === "long";
      const grossRet = isLong ? (lastBar.c - pos.entryPrice) / pos.entryPrice : (pos.entryPrice - lastBar.c) / pos.entryPrice;
      const exitFee = pos.engine === "keltner" ? feeTakerRoundTrip : feeTimeExitRoundTrip;
      const pnl = pos.realizedPnl + pos.accFunding + pos.notional * pos.remFrac * (grossRet - exitFee);
      const netRet = pos.notional > 0 ? pnl / pos.notional : 0;
      equity += pnl;
      trades.push({
        symbol: sym,
        side: pos.side,
        entryTime: pos.entryTime,
        exitTime: lastBar.t + HOUR_MS,
        entryPrice: Number(pos.entryPrice.toFixed(6)),
        exitPrice: Number(lastBar.c.toFixed(6)),
        stopLoss: Number(pos.stopLoss.toFixed(6)),
        takeProfit: Number(pos.takeProfit.toFixed(6)),
        leverage: pos.leverage,
        notional: Number(pos.notional.toFixed(2)),
        pnlUsdt: Number(pnl.toFixed(3)),
        pnlPct: Number((netRet * 100).toFixed(2)),
        exitReason: "end_of_test",
        foldIndex: foldOf(pos.entryTime),
        initialStopLoss: Number(pos.initialStopLoss.toFixed(6)),
        partialTaken: pos.partialTaken,
      });
    }
    equityPoints.push({ t: windowEndMs, equity });

    const tbSamples: TripleBarrierSample[] = [];
    for (const tr of trades) {
      const h1 = bars1hBySymbol.get(tr.symbol);
      const initSl = tr.initialStopLoss ?? tr.stopLoss;
      const risk = Math.abs(tr.entryPrice - initSl);
      if (!h1 || !(risk > 0)) continue;
      const isLong = tr.side === "long";
      const tp1 = isLong ? tr.entryPrice + 2.0 * risk : tr.entryPrice - 2.0 * risk;
      const horizonEnd = tr.entryTime + maxHoldMsEma20;
      const startIdx = findFirstBarAfter(h1, tr.entryTime);
      const future: Array<{ high: number; low: number; close: number }> = [];
      for (let i = startIdx; i < h1.length; i++) {
        const b = h1[i];
        if (b.t > horizonEnd) break;
        future.push({ high: b.h, low: b.l, close: b.c });
      }
      const sample = computeTripleBarrierSample({
        direction: tr.side,
        entryPrice: tr.entryPrice,
        stopPrice: initSl,
        tpPrice: tp1,
        futureCandles: future,
        realizedMarginReturnPct: tr.pnlPct,
        leverage: 1,
      });
      if (sample) tbSamples.push(sample);
    }
    const tripleBarrierSummary = summarizeTripleBarrier(tbSamples);

    const finalized = finalizeMetrics({ ...config, ...margin.limits }, trades, equityPoints, windowStartMs, windowEndMs, btc1h, {
      interval: "1h",
      ...meta,
    });
    Object.assign(finalized.summary, margin.summary());
    finalized.summary.marginCapSkippedCount = marginCapSkippedCount;
    if (tripleBarrierSummary) {
      finalized.summary.tripleBarrier = tripleBarrierSummary;
    }
    return finalized;
  };

  return { timeline, stepAt, finish };
}

export function runMidTerm4hSimulation(
  config: QuantLabBacktestConfig,
  bars1hBySymbol: Map<string, OhlcvBar[]>,
  windowStartMs: number,
  windowEndMs: number,
  meta: { cachedSymbols: number; fetchedSymbols: number; startedAt: number },
  fundingBySymbol: Map<string, FundingRatePoint[]> = new Map(),
  entryUniverse?: (barClose: number) => ReadonlySet<string>,
  evalCache?: QuantLab4hEvalCache,
): QuantLabBacktestResult {
  const runner = createMidTerm4hRunner(
    config,
    bars1hBySymbol,
    windowStartMs,
    windowEndMs,
    meta,
    fundingBySymbol,
    entryUniverse,
    evalCache,
  );
  for (const t of runner.timeline) {
    runner.stepAt(t);
  }
  return runner.finish();
}

export async function runMidTerm4hSimulationAsync(
  config: QuantLabBacktestConfig,
  bars1hBySymbol: Map<string, OhlcvBar[]>,
  windowStartMs: number,
  windowEndMs: number,
  meta: { cachedSymbols: number; fetchedSymbols: number; startedAt: number },
  fundingBySymbol: Map<string, FundingRatePoint[]> = new Map(),
  entryUniverse?: (barClose: number) => ReadonlySet<string>,
  options: { evalCache?: QuantLab4hEvalCache; yieldSliceMs?: number; onFraction?: (fraction: number) => void } = {},
): Promise<QuantLabBacktestResult> {
  const runner = createMidTerm4hRunner(
    config,
    bars1hBySymbol,
    windowStartMs,
    windowEndMs,
    meta,
    fundingBySymbol,
    entryUniverse,
    options.evalCache,
  );
  const sliceMs = Math.max(8, options.yieldSliceMs ?? 20);
  const total = Math.max(1, runner.timeline.length);
  let lastYield = Date.now();
  for (let i = 0; i < runner.timeline.length; i++) {
    runner.stepAt(runner.timeline[i]);
    if ((i & 31) === 31 && Date.now() - lastYield >= sliceMs) {
      options.onFraction?.(i / total);
      await yieldToEventLoop();
      lastYield = Date.now();
    }
  }
  options.onFraction?.(1);
  await yieldToEventLoop();
  return runner.finish();
}

function computeSmaSeries(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(0);
  if (period <= 0 || values.length < period) return out;
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

function createRange15mRunner(
  config: QuantLabBacktestConfig,
  bars15mBySymbol: Map<string, OhlcvBar[]>,
  windowStartMs: number,
  windowEndMs: number,
  meta: { cachedSymbols: number; fetchedSymbols: number; startedAt: number },
) {
  bars15mBySymbol = closedSeries(bars15mBySymbol, MIN15_MS, windowEndMs);
  const btc15 = bars15mBySymbol.get("BTC") || [];
  const btc1h = aggregateBars(btc15, HOUR_MS, MIN15_MS);
  const btc1hByTime = new Map<number, { adx: number; ret1hPct: number; ema20: number; ema50: number }>();
  if (btc1h.length >= 60) {
    const closes = btc1h.map((b) => b.c);
    const ema20 = computeEmaSeries(closes, 20);
    const ema50 = computeEmaSeries(closes, 50);
    for (let i = 59; i < btc1h.length; i++) {
      const adx = computeWilderAdx14(btc1h.slice(Math.max(0, i - 39), i + 1));
      const prevC = btc1h[i - 1].c;
      const ret1hPct = prevC > 0 ? ((btc1h[i].c - prevC) / prevC) * 100 : 0;
      btc1hByTime.set(btc1h[i].t, { adx, ret1hPct, ema20: ema20[i], ema50: ema50[i] });
    }
  }

  interface Precomputed15m {
    bars: OhlcvBar[];
    idxByTime: Map<number, number>;
    rsi14: number[];
    rsi7: number[];
    atr14: number[];
    hourState: Map<number, { adx: number; trendDown: boolean; trendUp: boolean }>;
  }

  const preBySymbol = new Map<string, Precomputed15m>();
  const timelineSet = new Set<number>();
  for (const sym of config.symbols) {
    const bars = bars15mBySymbol.get(sym) || [];
    if (bars.length < 100) continue;
    const closes = bars.map((b) => b.c);
    const idxByTime = new Map<number, number>();
    bars.forEach((b, i) => {
      idxByTime.set(b.t, i);
      if (b.t >= windowStartMs && b.t < windowEndMs) timelineSet.add(b.t);
    });
    const h1 = aggregateBars(bars, HOUR_MS, MIN15_MS);
    const h1Closes = h1.map((b) => b.c);
    // 与生产 src/quant/strategies.ts 对齐：使用 1H SMA20 / SMA50 判定趋势方向
    const h1Sma20 = computeSmaSeries(h1Closes, 20);
    const h1Sma50 = computeSmaSeries(h1Closes, 50);
    const hourState = new Map<number, { adx: number; trendDown: boolean; trendUp: boolean }>();
    for (let i = 49; i < h1.length; i++) {
      const adx = computeWilderAdx14(h1.slice(Math.max(0, i - 39), i + 1));
      hourState.set(h1[i].t, {
        adx,
        trendDown: h1Sma20[i] > 0 && h1Sma50[i] > 0 && h1Sma20[i] < h1Sma50[i] && h1[i].c < h1Sma20[i],
        trendUp: h1Sma20[i] > 0 && h1Sma50[i] > 0 && h1Sma20[i] > h1Sma50[i] && h1[i].c > h1Sma20[i],
      });
    }
    preBySymbol.set(sym, {
      bars,
      idxByTime,
      rsi14: computeRsiSeries(closes, 14),
      rsi7: computeRsiSeries(closes, 7),
      atr14: computeAtrSeries(bars, 14),
      hourState,
    });
  }

  const timeline = [...timelineSet].sort((a, b) => a - b);
  const leverage = Math.floor(clamp(config.leverage, 1, 2, 2));
  const maxHourAdx = config.maxHourAdx ?? 22;
  const rsi14Oversold = config.rsi14Oversold ?? 26;
  const rsi14Overbought = 100 - rsi14Oversold;
  const rsi7Oversold = config.rsi7Oversold ?? 14;
  const rsi7Overbought = 100 - rsi7Oversold;
  const min2hRet = config.min2hReturnPct ?? 1.5;
  const slAtr = config.rangeSlAtr ?? 1.5;
  const tpAtr = config.rangeTargetAtr ?? 2.6;
  const maxHoldMs = (config.maxHoldingHours ?? 2) * HOUR_MS;
  const btcCascadePct = config.btcCascade1hPct ?? 1.0;
  const postSlCooldownMs = (config.postSlCooldownMinutes ?? 0) * 60_000;
  const allowCounterTrend = config.allowCounterTrend !== false;

  interface OpenPos {
    symbol: string;
    side: "long" | "short";
    entryTime: number;
    entryPrice: number;
    stopLoss: number;
    takeProfit: number;
    notional: number;
    leverage: number;
    expiresAt: number;
  }

  let equity = config.initialEquity;
  const openPositions = new Map<string, OpenPos>();
  const slCooldownUntil = new Map<string, number>();
  const trades: QuantLabTradeRecord[] = [];
  const equityPoints: Array<{ t: number; equity: number }> = [{ t: windowStartMs, equity }];
  const foldSpan = (windowEndMs - windowStartMs) / config.folds;
  const foldOf = (t: number) => Math.min(config.folds - 1, Math.max(0, Math.floor((t - windowStartMs) / foldSpan))) + 1;
  const costMult = clamp(config.costMultiplier, 0.5, 5.0, 1.0);
  const feeRoundTrip = 0.0012 * costMult; // 12 bps Maker entry + Taker/Maker exit (scaled by costMultiplier)
  const margin = createReplayMargin(config, () => equity, openPositions);
  let marginCapSkippedCount15m = 0;

  const stepIndex = (ti: number) => {
    const t = timeline[ti];
    // 1. Exit checks on current bar (Pure Exit: SL -> TP -> maxHolding)
    for (const [sym, pos] of [...openPositions.entries()]) {
      const pre = preBySymbol.get(sym);
      const idx = pre?.idxByTime.get(t);
      if (!pre || idx === undefined) continue;
      const bar = pre.bars[idx];
      const isLong = pos.side === "long";
      const hitSl = isLong ? bar.l <= pos.stopLoss : bar.h >= pos.stopLoss;
      const hitTp = isLong ? bar.h >= pos.takeProfit : bar.l <= pos.takeProfit;
      const hitTime = t + MIN15_MS >= pos.expiresAt;
      if (hitSl || hitTp || hitTime) {
        const exitPrice = hitSl ? pos.stopLoss : hitTp ? pos.takeProfit : bar.c;
        const exitReason = hitSl ? "stop_loss" : hitTp ? "take_profit" : "max_holding";
        const grossRet = isLong ? (exitPrice - pos.entryPrice) / pos.entryPrice : (pos.entryPrice - exitPrice) / pos.entryPrice;
        const netRet = grossRet - feeRoundTrip;
        const pnl = pos.notional * netRet;
        equity += pnl;
        trades.push({
          symbol: sym,
          side: pos.side,
          entryTime: pos.entryTime,
          exitTime: t + MIN15_MS,
          entryPrice: Number(pos.entryPrice.toFixed(6)),
          exitPrice: Number(exitPrice.toFixed(6)),
          stopLoss: Number(pos.stopLoss.toFixed(6)),
          takeProfit: Number(pos.takeProfit.toFixed(6)),
          leverage: pos.leverage,
          notional: Number(pos.notional.toFixed(2)),
          pnlUsdt: Number(pnl.toFixed(3)),
          pnlPct: Number((netRet * 100).toFixed(2)),
          exitReason,
          foldIndex: foldOf(pos.entryTime),
        });
        if (hitSl && postSlCooldownMs > 0) {
          slCooldownUntil.set(`${sym}:${pos.side}`, t + MIN15_MS + postSlCooldownMs);
        }
        openPositions.delete(sym);
        margin.record();
      }
    }

    // 2. Entry scan on closed previous 15m bar -> passive GTX fill attempt at -5 bps on bar t
    const closedHourOpen = Math.floor(t / HOUR_MS) * HOUR_MS - HOUR_MS;
    const btcHour = btc1hByTime.get(closedHourOpen);

    for (const sym of config.symbols) {
      if (openPositions.has(sym) || openPositions.size >= config.maxConcurrent) continue;
      const pre = preBySymbol.get(sym);
      const idx = pre?.idxByTime.get(t);
      if (!pre || idx === undefined || idx < 20) continue;

      const hr = pre.hourState.get(closedHourOpen);
      if (!hr || hr.adx <= 0 || hr.adx > maxHourAdx) continue;

      const curIdx = idx - 1; // last closed 15m bar
      const prevIdx = idx - 2;
      const curBar = pre.bars[curIdx];
      const prevBar = pre.bars[prevIdx];
      const bar2hAgo = pre.bars[Math.max(0, prevIdx - 8)];
      const atr = pre.atr14[curIdx];
      if (!atr || curBar.c <= 0) continue;
      const atrPct = atr / curBar.c;
      if (atrPct <= 0 || atrPct >= 0.03) continue;

      const prev2hRetPct = bar2hAgo.c > 0 ? ((prevBar.c - bar2hAgo.c) / bar2hAgo.c) * 100 : 0;
      const rsi14 = pre.rsi14[curIdx];
      const prevRsi14 = pre.rsi14[prevIdx];
      const rsi7 = pre.rsi7[curIdx];
      const prevRsi7 = pre.rsi7[prevIdx];

      let side: "long" | "short" | null = null;
      const longSlowHit = prevRsi14 <= rsi14Oversold;
      const longFastHit = rsi7Oversold > 0 && prevRsi7 <= rsi7Oversold;
      const longRsiTurnUp =
        longSlowHit && longFastHit
          ? rsi14 > prevRsi14 || rsi7 > prevRsi7
          : longSlowHit
            ? rsi14 > prevRsi14
            : longFastHit
              ? rsi7 > prevRsi7
              : false;
      const shortSlowHit = prevRsi14 >= rsi14Overbought;
      const shortFastHit = rsi7Oversold > 0 && prevRsi7 >= rsi7Overbought;
      const shortRsiTurnDown =
        shortSlowHit && shortFastHit
          ? rsi14 < prevRsi14 || rsi7 < prevRsi7
          : shortSlowHit
            ? rsi14 < prevRsi14
            : shortFastHit
              ? rsi7 < prevRsi7
              : false;

      const longHit =
        (longSlowHit || longFastHit) &&
        prev2hRetPct <= -min2hRet &&
        longRsiTurnUp &&
        curBar.c > prevBar.c;
      const shortHit =
        (shortSlowHit || shortFastHit) &&
        prev2hRetPct >= min2hRet &&
        shortRsiTurnDown &&
        curBar.c < prevBar.c;

      if (longHit) side = "long";
      else if (shortHit) side = "short";
      if (!side) continue;

      // Counter-trend option
      if (!allowCounterTrend) {
        if (side === "long" && hr.trendDown) continue;
        if (side === "short" && hr.trendUp) continue;
      }

      // Post-SL same-symbol same-side cooldown
      const cdUntil = slCooldownUntil.get(`${sym}:${side}`) || 0;
      if (t < cdUntil) continue;

      // BTC cascade protection (exact production invariant)
      if (btcHour) {
        if (side === "long" && (btcHour.ret1hPct <= -btcCascadePct || (btcHour.adx >= 28 && btcHour.ret1hPct <= -0.2))) {
          continue;
        }
        if (side === "short" && (btcHour.ret1hPct >= btcCascadePct || (btcHour.adx >= 28 && btcHour.ret1hPct >= 0.2))) {
          continue;
        }
      }


      // 与生产 src/quant/strategies.ts 对齐：scalpFloorPriceCap = 0.03 / leverage 及高波动 0.5x 风险缩放
      const scalpFloorPriceCap = 0.03 / Math.max(1, leverage);
      const rangeStopCap = Math.max(0.01, Math.min(0.015, scalpFloorPriceCap));
      const stopPct = Math.max(0.002, Math.min(rangeStopCap, atrPct * slAtr));
      if (stopPct < atrPct) continue;
      const targetPct = Math.min(0.035, Math.max(0.004, atrPct * tpAtr), stopPct * (tpAtr / slAtr));
      // Net Maker R:R check (12 bps round-trip)
      const netReward = targetPct - feeRoundTrip;
      const netRisk = stopPct + feeRoundTrip;
      if (netReward < 0.001 || netReward / netRisk < 1.2) continue;

      // Passive GTX limit at -5 bps improvement, filled if current bar touches limit price
      const barNow = pre.bars[idx];
      const limitPrice = side === "long" ? curBar.c * (1 - 0.0005) : curBar.c * (1 + 0.0005);
      const filled = side === "long" ? barNow.l <= limitPrice : barNow.h >= limitPrice;
      if (!filled) continue;

      // 高波动风险折半（对齐 VOLATILITY_REGIME: baselineBars=100, highExpansion=1.8, highAtrFraction=0.015, highRiskScale=0.5）
      let atrBaseline = 0;
      const baseStart = Math.max(0, curIdx - 100);
      let baseCount = 0;
      for (let bi = baseStart; bi < curIdx; bi++) {
        const av = pre.atr14[bi];
        if (av > 0) {
          atrBaseline += av;
          baseCount++;
        }
      }
      if (baseCount > 0) atrBaseline /= baseCount;
      const isHighVol = atrPct >= 0.015 || (atrBaseline > 0 && atr / atrBaseline >= 1.8);
      const volRiskScale = isHighVol ? 0.5 : 1;

      if (equity <= 0) continue;
      const room = margin.budget(side, leverage);
      const riskBudget = room.equity * (config.riskPercent / 100) * volRiskScale;
      const maxNotional15m = Math.min(room.equity * 0.4, room.notional);
      const notional = Math.min(maxNotional15m, riskBudget / (stopPct + feeRoundTrip));
      if (notional < 5) {
        if (room.notional < 5) marginCapSkippedCount15m++;
        continue;
      }

      const stopLoss = side === "long" ? limitPrice * (1 - stopPct) : limitPrice * (1 + stopPct);
      const takeProfit = side === "long" ? limitPrice * (1 + targetPct) : limitPrice * (1 - targetPct);

      // 保守盘中路径：同根 15m K 线成交后若击穿止损，立即按止损结算，禁止把已打损仓位留到下一根
      margin.record(notional / leverage);
      const instantSl = side === "long" ? barNow.l <= stopLoss : barNow.h >= stopLoss;
      if (instantSl) {
        const grossRet = side === "long" ? (stopLoss - limitPrice) / limitPrice : (limitPrice - stopLoss) / limitPrice;
        const netRet = grossRet - feeRoundTrip;
        const pnl = notional * netRet;
        equity += pnl;
        margin.record();
        trades.push({
          symbol: sym,
          side,
          entryTime: t,
          exitTime: t + MIN15_MS,
          entryPrice: Number(limitPrice.toFixed(6)),
          exitPrice: Number(stopLoss.toFixed(6)),
          stopLoss: Number(stopLoss.toFixed(6)),
          takeProfit: Number(takeProfit.toFixed(6)),
          leverage,
          notional: Number(notional.toFixed(2)),
          pnlUsdt: Number(pnl.toFixed(3)),
          pnlPct: Number((netRet * 100).toFixed(2)),
          exitReason: "stop_loss",
          foldIndex: foldOf(t),
        });
        if (postSlCooldownMs > 0) {
          slCooldownUntil.set(`${sym}:${side}`, t + MIN15_MS + postSlCooldownMs);
        }
        continue;
      }

      openPositions.set(sym, {
        symbol: sym,
        side,
        entryTime: t,
        entryPrice: limitPrice,
        stopLoss,
        takeProfit,
        notional,
        leverage,
        expiresAt: t + maxHoldMs,
      });
      margin.marks.set(sym, limitPrice);
    }
    for (const sym of openPositions.keys()) {
      const pre = preBySymbol.get(sym);
      const idx = pre?.idxByTime.get(t);
      if (pre && idx !== undefined) margin.marks.set(sym, pre.bars[idx].c);
    }
    margin.record();

    if (ti % 16 === 0) equityPoints.push({ t, equity });
  };

  const finish = (): QuantLabBacktestResult => {
    // Mark-to-market close remaining open 15m positions at end of test (consistent with 4H simulation)
    for (const [sym, pos] of openPositions.entries()) {
      const pre = preBySymbol.get(sym);
      const lastBar = pre?.bars[pre.bars.length - 1];
      if (!lastBar) continue;
      const isLong = pos.side === "long";
      const grossRet = isLong ? (lastBar.c - pos.entryPrice) / pos.entryPrice : (pos.entryPrice - lastBar.c) / pos.entryPrice;
      const netRet = grossRet - feeRoundTrip;
      const pnl = pos.notional * netRet;
      equity += pnl;
      trades.push({
        symbol: sym,
        side: pos.side,
        entryTime: pos.entryTime,
        exitTime: lastBar.t + MIN15_MS,
        entryPrice: Number(pos.entryPrice.toFixed(6)),
        exitPrice: Number(lastBar.c.toFixed(6)),
        stopLoss: Number(pos.stopLoss.toFixed(6)),
        takeProfit: Number(pos.takeProfit.toFixed(6)),
        leverage: pos.leverage,
        notional: Number(pos.notional.toFixed(2)),
        pnlUsdt: Number(pnl.toFixed(3)),
        pnlPct: Number((netRet * 100).toFixed(2)),
        exitReason: "end_of_test",
        foldIndex: foldOf(pos.entryTime),
      });
    }
    equityPoints.push({ t: windowEndMs, equity });
    const finalized = finalizeMetrics({ ...config, ...margin.limits }, trades, equityPoints, windowStartMs, windowEndMs, btc15, {
      interval: "15m",
      ...meta,
    });
    Object.assign(finalized.summary, margin.summary());
    finalized.summary.marginCapSkippedCount = marginCapSkippedCount15m;
    return finalized;
  };

  return { timelineLength: timeline.length, stepIndex, finish };
}

export function runRange15mSimulation(
  config: QuantLabBacktestConfig,
  bars15mBySymbol: Map<string, OhlcvBar[]>,
  windowStartMs: number,
  windowEndMs: number,
  meta: { cachedSymbols: number; fetchedSymbols: number; startedAt: number },
): QuantLabBacktestResult {
  const runner = createRange15mRunner(config, bars15mBySymbol, windowStartMs, windowEndMs, meta);
  for (let ti = 0; ti < runner.timelineLength; ti++) {
    runner.stepIndex(ti);
  }
  return runner.finish();
}

export async function runRange15mSimulationAsync(
  config: QuantLabBacktestConfig,
  bars15mBySymbol: Map<string, OhlcvBar[]>,
  windowStartMs: number,
  windowEndMs: number,
  meta: { cachedSymbols: number; fetchedSymbols: number; startedAt: number },
  options: { yieldSliceMs?: number; onFraction?: (fraction: number) => void } = {},
): Promise<QuantLabBacktestResult> {
  const runner = createRange15mRunner(config, bars15mBySymbol, windowStartMs, windowEndMs, meta);
  const sliceMs = Math.max(8, options.yieldSliceMs ?? 20);
  const total = Math.max(1, runner.timelineLength);
  let lastYield = Date.now();
  for (let ti = 0; ti < runner.timelineLength; ti++) {
    runner.stepIndex(ti);
    if ((ti & 127) === 127 && Date.now() - lastYield >= sliceMs) {
      options.onFraction?.(ti / total);
      await yieldToEventLoop();
      lastYield = Date.now();
    }
  }
  options.onFraction?.(1);
  await yieldToEventLoop();
  return runner.finish();
}

export async function loadQuantLabSimulationInputs(
  rawConfig: Partial<QuantLabBacktestConfig>,
  deps: {
    now?: number;
    loadBars?: (symbol: string, interval: "1h" | "15m", startMs: number, endMs: number) => Promise<OhlcvBar[]>;
    loadFunding?: (symbol: string, startMs: number, endMs: number) => Promise<FundingRatePoint[]>;
  } = {},
): Promise<{
  config: QuantLabBacktestConfig;
  is4h: boolean;
  windowStartMs: number;
  windowEndMs: number;
  barsBySymbol: Map<string, OhlcvBar[]>;
  fundingBySymbol: Map<string, FundingRatePoint[]>;
  cachedSymbols: number;
  fetchedSymbols: number;
}> {
  const config = validateQuantLabConfig(rawConfig);
  Object.assign(config, await runtimeReplayLimits(config));
  const now = deps.now ?? Date.now();
  const is4h = config.strategy === "midterm_4h_ema20_gtx" || config.strategy === "midterm_4h_dual_trend";
  const interval: "1h" | "15m" = is4h ? "1h" : "15m";
  const stepMs = interval === "1h" ? HOUR_MS : MIN15_MS;
  const windowEndMs = Math.floor(now / stepMs) * stepMs;
  const windowStartMs = windowEndMs - config.days * 24 * HOUR_MS;
  const warmupMs = interval === "1h" ? 60 * 24 * HOUR_MS : 4 * 24 * HOUR_MS;
  const fetchStartMs = windowStartMs - warmupMs;

  const fetchList = Array.from(new Set(["BTC", ...config.symbols]));
  const barsBySymbol = new Map<string, OhlcvBar[]>();
  const fundingBySymbol = new Map<string, FundingRatePoint[]>();
  let cachedSymbols = 0;
  let fetchedSymbols = 0;

  const needFunding = is4h && (config.applyRealFunding || (config.fundingFilterMode && config.fundingFilterMode !== "off"));
  const fetchConcurrency = 3;
  let nextIdx = 0;
  await Promise.all(
    Array.from({ length: Math.min(fetchConcurrency, fetchList.length) }, async () => {
      while (nextIdx < fetchList.length) {
        const sym = fetchList[nextIdx++];
        const [barRes, fr] = await Promise.all([
          loadCachedBars(sym, interval, fetchStartMs, windowEndMs, deps.loadBars),
          needFunding
            ? loadCachedFundingRates(sym, fetchStartMs, windowEndMs, deps.loadFunding)
            : Promise.resolve(null as FundingRatePoint[] | null),
        ]);
        barsBySymbol.set(sym, barRes.bars);
        if (barRes.fromCache) cachedSymbols++;
        else fetchedSymbols++;
        if (fr) fundingBySymbol.set(sym, fr);
      }
    }),
  );

  return {
    config,
    is4h,
    windowStartMs,
    windowEndMs,
    barsBySymbol,
    fundingBySymbol,
    cachedSymbols,
    fetchedSymbols,
  };
}

export async function runQuantLabBacktest(
  rawConfig: Partial<QuantLabBacktestConfig>,
  deps: {
    db?: Client;
    now?: number;
    persist?: boolean;
    loadBars?: (symbol: string, interval: "1h" | "15m", startMs: number, endMs: number) => Promise<OhlcvBar[]>;
    loadFunding?: (symbol: string, startMs: number, endMs: number) => Promise<FundingRatePoint[]>;
    onProgress?: (stage: string, progressPct: number) => void;
  } = {},
): Promise<QuantLabBacktestResult> {
  const startedAt = Date.now();
  const db = deps.db ?? defaultDb;
  deps.onProgress?.("正在读取缓存 / 拉取历史 K 线与资金费率…", 10);
  const {
    config,
    is4h,
    windowStartMs,
    windowEndMs,
    barsBySymbol,
    fundingBySymbol,
    cachedSymbols,
    fetchedSymbols,
  } = await loadQuantLabSimulationInputs(rawConfig, deps);

  deps.onProgress?.("正在执行确定性历史 K 线仿真…", 25);
  const result = is4h
    ? await runMidTerm4hSimulationAsync(
        config,
        barsBySymbol,
        windowStartMs,
        windowEndMs,
        { cachedSymbols, fetchedSymbols, startedAt },
        fundingBySymbol,
        undefined,
        {
          onFraction: (frac) => {
            const pct = Math.min(84, Math.max(25, Math.round(25 + frac * 58)));
            deps.onProgress?.("正在执行确定性历史 K 线仿真…", pct);
          },
        },
      )
    : await runRange15mSimulationAsync(
        config,
        barsBySymbol,
        windowStartMs,
        windowEndMs,
        { cachedSymbols, fetchedSymbols, startedAt },
        {
          onFraction: (frac) => {
            const pct = Math.min(84, Math.max(25, Math.round(25 + frac * 58)));
            deps.onProgress?.("正在执行确定性历史 K 线仿真…", pct);
          },
        },
      );

  const quality = analyzeQuantLabDataQuality(barsBySymbol, windowStartMs, windowEndMs);
  result.dataWindow = {
    ...result.dataWindow,
    dataSource: quality.dataSource,
    isTestnetData: quality.isTestnetData,
    abnormalWickBars: quality.abnormalWickBars,
    maxSingleBarRangePct: quality.maxSingleBarRangePct,
    warnings: quality.warnings,
  };

  if (deps.persist !== false) {
    deps.onProgress?.("正在保存回测记录…", 88);
    await initQuantLabStorage(db);
    await db.execute({
      sql: `INSERT INTO quant_lab_backtest_runs(id, strategy, label, config_json, summary_json, result_json, ai_diagnosis_json, created_at)
            VALUES(?,?,?,?,?,?,NULL,?)`,
      args: [
        result.id,
        result.config.strategy,
        result.config.label || "",
        JSON.stringify(result.config),
        JSON.stringify(result.summary),
        JSON.stringify(result),
        result.createdAt,
      ],
    });
  }

  return result;
}

export async function listQuantLabRuns(db: Client = defaultDb, limit = 20): Promise<QuantLabSavedRunSummary[]> {
  await initQuantLabStorage(db);
  const res = await db.execute({
    sql: `SELECT id, strategy, label, config_json, summary_json, ai_diagnosis_json, applied_at, created_at
          FROM quant_lab_backtest_runs
          ORDER BY created_at DESC
          LIMIT ?`,
    args: [Math.max(1, Math.min(50, limit))],
  });
  return (res.rows as any[]).map((r) => ({
    id: String(r.id),
    createdAt: String(r.created_at),
    strategy: String(r.strategy) as QuantLabStrategyId,
    label: String(r.label || ""),
    config: JSON.parse(String(r.config_json)),
    summary: JSON.parse(String(r.summary_json)),
    hasAiDiagnosis: Boolean(r.ai_diagnosis_json),
    appliedAt: r.applied_at ? String(r.applied_at) : null,
  }));
}

export async function getQuantLabRun(
  id: string,
  db: Client = defaultDb,
): Promise<{ result: QuantLabBacktestResult; aiDiagnosis: unknown | null; appliedAt: string | null; appliedKeys: string[] } | null> {
  await initQuantLabStorage(db);
  const res = await db.execute({
    sql: "SELECT result_json, ai_diagnosis_json, applied_at, applied_keys_json FROM quant_lab_backtest_runs WHERE id=? LIMIT 1",
    args: [id],
  });
  const row = res.rows[0] as any;
  if (!row) return null;
  let appliedKeys: string[] = [];
  try {
    if (row.applied_keys_json) appliedKeys = JSON.parse(String(row.applied_keys_json));
  } catch {}
  return {
    result: JSON.parse(String(row.result_json)),
    aiDiagnosis: row.ai_diagnosis_json ? JSON.parse(String(row.ai_diagnosis_json)) : null,
    appliedAt: row.applied_at ? String(row.applied_at) : null,
    appliedKeys,
  };
}

export async function saveQuantLabDiagnosis(id: string, diagnosis: unknown, db: Client = defaultDb): Promise<void> {
  await initQuantLabStorage(db);
  await db.execute({
    sql: "UPDATE quant_lab_backtest_runs SET ai_diagnosis_json=? WHERE id=?",
    args: [JSON.stringify(diagnosis), id],
  });
}

export async function markQuantLabRunApplied(id: string, appliedKeys: string[], db: Client = defaultDb): Promise<string> {
  await initQuantLabStorage(db);
  const nowIso = new Date().toISOString();
  await db.execute({
    sql: "UPDATE quant_lab_backtest_runs SET applied_at=?, applied_keys_json=? WHERE id=?",
    args: [nowIso, JSON.stringify(appliedKeys), id],
  });
  return nowIso;
}

export async function deleteQuantLabRun(id: string, db: Client = defaultDb): Promise<boolean> {
  await initQuantLabStorage(db);
  const res = await db.execute({
    sql: "DELETE FROM quant_lab_backtest_runs WHERE id=?",
    args: [id],
  });
  return Number(res.rowsAffected || 0) > 0;
}

export async function pruneQuantLabRuns(
  opts: { keepApplied?: boolean; keepRunId?: string | null } = {},
  db: Client = defaultDb,
): Promise<number> {
  await initQuantLabStorage(db);
  const clauses: string[] = [];
  const args: any[] = [];
  if (opts.keepApplied !== false) {
    clauses.push("(applied_at IS NULL OR applied_at = '')");
  }
  if (opts.keepRunId) {
    clauses.push("id != ?");
    args.push(opts.keepRunId);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const res = await db.execute({
    sql: `DELETE FROM quant_lab_backtest_runs ${where}`,
    args,
  });
  return Number(res.rowsAffected || 0);
}
