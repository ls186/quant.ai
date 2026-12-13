/**
 * 符号黑白名单注册表（支持运行时动态更新，免重启）
 *
 * 两种模式：
 * 1. 白名单模式（默认）：只允许配置的币种交易
 * 2. 黑名单模式：允许所有币种交易，除了黑名单中的
 *
 * 读取 system_config 中的配置，缺失则回退到环境变量与默认值
 */
import { createClient } from "../database/runtimeClient";
import { createLogger } from "../utils/loggerUtils";
import { scannerEventBus } from "../scanner/utils/eventBus";
import { getTradableBaseSymbols } from "./tradableUniverse";

const logger = createLogger({ name: "symbol-registry", level: "info" });

const dbClient = createClient({
  url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

// 缓存
let cachedWhitelist: string[] | null = null;
let cachedBlacklist: string[] | null = null;
let cachedMode: "whitelist" | "blacklist" | null = null;
let lastLoadedAt = 0;
let lastLoggedFilterSummary = "";
function logFilterSummaryOnce(summary: string): void {
  if (summary === lastLoggedFilterSummary) return;
  lastLoggedFilterSummary = summary;
  logger.info(summary);
}
const CACHE_TTL_MS = 10_000; // 10秒缓存，避免高频读库

// 从扫描器发现的新币种集合（黑名单模式下使用）
const discoveredSymbols = new Set<string>();

function parseSymbols(str: string | undefined, defaultVal: string = "BTC,ETH,SOL,XRP,DOGE,BCH"): string[] {
  const s = (str || defaultVal).split(",").map((x) => normalizeBaseSymbol(x)).filter(Boolean);
  return Array.from(new Set(s));
}

/**
 * 加载配置（从数据库或环境变量）
 */
async function loadConfig(): Promise<{ mode: "whitelist" | "blacklist"; whitelist: string[]; blacklist: string[] }> {
  try {
    const res = await dbClient.execute({
      sql: `SELECT key, value FROM system_config WHERE key IN (?, ?, ?)`,
      args: ["runtime:SYMBOL_FILTER_MODE", "runtime:TRADING_SYMBOLS", "runtime:SYMBOL_BLACKLIST"]
    });

    const config: Record<string, string> = {};
    res.rows.forEach((row: any) => {
      const key = String(row.key).replace("runtime:", "");
      config[key] = String(row.value);
    });

    const mode = (config.SYMBOL_FILTER_MODE || process.env.SYMBOL_FILTER_MODE || "whitelist") as "whitelist" | "blacklist";
    const whitelist = parseSymbols(config.TRADING_SYMBOLS || process.env.TRADING_SYMBOLS);
    const blacklist = parseSymbols(config.SYMBOL_BLACKLIST || process.env.SYMBOL_BLACKLIST || "", "");

    return { mode, whitelist, blacklist };
  } catch (e) {
    logger.warn(`读取符号过滤配置失败，使用环境变量或默认: ${String(e)}`);
    const mode = (process.env.SYMBOL_FILTER_MODE || "whitelist") as "whitelist" | "blacklist";
    const whitelist = parseSymbols(process.env.TRADING_SYMBOLS);
    const blacklist = parseSymbols(process.env.SYMBOL_BLACKLIST || "", "");
    return { mode, whitelist, blacklist };
  }
}

/**
 * 获取当前允许交易的基础币种（运行时读取+短缓存）
 *
 * 白名单模式：只返回配置的币种
 * 黑名单模式：返回所有已发现的币种，除了黑名单中的
 */
export async function getAllowedSymbols(): Promise<string[]> {
  const now = Date.now();

  // 缓存未过期，直接返回
  if (cachedMode && cachedWhitelist && cachedBlacklist && (now - lastLoadedAt) < CACHE_TTL_MS) {
    if (cachedMode === "whitelist") {
      return await buildWhitelistAllowedSymbols(cachedWhitelist);
    } else {
      // 黑名单模式：返回所有已发现的币种 - 黑名单
      const allowed = await buildBlacklistAllowedSymbols(cachedWhitelist, cachedBlacklist);
      // 确保至少包含白名单中的基础币种
      return allowed.sort();
    }
  }

  // 重新加载配置
  const config = await loadConfig();
  cachedMode = config.mode;
  cachedWhitelist = config.whitelist;
  cachedBlacklist = config.blacklist;
  lastLoadedAt = now;

  // 初始化已发现币种集合
  if (discoveredSymbols.size === 0) {
    cachedWhitelist.forEach(s => discoveredSymbols.add(s));
  }

  if (cachedMode === "whitelist") {
    logFilterSummaryOnce(`符号过滤模式: 白名单 (${cachedWhitelist.length}个币种)`);
    const universe = await safeTradableUniverse();
    const universeSet = new Set(universe);
    const allowed = universe.length > 0
      ? cachedWhitelist.filter((symbol) => universeSet.has(symbol))
      : cachedWhitelist;
    const unsupported = universe.length > 0
      ? cachedWhitelist.filter((symbol) => !universeSet.has(symbol))
      : [];
    if (unsupported.length > 0) {
      logger.warn(`白名单中存在交易所不可执行合约，已跳过: ${unsupported.join(",")}`);
    }
    return allowed;
  } else {
    const allowed = await buildBlacklistAllowedSymbols(cachedWhitelist, cachedBlacklist);
    logFilterSummaryOnce(`符号过滤模式: 黑名单 (已发现${discoveredSymbols.size}个币种, 黑名单${cachedBlacklist!.length}个)`);
    return allowed.sort();
  }
}

/**
 * 检查单个币种是否允许交易
 */
async function buildBlacklistAllowedSymbols(whitelist: string[], blacklist: string[] | null): Promise<string[]> {
  const blocked = new Set((blacklist || []).map((symbol) => normalizeBaseSymbol(symbol)));
  const universe = await safeTradableUniverse();
  const source = universe.length > 0
    ? universe
    : Array.from(new Set([...discoveredSymbols, ...whitelist]));
  return source.filter((symbol) => !blocked.has(symbol)).sort();
}

async function buildWhitelistAllowedSymbols(whitelist: string[]): Promise<string[]> {
  const universe = await safeTradableUniverse();
  if (universe.length === 0) return whitelist;
  const universeSet = new Set(universe);
  return whitelist.filter((symbol) => universeSet.has(symbol));
}

async function safeTradableUniverse(): Promise<string[]> {
  try {
    return await getTradableBaseSymbols();
  } catch (error) {
    logger.warn(`读取交易所可执行合约 universe 失败，回退到本地符号集合: ${String(error)}`);
    return [];
  }
}

export async function isSymbolAllowed(symbol: string): Promise<boolean> {
  const upperSymbol = normalizeBaseSymbol(symbol);

  // 加载配置（带缓存）
  const now = Date.now();
  if (!cachedMode || !cachedWhitelist || !cachedBlacklist || (now - lastLoadedAt) >= CACHE_TTL_MS) {
    await getAllowedSymbols();
  }

  if (cachedMode === "whitelist") {
    const allowed = await buildWhitelistAllowedSymbols(cachedWhitelist!);
    return allowed.includes(upperSymbol);
  } else {
    // 黑名单模式：不在黑名单中就允许
    const allowed = await buildBlacklistAllowedSymbols(cachedWhitelist!, cachedBlacklist);
    return allowed.includes(upperSymbol);
  }
}

/**
 * 注册从扫描器发现的新币种（仅在黑名单模式下生效）
 */
function normalizeBaseSymbol(symbol: string): string {
  return String(symbol || "").trim().toUpperCase().replace(/[-_]?USDT$/i, "");
}

export function registerDiscoveredSymbol(symbol: string): void {
  const upperSymbol = normalizeBaseSymbol(symbol);
  const wasNew = !discoveredSymbols.has(upperSymbol);
  discoveredSymbols.add(upperSymbol);

  if (wasNew && cachedMode === "blacklist") {
    logger.info(`发现新币种: ${upperSymbol} (总计${discoveredSymbols.size}个已发现币种)`);
  }
}

/**
 * 获取当前过滤模式
 */
export async function getSymbolFilterMode(): Promise<"whitelist" | "blacklist"> {
  if (!cachedMode) {
    await getAllowedSymbols();
  }
  return cachedMode || "whitelist";
}

/**
 * 获取白名单列表
 */
export async function getWhitelist(): Promise<string[]> {
  if (!cachedWhitelist) {
    await getAllowedSymbols();
  }
  return cachedWhitelist || [];
}

/**
 * 获取黑名单列表
 */
export async function getBlacklist(): Promise<string[]> {
  if (!cachedBlacklist) {
    await getAllowedSymbols();
  }
  return cachedBlacklist || [];
}

/**
 * 获取所有已发现的币种（黑名单模式专用）
 */
export function getDiscoveredSymbols(): string[] {
  return Array.from(discoveredSymbols).sort();
}

/**
 * 强制刷新缓存（配置更新后调用）
 */
export async function refreshAllowedSymbols(): Promise<string[]> {
  cachedWhitelist = null;
  cachedBlacklist = null;
  cachedMode = null;
  lastLoadedAt = 0;
  const list = await getAllowedSymbols();
  scannerEventBus.emit("config:scanner_updated");
  logger.info(`符号过滤配置已刷新 (模式: ${cachedMode})`);
  return list;
}

/**
 * 将指定符号加入黑名单（持久化到 system_config）
 */
export async function addToBlacklist(symbol: string): Promise<void> {
  const upper = String(symbol || "").trim().toUpperCase();
  if (!upper) return;
  try {
    const res = await dbClient.execute({ sql: `SELECT value FROM system_config WHERE key = ?`, args: ["runtime:SYMBOL_BLACKLIST"] });
    let current = "";
    if (res.rows && res.rows.length > 0) {
      current = String((res.rows[0] as any).value || "");
    }
    const list = parseSymbols(current, "");
    if (!list.includes(upper)) list.push(upper);
    const now = new Date().toISOString();
    await dbClient.execute({ sql: `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)`, args: ["runtime:SYMBOL_BLACKLIST", list.join(","), now] });
    await refreshAllowedSymbols();
    logger.info(`已加入黑名单: ${upper}`);
  } catch (e) {
    logger.warn(`加入黑名单失败: ${upper} -> ${String(e)}`);
  }
}

export async function addToWhitelist(symbol: string): Promise<void> {
  const upper = String(symbol || "").trim().toUpperCase();
  if (!upper) return;
  try {
    const res = await dbClient.execute({ sql: `SELECT value FROM system_config WHERE key = ?`, args: ["runtime:TRADING_SYMBOLS"] });
    let current = "";
    if (res.rows && res.rows.length > 0) {
      current = String((res.rows[0] as any).value || "");
    }
    const list = parseSymbols(current);
    if (!list.includes(upper)) list.push(upper);
    const now = new Date().toISOString();
    await dbClient.execute({ sql: `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)`, args: ["runtime:TRADING_SYMBOLS", list.join(","), now] });
    await refreshAllowedSymbols();
    logger.info(`已加入白名单: ${upper}`);
  } catch (e) {
    logger.warn(`加入白名单失败: ${upper} -> ${String(e)}`);
  }
}

/**
 * 设置符号过滤模式（持久化到 system_config）
 */
export async function setSymbolFilterMode(mode: "whitelist" | "blacklist"): Promise<void> {
  if (mode !== "whitelist" && mode !== "blacklist") {
    throw new Error(`无效的符号过滤模式: ${mode}，只能为 whitelist 或 blacklist`);
  }
  try {
    const now = new Date().toISOString();
    await dbClient.execute({
      sql: `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)`,
      args: ["runtime:SYMBOL_FILTER_MODE", mode, now]
    });
    await refreshAllowedSymbols();
    logger.info(`符号过滤模式已设置为: ${mode}`);
  } catch (e) {
    logger.warn(`设置符号过滤模式失败: ${String(e)}`);
    throw e;
  }
}

/**
 * 设置白名单（完全替换，持久化到 system_config）
 */
export async function setWhitelist(symbols: string[]): Promise<void> {
  const normalized = symbols.map(s => s.trim().toUpperCase()).filter(Boolean);
  if (normalized.length === 0) {
    throw new Error("白名单不能为空");
  }
  try {
    const now = new Date().toISOString();
    const value = normalized.join(",");
    await dbClient.execute({
      sql: `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)`,
      args: ["runtime:TRADING_SYMBOLS", value, now]
    });
    await refreshAllowedSymbols();
    logger.info(`白名单已更新: ${value}`);
  } catch (e) {
    logger.warn(`设置白名单失败: ${String(e)}`);
    throw e;
  }
}

/**
 * 设置黑名单（完全替换，持久化到 system_config）
 */
export async function setBlacklist(symbols: string[]): Promise<void> {
  const normalized = symbols.map(s => s.trim().toUpperCase()).filter(Boolean);
  // 黑名单可以为空
  try {
    const now = new Date().toISOString();
    const value = normalized.join(",");
    await dbClient.execute({
      sql: `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)`,
      args: ["runtime:SYMBOL_BLACKLIST", value, now]
    });
    await refreshAllowedSymbols();
    logger.info(`黑名单已更新: ${value || '(空)'}`);
  } catch (e) {
    logger.warn(`设置黑名单失败: ${String(e)}`);
    throw e;
  }
}
