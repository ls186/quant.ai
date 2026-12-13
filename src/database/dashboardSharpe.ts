import type { Client } from "@libsql/client";

const cacheMs = 60_000;

export function createDashboardSharpeReader(db: Pick<Client, "execute">, clock = () => performance.now()) {
  let cached: { value: number; expiresAt: number } | undefined;
  let pending: Promise<number> | undefined;

  async function calculate() {
    // The deployed planner can choose the narrower time index and read the whole
    // account table. This projection needs only the existing covering index.
    const { rows } = await db.execute(
      "SELECT total_value FROM account_history INDEXED BY idx_account_history_stats_instant ORDER BY julianday(timestamp) ASC, id ASC",
    );
    const returns: number[] = [];
    for (let i = 1; i < rows.length; i++) {
      const prev = Number.parseFloat(String(rows[i - 1].total_value || "0"));
      const curr = Number.parseFloat(String(rows[i].total_value || "0"));
      if (prev > 0) returns.push((curr - prev) / prev);
    }
    if (returns.length < 2) return 0;
    const average = returns.reduce((sum, value) => sum + value, 0) / returns.length;
    const deviation = Math.sqrt(returns.reduce((sum, value) => sum + Math.pow(value - average, 2), 0) / returns.length);
    const sharpe = deviation === 0 ? (average > 0 ? 10 : 0) : average / deviation;
    return Number.isFinite(sharpe) ? sharpe : 0;
  }

  return async () => {
    if (cached && clock() < cached.expiresAt) return cached.value;
    pending ??= calculate().then(value => {
      cached = { value, expiresAt: clock() + cacheMs };
      return value;
    }).finally(() => { pending = undefined; });
    return pending;
  };
}
