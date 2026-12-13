# 市场扫描器架构设计 (Market Scanner System)

## 📋 需求概述

在保留现有"定时循环LLM决策 + 信号预警 + 代码级风控"体系的前提下，新增一套**全市场实时扫描过滤系统**，实现：

1. ✅ **REST + WebSocket双模式**全市场数据获取
2. ✅ **热插拔过滤器**机制（可动态启用/禁用）
3. ✅ **多维度信号检测**（动能/爆发/量比/价格/成交量/新高新低等）
4. ✅ **前端可视化配置**界面
5. ✅ **高质量信号输出**给LLM决策

---

## 🏗️ 系统架构

### 整体架构图

```
┌─────────────────────────────────────────────────────────────┐
│                    现有系统（保留）                           │
├─────────────────────────────────────────────────────────────┤
│  定时循环 → LLM决策 → 交易执行                               │
│      ↓                                                       │
│  信号预警（alertsTool）                                      │
│      ↓                                                       │
│  代码级风控（stopLoss/trailing/partial）                     │
└─────────────────────────────────────────────────────────────┘

                            ⬇️ 新增

┌─────────────────────────────────────────────────────────────┐
│              Market Scanner System（新增）                   │
├─────────────────────────────────────────────────────────────┤
│                                                              │
│  ┌──────────────────────────────────────────────┐           │
│  │  Data Acquisition Layer（数据获取层）         │           │
│  ├──────────────────────────────────────────────┤           │
│  │  • REST Poller（全市场轮询）                  │           │
│  │  • WebSocket Stream（实时行情流）             │           │
│  │  • Market Data Aggregator（数据聚合器）       │           │
│  └──────────────────────────────────────────────┘           │
│                       ⬇️                                     │
│  ┌──────────────────────────────────────────────┐           │
│  │  Filter Engine（过滤引擎层）                  │           │
│  ├──────────────────────────────────────────────┤           │
│  │  • Filter Registry（过滤器注册表）            │           │
│  │  • Filter Pipeline（过滤器管道）              │           │
│  │  • Hot-Swap Manager（热插拔管理器）           │           │
│  └──────────────────────────────────────────────┘           │
│                       ⬇️                                     │
│  ┌──────────────────────────────────────────────┐           │
│  │  Signal Generator（信号生成层）               │           │
│  ├──────────────────────────────────────────────┤           │
│  │  • Signal Aggregator（信号聚合器）            │           │
│  │  • Signal Scorer（信号评分器）                │           │
│  │  • Signal Deduplicator（信号去重器）          │           │
│  └──────────────────────────────────────────────┘           │
│                       ⬇️                                     │
│  ┌──────────────────────────────────────────────┐           │
│  │  Output Layer（输出层）                       │           │
│  ├──────────────────────────────────────────────┤           │
│  │  • 触发LLM决策循环                             │           │
│  │  • 写入trade_signals表                        │           │
│  │  • WebSocket推送前端                          │           │
│  └──────────────────────────────────────────────┘           │
│                                                              │
└─────────────────────────────────────────────────────────────┘

                            ⬇️

┌─────────────────────────────────────────────────────────────┐
│              Frontend Configuration（前端配置）              │
├─────────────────────────────────────────────────────────────┤
│  • 过滤器启用/禁用开关                                        │
│  • 参数调节（阈值/周期/权重等）                               │
│  • 实时信号监控面板                                          │
│  • 过滤器性能统计                                            │
└─────────────────────────────────────────────────────────────┘
```

---

## 📦 核心组件设计

### 1. Data Acquisition Layer（数据获取层）

#### 1.1 REST Poller（全市场轮询）

**职责**：定时拉取全市场交易对数据

```typescript
// src/scanner/dataAcquisition/restPoller.ts

interface MarketSnapshot {
  symbol: string;
  price: number;
  volume24h: number;
  priceChange24h: number;
  high24h: number;
  low24h: number;
  timestamp: number;
}

class RESTPoller {
  private interval: number = 10000; // 10秒轮询一次
  private timerId?: NodeJS.Timeout;

  async fetchMarketSnapshots(): Promise<MarketSnapshot[]> {
    // 调用交易所 REST API
    // Gate.io: GET /api/v4/futures/usdt/tickers
    // OKX: GET /api/v5/market/tickers?instType=SWAP
  }

  start() {
    this.timerId = setInterval(() => {
      this.poll();
    }, this.interval);
  }

  private async poll() {
    const snapshots = await this.fetchMarketSnapshots();
    // 发布到事件总线
    eventBus.emit('market:snapshots', snapshots);
  }
}
```

#### 1.2 WebSocket Stream（实时行情流）

