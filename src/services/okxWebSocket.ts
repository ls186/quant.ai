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

export interface OkxWebSocketOptions {
  ackTimeoutMs?: number;
  ackRetryBaseMs?: number;
  ackRetryMaxMs?: number;
  minFrameIntervalMs?: number;
}

interface OkxInFlightRequest {
  id: string;
  op: "subscribe" | "unsubscribe";
  remainingKeys: Set<string>;
  keySeqs: Map<string, number>;
  generation: number;
  sentAt: number;
  timer: NodeJS.Timeout;
}

interface OkxRetryEntry {
  op: "subscribe" | "unsubscribe";
  attempts: number;
  nextRetryAt: number;
  generation: number;
}

interface OkxTimedOutSubscribeRecord {
  keys: Set<string>;
  keySeqs: Map<string, number>;
  generation: number;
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
  // 业务期望订阅的频道集合（含无回调的缓存型订阅）
  private desiredChannels: Set<string> = new Set();
  // 已确认活跃频道集合（仅在收到当前连接订阅成功回执后加入）
  private activeChannels: Set<string> = new Set();
  // 订阅请求超时但对端可能已执行的同代不确定状态（取消时必须限速退订清理）
  private uncertainChannels: Set<string> = new Set();
  // 服务端可能已订阅但业务已退订、等待 unsubscribe 回执的频道集合
  private staleServerChannels: Set<string> = new Set();
  // 在途控制请求（按 id 追踪，支持 OKX 逐 arg 回执与整批拒绝）
  private inFlightRequests: Map<string, OkxInFlightRequest> = new Map();
  // 同代超时 subscribe 元数据，用于识别迟到成功回执并触发滞后退订清理
  private timedOutSubscribes: Map<string, OkxTimedOutSubscribeRecord> = new Map();
  private channelSeq: Map<string, number> = new Map();
  private retryState: Map<string, OkxRetryEntry> = new Map();
  private retryTimer: NodeJS.Timeout | null = null;
  private outboundQueue: Promise<void> = Promise.resolve();
  private generation = 0;
  private cancelDelay?: () => void;
  private lastOutboundFrameTs = -Infinity;
  private nextReqId = 1;
  private readonly minFrameIntervalMs: number;
  private readonly ackTimeoutMs: number;
  private readonly ackRetryBaseMs: number;
  private readonly ackRetryMaxMs: number;
  private isConnected: boolean = false;
  // 中文注释：连接中的标记，避免并发多次连接
  private isConnecting: boolean = false;
  // 中文注释：连接中的 Promise，用于复用并发请求
  private pendingConnectPromise: Promise<void> | null = null;
  private cancelConnect?: () => void;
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

  constructor(options: OkxWebSocketOptions = {}) {
    const customUrl = String(process.env.OKX_WS_URL || "").trim();
    const isTestnet = process.env.OKX_USE_TESTNET === "true";
    this.wsUrl = customUrl || (isTestnet ? "wss://wspap.okx.com:8443/ws/v5/public" : "wss://ws.okx.com:8443/ws/v5/public");
    this.minFrameIntervalMs = Math.max(1, options.minFrameIntervalMs ?? 300);
    this.ackTimeoutMs = Math.max(10, options.ackTimeoutMs ?? 5000);
    this.ackRetryBaseMs = Math.max(10, options.ackRetryBaseMs ?? 1000);
    this.ackRetryMaxMs = Math.max(this.ackRetryBaseMs, options.ackRetryMaxMs ?? 30_000);
    logger.info(`OKX WebSocket 客户端初始化: ${this.wsUrl}`);
  }

