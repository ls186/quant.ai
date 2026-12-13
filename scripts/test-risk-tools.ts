// 单元测试：风控工具与紧急止损（测试网环境）
import { createLogger } from "../src/utils/loggerUtils";
import { RISK_PARAMS } from "../src/config/riskParams";
import { createClient } from "@libsql/client";
import {
  openPositionTool,
  closePositionTool,
  getPositionsTool,
} from "../src/tools/trading";
import {
  setMonitoringConfigTool,
  setStopLossRulesTool,
  setTrailingStopRulesTool,
  setPartialTakeProfitRulesTool,
  resetRiskConfigToStrategyDefaultsTool,
  emergencyStopLossTool,
} from "../src/tools/trading";

const logger = createLogger({ name: "test-risk-tools", level: "info" });

async function sleep(ms: number) { return new Promise(r => setTimeout(r, ms)); }

async function main() {
  // 中文注释：选择第一个交易币种进行测试（测试网环境）
  const symbol = RISK_PARAMS.TRADING_SYMBOLS[0];
  logger.info(`测试币种: ${symbol}`);

  // 中文注释：设置监控与最小持仓参数（降低冷却，便于测试）
  await setMonitoringConfigTool.execute({
    symbol: "ALL",
    cooldownMs: 1500,
    stopLossPriorityBuffer: 0.2,
    minHoldMs: { partialProfit: 10000, trailingStop: 10000, stopLoss: 10000 },
  } as any);

  // 中文注释：设置简单的风控阈值，便于校验工具调用
  await setStopLossRulesTool.execute({ symbol: "ALL", low: -8, mid: -12, high: -18 } as any);
  await setTrailingStopRulesTool.execute({ symbol: "ALL", level1: { trigger: 10, stopAt: 5 } } as any);
  await setPartialTakeProfitRulesTool.execute({ symbol: "ALL", stage1: { trigger: 20, closePercent: 50 } } as any);

  // 中文注释：查询当前持仓，若已有同symbol持仓则尝试先全平
  const posBefore = await getPositionsTool.execute({} as any);
  logger.info(`测试前持仓: ${JSON.stringify(posBefore)}`);

  const hasExisting = Array.isArray((posBefore as any).positions)
    ? ((posBefore as any).positions as any[]).some(p => (p.contract || "").replace("_USDT", "") === symbol)
    : false;

  if (!hasExisting) {
    // 中文注释：开一个小仓（测试网允许任意开单）
    const openRes = await openPositionTool.execute({
      symbol,
      side: "long",
      leverage: 3,
      amountUsdt: 50,
      riskProfile: "short_term",
      timeHorizon: "short_term",
      intentNote: "风控工具测试短线小仓",
    } as any);
    logger.info(`开仓结果: ${JSON.stringify(openRes)}`);
    if (!(openRes as any).success) throw new Error(`开仓失败: ${(openRes as any).message || "未知错误"}`);
    await sleep(1500);
  } else {
    logger.info(`检测到已有 ${symbol} 持仓，跳过开仓步骤，直接进行平仓测试`);
  }

  // 中文注释：调用紧急止损，立即平仓 50%（绕过最小持仓保护）
  const emerRes = await emergencyStopLossTool.execute({ symbol, closePercent: 50, reason: "unit_test_emergency" } as any);
  logger.info(`紧急止损结果: ${JSON.stringify(emerRes)}`);
  if (!(emerRes as any).success) throw new Error(`紧急止损失败: ${(emerRes as any).message || "未知错误"}`);

  await sleep(1500);

  // 中文注释：平掉剩余 50%
  const closeRes = await closePositionTool.execute({ symbol, percentage: 50, force: true } as any);
  logger.info(`二次平仓结果: ${JSON.stringify(closeRes)}`);
  if (!(closeRes as any).success) throw new Error(`平仓失败: ${(closeRes as any).message || "未知错误"}`);

  await sleep(1500);

  // 中文注释：验证数据库中的持仓是否已清零（或剩余尾仓被同步）
  const db = createClient({ url: process.env.DATABASE_URL || "file:./.voltagent/trading.db" });
  const rows = await db.execute({ sql: "SELECT quantity FROM positions WHERE symbol = ?", args: [symbol] });
  const qty = rows.rows[0] ? Number.parseFloat(rows.rows[0].quantity as string) : 0;
  logger.info(`数据库持仓剩余张数: ${qty}`);
  if (qty > 0) {
    logger.warn(`存在尾仓 ${qty} 张，测试结束后建议人工检查或再次reduceOnly平仓`);
  }

  // 中文注释：重置风控覆盖回到策略默认
  await resetRiskConfigToStrategyDefaultsTool.execute({ symbol: "ALL" } as any);
  logger.info("已重置风控覆盖到策略默认值");

  logger.info("✅ 风控工具与紧急止损测试完成");
}

main().catch(err => {
  logger.error(`测试失败: ${err?.message || String(err)}`);
  process.exit(1);
});
