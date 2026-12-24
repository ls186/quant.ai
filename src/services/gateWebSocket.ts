import WebSocket from "ws";
import { createLogger } from "../utils/loggerUtils";
import { gatePublicWsUrl } from "./gateEndpointConfig";

const logger = createLogger({
  name: "gate-websocket",
  level: "info",
});

type SubscriptionCallback = (data: any) => void;

export interface GateWebSocketOptions {
  ackTimeoutMs?: number;
  ackRetryBaseMs?: number;
  ackRetryMaxMs?: number;
  minFrameIntervalMs?: number;
}

interface GateInFlightRequest {
  id: number;
  event: "subscribe" | "unsubscribe";
  channel: string;
  keys: string[];
  keySeqs: Map<string, number>;
  generation: number;
  sentAt: number;
  timer: NodeJS.Timeout;
}

interface GateRetryEntry {
  event: "subscribe" | "unsubscribe";
  channel: string;
  attempts: number;
  nextRetryAt: number;
  generation: number;
}

interface GateTimedOutSubscribeRecord {
  channel: string;
  keys: string[];
  keySeqs: Map<string, number>;
  generation: number;
}

export class GateWebSocketClient {
  private ws: WebSocket | null = null;
  private readonly wsUrl: string;
  private readonly isTestnet: boolean;
  private subscriptions: Map<string, Set<SubscriptionCallback>> = new Map();
  // 业务期望订阅的频道集合
  private desiredChannels: Map<string, { channel: string; contract: string }> = new Map();
  // 已确认活跃频道集合（仅收到当前连接成功回执后加入）
  private activeChannels: Map<string, { channel: string; payload: string[] }> = new Map();
  // 订阅请求超时但对端可能已执行的同代不确定状态（取消时必须限速退订清理）
  private uncertainChannels: Map<string, { channel: string; contract: string }> = new Map();
  // 服务端可能已订阅但业务已退订、等待退订确认的频道
  private staleServerChannels: Map<string, { channel: string; contract: string }> = new Map();
  // 在途控制请求（按 id 追踪）
  private inFlightRequests: Map<number, GateInFlightRequest> = new Map();
  // 同代超时 subscribe 元数据，用于识别迟到成功回执并触发滞后退订清理
  private timedOutSubscribes: Map<number, GateTimedOutSubscribeRecord> = new Map();
  private channelSeq: Map<string, number> = new Map();
  private retryState: Map<string, GateRetryEntry> = new Map();
  private retryTimer: NodeJS.Timeout | null = null;
  private outboundQueue: Promise<void> = Promise.resolve();
  private generation = 0;
  private cancelDelay?: () => void;
  private cancelConnect?: () => void;
  private lastOutboundFrameTs = -Infinity;
  private nextReqId = 1;
  private readonly minFrameIntervalMs: number;
  private readonly ackTimeoutMs: number;
  private readonly ackRetryBaseMs: number;
  private readonly ackRetryMaxMs: number;
  private isConnected = false;
  private isConnecting = false;
  private pendingConnectPromise: Promise<void> | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private pongTimer: NodeJS.Timeout | null = null;
  private shouldReconnect = true;
  private consecutiveFailures = 0;
  private consecutiveDataTimeouts = 0;
  private wsDisabledUntil: number | null = null;
  private readonly pingIntervalMs = 20_000;
  private readonly pongTimeoutMs = 10_000;
  private readonly disableAfterFailures = 5;
  private readonly disableCooldownMs = 10 * 60 * 1000;

  private tickerCache: Map<string, any> = new Map();

  constructor(useTestnet = process.env.GATE_USE_TESTNET === "true", options: GateWebSocketOptions = {}) {
    this.isTestnet = useTestnet;
    this.wsUrl = gatePublicWsUrl(useTestnet);
    this.minFrameIntervalMs = Math.max(1, options.minFrameIntervalMs ?? 300);
    this.ackTimeoutMs = Math.max(10, options.ackTimeoutMs ?? 5000);
    this.ackRetryBaseMs = Math.max(10, options.ackRetryBaseMs ?? 1000);
    this.ackRetryMaxMs = Math.max(this.ackRetryBaseMs, options.ackRetryMaxMs ?? 30_000);
    logger.info(`Gate WebSocket 客户端初始化: ${this.wsUrl}`);
  }

