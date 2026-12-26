import { onStopStreamChange } from "./nativeStopRevision";
import * as crypto from "node:crypto";
import WebSocket from "ws";
import { createExchangeClient, getExchangeType } from "./exchangeClient";
import { createClient } from "../database/runtimeClient";
import { reconcileLocalPositionsWithExchange } from "../utils/tradeReconciliation";
import { runNativeProtectionCheck } from "./nativeProtection";
import { clearMonitoringCache } from "../utils/monitoring";
import { createLogger } from "../utils/loggerUtils";
import { exchangeSyncBus, type ExchangeSyncPushEvent } from "./binanceUserDataStream";
import { isOkxUsdtSwapInstId } from "../utils/contractMapping";

const logger = createLogger({ name: "okx-user-stream", level: "info" });

export interface OkxUserDataStreamStatus {
  enabled: boolean;
  running: boolean;
  connected: boolean;
  businessConnected: boolean;
  testnet: boolean;
  lastEventAt: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
  reconnectCount: number;
  eventsReceived: number;
  syncsExecuted: number;
}

export interface ParsedOkxUserStreamSignal {
  relevant: boolean;
  symbols: string[];
  reason: string;
}

const WS_PING_INTERVAL_MS = 25 * 1000;
const WS_PONG_TIMEOUT_MS = 10 * 1000;
const DEBOUNCE_MS = 800;
const BACKOFF_STEPS_MS = [3_000, 6_000, 15_000, 30_000, 60_000];

/**
 * 解析 OKX 私有 / 业务频道推送消息（account / positions / orders / orders-algo）。
 * 仅关注 USDT 永续合约及账户余额变动，过滤心跳与无关币种噪声。
 */
export function parseOkxUserDataPayload(raw: unknown): ParsedOkxUserStreamSignal {
  if (!raw || typeof raw !== "object") {
    return { relevant: false, symbols: [], reason: "invalid" };
  }
  const msg = raw as Record<string, any>;
  if (msg.event) {
    return { relevant: false, symbols: [], reason: `event:${String(msg.event)}` };
  }
  const channel = String(msg.arg?.channel || "");
  const rows = Array.isArray(msg.data) ? msg.data : [];
  if (!channel || rows.length === 0) {
    return { relevant: false, symbols: [], reason: channel || "empty" };
  }

  if (channel === "positions") {
    const symbols = Array.from(
      new Set<string>(
        rows
          .map((r: any) => String(r?.instId || "").trim().toUpperCase())
          .filter((instId: string) => isOkxUsdtSwapInstId(instId))
          .map((instId: string) => instId.replace(/-USDT-SWAP$/i, "USDT")),
      ),
    );
    return {
      relevant: symbols.length > 0,
      symbols,
      reason: "OKX_POSITIONS",
    };
  }

  if (channel === "orders" || channel === "orders-algo") {
    const relevantRows = rows.filter((r: any) => isOkxUsdtSwapInstId(r?.instId));
    if (relevantRows.length === 0) {
      return { relevant: false, symbols: [], reason: `non_usdt:${channel}` };
    }
    const symbols = Array.from(
      new Set<string>(
        relevantRows.map((r: any) => String(r.instId).trim().toUpperCase().replace(/-USDT-SWAP$/i, "USDT")),
      ),
    );
    const states = relevantRows.map((r: any) => String(r?.state || "")).filter(Boolean).slice(0, 3).join(",");
    return {
      relevant: true,
      symbols,
      reason: `${channel === "orders-algo" ? "ALGO" : "ORDER"}:${states || "UPDATE"}`,
    };
  }

  if (channel === "account") {
    const hasUsdt = rows.some((r: any) =>
      Array.isArray(r?.details) && r.details.some((d: any) => String(d?.ccy || "").toUpperCase() === "USDT"),
    );
    return {
      relevant: hasUsdt,
      symbols: [],
      reason: "OKX_ACCOUNT",
    };
  }

  return { relevant: false, symbols: [], reason: channel };
}

interface OkxPrivateSocketSlot {
  name: "private" | "business";
  ws: WebSocket | null;
  connected: boolean;
  authenticated: boolean;
  pingTimer: ReturnType<typeof setInterval> | null;
  pongTimer: ReturnType<typeof setTimeout> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  backoffIdx: number;
  connectedAt: number;
}

class OkxUserDataStreamService {
  private running = false;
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

  private readonly privateSlot: OkxPrivateSocketSlot = {
    name: "private",
    ws: null,
    connected: false,
    authenticated: false,
    pingTimer: null,
    pongTimer: null,
    reconnectTimer: null,
    backoffIdx: 0,
    connectedAt: 0,
  };

