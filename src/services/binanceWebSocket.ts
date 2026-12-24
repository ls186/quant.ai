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

export interface BinanceWebSocketOptions {
  ackTimeoutMs?: number;
  ackRetryBaseMs?: number;
  ackRetryMaxMs?: number;
  minFrameIntervalMs?: number;
  coalesceWindowMs?: number;
}

interface InFlightControlRequest {
  id: number;
  method: "SUBSCRIBE" | "UNSUBSCRIBE";
  streams: string[];
  streamSeqs: Map<string, number>;
  generation: number;
  sentAt: number;
  timer: NodeJS.Timeout;
}

interface RetryEntry {
  method: "SUBSCRIBE" | "UNSUBSCRIBE";
  attempts: number;
  nextRetryAt: number;
  generation: number;
}

interface TimedOutSubscribeRecord {
  streams: string[];
  streamSeqs: Map<string, number>;
  generation: number;
}

interface Demand {
  ready: boolean;
  committed: boolean;
  pairedMark: boolean;
  current?: () => boolean;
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
  private cancelConnect?: () => void;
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
  private subscriptions: Map<string, Map<SubscriptionCallback | undefined, Demand>> = new Map();
  // 已确认活跃状态（confirmed / active）：仅收到当前连接对应 id 的成功回执后晋升
  private activeStreams: Set<string> = new Set();
  // 订阅请求超时但对端可能已执行的同代不确定状态（取消时必须限速退订清理）
  private uncertainStreams: Set<string> = new Set();
  // 服务端可能已订阅但业务已退订、等待 UNSUBSCRIBE 确认的 stream 集合
  private staleServerStreams: Set<string> = new Set();
  // 在途控制请求（in-flight / pending），按请求 id 追踪
  private inFlightRequests: Map<number, InFlightControlRequest> = new Map();
  // 同代超时 SUBSCRIBE 元数据，用于识别迟到成功回执并触发滞后退订清理
  private timedOutSubscribes: Map<number, TimedOutSubscribeRecord> = new Map();
  // 每个 stream 最近一次已发控制帧的单调操作序号，用于乱序/快速退订重订收敛
  private streamSeq: Map<string, number> = new Map();
  // 失败/超时后的有界退避重试表
  private retryState: Map<string, RetryEntry> = new Map();
  private retryTimer: NodeJS.Timeout | null = null;
  private pendingSubStreams: Set<string> = new Set();
  private pendingSubFlushTimer: NodeJS.Timeout | null = null;
  private pendingSubWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  private outboundQueue: Promise<void> = Promise.resolve();
  private generation = 0;
  private cancelDelay?: () => void;
  private lastOutboundFrameTs = -Infinity;
  private readonly minFrameIntervalMs: number;
  private readonly coalesceWindowMs: number;
  private readonly ackTimeoutMs: number;
  private readonly ackRetryBaseMs: number;
  private readonly ackRetryMaxMs: number;
  private tickerCache: Map<string, any> = new Map();
  private markPriceCache: Map<string, any> = new Map();
  private candleCache: Map<string, CandleCache> = new Map();
  private nextReqId: number = 1; // 中文注释：请求 ID 自增便于排查

  constructor(options: BinanceWebSocketOptions = {}) {
    this.minFrameIntervalMs = Math.max(1, options.minFrameIntervalMs ?? 300);
    this.coalesceWindowMs = Math.max(0, options.coalesceWindowMs ?? 40);
    this.ackTimeoutMs = Math.max(10, options.ackTimeoutMs ?? 5000);
    this.ackRetryBaseMs = Math.max(10, options.ackRetryBaseMs ?? 1000);
    this.ackRetryMaxMs = Math.max(this.ackRetryBaseMs, options.ackRetryMaxMs ?? 30_000);
    logger.info(`Binance WebSocket 客户端初始化: ${this.wsUrl}`);
  }

  getPriceSource() { return publicPriceSource(this.wsUrl); }

