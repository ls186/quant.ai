import { observedFundingRate } from "./fundingRateHistory";
import { installExecutionCostObserver } from "./executionCostEvidence";
import { parseMarkPrice } from "./markPriceObservation";
import { OrderNotSubmittedError, checkOrderBeforeSend } from "./orderSubmissionError";
import { contractNumber, floorOrderQuantity, alignContractPrice, formatOrderDecimal } from "../utils/orderUtils";
import { loadSettledFundingRates } from "./fundingRateHistory";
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
 * GATE.IO API 客户端封装
 */
// @ts-ignore - gate-api 的类型定义可能不完整
import * as GateApi from "gate-api";
import { createLogger } from "../utils/loggerUtils";
import { RISK_PARAMS } from "../config/riskParams";
import { scheduleExchangeRequest } from "./exchangeRateLimiter";
import { gateExecutionFills, type ExecutionFillRange } from "./executionFills";
import { gateFundingPayments } from "./fundingPayments";
import { gatePendingOrderRisk } from "./pendingOrderRisk";
import { gateProtectiveStop } from "./protectiveStopDetails";
import { exchangeIdentifier } from "../utils/exchangeIdentifier";

const logger = createLogger({
  name: "gate-client",
  level: "info",
});

type GateApiResult<T = any> = { body: T; response?: { data: any } };

export class GateClient {
  async placeProtectiveStop(contract: string, side: "long" | "short", triggerPrice: number): Promise<string> {
    const account = await this.getFuturesAccount();
    const dual = account.inDualMode ?? account.in_dual_mode;
    if (typeof dual !== "boolean") throw new Error("无法确认 Gate 持仓模式，拒绝构建保护单");
    const result = await scheduleExchangeRequest<GateApiResult<any>>("trading", () => this.futuresApi.createPriceTriggeredOrder(this.settle, {
      initial: { contract, size: 0, price: "0", tif: "ioc", reduceOnly: true,
        ...(dual ? { autoSize: side === "long" ? "close_long" : "close_short" } : { close: true }) },
      trigger: { strategyType: 0, priceType: 1, price: formatOrderDecimal(triggerPrice), rule: side === "long" ? 2 : 1, expiration: 2592000 },
      orderType: side === "long" ? "close-long-position" : "close-short-position",
    }), "gate");
    const raw = result.response?.data ?? result.body;
    return exchangeIdentifier(raw.idString ?? raw.id_string ?? raw.id);
  }

  async isProtectiveStopOpen(contract: string, orderId: string): Promise<boolean> {
    return (await this.getProtectiveStop(contract, orderId))?.active === true;
  }

  async getProtectiveStop(contract: string, orderId: string) {
    const result = await scheduleExchangeRequest<GateApiResult<any>>("pendingOrders", () => this.futuresApi.getPriceTriggeredOrder(this.settle, orderId), "gate");
    // The installed SDK DTO drops newer fields such as amount and id_string.
    return gateProtectiveStop(result.response?.data ?? result.body, contract, orderId);
  }

  async cancelProtectiveStop(contract: string, orderId: string): Promise<void> {
    await scheduleExchangeRequest("trading", () => this.futuresApi.cancelPriceTriggeredOrder(this.settle, orderId), "gate");
  }
  private readonly client: any;
  private readonly futuresApi: any;
  private readonly spotApi: any;
  private readonly isTestnet: boolean;
  private readonly settle = "usdt"; // 使用 USDT 结算
  private feeCache: Map<string, { maker: number; taker: number; ts: number }> = new Map();
  private positionsCache?: { data: any[]; ts: number };
  private positionsInFlight: Promise<any[]> | null = null;
  private positionsRevision = 0;
  private readonly positionsCacheTtlMs = 1500;

  private invalidatePositionsCache(): void {
    this.positionsRevision++;
    this.positionsCache = undefined;
    this.positionsInFlight = null;
  }

