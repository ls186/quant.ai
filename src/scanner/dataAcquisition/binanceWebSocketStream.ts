import { getTradableUniverse, isCachedBinanceCryptoContract } from "../../system/tradableUniverse";
import { quantEnvironment } from "../../quant/environment";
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
  private callbacks = new Map<string,(payload:any)=>void>();
  private openedHere=false;
  private generation = 0;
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
      this.openedHere=!ws.isWebSocketConnected();
      await ws.connect();
    } catch (e) {
      logger.warn("连接Binance WS失败，可能进入禁用冷却期", e);
      throw e;
    }
  }

  disconnect(): void {
    this.generation++;
    this.subscribedSymbols.clear();
    const ws = getBinanceWebSocketClient();
    ws.releaseTickerCallbacks(this.callbacks,this.openedHere);
    this.callbacks.clear();
    this.openedHere=false;
    logger.info("Binance WebSocket 已断开");
  }

  /**
   * 订阅交易对 Ticker（价格）
   */
  async subscribe(symbols: string[]): Promise<void> {
    if (!symbols.length) return;
    const generation=this.generation;
    const identity = quantEnvironment().id;
    await getTradableUniverse();
    if(generation!==this.generation) return;
    symbols = symbols.filter(s => isCachedBinanceCryptoContract(this.normalizeSymbol(s)));
    if (!symbols.length || quantEnvironment().id !== identity) return;
    const ws = getBinanceWebSocketClient();
    // 合并为每批最多 20 个 stream 的单帧 SUBSCRIBE（遵守 Binance 5 帧/秒硬限，根治 code=1008）
    const items: Array<{ channel: string; symbol: string; callback?: (payload: any) => void }> = [];
    for (const s of symbols) {
      const raw = this.denormalizeSymbol(s);
      if(this.callbacks.has(raw)) continue;
      const callback = (payload:any) => {
          if (this.callbacks.get(raw)===callback && generation===this.generation && identity === quantEnvironment().id && isCachedBinanceCryptoContract(this.normalizeSymbol(raw))) {
            this.handleTicker(raw, payload, ws.getPriceSource());
          }
      };
      this.callbacks.set(raw,callback);
      items.push({channel:"ticker",symbol:raw,callback});
      items.push({ channel: "markPrice", symbol: raw });
    }
    try {
      await ws.subscribeBatch(items, { batchSize: 20, batchDelayMs: 350, current:()=>generation===this.generation });
      if(generation!==this.generation) return;
      for (const s of symbols) this.subscribedSymbols.add(s);
      logger.info(`订阅 ${symbols.length} 个交易对（已合并帧分批节流，${Math.ceil(items.length / 20)} 帧）`);
    } catch (e) {
      if(generation===this.generation) await this.unsubscribe(symbols);
      logger.warn(`批量订阅 ${symbols.length} 个交易对失败`, e as any);
    }
  }

  async unsubscribe(symbols: string[]): Promise<void> {
    const ws = getBinanceWebSocketClient();
    const removed=new Map<string,(payload:any)=>void>();
    for (const s of symbols) {
      const raw = this.denormalizeSymbol(s);
      const callback=this.callbacks.get(raw);
      if(callback) removed.set(raw,callback);
      this.callbacks.delete(raw);
      this.subscribedSymbols.delete(s);
    }
    ws.releaseTickerCallbacks(removed);
    logger.info(`取消订阅 ${symbols.length} 个交易对`);
  }

  private handleTicker(rawSymbol: string, data: any, priceSource?: TickData['priceSource']): void {
    try {
      const symbol = this.normalizeSymbol(rawSymbol);
      const price = Number.parseFloat(String(data?.c ?? data?.lastPrice ?? 0));
      const volume = Number.parseFloat(String(data?.v ?? data?.volume ?? 0)); // 24h成交量（近似）
      const ts = Number.parseInt(String(data?.E ?? Date.now()), 10);
      const bid = Number.parseFloat(String(data?.b ?? data?.bestBid ?? ""));
      const ask = Number.parseFloat(String(data?.a ?? data?.bestAsk ?? ""));
      const tick: TickData = { symbol, price, volume, timestamp: ts, timeBasis:data?.E==null?"receipt":"exchange", priceSource,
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
    if (s.endsWith("USDT")) return `${s.replace(/_?USDT$/, "")}_USDT`;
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
