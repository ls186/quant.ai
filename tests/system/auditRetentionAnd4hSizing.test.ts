import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import {
  calculateEntrySizing,
  writeEntrySizingAudit,
  ENTRY_SIZING_AUDIT_RETENTION,
} from "../../src/services/entryRiskSizing";
import { pruneDecisionDispatchAudit } from "../../src/services/decisionDispatch";

const db = createClient({ url: ":memory:" });
try {
  await db.execute("CREATE TABLE system_config (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)");

  // Suite 1: 4H mid-term route accepted and entry-sizing rolling pruning bounds system_config
  const sizing = calculateEntrySizing({
    equity: 300,
    riskPercent: 1.0,
    entryPrice: 58.27,
    stopPrice: 61.51,
    side: "short",
    leverage: 1,
    costBps: 12,
    marginCaps: [{ reason: "4H 单仓保证金上限（权益 15%）", value: 45 }],
  });

  // Seed 205 older rows so writeEntrySizingAudit trims back to ENTRY_SIZING_AUDIT_RETENTION (200)
  for (let i = 0; i < ENTRY_SIZING_AUDIT_RETENTION + 5; i++) {
    const ts = new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString();
    await db.execute({
      sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)",
      args: [`audit:entry-sizing:seed-${String(i).padStart(4, "0")}`, JSON.stringify({ id: `seed-${i}` }), ts],
    });
  }
  await writeEntrySizingAudit(db, {
    id: "mt4h-sol-1797120000000",
    symbol: "SOL",
    route: "midterm_4h",
    execution: "live",
    status: "planned",
    sizing,
    orderId: "test-4h-1",
    message: "4H EMA20 被动 GTX 挂单已提交",
  });
  const afterEntryCount = Number(
    (await db.execute("SELECT COUNT(*) AS n FROM system_config WHERE key LIKE 'audit:entry-sizing:%'")).rows[0].n,
  );
  assert.equal(afterEntryCount, ENTRY_SIZING_AUDIT_RETENTION, "entry-sizing audit should be bounded to 200 rows");
  const latest4h = (
    await db.execute("SELECT value FROM system_config WHERE key = 'audit:entry-sizing:mt4h-sol-1797120000000'")
  ).rows[0];
  assert.ok(latest4h, "newest 4H audit row must be preserved");
  assert.equal(JSON.parse(String(latest4h.value)).route, "midterm_4h");

  // Suite 2: Decision dispatch rolling pruning preserves pending/running jobs while trimming old finished jobs
  for (let i = 0; i < 12; i++) {
    const ts = new Date(Date.UTC(2026, 11, 2, 0, 0, i)).toISOString();
    const status = i === 0 ? "pending" : "completed";
    await db.execute({
      sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)",
      args: [`audit:decision-dispatch:job-${String(i).padStart(3, "0")}`, JSON.stringify({ id: `job-${i}`, status }), ts],
    });
    await db.execute({
      sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)",
      args: [`decision-event:ev-${String(i).padStart(3, "0")}`, JSON.stringify({ id: `job-${i}` }), ts],
    });
  }
  await pruneDecisionDispatchAudit(db, 5);
  const remainingJobs = (
    await db.execute("SELECT key, json_extract(value,'$.status') AS st FROM system_config WHERE key LIKE 'audit:decision-dispatch:%' ORDER BY key")
  ).rows;
  // 5 newest completed + 1 preserved pending job = 6 rows
  assert.equal(remainingJobs.length, 6);
  assert.ok(remainingJobs.some(r => r.key === "audit:decision-dispatch:job-000" && r.st === "pending"), "pending job must never be pruned");
  const remainingEvents = Number(
    (await db.execute("SELECT COUNT(*) AS n FROM system_config WHERE key LIKE 'decision-event:%'")).rows[0].n,
  );
  assert.equal(remainingEvents, 5, "decision-event keys should be trimmed to retention limit");

  console.log("PASS auditRetentionAnd4hSizing: 4H route audit + 200-row rolling pruning + pending preservation");
} finally {
  db.close();
}
