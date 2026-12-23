/**
 * Binance WebSocket 客户端（USDT 永续）
 * 功能：订阅 ticker、markPrice、kline；提供缓存、指数退避重连与禁用冷却期
 */
import WebSocket from "ws";
import { publicPriceSource } from './marketPriceSource';
import { createLogger } from "../utils/loggerUtils";

const logger = createLogger({ name: "binance-websocket", level: "info" });

interface SubscriptionCallback {
  (data: any): void;
}

interface CandleCache {
  data: any[];
  lastUpdate: number;
}

export class BinanceWebSocketClient {
  private ws: WebSocket | null = null;
  // 中文注释：Binance USDT-M 合约公共 WS 地址（单连接，使用 SUBSCRIBE/UNSUBSCRIBE 指令）
  private readonly wsUrl: string = (process.env.BINANCE_WS_URL || ((process.env.BINANCE_USE_TESTNET === "true") ? "wss://stream.binancefuture.com/ws" : "wss://fstream.binance.com/ws")).trim();
  private isConnected: boolean = false;
  private isConnecting: boolean = false;
  private pendingConnectPromise: Promise<void> | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private shouldReconnect: boolean = true;
  private consecutiveFailures: number = 0;
  private readonly backoffBaseMs: number = 2000;
  private readonly backoffMaxMs: number = 5 * 60 * 1000;
  private readonly disableAfterFailures: number = 5;
  private readonly disableAfterDataTimeouts: number = 3;
  private readonly disableCooldownMs: number = 10 * 60 * 1000;
  private wsDisabledUntil: number | null = null;
  private lastDisabledLogTs: number = 0;
  private readonly disabledLogIntervalMs: number = 4000;
  private readonly pingInterval: number = 20000;
  private consecutiveDataTimeouts: number = 0;

  // 订阅管理与缓存
  private subscriptions: Map<string, Set<SubscriptionCallback>> = new Map();
  private activeStreams: Set<string> = new Set();
  private pendingSubStreams: Set<string> = new Set();
  private pendingSubFlushTimer: NodeJS.Timeout | null = null;
  private pendingSubWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  private outboundQueue: Promise<void> = Promise.resolve();
  private lastOutboundFrameTs: number = 0;
  private readonly minFrameIntervalMs: number = 300;
  private readonly coalesceWindowMs: number = 40;
  private tickerCache: Map<string, any> = new Map();
  private markPriceCache: Map<string, any> = new Map();
  private candleCache: Map<string, CandleCache> = new Map();
  private nextReqId: number = 1; // 中文注释：请求 ID 自增便于排查

  constructor() {
    logger.info(`Binance WebSocket 客户端初始化: ${this.wsUrl}`);
  }

  getPriceSource() { return publicPriceSource(this.wsUrl); }

