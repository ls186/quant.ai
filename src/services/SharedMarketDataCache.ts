import {recordCost} from "../marketDiscovery/cost";
import {MAX_EXCHANGE_CLOCK_SKEW_MS} from "../marketDiscovery/quality";
import { scannerUsesMainnet } from "./scannerMarketSource";
import { candleDurationMs, candleOpenTimeMs } from "../utils/candleTiming";
import { createExchangeClient } from "./exchangeClient";
import { scannerEventBus } from "../scanner/utils/eventBus";
import { isExchangeEndpointCoolingDown } from "./exchangeRateLimiter";

interface CandleCacheEntry {
  ts: number;
  candles: any[];
  inflight?: Promise<any[]>;
  expiresAt: number;
  requestedLimit: number;
  inflightLimit: number;
  fetchStarted: boolean;
  ordered: boolean;
}

interface TickerCacheEntry {
  ts: number;
  price: number;
  bid?: number;
  ask?: number;
  priceChange24h?: number;
  changeObservedAt?: number;
}

function tickerChange(value: unknown, ts: number): Partial<TickerCacheEntry> {
  if ((typeof value !== "number" && typeof value !== "string") || String(value).trim() === "") return {};
  const change = Number(value);
  return Number.isFinite(change) ? { priceChange24h: change, changeObservedAt: ts } : {};
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label}超时 ${timeoutMs}ms`)), timeoutMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// 共享行情缓存：合并 K 线请求、维护短期 ticker 快照，并限制交易所读取压力。
export class SharedMarketDataCache {
  private candleCache: Map<string, CandleCacheEntry> = new Map();
  private tickerCache: Map<string, TickerCacheEntry> = new Map();
  private clientFactory: () => any;
  private configuredTtlMs?: number;
  private get ttlMs() { return this.configuredTtlMs ?? (Number.parseInt(process.env.MARKET_CACHE_TTL_MS || "120000") || 120000); }
  private configuredMaxConcurrentFetches?: number;
  private get maxConcurrentFetches() { return Math.max(1, this.configuredMaxConcurrentFetches ?? (Number.parseInt(process.env.MARKET_CACHE_MAX_CONCURRENCY || "10") || 10)); }
  private currentFetches = 0;
  private configuredMinFetchIntervalMs?: number;
  private get minFetchIntervalMs() {
    if (this.configuredMinFetchIntervalMs !== undefined) return this.configuredMinFetchIntervalMs;
    const raw = Number.parseInt(process.env.MARKET_CACHE_MIN_FETCH_INTERVAL_MS ?? "150");
    return Number.isFinite(raw) && raw >= 0 ? raw : 150;
  }
  private nextFetchAllowedAt = 0;
  private configuredFetchTimeout?: number;
  private get candleFetchTimeoutMs() { return this.configuredFetchTimeout ?? (Number.parseInt(process.env.MARKET_CACHE_FETCH_TIMEOUT_MS || "12000") || 12000); }
  private readonly clientIds = new WeakMap<object, number>();
  private nextClientId = 0;
  private readonly scannerCache: boolean;
  private configuredMaxEntries?: number;
  private get maxEntries() { return Math.max(1, this.configuredMaxEntries ?? (Number.parseInt(process.env.MARKET_CACHE_MAX_ENTRIES || "2048") || 2048)); }
  private readonly candleMetrics = {hits:0,misses:0,joined:0,fetches:0,evicted:0};

  constructor(opts?: {
    clientFactory?: () => any;
    scannerCache?: boolean;
    ttlMs?: number;
    maxConcurrentFetches?: number;
    minFetchIntervalMs?: number;
    candleFetchTimeoutMs?: number;
    maxEntries?: number;
  }) {
    this.clientFactory = opts?.clientFactory || createExchangeClient;
    this.scannerCache = opts?.scannerCache ?? false;
    this.configuredMaxEntries = opts?.maxEntries;
    this.configuredTtlMs = opts?.ttlMs;
    this.configuredMaxConcurrentFetches = opts?.maxConcurrentFetches;
    this.configuredMinFetchIntervalMs = opts?.minFetchIntervalMs;
    this.configuredFetchTimeout = opts?.candleFetchTimeoutMs;

    const observe=(row:{symbol:string;priceSource?:{exchange:string;environment:string};price:number;timestamp:number;bid?:number;ask?:number;priceChange24h?:number})=>{
      if(!this.scannerCache && scannerUsesMainnet())return;
      if(row.priceSource){
        const {exchange,environment}=row.priceSource;
        const expected=scannerUsesMainnet()?"binance:mainnet":exchange+":"+String(environment==="testnet");
        if(this.sourceTag()!==expected||(scannerUsesMainnet()&&(exchange!=="binance"||environment!=="live")))return;
      }
      const key=this.tickerKey(row.symbol);
      const previous=this.tickerCache.get(key);
      if(!row.symbol||!Number.isFinite(row.price)||row.price<=0||!Number.isFinite(row.timestamp)||
        row.timestamp<=0||row.timestamp>Date.now()+MAX_EXCHANGE_CLOCK_SKEW_MS||(previous && previous.ts>=row.timestamp))return;
      this.storeTicker(key,{...previous,ts:row.timestamp,price:row.price,bid:row.bid,ask:row.ask,
        ...tickerChange(row.priceChange24h,row.timestamp)});
    };
    scannerEventBus.on("market:snapshots",rows=>rows.forEach(observe));
    scannerEventBus.on("market:tick",observe);
  }
  private tickerReads = new Map<string,{start:number;read:Promise<TickerCacheEntry>}>();

  private key(contract: string, timeframe: string, exchangeClient?: object, closedThrough?: number): string {
    const exchange=(process.env.EXCHANGE || "gate").toLowerCase();
    const source=this.scannerCache && scannerUsesMainnet() ? "binance:mainnet" : `${exchange}:${process.env[`${exchange.toUpperCase()}_USE_TESTNET`] || "false"}`;
    let clientId=0;
    if(exchangeClient) {
      clientId=this.clientIds.get(exchangeClient) || ++this.nextClientId;
      this.clientIds.set(exchangeClient,clientId);
    }
    const scope = `${contract}|${timeframe}|${source}|${clientId}`;
    return closedThrough === undefined ? scope : `${scope}|closed:${closedThrough}`;
  }

  private cachedWindow(key: string, limit: number): any[] | undefined {
    this.pruneCaches();
    const cached=this.candleCache.get(key),now=Date.now();
    if(!cached || now < cached.ts || now >= cached.expiresAt || !cached.candles.length) return;
    if(cached.requestedLimit !== limit && (!cached.ordered || cached.candles.length < limit)) return;
    this.candleCache.delete(key); this.candleCache.set(key,cached);
    return cached.requestedLimit === limit ? cached.candles : cached.candles.slice(-limit);
  }

  private nextExpiry = Infinity;
  private sweepTimer?: NodeJS.Timeout;
  private expiredCandles = 0;
  private expiredTickers = 0;
  private evictedTickers = 0;

  // One idle sweep per active instance. nextExpiry avoids scanning on every tick.
  private trackExpiry(expiresAt: number) {
    this.nextExpiry = Math.min(this.nextExpiry, expiresAt);
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => this.pruneCaches(), 30_000);
    this.sweepTimer.unref();
  }

  private pruneCaches() {
    const now = Date.now();
    const cap = this.maxEntries;
    if (now >= this.nextExpiry) {
      this.nextExpiry = Infinity;
      for (const [key, entry] of this.candleCache) {
        if (entry.inflight) continue; // settlement registers its own expiry
        if (now >= entry.expiresAt) {
          this.candleCache.delete(key);
          this.expiredCandles++;
        } else this.nextExpiry = Math.min(this.nextExpiry, entry.expiresAt);
      }
      const ttl = this.ttlMs;
      for (const [key, entry] of this.tickerCache) {
        if (now - entry.ts >= ttl) {
          this.tickerCache.delete(key);
          this.expiredTickers++;
        } else this.nextExpiry = Math.min(this.nextExpiry, entry.ts + ttl);
      }
    }
    if (this.candleCache.size > cap) {
      for (const [key, entry] of this.candleCache) {
        if (this.candleCache.size <= cap) break;
        if (!entry.inflight) {
          this.candleCache.delete(key);
          this.candleMetrics.evicted++;
        }
      }
    }
    while (this.tickerCache.size > cap) {
      const oldest = this.tickerCache.keys().next().value;
      if (oldest === undefined) break;
      this.tickerCache.delete(oldest);
      this.evictedTickers++;
    }
    if (!this.candleCache.size && !this.tickerCache.size && this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
  }

  private async rateLimit(): Promise<void> {
    if (this.minFetchIntervalMs <= 0) return;
    const now = Date.now();
    const delay = Math.max(0, this.nextFetchAllowedAt - now);
    this.nextFetchAllowedAt = Math.max(now, this.nextFetchAllowedAt) + this.minFetchIntervalMs;
    if (delay > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
  }

  getCachedCandles(contract: string, timeframe: string, limit: number, exchangeClient?: object): any[] | undefined {
    return this.cachedWindow(this.key(contract,timeframe,exchangeClient),limit);
  }

  getCandles(contract: string, timeframe: string, limit: number, exchangeClient?: any): Promise<any[]> {
    return this.loadCandles(contract, timeframe, limit, exchangeClient);
  }

  /** Fetch a specific completed Binance window independently of the rolling candle cache. */
  getCandlesThrough(contract: string, timeframe: string, limit: number, closedThrough: number): Promise<any[]> {
    const duration = candleDurationMs(timeframe);
    if (!duration || !Number.isSafeInteger(closedThrough) || closedThrough % duration !== 0 || closedThrough > Date.now())
      throw new Error("Invalid closed candle window");
    return this.loadCandles(contract, timeframe, limit, undefined, closedThrough);
  }

  getCachedCandlesThrough(contract: string, timeframe: string, limit: number, closedThrough: number): any[] | undefined {
    return this.cachedWindow(this.key(contract, timeframe, undefined, closedThrough), limit);
  }

  private async loadCandles(contract: string, timeframe: string, limit: number, exchangeClient?: any, closedThrough?: number): Promise<any[]> {
    if(!Number.isInteger(limit) || limit < 1) throw new Error("Invalid candle limit");
    const key = this.key(contract, timeframe, exchangeClient, closedThrough);
    const available = this.cachedWindow(key,limit);
    if(available) { this.candleMetrics.hits++; recordCost(this.sourceTag(),"candles","hits"); return available; }
    const cached = this.candleCache.get(key);
    if (cached?.inflight) {
      this.candleMetrics.joined++; recordCost(this.sourceTag(),"candles","joined");
      if(!cached.fetchStarted) cached.inflightLimit=Math.max(limit,cached.inflightLimit);
      const rows=await cached.inflight;
      if(cached.requestedLimit === limit) return rows;
      if(cached.ordered && rows.length >= limit && Date.now() < cached.expiresAt) return rows.slice(-limit);
      const shared=this.cachedWindow(key,limit);
      if(shared) return shared;
      return this.loadCandles(contract, timeframe, limit, exchangeClient, closedThrough);
    }

    // Publish the in-flight promise before waiting for concurrency/rate limits.
    // Failed refreshes must not give old candles a new timestamp or TTL.
    this.candleMetrics.misses++; recordCost(this.sourceTag(),"candles","misses");
    const source=this.sourceTag();
    const entry: CandleCacheEntry = cached || { ts: 0, candles: [], expiresAt: 0, requestedLimit:0, inflightLimit:limit, fetchStarted:false, ordered:false };
    entry.inflightLimit=limit; entry.fetchStarted=false;
    const inflight = Promise.resolve().then(async () => {
      while (this.currentFetches >= this.maxConcurrentFetches) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      this.currentFetches++;
      try {
        await this.rateLimit();
        if (isExchangeEndpointCoolingDown("candles")) {
          throw new Error("K线接口限流冷却中，拒绝使用过期K线");
        }
        if(source!==this.sourceTag())throw Error("market_source_changed");
        const client = exchangeClient || this.clientFactory();
        const requestedAt = Date.now();
        const fetchLimit=entry.inflightLimit;
        entry.fetchStarted=true;
        this.candleMetrics.fetches++; recordCost(this.sourceTag(),"candles","fetches");
        const candles = await withTimeout<any[]>(
          Promise.resolve(closedThrough === undefined ? client.getFuturesCandles(contract, timeframe, fetchLimit)
            : client.getFuturesCandles(contract, timeframe, fetchLimit, 1, { endTime: closedThrough - 1 })),
          this.candleFetchTimeoutMs,
          `K线拉取 ${contract} ${timeframe}`
        );
        const fetchedAt = Date.now();
        recordCost(source,"candles","latency",fetchedAt-requestedAt);
        const duration = candleDurationMs(timeframe);
        // A response requested before the close cannot certify that candle's final close.
        const safeCandles = duration ? candles.filter(candle => {
          const open = candleOpenTimeMs(candle);
          return open !== undefined && (closedThrough === undefined
            ? open + duration <= requestedAt || open + duration > fetchedAt
            : open + duration <= closedThrough);
        }) : candles;
        const nextBoundary = duration ? (Math.floor(requestedAt / duration) + 1) * duration : Infinity;
        // Exchanges can return the previous snapshot just after a close. Retry promptly;
        // never cache a missing latest closed minute for the entire normal TTL.
        const expectedClosedOpen = duration ? (closedThrough ?? Math.floor(requestedAt / duration) * duration) - duration : undefined;
        const hasLatestClosed = !duration || safeCandles.some(candle => candleOpenTimeMs(candle) === expectedClosedOpen && ![false, 0, "0"].includes(candle.confirm) && candle.x !== false);
        const completeWindow = hasLatestClosed && (closedThrough === undefined || safeCandles.length >= fetchLimit);

        Object.assign(entry, {
          ts: fetchedAt,
          candles: safeCandles,
          requestedLimit: fetchLimit,
          ordered: safeCandles.every((row,index) => candleOpenTimeMs(row) !== undefined && (!index || candleOpenTimeMs(row)! > candleOpenTimeMs(safeCandles[index-1])!)),
          expiresAt: Math.min(fetchedAt + this.ttlMs + Math.floor(Math.random() * this.ttlMs * 0.25), nextBoundary, completeWindow ? Infinity : fetchedAt + 2000),
        });
        return safeCandles;
      } finally {
        this.currentFetches = Math.max(0, this.currentFetches - 1);
        if (entry.inflight === inflight) entry.inflight = undefined;
        if (this.candleCache.get(key) === entry) this.trackExpiry(entry.expiresAt);
        this.pruneCaches();
      }
    });
    entry.inflight = inflight;
    this.candleCache.set(key, entry);
    this.pruneCaches();
    const rows=await inflight;
    if(entry.requestedLimit===limit) return rows;
    if(entry.ordered && rows.length >= limit && Date.now() < entry.expiresAt) return rows.slice(-limit);
    const shared=this.cachedWindow(key,limit);
    if(shared) return shared;
    return closedThrough === undefined ? this.getCandles(contract, timeframe, limit, exchangeClient)
      : this.loadCandles(contract, timeframe, limit, exchangeClient, closedThrough);
  }

  /** Deliberately bypass ticker/event-bus caches: their price may be last or index. */
  async getMarkPrice(contract:string,exchangeClient?:any):Promise<import("./markPriceObservation").MarkPriceObservation> {
    return (exchangeClient||this.clientFactory()).getFuturesMarkPrice(contract);
  }

  private sourceTag(): string {
    const exchange = (process.env.EXCHANGE || "gate").toLowerCase();
    return this.scannerCache && scannerUsesMainnet()
      ? "binance:mainnet"
      : `${exchange}:${process.env[`${exchange.toUpperCase()}_USE_TESTNET`] || "false"}`;
  }

  private tickerKey(contract: string, exchangeClient?: object): string {
    const symbol = contract.toUpperCase().replace(/[-_]?USDT$/, "_USDT");
    const source = this.sourceTag();
    if (!exchangeClient) return `${source}|${symbol}`;
    const clientId = this.clientIds.get(exchangeClient) || ++this.nextClientId;
    this.clientIds.set(exchangeClient, clientId);
    return `${source}|${symbol}|c${clientId}`;
  }

  private storeTicker(key: string, entry: TickerCacheEntry) {
    const expiry = entry.ts + this.ttlMs;
    if (expiry > Date.now()) {
      this.tickerCache.delete(key);
      this.tickerCache.set(key, entry);
      this.trackExpiry(expiry);
    }
    this.pruneCaches();
  }

  getResourceStats() {
    return {
      candleKeys: this.candleCache.size, tickerKeys: this.tickerCache.size,
      tickerReads: this.tickerReads.size, currentFetches: this.currentFetches,
      expiredCandles: this.expiredCandles, expiredTickers: this.expiredTickers,
      evictedCandles: this.candleMetrics.evicted, evictedTickers: this.evictedTickers,
      maxEntries: this.maxEntries, ttlMs: this.ttlMs,
    } as const;
  }

  async getTicker(contract: string, exchangeClient?: any, options?: { maxAgeMs?: number; includeTimestamp?: boolean; requireBidAsk?: boolean }): Promise<{ price: number; bid?: number; ask?: number; observedAt?: number }> {
    this.pruneCaches();
    const cacheKey = this.tickerKey(contract, exchangeClient);
    const entry = this.tickerCache.get(cacheKey);
    const now = Date.now();
    const maxAgeMs = Math.min(this.ttlMs, options?.maxAgeMs ?? this.ttlMs);
    const hasValidBidAsk =
      entry !== undefined &&
      Number.isFinite(entry.bid) && (entry.bid as number) > 0 &&
      Number.isFinite(entry.ask) && (entry.ask as number) > 0 &&
      (entry.ask as number) >= (entry.bid as number);
    if (entry && Number.isFinite(entry.price) && entry.price > 0 && now >= entry.ts && now - entry.ts < maxAgeMs &&
        (!options?.requireBidAsk || hasValidBidAsk)) {
      recordCost(this.sourceTag(),"ticker","hit");
      return { price: entry.price, bid: entry.bid, ask: entry.ask, ...(options?.includeTimestamp ? {observedAt: entry.ts} : {}) };
    }
    const source=this.sourceTag();
    const prior=this.tickerReads.get(cacheKey);
    const join=prior && now>=prior.start && now-prior.start<maxAgeMs;
    recordCost(source,"ticker",join?"joined":maxAgeMs<=0?"forced":"miss");
    const pending=join?prior:{start:now,read:this.fetchTicker(contract,cacheKey,exchangeClient,now)};
    if(maxAgeMs>0)this.tickerReads.set(cacheKey,pending);
    try{
      const row=await pending.read;
      return {price:row.price,bid:row.bid,ask:row.ask,...(options?.includeTimestamp?{observedAt:row.ts}:{})};
    }finally{
      if(this.tickerReads.get(cacheKey)===pending)this.tickerReads.delete(cacheKey);
      recordCost(source,"ticker","latency",Date.now()-now);
    }
  }
  private async fetchTicker(contract:string,cacheKey:string,exchangeClient:any,now:number):Promise<TickerCacheEntry>{
    const client = exchangeClient || this.clientFactory();
    const ticker = await client.getFuturesTicker(contract);
    const price = Number.parseFloat(String((ticker && (ticker.last || ticker.price || ticker.markPrice)) || "0")) || 0;
    const bid = Number.parseFloat(String((ticker && (ticker.bid || ticker.bestBid || ticker.highestBid || ticker.bidPrice || ticker.bidPx || ticker.highest_bid)) || "")) || undefined;
    const ask = Number.parseFloat(String((ticker && (ticker.ask || ticker.bestAsk || ticker.lowestAsk || ticker.askPrice || ticker.askPx || ticker.lowest_ask)) || "")) || undefined;
    if (Number.isFinite(price) && price > 0 && (this.tickerCache.get(cacheKey)?.ts??0)<=now) {
      this.storeTicker(cacheKey, { ...this.tickerCache.get(cacheKey), ts: now, price, bid, ask,
        ...tickerChange(ticker?.priceChange24h ?? ticker?.changePercentage, now) });
    }
    // Preserve cache/request age; a slow read must not refresh the observation clock.
    return {price,bid,ask,ts:now};
  }

  /** Seed ticker cache from a lightweight batch 24hr quote without issuing per-symbol requests. */
  seedTicker(contract: string, price: number, priceChange24h?: number, ts: number = Date.now()): void {
    if (!Number.isFinite(price) || price <= 0) return;
    const key = this.tickerKey(contract);
    if(!Number.isFinite(ts)||ts<=0||ts>Date.now()||(this.tickerCache.get(key)?.ts??0)>ts)return;
    this.storeTicker(key, {
      bid:undefined,ask:undefined,
      ts,
      price,
      ...tickerChange(priceChange24h, ts),
    });
  }

  /** Display-only read: never schedules exchange requests for a dashboard. */
  peekTicker(contract: string): { price: number; observedAt: number; priceChange24h?: number } | undefined {
    const key = this.tickerKey(contract);
    const entry = this.tickerCache.get(key);
    const now = Date.now();
    if (!entry || now < entry.ts || now - entry.ts >= this.ttlMs || !Number.isFinite(entry.price) || entry.price <= 0) return undefined;
    const changeFresh = entry.changeObservedAt !== undefined && now >= entry.changeObservedAt && now - entry.changeObservedAt < this.ttlMs;
    return { price: entry.price, observedAt: entry.ts, ...(changeFresh && Number.isFinite(entry.priceChange24h) ? { priceChange24h: entry.priceChange24h } : {}) };
  }

  getStats() {
    const now = Date.now();
    const candleEntries = Array.from(this.candleCache.values());
    const tickerEntries = Array.from(this.tickerCache.values());
    return {
      candles: {
        ...this.candleMetrics,
        total: candleEntries.length,
        fresh: candleEntries.filter((entry) => now < (entry.expiresAt ?? entry.ts + this.ttlMs)).length,
        inflight: candleEntries.filter((entry) => !!entry.inflight).length,
      },
      tickers: {
        total: tickerEntries.length,
        fresh: tickerEntries.filter((entry) => now - entry.ts < this.ttlMs).length,
        stale: tickerEntries.filter((entry) => now - entry.ts >= this.ttlMs).length,
      },
      config: {
        ttlMs: this.ttlMs,
        maxConcurrentFetches: this.maxConcurrentFetches,
        currentFetches: this.currentFetches,
        minFetchIntervalMs: this.minFetchIntervalMs,
        candleFetchTimeoutMs: this.candleFetchTimeoutMs,
        maxEntries: this.maxEntries,
      },
    };
  }

  updateRuntimeConfig(opts: {
    clientFactory?: () => any;
    scannerCache?: boolean;
    ttlMs?: number;
    maxConcurrentFetches?: number;
    minFetchIntervalMs?: number;
    candleFetchTimeoutMs?: number;
  }) {
    if (typeof opts.ttlMs === "number" && opts.ttlMs >= 10000) {
      this.configuredTtlMs = opts.ttlMs;
      this.nextExpiry = 0;
      this.pruneCaches();
    }
    if (typeof opts.maxConcurrentFetches === "number" && opts.maxConcurrentFetches >= 1) this.configuredMaxConcurrentFetches = opts.maxConcurrentFetches;
    if (typeof opts.minFetchIntervalMs === "number" && opts.minFetchIntervalMs >= 0) this.configuredMinFetchIntervalMs = opts.minFetchIntervalMs;
    if (typeof opts.candleFetchTimeoutMs === "number" && opts.candleFetchTimeoutMs >= 1000) this.configuredFetchTimeout = opts.candleFetchTimeoutMs;
  }

  clear(contract?: string) {
    if (!contract) {
      this.candleCache.clear();
      this.tickerCache.clear();
      return;
    }
    for (const key of this.candleCache.keys()) {
      if (key.startsWith(`${contract}|`)) this.candleCache.delete(key);
    }
    const underscoreKey = contract.replace("-USDT", "_USDT");
    const dashKey = contract.replace("_USDT", "-USDT");
    for (const key of this.tickerCache.keys()) {
      if (
        key === contract ||
        key === underscoreKey ||
        key === dashKey ||
        key.includes(`|${underscoreKey}`) ||
        key.includes(`|${dashKey}`)
      ) {
        this.tickerCache.delete(key);
      }
    }
  }
}

export const sharedMarketDataCache = new SharedMarketDataCache();
