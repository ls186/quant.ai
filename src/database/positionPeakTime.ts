import type { Client } from "@libsql/client";

export const positionPeakTimeMigration = {
  id: "20260920_positions_peak_time",
  description: "保存持仓盈利峰值的观察时间，重启后恢复移动止盈等待期",
  checksum: "positions:peak_pnl_at:v1",
  up: async (client: Pick<Client, "execute" | "executeMultiple">) => {
    const info = await client.execute("PRAGMA table_info(positions)");
    if (!info.rows.some(row => row.name === "peak_pnl_at")) {
      await client.execute("ALTER TABLE positions ADD COLUMN peak_pnl_at INTEGER");
    }
  },
};
