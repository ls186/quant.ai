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
 * 统一交易所接口
 * 提供统一的API，屏蔽不同交易所的差异
 */
import { quantEnvironment } from "../quant/environment";
import { createGateClient, GateClient } from "./gateClient";
import { createOkxClient, OkxClient } from "./okxClient";
import { createBinanceClient, BinanceClient } from "./binanceClient";
import type { OkxPositionStatement } from "./okxPositionHistory";
import { createLogger } from "../utils/loggerUtils";
import type { ExecutionFill, ExecutionFillRange } from "./executionFills";
import type { FundingPayment } from "./fundingPayments";
import type { ProtectiveStopDetails } from "./protectiveStopDetails";
import { getExchangeCapabilities, type ExchangeCapabilities, type SupportedExchange } from "./exchangeCapabilities";

const logger = createLogger({
  name: "exchange-client",
  level: "info",
});

export interface FuturesAccountDashboardBalance {
  walletBalanceUsdt: number | null;
  availableBalanceUsdt?: number | null;
  equityCurrency: "USDT" | "USD" | null;
}

export interface FuturesAccountInfo {
  okxConversion?: import("./positionExposure").OkxConversion;
  currency: string;
  total?: string;
  available?: string;
  positionMargin?: string;
  orderMargin?: string;
  unrealisedPnl?: string;
  /** True when the exchange omitted upl. The numeric fallback is not a reported zero. */
  uplMissing?: boolean;
  dashboardBalance?: FuturesAccountDashboardBalance;
  /**
   * OKX 硬止损专用只读上界证据（单位：USDT）。
   * 仅当同次快照可数学证明有效权益 <= usdtEq 时输出；无法证明时必须省略（undefined）。
   * 严禁用于增仓预算、峰值更新、accountRecorder 历史记录、回撤计算或账户 API 展示。
   */
  okxUsdtEquityUpperBound?: number;
  [key: string]: any;
}

export interface FundingRateHistoryRange {
  startTime?: number;
  endTime?: number;
  limit?: number;
}

export interface FundingRateHistoryPoint {
  /** A special dividend settlement is not a recurring funding rate. */
  rateType?: "Regular" | "Special";
  markPrice?: number;
  r?: string | number;
  rate?: string | number;
  funding_rate?: string | number;
  fundingRate?: string | number;
  realizedRate?: string | number;
  t?: string | number;
  time?: string | number;
  timestamp?: string | number;
  fundingTime?: string | number;
}

/**
 * 统一交易所客户端接口
 * 定义所有交易所必须实现的方法
 */
export interface IExchangeClient {
  /** Declarative exchange capability descriptor for capability-driven dispatch. */
  readonly capabilities?: ExchangeCapabilities;
  /** Optional Binance TradFi US Equity USDT perpetual catalog (separate from crypto PERPETUAL). */
  getTradFiEquityContracts?(): Promise<any[]>;
  /** Read-only check of the account's execution universe, distinct from public market data. */
  assertTradingInstrumentAvailable?(contract: string): Promise<void>;
  /** Optional read-only account-specific leverage tiers; actual orders still require setLeverage confirmation. */
  getLeverageBrackets?(contract: string): Promise<Array<{ initialLeverage: number; notionalFloor: number; notionalCap: number }>>;
  /** Optional read-only execution settings, including flat contracts. */
  getTradingConfiguration?(contract: string): Promise<{ hedgeMode: boolean; marginType: "CROSSED" | "ISOLATED"; leverage: number; maxNotionalValue: number }>;
  /** Complete fill range or throw; never return a silently truncated accounting history. */
  getExecutionFills(contract: string, range: ExecutionFillRange): Promise<ExecutionFill[]>;
  /** Actual funding cash flows, complete requested range or throw. */
  getFundingPayments(range: ExecutionFillRange): Promise<FundingPayment[]>;
  placeProtectiveStop?(contract: string, side: "long" | "short", triggerPrice: number, clientOrderId?: string): Promise<string>;
  getProtectiveStopByClientId?(contract: string, clientOrderId: string): Promise<ProtectiveStopDetails | null>;
  findProtectiveStop?(contract: string, side: "long" | "short"): Promise<ProtectiveStopDetails | null>;
  amendProtectiveStop?(contract: string, orderId: string, side: "long" | "short", price: number, requestId: string): Promise<void>;
  isProtectiveStopOpen?(contract: string, orderId: string): Promise<boolean>;
  getProtectiveStop?(contract: string, orderId: string, kind?: "conditional"|"trigger"): Promise<ProtectiveStopDetails | null>;
  cancelProtectiveStop?(contract: string, orderId: string): Promise<void>;
  placeNativeTakeProfit?(contract: string, side: "long" | "short", triggerPrice: number, clientOrderId?: string): Promise<string>;
  findNativeTakeProfit?(contract: string, side: "long" | "short"): Promise<{ id: string; contract: string; side: "long" | "short"; triggerPrice: number; active: boolean } | null>;
  cancelNativeTakeProfit?(contract: string, orderId: string): Promise<void>;
  /**
   * 获取合约ticker价格
   */
  getFuturesTicker(contract: string, retries?: number): Promise<any>;
  /** Dedicated mark response with source and freshness evidence; never a ticker fallback. */
  getFuturesMarkPrice(contract: string): Promise<import("./markPriceObservation").MarkPriceObservation>;

