import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient as createLibsqlClient, type Client, type TransactionMode } from "@libsql/client";
import { createLogger } from "../utils/loggerUtils";
import { acquireDatabaseWrite, databaseWriteKey } from "./writeCoordinator";

export type { Client } from "@libsql/client";
const logger = createLogger({ name: "database-contention", level: "info" });

type LocalCall = "read" | "write" | "begin" | "commit" | "reconnect";

/** Local driver invocation time only. Do not count queue waits, awaited promises
 * or network calls as synchronous disk work. No SQL, arguments or paths retained. */
export class DatabaseCallWindow {
  private slowCallCount = 0;
  private readonly recentSlowCalls: { operation: LocalCall; durationMs: number; at: string }[] = [];
  constructor(private readonly now = () => performance.now()) {}

  measure<T>(operation: LocalCall, run: () => T): T {
    const start = this.now();
    try { return run(); }
    finally {
      const durationMs = this.now() - start;
      if (durationMs >= 100) {
        this.slowCallCount++;
        this.recentSlowCalls.push({ operation, durationMs: Math.round(durationMs), at: new Date().toISOString() });
        if (this.recentSlowCalls.length > 8) this.recentSlowCalls.shift();
      }
    }
  }

  snapshot() {
    return { slowCallCount: this.slowCallCount, recentSlowCalls: this.recentSlowCalls.map(item => ({ ...item })) };
  }
}

const localCalls = new DatabaseCallWindow();
export const getLocalDatabaseTimings = () => localCalls.snapshot();

const STRIP_LEADING_SQL_COMMENTS_RE = /^(?:\s|--[^\r\n]*(?:\r?\n|$)|\/\*[\s\S]*?\*\/)*/;
const SQL_COMMENTS_AND_STRINGS_RE = /--[^\r\n]*(?:\r?\n|$)|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'/g;
const SQL_COMMENTS_ONLY_RE = /--[^\r\n]*(?:\r?\n|$)|\/\*[\s\S]*?\*\//g;
const MUTATING_CTE_KEYWORD_RE = /\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|ATTACH|DETACH|VACUUM|REINDEX|PRAGMA)\b/i;
const MUTATING_PRAGMA_RE = /^PRAGMA\s+(?:[a-z0-9_]+\.)?(wal_checkpoint|incremental_vacuum|optimize|shrink_memory|analysis_limit)\b/i;

/**
 * 判断单条 SQL 是否为严格只读查询，允许绕过单写队列并发读取（WAL 模式下读写不阻塞）。
 * 支持 SELECT / EXPLAIN、纯读 CTE（WITH ... SELECT 且不含写关键字）以及无副作用的只读 PRAGMA。
 */
export function isReadOnlySql(sql: string): boolean {
  const leadingSql = sql.replace(STRIP_LEADING_SQL_COMMENTS_RE, "");
  if (!leadingSql) return false;
  const sanitized = leadingSql.replace(SQL_COMMENTS_AND_STRINGS_RE, " ");
  // 拒绝多语句拼接（防御只读前缀后拼接写语句）
  if (/;\s*\S/.test(sanitized)) return false;
  if (/^(SELECT|EXPLAIN)\b/i.test(leadingSql)) return true;
  if (/^WITH\b/i.test(leadingSql)) {
    return /\bSELECT\b/i.test(sanitized) && !MUTATING_CTE_KEYWORD_RE.test(sanitized);
  }
  if (/^PRAGMA\b/i.test(leadingSql)) {
    const noComments = leadingSql.replace(SQL_COMMENTS_ONLY_RE, " ").trim();
    return !/=/.test(noComments) && !MUTATING_PRAGMA_RE.test(noComments);
  }
  return false;
}

