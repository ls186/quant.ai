import {policySymbol, temporaryRestrictions,temporarilyUnavailable} from "./instrumentAvailability";
export {policySymbol} from "./instrumentAvailability";
import { preferences, type EquityPreferences } from "../marketDiscovery/equityPreferences";
import { advanceRiskConfigRevision } from "../quant/riskConfigRevision";
import { createHash, randomUUID } from "node:crypto";
import { createClient } from "../database/runtimeClient";
import { quantEnvironment } from "../quant/environment";
import { getRuntimeString } from "../utils/runtimeConfig";

const db = createClient({ url: process.env.DATABASE_URL || "file:./.voltagent/trading.db" });
export type PolicyAsset = "crypto_perp" | "tokenized_equity_derivative";
const equity = "tokenized_equity_derivative";
type Policy = Partial<EquityPreferences> & {
  assetClass: PolicyAsset;
  scope: string;
  revision: number;
  legacyWatchlistVersion?: string;
  pendingEquitySymbols?: string[];
  isolatedEquityEntries?: string[];
  entryMode: "normal" | "manage_only";
  rangeMode: "whitelist" | "blacklist";
  allowedSymbols: string[];
  deniedSymbols: string[];
  observedSymbols: string[];
  anchorSymbols: string[];
};
const lists = ["allowedSymbols","deniedSymbols","observedSymbols","anchorSymbols"] as const;
export class PolicyConflict extends Error {}

function normalizeLegacyCsv(raw: string): string[] {
  const out: string[] = [];
  for (const token of raw.split(/[,，;\s]+/).filter(Boolean)) {
    const cleaned = token
      .trim()
      .toUpperCase()
      .replace(/[:/].*$/, "")
      .replace(/(?:-PERP|-SWAP|[-_]?USDT)+$/g, "");
    const base = policySymbol(cleaned);
    if (/^[A-Z0-9]{1,40}$/.test(base) && !out.includes(base)) {
      out.push(base);
    }
  }
  return out.slice(0, 2000);
}

// Policy rows contain bases. Only ingress accepts aliases, and only one quote
// may be removed. A base ending in USDT would change identity on a second parse.
function equityBase(value: string, stored: boolean): string {
  const token = value.trim().toUpperCase();
  const base = stored ? token : policySymbol(token.replace(/[-_]PERP$/, "").replace(/[:\/]USDT$/, "_USDT"));
  if (!/^[A-Z0-9]{1,40}$/.test(base) || base.endsWith("USDT"))
    throw Error("无法无损识别美股标的 " + value);
  return base;
}

function normalizeList(items: unknown, equitySymbols = false, stored = false): string[] {
  if (!Array.isArray(items) || items.length > 2000) throw Error("名单格式或长度无效");
  return [...new Set(items.map(s => {
    if (typeof s !== "string") throw Error("标的格式无效");
    if (equitySymbols) return equityBase(s, stored);
    const base = policySymbol(s);
    if (!/^[A-Z0-9]{1,40}$/.test(base)) throw Error("无效标的 " + s);
    return base;
  }))];
}

// A legacy display alias is not a grant. Intersect the old authorization
// parser (including its cap) with losslessly identified contracts only.
function legacyEquity(raw: string) {
  const original = new Set(normalizeLegacyCsv(raw));
  const allowed = new Set<string>(), pending = new Set<string>(), isolated = new Set<string>();
  for (const token of raw.split(/[,，;\s]+/).filter(Boolean)) {
    try {
      const base = equityBase(token, false);
      if (original.has(base) && normalizeLegacyCsv(token)[0] === base) allowed.add(base);
      else pending.add(base);
    } catch {
      isolated.add(token);
    }
  }
  for (const base of allowed) pending.delete(base);
  return {
    allowedSymbols: [...allowed],
    ...(pending.size ? {pendingEquitySymbols:[...pending]} : {}),
    ...(isolated.size ? {isolatedEquityEntries:[...isolated]} : {}),
  };
}

// Old rows hold bases, not alias text. Isolate unrepresentable entries without
// disabling other instruments. Keep the old deny even for an ambiguous spelling.
function isolateStoredEquity(p: Policy) {
  const isolated = new Set(p.isolatedEquityEntries ?? []);
  for (const key of lists) {
    if (!Array.isArray(p[key])) throw Error("名单格式无效");
    const safe = new Set<string>();
    for (const value of p[key]) {
      try {
        safe.add(equityBase(value,true));
      } catch {
        isolated.add(key + ": " + String(value));
        if (key === "deniedSymbols" && typeof value === "string") {
          const denied = policySymbol(value);
          if (/^[A-Z0-9]{1,40}$/.test(denied) && !denied.endsWith("USDT")) safe.add(denied);
        }
      }
    }
    p[key] = [...safe];
  }
  if (isolated.size) p.isolatedEquityEntries = [...isolated];
  if (!p.allowedSymbols.length) p.entryMode = "manage_only";
}

