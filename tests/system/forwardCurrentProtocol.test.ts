import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";

const url = "file:" + join(mkdtempSync(join(tmpdir(), "forward-current-")), "test.db").replaceAll("\\", "/");
process.env.DATABASE_URL = url;
const { getStrictForwardOutcomeReport, getRecentForwardEvaluations, resolveForwardEvaluationOutcomes } =
  await import("../../src/scanner/utils/forwardEvaluationPersistence");
const { readFunnelSourceWatermarks } = await import("../../src/scanner/utils/funnelSourceCoverage");
const db = createClient({url});
try {
  const now = Date.now();
  const range = {from:new Date(now-60000).toISOString(),to:new Date(now).toISOString()};
  await getStrictForwardOutcomeReport(range);
  for (const key of ["capture4|old","capture5|current"]) {
    const ts = now - (key.includes("old") ? 200 : 100);
    await db.execute({
      sql:`INSERT INTO scanner_forward_evaluations
        (id,symbol,timestamp,score,grade,decision,candidate,evaluation,created_at,forward_dedupe_key,outcome_status)
        VALUES (?,'XYZ',?,85,'A','wait','{}','{}',?,?,?)`,
      args:[key,ts,new Date(ts).toISOString(),key,key.includes("old") ? "pending" : "unverified"],
    });
    await db.execute({
      sql:`INSERT INTO scanner_forward_capture_attempts
        (id,timestamp,symbol,grade,observation_id,dedupe_key,status,registered_at)
        VALUES (?,?,'XYZ','A',?,?,'inserted',?)`,
      args:[key,ts,key,key,ts],
    });
  }
  const report = await getStrictForwardOutcomeReport(range);
  assert.equal(report.coverage.rowsRead,1);
  assert.equal(report.capture.registeredAttempts,1);
  assert.equal(report.raw.unverified,1);
  assert.equal("legacyRows" in report,false);
  assert.deepEqual((await getRecentForwardEvaluations()).map(row=>row.id),["capture5|current"]);
  assert.equal((await resolveForwardEvaluationOutcomes()).checked,0);
  const marks = await readFunnelSourceWatermarks(db,now-60000);
  assert.equal(marks.find(x=>x.source==="scanner_forward_evaluations")?.retainedRows,1);
  assert.equal((await db.execute("SELECT count(*) AS n FROM scanner_forward_evaluations")).rows[0].n,2);
} finally { db.close(); }
