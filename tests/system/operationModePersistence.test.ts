import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { createClient } from "@libsql/client";

const dir = await mkdtemp(join(tmpdir(), "quant-operation-mode-"));
process.env.DATABASE_URL = pathToFileURL(join(dir, "runtime.db")).href;
const db = createClient({ url: process.env.DATABASE_URL });
try {
  const { getOperationMode, resetOperationModeCache, setOperationMode } = await import("../../src/system/operationMode");
  await assert.rejects(getOperationMode, "A failed mode read cannot silently select a different mode");
  await db.execute("CREATE TABLE system_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT)");
  await db.execute("INSERT INTO system_config VALUES ('operation_mode','trading_loop','')");
  assert.equal(await getOperationMode(), "trading_loop", "A recovered read uses the saved mode");
  await db.execute("CREATE TRIGGER mode_read_only BEFORE INSERT ON system_config BEGIN SELECT RAISE(ABORT,'write rejected'); END");
  await assert.rejects(() => setOperationMode("market_scanner"), /write rejected/);
  assert.equal(await getOperationMode(), "trading_loop", "Failed persistence cannot change the active mode");
  resetOperationModeCache();
  assert.equal(await getOperationMode(), "trading_loop");
} finally {
  db.close();
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}
console.log("PASS operation mode read recovery and write failure");