const observationKeys=["equityDiscoveryMode","equityObserveScope","recommendation"] as const;
function validate(p: Policy, stored = false): Policy {
  if(p.assetClass===equity) Object.assign(p,preferences(p));
  else if(observationKeys.some(key=>Object.hasOwn(p,key))) throw Error("asset_mismatch");
  if (!["normal","manage_only"].includes(p.entryMode) || !["whitelist","blacklist"].includes(p.rangeMode))
    throw Error("交易状态或范围无效");
  for (const key of lists) p[key] = normalizeList(p[key], p.assetClass === equity, stored);
  if (p.assetClass === equity && (p.rangeMode !== "whitelist" || p.anchorSymbols.length))
    throw Error("美股只支持固定交易范围");
  if (p.rangeMode === "whitelist" && !p.allowedSymbols.length && p.entryMode === "normal")
    throw Error("空白名单必须使用仅管理模式");
  return p;
}

async function equityMode() {
  return (await getRuntimeString("TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE",
    process.env.TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE || "dry_run")).trim().toLowerCase();
}
const prefix = (asset: PolicyAsset) => "instrument-policy:v1:" + asset + ":";
// Bind legacy permissions before serving configuration changes. A new account or execution
// mode starts in manage-only until an administrator previews its own policy.
export async function bindLegacyPolicyScopes() {
  const env = quantEnvironment();
  for (const asset of ["crypto_perp", equity] as const) {
    const scope = env.id + ":" + (asset === equity ? await equityMode() : env.network);
    await db.execute({sql:"INSERT OR IGNORE INTO system_config(key,value,updated_at) VALUES(?,?,?)",
      args:["instrument-origin:"+asset,scope,new Date().toISOString()]});
  }
}

const keyFor = (p: Policy) => prefix(p.assetClass) + p.scope;

// Legacy keys seed the first migration only. Never copy a migrated account's grant to another scope.
export async function readPolicy(asset: PolicyAsset, mode?: string): Promise<Policy> {
  return loadPolicy(db,asset,mode);
}

// A legacy caller may only tighten the original, unmigrated scope. Serialize
// the read/merge/write with policy migration and other SQLite writers.
export async function appendLegacyDeny(raw:string) {
  const [symbol]=normalizeList([raw]);
  const env=quantEnvironment();
  const tx=await db.transaction("write");
  try {
    const p=await loadPolicy(tx,"crypto_perp");
    const origin=(await tx.execute({sql:"SELECT value FROM system_config WHERE key=?",args:["instrument-origin:crypto_perp"]})).rows[0];
    if(p.revision || p.scope!==env.id+":"+env.network || (origin && origin.value!==p.scope) || quantEnvironment().id!==env.id)
      throw new PolicyConflict("请通过标的准入预览修改名单");
    if(!p.deniedSymbols.includes(symbol)){
      const merged=normalizeList([...p.deniedSymbols,symbol]);
      await tx.execute({sql:"INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
        args:["runtime:SYMBOL_BLACKLIST",merged.join(","),new Date().toISOString()]});
    }
    await tx.commit();
    advanceRiskConfigRevision();
  } finally {tx.close()}
}

