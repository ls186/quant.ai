import { createLogger } from "../../utils/loggerUtils";
import { incMetric } from "../../utils/metrics";
import { scannerEventBus } from "../utils/eventBus";
import type { MarketSnapshot } from "../types";
import { getTradableBaseSymbols, shouldIncludeInScannerUniverse } from "../../system/tradableUniverse";
import { scheduleExchangeRequest, noteExchangeRateLimit } from "../../services/exchangeRateLimiter";
import { publicPriceSource } from "../../services/marketPriceSource";
import { gatePublicRestBaseUrl } from "../../services/gateEndpointConfig";

const logger = createLogger({
  name: "gate-rest-poller",
  level: "info",
});

export interface GateRestPollerConfig {
  pollInterval?: number;
  baseUrl?: string;
  layeredScan?: {
    enabled?: boolean;
    coarseIntervalMs?: number;
    fineIntervalMs?: number;
  };
}

export class GateRestPoller {
  private readonly baseUrl: string;
  private pollInterval: number;
  private layeredEnabled: boolean;
  private coarseIntervalMs: number;
  private fineIntervalMs: number;
  private isRunning = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private coarseTimer: NodeJS.Timeout | null = null;
  private fineTimer: NodeJS.Timeout | null = null;
  private fineStartTimer: NodeJS.Timeout | null = null;
  private cachedFullSnapshot: MarketSnapshot[] = [];

  constructor(config: GateRestPollerConfig = {}) {
    const isTestnet = process.env.GATE_USE_TESTNET === "true";
    this.baseUrl = config.baseUrl || gatePublicRestBaseUrl(isTestnet);
    this.pollInterval = config.pollInterval ?? 60_000;
    this.layeredEnabled = config.layeredScan?.enabled ?? true;
    this.coarseIntervalMs = config.layeredScan?.coarseIntervalMs ?? 60_000;
    this.fineIntervalMs = config.layeredScan?.fineIntervalMs ?? 15_000;
  }

  start(): void {
    if (this.isRunning) return;
    this.isRunning = true;
    if (this.layeredEnabled) {
      logger.info(`启动 Gate 分层扫描轮询器 (粗筛=${this.coarseIntervalMs}ms, 精扫=${this.fineIntervalMs}ms)`);
      void this.pollCoarse();
      this.coarseTimer = setInterval(() => void this.pollCoarse(), this.coarseIntervalMs);
      this.fineStartTimer = setTimeout(() => {
        if (!this.isRunning) return;
        void this.pollFine();
        this.fineTimer = setInterval(() => void this.pollFine(), this.fineIntervalMs);
      }, 5000);
    } else {
      void this.pollLegacy();
      this.pollTimer = setInterval(() => void this.pollLegacy(), this.pollInterval);
    }
  }

  stop(): void {
    this.isRunning = false;
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    if (this.coarseTimer) { clearInterval(this.coarseTimer); this.coarseTimer = null; }
    if (this.fineTimer) { clearInterval(this.fineTimer); this.fineTimer = null; }
    if (this.fineStartTimer) { clearTimeout(this.fineStartTimer); this.fineStartTimer = null; }
  }

  updateConfig(config: { interval?: number; tieredScanEnabled?: boolean; coarseInterval?: number; fineInterval?: number }): void {
    if (typeof config.interval === "number" && config.interval > 0) this.pollInterval = config.interval;
    if (typeof config.tieredScanEnabled === "boolean") this.layeredEnabled = config.tieredScanEnabled;
    if (typeof config.coarseInterval === "number" && config.coarseInterval > 0) this.coarseIntervalMs = config.coarseInterval;
    if (typeof config.fineInterval === "number" && config.fineInterval > 0) this.fineIntervalMs = config.fineInterval;
    if (this.isRunning) {
      this.stop();
      this.start();
    }
  }

  private async pollCoarse(): Promise<void> {
    if (!this.isRunning) return;
    try {
      const snapshots = await this.fetchMarketSnapshots();
      this.cachedFullSnapshot = snapshots;
      scannerEventBus.emit("market:coarse_snapshots", snapshots);
    } catch (error) {
      logger.error("Gate 粗筛轮询失败:", error);
    }
  }

  private async pollFine(): Promise<void> {
    if (!this.isRunning) return;
    if (this.cachedFullSnapshot.length > 0) {
      scannerEventBus.emit("market:fine_snapshots", this.cachedFullSnapshot);
    }
  }

  private async pollLegacy(): Promise<void> {
    if (!this.isRunning) return;
    try {
      const snapshots = await this.fetchMarketSnapshots();
      scannerEventBus.emit("market:snapshots", snapshots);
    } catch (error) {
      logger.error("Gate 市场轮询失败:", error);
    }
  }

  private async fetchMarketSnapshots(): Promise<MarketSnapshot[]> {
    const url = `${this.baseUrl}/api/v4/futures/usdt/tickers`;
    const priceSource = publicPriceSource(url);
    try {
      const response = await scheduleExchangeRequest(
        "ticker",
        () => fetch(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(12_000) }),
        "gate",
      );
      if (!response.ok) {
        if (response.status === 429) noteExchangeRateLimit("ticker", new Error(`HTTP ${response.status}`), "gate");
        throw new Error(`Gate HTTP ${response.status}: ${response.statusText}`);
      }
      const rows = (await response.json()) as any[];
      if (!Array.isArray(rows)) throw new Error("Gate tickers 响应不是数组");
      incMetric("rest_poller:gate:fetch_ok");

      const tradable = await getTradableBaseSymbols().catch(() => []);
      const tradableSet = new Set(tradable);
      const now = Date.now();

      return rows
        .filter((item) => {
          const contract = String(item?.contract || "").toUpperCase();
          if (!contract.endsWith("_USDT")) return false;
          const base = contract.replace(/_USDT$/i, "");
          return (tradableSet.size === 0 || tradableSet.has(base)) && shouldIncludeInScannerUniverse(base);
        })
        .map((item) => {
          const symbol = String(item.contract).toUpperCase();
          const last = parseFloat(item.last);
          const quoteVol = parseFloat(item.volume_24h_quote || "0");
          const high24h = parseFloat(item.high_24h || "0");
          const low24h = parseFloat(item.low_24h || "0");
          const changePct = parseFloat(item.change_percentage || "0");
          return {
            symbol,
            price: Number.isFinite(last) ? last : 0,
            priceSource,
            volume24h: Number.isFinite(quoteVol) ? quoteVol : 0,
            quoteVolume24h: Number.isFinite(quoteVol) ? quoteVol : undefined,
            quoteVolume24hAt: now,
            quoteVolume24hSource: "gate:volume_24h_quote",
            priceChange24h: Number.isFinite(changePct) ? changePct : 0,
            high24h: Number.isFinite(high24h) ? high24h : 0,
            low24h: Number.isFinite(low24h) ? low24h : 0,
            timestamp: now,
            bid: parseFloat(item.highest_bid) || undefined,
            ask: parseFloat(item.lowest_ask) || undefined,
          };
        })
        .filter((s) => s.price > 0);
    } catch (error) {
      incMetric("rest_poller:gate:fetch_failed");
      logger.error("获取 Gate 市场快照失败:", error);
      throw error;
    }
  }
}