  private createSocket() {
    return new WebSocket(this.wsUrl);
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
        const socketGeneration = this.generation;
        const socket = this.createSocket();
        this.ws = socket;

        // 连接超时处理：同时终止僵尸 socket 避免句柄泄漏
        const connectTimeout = setTimeout(() => {
          if (this.ws !== socket || socketGeneration !== this.generation) return;
          if (!this.isConnected) {
            this.isConnecting = false;
            this.pendingConnectPromise = null;
            this.consecutiveFailures += 1;
            try { socket.terminate?.(); } catch {}
            this.ws = null;
            reject(new Error("WebSocket 连接超时"));
          }
        }, 10000);
        this.cancelConnect = () => {
          clearTimeout(connectTimeout);
          reject(new Error("WebSocket 已断开"));
        };

        socket.on("open", () => {
          clearTimeout(connectTimeout);
          if (this.ws === socket) this.cancelConnect = undefined;
          if (this.ws !== socket || socketGeneration !== this.generation) {
            try { socket.terminate?.(); } catch {}
            return reject(new Error("WebSocket superseded"));
          }
          logger.info("OKX WebSocket 连接成功");
          this.isConnected = true;
          this.isConnecting = false;
          this.pendingConnectPromise = null;
          // 中文注释：连接成功后重置失败计数与禁用状态
          this.consecutiveFailures = 0;
          this.startPing();

          // 重新订阅所有频道
          void this.resubscribeAll();

          resolve();
        });

        socket.on("message", (data: WebSocket.Data) => {
          if (this.ws !== socket || socketGeneration !== this.generation) return;
          this.handleMessage(data.toString(), socketGeneration);
        });

        socket.on("error", (error: any) => {
          clearTimeout(connectTimeout);
          if (this.ws === socket) this.cancelConnect = undefined;
          if (this.ws !== socket || socketGeneration !== this.generation) return;
          // 中文注释：记录错误并更新失败计数
          logger.error("OKX WebSocket 错误:", error);
          this.consecutiveFailures += 1;
          // 中文注释：ECONNRESET 等网络错误触发熔断判断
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

        socket.on("close", () => {
          clearTimeout(connectTimeout);
          if (this.ws === socket) this.cancelConnect = undefined;
          if (this.ws !== socket || socketGeneration !== this.generation) return;
          logger.warn("OKX WebSocket 连接关闭");
          this.isConnected = false;
          this.isConnecting = false;
          this.pendingConnectPromise = null;
          this.stopPing();
          this.ws = null;
          this.resetOutboundState();
          reject(new Error("WebSocket 已断开"));

          if (this.shouldReconnect) {
            this.scheduleReconnect();
          }
        });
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

    this.cancelConnect?.();
    this.cancelConnect = undefined;

    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      try { socket.close(); } catch {}
    }

    this.isConnected = false;
    this.isConnecting = false;
    this.pendingConnectPromise = null;
    this.resetOutboundState();
    logger.info("OKX WebSocket 已断开");
  }

  private resetOutboundState(): void {
    this.generation++;
    this.cancelDelay?.();
    this.outboundQueue = Promise.resolve();
    this.activeChannels.clear();
    this.uncertainChannels.clear();
    this.staleServerChannels.clear();
    for (const req of this.inFlightRequests.values()) {
      clearTimeout(req.timer);
    }
    this.inFlightRequests.clear();
    this.timedOutSubscribes.clear();
    this.channelSeq.clear();
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.retryState.clear();
  }

  private getDesiredChannels(): Set<string> {
    const desired = new Set<string>(this.desiredChannels);
    for (const [key, callbacks] of this.subscriptions) {
      if (callbacks.size > 0) desired.add(key);
    }
    return desired;
  }

  /**
   * 处理 WebSocket 消息
   */
  private handleMessage(message: string, messageGeneration: number = this.generation): void {
    if (messageGeneration !== this.generation) return;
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

      // 处理订阅/退订/错误控制回执
      if (data.event === "subscribe" || data.event === "unsubscribe" || data.event === "error") {
        this.handleControlEvent(data, messageGeneration);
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

  private handleControlEvent(data: any, messageGeneration: number): void {
    if (messageGeneration !== this.generation) return;
    // 严格校验请求 id：我方 OKX 控制请求均携带非空字符串 id，缺失或非法 id 一律拒收，严禁降级为无 id 模糊匹配
    const rawId = data.id;
    if (typeof rawId !== "string" || rawId.trim() === "" || rawId !== rawId.trim()) {
      logger.warn(`OKX 拒绝缺失或非法 id 的控制回执: event=${String(data.event)} id=${JSON.stringify(rawId)}`);
      return;
    }
    const reqId = rawId;

    const rawArg = data.arg;
    let argKey: string | null = null;
    if (rawArg !== undefined && rawArg !== null) {
      if (typeof rawArg !== "object" || Array.isArray(rawArg)) {
        logger.warn(`OKX 拒绝非法 arg 类型控制回执: id=${reqId} event=${String(data.event)}`);
        return;
      }
      const rawChannel = typeof rawArg.channel === "string" ? rawArg.channel.trim() : "";
      const hasInstId = Object.prototype.hasOwnProperty.call(rawArg, "instId") && rawArg.instId !== undefined;
      const validInstId = !hasInstId || (typeof rawArg.instId === "string" && rawArg.instId.trim() !== "" && rawArg.instId === rawArg.instId.trim());
      if (rawChannel && rawChannel === rawArg.channel && validInstId) {
        argKey = this.getSubscriptionKey(rawChannel, hasInstId ? rawArg.instId : undefined);
      }
    }

    const eventOp: "subscribe" | "unsubscribe" | null =
      data.event === "subscribe" ? "subscribe" : data.event === "unsubscribe" ? "unsubscribe" : null;
    const isErrorEvent =
      data.event === "error" ||
      (data.code !== undefined && data.code !== null && String(data.code) !== "" && String(data.code) !== "0");

    const req = this.inFlightRequests.get(reqId);
    if (!req) {
      const timedOut = this.timedOutSubscribes.get(reqId);
      if (timedOut && timedOut.generation === this.generation && !isErrorEvent && eventOp === "subscribe" && argKey && timedOut.keys.has(argKey)) {
        timedOut.keys.delete(argKey);
        if (timedOut.keys.size === 0) this.timedOutSubscribes.delete(reqId);
        const desired = this.getDesiredChannels();
        // 仅当尚未发过更新控制帧（例如尚未发/确认退订）且不再期望订阅时，才补发一次限速退订清理
        if (
          !desired.has(argKey) &&
          this.channelSeq.get(argKey) === timedOut.keySeqs.get(argKey) &&
          !this.hasLatestInFlight(argKey, "unsubscribe")
        ) {
          this.activeChannels.delete(argKey);
          this.uncertainChannels.delete(argKey);
          this.staleServerChannels.add(argKey);
          if (this.isWebSocketConnected()) {
            void this.sendControlBatches("unsubscribe", [argKey], 20, this.minFrameIntervalMs).catch(err =>
              logger.warn("OKX 迟到回执清理多余订阅失败", err),
            );
          }
        }
      } else {
        logger.debug(`OKX 忽略重复或未知控制回执: id=${reqId} event=${data.event}`);
      }
      return;
    }

    if (req.generation !== this.generation) {
      clearTimeout(req.timer);
      this.inFlightRequests.delete(req.id);
      return;
    }

    // 严格校验操作类型一致：反向操作（如 unsubscribe 响应 subscribe 请求）一律拒收，不消费在途请求
    if (eventOp && eventOp !== req.op) {
      logger.warn(`OKX 拒绝反向操作回执: reqOp=${req.op} event=${eventOp} id=${req.id} arg=${argKey ?? "<missing>"}`);
      return;
    }

    // 严格校验目标 arg：成功回执必须携带合法且属于当前请求的 arg（缺 arg 或错 arg 一律拒收，多目标绝不误确认）
    if (!isErrorEvent) {
      if (!eventOp || !argKey || !req.remainingKeys.has(argKey)) {
        logger.warn(`OKX 拒绝缺 arg 或错目标成功回执: reqOp=${req.op} id=${req.id} arg=${argKey ?? "<missing>"}`);
        return;
      }
    }

    const targetKeys = argKey
      ? (req.remainingKeys.has(argKey) ? [argKey] : [])
      : (isErrorEvent ? [...req.remainingKeys] : []);

    if (!targetKeys.length) {
      logger.debug(`OKX 忽略重复或不匹配控制回执: id=${req.id} key=${argKey ?? "<missing>"}`);
      return;
    }

    for (const key of targetKeys) req.remainingKeys.delete(key);
    if (req.remainingKeys.size === 0) {
      clearTimeout(req.timer);
      this.inFlightRequests.delete(req.id);
    }

    if (!isErrorEvent) {
      logger.debug(`OKX 订阅控制回执确认: op=${req.op} id=${req.id} keys=${targetKeys.join(",")}`);
      this.onControlAck(req, targetKeys);
    } else {
      logger.error(`OKX WebSocket 控制错误: ${data.msg} (code: ${data.code}) id=${req.id} keys=${targetKeys.join(",")}`);
      this.onControlFailure(req, targetKeys, "error");
    }
  }

  private onControlAck(req: OkxInFlightRequest, keys: string[]): void {
    if (req.generation !== this.generation) return;
    const desired = this.getDesiredChannels();
    const staleToUnsub: string[] = [];
    const needResub: string[] = [];

    for (const key of keys) {
      if (this.channelSeq.get(key) !== req.keySeqs.get(key)) continue;
      if (req.op === "subscribe") {
        if (desired.has(key)) {
          this.activeChannels.add(key);
          this.uncertainChannels.delete(key);
          this.staleServerChannels.delete(key);
          this.retryState.delete(key);
        } else {
          this.activeChannels.delete(key);
          this.uncertainChannels.delete(key);
          this.staleServerChannels.add(key);
          staleToUnsub.push(key);
        }
      } else {
        this.activeChannels.delete(key);
        this.uncertainChannels.delete(key);
        this.staleServerChannels.delete(key);
        this.retryState.delete(key);
        if (desired.has(key)) needResub.push(key);
      }
    }

    if (staleToUnsub.length > 0 && this.isWebSocketConnected()) {
      void this.sendControlBatches("unsubscribe", staleToUnsub, 20, this.minFrameIntervalMs).catch(err =>
        logger.warn("OKX 清理多余订阅失败", err),
      );
    }
    if (needResub.length > 0 && this.isWebSocketConnected()) {
      void this.sendControlBatches("subscribe", needResub, 20, this.minFrameIntervalMs).catch(err =>
        logger.warn("OKX 退订确认后重订阅失败", err),
      );
    }
  }

  private onControlFailure(req: OkxInFlightRequest, keys: string[], reason: "error" | "timeout"): void {
    if (req.generation !== this.generation) return;
    const desired = this.getDesiredChannels();
    const unsubCleanup: string[] = [];

    if (req.op === "subscribe" && reason === "timeout" && keys.length > 0) {
      if (this.timedOutSubscribes.size >= 512) {
        const oldestKey = this.timedOutSubscribes.keys().next().value;
        if (oldestKey !== undefined) this.timedOutSubscribes.delete(oldestKey);
      }
      this.timedOutSubscribes.set(req.id, {
        keys: new Set(keys),
        keySeqs: new Map(req.keySeqs),
        generation: req.generation,
      });
    }

    for (const key of keys) {
      if (this.channelSeq.get(key) !== req.keySeqs.get(key)) continue;
      if (req.op === "subscribe") {
        this.activeChannels.delete(key);
        if (reason === "timeout") {
          this.uncertainChannels.add(key);
        }
        if (desired.has(key)) {
          this.scheduleChannelRetry(key, "subscribe", req.generation, reason);
        } else {
          this.retryState.delete(key);
          if (this.uncertainChannels.has(key)) {
            this.staleServerChannels.add(key);
            unsubCleanup.push(key);
          }
        }
      } else {
        if (!desired.has(key)) {
          this.staleServerChannels.add(key);
          this.scheduleChannelRetry(key, "unsubscribe", req.generation, reason);
        } else {
          this.staleServerChannels.delete(key);
          this.retryState.delete(key);
        }
      }
    }

    if (unsubCleanup.length > 0 && this.isWebSocketConnected()) {
      void this.sendControlBatches("unsubscribe", unsubCleanup, 20, this.minFrameIntervalMs).catch(err =>
        logger.warn("OKX 超时后清理多余订阅失败", err),
      );
    }
  }

  private scheduleChannelRetry(
    key: string,
    op: "subscribe" | "unsubscribe",
    generation: number,
    reason: "error" | "timeout",
  ): void {
    if (generation !== this.generation || !this.isWebSocketConnected()) return;
    const existing = this.retryState.get(key);
    const prevAttempts = existing && existing.generation === generation && existing.op === op
      ? existing.attempts
      : 0;
    const delay = Math.min(this.ackRetryBaseMs * Math.pow(2, prevAttempts), this.ackRetryMaxMs);
    this.retryState.set(key, {
      op,
      attempts: prevAttempts + 1,
      nextRetryAt: Date.now() + delay,
      generation,
    });
    logger.debug(`安排 OKX WS 控制重试: key=${key} op=${op} reason=${reason} attempt=${prevAttempts + 1} delayMs=${delay}`);
    this.armRetryTimer();
  }

  private armRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const generation = this.generation;
    let earliest = Infinity;
    for (const entry of this.retryState.values()) {
      if (entry.generation !== generation) continue;
      if (Number.isFinite(entry.nextRetryAt) && entry.nextRetryAt < earliest) {
        earliest = entry.nextRetryAt;
      }
    }
    if (!Number.isFinite(earliest)) return;
    this.retryTimer = setTimeout(() => {
      this.flushRetryQueue(generation);
    }, Math.max(0, earliest - Date.now()));
    this.retryTimer.unref?.();
  }

  private flushRetryQueue(expectedGeneration: number): void {
    this.retryTimer = null;
    if (expectedGeneration !== this.generation || !this.isWebSocketConnected()) return;
    const now = Date.now();
    const desired = this.getDesiredChannels();
    const dueSub: Array<{ key: string; dueAt: number }> = [];
    const dueUnsub: Array<{ key: string; dueAt: number }> = [];

    for (const [key, entry] of this.retryState) {
      if (entry.generation !== expectedGeneration) {
        this.retryState.delete(key);
        continue;
      }
      if (entry.op === "subscribe" && !desired.has(key)) {
        this.retryState.delete(key);
        continue;
      }
      if (entry.op === "unsubscribe" && desired.has(key)) {
        this.retryState.delete(key);
        continue;
      }
      if (entry.nextRetryAt <= now) {
        const dueAt = entry.nextRetryAt;
        entry.nextRetryAt = Infinity;
        if (entry.op === "subscribe") dueSub.push({ key, dueAt });
        else dueUnsub.push({ key, dueAt });
      }
    }

    this.armRetryTimer();

    const byOrder = (a: { key: string; dueAt: number }, b: { key: string; dueAt: number }) =>
      a.dueAt - b.dueAt || a.key.localeCompare(b.key);
    const toSub = dueSub.sort(byOrder).map(item => item.key);
    const toUnsub = dueUnsub.sort(byOrder).map(item => item.key);

    if (toSub.length > 0) {
      void this.sendControlBatches("subscribe", toSub, 20, this.minFrameIntervalMs).catch(err =>
        logger.warn("OKX 退避重订阅失败", err),
      );
    }
    if (toUnsub.length > 0) {
      void this.sendControlBatches("unsubscribe", toUnsub, 20, this.minFrameIntervalMs).catch(err =>
        logger.warn("OKX 退避退订失败", err),
      );
    }
  }

  private hasLatestInFlight(key: string, op: "subscribe" | "unsubscribe"): boolean {
    const latestSeq = this.channelSeq.get(key);
    if (latestSeq === undefined) return false;
    for (const req of this.inFlightRequests.values()) {
      if (req.generation !== this.generation || req.op !== op) continue;
      if (req.remainingKeys.has(key) && req.keySeqs.get(key) === latestSeq) return true;
    }
    return false;
  }

  private isInBackoffCooldown(key: string, op: "subscribe" | "unsubscribe"): boolean {
    const entry = this.retryState.get(key);
    if (!entry || entry.generation !== this.generation || entry.op !== op) return false;
    return Number.isFinite(entry.nextRetryAt) && entry.nextRetryAt > Date.now();
  }

  private sendControlFrame(
    op: "subscribe" | "unsubscribe",
    keys: string[],
    generation: number,
    interval = this.minFrameIntervalMs,
  ): Promise<void> {
    const socket = this.ws;
    if (!socket) return Promise.reject(new Error("WebSocket 未连接"));
    const requested = [...new Set(keys)];
    const subscribing = op === "subscribe";
    const pending = () => {
      if (generation !== this.generation || socket !== this.ws || socket.readyState !== WebSocket.OPEN) {
        throw new Error("WebSocket 已断开");
      }
      const desired = this.getDesiredChannels();
      return requested.filter(key => {
        if (subscribing) {
          if (!desired.has(key)) return false;
          if (this.activeChannels.has(key)) return false;
          if (this.hasLatestInFlight(key, "subscribe")) return false;
          if (this.isInBackoffCooldown(key, "subscribe")) return false;
          return true;
        }
        if (desired.has(key)) return false;
        const needsUnsub =
          this.activeChannels.has(key) ||
          this.hasLatestInFlight(key, "subscribe") ||
          this.staleServerChannels.has(key) ||
          this.uncertainChannels.has(key);
        if (!needsUnsub) return false;
        if (this.hasLatestInFlight(key, "unsubscribe")) return false;
        if (this.isInBackoffCooldown(key, "unsubscribe")) return false;
        return true;
      });
    };

    const task = this.outboundQueue.then(async () => {
      if (!pending().length) return;
      let delay = this.lastOutboundFrameTs + interval - Date.now();
      while (delay > 0) {
        await new Promise<void>(resolve => {
          const finish = () => {
            clearTimeout(timer);
            this.cancelDelay = undefined;
            resolve();
          };
          const timer = setTimeout(finish, delay);
          this.cancelDelay = finish;
        });
        if (generation !== this.generation) throw new Error("WebSocket 已断开");
        delay = this.lastOutboundFrameTs + interval - Date.now();
      }
      const batchKeys = pending();
      if (!batchKeys.length) return;
      const reqId = String(this.nextReqId++);
      const args = batchKeys.map(key => {
        const [channel, instId] = this.parseSubscriptionKey(key);
        return instId ? { channel, instId } : { channel };
      });
      socket.send(JSON.stringify({ id: reqId, op, args }));
      const sentAt = Date.now();
      this.lastOutboundFrameTs = sentAt;
      if (generation !== this.generation) throw new Error("WebSocket 已断开");

      const keySeqs = new Map<string, number>();
      for (const key of batchKeys) {
        const nextSeq = (this.channelSeq.get(key) ?? 0) + 1;
        this.channelSeq.set(key, nextSeq);
        keySeqs.set(key, nextSeq);
        if (!subscribing) {
          this.activeChannels.delete(key);
          this.uncertainChannels.delete(key);
          this.staleServerChannels.add(key);
        } else {
          this.staleServerChannels.delete(key);
        }
      }

      const reqTimer = setTimeout(() => {
        if (this.generation !== generation) return;
        const current = this.inFlightRequests.get(reqId);
        if (current !== req) return;
        this.inFlightRequests.delete(reqId);
        const timedOutKeys = [...req.remainingKeys];
        req.remainingKeys.clear();
        logger.warn(`OKX WS 控制回执超时: op=${op} id=${reqId} keys=${timedOutKeys.join(",")}`);
        this.onControlFailure(req, timedOutKeys, "timeout");
      }, this.ackTimeoutMs);
      reqTimer.unref?.();
      const req: OkxInFlightRequest = {
        id: reqId,
        op,
        remainingKeys: new Set(batchKeys),
        keySeqs,
        generation,
        sentAt,
        timer: reqTimer,
      };
      this.inFlightRequests.set(reqId, req);
    });
    this.outboundQueue = task.catch(() => {});
    return task;
  }

  private async sendControlBatches(
    op: "subscribe" | "unsubscribe",
    keys: string[],
    size = 20,
    interval = 350,
  ): Promise<void> {
    const generation = this.generation;
    for (let i = 0; i < keys.length; i += size) {
      await this.sendControlFrame(op, keys.slice(i, i + size), generation, interval);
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

    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("WebSocket 未连接");
    }

    const key = this.getSubscriptionKey(channel, instId);
    this.desiredChannels.add(key);
    if (this.retryState.get(key)?.op === "unsubscribe") {
      this.retryState.delete(key);
    }
    if (callback) {
      if (!this.subscriptions.has(key)) {
        this.subscriptions.set(key, new Set());
      }
      this.subscriptions.get(key)!.add(callback);
    }
    await this.sendControlBatches("subscribe", [key], 20, this.minFrameIntervalMs);
    logger.debug(`发送订阅请求: ${channel} ${instId || ""}`);
  }

  async subscribeBatch(items: Array<{ channel: string; instId?: string }>): Promise<void> {
    if (!items.length) return;
    if (!this.isConnected) {
      await this.connect();
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("WebSocket 未连接");
    }
    const keys: string[] = [];
    for (const item of items) {
      const key = this.getSubscriptionKey(item.channel, item.instId);
      this.desiredChannels.add(key);
      if (this.retryState.get(key)?.op === "unsubscribe") {
        this.retryState.delete(key);
      }
      keys.push(key);
    }
    await this.sendControlBatches("subscribe", keys, 20, Math.max(this.minFrameIntervalMs, 350));
  }

  /**
   * 取消订阅频道
   */
  async unsubscribe(channel: string, instId?: string): Promise<void> {
    const key = this.getSubscriptionKey(channel, instId);
    this.subscriptions.delete(key);
    this.desiredChannels.delete(key);
    if (this.retryState.get(key)?.op === "subscribe") {
      this.retryState.delete(key);
    }
    if (this.isWebSocketConnected()) {
      await this.sendControlBatches("unsubscribe", [key], 20, this.minFrameIntervalMs);
      logger.info(`取消订阅: ${channel} ${instId || ""}`);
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
   * 重新订阅所有频道（包含缓存型订阅与带回调订阅，分批节流发送并等待回执确认）
   */
  private async resubscribeAll(): Promise<void> {
    const allKeys = [...this.getDesiredChannels()];
    if (allKeys.length === 0 || !this.isWebSocketConnected()) return;
    try {
      await this.sendControlBatches("subscribe", allKeys, 20, Math.max(this.minFrameIntervalMs, 350));
    } catch (error) {
      logger.warn("OKX 重新订阅发送失败", error);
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

  getSubscriptionState() {
    return {
      generation: this.generation,
      desired: [...this.getDesiredChannels()].sort(),
      active: [...this.activeChannels].sort(),
      uncertain: [...this.uncertainChannels].sort(),
      inFlight: [...this.inFlightRequests.values()].map(req => ({
        id: req.id,
        op: req.op,
        keys: [...req.remainingKeys],
        generation: req.generation,
        sentAt: req.sentAt,
      })),
      retrying: [...this.retryState.entries()].map(([key, entry]) => ({
        key,
        op: entry.op,
        attempts: entry.attempts,
        nextRetryAt: entry.nextRetryAt,
        generation: entry.generation,
      })),
    };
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