**职责**：订阅实时Ticker/Trade流

```typescript
// src/scanner/dataAcquisition/websocketStream.ts

class WebSocketStream {
  private ws?: WebSocket;
  private subscribedSymbols: Set<string> = new Set();

  connect() {
    // Gate.io WS: wss://fx-ws.gateio.ws/v4/ws/usdt
    // OKX WS: wss://ws.okx.com:8443/ws/v5/public
    this.ws = new WebSocket(WS_URL);

    this.ws.on('message', (data) => {
      const parsed = this.parseMessage(data);
      eventBus.emit('market:tick', parsed);
    });
  }

  subscribe(symbols: string[]) {
    // 动态订阅Ticker频道
    symbols.forEach(s => this.subscribedSymbols.add(s));
  }

  unsubscribe(symbols: string[]) {
    // 动态取消订阅
    symbols.forEach(s => this.subscribedSymbols.delete(s));
  }
}
```

---

## 🧩 新增过滤器说明

### 波动率突破（布林挤压）
- 目的：识别布林带宽度长期压缩后的方向性突破，并结合量能确认。
- 判定：`bbWidthNorm` 低于阈值持续 N 周期→价格在设定窗口内突破→布林宽度显著扩张→（可选）量比达标。
- 参数：`timeframe/period/k/squeezeThreshold/squeezeLookback/breakoutPct/minExpansionPct/direction/requireVolume/volumeRatioThreshold/cacheTtlMs/dataSource/fetchLimit`。
- 评分：突破幅度(50%) + 扩张强度(30%) + 量能(20%)。
- 文件：`src/scanner/filters/bollingerSqueezeBreakoutFilter.ts`

### 持仓量异动（Open Interest Anomaly）
- 目的：识别未平仓量（OI）快速上升，捕捉机构/大资金入场迹象。
- 判定：OI 移动平均相对基准显著上升→（可选）价格方向一致→（可选）量比达标→（可选）资金费率方向加权。
- 参数：`timeWindow/oiIncreasePctThreshold/minVolumeRatio/priceConfirmPct/fundingBiasEnabled/requireVolume/bufferLength`。
- 评分：OI增幅(50%) + 价格确认(30%) + 量能(20%)，资金费率微调。
- 文件：`src/scanner/filters/openInterestAnomalyFilter.ts`

### 均线排列一致性（MA Alignment）
- 目的：检测多时间框架下EMA排列是否一致且斜率达标（趋势一致性）。
- 判定：在选定周期集合内，快线EMA高于慢线（或相反）且斜率达到最小阈值。
- 参数：`timeframes/emaFast/emaSlow/minSlope/direction/requireAdx/minAdx/cacheTtlMs/fetchLimit`。
- 评分：排列一致(50%) + 斜率(30%) + ADX(20%，可选)。
- 文件：`src/scanner/filters/maAlignmentFilter.ts`

### 订单簿失衡（Order Book Imbalance）
- 目的：计算买卖盘压力失衡度与价差过滤，识别微结构信号。
- 判定：不平衡度达到阈值，价差低于上限，并（可选）近端价格变化确认。
- 参数：`depth/thresholdBuy/thresholdSell/maxSpreadPercent/timeWindowConfirm/minPriceChangePct/cacheTtlMs`。
- 评分：失衡强度(70%) + 价差/深度质量(30%)。
- 文件：`src/scanner/filters/orderBookImbalanceFilter.ts`

### 背离检测（Divergence）
- 目的：识别价格与RSI/MACD的看涨/看跌背离，作为反转信号。
- 判定：近两组峰/谷的价格与指标方向相反，满足强度阈值与（可选）量能/下一根确认。
- 参数：`timeframe/indicator/pivotLookback/minDivergenceStrength/requireVolume/volumeRatioThreshold/confirmNextCandle/cacheTtlMs/fetchLimit`。
- 评分：背离强度(60%) + 量能(20%) + 确认(20%)。
- 文件：`src/scanner/filters/divergenceFilter.ts`

### K线形态（Candle Pattern）
- 目的：识别常见反转形态，如吞没/晨星/暮星/锤子/射击之星/十字星等。
- 判定：基于实体与影线比例、相邻K线组合和（可选）量能/下一根确认。
- 参数：`timeframe/patternsEnabled/strictness/requireVolume/volumeRatioThreshold/confirmNextCandle/cacheTtlMs/fetchLimit`。
- 评分：形态置信度(60%) + 量能/确认(40%)。
- 文件：`src/scanner/filters/candlePatternFilter.ts`


#### 1.3 Market Data Aggregator（数据聚合器）

