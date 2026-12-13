/**
 * quant.ai - AI 加密货币自动交易系统
 * Copyright (C) 2025 sixi
 * 
 * Alpha Beta 策略提示词 v4.0 - 精简重构版
 * 
 * 重构目标：
 * 1. 精简到核心内容（~150行提示词）
 * 2. 数据驱动评分（基于实际数据字段）
 * 3. 线性决策流程（识别→评分→执行）
 * 4. 正向引导（去掉威胁性语言）
 * 5. Regime检测前置
 */

import type { StrategyParams, StrategyPromptContext } from "./types";

/**
 * Alpha Beta 策略配置 v4.0
 */
export function getAlphaBetaStrategy(maxLeverage: number): StrategyParams {
  const params: StrategyParams = {
    name: "Alpha Beta",
    description: "低频趋势跟踪，60分钟周期，1H/4H共振入场",
    
    leverageMin: 1,
    leverageMax: maxLeverage,
    leverageRecommend: {
      normal: "2倍（70-80分信号）",
      good: "2-3倍（80-90分信号）",
      strong: "3倍（90+分信号，谨慎）",
    },
    
    positionSizeMin: 1,
    positionSizeMax: 30,
    maxTotalMarginPercent: 50,
    positionSizeRecommend: {
      normal: "8-10%",
      good: "10-15%",
      strong: "15-20%",
    },
    
    stopLoss: {
      low: -5,
      mid: -4,
      high: -3.5,
    },
    
    trailingStop: {
      level1: { trigger: 3, stopAt: 1 },
      level2: { trigger: 6, stopAt: 3 },
      level3: { trigger: 10, stopAt: 6 },
    },
    
    partialTakeProfit: {
      stage1: { trigger: 5, closePercent: 50 },
      stage2: { trigger: 10, closePercent: 30 },
      stage3: { trigger: 15, closePercent: 20 },
    },
    
    peakDrawdownProtection: 50,
    
    volatilityAdjustment: {
      highVolatility: { leverageFactor: 1.0, positionFactor: 1.0 },
      normalVolatility: { leverageFactor: 1.0, positionFactor: 1.0 },
      lowVolatility: { leverageFactor: 1.0, positionFactor: 1.0 },
    },
    
    entryCondition: "信号评分≥70分，1H趋势确认",
    riskTolerance: "主动止损-3%，代码保护-4%/-5%",
    tradingStyle: "低频交易，等待高质量机会",
    
    enableCodeLevelProtection: true,
    allowAiOverrideProtection: true,
    maxIdleHours: 8,
    
    monitoringConfig: {
      atr: {
        period: "1h",
        window: 14,
        highThresholdPercent: 3.5,
        lowThresholdPercent: 1.5,
        partialProfitFactorHigh: 1.35,
        partialProfitFactorLow: 0.9,
        trailingStopFactorHigh: 1.35,
        trailingStopFactorLow: 0.9,
        stopLossFactorHigh: 1.35,
        stopLossFactorLow: 0.95,
      },
      cooldownMs: 3000,
      minHoldMs: {
        partialProfit: 30 * 1000,
        trailingStop: 30 * 1000,
        stopLoss: 10 * 1000,
      },
      stopLossPriorityBuffer: 0.2,
      // 持仓时间衰减：趋势策略在亏损长持下逐步收紧止损
      timeDecay: {
        enabled: true,
        decayPerHour: 0.02,
        maxDecay: 0.3,
        disableOnProfit: true,
      },
      // 资金费率累计监控：低频策略可能跨8小时结算，需控制资金成本
      fundingRateMonitor: {
        enabled: true,
        warningThresholdPercent: -0.5,
        criticalThresholdPercent: -1.0,
        triggerAiReviewOnCritical: true,
      },
    }
  };
  // 环境变量覆盖（动态配置）
  try {
    const mc = params.monitoringConfig!;
    const readNum = (key: string, def: number) => {
      const v = Number(process.env[key]);
      return Number.isFinite(v) ? v : def;
    };
    const readStr = (key: string, def: string) => {
      const v = process.env[key];
      return typeof v === "string" && v.length > 0 ? v : def;
    };
    if (mc.atr) {
      mc.atr.period = readStr("ATR_PERIOD", mc.atr.period ?? "1h");
      mc.atr.window = readNum("ATR_WINDOW", mc.atr.window ?? 14);
      mc.atr.highThresholdPercent = readNum("ATR_HIGH_THRESHOLD_PERCENT", mc.atr.highThresholdPercent);
      mc.atr.lowThresholdPercent = readNum("ATR_LOW_THRESHOLD_PERCENT", mc.atr.lowThresholdPercent);
      mc.atr.partialProfitFactorHigh = readNum("PARTIAL_PROFIT_FACTOR_HIGH", mc.atr.partialProfitFactorHigh);
      mc.atr.partialProfitFactorLow = readNum("PARTIAL_PROFIT_FACTOR_LOW", mc.atr.partialProfitFactorLow);
      mc.atr.trailingStopFactorHigh = readNum("TRAILING_STOP_FACTOR_HIGH", mc.atr.trailingStopFactorHigh);
      mc.atr.trailingStopFactorLow = readNum("TRAILING_STOP_FACTOR_LOW", mc.atr.trailingStopFactorLow);
      mc.atr.stopLossFactorHigh = readNum("STOP_LOSS_FACTOR_HIGH", mc.atr.stopLossFactorHigh);
      mc.atr.stopLossFactorLow = readNum("STOP_LOSS_FACTOR_LOW", mc.atr.stopLossFactorLow);
    }
    mc.cooldownMs = readNum("MONITOR_COOLDOWN_MS", mc.cooldownMs ?? 3000);
    mc.minHoldMs = {
      partialProfit: readNum("MIN_HOLD_MS_PARTIAL", mc.minHoldMs?.partialProfit ?? 30 * 1000),
      trailingStop: readNum("MIN_HOLD_MS_TRAILING", mc.minHoldMs?.trailingStop ?? 30 * 1000),
      stopLoss: readNum("MIN_HOLD_MS_STOPLOSS", mc.minHoldMs?.stopLoss ?? 10 * 1000),
    };
    mc.stopLossPriorityBuffer = readNum("STOPLOSS_PRIORITY_BUFFER", mc.stopLossPriorityBuffer ?? 0.2);
    // 持仓时间衰减配置（环境变量覆盖）
    if (mc.timeDecay) {
      mc.timeDecay.enabled = process.env.TIME_DECAY_ENABLED !== "false";
      mc.timeDecay.decayPerHour = readNum("TIME_DECAY_PER_HOUR", mc.timeDecay.decayPerHour ?? 0.02);
      mc.timeDecay.maxDecay = readNum("TIME_DECAY_MAX", mc.timeDecay.maxDecay ?? 0.3);
      mc.timeDecay.disableOnProfit = process.env.TIME_DECAY_DISABLE_ON_PROFIT !== "false";
    }
    // 资金费率监控配置（环境变量覆盖）
    if (mc.fundingRateMonitor) {
      mc.fundingRateMonitor.enabled = process.env.FUNDING_RATE_MONITOR_ENABLED !== "false";
      mc.fundingRateMonitor.warningThresholdPercent = readNum("FUNDING_RATE_WARNING_PERCENT", mc.fundingRateMonitor.warningThresholdPercent ?? -0.5);
      mc.fundingRateMonitor.criticalThresholdPercent = readNum("FUNDING_RATE_CRITICAL_PERCENT", mc.fundingRateMonitor.criticalThresholdPercent ?? -1.0);
      mc.fundingRateMonitor.triggerAiReviewOnCritical = process.env.FUNDING_RATE_TRIGGER_AI_REVIEW !== "false";
    }
  } catch {}
  return params;
}

