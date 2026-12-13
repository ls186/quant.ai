/**
 * 连续亏损熔断机制
 *
 * 根据2025-12-08性能分析报告，实施熔断保护：
 * - 连续3次亏损：暂停30分钟
 * - 连续5次亏损：暂停2小时
 * - 连续7次亏损：暂停24小时（极端情况）
 */

import { createLogger } from "./loggerUtils";
import { createClient } from "../database/runtimeClient";
import { getLifecycleSqlGroupExpression } from "./tradeLifecycle";

const logger = createLogger({ name: "circuit-breaker", level: "info" });

interface CircuitBreakerState {
  consecutiveLosses: number;
  pausedUntil: number;
  lastLossTime: number;
  totalLosses: number;
  totalWins: number;
  lastResetTime: number;
}

// 全局状态（持久化到globalThis避免模块重载丢失）
const getState = (): CircuitBreakerState => {
  if (!(globalThis as any).__nof1_circuit_breaker_state) {
    (globalThis as any).__nof1_circuit_breaker_state = {
      consecutiveLosses: 0,
      pausedUntil: 0,
      lastLossTime: 0,
      totalLosses: 0,
      totalWins: 0,
      lastResetTime: Date.now(),
    };
  }
  return (globalThis as any).__nof1_circuit_breaker_state;
};

// 熔断配置（可通过环境变量调整）
const readConfig = () => ({
  level1: {
    losses: Number.parseInt(process.env.CIRCUIT_BREAKER_LEVEL1_LOSSES || "3"),
    pauseMs: Number.parseInt(process.env.CIRCUIT_BREAKER_LEVEL1_PAUSE_MS || String(30 * 60 * 1000)),
    name: "一级熔断",
  },
  level2: {
    losses: Number.parseInt(process.env.CIRCUIT_BREAKER_LEVEL2_LOSSES || "5"),
    pauseMs: Number.parseInt(process.env.CIRCUIT_BREAKER_LEVEL2_PAUSE_MS || String(2 * 60 * 60 * 1000)),
    name: "二级熔断",
  },
  level3: {
    losses: Number.parseInt(process.env.CIRCUIT_BREAKER_LEVEL3_LOSSES || "7"),
    pauseMs: Number.parseInt(process.env.CIRCUIT_BREAKER_LEVEL3_PAUSE_MS || String(24 * 60 * 60 * 1000)),
    name: "三级熔断（极端）",
  },
  // 连续亏损重置窗口：超过此时间未亏损，重置计数器（默认24小时）
  resetWindowMs: Number.parseInt(process.env.CIRCUIT_BREAKER_RESET_WINDOW_MS || String(24 * 60 * 60 * 1000)),
});

/**
 * 检查是否处于熔断状态
 * @returns { isBlocked: boolean, reason?: string, remainingMs?: number }
 */
export function checkCircuitBreaker(): { isBlocked: boolean; reason?: string; remainingMs?: number } {
  const state = getState();
  const now = Date.now();

  // 检查是否在暂停期
  if (state.pausedUntil > now) {
    const remainingMs = state.pausedUntil - now;
    const remainingMinutes = Math.ceil(remainingMs / 60 / 1000);
    return {
      isBlocked: true,
      reason: `熔断保护中，连续${state.consecutiveLosses}次亏损，还需等待${remainingMinutes}分钟`,
      remainingMs,
    };
  }

  return { isBlocked: false };
}

/**
 * 记录交易结果并更新熔断状态
 * @param pnl 盈亏金额（正数为盈利，负数为亏损）
 * @param symbol 交易对
 */
