/**
 * quant.ai - OKX WebSocket 实时行情流
 * 订阅 OKX WebSocket 获取实时 Ticker 数据
 */
import WebSocket from "ws";
import { publicPriceSource } from '../../services/marketPriceSource';
import { createLogger } from "../../utils/loggerUtils";
import { TickData } from "../types";
import { quoteTurnover } from "../utils/liquidityEvidence";
import { scannerEventBus } from "../utils/eventBus";
import { normalizeSymbol, denormalizeSymbol } from "../../utils/contractUtils";

const logger = createLogger({ name: "okx-ws-stream", level: "info" });

/**
 * OKX WebSocket Stream 配置
 */
export interface OkxWebSocketStreamConfig {
  enabled: boolean;              // 是否启用
  autoReconnect: boolean;        // 自动重连
  reconnectDelay: number;        // 重连延迟（毫秒）
  pingInterval: number;          // Ping 间隔（毫秒）
}

/**
 * OKX WebSocket 实时行情流
 */
export class OkxWebSocketStream {
  private config: OkxWebSocketStreamConfig;
  private ws: WebSocket | null = null;
  private readonly wsUrl: string = process.env.OKX_WS_URL || "wss://ws.okx.com:8443/ws/v5/public";
  private isConnected: boolean = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private subscribedSymbols: Set<string> = new Set();
  // 中文注释：重连与退避控制
  private consecutiveFailures: number = 0;
  private baseReconnectDelay: number = 5000;    // 5秒
  private maxReconnectDelay: number = 300000;   // 5分钟
  private cooldownTimer: NodeJS.Timeout | null = null; // 退化到REST-only的冷却计时

  constructor(config?: Partial<OkxWebSocketStreamConfig>) {
    this.config = {
      enabled: true,
      autoReconnect: true,
      reconnectDelay: 5000,
      pingInterval: 20000,
      ...config,
    };

    logger.info("OKX WebSocket Stream 初始化", this.config);
  }

  /**
   * 连接 WebSocket
   */
  async connect(): Promise<void> {
    if (!this.config.enabled) {
      logger.warn("OKX WebSocket Stream 未启用");
      return;
    }

    if (this.isConnected || this.ws?.readyState === WebSocket.OPEN) {
      logger.warn("WebSocket 已连接");
      return;
    }

    return new Promise((resolve, reject) => {
      try {
        logger.info("连接 OKX WebSocket...");
        this.ws = new WebSocket(this.wsUrl);

        const socket=this.ws;
        this.ws.on("open", () => {
          if(this.ws!==socket) return;
          logger.info("OKX WebSocket 连接成功");
          this.isConnected = true;
          this.consecutiveFailures = 0; // 中文注释：连接成功重置失败计数
          this.startPing();

          // 重新订阅所有频道
          this.resubscribeAll();

          resolve();
        });

        this.ws.on("message", (data: WebSocket.Data) => {
          if(this.ws===socket) this.handleMessage(data.toString());
        });

        this.ws.on("error", (error) => {
          logger.error("OKX WebSocket 错误:", error);
          this.consecutiveFailures++;
          reject(error);
        });

        this.ws.on("close", () => {
          logger.warn("OKX WebSocket 连接关闭");
          this.isConnected = false;
          this.stopPing();

          // 自动重连
          if (this.config.autoReconnect) {
            this.scheduleReconnect();
          }
        });
      } catch (error) {
        logger.error("连接 WebSocket 失败:", error);
        reject(error);
      }
    });
  }

  /**
   * 断开连接
   */
  disconnect(): void {
    this.config.autoReconnect = false;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.cooldownTimer) {
      clearTimeout(this.cooldownTimer);
      this.cooldownTimer = null;
    }

