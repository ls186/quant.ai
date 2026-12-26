import { onStopStreamChange } from "./nativeStopRevision";
import * as crypto from "node:crypto";
import WebSocket from "ws";
import { createExchangeClient, getExchangeType } from "./exchangeClient";
import { gatePrivateWsUrl } from "./gateEndpointConfig";
import { createClient } from "../database/runtimeClient";
import { reconcileLocalPositionsWithExchange } from "../utils/tradeReconciliation";
import { runNativeProtectionCheck } from "./nativeProtection";
import { clearMonitoringCache } from "../utils/monitoring";
import { createLogger } from "../utils/loggerUtils";
import { exchangeSyncBus, type ExchangeSyncPushEvent } from "./binanceUserDataStream";

const logger = createLogger({ name: "gate-user-stream", level: "info" });

export interface GateUserDataStreamStatus {
  enabled: boolean;
  running: boolean;
  connected: boolean;
  testnet: boolean;
  lastEventAt: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
  reconnectCount: number;
  eventsReceived: number;
  syncsExecuted: number;
}

export interface ParsedGateUserStreamSignal {
  relevant: boolean;
  symbols: string[];
  reason: string;
}

const WS_PING_INTERVAL_MS = 25 * 1000;
const WS_PONG_TIMEOUT_MS = 10 * 1000;
const DEBOUNCE_MS = 800;
const BACKOFF_STEPS_MS = [3_000, 6_000, 15_000, 30_000, 60_000];

const PRIVATE_CHANNELS = [
  "futures.orders",
  "futures.usertrades",
  "futures.positions",
  "futures.balances",
  "futures.autoorders",
] as const;

export function parseGateUserDataPayload(raw: unknown): ParsedGateUserStreamSignal {
  if (!raw || typeof raw !== "object") {
    return { relevant: false, symbols: [], reason: "invalid" };
  }
  const msg = raw as Record<string, any>;
  const channel = String(msg.channel || "");
  if (msg.event !== "update" || !channel) {
    return { relevant: false, symbols: [], reason: `${channel}:${String(msg.event || "")}` };
  }
  const rows = Array.isArray(msg.result) ? msg.result : msg.result ? [msg.result] : [];
  if (rows.length === 0) {
    return { relevant: false, symbols: [], reason: `${channel}:empty` };
  }

  if (channel === "futures.balances") {
    return { relevant: true, symbols: [], reason: "GATE_BALANCE" };
  }

  if (channel === "futures.positions" || channel === "futures.orders" || channel === "futures.usertrades" || channel === "futures.autoorders") {
    const symbols = Array.from(
      new Set<string>(
        rows
          .map((r: any) => String(r?.contract || r?.initial?.contract || "").trim().toUpperCase())
          .filter((c: string) => c.endsWith("_USDT"))
          .map((c: string) => c.replace(/_USDT$/i, "USDT")),
      ),
    );
    return {
      relevant: symbols.length > 0,
      symbols,
      reason: `GATE_${channel.replace("futures.", "").toUpperCase()}`,
    };
  }

  return { relevant: false, symbols: [], reason: channel };
}

class GateUserDataStreamService {
  private ws: WebSocket | null = null;
  private running = false;
  private connected = false;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffIdx = 0;
  private connectedAt = 0;
  private lastEventAt: string | null = null;
  private lastSyncAt: string | null = null;
  private lastError: string | null = null;
  private reconnectCount = 0;
  private eventsReceived = 0;
  private syncsExecuted = 0;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingSymbols = new Set<string>();
  private pendingReasons = new Set<string>();
  private syncInFlight: Promise<void> | null = null;
  private syncQueuedAgain = false;
  private onPositionsRefreshed: ((positions: any[]) => void) | null = null;

  private isTestnet(): boolean {
    return process.env.GATE_USE_TESTNET === "true";
  }

  private isEnabledByEnv(): boolean {
    if (getExchangeType() !== "gate") return false;
    if (process.env.GATE_USER_DATA_STREAM_ENABLED === "false") return false;
    return Boolean(process.env.GATE_API_KEY?.trim() && process.env.GATE_API_SECRET?.trim());
  }