export async function loadPolicy(reader:Pick<typeof db,"execute">,asset:PolicyAsset,mode?:string):Promise<Policy>{
  if (asset !== "crypto_perp" && asset !== equity) throw Error("无效资产类别");
  const env = quantEnvironment();
  const execution = asset === equity ? mode ?? await equityMode() : mode ?? env.network;
  if (!["testnet","live","dry_run","paper"].includes(execution)) throw Error("无效执行环境");
  const scope = env.id + ":" + execution;
  const key = prefix(asset) + scope;
  const result = await reader.execute({
    sql: `SELECT key,value FROM system_config WHERE key IN (?, ?, 'runtime:TRADING_SYMBOLS','runtime:SYMBOL_FILTER_MODE',
      'runtime:SYMBOL_BLACKLIST','runtime:TOKENIZED_STOCK_CONTRACT_WATCHLIST')
      UNION ALL SELECT 'migrated','1' WHERE EXISTS(SELECT 1 FROM system_config WHERE key GLOB ?)`,
    args: [key, "instrument-origin:"+asset, prefix(asset) + "*"],
  });
  const values = new Map(result.rows.map(r => [String(r.key),String(r.value)]));
  if (values.has(key)) {
    const p = JSON.parse(values.get(key)!) as Policy;
    if (p.scope !== scope || p.assetClass !== asset || !Number.isSafeInteger(p.revision) || p.revision < 1)
      throw Error("标的准入配置损坏");
    if (asset === equity) isolateStoredEquity(p);
    return validate(p, true);
  }
  const origin = values.get("instrument-origin:"+asset);
  if (origin === scope) values.delete("migrated");
  else if (origin) values.set("migrated","1");
  const get = (k: string, fallback = "") => values.get("runtime:" + k) ?? process.env[k] ?? fallback;
  const csv = (s: string) => normalizeLegacyCsv(s);
  const stock = asset === equity;
  const legacy = stock && !values.has("migrated") ? get("TOKENIZED_STOCK_CONTRACT_WATCHLIST") : "";
  const legacyWatchlistVersion = stock ? createHash("sha256").update(legacy).digest("hex") : undefined;
  const inherited = stock ? legacyEquity(legacy) : null;
  const allowed = inherited?.allowedSymbols ?? (values.has("migrated") ? [] : csv(get("TRADING_SYMBOLS","BTC,ETH,SOL,XRP,DOGE,BCH")));
  const dynamic = !stock && !values.has("migrated") && get("SYMBOL_FILTER_MODE") === "blacklist";
  return { ...(stock?{...preferences({}),legacyWatchlistVersion,...inherited}:{}),scope, revision:0, assetClass:asset, entryMode: allowed.length || dynamic ? "normal" : "manage_only",
    rangeMode: dynamic ? "blacklist" : "whitelist", allowedSymbols:allowed,
    deniedSymbols:stock ? [] : csv(get("SYMBOL_BLACKLIST")), observedSymbols:[], anchorSymbols:stock ? [] : [...allowed] };
}

export function policyBlock(p: Policy, base: string): string | null {
  if (p.deniedSymbols.includes(base)) return "explicit_deny";
  if (p.entryMode === "manage_only") return "manage_only";
  if (p.rangeMode === "whitelist" && !p.allowedSymbols.includes(base)) return "outside_allowlist";
  return null;
}

async function directory(p: Policy) {
  if (p.assetClass === equity) {
    const {getVerifiedBinanceEquityDirectory} = await import("../services/tokenizedStockContractUniverse");
    const mode = p.scope.split(":").at(-1) as "live"|"testnet"|"dry_run";
    if (quantEnvironment().exchange !== "binance")
      return {status:"unavailable",symbols:[] as string[]};
    const catalog = await getVerifiedBinanceEquityDirectory(mode);
    return {status:catalog.status,symbols:normalizeList(catalog.symbols).sort()};
  }
  const {getTradableBaseSymbols,shouldIncludeInScannerUniverse,getCryptoDirectoryStatus} = await import("./tradableUniverse");
  const symbols = (await getTradableBaseSymbols()).filter(shouldIncludeInScannerUniverse).sort();
  return {status:symbols.length ? "available" : getCryptoDirectoryStatus() === "unavailable" ? "unavailable" : "empty",symbols};
}

export async function entryBlock(symbol: string, asset: PolicyAsset = "crypto_perp", mode?: string): Promise<string|null> {
  try {
    const base = policySymbol(symbol);
    const p = await readPolicy(asset, mode);
    const reason = policyBlock(p, base);
    if (reason) return reason;
    if (mode && asset === equity && mode !== await equityMode()) return "policy_changed";
    if (asset === "crypto_perp" && mode && mode !== "paper" && mode !== quantEnvironment().network) return "policy_changed";
    const catalog = await directory(p);
    if (catalog.status !== "available") return "catalog_unavailable";
    if (!catalog.symbols.includes(base)) return "instrument_unverified";
    const latest = await readPolicy(asset, mode === "paper" ? "paper" : undefined);
    if (JSON.stringify(latest) !== JSON.stringify(p)) return "policy_changed";
    if (asset==="crypto_perp" && temporarilyUnavailable(base)) return "temporarily_unavailable";
    return null;
  } catch { return "policy_unavailable"; }
}

