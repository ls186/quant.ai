import WebSocket from "ws";
import { createLogger } from "../utils/loggerUtils";
import { gatePublicWsUrl } from "./gateEndpointConfig";

const logger = createLogger({
  name: "gate-websocket",
  level: "info",
});

type SubscriptionCallback = (data: any) => void;

export class GateWebSocketClient {
  private ws: WebSocket | null = null;
  private readonly wsUrl: string;
  private readonly isTestnet: boolean;
  private subscriptions: Map<string, Set<SubscriptionCallback>> = new Map();
  private activeChannels: Map<string, { channel: string; payload: string[] }> = new Map();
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

  constructor(useTestnet = process.env.GATE_USE_TESTNET === "true") {
    this.isTestnet = useTestnet;
    this.wsUrl = gatePublicWsUrl(useTestnet);
    logger.info(`Gate WebSocket 客户端初始化: ${this.wsUrl}`);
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
        const ws = new WebSocket(this.wsUrl);
        this.ws = ws;
        const connectTimeout = setTimeout(() => {
          if (!this.isConnected) {
            this.isConnecting = false;
            this.pendingConnectPromise = null;
            this.consecutiveFailures++;
            try { ws.terminate(); } catch {}
            if (this.ws === ws) this.ws = null;
            reject(new Error("Gate WebSocket 连接超时"));
          }
        }, 10_000);

        ws.on("open", () => {
          clearTimeout(connectTimeout);
          this.isConnected = true;
          this.isConnecting = false;
          this.pendingConnectPromise = null;
          this.consecutiveFailures = 0;
          this.startPing();
          this.resubscribeAll();
          logger.info("Gate 公共 WebSocket 连接成功");
          resolve();
        });

        ws.on("message", (buf: WebSocket.Data) => {
          this.handleMessage(buf.toString());
        });

        ws.on("error", (err) => {
          clearTimeout(connectTimeout);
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
          this.isConnected = false;
          this.isConnecting = false;
          this.pendingConnectPromise = null;
          this.stopPing();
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
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    this.isConnected = false;
    this.isConnecting = false;
    this.pendingConnectPromise = null;
  }

  private handleMessage(raw: string): void {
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
    if (msg.error) {
      logger.warn("Gate 公共 WS 返回错误:", msg.error);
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

  async subscribeTicker(contract: string, callback?: SubscriptionCallback): Promise<void> {
    if (!this.isWebSocketConnected()) await this.connect();
    const key = `futures.tickers:${contract}`;
    if (callback) {
      if (!this.subscriptions.has(key)) this.subscriptions.set(key, new Set());
      this.subscriptions.get(key)!.add(callback);
    }
    if (!this.activeChannels.has(key)) {
      this.activeChannels.set(key, { channel: "futures.tickers", payload: [contract] });
      this.sendSubscribe("futures.tickers", [contract]);
    }
  }

  async subscribeTickersBatch(contracts: string[], callback?: SubscriptionCallback): Promise<void> {
    if (!contracts.length) return;
    if (!this.isWebSocketConnected()) await this.connect();
    const toSend: string[] = [];
    for (const contract of contracts) {
      const key = `futures.tickers:${contract}`;
      if (callback) {
        if (!this.subscriptions.has(key)) this.subscriptions.set(key, new Set());
        this.subscriptions.get(key)!.add(callback);
      }
      if (!this.activeChannels.has(key)) {
        this.activeChannels.set(key, { channel: "futures.tickers", payload: [contract] });
        toSend.push(contract);
      }
    }
    const BATCH = 20;
    for (let i = 0; i < toSend.length; i += BATCH) {
      this.sendSubscribe("futures.tickers", toSend.slice(i, i + BATCH));
      if (i + BATCH < toSend.length) await new Promise((r) => setTimeout(r, 300));
    }
  }

  unsubscribeTicker(contract: string, callback?: SubscriptionCallback): void {
    const key = `futures.tickers:${contract}`;
    if (callback) {
      const set = this.subscriptions.get(key);
      set?.delete(callback);
      if (set && set.size > 0) return;
    }
    this.subscriptions.delete(key);
    this.activeChannels.delete(key);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({
        time: Math.floor(Date.now() / 1000),
        channel: "futures.tickers",
        event: "unsubscribe",
        payload: [contract],
      }));
    }
  }

  getCachedTicker(contract: string): any | null {
    const t = this.tickerCache.get(contract);
    if (t && Date.now() - t.updateTime < 5000) return t;
    return null;
  }

  private sendSubscribe(channel: string, payload: string[]): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || payload.length === 0) return;
    this.ws.send(JSON.stringify({
      time: Math.floor(Date.now() / 1000),
      channel,
      event: "subscribe",
      payload,
    }));
  }

  private resubscribeAll(): void {
    const contracts: string[] = [];
    for (const entry of this.activeChannels.values()) {
      if (entry.channel === "futures.tickers") contracts.push(...entry.payload);
    }
    const BATCH = 20;
    for (let i = 0; i < contracts.length; i += BATCH) {
      const chunk = contracts.slice(i, i + BATCH);
      setTimeout(() => this.sendSubscribe("futures.tickers", chunk), Math.floor(i / BATCH) * 300);
    }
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
