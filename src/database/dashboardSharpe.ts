import { quantEnvironment } from "../quant/environment";
import type { Client } from "@libsql/client";

const cacheMs = 60_000;

export function createDashboardSharpeReader(db: Pick<Client, "execute">, clock = () => performance.now()) {
  let environment = quantEnvironment().id;
  let cached: { value: number; expiresAt: number } | undefined;
  let pending: Promise<number> | undefined;

  async function calculate(env: string) {
    const { rows } = await db.execute({
      sql: "SELECT total_value FROM account_history WHERE environment=? ORDER BY unixepoch(timestamp), id",
      args: [env],
    });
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
    const env = quantEnvironment().id;
    if (environment !== env) {
      environment = env;
      cached = pending = undefined;
    }
    if (cached && clock() < cached.expiresAt) return cached.value;
    pending ??= calculate(env).then(value => {
      if (env !== environment) return 0;
      cached = { value, expiresAt: clock() + cacheMs };
      return value;
    }).finally(() => { if (env === environment) pending = undefined; });
    return pending;
  };
}
