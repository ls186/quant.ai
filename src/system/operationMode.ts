/**
 * 运行模式管理模块（Operation Mode）
 * 负责读取与写入系统当前模式：`trading_loop` 或 `market_scanner`
 * 并通过事件总线通知其他模块模式已更新
 */
import { createClient } from "../database/runtimeClient";
import { scannerEventBus } from "../scanner/utils/eventBus";
import { createLogger } from "../utils/loggerUtils";

const logger = createLogger({ name: "operation-mode", level: "info" });

// 支持的运行模式类型
export type OperationMode = "trading_loop" | "market_scanner";

// 数据库客户端（与系统其他模块保持一致的 DATABASE_URL 环境变量）
const dbClient = createClient({
  url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

// 缓存当前模式，减少频繁读库
let cachedMode: OperationMode | null = null;

/**
 * 读取当前运行模式
 * 若未设置或值非法，默认返回 `market_scanner`
 */
export async function getOperationMode(): Promise<OperationMode> {
  if (cachedMode) return cachedMode;
  const res = await dbClient.execute({
    sql: "SELECT value FROM system_config WHERE key = ?",
    args: ["operation_mode"],
  });
  cachedMode ??= res.rows[0]?.value === "trading_loop" ? "trading_loop" : "market_scanner";
  return cachedMode;
}

/**
 * 设置运行模式并持久化到数据库
 * 同时通过事件总线发射 `config:scanner_updated` 通知订阅者刷新状态
 */
export async function setOperationMode(mode: OperationMode): Promise<OperationMode> {
  await dbClient.execute({
    sql: "INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)",
    args: ["operation_mode", mode, new Date().toISOString()],
  });
  cachedMode = mode;
  logger.info(`运行模式已更新为: ${mode}`);
  try {
    scannerEventBus.emit("config:scanner_updated");
  } catch (error) {
    logger.warn({ error }, "运行模式已保存，配置变更通知失败");
  }
  return mode;
}

/**
 * 清除内存缓存（用于调试或强制从数据库刷新）
 */
export function resetOperationModeCache() {
  cachedMode = null;
}