/** Yield the event loop: synchronous busy_timeout prevents local lock owners from progressing. */
async function waitForLock<T>(operation: string, timeoutMs: number, run: () => Promise<T>): Promise<T> {
  const started = performance.now();
  let attempts = 0;
  for (;;) {
    try { return await run(); }
    catch (error) {
      // A stale WAL snapshot requires rollback/revalidation, never a statement retry.
      const failure = error as { code?: string; rawCode?: number };
      if (failure?.code !== "SQLITE_BUSY" || (failure.rawCode !== undefined && failure.rawCode !== 5)) throw error;
      const remaining = timeoutMs - (performance.now() - started);
      if (remaining <= 0) {
        logger.warn({ operation, attempts, waitMs: Math.round(performance.now() - started) }, "数据库锁等待超时，保留原错误和风控失败处理");
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(remaining, 10 * 2 ** Math.min(attempts++, 4))));
    }
  }
}

function ensureLocalDatabaseParentDir(url: string): void {
  if (!url || !url.startsWith("file:")) return;
  const raw = url.slice(5);
  if (!raw || raw === ":memory:" || raw.startsWith(":memory:?")) return;
  const withoutQuery = raw.split("?", 1)[0];
  let fsPath: string;
  if (url.startsWith("file://")) {
    try {
      fsPath = fileURLToPath(url.split("?", 1)[0]);
    } catch {
      fsPath = withoutQuery;
    }
  } else {
    fsPath = withoutQuery;
  }
  const parentDir = path.dirname(path.resolve(fsPath));
  if (parentDir && !fs.existsSync(parentDir)) {
    fs.mkdirSync(parentDir, { recursive: true });
  }
}

