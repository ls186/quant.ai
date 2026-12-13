/**
 * quant.ai - 过滤器模块导出
 */

// 过滤器注册表
export { FilterRegistry } from "./filterRegistry";

// 内置过滤器
export { MomentumSurgeFilter } from "./momentumSurgeFilter";
export { BreakoutFilter } from "./breakoutFilter";
export { VolumeRatioFilter } from "./volumeRatioFilter";
export { RsiExtremeFilter } from "./rsiExtremeFilter";
export { MacdCrossFilter } from "./macdCrossFilter";
export { BollingerSqueezeBreakoutFilter } from "./bollingerSqueezeBreakoutFilter";
export { OpenInterestAnomalyFilter } from "./openInterestAnomalyFilter";
export { MaAlignmentFilter } from "./maAlignmentFilter";
export { OrderBookImbalanceFilter } from "./orderBookImbalanceFilter";
export { SpreadQualityFilter } from "./spreadQualityFilter";
export { DepthQualityFilter } from "./depthQualityFilter";
export { DivergenceFilter } from "./divergenceFilter";
export { CandlePatternFilter } from "./candlePatternFilter";
export { TrendChannelFilter } from "./trendChannelFilter";

// 工厂函数：创建所有默认过滤器
import type { IFilter } from "../types";
import { BollingerSqueezeBreakoutFilter } from "./bollingerSqueezeBreakoutFilter";
import { BreakoutFilter } from "./breakoutFilter";
import { CandlePatternFilter } from "./candlePatternFilter";
import { DepthQualityFilter } from "./depthQualityFilter";
import { DivergenceFilter } from "./divergenceFilter";
import { MaAlignmentFilter } from "./maAlignmentFilter";
import { MacdCrossFilter } from "./macdCrossFilter";
import { MomentumSurgeFilter } from "./momentumSurgeFilter";
import { OpenInterestAnomalyFilter } from "./openInterestAnomalyFilter";
import { OrderBookImbalanceFilter } from "./orderBookImbalanceFilter";
import { RsiExtremeFilter } from "./rsiExtremeFilter";
import { SpreadQualityFilter } from "./spreadQualityFilter";
import { TrendChannelFilter } from "./trendChannelFilter";
import { VolumeRatioFilter } from "./volumeRatioFilter";

/**
 * 创建所有默认过滤器实例
 * @returns 过滤器数组
 */
export function createDefaultFilters(): IFilter[] {
	return [
		new MomentumSurgeFilter(),
		new BreakoutFilter(),
		new VolumeRatioFilter(),
		new RsiExtremeFilter(),
		new MacdCrossFilter(),
		new BollingerSqueezeBreakoutFilter(),
		new OpenInterestAnomalyFilter(),
		new MaAlignmentFilter(),
		new OrderBookImbalanceFilter(),
		new SpreadQualityFilter(),
		new DepthQualityFilter(),
		new DivergenceFilter(),
		new CandlePatternFilter(),
		new TrendChannelFilter(),
	];
}
