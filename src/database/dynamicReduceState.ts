import type { Client } from "@libsql/client";

export const dynamicReduceStateMigration = {
  id: "20260920_dynamic_reduce_state",
  description: "持久化动态减仓成交状态与冷却时间，恢复不依赖监控器启动顺序",
  checksum: "positions:dynamic_reduce_at,loss_reduce_recovery_pending,loss_reduce_realized_pnl:v1",
  up: async (client: Pick<Client, "execute" | "executeMultiple">) => {
    const columns = new Set((await client.execute("PRAGMA table_info(positions)")).rows.map(row => row.name));
    for (const [name, type] of [
      ["dynamic_reduce_at", "INTEGER"],
      ["loss_reduce_recovery_pending", "INTEGER DEFAULT 0"],
      ["loss_reduce_realized_pnl", "REAL DEFAULT 0"],
    ]) if (!columns.has(name)) await client.execute(`ALTER TABLE positions ADD COLUMN ${name} ${type}`);
  },
};
