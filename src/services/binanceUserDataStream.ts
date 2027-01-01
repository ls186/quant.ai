import { onStopStreamChange } from "./nativeStopRevision";
import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { binancePrivateRestBaseUrl } from "./binanceEndpointConfig";
import { createExchangeClient, getExchangeType } from "./exchangeClient";
import { getExchangeCapabilities } from "./exchangeCapabilities";
import { createClient } from "../database/runtimeClient";
import { reconcileLocalPositionsWithExchange } from "../utils/tradeReconciliation";
import { runNativeProtectionCheck } from "./nativeProtection";
import { clearMonitoringCache } from "../utils/monitoring";
import { isUsEquityExchangeSymbol } from "./externalPositionPolicy";
import { isTokenizedStockModuleEnabled } from "../config/tokenizedStockModule";
import { createLogger } from "../utils/loggerUtils";

const logger = createLogger({ name: "binance-user-stream", level: "info" });

export interface ExchangeSyncPushEvent {
  type: "exchange_sync";
  symbols: string[];
  hasCrypto: boolean;
  hasEquity: boolean;
  reasons: string[];
  timestamp: string;
}

export interface BinanceUserDataStreamStatus {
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

export const exchangeSyncBus = new EventEmitter();
exchangeSyncBus.setMaxListeners(100);

const KEEPALIVE_INTERVAL_MS = 25 * 60 * 1000;
const WS_PING_INTERVAL_MS = 30 * 1000;
const WS_PONG_TIMEOUT_MS = 10 * 1000;
const DEBOUNCE_MS = 800;
const BACKOFF_STEPS_MS = [3_000, 6_000, 15_000, 30_000, 60_000];

export interface ParsedUserStreamSignal {
  relevant: boolean;
  symbols: string[];
  reason: string;
  listenKeyExpired?: boolean;
  equityFill?: { symbol: string; clientOrderId: string };
}

/**
 * 解析 Binance Futures User Data Stream 原始消息，识别持仓/订单变动事件。
 * 忽略纯资金费率扣款（无仓位变动）等噪声事件，避免无谓触发 REST 对账。
 */
export function parseBinanceUserDataPayload(raw: unknown): ParsedUserStreamSignal {
  if (!raw || typeof raw !== "object") {
    return { relevant: false, symbols: [], reason: "invalid" };
  }
  const msg = raw as Record<string, any>;
  const eventType = String(msg.e || "");

  if (eventType === "listenKeyExpired") {
    return { relevant: false, symbols: [], reason: "listenKeyExpired", listenKeyExpired: true };
  }

  if (eventType === "ACCOUNT_UPDATE") {
    const reason = String(msg.a?.m || "ACCOUNT_UPDATE");
    const posUpdates = Array.isArray(msg.a?.P) ? msg.a.P : [];
    const symbols: string[] = Array.from(
      new Set<string>(
        posUpdates
          .map((p: any) => String(p?.s || "").trim().toUpperCase())
          .filter(Boolean),
      ),
    );
    if (reason === "FUNDING_FEE" && symbols.length === 0) {
      return { relevant: false, symbols: [], reason };
    }
    return {
      relevant: symbols.length > 0 || reason === "ORDER" || reason === "ADMIN_DEPOSIT" || reason === "ADMIN_WITHDRAW",
      symbols,
      reason: `ACCOUNT_UPDATE:${reason}`,
    };
  }

  if (eventType === "ORDER_TRADE_UPDATE") {
    const o = msg.o && typeof msg.o === "object" ? msg.o : null;
    if (!o) return { relevant: false, symbols: [], reason: "empty_order" };
    const symbol = String(o.s || "").trim().toUpperCase();
    const orderStatus = String(o.X || "").trim().toUpperCase();
    const orderType = String(o.ot || o.o || "").trim().toUpperCase();
    if (!symbol) return { relevant: false, symbols: [], reason: "missing_symbol" };
    // Only our own terminal equity maker entries get an early receipt check.
    // Never parse the numeric exchange ID, price or quantity from the stream.
    const makerFill = orderType === "LIMIT" && o.f === "GTX" && o.x === "TRADE" &&
      orderStatus === "FILLED" && !o.R && !o.cp && typeof o.c === "string" && /^eqr[0-9a-f]{20}$/.test(o.c);
    return {
      relevant: true,
      symbols: [symbol],
      reason: `ORDER:${orderType}:${orderStatus}`,
      ...(makerFill && { equityFill: { symbol, clientOrderId: o.c } }),
    };
  }

  // 币安 USDT-M 合约条件单（STOP_MARKET / TAKE_PROFIT_MARKET）迁移至 Algo Order 后通过 ALGO_UPDATE 推送
  if (eventType === "ALGO_UPDATE") {
    const o = msg.o && typeof msg.o === "object" ? msg.o : null;
    if (!o) return { relevant: false, symbols: [], reason: "empty_algo" };
    const symbol = String(o.s || "").trim().toUpperCase();
    const orderStatus = String(o.X || "").trim().toUpperCase();
    const orderType = String(o.o || o.ot || "ALGO").trim().toUpperCase();
    if (!symbol) return { relevant: false, symbols: [], reason: "missing_algo_symbol" };
    return {
      relevant: true,
      symbols: [symbol],
      reason: `ALGO:${orderType}:${orderStatus}`,
    };
  }

  return { relevant: false, symbols: [], reason: eventType || "unknown" };
}

class BinanceUserDataStreamService {
  private running = false;
  private connected = false;
  private ws: WebSocket | null = null;
  private listenKey: string | null = null;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private pongTimeoutTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private connectedAt = 0;
  private lastEventAt: string | null = null;
  private lastSyncAt: string | null = null;
  private lastError: string | null = null;
  private reconnectCount = 0;
  private eventsReceived = 0;
  private syncsExecuted = 0;

