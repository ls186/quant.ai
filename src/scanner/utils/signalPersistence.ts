import { ensureScannerDecisionTable } from "../../database/scannerDecisionSchema";
/**
 * quant.ai - 信号持久化工具
 * 将信号保存到数据库
 */
import { createClient } from "../../database/runtimeClient";
import { createLogger } from "../../utils/loggerUtils";
import { ensureStrategySpecAttribution } from "../../utils/strategySpecAttribution";
import { Signal } from "../types";
import type { ScannerDecision, TradeExecutionSummary, ScannerBridgeTerminalEvent } from "../types/decision";
import { recordBridgeTerminal } from './bridgeTerminalJournal';

const logger = createLogger({ name: "signal-persistence", level: "info" });

const dbClient = createClient({
  url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});
let signalReflectionTableReady: Promise<void> | null = null;
let scannerExecutionTableReady: Promise<void> | null = null;

/** Used also when a saved signal is rejected before an execution listener is invoked. */
export async function saveScannerBridgeTerminal(event: ScannerBridgeTerminalEvent) {
  await recordBridgeTerminal(dbClient, event);
}

export interface SignalReflectionSummary {
  evaluated: number;
  correct: number;
  accuracy: number;
  avgReturnPct: number;
  byGrade: Record<string, { evaluated: number; correct: number; accuracy: number; avgReturnPct: number }>;
  byDirection: Record<string, { evaluated: number; correct: number; accuracy: number; avgReturnPct: number }>;
  byRegime: Record<string, { evaluated: number; correct: number; accuracy: number; avgReturnPct: number }>;
  byFilter: Record<string, { evaluated: number; correct: number; accuracy: number; avgReturnPct: number }>;
  bySymbol: Record<string, { evaluated: number; correct: number; accuracy: number; avgReturnPct: number }>;
  attributionMode?: "strategy_spec" | "time_window" | "latest";
}

async function ensureSignalReflectionTable(): Promise<void> {
  if (signalReflectionTableReady) return signalReflectionTableReady;
  signalReflectionTableReady = (async () => {
    await dbClient.execute(`CREATE TABLE IF NOT EXISTS signal_reflections (
      signal_id TEXT PRIMARY KEY,
      symbol TEXT NOT NULL,
      signal_timestamp INTEGER NOT NULL,
      grade TEXT NOT NULL,
      direction TEXT NOT NULL,
      regime TEXT,
      filters TEXT,
      entry_price REAL NOT NULL,
      exit_price REAL NOT NULL,
      return_pct REAL NOT NULL,
      was_correct INTEGER NOT NULL,
      horizon_minutes INTEGER NOT NULL,
      evaluated_at TEXT NOT NULL
    )`);
    await dbClient.execute("ALTER TABLE signal_reflections ADD COLUMN regime TEXT").catch(() => {});
    await dbClient.execute("ALTER TABLE signal_reflections ADD COLUMN filters TEXT").catch(() => {});
    await ensureStrategySpecAttribution(dbClient, ["signal_reflections"]);
    await dbClient.execute("CREATE INDEX IF NOT EXISTS idx_signal_reflections_symbol ON signal_reflections(symbol)");
    await dbClient.execute("CREATE INDEX IF NOT EXISTS idx_signal_reflections_evaluated ON signal_reflections(evaluated_at DESC)");
  })().catch((error) => {
    signalReflectionTableReady = null;
    throw error;
  });
  return signalReflectionTableReady;
}

function ensureScannerExecutionTable(): Promise<void> {
  if (scannerExecutionTableReady) return scannerExecutionTableReady;
  scannerExecutionTableReady = dbClient.execute(
    "CREATE TABLE IF NOT EXISTS scanner_executions (id TEXT PRIMARY KEY, symbol TEXT, order_id TEXT, side TEXT, leverage INTEGER, amount_usdt REAL, entry_price REAL, stop_loss TEXT, take_profit_stages TEXT, trailing_stops TEXT, alerts_created INTEGER, created_at TEXT)",
  ).then(() => undefined).catch((error) => {
    scannerExecutionTableReady = null;
    throw error;
  });
  return scannerExecutionTableReady;
}

function inferSignalRegime(metadata: Record<string, any>): string {
  return String(metadata?._forwardEvaluation?.regime || metadata?.forwardEvaluation?.regime || metadata?.regime || metadata?.regimeDetection?.regime || "unknown");
}

