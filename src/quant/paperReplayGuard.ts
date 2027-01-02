import { createHash } from "node:crypto";
import type { Client } from "@libsql/client";

// A valid replay covers revisions 1..N. Any way of changing that prefix
// (including SQLite REPLACE with recursive_triggers off) invalidates it in
// the SAME transaction. Only a strict, integer tail append can reuse a prefix.
const invalidateReplay = "UPDATE quant_paper_replay_guard SET epoch=hex(randomblob(16)) WHERE id=1";
const exitTable = "quant_paper_exit_observations";
const replayTriggers = [
  ...["UPDATE","DELETE"].map(op =>
    `CREATE TRIGGER IF NOT EXISTS paper_replay_${op.toLowerCase()}_v1 AFTER ${op} ON ${exitTable} BEGIN ${invalidateReplay}; END`),
  `CREATE TRIGGER IF NOT EXISTS paper_replay_insert_v1 BEFORE INSERT ON ${exitTable}
    WHEN typeof(NEW.revision)<>'integer' OR
      NEW.revision<>COALESCE((SELECT MAX(revision)+1 FROM ${exitTable} WHERE position_id=NEW.position_id),1)
      OR EXISTS(SELECT 1 FROM ${exitTable} WHERE rowid=NEW.rowid)
    BEGIN ${invalidateReplay}; END`,
];
export const PAPER_REPLAY_GUARD_SQL = [
  "CREATE TABLE IF NOT EXISTS quant_paper_replay_guard(id INTEGER PRIMARY KEY CHECK(id=1),epoch TEXT NOT NULL)",
  "INSERT OR IGNORE INTO quant_paper_replay_guard VALUES(1,hex(randomblob(16)))",
  ...replayTriggers,
];

const triggerDefinitions = replayTriggers.map(sql => sql.replace(" IF NOT EXISTS",""));
export async function replayEpoch(db: Pick<Client,"execute">) {
  // Dropping/recreating a trigger or replacing the database must not revive
  // a checkpoint. Never send the path to the replay worker.
  const row = (await db.execute({
    sql:`SELECT epoch, (SELECT schema_version FROM pragma_schema_version) AS version,
      (SELECT file FROM pragma_database_list WHERE name='main') AS path
      FROM quant_paper_replay_guard WHERE id=1 AND
        (SELECT COUNT(*) FROM sqlite_schema WHERE type='trigger' AND tbl_name='${exitTable}' AND sql IN (?,?,?))=3`,
    args:triggerDefinitions,
  })).rows[0];
  if (!row || !/^[0-9A-F]{32}$/.test(String(row.epoch))) throw new Error("纸面退出历史变更标记不可核验");
  return createHash("sha256").update(JSON.stringify([row.path,row.version,row.epoch])).digest("hex");
}
