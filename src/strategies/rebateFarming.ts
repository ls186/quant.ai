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

import type { StrategyParams, StrategyPromptContext } from "./types";
import { buildScoringChunk } from "./utils/scoringChunks";

/**
 * 返佣套利策略配置（超短线高频策略）
 * 
 * 策略特点：
 * - 风险等级：中等风险
 * - 时间框架：只看1m和3m线（超短线）
 * - 杠杆范围：40%-60% 最大杠杆（如最大25倍，则使用10-15倍）
 * - 仓位大小：15-22%
 * - 适用人群：拥有高额手续费返佣的用户
 * - 目标月回报：15-25%（主要来自高频交易累积+手续费返佣）
 * - 交易频率：5分钟执行周期，超高频交易
 * - 空仓管理：允许短暂空仓，但不能连续2个周期空仓
 * 
 * 核心策略：
 * - 超短线交易：只看1m和3m线，忽略长周期
 * - 超高频交易：5分钟执行周期，持仓10-60分钟，单日30-80笔
 * - 微利即走：只要盈利覆盖手续费（0.5-0.8%）立即平仓
 * - 快速止盈：盈利>1%时，快速锁定利润
 * - 快速换仓：持仓>2个周期（10分钟）且盈利1>%没有到移动止盈范围，立即平仓换仓
 * - 快速试错：1m和3m同向即可开仓，依赖代码级止损保护
 * - 空仓限制：允许短暂空仓（1个周期），但连续空仓2个周期时必须开仓
 * - 风控方式：代码级自动止损止盈（enableCodeLevelProtection = true）
 * - 返佣收益：通过超高频交易累积手续费返佣
 * 
 * 策略原理：
 * - 手续费：开仓+平仓约0.1%（含Maker/Taker），考虑杠杆后实际成本约0.2-0.3%
 * - 返佣率：假设50-80%手续费返佣
 * - 盈利模式：每笔小盈利0.5-1% + 手续费返佣 = 双重收益
 * - 频率优势：单日30-80笔交易，累积收益可观
 * 
 * @param maxLeverage - 系统允许的最大杠杆倍数（从配置文件读取）
 * @returns 返佣套利策略的完整参数配置
 */
