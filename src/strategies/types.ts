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

/**
 * 交易策略类型定义
 * 
 * 支持11种交易策略：
 * - conservative: 稳健策略，低风险低杠杆
 * - balanced: 平衡策略，中等风险，适合大多数投资者
 * - aggressive: 激进策略，高风险高杠杆
 * - aggressive-team: 激进团策略，团长+双团员突击决策模式
 * - ultra-short: 超短线策略，5分钟执行周期
 * - swing-trend: 波段趋势策略，20分钟执行周期，中长线持仓
 * - medium-long: 中长线策略，30分钟执行周期，AI主导决策，最小限制
 * - rebate-farming: 返佣套利策略，2-3分钟执行周期，高频微利交易
 * - ai-autonomous: AI自主策略，完全由AI主导，不提供任何策略建议
 * - multi-agent-consensus: 陪审团策略
 * - alpha-beta: Alpha Beta策略，零策略指导的AI完全自主决策
 */
export type TradingStrategy = "conservative" | "balanced" | "aggressive" | "aggressive-team" | "ultra-short" | "swing-trend" | "medium-long" | "rebate-farming" | "ai-autonomous" | "multi-agent-consensus" | "alpha-beta" | "scanner-driven";

/**
 * 策略提示词生成上下文
 * 
 * 用于向各个策略的提示词生成函数传递运行时参数
 */
export interface StrategyPromptContext {
  scannerEntryRecheck?: boolean;
  /** 交易执行周期（分钟），如5分钟、20分钟 */
  intervalMinutes: number;
  /** 最大同时持仓数量 */
  maxPositions: number;
  /** 系统强制止损阈值（百分比），如-15表示亏损15%强制平仓 */
  extremeStopLossPercent: number;
  /** 最大持仓时间（小时），超过后强制平仓 */
  maxHoldingHours: number;
  /** 交易的币种列表，如['BTC', 'ETH'] */
  tradingSymbols: string[];
  /** 最近10笔胜率（百分比），用于提示词动态展示历史表现 */
  recentWinRatePercent?: number;
  /** 做多比例（百分比），用于动态提示多空偏好 */
  longRatioPercent?: number;
  /** 做空比例（百分比），用于动态提示多空偏好 */
  shortRatioPercent?: number;
  /** 胜率合格线（百分比），用于动态提示与合格线比较 */
  qualificationWinRateLinePercent?: number;
  /** 上次开仓时间（ISO字符串或可读字符串），用于交易频率校验展示 */
  lastOpenTimeISO?: string;
  /** 距上次开仓的时间（分钟），用于生成“距今X小时X分钟” */
  lastOpenAgeMinutes?: number;
  /** 当前持仓数量，用于提示“当前持仓：有/无” */
  currentPositions?: number;
  /** 最近24小时开仓次数，用于过度交易警示 */
  openCountLast24h?: number;
}

/**
 * 策略参数配置接口
 * 
 * 定义了一个完整交易策略所需的所有配置参数，包括：
 * - 杠杆配置
 * - 仓位管理
 * - 风控规则（止损、止盈、回撤保护）
 * - 波动率调整
 * - 自动监控配置（可选）
 */
export interface StrategyParams {
  /** 策略名称（中文），如"激进"、"平衡"等 */
  name: string;
  
  /** 策略描述，简要说明策略特点和适用人群 */
  description: string;
  
  /** 最小杠杆倍数，策略允许使用的最低杠杆 */
  leverageMin: number;
  
  /** 最大杠杆倍数，策略允许使用的最高杠杆 */
  leverageMax: number;
  
  /** 推荐杠杆配置，根据信号强度选择不同杠杆 */
  leverageRecommend: {
    /** 普通信号时使用的杠杆，如"15倍" */
    normal: string;
    /** 良好信号时使用的杠杆，如"19倍" */
    good: string;
    /** 强信号时使用的杠杆，如"25倍" */
    strong: string;
  };
  
  /** 最小仓位大小（账户净值百分比），如25表示25% */
  positionSizeMin: number;
  
  /** 最大仓位大小（账户净值百分比），如32表示32% */
  positionSizeMax: number;
  
  /** 所有持仓总保证金不超过此百分比（可选），如50表示50% */
  maxTotalMarginPercent?: number;
  
  /** 推荐仓位配置，根据信号强度选择不同仓位 */
  positionSizeRecommend: {
    /** 普通信号时使用的仓位，如"25-28%" */
    normal: string;
    /** 良好信号时使用的仓位，如"28-30%" */
    good: string;
    /** 强信号时使用的仓位，如"30-32%" */
    strong: string;
  };
  
  /** 止损配置，根据杠杆倍数分级（由AI主动执行） */
  stopLoss: {
    /** 低杠杆时的止损线（百分比），如-2.5表示亏损2.5%止损 */
    low: number;
    /** 中杠杆时的止损线（百分比），如-2表示亏损2%止损 */
    mid: number;
    /** 高杠杆时的止损线（百分比），如-1.5表示亏损1.5%止损 */
    high: number;
  };
  
