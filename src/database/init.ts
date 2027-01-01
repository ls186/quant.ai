import {isPolicyKey} from "../system/policyKeys";
/**
 * quant.ai - AI 加密货币自动交易系统
 * Copyright (C) 2025 sixi
 * 
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 * 
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 * 
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

/**
 * 数据库初始化脚本
 */
import "dotenv/config";
import { quantEnvironment } from "../quant/environment";
import { accountHistoryStatsIndexesMigration, configuredInitialBalance, seedConfiguredAccountHistory } from "./accountHistorySeed";
import type { Client, InStatement } from "@libsql/client";
import { createClient } from "./runtimeClient";
import { ensureDatabaseWal } from "./wal";
import { nullableAccountUplMigration } from "./nullableAccountUpl";
import { bootstrapSchema } from "./bootstrapSchema";
import { chronologicalIndexesMigration } from "./chronologicalIndexes";
import { positionPeakTimeMigration } from "./positionPeakTime";
import { dynamicReduceStateMigration } from "./dynamicReduceState";
import { createLogger } from "../utils/loggerUtils";
import { ensureMigrationTable, runMigration } from "./migrations";
import { backfillStrategySpecAttribution, ensureStrategySpecAttribution } from "../utils/strategySpecAttribution";
import { ensureNewsInsightTables } from "./newsInsightSchema";
import { ensureFileDatabasePathSync, getPrimaryDatabaseUrl } from "./fileDatabase";
import { ensurePositionCycleTransitionTable } from "../utils/positionCycleRelations";
import { ensureTradeActionArbitrationTable } from "../utils/tradeActionArbiter";
import {
  SYSTEM_DEFAULT_ACCOUNT_CONFIG,
  SYSTEM_DEFAULT_RUNTIME_CONFIG,
} from "../config/systemDefaultParams";

const logger = createLogger({
  name: "database-init",
  level: "info",
});

interface InitDatabaseOptions {
  exitOnError?: boolean;
}

function resolveRuntimeDefaultSeedValue(key: string, fallback: string): string {
  const envValue = process.env[key];
  if (typeof envValue === "string" && envValue.length > 0) return envValue;
  if (key === "NOTIFICATION_ENABLED") {
    return String(Boolean(
      process.env.NOTIFICATION_WEBHOOK_URL
      || process.env.NOTIFICATION_TELEGRAM_BOT_TOKEN
      || process.env.NOTIFICATION_BARK_URL,
    ));
  }
  return fallback;
}

function resolveAccountDefaultSeedValue(key: string, fallback: string): string {
  const envKey = key === "account_stop_loss_usdt"
    ? "ACCOUNT_STOP_LOSS_USDT"
    : key === "account_take_profit_usdt"
      ? "ACCOUNT_TAKE_PROFIT_USDT"
      : "";
  const envValue = envKey ? process.env[envKey] : undefined;
  return typeof envValue === "string" && envValue.length > 0 ? envValue : fallback;
}

export async function ensureSystemDefaultConfig(client: Pick<Client, "batch">): Promise<void> {
  const nowIso = new Date().toISOString();
  const statements: InStatement[] = [];
  for (const [key, fallback] of SYSTEM_DEFAULT_RUNTIME_CONFIG) {
    if(isPolicyKey(key)) continue;
    statements.push({
      sql: "INSERT OR IGNORE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)",
      args: [`runtime:${key}`, resolveRuntimeDefaultSeedValue(key, fallback), nowIso],
    });
  }
  for (const [key, fallback] of SYSTEM_DEFAULT_ACCOUNT_CONFIG) {
    statements.push({
      sql: "INSERT OR IGNORE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)",
      args: [key, resolveAccountDefaultSeedValue(key, fallback), nowIso],
    });
  }
  statements.push({
    sql: "INSERT OR IGNORE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)",
    args: ["operation_mode", "market_scanner", nowIso],
  });
  // Seed one coherent default set, retaining every existing runtime override.
  await client.batch(statements, "write");
}

