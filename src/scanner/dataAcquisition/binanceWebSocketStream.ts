/**
 * Binance WebSocket 实时行情流（USDT-M 永续）
 * 中文注释：使用服务层 BinanceWebSocketClient，订阅指定交易对价格并发射 Tick 事件
 */
import { createLogger } from "../../utils/loggerUtils";
import { TickData } from "../types";
import { quoteTurnover } from "../utils/liquidityEvidence";
import { scannerEventBus } from "../utils/eventBus";
import { getBinanceWebSocketClient } from "../../services/binanceWebSocket";

const logger = createLogger({ name: "binance-ws-stream", level: "info" });

export interface BinanceWebSocketStreamConfig {
  enabled: boolean;              // 是否启用
  autoReconnect: boolean;        // 自动重连（由底层WS客户端管理禁用期）
  pingInterval: number;          // Ping 间隔（毫秒）
}

export class BinanceWebSocketStream {
  private config: BinanceWebSocketStreamConfig;
  private subscribedSymbols: Set<string> = new Set();

  constructor(config?: Partial<BinanceWebSocketStreamConfig>) {
    this.config = {
      enabled: true,
      autoReconnect: true,
      pingInterval: 20000,
      ...config,
    };
    logger.info("Binance WebSocket Stream 初始化", this.config);
  }

  async connect(): Promise<void> {
    if (!this.config.enabled) { logger.warn("Binance WebSocket Stream 未启用"); return; }
    const ws = getBinanceWebSocketClient();
    try {
      await ws.connect();
    } catch (e) {
      logger.warn("连接Binance WS失败，可能进入禁用冷却期", e);
      throw e;
    }
  }

  disconnect(): void {
    const ws = getBinanceWebSocketClient();
    ws.disconnect();
    logger.info("Binance WebSocket 已断开");
  }

  /**
   * 订阅交易对 Ticker（价格）
   */
  async subscribe(symbols: string[]): Promise<void> {
    if (!symbols.length) return;
    const ws = getBinanceWebSocketClient();
    // 合并为每批最多 20 个 stream 的单帧 SUBSCRIBE（遵守 Binance 5 帧/秒硬限，根治 code=1008）
    const items: Array<{ channel: string; symbol: string; callback?: (payload: any) => void }> = [];
    for (const s of symbols) {
      const raw = this.denormalizeSymbol(s);
      items.push({
        channel: "ticker",
        symbol: raw,
        callback: (payload: any) => this.handleTicker(raw, payload, ws.getPriceSource()),
      });
      items.push({ channel: "markPrice", symbol: raw });
    }
    try {
      await ws.subscribeBatch(items, { batchSize: 20, batchDelayMs: 350 });
      for (const s of symbols) this.subscribedSymbols.add(s);
      logger.info(`订阅 ${symbols.length} 个交易对（已合并帧分批节流，${Math.ceil(items.length / 20)} 帧）`);
    } catch (e) {
      logger.warn(`批量订阅 ${symbols.length} 个交易对失败`, e as any);
    }
  }

  async unsubscribe(symbols: string[]): Promise<void> {
    const ws = getBinanceWebSocketClient();
    for (const s of symbols) {
      const raw = this.denormalizeSymbol(s);
      try { await ws.unsubscribe("ticker", raw); await ws.unsubscribe("markPrice", raw); } catch {}
      this.subscribedSymbols.delete(s);
    }
    logger.info(`取消订阅 ${symbols.length} 个交易对`);
  }

  private handleTicker(rawSymbol: string, data: any, priceSource?: TickData['priceSource']): void {
    try {
      const symbol = this.normalizeSymbol(rawSymbol);
      const price = Number.parseFloat(String(data?.c ?? data?.lastPrice ?? 0));
      const volume = Number.parseFloat(String(data?.v ?? data?.volume ?? 0)); // 24h成交量（近似）
      const ts = Number.parseInt(String(data?.E ?? Date.now()), 10);
      const bid = Number.parseFloat(String(data?.b ?? data?.bestBid ?? 0));
      const ask = Number.parseFloat(String(data?.a ?? data?.bestAsk ?? 0));
      const tick: TickData = { symbol, price, volume, timestamp: ts, priceSource,
        quoteVolume24h: quoteTurnover(data?.q ?? data?.quoteVolume, 'quote'),
        quoteVolume24hAt: ts, quoteVolume24hSource: 'binance:ws:quoteVolume',
        bid: Number.isFinite(bid) ? bid : undefined, ask: Number.isFinite(ask) ? ask : undefined };
      scannerEventBus.emit("market:tick", tick);
    } catch (e) {
      logger.error("解析 Binance Ticker 数据失败", e as any);
    }
  }

  private normalizeSymbol(raw: string): string {
    const s = String(raw || "").toUpperCase();
    if (s.endsWith("USDT")) return `${s.replace("USDT", "")}_USDT`;
    return s.replace(/-/g, "_");
  }
  private denormalizeSymbol(sym: string): string {
    const s = String(sym || "").toUpperCase();
    return s.replace("_USDT", "USDT");
  }

  getStatus() {
    return { subscribedCount: this.subscribedSymbols.size, config: this.config };
  }

  updateConfig(newConfig: Partial<BinanceWebSocketStreamConfig>): void {
    Object.assign(this.config, newConfig);
    logger.info("配置已更新", this.config);
  }
}