  // 中文注释：连接 WS，带禁用冷却与并发保护
  async connect(): Promise<void> {
    if (this.isConnected || this.ws?.readyState === WebSocket.OPEN) return;
    if (this.wsDisabledUntil && Date.now() < this.wsDisabledUntil) {
      const remain = Math.ceil((this.wsDisabledUntil - Date.now()) / 1000);
      const err = new Error(`WS 暂时禁用，剩余 ${remain}s`);
      logger.warn(`WS 处于禁用冷却期，跳过连接（剩余 ${remain}s）`);
      throw err;
    }
    if (this.isConnecting && this.pendingConnectPromise) return this.pendingConnectPromise;

    this.shouldReconnect = true;
    this.isConnecting = true;
    this.pendingConnectPromise = new Promise((resolve, reject) => {
      try {
        logger.info("连接 Binance WebSocket...");
        this.ws = new WebSocket(this.wsUrl);
        const socket=this.ws;

        this.ws.on("open", () => {
          if(this.ws!==socket) {
            try { socket.terminate?.(); } catch {}
            return reject(new Error("WebSocket superseded"));
          }
          logger.info("Binance WebSocket 连接成功");
          this.isConnected = true;
          this.isConnecting = false;
          this.pendingConnectPromise = null;
          this.consecutiveFailures = 0;
          this.startPing();
          // 中文注释：重连后进行节流重订阅，避免瞬时过多请求触发限流
          void this.resubscribeAll();
          resolve();
        });

        this.ws.on("message", (data: WebSocket.Data) => {
          if(this.ws!==socket) return reject(new Error("WebSocket superseded"));
          this.handleMessage(data.toString());
        });

        this.ws.on("error", (error: any) => {
          if(this.ws!==socket) return reject(new Error("WebSocket superseded"));
          logger.error("Binance WebSocket 错误:", error);
          this.consecutiveFailures += 1;
          if (this.consecutiveFailures >= this.disableAfterFailures && this.shouldReconnect) {
            this.wsDisabledUntil = Date.now() + this.disableCooldownMs;
            this.shouldReconnect = false;
            const now = Date.now();
            if (now - this.lastDisabledLogTs > this.disabledLogIntervalMs) {
              logger.warn(`达到失败阈值，禁用 WS ${Math.round(this.disableCooldownMs/1000)}s`);
              this.lastDisabledLogTs = now;
            }
            setTimeout(() => {
              this.shouldReconnect = true;
              this.wsDisabledUntil = null;
              this.consecutiveFailures = 0;
              logger.info("WS 冷却结束，允许重连");
            }, this.disableCooldownMs);
          }
          this.isConnecting = false;
          this.pendingConnectPromise = null;
          reject(error);
        });

        this.ws.on("close", (code: number, reason: Buffer) => {
          if(this.ws!==socket) return reject(new Error("WebSocket superseded"));
          const reasonText = (reason && reason.length > 0) ? reason.toString() : "";
          logger.warn(`Binance WebSocket 连接关闭: code=${code}${reasonText ? ` reason=${reasonText}` : ""}`);
          this.isConnected = false;
          this.isConnecting = false;
          this.pendingConnectPromise = null;
          this.stopPing();
          this.resetOutboundState("WebSocket 已断开");
          // 中文注释：如果是 1008（策略违规/请求过多），提高退避指数并提示限流
          if (code === 1008) {
            this.consecutiveFailures = Math.max(this.consecutiveFailures, 3); // 中文注释：提高退避指数，拉长重连等待
            this.wsDisabledUntil = Date.now() + this.disableCooldownMs;
            this.shouldReconnect = false;
            logger.warn("检测到策略违规/请求过多(code=1008)，将加大重连退避并建议减少订阅洪峰");
            logger.warn(`Binance WebSocket 因 1008 临时禁用 ${Math.round(this.disableCooldownMs / 1000)}s，行情请求将降级 REST`);
            setTimeout(() => {
              this.shouldReconnect = true;
              this.wsDisabledUntil = null;
              this.consecutiveFailures = 0;
              logger.info("WS 1008 冷却结束，允许重新连接");
            }, this.disableCooldownMs);
          }
          if (this.shouldReconnect) this.scheduleReconnect();
        });

        setTimeout(() => {
          if(this.ws!==socket) return;
          if (!this.isConnected) {
            this.ws = null;
            try { socket.terminate?.(); } catch {}
            this.isConnecting = false;
            this.pendingConnectPromise = null;
            this.consecutiveFailures += 1;
            reject(new Error("WebSocket 连接超时"));
          }
        }, 10000);
      } catch (error) {
        logger.error("WebSocket 连接失败:", error);
        this.isConnecting = false;
        this.pendingConnectPromise = null;
        this.consecutiveFailures += 1;
        reject(error);
      }
    });
    return this.pendingConnectPromise;
  }