**职责**：合并REST和WS数据，维护全市场状态

```typescript
// src/scanner/dataAcquisition/dataAggregator.ts

class MarketDataAggregator {
  private marketState: Map<string, MarketData> = new Map();

  constructor() {
    eventBus.on('market:snapshots', this.handleSnapshots.bind(this));
    eventBus.on('market:tick', this.handleTick.bind(this));
  }

  private handleSnapshots(snapshots: MarketSnapshot[]) {
    snapshots.forEach(snap => {
      this.marketState.set(snap.symbol, {
        ...this.marketState.get(snap.symbol),
        ...snap,
      });
    });

    // 触发过滤引擎扫描
    eventBus.emit('scanner:process', Array.from(this.marketState.values()));
  }

  private handleTick(tick: TickData) {
    const current = this.marketState.get(tick.symbol);
    if (current) {
      // 更新实时价格
      current.price = tick.price;
      current.volume = tick.volume;
    }
  }
}
```

---

### 2. Filter Engine（过滤引擎层）

#### 2.1 Filter Interface（过滤器接口）

```typescript
// src/scanner/filters/filterInterface.ts

export interface FilterConfig {
  id: string;                    // 唯一标识（如 "momentum_surge"）
  name: string;                  // 显示名称
  enabled: boolean;              // 是否启用
  weight: number;                // 信号权重（0-1）
  params: Record<string, any>;   // 可配置参数
}

export interface FilterResult {
  matched: boolean;              // 是否匹配
  score: number;                 // 评分（0-100）
  reason: string;                // 匹配原因
  metadata?: Record<string, any>; // 额外数据
}

export interface IFilter {
  readonly config: FilterConfig;

  // 过滤逻辑
  filter(data: MarketData): Promise<FilterResult>;

  // 参数验证
  validateParams(params: Record<string, any>): boolean;

  // 热更新配置
  updateConfig(newConfig: Partial<FilterConfig>): void;
}
```

#### 2.2 具体过滤器实现

**示例1: 大动能检测器**

```typescript
// src/scanner/filters/momentumSurgeFilter.ts

export class MomentumSurgeFilter implements IFilter {
  config: FilterConfig = {
    id: 'momentum_surge',
    name: '大动能检测',
    enabled: true,
    weight: 0.8,
    params: {
      priceChangeThreshold: 3,     // 价格变化阈值（%）
      volumeMultiplier: 2,          // 成交量倍数
      timeWindow: 300,              // 时间窗口（秒）
    },
  };

  async filter(data: MarketData): Promise<FilterResult> {
    const { priceChangeThreshold, volumeMultiplier } = this.config.params;

    // 计算价格变化率
    const priceChangePercent = Math.abs(data.priceChange1h || 0);

    // 计算成交量比率
    const volumeRatio = data.volume1h / (data.volumeAvg24h || 1);

    const matched =
      priceChangePercent >= priceChangeThreshold &&
      volumeRatio >= volumeMultiplier;

    const score = matched
      ? Math.min(100, (priceChangePercent / priceChangeThreshold) * 50 +
                      (volumeRatio / volumeMultiplier) * 50)
      : 0;

    return {
      matched,
      score,
      reason: matched
        ? `价格变化${priceChangePercent.toFixed(2)}%，成交量${volumeRatio.toFixed(2)}倍`
        : '不满足大动能条件',
      metadata: { priceChangePercent, volumeRatio },
    };
  }

  validateParams(params: Record<string, any>): boolean {
    return typeof params.priceChangeThreshold === 'number' &&
           typeof params.volumeMultiplier === 'number';
  }

  updateConfig(newConfig: Partial<FilterConfig>): void {
    Object.assign(this.config, newConfig);
  }
}
```

**示例2: 高爆发检测器**

```typescript
// src/scanner/filters/breakoutFilter.ts

export class BreakoutFilter implements IFilter {
  config: FilterConfig = {
    id: 'breakout',
    name: '高爆发检测',
    enabled: true,
    weight: 0.9,
    params: {
      lookbackPeriod: 20,          // 回看周期（蜡烛数）
      breakoutThreshold: 1.5,      // 突破阈值（ATR倍数）
      volumeConfirmation: true,    // 成交量确认
    },
  };

  async filter(data: MarketData): Promise<FilterResult> {
    // 检查是否突破近期高点/低点
    const isHighBreakout = data.price > data.high20 * (1 + this.config.params.breakoutThreshold / 100);
    const isLowBreakout = data.price < data.low20 * (1 - this.config.params.breakoutThreshold / 100);

    const matched = isHighBreakout || isLowBreakout;

    return {
      matched,
      score: matched ? 85 : 0,
      reason: matched
        ? `突破${isHighBreakout ? '高点' : '低点'}，价格${data.price}`
        : '无突破',
      metadata: { isHighBreakout, isLowBreakout },
    };
  }

  validateParams(params: Record<string, any>): boolean {
    return true;
  }

  updateConfig(newConfig: Partial<FilterConfig>): void {
    Object.assign(this.config, newConfig);
  }
}
```

