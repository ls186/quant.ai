import { advanceRiskConfigRevision } from "../quant/riskConfigRevision";
import { createClient } from "../database/runtimeClient";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { Client } from "@libsql/client";

const dbClient = createClient({
  url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

type CacheEntry = { value: number | string; ts: number };
const cache = new Map<string, CacheEntry>();
const overrides = new Map<string, string>();
const TTL_MS = 10_000;
const snapshots = new AsyncLocalStorage<{ saved: Map<string,string>; overrides: Map<string,string> }>();
async function savedRuntimeSnapshot(db: Pick<Client,"execute"> = dbClient) {
  const rows=(await db.execute("SELECT key,value FROM system_config WHERE key LIKE 'runtime:%' ORDER BY key")).rows;
  const values=rows.map(r=>[String(r.key),String(r.value)] as [string,string]);
  return { values, digest:createHash("sha256").update(JSON.stringify(values)).digest("hex") };
}
/** All reads inside one evaluation use one uncached database statement and frozen local overrides. */
export async function withRuntimeConfigSnapshot<T>(evaluate: () => Promise<T>, db: Pick<Client,"execute"> = dbClient) {
  const local=new Map(overrides), snapshot=await savedRuntimeSnapshot(db);
  const value=await snapshots.run({saved:new Map(snapshot.values),overrides:local},evaluate);
  return {value,digest:snapshot.digest};
}
/** Read at the adapter's pre-dispatch boundary, including after rate-limit waits. No database write lock. */
export class RuntimeConfigChangedError extends Error {}
export async function assertRuntimeConfigSnapshot(expected: string, db: Pick<Client,"execute"> = dbClient) {
  if(!/^[a-f0-9]{64}$/.test(expected)||(await savedRuntimeSnapshot(db)).digest!==expected)
    throw new RuntimeConfigChangedError("quant_entry_database_config_changed: 数据库运行配置已变化，禁止发送开仓");
}

function runtimeKey(key: string): string {
  return key.startsWith("runtime:") ? key : `runtime:${key}`;
}

/** Safety decisions must see saved changes immediately and fail on database read errors. */
export async function getRuntimeStringUncached(key: string, def: string, db: Pick<Client, "execute"> = dbClient): Promise<string> {
  const ck = runtimeKey(key);
  if (overrides.has(ck)) return overrides.get(ck) || def;
  const result = await db.execute({ sql: "SELECT value FROM system_config WHERE key=?", args: [ck] });
  return String(result.rows[0]?.value ?? process.env[key] ?? def);
}

// A present but empty or malformed limit is not permission to use a higher default.
export async function readCombinedMarginLimit(db: Pick<Client, "execute"> = dbClient): Promise<number> {
  const key = "ACCOUNT_GLOBAL_MAX_COMBINED_MARGIN_PCT";
  const ck = runtimeKey(key);
  let value: unknown = overrides.get(ck);
  if (value === undefined) {
    const { rows } = await db.execute({ sql: "SELECT value FROM system_config WHERE key=?", args: [ck] });
    value = rows.length ? rows[0].value : process.env[key] ?? "0.90";
  }
  if (typeof value !== "string" || !/^(?:0?\.\d+|1(?:\.0+)?)$/.test(value.trim()) ||
      !(Number(value) >= 0.1 && Number(value) <= 1)) throw Error("联合保证金上限必须为 0.1 到 1 的比例");
  return Number(value);
}

export function invalidateRuntimeConfigCache(keys?: string[]): void {
  advanceRiskConfigRevision();
  if (!keys || keys.length === 0) {
    cache.clear();
    return;
  }
  for (const key of keys) {
    cache.delete(runtimeKey(key));
  }
}

export function setRuntimeConfigOverrides(values: Record<string, unknown>): void {
  advanceRiskConfigRevision();
  for (const [key, value] of Object.entries(values)) {
    const ck = runtimeKey(key);
    const text = String(value);
    overrides.set(ck, text);
    cache.delete(ck);
  }
}

/** Drop explicit process-local values when an operator applies saved settings. */
export function clearRuntimeConfigOverrides(keys: string[]): void {
  for (const key of keys) overrides.delete(runtimeKey(key));
  invalidateRuntimeConfigCache(keys);
}

export async function getRuntimeNumber(key: string, def: number): Promise<number> {
  const now = Date.now();
  const ck = runtimeKey(key);
  const envRaw = process.env[key];
  const envFallback = envRaw !== undefined && envRaw.trim() !== "" ? Number.parseFloat(envRaw) : Number.NaN;
  const effectiveDef = Number.isFinite(envFallback) ? envFallback : def;
  const snapshot=snapshots.getStore();
  if(snapshot) {
    const raw=snapshot.overrides.get(ck)??snapshot.saved.get(ck);
    const value=Number.parseFloat(raw??String(effectiveDef));
    return Number.isFinite(value)?value:effectiveDef;
  }
  if (overrides.has(ck)) {
    const vNum = Number.parseFloat(String(overrides.get(ck)));
    return Number.isFinite(vNum) ? vNum : effectiveDef;
  }
  const hit = cache.get(ck);
  if (hit && typeof hit.value === "number" && (now - hit.ts) < TTL_MS) return hit.value;
  try {
    const res = await dbClient.execute({ sql: "SELECT value FROM system_config WHERE key = ?", args: [ck] });
    const vStr = res.rows?.[0]?.value as string | undefined;
    const vNum = Number.parseFloat(String(vStr ?? effectiveDef));
    const val = Number.isFinite(vNum) ? vNum : effectiveDef;
    cache.set(ck, { value: val, ts: now });
    return val;
  } catch {
    return effectiveDef;
  }
}

// Destructive maintenance must distinguish absent settings from empty values and failed reads.
export async function readGateRetentionRows(db: Pick<Client, "execute">): Promise<string> {
  const key = "SCANNER_GATE_EVENT_RETENTION_ROWS";
  const ck = runtimeKey(key);
  if (overrides.has(ck)) return overrides.get(ck)!;
  const {rows} = await db.execute({sql:"SELECT value FROM system_config WHERE key=?",args:[ck]});
  if (rows.length) return typeof rows[0].value === "string" ? rows[0].value : "";
  return process.env[key] ?? "20000";
}

export async function getRuntimeString(key: string, def: string): Promise<string> {
  const now = Date.now();
  const ck = runtimeKey(key);
  const snapshot=snapshots.getStore();
  if(snapshot) {
    const local=snapshot.overrides.get(ck),saved=snapshot.saved.get(ck);
    if(local!==undefined)return local.length?local:def;
    if(saved!==undefined&&saved.length)return saved;
    return process.env[key]||def;
  }
  if (overrides.has(ck)) {
    const val = overrides.get(ck) || "";
    return val.length > 0 ? val : def;
  }
  const hit = cache.get(ck);
  if (hit && typeof hit.value === "string" && (now - hit.ts) < TTL_MS) return hit.value;
  try {
    const res = await dbClient.execute({ sql: "SELECT value FROM system_config WHERE key = ?", args: [ck] });
    const vStr = res.rows?.[0]?.value as string | undefined;
    if (typeof vStr === "string" && vStr.length > 0) {
      cache.set(ck, { value: vStr, ts: now });
      return vStr;
    }
    const env = process.env[key];
    const val = typeof env === "string" && env.length > 0 ? env : def;
    cache.set(ck, { value: val, ts: now });
    return val;
  } catch {
    const env = process.env[key];
    return typeof env === "string" && env.length > 0 ? env : def;
  }
}
