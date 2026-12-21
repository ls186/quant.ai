import { marketBatch, invalidateMarketBatch } from "../../marketDiscovery/marketBatch";
import { fresh, spreadBps, timing,qualityEnabled } from "../../marketDiscovery/quality";
import { quoteTurnover } from "../utils/liquidityEvidence";
/**
 * Binance REST 全市场轮询器（USDT-M 永续）
 * 中文注释：定期拉取 Binance 合约24小时ticker，生成 MarketSnapshot 事件
 */
import { binancePrivateRestBaseUrl } from "../../services/binanceEndpointConfig";
import { scannerUsesMainnet } from "../../services/scannerMarketSource";
import { createLogger } from "../../utils/loggerUtils";
import { incMetric } from "../../utils/metrics";
import { MarketSnapshot } from "../types";
import { publicPriceSource } from '../../services/marketPriceSource';
import { scannerEventBus } from "../utils/eventBus";
import { getTradableBaseSymbols, shouldIncludeInScannerUniverse } from "../../system/tradableUniverse";
import { scheduleExchangeRequest, noteExchangeRateLimit } from "../../services/exchangeRateLimiter";
import { createSerialTaskScheduler, type SerialTaskScheduler } from "../../utils/serialScheduler";

const logger = createLogger({ name: "binance-rest-poller", level: "info" });

export interface BinanceRestPollerConfig {
  interval: number;              // 轮询间隔（毫秒）兼容旧模式
  enabled: boolean;              // 是否启用
  tieredScanEnabled: boolean;    // 是否启用分层扫描
  coarseInterval: number;        // 粗筛间隔（毫秒）
  fineInterval: number;          // 精细扫描间隔（毫秒）
  useTestnet?: boolean;          // 使用测试网
  baseUrl?: string;              // 备用主域（可覆盖）
}

/**
 * Binance REST 全市场轮询器
 */
export class BinanceRestPoller {
  private config: BinanceRestPollerConfig;
  private pollScheduler?: SerialTaskScheduler;
  private coarseScheduler?: SerialTaskScheduler;
  private fineScheduler?: SerialTaskScheduler;
  private fineStartTimerId?: NodeJS.Timeout;
  private pollGeneration=0;
  private isRunning: boolean = false;
  private readonly baseUrl: string;
  // 分层扫描状态
  private lastCoarseScanTime: number = 0;
  private lastFineScanTime: number = 0;
  private cachedFullSnapshot: MarketSnapshot[] = [];

  constructor(config?: Partial<BinanceRestPollerConfig>) {
    this.config = {
      interval: 10000,
      enabled: true,
      tieredScanEnabled: true,
      coarseInterval: 60000,
      fineInterval: 15000,
      useTestnet: (process.env.BINANCE_USE_TESTNET || "false") === "true",
      baseUrl: process.env.BINANCE_FAPI_BASE_URL,
      ...config,
    };
    if (scannerUsesMainnet()) { this.config.useTestnet = false; this.config.baseUrl = "https://fapi.binance.com"; }
    this.baseUrl = this.config.baseUrl || binancePrivateRestBaseUrl(this.config.useTestnet === true);
    logger.info("Binance REST Poller 初始化", { tieredScanEnabled: this.config.tieredScanEnabled, interval: this.config.interval });
  }

  start(): void {
    if (this.isRunning) { logger.warn("Binance REST Poller 已在运行"); return; }
    if (!this.config.enabled) { logger.warn("Binance REST Poller 未启用"); return; }
    this.isRunning = true;
    if (this.config.tieredScanEnabled) {
      logger.info("Binance REST Poller 启动（分层扫描模式）");
      this.coarseScheduler = createSerialTaskScheduler({
        name: "scanner-binance-coarse-poll",
        intervalMs: this.config.coarseInterval,
        task: () => this.coarsePoll(),
        onError: (error) => logger.error("[粗筛] 调度失败:", error),
      });
      this.coarseScheduler.start({ runImmediately: true });
      this.fineStartTimerId = setTimeout(() => {
        if (!this.isRunning) return;
        this.fineScheduler = createSerialTaskScheduler({
          name: "scanner-binance-fine-poll",
          intervalMs: this.config.fineInterval,
          task: () => this.finePoll(),
          onError: (error) => logger.error("[精扫] 调度失败:", error),
        });
        this.fineScheduler.start({ runImmediately: true });
        this.fineStartTimerId = undefined;
      }, 5000);
    } else {
      logger.info("Binance REST Poller 启动（传统模式）");
      this.pollScheduler = createSerialTaskScheduler({
        name: "scanner-binance-rest-poll",
        intervalMs: this.config.interval,
        task: () => this.poll(),
        onError: (error) => logger.error("轮询调度失败:", error),
      });
      this.pollScheduler.start({ runImmediately: true });
    }
  }