  private createSocket() {
    return new WebSocket(this.wsUrl);
  }

  public getWsUrl(): string {
    return this.wsUrl;
  }

  public isWebSocketConnected(): boolean {
    return this.isConnected && this.ws?.readyState === WebSocket.OPEN;
  }

  public isWebSocketDisabled(): boolean {
    return this.wsDisabledUntil !== null && Date.now() < this.wsDisabledUntil;
  }

  async connect(): Promise<void> {
    if (this.isWebSocketConnected()) return;
    if (this.wsDisabledUntil && Date.now() < this.wsDisabledUntil) {
      const remain = Math.ceil((this.wsDisabledUntil - Date.now()) / 1000);
      throw new Error(`Gate WS 暂时禁用，剩余 ${remain}s`);
    }
    if (this.isConnecting && this.pendingConnectPromise) return this.pendingConnectPromise;

    this.shouldReconnect = true;
    this.isConnecting = true;
    this.pendingConnectPromise = new Promise((resolve, reject) => {
      try {
        const socketGeneration = this.generation;
        const ws = this.createSocket();
        this.ws = ws;
        const connectTimeout = setTimeout(() => {
          if (this.ws !== ws || socketGeneration !== this.generation) return;
          if (!this.isConnected) {
            this.isConnecting = false;
            this.pendingConnectPromise = null;
            this.consecutiveFailures++;
            try { ws.terminate?.(); } catch {}
            if (this.ws === ws) this.ws = null;
            reject(new Error("Gate WebSocket 连接超时"));
          }
        }, 10_000);
        this.cancelConnect = () => {
          clearTimeout(connectTimeout);
          reject(new Error("Gate WebSocket 已断开"));
        };

        ws.on("open", () => {
          clearTimeout(connectTimeout);
          if (this.ws === ws) this.cancelConnect = undefined;
          if (this.ws !== ws || socketGeneration !== this.generation) {
            try { ws.terminate?.(); } catch {}
            return reject(new Error("Gate WebSocket superseded"));
          }
          this.isConnected = true;
          this.isConnecting = false;
          this.pendingConnectPromise = null;
          this.consecutiveFailures = 0;
          this.startPing();
          void this.resubscribeAll();
          logger.info("Gate 公共 WebSocket 连接成功");
          resolve();
        });

        ws.on("message", (buf: WebSocket.Data) => {
          if (this.ws !== ws || socketGeneration !== this.generation) return;
          this.handleMessage(buf.toString(), socketGeneration);
        });

        ws.on("error", (err) => {
          clearTimeout(connectTimeout);
          if (this.ws === ws) this.cancelConnect = undefined;
          if (this.ws !== ws || socketGeneration !== this.generation) return;
          logger.error("Gate 公共 WebSocket 错误:", err);
          this.consecutiveFailures++;
          if (this.consecutiveFailures >= this.disableAfterFailures && this.shouldReconnect) {
            this.wsDisabledUntil = Date.now() + this.disableCooldownMs;
            this.shouldReconnect = false;
            setTimeout(() => {
              this.shouldReconnect = true;
              this.wsDisabledUntil = null;
              this.consecutiveFailures = 0;
            }, this.disableCooldownMs);
          }
          this.isConnecting = false;
          this.pendingConnectPromise = null;
          reject(err);
        });

        ws.on("close", () => {
          clearTimeout(connectTimeout);
          if (this.ws === ws) this.cancelConnect = undefined;
          if (this.ws !== ws || socketGeneration !== this.generation) return;
          this.isConnected = false;
          this.isConnecting = false;
          this.pendingConnectPromise = null;
          this.stopPing();
          this.ws = null;
          this.resetOutboundState();
          reject(new Error("Gate WebSocket 已断开"));
          if (this.shouldReconnect) this.scheduleReconnect();
        });
      } catch (err) {
        this.isConnecting = false;
        this.pendingConnectPromise = null;
        this.consecutiveFailures++;
        reject(err);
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
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      try { socket.close(); } catch {}
    }
    this.isConnected = false;
    this.isConnecting = false;
    this.pendingConnectPromise = null;
    this.resetOutboundState();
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

  private handleMessage(raw: string, messageGeneration: number = this.generation): void {
    if (messageGeneration !== this.generation) return;
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.channel === "futures.pong") {
      if (this.pongTimer) { clearTimeout(this.pongTimer); this.pongTimer = null; }
      return;
    }
    if (msg.event === "subscribe" || msg.event === "unsubscribe" || msg.error) {
      this.handleControlResponse(msg, messageGeneration);
      return;
    }
    if (msg.event !== "update" || !msg.result) return;
    const channel = String(msg.channel || "");
    const items = Array.isArray(msg.result) ? msg.result : [msg.result];
    if (channel === "futures.tickers") {
      this.consecutiveDataTimeouts = 0;
      for (const item of items) {
        const contract = String(item?.contract || "");
        if (!contract) continue;
        this.tickerCache.set(contract, { ...item, updateTime: Date.now() });
        const key = `${channel}:${contract}`;
        this.subscriptions.get(key)?.forEach((cb) => {
          try { cb(item); } catch {}
        });
      }
    }
  }

  private isValidMatchingPayload(payload: unknown, channel: string, expectedKeys: string[]): boolean {
    if (!Array.isArray(payload)) return false;
    const expectedContracts = new Set(expectedKeys.map(k => k.slice(channel.length + 1)));
    if (payload.length !== expectedContracts.size) return false;
    const seen = new Set<string>();
    for (const item of payload) {
      if (typeof item !== "string" || item.trim() === "" || item !== item.trim()) return false;
      if (!expectedContracts.has(item)) return false;
      if (seen.has(item)) return false;
      seen.add(item);
    }
    return seen.size === expectedContracts.size;
  }

  private handleControlResponse(msg: any, messageGeneration: number): void {
    if (messageGeneration !== this.generation) return;
    // 严格要求合法正安全整数 id 精确匹配，严禁无 id 或非法 id 模糊匹配
    const reqId = typeof msg.id === "number" && Number.isSafeInteger(msg.id) && msg.id > 0 ? msg.id : null;
    if (reqId === null) {
      if (msg.error !== undefined && msg.error !== null) logger.warn("Gate 公共 WS 返回无 id 或非法 id 错误:", msg.error);
      else logger.warn("Gate 公共 WS 拒绝无 id 或非法 id 控制回执:", { channel: msg.channel, event: msg.event, id: msg.id });
      return;
    }

    const respEvent: "subscribe" | "unsubscribe" | null =
      msg.event === "subscribe" ? "subscribe" : msg.event === "unsubscribe" ? "unsubscribe" : null;
    const respChannel =
      typeof msg.channel === "string" && msg.channel.trim() !== "" && msg.channel === msg.channel.trim()
        ? msg.channel
        : null;
    const hasError = msg.error !== undefined && msg.error !== null;
    const isValidSuccessResult =
      !hasError &&
      msg.result !== null &&
      typeof msg.result === "object" &&
      !Array.isArray(msg.result) &&
      msg.result.status === "success";
    const hasPayloadField = Object.prototype.hasOwnProperty.call(msg, "payload") && msg.payload !== undefined;

    const req = this.inFlightRequests.get(reqId);
    if (!req) {
      const timedOut = this.timedOutSubscribes.get(reqId);
      if (timedOut) {
        if (
          timedOut.generation === this.generation &&
          respEvent === "subscribe" &&
          respChannel === timedOut.channel &&
          isValidSuccessResult &&
          (!hasPayloadField || this.isValidMatchingPayload(msg.payload, timedOut.channel, timedOut.keys))
        ) {
          this.timedOutSubscribes.delete(reqId);
          const lateCleanup: string[] = [];
          for (const key of timedOut.keys) {
            // 仅当尚未发过更新控制帧（例如尚未发/确认退订）且不再期望订阅时，才补发一次限速退订清理
            if (
              !this.desiredChannels.has(key) &&
              this.channelSeq.get(key) === timedOut.keySeqs.get(key) &&
              !this.hasLatestInFlight(key, "unsubscribe")
            ) {
              const contract = key.slice(timedOut.channel.length + 1);
              this.activeChannels.delete(key);
              this.uncertainChannels.delete(key);
              this.staleServerChannels.set(key, { channel: timedOut.channel, contract });
              lateCleanup.push(contract);
            }
          }
          if (lateCleanup.length > 0 && this.isWebSocketConnected()) {
            void this.sendControlBatches(timedOut.channel, "unsubscribe", lateCleanup, 20, this.minFrameIntervalMs).catch(err =>
              logger.warn("Gate 迟到回执清理多余订阅失败", err),
            );
          }
        }
      } else {
        logger.debug(`Gate 忽略重复或未知控制回执: id=${reqId}`);
      }
      return;
    }

    if (req.generation !== this.generation) {
      clearTimeout(req.timer);
      this.inFlightRequests.delete(req.id);
      return;
    }

    // 严格校验操作 event 与频道 channel 精确匹配：反向操作或错频道一律拒收，不确认也不消费在途请求
    if (respEvent !== req.event) {
      logger.warn(`Gate 拒绝不匹配或反向操作回执: reqEvent=${req.event} respEvent=${String(msg.event)} id=${req.id}`);
      return;
    }
    if (respChannel !== req.channel) {
      logger.warn(`Gate 拒绝错频道回执: reqChannel=${req.channel} respChannel=${String(msg.channel)} id=${req.id}`);
      return;
    }
    // 严格校验 payload：若携带 payload 字段，必须为无重复且与目标唯一集合双向相等的字符串数组；异常类型/重复/缺项/多余项一律拒收不消费在途请求
    if (hasPayloadField && !this.isValidMatchingPayload(msg.payload, req.channel, req.keys)) {
      logger.warn(`Gate 拒绝异常或目标不匹配 payload 回执: id=${req.id} channel=${req.channel}`);
      return;
    }

    clearTimeout(req.timer);
    this.inFlightRequests.delete(req.id);

    if (isValidSuccessResult) {
      logger.debug(`Gate 控制回执确认: event=${req.event} id=${req.id} count=${req.keys.length}`);
      this.onControlAck(req);
    } else {
      logger.warn(`Gate 公共 WS 控制回执被拒绝或结果无效: event=${req.event} id=${req.id}`, msg.error ?? msg.result);
      this.onControlFailure(req, "error");
    }
  }

  private onControlAck(req: GateInFlightRequest): void {
    if (req.generation !== this.generation) return;
    const staleToUnsub: string[] = [];
    const needResub: string[] = [];

    for (const key of req.keys) {
      if (this.channelSeq.get(key) !== req.keySeqs.get(key)) continue;
      const contract = key.slice(req.channel.length + 1);
      if (req.event === "subscribe") {
        if (this.desiredChannels.has(key)) {
          this.activeChannels.set(key, { channel: req.channel, payload: [contract] });
          this.uncertainChannels.delete(key);
          this.staleServerChannels.delete(key);
          this.retryState.delete(key);
        } else {
          this.activeChannels.delete(key);
          this.uncertainChannels.delete(key);
          this.staleServerChannels.set(key, { channel: req.channel, contract });
          staleToUnsub.push(contract);
        }
      } else {
        this.activeChannels.delete(key);
        this.uncertainChannels.delete(key);
        this.staleServerChannels.delete(key);
        this.retryState.delete(key);
        if (this.desiredChannels.has(key)) needResub.push(contract);
      }
    }

    if (staleToUnsub.length > 0 && this.isWebSocketConnected()) {
      void this.sendControlBatches(req.channel, "unsubscribe", staleToUnsub, 20, this.minFrameIntervalMs).catch(err =>
        logger.warn("Gate 清理多余订阅失败", err),
      );
    }
    if (needResub.length > 0 && this.isWebSocketConnected()) {
      void this.sendControlBatches(req.channel, "subscribe", needResub, 20, this.minFrameIntervalMs).catch(err =>
        logger.warn("Gate 退订确认后恢复订阅失败", err),
      );
    }
  }

  private onControlFailure(req: GateInFlightRequest, reason: "error" | "timeout"): void {
    if (req.generation !== this.generation) return;
    const unsubCleanup: string[] = [];

    if (req.event === "subscribe" && reason === "timeout") {
      if (this.timedOutSubscribes.size >= 512) {
        const oldestKey = this.timedOutSubscribes.keys().next().value;
        if (oldestKey !== undefined) this.timedOutSubscribes.delete(oldestKey);
      }
      this.timedOutSubscribes.set(req.id, {
        channel: req.channel,
        keys: [...req.keys],
        keySeqs: new Map(req.keySeqs),
        generation: req.generation,
      });
    }

    for (const key of req.keys) {
      if (this.channelSeq.get(key) !== req.keySeqs.get(key)) continue;
      const contract = key.slice(req.channel.length + 1);
      if (req.event === "subscribe") {
        this.activeChannels.delete(key);
        if (reason === "timeout") {
          this.uncertainChannels.set(key, { channel: req.channel, contract });
        }
        if (this.desiredChannels.has(key)) {
          this.scheduleChannelRetry(key, req.channel, "subscribe", req.generation, reason);
        } else {
          this.retryState.delete(key);
          if (this.uncertainChannels.has(key)) {
            this.staleServerChannels.set(key, { channel: req.channel, contract });
            unsubCleanup.push(contract);
          }
        }
      } else {
        if (!this.desiredChannels.has(key)) {
          this.staleServerChannels.set(key, { channel: req.channel, contract });
          this.scheduleChannelRetry(key, req.channel, "unsubscribe", req.generation, reason);
        } else {
          this.staleServerChannels.delete(key);
          this.retryState.delete(key);
        }
      }
    }

    if (unsubCleanup.length > 0 && this.isWebSocketConnected()) {
      void this.sendControlBatches(req.channel, "unsubscribe", unsubCleanup, 20, this.minFrameIntervalMs).catch(err =>
        logger.warn("Gate 超时后清理多余订阅失败", err),
      );
    }
  }

  private scheduleChannelRetry(
    key: string,
    channel: string,
    event: "subscribe" | "unsubscribe",
    generation: number,
    reason: "error" | "timeout",
  ): void {
    if (generation !== this.generation || !this.isWebSocketConnected()) return;
    const existing = this.retryState.get(key);
    const prevAttempts = existing && existing.generation === generation && existing.event === event
      ? existing.attempts
      : 0;
    const delay = Math.min(this.ackRetryBaseMs * Math.pow(2, prevAttempts), this.ackRetryMaxMs);
    this.retryState.set(key, {
      event,
      channel,
      attempts: prevAttempts + 1,
      nextRetryAt: Date.now() + delay,
      generation,
    });
    logger.debug(`安排 Gate WS 控制重试: key=${key} event=${event} reason=${reason} attempt=${prevAttempts + 1} delayMs=${delay}`);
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
    const dueSub = new Map<string, Array<{ contract: string; dueAt: number }>>();
    const dueUnsub = new Map<string, Array<{ contract: string; dueAt: number }>>();

    for (const [key, entry] of this.retryState) {
      if (entry.generation !== expectedGeneration) {
        this.retryState.delete(key);
        continue;
      }
      if (entry.event === "subscribe" && !this.desiredChannels.has(key)) {
        this.retryState.delete(key);
        continue;
      }
      if (entry.event === "unsubscribe" && this.desiredChannels.has(key)) {
        this.retryState.delete(key);
        continue;
      }
      if (entry.nextRetryAt <= now) {
        const dueAt = entry.nextRetryAt;
        entry.nextRetryAt = Infinity;
        const contract = key.slice(entry.channel.length + 1);
        const target = entry.event === "subscribe" ? dueSub : dueUnsub;
        const list = target.get(entry.channel) ?? [];
        list.push({ contract, dueAt });
        target.set(entry.channel, list);
      }
    }

    this.armRetryTimer();

    const byOrder = (a: { contract: string; dueAt: number }, b: { contract: string; dueAt: number }) =>
      a.dueAt - b.dueAt || a.contract.localeCompare(b.contract);

    for (const [channel, items] of dueSub) {
      const contracts = items.sort(byOrder).map(item => item.contract);
      void this.sendControlBatches(channel, "subscribe", contracts, 20, this.minFrameIntervalMs).catch(err =>
        logger.warn("Gate 退避重订阅失败", err),
      );
    }
    for (const [channel, items] of dueUnsub) {
      const contracts = items.sort(byOrder).map(item => item.contract);
      void this.sendControlBatches(channel, "unsubscribe", contracts, 20, this.minFrameIntervalMs).catch(err =>
        logger.warn("Gate 退避退订失败", err),
      );
    }
  }

  private hasLatestInFlight(key: string, event: "subscribe" | "unsubscribe"): boolean {
    const latestSeq = this.channelSeq.get(key);
    if (latestSeq === undefined) return false;
    for (const req of this.inFlightRequests.values()) {
      if (req.generation !== this.generation || req.event !== event) continue;
      if (req.keySeqs.get(key) === latestSeq) return true;
    }
    return false;
  }

  private isInBackoffCooldown(key: string, event: "subscribe" | "unsubscribe"): boolean {
    const entry = this.retryState.get(key);
    if (!entry || entry.generation !== this.generation || entry.event !== event) return false;
    return Number.isFinite(entry.nextRetryAt) && entry.nextRetryAt > Date.now();
  }

  private sendControlFrame(
    channel: string,
    event: "subscribe" | "unsubscribe",
    contracts: string[],
    generation: number,
    interval = this.minFrameIntervalMs,
  ): Promise<void> {
    const socket = this.ws;
    if (!socket) return Promise.reject(new Error("Gate WebSocket 未连接"));
    const requested = [...new Set(contracts)];
    const subscribing = event === "subscribe";
    const pending = () => {
      if (generation !== this.generation || socket !== this.ws || socket.readyState !== WebSocket.OPEN) {
        throw new Error("Gate WebSocket 已断开");
      }
      return requested.filter(contract => {
        const key = `${channel}:${contract}`;
        if (subscribing) {
          if (!this.desiredChannels.has(key)) return false;
          if (this.activeChannels.has(key)) return false;
          if (this.hasLatestInFlight(key, "subscribe")) return false;
          if (this.isInBackoffCooldown(key, "subscribe")) return false;
          return true;
        }
        if (this.desiredChannels.has(key)) return false;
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
        if (generation !== this.generation) throw new Error("Gate WebSocket 已断开");
        delay = this.lastOutboundFrameTs + interval - Date.now();
      }
      const payload = pending();
      if (!payload.length) return;
      const reqId = this.nextReqId++;
      socket.send(JSON.stringify({
        time: Math.floor(Date.now() / 1000),
        id: reqId,
        channel,
        event,
        payload,
      }));
      const sentAt = Date.now();
      this.lastOutboundFrameTs = sentAt;
      if (generation !== this.generation) throw new Error("Gate WebSocket 已断开");

      const keys: string[] = [];
      const keySeqs = new Map<string, number>();
      for (const contract of payload) {
        const key = `${channel}:${contract}`;
        keys.push(key);
        const nextSeq = (this.channelSeq.get(key) ?? 0) + 1;
        this.channelSeq.set(key, nextSeq);
        keySeqs.set(key, nextSeq);
        if (!subscribing) {
          this.activeChannels.delete(key);
          this.uncertainChannels.delete(key);
          this.staleServerChannels.set(key, { channel, contract });
        } else {
          this.staleServerChannels.delete(key);
        }
      }

      const reqTimer = setTimeout(() => {
        if (this.generation !== generation) return;
        const current = this.inFlightRequests.get(reqId);
        if (current !== req) return;
        this.inFlightRequests.delete(reqId);
        logger.warn(`Gate WS 控制回执超时: event=${event} id=${reqId} payload=${payload.join(",")}`);
        this.onControlFailure(req, "timeout");
      }, this.ackTimeoutMs);
      reqTimer.unref?.();
      const req: GateInFlightRequest = {
        id: reqId,
        event,
        channel,
        keys,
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
    channel: string,
    event: "subscribe" | "unsubscribe",
    contracts: string[],
    size = 20,
    interval = this.minFrameIntervalMs,
  ): Promise<void> {
    const generation = this.generation;
    for (let i = 0; i < contracts.length; i += size) {
      await this.sendControlFrame(channel, event, contracts.slice(i, i + size), generation, interval);
    }
  }

  async subscribeTicker(contract: string, callback?: SubscriptionCallback): Promise<void> {
    if (!this.isWebSocketConnected()) await this.connect();
    const key = `futures.tickers:${contract}`;
    if (callback) {
      if (!this.subscriptions.has(key)) this.subscriptions.set(key, new Set());
      this.subscriptions.get(key)!.add(callback);
    }
    this.desiredChannels.set(key, { channel: "futures.tickers", contract });
    if (this.retryState.get(key)?.event === "unsubscribe") {
      this.retryState.delete(key);
    }
    await this.sendControlBatches("futures.tickers", "subscribe", [contract], 20, this.minFrameIntervalMs);
  }

  async subscribeTickersBatch(contracts: string[], callback?: SubscriptionCallback): Promise<void> {
    if (!contracts.length) return;
    if (!this.isWebSocketConnected()) await this.connect();
    for (const contract of contracts) {
      const key = `futures.tickers:${contract}`;
      if (callback) {
        if (!this.subscriptions.has(key)) this.subscriptions.set(key, new Set());
        this.subscriptions.get(key)!.add(callback);
      }
      this.desiredChannels.set(key, { channel: "futures.tickers", contract });
      if (this.retryState.get(key)?.event === "unsubscribe") {
        this.retryState.delete(key);
      }
    }
    await this.sendControlBatches("futures.tickers", "subscribe", contracts, 20, Math.max(this.minFrameIntervalMs, 300));
  }

  unsubscribeTicker(contract: string, callback?: SubscriptionCallback): void {
    const key = `futures.tickers:${contract}`;
    if (callback) {
      const set = this.subscriptions.get(key);
      set?.delete(callback);
      if (set && set.size > 0) return;
    }
    this.subscriptions.delete(key);
    this.desiredChannels.delete(key);
    if (this.retryState.get(key)?.event === "subscribe") {
      this.retryState.delete(key);
    }
    if (this.isWebSocketConnected()) {
      void this.sendControlBatches("futures.tickers", "unsubscribe", [contract], 20, this.minFrameIntervalMs).catch(err =>
        logger.warn("Gate 取消订阅失败", err),
      );
    }
  }

  getCachedTicker(contract: string): any | null {
    const t = this.tickerCache.get(contract);
    if (t && Date.now() - t.updateTime < 5000) return t;
    return null;
  }

  private async resubscribeAll(): Promise<void> {
    const contracts: string[] = [];
    for (const entry of this.desiredChannels.values()) {
      if (entry.channel === "futures.tickers") contracts.push(entry.contract);
    }
    if (!contracts.length || !this.isWebSocketConnected()) return;
    try {
      await this.sendControlBatches("futures.tickers", "subscribe", contracts, 20, Math.max(this.minFrameIntervalMs, 300));
    } catch (err) {
      logger.warn("Gate 重新订阅失败", err);
    }
  }

  public getSubscriptionState() {
    return {
      generation: this.generation,
      desired: [...this.desiredChannels.keys()].sort(),
      active: [...this.activeChannels.keys()].sort(),
      uncertain: [...this.uncertainChannels.keys()].sort(),
      inFlight: [...this.inFlightRequests.values()].map(req => ({
        id: req.id,
        event: req.event,
        channel: req.channel,
        keys: [...req.keys],
        generation: req.generation,
        sentAt: req.sentAt,
      })),
      retrying: [...this.retryState.entries()].map(([key, entry]) => ({
        key,
        event: entry.event,
        attempts: entry.attempts,
        nextRetryAt: entry.nextRetryAt,
        generation: entry.generation,
      })),
    };
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      this.ws.send(JSON.stringify({
        time: Math.floor(Date.now() / 1000),
        channel: "futures.ping",
      }));
      if (this.pongTimer) clearTimeout(this.pongTimer);
      this.pongTimer = setTimeout(() => {
        logger.warn("Gate 公共 WS pong 超时，主动终止触发重连");
        try { this.ws?.terminate(); } catch {}
      }, this.pongTimeoutMs);
    }, this.pingIntervalMs);
  }

  private stopPing(): void {
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    if (this.pongTimer) { clearTimeout(this.pongTimer); this.pongTimer = null; }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.isWebSocketDisabled()) return;
    const delay = Math.min(2000 * Math.pow(2, Math.min(this.consecutiveFailures, 8)) + Math.floor(Math.random() * 1000), 300_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch((err) => logger.warn("Gate 公共 WS 重连失败:", err));
    }, delay);
  }
}

let gateWsInstance: GateWebSocketClient | null = null;

export function getGateWebSocketClient(): GateWebSocketClient {
  if (!gateWsInstance) {
    gateWsInstance = new GateWebSocketClient();
  }
  return gateWsInstance;
}

export function closeGateWebSocketClient(): void {
  if (gateWsInstance) {
    gateWsInstance.disconnect();
    gateWsInstance = null;
  }
}