function inferSignalDirection(metadata: Record<string, any>): "long" | "short" | undefined {
  const direct = String(metadata?.direction || "").toLowerCase();
  if (direct === "long" || direct === "short") return direct;
  const ob = String(metadata?.orderbook_imbalance?.direction || "").toLowerCase();
  if (ob === "long" || ob === "short") return ob;
  const candle = String(metadata?.candle_pattern?.dir || "").toLowerCase();
  if (candle === "bullish") return "long";
  if (candle === "bearish") return "short";
  const breakout = String(metadata?.breakout?.direction || "");
  if (breakout.includes("上")) return "long";
  if (breakout.includes("下")) return "short";
  return undefined;
}

function summarizeReflectionRows(rows: any[]): SignalReflectionSummary {
  const initBucket = () => ({ evaluated: 0, correct: 0, returns: [] as number[] });
  const byGradeRaw = new Map<string, ReturnType<typeof initBucket>>();
  const byDirectionRaw = new Map<string, ReturnType<typeof initBucket>>();
  const byRegimeRaw = new Map<string, ReturnType<typeof initBucket>>();
  const byFilterRaw = new Map<string, ReturnType<typeof initBucket>>();
  const bySymbolRaw = new Map<string, ReturnType<typeof initBucket>>();
  let correct = 0;
  const returns: number[] = [];
  for (const row of rows) {
    const ret = Number(row.return_pct || 0);
    const ok = Number(row.was_correct || 0) === 1;
    if (ok) correct++;
    returns.push(ret);
    for (const [key, map] of [[String(row.grade || "-"), byGradeRaw], [String(row.direction || "-"), byDirectionRaw], [String(row.regime || "unknown"), byRegimeRaw], [String(row.symbol || "unknown"), bySymbolRaw]] as const) {
      const bucket = map.get(key) || initBucket();
      bucket.evaluated++;
      if (ok) bucket.correct++;
      bucket.returns.push(ret);
      map.set(key, bucket);
    }
    let filters: string[] = [];
    try { filters = JSON.parse(String(row.filters || "[]")); } catch { filters = []; }
    for (const filter of filters) {
      const key = String(filter || "unknown");
      const bucket = byFilterRaw.get(key) || initBucket();
      bucket.evaluated++;
      if (ok) bucket.correct++;
      bucket.returns.push(ret);
      byFilterRaw.set(key, bucket);
    }
  }
  const finalize = (map: Map<string, ReturnType<typeof initBucket>>) => Object.fromEntries(Array.from(map.entries()).map(([key, bucket]) => [key, {
    evaluated: bucket.evaluated,
    correct: bucket.correct,
    accuracy: bucket.evaluated > 0 ? bucket.correct / bucket.evaluated : 0,
    avgReturnPct: bucket.returns.length > 0 ? bucket.returns.reduce((sum, value) => sum + value, 0) / bucket.returns.length : 0,
  }]));
  return {
    evaluated: rows.length,
    correct,
    accuracy: rows.length > 0 ? correct / rows.length : 0,
    avgReturnPct: returns.length > 0 ? returns.reduce((sum, value) => sum + value, 0) / returns.length : 0,
    byGrade: finalize(byGradeRaw),
    byDirection: finalize(byDirectionRaw),
    byRegime: finalize(byRegimeRaw),
    byFilter: finalize(byFilterRaw),
    bySymbol: finalize(bySymbolRaw),
  };
}

/**
 * 保存信号到数据库
 */
