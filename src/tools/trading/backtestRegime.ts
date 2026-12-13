/**
 * 简易回测：验证 Regime 过滤在近数据上的稳定性
 * 用法：ts-node src/tools/trading/backtestRegime.ts ETH BTC
 */
import { getRegimeTool, getMicrostructureTool } from "./marketData";
import { createClient } from "../../database/runtimeClient";
import { getChinaTimeISO } from "../../utils/timeUtils";

async function run(symbols: string[]) {
  console.log(`开始Regime简易验证：${symbols.join(", ")}`);
  const dbClient = createClient({ url: process.env.DATABASE_URL || "file:./.voltagent/trading.db" });
  for (const sym of symbols) {
    try {
      const res: any = await (getRegimeTool as any).execute({ symbol: sym as any });
      const micro: any = await (getMicrostructureTool as any).execute({ symbol: sym as any, depth: 20 });
      console.log(`[${sym}] regime=${String(res.regime)} score=${Number(res.score).toFixed(1)} ` +
        `ADX=${Number(res.adx14).toFixed(2)} BB=${(Number(res.bbWidthNorm)*100).toFixed(2)}% ` +
        `CI=${Number(res.choppiness14).toFixed(2)} ATR%=${(Number(res.atrPct14)*100).toFixed(2)}% ` +
        `IMB=${Number(micro.imbalance).toFixed(3)} SPREAD=${Number(micro.spread).toFixed(2)}`);

      // 写入 regime_signals 表，供灰度评估
      try {
        await dbClient.execute({
          sql: `INSERT INTO regime_signals 
                (symbol, timestamp, regime, score, adx_14, bb_width_norm, choppiness_14, atr_pct_14, imbalance, spread)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            sym,
            getChinaTimeISO(),
            String(res.regime),
            Number(res.score) || 0,
            Number(res.adx14) || 0,
            Number(res.bbWidthNorm) || 0,
            Number(res.choppiness14) || 0,
            Number(res.atrPct14) || 0,
            Number(micro.imbalance) || null,
            Number(micro.spread) || null,
          ],
        });
      } catch (e) {
        console.warn(`写入 regime_signals 失败:`, e);
      }
    } catch (e) {
      console.warn(`获取 ${sym} Regime 失败：`, e);
    }
  }
}

const args = process.argv.slice(2);
const symbols = args.length > 0 ? args : ["ETH", "BTC"];
run(symbols).then(()=>{
  console.log("回测完成");
});
