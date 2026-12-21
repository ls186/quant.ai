import { marketBatch, invalidateMarketBatch } from "../../marketDiscovery/marketBatch";
import { timing,qualityEnabled } from "../../marketDiscovery/quality";
import { quoteTurnover } from "../utils/liquidityEvidence";
/**
 * quant.ai - OKX REST 全市场轮询器
 * 定时拉取 OKX 全市场合约数据
 *
 * 支持分层扫描模式：
 * - 粗筛轮询 (coarseInterval): 低频获取全市场数据，用于筛选候选池
 * - 精细轮询 (fineInterval): 高频获取候选池数据，用于精细过滤
 */
import { createLogger } from "../../utils/loggerUtils";
import { MarketSnapshot } from "../types";
import { publicPriceSource } from '../../services/marketPriceSource';
import { scannerEventBus } from "../utils/eventBus";
import { normalizeSymbol } from "../../utils/contractUtils";
import { incMetric } from "../../utils/metrics";
import { getTradableBaseSymbols, shouldIncludeInScannerUniverse } from "../../system/tradableUniverse";
import { scheduleExchangeRequest, noteExchangeRateLimit } from "../../services/exchangeRateLimiter";
import { createSerialTaskScheduler, type SerialTaskScheduler } from "../../utils/serialScheduler";
import { getOkxRestBaseUrl, getOkxRestFallbackBaseUrls } from "../../services/okxEndpointConfig";
import { okxFetch } from "../../services/okxHttpFetch";

const logger = createLogger({ name: "okx-rest-poller", level: "info" });

/**
 * OKX REST 轮询器配置
 */
export interface OkxRestPollerConfig {
  interval: number;              // 轮询间隔（毫秒）- 兼容旧配置
  instType: "SWAP" | "FUTURES";  // 产品类型
  enabled: boolean;              // 是否启用

  // 分层扫描配置
  tieredScanEnabled: boolean;    // 是否启用分层扫描
  coarseInterval: number;        // 粗筛间隔（毫秒），默认60秒
  fineInterval: number;          // 精细扫描间隔（毫秒），默认15秒
}

/**
 * OKX REST 全市场轮询器
 */
export class OkxRestPoller {
  private config: OkxRestPollerConfig;
  private pollScheduler?: SerialTaskScheduler;
  private coarseScheduler?: SerialTaskScheduler;
  private fineScheduler?: SerialTaskScheduler;
  private fineStartTimerId?: NodeJS.Timeout;
  private pollGeneration=0;
  private isRunning: boolean = false;
  private readonly baseUrl: string = getOkxRestBaseUrl();
  private readonly fallbackBaseUrls: string[] = getOkxRestFallbackBaseUrls();

  // 分层扫描状态
  private lastCoarseScanTime: number = 0;
  private lastFineScanTime: number = 0;
  private cachedFullSnapshot: MarketSnapshot[] = [];  // 缓存的全市场快照

  constructor(config?: Partial<OkxRestPollerConfig>) {
    this.config = {
      interval: 10000,            // 默认10秒（兼容旧模式）
      instType: "SWAP",           // 默认永续合约
      enabled: true,
      tieredScanEnabled: true,    // 默认启用分层扫描（减少API压力）
      coarseInterval: 60000,      // 粗筛60秒
      fineInterval: 15000,        // 精细15秒
      ...config,
    };

    logger.info("OKX REST Poller 初始化", {
      tieredScanEnabled: this.config.tieredScanEnabled,
      interval: this.config.interval,
      coarseInterval: this.config.coarseInterval,
      fineInterval: this.config.fineInterval,
    });
  }

  /**
   * 启动轮询
   */
  start(): void {
    if (this.isRunning) {
      logger.warn("OKX REST Poller 已在运行");
      return;
    }

    if (!this.config.enabled) {
      logger.warn("OKX REST Poller 未启用");
      return;
    }

    this.isRunning = true;

    if (this.config.tieredScanEnabled) {
      // 分层扫描模式
      logger.info("OKX REST Poller 启动（分层扫描模式）");

      // 立即执行一次粗筛
      this.coarseScheduler = createSerialTaskScheduler({
        name: "scanner-okx-coarse-poll",
        intervalMs: this.config.coarseInterval,
        task: () => this.coarsePoll(),
        onError: (error) => logger.error("[粗筛] 调度失败:", error),
      });
      this.coarseScheduler.start({ runImmediately: true });

      // 设置粗筛定时器
      // 设置精细扫描定时器（错开启动，避免同时触发）
      this.fineStartTimerId = setTimeout(() => {
        if (!this.isRunning) return;
        this.fineScheduler = createSerialTaskScheduler({
          name: "scanner-okx-fine-poll",
          intervalMs: this.config.fineInterval,
          task: () => this.finePoll(),
          onError: (error) => logger.error("[精扫] 调度失败:", error),
        });
        this.fineScheduler.start({ runImmediately: true });
        this.fineStartTimerId = undefined;
      }, 5000);
    } else {
      // 传统模式
      logger.info("OKX REST Poller 启动（传统模式）");

      // 立即执行一次
      this.pollScheduler = createSerialTaskScheduler({
        name: "scanner-okx-rest-poll",
        intervalMs: this.config.interval,
        task: () => this.poll(),
        onError: (error) => logger.error("轮询调度失败:", error),
      });
      this.pollScheduler.start({ runImmediately: true });

      // 设置定时器
    }
  }

