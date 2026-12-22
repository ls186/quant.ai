import type { AssetClass, TradingMode } from "../../types/instrument";
import type { ForwardPriceSource } from '../utils/forwardOutcomeProtocol';

/**
 * quant.ai - 市场扫描器类型定义
 */

/**
 * 市场数据快照
 */
interface DiscoveryTiming {
  receivedAt?: number;
  assembledAt?: number;
  timeBasis?: "receipt"|"exchange";
  quoteAt?: number;
  quoteReceivedAt?: number;
  spreadBps?: number|null;
  snapshotId?: string;
}
export interface MarketData extends DiscoveryTiming {
  /** Immutable closed-bar evidence used by scanner filters and forward admission. */
  indicatorShadow?: import("../utils/indicatorContract").IndicatorSnapshot;
  /** Optional past-only research normalization; absent means fixed thresholds. */
  signalVolatilityScale?: number;
  priceSource?: ForwardPriceSource; // Actual source of the current price; absent means unverified.
  symbol: string;
  price: number;
  timestamp: number;
  assetClass?: AssetClass;
  instrumentId?: string;
  venue?: string;
  underlyingSymbol?: string;
  tradingMode?: TradingMode;

  // 价格相关
  priceChange1m?: number;      // 1分钟价格变化%
  priceChange3m?: number;      // 完整3分钟价格变化%
  priceChange5m?: number;      // 5分钟价格变化%
  priceChange15m?: number;     // 15分钟价格变化%
  scalpBarClosedAtMs?: number; // 超短线入场：最近已收盘15m K线的收盘时间
  scalpBarPriceChangePct?: number; // 相邻完整15m K线收盘价变化%
  priceChange1h?: number;      // 1小时价格变化%
  priceChange24h?: number;     // 24小时价格变化%

  // 成交量相关
  volume1m?: number;           // 1分钟成交量
  volume5m?: number;           // 5分钟成交量
  volume15m?: number;          // 15分钟成交量
  volume1h?: number;           // 1小时成交量
  quoteVolume24h?: number; // Explicit USDT turnover; base × last is labelled as an estimate.
  quoteVolume24hSource?: string;
  quoteVolume24hAt?: number;
  volume24h?: number;          // 24小时成交量
  volumeAvg1m?: number;        // 1分钟平均成交量（新增）
  volumeSource?: "closed_1m_candles"; // 量能来自已收盘K线，缺失时不回退滚动24h差值
  volumeClosedAtMs?: number; // 最近完整分钟收盘时间
  volumeRatio1m?: number;      // 最近完整分钟量 / 历史完整分钟均量
  volumeAvg5m?: number;        // 5分钟平均成交量
  volumeAvg15m?: number;       // 15分钟平均成交量（新增）
  volumeAvg1h?: number;        // 1小时平均成交量
  volumeAvg24h?: number;       // 24小时平均成交量

  // 极值
  high24h?: number;            // 24小时最高价
  low24h?: number;             // 24小时最低价
  high20?: number;             // 20周期最高价
  low20?: number;              // 20周期最低价

  // 技术指标（可选）
  previousMacd?: number;
  ema20?: number;
  rsi7?: number;
  atr?: number;                // ATR波动率
  rsi?: number;                // RSI指标
  macd?: number;               // MACD
  volume_weighted_price?: number; // 成交量加权价格

  // 其他
  bid?: number;                // 买一价
  ask?: number;                // 卖一价
  spread?: number;             // 买卖价差
  funding_rate?: number;       // 资金费率（合约）
  open_interest?: number;      // 持仓量（合约）
}

/**
 * 过滤器配置
 */
export interface FilterConfig {
  id: string;                    // 唯一标识（如 "momentum_surge"）
  name: string;                  // 显示名称
  description?: string;          // 描述
  enabled: boolean;              // 是否启用
  weight: number;                // 信号权重（0-1）
  params: Record<string, any>;   // 可配置参数
}

/**
 * 过滤器结果
 */