  private pendingSymbols = new Set<string>();
  private pendingReasons = new Set<string>();
  private readonly equityFillChecks = new Map<string, symbol>();
  private syncInFlight: Promise<void> | null = null;
  private syncQueuedAgain = false;
  private onPositionsRefreshed: ((positions: any[]) => void) | null = null;

  private isTestnet(): boolean {
    return process.env.BINANCE_USE_TESTNET === "true";
  }

  private getApiKey(): string {
    return String(process.env.BINANCE_API_KEY || "").trim();
  }

  private isEnabledByEnv(): boolean {
    if (process.env.BINANCE_USER_DATA_STREAM_ENABLED === "false") return false;
    return getExchangeType() === "binance" && Boolean(this.getApiKey());
  }

  private buildWsUrl(listenKey: string): string {
    const testnet = this.isTestnet();
    // 禁止复用行情专用 BINANCE_WS_URL（如 /market/ws 仅推送公开行情，不会下发私有 ACCOUNT_UPDATE / ORDER_TRADE_UPDATE）
    const dedicated = String(process.env.BINANCE_USER_DATA_WS_URL || "").trim().replace(/\/+$/, "");
    if (dedicated) {
      return `${dedicated}/${listenKey}`;
    }
    const base = testnet ? "wss://stream.binancefuture.com/ws" : "wss://fstream.binance.com/ws";
    return `${base}/${listenKey}`;
  }

  private clearHeartbeatTimers(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pongTimeoutTimer) {
      clearTimeout(this.pongTimeoutTimer);
      this.pongTimeoutTimer = null;
    }
  }