  disconnect(): void {
    this.shouldReconnect = false;
    this.stopPing();
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.ws) { this.ws.close(); this.ws = null; }
    this.isConnected = false;
    this.isConnecting = false;
    this.pendingConnectPromise = null;
    this.resetOutboundState("WebSocket 已断开");
    logger.info("Binance WebSocket 已断开");
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        // 中文注释：使用标准 WebSocket ping 帧，避免发送文本 PING 被服务端视为非法请求。
        try { this.ws.ping(); } catch {}
      }
    }, this.pingInterval);
  }

  private stopPing(): void {
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    if (this.wsDisabledUntil && Date.now() < this.wsDisabledUntil) {
      const remain = Math.ceil((this.wsDisabledUntil - Date.now()) / 1000);
      const now = Date.now();
      if (now - this.lastDisabledLogTs > this.disabledLogIntervalMs) {
        logger.warn(`WS 处于禁用冷却期，跳过重连（剩余 ${remain}s）`);
        this.lastDisabledLogTs = now;
      }
      return;
    }
    const exp = Math.min(this.consecutiveFailures, 12);
    const base = this.backoffBaseMs * Math.pow(2, exp);
    const jitter = Math.floor(Math.random() * 1000);
    const delay = Math.min(base + jitter, this.backoffMaxMs);
    logger.info(`${Math.round(delay / 1000)} 秒后尝试重连...`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch(err => logger.error("重连失败:", err));
    }, delay);
  }

  private handleMessage(message: string): void {
    try {
      // 中文注释：Binance 有时返回 pong/PONG 文本，直接忽略
      if (message === "pong" || message === "PONG") return;
      const data = JSON.parse(message);
      // ticker 流（单 symbol）：返回含 `e`/`E`/`c` 等字段
      if (data?.e === "24hrTicker" && data?.s) {
        this.consecutiveDataTimeouts = 0;
        const symbol = data.s as string;
        this.tickerCache.set(symbol, { ...data, updateTime: Date.now() });
        this.emitToSubscribers(this.key("ticker", symbol), data);
        return;
      }
      // markPrice 流：`e=markPriceUpdate`，含 `p`/`P` 等
      if (data?.e === "markPriceUpdate" && data?.s) {
        this.consecutiveDataTimeouts = 0;
        const symbol = data.s as string;
        this.markPriceCache.set(symbol, { ...data, updateTime: Date.now() });
        this.emitToSubscribers(this.key("markPrice", symbol), data);
        return;
      }
      // kline 流：`e=kline`，含 `k` 对象（`t/o/h/l/c/v`）
      if (data?.e === "kline" && data?.s && data?.k) {
        this.consecutiveDataTimeouts = 0;
        const symbol = data.s as string;
        const interval = data.k.i as string;
        const ch = `kline_${interval}`;
        const key = this.key(ch, symbol);
        const existing = this.candleCache.get(key);
        const row = data.k; // 中文注释：按最新一根覆盖/插入，索引 8 保留主动买入基础量(V)用于 CVD
        const k = [row.t, row.o, row.h, row.l, row.c, row.v, row.q, row.x, row.V];
        if (existing) {
          const idx = existing.data.findIndex(c => c[0] === row.t);
          if (idx >= 0) existing.data[idx] = k; else {
            existing.data.push(k);
            if (existing.data.length > 300) existing.data.shift();
          }
          existing.lastUpdate = Date.now();
        } else {
          this.candleCache.set(key, { data: [k], lastUpdate: Date.now() });
        }
        this.emitToSubscribers(key, [k]);
        return;
      }
      // 中文注释：SUBSCRIBE/UNSUBSCRIBE 响应
      if (data?.result === null && typeof data?.id === "number") {
        logger.debug(`订阅响应: id=${data.id}`);
        return;
      }
    } catch (error) {
      const snippet = typeof message === "string" ? message.slice(0, 200) : "";
      logger.error("处理 WebSocket 消息失败:", error);
      logger.debug(`原始消息片段: ${snippet}`);
    }
  }

  private emitToSubscribers(key: string, payload: any): void {
    const set = this.subscriptions.get(key);
    if (!set) return;
    set.forEach(cb => {
      try { cb(payload); } catch (e) { logger.error("订阅回调执行失败:", e); }
    });
  }

  private removeSubscriber(key: string, callback: SubscriptionCallback): void {
    const set = this.subscriptions.get(key);
    if (!set) return;
    set.delete(callback);
    if (set.size === 0) this.subscriptions.delete(key);
  }

  private recordDataTimeout(context: string): void {
    this.consecutiveDataTimeouts += 1;
    logger.warn(`Binance WebSocket 等待首包超时: ${context}，连续次数=${this.consecutiveDataTimeouts}`);
    if (this.consecutiveDataTimeouts < this.disableAfterDataTimeouts) return;

    this.wsDisabledUntil = Date.now() + this.disableCooldownMs;
    this.shouldReconnect = false;
    this.stopPing();
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try { this.ws.close(); } catch {}
    }
    this.isConnected = false;
    this.isConnecting = false;
    this.pendingConnectPromise = null;
    const now = Date.now();
    if (now - this.lastDisabledLogTs > this.disabledLogIntervalMs) {
      logger.warn(`连续 ${this.consecutiveDataTimeouts} 次未收到 WS 行情首包，临时禁用 WS ${Math.round(this.disableCooldownMs/1000)}s，行情请求将直接降级 REST`);
      this.lastDisabledLogTs = now;
    }
    setTimeout(() => {
      this.shouldReconnect = true;
      this.wsDisabledUntil = null;
      this.consecutiveFailures = 0;
      this.consecutiveDataTimeouts = 0;
      logger.info("WS 数据超时冷却结束，允许重新连接");
    }, this.disableCooldownMs);
  }

  private key(channel: string, symbol?: string): string {
    return symbol ? `${channel}:${symbol}` : channel;
  }

  private parseKey(key: string): [string, string | undefined] {
    const parts = key.split(":");
    return [parts[0], parts[1]];
  }

  private resetOutboundState(reason: string): void {
    this.activeStreams.clear();
    if (this.pendingSubFlushTimer) {
      clearTimeout(this.pendingSubFlushTimer);
      this.pendingSubFlushTimer = null;
    }
    this.pendingSubStreams.clear();
    const waiters = this.pendingSubWaiters.splice(0, this.pendingSubWaiters.length);
    for (const waiter of waiters) {
      waiter.reject(new Error(reason));
    }
  }

  private sendControlFrame(
    method: "SUBSCRIBE" | "UNSUBSCRIBE",
    streams: string[],
    options: { minIntervalMs?: number; current?: () => boolean } = {},
  ): Promise<void> {
    const requested = Array.from(new Set(streams.filter(Boolean)));
    if (!requested.length) return Promise.resolve();
    const intervalMs = Math.max(this.minFrameIntervalMs, options.minIntervalMs ?? this.minFrameIntervalMs);
    const task = this.outboundQueue.then(async () => {
      if (options.current && !options.current()) return;
      const toSend = method === "SUBSCRIBE"
        ? requested.filter((s) => !this.activeStreams.has(s))
        : requested;
      if (!toSend.length) return;
      const elapsed = Date.now() - this.lastOutboundFrameTs;
      if (this.lastOutboundFrameTs > 0 && elapsed < intervalMs) {
        await new Promise((r) => setTimeout(r, intervalMs - elapsed));
      }
      if (options.current && !options.current()) return;
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        throw new Error("WebSocket 未连接");
      }
      const msg = { method, params: toSend, id: this.nextReqId++ };
      this.ws.send(JSON.stringify(msg));
      this.lastOutboundFrameTs = Date.now();
      if (method === "SUBSCRIBE") {
        toSend.forEach((s) => this.activeStreams.add(s));
      } else {
        toSend.forEach((s) => this.activeStreams.delete(s));
      }
      logger.debug(`${method}(${toSend.length}流): ${toSend.slice(0, 3).join(",")}${toSend.length > 3 ? "..." : ""}`);
    });
    this.outboundQueue = task.catch(() => {});
    return task;
  }

  private enqueueSingleSubscribe(stream: string): Promise<void> {
    if (this.activeStreams.has(stream)) return Promise.resolve();
    this.pendingSubStreams.add(stream);
    return new Promise((resolve, reject) => {
      this.pendingSubWaiters.push({ resolve, reject });
      if (!this.pendingSubFlushTimer) {
        this.pendingSubFlushTimer = setTimeout(() => {
          this.pendingSubFlushTimer = null;
          void this.flushPendingSubscribes();
        }, this.coalesceWindowMs);
      }
    });
  }

  private async flushPendingSubscribes(): Promise<void> {
    const streams = Array.from(this.pendingSubStreams);
    this.pendingSubStreams.clear();
    const waiters = this.pendingSubWaiters.splice(0, this.pendingSubWaiters.length);
    if (!streams.length) {
      waiters.forEach((w) => w.resolve());
      return;
    }
    try {
      for (let i = 0; i < streams.length; i += 20) {
        await this.sendControlFrame("SUBSCRIBE", streams.slice(i, i + 20));
      }
      waiters.forEach((w) => w.resolve());
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      waiters.forEach((w) => w.reject(err));
    }
  }

  /**
   * 批量合并订阅（Binance 官方限制 5 帧/秒；单条 SUBSCRIBE 帧携带最多 20 个 stream，全局串行节流彻底规避 code=1008）
   */
  async subscribeBatch(
    items: Array<{ channel: string; symbol: string; callback?: SubscriptionCallback }>,
    options: { batchSize?: number; batchDelayMs?: number; current?:()=>boolean } = {},
  ): Promise<void> {
    if (!items.length) return;
    if (!this.isConnected) {
      if (this.wsDisabledUntil && Date.now() < this.wsDisabledUntil) {
        const remain = Math.ceil((this.wsDisabledUntil - Date.now()) / 1000);
        throw new Error(`WS 暂时禁用，剩余 ${remain}s`);
      }
      await this.connect();
    }
    const batchSize = Math.max(1, Math.min(20, options.batchSize ?? 20));
    const batchDelayMs = Math.max(this.minFrameIntervalMs, options.batchDelayMs ?? 350);
    for (let i = 0; i < items.length; i += batchSize) {
      if(options.current && !options.current()) return;
      const slice = items.slice(i, i + batchSize);
      const streams: string[] = [];
      for (const item of slice) {
        streams.push(this.channelToStream(item.channel, item.symbol));
        if (item.callback) {
          const key = this.key(item.channel, item.symbol);
          if (!this.subscriptions.has(key)) this.subscriptions.set(key, new Set());
          this.subscriptions.get(key)!.add(item.callback);
        }
      }
      await this.sendControlFrame("SUBSCRIBE", streams, {
        minIntervalMs: batchDelayMs,
        current: options.current,
      });
    }
  }

  // 中文注释：订阅任意频道（ticker/markPrice/kline_*），并发调用自动合并微批并走全局限频队列
  async subscribe(channel: string, symbol: string, callback?: SubscriptionCallback): Promise<void> {
    if (!this.isConnected) {
      if (this.wsDisabledUntil && Date.now() < this.wsDisabledUntil) {
        const remain = Math.ceil((this.wsDisabledUntil - Date.now()) / 1000);
        throw new Error(`WS 暂时禁用，剩余 ${remain}s`);
      }
      await this.connect();
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("WebSocket 未连接");
    }
    const stream = this.channelToStream(channel, symbol);
    const key = this.key(channel, symbol);
    if (callback) {
      if (!this.subscriptions.has(key)) this.subscriptions.set(key, new Set());
      this.subscriptions.get(key)!.add(callback);
    }
    try {
      await this.enqueueSingleSubscribe(stream);
    } catch (error) {
      if (callback) this.removeSubscriber(key, callback);
      throw error;
    }
  }

  releaseTickerCallbacks(callbacks:ReadonlyMap<string,SubscriptionCallback>,closeWhenIdle=false) {
    const streams:string[]=[];
    for(const [symbol,callback] of callbacks){
      const key=this.key("ticker",symbol);
      this.removeSubscriber(key,callback);
      if(!this.subscriptions.has(key)) {
        const stream = this.channelToStream("ticker",symbol);
        this.pendingSubStreams.delete(stream);
        streams.push(stream);
      }
      if(!this.subscriptions.has(this.key("markPrice",symbol)) && !this.markPriceCache.has(symbol)) {
        const stream = this.channelToStream("markPrice",symbol);
        this.pendingSubStreams.delete(stream);
        streams.push(stream);
      }
    }
    if(closeWhenIdle && !this.subscriptions.size && !this.markPriceCache.size) return this.disconnect();
    if(streams.length && this.ws?.readyState===WebSocket.OPEN){
      const batchSize = 20;
      const sendBatch = (index: number) => {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        const batch = streams.slice(index, index + batchSize);
        if (!batch.length) return;
        this.ws.send(JSON.stringify({method:"UNSUBSCRIBE",params:batch,id:this.nextReqId++}));
        this.lastOutboundFrameTs = Date.now();
        batch.forEach((s) => this.activeStreams.delete(s));
        if (index + batchSize < streams.length) {
          setTimeout(() => sendBatch(index + batchSize), 350);
        }
      };
      sendBatch(0);
    }
  }

  async unsubscribe(channel: string, symbol: string): Promise<void> {
    const stream = this.channelToStream(channel, symbol);
    this.pendingSubStreams.delete(stream);
    const key = this.key(channel, symbol);
    this.subscriptions.delete(key);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      await this.sendControlFrame("UNSUBSCRIBE", [stream]);
      logger.info(`取消订阅: ${stream}`);
    }
  }

  private channelToStream(channel: string, symbol: string): string {
    // 中文注释：Binance 频道命名：btcusdt@ticker / btcusdt@markPrice@1s / btcusdt@kline_5m
    const s = symbol.toLowerCase();
    if (channel === "ticker") return `${s}@ticker`;
    if (channel === "markPrice") return `${s}@markPrice@1s`;
    if (channel.startsWith("kline_")) return `${s}@${channel}`;
    return `${s}@${channel}`;
  }

  // 缓存查询
  getCachedTicker(symbol: string): any | null {
    const t = this.tickerCache.get(symbol);
    if (t && Date.now() - t.updateTime < 5000) return t;
    return null;
  }

  getCachedMarkPrice(symbol: string): any | null {
    const m = this.markPriceCache.get(symbol);
    if (m && Date.now() - m.updateTime < 3000) return m;
    return null;
  }

  getCachedCandles(symbol: string, interval: string): any[] | null {
    const ch = `kline_${interval}`;
    const key = this.key(ch, symbol);
    const c = this.candleCache.get(key);
    if (c && Date.now() - c.lastUpdate < 60000) return c.data;
    return null;
  }

  async waitForTicker(symbol: string, timeout: number = 5000): Promise<any> {
    const cached = this.getCachedTicker(symbol);
    if (cached) return cached;
    return new Promise((resolve, reject) => {
      const key = this.key("ticker", symbol);
      let timer: NodeJS.Timeout;
      const cb = (payload: any) => {
        clearTimeout(timer);
        this.removeSubscriber(key, cb);
        resolve(payload);
      };
      timer = setTimeout(() => {
        this.removeSubscriber(key, cb);
        this.recordDataTimeout(`ticker ${symbol}`);
        reject(new Error(`等待 ticker 数据超时: ${symbol}`));
      }, timeout);
      this.subscribe("ticker", symbol, cb).catch((error) => {
        clearTimeout(timer);
        this.removeSubscriber(key, cb);
        reject(error);
      });
    });
  }

  async waitForCandles(symbol: string, interval: string, timeout: number = 10000): Promise<any[]> {
    const cached = this.getCachedCandles(symbol, interval);
    if (cached && cached.length > 0) return cached;
    return new Promise((resolve, reject) => {
      const ch = `kline_${interval}`;
      const key = this.key(ch, symbol);
      let timer: NodeJS.Timeout;
      const cb = (data: any) => {
        if (!Array.isArray(data)) return;
        clearTimeout(timer);
        this.removeSubscriber(key, cb);
        resolve(data);
      };
      timer = setTimeout(() => {
        this.removeSubscriber(key, cb);
        this.recordDataTimeout(`${ch} ${symbol}`);
        reject(new Error(`等待 candles 数据超时: ${symbol} ${interval}`));
      }, timeout);
      this.subscribe(ch, symbol, cb).catch((error) => {
        clearTimeout(timer);
        this.removeSubscriber(key, cb);
        reject(error);
      });
    });
  }

  private async resubscribeAll(): Promise<void> {
    // 中文注释：重连后重新订阅所有频道时经全局串行队列节流，避免瞬时过多 SUBSCRIBE 触发 code=1008
    const tasks: Array<string> = [];
    this.subscriptions.forEach((_, key) => {
      const [channel, symbol] = this.parseKey(key);
      if (!symbol) return;
      tasks.push(this.channelToStream(channel, symbol));
    });
    const batchSize = 20;
    for (let i = 0; i < tasks.length; i += batchSize) {
      const batch = tasks.slice(i, i + batchSize);
      try {
        await this.sendControlFrame("SUBSCRIBE", batch, { minIntervalMs: 350 });
      } catch (e) {
        logger.warn(`重新订阅发送失败`, e as any);
        break;
      }
    }
  }

  isWebSocketConnected(): boolean {
    return this.isConnected && this.ws?.readyState === WebSocket.OPEN;
  }

  isWebSocketDisabled(): boolean {
    return this.wsDisabledUntil !== null && Date.now() < this.wsDisabledUntil;
  }
}

// 单例管理
let wsClientInstance: BinanceWebSocketClient | null = null;

export function getBinanceWebSocketClient(): BinanceWebSocketClient {
  if (!wsClientInstance) wsClientInstance = new BinanceWebSocketClient();
  return wsClientInstance;
}

export function closeBinanceWebSocketClient(): void {
  if (wsClientInstance) { wsClientInstance.disconnect(); wsClientInstance = null; }
}
