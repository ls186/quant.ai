import { createClient } from "./runtimeClient";
import { ensureFileDatabasePathSync, resolveFileDatabasePath } from "./fileDatabase";
import { createLogger } from "../utils/loggerUtils";

const logger = createLogger({ name: "database-wal", level: "info" });

/** Run before business imports. WAL persists in the database; never downgrade durability. */
export async function ensureDatabaseWal(url: string): Promise<void> {
  if (!resolveFileDatabasePath(url)) return;
  ensureFileDatabasePathSync(url);
  const client = createClient({ url });
  try {
    // Use native exec for the mode change: a BUSY prepared PRAGMA can retain
    // native statement state in libsql 0.5.22, just like a prepared COMMIT.
    await client.executeMultiple("PRAGMA journal_mode=WAL");
    const result = await client.execute("PRAGMA journal_mode");
    if (String(result.rows[0]?.journal_mode).toLowerCase() !== "wal") {
      throw new Error("Database WAL activation failed; refusing to start trading");
    }
    logger.info("数据库 WAL 模式已验证");
  } finally { client.close(); }
}
