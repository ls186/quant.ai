import type { Client } from "@libsql/client";

// Keep the ledger intact; expression indexes support mixed historical timezone formats.
export const chronologicalIndexesMigration = {
  id: "20260920_chronological_history_indexes",
  description: "按实际时间查询成交、账户和决策历史，保留原始时间文本",
  checksum: "chronological-history-indexes:v1",
  up: async (db: Pick<Client, "execute" | "executeMultiple">) => {
    for (const sql of [
      "CREATE INDEX IF NOT EXISTS idx_trades_instant ON trades(julianday(timestamp) DESC, id DESC)",
      "CREATE INDEX IF NOT EXISTS idx_trades_close_instant ON trades(type, (julianday(timestamp) IS NULL) DESC, julianday(timestamp) DESC, id DESC)",
      "CREATE INDEX IF NOT EXISTS idx_trades_profile_close_instant ON trades(symbol, side, type, risk_profile, (julianday(timestamp) IS NULL) DESC, julianday(timestamp) DESC, id DESC)",
      "CREATE INDEX IF NOT EXISTS idx_account_history_instant ON account_history(julianday(timestamp) DESC, id DESC)",
      "CREATE INDEX IF NOT EXISTS idx_agent_decisions_instant ON agent_decisions(julianday(timestamp) DESC, id DESC)",
    ]) await db.execute(sql);
  },
};
