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
 * 添加市场扫描器相关表
 * - market_signals: 市场信号记录表
 * - scanner_config: 扫描器配置表
 */
import "dotenv/config";
import { createClient } from "@libsql/client";
import { createLogger } from "../utils/loggerUtils";
import { runMigration } from "./migrations";
import { ensureLegacyScannerForwardColumns } from "./scannerLegacySchema";

const logger = createLogger({
  name: "add-market-scanner-tables",
  level: "info",
});

const SCANNER_TABLES_SQL = `
-- 市场信号记录表
CREATE TABLE IF NOT EXISTS market_signals (
  id TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  score REAL NOT NULL,
  grade TEXT NOT NULL CHECK(grade IN ('S', 'A', 'B', 'C')),
  filters TEXT NOT NULL,          -- JSON数组: ["momentum_surge", "breakout"]
  metadata TEXT NOT NULL,         -- JSON对象: 每个过滤器的详细数据
  processed BOOLEAN DEFAULT FALSE, -- 是否已被LLM处理
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_market_signals_symbol ON market_signals(symbol);
CREATE INDEX IF NOT EXISTS idx_market_signals_timestamp ON market_signals(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_market_signals_grade ON market_signals(grade);
CREATE INDEX IF NOT EXISTS idx_market_signals_processed ON market_signals(processed);
CREATE INDEX IF NOT EXISTS idx_market_signals_created_at ON market_signals(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_market_signals_report_instant ON market_signals(julianday(created_at));

-- 扫描器配置表
CREATE TABLE IF NOT EXISTS scanner_config (
  filter_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled BOOLEAN DEFAULT TRUE,
  weight REAL DEFAULT 1.0,
  params TEXT NOT NULL,           -- JSON对象: 过滤器参数
  updated_at TEXT NOT NULL
);

-- 过滤器统计表（可选，用于性能监控）
CREATE TABLE IF NOT EXISTS scanner_stats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  filter_id TEXT NOT NULL,
  date TEXT NOT NULL,             -- 日期 (YYYY-MM-DD)
  trigger_count INTEGER DEFAULT 0, -- 触发次数
  avg_score REAL DEFAULT 0,       -- 平均评分
  total_signals INTEGER DEFAULT 0, -- 生成信号数
  UNIQUE(filter_id, date)
);

CREATE INDEX IF NOT EXISTS idx_scanner_stats_filter_date ON scanner_stats(filter_id, date DESC);

CREATE TABLE IF NOT EXISTS scanner_signal_attributions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL,
  symbol TEXT NOT NULL,
  grade TEXT NOT NULL,
  score REAL NOT NULL,
  route TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_scanner_signal_attributions_created ON scanner_signal_attributions(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scanner_signal_attributions_symbol ON scanner_signal_attributions(symbol);
CREATE INDEX IF NOT EXISTS idx_scanner_signal_attributions_reason ON scanner_signal_attributions(reason_code);

CREATE TABLE IF NOT EXISTS scanner_gate_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  signal_id TEXT,
  stage TEXT NOT NULL,
  gate_id TEXT NOT NULL,
  action TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  risk_families TEXT NOT NULL DEFAULT '[]',
  original_grade TEXT,
  effective_grade TEXT,
  symbol TEXT NOT NULL,
  side TEXT,
  score REAL,
  metadata_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_scanner_gate_events_created ON scanner_gate_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scanner_gate_events_symbol ON scanner_gate_events(symbol);
CREATE INDEX IF NOT EXISTS idx_scanner_gate_events_stage_action ON scanner_gate_events(stage, action);
CREATE INDEX IF NOT EXISTS idx_scanner_gate_events_reason ON scanner_gate_events(reason_code);
CREATE INDEX IF NOT EXISTS idx_scanner_gate_events_symbol_created ON scanner_gate_events(symbol, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scanner_gate_events_stage_action_created ON scanner_gate_events(stage, action, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scanner_gate_events_reason_created ON scanner_gate_events(reason_code, created_at DESC);

CREATE TABLE IF NOT EXISTS scanner_forward_evaluations (
  id TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  score REAL NOT NULL,
  grade TEXT NOT NULL,
  decision TEXT NOT NULL,
  regime TEXT,
  win_probability REAL,
  risk_reward REAL,
  uncertainty REAL,
  candidate TEXT NOT NULL,
  evaluation TEXT NOT NULL,
  created_at TEXT NOT NULL,
  outcome_status TEXT DEFAULT 'pending',
  outcome_price REAL,
  outcome_return_pct REAL,
  outcome_mfe_pct REAL,
  outcome_mae_pct REAL,
  outcome_success INTEGER,
  outcome_checked_at INTEGER,
  forward_dedupe_key TEXT,
  forward_protocol TEXT,
  outcome_evidence TEXT,
  strategy_spec_id INTEGER,
  strategy_spec_hash TEXT,
  strategy_spec_application_id INTEGER,
  strategy_spec_applied_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_scanner_forward_eval_symbol ON scanner_forward_evaluations(symbol);
CREATE INDEX IF NOT EXISTS idx_scanner_forward_eval_timestamp ON scanner_forward_evaluations(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_scanner_forward_eval_created_at ON scanner_forward_evaluations(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scanner_forward_eval_decision ON scanner_forward_evaluations(decision);
CREATE INDEX IF NOT EXISTS idx_scanner_forward_eval_outcome ON scanner_forward_evaluations(outcome_status, timestamp);
CREATE INDEX IF NOT EXISTS idx_scanner_forward_eval_checked ON scanner_forward_evaluations(outcome_status, outcome_checked_at DESC);
CREATE INDEX IF NOT EXISTS idx_scanner_forward_eval_legacy_summary ON scanner_forward_evaluations(outcome_status, forward_protocol, outcome_checked_at DESC, symbol, decision, regime, win_probability, outcome_success, outcome_return_pct, outcome_mfe_pct, outcome_mae_pct);
CREATE INDEX IF NOT EXISTS idx_scanner_forward_eval_dedupe ON scanner_forward_evaluations(forward_dedupe_key, timestamp DESC);
`;

