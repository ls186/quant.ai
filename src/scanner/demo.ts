/**
 * quant.ai - 市场扫描器演示脚本
 * 展示过滤器系统的基本功能
 */
import "dotenv/config";
import { FilterRegistry, createDefaultFilters } from "./filters";
import { MarketData } from "./types";
import { createLogger } from "../utils/loggerUtils";

const logger = createLogger({ name: "scanner-demo", level: "info" });

async function demo() {
  logger.info("=== 市场扫描器演示 ===\n");

  // 1. 创建过滤器注册表
  logger.info("Step 1: 创建过滤器注册表");
  const registry = new FilterRegistry();

  // 2. 注册默认过滤器
  logger.info("Step 2: 注册默认过滤器");
  const filters = createDefaultFilters();
  registry.registerMultiple(filters);
  registry.printStatus();

  // 3. 模拟市场数据
  logger.info("Step 3: 模拟市场数据\n");

  const testCases: Array<{ name: string; data: MarketData }> = [
    {
      name: "强烈看涨信号（大动能+突破+量比）",
      data: {
        symbol: "BTC_USDT",
        price: 51500,
        timestamp: Date.now(),
        priceChange1h: 5.2,        // 5.2%价格上涨
        priceChange5m: 2.1,
        volume1h: 1500000,
        volume5m: 450000,
        volumeAvg1h: 400000,       // 3.75倍成交量
        volumeAvg5m: 100000,       // 4.5倍成交量
        high24h: 50000,            // 突破24h高点
        low24h: 45000,
      },
    },
    {
      name: "普通市场（无信号）",
      data: {
        symbol: "ETH_USDT",
        price: 3200,
        timestamp: Date.now(),
        priceChange1h: 0.5,        // 轻微价格变化
        volume1h: 500000,
        volumeAvg1h: 480000,       // 成交量正常
        high24h: 3300,
        low24h: 3100,
      },
    },
    {
      name: "向下突破（高爆发）",
      data: {
        symbol: "SOL_USDT",
        price: 99,
        timestamp: Date.now(),
        priceChange1h: -3.5,       // 价格下跌
        volume1h: 2000000,
        volumeAvg1h: 800000,       // 2.5倍成交量
        high24h: 110,
        low24h: 100,               // 跌破低点
      },
    },
  ];

  // 4. 测试每个案例
  for (const testCase of testCases) {
    logger.info(`\n${"=".repeat(60)}`);
    logger.info(`测试案例: ${testCase.name}`);
    logger.info(`交易对: ${testCase.data.symbol}`);
    logger.info(`价格: ${testCase.data.price}`);
    logger.info(`${"=".repeat(60)}\n`);

    const enabledFilters = registry.getEnabled();
    const results = await Promise.all(
      enabledFilters.map((f) => f.filter(testCase.data))
    );

    let totalMatched = 0;
    let totalScore = 0;
    let totalWeight = 0;

    for (let i = 0; i < results.length; i++) {
      const filter = enabledFilters[i];
      const result = results[i];

      const status = result.matched ? "✓" : "✗";
      const scoreStr = result.score > 0 ? `评分: ${result.score.toFixed(1)}` : "";

      logger.info(`${status} ${filter.config.name} (权重${filter.config.weight})`);
      logger.info(`  ${result.reason}`);
      if (scoreStr) {
        logger.info(`  ${scoreStr}`);
      }

      if (result.matched) {
        totalMatched++;
        totalScore += result.score * filter.config.weight;
        totalWeight += filter.config.weight;
      }
    }

    // 计算综合评分
    const finalScore = totalWeight > 0 ? totalScore / totalWeight : 0;

    // 信号分级
    let grade: "S" | "A" | "B" | "C" | "无";
    if (finalScore >= 90) grade = "S";
    else if (finalScore >= 75) grade = "A";
    else if (finalScore >= 60) grade = "B";
    else if (finalScore >= 40) grade = "C";
    else grade = "无";

    logger.info(`\n--- 结果汇总 ---`);
    logger.info(`匹配过滤器: ${totalMatched}/${enabledFilters.length}`);
    logger.info(`综合评分: ${finalScore.toFixed(1)}`);
    logger.info(`信号等级: ${grade}`);

    if (grade !== "无") {
      logger.info(`\n🚨 检测到${grade}级信号！建议触发LLM决策分析`);
    }
  }

  logger.info(`\n${"=".repeat(60)}`);
  logger.info("演示完成！");
  logger.info(`${"=".repeat(60)}\n`);

  // 5. 演示配置更新
  logger.info("\nStep 4: 演示配置更新");
  logger.info("修改大动能过滤器的阈值...");

  registry.updateFilterConfig("momentum_surge", {
    params: {
      priceChangeThreshold: 5,   // 提高阈值到5%
      volumeMultiplier: 3,        // 提高成交量倍数到3x
    },
  });

  const filter = registry.get("momentum_surge");
  logger.info(`新配置: 价格阈值=${filter?.config.params.priceChangeThreshold}%, 成交量倍数=${filter?.config.params.volumeMultiplier}x\n`);

  // 6. 演示禁用过滤器
  logger.info("Step 5: 演示禁用过滤器");
  logger.info("禁用量比过滤器...");
  registry.disable("volume_ratio");
  logger.info(`启用的过滤器数量: ${registry.countEnabled()}/${registry.count()}\n`);

  registry.printStatus();
}

// 运行演示
demo().catch((error) => {
  logger.error("演示失败:", error);
  process.exit(1);
});