  private readonly businessSlot: OkxPrivateSocketSlot = {
    name: "business",
    ws: null,
    connected: false,
    authenticated: false,
    pingTimer: null,
    pongTimer: null,
    reconnectTimer: null,
    backoffIdx: 0,
    connectedAt: 0,
  };

  private isTestnet(): boolean {
    return process.env.OKX_USE_TESTNET === "true";
  }

  private isEnabledByEnv(): boolean {
    if (getExchangeType() !== "okx") return false;
    if (process.env.OKX_USER_DATA_STREAM_ENABLED === "false") return false;
    return Boolean(
      process.env.OKX_API_KEY?.trim() &&
      process.env.OKX_API_SECRET?.trim() &&
      process.env.OKX_API_PASSPHRASE?.trim(),
    );
  }

  private buildWsUrl(kind: "private" | "business"): string {
    const testnet = this.isTestnet();
    if (kind === "private") {
      const explicit = String(process.env.OKX_PRIVATE_WS_URL || "").trim();
      if (explicit) return explicit;
      return testnet
        ? "wss://wspap.okx.com:8443/ws/v5/private"
        : "wss://ws.okx.com:8443/ws/v5/private";
    }
    const explicit = String(process.env.OKX_BUSINESS_WS_URL || "").trim();
    if (explicit) return explicit;
    return testnet
      ? "wss://wspap.okx.com:8443/ws/v5/business"
      : "wss://ws.okx.com:8443/ws/v5/business";
  }

  private buildLoginPayload(): Record<string, unknown> {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const apiKey = process.env.OKX_API_KEY!.trim();
    const secret = process.env.OKX_API_SECRET!.trim();
    const passphrase = process.env.OKX_API_PASSPHRASE!.trim();
    const sign = crypto.createHmac("sha256", secret).update(`${timestamp}GET/users/self/verify`).digest("base64");
    return {
      op: "login",
      args: [{ apiKey, passphrase, timestamp, sign }],
    };
  }

  public start(opts?: { onPositionsRefreshed?: (positions: any[]) => void }): boolean {
    if (opts?.onPositionsRefreshed) {
      this.onPositionsRefreshed = opts.onPositionsRefreshed;
    }
    if (!this.isEnabledByEnv()) {
      logger.info("OKX 私有用户数据流未启用（非 OKX、缺少 API 密钥或显式禁用）");
      return false;
    }
    if (this.running) return true;
    this.running = true;
    logger.info({ testnet: this.isTestnet() }, "启动 OKX 私有用户数据流 (private + business/orders-algo)");
    this.connectSlot(this.privateSlot);
    this.connectSlot(this.businessSlot);
    return true;
  }

  public stop(): void {
    const wasActive = this.running || Boolean(this.privateSlot.ws) || Boolean(this.businessSlot.ws);
    this.running = false;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.teardownSlot(this.privateSlot);
    this.teardownSlot(this.businessSlot);
    if (wasActive) logger.info("OKX 私有用户数据流已停止");
  }

  private teardownSlot(slot: OkxPrivateSocketSlot): void {
    if (slot.pingTimer) { clearInterval(slot.pingTimer); slot.pingTimer = null; }
    if (slot.pongTimer) { clearTimeout(slot.pongTimer); slot.pongTimer = null; }
    if (slot.reconnectTimer) { clearTimeout(slot.reconnectTimer); slot.reconnectTimer = null; }
    slot.connected = false;
    slot.authenticated = false;
    if (slot.ws) {
      try { slot.ws.removeAllListeners(); slot.ws.close(); } catch {}
      slot.ws = null;
    }
  }

  private connectSlot(slot: OkxPrivateSocketSlot): void {
    if (!this.running) return;
    this.teardownSlot(slot);
    const url = this.buildWsUrl(slot.name);
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      this.lastError = String(err);
      this.scheduleReconnect(slot);
      return;
    }
    slot.ws = ws;

    ws.on("open", () => {
      if (!this.running || slot.ws !== ws) return;
      slot.connected = true;
      slot.connectedAt = Date.now();
      logger.info({ slot: slot.name, url }, "OKX 私有 WS 已连接，开始鉴权");
      try {
        ws.send(JSON.stringify(this.buildLoginPayload()));
      } catch (err) {
        this.lastError = String(err);
        try { ws.terminate(); } catch {}
      }
      slot.pingTimer = setInterval(() => {
        if (!slot.ws || slot.ws.readyState !== WebSocket.OPEN) return;
        try {
          slot.ws.send("ping");
          if (slot.pongTimer) clearTimeout(slot.pongTimer);
          slot.pongTimer = setTimeout(() => {
            logger.warn({ slot: slot.name }, "OKX 私有 WS pong 超时，主动终止触发重连");
            try { slot.ws?.terminate(); } catch {}
          }, WS_PONG_TIMEOUT_MS);
        } catch {}
      }, WS_PING_INTERVAL_MS);
    });

