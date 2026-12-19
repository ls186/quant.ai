/**
 * quant.ai - AI 加密货币自动交易系统
 * Copyright (C) 2025 sixi
 * 
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 * 
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 * 
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

/**
 * OKX WebSocket 客户端
 * 用于订阅行情数据，避免 REST API 速率限制
 */
import WebSocket from "ws";
import { createLogger } from "../utils/loggerUtils";

const logger = createLogger({
  name: "okx-websocket",
  level: "info",
});

interface SubscriptionCallback {
  (data: any): void;
}

interface CandleCache {
  data: any[];
  lastUpdate: number;
}

/**
 * OKX WebSocket 客户端
 * 支持订阅 ticker、candles 等行情数据
 */
export class OkxWebSocketClient {
  private ws: WebSocket | null = null;
  private readonly wsUrl: string;
  private subscriptions: Map<string, Set<SubscriptionCallback>> = new Map();
  private activeChannels: Set<string> = new Set();
  private isConnected: boolean = false;
  // 中文注释：连接中的标记，避免并发多次连接
  private isConnecting: boolean = false;
  // 中文注释：连接中的 Promise，用于复用并发请求
  private pendingConnectPromise: Promise<void> | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private pongTimer: NodeJS.Timeout | null = null;
  private readonly pongTimeoutMs: number = 10000;
  // 中文注释：基础退避时延（毫秒），用于指数退避计算
  private readonly backoffBaseMs: number = 2000;
  // 中文注释：最大退避时延（毫秒）
  private readonly backoffMaxMs: number = 5 * 60 * 1000;
  // 中文注释：连续失败次数，用于退避与熔断判定
  private consecutiveFailures: number = 0;
  // 中文注释：达到此失败次数后触发暂时禁用（熔断）
  private readonly disableAfterFailures: number = 5;
  private readonly disableAfterDataTimeouts: number = 3;
  // 中文注释：禁用持续时长（毫秒），期间不再尝试连接
  private readonly disableCooldownMs: number = 10 * 60 * 1000;
  // 中文注释：WS 禁用截至时间戳（毫秒），null 表示未禁用
  private wsDisabledUntil: number | null = null;
  private readonly pingInterval: number = 20000;
  private shouldReconnect: boolean = true;
  // 中文注释：禁用期日志限流（避免重复告警）
  private lastDisabledLogTs: number = 0;
  private readonly disabledLogIntervalMs: number = 4000;
  private consecutiveDataTimeouts: number = 0;

  // 缓存最新的行情数据
  private tickerCache: Map<string, any> = new Map();
  private markPriceCache: Map<string, { markPx: string; ts: string; updateTime: number }> = new Map();
  private candleCache: Map<string, CandleCache> = new Map();

  constructor() {
    const customUrl = String(process.env.OKX_WS_URL || "").trim();
    const isTestnet = process.env.OKX_USE_TESTNET === "true";
    this.wsUrl = customUrl || (isTestnet ? "wss://wspap.okx.com:8443/ws/v5/public" : "wss://ws.okx.com:8443/ws/v5/public");
    logger.info(`OKX WebSocket 客户端初始化: ${this.wsUrl}`);
  }

