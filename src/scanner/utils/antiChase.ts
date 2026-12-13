import type { SignalCandidate } from '../types';
import { readIndicator } from './indicatorContract';
export type AntiChaseGrade = 'S' | 'A' | 'B' | 'C';
export interface AntiChaseSettings { mode: string; spikePct: number; volMult: number; emaDeviationPct: number; consecutiveMovePct: number }
/** Shared live/backtest policy. Keep historical reason-count grading, including legacy monitor semantics.
 * block is the configured alias of skip; both prohibit an entry with >= 2 reasons.
 */
export function evaluateAntiChase(candidate: SignalCandidate, finalGrade: AntiChaseGrade,
  side: 'long' | 'short' | undefined, settings: AntiChaseSettings) {
  const {mode, spikePct, volMult, emaDeviationPct, consecutiveMovePct} = settings;
  const reasons: string[] = []; let blocked = false; let outGrade = finalGrade;
      const m = candidate.marketData as any;
      const pc5 = Number(m?.priceChange5m ?? m?.priceChange15m ?? 0);
      const pc15 = Number(m?.priceChange15m ?? 0);
      const pc1h = Number(m?.priceChange1h ?? 0);
      const currentPrice = Number(m?.price ?? 0);
      const ema20Input = readIndicator(m || {}, ['ema20', 'ema_20']);
      const ema20 = ema20Input.value ?? NaN;
      const ema50 = Number(m?.ema50 ?? m?.ema_50 ?? 0);
      const macd = Number(m?.macd ?? 0);
      const rsi14Input = readIndicator(m || {}, ['rsi', 'rsi14', 'rsi_14']);
      const rsi14 = rsi14Input.value ?? NaN;
      const volNow = Number(m?.volume5m ?? m?.volume15m ?? 0);
      const volAvg = Number(m?.volumeAvg5m ?? m?.volumeAvg1h ?? 1);
      const volRatio = volAvg > 0 ? volNow / volAvg : 1;

      const rsiMeta = candidate.filterResults.find(r => r.filterId === 'rsi_extreme');
      const rsiZone = String(rsiMeta?.metadata?.zone || '').toLowerCase();
      const ob = candidate.filterResults.find(r => r.filterId === 'orderbook_imbalance');
      const signalSide = side;
      const bb = candidate.filterResults.find(r => r.filterId === 'bollinger_squeeze_breakout');
      const bbExp = Number(bb?.metadata?.expansionPct ?? 0);
      const macdMeta = candidate.filterResults.find(r => r.filterId === 'macd_cross');
      const macdCrossType = String(macdMeta?.metadata?.crossType || '');

      const longish = signalSide === 'long';
      const shortish = signalSide === 'short';

      // 1. 短期价格涨跌幅 + 量比异常（原有规则）
      const spike = Math.abs(pc5) >= spikePct;
      const volSpike = volRatio >= volMult;
      if (spike && volSpike) {
        reasons.push(`price_spike:${pc5.toFixed(2)}%`, `vol_ratio:${volRatio.toFixed(2)}x`);
      }

      // 2. RSI极端值与方向矛盾（原有规则）
      if ((rsiZone.includes('overbought') && longish) || (rsiZone.includes('oversold') && shortish)) {
        reasons.push(`rsi_extreme:${rsiZone}`);
      }

      // 3. 布林带高度扩张（原有规则）
      if (bbExp >= 30 && (longish || shortish)) {
        reasons.push(`bb_expansion:${bbExp.toFixed(2)}%`);
      }

      // 4. [新增] 多时间窗口连续运动检测
      // 中文注释：如果5m、15m、1h都在同向大幅运动，说明趋势已经走了很远，追入风险高
      const allSameDirection = (pc5 > 0 && pc15 > 0 && pc1h > 0) || (pc5 < 0 && pc15 < 0 && pc1h < 0);
      const totalMove = Math.abs(pc1h);
      if (allSameDirection && totalMove >= consecutiveMovePct) {
        // 做多时价格已连续上涨，做空时价格已连续下跌
        if ((longish && pc1h > 0) || (shortish && pc1h < 0)) {
          reasons.push(`consecutive_move:1h${pc1h > 0 ? '+' : ''}${pc1h.toFixed(2)}%`);
        }
      }

      // 5. [新增] 当前价格相对EMA偏离检测
      // 中文注释：价格远离均线时追入，容易被回调止损
      if (ema20 > 0 && currentPrice > 0) {
        const emaDeviation = ((currentPrice - ema20) / ema20) * 100;
        // 做多但价格已远高于EMA20，或做空但价格已远低于EMA20
        if ((longish && emaDeviation >= emaDeviationPct) || (shortish && emaDeviation <= -emaDeviationPct)) {
          reasons.push(`ema_deviation:${emaDeviation > 0 ? '+' : ''}${emaDeviation.toFixed(2)}%`);
        }
      }

      // 6. [新增] RSI极值硬门槛（不依赖rsi_extreme过滤器）
      // 中文注释：RSI > 80追多或RSI < 20追空，风险极高
      if (longish && rsi14 >= 80) {
        reasons.push(`rsi14_overbought:${rsi14.toFixed(1)}`);
      }
      if (shortish && rsi14 <= 20) {
        reasons.push(`rsi14_oversold:${rsi14.toFixed(1)}`);
      }

      // 7. [新增] MACD动能衰减与方向背离
      // 中文注释：做多但MACD为负且在下降，或做空但MACD为正且在上升
      const macdPrev = Number(macdMeta?.metadata?.previousMacd ?? macd);
      const macdTrend = macd - macdPrev; // 正=上升，负=下降
      if (longish && macd < 0 && macdTrend < 0) {
        reasons.push(`macd_bearish:${macd.toFixed(4)}`);
      }
      if (shortish && macd > 0 && macdTrend > 0) {
        reasons.push(`macd_bullish:${macd.toFixed(4)}`);
      }

      // 8. [新增] 短期价格反向运动风险
      // 中文注释：5分钟涨但15分钟跌（或反之），市场方向不明确
      if (Math.abs(pc5) >= 0.5 && Math.abs(pc15) >= 0.5) {
        const dirMismatch = (pc5 > 0 && pc15 < 0) || (pc5 < 0 && pc15 > 0);
        if (dirMismatch) {
          reasons.push(`price_reversal:5m${pc5 > 0 ? '+' : ''}${pc5.toFixed(2)}%_vs_15m${pc15 > 0 ? '+' : ''}${pc15.toFixed(2)}%`);
        }
      }

      // 计算触发等级
      const triggers = reasons.length;

      // 中文注释：根据触发数量决定处理方式
      // 1个触发：记录警告但不降级
      // 2个触发：降一级
      // 3+个触发：降两级或阻止
      if (triggers >= 3) {
        if (mode === 'skip' || mode === 'block') {
          blocked = true;
        } else {
          // 降两级
          outGrade = outGrade === 'S' ? 'B' : outGrade === 'A' ? 'C' : 'C';
        }
      } else if (triggers >= 2) {
        if (mode === 'skip' || mode === 'block') {
          blocked = true;
        } else {
          // 降一级
          outGrade = outGrade === 'S' ? 'A' : outGrade === 'A' ? 'B' : outGrade === 'B' ? 'C' : 'C';
        }
      }


  for (const [name, input] of [['rsi14', rsi14Input], ['ema20', ema20Input]] as const) {
    if (input.status === 'conflict' || input.status === 'invalid') {
      blocked = true;
      reasons.push(`indicator_contract:${name}:${input.status}`);
    }
  }
  return { finalGrade: outGrade, blocked, reasons,
    indicatorValidity: { rsi14: rsi14Input.status, ema20: ema20Input.status } };
}