  private async requestListenKey(method: "POST" | "PUT" | "DELETE"): Promise<string | null> {
    const apiKey = this.getApiKey();
    if (!apiKey) return null;
    const base = binancePrivateRestBaseUrl(this.isTestnet());
    const url = `${base}/fapi/v1/listenKey`;
    const res = await fetch(url, {
      method,
      headers: {
        "X-MBX-APIKEY": apiKey,
        "User-Agent": "quant.ai/1.0",
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`listenKey ${method} HTTP ${res.status}: ${txt.slice(0, 160)}`);
    }
    if (method === "POST") {
      const data = (await res.json().catch(() => ({}))) as { listenKey?: string };
      if (!data.listenKey) throw new Error("Binance 未返回有效 listenKey");
      return String(data.listenKey);
    }
    return this.listenKey;
  }

  public start(options?: { onPositionsRefreshed?: (positions: any[]) => void }): void {
    if (options?.onPositionsRefreshed) {
      this.onPositionsRefreshed = options.onPositionsRefreshed;
    }
    if (this.running) return;
    if (!this.isEnabledByEnv()) {
      logger.info("Binance 私有用户数据流未启动（非 Binance 实盘或未配置 API Key / 已禁用）");
      return;
    }
    this.running = true;
    this.reconnectAttempt = 0;
    void this.connect();
  }

  public stop(): void {
    this.running = false;
    this.connected = false;
    this.equityFillChecks.clear();
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    this.clearHeartbeatTimers();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    const prevKey = this.listenKey;
    this.listenKey = null;
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    if (prevKey) {
      void this.requestListenKey("DELETE").catch(() => {});
    }
  }

  private scheduleReconnect(reason: string): void {
    if (!this.running || this.reconnectTimer) return;
    const delay = BACKOFF_STEPS_MS[Math.min(this.reconnectAttempt, BACKOFF_STEPS_MS.length - 1)];
    this.reconnectAttempt++;
    this.reconnectCount++;
    this.lastError = reason;
    logger.warn({ delayMs: delay, attempt: this.reconnectAttempt, reason }, "Binance 私有数据流断开，准备自动重连");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.running) void this.connect();
    }, delay);
  }

  private async connect(): Promise<void> {
    if (!this.running) return;
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    this.clearHeartbeatTimers();

    try {
      const key = await this.requestListenKey("POST");
      if (!key || !this.running) return;
      this.listenKey = key;
      const wsUrl = this.buildWsUrl(key);
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      ws.on("open", () => {
        if (!this.running || this.ws !== ws) return;
        this.connected = true;
        this.connectedAt = Date.now();
        this.lastError = null;
        logger.info({ testnet: this.isTestnet(), wsHost: new URL(wsUrl).host + "/ws/<listenKey>" }, "Binance 私有用户数据流已连接（秒级仓位/订单同步生效）");

        this.keepaliveTimer = setInterval(() => {
          if (!this.running || !this.listenKey) return;
          void this.requestListenKey("PUT").catch((err) => {
            logger.warn({ err: String(err) }, "listenKey 续期失败，将重建私有数据流连接");
            try { ws.close(); } catch {}
          });
        }, KEEPALIVE_INTERVAL_MS);

        // 30 秒主动 ping + 10 秒 pong 探活，防止云服务器 NAT 静默断链导致私有流假活
        this.clearHeartbeatTimers();
        this.pingTimer = setInterval(() => {
          if (!this.running || this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
          try {
            ws.ping();
            if (this.pongTimeoutTimer) clearTimeout(this.pongTimeoutTimer);
            this.pongTimeoutTimer = setTimeout(() => {
              if (!this.running || this.ws !== ws) return;
              logger.warn("Binance 私有用户数据流 pong 超时，主动断线重连");
              try { ws.terminate(); } catch {}
            }, WS_PONG_TIMEOUT_MS);
          } catch {}
        }, WS_PING_INTERVAL_MS);
      });

      ws.on("pong", () => {
        if (this.pongTimeoutTimer) {
          clearTimeout(this.pongTimeoutTimer);
          this.pongTimeoutTimer = null;
        }
      });

      ws.on("message", (raw: WebSocket.Data) => {
        if (!this.running || this.ws !== ws) return;
        try {
          const text = typeof raw === "string"
            ? raw
            : Buffer.isBuffer(raw)
              ? raw.toString("utf8")
              : Array.isArray(raw)
                ? Buffer.concat(raw).toString("utf8")
                : Buffer.from(raw).toString("utf8");
          const parsed = JSON.parse(text);
          this.handleParsedMessage(parsed);
        } catch (err) {
          logger.warn({ err: String(err) }, "解析 Binance 私有数据流消息失败");
        }
      });

      ws.on("error", (err) => {
        this.connected = false;
        this.lastError = String(err?.message || err);
        logger.warn({ err: this.lastError }, "Binance 私有数据流异常");
      });

      ws.on("close", (code) => {
        const wasLongLived = this.connected && Date.now() - this.connectedAt > 15_000;
        if (wasLongLived) this.reconnectAttempt = 0;
        this.connected = false;
        if (this.keepaliveTimer) {
          clearInterval(this.keepaliveTimer);
          this.keepaliveTimer = null;
        }
        this.clearHeartbeatTimers();
        if (this.running && this.ws === ws) {
          this.ws = null;
          this.scheduleReconnect(`ws_closed:${code}`);
        }
      });
    } catch (err: any) {
      this.connected = false;
      this.scheduleReconnect(String(err?.message || err));
    }
  }

  private async checkEquityFill(hint: NonNullable<ParsedUserStreamSignal["equityFill"]>) {
    const id = hint.clientOrderId;
    if (this.equityFillChecks.has(id) || this.equityFillChecks.size >= 16) return;
    const ticket = Symbol();
    const socket = this.ws;
    this.equityFillChecks.set(id, ticket);
    try {
      const { syncTokenizedStockRestingFill } = await import("./tokenizedStockContractTradingService");
      // The exchange event can arrive before placeOrder returns. Only retry
      // local lock contention. An ambiguous REST response waits for the poll.
      for (const delay of [0, 75, 225, 500]) {
        if (delay) await new Promise<void>(resolve => setTimeout(resolve, delay).unref());
        if (!this.running || socket !== this.ws || this.equityFillChecks.get(id) !== ticket) return;
        if (await syncTokenizedStockRestingFill(hint) !== "busy") return;
      }
    } catch {
      logger.warn("美股限价成交快速核验异常，保留定时巡检与账户风控");
    } finally {
      if (this.equityFillChecks.get(id) === ticket) this.equityFillChecks.delete(id);
    }
  }

  public handleParsedMessage(payload: unknown): ParsedUserStreamSignal {
    const signal = parseBinanceUserDataPayload(payload);
    if (signal.listenKeyExpired) {
      logger.warn("收到 listenKeyExpired 事件，立即重建 Binance 私有数据流");
      try { this.ws?.close(); } catch {}
      return signal;
    }
    if (!signal.relevant) return signal;
    onStopStreamChange("binance", signal.symbols, payload, error => logger.warn({ error: String(error) }, "原生止损失效标记写入失败"));
    if (signal.equityFill && this.running && isTokenizedStockModuleEnabled() &&
        getExchangeCapabilities(getExchangeType()).supportsTradFiEquityPerp) {
      void this.checkEquityFill(signal.equityFill);
    }

    this.eventsReceived++;
    this.lastEventAt = new Date().toISOString();
    for (const sym of signal.symbols) this.pendingSymbols.add(sym);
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
        let hasCrypto = false;
        let hasEquity = false;
        if (symbols.length === 0) {
          hasCrypto = true;
          hasEquity = isTokenizedStockModuleEnabled();
        } else {
          for (const sym of symbols) {
            if (await isUsEquityExchangeSymbol(sym)) hasEquity = true;
            else hasCrypto = true;
          }
        }

        const exchangeClient = createExchangeClient();
        const freshPositions = await exchangeClient.getPositions(2, { forceRefresh: true }).catch(() => null);
        if (Array.isArray(freshPositions) && this.onPositionsRefreshed) {
          try { this.onPositionsRefreshed(freshPositions); } catch {}
        }

        if (hasCrypto) {
          const cli = createClient({ url: process.env.DATABASE_URL || "file:./.voltagent/trading.db" });
          try {
            await reconcileLocalPositionsWithExchange({
              dbClient: cli,
              exchangeClient,
              ...(Array.isArray(freshPositions) ? { exchangePositions: freshPositions } : {}),
            });
            await runNativeProtectionCheck(cli, () => exchangeClient);
          } catch (err) {
            logger.warn({ symbols, err: String(err) }, "私有流触发加密快速同步失败（保留 60s 兜底巡检）");
          } finally {
            cli.close();
          }
        }

        if (hasEquity && isTokenizedStockModuleEnabled()) {
          try {
            const { syncTokenizedStockPositionProtections } = await import("./tokenizedStockContractTradingService");
            await syncTokenizedStockPositionProtections();
          } catch (err) {
            logger.warn({ symbols, err: String(err) }, "私有流触发美股快速同步失败（保留周期兜底巡检）");
          }
        }

        this.syncsExecuted++;
        this.lastSyncAt = new Date().toISOString();
        const pushEvent: ExchangeSyncPushEvent = {
          type: "exchange_sync",
          symbols,
          hasCrypto,
          hasEquity,
          reasons: reasons.slice(0, 8),
          timestamp: this.lastSyncAt,
        };
        exchangeSyncBus.emit("sync", pushEvent);
        logger.info({ symbols, hasCrypto, hasEquity, reasons: pushEvent.reasons }, "私有流秒级同步完成并推送前端刷新");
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

  public getStatus(): BinanceUserDataStreamStatus {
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

export const binanceUserDataStream = new BinanceUserDataStreamService();
export const startBinanceUserDataStream = (opts?: { onPositionsRefreshed?: (positions: any[]) => void }) =>
  binanceUserDataStream.start(opts);
export const stopBinanceUserDataStream = () => binanceUserDataStream.stop();
export const getBinanceUserDataStreamStatus = () => binanceUserDataStream.getStatus();