async function performDatabaseInitialization() {
  let ownedClient: ReturnType<typeof createClient> | undefined;
  try {
    const dbUrl = getPrimaryDatabaseUrl();
    const initialBalance = configuredInitialBalance();

    logger.info(`初始化数据库: ${dbUrl}`);

    ensureFileDatabasePathSync(dbUrl);
    await ensureDatabaseWal(dbUrl);

    const client = ownedClient = createClient({
      url: dbUrl,
    });

    await seedConfiguredAccountHistory(client, initialBalance, "startup");
    // 旧库可能还保留 symbol UNIQUE 的 positions 表；先补齐新版索引依赖的列，再执行完整 schema。
    const addLegacyColumnIfMissing = async (table: string, column: string, ddl: string) => {
      const info = await client.execute({ sql: `PRAGMA table_info(${table})`, args: [] });
      if (info.rows.length === 0) return;
      const names = new Set<string>(info.rows.map((row: any) => String(row.name)));
      if (!names.has(column)) {
        await client.execute({ sql: `ALTER TABLE ${table} ADD COLUMN ${ddl}`, args: [] });
      }
    };
    await addLegacyColumnIfMissing("account_history", "environment", "environment TEXT");
    await addLegacyColumnIfMissing("trades", "position_uid", "position_uid TEXT");
    await addLegacyColumnIfMissing("trades", "time_horizon", "time_horizon TEXT DEFAULT 'medium_term'");
    await addLegacyColumnIfMissing("trades", "risk_profile", "risk_profile TEXT DEFAULT 'medium_term'");
    await addLegacyColumnIfMissing("trades", "order_source", "order_source TEXT");
    await addLegacyColumnIfMissing("trades", "opened_strategy", "opened_strategy TEXT");
    await addLegacyColumnIfMissing("positions", "position_uid", "position_uid TEXT");
    await addLegacyColumnIfMissing("positions", "exchange_position_key", "exchange_position_key TEXT");
    await addLegacyColumnIfMissing("positions", "time_horizon", "time_horizon TEXT DEFAULT 'medium_term'");
    await addLegacyColumnIfMissing("positions", "risk_profile", "risk_profile TEXT DEFAULT 'medium_term'");

    // 执行建表语句
    logger.info("创建数据库表...");
    await bootstrapSchema(client);
    await runMigration(client, {
      id: "20261206_account_history_wallet_balance",
      description: "保存账户快照中的 USDT 钱包余额",
      checksum: "account-history-wallet-balance:v1",
      up: async (migrationClient) => {
        const { rows } = await migrationClient.execute("PRAGMA table_info(account_history)");
        if (!rows.some(row => row.name === "wallet_balance_usdt")) {
          await migrationClient.execute("ALTER TABLE account_history ADD COLUMN wallet_balance_usdt REAL");
        }
      },
    });
    await runMigration(client, nullableAccountUplMigration);
    await ensureMigrationTable(client);

    await runMigration(client, {
      id: "20260618_logical_position_profiles",
      description: "支持多周期逻辑仓位：position_uid、仓位档案与交易所多空聚合键",
      checksum: "positions:logical-profiles:v1,trades:position-attribution:v1",
      up: async (migrationClient) => {
        const addColumnIfMissing = async (table: string, column: string, ddl: string) => {
          const info = await migrationClient.execute({ sql: `PRAGMA table_info(${table})`, args: [] });
          const names = new Set<string>(info.rows.map((row: any) => String(row.name)));
          if (!names.has(column)) {
            await migrationClient.execute({ sql: `ALTER TABLE ${table} ADD COLUMN ${ddl}`, args: [] });
          }
        };

        await addColumnIfMissing("trades", "position_uid", "position_uid TEXT");
        await addColumnIfMissing("trades", "time_horizon", "time_horizon TEXT DEFAULT 'medium_term'");
        await addColumnIfMissing("trades", "risk_profile", "risk_profile TEXT DEFAULT 'medium_term'");

        const positionsInfo = await migrationClient.execute({ sql: "PRAGMA table_info(positions)", args: [] });
        const positionColumns = new Set<string>(positionsInfo.rows.map((row: any) => String(row.name)));
        const ddlResult = await migrationClient.execute({
          sql: "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'positions' LIMIT 1",
          args: [],
        });
        const positionsDdl = String((ddlResult.rows[0] as any)?.sql || "");
        const hasLegacySymbolUnique = /\bsymbol\s+TEXT\s+NOT\s+NULL\s+UNIQUE\b/i.test(positionsDdl);

        if (hasLegacySymbolUnique) {
          await migrationClient.execute({ sql: "ALTER TABLE positions RENAME TO positions_profile_migration_old", args: [] });
          await migrationClient.execute({
            sql: `CREATE TABLE positions (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              position_uid TEXT UNIQUE,
              exchange TEXT DEFAULT 'gate',
              exchange_position_key TEXT,
              symbol TEXT NOT NULL,
              quantity REAL NOT NULL,
              entry_price REAL NOT NULL,
              current_price REAL NOT NULL,
              liquidation_price REAL NOT NULL,
              unrealized_pnl REAL NOT NULL,
              leverage INTEGER NOT NULL,
              side TEXT NOT NULL,
              profit_target REAL,
              stop_loss REAL,
              tp_order_id TEXT,
              sl_order_id TEXT,
              entry_order_id TEXT NOT NULL,
              opened_at TEXT NOT NULL,
              confidence REAL,
              risk_usd REAL,
              peak_pnl_percent REAL DEFAULT 0,
              peak_pnl_at INTEGER,
              partial_close_percentage REAL DEFAULT 0,
              last_add_price REAL,
              dynamic_reduce_accumulated REAL DEFAULT 0,
              dynamic_reduce_at INTEGER,
              loss_reduce_recovery_pending INTEGER DEFAULT 0,
              loss_reduce_realized_pnl REAL DEFAULT 0,
              breakeven_reanchor_flag INTEGER DEFAULT 0,
              pyramid_layer_index INTEGER DEFAULT 0,
              time_horizon TEXT DEFAULT 'medium_term',
              risk_profile TEXT DEFAULT 'medium_term',
              source TEXT,
              opened_strategy TEXT,
              intent_note TEXT
            )`,
            args: [],
          });

          const expr = (column: string, fallback: string) =>
            positionColumns.has(column) ? column : fallback;
          const exchangeExpr = positionColumns.has("exchange")
            ? "COALESCE(exchange, 'gate')"
            : `'${String(process.env.EXCHANGE || "gate").replace(/'/g, "''")}'`;
          const sideExpr = "COALESCE(side, 'long')";
          const symbolExpr = "UPPER(symbol)";
          const positionUidExpr = positionColumns.has("position_uid")
            ? "COALESCE(position_uid, 'legacy-' || UPPER(symbol) || '-' || LOWER(COALESCE(side, 'long')) || '-' || COALESCE(strftime('%s', opened_at), CAST(id AS TEXT)) || '-' || CAST(id AS TEXT))"
            : "'legacy-' || UPPER(symbol) || '-' || LOWER(COALESCE(side, 'long')) || '-' || COALESCE(strftime('%s', opened_at), CAST(id AS TEXT)) || '-' || CAST(id AS TEXT)";
          const exchangeKeyExpr = positionColumns.has("exchange_position_key")
            ? `COALESCE(exchange_position_key, LOWER(${exchangeExpr}) || ':' || UPPER(symbol) || ':' || LOWER(COALESCE(side, 'long')))`
            : `LOWER(${exchangeExpr}) || ':' || ${symbolExpr} || ':' || LOWER(${sideExpr})`;

          await migrationClient.execute({
            sql: `INSERT INTO positions (
              id, position_uid, exchange, exchange_position_key, symbol, quantity, entry_price, current_price,
              liquidation_price, unrealized_pnl, leverage, side, profit_target, stop_loss, tp_order_id,
              sl_order_id, entry_order_id, opened_at, confidence, risk_usd, peak_pnl_percent, peak_pnl_at,
              partial_close_percentage, last_add_price, dynamic_reduce_accumulated, breakeven_reanchor_flag,
              dynamic_reduce_at, loss_reduce_recovery_pending, loss_reduce_realized_pnl,
              pyramid_layer_index, time_horizon, risk_profile, source, opened_strategy, intent_note
            )
            SELECT
              id,
              ${positionUidExpr},
              ${exchangeExpr},
              ${exchangeKeyExpr},
              symbol,
              quantity,
              entry_price,
              current_price,
              liquidation_price,
              unrealized_pnl,
              leverage,
              side,
              ${expr("profit_target", "NULL")},
              ${expr("stop_loss", "NULL")},
              ${expr("tp_order_id", "NULL")},
              ${expr("sl_order_id", "NULL")},
              ${expr("entry_order_id", "'legacy-' || UPPER(symbol) || '-' || CAST(id AS TEXT)")},
              ${expr("opened_at", "datetime('now')")},
              ${expr("confidence", "NULL")},
              ${expr("risk_usd", "NULL")},
              ${expr("peak_pnl_percent", "0")},
              ${expr("peak_pnl_at", "NULL")},
              ${expr("partial_close_percentage", "0")},
              ${expr("last_add_price", "NULL")},
              ${expr("dynamic_reduce_accumulated", "0")},
              ${expr("breakeven_reanchor_flag", "0")},
              ${expr("dynamic_reduce_at", "NULL")},
              ${expr("loss_reduce_recovery_pending", "0")},
              ${expr("loss_reduce_realized_pnl", "0")},
              ${expr("pyramid_layer_index", "0")},
              ${expr("time_horizon", "'medium_term'")},
              ${expr("risk_profile", "'medium_term'")},
              ${expr("source", "'legacy'")},
              ${expr("opened_strategy", "NULL")},
              ${expr("intent_note", "NULL")}
            FROM positions_profile_migration_old`,
            args: [],
          });
          await migrationClient.execute({ sql: "DROP TABLE positions_profile_migration_old", args: [] });
        } else {
          await addColumnIfMissing("positions", "position_uid", "position_uid TEXT");
          await addColumnIfMissing("positions", "exchange", "exchange TEXT DEFAULT 'gate'");
          await addColumnIfMissing("positions", "exchange_position_key", "exchange_position_key TEXT");
          await addColumnIfMissing("positions", "time_horizon", "time_horizon TEXT DEFAULT 'medium_term'");
          await addColumnIfMissing("positions", "risk_profile", "risk_profile TEXT DEFAULT 'medium_term'");
          await addColumnIfMissing("positions", "source", "source TEXT");
          await addColumnIfMissing("positions", "opened_strategy", "opened_strategy TEXT");
          await addColumnIfMissing("positions", "intent_note", "intent_note TEXT");
        }

        await migrationClient.execute({
          sql: `UPDATE positions
                SET position_uid = COALESCE(
                  position_uid,
                  'legacy-' || UPPER(symbol) || '-' || LOWER(COALESCE(side, 'long')) || '-' || COALESCE(strftime('%s', opened_at), CAST(id AS TEXT)) || '-' || CAST(id AS TEXT)
                )`,
          args: [],
        });
        await migrationClient.execute({
          sql: `UPDATE positions
                SET exchange = COALESCE(exchange, ?),
                    time_horizon = COALESCE(time_horizon, 'medium_term'),
                    risk_profile = COALESCE(risk_profile, 'medium_term'),
                    source = COALESCE(source, 'legacy')`,
          args: [String(process.env.EXCHANGE || "gate").toLowerCase()],
        });
        await migrationClient.execute({
          sql: `UPDATE positions
                SET exchange_position_key = COALESCE(
                  exchange_position_key,
                  LOWER(exchange) || ':' || UPPER(symbol) || ':' || LOWER(COALESCE(side, 'long'))
                )`,
          args: [],
        });
        await migrationClient.execute({ sql: "CREATE UNIQUE INDEX IF NOT EXISTS idx_positions_position_uid ON positions(position_uid)", args: [] });
        await migrationClient.execute({ sql: "CREATE INDEX IF NOT EXISTS idx_positions_symbol_side ON positions(symbol, side)", args: [] });
        await migrationClient.execute({ sql: "CREATE INDEX IF NOT EXISTS idx_positions_exchange_key ON positions(exchange_position_key)", args: [] });
        await migrationClient.execute({ sql: "CREATE INDEX IF NOT EXISTS idx_positions_profile ON positions(risk_profile, time_horizon)", args: [] });
        await migrationClient.execute({ sql: "CREATE INDEX IF NOT EXISTS idx_trades_position_uid ON trades(position_uid)", args: [] });
      },
    });

    await runMigration(client, {
      id: "20260619_position_cycle_transitions",
      description: "记录多周期仓位转档与反向 hedge 审计",
      checksum: "position-cycle-transitions:v1",
      up: async (migrationClient) => {
        await ensurePositionCycleTransitionTable(migrationClient);
      },
    });

    await runMigration(client, {
      id: "20260620_hot_path_performance_indexes",
      description: "补齐扫描、开仓和风控热点查询索引",
      checksum: "hot-path-performance-indexes:v1",
      up: async (migrationClient) => {
        const indexes = [
          "CREATE INDEX IF NOT EXISTS idx_trades_symbol_side_type_profile_timestamp ON trades(symbol, side, type, risk_profile, timestamp DESC)",
          "CREATE INDEX IF NOT EXISTS idx_positions_profile_symbol_active ON positions(risk_profile, time_horizon, symbol, side, quantity)",
          "CREATE INDEX IF NOT EXISTS idx_positions_active_quantity_expr ON positions(ABS(CAST(quantity AS REAL)))",
          "CREATE INDEX IF NOT EXISTS idx_account_history_total_value ON account_history(total_value)",
        ];
        for (const sql of indexes) {
          await migrationClient.execute({ sql, args: [] });
        }
      },
    });

    await runMigration(client, chronologicalIndexesMigration);
    await runMigration(client, accountHistoryStatsIndexesMigration);
    // Bootstrap creates the covering indexes first. Keep any customized indexes intact.
    await runMigration(client, {
      id: "20261214_history_prefix_indexes",
      description: "移除已由组合索引覆盖的历史查询前缀索引",
      checksum: "history-prefix-indexes:v1",
      up: async (db) => {
        for (const [table, name, columns, replacement] of [
          ["trading_signals","idx_signals_symbol","symbol","idx_signals_symbol_instant"],
          ["market_signals","idx_market_signals_symbol","symbol","idx_market_signals_symbol_time"],
          ["scanner_gate_events","idx_scanner_gate_events_symbol","symbol","idx_scanner_gate_events_symbol_created"],
          ["scanner_gate_events","idx_scanner_gate_events_stage_action","stage,action","idx_scanner_gate_events_stage_action_created"],
          ["scanner_gate_events","idx_scanner_gate_events_reason","reason_code","idx_scanner_gate_events_reason_created"],
        ]) {
          const indexes = (await db.execute({sql:"SELECT name,sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND name IN (?,?)",
            args:[table,name,replacement]})).rows;
          const definition = (index:string) => String(indexes.find(i=>i.name===index)?.sql??"").replace(/\s/g,"").toLowerCase();
          if (definition(name) === `createindex${name}on${table}(${columns})` &&
              definition(replacement).startsWith(`createindex${replacement}on${table}(${columns},`) &&
              !definition(replacement).includes("where")) await db.execute("DROP INDEX IF EXISTS "+name);
        }
      },
    });

    await runMigration(client, {
      id: "20260620_trade_action_arbitrations",
      description: "新增交易动作仲裁影子审计表",
      checksum: "trade-action-arbitrations:v1",
      up: async (migrationClient) => {
        await ensureTradeActionArbitrationTable(migrationClient);
      },
    });
    await ensureTradeActionArbitrationTable(client);

    await runMigration(client, {
      id: "20260428_positions_dynamic_adjustment_fields",
      description: "确保 positions 表包含动态加减仓与保本重锚字段",
      checksum: "positions:last_add_price,dynamic_reduce_accumulated,breakeven_reanchor_flag,pyramid_layer_index:v1",
      up: async (migrationClient) => {
        const info = await migrationClient.execute({ sql: "PRAGMA table_info(positions)", args: [] });
        const names = new Set<string>(info.rows.map((r: any) => String(r.name)));
        const alters: string[] = [];
        if (!names.has("last_add_price")) {
          alters.push("ALTER TABLE positions ADD COLUMN last_add_price REAL");
        }
        if (!names.has("dynamic_reduce_accumulated")) {
          alters.push("ALTER TABLE positions ADD COLUMN dynamic_reduce_accumulated REAL DEFAULT 0");
        }
        if (!names.has("breakeven_reanchor_flag")) {
          alters.push("ALTER TABLE positions ADD COLUMN breakeven_reanchor_flag INTEGER DEFAULT 0");
        }
        if (!names.has("pyramid_layer_index")) {
          alters.push("ALTER TABLE positions ADD COLUMN pyramid_layer_index INTEGER DEFAULT 0");
        }
        for (const sql of alters) {
          await migrationClient.execute({ sql, args: [] });
        }
      },
    });

    await runMigration(client, positionPeakTimeMigration);
    await runMigration(client, dynamicReduceStateMigration);

    await runMigration(client, {
      id: "20260527_strategy_spec_attribution_fields",
      description: "确保交易、后验和前瞻记录可关联 StrategySpec",
      checksum: "strategy-spec-attribution:trades-signal-forward:v1",
      up: async (migrationClient) => {
        await ensureStrategySpecAttribution(migrationClient);
        await backfillStrategySpecAttribution(migrationClient);
      },
    });
    await ensureStrategySpecAttribution(client);

    await runMigration(client, {
      id: "20260617_news_insight_tables",
      description: "新增新闻洞察快照与原始新闻条目表",
      checksum: "news-insight:runs-items:v1",
      up: async (migrationClient) => {
        await ensureNewsInsightTables(migrationClient);
      },
    });
    await ensureNewsInsightTables(client);
    await runMigration(client, {
      id: "20261219_trades_order_source_columns",
      description: "交易明细表新增 order_source 与 opened_strategy 来源归属字段",
      checksum: "trades:order_source,opened_strategy:v1",
      up: async (migrationClient) => {
        const info = await migrationClient.execute({ sql: "PRAGMA table_info(trades)", args: [] });
        const names = new Set<string>(info.rows.map((r: any) => String(r.name)));
        if (!names.has("order_source")) {
          await migrationClient.execute({ sql: "ALTER TABLE trades ADD COLUMN order_source TEXT", args: [] });
        }
        if (!names.has("opened_strategy")) {
          await migrationClient.execute({ sql: "ALTER TABLE trades ADD COLUMN opened_strategy TEXT", args: [] });
        }
      },
    });
    await ensureSystemDefaultConfig(client);
    await client.execute("INSERT OR IGNORE INTO system_config(key,value,updated_at) VALUES('account_history:ledger_id',lower(hex(randomblob(16))),datetime('now'))");

    if (initialBalance === null && process.env.INITIAL_BALANCE?.trim()) {
      logger.warn("INITIAL_BALANCE 不是有效正数，跳过初始资金写入，保留已有账户历史");
    }
    await client.execute("INSERT OR IGNORE INTO system_config(key,value,updated_at) VALUES('account_history:origin','existing',datetime('now'))");

    // 显示当前账户状态
    const latestAccount = await client.execute({
      sql: "SELECT * FROM account_history WHERE environment=? ORDER BY unixepoch(timestamp) DESC, id DESC LIMIT 1",
      args: [quantEnvironment().id],
    });

    if (latestAccount.rows.length > 0) {
      const account = latestAccount.rows[0] as any;
      logger.info("当前账户状态:");
      logger.info(`  总资产: ${account.total_value} USDT`);
      logger.info(`  可用资金: ${account.available_cash} USDT`);
      logger.info(account.unrealized_pnl == null ? "  未实现盈亏: 未核实" : `  未实现盈亏: ${account.unrealized_pnl} USDT`);
      logger.info(`  总收益率: ${account.return_percent}%`);
    }

    if (!latestAccount.rows.length) logger.info("账户历史为空，等待首次核实的交易所权益");

    // 显示当前持仓
    const positions = await client.execute(
      "SELECT * FROM positions"
    );
    
    if (positions.rows.length > 0) {
      logger.info(`\n当前持仓 (${positions.rows.length}):`);
      for (const pos of positions.rows) {
        const p = pos as any;
        logger.info(`  ${p.symbol}: ${p.quantity} @ ${p.entry_price} (${p.side}, ${p.leverage}x)`);
      }
    } else {
      logger.info("\n当前无持仓");
    }

    logger.info("\n✅ 数据库初始化完成");
  } finally {
    ownedClient?.close();
  }
}

let initialization: Promise<void> | undefined;
async function initDatabase(options: InitDatabaseOptions = {}) {
  initialization ||= performDatabaseInitialization().finally(() => { initialization = undefined; });
  try { await initialization; }
  catch(error) {
    logger.error("❌ 数据库初始化失败:", error as any);
    if (options.exitOnError === false) throw error;
    process.exit(1);
  }
}

export { initDatabase };
import { fileURLToPath } from "url";
import path from "path";
const __filename = fileURLToPath(import.meta.url);
const isMain = path.resolve(process.argv[1] || "") === __filename;
if (isMain) {
  initDatabase().catch(() => process.exit(1));
}
