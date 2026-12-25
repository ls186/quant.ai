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
 * Account Recorder - Record account assets every 10 minutes
 * 账户资产记录器 - 每10分钟记录一次账户资产（包含未实现盈亏）
 */
import { createLogger } from "../utils/loggerUtils";
import { createClient } from "../database/runtimeClient";
import { createExchangeClient, type FuturesAccountInfo } from "../services/exchangeClient";
import { exchangeDecimal, optionalExchangeDecimal } from "../utils/exchangeDecimal";
import { getChinaTimeISO } from "../utils/timeUtils";
import { ensureAccountHistoryEnvironmentColumn } from "../services/accountSafety";
import { quantEnvironment } from "../quant/environment";

const logger = createLogger({
  name: "account-recorder",
  level: "info",
});

const dbClient = createClient({
  url: process.env.DATABASE_URL || "file:./.voltagent/trading.db",
});

/**
 * Record account assets including unrealized PnL
 * 记录账户资产（包含未实现盈亏）
 * @param skipLog 是否跳过日志输出（避免实时监控时日志过多）
 */
export async function recordAccountAssets(
  skipLog: boolean = false,
  accountSnapshot?: Pick<FuturesAccountInfo, "total" | "available" | "unrealisedPnl" | "uplMissing" | "dashboardBalance">,
  dbOverride?: Pick<ReturnType<typeof createClient>, "execute">,
) {
  try {
    const targetDb = dbOverride ?? dbClient;
    const account = accountSnapshot ?? await createExchangeClient().getFuturesAccount();
    if (!account || typeof account !== "object") {
      logger.warn("账户快照缺失，跳过本次账户历史记录与峰值更新");
      return null;
    }

    // 仅在总权益与可用余额严格核实时落库，绝不将未核实的 undefined/坏值补零或消费硬止损上界写入伪造历史/抬高峰值
    let accountTotal: number;
    let availableBalance: number;
    let parsedUpl: number | undefined;
    try {
      accountTotal = exchangeDecimal(account.total, "account.total");
      availableBalance = exchangeDecimal(account.available, "account.available");
      parsedUpl = optionalExchangeDecimal(account.unrealisedPnl, "account.unrealisedPnl");
    } catch (parseErr) {
      logger.warn(
        `账户总权益或可用余额未核实，跳过本次历史记录与峰值更新: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
      );
      return null;
    }
    const walletBalance = account.dashboardBalance?.walletBalanceUsdt;
    
    // Total balance = account.total + unrealisedPnl (包含未实现盈亏的总资产)
    const totalBalance = accountTotal + (parsedUpl ?? 0);
    const unrealisedPnl = account.uplMissing === true ? null : parsedUpl ?? null;
    if (!Number.isFinite(totalBalance)) {
      logger.warn("账户总权益无效，跳过本次历史记录与峰值更新");
      return null;
    }
    
    await ensureAccountHistoryEnvironmentColumn(targetDb);
    const envId = quantEnvironment().id;
    // Get initial balance from database scoped to current trading environment
    // (preserving legacy untagged seed/history rows when no other environment rows exist,
    // while strictly isolating cross-environment switches such as testnet -> live).
    const envStats = await targetDb.execute({
      sql: `SELECT
        (SELECT total_value FROM account_history WHERE environment = ? ORDER BY timestamp ASC LIMIT 1) AS env_initial,
        (SELECT COUNT(*) FROM account_history WHERE environment IS NOT NULL AND environment <> ?) AS other_env_rows,
        (SELECT total_value FROM account_history WHERE environment IS NULL ORDER BY timestamp ASC LIMIT 1) AS legacy_initial`,
      args: [envId, envId],
    });
    const envInitial = envStats.rows[0]?.env_initial;
    const otherEnvRows = Number(envStats.rows[0]?.other_env_rows ?? 0);
    const legacyInitial = envStats.rows[0]?.legacy_initial;
    const initialBalance =
      envInitial != null
        ? Number.parseFloat(String(envInitial))
        : otherEnvRows > 0
          ? totalBalance
          : legacyInitial != null
            ? Number.parseFloat(String(legacyInitial))
            : totalBalance;
    
    // Calculate realized PnL and return percentage
    const realizedPnl = totalBalance - initialBalance;
    const returnPercent = initialBalance > 0 
      ? (realizedPnl / initialBalance) * 100 
      : 0;
    
    // Save to database with environment tag to isolate testnet/live equity peaks
    await targetDb.execute({
      sql: `INSERT INTO account_history 
            (timestamp, total_value, available_cash, wallet_balance_usdt, unrealized_pnl, realized_pnl, return_percent, environment)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        getChinaTimeISO(),
        totalBalance,
        availableBalance,
        typeof walletBalance === "number" && Number.isFinite(walletBalance) ? walletBalance : null,
        unrealisedPnl,
        realizedPnl,
        returnPercent,
        envId,
      ],
    });
    
    if (!skipLog) {
      logger.info(
        `📊 Account recorded: Total=${totalBalance.toFixed(2)} USDT, ` +
        `Available=${availableBalance.toFixed(2)} USDT, ` +
        `Unrealized PnL=${unrealisedPnl === null ? "unknown" : unrealisedPnl.toFixed(2) + " USDT"}, ` +
        `Return=${returnPercent >= 0 ? '+' : ''}${returnPercent.toFixed(2)}%`
      );
    }
    
    return { totalBalance, availableBalance, unrealisedPnl, uplMissing: unrealisedPnl === null, returnPercent };
  } catch (error) {
    logger.error("Failed to record account assets:", error as any);
    return null;
  }
}
