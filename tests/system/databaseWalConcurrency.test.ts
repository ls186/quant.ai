import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { createClient as rawClient } from "@libsql/client";
import { createClient } from "../../src/database/runtimeClient";
import { ensureDatabaseWal } from "../../src/database/wal";
import { databaseWriteKey } from "../../src/database/writeCoordinator";
import { fileURLToPath, pathToFileURL } from "node:url";
import { recordNativeProtectionFailure, NativeProtectionError } from "../../src/services/nativeProtectionFailure";

const url = process.env.DATABASE_URL!;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
process.env.DATABASE_BUSY_RETRY_MS = "1500";
// WAL activation cannot silently continue in DELETE mode when a reader prevents conversion.
const blockedUrl = url.replace(/\.db$/, "-blocked.db");
const blocker = rawClient({ url: blockedUrl });
await blocker.execute("CREATE TABLE probe(id INTEGER)");
const blockerRead = await blocker.transaction("read");
await blockerRead.execute("SELECT * FROM probe");
process.env.DATABASE_BUSY_RETRY_MS = "30";
try { await assert.rejects(ensureDatabaseWal(blockedUrl), { code: "SQLITE_BUSY" }); }
finally { blockerRead.close(); blocker.close(); }
await ensureDatabaseWal(blockedUrl);
process.env.DATABASE_BUSY_RETRY_MS = "1500";
await ensureDatabaseWal(url);
await ensureDatabaseWal(url); // Persistent and idempotent, including existing databases.
const db = createClient({ url });
const alias = pathToFileURL(fileURLToPath(url)).href;
assert.equal(databaseWriteKey(url), databaseWriteKey(alias));
const clients = Array.from({ length: 12 }, (_, i) => createClient({ url: i % 2 ? alias : url }));
try {
  assert.equal((await db.execute("PRAGMA journal_mode")).rows[0].journal_mode, "wal");
  await assert.rejects(db.execute("/* manual */ -- unsupported\n BEGIN IMMEDIATE"), /client.transaction/);
  await db.executeMultiple("CREATE TABLE counter(id INTEGER PRIMARY KEY,n INTEGER); INSERT INTO counter VALUES(1,0); CREATE TABLE audit(id TEXT PRIMARY KEY);");
  await db.execute("CREATE TABLE system_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT)");
  const snapshot = await db.transaction("read");
  assert.equal((await snapshot.execute("SELECT n FROM counter")).rows[0].n, 0);
  const started = performance.now();
  let reads = 0;
  await Promise.all([
    ...clients.map(async (client, worker) => {
      for (let i = 0; i < 40; i++) {
        const tx = await client.transaction("write");
        try {
          const n = Number((await tx.execute("SELECT n FROM counter")).rows[0].n);
          await pause(1); // Deliberately overlap writers; read-modify-write must remain atomic.
          await tx.execute({ sql: "UPDATE counter SET n=?", args: [n + 1] });
          await tx.execute({ sql: "INSERT INTO audit VALUES(?)", args: [`${worker}:${i}`] });
          await tx.commit();
        } finally { tx.close(); }
      }
    }),
    (async () => { for (let i = 0; i < 150; i++) {
      await db.execute("SELECT COUNT(*) FROM audit"); reads++;
      await pause(1);
    } })(),
    (async () => {
      await pause(5);
      await recordNativeProtectionFailure(db, new NativeProtectionError("sync_position", "BTC_USDT", new Error("offline protection failure")));
    })(),
  ]);
  assert.equal((await snapshot.execute("SELECT n FROM counter")).rows[0].n, 0, "WAL preserves the original read snapshot while writers commit");
  await assert.rejects(snapshot.execute("UPDATE counter SET n=9999"), /readonly|read.only/i);
  snapshot.close();
  assert.equal((await db.execute("SELECT n FROM counter")).rows[0].n, 480);
  assert.equal((await db.execute("SELECT COUNT(*) AS n FROM audit")).rows[0].n, 480);
  assert.equal(JSON.parse(String((await db.execute("SELECT value FROM system_config WHERE key='safety:account_halt'")).rows[0].value)).reason, "native_stop_verification_failed", "Concurrent writers must not lose the protection halt");
  console.log(JSON.stringify({ writers: 12, transactions: 480, concurrentReads: reads, durationMs: Math.round(performance.now() - started), lostUpdates: 0, duplicateAuditRows: 0, unexpectedLockErrors: 0 }));

  // The reservation survives multiple awaits and is released by rollback/close.
  const held = await db.transaction("write");
  await held.execute("UPDATE counter SET n=n+1000");
  process.env.DATABASE_BUSY_RETRY_MS = "30";
  const impatient = createClient({ url });
  try {
    await assert.rejects(impatient.execute("UPDATE counter SET n=n+10000"), /write queue timeout/);
    const queued = clients[0].batch(["UPDATE counter SET n=n+1", "INSERT INTO audit VALUES('batch')"]);
    await pause(15);
    held.close();
    await queued;
    await impatient.execute("UPDATE counter SET n=n+1");
    assert.equal((await db.execute("SELECT n FROM counter")).rows[0].n, 482, "Timed-out queue entries never execute later; abandoned transaction rolls back");
  } finally { held.close(); impatient.close(); }

  const failed = await db.transaction("write");
  try {
    await failed.execute("UPDATE counter SET n=n+1000");
    await assert.rejects(failed.execute("INSERT INTO audit VALUES('batch')"), /UNIQUE/);
    await failed.rollback();
  } finally { failed.close(); }
  await clients[0].executeMultiple("UPDATE counter SET n=n+1;");
  await clients[1].migrate(["CREATE TABLE migration_probe(id INTEGER)"]);
  assert.equal((await db.execute("SELECT n FROM counter")).rows[0].n, 483);

  const fifoHold = await db.transaction("write");
  const order: number[] = [];
  const fifo = clients.slice(0, 4).map(async (client, i) => {
    const tx = await client.transaction(i === 0 ? "deferred" : "write");
    try { order.push(i); await tx.commit(); } finally { tx.close(); }
  });
  fifoHold.close();
  await Promise.all(fifo);
  assert.deepEqual(order, [0, 1, 2, 3]);

  const holdClose = await db.transaction("write");
  const closing = createClient({ url });
  const pending = closing.execute("UPDATE counter SET n=n+1000");
  closing.close();
  holdClose.close();
  await assert.rejects(pending, /closed/i);
  await clients[0].execute("UPDATE counter SET n=n+1");

  // Uncoordinated external clients still lock WAL. Failure must remain visible and recoverable.
  const external = rawClient({ url }), bounded = createClient({ url });
  const locked = await external.transaction("write");
  try { await assert.rejects(bounded.execute("UPDATE counter SET n=n+1000"), { code: "SQLITE_BUSY" }); }
  finally { locked.close(); external.close(); }
  await bounded.execute("UPDATE counter SET n=n+1");
  bounded.close();
  assert.equal((await db.execute("SELECT n FROM counter")).rows[0].n, 485);
  assert.equal((await db.execute("PRAGMA integrity_check")).rows[0].integrity_check, "ok");
  assert.equal((await db.execute("PRAGMA foreign_key_check")).rows.length, 0);
  console.log("PASS WAL concurrency, snapshots, FIFO writers, timeout cancellation, rollback, close, external lock recovery and integrity");
} finally { db.close(); for (const client of clients) client.close(); }