  /**
   * 获取合约K线数据
   */
  getFuturesCandles(
    contract: string,
    interval?: string,
    limit?: number,
    retries?: number,
    range?: { startTime?: number; endTime?: number }
  ): Promise<any[]>;

  /**
   * 获取账户余额
   */
  getFuturesAccount(retries?: number): Promise<any>;

  /**
   * 获取当前持仓
   */
  getPositions(retries?: number, options?: { forceRefresh?: boolean }): Promise<import("./positionExposure").ExchangePosition[]>;

  /** One-shot adapter preparation before the final quote; never persisted or exposed as a tool argument. */
  withOrderPreparation?<T>(params: {contract:string;size:number;price?:number;tif?:string;reduceOnly?:boolean;expectedLeverage?:number},
    submit:()=>Promise<T>, finalReads?: "quant" | "cadence"):Promise<T>;

  /**
   * 下单 - 开仓或平仓
   */
  placeOrder(params: {
    /** Transient guard, invoked after adapter waits and immediately before dispatch. Never serialize on the wire. */
    beforeSend?: () => void | Promise<void>;
    /** Adapter pre-submit check; it is not forwarded as an exchange order parameter. */
    expectedLeverage?: number;
    contract: string;
    size: number;
    price?: number;
    tif?: string;
    reduceOnly?: boolean;
    autoSize?: string;
    stopLoss?: number;
    takeProfit?: number;
    clientOrderId?: string;
  }): Promise<any>;

  /**
   * 获取订单详情
   * @param orderId 订单ID
   * @param contract 合约名称（可选，某些交易所如OKX需要此参数）
   */
  getOrder(orderId: string, contract?: string): Promise<any>;
  getOrderByClientId(clientOrderId: string, contract: string): Promise<any>;

  /**
   * 取消订单
   */
  cancelOrder(orderId: string, contract?: string): Promise<any>;

  /**
   * 获取未成交订单
   */
  getOpenOrders(contract?: string): Promise<any[]>;
  getPendingOrderRisk(options?: { entry?: boolean }): Promise<import("./pendingOrderRisk").PendingOrderRisk[]>;
  getOpenConditionalOrders?(contract?: string): Promise<any[]>;

  /**
   * 设置仓位杠杆
   */
  setLeverage(contract: string, leverage: number): Promise<any>;

  /**
   * 获取资金费率
   */
  getFundingRate(contract: string): Promise<any>;

  /**
   * 中文注释：获取历史资金费率，用于回测成本补齐；返回时间允许为秒或毫秒，消费侧会统一归一化。
   */
  /** With startTime, returns all pages in the interval or throws; rates are settled, timestamps retain original precision. */
  getFundingRateHistory(contract: string, range?: FundingRateHistoryRange): Promise<FundingRateHistoryPoint[]>;

  /**
   * 获取合约信息
   */
  getContractInfo(contract: string): Promise<any>;

  /**
   * 获取所有合约列表
   */
  getAllContracts(): Promise<any[]>;
  getWhitelistRankingTickers(book: boolean): Promise<Record<string, unknown>[]>;

  /**
   * 获取订单簿
   */
  getOrderBook(contract: string, limit?: number): Promise<any>;

  /**
   * 获取历史成交记录（我的成交）
   */
  getMyTrades(contract?: string, limit?: number): Promise<any[]>;

  /**
   * 获取历史仓位记录
   */
  getPositionHistory(contract?: string, limit?: number, offset?: number): Promise<any[]>;
  /** Complete exchange-position fee statements; not a strategy allocation. */
  getPositionStatements?(contract: string | undefined, range: ExecutionFillRange): Promise<OkxPositionStatement[]>;

  /**
   * 获取历史结算记录
   */
  getSettlementHistory(contract?: string, limit?: number, offset?: number): Promise<any[]>;