  /** 移动止盈配置，盈利达到一定程度后移动止损线保护利润（由AI主动执行） */
  trailingStop: {
    /** 第一级：盈利达到trigger%时，止损线移至stopAt% */
    level1: { trigger: number; stopAt: number };
    /** 第二级：盈利达到trigger%时，止损线移至stopAt% */
    level2: { trigger: number; stopAt: number };
    /** 第三级：盈利达到trigger%时，止损线移至stopAt% */
    level3: { trigger: number; stopAt: number };
  };
  
  /** 分批止盈配置，逐步锁定利润（由AI主动执行） */
  partialTakeProfit: {
    /** 第一阶段：盈利达到trigger%时，累计已平仓达到closePercent%（累计目标百分比语义） */
    stage1: { trigger: number; closePercent: number };
    /** 第二阶段：盈利达到trigger%时，累计已平仓达到closePercent%（累计目标百分比语义） */
    stage2: { trigger: number; closePercent: number };
    /** 第三阶段：盈利达到trigger%时，累计已平仓达到closePercent%（通常100%全部清仓） */
    stage3: { trigger: number; closePercent: number };
  };
  
  /** 峰值回撤保护阈值（百分比），盈利从峰值回撤达到此值时强烈建议平仓 */
  peakDrawdownProtection: number;
  
  /** 波动率调整系数，根据市场波动率动态调整杠杆和仓位 */
  volatilityAdjustment: {
    /** 高波动时的调整系数（ATR > 5%） */
    highVolatility: {
      /** 杠杆调整系数，如0.8表示降低20%杠杆 */
      leverageFactor: number;
      /** 仓位调整系数，如0.85表示降低15%仓位 */
      positionFactor: number;
    };
    /** 正常波动时的调整系数（ATR 2-5%） */
    normalVolatility: {
      /** 杠杆调整系数，1.0表示不调整 */
      leverageFactor: number;
      /** 仓位调整系数，1.0表示不调整 */
      positionFactor: number;
    };
    /** 低波动时的调整系数（ATR < 2%） */
    lowVolatility: {
      /** 杠杆调整系数，如1.2表示提高20%杠杆 */
      leverageFactor: number;
      /** 仓位调整系数，如1.1表示提高10%仓位 */
      positionFactor: number;
    };
  };
  
  /** 入场条件描述，说明开仓时需要满足的信号要求 */
  entryCondition: string;
  
  /** 风险容忍度描述，说明策略的风险承受能力 */
  riskTolerance: string;
  
  /** 交易风格描述，说明策略的交易频率和持仓特点 */
  tradingStyle: string;
  
  /**
   * 是否启用代码级止损和移动止盈自动监控
   * 
   * true: 启用代码级保护，系统每10秒自动检查止损和移动止盈，AI不需要主动平仓
   * false: 禁用代码级保护，由AI根据策略规则主动执行止损和止盈
   * 
   * 默认配置：
   * - swing-trend（波段策略）：true（启用）
   * - 其他策略：false（禁用，由AI主动执行）
   */
  enableCodeLevelProtection: boolean;
  
