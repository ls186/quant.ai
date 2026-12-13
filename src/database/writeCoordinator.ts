import { realpathSync } from "node:fs";
import { resolveFileDatabasePath } from "./fileDatabase";
import { createLogger } from "../utils/loggerUtils";

const logger = createLogger({ name: "database-contention", level: "info" });
type Waiter = { grant: () => void; timer?: ReturnType<typeof setTimeout> };
type Queue = { waiting: Waiter[]; owner: string; ownerStack?: string };
const queues = new Map<string, Queue>();

export function databaseWriteKey(url: string): string | null {
  let file = resolveFileDatabasePath(url);
  if (!file) return null;
  try { file = realpathSync.native(file); } catch { /* New file: absolute path is sufficient. */ }
  return process.platform === "win32" ? file.toLowerCase() : file;
}

/** FIFO reservation covers the entire write transaction, across all local runtime clients. */
export async function acquireDatabaseWrite(key: string | null, operation: string, timeoutMs: number): Promise<() => void> {
  if (!key) return () => {};
  const ownerStack = new Error("Database writer acquired here").stack;
  let queue = queues.get(key);
  const started = performance.now();
  if (queue) {
    const current = queue;
    await new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { grant: resolve };
      waiter.timer = setTimeout(() => {
        const index = current.waiting.indexOf(waiter);
        if (index < 0) return;
        current.waiting.splice(index, 1);
        logger.warn({ operation, owner: current.owner, ownerStack: current.ownerStack, waitMs: Math.round(performance.now() - started), queued: current.waiting.length }, "数据库写队列等待超时，保留风控失败处理");
        reject(Object.assign(new Error("SQLITE_BUSY: database write queue timeout"), { code: "SQLITE_BUSY", rawCode: 5 }));
      }, timeoutMs);
      current.waiting.push(waiter);
    });
  } else {
    queue = { waiting: [], owner: operation };
    queues.set(key, queue);
  }
  const owned = queue;
  owned.owner = operation;
  owned.ownerStack = ownerStack;
  const acquired = performance.now();
  const slow = setTimeout(() => logger.warn({ operation, ownerStack: owned.ownerStack, heldMs: Math.round(performance.now() - acquired), queued: owned.waiting.length }, "数据库写事务持锁超过 1 秒，请检查事务范围"), 1000);
  slow.unref();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    clearTimeout(slow);
    const next = owned.waiting.shift();
    if (next) { clearTimeout(next.timer); next.grant(); }
    else queues.delete(key);
  };
}
