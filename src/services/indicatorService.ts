/**
 * 指标服务（RSI/MACD/ATR/ADX）
 * 中文注释：统一从 SharedMarketDataCache 获取K线并计算技术指标，结果填充到 MarketData 结构，供过滤器直接使用
 */
import { scannerMarketDataCache } from "./scannerMarketDataCache";
import { MarketData } from "../scanner/types";
import { getSymbolFilterMode, getAllowedSymbols } from "../system/symbolRegistry";
import { peekCandidatePoolManager } from "../scanner/dataAcquisition/candidatePoolManager";
import { IndicatorMemo, indicatorMemoKey } from "../scanner/utils/indicatorMemo";
import { computeIndicatorSnapshot, type IndicatorSnapshot } from "../scanner/utils/indicatorContract";
import { bindIndicatorSource, configuredIndicatorSource } from "../scanner/utils/indicatorComparison";
import { candleDurationMs } from "../utils/candleTiming";
import { incMetric } from "../utils/metrics";

interface CacheEntry<T> { ts: number; value: T }
const rsiCache: Map<string, CacheEntry<number>> = new Map();
const macdCache: Map<string, CacheEntry<number>> = new Map();
const contractCache = new IndicatorMemo<IndicatorSnapshot>();

function toContract(symbol: string): string {
  const upper = String(symbol || "").toUpperCase();
  let contract = upper;
  if (contract.includes("-USDT")) contract = contract.replace("-USDT", "_USDT");
  if (!contract.includes("_USDT")) contract = `${contract}_USDT`;
  return contract;
}

function normalizeBaseSymbol(symbol: unknown): string {
  return String(symbol || "").toUpperCase().replace(/[-_]?USDT$/i, "").trim();
}

/**
 * 计算RSI（Wilder版本近似）
 */
function computeRSISeries(closes: number[], period: number = 14): number[] {
  if (!closes || closes.length < period + 1) return Array(closes.length).fill(50);
  const out: number[] = Array(closes.length).fill(50);
  let gains = 0, losses = 0;
  for (let i = 1; i <= period; i++) {
    const ch = closes[i] - closes[i - 1];
    if (ch > 0) gains += ch; else losses -= ch;
  }
  out[period] = 100 - 100 / (1 + (gains / Math.max(losses, 1e-9)));
  for (let i = period + 1; i < closes.length; i++) {
    const ch = closes[i] - closes[i - 1];
    gains = (gains * (period - 1) + Math.max(ch, 0)) / period;
    losses = (losses * (period - 1) + Math.max(-ch, 0)) / period;
    out[i] = 100 - 100 / (1 + (gains / Math.max(losses, 1e-9)));
  }
  for (let i = 0; i < closes.length; i++) if (!Number.isFinite(out[i])) out[i] = 50;
  return out;
}

/**
 * 计算MACD（返回 DIF=EMA12-EMA26 的最后值）
 */
function computeMACDLast(closes: number[]): number {
  if (!closes || closes.length < 26) return 0;
  let e12 = closes[0], e26 = closes[0];
  const k12 = 2 / (12 + 1), k26 = 2 / (26 + 1);
  for (let i = 1; i < closes.length; i++) {
    e12 = closes[i] * k12 + e12 * (1 - k12);
    e26 = closes[i] * k26 + e26 * (1 - k26);
  }
  return e12 - e26;
}

/**
 * 附加指标到 MarketData 数组（原地修改）
 */