async function addMarketScannerTables() {
  const dbUrl = process.env.DATABASE_URL || "file:./.voltagent/trading.db";
  const client = createClient({ url: dbUrl });
  try {
    const result = await runMigration(client, {
      id: "202512_add_market_scanner_tables_v2",
      description: "添加市场扫描器信号、配置、统计和诊断表",
      checksum: "market_signals,scanner_config,scanner_stats,scanner_gate_events,scanner_forward_evaluations:v2",
      up: async (transaction) => {
        const existing = await transaction.execute(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='market_signals'"
        );
        await ensureLegacyScannerForwardColumns(transaction);
        await transaction.executeMultiple(SCANNER_TABLES_SQL);
        // 已有扫描器保留其配置，包括用户主动清空配置的状态。
        if (existing.rows.length > 0) return;
        const defaultConfigs = [
          {
            filter_id: "momentum_surge",
            name: "大动能检测",
            enabled: true,
            weight: 0.8,
            params: JSON.stringify({
              priceChangeThreshold: 3,
              volumeMultiplier: 2,
              timeWindow: 300,
            }),
          },
          {
            filter_id: "breakout",
            name: "高爆发检测",
            enabled: true,
            weight: 0.9,
            params: JSON.stringify({
              lookbackPeriod: 20,
              breakoutThreshold: 1.5,
              volumeConfirmation: true,
            }),
          },
          {
            filter_id: "volume_ratio",
            name: "量比异常",
            enabled: true,
            weight: 0.7,
            params: JSON.stringify({
              ratioThreshold: 3,
              sustainMinutes: 5,
            }),
          },
          {
            filter_id: "extreme",
            name: "新高新低",
            enabled: true,
            weight: 0.85,
            params: JSON.stringify({
              period: "24h",
              tolerance: 0.1,
            }),
          },
        ];

        const now = new Date().toISOString();
        for (const config of defaultConfigs) {
          await transaction.execute({
            sql: `INSERT INTO scanner_config
                  (filter_id, name, enabled, weight, params, updated_at)
                  VALUES (?, ?, ?, ?, ?, ?)`,
            args: [
              config.filter_id,
              config.name,
              config.enabled,
              config.weight,
              config.params,
              now,
            ],
          });
        }

      },
    });
    logger.info(`扫描器迁移完成: ${result}`);
  } catch (error) {
    logger.error("迁移失败:", error);
    throw error;
  } finally {
    client.close();
  }
}

export { addMarketScannerTables, SCANNER_TABLES_SQL };

// 如果直接运行此脚本
if (import.meta.url === `file://${process.argv[1]}`) {
  addMarketScannerTables()
    .then(() => {
      logger.info("✅ 迁移成功");
      process.exit(0);
    })
    .catch((error) => {
      logger.error("❌ 迁移失败:", error);
      process.exit(1);
    });
}