export function getRebateFarmingStrategy(maxLeverage: number): StrategyParams {
  // 计算返佣套利策略的杠杆范围：使用 40%-60% 的最大杠杆
  // 例如：系统最大杠杆25倍时，计算出10-15倍的杠杆范围
  // 不用太高杠杆，避免快速止损；也不用太低，需要一定盈利空间
  const rebateLevMin = Math.max(5, Math.ceil(maxLeverage * 0.4));   // 最小杠杆：40%最大杠杆，至少5倍
  const rebateLevMax = Math.max(8, Math.ceil(maxLeverage * 0.6));  // 最大杠杆：60%最大杠杆，至少8倍
  
  // 推荐杠杆：中间偏上（适合快速进出）
  const rebateLevGood = Math.max(6, Math.ceil(maxLeverage * 0.5));  // 50%
  
  return {
    // ==================== 策略基本信息 ====================
    name: "返佣套利",  // 策略名称（中文）
    description: "超短线高胜率策略，避免追涨杀跌，只看1m和3m线，6个入场条件全满足，RSI过滤避免超买超卖，持仓>10分钟且盈利<1%立即换仓",  // 策略描述
    
    // ==================== 杠杆配置 ====================
    // 杠杆范围：使用 40%-60% 最大杠杆（如系统最大25倍，则使用10-15倍）
    leverageMin: rebateLevMin,  // 最小杠杆倍数
    leverageMax: rebateLevMax,  // 最大杠杆倍数
    leverageRecommend: {
      normal: `${rebateLevMin}倍`,  // 普通信号：使用最小杠杆（谨慎入场）
      good: `${rebateLevGood}倍`,   // 良好信号：使用中等杠杆（标准配置）
      strong: `${rebateLevMax}倍`,  // 强信号：使用最大杠杆（把握机会）
    },
    
    // ==================== 仓位配置 ====================
    // 仓位范围：15-22%（中小仓位，快进快出，频繁交易）
    positionSizeMin: 15,  // 最小仓位：15%（普通信号）
    positionSizeMax: 22,  // 最大仓位：22%（强信号）
    positionSizeRecommend: {
      normal: "15-17%",   // 普通信号：小仓位，快速试探
      good: "17-20%",     // 良好信号：中等仓位，正常执行
      strong: "20-22%",   // 强信号：较大仓位，短期进攻
    },
    
    // ==================== 代码级止损配置 ====================
    // 根据杠杆倍数分级止损（代码自动执行，AI不需要管）
    // 返佣策略：快速止损，不恋战
    stopLoss: {
      low: -2.5,   // 低杠杆时：亏损1.8%止损（如使用5-8倍杠杆）
      mid: -2,   // 中杠杆时：亏损1.5%止损（如使用9-12倍杠杆）
      high: -1.8,  // 高杠杆时：亏损1.2%止损（如使用13倍以上杠杆）
    },
    
    // ==================== 代码级移动止盈配置 ====================
    // 盈利后移动止损线保护利润（代码自动执行，AI不需要管）
    trailingStop: {
      // 返佣套利策略：极快速锁利（微利即走，不贪心）
      // 第一档触发点极低，只要覆盖手续费+微利就走
      level1: { trigger: 1, stopAt: 0.8 },   // 盈利达到 +0.8% 时，止损线移至 +0.3%（保护0.5%空间）
      level2: { trigger: 2, stopAt: 1 },     // 盈利达到 +2% 时，止损线移至 +0.8%（保护1.2%空间）
      level3: { trigger: 4, stopAt: 2 },       // 盈利达到 +4% 时，止损线移至 +2%（保护2%空间，极少触发）
    },
    
    // ==================== 代码级分批止盈配置 ====================
    // 逐步锁定利润（代码自动执行，AI不需要管）
    partialTakeProfit: {
      // 返佣套利策略：快速全部止盈，不分批（高频交易模式）
      // 第一档就大部分平仓，保留少量追求更高收益（累计目标百分比语义）
      stage1: { trigger: 1, closePercent: 30 },    // +1%时累计平到30%
      stage2: { trigger: 3, closePercent: 100 },   // +3%时累计平到100%
      stage3: { trigger: 5, closePercent: 100 },   // +5%兜底，确保全部清仓（极少触发）
    },
    
    // ==================== 峰值回撤保护 ====================
    // 盈利从峰值回撤15%时，AI强烈建议平仓（快速保护微利）
    // 例如：峰值+2%，回撤到-13%时（回撤15个百分点），触发保护
    peakDrawdownProtection: 15,
    
    // ==================== 波动率调整 ====================
    // 根据市场波动自动调整杠杆和仓位
    volatilityAdjustment: {
      highVolatility: { 
        leverageFactor: 0.7,   // 高波动时，杠杆降低30%（如12倍→8.4倍）
        positionFactor: 0.75   // 高波动时，仓位降低25%（如20%→15%）
      },
      normalVolatility: { 
        leverageFactor: 1.0,   // 正常波动时，杠杆不调整
        positionFactor: 1.0    // 正常波动时，仓位不调整
      },
      lowVolatility: { 
        leverageFactor: 1.1,   // 低波动时，杠杆提高10%（如12倍→13.2倍）
        positionFactor: 1.05   // 低波动时，仓位提高5%（如20%→21%）
      },
    },
    
    // ==================== 策略规则描述 ====================
    entryCondition: "【优化超短线】只看1m和3m线，6个条件全满足才入场：趋势同向+RSI健康区间+MACD确认+价格结构+回调企稳+成交量，禁止追涨杀跌",
    riskTolerance: "单笔交易风险控制在15-22%之间，快速止损，不恋战，宁缺毋滥",
    tradingStyle: "超短线高胜率策略，避免追涨杀跌，等待回调入场，5分钟执行周期，持仓10-60分钟，快速止盈，适当频率累积收益",
    
    // ==================== 代码级保护配置 ====================
    // 启用代码级保护：系统每10秒自动检查止损和移动止盈
    // AI只需要负责开仓，平仓由代码自动执行
    enableCodeLevelProtection: true,

    // ==================== 监控配置 ====================
    monitoringConfig: {
      atr: {
        period: "1h",
        window: 14,
        highThresholdPercent: 5,
        lowThresholdPercent: 2,
        partialProfitFactorHigh: 1.2,
        partialProfitFactorLow: 0.95,
        trailingStopFactorHigh: 1.2,
        trailingStopFactorLow: 0.95,
        stopLossFactorHigh: 1.15,
        stopLossFactorLow: 0.95,
      },
      cooldownMs: 2000,
      minHoldMs: {
        partialProfit: 20 * 1000,
        trailingStop: 20 * 1000,
        stopLoss: 5 * 1000,
      },
      stopLossPriorityBuffer: 0.15,
      // 持仓时间衰减：返佣策略持仓时间短，衰减更快
      timeDecay: {
        enabled: true,
        decayPerHour: 0.05,    // 每小时收紧5%（比波段更激进）
        maxDecay: 0.25,        // 最多收紧25%
        disableOnProfit: true, // 盈利时不衰减
      },
      // 资金费率监控：返佣策略持仓短，阈值可放宽
      fundingRateMonitor: {
        enabled: true,
        warningThresholdPercent: -0.3,   // 累计支付0.3%时警告
        criticalThresholdPercent: -0.6,  // 累计支付0.6%时严重警告
        triggerAiReviewOnCritical: false, // 返佣策略不触发AI复盘（持仓短）
      },
    },

    // ==================== 金字塔加仓配置 ====================
    // 返佣策略：禁用加仓（超短线高频策略不适合金字塔加仓）
    pyramidConfig: {
      max_layers: 0,                    // 禁用加仓（超短线不加仓）
      base_add_qty_pct_equity: 0,
      decay: 0,
      min_upl_pct: 999,                 // 设置超高门槛，实际不会触发
      trend_score_threshold: 1.0,       // 设置不可能达到的分数
      min_atr_units: 10,                // 设置极大间距
      max_position_usdt_pct: 0.1,
      profit_risk_share: 0,
      enableBreakevenAfterAdd: false,   // 不启用保本线
    },

    // ==================== 主动减仓配置 ====================
    // 返佣策略：快速减仓，不恋战
    dynamicReduceConfig: {
      threshold: 0.5,                   // 趋势分数低于0.5触发减仓
      base_reduce_pct: 50,              // 基础减仓50%（快速离场）
      min_reduce: 30,                   // 最小减仓30%
      max_reduce: 100,                  // 最大减仓100%（全平）
      cooldown_minutes: 5,              // 减仓冷却5分钟（超短线策略）
    },
  };
}

