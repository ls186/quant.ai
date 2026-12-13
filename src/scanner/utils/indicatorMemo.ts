import { candleDurationMs } from "../../utils/candleTiming";
import { scannerMarketSource } from "../../services/scannerMarketSource";

export function indicatorMemoKey(symbol: string, timeframe: string, parameters: unknown): string {
  const exchange=(process.env.EXCHANGE || "gate").toLowerCase();
  return JSON.stringify([exchange,process.env[`${exchange.toUpperCase()}_USE_TESTNET`],scannerMarketSource(),symbol,timeframe,parameters]);
}

/** Derived values share the input window's expiry and have a bounded LRU lifetime. */
export class IndicatorMemo<T> {
  private values=new Map<string,{value:T;createdAt:number;expiresAt:number}>();
  constructor(private configuredCapacity?: number) {}
  private get capacity() { return this.configuredCapacity ?? Math.max(1,Number.parseInt(process.env.MARKET_INDICATOR_CACHE_MAX_ENTRIES || "2048") || 2048); }
  private trim() { while(this.values.size>this.capacity)this.values.delete(this.values.keys().next().value!); }
  get(key: string, now: number): T | undefined {
    this.trim();
    const entry=this.values.get(key);
    if(!entry)return;
    if(now < entry.createdAt || now >= entry.expiresAt){this.values.delete(key);return;}
    this.values.delete(key);this.values.set(key,entry);
    return entry.value;
  }
  set(key: string, timeframe: string, now: number, ttl: number, value: T) {
    const duration=candleDurationMs(timeframe);
    const boundary=duration?(Math.floor(now/duration)+1)*duration:Infinity;
    this.values.delete(key);
    this.values.set(key,{value,createdAt:now,expiresAt:Math.min(now+ttl,boundary)});
    this.trim();
  }
}