  /**
   * 停止轮询
   */
  stop(): void {
    invalidateMarketBatch(this.batchKey());
    this.pollGeneration++;
    if (!this.isRunning) {
      return;
    }

    this.isRunning = false;

    this.pollScheduler?.stop();
    this.coarseScheduler?.stop();
    this.fineScheduler?.stop();
    this.pollScheduler = undefined;
    this.coarseScheduler = undefined;
    this.fineScheduler = undefined;
    if (this.fineStartTimerId) {
      clearTimeout(this.fineStartTimerId);
      this.fineStartTimerId = undefined;
    }

    this.cachedFullSnapshot = [];
    logger.info("OKX REST Poller 已停止");
  }

  /**
   * 执行一次轮询（传统模式）
   */
  private async poll(): Promise<void> {
    const generation=this.pollGeneration;
    try {
      const snapshots = await this.fetchMarketSnapshots();
      if (generation!==this.pollGeneration) return;

      if (snapshots.length > 0) {
        logger.info(`获取到 ${snapshots.length} 个交易对数据`);

        // 发射事件
        scannerEventBus.emit("market:snapshots", snapshots);
      }
    } catch (error) {
      if(generation!==this.pollGeneration)return;
      incMetric("rest_poller:okx:poll_failed");
      logger.error("轮询失败:", error);
      scannerEventBus.emit("scanner:error", error as Error);
    }
  }

  /**
   * 粗筛轮询（分层扫描模式）
   * 获取全市场数据，发射给候选池管理器进行粗筛
   */
  private async coarsePoll(): Promise<void> {
    const generation=this.pollGeneration;
    try {
      const snapshots = await this.fetchMarketSnapshots();
      if (generation!==this.pollGeneration) return;
      this.lastCoarseScanTime = Date.now();

      this.cachedFullSnapshot = snapshots;
      if (snapshots.length > 0 || qualityEnabled()) {
        logger.info(`[粗筛] 获取到 ${snapshots.length} 个交易对数据`);

        // 发射粗筛事件，供候选池管理器处理
        scannerEventBus.emit("market:coarse_snapshots", snapshots);
      }
    } catch (error) {
      if(generation!==this.pollGeneration)return;
      this.cachedFullSnapshot=[];
      incMetric("rest_poller:okx:coarse_failed");
      logger.error("[粗筛] 轮询失败:", error);
      scannerEventBus.emit("scanner:error", error as Error);
    }
  }