**示例3: 量比异常检测器**

```typescript
// src/scanner/filters/volumeRatioFilter.ts

export class VolumeRatioFilter implements IFilter {
  config: FilterConfig = {
    id: 'volume_ratio',
    name: '量比异常',
    enabled: true,
    weight: 0.7,
    params: {
      ratioThreshold: 3,           // 量比阈值
      sustainMinutes: 5,           // 持续时间（分钟）
    },
  };

  async filter(data: MarketData): Promise<FilterResult> {
    const volumeRatio = data.volume5m / (data.volumeAvg5m || 1);
    const matched = volumeRatio >= this.config.params.ratioThreshold;

    return {
      matched,
      score: matched ? Math.min(100, volumeRatio * 20) : 0,
      reason: matched ? `量比${volumeRatio.toFixed(2)}` : '量比正常',
      metadata: { volumeRatio },
    };
  }

  validateParams(params: Record<string, any>): boolean {
    return true;
  }

  updateConfig(newConfig: Partial<FilterConfig>): void {
    Object.assign(this.config, newConfig);
  }
}
```

**示例4: 新高新低检测器**

```typescript
// src/scanner/filters/extremeFilter.ts

export class ExtremeFilter implements IFilter {
  config: FilterConfig = {
    id: 'extreme',
    name: '新高新低',
    enabled: true,
    weight: 0.85,
    params: {
      period: '24h',               // 统计周期
      tolerance: 0.1,              // 容差（%）
    },
  };

  async filter(data: MarketData): Promise<FilterResult> {
    const isNewHigh = data.price >= data.high24h * (1 - this.config.params.tolerance / 100);
    const isNewLow = data.price <= data.low24h * (1 + this.config.params.tolerance / 100);

    const matched = isNewHigh || isNewLow;

    return {
      matched,
      score: matched ? 90 : 0,
      reason: matched
        ? `${isNewHigh ? '创24h新高' : '创24h新低'}`
        : '无极值',
      metadata: { isNewHigh, isNewLow },
    };
  }

  validateParams(params: Record<string, any>): boolean {
    return true;
  }

  updateConfig(newConfig: Partial<FilterConfig>): void {
    Object.assign(this.config, newConfig);
  }
}
```

#### 2.3 Filter Registry（过滤器注册表）

```typescript
// src/scanner/filters/filterRegistry.ts

export class FilterRegistry {
  private filters: Map<string, IFilter> = new Map();

  register(filter: IFilter) {
    this.filters.set(filter.config.id, filter);
    logger.info(`过滤器已注册: ${filter.config.name}`);
  }

  unregister(filterId: string) {
    this.filters.delete(filterId);
    logger.info(`过滤器已注销: ${filterId}`);
  }

  get(filterId: string): IFilter | undefined {
    return this.filters.get(filterId);
  }

  getAll(): IFilter[] {
    return Array.from(this.filters.values());
  }

  getEnabled(): IFilter[] {
    return this.getAll().filter(f => f.config.enabled);
  }

  // 热更新配置
  updateFilterConfig(filterId: string, newConfig: Partial<FilterConfig>) {
    const filter = this.get(filterId);
    if (filter) {
      filter.updateConfig(newConfig);
      logger.info(`过滤器配置已更新: ${filterId}`);
    }
  }
}
```

#### 2.4 Filter Pipeline（过滤器管道）

```typescript
// src/scanner/filters/filterPipeline.ts

export class FilterPipeline {
  constructor(private registry: FilterRegistry) {}

  async process(marketData: MarketData[]): Promise<SignalCandidate[]> {
    const candidates: SignalCandidate[] = [];
    const enabledFilters = this.registry.getEnabled();

    for (const data of marketData) {
      const results: FilterResult[] = [];

      // 并行执行所有启用的过滤器
      await Promise.all(
        enabledFilters.map(async (filter) => {
          const result = await filter.filter(data);
          if (result.matched) {
            results.push({
              ...result,
              filterId: filter.config.id,
              filterWeight: filter.config.weight,
            });
          }
        })
      );

      // 如果至少有一个过滤器匹配，生成候选信号
      if (results.length > 0) {
        candidates.push({
          symbol: data.symbol,
          timestamp: Date.now(),
          marketData: data,
          filterResults: results,
        });
      }
    }

    return candidates;
  }
}
```