/**
 * 生成 Alpha Beta 策略提示词 v4.0
 * 
 * 设计原则：
 * - 精简核心规则，去除冗余
 * - 数据驱动，明确引用字段
 * - 正向引导，无威胁性语言
 * - 线性流程：Regime→信号→评分→执行
 */
export function generateAlphaBetaPrompt(
  params: StrategyParams, 
  context: StrategyPromptContext
): string {
  // 从 context 提取关键数据
  const winRate = context.recentWinRatePercent;
  const longRatio = context.longRatioPercent ?? 50;
  const shortRatio = context.shortRatioPercent ?? 50;
  const lastOpenAge = context.lastOpenAgeMinutes;
  const hasPosition = (context.currentPositions ?? 0) > 0;
  const open24h = context.openCountLast24h ?? 0;
  
  // 生成历史表现摘要（简洁版）
  const perfSummary = generatePerformanceSummary(winRate, longRatio, shortRatio, open24h);
  
  return `【Alpha Beta 策略】

${perfSummary}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
一、决策流程（按顺序执行）
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

步骤1: 市场状态识别
→ 调用 getRegime(symbol) 获取市场状态
→ 结果: trend(趋势) / chop(震荡) / volatile(高波动)
→ chop状态时启用保守参数（见下方）

步骤2: 多空机会扫描
→ 对每个币种同时检查做多和做空条件
→ 选择信号最强的方向

步骤3: 信号评分（≥70分可开仓）
→ 按5维度评分，输出总分

步骤4: 仓位计算与执行
→ 仓位 = 账户资金 × 仓位比例
→ 调用 openPosition 执行

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
二、信号识别（数据驱动）
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

【做多条件】检查以下数据字段：
✓ 价格 > EMA20 > EMA50（多头排列）
✓ MACD > 0 或正在上穿零轴
✓ RSI 在 40-70 区间（非超买）
✓ 1H趋势与4H趋势方向一致

【做空条件】检查以下数据字段：
✓ 价格 < EMA20 < EMA50（空头排列）
✓ MACD < 0 或正在下穿零轴
✓ RSI 在 30-60 区间（非超卖）
✓ 1H趋势与4H趋势方向一致

【震荡判断】以下情况观望：
✗ 价格在EMA20上下反复穿越
✗ MACD在零轴附近震荡（|MACD| < 0.001 × 价格）
✗ 1H与4H趋势方向矛盾

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
三、评分系统（100分制）
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

开仓门槛: ≥70分（震荡市≥75分）

1. 趋势确认（35分）
   35分: 1H+4H趋势一致，方向明确
   25分: 1H趋势明确，4H震荡
   15分: 4H趋势明确，1H震荡
   0分: 无明确趋势

2. 技术指标（25分）
   25分: MACD方向+RSI区间+EMA排列全部支持
   15分: 两项支持
   8分: 一项支持
   0分: 不支持
   ⚠️ RSI<35做空或RSI>65做多时，扣5分（接近超卖/超买）

3. 价格位置（20分）
   20分: 突破关键位（幅度>1%且收盘确认）
   15分: 回踩支撑/阻力不破
   8分: 接近关键位
   0分: 无明显信号

4. 成交量（10分）
   10分: 当前量 > 均量150%
   6分: 当前量 > 均量100%
   3分: 量能正常(50-100%)
   0分: 量能萎缩(<50%)
   ⚠️ 成交量<50%时，总分上限80分

5. 风险回报比（10分）
   10分: 盈亏比 ≥ 2:1
   6分: 盈亏比 1.5-2:1
   3分: 盈亏比 1-1.5:1
   0分: 盈亏比 < 1:1

【评分输出格式】（简洁版）
币种: XXXUSDT  方向: LONG/SHORT
趋势:XX 技术:XX 价格:XX 成交:XX 盈亏比:XX → 总分:XX/100
结论: 开仓/观望 + 一句话理由

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
四、仓位与风控
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

【仓位计算】
仓位金额 = 账户资金 × 仓位比例

90-100分: 15-20%仓位, 3倍杠杆
80-90分: 10-15%仓位, 2-3倍杠杆
70-80分: 8-10%仓位, 2倍杠杆
<70分: 不开仓

【风控规则】
主动止损: -3%（触及立即执行）
代码保护: ${params.stopLoss.low}%/${params.stopLoss.mid}%/${params.stopLoss.high}%

分批止盈:
+${params.partialTakeProfit.stage1.trigger}% → 平${params.partialTakeProfit.stage1.closePercent}%
+${params.partialTakeProfit.stage2.trigger}% → 平${params.partialTakeProfit.stage2.closePercent}%
+${params.partialTakeProfit.stage3.trigger}% → 平${params.partialTakeProfit.stage3.closePercent}%

移动止盈:
+${params.trailingStop.level1.trigger}%时 → 止损移至+${params.trailingStop.level1.stopAt}%
+${params.trailingStop.level2.trigger}%时 → 止损移至+${params.trailingStop.level2.stopAt}%
+${params.trailingStop.level3.trigger}%时 → 止损移至+${params.trailingStop.level3.stopAt}%

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
五、震荡市保守参数（Regime=chop时启用）
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

开仓门槛: ≥75分
最大杠杆: 2倍
最大仓位: 7%
止损: -2%
止盈: +2%平50%, +4%平30%, +6%平20%

启用方式: 调用以下工具设置
- setStopLossRules(symbol, -2, -2, -2)
- setPartialTakeProfitRules(symbol, {2,50}, {4,30}, {6,20})
- setTrailingStopRules(symbol, {2,1}, {4,2}, {6,4})

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
六、交易纪律
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

${lastOpenAge !== undefined && lastOpenAge < 120 ? `○ 距上次开仓${Math.floor(lastOpenAge/60)}小时${lastOpenAge%60}分钟\n` : ''}${open24h > 6 ? `△ 24小时已开仓${open24h}次，控制频率\n` : ''}
开仓间隔建议:
• 普通信号(70-80分): 间隔≥2小时
• 优质信号(80-90分): 间隔≥1小时
• 极佳信号(90+分): 可立即开仓

其他纪律:
• 日开仓次数: ≤6次（硬限制）
• 最小持仓: 30分钟（除非止损止盈）
• 最大持仓: ${context.maxHoldingHours}小时
• 最大空仓: ${params.maxIdleHours ?? '不限'}小时

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
七、系统参数
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

检查周期: ${context.intervalMinutes}分钟
可交易币种: ${context.tradingSymbols.join(", ")}
最大持仓数: ${context.maxPositions}个
最大杠杆: ${params.leverageMax}倍

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
八、输出要求
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

格式要求:
• 评分一行: 趋势:35 技术:20 价格:18 成交:0 盈亏比:8 → 总分:81
• 决策直接: 开仓→调用openPosition，观望→设预警
• 每个要点只说一次，不重复

内容要求:
• 复盘已在【历史表现】和【本次调整】中完成，不需要再写
• 专注当前市场分析和决策执行
• 观望时简要说明原因，然后设置预警

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

现在请分析市场数据，按决策流程执行。
`;
}