  constructor(
    apiKey: string,
    apiSecret: string,
    useTestnet = process.env.GATE_USE_TESTNET === "true",
  ) {
    // @ts-ignore
    this.client = new GateApi.ApiClient();
    // Gate's legacy response format can truncate fractional positions and fills.
    this.client.defaultHeaders = { ...this.client.defaultHeaders, "X-Gate-Size-Decimal": "1" };
    
    // 根据环境变量决定使用测试网还是正式网
    const isTestnet = useTestnet;
    this.isTestnet=useTestnet;
    installExecutionCostObserver(this, {exchange: "gate", testnet: useTestnet, apiKey});
    if (isTestnet) {
      this.client.basePath = "https://api-testnet.gateapi.io/api/v4";
      logger.info("使用 GATE 测试网");
    } else {
      // 正式网地址（默认）
      this.client.basePath = "https://api.gateio.ws/api/v4";
      logger.info("使用 GATE 正式网");
    }
    
    this.client.setApiKeySecret(apiKey, apiSecret);

    // @ts-ignore
    this.futuresApi = new GateApi.FuturesApi(this.client);
    // @ts-ignore
    this.spotApi = new GateApi.SpotApi(this.client);

    logger.info("GATE API 客户端初始化完成");
  }

  /**
   * 获取合约ticker价格（带重试机制）
   */
  async getFuturesMarkPrice(contract: string) {
    const began=Date.now();
    const result=await scheduleExchangeRequest<GateApiResult<any[]>>("ticker",()=>this.futuresApi.listFuturesTickers(this.settle,{contract}),"gate");
    const rows=result.response?.data??result.body;
    if(!Array.isArray(rows)||rows.length!==1)throw new Error("Gate 标记价响应数量无效");
    return parseMarkPrice("gate",this.isTestnet?"testnet":"live",contract,rows[0],began);
  }

  async getFuturesTicker(contract: string, retries: number = 2) {
    let lastError: any;
    
    for (let i = 0; i <= retries; i++) {
      try {
        const result = await scheduleExchangeRequest<GateApiResult<any[]>>("ticker", () => this.futuresApi.listFuturesTickers(this.settle, {
          contract,
        }), "gate");
        return result.body[0];
      } catch (error) {
        lastError = error;
        if (i < retries) {
          logger.warn(`获取 ${contract} 价格失败，重试 ${i + 1}/${retries}...`);
          await new Promise(resolve => setTimeout(resolve, 300 * (i + 1))); // 递增延迟
        }
      }
    }
    
    logger.error(`获取 ${contract} 价格失败（${retries}次重试）:`, lastError);
    throw lastError;
  }

  /**
   * 获取合约K线数据（带重试机制）
   */
  async getFuturesCandles(
    contract: string,
    interval: string = "5m",
    limit: number = 100,
    retries: number = 2,
    range?: { startTime?: number; endTime?: number }
  ) {
    let lastError: any;
    
    for (let i = 0; i <= retries; i++) {
      try {
        const params: Record<string, any> = {
          interval: interval as any,
          limit,
        };
        if (Number.isFinite(range?.startTime)) params.from = Math.floor(Number(range?.startTime) / 1000);
        if (Number.isFinite(range?.endTime)) params.to = Math.floor(Number(range?.endTime) / 1000);
        const result = await scheduleExchangeRequest<GateApiResult<any[]>>("candles", () => this.futuresApi.listFuturesCandlesticks(
          this.settle,
          contract,
          params
        ), "gate");
        return result.body;
      } catch (error) {
        lastError = error;
        if (i < retries) {
          logger.warn(`获取 ${contract} K线数据失败，重试 ${i + 1}/${retries}...`);
          await new Promise(resolve => setTimeout(resolve, 300 * (i + 1))); // 递增延迟
        }
      }
    }
    
    logger.error(`获取 ${contract} K线数据失败（${retries}次重试）:`, lastError);
    throw lastError;
  }

  /**
   * 获取账户余额（带重试机制）
   */
  async getFuturesAccount(retries: number = 2) {
    let lastError: any;
    
    for (let i = 0; i <= retries; i++) {
      try {
        const result = await scheduleExchangeRequest<GateApiResult<any>>("account", () => this.futuresApi.listFuturesAccounts(this.settle), "gate");
        return result.body;
      } catch (error) {
        lastError = error;
        if (i < retries) {
          logger.warn(`获取账户余额失败，重试 ${i + 1}/${retries}...`);
          await new Promise(resolve => setTimeout(resolve, 300 * (i + 1))); // 递增延迟
        }
      }
    }
    
    logger.error(`获取账户余额失败（${retries}次重试）:`, lastError);
    throw lastError;
  }

