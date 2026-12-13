// 中文注释：Rubik 工具单元测试脚本 —— 验证数据获取与返回结构
// 使用方式：npm exec tsx -- --env-file=.env ./scripts/test-rubik-tools.ts

import 'dotenv/config';

// 中文注释：强制使用 OKX 交易所进行 Rubik 数据测试
if ((process.env.EXCHANGE || '').toLowerCase() !== 'okx') {
  process.env.EXCHANGE = 'okx';
}

// 中文注释：环境变量检查 —— OKX API 凭证
const hasOkxCreds = Boolean(process.env.OKX_API_KEY && process.env.OKX_API_SECRET && process.env.OKX_API_PASSPHRASE);

// 中文注释：简单断言工具
function assert(condition: any, message: string) {
  if (!condition) throw new Error(message);
}

// 中文注释：打印测试结果的辅助函数
function logPass(name: string, details?: any) {
  console.log(`✅ ${name} 通过`, details ? details : '');
}
function logSkip(name: string, reason: string) {
  console.log(`⚠️ 跳过 ${name}: ${reason}`);
}
function logFail(name: string, error: any) {
  console.error(`❌ ${name} 失败:`, error?.message || error);
}

// 中文注释：引入待测工具
import {
  getLongShortAccountRatioTool,
  getLongShortPositionRatioTool,
  getTakerVolumeTool,
} from '../src/tools/trading/marketData';

// 中文注释：打印数据样例（最多前3条与后1条），避免日志过大
function printSamples(title: string, points: any[]) {
  const head = points.slice(0, 3);
  const tail = points.length > 0 ? points[points.length - 1] : null;
  console.log(`\n[${title}] 数据样例（前3条）：`);
  console.log(JSON.stringify(head, null, 2));
  console.log(`[${title}] 最新一条：`);
  console.log(JSON.stringify(tail, null, 2));
}

async function testLongShortAccountRatio() {
  const name = 'getLongShortAccountRatio';
  if (!hasOkxCreds) return logSkip(name, '缺少 OKX API 凭证 (.env)');
  try {
    const res: any = await getLongShortAccountRatioTool.execute({ symbol: 'BTC', period: '5m', limit: 5 });
    assert(res && Array.isArray(res.points), '返回 points 必须为数组');
    if (res.points.length > 0) {
      const p = res.points[0];
      assert(typeof p.ts === 'number', 'points[0].ts 必须为数字时间戳');
      assert(typeof p.longRatio === 'number', 'points[0].longRatio 必须为数字');
      assert(typeof p.shortRatio === 'number', 'points[0].shortRatio 必须为数字');
      assert(typeof p.ratio === 'number', 'points[0].ratio 必须为数字');
    }
    logPass(name, { count: res.points.length });
    printSamples(name, res.points);
  } catch (e) {
    logFail(name, e);
    throw e;
  }
}

async function testLongShortPositionRatio() {
  const name = 'getLongShortPositionRatio';
  if (!hasOkxCreds) return logSkip(name, '缺少 OKX API 凭证 (.env)');
  try {
    const res: any = await getLongShortPositionRatioTool.execute({ symbol: 'BTC', period: '5m', limit: 5 });
    assert(res && Array.isArray(res.points), '返回 points 必须为数组');
    if (res.points.length > 0) {
      const p = res.points[0];
      assert(typeof p.ts === 'number', 'points[0].ts 必须为数字时间戳');
      assert(typeof p.longRatio === 'number', 'points[0].longRatio 必须为数字');
      assert(typeof p.shortRatio === 'number', 'points[0].shortRatio 必须为数字');
      assert(typeof p.ratio === 'number', 'points[0].ratio 必须为数字');
    }
    logPass(name, { count: res.points.length });
    printSamples(name, res.points);
  } catch (e) {
    logFail(name, e);
    throw e;
  }
}

async function testTakerVolume() {
  const name = 'getTakerVolume';
  if (!hasOkxCreds) return logSkip(name, '缺少 OKX API 凭证 (.env)');
  try {
  const res: any = await getTakerVolumeTool.execute({ symbol: 'BTC', instType: 'CONTRACTS', period: '5m' });
    assert(res && Array.isArray(res.points), '返回 points 必须为数组');
    if (res.points.length > 0) {
      const p = res.points[0];
      assert(typeof p.ts === 'number', 'points[0].ts 必须为数字时间戳');
      assert(typeof p.buyVol === 'number', 'points[0].buyVol 必须为数字');
      assert(typeof p.sellVol === 'number', 'points[0].sellVol 必须为数字');
      assert(typeof p.buySellRatio === 'number', 'points[0].buySellRatio 必须为数字');
    }
    assert(typeof res.latestBuySellRatio === 'number', 'latestBuySellRatio 必须为数字');
    logPass(name, { count: res.points.length, latestBuySellRatio: res.latestBuySellRatio });
    printSamples(name, res.points);
  } catch (e) {
    logFail(name, e);
    throw e;
  }
}

async function main() {
  console.log('— Rubik 工具单元测试开始 —');
  console.log('EXCHANGE =', process.env.EXCHANGE);
  if (!hasOkxCreds) {
    console.log('⚠️ 未检测到 OKX API 凭证，将跳过真实网络测试。请在 .env 配置 OKX_API_KEY/OKX_API_SECRET/OKX_API_PASSPHRASE。');
  }
  // 中文注释：顺序执行，避免触发速率限制
  await testLongShortAccountRatio();
  await new Promise(r => setTimeout(r, 300));
  await testLongShortPositionRatio();
  await new Promise(r => setTimeout(r, 300));
  await testTakerVolume();
  console.log('— Rubik 工具单元测试完成 —');
}

main().catch(err => {
  console.error('测试执行出错:', err);
  process.exit(1);
});