function buildMarketSignalStatement(signal: Signal, createdAt: string) {
  return {
    sql: `INSERT INTO market_signals
          (id, symbol, timestamp, score, grade, filters, metadata, processed, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      signal.id,
      signal.symbol,
      signal.timestamp,
      signal.score,
      signal.grade,
      JSON.stringify(signal.filters),
      JSON.stringify(signal.metadata),
      false,
      createdAt,
    ],
  };
}

export async function saveSignalsToDatabase(signals: Signal[]): Promise<void> {
  if (!Array.isArray(signals) || signals.length === 0) return;

  try {
    const createdAt = new Date().toISOString();
    await dbClient.batch(signals.map((signal) => buildMarketSignalStatement(signal, createdAt)), "write");
    logger.info(`批量保存 ${signals.length} 条信号到数据库`);
  } catch (error: any) {
    logger.error("批量保存信号到数据库失败:", error);
    throw error;
  }
}

export async function saveSignalToDatabase(signal: Signal): Promise<void> {
  try {
    await saveSignalsToDatabase([signal]);

    logger.info(`信号已保存到数据库: ${signal.symbol} (${signal.grade}级, 评分${signal.score.toFixed(1)})`);
  } catch (error: any) {
    logger.error(`保存信号到数据库失败:`, error);
    throw error;
  }
}

/**
 * 批量保存信号
 */
export async function runSignalReflection(params: { horizonMinutes?: number; limit?: number; overwrite?: boolean } = {}): Promise<SignalReflectionSummary> {
  await ensureSignalReflectionTable();
  const horizonMinutes = Math.max(5, Math.floor(Number(params.horizonMinutes || 60)));
  const limit = Math.max(1, Math.min(1000, Math.floor(Number(params.limit || 200))));
  const cutoff = Date.now() - horizonMinutes * 60_000;
  const result = await dbClient.execute({
    sql: `SELECT id, symbol, timestamp, grade, filters, metadata FROM market_signals
          WHERE timestamp <= ? ${params.overwrite ? "" : "AND id NOT IN (SELECT signal_id FROM signal_reflections)"}
          ORDER BY timestamp DESC LIMIT ?`,
    args: [cutoff, limit],
  });

  for (const row of result.rows || []) {
    const metadata = JSON.parse(String(row.metadata || "{}"));
    const direction = inferSignalDirection(metadata);
    const entryPrice = Number(metadata.trigger_price ?? metadata.price ?? metadata.currentPrice ?? 0);
    const regime = inferSignalRegime(metadata);
    const filters = String(row.filters || "[]");
    const signalTs = Number(row.timestamp || 0);
    if (!direction || !Number.isFinite(entryPrice) || entryPrice <= 0 || !Number.isFinite(signalTs)) continue;
    const exit = await dbClient.execute({
      sql: `SELECT price FROM trading_signals
            WHERE symbol IN (?, ?, ?) AND timestamp >= ?
            ORDER BY timestamp ASC LIMIT 1`,
      args: [row.symbol, `${row.symbol}_USDT`, String(row.symbol).replace("_USDT", ""), new Date(signalTs + horizonMinutes * 60_000).toISOString()],
    });
    const exitPrice = Number(exit.rows?.[0]?.price || 0);
    if (!Number.isFinite(exitPrice) || exitPrice <= 0) continue;
    const signedReturn = ((exitPrice - entryPrice) / entryPrice) * 100 * (direction === "long" ? 1 : -1);
    await dbClient.execute({
      sql: `${params.overwrite ? "INSERT OR REPLACE" : "INSERT OR IGNORE"} INTO signal_reflections
            (signal_id, symbol, signal_timestamp, grade, direction, regime, filters, entry_price, exit_price, return_pct, was_correct, horizon_minutes, evaluated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [String(row.id), String(row.symbol), signalTs, String(row.grade), direction, regime, filters, entryPrice, exitPrice, signedReturn, signedReturn > 0 ? 1 : 0, horizonMinutes, new Date().toISOString()],
    });
  }

  return getSignalReflectionSummary(500);
}

export async function getSignalReflectionSummary(limit = 500): Promise<SignalReflectionSummary> {
  await ensureSignalReflectionTable();
  const result = await dbClient.execute({
    sql: "SELECT symbol, grade, direction, regime, filters, return_pct, was_correct FROM signal_reflections ORDER BY evaluated_at DESC LIMIT ?",
    args: [Math.max(1, Math.min(5000, Math.floor(Number(limit) || 500)))],
  });
  return {
    ...summarizeReflectionRows(result.rows as any[]),
    attributionMode: "latest",
  };
}

export async function getSignalReflectionSummaryInRange(params: { startAt?: string; endAt?: string; limit?: number } = {}): Promise<SignalReflectionSummary> {
  await ensureSignalReflectionTable();
  const where: string[] = [];
  const args: any[] = [];
  const startMs = params.startAt ? Date.parse(params.startAt) : NaN;
  const endMs = params.endAt ? Date.parse(params.endAt) : NaN;
  if (Number.isFinite(startMs)) {
    where.push("signal_timestamp >= ?");
    args.push(startMs);
  }
  if (Number.isFinite(endMs)) {
    where.push("signal_timestamp < ?");
    args.push(endMs);
  }
  args.push(Math.max(1, Math.min(5000, Math.floor(Number(params.limit) || 500))));
  const result = await dbClient.execute({
    sql: `SELECT symbol, grade, direction, regime, filters, return_pct, was_correct
          FROM signal_reflections
          ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
          ORDER BY evaluated_at DESC LIMIT ?`,
    args,
  });
  return {
    ...summarizeReflectionRows(result.rows as any[]),
    attributionMode: "time_window",
  };
}