  /**
   * 获取当前持仓（带重试机制，只返回允许的币种）
   * 注意：需要指定 position mode 参数
   */
  async getPositions(retries: number = 2, options?: { forceRefresh?: boolean }) {
    const now = Date.now();
    if (!options?.forceRefresh && this.positionsCache && now - this.positionsCache.ts < this.positionsCacheTtlMs) {
      return this.positionsCache.data;
    }
    if (!options?.forceRefresh && this.positionsInFlight) {
      return this.positionsInFlight;
    }

    const readRevision = ++this.positionsRevision;
    const task = (async () => {
    let lastError: any;
    
    for (let i = 0; i <= retries; i++) {
      try {
        // Gate.io API 调用 listPositions
        // 注意：不传第二个参数表示查询所有模式的持仓
        const result = await scheduleExchangeRequest<GateApiResult<any[]>>("account", () => this.futuresApi.listPositions(this.settle), "gate");
        const allPositions = result.body;
        
        // 中文注释：持仓查询必须返回交易所所有非零仓位，不能受交易白名单影响。
        if (!Array.isArray(allPositions) || allPositions.some((p: any) =>
          !p?.contract || !Number.isFinite(contractNumber(p.size)))) {
          throw new Error("Gate 仓位数量无效，不能当作空仓");
        }
        const filteredPositions = allPositions.filter((p: any) => contractNumber(p.size) !== 0);
        
        return filteredPositions;
      } catch (error) {
        lastError = error;
        if (i < retries) {
          logger.warn(`获取持仓失败，重试 ${i + 1}/${retries}...`);
          await new Promise(resolve => setTimeout(resolve, 300 * (i + 1))); // 递增延迟
        }
      }
    }
    
    logger.error(`获取持仓失败（${retries}次重试）:`, lastError);
    throw lastError;
    })();

    this.positionsInFlight = task;
    try {
      const positions = await task;
      if (readRevision === this.positionsRevision) {
        this.positionsCache = { data: positions, ts: Date.now() };
      }
      return positions;
    } finally {
      if (this.positionsInFlight === task) {
        this.positionsInFlight = null;
      }
    }
  }