function effective(p: Policy, directory: string[]) {
  return directory.filter(s => !policyBlock(p,s));
}
export async function policyStatus(asset: PolicyAsset, paper = false) {
  const policy = await readPolicy(asset, paper && asset === "crypto_perp" ? "paper" : undefined);
  const sources = [];
  if (!policy.revision) {
    const keys = asset === equity ? ["TOKENIZED_STOCK_CONTRACT_WATCHLIST"] :
      ["SYMBOL_FILTER_MODE","TRADING_SYMBOLS","SYMBOL_BLACKLIST"];
    for (const key of keys) {
      const row = (await db.execute({sql:"SELECT value FROM system_config WHERE key=?",args:["runtime:"+key]})).rows[0];
      const stored = row ? String(row.value) : null;
      const environment = process.env[key] ?? null;
      sources.push({key,stored,environment,source:stored !== null ? "db" : environment !== null ? "env" : "default"});
    }
  }
  const catalog = await directory(policy);
  const temporary=asset==="crypto_perp"?temporaryRestrictions():[];
  const suspended=new Set(temporary.map(r=>r.symbol));
  return {policy,sources,temporary,...(asset === equity ? {verifiedSymbols:catalog.symbols} : {}),catalogState:catalog.status,effective:effective(policy,catalog.symbols).filter(s=>!suspended.has(s))};
}