export async function getSignalReflectionSummaryForStrategySpecApplication(params: {
  strategySpecApplicationId?: number | null;
  strategySpecId?: number | null;
  startAt?: string;
  endAt?: string;
  limit?: number;
  attributionOnly?: boolean;
}): Promise<SignalReflectionSummary> {
  await ensureSignalReflectionTable();
  const limit = Math.max(1, Math.min(5000, Math.floor(Number(params.limit) || 500)));
  const where: string[] = [];
  const args: any[] = [];
  const appId = Number(params.strategySpecApplicationId || 0);
  const specId = Number(params.strategySpecId || 0);

  if (appId > 0) {
    where.push("strategy_spec_application_id = ?");
    args.push(appId);
  } else if (specId > 0) {
    where.push("strategy_spec_id = ?");
    args.push(specId);
  }

  if (where.length > 0) {
    const explicit = await dbClient.execute({
      sql: `SELECT symbol, grade, direction, regime, filters, return_pct, was_correct
            FROM signal_reflections
            WHERE ${where.join(" AND ")}
            ORDER BY evaluated_at DESC LIMIT ?`,
      args: [...args, limit],
    });
    if ((explicit.rows || []).length > 0) {
      return {
        ...summarizeReflectionRows(explicit.rows as any[]),
        attributionMode: "strategy_spec",
      };
    }
    if (params.attributionOnly) {
      return {
        ...summarizeReflectionRows([]),
        attributionMode: "strategy_spec",
      };
    }
  }

  return getSignalReflectionSummaryInRange({
    startAt: params.startAt,
    endAt: params.endAt,
    limit,
  });
}

export async function saveSignalsBatch(signals: Signal[]): Promise<void> {
  if (signals.length === 0) return;

  try {
    for (const signal of signals) {
      await saveSignalToDatabase(signal);
    }

    logger.info(`批量保存了 ${signals.length} 个信号`);
  } catch (error: any) {
    logger.error(`批量保存信号失败:`, error);
    throw error;
  }
}

/**
 * 标记信号为已处理
 */
export async function markSignalAsProcessed(signalId: string): Promise<void> {
  try {
    await dbClient.execute({
      sql: `UPDATE market_signals SET processed = ? WHERE id = ?`,
      args: [true, signalId],
    });

    logger.info(`信号已标记为已处理: ${signalId}`);
  } catch (error: any) {
    logger.error(`标记信号失败:`, error);
    throw error;
  }
}

/**
 * 获取未处理的信号（通用）
 */
export async function getUnprocessedSignals(limit: number = 100): Promise<Signal[]> {
  try {
    const result = await dbClient.execute({
      sql: `SELECT * FROM market_signals
            WHERE processed = ?
            ORDER BY timestamp DESC
            LIMIT ?`,
      args: [false, limit],
    });

    const signals: Signal[] = result.rows.map((row: any) => ({
      id: row.id,
      symbol: row.symbol,
      timestamp: Number(row.timestamp),
      score: Number.parseFloat(row.score),
      grade: row.grade as "S" | "A" | "B" | "C",
      filters: JSON.parse(row.filters),
      marketData: {
        symbol: String(row.symbol || ""),
        price: Number.parseFloat(String((JSON.parse(row.metadata || "{}")?.trigger_price ?? JSON.parse(row.metadata || "{}")?.price ?? 0))) || 0,
        timestamp: Number(row.timestamp) || Date.now(),
      },
      metadata: JSON.parse(row.metadata),
      triggerPrice: Number.parseFloat(String((JSON.parse(row.metadata || "{}")?.trigger_price ?? 0))) || undefined,
      direction: (() => { const d = String((JSON.parse(row.metadata || "{}")?.direction || "")); return d === 'long' || d === 'short' ? (d as 'long'|'short') : undefined; })(),
    }));

    return signals;
  } catch (error: any) {
    logger.error(`获取未处理信号失败:`, error);
    throw error;
  }
}

/**
 * 获取未处理的高质量信号
 */
