import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { evidenceHash, evidenceTime, object, type EvidenceRow, type HoldingEvidence } from "./holdingDiagnostics";

const CONFIG_NUMBERS = ["MAX_LEVERAGE", "EXTREME_STOP_LOSS_PERCENT", "MIN_HOLD_MS_STOPLOSS", "MIN_HOLD_MS_TRAILING",
  "MIN_HOLD_MS_PARTIAL", "STOPLOSS_CONFIRMATION_CHECKS", "TRAILING_PEAK_HOLD_MS", "MAX_POSITIONS"];
const QUANT_NUMBERS = ["leverage", "marginUsdt", "maxPositions", "maxTotalMarginUsdt", "maxDailyLossUsdt", "maxTradeLossUsdt",
  "maxPortfolioLossUsdt", "maxCorrelatedLossUsdt", "maxSideNotionalUsdt", "feeBpsPerSide", "slippageBpsPerSide", "maxSpreadBps", "aiMinHoldMinutes", "minRewardRisk", "maxStrategyLossShare"];
const CONFIG_ENUMS: Record<string, string[]> = {
  EXCHANGE: ["binance", "okx", "gate"], GLOBAL_RISK_OVERRIDE_ENABLED: ["true", "false"],
  TRADING_STRATEGY: ["balanced", "conservative", "aggressive", "aggressive-team", "ai-autonomous", "scanner-driven",
    "multi-agent-consensus", "alpha-beta", "ultra-short", "swing-trend", "medium-long", "rebate-farming"],
};
const CONFIG_KEYS = [...CONFIG_NUMBERS, ...Object.keys(CONFIG_ENUMS), "MULTI_QUANT_CONFIG"].map(k => `runtime:${k}`);

function safeConfig(row: EvidenceRow) {
  const key = String(row.key), short = key.replace(/^runtime:/, "");
  let value: unknown = null;
  if (CONFIG_NUMBERS.includes(short) && typeof row.value === "string" && row.value.trim() !== "" && Number.isFinite(Number(row.value))) value = Number(row.value);
  if (CONFIG_ENUMS[short]?.includes(String(row.value))) value = row.value;
  if (short === "MULTI_QUANT_CONFIG") {
    const raw = object(row.value), clean: EvidenceRow = {};
    for (const name of QUANT_NUMBERS) if (typeof raw[name] === "number" && Number.isFinite(raw[name])) clean[name] = raw[name];
    for (const [name, values] of Object.entries({ mode: ["multi", "legacy"], execution: ["paper", "testnet", "live"],
      timeframe: ["1m", "5m", "15m"], selection: ["rules", "ai", "manual"], direction: ["both", "long", "short"] }))
      if (values.includes(String(raw[name]))) clean[name] = raw[name];
    value = clean;
  }
  return { key, value, updatedAt: evidenceTime(row.updated_at), source: "saved_database_config_not_process_effective_config" };
}