    this.stopPing();

    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }

    this.isConnected = false;
    logger.info("OKX WebSocket 已断开");
  }

  /**
   * 订阅交易对 Ticker
   * @param symbols 交易对数组，例如 ["BTC_USDT", "ETH_USDT"]
   */
  subscribe(symbols: string[]): void {
    if (!this.isConnected) {
      logger.warn("WebSocket 未连接，缓存订阅请求");
      symbols.forEach((s) => this.subscribedSymbols.add(s));
      return;
    }

    const args = symbols.map((symbol) => ({
      channel: "tickers",
      instId: denormalizeSymbol(symbol), // BTC_USDT -> BTC-USDT-SWAP
    }));

    const message = {
      op: "subscribe",
      args,
    };

    this.send(message);

    symbols.forEach((s) => this.subscribedSymbols.add(s));
    logger.info(`订阅 ${symbols.length} 个交易对`);
  }

  /**
   * 取消订阅
   * @param symbols 交易对数组
   */
  unsubscribe(symbols: string[]): void {
    if (!this.isConnected) {
      symbols.forEach((s) => this.subscribedSymbols.delete(s));
      return;
    }

    const args = symbols.map((symbol) => ({
      channel: "tickers",
      instId: denormalizeSymbol(symbol),
    }));

    const message = {
      op: "unsubscribe",
      args,
    };

    this.send(message);

    symbols.forEach((s) => this.subscribedSymbols.delete(s));
    logger.info(`取消订阅 ${symbols.length} 个交易对`);
  }

  /**
   * 订阅全市场（仅用于测试，生产环境慎用）
   */
  subscribeAll(): void {
    // OKX 不支持订阅全市场，需要指定具体的 instId
    logger.warn("OKX 不支持订阅全市场，请使用 subscribe() 指定交易对");
  }

  /**
   * 处理收到的消息
   */
  private handleMessage(data: string): void {
    try {
      if (data === "pong") {
        return;
      }

      const message = JSON.parse(data);

      // 处理不同类型的消息
      if (message.event) {
        // 事件消息（订阅确认、错误等）
        this.handleEvent(message);
      } else if (message.data) {
        // 数据消息
        this.handleData(message);
      }
    } catch (error) {
      logger.error("解析消息失败:", error, data);
    }
  }

  /**
   * 处理事件消息
   */
  private handleEvent(message: any): void {
    const { event, arg, code, msg } = message;

    if (event === "subscribe") {
      // OKX 订阅成功响应通常不携带 code（或 code === "0"）
      if (code === undefined || code === null || code === "" || code === "0") {
        logger.debug(`订阅成功: ${arg?.channel} - ${arg?.instId}`);
      } else {
        logger.error(`订阅失败: ${msg} (code: ${code})`, arg);
      }
    } else if (event === "error") {
      logger.error(`WebSocket 错误: ${msg}`, message);
    }
  }

  /**
   * 处理数据消息
   */
  private handleData(message: any): void {
    const { arg, data } = message;

    if (arg?.channel === "tickers" && Array.isArray(data)) {
      for (const item of data) {
        const tickData = this.parseTickerData(item, arg.instId);
        if (tickData) {
          // 发射 Tick 事件
          scannerEventBus.emit("market:tick", tickData);
        }
      }
    }
  }

  /**
   * 解析 Ticker 数据
   */
  private parseTickerData(item: any, instId: string): TickData | null {
    try {
      const symbol = normalizeSymbol(instId);
      const price = parseFloat(item.last);
      const volume = parseFloat(item.volCcy24h); // Derivatives: base currency; retain legacy field.
      const timestamp = parseInt(item.ts);

      return {
        symbol,
        price,
        priceSource: instId.endsWith('-USDT-SWAP') ? publicPriceSource(this.wsUrl) : undefined,
        volume,
        quoteVolume24h: instId.endsWith('-USDT-SWAP') ? quoteTurnover(item.volCcy24h, 'base', price) : undefined,
        quoteVolume24hAt: timestamp,
        quoteVolume24hSource: 'okx:ws:base_volume_times_last_estimate',
        timestamp,
        bid: parseFloat(item.bidPx) || undefined,
        ask: parseFloat(item.askPx) || undefined,
      };
    } catch (error) {
      logger.error("解析 Ticker 数据失败:", error, item);
      return null;
    }
  }

  /**
   * 发送消息
   */
  private send(message: any): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      logger.warn("WebSocket 未连接，无法发送消息");
      return;
    }

    if (typeof message === "string") {
      this.ws.send(message);
      return;
    }

    this.ws.send(JSON.stringify(message));
  }

  /**
   * 启动心跳
   */
  private startPing(): void {
    this.stopPing();

    this.pingTimer = setInterval(() => {
      this.send("ping");
    }, this.config.pingInterval);
  }

  /**
   * 停止心跳
   */
  private stopPing(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  /**
   * 调度重连
   */
  private scheduleReconnect(): void {
    if (this.reconnectTimer) {
      return;
    }
    // 中文注释：指数退避 + 抖动；达到阈值后临时退化到REST-only模式
    const failures = this.consecutiveFailures;
    const jitter = Math.floor(Math.random() * 1000); // 0-1s抖动
    const delay = Math.min(this.baseReconnectDelay * Math.pow(2, Math.max(0, failures - 1)) + jitter, this.maxReconnectDelay);
    logger.info(`${Math.round(delay / 1000)}秒后重连... (失败次数=${failures})`);

    // 中文注释：若短时间连续失败较多，则进入冷却期，暂时关闭WS并通知系统
    if (failures >= 3 && delay >= 20000 && !this.cooldownTimer) {
      // 进入冷却：60秒后再尝试重启WS
      const cooldownMs = 60000;
      logger.warn(`WS重连失败次数过多，进入${Math.round(cooldownMs / 1000)}秒冷却并退化到REST-only模式`);
      try { scannerEventBus.emit("ws:degraded", { provider: "okx", cooldownMs }); } catch {}
      this.config.enabled = false;
      this.cooldownTimer = setTimeout(() => {
        this.cooldownTimer = null;
        if (!this.config.autoReconnect) return;
        this.config.enabled = true;
        this.consecutiveFailures = 0;
        this.scheduleReconnect();
      }, cooldownMs);
      return;
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.config.enabled) {
        logger.warn("WS当前处于禁用状态，跳过重连调度");
        return;
      }
      this.connect().catch((error) => {
        logger.error("重连失败:", error);
      });
    }, delay);
  }

  /**
   * 重新订阅所有频道
   */
  private resubscribeAll(): void {
    if (this.subscribedSymbols.size > 0) {
      const symbols = Array.from(this.subscribedSymbols);
      logger.info(`重新订阅 ${symbols.length} 个交易对`);
      this.subscribe(symbols);
    }
  }

  /**
   * 标准化交易对名称
   * OKX: "BTC-USDT-SWAP" -> "BTC_USDT"
   */
  // 中文注释：normalize/denormalize 使用统一工具函数

  /**
   * 获取当前状态
   */
  getStatus() {
    return {
      isConnected: this.isConnected,
      subscribedCount: this.subscribedSymbols.size,
      config: this.config,
    };
  }

  /**
   * 更新配置
   */
  updateConfig(newConfig: Partial<OkxWebSocketStreamConfig>): void {
    Object.assign(this.config, newConfig);
    logger.info("配置已更新", this.config);
  }
}
