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
 * 交易工具集导出
 */

// 市场数据工具
export {
  getMarketPriceTool,
  getTechnicalIndicatorsTool,
  getFundingRateTool,
  getOrderBookTool,
  getOpenInterestTool,
  getLongShortAccountRatioTool,
  getLongShortPositionRatioTool,
  getTakerVolumeTool,
  getOHLCVBundleTool,
  getMicrostructureTool,
  getRegimeTool,
  getDerivativesTool,
} from "./marketData";

// 代币化股票影子投资工具
export {
  getTokenizedEquityInfoTool,
  getTokenizedEquityQuoteTool,
  getTokenizedEquityReferenceTool,
  getTokenizedEquityHealthTool,
  getTokenizedEquityAutoPolicyTool,
  getTokenizedEquityRebalancePolicyTool,
  getTokenizedEquityRebalancePreviewTool,
  getTokenizedEquityRiskTool,
  buyTokenizedEquityPaperTool,
  sellTokenizedEquityPaperTool,
  getTokenizedEquityPaperStateTool,
} from "./tokenizedEquity";

// 美股代币合约专用工具
export {
  getTokenizedStockContractStatusTool,
  getTokenizedStockContractMarketTool,
  checkTokenizedStockContractRiskTool,
  openTokenizedStockContractTool,
  closeTokenizedStockContractTool,
} from "./tokenizedStockContract";

// 交易执行工具
export {
  checkOpenEligibilityTool,
  scannerPrecheckedOpenTool,
  openPositionTool,
  closePositionTool,
  cancelOrderTool,
} from "./tradeExecution";

// 中长线被动限价挂单工具（GTX）
export {
  placeRestingLimitOrderTool,
  cancelRestingLimitOrderTool,
} from "./restingLimitOrderTool";

// 账户管理工具
export {
  getAccountBalanceTool,
  getPositionsTool,
  getOpenOrdersTool,
  checkOrderStatusTool,
  calculateRiskTool,
  syncPositionsTool,
} from "./accountManagement";

// 预警任务工具
export {
  createPriceAlertTaskTool,
  createIndicatorAlertTaskTool,
  cancelPriceAlertTaskTool,
  cancelIndicatorAlertTaskTool,
} from "./alertsTool";

// 风控配置工具
export {
  setStopLossRulesTool,
  setTrailingStopRulesTool,
  setPartialTakeProfitRulesTool,
  setMonitoringConfigTool,
  resetRiskConfigToStrategyDefaultsTool,
  emergencyStopLossTool,
  autoSetDynamicRiskRulesTool,
} from "./riskConfigTool";