/** Local SQLite operations only. Never retries a business callback, exchange call or transaction body. */
export function createClient(config: Parameters<typeof createLibsqlClient>[0]): Client {
  ensureLocalDatabaseParentDir(config.url);
  const client = createLibsqlClient(config);
  if (client.protocol !== "file") return client;
  const writeKey = databaseWriteKey(config.url);
  const timeoutMs = Number(process.env.DATABASE_BUSY_RETRY_MS ?? 5000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 30000) {
    client.close();
    throw new Error("DATABASE_BUSY_RETRY_MS must be an integer between 0 and 30000");
  }
  const execute = client.execute.bind(client);
  const transaction = client.transaction.bind(client);
  const reconnect = client.reconnect.bind(client);
  async function writing<T>(operation: string, run: () => Promise<T>): Promise<T> {
    const release = await acquireDatabaseWrite(writeKey, operation, timeoutMs);
    try { return await run(); } finally { release(); }
  }
  let tail: Promise<unknown> = Promise.resolve();
  let synchronousApplied = process.env.DATABASE_SYNCHRONOUS?.toUpperCase() === "FULL";
  let walAutoCheckpointApplied = false;
  const configuredCheckpointPages = Number(process.env.DATABASE_WAL_AUTOCHECKPOINT ?? 1000);
  const walAutoCheckpointPages =
    Number.isSafeInteger(configuredCheckpointPages) && configuredCheckpointPages >= 100 && configuredCheckpointPages <= 20000
      ? configuredCheckpointPages
      : 1000;
  // Serialize each native attempt (not the retry delay or a detached transaction).
  // Otherwise reconnecting after one failure could close a concurrent operation's connection.
  function attempt<T>(operation: LocalCall, run: () => T | Promise<T>): Promise<T> {
    const pending = tail.then(async () => {
      if (client.closed) throw new Error("Database client is closed");
      if (!synchronousApplied) {
        try {
          await execute("PRAGMA synchronous=NORMAL");
          synchronousApplied = true;
        } catch {
          // Best-effort WAL tuning; retry on a later call without disrupting callers.
        }
      }
      if (!walAutoCheckpointApplied) {
        try {
          await execute(`PRAGMA wal_autocheckpoint=${walAutoCheckpointPages}`);
          walAutoCheckpointApplied = true;
        } catch {
          // Best-effort WAL autocheckpoint tuning; never disrupt callers.
        }
      }
      try { return await localCalls.measure(operation, run); }
      catch (error) {
        // libsql 0.5.22 can retain native statement state after BUSY, even when ROLLBACK
        // says no transaction is active. Never reuse that idle connection for another write.
        if ((error as { code?: string })?.code === "SQLITE_BUSY" && !client.closed) {
          await reconnect();
          synchronousApplied = process.env.DATABASE_SYNCHRONOUS?.toUpperCase() === "FULL";
          walAutoCheckpointApplied = false;
        }
        throw error;
      }
    });
    tail = pending.catch(() => {});
    return pending;
  }
  client.execute = ((...args: Parameters<Client["execute"]>) => {
    const input = args[0] as string | { sql: string };
    const sql = typeof input === "string" ? input : input.sql;
    const leadingSql = sql.replace(STRIP_LEADING_SQL_COMMENTS_RE, "");
    if (/^(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(leadingSql)) {
      return Promise.reject(new Error("Use client.transaction() for transaction control so the database write reservation covers its lifetime"));
    }
    const read = isReadOnlySql(sql);
    const run = () => waitForLock("execute", timeoutMs, () => attempt(read ? "read" : "write", () => execute(...args)));
    // Only unambiguous reads bypass the writer queue (SELECT/EXPLAIN, read-only WITH CTE, read-only PRAGMA).
    // All writes, mutating CTEs/PRAGMAs and unknown SQL conservatively reserve the writer queue.
    return read ? run() : writing("execute", run);
  }) as Client["execute"];
  client.transaction = async (mode?: TransactionMode) => {
    const release = mode === "read" ? () => {} : await acquireDatabaseWrite(writeKey, "transaction", timeoutMs);
    let tx: Awaited<ReturnType<Client["transaction"]>>;
    try { tx = await waitForLock("transaction.begin", timeoutMs, () => attempt("begin", () => transaction(mode))); }
    catch (error) { release(); throw error; }
    const rollback = tx.rollback.bind(tx), close = tx.close.bind(tx);
    // A read transaction must not silently become an uncoordinated writer.
    if (mode === "read") {
      try { await tx.execute("PRAGMA query_only=ON"); }
      catch (error) { close(); throw error; }
    }
    const releaseIfClosed = () => { if (tx.closed) release(); };
    // Native exec finalizes a failed COMMIT; the driver's prepared COMMIT retains a busy
    // statement and can keep the database locked even after rollback/close until GC.
    tx.commit = async () => {
      try { await waitForLock("transaction.commit", timeoutMs, () => localCalls.measure("commit", () => tx.executeMultiple("COMMIT"))); }
      finally { releaseIfClosed(); }
    };
    tx.rollback = async () => { try { await rollback(); } finally { releaseIfClosed(); } };
    tx.close = () => { try { close(); } finally { releaseIfClosed(); } };
    return tx;
  };
  // Acquire the write reservation before executing a default batch, avoiding read-to-write
  // upgrade races. Read-only callers can explicitly request "read".
  // Only BEGIN/COMMIT may wait. Never replay the body: cleanup can fail after COMMIT,
  // and a rollback failure does not prove that replaying the writes is safe.
  client.batch = async (statements, mode = "write") => {
    const tx = await client.transaction(mode);
    let committed = false;
    let failure: unknown;
    let failed = false;
    try {
      const results = await tx.batch(statements.map(stmt => Array.isArray(stmt) ? { sql: stmt[0], args: stmt[1] ?? [] } : stmt));
      await tx.commit();
      committed = true;
      return results;
    } catch (error) {
      failed = true;
      failure = error;
      throw error;
    } finally {
      try { tx.close(); }
      catch (cleanupError) {
        // Do not expose SQLITE_BUSY as the top-level code: callers must not retry
        // a committed batch or one whose rollback could not be established.
        throw new AggregateError(failed ? [failure, cleanupError] : [cleanupError],
          `Database batch cleanup failed (${committed ? "committed" : "rollback unconfirmed"}); do not replay`);
      }
    }
  };
  // Transaction statements and business callbacks are never retried.
  // Scripts may commit partially, so executeMultiple/migrate are serialized but never retried.
  const executeMultiple = client.executeMultiple.bind(client), migrate = client.migrate.bind(client);
  client.executeMultiple = sql => writing("executeMultiple", () => attempt("write", () => executeMultiple(sql)));
  client.migrate = stmts => writing("migrate", () => attempt("write", () => migrate(stmts)));
  client.reconnect = () => attempt("reconnect", reconnect);
  return client;
}