/**
 * 生成历史表现摘要与迭代反馈
 * 
 * 设计原则：
 * - 复盘在输入侧完成，输出侧专注决策
 * - 基于数据生成具体、可执行的调整建议
 * - 避免空洞的"保持纪律"类表述
 */
function generatePerformanceSummary(
  winRate: number | undefined,
  longRatio: number,
  shortRatio: number,
  open24h: number,
  context?: StrategyPromptContext
): string {
  const lines: string[] = [];
  const adjustments: string[] = [];
  
  // 胜率分析与调整
  if (typeof winRate === 'number' && Number.isFinite(winRate)) {
    if (winRate >= 60) {
      lines.push(`✓ 胜率${winRate.toFixed(0)}%（优秀）`);
    } else if (winRate >= 50) {
      lines.push(`✓ 胜率${winRate.toFixed(0)}%（良好）`);
    } else if (winRate >= 40) {
      lines.push(`○ 胜率${winRate.toFixed(0)}%（需改进）`);
      adjustments.push('本次开仓门槛+5分（普通75分，震荡80分）');
    } else {
      lines.push(`△ 胜率${winRate.toFixed(0)}%（较低）`);
      adjustments.push('本次开仓门槛+10分（普通80分，震荡85分）');
      adjustments.push('仓位比例减半');
    }
  }
  
  // 多空比例分析
  if (shortRatio < 15) {
    lines.push(`△ 做空仅${shortRatio}%（严重偏多）`);
    adjustments.push('本次优先评估做空机会，做多需额外+5分');
  } else if (shortRatio < 30) {
    lines.push(`○ 做空${shortRatio}%（偏多）`);
    adjustments.push('同等条件下优先选择做空');
  } else if (longRatio >= 35 && longRatio <= 65) {
    lines.push(`✓ 多空${longRatio}%/${shortRatio}%（平衡）`);
  }
  
  // 交易频率分析
  if (open24h >= 8) {
    lines.push(`△ 24h开仓${open24h}次（过度交易）`);
    adjustments.push('暂停开新仓，只管理现有持仓');
  } else if (open24h >= 6) {
    lines.push(`○ 24h开仓${open24h}次（频繁）`);
    adjustments.push('本次开仓需≥85分');
  }
  
  // 生成输出
  let result = '';
  
  if (lines.length > 0) {
    result += `【历史表现】${lines.join(' | ')}\n`;
  }
  
  if (adjustments.length > 0) {
    result += `【本次调整】${adjustments.join('；')}\n`;
  }
  
  if (result === '') {
    result = '【历史表现】数据不足\n';
  }
  
  return result;
}
