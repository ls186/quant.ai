/**
 * quant.ai - 信号去重器自测脚本
 * 目的：快速验证“同一币在冷却期内不重复触发”的严格模式是否生效
 */
import { SignalDeduplicator } from "../signals/signalDeduplicator";
import type { Signal } from "../types";

// 中文注释：构造两个同一符号的信号，在冷却期内进行等级升级，期望第二个被过滤
function buildSignal(symbol: string, score: number, grade: "S"|"A"|"B"|"C", timestamp: number): Signal {
  return {
    id: `test_${timestamp}_${symbol}`,
    symbol,
    timestamp,
    score,
    grade,
    filters: ["breakout", "momentum_surge"],
    marketData: { symbol, price: 1, timestamp },
    metadata: {},
  } as any;
}

export async function runDedupSelfTest() {
  // 中文注释：默认构造的去重器已是严格模式（不允许等级升级绕过；不允许过滤器指纹绕过；评分Δ缺省为20）
  const dedup = new SignalDeduplicator();
  const now = Date.now();

  const s1 = buildSignal("HYPE_USDT", 86.7, "A", now);
  const s2 = buildSignal("HYPE_USDT", 98.1, "S", now + 60_000); // 1分钟后，仍在默认5分钟冷却期内

  const r1 = dedup.shouldEmit(s1);
  const r2 = dedup.shouldEmit(s2);

  // 中文注释：输出期望与实际结果
  /* eslint-disable no-console */
  console.log("[dedupSelfTest] 第一次(A级)应当放行:", r1);
  console.log("[dedupSelfTest] 冷却期内升级到S级应当被过滤:", r2);
}

// 允许直接运行：node -e "require('./dist/scanner/utils/dedupSelfTest').runDedupSelfTest()"
if (require.main === module) {
  runDedupSelfTest().catch((e) => {
    // 中文注释：仅打印错误，避免抛出异常影响调用方
    // eslint-disable-next-line no-console
    console.error("dedupSelfTest 失败:", e);
  });
}