  stop(): void {
    invalidateMarketBatch(this.batchKey());
    this.pollGeneration++;
    if (!this.isRunning) return;
    this.isRunning = false;
    this.pollScheduler?.stop();
    this.coarseScheduler?.stop();
    this.fineScheduler?.stop();
    this.pollScheduler = undefined;
    this.coarseScheduler = undefined;
    this.fineScheduler = undefined;
    if (this.fineStartTimerId) { clearTimeout(this.fineStartTimerId); this.fineStartTimerId = undefined; }
    this.cachedFullSnapshot = [];
    logger.info("Binance REST Poller 已停止");
  }

  private async poll(): Promise<void> {
    const generation=this.pollGeneration;
    try {
      const snapshots = await this.fetchMarketSnapshots();
      if (generation!==this.pollGeneration) return;
      if (snapshots.length > 0) {
        logger.info(`获取到 ${snapshots.length} 个交易对数据`);
        scannerEventBus.emit("market:snapshots", snapshots);
      }
    } catch (error) {
      if(generation!==this.pollGeneration)return;
      incMetric("rest_poller:binance:poll_failed");
      logger.error("轮询失败:", error);
      scannerEventBus.emit("scanner:error", error as Error);
    }
  }

  private async coarsePoll(): Promise<void> {
    const generation=this.pollGeneration;
    try {
      const snapshots = await this.fetchMarketSnapshots();
      if (generation!==this.pollGeneration) return;
      this.lastCoarseScanTime = Date.now();
      this.cachedFullSnapshot = snapshots;
      if (snapshots.length > 0 || qualityEnabled()) {
        logger.info(`[粗筛] 获取到 ${snapshots.length} 个交易对数据`);
        scannerEventBus.emit("market:coarse_snapshots", snapshots);
      }
    } catch (error) {
      if(generation!==this.pollGeneration)return;
      this.cachedFullSnapshot=[];
      incMetric("rest_poller:binance:coarse_failed");
      logger.error("[粗筛] 轮询失败:", error);
      scannerEventBus.emit("scanner:error", error as Error);
    }
  }

  private async finePoll(): Promise<void> {
    try {
      this.lastFineScanTime = Date.now();
      // During a limiter wait the next poll can outlive its scheduled interval.
      const age=Date.now()-this.lastCoarseScanTime;
      if(age<0||age>this.config.coarseInterval+12000)this.cachedFullSnapshot=[];
      if (this.cachedFullSnapshot.length > 0) {
        logger.debug(`[精细] 使用缓存的 ${this.cachedFullSnapshot.length} 个交易对数据`);
        scannerEventBus.emit("market:fine_snapshots", this.cachedFullSnapshot);
      } else {
        logger.warn("[精细] 缓存为空，跳过本次扫描");
      }
    } catch (error) {
      logger.error("[精细] 轮询失败:", error);
      scannerEventBus.emit("scanner:error", error as Error);
    }
  }

  /**
   * 获取全市场快照
   * Binance API: GET /fapi/v1/ticker/24hr (返回数组)
   */
  private batchKey() { return JSON.stringify(["binance", this.baseUrl, qualityEnabled()]); }

  public async sharedBatch(ttl = 30000) {
    const key = this.batchKey();
    return marketBatch(key, () => this.readPublicTickers(), ttl);
  }

  private async fetchMarketSnapshots() {
    if (!this.isRunning) return this.readPublicTickers();
    const batch = await this.sharedBatch(1500);
    return batch.rows.map(row=>({...row}));
  }