export async function getUnprocessedHighQualitySignals(): Promise<Signal[]> {
  try {
    const result = await dbClient.execute({
      sql: `SELECT * FROM market_signals
            WHERE processed = ? AND (grade = 'S' OR grade = 'A')
            ORDER BY timestamp DESC
            LIMIT 100`,
      args: [false],
    });

    const signals: Signal[] = result.rows.map((row: any) => ({
      id: row.id,
      symbol: row.symbol,
      timestamp: Number(row.timestamp),
      score: Number.parseFloat(row.score),
      grade: row.grade as "S" | "A" | "B" | "C",
      filters: JSON.parse(row.filters),
      marketData: {
        symbol: String(row.symbol || ""),
        price: Number.parseFloat(String((JSON.parse(row.metadata || "{}")?.trigger_price ?? JSON.parse(row.metadata || "{}")?.price ?? 0))) || 0,
        timestamp: Number(row.timestamp) || Date.now(),
      },
      metadata: JSON.parse(row.metadata),
      triggerPrice: Number.parseFloat(String((JSON.parse(row.metadata || "{}")?.trigger_price ?? 0))) || undefined,
      direction: (() => { const d = String((JSON.parse(row.metadata || "{}")?.direction || "")); return d === 'long' || d === 'short' ? (d as 'long'|'short') : undefined; })(),
    }));

    return signals;
  } catch (error: any) {
    logger.error(`获取未处理信号失败:`, error);
    throw error;
  }
}

/**
 * 清理旧信号（保留最近30天）
 */
export async function cleanupOldSignals(daysToKeep: number = 30): Promise<void> {
  try {
    const cutoffDate = Date.now() - daysToKeep * 24 * 60 * 60 * 1000;

    const result = await dbClient.execute({
      sql: `DELETE FROM market_signals WHERE timestamp < ?`,
      args: [cutoffDate],
    });

    logger.info(`清理了 ${result.rowsAffected} 条旧信号记录`);
  } catch (error: any) {
    logger.error(`清理旧信号失败:`, error);
    throw error;
  }
}

/**
 * 保存扫描决策（独立表，若不存在则自动创建）
 */
export async function saveScannerDecision(decision: ScannerDecision): Promise<void> {
  try {
    await ensureScannerDecisionTable(dbClient);
    const id = `${decision.signal.id}:${Date.now()}`;
    await dbClient.execute({
      sql: `INSERT OR REPLACE INTO scanner_decisions (id, signal_id, symbol, action, confidence, reasoning, tool_calls, requested_data, ttl_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        id,
        decision.signal.id,
        decision.signal.symbol,
        decision.action,
        Number(decision.confidence || 0),
        String(decision.reasoning || ""),
        JSON.stringify(decision.toolCalls || []),
        JSON.stringify(decision.requestedData || []),
        Number(decision.ttlMs || 0),
        new Date().toISOString(),
      ],
    });
    logger.info(`扫描决策已保存: ${decision.signal.symbol} action=${decision.action} conf=${Number(decision.confidence||0).toFixed(2)}`);
  } catch (e) {
    logger.warn(`保存扫描决策失败: ${String(e)}`);
  }
}

/**
 * 保存交易执行摘要（独立表，若不存在则自动创建）
 */
export async function saveTradeExecutionSummary(summary: TradeExecutionSummary): Promise<void> {
  try {
    await ensureScannerExecutionTable();
    const id = `${summary.symbol}:${summary.createdAt}`;
    await dbClient.execute({
      sql: `INSERT OR REPLACE INTO scanner_executions (id, symbol, order_id, side, leverage, amount_usdt, entry_price, stop_loss, take_profit_stages, trailing_stops, alerts_created, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        id,
        summary.symbol,
        summary.orderId || null,
        summary.side || null,
        Number(summary.leverage || 0),
        Number(summary.amountUsdt || 0),
        Number(summary.entryPrice || 0),
        JSON.stringify(summary.stopLoss || {}),
        JSON.stringify(summary.takeProfitStages || []),
        JSON.stringify(summary.trailingStops || []),
        Number(summary.alertsCreated || 0),
        summary.createdAt,
      ],
    });
    logger.info(`执行摘要已保存: ${summary.symbol} order=${summary.orderId || '-'} side=${summary.side || '-'} `);
  } catch (e) {
    logger.warn(`保存执行摘要失败: ${String(e)}`);
  }
}
