import { createHash } from "node:crypto";
import type { LlmClientConfig } from "../agents/llmConfig";
import { quantDb as db } from "./storage";
import type { Client } from "@libsql/client";

// Account/provider failures are shared across symbols and survive process restarts.
// Credential rotation gets a fresh circuit without persisting credentials.
function key(config: LlmClientConfig) {
  return `quant:provider_cooldown:${createHash("sha256").update(JSON.stringify([config.baseUrl, config.apiKey])).digest("hex")}`;
}
export function providerFailureDelay(error: unknown): number {
  const pending: unknown[] = [error], seen = new Set<unknown>();
  let delay = 0;
  // SDK retries and Agent errors can wrap the API error; never persist their raw bodies.
  while (pending.length && seen.size < 32) {
    const current = pending.pop();
    if (seen.has(current)) continue;
    seen.add(current);
    const detail = current && typeof current === "object" ? current as Record<string, unknown> : {};
    const status = Number(detail.statusCode ?? detail.status);
    const message = [String(current), detail.message, detail.responseBody].filter(v=>typeof v === "string").join(" ");
    if ([401, 402, 403].includes(status) || /insufficient.balance|insufficient.quota|invalid.api.key|未配置 AI 密钥/i.test(message)) delay = Math.max(delay,3600000);
    else if (status === 429 || /rate.limit|too.many.requests/i.test(message)) delay = Math.max(delay,300000);
    pending.push(detail.cause,detail.lastError);
    if (Array.isArray(detail.errors)) pending.push(...detail.errors.slice(-32));
  }
  return delay;
}
export async function providerRetryAt(config: LlmClientConfig): Promise<number> {
  const result = await db.execute({sql:"SELECT value FROM system_config WHERE key=?", args:[key(config)]});
  const until = Number(result.rows[0]?.value);
  return Number.isFinite(until) ? until : 0;
}
/** Diagnostic reads must not turn corrupt cooldown evidence into a healthy provider. */
export async function inspectProviderRetryAt(config: LlmClientConfig, client: Pick<Client,"execute"> = db): Promise<number> {
  const result = await client.execute({sql:"SELECT value FROM system_config WHERE key=?", args:[key(config)]});
  if (!result.rows.length) return 0;
  const raw = result.rows[0].value;
  const until = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(until) || until < 0 || until > 8640000000000000) throw new Error("模型冷却证据无效");
  return until;
}
export async function recordProviderFailure(config: LlmClientConfig, error: unknown): Promise<number> {
  const delay = providerFailureDelay(error);
  if (!delay) return 0;
  const until = Date.now() + delay;
  await db.execute({sql:`INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=CAST(MAX(CAST(system_config.value AS INTEGER),CAST(excluded.value AS INTEGER)) AS TEXT),updated_at=excluded.updated_at`,
    args:[key(config),String(until),new Date().toISOString()]});
  return until;
}
