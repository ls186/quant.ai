const TTL_MS = 5 * 60_000;

// Reasons include dynamic RSI values. Keep exact keys for the full suppression
// interval and never extend it on a duplicate.
export class BlockedDecisionDedupe {
  private readonly entries = new Map<string, number>();
  private nextSweep = 0;
  private timer?: NodeJS.Timeout;

  accept(key: string, now: number): boolean {
    if (now >= this.nextSweep) this.sweep(now);
    const last = this.entries.get(key);
    if (last !== undefined && now - last < TTL_MS) return false;
    this.entries.set(key, now);
    if (!this.timer) {
      this.timer = setInterval(() => this.sweep(Date.now()), 60_000);
      this.timer.unref();
    }
    return true;
  }

  private sweep(now: number) {
    for (const [key, ts] of this.entries) {
      if (now - ts >= TTL_MS) this.entries.delete(key);
    }
    this.nextSweep = now + 60_000;
    if (!this.entries.size && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  getStats() {
    return { entries: this.entries.size, ttlMs: TTL_MS } as const;
  }
}