  /**
   * 获取已完成的订单历史
   */
  getOrderHistory(contract?: string, limit?: number): Promise<any[]>;

  getFeeRates(contract: string): Promise<{ maker: number; taker: number }>;

  /**
   * 获取当前未平仓合约（Open Interest）
   */
  getOpenInterest(contract: string): Promise<{ openInterest: number; timestamp?: number }>;

  /**
   * 获取 OKX Rubik 多空比（按账户）
   */
  getLongShortAccountRatio(ccy: string, period?: string, begin?: number, end?: number, limit?: number): Promise<any[]>;

  /**
   * 获取 OKX Rubik 多空比（按持仓/大户）
   */
  getLongShortPositionRatio(ccy: string, period?: string, begin?: number, end?: number, limit?: number): Promise<any[]>;

  /**
   * 获取 OKX Rubik 主动买卖量 (Taker Volume)
   */
  getTakerVolume(ccy: string, instType?: string, period?: string, begin?: number, end?: number): Promise<any[]>;
}

/**
 * 全局交易所客户端实例（单例模式）
 */
let exchangeClientInstance: IExchangeClient | null = null;
let clientEnvironment: string | undefined;

/**
 * 获取当前配置的交易所类型
 */
export function getExchangeType(): "gate" | "okx" | "binance" {
  const exchange = (process.env.EXCHANGE || "gate").toLowerCase();
  if (exchange === "okx") {
    return "okx";
  } else if (exchange === "binance") {
    return "binance";
  }
  return "gate";
}

/**
 * 创建统一交易所客户端实例（单例模式）
 * 根据环境变量 EXCHANGE 决定使用哪个交易所
 * - EXCHANGE=gate (默认) - 使用 Gate.io
 * - EXCHANGE=okx - 使用 OKX
 */
export function createExchangeClientForExecutionMode(
  mode: "testnet" | "live",
): IExchangeClient {
  const useTestnet = mode === "testnet";
  const exchangeType = getExchangeType();
  if (exchangeType === "okx") {
    const apiKey = process.env.OKX_API_KEY;
    const apiSecret = process.env.OKX_API_SECRET;
    const passphrase = process.env.OKX_API_PASSPHRASE;
    if (!apiKey || !apiSecret || !passphrase) {
      throw new Error("OKX_API_KEY、OKX_API_SECRET 和 OKX_API_PASSPHRASE 必须在环境变量中设置");
    }
    return new OkxClient(apiKey, apiSecret, passphrase, useTestnet, false) as IExchangeClient;
  }
  if (exchangeType === "binance") {
    const apiKey = process.env.BINANCE_API_KEY;
    const apiSecret = process.env.BINANCE_API_SECRET;
    if (!apiKey || !apiSecret) {
      throw new Error("BINANCE_API_KEY 和 BINANCE_API_SECRET 必须在环境变量中设置");
    }
    return new BinanceClient(apiKey, apiSecret, useTestnet, false) as IExchangeClient;
  }
  const apiKey = process.env.GATE_API_KEY;
  const apiSecret = process.env.GATE_API_SECRET;
  if (!apiKey || !apiSecret) {
    throw new Error("GATE_API_KEY 和 GATE_API_SECRET 必须在环境变量中设置");
  }
  return new GateClient(apiKey, apiSecret, useTestnet) as IExchangeClient;
}

export function createExchangeClient(): IExchangeClient {
  // 如果已存在实例，直接返回
  const environment = quantEnvironment().id;
  if (exchangeClientInstance) {
    if (clientEnvironment !== environment) throw new Error("交易所客户端账户环境已变更，请重新初始化");
    return exchangeClientInstance;
  }

  const exchangeType = getExchangeType();

  if (exchangeType === "okx") {
    logger.info("使用 OKX 交易所");
    exchangeClientInstance = createOkxClient() as IExchangeClient;
  } else if (exchangeType === "binance") {
    logger.info("使用 Binance 交易所");
    exchangeClientInstance = createBinanceClient() as IExchangeClient;
  } else {
    logger.info("使用 Gate.io 交易所");
    exchangeClientInstance = createGateClient() as IExchangeClient;
  }

  clientEnvironment = environment;
  return exchangeClientInstance;
}

/**
 * 重置交易所客户端实例（用于测试或重新配置）
 */
export function resetExchangeClient(): void {
  exchangeClientInstance = null;
  logger.info("交易所客户端实例已重置");
}

/**
 * 导出具体的客户端类型（用于需要访问特定交易所功能的场景）
 */
export type { GateClient, OkxClient, BinanceClient, ExchangeCapabilities, SupportedExchange };
export { getExchangeCapabilities };