export interface FilterResult {
  matched: boolean;              // 是否匹配
  score: number;                 // 评分（0-100）
  reason: string;                // 匹配原因
  metadata?: Record<string, any>; // 额外数据
  filterId?: string;             // 过滤器ID
  filterWeight?: number;         // 过滤器权重
  occurredAt?: number;           // 发生时间（用于时序容忍），默认使用 marketData.timestamp 或 Date.now()
}

/**
 * 过滤器接口
 */
export interface IFilter {
  readonly config: FilterConfig;

  /**
   * 过滤逻辑
   * @param data 市场数据
   * @returns 过滤结果
   */
  filter(data: MarketData): Promise<FilterResult>;

  /**
   * 参数验证
   * @param params 参数对象
   * @returns 是否有效
   */
  validateParams(params: Record<string, any>): boolean;

  /**
   * 热更新配置
   * @param newConfig 新配置
   */
  updateConfig(newConfig: Partial<FilterConfig>): void;

  /**
   * 获取参数schema（用于前端渲染）
   */
  getParamsSchema?(): ParamSchema[];
}

/**
 * 参数schema定义（用于前端渲染）
 */
export interface ParamSchema {
  key: string;                   // 参数键名
  label: string;                 // 显示标签
  type: 'number' | 'boolean' | 'string' | 'select' | 'multiselect';
  default: any;                  // 默认值
  min?: number;                  // 最小值（number类型）
  max?: number;                  // 最大值（number类型）
  step?: number;                 // 步长（number类型）
  options?: { label: string; value: any }[]; // 选项（select/multiselect类型）
  description?: string;          // 参数描述
}

/**
 * 信号候选
 */
export interface SignalCandidate {
  evidence?: import("../utils/candidateEvidence").CandidateEvidence;
  symbol: string;
  timestamp: number;
  marketData: MarketData;
  filterResults: FilterResult[];
}

/**
 * 市场信号
 */
export interface Signal {
  id: string;                    // 信号ID
  symbol: string;                // 交易对
  timestamp: number;             // 时间戳
  score: number;                 // 综合评分
  grade: 'S' | 'A' | 'B' | 'C';  // 信号等级
  filters: string[];             // 触发的过滤器ID列表
  marketData: MarketData;        // 市场数据快照
  metadata: Record<string, any>; // 元数据
  processed?: boolean;           // 是否已处理
  triggerPrice?: number;         // 触发价（快照价格）
  direction?: 'long' | 'short';  // 方向标识（统一归一化）
}

/**
 * 扫描器配置
 */
export interface ScannerConfig {
  enabled: boolean;              // 是否启用
  pollInterval: number;          // REST轮询间隔（毫秒）
  wsEnabled: boolean;            // 是否启用WebSocket
  symbols?: string[];            // 监控的交易对（空则全部）
  signalCooldown: number;        // 信号冷却时间（毫秒）
  minSignalGrade: 'S' | 'A' | 'B' | 'C'; // 最小信号等级
}

/**
 * 过滤器统计
 */
export interface FilterStats {
  filterId: string;
  triggerCount: number;          // 触发次数
  avgScore: number;              // 平均评分
  totalSignals: number;          // 生成信号数
  lastTriggered?: number;        // 最后触发时间
}

/**
 * Tick数据（WebSocket实时数据）
 */
export interface TickData extends DiscoveryTiming {
  quoteVolume24h?: number;
  quoteVolume24hSource?: string;
  quoteVolume24hAt?: number;
  priceSource?: ForwardPriceSource;
  symbol: string;
  price: number;
  volume: number;
  timestamp: number;
  bid?: number;
  ask?: number;
}

/**
 * 市场快照（REST API数据）
 */
export interface MarketSnapshot extends DiscoveryTiming {
  priceSource?: ForwardPriceSource;
  symbol: string;
  price: number;
  assetClass?: AssetClass;
  instrumentId?: string;
  venue?: string;
  underlyingSymbol?: string;
  tradingMode?: TradingMode;
  quoteVolume24h?: number; // Explicit USDT turnover; base × last is labelled as an estimate.
  quoteVolume24hSource?: string;
  quoteVolume24hAt?: number;
  volume24h: number;
  priceChange24h: number;
  high24h: number;
  low24h: number;
  timestamp: number;
  bid?: number;
  ask?: number;
  funding_rate?: number;
  open_interest?: number;
}