---

### 3. Signal Generator（信号生成层）

#### 3.1 Signal Scorer（信号评分器）

```typescript
// src/scanner/signals/signalScorer.ts

export class SignalScorer {
  /**
   * 综合评分算法：加权平均
   */
  calculateScore(candidate: SignalCandidate): number {
    let totalWeight = 0;
    let weightedScore = 0;

    for (const result of candidate.filterResults) {
      totalWeight += result.filterWeight;
      weightedScore += result.score * result.filterWeight;
    }

    return totalWeight > 0 ? weightedScore / totalWeight : 0;
  }

  /**
   * 信号分级
   */
  gradeSignal(score: number): 'S' | 'A' | 'B' | 'C' {
    if (score >= 90) return 'S';
    if (score >= 75) return 'A';
    if (score >= 60) return 'B';
    return 'C';
  }
}
```

#### 3.2 Signal Deduplicator（信号去重器）

```typescript
// src/scanner/signals/signalDeduplicator.ts

export class SignalDeduplicator {
  private recentSignals: Map<string, number> = new Map(); // symbol -> timestamp
  private cooldownMs: number = 300000; // 5分钟冷却

  shouldEmit(signal: Signal): boolean {
    const lastSignalTime = this.recentSignals.get(signal.symbol);

    if (!lastSignalTime) {
      this.recentSignals.set(signal.symbol, Date.now());
      return true;
    }

    const elapsed = Date.now() - lastSignalTime;

    if (elapsed >= this.cooldownMs) {
      this.recentSignals.set(signal.symbol, Date.now());
      return true;
    }

    return false;
  }

  cleanup() {
    const now = Date.now();
    for (const [symbol, timestamp] of this.recentSignals.entries()) {
      if (now - timestamp > this.cooldownMs * 2) {
        this.recentSignals.delete(symbol);
      }
    }
  }
}
```

#### 3.3 Signal Aggregator（信号聚合器）

```typescript
// src/scanner/signals/signalAggregator.ts

export class SignalAggregator {
  constructor(
    private scorer: SignalScorer,
    private deduplicator: SignalDeduplicator
  ) {}

  async generateSignals(candidates: SignalCandidate[]): Promise<Signal[]> {
    const signals: Signal[] = [];

    for (const candidate of candidates) {
      const score = this.scorer.calculateScore(candidate);
      const grade = this.scorer.gradeSignal(score);

      // 仅生成B级以上信号
      if (grade === 'C') continue;

      const signal: Signal = {
        id: `sig_${Date.now()}_${candidate.symbol}`,
        symbol: candidate.symbol,
        timestamp: candidate.timestamp,
        score,
        grade,
        filters: candidate.filterResults.map(r => r.filterId),
        marketData: candidate.marketData,
        metadata: this.buildMetadata(candidate),
      };

      // 去重检查
      if (this.deduplicator.shouldEmit(signal)) {
        signals.push(signal);
      }
    }

    return signals;
  }

  private buildMetadata(candidate: SignalCandidate): Record<string, any> {
    const metadata: Record<string, any> = {};

    for (const result of candidate.filterResults) {
      metadata[result.filterId] = {
        score: result.score,
        reason: result.reason,
        ...result.metadata,
      };
    }

    return metadata;
  }
}
```

---

### 4. Output Layer（输出层）

#### 4.1 Signal Dispatcher（信号分发器）

```typescript
// src/scanner/output/signalDispatcher.ts

export class SignalDispatcher {
  async dispatch(signals: Signal[]) {
    for (const signal of signals) {
      // 1. 写入数据库
      await this.saveToDatabase(signal);

      // 2. 触发LLM决策
      if (signal.grade === 'S' || signal.grade === 'A') {
        await this.triggerLLMDecision(signal);
      }

      // 3. WebSocket推送前端
      await this.pushToFrontend(signal);

      // 4. 记录日志
      logger.info(`信号已分发: ${signal.symbol} (${signal.grade}级, 评分${signal.score.toFixed(2)})`);
    }
  }

  private async saveToDatabase(signal: Signal) {
    await dbClient.execute({
      sql: `INSERT INTO market_signals
            (id, symbol, timestamp, score, grade, filters, metadata, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        signal.id,
        signal.symbol,
        signal.timestamp,
        signal.score,
        signal.grade,
        JSON.stringify(signal.filters),
        JSON.stringify(signal.metadata),
        getChinaTimeISO(),
      ],
    });
  }

  private async triggerLLMDecision(signal: Signal) {
    // 方式1: 直接调用tradingLoop的决策函数
    // await runTradingCycleForSymbol(signal.symbol);

    // 方式2: 通过事件总线触发
    eventBus.emit('scanner:high_quality_signal', signal);
  }

  private async pushToFrontend(signal: Signal) {
    // 通过WebSocket推送到前端
    wsServer.broadcast({
      type: 'market_signal',
      data: signal,
    });
  }
}
```

---

### 5. Scheduler（调度器）

#### 5.1 Market Scanner Scheduler

```typescript
// src/scanner/scheduler/scannerScheduler.ts

