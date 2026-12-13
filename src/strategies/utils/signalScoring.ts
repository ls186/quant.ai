/**
 * 信号评分助手（纯函数）
 * 中文注释：提供统一的多维评分，供各策略评估开仓质量，降低重复与主观性。
 */

export interface TrendScoreInput {
  emaAligned: boolean;           // 价格与EMA20/EMA50排列是否支持方向
  macdSupportCount: number;      // MACD支持项数量（0-3：柱体方向/零轴穿越/多周期一致）
  rsiValue: number;              // RSI值（0-100）
  rsiDirectionOK: boolean;       // RSI方向是否支持（做多>50/做空<50 等）
  breakoutStrengthPercent: number; // 突破幅度（%），收盘确认优先
  volumeRatio: number;           // 当前量/均量（1.0=均量，1.5=150%）
  riskReward: number;            // 盈亏比（2.0=2:1）
}

export interface TrendScoreOutput {
  trend: number;     // 趋势确认（0-35）
  tech: number;      // 技术指标（0-25）
  price: number;     // 价格位置（0-20）
  volume: number;    // 量能（0-10）
  rr: number;        // 风险回报（0-10）
  total: number;     // 总分（0-100）
}

/**
 * 计算趋势评分（与 Alpha Beta 定义一致）
 */
export function calcTrendScore(i: TrendScoreInput): TrendScoreOutput {
  // 趋势确认（EMA 排列 + RSI 方向）
  let trend = 0;
  if (i.emaAligned && i.rsiDirectionOK) {
    trend = 25;
  } else if (i.emaAligned || i.rsiDirectionOK) {
    trend = 15;
  }

  // 技术指标（MACD/RSI/EMA 支持项）
  let tech = 0;
  const macdScore = Math.max(0, Math.min(3, i.macdSupportCount));
  tech = macdScore >= 3 ? 25 : macdScore === 2 ? 15 : macdScore === 1 ? 8 : 0;
  // RSI 极端扣分（接近超买/超卖）
  if (i.rsiValue < 35 || i.rsiValue > 65) {
    tech = Math.max(0, tech - 5);
  }

  // 价格位置（突破/回踩）
  let price = 0;
  if (i.breakoutStrengthPercent >= 1) price = 20;
  else if (i.breakoutStrengthPercent >= 0.5) price = 15;
  else if (i.breakoutStrengthPercent >= 0.2) price = 8;

  // 成交量
  let volume = 0;
  if (i.volumeRatio >= 1.5) volume = 10;
  else if (i.volumeRatio >= 1.0) volume = 6;
  else if (i.volumeRatio >= 0.5) volume = 3;

  // 风险回报
  let rr = 0;
  if (i.riskReward >= 2.0) rr = 10;
  else if (i.riskReward >= 1.5) rr = 6;
  else if (i.riskReward >= 1.0) rr = 3;

  const total = trend + tech + price + volume + rr;
  return { trend, tech, price, volume, rr, total };
}