  /**
   * 下单 - 开仓或平仓
   */
  async placeOrder(params: {
    beforeSend?: () => void | Promise<void>;
    contract: string;
    size: number;
    price?: number;
    tif?: string;
    reduceOnly?: boolean;
    autoSize?: string;
    stopLoss?: number;
    takeProfit?: number;
    clientOrderId?: string;
  }) {
    // 验证 size 参数
    if (params.size === 0 || !Number.isFinite(params.size)) {
      throw new OrderNotSubmittedError(`Invalid order size: ${params.size}. Size must be a non-zero finite number.`);
    }
    
    // 验证并调整数量（在 try 外部定义，以便在 catch 中使用）
    let adjustedSize = params.size;
    
    try {
      // 获取合约信息以验证数量
      const contractInfo = await this.getContractInfo(params.contract);
      if(params.price!==undefined&&(!Number.isFinite(params.price)||params.price<0))throw new OrderNotSubmittedError("Invalid order price");
      
      const minimum = contractNumber(contractInfo.orderSizeMin ?? contractInfo.order_size_min);
      const maximum = contractNumber(params.price && params.price > 0
        ? (contractInfo.orderSizeMax ?? contractInfo.order_size_max) : contractInfo.marketOrderSizeMax);
      const lotSize = contractNumber(contractInfo.lotSize);
      if (![minimum, maximum, lotSize].every(n => Number.isFinite(n) && n > 0) || maximum < minimum) {
        throw new OrderNotSubmittedError("合约数量范围或步长无效");
      }
      const quantity = floorOrderQuantity(Math.abs(params.size), lotSize, maximum);
      if (quantity < minimum || quantity <= 0) {
        throw new OrderNotSubmittedError("下单数量低于最小值；不能自动增量突破批准预算");
      }
      adjustedSize = params.size > 0 ? quantity : -quantity;

      let formattedPrice = "0";
      if (params.price && params.price > 0) {
        // Preserve the approved limit: never raise a buy or lower a sell price.
        let price: number;
        try { price = alignContractPrice(params.price, contractInfo, params.size > 0 ? "down" : "up"); }
        catch (error) { throw new OrderNotSubmittedError(error); }
        const mark = contractNumber(contractInfo.markPrice ?? contractInfo.mark_price);
        const deviation = contractNumber(contractInfo.orderPriceDeviate ?? contractInfo.order_price_deviate);
        if (!Number.isFinite(mark) || mark <= 0 || !Number.isFinite(deviation) || deviation <= 0) {
          throw new OrderNotSubmittedError("限价缺少有效标记价格或价格偏离限制");
        }
        // Preserve the existing 1.5% guard, using a stricter exchange limit if supplied.
        // Reject out-of-band limits instead of silently changing the approved price.
        const allowed = Math.min(0.015, deviation);
        if (Math.abs(price - mark) / mark > allowed) {
          throw new OrderNotSubmittedError("限价超出标记价格偏离范围；禁止自动改价");
        }
        formattedPrice = formatOrderDecimal(price);
      }

      // 使用 FuturesOrder 类型的结构
      // 注意：gate-api SDK 使用驼峰命名，会自动转换为下划线命名
      const order: any = {
        contract: params.contract,
        size: formatOrderDecimal(adjustedSize),
        price: formattedPrice, // 市价单传 "0"
      };
      if (params.clientOrderId) order.text = `t-${params.clientOrderId}`;
      
      // 根据订单类型设置 tif
      if (formattedPrice !== "0") {
        // 限价单：设置 tif 为 GTC（Good Till Cancel）
        order.tif = params.tif || "gtc";
      } else {
        // 市价单：必须设置 IOC（Immediate or Cancel）或 FOK（Fill or Kill）
        // Gate.io API 要求市价单必须指定 IOC 或 FOK
        order.tif = "ioc"; // 立即成交或取消
      }

      // The SDK serializes reduceOnly to the documented reduce_only request field.
      if (params.reduceOnly === true) {
        order.reduceOnly = true;
      }

      // 驼峰命名：autoSize -> auto_size
      if (params.autoSize !== undefined) {
        order.autoSize = params.autoSize;
      }

      // 止盈止损参数（如果有提供）
      if (params.stopLoss !== undefined && params.stopLoss > 0) {
        order.stopLoss = params.stopLoss.toString();
        logger.info(`设置止损价格: ${params.stopLoss}`);
      }
      
      if (params.takeProfit !== undefined && params.takeProfit > 0) {
        order.takeProfit = params.takeProfit.toString();
        logger.info(`设置止盈价格: ${params.takeProfit}`);
      }

      logger.info(`下单: ${JSON.stringify(order)}`);
      const result = await scheduleExchangeRequest<GateApiResult<any>>("trading", async () => {
        await checkOrderBeforeSend(params.beforeSend);
        this.invalidatePositionsCache();
        try {
          return await this.futuresApi.createFuturesOrder(this.settle, order);
        } finally {
          this.invalidatePositionsCache();
        }
      }, "gate");
      return result.body;
    } catch (error: any) {
      // 获取详细的 API 错误信息
      const errorDetails = {
        message: error.message,
        status: error.response?.status,
        statusText: error.response?.statusText,
        apiError: error.response?.body || error.response?.data,
      };
      logger.error("下单失败:", errorDetails);
      if (error instanceof OrderNotSubmittedError) throw error;
      
      // 平仓失败必须保留只减仓语义，由调用方刷新持仓后重试。
      // 特殊处理资金不足的情况（原始错误提示）
      if (errorDetails.apiError?.label === "INSUFFICIENT_AVAILABLE") {
        const msg = errorDetails.apiError.message || "可用保证金不足";
        throw new Error(`资金不足，无法开仓 ${params.contract}: ${msg}`);
      }
      
      // 抛出更详细的错误信息
      const detailedMessage = errorDetails.apiError?.message || errorDetails.apiError?.label || error.message;
      throw new Error(`下单失败: ${detailedMessage} (${params.contract}, size: ${adjustedSize})`);
    }
  }

  /**
   * 获取订单详情
   * @param orderId 订单ID
   * @param contract 合约名称（可选，Gate.io 不需要此参数）
   */
  async getOrder(orderId: string, contract?: string) {
    try {
      // Gate.io API 不需要 contract 参数，忽略该参数
      const result = await scheduleExchangeRequest<GateApiResult<any>>("pendingOrders", () => this.futuresApi.getFuturesOrder(
        this.settle,
        orderId
      ), "gate");
      return result.body;
    } catch (error) {
      logger.error(`获取订单 ${orderId} 详情失败:`, error as any);
      throw error;
    }
  }