  private createSocket() { return new WebSocket(this.wsUrl); }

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
        const socketGeneration = this.generation;
        this.ws = this.createSocket();
        const socket = this.ws;
        const timeout = setTimeout(() => {
          if(this.ws!==socket || socketGeneration !== this.generation) return;
          if (!this.isConnected) {
            this.ws = null;
            try { socket.terminate?.(); } catch {}
            this.isConnecting = false;
            this.pendingConnectPromise = null;
            this.consecutiveFailures += 1;
            reject(new Error("WebSocket 连接超时"));
          }
        }, 10000);
        this.cancelConnect = () => {
          clearTimeout(timeout);
          reject(new Error("WebSocket 已断开"));
        };

        this.ws.on("open", () => {
          clearTimeout(timeout);
          if (this.ws === socket) this.cancelConnect = undefined;
          if(this.ws!==socket || socketGeneration !== this.generation) {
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
          if(this.ws!==socket || socketGeneration !== this.generation) return;
          this.handleMessage(data.toString(), socketGeneration);
        });

        this.ws.on("error", (error: any) => {
          clearTimeout(timeout);
          if (this.ws === socket) this.cancelConnect = undefined;
          if(this.ws!==socket || socketGeneration !== this.generation) return;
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
          clearTimeout(timeout);
          if (this.ws === socket) this.cancelConnect = undefined;
          if(this.ws!==socket || socketGeneration !== this.generation) return;
          const reasonText = (reason && reason.length > 0) ? reason.toString() : "";
          logger.warn(`Binance WebSocket 连接关闭: code=${code}${reasonText ? ` reason=${reasonText}` : ""}`);
          this.isConnected = false;
          this.isConnecting = false;
          this.pendingConnectPromise = null;
          this.stopPing();
          this.ws = null;
          this.resetOutboundState("WebSocket 已断开");
          reject(new Error("WebSocket 已断开"));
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
    this.cancelConnect?.();
    this.cancelConnect = undefined;
    const socket = this.ws;
    this.ws = null;
    try { socket?.close(); } catch (err) { logger.warn("关闭 WebSocket 失败", err); }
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

  private handleMessage(message: string, messageGeneration: number = this.generation): void {
    if (messageGeneration !== this.generation) return;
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
      // 中文注释：SUBSCRIBE/UNSUBSCRIBE 控制回执（成功 { result: null, id } 或错误 { id, error/code/... }）
      if (typeof data?.id === "number" && Number.isSafeInteger(data.id) && data.id > 0) {
        this.handleControlResponse(data, messageGeneration);
        return;
      }
    } catch (error) {
      const snippet = typeof message === "string" ? message.slice(0, 200) : "";
      logger.error("处理 WebSocket 消息失败:", error);
      logger.debug(`原始消息片段: ${snippet}`);
    }
  }

  private handleControlResponse(data: any, messageGeneration: number): void {
    if (messageGeneration !== this.generation) return;
    const reqId = data.id as number;
    if (!Number.isSafeInteger(reqId) || reqId <= 0) return;

    const hasResultNull = Object.prototype.hasOwnProperty.call(data, "result") && data.result === null;
    const hasErrorFields = data.error !== undefined || data.code !== undefined || data.msg !== undefined;
    const isSuccess = hasResultNull && !hasErrorFields;

    const req = this.inFlightRequests.get(reqId);
    if (!req) {
      const timedOut = this.timedOutSubscribes.get(reqId);
      if (timedOut) {
        this.timedOutSubscribes.delete(reqId);
        if (timedOut.generation === this.generation && isSuccess) {
          const desired = this.desiredStreams();
          const lateCleanup: string[] = [];
          for (const stream of timedOut.streams) {
            // 仅当尚未发过更新控制帧（如尚未发/确认退订）且不再期望订阅时，才补发一次限速退订清理
            if (
              !desired.has(stream) &&
              this.streamSeq.get(stream) === timedOut.streamSeqs.get(stream) &&
              !this.hasLatestInFlight(stream, "UNSUBSCRIBE")
            ) {
              this.activeStreams.delete(stream);
              this.uncertainStreams.delete(stream);
              this.staleServerStreams.add(stream);
              lateCleanup.push(stream);
            }
          }
          if (lateCleanup.length > 0 && this.isWebSocketConnected()) {
            this.queueRelease(lateCleanup);
          }
        }
      } else {
        logger.debug(`忽略重复或未知控制回执: id=${reqId}`);
      }
      return;
    }
    clearTimeout(req.timer);
    this.inFlightRequests.delete(reqId);
    if (req.generation !== this.generation) return;

    if (isSuccess) {
      logger.debug(`订阅控制回执确认: method=${req.method} id=${reqId} count=${req.streams.length}`);
      this.onControlAck(req);
    } else {
      logger.warn(
        `订阅控制回执被拒绝: method=${req.method} id=${reqId} detail=${JSON.stringify(data.error ?? { code: data.code, msg: data.msg, result: data.result })}`,
      );
      this.onControlFailure(req, "error");
    }
  }

  private onControlAck(req: InFlightControlRequest): void {
    if (req.generation !== this.generation) return;
    const desired = this.desiredStreams();
    const staleToUnsub: string[] = [];
    const needResub: string[] = [];

    for (const stream of req.streams) {
      if (this.streamSeq.get(stream) !== req.streamSeqs.get(stream)) continue;
      if (req.method === "SUBSCRIBE") {
        if (desired.has(stream)) {
          this.activeStreams.add(stream);
          this.uncertainStreams.delete(stream);
          this.staleServerStreams.delete(stream);
          this.clearRetryState(stream);
        } else {
          this.activeStreams.delete(stream);
          this.uncertainStreams.delete(stream);
          this.staleServerStreams.add(stream);
          staleToUnsub.push(stream);
        }
      } else {
        this.activeStreams.delete(stream);
        this.uncertainStreams.delete(stream);
        this.staleServerStreams.delete(stream);
        this.clearRetryState(stream);
        if (desired.has(stream)) needResub.push(stream);
      }
    }

    if (staleToUnsub.length > 0 && this.isWebSocketConnected()) {
      this.queueRelease(staleToUnsub);
    }
    if (needResub.length > 0 && this.isWebSocketConnected()) {
      void this.sendBatches("SUBSCRIBE", needResub, 20, this.minFrameIntervalMs).catch(err =>
        logger.warn("退订确认后恢复订阅失败", err),
      );
    }
  }

  private onControlFailure(req: InFlightControlRequest, reason: "error" | "timeout"): void {
    if (req.generation !== this.generation) return;
    const desired = this.desiredStreams();
    const unsubCleanup: string[] = [];

    if (req.method === "SUBSCRIBE" && reason === "timeout") {
      if (this.timedOutSubscribes.size >= 512) {
        const oldestKey = this.timedOutSubscribes.keys().next().value;
        if (oldestKey !== undefined) this.timedOutSubscribes.delete(oldestKey);
      }
      this.timedOutSubscribes.set(req.id, {
        streams: [...req.streams],
        streamSeqs: new Map(req.streamSeqs),
        generation: req.generation,
      });
    }

    for (const stream of req.streams) {
      if (this.streamSeq.get(stream) !== req.streamSeqs.get(stream)) continue;
      if (req.method === "SUBSCRIBE") {
        this.activeStreams.delete(stream);
        if (reason === "timeout") {
          // 超时不得假定对端未执行，保留同代不确定态以便后续取消时限速退订清理
          this.uncertainStreams.add(stream);
        }
        if (desired.has(stream)) {
          this.scheduleStreamRetry(stream, "SUBSCRIBE", req.generation, reason);
        } else {
          this.clearRetryState(stream);
          if (this.uncertainStreams.has(stream)) {
            this.staleServerStreams.add(stream);
            unsubCleanup.push(stream);
          }
        }
      } else {
        if (!desired.has(stream)) {
          this.staleServerStreams.add(stream);
          this.scheduleStreamRetry(stream, "UNSUBSCRIBE", req.generation, reason);
        } else {
          this.staleServerStreams.delete(stream);
          this.clearRetryState(stream);
        }
      }
    }

    if (unsubCleanup.length > 0 && this.isWebSocketConnected()) {
      this.queueRelease(unsubCleanup);
    }
  }

  private clearRetryState(stream: string): void {
    this.retryState.delete(stream);
  }

  private scheduleStreamRetry(
    stream: string,
    method: "SUBSCRIBE" | "UNSUBSCRIBE",
    generation: number,
    reason: "error" | "timeout",
  ): void {
    if (generation !== this.generation || !this.isWebSocketConnected()) return;
    const existing = this.retryState.get(stream);
    const prevAttempts = existing && existing.generation === generation && existing.method === method
      ? existing.attempts
      : 0;
    const delay = Math.min(this.ackRetryBaseMs * Math.pow(2, prevAttempts), this.ackRetryMaxMs);
    const nextRetryAt = Date.now() + delay;
    this.retryState.set(stream, {
      method,
      attempts: prevAttempts + 1,
      nextRetryAt,
      generation,
    });
    logger.debug(
      `安排 WS 控制重试: stream=${stream} method=${method} reason=${reason} attempt=${prevAttempts + 1} delayMs=${delay}`,
    );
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
    const delay = Math.max(0, earliest - Date.now());
    this.retryTimer = setTimeout(() => {
      this.flushRetryQueue(generation);
    }, delay);
    this.retryTimer.unref?.();
  }

  private flushRetryQueue(expectedGeneration: number): void {
    this.retryTimer = null;
    if (expectedGeneration !== this.generation || !this.isWebSocketConnected()) return;
    const now = Date.now();
    const desired = this.desiredStreams();
    const dueSub: Array<{ stream: string; dueAt: number }> = [];
    const dueUnsub: Array<{ stream: string; dueAt: number }> = [];

    for (const [stream, entry] of this.retryState) {
      if (entry.generation !== expectedGeneration) {
        this.retryState.delete(stream);
        continue;
      }
      if (entry.method === "SUBSCRIBE" && !desired.has(stream)) {
        this.retryState.delete(stream);
        continue;
      }
      if (entry.method === "UNSUBSCRIBE" && desired.has(stream)) {
        this.retryState.delete(stream);
        continue;
      }
      if (entry.nextRetryAt <= now) {
        const dueAt = entry.nextRetryAt;
        // 标记为正在重发，保留 attempts 计数以便持续失败时指数退避递增
        entry.nextRetryAt = Infinity;
        if (entry.method === "SUBSCRIBE") dueSub.push({ stream, dueAt });
        else dueUnsub.push({ stream, dueAt });
      }
    }

    this.armRetryTimer();

    const byOrder = (a: { stream: string; dueAt: number }, b: { stream: string; dueAt: number }) =>
      a.dueAt - b.dueAt || a.stream.localeCompare(b.stream);
    const toSub = dueSub.sort(byOrder).map(item => item.stream);
    const toUnsub = dueUnsub.sort(byOrder).map(item => item.stream);

    if (toSub.length > 0) {
      void this.sendBatches("SUBSCRIBE", toSub, 20, this.minFrameIntervalMs).catch(err =>
        logger.warn("退避重订阅发送失败", err),
      );
    }
    if (toUnsub.length > 0) {
      void this.sendBatches("UNSUBSCRIBE", toUnsub, 20, this.minFrameIntervalMs).catch(err =>
        logger.warn("退避退订发送失败", err),
      );
    }
  }

  private hasLatestInFlight(stream: string, method: "SUBSCRIBE" | "UNSUBSCRIBE"): boolean {
    const latestSeq = this.streamSeq.get(stream);
    if (latestSeq === undefined) return false;
    for (const req of this.inFlightRequests.values()) {
      if (req.generation !== this.generation || req.method !== method) continue;
      if (req.streamSeqs.get(stream) === latestSeq) return true;
    }
    return false;
  }

  private isInBackoffCooldown(stream: string, method: "SUBSCRIBE" | "UNSUBSCRIBE"): boolean {
    const entry = this.retryState.get(stream);
    if (!entry || entry.generation !== this.generation || entry.method !== method) return false;
    return Number.isFinite(entry.nextRetryAt) && entry.nextRetryAt > Date.now();
  }

  private emitToSubscribers(key: string, payload: any): void {
    const set = this.subscriptions.get(key);
    if (!set) return;
    set.forEach((demand, cb) => {
      if (!cb || !demand.ready || demand.current?.() === false) return;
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
    this.generation++;
    this.cancelDelay?.();
    this.outboundQueue = Promise.resolve();
    this.activeStreams.clear();
    this.uncertainStreams.clear();
    this.staleServerStreams.clear();
    for (const req of this.inFlightRequests.values()) {
      clearTimeout(req.timer);
    }
    this.inFlightRequests.clear();
    this.timedOutSubscribes.clear();
    this.streamSeq.clear();
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.retryState.clear();
    // Rejecting unfinished requests must also withdraw them before a new open.
    for (const [key, owners] of this.subscriptions) {
      for (const [owner, demand] of owners) {
        if (!demand.committed) owners.delete(owner);
      }
      if (!owners.size) this.subscriptions.delete(key);
    }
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

  // Scanner batches pair a callback-free mark stream with each ticker owner.
  // Standalone subscriptions (including cache readers) have their own undefined owner.
  private desiredStreams(): Set<string> {
    const streams = new Set<string>();
    for (const [key, owners] of this.subscriptions) {
      const [channel, symbol] = this.parseKey(key);
      if (!symbol) continue;
      for (const [owner, demand] of owners) {
        if (demand.current?.() === false) {
          owners.delete(owner);
          continue;
        }
        if (!demand.ready) continue;
        streams.add(this.channelToStream(channel, symbol));
        if (demand.pairedMark) streams.add(this.channelToStream("markPrice", symbol));
      }
      if (!owners.size) this.subscriptions.delete(key);
    }
    return streams;
  }

  private sendControlFrame(
    method: "SUBSCRIBE" | "UNSUBSCRIBE",
    streams: string[],
    generation: number,
    interval = this.minFrameIntervalMs,
  ): Promise<void> {
    const socket = this.ws;
    if (!socket) return Promise.reject(new Error("WebSocket 已断开"));
    const requested = [...new Set(streams)];
    const subscribing = method === "SUBSCRIBE";
    const pending = () => {
      if (generation !== this.generation || socket !== this.ws || socket.readyState !== WebSocket.OPEN) {
        throw new Error("WebSocket 已断开");
      }
      const desired = this.desiredStreams();
      return requested.filter(s => {
        if (subscribing) {
          if (!desired.has(s)) return false;
          if (this.activeStreams.has(s)) return false;
          if (this.hasLatestInFlight(s, "SUBSCRIBE")) return false;
          if (this.isInBackoffCooldown(s, "SUBSCRIBE")) return false;
          return true;
        }
        if (desired.has(s)) return false;
        const needsUnsub =
          this.activeStreams.has(s) ||
          this.hasLatestInFlight(s, "SUBSCRIBE") ||
          this.staleServerStreams.has(s) ||
          this.uncertainStreams.has(s);
        if (!needsUnsub) return false;
        if (this.hasLatestInFlight(s, "UNSUBSCRIBE")) return false;
        if (this.isInBackoffCooldown(s, "UNSUBSCRIBE")) return false;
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
      const params = pending();
      if (!params.length) return;
      const reqId = this.nextReqId++;
      socket.send(JSON.stringify({ method, params, id: reqId }));
      const sentAt = Date.now();
      this.lastOutboundFrameTs = sentAt;
      if (generation !== this.generation) throw new Error("WebSocket 已断开");
      const streamSeqs = new Map<string, number>();
      for (const stream of params) {
        const nextSeq = (this.streamSeq.get(stream) ?? 0) + 1;
        this.streamSeq.set(stream, nextSeq);
        streamSeqs.set(stream, nextSeq);
        if (!subscribing) {
          // 发出 UNSUBSCRIBE 后立即撤出已确认态与不确定态，并标记等待服务端退订确认
          this.activeStreams.delete(stream);
          this.uncertainStreams.delete(stream);
          this.staleServerStreams.add(stream);
        } else {
          // 新一轮 SUBSCRIBE 覆盖可能残留的旧退订等待标记
          this.staleServerStreams.delete(stream);
        }
      }
      const reqTimer = setTimeout(() => {
        if (this.generation !== generation) return;
        const current = this.inFlightRequests.get(reqId);
        if (current !== req) return;
        this.inFlightRequests.delete(reqId);
        logger.warn(
          `WS 控制请求回执超时: method=${method} id=${reqId} timeoutMs=${this.ackTimeoutMs} streams=${params.join(",")}`,
        );
        this.onControlFailure(req, "timeout");
      }, this.ackTimeoutMs);
      reqTimer.unref?.();
      const req: InFlightControlRequest = {
        id: reqId,
        method,
        streams: params,
        streamSeqs,
        generation,
        sentAt,
        timer: reqTimer,
      };
      this.inFlightRequests.set(reqId, req);
    });
    this.outboundQueue = task.catch(() => {});
    return task;
  }

  private async sendBatches(method: "SUBSCRIBE" | "UNSUBSCRIBE", streams: string[], size = 20, interval = 350) {
    const generation = this.generation;
    for (let i = 0; i < streams.length; i += size) {
      await this.sendControlFrame(method, streams.slice(i, i + size), generation, interval);
    }
  }

  private enqueueSingleSubscribe(stream: string): Promise<void> {
    if (this.activeStreams.has(stream) || this.hasLatestInFlight(stream, "SUBSCRIBE")) {
      return Promise.resolve();
    }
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
      await this.sendBatches("SUBSCRIBE", streams, 20, this.minFrameIntervalMs);
      waiters.forEach((w) => w.resolve());
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      waiters.forEach((w) => w.reject(err));
    }
  }

  async subscribeBatch(
    items: Array<{ channel: string; symbol: string; callback?: SubscriptionCallback }>,
    options: { batchSize?: number; batchDelayMs?: number; current?: () => boolean } = {},
  ): Promise<void> {
    await this.register(items, options, false);
  }

  async subscribe(channel: string, symbol: string, callback?: SubscriptionCallback): Promise<void> {
    await this.register([{ channel, symbol, callback }], {}, true);
  }

  private async register(
    items: Array<{ channel: string; symbol: string; callback?: SubscriptionCallback }>,
    options: { batchSize?: number; batchDelayMs?: number; current?: () => boolean },
    single: boolean,
  ) {
    if (!items.length || options.current?.() === false) return;
    const generation = this.generation;
    const marks = new Set(items.filter(i => i.channel === "markPrice" && !i.callback).map(i => i.symbol));
    const paired = new Set(items.filter(i => i.channel === "ticker" && i.callback && marks.has(i.symbol)).map(i => i.symbol));
    const streams = new Set<string>();
    const added: Array<{ key: string; owner?: SubscriptionCallback; demand: Demand }> = [];
    // Register the entire request before any await so releases also cancel later slices.
    for (const { channel, symbol, callback } of items) {
      streams.add(this.channelToStream(channel, symbol));
      if (channel === "markPrice" && !callback && paired.has(symbol)) continue;
      const key = this.key(channel, symbol);
      let owners = this.subscriptions.get(key);
      if (!owners) this.subscriptions.set(key, owners = new Map());
      const pairedMark = channel === "ticker" && !!callback && paired.has(symbol);
      const existing = owners.get(callback);
      if (existing?.ready && existing.current?.() !== false) {
        existing.pairedMark ||= pairedMark;
        continue;
      }
      const demand = { ready: this.isConnected, committed: false, pairedMark, current: options.current };
      owners.set(callback, demand);
      added.push({ key, owner: callback, demand });
    }
    try {
      if (!this.isConnected) await this.connect();
      if (generation !== this.generation || !this.isWebSocketConnected()) throw new Error("WebSocket 未连接");
      for (const { demand } of added) demand.ready = true;
      for (const s of streams) {
        if (this.retryState.get(s)?.method === "UNSUBSCRIBE") {
          this.retryState.delete(s);
        }
      }
      if (single) await this.enqueueSingleSubscribe([...streams][0]);
      else await this.sendBatches("SUBSCRIBE", [...streams],
        Math.max(1, Math.min(20, Math.floor(options.batchSize ?? 20))),
        Math.max(this.minFrameIntervalMs, options.batchDelayMs ?? 350));
    } catch (error) {
      if (generation !== this.generation) throw error;
      for (const { key, owner, demand } of added) {
        const owners = this.subscriptions.get(key);
        if (owners?.get(owner) !== demand) continue;
        owners.delete(owner);
        if (!owners.size) this.subscriptions.delete(key);
      }
      this.queueRelease([...streams]);
      throw error;
    }
    for (const { demand } of added) demand.committed = true;
    if (options.current?.() === false) this.queueRelease([...streams]);
  }

  releaseTickerCallbacks(callbacks: ReadonlyMap<string, SubscriptionCallback>, closeWhenIdle = false) {
    const streams: string[] = [];
    for (const [symbol, callback] of callbacks) {
      this.removeSubscriber(this.key("ticker", symbol), callback);
      const tickerStream = this.channelToStream("ticker", symbol);
      const markStream = this.channelToStream("markPrice", symbol);
      streams.push(tickerStream, markStream);
    }
    const desired = this.desiredStreams();
    for (const s of streams) {
      if (!desired.has(s) && this.retryState.get(s)?.method === "SUBSCRIBE") {
        this.retryState.delete(s);
      }
    }
    if (closeWhenIdle && !this.subscriptions.size) return this.disconnect();
    this.queueRelease(streams);
  }

  private queueRelease(streams: string[]) {
    if (this.isWebSocketConnected()) {
      void this.sendBatches("UNSUBSCRIBE", streams).catch(err => logger.warn("取消订阅失败", err));
    }
  }

  async unsubscribe(channel: string, symbol: string): Promise<void> {
    const streams = [this.channelToStream(channel, symbol)];
    this.subscriptions.delete(this.key(channel, symbol));
    if (channel === "ticker") streams.push(this.channelToStream("markPrice", symbol));
    if (channel === "markPrice") {
      this.subscriptions.get(this.key("ticker", symbol))?.forEach(d => d.pairedMark = false);
    }
    const desired = this.desiredStreams();
    for (const s of streams) {
      if (!desired.has(s) && this.retryState.get(s)?.method === "SUBSCRIBE") {
        this.retryState.delete(s);
      }
    }
    if (this.isWebSocketConnected()) await this.sendBatches("UNSUBSCRIBE", streams, 20, this.minFrameIntervalMs);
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
    try {
      await this.sendBatches("SUBSCRIBE", [...this.desiredStreams()]);
    } catch (error) {
      logger.warn("重新订阅发送失败", error);
    }
  }

  isWebSocketConnected(): boolean {
    return this.isConnected && this.ws?.readyState === WebSocket.OPEN;
  }

  isWebSocketDisabled(): boolean {
    return this.wsDisabledUntil !== null && Date.now() < this.wsDisabledUntil;
  }

  getSubscriptionState() {
    return {
      generation: this.generation,
      desired: [...this.desiredStreams()].sort(),
      active: [...this.activeStreams].sort(),
      uncertain: [...this.uncertainStreams].sort(),
      inFlight: [...this.inFlightRequests.values()].map(req => ({
        id: req.id,
        method: req.method,
        streams: [...req.streams],
        generation: req.generation,
        sentAt: req.sentAt,
      })),
      retrying: [...this.retryState.entries()].map(([stream, entry]) => ({
        stream,
        method: entry.method,
        attempts: entry.attempts,
        nextRetryAt: entry.nextRetryAt,
        generation: entry.generation,
      })),
    };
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