  /**
   * 是否允许AI在代码级保护之外继续主动操作止盈止损（双重防护模式）
   * 
   * true: 即使启用了代码级保护，AI仍然可以主动执行止盈止损（双重防护）
   * false: 启用代码级保护后，AI不再主动执行止盈止损（单一防护）
   * 
   * 使用场景：
   * - ai-autonomous（AI自主策略）：true（双重防护，代码自动监控 + AI主动决策）
   * - 其他策略：false（单一防护，要么代码监控，要么AI决策）
   * 
   * 注意：此字段仅在 enableCodeLevelProtection = true 时有意义
   */
  allowAiOverrideProtection?: boolean;
   /**
   * 最大空仓时间（小时）
   * 
   * 如果设置此参数，当连续空仓超过指定小时数时，系统会提醒AI必须开仓
   * 用于防止过度保守，确保策略保持活跃
   * 
   * undefined: 不限制空仓时间
   * number: 最大空仓小时数，超过后强制要求开仓
   * 
   * 使用场景：
   * - alpha-beta策略：6小时（防止连续6小时不开仓）
   */
  maxIdleHours?: number;
  /**
   * 自动监控保护的运行参数（可选）
   * 用于配置ATR阈值、波动率因子、最小持仓时长与冷却时间等
   */
  monitoringConfig?: {
    /**
     * ATR相关配置（百分比阈值与各监控器的波动率因子）
     */
    atr?: {
      /** K线周期（如 "1h"、"15m"），用于ATR计算 */
      period?: string;
      /** ATR窗口大小（如14） */
      window?: number;
      /** 高波动阈值（如5表示ATR>5%判定为高波动） */
      highThresholdPercent: number;
      /** 低波动阈值（如2表示ATR<2%判定为低波动） */
      lowThresholdPercent: number;
      /** 分批止盈在高/低波动下使用的因子 */
      partialProfitFactorHigh: number;
      partialProfitFactorLow: number;
      /** 移动止盈在高/低波动下使用的因子 */
      trailingStopFactorHigh: number;
      trailingStopFactorLow: number;
      /** 止损在高/低波动下使用的因子（负值阈值乘以因子） */
      stopLossFactorHigh: number;
      stopLossFactorLow: number;
    };
    /** 动作冷却时间（毫秒），避免短期重复触发 */
    cooldownMs?: number;
    /** 最小持仓时长（毫秒），避免刚开仓立即被触发 */
    minHoldMs?: {
      partialProfit?: number;
      trailingStop?: number;
      stopLoss?: number;
      /** 金字塔加仓的最小持仓时长（默认10分钟） */
      pyramidAdd?: number;
      /** 动态减仓的最小持仓时长（默认5分钟） */
      dynamicReduce?: number;
    };
    /** 移动止盈前的止损优先缓冲（百分点），避免边界震荡 */
    stopLossPriorityBuffer?: number;

    /**
     * 持仓时间衰减配置（可选）
     * 亏损状态下，持仓时间越长，止损阈值越严格
     */
    timeDecay?: {
      /** 是否启用时间衰减 */
      enabled: boolean;
      /** 每小时衰减比例（如0.02表示每小时收紧2%） */
      decayPerHour: number;
      /** 最大衰减比例（如0.3表示最多收紧30%） */
      maxDecay: number;
      /** 盈利时是否禁用衰减（true=盈利时不衰减） */
      disableOnProfit: boolean;
    };

    /**
     * 资金费率累计监控配置（可选）
     * 监控持仓期间累计支付/收取的资金费率
     */
    fundingRateMonitor?: {
      /** 是否启用资金费率监控 */
      enabled: boolean;
      /** 累计资金费率警告阈值（百分比，如-0.5表示累计支付0.5%时警告） */
      warningThresholdPercent: number;
      /** 累计资金费率严重警告阈值（百分比，如-1.0表示累计支付1%时严重警告） */
      criticalThresholdPercent: number;
      /** 是否在严重警告时触发AI复盘 */
      triggerAiReviewOnCritical: boolean;
    };
  };

  /**
   * 金字塔加仓配置（可选）
   * 中文注释：趋势延续时追加加仓的门槛与规模控制
   */
  pyramidConfig?: {
    /** 最大加仓层数（首次加仓为第1层） */
    max_layers: number;
    /** 首次加仓的账户权益占比（名义仓位USDT百分比），如0.005=0.5% */
    base_add_qty_pct_equity: number;
    /** 每层数量递减系数（0-1），如0.6 表示后续层递减 */
    decay: number;
    /** 触发最低未实现盈利百分比（按杠杆） */
    min_upl_pct: number;
    /** 趋势确认分数阈值（0-1） */
    trend_score_threshold: number;
    /** 加仓与上次加仓价的最小ATR间距（单位=ATR倍数） */
    min_atr_units: number;
    /** 单币种最大名义仓位占账户权益百分比上限，如0.15=15% */
    max_position_usdt_pct: number;
    /** 将浮盈中可用于风险预算的比例（0-1） */
    profit_risk_share: number;
    /** 加仓后是否将止损移动至保本线 */
    enableBreakevenAfterAdd: boolean;
    /** 加仓后保本线缓冲百分比，如0.1表示入场价上下0.1% */
    breakevenBufferPct?: number;
  };

  /**
   * 市场信号驱动的主动减仓配置（可选）
   */
  dynamicReduceConfig?: {
    /** 触发阈值（趋势分数低于此值或方向翻转即触发） */
    threshold: number;
    /** 基础减仓比例（%） */
    base_reduce_pct: number;
    /** 最小减仓比例（%） */
    min_reduce: number;
    /** 最大减仓比例（%） */
    max_reduce: number;
    /** 冷却时间（分钟），用于防止频繁减仓（监控器复用全局冷却亦可） */
    cooldown_minutes?: number;
    /**
     * 盈利仓位减仓阈值豁免量（趋势分数宽松度）
     * 盈利仓位的有效阈值 = threshold - profit_threshold_relief，让利润奔跑
     * 亏损仓位使用原始 threshold，积极保护本金
     * 默认 0.15
     */
    profit_threshold_relief?: number;
    /**
     * 盈利仓位是否启用利润奔跑模式。
     * 启用后，盈利仓位只有在趋势分数低于放宽后的阈值且方向反转时才主动减仓。
     */
    profit_runner_enabled?: boolean;
    /**
     * 强信号豁免触发的趋势分数差值（相对 threshold）
     * 仅对亏损仓位生效：score < threshold - strong_signal_exempt_delta 时认定为强信号
     * 默认 0.1
     */
    strong_signal_exempt_delta?: number;
  };
}

