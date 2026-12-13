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
 * 数据库模式定义
 */

export interface Trade {
  id: number;
  order_id: string;
  position_uid?: string;
  symbol: string;
  side: 'long' | 'short';
  type: 'open' | 'close';
  price: number;
  quantity: number;
  leverage: number;
  pnl?: number;
  fee?: number;
  timestamp: string;
  status: 'pending' | 'filled' | 'cancelled';
  time_horizon?: 'long_term' | 'medium_term' | 'short_term' | 'scalp';
  risk_profile?: 'long_term' | 'medium_term' | 'short_term' | 'scalp';
}

export interface Position {
  id: number;
  symbol: string;
  quantity: number;
  entry_price: number;
  current_price: number;
  liquidation_price: number;
  unrealized_pnl: number;
  leverage: number;
  side: 'long' | 'short';
  profit_target?: number;
  stop_loss?: number;
  tp_order_id?: string;
  sl_order_id?: string;
  entry_order_id: string;
  opened_at: string;
  confidence?: number;
  risk_usd?: number;
  peak_pnl_percent?: number; // 历史最高盈亏百分比（考虑杠杆）
  peak_pnl_at?: number | null; // 盈利峰值观察时间（Unix 毫秒）
  partial_close_percentage?: number; // 已通过分批止盈平掉的百分比 (0-100)
}

export interface AccountHistory {
  id: number;
  timestamp: string;
  total_value: number;
  available_cash: number;
  unrealized_pnl: number;
  realized_pnl: number;
  return_percent: number;
  sharpe_ratio?: number;
}

export interface TradingSignal {
  id: number;
  symbol: string;
  timestamp: string;
  price: number;
  ema_20: number;
  ema_50?: number;
  macd: number;
  rsi_7: number;
  rsi_14: number;
  volume: number;
  open_interest?: number;
  funding_rate?: number;
  atr_3?: number;
  atr_14?: number;
}

export interface RegimeSignal {
  id: number;
  symbol: string;
  timestamp: string;
  regime: 'trend' | 'chop' | 'volatile';
  score: number;
  adx_14: number;
  bb_width_norm: number;
  choppiness_14: number;
  atr_pct_14: number;
  imbalance?: number;
  spread?: number;
}

export interface AgentDecision {
  id: number;
  timestamp: string;
  iteration: number;
  market_analysis: string;
  decision: string;
  actions_taken: string;
  account_value: number;
  positions_count: number;
}

export interface SystemConfig {
  id: number;
  key: string;
  value: string;
  updated_at: string;
}

export interface MarketSignal {
  id: string;
  symbol: string;
  timestamp: number;
  score: number;
  grade: 'S' | 'A' | 'B' | 'C';
  filters: string;  // JSON array
  metadata: string;  // JSON object
  processed: boolean;
  created_at: string;
}

export interface ScannerConfig {
  filter_id: string;
  name: string;
  enabled: boolean;
  weight: number;
  params: string;  // JSON object
  updated_at: string;
}

/**
 * SQL 建表语句
 */