  private buildSignedSubscribe(channel: string, payload: string[]): Record<string, unknown> {
    const time = Math.floor(Date.now() / 1000);
    const key = process.env.GATE_API_KEY!.trim();
    const secret = process.env.GATE_API_SECRET!.trim();
    const signStr = `channel=${channel}&event=subscribe&time=${time}`;
    const sign = crypto.createHmac("sha512", secret).update(signStr).digest("hex");
    return {
      time,
      channel,
      event: "subscribe",
      payload,
      auth: { method: "api_key", KEY: key, SIGN: sign },
    };
  }

  public start(opts?: { onPositionsRefreshed?: (positions: any[]) => void }): boolean {
    if (opts?.onPositionsRefreshed) {
      this.onPositionsRefreshed = opts.onPositionsRefreshed;
    }
    if (!this.isEnabledByEnv()) {
      logger.info("Gate 私有用户数据流未启用（非 Gate、缺少 API 密钥或显式禁用）");
      return false;
    }
    if (this.running) return true;
    this.running = true;
    logger.info({ testnet: this.isTestnet() }, "启动 Gate 私有用户数据流");
    this.connect();
    return true;
  }

  public stop(): void {
    const wasActive = this.running || Boolean(this.ws);
    this.running = false;
    if (this.debounceTimer) { clearTimeout(this.debounceTimer); this.debounceTimer = null; }
    this.teardown();
    if (wasActive) logger.info("Gate 私有用户数据流已停止");
  }

  private teardown(): void {
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    if (this.pongTimer) { clearTimeout(this.pongTimer); this.pongTimer = null; }
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    this.connected = false;
    if (this.ws) {
      try { this.ws.removeAllListeners(); this.ws.close(); } catch {}
      this.ws = null;
    }
  }