  /**
   * 精细轮询（分层扫描模式）
   * 使用缓存的快照数据，只发射候选池中的币种
   */
  private async finePoll(): Promise<void> {
    try {
      this.lastFineScanTime = Date.now();

      // 使用缓存的快照（避免重复API调用）
      // 候选池过滤由 MarketScanner 在接收事件后处理
      // During a limiter wait the next poll can outlive its scheduled interval.
      const age=Date.now()-this.lastCoarseScanTime;
      if(age<0||age>this.config.coarseInterval+12000)this.cachedFullSnapshot=[];
      if (this.cachedFullSnapshot.length > 0) {
        logger.debug(`[精细] 使用缓存的 ${this.cachedFullSnapshot.length} 个交易对数据`);

        // 发射精细扫描事件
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
   * OKX API: GET /api/v5/market/tickers
   */
  private async fetchOkx(endpoint: string): Promise<{ response: Response; priceSource: MarketSnapshot['priceSource'] }> {
    const baseUrls = [this.baseUrl, ...this.fallbackBaseUrls];
    let lastError: unknown;

    for (let i = 0; i < baseUrls.length; i++) {
      const baseUrl = baseUrls[i];
      const url = baseUrl + endpoint;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      try {
        const response = await scheduleExchangeRequest("ticker", () => okxFetch(url, {
          method: "GET",
          headers: {
            "Content-Type": "application/json",
          },
          signal: controller.signal,
        }), "okx");
        clearTimeout(timeout);
        return { response, priceSource: publicPriceSource(response.url || url) };
      } catch (error) {
        clearTimeout(timeout);
        lastError = error;
        if (i < baseUrls.length - 1) {
          logger.warn(`OKX 市场数据端点失败，切换备用端点: ${baseUrl}`, error as any);
          continue;
        }
      }
    }

    throw lastError;
  }

  private batchKey() { return JSON.stringify(["okx", this.baseUrl, qualityEnabled(), this.config.instType]); }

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
    const endpoint = `/api/v5/market/tickers?instType=${this.config.instType}`;

    try {
      const { response, priceSource } = await this.fetchOkx(endpoint);

      if (!response.ok) {
        if (response.status === 429) noteExchangeRateLimit("ticker", new Error(`HTTP ${response.status}`), "okx",response.headers);
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }
      incMetric("rest_poller:okx:fetch_ok");

      const json = await response.json();

      if (json.code !== "0") {
        if (String(json.code) === "50011") noteExchangeRateLimit("ticker", new Error(`OKX ${json.code}`), "okx",response.headers);
        throw new Error(`OKX API 错误: ${json.msg}`);
      }

      // 解析数据
      const receivedAt = Date.now();
      const tradable = await getTradableBaseSymbols().catch(() => []);
      const tradableSet = new Set(tradable);
      const snapshots: MarketSnapshot[] = json.data
      .filter((item: any) => {
        if (this.config.instType === "SWAP" && !String(item?.instId || "").toUpperCase().endsWith("-USDT-SWAP")) {
          return false;
        }
        const symbol = this.normalizeSymbol(item.instId);
        const base = symbol.replace(/_USDT$/i, "").toUpperCase();
        return ((!qualityEnabled()&&tradableSet.size === 0) || tradableSet.has(base)) && shouldIncludeInScannerUniverse(base);
      })
      .map((item: any) => {
        // OKX 使用 instId，例如 "BTC-USDT-SWAP"
        const symbol = this.normalizeSymbol(item.instId);

        const last = parseFloat(item.last);
        const vol24h = parseFloat(item.vol24h);
        const volCcy24h = parseFloat(item.volCcy24h); // SWAP: base currency; legacy field retained, explicit quote turnover below.
        const high24h = parseFloat(item.high24h);
        const low24h = parseFloat(item.low24h);
        const open24h = parseFloat(item.open24h);

        // 计算24小时价格变化
        let priceChange24h = 0;
        if (open24h > 0) {
          priceChange24h = ((last - open24h) / open24h) * 100;
        }

        return {
          symbol,
          price: last,
          priceSource: this.config.instType === 'SWAP' && item.instId.endsWith('-USDT-SWAP') ? priceSource : undefined,
          volume24h: volCcy24h,
          quoteVolume24h: this.config.instType === "SWAP" && item.instId.endsWith("-USDT-SWAP") ? quoteTurnover(item.volCcy24h, "base", last) : undefined,
          ...timing(item.ts,receivedAt),
          quoteVolume24hSource: "okx:swap:base_volume_times_last_estimate",
          priceChange24h,
          high24h,
          low24h,

          bid: parseFloat(item.bidPx) || undefined,
          ask: parseFloat(item.askPx) || undefined,
        };
      });

      return snapshots;
    } catch (error) {
      incMetric("rest_poller:okx:fetch_failed");
      logger.error("获取 OKX 市场数据失败:", error);
      throw error;
    }
  }

  /**
   * 标准化交易对名称
   * OKX: "BTC-USDT-SWAP" -> "BTC_USDT"
   */
  private normalizeSymbol(instId: string): string {
    return normalizeSymbol(instId);
  }

  /**
   * 更新配置
   */
  updateConfig(newConfig: Partial<OkxRestPollerConfig>): void {
    const needsRestart = this.isRunning && (
      newConfig.interval !== undefined ||
      newConfig.enabled !== undefined ||
      newConfig.tieredScanEnabled !== undefined ||
      newConfig.coarseInterval !== undefined ||
      newConfig.fineInterval !== undefined
    );

    Object.assign(this.config, newConfig);

    if (needsRestart) {
      this.stop();
      this.start();
    }

    logger.info("配置已更新", this.config);
  }

  /**
   * 获取当前状态
   */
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

  /**
   * 获取缓存的全市场快照
   */
  getCachedSnapshots(): MarketSnapshot[] {
    return this.cachedFullSnapshot;
  }

  /**
   * 手动触发一次粗筛（用于测试或强制刷新）
   */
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
