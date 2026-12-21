import { createLogger } from "../../utils/loggerUtils";
import { getGateWebSocketClient } from "../../services/gateWebSocket";
import { publicPriceSource } from "../../services/marketPriceSource";
import { scannerEventBus } from "../utils/eventBus";
import type { TickData } from "../types";

const logger = createLogger({
  name: "gate-ws-stream",
  level: "info",
});

export class GateWebSocketStream {
  private generation=0;
  private readonly wsClient = getGateWebSocketClient();
  private readonly subscribedContracts = new Set<string>();
  private readonly callbacks = new Map<string, (data: any) => void>();

  async connect(): Promise<void> {
    await this.wsClient.connect();
  }

  disconnect(): void {
    this.generation++;
    for (const [contract, cb] of this.callbacks.entries()) {
      this.wsClient.unsubscribeTicker(contract, cb);
    }
    this.callbacks.clear();
    this.subscribedContracts.clear();
  }

  async subscribe(symbols: string[]): Promise<void> {
    const generation=this.generation;
    const contracts = symbols
      .map((s) => {
        const upper = String(s || "").trim().toUpperCase();
        return upper.endsWith("_USDT") ? upper : `${upper.replace(/[_-]?USDT$/i, "")}_USDT`;
      })
      .filter((c) => !this.subscribedContracts.has(c));
    if (!contracts.length) return;

    try {
      await this.wsClient.connect();
      for (const contract of contracts) {
        if(generation!==this.generation) return;
        const cb = (item:any)=>{if(generation===this.generation) this.handleTicker(item,contract);};
        this.callbacks.set(contract, cb);
        this.subscribedContracts.add(contract);
        await this.wsClient.subscribeTicker(contract, cb);
      }
    } catch (err) {
      logger.warn("Gate 扫描器 WS 订阅失败（降级 REST 轮询）:", err);
    }
  }

  unsubscribe(symbols: string[]): void {
    for (const s of symbols) {
      const upper = String(s || "").trim().toUpperCase();
      const contract = upper.endsWith("_USDT") ? upper : `${upper.replace(/[_-]?USDT$/i, "")}_USDT`;
      const cb = this.callbacks.get(contract);
      if (cb) {
        this.wsClient.unsubscribeTicker(contract, cb);
        this.callbacks.delete(contract);
      }
      this.subscribedContracts.delete(contract);
    }
  }

  private handleTicker(item: any, contract: string): void {
    const price = parseFloat(item?.last || "0");
    if (!Number.isFinite(price) || price <= 0) return;
    const quoteVol = parseFloat(item?.volume_24h_quote);
    const ts = Date.now();
    const tick: TickData = {
      symbol: contract,
      price,
      priceSource: publicPriceSource(this.wsClient.getWsUrl()),
      volume: Number.isFinite(quoteVol) ? quoteVol : 0,
      quoteVolume24h: Number.isFinite(quoteVol) ? quoteVol : undefined,
      quoteVolume24hAt: ts,
      quoteVolume24hSource: "gate:ws:volume_24h_quote",
      timestamp: ts,timeBasis:"receipt",
      bid: parseFloat(item?.highest_bid) || undefined,
      ask: parseFloat(item?.lowest_ask) || undefined,
    };
    scannerEventBus.emit("market:tick", tick);
  }
}
