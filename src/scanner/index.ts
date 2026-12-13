/**
 * quant.ai - 市场扫描器模块导出
 */

// 主调度器
export { MarketScanner, getMarketScanner, resetMarketScanner } from "./marketScanner";

// 类型
export * from "./types";

// 过滤器
export * from "./filters";

// 数据获取层
export { OkxRestPoller } from "./dataAcquisition/okxRestPoller";
export { OkxWebSocketStream } from "./dataAcquisition/okxWebSocketStream";
export { MarketDataAggregator } from "./dataAcquisition/marketDataAggregator";
export { BinanceRestPoller } from "./dataAcquisition/binanceRestPoller";
export { BinanceWebSocketStream } from "./dataAcquisition/binanceWebSocketStream";

// 管道
export { FilterPipeline } from "./pipeline/filterPipeline";

// 信号生成
export { SignalScorer } from "./signals/signalScorer";
export { SignalDeduplicator } from "./signals/signalDeduplicator";
export { SignalAggregator } from "./signals/signalAggregator";

// 工具
export { scannerEventBus } from "./utils/eventBus";
export * from "./utils/signalPersistence";
