/**
 * quant.ai - 市场扫描器完整演示
 * 演示整个数据获取 -> 过滤 -> 信号生成流程
 */
import "dotenv/config";
import { MarketScanner } from "./marketScanner";
import { scannerEventBus } from "./utils/eventBus";
import { createLogger } from "../utils/loggerUtils";
import { SignalScorer } from "./signals/signalScorer";

const logger = createLogger({ name: "scanner-full-demo", level: "info" });

async function demoFull() {
  logger.info("=== 市场扫描器完整演示 ===\n");

  // 1. 创建扫描器实例
  logger.info("Step 1: 创建扫描器实例");
  const scanner = new MarketScanner({
    exchange: "okx",
    restEnabled: true,
    wsEnabled: false,             // 演示中禁用WebSocket
    restInterval: 15000,          // 15秒轮询一次（演示用）
    processInterval: 5000,        // 5秒处理一次
    signalCooldown: 60000,        // 1分钟冷却（演示用）
    minSignalGrade: "B",          // B级以上
  });

  // 2. 监听信号事件
  logger.info("Step 2: 设置事件监听\n");

  let signalCount = 0;
  const scorer = new SignalScorer();

  scannerEventBus.on("scanner:signal", (signal) => {
    signalCount++;

    logger.info(`\n${"=".repeat(60)}`);
    logger.info(`信号 #${signalCount}: ${signal.symbol}`);
    logger.info(`${"=".repeat(60)}`);
    logger.info(`等级: ${signal.grade}级`);
    logger.info(`评分: ${signal.score.toFixed(1)}`);
    logger.info(`时间: ${new Date(signal.timestamp).toLocaleString()}`);
    logger.info(`触发过滤器: ${signal.filters.join(", ")}`);
    logger.info(`\n市场数据:`);
    logger.info(`  价格: ${signal.marketData.price}`);
    logger.info(`  24h涨跌: ${signal.marketData.priceChange24h?.toFixed(2)}%`);
    logger.info(`  24h成交量: ${signal.marketData.volume24h?.toFixed(0)}`);
    logger.info(`  24h高点: ${signal.marketData.high24h}`);
    logger.info(`  24h低点: ${signal.marketData.low24h}`);

    logger.info(`\n过滤器详情:`);
    for (const filterId of signal.filters) {
      const meta = signal.metadata[filterId];
      if (meta) {
        logger.info(`  [${filterId}]`);
        logger.info(`    评分: ${meta.score.toFixed(1)}`);
        logger.info(`    原因: ${meta.reason}`);
      }
    }
    logger.info(`${"=".repeat(60)}\n`);
  });

  // 输出候选信号的详细日志，便于核对
  scannerEventBus.on("scanner:candidates", (candidates) => {
    const stats = scanner.getStats();
    const minGrade = stats.signalAggregator.config.minGrade;

    logger.info(`\n发现候选信号: ${candidates.length} 个 (最小等级要求: ${minGrade})`);

    // 仅展示前10个，避免日志过长
    const show = candidates.slice(0, 10);
    show.forEach((c, idx) => {
      const score = scorer.calculateScore(c);
      const grade = scorer.gradeSignal(score);
      const meets = ["C","B","A","S"].indexOf(grade) >= ["C","B","A","S"].indexOf(minGrade);

      logger.info(`${"-".repeat(60)}`);
      logger.info(`#${idx + 1} 候选: ${c.symbol}`);
      logger.info(`评分: ${score.toFixed(1)} 等级: ${grade} (${meets ? "达到" : "未达"}最小等级 ${minGrade})`);
      logger.info(`触发过滤器: ${c.filterResults.map(r => r.filterId).join(", ")}`);

      // 逐个过滤器详情
      c.filterResults.forEach((r) => {
        logger.info(`  [${r.filterId}] 权重:${(r.filterWeight ?? 1).toFixed(2)} 评分:${r.score.toFixed(1)}`);
        logger.info(`    原因: ${r.reason}`);
      });
      logger.info(`${"-".repeat(60)}`);
    });

    if (candidates.length > show.length) {
      logger.info(`...已省略 ${candidates.length - show.length} 个候选的详细日志`);
    }
  });

  scannerEventBus.on("scanner:high_quality_signal", (signal) => {
    logger.info(`\n🚨🚨🚨 高质量信号！${signal.grade}级 - ${signal.symbol} 🚨🚨🚨\n`);
  });

  scannerEventBus.on("scanner:error", (error) => {
    logger.error("扫描器错误:", error);
  });

  // 3. 启动扫描器
  logger.info("Step 3: 启动扫描器\n");
  await scanner.start();

  // 4. 运行一段时间
  logger.info("扫描器正在运行，将在 90秒 后停止...\n");
  logger.info("监控全市场，等待信号...\n");

  // 每30秒打印一次状态
  const statusInterval = setInterval(() => {
    scanner.printStatus();
  }, 30000);

  // 90秒后停止
  await new Promise((resolve) => setTimeout(resolve, 90000));

  // 5. 停止扫描器
  clearInterval(statusInterval);

  logger.info("\n停止扫描器...");
  scanner.stop();

  // 6. 打印最终统计
  logger.info("\n" + "=".repeat(60));
  logger.info("演示结束 - 最终统计");
  logger.info("=".repeat(60));

  scanner.printStatus();

  logger.info(`\n总共检测到 ${signalCount} 个信号`);
  logger.info("\n演示完成！\n");

  // 打印事件统计
  scannerEventBus.printStats();

  process.exit(0);
}

// 运行演示
demoFull().catch((error) => {
  logger.error("演示失败:", error);
  process.exit(1);
});
