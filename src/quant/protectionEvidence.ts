import type { Client } from "@libsql/client";
import { createHash, randomUUID } from "node:crypto";
import { assertQuantEnvironment } from "./environment";
import { readQuantExitPolicy } from "./exitPolicy";
import { initQuantStorage } from "./storage";
import type { ProtectiveStopDetails } from "../services/protectiveStopDetails";

export const PROTECTION_CHECK_INTERVAL_MS = 15_000;
export const PROTECTION_MAX_GAP_MS = 2 * PROTECTION_CHECK_INTERVAL_MS;

type ProtectionResult = {
  contract: string; side: string; startedAt: number;
  stop?: { id: string; price: number; details: ProtectiveStopDetails };
  error?: string;
};

/** Append each completed check, including failures; identical parameters do not erase time coverage. */
export async function recordQuantProtection(db: Client, positions: Array<Record<string, any>>, result: ProtectionResult) {
  const observedAt = Date.now();
  if (!Number.isSafeInteger(result.startedAt) || result.startedAt <= 0 || observedAt < result.startedAt)
    throw new Error("保护巡检时间无效，不能出具观察凭据");
  for (const position of positions) {
    if (!String(position.opened_strategy || "").startsWith("multi_quant:")) continue;
    const note = JSON.parse(String(position.intent_note || "{}"))?.multiQuant;
    if (!note?.ruleVersion) continue;
    const policy = readQuantExitPolicy(position.intent_note);
    if (!policy || !position.position_uid || !position.entry_order_id || policy.side !== result.side ||
        (!result.error && (!result.stop?.id || !(result.stop.price > 0 && Number.isFinite(result.stop.price)))))
      throw new Error("规则版本原生保护缺少可核验的仓位或退出归属");
    const environment = assertQuantEnvironment(note.execution, note.environment?.id);
    await initQuantStorage(db);
    const payload = { protocol: 3, checkId: randomUUID(), environment: environment.id, positionUid: String(position.position_uid),
      entryOrderId: String(position.entry_order_id), ruleVersion: note.ruleVersion, policy,
      contract: result.contract, side: result.side, startedAt: result.startedAt, observedAt,
      outcome: result.error ? "failed" : "verified", ...(result.error ? { error: result.error } : result.stop) };
    const encoded = JSON.stringify(payload), id = createHash("sha256").update(encoded).digest("hex");
    await db.execute({ sql: "INSERT INTO quant_protection_observations(id,environment,position_uid,payload,observed_at) VALUES(?,?,?,?,?)",
      args: [id, environment.id, String(position.position_uid), encoded, observedAt] });
  }
}