    ws.on("message", (buf: WebSocket.Data) => {
      const text = buf.toString();
      if (text === "pong") {
        if (slot.pongTimer) { clearTimeout(slot.pongTimer); slot.pongTimer = null; }
        return;
      }
      let msg: any;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (msg.event === "login") {
        if (String(msg.code) === "0") {
          slot.authenticated = true;
          slot.backoffIdx = 0;
          const args = slot.name === "private"
            ? [
                { channel: "account", ccy: "USDT" },
                { channel: "positions", instType: "SWAP" },
                { channel: "orders", instType: "SWAP" },
              ]
            : [
                { channel: "orders-algo", instType: "SWAP" },
              ];
          try {
            ws.send(JSON.stringify({ op: "subscribe", args }));
            logger.info({ slot: slot.name, channels: args.map((a) => a.channel) }, "OKX 私有 WS 鉴权成功并已订阅频道");
          } catch (err) {
            this.lastError = String(err);
          }
        } else {
          this.lastError = `OKX ${slot.name} WS 登录失败: ${msg.msg || msg.code}`;
          logger.error({ slot: slot.name, code: msg.code, msg: msg.msg }, this.lastError);
          try { ws.close(); } catch {}
        }
        return;
      }
      if (msg.event === "error") {
        this.lastError = `OKX ${slot.name} WS 错误: ${msg.msg || msg.code}`;
        logger.warn({ slot: slot.name, code: msg.code, msg: msg.msg }, this.lastError);
        return;
      }
      this.handleParsedPayload(msg);
    });

    ws.on("error", (err) => {
      this.lastError = String(err);
      logger.warn({ slot: slot.name, err: String(err) }, "OKX 私有 WS 错误");
    });

    ws.on("close", (code, reason) => {
      const wasLongLived = slot.connectedAt > 0 && Date.now() - slot.connectedAt > 15_000;
      if (wasLongLived) slot.backoffIdx = 0;
      logger.warn({ slot: slot.name, code, reason: reason?.toString() || "" }, "OKX 私有 WS 连接关闭");
      this.teardownSlot(slot);
      if (this.running) {
        this.scheduleReconnect(slot);
      }
    });
  }

  private scheduleReconnect(slot: OkxPrivateSocketSlot): void {
    if (!this.running || slot.reconnectTimer) return;
    const delay = BACKOFF_STEPS_MS[Math.min(slot.backoffIdx, BACKOFF_STEPS_MS.length - 1)];
    slot.backoffIdx = Math.min(slot.backoffIdx + 1, BACKOFF_STEPS_MS.length - 1);
    this.reconnectCount++;
    slot.reconnectTimer = setTimeout(() => {
      slot.reconnectTimer = null;
      this.connectSlot(slot);
    }, delay);
  }

  public handleParsedPayload(raw: unknown): ParsedOkxUserStreamSignal {
    const signal = parseOkxUserDataPayload(raw);
    if (!signal.relevant) return signal;
    onStopStreamChange("okx", signal.symbols, raw, error => logger.warn({ error: String(error) }, "原生止损失效标记写入失败"));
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
          logger.warn({ symbols, err: String(err) }, "OKX 私有流触发快速同步失败（保留 60s 兜底巡检）");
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
        logger.info({ symbols, reasons: pushEvent.reasons }, "OKX 私有流秒级同步完成并推送前端刷新");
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

  public getStatus(): OkxUserDataStreamStatus {
    return {
      enabled: this.isEnabledByEnv(),
      running: this.running,
      connected: this.privateSlot.connected && this.privateSlot.authenticated,
      businessConnected: this.businessSlot.connected && this.businessSlot.authenticated,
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

export const okxUserDataStream = new OkxUserDataStreamService();
export const startOkxUserDataStream = (opts?: { onPositionsRefreshed?: (positions: any[]) => void }) =>
  okxUserDataStream.start(opts);
export const stopOkxUserDataStream = () => okxUserDataStream.stop();
export const getOkxUserDataStreamStatus = () => okxUserDataStream.getStatus();
