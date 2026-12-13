import { performance } from "node:perf_hooks";
import { createLogger } from "../utils/loggerUtils";
import { settleAiForecasts, type ConfirmForecastClose } from "./aiForecast";
import { ClosedRegimeCoverageError } from "../utils/closedRegimeCandles";

const logger = createLogger({name:"quant-forecast",level:"info"});

/** Only analytical evidence work belongs here. Order execution must retain its own awaited locks. */
export class ForecastWorkQueue {
  private pending = new Map<string, () => Promise<void>>();
  private running?: Promise<void>;
  private stats = {completed:0,errors:0,merged:0,dropped:0,lastDurationMs:0,lastError:""};
  constructor(private onError: (error: unknown, key: string) => void, private capacity = 128) {}

  enqueue(key: string, work: () => Promise<void>) {
    if (this.pending.has(key)) this.stats.merged++;
    else if (this.pending.size >= this.capacity) { this.stats.dropped++; return; }
    this.pending.set(key, work);
    this.start();
  }

  private start() {
    if (!this.running) this.running = this.drain().finally(() => {
      this.running = undefined;
      if (this.pending.size) this.start();
    });
  }

  private async drain() {
    while (this.pending.size) {
      await new Promise<void>(resolve => setImmediate(resolve));
      const [key, work] = this.pending.entries().next().value!;
      this.pending.delete(key);
      const started = performance.now();
      try { await work(); this.stats.lastError = ""; }
      catch (error) { this.stats.errors++; this.stats.lastError = String(error); this.onError(error, key); }
      finally { this.stats.completed++; this.stats.lastDurationMs = performance.now() - started; }
    }
  }

  async whenIdle() { while (this.running) await this.running; }
  getStats() { return {...this.stats,running:!!this.running,pending:this.pending.size}; }
}

const queue = new ForecastWorkQueue((error, key) => logger.warn({
  forecast: key,
  ...(error instanceof ClosedRegimeCoverageError ? {
    expectedOpen: error.expectedOpen, latestOpen: error.latestOpen, closedCandles: error.closedCandles,
  } : {}),
}, `AI 方向预测核验未完成: ${String(error)}`));
let hourlyReads = 0;
let minuteReads = 0;
export const aiForecastWorkStats = () => ({...queue.getStats(),hourlyReads,minuteReads});
export function scheduleAiForecasts(symbol: string, source: string, hourly: (observedAt: number) => Promise<unknown[]>, isCurrent: () => boolean, confirmClose?: ConfirmForecastClose) {
  queue.enqueue(`${source}:${symbol}`, async () => {
    if (!isCurrent()) return;
    const observedAt = Date.now();
    await settleAiForecasts(symbol, source, async () => {
      if (!isCurrent()) return;
      hourlyReads++;
      const candles = await hourly(observedAt);
      if (isCurrent()) return candles;
    }, observedAt, undefined, confirmClose && (async closeAt => {
      if (!isCurrent()) return;
      minuteReads++;
      const price = await confirmClose(closeAt);
      if (isCurrent()) return price;
    }));
  });
}
