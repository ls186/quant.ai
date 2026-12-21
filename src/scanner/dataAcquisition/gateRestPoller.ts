import { marketBatch, invalidateMarketBatch } from "../../marketDiscovery/marketBatch";
import { timing,qualityEnabled } from "../../marketDiscovery/quality";
import { createLogger } from "../../utils/loggerUtils";
import { incMetric } from "../../utils/metrics";
import { scannerEventBus } from "../utils/eventBus";
import type { MarketSnapshot } from "../types";
import { getTradableBaseSymbols, shouldIncludeInScannerUniverse } from "../../system/tradableUniverse";
import { scheduleExchangeRequest, noteExchangeRateLimit,isExchangeEndpointCoolingDown } from "../../services/exchangeRateLimiter";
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
  private pollGeneration=0;
  private pendingGeneration?:number;
  private lastCoarseScanTime=0;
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
    invalidateMarketBatch(this.batchKey());
    this.pollGeneration++;
    this.cachedFullSnapshot=[];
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
    const generation=this.pollGeneration;
    if(this.pendingGeneration===generation)return;
    this.pendingGeneration=generation;
    try {
      const snapshots = await this.fetchMarketSnapshots();
      if (generation!==this.pollGeneration) return;
      this.lastCoarseScanTime=Date.now();
      this.cachedFullSnapshot = snapshots;
      scannerEventBus.emit("market:coarse_snapshots", snapshots);
    } catch (error) {
      if(generation!==this.pollGeneration)return;
      this.cachedFullSnapshot=[];
      logger.error("Gate 粗筛轮询失败:", error);
    } finally {
      if(this.pendingGeneration===generation)this.pendingGeneration=undefined;
    }
  }

  private async pollFine(): Promise<void> {
    if (!this.isRunning) return;
    // During a limiter wait the next poll can outlive its scheduled interval.
    const age=Date.now()-this.lastCoarseScanTime;
    if(age<0||age>this.coarseIntervalMs+12000)this.cachedFullSnapshot=[];
    if (this.cachedFullSnapshot.length > 0) {
      scannerEventBus.emit("market:fine_snapshots", this.cachedFullSnapshot);
    }
  }

  private async pollLegacy(): Promise<void> {
    if (!this.isRunning) return;
    const generation=this.pollGeneration;
    if(this.pendingGeneration===generation)return;
    this.pendingGeneration=generation;
    try {
      const snapshots = await this.fetchMarketSnapshots();
      if (generation!==this.pollGeneration) return;
      scannerEventBus.emit("market:snapshots", snapshots);
    } catch (error) {
      if(generation!==this.pollGeneration)return;
      logger.error("Gate 市场轮询失败:", error);
    } finally {
      if(this.pendingGeneration===generation)this.pendingGeneration=undefined;
    }
  }

  private batchKey() { return JSON.stringify(["gate", this.baseUrl, qualityEnabled()]); }

  public async sharedBatch(ttl = 30000) {
    const key = this.batchKey();
    return marketBatch(key, () => this.readPublicTickers(), ttl);
  }

  private async fetchMarketSnapshots() {
    if (!this.isRunning) return this.readPublicTickers();
    const batch = await this.sharedBatch(1500);
    return batch.rows.map(row=>({...row}));
  }

  private async readPublicTickers(): Promise<MarketSnapshot[]> {
    const url = `${this.baseUrl}/api/v4/futures/usdt/tickers`;
    const priceSource = publicPriceSource(url);
    try {
      const generation=this.pollGeneration;
      const deadline=AbortSignal.timeout(12_000);
      const request=()=>scheduleExchangeRequest("ticker",()=>{
        if(generation!==this.pollGeneration||deadline.aborted)throw Error("expired_gate_poll");
        return fetch(url, {method:"GET",redirect:"error",signal:deadline});
      },"gate");
      const response=await request().catch(async(error:unknown)=>{
        const cause=(error as {cause?:{code?:string;message?:string}})?.cause;
        // Only retry a known pre-handshake disconnect. Never replay HTTP errors.
        if(cause?.code!=="ECONNRESET"||!cause.message?.includes("before secure TLS connection was established")||
          generation!==this.pollGeneration||deadline.aborted||isExchangeEndpointCoolingDown("ticker","gate"))throw error;
        await new Promise<void>(resolve=>setTimeout(resolve,350));
        if(generation!==this.pollGeneration||deadline.aborted||isExchangeEndpointCoolingDown("ticker","gate"))throw error;
        incMetric("rest_poller:gate:tls_retry");
        return request();
      });
      if (!response.ok) {
        if (response.status === 429) noteExchangeRateLimit("ticker", new Error(`HTTP ${response.status}`), "gate",response.headers);
        throw new Error(`Gate HTTP ${response.status}: ${response.statusText}`);
      }
      const rows = (await response.json()) as any[];
      if (!Array.isArray(rows)) throw new Error("Gate tickers 响应不是数组");
      incMetric("rest_poller:gate:fetch_ok");

      const receivedAt = Date.now();
      const tradable = await getTradableBaseSymbols().catch(() => []);
      const tradableSet = new Set(tradable);

      return rows
        .filter((item) => {
          const contract = String(item?.contract || "").toUpperCase();
          if (!contract.endsWith("_USDT")) return false;
          const base = contract.replace(/_USDT$/i, "");
          return ((!qualityEnabled()&&tradableSet.size === 0) || tradableSet.has(base)) && shouldIncludeInScannerUniverse(base);
        })
        .map((item) => {
          const symbol = String(item.contract).toUpperCase();
          const last = parseFloat(item.last);
          const quoteVol = parseFloat(item.volume_24h_quote);
          const high24h = parseFloat(item.high_24h || "0");
          const low24h = parseFloat(item.low_24h || "0");
          const changePct = parseFloat(item.change_percentage || "0");
          return {
            symbol,
            price: Number.isFinite(last) ? last : 0,
            priceSource,
            volume24h: Number.isFinite(quoteVol) ? quoteVol : 0,
            quoteVolume24h: Number.isFinite(quoteVol) ? quoteVol : undefined,
            ...timing(undefined,receivedAt),
            quoteVolume24hSource: "gate:volume_24h_quote",
            priceChange24h: Number.isFinite(changePct) ? changePct : 0,
            high24h: Number.isFinite(high24h) ? high24h : 0,
            low24h: Number.isFinite(low24h) ? low24h : 0,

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