  /**
   * 连接 WebSocket
   */
  async connect(): Promise<void> {
    // 中文注释：如果已连接则直接返回
    if (this.isConnected || this.ws?.readyState === WebSocket.OPEN) {
      return;
    }

    // 中文注释：如果处于禁用冷却期，拒绝连接并快速失败
    if (this.wsDisabledUntil && Date.now() < this.wsDisabledUntil) {
      const remain = Math.ceil((this.wsDisabledUntil - Date.now()) / 1000);
      const err = new Error(`WS 暂时禁用，剩余 ${remain}s`);
      logger.warn(`WS 处于禁用冷却期，跳过连接（剩余 ${remain}s）`);
      throw err;
    }

    // 中文注释：避免并发连接，复用正在进行的连接 Promise
    if (this.isConnecting && this.pendingConnectPromise) {
      return this.pendingConnectPromise;
    }

    this.shouldReconnect = true;
    this.isConnecting = true;
    this.pendingConnectPromise = new Promise((resolve, reject) => {
      try {
        logger.info("连接 OKX WebSocket...");
        this.ws = new WebSocket(this.wsUrl);

        this.ws.on("open", () => {
          logger.info("OKX WebSocket 连接成功");
          this.isConnected = true;
          this.isConnecting = false;
          this.pendingConnectPromise = null;
          // 中文注释：连接成功后重置失败计数与禁用状态
          this.consecutiveFailures = 0;
          this.startPing();
          
          // 重新订阅所有频道
          this.resubscribeAll();
          
          resolve();
        });

        this.ws.on("message", (data: WebSocket.Data) => {
          this.handleMessage(data.toString());
        });

        this.ws.on("error", (error: any) => {
          // 中文注释：记录错误并更新失败计数
          logger.error("OKX WebSocket 错误:", error);
          this.consecutiveFailures += 1;
          // 中文注释：ECONNRESET 等网络错误触发熔断判断
          const code = error?.code || error?.message;
          if (this.consecutiveFailures >= this.disableAfterFailures && this.shouldReconnect) {
            // 中文注释：进入禁用冷却期，停止重连
            this.wsDisabledUntil = Date.now() + this.disableCooldownMs;
            this.shouldReconnect = false;
            const now = Date.now();
            if (now - this.lastDisabledLogTs > this.disabledLogIntervalMs) {
              logger.warn(`达到失败阈值，禁用 WS ${Math.round(this.disableCooldownMs/1000)}s`);
              this.lastDisabledLogTs = now;
            }
            // 中文注释：在冷却期结束后允许再次尝试连接（不立即连接，仅解除禁用）
            setTimeout(() => {
              this.shouldReconnect = true;
              this.wsDisabledUntil = null;
              // 中文注释：重置失败计数，使用指数退避的下一个周期
              this.consecutiveFailures = 0;
              logger.info("WS 冷却结束，允许重连");
            }, this.disableCooldownMs);
          }
          // 中文注释：结束当前连接尝试
          this.isConnecting = false;
          this.pendingConnectPromise = null;
          reject(error);
        });

        this.ws.on("close", () => {
          logger.warn("OKX WebSocket 连接关闭");
          this.isConnected = false;
          this.isConnecting = false;
          this.pendingConnectPromise = null;
          this.stopPing();
          
          if (this.shouldReconnect) {
            this.scheduleReconnect();
          }
        });

        // 连接超时处理：同时终止僵尸 socket 避免句柄泄漏
        const connectTimeout = setTimeout(() => {
          if (!this.isConnected) {
            this.isConnecting = false;
            this.pendingConnectPromise = null;
            this.consecutiveFailures += 1;
            try { this.ws?.terminate(); } catch {}
            this.ws = null;
            reject(new Error("WebSocket 连接超时"));
          }
        }, 10000);
        this.ws.once("open", () => clearTimeout(connectTimeout));
        this.ws.once("error", () => clearTimeout(connectTimeout));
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

  /**
   * 断开连接
   */
  disconnect(): void {
    this.shouldReconnect = false;
    this.stopPing();
    
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }

    this.isConnected = false;
    this.isConnecting = false;
    this.pendingConnectPromise = null;
    logger.info("OKX WebSocket 已断开");
  }

  /**
   * 处理 WebSocket 消息
   */
  private handleMessage(message: string): void {
    try {
      // 处理 pong 响应（pong 是纯字符串，不是 JSON）
      if (message === "pong") {
        if (this.pongTimer) {
          clearTimeout(this.pongTimer);
          this.pongTimer = null;
        }
        return;
      }

      const data = JSON.parse(message);

      // 处理订阅响应
      if (data.event === "subscribe") {
        logger.debug(`订阅成功: ${data.arg?.channel} ${data.arg?.instId || ""}`);
        return;
      }

      // 处理错误
      if (data.event === "error") {
        logger.error(`WebSocket 错误: ${data.msg} (code: ${data.code})`);
        return;
      }

      // 处理推送数据
      if (data.data && Array.isArray(data.data)) {
        const channel = data.arg?.channel;
        const instId = data.arg?.instId;

        if (channel === "tickers" && instId) {
          this.consecutiveDataTimeouts = 0;
          this.handleTickerUpdate(instId, data.data[0]);
        } else if (channel === "mark-price" && instId && data.data[0]) {
          this.consecutiveDataTimeouts = 0;
          this.markPriceCache.set(instId, {
            markPx: String(data.data[0].markPx || ""),
            ts: String(data.data[0].ts || ""),
            updateTime: Date.now(),
          });
        } else if (channel && channel.startsWith("candle") && instId) {
          this.consecutiveDataTimeouts = 0;
          this.handleCandleUpdate(instId, channel, data.data);
        }

        // 通知订阅者
        const key = this.getSubscriptionKey(channel, instId);
        const callbacks = this.subscriptions.get(key);
        if (callbacks) {
          callbacks.forEach(callback => {
            try {
              callback(data.data);
            } catch (error) {
              logger.error("订阅回调执行失败:", error);
            }
          });
        }
      }
    } catch (error) {
      logger.error("处理 WebSocket 消息失败:", error);
    }
  }

  /**
   * 处理 ticker 更新
   */
  private handleTickerUpdate(instId: string, ticker: any): void {
    this.tickerCache.set(instId, {
      ...ticker,
      updateTime: Date.now(),
    });
  }

  /**
   * 处理 candle 更新
   */
  private handleCandleUpdate(instId: string, channel: string, candles: any[]): void {
    const key = `${instId}:${channel}`;
    const existing = this.candleCache.get(key);

    if (existing) {
      // 更新或添加新的 K 线数据
      candles.forEach(newCandle => {
        const idx = existing.data.findIndex(c => c[0] === newCandle[0]);
        if (idx >= 0) {
          existing.data[idx] = newCandle;
        } else {
          existing.data.push(newCandle);
          // 保持最多 300 条数据
          if (existing.data.length > 300) {
            existing.data.shift();
          }
        }
      });
      existing.lastUpdate = Date.now();
    } else {
      this.candleCache.set(key, {
        data: candles,
        lastUpdate: Date.now(),
      });
    }
  }

  /**
   * 订阅频道
   */
  async subscribe(channel: string, instId?: string, callback?: SubscriptionCallback): Promise<void> {
    // 中文注释：若当前未连接且处于禁用冷却期，直接拒绝订阅，避免触发连接重试
    if (!this.isConnected) {
      if (this.wsDisabledUntil && Date.now() < this.wsDisabledUntil) {
        const remain = Math.ceil((this.wsDisabledUntil - Date.now()) / 1000);
        throw new Error(`WS 暂时禁用，剩余 ${remain}s`);
      }
      await this.connect();
    }

    const arg: any = { channel };
    if (instId) {
      arg.instId = instId;
    }

    const subscribeMsg = {
      op: "subscribe",
      args: [arg],
    };

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const key = this.getSubscriptionKey(channel, instId);
      this.activeChannels.add(key);
      this.ws.send(JSON.stringify(subscribeMsg));
      logger.debug(`发送订阅请求: ${channel} ${instId || ""}`);

      // 保存回调
      if (callback) {
        if (!this.subscriptions.has(key)) {
          this.subscriptions.set(key, new Set());
        }
        this.subscriptions.get(key)!.add(callback);
      }
    } else {
      throw new Error("WebSocket 未连接");
    }
  }

  async subscribeBatch(items: Array<{ channel: string; instId?: string }>): Promise<void> {
    if (!items.length) return;
    if (!this.isConnected) {
      await this.connect();
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("WebSocket 未连接");
    }
    const args: Array<{ channel: string; instId?: string }> = [];
    for (const item of items) {
      const key = this.getSubscriptionKey(item.channel, item.instId);
      if (this.activeChannels.has(key)) continue;
      this.activeChannels.add(key);
      args.push(item.instId ? { channel: item.channel, instId: item.instId } : { channel: item.channel });
    }
    const BATCH_SIZE = 20;
    for (let i = 0; i < args.length; i += BATCH_SIZE) {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) break;
      const chunk = args.slice(i, i + BATCH_SIZE);
      this.ws.send(JSON.stringify({ op: "subscribe", args: chunk }));
      if (i + BATCH_SIZE < args.length) {
        await new Promise((r) => setTimeout(r, 350));
      }
    }
  }

  /**
   * 取消订阅频道
   */
  async unsubscribe(channel: string, instId?: string): Promise<void> {
    const arg: any = { channel };
    if (instId) {
      arg.instId = instId;
    }

    const unsubscribeMsg = {
      op: "unsubscribe",
      args: [arg],
    };

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(unsubscribeMsg));
      logger.info(`取消订阅: ${channel} ${instId || ""}`);

      // 移除回调与持久订阅记录
      const key = this.getSubscriptionKey(channel, instId);
      this.subscriptions.delete(key);
      this.activeChannels.delete(key);
    }
  }

  private removeSubscriber(key: string, callback: SubscriptionCallback): void {
    const callbacks = this.subscriptions.get(key);
    if (!callbacks) return;
    callbacks.delete(callback);
    if (callbacks.size === 0) this.subscriptions.delete(key);
  }

  private recordDataTimeout(context: string): void {
    this.consecutiveDataTimeouts += 1;
    logger.warn(`OKX WebSocket 等待首包超时: ${context}，连续次数=${this.consecutiveDataTimeouts}`);
    if (this.consecutiveDataTimeouts < this.disableAfterDataTimeouts) return;

    this.wsDisabledUntil = Date.now() + this.disableCooldownMs;
    this.shouldReconnect = false;
    this.stopPing();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try { this.ws.close(); } catch {}
    }
    this.isConnected = false;
    this.isConnecting = false;
    this.pendingConnectPromise = null;
    const now = Date.now();
    if (now - this.lastDisabledLogTs > this.disabledLogIntervalMs) {
      logger.warn(`连续 ${this.consecutiveDataTimeouts} 次未收到 OKX WS 行情首包，临时禁用 WS ${Math.round(this.disableCooldownMs / 1000)}s，行情请求将直接降级 REST`);
      this.lastDisabledLogTs = now;
    }
    setTimeout(() => {
      this.shouldReconnect = true;
      this.wsDisabledUntil = null;
      this.consecutiveFailures = 0;
      this.consecutiveDataTimeouts = 0;
      logger.info("OKX WS 数据超时冷却结束，允许重新连接");
    }, this.disableCooldownMs);
  }

  /**
   * 获取缓存的 ticker 数据
   */
  getCachedTicker(instId: string): any | null {
    const ticker = this.tickerCache.get(instId);
    
    // 如果数据超过 5 秒，认为过期
    if (ticker && Date.now() - ticker.updateTime < 5000) {
      return ticker;
    }
    
    return null;
  }

  getCachedMarkPrice(instId: string): { markPx: string; ts: string; updateTime: number } | null {
    const entry = this.markPriceCache.get(instId);
    if (entry && Date.now() - entry.updateTime < 3000) {
      return entry;
    }
    return null;
  }

  /**
   * 获取缓存的 candles 数据
   */
  getCachedCandles(instId: string, interval: string): any[] | null {
    const channel = `candle${interval}`;
    const key = `${instId}:${channel}`;
    const cache = this.candleCache.get(key);
    
    // 如果数据超过 1 分钟，认为过期
    if (cache && Date.now() - cache.lastUpdate < 60000) {
      return cache.data;
    }
    
    return null;
  }

  /**
   * 等待 ticker 数据
   */
  async waitForTicker(instId: string, timeout: number = 5000): Promise<any> {
    // 先检查缓存
    const cached = this.getCachedTicker(instId);
    if (cached) {
      return cached;
    }

    // 订阅并等待数据
    return new Promise((resolve, reject) => {
      const key = this.getSubscriptionKey("tickers", instId);
      let timer: NodeJS.Timeout;
      const callback = (data: any) => {
        if (!data || data.length === 0) return;
        clearTimeout(timer);
        this.removeSubscriber(key, callback);
        resolve(data[0]);
      };

      timer = setTimeout(() => {
        this.removeSubscriber(key, callback);
        this.recordDataTimeout(`tickers ${instId}`);
        reject(new Error(`等待 ticker 数据超时: ${instId}`));
      }, timeout);

      this.subscribe("tickers", instId, callback).catch((error) => {
        clearTimeout(timer);
        this.removeSubscriber(key, callback);
        reject(error);
      });
    });
  }

  /**
   * 等待 candles 数据
   */
  async waitForCandles(instId: string, interval: string, timeout: number = 10000): Promise<any[]> {
    // 先检查缓存
    const cached = this.getCachedCandles(instId, interval);
    if (cached && cached.length > 0) {
      return cached;
    }

    // 订阅并等待数据
    return new Promise((resolve, reject) => {
      const channel = `candle${interval}`;
      const key = this.getSubscriptionKey(channel, instId);
      let timer: NodeJS.Timeout;
      const callback = (data: any) => {
        if (!data || data.length === 0) return;
        clearTimeout(timer);
        this.removeSubscriber(key, callback);
        resolve(data);
      };

      timer = setTimeout(() => {
        this.removeSubscriber(key, callback);
        this.recordDataTimeout(`${channel} ${instId}`);
        reject(new Error(`等待 candles 数据超时: ${instId} ${interval}`));
      }, timeout);

      this.subscribe(channel, instId, callback).catch((error) => {
        clearTimeout(timer);
        this.removeSubscriber(key, callback);
        reject(error);
      });
    });
  }

  /**
   * 重新订阅所有频道（包含缓存型订阅与带回调订阅，分批发送避免限流）
   */
  private resubscribeAll(): void {
    const allKeys = new Set<string>([...this.activeChannels, ...this.subscriptions.keys()]);
    if (allKeys.size === 0 || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const args: Array<{ channel: string; instId?: string }> = [];
    for (const key of allKeys) {
      const [channel, instId] = this.parseSubscriptionKey(key);
      args.push(instId ? { channel, instId } : { channel });
    }
    const BATCH_SIZE = 20;
    for (let i = 0; i < args.length; i += BATCH_SIZE) {
      const chunk = args.slice(i, i + BATCH_SIZE);
      const delay = Math.floor(i / BATCH_SIZE) * 350;
      setTimeout(() => {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ op: "subscribe", args: chunk }));
          logger.debug(`重新订阅批次 (${chunk.length} 个频道)`);
        }
      }, delay);
    }
  }

  /**
   * 启动 ping 与 pong 超时探活
   */
  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send("ping");
        if (this.pongTimer) clearTimeout(this.pongTimer);
        this.pongTimer = setTimeout(() => {
          logger.warn("OKX 公共 WS pong 超时，主动终止连接触发重连");
          try { this.ws?.terminate(); } catch {}
        }, this.pongTimeoutMs);
      }
    }, this.pingInterval);
  }

  /**
   * 停止 ping 与 pong 定时器
   */
  private stopPing(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  /**
   * 安排重连
   */
  private scheduleReconnect(): void {
    if (this.reconnectTimer) {
      return;
    }
    // 中文注释：禁用期间不进行重连，仅等待禁用结束
    if (this.wsDisabledUntil && Date.now() < this.wsDisabledUntil) {
      const remain = Math.ceil((this.wsDisabledUntil - Date.now()) / 1000);
      const now = Date.now();
      if (now - this.lastDisabledLogTs > this.disabledLogIntervalMs) {
        logger.warn(`WS 处于禁用冷却期，跳过重连（剩余 ${remain}s）`);
        this.lastDisabledLogTs = now;
      }
      return;
    }

    // 中文注释：指数退避 + 随机抖动，避免雪崩
    const exp = Math.min(this.consecutiveFailures, 12);
    const base = this.backoffBaseMs * Math.pow(2, exp);
    const jitter = Math.floor(Math.random() * 1000);
    const delay = Math.min(base + jitter, this.backoffMaxMs);

    logger.info(`${Math.round(delay / 1000)} 秒后尝试重连...`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch(error => {
        logger.error("重连失败:", error);
      });
    }, delay);
  }

  /**
   * 获取订阅键
   */
  private getSubscriptionKey(channel: string, instId?: string): string {
    return instId ? `${channel}:${instId}` : channel;
  }

  /**
   * 解析订阅键
   */
  private parseSubscriptionKey(key: string): [string, string | undefined] {
    const parts = key.split(":");
    return [parts[0], parts[1]];
  }

  /**
   * 获取连接状态
   */
  isWebSocketConnected(): boolean {
    return this.isConnected && this.ws?.readyState === WebSocket.OPEN;
  }

  /**
   * 中文注释：查询 WS 是否处于禁用冷却期
   */
  isWebSocketDisabled(): boolean {
    return this.wsDisabledUntil !== null && Date.now() < this.wsDisabledUntil;
  }
}

/**
 * 全局 WebSocket 客户端实例（单例模式）
 */
let wsClientInstance: OkxWebSocketClient | null = null;

/**
 * 获取全局 WebSocket 客户端实例
 */
export function getOkxWebSocketClient(): OkxWebSocketClient {
  if (!wsClientInstance) {
    wsClientInstance = new OkxWebSocketClient();
  }
  return wsClientInstance;
}

/**
 * 关闭全局 WebSocket 客户端
 */
export function closeOkxWebSocketClient(): void {
  if (wsClientInstance) {
    wsClientInstance.disconnect();
    wsClientInstance = null;
  }
}