/** This standalone reader needs Node >=22.13; it is NOT imported by the trading server. */
export async function readHoldingSnapshot(databasePath: string, maxRows = 100000) {
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > 1000000) throw new Error("maxRows 必须为 1 至 1000000 的整数");
  if (/^(file:|https?:|libsql:)/i.test(databasePath)) throw new Error("只允许明确的本地文件路径，不接受数据库 URL");
  const file = realpathSync(resolve(databasePath));
  if (!statSync(file).isFile()) throw new Error("数据库路径不是文件");
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || major === 22 && minor < 13) throw new Error("只读诊断工具需要 Node.js 22.13+；交易服务的 Node.js 要求不变");
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true, allowExtension: false });
  const missingTables: string[] = [];
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=5000; BEGIN");
    const select = (sql: string, args: (string | number)[] = []) => {
      const statement = db.prepare(sql); statement.setReadBigInts(true);
      return statement.all(...args).map(row => Object.fromEntries(Object.entries(row).map(([key, value]) =>
        [key, typeof value === "bigint" ? value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(value) : value.toString() : value]))) as EvidenceRow[];
    };
    const tables = new Set(select("SELECT name FROM sqlite_master WHERE type IN ('table','view')").map(r => String(r.name)));
    const read = (table: string, columns: string[], order: string[]) => {
      if (!tables.has(table)) { missingTables.push(table); return []; }
      const available = new Set(select(`PRAGMA table_info("${table}")`).map(r => String(r.name)));
      const absent = columns.filter(c => !available.has(c));
      if (absent.length) missingTables.push(`${table}:missing_columns:${absent.join(",")}`);
      const rows = select(`SELECT ${columns.map(c => available.has(c) ? `"${c}"` : `NULL AS "${c}"`).join(",")} FROM "${table}" ORDER BY ${order.filter(c => available.has(c)).map(c => `"${c}"`).join(",") || "1"} LIMIT ?`, [maxRows + 1]);
      if (rows.length > maxRows) throw new Error(`${table} 超过读取上限；拒绝截断后生成统计`);
      return rows;
    };
    // The view allocates shared exchange fills to their owners; raw + allocated fills must never be summed.
    if (!tables.has("quant_owned_fills") && tables.has("quant_pool_fill_allocations") && select("SELECT 1 FROM quant_pool_fill_allocations LIMIT 1").length)
      throw new Error("存在共享成交分配但缺少归属视图，不能安全生成持仓报告");
    const fillTable = tables.has("quant_owned_fills") ? "quant_owned_fills" : "quant_exchange_fills";
    const data: HoldingEvidence = {
      fills: read(fillTable, ["environment", "contract", "fill_id", "position_uid", "order_id", "payload", "timestamp", "type", "pnl"], ["environment", "contract", "timestamp", "fill_id", "position_uid"]),
      trades: read("trades", ["id", "order_id", "symbol", "position_uid", "side", "type", "price", "quantity", "leverage", "pnl", "fee", "timestamp", "status"], ["timestamp", "id"]),
      events: read("quant_events", ["id", "symbol", "strategy", "execution", "status", "reason", "payload", "created_at"], ["created_at", "id"]),
      orders: read("quant_order_intents", ["client_order_id", "environment", "execution", "symbol", "action", "order_id", "status", "context_json", "created_at", "updated_at"], ["environment", "created_at", "client_order_id"]),
      positions: read("positions", ["position_uid", "symbol", "quantity", "opened_at", "intent_note", "opened_strategy"], ["position_uid"]),
      exitRequests: read("quant_exit_requests", ["position_uid", "environment", "context_json", "created_at"], ["environment", "position_uid"]),
      protections: read("quant_protection_observations", ["id", "environment", "position_uid", "observed_at"], ["environment", "position_uid", "observed_at", "id"]),
      actions: read("trade_action_arbitrations", ["id", "position_uid", "source", "reason_code", "decision", "created_at"], ["created_at", "id"]),
      missingTables,
    };
    const config: ReturnType<typeof safeConfig>[] = [];
    let binding: { environment: string | null; updatedAt: number | null } | null = null;
    if (tables.has("system_config")) {
      const saved = select(`SELECT key,value,updated_at FROM system_config WHERE key IN (${[...CONFIG_KEYS, "quant:execution_environment"].map(() => "?").join(",")}) ORDER BY key`, [...CONFIG_KEYS, "quant:execution_environment"]);
      for (const row of saved) {
        if (row.key === "quant:execution_environment") {
          const id = object(row.value).id;
          binding = { environment: typeof id === "string" && /^(binance|okx|gate):(testnet|live):[a-f0-9]{24}$/.test(id) ? id : null, updatedAt: evidenceTime(row.updated_at) };
        } else config.push(safeConfig(row));
      }
    } else missingTables.push("system_config");
    const database = { pathHash: evidenceHash(file), snapshotDigest: evidenceHash(data), fillSource: fillTable,
      binding, savedConfig: config, runtimeInstanceVerified: false, activeEnvironmentInferredFromBinding: false,
      latestFillAt: data.fills.reduce((latest, row) => Math.max(latest, evidenceTime(row.timestamp) ?? 0), 0) || null,
      latestTradeAt: data.trades.reduce((latest, row) => Math.max(latest, evidenceTime(row.timestamp) ?? 0), 0) || null,
      latestQuantEventAt: data.events.reduce((latest, row) => Math.max(latest, evidenceTime(row.created_at) ?? 0), 0) || null };
    return { data, database };
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
    db.close();
  }
}
