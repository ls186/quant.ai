import type { Client } from "@libsql/client";
import { createClient } from "./runtimeClient";
import { ensureFileDatabasePathSync, resolveFileDatabasePath } from "./fileDatabase";
import { createLogger } from "../utils/loggerUtils";

const logger = createLogger({ name: "database-wal", level: "info" });

export type WalCheckpointMode = "PASSIVE" | "FULL" | "RESTART" | "TRUNCATE";

export interface WalCheckpointResult {
  mode: WalCheckpointMode;
  busy: number;
  log: number;
  checkpointed: number;
}

/** Run before business imports. WAL persists in the database; never downgrade durability. */
export async function ensureDatabaseWal(url: string): Promise<void> {
  if (!resolveFileDatabasePath(url)) return;
  ensureFileDatabasePathSync(url);
  const client = createClient({ url });
  try {
    // 仅对全新空库（0 张业务表）自动启用 auto_vacuum=INCREMENTAL，确保后续增量回收生效且不触发存量库在线 VACUUM 停顿
    try {
      const tableCount = Number((await client.execute("SELECT COUNT(*) AS n FROM sqlite_master")).rows[0]?.n ?? 0);
      if (tableCount === 0) {
        const currentAutoVacuum = Number((await client.execute("PRAGMA auto_vacuum")).rows[0]?.auto_vacuum ?? 0);
        if (currentAutoVacuum !== 2) {
          const pageCount = Number((await client.execute("PRAGMA page_count")).rows[0]?.page_count ?? 0);
          await client.executeMultiple(
            pageCount > 0 ? "PRAGMA auto_vacuum=INCREMENTAL; VACUUM;" : "PRAGMA auto_vacuum=INCREMENTAL",
          );
        }
      }
    } catch {
      // 非阻断：继续执行 WAL 校验，保留原始锁错误传播语义
    }

    // Use native exec for the mode change: a BUSY prepared PRAGMA can retain
    // native statement state in libsql 0.5.22, just like a prepared COMMIT.
    await client.executeMultiple("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=1000;");
    const result = await client.execute("PRAGMA journal_mode");
    if (String(result.rows[0]?.journal_mode).toLowerCase() !== "wal") {
      throw new Error("Database WAL activation failed; refusing to start trading");
    }
    const autoVacuum = Number((await client.execute("PRAGMA auto_vacuum")).rows[0]?.auto_vacuum ?? 0);
    logger.info({ autoVacuum }, "数据库 WAL 模式已验证");
  } finally { client.close(); }
}

/**
 * 触发非阻塞/受控 WAL 检查点，限制 `-wal` 文件无限膨胀并将已提交页回写主库。
 */
export async function checkpointWal(
  db: Pick<Client, "execute">,
  mode: WalCheckpointMode = "PASSIVE",
): Promise<WalCheckpointResult> {
  const safeMode: WalCheckpointMode =
    mode === "FULL" || mode === "RESTART" || mode === "TRUNCATE" ? mode : "PASSIVE";
  const res = await db.execute(`PRAGMA wal_checkpoint(${safeMode})`);
  const row = (res.rows[0] ?? {}) as Record<string, unknown>;
  return {
    mode: safeMode,
    busy: Number(row.busy ?? 0),
    log: Number(row.log ?? 0),
    checkpointed: Number(row.checkpointed ?? 0),
  };
}