export class MarketScannerScheduler {
  private restPoller: RESTPoller;
  private wsStream: WebSocketStream;
  private dataAggregator: MarketDataAggregator;
  private filterPipeline: FilterPipeline;
  private signalAggregator: SignalAggregator;
  private signalDispatcher: SignalDispatcher;

  private isRunning = false;

  constructor() {
    this.restPoller = new RESTPoller();
    this.wsStream = new WebSocketStream();
    this.dataAggregator = new MarketDataAggregator();

    const registry = new FilterRegistry();
    this.registerDefaultFilters(registry);

    this.filterPipeline = new FilterPipeline(registry);
    this.signalAggregator = new SignalAggregator(
      new SignalScorer(),
      new SignalDeduplicator()
    );
    this.signalDispatcher = new SignalDispatcher();

    this.setupEventListeners();
  }

  private registerDefaultFilters(registry: FilterRegistry) {
    registry.register(new MomentumSurgeFilter());
    registry.register(new BreakoutFilter());
    registry.register(new VolumeRatioFilter());
    registry.register(new ExtremeFilter());
    // 可以继续注册更多过滤器
  }

  private setupEventListeners() {
    eventBus.on('scanner:process', async (marketData: MarketData[]) => {
      const candidates = await this.filterPipeline.process(marketData);
      const signals = await this.signalAggregator.generateSignals(candidates);
      await this.signalDispatcher.dispatch(signals);
    });
  }

  start() {
    if (this.isRunning) {
      logger.warn('Market Scanner已在运行');
      return;
    }

    this.isRunning = true;
    this.restPoller.start();
    this.wsStream.connect();

    logger.info('Market Scanner已启动');
  }

  stop() {
    this.isRunning = false;
    this.restPoller.stop();
    this.wsStream.disconnect();

    logger.info('Market Scanner已停止');
  }
}

// 导出启动函数
export function startMarketScanner() {
  const scanner = new MarketScannerScheduler();
  scanner.start();
  return scanner;
}

export function stopMarketScanner() {
  // 实现停止逻辑
}
```

---

## 🗄️ 数据库表设计

### market_signals 表

```sql
CREATE TABLE IF NOT EXISTS market_signals (
  id TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  score REAL NOT NULL,
  grade TEXT NOT NULL CHECK(grade IN ('S', 'A', 'B', 'C')),
  filters TEXT NOT NULL,          -- JSON数组: ["momentum_surge", "breakout"]
  metadata TEXT NOT NULL,         -- JSON对象: 每个过滤器的详细数据
  processed BOOLEAN DEFAULT FALSE, -- 是否已被LLM处理
  created_at TEXT NOT NULL
);

CREATE INDEX idx_market_signals_symbol ON market_signals(symbol);
CREATE INDEX idx_market_signals_timestamp ON market_signals(timestamp DESC);
CREATE INDEX idx_market_signals_grade ON market_signals(grade);
CREATE INDEX idx_market_signals_processed ON market_signals(processed);
```

### scanner_config 表

```sql
CREATE TABLE IF NOT EXISTS scanner_config (
  filter_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled BOOLEAN DEFAULT TRUE,
  weight REAL DEFAULT 1.0,
  params TEXT NOT NULL,           -- JSON对象: 过滤器参数
  updated_at TEXT NOT NULL
);
```

---

## 🎨 前端配置界面设计

### Tab: 市场扫描器

```html
<!-- public/index.html 新增Tab -->

