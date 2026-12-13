import type { Client, InValue } from "@libsql/client";

/** Risk readers must compare instants, including old +08:00 and new UTC fills. */
export async function readRecentCloseTrades(
  db: Client,
  filters: { symbol?: string; side?: "long" | "short"; riskProfile?: string } = {},
  limit = 1,
) {
  const where = ["type = 'close'"];
  const args: InValue[] = [];
  for (const key of ["symbol", "side"] as const) {
    if (filters[key]) { where.push(`${key} = ?`); args.push(filters[key]!); }
  }
  if (filters.riskProfile) {
    where.push(filters.riskProfile === "medium_term"
      ? "(risk_profile = ? OR risk_profile IS NULL OR risk_profile = '')" : "risk_profile = ?");
    args.push(filters.riskProfile);
  }
  const result = await db.execute({
    // Invalid timestamps come first so corrupt history cannot silently bypass a cooldown.
    sql: `SELECT id, side, pnl, strftime('%Y-%m-%dT%H:%M:%fZ', timestamp) AS timestamp
          FROM trades WHERE ${where.join(" AND ")}
          ORDER BY (julianday(timestamp) IS NULL) DESC, julianday(timestamp) DESC, id DESC LIMIT ?`,
    args: [...args, limit],
  });
  for (const row of result.rows) {
    if (!row.timestamp) throw new Error(`平仓记录 ${row.id} 的时间无效，修复后才能校验开仓冷却`);
  }
  return result.rows;
}