  private async tickerResponse(kind: "24hr" | "bookTicker") {
      const url = `${this.baseUrl}/fapi/v1/ticker/${kind}`;
      const response = await scheduleExchangeRequest("ticker", async () => {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 12000);
        try {
          return await fetch(url, { method: "GET", headers: { "Content-Type": "application/json" }, signal: controller.signal });
        } finally {
          clearTimeout(timeout);
        }
      }, "binance",kind === "24hr" ? 40 : 5);
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status}: ${response.statusText}`);
        if (response.status === 429 || response.status === 418) noteExchangeRateLimit("ticker", error, "binance",response.headers);
        throw error;
      }
      return response;
  }

  private async readPublicTickers(): Promise<MarketSnapshot[]> {
    const url = `${this.baseUrl}/fapi/v1/ticker/24hr`;
    try {
      const response = await this.tickerResponse("24hr");
      const data = await response.json();
      const list: any[] = Array.isArray(data) ? data : (data?.symbols || []);
      const receivedAt = Date.now();
      const tradable = await getTradableBaseSymbols().catch(() => []);
      const tradableSet = new Set(tradable);
      const snapshots: MarketSnapshot[] = list
        .filter((it: any) => {
          if (typeof it?.symbol !== "string" || !it.symbol.endsWith("USDT")) return false;
          const base = String(it.symbol).replace(/USDT$/i, "").toUpperCase();
          return tradableSet.has(base) && shouldIncludeInScannerUniverse(base);
        })
        .map((it: any) => {
          const symbol = this.normalizeSymbol(it.symbol);
          const last = parseFloat(it.lastPrice || it.prevClosePrice || it.close || "0");
          const vol = parseFloat(it.quoteVolume || it.volume || "0"); // 使用计价币成交量优先
          const high24h = parseFloat(it.highPrice || "0");
          const low24h = parseFloat(it.lowPrice || "0");
          const open = parseFloat(it.openPrice || "0");
          const priceChange24h = (open > 0 && Number.isFinite(last)) ? ((last - open) / open) * 100 : 0;
          return {
            symbol,
            price: last,
            priceSource: publicPriceSource(response.url || url),
            volume24h: vol,
            quoteVolume24h: quoteTurnover(it.quoteVolume, "quote"),
            ...timing(it.closeTime,receivedAt),
            quoteVolume24hSource: "binance:quoteVolume",
            priceChange24h,
            high24h,
            low24h,
            bid: Number(it.bidPrice)||undefined, ask: Number(it.askPrice)||undefined,
          } as MarketSnapshot;
        });
      // USD-M 24hr tickers omit bid/ask. Join the same network's bulk book by
      // exact contract, keeping the book timestamp independent of the trade.
      if (snapshots.some(row => row.bid == null || row.ask == null)) {
        const books = await (await this.tickerResponse("bookTicker")).json();
        if (!Array.isArray(books)) throw new Error("Invalid Binance bookTicker batch");
        const received = Date.now();
        const bySymbol = new Map(books.map(book => [book.symbol, book]));
        for (const row of snapshots) {
          if (row.bid != null && row.ask != null) continue;
          const book = bySymbol.get(row.symbol.replace(/_USDT$/, "USDT"));
          const bid = Number(book?.bidPrice), ask = Number(book?.askPrice), at = Number(book?.time);
          if (!fresh(at, received, 30000) || spreadBps(bid, ask) === null) continue;
          Object.assign(row, { bid, ask, quoteAt: at, quoteReceivedAt: received });
        }
      }
      incMetric("rest_poller:binance:fetch_ok");
      return snapshots;
    } catch (error) {
      incMetric("rest_poller:binance:fetch_failed");
      logger.error("获取 Binance 市场数据失败:", error);
      throw error;
    }
  }

  /**
   * 标准化：BTCUSDT -> BTC_USDT
   */
  private normalizeSymbol(raw: string): string {
    const s = String(raw || "").toUpperCase();
    if (s.endsWith("USDT")) return `${s.replace("USDT", "")}_USDT`;
    return s.replace(/-/g, "_");
  }

  updateConfig(newConfig: Partial<BinanceRestPollerConfig>): void {
    const needsRestart = this.isRunning && (
      newConfig.interval !== undefined ||
      newConfig.enabled !== undefined ||
      newConfig.tieredScanEnabled !== undefined ||
      newConfig.coarseInterval !== undefined ||
      newConfig.fineInterval !== undefined
    );
    Object.assign(this.config, newConfig);
    if (needsRestart) { this.stop(); this.start(); }
    logger.info("配置已更新", this.config);
  }

  getStatus() {
    return {
      isRunning: this.isRunning,
      config: this.config,
      tieredScan: {
        enabled: this.config.tieredScanEnabled,
        lastCoarseScanTime: this.lastCoarseScanTime,
        lastFineScanTime: this.lastFineScanTime,
        cachedSnapshotCount: this.cachedFullSnapshot.length,
      },
      schedulers: {
        poll: this.pollScheduler?.getStatus() || null,
        coarse: this.coarseScheduler?.getStatus() || null,
        fine: this.fineScheduler?.getStatus() || null,
      },
    };
  }

  getCachedSnapshots(): MarketSnapshot[] { return this.cachedFullSnapshot; }
  async triggerCoarseScan(): Promise<void> {
    if (this.config.tieredScanEnabled) {
      if (this.coarseScheduler) await this.coarseScheduler.trigger();
      else await this.coarsePoll();
    } else {
      if (this.pollScheduler) await this.pollScheduler.trigger();
      else await this.poll();
    }
  }
}
