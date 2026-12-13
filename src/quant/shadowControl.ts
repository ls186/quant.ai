import { createHash } from "node:crypto";
import type { Client } from "@libsql/client";
import { QuantEntryBlockedError } from "./entryGuard";

type Reader = Pick<Client, "execute">;
export type QuantShadowControl = { enabled: boolean; revision: string };

/** Read the existing opt-in without seeding accounts or changing their balances. */
export async function captureQuantShadowControl(db: Reader): Promise<QuantShadowControl> {
  const tables = (await db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('paper_accounts','paper_events')")).rows;
  if (!tables.some(row => row.name === "paper_accounts")) return { enabled: false, revision: "absent" };
  const rows = (await db.execute("SELECT id,name,enabled FROM paper_accounts ORDER BY id")).rows;
  // Balance/mark updates do not revoke an entry. Explicit toggles (including off/on) and resets do.
  const controlEvent = tables.some(row => row.name === "paper_events")
    ? (await db.execute("SELECT MAX(id) AS id FROM paper_events WHERE event_type IN ('paper_enabled','paper_disabled','paper_reset')")).rows[0].id
    : null;
  return {
    enabled: rows.some(row => Number(row.enabled) === 1),
    revision: createHash("sha256").update(JSON.stringify([rows,controlEvent])).digest("hex"),
  };
}

export async function assertQuantShadowControl(db: Reader, expected: QuantShadowControl) {
  const current = await captureQuantShadowControl(db);
  if (!expected.enabled || !current.enabled || current.revision !== expected.revision)
    throw new QuantEntryBlockedError("quant_shadow_disabled_or_changed", "影子账户开关或账户状态已变化，等待下一批候选", {});
}