  /**
   * 取消订单
   */
  async cancelOrder(orderId: string) {
    try {
      const result = await scheduleExchangeRequest<GateApiResult<any>>("trading", () => this.futuresApi.cancelFuturesOrder(
        this.settle,
        orderId
      ), "gate");
      return result.body;
    } catch (error) {
      logger.error(`取消订单 ${orderId} 失败:`, error as any);
      throw error;
    }
  }

  /**
   * 获取未成交订单
   */
  async getPendingOrderRisk() {
    return gatePendingOrderRisk(async (conditional,params) => {
      const result = await scheduleExchangeRequest<GateApiResult<any[]>>("pendingOrders", () => conditional
        ? this.futuresApi.listPriceTriggeredOrders(this.settle,"open",params)
        : this.futuresApi.listFuturesOrders(this.settle,"open",params), "gate");
      return result.body;
    });
  }

  async getOpenOrders(contract?: string) {
    try {
      const result = await scheduleExchangeRequest<GateApiResult<any[]>>("pendingOrders", () => this.futuresApi.listFuturesOrders(this.settle, "open", {
        contract,
      }), "gate");
      return result.body;
    } catch (error) {
      logger.error("获取未成交订单失败:", error as any);
      throw error;
    }
  }

  /**
   * 设置仓位杠杆
   */
  async setLeverage(contract: string, leverage: number) {
    try {
      logger.info(`设置 ${contract} 杠杆为 ${leverage}x`);
      const result = await scheduleExchangeRequest<GateApiResult<any>>("trading", () => this.futuresApi.updatePositionLeverage(
        this.settle,
        contract,
        leverage.toString()
      ), "gate");
      return result.body;
    } catch (error: any) {
      // 如果已有持仓，某些交易所不允许修改杠杆，这是正常的
      // 记录警告但不抛出错误，让交易继续
      logger.warn(`设置 ${contract} 杠杆失败（可能已有持仓）:`, error.message);
      return null;
    }
  }

  /**
   * 获取资金费率
   */
  async getFundingRate(contract: string) {
    try {
      const result = await scheduleExchangeRequest<GateApiResult<any[]>>("funding", () => this.futuresApi.listFuturesFundingRateHistory(
        this.settle,
        contract,
        { limit: 1 }
      ), "gate");
      const rec: any = result.body[0] || {};
      const rate = rec.r ?? rec.funding_rate ?? rec.rate;
      if (!Number.isFinite(observedFundingRate(rate))) throw new Error("Missing funding rate");
      return {
        r: rate,
        t: rec.t ?? rec.time ?? rec.timestamp,
      };
    } catch (error) {
      logger.error(`获取 ${contract} 资金费率失败:`, error as any);
      throw error;
    }
  }

  /**
   * 获取合约信息（包含持仓量等）
   */
  async getFundingRateHistory(contract: string, range?: { startTime?: number; endTime?: number; limit?: number }) {
    return loadSettledFundingRates("gate", contract, range, async params => {
      const result = await scheduleExchangeRequest<GateApiResult<any[]>>("funding",
        () => this.futuresApi.listFuturesFundingRateHistory(this.settle, contract, params), "gate");
      return result.body;
    });
  }

  async getContractInfo(contract: string) {
    try {
      const result = await scheduleExchangeRequest<GateApiResult<any>>("exchangeInfo", () => this.futuresApi.getFuturesContract(
        this.settle,
        contract
      ), "gate");
      // The installed SDK omits newer metadata. Read raw fields before DTO fallbacks.
      const raw = result.response?.data;
      const field = (snake: string, camel: string) => raw && Object.hasOwn(raw, snake)
        ? raw[snake] : result.body[camel] ?? result.body[snake];
      const minimum = contractNumber(field("order_size_min", "orderSizeMin"));
      const maximum = contractNumber(field("order_size_max", "orderSizeMax"));
      const market = contractNumber(field("market_order_size_max", "marketOrderSizeMax"));
      const decimal = field("enable_decimal", "enableDecimal");
      // Gate publishes the decimal lot precision via its minimum contract size.
      // A missing capability flag must not silently fall back to integer sizing.
      const lotSize = typeof decimal === "boolean" && Number.isFinite(minimum) && minimum > 0 &&
        (decimal || Number.isInteger(minimum)) ? (decimal ? minimum : 1) : NaN;
      return { ...result.body, orderSizeMin: minimum, orderSizeMax: maximum, lotSize, enableDecimal: decimal,
        orderPriceRound: field("order_price_round", "orderPriceRound"),
        markPrice: field("mark_price", "markPrice"), orderPriceDeviate: field("order_price_deviate", "orderPriceDeviate"),
        marketOrderSizeMax: Number.isFinite(market) && market >= 0 ? (market === 0 ? maximum : Math.min(maximum, market)) : NaN };

    } catch (error) {
      logger.error(`获取 ${contract} 合约信息失败:`, error as any);
      throw error;
    }
  }