/**
 * 生成返佣套利策略特有的提示词
 * 
 * 根据策略参数和运行上下文，生成传递给AI的策略提示词。
 * AI会根据这些提示词来指导交易决策。
 * 
 * @param params - 策略参数配置（从 getRebateFarmingStrategy 获得）
 * @param context - 运行时上下文（包含执行周期、持仓数量等）
 * @returns 返佣套利策略专属的AI提示词
 */
export function generateRebateFarmingPrompt(params: StrategyParams, context: StrategyPromptContext): string {
  return `
返佣策略：检查扣除手续费、滑点和资金成本后的预期净结果，仅计入可核实返佣。
预估扣费后盈亏比至少 1.5:1，最多 ${context.maxPositions} 个持仓。
本轮间隔 ${context.intervalMinutes} 分钟。空仓超时只触发机会复核，仍须满足全部六项条件。
策略入场条件：${params.entryCondition}

做多：
1. **趋势确认（1m和3m）**：
   - 1m和3m的EMA均线都向上
   - 价格在1m和3m的EMA均线上方
   
2. **避免超买区域**：
   - 1m的RSI < 75（避免超买）
   - 3m的RSI在50-75之间（健康上涨区间）
   - **关键**：不在RSI > 75的超买区开多，等回调后再进
   
3. **动量确认**：
   - 1m的MACD柱状图为红色（正值）
   - 3m的MACD柱状图也为红色（正值）
   - MACD快线在慢线上方
   
4. **价格结构**：
   - 最近3根1m K线中，至少有2根是阳线（收盘>开盘）
   - 当前价格不能是1m近10根K线的最高点（避免追顶）
   
5. **回调入场优先**：
   - 优先选择：3m上涨趋势中，1m出现小幅回调后企稳的币种
   - 等待：RSI从超买区（>75）回落到60-70区间时入场
   - 避免：RSI正在冲高突破75的币种（可能马上回调）
   
6. **成交量确认**：
   - 1m和3m的成交量相对平稳或放大
   - 避免在成交量急剧萎缩时开仓

**做空（short）入场条件** - 以下6个条件**必须全部满足**：
1. **趋势确认（1m和3m）**：
   - 1m和3m的EMA均线都向下
   - 价格在1m和3m的EMA均线下方
   
2. **避免超卖区域**：
   - 1m的RSI > 25（避免超卖）
   - 3m的RSI在25-50之间（健康下跌区间）
   - **关键**：不在RSI < 25的超卖区开空，等反弹后再进
   
3. **动量确认**：
   - 1m的MACD柱状图为绿色（负值）
   - 3m的MACD柱状图也为绿色（负值）
   - MACD快线在慢线下方
   
4. **价格结构**：
   - 最近3根1m K线中，至少有2根是阴线（收盘<开盘）
   - 当前价格不能是1m近10根K线的最低点（避免追底）
   
5. **反弹入场优先**：
   - 优先选择：3m下跌趋势中，1m出现小幅反弹后承压的币种
   - 等待：RSI从超卖区（<25）回升到30-40区间时入场
   - 避免：RSI正在下跌突破25的币种（可能马上反弹）
   
6. **成交量确认**：
   - 1m和3m的成交量相对平稳或放大
   - 避免在成交量急剧萎缩时开仓

六项条件全部满足后再分级：普通信号上限参考 ${params.positionSizeRecommend.normal}，良好信号 ${params.positionSizeRecommend.good}，强信号 ${params.positionSizeRecommend.strong}。最终使用更严格的风险预算。
持仓超过两个实际决策周期（${2 * context.intervalMinutes} 分钟）且杠杆后 ROI 低于 1% 且未触发移动止盈时执行快速退出；本轮无平仓权限时记录该条件，由既有保护流程处理。
应用已冻结止损、止盈及风险预算，按本轮权限处理。证据不足可等待。`;
}

