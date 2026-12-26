import { quantEnvironment } from "../quant/environment";
import { ACCOUNT_SEED_KEY } from "./accountHistorySeed";
import type { Client } from "@libsql/client";

const durations = { "24h": 86400000, "7d": 7 * 86400000, "30d": 30 * 86400000 };
export type EquityRange = keyof typeof durations | "all";
export function parseEquityRange(value: string): EquityRange {
  if (value !== "all" && !Object.hasOwn(durations, value)) throw new Error("range 仅支持 24h、7d、30d、all");
  return value as EquityRange;
}

/** Unmarked legacy rows may be genuine exchange observations, even when they look like seeds. */
export async function findConfiguredAccountHistorySeed(db: Pick<Client, "execute">, _initialBalance?: number) {
  const result = await db.execute({ sql: `SELECT h.id FROM account_history h
    JOIN system_config c ON c.key=? AND h.id=c.value AND h.timestamp=c.updated_at
    WHERE h.id=(SELECT MIN(id) FROM account_history)`, args: [ACCOUNT_SEED_KEY] });
  return result.rows[0] ? Number(result.rows[0].id) : null;
}

/** Bound the response, not the history: retain first/last and both extrema in every bucket. */
export async function readAccountHistoryRange(db: Pick<Client, "execute">, range: EquityRange, now = Date.now(), excludedId: number | null = null) {
  const env = quantEnvironment().id;
  let startMs = range === "all" ? now : now - durations[range];
  if (range === "all") {
    const bounds = await db.execute({sql: `SELECT
      (SELECT timestamp FROM account_history WHERE environment=? AND julianday(timestamp)<=julianday(?) AND id IS NOT ? ORDER BY julianday(timestamp),id LIMIT 1) AS first_at,
      (SELECT timestamp FROM account_history WHERE environment=? AND julianday(timestamp)<=julianday(?) AND id IS NOT ? ORDER BY julianday(timestamp) DESC,id DESC LIMIT 1) AS last_at`,
      args:[env,new Date(now).toISOString(),excludedId,env,new Date(now).toISOString(),excludedId]});
    if (bounds.rows[0]?.first_at && bounds.rows[0]?.last_at) {
      startMs = Date.parse(String(bounds.rows[0].first_at));
      now = Date.parse(String(bounds.rows[0].last_at));
    }
  }
  const start = new Date(startMs).toISOString(), end = new Date(now).toISOString();
  const bucketSeconds = Math.max(1, Math.ceil((now-startMs)/1000/180));
  const columns = await db.execute("PRAGMA table_info(account_history)");
  const wallet = columns.rows.some(row => row.name === "wallet_balance_usdt") ? "wallet_balance_usdt" : "NULL";
  const result = await db.execute({sql: `WITH filtered AS (
    SELECT id,timestamp,total_value,unrealized_pnl,return_percent,${wallet} AS wallet,julianday(timestamp) AS instant,
      CAST((unixepoch(timestamp)-unixepoch(?)) / ? AS INTEGER) AS bucket
    FROM account_history WHERE environment=? AND julianday(timestamp)>=julianday(?) AND julianday(timestamp)<=julianday(?) AND id IS NOT ?
  ), bounds AS (
    SELECT bucket,MIN(instant) first_at,MAX(instant) last_at,MIN(total_value) low,MAX(total_value) high,
      MIN(wallet) wallet_low,MAX(wallet) wallet_high
    FROM filtered GROUP BY bucket
  ), selected AS (
    SELECT f.bucket,MIN(CASE WHEN f.instant=b.first_at THEN f.id END) first_id,
      MAX(CASE WHEN f.instant=b.last_at THEN f.id END) last_id,
      MIN(CASE WHEN f.total_value=b.low THEN f.id END) low_id,
      MIN(CASE WHEN f.total_value=b.high THEN f.id END) high_id,
      MIN(CASE WHEN f.wallet=b.wallet_low THEN f.id END) wallet_low_id,
      MAX(CASE WHEN f.wallet=b.wallet_high THEN f.id END) wallet_high_id
    FROM filtered f JOIN bounds b ON f.bucket=b.bucket GROUP BY f.bucket
  ) SELECT timestamp,total_value,unrealized_pnl,return_percent,${wallet} AS wallet FROM account_history
    WHERE id IN (SELECT first_id FROM selected UNION SELECT last_id FROM selected
      UNION SELECT low_id FROM selected UNION SELECT high_id FROM selected
      UNION SELECT wallet_low_id FROM selected UNION SELECT wallet_high_id FROM selected)
    ORDER BY julianday(timestamp),id`,
    args: [start,bucketSeconds,env,start,end,excludedId]});
  return { range, start, end, bucketSeconds, sampling: "first_last_min_max", timezone: "Asia/Shanghai",
    history: result.rows.map(row => ({timestamp: String(row.timestamp),totalValue: Number(row.total_value),
      walletBalanceUsdt: row.wallet === null ? null : Number(row.wallet),
      unrealizedPnl: row.unrealized_pnl === null ? null : Number(row.unrealized_pnl),returnPercent: Number(row.return_percent)})) };
}