  /**
   * 获取白名单排行所需的全市场行情
   */
  async getWhitelistRankingTickers() {
    const result = await scheduleExchangeRequest<GateApiResult<any[]>>("ticker",
      () => this.futuresApi.listFuturesTickers(this.settle, {}), "gate");
    return result.response?.data ?? result.body;
  }

  async getAllContracts() {
    try {
      const result = await scheduleExchangeRequest<GateApiResult<any[]>>("exchangeInfo", () => this.futuresApi.listFuturesContracts(this.settle), "gate");
      return result.body;
    } catch (error) {
      logger.error("获取合约列表失败:", error as any);
      throw error;
    }
  }

  /**
   * 获取订单簿
   */
  async getOrderBook(contract: string, limit: number = 10) {
    try {
      const result = await scheduleExchangeRequest<GateApiResult<any>>("orderbook", () => this.futuresApi.listFuturesOrderBook(
        this.settle,
        contract,
        { limit }
      ), "gate");
      return result.body;
    } catch (error) {
      logger.error(`获取 ${contract} 订单簿失败:`, error as any);
      throw error;
    }
  }

  async getOpenInterest(contract: string): Promise<{ openInterest: number; timestamp?: number }> {
    // Gate.io 公共API未直接提供单合约当前OI接口，这里返回占位
    // 后续可通过导入外部数据源或交易所其他端点补齐
    return { openInterest: 0, timestamp: Date.now() };
  }

  /**
   * 获取历史成交记录（我的成交）
   * 用于分析最近的交易历史和盈亏情况
   * @param contract 合约名称（可选，不传则获取所有合约）
   * @param limit 返回数量，默认10条
   */
  async getMyTrades(contract?: string, limit: number = 10) {
    try {
      const options: any = { limit };
      if (contract) {
        options.contract = contract;
      }
      
      // Gate.io API: 使用 getMyFuturesTrades 方法
      // 注意：SDK 方法名可能是 getMyFuturesTrades 而不是 listMyTrades
      const result = await scheduleExchangeRequest<GateApiResult<any[]>>("account", () => this.futuresApi.getMyFuturesTrades(
        this.settle,
        options
      ), "gate");
      return result.body;
    } catch (error) {
      logger.error(`获取我的历史成交记录失败:`, error as any);
      throw error;
    }
  }

  async getOrderByClientId(clientOrderId: string, contract: string) {
    const order = await this.getOrder(`t-${clientOrderId}`, contract);
    if (order?.text !== `t-${clientOrderId}` || order?.contract !== contract || !order?.id)
      throw new Error("客户端订单标识查询结果不匹配");
    return order;
  }

  async getExecutionFills(contract: string, range: ExecutionFillRange) {
    if (this.settle !== "usdt") throw new Error("量化成交结算仅支持 USDT 线性合约");
    return gateExecutionFills(contract, range, async params => {
      const result = await scheduleExchangeRequest<GateApiResult<any[]>>("account",
        () => this.futuresApi.getMyTradesWithTimeRange(this.settle, params), "gate");
      return result.body;
    });
  }

  async getFundingPayments(range: ExecutionFillRange) {
    if (this.settle !== "usdt") throw new Error("量化资金费核验仅支持 USDT 线性合约");
    return gateFundingPayments(range, async params => {
      const result = await scheduleExchangeRequest<GateApiResult<any[]>>("account",
        () => this.futuresApi.listFuturesAccountBook(this.settle, params), "gate");
      return result.body;
    });
  }