<div id="tab-scanner" class="main-tab-pane">
    <section class="hud-panel">
        <div class="panel-header">
            <div class="panel-title text-yellow">MARKET SCANNER</div>
            <div class="scanner-controls">
                <button id="scanner-toggle" class="cyber-btn">
                    <span class="status-dot" id="scanner-status"></span>
                    <span id="scanner-toggle-text">START</span>
                </button>
            </div>
        </div>

        <!-- 过滤器列表 -->
        <div class="filters-grid">
            <!-- 动态生成过滤器卡片 -->
            <div class="filter-card">
                <div class="filter-header">
                    <label class="switch">
                        <input type="checkbox" id="filter-momentum" checked>
                        <span class="slider"></span>
                    </label>
                    <h4>大动能检测</h4>
                </div>
                <div class="filter-params">
                    <div class="param-row">
                        <label>价格变化阈值 (%)</label>
                        <input type="number" value="3" step="0.1">
                    </div>
                    <div class="param-row">
                        <label>成交量倍数</label>
                        <input type="number" value="2" step="0.1">
                    </div>
                    <div class="param-row">
                        <label>权重</label>
                        <input type="range" min="0" max="1" step="0.1" value="0.8">
                        <span class="value">0.8</span>
                    </div>
                </div>
                <div class="filter-stats">
                    <span>触发次数: <b id="momentum-count">0</b></span>
                    <span>平均评分: <b id="momentum-avg">0</b></span>
                </div>
            </div>

            <!-- 其他过滤器卡片... -->
        </div>

        <!-- 实时信号监控 -->
        <div class="signals-monitor">
            <h3>实时信号</h3>
            <div class="signals-list" id="signals-list">
                <!-- 动态渲染信号 -->
                <div class="signal-item signal-grade-S">
                    <div class="signal-header">
                        <span class="signal-symbol">BTC_USDT</span>
                        <span class="signal-grade">S级</span>
                        <span class="signal-score">95.3</span>
                    </div>
                    <div class="signal-filters">
                        <span class="filter-tag">大动能</span>
                        <span class="filter-tag">高爆发</span>
                    </div>
                    <div class="signal-time">2025-11-28 22:30:15</div>
                </div>
            </div>
        </div>
    </section>
</div>
```

### JavaScript逻辑

```javascript
// public/js/scanner.js

class ScannerManager {
  constructor() {
    this.isRunning = false;
    this.filters = [];
    this.signals = [];

    this.init();
  }

  async init() {
    await this.loadFilters();
    this.setupEventListeners();
    this.connectWebSocket();
  }

  async loadFilters() {
    const res = await fetch('/api/scanner/filters');
    this.filters = await res.json();
    this.renderFilters();
  }

  renderFilters() {
    const grid = document.querySelector('.filters-grid');
    grid.innerHTML = this.filters.map(f => this.renderFilterCard(f)).join('');
  }

  renderFilterCard(filter) {
    return `
      <div class="filter-card" data-filter-id="${filter.id}">
        <div class="filter-header">
          <label class="switch">
            <input type="checkbox" ${filter.enabled ? 'checked' : ''}
                   onchange="scannerManager.toggleFilter('${filter.id}')">
            <span class="slider"></span>
          </label>
          <h4>${filter.name}</h4>
        </div>
        <div class="filter-params">
          ${this.renderParams(filter.params)}
        </div>
      </div>
    `;
  }

  async toggleFilter(filterId) {
    const enabled = document.querySelector(`#filter-${filterId}`).checked;
    await fetch('/api/scanner/filters/' + filterId, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
  }

  async updateFilterParam(filterId, paramName, value) {
    await fetch('/api/scanner/filters/' + filterId + '/params', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [paramName]: value }),
    });
  }

  connectWebSocket() {
    const ws = new WebSocket('ws://localhost:3100/ws');

    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);

      if (msg.type === 'market_signal') {
        this.addSignal(msg.data);
      }
    };
  }

  addSignal(signal) {
    this.signals.unshift(signal);
    if (this.signals.length > 50) this.signals.pop();
    this.renderSignals();
  }

  renderSignals() {
    const list = document.getElementById('signals-list');
    list.innerHTML = this.signals.map(s => this.renderSignal(s)).join('');
  }

  renderSignal(signal) {
    return `
      <div class="signal-item signal-grade-${signal.grade}">
        <div class="signal-header">
          <span class="signal-symbol">${signal.symbol}</span>
          <span class="signal-grade">${signal.grade}级</span>
          <span class="signal-score">${signal.score.toFixed(1)}</span>
        </div>
        <div class="signal-filters">
          ${signal.filters.map(f => `<span class="filter-tag">${f}</span>`).join('')}
        </div>
        <div class="signal-time">${new Date(signal.timestamp).toLocaleString()}</div>
      </div>
    `;
  }
}

