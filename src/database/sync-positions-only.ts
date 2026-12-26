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
 * 快速同步持仓（不重置数据库）
 * 从当前配置的交易所同步持仓到本地数据库
 */
import "dotenv/config";
import { bindRuntimeOwner } from "../quant/environment";
import { createClient } from "@libsql/client";
import { createLogger } from "../utils/loggerUtils";
import { createExchangeClient, getExchangeType } from "../services/exchangeClient";
import { reconcileLocalPositionsWithExchange } from "../utils/tradeReconciliation";
import { initDatabase } from "./init";

const logger = createLogger({
  name: "sync-positions",
  level: "info",
});

async function syncPositionsOnly() {
  try {
    const exchangeType = getExchangeType();
    const exchangeName = exchangeType === "okx" ? "OKX" : exchangeType === "binance" ? "Binance" : "Gate.io";
    logger.info(`🔄 从 ${exchangeName} 同步持仓...`);
    
    // 1. 复用标准初始化入口，确保旧库迁移到逻辑仓位结构
    const dbUrl = process.env.DATABASE_URL || "file:./.voltagent/trading.db";
    await initDatabase({ exitOnError: false });
    logger.info("✅ 数据库表和迁移已就绪");

    // 2. 连接数据库
    const client = createClient({
      url: dbUrl,
    });
    
    await bindRuntimeOwner(client);
    // 3. 从交易所获取持仓，并复用统一对账入口修正本地记录
    const exchangeClient = createExchangeClient();
    const positions = await exchangeClient.getPositions(2, { forceRefresh: true });
    const activePositions = positions.filter((p: any) => Number.parseFloat(p.size || "0") !== 0);
    const repairs = await reconcileLocalPositionsWithExchange({
      dbClient: client,
      exchangeClient,
      exchangePositions: positions,
    });
    const repairedCount = repairs.filter((item) => item.repaired).length;

    logger.info(`\n📊 ${exchangeName} 当前持仓数: ${activePositions.length}`);
    logger.info(`✅ 本次修正本地 positions 记录: ${repairedCount} 条`);
    for (const repair of repairs.filter((item) => item.repaired)) {
      logger.info(`   ✅ ${repair.symbol}: ${repair.action} | ${repair.reason}`);
    }

    client.close();
    logger.info("\n✅ 持仓同步完成");
    
  } catch (error) {
    logger.error("❌ 同步失败:", error);
    process.exit(1);
  }
}

// 执行同步
syncPositionsOnly();