export async function recordTradeResult(pnl: number, symbol: string): Promise<void> {
  const config = readConfig();
  const state = getState();
  const now = Date.now();

  // 如果距离上次亏损超过重置窗口，重置计数器
  if (state.lastLossTime > 0 && now - state.lastLossTime > config.resetWindowMs) {
    logger.info(`连续亏损重置：距离上次亏损已超过${config.resetWindowMs / 3600 / 1000}小时`);
    state.consecutiveLosses = 0;
  }

  if (pnl < 0) {
    // 亏损
    state.consecutiveLosses++;
    state.totalLosses++;
    state.lastLossTime = now;

    logger.warn(`⚠️ 记录亏损: ${symbol} ${pnl.toFixed(2)} USDT，连续亏损${state.consecutiveLosses}次`);

    // 检查是否触发熔断
    let triggered = false;
    if (state.consecutiveLosses >= config.level3.losses) {
      state.pausedUntil = Math.max(state.pausedUntil, now + config.level3.pauseMs);
      triggered = true;
      logger.error(
        `🚨 ${config.level3.name}触发！连续${state.consecutiveLosses}次亏损，暂停交易${config.level3.pauseMs / 3600 / 1000}小时`
      );
    } else if (state.consecutiveLosses >= config.level2.losses) {
      state.pausedUntil = Math.max(state.pausedUntil, now + config.level2.pauseMs);
      triggered = true;
      logger.error(
        `🔴 ${config.level2.name}触发！连续${state.consecutiveLosses}次亏损，暂停交易${config.level2.pauseMs / 60 / 1000}分钟`
      );
    } else if (state.consecutiveLosses >= config.level1.losses) {
      state.pausedUntil = Math.max(state.pausedUntil, now + config.level1.pauseMs);
      triggered = true;
      logger.warn(
        `🟡 ${config.level1.name}触发！连续${state.consecutiveLosses}次亏损，暂停交易${config.level1.pauseMs / 60 / 1000}分钟`
      );
    }

    // 记录到数据库
    if (triggered) {
      try {
        const db = createClient({ url: process.env.DATABASE_URL || "file:./.voltagent/trading.db" });
        await db.execute({
          sql: `INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?)`,
          args: [
            "circuit_breaker:last_trigger",
            JSON.stringify({
              consecutiveLosses: state.consecutiveLosses,
              pausedUntil: state.pausedUntil,
              timestamp: new Date().toISOString(),
              symbol,
              pnl,
            }),
            new Date().toISOString(),
          ],
        });
      } catch (e) {
        logger.warn(`熔断记录失败: ${e}`);
      }
    }
  } else {
    // 盈利，重置连续亏损计数器
    if (state.consecutiveLosses > 0) {
      logger.info(`✅ 盈利交易: ${symbol} +${pnl.toFixed(2)} USDT，连续亏损计数器重置（之前${state.consecutiveLosses}次）`);
      state.consecutiveLosses = 0;
    }
    state.totalWins++;
  }
}

/**
 * 手动重置熔断状态（管理员操作）
 */
export function resetCircuitBreaker(): void {
  const state = getState();
  const old = { ...state };
  state.consecutiveLosses = 0;
  state.pausedUntil = 0;
  state.lastResetTime = Date.now();
  logger.info(`熔断状态已手动重置，之前: ${JSON.stringify(old)}`);
}

/**
 * 获取当前熔断统计
 */
export async function getCircuitBreakerStats(): Promise<{
  consecutiveLosses: number;
  totalLosses: number;
  totalWins: number;
  winRate: number;
  isPaused: boolean;
  remainingMs: number;
}> {
  const state = getState();
  const now = Date.now();
  // 中文注释：优先使用历史交易数据计算累计胜率，保证与“策略表现”一致
  let totalTrades = 0;
  let winTrades = 0;
  try {
    const db = createClient({ url: process.env.DATABASE_URL || "file:./.voltagent/trading.db" });
    const lifecycleExpression = getLifecycleSqlGroupExpression();
    const lifecycleRes = await db.execute({
      sql: `SELECT SUM(CASE WHEN lifecycle_pnl > 0 THEN 1 ELSE 0 END) AS wins,
                   COUNT(*) AS total
            FROM (
              SELECT SUM(CAST(pnl AS REAL)) AS lifecycle_pnl
              FROM trades
              WHERE type = 'close' AND pnl IS NOT NULL
              GROUP BY ${lifecycleExpression}
            )`,
      args: [],
    });
    totalTrades = Number(lifecycleRes.rows[0]?.total || 0);
    winTrades = Number(lifecycleRes.rows[0]?.wins || 0);
  } catch (e) {
    // 中文注释：数据库不可用时回退到内存态统计
    totalTrades = state.totalLosses + state.totalWins;
    winTrades = state.totalWins;
  }
  const winRate = totalTrades > 0 ? (winTrades / totalTrades) * 100 : 0;
  const remainingMs = Math.max(0, state.pausedUntil - now);

  return {
    consecutiveLosses: state.consecutiveLosses,
    // 中文注释：展示累计胜负采用历史交易口径（更准确），内存态仅作为回退
    totalLosses: Math.max(0, totalTrades - winTrades),
    totalWins: winTrades,
    winRate,
    isPaused: remainingMs > 0,
    remainingMs,
  };
}