async function impact(p: Policy, old: Policy) {
  const stock = p.assetClass === equity;
  const known = new Set((await db.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map(r=>r.name));
  const mode = p.scope.split(":").at(-1)!;
  const symbols = async (table:string,condition:string, environment=false, field="symbol", extra:string[] = []) => {
    if (!known.has(table)) return [];
    const rows = await db.execute({sql:"SELECT DISTINCT "+field+" AS symbol FROM "+table+" WHERE "+condition+
      (environment ? " AND environment=?" : ""),args:environment ? [...extra,quantEnvironment().id] : extra});
    return rows.rows.map(r=>policySymbol(String(r.symbol))).filter(s=>!policyBlock(old,s) && !!policyBlock(p,s));
  };
  if (mode === "paper") return {
    affectedPositions: (await symbols("quant_paper_positions","status='open'")).sort(),affectedOrders:[] as string[],
  };
  const positions = stock ? await symbols("tokenized_stock_contract_positions",
    "status='OPEN' AND quantity>0 AND (metadata_json IS NULL OR NOT json_valid(metadata_json) OR ((json_extract(metadata_json,'$.executionMode') IS NULL OR json_extract(metadata_json,'$.executionMode')=?) AND (json_extract(metadata_json,'$.executionEnvironment') IS NULL OR json_extract(metadata_json,'$.executionEnvironment')=?)))",
    false,"symbol",[mode,quantEnvironment().id]) :
    await symbols("positions","quantity<>0");
  const resting = await symbols(stock?"tokenized_stock_resting_orders":"llm_resting_orders",
    "status IN ('open','preparing','uncertain')" + (stock ? " AND execution_mode=?" : ""),true,"symbol",stock ? [mode] : []);
  const pending = mode==="dry_run" ? [] : stock ? await symbols("tokenized_stock_contract_orders","action='open' AND status IN ('prepared','submitted','uncertain')",true,"contract")
    : await symbols("quant_order_intents","action='open' AND status IN ('prepared','submitted','uncertain')",true);
  return {affectedPositions:positions.sort(),affectedOrders:[...new Set([...resting,...pending])].sort()};
}

type Draft = Partial<Omit<Policy,"recommendation">> & {migrateSymbols?:string[], recommendation?:Partial<EquityPreferences["recommendation"]>} & Pick<Policy,"assetClass"|"scope"|"revision">;
async function compare(draft: Draft) {
  const paper = draft.assetClass === "crypto_perp" && draft.scope?.endsWith(":paper");
  const old = await readPolicy(draft.assetClass, paper ? "paper" : undefined);
  if (old.scope !== draft.scope || old.revision !== draft.revision) throw new PolicyConflict("环境或配置已变化，请重新读取");
  // Legacy watchlist edits do not increment revision until the first policy save.
  if (old.assetClass === equity && !old.revision && Object.hasOwn(draft,"allowedSymbols") &&
      draft.legacyWatchlistVersion !== old.legacyWatchlistVersion)
    throw new PolicyConflict("原白名单已变化，请重新读取");
  const p = {...old};
  for (const k of [...lists,...observationKeys,"entryMode","rangeMode"] as const) {
    if (Object.hasOwn(draft,k)) Object.assign(p,{[k]:draft[k]});
  }
  if (draft.recommendation && typeof draft.recommendation==="object" && !Array.isArray(draft.recommendation))
    p.recommendation={...old.recommendation!,...draft.recommendation};
  validate(p);
  const catalog = await directory(p);
  if (p.assetClass === equity) {
    // A bare token may name both a contract and another verified base.
    for (const key of lists) for (const value of draft[key] ?? []) {
      const token = value.trim().toUpperCase();
      if (token.endsWith("USDT") && catalog.symbols.includes(token))
        throw Error("美股合约标识有歧义，请使用明确的基础代码：" + token);
    }
  }
  const pending = old.pendingEquitySymbols ?? [];
  const migrating = normalizeList(draft.migrateSymbols ?? [], true, true);
  if (migrating.some(s => !pending.includes(s) || !p.allowedSymbols.includes(s) ||
      old.deniedSymbols.includes(s) || p.deniedSymbols.includes(s) ||
      catalog.status !== "available" || !catalog.symbols.includes(s)) ||
      pending.some(s => p.allowedSymbols.includes(s) && !migrating.includes(s)))
    throw Error("请单独勾选待迁移项并核对禁止名单和合约状态");
  if (migrating.length) {
    p.pendingEquitySymbols = pending.filter(s => !migrating.includes(s));
    if (!p.pendingEquitySymbols.length) delete p.pendingEquitySymbols;
  }
  const before = effective(old,catalog.symbols);
  const after = effective(p,catalog.symbols);
  const added = after.filter(s=>!before.includes(s));
  const conflicts = p.allowedSymbols.filter(s=>p.deniedSymbols.includes(s));
  const unverified = p.allowedSymbols.filter(s=>!catalog.symbols.includes(s));
  const enabling = old.entryMode === "manage_only" && p.entryMode === "normal";
  const grants = p.allowedSymbols.filter(s=>!policyBlock(p,s) && !!policyBlock(old,s));
  const expanding = added.length > 0 || enabling || grants.length > 0 ||
    old.deniedSymbols.some(s=>!policyBlock(p,s)) ||
    (old.rangeMode !== p.rangeMode && p.rangeMode === "blacklist");
  if (p.entryMode === "normal" && expanding &&
      (catalog.status !== "available" || grants.some(s=>!catalog.symbols.includes(s))))
    throw Error("目录不可用或新增授权标的未核验");
  const removed = [...new Set([...before,...old.allowedSymbols,...p.deniedSymbols])].filter(s=>!policyBlock(old,s) && policyBlock(p,s));
  const temporary=p.assetClass==="crypto_perp"?temporaryRestrictions():[];
  const suspended=new Set(temporary.map(r=>r.symbol));
  const view = {policy:p,catalogState:catalog.status,temporary,effective:after.filter(s=>!suspended.has(s)),added,removed,conflicts,unverified,
    migrating, requiresConfirmation: migrating.length > 0 || (p.entryMode === "normal" && expanding), ...await impact(p,old)};
  return {old,view,catalog};
}

const previews = new Map<string,{until:number, snapshot:Awaited<ReturnType<typeof compare>>}>();
export async function previewPolicy(draft:Draft) {
  const snapshot = await compare(draft);
  const previewId = randomUUID();
  for (const [key,record] of previews) if (record.until <= Date.now() || previews.size >= 64) previews.delete(key);
  previews.set(previewId,{until:Date.now()+300_000,snapshot});
  return {...snapshot.view,previewId};
}

export async function applyPolicy(input:{previewId:string,expectedRevision:number,confirmExpansion?:boolean}) {
  const saved = previews.get(input.previewId);
  previews.delete(input.previewId);
  if (!saved || saved.until <= Date.now()) throw new PolicyConflict("预览已过期，请重新预览");
  const {old,view} = saved.snapshot;
  if (old.revision !== input.expectedRevision || (view.requiresConfirmation && input.confirmExpansion !== true))
    throw new PolicyConflict("版本不一致或缺少授权确认");
  if (JSON.stringify(await compare({...view.policy,migrateSymbols:view.migrating})) !== JSON.stringify(saved.snapshot))
    throw new PolicyConflict("目录、名单或订单状态已变化，请重新预览");
  const policy = {...view.policy,revision:old.revision+1};
  delete policy.legacyWatchlistVersion;
  // Re-read in the write transaction, including the raw legacy CSV version.
  const tx=await db.transaction("write");
  try {
    const current = await loadPolicy(tx,old.assetClass,old.scope.endsWith(":paper") ? "paper" : undefined);
    if (saved.until <= Date.now() || JSON.stringify(current) !== JSON.stringify(old))
      throw new PolicyConflict("预览已过期或环境已切换");
    const result = await tx.execute({sql:`INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at
      WHERE json_extract(system_config.value,'$.revision')=?`,args:[keyFor(policy),JSON.stringify(policy),new Date().toISOString(),old.revision]});
    if (result.rowsAffected !== 1) throw new PolicyConflict("请刷新后重试");
    await tx.commit();
  } finally {tx.close()}
  if(policy.assetClass==="crypto_perp") advanceRiskConfigRevision();
  return policy;
}
