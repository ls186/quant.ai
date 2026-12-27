import {assertNoPolicyKeys} from "../system/policyKeys";
import type { Client } from "@libsql/client";
import { createHash } from "node:crypto";
import { ADVANCED_GROUPS, ADVANCED_SETTINGS, RELOADABLE_ADVANCED_KEYS, advancedEffectNote, validateAdvancedRelations, validateAdvancedValue } from "../config/advancedSettings";
import { prepareAdvancedReload } from "../utils/advancedSettingsRuntime";

const prefix = "startup:";
const active = new Map<string, string>();
const definitions = new Map(ADVANCED_SETTINGS.map(s => [s.key, s]));
type Reader = Pick<Client, "execute">;
export class AdvancedSettingsConflict extends Error {}
// SQLite folds ASCII case in the namespace, but setting names are exact.
export async function readAdvancedLayer(db: Reader, layer: "startup" | "runtime", retentionOnly = false) {
  const pattern = layer + ":%";
  const scope = retentionOnly ? " AND upper(substr(key,9)) GLOB 'DATA_RETENTION_*'" : "";
  const result = await db.execute({
    sql: `SELECT key AS setting_key, value AS setting_value FROM system_config
          WHERE typeof(key) != 'text' OR (key LIKE ?${scope}) ORDER BY key`,
    args: [pattern],
  });
  const values: Record<string, string> = {};
  for (const row of result.rows) {
    if (typeof row.setting_key !== "string") throw new Error("Invalid system_config key");
    const key = row.setting_key.slice(prefix.length);
    if (/^DATA_RETENTION_/i.test(key)) {
      if (!definitions.has(key) || typeof row.setting_value !== "string")
        throw new Error("Invalid retention setting in system_config");
      if (Object.hasOwn(values, key)) throw new Error(`Ambiguous ${layer} retention setting: ${key}`);
    }
    if (definitions.has(key)) values[key] = String(row.setting_value);
  }
  return values;
}

function savedValues(db: Reader) {
  return readAdvancedLayer(db, "startup");
}
function revision(values: Record<string, string>) {
  return createHash("sha256").update(JSON.stringify(Object.entries(values).sort(([a], [b]) => a.localeCompare(b)))).digest("hex");
}
function baseline(key: string) { return active.get(key) ?? process.env[key] ?? definitions.get(key)!.defaultValue; }
function merged(values: Record<string, string>) {
  return Object.fromEntries(ADVANCED_SETTINGS.map(s => [s.key, values[s.key] ?? baseline(s.key)]));
}

// An explicitly empty required retention value must reach readRetentionConfig
// unchanged so both deletion paths reject it. Optional JSON still supports reset.
function publishEnvironment(key: string, value: string) {
  const requiredRetention = key.startsWith("DATA_RETENTION_") && definitions.get(key)?.defaultValue !== "";
  if (value === "" && !requiredRetention) delete process.env[key];
  else process.env[key] = value;
}

/** Called before any business module imports. Never writes .env or changes existing records. */
export async function initializeAdvancedSettings(db: Client) {
  await db.execute("CREATE TABLE IF NOT EXISTS system_config (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)");
  const saved = await savedValues(db);
  const legacy = await readAdvancedLayer(db, "runtime");
  // Existing runtime values keep their database precedence. Freeze the resolved startup
  // value for both environment readers and runtime getters (some numeric getters ignore env).
  const configured = Object.fromEntries(ADVANCED_SETTINGS.filter(s => process.env[s.key] !== undefined).map(s => [s.key, process.env[s.key]!]));
  const resolved = { ...configured, ...legacy, ...saved };
  // Validate the complete staged set before touching environment or overrides.
  for (const [key, value] of Object.entries(saved)) validateAdvancedValue(definitions.get(key)!, value);
  if (Object.keys(saved).length) validateAdvancedRelations(merged(resolved));
  for (const [key, value] of Object.entries(resolved)) {
    publishEnvironment(key, value);
  }
  const { setRuntimeConfigOverrides } = await import("../utils/runtimeConfig");
  setRuntimeConfigOverrides(resolved);
  for (const s of ADVANCED_SETTINGS) active.set(s.key, process.env[s.key] ?? s.defaultValue);
}

export function canReloadAdvancedKey(key: string, beforeValue: string, afterValue: string) {
  if (key === "MARKET_DISCOVERY_MODE" && [beforeValue, afterValue].includes("shared")) return false;
  return RELOADABLE_ADVANCED_KEYS.has(key);
}

function canReload(key:string,value:string){
  return canReloadAdvancedKey(key, baseline(key), value);
}

export async function readAdvancedSettings(db: Reader) {
  const saved = await savedValues(db);
  return {
    groups: ADVANCED_GROUPS, revision: revision(saved),
    settings: ADVANCED_SETTINGS.map(s => ({ ...s, effect: canReload(s.key,saved[s.key]??baseline(s.key)) ? "reload" : "restart", effectNote: advancedEffectNote(s),
      value: saved[s.key] ?? baseline(s.key), activeValue: baseline(s.key),
      pendingRestart: saved[s.key] !== undefined && saved[s.key] !== baseline(s.key),
      source: saved[s.key] !== undefined ? "database" : process.env[s.key] !== undefined ? "environment" : "default",
    })),
  };
}