const scannerManager = new ScannerManager();
```

---

## 🔌 API设计

### GET /api/scanner/filters

获取所有过滤器配置

**响应**:
```json
[
  {
    "id": "momentum_surge",
    "name": "大动能检测",
    "enabled": true,
    "weight": 0.8,
    "params": {
      "priceChangeThreshold": 3,
      "volumeMultiplier": 2
    },
    "stats": {
      "triggerCount": 42,
      "avgScore": 78.5
    }
  }
]
```

### PATCH /api/scanner/filters/:filterId

更新过滤器配置

**请求**:
```json
{
  "enabled": false,
  "weight": 0.9
}
```

### PATCH /api/scanner/filters/:filterId/params

更新过滤器参数

**请求**:
```json
{
  "priceChangeThreshold": 5
}
```

### GET /api/scanner/signals

获取最近信号

**查询参数**:
- `limit`: 返回数量（默认50）
- `grade`: 过滤等级（S/A/B/C）
- `symbol`: 过滤交易对

### POST /api/scanner/start

启动扫描器

### POST /api/scanner/stop

停止扫描器

---

## 📊 性能优化

### 1. 数据缓存

```typescript
class MarketDataCache {
  private cache: Map<string, CachedData> = new Map();
  private ttl = 5000; // 5秒过期

  get(symbol: string): MarketData | null {
    const cached = this.cache.get(symbol);
    if (!cached) return null;

    if (Date.now() - cached.timestamp > this.ttl) {
      this.cache.delete(symbol);
      return null;
    }

    return cached.data;
  }

  set(symbol: string, data: MarketData) {
    this.cache.set(symbol, {
      data,
      timestamp: Date.now(),
    });
  }
}
```

### 2. 批量处理

```typescript
// 每次处理100个交易对，避免阻塞
async function processBatch(marketData: MarketData[], batchSize = 100) {
  for (let i = 0; i < marketData.length; i += batchSize) {
    const batch = marketData.slice(i, i + batchSize);
    await filterPipeline.process(batch);
  }
}
```

### 3. 过滤器并行执行

```typescript
// 使用Promise.all并行执行多个过滤器
await Promise.all(
  enabledFilters.map(filter => filter.filter(data))
);
```

---

## 🧪 测试策略

### 单元测试

```typescript
// tests/scanner/filters/momentumSurgeFilter.test.ts

describe('MomentumSurgeFilter', () => {
  it('应该在大动能时匹配', async () => {
    const filter = new MomentumSurgeFilter();
    const data: MarketData = {
      symbol: 'BTC_USDT',
      priceChange1h: 5,
      volume1h: 1000000,
      volumeAvg24h: 300000,
    };

    const result = await filter.filter(data);

    expect(result.matched).toBe(true);
    expect(result.score).toBeGreaterThan(50);
  });
});
```

### 集成测试

```typescript
// tests/scanner/integration.test.ts

describe('Market Scanner Integration', () => {
  it('应该从数据获取到信号输出完整流程', async () => {
    const scanner = new MarketScannerScheduler();
    scanner.start();

    // 模拟市场数据
    eventBus.emit('market:snapshots', mockSnapshots);

    // 等待信号生成
    await new Promise(resolve => setTimeout(resolve, 1000));

    // 验证信号已保存
    const signals = await dbClient.execute({
      sql: 'SELECT * FROM market_signals WHERE symbol = ?',
      args: ['BTC_USDT'],
    });

    expect(signals.rows.length).toBeGreaterThan(0);
  });
});
```

---

## 📋 实施计划

### Phase 1: 基础框架（1-2天）
- [x] 设计架构文档
- [ ] 创建数据库表
- [ ] 实现Filter接口和Registry
- [ ] 实现基础过滤器（2-3个）

### Phase 2: 数据层（2-3天）
- [ ] REST Poller实现
- [ ] WebSocket Stream实现
- [ ] Market Data Aggregator实现
- [ ] 数据缓存优化

### Phase 3: 信号层（2天）
- [ ] Signal Scorer实现
- [ ] Signal Deduplicator实现
- [ ] Signal Dispatcher实现

### Phase 4: 前端界面（2-3天）
- [ ] 添加Scanner Tab
- [ ] 过滤器配置界面
- [ ] 实时信号监控
- [ ] WebSocket通信

### Phase 5: 集成测试（1-2天）
- [ ] 单元测试
- [ ] 集成测试
- [ ] 性能测试
- [ ] 文档完善

---

## 🎯 总结

这套架构的核心优势：

1. ✅ **热插拔**: 过滤器可动态启用/禁用，无需重启
2. ✅ **可扩展**: 通过实现`IFilter`接口轻松添加新过滤器
3. ✅ **高性能**: 并行处理、批量处理、数据缓存
4. ✅ **可配置**: 前端可视化配置所有参数
5. ✅ **可追溯**: 所有信号记录数据库，可回溯分析
6. ✅ **解耦合**: 与现有系统独立，通过事件总线集成

下一步可以开始实施 Phase 1，创建基础框架。是否现在开始编码？