export const CREATE_TABLES_SQL = `
-- 交易记录表
CREATE TABLE IF NOT EXISTS trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  position_uid TEXT,
  time_horizon TEXT DEFAULT 'medium_term',
  risk_profile TEXT DEFAULT 'medium_term',
  side TEXT NOT NULL,
  type TEXT NOT NULL,
  price REAL NOT NULL,
  quantity REAL NOT NULL,
  leverage INTEGER NOT NULL,
  pnl REAL,
  fee REAL,
  timestamp TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  strategy_spec_id INTEGER,
  strategy_spec_hash TEXT,
  strategy_spec_application_id INTEGER,
  strategy_spec_applied_at TEXT
);

CREATE TABLE IF NOT EXISTS position_cycle_candidates (
  id TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  target_profile TEXT NOT NULL,
  source_signal_id TEXT,
  grade TEXT NOT NULL,
  score REAL NOT NULL,
  timeframes TEXT NOT NULL DEFAULT '[]',
  evidence_json TEXT NOT NULL DEFAULT '{}',
  forward_evaluation_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL,
  linked_position_uid TEXT,
  claim_token TEXT,
  claimed_at TEXT,
  execution_environment TEXT,
  execution_context TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT,
  realized_pnl REAL,
  feedback_json TEXT NOT NULL DEFAULT '{}'
);

-- 多周期仓位转档与反向 hedge 审计表
CREATE TABLE IF NOT EXISTS position_cycle_transitions (
  id TEXT PRIMARY KEY,
  source_position_uid TEXT,
  target_position_uid TEXT,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  from_risk_profile TEXT,
  to_risk_profile TEXT NOT NULL,
  transition_type TEXT NOT NULL,
  relation_type TEXT NOT NULL,
  reason TEXT,
  suggested_source_reduce_percent REAL,
  status TEXT NOT NULL,
  realized_pnl REAL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

-- 交易后对账记录表
CREATE TABLE IF NOT EXISTS trade_reconciliations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  type TEXT NOT NULL,
  exchange_order_status TEXT,
  internal_order_status TEXT NOT NULL,
  db_trade_status TEXT NOT NULL,
  exchange_position_status TEXT NOT NULL,
  exchange_position_size REAL NOT NULL DEFAULT 0,
  exchange_position_side TEXT,
  local_position_status TEXT NOT NULL,
  local_position_size REAL NOT NULL DEFAULT 0,
  consistent INTEGER NOT NULL DEFAULT 0,
  details TEXT,
  created_at TEXT NOT NULL
);

-- 交易动作仲裁影子审计表：记录同一风控周期内开仓、平仓、减仓、加仓动作的优先级判定
CREATE TABLE IF NOT EXISTS trade_action_arbitrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cycle_id TEXT NOT NULL,
  action_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT,
  position_uid TEXT,
  risk_profile TEXT,
  time_horizon TEXT,
  action_kind TEXT NOT NULL,
  source TEXT NOT NULL,
  priority INTEGER NOT NULL,
  decision TEXT NOT NULL,
  conflict_key TEXT NOT NULL,
  selected_action_id TEXT,
  shadow_only INTEGER NOT NULL DEFAULT 1,
  reason_code TEXT NOT NULL,
  message TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

-- 持仓表
CREATE TABLE IF NOT EXISTS positions (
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
);

-- 账户历史表
CREATE TABLE IF NOT EXISTS account_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL,
  total_value REAL NOT NULL,
  available_cash REAL NOT NULL,
  wallet_balance_usdt REAL,
  unrealized_pnl REAL NOT NULL,
  realized_pnl REAL NOT NULL,
  return_percent REAL NOT NULL,
  sharpe_ratio REAL
);

-- 技术指标表
CREATE TABLE IF NOT EXISTS trading_signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  price REAL NOT NULL,
  ema_20 REAL NOT NULL,
  ema_50 REAL,
  macd REAL NOT NULL,
  rsi_7 REAL NOT NULL,
  rsi_14 REAL NOT NULL,
  volume REAL NOT NULL,
  open_interest REAL,
  funding_rate REAL,
  atr_3 REAL,
  atr_14 REAL
);

-- Agent 决策记录表
CREATE TABLE IF NOT EXISTS agent_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL,
  iteration INTEGER NOT NULL,
  market_analysis TEXT NOT NULL,
  decision TEXT NOT NULL,
  actions_taken TEXT NOT NULL,
  account_value REAL NOT NULL,
  positions_count INTEGER NOT NULL
);

-- Agent API Token 表
CREATE TABLE IF NOT EXISTS agent_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  token_prefix TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  scopes TEXT NOT NULL,
  instruments TEXT NOT NULL DEFAULT '*',
  paper_only INTEGER NOT NULL DEFAULT 1,
  rate_limit_per_min INTEGER NOT NULL DEFAULT 60,
  max_order_notional_usdt REAL NOT NULL DEFAULT 0,
  daily_notional_usdt REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  expires_at TEXT,
  last_used_at TEXT,
  created_at TEXT NOT NULL
);

-- Agent 交易额度使用记录
CREATE TABLE IF NOT EXISTS agent_order_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_key TEXT NOT NULL,
  token_id INTEGER,
  usage_date TEXT NOT NULL,
  symbol TEXT NOT NULL,
  notional_usdt REAL NOT NULL,
  created_at TEXT NOT NULL
);

-- Agent API 审计表
CREATE TABLE IF NOT EXISTS agent_api_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  route TEXT NOT NULL,
  scope TEXT NOT NULL,
  status INTEGER NOT NULL,
  message TEXT,
  token_id INTEGER,
  agent_name TEXT,
  method TEXT,
  idempotency_key TEXT,
  duration_ms INTEGER,
  request_summary TEXT,
  response_summary TEXT
);

-- Agent 写接口幂等表
CREATE TABLE IF NOT EXISTS agent_idempotency (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_key TEXT NOT NULL,
  token_id INTEGER,
  route TEXT NOT NULL,
  scope TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_json TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(token_key, route, idempotency_key)
);

-- Agent 异步任务表
CREATE TABLE IF NOT EXISTS agent_jobs (
  job_id TEXT PRIMARY KEY,
  token_key TEXT NOT NULL,
  token_id INTEGER,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  request_json TEXT NOT NULL,
  result_json TEXT,
  error TEXT,
  progress_json TEXT,
  idempotency_key TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);

-- 策略规格版本表
CREATE TABLE IF NOT EXISTS strategy_specs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  spec_hash TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  source TEXT NOT NULL,
  spec_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

-- 策略规格应用记录表
CREATE TABLE IF NOT EXISTS strategy_spec_applications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  source TEXT NOT NULL,
  run_id INTEGER,
  candidate_index INTEGER,
  strategy_spec_id INTEGER,
  strategy_spec_hash TEXT,
  selected_name TEXT NOT NULL,
  forced INTEGER NOT NULL DEFAULT 0,
  metrics TEXT NOT NULL,
  result_json TEXT NOT NULL
);

-- Regime 指标表（灰度评估用，存放趋势/横盘识别与微结构）
CREATE TABLE IF NOT EXISTS regime_signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  regime TEXT NOT NULL,
  score REAL NOT NULL,
  adx_14 REAL NOT NULL,
  bb_width_norm REAL NOT NULL,
  choppiness_14 REAL NOT NULL,
  atr_pct_14 REAL NOT NULL,
  imbalance REAL,
  spread REAL
);

-- 影子账户策略账户表
CREATE TABLE IF NOT EXISTS paper_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 0,
  balance REAL NOT NULL,
  initial_balance REAL NOT NULL,
  position_size_pct REAL NOT NULL,
  take_profit_pct REAL NOT NULL,
  stop_loss_pct REAL NOT NULL,
  min_grade TEXT NOT NULL,
  leverage REAL NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 影子账户持仓表
CREATE TABLE IF NOT EXISTS paper_positions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  asset_class TEXT NOT NULL DEFAULT 'crypto_perp',
  instrument_id TEXT,
  venue TEXT,
  underlying_symbol TEXT,
  quantity REAL,
  multiplier REAL NOT NULL DEFAULT 1,
  strategy TEXT NOT NULL,
  entry_price REAL NOT NULL,
  current_price REAL NOT NULL,
  amount_usdt REAL NOT NULL,
  margin_used REAL NOT NULL,
  notional_usdt REAL NOT NULL,
  leverage REAL NOT NULL,
  opened_at TEXT NOT NULL,
  source TEXT NOT NULL,
  route TEXT,
  grade TEXT,
  unrealized_pnl REAL NOT NULL DEFAULT 0,
  unrealized_pnl_pct REAL NOT NULL DEFAULT 0,
  open_fee REAL NOT NULL DEFAULT 0,
  metadata_json TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE(symbol, strategy)
);

-- 影子账户交易流水表
CREATE TABLE IF NOT EXISTS paper_trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  type TEXT NOT NULL,
  asset_class TEXT NOT NULL DEFAULT 'crypto_perp',
  instrument_id TEXT,
  venue TEXT,
  underlying_symbol TEXT,
  quantity REAL,
  multiplier REAL NOT NULL DEFAULT 1,
  price REAL NOT NULL,
  amount_usdt REAL NOT NULL,
  pnl REAL,
  fee REAL,
  source TEXT NOT NULL,
  route TEXT,
  strategy TEXT NOT NULL,
  grade TEXT,
  price_source TEXT,
  metadata_json TEXT
);

-- 影子账户事件表
CREATE TABLE IF NOT EXISTS paper_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL,
  event_type TEXT NOT NULL,
  symbol TEXT,
  strategy TEXT,
  source TEXT,
  route TEXT,
  reason TEXT,
  metadata_json TEXT
);

-- 系统配置表
CREATE TABLE IF NOT EXISTS system_config (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 数据库迁移版本记录表
CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

-- 市场扫描器信号表
CREATE TABLE IF NOT EXISTS market_signals (
  id TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  score REAL NOT NULL,
  grade TEXT NOT NULL CHECK(grade IN ('S', 'A', 'B', 'C')),
  filters TEXT NOT NULL,
  metadata TEXT NOT NULL,
  processed BOOLEAN DEFAULT FALSE,
  created_at TEXT NOT NULL
);

-- 市场扫描器配置表
CREATE TABLE IF NOT EXISTS scanner_config (
  filter_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled BOOLEAN DEFAULT TRUE,
  weight REAL DEFAULT 1.0,
  params TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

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

-- 新闻洞察运行快照表：缓存 RSS/URL 新闻经 LLM 总结后的方向判断，仅作为交易 Prompt 参考。
CREATE TABLE IF NOT EXISTS news_insight_runs (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  status TEXT NOT NULL,
  feed_urls TEXT NOT NULL DEFAULT '[]',
  lookback_hours INTEGER NOT NULL DEFAULT 24,
  max_items INTEGER NOT NULL DEFAULT 30,
  item_count INTEGER NOT NULL DEFAULT 0,
  source_count INTEGER NOT NULL DEFAULT 0,
  direction TEXT,
  confidence REAL,
  impact_score REAL,
  related_symbols TEXT NOT NULL DEFAULT '[]',
  summary TEXT,
  key_events TEXT NOT NULL DEFAULT '[]',
  risks TEXT NOT NULL DEFAULT '[]',
  opportunities TEXT NOT NULL DEFAULT '[]',
  prompt_snapshot TEXT,
  error TEXT,
  created_at TEXT NOT NULL
);

-- 新闻洞察原始条目表：记录参与本轮总结的去重新闻，便于审计和排查来源质量。
CREATE TABLE IF NOT EXISTS news_insight_items (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  source TEXT,
  published_at TEXT,
  summary TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(run_id, url)
);

-- 创建索引
-- 统一交易标的表：永续合约与代币化股票并行登记，避免资产类别混用
CREATE TABLE IF NOT EXISTS instruments (
  id TEXT PRIMARY KEY,
  asset_class TEXT NOT NULL,
  symbol TEXT NOT NULL,
  underlying_symbol TEXT,
  venue TEXT NOT NULL,
  quote_asset TEXT NOT NULL,
  trading_mode TEXT NOT NULL,
  allow_short INTEGER NOT NULL DEFAULT 0,
  max_leverage REAL NOT NULL DEFAULT 1,
  multiplier REAL,
  compliance_status TEXT NOT NULL DEFAULT 'unknown',
  provider TEXT NOT NULL,
  raw_json TEXT,
  updated_at TEXT NOT NULL
);

-- xStocks 公共行情、multiplier 与储备证明快照缓存
CREATE TABLE IF NOT EXISTS tokenized_equity_market_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  instrument_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  provider TEXT NOT NULL,
  quote REAL,
  quote_asset TEXT NOT NULL DEFAULT 'USD',
  multiplier REAL,
  reserves_status TEXT,
  reserves_ratio REAL,
  proof_timestamp TEXT,
  raw_json TEXT,
  created_at TEXT NOT NULL
);

-- 底层股票/ETF 参考价缓存，仅用于代币化股票偏离风控
CREATE TABLE IF NOT EXISTS tokenized_equity_reference_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  underlying_symbol TEXT NOT NULL,
  price REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD',
  provider TEXT NOT NULL,
  market_session TEXT NOT NULL DEFAULT 'unknown',
  stale INTEGER NOT NULL DEFAULT 0,
  raw_json TEXT,
  created_at TEXT NOT NULL
);

-- 代币化股票调仓建议快照，仅记录 suggest-only 预览，不执行交易
CREATE TABLE IF NOT EXISTS tokenized_equity_rebalance_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  equity_usdt REAL NOT NULL DEFAULT 0,
  target_json TEXT NOT NULL,
  suggestions_json TEXT NOT NULL,
  reasons_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 代币化股票自动影子执行状态，用于跨进程保留冷却与最近阻断原因
CREATE TABLE IF NOT EXISTS tokenized_equity_auto_states (
  symbol TEXT PRIMARY KEY,
  last_signal_id TEXT,
  last_action TEXT NOT NULL,
  last_reason_code TEXT NOT NULL,
  last_reason TEXT NOT NULL,
  cooldown_until TEXT,
  last_buy_at TEXT,
  last_checked_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  metadata_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_trades_timestamp ON trades(timestamp);
CREATE INDEX IF NOT EXISTS idx_trades_symbol ON trades(symbol);
CREATE INDEX IF NOT EXISTS idx_trades_symbol_side_type_profile_timestamp ON trades(symbol, side, type, risk_profile, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_trade_reconciliations_order_id ON trade_reconciliations(order_id);
CREATE INDEX IF NOT EXISTS idx_trade_reconciliations_symbol_created ON trade_reconciliations(symbol, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_trade_action_arbitrations_created ON trade_action_arbitrations(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_trade_action_arbitrations_symbol_created ON trade_action_arbitrations(symbol, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_trade_action_arbitrations_cycle ON trade_action_arbitrations(cycle_id);
CREATE INDEX IF NOT EXISTS idx_trade_action_arbitrations_decision ON trade_action_arbitrations(decision, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_trades_position_uid ON trades(position_uid);
CREATE UNIQUE INDEX IF NOT EXISTS idx_positions_position_uid ON positions(position_uid);
CREATE INDEX IF NOT EXISTS idx_positions_symbol_side ON positions(symbol, side);
CREATE INDEX IF NOT EXISTS idx_positions_exchange_key ON positions(exchange_position_key);
CREATE INDEX IF NOT EXISTS idx_positions_profile ON positions(risk_profile, time_horizon);
CREATE INDEX IF NOT EXISTS idx_positions_profile_symbol_active ON positions(risk_profile, time_horizon, symbol, side, quantity);
CREATE INDEX IF NOT EXISTS idx_positions_active_quantity_expr ON positions(ABS(CAST(quantity AS REAL)));
CREATE INDEX IF NOT EXISTS idx_signals_timestamp ON trading_signals(timestamp);
CREATE INDEX IF NOT EXISTS idx_signals_symbol ON trading_signals(symbol);
CREATE INDEX IF NOT EXISTS idx_history_timestamp ON account_history(timestamp);
CREATE INDEX IF NOT EXISTS idx_account_history_total_value ON account_history(total_value);
CREATE INDEX IF NOT EXISTS idx_account_history_stats_instant ON account_history(julianday(timestamp),id,total_value);
CREATE INDEX IF NOT EXISTS idx_decisions_timestamp ON agent_decisions(timestamp);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_tokens_hash ON agent_tokens(token_hash);
CREATE INDEX IF NOT EXISTS idx_agent_tokens_status ON agent_tokens(status);
CREATE INDEX IF NOT EXISTS idx_agent_tokens_created ON agent_tokens(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_order_usage_token_date ON agent_order_usage(token_key, usage_date);
CREATE INDEX IF NOT EXISTS idx_agent_api_audit_created ON agent_api_audit(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_api_audit_token ON agent_api_audit(token_id);
CREATE INDEX IF NOT EXISTS idx_agent_idempotency_created ON agent_idempotency(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_jobs_token_created ON agent_jobs(token_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_jobs_status ON agent_jobs(status);
CREATE INDEX IF NOT EXISTS idx_agent_jobs_kind ON agent_jobs(kind);
CREATE UNIQUE INDEX IF NOT EXISTS idx_strategy_specs_hash ON strategy_specs(spec_hash);
CREATE INDEX IF NOT EXISTS idx_strategy_specs_last_seen ON strategy_specs(last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_strategy_spec_applications_created ON strategy_spec_applications(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_strategy_spec_applications_spec ON strategy_spec_applications(strategy_spec_id);
CREATE INDEX IF NOT EXISTS idx_regime_timestamp ON regime_signals(timestamp);
CREATE INDEX IF NOT EXISTS idx_regime_symbol ON regime_signals(symbol);
CREATE INDEX IF NOT EXISTS idx_paper_positions_symbol ON paper_positions(symbol);
CREATE INDEX IF NOT EXISTS idx_paper_positions_strategy ON paper_positions(strategy);
CREATE INDEX IF NOT EXISTS idx_paper_trades_timestamp ON paper_trades(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_paper_trades_symbol ON paper_trades(symbol);
CREATE INDEX IF NOT EXISTS idx_paper_trades_strategy ON paper_trades(strategy);
CREATE INDEX IF NOT EXISTS idx_paper_trades_source_route ON paper_trades(source, route);
CREATE INDEX IF NOT EXISTS idx_paper_events_timestamp ON paper_events(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_schema_migrations_applied_at ON schema_migrations(applied_at DESC);
CREATE INDEX IF NOT EXISTS idx_market_signals_timestamp ON market_signals(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_market_signals_created_at ON market_signals(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_market_signals_report_instant ON market_signals(julianday(created_at));
CREATE INDEX IF NOT EXISTS idx_market_signals_grade ON market_signals(grade);
CREATE INDEX IF NOT EXISTS idx_market_signals_symbol ON market_signals(symbol);
CREATE INDEX IF NOT EXISTS idx_market_signals_processed ON market_signals(processed);
CREATE INDEX IF NOT EXISTS idx_scanner_signal_attributions_created ON scanner_signal_attributions(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scanner_signal_attributions_symbol ON scanner_signal_attributions(symbol);
CREATE INDEX IF NOT EXISTS idx_scanner_signal_attributions_reason ON scanner_signal_attributions(reason_code);
CREATE INDEX IF NOT EXISTS idx_scanner_gate_events_created ON scanner_gate_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scanner_gate_events_symbol ON scanner_gate_events(symbol);
CREATE INDEX IF NOT EXISTS idx_scanner_gate_events_stage_action ON scanner_gate_events(stage, action);
CREATE INDEX IF NOT EXISTS idx_scanner_gate_events_reason ON scanner_gate_events(reason_code);
CREATE INDEX IF NOT EXISTS idx_scanner_gate_events_symbol_created ON scanner_gate_events(symbol, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scanner_gate_events_stage_action_created ON scanner_gate_events(stage, action, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scanner_gate_events_reason_created ON scanner_gate_events(reason_code, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scanner_forward_eval_symbol ON scanner_forward_evaluations(symbol);
CREATE INDEX IF NOT EXISTS idx_scanner_forward_eval_timestamp ON scanner_forward_evaluations(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_scanner_forward_eval_created_at ON scanner_forward_evaluations(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scanner_forward_eval_decision ON scanner_forward_evaluations(decision);
CREATE INDEX IF NOT EXISTS idx_scanner_forward_eval_outcome ON scanner_forward_evaluations(outcome_status, timestamp);
CREATE INDEX IF NOT EXISTS idx_scanner_forward_eval_checked ON scanner_forward_evaluations(outcome_status, outcome_checked_at DESC);
CREATE INDEX IF NOT EXISTS idx_scanner_forward_eval_legacy_summary ON scanner_forward_evaluations(outcome_status, forward_protocol, outcome_checked_at DESC, symbol, decision, regime, win_probability, outcome_success, outcome_return_pct, outcome_mfe_pct, outcome_mae_pct);
CREATE INDEX IF NOT EXISTS idx_scanner_forward_eval_dedupe ON scanner_forward_evaluations(forward_dedupe_key, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_position_cycle_candidates_status_created ON position_cycle_candidates(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_position_cycle_candidates_symbol_profile ON position_cycle_candidates(symbol, target_profile);
CREATE INDEX IF NOT EXISTS idx_position_cycle_candidates_position_uid ON position_cycle_candidates(linked_position_uid);
CREATE INDEX IF NOT EXISTS idx_position_cycle_candidates_expires ON position_cycle_candidates(expires_at);
CREATE INDEX IF NOT EXISTS idx_position_cycle_transitions_target ON position_cycle_transitions(target_position_uid);
CREATE INDEX IF NOT EXISTS idx_position_cycle_transitions_source ON position_cycle_transitions(source_position_uid);
CREATE INDEX IF NOT EXISTS idx_position_cycle_transitions_status ON position_cycle_transitions(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_position_cycle_transitions_symbol ON position_cycle_transitions(symbol, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_news_insight_runs_completed ON news_insight_runs(completed_at DESC);
CREATE INDEX IF NOT EXISTS idx_news_insight_runs_status_completed ON news_insight_runs(status, completed_at DESC);
CREATE INDEX IF NOT EXISTS idx_news_insight_items_run ON news_insight_items(run_id);
CREATE INDEX IF NOT EXISTS idx_news_insight_items_url ON news_insight_items(url);
CREATE INDEX IF NOT EXISTS idx_instruments_asset_class ON instruments(asset_class);
CREATE INDEX IF NOT EXISTS idx_instruments_symbol ON instruments(symbol);
CREATE INDEX IF NOT EXISTS idx_tokenized_snapshots_symbol_created ON tokenized_equity_market_snapshots(symbol, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tokenized_reference_symbol_created ON tokenized_equity_reference_snapshots(underlying_symbol, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tokenized_rebalance_snapshots_created ON tokenized_equity_rebalance_snapshots(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tokenized_auto_states_updated ON tokenized_equity_auto_states(updated_at DESC);
`;