  private connect(): void {
    if (!this.running) return;
    this.teardown();
    const url = gatePrivateWsUrl(this.isTestnet());
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      this.lastError = String(err);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.on("open", () => {
      if (!this.running || this.ws !== ws) return;
      this.connected = true;
      this.connectedAt = Date.now();
      this.backoffIdx = 0;
      logger.info({ url }, "Gate 私有 WS 已连接，订阅用户频道");
      for (const ch of PRIVATE_CHANNELS) {
        const payload = ch === "futures.balances" ? [] : ["!all"];
        try {
          ws.send(JSON.stringify(this.buildSignedSubscribe(ch, payload)));
        } catch (err) {
          this.lastError = String(err);
        }
      }
      this.pingTimer = setInterval(() => {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        try {
          this.ws.send(JSON.stringify({ time: Math.floor(Date.now() / 1000), channel: "futures.ping" }));
          if (this.pongTimer) clearTimeout(this.pongTimer);
          this.pongTimer = setTimeout(() => {
            logger.warn("Gate 私有 WS pong 超时，主动终止触发重连");
            try { this.ws?.terminate(); } catch {}
          }, WS_PONG_TIMEOUT_MS);
        } catch {}
      }, WS_PING_INTERVAL_MS);
    });

    ws.on("message", (buf: WebSocket.Data) => {
      let msg: any;
      try {
        msg = JSON.parse(buf.toString());
      } catch {
        return;
      }
      if (msg.channel === "futures.pong") {
        if (this.pongTimer) { clearTimeout(this.pongTimer); this.pongTimer = null; }
        return;
      }
      if (msg.error) {
        this.lastError = `Gate 私有 WS 错误: ${JSON.stringify(msg.error)}`;
        logger.warn({ error: msg.error, channel: msg.channel }, this.lastError);
        return;
      }
      this.handleParsedPayload(msg);
    });

    ws.on("error", (err) => {
      this.lastError = String(err);
      logger.warn({ err: String(err) }, "Gate 私有 WS 错误");
    });

    ws.on("close", (code, reason) => {
      const longLived = this.connectedAt > 0 && Date.now() - this.connectedAt > 15_000;
      if (longLived) this.backoffIdx = 0;
      logger.warn({ code, reason: reason?.toString() || "" }, "Gate 私有 WS 关闭");
      this.teardown();
      if (this.running) this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (!this.running || this.reconnectTimer) return;
    const delay = BACKOFF_STEPS_MS[Math.min(this.backoffIdx, BACKOFF_STEPS_MS.length - 1)];
    this.backoffIdx = Math.min(this.backoffIdx + 1, BACKOFF_STEPS_MS.length - 1);
    this.reconnectCount++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  public handleParsedPayload(raw: unknown): ParsedGateUserStreamSignal {
    const signal = parseGateUserDataPayload(raw);
    if (!signal.relevant) return signal;
    onStopStreamChange("gate", signal.symbols, raw, error => logger.warn({ error: String(error) }, "原生止损失效标记写入失败"));
    this.eventsReceived++;
    this.lastEventAt = new Date().toISOString();
    for (const s of signal.symbols) this.pendingSymbols.add(s);
    this.pendingReasons.add(signal.reason);
    if (!this.debounceTimer) {
      this.debounceTimer = setTimeout(() => {
        this.debounceTimer = null;
        void this.flushPendingSync();
      }, DEBOUNCE_MS);
    }
    return signal;
  }

  private async flushPendingSync(): Promise<void> {
    if (this.syncInFlight) {
      this.syncQueuedAgain = true;
      return;
    }
    const symbols = [...this.pendingSymbols];
    const reasons = [...this.pendingReasons];
    this.pendingSymbols.clear();
    this.pendingReasons.clear();
    if (!symbols.length && !reasons.length) return;

    this.syncInFlight = (async () => {
      try {
        clearMonitoringCache();
        const exchangeClient = createExchangeClient();
        const freshPositions = await exchangeClient.getPositions(2, { forceRefresh: true }).catch(() => null);
        if (Array.isArray(freshPositions) && this.onPositionsRefreshed) {
          try { this.onPositionsRefreshed(freshPositions); } catch {}
        }

        const cli = createClient({ url: process.env.DATABASE_URL || "file:./.voltagent/trading.db" });
        try {
          await reconcileLocalPositionsWithExchange({
            dbClient: cli,
            exchangeClient,
            ...(Array.isArray(freshPositions) ? { exchangePositions: freshPositions } : {}),
          });
          await runNativeProtectionCheck(cli, () => exchangeClient);
        } catch (err) {
          logger.warn({ symbols, err: String(err) }, "Gate 私有流触发快速同步失败（保留 60s 兜底巡检）");
        } finally {
          cli.close();
        }

        this.syncsExecuted++;
        this.lastSyncAt = new Date().toISOString();
        const pushEvent: ExchangeSyncPushEvent = {
          type: "exchange_sync",
          symbols,
          hasCrypto: true,
          hasEquity: false,
          reasons: reasons.slice(0, 8),
          timestamp: this.lastSyncAt,
        };
        exchangeSyncBus.emit("sync", pushEvent);
        logger.info({ symbols, reasons: pushEvent.reasons }, "Gate 私有流秒级同步完成并推送前端刷新");
      } finally {
        this.syncInFlight = null;
        if (this.syncQueuedAgain || this.pendingSymbols.size > 0) {
          this.syncQueuedAgain = false;
          void this.flushPendingSync();
        }
      }
    })();

    await this.syncInFlight;
  }

  public getStatus(): GateUserDataStreamStatus {
    return {
      enabled: this.isEnabledByEnv(),
      running: this.running,
      connected: this.connected,
      testnet: this.isTestnet(),
      lastEventAt: this.lastEventAt,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
      reconnectCount: this.reconnectCount,
      eventsReceived: this.eventsReceived,
      syncsExecuted: this.syncsExecuted,
    };
  }
}

export const gateUserDataStream = new GateUserDataStreamService();
export const startGateUserDataStream = (opts?: { onPositionsRefreshed?: (positions: any[]) => void }) =>
  gateUserDataStream.start(opts);
export const stopGateUserDataStream = () => gateUserDataStream.stop();
export const getGateUserDataStreamStatus = () => gateUserDataStream.getStatus();