export async function reloadAdvancedSettings(db: Reader, expected: string, group: string) {
  const { setRuntimeConfigOverrides } = await import("../utils/runtimeConfig");
  const saved = await savedValues(db);
  if (expected !== revision(saved)) throw new AdvancedSettingsConflict("配置已变化，请刷新显示后重载");
  if (!ADVANCED_GROUPS[group]) throw new Error("未知配置组");
  const updates = Object.fromEntries(Object.entries(saved).filter(([key, value]) => canReload(key,value) && definitions.get(key)!.group === group && value !== baseline(key)));
  for (const [key, value] of Object.entries(updates)) validateAdvancedValue(definitions.get(key)!, value);
  // Validate against what is actually active, not unrelated staged restart-only values.
  validateAdvancedRelations(merged(updates));
  const commit = await prepareAdvancedReload(updates);
  if (expected !== revision(await savedValues(db))) throw new AdvancedSettingsConflict("准备重载期间配置已变化，请刷新后重试");
  validateAdvancedRelations(merged(updates));
  for (const [key, value] of Object.entries(updates)) {
    publishEnvironment(key, value);
  }
  setRuntimeConfigOverrides(updates);
  // Prepared lifecycle updates are synchronous: readers cannot observe half-applied values.
  commit();
  const nowIso = new Date().toISOString();
  for (const [key, value] of Object.entries(updates)) {
    active.set(key, value);
    // Keep runtime:* in sync for business-panel shared keys (e.g. midterm4h) so panels never drift
    if (group === "midterm4h") {
      try {
        await db.execute({
          sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
          args: [`runtime:${key}`, value, nowIso],
        });
      } catch {}
    }
  }
  return readAdvancedSettings(db);
}

/** Atomically persist only edited fields. Runtime mutation requires explicit reload or restart. */
export async function saveAdvancedSettings(db: Client, body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("配置请求格式无效");
  const { updates, revision: expected } = body as { updates?: unknown; revision?: unknown };
  if (!updates || typeof updates !== "object" || Array.isArray(updates) || !Object.keys(updates).length) throw new Error("没有待保存的配置");
  const validated: Record<string, string> = {};
  for (const [key, value] of Object.entries(updates)) {
    const setting = definitions.get(key);
    if (!setting) throw new Error(`不允许修改配置：${key}`);
    validated[key] = validateAdvancedValue(setting, value);
  }
  const tx = await db.transaction("write");
  try {
    const saved = await savedValues(tx);
    if (expected !== revision(saved)) throw new AdvancedSettingsConflict("配置已被其他页面修改，请重新加载后再保存");
    validateAdvancedRelations(merged({ ...saved, ...validated }));
    await tx.batch(Object.entries(validated).map(([key, value]) => ({
      sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
      args: [prefix + key, value, new Date().toISOString()],
    })));
    await tx.commit();
  } catch (error) { await tx.rollback(); throw error; }
  finally { tx.close(); }
  return readAdvancedSettings(db);
}

/** Synchronize shared settings edited from business panels across startup:*, runtime:*, env and memory overrides. */
export async function syncRuntimeBackedAdvancedSettings(db: Client, updates: Record<string, string>) {
  assertNoPolicyKeys(updates);
  const entries = Object.entries(updates);
  if (!entries.length) return;
  const nowIso = new Date().toISOString();
  const validated: Record<string, string> = {};
  for (const [key, rawValue] of entries) {
    if(key==="MARKET_DISCOVERY_MODE" && !canReload(key,String(rawValue))) throw Error("discovery_restart_required");
    const setting = definitions.get(key);
    validated[key] = setting ? validateAdvancedValue(setting, rawValue) : String(rawValue);
  }
  const statements = Object.entries(validated).flatMap(([key, value]) => {
    const rows = [{
      sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
      args: ["runtime:" + key, value, nowIso],
    }];
    if (definitions.has(key)) {
      rows.push({
        sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
        args: [prefix + key, value, nowIso],
      });
    }
    return rows;
  });
  const tx = await db.transaction("write");
  try {
    await tx.batch(statements);
    await tx.commit();
  } catch (error) {
    await tx.rollback();
    throw error;
  } finally {
    tx.close();
  }
  await publishPersistedOverrides(validated);
}

export async function publishPersistedOverrides(validated: Record<string,string>) {
  assertNoPolicyKeys(validated);
  if("MARKET_DISCOVERY_MODE" in validated && !canReload("MARKET_DISCOVERY_MODE",validated.MARKET_DISCOVERY_MODE))
    throw Error("discovery_restart_required");
  const { setRuntimeConfigOverrides, invalidateRuntimeConfigCache } = await import("../utils/runtimeConfig");
  for (const [key, value] of Object.entries(validated)) {
    publishEnvironment(key, value);
    if (definitions.has(key)) active.set(key, value);
  }
  setRuntimeConfigOverrides(validated);
  invalidateRuntimeConfigCache();
}