export async function attachIndicators(
  items: MarketData[],
  opts?: { timeframe?: string; ttlMs?: number; fetchLimit?: number; maxFetchesPerRun?: number }
): Promise<void> {
  const timeframe = opts?.timeframe ?? "15m";
  const ttlMs = Math.max(10_000, opts?.ttlMs ?? 120_000);
  const fetchLimit = Math.max(60, Math.min(500, opts?.fetchLimit ?? 150));
  const maxFetches = Math.max(1, opts?.maxFetchesPerRun ?? 20);
  const now = Date.now();

  let fetchBudget = maxFetches;
  let mode: "whitelist" | "blacklist" = "whitelist";
  let allowed: string[] = [];
  try {
    mode = await getSymbolFilterMode();
    allowed = await getAllowedSymbols();
  } catch {}
  const allowedSet = new Set(allowed.map((symbol) => normalizeBaseSymbol(symbol)));
  const candidateSet = mode === "blacklist"
    ? new Set((peekCandidatePoolManager()?.getCandidateSymbols() || []).map((symbol) => normalizeBaseSymbol(symbol)))
    : null;

  for (const d of items) {
    d.indicatorShadow = { schema: "closed-indicators-v1", timeframe, sourceKey: "unknown",
      observedAt: now, status: "missing", reason: "outside_indicator_universe" };
    try {
      const symbol = toContract(d.symbol);
      const inputKey = () => indicatorMemoKey(symbol, timeframe, { fetchLimit, schema: "closed-indicators-v1" });
      const key = inputKey();
      const route = configuredIndicatorSource();
      d.indicatorShadow.sourceKey = key;
      const base = normalizeBaseSymbol(d.symbol);
      // 中文注释：若不在允许列表，跳过指标计算（减少远端请求与CPU）
      if (!allowedSet.has(base)) {
        continue;
      }
      // 中文注释：黑名单模式下指标K线只服务候选池，避免全市场快照消耗K线预算。
      if (mode === "blacklist" && !(candidateSet?.has(base))) {
        continue;
      }
      const k = key;
      const contract = contractCache.get(key, now);
      const rc = rsiCache.get(k);
      const mc = macdCache.get(k);

      const rsiFresh = !!rc && (now - rc.ts < ttlMs);
      const macdFresh = !!mc && (now - mc.ts < ttlMs);

      // 若两者缓存均新鲜，直接回填并跳过K线获取
      if (rsiFresh && macdFresh && contract) {
        d.rsi = rc!.value;
        d.macd = mc!.value;
        d.indicatorShadow = bindIndicatorSource({ ...contract, observedAt: now }, d, route);
        continue;
      }

      // 预算耗尽则跳过剩余symbol，本轮不再触发远端访问
      if (fetchBudget <= 0) {
        d.indicatorShadow = { ...d.indicatorShadow, status: "budget_exhausted", reason: "fetch_budget_exhausted" };
        // 尽量使用已有缓存（若存在其一）
        if (rsiFresh) d.rsi = rc!.value;
        if (macdFresh) d.macd = mc!.value;
        continue;
      }

      // 获取K线并计算（仅当预算允许）
      fetchBudget -= 1; // Failed requests consume the same budget as successful ones.
      const candles = await scannerMarketDataCache.getCandles(symbol, timeframe, fetchLimit);
      if (inputKey() !== key) {
        d.indicatorShadow = { ...d.indicatorShadow, status: "invalid", reason: "source_changed_during_fetch" };
        continue;
      }
      let snapshot = computeIndicatorSnapshot(candles, timeframe, now, key);
      const duration = candleDurationMs(timeframe);
      if (route?.exchange === "binance" && duration && fetchBudget > 0 &&
          (snapshot.status === "missing" || snapshot.status === "insufficient_history" || snapshot.status === "stale")) {
        // Retry the same closed boundary. The legacy indicators still use the rolling feed.
        fetchBudget -= 1;
        incMetric("signals:indicator_closed_window_retry");
        const through = Math.floor(now / duration) * duration;
        const bounded = await scannerMarketDataCache.getCandlesThrough(symbol, timeframe, fetchLimit, through)
          .catch(() => undefined);
        if (inputKey() !== key) {
          d.indicatorShadow = { ...d.indicatorShadow, status: "invalid", reason: "source_changed_during_fetch" };
          continue;
        }
        const recovered = bounded && computeIndicatorSnapshot(bounded, timeframe, now, key);
        if (recovered?.status === "valid") incMetric("signals:indicator_closed_window_recovered");
        snapshot = {
          ...(recovered?.status === "valid" ? recovered : snapshot),
          candleRead: { through, rollingCount: candles.length, boundedCount: bounded?.length,
            recovered: recovered?.status === "valid" },
        };
      }
      d.indicatorShadow = bindIndicatorSource(snapshot, d, route);
      contractCache.set(key, timeframe, now, ttlMs, d.indicatorShadow);
      const closes: number[] = (candles || []).map((c: any) => {
        if (c && typeof c === "object" && "c" in c) return Number.parseFloat(String(c.c));
        if (Array.isArray(c)) return Number.parseFloat(String(c[2]));
        return NaN;
      }).filter((n: number) => Number.isFinite(n));

      let rsiLast: number | undefined = rc?.value;
      if (!rsiFresh) {
        const rsiSeries = computeRSISeries(closes, 14);
        rsiLast = rsiSeries.at(-1) ?? 50;
        rsiCache.set(k, { ts: now, value: rsiLast! });
      }

      let macdLast: number | undefined = mc?.value;
      if (!macdFresh) {
        macdLast = computeMACDLast(closes);
        macdCache.set(k, { ts: now, value: macdLast! });
      }

      d.rsi = rsiLast;
      d.macd = macdLast;
    } catch {
      d.indicatorShadow = { ...d.indicatorShadow, status: "fetch_error", reason: "indicator_fetch_failed" };
      // 数据不足或网络错误时跳过，不中断整体流程
    }
  }
}