  /**
   * 获取历史仓位记录（已平仓的仓位结算记录）
   * @param contract 合约名称（可选，不传则获取所有合约）
   * @param limit 返回数量，默认100条
   * @param offset 偏移量，默认0，用于分页
   */
  async getPositionHistory(contract?: string, limit: number = 100, offset: number = 0) {
    try {
      const options: any = { limit, offset };
      if (contract) {
        options.contract = contract;
      }
      
      // Gate.io API: 使用 listFuturesLiquidatedOrders 方法获取已清算仓位
      // 注意：这个方法返回的是已清算（平仓）的仓位历史
      const result = await scheduleExchangeRequest<GateApiResult<any[]>>("account", () => this.futuresApi.listFuturesLiquidatedOrders(
        this.settle,
        options
      ), "gate");
      return result.body;
    } catch (error) {
      logger.error(`获取历史仓位记录失败:`, error as any);
      throw error;
    }
  }

  /**
   * 获取历史结算记录（更详细的历史仓位信息）
   * @param contract 合约名称（可选，不传则获取所有合约）
   * @param limit 返回数量，默认100条
   * @param offset 偏移量，默认0，用于分页
   */
  async getSettlementHistory(contract?: string, limit: number = 100, offset: number = 0) {
    try {
      const options: any = { limit, offset };
      if (contract) {
        options.contract = contract;
      }
      
      // Gate.io API: 使用 listFuturesSettlementHistory 方法获取结算历史
      const result = await scheduleExchangeRequest<GateApiResult<any[]>>("account", () => this.futuresApi.listFuturesSettlementHistory(
        this.settle,
        options
      ), "gate");
      return result.body;
    } catch (error) {
      logger.error(`获取历史结算记录失败:`, error as any);
      throw error;
    }
  }

  /**
   * 获取已完成的订单历史
   * @param contract 合约名称（可选）
   * @param limit 返回数量，默认10条
   */
  async getOrderHistory(contract?: string, limit: number = 10) {
    try {
      const options: any = { limit };
      if (contract) {
        options.contract = contract;
      }
      
      const result = await scheduleExchangeRequest<GateApiResult<any[]>>("account", () => this.futuresApi.listFuturesOrders(
        this.settle,
        "finished",
        options
      ), "gate");
      return result.body;
    } catch (error) {
      logger.error(`获取订单历史失败:`, error as any);
      throw error;
    }
  }

  async getFeeRates(contract: string): Promise<{ maker: number; taker: number }> {
    const now = Date.now();
    const cached = this.feeCache.get(contract);
    const TTL = 60_000; // 60秒缓存
    if (cached && now - cached.ts < TTL) {
      return { maker: cached.maker, taker: cached.taker };
    }
    const fallback = { maker: 0.0002, taker: 0.0005 };
    this.feeCache.set(contract, { ...fallback, ts: now });
    return fallback;
  }

  /**
   * Rubik 多空比（按账户）- Gate 不支持，返回空数组
   */
  async getLongShortAccountRatio(ccy: string, period: string = "5m", begin?: number, end?: number, limit?: number): Promise<any[]> {
    return [];
  }

  /**
   * Rubik 多空比（按持仓）- Gate 不支持，返回空数组
   */
  async getLongShortPositionRatio(ccy: string, period: string = "5m", begin?: number, end?: number, limit?: number): Promise<any[]> {
    return [];
  }

  /**
   * Rubik 主动买卖量 - Gate 不支持，返回空数组
   */
  async getTakerVolume(ccy: string, instType: string = "SWAP", period: string = "5m", begin?: number, end?: number): Promise<any[]> {
    return [];
  }
}

/**
 * 全局 GATE 客户端实例（单例模式）
 */
let gateClientInstance: GateClient | null = null;

/**
 * 创建全局 GATE 客户端实例（单例模式）
 */
export function createGateClient(): GateClient {
  // 如果已存在实例，直接返回
  if (gateClientInstance) {
    return gateClientInstance;
  }

  const apiKey = process.env.GATE_API_KEY;
  const apiSecret = process.env.GATE_API_SECRET;

  if (!apiKey || !apiSecret) {
    throw new Error("GATE_API_KEY 和 GATE_API_SECRET 必须在环境变量中设置");
  }

  // 创建并缓存实例
  gateClientInstance = new GateClient(apiKey, apiSecret);
  return gateClientInstance;
}
